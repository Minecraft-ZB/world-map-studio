/**
 * World Map Studio — City Zone Planner, Half-Plane BSP Subdivision & Micro-Contours
 * (`src/generators/city/cityZoneAndBspPlanner.ts`)
 */

import type {
  CityLandmarkRingHint,
  CityMorphology,
  CityUrbanZoneArchetype,
  StreetBlockKind,
  StreetBlockZone,
  StreetDistrictLabel,
  StreetMicroContourLevel,
  StreetSegment,
  StreetWallRing,
} from '../../schema/engine-contract';
import type { Vec2 } from '../../schema/types';
import {
  clamp,
  computeBBox,
  dist,
  ensurePositiveWinding,
  polygonCentroid,
} from '../../engine/geometry';
import { createSimplex2D } from '../../engine/noise';
import type { Prng } from '../../engine/prng';
import { inferUrbanZoneArchetype } from '../cityBlueprintParser';
import {
  FastXoshiroPrng,
  FlatSpatialGrid,
  bboxOutsidePolyBands,
  buildPolyCache,
  clipPolyByHalfPlane,
  closeRing,
  insetConvexPolyFast,
  insetPolygonByHalfPlanes,
  mToUClamped,
  minDistToOpenRing,
  minDistToPolylineXY,
  pointInAnyWater,
  pointInAnyWaterMargin,
  pointInOpenPolyXY,
  pointInPolyCache,
  pointNearWallBuffer,
  polyCacheSegCloserThan,
  polyCacheWithinDist,
  polySegDistWithin,
  polylineLength,
  polylineWithinDist,
  r2,
  roundPt,
  signedArea,
  stripClosingDuplicate,
  type PolyCache,
  type WallSegCache,
} from '../buildingSynthesizer';
import {
  getDefaultDistrictsForCity,
  type ResolvedCityConfig,
} from './cityConfigAndPalettes';
import {
  SegClearanceIndex,
  applyRadialWardLines,
  applyWardSplitLine,
  createSnapChordState,
  decimatePolyline,
  estimateRibbonHalfWidths,
  extendPolyline,
  fastPolyCentroid,
  lineChordInPoly,
  longestEdgeDir,
  polyFrameExtentsCS,
  pushObstaclePolyline,
  registerEmittedChordPolyline,
  segIntersectParams,
  snapBspChordEndpoint,
  type ObstacleSeg,
} from './cityGeometry';
import type { WaterBuildResult } from './cityHydrologyAndWalls';
import { computeMinAreaObb, subdivBlockToParcels } from './cityParcelSubdivider';
import {
  buildHydrologyAwareMicroContours,
  sampleCityElevation,
  type CityElevationField,
} from './cityTerrainContours';

export interface BspChord {
  a: Vec2;
  b: Vec2;
  width: number;
  kind: 'street' | 'alley' | 'passage';
  phantom: boolean;
}

export interface BspCityEval {
  zonePlan: CityZonePlan | null;
  zoneState: ZoneResolveState | null;
  isImperial: boolean;
  isMega: boolean;
  isInlandThreeRingMega: boolean;
  isMultiTierGround: boolean;
  farmland: boolean;
  farmlandTarget: number;
  mpu: number;
  invMpu: number;
  coreX: number;
  coreY: number;
  invMaxRadius: number;
  // Precomputed street/alley/passage widths (eliminates r2(mToUClamped(...)) per split!)
  wNobleSt: number;
  wNobleAl: number;
  wSlumSt: number;
  wSlumAl: number;
  wSlumPs: number;
  wCommSt: number;
  wWorkSt: number;
  wResSt: number;
  wCommAl: number;
  wRoyalAl: number;
  wResAl: number;
  wCommPs: number;
  wRoyalPs: number;
  wResPs: number;
  // Mutable scalar outputs (zero per-node object allocations!)
  lastX: number;
  lastY: number;
  lastZone: CityUrbanZoneArchetype;
  dimShort: number;
  dimLong: number;
  stWidth: number;
  stKind: 'street' | 'alley' | 'passage';
  stGapMargin: number;
  skewVal: number;
}

export function createBspCityEval(
  zonePlan: CityZonePlan | null,
  isImperial: boolean,
  isMega: boolean,
  isInlandThreeRingMega: boolean,
  isMultiTierGround: boolean,
  farmland: boolean,
  mpu: number,
  coreX: number,
  coreY: number,
  invMaxRadius: number,
  farmlandTarget = 0,
): BspCityEval {
  return {
    zonePlan,
    zoneState: zonePlan?.state ?? null,
    isImperial,
    isMega,
    isInlandThreeRingMega,
    isMultiTierGround,
    farmland,
    farmlandTarget,
    mpu,
    invMpu: 1 / mpu,
    coreX,
    coreY,
    invMaxRadius,
    wNobleSt: r2(mToUClamped(13.0, mpu, 2.3, 4.4)),
    wNobleAl: r2(mToUClamped(6.8, mpu, 1.25, 2.35)),
    wSlumSt: r2(mToUClamped(10.0, mpu, 1.85, 3.4)),
    wSlumAl: r2(mToUClamped(5.5, mpu, 1.05, 1.9)),
    wSlumPs: r2(mToUClamped(3.1, mpu, 0.58, 1.12)),
    wCommSt: r2(mToUClamped(13.0, mpu, 2.1, 4.4)),
    wWorkSt: r2(mToUClamped(12.2, mpu, 2.1, 4.4)),
    wResSt: r2(mToUClamped(11.4, mpu, 2.1, 4.4)),
    wCommAl: r2(mToUClamped(6.6, mpu, 1.12, 2.3)),
    wRoyalAl: r2(mToUClamped(6.8, mpu, 1.12, 2.3)),
    wResAl: r2(mToUClamped(6.0, mpu, 1.12, 2.3)),
    wCommPs: r2(mToUClamped(3.8, mpu, 0.64, 1.32)),
    wRoyalPs: r2(mToUClamped(3.9, mpu, 0.64, 1.32)),
    wResPs: r2(mToUClamped(3.4, mpu, 0.64, 1.32)),
    lastX: NaN,
    lastY: NaN,
    lastZone: 'residential_middle',
    dimShort: 0.5,
    dimLong: 0.5,
    stWidth: 0.5,
    stKind: 'street',
    stGapMargin: 0.9,
    skewVal: 0.12,
  };
}

export function bspEvalZoneAt(ev: BspCityEval, x: number, y: number): CityUrbanZoneArchetype {
  const zs = ev.zoneState;
  if (!zs) {
    if (!ev.zonePlan) {
      ev.lastZone = 'residential_middle';
      return 'residential_middle';
    }
    if (x === ev.lastX && y === ev.lastY) return ev.lastZone;
    ev.lastX = x;
    ev.lastY = y;
    const z = ev.zonePlan.resolveZoneAt(x, y).archetype;
    ev.lastZone = z;
    return z;
  }
  if (x === ev.lastX && y === ev.lastY) return ev.lastZone;
  ev.lastX = x;
  ev.lastY = y;
  const z = resolveZoneAtState(zs, x, y).archetype;
  ev.lastZone = z;
  return z;
}

export function bspEvalDimsAt(ev: BspCityEval, x: number, y: number): void {
  const dxC = x - ev.coreX;
  const dyC = y - ev.coreY;
  const dnRaw = Math.sqrt(dxC * dxC + dyC * dyC) * ev.invMaxRadius;
  const dn = dnRaw < 0 ? 0 : dnRaw > 1 ? 1 : dnRaw;
  const zone = bspEvalZoneAt(ev, x, y);
  let shortM: number;
  let longM: number;
  if (ev.isImperial) {
    const adx = dxC < 0 ? -dxC : dxC;
    const ady = dyC < 0 ? -dyC : dyC;
    const dfRaw = ((adx < ady ? adx : ady) - 125) / 145;
    const diagFactor = dfRaw < 0 ? 0 : dfRaw > 1 ? 1 : dfRaw;
    if (zone === 'slum_tenement') {
      shortM = (58 + 4 * dn) * (1 + 0.34 * diagFactor);
      longM = (104 + 8 * dn) * (1 + 0.56 * diagFactor);
    } else {
      if (zone === 'noble_wealthy') {
        shortM = 116 + 8 * dn;
        longM = 162 + 8 * dn;
      } else if (zone === 'royal_civic') {
        shortM = 106 + 6 * dn;
        longM = 152 + 8 * dn;
      } else if (zone === 'commercial_bustling') {
        shortM = 74 + 6 * dn;
        longM = 136 + 8 * dn;
      } else if (zone === 'workshop_harbor') {
        shortM = 76 + 6 * dn;
        longM = 138 + 8 * dn;
      } else {
        shortM = 72 + 6 * dn;
        longM = 134 + 8 * dn;
      }
      shortM *= (1 + 0.62 * diagFactor) * 1.02;
      longM *= 1 + 0.56 * diagFactor;
    }
  } else if (ev.isMega) {
    const cornerEaseMega = dnRaw > 0.68 ? 1 + 0.24 * (dnRaw - 0.68) : 1;
    if (zone === 'slum_tenement') {
      shortM = (68 + 4 * dn) * (dnRaw > 0.72 ? 1 + 0.14 * (dnRaw - 0.72) : 1);
      longM = (142 + 10 * dn) * cornerEaseMega;
    } else {
      if (zone === 'noble_wealthy') {
        shortM = 124 + 10 * dn;
        longM = 164 + 10 * dn;
      } else if (zone === 'commercial_bustling') {
        shortM = 80 + 6 * dn;
        longM = 130 + 8 * dn;
      } else if (zone === 'royal_civic') {
        shortM = 104 + 8 * dn;
        longM = 152 + 10 * dn;
      } else if (zone === 'workshop_harbor') {
        shortM = 82 + 6 * dn;
        longM = 132 + 8 * dn;
      } else {
        shortM = 78 + 6 * dn;
        longM = 126 + 8 * dn;
      }
      shortM *= cornerEaseMega;
      longM *= cornerEaseMega;
      if (ev.isInlandThreeRingMega) {
        shortM *= 1.058;
      } else {
        shortM *= 1.09;
      }
    }
  } else if (ev.mpu >= 2.5) {
    if (zone === 'slum_tenement') {
      shortM = 42 + 4 * dn;
      longM = 66 + 6 * dn;
    } else if (zone === 'noble_wealthy') {
      shortM = 88 + 8 * dn;
      longM = 120 + 10 * dn;
    } else if (zone === 'commercial_bustling') {
      shortM = 66 + 6 * dn;
      longM = 104 + 8 * dn;
    } else if (zone === 'royal_civic') {
      shortM = 70 + 6 * dn;
      longM = 106 + 8 * dn;
    } else if (zone === 'workshop_harbor') {
      shortM = 72 + 6 * dn;
      longM = 110 + 8 * dn;
    } else {
      shortM = 62 + 6 * dn;
      longM = 98 + 8 * dn;
    }
  } else {
    shortM = 60 + 8 * dn;
    longM = 100 + 10 * dn;
    if (zone === 'noble_wealthy') {
      shortM *= 1.18;
      longM *= 1.15;
    } else if (zone === 'slum_tenement') {
      shortM *= 0.80;
      longM *= 0.80;
    }
  }
  if (!ev.farmland) {
    shortM *= 1.15;
    longM *= 1.15;
  } else if (ev.isMultiTierGround) {
    shortM *= 1.18;
    longM *= 1.18;
  }
  ev.dimShort = shortM * ev.invMpu;
  ev.dimLong = longM * ev.invMpu;
}

export function bspEvalStreetAndSkew(ev: BspCityEval, depth: number, x: number, y: number, longExtU: number): void {
  const zone = bspEvalZoneAt(ev, x, y);
  ev.skewVal =
    zone === 'slum_tenement'
      ? 0.24
      : zone === 'noble_wealthy'
        ? 0.06
        : zone === 'royal_civic'
          ? 0.07
          : zone === 'commercial_bustling'
            ? 0.09
            : zone === 'workshop_harbor'
              ? 0.08
              : 0.12;
  const longM = longExtU * ev.mpu;
  if (zone === 'noble_wealthy') {
    if (depth <= 1 || longM >= 152) {
      ev.stWidth = ev.wNobleSt;
      ev.stKind = 'street';
      ev.stGapMargin = 0.9;
    } else {
      ev.stWidth = ev.wNobleAl;
      ev.stKind = 'alley';
      ev.stGapMargin = 0.9;
    }
    return;
  }
  if (zone === 'slum_tenement') {
    if (depth === 0 && longM >= 195) {
      ev.stWidth = ev.wSlumSt;
      ev.stKind = 'street';
      ev.stGapMargin = 0.9;
    } else if (depth <= 1 && longM >= 132) {
      ev.stWidth = ev.wSlumAl;
      ev.stKind = 'alley';
      ev.stGapMargin = 0.9;
    } else {
      ev.stWidth = ev.wSlumPs;
      ev.stKind = 'passage';
      ev.stGapMargin = 0.35;
    }
    return;
  }
  if ((depth === 0 && longM >= 135) || (depth <= 1 && longM >= 188)) {
    ev.stWidth =
      zone === 'commercial_bustling' || zone === 'royal_civic'
        ? ev.wCommSt
        : zone === 'workshop_harbor'
          ? ev.wWorkSt
          : ev.wResSt;
    ev.stKind = 'street';
    ev.stGapMargin = 0.9;
    return;
  }
  if (depth <= 2 && longM >= 126) {
    ev.stWidth =
      zone === 'commercial_bustling' || zone === 'workshop_harbor'
        ? ev.wCommAl
        : zone === 'royal_civic'
          ? ev.wRoyalAl
          : ev.wResAl;
    ev.stKind = 'alley';
    ev.stGapMargin = 0.9;
    return;
  }
  ev.stWidth =
    zone === 'commercial_bustling' || zone === 'workshop_harbor'
      ? ev.wCommPs
      : zone === 'royal_civic'
        ? ev.wRoyalPs
        : ev.wResPs;
  ev.stKind = 'passage';
  ev.stGapMargin = 0.35;
}

export interface BspParams {
  orthogonal: boolean;
  cityEval: BspCityEval;
  minLeafArea: number;
  minLeafWidth: number;
  gridOrigin: Vec2;
  pitch: number;
  preferTangentialSplit?: boolean;
  maxNodes: number;
}

export interface BspStackNode {
  poly: Vec2[];
  depth: number;
  obsFree: boolean;
}

