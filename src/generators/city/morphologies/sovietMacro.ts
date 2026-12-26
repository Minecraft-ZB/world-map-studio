/**
 * World Map Studio — Soviet Mikrorayon Macro Skeleton
 * (`src/generators/city/morphologies/sovietMacro.ts`)
 *
 * Models the 1970s Väike-Õismäe circular microdistrict macro armature:
 * 1. Strict pedestrian/vehicle separation: clips pre-existing non-elevated
 *    ground vehicular streets intruding inside `coreParkR * 0.96` back onto
 *    the `coreParkR` perimeter, leaving the central park car-free.
 * 2. Carves a 24-gon circular central fountain pond (`wf-sov-central-pond`,
 *    `kind: 'pond'`) centered on `ctx.center` (nudged cleanly around any
 *    existing landmark including `wings` or pre-existing water body).
 * 3. Builds a 28-segment closed tree-lined outer ring arterial
 *    (`st-sov-outer-ring`, auto-split into dry-shore sub-segments
 *    `st-sov-outer-ring`, `-2`, ... if intersecting water or bridge decks)
 *    with exact `1.0u` centerline + dual `alleeOffset` + Liang–Barsky bridge
 *    deck OBB clearance verification. Clears violating `treeAllee` flags on
 *    all cross-water, bridge, elevated, and 2-point cross-river streets.
 * 4. Plants up to 45 outer conifer shelterbelt / park-edge grove trees
 *    (`clusterId: 'sov-conifer-belt-*'`, `kind: 'grove'`) strictly clear of
 *    water, bridges, roads, non-farm blocks/suburbZones, buildings, landmarks
 *    (including `wings`), market stalls, and existing trees.
 *
 * Strictly idempotent on both same-array and `structuredClone` re-entry,
 * with zero external RNG drift (`ctx.rng.fork('soviet-macro')`).
 */

import { clamp, dist } from '../../../engine/geometry';
import type {
  StreetBridgeSpec,
  StreetSegment,
  StreetTreeDot,
  StreetWaterFeature,
} from '../../../schema/engine-contract';
import type { BBox, Vec2 } from '../../../schema/types';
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
import { segIntersectParams } from '../cityGeometry';
import type { MorphologyHookContext } from './types';

export const SOVIET_OUTER_RING_ID = 'st-sov-outer-ring';
export const SOVIET_CENTRAL_POND_ID = 'wf-sov-central-pond';
export const SOVIET_CONIFER_CLUSTER_PREFIX = 'sov-conifer-belt-';

const TWO_PI = Math.PI * 2;
const EPS = 1e-6;
const RING_SEGMENTS = 28;
const POND_SEGMENTS = 24;
const MAX_CONIFER_TREES = 45;
const MIN_RING_ARC_LEN_FACTOR = 8.0;
const MAX_ALLEE_SAMPLES = 4096;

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

function bboxesOverlap(a: PolyObstacle, b: PolyObstacle, pad: number): boolean {
  return !(
    a.maxX + pad < b.minX ||
    a.minX - pad > b.maxX ||
    a.maxY + pad < b.minY ||
    a.minY - pad > b.maxY
  );
}

function insidePolyWithMargin(
  px: number,
  py: number,
  poly: PolyObstacle,
  margin: number,
): boolean {
  if (!inBBox(px, py, poly, margin)) return false;
  if (pointInOpenPolyXY(px, py, poly.open)) return true;
  if (margin <= 0) return false;
  return minDistToOpenRing(px, py, poly.open) < margin;
}

function segSegMinDistSq(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): number {
  if (segIntersectParams(ax, ay, bx, by, cx, cy, dx, dy)) return 0;
  return Math.min(
    pointToSegDistSq(ax, ay, cx, cy, dx, dy),
    pointToSegDistSq(bx, by, cx, cy, dx, dy),
    pointToSegDistSq(cx, cy, ax, ay, bx, by),
    pointToSegDistSq(dx, dy, ax, ay, bx, by),
  );
}

function ringsOverlapOrCloserThan(a: PolyObstacle, b: PolyObstacle, minGap: number): boolean {
  if (!bboxesOverlap(a, b, minGap)) return false;
  for (let i = 0; i < a.open.length; i += 1) {
    if (pointInOpenPolyXY(a.open[i][0], a.open[i][1], b.open)) return true;
  }
  for (let i = 0; i < b.open.length; i += 1) {
    if (pointInOpenPolyXY(b.open[i][0], b.open[i][1], a.open)) return true;
  }
  const gapSq = minGap * minGap;
  const an = a.open.length;
  const bn = b.open.length;
  for (let i = 0; i < an; i += 1) {
    const a0 = a.open[i];
    const a1 = a.open[i + 1 < an ? i + 1 : 0];
    const aMinX = Math.min(a0[0], a1[0]) - minGap;
    const aMaxX = Math.max(a0[0], a1[0]) + minGap;
    const aMinY = Math.min(a0[1], a1[1]) - minGap;
    const aMaxY = Math.max(a0[1], a1[1]) + minGap;
    for (let j = 0; j < bn; j += 1) {
      const b0 = b.open[j];
      const b1 = b.open[j + 1 < bn ? j + 1 : 0];
      if (
        Math.max(b0[0], b1[0]) < aMinX ||
        Math.min(b0[0], b1[0]) > aMaxX ||
        Math.max(b0[1], b1[1]) < aMinY ||
        Math.min(b0[1], b1[1]) > aMaxY
      ) {
        continue;
      }
      if (segSegMinDistSq(a0[0], a0[1], a1[0], a1[1], b0[0], b0[1], b1[0], b1[1]) < gapSq) {
        return true;
      }
    }
  }
  return false;
}

