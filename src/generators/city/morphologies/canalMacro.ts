/**
 * World Map Studio — `canal_venice` Macro Morphology Hook
 * (`src/generators/city/morphologies/canalMacro.ts`)
 *
 * Dual-mode post-macro hook supporting:
 *   1. `amsterdam_ring` / `default` (1662 Amsterdam Golden Age Grachtengordel):
 *      Tags non-water, non-bridge canal-bank embankments and parallel arterials
 *      with `treeAllee: true` while keeping road widths and canal geometry intact.
 *   2. `jiangnan_watertown` (Jiangnan Wuzhen / Xitang watertown):
 *      Preserves slender waterside flagstone lanes (never widens canal-side alleys
 *      and strips `treeAllee` from quays/alleys), tagging `treeAllee: true` only on
 *      the outermost land-entry main arterials clear of canals.
 *   3. Cross-water / bridge calibration:
 *      Never mutates `waterFeatures` geometry and ensures bridge decks, elevated
 *      spans, external highways, and cross-water axes never carry `treeAllee`.
 *   4. Outer woodland backdrop / defense greenbelt:
 *      Plants up to 45 deterministic `kind: 'grove'` trees (`canal-woodland-*`)
 *      strictly outside water, bridges, piers, road half-widths, buildable blocks,
 *      landmarks, walls/moats, and existing trees.
 *
 * Strictly idempotent (WeakSets + existing `canal-woodland-*` check) and zero
 * external RNG pollution (`ctx.rng.fork('canal-macro')`).
 */