export interface BspRunState {
  obstacles: readonly ObstacleSeg[];
  oNdot: Float64Array;
  oTdot: Float64Array;
  grid: FlatSpatialGrid<number>;
  visit: Int32Array;
  stamp: number;
  params: BspParams;
  rng: Prng;
  stack: BspStackNode[];
  chords: BspChord[];
  bestIdx: number;
  bestD: number;
}

export function bspFindBestObstacle(
  s: BspRunState,
  poly: readonly Vec2[],
  bbMinX: number,
  bbMinY: number,
  bbMaxX: number,
  bbMaxY: number,
): void {
  const grid = s.grid;
  const gInv = grid.invCell;
  const gCols = grid.cols;
  const gMaxC = gCols - 1;
  const gMaxR = grid.rows - 1;
  const gCells = grid.cells;
  const obstacles = s.obstacles;
  const oNdot = s.oNdot;
  const oTdot = s.oTdot;
  const visit = s.visit;
  let best = -1;
  let bestScore = -1e9;
  let bestD = 0;
  const fx0 = bbMinX * gInv;
  const fx1 = bbMaxX * gInv;
  const fy0 = bbMinY * gInv;
  const fy1 = bbMaxY * gInv;
  const gc0 = fx0 <= 0 ? 0 : fx0 >= gMaxC ? gMaxC : fx0 | 0;
  const gc1 = fx1 <= 0 ? 0 : fx1 >= gMaxC ? gMaxC : fx1 | 0;
  const gr0 = fy0 <= 0 ? 0 : fy0 >= gMaxR ? gMaxR : fy0 | 0;
  const gr1 = fy1 <= 0 ? 0 : fy1 >= gMaxR ? gMaxR : fy1 | 0;
  const multiCell = ((gc0 ^ gc1) | (gr0 ^ gr1)) !== 0;
  let stamp = 0;
  if (multiCell) {
    s.stamp += 1;
    stamp = s.stamp;
  }
  for (let gr = gr0; gr <= gr1; gr += 1) {
    const rowOff = gr * gCols;
    for (let gc = gc0; gc <= gc1; gc += 1) {
      const bucket = gCells[rowOff + gc];
      if (!bucket) continue;
      for (let bi2 = 0; bi2 < bucket.length; bi2 += 1) {
        const idx = bucket[bi2];
        if (multiCell) {
          if (visit[idx] === stamp) continue;
          visit[idx] = stamp;
        }
        const o = obstacles[idx];
        if (bestScore >= 1e6 && 1e6 + o.len <= bestScore) continue;
        if (o.maxX < bbMinX || o.minX > bbMaxX || o.maxY < bbMinY || o.minY > bbMaxY) continue;
        const lim0 = o.c - 0.02;
        const need = o.c - bestScore;
        let effLim = lim0;
        if (bestScore >= 1e6) {
          effLim = 1e-6;
        } else if (need < effLim) {
          effLim = need > 1e-6 ? need : 1e-6;
        }
        const originDot = oNdot[idx];
        const bxLo = o.nx >= 0 ? bbMinX : bbMaxX;
        const bxHi = o.nx >= 0 ? bbMaxX : bbMinX;
        const byLo = o.ny >= 0 ? bbMinY : bbMaxY;
        const byHi = o.ny >= 0 ? bbMaxY : bbMinY;
        if (bxLo * o.nx + byLo * o.ny - originDot >= effLim || bxHi * o.nx + byHi * o.ny - originDot <= -effLim) {
          continue;
        }
        const tDot = oTdot[idx];
        const txLo = o.tx >= 0 ? bbMinX : bbMaxX;
        const txHi = o.tx >= 0 ? bbMaxX : bbMinX;
        const tyLo = o.ty >= 0 ? bbMinY : bbMaxY;
        const tyHi = o.ty >= 0 ? bbMaxY : bbMinY;
        if (txLo * o.tx + tyLo * o.ty - tDot >= o.len + effLim || txHi * o.tx + tyHi * o.ty - tDot <= -effLim) {
          continue;
        }
        const d = polySegDistWithin(poly, o.ax, o.ay, o.bx, o.by, effLim, bbMinX, bbMinY, bbMaxX, bbMaxY);
        if (d >= lim0 || (bestScore >= 1e6 && d > 1e-9)) continue;
        const score = d <= 1e-9 ? 1e6 + o.len : o.c - d;
        if (score > bestScore) {
          bestScore = score;
          best = idx;
          bestD = d;
        }
      }
    }
  }
  s.bestIdx = best;
  s.bestD = bestD;
}

let bspProjBuf = new Float64Array(64);

export function bspNormalSplit(
  s: BspRunState,
  poly: Vec2[],
  depth: number,
  splitShortAxis: boolean,
  cenX: number,
  cenY: number,
  csInit: number,
  snInit: number,
  uExtInit: number,
  vExtInit: number,
  dimShort: number,
  dimLong: number,
  hasDims: boolean,
  childObsFree = false,
): boolean {
  const params = s.params;
  const rng = s.rng;
  const cityEval = params.cityEval;
  let cs = csInit;
  let sn = snInit;
  let uExt = uExtInit;
  let vExt = vExtInit;
  let splitV = splitShortAxis ? vExt <= uExt : vExt > uExt;
  if (!splitShortAxis && params.preferTangentialSplit && hasDims) {
    const rdx = cenX - params.gridOrigin[0];
    const rdy = cenY - params.gridOrigin[1];
    const rLen = Math.sqrt(rdx * rdx + rdy * rdy);
    if (rLen > 18) {
      const rux = rdx / rLen;
      const ruy = rdy / rLen;
      let radAlignU = Math.abs(cs * rux + sn * ruy);
      let radAlignV = Math.abs(-sn * rux + cs * ruy);
      const maxExt = uExt > vExt ? uExt : vExt;
      if (!params.orthogonal && Math.abs(radAlignU - radAlignV) < 0.30 && maxExt > dimShort * 1.15) {
        cs = rux;
        sn = ruy;
        let uMin = Infinity;
        let uMax = -Infinity;
        let vMin = Infinity;
        let vMax = -Infinity;
        for (let i = 0; i < poly.length; i += 1) {
          const px = poly[i][0];
          const py = poly[i][1];
          const u = px * cs + py * sn;
          const v = -px * sn + py * cs;
          if (u < uMin) uMin = u;
          if (u > uMax) uMax = u;
          if (v < vMin) vMin = v;
          if (v > vMax) vMax = v;
        }
        uExt = uMax - uMin;
        vExt = vMax - vMin;
        radAlignU = 1;
        radAlignV = 0;
      }
      const tangIsV = radAlignV < radAlignU;
      const tangExt = tangIsV ? vExt : uExt;
      const radExt = tangIsV ? uExt : vExt;
      if (radExt > dimLong * 1.08 && tangExt < radExt * 0.85) {
        splitV = !tangIsV;
      } else if (tangExt >= dimShort * 0.94) {
        splitV = tangIsV;
      }
    }
  }
  let n0x = cs;
  let n0y = sn;
  if (splitV) {
    n0x = -sn;
    n0y = cs;
  }
  const longExt = uExt > vExt ? uExt : vExt;
  let localSkew: number;
  let hasStreet: boolean;
  let stWidth = 0;
  let stKind: 'street' | 'alley' | 'passage' = 'street';
  let stGapMargin = 0;
  if (cityEval.farmlandTarget > 0) {
    localSkew = 0.28;
    hasStreet = false;
  } else {
    bspEvalStreetAndSkew(cityEval, depth, cenX, cenY, longExt);
    localSkew = cityEval.skewVal;
    hasStreet = true;
    stWidth = cityEval.stWidth;
    stKind = cityEval.stKind;
    stGapMargin = cityEval.stGapMargin;
  }
  const sk = params.orthogonal ? 0 : rng.range(-localSkew, localSkew);
  const cSk = sk === 0 ? 1 : Math.cos(sk);
  const sSk = sk === 0 ? 0 : Math.sin(sk);
  const nx = n0x * cSk - n0y * sSk;
  const ny = n0x * sSk + n0y * cSk;
  const pn = poly.length;
  if (pn > bspProjBuf.length) bspProjBuf = new Float64Array(pn * 2);
  let sMin = Infinity;
  let sMax = -Infinity;
  for (let i = 0; i < pn; i += 1) {
    const p = poly[i];
    const proj = p[0] * nx + p[1] * ny;
    bspProjBuf[i] = proj;
    if (proj < sMin) sMin = proj;
    if (proj > sMax) sMax = proj;
  }
  const range = sMax - sMin;
  if (range < 4) return false;
  let s0: number;
  if (params.orthogonal && params.pitch > 0) {
    const o = params.gridOrigin[0] * nx + params.gridOrigin[1] * ny;
    const mid = (sMin + sMax) * 0.5;
    const step = range >= params.pitch * 1.55 ? params.pitch : 0;
    if (step > 0) {
      s0 = o + Math.round((mid - o) / step) * step;
      if (s0 < sMin + range * 0.3 || s0 > sMax - range * 0.3) s0 = mid;
    } else {
      s0 = mid;
    }
  } else {
    s0 = sMin + range * rng.range(0.38, 0.62);
  }
  const gh = hasStreet ? stWidth * 0.5 + stGapMargin : 0;
  const sHi = s0 + gh;
  const sLo = s0 - gh;
  const left: Vec2[] = [];
  const right: Vec2[] = [];
  const tx = -ny;
  const ty = nx;
  let cMin = Infinity;
  let cMax = -Infinity;
  let ax0 = 0;
  let ay0 = 0;
  let bx0 = 0;
  let by0 = 0;
  let cur = poly[pn - 1];
  const pCur = bspProjBuf[pn - 1];
  let dCurL = pCur - sHi;
  let curInL = dCurL >= 0;
  let dCurR = sLo - pCur;
  let curInR = dCurR >= 0;
  let dpPrev = pCur - s0;
  for (let i = 0; i < pn; i += 1) {
    const nxt = poly[i];
    const pNxt = bspProjBuf[i];
    const dNxtL = pNxt - sHi;
    const nxtInL = dNxtL >= 0;
    if (curInL) {
      if (nxtInL) {
        left.push(nxt);
      } else {
        const denom = dCurL - dNxtL;
        if (denom > 1e-10 || denom < -1e-10) {
          const t = dCurL / denom;
          left.push([cur[0] + (nxt[0] - cur[0]) * t, cur[1] + (nxt[1] - cur[1]) * t]);
        }
      }
    } else if (nxtInL) {
      const denom = dCurL - dNxtL;
      if (denom > 1e-10 || denom < -1e-10) {
        const t = dCurL / denom;
        left.push([cur[0] + (nxt[0] - cur[0]) * t, cur[1] + (nxt[1] - cur[1]) * t]);
      }
      left.push(nxt);
    }
    const dNxtR = sLo - pNxt;
    const nxtInR = dNxtR >= 0;
    if (curInR) {
      if (nxtInR) {
        right.push(nxt);
      } else {
        const denom = dCurR - dNxtR;
        if (denom > 1e-10 || denom < -1e-10) {
          const t = dCurR / denom;
          right.push([cur[0] + (nxt[0] - cur[0]) * t, cur[1] + (nxt[1] - cur[1]) * t]);
        }
      }
    } else if (nxtInR) {
      const denom = dCurR - dNxtR;
      if (denom > 1e-10 || denom < -1e-10) {
        const t = dCurR / denom;
        right.push([cur[0] + (nxt[0] - cur[0]) * t, cur[1] + (nxt[1] - cur[1]) * t]);
      }
      right.push(nxt);
    }
    if (hasStreet) {
      const dq = pNxt - s0;
      const diff = dpPrev - dq;
      if ((dpPrev > 0) !== (dq > 0) && (diff > 1e-12 || diff < -1e-12)) {
        const t = dpPrev / diff;
        const ix = cur[0] + (nxt[0] - cur[0]) * t;
        const iy = cur[1] + (nxt[1] - cur[1]) * t;
        const sc = ix * tx + iy * ty;
        if (sc < cMin) {
          cMin = sc;
          ax0 = ix;
          ay0 = iy;
        }
        if (sc > cMax) {
          cMax = sc;
          bx0 = ix;
          by0 = iy;
        }
      }
      dpPrev = dq;
    }
    cur = nxt;
    dCurL = dNxtL;
    curInL = nxtInL;
    dCurR = dNxtR;
    curInR = nxtInR;
  }
  const minA = params.minLeafArea;
  let area2L = 0;
  const lnL = left.length;
  if (lnL >= 3) {
    let lx0 = left[lnL - 1][0];
    let ly0 = left[lnL - 1][1];
    for (let i = 0; i < lnL; i += 1) {
      const lp = left[i];
      area2L += lx0 * lp[1] - lp[0] * ly0;
      lx0 = lp[0];
      ly0 = lp[1];
    }
  }
  const okL = lnL >= 3 && (area2L < 0 ? -area2L : area2L) >= minA * 2;
  let area2R = 0;
  const lnR = right.length;
  if (lnR >= 3) {
    let rx0 = right[lnR - 1][0];
    let ry0 = right[lnR - 1][1];
    for (let i = 0; i < lnR; i += 1) {
      const rp = right[i];
      area2R += rx0 * rp[1] - rp[0] * ry0;
      rx0 = rp[0];
      ry0 = rp[1];
    }
  }
  const okR = lnR >= 3 && (area2R < 0 ? -area2R : area2R) >= minA * 2;
  if (!okL && !okR) return false;
  if (okL) s.stack.push({ poly: left, depth: depth + 1, obsFree: childObsFree });
  if (okR) s.stack.push({ poly: right, depth: depth + 1, obsFree: childObsFree });
  if (hasStreet && okL && okR && cMax - cMin >= 1.5) {
    s.chords.push({
      a: [ax0, ay0],
      b: [bx0, by0],
      width: stWidth,
      kind: stKind,
      phantom: false,
    });
  }
  return true;
}

