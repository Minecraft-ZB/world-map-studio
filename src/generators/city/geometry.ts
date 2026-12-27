/**
 * World Map Studio — Organic City Engine: Fast Pure Geometry, Polygon Caching, Spatial Hash & Collision Primitives
 * (`src/generators/city/geometry.ts`)
 *
 * Pure TypeScript — ZERO React, ZERO DOM, ZERO browser globals.
 */

import type { Vec2 } from '../../schema/types';
import { clamp, polygonArea, polygonCentroid } from '../../engine/geometry';
import { stripClosingDuplicate } from './shared';

/* -------------------------------------------------------------------------- */
/* 1. Fast Pure Geometry & Spatial Hash Primitives                            */
/* -------------------------------------------------------------------------- */
export interface PolyCache {
  open: Vec2[];
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  cx: number;
  cy: number;
  area: number;
  inSafeRadSq: number;
  outSafeRadSq: number;
  bandN: number;
  bandInvW: number;
  bandMinY: Float64Array | null;
  bandMaxY: Float64Array | null;
  xs: Float64Array | null;
  ys: Float64Array | null;
  bandEdges: number[][] | null;
}

const polyCacheByRing = new WeakMap<readonly Vec2[], PolyCache>();

export function makeFlatPolyCache(
  open: Vec2[],
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
  cx: number,
  cy: number,
  area: number,
): PolyCache {
  return {
    open,
    minX,
    minY,
    maxX,
    maxY,
    cx,
    cy,
    area,
    inSafeRadSq: -0.5,
    outSafeRadSq: -0.5,
    bandN: 0,
    bandInvW: -0.5,
    bandMinY: null,
    bandMaxY: null,
    xs: null,
    ys: null,
    bandEdges: null,
  };
}

export function buildPolyCache(ring: readonly Vec2[]): PolyCache {
  if (ring.length >= 16) {
    const cached = polyCacheByRing.get(ring);
    if (cached) return cached;
  }
  const open = stripClosingDuplicate(ring);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < open.length; i += 1) {
    const x = open[i][0];
    const y = open[i][1];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  const c = open.length >= 3 ? polygonCentroid(open) : [0, 0];
  const spanX = maxX - minX;
  if (open.length < 20 || spanX <= 1e-4) {
    const outCache = makeFlatPolyCache(open, minX, minY, maxX, maxY, c[0], c[1], open.length >= 3 ? polygonArea(open) : 0);
    if (ring.length >= 16) polyCacheByRing.set(ring, outCache);
    return outCache;
  }
  let inSafeRadSq = -0.5;
  let maxVertSq = 0;
  const cx0 = c[0];
  const cy0 = c[1];
  for (let i = 0; i < open.length; i += 1) {
    const dx = open[i][0] - cx0;
    const dy = open[i][1] - cy0;
    const d2 = dx * dx + dy * dy;
    if (d2 > maxVertSq) maxVertSq = d2;
  }
  const outSafeRadSq = maxVertSq > 0 ? maxVertSq + 1.0 : -0.5;
  if (pointInOpenPolyXY(cx0, cy0, open)) {
    const inR = minDistToOpenRing(cx0, cy0, open) - 0.5;
    if (inR > 0) inSafeRadSq = inR * inR;
  }
  const n = open.length;
  const xs = new Float64Array(n + 1);
  const ys = new Float64Array(n + 1);
  for (let i = 0; i < n; i += 1) {
    xs[i] = open[i][0];
    ys[i] = open[i][1];
  }
  xs[n] = xs[0];
  ys[n] = ys[0];
  const bandN = 32;
  const maxI = bandN - 1;
  const bandInvW = bandN / spanX;
  const bandMinY = new Float64Array(bandN);
  const bandMaxY = new Float64Array(bandN);
  bandMinY.fill(Infinity);
  bandMaxY.fill(-Infinity);
  const bandEdges: number[][] = [];
  for (let bi = 0; bi < bandN; bi += 1) bandEdges.push([]);
  for (let i = 0; i < n; i += 1) {
    const ax = xs[i];
    const ay = ys[i];
    const bx = xs[i + 1];
    const by = ys[i + 1];
    const ex0 = ax < bx ? ax : bx;
    const ex1 = ax > bx ? ax : bx;
    const ey0 = ay < by ? ay : by;
    const ey1 = ay > by ? ay : by;
    const f0 = (ex0 - minX) * bandInvW;
    const f1 = (ex1 - minX) * bandInvW;
    const b0 = f0 <= 0 ? 0 : f0 >= maxI ? maxI : f0 | 0;
    const b1 = f1 <= 0 ? 0 : f1 >= maxI ? maxI : f1 | 0;
    for (let bi = b0; bi <= b1; bi += 1) {
      if (ey0 < bandMinY[bi]) bandMinY[bi] = ey0;
      if (ey1 > bandMaxY[bi]) bandMaxY[bi] = ey1;
      bandEdges[bi].push(i);
    }
  }
  const outCache: PolyCache = {
    open,
    minX,
    minY,
    maxX,
    maxY,
    cx: cx0,
    cy: cy0,
    area: open.length >= 3 ? polygonArea(open) : 0,
    inSafeRadSq,
    outSafeRadSq,
    bandN,
    bandInvW,
    bandMinY,
    bandMaxY,
    xs,
    ys,
    bandEdges,
  };
  if (ring.length >= 16) polyCacheByRing.set(ring, outCache);
  return outCache;
}

