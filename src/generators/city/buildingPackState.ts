/**
 * World Map Studio — Organic City Engine: Step 6b — Shared Zero-Allocation Building Packer Scratch Pool & Commit Kernels
 * (`src/generators/city/buildingPackState.ts`)
 *
 * Pure TypeScript — ZERO React, ZERO DOM, ZERO browser globals.
 */

import type {
  CityLandmarkRingHint,
  CityUrbanZoneArchetype,
  StreetBlockKind,
  StreetBuildingFootprint,
} from '../../schema/engine-contract';
import type { Vec2 } from '../../schema/types';
import { dist, polygonCentroid } from '../../engine/geometry';
import type { Prng } from '../../engine/prng';
import {
  EMPTY_POLY,
  normalizeAngle,
  r2,
  ROOF_PALETTES_BY_ZONE,
} from './shared';
import {
  type BBox4,
  bboxGap4,
  hasCleanRoundedMinEdge,
  makeFlatPolyCache,
  obbCloserThan,
  pointInOpenPolyXY,
  type PolyCache,
  polyPolyCloserThan,
  polyPolylineCloserThan,
  polySegCloserThan,
  signedArea,
} from './geometry';
import { isSimplePoly, polyHitsWater } from './polylineOps';
import {
  type BlockClearScope,
  type BuildingCtx,
  buildingIsClear,
  isPolyStreetFronted,
  type UrbanFrontRoadSeg,
  ZONE_PROFILES,
} from './buildingContext';

const DUMMY_PACK_POLY_CACHE: PolyCache = makeFlatPolyCache(EMPTY_POLY, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5);

export let plCap = 256;

export let plMinX = new Float64Array(plCap);

export let plMaxX = new Float64Array(plCap);

export let plMinY = new Float64Array(plCap);

export let plMaxY = new Float64Array(plCap);

export let plCx = new Float64Array(plCap);

export let plCy = new Float64Array(plCap);

let plRad = new Float64Array(plCap);

export let plUx = new Float64Array(plCap);

export let plUy = new Float64Array(plCap);

export let plHw = new Float64Array(plCap);

export let plHd = new Float64Array(plCap);

export let plPoly: Vec2[][] = new Array<Vec2[]>(plCap);

export let eoU = new Float64Array(plCap);

export let eoV = new Float64Array(plCap);

export let eoUx = new Float64Array(plCap);

export let eoUy = new Float64Array(plCap);

export let eoAbsUx = new Float64Array(plCap);

export let eoAbsUy = new Float64Array(plCap);

export let eoBW = new Float64Array(plCap);

export let eoBD = new Float64Array(plCap);

export let eoHU = new Float64Array(plCap);

export let eoHV = new Float64Array(plCap);

export const fcLocalU = new Float64Array(36);

export const fcLocalV = new Float64Array(36);

export const fcEVLo = new Float64Array(36);

export const fcEVHi = new Float64Array(36);

export const fcEV0 = new Float64Array(36);

export const fcEU0 = new Float64Array(36);

export const fcESlope = new Float64Array(36);

export const packCandBB: BBox4 = { minX: 0, minY: 0, maxX: 0, maxY: 0 };

export const packScratchQuad: [Vec2, Vec2, Vec2, Vec2] = [
  [0, 0],
  [0, 0],
  [0, 0],
  [0, 0],
];

const packObbCheckQuad: [Vec2, Vec2, Vec2, Vec2] = [
  [0, 0],
  [0, 0],
  [0, 0],
  [0, 0],
];

export const packLocalWalls: BuildingCtx['walls'] = [];

export const packLocalLandmarks: BuildingCtx['landmarks'] = [];

export const packLocalRoads: BuildingCtx['roads'] = [];

export const packLocalUrbanRoads: UrbanFrontRoadSeg[] = [];

export const packClearScope: BlockClearScope = {
  skipWater: true,
  walls: packLocalWalls,
  skipMoat: true,
  landmarks: packLocalLandmarks,
  roads: packLocalRoads,
};

export interface RingEdge {
  a: Vec2;
  b: Vec2;
  len: number;
  tx: number;
  ty: number;
  nx: number;
  ny: number;
}

