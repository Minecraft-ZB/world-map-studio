/**
 * World Map Studio — Cadastral Parcel Subdivider (`src/generators/city/cityParcelSubdivider.ts`)
 *
 * Pure zero-cycle geometric leaf implementing Vanegas et al. (2012)
 * `subdivOBB` recursive oriented-bounding-box lot subdivision, deep-block
 * mid-block `mews` service-alley extraction, frontage verification,
 * sliver merging, and Burgage-plot rear-depth metadata.
 *
 * ZERO React, ZERO DOM, ZERO Zod, ZERO imports from `./city/*` or `../buildingSynthesizer`.
 */

import type { CityUrbanZoneArchetype, StreetSegment } from '../../schema/engine-contract';
import type { Vec2 } from '../../schema/types';
import { clamp, dist, ensurePositiveWinding, polygonCentroid } from '../../engine/geometry';

export interface ParcelFrontEdge {
  a: Vec2;
  b: Vec2;
  length: number;
  nx: number; // inward unit normal
  ny: number;
  tx: number; // unit tangent along edge a -> b
  ty: number;
}

export interface CityParcel {
  id: string;
  polygon: Vec2[]; // closed CCW ring
  open: Vec2[]; // open CCW ring
  area: number;
  frontEdge: ParcelFrontEdge;
  allFrontEdges: ParcelFrontEdge[];
  rearDepth: number;
  frontageWidth: number;
  isCorner: boolean;
  isSliverMerged: boolean;
  isMicroPlaza: boolean;
  zone: CityUrbanZoneArchetype;
  obbAngle: number;
  obbShort: number;
  obbLong: number;
}

export interface BlockParcelSubdivisionResult {
  parcels: CityParcel[];
  mewsAlleys: StreetSegment[];
  microPlazas: Vec2[][];
  /** Split half-blocks (closed CCW rings) when a mid-block `mews` alley was emitted; otherwise the original block ring. */
  subBlocks: Vec2[][];
}

export interface SubdivBlockToParcelsOptions {
  blockId: string;
  zone: CityUrbanZoneArchetype;
  mpu: number;
  /** External road segments/edges used to determine which edges carry true street frontage. */
  streetEdges?: ReadonlyArray<{ a: Vec2; b: Vec2 }>;
  /** True for noble gardens, parks, plazas, or explicitly protected open courtyards. */
  skipMews?: boolean;
  /** Maximum recursion depth for OBB splitting. */
  maxDepth?: number;
  /** Minimum frontage width in meters for a valid parcel. */
  minFrontageM?: number;
  /** Target parcel depth in meters. */
  targetDepthM?: number;
  /** Optional terrain contour tangent (unit vector) to bias split direction on steep slopes. */
  contourTangent?: Vec2;
}

const ZONE_LOT_DEFAULTS: Record<
  CityUrbanZoneArchetype,
  { minFrontM: number; maxFrontM: number; targetDepthM: number; minAreaM2: number }
> = {
  slum_tenement: { minFrontM: 7.5, maxFrontM: 12.5, targetDepthM: 16.0, minAreaM2: 95 },
  residential_middle: { minFrontM: 9.5, maxFrontM: 16.0, targetDepthM: 21.0, minAreaM2: 160 },
  commercial_bustling: { minFrontM: 11.0, maxFrontM: 19.0, targetDepthM: 25.0, minAreaM2: 220 },
  royal_civic: { minFrontM: 12.5, maxFrontM: 24.0, targetDepthM: 28.0, minAreaM2: 280 },
  workshop_harbor: { minFrontM: 13.0, maxFrontM: 24.0, targetDepthM: 30.0, minAreaM2: 300 },
  noble_wealthy: { minFrontM: 26.0, maxFrontM: 52.0, targetDepthM: 36.0, minAreaM2: 650 },
};