function isSimpleOpenPolygon(open: readonly Vec2[]): boolean {
  const n = open.length;
  if (n < 3) return false;
  if (n === 3) return Math.abs(signedArea(open)) > 1e-4;
  for (let i = 0; i < n; i += 1) {
    const a0 = open[i];
    const a1 = open[i + 1 < n ? i + 1 : 0];
    for (let j = i + 2; j < n; j += 1) {
      if (i === 0 && j === n - 1) continue;
      const b0 = open[j];
      const b1 = open[j + 1 < n ? j + 1 : 0];
      if (
        segIntersectParams(a0[0], a0[1], a1[0], a1[1], b0[0], b0[1], b1[0], b1[1]) ||
        segSegMinDistSq(a0[0], a0[1], a1[0], a1[1], b0[0], b0[1], b1[0], b1[1]) <= 1e-6
      ) {
        return false;
      }
    }
  }
  return true;
}

function polylineLength(pts: readonly Vec2[]): number {
  let total = 0;
  for (let i = 1; i < pts.length; i += 1) {
    total += dist(pts[i - 1], pts[i]);
  }
  return total;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) * 0.5;
}

function computeAlleeOffset(width: number, metersPerUnit: number): number {
  const unitScale = clamp(1.4 / Math.max(0.01, metersPerUnit || 1), 0.35, 1.15);
  return width * 0.5 + Math.max(1.4, 2.3 * unitScale);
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

function isPointInsideAnyWater(
  px: number,
  py: number,
  waters: readonly WaterObstacle[],
): boolean {
  for (let i = 0; i < waters.length; i += 1) {
    const wf = waters[i];
    if (inBBox(px, py, wf, 0) && pointInOpenPolyXY(px, py, wf.open)) {
      return true;
    }
  }
  return false;
}

function isPointInBridgeDeck(
  px: number,
  py: number,
  br: StreetBridgeSpec,
  endPad: number,
  extraWidth: number,
): boolean {
  const rawHalfLen = Math.max(
    (br.length ?? Math.max(24, br.width * 4)) * 0.5,
    (br.length ?? Math.max(br.width * 2.2, 18)) * 0.5,
  );
  const halfLen = rawHalfLen + endPad;
  const halfW = br.width * 0.5 + extraWidth;
  const dx = px - br.position[0];
  const dy = py - br.position[1];
  const cs = Math.cos(br.angle);
  const sn = Math.sin(br.angle);
  const along = dx * cs + dy * sn;
  const across = -dx * sn + dy * cs;
  return Math.abs(along) <= halfLen && Math.abs(across) <= halfW;
}

function isPointInsideAnyBridge(
  px: number,
  py: number,
  waters: readonly WaterObstacle[],
  endPad: number,
  extraWidth: number,
): boolean {
  for (let i = 0; i < waters.length; i += 1) {
    const bridges = waters[i].bridges;
    for (let bi = 0; bi < bridges.length; bi += 1) {
      if (isPointInBridgeDeck(px, py, bridges[bi], endPad, extraWidth)) {
        return true;
      }
    }
  }
  return false;
}

/** Exact Liang–Barsky 2D segment vs oriented bridge deck OBB intersection test. */
function segIntersectsBridgeDeck(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  br: StreetBridgeSpec,
  endPad: number,
  extraWidth: number,
): boolean {
  const rawHalfLen = Math.max(
    (br.length ?? Math.max(24, br.width * 4)) * 0.5,
    (br.length ?? Math.max(br.width * 2.2, 18)) * 0.5,
  );
  const halfLen = rawHalfLen + endPad;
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
  endPad: number,
  extraWidth: number,
): boolean {
  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1];
    const b = pts[i];
    for (let wi = 0; wi < waters.length; wi += 1) {
      const bridges = waters[wi].bridges;
      for (let bi = 0; bi < bridges.length; bi += 1) {
        if (segIntersectsBridgeDeck(a[0], a[1], b[0], b[1], bridges[bi], endPad, extraWidth)) {
          return true;
        }
      }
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

function isPointAndOffsetsDry(
  sx: number,
  sy: number,
  nx: number,
  ny: number,
  waters: readonly WaterObstacle[],
  bridgeEndPad: number,
  bridgeExtraWidth: number,
  alleeOffset: number,
): boolean {
  if (isPointInsideAnyWater(sx, sy, waters)) return false;
  if (isPointInsideAnyBridge(sx, sy, waters, bridgeEndPad, bridgeExtraWidth)) return false;
  if (alleeOffset > 0) {
    const lx = sx + nx * alleeOffset;
    const ly = sy + ny * alleeOffset;
    const rx = sx - nx * alleeOffset;
    const ry = sy - ny * alleeOffset;
    if (isPointInsideAnyWater(lx, ly, waters) || isPointInsideAnyWater(rx, ry, waters)) {
      return false;
    }
    if (
      isPointInsideAnyBridge(lx, ly, waters, bridgeEndPad, bridgeExtraWidth) ||
      isPointInsideAnyBridge(rx, ry, waters, bridgeEndPad, bridgeExtraWidth)
    ) {
      return false;
    }
  }
  return true;
}

function polylineViolatesAlleeDryness(
  pts: readonly Vec2[],
  waters: readonly WaterObstacle[],
  alleeOffset: number,
  bridgeEndPad: number,
  bridgeExtraWidth: number,
): boolean {
  if (pts.length <= 1) return true;
  if (waters.length === 0) return false;
  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1];
    const b = pts[i];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const segLen = Math.hypot(dx, dy);
    if (segLen <= 1e-9) {
      if (
        !isPointAndOffsetsDry(a[0], a[1], 0, 1, waters, bridgeEndPad, bridgeExtraWidth, alleeOffset)
      ) {
        return true;
      }
      continue;
    }
    const nx = -dy / segLen;
    const ny = dx / segLen;
    const steps = Math.min(MAX_ALLEE_SAMPLES, Math.max(2, Math.ceil(segLen / 1.0)));
    for (let s = 0; s <= steps; s += 1) {
      const t = s / steps;
      const sx = a[0] + dx * t;
      const sy = a[1] + dy * t;
      if (
        !isPointAndOffsetsDry(
          sx,
          sy,
          nx,
          ny,
          waters,
          bridgeEndPad,
          bridgeExtraWidth,
          alleeOffset,
        )
      ) {
        return true;
      }
    }
  }
  if (polylineIntersectsAnyBridge(pts, waters, bridgeEndPad, bridgeExtraWidth)) {
    return true;
  }
  if (polylineCrossesAnyWaterEdge(pts, waters)) {
    return true;
  }
  return false;
}

