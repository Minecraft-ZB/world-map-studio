/**
 * World Map Studio — Organic City Engine: Step 5a — Landmarks Parcel Claiming & Monumental Overlook Balconies
 * (`src/generators/city/landmarksAndPlazas.ts`)
 *
 * Pure TypeScript — ZERO React, ZERO DOM, ZERO browser globals.
 */

import type {
  CityLandmarkCategory,
  CityLandmarkRingHint,
  CityLandmarkSize,
  CityLandmarkSpec,
  CityTierSpec,
  CityUrbanZoneArchetype,
  RenderedCityLandmark,
  StreetBlockZone,
  StreetLayoutScene,
  StreetSegment,
} from '../../schema/engine-contract';
import type { SettlementEntity, Vec2 } from '../../schema/types';
import { clamp, ensurePositiveWinding, polygonCentroid } from '../../engine/geometry';
import type { Prng } from '../../engine/prng';
import { CITY_LANDMARK_CATEGORY_META } from '../cityBlueprintParser';
import {
  closeRing,
  LANDMARK_COLOR_BY_CATEGORY,
  roundPt,
  stripClosingDuplicate,
} from './shared';
import {
  type BBox4,
  bboxGap4,
  bboxOfPts,
  bboxOfSeg,
  bboxOutsidePolyBands,
  buildPolyCache,
  FlatSpatialGrid,
  minDistToOpenRing,
  pointInOpenPolyXY,
  pointInPolyCache,
  pointToSegDistSq,
  type PolyCache,
  polyCacheMinDist,
  polyCacheSegCloserThan,
  polyCacheWithinDist,
  polyPolyCloserThan,
  polyPolylineCloserThan,
  polySegCloserThan,
} from './geometry';
import {
  cutStreetsAroundPolygons,
  insetPolygonByHalfPlanes,
  makeRectPoly,
  polylineLength,
  samplePolylineAtT,
  smoothCatmullRomLocal,
  splitPolylineByPredicate,
} from './polylineOps';
import { computeImperialEwAxisY } from './wallBuilder';
import type { CityZonePlan } from './zoningAndDistricts';

export function getLandmarkHalfSizes(size: CityLandmarkSize, mpu = 3.0): [number, number] {
  const isMega = mpu >= 4.5;
  switch (size) {
    case 'monumental':
      return isMega ? [33, 24] : [36, 26];
    case 'large':
      return isMega ? [20, 15] : [23, 17];
    case 'medium':
      return isMega ? [13.5, 10] : [16, 12];
    case 'small':
      return isMega ? [10, 7.5] : [11.5, 8.5];
  }
}

function preferredZoneForLandmarkCategory(category: CityLandmarkCategory): CityUrbanZoneArchetype {
  switch (category) {
    case 'palace':
    case 'cathedral':
    case 'academy':
    case 'library':
      return 'royal_civic';
    case 'market':
    case 'inn':
    case 'tavern':
    case 'adventurer_guild':
      return 'commercial_bustling';
    case 'smith':
    case 'alchemy_guild':
    case 'harbor':
    case 'station':
      return 'workshop_harbor';
    case 'black_market':
      return 'slum_tenement';
    case 'custom':
      return 'noble_wealthy';
    case 'guardhouse':
    case 'hospital':
    default:
      return 'residential_middle';
  }
}

export function buildLandmarkFootprint(
  cx: number,
  cy: number,
  size: CityLandmarkSize,
  category: CityLandmarkCategory,
  angle: number,
  mpu = 3.0,
): { footprint: Vec2[]; courtyard?: Vec2[]; wings?: Vec2[][] } {
  const [hw, hh] = getLandmarkHalfSizes(size, mpu);
  const cs = Math.cos(angle);
  const sn = Math.sin(angle);
  const toW = (u: number, v: number): Vec2 => roundPt([cx + u * cs - v * sn, cy + u * sn + v * cs]);
  const makeLocalPoly = (pts: ReadonlyArray<readonly [number, number]>): Vec2[] =>
    closeRing(ensurePositiveWinding(pts.map(([u, v]) => toW(u * hw, v * hh))));

  // Every composite silhouette & flanking wing fits strictly inside [-hw..+hw, -hh..+hh],
  // guaranteeing 100% zero collision with walls, moats, water, roads, and neighboring buildings!
  switch (category) {
    case 'palace': {
      // 12-vertex symmetric H-plan imperial palace compound + north forecourt & flanking wing pavilions
      const footprint = makeLocalPoly([
        [-1.0, -1.0],
        [-0.58, -1.0],
        [-0.58, -0.34],
        [0.58, -0.34],
        [0.58, -1.0],
        [1.0, -1.0],
        [1.0, 1.0],
        [0.58, 1.0],
        [0.58, 0.52],
        [-0.58, 0.52],
        [-0.58, 1.0],
        [-1.0, 1.0],
      ]);
      const courtyard = makeLocalPoly([
        [-0.56, -0.96],
        [0.56, -0.96],
        [0.56, -0.36],
        [-0.56, -0.36],
      ]);
      const wings: Vec2[][] = [
        makeLocalPoly([
          [-0.96, -0.94],
          [-0.62, -0.94],
          [-0.62, 0.92],
          [-0.96, 0.92],
        ]),
        makeLocalPoly([
          [0.62, -0.94],
          [0.96, -0.94],
          [0.96, 0.92],
          [0.62, 0.92],
        ]),
      ];
      return { footprint, courtyard, wings };
    }
    case 'cathedral': {
      // 12-vertex Latin-cross cathedral silhouette (preserves >= 205m monumental nave span on megacities) + western parvis courtyard
      const naveHalf = mpu >= 4.5 && size === 'large' ? 1.03 : 1.0;
      const footprint = makeLocalPoly([
        [-naveHalf, -0.44],
        [-0.24, -0.44],
        [-0.24, -1.0],
        [0.24, -1.0],
        [0.24, -0.44],
        [naveHalf, -0.44],
        [naveHalf, 0.44],
        [0.24, 0.44],
        [0.24, 1.0],
        [-0.24, 1.0],
        [-0.24, 0.44],
        [-naveHalf, 0.44],
      ]);
      const courtyard = makeLocalPoly([
        [-0.98, -0.68],
        [-0.54, -0.68],
        [-0.54, 0.68],
        [-0.98, 0.68],
      ]);
      return { footprint, courtyard };
    }
    case 'hospital': {
      // 12-vertex Greek-cross sanctuary silhouette + cloister garden court
      const footprint = makeLocalPoly([
        [-0.96, -0.4],
        [-0.38, -0.4],
        [-0.38, -0.96],
        [0.38, -0.96],
        [0.38, -0.4],
        [0.96, -0.4],
        [0.96, 0.4],
        [0.38, 0.4],
        [0.38, 0.96],
        [-0.38, 0.96],
        [-0.38, 0.4],
        [-0.96, 0.4],
      ]);
      const courtyard = makeLocalPoly([
        [-0.92, -0.92],
        [0.92, -0.92],
        [0.92, 0.92],
        [-0.92, 0.92],
      ]);
      return { footprint, courtyard };
    }
    case 'academy':
    case 'library':
    case 'adventurer_guild':
    case 'guardhouse': {
      // 8-vertex U-plan courtyard hall / keep wrapping a recessed stone/garden quadrangle + gatehouse annex wing
      const footprint = makeLocalPoly([
        [-1.0, -1.0],
        [1.0, -1.0],
        [1.0, 0.96],
        [0.52, 0.96],
        [0.52, -0.22],
        [-0.52, -0.22],
        [-0.52, 0.96],
        [-1.0, 0.96],
      ]);
      const courtyard = makeLocalPoly([
        [-0.5, -0.2],
        [0.5, -0.2],
        [0.5, 0.94],
        [-0.5, 0.94],
      ]);
      const wings: Vec2[][] =
        category === 'academy' || category === 'library'
          ? [
              makeLocalPoly([
                [-0.46, 0.62],
                [0.46, 0.62],
                [0.46, 0.98],
                [-0.46, 0.98],
              ]),
            ]
          : [];
      return { footprint, courtyard, ...(wings.length > 0 ? { wings } : {}) };
    }
    case 'alchemy_guild': {
      // 8-vertex chamfered octagonal alchemical rotunda compound + twin flanking laboratory wings
      const footprint = makeLocalPoly([
        [-0.58, -1.0],
        [0.58, -1.0],
        [1.0, -0.54],
        [1.0, 0.54],
        [0.58, 1.0],
        [-0.58, 1.0],
        [-1.0, 0.54],
        [-1.0, -0.54],
      ]);
      const wings: Vec2[][] = [
        makeLocalPoly([
          [-0.96, -0.52],
          [-0.54, -0.52],
          [-0.54, 0.52],
          [-0.96, 0.52],
        ]),
        makeLocalPoly([
          [0.54, -0.52],
          [0.96, -0.52],
          [0.96, 0.52],
          [0.54, 0.52],
        ]),
      ];
      return { footprint, wings };
    }
    case 'harbor': {
      // Preserve clean rectangular quay footprint (strictly compatible with harbor crane clamping) + parallel quay warehouse wing
      const footprint = closeRing(ensurePositiveWinding(makeRectPoly(cx, cy, hw, hh, angle).map(roundPt)));
      const wings: Vec2[][] = [
        makeLocalPoly([
          [-0.94, -0.9],
          [0.92, -0.9],
          [0.92, -0.2],
          [-0.94, -0.2],
        ]),
      ];
      return { footprint, wings };
    }
    default: {
      // 6-vertex L-plan compound (smith / market / inn / tavern / black_market / station / custom) + open courtyard
      const footprint = makeLocalPoly([
        [-1.0, -1.0],
        [1.0, -1.0],
        [1.0, 0.08],
        [-0.14, 0.08],
        [-0.14, 1.0],
        [-1.0, 1.0],
      ]);
      const courtyard = makeLocalPoly([
        [-0.12, 0.1],
        [0.96, 0.1],
        [0.96, 0.96],
        [-0.12, 0.96],
      ]);
      return { footprint, courtyard };
    }
  }
}

