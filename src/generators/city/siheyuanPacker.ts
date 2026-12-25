/**
 * World Map Studio — Organic City Engine: Step 6c — Eastern Imperial Grid Courtyard (Siheyuan) Block Packer
 * (`src/generators/city/siheyuanPacker.ts`)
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
import { clamp, dist } from '../../engine/geometry';
import type { Prng } from '../../engine/prng';
import {
  EMPTY_POLY,
  normalizeAngle,
  r2,
  ROOF_PALETTES_BY_ZONE,
} from './shared';
import {
  bboxOfPts,
  hasCleanRoundedMinEdge,
  maxRoundedEdgeMeters,
  pointInOpenPolyXY,
  pointToSegDistSq,
  type PolyCache,
  polyPolyCloserThan,
  signedArea,
} from './geometry';
import { isSimplePoly } from './polylineOps';
import {
  type BlockClearScope,
  type BuildingCtx,
  buildingIsClear,
  isPolyStreetFronted,
  type UrbanFrontRoadSeg,
} from './buildingContext';
import {
  growPlacedPool,
  lastBestUrbanIdx,
  minUrbanRoadDistFast,
  packCandBB,
  packScratchQuad,
  plCap,
  plHw,
  plMaxX,
  plMaxY,
  plMinX,
  plMinY,
  plPoly,
} from './buildingPackState';

/**
 * Packs zone-differentiated enclosed 3–4 sided siheyuan courtyard compounds inside orthogonal
 * `imperial_grid` wards:
 * - `royal_civic`: grand ceremonial 1×1 / 2×1 multi-tier courtyard halls
 * - `noble_wealthy`: single spacious garden-estate siheyuan compound (low density, wide halls >= 26m)
 * - `commercial_bustling`: dense 2×2 merchant courtyard blocks
 * - `workshop_harbor`: long craft & storage halls flanking wide open work yards
 * - `residential_middle`: classic 2×2 / 2×1 / 1×2 enclosed siheyuan courtyard compounds
 * - `slum_tenement`: returns [] to fall through to dense narrow tenement shack packing
 */
function siheyuanSideMaxRoadDist(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  localUrbanRoads: readonly UrbanFrontRoadSeg[],
): number {
  if (localUrbanRoads.length === 0) return 0;
  minUrbanRoadDistFast((ax + bx) * 0.5, (ay + by) * 0.5, localUrbanRoads);
  if (lastBestUrbanIdx < 0) return Infinity;
  const r0 = localUrbanRoads[lastBestUrbanIdx];
  const dA = Math.sqrt(pointToSegDistSq(ax, ay, r0.a[0], r0.a[1], r0.b[0], r0.b[1])) - r0.halfW;
  const dB = Math.sqrt(pointToSegDistSq(bx, by, r0.a[0], r0.a[1], r0.b[0], r0.b[1])) - r0.halfW;
  const m = dA > dB ? dA : dB;
  return m > 0 ? m : 0;
}