function isHardExcludedAlleeStreet(st: StreetSegment): boolean {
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

function segmentCircleParams(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  r: number,
): number[] {
  const dx = bx - ax;
  const dy = by - ay;
  const fx = ax - cx;
  const fy = ay - cy;
  const a = dx * dx + dy * dy;
  if (a < 1e-12) return [];
  const b = 2 * (fx * dx + fy * dy);
  const c = fx * fx + fy * fy - r * r;
  const disc = b * b - 4 * a * c;
  if (disc <= 1e-12) return [];
  const sq = Math.sqrt(disc);
  const t1 = (-b - sq) / (2 * a);
  const t2 = (-b + sq) / (2 * a);
  const out: number[] = [];
  if (t1 > EPS && t1 < 1 - EPS) out.push(t1);
  if (t2 > EPS && t2 < 1 - EPS && Math.abs(t2 - t1) > EPS) out.push(t2);
  out.sort((u, v) => u - v);
  return out;
}

function streetEntersInnerCircle(
  pts: readonly Vec2[],
  cx: number,
  cy: number,
  cutR: number,
): boolean {
  const cutRSq = cutR * cutR;
  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1];
    const b = pts[i];
    if (pointToSegDistSq(cx, cy, a[0], a[1], b[0], b[1]) < cutRSq) {
      return true;
    }
  }
  return false;
}

function clipPolylineOutsideCircle(
  pts: readonly Vec2[],
  cx: number,
  cy: number,
  outerR: number,
  minRunLen: number,
): Vec2[][] {
  if (pts.length < 2) return [];
  const outerRSq = outerR * outerR;
  const runs: Vec2[][] = [];
  let cur: Vec2[] = [];

  const pushPt = (p: Vec2): void => {
    const prev = cur[cur.length - 1];
    if (!prev || Math.hypot(p[0] - prev[0], p[1] - prev[1]) > 0.05) {
      cur.push(roundPt(p));
    }
  };

  const flushRun = (): void => {
    if (cur.length >= 2 && polylineLength(cur) >= minRunLen) {
      runs.push(cur);
    }
    cur = [];
  };

  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1];
    const b = pts[i];
    const ts = segmentCircleParams(a[0], a[1], b[0], b[1], cx, cy, outerR);
    const knots: number[] = [0, ...ts, 1];
    for (let k = 1; k < knots.length; k += 1) {
      const t0 = knots[k - 1];
      const t1 = knots[k];
      const tm = (t0 + t1) * 0.5;
      const mx = a[0] + (b[0] - a[0]) * tm;
      const my = a[1] + (b[1] - a[1]) * tm;
      const midDistSq = (mx - cx) * (mx - cx) + (my - cy) * (my - cy);
      if (midDistSq >= outerRSq - 1e-4) {
        const p0: Vec2 = [a[0] + (b[0] - a[0]) * t0, a[1] + (b[1] - a[1]) * t0];
        const p1: Vec2 = [a[0] + (b[0] - a[0]) * t1, a[1] + (b[1] - a[1]) * t1];
        pushPt(p0);
        pushPt(p1);
      } else {
        flushRun();
      }
    }
  }
  flushRun();
  return runs;
}

function clipCoreParkVehicularStreets(
  ctx: MorphologyHookContext,
  cx: number,
  cy: number,
  coreParkR: number,
  mpu: number,
): void {
  const triggerR = coreParkR * 0.96;
  const minClippedLen = Math.max(2.0, 4.0 / mpu);
  const existingIds = new Set<string>(ctx.streets.map((s) => s.id));
  const additions: StreetSegment[] = [];

  for (let i = ctx.streets.length - 1; i >= 0; i -= 1) {
    const st = ctx.streets[i];
    if (
      st.kind === 'rail' ||
      st.id.startsWith('st-rail-') ||
      st.id.startsWith('st-runway-') ||
      st.id.startsWith('st-taxi') ||
      st.points.length < 2
    ) {
      continue;
    }
    if (!streetEntersInnerCircle(st.points, cx, cy, triggerR)) continue;

    const runs = clipPolylineOutsideCircle(st.points, cx, cy, coreParkR, minClippedLen);
    if (runs.length === 0) {
      ctx.streets.splice(i, 1);
      continue;
    }

    let bestIdx = 0;
    let bestLen = polylineLength(runs[0]);
    for (let r = 1; r < runs.length; r += 1) {
      const rl = polylineLength(runs[r]);
      if (rl > bestLen) {
        bestLen = rl;
        bestIdx = r;
      }
    }

    st.points = runs[bestIdx];
    for (let r = 0; r < runs.length; r += 1) {
      if (r === bestIdx) continue;
      let nextId = `${st.id}-sov-b${r}`;
      let suffix = r;
      while (existingIds.has(nextId)) {
        suffix += 1;
        nextId = `${st.id}-sov-b${suffix}`;
      }
      existingIds.add(nextId);
      additions.push({
        ...st,
        id: nextId,
        points: runs[r],
      });
    }
  }

  for (let i = 0; i < additions.length; i += 1) {
    ctx.streets.push(additions[i]);
  }
}

function buildRegularCircleOpenPoly(cx: number, cy: number, r: number, sides: number): Vec2[] {
  const open: Vec2[] = [];
  for (let i = 0; i < sides; i += 1) {
    const ang = (i / sides) * TWO_PI;
    open.push(roundPt([cx + Math.cos(ang) * r, cy + Math.sin(ang) * r]));
  }
  if (signedArea(open) < 0) open.reverse();
  return open;
}