export interface PackBlockState {
  historicFrontage?: boolean;
  blkId: string;
  blkKind: StreetBlockKind;
  role: CityLandmarkRingHint;
  isSuburb: boolean;
  isImperial: boolean;
  isOuterRes: boolean;
  zone: CityUrbanZoneArchetype;
  prof: (typeof ZONE_PROFILES)[CityUrbanZoneArchetype];
  dn: number;
  mpu: number;
  invMpu: number;
  rng: Prng;
  ctx: BuildingCtx;
  clearScope: BlockClearScope;
  scopeHasObstacles: boolean;
  localUrbanRoads: UrbanFrontRoadSeg[];
  Fc: PolyCache;
  fcOpen: Vec2[];
  fcConvex: boolean;
  hasCourt: boolean;
  court: Vec2[];
  courtMinX: number;
  courtMaxX: number;
  courtMinY: number;
  courtMaxY: number;
  palette: readonly string[];
  out: StreetBuildingFootprint[];
  placedLen: number;
  coveredArea: number;
  blockArea: number;
  effCap: number;
  cap: number;
  idPrefix: string;
  minGap: number;
  gapLo: number;
  gapHi: number;
  depthScale: number;
  targetCov: number;
  blockMinEdgeRoadD: number;
}

export const sharedPackState: PackBlockState = {
  blkId: '',
  blkKind: 'residential',
  role: 'outer',
  isSuburb: false,
  isImperial: false,
  isOuterRes: false,
  zone: 'residential_middle',
  prof: ZONE_PROFILES.residential_middle,
  dn: 0.5,
  mpu: 5.5,
  invMpu: 0.2,
  rng: null as unknown as Prng,
  ctx: null as unknown as BuildingCtx,
  clearScope: packClearScope,
  scopeHasObstacles: false,
  localUrbanRoads: packLocalUrbanRoads,
  Fc: DUMMY_PACK_POLY_CACHE,
  fcOpen: EMPTY_POLY,
  fcConvex: true,
  hasCourt: false,
  court: EMPTY_POLY,
  courtMinX: 0.5,
  courtMaxX: 0.5,
  courtMinY: 0.5,
  courtMaxY: 0.5,
  palette: ROOF_PALETTES_BY_ZONE.residential_middle,
  out: [],
  placedLen: 0,
  coveredArea: 0.5,
  blockArea: 0.5,
  effCap: 0,
  cap: 0,
  idPrefix: 'fb',
  minGap: 0.5,
  gapLo: 0.5,
  gapHi: 0.5,
  depthScale: 0.5,
  targetCov: 0.5,
  blockMinEdgeRoadD: 0.5,
};

export let lastBestUrbanIdx = -1;

export function minUrbanRoadDistFast(px: number, py: number, localUrbanRoads: readonly UrbanFrontRoadSeg[]): number {
  const n = localUrbanRoads.length;
  let bestEdge = Infinity;
  let bestIdx = -1;
  const hint = lastBestUrbanIdx;
  if (hint >= 0 && hint < n) {
    const rh = localUrbanRoads[hint];
    const hax = rh.ax;
    const hay = rh.ay;
    const hdx = rh.dx;
    const hdy = rh.dy;
    const hl2 = rh.l2;
    let hu = hl2 > 1e-12 ? ((px - hax) * hdx + (py - hay) * hdy) / hl2 : 0;
    if (hu < 0) hu = 0;
    else if (hu > 1) hu = 1;
    const hqx = px - (hax + hdx * hu);
    const hqy = py - (hay + hdy * hu);
    const dh = Math.sqrt(hqx * hqx + hqy * hqy);
    const edh = dh > rh.halfW ? dh - rh.halfW : 0;
    bestEdge = edh;
    bestIdx = hint;
    if (edh === 0) return 0;
  }
  for (let i = 0; i < n; i += 1) {
    if (i === hint) continue;
    const r = localUrbanRoads[i];
    const hw = r.halfW;
    const cap = bestEdge + hw;
    if (px < r.minX - cap || px > r.maxX + cap || py < r.minY - cap || py > r.maxY + cap) {
      continue;
    }
    const rax = r.ax;
    const ray = r.ay;
    const rdx = r.dx;
    const rdy = r.dy;
    const rl2 = r.l2;
    let ru = rl2 > 1e-12 ? ((px - rax) * rdx + (py - ray) * rdy) / rl2 : 0;
    if (ru < 0) ru = 0;
    else if (ru > 1) ru = 1;
    const rqx = px - (rax + rdx * ru);
    const rqy = py - (ray + rdy * ru);
    const d2 = rqx * rqx + rqy * rqy;
    if (d2 >= cap * cap) continue;
    const d = Math.sqrt(d2);
    const ed = d > hw ? d - hw : 0;
    if (ed < bestEdge) {
      bestEdge = ed;
      bestIdx = i;
      if (ed === 0) {
        lastBestUrbanIdx = i;
        return 0;
      }
    }
  }
  lastBestUrbanIdx = bestIdx;
  return bestEdge;
}

