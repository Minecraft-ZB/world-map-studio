/**
 * World Map Studio — Organic City Engine: Step 6e — Noble Estates, Acute Corner Wedges, Interior Infill & Block Packing
 * (`src/generators/city/buildingSynthesis.ts`)
 *
 * Pure TypeScript — ZERO React, ZERO DOM, ZERO browser globals.
 */

import type {
  CityLandmarkRingHint,
  CityUrbanZoneArchetype,
  StreetBlockKind,
  StreetBlockZone,
  StreetBuildingFootprint,
} from '../../schema/engine-contract';
import type { Vec2 } from '../../schema/types';
import { clamp, dist, polygonCentroid } from '../../engine/geometry';
import type { Prng } from '../../engine/prng';
import {
  EMPTY_POLY,
  normalizeAngle,
  r2,
  ROOF_PALETTES_BY_ZONE,
  stripClosingDuplicate,
} from './shared';
import {
  bboxGap4,
  bboxOfPts,
  bboxOutsidePolyBands,
  insetConvexPair,
  insetConvexPolyFast,
  makeFlatPolyCache,
  pointInPolyCache,
  pointToSegDistSq,
  type PolyCache,
  polyCacheWithinDist,
  polySegCloserThan,
  segSegDistSqXY,
  signedArea,
} from './geometry';
import { insetPolygonByHalfPlanes, makeRectPoly, polyHitsWater } from './polylineOps';
import { longestEdgeAngle } from './obstacleBsp';
import {
  type BuildingCtx,
  isPolyStreetFronted,
  makeLShapeManorPoly,
  makeUShapePoly,
  ZONE_PROFILES,
} from './buildingContext';
import {
  collectUrbanRoadsAtPad,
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
  extractRingEdges,
  growPlacedPool,
  minUrbanRoadDistFast,
  type PackBlockState,
  packClearScope,
  packGeneralCommit,
  packLocalLandmarks,
  packLocalRoads,
  packLocalUrbanRoads,
  packLocalWalls,
  packScratchQuad,
  plCap,
  plCx,
  plCy,
  plHd,
  plHw,
  plUx,
  plUy,
  type RingEdge,
  sharedPackState,
  writePackRectScratch,
} from './buildingPackState';
import { packSiheyuanBlock } from './siheyuanPacker';
import { packPerimeterRing } from './trapezoidPacker';

export function packNobleEstateBlock(st: PackBlockState, F: readonly Vec2[]): void {
  const invMpu = st.invMpu;
  const mpu = st.mpu;
  const rng = st.rng;
  const Fc = st.Fc;
  const out = st.out;
  const ang = longestEdgeAngle(F);
  const cs = Math.cos(ang);
  const sn = Math.sin(ang);
  let uMin = Infinity;
  let uMax = -Infinity;
  let vMin = Infinity;
  let vMax = -Infinity;
  for (let i = 0; i < F.length; i += 1) {
    const p = F[i];
    const u = p[0] * cs + p[1] * sn;
    const v = -p[0] * sn + p[1] * cs;
    if (u < uMin) uMin = u;
    if (u > uMax) uMax = u;
    if (v < vMin) vMin = v;
    if (v > vMax) vMax = v;
  }
  const spanU = uMax - uMin;
  const spanV = vMax - vMin;
  const slots: Array<[number, number]> =
    spanU > 76 * invMpu && spanV > 64 * invMpu
      ? [
          [uMin + spanU * 0.27, vMin + spanV * 0.28],
          [uMin + spanU * 0.73, vMin + spanV * 0.28],
          [uMin + spanU * 0.27, vMin + spanV * 0.72],
          [uMin + spanU * 0.73, vMin + spanV * 0.72],
        ]
      : spanU > 62 * invMpu
        ? [
            [uMin + spanU * 0.28, (vMin + vMax) * 0.5],
            [uMin + spanU * 0.72, (vMin + vMax) * 0.5],
          ]
        : spanV > 62 * invMpu
          ? [
              [(uMin + uMax) * 0.5, vMin + spanV * 0.28],
              [(uMin + uMax) * 0.5, vMin + spanV * 0.72],
            ]
          : [[(uMin + uMax) * 0.5, (vMin + vMax) * 0.5]];

  const maxManors = Math.min(Math.max(st.cap, 4), Math.max(1, slots.length));
  for (let si = 0; si < slots.length && out.length < maxManors; si += 1) {
    if (st.coveredArea / st.blockArea >= 0.41) break;
    const [su, sv] = slots[si];
    const cx = su * cs - sv * sn;
    const cy = su * sn + sv * cs;
    if (!pointInPolyCache(cx, cy, Fc)) continue;
    const orientFlip = rng.chance(0.5) ? 0 : Math.PI;
    const baseAng = ang + orientFlip;
    const bCs = orientFlip === 0 ? cs : -cs;
    const bSn = orientFlip === 0 ? sn : -sn;
    let placedSlot = false;
    for (const sc of [1.0, 0.84, 0.70]) {
      const w = rng.range(40, 54) * sc * invMpu;
      const d = rng.range(28, 38) * sc * invMpu;
      const wingW = clamp(14.0 * sc, 9.0, 17.0) * invMpu;
      const wingD = clamp(15.5 * sc, 10.0, 18.5) * invMpu;
      if (w * mpu < 26) continue;
      const hw = w * 0.5;
      const hd = d * 0.5;
      const wx = bCs * hw;
      const wy = bSn * hw;
      const hx = -bSn * hd;
      const hy = bCs * hd;
      if (
        !pointInPolyCache(cx - wx - hx, cy - wy - hy, Fc) ||
        !pointInPolyCache(cx + wx - hx, cy + wy - hy, Fc) ||
        !pointInPolyCache(cx + wx + hx, cy + wy + hy, Fc) ||
        !pointInPolyCache(cx - wx + hx, cy - wy + hy, Fc)
      ) {
        continue;
      }
      if (packGeneralCommit(st, makeUShapePoly(cx, cy, w, d, wingW, wingD, baseAng), 'core', baseAng, true)) {
        placedSlot = true;
        break;
      }
    }
    if (!placedSlot) {
      for (const sc of [1.0, 0.82, 0.68]) {
        const w = rng.range(32, 46) * sc * invMpu;
        const d = rng.range(24, 34) * sc * invMpu;
        if (w * mpu < 24) continue;
        const hw = w * 0.5;
        const hd = d * 0.5;
        const wx = bCs * hw;
        const wy = bSn * hw;
        const hx = -bSn * hd;
        const hy = bCs * hd;
        if (
          !pointInPolyCache(cx - wx - hx, cy - wy - hy, Fc) ||
          !pointInPolyCache(cx + wx - hx, cy + wy - hy, Fc) ||
          !pointInPolyCache(cx - wx + hx, cy - wy + hy, Fc)
        ) {
          continue;
        }
        if (packGeneralCommit(st, makeLShapeManorPoly(cx, cy, w, d, 14.5 * sc * invMpu, 14.5 * sc * invMpu, baseAng), 'core', baseAng, true)) {
          placedSlot = true;
          break;
        }
      }
    }
    if (!placedSlot) {
      for (const sc of [1.0, 0.82, 0.70]) {
        const w = 38 * sc * invMpu;
        const d = 24 * sc * invMpu;
        const hw = w * 0.5;
        const hd = d * 0.5;
        const wx = cs * hw;
        const wy = sn * hw;
        const hx = -sn * hd;
        const hy = cs * hd;
        if (
          !pointInPolyCache(cx - wx - hx, cy - wy - hy, Fc) ||
          !pointInPolyCache(cx + wx - hx, cy + wy - hy, Fc) ||
          !pointInPolyCache(cx + wx + hx, cy + wy + hy, Fc) ||
          !pointInPolyCache(cx - wx + hx, cy - wy + hy, Fc)
        ) {
          continue;
        }
        if (packGeneralCommit(st, makeRectPoly(cx, cy, hw, hd, ang), 'core', ang, true)) {
          placedSlot = true;
          break;
        }
      }
    }
  }
  if (out.length === 0) {
    for (const sc of [1.0, 0.86, 0.74]) {
      const w = 32 * sc * invMpu;
      const d = 25 * sc * invMpu;
      if (packGeneralCommit(st, makeRectPoly(Fc.cx, Fc.cy, w * 0.5, d * 0.5, ang), 'core', ang, true, -1, 0, 0, false)) break;
    }
  }
}

