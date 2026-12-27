/**
 * World Map Studio — Organic City Engine: Step 6d — Organic Curved-Street & Trapezoidal Perimeter Ring Packer
 * (`src/generators/city/trapezoidPacker.ts`)
 *
 * Pure TypeScript — ZERO React, ZERO DOM, ZERO browser globals.
 */

import type { StreetBlockKind } from '../../schema/engine-contract';
import type { Vec2 } from '../../schema/types';
import { clamp } from '../../engine/geometry';
import { normalizeAngle, r2 } from './shared';
import { pointInOpenPolyXY, segSegDistSqXY } from './geometry';
import { COTTAGE_SPEC, type UrbanFrontRoadSeg } from './buildingContext';
import {
  edgeCtx,
  edgePrepRes,
  eoAbsUx,
  eoAbsUy,
  eoBD,
  eoBW,
  eoHU,
  eoHV,
  eoU,
  eoUx,
  eoUy,
  eoV,
  fcESlope,
  fcEU0,
  fcEV0,
  fcEVHi,
  fcEVLo,
  fcLocalU,
  fcLocalV,
  growPlacedPool,
  lastBestUrbanIdx,
  minUrbanRoadDistFast,
  type PackBlockState,
  packGeneralCommit,
  packPerimeterCommit,
  packScratchQuad,
  plCap,
  plCx,
  plCy,
  plHd,
  plHw,
  plUx,
  plUy,
  type RingEdge,
} from './buildingPackState';

let packBlkCap = 128;

let packBlkLo = new Float64Array(packBlkCap);

let packBlkHi = new Float64Array(packBlkCap);

let packBlkLen = 0;

function pushPackBlkSpan(lo: number, hi: number): void {
  if (packBlkLen >= packBlkCap) {
    const next = packBlkCap * 2;
    const nLo = new Float64Array(next);
    const nHi = new Float64Array(next);
    nLo.set(packBlkLo);
    nHi.set(packBlkHi);
    packBlkLo = nLo;
    packBlkHi = nHi;
    packBlkCap = next;
  }
  packBlkLo[packBlkLen] = lo;
  packBlkHi[packBlkLen] = hi;
  packBlkLen += 1;
}

function ringFarEdgeDist(
  eAx: number,
  eAy: number,
  eBx: number,
  eBy: number,
  maxEdgeReach: number,
  localUrbanRoads: readonly UrbanFrontRoadSeg[],
): number {
  const eMinX = eAx < eBx ? eAx : eBx;
  const eMaxX = eAx > eBx ? eAx : eBx;
  const eMinY = eAy < eBy ? eAy : eBy;
  const eMaxY = eAy > eBy ? eAy : eBy;
  let minSegRoadD = Infinity;
  const n = localUrbanRoads.length;
  for (let ri = 0; ri < n; ri += 1) {
    const r = localUrbanRoads[ri];
    const hw = r.halfW;
    const cap = (minSegRoadD < maxEdgeReach ? minSegRoadD : maxEdgeReach) + hw;
    if (eMaxX + cap < r.minX || eMinX - cap > r.maxX || eMaxY + cap < r.minY || eMinY - cap > r.maxY) {
      continue;
    }
    const d2 = segSegDistSqXY(eAx, eAy, eBx, eBy, r.ax, r.ay, r.bx, r.by);
    if (d2 >= cap * cap) continue;
    const ed = Math.sqrt(d2) - hw;
    const clampedEd = ed > 0 ? ed : 0;
    if (clampedEd < minSegRoadD) {
      minSegRoadD = clampedEd;
      if (clampedEd === 0) break;
    }
  }
  return minSegRoadD;
}

function buildEdgeBlockedSpans(
  eoLen: number,
  eLen: number,
  hg: number,
  minGap: number,
  frontHiVal: number,
  frontOffLo: number,
  dAbsMinU: number,
  minJumpW: number,
): boolean {
  packBlkLen = 0;
  const v1 = frontHiVal + 0.04;
  const v2 = (frontHiVal + frontOffLo + dAbsMinU) * 0.5;
  const v3 = frontOffLo + dAbsMinU - 0.04;
  for (let k = 0; k < eoLen; k += 1) {
    const cV = eoV[k];
    const hV = eoHV[k];
    if (v3 <= cV - hV || v1 >= cV + hV) continue;
    const ax = eoAbsUx[k];
    const ay = eoAbsUy[k];
    const cU = eoU[k];
    if (ax < 1e-3 || ay < 1e-3) {
      const spanU = eoHU[k] + hg;
      const u0 = cU - spanU + 0.01;
      const u1 = cU + spanU + 0.005;
      if (u1 > u0 && u1 > 0 && u0 < eLen) {
        pushPackBlkSpan(u0 < 0 ? 0 : u0, u1 > eLen ? eLen : u1);
      }
    } else {
      const qUx = eoUx[k];
      const qUy = eoUy[k];
      const invUx = 1 / qUx;
      const invUy = 1 / qUy;
      const qHw = eoBW[k] - hg;
      const qHd = eoBD[k] - hg;
      for (let vi = 0; vi < 3; vi += 1) {
        const vT = vi === 0 ? v1 : vi === 1 ? v2 : v3;
        const dv = vT - cV;
        if ((dv < 0 ? -dv : dv) >= hV) continue;
        const c1 = dv * qUy;
        let a1 = (-qHw - c1) * invUx;
        let b1 = (qHw - c1) * invUx;
        if (a1 > b1) {
          const tmp = a1;
          a1 = b1;
          b1 = tmp;
        }
        const c2 = dv * qUx;
        let a2 = (c2 - qHd) * invUy;
        let b2 = (c2 + qHd) * invUy;
        if (a2 > b2) {
          const tmp = a2;
          a2 = b2;
          b2 = tmp;
        }
        const lo = a1 > a2 ? a1 : a2;
        const hi = b1 < b2 ? b1 : b2;
        if (hi <= lo) continue;
        const u0 = cU + lo + 0.01;
        const u1 = cU + hi + minGap + 0.01;
        if (u1 > u0 && u1 > 0 && u0 < eLen) {
          pushPackBlkSpan(u0 < 0 ? 0 : u0, u1 > eLen ? eLen : u1);
        }
      }
    }
  }
  if (packBlkLen > 1) {
    for (let i = 1; i < packBlkLen; i += 1) {
      const keyL = packBlkLo[i];
      const keyH = packBlkHi[i];
      let j = i - 1;
      while (j >= 0 && packBlkLo[j] > keyL) {
        packBlkLo[j + 1] = packBlkLo[j];
        packBlkHi[j + 1] = packBlkHi[j];
        j -= 1;
      }
      packBlkLo[j + 1] = keyL;
      packBlkHi[j + 1] = keyH;
    }
    let wr = 0;
    for (let i = 1; i < packBlkLen; i += 1) {
      if (packBlkLo[i] <= packBlkHi[wr] + 0.02) {
        if (packBlkHi[i] > packBlkHi[wr]) packBlkHi[wr] = packBlkHi[i];
      } else {
        wr += 1;
        packBlkLo[wr] = packBlkLo[i];
        packBlkHi[wr] = packBlkHi[i];
      }
    }
    packBlkLen = wr + 1;
  }
  if (packBlkLen > 0) {
    let cursor = 0;
    let hasFreeGap = false;
    for (let m = 0; m < packBlkLen; m += 1) {
      if (packBlkLo[m] - cursor >= minJumpW) {
        hasFreeGap = true;
        break;
      }
      if (packBlkHi[m] > cursor) cursor = packBlkHi[m];
    }
    if (!hasFreeGap && eLen - cursor < minJumpW) return false;
  }
  return true;
}

