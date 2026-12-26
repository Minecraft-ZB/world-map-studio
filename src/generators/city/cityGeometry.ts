/**
 * World Map Studio — City Polygon, Polyline & Spatial Index Helpers
 * (`src/generators/city/cityGeometry.ts`)
 */

import type {
  StreetWaterFeature,
} from '../../schema/engine-contract';
import type { Vec2 } from '../../schema/types';
import { clamp, dist, polygonCentroid } from '../../engine/geometry';
import {
  FlatSpatialGrid,
  bboxOfPts,
  minDistToOpenRing,
  pointInOpenPolyXY,
  pointToSegDistSq,
  properCrossPoint,
  r2,
  roundPt,
  segSegDistSqXY,
  signedArea,
  stripClosingDuplicate,
} from '../buildingSynthesizer';

export function segIntersectParams(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): [number, number] | null {
  const rx = bx - ax;
  const ry = by - ay;
  const sx = dx - cx;
  const sy = dy - cy;
  const den = rx * sy - ry * sx;
  if (Math.abs(den) < 1e-12) return null;
  const qx = cx - ax;
  const qy = cy - ay;
  const t = (qx * sy - qy * sx) / den;
  const u = (qx * ry - qy * rx) / den;
  const eps = 1e-7;
  if (t <= eps || t >= 1 - eps || u <= eps || u >= 1 - eps) return null;
  return [t, u];
}

/** Line-through-polygon chord: [entry, exit] along tangent (tx, ty) through origin (ox, oy). */
export function lineChordInPoly(
  open: readonly Vec2[],
  ox: number,
  oy: number,
  tx: number,
  ty: number,
): [Vec2, Vec2] | null {
  const nx = -ty;
  const ny = tx;
  let sMin = Infinity;
  let sMax = -Infinity;
  const n = open.length;
  for (let i = 0; i < n; i += 1) {
    const p = open[i];
    const q = open[(i + 1) % n];
    const dp = (p[0] - ox) * nx + (p[1] - oy) * ny;
    const dq = (q[0] - ox) * nx + (q[1] - oy) * ny;
    if ((dp > 0) === (dq > 0) || Math.abs(dp - dq) < 1e-12) continue;
    const t = dp / (dp - dq);
    const X0 = p[0] + (q[0] - p[0]) * t;
    const X1 = p[1] + (q[1] - p[1]) * t;
    const s = (X0 - ox) * tx + (X1 - oy) * ty;
    if (s < sMin) sMin = s;
    if (s > sMax) sMax = s;
  }
  if (!(sMax - sMin > 1)) return null;
  return [
    [ox + tx * sMin, oy + ty * sMin],
    [ox + tx * sMax, oy + ty * sMax],
  ];
}

/**
 * Splits a simple polygon along an open polyline (curved arterial / river / inner wall)
 * using the first consecutive pair of boundary crossings whose connecting path lies inside.
 */
export interface SplitPolyHit {
  s: number;
  k: number;
  e: number;
  te: number;
  p: Vec2;
}

export function buildSplitPolygonHalves(
  open: readonly Vec2[],
  line: readonly Vec2[],
  hits: SplitPolyHit[],
): [Vec2[], Vec2[]] | null {
  const n = open.length;
  hits.sort((x, y) => x.s - y.s);
  for (let h = 0; h + 1 < hits.length; h += 1) {
    const E = hits[h];
    const X = hits[h + 1];
    if (X.s - E.s < 1e-9) continue;
    const inner: Vec2[] = [E.p];
    for (let k = E.k + 1; k <= X.k; k += 1) inner.push(line[k]);
    inner.push(X.p);
    const m0 = inner[0];
    const m1 = inner[1];
    if (!pointInOpenPolyXY((m0[0] + m1[0]) * 0.5, (m0[1] + m1[1]) * 0.5, open)) continue;
    let A: Vec2[];
    let B: Vec2[];
    if (E.e === X.e) {
      const ring: Vec2[] = [];
      for (let j = 1; j <= n; j += 1) ring.push(open[(E.e + j) % n]);
      const pocket = inner.slice();
      const big = X.te > E.te ? [...inner, ...ring] : [...inner.slice().reverse(), ...ring];
      A = pocket;
      B = big;
    } else {
      A = inner.slice();
      for (let j = X.e + 1; ; j += 1) {
        const idx = j % n;
        A.push(open[idx]);
        if (idx === E.e) break;
      }
      B = inner.slice().reverse();
      for (let j = E.e + 1; ; j += 1) {
        const idx = j % n;
        B.push(open[idx]);
        if (idx === X.e) break;
      }
    }
    if (Math.abs(signedArea(A)) < 1 || Math.abs(signedArea(B)) < 1) return null;
    return [A, B];
  }
  return null;
}