export function bspSplitByObstacle(
  state: BspRunState,
  poly: Vec2[],
  depth: number,
  best: number,
  bestD: number,
  diam: number,
  minA: number,
): void {
  const o = state.obstacles[best];
  const stack = state.stack;
  const c = o.c + 0.04;
  if (o.side === 1 || o.side === -1) {
    const sgn = o.side;
    const piece = clipPolyByHalfPlane(poly, o.ax + o.nx * c * sgn, o.ay + o.ny * c * sgn, o.nx * sgn, o.ny * sgn);
    if (piece.length >= 3 && Math.abs(signedArea(piece)) >= minA) {
      stack.push({ poly: piece, depth, obsFree: false });
    }
    return;
  }
  let minS = Infinity;
  let maxS = -Infinity;
  for (let i = 0; i < poly.length; i += 1) {
    const proj = (poly[i][0] - o.ax) * o.nx + (poly[i][1] - o.ay) * o.ny;
    if (proj < minS) minS = proj;
    if (proj > maxS) maxS = proj;
  }
  const straddle = minS < -0.02 && maxS > 0.02;
  if (straddle && bestD <= 1e-9) {
    const cenS = fastPolyCentroid(poly);
    const cityEval = state.params.cityEval;
    let Ts: number;
    let dimS = 0;
    let dimL = 0;
    let hasDims = false;
    if (cityEval.farmlandTarget > 0) {
      Ts = cityEval.farmlandTarget;
    } else {
      bspEvalDimsAt(cityEval, cenS[0], cenS[1]);
      dimS = cityEval.dimShort;
      dimL = cityEval.dimLong;
      hasDims = true;
      Ts = (dimS + dimL) * 0.5;
    }
    if (diam > Math.max(o.len * 2.6, Ts * 3.2)) {
      let cs = 1;
      let sn = 0;
      if (!state.params.orthogonal) {
        const dir = longestEdgeDir(poly);
        cs = dir[0];
        sn = dir[1];
      }
      const ext = polyFrameExtentsCS(poly, cs, sn);
      if (bspNormalSplit(state, poly, depth, false, cenS[0], cenS[1], cs, sn, ext.uExt, ext.vExt, dimS, dimL, hasDims, false)) {
        return;
      }
    }
    const A = clipPolyByHalfPlane(poly, o.ax + o.nx * c, o.ay + o.ny * c, o.nx, o.ny);
    const B = clipPolyByHalfPlane(poly, o.ax - o.nx * c, o.ay - o.ny * c, -o.nx, -o.ny);
    const okA = A.length >= 3 && Math.abs(signedArea(A)) >= minA;
    const okB = B.length >= 3 && Math.abs(signedArea(B)) >= minA;
    if (okA) stack.push({ poly: A, depth, obsFree: false });
    if (okB) stack.push({ poly: B, depth, obsFree: false });
    if (okA && okB && o.roadWidth > 0) {
      const ch = lineChordInPoly(poly, o.ax, o.ay, o.tx, o.ty);
      if (ch) {
        state.chords.push({
          a: ch[0],
          b: ch[1],
          width: Math.min(o.roadWidth, 4.6),
          kind: 'street',
          phantom: true,
        });
      }
    }
    return;
  }
  let bestPiece: Vec2[] | null = null;
  let bestArea = 0;
  for (let ci = 0; ci < 4; ci += 1) {
    const cand =
      ci === 0
        ? clipPolyByHalfPlane(poly, o.ax + o.nx * c, o.ay + o.ny * c, o.nx, o.ny)
        : ci === 1
          ? clipPolyByHalfPlane(poly, o.ax - o.nx * c, o.ay - o.ny * c, -o.nx, -o.ny)
          : ci === 2
            ? clipPolyByHalfPlane(poly, o.bx + o.tx * c, o.by + o.ty * c, o.tx, o.ty)
            : clipPolyByHalfPlane(poly, o.ax - o.tx * c, o.ay - o.ty * c, -o.tx, -o.ty);
    if (cand.length < 3) continue;
    const a = Math.abs(signedArea(cand));
    if (a > bestArea) {
      bestArea = a;
      bestPiece = cand;
    }
  }
  if (bestPiece && bestArea >= minA) stack.push({ poly: bestPiece, depth, obsFree: false });
}

export function bspProcessFreeNode(
  state: BspRunState,
  poly: Vec2[],
  depth: number,
  orthogonal: boolean,
  minLeafWidth: number,
  leaves: Vec2[][],
  leafZones: CityUrbanZoneArchetype[] | null,
): void {
  // Fused single-pass centroid + area + longestEdgeDir (zero array/object allocations!)
  const pn = poly.length;
  let area2 = 0;
  let cxAcc = 0;
  let cyAcc = 0;
  let bestSq = 0;
  let bdx = 1;
  let bdy = 0;
  let ax = poly[pn - 1][0];
  let ay = poly[pn - 1][1];
  for (let i = 0; i < pn; i += 1) {
    const b = poly[i];
    const bx = b[0];
    const by = b[1];
    const cr = ax * by - bx * ay;
    area2 += cr;
    cxAcc += (ax + bx) * cr;
    cyAcc += (ay + by) * cr;
    if (!orthogonal) {
      const dx = bx - ax;
      const dy = by - ay;
      const l2 = dx * dx + dy * dy;
      if (l2 > bestSq) {
        bestSq = l2;
        bdx = dx;
        bdy = dy;
      }
    }
    ax = bx;
    ay = by;
  }
  let cenX: number;
  let cenY: number;
  if (area2 > -1e-8 && area2 < 1e-8) {
    const fc = polygonCentroid(poly);
    cenX = fc[0];
    cenY = fc[1];
  } else {
    const inv3 = 1 / (3 * area2);
    cenX = cxAcc * inv3;
    cenY = cyAcc * inv3;
  }
  let cs0 = 1;
  let sn0 = 0;
  if (!orthogonal && bestSq > 0) {
    const invL = 1 / Math.sqrt(bestSq);
    cs0 = bdx * invL;
    sn0 = bdy * invL;
  }
  let uMin = Infinity;
  let uMax = -Infinity;
  let vMin = Infinity;
  let vMax = -Infinity;
  for (let i = 0; i < pn; i += 1) {
    const px = poly[i][0];
    const py = poly[i][1];
    const u = px * cs0 + py * sn0;
    const v = -px * sn0 + py * cs0;
    if (u < uMin) uMin = u;
    if (u > uMax) uMax = u;
    if (v < vMin) vMin = v;
    if (v > vMax) vMax = v;
  }
  const uExt = uMax - uMin;
  const vExt = vMax - vMin;
  const shortExt = uExt < vExt ? uExt : vExt;
  const longExt = uExt > vExt ? uExt : vExt;
  const cityEval = state.params.cityEval;
  let isLeaf: boolean;
  let dimShort = 0;
  let dimLong = 0;
  let hasDims = false;
  if (cityEval.farmlandTarget > 0) {
    const T = cityEval.farmlandTarget;
    const area = area2 < 0 ? -area2 * 0.5 : area2 * 0.5;
    isLeaf = longExt <= T * 1.32 && area <= T * T * 1.2;
  } else {
    bspEvalDimsAt(cityEval, cenX, cenY);
    dimShort = cityEval.dimShort;
    dimLong = cityEval.dimLong;
    hasDims = true;
    isLeaf = longExt <= dimLong && shortExt <= dimShort;
  }
  if (isLeaf || !bspNormalSplit(state, poly, depth, false, cenX, cenY, cs0, sn0, uExt, vExt, dimShort, dimLong, hasDims, true)) {
    if (shortExt >= minLeafWidth) {
      leaves.push(poly);
      if (leafZones) leafZones.push(cityEval.lastZone);
    }
  }
}

export function runObstacleBsp(
  roots: readonly Vec2[][],
  obstacles: readonly ObstacleSeg[],
  width: number,
  height: number,
  params: BspParams,
  rng: Prng,
): { leaves: Vec2[][]; chords: BspChord[]; leafZones: CityUrbanZoneArchetype[] | null } {
  const grid = new FlatSpatialGrid<number>(width + 64, height + 64, 24);
  const obsN = obstacles.length;
  const oNdot = new Float64Array(obsN);
  const oTdot = new Float64Array(obsN);
  for (let i = 0; i < obsN; i += 1) {
    const o = obstacles[i];
    oNdot[i] = o.ax * o.nx + o.ay * o.ny;
    oTdot[i] = o.ax * o.tx + o.ay * o.ty;
    grid.insert(o.minX, o.minY, o.maxX, o.maxY, i);
  }
  const leaves: Vec2[][] = [];
  const leafZones: CityUrbanZoneArchetype[] | null = params.cityEval.farmlandTarget > 0 ? null : [];
  const chords: BspChord[] = [];
  const minA = params.minLeafArea;
  const stack: BspStackNode[] = [];
  for (let ri = 0; ri < roots.length; ri += 1) {
    const rp = roots[ri];
    if (rp.length >= 3 && Math.abs(signedArea(rp)) >= minA) {
      stack.push({ poly: rp.slice(), depth: 0, obsFree: false });
    }
  }
  const state: BspRunState = {
    obstacles,
    oNdot,
    oTdot,
    grid,
    visit: new Int32Array(Math.max(1, obsN)),
    stamp: 0,
    params,
    rng,
    stack,
    chords,
    bestIdx: -1,
    bestD: -0.5,
  };
  let nodes = 0;
  const maxNodes = params.maxNodes;
  const orthogonal = params.orthogonal;
  const minLeafWidth = params.minLeafWidth;

  while (stack.length > 0 && nodes < maxNodes) {
    nodes += 1;
    const node = stack.pop()!;
    const poly = node.poly;
    if (!node.obsFree) {
      let bbMinX = poly[0][0];
      let bbMaxX = bbMinX;
      let bbMinY = poly[0][1];
      let bbMaxY = bbMinY;
      for (let pi = 1; pi < poly.length; pi += 1) {
        const vx = poly[pi][0];
        const vy = poly[pi][1];
        if (vx < bbMinX) bbMinX = vx;
        else if (vx > bbMaxX) bbMaxX = vx;
        if (vy < bbMinY) bbMinY = vy;
        else if (vy > bbMaxY) bbMaxY = vy;
      }
      bspFindBestObstacle(state, poly, bbMinX, bbMinY, bbMaxX, bbMaxY);
      if (state.bestIdx >= 0) {
        const dxB = bbMaxX - bbMinX;
        const dyB = bbMaxY - bbMinY;
        bspSplitByObstacle(state, poly, node.depth, state.bestIdx, state.bestD, dxB > dyB ? dxB : dyB, minA);
        continue;
      }
    }
    bspProcessFreeNode(state, poly, node.depth, orthogonal, minLeafWidth, leaves, leafZones);
  }
  return { leaves, chords, leafZones };
}

/* -------------------------------------------------------------------------- */
/* 2. City Config Resolution                                                  */
/* -------------------------------------------------------------------------- */

export interface CityZoneSeed {
  id: string;
  name?: string;
  archetype: CityUrbanZoneArchetype;
  center: Vec2;
  weight: number;
  bankSign?: number;
}

export interface CityZonePlan {
  seeds: CityZoneSeed[];
  state?: ZoneResolveState;
  resolveZoneAt(x: number, y: number): {
    archetype: CityUrbanZoneArchetype;
    seedId: string;
    districtName?: string;
  };
}

export interface ZoneResolveState {
  palaceWall: PolyCache | null;
  innerWall: PolyCache | null;
  isHarbor: boolean;
  harborCoast: readonly Vec2[] | undefined;
  harborMinY: number;
  harborMaxY: number;
  cx0: number;
  cy0: number;
  rx: number;
  noise: ReturnType<typeof createSimplex2D>;
  riverHoriz: boolean;
  riverXs: Float64Array | null;
  riverYs: Float64Array | null;
  riverLen: number;
  checkCoreMask: boolean;
  checkPalMask: boolean;
  palCx: number;
  palCy: number;
  palMaxDistSq: number;
  hubX0: number;
  hubY0: number;
  hubCoreRadSq: number;
  nSeeds: number;
  seedCx: Float64Array;
  seedCy: Float64Array;
  seedInvWSq: Float64Array;
  seedBank: Int8Array;
  seedIsRoyal: Uint8Array;
  seedIsOuterOnly: Uint8Array;
  seedResults: Array<{ archetype: CityUrbanZoneArchetype; seedId: string; districtName?: string }>;
  royalResult: { archetype: CityUrbanZoneArchetype; seedId: string; districtName?: string };
  cmResult: { archetype: CityUrbanZoneArchetype; seedId: string; districtName?: string } | null;
  wsResult: { archetype: CityUrbanZoneArchetype; seedId: string; districtName?: string } | null;
}

export function zoneRiverBankSign(z: ZoneResolveState, x: number, y: number): number {
  const rxs = z.riverXs;
  const rys = z.riverYs;
  const n = z.riverLen;
  if (!z.riverHoriz || !rxs || !rys || n === 0) return 0;
  let ry: number;
  if (x <= rxs[0]) {
    ry = rys[0];
  } else if (x >= rxs[n - 1]) {
    ry = rys[n - 1];
  } else {
    let lo = 0;
    let hi = n - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (rxs[mid] <= x) lo = mid;
      else hi = mid;
    }
    ry = x - rxs[lo] <= rxs[hi] - x ? rys[lo] : rys[hi];
  }
  return y >= ry ? 1 : -1;
}