import type {
  StreetBridgeSpec,
  StreetSegment,
  StreetTreeDot,
  StreetWallRing,
  StreetWaterFeature,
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

const MAX_WOODLAND_TREES = 45;
const WOODLAND_CLUSTER_PREFIX = 'canal-woodland-';
const AMSTERDAM_RING_ID = 'wf-can-amsterdam-ring';
const MAX_WATERTOWN_ENTRY_ALLEES = 6;
const MIN_STREET_LENGTH_AMSTERDAM = 12;
const MIN_STREET_LENGTH_WATERTOWN = 18;

const processedContexts = new WeakSet<MorphologyHookContext>();
const processedStreetArrays = new WeakSet<StreetSegment[]>();
const processedTreeArrays = new WeakSet<StreetTreeDot[]>();

interface PolyObstacle {
  readonly open: Vec2[];
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

interface WaterObstacle extends PolyObstacle {
  readonly feature: StreetWaterFeature;
  readonly piers: PolyObstacle[];
  readonly bridges: readonly StreetBridgeSpec[];
}

interface WallCache extends PolyObstacle {
  readonly wall: StreetWallRing;
  readonly area: number;
  readonly moat: PolyObstacle | null;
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

function inBBox(px: number, py: number, poly: PolyObstacle, pad: number): boolean {
  return (
    px >= poly.minX - pad &&
    px <= poly.maxX + pad &&
    py >= poly.minY - pad &&
    py <= poly.maxY + pad
  );
}

function insidePolyWithMargin(px: number, py: number, poly: PolyObstacle, margin: number): boolean {
  if (!inBBox(px, py, poly, margin)) return false;
  if (pointInOpenPolyXY(px, py, poly.open)) return true;
  if (margin <= 0) return false;
  return minDistToOpenRing(px, py, poly.open) < margin;
}

function polylineLength(pts: readonly Vec2[]): number {
  let total = 0;
  for (let i = 1; i < pts.length; i += 1) {
    total += dist(pts[i - 1], pts[i]);
  }
  return total;
}

interface InteriorSample {
  readonly x: number;
  readonly y: number;
  readonly nx: number;
  readonly ny: number;
}

/**
 * Generates dense strictly-interior samples along a polyline with unit normals.
 * Only skipped when `pts.length <= 1`.
 */
function sampleInteriorPoints(
  pts: readonly Vec2[],
  maxStep = 1.0,
  maxSamples = 2500,
): InteriorSample[] {
  if (pts.length <= 1) return [];
  const total = polylineLength(pts);
  if (total <= 1e-6) {
    return [{ x: pts[0][0], y: pts[0][1], nx: 0, ny: 1 }];
  }
  const count = clamp(Math.ceil(total / maxStep) + 1, 5, maxSamples);
  const out: InteriorSample[] = [];
  let segIdx = 1;
  let segStartDist = 0;
  let segLen = dist(pts[0], pts[1]);

  for (let s = 1; s < count - 1; s += 1) {
    const targetD = (s / (count - 1)) * total;
    while (segIdx < pts.length - 1 && segStartDist + segLen < targetD) {
      segStartDist += segLen;
      segIdx += 1;
      segLen = dist(pts[segIdx - 1], pts[segIdx]);
    }
    const a = pts[segIdx - 1];
    const b = pts[segIdx];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const t = segLen > 1e-9 ? clamp((targetD - segStartDist) / segLen, 0, 1) : 0;
    const nx = segLen > 1e-9 ? -dy / segLen : 0;
    const ny = segLen > 1e-9 ? dx / segLen : 1;
    out.push({ x: a[0] + dx * t, y: a[1] + dy * t, nx, ny });
  }
  if (out.length === 0) {
    const a = pts[0];
    const b = pts[pts.length - 1];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const l = Math.hypot(dx, dy);
    out.push({
      x: (a[0] + b[0]) * 0.5,
      y: (a[1] + b[1]) * 0.5,
      nx: l > 1e-9 ? -dy / l : 0,
      ny: l > 1e-9 ? dx / l : 1,
    });
  }
  return out;
}

function computeAlleeOffset(st: StreetSegment, metersPerUnit: number): number {
  const unitScale = clamp(1.4 / Math.max(0.01, metersPerUnit || 1), 0.35, 1.15);
  return st.width * 0.5 + Math.max(1.4, 2.3 * unitScale);
}

function buildWaterObstacles(features: readonly StreetWaterFeature[]): WaterObstacle[] {
  const out: WaterObstacle[] = [];
  for (let i = 0; i < features.length; i += 1) {
    const wf = features[i];
    const poly = makePolyObstacle(wf.polygon);
    if (!poly) continue;
    const piers: PolyObstacle[] = [];
    const rawPiers = wf.piers ?? [];
    for (let pi = 0; pi < rawPiers.length; pi += 1) {
      const po = makePolyObstacle(rawPiers[pi]);
      if (po) piers.push(po);
    }
    out.push({
      ...poly,
      feature: wf,
      piers,
      bridges: wf.bridges ?? [],
    });
  }
  return out;
}

function buildWallCaches(walls: readonly StreetWallRing[]): WallCache[] {
  const out: WallCache[] = [];
  for (let i = 0; i < walls.length; i += 1) {
    const wall = walls[i];
    const poly = makePolyObstacle(wall.outerRing);
    if (!poly) continue;
    const moat = wall.hasMoat ? makePolyObstacle(wall.moatOuterRing) : null;
    out.push({
      ...poly,
      wall,
      area: Math.abs(signedArea(poly.open)),
      moat,
    });
  }
  out.sort((a, b) => b.area - a.area);
  return out;
}

function isPointInBridgeDeck(
  px: number,
  py: number,
  br: StreetBridgeSpec,
  endInset: number,
  extraWidth: number,
): boolean {
  const rawHalfLen = (br.length ?? Math.max(24, br.width * 4)) * 0.5;
  const halfLen = Math.max(1.5, rawHalfLen - endInset);
  const halfW = br.width * 0.5 + extraWidth;
  const dx = px - br.position[0];
  const dy = py - br.position[1];
  const cs = Math.cos(br.angle);
  const sn = Math.sin(br.angle);
  const along = dx * cs + dy * sn;
  const across = -dx * sn + dy * cs;
  return Math.abs(along) <= halfLen && Math.abs(across) <= halfW;
}

/** Exact Liang–Barsky 2D segment vs oriented bridge deck OBB intersection. */
function segIntersectsBridgeDeck(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  br: StreetBridgeSpec,
  endInset: number,
  extraWidth: number,
): boolean {
  const rawHalfLen = (br.length ?? Math.max(24, br.width * 4)) * 0.5;
  const halfLen = Math.max(1.5, rawHalfLen - endInset);
  const halfW = br.width * 0.5 + extraWidth;
  const cs = Math.cos(br.angle);
  const sn = Math.sin(br.angle);
  const ox = br.position[0];
  const oy = br.position[1];
  const x0 = (ax - ox) * cs + (ay - oy) * sn;
  const y0 = -(ax - ox) * sn + (ay - oy) * cs;
  const x1 = (bx - ox) * cs + (by - oy) * sn;
  const y1 = -(bx - ox) * sn + (by - oy) * cs;
  const dx = x1 - x0;
  const dy = y1 - y0;

  let t0 = 0;
  let t1 = 1;
  const clip = (p: number, q: number): boolean => {
    if (Math.abs(p) < 1e-12) return q >= 0;
    const r = q / p;
    if (p < 0) {
      if (r > t1) return false;
      if (r > t0) t0 = r;
    } else {
      if (r < t0) return false;
      if (r < t1) t1 = r;
    }
    return true;
  };
  if (
    !clip(-dx, x0 + halfLen) ||
    !clip(dx, halfLen - x0) ||
    !clip(-dy, y0 + halfW) ||
    !clip(dy, halfW - y0)
  ) {
    return false;
  }
  return t1 >= t0 && t1 > 1e-4 && t0 < 1 - 1e-4;
}

function polylineIntersectsAnyBridge(
  pts: readonly Vec2[],
  waters: readonly WaterObstacle[],
  endInset: number,
  extraWidth: number,
): boolean {
  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1];
    const b = pts[i];
    for (let wi = 0; wi < waters.length; wi += 1) {
      const bridges = waters[wi].bridges;
      for (let bi = 0; bi < bridges.length; bi += 1) {
        if (segIntersectsBridgeDeck(a[0], a[1], b[0], b[1], bridges[bi], endInset, extraWidth)) {
          return true;
        }
      }
    }
  }
  return false;
}

function isPointInsideAnyBridge(
  px: number,
  py: number,
  waters: readonly WaterObstacle[],
  endInset: number,
  extraWidth: number,
): boolean {
  for (let i = 0; i < waters.length; i += 1) {
    const bridges = waters[i].bridges;
    for (let bi = 0; bi < bridges.length; bi += 1) {
      if (isPointInBridgeDeck(px, py, bridges[bi], endInset, extraWidth)) {
        return true;
      }
    }
  }
  return false;
}

function isPointInsideAnyWater(px: number, py: number, waters: readonly WaterObstacle[]): boolean {
  for (let i = 0; i < waters.length; i += 1) {
    const wf = waters[i];
    if (inBBox(px, py, wf, 0) && pointInOpenPolyXY(px, py, wf.open)) {
      return true;
    }
  }
  return false;
}

function segProperCrosses(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): boolean {
  const rx = bx - ax;
  const ry = by - ay;
  const sx = dx - cx;
  const sy = dy - cy;
  const den = rx * sy - ry * sx;
  if (den > -1e-10 && den < 1e-10) return false;
  const qx = cx - ax;
  const qy = cy - ay;
  const t = (qx * sy - qy * sx) / den;
  if (t <= 1e-4 || t >= 1 - 1e-4) return false;
  const u = (qx * ry - qy * rx) / den;
  return u > 1e-4 && u < 1 - 1e-4;
}

function polylineCrossesAnyWaterEdge(
  pts: readonly Vec2[],
  waters: readonly WaterObstacle[],
): boolean {
  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1];
    const b = pts[i];
    const ax = a[0];
    const ay = a[1];
    const bx = b[0];
    const by = b[1];
    const sMinX = ax < bx ? ax : bx;
    const sMaxX = ax > bx ? ax : bx;
    const sMinY = ay < by ? ay : by;
    const sMaxY = ay > by ? ay : by;

    for (let wi = 0; wi < waters.length; wi += 1) {
      const wf = waters[wi];
      if (sMaxX < wf.minX || sMinX > wf.maxX || sMaxY < wf.minY || sMinY > wf.maxY) continue;
      const open = wf.open;
      const n = open.length;
      for (let e = 0; e < n; e += 1) {
        const c = open[e];
        const d = open[e + 1 < n ? e + 1 : 0];
        const cx = c[0];
        const dx = d[0];
        if ((cx > dx ? cx : dx) < sMinX || (cx < dx ? cx : dx) > sMaxX) continue;
        const cy = c[1];
        const dy = d[1];
        if ((cy > dy ? cy : dy) < sMinY || (cy < dy ? cy : dy) > sMaxY) continue;
        if (segProperCrosses(ax, ay, bx, by, cx, cy, dx, dy)) {
          return true;
        }
      }
    }
  }
  return false;
}