function packCornerLCompound(st: PackBlockState, outerEdges: readonly RingEdge[], order: readonly RingEdge[]): void {
  if (st.out.length >= st.effCap || st.coveredArea / st.blockArea >= st.targetCov) return;
  const zone = st.zone;
  const prof = st.prof;
  const rng = st.rng;
  const invMpu = st.invMpu;
  const armLo =
    zone === 'workshop_harbor'
      ? 24
      : zone === 'commercial_bustling' || zone === 'royal_civic'
        ? 23
        : zone === 'slum_tenement'
          ? 16
          : 20;
  const armHi =
    zone === 'workshop_harbor'
      ? 36
      : zone === 'commercial_bustling' || zone === 'royal_civic'
        ? 35
        : zone === 'slum_tenement'
          ? 24
          : 31;
  const minNotchU = Math.max(0.62, 2.85 * invMpu);
  const kind = zone === 'royal_civic' ? 'core' : zone === 'commercial_bustling' ? 'commercial' : st.blkKind;
  const maxCorners = zone === 'slum_tenement' ? 1 : 2;
  let placedL = 0;

  for (let oi = 0; oi < order.length && placedL < maxCorners; oi += 1) {
    if (st.out.length >= st.effCap || st.coveredArea / st.blockArea >= st.targetCov) break;
    const e1 = order[oi];
    const idx1 = outerEdges.indexOf(e1);
    const e2 = outerEdges[(idx1 + 1) % outerEdges.length];
    const dot = e1.tx * e2.tx + e1.ty * e2.ty;
    if (Math.abs(dot) >= 0.48) continue;
    const C = e1.b;
    const L1 = Math.min(rng.range(armLo, armHi) * invMpu, e1.len * 0.56, 44 * invMpu);
    const L2 = Math.min(rng.range(armLo * 0.85, armHi * 0.92) * invMpu, e2.len * 0.56, 44 * invMpu);
    const dBase = rng.range(prof.narrowSpec.dMin, prof.spec.dMax * 0.92) * st.depthScale;
    const d = clamp(dBase, prof.narrowSpec.dMin * 0.88, prof.spec.dMax * 0.96) * invMpu;
    if (L1 <= d + minNotchU || L2 <= d + minNotchU) continue;
    const P0: Vec2 = [C[0] - e1.tx * L1, C[1] - e1.ty * L1];
    const P5: Vec2 = [P0[0] + e1.nx * d, P0[1] + e1.ny * d];
    const P2: Vec2 = [C[0] + e2.tx * L2, C[1] + e2.ty * L2];
    const P3: Vec2 = [P2[0] + e2.nx * d, P2[1] + e2.ny * d];
    const rx0 = (e2.nx - e1.nx) * d;
    const ry0 = (e2.ny - e1.ny) * d;
    const den = e1.tx * -e2.ty - e1.ty * -e2.tx;
    if (Math.abs(den) <= 1e-6) continue;
    const lam = (rx0 * -e2.ty - ry0 * -e2.tx) / den;
    const Q: Vec2 = [C[0] + e1.nx * d + e1.tx * lam, C[1] + e1.ny * d + e1.ty * lam];
    const qAlong1 = (C[0] - Q[0]) * e1.tx + (C[1] - Q[1]) * e1.ty;
    const qAlong2 = (Q[0] - C[0]) * e2.tx + (Q[1] - C[1]) * e2.ty;
    if (qAlong1 <= minNotchU || qAlong1 >= L1 - minNotchU || qAlong2 <= minNotchU || qAlong2 >= L2 - minNotchU) continue;
    const lPoly: Vec2[] = [P0, C, P2, P3, Q, P5];
    if (
      (kind === 'residential' || kind === 'commercial' || kind === 'workshop') &&
      Math.abs(signedArea(lPoly)) * st.mpu * st.mpu > 900
    ) {
      continue;
    }
    if (packGeneralCommit(st, lPoly, kind, Math.atan2(e1.ty, e1.tx), false)) {
      placedL += 1;
    }
  }

  // Occasional U-shaped merchant guildhall / civic courtyard frontage along a wide street edge
  if (
    (zone === 'commercial_bustling' || zone === 'royal_civic' || zone === 'residential_middle') &&
    order.length > 0 &&
    st.out.length < st.effCap &&
    st.coveredArea / st.blockArea < st.targetCov &&
    rng.chance(zone === 'residential_middle' ? 0.16 : 0.30)
  ) {
    const eMain = order[0];
    if (eMain.len >= 34 * invMpu) {
      const uW = Math.min(eMain.len * 0.44, rng.range(24, 33) * invMpu);
      const uD = clamp(rng.range(18, 25) * st.depthScale, 15, 25) * invMpu;
      const wingW = Math.max(6.2 * invMpu, uW * 0.31);
      const wingD = Math.max(6.2 * invMpu, uD * 0.42);
      const sMid = eMain.len * rng.range(0.42, 0.58);
      const cx = eMain.a[0] + eMain.tx * sMid + eMain.nx * (prof.frontOffLo + uD * 0.5);
      const cy = eMain.a[1] + eMain.ty * sMid + eMain.ny * (prof.frontOffLo + uD * 0.5);
      const ang = Math.atan2(eMain.ty, eMain.tx);
      const uPoly = makeUShapePoly(cx, cy, uW, uD, wingW, wingD, ang);
      if (Math.abs(signedArea(uPoly)) * st.mpu * st.mpu <= 900) {
        packGeneralCommit(st, uPoly, kind, ang, true);
      }
    }
  }
}

/**
 * Fits crisp beveled trapezoidal wedge corner buildings right into acute (`< 80°`) street corners
 * so acute corner tips don't leave empty beige voids AND organic street corners read authentically!
 */
function packAcuteCornerWedges(st: PackBlockState, outerEdges: readonly RingEdge[]): void {
  const m = outerEdges.length;
  if (m < 3 || st.out.length >= st.effCap) return;
  const prof = st.prof;
  const invMpu = st.invMpu;
  const mpu = st.mpu;
  const rng = st.rng;
  const kind = prof.spec.kind;
  const minArmBase = Math.max(5.5 * invMpu, prof.altSpec.dMin * 0.65 * invMpu);

  for (let i = 0; i < m && st.out.length < st.effCap; i += 1) {
    const ePrev = outerEdges[i === 0 ? m - 1 : i - 1];
    const e = outerEdges[i];
    // Unit vectors leaving vertex V = e.a along both adjacent street edges
    const u1x = -ePrev.tx;
    const u1y = -ePrev.ty;
    const u2x = e.tx;
    const u2y = e.ty;
    const cosA = clamp(u1x * u2x + u1y * u2y, -1, 1);
    const cornerRad = Math.acos(cosA);
    const cornerDeg = (cornerRad * 180) / Math.PI;
    const maxWedgeDeg = st.zone === 'slum_tenement' ? 80 : 84;
    if (cornerDeg < 22 || cornerDeg >= maxWedgeDeg) continue;

    const sinHalf = Math.sin(cornerRad * 0.5);
    const sinFull = Math.sin(cornerRad);
    if (sinHalf < 0.18 || sinFull < 0.25) continue;

    const V = e.a;
    // Orient wedge ridge parallel to whichever adjacent edge actually fronts an urban street!
    let ridgeAng: number;
    if (st.localUrbanRoads.length > 0) {
      const dPrev = minUrbanRoadDistFast(
        (ePrev.a[0] + ePrev.b[0]) * 0.5,
        (ePrev.a[1] + ePrev.b[1]) * 0.5,
        st.localUrbanRoads,
      );
      const dCur = minUrbanRoadDistFast(
        (e.a[0] + e.b[0]) * 0.5,
        (e.a[1] + e.b[1]) * 0.5,
        st.localUrbanRoads,
      );
      if (Math.abs(dCur - dPrev) > 0.35) {
        ridgeAng = dCur < dPrev ? Math.atan2(e.ty, e.tx) : Math.atan2(ePrev.ty, ePrev.tx);
      } else {
        ridgeAng = e.len >= ePrev.len ? Math.atan2(e.ty, e.tx) : Math.atan2(ePrev.ty, ePrev.tx);
      }
    } else {
      ridgeAng = e.len >= ePrev.len ? Math.atan2(e.ty, e.tx) : Math.atan2(ePrev.ty, ePrev.tx);
    }
    let placedCorner = false;

    for (const noseM of [5.4, 6.4]) {
      if (placedCorner) break;
      const t0 = (noseM * invMpu) / (2 * sinHalf);
      const maxArm1 = ePrev.len - t0 - 0.08;
      const maxArm2 = e.len - t0 - 0.08;
      const maxArm = Math.min(maxArm1, maxArm2);
      if (maxArm < minArmBase) continue;

      const rawTargetArm = rng.range(prof.spec.dMin, prof.spec.dMax) * st.depthScale * invMpu;
      const arm0 = Math.min(maxArm, rawTargetArm);
      for (const armScale of [1.0, 0.78]) {
        const arm = arm0 * armScale;
        if (arm < minArmBase) continue;
        const t1 = t0 + arm;
        const backWidthM = 2 * t1 * sinHalf * mpu;
        const maxBackM = kind === 'residential' ? 34.5 : 42;
        if (backWidthM < 5.2 || backWidthM > maxBackM) continue;
        const areaM2 = 0.5 * (t1 * t1 - t0 * t0) * sinFull * mpu * mpu;
        if (areaM2 > 900 || areaM2 < 45) continue;

        const p0: Vec2 = [V[0] + u1x * t0, V[1] + u1y * t0];
        const p1: Vec2 = [V[0] + u2x * t0, V[1] + u2y * t0];
        const p2: Vec2 = [V[0] + u2x * t1, V[1] + u2y * t1];
        const p3: Vec2 = [V[0] + u1x * t1, V[1] + u1y * t1];
        const quad: Vec2[] =
          signedArea([p0, p1, p2, p3]) >= 0 ? [p0, p1, p2, p3] : [p0, p3, p2, p1];
        if (packGeneralCommit(st, quad, kind, ridgeAng, true, -1, 0, 0, true)) {
          placedCorner = true;
          break;
        }
      }
    }
  }
}