export function splitPolygonByPolyline(open: readonly Vec2[], line: readonly Vec2[]): [Vec2[], Vec2[]] | null {
  const n = open.length;
  const ln = line.length;
  if (n < 3 || ln < 2) return null;
  let pMinX = open[0][0];
  let pMaxX = pMinX;
  let pMinY = open[0][1];
  let pMaxY = pMinY;
  for (let i = 1; i < n; i += 1) {
    const px = open[i][0];
    const py = open[i][1];
    if (px < pMinX) pMinX = px;
    else if (px > pMaxX) pMaxX = px;
    if (py < pMinY) pMinY = py;
    else if (py > pMaxY) pMaxY = py;
  }
  const hits: SplitPolyHit[] = [];
  for (let k = 0; k + 1 < ln; k += 1) {
    const a = line[k];
    const b = line[k + 1];
    const ax = a[0];
    const ay = a[1];
    const bx = b[0];
    const by = b[1];
    const sMinX = ax < bx ? ax : bx;
    const sMaxX = ax > bx ? ax : bx;
    if (sMaxX < pMinX || sMinX > pMaxX) continue;
    const sMinY = ay < by ? ay : by;
    const sMaxY = ay > by ? ay : by;
    if (sMaxY < pMinY || sMinY > pMaxY) continue;
    const rdx = bx - ax;
    const rdy = by - ay;
    for (let e = 0; e < n; e += 1) {
      const c = open[e];
      const d = open[e + 1 < n ? e + 1 : 0];
      const cx = c[0];
      const dx = d[0];
      if ((cx > dx ? cx : dx) < sMinX || (cx < dx ? cx : dx) > sMaxX) continue;
      const cy = c[1];
      const dy = d[1];
      if ((cy > dy ? cy : dy) < sMinY || (cy < dy ? cy : dy) > sMaxY) continue;
      const sdx = dx - cx;
      const sdy = dy - cy;
      const den = rdx * sdy - rdy * sdx;
      if (den > -1e-12 && den < 1e-12) continue;
      const ox = cx - ax;
      const oy = cy - ay;
      const t = (ox * sdy - oy * sdx) / den;
      if (t <= 1e-7 || t >= 1 - 1e-7) continue;
      const u = (ox * rdy - oy * rdx) / den;
      if (u <= 1e-7 || u >= 1 - 1e-7) continue;
      hits.push({ s: k + t, k, e, te: u, p: [ax + rdx * t, ay + rdy * t] });
    }
  }
  if (hits.length < 2) return null;
  return buildSplitPolygonHalves(open, line, hits);
}

/** Rotates a closed polyline so it starts at a vertex outside `poly` (needed for loop splits). */
export function rotateClosedLineOutside(closedOpen: readonly Vec2[], poly: readonly Vec2[]): Vec2[] | null {
  const n = closedOpen.length;
  for (let i = 0; i < n; i += 1) {
    const p = closedOpen[i];
    if (!pointInOpenPolyXY(p[0], p[1], poly)) {
      const out: Vec2[] = [];
      for (let j = 0; j <= n; j += 1) out.push(closedOpen[(i + j) % n]);
      return out;
    }
  }
  return null;
}

export function applyWardSplitLine(polys: Vec2[][], line: readonly Vec2[], closed: boolean): Vec2[][] {
  if (line.length < 2) return polys;
  const lb = bboxOfPts(line);
  const out: Vec2[][] = [];
  const queue = polys.slice();
  let guard = 0;
  while (queue.length > 0 && guard < 600) {
    guard += 1;
    const p = queue.pop()!;
    const pb = bboxOfPts(p);
    if (lb.maxX < pb.minX || lb.minX > pb.maxX || lb.maxY < pb.minY || lb.minY > pb.maxY) {
      out.push(p);
      continue;
    }
    const L = closed ? rotateClosedLineOutside(line, p) : line;
    const res = L ? splitPolygonByPolyline(p, L) : null;
    if (res) {
      queue.push(res[0], res[1]);
    } else {
      out.push(p);
    }
  }
  out.push(...queue);
  return out;
}

