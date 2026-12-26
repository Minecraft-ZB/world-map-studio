/**
 * World Map Studio — `river_metropolis` Macro Morphology Hook
 * (`src/generators/city/morphologies/riverMacro.ts`)
 *
 * Refines 19th-century Parisian Seine-style riverfront hierarchy after macro
 * water, walls, bridges, and arterial roads are built, while keeping existing
 * bridge decks, pier geometry, and riverfront setback contracts untouched:
 * 1. Tags non-bridge riverbank quays, cross-river arterial approaches, coastal
 *    streets, and core diagonal axes with `treeAllee: true`.
 * 2. Gently widens the top 4–6 core non-bridge arterials (`1.08–1.14×`) to
 *    clarify L1-to-L3 road hierarchy without encroaching on riverbanks or lots.
 * 3. Adds sparse riverbank promenade avenue trees (`<= 40`) along wide river
 *    reaches where clear of water, road centers, bridges, piers, walls, and landmarks.
 */

import type {
  StreetSegment,
  StreetTreeDot,
  StreetWaterFeature,
} from '../../../schema/engine-contract';
import type { Vec2 } from '../../../schema/types';
import { clamp, dist } from '../../../engine/geometry';
import {
  minDistToOpenRing,
  pointInOpenPolyXY,
  pointToSegDistSq,
  r2,
  roundPt,
  stripClosingDuplicate,
} from '../../buildingSynthesizer';
import { estimateRibbonHalfWidths } from '../cityGeometry';
import type { MorphologyHookContext } from './types';

const MAX_WIDENED_ARTERIALS = 6;
const MIN_WIDEN_FACTOR = 1.08;
const MAX_WIDEN_FACTOR = 1.14;
const MAX_WIDENED_WIDTH_U = 8.4;
const QUAY_BANK_CLEARANCE_U = 0.35;

const MIN_RIVER_FULL_WIDTH_FOR_TREES_U = 28;
const MAX_PROMENADE_TREES = 40;
const MIN_PROMENADE_SPACING_U = 24;

// Track completed macro passes per container reference so repeated calls are strictly idempotent.
const widenedStreetArrays = new WeakSet<StreetSegment[]>();
const populatedPromenadeTrees = new WeakSet<StreetTreeDot[]>();

function deterministicTreeRadius(wi: number, s: number, side: -1 | 1): number {
  let h =
    ((wi + 1) * 374761393 +
      (s + 1) * 668265263 +
      (side === 1 ? 1442695041 : 2246822519)) |
    0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h = (h ^ (h >>> 16)) >>> 0;
  return r2(1.6 + (h / 0xffffffff) * 0.6);
}

interface WaterRingCache {
  readonly feature: StreetWaterFeature;
  readonly open: Vec2[];
  readonly piers: Vec2[][];
  readonly isLinearWater: boolean;
}

interface ArterialCandidate {
  readonly seg: StreetSegment;
  readonly score: number;
  readonly isQuay: boolean;
  readonly minRiverBankDist: number;
}

function polylineLength(pts: readonly Vec2[]): number {
  let total = 0;
  for (let i = 1; i < pts.length; i += 1) {
    total += dist(pts[i - 1], pts[i]);
  }
  return total;
}

function minDistToPolyline(px: number, py: number, pts: readonly Vec2[]): number {
  if (pts.length === 0) return Infinity;
  if (pts.length === 1) return Math.hypot(px - pts[0][0], py - pts[0][1]);
  let bestSq = Infinity;
  for (let i = 1; i < pts.length; i += 1) {
    const dSq = pointToSegDistSq(px, py, pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]);
    if (dSq < bestSq) bestSq = dSq;
  }
  return Math.sqrt(bestSq);
}

