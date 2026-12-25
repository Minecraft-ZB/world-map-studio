/**
 * World Map Studio — Organic City Engine: Step 2b — Micro-Terrain Elevation Field, 6-Archetype Urban Zoning & District Labels
 * (`src/generators/city/zoningAndDistricts.ts`)
 *
 * Pure TypeScript — ZERO React, ZERO DOM, ZERO browser globals.
 */

import type {
  CityMorphology,
  CityUrbanZoneArchetype,
  StreetBlockKind,
  StreetBlockZone,
  StreetDistrictLabel,
  StreetMicroContourLevel,
  StreetSegment,
  StreetWallRing,
} from '../../schema/engine-contract';
import { DEFAULT_COORDINATE_HEIGHT, DEFAULT_COORDINATE_WIDTH, type Vec2 } from '../../schema/types';
import { clamp } from '../../engine/geometry';
import { createSimplex2D, fbm2D } from '../../engine/noise';
import { inferUrbanZoneArchetype } from '../cityBlueprintParser';
import {
  DEFAULT_DISTRICTS_BY_MORPH,
  FastXoshiroPrng,
  FORTRESS_DISTRICTS,
  r2,
  type ResolvedCityConfig,
  roundPt,
  sanitizeDryDistrictNames,
} from './shared';
import {
  buildPolyCache,
  minDistToOpenRing,
  minDistToPolylineXY,
  pointInPolyCache,
  pointToSegDistSq,
  type PolyCache,
} from './geometry';
import { pointInAnyWater, pointNearWallBuffer, type WallSegCache } from './polylineOps';
import type { WaterBuildResult } from './hydrology';

/* -------------------------------------------------------------------------- */
/* 5a. Shared Deterministic Micro-Terrain Elevation Field                     */
/* -------------------------------------------------------------------------- */
export interface MicroTerrainField {
  width: number;
  height: number;
  cols: number;
  rows: number;
  rawField: Float64Array;
  sampleMeters(x: number, y: number): number;
}

function rawNoiseToElevationMeters(v: number): number {
  // Exact monotonic piecewise-linear fit through buildMicroContours iso levels:
  //   -0.25 -> 15m, -0.05 -> 30m, +0.14 -> 45m, +0.32 -> 60m
  let m: number;
  if (v <= -0.25) {
    m = 15 + (v + 0.25) * 75;
  } else if (v <= -0.05) {
    m = 15 + ((v + 0.25) / 0.2) * 15;
  } else if (v <= 0.14) {
    m = 30 + ((v + 0.05) / 0.19) * 15;
  } else if (v <= 0.32) {
    m = 45 + ((v - 0.14) / 0.18) * 15;
  } else {
    m = 60 + (v - 0.32) * 80;
  }
  return clamp(m, 2, 95);
}

interface MicroTerrainTopoOpts {
  hub: Vec2;
  rx: number;
  ry: number;
  amp: number;
  outerTaper: number;
}