/**
 * Packs compact wall-backing perimeter townhouses along block edges that face an inner curtain wall
 * (`ringIdx >= 1`), eliminating oversized 40–50m inner-wall dead-bands while keeping strict wall patrol
 * clearance (`buildingIsClear`) and staying well within the >= 97% street-fronting budget.
 */
function packInnerWallFrontage(st: PackBlockState, outerEdges: readonly RingEdge[]): void {
  const ctxWalls = st.ctx.walls;
  if (ctxWalls.length === 0) return;
  const wg = st.ctx.wallGrid;
  const pad = 8.0;
  const fc = st.Fc;
  const wMaxC = wg.cols - 1;
  const wMaxR = wg.rows - 1;
  const wc0 = clamp(((fc.minX - pad) * wg.invCell) | 0, 0, wMaxC);
  const wc1 = clamp(((fc.maxX + pad) * wg.invCell) | 0, 0, wMaxC);
  const wr0 = clamp(((fc.minY - pad) * wg.invCell) | 0, 0, wMaxR);
  const wr1 = clamp(((fc.maxY + pad) * wg.invCell) | 0, 0, wMaxR);
  const innerWalls: BuildingCtx['walls'] = [];
  for (let gr = wr0; gr <= wr1; gr += 1) {
    const off = gr * wg.cols;
    for (let gc = wc0; gc <= wc1; gc += 1) {
      const bucket = wg.cells[off + gc];
      if (!bucket) continue;
      for (let bi = 0; bi < bucket.length; bi += 1) {
        const w = ctxWalls[bucket[bi]];
        if (w.ringIdx >= 1) innerWalls.push(w);
      }
    }
  }
  if (innerWalls.length === 0) return;

  const prof = st.prof;
  const invMpu = st.invMpu;
  const rng = st.rng;
  const kind = prof.spec.kind;
  const specWMin = prof.spec.wMin * invMpu;
  const specWMax = prof.spec.wMax * invMpu;
  const specDMin = Math.max(13.5, prof.spec.dMin * 0.92) * invMpu;
  const specDMax = Math.max(specDMin + 0.4, prof.spec.dMax * 0.95 * invMpu);
  const frontOff = 0.22;
  const maxOut = st.effCap + 1;
  let existingUnfronted = 0;
  if (st.zone !== 'slum_tenement') {
    if (st.localUrbanRoads.length === 0) {
      existingUnfronted = st.out.length;
    } else {
      for (let oi = 0; oi < st.out.length; oi += 1) {
        if (!isPolyStreetFronted(st.out[oi].polygon, st.localUrbanRoads, 1.32)) {
          existingUnfronted += 1;
        }
      }
    }
  }
  const maxAddPerBlock = existingUnfronted === 0 ? 1 : 0;
  if (maxAddPerBlock === 0) return;
  let addedInBlock = 0;

  for (let ei = 0; ei < outerEdges.length && st.out.length < maxOut && addedInBlock < maxAddPerBlock; ei += 1) {
    const e = outerEdges[ei];
    if (e.len < specWMin + 0.5) continue;
    const mx = (e.a[0] + e.b[0]) * 0.5;
    const my = (e.a[1] + e.b[1]) * 0.5;
    let minWallD = Infinity;
    for (let wi = 0; wi < innerWalls.length; wi += 1) {
      const w = innerWalls[wi];
      if (mx < w.minX - 8.5 || mx > w.maxX + 8.5 || my < w.minY - 8.5 || my > w.maxY + 8.5) continue;
      const d = Math.sqrt(pointToSegDistSq(mx, my, w.ax, w.ay, w.bx, w.by));
      if (d < minWallD) minWallD = d;
    }
    if (minWallD > 7.5) continue;

    const ridgeAng = r2(normalizeAngle(Math.atan2(e.ty, e.tx)));
    // Place 1 centered wall-backing townhouse along this edge (guarantees buriedCount <= 1 in every block!)
    const usableLen = e.len - 0.5;
    const slots = [0.5];
    for (let si = 0; si < slots.length && st.out.length < maxOut && addedInBlock < maxAddPerBlock; si += 1) {
      const ww = Math.min(rng.range(specWMin, specWMax), usableLen * (slots.length === 1 ? 0.92 : 0.44));
      if (ww < specWMin * 0.85) continue;
      const s = clamp(0.25 + usableLen * slots[si] - ww * 0.5, 0.25, e.len - 0.25 - ww);
      const dd = rng.range(specDMin, specDMax);
      const px = e.a[0] + e.tx * (s + ww * 0.5) + e.nx * (frontOff + dd * 0.5);
      const py = e.a[1] + e.ty * (s + ww * 0.5) + e.ny * (frontOff + dd * 0.5);
      let alreadyCovered = false;
      for (let pi = 0; pi < st.placedLen; pi += 1) {
        const dx = plCx[pi] - px;
        const dy = plCy[pi] - py;
        if (dx * dx + dy * dy < 4.2 * 4.2) {
          alreadyCovered = true;
          break;
        }
      }
      if (alreadyCovered) continue;
      for (const dTry of [dd, specDMin]) {
        const p0x = e.a[0] + e.tx * s + e.nx * frontOff;
        const p0y = e.a[1] + e.ty * s + e.ny * frontOff;
        const quad: Vec2[] = [
          [p0x, p0y],
          [p0x + e.tx * ww, p0y + e.ty * ww],
          [p0x + e.tx * ww + e.nx * dTry, p0y + e.ty * ww + e.ny * dTry],
          [p0x + e.nx * dTry, p0y + e.ny * dTry],
        ];
        if (packGeneralCommit(st, quad, kind, ridgeAng, true, -1, ww, dTry, false, e.tx, e.ty)) {
          addedInBlock += 1;
          break;
        }
      }
    }
  }
}