function samplePolylinePoints(pts: readonly Vec2[], targetCount: number): Vec2[] {
  if (pts.length <= 1) return pts.map((p) => [p[0], p[1]] as Vec2);
  const total = polylineLength(pts);
  if (total <= 1e-6) return [[pts[0][0], pts[0][1]]];
  const count = Math.max(2, targetCount);
  const out: Vec2[] = [];
  for (let s = 0; s < count; s += 1) {
    const targetD = (s / (count - 1)) * total;
    let acc = 0;
    let placed = false;
    for (let i = 1; i < pts.length; i += 1) {
      const a = pts[i - 1];
      const b = pts[i];
      const segLen = dist(a, b);
      if (acc + segLen >= targetD && segLen > 1e-6) {
        const t = (targetD - acc) / segLen;
        out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
        placed = true;
        break;
      }
      acc += segLen;
    }
    if (!placed) {
      const last = pts[pts.length - 1];
      out.push([last[0], last[1]]);
    }
  }
  return out;
}

function samplePolylineAtArc(
  pts: readonly Vec2[],
  totalLen: number,
  targetD: number,
): { point: Vec2; normal: Vec2 } {
  let acc = 0;
  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1];
    const b = pts[i];
    const segLen = dist(a, b);
    if (segLen <= 1e-6) continue;
    if (acc + segLen >= targetD || i === pts.length - 1) {
      const t = clamp((targetD - acc) / segLen, 0, 1);
      const dx = (b[0] - a[0]) / segLen;
      const dy = (b[1] - a[1]) / segLen;
      return {
        point: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t],
        normal: [-dy, dx],
      };
    }
    acc += segLen;
  }
  const fallback = pts[Math.min(pts.length - 1, Math.max(0, Math.round((targetD / Math.max(totalLen, 1)) * (pts.length - 1))))];
  return { point: [fallback[0], fallback[1]], normal: [0, 1] };
}

function isQuayStreet(st: StreetSegment): boolean {
  const id = st.id;
  return (
    id.startsWith('st-quay-') ||
    id.startsWith('st-river-quay') ||
    id.startsWith('st-canal-quay') ||
    id === 'st-harbor-quay'
  );
}

function isExternalHighway(st: StreetSegment): boolean {
  const id = st.id;
  return (
    id.startsWith('st-ext-') ||
    id.startsWith('st-road-') ||
    id.startsWith('st-approach-')
  );
}

function isPointInsideAnyWater(px: number, py: number, waters: readonly WaterRingCache[]): boolean {
  for (let i = 0; i < waters.length; i += 1) {
    if (waters[i].open.length >= 3 && pointInOpenPolyXY(px, py, waters[i].open)) {
      return true;
    }
  }
  return false;
}

function isPointInsideAnyBridgeDeck(
  px: number,
  py: number,
  waters: readonly WaterRingCache[],
  endInset = 0,
): boolean {
  for (let i = 0; i < waters.length; i += 1) {
    const bridges = waters[i].feature.bridges ?? [];
    for (let bi = 0; bi < bridges.length; bi += 1) {
      const br = bridges[bi];
      const rawHalfLen = (br.length ?? Math.max(24, br.width * 4)) * 0.5;
      const halfLen = Math.max(2, rawHalfLen - endInset);
      const halfW = br.width * 0.5;
      const dx = px - br.position[0];
      const dy = py - br.position[1];
      const cs = Math.cos(br.angle);
      const sn = Math.sin(br.angle);
      const along = dx * cs + dy * sn;
      const across = -dx * sn + dy * cs;
      if (Math.abs(along) <= halfLen && Math.abs(across) <= halfW) {
        return true;
      }
    }
  }
  return false;
}