function collectLandmarkObstacles(
  landmarks: readonly MorphologyHookContext['landmarks'][number][],
): Array<{ poly: PolyObstacle | null; wings: PolyObstacle[]; pos: Vec2 }> {
  const out: Array<{ poly: PolyObstacle | null; wings: PolyObstacle[]; pos: Vec2 }> = [];
  for (let i = 0; i < landmarks.length; i += 1) {
    const lm = landmarks[i];
    const wings: PolyObstacle[] = [];
    if (lm.wings) {
      for (let wi = 0; wi < lm.wings.length; wi += 1) {
        const wp = makePolyObstacle(lm.wings[wi]);
        if (wp) wings.push(wp);
      }
    }
    out.push({
      poly: makePolyObstacle(lm.footprint),
      wings,
      pos: lm.position,
    });
  }
  return out;
}

function isWithinBounds(bb: PolyObstacle, bounds: BBox, pad: number): boolean {
  return (
    bb.minX >= bounds[0] + pad &&
    bb.maxX <= bounds[2] - pad &&
    bb.minY >= bounds[1] + pad &&
    bb.maxY <= bounds[3] - pad
  );
}

function carveCentralFountainPond(
  ctx: MorphologyHookContext,
  cx: number,
  cy: number,
  coreParkR: number,
  ringR: number,
  ringWidth: number,
): void {
  if (ctx.waterFeatures.some((w) => w.id === SOVIET_CENTRAL_POND_ID)) return;

  const basePondR = clamp(coreParkR * 0.36, 22, 62);
  const landmarks = collectLandmarkObstacles(ctx.landmarks);
  const existingWaters = buildWaterObstacles(ctx.waterFeatures);
  const minLmGap = 3.0;
  const minWaterGap = 4.0;
  const boundsPad = 4.0;

  const fitsAt = (px: number, py: number, r: number): Vec2[] | null => {
    const open = buildRegularCircleOpenPoly(px, py, r, POND_SEGMENTS);
    if (!isSimpleOpenPolygon(open)) return null;
    const bb = bboxOfPts(open);
    const polyObs: PolyObstacle = {
      open,
      minX: bb.minX,
      minY: bb.minY,
      maxX: bb.maxX,
      maxY: bb.maxY,
    };
    if (!isWithinBounds(polyObs, ctx.bounds, boundsPad)) return null;

    for (let i = 0; i < existingWaters.length; i += 1) {
      if (ringsOverlapOrCloserThan(polyObs, existingWaters[i], minWaterGap)) {
        return null;
      }
    }

    for (let i = 0; i < landmarks.length; i += 1) {
      const lm = landmarks[i];
      if (insidePolyWithMargin(lm.pos[0], lm.pos[1], polyObs, minLmGap)) {
        return null;
      }
      if (lm.poly && ringsOverlapOrCloserThan(polyObs, lm.poly, minLmGap)) {
        return null;
      }
      for (let wi = 0; wi < lm.wings.length; wi += 1) {
        if (ringsOverlapOrCloserThan(polyObs, lm.wings[wi], minLmGap)) {
          return null;
        }
      }
    }

    return open;
  };

  // Try exact center first, then spiral inside `coreParkR`, and finally outer park fallback.
  const radiusScales = [1.0, 0.88, 0.76, 0.64];
  for (let si = 0; si < radiusScales.length; si += 1) {
    const r = r2(basePondR * radiusScales[si]);
    if (r < 12) continue;

    const exact = fitsAt(cx, cy, r);
    if (exact) {
      ctx.waterFeatures.push({
        id: SOVIET_CENTRAL_POND_ID,
        kind: 'pond',
        polygon: [...exact, [exact[0][0], exact[0][1]]],
      });
      return;
    }

    const maxCoreOffset = Math.max(0, coreParkR - r - 2.0);
    const maxRingOffset = Math.max(maxCoreOffset, ringR - ringWidth * 0.5 - r - 4.0);
    const stepR = Math.max(6, r * 0.35);

    for (let off = stepR; off <= maxRingOffset + 1e-4; off += stepR) {
      const ringSteps = Math.max(12, Math.ceil((TWO_PI * off) / Math.max(8, r * 0.6)));
      for (let k = 0; k < ringSteps; k += 1) {
        const ang = (k / ringSteps) * TWO_PI;
        const px = cx + Math.cos(ang) * off;
        const py = cy + Math.sin(ang) * off;
        const open = fitsAt(px, py, r);
        if (open) {
          ctx.waterFeatures.push({
            id: SOVIET_CENTRAL_POND_ID,
            kind: 'pond',
            polygon: [...open, [open[0][0], open[0][1]]],
          });
          return;
        }
      }
    }
  }
}

function decimateArc(line: readonly Vec2[]): Vec2[] {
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
}

function trimDryRunToVerified(
  pts: readonly Vec2[],
  waters: readonly WaterObstacle[],
  alleeOffset: number,
  bridgeEndInset: number,
  bridgeExtraWidth: number,
  minLen: number,
): Vec2[] | null {
  let start = 0;
  let end = pts.length - 1;
  while (end - start >= 1) {
    const candidate = decimateArc(pts.slice(start, end + 1).map(roundPt));
    if (candidate.length >= 2 && polylineLength(candidate) >= minLen) {
      if (
        !polylineViolatesAlleeDryness(
          candidate,
          waters,
          alleeOffset,
          bridgeEndInset,
          bridgeExtraWidth,
        )
      ) {
        return candidate;
      }
    } else {
      return null;
    }
    // Trim 1 sample from whichever end is wet/closer to crossing.
    const headPair = [roundPt(pts[start]), roundPt(pts[start + 1])];
    const tailPair = [roundPt(pts[end - 1]), roundPt(pts[end])];
    const headBad = polylineViolatesAlleeDryness(
      headPair,
      waters,
      alleeOffset,
      bridgeEndInset,
      bridgeExtraWidth,
    );
    const tailBad = polylineViolatesAlleeDryness(
      tailPair,
      waters,
      alleeOffset,
      bridgeEndInset,
      bridgeExtraWidth,
    );
    if (headBad && !tailBad) {
      start += 1;
    } else if (tailBad && !headBad) {
      end -= 1;
    } else {
      start += 1;
      end -= 1;
    }
  }
  return null;
}