export function collectUrbanRoadsAtPad(
  blkBox: BBox4,
  pad: number,
  stpVal: number,
  ctx: BuildingCtx,
  out: UrbanFrontRoadSeg[],
): void {
  const ug = ctx.urbanRoadGrid;
  const uMaxC = ug.cols - 1;
  const uMaxR = ug.rows - 1;
  const uInv = ug.invCell;
  const uCols = ug.cols;
  const uCells = ug.cells;
  const uf0 = (blkBox.minX - pad) * uInv;
  const uf1 = (blkBox.maxX + pad) * uInv;
  const uy0 = (blkBox.minY - pad) * uInv;
  const uy1 = (blkBox.maxY + pad) * uInv;
  const uc0 = uf0 <= 0 ? 0 : uf0 >= uMaxC ? uMaxC : uf0 | 0;
  const uc1 = uf1 <= 0 ? 0 : uf1 >= uMaxC ? uMaxC : uf1 | 0;
  const ur0 = uy0 <= 0 ? 0 : uy0 >= uMaxR ? uMaxR : uy0 | 0;
  const ur1 = uy1 <= 0 ? 0 : uy1 >= uMaxR ? uMaxR : uy1 | 0;
  const bMinX = blkBox.minX;
  const bMaxX = blkBox.maxX;
  const bMinY = blkBox.minY;
  const bMaxY = blkBox.maxY;
  const visitU = ctx.visitU;
  const urbanRoads = ctx.urbanRoads;
  for (let gr = ur0; gr <= ur1; gr += 1) {
    const rowOff = gr * uCols;
    for (let gc = uc0; gc <= uc1; gc += 1) {
      const bucket = uCells[rowOff + gc];
      if (!bucket) continue;
      for (let k = 0; k < bucket.length; k += 1) {
        const idx = bucket[k];
        if (visitU[idx] === stpVal) continue;
        visitU[idx] = stpVal;
        const r = urbanRoads[idx];
        const reach = pad + r.halfW;
        if (bMaxX + reach < r.minX || bMinX - reach > r.maxX || bMaxY + reach < r.minY || bMinY - reach > r.maxY) {
          continue;
        }
        out.push(r);
      }
    }
  }
}

export function extractRingEdges(ring: readonly Vec2[]): RingEdge[] {
  const orient = signedArea(ring) >= 0 ? 1 : -1;
  const n = ring.length;
  const res: RingEdge[] = [];
  for (let i = 0; i < n; i += 1) {
    const a = ring[i];
    const b = ring[i + 1 < n ? i + 1 : 0];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.sqrt(dx * dx + dy * dy);
    if (len < 1e-6) continue;
    const invL = 1 / len;
    const tx = dx * invL;
    const ty = dy * invL;
    res.push({ a, b, len, tx, ty, nx: -ty * orient, ny: tx * orient });
  }
  return res;
}

export function writePackRectScratch(cx: number, cy: number, hw: number, hd: number, angle: number): void {
  const cs = Math.cos(angle);
  const sn = Math.sin(angle);
  const wx = cs * hw;
  const wy = sn * hw;
  const hx = -sn * hd;
  const hy = cs * hd;
  packScratchQuad[0][0] = cx - wx - hx;
  packScratchQuad[0][1] = cy - wy - hy;
  packScratchQuad[1][0] = cx + wx - hx;
  packScratchQuad[1][1] = cy + wy - hy;
  packScratchQuad[2][0] = cx + wx + hx;
  packScratchQuad[2][1] = cy + wy + hy;
  packScratchQuad[3][0] = cx - wx + hx;
  packScratchQuad[3][1] = cy - wy + hy;
}

function pickPackHeightTier(isSuburb: boolean, prof: (typeof ZONE_PROFILES)[CityUrbanZoneArchetype], rng: Prng, kind: StreetBlockKind): 1 | 2 | 3 {
  if (isSuburb) return 1;
  const u = rng.next();
  if (kind === 'core' && u < prof.tier3Prob + 0.15) return 3;
  if (u < prof.tier3Prob) return 3;
  if (u < prof.tier2Prob) return 2;
  return 1;
}

function packPerimeterCheckNonObb(
  placedLen: number,
  minGap: number,
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
): boolean {
  for (let i = 0; i < placedLen; i += 1) {
    if (plHw[i] > 0) continue;
    if (
      minX - plMaxX[i] >= minGap ||
      plMinX[i] - maxX >= minGap ||
      minY - plMaxY[i] >= minGap ||
      plMinY[i] - maxY >= minGap
    ) {
      continue;
    }
    if (polyPolyCloserThan(packScratchQuad, plPoly[i], minGap)) return true;
  }
  return false;
}