function minDistToAnyWaterEdge(px: number, py: number, waters: readonly WaterObstacle[]): number {
  let best = Infinity;
  for (let i = 0; i < waters.length; i += 1) {
    const wf = waters[i];
    if (best < Infinity && !inBBox(px, py, wf, best)) continue;
    const d = minDistToOpenRing(px, py, wf.open);
    if (d < best) best = d;
  }
  return best;
}

function isQuayStreet(st: StreetSegment): boolean {
  const id = st.id;
  return (
    id.startsWith('st-canal-quay') ||
    id.startsWith('st-quay-') ||
    id.startsWith('st-river-quay') ||
    id === 'st-harbor-quay'
  );
}

function isHardExcludedStreet(st: StreetSegment): boolean {
  if (st.elevated === true) return true;
  if (st.style === 'monumental_bridge' || st.style === 'viaduct') return true;
  if (st.kind === 'rail') return true;
  const id = st.id;
  return (
    id.startsWith('st-bridge-') ||
    id.startsWith('st-ext-') ||
    id.startsWith('st-rail-') ||
    id.startsWith('st-runway-') ||
    id.startsWith('st-taxi') ||
    id.startsWith('st-sub-')
  );
}

function isPointAndOffsetsDry(
  sx: number,
  sy: number,
  nx: number,
  ny: number,
  waters: readonly WaterObstacle[],
  bridgeEndInset: number,
  alleeOffset: number,
): boolean {
  if (isPointInsideAnyWater(sx, sy, waters)) return false;
  if (isPointInsideAnyBridge(sx, sy, waters, bridgeEndInset, 0.25)) return false;
  if (alleeOffset > 0) {
    const lx = sx + nx * alleeOffset;
    const ly = sy + ny * alleeOffset;
    const rx = sx - nx * alleeOffset;
    const ry = sy - ny * alleeOffset;
    if (isPointInsideAnyWater(lx, ly, waters) || isPointInsideAnyWater(rx, ry, waters)) {
      return false;
    }
    if (
      isPointInsideAnyBridge(lx, ly, waters, bridgeEndInset, 0.25) ||
      isPointInsideAnyBridge(rx, ry, waters, bridgeEndInset, 0.25)
    ) {
      return false;
    }
  }
  return true;
}

function crossesWaterOrBridge(
  st: StreetSegment,
  samples: readonly InteriorSample[],
  waters: readonly WaterObstacle[],
  quay: boolean,
  alleeOffset: number,
): boolean {
  if (waters.length === 0) return false;
  const bridgeEndInset = quay ? 1.8 : 0.45;
  for (let i = 0; i < samples.length; i += 1) {
    const s = samples[i];
    if (!isPointAndOffsetsDry(s.x, s.y, s.nx, s.ny, waters, bridgeEndInset, alleeOffset)) {
      return true;
    }
  }
  if (polylineIntersectsAnyBridge(st.points, waters, bridgeEndInset, 0.25)) {
    return true;
  }
  if (polylineCrossesAnyWaterEdge(st.points, waters)) {
    return true;
  }
  return false;
}

/**
 * Splits a wide canal-side embankment into exact-shared-vertex contiguous dry
 * and bridge/water-span sub-segments so dry stretches carry `treeAllee: true`
 * while bridge/water spans never carry avenue trees and road connectivity is preserved.
 */
function splitEmbankmentDryAndSpan(
  st: StreetSegment,
  waters: readonly WaterObstacle[],
  quay: boolean,
  alleeOffset: number,
  step = 1.0,
): StreetSegment[] | null {
  const pts = st.points;
  if (pts.length <= 1) return null;
  const bridgeEndInset = quay ? 1.8 : 0.45;
  const dense: Array<{ pt: Vec2; dry: boolean }> = [];

  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1];
    const b = pts[i];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const segLen = Math.hypot(dx, dy);
    const nx = segLen > 1e-9 ? -dy / segLen : 0;
    const ny = segLen > 1e-9 ? dx / segLen : 1;
    const n = Math.max(1, Math.ceil(segLen / step));
    const startS = i === 1 ? 0 : 1;
    for (let s = startS; s <= n; s += 1) {
      const t = s / n;
      const x = a[0] + dx * t;
      const y = a[1] + dy * t;
      const dry = isPointAndOffsetsDry(x, y, nx, ny, waters, bridgeEndInset, alleeOffset);
      dense.push({ pt: roundPt([x, y]), dry });
    }
  }
  if (dense.length < 3) return null;

  let anyDry = false;
  let anyWet = false;
  for (let i = 0; i < dense.length; i += 1) {
    if (dense[i].dry) anyDry = true;
    else anyWet = true;
  }
  if (!anyDry || !anyWet) return null;

  const runs: Array<{ dry: boolean; pts: Vec2[] }> = [];
  let curDry = dense[0].dry;
  let curPts: Vec2[] = [dense[0].pt];
  for (let i = 1; i < dense.length; i += 1) {
    const item = dense[i];
    if (item.dry === curDry) {
      const prev = curPts[curPts.length - 1];
      if (Math.hypot(item.pt[0] - prev[0], item.pt[1] - prev[1]) > 1e-4) {
        curPts.push(item.pt);
      }
    } else {
      const prev = curPts[curPts.length - 1];
      if (Math.hypot(item.pt[0] - prev[0], item.pt[1] - prev[1]) > 1e-4) {
        curPts.push(item.pt);
      }
      if (curPts.length >= 2) {
        runs.push({ dry: curDry, pts: curPts });
      }
      curDry = item.dry;
      curPts = [item.pt];
    }
  }
  if (curPts.length >= 2) {
    runs.push({ dry: curDry, pts: curPts });
  }
  if (runs.length < 2) return null;

  const decimate = (line: readonly Vec2[]): Vec2[] => {
    if (line.length <= 2) return line.slice();
    const out: Vec2[] = [line[0]];
    for (let i = 1; i < line.length - 1; i += 1) {
      const prev = out[out.length - 1];
      const cur = line[i];
      const next = line[i + 1];
      const v1x = cur[0] - prev[0];
      const v1y = cur[1] - prev[1];
      const v2x = next[0] - prev[0];
      const v2y = next[1] - prev[1];
      const l2 = Math.hypot(v2x, v2y);
      const perp = l2 > 1e-9 ? Math.abs(v1x * v2y - v1y * v2x) / l2 : 0;
      if (perp > 0.08 || Math.hypot(v1x, v1y) >= 12) {
        out.push(cur);
      }
    }
    out.push(line[line.length - 1]);
    return out;
  };

  let dryIdx = 0;
  let spanIdx = 0;
  let hasQualifyingDry = false;
  const out: StreetSegment[] = [];

  for (let i = 0; i < runs.length; i += 1) {
    const run = runs[i];
    const ptsOut = decimate(run.pts);
    if (ptsOut.length <= 1) continue;
    const baseCopy: StreetSegment = {
      ...st,
      id: run.dry ? `${st.id}-dry-${(dryIdx += 1)}` : `${st.id}-span-${(spanIdx += 1)}`,
      points: ptsOut,
    };
    delete baseCopy.treeAllee;

    if (run.dry && polylineLength(ptsOut) >= MIN_STREET_LENGTH_AMSTERDAM) {
      const checkSamples = sampleInteriorPoints(ptsOut, 1.0, 2500);
      if (!crossesWaterOrBridge(baseCopy, checkSamples, waters, quay, alleeOffset)) {
        baseCopy.treeAllee = true;
        hasQualifyingDry = true;
      }
    }
    out.push(baseCopy);
  }

  return hasQualifyingDry ? out : null;
}