export function bboxOutsidePolyBands(
  qMinX: number,
  qMinY: number,
  qMaxX: number,
  qMaxY: number,
  margin: number,
  poly: PolyCache,
): boolean {
  if (qMaxX + margin < poly.minX || qMinX - margin > poly.maxX || qMaxY + margin < poly.minY || qMinY - margin > poly.maxY) {
    return true;
  }
  const bMin = poly.bandMinY;
  const bMax = poly.bandMaxY;
  if (!bMin || !bMax || poly.bandN === 0) return false;
  const i0 = clamp(Math.floor((qMinX - margin - poly.minX) * poly.bandInvW), 0, poly.bandN - 1);
  const i1 = clamp(Math.floor((qMaxX + margin - poly.minX) * poly.bandInvW), 0, poly.bandN - 1);
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = i0; i <= i1; i += 1) {
    if (bMin[i] < lo) lo = bMin[i];
    if (bMax[i] > hi) hi = bMax[i];
  }
  return qMaxY + margin < lo || qMinY - margin > hi;
}

export function pointInOpenPolyXY(px: number, py: number, open: readonly Vec2[]): boolean {
  const n = open.length;
  if (n < 3) return false;
  let inside = false;
  let xj = open[n - 1][0];
  let yj = open[n - 1][1];
  for (let i = 0; i < n; i += 1) {
    const p = open[i];
    const xi = p[0];
    const yi = p[1];
    if ((yi > py) !== (yj > py)) {
      const dy = yj - yi;
      const lhs = (px - xi) * dy;
      const rhs = (xj - xi) * (py - yi);
      if (dy > 0 ? lhs < rhs : lhs > rhs) {
        inside = !inside;
      }
    }
    xj = xi;
    yj = yi;
  }
  return inside;
}

export function pointInPolyCache(px: number, py: number, poly: PolyCache): boolean {
  if (px < poly.minX || px > poly.maxX || py < poly.minY || py > poly.maxY) return false;
  if (poly.inSafeRadSq > 0 || poly.outSafeRadSq > 0) {
    const dx = px - poly.cx;
    const dy = py - poly.cy;
    const d2 = dx * dx + dy * dy;
    if (poly.inSafeRadSq > 0 && d2 < poly.inSafeRadSq) return true;
    if (poly.outSafeRadSq > 0 && d2 > poly.outSafeRadSq) return false;
  }
  const bMin = poly.bandMinY;
  const bMax = poly.bandMaxY;
  if (bMin && bMax && poly.bandN > 0) {
    const f = (px - poly.minX) * poly.bandInvW;
    const maxI = poly.bandN - 1;
    const bi = f <= 0 ? 0 : f >= maxI ? maxI : f | 0;
    if (py < bMin[bi] || py > bMax[bi]) return false;
    const bEdges = poly.bandEdges;
    if (bEdges) {
      const edges = bEdges[bi];
      const xs = poly.xs!;
      const ys = poly.ys!;
      let inside = false;
      for (let k = 0; k < edges.length; k += 1) {
        const ei = edges[k];
        const xi = xs[ei];
        const xj = xs[ei + 1];
        if ((xi > px) !== (xj > px)) {
          const yi = ys[ei];
          const yj = ys[ei + 1];
          const dx = xj - xi;
          const lhs = (py - yi) * dx;
          const rhs = (yj - yi) * (px - xi);
          if (dx > 0 ? lhs < rhs : lhs > rhs) inside = !inside;
        }
      }
      return inside;
    }
  }
  return pointInOpenPolyXY(px, py, poly.open);
}

export function polyCacheWithinDist(px: number, py: number, poly: PolyCache, limit: number): boolean {
  const bEdges = poly.bandEdges;
  if (!bEdges || poly.bandN === 0) return openRingWithinDist(px, py, poly.open, limit);
  const maxI = poly.bandN - 1;
  const f0 = (px - limit - poly.minX) * poly.bandInvW;
  const f1 = (px + limit - poly.minX) * poly.bandInvW;
  const b0 = f0 <= 0 ? 0 : f0 >= maxI ? maxI : f0 | 0;
  const b1 = f1 <= 0 ? 0 : f1 >= maxI ? maxI : f1 | 0;
  const xs = poly.xs!;
  const ys = poly.ys!;
  const limSq = limit * limit;
  const xLo = px - limit;
  const xHi = px + limit;
  const yLo = py - limit;
  const yHi = py + limit;
  for (let bi = b0; bi <= b1; bi += 1) {
    const edges = bEdges[bi];
    for (let k = 0; k < edges.length; k += 1) {
      const ei = edges[k];
      const ax = xs[ei];
      const bx = xs[ei + 1];
      if ((ax < xLo && bx < xLo) || (ax > xHi && bx > xHi)) continue;
      const ay = ys[ei];
      const by = ys[ei + 1];
      if ((ay < yLo && by < yLo) || (ay > yHi && by > yHi)) continue;
      if (pointToSegDistSq(px, py, ax, ay, bx, by) < limSq) return true;
    }
  }
  return false;
}