function packPerimeterHitsCourt(
  st: PackBlockState,
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
  cx: number,
  cy: number,
): boolean {
  const cMinX = st.courtMinX;
  const cMaxX = st.courtMaxX;
  const cMinY = st.courtMinY;
  const cMaxY = st.courtMaxY;
  if (maxX < cMinX || minX > cMaxX || maxY < cMinY || minY > cMaxY) return false;
  const court = st.court;
  // Check back corners (q2, q3) & centroid FIRST — those poke into the interior courtyard!
  const q2x = packScratchQuad[2][0];
  const q2y = packScratchQuad[2][1];
  if (q2x >= cMinX && q2x <= cMaxX && q2y >= cMinY && q2y <= cMaxY && pointInOpenPolyXY(q2x, q2y, court)) return true;
  const q3x = packScratchQuad[3][0];
  const q3y = packScratchQuad[3][1];
  if (q3x >= cMinX && q3x <= cMaxX && q3y >= cMinY && q3y <= cMaxY && pointInOpenPolyXY(q3x, q3y, court)) return true;
  if (cx >= cMinX && cx <= cMaxX && cy >= cMinY && cy <= cMaxY && pointInOpenPolyXY(cx, cy, court)) return true;
  const q0x = packScratchQuad[0][0];
  const q0y = packScratchQuad[0][1];
  if (q0x >= cMinX && q0x <= cMaxX && q0y >= cMinY && q0y <= cMaxY && pointInOpenPolyXY(q0x, q0y, court)) return true;
  const q1x = packScratchQuad[1][0];
  const q1y = packScratchQuad[1][1];
  return q1x >= cMinX && q1x <= cMaxX && q1y >= cMinY && q1y <= cMaxY && pointInOpenPolyXY(q1x, q1y, court);
}

function packPerimeterCheckClear(
  st: PackBlockState,
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
  cx: number,
  cy: number,
  rad: number,
  eTx: number,
  eTy: number,
  eNx: number,
  eNy: number,
  hw: number,
  hd: number,
): boolean {
  const ctx = st.ctx;
  const scope = st.clearScope;
  if (!scope.skipWater && ctx.waterCaches.length > 0 && polyHitsWater(packScratchQuad, ctx.waterCaches, 1.0)) {
    return false;
  }
  const scopeWalls = scope.walls;
  for (let i = 0; i < scopeWalls.length; i += 1) {
    const w = scopeWalls[i];
    const buf = w.buf;
    if (maxX + buf < w.minX || minX - buf > w.maxX || maxY + buf < w.minY || minY - buf > w.maxY) continue;
    const dax = w.ax - cx;
    const day = w.ay - cy;
    const dbx = w.bx - cx;
    const dby = w.by - cy;
    const va = dax * eNx + day * eNy;
    const vb = dbx * eNx + dby * eNy;
    const limV = hd + buf + 1e-9;
    if ((va <= -limV && vb <= -limV) || (va >= limV && vb >= limV)) continue;
    const ua = dax * eTx + day * eTy;
    const ub = dbx * eTx + dby * eTy;
    const limU = hw + buf + 1e-9;
    if ((ua <= -limU && ub <= -limU) || (ua >= limU && ub >= limU)) continue;
    const need = rad + buf;
    const wl2 = w.l2;
    let wu = wl2 > 1e-12 ? (-dax * w.dx - day * w.dy) / wl2 : 0;
    if (wu < 0) wu = 0;
    else if (wu > 1) wu = 1;
    const wqx = -dax - w.dx * wu;
    const wqy = -day - w.dy * wu;
    if (wqx * wqx + wqy * wqy >= need * need) continue;
    if (polySegCloserThan(packScratchQuad, w.ax, w.ay, w.bx, w.by, buf, minX, minY, maxX, maxY)) return false;
  }
  const lms = scope.landmarks;
  if (lms.length > 0) {
    packCandBB.minX = minX;
    packCandBB.minY = minY;
    packCandBB.maxX = maxX;
    packCandBB.maxY = maxY;
    for (let i = 0; i < lms.length; i += 1) {
      const lm = lms[i];
      const cl = lm.clear;
      if (bboxGap4(packCandBB, lm.box) >= cl + 0.1) continue;
      if (polyPolyCloserThan(packScratchQuad, lm.open, cl)) return false;
    }
  }
  if (!scope.skipMoat) {
    packCandBB.minX = minX;
    packCandBB.minY = minY;
    packCandBB.maxX = maxX;
    packCandBB.maxY = maxY;
    for (let mi = 0; mi < ctx.moats.length; mi += 1) {
      const m = ctx.moats[mi];
      if (bboxGap4(packCandBB, m.box) > 2) continue;
      for (let pi = 0; pi < 4; pi += 1) {
        const p = packScratchQuad[pi];
        if (pointInOpenPolyXY(p[0], p[1], m.outer) && !(m.inner && pointInOpenPolyXY(p[0], p[1], m.inner))) return false;
      }
      if (polyPolylineCloserThan(packScratchQuad, m.outerClosed, 1.5)) return false;
      if (m.innerClosed && polyPolylineCloserThan(packScratchQuad, m.innerClosed, 1.5)) return false;
    }
  }
  const scopeRoads = scope.roads;
  for (let i = 0; i < scopeRoads.length; i += 1) {
    const r = scopeRoads[i];
    const lim = r.half + 0.02;
    if (maxX + lim < r.minX || minX - lim > r.maxX || maxY + lim < r.minY || minY - lim > r.maxY) continue;
    const dax = r.ax - cx;
    const day = r.ay - cy;
    const dbx = r.bx - cx;
    const dby = r.by - cy;
    const va = dax * eNx + day * eNy;
    const vb = dbx * eNx + dby * eNy;
    const limV = hd + lim + 1e-9;
    if ((va <= -limV && vb <= -limV) || (va >= limV && vb >= limV)) continue;
    const ua = dax * eTx + day * eTy;
    const ub = dbx * eTx + dby * eTy;
    const limU = hw + lim + 1e-9;
    if ((ua <= -limU && ub <= -limU) || (ua >= limU && ub >= limU)) continue;
    const need = rad + lim;
    const rl2 = r.l2;
    let ru = rl2 > 1e-12 ? (-dax * r.dx - day * r.dy) / rl2 : 0;
    if (ru < 0) ru = 0;
    else if (ru > 1) ru = 1;
    const rqx = -dax - r.dx * ru;
    const rqy = -day - r.dy * ru;
    if (rqx * rqx + rqy * rqy >= need * need) continue;
    if (polySegCloserThan(packScratchQuad, r.ax, r.ay, r.bx, r.by, lim, minX, minY, maxX, maxY)) return false;
  }
  return true;
}