function isNearWallGate(pt: Vec2, walls: readonly WallCache[], reach: number): boolean {
  const rSq = reach * reach;
  for (let wi = 0; wi < walls.length; wi += 1) {
    const gates = walls[wi].wall.gates ?? [];
    for (let gi = 0; gi < gates.length; gi += 1) {
      const gp = gates[gi].position;
      const dx = pt[0] - gp[0];
      const dy = pt[1] - gp[1];
      if (dx * dx + dy * dy <= rSq) return true;
    }
  }
  return false;
}

function refineDualModeStreets(
  ctx: MorphologyHookContext,
  waters: readonly WaterObstacle[],
  walls: readonly WallCache[],
  isWatertown: boolean,
): void {
  if (processedStreetArrays.has(ctx.streets)) return;
  const minR = Math.max(24, Math.min(ctx.rx, ctx.ry));
  const outerWall = walls[0] ?? null;
  const outerRefR = outerWall
    ? Math.max(minR, Math.sqrt(outerWall.area / Math.PI))
    : minR;

  const watertownCandidates: Array<{
    st: StreetSegment;
    isGateApproach: boolean;
    outerScore: number;
    len: number;
  }> = [];
  const nextStreets: StreetSegment[] = [];
  let didSplitAny = false;

  for (let i = 0; i < ctx.streets.length; i += 1) {
    const st = ctx.streets[i];
    const pts = st.points;
    if (!pts || pts.length <= 1) {
      nextStreets.push(st);
      continue;
    }

    // Cross-water / bridge / external / elevated axes must never carry treeAllee.
    if (isHardExcludedStreet(st)) {
      if (st.treeAllee) delete st.treeAllee;
      nextStreets.push(st);
      continue;
    }

    const quay = isQuayStreet(st);
    const len = polylineLength(pts);
    const alleeOffset = computeAlleeOffset(st, ctx.metersPerUnit);
    const samples = sampleInteriorPoints(pts, 1.0, 2500);
    const hitsWaterOrBridge = crossesWaterOrBridge(st, samples, waters, quay, alleeOffset);

    if (isWatertown) {
      nextStreets.push(st);
      if (hitsWaterOrBridge) {
        if (st.treeAllee) delete st.treeAllee;
        continue;
      }
      // Jiangnan watertown: keep canal-side alleys & quays strictly slender (zero widening, no boulevard trees).
      if (
        quay ||
        st.kind === 'alley' ||
        st.kind === 'passage' ||
        st.kind === 'dirt_path' ||
        st.kind === 'street'
      ) {
        if (st.treeAllee) delete st.treeAllee;
        continue;
      }
      if (len < MIN_STREET_LENGTH_WATERTOWN) continue;
      if (st.kind !== 'arterial' && !st.id.startsWith('st-art-in-')) continue;
      if (st.id === 'st-art-in-open-ring' || st.id.startsWith('st-art-in-open-ring-')) continue;
      if (st.id === 'st-art-in-open-axis') continue;

      let sumBankDist = 0;
      let nearBankCount = 0;
      let sumCenterDist = 0;
      for (let si = 0; si < samples.length; si += 1) {
        const s = samples[si];
        const bd = minDistToAnyWaterEdge(s.x, s.y, waters);
        sumBankDist += bd;
        if (bd <= 10) nearBankCount += 1;
        sumCenterDist += Math.hypot(s.x - ctx.cx, s.y - ctx.cy);
      }
      const meanBankDist = waters.length > 0 ? sumBankDist / samples.length : Infinity;
      const nearBankFrac = waters.length > 0 ? nearBankCount / samples.length : 0;
      if (meanBankDist < 8.0 || nearBankFrac > 0.65) {
        if (st.treeAllee) delete st.treeAllee;
        continue;
      }

      const dStart = dist(pts[0], ctx.center);
      const dEnd = dist(pts[pts.length - 1], ctx.center);
      const maxEndR = Math.max(dStart, dEnd);
      const meanR = sumCenterDist / samples.length;
      const gateReach = Math.max(18, minR * 0.14);
      const touchesGate =
        isNearWallGate(pts[0], walls, gateReach) ||
        isNearWallGate(pts[pts.length - 1], walls, gateReach);
      const isGateApproach =
        st.id.startsWith('st-art-in-') &&
        !st.id.startsWith('st-art-in-open-');
      const inOuterBand = maxEndR >= outerRefR * 0.62 || meanR >= outerRefR * 0.56;

      if (!touchesGate && !isGateApproach && !inOuterBand) continue;
      const outerScore =
        (touchesGate ? 30 : 0) +
        (isGateApproach ? 25 : 0) +
        clamp(maxEndR / Math.max(outerRefR, 1), 0, 1.5) * 40 +
        clamp(meanR / Math.max(outerRefR, 1), 0, 1.5) * 20;

      watertownCandidates.push({ st, isGateApproach, outerScore, len });
      continue;
    }

    // Amsterdam Golden Age / default: exclude narrow alleys & streets < 2.5u completely.
    if ((st.kind !== 'arterial' && st.kind !== 'street') || st.width < 2.5) {
      if (st.treeAllee) delete st.treeAllee;
      nextStreets.push(st);
      continue;
    }

    if (len < MIN_STREET_LENGTH_AMSTERDAM) {
      if (hitsWaterOrBridge && st.treeAllee) delete st.treeAllee;
      nextStreets.push(st);
      continue;
    }

    let qualifiesWaterfront = quay;
    if (!qualifiesWaterfront && waters.length > 0) {
      const bankBand =
        st.kind === 'arterial'
          ? clamp(minR * 0.15, 20, 44)
          : clamp(minR * 0.11, 16, 36);
      let insideBand = 0;
      for (let si = 0; si < samples.length; si += 1) {
        const s = samples[si];
        if (minDistToAnyWaterEdge(s.x, s.y, waters) <= bankBand) {
          insideBand += 1;
        }
      }
      qualifiesWaterfront = insideBand / samples.length >= 0.5;
    }

    const alreadySplit = st.id.includes('-dry-') || st.id.includes('-span-');

    if (!hitsWaterOrBridge) {
      if (qualifiesWaterfront && !alreadySplit) {
        st.treeAllee = true;
      }
      nextStreets.push(st);
      continue;
    }

    // Clear treeAllee on wet/bridge-crossing street; for wide unsplit waterfront
    // embankments, split cleanly into dry `treeAllee` stretches + bare span connectors.
    if (st.treeAllee) delete st.treeAllee;
    if (qualifiesWaterfront && !alreadySplit && waters.length > 0) {
      const pieces = splitEmbankmentDryAndSpan(st, waters, quay, alleeOffset, 1.0);
      if (pieces && pieces.length >= 2) {
        for (let pi = 0; pi < pieces.length; pi += 1) {
          nextStreets.push(pieces[pi]);
        }
        didSplitAny = true;
        continue;
      }
    }
    nextStreets.push(st);
  }

  if (didSplitAny) {
    ctx.streets.splice(0, ctx.streets.length, ...nextStreets);
  }

  if (isWatertown && watertownCandidates.length > 0) {
    watertownCandidates.sort((a, b) => {
      if (a.isGateApproach !== b.isGateApproach) return a.isGateApproach ? -1 : 1;
      const ds = b.outerScore - a.outerScore;
      if (Math.abs(ds) > 1e-6) return ds;
      const dw = b.st.width - a.st.width;
      if (Math.abs(dw) > 1e-6) return dw;
      const dl = b.len - a.len;
      if (Math.abs(dl) > 1e-6) return dl;
      return a.st.id.localeCompare(b.st.id);
    });
    const cap = Math.min(MAX_WATERTOWN_ENTRY_ALLEES, watertownCandidates.length);
    for (let i = 0; i < cap; i += 1) {
      watertownCandidates[i].st.treeAllee = true;
    }
  }

  processedStreetArrays.add(ctx.streets);
}