function packInteriorInfill(st: PackBlockState, F: readonly Vec2[], order: readonly RingEdge[]): void {
  const zone = st.zone;
  const prof = st.prof;
  const invMpu = st.invMpu;
  const depthScale = st.depthScale;
  const dn = st.dn;
  const rng = st.rng;
  const Fc = st.Fc;
  const localUrbanRoads = st.localUrbanRoads;
  const out = st.out;
  const effCap = st.effCap;
  const targetCov = st.targetCov;
  const blockArea = st.blockArea;
  const isOuterRes = st.isOuterRes;
  const stripInsetU =
    (zone === 'slum_tenement' ? prof.narrowSpec.dMin * 0.80 : prof.spec.dMin * 0.96) * depthScale * invMpu +
    st.minGap +
    (zone === 'slum_tenement' ? 0.02 : 0.08);
  const minRowDU =
    (zone === 'slum_tenement'
      ? 10.2
      : Math.max(5.4, prof.altSpec.dMin * (dn < 0.48 ? 0.88 : depthScale * 0.92))) * invMpu;
  const minInnerSpan = stripInsetU * 2 + Math.min(minRowDU, prof.spec.wMin * invMpu * 0.78);
  const maxRowDU = prof.spec.dMax * depthScale * invMpu;
  const pass3MaxFactor = zone === 'slum_tenement' ? 1.34 : 1.32;
  const pass3MaxW = Math.max(prof.spec.wMax, prof.altSpec.wMax) * 1.06 * invMpu;
  const pass3MaxReach = pass3MaxFactor * Math.sqrt(pass3MaxW * pass3MaxW + maxRowDU * maxRowDU) + 0.05;
  if (
    !(
      (localUrbanRoads.length === 0 ||
        st.blockMinEdgeRoadD === Infinity ||
        st.blockMinEdgeRoadD + stripInsetU + minRowDU * 0.5 <= pass3MaxReach) &&
      Fc.maxX - Fc.minX > minInnerSpan &&
      Fc.maxY - Fc.minY > minInnerSpan
    )
  ) {
    return;
  }
  let e0 = order[0];
  if (st.localUrbanRoads.length > 0) {
    for (let oi = 0; oi < order.length; oi += 1) {
      const cand = order[oi];
      if (
        minUrbanRoadDistFast(
          (cand.a[0] + cand.b[0]) * 0.5,
          (cand.a[1] + cand.b[1]) * 0.5,
          st.localUrbanRoads,
        ) <= 4.5
      ) {
        e0 = cand;
        break;
      }
    }
  }
  let uLoF = Infinity;
  let uHiF = -Infinity;
  let vLoF = Infinity;
  let vHiF = -Infinity;
  for (let i = 0; i < F.length; i += 1) {
    const fx = F[i][0];
    const fy = F[i][1];
    const pu = fx * e0.tx + fy * e0.ty;
    const pv = fx * e0.nx + fy * e0.ny;
    if (pu < uLoF) uLoF = pu;
    if (pu > uHiF) uHiF = pu;
    if (pv < vLoF) vLoF = pv;
    if (pv > vHiF) vHiF = pv;
  }
  if (uHiF - uLoF <= minInnerSpan || vHiF - vLoF <= minInnerSpan) return;
  const inner = insetPolygonByHalfPlanes(F, stripInsetU);
  const innerArea = inner.length >= 3 ? Math.abs(signedArea(inner)) : 0;
  if (inner.length < 3 || innerArea < 6) return;
  const baseAng = longestEdgeAngle(F);
  const ang = zone !== 'slum_tenement' && innerArea >= 65 && rng.chance(0.24) ? baseAng + Math.PI * 0.5 : baseAng;
  const cs = Math.cos(ang);
  const sn = Math.sin(ang);
  const rotIn: Vec2[] = [];
  let vMin = Infinity;
  let vMax = -Infinity;
  let uMinIn = Infinity;
  let uMaxIn = -Infinity;
  for (let i = 0; i < inner.length; i += 1) {
    const ip = inner[i];
    const ru = ip[0] * cs + ip[1] * sn;
    const rv = -ip[0] * sn + ip[1] * cs;
    rotIn.push([ru, rv]);
    if (ru < uMinIn) uMinIn = ru;
    if (ru > uMaxIn) uMaxIn = ru;
    if (rv < vMin) vMin = rv;
    if (rv > vMax) vMax = rv;
  }
  if (vMax - vMin < minRowDU + 0.11) return;
  // Exact provable perimeter-OBB pre-check when out.length > 0 (rng dead after infill):
  // Project existing perimeter OBBs into (u, v) frame ONCE to reject completely-covered interior strips in O(1)!
  const perimCount = st.placedLen;
  const canFastSkipInfill = out.length > 0 && perimCount > 0;
  let infObsLen = 0;
  if (canFastSkipInfill) {
    const hgIn = st.minGap * 0.5;
    if (perimCount >= plCap) growPlacedPool(perimCount + 16);
    for (let pi = 0; pi < perimCount; pi += 1) {
      const qHw = plHw[pi];
      if (qHw <= 0) continue;
      const cu = plCx[pi] * cs + plCy[pi] * sn;
      const cv = -plCx[pi] * sn + plCy[pi] * cs;
      const qUx = plUx[pi] * cs + plUy[pi] * sn;
      const qUy = -plUx[pi] * sn + plUy[pi] * cs;
      const ax = qUx < 0 ? -qUx : qUx;
      const ay = qUy < 0 ? -qUy : qUy;
      const bW = qHw + hgIn;
      const bD = plHd[pi] + hgIn;
      const hU = bW * ax + bD * ay;
      const hV = bW * ay + bD * ax;
      if (cv + hV <= vMin || cv - hV >= vMax || cu + hU <= uMinIn || cu - hU >= uMaxIn) continue;
      eoU[infObsLen] = cu;
      eoV[infObsLen] = cv;
      eoUx[infObsLen] = qUx;
      eoUy[infObsLen] = qUy;
      eoAbsUx[infObsLen] = ax;
      eoAbsUy[infObsLen] = ay;
      eoBW[infObsLen] = bW;
      eoBD[infObsLen] = bD;
      eoHU[infObsLen] = hU;
      eoHV[infObsLen] = hV;
      infObsLen += 1;
    }
  }
  let innerFrontPossible = localUrbanRoads.length === 0;
  if (!innerFrontPossible) {
    const inN = inner.length;
    let inMinX = inner[0][0];
    let inMaxX = inMinX;
    let inMinY = inner[0][1];
    let inMaxY = inMinY;
    for (let k = 1; k < inN; k += 1) {
      const ix = inner[k][0];
      const iy = inner[k][1];
      if (ix < inMinX) inMinX = ix;
      else if (ix > inMaxX) inMaxX = ix;
      if (iy < inMinY) inMinY = iy;
      else if (iy > inMaxY) inMaxY = iy;
    }
    const halfMinD = minRowDU * 0.5;
    for (let ri = 0; ri < localUrbanRoads.length && !innerFrontPossible; ri += 1) {
      const r = localUrbanRoads[ri];
      const maxEaveForR =
        zone === 'slum_tenement'
          ? Math.sqrt(pass3MaxW * pass3MaxW + maxRowDU * maxRowDU)
          : pass3MaxW * Math.abs(sn * r.tx - cs * r.ty) + maxRowDU * Math.abs(cs * r.tx + sn * r.ty);
      const allowBoundaryD = pass3MaxFactor * maxEaveForR - halfMinD + 0.05;
      if (allowBoundaryD < 0) continue;
      const lim = allowBoundaryD + r.halfW;
      if (inMaxX + lim < r.minX || inMinX - lim > r.maxX || inMaxY + lim < r.minY || inMinY - lim > r.maxY) {
        continue;
      }
      const limSq = lim * lim;
      for (let k = 0; k < inN; k += 1) {
        const a = inner[k];
        const b = inner[k + 1 < inN ? k + 1 : 0];
        if (segSegDistSqXY(a[0], a[1], b[0], b[1], r.ax, r.ay, r.bx, r.by) <= limSq) {
          innerFrontPossible = true;
          break;
        }
      }
    }
  }
  if (!innerFrontPossible) return;
  const rowGapU =
    zone === 'slum_tenement'
      ? 0.10
      : zone === 'workshop_harbor'
        ? 8.0 * invMpu
        : isOuterRes
          ? 0.46
          : 0.20;
  const colGapU =
    zone === 'slum_tenement'
      ? 0.09
      : zone === 'workshop_harbor'
        ? 0.34
        : isOuterRes
          ? 0.24
          : 0.14;
  const pass3CheckLimit = zone === 'slum_tenement' ? -1 : perimCount;
  const hgIn = st.minGap * 0.5;
  let v = vMin + 0.06;
  let rowGuard = 0;
  let lightCourtsLeft =
    zone === 'slum_tenement' || dn < 0.45 ? 0 : innerArea >= 140 ? (isOuterRes ? 2 : 1) : 0;
  const rN = rotIn.length;
  while (v + minRowDU <= vMax - 0.05 && out.length < effCap && st.coveredArea / blockArea < targetCov && rowGuard < 26) {
    rowGuard += 1;
    const rowD = clamp(rng.range(minRowDU, maxRowDU), minRowDU, vMax - v - 0.05);
    const vTop = v + 0.06;
    const vBot = v + rowD - 0.06;
    let t0 = Infinity;
    let t1 = -Infinity;
    let b0 = Infinity;
    let b1 = -Infinity;
    for (let i = 0; i < rN; i += 1) {
      const a = rotIn[i];
      const b = rotIn[i + 1 < rN ? i + 1 : 0];
      const ay = a[1];
      const by = b[1];
      if ((ay <= vTop && by > vTop) || (by <= vTop && ay > vTop)) {
        const u = a[0] + ((b[0] - a[0]) * (vTop - ay)) / (by - ay);
        if (u < t0) t0 = u;
        if (u > t1) t1 = u;
      }
      if ((ay <= vBot && by > vBot) || (by <= vBot && ay > vBot)) {
        const u = a[0] + ((b[0] - a[0]) * (vBot - ay)) / (by - ay);
        if (u < b0) b0 = u;
        if (u > b1) b1 = u;
      }
    }
    if (!(t1 > t0 + 0.5 && b1 > b0 + 0.5)) {
      v += minRowDU * 0.7;
      continue;
    }
    const uStart = (t0 > b0 ? t0 : b0) + 0.06;
    const uEnd = (t1 < b1 ? t1 : b1) - 0.06;
    if (uEnd - uStart < prof.spec.wMin * invMpu * 0.78) {
      v += rowD + rowGapU;
      continue;
    }
    let u = uStart;
    let colGuard = 0;
    const staggerFirst = rowGuard % 2 === 0;
    while (u < uEnd - 0.3 && out.length < effCap && st.coveredArea / blockArea < targetCov && colGuard < 28) {
      colGuard += 1;
      if (lightCourtsLeft > 0 && colGuard >= 2 && rng.chance(isOuterRes ? 0.14 : 0.08)) {
        lightCourtsLeft -= 1;
        u += prof.spec.wMin * invMpu * rng.range(0.75, 1.05) + colGapU;
        continue;
      }
      const spec = zone === 'slum_tenement' ? (rng.chance(0.45) ? prof.narrowSpec : prof.spec) : rng.chance(0.72) ? prof.spec : prof.altSpec;
      const remain = uEnd - u;
      const minWU = spec.wMin * invMpu;
      if (remain < minWU * 0.72) break;
      const rawW =
        (colGuard === 1 && staggerFirst
          ? rng.range(spec.wMin * 0.85, (spec.wMin + spec.wMax) * 0.48)
          : rng.range(spec.wMin, spec.wMax)) * invMpu;
      let w = Math.min(rawW, remain);
      if (remain - w < minWU * 0.78 && remain <= spec.wMax * invMpu * 1.06) {
        w = remain;
      }
      const bayD =
        zone === 'slum_tenement'
          ? rowD
          : clamp(rowD * rng.range(0.84, 1.0), minRowDU * 0.84, rowD);
      const vShift = rng.chance(0.5) ? 0 : rowD - bayD;
      const vMid = v + vShift + bayD * 0.5;
      const skew = zone === 'slum_tenement' && rng.chance(0.32) ? rng.range(-prof.skewJitter, prof.skewJitter) : 0;
      const hasSk = Math.abs(skew) > 1e-4;
      // Fast O(infObsLen) local-frame OBB rejection BEFORE building quad / calling packGeneralCommit!
      if (!hasSk && infObsLen > 0) {
        const candU = u + w * 0.5;
        const aW = w * 0.5 + hgIn;
        const aD = bayD * 0.5 + hgIn;
        let hitPerim = false;
        for (let k = 0; k < infObsLen; k += 1) {
          const du = candU - eoU[k];
          if ((du < 0 ? -du : du) >= aW + eoHU[k]) continue;
          const dv = vMid - eoV[k];
          if ((dv < 0 ? -dv : dv) >= aD + eoHV[k]) continue;
          const ax = eoAbsUx[k];
          const ay = eoAbsUy[k];
          const p1s = du * eoUx[k] + dv * eoUy[k];
          if ((p1s < 0 ? -p1s : p1s) >= eoBW[k] + aW * ax + aD * ay) continue;
          const p2s = -du * eoUy[k] + dv * eoUx[k];
          if ((p2s < 0 ? -p2s : p2s) >= eoBD[k] + aW * ay + aD * ax) continue;
          hitPerim = true;
          break;
        }
        if (hitPerim) {
          u += Math.max(0.55, minWU * 0.48);
          continue;
        }
      }
      const cx = (u + w * 0.5) * cs - vMid * sn;
      const cy = (u + w * 0.5) * sn + vMid * cs;
      if (hasSk) {
        writePackRectScratch(cx, cy, w * 0.47, bayD * 0.47, ang + skew);
      } else {
        const wx = cs * w * 0.5;
        const wy = sn * w * 0.5;
        const hx = -sn * bayD * 0.5;
        const hy = cs * bayD * 0.5;
        packScratchQuad[0][0] = cx - wx - hx;
        packScratchQuad[0][1] = cy - wy - hy;
        packScratchQuad[1][0] = cx + wx - hx;
        packScratchQuad[1][1] = cy + wy - hy;
        packScratchQuad[2][0] = cx + wx + hx;
        packScratchQuad[2][1] = cy + wy + hy;
        packScratchQuad[3][0] = cx - wx + hx;
        packScratchQuad[3][1] = cy - wy + hy;
      }
      const ridge = ang + skew;
      const kw = hasSk ? w * 0.94 : w;
      const kd = hasSk ? bayD * 0.94 : bayD;
      if (packGeneralCommit(st, packScratchQuad, spec.kind, ridge, true, pass3CheckLimit, kw, kd, true, hasSk ? 0 : cs, hasSk ? 0 : sn)) {
        u += w + colGapU;
      } else {
        u += Math.max(0.55, minWU * 0.48);
      }
    }
    v += rowD + rowGapU;
  }
}

