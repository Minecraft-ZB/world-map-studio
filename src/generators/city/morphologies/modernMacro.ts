/**
 * World Map Studio — Modern Metropolis Macro Skeleton
 * (`src/generators/city/morphologies/modernMacro.ts`)
 *
 * Enriches modern metropolis cities across all 3 subtypes (`manhattan_cliff` / default,
 * `riverbend_cbd`, and `cellular_squares`) while guaranteeing strict coordinate-level
 * same-array and `structuredClone` re-entry idempotency and zero external RNG drift:
 * 1. Pure deterministic `computeModernCentralParkBox(ctx)` shared with `modernBlocks.ts`
 *    (ignores `wf-mod-reservoir`, streets, trees, and blocks so both hooks agree 100%).
 * 2. For `manhattan_cliff` / default:
 *    - Knife-cut truncation of non-bridge ground streets intruding inside `parkBox`.
 *    - Organic curved Central Park reservoir (`wf-mod-reservoir`, `kind: 'pond'`,
 *      ~18%–26% of `parkBox` area, simple polygon, zero overlap with landmarks
 *      including `wings` or pre-existing water bodies).
 *    - Perimeter avenue frame (`st-mod-park-edge-*`: Fifth Ave / Central Park West style)
 *      along dry-bank outer edges of `parkBox`.
 *    - Up to 42 deciduous park canopy trees (`clusterId: 'mod-park-canopy-*'`,
 *      `kind: 'park'`) clustered safely inside `parkBox` around the reservoir.
 * 3. For all 3 subtypes:
 *    - `L1:L3 >= 4.0:1` width hierarchy with `WeakSet` + `wasAllee` re-entry guards.
 *    - Strict `treeAllee: true` tagging on 6–10 core dry-bank arterials and complete
 *      scrubbing of unsafe/bridge/viaduct/elevated/2-pt water-crossing segments using
 *      `<= 1.0u` centerline + bilateral `±alleeOffset` dry-bank sampling and
 *      Liang–Barsky bridge deck OBB checks.
 *
 * Zero circular dependencies: imports only `./types`, `../../../schema/*`,
 * `../../../engine/geometry`, and `../cityGeometry`.
 */

import { clamp, dist } from '../../../engine/geometry';
import type {
  RenderedCityLandmark,
  StreetSegment,
  StreetTreeDot,
  StreetWaterFeature,
} from '../../../schema/engine-contract';
import type { BBox, Vec2 } from '../../../schema/types';
import { segIntersectParams } from '../cityGeometry';
import type { MorphologyHookContext } from './types';

export const MODERN_RESERVOIR_ID = 'wf-mod-reservoir';
export const MODERN_PARK_EDGE_PREFIX = 'st-mod-park-edge-';
export const MODERN_PARK_CANOPY_PREFIX = 'mod-park-canopy-';

const TWO_PI = Math.PI * 2;
const EPS = 1e-6;
const MAX_PARK_CANOPY_TREES = 42;
const RESERVOIR_VERTICES = 32;

/** Per-street re-entry guard preventing cumulative arterial widening on repeated calls. */
const widenedModernStreetObjects = new WeakSet<StreetSegment>();

interface RingBBox {
  readonly open: Vec2[];
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

interface WaterRingCache extends RingBBox {
  readonly feature: StreetWaterFeature;
}

function r2(v: number): number {
  return Math.round(v * 100) / 100;
}

function roundPt(p: Vec2): Vec2 {
  return [r2(p[0]), r2(p[1])];
}

function resolveUnitScale(metersPerUnit: number): number {
  const mpu =
    Number.isFinite(metersPerUnit) && metersPerUnit > 0 ? metersPerUnit : 2.0;
  return clamp(2.0 / mpu, 0.34, 1.35);
}

function resolveRScale(metersPerUnit: number): number {
  const mpu =
    Number.isFinite(metersPerUnit) && metersPerUnit > 0 ? metersPerUnit : 2.0;
  return clamp(1.4 / Math.max(0.01, mpu), 0.35, 1.15);
}

function resolveAlleeOffset(width: number, scale: number): number {
  return width * 0.5 + Math.max(1.4, 2.3 * scale);
}

function stripClosingDuplicate(ring: readonly Vec2[]): Vec2[] {
  const n = ring.length;
  if (n < 2) return ring.slice();
  const a = ring[0];
  const b = ring[n - 1];
  if (Math.hypot(a[0] - b[0], a[1] - b[1]) <= 1e-6) {
    return ring.slice(0, n - 1);
  }
  return ring.slice();
}

function signedArea(open: readonly Vec2[]): number {
  const n = open.length;
  if (n < 3) return 0;
  let sum = 0;
  let ax = open[n - 1][0];
  let ay = open[n - 1][1];
  for (let i = 0; i < n; i += 1) {
    const bx = open[i][0];
    const by = open[i][1];
    sum += ax * by - bx * ay;
    ax = bx;
    ay = by;
  }
  return sum * 0.5;
}

function buildRingBBox(ring: readonly Vec2[]): RingBBox {
  const open = stripClosingDuplicate(ring);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < open.length; i += 1) {
    const p = open[i];
    if (p[0] < minX) minX = p[0];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[1] > maxY) maxY = p[1];
  }
  return { open, minX, minY, maxX, maxY };
}

function buildRectRing(box: BBox): RingBBox {
  const [minX, minY, maxX, maxY] = box;
  return {
    open: [
      [minX, minY],
      [maxX, minY],
      [maxX, maxY],
      [minX, maxY],
    ],
    minX,
    minY,
    maxX,
    maxY,
  };
}

function bboxesOverlap(a: RingBBox, b: RingBBox, pad: number): boolean {
  return !(
    a.maxX + pad < b.minX ||
    a.minX - pad > b.maxX ||
    a.maxY + pad < b.minY ||
    a.minY - pad > b.maxY
  );
}

function pointInRing(x: number, y: number, ring: RingBBox): boolean {
  if (ring.open.length < 3) return false;
  if (x < ring.minX || x > ring.maxX || y < ring.minY || y > ring.maxY) {
    return false;
  }
  const open = ring.open;
  const n = open.length;
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i, i += 1) {
    const xi = open[i][0];
    const yi = open[i][1];
    const xj = open[j][0];
    const yj = open[j][1];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-15) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function pointInRect(x: number, y: number, box: BBox, pad = 0): boolean {
  return (
    x >= box[0] - pad &&
    x <= box[2] + pad &&
    y >= box[1] - pad &&
    y <= box[3] + pad
  );
}

function pointToSegDistSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  if (l2 <= 1e-12) {
    const ex = px - ax;
    const ey = py - ay;
    return ex * ex + ey * ey;
  }
  const t = clamp(((px - ax) * dx + (py - ay) * dy) / l2, 0, 1);
  const ex = px - (ax + dx * t);
  const ey = py - (ay + dy * t);
  return ex * ex + ey * ey;
}