export function polyCacheSegCloserThan(
  poly: PolyCache,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  limit: number,
): boolean {
  const bEdges = poly.bandEdges;
  if (!bEdges || poly.bandN === 0) return polySegCloserThan(poly.open, ax, ay, bx, by, limit);
  if (pointInPolyCache(ax, ay, poly) || pointInPolyCache(bx, by, poly)) return true;
  const maxI = poly.bandN - 1;
  const sx0 = (ax < bx ? ax : bx) - limit;
  const sx1 = (ax > bx ? ax : bx) + limit;
  const sy0 = (ay < by ? ay : by) - limit;
  const sy1 = (ay > by ? ay : by) + limit;
  const f0 = (sx0 - poly.minX) * poly.bandInvW;
  const f1 = (sx1 - poly.minX) * poly.bandInvW;
  const b0 = f0 <= 0 ? 0 : f0 >= maxI ? maxI : f0 | 0;
  const b1 = f1 <= 0 ? 0 : f1 >= maxI ? maxI : f1 | 0;
  const xs = poly.xs!;
  const ys = poly.ys!;
  const limSq = limit * limit;
  for (let bi = b0; bi <= b1; bi += 1) {
    const edges = bEdges[bi];
    for (let k = 0; k < edges.length; k += 1) {
      const ei = edges[k];
      const px = xs[ei];
      const qx = xs[ei + 1];
      if ((px < sx0 && qx < sx0) || (px > sx1 && qx > sx1)) continue;
      const py = ys[ei];
      const qy = ys[ei + 1];
      if ((py < sy0 && qy < sy0) || (py > sy1 && qy > sy1)) continue;
      if (segSegDistSqXY(px, py, qx, qy, ax, ay, bx, by) < limSq) return true;
    }
  }
  return false;
}

export function pointToSegDistSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-12) {
    const ex = px - ax;
    const ey = py - ay;
    return ex * ex + ey * ey;
  }
  let t = ((px - ax) * dx + (py - ay) * dy) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const ex = px - (ax + dx * t);
  const ey = py - (ay + dy * t);
  return ex * ex + ey * ey;
}

export function minDistToOpenRing(px: number, py: number, open: readonly Vec2[]): number {
  const n = open.length;
  let bestSq = Infinity;
  let best = Infinity;
  for (let i = 0; i < n; i += 1) {
    const a = open[i];
    const b = open[(i + 1) % n];
    if (best < Infinity) {
      if ((a[0] < px - best && b[0] < px - best) || (a[0] > px + best && b[0] > px + best)) continue;
      if ((a[1] < py - best && b[1] < py - best) || (a[1] > py + best && b[1] > py + best)) continue;
    }
    const dSq = pointToSegDistSq(px, py, a[0], a[1], b[0], b[1]);
    if (dSq < bestSq) {
      bestSq = dSq;
      best = Math.sqrt(bestSq);
    }
  }
  return best;
}

export function polyCacheMinDist(px: number, py: number, poly: PolyCache, maxSearch: number): number {
  const bEdges = poly.bandEdges;
  if (!bEdges || poly.bandN === 0) return minDistToOpenRing(px, py, poly.open);
  const maxI = poly.bandN - 1;
  const f0 = (px - maxSearch - poly.minX) * poly.bandInvW;
  const f1 = (px + maxSearch - poly.minX) * poly.bandInvW;
  const b0 = f0 <= 0 ? 0 : f0 >= maxI ? maxI : f0 | 0;
  const b1 = f1 <= 0 ? 0 : f1 >= maxI ? maxI : f1 | 0;
  const xs = poly.xs!;
  const ys = poly.ys!;
  let bestSq = maxSearch * maxSearch;
  let best = maxSearch;
  let found = false;
  for (let bi = b0; bi <= b1; bi += 1) {
    const edges = bEdges[bi];
    for (let k = 0; k < edges.length; k += 1) {
      const ei = edges[k];
      const ax = xs[ei];
      const bx = xs[ei + 1];
      if ((ax < px - best && bx < px - best) || (ax > px + best && bx > px + best)) continue;
      const ay = ys[ei];
      const by = ys[ei + 1];
      if ((ay < py - best && by < py - best) || (ay > py + best && by > py + best)) continue;
      const dSq = pointToSegDistSq(px, py, ax, ay, bx, by);
      if (dSq < bestSq) {
        bestSq = dSq;
        best = Math.sqrt(bestSq);
        found = true;
      }
    }
  }
  return found ? best : maxSearch + 1;
}

export function openRingWithinDist(px: number, py: number, open: readonly Vec2[], limit: number): boolean {
  const n = open.length;
  const limSq = limit * limit;
  const xLo = px - limit;
  const xHi = px + limit;
  const yLo = py - limit;
  const yHi = py + limit;
  for (let i = 0; i < n; i += 1) {
    const a = open[i];
    const b = open[(i + 1) % n];
    if ((a[0] < xLo && b[0] < xLo) || (a[0] > xHi && b[0] > xHi)) continue;
    if ((a[1] < yLo && b[1] < yLo) || (a[1] > yHi && b[1] > yHi)) continue;
    if (pointToSegDistSq(px, py, a[0], a[1], b[0], b[1]) < limSq) return true;
  }
  return false;
}

export function polylineWithinDist(px: number, py: number, line: readonly Vec2[], limit: number): boolean {
  const limSq = limit * limit;
  const xLo = px - limit;
  const xHi = px + limit;
  const yLo = py - limit;
  const yHi = py + limit;
  for (let i = 1; i < line.length; i += 1) {
    const a = line[i - 1];
    const b = line[i];
    if ((a[0] < xLo && b[0] < xLo) || (a[0] > xHi && b[0] > xHi)) continue;
    if ((a[1] < yLo && b[1] < yLo) || (a[1] > yHi && b[1] > yHi)) continue;
    if (pointToSegDistSq(px, py, a[0], a[1], b[0], b[1]) <= limSq) return true;
  }
  return false;
}

