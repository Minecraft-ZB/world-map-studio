/**
 * World Map Studio — Organic Medieval Macro Morphology Hook
 * (`src/generators/city/morphologies/organicMacro.ts`)
 *
 * Evokes 1572 Tudor London's wall-vs-pasture contrast and 1739 Moscow's
 * Bely/Zemlyanoy Gorod boulevard rings while preserving 100% of existing
 * street geometry (zero moved/deleted segments, zero bridge disruption):
 *   1. Tags wall-hugging ring arterials and the top 3–5 primary gate arterials
 *      with `treeAllee: true` while leaving existing street widths untouched
 *      (idempotent, zero junction fillet expansion).
 *   2. Scatters up to 45 organic hedgerow grove trees strictly outside the
 *      outermost wall ring, favoring riverbank bends and open pasture margins
 *      with strict keep-outs against water, roads, blocks, buildings, and
 *      landmarks.
 */

import type {
  StreetSegment,
  StreetTreeDot,
  StreetWallRing,
} from '../../../schema/engine-contract';
import type { Vec2 } from '../../../schema/types';
import { clamp, dist } from '../../../engine/geometry';
import {
  bboxOfPts,
  minDistToOpenRing,
  pointInOpenPolyXY,
  pointToSegDistSq,
  r2,
  roundPt,
  signedArea,
  stripClosingDuplicate,
} from '../../buildingSynthesizer';
import type { MorphologyHookContext } from './types';

const MAX_ADDED_TREES = 45;
const GROVE_CLUSTER_PREFIX = 'om-grove-';
const MIN_ARTERIAL_LENGTH = 16;
const MIN_GATE_ARTERIAL_WIDTH = 2.2;
const MAX_TOP_GATE_ARTERIALS_WITH_RINGS = 4;
const MAX_TOP_GATE_ARTERIALS_WITHOUT_RINGS = 5;