function rayWallPoint(center: Vec2, angle: number, open: readonly Vec2[], fallbackR: number): Vec2 {
  const dx = Math.cos(angle);
  const dy = Math.sin(angle);
  let bestT = -1;
  const n = open.length;
  for (let i = 0; i < n; i += 1) {
    const a = open[i];
    const b = open[(i + 1) % n];
    const sx = b[0] - a[0];
    const sy = b[1] - a[1];
    const den = dx * sy - dy * sx;
    if (Math.abs(den) < 1e-9) continue;
    const qx = a[0] - center[0];
    const qy = a[1] - center[1];
    const t = (qx * sy - qy * sx) / den;
    const u = (qx * dy - qy * dx) / den;
    if (t > 0 && u >= -1e-6 && u <= 1 + 1e-6 && t > bestT) {
      bestT = t;
    }
  }
  const r = bestT > 0 ? bestT : fallbackR;
  return [center[0] + dx * r, center[1] + dy * r];
}

function countExistingWoodlandTrees(trees: readonly StreetTreeDot[]): number {
  let count = 0;
  for (let i = 0; i < trees.length; i += 1) {
    if (trees[i].clusterId?.startsWith(WOODLAND_CLUSTER_PREFIX)) {
      count += 1;
    }
  }
  return count;
}

function buildStreetSegObstacles(streets: readonly StreetSegment[]): SegObstacle[] {
  const out: SegObstacle[] = [];
  for (let i = 0; i < streets.length; i += 1) {
    const st = streets[i];
    const pts = st.points;
    if (!pts || pts.length <= 1) continue;
    const halfW = Math.max(0.8, st.width * 0.5);
    for (let k = 1; k < pts.length; k += 1) {
      const a = pts[k - 1];
      const b = pts[k];
      const ax = a[0];
      const ay = a[1];
      const bx = b[0];
      const by = b[1];
      out.push({
        ax,
        ay,
        bx,
        by,
        halfW,
        minX: (ax < bx ? ax : bx) - halfW,
        minY: (ay < by ? ay : by) - halfW,
        maxX: (ax > bx ? ax : bx) + halfW,
        maxY: (ay > by ? ay : by) + halfW,
      });
    }
  }
  return out;
}