function segTouchesPolyObstacle(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  poly: PolyObstacle,
  margin: number,
): boolean {
  const sMinX = (ax < bx ? ax : bx) - margin;
  const sMaxX = (ax > bx ? ax : bx) + margin;
  const sMinY = (ay < by ? ay : by) - margin;
  const sMaxY = (ay > by ? ay : by) + margin;
  if (sMaxX < poly.minX || sMinX > poly.maxX || sMaxY < poly.minY || sMinY > poly.maxY) {
    return false;
  }
  if (
    insidePolyWithMargin(ax, ay, poly, margin) ||
    insidePolyWithMargin(bx, by, poly, margin) ||
    insidePolyWithMargin((ax + bx) * 0.5, (ay + by) * 0.5, poly, margin)
  ) {
    return true;
  }
  const marginSq = margin * margin;
  const open = poly.open;
  const n = open.length;
  for (let e = 0; e < n; e += 1) {
    const c = open[e];
    const d = open[e + 1 < n ? e + 1 : 0];
    if (segSegMinDistSq(ax, ay, bx, by, c[0], c[1], d[0], d[1]) < marginSq) {
      return true;
    }
  }
  return false;
}

function polylineTouchesPolyObstacle(
  pts: readonly Vec2[],
  poly: PolyObstacle,
  margin: number,
): boolean {
  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1];
    const b = pts[i];
    if (segTouchesPolyObstacle(a[0], a[1], b[0], b[1], poly, margin)) {
      return true;
    }
  }
  return false;
}

function splitPolylineOutsidePond(
  pts: readonly Vec2[],
  pond: PolyObstacle,
  shoreBuf: number,
  sampleStep: number,
  minRunLen: number,
): Vec2[][] {
  const dense: Array<{ pt: Vec2; dry: boolean }> = [];
  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1];
    const b = pts[i];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const segLen = Math.hypot(dx, dy);
    const steps = Math.max(1, Math.ceil(segLen / sampleStep));
    const startS = i === 1 ? 0 : 1;
    for (let s = startS; s <= steps; s += 1) {
      const t = s / steps;
      const x = a[0] + dx * t;
      const y = a[1] + dy * t;
      dense.push({
        pt: [x, y],
        dry: !insidePolyWithMargin(x, y, pond, shoreBuf),
      });
    }
  }
  if (dense.length < 2) return [];

  const rawRuns: Vec2[][] = [];
  let cur: Vec2[] = [];
  for (let i = 0; i < dense.length; i += 1) {
    const item = dense[i];
    if (item.dry) {
      const prev = cur[cur.length - 1];
      if (!prev || Math.hypot(item.pt[0] - prev[0], item.pt[1] - prev[1]) > 1e-4) {
        cur.push(item.pt);
      }
    } else if (cur.length > 0) {
      if (cur.length >= 2) rawRuns.push(cur);
      cur = [];
    }
  }
  if (cur.length >= 2) rawRuns.push(cur);

  // Split any run edge that still touches/crosses the pond ring after rounding/decimation.
  const cleanRuns: Vec2[][] = [];
  for (let ri = 0; ri < rawRuns.length; ri += 1) {
    const dec = decimateArc(rawRuns[ri].map(roundPt));
    let sub: Vec2[] = [];
    for (let i = 0; i < dec.length; i += 1) {
      const p = dec[i];
      if (sub.length === 0) {
        if (!insidePolyWithMargin(p[0], p[1], pond, 0.05)) {
          sub.push(p);
        }
        continue;
      }
      const prev = sub[sub.length - 1];
      if (segTouchesPolyObstacle(prev[0], prev[1], p[0], p[1], pond, 0.05)) {
        if (sub.length >= 2 && polylineLength(sub) >= minRunLen) {
          cleanRuns.push(sub);
        }
        sub = insidePolyWithMargin(p[0], p[1], pond, 0.05) ? [] : [p];
      } else {
        sub.push(p);
      }
    }
    if (sub.length >= 2 && polylineLength(sub) >= minRunLen) {
      cleanRuns.push(sub);
    }
  }
  return cleanRuns;
}

/**
 * Clips ALL non-bridge, non-elevated ground streets (including `kind: 'passage'`
 * / `st-sub-*`) strictly outside `wf-sov-central-pond` before `organicCityEngine`
 * exports the road graph back onto `built.streetLayout.streets`.
 */
function clipAllGroundStreetsOutsideCentralPond(
  ctx: MorphologyHookContext,
  mpu: number,
): void {
  const pondWf = ctx.waterFeatures.find((w) => w.id === SOVIET_CENTRAL_POND_ID);
  if (!pondWf) return;
  const pondObs = makePolyObstacle(pondWf.polygon);
  if (!pondObs) return;

  const shoreBuf = 0.85;
  const sampleStep = 0.5;
  const minRunLen = Math.max(2.5, 4.0 / mpu);
  const existingIds = new Set<string>(ctx.streets.map((s) => s.id));
  const additions: StreetSegment[] = [];

  for (let i = ctx.streets.length - 1; i >= 0; i -= 1) {
    const st = ctx.streets[i];
    if (
      st.elevated === true ||
      st.id.startsWith('st-bridge-') ||
      st.style === 'monumental_bridge' ||
      st.style === 'viaduct' ||
      st.points.length < 2
    ) {
      continue;
    }
    if (!polylineTouchesPolyObstacle(st.points, pondObs, shoreBuf)) {
      continue;
    }

    const runs = splitPolylineOutsidePond(st.points, pondObs, shoreBuf, sampleStep, minRunLen);
    if (runs.length === 0) {
      ctx.streets.splice(i, 1);
      continue;
    }

    let bestIdx = 0;
    let bestLen = polylineLength(runs[0]);
    for (let r = 1; r < runs.length; r += 1) {
      const rl = polylineLength(runs[r]);
      if (rl > bestLen) {
        bestLen = rl;
        bestIdx = r;
      }
    }

    st.points = runs[bestIdx];
    delete st.treeAllee;

    let extraSeq = 0;
    for (let r = 0; r < runs.length; r += 1) {
      if (r === bestIdx) continue;
      extraSeq += 1;
      let nextId = `${st.id}-sov-pond-${extraSeq}`;
      while (existingIds.has(nextId)) {
        extraSeq += 1;
        nextId = `${st.id}-sov-pond-${extraSeq}`;
      }
      existingIds.add(nextId);
      const copy: StreetSegment = {
        ...st,
        id: nextId,
        points: runs[r],
      };
      delete copy.treeAllee;
      additions.push(copy);
    }
  }

  for (let i = 0; i < additions.length; i += 1) {
    ctx.streets.push(additions[i]);
  }
}