interface PolyObstacle {
  readonly open: Vec2[];
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

interface WallRingCache extends PolyObstacle {
  readonly wall: StreetWallRing;
  readonly area: number;
  readonly moatOpen: Vec2[] | null;
  readonly moatBbox: PolyObstacle | null;
}

interface SegObstacle {
  readonly ax: number;
  readonly ay: number;
  readonly bx: number;
  readonly by: number;
  readonly halfW: number;
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

interface PlacedTree {
  readonly x: number;
  readonly y: number;
  readonly r: number;
  readonly clusterId?: string;
}

function makePolyObstacle(raw: readonly Vec2[] | undefined): PolyObstacle | null {
  if (!raw || raw.length < 3) return null;
  const open = stripClosingDuplicate(raw);
  if (open.length < 3) return null;
  const bb = bboxOfPts(open);
  return {
    open,
    minX: bb.minX,
    minY: bb.minY,
    maxX: bb.maxX,
    maxY: bb.maxY,
  };
}

function polylineLength(pts: readonly Vec2[]): number {
  let len = 0;
  for (let i = 1; i < pts.length; i += 1) {
    len += dist(pts[i - 1], pts[i]);
  }
  return len;
}

function samplePolyline(pts: readonly Vec2[], maxSamples = 16): Vec2[] {
  if (pts.length <= maxSamples) return pts.slice();
  const out: Vec2[] = [];
  const step = (pts.length - 1) / (maxSamples - 1);
  for (let i = 0; i < maxSamples; i += 1) {
    out.push(pts[Math.round(i * step)]);
  }
  return out;
}

function isEligibleArterial(st: StreetSegment): boolean {
  if (
    st.kind !== 'arterial' ||
    st.elevated ||
    st.style === 'monumental_bridge' ||
    st.style === 'viaduct' ||
    st.points.length < 2
  ) {
    return false;
  }
  const id = st.id;
  if (
    id.startsWith('st-bridge-') ||
    id.startsWith('st-sub-') ||
    id.startsWith('st-rail-') ||
    id.startsWith('st-runway-') ||
    id.startsWith('st-taxi')
  ) {
    return false;
  }
  return polylineLength(st.points) >= MIN_ARTERIAL_LENGTH;
}

function isExplicitRingId(id: string): boolean {
  return (
    id === 'st-art-in-open-ring' ||
    id.startsWith('st-art-in-open-ring-') ||
    /^st-(?:ring|wall|boulevard)(?:-|$)/i.test(id)
  );
}

function isWallHuggingRingRoad(
  st: StreetSegment,
  walls: readonly WallRingCache[],
  center: Vec2,
  minRadius: number,
): { matched: boolean; isOuter: boolean } {
  if (walls.length === 0 || st.points.length < 3) {
    return { matched: false, isOuter: false };
  }
  const samples = samplePolyline(st.points, 16);
  let totalAbsTurn = 0;
  let prevAng = Math.atan2(samples[0][1] - center[1], samples[0][0] - center[0]);
  for (let i = 1; i < samples.length; i += 1) {
    const ang = Math.atan2(samples[i][1] - center[1], samples[i][0] - center[0]);
    let d = ang - prevAng;
    while (d > Math.PI) d -= Math.PI * 2;
    while (d < -Math.PI) d += Math.PI * 2;
    totalAbsTurn += Math.abs(d);
    prevAng = ang;
  }
  if (totalAbsTurn < 0.45) {
    return { matched: false, isOuter: false };
  }

  for (let wi = 0; wi < walls.length; wi += 1) {
    const wc = walls[wi];
    const band = Math.max(wc.wall.thickness * 4.0, minRadius * 0.16, 18);
    let insideBand = 0;
    for (let si = 0; si < samples.length; si += 1) {
      const p = samples[si];
      if (minDistToOpenRing(p[0], p[1], wc.open) <= band) {
        insideBand += 1;
      }
    }
    if (insideBand / samples.length >= 0.65) {
      return { matched: true, isOuter: wi === 0 };
    }
  }
  return { matched: false, isOuter: false };
}

function meanDistFromCenter(pts: readonly Vec2[], center: Vec2): number {
  let sum = 0;
  for (let i = 0; i < pts.length; i += 1) {
    sum += dist(pts[i], center);
  }
  return pts.length > 0 ? sum / pts.length : 0;
}

function upgradeBoulevardHierarchy(
  ctx: MorphologyHookContext,
  wallsSortedOuterFirst: readonly WallRingCache[],
): void {
  const minRadius = Math.max(20, Math.min(ctx.rx, ctx.ry));
  const ringIds = new Set<string>();
  const outerRingIds = new Set<string>();
  const candidates: Array<{ st: StreetSegment; len: number; meanR: number }> = [];

  for (let i = 0; i < ctx.streets.length; i += 1) {
    const st = ctx.streets[i];
    if (!isEligibleArterial(st)) continue;
    const len = polylineLength(st.points);
    const meanR = meanDistFromCenter(st.points, ctx.center);

    if (isExplicitRingId(st.id)) {
      ringIds.add(st.id);
      if (
        st.id === 'st-art-in-open-ring' ||
        st.id.startsWith('st-art-in-open-ring-') ||
        st.id.startsWith('st-wall-') ||
        meanR >= minRadius * 0.52
      ) {
        outerRingIds.add(st.id);
      }
      continue;
    }

    const hug = isWallHuggingRingRoad(st, wallsSortedOuterFirst, ctx.center, minRadius);
    if (hug.matched) {
      ringIds.add(st.id);
      if (hug.isOuter || meanR >= minRadius * 0.52) {
        outerRingIds.add(st.id);
      }
      continue;
    }

    if (st.width >= MIN_GATE_ARTERIAL_WIDTH) {
      candidates.push({ st, len, meanR });
    }
  }

  // Prefer widest primary gate/main arterials, then longest, then deterministic ID.
  candidates.sort((a, b) => {
    const dw = b.st.width - a.st.width;
    if (Math.abs(dw) > 1e-6) return dw;
    const dl = b.len - a.len;
    if (Math.abs(dl) > 1e-6) return dl;
    return a.st.id.localeCompare(b.st.id);
  });

  const maxGates =
    ringIds.size > 0
      ? MAX_TOP_GATE_ARTERIALS_WITH_RINGS
      : MAX_TOP_GATE_ARTERIALS_WITHOUT_RINGS;

  const selectedGates = new Set<string>();
  // Bias slightly toward main inward/outward gate corridors without excluding other top arterials.
  const gatePreferred = candidates.filter(
    (c) =>
      c.st.id.startsWith('st-art-in-') ||
      c.st.id.startsWith('st-ext-') ||
      c.st.id.startsWith('st-mon-'),
  );
  const pool = gatePreferred.length >= 3 ? [...gatePreferred, ...candidates] : candidates;
  for (let i = 0; i < pool.length && selectedGates.size < maxGates; i += 1) {
    selectedGates.add(pool[i].st.id);
  }

  for (let i = 0; i < ctx.streets.length; i += 1) {
    const st = ctx.streets[i];
    if (!ringIds.has(st.id) && !selectedGates.has(st.id)) continue;

    // Preserve exact road widths so building/junction clearances stay 0-overlap; tag boulevard trees only.
    st.treeAllee = true;
  }
}

function insidePolyWithMargin(
  x: number,
  y: number,
  obs: PolyObstacle,
  margin: number,
): boolean {
  if (
    x < obs.minX - margin ||
    x > obs.maxX + margin ||
    y < obs.minY - margin ||
    y > obs.maxY + margin
  ) {
    return false;
  }
  if (pointInOpenPolyXY(x, y, obs.open)) return true;
  return margin > 0 && minDistToOpenRing(x, y, obs.open) < margin;
}

function buildWallCaches(walls: readonly StreetWallRing[]): WallRingCache[] {
  const caches: WallRingCache[] = [];
  for (let i = 0; i < walls.length; i += 1) {
    const wall = walls[i];
    const poly = makePolyObstacle(wall.outerRing);
    if (!poly) continue;
    const area = Math.abs(signedArea(poly.open));
    const moatBbox = wall.hasMoat ? makePolyObstacle(wall.moatOuterRing) : null;
    caches.push({
      wall,
      open: poly.open,
      minX: poly.minX,
      minY: poly.minY,
      maxX: poly.maxX,
      maxY: poly.maxY,
      area,
      moatOpen: moatBbox ? moatBbox.open : null,
      moatBbox,
    });
  }
  caches.sort((a, b) => b.area - a.area);
  return caches;
}

function rayWallPoint(
  center: Vec2,
  ang: number,
  wallOpen: readonly Vec2[],
  fallbackR: number,
): Vec2 {
  const dx = Math.cos(ang);
  const dy = Math.sin(ang);
  let bestT = -1;
  const n = wallOpen.length;
  for (let i = 0; i < n; i += 1) {
    const p = wallOpen[i];
    const q = wallOpen[(i + 1) % n];
    const sx = q[0] - p[0];
    const sy = q[1] - p[1];
    const den = dx * sy - dy * sx;
    if (Math.abs(den) < 1e-10) continue;
    const qx = p[0] - center[0];
    const qy = p[1] - center[1];
    const t = (qx * sy - qy * sx) / den;
    const u = (qx * dy - qy * dx) / den;
    if (t > 0 && u >= -1e-6 && u <= 1 + 1e-6 && t > bestT) {
      bestT = t;
    }
  }
  const r = bestT > 0 ? bestT : fallbackR;
  return [center[0] + dx * r, center[1] + dy * r];
}

function scatterOuterHedgerowGroves(
  ctx: MorphologyHookContext,
  outerWall: WallRingCache | null,
): void {
  // Idempotency guard: avoid duplicating hedgerow trees on repeated calls.
  if (ctx.trees.some((t) => t.clusterId?.startsWith(GROVE_CLUSTER_PREFIX))) {
    return;
  }

  const rng = ctx.rng.fork('organic-macro-groves');
  const [bMinX, bMinY, bMaxX, bMaxY] = ctx.bounds;
  const minR = Math.max(40, Math.min(ctx.rx, ctx.ry));
  const scale = clamp(minR / 280, 0.55, 1.3);
  const rMin = r2(2.6 * scale);
  const rMax = r2(4.9 * scale);

  const waterObs: Array<PolyObstacle & { kind: string }> = [];
  for (let i = 0; i < ctx.waterFeatures.length; i += 1) {
    const wf = ctx.waterFeatures[i];
    const poly = makePolyObstacle(wf.polygon);
    if (poly) waterObs.push({ ...poly, kind: wf.kind });
  }

  const streetSegs: SegObstacle[] = [];
  for (let i = 0; i < ctx.streets.length; i += 1) {
    const st = ctx.streets[i];
    const pts = st.points;
    if (pts.length < 2) continue;
    const halfW = Math.max(1, st.width * 0.5);
    for (let j = 1; j < pts.length; j += 1) {
      const a = pts[j - 1];
      const b = pts[j];
      streetSegs.push({
        ax: a[0],
        ay: a[1],
        bx: b[0],
        by: b[1],
        halfW,
        minX: Math.min(a[0], b[0]) - halfW,
        minY: Math.min(a[1], b[1]) - halfW,
        maxX: Math.max(a[0], b[0]) + halfW,
        maxY: Math.max(a[1], b[1]) + halfW,
      });
    }
  }

  const zoneObs: PolyObstacle[] = [];
  const buildingObs: PolyObstacle[] = [];
  for (const list of [ctx.blocks, ctx.suburbZones]) {
    for (let i = 0; i < list.length; i += 1) {
      const blk = list[i];
      // Skip outer farmland parcels so Phase B pasture hedgerows can populate open fields;
      // any actual building footprints on any block are still blocked via buildingObs below.
      if (blk.kind !== 'farm') {
        const poly = makePolyObstacle(blk.polygon);
        if (poly) zoneObs.push(poly);
      }
      if (blk.buildings) {
        for (let bi = 0; bi < blk.buildings.length; bi += 1) {
          const bp = makePolyObstacle(blk.buildings[bi].polygon);
          if (bp) buildingObs.push(bp);
        }
      }
    }
  }

  const landmarkObs: Array<{ poly: PolyObstacle | null; wings: PolyObstacle[]; pos: Vec2 }> = [];
  for (let i = 0; i < ctx.landmarks.length; i += 1) {
    const lm = ctx.landmarks[i];
    const wings: PolyObstacle[] = [];
    if (lm.wings) {
      for (let wi = 0; wi < lm.wings.length; wi += 1) {
        const wp = makePolyObstacle(lm.wings[wi]);
        if (wp) wings.push(wp);
      }
    }
    landmarkObs.push({
      poly: makePolyObstacle(lm.footprint),
      wings,
      pos: lm.position,
    });
  }

  const placedTrees: PlacedTree[] = ctx.trees.map((t) => ({
    x: t.position[0],
    y: t.position[1],
    r: t.radius,
    clusterId: t.clusterId,
  }));

  const wallMarginBase = outerWall ? Math.max(outerWall.wall.thickness * 1.6, 6) : 0;

  const isPosClear = (x: number, y: number, r: number, clusterId: string): boolean => {
    const edgePad = r + 4;
    if (
      x < bMinX + edgePad ||
      x > bMaxX - edgePad ||
      y < bMinY + edgePad ||
      y > bMaxY - edgePad
    ) {
      return false;
    }

    if (outerWall) {
      if (insidePolyWithMargin(x, y, outerWall, Math.max(wallMarginBase, r + 5))) {
        return false;
      }
      if (outerWall.moatBbox && insidePolyWithMargin(x, y, outerWall.moatBbox, r + 4)) {
        return false;
      }
    } else if (dist([x, y], ctx.center) < minR * 0.85) {
      return false;
    }

    for (let i = 0; i < waterObs.length; i += 1) {
      if (insidePolyWithMargin(x, y, waterObs[i], r + 4.5)) return false;
    }

    for (let i = 0; i < streetSegs.length; i += 1) {
      const s = streetSegs[i];
      const pad = r + 4.5;
      if (
        x < s.minX - pad ||
        x > s.maxX + pad ||
        y < s.minY - pad ||
        y > s.maxY + pad
      ) {
        continue;
      }
      const minD = s.halfW + pad;
      if (pointToSegDistSq(x, y, s.ax, s.ay, s.bx, s.by) < minD * minD) {
        return false;
      }
    }

    for (let i = 0; i < zoneObs.length; i += 1) {
      if (insidePolyWithMargin(x, y, zoneObs[i], r + 2.5)) return false;
    }

    for (let i = 0; i < buildingObs.length; i += 1) {
      if (insidePolyWithMargin(x, y, buildingObs[i], r + 3)) return false;
    }

    for (let i = 0; i < landmarkObs.length; i += 1) {
      const lm = landmarkObs[i];
      if (dist([x, y], lm.pos) < r + 6) return false;
      if (lm.poly && insidePolyWithMargin(x, y, lm.poly, r + 4.5)) return false;
      for (let wi = 0; wi < lm.wings.length; wi += 1) {
        if (insidePolyWithMargin(x, y, lm.wings[wi], r + 4)) return false;
      }
    }

    for (let i = 0; i < ctx.marketStalls.length; i += 1) {
      const st = ctx.marketStalls[i];
      const sr = Math.max(st.width, st.height) * 0.6 + r + 3.5;
      if (dist([x, y], st.center) < sr) return false;
    }

    for (let i = 0; i < placedTrees.length; i += 1) {
      const pt = placedTrees[i];
      const dx = x - pt.x;
      const dy = y - pt.y;
      const sameCluster = pt.clusterId === clusterId;
      const minSep = pt.clusterId?.startsWith(GROVE_CLUSTER_PREFIX)
        ? sameCluster
          ? (pt.r + r) * 0.68
          : pt.r + r + 6
        : pt.r + r + 1.2;
      if (dx * dx + dy * dy < minSep * minSep) return false;
    }

    return true;
  };

  let added = 0;
  let clusterSeq = 0;

  const growCluster = (seedX: number, seedY: number, minCount: number, maxCount: number): void => {
    if (added >= MAX_ADDED_TREES) return;
    const target = Math.min(rng.nextInt(minCount, maxCount), MAX_ADDED_TREES - added);
    if (target <= 0) return;

    const clusterId = `${GROVE_CLUSTER_PREFIX}${clusterSeq}`;
    const local: PlacedTree[] = [];

    for (let attempt = 0; attempt < 4; attempt += 1) {
      const ang = rng.range(0, Math.PI * 2);
      const off = attempt === 0 ? rng.range(0, 2.5 * scale) : rng.range(2.5 * scale, 10 * scale);
      const ax = seedX + Math.cos(ang) * off;
      const ay = seedY + Math.sin(ang) * off;
      const ar = r2(rng.range(rMin, rMax));
      if (isPosClear(ax, ay, ar, clusterId)) {
        const dot: StreetTreeDot = {
          position: roundPt([ax, ay]),
          radius: ar,
          kind: 'grove',
          clusterId,
        };
        ctx.trees.push(dot);
        const rec: PlacedTree = { x: dot.position[0], y: dot.position[1], r: ar, clusterId };
        placedTrees.push(rec);
        local.push(rec);
        added += 1;
        break;
      }
    }
    if (local.length === 0) return;
    clusterSeq += 1;

    let fails = 0;
    while (local.length < target && added < MAX_ADDED_TREES && fails < target * 4) {
      const parent = local[rng.nextInt(0, local.length - 1)];
      const cr = r2(rng.range(rMin, rMax));
      const ang = rng.range(0, Math.PI * 2);
      const step = rng.range((parent.r + cr) * 0.72, (parent.r + cr) * 1.18);
      const px = parent.x + Math.cos(ang) * step;
      const py = parent.y + Math.sin(ang) * step;
      if (isPosClear(px, py, cr, clusterId)) {
        const dot: StreetTreeDot = {
          position: roundPt([px, py]),
          radius: cr,
          kind: 'grove',
          clusterId,
        };
        ctx.trees.push(dot);
        const rec: PlacedTree = { x: dot.position[0], y: dot.position[1], r: cr, clusterId };
        placedTrees.push(rec);
        local.push(rec);
        added += 1;
      } else {
        fails += 1;
      }
    }
  };

  // Phase A: riverbank hedgerow groves outside the city wall (up to ~18 trees).
  const riverBudget = Math.min(18, MAX_ADDED_TREES);
  const riverAnchors: Vec2[] = [];
  for (let i = 0; i < waterObs.length; i += 1) {
    const wf = waterObs[i];
    if (wf.kind !== 'river') continue;
    const step = Math.max(1, Math.floor(wf.open.length / 10));
    for (let k = 0; k < wf.open.length; k += step) {
      const p0 = wf.open[k];
      const p1 = wf.open[(k + 1) % wf.open.length];
      const dx = p1[0] - p0[0];
      const dy = p1[1] - p0[1];
      const segLen = Math.hypot(dx, dy);
      if (segLen < 1e-4) continue;
      const nx = -dy / segLen;
      const ny = dx / segLen;
      const offset = rMax + rng.range(10 * scale, 28 * scale);
      for (const side of [-1, 1] as const) {
        const ax = p0[0] + nx * offset * side;
        const ay = p0[1] + ny * offset * side;
        if (pointInOpenPolyXY(ax, ay, wf.open)) continue;
        if (outerWall && insidePolyWithMargin(ax, ay, outerWall, wallMarginBase)) continue;
        riverAnchors.push([ax, ay]);
      }
    }
  }
  const shuffledRiver = rng.shuffle(riverAnchors);
  for (let i = 0; i < shuffledRiver.length && added < riverBudget; i += 1) {
    growCluster(shuffledRiver[i][0], shuffledRiver[i][1], 3, 5);
  }

  // Phase B: outer-wall pasture hedgerow clusters distributed around the perimeter.
  const angleSlots = 16;
  const basePhase = rng.range(0, Math.PI * 2);
  const slotIndices = rng.shuffle(Array.from({ length: angleSlots }, (_, idx) => idx));
  const fallbackR = Math.max(ctx.rx, ctx.ry) * 0.96;

  for (let i = 0; i < slotIndices.length && added < MAX_ADDED_TREES; i += 1) {
    const slot = slotIndices[i];
    const ang = basePhase + (slot / angleSlots) * Math.PI * 2 + rng.range(-0.14, 0.14);
    const origin = outerWall
      ? rayWallPoint(ctx.center, ang, outerWall.open, fallbackR)
      : [
          ctx.center[0] + Math.cos(ang) * fallbackR,
          ctx.center[1] + Math.sin(ang) * fallbackR,
        ];
    const outward = outerWall
      ? wallMarginBase + (outerWall.moatBbox ? 14 * scale : 0) + rng.range(10 * scale, 48 * scale)
      : rng.range(8 * scale, 42 * scale);
    const sx = origin[0] + Math.cos(ang) * outward;
    const sy = origin[1] + Math.sin(ang) * outward;
    growCluster(sx, sy, 3, 6);
  }
}

export function applyOrganicMacro(ctx: MorphologyHookContext): void {
  const wallsSortedOuterFirst = buildWallCaches(ctx.walls);
  upgradeBoulevardHierarchy(ctx, wallsSortedOuterFirst);
  scatterOuterHedgerowGroves(ctx, wallsSortedOuterFirst[0] ?? null);
}