function stripDup(ring: readonly Vec2[]): Vec2[] {
  const n = ring.length;
  if (n >= 2) {
    const f = ring[0];
    const l = ring[n - 1];
    if (Math.abs(f[0] - l[0]) < 1e-6 && Math.abs(f[1] - l[1]) < 1e-6) {
      return ring.slice(0, n - 1);
    }
  }
  return ring.slice();
}

function closePoly(open: readonly Vec2[]): Vec2[] {
  if (open.length === 0) return [];
  const f = open[0];
  const l = open[open.length - 1];
  if (Math.abs(f[0] - l[0]) < 1e-6 && Math.abs(f[1] - l[1]) < 1e-6) {
    return open.slice();
  }
  return [...open, [f[0], f[1]]];
}

function signedArea2(open: readonly Vec2[]): number {
  let s = 0;
  const n = open.length;
  for (let i = 0; i < n; i += 1) {
    const a = open[i];
    const b = open[(i + 1) % n];
    s += a[0] * b[1] - b[0] * a[1];
  }
  return s;
}

function r2(v: number): number {
  return Math.round(v * 100) / 100;
}

function roundPt(p: Vec2): Vec2 {
  return [r2(p[0]), r2(p[1])];
}

/**
 * Computes exact minimum-area Oriented Bounding Box angle & extents using edge-aligned orientations.
 */
export function computeMinAreaObb(open: readonly Vec2[]): {
  angle: number;
  cx: number;
  cy: number;
  uMin: number;
  uMax: number;
  vMin: number;
  vMax: number;
  shortExt: number;
  longExt: number;
  area: number;
} {
  const n = open.length;
  let bestArea = Infinity;
  let best = {
    angle: 0,
    cx: 0,
    cy: 0,
    uMin: 0,
    uMax: 0,
    vMin: 0,
    vMax: 0,
    shortExt: 0,
    longExt: 0,
    area: Infinity,
  };
  for (let i = 0; i < n; i += 1) {
    const a = open[i];
    const b = open[(i + 1) % n];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy);
    if (len < 1e-6) continue;
    const cs = dx / len;
    const sn = dy / len;
    let uMin = Infinity;
    let uMax = -Infinity;
    let vMin = Infinity;
    let vMax = -Infinity;
    for (let k = 0; k < n; k += 1) {
      const px = open[k][0];
      const py = open[k][1];
      const u = px * cs + py * sn;
      const v = -px * sn + py * cs;
      if (u < uMin) uMin = u;
      if (u > uMax) uMax = u;
      if (v < vMin) vMin = v;
      if (v > vMax) vMax = v;
    }
    const uExt = uMax - uMin;
    const vExt = vMax - vMin;
    const area = uExt * vExt;
    if (area < bestArea) {
      bestArea = area;
      const uMid = (uMin + uMax) * 0.5;
      const vMid = (vMin + vMax) * 0.5;
      best = {
        angle: Math.atan2(sn, cs),
        cx: uMid * cs - vMid * sn,
        cy: uMid * sn + vMid * cs,
        uMin,
        uMax,
        vMin,
        vMax,
        shortExt: Math.min(uExt, vExt),
        longExt: Math.max(uExt, vExt),
        area,
      };
    }
  }
  return best;
}

function clipHalfPlane(
  open: readonly Vec2[],
  px: number,
  py: number,
  nx: number,
  ny: number,
): Vec2[] {
  const n = open.length;
  if (n < 3) return [];
  const out: Vec2[] = [];
  let prev = open[n - 1];
  let dPrev = (prev[0] - px) * nx + (prev[1] - py) * ny;
  for (let i = 0; i < n; i += 1) {
    const cur = open[i];
    const dCur = (cur[0] - px) * nx + (cur[1] - py) * ny;
    if (dCur >= -1e-7) {
      if (dPrev < -1e-7) {
        const denom = dPrev - dCur;
        if (Math.abs(denom) > 1e-12) {
          const t = dPrev / denom;
          out.push([prev[0] + (cur[0] - prev[0]) * t, prev[1] + (cur[1] - prev[1]) * t]);
        }
      }
      out.push([cur[0], cur[1]]);
    } else if (dPrev >= -1e-7) {
      const denom = dPrev - dCur;
      if (Math.abs(denom) > 1e-12) {
        const t = dPrev / denom;
        out.push([prev[0] + (cur[0] - prev[0]) * t, prev[1] + (cur[1] - prev[1]) * t]);
      }
    }
    prev = cur;
    dPrev = dCur;
  }
  return out.length >= 3 ? out : [];
}