export function packSiheyuanBlock(
  blk: StreetBlockZone,
  zone: CityUrbanZoneArchetype,
  role: CityLandmarkRingHint,
  dn: number,
  mpu: number,
  rng: Prng,
  ctx: BuildingCtx,
  scope: BlockClearScope,
  localUrbanRoads: readonly UrbanFrontRoadSeg[],
  Fc: PolyCache,
  F: readonly Vec2[],
  cap: number,
  idPrefix: string,
  maxEmit = Infinity,
): StreetBuildingFootprint[] {
  if (zone === 'slum_tenement') return [];
  const effCap = Math.min(cap, maxEmit);
  if (effCap <= 0) return [];

  const bb = bboxOfPts(F);
  const bW = bb.maxX - bb.minX;
  const bH = bb.maxY - bb.minY;
  const palette = ROOF_PALETTES_BY_ZONE[zone];
  const out: StreetBuildingFootprint[] = [];
  let placedLen = 0;
  let hasNonAabb = false;
  const SEAM = 0.07;
  const scopeEmpty =
    scope.skipWater &&
    scope.walls.length === 0 &&
    scope.skipMoat &&
    scope.landmarks.length === 0 &&
    scope.roads.length === 0;
  const sQuad = packScratchQuad;
  const sBB = packCandBB;

  const isNoble = zone === 'noble_wealthy';
  const isWorkshop = zone === 'workshop_harbor';
  const isRoyal = zone === 'royal_civic';

  // Compact Phase 17 imperial wards use 1x1 perimeter-enclosed siheyuan (2x1 / 1x2 only when span >= 108m — ZERO buried interior cells!)
  const minCellW = isNoble ? bW * 0.95 : 106 / mpu;
  const minCellH = isNoble ? bH * 0.95 : 106 / mpu;
  const maxCols = isNoble ? 1 : 2;
  const maxRows = isNoble ? 1 : 2;
  const nCols = Math.max(1, Math.min(maxCols, Math.floor(bW / Math.max(1, minCellW))));
  const nRows = Math.max(1, Math.min(maxRows, Math.floor(bH / Math.max(1, minCellH))));
  const lane = isNoble ? 0 : 0.7;
  const pad = isNoble ? Math.min(1.6, Math.min(bW, bH) * 0.08) : 0;
  const effW = bW - pad * 2;
  const effH = bH - pad * 2;
  const cellW = (effW - lane * (nCols - 1)) / nCols;
  const cellH = (effH - lane * (nRows - 1)) / nRows;
  if (cellW < 6.0 || cellH < 6.0) return [];

  const fcOpen = Fc.open;
  const fcIsAabb =
    fcOpen.length === 4 &&
    Math.abs(signedArea(fcOpen)) >= (Fc.maxX - Fc.minX) * (Fc.maxY - Fc.minY) * 0.9995;
  const hasUrbanRoads = localUrbanRoads.length > 0;
  const perimX0 = bb.minX + pad;
  const perimX1 = bb.maxX - pad;
  const perimY0 = bb.minY + pad;
  const perimY1 = bb.maxY - pad;
  const dNorth = hasUrbanRoads ? siheyuanSideMaxRoadDist(perimX0, perimY0, perimX1, perimY0, localUrbanRoads) : 0;
  const dSouth = hasUrbanRoads ? siheyuanSideMaxRoadDist(perimX0, perimY1, perimX1, perimY1, localUrbanRoads) : 0;
  const dWest = hasUrbanRoads ? siheyuanSideMaxRoadDist(perimX0, perimY0, perimX0, perimY1, localUrbanRoads) : 0;
  const dEast = hasUrbanRoads ? siheyuanSideMaxRoadDist(perimX1, perimY0, perimX1, perimY1, localUrbanRoads) : 0;

  const targetBayU =
    (zone === 'residential_middle'
      ? 14.5
      : zone === 'commercial_bustling'
        ? 17.5
        : zone === 'royal_civic'
          ? 20.5
          : zone === 'workshop_harbor'
            ? 22.0
            : 28.0) / mpu;

  const commit = (
    poly: Vec2[],
    kind: StreetBlockKind,
    ridge: number,
    heightTier: 1 | 2 | 3,
    checkSimple: boolean,
    requireFronted = true,
    isAabb = false,
  ): boolean => {
    if (out.length >= maxEmit) return false;
    const nPoly = poly.length;
    let minX: number;
    let maxX: number;
    let minY: number;
    let maxY: number;
    if (isAabb) {
      minX = poly[0][0];
      maxX = poly[2][0];
      minY = poly[0][1];
      maxY = poly[2][1];
    } else {
      minX = poly[0][0];
      maxX = minX;
      minY = poly[0][1];
      maxY = minY;
      for (let i = 1; i < nPoly; i += 1) {
        const px = poly[i][0];
        const py = poly[i][1];
        if (px < minX) minX = px;
        else if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        else if (py > maxY) maxY = py;
      }
    }
    if (minX < Fc.minX || maxX > Fc.maxX || minY < Fc.minY || maxY > Fc.maxY) return false;
    if (checkSimple && !isSimplePoly(poly)) return false;
    if (!hasCleanRoundedMinEdge(poly, 2.62 / mpu)) return false;
    if (kind === 'residential' || kind === 'commercial' || kind === 'workshop') {
      const polyAreaM2 = (isAabb ? (maxX - minX) * (maxY - minY) : Math.abs(signedArea(poly))) * mpu * mpu;
      if (polyAreaM2 > 940 || maxRoundedEdgeMeters(poly, mpu) > 51.0) return false;
    }
    let minSide = 0;
    let diagLen = 0;
    if (nPoly === 4) {
      const ew = isAabb ? maxX - minX : dist(poly[0], poly[1]);
      const eh = isAabb ? maxY - minY : dist(poly[1], poly[2]);
      const minE = ew < eh ? ew : eh;
      const maxE = ew > eh ? ew : eh;
      if (minE * mpu < 5.0 || maxE > 3.75 * minE) return false;
      minSide = minE;
      diagLen = isAabb ? Math.sqrt(ew * ew + eh * eh) : 0;
    }
    if (!fcIsAabb) {
      for (let i = 0; i < nPoly; i += 1) {
        if (!pointInOpenPolyXY(poly[i][0], poly[i][1], fcOpen)) return false;
      }
    }
    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;
    for (let i = 0; i < placedLen; i += 1) {
      const dx = minX > plMaxX[i] ? minX - plMaxX[i] : plMinX[i] > maxX ? plMinX[i] - maxX : 0;
      if (dx >= 0.06) continue;
      const dy = minY > plMaxY[i] ? minY - plMaxY[i] : plMinY[i] > maxY ? plMinY[i] - maxY : 0;
      if (dy >= 0.06) continue;
      if (isAabb && plHw[i] > 0) {
        if (dx * dx + dy * dy < 0.0036) return false;
      } else {
        const qPoly =
          plHw[i] > 0
            ? [
                [plMinX[i], plMinY[i]] as Vec2,
                [plMaxX[i], plMinY[i]] as Vec2,
                [plMaxX[i], plMaxY[i]] as Vec2,
                [plMinX[i], plMaxY[i]] as Vec2,
              ]
            : plPoly[i];
        if (polyPolyCloserThan(poly, qPoly, 0.06)) return false;
      }
    }
    if (requireFronted && hasUrbanRoads) {
      let fastFrontOk = false;
      if (isAabb) {
        const lim = 1.30 * minSide;
        if (
          (Math.abs(minY - perimY0) < 0.05 && dNorth + (maxY - minY) * 0.5 <= lim) ||
          (Math.abs(maxY - perimY1) < 0.05 && dSouth + (maxY - minY) * 0.5 <= lim) ||
          (Math.abs(minX - perimX0) < 0.05 && dWest + (maxX - minX) * 0.5 <= lim) ||
          (Math.abs(maxX - perimX1) < 0.05 && dEast + (maxX - minX) * 0.5 <= lim)
        ) {
          fastFrontOk = true;
        }
      }
      if (!fastFrontOk && !isPolyStreetFronted(poly, localUrbanRoads, 1.32, cx, cy, minSide, diagLen)) return false;
    }
    if (!scopeEmpty) {
      sBB.minX = minX;
      sBB.minY = minY;
      sBB.maxX = maxX;
      sBB.maxY = maxY;
      const rad = Math.sqrt((maxX - cx) * (maxX - cx) + (maxY - cy) * (maxY - cy));
      if (!buildingIsClear(poly, ctx, scope, sBB, cx, cy, rad)) return false;
    }
    if (placedLen >= plCap) growPlacedPool(placedLen + 1);
    plMinX[placedLen] = minX;
    plMaxX[placedLen] = maxX;
    plMinY[placedLen] = minY;
    plMaxY[placedLen] = maxY;
    plHw[placedLen] = isAabb ? 1 : 0;
    if (!isAabb) {
      hasNonAabb = true;
      plPoly[placedLen] =
        poly === sQuad
          ? [
              [poly[0][0], poly[0][1]],
              [poly[1][0], poly[1][1]],
              [poly[2][0], poly[2][1]],
              [poly[3][0], poly[3][1]],
            ]
          : poly;
    } else {
      plPoly[placedLen] = EMPTY_POLY;
    }
    void hasNonAabb;
    placedLen += 1;
    const closedPoly: Vec2[] = [];
    for (let i = 0; i < nPoly; i += 1) {
      closedPoly.push([r2(poly[i][0]), r2(poly[i][1])]);
    }
    closedPoly.push(closedPoly[0]);
    out.push({
      id: `${idPrefix}-${blk.id}-${out.length}`,
      polygon: closedPoly,
      kind,
      roofColor: palette[rng.nextInt(0, palette.length - 1)],
      heightTier,
      ringRole: role,
      ridgeAngle: r2(normalizeAngle(ridge)),
      zoneArchetype: zone,
    });
    return true;
  };

  const commitAabb = (
    x0: number,
    x1: number,
    y0: number,
    y1: number,
    kind: StreetBlockKind,
    ridge: number,
    tier: 1 | 2 | 3,
  ): boolean => {
    sQuad[0][0] = x0;
    sQuad[0][1] = y0;
    sQuad[1][0] = x1;
    sQuad[1][1] = y0;
    sQuad[2][0] = x1;
    sQuad[2][1] = y1;
    sQuad[3][0] = x0;
    sQuad[3][1] = y1;
    return commit(sQuad, kind, ridge, tier, false, true, true);
  };

  // Strict physical siheyuan pavilion caps (subdivide oversized halls into multi-bay wings: <= 950 m², <= 52 m!)
  const SIHEYUAN_MAX_AREA_M2 = 900;
  const SIHEYUAN_MAX_DIM_M = 47.5;

  // Helper: partition a span into varied architectural bays (narrow ear rooms 8–11m, townhouses 13–19m, wide main hall 21–33m)
  // achieving rich Watabou/classical street rhythm (width CV >= 0.34) with flush party-wall seams!
  const partitionVariedBays = (span: number, depth: number, maxBayU: number): number[] => {
    const minBayU = Math.max(7.6 / mpu, depth * 0.30);
    const hardMaxU = Math.max(minBayU + 0.2, Math.min(maxBayU * 0.96, 33.5 / mpu));
    if (span <= minBayU * 1.95) return [Math.min(span, hardMaxU)];
    const widths: number[] = [];
    let rem = span;
    let guard = 0;
    while (rem > minBayU * 0.95 && guard < 12) {
      guard += 1;
      const roll = rng.next();
      // Mix narrow shopfronts/ear-rooms (~42%), mid pavilions (~28%), wide main halls (~30%)
      let wantM =
        roll < 0.42
          ? rng.range(7.8, 10.8)
          : roll < 0.70
            ? rng.range(13.0, 18.8)
            : rng.range(21.5, 32.5);
      if (isNoble) wantM = Math.max(wantM, rng.range(15.0, 34.0));
      let bw = clamp(wantM / mpu, minBayU, hardMaxU);
      const after = rem - bw - SEAM;
      if (after < minBayU) {
        if (rem <= hardMaxU) {
          bw = rem;
        } else {
          // Split remainder asymmetrically (~34% / ~66%) rather than equal halves
          const splitA = clamp(rem * rng.range(0.30, 0.38) - SEAM * 0.5, minBayU, hardMaxU);
          const splitB = rem - splitA - SEAM;
          if (splitB >= minBayU && splitB <= hardMaxU) {
            widths.push(splitA, splitB);
            rem = 0;
            break;
          }
          bw = Math.min(hardMaxU, rem * 0.5);
        }
      }
      widths.push(bw);
      rem -= bw + SEAM;
    }
    return widths;
  };

  // Helper: split siheyuan hall/wing into authentic asymmetrical multi-bay pavilions (`正房/耳房/东厢/西厢/倒座`)
  // with stepped courtyard-facing rear eaves while keeping outer streetwall crisp!
  const commitHStrip = (
    ax0: number,
    ax1: number,
    ay0: number,
    ay1: number,
    kind: StreetBlockKind,
    tier: 1 | 2 | 3,
    limit: number,
    courtyardSide: 1 | -1 = 1,
  ): void => {
    const span = ax1 - ax0;
    const depth = ay1 - ay0;
    const depthM = Math.max(8, depth * mpu);
    const maxBayM = Math.min(SIHEYUAN_MAX_DIM_M, SIHEYUAN_MAX_AREA_M2 / depthM);
    const maxBayU = Math.max(2.0, maxBayM / mpu);
    const widths = partitionVariedBays(span, depth, maxBayU);
    let cur = ax0;
    for (let k = 0; k < widths.length && out.length < limit; k += 1) {
      const bw = widths[k];
      // Step narrow ear-rooms back by 1.8–3.2m on the courtyard side so roof masses articulate naturally
      const minStepFloorU = (zone === 'residential_middle' ? 16.4 : zone === 'commercial_bustling' ? 18.2 : 12.0) / mpu;
      const isNarrow = bw * mpu < 11.8;
      const stepU = isNarrow && depth > minStepFloorU + 0.8 / mpu ? rng.range(1.5, 2.8) / mpu : (k % 2 === 1 && depth > minStepFloorU + 1.4 / mpu ? rng.range(0.7, 1.6) / mpu : 0);
      const yA = courtyardSide === -1 ? Math.min(ay1 - minStepFloorU, ay0 + stepU) : ay0;
      const yB = courtyardSide === 1 ? Math.max(ay0 + minStepFloorU, ay1 - stepU) : ay1;
      const bayTier: 1 | 2 | 3 = bw * mpu >= 21.0 ? tier : (Math.max(1, tier - 1) as 1 | 2 | 3);
      commitAabb(cur, Math.min(ax1, cur + bw), yA, yB, kind, 0, bayTier);
      cur += bw + SEAM;
    }
  };
  const commitVStrip = (
    ax0: number,
    ax1: number,
    ay0: number,
    ay1: number,
    kind: StreetBlockKind,
    tier: 1 | 2 | 3,
    limit: number,
    courtyardSide: 1 | -1 = 1,
  ): void => {
    const span = ay1 - ay0;
    const depth = ax1 - ax0;
    const depthM = Math.max(8, depth * mpu);
    const maxBayM = Math.min(SIHEYUAN_MAX_DIM_M, SIHEYUAN_MAX_AREA_M2 / depthM);
    const maxBayU = Math.max(2.0, maxBayM / mpu);
    const heights = partitionVariedBays(span, depth, maxBayU);
    let cur = ay0;
    for (let k = 0; k < heights.length && out.length < limit; k += 1) {
      const bh = heights[k];
      const minStepFloorU = (zone === 'residential_middle' ? 16.4 : zone === 'commercial_bustling' ? 18.2 : 12.0) / mpu;
      const isNarrow = bh * mpu < 11.8;
      const stepU = isNarrow && depth > minStepFloorU + 0.8 / mpu ? rng.range(1.5, 2.8) / mpu : (k % 2 === 1 && depth > minStepFloorU + 1.4 / mpu ? rng.range(0.7, 1.6) / mpu : 0);
      const xA = courtyardSide === -1 ? Math.min(ax1 - minStepFloorU, ax0 + stepU) : ax0;
      const xB = courtyardSide === 1 ? Math.max(ax0 + minStepFloorU, ax1 - stepU) : ax1;
      const bayTier: 1 | 2 | 3 = bh * mpu >= 21.0 ? tier : (Math.max(1, tier - 1) as 1 | 2 | 3);
      commitAabb(xA, xB, cur, Math.min(ay1, cur + bh), kind, Math.PI * 0.5, bayTier);
      cur += bh + SEAM;
    }
  };

  // Dedicated imperial workshop ward: deep-eave (22–34m) varied L-shaped foundries, N-S bellows halls,
  // square kiln pavilions & E-W warehouses around open stone forging yards — ZERO shutter slats!
  if (isWorkshop) {
    const kind = blk.kind;
    const minSide = Math.max(1.25, 11.0 / mpu);
    const gap = Math.max(0.35, 2.0 / mpu);
    const wsCols = Math.max(1, Math.min(2, Math.floor(bW / Math.max(1, 108 / mpu))));
    const wsRows = Math.max(1, Math.min(2, Math.floor(bH / Math.max(1, 108 / mpu))));
    const wsLane = 0.7;
    const cW = (bW - wsLane * (wsCols - 1)) / wsCols;
    const cH = (bH - wsLane * (wsRows - 1)) / wsRows;
    const totalWsCells = wsCols * wsRows;

    const commitWorkshopRect = (
      rx0: number,
      rx1: number,
      ry0: number,
      ry1: number,
      tier: 1 | 2 | 3,
      limit: number,
    ): boolean => {
      if (out.length >= limit) return false;
      const rw = rx1 - rx0;
      const rh = ry1 - ry0;
      if (rw < minSide || rh < minSide) return false;
      const rwM = rw * mpu;
      const rhM = rh * mpu;
      const areaM2 = rwM * rhM;
      if (areaM2 > SIHEYUAN_MAX_AREA_M2 || rwM > SIHEYUAN_MAX_DIM_M || rhM > SIHEYUAN_MAX_DIM_M) {
        const splitHoriz = rw >= rh;
        const maxAxisM = Math.min(SIHEYUAN_MAX_DIM_M, SIHEYUAN_MAX_AREA_M2 / Math.max(8, splitHoriz ? rhM : rwM));
        const nSplit = Math.max(2, Math.ceil((splitHoriz ? rwM : rhM) / Math.max(9.5, maxAxisM)));
        let anyOk = false;
        if (splitHoriz) {
          const segW = (rw - SEAM * (nSplit - 1)) / nSplit;
          for (let k = 0; k < nSplit && out.length < limit; k += 1) {
            const sx0 = rx0 + k * (segW + SEAM);
            if (commitAabb(sx0, sx0 + segW, ry0, ry1, kind, 0, k === 0 ? tier : 1)) anyOk = true;
          }
        } else {
          const segH = (rh - SEAM * (nSplit - 1)) / nSplit;
          for (let k = 0; k < nSplit && out.length < limit; k += 1) {
            const sy0 = ry0 + k * (segH + SEAM);
            if (commitAabb(rx0, rx1, sy0, sy0 + segH, kind, Math.PI * 0.5, k === 0 ? tier : 1)) anyOk = true;
          }
        }
        return anyOk;
      }
      const ridge = rw >= rh * 0.96 ? 0 : Math.PI * 0.5;
      return commitAabb(rx0, rx1, ry0, ry1, kind, ridge, tier);
    };

    const commitVerticalCol = (
      cx0: number,
      cx1: number,
      cy0: number,
      cy1: number,
      bays: number,
      tier: 1 | 2 | 3,
      limit: number,
    ): void => {
      const colW = cx1 - cx0;
      const span = cy1 - cy0;
      if (colW < minSide || span < minSide) return;
      const n = Math.max(1, Math.min(bays, Math.floor((span + gap) / (Math.max(minSide, 16 / mpu) + gap))));
      const segH = (span - gap * (n - 1)) / n;
      for (let k = 0; k < n && out.length < limit; k += 1) {
        const sy0 = cy0 + k * (segH + gap);
        const sy1 = Math.min(cy1, sy0 + segH);
        commitWorkshopRect(cx0, cx1, sy0, sy1, k === 0 ? tier : 1, limit);
      }
    };

    const commitHorizontalRow = (
      rx0: number,
      rx1: number,
      ry0: number,
      ry1: number,
      bays: number,
      tier: 1 | 2 | 3,
      limit: number,
    ): void => {
      const rowH = ry1 - ry0;
      const span = rx1 - rx0;
      if (rowH < minSide || span < minSide) return;
      const n = Math.max(1, Math.min(bays, Math.floor((span + gap) / (Math.max(minSide, 16 / mpu) + gap))));
      const segW = (span - gap * (n - 1)) / n;
      for (let k = 0; k < n && out.length < limit; k += 1) {
        const sx0 = rx0 + k * (segW + gap);
        const sx1 = Math.min(rx1, sx0 + segW);
        commitWorkshopRect(sx0, sx1, ry0, ry1, k === 0 ? tier : 1, limit);
      }
    };

    let wsIdx = 0;
    for (let wr = 0; wr < wsRows && out.length < effCap; wr += 1) {
      for (let wc = 0; wc < wsCols && out.length < effCap; wc += 1) {
        wsIdx += 1;
        const rem = totalWsCells - wsIdx;
        const cellLimit = Math.min(effCap, Math.max(out.length + 3, cap - rem * 3));
        const x0 = bb.minX + wc * (cW + wsLane);
        const y0 = bb.minY + wr * (cH + wsLane);
        const x1 = x0 + cW;
        const y1 = y0 + cH;

        const makeCellL = (
          corner: 0 | 1 | 2 | 3,
          armW: number,
          armH: number,
          dX: number,
          dY: number,
        ): Vec2[] => {
          if (corner === 0) {
            return [[x0, y0], [x0 + armW, y0], [x0 + armW, y0 + dY], [x0 + dX, y0 + dY], [x0 + dX, y0 + armH], [x0, y0 + armH]];
          }
          if (corner === 1) {
            return [[x1 - armW, y0], [x1, y0], [x1, y0 + armH], [x1 - dX, y0 + armH], [x1 - dX, y0 + dY], [x1 - armW, y0 + dY]];
          }
          if (corner === 2) {
            return [[x1 - dX, y1 - armH], [x1, y1 - armH], [x1, y1], [x1 - armW, y1], [x1 - armW, y1 - dY], [x1 - dX, y1 - dY]];
          }
          return [[x0, y1 - armH], [x0 + dX, y1 - armH], [x0 + dX, y1 - dY], [x0 + armW, y1 - dY], [x0 + armW, y1], [x0, y1]];
        };

        const archetype = rng.nextInt(0, 3);
        const yard = Math.max(0.85, Math.min(cW, cH) * rng.range(0.10, 0.16));

        if (archetype === 0 || archetype === 2) {
          const corner = rng.nextInt(0, 3) as 0 | 1 | 2 | 3;
          const minNotchWs = Math.max(0.85, 3.2 / mpu);
          const dX = clamp(rng.range(17.5, 21.5) / mpu, minSide, Math.min(cW * 0.42, 22.5 / mpu));
          const dY = clamp(rng.range(17.5, 21.5) / mpu, minSide, Math.min(cH * 0.42, 22.5 / mpu));
          const maxAreaU2 = SIHEYUAN_MAX_AREA_M2 / (mpu * mpu);
          const maxDimU = SIHEYUAN_MAX_DIM_M / mpu;
          const armW0 = clamp(cW * rng.range(0.50, 0.66), Math.max(minSide * 1.5, dX + minNotchWs), Math.min(cW - minSide - gap, maxDimU, 36.0 / mpu));
          const maxArmHFromArea = (maxAreaU2 - armW0 * dY) / Math.max(1e-4, dX) + dY;
          const armH = clamp(
            Math.min(cH * rng.range(0.50, 0.66), maxArmHFromArea),
            Math.max(minSide * 1.5, dY + minNotchWs),
            Math.min(cH - minSide - gap, maxDimU, 36.0 / mpu),
          );
          const armW = Math.min(armW0, (maxAreaU2 - (armH - dY) * dX) / Math.max(1e-4, dY));
          if (armW > dX + minNotchWs * 0.9 && armH > dY + minNotchWs * 0.9) {
            commit(makeCellL(corner, armW, armH, dX, dY), kind, armW >= armH ? 0 : Math.PI * 0.5, 2, true);
          }

          const oppCorner = ((corner + 2) % 4) as 0 | 1 | 2 | 3;
          const isLeftL = corner === 0 || corner === 3;
          const isTopL = corner === 0 || corner === 1;

          if (archetype === 2 && out.length < cellLimit) {
            const dX2 = clamp(rng.range(17.0, 21.0) / mpu, minSide, Math.min(cW * 0.40, 21.5 / mpu));
            const dY2 = clamp(rng.range(17.0, 21.0) / mpu, minSide, Math.min(cH * 0.40, 21.5 / mpu));
            const armW20 = clamp(cW * rng.range(0.46, 0.60), Math.max(minSide * 1.5, dX2 + minNotchWs), Math.min(cW - dX - yard * 0.4, maxDimU, 35.0 / mpu));
            const maxArmH2FromArea = (maxAreaU2 - armW20 * dY2) / Math.max(1e-4, dX2) + dY2;
            const armH2 = clamp(
              Math.min(cH * rng.range(0.46, 0.60), maxArmH2FromArea),
              Math.max(minSide * 1.5, dY2 + minNotchWs),
              Math.min(cH - dY - yard * 0.4, maxDimU, 35.0 / mpu),
            );
            const armW2 = Math.min(armW20, (maxAreaU2 - (armH2 - dY2) * dX2) / Math.max(1e-4, dY2));
            if (armW2 > dX2 + minNotchWs * 0.9 && armH2 > dY2 + minNotchWs * 0.9) {
              commit(makeCellL(oppCorner, armW2, armH2, dX2, dY2), kind, armH2 > armW2 ? Math.PI * 0.5 : 0, 1, true);
            }
          } else {
            const vW = clamp(rng.range(25.0, 32.5) / mpu, minSide, Math.min(cW * 0.44, cW - dX - yard * 0.35));
            const vx0 = isLeftL ? x1 - vW : x0;
            const vx1 = isLeftL ? x1 : x0 + vW;
            const vyStart = isTopL ? y0 + dY + gap : y0;
            const vyEnd = isTopL ? y1 : y1 - dY - gap;
            commitVerticalCol(vx0, vx1, vyStart, vyEnd, 3, 2, cellLimit);
          }

          const hD = clamp(rng.range(24.0, 31.5) / mpu, minSide, Math.min(cH * 0.44, cH - dY - yard * 0.35));
          const hy0 = isTopL ? y1 - hD : y0;
          const hy1 = isTopL ? y1 : y0 + hD;
          const hx0 = isLeftL ? x0 : x0 + Math.min(cW * 0.46, dX + gap);
          const hx1 = isLeftL ? x1 - Math.min(cW * 0.46, dX + gap) : x1;
          commitHorizontalRow(hx0, hx1, hy0, hy1, 3, 1, cellLimit);
        } else if (archetype === 1) {
          const colW = clamp(rng.range(25.5, 33.0) / mpu, minSide, cW * 0.44);
          const barH = clamp(rng.range(24.5, 32.0) / mpu, minSide, cH * 0.44);
          const barAtTop = rng.chance(0.5);
          if (barAtTop) {
            commitHorizontalRow(x0, x1, y0, y0 + barH, 3, 2, cellLimit);
            commitVerticalCol(x0, x0 + colW, y0 + barH + gap, y1, 2, 2, cellLimit);
            commitVerticalCol(x1 - colW, x1, y0 + barH + gap, y1, 2, 1, cellLimit);
          } else {
            commitHorizontalRow(x0, x1, y1 - barH, y1, 3, 2, cellLimit);
            commitVerticalCol(x0, x0 + colW, y0, y1 - barH - gap, 2, 2, cellLimit);
            commitVerticalCol(x1 - colW, x1, y0, y1 - barH - gap, 2, 1, cellLimit);
          }
          if (out.length < cellLimit && cW - colW * 2 > minSide * 1.2) {
            const kW = clamp(rng.range(22.5, 29.0) / mpu, minSide, (cW - colW * 2) * 0.82);
            const kH = clamp(rng.range(24.5, 31.0) / mpu, minSide, (cH - barH) * 0.50);
            const kx0 = (x0 + x1 - kW) * 0.5;
            const ky0 = barAtTop ? y1 - kH : y0;
            commitWorkshopRect(kx0, kx0 + kW, ky0, ky0 + kH, 1, cellLimit);
          }
        } else {
          const mainH = clamp(rng.range(26.5, 34.0) / mpu, minSide, cH * 0.46);
          const sideW = clamp(rng.range(25.0, 32.5) / mpu, minSide, cW * 0.44);
          const sideOnEast = rng.chance(0.5);
          commitHorizontalRow(x0, x1, y0, y0 + mainH, 3, 2, cellLimit);
          const midY0 = y0 + mainH + gap * 1.2;
          const midY1 = y1;
          if (sideOnEast) {
            commitVerticalCol(x1 - sideW, x1, midY0, midY1, 2, 2, cellLimit);
            const remW = x1 - sideW - gap - x0;
            const botH = clamp(rng.range(24.0, 31.0) / mpu, minSide, (midY1 - midY0) * 0.54);
            commitHorizontalRow(x0, x0 + remW * 0.86, midY1 - botH, midY1, 2, 1, cellLimit);
            const sqW = clamp(rng.range(21.5, 28.0) / mpu, minSide, remW * 0.58);
            const sqH = clamp(rng.range(23.5, 30.5) / mpu, minSide, (midY1 - midY0) * 0.54);
            commitWorkshopRect(x0, x0 + sqW, midY0, midY0 + sqH, 1, cellLimit);
          } else {
            commitVerticalCol(x0, x0 + sideW, midY0, midY1, 2, 2, cellLimit);
            const rxStart = x0 + sideW + gap;
            const remW = x1 - rxStart;
            const botH = clamp(rng.range(24.0, 31.0) / mpu, minSide, (midY1 - midY0) * 0.54);
            commitHorizontalRow(rxStart + remW * 0.14, x1, midY1 - botH, midY1, 2, 1, cellLimit);
            const sqW = clamp(rng.range(21.5, 28.0) / mpu, minSide, remW * 0.58);
            const sqH = clamp(rng.range(23.5, 30.5) / mpu, minSide, (midY1 - midY0) * 0.54);
            commitWorkshopRect(x1 - sqW, x1, midY0, midY0 + sqH, 1, cellLimit);
          }
        }
      }
    }

    if (out.length > 0) return out;
  }

  const totalCells = Math.max(1, nRows * nCols);
  let cellIdx = 0;
  for (let r = 0; r < nRows && out.length < effCap; r += 1) {
    for (let c = 0; c < nCols && out.length < effCap; c += 1) {
      cellIdx += 1;
      const remCells = totalCells - cellIdx;
      const cellLimit = Math.min(effCap, Math.max(out.length + 4, cap - remCells * 4));

      const x0 = bb.minX + pad + c * (cellW + lane);
      const y0 = bb.minY + pad + r * (cellH + lane);
      const x1 = x0 + cellW;
      const y1 = y0 + cellH;

      const isInnerSiheyuan = dn < 0.56;
      const isOuterSiheyuan = dn >= 0.58;
      const dBase = isNoble
        ? 31.0 / mpu
        : isRoyal
          ? 25.0 / mpu
          : zone === 'commercial_bustling'
            ? (isInnerSiheyuan ? 26.2 : isOuterSiheyuan ? 24.0 : 25.0) / mpu
            : (isInnerSiheyuan ? 21.0 : isOuterSiheyuan ? 19.6 : 20.0) / mpu;
      const dMaxRatio = isNoble
        ? 0.38
        : zone === 'residential_middle'
          ? isInnerSiheyuan
            ? 0.34
            : isOuterSiheyuan
              ? 0.295
              : 0.305
          : isInnerSiheyuan
            ? 0.44
            : isOuterSiheyuan
              ? 0.37
              : 0.42;
      const minDepth = Math.max(1.4, (isNoble ? 24.5 : zone === 'commercial_bustling' ? 18.2 : 16.8) / mpu);
      const dMaxCap = isNoble ? Math.min(8.2, 33.0 / mpu) : Math.min(8.0, 32.0 / mpu);
      const dN = clamp(rng.range(dBase * 0.94, dBase * 1.12), minDepth, Math.min(cellH * dMaxRatio, dMaxCap));
      const dS = clamp(rng.range(dBase * 0.88, dBase * 1.04), minDepth, Math.min(cellH * dMaxRatio, Math.min(7.6, 31.0 / mpu)));
      const dE = clamp(rng.range(dBase * 0.90, dBase * 1.06), minDepth, Math.min(cellW * dMaxRatio, Math.min(7.6, 31.0 / mpu)));
      const dW = clamp(rng.range(dBase * 0.90, dBase * 1.06), minDepth, Math.min(cellW * dMaxRatio, Math.min(7.6, 31.0 / mpu)));
      const includeSouthWing = isNoble
        ? rng.chance(0.25)
        : isOuterSiheyuan && zone === 'residential_middle'
          ? rng.chance(0.56)
          : true;

      const kind = blk.kind;
      const mainTier: 1 | 2 | 3 = isRoyal || isNoble ? 3 : dn < 0.42 ? 3 : 2;
      const sideTier: 1 | 2 | 3 = isRoyal || isNoble ? 2 : dn < 0.45 ? 2 : 1;
      const southTier: 1 | 2 | 3 = isRoyal ? 2 : 1;

      const wy0 = y0 + dN + SEAM;
      const wy1 = includeSouthWing ? y1 - dS - SEAM : y1;
      // On ~35% of siheyuan compounds (and 60% of noble estates), wrap North hall + West wing into a capped L-wing!
      const minNotchU = Math.max(1.0, 2.85 / mpu);
      const lArmX = Math.min(cellW, Math.min(SIHEYUAN_MAX_DIM_M / mpu, Math.max(dW + minNotchU, targetBayU * 1.45)));
      const lArmY = Math.min(wy1 - y0, Math.min(SIHEYUAN_MAX_DIM_M / mpu, Math.max(dN + minNotchU, targetBayU * 1.45)));
      const lAreaM2 = (lArmX * dN + (lArmY - dN) * dW) * mpu * mpu;
      const useLCorner =
        lArmX > dW + minNotchU &&
        lArmY > dN + minNotchU &&
        lAreaM2 <= SIHEYUAN_MAX_AREA_M2 &&
        wy1 - wy0 >= Math.max(1.8, 12.0 / mpu) &&
        rng.chance(isNoble ? 0.60 : 0.32);
      if (useLCorner) {
        const lPoly: Vec2[] = [
          [x0, y0],
          [x0 + lArmX, y0],
          [x0 + lArmX, y0 + dN],
          [x0 + dW, y0 + dN],
          [x0 + dW, y0 + lArmY],
          [x0, y0 + lArmY],
        ];
        if (commit(lPoly, kind, 0, mainTier, true)) {
          if (out.length < cellLimit && x1 - (x0 + lArmX + SEAM) >= Math.max(1.4, 9.0 / mpu)) {
            commitHStrip(x0 + lArmX + SEAM, x1, y0, y0 + dN, kind, mainTier, cellLimit);
          }
          if (out.length < cellLimit && wy1 - (y0 + lArmY + SEAM) >= Math.max(1.4, 9.0 / mpu)) {
            commitVStrip(x0, x0 + dW, y0 + lArmY + SEAM, wy1, kind, sideTier, cellLimit);
          }
          if (includeSouthWing && out.length < cellLimit) commitHStrip(x0, x1, y1 - dS, y1, kind, southTier, cellLimit, -1);
          if (out.length < cellLimit) commitVStrip(x1 - dE, x1, wy0, wy1, kind, sideTier, cellLimit, -1);
        } else {
          commitHStrip(x0, x1, y0, y0 + dN, kind, mainTier, cellLimit, 1);
          if (includeSouthWing && out.length < cellLimit) commitHStrip(x0, x1, y1 - dS, y1, kind, southTier, cellLimit, -1);
          if (wy1 - wy0 >= Math.max(1.6, 10.5 / mpu)) {
            if (out.length < cellLimit) commitVStrip(x0, x0 + dW, wy0, wy1, kind, sideTier, cellLimit, 1);
            if (out.length < cellLimit) commitVStrip(x1 - dE, x1, wy0, wy1, kind, sideTier, cellLimit, -1);
          }
        }
      } else {
        commitHStrip(x0, x1, y0, y0 + dN, kind, mainTier, cellLimit, 1);
        if (includeSouthWing && out.length < cellLimit) commitHStrip(x0, x1, y1 - dS, y1, kind, southTier, cellLimit, -1);
        if (wy1 - wy0 >= Math.max(1.6, 10.5 / mpu)) {
          if (out.length < cellLimit) commitVStrip(x0, x0 + dW, wy0, wy1, kind, sideTier, cellLimit, 1);
          if (out.length < cellLimit) commitVStrip(x1 - dE, x1, wy0, wy1, kind, sideTier, cellLimit, -1);
        }
      }
    }
  }
  return out;
}
