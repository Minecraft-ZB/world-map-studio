/**
 * World Map Studio — Organic City Engine: Polygon/Polyline Clipping, Splitting, Ribbons, Water/Wall Probes & Street Cutting
 * (`src/generators/city/polylineOps.ts`)
 *
 * Pure TypeScript — ZERO React, ZERO DOM, ZERO browser globals.
 */

import type {
  StreetLayoutScene,
  StreetSegment,
  StreetWallRing,
  StreetWaterFeature,
} from '../../schema/engine-contract';
import type { Vec2 } from '../../schema/types';
import {
  clamp,
  dist,
  ensurePositiveWinding,
  polygonCentroid,
} from '../../engine/geometry';
import {
  closeRing,
  r2,
  roundPt,
  stripClosingDuplicate,
} from './shared';
import {
  bboxOfPts,
  bboxOutsidePolyBands,
  insetConvexPolyFast,
  minDistToOpenRing,
  openRingWithinDist,
  pointInOpenPolyXY,
  pointInPolyCache,
  pointToSegDistSq,
  type PolyCache,
  polyCacheWithinDist,
  polylineWithinDist,
  polyPolylineCloserThan,
  segCrossesSeg,
  signedArea,
} from './geometry';

/** Sutherland-Hodgman clip against half-plane (p - origin) · normal >= 0 */
export function clipPolyByHalfPlane(
  open: readonly Vec2[],
  ox: number,
  oy: number,
  nx: number,
  ny: number,
): Vec2[] {
  const n = open.length;
  if (n < 3) return [];
  const out: Vec2[] = [];
  let cur = open[n - 1];
  let dCur = (cur[0] - ox) * nx + (cur[1] - oy) * ny;
  let curIn = dCur >= 0;
  for (let i = 0; i < n; i += 1) {
    const nxt = open[i];
    const dNxt = (nxt[0] - ox) * nx + (nxt[1] - oy) * ny;
    const nxtIn = dNxt >= 0;
    if (curIn) {
      if (nxtIn) {
        out.push(nxt);
      } else {
        const denom = dCur - dNxt;
        if (denom > 1e-10 || denom < -1e-10) {
          const t = dCur / denom;
          out.push([cur[0] + (nxt[0] - cur[0]) * t, cur[1] + (nxt[1] - cur[1]) * t]);
        }
      }
    } else if (nxtIn) {
      const denom = dCur - dNxt;
      if (denom > 1e-10 || denom < -1e-10) {
        const t = dCur / denom;
        out.push([cur[0] + (nxt[0] - cur[0]) * t, cur[1] + (nxt[1] - cur[1]) * t]);
      }
      out.push(nxt);
    }
    cur = nxt;
    dCur = dNxt;
    curIn = nxtIn;
  }
  return out;
}

export function scaleRingAround(open: readonly Vec2[], cx: number, cy: number, sx: number, sy: number): Vec2[] {
  return open.map(([x, y]) => [cx + (x - cx) * sx, cy + (y - cy) * sy]);
}

export function offsetRadialRing(open: readonly Vec2[], cx: number, cy: number, delta: number): Vec2[] {
  return open.map(([x, y]) => {
    const dx = x - cx;
    const dy = y - cy;
    const len = Math.max(1e-6, Math.hypot(dx, dy));
    const r = Math.max(8, len + delta);
    return [cx + (dx / len) * r, cy + (dy / len) * r];
  });
}

export function polylineLength(line: readonly Vec2[]): number {
  let len = 0;
  for (let i = 1; i < line.length; i += 1) len += dist(line[i - 1], line[i]);
  return len;
}