function splitPolygonByLine(
  open: readonly Vec2[],
  px: number,
  py: number,
  nx: number,
  ny: number,
  gapHalf = 0,
): { left: Vec2[]; right: Vec2[] } {
  const left = clipHalfPlane(open, px + nx * gapHalf, py + ny * gapHalf, nx, ny);
  const right = clipHalfPlane(open, px - nx * gapHalf, py - ny * gapHalf, -nx, -ny);
  return { left, right };
}

function lineChord(open: readonly Vec2[], px: number, py: number, tx: number, ty: number): [Vec2, Vec2] | null {
  const nx = -ty;
  const ny = tx;
  const n = open.length;
  let sMin = Infinity;
  let sMax = -Infinity;
  let pMin: Vec2 | null = null;
  let pMax: Vec2 | null = null;
  for (let i = 0; i < n; i += 1) {
    const a = open[i];
    const b = open[(i + 1) % n];
    const da = (a[0] - px) * nx + (a[1] - py) * ny;
    const db = (b[0] - px) * nx + (b[1] - py) * ny;
    if ((da >= 0 && db < 0) || (da < 0 && db >= 0)) {
      const denom = da - db;
      if (Math.abs(denom) < 1e-12) continue;
      const t = da / denom;
      const ix = a[0] + (b[0] - a[0]) * t;
      const iy = a[1] + (b[1] - a[1]) * t;
      const s = (ix - px) * tx + (iy - py) * ty;
      if (s < sMin) {
        sMin = s;
        pMin = [ix, iy];
      }
      if (s > sMax) {
        sMax = s;
        pMax = [ix, iy];
      }
    }
  }
  if (!pMin || !pMax || sMax - sMin < 1.5) return null;
  return [pMin, pMax];
}

function pointToSegDist(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  if (l2 < 1e-10) return Math.hypot(px - ax, py - ay);
  const t = clamp(((px - ax) * dx + (py - ay) * dy) / l2, 0, 1);
  return Math.hypot(px - (ax + dx * t), py - (ay + dy * t));
}

function extractEdges(openCCW: readonly Vec2[]): ParcelFrontEdge[] {
  const out: ParcelFrontEdge[] = [];
  const n = openCCW.length;
  for (let i = 0; i < n; i += 1) {
    const a = openCCW[i];
    const b = openCCW[(i + 1) % n];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy);
    if (len < 0.25) continue;
    const tx = dx / len;
    const ty = dy / len;
    // CCW polygon -> inward normal is left-hand (-ty, tx)
    out.push({ a, b, length: len, tx, ty, nx: -ty, ny: tx });
  }
  return out;
}

function isEdgeOnBoundary(
  edge: ParcelFrontEdge,
  refEdges: readonly ParcelFrontEdge[],
  tol: number,
): boolean {
  const mx = (edge.a[0] + edge.b[0]) * 0.5;
  const my = (edge.a[1] + edge.b[1]) * 0.5;
  for (let i = 0; i < refEdges.length; i += 1) {
    const r = refEdges[i];
    if (pointToSegDist(mx, my, r.a[0], r.a[1], r.b[0], r.b[1]) <= tol) {
      return true;
    }
  }
  return false;
}

function isSliverPoly(open: readonly Vec2[], obb: ReturnType<typeof computeMinAreaObb>, minFrontU: number): boolean {
  const area = Math.abs(signedArea2(open)) * 0.5;
  if (area < minFrontU * minFrontU * 0.45) return true;
  if (obb.shortExt < minFrontU * 0.55) return true;
  if (obb.shortExt > 1e-4 && obb.longExt / obb.shortExt > 4.6) return true;
  return false;
}