function minDistToRingEdges(px: number, py: number, open: readonly Vec2[]): number {
  const n = open.length;
  if (n === 0) return Infinity;
  let bestSq = Infinity;
  for (let i = 0; i < n; i += 1) {
    const a = open[i];
    const b = open[i + 1 < n ? i + 1 : 0];
    const dSq = pointToSegDistSq(px, py, a[0], a[1], b[0], b[1]);
    if (dSq < bestSq) bestSq = dSq;
  }
  return Math.sqrt(bestSq);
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

function ringsOverlapOrCloserThan(a: RingBBox, b: RingBBox, minGap: number): boolean {
  if (a.open.length < 3 || b.open.length < 3) return false;
  if (!bboxesOverlap(a, b, minGap)) return false;

  for (let i = 0; i < a.open.length; i += 1) {
    if (pointInRing(a.open[i][0], a.open[i][1], b)) return true;
  }
  for (let i = 0; i < b.open.length; i += 1) {
    if (pointInRing(b.open[i][0], b.open[i][1], a)) return true;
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

function isSimplePolygon(open: readonly Vec2[]): boolean {
  const n = open.length;
  if (n < 3) return false;
  for (let i = 0; i < n; i += 1) {
    const a = open[i];
    const b = open[(i + 1) % n];
    for (let j = i + 2; j < n; j += 1) {
      if (i === 0 && j === n - 1) continue;
      const c = open[j];
      const d = open[(j + 1) % n];
      if (segIntersectParams(a[0], a[1], b[0], b[1], c[0], c[1], d[0], d[1])) {
        return false;
      }
    }
  }
  return true;
}

function polylineLength(pts: readonly Vec2[]): number {
  let sum = 0;
  for (let i = 1; i < pts.length; i += 1) {
    sum += dist(pts[i - 1], pts[i]);
  }
  return sum;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) * 0.5;
}

function segmentPolygonCrossingParams(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  open: readonly Vec2[],
): number[] {
  const n = open.length;
  const rdx = bx - ax;
  const rdy = by - ay;
  const ts: number[] = [];

  for (let i = 0; i < n; i += 1) {
    const c = open[i];
    const d = open[i + 1 < n ? i + 1 : 0];
    const sdx = d[0] - c[0];
    const sdy = d[1] - c[1];
    const den = rdx * sdy - rdy * sdx;
    if (Math.abs(den) < 1e-12) continue;
    const ox = c[0] - ax;
    const oy = c[1] - ay;
    const t = (ox * sdy - oy * sdx) / den;
    const u = (ox * rdy - oy * rdx) / den;
    if (t > EPS && t < 1 - EPS && u >= -1e-6 && u <= 1 + 1e-6) {
      ts.push(t);
    }
  }

  if (ts.length <= 1) return ts;
  ts.sort((p, q) => p - q);
  const dedup: number[] = [ts[0]];
  for (let i = 1; i < ts.length; i += 1) {
    if (ts[i] - dedup[dedup.length - 1] > 1e-5) {
      dedup.push(ts[i]);
    }
  }
  return dedup;
}

function buildWaterCache(
  waterFeatures: readonly StreetWaterFeature[],
  excludeId?: string,
): WaterRingCache[] {
  const out: WaterRingCache[] = [];
  for (let i = 0; i < waterFeatures.length; i += 1) {
    const wf = waterFeatures[i];
    if (excludeId && wf.id === excludeId) continue;
    if (wf.polygon.length < 3) continue;
    const bb = buildRingBBox(wf.polygon);
    if (bb.open.length >= 3) {
      out.push({ ...bb, feature: wf });
    }
  }
  return out;
}

function collectLandmarkExclusionRings(landmarks: readonly RenderedCityLandmark[]): RingBBox[] {
  const out: RingBBox[] = [];
  for (let i = 0; i < landmarks.length; i += 1) {
    const lm = landmarks[i];
    if (lm.footprint.length >= 3) {
      const bb = buildRingBBox(lm.footprint);
      if (bb.open.length >= 3) out.push(bb);
    }
    if (lm.wings) {
      for (let wi = 0; wi < lm.wings.length; wi += 1) {
        const wing = lm.wings[wi];
        if (wing.length >= 3) {
          const bb = buildRingBBox(wing);
          if (bb.open.length >= 3) out.push(bb);
        }
      }
    }
  }
  return out;
}

function ringOverlapsAnyLandmark(
  ring: RingBBox,
  landmarkRings: readonly RingBBox[],
  landmarks: readonly RenderedCityLandmark[],
  gap: number,
): boolean {
  for (let i = 0; i < landmarkRings.length; i += 1) {
    if (ringsOverlapOrCloserThan(ring, landmarkRings[i], gap)) return true;
  }
  for (let i = 0; i < landmarks.length; i += 1) {
    const pos = landmarks[i].position;
    if (
      pointInRing(pos[0], pos[1], ring) ||
      minDistToRingEdges(pos[0], pos[1], ring.open) < gap
    ) {
      return true;
    }
  }
  return false;
}

function countLandmarkOverlaps(
  ring: RingBBox,
  landmarkRings: readonly RingBBox[],
  landmarks: readonly RenderedCityLandmark[],
  gap: number,
): number {
  let hits = 0;
  for (let i = 0; i < landmarks.length; i += 1) {
    const lm = landmarks[i];
    let hit =
      pointInRing(lm.position[0], lm.position[1], ring) ||
      minDistToRingEdges(lm.position[0], lm.position[1], ring.open) < gap;
    if (!hit && lm.footprint.length >= 3) {
      const bb = buildRingBBox(lm.footprint);
      if (bb.open.length >= 3 && ringsOverlapOrCloserThan(ring, bb, gap)) hit = true;
    }
    if (!hit && lm.wings) {
      for (let wi = 0; wi < lm.wings.length; wi += 1) {
        const wing = lm.wings[wi];
        if (wing.length < 3) continue;
        const bb = buildRingBBox(wing);
        if (bb.open.length >= 3 && ringsOverlapOrCloserThan(ring, bb, gap)) {
          hit = true;
          break;
        }
      }
    }
    if (hit) hits += 1;
  }
  // Keep unused parameter checked only if callers pass precomputed rings directly.
  if (hits === 0 && landmarks.length === 0 && landmarkRings.length > 0) {
    for (let i = 0; i < landmarkRings.length; i += 1) {
      if (ringsOverlapOrCloserThan(ring, landmarkRings[i], gap)) hits += 1;
    }
  }
  return hits;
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

interface BridgeObbHalf {
  readonly halfLen: number;
  readonly halfW: number;
}

function resolveBridgeHalfExtents(
  br: { length?: number; width: number },
  endPad: number,
  extraWidth: number,
): BridgeObbHalf {
  const rawHalfLen = Math.max(
    (br.length ?? Math.max(24, br.width * 4)) * 0.5,
    (br.length ?? Math.max(br.width * 2.2, 18)) * 0.5,
  );
  return {
    halfLen: rawHalfLen + endPad,
    halfW: br.width * 0.5 + extraWidth,
  };
}

/** Liang–Barsky 2D segment vs outward-padded oriented bridge deck OBB intersection test. */
function segIntersectsBridgeDeck(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  waterCache: readonly WaterRingCache[],
  endPad = 0.35,
  extraWidth = 0.35,
): boolean {
  for (let wi = 0; wi < waterCache.length; wi += 1) {
    const bridges = waterCache[wi].feature.bridges;
    if (!bridges || bridges.length === 0) continue;
    for (let bi = 0; bi < bridges.length; bi += 1) {
      const br = bridges[bi];
      const { halfLen, halfW } = resolveBridgeHalfExtents(br, endPad, extraWidth);
      const cs = Math.cos(br.angle);
      const sn = Math.sin(br.angle);
      const dax = ax - br.position[0];
      const day = ay - br.position[1];
      const dbx = bx - br.position[0];
      const dby = by - br.position[1];
      const x0 = dax * cs + day * sn;
      const y0 = -dax * sn + day * cs;
      const x1 = dbx * cs + dby * sn;
      const y1 = -dbx * sn + dby * cs;
      const dx = x1 - x0;
      const dy = y1 - y0;

      let t0 = 0;
      let t1 = 1;
      let ok = true;

      if (Math.abs(dx) < 1e-12) {
        if (x0 < -halfLen || x0 > halfLen) ok = false;
      } else {
        const inv = 1 / dx;
        let tNear = (-halfLen - x0) * inv;
        let tFar = (halfLen - x0) * inv;
        if (tNear > tFar) {
          const tmp = tNear;
          tNear = tFar;
          tFar = tmp;
        }
        if (tNear > t0) t0 = tNear;
        if (tFar < t1) t1 = tFar;
        if (t0 > t1) ok = false;
      }

      if (ok) {
        if (Math.abs(dy) < 1e-12) {
          if (y0 < -halfW || y0 > halfW) ok = false;
        } else {
          const inv = 1 / dy;
          let tNear = (-halfW - y0) * inv;
          let tFar = (halfW - y0) * inv;
          if (tNear > tFar) {
            const tmp = tNear;
            tNear = tFar;
            tFar = tmp;
          }
          if (tNear > t0) t0 = tNear;
          if (tFar < t1) t1 = tFar;
          if (t0 > t1) ok = false;
        }
      }

      if (ok) return true;
    }
  }
  return false;
}

function pointInAnyWaterOrBridge(
  px: number,
  py: number,
  waterCache: readonly WaterRingCache[],
  endPad = 0.35,
  extraWidth = 0.35,
): boolean {
  for (let wi = 0; wi < waterCache.length; wi += 1) {
    const wc = waterCache[wi];
    if (pointInRing(px, py, wc)) return true;
    const bridges = wc.feature.bridges;
    if (!bridges || bridges.length === 0) continue;
    for (let bi = 0; bi < bridges.length; bi += 1) {
      const br = bridges[bi];
      const { halfLen, halfW } = resolveBridgeHalfExtents(br, endPad, extraWidth);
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

function isHardExcludedAlleeStreet(st: StreetSegment): boolean {
  if (!st.points || st.points.length <= 1) return true;
  if (st.elevated === true) return true;
  if (st.kind === 'rail') return true;
  if (st.style === 'monumental_bridge' || st.style === 'viaduct') return true;
  if (st.id.startsWith('st-bridge-') || st.id.startsWith('st-ext-')) return true;
  return false;
}

/**
 * Checks whether a street crosses any water body, intersects any outward-padded bridge deck
 * OBB (Liang–Barsky), or places either bilateral tree row (`±alleeOffset` / `±alleeOffsetR`)
 * inside water or on a bridge deck using endpoint-inclusive `<= 1.0u` per-segment sampling.
 * Only skips degenerate polylines (`pts.length <= 1`).
 */
function isStreetUnsafeForAllee(
  st: StreetSegment,
  waterCache: readonly WaterRingCache[],
  alleeOffsets: readonly number[],
): boolean {
  const pts = st.points;
  if (!pts || pts.length <= 1) return true;
  if (waterCache.length === 0) return false;

  const endPad = 0.35;
  const extraWidth = 0.35;

  // 1. Exact segment-vs-water-edge and segment-vs-bridge-OBB tests (catches 2-pt cross-river spans).
  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1];
    const b = pts[i];
    const sMinX = Math.min(a[0], b[0]);
    const sMaxX = Math.max(a[0], b[0]);
    const sMinY = Math.min(a[1], b[1]);
    const sMaxY = Math.max(a[1], b[1]);
    for (let wi = 0; wi < waterCache.length; wi += 1) {
      const wc = waterCache[wi];
      if (sMaxX >= wc.minX && sMinX <= wc.maxX && sMaxY >= wc.minY && sMinY <= wc.maxY) {
        if (segmentPolygonCrossingParams(a[0], a[1], b[0], b[1], wc.open).length > 0) {
          return true;
        }
      }
    }
    if (segIntersectsBridgeDeck(a[0], a[1], b[0], b[1], waterCache, endPad, extraWidth)) {
      return true;
    }
  }

  // 2. Endpoint-inclusive <= 1.0u per-segment sampling with each segment's own normal.
  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1];
    const b = pts[i];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const segLen = Math.hypot(dx, dy);
    if (segLen <= 1e-9) {
      if (pointInAnyWaterOrBridge(a[0], a[1], waterCache, endPad, extraWidth)) {
        return true;
      }
      continue;
    }
    const nx = -dy / segLen;
    const ny = dx / segLen;
    const steps = Math.max(2, Math.ceil(segLen / 1.0));
    for (let s = 0; s <= steps; s += 1) {
      const t = s / steps;
      const sx = a[0] + dx * t;
      const sy = a[1] + dy * t;
      if (pointInAnyWaterOrBridge(sx, sy, waterCache, endPad, extraWidth)) {
        return true;
      }
      for (let oi = 0; oi < alleeOffsets.length; oi += 1) {
        const off = alleeOffsets[oi];
        if (off <= 0) continue;
        if (
          pointInAnyWaterOrBridge(sx + nx * off, sy + ny * off, waterCache, endPad, extraWidth) ||
          pointInAnyWaterOrBridge(sx - nx * off, sy - ny * off, waterCache, endPad, extraWidth)
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * Pure deterministic Central Park rectangular lung calculator shared with `modernBlocks.ts`.
 * Returns `null` for `riverbend_cbd` and `cellular_squares`, and a crisp axis-aligned
 * `BBox` (`[pMinX, pMinY, pMaxX, pMaxY]`) for `manhattan_cliff` / default.
 *
 * Strictly ignores `wf-mod-reservoir`, streets, blocks, and trees, and never consumes
 * `ctx.rng`, guaranteeing zero drift between macro, block, building, and re-entry passes.
 */
export function computeModernCentralParkBox(ctx: MorphologyHookContext): BBox | null {
  if (ctx.subtype === 'riverbend_cbd' || ctx.subtype === 'cellular_squares') {
    return null;
  }

  const unitScale = resolveUnitScale(ctx.metersPerUnit);
  const [bMinX, bMinY, bMaxX, bMaxY] = ctx.bounds;
  const boundsPad = Math.max(8, 12 * unitScale);
  const usableMinX = bMinX + boundsPad;
  const usableMaxX = bMaxX - boundsPad;
  const usableMinY = bMinY + boundsPad;
  const usableMaxY = bMaxY - boundsPad;
  const usableW = Math.max(24, usableMaxX - usableMinX);
  const usableH = Math.max(24, usableMaxY - usableMinY);

  const existingWater = buildWaterCache(ctx.waterFeatures, MODERN_RESERVOIR_ID);
  const landmarkRings = collectLandmarkExclusionRings(ctx.landmarks);
  const waterGap = Math.max(3.5, 5.0 * unitScale);
  const landmarkGap = Math.max(2.5, 4.0 * unitScale);

  const baseW = Math.min(usableW, Math.max(40, ctx.rx * 0.62));
  const baseH = Math.min(usableH, Math.max(36, ctx.ry * 0.42));

  // Deterministic offset candidates radiating out from the urban core.
  const offsets: ReadonlyArray<readonly [number, number]> = [
    [0, 0],
    [0, -0.14],
    [0, 0.14],
    [-0.18, 0],
    [0.18, 0],
    [-0.22, -0.14],
    [0.22, -0.14],
    [-0.22, 0.14],
    [0.22, 0.14],
    [0, -0.28],
    [0, 0.28],
    [-0.36, 0],
    [0.36, 0],
    [-0.36, -0.18],
    [0.36, -0.18],
    [-0.36, 0.18],
    [0.36, 0.18],
    [-0.46, -0.06],
    [0.46, -0.06],
    [-0.46, 0.12],
    [0.46, 0.12],
    [0, -0.4],
    [0, 0.4],
    [-0.5, -0.26],
    [0.5, -0.26],
    [-0.5, 0.26],
    [0.5, 0.26],
  ];

  const scales = [1.0, 0.9, 0.8, 0.7, 0.6];
  let bestBox: BBox | null = null;
  let bestScore = -Infinity;

  for (let si = 0; si < scales.length; si += 1) {
    const scale = scales[si];
    const pw = baseW * scale;
    const ph = baseH * scale;
    const hw = pw * 0.5;
    const hh = ph * 0.5;

    for (let oi = 0; oi < offsets.length; oi += 1) {
      const [ox, oy] = offsets[oi];
      const cx = clamp(ctx.cx + ox * ctx.rx, usableMinX + hw, usableMaxX - hw);
      const cy = clamp(ctx.cy + oy * ctx.ry, usableMinY + hh, usableMaxY - hh);
      const box: BBox = [r2(cx - hw), r2(cy - hh), r2(cx + hw), r2(cy + hh)];
      const rect = buildRectRing(box);

      let hitsWater = false;
      for (let wi = 0; wi < existingWater.length; wi += 1) {
        if (ringsOverlapOrCloserThan(rect, existingWater[wi], waterGap)) {
          hitsWater = true;
          break;
        }
      }

      const lmHits = countLandmarkOverlaps(rect, landmarkRings, ctx.landmarks, landmarkGap);
      const distPenalty = Math.hypot((cx - ctx.cx) / Math.max(1, ctx.rx), (cy - ctx.cy) / Math.max(1, ctx.ry)) * 18;
      const score =
        (hitsWater ? -1000 : 200) +
        (lmHits === 0 ? 120 : -lmHits * 150) +
        scale * 80 -
        distPenalty;

      if (score > bestScore) {
        bestScore = score;
        bestBox = box;
      }

      if (!hitsWater && lmHits === 0 && scale === 1.0 && oi === 0) {
        return box;
      }
    }

    if (bestBox && bestScore >= 320 + scale * 80 - 20) {
      return bestBox;
    }
  }

  if (bestBox) return bestBox;

  const fallbackHw = baseW * 0.5;
  const fallbackHh = baseH * 0.5;
  const fcx = clamp(ctx.cx, usableMinX + fallbackHw, usableMaxX - fallbackHw);
  const fcy = clamp(ctx.cy, usableMinY + fallbackHh, usableMaxY - fallbackHh);
  return [
    r2(fcx - fallbackHw),
    r2(fcy - fallbackHh),
    r2(fcx + fallbackHw),
    r2(fcy + fallbackHh),
  ];
}

function trimRunEnd(run: Vec2[], amount: number, fromStart: boolean): Vec2[] {
  if (amount <= 0 || run.length < 2) return run;
  const pts = fromStart ? run.slice() : run.slice().reverse();
  let remaining = amount;
  while (pts.length >= 2 && remaining > 0) {
    const segLen = dist(pts[0], pts[1]);
    if (segLen <= remaining + 1e-6) {
      remaining -= segLen;
      pts.shift();
    } else {
      const t = remaining / segLen;
      pts[0] = roundPt([
        pts[0][0] + (pts[1][0] - pts[0][0]) * t,
        pts[0][1] + (pts[1][1] - pts[0][1]) * t,
      ]);
      remaining = 0;
    }
  }
  if (pts.length < 2) return [];
  return fromStart ? pts : pts.reverse();
}

function clipPolylineOutsideRect(
  pts: readonly Vec2[],
  box: BBox,
  pad: number,
  minKeepLen: number,
): Vec2[][] | null {
  if (pts.length < 2) return null;
  const expanded: BBox = [box[0] - pad, box[1] - pad, box[2] + pad, box[3] + pad];
  const rectRing = buildRectRing(expanded);

  let sMinX = Infinity;
  let sMinY = Infinity;
  let sMaxX = -Infinity;
  let sMaxY = -Infinity;
  for (let i = 0; i < pts.length; i += 1) {
    const p = pts[i];
    if (p[0] < sMinX) sMinX = p[0];
    if (p[0] > sMaxX) sMaxX = p[0];
    if (p[1] < sMinY) sMinY = p[1];
    if (p[1] > sMaxY) sMaxY = p[1];
  }
  if (
    sMaxX < expanded[0] ||
    sMinX > expanded[2] ||
    sMaxY < expanded[1] ||
    sMinY > expanded[3]
  ) {
    return null;
  }

  let enteredRect = false;
  const runs: Array<{ pts: Vec2[]; cutStart: boolean; cutEnd: boolean }> = [];
  let cur: Vec2[] = [];
  let curCutStart = false;

  const pushPt = (p: Vec2): void => {
    const rp = roundPt(p);
    const prev = cur[cur.length - 1];
    if (!prev || dist(prev, rp) > 0.05) {
      cur.push(rp);
    }
  };

  const flush = (cutEnd: boolean): void => {
    if (cur.length >= 2) {
      runs.push({ pts: cur, cutStart: curCutStart, cutEnd });
    }
    cur = [];
    curCutStart = false;
  };

  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1];
    const b = pts[i];
    const ts = segmentPolygonCrossingParams(a[0], a[1], b[0], b[1], rectRing.open);
    const knots = [0, ...ts, 1];
    for (let k = 1; k < knots.length; k += 1) {
      const t0 = knots[k - 1];
      const t1 = knots[k];
      const tm = (t0 + t1) * 0.5;
      const mx = a[0] + (b[0] - a[0]) * tm;
      const my = a[1] + (b[1] - a[1]) * tm;
      const inside = pointInRect(mx, my, expanded, -1e-4);
      if (inside) {
        enteredRect = true;
        if (cur.length > 0) flush(true);
      } else {
        if (cur.length === 0 && (i > 1 || k > 1) && enteredRect) {
          curCutStart = true;
        }
        pushPt([a[0] + (b[0] - a[0]) * t0, a[1] + (b[1] - a[1]) * t0]);
        pushPt([a[0] + (b[0] - a[0]) * t1, a[1] + (b[1] - a[1]) * t1]);
      }
    }
  }
  flush(false);

  if (!enteredRect) return null;

  const trimmed: Vec2[][] = [];
  for (let i = 0; i < runs.length; i += 1) {
    const r = runs[i];
    let rp = r.pts;
    if (r.cutStart) rp = trimRunEnd(rp, 0.25, true);
    if (r.cutEnd) rp = trimRunEnd(rp, 0.25, false);
    if (rp.length >= 2 && polylineLength(rp) >= minKeepLen) {
      trimmed.push(rp);
    }
  }
  return trimmed;
}

function truncateStreetsCrossingPark(
  streets: StreetSegment[],
  parkBox: BBox,
  unitScale: number,
): void {
  const minKeepLen = Math.max(2.0, 3.2 * unitScale);
  const additions: StreetSegment[] = [];

  for (let i = streets.length - 1; i >= 0; i -= 1) {
    const st = streets[i];
    if (!st.points || st.points.length <= 1) continue;
    if (st.elevated === true) continue;
    if (st.kind === 'rail') continue;
    if (st.style === 'monumental_bridge' || st.style === 'viaduct') continue;
    if (
      st.id.startsWith('st-bridge-') ||
      st.id.startsWith(MODERN_PARK_EDGE_PREFIX)
    ) {
      continue;
    }

    // Width-independent pad so later arterial widening never causes re-entry clipping drift.
    const parkPad = Math.max(1.6, 1.2 * unitScale);
    const clipped = clipPolylineOutsideRect(st.points, parkBox, parkPad, minKeepLen);
    if (clipped === null) continue;

    if (clipped.length === 0) {
      streets.splice(i, 1);
      continue;
    }

    let bestIdx = 0;
    let bestLen = polylineLength(clipped[0]);
    for (let k = 1; k < clipped.length; k += 1) {
      const len = polylineLength(clipped[k]);
      if (len > bestLen) {
        bestLen = len;
        bestIdx = k;
      }
    }
    st.points = clipped[bestIdx];
    for (let k = 0; k < clipped.length; k += 1) {
      if (k === bestIdx) continue;
      additions.push({
        ...st,
        id: `${st.id}-mod-c${k}`,
        points: clipped[k],
      });
    }
  }

  for (let i = 0; i < additions.length; i += 1) {
    streets.push(additions[i]);
  }
}

function buildReservoirPolygon(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  phase2: number,
  phase3: number,
  amp2: number,
  amp3: number,
): Vec2[] {
  const open: Vec2[] = [];
  for (let i = 0; i < RESERVOIR_VERTICES; i += 1) {
    const theta = (i / RESERVOIR_VERTICES) * TWO_PI;
    const mod = 1 + amp2 * Math.cos(2 * theta + phase2) + amp3 * Math.cos(3 * theta + phase3);
    // Subtle Jacqueline Kennedy Onassis bend along the major axis.
    const bend = Math.sin(theta) * rx * 0.06;
    const x = cx + Math.cos(theta) * rx * mod + bend;
    const y = cy + Math.sin(theta) * ry * mod;
    open.push(roundPt([x, y]));
  }
  return open;
}

function buildReservoirCenterline(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  landscape: boolean,
): Vec2[] {
  const pts: Vec2[] = [];
  const count = 7;
  for (let i = 0; i < count; i += 1) {
    const t = (i / (count - 1)) * 2 - 1;
    if (landscape) {
      pts.push(roundPt([cx + t * rx * 0.72, cy + Math.sin(t * Math.PI * 0.8) * ry * 0.14]));
    } else {
      pts.push(roundPt([cx + Math.sin(t * Math.PI * 0.8) * rx * 0.14, cy + t * ry * 0.72]));
    }
  }
  return pts;
}

function carveCentralParkReservoir(
  ctx: MorphologyHookContext,
  rng: MorphologyHookContext['rng'],
  parkBox: BBox,
  unitScale: number,
  existingWater: readonly WaterRingCache[],
  landmarkRings: readonly RingBBox[],
): StreetWaterFeature | null {
  const pw = parkBox[2] - parkBox[0];
  const ph = parkBox[3] - parkBox[1];
  const parkArea = pw * ph;
  if (parkArea < 400 || pw < 24 || ph < 20) return null;

  const targetFrac = clamp(0.2 + rng.next() * 0.04, 0.18, 0.255);
  const targetArea = parkArea * targetFrac;
  const parkMargin = Math.max(5.5, Math.min(pw, ph) * 0.11);
  const innerBox: BBox = [
    parkBox[0] + parkMargin,
    parkBox[1] + parkMargin,
    parkBox[2] - parkMargin,
    parkBox[3] - parkMargin,
  ];
  const innerW = innerBox[2] - innerBox[0];
  const innerH = innerBox[3] - innerBox[1];
  if (innerW < 10 || innerH < 10) return null;

  const phase2 = rng.next() * TWO_PI;
  const phase3 = rng.next() * TWO_PI;
  const amp2 = 0.08 + rng.next() * 0.05;
  const amp3 = 0.03 + rng.next() * 0.04;
  const landscape = pw >= ph * 0.9;
  const aspect = landscape ? 1.48 : 1 / 1.48;

  const waterGap = Math.max(2.0, 2.8 * unitScale);
  const landmarkGap = Math.max(1.8, 2.6 * unitScale);

  const pcx = (parkBox[0] + parkBox[2]) * 0.5;
  const pcy = (parkBox[1] + parkBox[3]) * 0.5;

  // Prefer upper-center placement inside Central Park, with safe fallbacks.
  const centerOffsets: ReadonlyArray<readonly [number, number]> = [
    [0, -0.08],
    [0, 0],
    [0, 0.1],
    [-0.14, -0.06],
    [0.14, -0.06],
    [-0.14, 0.08],
    [0.14, 0.08],
  ];
  const scales = [1.0, 0.92, 0.82, 0.72, 0.6];

  for (let si = 0; si < scales.length; si += 1) {
    const areaScale = scales[si];
    const desiredArea = targetArea * areaScale;
    let rx = Math.sqrt((desiredArea / Math.PI) * aspect);
    let ry = Math.sqrt(desiredArea / Math.PI / aspect);
    const maxRx = innerW * 0.44;
    const maxRy = innerH * 0.44;
    if (rx > maxRx) {
      const k = maxRx / rx;
      rx *= k;
      ry *= k;
    }
    if (ry > maxRy) {
      const k = maxRy / ry;
      rx *= k;
      ry *= k;
    }
    if (rx < 4 || ry < 4) continue;

    for (let oi = 0; oi < centerOffsets.length; oi += 1) {
      const [ox, oy] = centerOffsets[oi];
      const cx = clamp(pcx + ox * innerW, innerBox[0] + rx * 1.08, innerBox[2] - rx * 1.08);
      const cy = clamp(pcy + oy * innerH, innerBox[1] + ry * 1.08, innerBox[3] - ry * 1.08);

      const probe = buildReservoirPolygon(cx, cy, rx, ry, phase2, phase3, amp2, amp3);
      const probeArea = Math.abs(signedArea(probe));
      const fix = probeArea > 1 ? clamp(Math.sqrt(desiredArea / probeArea), 0.75, 1.25) : 1.0;
      const finalRx = Math.min(rx * fix, maxRx * 1.02);
      const finalRy = Math.min(ry * fix, maxRy * 1.02);

      const openPoly = buildReservoirPolygon(cx, cy, finalRx, finalRy, phase2, phase3, amp2, amp3);
      if (!isSimplePolygon(openPoly)) continue;

      const ring = buildRingBBox(openPoly);
      if (
        ring.minX < innerBox[0] - 0.5 ||
        ring.maxX > innerBox[2] + 0.5 ||
        ring.minY < innerBox[1] - 0.5 ||
        ring.maxY > innerBox[3] + 0.5
      ) {
        continue;
      }

      let hitsWater = false;
      for (let wi = 0; wi < existingWater.length; wi += 1) {
        if (ringsOverlapOrCloserThan(ring, existingWater[wi], waterGap)) {
          hitsWater = true;
          break;
        }
      }
      if (hitsWater) continue;

      if (ringOverlapsAnyLandmark(ring, landmarkRings, ctx.landmarks, landmarkGap)) {
        continue;
      }

      const closedPoly: Vec2[] = [...openPoly, openPoly[0]];
      const centerline = buildReservoirCenterline(cx, cy, finalRx, finalRy, landscape);
      return {
        id: MODERN_RESERVOIR_ID,
        kind: 'pond',
        polygon: closedPoly,
        centerline,
      };
    }
  }

  return null;
}

function measureReferenceL3(streets: readonly StreetSegment[], unitScale: number): number {
  const l3Widths: number[] = [];
  for (let i = 0; i < streets.length; i += 1) {
    const s = streets[i];
    if (s.kind === 'alley' || s.kind === 'passage') {
      l3Widths.push(s.width);
    }
  }
  if (l3Widths.length === 0) {
    for (let i = 0; i < streets.length; i += 1) {
      const s = streets[i];
      if (s.kind === 'street') l3Widths.push(s.width);
    }
  }
  return l3Widths.length > 0
    ? Math.max(0.7, median(l3Widths))
    : clamp(1.5 * unitScale, 0.85, 2.2);
}

function ensureParkPerimeterAvenues(
  ctx: MorphologyHookContext,
  parkBox: BBox,
  targetAveWidth: number,
  unitScale: number,
  rScale: number,
  waterCache: readonly WaterRingCache[],
): void {
  const alreadyPresent = ctx.streets.some((s) => s.id.startsWith(MODERN_PARK_EDGE_PREFIX));
  if (alreadyPresent) return;

  const [bMinX, bMinY, bMaxX, bMaxY] = ctx.bounds;
  const alleeOffset = resolveAlleeOffset(targetAveWidth, unitScale);
  const alleeOffsetR = resolveAlleeOffset(targetAveWidth, rScale);
  const alleeOffsets =
    Math.abs(alleeOffset - alleeOffsetR) > 0.05 ? [alleeOffset, alleeOffsetR] : [alleeOffset];
  const edgeOffset = Math.max(targetAveWidth * 0.5 + 1.0 * unitScale, alleeOffset * 0.68);
  const x0 = clamp(parkBox[0] - edgeOffset, bMinX + 4, bMaxX - 4);
  const x1 = clamp(parkBox[2] + edgeOffset, bMinX + 4, bMaxX - 4);
  const y0 = clamp(parkBox[1] - edgeOffset, bMinY + 4, bMaxY - 4);
  const y1 = clamp(parkBox[3] + edgeOffset, bMinY + 4, bMaxY - 4);
  if (x1 - x0 < 20 || y1 - y0 < 20) return;

  const minLen = Math.max(12, 18 * unitScale);
  const edges: ReadonlyArray<{ id: string; name: string; pts: Vec2[] }> = [
    { id: `${MODERN_PARK_EDGE_PREFIX}n`, name: 'Central Park North', pts: [roundPt([x0, y0]), roundPt([x1, y0])] },
    { id: `${MODERN_PARK_EDGE_PREFIX}s`, name: 'Central Park South', pts: [roundPt([x0, y1]), roundPt([x1, y1])] },
    { id: `${MODERN_PARK_EDGE_PREFIX}w`, name: 'Central Park West', pts: [roundPt([x0, y0]), roundPt([x0, y1])] },
    { id: `${MODERN_PARK_EDGE_PREFIX}e`, name: 'Fifth Avenue', pts: [roundPt([x1, y0]), roundPt([x1, y1])] },
  ];

  for (let i = 0; i < edges.length; i += 1) {
    const e = edges[i];
    if (polylineLength(e.pts) < minLen) continue;
    const candidate: StreetSegment = {
      id: e.id,
      kind: 'arterial',
      points: e.pts,
      width: targetAveWidth,
      name: e.name,
      style: 'grand_avenue',
      treeAllee: true,
    };
    if (isStreetUnsafeForAllee(candidate, waterCache, alleeOffsets)) {
      continue;
    }
    widenedModernStreetObjects.add(candidate);
    ctx.streets.push(candidate);
  }
}

function tagModernTreeAllees(
  ctx: MorphologyHookContext,
  unitScale: number,
  rScale: number,
  waterCache: readonly WaterRingCache[],
  parkBox: BBox | null,
): number {
  const refL3 = measureReferenceL3(ctx.streets, unitScale);
  const offsetsFor = (w: number): number[] => {
    const o1 = resolveAlleeOffset(w, unitScale);
    const o2 = resolveAlleeOffset(w, rScale);
    return Math.abs(o1 - o2) > 0.05 ? [o1, o2] : [o1];
  };

  // Guarantee L1:L3 >= 4.0:1 (target 4.25x–4.6x with safe upper cap).
  const targetWidth = r2(
    clamp(
      Math.max(refL3 * 4.25, 4.4 * unitScale),
      3.6 * unitScale,
      Math.max(13.5, refL3 * 4.65),
    ),
  );
  const maxModernWidth = Math.max(13.5, refL3 * 4.8);

  // 1. Scrub `treeAllee` from every excluded or water/bridge-unsafe segment (even on re-entry).
  let existingSafeCount = 0;
  for (let i = 0; i < ctx.streets.length; i += 1) {
    const st = ctx.streets[i];
    if (st.treeAllee !== true) continue;
    if (isHardExcludedAlleeStreet(st) || isStreetUnsafeForAllee(st, waterCache, offsetsFor(st.width))) {
      delete st.treeAllee;
    } else {
      existingSafeCount += 1;
    }
  }

  const maxTarget = parkBox ? 10 : 8;
  const desiredCount = Math.max(6, Math.min(maxTarget, 8));
  if (existingSafeCount >= desiredCount) {
    return existingSafeCount;
  }

  // 2. Score core arterial/street candidates deterministically first (width-independent),
  //    then lazily run expensive 1.0u dry-bank checks in sorted order until quotas are met.
  const parkCx = parkBox ? (parkBox[0] + parkBox[2]) * 0.5 : ctx.cx;
  const parkCy = parkBox ? (parkBox[1] + parkBox[3]) * 0.5 : ctx.cy;

  const primaryCandidates: Array<{ st: StreetSegment; score: number }> = [];
  const fallbackCandidates: Array<{ st: StreetSegment; score: number }> = [];

  for (let i = 0; i < ctx.streets.length; i += 1) {
    const st = ctx.streets[i];
    if (isHardExcludedAlleeStreet(st)) continue;
    if (st.id.startsWith(MODERN_PARK_EDGE_PREFIX)) continue;

    const len = polylineLength(st.points);
    const mid = st.points[st.points.length >> 1];
    const dCore = Math.hypot(mid[0] - parkCx, mid[1] - parkCy);
    const centrality =
      clamp(1 - dCore / Math.max(1, Math.hypot(ctx.rx, ctx.ry)), 0, 1) * 48;
    const landmarkBonus = st.isLandmarkStreet ? 24 : st.name ? 10 : 0;

    // Bonus for avenues flanking the park rectangle or riverbend / savannah main axes.
    let subtypeBonus = 0;
    if (parkBox) {
      const nearX =
        Math.abs(mid[0] - parkBox[0]) < 22 || Math.abs(mid[0] - parkBox[2]) < 22;
      const nearY =
        Math.abs(mid[1] - parkBox[1]) < 22 || Math.abs(mid[1] - parkBox[3]) < 22;
      if (nearX || nearY) subtypeBonus = 32;
    } else if (ctx.subtype === 'riverbend_cbd' && isQuayStreet(st)) {
      subtypeBonus = 28;
    } else if (ctx.subtype === 'cellular_squares') {
      const p0 = st.points[0];
      const p1 = st.points[st.points.length - 1];
      const dx = Math.abs(p1[0] - p0[0]);
      const dy = Math.abs(p1[1] - p0[1]);
      if (dx > dy * 2 || dy > dx * 2) subtypeBonus = 20;
    }

    const entry = { st, score: len + centrality + landmarkBonus + subtypeBonus };
    if (st.kind === 'arterial') {
      primaryCandidates.push(entry);
    } else if (st.kind === 'street') {
      fallbackCandidates.push(entry);
    }
  }

  primaryCandidates.sort((a, b) => b.score - a.score || a.st.id.localeCompare(b.st.id));
  fallbackCandidates.sort((a, b) => b.score - a.score || a.st.id.localeCompare(b.st.id));

  // Count how many park perimeter avenues are already tagged `treeAllee: true`.
  const edgeAlleeCount = ctx.streets.filter(
    (s) => s.id.startsWith(MODERN_PARK_EDGE_PREFIX) && s.treeAllee === true,
  ).length;
  const slotsLeft = Math.max(0, desiredCount - edgeAlleeCount);

  const selected: StreetSegment[] = [];
  const trySelect = (st: StreetSegment): void => {
    const wasAllee = st.treeAllee === true;
    const alreadyWidened = widenedModernStreetObjects.has(st) || wasAllee;
    const projectedWidth = alreadyWidened
      ? st.width
      : r2(clamp(Math.max(st.width * 1.12, targetWidth), st.width, maxModernWidth));
    if (isStreetUnsafeForAllee(st, waterCache, offsetsFor(projectedWidth))) {
      return;
    }
    selected.push(st);
  };

  for (let i = 0; i < primaryCandidates.length && selected.length < slotsLeft; i += 1) {
    trySelect(primaryCandidates[i].st);
  }
  if (selected.length + edgeAlleeCount < 6) {
    for (
      let i = 0;
      i < fallbackCandidates.length && selected.length + edgeAlleeCount < 6;
      i += 1
    ) {
      trySelect(fallbackCandidates[i].st);
    }
  }

  for (let i = 0; i < selected.length; i += 1) {
    const st = selected[i];
    const wasAllee = st.treeAllee === true;
    const alreadyWidened = widenedModernStreetObjects.has(st) || wasAllee;
    st.treeAllee = true;
    if (!st.style || st.style === 'normal') {
      st.style = 'grand_avenue';
    }
    if (!alreadyWidened) {
      st.width = r2(
        clamp(Math.max(st.width * 1.12, targetWidth), st.width, maxModernWidth),
      );
      widenedModernStreetObjects.add(st);
    }
  }

  return Math.max(existingSafeCount, edgeAlleeCount + selected.length);
}

function pointNearAnyStreet(
  px: number,
  py: number,
  streets: readonly StreetSegment[],
  clearance: number,
): boolean {
  for (let i = 0; i < streets.length; i += 1) {
    const st = streets[i];
    const pts = st.points;
    if (!pts || pts.length < 2) continue;
    const lim = st.width * 0.5 + clearance;
    const limSq = lim * lim;
    for (let k = 1; k < pts.length; k += 1) {
      const a = pts[k - 1];
      const b = pts[k];
      if (
        px < Math.min(a[0], b[0]) - lim ||
        px > Math.max(a[0], b[0]) + lim ||
        py < Math.min(a[1], b[1]) - lim ||
        py > Math.max(a[1], b[1]) + lim
      ) {
        continue;
      }
      if (pointToSegDistSq(px, py, a[0], a[1], b[0], b[1]) < limSq) {
        return true;
      }
    }
  }
  return false;
}

function pointNearAnyLandmark(
  px: number,
  py: number,
  landmarkRings: readonly RingBBox[],
  landmarks: readonly RenderedCityLandmark[],
  clearance: number,
): boolean {
  for (let i = 0; i < landmarkRings.length; i += 1) {
    const ring = landmarkRings[i];
    if (
      px < ring.minX - clearance ||
      px > ring.maxX + clearance ||
      py < ring.minY - clearance ||
      py > ring.maxY + clearance
    ) {
      continue;
    }
    if (pointInRing(px, py, ring) || minDistToRingEdges(px, py, ring.open) < clearance) {
      return true;
    }
  }
  for (let i = 0; i < landmarks.length; i += 1) {
    if (Math.hypot(px - landmarks[i].position[0], py - landmarks[i].position[1]) < clearance) {
      return true;
    }
  }
  return false;
}

function populateParkCanopyTrees(
  ctx: MorphologyHookContext,
  rng: MorphologyHookContext['rng'],
  parkBox: BBox,
  unitScale: number,
  waterCache: readonly WaterRingCache[],
  landmarkRings: readonly RingBBox[],
): void {
  const existingCount = ctx.trees.filter(
    (t) => typeof t.clusterId === 'string' && t.clusterId.startsWith(MODERN_PARK_CANOPY_PREFIX),
  ).length;
  if (existingCount > 0) return;

  const pw = parkBox[2] - parkBox[0];
  const ph = parkBox[3] - parkBox[1];
  const pad = Math.max(4, 5 * unitScale);
  const minX = parkBox[0] + pad;
  const maxX = parkBox[2] - pad;
  const minY = parkBox[1] + pad;
  const maxY = parkBox[3] - pad;
  if (maxX <= minX + 4 || maxY <= minY + 4) return;

  // Three organic Central Park deciduous grove anchors (North Woods, Ramble, South lawn).
  const groveCenters: ReadonlyArray<{ x: number; y: number; spreadX: number; spreadY: number }> = [
    { x: parkBox[0] + pw * 0.25, y: parkBox[1] + ph * 0.25, spreadX: pw * 0.22, spreadY: ph * 0.2 },
    { x: parkBox[0] + pw * 0.76, y: parkBox[1] + ph * 0.42, spreadX: pw * 0.2, spreadY: ph * 0.28 },
    { x: parkBox[0] + pw * 0.34, y: parkBox[1] + ph * 0.78, spreadX: pw * 0.28, spreadY: ph * 0.18 },
  ];

  const waterClearBase = Math.max(1.6, 2.2 * unitScale);
  const placed: StreetTreeDot[] = [];
  const maxAttempts = 260;

  for (let attempt = 0; attempt < maxAttempts && placed.length < MAX_PARK_CANOPY_TREES; attempt += 1) {
    const clusterIdx = attempt % groveCenters.length;
    const g = groveCenters[clusterIdx];
    const angle = rng.next() * TWO_PI;
    const radFrac = Math.sqrt(rng.next());
    const x = r2(clamp(g.x + Math.cos(angle) * g.spreadX * radFrac, minX, maxX));
    const y = r2(clamp(g.y + Math.sin(angle) * g.spreadY * radFrac, minY, maxY));
    const radius = r2(clamp((2.2 + rng.next() * 1.8) * Math.max(0.55, unitScale), 1.6, 4.4));

    if (pointInAnyWaterOrBridge(x, y, waterCache, radius + waterClearBase, radius + waterClearBase)) {
      continue;
    }
    let tooCloseToWater = false;
    for (let wi = 0; wi < waterCache.length; wi += 1) {
      if (minDistToRingEdges(x, y, waterCache[wi].open) < radius + waterClearBase) {
        tooCloseToWater = true;
        break;
      }
    }
    if (tooCloseToWater) continue;

    if (pointNearAnyStreet(x, y, ctx.streets, radius + 0.9)) continue;
    if (pointNearAnyLandmark(x, y, landmarkRings, ctx.landmarks, radius + 1.5)) continue;

    let overlapsTree = false;
    for (let ti = 0; ti < ctx.trees.length; ti += 1) {
      const other = ctx.trees[ti];
      const need = radius + other.radius + 0.85;
      if (Math.hypot(x - other.position[0], y - other.position[1]) < need) {
        overlapsTree = true;
        break;
      }
    }
    if (overlapsTree) continue;

    const dot: StreetTreeDot = {
      position: [x, y],
      radius,
      kind: 'park',
      clusterId: `${MODERN_PARK_CANOPY_PREFIX}${clusterIdx}`,
    };
    ctx.trees.push(dot);
    placed.push(dot);
  }
}

/**
 * Applies macro modern-metropolis enrichments across `manhattan_cliff` / default,
 * `riverbend_cbd`, and `cellular_squares`:
 * - Knife-cut Central Park rectangle, organic reservoir (`wf-mod-reservoir`),
 *   perimeter Fifth Ave / Central Park West style avenues, and park canopy trees.
 * - Strict dry-bank `treeAllee: true` tagging and `L1:L3 >= 4.0:1` hierarchy with
 *   full bridge/water exclusion and same-array + deep-clone re-entry idempotency.
 */
export function applyModernMacro(ctx: MorphologyHookContext): void {
  const rng = ctx.rng.fork('modern-macro');
  const unitScale = resolveUnitScale(ctx.metersPerUnit);
  const rScale = resolveRScale(ctx.metersPerUnit);

  // Strip inherited medieval circular bypass rings (`st-ring-*`, `st-wall-*`, `st-art-in-open-ring*`)
  // so modern grids (Manhattan, Riverbend CBD, Savannah) never retain a circular medieval ring road.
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

  const parkBox = computeModernCentralParkBox(ctx);
  const landmarkRings = collectLandmarkExclusionRings(ctx.landmarks);

  if (parkBox) {
    // 1. Knife-cut truncate pre-existing ground roads intruding strictly inside `parkBox`.
    truncateStreetsCrossingPark(ctx.streets, parkBox, unitScale);

    // 2. Idempotently carve Central Park's organic curved reservoir (`wf-mod-reservoir`).
    const hasReservoir = ctx.waterFeatures.some((wf) => wf.id === MODERN_RESERVOIR_ID);
    if (!hasReservoir) {
      const preExistingWater = buildWaterCache(ctx.waterFeatures, MODERN_RESERVOIR_ID);
      const reservoir = carveCentralParkReservoir(
        ctx,
        rng,
        parkBox,
        unitScale,
        preExistingWater,
        landmarkRings,
      );
      if (reservoir) {
        ctx.waterFeatures.push(reservoir);
      }
    }

    // 3. Ensure crisp perimeter park boulevards (Fifth Ave / Central Park West style).
    const refL3 = measureReferenceL3(ctx.streets, unitScale);
    const targetAveWidth = r2(
      clamp(
        Math.max(refL3 * 4.25, 4.4 * unitScale),
        3.6 * unitScale,
        Math.max(13.5, refL3 * 4.65),
      ),
    );
    const waterCacheAfterReservoir = buildWaterCache(ctx.waterFeatures);
    ensureParkPerimeterAvenues(ctx, parkBox, targetAveWidth, unitScale, rScale, waterCacheAfterReservoir);

    // 4. Plant deciduous park canopy clusters inside `parkBox` (<= 42 trees).
    populateParkCanopyTrees(ctx, rng, parkBox, unitScale, waterCacheAfterReservoir, landmarkRings);
  }

  // 5. Enforce `treeAllee` dry-bank safety and `L1:L3 >= 4.0:1` across all 3 subtypes.
  const finalWaterCache = buildWaterCache(ctx.waterFeatures);
  tagModernTreeAllees(ctx, unitScale, rScale, finalWaterCache, parkBox);
}