export function samplePolylineAtT(
  line: readonly Vec2[],
  t: number,
): { point: Vec2; tangent: Vec2; normal: Vec2 } {
  if (line.length < 2) {
    return { point: line[0] ?? [0, 0], tangent: [1, 0], normal: [0, 1] };
  }
  const total = polylineLength(line);
  const target = clamp(t, 0, 1) * total;
  let acc = 0;
  for (let i = 1; i < line.length; i += 1) {
    const a = line[i - 1];
    const b = line[i];
    const seg = dist(a, b);
    if (acc + seg >= target || i === line.length - 1) {
      const lt = seg > 1e-6 ? clamp((target - acc) / seg, 0, 1) : 0;
      const dx = (b[0] - a[0]) / Math.max(1e-6, seg);
      const dy = (b[1] - a[1]) / Math.max(1e-6, seg);
      return {
        point: [a[0] + (b[0] - a[0]) * lt, a[1] + (b[1] - a[1]) * lt],
        tangent: [dx, dy],
        normal: [-dy, dx],
      };
    }
    acc += seg;
  }
  const a = line[line.length - 2];
  const b = line[line.length - 1];
  const seg = Math.max(1e-6, dist(a, b));
  const dx = (b[0] - a[0]) / seg;
  const dy = (b[1] - a[1]) / seg;
  return { point: b, tangent: [dx, dy], normal: [-dy, dx] };
}

export function offsetPolylineVariable(
  line: readonly Vec2[],
  signedOffsets: readonly number[],
): Vec2[] {
  const n = line.length;
  if (n < 2) return line.slice();
  const out: Vec2[] = [];
  for (let i = 0; i < n; i += 1) {
    const prev = line[Math.max(0, i - 1)];
    const next = line[Math.min(n - 1, i + 1)];
    const dx = next[0] - prev[0];
    const dy = next[1] - prev[1];
    const len = Math.max(1e-6, Math.hypot(dx, dy));
    const nx = -dy / len;
    const ny = dx / len;
    const off = signedOffsets[i] ?? signedOffsets[signedOffsets.length - 1] ?? 0;
    out.push([line[i][0] + nx * off, line[i][1] + ny * off]);
  }
  return out;
}

export function buildRibbonPolygon(line: readonly Vec2[], halfWidths: readonly number[]): Vec2[] {
  const n = line.length;
  if (n < 2) return [];
  const left: Vec2[] = [];
  const right: Vec2[] = [];
  for (let i = 0; i < n; i += 1) {
    const prev = line[Math.max(0, i - 1)];
    const next = line[Math.min(n - 1, i + 1)];
    const dx = next[0] - prev[0];
    const dy = next[1] - prev[1];
    const len = Math.max(1e-6, Math.hypot(dx, dy));
    const nx = -dy / len;
    const ny = dx / len;
    const hw = halfWidths[i] ?? halfWidths[halfWidths.length - 1] ?? 10;
    left.push([line[i][0] + nx * hw, line[i][1] + ny * hw]);
    right.push([line[i][0] - nx * hw, line[i][1] - ny * hw]);
  }
  right.reverse();
  return closeRing(ensurePositiveWinding([...left, ...right]));
}

export function makeRectPoly(cx: number, cy: number, hw: number, hh: number, angle = 0): Vec2[] {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return [
    [cx + (-hw * c - -hh * s), cy + (-hw * s + -hh * c)],
    [cx + (hw * c - -hh * s), cy + (hw * s + -hh * c)],
    [cx + (hw * c - hh * s), cy + (hw * s + hh * c)],
    [cx + (-hw * c - hh * s), cy + (-hw * s + hh * c)],
  ];
}