/** Dedicated monomorphic fast-path committer for perimeter-ring rectangles ONLY (compiles once, 0 deopts!). */
export function packPerimeterCommit(
  st: PackBlockState,
  kind: StreetBlockKind,
  ridgeR2: number,
  ww: number,
  dd: number,
  needFrontCheck: boolean,
  skipCourt: boolean,
  cx: number,
  cy: number,
  extX: number,
  extY: number,
): boolean {
  const polyA = ww * dd;
  if (polyA < 0.75) return false;
  const minE = ww < dd ? ww : dd;
  const maxE = ww > dd ? ww : dd;
  if (minE * st.mpu < 5.0 || maxE > 3.75 * minE) return false;
  const minX = cx - extX;
  const maxX = cx + extX;
  const minY = cy - extY;
  const maxY = cy + extY;
  const hw = ww * 0.5;
  const hd = dd * 0.5;
  const rad = Math.sqrt(hw * hw + hd * hd);
  const placedLen = st.placedLen;
  if (edgePrepRes.hasNonObb && placedLen > 0 && packPerimeterCheckNonObb(placedLen, st.minGap, minX, maxX, minY, maxY)) {
    return false;
  }
  if (st.hasCourt && !skipCourt && packPerimeterHitsCourt(st, minX, maxX, minY, maxY, cx, cy)) {
    return false;
  }
  if (needFrontCheck && !st.isSuburb && st.localUrbanRoads.length > 0) {
    if (
      !isPolyStreetFronted(
        packScratchQuad,
        st.localUrbanRoads,
        st.zone === 'slum_tenement' ? 1.34 : 1.32,
        cx,
        cy,
        minE,
        rad * 2,
      )
    ) {
      return false;
    }
  }
  if (
    st.scopeHasObstacles &&
    !packPerimeterCheckClear(
      st,
      minX,
      maxX,
      minY,
      maxY,
      cx,
      cy,
      rad,
      edgeCtx.eTx,
      edgeCtx.eTy,
      edgeCtx.eNx,
      edgeCtx.eNy,
      hw,
      hd,
    )
  ) {
    return false;
  }
  if (placedLen >= plCap) growPlacedPool(placedLen + 1);
  plMinX[placedLen] = minX;
  plMaxX[placedLen] = maxX;
  plMinY[placedLen] = minY;
  plMaxY[placedLen] = maxY;
  plCx[placedLen] = cx;
  plCy[placedLen] = cy;
  plRad[placedLen] = rad;
  plUx[placedLen] = edgeCtx.eTx;
  plUy[placedLen] = edgeCtx.eTy;
  plHw[placedLen] = hw;
  plHd[placedLen] = hd;
  plPoly[placedLen] = EMPTY_POLY;
  st.placedLen = placedLen + 1;
  st.coveredArea += polyA;
  const q0 = packScratchQuad[0];
  const q1 = packScratchQuad[1];
  const q2 = packScratchQuad[2];
  const q3 = packScratchQuad[3];
  const p0: Vec2 = [Math.round(q0[0] * 100) / 100, Math.round(q0[1] * 100) / 100];
  const closedPoly: Vec2[] = [
    p0,
    [Math.round(q1[0] * 100) / 100, Math.round(q1[1] * 100) / 100],
    [Math.round(q2[0] * 100) / 100, Math.round(q2[1] * 100) / 100],
    [Math.round(q3[0] * 100) / 100, Math.round(q3[1] * 100) / 100],
    p0,
  ];
  const palette = st.palette;
  const rng = st.rng;
  const roofColor = palette[rng.nextInt(0, palette.length - 1)];
  let heightTier: 1 | 2 | 3 = 1;
  if (!st.isSuburb) {
    const prof = st.prof;
    const u = rng.next();
    if (kind === 'core' && u < prof.tier3Prob + 0.15) heightTier = 3;
    else if (u < prof.tier3Prob) heightTier = 3;
    else if (u < prof.tier2Prob) heightTier = 2;
  }
  st.out.push({
    id: `${st.idPrefix}-${st.blkId}-${st.out.length}`,
    polygon: closedPoly,
    kind,
    roofColor,
    heightTier,
    ringRole: st.role,
    ridgeAngle: ridgeR2,
    zoneArchetype: st.zone,
  });
  return true;
}