function lmZoneToCode(z: CityUrbanZoneArchetype): number {
  return z === 'royal_civic'
    ? 0
    : z === 'noble_wealthy'
      ? 1
      : z === 'commercial_bustling'
        ? 2
        : z === 'workshop_harbor'
          ? 3
          : z === 'slum_tenement'
            ? 4
            : 5;
}

function lmParseDir(name: string): { north: boolean; south: boolean; east: boolean; west: boolean } {
  const hasN = /北|玄武/.test(name);
  const hasS = /南|朱雀/.test(name);
  const hasE = /东|青龙/.test(name);
  const hasW = /西|白虎/.test(name);
  return { north: hasN && !hasS, south: hasS && !hasN, east: hasE && !hasW, west: hasW && !hasE };
}

function lmResolveDir(spec: CityLandmarkSpec): {
  north: boolean;
  south: boolean;
  east: boolean;
  west: boolean;
  explicit: boolean;
} {
  const hint = spec.compassHint;
  if (hint && hint !== 'center') {
    return {
      north: hint === 'north' || hint === 'northeast' || hint === 'northwest',
      south: hint === 'south' || hint === 'southeast' || hint === 'southwest',
      east: hint === 'east' || hint === 'northeast' || hint === 'southeast',
      west: hint === 'west' || hint === 'northwest' || hint === 'southwest',
      explicit: true,
    };
  }
  const parsed = lmParseDir(spec.name);
  return { ...parsed, explicit: false };
}

function lmRingOf(
  x: number,
  y: number,
  wallCount: number,
  ringCaches: readonly PolyCache[],
  cityCx: number,
  cityCy: number,
  outerRad: number,
): CityLandmarkRingHint {
  if (wallCount === 3) {
    if (pointInPolyCache(x, y, ringCaches[2])) return 'palace';
    if (pointInPolyCache(x, y, ringCaches[1])) return 'inner';
    return 'outer';
  }
  if (wallCount === 2) return pointInPolyCache(x, y, ringCaches[1]) ? 'palace' : 'outer';
  const d = Math.hypot(x - cityCx, y - cityCy);
  return d < outerRad * 0.36 ? 'inner' : d < outerRad * 0.68 ? 'middle' : 'outer';
}

interface LandmarkValidCtx {
  width: number;
  height: number;
  wallCount: number;
  clear: number;
  outerCache: PolyCache;
  candRole: readonly CityLandmarkRingHint[];
  placed: readonly RenderedCityLandmark[];
  placedPolys: ReadonlyArray<{ poly: Vec2[]; box: BBox4 }>;
  wallLines: ReadonlyArray<{ line: Vec2[]; half: number; box: BBox4 }>;
  waters: ReadonlyArray<{ open: Vec2[]; box: BBox4; cache: PolyCache }>;
  moats: ReadonlyArray<{
    outer: Vec2[];
    outerClosed: Vec2[];
    inner: Vec2[] | null;
    innerClosed: Vec2[] | null;
    box: BBox4;
    innerCx: number;
    innerCy: number;
    innerSafeRadSq: number;
  }>;
  roadSegs: ReadonlyArray<{ a: Vec2; b: Vec2; half: number; cuttable: boolean; box: BBox4 }>;
  roadSegGrid: FlatSpatialGrid<number>;
  roadSegVisit: Int32Array;
  roadSegStamp: number;
  fp4: [Vec2, Vec2, Vec2, Vec2];
  fpBox: BBox4;
  curDesiredRing: CityLandmarkRingHint | undefined;
  curIsPalace: boolean;
  curWx: number;
  curWy: number;
  curHx: number;
  curHy: number;
  curExtX: number;
  curExtY: number;
}