export function polyHitsWater(
  open: readonly Vec2[],
  waters: readonly PolyCache[],
  margin = 0,
): boolean {
  if (waters.length === 0) return false;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < open.length; i += 1) {
    const p = open[i];
    if (p[0] < minX) minX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] > maxY) maxY = p[1];
  }
  for (let w = 0; w < waters.length; w += 1) {
    const wp = waters[w];
    if (bboxOutsidePolyBands(minX, minY, maxX, maxY, margin, wp)) {
      continue;
    }
    for (let i = 0; i < open.length; i += 1) {
      const p = open[i];
      if (pointInPolyCache(p[0], p[1], wp)) return true;
      if (margin > 0 && polyCacheWithinDist(p[0], p[1], wp, margin)) return true;
    }
    const c = polygonCentroid(open);
    if (pointInPolyCache(c[0], c[1], wp)) return true;
    if (margin > 0 && polyCacheWithinDist(c[0], c[1], wp, margin)) return true;
    const bEdges = wp.bandEdges;
    if (bEdges && wp.bandN > 0) {
      const maxI = wp.bandN - 1;
      const f0 = (minX - wp.minX) * wp.bandInvW;
      const f1 = (maxX - wp.minX) * wp.bandInvW;
      const b0 = f0 <= 0 ? 0 : f0 >= maxI ? maxI : f0 | 0;
      const b1 = f1 <= 0 ? 0 : f1 >= maxI ? maxI : f1 | 0;
      const xs = wp.xs!;
      const ys = wp.ys!;
      for (let bi = b0; bi <= b1; bi += 1) {
        const edges = bEdges[bi];
        for (let k = 0; k < edges.length; k += 1) {
          const ei = edges[k];
          const w0x = xs[ei];
          const w1x = xs[ei + 1];
          if ((w0x < minX && w1x < minX) || (w0x > maxX && w1x > maxX)) continue;
          const w0y = ys[ei];
          const w1y = ys[ei + 1];
          if ((w0y < minY && w1y < minY) || (w0y > maxY && w1y > maxY)) continue;
          for (let i = 0; i < open.length; i += 1) {
            const a = open[i];
            const b = open[(i + 1) % open.length];
            if (segCrossesSeg(a[0], a[1], b[0], b[1], w0x, w0y, w1x, w1y)) return true;
          }
        }
      }
    } else {
      for (let i = 0; i < open.length; i += 1) {
        const a = open[i];
        const b = open[(i + 1) % open.length];
        for (let j = 0; j < wp.open.length; j += 1) {
          const w0 = wp.open[j];
          const w1 = wp.open[(j + 1) % wp.open.length];
          if (segCrossesSeg(a[0], a[1], b[0], b[1], w0[0], w0[1], w1[0], w1[1])) return true;
        }
      }
    }
  }
  return false;
}

function pointInAnyWaterZero(px: number, py: number, waters: readonly PolyCache[]): boolean {
  for (let w = 0; w < waters.length; w += 1) {
    const wp = waters[w];
    if (bboxOutsidePolyBands(px, py, px, py, 0, wp)) continue;
    if (pointInPolyCache(px, py, wp)) return true;
  }
  return false;
}

export function pointInAnyWaterMargin(px: number, py: number, waters: readonly PolyCache[], margin: number): boolean {
  for (let w = 0; w < waters.length; w += 1) {
    const wp = waters[w];
    if (bboxOutsidePolyBands(px, py, px, py, margin, wp)) continue;
    if (pointInPolyCache(px, py, wp) || polyCacheWithinDist(px, py, wp, margin)) return true;
  }
  return false;
}

export function pointInAnyWater(px: number, py: number, waters: readonly PolyCache[], margin = 0): boolean {
  if (margin <= 0) return pointInAnyWaterZero(px, py, waters);
  return pointInAnyWaterMargin(px, py, waters, margin);
}

export interface WallSegCache {
  polyline: Vec2[];
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  halfBuffer: number;
}