export function extendPolyline(line: readonly Vec2[], startExt: number, endExt: number): Vec2[] {
  if (line.length < 2) return line.slice();
  const a = line[0];
  const a1 = line[1];
  const z = line[line.length - 1];
  const z1 = line[line.length - 2];
  const la = Math.max(1e-6, dist(a, a1));
  const lz = Math.max(1e-6, dist(z, z1));
  return [
    [a[0] + ((a[0] - a1[0]) / la) * startExt, a[1] + ((a[1] - a1[1]) / la) * startExt],
    ...line,
    [z[0] + ((z[0] - z1[0]) / lz) * endExt, z[1] + ((z[1] - z1[1]) / lz) * endExt],
  ];
}

export function decimatePolyline(line: readonly Vec2[], minStep: number): Vec2[] {
  if (line.length <= 2) return line.slice();
  const out: Vec2[] = [line[0]];
  let last = line[0];
  for (let i = 1; i < line.length - 1; i += 1) {
    if (dist(line[i], last) >= minStep) {
      out.push(line[i]);
      last = line[i];
    }
  }
  out.push(line[line.length - 1]);
  return out;
}

export interface ObstacleSeg {
  ax: number;
  ay: number;
  bx: number;
  by: number;
  tx: number;
  ty: number;
  nx: number;
  ny: number;
  len: number;
  c: number;
  /** 0 = two-sided; +1 keep (p-a)·n >= c only; -1 keep (p-a)·n <= -c only. */
  side: 0 | 1 | -1;
  /** Road width when this obstacle is a road (phantom continuation chords), else 0. */
  roadWidth: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export function pushObstacleSeg(
  out: ObstacleSeg[],
  a: Vec2,
  b: Vec2,
  c: number,
  side: 0 | 1 | -1,
  roadWidth: number,
): void {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return;
  const tx = dx / len;
  const ty = dy / len;
  out.push({
    ax: a[0],
    ay: a[1],
    bx: b[0],
    by: b[1],
    tx,
    ty,
    nx: -ty,
    ny: tx,
    len,
    c,
    side,
    roadWidth,
    minX: Math.min(a[0], b[0]) - c,
    minY: Math.min(a[1], b[1]) - c,
    maxX: Math.max(a[0], b[0]) + c,
    maxY: Math.max(a[1], b[1]) + c,
  });
}

/** Pushes polyline obstacles; `keepToward` makes each segment one-sided toward that point (+1) or away (-1). */
export function pushObstaclePolyline(
  out: ObstacleSeg[],
  line: readonly Vec2[],
  clearance: number | ((i: number) => number),
  roadWidth = 0,
  keepToward?: { p: Vec2; sign: 1 | -1 },
): void {
  for (let i = 1; i < line.length; i += 1) {
    const a = line[i - 1];
    const b = line[i];
    const c = typeof clearance === 'number' ? clearance : Math.max(clearance(i - 1), clearance(i));
    let side: 0 | 1 | -1 = 0;
    if (keepToward) {
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const len = Math.max(1e-6, Math.hypot(dx, dy));
      const nx = -dy / len;
      const ny = dx / len;
      const s = (keepToward.p[0] - a[0]) * nx + (keepToward.p[1] - a[1]) * ny;
      side = (s >= 0 ? 1 : -1) * keepToward.sign as 1 | -1;
    }
    pushObstacleSeg(out, a, b, c, side, roadWidth);
  }
}

export function polyFrameExtentsCS(open: readonly Vec2[], cs: number, sn: number): { uExt: number; vExt: number } {
  let uMin = Infinity;
  let uMax = -Infinity;
  let vMin = Infinity;
  let vMax = -Infinity;
  for (let i = 0; i < open.length; i += 1) {
    const px = open[i][0];
    const py = open[i][1];
    const u = px * cs + py * sn;
    const v = -px * sn + py * cs;
    if (u < uMin) uMin = u;
    if (u > uMax) uMax = u;
    if (v < vMin) vMin = v;
    if (v > vMax) vMax = v;
  }
  return { uExt: uMax - uMin, vExt: vMax - vMin };
}

export function longestEdgeDir(open: readonly Vec2[]): [number, number] {
  let bestSq = 0;
  let bdx = 1;
  let bdy = 0;
  const n = open.length;
  let ax = open[n - 1][0];
  let ay = open[n - 1][1];
  for (let i = 0; i < n; i += 1) {
    const b = open[i];
    const dx = b[0] - ax;
    const dy = b[1] - ay;
    const l2 = dx * dx + dy * dy;
    if (l2 > bestSq) {
      bestSq = l2;
      bdx = dx;
      bdy = dy;
    }
    ax = b[0];
    ay = b[1];
  }
  if (bestSq <= 0) return [1, 0];
  const inv = 1 / Math.sqrt(bestSq);
  return [bdx * inv, bdy * inv];
}

export function longestEdgeAngle(open: readonly Vec2[]): number {
  const [cs, sn] = longestEdgeDir(open);
  return Math.atan2(sn, cs);
}

export interface SnapChordState {
  len: number;
  cap: number;
  ax: Float64Array;
  ay: Float64Array;
  dx: Float64Array;
  dy: Float64Array;
  minX: Float64Array;
  maxX: Float64Array;
  minY: Float64Array;
  maxY: Float64Array;
  emittedGrid: FlatSpatialGrid<number>;
  snapVisit: Int32Array;
  snapStamp: number;
}

export function createSnapChordState(width: number, height: number): SnapChordState {
  const cap = 4096;
  return {
    len: 0,
    cap,
    ax: new Float64Array(cap),
    ay: new Float64Array(cap),
    dx: new Float64Array(cap),
    dy: new Float64Array(cap),
    minX: new Float64Array(cap),
    maxX: new Float64Array(cap),
    minY: new Float64Array(cap),
    maxY: new Float64Array(cap),
    emittedGrid: new FlatSpatialGrid<number>(width + 64, height + 64, 18),
    snapVisit: new Int32Array(cap),
    snapStamp: 0,
  };
}

export function growSnapChordState(s: SnapChordState, need: number): void {
  let nCap = s.cap;
  while (nCap < need) nCap *= 2;
  const growF = (old: Float64Array): Float64Array => {
    const next = new Float64Array(nCap);
    next.set(old);
    return next;
  };
  s.ax = growF(s.ax);
  s.ay = growF(s.ay);
  s.dx = growF(s.dx);
  s.dy = growF(s.dy);
  s.minX = growF(s.minX);
  s.maxX = growF(s.maxX);
  s.minY = growF(s.minY);
  s.maxY = growF(s.maxY);
  s.snapVisit = new Int32Array(nCap);
  s.cap = nCap;
}

export function registerEmittedChordPolyline(s: SnapChordState, pts: readonly Vec2[], w: number): void {
  const segN = pts.length - 1;
  if (segN <= 0) return;
  if (s.len + segN > s.cap) growSnapChordState(s, s.len + segN);
  const hw2 = w * 0.5 + 2;
  const axArr = s.ax;
  const ayArr = s.ay;
  const dxArr = s.dx;
  const dyArr = s.dy;
  const minXArr = s.minX;
  const maxXArr = s.maxX;
  const minYArr = s.minY;
  const maxYArr = s.maxY;
  const grid = s.emittedGrid;
  for (let k = 1; k < pts.length; k += 1) {
    const a = pts[k - 1];
    const b = pts[k];
    const ax = a[0];
    const ay = a[1];
    const bx = b[0];
    const by = b[1];
    const bMinX = ax < bx ? ax : bx;
    const bMaxX = ax > bx ? ax : bx;
    const bMinY = ay < by ? ay : by;
    const bMaxY = ay > by ? ay : by;
    const idx = s.len;
    s.len = idx + 1;
    axArr[idx] = ax;
    ayArr[idx] = ay;
    dxArr[idx] = bx - ax;
    dyArr[idx] = by - ay;
    minXArr[idx] = bMinX;
    maxXArr[idx] = bMaxX;
    minYArr[idx] = bMinY;
    maxYArr[idx] = bMaxY;
    grid.insert(bMinX - hw2, bMinY - hw2, bMaxX + hw2, bMaxY + hw2, idx);
  }
}

export function snapBspChordEndpoint(s: SnapChordState, pt: Vec2, dirX: number, dirY: number, maxReach: number): Vec2 {
  const p0x = pt[0];
  const p0y = pt[1];
  const rdx = dirX * maxReach;
  const rdy = dirY * maxReach;
  const endX = p0x + rdx;
  const endY = p0y + rdy;
  const rMinX = (p0x < endX ? p0x : endX) - 0.25;
  const rMaxX = (p0x > endX ? p0x : endX) + 0.25;
  const rMinY = (p0y < endY ? p0y : endY) - 0.25;
  const rMaxY = (p0y > endY ? p0y : endY) + 0.25;
  let bestT = Infinity;
  const grid = s.emittedGrid;
  const eInv = grid.invCell;
  const eCols = grid.cols;
  const eMaxC = eCols - 1;
  const eMaxR = grid.rows - 1;
  const eCells = grid.cells;
  const fx0 = rMinX * eInv;
  const fx1 = rMaxX * eInv;
  const fy0 = rMinY * eInv;
  const fy1 = rMaxY * eInv;
  const gc0 = fx0 <= 0 ? 0 : fx0 >= eMaxC ? eMaxC : fx0 | 0;
  const gc1 = fx1 <= 0 ? 0 : fx1 >= eMaxC ? eMaxC : fx1 | 0;
  const gr0 = fy0 <= 0 ? 0 : fy0 >= eMaxR ? eMaxR : fy0 | 0;
  const gr1 = fy1 <= 0 ? 0 : fy1 >= eMaxR ? eMaxR : fy1 | 0;
  const multiCell = ((gc0 ^ gc1) | (gr0 ^ gr1)) !== 0;
  const snapVisit = s.snapVisit;
  const axArr = s.ax;
  const ayArr = s.ay;
  const dxArr = s.dx;
  const dyArr = s.dy;
  const minXArr = s.minX;
  const maxXArr = s.maxX;
  const minYArr = s.minY;
  const maxYArr = s.maxY;
  let cur = 0;
  if (multiCell) {
    s.snapStamp += 1;
    cur = s.snapStamp;
  }
  for (let gr = gr0; gr <= gr1; gr += 1) {
    const rowOff = gr * eCols;
    for (let gc = gc0; gc <= gc1; gc += 1) {
      const bucket = eCells[rowOff + gc];
      if (!bucket) continue;
      for (let bi2 = 0; bi2 < bucket.length; bi2 += 1) {
        const idx = bucket[bi2];
        if (multiCell) {
          if (snapVisit[idx] === cur) continue;
          snapVisit[idx] = cur;
        }
        if (rMaxX < minXArr[idx] || rMinX > maxXArr[idx] || rMaxY < minYArr[idx] || rMinY > maxYArr[idx]) continue;
        const sdx = dxArr[idx];
        const sdy = dyArr[idx];
        const den = rdx * sdy - rdy * sdx;
        if (den > -1e-10 && den < 1e-10) continue;
        const ox = axArr[idx] - p0x;
        const oy = ayArr[idx] - p0y;
        const t = (ox * sdy - oy * sdx) / den;
        if (t < -0.02 || t > 1.0 || t >= bestT) continue;
        const u = (ox * rdy - oy * rdx) / den;
        if (u < -1e-4 || u > 1 + 1e-4) continue;
        bestT = t;
      }
    }
  }
  if (bestT < Infinity) return [p0x + dirX * (bestT * maxReach), p0y + dirY * (bestT * maxReach)];
  return [p0x + dirX * 0.45, p0y + dirY * 0.45];
}

export function fastPolyCentroid(ring: readonly Vec2[]): Vec2 {
  const n = ring.length;
  if (n < 3) return polygonCentroid(ring);
  let area2 = 0;
  let cx = 0;
  let cy = 0;
  let ax = ring[n - 1][0];
  let ay = ring[n - 1][1];
  for (let i = 0; i < n; i += 1) {
    const b = ring[i];
    const bx = b[0];
    const by = b[1];
    const cr = ax * by - bx * ay;
    area2 += cr;
    cx += (ax + bx) * cr;
    cy += (ay + by) * cr;
    ax = bx;
    ay = by;
  }
  if (area2 > -1e-8 && area2 < 1e-8) return polygonCentroid(ring);
  const inv = 1 / (3 * area2);
  return [cx * inv, cy * inv];
}

export class SegClearanceIndex {
  private readonly grid: FlatSpatialGrid<number>;
  private readonly segs: Array<{ ax: number; ay: number; bx: number; by: number; half: number }> = [];
  private visit: Int32Array = new Int32Array(1);
  private stamp = 0;

