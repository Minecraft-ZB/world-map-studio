import { synthesizeFineUrbanBuildings as synthesizePatternBuildings } from '../buildingSynthesizer';
/**
 * World Map Studio — Organic City Engine: Step 7 — WeakMap-Cached Megacity Fine Urban Building Synthesizer
 * (`src/generators/city/fineBuildingSynthesizer.ts`)
 *
 * Pure TypeScript — ZERO React, ZERO DOM, ZERO browser globals.
 */

import type {
  CityLandmarkRingHint,
  CityUrbanZoneArchetype,
  FineUrbanBuildingSynthesisResult,
  StreetBlockZone,
  StreetBuildingFootprint,
  StreetLayoutScene,
} from '../../schema/engine-contract';
import { DEFAULT_COORDINATE_HEIGHT, DEFAULT_COORDINATE_WIDTH, type Vec2 } from '../../schema/types';
import { clamp, dist, polygonCentroid } from '../../engine/geometry';
import { fitBuildingLimit, shapeFrontage } from './houseTypes';
import type { Prng } from '../../engine/prng';
import {
  EMPTY_POLY,
  FastXoshiroPrng,
  getSettlementMetersPerUnit,
  normalizeAngle,
  nowHighResMs,
  r2,
  ROOF_PALETTES_BY_ZONE,
  stripClosingDuplicate,
} from './shared';
import {
  type BBox4,
  bboxGap4,
  bboxOfPts,
  bboxOutsidePolyBands,
  buildPolyCache,
  insetConvexPair,
  makeFlatPolyCache,
  pointInOpenPolyXY,
  pointInPolyCache,
  pointToSegDistSq,
  type PolyCache,
  polyCacheWithinDist,
  polyPolyCloserThan,
  polyPolylineCloserThan,
  quadSegCloserThan,
  signedArea,
} from './geometry';
import {
  buildWallSegCaches,
  insetPolygonByHalfPlanes,
  makeRectPoly,
  polyHitsWater,
  type WallSegCache,
} from './polylineOps';
import {
  type BlockClearScope,
  buildBuildingCtx,
  type BuildingCtx,
  buildingCtxCache,
  EMPTY_LANDMARKS,
  EMPTY_WALLS,
  ZONE_PROFILES,
} from './buildingContext';
import {
  packClearScope,
  packLocalLandmarks,
  packLocalRoads,
  packLocalUrbanRoads,
  packLocalWalls,
  sharedPackState,
} from './buildingPackState';
import {
  computeBlockCaps,
  isFillableKind,
  packBlockBuildings,
  packNobleEstateBlock,
} from './buildingSynthesis';
import { buildClusteredTrees, buildMarketStalls } from './urbanEcology';

/* -------------------------------------------------------------------------- */
/* 13. WeakMap-Cached Megacity Building Synthesizer (5,000–15,000 roofs)      */
/* -------------------------------------------------------------------------- */
const fineUrbanBuildingCache = new WeakMap<
  StreetLayoutScene,
  Map<string, FineUrbanBuildingSynthesisResult>
>();

const fineBuildingsByBlock = new WeakMap<FineUrbanBuildingSynthesisResult, Map<string, StreetBuildingFootprint[]>>();

interface ProbeScratch {
  scope: BlockClearScope;
  qWalls: BuildingCtx['walls'];
  qRoads: BuildingCtx['roads'];
  quad: [Vec2, Vec2, Vec2, Vec2];
  bb: BBox4;
  lmMinX: number;
  lmMinY: number;
  lmMaxX: number;
  lmMaxY: number;
  wtrMinX: number;
  wtrMinY: number;
  wtrMaxX: number;
  wtrMaxY: number;
}

function probeQuadIsClearDirect(
  probeQuad: readonly Vec2[],
  probeBB: BBox4,
  cx0: number,
  cy0: number,
  prad: number,
  ctx: BuildingCtx,
  ps: ProbeScratch,
): boolean {
  const pMinX = probeBB.minX;
  const pMaxX = probeBB.maxX;
  const pMinY = probeBB.minY;
  const pMaxY = probeBB.maxY;

  {
    const rg = ctx.roadGrid;
    const rGridCols = rg.cols;
    const rGridMaxC = rGridCols - 1;
    const rGridMaxR = rg.rows - 1;
    const rGridInv = rg.invCell;
    const rGridCells = rg.cells;
    const fx0 = pMinX * rGridInv;
    const fx1 = pMaxX * rGridInv;
    const fy0 = pMinY * rGridInv;
    const fy1 = pMaxY * rGridInv;
    const gc0 = fx0 <= 0 ? 0 : fx0 >= rGridMaxC ? rGridMaxC : fx0 | 0;
    const gc1 = fx1 <= 0 ? 0 : fx1 >= rGridMaxC ? rGridMaxC : fx1 | 0;
    const gr0 = fy0 <= 0 ? 0 : fy0 >= rGridMaxR ? rGridMaxR : fy0 | 0;
    const gr1 = fy1 <= 0 ? 0 : fy1 >= rGridMaxR ? rGridMaxR : fy1 | 0;
    const multiR = gc0 !== gc1 || gr0 !== gr1;
    let rStp = 0;
    if (multiR) {
      ctx.stamp.v += 1;
      rStp = ctx.stamp.v;
    }
    const visitR = ctx.visitR;
    const roads = ctx.roads;
    for (let gr = gr0; gr <= gr1; gr += 1) {
      const rowOff = gr * rGridCols;
      for (let gc = gc0; gc <= gc1; gc += 1) {
        const bucket = rGridCells[rowOff + gc];
        if (!bucket) continue;
        for (let k = 0; k < bucket.length; k += 1) {
          const rIdx = bucket[k];
          if (multiR) {
            if (visitR[rIdx] === rStp) continue;
            visitR[rIdx] = rStp;
          }
          const r = roads[rIdx];
          const lim = r.half + 0.02;
          if (pMaxX + lim < r.box.minX || pMinX - lim > r.box.maxX || pMaxY + lim < r.box.minY || pMinY - lim > r.box.maxY) {
            continue;
          }
          const need = prad + lim;
          if (pointToSegDistSq(cx0, cy0, r.a[0], r.a[1], r.b[0], r.b[1]) >= need * need) continue;
          if (quadSegCloserThan(probeQuad, r.a[0], r.a[1], r.b[0], r.b[1], lim, pMinX, pMinY, pMaxX, pMaxY)) return false;
        }
      }
    }
  }

  if (ctx.walls.length > 0) {
    const wg = ctx.wallGrid;
    const wGridCols = wg.cols;
    const wGridMaxC = wGridCols - 1;
    const wGridMaxR = wg.rows - 1;
    const wGridInv = wg.invCell;
    const wGridCells = wg.cells;
    const wfx0 = pMinX * wGridInv;
    const wfx1 = pMaxX * wGridInv;
    const wfy0 = pMinY * wGridInv;
    const wfy1 = pMaxY * wGridInv;
    const wc0 = wfx0 <= 0 ? 0 : wfx0 >= wGridMaxC ? wGridMaxC : wfx0 | 0;
    const wc1 = wfx1 <= 0 ? 0 : wfx1 >= wGridMaxC ? wGridMaxC : wfx1 | 0;
    const wr0 = wfy0 <= 0 ? 0 : wfy0 >= wGridMaxR ? wGridMaxR : wfy0 | 0;
    const wr1 = wfy1 <= 0 ? 0 : wfy1 >= wGridMaxR ? wGridMaxR : wfy1 | 0;
    const multiW = wc0 !== wc1 || wr0 !== wr1;
    let wStp = 0;
    if (multiW) {
      ctx.stamp.v += 1;
      wStp = ctx.stamp.v;
    }
    const visitW = ctx.visitW;
    const walls = ctx.walls;
    for (let gr = wr0; gr <= wr1; gr += 1) {
      const rowOff = gr * wGridCols;
      for (let gc = wc0; gc <= wc1; gc += 1) {
        const bucket = wGridCells[rowOff + gc];
        if (!bucket) continue;
        for (let k = 0; k < bucket.length; k += 1) {
          const wIdx = bucket[k];
          if (multiW) {
            if (visitW[wIdx] === wStp) continue;
            visitW[wIdx] = wStp;
          }
          const w = walls[wIdx];
          const buf = w.buf;
          if (pMaxX + buf < w.box.minX || pMinX - buf > w.box.maxX || pMaxY + buf < w.box.minY || pMinY - buf > w.box.maxY) {
            continue;
          }
          const need = prad + buf;
          if (pointToSegDistSq(cx0, cy0, w.a[0], w.a[1], w.b[0], w.b[1]) >= need * need) continue;
          if (quadSegCloserThan(probeQuad, w.a[0], w.a[1], w.b[0], w.b[1], buf, pMinX, pMinY, pMaxX, pMaxY)) return false;
        }
      }
    }
  }

  if (
    ctx.waterCaches.length > 0 &&
    pMaxX + 1.2 >= ps.wtrMinX &&
    pMinX - 1.2 <= ps.wtrMaxX &&
    pMaxY + 1.2 >= ps.wtrMinY &&
    pMinY - 1.2 <= ps.wtrMaxY
  ) {
    let nearWater = false;
    for (let wi = 0; wi < ctx.waterCaches.length; wi += 1) {
      const wc = ctx.waterCaches[wi];
      if (!bboxOutsidePolyBands(pMinX, pMinY, pMaxX, pMaxY, 1.2, wc)) {
        nearWater = true;
        break;
      }
    }
    if (nearWater && polyHitsWater(probeQuad, ctx.waterCaches, 1.0)) return false;
  }

  if (
    ctx.landmarks.length > 0 &&
    pMaxX + 3.6 >= ps.lmMinX &&
    pMinX - 3.6 <= ps.lmMaxX &&
    pMaxY + 3.6 >= ps.lmMinY &&
    pMinY - 3.6 <= ps.lmMaxY
  ) {
    const lg = ctx.lmGrid;
    const lCols = lg.cols;
    const lMaxC = lCols - 1;
    const lMaxR = lg.rows - 1;
    const lInv = lg.invCell;
    const lCells = lg.cells;
    const lfx0 = pMinX * lInv;
    const lfx1 = pMaxX * lInv;
    const lfy0 = pMinY * lInv;
    const lfy1 = pMaxY * lInv;
    const lc0 = lfx0 <= 0 ? 0 : lfx0 >= lMaxC ? lMaxC : lfx0 | 0;
    const lc1 = lfx1 <= 0 ? 0 : lfx1 >= lMaxC ? lMaxC : lfx1 | 0;
    const lr0 = lfy0 <= 0 ? 0 : lfy0 >= lMaxR ? lMaxR : lfy0 | 0;
    const lr1 = lfy1 <= 0 ? 0 : lfy1 >= lMaxR ? lMaxR : lfy1 | 0;
    const multiL = ((lc0 ^ lc1) | (lr0 ^ lr1)) !== 0;
    let lStp = 0;
    if (multiL) {
      ctx.stamp.v += 1;
      lStp = ctx.stamp.v;
    }
    const visitL = ctx.visitL;
    const lms = ctx.landmarks;
    for (let gr = lr0; gr <= lr1; gr += 1) {
      const rowOff = gr * lCols;
      for (let gc = lc0; gc <= lc1; gc += 1) {
        const bucket = lCells[rowOff + gc];
        if (!bucket) continue;
        for (let k = 0; k < bucket.length; k += 1) {
          const li = bucket[k];
          if (multiL) {
            if (visitL[li] === lStp) continue;
            visitL[li] = lStp;
          }
          const lm = lms[li];
          const cl = lm.clear;
          if (bboxGap4(probeBB, lm.box) >= cl + 0.1) continue;
          if (polyPolyCloserThan(probeQuad, lm.open, cl)) return false;
        }
      }
    }
  }

  if (ctx.moats.length > 0) {
    for (let mi = 0; mi < ctx.moats.length; mi += 1) {
      const m = ctx.moats[mi];
      if (pMaxX + 2.0 < m.box.minX || pMinX - 2.0 > m.box.maxX || pMaxY + 2.0 < m.box.minY || pMinY - 2.0 > m.box.maxY) {
        continue;
      }
      if (m.innerSafeRadSq > 0) {
        const dx0 = pMinX - m.innerCx;
        const dx1 = pMaxX - m.innerCx;
        const dy0 = pMinY - m.innerCy;
        const dy1 = pMaxY - m.innerCy;
        const maxDx = Math.abs(dx0) > Math.abs(dx1) ? dx0 : dx1;
        const maxDy = Math.abs(dy0) > Math.abs(dy1) ? dy0 : dy1;
        if (maxDx * maxDx + maxDy * maxDy < m.innerSafeRadSq) continue;
      }
      for (let k = 0; k < 4; k += 1) {
        const p = probeQuad[k];
        if (pointInOpenPolyXY(p[0], p[1], m.outer) && !(m.inner && pointInOpenPolyXY(p[0], p[1], m.inner))) return false;
      }
      if (polyPolylineCloserThan(probeQuad, m.outerClosed, 1.5)) return false;
      if (m.innerClosed && polyPolylineCloserThan(probeQuad, m.innerClosed, 1.5)) return false;
    }
  }
  return true;
}