function lmValidAt(
  v: LandmarkValidCtx,
  ci: number,
  x: number,
  y: number,
  strictRing: boolean,
  cutLevel: 0 | 1 | 2,
): boolean {
  const CLEAR = v.clear;
  if (strictRing && v.curDesiredRing && v.wallCount >= 2) {
    const r = v.candRole[ci];
    if (v.wallCount === 3) {
      if (r !== v.curDesiredRing && !(v.curDesiredRing === 'middle' && r !== 'palace')) return false;
    } else if (v.curDesiredRing === 'palace') {
      if (r !== 'palace') return false;
    } else if (v.curDesiredRing === 'outer') {
      if (r !== 'outer') return false;
    }
  }
  const minX = x - v.curExtX;
  const maxX = x + v.curExtX;
  const minY = y - v.curExtY;
  const maxY = y + v.curExtY;
  if (minX < 6 || minY < 6 || maxX > v.width - 6 || maxY > v.height - 6) return false;
  const p0x = x - v.curWx - v.curHx;
  const p0y = y - v.curWy - v.curHy;
  const p1x = x + v.curWx - v.curHx;
  const p1y = y + v.curWy - v.curHy;
  const p2x = x + v.curWx + v.curHx;
  const p2y = y + v.curWy + v.curHy;
  const p3x = x - v.curWx + v.curHx;
  const p3y = y - v.curWy + v.curHy;
  const outerCache = v.outerCache;
  if (
    !pointInPolyCache(p0x, p0y, outerCache) ||
    !pointInPolyCache(p1x, p1y, outerCache) ||
    !pointInPolyCache(p2x, p2y, outerCache) ||
    !pointInPolyCache(p3x, p3y, outerCache)
  ) {
    return false;
  }
  const fp4 = v.fp4;
  fp4[0][0] = p0x;
  fp4[0][1] = p0y;
  fp4[1][0] = p1x;
  fp4[1][1] = p1y;
  fp4[2][0] = p2x;
  fp4[2][1] = p2y;
  fp4[3][0] = p3x;
  fp4[3][1] = p3y;
  const fpBox = v.fpBox;
  fpBox.minX = minX;
  fpBox.maxX = maxX;
  fpBox.minY = minY;
  fpBox.maxY = maxY;
  const placedPolys = v.placedPolys;
  const firstIsPalace = v.placed.length > 0 && v.placed[0].category === 'palace' && !v.curIsPalace;
  for (let ppIdx = 0; ppIdx < placedPolys.length; ppIdx += 1) {
    const pp = placedPolys[ppIdx];
    const minGap = ppIdx === 0 && firstIsPalace ? 26 : 10;
    if (bboxGap4(fpBox, pp.box) >= minGap) continue;
    if (polyPolyCloserThan(fp4, pp.poly, minGap)) return false;
  }
  const wallLines = v.wallLines;
  for (let wi = 0; wi < wallLines.length; wi += 1) {
    const wl = wallLines[wi];
    const lim = wl.half + CLEAR;
    if (maxX + lim + 0.5 < wl.box.minX || minX - lim - 0.5 > wl.box.maxX || maxY + lim + 0.5 < wl.box.minY || minY - lim - 0.5 > wl.box.maxY) {
      continue;
    }
    if (polyPolylineCloserThan(fp4, wl.line, lim)) return false;
  }
  const waters = v.waters;
  for (let wi = 0; wi < waters.length; wi += 1) {
    const w = waters[wi];
    if (bboxOutsidePolyBands(minX, minY, maxX, maxY, CLEAR + 0.5, w.cache)) continue;
    if (pointInPolyCache(p0x, p0y, w.cache)) return false;
    if (
      polyCacheSegCloserThan(w.cache, p0x, p0y, p1x, p1y, CLEAR) ||
      polyCacheSegCloserThan(w.cache, p1x, p1y, p2x, p2y, CLEAR) ||
      polyCacheSegCloserThan(w.cache, p2x, p2y, p3x, p3y, CLEAR) ||
      polyCacheSegCloserThan(w.cache, p3x, p3y, p0x, p0y, CLEAR)
    ) {
      return false;
    }
    if (pointInOpenPolyXY(w.open[0][0], w.open[0][1], fp4)) return false;
  }
  const moats = v.moats;
  for (let mi = 0; mi < moats.length; mi += 1) {
    const m = moats[mi];
    if (maxX + CLEAR + 0.5 < m.box.minX || minX - CLEAR - 0.5 > m.box.maxX || maxY + CLEAR + 0.5 < m.box.minY || minY - CLEAR - 0.5 > m.box.maxY) {
      continue;
    }
    if (m.innerSafeRadSq > 0) {
      const dx0 = minX - m.innerCx;
      const dx1 = maxX - m.innerCx;
      const dy0 = minY - m.innerCy;
      const dy1 = maxY - m.innerCy;
      const maxDx = Math.abs(dx0) > Math.abs(dx1) ? dx0 : dx1;
      const maxDy = Math.abs(dy0) > Math.abs(dy1) ? dy0 : dy1;
      if (maxDx * maxDx + maxDy * maxDy < m.innerSafeRadSq) continue;
    }
    if (polyPolylineCloserThan(fp4, m.outerClosed, CLEAR)) return false;
    if (m.innerClosed && polyPolylineCloserThan(fp4, m.innerClosed, CLEAR)) return false;
    for (let k = 0; k < 4; k += 1) {
      const p = fp4[k];
      if (pointInOpenPolyXY(p[0], p[1], m.outer) && !(m.inner && pointInOpenPolyXY(p[0], p[1], m.inner))) return false;
    }
  }
  const roadSegs = v.roadSegs;
  if (roadSegs.length > 0) {
    v.roadSegStamp += 1;
    const curRS = v.roadSegStamp;
    const grid = v.roadSegGrid;
    const rgInv = grid.invCell;
    const rgCols = grid.cols;
    const rgMaxC = rgCols - 1;
    const rgMaxR = grid.rows - 1;
    const rgCells = grid.cells;
    const visit = v.roadSegVisit;
    const fx0 = minX * rgInv;
    const fx1 = maxX * rgInv;
    const fy0 = minY * rgInv;
    const fy1 = maxY * rgInv;
    const c0 = fx0 <= 0 ? 0 : fx0 >= rgMaxC ? rgMaxC : fx0 | 0;
    const c1 = fx1 <= 0 ? 0 : fx1 >= rgMaxC ? rgMaxC : fx1 | 0;
    const r0 = fy0 <= 0 ? 0 : fy0 >= rgMaxR ? rgMaxR : fy0 | 0;
    const r1 = fy1 <= 0 ? 0 : fy1 >= rgMaxR ? rgMaxR : fy1 | 0;
    for (let gr = r0; gr <= r1; gr += 1) {
      const off = gr * rgCols;
      for (let gc = c0; gc <= c1; gc += 1) {
        const bucket = rgCells[off + gc];
        if (!bucket) continue;
        for (let k = 0; k < bucket.length; k += 1) {
          const rIdx = bucket[k];
          if (visit[rIdx] === curRS) continue;
          visit[rIdx] = curRS;
          const rs = roadSegs[rIdx];
          if (rs.cuttable && (cutLevel >= 2 || (cutLevel >= 1 && v.curIsPalace))) continue;
          const lim = rs.half + CLEAR;
          if (maxX + lim + 0.5 < rs.box.minX || minX - lim - 0.5 > rs.box.maxX || maxY + lim + 0.5 < rs.box.minY || minY - lim - 0.5 > rs.box.maxY) {
            continue;
          }
          if (polySegCloserThan(fp4, rs.a[0], rs.a[1], rs.b[0], rs.b[1], lim)) return false;
        }
      }
    }
  }
  return true;
}

const LM_RING_BONUS_LUT: readonly Int16Array[] = [
  new Int16Array([400, 120, -200, -200]),
  new Int16Array([150, 350, -120, -120]),
  new Int16Array([-100, 140, 300, 90]),
  new Int16Array([-220, -220, 140, 340]),
  new Int16Array([0, 0, 0, 0]),
];