function isProtectedOrBridgeStreet(
  st: StreetSegment,
  waters: readonly WaterRingCache[],
): boolean {
  if (!st.points || st.points.length < 2) return true;
  if (st.elevated === true) return true;
  if (st.style === 'monumental_bridge' || st.style === 'viaduct') return true;
  if (
    st.kind === 'rail' ||
    st.kind === 'dirt_path' ||
    st.kind === 'passage' ||
    st.kind === 'alley'
  ) {
    return true;
  }
  const id = st.id;
  if (
    id.startsWith('st-bridge-') ||
    id.startsWith('st-rail-') ||
    id.startsWith('st-runway-') ||
    id.startsWith('st-taxiway-') ||
    id.startsWith('st-sub-') ||
    isExternalHighway(st)
  ) {
    return true;
  }
  if (waters.length === 0) return false;
  // Dense interior sampling (~6u spacing, min 9 samples) so any water/bridge span is caught.
  const len = polylineLength(st.points);
  const sampleCount = Math.min(120, Math.max(9, Math.ceil(len / 6) + 1));
  const samples = samplePolylinePoints(st.points, sampleCount);
  const quay = isQuayStreet(st);
  const start = samples.length >= 3 ? 1 : 0;
  const end = samples.length >= 3 ? samples.length - 1 : samples.length;
  for (let i = start; i < end; i += 1) {
    const [sx, sy] = samples[i];
    if (isPointInsideAnyWater(sx, sy, waters)) return true;
    // Quay centerlines terminate bridge decks flush at the abutment; non-quay roads use strict 0.5u inset.
    if (isPointInsideAnyBridgeDeck(sx, sy, waters, quay ? 2.0 : 0.5)) return true;
  }
  return false;
}

function collectBridgeEndpoints(ctx: MorphologyHookContext): Vec2[] {
  const endpoints: Vec2[] = [];
  for (let i = 0; i < ctx.streets.length; i += 1) {
    const st = ctx.streets[i];
    if (!st.id.startsWith('st-bridge-') || st.points.length < 2) continue;
    endpoints.push(st.points[0], st.points[st.points.length - 1]);
  }
  for (let wi = 0; wi < ctx.waterFeatures.length; wi += 1) {
    const bridges = ctx.waterFeatures[wi].bridges ?? [];
    for (let bi = 0; bi < bridges.length; bi += 1) {
      const br = bridges[bi];
      const halfLen = (br.length ?? Math.max(24, br.width * 4)) * 0.5;
      const dx = Math.cos(br.angle) * halfLen;
      const dy = Math.sin(br.angle) * halfLen;
      endpoints.push(
        [br.position[0] + dx, br.position[1] + dy],
        [br.position[0] - dx, br.position[1] - dy],
      );
    }
  }
  return endpoints;
}

function isCrossRiverApproach(
  st: StreetSegment,
  bridgeEndpoints: readonly Vec2[],
): boolean {
  if (st.kind !== 'arterial' || bridgeEndpoints.length === 0 || st.points.length < 2) {
    return false;
  }
  const tol = Math.max(12, st.width * 2.5);
  const first = st.points[0];
  const last = st.points[st.points.length - 1];
  for (let i = 0; i < bridgeEndpoints.length; i += 1) {
    const ep = bridgeEndpoints[i];
    if (dist(first, ep) <= tol || dist(last, ep) <= tol) {
      return true;
    }
  }
  return false;
}

function minDistToLinearWaters(
  px: number,
  py: number,
  linearWaters: readonly WaterRingCache[],
): number {
  let best = Infinity;
  for (let i = 0; i < linearWaters.length; i += 1) {
    const open = linearWaters[i].open;
    if (open.length < 3) continue;
    const d = minDistToOpenRing(px, py, open);
    if (d < best) best = d;
  }
  return best;
}

function isNearRiverBank(
  st: StreetSegment,
  linearWaters: readonly WaterRingCache[],
  maxDist: number,
): boolean {
  if (linearWaters.length === 0) return false;
  const samples = samplePolylinePoints(st.points, Math.min(7, Math.max(3, st.points.length)));
  let nearCount = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const [sx, sy] = samples[i];
    if (isPointInsideAnyWater(sx, sy, linearWaters)) continue;
    if (minDistToLinearWaters(sx, sy, linearWaters) <= maxDist) {
      nearCount += 1;
    }
  }
  return nearCount >= 2 || (samples.length > 0 && nearCount / samples.length >= 0.4);
}