  constructor(width: number, height: number, private readonly reach: number) {
    this.grid = new FlatSpatialGrid<number>(width + 64, height + 64, 32);
  }

  add(line: readonly Vec2[], half: number): void {
    for (let i = 1; i < line.length; i += 1) {
      const a = line[i - 1];
      const b = line[i];
      this.segs.push({ ax: a[0], ay: a[1], bx: b[0], by: b[1], half });
      const r = half + this.reach;
      this.grid.insert(
        Math.min(a[0], b[0]) - r,
        Math.min(a[1], b[1]) - r,
        Math.max(a[0], b[0]) + r,
        Math.max(a[1], b[1]) + r,
        this.segs.length - 1,
      );
    }
    if (this.visit.length < this.segs.length) this.visit = new Int32Array(this.segs.length * 2);
  }

  /** True when the point is closer than `half + extra` to any indexed segment. */
  hits(px: number, py: number, extra: number): boolean {
    const g = this.grid;
    const fx = px * g.invCell;
    const fy = py * g.invCell;
    const gc = fx <= 0 ? 0 : fx >= g.cols - 1 ? g.cols - 1 : fx | 0;
    const gr = fy <= 0 ? 0 : fy >= g.rows - 1 ? g.rows - 1 : fy | 0;
    const bucket = g.cells[gr * g.cols + gc];
    if (!bucket) return false;
    this.stamp += 1;
    const st = this.stamp;
    const visit = this.visit;
    const segs = this.segs;
    for (let i = 0; i < bucket.length; i += 1) {
      const idx = bucket[i];
      if (visit[idx] === st) continue;
      visit[idx] = st;
      const s = segs[idx];
      const need = s.half + extra;
      if (pointToSegDistSq(px, py, s.ax, s.ay, s.bx, s.by) < need * need) return true;
    }
    return false;
  }