export function minDistToPolylineXY(px: number, py: number, line: readonly Vec2[]): number {
  let bestSq = Infinity;
  for (let i = 1; i < line.length; i += 1) {
    const a = line[i - 1];
    const b = line[i];
    const dSq = pointToSegDistSq(px, py, a[0], a[1], b[0], b[1]);
    if (dSq < bestSq) bestSq = dSq;
  }
  return Math.sqrt(bestSq);
}

export function segCrossesSeg(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): boolean {
  const abx = bx - ax;
  const aby = by - ay;
  const d1 = abx * (cy - ay) - aby * (cx - ax);
  const d2 = abx * (dy - ay) - aby * (dx - ax);
  if (!((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0))) return false;
  const cdx = dx - cx;
  const cdy = dy - cy;
  const d3 = cdx * (ay - cy) - cdy * (ax - cx);
  const d4 = cdx * (by - cy) - cdy * (bx - cx);
  return (d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0);
}

export class FlatSpatialGrid<T> {
  readonly cols: number;
  readonly rows: number;
  readonly invCell: number;
  readonly cells: T[][];

  constructor(width: number, height: number, cellSize: number) {
    this.invCell = 1 / Math.max(2, cellSize);
    this.cols = Math.max(1, Math.ceil(width * this.invCell) + 2);
    this.rows = Math.max(1, Math.ceil(height * this.invCell) + 2);
    const cells = new Array<T[]>(this.cols * this.rows);
    cells[0] = undefined as unknown as T[];
    this.cells = cells;
  }

  insert(minX: number, minY: number, maxX: number, maxY: number, item: T): void {
    const inv = this.invCell;
    const cols = this.cols;
    const maxC = cols - 1;
    const maxR = this.rows - 1;
    const fx0 = minX * inv;
    const fx1 = maxX * inv;
    const fy0 = minY * inv;
    const fy1 = maxY * inv;
    const c0 = fx0 <= 0 ? 0 : fx0 >= maxC ? maxC : fx0 | 0;
    const c1 = fx1 <= 0 ? 0 : fx1 >= maxC ? maxC : fx1 | 0;
    const r0 = fy0 <= 0 ? 0 : fy0 >= maxR ? maxR : fy0 | 0;
    const r1 = fy1 <= 0 ? 0 : fy1 >= maxR ? maxR : fy1 | 0;
    const cells = this.cells;
    for (let r = r0; r <= r1; r += 1) {
      const rowOff = r * cols;
      for (let c = c0; c <= c1; c += 1) {
        const idx = rowOff + c;
        const bucket = cells[idx];
        if (bucket === undefined) {
          cells[idx] = [item];
        } else {
          bucket.push(item);
        }
      }
    }
  }

  query(minX: number, minY: number, maxX: number, maxY: number, fn: (item: T) => boolean): boolean {
    const inv = this.invCell;
    const cols = this.cols;
    const maxC = cols - 1;
    const maxR = this.rows - 1;
    const fx0 = minX * inv;
    const fx1 = maxX * inv;
    const fy0 = minY * inv;
    const fy1 = maxY * inv;
    const c0 = fx0 <= 0 ? 0 : fx0 >= maxC ? maxC : fx0 | 0;
    const c1 = fx1 <= 0 ? 0 : fx1 >= maxC ? maxC : fx1 | 0;
    const r0 = fy0 <= 0 ? 0 : fy0 >= maxR ? maxR : fy0 | 0;
    const r1 = fy1 <= 0 ? 0 : fy1 >= maxR ? maxR : fy1 | 0;
    const cells = this.cells;
    for (let r = r0; r <= r1; r += 1) {
      const rowOff = r * cols;
      for (let c = c0; c <= c1; c += 1) {
        const bucket = cells[rowOff + c];
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i += 1) {
          if (fn(bucket[i])) return true;
        }
      }
    }
    return false;
  }
}

/* -------------------------------------------------------------------------- */
/* 1b. Phase 13 Exact Geometry — polygon distances, convex inset, polyline    */
/*     ward splits & obstacle-aware recursive half-plane BSP                  */
/* -------------------------------------------------------------------------- */
export interface BBox4 {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export function bboxOfPts(pts: readonly Vec2[]): BBox4 {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < pts.length; i += 1) {
    const p = pts[i];
    if (p[0] < minX) minX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] > maxY) maxY = p[1];
  }
  return { minX, minY, maxX, maxY };
}

export function bboxOfSeg(a: Vec2, b: Vec2): BBox4 {
  return {
    minX: a[0] < b[0] ? a[0] : b[0],
    minY: a[1] < b[1] ? a[1] : b[1],
    maxX: a[0] > b[0] ? a[0] : b[0],
    maxY: a[1] > b[1] ? a[1] : b[1],
  };
}

export function bboxGap4(a: BBox4, b: BBox4): number {
  const dx = a.minX > b.maxX ? a.minX - b.maxX : b.minX > a.maxX ? b.minX - a.maxX : 0;
  const dy = a.minY > b.maxY ? a.minY - b.maxY : b.minY > a.maxY ? b.minY - a.maxY : 0;
  if (dx === 0) return dy;
  if (dy === 0) return dx;
  return Math.sqrt(dx * dx + dy * dy);
}