export function resolveZoneAtState(
  z: ZoneResolveState,
  x: number,
  y: number,
): { archetype: CityUrbanZoneArchetype; seedId: string; districtName?: string } {
  if (z.palaceWall && pointInPolyCache(x, y, z.palaceWall)) {
    return z.royalResult;
  }

  if (z.isHarbor && z.harborCoast && z.harborCoast.length >= 2 && y >= z.harborMinY - 46 && y <= z.harborMaxY + 46) {
    const dCoast = minDistToPolylineXY(x, y, z.harborCoast);
    if (dCoast < 46) {
      if (z.cmResult && Math.abs(x - z.cx0) < z.rx * 0.36) return z.cmResult;
      if (z.wsResult) return z.wsResult;
    }
  }

  const sx = x * 0.0045;
  const sy = y * 0.0045;
  const wx = x + z.noise.noise2D(sx, sy) * 20;
  const wy = y + z.noise.noise2D(sx + 31.7, sy - 17.3) * 20;
  const ptBank = z.riverHoriz ? zoneRiverBankSign(z, x, y) : 0;
  const checkCoreMask = z.checkCoreMask;
  let inCoreState = checkCoreMask ? -1 : 0; // -1 = lazy-unevaluated, 0 = false, 1 = true
  const outsidePalMax =
    z.checkPalMask && (x - z.palCx) * (x - z.palCx) + (y - z.palCy) * (y - z.palCy) > z.palMaxDistSq;

  const nSeeds = z.nSeeds;
  const seedCx = z.seedCx;
  const seedCy = z.seedCy;
  const seedInvWSq = z.seedInvWSq;
  const seedBank = z.seedBank;
  const seedIsRoyal = z.seedIsRoyal;
  const seedIsOuterOnly = z.seedIsOuterOnly;
  const riverHoriz = z.riverHoriz;
  let bestIdx = 0;
  let bestScore = Infinity;
  let bestScoreSq = Infinity;
  let bestScoreDirty = false;
  for (let i = 0; i < nSeeds; i += 1) {
    if (outsidePalMax && seedIsRoyal[i] === 1) continue;
    const isOuterOnly = seedIsOuterOnly[i] === 1;
    if (isOuterOnly && inCoreState === 1) continue;
    const crossBank = riverHoriz && ptBank !== 0 && seedBank[i] !== 0 && seedBank[i] !== ptBank;
    if (crossBank) {
      if (bestScoreSq <= 21025) continue;
      if (bestScoreDirty) {
        bestScore = Math.sqrt(bestScoreSq);
        bestScoreDirty = false;
      }
    }
    const ddx = wx - seedCx[i];
    const ddy = wy - seedCy[i];
    const dSq = (ddx * ddx + ddy * ddy) * seedInvWSq[i];
    if (!crossBank) {
      if (dSq >= bestScoreSq) continue;
      if (isOuterOnly && inCoreState === -1) {
        const isIn =
          z.innerWall !== null
            ? pointInPolyCache(x, y, z.innerWall)
            : (x - z.hubX0) * (x - z.hubX0) + (y - z.hubY0) * (y - z.hubY0) < z.hubCoreRadSq;
        inCoreState = isIn ? 1 : 0;
        if (isIn) continue;
      }
      bestScoreSq = dSq;
      bestScoreDirty = true;
      bestIdx = i;
    } else {
      const rem = bestScore - 145;
      if (dSq >= rem * rem) continue;
      const d = Math.sqrt(dSq) + 145;
      if (d < bestScore) {
        if (isOuterOnly && inCoreState === -1) {
          const isIn =
            z.innerWall !== null
              ? pointInPolyCache(x, y, z.innerWall)
              : (x - z.hubX0) * (x - z.hubX0) + (y - z.hubY0) * (y - z.hubY0) < z.hubCoreRadSq;
          inCoreState = isIn ? 1 : 0;
          if (isIn) continue;
        }
        bestScore = d;
        bestScoreSq = d * d;
        bestScoreDirty = false;
        bestIdx = i;
      }
    }
  }
  return z.seedResults[bestIdx];
}

export function buildCityZonePlan(
  coreCenter: Vec2,
  config: ResolvedCityConfig,
  water: WaterBuildResult,
  walls: readonly StreetWallRing[],
  urbanBoundaryRing: readonly Vec2[],
  seed: string,
): CityZonePlan {
  const bc = buildPolyCache(urbanBoundaryRing);
  const cx0 = bc.cx;
  const cy0 = bc.cy;
  const rx = Math.max(80, (bc.maxX - bc.minX) * 0.44);
  const ry = Math.max(60, (bc.maxY - bc.minY) * 0.44);
  const palaceWall = walls.length >= 2 ? buildPolyCache(walls[walls.length - 1].outerRing) : null;
  const innerWall = walls.length >= 2 ? buildPolyCache(walls[1].outerRing) : null;
  const hubPt: Vec2 = palaceWall ? [palaceWall.cx, palaceWall.cy] : coreCenter;
  const noise = createSimplex2D(FastXoshiroPrng.fromSeed(`${seed}:zone-warp`));

  // Main river horizontal bank classifier (+1 south of river, -1 north of river, 0 none)
  const mainRiver = water.riverCenterlines[0];
  let riverHoriz = false;
  if (mainRiver && mainRiver.length >= 2 && !water.harborPoly) {
    const xs = mainRiver.map((p) => p[0]);
    const ys = mainRiver.map((p) => p[1]);
    riverHoriz = Math.max(...xs) - Math.min(...xs) > (Math.max(...ys) - Math.min(...ys)) * 1.25;
  }
  let riverXs: Float64Array | null = null;
  let riverYs: Float64Array | null = null;
  let riverLen = 0;
  if (riverHoriz && mainRiver && mainRiver.length >= 2) {
    const pairs: Array<{ x: number; y: number; orig: number }> = [];
    for (let i = 0; i < mainRiver.length; i += 1) {
      pairs.push({ x: mainRiver[i][0], y: mainRiver[i][1], orig: i });
    }
    pairs.sort((a, b) => (a.x !== b.x ? a.x - b.x : a.orig - b.orig));
    const ux: number[] = [];
    const uy: number[] = [];
    for (let i = 0; i < pairs.length; i += 1) {
      if (i > 0 && pairs[i].x === pairs[i - 1].x) continue;
      ux.push(pairs[i].x);
      uy.push(pairs[i].y);
    }
    riverLen = ux.length;
    riverXs = new Float64Array(riverLen);
    riverYs = new Float64Array(riverLen);
    for (let i = 0; i < riverLen; i += 1) {
      riverXs[i] = ux[i];
      riverYs[i] = uy[i];
    }
  }
  const riverYAt = (x: number): number => {
    if (!riverHoriz || !riverXs || !riverYs || riverLen === 0) return cy0;
    if (x <= riverXs[0]) return riverYs[0];
    if (x >= riverXs[riverLen - 1]) return riverYs[riverLen - 1];
    let lo = 0;
    let hi = riverLen - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (riverXs[mid] <= x) lo = mid;
      else hi = mid;
    }
    return x - riverXs[lo] <= riverXs[hi] - x ? riverYs[lo] : riverYs[hi];
  };
  const bankSignAt = (x: number, y: number): number => {
    if (!riverHoriz) return 0;
    return y >= riverYAt(x) ? 1 : -1;
  };

  const snapDryInside = (tx: number, ty: number): Vec2 => {
    if (pointInPolyCache(tx, ty, bc) && !pointInAnyWater(tx, ty, water.waterCaches, 14)) {
      return [r2(tx), r2(ty)];
    }
    for (const rad of [18, 38, 64, 96, 134, 180]) {
      for (let k = 0; k < 16; k += 1) {
        const a = (k / 16) * Math.PI * 2;
        const px = tx + Math.cos(a) * rad;
        const py = ty + Math.sin(a) * rad;
        if (pointInPolyCache(px, py, bc) && !pointInAnyWater(px, py, water.waterCaches, 14)) {
          return [r2(px), r2(py)];
        }
      }
    }
    return [r2(cx0), r2(cy0)];
  };

  const baseDistricts = getDefaultDistrictsForCity(
    config,
    config.settlementKind ?? 'city',
    water.waterCaches.length > 0,
  );
  const districtList =
    config.districts.length >= 4
      ? config.districts
      : config.districts.length > 0
        ? [
            ...config.districts,
            ...baseDistricts.filter((d) => !config.districts.includes(d)),
          ].slice(0, Math.max(config.districts.length, 6))
        : baseDistricts;

  const seeds: CityZoneSeed[] = [];
  const usedArchetypes = new Set<CityUrbanZoneArchetype>();
  const isHarbor = water.harborPoly !== undefined;

  const defaultAnchorForArchetype = (
    arch: CityUrbanZoneArchetype,
    name: string | undefined,
    idx: number,
  ): Vec2 => {
    const label = name ?? '';
    const hasN = /北|玄武/.test(label);
    const hasS = /南|朱雀/.test(label);
    const hasE = /东|青龙/.test(label);
    const hasW = /西|白虎/.test(label);
    const dirN = hasN && !hasS;
    const dirS = hasS && !hasN;
    const dirE = hasE && !hasW;
    const dirW = hasW && !hasE;

    // 1. Explicit directional overrides first (strictly preserves 东/西/南/北 semantics!)
    if (dirN || dirS || dirE || dirW) {
      let fx = dirE ? 0.66 : dirW ? -0.66 : (idx % 2 === 0 ? 0.16 : -0.16);
      let fy = dirS ? 0.64 : dirN ? -0.64 : (arch === 'slum_tenement' ? 0.34 : arch === 'noble_wealthy' ? -0.32 : 0.08);
      if (isHarbor && dirS) fy = 0.25;
      if (arch === 'slum_tenement') {
        fx = dirE ? 0.72 : dirW ? -0.72 : (fx >= 0 ? 0.42 : -0.42);
        fy = dirN ? -0.68 : isHarbor ? 0.18 : 0.70;
      } else if (arch === 'noble_wealthy') {
        fx = dirE ? 0.64 : dirW ? -0.64 : -0.56;
        fy = dirS ? 0.56 : -0.56;
      }
      return snapDryInside(cx0 + fx * rx, cy0 + fy * ry);
    }

    // 2. Archetype natural urban geography
    switch (arch) {
      case 'royal_civic':
        return snapDryInside(hubPt[0], hubPt[1]);
      case 'noble_wealthy':
        return snapDryInside(
          cx0 + (isHarbor ? 0.72 : -0.68) * rx,
          cy0 - (isHarbor ? 0.52 : 0.56) * ry,
        );
      case 'commercial_bustling':
        return snapDryInside(
          cx0 + (isHarbor ? 0.04 : 0.54) * rx,
          cy0 + (isHarbor ? 0.04 : riverHoriz ? -0.04 : 0.06) * ry,
        );
      case 'workshop_harbor':
        if (isHarbor && water.harborCoastline && water.harborCoastline.length > 4) {
          const midCoast = water.harborCoastline[Math.floor(water.harborCoastline.length * 0.32)];
          return snapDryInside(midCoast[0], midCoast[1] - 42);
        }
        if (riverHoriz) {
          const wx = cx0 - rx * 0.36;
          const sy = Math.min(cy0 + ry * 0.72, riverYAt(wx) + 42);
          return snapDryInside(wx, sy);
        }
        return snapDryInside(cx0 - rx * 0.60, cy0 + ry * 0.12);
      case 'slum_tenement':
        return snapDryInside(
          cx0 + (isHarbor ? -0.66 : 0.44) * rx,
          cy0 + (isHarbor ? 0.16 : 0.66) * ry,
        );
      case 'residential_middle': {
        const slots: ReadonlyArray<[number, number]> = isHarbor
          ? [
              [0.0, -0.56],
              [-0.44, -0.34],
              [0.54, 0.12],
            ]
          : [
              [0.02, -0.66],
              [-0.62, 0.12],
              [-0.08, 0.58],
              [0.58, -0.44],
            ];
        const slot = slots[idx % slots.length];
        return snapDryInside(cx0 + slot[0] * rx, cy0 + slot[1] * ry);
      }
    }
  };

  const weightByArch: Record<CityUrbanZoneArchetype, number> = {
    royal_civic: 1.04,
    noble_wealthy: isHarbor ? 1.18 : 1.12,
    commercial_bustling: 1.12,
    workshop_harbor: 1.04,
    slum_tenement: isHarbor ? 0.44 : 0.56,
    residential_middle: 1.08,
  };

  const dirSlotCounts = new Map<string, number>();
  const dirOffsets = [0, -0.34, 0.34, -0.58, 0.58];
  const parseSeedDir = (label: string | undefined) => {
    const s = label ?? '';
    const hasN = /北|玄武/.test(s);
    const hasS = /南|朱雀/.test(s);
    const hasE = /东|青龙/.test(s);
    const hasW = /西|白虎/.test(s);
    return {
      n: hasN && !hasS,
      s: hasS && !hasN,
      e: hasE && !hasW,
      w: hasW && !hasE,
    };
  };

  let resSlot = 0;
  for (let i = 0; i < Math.min(districtList.length, 10); i += 1) {
    const name = districtList[i];
    const arch: CityUrbanZoneArchetype =
      config.districtZones[name] ?? inferUrbanZoneArchetype(name);
    let center = defaultAnchorForArchetype(
      arch,
      name,
      arch === 'residential_middle' ? resSlot++ : i,
    );
    // Stagger multiple districts sharing a compass direction so they never stack on identical coordinates
    const dRule = parseSeedDir(name);
    const dKey = `${dRule.n ? 'N' : ''}${dRule.s ? 'S' : ''}${dRule.e ? 'E' : ''}${dRule.w ? 'W' : ''}`;
    if (dKey) {
      const slot = dirSlotCounts.get(dKey) ?? 0;
      dirSlotCounts.set(dKey, slot + 1);
      if (slot > 0) {
        const spread = dirOffsets[slot % dirOffsets.length];
        const ox = dRule.e || dRule.w ? 0 : spread * rx * 0.75;
        const oy = dRule.n || dRule.s ? 0 : spread * ry * 0.75;
        center = snapDryInside(center[0] + ox, center[1] + oy);
      }
    }
    seeds.push({
      id: `zseed-${i}`,
      name,
      archetype: arch,
      center,
      weight: weightByArch[arch],
      bankSign: bankSignAt(center[0], center[1]),
    });
    usedArchetypes.add(arch);
  }

  // Ensure every non-village city naturally exhibits all major urban archetypes!
  const requiredArchetypes: CityUrbanZoneArchetype[] = [
    'royal_civic',
    'noble_wealthy',
    'commercial_bustling',
    'workshop_harbor',
    'slum_tenement',
    'residential_middle',
  ];
  for (const arch of requiredArchetypes) {
    if (usedArchetypes.has(arch)) continue;
    const center = defaultAnchorForArchetype(arch, undefined, seeds.length);
    seeds.push({
      id: `zseed-bg-${arch}`,
      archetype: arch,
      center,
      weight: weightByArch[arch] * 0.96,
      bankSign: bankSignAt(center[0], center[1]),
    });
    usedArchetypes.add(arch);
  }

  // Add a second residential_middle fabric seed if city only has one, so middle housing forms rich urban glue
  const resCount = seeds.filter((s) => s.archetype === 'residential_middle').length;
  if (resCount < 2) {
    const c2 = defaultAnchorForArchetype('residential_middle', undefined, resSlot + 1);
    seeds.push({
      id: 'zseed-bg-res2',
      archetype: 'residential_middle',
      center: c2,
      weight: 1.04,
      bankSign: bankSignAt(c2[0], c2[1]),
    });
  }
  // On horizontal river cities, ensure the south bank always includes middle residential fabric alongside slums & workshops
  if (riverHoriz && !seeds.some((s) => s.archetype === 'residential_middle' && s.bankSign === 1)) {
    const sx = cx0 - rx * 0.08;
    const sy = Math.min(cy0 + ry * 0.72, riverYAt(sx) + 46);
    const sc = snapDryInside(sx, sy);
    seeds.push({
      id: 'zseed-bg-res-south',
      archetype: 'residential_middle',
      center: sc,
      weight: 1.06,
      bankSign: bankSignAt(sc[0], sc[1]),
    });
  }

  // Pairwise seed repulsion (>= 80u separation on dry land, preserving compass hemisphere & riverbank!)
  const minSeedSep = clamp(Math.min(rx, ry) * 0.34, 78, 122);
  const seedDirs = seeds.map((s) => parseSeedDir(s.name));
  for (let iter = 0; iter < 16; iter += 1) {
    let moved = false;
    for (let i = 0; i < seeds.length; i += 1) {
      const si = seeds[i];
      if (si.archetype === 'royal_civic' && i === 0) continue;
      let fx = 0;
      let fy = 0;
      for (let j = 0; j < seeds.length; j += 1) {
        if (i === j) continue;
        const sj = seeds[j];
        let dx = si.center[0] - sj.center[0];
        let dy = si.center[1] - sj.center[1];
        const d = Math.hypot(dx, dy);
        if (d >= minSeedSep) continue;
        if (d < 1e-3) {
          const ang = (i * 2.39996 + iter * 0.7) % (Math.PI * 2);
          dx = Math.cos(ang);
          dy = Math.sin(ang);
        } else {
          dx /= d;
          dy /= d;
        }
        const push = (minSeedSep - d) * 0.42;
        fx += dx * push;
        fy += dy * push;
      }
      if (Math.hypot(fx, fy) < 0.8) continue;
      const nx = si.center[0] + clamp(fx, -28, 28);
      const ny = si.center[1] + clamp(fy, -28, 28);
      const sd = seedDirs[i];
      if (sd.e && nx <= cx0 + 18) continue;
      if (sd.w && nx >= cx0 - 18) continue;
      if (sd.n && ny >= cy0 - 18) continue;
      if (sd.s && ny <= cy0 + 18) continue;
      if (riverHoriz && si.bankSign && bankSignAt(nx, ny) !== si.bankSign) continue;
      if (
        pointInPolyCache(nx, ny, bc) &&
        minDistToOpenRing(nx, ny, bc.open) >= 22 &&
        !pointInAnyWater(nx, ny, water.waterCaches, 15)
      ) {
        si.center = [r2(nx), r2(ny)];
        moved = true;
      }
    }
    if (!moved) break;
  }

  const harborCoast = water.harborCoastline;
  const cachedRoyalSeed = seeds.find((s) => s.archetype === 'royal_civic');
  const cachedWsSeed = seeds.find((s) => s.archetype === 'workshop_harbor');
  const cachedCmSeed = seeds.find((s) => s.archetype === 'commercial_bustling');
  const palMaxDistSq = Math.max(rx, ry) * 0.56 * (Math.max(rx, ry) * 0.56);
  const hubCoreRadSq = Math.min(rx, ry) * 0.48 * (Math.min(rx, ry) * 0.48);
  const hasMultiSeeds = seeds.length >= 4;
  const nSeeds = seeds.length;
  const seedCx = new Float64Array(nSeeds);
  const seedCy = new Float64Array(nSeeds);
  const seedInvW = new Float64Array(nSeeds);
  const seedInvWSq = new Float64Array(nSeeds);
  const seedBank = new Int8Array(nSeeds);
  const seedIsRoyal = new Uint8Array(nSeeds);
  const seedIsOuterOnly = new Uint8Array(nSeeds);
  const seedResults: Array<{ archetype: CityUrbanZoneArchetype; seedId: string; districtName?: string }> = [];
  // Order non-outer-only seeds before outer-only seeds so lazy innerWall checks trigger only when an outer seed actually beats every inner seed!
  const orderedSeeds: CityZoneSeed[] = [];
  for (let i = 0; i < nSeeds; i += 1) {
    const s = seeds[i];
    if (s.archetype !== 'noble_wealthy' && s.archetype !== 'slum_tenement') orderedSeeds.push(s);
  }
  for (let i = 0; i < nSeeds; i += 1) {
    const s = seeds[i];
    if (s.archetype === 'noble_wealthy' || s.archetype === 'slum_tenement') orderedSeeds.push(s);
  }
  let hasOuterOnlySeed = false;
  for (let i = 0; i < nSeeds; i += 1) {
    const s = orderedSeeds[i];
    seedCx[i] = s.center[0];
    seedCy[i] = s.center[1];
    const iw = 1 / s.weight;
    seedInvW[i] = iw;
    seedInvWSq[i] = iw * iw;
    seedBank[i] = s.bankSign ?? 0;
    if (s.archetype === 'royal_civic') seedIsRoyal[i] = 1;
    if (s.archetype === 'noble_wealthy' || s.archetype === 'slum_tenement') {
      seedIsOuterOnly[i] = 1;
      hasOuterOnlySeed = true;
    }
    seedResults.push({ archetype: s.archetype, seedId: s.id, districtName: s.name });
  }
  const royalResult = {
    archetype: 'royal_civic' as CityUrbanZoneArchetype,
    seedId: cachedRoyalSeed?.id ?? 'zseed-royal',
    districtName: cachedRoyalSeed?.name,
  };
  const cmResult = cachedCmSeed
    ? { archetype: 'commercial_bustling' as CityUrbanZoneArchetype, seedId: cachedCmSeed.id, districtName: cachedCmSeed.name }
    : null;
  const wsResult = cachedWsSeed
    ? { archetype: 'workshop_harbor' as CityUrbanZoneArchetype, seedId: cachedWsSeed.id, districtName: cachedWsSeed.name }
    : null;
  const checkCoreMask = hasMultiSeeds && hasOuterOnlySeed;
  const checkPalMask = palaceWall !== null && hasMultiSeeds;
  const palCx = palaceWall ? palaceWall.cx : 0;
  const palCy = palaceWall ? palaceWall.cy : 0;
  const hubX0 = hubPt[0];
  const hubY0 = hubPt[1];

  let harborMinY = Infinity;
  let harborMaxY = -Infinity;
  if (harborCoast && harborCoast.length > 0) {
    for (let i = 0; i < harborCoast.length; i += 1) {
      const hy = harborCoast[i][1];
      if (hy < harborMinY) harborMinY = hy;
      if (hy > harborMaxY) harborMaxY = hy;
    }
  }
  const zoneState: ZoneResolveState = {
    palaceWall,
    innerWall,
    isHarbor,
    harborCoast,
    harborMinY,
    harborMaxY,
    cx0,
    cy0,
    rx,
    noise,
    riverHoriz,
    riverXs,
    riverYs,
    riverLen,
    checkCoreMask,
    checkPalMask,
    palCx,
    palCy,
    palMaxDistSq,
    hubX0,
    hubY0,
    hubCoreRadSq,
    nSeeds,
    seedCx,
    seedCy,
    seedInvWSq,
    seedBank,
    seedIsRoyal,
    seedIsOuterOnly,
    seedResults,
    royalResult,
    cmResult,
    wsResult,
  };
  const resolveZoneAt = (
    x: number,
    y: number,
  ): { archetype: CityUrbanZoneArchetype; seedId: string; districtName?: string } => resolveZoneAtState(zoneState, x, y);

  return { seeds, state: zoneState, resolveZoneAt };
}

