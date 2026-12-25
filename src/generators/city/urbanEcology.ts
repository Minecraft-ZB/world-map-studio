/**
 * World Map Studio — Organic City Engine: Step 6f — Poisson-Clustered Urban Trees & Market Stalls
 * (`src/generators/city/urbanEcology.ts`)
 *
 * Pure TypeScript — ZERO React, ZERO DOM, ZERO browser globals.
 */

import type {
  RenderedCityLandmark,
  StreetBlockZone,
  StreetBuildingFootprint,
  StreetMarketStall,
  StreetSegment,
  StreetTreeDot,
} from '../../schema/engine-contract';
import type { Vec2 } from '../../schema/types';
import { clamp, polygonCentroid } from '../../engine/geometry';
import type { Prng } from '../../engine/prng';
import {
  MARKET_AWNING_COLORS,
  mToUClamped,
  r2,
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
  insetConvexPolyFast,
  makeFlatPolyCache,
  openRingWithinDist,
  pointInOpenPolyXY,
  pointInPolyCache,
  pointToSegDistSq,
  type PolyCache,
  signedArea,
} from './geometry';
import {
  insetPolygonByHalfPlanes,
  pointInAnyWater,
  pointNearWallBuffer,
  type WallSegCache,
} from './polylineOps';
import { longestEdgeAngle } from './obstacleBsp';
import type { BuildingCtx } from './buildingContext';

/**
 * 100% Poisson-disk / polar organic clustered trees (ZERO military-parade Cartesian grid rows!):
 * - Emits `clusterId` on every organic cluster of 3–9 varied-radius touching/overlapping trees.
 * - Lush private estate clusters inside `noble_wealthy` blocks & parks/gardens.
 * - STRICTLY 0 trees inside or touching ANY `slum_tenement` block!
 * - Exact keep-out against water, walls, roads, buildings, and landmarks.
 */
interface TreeStructObs {
  open: Vec2[];
  box: BBox4;
  margin: number;
}

interface TreeRoadObs {
  a: Vec2;
  b: Vec2;
  half: number;
  rawHalf?: number;
  box: BBox4;
}

interface TreePlaceState {
  width: number;
  height: number;
  maxTrees: number;
  trees: StreetTreeDot[];
  rng: Prng;
  waterCaches: readonly PolyCache[];
  wtrMinX: number;
  wtrMinY: number;
  wtrMaxX: number;
  wtrMaxY: number;
  wallSegCaches: readonly WallSegCache[];
  wallMinX: number;
  wallMinY: number;
  wallMaxX: number;
  wallMaxY: number;
  slumCaches: Array<{ open: Vec2[]; minX: number; minY: number; maxX: number; maxY: number }>;
  slumGrid: FlatSpatialGrid<number>;
  slumVisit: Int32Array;
  slMinX: number;
  slMinY: number;
  slMaxX: number;
  slMaxY: number;
  structObs: TreeStructObs[];
  structGrid: FlatSpatialGrid<number>;
  structVisit: Int32Array;
  stMinX: number;
  stMinY: number;
  stMaxX: number;
  stMaxY: number;
  roadObs: ReadonlyArray<TreeRoadObs>;
  roadGrid: FlatSpatialGrid<number>;
  roadVisit: Int32Array;
  sharedStamp: { v: number } | null;
  treeGrid: FlatSpatialGrid<number>;
  stamp: number;
  clusterSeq: number;
}