  /** Fast conservative check whether any indexed segment lies within `half + extra` of a segment's bbox. */
  hitsSegBox(ax: number, ay: number, bx: number, by: number, extra: number): boolean {
    const g = this.grid;
    const minX = ax < bx ? ax : bx;
    const maxX = ax > bx ? ax : bx;
    const minY = ay < by ? ay : by;
    const maxY = ay > by ? ay : by;
    const maxC = g.cols - 1;
    const maxR = g.rows - 1;
    const fx0 = minX * g.invCell;
    const fx1 = maxX * g.invCell;
    const fy0 = minY * g.invCell;
    const fy1 = maxY * g.invCell;
    const c0 = fx0 <= 0 ? 0 : fx0 >= maxC ? maxC : fx0 | 0;
    const c1 = fx1 <= 0 ? 0 : fx1 >= maxC ? maxC : fx1 | 0;
    const r0 = fy0 <= 0 ? 0 : fy0 >= maxR ? maxR : fy0 | 0;
    const r1 = fy1 <= 0 ? 0 : fy1 >= maxR ? maxR : fy1 | 0;
    const multiCell = c0 !== c1 || r0 !== r1;
    let st = 0;
    if (multiCell) {
      this.stamp += 1;
      st = this.stamp;
    }
    const visit = this.visit;
    const segs = this.segs;
    const cols = g.cols;
    const cells = g.cells;
    for (let gr = r0; gr <= r1; gr += 1) {
      const rowOff = gr * cols;
      for (let gc = c0; gc <= c1; gc += 1) {
        const bucket = cells[rowOff + gc];
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i += 1) {
          const idx = bucket[i];
          if (multiCell) {
            if (visit[idx] === st) continue;
            visit[idx] = st;
          }
          const s = segs[idx];
          const need = s.half + extra;
          if (segSegDistSqXY(ax, ay, bx, by, s.ax, s.ay, s.bx, s.by) < need * need) return true;
        }
      }
    }
    return false;
  }
}