/** General committer for noble U/L manors, corner L-compounds, Pass 3 infill, and hollow fallbacks. */
export function packGeneralCommit(
  st: PackBlockState,
  poly: Vec2[],
  kind: StreetBlockKind,
  ridge: number,
  skipSimple = false,
  placedLimit = -1,
  knownW = 0,
  knownD = 0,
  requireFronted = true,
  rectUx = 0,
  rectUy = 0,
): boolean {
  const nPoly = poly.length;
  let minX = poly[0][0];
  let maxX = minX;
  let minY = poly[0][1];
  let maxY = minY;
  for (let i = 1; i < nPoly; i += 1) {
    const px = poly[i][0];
    const py = poly[i][1];
    if (px < minX) minX = px;
    else if (px > maxX) maxX = px;
    if (py < minY) minY = py;
    else if (py > maxY) maxY = py;
  }
  const Fc = st.Fc;
  if (minX < Fc.minX || maxX > Fc.maxX || minY < Fc.minY || maxY > Fc.maxY) return false;
  if (!skipSimple && !isSimplePoly(poly)) return false;
  if (!hasCleanRoundedMinEdge(poly, 2.62 * st.invMpu)) return false;
  if (!st.isImperial && kind === 'residential') {
    const maxEdgeSq = (35.4 * st.invMpu) * (35.4 * st.invMpu);
    for (let ei = 0; ei < nPoly; ei += 1) {
      const pa = poly[ei];
      const pb = poly[ei + 1 < nPoly ? ei + 1 : 0];
      const dx = pb[0] - pa[0];
      const dy = pb[1] - pa[1];
      if (dx * dx + dy * dy > maxEdgeSq) return false;
    }
  }
  let polyA: number;
  let hw = 0;
  let hd = 0;
  let ux = rectUx;
  let uy = rectUy;
  let minSide = 0;
  if (knownW > 0 && knownD > 0) {
    polyA = knownW * knownD;
    if (polyA < 0.75) return false;
    const minE = knownW < knownD ? knownW : knownD;
    const maxE = knownW > knownD ? knownW : knownD;
    if (minE * st.mpu < 5.0 || maxE / Math.max(1e-4, minE) > 3.75) return false;
    minSide = minE;
    hw = knownW * 0.5;
    hd = knownD * 0.5;
    if (ux === 0 && uy === 0 && nPoly === 4) {
      const ex = poly[1][0] - poly[0][0];
      const ey = poly[1][1] - poly[0][1];
      const el = Math.hypot(ex, ey);
      if (el > 1e-6) {
        ux = ex / el;
        uy = ey / el;
      }
    }
  } else {
    polyA = Math.abs(signedArea(poly));
    if (polyA < 0.75) return false;
    if (nPoly === 4) {
      const ew = dist(poly[0], poly[1]);
      const eh = dist(poly[1], poly[2]);
      const minE = ew < eh ? ew : eh;
      const maxE = ew > eh ? ew : eh;
      if (minE * st.mpu < 5.0 || maxE / Math.max(1e-4, minE) > 3.75) return false;
      minSide = minE;
    }
  }
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const hasObb = nPoly === 4 && hw > 0 && hd > 0 && (ux !== 0 || uy !== 0);
  const rad = hasObb
    ? Math.sqrt(hw * hw + hd * hd)
    : Math.sqrt((maxX - cx) * (maxX - cx) + (maxY - cy) * (maxY - cy));
  const placedLen = st.placedLen;
  const pLim = placedLimit >= 0 && placedLimit < placedLen ? placedLimit : placedLen;
  const minGap = st.minGap;
  for (let i = 0; i < pLim; i += 1) {
    if (
      minX - plMaxX[i] >= minGap ||
      plMinX[i] - maxX >= minGap ||
      minY - plMaxY[i] >= minGap ||
      plMinY[i] - maxY >= minGap
    ) {
      continue;
    }
    const ddx = cx - plCx[i];
    const ddy = cy - plCy[i];
    const rSum = rad + plRad[i] + minGap;
    if (ddx * ddx + ddy * ddy >= rSum * rSum) continue;
    if (hasObb && plHw[i] > 0) {
      if (obbCloserThan(cx, cy, ux, uy, hw, hd, plCx[i], plCy[i], plUx[i], plUy[i], plHw[i], plHd[i], minGap)) {
        return false;
      }
    } else {
      let otherPoly = plPoly[i];
      if (otherPoly.length < 3 && plHw[i] > 0) {
        const ocx = plCx[i];
        const ocy = plCy[i];
        const owx = plUx[i] * plHw[i];
        const owy = plUy[i] * plHw[i];
        const ohx = -plUy[i] * plHd[i];
        const ohy = plUx[i] * plHd[i];
        packObbCheckQuad[0][0] = ocx - owx - ohx;
        packObbCheckQuad[0][1] = ocy - owy - ohy;
        packObbCheckQuad[1][0] = ocx + owx - ohx;
        packObbCheckQuad[1][1] = ocy + owy - ohy;
        packObbCheckQuad[2][0] = ocx + owx + ohx;
        packObbCheckQuad[2][1] = ocy + owy + ohy;
        packObbCheckQuad[3][0] = ocx - owx + ohx;
        packObbCheckQuad[3][1] = ocy - owy + ohy;
        otherPoly = packObbCheckQuad;
      }
      if (polyPolyCloserThan(poly, otherPoly, minGap)) return false;
    }
  }
  const fcOpen = st.fcOpen;
  for (let i = nPoly - 1; i >= 0; i -= 1) {
    if (!pointInOpenPolyXY(poly[i][0], poly[i][1], fcOpen)) return false;
  }
  if (st.hasCourt && !(maxX < st.courtMinX || minX > st.courtMaxX || maxY < st.courtMinY || minY > st.courtMaxY)) {
    const court = st.court;
    for (let i = 0; i < nPoly; i += 1) {
      const px = poly[i][0];
      const py = poly[i][1];
      if (px >= st.courtMinX && px <= st.courtMaxX && py >= st.courtMinY && py <= st.courtMaxY && pointInOpenPolyXY(px, py, court)) {
        return false;
      }
    }
    if (hasObb) {
      if (cx >= st.courtMinX && cx <= st.courtMaxX && cy >= st.courtMinY && cy <= st.courtMaxY && pointInOpenPolyXY(cx, cy, court)) {
        return false;
      }
    } else {
      const c = polygonCentroid(poly);
      if (c[0] >= st.courtMinX && c[0] <= st.courtMaxX && c[1] >= st.courtMinY && c[1] <= st.courtMaxY && pointInOpenPolyXY(c[0], c[1], court)) {
        return false;
      }
    }
  }
  if (!st.isSuburb && requireFronted && st.localUrbanRoads.length > 0) {
    if (
      !isPolyStreetFronted(
        poly,
        st.localUrbanRoads,
        st.zone === 'slum_tenement' ? 1.34 : 1.32,
        cx,
        cy,
        minSide,
        minSide > 0 ? rad * 2 : 0,
      )
    ) {
      return false;
    }
  }
  if (st.scopeHasObstacles) {
    packCandBB.minX = minX;
    packCandBB.minY = minY;
    packCandBB.maxX = maxX;
    packCandBB.maxY = maxY;
    if (!buildingIsClear(poly, st.ctx, st.clearScope, packCandBB, cx, cy, rad)) return false;
  }
  if (placedLen >= plCap) growPlacedPool(placedLen + 1);
  plMinX[placedLen] = minX;
  plMaxX[placedLen] = maxX;
  plMinY[placedLen] = minY;
  plMaxY[placedLen] = maxY;
  plCx[placedLen] = cx;
  plCy[placedLen] = cy;
  plRad[placedLen] = rad;
  plUx[placedLen] = ux;
  plUy[placedLen] = uy;
  plHw[placedLen] = hasObb ? hw : 0;
  plHd[placedLen] = hasObb ? hd : 0;
  plPoly[placedLen] = hasObb
    ? EMPTY_POLY
    : poly === packScratchQuad
      ? [
          [poly[0][0], poly[0][1]],
          [poly[1][0], poly[1][1]],
          [poly[2][0], poly[2][1]],
          [poly[3][0], poly[3][1]],
        ]
      : poly;
  st.placedLen = placedLen + 1;
  st.coveredArea += polyA;
  const closedPoly: Vec2[] = [];
  for (let i = 0; i < nPoly; i += 1) {
    closedPoly.push([r2(poly[i][0]), r2(poly[i][1])]);
  }
  closedPoly.push(closedPoly[0]);
  const palette = st.palette;
  st.out.push({
    id: `${st.idPrefix}-${st.blkId}-${st.out.length}`,
    polygon: closedPoly,
    kind,
    roofColor: palette[st.rng.nextInt(0, palette.length - 1)],
    heightTier: pickPackHeightTier(st.isSuburb, st.prof, st.rng, kind),
    ringRole: st.role,
    ridgeAngle: r2(normalizeAngle(ridge)),
    zoneArchetype: st.zone,
  });
  return true;
}