function buildOuterRingArterial(
  ctx: MorphologyHookContext,
  cx: number,
  cy: number,
  ringR: number,
  ringWidth: number,
  waters: readonly WaterObstacle[],
  mpu: number,
): void {
  const alleeOffset = computeAlleeOffset(ringWidth, mpu);
  const bridgeEndPad = 0.35;
  const bridgeExtraWidth = 0.45;
  const minArcLen = Math.max(4.0, MIN_RING_ARC_LEN_FACTOR / mpu);

  const ringPoints: Vec2[] = [];
  for (let i = 0; i < RING_SEGMENTS; i += 1) {
    const ang = (i / RING_SEGMENTS) * TWO_PI;
    ringPoints.push(roundPt([cx + Math.cos(ang) * ringR, cy + Math.sin(ang) * ringR]));
  }
  ringPoints.push([ringPoints[0][0], ringPoints[0][1]]);

  const makeSeg = (id: string, pts: Vec2[]): StreetSegment => ({
    id,
    kind: 'arterial',
    points: pts,
    width: ringWidth,
    name: '微區林蔭外環大道',
    isLandmarkStreet: true,
    style: 'grand_avenue',
    treeAllee: true,
  });

  if (
    !polylineViolatesAlleeDryness(
      ringPoints,
      waters,
      alleeOffset,
      bridgeEndPad,
      bridgeExtraWidth,
    )
  ) {
    ctx.streets.push(makeSeg(SOVIET_OUTER_RING_ID, ringPoints));
    return;
  }

  // Densify closed loop at <= 1.0u spacing and split strictly into dry-shore arcs.
  const dense: Array<{ pt: Vec2; dry: boolean }> = [];
  for (let i = 1; i < ringPoints.length; i += 1) {
    const a = ringPoints[i - 1];
    const b = ringPoints[i];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const segLen = Math.hypot(dx, dy);
    const nx = segLen > 1e-9 ? -dy / segLen : 0;
    const ny = segLen > 1e-9 ? dx / segLen : 1;
    const n = Math.max(1, Math.ceil(segLen / 1.0));
    for (let s = 0; s < n; s += 1) {
      const t = s / n;
      const x = a[0] + dx * t;
      const y = a[1] + dy * t;
      const dry = isPointAndOffsetsDry(
        x,
        y,
        nx,
        ny,
        waters,
        bridgeEndPad,
        bridgeExtraWidth,
        alleeOffset,
      );
      dense.push({ pt: [x, y], dry });
    }
  }
  if (dense.length < 3) return;

  const firstWetIdx = dense.findIndex((item) => !item.dry);
  if (firstWetIdx < 0) return;

  const rotated: Array<{ pt: Vec2; dry: boolean }> = [];
  for (let i = 0; i < dense.length; i += 1) {
    rotated.push(dense[(firstWetIdx + i) % dense.length]);
  }

  const rawRuns: Vec2[][] = [];
  let cur: Vec2[] = [];
  for (let i = 0; i < rotated.length; i += 1) {
    const item = rotated[i];
    if (item.dry) {
      const prev = cur[cur.length - 1];
      if (!prev || Math.hypot(item.pt[0] - prev[0], item.pt[1] - prev[1]) > 1e-4) {
        cur.push(item.pt);
      }
    } else if (cur.length > 0) {
      if (cur.length >= 2) rawRuns.push(cur);
      cur = [];
    }
  }
  if (cur.length >= 2) rawRuns.push(cur);

  let emitted = 0;
  for (let i = 0; i < rawRuns.length; i += 1) {
    const verified = trimDryRunToVerified(
      rawRuns[i],
      waters,
      alleeOffset,
      bridgeEndPad,
      bridgeExtraWidth,
      minArcLen,
    );
    if (!verified) continue;
    emitted += 1;
    const id = emitted === 1 ? SOVIET_OUTER_RING_ID : `${SOVIET_OUTER_RING_ID}-${emitted}`;
    ctx.streets.push(makeSeg(id, verified));
  }
}

function sanitizeExistingTreeAllees(
  ctx: MorphologyHookContext,
  waters: readonly WaterObstacle[],
  mpu: number,
): void {
  for (let i = 0; i < ctx.streets.length; i += 1) {
    const st = ctx.streets[i];
    if (!st.treeAllee) continue;
    if (isHardExcludedAlleeStreet(st) || st.points.length <= 1) {
      delete st.treeAllee;
      continue;
    }
    const alleeOffset = computeAlleeOffset(st.width, mpu);
    if (polylineViolatesAlleeDryness(st.points, waters, alleeOffset, 0.25, 0.35)) {
      delete st.treeAllee;
    }
  }
}