function treeIsPosClean(
  s: TreePlaceState,
  px: number,
  py: number,
  rad: number,
  waterMargin: number,
  insideCache: PolyCache | null,
  checkSlums: boolean,
  checkWater = true,
  checkWalls = true,
  localStructs?: ReadonlyArray<TreeStructObs> | null,
  localRoads?: ReadonlyArray<TreeRoadObs> | null,
): boolean {
  if (px < 6 || px > s.width - 6 || py < 6 || py > s.height - 6) return false;
  if (insideCache && !pointInPolyCache(px, py, insideCache)) return false;

  const tGrid = s.treeGrid;
  const trInv = tGrid.invCell;
  const trCols = tGrid.cols;
  const trMaxC = trCols - 1;
  const trMaxR = tGrid.rows - 1;
  const trCells = tGrid.cells;
  const trees = s.trees;
  const tPad = rad * 2;
  const tfx0 = (px - tPad) * trInv;
  const tfx1 = (px + tPad) * trInv;
  const tfy0 = (py - tPad) * trInv;
  const tfy1 = (py + tPad) * trInv;
  const tgc0 = tfx0 <= 0 ? 0 : tfx0 >= trMaxC ? trMaxC : tfx0 | 0;
  const tgc1 = tfx1 <= 0 ? 0 : tfx1 >= trMaxC ? trMaxC : tfx1 | 0;
  const tgr0 = tfy0 <= 0 ? 0 : tfy0 >= trMaxR ? trMaxR : tfy0 | 0;
  const tgr1 = tfy1 <= 0 ? 0 : tfy1 >= trMaxR ? trMaxR : tfy1 | 0;
  for (let gr = tgr0; gr <= tgr1; gr += 1) {
    const rowOff = gr * trCols;
    for (let gc = tgc0; gc <= tgc1; gc += 1) {
      const bucket = trCells[rowOff + gc];
      if (!bucket) continue;
      for (let bi = 0; bi < bucket.length; bi += 1) {
        const other = trees[bucket[bi]];
        const minD = (rad + other.radius) * 0.58;
        const dx = px - other.position[0];
        const dy = py - other.position[1];
        if (dx * dx + dy * dy < minD * minD) return false;
      }
    }
  }

  if (
    checkSlums &&
    s.slumCaches.length > 0 &&
    px >= s.slMinX - 2 &&
    px <= s.slMaxX + 2 &&
    py >= s.slMinY - 2 &&
    py <= s.slMaxY + 2
  ) {
    const slGrid = s.slumGrid;
    const slInv = slGrid.invCell;
    const slCols = slGrid.cols;
    const slMaxC = slCols - 1;
    const slMaxR = slGrid.rows - 1;
    const slCells = slGrid.cells;
    const slumVisit = s.slumVisit;
    const slumCaches = s.slumCaches;
    const fx0 = (px - 2) * slInv;
    const fx1 = (px + 2) * slInv;
    const fy0 = (py - 2) * slInv;
    const fy1 = (py + 2) * slInv;
    const gc0 = fx0 <= 0 ? 0 : fx0 >= slMaxC ? slMaxC : fx0 | 0;
    const gc1 = fx1 <= 0 ? 0 : fx1 >= slMaxC ? slMaxC : fx1 | 0;
    const gr0 = fy0 <= 0 ? 0 : fy0 >= slMaxR ? slMaxR : fy0 | 0;
    const gr1 = fy1 <= 0 ? 0 : fy1 >= slMaxR ? slMaxR : fy1 | 0;
    const multiS = gc0 !== gc1 || gr0 !== gr1;
    let sCur = 0;
    if (multiS) {
      s.stamp += 1;
      sCur = s.stamp;
    }
    for (let gr = gr0; gr <= gr1; gr += 1) {
      const rowOff = gr * slCols;
      for (let gc = gc0; gc <= gc1; gc += 1) {
        const bucket = slCells[rowOff + gc];
        if (!bucket) continue;
        for (let bi = 0; bi < bucket.length; bi += 1) {
          const sIdx = bucket[bi];
          if (multiS) {
            if (slumVisit[sIdx] === sCur) continue;
            slumVisit[sIdx] = sCur;
          }
          const sc = slumCaches[sIdx];
          if (px < sc.minX - 2 || px > sc.maxX + 2 || py < sc.minY - 2 || py > sc.maxY + 2) continue;
          if (pointInOpenPolyXY(px, py, sc.open) || openRingWithinDist(px, py, sc.open, 1.2)) return false;
        }
      }
    }
  }
  if (
    checkWater &&
    s.waterCaches.length > 0 &&
    px + waterMargin >= s.wtrMinX &&
    px - waterMargin <= s.wtrMaxX &&
    py + waterMargin >= s.wtrMinY &&
    py - waterMargin <= s.wtrMaxY &&
    pointInAnyWater(px, py, s.waterCaches, waterMargin)
  ) {
    return false;
  }
  if (
    checkWalls &&
    s.wallSegCaches.length > 0 &&
    px + 3.6 >= s.wallMinX &&
    px - 3.6 <= s.wallMaxX &&
    py + 3.6 >= s.wallMinY &&
    py - 3.6 <= s.wallMaxY &&
    pointNearWallBuffer(px, py, s.wallSegCaches, 3.6)
  ) {
    return false;
  }

  const rNeed = rad * 0.65;
  if (localStructs !== undefined) {
    if (localStructs) {
      for (let i = 0; i < localStructs.length; i += 1) {
        const ob = localStructs[i];
        const m = ob.margin + rNeed;
        if (px < ob.box.minX - m || px > ob.box.maxX + m || py < ob.box.minY - m || py > ob.box.maxY + m) continue;
        if (pointInOpenPolyXY(px, py, ob.open) || openRingWithinDist(px, py, ob.open, m)) return false;
      }
    }
  } else if (
    s.structObs.length > 0 &&
    px >= s.stMinX - rNeed - 3 &&
    px <= s.stMaxX + rNeed + 3 &&
    py >= s.stMinY - rNeed - 3 &&
    py <= s.stMaxY + rNeed + 3
  ) {
    const stGrid = s.structGrid;
    const stInv = stGrid.invCell;
    const stCols = stGrid.cols;
    const stMaxC = stCols - 1;
    const stMaxR = stGrid.rows - 1;
    const stCells = stGrid.cells;
    const structVisit = s.structVisit;
    const structObs = s.structObs;
    const sPad = rNeed + 3;
    const fx0 = (px - sPad) * stInv;
    const fx1 = (px + sPad) * stInv;
    const fy0 = (py - sPad) * stInv;
    const fy1 = (py + sPad) * stInv;
    const gc0 = fx0 <= 0 ? 0 : fx0 >= stMaxC ? stMaxC : fx0 | 0;
    const gc1 = fx1 <= 0 ? 0 : fx1 >= stMaxC ? stMaxC : fx1 | 0;
    const gr0 = fy0 <= 0 ? 0 : fy0 >= stMaxR ? stMaxR : fy0 | 0;
    const gr1 = fy1 <= 0 ? 0 : fy1 >= stMaxR ? stMaxR : fy1 | 0;
    const multiSt = gc0 !== gc1 || gr0 !== gr1;
    let cur = 0;
    if (multiSt) {
      s.stamp += 1;
      cur = s.stamp;
    }
    for (let gr = gr0; gr <= gr1; gr += 1) {
      const rowOff = gr * stCols;
      for (let gc = gc0; gc <= gc1; gc += 1) {
        const bucket = stCells[rowOff + gc];
        if (!bucket) continue;
        for (let bi = 0; bi < bucket.length; bi += 1) {
          const idx = bucket[bi];
          if (multiSt) {
            if (structVisit[idx] === cur) continue;
            structVisit[idx] = cur;
          }
          const ob = structObs[idx];
          const m = ob.margin + rNeed;
          if (px < ob.box.minX - m || px > ob.box.maxX + m || py < ob.box.minY - m || py > ob.box.maxY + m) continue;
          if (pointInOpenPolyXY(px, py, ob.open) || openRingWithinDist(px, py, ob.open, m)) return false;
        }
      }
    }
  }
  if (localRoads !== undefined) {
    if (localRoads) {
      for (let i = 0; i < localRoads.length; i += 1) {
        const r = localRoads[i];
        const roadHalf = r.rawHalf !== undefined ? r.rawHalf + 0.9 : r.half;
        const m = roadHalf + rad * 0.45;
        if (px < r.box.minX - m || px > r.box.maxX + m || py < r.box.minY - m || py > r.box.maxY + m) continue;
        if (pointToSegDistSq(px, py, r.a[0], r.a[1], r.b[0], r.b[1]) < m * m) return false;
      }
    }
  } else if (s.roadObs.length > 0) {
    const rdGrid = s.roadGrid;
    const rdInv = rdGrid.invCell;
    const rdCols = rdGrid.cols;
    const rdMaxC = rdCols - 1;
    const rdMaxR = rdGrid.rows - 1;
    const rdCells = rdGrid.cells;
    const roadVisit = s.roadVisit;
    const roadObs = s.roadObs;
    const rPad = rad + 4;
    const fx0 = (px - rPad) * rdInv;
    const fx1 = (px + rPad) * rdInv;
    const fy0 = (py - rPad) * rdInv;
    const fy1 = (py + rPad) * rdInv;
    const gc0 = fx0 <= 0 ? 0 : fx0 >= rdMaxC ? rdMaxC : fx0 | 0;
    const gc1 = fx1 <= 0 ? 0 : fx1 >= rdMaxC ? rdMaxC : fx1 | 0;
    const gr0 = fy0 <= 0 ? 0 : fy0 >= rdMaxR ? rdMaxR : fy0 | 0;
    const gr1 = fy1 <= 0 ? 0 : fy1 >= rdMaxR ? rdMaxR : fy1 | 0;
    const multiRd = gc0 !== gc1 || gr0 !== gr1;
    let rCur = 0;
    if (multiRd) {
      rCur = s.sharedStamp ? (s.sharedStamp.v += 1) : (s.stamp += 1);
    }
    for (let gr = gr0; gr <= gr1; gr += 1) {
      const rowOff = gr * rdCols;
      for (let gc = gc0; gc <= gc1; gc += 1) {
        const bucket = rdCells[rowOff + gc];
        if (!bucket) continue;
        for (let bi = 0; bi < bucket.length; bi += 1) {
          const idx = bucket[bi];
          if (multiRd) {
            if (roadVisit[idx] === rCur) continue;
            roadVisit[idx] = rCur;
          }
          const r = roadObs[idx];
          const roadHalf = r.rawHalf !== undefined ? r.rawHalf + 0.9 : r.half;
          const m = roadHalf + rad * 0.45;
          if (px < r.box.minX - m || px > r.box.maxX + m || py < r.box.minY - m || py > r.box.maxY + m) continue;
          if (pointToSegDistSq(px, py, r.a[0], r.a[1], r.b[0], r.b[1]) < m * m) return false;
        }
      }
    }
  }
  return true;
}