/** Monomorphic shared context for edge-level and step-level perimeter packing (eliminates 48-arg stack spills & Smi->double deopts!). */
export const edgeCtx = {
  eTx: 0.5,
  eTy: 0.5,
  eNx: 0.5,
  eNy: 0.5,
  absETx: 0.5,
  absETy: 0.5,
  absENx: 0.5,
  absENy: 0.5,
  edgeRidge0: 0.5,
  edgeRidge1: 0.5,
  p0x: 0.5,
  p0y: 0.5,
  s: 0.5,
  frontOff: 0.5,
  fHi: 0.5,
  wCand0: 0.5,
  wCand1: 0.5,
  wCand2: 0.5,
  nTrials: 0,
  dTrial0: 0.5,
  dTrial1: 0.5,
  dTrial2: 0.5,
  hg: 0.5,
  eoLen: 0,
  eoOtherLen: 0,
  trackPrevSameEdge: false,
  baseRoadOff: 0.5,
  frontFactorSafe: 0.5,
  maxEdgeFactor: 0.5,
  needSFrontGuard: false,
  c0RoadD: 0.5,
  c0BestIdx: 0,
  c0Eave0: 0.5,
  courtMinV: 0.5,
  courtMaxV: 0.5,
  courtMinU: 0.5,
  courtMaxU: 0.5,
  fcEdgeN: 0,
  fcMaxV: 0.5,
  band2MaxV: 0.5,
  dIn0: 0,
  bHi0: 0.5,
  p3x0: 0.5,
  p3y0: 0.5,
  frontTwoFast: false,
  fV00: 0.5,
  fU00: 0.5,
  fSl0: 0.5,
  fV01: 0.5,
  fU01: 0.5,
  fSl1: 0.5,
};