export function createMicroTerrainField(
  width: number,
  height: number,
  seed: string,
  topo?: MicroTerrainTopoOpts,
): MicroTerrainField {
  const noise = createSimplex2D(FastXoshiroPrng.fromSeed(`${seed}:micro-contours`));
  const cols = 20;
  const rows = 12;
  const dx = width / cols;
  const dy = height / rows;
  const rawField = new Float64Array((cols + 1) * (rows + 1));
  const noiseScale = topo ? 0.88 : 1.0;
  const invRxSq = topo ? 1 / Math.max(1, (topo.rx * 0.52) * (topo.rx * 0.52)) : 0;
  const invRySq = topo ? 1 / Math.max(1, (topo.ry * 0.52) * (topo.ry * 0.52)) : 0;
  const invRx = topo ? 1 / Math.max(1, topo.rx) : 0;
  const invRy = topo ? 1 / Math.max(1, topo.ry) : 0;
  for (let r = 0; r <= rows; r += 1) {
    const py = r * dy;
    const ny = py / height;
    for (let c = 0; c <= cols; c += 1) {
      const px = c * dx;
      const nx = px / width;
      let val =
        fbm2D(noise, nx, ny, {
          octaves: 3,
          lacunarity: 2.0,
          gain: 0.5,
          scale: 2.8,
        }) * noiseScale;
      if (topo) {
        const dxh = px - topo.hub[0];
        const dyh = py - topo.hub[1];
        const acropolis = topo.amp * Math.exp(-(dxh * dxh * invRxSq + dyh * dyh * invRySq));
        const dn = Math.hypot(dxh * invRx, dyh * invRy);
        const outerDrop = topo.outerTaper * clamp((dn - 0.56) / 0.44, 0, 1);
        val += acropolis - outerDrop;
      }
      rawField[r * (cols + 1) + c] = val;
    }
  }
  const invW = cols / Math.max(1, width);
  const invH = rows / Math.max(1, height);
  const stride = cols + 1;
  const sampleMeters = (x: number, y: number): number => {
    const gx = clamp(x * invW, 0, cols - 1e-6);
    const gy = clamp(y * invH, 0, rows - 1e-6);
    const c0 = gx | 0;
    const r0 = gy | 0;
    const fx = gx - c0;
    const fy = gy - r0;
    const off0 = r0 * stride + c0;
    const off1 = off0 + stride;
    const v00 = rawField[off0];
    const v10 = rawField[off0 + 1];
    const v01 = rawField[off1];
    const v11 = rawField[off1 + 1];
    const vTop = v00 + (v10 - v00) * fx;
    const vBot = v01 + (v11 - v01) * fx;
    return rawNoiseToElevationMeters(vTop + (vBot - vTop) * fy);
  };
  return { width, height, cols, rows, rawField, sampleMeters };
}