/** Compact monomorphic fast-path probe for representative ordinary block buildings (hot-compiled by V8, 0 deopts!). */
function packNobleBlockCold(
  blk: StreetBlockZone,
  role: CityLandmarkRingHint,
  mpu: number,
  rng: Prng,
  ctx: BuildingCtx,
  cap: number,
): StreetBuildingFootprint[] {
  const open = stripClosingDuplicate(blk.polygon);
  const rawOpenArea = signedArea(open);
  const blockArea = Math.abs(rawOpenArea);
  if (open.length < 3 || blockArea < 16) return [];
  const openOrient = rawOpenArea >= 0 ? 1 : -1;
  const invMpu = 1 / mpu;
  const inset = Math.max(0.75, Math.min(1.6, 4.2 * invMpu));
  const hullInset = Math.max(0.04, inset - 0.06);
  let F: Vec2[];
  let Fc: PolyCache;
  let fcKnownConvex = false;
  const pair = insetConvexPair(open, inset, hullInset, openOrient);
  if (pair) {
    F = pair.F;
    const hull = pair.Fhull;
    const hb = bboxOfPts(hull);
    const cHull = polygonCentroid(hull);
    Fc = makeFlatPolyCache(hull, hb.minX, hb.minY, hb.maxX, hb.maxY, cHull[0], cHull[1], blockArea);
    fcKnownConvex = hull.length <= 34;
  } else {
    F = insetPolygonByHalfPlanes(open, inset);
    if (F.length < 3) return [];
    const Fhull = insetPolygonByHalfPlanes(open, hullInset);
    const hull = Fhull.length >= 3 ? Fhull : F;
    const hb = bboxOfPts(hull);
    const cHull = polygonCentroid(hull);
    Fc = makeFlatPolyCache(hull, hb.minX, hb.minY, hb.maxX, hb.maxY, cHull[0], cHull[1], blockArea);
  }
  const blkBox = bboxOfPts(F);
  const blkCx = (blkBox.minX + blkBox.maxX) * 0.5;
  const blkCy = (blkBox.minY + blkBox.maxY) * 0.5;
  const blkRad = Math.sqrt((blkBox.maxX - blkCx) * (blkBox.maxX - blkCx) + (blkBox.maxY - blkCy) * (blkBox.maxY - blkCy));
  const skipWater =
    ctx.waterCaches.length === 0 ||
    blkBox.maxX + 1.5 < ctx.wtrMinX ||
    blkBox.minX - 1.5 > ctx.wtrMaxX ||
    blkBox.maxY + 1.5 < ctx.wtrMinY ||
    blkBox.minY - 1.5 > ctx.wtrMaxY ||
    !polyHitsWater(F, ctx.waterCaches, 1.5);
  ctx.stamp.v += 1;
  const stp = ctx.stamp.v;
  packLocalWalls.length = 0;
  if (ctx.walls.length > 0) {
    const wg = ctx.wallGrid;
    const wMaxC = wg.cols - 1;
    const wMaxR = wg.rows - 1;
    const wc0 = clamp((blkBox.minX * wg.invCell) | 0, 0, wMaxC);
    const wc1 = clamp((blkBox.maxX * wg.invCell) | 0, 0, wMaxC);
    const wr0 = clamp((blkBox.minY * wg.invCell) | 0, 0, wMaxR);
    const wr1 = clamp((blkBox.maxY * wg.invCell) | 0, 0, wMaxR);
    for (let gr = wr0; gr <= wr1; gr += 1) {
      const off = gr * wg.cols;
      for (let gc = wc0; gc <= wc1; gc += 1) {
        const bucket = wg.cells[off + gc];
        if (!bucket) continue;
        for (let k = 0; k < bucket.length; k += 1) {
          const idx = bucket[k];
          if (ctx.visitW[idx] === stp) continue;
          ctx.visitW[idx] = stp;
          const w = ctx.walls[idx];
          if (bboxGap4(blkBox, w.box) < w.buf) packLocalWalls.push(w);
        }
      }
    }
  }
  packLocalLandmarks.length = 0;
  if (
    ctx.landmarks.length > 0 &&
    blkBox.maxX + 3.7 >= ctx.lmMinX &&
    blkBox.minX - 3.7 <= ctx.lmMaxX &&
    blkBox.maxY + 3.7 >= ctx.lmMinY &&
    blkBox.minY - 3.7 <= ctx.lmMaxY
  ) {
    for (let li = 0; li < ctx.landmarks.length; li += 1) {
      const lm = ctx.landmarks[li];
      if (bboxGap4(blkBox, lm.box) < lm.clear + 0.2) packLocalLandmarks.push(lm);
    }
  }
  packLocalRoads.length = 0;
  {
    const rg = ctx.roadGrid;
    const rMaxC = rg.cols - 1;
    const rMaxR = rg.rows - 1;
    const rc0 = clamp((blkBox.minX * rg.invCell) | 0, 0, rMaxC);
    const rc1 = clamp((blkBox.maxX * rg.invCell) | 0, 0, rMaxC);
    const rr0 = clamp((blkBox.minY * rg.invCell) | 0, 0, rMaxR);
    const rr1 = clamp((blkBox.maxY * rg.invCell) | 0, 0, rMaxR);
    for (let gr = rr0; gr <= rr1; gr += 1) {
      const off = gr * rg.cols;
      for (let gc = rc0; gc <= rc1; gc += 1) {
        const bucket = rg.cells[off + gc];
        if (!bucket) continue;
        for (let k = 0; k < bucket.length; k += 1) {
          const idx = bucket[k];
          if (ctx.visitR[idx] === stp) continue;
          ctx.visitR[idx] = stp;
          const r = ctx.roads[idx];
          const lim = r.half + 0.06;
          if (blkBox.maxX + lim < r.box.minX || blkBox.minX - lim > r.box.maxX || blkBox.maxY + lim < r.box.minY || blkBox.minY - lim > r.box.maxY) continue;
          const need = blkRad + lim;
          if (pointToSegDistSq(blkCx, blkCy, r.a[0], r.a[1], r.b[0], r.b[1]) < need * need) packLocalRoads.push(r);
        }
      }
    }
  }
  packLocalUrbanRoads.length = 0;
  let skipMoat = ctx.moats.length === 0;
  if (!skipMoat) {
    skipMoat = true;
    for (let mi = 0; mi < ctx.moats.length; mi += 1) {
      const m = ctx.moats[mi];
      if (blkBox.maxX + 2.6 < m.box.minX || blkBox.minX - 2.6 > m.box.maxX || blkBox.maxY + 2.6 < m.box.minY || blkBox.minY - 2.6 > m.box.maxY) continue;
      if (m.innerSafeRadSq > 0) {
        const maxDx = Math.max(Math.abs(blkBox.minX - m.innerCx), Math.abs(blkBox.maxX - m.innerCx));
        const maxDy = Math.max(Math.abs(blkBox.minY - m.innerCy), Math.abs(blkBox.maxY - m.innerCy));
        if (maxDx * maxDx + maxDy * maxDy < m.innerSafeRadSq) continue;
      }
      skipMoat = false;
      break;
    }
  }
  packClearScope.skipWater = skipWater;
  packClearScope.skipMoat = skipMoat;
  const out: StreetBuildingFootprint[] = [];
  const st = sharedPackState;
  st.blkId = blk.id;
  st.blkKind = blk.kind;
  st.role = role;
  st.isSuburb = false;
  st.isOuterRes = false;
  st.zone = 'noble_wealthy';
  st.prof = ZONE_PROFILES.noble_wealthy;
  st.dn = 0.5;
  st.mpu = mpu;
  st.invMpu = invMpu;
  st.rng = rng;
  st.ctx = ctx;
  st.clearScope = packClearScope;
  st.scopeHasObstacles =
    !skipWater || packLocalWalls.length > 0 || !skipMoat || packLocalLandmarks.length > 0 || packLocalRoads.length > 0;
  st.localUrbanRoads = packLocalUrbanRoads;
  st.Fc = Fc;
  st.fcOpen = Fc.open;
  st.fcConvex = fcKnownConvex;
  st.hasCourt = false;
  st.court = EMPTY_POLY;
  st.courtMinX = 0;
  st.courtMaxX = 0;
  st.courtMinY = 0;
  st.courtMaxY = 0;
  st.palette = ROOF_PALETTES_BY_ZONE.noble_wealthy;
  st.out = out;
  st.placedLen = 0;
  st.coveredArea = 0;
  st.blockArea = blockArea;
  st.effCap = cap;
  st.cap = cap;
  st.idPrefix = 'fb';
  st.minGap = Math.max(0.85, Math.min(1.8, 4.5 * invMpu));
  st.gapLo = 0.25;
  st.gapHi = 0.5;
  st.depthScale = 1;
  st.targetCov = 0.41;
  st.blockMinEdgeRoadD = Infinity;
  packNobleEstateBlock(st, F);
  return out;
}