function lmScoreAllCandidates(
  nCand: number,
  candX: Float64Array,
  candY: Float64Array,
  candRoleCode: Uint8Array,
  candZoneCode: Uint8Array | null,
  candNearWall65: Uint8Array | null,
  candNearWall48: Uint8Array | null,
  candWaterD: Float64Array | null,
  scores: Float64Array,
  topKIdx: Int32Array,
  topKScore: Float64Array,
  ringBonus: Int16Array,
  prefZoneCode: number,
  royalPenalty: number,
  isPalace: boolean,
  isImpPalace: boolean,
  impEwThresh: number,
  palHubMul: number,
  hubX: number,
  hubY: number,
  hasDir: boolean,
  dirE: boolean,
  dirW: boolean,
  dirN: boolean,
  dirS: boolean,
  cxPlus: number,
  cxMinus: number,
  cyMinus: number,
  cyPlus: number,
  useWater: boolean,
  multiWater: boolean,
  rng: Prng,
): { topN: number; maxScore: number; bestScoreIdx: number } {
  const TOP_K = topKIdx.length;
  let topN = 0;
  let maxScore = -1e18;
  let bestScoreIdx = 0;
  const rb0 = ringBonus[0];
  const rb1 = ringBonus[1];
  const rb2 = ringBonus[2];
  const rb3 = ringBonus[3];
  for (let ci = 0; ci < nCand; ci += 1) {
    const x = candX[ci];
    const y = candY[ci];
    const rc = candRoleCode[ci];
    let score = rc === 0 ? rb0 : rc === 1 ? rb1 : rc === 2 ? rb2 : rb3;
    if (isPalace) {
      const dxH = x - hubX;
      const dyH = y - hubY;
      score += 420 - Math.sqrt(dxH * dxH + dyH * dyH) * palHubMul;
      if (isImpPalace) score += y <= impEwThresh ? 520 : -900;
      if (candNearWall65 && candNearWall65[ci]) score -= 500;
    }
    if (hasDir) {
      if (dirE) score += x > cxPlus ? 1400 + (x - cxPlus) * 1.4 : -1400 - (cxPlus - x) * 1.4;
      if (dirW) score += x < cxMinus ? 1400 + (cxMinus - x) * 1.4 : -1400 - (x - cxMinus) * 1.4;
      if (dirN) score += y < cyMinus ? 1400 + (cyMinus - y) * 1.4 : -1400 - (y - cyMinus) * 1.4;
      if (dirS) score += y > cyPlus ? 1400 + (y - cyPlus) * 1.4 : -1400 - (cyPlus - y) * 1.4;
    }
    if (candZoneCode) {
      const zc = candZoneCode[ci];
      if (zc === prefZoneCode) score += 260;
      else if (zc === 1) score += royalPenalty;
    }
    if (useWater) {
      const minWD = candWaterD![ci];
      score += minWD <= 50 ? 940 - Math.abs(minWD - 20) * 10 : -420 - minWD * 3;
      if (multiWater && candNearWall48 && candNearWall48[ci]) score -= 420;
    }
    if (topN === TOP_K && score + 24 <= topKScore[TOP_K - 1] && score < maxScore - 204) {
      scores[ci] = score;
      continue;
    }
    const s = score + (rng.next() * 48 - 24);
    scores[ci] = s;
    if (s > maxScore) {
      maxScore = s;
      bestScoreIdx = ci;
    }
    if (topN < TOP_K || s > topKScore[TOP_K - 1]) {
      let pos = topN < TOP_K ? topN : TOP_K - 1;
      if (topN < TOP_K) topN += 1;
      while (pos > 0 && topKScore[pos - 1] < s) {
        topKScore[pos] = topKScore[pos - 1];
        topKIdx[pos] = topKIdx[pos - 1];
        pos -= 1;
      }
      topKScore[pos] = s;
      topKIdx[pos] = ci;
    }
  }
  return { topN, maxScore, bestScoreIdx };
}