/** Cold <1% helper for non-convex Fc perimeter trials so packPerimeterRing stays tiny & deopt-free. */
function packPerimeterNonConvexStep(st: PackBlockState, kind: StreetBlockKind): number {
  const Fc = st.Fc;
  const fcOpen = st.fcOpen;
  const p0x = edgeCtx.p0x;
  const p0y = edgeCtx.p0y;
  const s = edgeCtx.s;
  const frontOff = edgeCtx.frontOff;
  const eTx = edgeCtx.eTx;
  const eTy = edgeCtx.eTy;
  const eNx = edgeCtx.eNx;
  const eNy = edgeCtx.eNy;
  const absETx = edgeCtx.absETx;
  const absETy = edgeCtx.absETy;
  const absENx = edgeCtx.absENx;
  const absENy = edgeCtx.absENy;
  const edgeRidge0 = edgeCtx.edgeRidge0;
  const wCand0 = edgeCtx.wCand0;
  const wCand1 = edgeCtx.wCand1;
  const wCand2 = edgeCtx.wCand2;
  const nTrials = edgeCtx.nTrials;
  const dTrial0 = edgeCtx.dTrial0;
  const dTrial1 = edgeCtx.dTrial1;
  const dTrial2 = edgeCtx.dTrial2;
  const hg = edgeCtx.hg;
  const eoLen = edgeCtx.eoLen;
  const eoOtherLen = edgeCtx.eoOtherLen;
  const trackPrevSameEdge = edgeCtx.trackPrevSameEdge;
  const baseRoadOff = edgeCtx.baseRoadOff;
  const frontFactorSafe = edgeCtx.frontFactorSafe;
  const maxEdgeFactor = edgeCtx.maxEdgeFactor;
  const needSFrontGuard = edgeCtx.needSFrontGuard;
  const c0RoadD = edgeCtx.c0RoadD;
  const c0BestIdx = edgeCtx.c0BestIdx;
  const c0Eave0 = edgeCtx.c0Eave0;
  const courtMinV = edgeCtx.courtMinV;
  let dIn0 = -1;
  let dIn1 = -1;
  let dIn2 = -1;
  let p3x0 = 0.5;
  let p3y0 = 0.5;
  let p3x1 = 0.5;
  let p3y1 = 0.5;
  let p3x2 = 0.5;
  let p3y2 = 0.5;
  packScratchQuad[0][0] = p0x;
  packScratchQuad[0][1] = p0y;
  for (let wi = 0; wi < 3; wi += 1) {
    const ww = wi === 0 ? wCand0 : wi === 1 ? wCand1 : wCand2;
    if (ww < 0) continue;
    const hw = ww * 0.5;
    const aW = hw + hg;
    const candU = s + hw;
    let wIn = -1;
    let p1x = 0.5;
    let p1y = 0.5;
    for (let ti = 0; ti < nTrials; ti += 1) {
      if (ti === 0 ? dIn0 === 0 : ti === 1 ? dIn1 === 0 : dIn2 === 0) continue;
      const dd = ti === 0 ? dTrial0 : ti === 1 ? dTrial1 : dTrial2;
      const minSide = ww < dd ? ww : dd;
      let needFrontCheck = !(baseRoadOff + dd * 0.5 <= frontFactorSafe * minSide);
      if (needSFrontGuard) {
        if (wi === 0 && ti === 0 && c0BestIdx >= 0) {
          const lim0 = maxEdgeFactor * c0Eave0;
          if (c0RoadD > lim0 + 1e-6) continue;
          if (c0RoadD <= lim0 - 1e-6) needFrontCheck = false;
        } else {
          const dw = (wCand0 - ww) * 0.5;
          const ddDiff = (dTrial0 - dd) * 0.5;
          const shift = Math.sqrt(dw * dw + ddDiff * ddDiff);
          if (c0RoadD - shift > maxEdgeFactor * Math.sqrt(ww * ww + dd * dd) + 0.01) continue;
        }
      }
      const hd = dd * 0.5;
      const aD = hd + hg;
      const candV = frontOff + hd;
      let hitObs = false;
      for (let k = 0; k < eoLen; k += 1) {
        const du = candU - eoU[k];
        if ((du < 0 ? -du : du) >= aW + eoHU[k]) continue;
        const dv = candV - eoV[k];
        if ((dv < 0 ? -dv : dv) >= aD + eoHV[k]) continue;
        const ax = eoAbsUx[k];
        const ay = eoAbsUy[k];
        const p1s = du * eoUx[k] + dv * eoUy[k];
        if ((p1s < 0 ? -p1s : p1s) >= eoBW[k] + aW * ax + aD * ay) continue;
        const p2s = -du * eoUy[k] + dv * eoUx[k];
        if ((p2s < 0 ? -p2s : p2s) >= eoBD[k] + aW * ay + aD * ax) continue;
        hitObs = true;
        break;
      }
      if (hitObs) continue;
      if (ti === 0) {
        if (dIn0 < 0) {
          p3x0 = p0x + eNx * dd;
          p3y0 = p0y + eNy * dd;
          dIn0 =
            p3x0 >= Fc.minX && p3x0 <= Fc.maxX && p3y0 >= Fc.minY && p3y0 <= Fc.maxY && pointInOpenPolyXY(p3x0, p3y0, fcOpen)
              ? 1
              : 0;
        }
        if (dIn0 === 0) continue;
      } else if (ti === 1) {
        if (dIn1 < 0) {
          p3x1 = p0x + eNx * dd;
          p3y1 = p0y + eNy * dd;
          dIn1 =
            p3x1 >= Fc.minX && p3x1 <= Fc.maxX && p3y1 >= Fc.minY && p3y1 <= Fc.maxY && pointInOpenPolyXY(p3x1, p3y1, fcOpen)
              ? 1
              : 0;
        }
        if (dIn1 === 0) continue;
      } else {
        if (dIn2 < 0) {
          p3x2 = p0x + eNx * dd;
          p3y2 = p0y + eNy * dd;
          dIn2 =
            p3x2 >= Fc.minX && p3x2 <= Fc.maxX && p3y2 >= Fc.minY && p3y2 <= Fc.maxY && pointInOpenPolyXY(p3x2, p3y2, fcOpen)
              ? 1
              : 0;
        }
        if (dIn2 === 0) continue;
      }
      if (wIn < 0) {
        p1x = p0x + eTx * ww;
        p1y = p0y + eTy * ww;
        wIn =
          p1x >= Fc.minX && p1x <= Fc.maxX && p1y >= Fc.minY && p1y <= Fc.maxY && pointInOpenPolyXY(p1x, p1y, fcOpen)
            ? 1
            : 0;
      }
      if (wIn === 0) break;
      const p2x = p1x + eNx * dd;
      const p2y = p1y + eNy * dd;
      if (
        p2x < Fc.minX ||
        p2x > Fc.maxX ||
        p2y < Fc.minY ||
        p2y > Fc.maxY ||
        !pointInOpenPolyXY(p2x, p2y, fcOpen)
      ) {
        continue;
      }
      packScratchQuad[1][0] = p1x;
      packScratchQuad[1][1] = p1y;
      packScratchQuad[2][0] = p2x;
      packScratchQuad[2][1] = p2y;
      packScratchQuad[3][0] = ti === 0 ? p3x0 : ti === 1 ? p3x1 : p3x2;
      packScratchQuad[3][1] = ti === 0 ? p3y0 : ti === 1 ? p3y1 : p3y2;
      // Default street-fronting roofs to parallel-to-street eaves-to-street ridges!
      const ridgeR2 = edgeRidge0;
      if (
        packPerimeterCommit(
          st,
          kind,
          ridgeR2,
          ww,
          dd,
          needFrontCheck,
          frontOff + dd < courtMinV,
          p0x + eTx * hw + eNx * hd,
          p0y + eTy * hw + eNy * hd,
          absETx * hw + absENx * hd,
          absETy * hw + absENy * hd,
        )
      ) {
        if (trackPrevSameEdge) packPerimeterRecordSameEdge(eoOtherLen, candU, candV, aW, aD);
        return ww;
      }
    }
  }
  return -1;
}