export function signedArea(open: readonly Vec2[]): number {
  let s = 0;
  const n = open.length;
  for (let i = 0; i < n; i += 1) {
    const a = open[i];
    const b = open[(i + 1) % n];
    s += a[0] * b[1] - b[0] * a[1];
  }
  return s * 0.5;
}

export function segSegDistSqXY(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): number {
  const abx = bx - ax;
  const aby = by - ay;
  const cdx = dx - cx;
  const cdy = dy - cy;
  const d1 = abx * (cy - ay) - aby * (cx - ax);
  const d2 = abx * (dy - ay) - aby * (dx - ax);
  if ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) {
    const d3 = cdx * (ay - cy) - cdy * (ax - cx);
    const d4 = cdx * (by - cy) - cdy * (bx - cx);
    if ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0)) return 0;
  }
  const cdLenSq = cdx * cdx + cdy * cdy;
  let best: number;
  if (cdLenSq < 1e-12) {
    const ex1 = ax - cx;
    const ey1 = ay - cy;
    best = ex1 * ex1 + ey1 * ey1;
    const ex2 = bx - cx;
    const ey2 = by - cy;
    const v2 = ex2 * ex2 + ey2 * ey2;
    if (v2 < best) best = v2;
  } else {
    const invCd = 1 / cdLenSq;
    let t1 = ((ax - cx) * cdx + (ay - cy) * cdy) * invCd;
    if (t1 < 0) t1 = 0;
    else if (t1 > 1) t1 = 1;
    const ex1 = ax - (cx + cdx * t1);
    const ey1 = ay - (cy + cdy * t1);
    best = ex1 * ex1 + ey1 * ey1;
    let t2 = ((bx - cx) * cdx + (by - cy) * cdy) * invCd;
    if (t2 < 0) t2 = 0;
    else if (t2 > 1) t2 = 1;
    const ex2 = bx - (cx + cdx * t2);
    const ey2 = by - (cy + cdy * t2);
    const v2 = ex2 * ex2 + ey2 * ey2;
    if (v2 < best) best = v2;
  }
  const abLenSq = abx * abx + aby * aby;
  if (abLenSq < 1e-12) {
    const ex3 = cx - ax;
    const ey3 = cy - ay;
    const v3 = ex3 * ex3 + ey3 * ey3;
    if (v3 < best) best = v3;
    const ex4 = dx - ax;
    const ey4 = dy - ay;
    const v4 = ex4 * ex4 + ey4 * ey4;
    if (v4 < best) best = v4;
  } else {
    const invAb = 1 / abLenSq;
    let t3 = ((cx - ax) * abx + (cy - ay) * aby) * invAb;
    if (t3 < 0) t3 = 0;
    else if (t3 > 1) t3 = 1;
    const ex3 = cx - (ax + abx * t3);
    const ey3 = cy - (ay + aby * t3);
    const v3 = ex3 * ex3 + ey3 * ey3;
    if (v3 < best) best = v3;
    let t4 = ((dx - ax) * abx + (dy - ay) * aby) * invAb;
    if (t4 < 0) t4 = 0;
    else if (t4 > 1) t4 = 1;
    const ex4 = dx - (ax + abx * t4);
    const ey4 = dy - (ay + aby * t4);
    const v4 = ex4 * ex4 + ey4 * ey4;
    if (v4 < best) best = v4;
  }
  return best;
}

/** Exact polygon ↔ segment distance (0 when touching / crossing / inside). */
export function polySegDistance(open: readonly Vec2[], ax: number, ay: number, bx: number, by: number): number {
  const n = open.length;
  if (n < 3) return Infinity;
  if (pointInOpenPolyXY(ax, ay, open) || pointInOpenPolyXY(bx, by, open)) return 0;
  let bestSq = Infinity;
  for (let i = 0; i < n; i += 1) {
    const p = open[i];
    const q = open[(i + 1) % n];
    const dSq = segSegDistSqXY(p[0], p[1], q[0], q[1], ax, ay, bx, by);
    if (dSq < bestSq) {
      bestSq = dSq;
      if (bestSq <= 0) return 0;
    }
  }
  return Math.sqrt(bestSq);
}

/** Exact polygon ↔ segment distance when < maxDist (else Infinity) with edge-bbox culling. */
export function polySegDistWithin(
  open: readonly Vec2[],
  ax: number,
  ay: number,
  bx: number,
  by: number,
  maxDist: number,
  bbMinX = -Infinity,
  bbMinY = -Infinity,
  bbMaxX = Infinity,
  bbMaxY = Infinity,
): number {
  const n = open.length;
  if (n < 3) return Infinity;
  if (
    (ax >= bbMinX && ax <= bbMaxX && ay >= bbMinY && ay <= bbMaxY && pointInOpenPolyXY(ax, ay, open)) ||
    (bx >= bbMinX && bx <= bbMaxX && by >= bbMinY && by <= bbMaxY && pointInOpenPolyXY(bx, by, open))
  ) {
    return 0;
  }
  let bestSq = maxDist * maxDist;
  let curLim = maxDist;
  const sMinX = ax < bx ? ax : bx;
  const sMaxX = ax > bx ? ax : bx;
  const sMinY = ay < by ? ay : by;
  const sMaxY = ay > by ? ay : by;
  let found = false;
  let px = open[n - 1][0];
  let py = open[n - 1][1];
  for (let i = 0; i < n; i += 1) {
    const q = open[i];
    const qx = q[0];
    const qy = q[1];
    if (
      !((px < sMinX - curLim && qx < sMinX - curLim) || (px > sMaxX + curLim && qx > sMaxX + curLim)) &&
      !((py < sMinY - curLim && qy < sMinY - curLim) || (py > sMaxY + curLim && qy > sMaxY + curLim))
    ) {
      const dSq = segSegDistSqXY(px, py, qx, qy, ax, ay, bx, by);
      if (dSq < bestSq) {
        bestSq = dSq;
        found = true;
        if (bestSq <= 0) return 0;
        curLim = Math.sqrt(bestSq);
      }
    }
    px = qx;
    py = qy;
  }
  return found ? curLim : Infinity;
}