function treePreCullBoxFlags(
  s: TreePlaceState,
  ic: PolyCache,
  waterMargin: number,
): {
  sl: boolean;
  wt: boolean;
  wl: boolean;
  structs: TreeStructObs[] | null;
  roads: TreeRoadObs[] | null;
} {
  let sl = false;
  if (s.slumCaches.length > 0 && !(ic.maxX + 4 < s.slMinX || ic.minX - 4 > s.slMaxX || ic.maxY + 4 < s.slMinY || ic.minY - 4 > s.slMaxY)) {
    const slGrid = s.slumGrid;
    const slInv = slGrid.invCell;
    const slCols = slGrid.cols;
    const slMaxC = slCols - 1;
    const slMaxR = slGrid.rows - 1;
    const slCells = slGrid.cells;
    const sfx0 = (ic.minX - 4) * slInv;
    const sfx1 = (ic.maxX + 4) * slInv;
    const sfy0 = (ic.minY - 4) * slInv;
    const sfy1 = (ic.maxY + 4) * slInv;
    const sgc0 = sfx0 <= 0 ? 0 : sfx0 >= slMaxC ? slMaxC : sfx0 | 0;
    const sgc1 = sfx1 <= 0 ? 0 : sfx1 >= slMaxC ? slMaxC : sfx1 | 0;
    const sgr0 = sfy0 <= 0 ? 0 : sfy0 >= slMaxR ? slMaxR : sfy0 | 0;
    const sgr1 = sfy1 <= 0 ? 0 : sfy1 >= slMaxR ? slMaxR : sfy1 | 0;
    for (let gr = sgr0; gr <= sgr1 && !sl; gr += 1) {
      const off = gr * slCols;
      for (let gc = sgc0; gc <= sgc1 && !sl; gc += 1) {
        const bucket = slCells[off + gc];
        if (!bucket) continue;
        for (let bk = 0; bk < bucket.length; bk += 1) {
          const sc = s.slumCaches[bucket[bk]];
          if (!(ic.maxX + 3 < sc.minX || ic.minX - 3 > sc.maxX || ic.maxY + 3 < sc.minY || ic.minY - 3 > sc.maxY)) {
            sl = true;
            break;
          }
        }
      }
    }
  }
  let wt = false;
  for (let wi = 0; wi < s.waterCaches.length; wi += 1) {
    if (!bboxOutsidePolyBands(ic.minX, ic.minY, ic.maxX, ic.maxY, waterMargin + 1, s.waterCaches[wi])) {
      wt = true;
      break;
    }
  }
  let wl = false;
  if (
    s.wallSegCaches.length > 0 &&
    !(ic.maxX + 4.0 < s.wallMinX || ic.minX - 4.0 > s.wallMaxX || ic.maxY + 4.0 < s.wallMinY || ic.minY - 4.0 > s.wallMaxY)
  ) {
    for (let wi = 0; wi < s.wallSegCaches.length; wi += 1) {
      const ws = s.wallSegCaches[wi];
      const pad = ws.halfBuffer + 4.0;
      if (!(ic.maxX + pad < ws.minX || ic.minX - pad > ws.maxX || ic.maxY + pad < ws.minY || ic.minY - pad > ws.maxY)) {
        wl = true;
        break;
      }
    }
  }
  let structs: TreeStructObs[] | null = null;
  if (s.structObs.length > 0 && !(ic.maxX + 6 < s.stMinX || ic.minX - 6 > s.stMaxX || ic.maxY + 6 < s.stMinY || ic.minY - 6 > s.stMaxY)) {
    s.stamp += 1;
    const stp = s.stamp;
    const stGrid = s.structGrid;
    const stInv = stGrid.invCell;
    const stCols = stGrid.cols;
    const stMaxC = stCols - 1;
    const stMaxR = stGrid.rows - 1;
    const stCells = stGrid.cells;
    const structVisit = s.structVisit;
    const structObs = s.structObs;
    const tfx0 = (ic.minX - 6) * stInv;
    const tfx1 = (ic.maxX + 6) * stInv;
    const tfy0 = (ic.minY - 6) * stInv;
    const tfy1 = (ic.maxY + 6) * stInv;
    const tgc0 = tfx0 <= 0 ? 0 : tfx0 >= stMaxC ? stMaxC : tfx0 | 0;
    const tgc1 = tfx1 <= 0 ? 0 : tfx1 >= stMaxC ? stMaxC : tfx1 | 0;
    const tgr0 = tfy0 <= 0 ? 0 : tfy0 >= stMaxR ? stMaxR : tfy0 | 0;
    const tgr1 = tfy1 <= 0 ? 0 : tfy1 >= stMaxR ? stMaxR : tfy1 | 0;
    for (let gr = tgr0; gr <= tgr1; gr += 1) {
      const off = gr * stCols;
      for (let gc = tgc0; gc <= tgc1; gc += 1) {
        const bucket = stCells[off + gc];
        if (!bucket) continue;
        for (let bk = 0; bk < bucket.length; bk += 1) {
          const idx = bucket[bk];
          if (structVisit[idx] === stp) continue;
          structVisit[idx] = stp;
          const ob = structObs[idx];
          const m = ob.margin + 3.0;
          if (ic.maxX + m < ob.box.minX || ic.minX - m > ob.box.maxX || ic.maxY + m < ob.box.minY || ic.minY - m > ob.box.maxY) {
            continue;
          }
          if (!structs) structs = [ob];
          else structs.push(ob);
        }
      }
    }
  }
  let roads: TreeRoadObs[] | null = null;
  if (s.roadObs.length > 0) {
    const rCur = s.sharedStamp ? (s.sharedStamp.v += 1) : (s.stamp += 1);
    const rdGrid = s.roadGrid;
    const rdInv = rdGrid.invCell;
    const rdCols = rdGrid.cols;
    const rdMaxC = rdCols - 1;
    const rdMaxR = rdGrid.rows - 1;
    const rdCells = rdGrid.cells;
    const roadVisit = s.roadVisit;
    const roadObs = s.roadObs;
    const fx0 = (ic.minX - 8) * rdInv;
    const fx1 = (ic.maxX + 8) * rdInv;
    const fy0 = (ic.minY - 8) * rdInv;
    const fy1 = (ic.maxY + 8) * rdInv;
    const gc0 = fx0 <= 0 ? 0 : fx0 >= rdMaxC ? rdMaxC : fx0 | 0;
    const gc1 = fx1 <= 0 ? 0 : fx1 >= rdMaxC ? rdMaxC : fx1 | 0;
    const gr0 = fy0 <= 0 ? 0 : fy0 >= rdMaxR ? rdMaxR : fy0 | 0;
    const gr1 = fy1 <= 0 ? 0 : fy1 >= rdMaxR ? rdMaxR : fy1 | 0;
    for (let gr = gr0; gr <= gr1; gr += 1) {
      const rowOff = gr * rdCols;
      for (let gc = gc0; gc <= gc1; gc += 1) {
        const bucket = rdCells[rowOff + gc];
        if (!bucket) continue;
        for (let bi = 0; bi < bucket.length; bi += 1) {
          const idx = bucket[bi];
          if (roadVisit[idx] === rCur) continue;
          roadVisit[idx] = rCur;
          const r = roadObs[idx];
          const roadHalf = r.rawHalf !== undefined ? r.rawHalf + 0.9 : r.half;
          const m = roadHalf + 2.6;
          if (ic.maxX + m < r.box.minX || ic.minX - m > r.box.maxX || ic.maxY + m < r.box.minY || ic.minY - m > r.box.maxY) {
            continue;
          }
          if (!roads) roads = [r];
          else roads.push(r);
        }
      }
    }
  }
  return { sl, wt, wl, structs, roads };
}