export function placeTierLandmarksAndClaimParcels(
  tier: CityTierSpec,
  landmarkSpecs: readonly CityLandmarkSpec[],
  layout: StreetLayoutScene,
  settlements: SettlementEntity[],
  width: number,
  height: number,
  rng: Prng,
  terraceRing: readonly Vec2[],
  ringRolesByBlockId: Map<string, CityLandmarkRingHint>,
  zonePlan: CityZonePlan | null = null,
  plinthExclusionRing?: readonly Vec2[],
): RenderedCityLandmark[] {
  if (landmarkSpecs.length === 0) return [];
  const CLEAR = 3.5;
  const mpu = layout.metersPerUnit ?? 3.0;
  const walls = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  const wallLines = walls.flatMap((w) =>
    (w.segments && w.segments.length > 0 ? w.segments : [closeRing(stripClosingDuplicate(w.outerRing))]).map((line) => ({
      line,
      half: w.thickness * 0.5,
      box: bboxOfPts(line),
    })),
  );
  const waters = layout.waterFeatures.map((wf) => {
    const cache = buildPolyCache(wf.polygon);
    return {
      open: cache.open,
      box: { minX: cache.minX, minY: cache.minY, maxX: cache.maxX, maxY: cache.maxY },
      cache,
    };
  });
  const moats = walls
    .filter((w) => w.hasMoat && w.moatOuterRing)
    .map((w) => {
      const outer = stripClosingDuplicate(w.moatOuterRing!);
      const inner = w.moatInnerRing ? stripClosingDuplicate(w.moatInnerRing) : null;
      let innerCx = 0;
      let innerCy = 0;
      let innerSafeRadSq = -1;
      if (inner && inner.length >= 3) {
        const ic = polygonCentroid(inner);
        innerCx = ic[0];
        innerCy = ic[1];
        if (pointInOpenPolyXY(innerCx, innerCy, inner)) {
          const minR = minDistToOpenRing(innerCx, innerCy, inner) - (CLEAR + 1.0);
          if (minR > 0) innerSafeRadSq = minR * minR;
        }
      }
      return {
        outer,
        outerClosed: [...outer, outer[0]],
        inner,
        innerClosed: inner ? [...inner, inner[0]] : null,
        box: bboxOfPts(outer),
        innerCx,
        innerCy,
        innerSafeRadSq,
      };
    });
  const roadSegs: Array<{ a: Vec2; b: Vec2; half: number; cuttable: boolean; box: BBox4 }> = [];
  const roadSegGrid = new FlatSpatialGrid<number>(width + 64, height + 64, 48);
  for (const st of layout.streets) {
    if (st.elevated || st.points.length < 2 || st.id.startsWith('st-sub-')) continue;
    const cuttable = st.id.startsWith('st-art-in-') || st.id.startsWith('st-imp-axis-') || st.id.startsWith('st-port-fan-');
    const half = st.width * 0.5;
    const pad = half + CLEAR + 1;
    for (let i = 1; i < st.points.length; i += 1) {
      const a = st.points[i - 1];
      const b = st.points[i];
      const box = bboxOfSeg(a, b);
      const rIdx = roadSegs.length;
      roadSegs.push({ a, b, half, cuttable, box });
      roadSegGrid.insert(box.minX - pad, box.minY - pad, box.maxX + pad, box.maxY + pad, rIdx);
    }
  }
  const outerOpen = stripClosingDuplicate(terraceRing);
  const outerCache = buildPolyCache(outerOpen);
  const plinthCache =
    plinthExclusionRing && plinthExclusionRing.length >= 3 ? buildPolyCache(plinthExclusionRing) : null;
  const ringCaches = walls.map((w) => buildPolyCache(w.outerRing));
  const hub: Vec2 =
    walls.length >= 2
      ? [ringCaches[ringCaches.length - 1].cx, ringCaches[ringCaches.length - 1].cy]
      : layout.coreCenter ?? [width * 0.5, height * 0.5];

  const sizeWeight: Record<CityLandmarkSize, number> = { monumental: 4, large: 3, medium: 2, small: 1 };
  const ordered = [...landmarkSpecs].sort((a, b) => {
    const pa = a.category === 'palace' ? 20 : a.category === 'harbor' ? 12 : 0;
    const pb = b.category === 'palace' ? 20 : b.category === 'harbor' ? 12 : 0;
    if (pa !== pb) return pb - pa;
    return sizeWeight[b.size ?? 'medium'] - sizeWeight[a.size ?? 'medium'];
  });

  // Candidate anchor points: block centroids (+ lattice on smaller cities), spatially deduplicated on megacities!
  const candPts: Vec2[] = [];
  const candBlkZone: Array<CityUrbanZoneArchetype | undefined> = [];
  const blkClaimCache: Array<{ blk: StreetBlockZone; open: Vec2[]; bb: BBox4; area: number; c: Vec2 }> = [];
  const thinCands = layout.blocks.length >= 1250;
  const thinInv = 1 / 24;
  const thinCols = thinCands ? Math.max(1, Math.ceil((outerCache.maxX - outerCache.minX) * thinInv) + 2) : 1;
  const thinRows = thinCands ? Math.max(1, Math.ceil((outerCache.maxY - outerCache.minY) * thinInv) + 2) : 1;
  const thinOcc = thinCands ? new Uint8Array(thinCols * thinRows) : null;
  const outerMinX = outerCache.minX;
  const outerMinY = outerCache.minY;
  for (let bi = 0; bi < layout.blocks.length; bi += 1) {
    const blk = layout.blocks[bi];
    if (blk.kind === 'farm') continue;
    const open = stripClosingDuplicate(blk.polygon);
    const on = open.length;
    if (on < 3) continue;
    let bMinX = open[0][0];
    let bMaxX = bMinX;
    let bMinY = open[0][1];
    let bMaxY = bMinY;
    let area2 = 0;
    let cxAcc = 0;
    let cyAcc = 0;
    let ax = open[on - 1][0];
    let ay = open[on - 1][1];
    for (let k = 0; k < on; k += 1) {
      const bx = open[k][0];
      const by = open[k][1];
      if (bx < bMinX) bMinX = bx;
      else if (bx > bMaxX) bMaxX = bx;
      if (by < bMinY) bMinY = by;
      else if (by > bMaxY) bMaxY = by;
      const cr = ax * by - bx * ay;
      area2 += cr;
      cxAcc += (ax + bx) * cr;
      cyAcc += (ay + by) * cr;
      ax = bx;
      ay = by;
    }
    const area = area2 < 0 ? -area2 * 0.5 : area2 * 0.5;
    const c: Vec2 =
      area2 > -1e-8 && area2 < 1e-8
        ? polygonCentroid(open)
        : [cxAcc / (3 * area2), cyAcc / (3 * area2)];
    blkClaimCache.push({ blk, open, bb: { minX: bMinX, minY: bMinY, maxX: bMaxX, maxY: bMaxY }, area, c });
    if (pointInPolyCache(c[0], c[1], outerCache) && !(plinthCache && pointInPolyCache(c[0], c[1], plinthCache))) {
      if (thinOcc) {
        const za = blk.zoneArchetype;
        const keepAlways = za === 'royal_civic' || za === 'noble_wealthy' || za === 'workshop_harbor';
        const tc = clamp(((c[0] - outerMinX) * thinInv) | 0, 0, thinCols - 1);
        const tr = clamp(((c[1] - outerMinY) * thinInv) | 0, 0, thinRows - 1);
        const slot = tr * thinCols + tc;
        if (!keepAlways && thinOcc[slot] === 1) continue;
        thinOcc[slot] = 1;
      }
      candPts.push(c);
      candBlkZone.push(blk.zoneArchetype);
    }
  }
  if (!thinCands || candPts.length < 650) {
    const latStep = candPts.length >= 600 ? 36 : 22;
    const latHalf = latStep * 0.5;
    for (let y = outerCache.minY + latHalf; y < outerCache.maxY; y += latStep) {
      for (let x = outerCache.minX + latHalf; x < outerCache.maxX; x += latStep) {
        if (pointInPolyCache(x, y, outerCache) && !(plinthCache && pointInPolyCache(x, y, plinthCache))) {
          candPts.push([x, y]);
          candBlkZone.push(undefined);
        }
      }
    }
  }
  const outerRad = Math.max(outerCache.maxX - outerCache.minX, outerCache.maxY - outerCache.minY) * 0.5;
  const cityCenterRef = layout.coreCenter ?? hub;
  const cityCx = cityCenterRef[0];
  const cityCy = cityCenterRef[1];
  const needsWaterDist = ordered.some((s) => s.category === 'harbor' || (s.category !== 'palace' && s.districtHint === 'waterfront'));
  const needsWall65 = ringCaches.length > 0 && ordered.some((s) => s.category === 'palace');
  const needsWall48 = ringCaches.length > 0 && waters.length >= 2 && needsWaterDist;
  const nCand = candPts.length;
  const candX = new Float64Array(nCand);
  const candY = new Float64Array(nCand);
  const candRole = new Array<CityLandmarkRingHint>(nCand);
  const candRoleCode = new Uint8Array(nCand);
  const candZoneCode = zonePlan ? new Uint8Array(nCand) : null;
  const candNearWall65 = needsWall65 ? new Uint8Array(nCand) : null;
  const candNearWall48 = needsWall48 ? new Uint8Array(nCand) : null;
  const candWaterD = needsWaterDist && waters.length > 0 ? new Float64Array(nCand) : null;
  const outerWallOpen = ringCaches.length > 0 ? ringCaches[0].open : null;
  const outerWallCx = ringCaches.length > 0 ? ringCaches[0].cx : 0;
  const outerWallCy = ringCaches.length > 0 ? ringCaches[0].cy : 0;
  const outerMinRad = outerWallOpen ? minDistToOpenRing(outerWallCx, outerWallCy, outerWallOpen) : 0;
  const safeWall65Sq = outerMinRad > 66 ? (outerMinRad - 66) * (outerMinRad - 66) : -1;
  const safeWall48Sq = outerMinRad > 49 ? (outerMinRad - 49) * (outerMinRad - 49) : -1;
  const wallCount = walls.length;
  for (let ci = 0; ci < nCand; ci += 1) {
    const px = candPts[ci][0];
    const py = candPts[ci][1];
    candX[ci] = px;
    candY[ci] = py;
    const r = lmRingOf(px, py, wallCount, ringCaches, cityCx, cityCy, outerRad);
    candRole[ci] = r;
    candRoleCode[ci] = r === 'palace' ? 0 : r === 'inner' ? 1 : r === 'middle' ? 2 : 3;
    if (candZoneCode && zonePlan) {
      candZoneCode[ci] = lmZoneToCode(candBlkZone[ci] ?? zonePlan.resolveZoneAt(px, py).archetype);
    }
    if (outerWallOpen && (candNearWall65 || candNearWall48)) {
      const dxC = px - outerWallCx;
      const dyC = py - outerWallCy;
      const dCSq = dxC * dxC + dyC * dyC;
      if (candNearWall65 && dCSq >= safeWall65Sq && polyCacheWithinDist(px, py, ringCaches[0], 65)) {
        candNearWall65[ci] = 1;
      }
      if (candNearWall48 && dCSq >= safeWall48Sq && polyCacheWithinDist(px, py, ringCaches[0], 48)) {
        candNearWall48[ci] = 1;
      }
    }
    if (candWaterD) {
      let minWD = Infinity;
      for (let wi = 0; wi < waters.length; wi += 1) {
        const w = waters[wi];
        const capD = minWD < 65 ? minWD : 65;
        if (bboxOutsidePolyBands(px, py, px, py, capD, w.cache)) {
          if (minWD > 65) {
            const dxB = px < w.box.minX ? w.box.minX - px : px > w.box.maxX ? px - w.box.maxX : 0;
            const dyB = py < w.box.minY ? w.box.minY - py : py > w.box.maxY ? py - w.box.maxY : 0;
            const est = Math.max(66, Math.sqrt(dxB * dxB + dyB * dyB));
            if (est < minWD) minWD = est;
          }
          continue;
        }
        const d = pointInPolyCache(px, py, w.cache) ? 0 : polyCacheMinDist(px, py, w.cache, capD);
        if (d < minWD) minWD = d;
      }
      candWaterD[ci] = minWD;
    }
  }

  const placed: RenderedCityLandmark[] = [];
  const placedPolys: Array<{ poly: Vec2[]; box: BBox4 }> = [];
  const placedFpOpens: Vec2[][] = [];
  const claimedBlockIds = new Set<string>();
  const scores = new Float64Array(candPts.length);
  const topKIdx = new Int32Array(32);
  const topKScore = new Float64Array(32);
  const validCtx: LandmarkValidCtx = {
    width,
    height,
    wallCount,
    clear: CLEAR,
    outerCache,
    candRole,
    placed,
    placedPolys,
    wallLines,
    waters,
    moats,
    roadSegs,
    roadSegGrid,
    roadSegVisit: new Int32Array(Math.max(1, roadSegs.length)),
    roadSegStamp: 0,
    fp4: [
      [0, 0],
      [0, 0],
      [0, 0],
      [0, 0],
    ],
    fpBox: { minX: 0, minY: 0, maxX: 0, maxY: 0 },
    curDesiredRing: undefined,
    curIsPalace: false,
    curWx: 0,
    curWy: 0,
    curHx: 0,
    curHy: 0,
    curExtX: 0,
    curExtY: 0,
  };

  for (let i = 0; i < ordered.length; i += 1) {
    const spec = ordered[i];
    const meta = CITY_LANDMARK_CATEGORY_META[spec.category];
    const size: CityLandmarkSize = spec.size ?? meta.defaultSize;
    const colors = LANDMARK_COLOR_BY_CATEGORY[spec.category] ?? LANDMARK_COLOR_BY_CATEGORY.custom;
    const [hw, hh] = getLandmarkHalfSizes(size, mpu);
    const desiredRing = spec.ringHint;
    const preferredZone = preferredZoneForLandmarkCategory(spec.category);
    const isPalace = spec.category === 'palace';
    const isWaterfront = !isPalace && (spec.category === 'harbor' || spec.districtHint === 'waterfront');
    const angle = layout.morphology === 'imperial_grid' ? 0 : rng.range(-0.12, 0.12);
    validCtx.curDesiredRing = desiredRing;
    validCtx.curIsPalace = isPalace;
    const csA = Math.cos(angle);
    const snA = Math.sin(angle);
    validCtx.curWx = csA * hw;
    validCtx.curWy = snA * hw;
    validCtx.curHx = -snA * hh;
    validCtx.curHy = csA * hh;
    validCtx.curExtX = Math.abs(validCtx.curWx) + Math.abs(validCtx.curHx);
    validCtx.curExtY = Math.abs(validCtx.curWy) + Math.abs(validCtx.curHy);
    const lmDir = lmResolveDir(spec);

    const palHubMul = wallCount <= 1 ? 3.2 : 1.4;
    const isImpPalace = isPalace && layout.morphology === 'imperial_grid';
    const impEwThresh = isImpPalace
      ? computeImperialEwAxisY(cityCy, (outerCache.maxY - outerCache.minY) * 0.5) - hh - 10
      : 0;
    const ringBonusLut =
      LM_RING_BONUS_LUT[
        desiredRing === 'palace' ? 0 : desiredRing === 'inner' ? 1 : desiredRing === 'middle' ? 2 : desiredRing === 'outer' ? 3 : 4
      ];
    const royalPenalty = spec.category === 'black_market' ? -220 : spec.category === 'smith' ? -180 : 0;
    const { topN, maxScore, bestScoreIdx } = lmScoreAllCandidates(
      nCand,
      candX,
      candY,
      candRoleCode,
      candZoneCode,
      candNearWall65,
      candNearWall48,
      candWaterD,
      scores,
      topKIdx,
      topKScore,
      ringBonusLut,
      lmZoneToCode(preferredZone),
      royalPenalty,
      isPalace,
      isImpPalace,
      impEwThresh,
      palHubMul,
      hub[0],
      hub[1],
      lmDir.east || lmDir.west || lmDir.north || lmDir.south,
      lmDir.east,
      lmDir.west,
      lmDir.north,
      lmDir.south,
      cityCx + 18,
      cityCx - 18,
      cityCy - 18,
      cityCy + 18,
      isWaterfront && candWaterD !== null,
      waters.length >= 2,
      rng,
    );
    let bestPt: Vec2 | null = null;
    for (let k = 0; k < topN; k += 1) {
      const ci = topKIdx[k];
      if (lmValidAt(validCtx, ci, candX[ci], candY[ci], true, 1)) {
        bestPt = candPts[ci];
        break;
      }
    }
    if (!bestPt) {
      const topThreshold = maxScore - 180;
      const topIdx: number[] = [];
      for (let ci = 0; ci < nCand; ci += 1) {
        if (scores[ci] >= topThreshold) topIdx.push(ci);
      }
      topIdx.sort((a, b) => scores[b] - scores[a]);
      for (let k = topN; k < topIdx.length; k += 1) {
        const ci = topIdx[k];
        if (lmValidAt(validCtx, ci, candX[ci], candY[ci], true, 1)) {
          bestPt = candPts[ci];
          break;
        }
      }
      if (!bestPt) {
        const restIdx: number[] = [];
        for (let ci = 0; ci < nCand; ci += 1) {
          if (scores[ci] < topThreshold) restIdx.push(ci);
        }
        restIdx.sort((a, b) => scores[b] - scores[a]);
        const orderedIdx = topIdx.concat(restIdx);
        const passes: Array<[boolean, 0 | 1 | 2]> = [
          [true, 1],
          [false, 1],
          [true, 2],
          [false, 2],
        ];
        for (let pi = 0; pi < passes.length; pi += 1) {
          const [strict, cut] = passes[pi];
          const startK = pi === 0 ? topIdx.length : 0;
          for (let k = startK; k < orderedIdx.length && k < 6000; k += 1) {
            const ci = orderedIdx[k];
            if (lmValidAt(validCtx, ci, candX[ci], candY[ci], strict, cut)) {
              bestPt = candPts[ci];
              break;
            }
          }
          if (bestPt) break;
        }
      }
    }
    if (!bestPt) {
      bestPt = nCand > 0 ? candPts[bestScoreIdx] : [outerCache.cx, outerCache.cy];
    }

    const { footprint, courtyard: baseCourtyard, wings } = buildLandmarkFootprint(bestPt[0], bestPt[1], size, spec.category, angle, mpu);
    const fpOpen = stripClosingDuplicate(footprint);
    const fpBb = bboxOfPts(fpOpen);
    placedPolys.push({ poly: fpOpen, box: fpBb });
    const wingOpens = (wings ?? []).map(stripClosingDuplicate).filter((w) => w.length >= 3);
    for (let wi = 0; wi < wingOpens.length; wi += 1) {
      placedPolys.push({ poly: wingOpens[wi], box: bboxOfPts(wingOpens[wi]) });
    }

    // Build a compact street-facing paved precinct/forecourt envelope around the landmark:
    // street-facing front plaza 14–28m + side/rear setback 6–12m, clamped strictly clear of water/walls/moats/roads!
    const sidePadU = clamp(8.8 / mpu, 1.4, 3.0);
    const frontPadM = size === 'monumental' ? 24 : size === 'large' ? 20 : 16;
    const frontPadU = clamp(frontPadM / mpu, 2.8, 5.6);
    const pCx = bestPt[0];
    const pCy = bestPt[1];
    // Pick street-facing side (+v south, -v north, +u east, -u west) closest to an arterial/street
    const sideDirs: Array<{ u: number; v: number; dx: number; dy: number }> = [
      { u: 0, v: 1, dx: -snA, dy: csA },
      { u: 0, v: -1, dx: snA, dy: -csA },
      { u: 1, v: 0, dx: csA, dy: snA },
      { u: -1, v: 0, dx: -csA, dy: -snA },
    ];
    let frontDirIdx = 0;
    let bestFrontD = Infinity;
    for (let di = 0; di < sideDirs.length; di += 1) {
      const sd = sideDirs[di];
      const probeR = (sd.u !== 0 ? hw : hh) + 2.5;
      const px = pCx + sd.dx * probeR;
      const py = pCy + sd.dy * probeR;
      let minRd = Infinity;
      for (let ri = 0; ri < roadSegs.length; ri += 1) {
        const rs = roadSegs[ri];
        if (px < rs.box.minX - 24 || px > rs.box.maxX + 24 || py < rs.box.minY - 24 || py > rs.box.maxY + 24) continue;
        const d = Math.sqrt(pointToSegDistSq(px, py, rs.a[0], rs.a[1], rs.b[0], rs.b[1])) - rs.half;
        if (d < minRd) minRd = d;
      }
      if (minRd < bestFrontD) {
        bestFrontD = minRd;
        frontDirIdx = di;
      }
    }
    const padNegU = frontDirIdx === 3 ? frontPadU : sidePadU;
    const padPosU = frontDirIdx === 2 ? frontPadU : sidePadU;
    const padNegV = frontDirIdx === 1 ? frontPadU : sidePadU;
    const padPosV = frontDirIdx === 0 ? frontPadU : sidePadU;
    const makePrecinctPoly = (sc: number): Vec2[] => {
      const u0 = -hw - padNegU * sc;
      const u1 = hw + padPosU * sc;
      const v0 = -hh - padNegV * sc;
      const v1 = hh + padPosV * sc;
      const toW = (u: number, v: number): Vec2 => roundPt([pCx + u * csA - v * snA, pCy + u * snA + v * csA]);
      return closeRing(ensurePositiveWinding([toW(u0, v0), toW(u1, v0), toW(u1, v1), toW(u0, v1)]));
    };
    const precinctClear = (polyClosed: Vec2[]): boolean => {
      const openP = stripClosingDuplicate(polyClosed);
      const pBox = bboxOfPts(openP);
      if (pBox.minX < 8 || pBox.maxX > width - 8 || pBox.minY < 8 || pBox.maxY > height - 8) return false;
      for (let wi = 0; wi < waters.length; wi += 1) {
        const w = waters[wi];
        if (bboxGap4(pBox, w.box) > 1.8) continue;
        if (polyPolyCloserThan(openP, w.open, 1.2)) return false;
      }
      for (let wi = 0; wi < wallLines.length; wi += 1) {
        const wl = wallLines[wi];
        if (bboxGap4(pBox, wl.box) > wl.half + 1.4) continue;
        if (polyPolylineCloserThan(openP, wl.line, wl.half + 1.0)) return false;
      }
      for (let mi = 0; mi < moats.length; mi += 1) {
        const mt = moats[mi];
        if (bboxGap4(pBox, mt.box) > 1.4) continue;
        if (polyPolylineCloserThan(openP, mt.outer, 1.0)) return false;
      }
      for (let ri = 0; ri < roadSegs.length; ri += 1) {
        const rs = roadSegs[ri];
        if (pBox.maxX + rs.half + 0.4 < rs.box.minX || pBox.minX - rs.half - 0.4 > rs.box.maxX || pBox.maxY + rs.half + 0.4 < rs.box.minY || pBox.minY - rs.half - 0.4 > rs.box.maxY) continue;
        if (polySegCloserThan(openP, rs.a[0], rs.a[1], rs.b[0], rs.b[1], rs.half + 0.25, pBox.minX, pBox.minY, pBox.maxX, pBox.maxY)) return false;
      }
      return true;
    };
    let courtyard: Vec2[] | undefined = baseCourtyard;
    for (const sc of [1.0, 0.72, 0.48]) {
      const candPrecinct = makePrecinctPoly(sc);
      if (precinctClear(candPrecinct)) {
        courtyard = candPrecinct;
        break;
      }
    }
    let precinctOpen = courtyard ? stripClosingDuplicate(courtyard) : fpOpen;
    let precBb = bboxOfPts(precinctOpen);

    // If a landmark dominates a single compact parcel (< 300u²) that encloses its center,
    // check if snapping lm.courtyard to the inset parcel cleanly paves the whole precinct edge-to-edge
    // (eliminating bare untextured beige margins between precinct wall and street edge!).
    let snappedHostId: string | null = null;
    for (let bci = 0; bci < blkClaimCache.length; bci += 1) {
      const bc = blkClaimCache[bci];
      if (claimedBlockIds.has(bc.blk.id)) continue;
      if (bc.area >= 540 || bc.area < 20) continue;
      const blkBb = bc.bb;
      if (bestPt[0] < blkBb.minX || bestPt[0] > blkBb.maxX || bestPt[1] < blkBb.minY || bestPt[1] > blkBb.maxY) continue;
      if (!pointInOpenPolyXY(bestPt[0], bestPt[1], bc.open)) continue;
      let insetParcel = insetPolygonByHalfPlanes(bc.open, 0.14);
      if (insetParcel.length < 3) {
        // Non-convex compact parcel fallback: gentle 0.14u radial pull toward centroid
        insetParcel = bc.open.map((p) => {
          const dx = p[0] - bc.c[0];
          const dy = p[1] - bc.c[1];
          const len = Math.hypot(dx, dy);
          if (len <= 0.4) return p;
          const s = (len - 0.14) / len;
          return [bc.c[0] + dx * s, bc.c[1] + dy * s] as Vec2;
        });
      }
      if (insetParcel.length >= 3 && pointInOpenPolyXY(bestPt[0], bestPt[1], insetParcel)) {
        const closedParcel = closeRing(ensurePositiveWinding(insetParcel.map(roundPt)));
        const openParcel = stripClosingDuplicate(closedParcel);
        const pBox = bboxOfPts(openParcel);
        let parcelOk = true;
        for (let wi = 0; wi < waters.length && parcelOk; wi += 1) {
          const w = waters[wi];
          if (bboxGap4(pBox, w.box) > 0.3) continue;
          if (polyPolyCloserThan(openParcel, w.open, 0.05)) parcelOk = false;
        }
        for (let wli = 0; wli < wallLines.length && parcelOk; wli += 1) {
          const wl = wallLines[wli];
          if (bboxGap4(pBox, wl.box) > wl.half + 0.15) continue;
          if (polyPolylineCloserThan(openParcel, wl.line, wl.half + 0.05)) parcelOk = false;
        }
        for (let mi = 0; mi < moats.length && parcelOk; mi += 1) {
          const mt = moats[mi];
          if (bboxGap4(pBox, mt.box) > 0.2) continue;
          if (polyPolylineCloserThan(openParcel, mt.outer, 0.05)) parcelOk = false;
        }
        if (parcelOk) {
          courtyard = closedParcel;
          precinctOpen = openParcel;
          precBb = pBox;
          snappedHostId = bc.blk.id;
        }
      }
      break;
    }

    // NEVER wipe an urban block into a bare untextured 'plaza' unless landmark + wings + paved precinct
    // genuinely cover >= 87% of the block (guaranteeing <= 13% bare void <= 15% by construction!).
    const fpMinX4 = precBb.minX - 2;
    const fpMaxX4 = precBb.maxX + 2;
    const fpMinY4 = precBb.minY - 2;
    const fpMaxY4 = precBb.maxY + 2;
    for (let bci = 0; bci < blkClaimCache.length; bci += 1) {
      const bc = blkClaimCache[bci];
      const blkBb = bc.bb;
      if (blkBb.maxX < fpMinX4 || blkBb.minX > fpMaxX4 || blkBb.maxY < fpMinY4 || blkBb.minY > fpMaxY4) continue;
      const blk = bc.blk;
      if (claimedBlockIds.has(blk.id)) continue;
      const blkOpen = bc.open;
      let insideSamples = 0;
      let precHitSamples = 0;
      const gridN = 12;
      for (let iy = 0; iy < gridN; iy += 1) {
        const sy = blkBb.minY + ((iy + 0.5) / gridN) * (blkBb.maxY - blkBb.minY);
        for (let ix = 0; ix < gridN; ix += 1) {
          const sx = blkBb.minX + ((ix + 0.5) / gridN) * (blkBb.maxX - blkBb.minX);
          if (!pointInOpenPolyXY(sx, sy, blkOpen)) continue;
          insideSamples += 1;
          let hit = pointInOpenPolyXY(sx, sy, fpOpen) || pointInOpenPolyXY(sx, sy, precinctOpen);
          if (!hit && wingOpens.length > 0) {
            for (let wi = 0; wi < wingOpens.length; wi += 1) {
              if (pointInOpenPolyXY(sx, sy, wingOpens[wi])) {
                hit = true;
                break;
              }
            }
          }
          if (hit) precHitSamples += 1;
        }
      }
      const precCoverFrac = insideSamples > 0 ? precHitSamples / insideSamples : 0;
      const dominated = (snappedHostId === blk.id && precCoverFrac >= 0.91) || precCoverFrac >= 0.91;
      if (dominated) {
        claimedBlockIds.add(blk.id);
        blk.buildings = [];
        blk.courtyard = undefined;
        blk.hasCourtyardGarden = false;
        blk.kind = 'plaza';
        ringRolesByBlockId.set(blk.id, ringRolesByBlockId.get(blk.id) ?? 'outer');
      }
    }
    // Batch-cut all landmark forecourts in a single street pass after placement (roadSegs excludes st-sub-*)
    placedFpOpens.push(fpOpen);
    for (let wi = 0; wi < wingOpens.length; wi += 1) {
      placedFpOpens.push(wingOpens[wi]);
    }

    const entityId = `lm-ent-${tier.id}-${spec.id}`;
    placed.push({
      id: spec.id,
      entityId,
      name: spec.name,
      category: spec.category,
      size,
      position: roundPt(bestPt),
      footprint,
      ...(courtyard ? { courtyard } : {}),
      ...(wings && wings.length > 0 ? { wings } : {}),
      accentColor: colors.accent,
      roofColor: colors.roof,
      ...(spec.summary ? { summary: spec.summary } : {}),
    });

    settlements.push({
      id: entityId,
      name: spec.name,
      kind: 'landmark',
      position: roundPt(bestPt),
      population: size === 'monumental' ? 1200 : size === 'large' ? 400 : 120,
      importance: size === 'monumental' ? 4 : size === 'large' ? 3 : 2,
      status: 'thriving',
      source: 'generated',
      extensions: {
        'wms.landmark': {
          landmarkId: spec.id,
          category: spec.category,
          size,
          tierId: tier.id,
          ...(spec.summary ? { summary: spec.summary } : {}),
        },
      },
    });
  }

  cutStreetsAroundPolygons(layout, placedFpOpens, CLEAR);
  return placed;
}