/** Exact `polyPolyDistance(a, b) < limit` with segment-bbox culling & immediate early-exit. */
export function polyPolyCloserThan(a: readonly Vec2[], b: readonly Vec2[], limit: number): boolean {
  const na = a.length;
  const nb = b.length;
  if (na < 3 || nb < 3) return false;
  const limitSq = limit * limit;
  for (let i = 0; i < na; i += 1) {
    const p = a[i];
    const q = a[(i + 1) % na];
    const px = p[0];
    const py = p[1];
    const qx = q[0];
    const qy = q[1];
    const ax0 = (px < qx ? px : qx) - limit;
    const ax1 = (px > qx ? px : qx) + limit;
    const ay0 = (py < qy ? py : qy) - limit;
    const ay1 = (py > qy ? py : qy) + limit;
    for (let j = 0; j < nb; j += 1) {
      const r = b[j];
      const s = b[(j + 1) % nb];
      const rx = r[0];
      const sx = s[0];
      if ((rx < ax0 && sx < ax0) || (rx > ax1 && sx > ax1)) continue;
      const ry = r[1];
      const sy = s[1];
      if ((ry < ay0 && sy < ay0) || (ry > ay1 && sy > ay1)) continue;
      if (segSegDistSqXY(px, py, qx, qy, rx, ry, sx, sy) < limitSq) return true;
    }
  }
  return pointInOpenPolyXY(a[0][0], a[0][1], b) || pointInOpenPolyXY(b[0][0], b[0][1], a);
}

/** O(1) 2D Separating Axis Theorem check for two oriented rectangles expanded by `gap * 0.5`. */
export function obbCloserThan(
  ax: number,
  ay: number,
  aux: number,
  auy: number,
  ahw: number,
  ahd: number,
  bx: number,
  by: number,
  bux: number,
  buy: number,
  bhw: number,
  bhd: number,
  gap: number,
): boolean {
  const hg = gap * 0.5;
  const aW = ahw + hg;
  const aD = ahd + hg;
  const bW = bhw + hg;
  const bD = bhd + hg;
  const dx = bx - ax;
  const dy = by - ay;
  const c00 = Math.abs(aux * bux + auy * buy);
  const c01 = Math.abs(-aux * buy + auy * bux);
  if (Math.abs(dx * aux + dy * auy) >= aW + bW * c00 + bD * c01) return false;
  if (Math.abs(-dx * auy + dy * aux) >= aD + bW * c01 + bD * c00) return false;
  if (Math.abs(dx * bux + dy * buy) >= bW + aW * c00 + aD * c01) return false;
  if (Math.abs(-dx * buy + dy * bux) >= bD + aW * c01 + aD * c00) return false;
  return true;
}

/** Exact `polySegDistance(open, ax, ay, bx, by) < limit` with segment-bbox culling & immediate early-exit. */
export function polySegCloserThan(
  open: readonly Vec2[],
  ax: number,
  ay: number,
  bx: number,
  by: number,
  limit: number,
  oMinX = -Infinity,
  oMinY = -Infinity,
  oMaxX = Infinity,
  oMaxY = Infinity,
): boolean {
  const n = open.length;
  if (n < 3) return false;
  if (
    (ax >= oMinX && ax <= oMaxX && ay >= oMinY && ay <= oMaxY && pointInOpenPolyXY(ax, ay, open)) ||
    (bx >= oMinX && bx <= oMaxX && by >= oMinY && by <= oMaxY && pointInOpenPolyXY(bx, by, open))
  ) {
    return true;
  }
  const limitSq = limit * limit;
  const sx0 = (ax < bx ? ax : bx) - limit;
  const sx1 = (ax > bx ? ax : bx) + limit;
  const sy0 = (ay < by ? ay : by) - limit;
  const sy1 = (ay > by ? ay : by) + limit;
  for (let i = 0; i < n; i += 1) {
    const p = open[i];
    const q = open[(i + 1) % n];
    const px = p[0];
    const qx = q[0];
    if ((px < sx0 && qx < sx0) || (px > sx1 && qx > sx1)) continue;
    const py = p[1];
    const qy = q[1];
    if ((py < sy0 && qy < sy0) || (py > sy1 && qy > sy1)) continue;
    if (segSegDistSqXY(px, py, qx, qy, ax, ay, bx, by) < limitSq) return true;
  }
  return false;
}