function plantOuterWoodlandGroves(
  ctx: MorphologyHookContext,
  waters: readonly WaterObstacle[],
  outerWall: WallCache | null,
  isWatertown: boolean,
  rng: MorphologyHookContext['rng'],
): void {
  if (processedTreeArrays.has(ctx.trees)) return;
  if (countExistingWoodlandTrees(ctx.trees) > 0) {
    processedTreeArrays.add(ctx.trees);
    return;
  }

  const scale = clamp(Math.min(ctx.width, ctx.height) / 560, 0.72, 1.38);
  const rMin = (isWatertown ? 2.1 : 1.7) * scale;
  const rMax = (isWatertown ? 3.1 : 2.5) * scale;
  const boundsPad = Math.max(6, rMax + 3);
  const [bMinX, bMinY, bMaxX, bMaxY] = ctx.bounds;
  const minX = bMinX + boundsPad;
  const maxX = bMaxX - boundsPad;
  const minY = bMinY + boundsPad;
  const maxY = bMaxY - boundsPad;
  if (maxX <= minX || maxY <= minY) {
    processedTreeArrays.add(ctx.trees);
    return;
  }

  const streetObs = buildStreetSegObstacles(ctx.streets);

  const blockObs: PolyObstacle[] = [];
  const buildingObs: PolyObstacle[] = [];
  for (let i = 0; i < ctx.blocks.length; i += 1) {
    const blk = ctx.blocks[i];
    if (blk.kind !== 'park' && blk.kind !== 'farm') {
      const po = makePolyObstacle(blk.polygon);
      if (po) blockObs.push(po);
    }
    const bldgs = blk.buildings ?? [];
    for (let bi = 0; bi < bldgs.length; bi += 1) {
      const bo = makePolyObstacle(bldgs[bi].polygon);
      if (bo) buildingObs.push(bo);
    }
  }
  const suburbZones = ctx.suburbZones ?? [];
  for (let i = 0; i < suburbZones.length; i += 1) {
    const sz = suburbZones[i];
    if (sz.kind !== 'park' && sz.kind !== 'farm') {
      const po = makePolyObstacle(sz.polygon);
      if (po) blockObs.push(po);
    }
    const bldgs = sz.buildings ?? [];
    for (let bi = 0; bi < bldgs.length; bi += 1) {
      const bo = makePolyObstacle(bldgs[bi].polygon);
      if (bo) buildingObs.push(bo);
    }
  }

  const landmarkPolys: PolyObstacle[] = [];
  const landmarkPoints: Array<{ x: number; y: number; r: number }> = [];
  for (let i = 0; i < ctx.landmarks.length; i += 1) {
    const lm = ctx.landmarks[i];
    const po = makePolyObstacle(lm.footprint);
    if (po) {
      landmarkPolys.push(po);
    } else {
      const fallbackR =
        lm.size === 'monumental' ? 14 : lm.size === 'large' ? 10 : lm.size === 'medium' ? 7 : 5;
      landmarkPoints.push({ x: lm.position[0], y: lm.position[1], r: fallbackR * scale });
    }
    const wings = lm.wings ?? [];
    for (let wi = 0; wi < wings.length; wi += 1) {
      const wo = makePolyObstacle(wings[wi]);
      if (wo) landmarkPolys.push(wo);
    }
  }

  const placed: PlacedTree[] = [];
  for (let i = 0; i < ctx.trees.length; i += 1) {
    const t = ctx.trees[i];
    placed.push({ x: t.position[0], y: t.position[1], r: t.radius });
  }

  const wallMarginBase = outerWall
    ? Math.max(outerWall.wall.thickness + 3.2, rMax + 2.8)
    : rMax + 3.0;
  const openEdgeMinR = Math.min(ctx.rx, ctx.ry) * (isWatertown ? 0.84 : 0.88);

  const canPlace = (x: number, y: number, r: number): boolean => {
    if (x < minX || x > maxX || y < minY || y > maxY) return false;

    if (outerWall) {
      if (insidePolyWithMargin(x, y, outerWall, outerWall.wall.thickness + r + 2.8)) {
        return false;
      }
      if (outerWall.moat && insidePolyWithMargin(x, y, outerWall.moat, r + 2.8)) {
        return false;
      }
    } else if (Math.hypot(x - ctx.cx, y - ctx.cy) < openEdgeMinR) {
      return false;
    }

    for (let i = 0; i < waters.length; i += 1) {
      const wf = waters[i];
      if (insidePolyWithMargin(x, y, wf, r + 2.5)) return false;
      for (let pi = 0; pi < wf.piers.length; pi += 1) {
        if (insidePolyWithMargin(x, y, wf.piers[pi], r + 2.0)) return false;
      }
      for (let bi = 0; bi < wf.bridges.length; bi += 1) {
        if (isPointInBridgeDeck(x, y, wf.bridges[bi], -2.0, r + 2.0)) return false;
      }
    }

    for (let i = 0; i < streetObs.length; i += 1) {
      const s = streetObs[i];
      const pad = r + 1.4;
      if (x < s.minX - pad || x > s.maxX + pad || y < s.minY - pad || y > s.maxY + pad) continue;
      const need = s.halfW + pad;
      if (pointToSegDistSq(x, y, s.ax, s.ay, s.bx, s.by) < need * need) return false;
    }

    for (let i = 0; i < blockObs.length; i += 1) {
      if (insidePolyWithMargin(x, y, blockObs[i], r + 1.5)) return false;
    }

    for (let i = 0; i < buildingObs.length; i += 1) {
      if (insidePolyWithMargin(x, y, buildingObs[i], r + 1.5)) return false;
    }

    for (let i = 0; i < landmarkPolys.length; i += 1) {
      if (insidePolyWithMargin(x, y, landmarkPolys[i], r + 2.5)) return false;
    }
    for (let i = 0; i < landmarkPoints.length; i += 1) {
      const lp = landmarkPoints[i];
      const need = lp.r + r + 2.5;
      const dx = x - lp.x;
      const dy = y - lp.y;
      if (dx * dx + dy * dy < need * need) return false;
    }

    for (let i = 0; i < placed.length; i += 1) {
      const p = placed[i];
      const need = p.r + r + 1.0;
      const dx = x - p.x;
      const dy = y - p.y;
      if (dx * dx + dy * dy < need * need) return false;
    }

    return true;
  };

  let added = 0;
  let clusterSeq = 0;

  const growGrove = (seedX: number, seedY: number, minCount: number, maxCount: number): void => {
    if (added >= MAX_WOODLAND_TREES) return;
    const baseR = r2(rng.range(rMin, rMax));
    if (!canPlace(seedX, seedY, baseR)) return;

    clusterSeq += 1;
    const clusterId = `${WOODLAND_CLUSTER_PREFIX}${clusterSeq}`;
    const target = Math.min(MAX_WOODLAND_TREES - added, rng.nextInt(minCount, maxCount));
    const local: PlacedTree[] = [];

    const pushTree = (tx: number, ty: number, tr: number): void => {
      const pt = roundPt([tx, ty]);
      ctx.trees.push({
        position: pt,
        radius: tr,
        kind: 'grove',
        clusterId,
      });
      const rec: PlacedTree = { x: pt[0], y: pt[1], r: tr };
      placed.push(rec);
      local.push(rec);
      added += 1;
    };

    pushTree(seedX, seedY, baseR);

    let attempts = 0;
    const maxAttempts = target * 16;
    while (local.length < target && added < MAX_WOODLAND_TREES && attempts < maxAttempts) {
      attempts += 1;
      const anchor = local[rng.nextInt(0, local.length - 1)];
      const tr = r2(rng.range(rMin, rMax));
      const ang = rng.range(0, Math.PI * 2);
      const stepDist = anchor.r + tr + rng.range(1.2, 4.4 * scale);
      const cx = anchor.x + Math.cos(ang) * stepDist;
      const cy = anchor.y + Math.sin(ang) * stepDist;
      if (canPlace(cx, cy, tr)) {
        pushTree(cx, cy, tr);
      }
    }
  };

  const fallbackR = Math.max(ctx.rx, ctx.ry) * 0.96;
  const basePhase = rng.range(0, Math.PI * 2);

  if (isWatertown) {
    // Lush northern/outer woodland backdrop groves behind the watertown.
    const slotAngles: number[] = [];
    const slotCount = 12;
    for (let i = 0; i < slotCount; i += 1) {
      const ang = -Math.PI + (i / slotCount) * Math.PI * 2 + rng.range(-0.14, 0.14);
      slotAngles.push(ang);
    }
    // Bias northern hemisphere (-PI..0) first for classic Jiangnan backdrop composition.
    slotAngles.sort((a, b) => Math.sin(a) - Math.sin(b));

    for (let i = 0; i < slotAngles.length && added < MAX_WOODLAND_TREES; i += 1) {
      const ang = slotAngles[i];
      const origin = outerWall
        ? rayWallPoint(ctx.center, ang, outerWall.open, fallbackR)
        : [ctx.cx + Math.cos(ang) * fallbackR, ctx.cy + Math.sin(ang) * fallbackR];
      const outward = outerWall
        ? wallMarginBase + (outerWall.moat ? 14 * scale : 0) + rng.range(8 * scale, 46 * scale)
        : rng.range(10 * scale, 44 * scale);
      growGrove(origin[0] + Math.cos(ang) * outward, origin[1] + Math.sin(ang) * outward, 4, 8);
    }
  } else {
    // Evenly spaced Amsterdam rampart/canal greenbelt groves around the outer perimeter.
    const slotCount = 16;
    const indices = rng.shuffle(Array.from({ length: slotCount }, (_, idx) => idx));
    for (let i = 0; i < indices.length && added < MAX_WOODLAND_TREES; i += 1) {
      const ang = basePhase + (indices[i] / slotCount) * Math.PI * 2 + rng.range(-0.12, 0.12);
      const origin = outerWall
        ? rayWallPoint(ctx.center, ang, outerWall.open, fallbackR)
        : [ctx.cx + Math.cos(ang) * fallbackR, ctx.cy + Math.sin(ang) * fallbackR];
      const outward = outerWall
        ? wallMarginBase + (outerWall.moat ? 14 * scale : 0) + rng.range(9 * scale, 42 * scale)
        : rng.range(8 * scale, 38 * scale);
      growGrove(origin[0] + Math.cos(ang) * outward, origin[1] + Math.sin(ang) * outward, 2, 4);
    }
  }

  processedTreeArrays.add(ctx.trees);
}