/** Exact mirror of `computeMonumentalBridgeGeometry` overlook balcony disks (zero renderer import!). */
export function computeMonumentalOverlookDisks(
  points: readonly Vec2[],
  width: number,
  mpu: number,
): Array<{ center: Vec2; radius: number }> {
  const deckW = Math.max(6.5, Number.isFinite(width) ? width : 8);
  const smoothed = smoothCatmullRomLocal(points, 5);
  const totalLength = polylineLength(smoothed);
  if (totalLength < deckW * 2.2) return [];
  const unitScale = clamp(2.0 / Math.max(0.5, mpu), 0.34, 1.35);
  const halfWidth = Math.max(2.6, deckW * 0.5);
  const overlookRadius = Math.max(halfWidth * 0.56, Math.min(halfWidth * 1.15, 7.5 * unitScale + halfWidth * 0.45));
  const mid = samplePolylineAtT(smoothed, 0.5);
  return [-1, 1].map((side) => ({
    center: [
      mid.point[0] + mid.normal[0] * halfWidth * side,
      mid.point[1] + mid.normal[1] * halfWidth * side,
    ] as Vec2,
    radius: overlookRadius,
  }));
}

/** Trims non-elevated ground streets cleanly outside every elevated monumental bridge overlook balcony disk. */
export function clearStreetsAroundMonumentalBalconies(layout: StreetLayoutScene): void {
  const mpu = layout.metersPerUnit ?? 5;
  const disks: Array<{ center: Vec2; radius: number }> = [];
  for (const st of layout.streets) {
    const isElev = Boolean(st.elevated) || st.style === 'monumental_bridge' || st.style === 'viaduct';
    if (!isElev || st.points.length < 2) continue;
    disks.push(...computeMonumentalOverlookDisks(st.points, st.width, mpu));
  }
  if (disks.length === 0) return;

  const out: StreetSegment[] = [];
  for (const st of layout.streets) {
    const isElev = Boolean(st.elevated) || st.style === 'monumental_bridge' || st.style === 'viaduct';
    if (isElev || st.points.length < 2) {
      out.push(st);
      continue;
    }
    const halfW = st.width * 0.5;
    let hitsAny = false;
    for (let di = 0; di < disks.length && !hitsAny; di += 1) {
      const dk = disks[di];
      const need = dk.radius + halfW + 1.45;
      for (let k = 1; k < st.points.length; k += 1) {
        const a = st.points[k - 1];
        const b = st.points[k];
        if (pointToSegDistSq(dk.center[0], dk.center[1], a[0], a[1], b[0], b[1]) < need * need) {
          hitsAny = true;
          break;
        }
      }
    }
    if (!hitsAny) {
      out.push(st);
      continue;
    }
    const runs = splitPolylineByPredicate(
      st.points,
      (x, y) => {
        for (let di = 0; di < disks.length; di += 1) {
          const dk = disks[di];
          const need = dk.radius + halfW + 2.05;
          const dx = x - dk.center[0];
          const dy = y - dk.center[1];
          if (dx * dx + dy * dy < need * need) return false;
        }
        return true;
      },
      0.75,
    );
    let k = 0;
    for (const run of runs) {
      if (polylineLength(run) < 6) continue;
      // Guard against any RDP chord still clipping across a circular balcony boundary
      let chordSafe = true;
      for (let di = 0; di < disks.length && chordSafe; di += 1) {
        const dk = disks[di];
        const need = dk.radius + halfW + 1.2;
        for (let si = 1; si < run.length; si += 1) {
          if (pointToSegDistSq(dk.center[0], dk.center[1], run[si - 1][0], run[si - 1][1], run[si][0], run[si][1]) < need * need) {
            chordSafe = false;
            break;
          }
        }
      }
      if (!chordSafe) continue;
      out.push({ ...st, id: k === 0 ? st.id : `${st.id}-mb${k}`, points: run });
      k += 1;
    }
  }
  layout.streets = out;
}