/* -------------------------------------------------------------------------- */
/* 5b. Step 2b — Contiguous 6-Archetype Urban Zone Spatial Planner            */
/* -------------------------------------------------------------------------- */
interface CityZoneSeed {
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

const ZONE_ARCH_CODE_ROYAL = 0;

const ZONE_ARCH_CODE_NOBLE = 1;

const ZONE_ARCH_CODE_COMM = 2;

const ZONE_ARCH_CODE_WORK = 3;

const ZONE_ARCH_CODE_SLUM = 4;

const ZONE_ARCH_CODE_RES = 5;

function zoneArchToCode(a: CityUrbanZoneArchetype): number {
  switch (a) {
    case 'royal_civic':
      return ZONE_ARCH_CODE_ROYAL;
    case 'noble_wealthy':
      return ZONE_ARCH_CODE_NOBLE;
    case 'commercial_bustling':
      return ZONE_ARCH_CODE_COMM;
    case 'workshop_harbor':
      return ZONE_ARCH_CODE_WORK;
    case 'slum_tenement':
      return ZONE_ARCH_CODE_SLUM;
    case 'residential_middle':
    default:
      return ZONE_ARCH_CODE_RES;
  }
}

export interface ZoneResolveState {
  palaceWall: PolyCache | null;
  innerWall: PolyCache | null;
  isHarbor: boolean;
  harborCoast: readonly Vec2[] | undefined;
  harborMinX: number;
  harborMaxX: number;
  harborMinY: number;
  harborMaxY: number;
  harborSeaEdge: 'north' | 'east' | 'south' | 'west';
  cx0: number;
  cy0: number;
  rx: number;
  ry: number;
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
  seedInvW: Float64Array;
  seedInvWSq: Float64Array;
  seedBank: Int8Array;
  seedIsRoyal: Uint8Array;
  seedIsOuterOnly: Uint8Array;
  seedArchCode: Uint8Array;
  seedResults: Array<{ archetype: CityUrbanZoneArchetype; seedId: string; districtName?: string }>;
  royalResult: { archetype: CityUrbanZoneArchetype; seedId: string; districtName?: string };
  cmResult: { archetype: CityUrbanZoneArchetype; seedId: string; districtName?: string } | null;
  wsResult: { archetype: CityUrbanZoneArchetype; seedId: string; districtName?: string } | null;
  /** Precomputed O(1) bilinear terrain elevation & L1-arterial/bridge distance LUTs. */
  hasGeoLuts: boolean;
  lutCols: number;
  lutRows: number;
  lutInvW: number;
  lutInvH: number;
  elevLut: Float32Array | null;
  artDistLut: Float32Array | null;
  meanElevM: number;
  invStdElevM: number;
}

function sampleZoneLut(
  lut: Float32Array,
  cols: number,
  rows: number,
  invW: number,
  invH: number,
  x: number,
  y: number,
): number {
  const gx = clamp(x * invW, 0, cols - 1e-6);
  const gy = clamp(y * invH, 0, rows - 1e-6);
  const c0 = gx | 0;
  const r0 = gy | 0;
  const fx = gx - c0;
  const fy = gy - r0;
  const stride = cols + 1;
  const off0 = r0 * stride + c0;
  const off1 = off0 + stride;
  const vTop = lut[off0] + (lut[off0 + 1] - lut[off0]) * fx;
  const vBot = lut[off1] + (lut[off1 + 1] - lut[off1]) * fx;
  return vTop + (vBot - vTop) * fy;
}

function zoneRiverBankSign(z: ZoneResolveState, x: number, y: number): number {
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

  if (
    z.isHarbor &&
    z.harborCoast &&
    z.harborCoast.length >= 2 &&
    x >= z.harborMinX - 46 &&
    x <= z.harborMaxX + 46 &&
    y >= z.harborMinY - 46 &&
    y <= z.harborMaxY + 46
  ) {
    const dCoast = minDistToPolylineXY(x, y, z.harborCoast);
    if (dCoast < 46) {
      const isVert = z.harborSeaEdge === 'east' || z.harborSeaEdge === 'west';
      const nearMid = isVert ? Math.abs(y - z.cy0) < z.ry * 0.36 : Math.abs(x - z.cx0) < z.rx * 0.36;
      if (z.cmResult && nearMid) {
        if (!z.hasGeoLuts || !z.artDistLut) return z.cmResult;
        const coastArtD = sampleZoneLut(z.artDistLut, z.lutCols, z.lutRows, z.lutInvW, z.lutInvH, x, y);
        if (coastArtD <= 58) return z.cmResult;
      }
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

  // Sample precomputed elevation & L1-arterial/bridge proximity in O(1)
  let elevNorm = 0;
  let hasElev = false;
  let artD = 999;
  let hasArt = false;
  if (z.hasGeoLuts) {
    if (z.elevLut) {
      const em = sampleZoneLut(z.elevLut, z.lutCols, z.lutRows, z.lutInvW, z.lutInvH, x, y);
      elevNorm = clamp((em - z.meanElevM) * z.invStdElevM, -2.2, 2.2);
      hasElev = true;
    }
    if (z.artDistLut) {
      artD = sampleZoneLut(z.artDistLut, z.lutCols, z.lutRows, z.lutInvW, z.lutInvH, x, y);
      hasArt = true;
    }
  }

  const nSeeds = z.nSeeds;
  const seedCx = z.seedCx;
  const seedCy = z.seedCy;
  const seedInvW = z.seedInvW;
  const seedBank = z.seedBank;
  const seedIsRoyal = z.seedIsRoyal;
  const seedIsOuterOnly = z.seedIsOuterOnly;
  const seedArchCode = z.seedArchCode;
  const riverHoriz = z.riverHoriz;
  let bestIdx = 0;
  let bestScore = Infinity;

  // Area-preserving physical terrain + L1-arterial/bridge scoring adjustments (lower score wins!).
  // Moderate +/-14..16u base gradient + gentle one-sided hilltop slum guard keep noble on hills & slums
  // in lowlands across 100% of seeds WITHOUT shrinking noble estates or slum L4 capillary lanes!
  const slumHillPenalty = hasElev && elevNorm > 0.45 ? (elevNorm - 0.45) * 32 : 0;
  const nobleBias = hasElev ? -elevNorm * 14 + 16 : 0;
  const slumBias = hasElev ? elevNorm * 16 + 4 + slumHillPenalty : 0;
  const dnLocal = Math.hypot((x - z.cx0) / Math.max(1, z.rx), (y - z.cy0) / Math.max(1, z.ry));
  const royalBias = !z.palaceWall && dnLocal > 0.28 ? (dnLocal - 0.28) * 200 : 0;
  const outerCommPenalty = dnLocal > 0.72 ? (dnLocal - 0.72) * 58 : 0;
  const commBias = hasArt
    ? (artD <= 32 ? -(32 - artD) * 1.55 : artD > 44 ? (artD - 44) * 0.95 : 0) + outerCommPenalty
    : 0;
  const resBias = hasArt ? (artD < 20 ? (20 - artD) * 0.55 : 0) : 0;

  for (let i = 0; i < nSeeds; i += 1) {
    if (outsidePalMax && seedIsRoyal[i] === 1) continue;
    const isOuterOnly = seedIsOuterOnly[i] === 1;
    if (isOuterOnly && inCoreState === 1) continue;
    const crossBank = riverHoriz && ptBank !== 0 && seedBank[i] !== 0 && seedBank[i] !== ptBank;
    const ddx = wx - seedCx[i];
    const ddy = wy - seedCy[i];
    let score = Math.sqrt(ddx * ddx + ddy * ddy) * seedInvW[i];
    if (crossBank) score += 145;
    const ac = seedArchCode[i];
    if (ac === ZONE_ARCH_CODE_ROYAL) score += royalBias;
    else if (ac === ZONE_ARCH_CODE_NOBLE) score += nobleBias;
    else if (ac === ZONE_ARCH_CODE_SLUM) score += slumBias;
    else if (ac === ZONE_ARCH_CODE_COMM) score += commBias;
    else if (ac === ZONE_ARCH_CODE_RES) score += resBias;
    if (score >= bestScore) continue;
    if (isOuterOnly && inCoreState === -1) {
      const isIn =
        z.innerWall !== null
          ? pointInPolyCache(x, y, z.innerWall)
          : (x - z.hubX0) * (x - z.hubX0) + (y - z.hubY0) * (y - z.hubY0) < z.hubCoreRadSq;
      inCoreState = isIn ? 1 : 0;
      if (isIn) continue;
    }
    bestScore = score;
    bestIdx = i;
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
  microTerrain?: MicroTerrainField | null,
  l1Streets?: readonly StreetSegment[],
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

  // Build fast O(1) bilinear terrain elevation & L1-arterial/bridge proximity LUTs
  const lutCols = 40;
  const lutRows = 25;
  const lutW = microTerrain ? microTerrain.width : Math.max(DEFAULT_COORDINATE_WIDTH, bc.maxX + 40);
  const lutH = microTerrain ? microTerrain.height : Math.max(DEFAULT_COORDINATE_HEIGHT, bc.maxY + 40);
  const lutInvW = lutCols / Math.max(1, lutW);
  const lutInvH = lutRows / Math.max(1, lutH);
  const lutStride = lutCols + 1;
  let elevLut: Float32Array | null = null;
  let meanElevM = 35;
  let invStdElevM = 1 / 12;
  if (microTerrain) {
    elevLut = new Float32Array(lutStride * (lutRows + 1));
    let sumE = 0;
    let sumE2 = 0;
    let cntE = 0;
    for (let r = 0; r <= lutRows; r += 1) {
      const py = (r / lutRows) * lutH;
      for (let c = 0; c <= lutCols; c += 1) {
        const px = (c / lutCols) * lutW;
        const em = microTerrain.sampleMeters(px, py);
        elevLut[r * lutStride + c] = em;
        if (
          pointInPolyCache(px, py, bc) &&
          !pointInAnyWater(px, py, water.waterCaches, 8) &&
          (!palaceWall || !pointInPolyCache(px, py, palaceWall))
        ) {
          sumE += em;
          sumE2 += em * em;
          cntE += 1;
        }
      }
    }
    if (cntE >= 4) {
      meanElevM = sumE / cntE;
      const variance = Math.max(0, sumE2 / cntE - meanElevM * meanElevM);
      invStdElevM = 1 / Math.max(5.5, Math.sqrt(variance));
    }
  }

  const artSegs: Array<[Vec2, Vec2]> = [];
  if (l1Streets && l1Streets.length > 0) {
    for (let i = 0; i < l1Streets.length; i += 1) {
      const st = l1Streets[i];
      if (st.kind !== 'arterial' || st.points.length < 2) continue;
      for (let k = 1; k < st.points.length; k += 1) {
        artSegs.push([st.points[k - 1], st.points[k]]);
      }
    }
  }
  const bridgePts: Vec2[] = [];
  for (let i = 0; i < water.waterFeatures.length; i += 1) {
    const brs = water.waterFeatures[i].bridges;
    if (!brs) continue;
    for (let j = 0; j < brs.length; j += 1) {
      bridgePts.push(brs[j].position);
    }
  }
  let artDistLut: Float32Array | null = null;
  if (artSegs.length > 0 || bridgePts.length > 0) {
    artDistLut = new Float32Array(lutStride * (lutRows + 1));
    for (let r = 0; r <= lutRows; r += 1) {
      const py = (r / lutRows) * lutH;
      for (let c = 0; c <= lutCols; c += 1) {
        const px = (c / lutCols) * lutW;
        let bestSq = Infinity;
        for (let i = 0; i < artSegs.length; i += 1) {
          const a = artSegs[i][0];
          const b = artSegs[i][1];
          const dSq = pointToSegDistSq(px, py, a[0], a[1], b[0], b[1]);
          if (dSq < bestSq) bestSq = dSq;
        }
        for (let i = 0; i < bridgePts.length; i += 1) {
          const dx = px - bridgePts[i][0];
          const dy = py - bridgePts[i][1];
          const dSq = dx * dx + dy * dy;
          if (dSq < bestSq) bestSq = dSq;
        }
        artDistLut[r * lutStride + c] = Math.sqrt(bestSq);
      }
    }
  }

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

  const hasOpenWater = water.waterCaches.length > 0;
  const rawDistrictList =
    config.districts.length >= 4
      ? config.districts
      : config.isFortress
        ? FORTRESS_DISTRICTS
        : DEFAULT_DISTRICTS_BY_MORPH[config.morphology];
  const districtList = sanitizeDryDistrictNames(rawDistrictList, hasOpenWater, config.districts.length >= 4);

  const seeds: CityZoneSeed[] = [];
  const usedArchetypes = new Set<CityUrbanZoneArchetype>();
  const isHarbor = water.harborPoly !== undefined;
  const seaDir = water.harborSeaDir ?? [0, 1];
  const seaEdge = water.harborSeaEdge ?? 'south';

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

    // Terrain + arterial-aware dry candidate selector inside the valid zone envelope
    // (runs a relaxed secondary pass when strict wall/plinth margins leave a directional hemisphere empty!)
    const pickOptimalDryCandidate = (
      scorer: (px: number, py: number, elevM: number, artD: number) => number,
      requireOuter: boolean,
    ): Vec2 | null => {
      if (!elevLut && !artDistLut) return null;
      const stepX = Math.max(20, (bc.maxX - bc.minX) / 16);
      const stepY = Math.max(18, (bc.maxY - bc.minY) / 12);
      const coreR = Math.min(rx, ry) * 0.48;
      const strictWallClear = Math.max(46, Math.min(rx, ry) * 0.16);
      const strictMaxRadial = Math.max(rx, ry) * 0.84;
      const citadelPlinthR =
        config.citadelPlinthRatio && config.citadelPlinthRatio > 0.3
          ? Math.min(rx, ry) * (config.citadelPlinthRatio + 0.03)
          : 0;
      const citadelShiftY0 =
        citadelPlinthR > 0
          ? -Math.min(ry * 0.19, Math.max(0, (1.0 - (config.citadelPlinthRatio ?? 0.68) - 0.05) * ry))
          : 0;
      const runPass = (relaxed: boolean): Vec2 | null => {
        let bestPt: Vec2 | null = null;
        let bestSc = -Infinity;
        const minWallClear = relaxed ? 20 : strictWallClear;
        const maxRadial = relaxed ? Infinity : strictMaxRadial;
        const padEdge = relaxed ? 18 : 34;
        const usePlinth = !relaxed && citadelPlinthR > 0;
        for (let py = bc.minY + padEdge; py <= bc.maxY - padEdge; py += stepY) {
          if (dirN && py >= cy0 - 16) continue;
          if (dirS && py <= cy0 + 16) continue;
          for (let px = bc.minX + padEdge; px <= bc.maxX - padEdge; px += stepX) {
            if (dirE && px <= cx0 + 16) continue;
            if (dirW && px >= cx0 - 16) continue;
            if (!pointInPolyCache(px, py, bc)) continue;
            if (minDistToOpenRing(px, py, bc.open) < minWallClear) continue;
            if (Math.hypot(px - cx0, py - cy0) > maxRadial) continue;
            if (pointInAnyWater(px, py, water.waterCaches, relaxed ? 16 : 22)) continue;
            if (palaceWall && pointInPolyCache(px, py, palaceWall)) continue;
            if (usePlinth && Math.hypot(px - cx0, py - (cy0 + citadelShiftY0)) < citadelPlinthR) continue;
            if (requireOuter) {
              const inInner = innerWall
                ? pointInPolyCache(px, py, innerWall)
                : Math.hypot(px - hubPt[0], py - hubPt[1]) < coreR;
              if (inInner) continue;
            }
            const em = elevLut ? sampleZoneLut(elevLut, lutCols, lutRows, lutInvW, lutInvH, px, py) : meanElevM;
            const ad = artDistLut ? sampleZoneLut(artDistLut, lutCols, lutRows, lutInvW, lutInvH, px, py) : 60;
            const sc = scorer(px, py, em, ad);
            if (sc > bestSc) {
              bestSc = sc;
              bestPt = [r2(px), r2(py)];
            }
          }
        }
        return bestPt;
      };
      return runPass(false) ?? runPass(true);
    };

    // 1. Explicit directional overrides first (strictly preserves 东/西/南/北 semantics, refined by terrain/arterials!)
    if (dirN || dirS || dirE || dirW) {
      if (arch === 'noble_wealthy' && elevLut) {
        const opt = pickOptimalDryCandidate((_px, _py, em) => em, true);
        if (opt) return opt;
      } else if (arch === 'slum_tenement' && elevLut) {
        const opt = pickOptimalDryCandidate(
          (px, py, em, ad) => -em * 4.2 + Math.min(ad, 90) * 0.14 + Math.hypot(px - cx0, py - cy0) * 0.03,
          true,
        );
        if (opt) return opt;
      } else if (arch === 'commercial_bustling' && artDistLut) {
        const opt = pickOptimalDryCandidate(
          (px, py, _em, ad) => -ad * 3.6 - Math.hypot(px - hubPt[0], py - hubPt[1]) * 0.06,
          false,
        );
        if (opt) return opt;
      }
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

    // 2. Archetype natural urban geography driven by micro-elevation + L1 arterials/bridges + water
    switch (arch) {
      case 'royal_civic':
        return snapDryInside(hubPt[0], hubPt[1]);
      case 'noble_wealthy': {
        const prefX = cx0 + (isHarbor ? 0.68 : -0.62) * rx;
        const prefY = cy0 - (isHarbor ? 0.48 : 0.52) * ry;
        const opt = pickOptimalDryCandidate(
          (px, py, em) => em * 3.2 - Math.hypot(px - prefX, py - prefY) * 0.035,
          true,
        );
        if (opt) return opt;
        return snapDryInside(prefX, prefY);
      }
      case 'commercial_bustling': {
        const opt = pickOptimalDryCandidate(
          (px, py, _em, ad) => {
            const dCore = Math.hypot(px - hubPt[0], py - hubPt[1]);
            const ringBonus = -Math.abs(dCore - Math.min(rx, ry) * 0.56) * 0.12;
            return -ad * 3.0 + ringBonus;
          },
          false,
        );
        if (opt) return opt;
        return snapDryInside(
          cx0 + (isHarbor ? 0.04 : 0.54) * rx,
          cy0 + (isHarbor ? 0.04 : riverHoriz ? -0.04 : 0.06) * ry,
        );
      }
      case 'workshop_harbor':
        if (isHarbor && water.harborCoastline && water.harborCoastline.length > 4) {
          const midCoast = water.harborCoastline[Math.floor(water.harborCoastline.length * 0.32)];
          return snapDryInside(midCoast[0] - seaDir[0] * 42, midCoast[1] - seaDir[1] * 42);
        }
        if (riverHoriz) {
          const wx = cx0 - rx * 0.36;
          const sy = Math.min(cy0 + ry * 0.72, riverYAt(wx) + 42);
          return snapDryInside(wx, sy);
        }
        return snapDryInside(cx0 - rx * 0.60, cy0 + ry * 0.12);
      case 'slum_tenement': {
        const prefX = cx0 + (isHarbor ? -0.64 : 0.44) * rx;
        const prefY = cy0 + (isHarbor ? 0.16 : 0.64) * ry;
        const opt = pickOptimalDryCandidate(
          (px, py, em, ad) => {
            const wallD = minDistToOpenRing(px, py, bc.open);
            const rimPenalty = wallD < 72 ? -(72 - wallD) * 0.65 : 0;
            return -em * 3.6 + Math.min(ad, 90) * 0.18 + rimPenalty - Math.hypot(px - prefX, py - prefY) * 0.02;
          },
          true,
        );
        if (opt) return opt;
        return snapDryInside(prefX, prefY);
      }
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
        const sx0 = cx0 + slot[0] * rx;
        const sy0 = cy0 + slot[1] * ry;
        const opt = pickOptimalDryCandidate(
          (px, py, _em, ad) => Math.min(ad, 72) * 0.45 - Math.hypot(px - sx0, py - sy0) * 0.35,
          false,
        );
        if (opt) return opt;
        return snapDryInside(sx0, sy0);
      }
    }
  };

  const weightByArch: Record<CityUrbanZoneArchetype, number> = {
    royal_civic: 1.04,
    noble_wealthy: isHarbor ? 1.02 : 0.90,
    commercial_bustling: 1.10,
    workshop_harbor: 1.04,
    slum_tenement: isHarbor ? 0.50 : 0.62,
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
    let arch: CityUrbanZoneArchetype =
      config.districtZones[name] ?? inferUrbanZoneArchetype(name);
    if (config.isFortress && arch === 'noble_wealthy') {
      arch = 'royal_civic';
    }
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

  // Ensure every non-village city naturally exhibits all major urban archetypes (fortresses omit noble_wealthy villas!)
  const requiredArchetypes: CityUrbanZoneArchetype[] = config.isFortress
    ? [
        'royal_civic',
        'commercial_bustling',
        'workshop_harbor',
        'slum_tenement',
        'residential_middle',
      ]
    : [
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
  // On horizontal river cities, ensure BOTH riverbanks include middle residential fabric alongside noble/slum/workshop zones
  // so neither bank is monopolized by royal_civic or noble_wealthy estates when directional districts cluster on one bank.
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
  if (riverHoriz && !seeds.some((s) => s.archetype === 'residential_middle' && s.bankSign === -1)) {
    const nx = cx0 - rx * 0.16;
    const ny = Math.max(cy0 - ry * 0.68, riverYAt(nx) - 52);
    const nc = snapDryInside(nx, ny);
    seeds.push({
      id: 'zseed-bg-res-north',
      archetype: 'residential_middle',
      center: nc,
      weight: 1.06,
      bankSign: bankSignAt(nc[0], nc[1]),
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
  const palMaxRad = palaceWall ? Math.max(rx, ry) * 0.56 : Math.max(rx, ry) * 0.44;
  const palMaxDistSq = palMaxRad * palMaxRad;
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
  const seedArchCode = new Uint8Array(nSeeds);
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
    seedArchCode[i] = zoneArchToCode(s.archetype);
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
  const checkPalMask = hasMultiSeeds && !config.isFortress;
  const palCx = palaceWall ? palaceWall.cx : hubPt[0];
  const palCy = palaceWall ? palaceWall.cy : hubPt[1];
  const hubX0 = hubPt[0];
  const hubY0 = hubPt[1];

  let harborMinX = Infinity;
  let harborMaxX = -Infinity;
  let harborMinY = Infinity;
  let harborMaxY = -Infinity;
  if (harborCoast && harborCoast.length > 0) {
    for (let i = 0; i < harborCoast.length; i += 1) {
      const hx = harborCoast[i][0];
      const hy = harborCoast[i][1];
      if (hx < harborMinX) harborMinX = hx;
      if (hx > harborMaxX) harborMaxX = hx;
      if (hy < harborMinY) harborMinY = hy;
      if (hy > harborMaxY) harborMaxY = hy;
    }
  }
  const zoneState: ZoneResolveState = {
    palaceWall,
    innerWall,
    isHarbor,
    harborCoast,
    harborMinX,
    harborMaxX,
    harborMinY,
    harborMaxY,
    harborSeaEdge: seaEdge,
    cx0,
    cy0,
    rx,
    ry,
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
    seedInvW,
    seedInvWSq,
    seedBank,
    seedIsRoyal,
    seedIsOuterOnly,
    seedArchCode,
    seedResults,
    royalResult,
    cmResult,
    wsResult,
    hasGeoLuts: Boolean(elevLut || artDistLut),
    lutCols,
    lutRows,
    lutInvW,
    lutInvH,
    elevLut,
    artDistLut,
    meanElevM,
    invStdElevM,
  };
  const resolveZoneAt = (
    x: number,
    y: number,
  ): { archetype: CityUrbanZoneArchetype; seedId: string; districtName?: string } => resolveZoneAtState(zoneState, x, y);

  return { seeds, state: zoneState, resolveZoneAt };
}

export function buildMicroContours(
  width: number,
  height: number,
  seed: string,
  precomputed?: MicroTerrainField,
): StreetMicroContourLevel[] {
  // Smooth marching-squares elevation contours sharing the exact MicroTerrainField noise
  const terrain = precomputed ?? createMicroTerrainField(width, height, seed);
  const cols = terrain.cols;
  const rows = terrain.rows;
  const dx = width / cols;
  const dy = height / rows;
  const field = terrain.rawField;

  const thresholds = [-0.25, -0.05, 0.14, 0.32];
  const levels: StreetMicroContourLevel[] = [];

  for (let li = 0; li < thresholds.length; li += 1) {
    const iso = thresholds[li];
    const polylines: Vec2[][] = [];
    for (let r = 0; r < rows; r += 1) {
      const r0Off = r * (cols + 1);
      const r1Off = (r + 1) * (cols + 1);
      const y0 = r * dy;
      const y1 = y0 + dy;
      for (let c = 0; c < cols; c += 1) {
        const v0 = field[r0Off + c];
        const v1 = field[r0Off + c + 1];
        const v2 = field[r1Off + c + 1];
        const v3 = field[r1Off + c];
        const b0 = v0 >= iso;
        const b1 = v1 >= iso;
        const b2 = v2 >= iso;
        const b3 = v3 >= iso;
        if (b0 === b1 && b1 === b2 && b2 === b3) continue;
        const x0 = c * dx;
        const x1 = x0 + dx;
        let p0x = 0;
        let p0y = 0;
        let p1x = 0;
        let p1y = 0;
        let cnt = 0;
        if (b0 !== b1) {
          const t = (iso - v0) / (v1 - v0 + 1e-12);
          p0x = r2(x0 + dx * t);
          p0y = r2(y0);
          cnt = 1;
        }
        if (b1 !== b2) {
          const t = (iso - v1) / (v2 - v1 + 1e-12);
          const qx = r2(x1);
          const qy = r2(y0 + dy * t);
          if (cnt === 0) {
            p0x = qx;
            p0y = qy;
            cnt = 1;
          } else {
            p1x = qx;
            p1y = qy;
            cnt = 2;
          }
        }
        if (cnt < 2 && b2 !== b3) {
          const t = (iso - v2) / (v3 - v2 + 1e-12);
          const qx = r2(x1 - dx * t);
          const qy = r2(y1);
          if (cnt === 0) {
            p0x = qx;
            p0y = qy;
            cnt = 1;
          } else {
            p1x = qx;
            p1y = qy;
            cnt = 2;
          }
        }
        if (cnt < 2 && b3 !== b0) {
          const t = (iso - v3) / (v0 - v3 + 1e-12);
          const qx = r2(x0);
          const qy = r2(y1 - dy * t);
          if (cnt === 0) {
            p0x = qx;
            p0y = qy;
            cnt = 1;
          } else {
            p1x = qx;
            p1y = qy;
            cnt = 2;
          }
        }
        if (cnt >= 2) {
          polylines.push([
            [p0x, p0y],
            [p1x, p1y],
          ]);
        }
      }
    }
    levels.push({
      elevationMeters: (li + 1) * 15,
      isIndex: li % 2 === 1,
      polylines,
    });
  }
  return levels;
}

function districtKindFromArchetype(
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
  const hasOpenWater = waterCaches.length > 0;
  const rawNames =
    config.districts.length >= 4
      ? config.districts
      : config.isFortress
        ? FORTRESS_DISTRICTS
        : DEFAULT_DISTRICTS_BY_MORPH[config.morphology];
  const names = sanitizeDryDistrictNames(rawNames, hasOpenWater, config.districts.length >= 4);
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
    return [startX, startY];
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