function computeDominantRiverAngle(waterFeatures: readonly StreetWaterFeature[]): number | null {
  let bestLen = 0;
  let bestAngle: number | null = null;
  for (let i = 0; i < waterFeatures.length; i += 1) {
    const wf = waterFeatures[i];
    if (wf.kind !== 'river' || !wf.centerline || wf.centerline.length < 2) continue;
    const len = polylineLength(wf.centerline);
    if (len > bestLen) {
      const a = wf.centerline[0];
      const b = wf.centerline[wf.centerline.length - 1];
      bestLen = len;
      bestAngle = Math.atan2(b[1] - a[1], b[0] - a[0]);
    }
  }
  return bestAngle;
}

function isCoreDiagonalOrAxis(
  st: StreetSegment,
  cx: number,
  cy: number,
  coreRadius: number,
  riverAngle: number | null,
): boolean {
  if (st.kind !== 'arterial' || st.width < 2.8 || isExternalHighway(st)) return false;
  const len = polylineLength(st.points);
  if (len < Math.max(48, coreRadius * 0.22)) return false;

  const isNamedSpine =
    st.isLandmarkStreet === true ||
    st.id.startsWith('st-art-in-') ||
    st.id.startsWith('st-mon-') ||
    st.id.startsWith('st-imp-axis-');
  const dCore = minDistToPolyline(cx, cy, st.points);
  if (!isNamedSpine && dCore > coreRadius * 0.72) return false;

  if (isNamedSpine) return true;
  if (riverAngle === null) return true;

  const a = st.points[0];
  const b = st.points[st.points.length - 1];
  const streetAngle = Math.atan2(b[1] - a[1], b[0] - a[0]);
  return Math.abs(Math.sin(streetAngle - riverAngle)) >= 0.35;
}

function minInteriorBankDist(
  st: StreetSegment,
  linearWaters: readonly WaterRingCache[],
): number {
  if (linearWaters.length === 0) return Infinity;
  const samples = samplePolylinePoints(st.points, Math.min(9, Math.max(4, st.points.length)));
  let best = Infinity;
  for (let i = 0; i < samples.length; i += 1) {
    const d = minDistToLinearWaters(samples[i][0], samples[i][1], linearWaters);
    if (d < best) best = d;
  }
  return best;
}

function computeMedian(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) * 0.5;
}