function probeCentroidQuick(
  poly: readonly Vec2[],
  n: number,
  cx: number,
  cy: number,
  rad: number,
  ctx: BuildingCtx,
): boolean {
  let inside = false;
  let ax = poly[n - 1][0];
  let ay = poly[n - 1][1];
  for (let k = 0; k < n; k += 1) {
    const bx = poly[k][0];
    const by = poly[k][1];
    if ((by > cy) !== (ay > cy) && cx < ((ax - bx) * (cy - by)) / (ay - by) + bx) inside = !inside;
    ax = bx;
    ay = by;
  }
  if (!inside) return false;
  if (
    ctx.waterCaches.length > 0 &&
    cx + rad + 1.5 >= ctx.wtrMinX &&
    cx - rad - 1.5 <= ctx.wtrMaxX &&
    cy + rad + 1.5 >= ctx.wtrMinY &&
    cy - rad - 1.5 <= ctx.wtrMaxY
  ) {
    for (let wi = 0; wi < ctx.waterCaches.length; wi += 1) {
      if (!bboxOutsidePolyBands(cx - rad, cy - rad, cx + rad, cy + rad, 1.5, ctx.waterCaches[wi])) {
        return false;
      }
    }
  }
  if (
    ctx.landmarks.length > 0 &&
    cx + rad + 3.7 >= ctx.lmMinX &&
    cx - rad - 3.7 <= ctx.lmMaxX &&
    cy + rad + 3.7 >= ctx.lmMinY &&
    cy - rad - 3.7 <= ctx.lmMaxY
  ) {
    const lg = ctx.lmGrid;
    const lfx = cx * lg.invCell;
    const lfy = cy * lg.invCell;
    const lc = lfx <= 0 ? 0 : lfx >= lg.cols - 1 ? lg.cols - 1 : lfx | 0;
    const lr = lfy <= 0 ? 0 : lfy >= lg.rows - 1 ? lg.rows - 1 : lfy | 0;
    const lBucket = lg.cells[lr * lg.cols + lc];
    if (lBucket) {
      const lPad = rad + 3.7;
      for (let k = 0; k < lBucket.length; k += 1) {
        const lb = ctx.landmarks[lBucket[k]].box;
        if (cx + lPad >= lb.minX && cx - lPad <= lb.maxX && cy + lPad >= lb.minY && cy - lPad <= lb.maxY) {
          return false;
        }
      }
    }
  }
  if (ctx.moats.length > 0) {
    const mPad = rad + 2.6;
    for (let mi = 0; mi < ctx.moats.length; mi += 1) {
      const m = ctx.moats[mi];
      if (cx + mPad < m.box.minX || cx - mPad > m.box.maxX || cy + mPad < m.box.minY || cy - mPad > m.box.maxY) continue;
      if (m.innerSafeRadSq > 0) {
        const dx = cx - m.innerCx;
        const dy = cy - m.innerCy;
        if (dx * dx + dy * dy + rad * rad * 4 < m.innerSafeRadSq) continue;
      }
      if (m.innerCache && pointInPolyCache(cx, cy, m.innerCache) && !polyCacheWithinDist(cx, cy, m.innerCache, mPad)) {
        continue;
      }
      if (!pointInPolyCache(cx, cy, m.outerCache) && !polyCacheWithinDist(cx, cy, m.outerCache, mPad)) {
        continue;
      }
      return false;
    }
  }
  // Ensure the compact cottage doesn't clip any block edge (cheapest check first, inlined scalar pointToSegDistSq!)
  const radSq = rad * rad;
  let px0 = poly[n - 1][0];
  let py0 = poly[n - 1][1];
  for (let k = 0; k < n; k += 1) {
    const px1 = poly[k][0];
    const py1 = poly[k][1];
    const edx = px1 - px0;
    const edy = py1 - py0;
    const el2 = edx * edx + edy * edy;
    let eu = el2 > 1e-12 ? ((cx - px0) * edx + (cy - py0) * edy) / el2 : 0;
    if (eu < 0) eu = 0;
    else if (eu > 1) eu = 1;
    const ex = cx - (px0 + edx * eu);
    const ey = cy - (py0 + edy * eu);
    if (ex * ex + ey * ey < radSq) return false;
    px0 = px1;
    py0 = py1;
  }
  if (ctx.walls.length > 0) {
    const wg = ctx.wallGrid;
    const wfx = cx * wg.invCell;
    const wfy = cy * wg.invCell;
    const wc = wfx <= 0 ? 0 : wfx >= wg.cols - 1 ? wg.cols - 1 : wfx | 0;
    const wr = wfy <= 0 ? 0 : wfy >= wg.rows - 1 ? wg.rows - 1 : wfy | 0;
    const wBucket = wg.cells[wr * wg.cols + wc];
    if (wBucket) {
      for (let k = 0; k < wBucket.length; k += 1) {
        const w = ctx.walls[wBucket[k]];
        const need = w.buf + rad;
        if (cx + need < w.box.minX || cx - need > w.box.maxX || cy + need < w.box.minY || cy - need > w.box.maxY) continue;
        const wax = w.a[0];
        const way = w.a[1];
        const wdx = w.b[0] - wax;
        const wdy = w.b[1] - way;
        const wl2 = wdx * wdx + wdy * wdy;
        let wu = wl2 > 1e-12 ? ((cx - wax) * wdx + (cy - way) * wdy) / wl2 : 0;
        if (wu < 0) wu = 0;
        else if (wu > 1) wu = 1;
        const wx = cx - (wax + wdx * wu);
        const wy = cy - (way + wdy * wu);
        if (wx * wx + wy * wy < need * need) return false;
      }
    }
  }
  const rg = ctx.roadGrid;
  const rfx = cx * rg.invCell;
  const rfy = cy * rg.invCell;
  const rc = rfx <= 0 ? 0 : rfx >= rg.cols - 1 ? rg.cols - 1 : rfx | 0;
  const rr = rfy <= 0 ? 0 : rfy >= rg.rows - 1 ? rg.rows - 1 : rfy | 0;
  const rBucket = rg.cells[rr * rg.cols + rc];
  if (rBucket) {
    for (let k = 0; k < rBucket.length; k += 1) {
      const r = ctx.roads[rBucket[k]];
      const need = r.half + rad + 0.12;
      if (cx + need < r.box.minX || cx - need > r.box.maxX || cy + need < r.box.minY || cy - need > r.box.maxY) continue;
      const rax = r.a[0];
      const ray = r.a[1];
      const rdx = r.b[0] - rax;
      const rdy = r.b[1] - ray;
      const rl2 = rdx * rdx + rdy * rdy;
      let ru = rl2 > 1e-12 ? ((cx - rax) * rdx + (cy - ray) * rdy) / rl2 : 0;
      if (ru < 0) ru = 0;
      else if (ru > 1) ru = 1;
      const rx = cx - (rax + rdx * ru);
      const ry = cy - (ray + rdy * ru);
      if (rx * rx + ry * ry < need * need) return false;
    }
  }
  return true;
}