export function buildWallSegCaches(walls: readonly StreetWallRing[], extraPatrolU: number): WallSegCache[] {
  const out: WallSegCache[] = [];
  const CHUNK = 8;
  for (const wall of walls) {
    const halfBuf = wall.thickness * 0.5 + extraPatrolU;
    const polylines =
      wall.segments && wall.segments.length > 0
        ? wall.segments
        : [closeRing(wall.outerRing)];
    for (const seg of polylines) {
      if (seg.length < 2) continue;
      // Chunk long wall polylines into 8-segment arcs so each cache bbox tightly hugs the wall perimeter!
      const step = seg.length > CHUNK + 2 ? CHUNK : seg.length - 1;
      for (let start = 0; start < seg.length - 1; start += step) {
        const end = Math.min(seg.length, start + step + 1);
        const piece = start === 0 && end === seg.length ? seg : seg.slice(start, end);
        let minX = piece[0][0];
        let maxX = minX;
        let minY = piece[0][1];
        let maxY = minY;
        for (let k = 1; k < piece.length; k += 1) {
          const px = piece[k][0];
          const py = piece[k][1];
          if (px < minX) minX = px;
          else if (px > maxX) maxX = px;
          if (py < minY) minY = py;
          else if (py > maxY) maxY = py;
        }
        out.push({ polyline: piece, minX, minY, maxX, maxY, halfBuffer: halfBuf });
      }
    }
  }
  return out;
}

export function pointNearWallBuffer(
  px: number,
  py: number,
  wallSegs: readonly WallSegCache[],
  extraMargin = 0,
): boolean {
  for (let s = 0; s < wallSegs.length; s += 1) {
    const ws = wallSegs[s];
    const buf = ws.halfBuffer + extraMargin;
    if (px + buf < ws.minX || px - buf > ws.maxX || py + buf < ws.minY || py - buf > ws.maxY) {
      continue;
    }
    if (polylineWithinDist(px, py, ws.polyline, buf)) return true;
  }
  return false;
}

/** Exact erosion for convex polygons (conservative kernel-subset for mildly concave ones). */
export function insetPolygonByHalfPlanes(open: readonly Vec2[], d: number): Vec2[] {
  const n = open.length;
  if (n < 3) return [];
  const orient = signedArea(open) >= 0 ? 1 : -1;
  const fast = insetConvexPolyFast(open, d, orient);
  if (fast) return fast;
  let out: Vec2[] = open.slice();
  for (let i = 0; i < n && out.length >= 3; i += 1) {
    const a = open[i];
    const b = open[(i + 1) % n];
    const ex = b[0] - a[0];
    const ey = b[1] - a[1];
    const l = Math.hypot(ex, ey);
    if (l < 1e-6) continue;
    const nx = (-ey / l) * orient;
    const ny = (ex / l) * orient;
    out = clipPolyByHalfPlane(out, a[0] + nx * d, a[1] + ny * d, nx, ny);
  }
  return out.length >= 3 && Math.abs(signedArea(out)) > 1e-3 ? out : [];
}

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
interface SplitPolyHit {
  s: number;
  k: number;
  e: number;
  te: number;
  p: Vec2;
}