/**
 * Adds a 1662 Amsterdam Golden Age Grachtengordel horseshoe polygonal canal ring
 * (`wf-can-amsterdam-ring`, 12 straight faceted segments) outside the historic core,
 * avoiding landmarks (with wings), bounds, and duplicate rings.
 */
function addAmsterdamGrachtengordelRing(
  ctx: MorphologyHookContext,
  walls: readonly WallCache[],
): boolean {
  if (ctx.waterFeatures.some((wf) => wf.id === AMSTERDAM_RING_ID)) return false;
  const mpu = Math.max(0.5, ctx.metersPerUnit || 3);
  const canalWidth = clamp(32 / mpu, 8.5, 14.0);
  const halfW = canalWidth * 0.5;
  const minHalf = Math.max(40, Math.min(ctx.rx, ctx.ry));
  const ringR = clamp(minHalf * 0.56, 62, 230);
  const [minX, minY, maxX, maxY] = ctx.bounds;
  const margin = halfW + 10;

  // Test south horseshoe first (classic Amsterdam fan), then north/west/east arcs.
  const arcConfigs: Array<[number, number]> = [
    [0.12 * Math.PI, 0.88 * Math.PI],
    [-0.88 * Math.PI, -0.12 * Math.PI],
    [0.58 * Math.PI, 1.42 * Math.PI],
    [-0.42 * Math.PI, 0.42 * Math.PI],
  ];
  const outerWall = walls[0] ?? null;
  const segments = 12;

  const hitsLandmark = (poly: readonly Vec2[]): boolean => {
    const bb = bboxOfPts(poly);
    const pad = 8.0;
    for (let li = 0; li < ctx.landmarks.length; li += 1) {
      const lm = ctx.landmarks[li];
      const rings: Vec2[][] = [lm.footprint, ...(lm.wings ?? [])];
      for (let ri = 0; ri < rings.length; ri += 1) {
        const ring = stripClosingDuplicate(rings[ri]);
        if (ring.length < 3) continue;
        const rbb = bboxOfPts(ring);
        if (
          rbb.maxX + pad < bb.minX ||
          rbb.minX - pad > bb.maxX ||
          rbb.maxY + pad < bb.minY ||
          rbb.minY - pad > bb.maxY
        ) {
          continue;
        }
        for (let k = 0; k < ring.length; k += 1) {
          if (insidePolyWithMargin(ring[k][0], ring[k][1], { open: [...poly], minX: bb.minX, minY: bb.minY, maxX: bb.maxX, maxY: bb.maxY }, pad)) {
            return true;
          }
        }
        for (let k = 0; k < poly.length; k += 1) {
          if (pointInOpenPolyXY(poly[k][0], poly[k][1], ring)) return true;
        }
      }
      if (
        insidePolyWithMargin(
          lm.position[0],
          lm.position[1],
          { open: [...poly], minX: bb.minX, minY: bb.minY, maxX: bb.maxX, maxY: bb.maxY },
          pad,
        )
      ) {
        return true;
      }
    }
    return false;
  };

  for (let ai = 0; ai < arcConfigs.length; ai += 1) {
    const [a0, a1] = arcConfigs[ai];
    const outerPts: Vec2[] = [];
    const innerPts: Vec2[] = [];
    const centerPts: Vec2[] = [];
    let valid = true;

    for (let s = 0; s <= segments; s += 1) {
      const t = s / segments;
      const ang = a0 + (a1 - a0) * t;
      // Slight polygonal Dutch-girdle flattening along the arc crown
      const facetMod = 0.96 + 0.05 * Math.cos(t * Math.PI * 2);
      const rMid = ringR * facetMod;
      const rxMid = rMid * 1.12;
      const ryMid = rMid * 0.92;
      const cxPt = ctx.cx + Math.cos(ang) * rxMid;
      const cyPt = ctx.cy + Math.sin(ang) * ryMid;
      const rOut = Math.hypot(rxMid, ryMid) > 1 ? 1 + halfW / rMid : 1;
      const rIn = Math.hypot(rxMid, ryMid) > 1 ? Math.max(0.4, 1 - halfW / rMid) : 0.9;
      const ox = ctx.cx + Math.cos(ang) * rxMid * rOut;
      const oy = ctx.cy + Math.sin(ang) * ryMid * rOut;
      const ix = ctx.cx + Math.cos(ang) * rxMid * rIn;
      const iy = ctx.cy + Math.sin(ang) * ryMid * rIn;

      if (
        ox < minX + margin ||
        ox > maxX - margin ||
        oy < minY + margin ||
        oy > maxY - margin ||
        ix < minX + margin ||
        ix > maxX - margin ||
        iy < minY + margin ||
        iy > maxY - margin
      ) {
        valid = false;
        break;
      }
      if (outerWall && !insidePolyWithMargin(cxPt, cyPt, outerWall, 2.0)) {
        valid = false;
        break;
      }
      centerPts.push(roundPt([cxPt, cyPt]));
      outerPts.push(roundPt([ox, oy]));
      innerPts.push(roundPt([ix, iy]));
    }
    if (!valid || outerPts.length < 4) continue;

    const ribbon: Vec2[] = [...outerPts, ...innerPts.reverse()];
    if (hitsLandmark(ribbon)) continue;

    // Auto-place perpendicular stone bridges where major arterials/streets cross the canal ring.
    const bridges: StreetBridgeSpec[] = [];
    for (let si = 0; si < ctx.streets.length; si += 1) {
      const st = ctx.streets[si];
      if (st.elevated || (st.kind !== 'arterial' && st.kind !== 'street') || st.points.length < 2) {
        continue;
      }
      for (let pi = 0; pi < st.points.length - 1; pi += 1) {
        const p0 = st.points[pi];
        const p1 = st.points[pi + 1];
        for (let ci = 0; ci < centerPts.length - 1; ci += 1) {
          const c0 = centerPts[ci];
          const c1 = centerPts[ci + 1];
          if (!segProperCrosses(p0[0], p0[1], p1[0], p1[1], c0[0], c0[1], c1[0], c1[1])) continue;
          const rx = p1[0] - p0[0];
          const ry = p1[1] - p0[1];
          const sx = c1[0] - c0[0];
          const sy = c1[1] - c0[1];
          const den = rx * sy - ry * sx;
          if (Math.abs(den) < 1e-10) continue;
          const t = ((c0[0] - p0[0]) * sy - (c0[1] - p0[1]) * sx) / den;
          const bx = p0[0] + rx * t;
          const by = p0[1] + ry * t;
          if (bridges.some((br) => Math.hypot(br.position[0] - bx, br.position[1] - by) < 22)) {
            continue;
          }
          // Orient bridge perpendicular to the canal tangent
          const tangentAng = Math.atan2(sy, sx);
          bridges.push({
            position: roundPt([bx, by]),
            angle: tangentAng + Math.PI * 0.5,
            width: Math.max(2.6, Math.min(6.4, st.width)),
            length: r2(canalWidth + 3.2),
          });
        }
      }
    }

    ctx.waterFeatures.push({
      id: AMSTERDAM_RING_ID,
      kind: 'canal',
      polygon: [...ribbon, [ribbon[0][0], ribbon[0][1]]],
      centerline: centerPts,
      ...(bridges.length > 0 ? { bridges } : {}),
    });

    // Drop/stop unbridged fine alleys & `st-sub-*` crossing the new canal ring so white lines never cut across blue water.
    const ringObs = makePolyObstacle(ribbon);
    if (ringObs) {
      let sw = 0;
      for (let si = 0; si < ctx.streets.length; si += 1) {
        const st = ctx.streets[si];
        const isFine = st.kind === 'alley' || st.kind === 'passage' || st.id.startsWith('st-sub-');
        if (!isFine || st.elevated || st.points.length < 2) {
          ctx.streets[sw] = st;
          sw += 1;
          continue;
        }
        // Check if this fine street sits inside or crosses the canal ring ribbon without a bridge.
        let crossesRing = false;
        for (let pi = 0; pi < st.points.length; pi += 1) {
          const p = st.points[pi];
          if (insidePolyWithMargin(p[0], p[1], ringObs, 0.8)) {
            crossesRing = true;
            break;
          }
        }
        if (!crossesRing) {
          for (let pi = 0; pi < st.points.length - 1 && !crossesRing; pi += 1) {
            const a = st.points[pi];
            const b = st.points[pi + 1];
            const midX = (a[0] + b[0]) * 0.5;
            const midY = (a[1] + b[1]) * 0.5;
            if (insidePolyWithMargin(midX, midY, ringObs, 0.8)) {
              crossesRing = true;
              break;
            }
            for (let ei = 0; ei < ringObs.open.length; ei += 1) {
              const c = ringObs.open[ei];
              const d = ringObs.open[(ei + 1) % ringObs.open.length];
              if (segProperCrosses(a[0], a[1], b[0], b[1], c[0], c[1], d[0], d[1])) {
                crossesRing = true;
                break;
              }
            }
          }
        }
        if (!crossesRing) {
          ctx.streets[sw] = st;
          sw += 1;
        }
      }
      ctx.streets.length = sw;
    }
    return true;
  }
  return false;
}