function tryProbeOrdinaryBlock(
  blk: StreetBlockZone,
  bi: number,
  poly: readonly Vec2[],
  n: number,
  rawArea: number,
  cx: number,
  cy: number,
  ea0: Vec2,
  eb0: Vec2,
  bestLenSq: number,
  dn: number,
  role: CityLandmarkRingHint,
  mpu: number,
  isImperial: boolean,
  ctx: BuildingCtx,
  ps: ProbeScratch,
  emitFootprint: boolean,
): StreetBuildingFootprint | boolean | null {
  if (rawArea > -16 && rawArea < 16) return null;
  const zone: CityUrbanZoneArchetype = blk.zoneArchetype ?? 'residential_middle';
  const prof = ZONE_PROFILES[zone];
  const orient = rawArea >= 0 ? 1 : -1;
  const isOuterRes = zone === 'residential_middle' && dn >= 0.56;
  const blkInset = isOuterRes ? 0.16 : prof.blockInset;
  const bestLen = Math.sqrt(bestLenSq > 0 ? bestLenSq : 1);
  const cs = bestLen > 1e-6 ? (eb0[0] - ea0[0]) / bestLen : 1;
  const sn = bestLen > 1e-6 ? (eb0[1] - ea0[1]) / bestLen : 0;
  const inNx = -sn * orient;
  const inNy = cs * orient;
  const midEx = (ea0[0] + eb0[0]) * 0.5;
  const midEy = (ea0[1] + eb0[1]) * 0.5;
  const invMpu = 1 / mpu;
  const minWProbe = Math.max(prof.spec.wMin * invMpu, 1.15);
  const minDProbe = Math.max(prof.spec.dMin * invMpu, 1.15);
  const probeQuad = ps.quad;
  const probeBB = ps.bb;

  const tryCand = (cx0: number, cy0: number, w: number, d: number, tCs: number, tSn: number): StreetBuildingFootprint | boolean | null => {
    if (w * mpu < 4.5 || d * mpu < 4.5) return null;
    const hw = w * 0.5;
    const hd = d * 0.5;
    const nX = -tSn * orient;
    const nY = tCs * orient;
    const wx = tCs * hw;
    const wy = tSn * hw;
    const hx = nX * hd;
    const hy = nY * hd;
    const q0x = cx0 - wx - hx;
    const q0y = cy0 - wy - hy;
    const q1x = cx0 + wx - hx;
    const q1y = cy0 + wy - hy;
    const q2x = cx0 + wx + hx;
    const q2y = cy0 + wy + hy;
    const q3x = cx0 - wx + hx;
    const q3y = cy0 - wy + hy;
    let in0 = false;
    let in1 = false;
    let in2 = false;
    let in3 = false;
    let ax = poly[n - 1][0];
    let ay = poly[n - 1][1];
    for (let k = 0; k < n; k += 1) {
      const pb = poly[k];
      const bx = pb[0];
      const by = pb[1];
      const dyE = ay - by;
      const dxE = ax - bx;
      if ((by > q0y) !== (ay > q0y) && q0x < (dxE * (q0y - by)) / dyE + bx) in0 = !in0;
      if ((by > q1y) !== (ay > q1y) && q1x < (dxE * (q1y - by)) / dyE + bx) in1 = !in1;
      if ((by > q2y) !== (ay > q2y) && q2x < (dxE * (q2y - by)) / dyE + bx) in2 = !in2;
      if ((by > q3y) !== (ay > q3y) && q3x < (dxE * (q3y - by)) / dyE + bx) in3 = !in3;
      ax = bx;
      ay = by;
    }
    if (!in0 || !in1 || !in2 || !in3) return null;
    probeQuad[0][0] = q0x;
    probeQuad[0][1] = q0y;
    probeQuad[1][0] = q1x;
    probeQuad[1][1] = q1y;
    probeQuad[2][0] = q2x;
    probeQuad[2][1] = q2y;
    probeQuad[3][0] = q3x;
    probeQuad[3][1] = q3y;
    const extX = Math.abs(wx) + Math.abs(hx);
    const extY = Math.abs(wy) + Math.abs(hy);
    probeBB.minX = cx0 - extX;
    probeBB.maxX = cx0 + extX;
    probeBB.minY = cy0 - extY;
    probeBB.maxY = cy0 + extY;
    const prad = Math.sqrt(extX * extX + extY * extY);
    if (!probeQuadIsClearDirect(probeQuad, probeBB, cx0, cy0, prad, ctx, ps)) return null;
    if (!emitFootprint) return true;
    const palette = ROOF_PALETTES_BY_ZONE[zone];
    const closedPoly: Vec2[] = [
      [r2(q0x), r2(q0y)],
      [r2(q1x), r2(q1y)],
      [r2(q2x), r2(q2y)],
      [r2(q3x), r2(q3y)],
      [r2(q0x), r2(q0y)],
    ];
    const ang = isImperial ? 0 : Math.atan2(tSn, tCs);
    return {
      id: `fb-${blk.id}-0`,
      polygon: closedPoly,
      kind: prof.spec.kind,
      roofColor: palette[bi % palette.length],
      heightTier: blk.kind === 'core' ? 2 : 1,
      ringRole: role,
      ridgeAngle: r2(normalizeAngle(ang)),
      zoneArchetype: zone,
    };
  };

  const offN0 = blkInset + 0.14 + minDProbe * 0.5;
  let hit = tryCand(midEx + inNx * offN0, midEy + inNy * offN0, Math.min(minWProbe, bestLen * 0.72), minDProbe, cs, sn);
  if (hit) return hit;
  hit = tryCand(cx, cy, minWProbe, minDProbe, cs, sn);
  if (hit) return hit;
  hit = tryCand((cx + ea0[0]) * 0.5, (cy + ea0[1]) * 0.5, minWProbe, minDProbe, cs, sn);
  if (hit) return hit;
  hit = tryCand((cx + eb0[0]) * 0.5, (cy + eb0[1]) * 0.5, minWProbe, minDProbe, cs, sn);
  if (hit) return hit;

  // Compact hollow-fallback equivalent (eliminates falling back into full packBlockBuildings on cold gen!)
  const fbW = Math.max(5.0 * invMpu, Math.min(minWProbe * 0.55, 1.8));
  const fbD = Math.max(5.0 * invMpu, Math.min(minDProbe * 0.52, 1.8));
  hit = tryCand(cx, cy, fbW, fbD, cs, sn);
  if (hit) return hit;
  hit = tryCand(cx, cy, fbW, fbD, -sn, cs);
  if (hit) return hit;
  const offNFb = blkInset + 0.12 + fbD * 0.5;
  for (let k = 0; k < n; k += 1) {
    const pA = poly[k];
    const pB = poly[(k + 1) % n];
    const edx = pB[0] - pA[0];
    const edy = pB[1] - pA[1];
    const eLen = Math.hypot(edx, edy);
    if (eLen >= fbW * 0.85) {
      const ecs = edx / eLen;
      const esn = edy / eLen;
      const eNx = -esn * orient;
      const eNy = ecs * orient;
      hit = tryCand((pA[0] + pB[0]) * 0.5 + eNx * offNFb, (pA[1] + pB[1]) * 0.5 + eNy * offNFb, fbW, fbD, ecs, esn);
      if (hit) return hit;
    }
    hit = tryCand((cx + pA[0]) * 0.5, (cy + pA[1]) * 0.5, fbW, fbD, cs, sn);
    if (hit) return hit;
  }
  return null;
}

/**
 * Lightweight suburb cottage placer used exclusively during `sampleOrdinaryBlocks` finalize so
 * cold generation never parses/compiles `packPerimeterRing` / `packInteriorInfill` for 2–6 cottages.
 */