function computeRearDepth(open: readonly Vec2[], front: ParcelFrontEdge): number {
  let maxD = 0;
  for (let i = 0; i < open.length; i += 1) {
    const d = (open[i][0] - front.a[0]) * front.nx + (open[i][1] - front.a[1]) * front.ny;
    if (d > maxD) maxD = d;
  }
  return maxD;
}

function shareEdgeDist(a: readonly Vec2[], b: readonly Vec2[], tol = 0.65): boolean {
  for (let i = 0; i < a.length; i += 1) {
    const a0 = a[i];
    const a1 = a[(i + 1) % a.length];
    const amx = (a0[0] + a1[0]) * 0.5;
    const amy = (a0[1] + a1[1]) * 0.5;
    for (let j = 0; j < b.length; j += 1) {
      const b0 = b[j];
      const b1 = b[(j + 1) % b.length];
      if (pointToSegDist(amx, amy, b0[0], b0[1], b1[0], b1[1]) <= tol) return true;
    }
  }
  return false;
}

/**
 * Computes a clean inset polygon (building setback from parcel edges), returning [] if degenerate.
 */
export function insetParcelForSetback(
  openCCW: readonly Vec2[],
  frontEdge: ParcelFrontEdge,
  frontSetback: number,
  sideSetback: number,
  rearSetback: number,
): Vec2[] {
  let cur = openCCW.slice();
  const edges = extractEdges(openCCW);
  for (let i = 0; i < edges.length; i += 1) {
    const e = edges[i];
    const isFront = Math.hypot(e.a[0] - frontEdge.a[0], e.a[1] - frontEdge.a[1]) < 0.3 &&
      Math.hypot(e.b[0] - frontEdge.b[0], e.b[1] - frontEdge.b[1]) < 0.3;
    const dotF = e.nx * frontEdge.nx + e.ny * frontEdge.ny;
    const d = isFront ? frontSetback : dotF < -0.55 ? rearSetback : sideSetback;
    cur = clipHalfPlane(cur, e.a[0] + e.nx * d, e.a[1] + e.ny * d, e.nx, e.ny);
    if (cur.length < 3) return [];
  }
  return Math.abs(signedArea2(cur)) * 0.5 >= 2.0 ? cur : [];
}

function convexHullCCW(pts: readonly Vec2[]): Vec2[] {
  if (pts.length <= 3) return ensurePositiveWinding(pts.slice());
  const sorted = pts.slice().sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]));
  const cross = (o: Vec2, a: Vec2, b: Vec2): number =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: Vec2[] = [];
  for (const p of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 1e-9) {
      lower.pop();
    }
    lower.push(p);
  }
  const upper: Vec2[] = [];
  for (let i = sorted.length - 1; i >= 0; i -= 1) {
    const p = sorted[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 1e-9) {
      upper.pop();
    }
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  const hull = lower.concat(upper);
  return hull.length >= 3 ? ensurePositiveWinding(hull) : [];
}

/**
 * Vanegas et al. (2012) `subdivOBB` + Burgage-plot parcel subdivider.
 *
 * 1. If block depth > `2.3 * targetLotDepth` (and not protected noble/garden), emits a real
 *    mid-block `mews` service alley (`StreetSegment`) along the block's long axis so every
 *    resulting parcel receives genuine topological street frontage.
 * 2. Recursively splits each sub-block along its OBB axis (rotating the split axis when a
 *    candidate split would starve a child lot of street frontage).
 * 3. Flags or merges acute sliver wedges into neighboring parcels (or promotes isolated slivers
 *    into pocket `microPlazas`).
 */