function treeEmitOrganicCluster(
  s: TreePlaceState,
  seedX: number,
  seedY: number,
  minCount: number,
  maxCount: number,
  rMin: number,
  rMax: number,
  kind: StreetTreeDot['kind'],
  waterMargin: number,
  insideCache: PolyCache | null,
  checkSlums: boolean,
  checkWater = true,
  checkWalls = true,
  localStructs?: ReadonlyArray<TreeStructObs> | null,
  localRoads?: ReadonlyArray<TreeRoadObs> | null,
): number {
  const trees = s.trees;
  const maxTrees = s.maxTrees;
  if (trees.length >= maxTrees) return 0;
  const rng = s.rng;
  const target = rng.nextInt(minCount, maxCount);
  const cid = `cl-${kind}-${s.clusterSeq++}`;
  const local: Array<{ x: number; y: number; r: number }> = [];

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const ang = rng.range(0, Math.PI * 2);
    const off = attempt === 0 ? rng.range(0.3, 2.2) : rng.range(1.2, 6.5);
    const ax = seedX + Math.cos(ang) * off;
    const ay = seedY + Math.sin(ang) * off;
    const ar = r2(rng.range(rMin, rMax));
    if (treeIsPosClean(s, ax, ay, ar, waterMargin, insideCache, checkSlums, checkWater, checkWalls, localStructs, localRoads)) {
      const idx = trees.length;
      trees.push({ position: roundPt([ax, ay]), radius: ar, kind, clusterId: cid });
      s.treeGrid.insert(ax - ar, ay - ar, ax + ar, ay + ar, idx);
      local.push({ x: ax, y: ay, r: ar });
      break;
    }
  }
  if (local.length === 0) return 0;

  let fails = 0;
  while (local.length < target && trees.length < maxTrees && fails < target * 2) {
    const parent = local[rng.nextInt(0, local.length - 1)];
    const candR = r2(rng.range(rMin, rMax));
    const ang = rng.range(0, Math.PI * 2);
    const step = rng.range((parent.r + candR) * 0.64, (parent.r + candR) * 1.18);
    const px = parent.x + Math.cos(ang) * step;
    const py = parent.y + Math.sin(ang) * step;
    if (treeIsPosClean(s, px, py, candR, waterMargin, insideCache, checkSlums, checkWater, checkWalls, localStructs, localRoads)) {
      const idx = trees.length;
      trees.push({ position: roundPt([px, py]), radius: candR, kind, clusterId: cid });
      s.treeGrid.insert(px - candR, py - candR, px + candR, py + candR, idx);
      local.push({ x: px, y: py, r: candR });
    } else {
      fails += 1;
    }
  }
  return local.length;
}