function plantConiferShelterbelt(
  ctx: MorphologyHookContext,
  cx: number,
  cy: number,
  ringR: number,
  ringWidth: number,
  coreParkR: number,
  waters: readonly WaterObstacle[],
  rng: MorphologyHookContext['rng'],
): void {
  if (ctx.trees.some((t) => t.clusterId?.startsWith(SOVIET_CONIFER_CLUSTER_PREFIX))) {
    return;
  }

  const [bMinX, bMinY, bMaxX, bMaxY] = ctx.bounds;
  const minR = Math.max(40, Math.min(ctx.rx, ctx.ry));
  const scale = clamp(minR / 280, 0.55, 1.3);
  const rMin = r2(2.4 * scale);
  const rMax = r2(4.4 * scale);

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

  const landmarks = collectLandmarkObstacles(ctx.landmarks);
  const placedTrees: PlacedTree[] = ctx.trees.map((t) => ({
    x: t.position[0],
    y: t.position[1],
    r: t.radius,
  }));

  const isPosClear = (x: number, y: number, r: number): boolean => {
    const edgePad = r + 4;
    if (
      x < bMinX + edgePad ||
      x > bMaxX - edgePad ||
      y < bMinY + edgePad ||
      y > bMaxY - edgePad
    ) {
      return false;
    }

    for (let i = 0; i < waters.length; i += 1) {
      if (insidePolyWithMargin(x, y, waters[i], r + 3.5)) return false;
      const bridges = waters[i].bridges;
      for (let bi = 0; bi < bridges.length; bi += 1) {
        if (isPointInBridgeDeck(x, y, bridges[bi], 0.25, r + 2.0)) return false;
      }
    }

    for (let i = 0; i < streetSegs.length; i += 1) {
      const s = streetSegs[i];
      const pad = r + 1.5;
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
      if (insidePolyWithMargin(x, y, zoneObs[i], r + 2.0)) return false;
    }

    for (let i = 0; i < buildingObs.length; i += 1) {
      if (insidePolyWithMargin(x, y, buildingObs[i], r + 2.5)) return false;
    }

    for (let i = 0; i < landmarks.length; i += 1) {
      const lm = landmarks[i];
      if (dist([x, y], lm.pos) < r + 6.0) return false;
      if (lm.poly && insidePolyWithMargin(x, y, lm.poly, r + 4.0)) return false;
      for (let wi = 0; wi < lm.wings.length; wi += 1) {
        if (insidePolyWithMargin(x, y, lm.wings[wi], r + 3.5)) return false;
      }
    }

    for (let i = 0; i < ctx.marketStalls.length; i += 1) {
      const st = ctx.marketStalls[i];
      const sr = Math.max(st.width, st.height) * 0.6 + r + 2.5;
      if (dist([x, y], st.center) < sr) return false;
    }

    for (let i = 0; i < placedTrees.length; i += 1) {
      const pt = placedTrees[i];
      const dx = x - pt.x;
      const dy = y - pt.y;
      const minSep = pt.r + r + 0.8;
      if (dx * dx + dy * dy < minSep * minSep) return false;
    }

    return true;
  };

  let added = 0;
  let clusterSeq = 0;

  const growCluster = (
    seedX: number,
    seedY: number,
    minCount: number,
    maxCount: number,
    budgetCap: number,
  ): void => {
    const cap = Math.min(budgetCap, MAX_CONIFER_TREES);
    if (added >= cap) return;
    const target = Math.min(rng.nextInt(minCount, maxCount), cap - added);
    if (target <= 0) return;

    const clusterId = `${SOVIET_CONIFER_CLUSTER_PREFIX}${clusterSeq}`;
    const local: PlacedTree[] = [];

    for (let attempt = 0; attempt < 6; attempt += 1) {
      const ang = rng.range(0, TWO_PI);
      const off = attempt === 0 ? rng.range(0, 2.5 * scale) : rng.range(2.5 * scale, 10 * scale);
      const ax = seedX + Math.cos(ang) * off;
      const ay = seedY + Math.sin(ang) * off;
      const ar = r2(rng.range(rMin, rMax));
      if (isPosClear(ax, ay, ar)) {
        const dot: StreetTreeDot = {
          position: roundPt([ax, ay]),
          radius: ar,
          kind: 'grove',
          clusterId,
        };
        ctx.trees.push(dot);
        const rec: PlacedTree = { x: dot.position[0], y: dot.position[1], r: ar };
        placedTrees.push(rec);
        local.push(rec);
        added += 1;
        break;
      }
    }
    if (local.length === 0) return;
    clusterSeq += 1;

    let fails = 0;
    while (local.length < target && added < cap && fails < target * 5) {
      const parent = local[rng.nextInt(0, local.length - 1)];
      const cr = r2(rng.range(rMin, rMax));
      const ang = rng.range(0, TWO_PI);
      const step = rng.range((parent.r + cr) * 1.05, (parent.r + cr) * 1.55);
      const px = parent.x + Math.cos(ang) * step;
      const py = parent.y + Math.sin(ang) * step;
      if (isPosClear(px, py, cr)) {
        const dot: StreetTreeDot = {
          position: roundPt([px, py]),
          radius: cr,
          kind: 'grove',
          clusterId,
        };
        ctx.trees.push(dot);
        const rec: PlacedTree = { x: dot.position[0], y: dot.position[1], r: cr };
        placedTrees.push(rec);
        local.push(rec);
        added += 1;
      } else {
        fails += 1;
      }
    }
  };

  // Phase A: outer windbreak conifer belt outside `st-sov-outer-ring`.
  const outerBudget = Math.min(32, MAX_CONIFER_TREES);
  const outerSlots = 18;
  const basePhase = rng.range(0, TWO_PI);
  const outerOrder = rng.shuffle(Array.from({ length: outerSlots }, (_, idx) => idx));
  const outerStart = ringR + ringWidth * 0.5 + rMax + 4.0;
  const outerSpan = Math.max(24 * scale, Math.min(ctx.rx, ctx.ry) * 0.34);

  for (let i = 0; i < outerOrder.length && added < outerBudget; i += 1) {
    const slot = outerOrder[i];
    const ang = basePhase + (slot / outerSlots) * TWO_PI + rng.range(-0.12, 0.12);
    const rad = outerStart + rng.range(0, outerSpan);
    growCluster(cx + Math.cos(ang) * rad, cy + Math.sin(ang) * rad, 3, 5, outerBudget);
  }

  // Phase B: green edge clusters along the central park rim and outer verge up to 45 total.
  const parkSlots = 12;
  const parkPhase = rng.range(0, TWO_PI);
  const parkOrder = rng.shuffle(Array.from({ length: parkSlots }, (_, idx) => idx));
  for (let i = 0; i < parkOrder.length && added < MAX_CONIFER_TREES; i += 1) {
    const slot = parkOrder[i];
    const ang = parkPhase + (slot / parkSlots) * TWO_PI + rng.range(-0.15, 0.15);
    const rad = coreParkR * rng.range(0.68, 0.94);
    growCluster(cx + Math.cos(ang) * rad, cy + Math.sin(ang) * rad, 2, 4, MAX_CONIFER_TREES);
  }

  // Phase C: elliptical outer-greenbelt probes beyond urban `zoneObs` (`rx * 1.02..1.28`, `ry * 1.02..1.28`).
  const ellipseMults = [1.04, 1.1, 1.16, 1.22, 1.27];
  const ellipseSlots = 24;
  const ellipsePhase = rng.range(0, TWO_PI);
  for (let mi = 0; mi < ellipseMults.length && added < MAX_CONIFER_TREES; mi += 1) {
    const baseMult = ellipseMults[mi];
    const slotOrder = rng.shuffle(Array.from({ length: ellipseSlots }, (_, idx) => idx));
    for (let i = 0; i < slotOrder.length && added < MAX_CONIFER_TREES; i += 1) {
      const slot = slotOrder[i];
      const ang = ellipsePhase + (slot / ellipseSlots) * TWO_PI + rng.range(-0.1, 0.1);
      const mult = clamp(baseMult + rng.range(-0.02, 0.02), 1.02, 1.28);
      const sx = cx + Math.cos(ang) * ctx.rx * mult;
      const sy = cy + Math.sin(ang) * ctx.ry * mult;
      if (sx < bMinX + rMax + 4 || sx > bMaxX - rMax - 4 || sy < bMinY + rMax + 4 || sy > bMaxY - rMax - 4) {
        continue;
      }
      growCluster(sx, sy, 2, 5, MAX_CONIFER_TREES);
    }
  }

  // Phase D: top up remaining budget on the outer shelterbelt ring if still below 45.
  if (added < MAX_CONIFER_TREES) {
    const extraSlots = 16;
    const extraPhase = rng.range(0, TWO_PI);
    const extraOrder = rng.shuffle(Array.from({ length: extraSlots }, (_, idx) => idx));
    for (let i = 0; i < extraOrder.length && added < MAX_CONIFER_TREES; i += 1) {
      const slot = extraOrder[i];
      const ang = extraPhase + (slot / extraSlots) * TWO_PI + rng.range(-0.12, 0.12);
      const rad = outerStart + rng.range(outerSpan * 0.25, outerSpan * 1.4);
      growCluster(cx + Math.cos(ang) * rad, cy + Math.sin(ang) * rad, 2, 4, MAX_CONIFER_TREES);
    }
  }
}