function isClearOfObstacles(
  px: number,
  py: number,
  radius: number,
  ctx: MorphologyHookContext,
  waters: readonly WaterRingCache[],
  bridgeEndpoints: readonly Vec2[],
  existingTrees: readonly StreetTreeDot[],
): boolean {
  const [minX, minY, maxX, maxY] = ctx.bounds;
  if (px < minX + 14 || px > maxX - 14 || py < minY + 14 || py > maxY - 14) return false;

  const rxLim = Math.max(60, ctx.rx * 1.12);
  const ryLim = Math.max(60, ctx.ry * 1.12);
  const nx = (px - ctx.cx) / rxLim;
  const ny = (py - ctx.cy) / ryLim;
  if (nx * nx + ny * ny > 1.0) return false;

  // Keep strictly clear of all water polygons and piers.
  for (let i = 0; i < waters.length; i += 1) {
    const w = waters[i];
    if (w.open.length >= 3) {
      if (pointInOpenPolyXY(px, py, w.open)) return false;
      if (minDistToOpenRing(px, py, w.open) < radius + 0.8) return false;
    }
    for (let pi = 0; pi < w.piers.length; pi += 1) {
      const pier = w.piers[pi];
      if (pier.length < 3) continue;
      if (pointInOpenPolyXY(px, py, pier)) return false;
      if (minDistToOpenRing(px, py, pier) < radius + 1.4) return false;
    }
    const bridges = w.feature.bridges ?? [];
    for (let bi = 0; bi < bridges.length; bi += 1) {
      const br = bridges[bi];
      const clearR = Math.max(12, (br.length ?? br.width * 4) * 0.5 + 8);
      if (Math.hypot(px - br.position[0], py - br.position[1]) < clearR) return false;
    }
  }

  for (let i = 0; i < bridgeEndpoints.length; i += 1) {
    if (Math.hypot(px - bridgeEndpoints[i][0], py - bridgeEndpoints[i][1]) < radius + 7.5) {
      return false;
    }
  }

  // Keep clear of all road centerlines and carriageways.
  for (let i = 0; i < ctx.streets.length; i += 1) {
    const st = ctx.streets[i];
    if (!st.points || st.points.length < 2) continue;
    const minClear = st.width * 0.5 + radius + 0.6;
    if (minDistToPolyline(px, py, st.points) < minClear) return false;
  }

  // Keep clear of walls and gate openings.
  for (let i = 0; i < ctx.walls.length; i += 1) {
    const wall = ctx.walls[i];
    const wallClear = wall.thickness * 0.5 + radius + 2.5;
    if (wall.segments && wall.segments.length > 0) {
      for (let si = 0; si < wall.segments.length; si += 1) {
        if (minDistToPolyline(px, py, wall.segments[si]) < wallClear) return false;
      }
    } else if (wall.outerRing.length >= 3) {
      const open = stripClosingDuplicate(wall.outerRing);
      if (minDistToOpenRing(px, py, open) < wallClear) return false;
    }
    for (let gi = 0; gi < wall.gates.length; gi += 1) {
      const gp = wall.gates[gi].position;
      if (Math.hypot(px - gp[0], py - gp[1]) < 9) return false;
    }
  }

  // Keep clear of landmark footprints.
  for (let i = 0; i < ctx.landmarks.length; i += 1) {
    const lm = ctx.landmarks[i];
    if (lm.footprint.length < 3) continue;
    const open = stripClosingDuplicate(lm.footprint);
    if (pointInOpenPolyXY(px, py, open)) return false;
    if (minDistToOpenRing(px, py, open) < radius + 2.0) return false;
  }

  // Keep clear of buildable block interiors (buildings are synthesized after postProcessMacro)
  // and any pre-populated building footprints.
  const zoneLists = [ctx.blocks, ctx.suburbZones];
  for (let zi = 0; zi < zoneLists.length; zi += 1) {
    const zones = zoneLists[zi];
    for (let bi = 0; bi < zones.length; bi += 1) {
      const blk = zones[bi];
      const isOpenSpace =
        blk.kind === 'park' ||
        blk.kind === 'plaza' ||
        blk.kind === 'farm' ||
        blk.intentionalMacroVoid === true;
      if (!isOpenSpace && blk.polygon.length >= 3) {
        const blkOpen = stripClosingDuplicate(blk.polygon);
        if (pointInOpenPolyXY(px, py, blkOpen)) return false;
        if (minDistToOpenRing(px, py, blkOpen) < radius * 0.5) return false;
      }
      const bldgs = blk.buildings;
      for (let k = 0; k < bldgs.length; k += 1) {
        const fp = bldgs[k].polygon;
        if (!fp || fp.length < 3) continue;
        const open = stripClosingDuplicate(fp);
        if (pointInOpenPolyXY(px, py, open)) return false;
        if (minDistToOpenRing(px, py, open) < radius + 1.0) return false;
      }
    }
  }

  // Prevent crowding existing or newly added trees.
  for (let i = 0; i < existingTrees.length; i += 1) {
    const t = existingTrees[i];
    if (Math.hypot(px - t.position[0], py - t.position[1]) < t.radius + radius + 1.2) {
      return false;
    }
  }

  return true;
}