function packSuburbCottagesFast(
  sz: StreetBlockZone,
  mpu: number,
  rng: Prng,
  ctx: BuildingCtx,
  ps: ProbeScratch,
): StreetBuildingFootprint[] {
  const poly = sz.polygon;
  let n = poly.length;
  if (n >= 2 && Math.abs(poly[0][0] - poly[n - 1][0]) < 1e-6 && Math.abs(poly[0][1] - poly[n - 1][1]) < 1e-6) {
    n -= 1;
  }
  if (n < 3) return [];
  let area2 = 0;
  let cxAcc = 0;
  let cyAcc = 0;
  let bestLenSq = -1;
  let ea0 = poly[n - 1];
  let eb0 = poly[0];
  let ax = ea0[0];
  let ay = ea0[1];
  let pPrev = ea0;
  for (let k = 0; k < n; k += 1) {
    const pb = poly[k];
    const bx = pb[0];
    const by = pb[1];
    const cr = ax * by - bx * ay;
    area2 += cr;
    cxAcc += (ax + bx) * cr;
    cyAcc += (ay + by) * cr;
    const dxE = bx - ax;
    const dyE = by - ay;
    const l2 = dxE * dxE + dyE * dyE;
    if (l2 > bestLenSq) {
      bestLenSq = l2;
      ea0 = pPrev;
      eb0 = pb;
    }
    ax = bx;
    ay = by;
    pPrev = pb;
  }
  if (Math.abs(area2) < 32) return [];
  const inv3 = 1 / (3 * area2);
  const cx = cxAcc * inv3;
  const cy = cyAcc * inv3;
  const bestLen = Math.sqrt(bestLenSq > 0 ? bestLenSq : 1);
  const cs = (eb0[0] - ea0[0]) / bestLen;
  const sn = (eb0[1] - ea0[1]) / bestLen;
  const orient = area2 >= 0 ? 1 : -1;
  const inNx = -sn * orient;
  const inNy = cs * orient;
  const invMpu = 1 / mpu;
  const palette = ROOF_PALETTES_BY_ZONE.residential_middle;
  const probeQuad = ps.quad;
  const probeBB = ps.bb;
  const out: StreetBuildingFootprint[] = [];
  const ang = Math.atan2(sn, cs);
  for (let si = 0; si < 3; si += 1) {
    const t = si === 0 ? 0.5 : si === 1 ? 0.28 : 0.72;
    const w = rng.range(11, 15) * invMpu;
    const d = rng.range(9, 12) * invMpu;
    const hw = w * 0.5;
    const hd = d * 0.5;
    const px = si === 0 ? cx : ea0[0] + (eb0[0] - ea0[0]) * t + inNx * (2.6 + hd);
    const py = si === 0 ? cy : ea0[1] + (eb0[1] - ea0[1]) * t + inNy * (2.6 + hd);
    const wx = cs * hw;
    const wy = sn * hw;
    const hx = inNx * hd;
    const hy = inNy * hd;
    const q0x = px - wx - hx;
    const q0y = py - wy - hy;
    const q1x = px + wx - hx;
    const q1y = py + wy - hy;
    const q2x = px + wx + hx;
    const q2y = py + wy + hy;
    const q3x = px - wx + hx;
    const q3y = py - wy + hy;
    let in0 = false;
    let in1 = false;
    let in2 = false;
    let in3 = false;
    let ux = poly[n - 1][0];
    let uy = poly[n - 1][1];
    for (let k = 0; k < n; k += 1) {
      const pb = poly[k];
      const vx = pb[0];
      const vy = pb[1];
      const dyE = uy - vy;
      const dxE = ux - vx;
      if ((vy > q0y) !== (uy > q0y) && q0x < (dxE * (q0y - vy)) / dyE + vx) in0 = !in0;
      if ((vy > q1y) !== (uy > q1y) && q1x < (dxE * (q1y - vy)) / dyE + vx) in1 = !in1;
      if ((vy > q2y) !== (uy > q2y) && q2x < (dxE * (q2y - vy)) / dyE + vx) in2 = !in2;
      if ((vy > q3y) !== (uy > q3y) && q3x < (dxE * (q3y - vy)) / dyE + vx) in3 = !in3;
      ux = vx;
      uy = vy;
    }
    if (!in0 || !in1 || !in2 || !in3) continue;
    probeQuad[0][0] = q0x;
    probeQuad[0][1] = q0y;
    probeQuad[1][0] = q1x;
    probeQuad[1][1] = q1y;
    probeQuad[2][0] = q2x;
    probeQuad[2][1] = q2y;
    probeQuad[3][0] = q3x;
    probeQuad[3][1] = q3y;
    const extX = Math.abs(wx) + Math.abs(hx);
    const extY = Math.abs(wy) + Math.abs(hy);
    probeBB.minX = px - extX;
    probeBB.maxX = px + extX;
    probeBB.minY = py - extY;
    probeBB.maxY = py + extY;
    const prad = Math.sqrt(extX * extX + extY * extY);
    let overlapPrev = false;
    for (let oi = 0; oi < out.length; oi += 1) {
      const p0 = out[oi].polygon[0];
      if (Math.hypot(p0[0] - px, p0[1] - py) < prad + 2.5) {
        overlapPrev = true;
        break;
      }
    }
    if (overlapPrev) continue;
    if (probeQuadIsClearDirect(probeQuad, probeBB, px, py, prad, ctx, ps)) {
      out.push({
        id: `fs-${sz.id}-${out.length}`,
        polygon: [
          [r2(q0x), r2(q0y)],
          [r2(q1x), r2(q1y)],
          [r2(q2x), r2(q2y)],
          [r2(q3x), r2(q3y)],
          [r2(q0x), r2(q0y)],
        ],
        kind: 'residential',
        roofColor: palette[(out.length + sz.id.length) % palette.length],
        heightTier: 1,
        ringRole: 'outer',
        ridgeAngle: r2(normalizeAngle(ang)),
        zoneArchetype: 'residential_middle',
      });
    }
  }
  return out;
}