/** Exact `polyPolylineDistance(open, line) < limit` with segment-bbox culling & immediate early-exit. */
export function polyPolylineCloserThan(open: readonly Vec2[], line: readonly Vec2[], limit: number): boolean {
  const n = open.length;
  if (n < 3 || line.length < 2) return false;
  let minX = open[0][0];
  let maxX = minX;
  let minY = open[0][1];
  let maxY = minY;
  for (let k = 1; k < n; k += 1) {
    const px = open[k][0];
    const py = open[k][1];
    if (px < minX) minX = px;
    else if (px > maxX) maxX = px;
    if (py < minY) minY = py;
    else if (py > maxY) maxY = py;
  }
  const xLo = minX - limit;
  const xHi = maxX + limit;
  const yLo = minY - limit;
  const yHi = maxY + limit;
  for (let i = 1; i < line.length; i += 1) {
    const a = line[i - 1];
    const b = line[i];
    const ax = a[0];
    const bx = b[0];
    if ((ax < xLo && bx < xLo) || (ax > xHi && bx > xHi)) continue;
    const ay = a[1];
    const by = b[1];
    if ((ay < yLo && by < yLo) || (ay > yHi && by > yHi)) continue;
    if (polySegCloserThan(open, ax, ay, bx, by, limit)) return true;
  }
  return false;
}

export function pointToPolyDistance(px: number, py: number, open: readonly Vec2[]): number {
  if (pointInOpenPolyXY(px, py, open)) return 0;
  return minDistToOpenRing(px, py, open);
}

const insetTx = new Float64Array(28);

const insetTy = new Float64Array(28);

const insetNx = new Float64Array(28);

const insetNy = new Float64Array(28);

const insetMx = new Float64Array(28);

const insetMy = new Float64Array(28);

/** O(n) exact analytical miter inset for strictly convex polygons; null if concave/degenerate/edge-collapsed. */
export function insetConvexPolyFast(open: readonly Vec2[], d: number, orientIn?: number): Vec2[] | null {
  const n = open.length;
  if (n < 3 || n > 28) return null;
  const orient = orientIn !== undefined ? orientIn : signedArea(open) >= 0 ? 1 : -1;
  for (let i = 0; i < n; i += 1) {
    const a = open[i];
    const b = open[i + 1 < n ? i + 1 : 0];
    const ex = b[0] - a[0];
    const ey = b[1] - a[1];
    const l = Math.sqrt(ex * ex + ey * ey);
    if (l < 1e-6) return null;
    const invL = 1 / l;
    const tx = ex * invL;
    const ty = ey * invL;
    insetTx[i] = tx;
    insetTy[i] = ty;
    insetNx[i] = -ty * orient;
    insetNy[i] = tx * orient;
  }
  const out: Vec2[] = [];
  for (let i = 0; i < n; i += 1) {
    const prev = i === 0 ? n - 1 : i - 1;
    const nx0 = insetNx[prev];
    const ny0 = insetNy[prev];
    const nx1 = insetNx[i];
    const ny1 = insetNy[i];
    const den = nx0 * ny1 - ny0 * nx1;
    if (den * orient <= 1e-4) return null;
    const invDen = 1 / den;
    const mx = (ny1 - ny0) * invDen;
    const my = (nx0 - nx1) * invDen;
    out.push([open[i][0] + mx * d, open[i][1] + my * d]);
  }
  for (let i = 0; i < n; i += 1) {
    const a = out[i];
    const b = out[i + 1 < n ? i + 1 : 0];
    if ((b[0] - a[0]) * insetTx[i] + (b[1] - a[1]) * insetTy[i] <= 1e-4) return null;
  }
  return signedArea(out) * orient > 1e-3 ? out : null;
}

/** O(n) single-pass analytical convex inset producing BOTH F(d1) and Fhull(d2 <= d1) at once. */
export function insetConvexPair(open: readonly Vec2[], d1: number, d2: number, orient: number): { F: Vec2[]; Fhull: Vec2[] } | null {
  const n = open.length;
  if (n < 3 || n > 28) return null;
  for (let i = 0; i < n; i += 1) {
    const a = open[i];
    const b = open[i + 1 < n ? i + 1 : 0];
    const ex = b[0] - a[0];
    const ey = b[1] - a[1];
    const l = Math.sqrt(ex * ex + ey * ey);
    if (l < 1e-6) return null;
    const invL = 1 / l;
    const tx = ex * invL;
    const ty = ey * invL;
    insetTx[i] = tx;
    insetTy[i] = ty;
    insetNx[i] = -ty * orient;
    insetNy[i] = tx * orient;
  }
  const F: Vec2[] = [];
  for (let i = 0; i < n; i += 1) {
    const prev = i === 0 ? n - 1 : i - 1;
    const nx0 = insetNx[prev];
    const ny0 = insetNy[prev];
    const nx1 = insetNx[i];
    const ny1 = insetNy[i];
    const den = nx0 * ny1 - ny0 * nx1;
    if (den * orient <= 1e-4) return null;
    const invDen = 1 / den;
    const mx = (ny1 - ny0) * invDen;
    const my = (nx0 - nx1) * invDen;
    insetMx[i] = mx;
    insetMy[i] = my;
    F.push([open[i][0] + mx * d1, open[i][1] + my * d1]);
  }
  for (let i = 0; i < n; i += 1) {
    const a = F[i];
    const b = F[i + 1 < n ? i + 1 : 0];
    if ((b[0] - a[0]) * insetTx[i] + (b[1] - a[1]) * insetTy[i] <= 1e-4) return null;
  }
  if (signedArea(F) * orient <= 1e-3) return null;
  const Fhull: Vec2[] = [];
  for (let i = 0; i < n; i += 1) {
    Fhull.push([open[i][0] + insetMx[i] * d2, open[i][1] + insetMy[i] * d2]);
  }
  return { F, Fhull };
}