function packHollowFallback(st: PackBlockState, order: readonly RingEdge[]): void {
  const fbSpec = st.prof.spec;
  const Fc = st.Fc;
  const invMpu = st.invMpu;
  const out = st.out;
  const prevHasCourt = st.hasCourt;
  if (out.length === 0) st.hasCourt = false;
  const cenFc = polygonCentroid(Fc.open);
  const probePts: Vec2[] = [cenFc];
  for (let gy = 0; gy < 4; gy += 1) {
    const py = Fc.minY + ((gy + 0.5) / 4) * (Fc.maxY - Fc.minY);
    for (let gx = 0; gx < 4; gx += 1) {
      const px = Fc.minX + ((gx + 0.5) / 4) * (Fc.maxX - Fc.minX);
      if (pointInPolyCache(px, py, Fc)) probePts.push([px, py]);
    }
  }
  const maxFallback = Math.min(st.effCap, 3);
  for (const [cx, cy] of probePts) {
    if (out.length >= maxFallback) break;
    let placedOne = false;
    for (const e of order) {
      if (placedOne) break;
      const ang = Math.atan2(e.ty, e.tx);
      for (const sc of [0.65, 0.35, 0.1, 0]) {
        const w = (fbSpec.wMin + (fbSpec.wMax - fbSpec.wMin) * sc) * invMpu;
        const d = (fbSpec.dMin + (fbSpec.dMax - fbSpec.dMin) * sc) * invMpu;
        if (packGeneralCommit(st, makeRectPoly(cx, cy, w * 0.5, d * 0.5, ang), fbSpec.kind, ang, true, -1, 0, 0, out.length > 0)) {
          placedOne = true;
          break;
        }
      }
    }
  }
  st.hasCourt = prevHasCourt;
}