function addRiverPromenadeTrees(
  ctx: MorphologyHookContext,
  waters: readonly WaterRingCache[],
  bridgeEndpoints: readonly Vec2[],
): void {
  // Idempotency: once promenade trees have been seeded for this array/run, never append again.
  let existingPromenade = 0;
  for (let i = 0; i < ctx.trees.length; i += 1) {
    const t = ctx.trees[i];
    if (t.clusterId && t.clusterId.startsWith('river-promenade-')) {
      existingPromenade += 1;
    }
  }
  if (existingPromenade > 0 || populatedPromenadeTrees.has(ctx.trees)) return;
  const placed: Vec2[] = [];
  const budget = MAX_PROMENADE_TREES;
  let added = 0;

  for (let wi = 0; wi < waters.length && added < budget; wi += 1) {
    const wf = waters[wi].feature;
    if (wf.kind !== 'river' || !wf.centerline || wf.centerline.length < 2) continue;
    const cl = wf.centerline;
    const halfWidths =
      wf.riverWidths && wf.riverWidths.length === cl.length
        ? wf.riverWidths.map((w) => w * 0.5)
        : estimateRibbonHalfWidths(wf);
    const fullWidths = halfWidths.map((hw) => hw * 2);
    if (computeMedian(fullWidths) < MIN_RIVER_FULL_WIDTH_FOR_TREES_U) continue;

    const totalLen = polylineLength(cl);
    if (totalLen < MIN_PROMENADE_SPACING_U * 2) continue;

    const startD = totalLen * 0.14;
    const endD = totalLen * 0.86;
    const span = endD - startD;
    if (span < MIN_PROMENADE_SPACING_U) continue;

    const stepCount = Math.min(20, Math.max(4, Math.floor(span / MIN_PROMENADE_SPACING_U)));
    const stepD = span / stepCount;

    for (let s = 0; s <= stepCount && added < budget; s += 1) {
      const targetD = startD + s * stepD;
      const frac = targetD / totalLen;
      const hwIdx = clamp(Math.round(frac * (halfWidths.length - 1)), 0, halfWidths.length - 1);
      const hw = halfWidths[hwIdx] ?? 16;
      const { point, normal } = samplePolylineAtArc(cl, totalLen, targetD);

      for (const side of [-1, 1] as const) {
        if (added >= budget) break;
        const radius = deterministicTreeRadius(wi, s, side);
        const offsets = [hw + 2.6, hw + 4.2, hw + 6.5, hw + 8.5, hw + 10.5, hw + 12.5];

        for (let oi = 0; oi < offsets.length; oi += 1) {
          const distFromCenter = offsets[oi];
          const tx = point[0] + normal[0] * side * distFromCenter;
          const ty = point[1] + normal[1] * side * distFromCenter;

          let tooClose = false;
          for (let pi = 0; pi < placed.length; pi += 1) {
            if (Math.hypot(tx - placed[pi][0], ty - placed[pi][1]) < MIN_PROMENADE_SPACING_U * 0.85) {
              tooClose = true;
              break;
            }
          }
          if (tooClose) continue;

          if (!isClearOfObstacles(tx, ty, radius, ctx, waters, bridgeEndpoints, ctx.trees)) {
            continue;
          }

          ctx.trees.push({
            position: roundPt([tx, ty]),
            radius,
            kind: 'avenue',
            clusterId: side === 1 ? 'river-promenade-a' : 'river-promenade-b',
          });
          placed.push([tx, ty]);
          added += 1;
          break;
        }
      }
    }
  }
  populatedPromenadeTrees.add(ctx.trees);
}

/**
 * Applies `river_metropolis` macro boulevard hierarchy and riverbank promenade
 * refinements without mutating bridge decks, piers, or water geometry.
 */