/** Verifies every consecutive edge (after r2 coordinate rounding) is >= `minEdgeU` (eliminates < 2.5m micro-edges!). */
export function hasCleanRoundedMinEdge(poly: readonly Vec2[], minEdgeU: number): boolean {
  const n = poly.length;
  if (n < 3) return false;
  const minSq = minEdgeU * minEdgeU;
  let ax = Math.round(poly[n - 1][0] * 100) * 0.01;
  let ay = Math.round(poly[n - 1][1] * 100) * 0.01;
  for (let i = 0; i < n; i += 1) {
    const bx = Math.round(poly[i][0] * 100) * 0.01;
    const by = Math.round(poly[i][1] * 100) * 0.01;
    const dx = bx - ax;
    const dy = by - ay;
    if (dx * dx + dy * dy < minSq) return false;
    ax = bx;
    ay = by;
  }
  return true;
}

/** Maximum edge length (in meters) across all rounded polygon edges. */
export function maxRoundedEdgeMeters(poly: readonly Vec2[], mpu: number): number {
  const n = poly.length;
  if (n < 2) return 0;
  let maxSq = 0;
  let ax = Math.round(poly[n - 1][0] * 100) * 0.01;
  let ay = Math.round(poly[n - 1][1] * 100) * 0.01;
  for (let i = 0; i < n; i += 1) {
    const bx = Math.round(poly[i][0] * 100) * 0.01;
    const by = Math.round(poly[i][1] * 100) * 0.01;
    const dx = bx - ax;
    const dy = by - ay;
    const d2 = dx * dx + dy * dy;
    if (d2 > maxSq) maxSq = d2;
    ax = bx;
    ay = by;
  }
  return Math.sqrt(maxSq) * mpu;
}

export function quadSegCloserThan(
  q: readonly Vec2[],
  ax: number,
  ay: number,
  bx: number,
  by: number,
  limit: number,
  oMinX: number,
  oMinY: number,
  oMaxX: number,
  oMaxY: number,
): boolean {
  if (
    (ax >= oMinX && ax <= oMaxX && ay >= oMinY && ay <= oMaxY && pointInOpenPolyXY(ax, ay, q)) ||
    (bx >= oMinX && bx <= oMaxX && by >= oMinY && by <= oMaxY && pointInOpenPolyXY(bx, by, q))
  ) {
    return true;
  }
  const limitSq = limit * limit;
  const sx0 = (ax < bx ? ax : bx) - limit;
  const sx1 = (ax > bx ? ax : bx) + limit;
  const sy0 = (ay < by ? ay : by) - limit;
  const sy1 = (ay > by ? ay : by) + limit;
  const q0x = q[0][0];
  const q0y = q[0][1];
  const q1x = q[1][0];
  const q1y = q[1][1];
  const q2x = q[2][0];
  const q2y = q[2][1];
  const q3x = q[3][0];
  const q3y = q[3][1];
  if (
    !((q0x < sx0 && q1x < sx0) || (q0x > sx1 && q1x > sx1) || (q0y < sy0 && q1y < sy0) || (q0y > sy1 && q1y > sy1)) &&
    segSegDistSqXY(q0x, q0y, q1x, q1y, ax, ay, bx, by) < limitSq
  ) {
    return true;
  }
  if (
    !((q1x < sx0 && q2x < sx0) || (q1x > sx1 && q2x > sx1) || (q1y < sy0 && q2y < sy0) || (q1y > sy1 && q2y > sy1)) &&
    segSegDistSqXY(q1x, q1y, q2x, q2y, ax, ay, bx, by) < limitSq
  ) {
    return true;
  }
  if (
    !((q2x < sx0 && q3x < sx0) || (q2x > sx1 && q3x > sx1) || (q2y < sy0 && q3y < sy0) || (q2y > sy1 && q3y > sy1)) &&
    segSegDistSqXY(q2x, q2y, q3x, q3y, ax, ay, bx, by) < limitSq
  ) {
    return true;
  }
  if (
    !((q3x < sx0 && q0x < sx0) || (q3x > sx1 && q0x > sx1) || (q3y < sy0 && q0y < sy0) || (q3y > sy1 && q0y > sy1)) &&
    segSegDistSqXY(q3x, q3y, q0x, q0y, ax, ay, bx, by) < limitSq
  ) {
    return true;
  }
  return false;
}

export const convexHull2D = (pts: readonly Vec2[]): Vec2[] => {
  if (pts.length <= 3) return pts.slice();
  const sorted = pts.slice().sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]));
  const cross2 = (o: Vec2, a: Vec2, b: Vec2): number =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: Vec2[] = [];
  for (let i = 0; i < sorted.length; i += 1) {
    const p = sorted[i];
    while (lower.length >= 2 && cross2(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
      lower.pop();
    }
    lower.push(p);
  }
  const upper: Vec2[] = [];
  for (let i = sorted.length - 1; i >= 0; i -= 1) {
    const p = sorted[i];
    while (upper.length >= 2 && cross2(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
      upper.pop();
    }
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return [...lower, ...upper];
};