function packPerimeterEdgePrep(
  st: PackBlockState,
  e: RingEdge,
  maxEdgeReach: number,
  fastSafeEdgeD: number,
  maxCandV: number,
  hg: number,
  frontHiVal: number,
  dAbsMinU: number,
  minJumpW: number,
): void {
  const isSuburb = st.isSuburb;
  const localUrbanRoads = st.localUrbanRoads;
  const eAx = e.a[0];
  const eAy = e.a[1];
  const eBx = e.b[0];
  const eBy = e.b[1];
  const eTx = e.tx;
  const eTy = e.ty;
  const eNx = e.nx;
  const eNy = e.ny;
  let edgeRoadD = Infinity;
  if (!isSuburb && localUrbanRoads.length > 0) {
    const dM = minUrbanRoadDistFast((eAx + eBx) * 0.5, (eAy + eBy) * 0.5, localUrbanRoads);
    if (lastBestUrbanIdx > 0) {
      const idx = lastBestUrbanIdx;
      const tmp = localUrbanRoads[0];
      localUrbanRoads[0] = localUrbanRoads[idx];
      localUrbanRoads[idx] = tmp;
    }
    if (dM <= maxEdgeReach) {
      if (0 < st.blockMinEdgeRoadD) st.blockMinEdgeRoadD = 0;
      const r0 = localUrbanRoads[0];
      const r0hw = r0.halfW;
      const r0ax = r0.ax;
      const r0ay = r0.ay;
      const r0dx = r0.dx;
      const r0dy = r0.dy;
      const r0l2 = r0.l2;
      const dA0Cap = fastSafeEdgeD + r0hw;
      const dA0CapSq = dA0Cap * dA0Cap;
      let r0uA = r0l2 > 1e-12 ? ((eAx - r0ax) * r0dx + (eAy - r0ay) * r0dy) / r0l2 : 0;
      if (r0uA < 0) r0uA = 0;
      else if (r0uA > 1) r0uA = 1;
      const dA0qx = eAx - (r0ax + r0dx * r0uA);
      const dA0qy = eAy - (r0ay + r0dy * r0uA);
      const dA0Sq = dA0qx * dA0qx + dA0qy * dA0qy;
      let dA: number;
      if (dA0Sq <= dA0CapSq) {
        const d0 = Math.sqrt(dA0Sq) - r0hw;
        dA = d0 > 0 ? d0 : 0;
      } else {
        dA = minUrbanRoadDistFast(eAx, eAy, localUrbanRoads);
      }
      let r0uB = r0l2 > 1e-12 ? ((eBx - r0ax) * r0dx + (eBy - r0ay) * r0dy) / r0l2 : 0;
      if (r0uB < 0) r0uB = 0;
      else if (r0uB > 1) r0uB = 1;
      const dB0qx = eBx - (r0ax + r0dx * r0uB);
      const dB0qy = eBy - (r0ay + r0dy * r0uB);
      const dB0Sq = dB0qx * dB0qx + dB0qy * dB0qy;
      let dB: number;
      if (dB0Sq <= dA0CapSq) {
        const d0 = Math.sqrt(dB0Sq) - r0hw;
        dB = d0 > 0 ? d0 : 0;
      } else {
        dB = minUrbanRoadDistFast(eBx, eBy, localUrbanRoads);
      }
      edgeRoadD = dA > dB ? (dA > dM ? dA : dM) : dB > dM ? dB : dM;
    } else {
      const dA = minUrbanRoadDistFast(eAx, eAy, localUrbanRoads);
      const dB = minUrbanRoadDistFast(eBx, eBy, localUrbanRoads);
      if (dA > maxEdgeReach && dB > maxEdgeReach) {
        const minSegRoadD = ringFarEdgeDist(eAx, eAy, eBx, eBy, maxEdgeReach, localUrbanRoads);
        if (minSegRoadD < st.blockMinEdgeRoadD) st.blockMinEdgeRoadD = minSegRoadD;
        if (minSegRoadD > maxEdgeReach) {
          edgePrepRes.skip = true;
          return;
        }
      } else {
        const minEnd = dA < dB ? dA : dB;
        if (minEnd < st.blockMinEdgeRoadD) st.blockMinEdgeRoadD = minEnd;
      }
      edgeRoadD = dA > dB ? (dA > dM ? dA : dM) : dB > dM ? dB : dM;
    }
  }
  const placedLen = st.placedLen;
  let eoOtherLen = 0;
  let hasNonObb = false;
  if (placedLen >= plCap) growPlacedPool(placedLen + 16);
  for (let pi = 0; pi < placedLen; pi += 1) {
    const qHw = plHw[pi];
    if (qHw <= 0) {
      hasNonObb = true;
      continue;
    }
    const rx = plCx[pi] - eAx;
    const ry = plCy[pi] - eAy;
    const cu = rx * eTx + ry * eTy;
    const cv = rx * eNx + ry * eNy;
    const qUx = plUx[pi] * eTx + plUy[pi] * eTy;
    const qUy = plUx[pi] * eNx + plUy[pi] * eNy;
    const ax = qUx < 0 ? -qUx : qUx;
    const ay = qUy < 0 ? -qUy : qUy;
    const bW = qHw + hg;
    const bD = plHd[pi] + hg;
    const hU = bW * ax + bD * ay;
    const hV = bW * ay + bD * ax;
    if (cv - hV >= maxCandV || cu + hU <= -hg || cu - hU >= e.len + hg) continue;
    eoU[eoOtherLen] = cu;
    eoV[eoOtherLen] = cv;
    eoUx[eoOtherLen] = qUx;
    eoUy[eoOtherLen] = qUy;
    eoAbsUx[eoOtherLen] = ax;
    eoAbsUy[eoOtherLen] = ay;
    eoBW[eoOtherLen] = bW;
    eoBD[eoOtherLen] = bD;
    eoHU[eoOtherLen] = hU;
    eoHV[eoOtherLen] = hV;
    eoOtherLen += 1;
  }
  packBlkLen = 0;
  if (!isSuburb && eoOtherLen > 0 && frontHiVal + 0.1 < st.prof.frontOffLo + dAbsMinU) {
    if (!buildEdgeBlockedSpans(eoOtherLen, e.len, hg, st.minGap, frontHiVal, st.prof.frontOffLo, dAbsMinU, minJumpW)) {
      edgePrepRes.skip = true;
      return;
    }
  }
  let fcEdgeN = 0;
  let frontTwoFast = false;
  let fcMaxV = -Infinity;
  let band2MaxV = -Infinity;
  if (st.fcConvex) {
    const fcOpen = st.fcOpen;
    const fcLen = fcOpen.length;
    const fLo = st.prof.frontOffLo;
    for (let k = 0; k < fcLen; k += 1) {
      const rx = fcOpen[k][0] - eAx;
      const ry = fcOpen[k][1] - eAy;
      fcLocalU[k] = rx * eTx + ry * eTy;
      const lv = rx * eNx + ry * eNy;
      fcLocalV[k] = lv;
      if (lv > fcMaxV) fcMaxV = lv;
    }
    fcLocalU[fcLen] = fcLocalU[0];
    fcLocalV[fcLen] = fcLocalV[0];
    let fCnt = 0;
    let fI0 = -1;
    let fI1 = -1;
    for (let k = 0; k < fcLen; k += 1) {
      const v0 = fcLocalV[k];
      const v1 = fcLocalV[k + 1];
      const dv = v1 - v0;
      if (dv > 1e-7 || dv < -1e-7) {
        const vLo = v0 < v1 ? v0 : v1;
        const vHi = v0 > v1 ? v0 : v1;
        if (vHi <= fLo) continue;
        fcEVLo[fcEdgeN] = vLo;
        fcEVHi[fcEdgeN] = vHi;
        fcEV0[fcEdgeN] = v0;
        fcEU0[fcEdgeN] = fcLocalU[k];
        fcESlope[fcEdgeN] = (fcLocalU[k + 1] - fcLocalU[k]) / dv;
        if (vLo <= frontHiVal && vHi > fLo) {
          if (vLo <= fLo && vHi > frontHiVal) {
            if (fCnt === 0) fI0 = fcEdgeN;
            else if (fCnt === 1) fI1 = fcEdgeN;
          } else {
            fCnt = 99;
          }
          fCnt += 1;
        }
        fcEdgeN += 1;
      }
    }
    if (fCnt === 2 && fI0 >= 0 && fI1 >= 0) {
      frontTwoFast = true;
      edgeCtx.fV00 = fcEV0[fI0];
      edgeCtx.fU00 = fcEU0[fI0];
      edgeCtx.fSl0 = fcESlope[fI0];
      edgeCtx.fV01 = fcEV0[fI1];
      edgeCtx.fU01 = fcEU0[fI1];
      edgeCtx.fSl1 = fcESlope[fI1];
      let b2Max = fcEVHi[fI0] < fcEVHi[fI1] ? fcEVHi[fI0] : fcEVHi[fI1];
      for (let k = 0; k < fcEdgeN; k += 1) {
        if (k === fI0 || k === fI1) continue;
        if (fcEVLo[k] < b2Max) b2Max = fcEVLo[k];
      }
      band2MaxV = b2Max;
    }
  }
  edgeCtx.frontTwoFast = frontTwoFast;
  edgeCtx.fcMaxV = fcMaxV;
  edgeCtx.band2MaxV = band2MaxV;
  let courtMinV = Infinity;
  let courtMaxV = -Infinity;
  let courtMinU = Infinity;
  let courtMaxU = -Infinity;
  if (st.hasCourt) {
    const court = st.court;
    for (let k = 0; k < court.length; k += 1) {
      const rx = court[k][0] - eAx;
      const ry = court[k][1] - eAy;
      const cu = rx * eTx + ry * eTy;
      const cv = rx * eNx + ry * eNy;
      if (cv < courtMinV) courtMinV = cv;
      if (cv > courtMaxV) courtMaxV = cv;
      if (cu < courtMinU) courtMinU = cu;
      if (cu > courtMaxU) courtMaxU = cu;
    }
  }
  edgeCtx.courtMaxV = courtMaxV;
  edgeCtx.courtMinU = courtMinU;
  edgeCtx.courtMaxU = courtMaxU;
  edgePrepRes.skip = false;
  edgePrepRes.edgeRoadD = edgeRoadD;
  edgePrepRes.eoOtherLen = eoOtherLen;
  edgePrepRes.hasNonObb = hasNonObb;
  edgePrepRes.fcEdgeN = fcEdgeN;
  edgePrepRes.courtMinV = courtMinV;
}