export function applyCanalMacro(ctx: MorphologyHookContext): void {
  if (processedContexts.has(ctx)) return;
  processedContexts.add(ctx);

  const isWatertown = ctx.subtype === 'jiangnan_watertown';
  // Remove European circular open-ring arterials on Jiangnan watertowns (`w7_06`).
  if (isWatertown) {
    let rw = 0;
    for (let si = 0; si < ctx.streets.length; si += 1) {
      if (!ctx.streets[si].id.startsWith('st-art-in-open-ring')) {
        ctx.streets[rw] = ctx.streets[si];
        rw += 1;
      }
    }
    ctx.streets.length = rw;
  }

  // Semantic deep-clone idempotency guard: if this amsterdam_ring city was already processed
  // (canal ring + split embankments + woodland groves present), exit cleanly without mutating.
  if (
    !isWatertown &&
    ctx.waterFeatures.some((wf) => wf.id === AMSTERDAM_RING_ID) &&
    ctx.streets.some((s) => s.id.includes('-dry-')) &&
    countExistingWoodlandTrees(ctx.trees) > 0
  ) {
    processedStreetArrays.add(ctx.streets);
    processedTreeArrays.add(ctx.trees);
    return;
  }

  const rng = ctx.rng.fork('canal-macro');
  const isAmsterdamRing = ctx.subtype === 'amsterdam_ring';
  const walls = buildWallCaches(ctx.walls);
  if (isAmsterdamRing) {
    addAmsterdamGrachtengordelRing(ctx, walls);
  }
  const waters = buildWaterObstacles(ctx.waterFeatures);

  refineDualModeStreets(ctx, waters, walls, isWatertown);
  plantOuterWoodlandGroves(ctx, waters, walls[0] ?? null, isWatertown, rng);
}