export const edgePrepRes = {
  skip: false,
  edgeRoadD: 0.5,
  eoOtherLen: 0,
  hasNonObb: false,
  edgeHasObstacles: false,
  fcEdgeN: 0,
  courtMinV: 0.5,
};

export function growPlacedPool(needed: number): void {
  const next = Math.max(plCap * 2, needed);
  const growF = (old: Float64Array) => {
    const arr = new Float64Array(next);
    arr.set(old);
    return arr;
  };
  plMinX = growF(plMinX);
  plMaxX = growF(plMaxX);
  plMinY = growF(plMinY);
  plMaxY = growF(plMaxY);
  plCx = growF(plCx);
  plCy = growF(plCy);
  plRad = growF(plRad);
  plUx = growF(plUx);
  plUy = growF(plUy);
  plHw = growF(plHw);
  plHd = growF(plHd);
  eoU = growF(eoU);
  eoV = growF(eoV);
  eoUx = growF(eoUx);
  eoUy = growF(eoUy);
  eoAbsUx = growF(eoAbsUx);
  eoAbsUy = growF(eoAbsUy);
  eoBW = growF(eoBW);
  eoBD = growF(eoBD);
  eoHU = growF(eoHU);
  eoHV = growF(eoHV);
  const nextPoly = new Array<Vec2[]>(next);
  for (let i = 0; i < plCap; i += 1) nextPoly[i] = plPoly[i];
  plPoly = nextPoly;
  plCap = next;
}