export function applySovietMacro(ctx: MorphologyHookContext): void {
  // Coordinate-exact re-entry idempotency across same array and structuredClone.
  if (
    ctx.streets.some(
      (s) => s.id === SOVIET_OUTER_RING_ID || s.id.startsWith(`${SOVIET_OUTER_RING_ID}-`),
    )
  ) {
    return;
  }

  const rng = ctx.rng.fork('soviet-macro');
  const [cx, cy] = ctx.center;
  const mpu =
    Number.isFinite(ctx.metersPerUnit) && ctx.metersPerUnit > 0 ? ctx.metersPerUnit : 2.0;
  const unitScale = clamp(2.0 / mpu, 0.34, 1.35);

  const ringR = clamp(Math.min(ctx.rx, ctx.ry) * 0.64, 110, 250);
  const coreParkR = ringR * 0.44;

  // Strip inherited medieval circular ring roads so only the single clean Soviet outer ring remains.
  for (let i = ctx.streets.length - 1; i >= 0; i -= 1) {
    const id = ctx.streets[i].id;
    if (
      id.startsWith('st-ring-') ||
      id.startsWith('st-wall-') ||
      id.startsWith('st-art-in-open-ring')
    ) {
      ctx.streets.splice(i, 1);
    }
  }

  // Compute wide boulevard width (L1:L3 >= 3.5:1) relative to existing narrow lanes.
  const l3Widths: number[] = [];
  for (let i = 0; i < ctx.streets.length; i += 1) {
    const s = ctx.streets[i];
    if (s.kind === 'alley' || s.kind === 'passage') l3Widths.push(s.width);
  }
  if (l3Widths.length === 0) {
    for (let i = 0; i < ctx.streets.length; i += 1) {
      const s = ctx.streets[i];
      if (s.kind === 'street') l3Widths.push(s.width);
    }
  }
  const refL3Width =
    l3Widths.length > 0 ? Math.max(0.75, median(l3Widths)) : clamp(1.6 * unitScale, 0.85, 2.2);
  const ringWidth = r2(
    clamp(
      Math.max(4.0 * unitScale, 5.0, Math.min(10.0, 22 / mpu), refL3Width * 3.6),
      3.8 * unitScale,
      Math.max(12.0, refL3Width * 3.9),
    ),
  );

  // 1. Strict pedestrian/vehicle separation: clip non-elevated ground vehicular roads out of core park.
  clipCoreParkVehicularStreets(ctx, cx, cy, coreParkR, mpu);

  // 2. Carve central 24-gon fountain pond (`wf-sov-central-pond`), dodging landmarks & existing water.
  carveCentralFountainPond(ctx, cx, cy, coreParkR, ringR, ringWidth);

  // 2b. Clip ALL non-bridge, non-elevated ground streets (incl. `kind: 'passage'` / `st-sub-*`)
  // strictly outside `wf-sov-central-pond` BEFORE `organicCityEngine` exports the road graph.
  clipAllGroundStreetsOutsideCentralPond(ctx, mpu);

  // 3. Build water cache (including the newly carved pond) and emit 28-segment dry-shore outer ring.
  const waters = buildWaterObstacles(ctx.waterFeatures);
  buildOuterRingArterial(ctx, cx, cy, ringR, ringWidth, waters, mpu);

  // 4. Strip `treeAllee` from any violating cross-water, bridge, elevated, or 2-point river-crossing street.
  sanitizeExistingTreeAllees(ctx, waters, mpu);

  // 5. Plant outer conifer shelterbelt / park-edge grove trees (<= 45).
  plantConiferShelterbelt(ctx, cx, cy, ringR, ringWidth, coreParkR, waters, rng);
}