export function buildClusteredTrees(
  width: number,
  height: number,
  boundaryRing: readonly Vec2[],
  waterCaches: readonly PolyCache[],
  wallSegCaches: readonly WallSegCache[],
  suburbZones: readonly StreetBlockZone[],
  blocks: readonly StreetBlockZone[],
  rng: Prng,
  buildings: readonly StreetBuildingFootprint[] = [],
  landmarks: readonly RenderedCityLandmark[] = [],
  streets: readonly StreetSegment[] = [],
  maxTrees = 720,
  sharedRoads?: {
    roads: BuildingCtx['roads'];
    roadGrid: FlatSpatialGrid<number>;
    visitR: Int32Array;
    stamp: { v: number };
  },
  isFortress = false,
): StreetTreeDot[] {
  const trees: StreetTreeDot[] = [];
  const boundaryOpen = stripClosingDuplicate(boundaryRing);
  const boundaryBox = bboxOfPts(boundaryOpen);
  const boundaryCx = (boundaryBox.minX + boundaryBox.maxX) * 0.5;
  const boundaryCy = (boundaryBox.minY + boundaryBox.maxY) * 0.5;
  const MAX_TREES = maxTrees;

  const gw = Math.ceil(width + 64);
  const gh = Math.ceil(height + 64);

  const slumCaches: Array<{ open: Vec2[]; minX: number; minY: number; maxX: number; maxY: number }> = [];
  const slumGrid = new FlatSpatialGrid<number>(gw, gh, 48);
  for (let i = 0; i < blocks.length; i += 1) {
    const blk = blocks[i];
    if (
      blk.zoneArchetype === 'slum_tenement' ||
      blk.id === 'plaza-citadel-2f-plinth' ||
      blk.id.includes('citadel-2f-plinth')
    ) {
      const open = stripClosingDuplicate(blk.polygon);
      if (open.length >= 3) {
        const bb = bboxOfPts(open);
        const sIdx = slumCaches.length;
        slumCaches.push({ open, minX: bb.minX, minY: bb.minY, maxX: bb.maxX, maxY: bb.maxY });
        slumGrid.insert(bb.minX - 2, bb.minY - 2, bb.maxX + 2, bb.maxY + 2, sIdx);
      }
    }
  }

  const gardenBlockIds = new Set<string>();
  for (let i = 0; i < blocks.length; i += 1) {
    const blk = blocks[i];
    if (
      blk.zoneArchetype === 'noble_wealthy' ||
      blk.hasCourtyardGarden ||
      blk.kind === 'park' ||
      (!isFortress && blk.courtyard && blk.zoneArchetype !== 'slum_tenement')
    ) {
      gardenBlockIds.add(blk.id);
    }
  }
  const structObs: TreeStructObs[] = [];
  const structGrid = new FlatSpatialGrid<number>(gw, gh, 36);
  const hasGardenBlocks = gardenBlockIds.size > 0;
  for (let bi = 0; bi < buildings.length; bi += 1) {
    const b = buildings[bi];
    let isGardenBld = b.zoneArchetype === 'noble_wealthy' || b.id.startsWith('fs-');
    if (!isGardenBld && hasGardenBlocks) {
      const dash = b.id.lastIndexOf('-');
      if (dash > 3 && gardenBlockIds.has(b.id.slice(3, dash))) isGardenBld = true;
    }
    if (!isGardenBld) continue;
    const open = stripClosingDuplicate(b.polygon);
    if (open.length < 3) continue;
    const box = bboxOfPts(open);
    const idx = structObs.length;
    structObs.push({ open, box, margin: 1.0 });
    structGrid.insert(box.minX - 2, box.minY - 2, box.maxX + 2, box.maxY + 2, idx);
  }
  for (let li = 0; li < landmarks.length; li += 1) {
    const lm = landmarks[li];
    const parts = lm.wings ? [lm.footprint, ...lm.wings] : [lm.footprint];
    for (let pi = 0; pi < parts.length; pi += 1) {
      const open = stripClosingDuplicate(parts[pi]);
      if (open.length < 3) continue;
      const box = bboxOfPts(open);
      const idx = structObs.length;
      structObs.push({ open, box, margin: 2.6 });
      structGrid.insert(box.minX - 4, box.minY - 4, box.maxX + 4, box.maxY + 4, idx);
    }
  }

  let roadObs: ReadonlyArray<TreeRoadObs>;
  let roadGrid: FlatSpatialGrid<number>;
  let roadVisit: Int32Array;
  let sharedStamp: { v: number } | null = null;
  if (sharedRoads) {
    roadObs = sharedRoads.roads;
    roadGrid = sharedRoads.roadGrid;
    roadVisit = sharedRoads.visitR;
    sharedStamp = sharedRoads.stamp;
  } else {
    const localRoadObs: TreeRoadObs[] = [];
    const localRoadGrid = new FlatSpatialGrid<number>(gw, gh, 44);
    for (let si = 0; si < streets.length; si += 1) {
      const st = streets[si];
      if (st.points.length < 2) continue;
      const half = st.width * 0.5 + 0.9;
      for (let k = 1; k < st.points.length; k += 1) {
        const a = st.points[k - 1];
        const b = st.points[k];
        const box = bboxOfSeg(a, b);
        const idx = localRoadObs.length;
        localRoadObs.push({ a, b, half, rawHalf: half - 0.9, box });
        localRoadGrid.insert(box.minX - half - 1, box.minY - half - 1, box.maxX + half + 1, box.maxY + half + 1, idx);
      }
    }
    roadObs = localRoadObs;
    roadGrid = localRoadGrid;
    roadVisit = new Int32Array(Math.max(1, localRoadObs.length));
  }

  let slMinX = Infinity;
  let slMinY = Infinity;
  let slMaxX = -Infinity;
  let slMaxY = -Infinity;
  for (let i = 0; i < slumCaches.length; i += 1) {
    const sc = slumCaches[i];
    if (sc.minX < slMinX) slMinX = sc.minX;
    if (sc.maxX > slMaxX) slMaxX = sc.maxX;
    if (sc.minY < slMinY) slMinY = sc.minY;
    if (sc.maxY > slMaxY) slMaxY = sc.maxY;
  }

  let stMinX = Infinity;
  let stMinY = Infinity;
  let stMaxX = -Infinity;
  let stMaxY = -Infinity;
  for (let i = 0; i < structObs.length; i += 1) {
    const ob = structObs[i].box;
    if (ob.minX < stMinX) stMinX = ob.minX;
    if (ob.maxX > stMaxX) stMaxX = ob.maxX;
    if (ob.minY < stMinY) stMinY = ob.minY;
    if (ob.maxY > stMaxY) stMaxY = ob.maxY;
  }

  let wtrMinX = Infinity;
  let wtrMinY = Infinity;
  let wtrMaxX = -Infinity;
  let wtrMaxY = -Infinity;
  for (let i = 0; i < waterCaches.length; i += 1) {
    const wc = waterCaches[i];
    if (wc.minX < wtrMinX) wtrMinX = wc.minX;
    if (wc.maxX > wtrMaxX) wtrMaxX = wc.maxX;
    if (wc.minY < wtrMinY) wtrMinY = wc.minY;
    if (wc.maxY > wtrMaxY) wtrMaxY = wc.maxY;
  }
  let wallMinX = Infinity;
  let wallMinY = Infinity;
  let wallMaxX = -Infinity;
  let wallMaxY = -Infinity;
  for (let i = 0; i < wallSegCaches.length; i += 1) {
    const ws = wallSegCaches[i];
    const hb = ws.halfBuffer;
    if (ws.minX - hb < wallMinX) wallMinX = ws.minX - hb;
    if (ws.maxX + hb > wallMaxX) wallMaxX = ws.maxX + hb;
    if (ws.minY - hb < wallMinY) wallMinY = ws.minY - hb;
    if (ws.maxY + hb > wallMaxY) wallMaxY = ws.maxY + hb;
  }

  const state: TreePlaceState = {
    width,
    height,
    maxTrees: MAX_TREES,
    trees,
    rng,
    waterCaches,
    wtrMinX,
    wtrMinY,
    wtrMaxX,
    wtrMaxY,
    wallSegCaches,
    wallMinX,
    wallMinY,
    wallMaxX,
    wallMaxY,
    slumCaches,
    slumGrid,
    slumVisit: new Int32Array(Math.max(1, slumCaches.length)),
    slMinX,
    slMinY,
    slMaxX,
    slMaxY,
    structObs,
    structGrid,
    structVisit: new Int32Array(Math.max(1, structObs.length)),
    stMinX,
    stMinY,
    stMaxX,
    stMaxY,
    roadObs,
    roadGrid,
    roadVisit,
    sharedStamp,
    treeGrid: new FlatSpatialGrid<number>(gw, gh, 16),
    stamp: 0,
    clusterSeq: 0,
  };

  const makeQuickInnerCache = (inner: Vec2[]): PolyCache => {
    if (inner.length >= 20) return buildPolyCache(inner);
    let minX = inner[0][0];
    let maxX = minX;
    let minY = inner[0][1];
    let maxY = minY;
    for (let k = 1; k < inner.length; k += 1) {
      const px = inner[k][0];
      const py = inner[k][1];
      if (px < minX) minX = px;
      else if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      else if (py > maxY) maxY = py;
    }
    return makeFlatPolyCache(inner, minX, minY, maxX, maxY, (minX + maxX) * 0.5, (minY + maxY) * 0.5, 0);
  };

  for (let bi = 0; bi < blocks.length; bi += 1) {
    if (trees.length >= MAX_TREES * 0.44) break;
    const blk = blocks[bi];
    if (blk.zoneArchetype === 'slum_tenement' || blk.kind !== 'park') continue;
    const pOpen = stripClosingDuplicate(blk.polygon);
    const inner = insetConvexPolyFast(pOpen, 1.4) ?? insetPolygonByHalfPlanes(pOpen, 1.4);
    if (inner.length < 3) continue;
    const ic = makeQuickInnerCache(inner);
    const fl = treePreCullBoxFlags(state, ic, 1.4);
    const clusters = clamp(Math.round(Math.abs(signedArea(inner)) / 180), 2, 4);
    let placedHere = 0;
    for (let c = 0; c < clusters && trees.length < MAX_TREES * 0.44; c += 1) {
      for (let t = 0; t < 5; t += 1) {
        const sx = rng.range(ic.minX + 1.2, ic.maxX - 1.2);
        const sy = rng.range(ic.minY + 1.2, ic.maxY - 1.2);
        if (!pointInPolyCache(sx, sy, ic)) continue;
        const added = treeEmitOrganicCluster(state, sx, sy, 3, 7, 1.8, 3.6, 'park', 1.4, ic, false, fl.wt, fl.wl, fl.structs, fl.roads);
        if (added > 0) {
          placedHere += added;
          break;
        }
      }
    }
    if (placedHere < 2 && trees.length < MAX_TREES * 0.44) {
      for (let t = 0; t < 6 && placedHere < 3; t += 1) {
        const sx = rng.range(ic.minX + 0.8, ic.maxX - 0.8);
        const sy = rng.range(ic.minY + 0.8, ic.maxY - 0.8);
        if (!pointInPolyCache(sx, sy, ic)) continue;
        placedHere += treeEmitOrganicCluster(state, sx, sy, 2, 4, 1.2, 2.1, 'park', 1.2, ic, false, fl.wt, fl.wl, fl.structs, fl.roads);
      }
    }
  }

  for (let bi = 0; bi < blocks.length; bi += 1) {
    if (trees.length >= MAX_TREES * 0.80) break;
    const blk = blocks[bi];
    if (blk.zoneArchetype !== 'noble_wealthy') continue;
    if (blk.kind === 'farm' || blk.kind === 'plaza' || blk.kind === 'park') continue;
    const nOpen = stripClosingDuplicate(blk.polygon);
    const inner = insetConvexPolyFast(nOpen, 0.9) ?? insetPolygonByHalfPlanes(nOpen, 0.9);
    if (inner.length < 3) continue;
    const ic = makeQuickInnerCache(inner);
    const fl = treePreCullBoxFlags(state, ic, 1.4);
    const numClusters = rng.nextInt(2, 3);
    for (let c = 0; c < numClusters && trees.length < MAX_TREES * 0.80; c += 1) {
      for (let t = 0; t < 4; t += 1) {
        const sx = rng.range(ic.minX + 1.2, ic.maxX - 1.2);
        const sy = rng.range(ic.minY + 1.2, ic.maxY - 1.2);
        if (!pointInPolyCache(sx, sy, ic)) continue;
        const added = treeEmitOrganicCluster(state, sx, sy, 2, 5, 1.5, 3.0, 'park', 1.4, ic, false, fl.wt, fl.wl, fl.structs, fl.roads);
        if (added > 0) break;
      }
    }
  }

  if (!isFortress) {
    for (let bi = 0; bi < blocks.length; bi += 1) {
      if (trees.length >= MAX_TREES * 0.88) break;
      const blk = blocks[bi];
      if (blk.zoneArchetype === 'slum_tenement' || blk.zoneArchetype === 'noble_wealthy' || blk.kind === 'park') continue;
      if (!blk.courtyard || blk.courtyard.length < 3) continue;
      if (blk.hasCourtyardGarden) {
        const cRaw = stripClosingDuplicate(blk.courtyard);
        const cInset = insetConvexPolyFast(cRaw, 1.2) ?? insetPolygonByHalfPlanes(cRaw, 1.2);
        const cc = buildPolyCache(cInset.length >= 3 ? cInset : cRaw);
        if (cc.open.length >= 3) {
          const fl = treePreCullBoxFlags(state, cc, 1.5);
          treeEmitOrganicCluster(state, cc.cx, cc.cy, 3, 5, 1.7, 3.1, 'park', 1.5, cc, false, fl.wt, fl.wl, fl.structs, fl.roads);
        }
      } else if (
        (blk.zoneArchetype === 'residential_middle' || blk.zoneArchetype === 'commercial_bustling' || blk.zoneArchetype === 'royal_civic') &&
        rng.chance(0.28)
      ) {
        const cRaw = stripClosingDuplicate(blk.courtyard);
        if (Math.abs(signedArea(cRaw)) >= 36) {
          const cInset = insetConvexPolyFast(cRaw, 1.4) ?? insetPolygonByHalfPlanes(cRaw, 1.4);
          const cc = buildPolyCache(cInset.length >= 3 ? cInset : cRaw);
          if (cc.open.length >= 3) {
            const fl = treePreCullBoxFlags(state, cc, 1.5);
            treeEmitOrganicCluster(state, cc.cx, cc.cy, 1, 3, 1.4, 2.5, 'park', 1.5, cc, false, fl.wt, fl.wl, fl.structs, fl.roads);
          }
        }
      }
    }
  }

  for (let pass = 0; pass < 2; pass += 1) {
    const src = pass === 0 ? blocks : suburbZones;
    for (let si = 0; si < src.length; si += 1) {
      const sub = src[si];
      if (sub.kind !== 'farm' || trees.length >= MAX_TREES) continue;
      const open = stripClosingDuplicate(sub.polygon);
      if (open.length < 3 || !rng.chance(0.46)) continue;
      const k = rng.nextInt(0, open.length - 1);
      const a = open[k];
      const b = open[(k + 1) % open.length];
      const t = rng.range(0.18, 0.82);
      const sx = a[0] + (b[0] - a[0]) * t;
      const sy = a[1] + (b[1] - a[1]) * t;
      treeEmitOrganicCluster(state, sx, sy, 3, 6, 2.6, 4.8, 'grove', 4.5, null, true);
    }
  }

  const groveCenters = 10;
  for (let g = 0; g < groveCenters && trees.length < MAX_TREES; g += 1) {
    const ang = (g / groveCenters) * Math.PI * 2 + rng.range(-0.26, 0.26);
    const gx = boundaryCx + Math.cos(ang) * ((boundaryBox.maxX - boundaryBox.minX) * 0.56 + rng.range(24, 78));
    const gy = boundaryCy + Math.sin(ang) * ((boundaryBox.maxY - boundaryBox.minY) * 0.56 + rng.range(24, 78));
    if (gx < 24 || gx > width - 24 || gy < 24 || gy > height - 24) continue;
    if (
      gx >= boundaryBox.minX &&
      gx <= boundaryBox.maxX &&
      gy >= boundaryBox.minY &&
      gy <= boundaryBox.maxY &&
      pointInOpenPolyXY(gx, gy, boundaryOpen)
    ) {
      continue;
    }
    if (pointInAnyWater(gx, gy, waterCaches, 12)) continue;
    treeEmitOrganicCluster(state, gx, gy, 5, 9, 3.2, 5.8, 'grove', 5.0, null, false);
  }

  return trees;
}