export function subdivBlockToParcels(
  blockPoly: readonly Vec2[],
  opts: SubdivBlockToParcelsOptions,
): BlockParcelSubdivisionResult {
  const openRaw = ensurePositiveWinding(stripDup(blockPoly));
  if (openRaw.length < 3) return { parcels: [], mewsAlleys: [], microPlazas: [], subBlocks: [] };

  const mpu = Math.max(0.5, opts.mpu);
  const invMpu = 1 / mpu;
  const defaults = ZONE_LOT_DEFAULTS[opts.zone];
  const minFrontU = (opts.minFrontageM ?? defaults.minFrontM) * invMpu;
  const targetDepthU = (opts.targetDepthM ?? defaults.targetDepthM) * invMpu;
  const maxFrontU = defaults.maxFrontM * invMpu;
  const minAreaU2 = defaults.minAreaM2 * invMpu * invMpu;
  const maxDepth = opts.maxDepth ?? 6;

  const blockEdges = extractEdges(openRaw);
  const blockObb = computeMinAreaObb(openRaw);

  // Valid frontage sources = block perimeter edges (plus any caller-supplied street edges)
  const boundaryFrontRefs: ParcelFrontEdge[] = blockEdges.slice();
  if (opts.streetEdges) {
    for (const se of opts.streetEdges) {
      const dx = se.b[0] - se.a[0];
      const dy = se.b[1] - se.a[1];
      const len = Math.hypot(dx, dy);
      if (len < 0.25) continue;
      boundaryFrontRefs.push({
        a: se.a,
        b: se.b,
        length: len,
        tx: dx / len,
        ty: dy / len,
        nx: -dy / len,
        ny: dx / len,
      });
    }
  }

  const mewsAlleys: StreetSegment[] = [];
  let workPolys: Vec2[][] = [openRaw];

  // Step 1: Deep-block real mid-block `mews` service alley (depth > 2.1 * targetLotDepth)
  const canCutMews =
    !opts.skipMews &&
    opts.zone !== 'noble_wealthy' &&
    blockObb.shortExt > targetDepthU * 2.1;

  if (canCutMews) {
    const mewsWidthU = clamp((opts.zone === 'slum_tenement' ? 5.0 : 5.2) * invMpu, 1.0, 2.2);
    let ang = blockObb.angle;
    const cs0 = Math.cos(ang);
    const sn0 = Math.sin(ang);
    let uExt0 = blockObb.uMax - blockObb.uMin;
    let vExt0 = blockObb.vMax - blockObb.vMin;
    // Ensure (tx, ty) runs along the LONG axis so the alley cuts perpendicular to block depth
    if (vExt0 > uExt0) {
      ang += Math.PI * 0.5;
      const tmp = uExt0;
      uExt0 = vExt0;
      vExt0 = tmp;
    }
    void cs0;
    void sn0;
    const tx = Math.cos(ang);
    const ty = Math.sin(ang);
    const nx = -ty;
    const ny = tx;
    const chord = lineChord(openRaw, blockObb.cx, blockObb.cy, tx, ty);
    if (chord && dist(chord[0], chord[1]) >= Math.max(8.0, minFrontU * 1.9)) {
      const { left, right } = splitPolygonByLine(
        openRaw,
        blockObb.cx,
        blockObb.cy,
        nx,
        ny,
        mewsWidthU * 0.5,
      );
      if (
        left.length >= 3 &&
        right.length >= 3 &&
        computeMinAreaObb(left).shortExt >= Math.max(4.8, targetDepthU * 0.85) &&
        computeMinAreaObb(right).shortExt >= Math.max(4.8, targetDepthU * 0.85)
      ) {
        mewsAlleys.push({
          id: `st-mews-${opts.blockId}`,
          kind: 'alley',
          points: [roundPt(chord[0]), roundPt(chord[1])],
          width: r2(mewsWidthU),
        });
        // Add the new mews centerline as a valid frontage edge for all inner parcels!
        const mdx = chord[1][0] - chord[0][0];
        const mdy = chord[1][1] - chord[0][1];
        const mlen = Math.hypot(mdx, mdy);
        if (mlen >= 1.0) {
          boundaryFrontRefs.push({
            a: chord[0],
            b: chord[1],
            length: mlen,
            tx: mdx / mlen,
            ty: mdy / mlen,
            nx: -mdy / mlen,
            ny: mdx / mlen,
          });
        }
        workPolys = [ensurePositiveWinding(left), ensurePositiveWinding(right)];
      }
    }
  }

  // Step 2: Recursive Vanegas 2012 `subdivOBB` with frontage enforcement
  const rawLots: Vec2[][] = [];
  const stack: Array<{ poly: Vec2[]; depth: number }> = workPolys.map((p) => ({ poly: p, depth: 0 }));

  const findFrontEdges = (openCCW: readonly Vec2[]): ParcelFrontEdge[] => {
    const edges = extractEdges(openCCW);
    return edges.filter((e) => isEdgeOnBoundary(e, boundaryFrontRefs, 1.35));
  };

  while (stack.length > 0 && rawLots.length < 96) {
    const cur = stack.pop()!;
    const poly = ensurePositiveWinding(cur.poly);
    const area = Math.abs(signedArea2(poly)) * 0.5;
    if (poly.length < 3 || area < minAreaU2 * 0.35) continue;

    const obb = computeMinAreaObb(poly);
    const fronts = findFrontEdges(poly);
    const needsSplit =
      cur.depth < maxDepth &&
      area > minAreaU2 * 1.9 &&
      (obb.longExt > Math.max(maxFrontU, targetDepthU * 1.35) ||
        (fronts.length === 0 && cur.depth === 0));

    if (!needsSplit) {
      rawLots.push(poly);
      continue;
    }

    // Choose primary OBB split normal (perpendicular to longest axis; optionally nudged toward contour tangent on steep slopes)
    const splitAng = obb.angle;
    const uExt = obb.uMax - obb.uMin;
    const vExt = obb.vMax - obb.vMin;
    let nx = uExt >= vExt ? Math.cos(splitAng) : -Math.sin(splitAng);
    let ny = uExt >= vExt ? Math.sin(splitAng) : Math.cos(splitAng);

    if (opts.contourTangent && cur.depth === 0) {
      const cLen = Math.hypot(opts.contourTangent[0], opts.contourTangent[1]);
      if (cLen > 1e-4) {
        const ctx = opts.contourTangent[0] / cLen;
        const cty = opts.contourTangent[1] / cLen;
        // Blend mildly toward contour-aligned cut only if roughly aligned
        const dot = nx * -cty + ny * ctx;
        if (Math.abs(dot) > 0.78) {
          const sgn = dot >= 0 ? 1 : -1;
          nx = nx * 0.65 + -cty * sgn * 0.35;
          ny = ny * 0.65 + ctx * sgn * 0.35;
          const nl = Math.hypot(nx, ny);
          nx /= nl;
          ny /= nl;
        }
      }
    }

    let chosen = splitPolygonByLine(poly, obb.cx, obb.cy, nx, ny, 0);
    let okL = chosen.left.length >= 3 && Math.abs(signedArea2(chosen.left)) * 0.5 >= minAreaU2 * 0.45;
    let okR = chosen.right.length >= 3 && Math.abs(signedArea2(chosen.right)) * 0.5 >= minAreaU2 * 0.45;
    let frontL = okL ? findFrontEdges(chosen.left).length > 0 : false;
    let frontR = okR ? findFrontEdges(chosen.right).length > 0 : false;

    // Vanegas frontage rule: if either sub-parcel loses street access, rotate split axis by 90°!
    if (!(okL && okR && frontL && frontR)) {
      const altNx = -ny;
      const altNy = nx;
      const alt = splitPolygonByLine(poly, obb.cx, obb.cy, altNx, altNy, 0);
      const aOkL = alt.left.length >= 3 && Math.abs(signedArea2(alt.left)) * 0.5 >= minAreaU2 * 0.45;
      const aOkR = alt.right.length >= 3 && Math.abs(signedArea2(alt.right)) * 0.5 >= minAreaU2 * 0.45;
      const aFrontL = aOkL ? findFrontEdges(alt.left).length > 0 : false;
      const aFrontR = aOkR ? findFrontEdges(alt.right).length > 0 : false;
      if (aOkL && aOkR && aFrontL && aFrontR) {
        chosen = alt;
        okL = true;
        okR = true;
        frontL = true;
        frontR = true;
      }
    }

    if (okL && okR && frontL && frontR) {
      stack.push({ poly: chosen.left, depth: cur.depth + 1 });
      stack.push({ poly: chosen.right, depth: cur.depth + 1 });
    } else {
      rawLots.push(poly);
    }
  }

  // Step 3: Sliver detection & neighbor merging / pocket micro-plaza promotion
  const mergedFlags: boolean[] = rawLots.map(() => false);
  const microPlazas: Vec2[][] = [];
  const finalPolys: Vec2[][] = [];
  const slivers: Vec2[][] = [];

  for (let i = 0; i < rawLots.length; i += 1) {
    const p = rawLots[i];
    const obb = computeMinAreaObb(p);
    if (isSliverPoly(p, obb, minFrontU)) slivers.push(p);
    else finalPolys.push(p);
  }

  for (const sl of slivers) {
    let absorbed = false;
    const sc = polygonCentroid(sl);
    const areaSl = Math.abs(signedArea2(sl)) * 0.5;
    for (let i = 0; i < finalPolys.length; i += 1) {
      if (!shareEdgeDist(sl, finalPolys[i], 0.85)) continue;
      const fc = polygonCentroid(finalPolys[i]);
      if (dist(sc, fc) >= targetDepthU * 1.65) continue;
      const areaI = Math.abs(signedArea2(finalPolys[i])) * 0.5;
      const hull = convexHullCCW([...finalPolys[i], ...sl]);
      if (hull.length >= 3 && hull.length <= 16) {
        const hullArea = Math.abs(signedArea2(hull)) * 0.5;
        // Only merge via convex hull when it stays tight (no concavity bridging or neighbor overlap).
        if (hullArea > 0 && hullArea <= (areaI + areaSl) * 1.12) {
          finalPolys[i] = hull;
          mergedFlags[i] = true;
          absorbed = true;
          break;
        }
      }
    }
    if (!absorbed && areaSl >= 2.0) {
      microPlazas.push(closePoly(sl.map(roundPt)));
    }
  }

  // Step 4: Build typed CityParcel outputs with primary frontEdge, rearDepth & isCorner
  const parcels: CityParcel[] = [];
  for (let i = 0; i < finalPolys.length; i += 1) {
    const open = ensurePositiveWinding(finalPolys[i].map(roundPt));
    const obb = computeMinAreaObb(open);
    const allEdges = extractEdges(open);
    const frontCandidates = allEdges.filter((e) => isEdgeOnBoundary(e, boundaryFrontRefs, 1.35));
    const pool = frontCandidates.length > 0 ? frontCandidates : allEdges;
    if (pool.length === 0) continue;
    pool.sort((a, b) => b.length - a.length);
    const primary = pool[0];
    const hasOrthogonalFront =
      pool.length >= 2 &&
      pool.some((e) => Math.abs(e.tx * primary.tx + e.ty * primary.ty) < 0.72);
    const rearDepth = computeRearDepth(open, primary);
    parcels.push({
      id: `${opts.blockId}-lot-${i}`,
      polygon: closePoly(open),
      open,
      area: r2(Math.abs(signedArea2(open)) * 0.5),
      frontEdge: primary,
      allFrontEdges: frontCandidates,
      rearDepth: r2(rearDepth),
      frontageWidth: r2(primary.length),
      isCorner: hasOrthogonalFront,
      isSliverMerged: Boolean(mergedFlags[i]),
      isMicroPlaza: false,
      zone: opts.zone,
      obbAngle: obb.angle,
      obbShort: r2(obb.shortExt),
      obbLong: r2(obb.longExt),
    });
  }

  return {
    parcels,
    mewsAlleys,
    microPlazas,
    subBlocks: workPolys.map((wp) => closePoly(ensurePositiveWinding(wp.map(roundPt)))),
  };
}