function finalizeUrbanBlocksCold(
  layout: StreetLayoutScene,
  seed: string | undefined,
): { result: FineUrbanBuildingSynthesisResult; ctx: BuildingCtx | null } {
  const t0 = nowHighResMs();
  const blocks = layout.blocks ?? [];
  const suburbZones = layout.suburbZones ?? [];
  const isUnderworldTier = layout.tierMeta?.role === 'underworld' || (layout.tierMeta?.zIndex ?? 0) < 0;
  if (layout.style === 'rural_village' || isUnderworldTier || (blocks.length === 0 && suburbZones.length === 0)) {
    const stored: StreetBuildingFootprint[] = [];
    for (const blk of [...blocks, ...suburbZones]) {
      for (const b of blk.buildings) if (b.polygon.length >= 3) stored.push(b);
    }
    return {
      result: { buildings: stored, urbanCount: stored.length, suburbCount: 0, synthesisMs: 0 },
      ctx: null,
    };
  }

  const mpu =
    typeof layout.metersPerUnit === 'number' && layout.metersPerUnit > 0
      ? layout.metersPerUnit
      : getSettlementMetersPerUnit(layout.settlementKind, 'settlement', layout.cityScale);
  const isRuralOrUnderworld = layout.tierMeta?.role === 'underworld' || (layout.tierMeta?.zIndex ?? 0) < 0;
  const isMega = layout.cityScale === 'megacity' || layout.prosperity === 'metropolis';
  const isGrand = layout.cityScale === 'grand_city' || layout.prosperity === 'bustling';
  const tierAreaScale =
    layout.tierMeta && layout.tierMeta.zIndex > 0 && typeof layout.tierMeta.radiusRatio === 'number'
      ? clamp(layout.tierMeta.radiusRatio * layout.tierMeta.radiusRatio, 0.2, 1.0)
      : 1.0;
  const isImperial = layout.morphology === 'imperial_grid';
  const budget = Math.round(
    (isRuralOrUnderworld ? 420 : isMega ? (isImperial ? 17000 : 23600) : isGrand ? 16800 : 6200) * tierAreaScale,
  );
  const HARD_MAX = Math.round((isRuralOrUnderworld ? 600 : isMega ? 25000 : isGrand ? 21000 : 8000) * tierAreaScale);
  const wallsList = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  const outerWall = wallsList[0];
  const outerPts = outerWall ? stripClosingDuplicate(outerWall.outerRing) : EMPTY_POLY;
  const coreCenter: Vec2 = layout.coreCenter ?? (outerPts.length >= 3 ? polygonCentroid(outerPts) : [800, 500]);
  let maxRadius = 180;
  for (let i = 0; i < outerPts.length; i += 1) {
    const d = dist(outerPts[i], coreCenter);
    if (d > maxRadius) maxRadius = d;
  }
  if (outerPts.length < 3) maxRadius = 480;

  const ctx = buildBuildingCtx(layout, mpu, false);
  const seedStr = seed ?? layout.fineBuildingSeed ?? `${layout.settlementKind}:${blocks.length}`;
  const [seedH1, seedH2, seedH3, seedH4] = FastXoshiroPrng.hashPrefix(`${seedStr}|`);
  const blockRng = new FastXoshiroPrng();
  const buildings: StreetBuildingFootprint[] = [];
  const URBAN_MAX = Math.max(120, HARD_MAX - 80);
  let urbanCount = 0;

  let plazaCount = 0;
  for (let bi = 0; bi < blocks.length; bi += 1) {
    if (blocks[bi].kind === 'plaza') plazaCount += 1;
  }
  const fullNeedSet = new Set<string>();
  const fullNeedBlocks: StreetBlockZone[] = [];
  let commCourtBudget = plazaCount >= 14 ? 0 : 14 - plazaCount;
  for (let bi = 0; bi < blocks.length; bi += 1) {
    const blk = blocks[bi];
    if (!isFillableKind(blk.kind)) continue;
    let needsFull =
      blk.zoneArchetype === 'noble_wealthy' ||
      (isImperial && Boolean(blk.hasCourtyardGarden && blk.courtyard));
    if (!needsFull && commCourtBudget > 0 && blk.zoneArchetype === 'commercial_bustling' && Boolean(blk.courtyard)) {
      needsFull = true;
      commCourtBudget -= 1;
    }
    if (needsFull) {
      fullNeedSet.add(blk.id);
      fullNeedBlocks.push(blk);
    }
  }
  const onlyNonImpNoble =
    !isImperial && fullNeedBlocks.length > 0 && fullNeedBlocks.every((b) => b.zoneArchetype === 'noble_wealthy');
  const caps =
    fullNeedBlocks.length > 0 && !onlyNonImpNoble
      ? computeBlockCaps(fullNeedBlocks, mpu, budget, coreCenter, maxRadius, isImperial)
      : new Map<string, number>();

  const probeScratch: ProbeScratch = {
    scope: {
      skipWater: false,
      walls: EMPTY_WALLS,
      skipMoat: false,
      landmarks: EMPTY_LANDMARKS,
      roads: [],
    },
    qWalls: [],
    qRoads: [],
    quad: [
      [0, 0],
      [0, 0],
      [0, 0],
      [0, 0],
    ],
    bb: { minX: 0, minY: 0, maxX: 0, maxY: 0 },
    lmMinX: ctx.lmMinX,
    lmMinY: ctx.lmMinY,
    lmMaxX: ctx.lmMaxX,
    lmMaxY: ctx.lmMaxY,
    wtrMinX: ctx.wtrMinX,
    wtrMinY: ctx.wtrMinY,
    wtrMaxX: ctx.wtrMaxX,
    wtrMaxY: ctx.wtrMaxY,
  };

  const invMaxR = 1 / Math.max(1, maxRadius);
  const invMpuQ = 1 / mpu;
  const quickRadByZone: Record<CityUrbanZoneArchetype, number> = {
    slum_tenement: Math.max(5.5 * invMpuQ, Math.min(ZONE_PROFILES.slum_tenement.spec.wMin, ZONE_PROFILES.slum_tenement.spec.dMin) * 0.45 * invMpuQ) + 0.35,
    noble_wealthy: Math.max(5.5 * invMpuQ, Math.min(ZONE_PROFILES.noble_wealthy.spec.wMin, ZONE_PROFILES.noble_wealthy.spec.dMin) * 0.45 * invMpuQ) + 0.35,
    commercial_bustling: Math.max(5.5 * invMpuQ, Math.min(ZONE_PROFILES.commercial_bustling.spec.wMin, ZONE_PROFILES.commercial_bustling.spec.dMin) * 0.45 * invMpuQ) + 0.35,
    royal_civic: Math.max(5.5 * invMpuQ, Math.min(ZONE_PROFILES.royal_civic.spec.wMin, ZONE_PROFILES.royal_civic.spec.dMin) * 0.45 * invMpuQ) + 0.35,
    workshop_harbor: Math.max(5.5 * invMpuQ, Math.min(ZONE_PROFILES.workshop_harbor.spec.wMin, ZONE_PROFILES.workshop_harbor.spec.dMin) * 0.45 * invMpuQ) + 0.35,
    residential_middle: Math.max(5.5 * invMpuQ, Math.min(ZONE_PROFILES.residential_middle.spec.wMin, ZONE_PROFILES.residential_middle.spec.dMin) * 0.45 * invMpuQ) + 0.35,
  };
  const coreCx = coreCenter[0];
  const coreCy = coreCenter[1];
  const isFortressLayout = layout.settlementKind === 'fortress';
  const emptyFallbackKind = (zone: CityUrbanZoneArchetype | undefined): 'plaza' | 'park' =>
    isFortressLayout || zone === 'slum_tenement' ? 'plaza' : 'park';
  const markEmptyFallback = (blk: StreetBlockZone): void => {
    const k = emptyFallbackKind(blk.zoneArchetype);
    blk.kind = k;
    if (k === 'plaza' && !blk.id.startsWith('plaza-')) blk.id = `plaza-pocket-${blk.id}`;
    blk.courtyard = undefined;
    blk.hasCourtyardGarden = false;
    blk.buildings = [];
  };
  let storedTotal = 0;
  const MAX_STORED_TOTAL = 28;
  for (let bi = 0; bi < blocks.length; bi += 1) {
    const blk = blocks[bi];
    if (!isFillableKind(blk.kind)) {
      blk.buildings = [];
      continue;
    }
    if (buildings.length >= URBAN_MAX) {
      markEmptyFallback(blk);
      continue;
    }
    const poly = blk.polygon;
    let n = poly.length;
    if (n >= 2) {
      const first = poly[0];
      const last = poly[n - 1];
      if (Math.abs(first[0] - last[0]) < 1e-6 && Math.abs(first[1] - last[1]) < 1e-6) n -= 1;
    }
    if (n < 3) {
      markEmptyFallback(blk);
      continue;
    }
    let area2 = 0;
    let cxAcc = 0;
    let cyAcc = 0;
    let ax = poly[n - 1][0];
    let ay = poly[n - 1][1];
    for (let k = 0; k < n; k += 1) {
      const pb = poly[k];
      const bx = pb[0];
      const by = pb[1];
      const cr = ax * by - bx * ay;
      area2 += cr;
      cxAcc += (ax + bx) * cr;
      cyAcc += (ay + by) * cr;
      ax = bx;
      ay = by;
    }
    let cx: number;
    let cy: number;
    if (area2 > -1e-8 && area2 < 1e-8) {
      const fc = polygonCentroid(stripClosingDuplicate(poly));
      cx = fc[0];
      cy = fc[1];
    } else {
      const inv3 = 1 / (3 * area2);
      cx = cxAcc * inv3;
      cy = cyAcc * inv3;
    }
    const needsFull = fullNeedSet.has(blk.id);
    if (!needsFull) {
      const wantFp = storedTotal < MAX_STORED_TOTAL;
      if (!wantFp && !blk.hasCourtyardGarden && (area2 >= 50 || area2 <= -50)) {
        const quickRad = quickRadByZone[blk.zoneArchetype ?? 'residential_middle'];
        if (probeCentroidQuick(poly, n, cx, cy, quickRad, ctx)) {
          blk.buildings = [];
          urbanCount += 1;
          continue;
        }
      }
      let bestLenSq = -1;
      let ea0 = poly[n - 1];
      let eb0 = poly[0];
      let pPrev = ea0;
      for (let k = 0; k < n; k += 1) {
        const pb = poly[k];
        const dxE = pb[0] - pPrev[0];
        const dyE = pb[1] - pPrev[1];
        const l2 = dxE * dxE + dyE * dyE;
        if (l2 > bestLenSq) {
          bestLenSq = l2;
          ea0 = pPrev;
          eb0 = pb;
        }
        pPrev = pb;
      }
      const dxC = cx - coreCx;
      const dyC = cy - coreCy;
      const dnRaw = Math.sqrt(dxC * dxC + dyC * dyC) * invMaxR;
      const dn = dnRaw < 0 ? 0 : dnRaw > 1 ? 1 : dnRaw;
      const role: CityLandmarkRingHint =
        dn < 0.30 || blk.kind === 'core' ? 'inner' : dn < 0.65 || blk.kind === 'commercial' ? 'middle' : 'outer';
      const probed = tryProbeOrdinaryBlock(blk, bi, poly, n, area2 * 0.5, cx, cy, ea0, eb0, bestLenSq, dn, role, mpu, isImperial, ctx, probeScratch, wantFp);
      if (probed) {
        if (probed !== true) {
          buildings.push(probed);
          blk.buildings = [probed];
          storedTotal += 1;
        } else {
          blk.buildings = [];
        }
        urbanCount += 1;
        continue;
      }
      if (isMega) {
        markEmptyFallback(blk);
        continue;
      }
    }
    const dxC = cx - coreCx;
    const dyC = cy - coreCy;
    const dnRaw = Math.sqrt(dxC * dxC + dyC * dyC) * invMaxR;
    const dn = dnRaw < 0 ? 0 : dnRaw > 1 ? 1 : dnRaw;
    const role: CityLandmarkRingHint =
      dn < 0.30 || blk.kind === 'core' ? 'inner' : dn < 0.65 || blk.kind === 'commercial' ? 'middle' : 'outer';

    blockRng.reseedFromPrefix(seedH1, seedH2, seedH3, seedH4, blk.id, '::fine-urban-buildings-v15');
    const maxEmit = needsFull ? Infinity : 1;
    let list =
      !isImperial && blk.zoneArchetype === 'noble_wealthy'
        ? packNobleBlockCold(blk, role, mpu, blockRng, ctx, caps.get(blk.id) ?? 4)
        : packBlockBuildings(blk, role, false, mpu, blockRng, ctx, caps.get(blk.id) ?? 4, 'fb', dn, isImperial, maxEmit);
    if (buildings.length + list.length > URBAN_MAX) list = list.slice(0, URBAN_MAX - buildings.length);
    for (let k = 0; k < list.length; k += 1) buildings.push(list[k]);
    if (list.length === 0) {
      markEmptyFallback(blk);
    } else if (storedTotal < MAX_STORED_TOTAL) {
      blk.buildings = [list[0]];
      storedTotal += 1;
    } else {
      blk.buildings = [];
    }
    urbanCount += list.length;
  }

  let suburbCount = 0;
  for (let si = 0; si < suburbZones.length; si += 1) {
    const sz = suburbZones[si];
    if (sz.kind !== 'residential' || buildings.length >= HARD_MAX) {
      sz.buildings = [];
      continue;
    }
    blockRng.reseedFromPrefix(seedH1, seedH2, seedH3, seedH4, sz.id, '::fine-suburb-buildings-v15');
    let list = packSuburbCottagesFast(sz, mpu, blockRng, ctx, probeScratch);
    if (buildings.length + list.length > HARD_MAX) list = list.slice(0, HARD_MAX - buildings.length);
    for (let k = 0; k < list.length; k += 1) buildings.push(list[k]);
    sz.buildings = list.length > 0 ? [list[0]] : [];
    suburbCount += list.length;
  }

  return {
    result: {
      buildings,
      urbanCount,
      suburbCount,
      synthesisMs: Math.round((nowHighResMs() - t0) * 100) / 100,
    },
    ctx,
  };
}