export function buildMarketStalls(
  blocks: readonly StreetBlockZone[],
  mpu: number,
  rng: Prng,
  landmarks: readonly RenderedCityLandmark[] = [],
  buildings: readonly StreetBuildingFootprint[] = [],
  waterCaches: readonly PolyCache[] = [],
): StreetMarketStall[] {
  const stalls: StreetMarketStall[] = [];
  let count = 0;
  const MAX_STALLS = 96;
  // Crisp readable restrained copperplate market awning tents (4.8m–7.5m × 3.4m–4.8m, strictly in [3m, 8m]!)
  const stallWMin = mToUClamped(4.8, mpu, 0.96, 2.8);
  const stallWMax = mToUClamped(7.5, mpu, 1.48, 3.6);
  const stallHMin = mToUClamped(3.4, mpu, 0.72, 2.0);
  const stallHMax = mToUClamped(4.8, mpu, 1.02, 2.5);

  // Prioritize open stone-paved commercial market plazas, then other open squares, then commercial courtyards (1 pass!)
  const b0: StreetBlockZone[] = [];
  const b1: StreetBlockZone[] = [];
  const b2: StreetBlockZone[] = [];
  const b3: StreetBlockZone[] = [];
  for (let i = 0; i < blocks.length; i += 1) {
    const b = blocks[i];
    if (b.id === 'plaza-citadel-2f-plinth' || b.id.includes('citadel-2f-plinth')) continue;
    if (b.kind === 'plaza') {
      const isSpecial = b.id.startsWith('plaza-bridgehead-') || b.id.startsWith('plaza-ceremonial-');
      if (b.zoneArchetype === 'commercial_bustling') {
        if (!isSpecial) b0.push(b);
        else b1.push(b);
      } else if (!isSpecial) {
        b2.push(b);
      }
    } else if (b.zoneArchetype === 'commercial_bustling' && b.courtyard) {
      b3.push(b);
    }
  }
  const candidates: StreetBlockZone[] = [];
  for (const list of [b0, b1, b2, b3]) {
    for (let i = 0; i < list.length && candidates.length < 18; i += 1) {
      candidates.push(list[i]);
    }
    if (candidates.length >= 18) break;
  }

  const lmPolys: Array<{ open: Vec2[]; box: BBox4 }> = [];
  for (let i = 0; i < landmarks.length; i += 1) {
    const open = stripClosingDuplicate(landmarks[i].footprint);
    if (open.length >= 3) lmPolys.push({ open, box: bboxOfPts(open) });
  }
  const candBoxes = candidates.slice(0, 14).map((c) => bboxOfPts(c.courtyard ?? c.polygon));
  const bBoxes: Array<{ open: Vec2[]; box: BBox4 }> = [];
  if (candBoxes.length > 0) {
    let uMinX = Infinity;
    let uMinY = Infinity;
    let uMaxX = -Infinity;
    let uMaxY = -Infinity;
    for (const cb of candBoxes) {
      if (cb.minX < uMinX) uMinX = cb.minX;
      if (cb.minY < uMinY) uMinY = cb.minY;
      if (cb.maxX > uMaxX) uMaxX = cb.maxX;
      if (cb.maxY > uMaxY) uMaxY = cb.maxY;
    }
    const padX0 = uMinX - 24;
    const padX1 = uMaxX + 24;
    const padY0 = uMinY - 24;
    const padY1 = uMaxY + 24;
    for (let bi = 0; bi < buildings.length; bi += 1) {
      const b = buildings[bi];
      const p0 = b.polygon[0];
      if (!p0 || p0[0] < padX0 || p0[0] > padX1 || p0[1] < padY0 || p0[1] > padY1) continue;
      const open = stripClosingDuplicate(b.polygon);
      if (open.length < 3) continue;
      const box = bboxOfPts(open);
      for (let ci = 0; ci < candBoxes.length; ci += 1) {
        if (bboxGap4(box, candBoxes[ci]) < 4) {
          bBoxes.push({ open, box });
          break;
        }
      }
    }
  }

  const isStallClear = (px: number, py: number, rad: number, innerOpen: readonly Vec2[]): boolean => {
    if (!pointInOpenPolyXY(px, py, innerOpen)) return false;
    if (pointInAnyWater(px, py, waterCaches, rad + 1)) return false;
    const lmPad = rad + 2.5;
    for (let li = 0; li < lmPolys.length; li += 1) {
      const lp = lmPolys[li];
      if (px < lp.box.minX - lmPad || px > lp.box.maxX + lmPad || py < lp.box.minY - lmPad || py > lp.box.maxY + lmPad) continue;
      if (pointInOpenPolyXY(px, py, lp.open) || openRingWithinDist(px, py, lp.open, lmPad)) return false;
    }
    const bPad = rad + 0.8;
    for (let bi = 0; bi < bBoxes.length; bi += 1) {
      const bb = bBoxes[bi];
      if (px < bb.box.minX - bPad - 0.2 || px > bb.box.maxX + bPad + 0.2 || py < bb.box.minY - bPad - 0.2 || py > bb.box.maxY + bPad + 0.2) continue;
      if (pointInOpenPolyXY(px, py, bb.open) || openRingWithinDist(px, py, bb.open, bPad)) return false;
    }
    const minSepSq = rad * 1.85 * (rad * 1.85);
    for (let si = 0; si < stalls.length; si += 1) {
      const dx = stalls[si].center[0] - px;
      const dy = stalls[si].center[1] - py;
      if (dx * dx + dy * dy < minSepSq) return false;
    }
    return true;
  };

  for (const blk of candidates) {
    if (count >= MAX_STALLS) break;
    const rawPoly = stripClosingDuplicate(blk.courtyard ?? blk.polygon);
    const inner = insetConvexPolyFast(rawPoly, 1.6) ?? insetPolygonByHalfPlanes(rawPoly, 1.6);
    if (inner.length < 3) continue;
    const icPt = polygonCentroid(inner);
    const icx = icPt[0];
    const icy = icPt[1];
    const ang = longestEdgeAngle(inner);
    const cs = Math.cos(ang);
    const sn = Math.sin(ang);
    let uMin = Infinity;
    let uMax = -Infinity;
    let vMin = Infinity;
    let vMax = -Infinity;
    for (const p of inner) {
      const du = (p[0] - icx) * cs + (p[1] - icy) * sn;
      const dv = -(p[0] - icx) * sn + (p[1] - icy) * cs;
      if (du < uMin) uMin = du;
      if (du > uMax) uMax = du;
      if (dv < vMin) vMin = dv;
      if (dv > vMax) vMax = dv;
    }
    const uSpan = uMax - uMin;
    const vSpan = vMax - vMin;
    const isDedicatedCommercialSquare =
      blk.kind === 'plaza' &&
      blk.zoneArchetype === 'commercial_bustling' &&
      !blk.id.startsWith('plaza-bridgehead-') &&
      !blk.id.startsWith('plaza-ceremonial-');
    const plazaCap = isDedicatedCommercialSquare ? 26 : 12;
    const pitchU = stallWMax + 0.75;
    const pitchV = stallHMax + 0.95;
    const cols = clamp(Math.floor(uSpan / pitchU), 2, 7);
    const rows = clamp(Math.floor(vSpan / pitchV), 2, 6);
    const centralAisleV = rows >= 4 ? pitchV * 0.55 : pitchV * 0.35;
    const centralAisleU = cols >= 5 ? pitchU * 0.52 : 0;

    let placedHere = 0;
    for (let r = 0; r < rows && placedHere < plazaCap && count < MAX_STALLS; r += 1) {
      const vRel = (r - (rows - 1) * 0.5) * pitchV;
      // Preserve a crisp central pedestrian market aisle dividing the twin double-aisle stall banks!
      if (rows >= 3 && Math.abs(vRel) < centralAisleV * 0.45) continue;
      const vOff = vRel + (vRel >= 0 ? centralAisleV * 0.32 : -centralAisleV * 0.32);
      for (let c = 0; c < cols && placedHere < plazaCap && count < MAX_STALLS; c += 1) {
        const uRel = (c - (cols - 1) * 0.5) * pitchU;
        if (centralAisleU > 0 && Math.abs(uRel) < centralAisleU * 0.55) continue;
        const u = uRel + rng.range(-0.18, 0.18);
        const v = vOff + rng.range(-0.16, 0.16);
        const px = icx + u * cs - v * sn;
        const py = icy + u * sn + v * cs;
        const w = r2(rng.range(stallWMin, stallWMax));
        const h = r2(rng.range(stallHMin, stallHMax));
        if (!isStallClear(px, py, Math.max(w, h) * 0.52, inner)) continue;
        stalls.push({
          center: roundPt([px, py]),
          angle: r2(ang + rng.range(-0.05, 0.05)),
          width: w,
          height: h,
          awningColor: MARKET_AWNING_COLORS[count % MARKET_AWNING_COLORS.length],
        });
        count += 1;
        placedHere += 1;
      }
    }
  }
  return stalls;
}