export function applyRadialWardLines(wards: Vec2[][], radials: Vec2[][], hub: Vec2, farExt: number, hubExt: number): Vec2[][] {
  const lines = radials.filter((r) => r.length >= 2);
  if (lines.length === 0) return wards;
  let out = wards;
  if (lines.length >= 2) {
    const ang = lines.map((l) => Math.atan2(l[l.length - 1][1] - hub[1], l[l.length - 1][0] - hub[0]));
    let bi = 0;
    let bj = 1;
    let best = -1;
    for (let i = 0; i < lines.length; i += 1) {
      for (let j = i + 1; j < lines.length; j += 1) {
        let d = Math.abs(ang[i] - ang[j]);
        if (d > Math.PI) d = Math.PI * 2 - d;
        if (d > best) {
          best = d;
          bi = i;
          bj = j;
        }
      }
    }
    const pair = extendPolyline([...lines[bi].slice().reverse(), ...lines[bj]], farExt, farExt);
    out = applyWardSplitLine(out, pair, false);
  }
  for (const l of lines) out = applyWardSplitLine(out, extendPolyline(l, hubExt, farExt), false);
  return out;
}

export function simplifyRdp(pts: readonly Vec2[], eps: number): Vec2[] {
  const n = pts.length;
  if (n <= 2) return pts.slice();
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;
  const epsSq = eps * eps;
  const stack: number[] = [0, n - 1];
  while (stack.length > 0) {
    const i1 = stack.pop()!;
    const i0 = stack.pop()!;
    let best = -1;
    let bestDSq = epsSq;
    const ax = pts[i0][0];
    const ay = pts[i0][1];
    const bx = pts[i1][0];
    const by = pts[i1][1];
    for (let i = i0 + 1; i < i1; i += 1) {
      const p = pts[i];
      const dSq = pointToSegDistSq(p[0], p[1], ax, ay, bx, by);
      if (dSq > bestDSq) {
        bestDSq = dSq;
        best = i;
      }
    }
    if (best >= 0) {
      keep[best] = 1;
      stack.push(i0, best, best, i1);
    }
  }
  const out: Vec2[] = [];
  for (let i = 0; i < n; i += 1) if (keep[i]) out.push(pts[i]);
  return out;
}