function synthesizeFineUrbanBuildingsImpl(
  layout: StreetLayoutScene,
  seed: string | undefined,
): { result: FineUrbanBuildingSynthesisResult; byBlock: Map<string, StreetBuildingFootprint[]> } {
  const t0 = nowHighResMs();
  const blocks = layout.blocks ?? [];
  const suburbZones = layout.suburbZones ?? [];
  const isUnderworldTier = layout.tierMeta?.role === 'underworld' || (layout.tierMeta?.zIndex ?? 0) < 0;
  if (layout.style === 'rural_village' || isUnderworldTier || (blocks.length === 0 && suburbZones.length === 0)) {
    const stored: StreetBuildingFootprint[] = [];
    const byBlock = new Map<string, StreetBuildingFootprint[]>();
    for (const blk of [...blocks, ...suburbZones]) {
      const valid = blk.buildings.filter((b) => b.polygon.length >= 3);
      if (valid.length > 0) {
        byBlock.set(blk.id, valid);
        for (const b of valid) stored.push(b);
      }
    }
    return {
      result: { buildings: stored, urbanCount: stored.length, suburbCount: 0, synthesisMs: 0 },
      byBlock,
    };
  }

  const mpu =
    typeof layout.metersPerUnit === 'number' && layout.metersPerUnit > 0
      ? layout.metersPerUnit
      : getSettlementMetersPerUnit(layout.settlementKind, 'settlement', layout.cityScale);
  const isRuralOrUnderworld = layout.tierMeta?.role === 'underworld' || (layout.tierMeta?.zIndex ?? 0) < 0;
  const isMega = layout.cityScale === 'megacity' || layout.prosperity === 'metropolis';
  const isGrand = layout.cityScale === 'grand_city' || layout.prosperity === 'bustling';
  const tierAreaScale =
    layout.tierMeta && layout.tierMeta.zIndex > 0 && typeof layout.tierMeta.radiusRatio === 'number'
      ? clamp(layout.tierMeta.radiusRatio * layout.tierMeta.radiusRatio, 0.2, 1.0)
      : 1.0;
  const isImperial = layout.morphology === 'imperial_grid';
  const budget = Math.round(
    (isRuralOrUnderworld ? 420 : isMega ? (isImperial ? 17000 : 23600) : isGrand ? 16800 : 6200) * tierAreaScale,
  );
  const HARD_MAX = Math.round((isRuralOrUnderworld ? 600 : isMega ? 25000 : isGrand ? 21000 : 8000) * tierAreaScale);
  const wallsList = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  const outerWall = wallsList[0];
  const outerPts = outerWall ? stripClosingDuplicate(outerWall.outerRing) : EMPTY_POLY;
  const coreCenter: Vec2 = layout.coreCenter ?? (outerPts.length >= 3 ? polygonCentroid(outerPts) : [800, 500]);
  let maxRadius = 180;
  for (let i = 0; i < outerPts.length; i += 1) {
    const d = dist(outerPts[i], coreCenter);
    if (d > maxRadius) maxRadius = d;
  }
  if (outerPts.length < 3) maxRadius = 480;

  const ctx = buildBuildingCtx(layout, mpu, true);
  const seedStr = seed ?? layout.fineBuildingSeed ?? `${layout.settlementKind}:${blocks.length}`;
  const [seedH1, seedH2, seedH3, seedH4] = FastXoshiroPrng.hashPrefix(`${seedStr}|`);
  const blockRng = new FastXoshiroPrng();
  const buildings: StreetBuildingFootprint[] = [];
  const byBlock = new Map<string, StreetBuildingFootprint[]>();
  const URBAN_MAX = Math.max(120, HARD_MAX - 80);
  let urbanCount = 0;

  // Single-pass fused cap + radial-order build (eliminates duplicate centroid/area scans & cap Map!)
  let sumRaw = 0;
  const invMaxR = 1 / Math.max(1, maxRadius);
  const invMpuSq = 1 / (mpu * mpu);
  const ccx = coreCenter[0];
  const ccy = coreCenter[1];
  const useInnerWallDensityRing =
    wallsList.length >= 2 &&
    (isImperial || (layout.tierMeta?.stackMode === 'tiered_citadel' && layout.tierMeta.zIndex === 0));
  const innerWallDensityCache = useInnerWallDensityRing ? buildPolyCache(wallsList[1].outerRing) : null;
  const isAuthored=(b:StreetBlockZone)=>b.planId||b.manual||b.locked||b.buildings.some(h=>h.locked||h.manual);
  const fillableBlocks: Array<{ blk: StreetBlockZone; dn: number; raw: number; zone: CityUrbanZoneArchetype }> = [];
  for (let bi = 0; bi < blocks.length; bi += 1) {
    const b = blocks[bi];
    if (isAuthored(b) || !isFillableKind(b.kind)) continue;
    const open = stripClosingDuplicate(b.polygon);
    const areaU2 = Math.abs(signedArea(open));
    const c = polygonCentroid(open);
    const dxC = c[0] - ccx;
    const dyC = c[1] - ccy;
    let dn = clamp(Math.sqrt(dxC * dxC + dyC * dyC) * invMaxR, 0, 1);
    if (innerWallDensityCache) {
      if (isImperial) {
        dn = pointInPolyCache(c[0], c[1], innerWallDensityCache) ? Math.min(dn, 0.40) : Math.max(dn, 0.70);
      } else {
        dn = pointInPolyCache(c[0], c[1], innerWallDensityCache) ? Math.min(dn, 0.30) : clamp(dn, 0.52, 0.555);
      }
    }
    const zone: CityUrbanZoneArchetype = b.zoneArchetype ?? 'residential_middle';
    const prof = ZONE_PROFILES[zone];
    const avgFootprintM2 =
      ((prof.spec.wMin + prof.spec.wMax) * 0.5) * ((prof.spec.dMin + prof.spec.dMax) * 0.5);
    const effAU2 = Math.max(1.2, avgFootprintM2 * invMpuSq);
    const targetFill =
      zone === 'residential_middle' && dn >= 0.52
        ? 0.68
        : zone === 'noble_wealthy'
          ? 0.38
          : zone === 'workshop_harbor'
            ? 0.58
            : prof.targetCoverage;
    const priority =
      zone === 'slum_tenement'
        ? 1.75
        : zone === 'residential_middle'
          ? 1.28
          : dn < 0.50
            ? 1.20
            : 0.96;
    const raw = ((areaU2 * targetFill) / effAU2) * priority;
    sumRaw += raw;
    fillableBlocks.push({ blk: b, dn, raw, zone });
  }
  const capScaleMin = isImperial && isMega ? 0.94 : 1.15;
  const capScale = sumRaw > 0 ? Math.min(2.25, Math.max(capScaleMin, budget / sumRaw)) : 1;
  const capLo = isImperial ? 5 : 3;
  fillableBlocks.sort((a, b) => a.dn - b.dn);

  for (let fi = 0; fi < fillableBlocks.length; fi += 1) {
    const { blk, dn, raw, zone } = fillableBlocks[fi];
    const capHi =
      zone === 'slum_tenement'
        ? 145
        : zone === 'noble_wealthy'
          ? isImperial
            ? 10
            : 4
          : zone === 'workshop_harbor'
            ? isImperial
              ? 20
              : 42
            : zone === 'royal_civic'
              ? isImperial
                ? 24
                : 48
              : zone === 'commercial_bustling'
                ? isImperial
                  ? 20
                  : 58
                : isImperial
                  ? dn < 0.52
                    ? 17
                    : 15
                  : dn < 0.52
                    ? 72
                    : 58;
    const cap = clamp(Math.round(raw * capScale), capLo, capHi);
    const role: CityLandmarkRingHint = dn < 0.30 || blk.kind === 'core' ? 'inner' : dn < 0.65 || blk.kind === 'commercial' ? 'middle' : 'outer';
    blockRng.reseedFromPrefix(seedH1, seedH2, seedH3, seedH4, blk.id, '::fine-urban-buildings-v15');
    const list = packBlockBuildings(blk, role, false, mpu, blockRng, ctx, cap, 'fb', dn, isImperial, Infinity);
    shapeFrontage(blk,list,mpu,layout.eraPreset,ctx);
    byBlock.set(blk.id, list);
    urbanCount += list.length;
  }

  // Large annexes can exhaust the global budget. Distribute reductions over
  // secondary buildings, keeping a street frontage in every inhabited block.
  const occupied = urbanCount > URBAN_MAX ? [...byBlock.values()].filter(l=>l.length).length : 0;
  const reserve = occupied <= URBAN_MAX ? 1 : 0;
  const ratio = urbanCount <= URBAN_MAX ? 1 : (URBAN_MAX-occupied*reserve)/(urbanCount-occupied*reserve);
  let carry=0.5;
  for (const list of byBlock.values()) {
    if (ratio<1 && list.length) {
      const share=carry+(list.length-reserve)*ratio;
      fitBuildingLimit(list,reserve+Math.floor(share),mpu);
      carry=share-Math.floor(share);
    }
    for(const b of list) buildings.push(b);
  }
  // Authored footprints are final and must survive the procedural roof budget.
  for (const block of blocks) if (isAuthored(block)) {
    byBlock.set(block.id,block.buildings);
    buildings.push(...block.buildings);
  }
  urbanCount=buildings.length;

  let suburbCount = 0;
  for (let si = 0; si < suburbZones.length; si += 1) {
    const sz = suburbZones[si];
    if (isAuthored(sz)) {
      byBlock.set(sz.id,sz.buildings);
      buildings.push(...sz.buildings);
      suburbCount+=sz.buildings.length;
      continue;
    }
    if (sz.kind !== 'residential' || buildings.length >= HARD_MAX) continue;
    blockRng.reseedFromPrefix(seedH1, seedH2, seedH3, seedH4, sz.id, '::fine-suburb-buildings-v15');
    let list = packBlockBuildings(sz, 'outer', true, mpu, blockRng, ctx, 3, 'fs', 1.0, false);
    if (buildings.length + list.length > HARD_MAX) list = list.slice(0, HARD_MAX - buildings.length);
    for (let k = 0; k < list.length; k += 1) buildings.push(list[k]);
    byBlock.set(sz.id, list);
    suburbCount += list.length;
  }

  return {
    result: {
      buildings,
      urbanCount,
      suburbCount,
      synthesisMs: Math.round((nowHighResMs() - t0) * 100) / 100,
    },
    byBlock,
  };
}