function packPerimeterRecordSameEdge(
  eoOtherLen: number,
  candU: number,
  candV: number,
  aW: number,
  aD: number,
): void {
  if (eoOtherLen >= plCap) growPlacedPool(eoOtherLen + 16);
  eoU[eoOtherLen] = candU;
  eoV[eoOtherLen] = candV;
  eoUx[eoOtherLen] = 1;
  eoUy[eoOtherLen] = 0;
  eoAbsUx[eoOtherLen] = 1;
  eoAbsUy[eoOtherLen] = 0;
  eoBW[eoOtherLen] = aW;
  eoBD[eoOtherLen] = aD;
  eoHU[eoOtherLen] = aW;
  eoHV[eoOtherLen] = aD;
}

/** Multi-trial convex fallback helper when primary (wCand0, dTrial0) did not place (2 params, 0 stack-spill deopts!). */
function packPerimeterConvexFallback(st: PackBlockState, kind: StreetBlockKind): number {
  const p0x = edgeCtx.p0x;
  const p0y = edgeCtx.p0y;
  const s = edgeCtx.s;
  const frontOff = edgeCtx.frontOff;
  const fHi = edgeCtx.fHi;
  const eTx = edgeCtx.eTx;
  const eTy = edgeCtx.eTy;
  const eNx = edgeCtx.eNx;
  const eNy = edgeCtx.eNy;
  const absETx = edgeCtx.absETx;
  const absETy = edgeCtx.absETy;
  const absENx = edgeCtx.absENx;
  const absENy = edgeCtx.absENy;
  const edgeRidge0 = edgeCtx.edgeRidge0;
  const wCand0 = edgeCtx.wCand0;
  const wCand1 = edgeCtx.wCand1;
  const wCand2 = edgeCtx.wCand2;
  const nTrials = edgeCtx.nTrials;
  const dTrial0 = edgeCtx.dTrial0;
  const dTrial1 = edgeCtx.dTrial1;
  const dTrial2 = edgeCtx.dTrial2;
  const hg = edgeCtx.hg;
  const eoLen = edgeCtx.eoLen;
  const eoOtherLen = edgeCtx.eoOtherLen;
  const trackPrevSameEdge = edgeCtx.trackPrevSameEdge;
  const baseRoadOff = edgeCtx.baseRoadOff;
  const frontFactorSafe = edgeCtx.frontFactorSafe;
  const maxEdgeFactor = edgeCtx.maxEdgeFactor;
  const needSFrontGuard = edgeCtx.needSFrontGuard;
  const c0RoadD = edgeCtx.c0RoadD;
  const courtMinV = edgeCtx.courtMinV;
  const courtMaxV = edgeCtx.courtMaxV;
  const courtMinU = edgeCtx.courtMinU;
  const courtMaxU = edgeCtx.courtMaxU;
  const hasCourt = st.hasCourt;
  const court = st.court;
  const cMinX = st.courtMinX;
  const cMaxX = st.courtMaxX;
  const cMinY = st.courtMinY;
  const cMaxY = st.courtMaxY;
  const fcEdgeN = edgeCtx.fcEdgeN;
  const fcMaxV = edgeCtx.fcMaxV;
  const frontTwoFast = edgeCtx.frontTwoFast;
  const band2MaxV = edgeCtx.band2MaxV;
  const fV00 = edgeCtx.fV00;
  const fU00 = edgeCtx.fU00;
  const fSl0 = edgeCtx.fSl0;
  const fV01 = edgeCtx.fV01;
  const fU01 = edgeCtx.fU01;
  const fSl1 = edgeCtx.fSl1;
  let dIn0 = edgeCtx.dIn0;
  let dIn1 = -1;
  let dIn2 = -1;
  let bHi0 = edgeCtx.bHi0;
  let bHi1 = -Infinity;
  let bHi2 = -Infinity;
  let p3x0 = edgeCtx.p3x0;
  let p3y0 = edgeCtx.p3y0;
  let p3x1 = 0.5;
  let p3y1 = 0.5;
  let p3x2 = 0.5;
  let p3y2 = 0.5;
  packScratchQuad[0][0] = p0x;
  packScratchQuad[0][1] = p0y;
  for (let wi = 0; wi < 3; wi += 1) {
    const ww = wi === 0 ? wCand0 : wi === 1 ? wCand1 : wCand2;
    if (ww < 0 || s + ww >= fHi) continue;
    const hw = ww * 0.5;
    const aW = hw + hg;
    const candU = s + hw;
    const p1x = p0x + eTx * ww;
    const p1y = p0y + eTy * ww;
    const uOutCourt = !hasCourt || s + ww < courtMinU || s > courtMaxU;
    const tiStart = wi === 0 ? 1 : 0;
    for (let ti = tiStart; ti < nTrials; ti += 1) {
      if (ti === 0 ? dIn0 === 0 : ti === 1 ? dIn1 === 0 : dIn2 === 0) continue;
      const dd = ti === 0 ? dTrial0 : ti === 1 ? dTrial1 : dTrial2;
      const vBack = frontOff + dd;
      if (vBack >= fcMaxV) {
        if (ti === 0) dIn0 = 0;
        else if (ti === 1) dIn1 = 0;
        else dIn2 = 0;
        continue;
      }
      const minSide = ww < dd ? ww : dd;
      const needFrontCheck = !(baseRoadOff + dd * 0.5 <= frontFactorSafe * minSide);
      if (needSFrontGuard) {
        const dw = (wCand0 - ww) * 0.5;
        const ddDiff = (dTrial0 - dd) * 0.5;
        const shift = Math.sqrt(dw * dw + ddDiff * ddDiff);
        if (c0RoadD - shift > maxEdgeFactor * Math.sqrt(ww * ww + dd * dd) + 0.01) continue;
      }
      const hd = dd * 0.5;
      const aD = hd + hg;
      const candV = frontOff + hd;
      let hitObs = false;
      for (let k = 0; k < eoLen; k += 1) {
        const du = candU - eoU[k];
        if ((du < 0 ? -du : du) >= aW + eoHU[k]) continue;
        const dv = candV - eoV[k];
        if ((dv < 0 ? -dv : dv) >= aD + eoHV[k]) continue;
        const ax = eoAbsUx[k];
        const ay = eoAbsUy[k];
        const p1s = du * eoUx[k] + dv * eoUy[k];
        if ((p1s < 0 ? -p1s : p1s) >= eoBW[k] + aW * ax + aD * ay) continue;
        const p2s = -du * eoUy[k] + dv * eoUx[k];
        if ((p2s < 0 ? -p2s : p2s) >= eoBD[k] + aW * ay + aD * ax) continue;
        hitObs = true;
        break;
      }
      if (hitObs) continue;
      let bHi: number;
      const needBackEval = ti === 0 ? dIn0 < 0 : ti === 1 ? dIn1 < 0 : dIn2 < 0;
      if (needBackEval) {
        let uLo = Infinity;
        let uHi = -Infinity;
        if (frontTwoFast && vBack < band2MaxV) {
          const ua = fU00 + (vBack - fV00) * fSl0;
          const ub = fU01 + (vBack - fV01) * fSl1;
          uLo = ua < ub ? ua : ub;
          uHi = ua > ub ? ua : ub;
        } else {
          for (let k = 0; k < fcEdgeN; k += 1) {
            if (fcEVLo[k] <= vBack && fcEVHi[k] > vBack) {
              const u = fcEU0[k] + (vBack - fcEV0[k]) * fcESlope[k];
              if (u < uLo) uLo = u;
              if (u > uHi) uHi = u;
            }
          }
        }
        let inFlag = s > uLo && s < uHi ? 1 : 0;
        let px3 = 0.5;
        let py3 = 0.5;
        if (inFlag === 1) {
          px3 = p0x + eNx * dd;
          py3 = p0y + eNy * dd;
          // If back-left corner p3 is already inside courtyard, NO width ww at this depth dd can pass!
          if (
            hasCourt &&
            vBack >= courtMinV &&
            vBack <= courtMaxV &&
            s >= courtMinU &&
            s <= courtMaxU &&
            px3 >= cMinX &&
            px3 <= cMaxX &&
            py3 >= cMinY &&
            py3 <= cMaxY &&
            pointInOpenPolyXY(px3, py3, court)
          ) {
            inFlag = 0;
          }
        }
        if (ti === 0) {
          dIn0 = inFlag;
          bHi0 = uHi;
          p3x0 = px3;
          p3y0 = py3;
        } else if (ti === 1) {
          dIn1 = inFlag;
          bHi1 = uHi;
          p3x1 = px3;
          p3y1 = py3;
        } else {
          dIn2 = inFlag;
          bHi2 = uHi;
          p3x2 = px3;
          p3y2 = py3;
        }
        if (inFlag === 0) continue;
        bHi = uHi;
      } else {
        bHi = ti === 0 ? bHi0 : ti === 1 ? bHi1 : bHi2;
      }
      if (s + ww >= bHi) continue;
      const skipCourt = uOutCourt || vBack < courtMinV || frontOff > courtMaxV;
      packScratchQuad[1][0] = p1x;
      packScratchQuad[1][1] = p1y;
      packScratchQuad[2][0] = p1x + eNx * dd;
      packScratchQuad[2][1] = p1y + eNy * dd;
      packScratchQuad[3][0] = ti === 0 ? p3x0 : ti === 1 ? p3x1 : p3x2;
      packScratchQuad[3][1] = ti === 0 ? p3y0 : ti === 1 ? p3y1 : p3y2;
      const ridgeR2 = edgeRidge0;
      if (
        packPerimeterCommit(
          st,
          kind,
          ridgeR2,
          ww,
          dd,
          needFrontCheck,
          skipCourt,
          p0x + eTx * hw + eNx * hd,
          p0y + eTy * hw + eNy * hd,
          absETx * hw + absENx * hd,
          absETy * hw + absENy * hd,
        )
      ) {
        if (trackPrevSameEdge) packPerimeterRecordSameEdge(eoOtherLen, candU, candV, aW, aD);
        return ww;
      }
    }
  }
  return -1;
}