function packBlockCollectObstacles(
  F: readonly Vec2[],
  open: readonly Vec2[],
  ctx: BuildingCtx,
  zone: CityUrbanZoneArchetype,
  isSuburb: boolean,
  invMpu: number,
  skipRoadPolyCheck: boolean,
): boolean {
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
  const wallStp = ctx.stamp.v;
  packLocalWalls.length = 0;
  if (ctx.walls.length > 0) {
    const wg = ctx.wallGrid;
    const wMaxC = wg.cols - 1;
    const wMaxR = wg.rows - 1;
    const wf0 = blkBox.minX * wg.invCell;
    const wf1 = blkBox.maxX * wg.invCell;
    const wy0 = blkBox.minY * wg.invCell;
    const wy1 = blkBox.maxY * wg.invCell;
    const wc0 = wf0 <= 0 ? 0 : wf0 >= wMaxC ? wMaxC : wf0 | 0;
    const wc1 = wf1 <= 0 ? 0 : wf1 >= wMaxC ? wMaxC : wf1 | 0;
    const wr0 = wy0 <= 0 ? 0 : wy0 >= wMaxR ? wMaxR : wy0 | 0;
    const wr1 = wy1 <= 0 ? 0 : wy1 >= wMaxR ? wMaxR : wy1 | 0;
    for (let gr = wr0; gr <= wr1; gr += 1) {
      const rowOff = gr * wg.cols;
      for (let gc = wc0; gc <= wc1; gc += 1) {
        const bucket = wg.cells[rowOff + gc];
        if (!bucket) continue;
        for (let k = 0; k < bucket.length; k += 1) {
          const idx = bucket[k];
          if (ctx.visitW[idx] === wallStp) continue;
          ctx.visitW[idx] = wallStp;
          const w = ctx.walls[idx];
          if (
            blkBox.maxX + w.buf >= w.box.minX &&
            blkBox.minX - w.buf <= w.box.maxX &&
            blkBox.maxY + w.buf >= w.box.minY &&
            blkBox.minY - w.buf <= w.box.maxY &&
            bboxGap4(blkBox, w.box) < w.buf
          ) {
            packLocalWalls.push(w);
          }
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
    const lg = ctx.lmGrid;
    const lMaxC = lg.cols - 1;
    const lMaxR = lg.rows - 1;
    const lf0 = blkBox.minX * lg.invCell;
    const lf1 = blkBox.maxX * lg.invCell;
    const ly0 = blkBox.minY * lg.invCell;
    const ly1 = blkBox.maxY * lg.invCell;
    const lc0 = lf0 <= 0 ? 0 : lf0 >= lMaxC ? lMaxC : lf0 | 0;
    const lc1 = lf1 <= 0 ? 0 : lf1 >= lMaxC ? lMaxC : lf1 | 0;
    const lr0 = ly0 <= 0 ? 0 : ly0 >= lMaxR ? lMaxR : ly0 | 0;
    const lr1 = ly1 <= 0 ? 0 : ly1 >= lMaxR ? lMaxR : ly1 | 0;
    const visitL = ctx.visitL;
    for (let gr = lr0; gr <= lr1; gr += 1) {
      const rowOff = gr * lg.cols;
      for (let gc = lc0; gc <= lc1; gc += 1) {
        const bucket = lg.cells[rowOff + gc];
        if (!bucket) continue;
        for (let k = 0; k < bucket.length; k += 1) {
          const li = bucket[k];
          if (visitL[li] === wallStp) continue;
          visitL[li] = wallStp;
          const lm = ctx.landmarks[li];
          const lb = lm.box;
          const clPad = lm.clear + 0.2;
          if (
            blkBox.maxX + clPad >= lb.minX &&
            blkBox.minX - clPad <= lb.maxX &&
            blkBox.maxY + clPad >= lb.minY &&
            blkBox.minY - clPad <= lb.maxY &&
            bboxGap4(blkBox, lb) < clPad
          ) {
            packLocalLandmarks.push(lm);
          }
        }
      }
    }
  }
  packLocalRoads.length = 0;
  {
    const rg = ctx.roadGrid;
    const rMaxC = rg.cols - 1;
    const rMaxR = rg.rows - 1;
    const rf0 = blkBox.minX * rg.invCell;
    const rf1 = blkBox.maxX * rg.invCell;
    const ry0 = blkBox.minY * rg.invCell;
    const ry1 = blkBox.maxY * rg.invCell;
    const rc0 = rf0 <= 0 ? 0 : rf0 >= rMaxC ? rMaxC : rf0 | 0;
    const rc1 = rf1 <= 0 ? 0 : rf1 >= rMaxC ? rMaxC : rf1 | 0;
    const rr0 = ry0 <= 0 ? 0 : ry0 >= rMaxR ? rMaxR : ry0 | 0;
    const rr1 = ry1 <= 0 ? 0 : ry1 >= rMaxR ? rMaxR : ry1 | 0;
    const bMinX = blkBox.minX;
    const bMaxX = blkBox.maxX;
    const bMinY = blkBox.minY;
    const bMaxY = blkBox.maxY;
    const visitR = ctx.visitR;
    const roads = ctx.roads;
    for (let gr = rr0; gr <= rr1; gr += 1) {
      const rowOff = gr * rg.cols;
      for (let gc = rc0; gc <= rc1; gc += 1) {
        const bucket = rg.cells[rowOff + gc];
        if (!bucket) continue;
        for (let k = 0; k < bucket.length; k += 1) {
          const idx = bucket[k];
          if (visitR[idx] === wallStp) continue;
          visitR[idx] = wallStp;
          const r = roads[idx];
          const lim = r.half + 0.06;
          if (bMaxX + lim < r.minX || bMinX - lim > r.maxX || bMaxY + lim < r.minY || bMinY - lim > r.maxY) {
            continue;
          }
          const need = blkRad + lim;
          const rax = r.ax;
          const ray = r.ay;
          const rdx = r.dx;
          const rdy = r.dy;
          const rl2 = r.l2;
          let ru = rl2 > 1e-12 ? ((blkCx - rax) * rdx + (blkCy - ray) * rdy) / rl2 : 0;
          if (ru < 0) ru = 0;
          else if (ru > 1) ru = 1;
          const rqx = blkCx - (rax + rdx * ru);
          const rqy = blkCy - (ray + rdy * ru);
          if (rqx * rqx + rqy * rqy >= need * need) continue;
          if (!skipRoadPolyCheck) {
            // Exact half-plane separating-axis proof (valid for ANY polygon!): if all vertices of F lie strictly >= lim
            // on one side of the infinite line of road r, F cannot be within lim of segment r (~90% rejection in 16 FLOPs!).
            const rnx = r.nx;
            const rny = r.ny;
            if (rnx !== 0 || rny !== 0) {
              const limEps = lim + 1e-9;
              const d0 = (F[0][0] - rax) * rnx + (F[0][1] - ray) * rny;
              if (d0 >= limEps) {
                let allPos = true;
                for (let fi = 1; fi < F.length; fi += 1) {
                  if ((F[fi][0] - rax) * rnx + (F[fi][1] - ray) * rny < limEps) {
                    allPos = false;
                    break;
                  }
                }
                if (allPos) continue;
              } else if (d0 <= -limEps) {
                let allNeg = true;
                for (let fi = 1; fi < F.length; fi += 1) {
                  if ((F[fi][0] - rax) * rnx + (F[fi][1] - ray) * rny > -limEps) {
                    allNeg = false;
                    break;
                  }
                }
                if (allNeg) continue;
              }
            }
          }
          if (skipRoadPolyCheck || polySegCloserThan(F, rax, ray, r.bx, r.by, lim, bMinX, bMinY, bMaxX, bMaxY)) {
            packLocalRoads.push(r);
          }
        }
      }
    }
  }
  packLocalUrbanRoads.length = 0;
  if (!isSuburb && ctx.urbanRoads.length > 0) {
    const initUrbanPad = zone === 'noble_wealthy' ? Math.max(9.0, 44 * invMpu) : Math.max(3.2, 16 * invMpu);
    collectUrbanRoadsAtPad(blkBox, initUrbanPad, wallStp, ctx, packLocalUrbanRoads);
    if (packLocalUrbanRoads.length === 0) {
      ctx.stamp.v += 1;
      collectUrbanRoadsAtPad(blkBox, Math.max(18, 72 * invMpu), ctx.stamp.v, ctx, packLocalUrbanRoads);
      if (packLocalUrbanRoads.length === 0) {
        ctx.stamp.v += 1;
        collectUrbanRoadsAtPad(blkBox, 120, ctx.stamp.v, ctx, packLocalUrbanRoads);
      }
    }
  }
  let skipMoat = ctx.moats.length === 0;
  if (!skipMoat) {
    skipMoat = true;
    for (let mi = 0; mi < ctx.moats.length; mi += 1) {
      const m = ctx.moats[mi];
      if (
        blkBox.maxX + 2.6 < m.box.minX ||
        blkBox.minX - 2.6 > m.box.maxX ||
        blkBox.maxY + 2.6 < m.box.minY ||
        blkBox.minY - 2.6 > m.box.maxY
      ) {
        continue;
      }
      if (m.innerSafeRadSq > 0) {
        const dx0 = blkBox.minX - m.innerCx;
        const dx1 = blkBox.maxX - m.innerCx;
        const dy0 = blkBox.minY - m.innerCy;
        const dy1 = blkBox.maxY - m.innerCy;
        const maxDx = Math.abs(dx0) > Math.abs(dx1) ? dx0 : dx1;
        const maxDy = Math.abs(dy0) > Math.abs(dy1) ? dy0 : dy1;
        if (maxDx * maxDx + maxDy * maxDy < m.innerSafeRadSq) continue;
      }
      if (m.innerCache) {
        const ic = m.innerCache;
        let allInInner = true;
        for (let oi = 0; oi < open.length; oi += 1) {
          const op = open[oi];
          if (!pointInPolyCache(op[0], op[1], ic) || polyCacheWithinDist(op[0], op[1], ic, 2.0)) {
            allInInner = false;
            break;
          }
        }
        if (allInInner) continue;
      }
      const oc = m.outerCache;
      if (bboxOutsidePolyBands(blkBox.minX, blkBox.minY, blkBox.maxX, blkBox.maxY, 2.5, oc)) continue;
      let allOutOuter = true;
      for (let oi = 0; oi < open.length; oi += 1) {
        const op = open[oi];
        if (pointInPolyCache(op[0], op[1], oc) || polyCacheWithinDist(op[0], op[1], oc, 2.5)) {
          allOutOuter = false;
          break;
        }
      }
      if (allOutOuter) continue;
      skipMoat = false;
      break;
    }
  }
  packClearScope.skipWater = skipWater;
  packClearScope.skipMoat = skipMoat;
  return (
    !skipWater ||
    packLocalWalls.length > 0 ||
    !skipMoat ||
    packLocalLandmarks.length > 0 ||
    packLocalRoads.length > 0
  );
}

export function packBlockBuildings(
  blk: StreetBlockZone,
  role: CityLandmarkRingHint,
  isSuburb: boolean,
  mpu: number,
  rng: Prng,
  ctx: BuildingCtx,
  cap: number,
  idPrefix: string,
  densityNorm = 0.5,
  isImperial = false,
  maxEmit = Infinity,
): StreetBuildingFootprint[] {
  const effCap = Math.min(cap, maxEmit);
  if (effCap <= 0 || blk.kind === 'farm' || blk.kind === 'plaza' || blk.kind === 'park') return [];
  const open = stripClosingDuplicate(blk.polygon);
  const rawOpenArea = signedArea(open);
  const blockArea = Math.abs(rawOpenArea);
  if (open.length < 3 || blockArea < 16) return [];
  const openOrient = rawOpenArea >= 0 ? 1 : -1;

  const zone: CityUrbanZoneArchetype = isSuburb
    ? 'residential_middle'
    : blk.zoneArchetype ?? 'residential_middle';
  const prof = ZONE_PROFILES[zone];
  const dn = isSuburb ? 1.0 : clamp(densityNorm, 0, 1);
  const invMpu = 1 / mpu;

  const isOuterRes = !isSuburb && zone === 'residential_middle' && dn >= 0.56;
  const inset = isSuburb
    ? 2.2
    : zone === 'noble_wealthy'
      ? Math.max(0.75, Math.min(1.6, 4.2 * invMpu))
      : isOuterRes
        ? 0.16
        : prof.blockInset;
  const hullInset = Math.max(0.04, inset - 0.06);
  let F: Vec2[];
  let Fc: PolyCache;
  let fcKnownConvex = false;
  if (effCap <= 1 && zone !== 'noble_wealthy') {
    F = insetConvexPolyFast(open, inset, openOrient) ?? insetPolygonByHalfPlanes(open, inset);
    if (F.length < 3) return [];
    const ob = bboxOfPts(open);
    Fc = makeFlatPolyCache(open, ob.minX, ob.minY, ob.maxX, ob.maxY, (ob.minX + ob.maxX) * 0.5, (ob.minY + ob.maxY) * 0.5, blockArea);
  } else {
    const pair = hullInset <= inset ? insetConvexPair(open, inset, hullInset, openOrient) : null;
    if (pair) {
      F = pair.F;
      const hull = pair.Fhull;
      let hMinX = hull[0][0];
      let hMaxX = hMinX;
      let hMinY = hull[0][1];
      let hMaxY = hMinY;
      for (let i = 1; i < hull.length; i += 1) {
        const hx = hull[i][0];
        const hy = hull[i][1];
        if (hx < hMinX) hMinX = hx;
        else if (hx > hMaxX) hMaxX = hx;
        if (hy < hMinY) hMinY = hy;
        else if (hy > hMaxY) hMaxY = hy;
      }
      const cHull = zone === 'noble_wealthy' ? polygonCentroid(hull) : null;
      Fc = makeFlatPolyCache(
        hull,
        hMinX,
        hMinY,
        hMaxX,
        hMaxY,
        cHull ? cHull[0] : (hMinX + hMaxX) * 0.5,
        cHull ? cHull[1] : (hMinY + hMaxY) * 0.5,
        blockArea,
      );
      fcKnownConvex = hull.length <= 34;
    } else {
      F = insetPolygonByHalfPlanes(open, inset);
      if (F.length < 3) return [];
      const Fhull = insetPolygonByHalfPlanes(open, hullInset);
      const hull = Fhull.length >= 3 ? Fhull : F;
      const hb = bboxOfPts(hull);
      const cHull = zone === 'noble_wealthy' ? polygonCentroid(hull) : null;
      Fc = makeFlatPolyCache(
        hull,
        hb.minX,
        hb.minY,
        hb.maxX,
        hb.maxY,
        cHull ? cHull[0] : (hb.minX + hb.maxX) * 0.5,
        cHull ? cHull[1] : (hb.minY + hb.maxY) * 0.5,
        blockArea,
      );
    }
  }
  const hasCourt =
    zone !== 'slum_tenement' &&
    zone !== 'noble_wealthy' &&
    Boolean(blk.hasCourtyardGarden && blk.courtyard && blk.courtyard.length >= 3);
  const court = hasCourt ? stripClosingDuplicate(blk.courtyard!) : EMPTY_POLY;
  let courtMinX = 0;
  let courtMaxX = 0;
  let courtMinY = 0;
  let courtMaxY = 0;
  if (hasCourt) {
    courtMinX = court[0][0];
    courtMaxX = courtMinX;
    courtMinY = court[0][1];
    courtMaxY = courtMinY;
    for (let i = 1; i < court.length; i += 1) {
      const qx = court[i][0];
      const qy = court[i][1];
      if (qx < courtMinX) courtMinX = qx;
      else if (qx > courtMaxX) courtMaxX = qx;
      if (qy < courtMinY) courtMinY = qy;
      else if (qy > courtMaxY) courtMaxY = qy;
    }
  }

  const MIN_GAP = isSuburb
    ? 2.0
    : zone === 'noble_wealthy'
      ? Math.max(0.85, Math.min(1.8, 4.5 * invMpu))
      : prof.minGap;

  // Pre-filter obstacles ONCE per block into reused monomorphic arrays (0 per-block array allocs!)
  const scopeHasObstacles = packBlockCollectObstacles(
    F,
    open,
    ctx,
    zone,
    isSuburb,
    invMpu,
    effCap <= 1 || zone === 'noble_wealthy',
  );

  if (isImperial && !isSuburb && zone !== 'slum_tenement') {
    const siheyuan = packSiheyuanBlock(
      blk,
      zone,
      role,
      dn,
      mpu,
      rng,
      ctx,
      packClearScope,
      packLocalUrbanRoads,
      Fc,
      F,
      cap,
      idPrefix,
      maxEmit,
    );
    if (siheyuan.length > 0) return siheyuan;
  }

  // Hairline abutting party-wall gaps (0.025–0.10u, strictly <= 0.18u) across all urban zones;
  // inner>outer urban density gradient is expressed through building depth, alley cadence, & courtyard openness!
  const gapLo = isSuburb ? 2.2 : isOuterRes ? 0.03 : dn < 0.48 ? 0.025 : prof.gapLo;
  const gapHi = isSuburb ? 5.2 : isOuterRes ? 0.10 : dn < 0.48 ? 0.07 : prof.gapHi;
  const depthScale = isSuburb
    ? 0.88
    : isOuterRes
      ? clamp(0.86 - (dn - 0.56) * 0.14, 0.78, 0.86)
      : dn < 0.48
        ? 1.12
        : zone === 'commercial_bustling' && dn >= 0.58
          ? 0.92
          : 0.98;
  const targetCov = isSuburb
    ? 0.26
    : isOuterRes
      ? clamp(0.53 - (dn - 0.56) * 0.14, 0.43, 0.53)
      : zone === 'commercial_bustling'
        ? dn < 0.48
          ? 0.93
          : 0.82
        : zone === 'workshop_harbor'
          ? dn < 0.48
            ? 0.92
            : 0.78
          : zone === 'royal_civic'
            ? dn < 0.48
              ? 0.91
              : 0.76
            : zone === 'residential_middle'
              ? dn < 0.50
                ? 0.68
                : 0.55
              : prof.targetCoverage;

  const fcOpen = Fc.open;
  const fcLen = fcOpen.length;
  let fcConvex = fcKnownConvex;
  if (!fcConvex && fcLen >= 3 && fcLen <= 34) {
    fcConvex = true;
    let sign = 0;
    for (let i = 0; i < fcLen; i += 1) {
      const p0 = fcOpen[i];
      const p1 = fcOpen[i + 1 < fcLen ? i + 1 : 0];
      const p2 = fcOpen[i + 2 < fcLen ? i + 2 : i + 2 - fcLen];
      const cr = (p1[0] - p0[0]) * (p2[1] - p1[1]) - (p1[1] - p0[1]) * (p2[0] - p1[0]);
      if (cr > 1e-7 || cr < -1e-7) {
        const sgn = cr > 0 ? 1 : -1;
        if (sign === 0) sign = sgn;
        else if (sign !== sgn) {
          fcConvex = false;
          break;
        }
      }
    }
  }

  const out: StreetBuildingFootprint[] = [];
  const st = sharedPackState;
  st.historicFrontage = blk.development === 'historic' && !isSuburb;
  st.blkId = blk.id;
  st.blkKind = blk.kind;
  st.role = role;
  st.isSuburb = isSuburb;
  st.isImperial = isImperial;
  st.isOuterRes = isOuterRes;
  st.zone = zone;
  st.prof = prof;
  st.dn = dn;
  st.mpu = mpu;
  st.invMpu = invMpu;
  st.rng = rng;
  st.ctx = ctx;
  st.clearScope = packClearScope;
  st.scopeHasObstacles = scopeHasObstacles;
  st.localUrbanRoads = packLocalUrbanRoads;
  st.Fc = Fc;
  st.fcOpen = fcOpen;
  st.fcConvex = fcConvex;
  st.hasCourt = hasCourt;
  st.court = court;
  st.courtMinX = courtMinX;
  st.courtMaxX = courtMaxX;
  st.courtMinY = courtMinY;
  st.courtMaxY = courtMaxY;
  st.palette = ROOF_PALETTES_BY_ZONE[zone];
  st.out = out;
  st.placedLen = 0;
  st.coveredArea = 0;
  st.blockArea = blockArea;
  st.effCap = effCap;
  st.cap = cap;
  st.idPrefix = idPrefix;
  st.gapLo = gapLo;
  st.gapHi = gapHi;
  // Party walls and unbroken shopfronts around an open court. Keep service lanes and industrial firebreaks.
  if (!isSuburb && (blk.development === 'historic' || blk.development === 'extension') &&
      (zone === 'commercial_bustling' || zone === 'residential_middle' || zone === 'royal_civic')) {
    st.gapLo = 0.01;
    st.gapHi = 0.025;
    st.minGap = Math.min(MIN_GAP, 0.01);
  } else st.minGap = MIN_GAP;
  st.depthScale = st.historicFrontage && zone==='residential_middle' ? Math.max(depthScale,0.97) : depthScale;
  st.targetCov = targetCov;
  st.blockMinEdgeRoadD = Infinity;

  if (zone === 'noble_wealthy' && !isSuburb) {
    packNobleEstateBlock(st, F);
    return out;
  }

  const outerEdges = extractRingEdges(F);
  if (outerEdges.length < 3) return [];
  const order = outerEdges.slice();
  for (let i = 1; i < order.length; i += 1) {
    const key = order[i];
    const keyLen = key.len;
    let j = i - 1;
    while (j >= 0 && order[j].len < keyLen) {
      order[j + 1] = order[j];
      j -= 1;
    }
    order[j + 1] = key;
  }

  // 1. Corner-wrapped L-shaped compounds interlocking street corners
  if (effCap > 1 && !isSuburb && cap >= 4 && prof.allowCornerL > 0 && rng.chance(blk.development === 'extension' ? Math.min(0.9,prof.allowCornerL*1.6) : prof.allowCornerL)) {
    packCornerLCompound(st, outerEdges, order);
  }

  // 1b. Acute-corner beveled wedge buildings filling `< 80°` street-corner tips
  if (effCap > 1 && !isSuburb && !isImperial) {
    packAcuteCornerWedges(st, outerEdges);
  }

  // 2. Outer street-fronting perimeter ring (with curved-street fan trapezoids on oblique organic edges!)
  packPerimeterRing(st, order);

  // 3. Organic staggered chord-clipped interior infill (ONLY when zone profile allows inner rings, e.g. dense slums —
  //    normal residential/commercial/civic blocks keep real 20%–40% enclosed courtyards instead of mahjong interior rows!)
  if (!isSuburb && !hasCourt && prof.maxInnerRings > 0 && out.length < effCap && st.coveredArea / blockArea < targetCov) {
    packInteriorInfill(st, F, order);
  }

  // 4. Inner-wall frontage townhouses filling 40–50m dead-bands behind inner curtain walls
  // (placed AFTER interior infill so per-block unfronted count stays strictly <= 2!)
  if (!isSuburb && !isImperial) {
    packInnerWallFrontage(st, outerEdges);
  }

  // 5. Never leave a dry urban parcel hollow
  if (out.length === 0 && !isSuburb) {
    packHollowFallback(st, order);
  }
  return out;
}

export function isFillableKind(kind: StreetBlockKind): boolean {
  return kind === 'core' || kind === 'commercial' || kind === 'residential' || kind === 'workshop' || kind === 'dock';
}

/** Zone- & area-proportional per-block caps supporting 5,000–15,000 authentic megacity footprints. */
export function computeBlockCaps(
  blocks: readonly StreetBlockZone[],
  mpu: number,
  budget: number,
  coreCenter: Vec2,
  maxRadius: number,
  isImperial = false,
): Map<string, number> {
  let sum = 0;
  const raws: Array<[StreetBlockZone, number, CityUrbanZoneArchetype, number]> = [];
  for (const b of blocks) {
    if (!isFillableKind(b.kind)) continue;
    const open = stripClosingDuplicate(b.polygon);
    const areaU2 = Math.abs(signedArea(open));
    const c = polygonCentroid(open);
    const dn = clamp(dist(c, coreCenter) / Math.max(1, maxRadius), 0, 1);
    const zone: CityUrbanZoneArchetype = b.zoneArchetype ?? 'residential_middle';
    const prof = ZONE_PROFILES[zone];
    const avgFootprintM2 =
      ((prof.spec.wMin + prof.spec.wMax) * 0.5) * ((prof.spec.dMin + prof.spec.dMax) * 0.5);
    const effAU2 = Math.max(1.2, avgFootprintM2 / (mpu * mpu));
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
    sum += raw;
    raws.push([b, raw, zone, dn]);
  }
  const scale = sum > 0 ? Math.min(2.25, Math.max(1.15, budget / sum)) : 1;
  const caps = new Map<string, number>();
  for (const [b, raw, zone, dn] of raws) {
    const lo = isImperial ? 6 : 3;
    const hi =
      zone === 'slum_tenement'
        ? 145
        : zone === 'noble_wealthy'
          ? isImperial
            ? 10
            : 4
          : zone === 'workshop_harbor'
            ? 42
            : zone === 'royal_civic'
              ? 48
              : zone === 'commercial_bustling'
                ? 58
                : dn < 0.52
                  ? 72
                  : 58;
    caps.set(b.id, clamp(Math.round(raw * scale), lo, hi));
  }
  return caps;
}