/* -------------------------------------------------------------------------- */
/* 6. Step 3 — Gate-to-Core Staggered T/Y Arterials + Bridges + External Roads*/
/* -------------------------------------------------------------------------- */

export function classifyBlockKind(
  cx: number,
  cy: number,
  coreCenter: Vec2,
  maxRadius: number,
  walls: readonly StreetWallRing[],
  water: WaterBuildResult,
  zonePlan: CityZonePlan | null,
  rng: Prng,
  wallRingCaches?: readonly PolyCache[],
  preZone?: CityUrbanZoneArchetype,
): { kind: StreetBlockKind; ringRole: CityLandmarkRingHint; zoneArchetype: CityUrbanZoneArchetype } {
  let ringRole: CityLandmarkRingHint = 'outer';
  if (walls.length === 3) {
    const inPal = wallRingCaches
      ? pointInPolyCache(cx, cy, wallRingCaches[2])
      : pointInOpenPolyXY(cx, cy, stripClosingDuplicate(walls[2].outerRing));
    if (inPal) ringRole = 'palace';
    else {
      const inMid = wallRingCaches
        ? pointInPolyCache(cx, cy, wallRingCaches[1])
        : pointInOpenPolyXY(cx, cy, stripClosingDuplicate(walls[1].outerRing));
      if (inMid) ringRole = 'inner';
    }
  } else if (walls.length === 2) {
    const inPal = wallRingCaches
      ? pointInPolyCache(cx, cy, wallRingCaches[1])
      : pointInOpenPolyXY(cx, cy, stripClosingDuplicate(walls[1].outerRing));
    if (inPal) ringRole = 'palace';
  } else {
    const ddx = cx - coreCenter[0];
    const ddy = cy - coreCenter[1];
    const dCore = Math.sqrt(ddx * ddx + ddy * ddy);
    ringRole = dCore < maxRadius * 0.36 ? 'inner' : dCore < maxRadius * 0.68 ? 'middle' : 'outer';
  }

  const zoneArchetype: CityUrbanZoneArchetype =
    preZone !== undefined
      ? preZone
      : zonePlan
        ? zonePlan.resolveZoneAt(cx, cy).archetype
        : ringRole === 'palace'
          ? 'royal_civic'
          : 'residential_middle';

  let nearWater = false;
  if (zoneArchetype === 'workshop_harbor' || zoneArchetype === 'residential_middle') {
    const wLim = water.harborPoly ? 54 : 34;
    for (let wi = 0; wi < water.waterCaches.length; wi += 1) {
      const wc = water.waterCaches[wi];
      if (
        !bboxOutsidePolyBands(cx, cy, cx, cy, wLim, wc) &&
        polyCacheWithinDist(cx, cy, wc, wLim)
      ) {
        nearWater = true;
        break;
      }
    }
  }

  switch (zoneArchetype) {
    case 'royal_civic':
      return { kind: 'core', ringRole, zoneArchetype };
    case 'commercial_bustling':
      return { kind: 'commercial', ringRole, zoneArchetype };
    case 'workshop_harbor':
      return { kind: nearWater ? 'dock' : 'workshop', ringRole, zoneArchetype };
    case 'noble_wealthy':
      return { kind: 'residential', ringRole, zoneArchetype };
    case 'slum_tenement':
      return { kind: 'residential', ringRole, zoneArchetype };
    case 'residential_middle':
    default:
      if (nearWater && rng.chance(0.45)) {
        return { kind: 'dock', ringRole, zoneArchetype: 'workshop_harbor' };
      }
      return { kind: 'residential', ringRole, zoneArchetype };
  }
}

export interface SubdividedBlocksResult {
  blocks: StreetBlockZone[];
  blockStreets: StreetSegment[];
  suburbZones: StreetBlockZone[];
  ringRolesByBlockId: Map<string, CityLandmarkRingHint>;
}


export function splitChordSegmentRuns(
  startPt: Vec2,
  endPt: Vec2,
  step: number,
  bothInBoundaryDisk: boolean,
  boundaryCache: PolyCache,
  checkWall: boolean,
  wallIdx: SegClearanceIndex,
  wallClear: number,
  nearWaterBox: boolean,
  waterCaches: readonly PolyCache[],
  waterStopMargin: number,
  isPhantom: boolean,
  roadIdx: SegClearanceIndex,
): Vec2[][] {
  const ax = startPt[0];
  const ay = startPt[1];
  const dx = endPt[0] - ax;
  const dy = endPt[1] - ay;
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
    let keep = true;
    if (!bothInBoundaryDisk && !pointInPolyCache(x, y, boundaryCache)) keep = false;
    else if (checkWall && wallIdx.hits(x, y, wallClear)) keep = false;
    else if (nearWaterBox && pointInAnyWaterMargin(x, y, waterCaches, waterStopMargin)) keep = false;
    else if (isPhantom && roadIdx.hits(x, y, 0.9)) keep = false;
    if (keep) {
      if (runCount === 0) {
        sx = x;
        sy = y;
      }
      ex = x;
      ey = y;
      runCount += 1;
    } else if (runCount >= 2) {
      runs.push([roundPt([sx, sy]), roundPt([ex, ey])]);
      runCount = 0;
    } else {
      runCount = 0;
    }
  }
  if (runCount >= 2) runs.push([roundPt([sx, sy]), roundPt([ex, ey])]);
  return runs;
}