/** Compact monomorphic top-level perimeter-ring packer (small bytecode, low stack frame, 0 deopts!). */
export function packPerimeterRing(st: PackBlockState, order: readonly RingEdge[]): void {
  const prof = st.prof;
  const rng = st.rng;
  const isSuburb = st.isSuburb;
  const isOuterRes = st.isOuterRes;
  const invMpu = st.invMpu;
  const minGap = st.minGap;
  const gapLo = st.gapLo;
  const gapHi = st.gapHi;
  const depthScale = st.depthScale;
  const effCap = st.effCap;
  const targetCov = st.targetCov;
  const blockArea = st.blockArea;
  const localUrbanRoads = st.localUrbanRoads;
  const fcConvex = st.fcConvex;
  const fcOpen = st.fcOpen;
  const out = st.out;
  const isSlum = st.zone === 'slum_tenement';
  if (isSlum) rng.next();
  const absMinWU = Math.min(prof.narrowSpec.wMin, prof.spec.wMin, prof.altSpec.wMin) * 0.86 * invMpu;
  const frontFactorSafe = isSlum ? 1.32 : 1.30;
  const maxEdgeFactor = isSlum ? 1.34 : 1.32;
  const slumMinWU = 6.8 * invMpu;
  const slumSnapWU = 8.4 * invMpu;
  const slumTightDU = 10.2 * invMpu;
  const hg = minGap * 0.5;
  const frontLoVal = prof.frontOffLo;
  const frontHiVal = isOuterRes ? 0.18 : prof.frontOffHi;
  const maxPosWU = Math.max(prof.narrowSpec.wMax, prof.spec.wMax, prof.altSpec.wMax) * 1.12 * invMpu;
  const maxPosDU = Math.max(prof.narrowSpec.dMax, prof.spec.dMax, prof.altSpec.dMax) * depthScale * 1.06 * invMpu;
  const maxEdgeReach = maxEdgeFactor * Math.sqrt(maxPosWU * maxPosWU + maxPosDU * maxPosDU) + frontHiVal + maxPosDU * 0.5 + 0.08;
  const maxCandV = frontHiVal + maxPosDU + hg;
  const minSpecD = Math.min(prof.narrowSpec.dMin, prof.spec.dMin, prof.altSpec.dMin);
  const dAbsMinU =
    (isSlum
      ? Math.min(10.2, minSpecD * 0.90)
      : Math.max(8.5, minSpecD * 0.84)) * invMpu;
  const minJumpW = isSlum && slumMinWU < absMinWU ? slumMinWU : absMinWU;
  const fastSafeEdgeD = Math.max(0.55, frontFactorSafe * minJumpW - frontHiVal - maxPosDU * 0.5 - 0.16);
  const maxGuard = isSlum ? 86 : 56;
  const failStepFactor = isSlum ? 0.23 : 0.38;
  const failStepMin = isSlum ? 0.33 : 0.52;
  // Courtyard passage alleys (2.5–4.5m on normal wards; tight 1.6–2.4m tenement lanes in slums) separate party-wall clusters!
  const alleyLoU = (isSlum ? 1.6 : isOuterRes ? 2.7 : st.zone === 'workshop_harbor' ? 2.6 : 2.5) * invMpu;
  const alleyHiU = (isSlum ? 2.4 : isOuterRes ? 3.8 : st.zone === 'workshop_harbor' ? 3.6 : 3.2) * invMpu;
  const clusterMinN = isSlum ? 5 : 4;
  const clusterMaxN = isSlum ? 9 : isOuterRes ? 7 : 8;
  const trackPrevSameEdge = gapLo < minGap;
  const targetArea = targetCov * blockArea;
  const hasCourt = st.hasCourt;
  const court = st.court;
  const cMinX = st.courtMinX;
  const cMaxX = st.courtMaxX;
  const cMinY = st.courtMinY;
  const cMaxY = st.courtMaxY;
  edgeCtx.hg = hg;
  edgeCtx.trackPrevSameEdge = trackPrevSameEdge;
  edgeCtx.frontFactorSafe = frontFactorSafe;
  edgeCtx.maxEdgeFactor = maxEdgeFactor;

  for (let ei = 0; ei < order.length; ei += 1) {
    if (out.length >= effCap || st.coveredArea >= targetArea) break;
    const e = order[ei];
    packPerimeterEdgePrep(st, e, maxEdgeReach, fastSafeEdgeD, maxCandV, hg, frontHiVal, dAbsMinU, minJumpW);
    if (edgePrepRes.skip) continue;
    const eAx = e.a[0];
    const eAy = e.a[1];
    const eTx = e.tx;
    const eTy = e.ty;
    const eNx = e.nx;
    const eNy = e.ny;
    const absETx = eTx < 0 ? -eTx : eTx;
    const absETy = eTy < 0 ? -eTy : eTy;
    const absENx = eNx < 0 ? -eNx : eNx;
    const absENy = eNy < 0 ? -eNy : eNy;
    const edgeRoadD = edgePrepRes.edgeRoadD;
    const eoOtherLen = edgePrepRes.eoOtherLen;
    let eoLen = eoOtherLen;
    const fcEdgeN = edgePrepRes.fcEdgeN;
    const courtMinV = edgePrepRes.courtMinV;
    const courtMaxV = edgeCtx.courtMaxV;
    const courtMinU = edgeCtx.courtMinU;
    const courtMaxU = edgeCtx.courtMaxU;
    const needSFrontGuard = !isSuburb && localUrbanRoads.length > 0 && edgeRoadD > frontFactorSafe * minJumpW;
    const edgeAng = Math.atan2(eTy, eTx);
    const edgeRidge0 = r2(normalizeAngle(edgeAng));
    edgeCtx.eTx = eTx;
    edgeCtx.eTy = eTy;
    edgeCtx.eNx = eNx;
    edgeCtx.eNy = eNy;
    edgeCtx.absETx = absETx;
    edgeCtx.absETy = absETy;
    edgeCtx.absENx = absENx;
    edgeCtx.absENy = absENy;
    edgeCtx.edgeRidge0 = edgeRidge0;
    edgeCtx.eoOtherLen = eoOtherLen;
    edgeCtx.needSFrontGuard = needSFrontGuard;
    edgeCtx.courtMinV = courtMinV;
    edgeCtx.fcEdgeN = fcEdgeN;
    const frontTwoFast = edgeCtx.frontTwoFast;
    const fcMaxV = edgeCtx.fcMaxV;
    const band2MaxV = edgeCtx.band2MaxV;
    const fV00 = edgeCtx.fV00;
    const fU00 = edgeCtx.fU00;
    const fSl0 = edgeCtx.fSl0;
    const fV01 = edgeCtx.fV01;
    const fU01 = edgeCtx.fU01;
    const fSl1 = edgeCtx.fSl1;
    // Detect oblique / curved-street edge fan slopes along convex organic blocks so lots taper
    // smoothly along corner bisectors into non-90° trapezoids following curved streets!
    let edgeHasFan = false;
    let fanU0 = 0;
    let fanSpanInv = 0;
    let fanSlopeL = 0;
    let fanSlopeR = 0;
    if (!isSuburb && !st.isImperial && fcConvex && fcEdgeN >= 2) {
      const vFProbe = frontLoVal;
      const vBProbe = Math.min(fcMaxV - 0.15, vFProbe + Math.max(1.2, prof.spec.dMin * depthScale * invMpu));
      const dvP = vBProbe - vFProbe;
      if (dvP >= 1.0) {
        let uLoF = Infinity;
        let uHiF = -Infinity;
        let uLoB = Infinity;
        let uHiB = -Infinity;
        for (let k = 0; k < fcEdgeN; k += 1) {
          if (fcEVLo[k] <= vFProbe && fcEVHi[k] > vFProbe) {
            const u = fcEU0[k] + (vFProbe - fcEV0[k]) * fcESlope[k];
            if (u < uLoF) uLoF = u;
            if (u > uHiF) uHiF = u;
          }
          if (fcEVLo[k] <= vBProbe && fcEVHi[k] > vBProbe) {
            const u = fcEU0[k] + (vBProbe - fcEV0[k]) * fcESlope[k];
            if (u < uLoB) uLoB = u;
            if (u > uHiB) uHiB = u;
          }
        }
        const fSpan = uHiF - uLoF;
        if (fSpan >= 2.0 && uHiB > uLoB + 0.8) {
          const slL = clamp((uLoB - uLoF) / dvP, -0.44, 0.44);
          const slR = clamp((uHiB - uHiF) / dvP, -0.44, 0.44);
          if (Math.abs(slL) >= 0.075 || Math.abs(slR) >= 0.075) {
            edgeHasFan = true;
            fanU0 = uLoF;
            fanSpanInv = 1 / fSpan;
            fanSlopeL = slL;
            fanSlopeR = slR;
          }
        }
      }
    }
    let s = rng.range(0.01, isSuburb ? 1.6 : 0.06);
    let guard = 0;
    let clusterLeft = isSuburb ? 1 : rng.nextInt(clusterMinN, clusterMaxN);
    let prevDepthM = -1;
    let prevTier = -1;
    const nBlk = packBlkLen;
    const eLen = e.len;
    const eLim = eLen - 0.35;
    while (s < eLim && out.length < effCap && st.coveredArea < targetArea && guard < maxGuard) {
      if (nBlk > 0) {
        for (let m = 0; m < nBlk; m += 1) {
          if (s < packBlkHi[m] && s + minJumpW > packBlkLo[m]) {
            s = packBlkHi[m];
            prevDepthM = -1;
          }
        }
        if (eLen - s < minJumpW) break;
      }
      guard += 1;
      let curTier = 1;
      let baseSpec = COTTAGE_SPEC;
      if (!isSuburb) {
        const tierRoll = rng.next();
        // Authentic medieval street rhythm: mix narrow shopfronts, townhouses & wide guildhalls/manors
        curTier = st.historicFrontage
          ? tierRoll < 0.67 ? 0 : tierRoll < 0.86 ? 1 : 2
          : isSlum
          ? tierRoll < 0.36 ? 0 : tierRoll < 0.74 ? 1 : 2
          : st.zone === 'commercial_bustling' || st.zone === 'workshop_harbor'
            ? tierRoll < 0.34 ? 0 : tierRoll < 0.73 ? 1 : 2
            : tierRoll < 0.38 ? 0 : tierRoll < 0.74 ? 1 : 2;
        // Avoid monotonous runs of 3 identical wide bays in a row
        if (curTier === 2 && prevTier === 2 && rng.chance(0.65)) curTier = 0;
        baseSpec = curTier === 0 ? prof.narrowSpec : curTier === 1 ? prof.spec : prof.altSpec;
      }
      const remain = eLen - s;
      const minWU = baseSpec.wMin * invMpu;
      if (remain < absMinWU) break;
      let rawDSamp = rng.range(baseSpec.dMin, baseSpec.dMax) * depthScale;
      // Stepped rear facades (±1.8m–4.0m depth contrast against previous party-wall neighbor!)
      if (!isSuburb && prevDepthM > 0 && Math.abs(rawDSamp - prevDepthM) < 1.8) {
        const stepM = rng.range(2.0, 3.8);
        const dLoS = baseSpec.dMin * depthScale * 0.90;
        const dHiS = baseSpec.dMax * depthScale * 1.05;
        const upCand = prevDepthM + stepM;
        const dnCand = prevDepthM - stepM;
        if (upCand <= dHiS && (dnCand < dLoS || rng.chance(0.5))) rawDSamp = upCand;
        else if (dnCand >= dLoS) rawDSamp = dnCand;
        else rawDSamp = Math.abs(dHiS - prevDepthM) >= Math.abs(prevDepthM - dLoS) ? dHiS : dLoS;
      }
      const wSamp = rng.range(baseSpec.wMin, baseSpec.wMax) * invMpu;
      const frontOff = rng.range(frontLoVal, frontHiVal);

      // Test p0Inside IMMEDIATELY (before wasting depth/width/p0 math on ~20% rejected corner steps!)
      let p0Inside = false;
      let fHi = Infinity;
      let p0x = 0.5;
      let p0y = 0.5;
      if (frontTwoFast) {
        const ua = fU00 + (frontOff - fV00) * fSl0;
        const ub = fU01 + (frontOff - fV01) * fSl1;
        const uLo = ua < ub ? ua : ub;
        const uHi = ua > ub ? ua : ub;
        p0Inside = s > uLo && s < uHi;
        fHi = uHi;
      } else if (fcConvex) {
        let uLo = Infinity;
        let uHi = -Infinity;
        for (let k = 0; k < fcEdgeN; k += 1) {
          if (fcEVLo[k] <= frontOff && fcEVHi[k] > frontOff) {
            const u = fcEU0[k] + (frontOff - fcEV0[k]) * fcESlope[k];
            if (u < uLo) uLo = u;
            if (u > uHi) uHi = u;
          }
        }
        p0Inside = s > uLo && s < uHi;
        fHi = uHi;
      } else {
        p0x = eAx + eTx * s + eNx * frontOff;
        p0y = eAy + eTy * s + eNy * frontOff;
        const Fc = st.Fc;
        p0Inside =
          p0x >= Fc.minX &&
          p0x <= Fc.maxX &&
          p0y >= Fc.minY &&
          p0y <= Fc.maxY &&
          pointInOpenPolyXY(p0x, p0y, fcOpen);
      }
      if (!p0Inside) {
        const failStep = minWU * failStepFactor;
        s += failStep > failStepMin ? failStep : failStepMin;
        continue;
      }

      const dLoC = baseSpec.dMin * 0.92;
      const dHiC = baseSpec.dMax * 1.05;
      const rawD = rawDSamp < dLoC ? dLoC : rawDSamp > dHiC ? dHiC : rawDSamp;
      const dFull = rawD * invMpu;
      const dMidU = rawD * 0.88 * invMpu;
      const dMinU = Math.max(st.zone === 'workshop_harbor' ? 22.6 : st.zone === 'commercial_bustling' ? 19.6 : 8.5, baseSpec.dMin * (st.zone === 'commercial_bustling' || st.zone === 'workshop_harbor' ? 0.94 : 0.84)) * invMpu;
      const dSlumTightU = isSlum ? slumTightDU : dMinU;
      let w = wSamp < remain ? wSamp : remain;
      if (remain - w < absMinWU && remain <= baseSpec.wMax * invMpu * 1.12) {
        w = remain;
      }
      const nTrials = isSlum ? 3 : dFull > dMinU + 0.16 ? 2 : 1;
      const dTrial0 = dFull;
      const dTrial1 = isSlum ? dMidU : dMinU;
      const dTrial2 = dSlumTightU;
      const narrowFallbackU = Math.max(absMinWU, prof.narrowSpec.wMin * invMpu);
      const wCand0 = w;
      const midFallbackU = prof.spec.wMin * 0.94 * invMpu;
      const wCand1 =
        remain < midFallbackU && remain >= narrowFallbackU
          ? remain
          : w > narrowFallbackU * 1.08
            ? Math.min(remain, Math.max(st.zone === 'commercial_bustling' ? midFallbackU : narrowFallbackU, Math.min(midFallbackU, w * 0.60)))
            : -1.5;
      const wCand2 = isSlum && remain >= slumMinWU ? Math.min(remain, slumSnapWU) : -1.5;

      if (fcConvex) {
        p0x = eAx + eTx * s + eNx * frontOff;
        p0y = eAy + eTy * s + eNy * frontOff;
      }

      let ok = false;
      let usedW = w;
      const baseRoadOff = edgeRoadD + frontOff + 0.15;
      let c0RoadD = -1.5;
      let c0BestIdx = -1;
      let c0Eave0 = 0.5;
      if (needSFrontGuard) {
        const c0x = p0x + eTx * (wCand0 * 0.5) + eNx * (dFull * 0.5);
        const c0y = p0y + eTy * (wCand0 * 0.5) + eNy * (dFull * 0.5);
        c0RoadD = minUrbanRoadDistFast(c0x, c0y, localUrbanRoads);
        c0BestIdx = lastBestUrbanIdx;
        const minTW = wCand2 > 0 ? wCand2 : wCand1 > 0 ? wCand1 : wCand0;
        const minTD = nTrials === 3 ? dTrial2 : nTrials === 2 ? dTrial1 : dTrial0;
        const sDw = (wCand0 - minTW) * 0.5;
        const sDd = (dFull - minTD) * 0.5;
        const maxShift = Math.sqrt(sDw * sDw + sDd * sDd);
        const maxCandDiag = Math.sqrt(wCand0 * wCand0 + dFull * dFull);
        if (c0RoadD > maxEdgeFactor * maxCandDiag + maxShift + 0.01) {
          p0Inside = false;
        } else if (c0BestIdx >= 0) {
          const rb = localUrbanRoads[c0BestIdx];
          const pW = -eTx * rb.ty + eTy * rb.tx;
          const pD = -eNx * rb.ty + eNy * rb.tx;
          c0Eave0 = wCand0 * (pW < 0 ? -pW : pW) + dFull * (pD < 0 ? -pD : pD);
        }
      }
      if (p0Inside) {
        if (!fcConvex) {
          edgeCtx.p0x = p0x;
          edgeCtx.p0y = p0y;
          edgeCtx.s = s;
          edgeCtx.frontOff = frontOff;
          edgeCtx.wCand0 = wCand0;
          edgeCtx.wCand1 = wCand1;
          edgeCtx.wCand2 = wCand2;
          edgeCtx.nTrials = nTrials;
          edgeCtx.dTrial0 = dTrial0;
          edgeCtx.dTrial1 = dTrial1;
          edgeCtx.dTrial2 = dTrial2;
          edgeCtx.eoLen = eoLen;
          edgeCtx.baseRoadOff = baseRoadOff;
          edgeCtx.c0RoadD = c0RoadD;
          edgeCtx.c0BestIdx = c0BestIdx;
          edgeCtx.c0Eave0 = c0Eave0;
          const placedW = packPerimeterNonConvexStep(st, baseSpec.kind);
          if (placedW > 0) {
            if (trackPrevSameEdge) eoLen = eoOtherLen + 1;
            usedW = placedW;
            ok = true;
          }
        } else {
          let dIn0 = -1;
          let bHi0 = -Infinity;
          let p3x0 = 0.5;
          let p3y0 = 0.5;
          const vBack0 = frontOff + dTrial0;

          // Curved-street / oblique-corner trapezoidal lot packing along local fan bisectors
          if (edgeHasFan && vBack0 < fcMaxV) {
            const wwTry0 = Math.min(wCand0, fHi - s - 0.04);
            const wwTry1 = wCand1 > 0 ? Math.min(wCand1, fHi - s - 0.04) : -1;
            for (let wiF = 0; wiF < 2 && !ok; wiF += 1) {
              const wwF = wiF === 0 ? wwTry0 : wwTry1;
              if (wwF < absMinWU) continue;
              const t0 = clamp((s - fanU0) * fanSpanInv, 0, 1);
              const t1 = clamp((s + wwF - fanU0) * fanSpanInv, 0, 1);
              let sL = fanSlopeL + (fanSlopeR - fanSlopeL) * t0;
              let sR = fanSlopeL + (fanSlopeR - fanSlopeL) * t1;
              // On blocks with an oblique/curved corner and a near-orthogonal corner,
              // carry an inward-leaning bisector taper (> 9 deg) that stays strictly clear of the
              // previously committed left neighbor while tapering smoothly along curved street arcs!
              if (Math.abs(sL) < 0.155 && Math.abs(sR) < 0.155) {
                const domSlope = Math.abs(fanSlopeL) >= Math.abs(fanSlopeR) ? fanSlopeL : fanSlopeR;
                if (Math.abs(domSlope) >= 0.075) {
                  if (domSlope > 0) sL = 0.19;
                  else sR = -0.19;
                } else {
                  continue;
                }
              }
              for (let ti = 0; ti < Math.min(2, nTrials) && !ok; ti += 1) {
                const dd = ti === 0 ? dTrial0 : dTrial1;
                const vBackT = frontOff + dd;
                if (vBackT >= fcMaxV) continue;
                let uLoB = Infinity;
                let uHiB = -Infinity;
                if (frontTwoFast && vBackT < band2MaxV) {
                  const ua = fU00 + (vBackT - fV00) * fSl0;
                  const ub = fU01 + (vBackT - fV01) * fSl1;
                  uLoB = ua < ub ? ua : ub;
                  uHiB = ua > ub ? ua : ub;
                } else {
                  for (let k = 0; k < fcEdgeN; k += 1) {
                    if (fcEVLo[k] <= vBackT && fcEVHi[k] > vBackT) {
                      const u = fcEU0[k] + (vBackT - fcEV0[k]) * fcESlope[k];
                      if (u < uLoB) uLoB = u;
                      if (u > uHiB) uHiB = u;
                    }
                  }
                }
                const uFL = s;
                const uFR = s + wwF;
                const uBL = clamp(uFL + sL * dd, uLoB + 0.06, uHiB - 0.06);
                const uBR = clamp(uFR + sR * dd, uLoB + 0.06, uHiB - 0.06);
                const backW = uBR - uBL;
                const minBackFrac = isSlum ? 0.85 : 0.46;
                const maxBackWU = !st.isImperial && baseSpec.kind === 'residential' ? Math.min(wwF * 1.62, 34.5 * invMpu) : wwF * 1.62;
                if (
                  backW >= Math.max(5.05 * invMpu, wwF * minBackFrac) &&
                  backW <= maxBackWU &&
                  (Math.abs(uBL - uFL) >= dd * 0.152 || Math.abs(uBR - uFR) >= dd * 0.152)
                ) {
                  const trapQuad: Vec2[] = [
                    [eAx + eTx * uFL + eNx * frontOff, eAy + eTy * uFL + eNy * frontOff],
                    [eAx + eTx * uFR + eNx * frontOff, eAy + eTy * uFR + eNy * frontOff],
                    [eAx + eTx * uBR + eNx * vBackT, eAy + eTy * uBR + eNy * vBackT],
                    [eAx + eTx * uBL + eNx * vBackT, eAy + eTy * uBL + eNy * vBackT],
                  ];
                  if (packGeneralCommit(st, trapQuad, baseSpec.kind, edgeRidge0, true, -1, 0, 0, true)) {
                    edgePrepRes.hasNonObb = true;
                    usedW = wwF;
                    ok = true;
                  }
                }
              }
            }
          }

          if (ok) {
            // Committed curved-street fan trapezoid!
          } else if (vBack0 >= fcMaxV) {
            dIn0 = 0;
          } else if (s + wCand0 < fHi) {
            const ww = wCand0;
            const dd = dTrial0;
            const minSide = ww < dd ? ww : dd;
            let needFrontCheck = !(baseRoadOff + dd * 0.5 <= frontFactorSafe * minSide);
            let frontPass = true;
            if (needSFrontGuard) {
              if (c0BestIdx >= 0) {
                const lim0 = maxEdgeFactor * c0Eave0;
                if (c0RoadD > lim0 + 1e-6) frontPass = false;
                else if (c0RoadD <= lim0 - 1e-6) needFrontCheck = false;
              } else if (c0RoadD > maxEdgeFactor * Math.sqrt(ww * ww + dd * dd) + 0.01) {
                frontPass = false;
              }
            }
            if (frontPass) {
              const hw = ww * 0.5;
              const hd = dd * 0.5;
              const aW = hw + hg;
              const aD = hd + hg;
              const candU = s + hw;
              const candV = frontOff + hd;
              let hitObs = false;
              for (let k = 0; k < eoLen; k += 1) {
                const du = candU - eoU[k];
                if ((du < 0 ? -du : du) >= aW + eoHU[k]) continue;
                const dv = candV - eoV[k];
                if ((dv < 0 ? -dv : dv) >= aD + eoHV[k]) continue;
                const ax = eoAbsUx[k];
                const ay = eoAbsUy[k];
                const p1s = du * eoUx[k] + dv * eoUy[k];
                if ((p1s < 0 ? -p1s : p1s) >= eoBW[k] + aW * ax + aD * ay) continue;
                const p2s = -du * eoUy[k] + dv * eoUx[k];
                if ((p2s < 0 ? -p2s : p2s) >= eoBD[k] + aW * ay + aD * ax) continue;
                hitObs = true;
                break;
              }
              if (!hitObs) {
                let uLo = Infinity;
                let uHi = -Infinity;
                if (frontTwoFast && vBack0 < band2MaxV) {
                  const ua = fU00 + (vBack0 - fV00) * fSl0;
                  const ub = fU01 + (vBack0 - fV01) * fSl1;
                  uLo = ua < ub ? ua : ub;
                  uHi = ua > ub ? ua : ub;
                } else {
                  for (let k = 0; k < fcEdgeN; k += 1) {
                    if (fcEVLo[k] <= vBack0 && fcEVHi[k] > vBack0) {
                      const u = fcEU0[k] + (vBack0 - fcEV0[k]) * fcESlope[k];
                      if (u < uLo) uLo = u;
                      if (u > uHi) uHi = u;
                    }
                  }
                }
                dIn0 = s > uLo && s < uHi ? 1 : 0;
                bHi0 = uHi;
                if (dIn0 === 1) {
                  p3x0 = p0x + eNx * dd;
                  p3y0 = p0y + eNy * dd;
                  if (
                    hasCourt &&
                    vBack0 >= courtMinV &&
                    vBack0 <= courtMaxV &&
                    s >= courtMinU &&
                    s <= courtMaxU &&
                    p3x0 >= cMinX &&
                    p3x0 <= cMaxX &&
                    p3y0 >= cMinY &&
                    p3y0 <= cMaxY &&
                    pointInOpenPolyXY(p3x0, p3y0, court)
                  ) {
                    dIn0 = 0;
                  }
                }
                if (dIn0 === 1 && s + ww < bHi0) {
                  const skipCourt = !hasCourt || vBack0 < courtMinV || frontOff > courtMaxV || s + ww < courtMinU || s > courtMaxU;
                  const p1x = p0x + eTx * ww;
                  const p1y = p0y + eTy * ww;
                  packScratchQuad[0][0] = p0x;
                  packScratchQuad[0][1] = p0y;
                  packScratchQuad[1][0] = p1x;
                  packScratchQuad[1][1] = p1y;
                  packScratchQuad[2][0] = p1x + eNx * dd;
                  packScratchQuad[2][1] = p1y + eNy * dd;
                  packScratchQuad[3][0] = p3x0;
                  packScratchQuad[3][1] = p3y0;
                  // Parallel-to-street eaves-to-street ridge orientation
                  const ridgeR2 = edgeRidge0;
                  if (
                    packPerimeterCommit(
                      st,
                      baseSpec.kind,
                      ridgeR2,
                      ww,
                      dd,
                      needFrontCheck,
                      skipCourt,
                      p0x + eTx * hw + eNx * hd,
                      p0y + eTy * hw + eNy * hd,
                      absETx * hw + absENx * hd,
                      absETy * hw + absENy * hd,
                    )
                  ) {
                    if (trackPrevSameEdge) {
                      packPerimeterRecordSameEdge(eoOtherLen, candU, candV, aW, aD);
                      eoLen = eoOtherLen + 1;
                    }
                    usedW = ww;
                    ok = true;
                  }
                }
              }
            }
          }
          if (!ok && (nTrials > 1 || wCand1 >= 0 || wCand2 >= 0)) {
            edgeCtx.p0x = p0x;
            edgeCtx.p0y = p0y;
            edgeCtx.s = s;
            edgeCtx.frontOff = frontOff;
            edgeCtx.fHi = fHi;
            edgeCtx.wCand0 = wCand0;
            edgeCtx.wCand1 = wCand1;
            edgeCtx.wCand2 = wCand2;
            edgeCtx.nTrials = nTrials;
            edgeCtx.dTrial0 = dTrial0;
            edgeCtx.dTrial1 = dTrial1;
            edgeCtx.dTrial2 = dTrial2;
            edgeCtx.eoLen = eoLen;
            edgeCtx.baseRoadOff = baseRoadOff;
            edgeCtx.c0RoadD = c0RoadD;
            edgeCtx.dIn0 = dIn0;
            edgeCtx.bHi0 = bHi0;
            edgeCtx.p3x0 = p3x0;
            edgeCtx.p3y0 = p3y0;
            const placedW = packPerimeterConvexFallback(st, baseSpec.kind);
            if (placedW > 0) {
              if (trackPrevSameEdge) eoLen = eoOtherLen + 1;
              usedW = placedW;
              ok = true;
            }
          }
        }
      }
      if (ok) {
        prevDepthM = rawD;
        prevTier = curTier;
        let adv: number;
        if (isSuburb || isSlum) {
          adv = rng.range(gapLo, gapHi);
        } else {
          clusterLeft -= 1;
          if (clusterLeft > 0) {
            // Flush abutting party wall (0.02–0.11u, strictly <= 0.18u!)
            adv = rng.range(gapLo, gapHi);
          } else {
            // Courtyard passage alley (穿堂窄巷, 2.5–4.5m) leading into the enclosed block courtyard!
            adv = rng.range(alleyLoU, alleyHiU);
            clusterLeft = rng.nextInt(clusterMinN, clusterMaxN);
            prevDepthM = -1;
          }
        }
        s += usedW + adv;
      } else {
        const failStep = Math.min(minWU, narrowFallbackU) * failStepFactor;
        s += failStep > failStepMin ? failStep : failStepMin;
        prevDepthM = -1;
      }
    }
  }
}