/** Densifies a polyline and returns the maximal runs whose samples satisfy `keep`. */
export function splitPolylineByPredicate(
  points: readonly Vec2[],
  keep: (x: number, y: number) => boolean,
  step: number,
): Vec2[][] {
  if (points.length === 2) {
    const ax = points[0][0];
    const ay = points[0][1];
    const dx = points[1][0] - ax;
    const dy = points[1][1] - ay;
    const n = Math.max(1, Math.ceil(Math.sqrt(dx * dx + dy * dy) / step));
    const invN = 1 / n;
    const runs: Vec2[][] = [];
    let runCount = 0;
    let sx = 0;
    let sy = 0;
    let ex = 0;
    let ey = 0;
    for (let s = 0; s <= n; s += 1) {
      const t = s * invN;
      const x = ax + dx * t;
      const y = ay + dy * t;
      if (keep(x, y)) {
        if (runCount === 0) {
          sx = x;
          sy = y;
        }
        ex = x;
        ey = y;
        runCount += 1;
      } else if (runCount > 0) {
        if (runCount >= 2) runs.push([roundPt([sx, sy]), roundPt([ex, ey])]);
        runCount = 0;
      }
    }
    if (runCount >= 2) runs.push([roundPt([sx, sy]), roundPt([ex, ey])]);
    return runs;
  }
  const runs: Vec2[][] = [];
  let cur: Vec2[] = [];
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1];
    const b = points[i];
    const ax = a[0];
    const ay = a[1];
    const dx = b[0] - ax;
    const dy = b[1] - ay;
    const n = Math.max(1, Math.ceil(Math.sqrt(dx * dx + dy * dy) / step));
    const invN = 1 / n;
    let segCount = 0;
    let lastX = 0;
    let lastY = 0;
    for (let s = i === 1 ? 0 : 1; s <= n; s += 1) {
      const t = s * invN;
      const x = ax + dx * t;
      const y = ay + dy * t;
      if (keep(x, y)) {
        if (cur.length === 0) {
          cur.push([x, y]);
          segCount = 0;
        } else {
          lastX = x;
          lastY = y;
          segCount += 1;
        }
      } else {
        if (segCount > 0) {
          cur.push([lastX, lastY]);
          segCount = 0;
        }
        if (cur.length >= 2) runs.push(cur);
        cur = [];
      }
    }
    if (segCount > 0) {
      cur.push([lastX, lastY]);
    }
  }
  if (cur.length >= 2) runs.push(cur);
  return runs.map((r) => simplifyRdp(r, 0.05).map(roundPt));
}


export function estimateRibbonHalfWidths(wf: StreetWaterFeature): number[] {
  const cl = wf.centerline ?? [];
  const open = stripClosingDuplicate(wf.polygon);
  return cl.map((p) => minDistToOpenRing(p[0], p[1], open));
}

export function closestPointOnSeg(p: Vec2, s0: Vec2, s1: Vec2): Vec2 {
  const dx = s1[0] - s0[0];
  const dy = s1[1] - s0[1];
  const l2 = dx * dx + dy * dy;
  if (l2 <= 1e-12) return s0;
  const t = clamp(((p[0] - s0[0]) * dx + (p[1] - s0[1]) * dy) / l2, 0, 1);
  return [s0[0] + dx * t, s0[1] + dy * t];
}

export function segSegClosestPair(a: Vec2, b: Vec2, c: Vec2, d: Vec2): { d: number; p: Vec2; q: Vec2 } {
  const x = properCrossPoint(a, b, c, d);
  if (x) return { d: 0, p: x, q: x };
  let best = { d: Infinity, p: a, q: c };
  const q1 = closestPointOnSeg(a, c, d);
  const d1 = dist(a, q1);
  if (d1 < best.d) best = { d: d1, p: a, q: q1 };
  const q2 = closestPointOnSeg(b, c, d);
  const d2 = dist(b, q2);
  if (d2 < best.d) best = { d: d2, p: b, q: q2 };
  const p3 = closestPointOnSeg(c, a, b);
  const d3 = dist(c, p3);
  if (d3 < best.d) best = { d: d3, p: p3, q: c };
  const p4 = closestPointOnSeg(d, a, b);
  const d4 = dist(d, p4);
  if (d4 < best.d) best = { d: d4, p: p4, q: d };
  return best;
}