export function buildBlocksAndAlleys(
  width: number,
  height: number,
  coreCenter: Vec2,
  config: ResolvedCityConfig,
  water: WaterBuildResult,
  walls: readonly StreetWallRing[],
  urbanBoundaryRing: readonly Vec2[],
  l1Streets: readonly StreetSegment[],
  rng: Prng,
  opts: {
    farmland: boolean;
    zonePlan?: CityZonePlan | null;
    elevationField?: CityElevationField;
  },
): SubdividedBlocksResult {
  const blocks: StreetBlockZone[] = [];
  const blockStreets: StreetSegment[] = [];
  const suburbZones: StreetBlockZone[] = [];
  const ringRolesByBlockId = new Map<string, CityLandmarkRingHint>();

  const mpu = config.metersPerUnit;
  const isImperial = config.morphology === 'imperial_grid';
  const isMega = mpu >= 4.5;
  const boundaryOpen = stripClosingDuplicate(urbanBoundaryRing);
  const boundaryCache = buildPolyCache(boundaryOpen);
  const outerCenter: Vec2 = [boundaryCache.cx, boundaryCache.cy];
  const maxRadius = Math.max(width * config.rxRatio, height * config.ryRatio);
  const wallBand = mToUClamped(5.0, mpu, 0.85, 1.25);
  const hub: Vec2 =
    walls.length >= 2 ? polygonCentroid(stripClosingDuplicate(walls[walls.length - 1].outerRing)) : coreCenter;

  const riverLike = water.waterFeatures.filter(
    (wf) => (wf.kind === 'river' || wf.kind === 'canal') && wf.centerline && wf.centerline.length >= 2,
  );
  const riverHws = riverLike.map((wf) => estimateRibbonHalfWidths(wf));

  // ---- Obstacles (walls / water / L1 roads) with exact clearances
  const obstacles: ObstacleSeg[] = [];
  walls.forEach((wall, ri) => {
    const wh = wall.thickness * 0.5;
    const lines = wall.segments && wall.segments.length > 0 ? wall.segments : [closeRing(stripClosingDuplicate(wall.outerRing))];
    for (const line of lines) {
      pushObstaclePolyline(
        obstacles,
        decimatePolyline(line, 16),
        wh + wallBand + 0.5,
        0,
        ri === 0 ? { p: outerCenter, sign: 1 } : undefined,
      );
    }
  });
  riverLike.forEach((wf, wi) => {
    const hws = riverHws[wi];
    const hasQuay = wf.id === 'wf-main-river' || wf.id === 'wf-grand-canal';
    const bank = hasQuay ? 2.0 : 3.6;
    pushObstaclePolyline(obstacles, wf.centerline!, (i) => (hws[i] ?? 12) + bank);
  });
  if (water.harborCoastline) {
    pushObstaclePolyline(obstacles, water.harborCoastline, 2.5, 0, { p: coreCenter, sign: 1 });
  }
  for (const st of l1Streets) {
    if (st.points.length < 2 || st.elevated) continue;
    const casingClear =
      st.kind === 'arterial'
        ? 1.55
        : st.kind === 'passage'
          ? 0.35
          : 0.90;
    pushObstaclePolyline(obstacles, st.points, st.width * 0.5 + casingClear, st.width);
  }

  // ---- Ward cuts: rivers/canals, gate-to-core arterials, ceremonial axes, inner walls
  let wards: Vec2[][] = [boundaryOpen.slice()];
  for (const wf of riverLike) wards = applyWardSplitLine(wards, extendPolyline(wf.centerline!, 10, 10), false);
  const radials: Vec2[][] = [];
  for (const st of l1Streets) {
    if (st.kind !== 'arterial' || st.points.length < 2) continue;
    if (!st.id.startsWith('st-art-in-') && !st.id.startsWith('st-port-fan-')) continue;
    const p0 = st.points[0];
    const p1 = st.points[st.points.length - 1];
    radials.push(dist(p0, hub) <= dist(p1, hub) ? st.points.slice() : st.points.slice().reverse());
  }
  wards = applyRadialWardLines(wards, radials, hub, 8, 60);
  for (const st of l1Streets) {
    if (st.id.startsWith('st-imp-axis-')) wards = applyWardSplitLine(wards, extendPolyline(st.points, 4, 4), false);
  }
  for (let ri = 1; ri < walls.length; ri += 1) {
    const w = walls[ri];
    if (w.segments && w.segments.length > 0) {
      for (const seg of w.segments) wards = applyWardSplitLine(wards, extendPolyline(seg, 60, 60), false);
    } else {
      wards = applyWardSplitLine(wards, stripClosingDuplicate(w.outerRing), true);
    }
  }

  const zonePlan = opts.zonePlan ?? null;
  // ---- Recursive 4-tier (L1/L2/L3/L4) capillary BSP producing 1,000–1,800 compact micro-blocks (34–68m × 55–110m median)
  const coreX = coreCenter[0];
  const coreY = coreCenter[1];
  const invMaxRadius = 1 / Math.max(1, maxRadius);
  // Full-land multi-ring inland megacities cover ~25% more dry area than harbor/canal megacities; center block count in [1000, 1800] & radial depth <= 32
  const isInlandThreeRingMega =
    isMega && !isImperial && walls.length >= 2 && !water.harborPoly && config.waterFeatureMode !== 'canal_network';
  const cityEval = createBspCityEval(
    zonePlan,
    isImperial,
    isMega,
    isInlandThreeRingMega,
    Boolean(config.isMultiTierGround),
    opts.farmland,
    mpu,
    coreX,
    coreY,
    invMaxRadius,
  );
  const houseMinW = (isMega ? 10.2 : 9.6) / mpu;
  const houseMinD = (isMega ? 11.5 : 10.5) / mpu;
  const bsp = runObstacleBsp(
    wards,
    obstacles,
    width,
    height,
    {
      orthogonal: isImperial,
      cityEval,
      minLeafArea: Math.max(22, (houseMinW + 1.1) * (houseMinD + 1.1) * 1.45),
      minLeafWidth: Math.max(3.6, 18 / mpu),
      gridOrigin: coreCenter,
      pitch: 0,
      preferTangentialSplit: isMega && !isImperial,
      maxNodes: 140000,
    },
    rng,
  );

  // ---- Street chords → exact T-junction snapped L2/L3/L4 segments trimmed clear of walls & water
  const wallIdx = new SegClearanceIndex(width, height, 12);
  for (const w of walls) {
    const lines = w.segments && w.segments.length > 0 ? w.segments : [closeRing(stripClosingDuplicate(w.outerRing))];
    for (const line of lines) wallIdx.add(line, w.thickness * 0.5);
  }
  const roadIdx = new SegClearanceIndex(width, height, 4);
  const snapState = createSnapChordState(width, height);
  for (const st of l1Streets) {
    if (!st.elevated && st.points.length >= 2) {
      roadIdx.add(st.points, st.width * 0.5);
      registerEmittedChordPolyline(snapState, st.points, st.width);
    }
  }

  let wtrMinX = Infinity;
  let wtrMinY = Infinity;
  let wtrMaxX = -Infinity;
  let wtrMaxY = -Infinity;
  for (let wi = 0; wi < water.waterCaches.length; wi += 1) {
    const wc = water.waterCaches[wi];
    if (wc.minX < wtrMinX) wtrMinX = wc.minX;
    if (wc.maxX > wtrMaxX) wtrMaxX = wc.maxX;
    if (wc.minY < wtrMinY) wtrMinY = wc.minY;
    if (wc.maxY > wtrMaxY) wtrMaxY = wc.maxY;
  }
  const hasQuays = water.quayStreets.length > 0;
  const bcx = boundaryCache.cx;
  const bcy = boundaryCache.cy;
  const bSafeSq = boundaryCache.inSafeRadSq;
  for (const ch of bsp.chords) {
    const halfW = ch.width * 0.5;
    const ddx = ch.b[0] - ch.a[0];
    const ddy = ch.b[1] - ch.a[1];
    const chordLen = Math.hypot(ddx, ddy);
    if (chordLen < 1.5) continue;
    const ux = ddx / chordLen;
    const uy = ddy / chordLen;
    const maxSnapReach = 7.5;
    const startPt = snapBspChordEndpoint(snapState, ch.a, -ux, -uy, maxSnapReach);
    const endPt = snapBspChordEndpoint(snapState, ch.b, ux, uy, maxSnapReach);

    // Keep side streets/passages strictly dry while letting them reach flush onto riverbank/harbor/canal quay centerlines!
    const waterStopMargin = hasQuays ? Math.min(3.0, halfW + 1.5) : halfW + 2.2;
    let runs: Vec2[][];
    const sx0 = startPt[0];
    const sy0 = startPt[1];
    const ex0 = endPt[0];
    const ey0 = endPt[1];
    const cMinX = sx0 < ex0 ? sx0 : ex0;
    const cMaxX = sx0 > ex0 ? sx0 : ex0;
    const cMinY = sy0 < ey0 ? sy0 : ey0;
    const cMaxY = sy0 > ey0 ? sy0 : ey0;
    let nearWaterBox = false;
    const wPad = waterStopMargin + 1;
    if (
      water.waterCaches.length > 0 &&
      cMaxX + wPad >= wtrMinX &&
      cMinX - wPad <= wtrMaxX &&
      cMaxY + wPad >= wtrMinY &&
      cMinY - wPad <= wtrMaxY
    ) {
      for (let wi = 0; wi < water.waterCaches.length; wi += 1) {
        const wc = water.waterCaches[wi];
        if (!bboxOutsidePolyBands(cMinX, cMinY, cMaxX, cMaxY, wPad, wc)) {
          if (
            pointInPolyCache(sx0, sy0, wc) ||
            pointInPolyCache(ex0, ey0, wc) ||
            polyCacheSegCloserThan(wc, sx0, sy0, ex0, ey0, waterStopMargin + 0.1)
          ) {
            nearWaterBox = true;
            break;
          }
        }
      }
    }
    const bothInDisk =
      bSafeSq > 0 &&
      (sx0 - bcx) * (sx0 - bcx) + (sy0 - bcy) * (sy0 - bcy) < bSafeSq &&
      (ex0 - bcx) * (ex0 - bcx) + (ey0 - bcy) * (ey0 - bcy) < bSafeSq;
    const wallClear = halfW + 1.35;
    const hitsWall = wallIdx.hitsSegBox(sx0, sy0, ex0, ey0, wallClear);
    if (
      !ch.phantom &&
      !nearWaterBox &&
      !hitsWall &&
      (bothInDisk ||
        (pointInPolyCache(sx0, sy0, boundaryCache) &&
          pointInPolyCache(ex0, ey0, boundaryCache) &&
          pointInPolyCache((sx0 + ex0) * 0.5, (sy0 + ey0) * 0.5, boundaryCache)))
    ) {
      runs = [[roundPt(startPt), roundPt(endPt)]];
    } else {
      runs = splitChordSegmentRuns(
        startPt,
        endPt,
        2.2,
        bothInDisk,
        boundaryCache,
        hitsWall,
        wallIdx,
        wallClear,
        nearWaterBox,
        water.waterCaches,
        waterStopMargin,
        ch.phantom,
        roadIdx,
      );
    }
    for (const run of runs) {
      if (polylineLength(run) < 5.0) continue;
      const seg: StreetSegment = {
        id: `st-sub-${blockStreets.length}`,
        kind: ch.kind,
        points: run,
        width: ch.width,
      };
      blockStreets.push(seg);
      registerEmittedChordPolyline(snapState, run, ch.width);
    }
  }

  // ---- Leaves → street-bounded zone-archetyped blocks (flush to walls, riverbanks & arterials)
  const outerDrawnSegs =
    walls.length > 0 && !water.harborPoly && walls[0].segments && walls[0].segments.length > 0
      ? walls[0].segments
      : null;
  let hasUnwalledDryArc = false;
  if (outerDrawnSegs && water.waterCaches.length > 0) {
    const bn = boundaryOpen.length;
    for (let bi = 0; bi < bn && !hasUnwalledDryArc; bi += 1) {
      const p = boundaryOpen[bi];
      const q = boundaryOpen[(bi + 1) % bn];
      for (const sample of [p, [(p[0] + q[0]) * 0.5, (p[1] + q[1]) * 0.5] as Vec2]) {
        if (pointInAnyWater(sample[0], sample[1], water.waterCaches, 8)) continue;
        let nearW = false;
        for (let si = 0; si < outerDrawnSegs.length; si += 1) {
          if (polylineWithinDist(sample[0], sample[1], outerDrawnSegs[si], 18)) {
            nearW = true;
            break;
          }
        }
        if (!nearW) {
          hasUnwalledDryArc = true;
          break;
        }
      }
    }
  }
  const isInUnwalledCornerPocket = (pt: Vec2): boolean => {
    if (!hasUnwalledDryArc || !outerDrawnSegs || water.waterCaches.length === 0) return false;
    // Fast check: only inspect outer-rim parcels separated from coreCenter by a river/canal
    let crossesWater = false;
    for (let s = 1; s <= 10; s += 1) {
      const t = s / 11;
      const sx = coreCenter[0] + (pt[0] - coreCenter[0]) * t;
      const sy = coreCenter[1] + (pt[1] - coreCenter[1]) * t;
      if (pointInAnyWater(sx, sy, water.waterCaches, 0)) {
        crossesWater = true;
        break;
      }
    }
    if (!crossesWater) return false;
    const dx = pt[0] - coreCenter[0];
    const dy = pt[1] - coreCenter[1];
    const rLen = Math.hypot(dx, dy);
    if (rLen < 1e-4) return false;
    const rayEnd: Vec2 = [coreCenter[0] + (dx / rLen) * (width + height), coreCenter[1] + (dy / rLen) * (width + height)];
    let exitPt: Vec2 | null = null;
    let bestT = Infinity;
    for (let k = 0; k < boundaryOpen.length; k += 1) {
      const e0 = boundaryOpen[k];
      const e1 = boundaryOpen[(k + 1) % boundaryOpen.length];
      const hit = segIntersectParams(coreCenter[0], coreCenter[1], rayEnd[0], rayEnd[1], e0[0], e0[1], e1[0], e1[1]);
      if (hit && hit[0] > 0 && hit[0] < bestT) {
        bestT = hit[0];
        exitPt = [coreCenter[0] + (rayEnd[0] - coreCenter[0]) * hit[0], coreCenter[1] + (rayEnd[1] - coreCenter[1]) * hit[0]];
      }
    }
    if (!exitPt) return false;
    if (pointInAnyWater(exitPt[0], exitPt[1], water.waterCaches, 8)) return false;
    let nearestWall = Infinity;
    for (const seg of outerDrawnSegs) {
      const d = minDistToPolylineXY(exitPt[0], exitPt[1], seg);
      if (d < nearestWall) nearestWall = d;
    }
    return nearestWall > 22;
  };
  const commercialSquareCandidates: Array<{ blk: StreetBlockZone; c: Vec2; area: number }> = [];
  const wallRingCaches = walls.length >= 2 ? walls.map((w) => buildPolyCache(w.outerRing)) : undefined;
  let mewsAlleysAdded = 0;
  const MAX_MEWS_ALLEYS = isMega ? 180 : 80;
  const minLeafAreaKeep = Math.max(24, (houseMinW + 1.4) * (houseMinD + 1.4));
  const nearWallLim = isMega ? 80 : 52;
  const bSafeInnerR =
    boundaryCache.inSafeRadSq > 0 ? Math.sqrt(boundaryCache.inSafeRadSq) - nearWallLim : -1;
  const bSafeInnerRSq = bSafeInnerR > 0 ? bSafeInnerR * bSafeInnerR : -1;
  for (let li = 0; li < bsp.leaves.length; li += 1) {
    const leaf = bsp.leaves[li];
    const ln = leaf.length;
    if (ln < 3) continue;
    let area2 = 0;
    let cxAcc = 0;
    let cyAcc = 0;
    let ax = leaf[ln - 1][0];
    let ay = leaf[ln - 1][1];
    for (let k = 0; k < ln; k += 1) {
      const bx = leaf[k][0];
      const by = leaf[k][1];
      const cr = ax * by - bx * ay;
      area2 += cr;
      cxAcc += (ax + bx) * cr;
      cyAcc += (ay + by) * cr;
      ax = bx;
      ay = by;
    }
    const area = area2 < 0 ? -area2 * 0.5 : area2 * 0.5;
    if (area < minLeafAreaKeep) continue;
    const inv3 = 1 / (3 * area2);
    const c: Vec2 = [cxAcc * inv3, cyAcc * inv3];
    if (!pointInPolyCache(c[0], c[1], boundaryCache)) continue;
    if (
      water.waterCaches.length > 0 &&
      c[0] >= wtrMinX &&
      c[0] <= wtrMaxX &&
      c[1] >= wtrMinY &&
      c[1] <= wtrMaxY &&
      pointInAnyWater(c[0], c[1], water.waterCaches, 0)
    ) {
      continue;
    }
    if (isInUnwalledCornerPocket(c)) continue;
    const poly: Vec2[] = [];
    if (area2 < 0) {
      for (let k = ln - 1; k >= 0; k -= 1) {
        const pt = leaf[k];
        poly.push([r2(pt[0]), r2(pt[1])]);
      }
    } else {
      for (let k = 0; k < ln; k += 1) {
        const pt = leaf[k];
        poly.push([r2(pt[0]), r2(pt[1])]);
      }
    }
    const cls = classifyBlockKind(
      c[0],
      c[1],
      coreCenter,
      maxRadius,
      walls,
      water,
      zonePlan,
      rng,
      wallRingCaches,
      bsp.leafZones ? bsp.leafZones[li] : undefined,
    );
    let kind = cls.kind;
    const zoneArchetype = cls.zoneArchetype;
    // Small dedicated parks ONLY in noble_wealthy or outer residential fringe (STRICTLY 0 parks in slum_tenement!)
    if (
      zoneArchetype !== 'slum_tenement' &&
      zoneArchetype !== 'workshop_harbor' &&
      zoneArchetype !== 'commercial_bustling' &&
      kind !== 'dock' &&
      kind !== 'core' &&
      cls.ringRole !== 'palace'
    ) {
      let nearWall = false;
      if (walls.length > 0 && (walls.length <= 1 || cls.ringRole === 'outer')) {
        if (bSafeInnerRSq > 0) {
          const bdx = c[0] - boundaryCache.cx;
          const bdy = c[1] - boundaryCache.cy;
          if (bdx * bdx + bdy * bdy >= bSafeInnerRSq) {
            nearWall = polyCacheWithinDist(c[0], c[1], boundaryCache, nearWallLim);
          }
        } else {
          nearWall = polyCacheWithinDist(c[0], c[1], boundaryCache, nearWallLim);
        }
      }
      const pPark = zoneArchetype === 'noble_wealthy' ? 0.015 : nearWall ? 0.008 : 0.005;
      if (rng.chance(pPark)) kind = 'park';
    }
    // Convert razor-thin unbuildable triangular/wedge slivers (e.g. grazed by curved arterials)
    // into pocket green parks instead of emitting impossible empty commercial/residential blocks.
    if (
      kind !== 'park' &&
      kind !== 'plaza' &&
      kind !== 'farm' &&
      ((area < 120 && computeMinAreaObb(poly).shortExt < 6.2) || area < 85)
    ) {
      kind = 'park';
    }
    const id = `blk-${blocks.length}`;
    const blk: StreetBlockZone = {
      id,
      kind,
      zoneArchetype,
      polygon: closeRing(poly),
      buildings: [],
      courtyard: undefined,
      hasCourtyardGarden: undefined,
    };
    const dn = clamp(dist(c, coreCenter) / Math.max(1, maxRadius), 0, 1);
    if (kind !== 'park' && kind !== 'plaza' && kind !== 'farm') {
      if (zoneArchetype === 'noble_wealthy') {
        const hasGarden = rng.chance(0.42);
        blk.hasCourtyardGarden = hasGarden;
        if (hasGarden) {
          const dIn = clamp(10 / mpu, 1.8, 4.2);
          const inner = insetConvexPolyFast(poly, dIn, 1) ?? insetPolygonByHalfPlanes(poly, dIn);
          if (inner.length >= 3 && Math.abs(signedArea(inner)) >= Math.max(22, area * 0.24)) {
            blk.courtyard = closeRing(ensurePositiveWinding(inner.map(roundPt)));
          }
        }
      } else if (isImperial && zoneArchetype !== 'slum_tenement' && zoneArchetype !== 'workshop_harbor') {
        if (rng.chance(area >= 320 ? 0.16 : 0.08)) {
          const dIn = clamp(10 / mpu, 1.6, 3.6);
          const inner = insetConvexPolyFast(poly, dIn, 1) ?? insetPolygonByHalfPlanes(poly, dIn);
          if (inner.length >= 3 && Math.abs(signedArea(inner)) >= Math.max(12, area * 0.10)) {
            blk.courtyard = closeRing(ensurePositiveWinding(inner.map(roundPt)));
            if (dn > 0.72 && rng.chance(0.28)) {
              blk.hasCourtyardGarden = true;
            }
          }
        }
      } else if (zoneArchetype === 'residential_middle' && dn > 0.78 && rng.chance(0.03)) {
        const dIn = clamp(13 / mpu, 2.2, 4.6);
        const inner = insetConvexPolyFast(poly, dIn, 1) ?? insetPolygonByHalfPlanes(poly, dIn);
        if (inner.length >= 3 && Math.abs(signedArea(inner)) >= Math.max(18, area * 0.16)) {
          blk.courtyard = closeRing(ensurePositiveWinding(inner.map(roundPt)));
          blk.hasCourtyardGarden = true;
        }
      }
    }

    // Vanegas 2012 subdivOBB mid-block mews / imperial hutong extraction: split deep urban blocks
    // (including non-palace royal_civic & imperial wards >= 200u²) into 2 real half-blocks flanking
    // a visible `alley` lane so rowhouses and multi-court compounds eliminate hollow `口` centers.
    let splitByMews = false;
    const minMewsArea = isImperial ? 230 : 220;
    const nearPalaceCore = dist(c, coreCenter) < (isImperial ? 70 : 52) && kind === 'core';
    if (
      mewsAlleysAdded < MAX_MEWS_ALLEYS &&
      kind !== 'park' &&
      kind !== 'plaza' &&
      kind !== 'farm' &&
      zoneArchetype !== 'noble_wealthy' &&
      zoneArchetype !== 'slum_tenement' &&
      !blk.hasCourtyardGarden &&
      !nearPalaceCore &&
      area >= minMewsArea
    ) {
      let contourTangent: Vec2 | undefined;
      if (opts.elevationField) {
        const s = sampleCityElevation(opts.elevationField, c[0], c[1]);
        // `sampleCityElevation().slope` is normalized height gradient `d(norm_h)/du` (~0.001..0.008).
        if (s.slope > 0.0025) {
          contourTangent = [s.contourTangentX, s.contourTangentY];
        }
      }
      const pRes = subdivBlockToParcels(poly, {
        blockId: id,
        zone: zoneArchetype,
        mpu,
        skipMews: false,
        contourTangent,
      });
      const acceptedAlleys = pRes.mewsAlleys
        .map((alley) =>
          isImperial
            ? { ...alley, id: alley.id.replace('st-mews-', 'st-hutong-'), kind: 'alley' as const }
            : { ...alley, kind: 'alley' as const },
        )
        .filter((alley) => {
          if (alley.points.length < 2) return false;
          const a0 = alley.points[0];
          const a1 = alley.points[1];
          if (dist(a0, a1) < 8) return false;
          if (wallIdx.hitsSegBox(a0[0], a0[1], a1[0], a1[1], alley.width * 0.5 + 1.6)) return false;
          if (water.waterCaches.length > 0 && pointInAnyWater((a0[0] + a1[0]) * 0.5, (a0[1] + a1[1]) * 0.5, water.waterCaches, 1.5)) return false;
          return true;
        });
      if (acceptedAlleys.length > 0 && pRes.subBlocks.length >= 2) {
        const minHalfShortU = Math.max(5.8, 22 / mpu);
        const validHalves = pRes.subBlocks
          .map((sb) => stripClosingDuplicate(sb))
          .filter(
            (sb) =>
              sb.length >= 3 &&
              Math.abs(signedArea(sb)) >= Math.max(56, area * 0.16) &&
              computeMinAreaObb(sb).shortExt >= minHalfShortU,
          );
        if (validHalves.length >= 2) {
          for (const alley of acceptedAlleys) {
            if (mewsAlleysAdded >= MAX_MEWS_ALLEYS) break;
            blockStreets.push(alley);
            mewsAlleysAdded += 1;
          }
          validHalves.forEach((halfOpen, hi) => {
            const hId = `${id}-m${hi}`;
            const halfArea = Math.abs(signedArea(halfOpen));
            const halfBlk: StreetBlockZone = {
              id: hId,
              kind,
              zoneArchetype,
              polygon: closeRing(ensurePositiveWinding(halfOpen.map(roundPt))),
              buildings: [],
            };
            blocks.push(halfBlk);
            ringRolesByBlockId.set(hId, cls.ringRole);
            if (zoneArchetype === 'commercial_bustling' && halfArea >= 220 && halfArea <= 2200) {
              commercialSquareCandidates.push({ blk: halfBlk, c: polygonCentroid(halfOpen), area: halfArea });
            }
          });
          splitByMews = true;
        }
      }
    }
    if (!splitByMews) {
      blocks.push(blk);
      ringRolesByBlockId.set(id, cls.ringRole);
      if (kind !== 'park' && kind !== 'plaza' && kind !== 'farm' && zoneArchetype === 'commercial_bustling' && area >= 220 && area <= 2200) {
        commercialSquareCandidates.push({ blk, c, area });
      }
    }
  }

  // Designate 2-4 well-spaced open stone-paved market squares inside commercial_bustling!
  if (commercialSquareCandidates.length >= 3) {
    commercialSquareCandidates.sort((a, b) => b.area - a.area);
    const targetSquares = Math.min(isMega ? 4 : 3, Math.max(2, Math.floor(commercialSquareCandidates.length / 8)));
    const pickedCenters: Vec2[] = [];
    for (const cand of commercialSquareCandidates) {
      if (pickedCenters.length >= targetSquares) break;
      if (pickedCenters.some((p) => dist(p, cand.c) < 75)) continue;
      cand.blk.kind = 'plaza';
      cand.blk.courtyard = undefined;
      cand.blk.hasCourtyardGarden = false;
      pickedCenters.push(cand.c);
    }
  }

  // ---- Connected edge-sharing watercolor farmland patchwork covering ALL 4 exterior flanks (N, S, E, W)
  if (opts.farmland) {
    const outer = walls[0];
    const cityClear = outer ? outer.thickness * 0.5 + (outer.hasMoat ? 28 : 16) : 14;
    const farmObs: ObstacleSeg[] = [];
    riverLike.forEach((wf, wi) => {
      const hws = riverHws[wi];
      pushObstaclePolyline(farmObs, wf.centerline!, (i) => (hws[i] ?? 12) + 3);
    });
    if (water.harborCoastline) {
      pushObstaclePolyline(farmObs, water.harborCoastline, 3, 0, { p: coreCenter, sign: 1 });
    }
    for (const st of l1Streets) {
      if (st.points.length < 2 || st.elevated) continue;
      if (!(st.id.startsWith('st-ext-') || st.id.startsWith('st-rail-ext-'))) continue;
      pushObstaclePolyline(farmObs, st.points, st.width * 0.5 + 0.9, st.width);
    }

    // Build exact edge-sharing radial exterior wedges from padded city ring E out to canvas borders
    // (complement of a convex/star hull is the union of edge wedges — guarantees ALL 4 flanks N/S/E/W are filled!)
    const xMin = 4;
    const yMin = 4;
    const xMax = width - 4;
    const yMax = height - 4;
    const cW = xMax - xMin;
    const cH = yMax - yMin;
    const cPerim = 2 * (cW + cH);
    const rayToBorder = (orig: Vec2, tgt: Vec2): { pt: Vec2; perim: number } => {
      const dx = tgt[0] - orig[0];
      const dy = tgt[1] - orig[1];
      let bestT = Infinity;
      let hitEdge = 0; // 0=top, 1=right, 2=bottom, 3=left
      if (dy < -1e-9) {
        const t = (yMin - orig[1]) / dy;
        if (t > 0 && t < bestT) { bestT = t; hitEdge = 0; }
      }
      if (dx > 1e-9) {
        const t = (xMax - orig[0]) / dx;
        if (t > 0 && t < bestT) { bestT = t; hitEdge = 1; }
      }
      if (dy > 1e-9) {
        const t = (yMax - orig[1]) / dy;
        if (t > 0 && t < bestT) { bestT = t; hitEdge = 2; }
      }
      if (dx < -1e-9) {
        const t = (xMin - orig[0]) / dx;
        if (t > 0 && t < bestT) { bestT = t; hitEdge = 3; }
      }
      const px = clamp(orig[0] + dx * bestT, xMin, xMax);
      const py = clamp(orig[1] + dy * bestT, yMin, yMax);
      const perim =
        hitEdge === 0
          ? px - xMin
          : hitEdge === 1
            ? cW + (py - yMin)
            : hitEdge === 2
              ? cW + cH + (xMax - px)
              : 2 * cW + cH + (yMax - py);
      return { pt: [px, py], perim };
    };
    const borderCorners: Array<{ pt: Vec2; perim: number }> = [
      { pt: [xMax, yMin], perim: cW },
      { pt: [xMax, yMax], perim: cW + cH },
      { pt: [xMin, yMax], perim: 2 * cW + cH },
      { pt: [xMin, yMin], perim: cPerim },
    ];

    let extRing: Vec2[];
    if (isImperial) {
      const bb = computeBBox(boundaryOpen);
      const ex0 = Math.max(xMin + 8, bb[0] - cityClear);
      const ey0 = Math.max(yMin + 8, bb[1] - cityClear);
      const ex1 = Math.min(xMax - 8, bb[2] + cityClear);
      const ey1 = Math.min(yMax - 8, bb[3] + cityClear);
      const ch = Math.min(ex1 - ex0, ey1 - ey0) * 0.05;
      extRing = ensurePositiveWinding([
        [ex0 + ch, ey0],
        [ex1 - ch, ey0],
        [ex1, ey0 + ch],
        [ex1, ey1 - ch],
        [ex1 - ch, ey1],
        [ex0 + ch, ey1],
        [ex0, ey1 - ch],
        [ex0, ey0 + ch],
      ]);
    } else {
      const sampleCount = 16;
      const raw: Vec2[] = [];
      for (let i = 0; i < sampleCount; i += 1) {
        const p = boundaryOpen[Math.floor((i / sampleCount) * boundaryOpen.length)];
        const dx = p[0] - outerCenter[0];
        const dy = p[1] - outerCenter[1];
        const len = Math.max(1e-6, Math.hypot(dx, dy));
        raw.push([
          clamp(p[0] + (dx / len) * (cityClear + 2), xMin + 6, xMax - 6),
          clamp(p[1] + (dy / len) * (cityClear + 2), yMin + 6, yMax - 6),
        ]);
      }
      extRing = ensurePositiveWinding(raw);
    }

    let fwards: Vec2[][] = [];
    for (let i = 0; i < extRing.length; i += 1) {
      const a = extRing[i];
      const b = extRing[(i + 1) % extRing.length];
      const rA = rayToBorder(outerCenter, a);
      const rB = rayToBorder(outerCenter, b);
      const span = (rB.perim - rA.perim + cPerim) % cPerim;
      const cornersInBetween: Array<{ pt: Vec2; off: number }> = [];
      for (const bc of borderCorners) {
        const off = (bc.perim - rA.perim + cPerim) % cPerim;
        if (off > 1e-4 && off < span - 1e-4) cornersInBetween.push({ pt: bc.pt, off });
      }
      cornersInBetween.sort((u, v) => u.off - v.off);
      const wedge = ensurePositiveWinding([
        a,
        rA.pt,
        ...cornersInBetween.map((c) => c.pt),
        rB.pt,
        b,
      ]);
      if (wedge.length >= 3 && Math.abs(signedArea(wedge)) >= 320) fwards.push(wedge);
    }

    for (const wf of riverLike) fwards = applyWardSplitLine(fwards, extendPolyline(wf.centerline!, 12, 12), false);
    if (water.harborCoastline) {
      fwards = applyWardSplitLine(fwards, extendPolyline(water.harborCoastline, 12, 12), false);
    }
    const countryRoads: Vec2[][] = [];
    for (const st of l1Streets) {
      if (!(st.id.startsWith('st-ext-') || st.id.startsWith('st-rail-ext-')) || st.points.length < 2) continue;
      countryRoads.push([roundPt(coreCenter), ...st.points]);
    }
    fwards = applyRadialWardLines(fwards, countryRoads, coreCenter, 40, 0.5);
    const farmEval = createBspCityEval(null, false, false, false, false, false, mpu, coreX, coreY, invMaxRadius, 148);
    const fb = runObstacleBsp(
      fwards,
      farmObs,
      width,
      height,
      {
        orthogonal: false,
        cityEval: farmEval,
        minLeafArea: 420,
        minLeafWidth: 14,
        gridOrigin: coreCenter,
        pitch: 0,
        maxNodes: 20000,
      },
      rng,
    );
    const farms: StreetBlockZone[] = [];
    for (const leaf of fb.leaves) {
      const poly = ensurePositiveWinding(leaf.map(roundPt));
      if (poly.length < 3 || Math.abs(signedArea(poly)) < 420) continue;
      const c = polygonCentroid(poly);
      if (pointInPolyCache(c[0], c[1], boundaryCache)) continue;
      if (pointInAnyWater(c[0], c[1], water.waterCaches, 3)) continue;
      if (outer && minDistToOpenRing(c[0], c[1], boundaryOpen) < cityClear * 0.72) continue;
      farms.push({ id: `farm-${farms.length}`, kind: 'farm', polygon: closeRing(poly), buildings: [] });
    }
    // Sparse gate-cottage hamlets claim the fields hugging each country-road gate
    const taken = new Set<string>();
    if (outer) {
      let subIdx = 0;
      for (const gate of outer.gates) {
        if (gate.kind === 'harbor_gate') continue;
        const near = farms
          .filter((f) => !taken.has(f.id))
          .map((f) => ({ f, d: dist(polygonCentroid(stripClosingDuplicate(f.polygon)), gate.position) }))
          .filter((x) => x.d < 150)
          .sort((a, b) => a.d - b.d)
          .slice(0, 2);
        for (const { f } of near) {
          taken.add(f.id);
          suburbZones.push({
            id: `suburb-${subIdx}`,
            kind: 'residential',
            zoneArchetype: undefined,
            polygon: f.polygon,
            buildings: [],
            courtyard: undefined,
            hasCourtyardGarden: undefined,
          });
          subIdx += 1;
        }
      }
    }
    for (const f of farms) if (!taken.has(f.id)) blocks.push(f);
  }

  return { blocks, blockStreets, suburbZones, ringRolesByBlockId };
}