export function synthesizeFineUrbanBuildings(
  layout: StreetLayoutScene,
  seed?: string,
): FineUrbanBuildingSynthesisResult {
  if (layout.urbanPattern) return synthesizePatternBuildings(layout, seed);
  const cacheKey = seed ?? layout.fineBuildingSeed ?? '__default__';
  let bySeed = fineUrbanBuildingCache.get(layout);
  if (bySeed) {
    const hit = bySeed.get(cacheKey);
    if (hit) return hit;
  }
  const { result, byBlock } = synthesizeFineUrbanBuildingsImpl(layout, seed);
  fineBuildingsByBlock.set(result, byBlock);
  if (!bySeed) {
    bySeed = new Map();
    fineUrbanBuildingCache.set(layout, bySeed);
  }
  bySeed.set(cacheKey, result);
  return result;
}

/**
 * Finalizes post-landmark, post-building layout details:
 * - Converts any hollow parcel into a garden park (or bare stone `plaza` if `slum_tenement`, NEVER green park in slums!).
 * - Stores a compact representative subset of deterministic synthesized buildings.
 * - Generates 100% Poisson-disk organic clustered trees & restrained market stalls with exact building/landmark clearance.
 */
export function finalizeStreetLayoutBuildings(
  layout: StreetLayoutScene,
  width: number = DEFAULT_COORDINATE_WIDTH,
  height: number = DEFAULT_COORDINATE_HEIGHT,
  boundaryRing?: readonly Vec2[],
  wallSegCaches?: readonly WallSegCache[],
): void {
  if (layout.style === 'rural_village') return;
  const seed = layout.fineBuildingSeed;
  fineUrbanBuildingCache.delete(layout);
  buildingCtxCache.delete(layout);
  const { result: synth, ctx: synthCtx } = finalizeUrbanBlocksCold(layout, seed);

  // Build organic Poisson-clustered trees & market stalls AFTER final landmarks & buildings for zero clipping!
  const wallsList = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  const effectiveBoundary =
    boundaryRing && boundaryRing.length >= 3
      ? boundaryRing
      : wallsList[0]?.outerRing ?? makeRectPoly(width * 0.5, height * 0.5, width * 0.4, height * 0.4, 0);
  const effectiveWallCaches = wallSegCaches ?? buildWallSegCaches(wallsList, 5.5);
  const waterCaches = synthCtx
    ? synthCtx.waterCaches.filter((c) => c.open.length >= 3)
    : layout.waterFeatures.map((wf) => buildPolyCache(wf.polygon)).filter((c) => c.open.length >= 3);
  const ecoRng = FastXoshiroPrng.fromSeed(`${seed ?? 'eco-v15'}::poisson-ecology`);

  const isUnderworld = layout.tierMeta?.role === 'underworld' || (layout.tierMeta?.zIndex ?? 0) < 0;
  const isMultiTierLayout = Boolean(layout.tierMeta && layout.tierMeta.stackMode !== 'single');
  const maxTreesForTier = isMultiTierLayout
    ? (layout.tierMeta?.zIndex ?? 0) > 0
      ? 90
      : 280
    : 520;
  if (!isUnderworld) {
    // Emit market stalls BEFORE trees so any large empty non-slum plaza with < 2 stalls & low landmark coverage
    // converts cleanly into a landscaped garden park (eliminating empty blank urban voids!).
    layout.marketStalls = buildMarketStalls(
      layout.blocks,
      layout.metersPerUnit ?? 3.0,
      ecoRng.fork('stalls'),
      layout.landmarks ?? [],
      synth.buildings,
      waterCaches,
    );
    const lmOpenPolys: Array<{ open: Vec2[]; box: BBox4 }> = [];
    for (const lm of layout.landmarks ?? []) {
      const parts = lm.wings ? [lm.footprint, ...lm.wings] : [lm.footprint];
      for (const p of parts) {
        const open = stripClosingDuplicate(p);
        if (open.length >= 3) lmOpenPolys.push({ open, box: bboxOfPts(open) });
      }
    }
    const stallsList = layout.marketStalls ?? [];
    const isFortress = layout.settlementKind === 'fortress';
    for (const blk of layout.blocks) {
      if (
        isFortress ||
        blk.kind !== 'plaza' ||
        blk.zoneArchetype === 'slum_tenement' ||
        blk.id === 'plaza-ceremonial-forecourt' ||
        blk.id === 'plaza-citadel-2f-plinth' ||
        blk.id.includes('citadel-2f-plinth') ||
        blk.id.startsWith('plaza-bridgehead-')
      ) {
        continue;
      }
      const open = stripClosingDuplicate(blk.polygon);
      if (open.length < 3 || Math.abs(signedArea(open)) < 260) continue;
      let stallHits = 0;
      for (let si = 0; si < stallsList.length; si += 1) {
        const sc = stallsList[si].center;
        if (pointInOpenPolyXY(sc[0], sc[1], open)) {
          stallHits += 1;
          if (stallHits >= 2) break;
        }
      }
      if (stallHits >= 2) continue;
      // Estimate landmark coverage inside this plaza
      const bb = bboxOfPts(open);
      const nearLm: Vec2[][] = [];
      for (let li = 0; li < lmOpenPolys.length; li += 1) {
        const lp = lmOpenPolys[li];
        if (bb.maxX >= lp.box.minX && bb.minX <= lp.box.maxX && bb.maxY >= lp.box.minY && bb.minY <= lp.box.maxY) {
          nearLm.push(lp.open);
        }
      }
      if (nearLm.length === 0) {
        blk.kind = 'park';
        continue;
      }
      let insideN = 0;
      let lmHitN = 0;
      for (let iy = 0; iy < 5; iy += 1) {
        const sy = bb.minY + ((iy + 0.5) / 5) * (bb.maxY - bb.minY);
        for (let ix = 0; ix < 5; ix += 1) {
          const sx = bb.minX + ((ix + 0.5) / 5) * (bb.maxX - bb.minX);
          if (!pointInOpenPolyXY(sx, sy, open)) continue;
          insideN += 1;
          for (let li = 0; li < nearLm.length; li += 1) {
            if (pointInOpenPolyXY(sx, sy, nearLm[li])) {
              lmHitN += 1;
              break;
            }
          }
        }
      }
      if (insideN > 0 && lmHitN / insideN < 0.35) {
        blk.kind = 'park';
      }
    }
    layout.trees = buildClusteredTrees(
      width,
      height,
      effectiveBoundary,
      waterCaches,
      effectiveWallCaches,
      layout.suburbZones ?? [],
      layout.blocks,
      ecoRng,
      synth.buildings,
      layout.landmarks ?? [],
      layout.streets,
      maxTreesForTier,
      synthCtx
        ? {
            roads: synthCtx.roads,
            roadGrid: synthCtx.roadGrid,
            visitR: synthCtx.visitR,
            stamp: synthCtx.stamp,
          }
        : undefined,
      isFortress,
    );
  }
}