export function applyRiverMacro(ctx: MorphologyHookContext): void {
  const waters: WaterRingCache[] = ctx.waterFeatures.map((feature) => ({
    feature,
    open: stripClosingDuplicate(feature.polygon),
    piers: (feature.piers ?? []).map((p) => stripClosingDuplicate(p)),
    isLinearWater: feature.kind === 'river' || feature.kind === 'canal',
  }));
  const linearWaters = waters.filter((w) => w.isLinearWater);
  const bridgeEndpoints = collectBridgeEndpoints(ctx);
  const riverAngle = computeDominantRiverAngle(ctx.waterFeatures);
  const coreRadius = Math.max(80, Math.min(ctx.rx, ctx.ry));
  const skipWidening =
    widenedStreetArrays.has(ctx.streets) || ctx.streets.some((s) => s.treeAllee === true);

  const widenCandidates: ArterialCandidate[] = [];

  for (let i = 0; i < ctx.streets.length; i += 1) {
    const st = ctx.streets[i];
    if (isProtectedOrBridgeStreet(st, waters)) continue;

    const len = polylineLength(st.points);
    const quay = isQuayStreet(st);
    const minLen = quay ? 16 : Math.max(24, st.width * 3.0);
    if (len < minLen) continue;

    const approach = isCrossRiverApproach(st, bridgeEndpoints);
    const nearBank =
      (st.kind === 'arterial' || (st.kind === 'street' && st.width >= 2.2)) &&
      linearWaters.length > 0 &&
      isNearRiverBank(st, linearWaters, st.kind === 'arterial' ? 32 : 20);
    const coreAxis = isCoreDiagonalOrAxis(st, ctx.cx, ctx.cy, coreRadius, riverAngle);

    if (quay || approach || nearBank || coreAxis) {
      st.treeAllee = true;
    }

    if (
      !skipWidening &&
      st.kind === 'arterial' &&
      st.width >= 3.0 &&
      !isExternalHighway(st) &&
      len >= Math.max(40, coreRadius * 0.25)
    ) {
      const dCore = minDistToPolyline(ctx.cx, ctx.cy, st.points);
      const isNamedSpine =
        st.isLandmarkStreet === true ||
        st.id.startsWith('st-mon-') ||
        st.id.startsWith('st-imp-axis-');
      let score = 0;
      if (quay) score += 45;
      if (approach) score += 38;
      if (isNamedSpine) score += 30;
      if (st.id.startsWith('st-art-in-')) score += 22;
      score += Math.min(25, len * 0.08);
      score += Math.max(0, 20 - (dCore / coreRadius) * 20);

      widenCandidates.push({
        seg: st,
        score,
        isQuay: quay,
        minRiverBankDist: quay ? minInteriorBankDist(st, linearWaters) : Infinity,
      });
    }
  }

  widenCandidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.seg.id < b.seg.id ? -1 : a.seg.id > b.seg.id ? 1 : 0;
  });

  const selectedCount = Math.min(MAX_WIDENED_ARTERIALS, widenCandidates.length);
  for (let rank = 0; rank < selectedCount; rank += 1) {
    const cand = widenCandidates[rank];
    const st = cand.seg;
    const factor =
      selectedCount <= 1
        ? 1.12
        : MAX_WIDEN_FACTOR -
          (rank / (selectedCount - 1)) * (MAX_WIDEN_FACTOR - MIN_WIDEN_FACTOR);
    let targetW = Math.min(MAX_WIDENED_WIDTH_U, st.width * factor);
    if (cand.isQuay && Number.isFinite(cand.minRiverBankDist)) {
      const bankCappedW = (cand.minRiverBankDist - QUAY_BANK_CLEARANCE_U) * 2;
      if (bankCappedW < st.width * MIN_WIDEN_FACTOR) {
        st.treeAllee = true;
        continue;
      }
      targetW = Math.min(targetW, bankCappedW);
    }
    if (targetW > st.width) {
      st.width = r2(targetW);
    }
    st.treeAllee = true;
  }
  widenedStreetArrays.add(ctx.streets);

  if (waters.length > 0) {
    addRiverPromenadeTrees(ctx, waters, bridgeEndpoints);
  }
}