function buildSplitPolygonHalves(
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

function splitPolygonByPolyline(open: readonly Vec2[], line: readonly Vec2[]): [Vec2[], Vec2[]] | null {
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
function rotateClosedLineOutside(closedOpen: readonly Vec2[], poly: readonly Vec2[]): Vec2[] | null {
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

/* -------------------------------------------------------------------------- */
/* 8. Step 5 — Landmarks Claim Whole Dry Parcels FIRST + Named Streets        */
/* -------------------------------------------------------------------------- */

/** Ramer–Douglas–Peucker simplification (keeps endpoints). */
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

/** Removes every non-elevated street portion within `clearance + halfWidth` of a polygon. */
export function cutStreetsAroundPolygon(layout: StreetLayoutScene, poly: readonly Vec2[], clearance: number): void {
  cutStreetsAroundPolygons(layout, [poly], clearance);
}

function cutOneStreetAroundPolys(
  st: StreetSegment,
  pts: readonly Vec2[],
  sMinX: number,
  sMinY: number,
  sMaxX: number,
  sMaxY: number,
  need: number,
  need1: number,
  polys: ReadonlyArray<readonly Vec2[]>,
  pMinX: Float64Array,
  pMinY: Float64Array,
  pMaxX: Float64Array,
  pMaxY: Float64Array,
  out: StreetSegment[],
): void {
  let hitPolys: Array<readonly Vec2[]> | null = null;
  const pn = polys.length;
  for (let pi = 0; pi < pn; pi += 1) {
    if (sMaxX + need1 < pMinX[pi] || sMinX - need1 > pMaxX[pi] || sMaxY + need1 < pMinY[pi] || sMinY - need1 > pMaxY[pi]) continue;
    if (polyPolylineCloserThan(polys[pi], pts, need)) {
      if (!hitPolys) hitPolys = [polys[pi]];
      else hitPolys.push(polys[pi]);
    }
  }
  if (!hitPolys) {
    out.push(st);
    return;
  }
  const hits = hitPolys;
  const req = need + 0.72;
  const runs = splitPolylineByPredicate(
    pts,
    (x, y) => {
      for (let hi = 0; hi < hits.length; hi += 1) {
        const h = hits[hi];
        if (pointInOpenPolyXY(x, y, h) || openRingWithinDist(x, y, h, req)) return false;
      }
      return true;
    },
    0.65,
  );
  let k = 0;
  for (let ri = 0; ri < runs.length; ri += 1) {
    const run = runs[ri];
    if (polylineLength(run) < 6) continue;
    let runClear = true;
    for (let hi = 0; hi < hits.length; hi += 1) {
      if (polyPolylineCloserThan(hits[hi], run, need - 0.05)) {
        runClear = false;
        break;
      }
    }
    if (!runClear) continue;
    out.push({ ...st, id: k === 0 ? st.id : `${st.id}-c${k}`, points: run });
    k += 1;
  }
}

export function cutStreetsAroundPolygons(
  layout: StreetLayoutScene,
  polys: ReadonlyArray<readonly Vec2[]>,
  clearance: number,
): void {
  const pn = polys.length;
  if (pn === 0) return;
  const pMinX = new Float64Array(pn);
  const pMinY = new Float64Array(pn);
  const pMaxX = new Float64Array(pn);
  const pMaxY = new Float64Array(pn);
  let uMinX = Infinity;
  let uMinY = Infinity;
  let uMaxX = -Infinity;
  let uMaxY = -Infinity;
  for (let pi = 0; pi < pn; pi += 1) {
    const pb = bboxOfPts(polys[pi]);
    pMinX[pi] = pb.minX;
    pMinY[pi] = pb.minY;
    pMaxX[pi] = pb.maxX;
    pMaxY[pi] = pb.maxY;
    if (pb.minX < uMinX) uMinX = pb.minX;
    if (pb.minY < uMinY) uMinY = pb.minY;
    if (pb.maxX > uMaxX) uMaxX = pb.maxX;
    if (pb.maxY > uMaxY) uMaxY = pb.maxY;
  }
  const streets = layout.streets;
  const nSt = streets.length;
  const out: StreetSegment[] = [];
  for (let si = 0; si < nSt; si += 1) {
    const st = streets[si];
    const pts = st.points;
    const len = pts.length;
    if (st.elevated || len < 2) {
      out.push(st);
      continue;
    }
    const need = st.width * 0.5 + clearance;
    const need1 = need + 1;
    let sMinX: number;
    let sMaxX: number;
    let sMinY: number;
    let sMaxY: number;
    if (len === 2) {
      const a0 = pts[0][0];
      const a1 = pts[0][1];
      const b0 = pts[1][0];
      const b1 = pts[1][1];
      sMinX = a0 < b0 ? a0 : b0;
      sMaxX = a0 > b0 ? a0 : b0;
      sMinY = a1 < b1 ? a1 : b1;
      sMaxY = a1 > b1 ? a1 : b1;
    } else {
      sMinX = pts[0][0];
      sMaxX = sMinX;
      sMinY = pts[0][1];
      sMaxY = sMinY;
      for (let k = 1; k < len; k += 1) {
        const px = pts[k][0];
        const py = pts[k][1];
        if (px < sMinX) sMinX = px;
        else if (px > sMaxX) sMaxX = px;
        if (py < sMinY) sMinY = py;
        else if (py > sMaxY) sMaxY = py;
      }
    }
    if (sMaxX + need1 < uMinX || sMinX - need1 > uMaxX || sMaxY + need1 < uMinY || sMinY - need1 > uMaxY) {
      out.push(st);
      continue;
    }
    let mayHit = false;
    for (let pi = 0; pi < pn; pi += 1) {
      if (sMaxX + need1 >= pMinX[pi] && sMinX - need1 <= pMaxX[pi] && sMaxY + need1 >= pMinY[pi] && sMinY - need1 <= pMaxY[pi]) {
        mayHit = true;
        break;
      }
    }
    if (!mayHit) {
      out.push(st);
      continue;
    }
    cutOneStreetAroundPolys(st, pts, sMinX, sMinY, sMaxX, sMaxY, need, need1, polys, pMinX, pMinY, pMaxX, pMaxY, out);
  }
  layout.streets = out;
}

export function estimateRibbonHalfWidths(wf: StreetWaterFeature): number[] {
  const cl = wf.centerline ?? [];
  const open = stripClosingDuplicate(wf.polygon);
  return cl.map((p) => minDistToOpenRing(p[0], p[1], open));
}

/** Exact proper-crossing point (strict sign test, identical to the QA contract). */
export function properCrossPoint(a: Vec2, b: Vec2, c: Vec2, d: Vec2): Vec2 | null {
  const abx = b[0] - a[0];
  const aby = b[1] - a[1];
  const d1 = abx * (c[1] - a[1]) - aby * (c[0] - a[0]);
  const d2 = abx * (d[1] - a[1]) - aby * (d[0] - a[0]);
  if (!((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0))) return null;
  const cdx = d[0] - c[0];
  const cdy = d[1] - c[1];
  const d3 = cdx * (a[1] - c[1]) - cdy * (a[0] - c[0]);
  const d4 = cdx * (b[1] - c[1]) - cdy * (b[0] - c[0]);
  if ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0)) {
    const t = d3 / (d3 - d4);
    return [a[0] + abx * t, a[1] + aby * t];
  }
  return null;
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

export function smoothCatmullRomLocal(points: readonly Vec2[], subdivisions = 5): Vec2[] {
  if (points.length <= 2) return points.map((p) => [p[0], p[1]] as Vec2);
  const out: Vec2[] = [[points[0][0], points[0][1]]];
  const n = points.length;
  const steps = Math.max(2, Math.min(8, subdivisions));
  for (let i = 0; i < n - 1; i += 1) {
    const p0 = points[Math.max(0, i - 1)];
    const p1 = points[i];
    const p2 = points[i + 1];
    const p3 = points[Math.min(n - 1, i + 2)];
    for (let s = 1; s <= steps; s += 1) {
      const t = s / steps;
      const t2 = t * t;
      const t3 = t2 * t;
      const x =
        0.5 *
        (2 * p1[0] +
          (-p0[0] + p2[0]) * t +
          (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2 +
          (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * t3);
      const y =
        0.5 *
        (2 * p1[1] +
          (-p0[1] + p2[1]) * t +
          (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2 +
          (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3);
      if (Number.isFinite(x) && Number.isFinite(y)) out.push([x, y]);
    }
  }
  const last = points[n - 1];
  out[out.length - 1] = [last[0], last[1]];
  return out;
}

export function isSimplePoly(poly: readonly Vec2[]): boolean {
  const n = poly.length;
  if (n < 3) return false;
  for (let i = 0; i < n; i += 1) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    if (dist(a, b) < 1e-4) return false;
    for (let j = i + 2; j < n; j += 1) {
      if (i === 0 && j === n - 1) continue;
      if (properCrossPoint(a, b, poly[j], poly[(j + 1) % n]) !== null) return false;
    }
  }
  return Math.abs(signedArea(poly)) > 1e-3;
}