/* -------------------------------------------------------------------------- */
/* 8. Step 5 — Landmarks Claim Whole Dry Parcels FIRST + Named Streets        */
/* -------------------------------------------------------------------------- */


export function buildMicroContours(
  width: number,
  height: number,
  seed: string,
): StreetMicroContourLevel[] {
  return buildHydrologyAwareMicroContours({ width, height, seed });
}

export function districtKindFromArchetype(
  arch: CityUrbanZoneArchetype,
  morphology: CityMorphology,
): StreetBlockKind {
  switch (arch) {
    case 'royal_civic':
      return 'core';
    case 'commercial_bustling':
      return 'commercial';
    case 'workshop_harbor':
      return morphology === 'crescent_harbor' ? 'dock' : 'workshop';
    case 'noble_wealthy':
    case 'slum_tenement':
    case 'residential_middle':
    default:
      return 'residential';
  }
}

export function buildDistrictLabels(
  config: ResolvedCityConfig,
  coreCenter: Vec2,
  boundaryRing: readonly Vec2[],
  waterCaches: readonly PolyCache[],
  wallSegCaches: readonly WallSegCache[] = [],
  zonePlan: CityZonePlan | null = null,
  blocks: readonly StreetBlockZone[] = [],
): StreetDistrictLabel[] {
  const districtListNames = getDefaultDistrictsForCity(
    config,
    config.settlementKind ?? 'city',
    waterCaches.length > 0,
  );
  const names =
    config.districts.length >= 4
      ? config.districts
      : config.districts.length > 0
        ? [
            ...config.districts,
            ...districtListNames.filter((d) => !config.districts.includes(d)),
          ].slice(0, Math.max(config.districts.length, 6))
        : districtListNames;
  const bc = buildPolyCache(boundaryRing);
  const cx0 = bc.cx;
  const cy0 = bc.cy;
  const rx = (bc.maxX - bc.minX) * 0.34;
  const ry = (bc.maxY - bc.minY) * 0.34;
  const labels: StreetDistrictLabel[] = [];
  const placed: Vec2[] = [];

  type DirRule = { north?: boolean; south?: boolean; east?: boolean; west?: boolean; center?: boolean; coast?: boolean };
  const parseDir = (name: string, idx: number): DirRule => {
    const hasN = /北|玄武/.test(name);
    const hasS = /南|朱雀/.test(name);
    const hasE = /东|青龙/.test(name);
    const hasW = /西|白虎/.test(name);
    const isCenter = idx === 0 || /中心|中枢|皇廷|宫城|中央/.test(name);
    const isCoast = config.morphology === 'crescent_harbor' && /港|海|滨|船|码头/.test(name);
    return {
      north: hasN && !hasS,
      south: hasS && !hasN,
      east: hasE && !hasW,
      west: hasW && !hasE,
      center: isCenter && !hasN && !hasS && !hasE && !hasW,
      coast: isCoast && !hasN,
    };
  };
  const matchesDir = (x: number, y: number, dir: DirRule): boolean => {
    if (dir.north && (y >= cy0 - 14 || y >= coreCenter[1] - 10)) return false;
    if (dir.south && (y <= cy0 + 14 || y <= coreCenter[1] + 10)) return false;
    if (dir.east && (x <= cx0 + 14 || x <= coreCenter[0] + 10)) return false;
    if (dir.west && (x >= cx0 - 14 || x >= coreCenter[0] - 10)) return false;
    return true;
  };
  const targetForDir = (dir: DirRule, idx: number, total: number): Vec2 => {
    if (dir.center) return [coreCenter[0], coreCenter[1]];
    if (dir.coast) {
      const a = Math.PI * 0.5 + (idx % 3 - 1) * 0.38;
      return [cx0 + Math.cos(a) * rx * 0.65, cy0 + Math.sin(a) * ry * 0.65];
    }
    if (dir.north || dir.south || dir.east || dir.west) {
      let dx = dir.east ? 0.65 : dir.west ? -0.65 : Math.cos(idx * 1.9) * 0.28;
      let dy = dir.south ? 0.68 : dir.north ? -0.68 : Math.sin(idx * 1.9) * 0.28;
      const len = Math.max(1e-6, Math.hypot(dx, dy));
      const scale = dir.north && dir.south ? 0 : 0.72;
      dx = (dx / len) * scale;
      dy = (dy / len) * scale;
      return [cx0 + dx * rx, cy0 + dy * ry];
    }
    const a = ((idx - 1) / Math.max(1, total - 1)) * Math.PI * 2 - Math.PI * 0.45;
    const rad = idx % 2 === 1 ? 0.56 : 0.84;
    return [cx0 + Math.cos(a) * rx * rad, cy0 + Math.sin(a) * ry * rad];
  };

  // Sampled block centroids grouped by zonePlan seed & archetype so district names sit directly over their matching zone!
  const urbanBlocks: Array<{ blk: StreetBlockZone; c: Vec2; seedId?: string }> = [];
  const sampleStride = blocks.length > 320 ? Math.max(1, Math.floor(blocks.length / 260)) : 1;
  for (let bi = 0; bi < blocks.length; bi += sampleStride) {
    const b = blocks[bi];
    const poly = b.polygon;
    let pn = poly.length;
    if (b.kind === 'farm' || pn < 3) continue;
    if (Math.abs(poly[0][0] - poly[pn - 1][0]) < 1e-6 && Math.abs(poly[0][1] - poly[pn - 1][1]) < 1e-6) pn -= 1;
    if (pn < 3) continue;
    let sx = 0;
    let sy = 0;
    for (let k = 0; k < pn; k += 1) {
      sx += poly[k][0];
      sy += poly[k][1];
    }
    urbanBlocks.push({ blk: b, c: [sx / pn, sy / pn] });
  }

  const findDryLand = (startX: number, startY: number, dir: DirRule): Vec2 => {
    const hasDir = Boolean(dir.north || dir.south || dir.east || dir.west);
    const isClean = (x: number, y: number, wMargin: number, wallMargin: number, minPeer: number, enforceDir: boolean): boolean => {
      if (!pointInPolyCache(x, y, bc)) return false;
      if (wallMargin > 0 && minDistToOpenRing(x, y, bc.open) < Math.max(16, wallMargin + 10)) return false;
      if (enforceDir && !matchesDir(x, y, dir)) return false;
      if (pointInAnyWater(x, y, waterCaches, wMargin)) return false;
      if (wallMargin > 0 && pointNearWallBuffer(x, y, wallSegCaches, wallMargin)) return false;
      if (minPeer > 0 && placed.some((p) => Math.hypot(p[0] - x, p[1] - y) < minPeer)) return false;
      return true;
    };
    if (isClean(startX, startY, 22, 6, 56, hasDir)) return [startX, startY];
    const dirPasses = hasDir ? [true, false] : [false];
    for (const enforceDir of dirPasses) {
      for (const [wM, wlM, peer] of [
        [22, 6, 52],
        [14, 0, 40],
        [6, 0, 20],
        [1, 0, 0],
      ] as Array<[number, number, number]>) {
        for (const rad of [20, 42, 68, 98, 134, 176, 224, 280]) {
          for (let d = 0; d < 16; d += 1) {
            const ang = (d / 16) * Math.PI * 2;
            const cx = startX + Math.cos(ang) * rad;
            const cy = startY + Math.sin(ang) * rad;
            if (isClean(cx, cy, wM, wlM, peer, enforceDir)) return [cx, cy];
          }
        }
      }
    }
    return [clamp(startX, bc.minX + 18, bc.maxX - 18), clamp(startY, bc.minY + 18, bc.maxY - 18)];
  };

  const count = Math.min(names.length, 9);
  for (let i = 0; i < count; i += 1) {
    const name = names[i];
    const arch: CityUrbanZoneArchetype =
      config.districtZones[name] ?? inferUrbanZoneArchetype(name);
    const dir = parseDir(name, i);
    let [px, py] = targetForDir(dir, i, count);

    // Sync label start position to its actual ZonePlan block cluster centroid!
    if (zonePlan) {
      const seed =
        zonePlan.seeds.find((s) => s.name === name) ??
        zonePlan.seeds.find((s) => s.archetype === arch && matchesDir(s.center[0], s.center[1], dir)) ??
        zonePlan.seeds.find((s) => s.archetype === arch);
      if (seed) {
        let sx = 0;
        let sy = 0;
        let matchCount = 0;
        for (let ui = 0; ui < urbanBlocks.length; ui += 1) {
          const u = urbanBlocks[ui];
          if (u.blk.zoneArchetype !== arch || !matchesDir(u.c[0], u.c[1], dir)) continue;
          if (u.seedId === undefined) u.seedId = zonePlan.resolveZoneAt(u.c[0], u.c[1]).seedId;
          if (u.seedId === seed.id) {
            sx += u.c[0];
            sy += u.c[1];
            matchCount += 1;
          }
        }
        if (matchCount > 0) {
          px = sx / matchCount;
          py = sy / matchCount;
        } else if (matchesDir(seed.center[0], seed.center[1], dir)) {
          px = seed.center[0];
          py = seed.center[1];
        }
      }
    }

    const dryPt = findDryLand(px, py, dir);
    placed.push(dryPt);
    labels.push({
      name,
      position: roundPt(dryPt),
      kind: districtKindFromArchetype(arch, config.morphology),
      zoneArchetype: arch,
    });
  }
  return labels;
}

/* -------------------------------------------------------------------------- */
/* 10. Rural Village & Full Morphology City Builders                          */
/* -------------------------------------------------------------------------- */