/** Inserts wall vertices at ±offset1 & ±offset2 arc-length around every gate lying on the polyline in ONE pass. */
export function densifyLineAroundPointsMulti(
  line: readonly Vec2[],
  pts: readonly Vec2[],
  offset1: number,
  offset2: number,
): Vec2[] {
  const n = line.length;
  if (n < 2 || pts.length === 0) return line.slice();
  const cum = new Float64Array(n);
  const segLen = new Float64Array(n);
  let lMinX = line[0][0];
  let lMaxX = lMinX;
  let lMinY = line[0][1];
  let lMaxY = lMinY;
  for (let i = 1; i < n; i += 1) {
    const a = line[i - 1];
    const b = line[i];
    const bx = b[0];
    const by = b[1];
    if (bx < lMinX) lMinX = bx;
    else if (bx > lMaxX) lMaxX = bx;
    if (by < lMinY) lMinY = by;
    else if (by > lMaxY) lMaxY = by;
    const dx = bx - a[0];
    const dy = by - a[1];
    const sl = Math.sqrt(dx * dx + dy * dy);
    segLen[i] = sl;
    cum[i] = cum[i - 1] + sl;
  }
  const total = cum[n - 1];
  const inserts: number[] = [];
  const limSq = 1.44; // 1.2 * 1.2
  for (let pi = 0; pi < pts.length; pi += 1) {
    const p = pts[pi];
    const px = p[0];
    const py = p[1];
    if (px < lMinX - 1.25 || px > lMaxX + 1.25 || py < lMinY - 1.25 || py > lMaxY + 1.25) continue;
    let bestDSq = limSq;
    let bestS = -1;
    for (let i = 1; i < n; i += 1) {
      const a = line[i - 1];
      const b = line[i];
      const ax = a[0];
      const bx = b[0];
      if (px < (ax < bx ? ax : bx) - 1.25 || px > (ax > bx ? ax : bx) + 1.25) continue;
      const ay = a[1];
      const by = b[1];
      if (py < (ay < by ? ay : by) - 1.25 || py > (ay > by ? ay : by) + 1.25) continue;
      const dx = bx - ax;
      const dy = by - ay;
      const l2 = dx * dx + dy * dy;
      let t = l2 > 1e-12 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
      const ex = ax + dx * t - px;
      const ey = ay + dy * t - py;
      const dSq = ex * ex + ey * ey;
      if (dSq < bestDSq) {
        bestDSq = dSq;
        bestS = cum[i - 1] + segLen[i] * t;
      }
    }
    if (bestS < 0) continue;
    const s0 = bestS - offset2;
    const s1 = bestS - offset1;
    const s2 = bestS + offset1;
    const s3 = bestS + offset2;
    if (s0 > 0.3 && s0 < total - 0.3) inserts.push(s0);
    if (s1 > 0.3 && s1 < total - 0.3) inserts.push(s1);
    if (s2 > 0.3 && s2 < total - 0.3) inserts.push(s2);
    if (s3 > 0.3 && s3 < total - 0.3) inserts.push(s3);
  }
  if (inserts.length === 0) return line.slice();
  inserts.sort((x, y) => x - y);
  const out: Vec2[] = [line[0]];
  let ii = 0;
  for (let i = 1; i < n; i += 1) {
    const cPrev = cum[i - 1];
    const cCur = cum[i];
    const a = line[i - 1];
    const b = line[i];
    while (ii < inserts.length && inserts[ii] < cCur) {
      const s = inserts[ii];
      ii += 1;
      if (s - cPrev < 0.3 || cCur - s < 0.3) continue;
      const t = (s - cPrev) / Math.max(1e-9, cCur - cPrev);
      const np: Vec2 = [r2(a[0] + (b[0] - a[0]) * t), r2(a[1] + (b[1] - a[1]) * t)];
      const prev = out[out.length - 1];
      const dxp = np[0] - prev[0];
      const dyp = np[1] - prev[1];
      if (dxp * dxp + dyp * dyp > 0.0625) out.push(np);
    }
    out.push(b);
  }
  return out;
}

