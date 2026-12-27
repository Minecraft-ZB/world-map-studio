/**
 * World Map Studio — Organic City Engine: Step 5c — Spatial-Grid Road Snapping & Fixpoint Dead-End Pruner
 * (`src/generators/city/roadPruner.ts`)
 *
 * Pure TypeScript — ZERO React, ZERO DOM, ZERO browser globals.
 */

import type {
  StreetLayoutScene,
  StreetSegment,
  StreetWallRing,
} from '../../schema/engine-contract';
import type { Vec2 } from '../../schema/types';
import { clamp, dist } from '../../engine/geometry';
import { closeRing, roundPt, stripClosingDuplicate } from './shared';
import {
  type BBox4,
  bboxOfPts,
  buildPolyCache,
  type FlatSpatialGrid,
  openRingWithinDist,
  pointInOpenPolyXY,
  pointToSegDistSq,
  type PolyCache,
  polylineWithinDist,
  segSegDistSqXY,
} from './geometry';
import { closestPointOnSeg, pointInAnyWaterMargin, polylineLength } from './polylineOps';
import { computeMonumentalOverlookDisks } from './landmarksAndPlazas';

export interface PruneRoadState {
  layout: StreetLayoutScene;
  walls: readonly StreetWallRing[];
  gates: Vec2[];
  wallRingsOpen: Vec2[][];
  snapCtxInit: boolean;
  wallLines: Array<{ line: Vec2[]; half: number; box: BBox4 }>;
  waterCaches: PolyCache[];
  lmPolys: Array<{ poly: Vec2[]; box: BBox4 }>;
  balconyDisks: Array<{ center: Vec2; radius: number }>;
  hasSeedDirty: boolean;
  workStreets: StreetSegment[];
  nTotal: number;
  boxes: BBox4[];
  boxMinX: Float64Array;
  boxMinY: Float64Array;
  boxMaxX: Float64Array;
  boxMaxY: Float64Array;
  wMinX: number;
  wMaxX: number;
  wMinY: number;
  wMaxY: number;
  inWin: Uint8Array | null;
  allInserted: boolean;
  winIdx: number[];
  extraHalos: BBox4[];
  stGrid: FlatSpatialGrid<number>;
  dead: Uint8Array;
  clean: Uint8Array;
  isFineArr: Uint8Array;
  isPassageArr: Uint8Array;
  isElevatedArr: Uint8Array;
  isBackboneArr: Uint8Array;
  isMultiSegArr: Uint8Array;
  segAx: Float64Array;
  segAy: Float64Array;
  segBx: Float64Array;
  segBy: Float64Array;
  ptsArr: Vec2[][];
  halfWArr: Float64Array;
  maxHalfW: number;
  isQuayArr: Uint8Array;
  isProtArr: Uint8Array;
  isSubArr: Uint8Array;
  idxList: Int32Array;
  idxLen: number;
  arterialIdx: number[];
  stVisit: Int32Array;
  stStamp: number;
  dirtyCellInv: number;
  dirtyCols: number;
  dirtyMaxC: number;
  dirtyMaxR: number;
  dirtyGrid: Uint8Array;
  anyChangedOverall: boolean;
  allChgMinX: number;
  allChgMinY: number;
  allChgMaxX: number;
  allChgMaxY: number;
}

export function pruneNearBorder(p: Vec2): boolean {
  return p[0] < 24 || p[0] > 1576 || p[1] < 24 || p[1] > 976;
}

function pruneNearAnyGate(gates: readonly Vec2[], p: Vec2): boolean {
  const px = p[0];
  const py = p[1];
  for (let gi = 0; gi < gates.length; gi += 1) {
    const dx = gates[gi][0] - px;
    const dy = gates[gi][1] - py;
    if (dx * dx + dy * dy <= 132.25) return true;
  }
  return false;
}

function pruneNearWallAwayFromGate(gates: readonly Vec2[], wallRingsOpen: readonly Vec2[][], p: Vec2): boolean {
  if (pruneNearAnyGate(gates, p)) return false;
  const px = p[0];
  const py = p[1];
  for (let ri = 0; ri < wallRingsOpen.length; ri += 1) {
    if (openRingWithinDist(px, py, wallRingsOpen[ri], 19.0)) return true;
  }
  return false;
}

function pruneIsProtectedStreet(st: StreetSegment): boolean {
  if (st.elevated) return true;
  const id = st.id;
  if (id.charCodeAt(3) === 115 && id.startsWith('st-sub-')) return false;
  return (
    id.startsWith('st-court-') ||
    id.startsWith('st-bridge-') ||
    id.startsWith('st-br-apch-') ||
    id.startsWith('st-br-tie-') ||
    id.startsWith('st-art-open-') ||
    id.startsWith('st-ext-') ||
    id.startsWith('st-rail-ext-') ||
    id.startsWith('st-imp-axis-') ||
    id.startsWith('st-tier-axis-') ||
    id.startsWith('st-dirt-') ||
    id === 'st-island-spine' ||
    id === 'st-plinth-ring' ||
    id === 'st-harbor-quay' ||
    id === 'st-quay-bank-a' ||
    id === 'st-quay-bank-b' ||
    id === 'st-canal-quay-n' ||
    id === 'st-canal-quay-s'
  );
}

function pruneEnsureSnapCtx(s: PruneRoadState): void {
  if (s.snapCtxInit) return;
  s.snapCtxInit = true;
  const CHUNK = 8;
  for (let wi = 0; wi < s.walls.length; wi += 1) {
    const w = s.walls[wi];
    const openR = stripClosingDuplicate(w.outerRing);
    const segs = w.segments ?? [closeRing(openR)];
    const half = w.thickness * 0.5;
    for (let si = 0; si < segs.length; si += 1) {
      const line = segs[si];
      if (line.length < 2) continue;
      const step = line.length > CHUNK + 2 ? CHUNK : line.length - 1;
      for (let start = 0; start < line.length - 1; start += step) {
        const end = Math.min(line.length - 1, start + step);
        const sub = line.slice(start, end + 1);
        s.wallLines.push({ line: sub, half, box: bboxOfPts(sub) });
      }
    }
  }
  s.waterCaches = s.layout.waterFeatures.map((wf) => buildPolyCache(wf.polygon)).filter((c) => c.open.length >= 3);
  s.lmPolys = (s.layout.landmarks ?? [])
    .flatMap((lm) => [lm.footprint, ...(lm.wings ?? [])])
    .map((p) => stripClosingDuplicate(p))
    .filter((p) => p.length >= 3)
    .map((poly) => ({ poly, box: bboxOfPts(poly) }));
  const mpu = s.layout.metersPerUnit ?? 5;
  s.balconyDisks = [];
  for (let si = 0; si < s.layout.streets.length; si += 1) {
    const st = s.layout.streets[si];
    const isElev = Boolean(st.elevated) || st.style === 'monumental_bridge' || st.style === 'viaduct';
    if (isElev && st.points.length >= 2) {
      s.balconyDisks.push(...computeMonumentalOverlookDisks(st.points, st.width, mpu));
    }
  }
}

function pruneSegClearForSnap(s: PruneRoadState, a: Vec2, b: Vec2, roadHalf: number): boolean {
  pruneEnsureSnapCtx(s);
  const steps = Math.max(3, Math.ceil(dist(a, b) / 2.2));
  const waterCaches = s.waterCaches;
  const wallLines = s.wallLines;
  const lmPolys = s.lmPolys;
  const balconyDisks = s.balconyDisks;
  const ax = a[0];
  const ay = a[1];
  const dx = b[0] - ax;
  const dy = b[1] - ay;
  // Test endpoint b first (most blocked snaps land directly inside wall/water/landmark!)
  for (let si = 0; si < steps; si += 1) {
    const step = si === 0 ? steps : si;
    const t = step / steps;
    const px = ax + dx * t;
    const py = ay + dy * t;
    if (waterCaches.length > 0 && pointInAnyWaterMargin(px, py, waterCaches, roadHalf + 2.5)) return false;
    for (let wi = 0; wi < wallLines.length; wi += 1) {
      const wl = wallLines[wi];
      const need = wl.half + roadHalf + 3.4;
      if (px < wl.box.minX - need || px > wl.box.maxX + need || py < wl.box.minY - need || py > wl.box.maxY + need) continue;
      if (polylineWithinDist(px, py, wl.line, need)) return false;
    }
    for (let li = 0; li < lmPolys.length; li += 1) {
      const lp = lmPolys[li];
      const need = roadHalf + 3.6;
      if (px < lp.box.minX - need || px > lp.box.maxX + need || py < lp.box.minY - need || py > lp.box.maxY + need) continue;
      if (pointInOpenPolyXY(px, py, lp.poly) || openRingWithinDist(px, py, lp.poly, need)) return false;
    }
    for (let di = 0; di < balconyDisks.length; di += 1) {
      const dk = balconyDisks[di];
      const need = dk.radius + roadHalf + 1.85;
      const ddx = px - dk.center[0];
      const ddy = py - dk.center[1];
      if (ddx * ddx + ddy * ddy < need * need) return false;
    }
  }
  return true;
}

function pruneSampleArc(pts: readonly Vec2[], cum: readonly number[], s: number): Vec2 {
  if (s <= 0) return pts[0];
  const total = cum[cum.length - 1];
  if (s >= total) return pts[pts.length - 1];
  for (let i = 1; i < cum.length; i += 1) {
    if (s <= cum[i]) {
      const seg = Math.max(1e-9, cum[i] - cum[i - 1]);
      const u = clamp((s - cum[i - 1]) / seg, 0, 1);
      return roundPt([
        pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * u,
        pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * u,
      ]);
    }
  }
  return pts[pts.length - 1];
}

function pruneSliceByArc(pts: readonly Vec2[], cum: readonly number[], s0: number, s1: number): Vec2[] {
  if (s1 <= s0 + 0.5) return [];
  const res: Vec2[] = [pruneSampleArc(pts, cum, s0)];
  for (let i = 1; i < pts.length - 1; i += 1) {
    if (cum[i] > s0 + 0.4 && cum[i] < s1 - 0.4) {
      res.push(pts[i]);
    }
  }
  const endP = pruneSampleArc(pts, cum, s1);
  if (dist(res[res.length - 1], endP) > 0.4) res.push(endP);
  return res;
}

function pruneInsertStreetToGrid(s: PruneRoadState, idx: number, st: StreetSegment, pad: number): void {
  const pts = st.points;
  if (pts.length < 2 || st.elevated) return;
  const grid = s.stGrid;
  if (pts.length === 2) {
    const a = pts[0];
    const b = pts[1];
    const dx = Math.abs(b[0] - a[0]);
    const dy = Math.abs(b[1] - a[1]);
    if (dx > 36 && dy > 36) {
      const steps = Math.min(8, Math.ceil((dx > dy ? dx : dy) / 32));
      const invS = 1 / steps;
      const vx = b[0] - a[0];
      const vy = b[1] - a[1];
      let px = a[0];
      let py = a[1];
      for (let k = 1; k <= steps; k += 1) {
        const nx = a[0] + vx * (k * invS);
        const ny = a[1] + vy * (k * invS);
        grid.insert(
          (px < nx ? px : nx) - pad,
          (py < ny ? py : ny) - pad,
          (px > nx ? px : nx) + pad,
          (py > ny ? py : ny) + pad,
          idx,
        );
        px = nx;
        py = ny;
      }
    } else {
      const box = s.boxes[idx];
      grid.insert(box.minX - pad, box.minY - pad, box.maxX + pad, box.maxY + pad, idx);
    }
  } else {
    for (let k = 1; k < pts.length; k += 1) {
      const a = pts[k - 1];
      const b = pts[k];
      const x0 = a[0] < b[0] ? a[0] : b[0];
      const x1 = a[0] > b[0] ? a[0] : b[0];
      const y0 = a[1] < b[1] ? a[1] : b[1];
      const y1 = a[1] > b[1] ? a[1] : b[1];
      grid.insert(x0 - pad, y0 - pad, x1 + pad, y1 + pad, idx);
    }
  }
}

export function pruneInitStreetMeta(s: PruneRoadState, i: number): void {
  const st = s.workStreets[i];
  const hw = st.width * 0.5;
  s.halfWArr[i] = hw;
  if (hw > s.maxHalfW) s.maxHalfW = hw;
  const pts = st.points;
  s.ptsArr[i] = pts;
  const kind = st.kind;
  if (kind === 'passage') {
    s.isFineArr[i] = 1;
    s.isPassageArr[i] = 1;
  } else if (kind === 'alley') {
    s.isFineArr[i] = 1;
  } else if (kind === 'arterial' || kind === 'street') {
    s.isBackboneArr[i] = 1;
  }
  if (st.elevated) s.isElevatedArr[i] = 1;
  const id = st.id;
  if (id.charCodeAt(3) === 115 && id.startsWith('st-sub-')) {
    s.isSubArr[i] = 1;
  } else {
    if (pruneIsProtectedStreet(st)) s.isProtArr[i] = 1;
    if (id.startsWith('st-quay-') || id.startsWith('st-canal-quay-') || id === 'st-harbor-quay') {
      s.isQuayArr[i] = 1;
    }
  }
  if (pts.length < 2) {
    s.dead[i] = 1;
    return;
  }
  if (pts.length > 2) {
    s.isMultiSegArr[i] = 1;
  } else {
    s.segAx[i] = pts[0][0];
    s.segAy[i] = pts[0][1];
    s.segBx[i] = pts[1][0];
    s.segBy[i] = pts[1][1];
  }
  if (kind === 'arterial' && !st.elevated) s.arterialIdx.push(i);
  pruneInsertStreetToGrid(s, i, st, hw + 0.5);
}

function pruneEnsureAllInGrid(s: PruneRoadState): void {
  if (s.allInserted || !s.inWin) return;
  s.allInserted = true;
  const inWin = s.inWin;
  for (let i = 0; i < s.nTotal; i += 1) {
    if (!inWin[i]) {
      inWin[i] = 1;
      s.winIdx.push(i);
      pruneInitStreetMeta(s, i);
    }
  }
  const list = s.idxList;
  for (let i = 0; i < s.nTotal; i += 1) list[i] = i;
  s.idxLen = s.nTotal;
}

export function pruneStampDirtyGrid(s: PruneRoadState, b: BBox4, val: number): void {
  const inv = s.dirtyCellInv;
  const maxC = s.dirtyMaxC;
  const maxR = s.dirtyMaxR;
  const cols = s.dirtyCols;
  const grid = s.dirtyGrid;
  const fx0 = (b.minX - 10) * inv;
  const fx1 = (b.maxX + 10) * inv;
  const fy0 = (b.minY - 10) * inv;
  const fy1 = (b.maxY + 10) * inv;
  const c0 = fx0 <= 0 ? 0 : fx0 >= maxC ? maxC : fx0 | 0;
  const c1 = fx1 <= 0 ? 0 : fx1 >= maxC ? maxC : fx1 | 0;
  const r0 = fy0 <= 0 ? 0 : fy0 >= maxR ? maxR : fy0 | 0;
  const r1 = fy1 <= 0 ? 0 : fy1 >= maxR ? maxR : fy1 | 0;
  for (let r = r0; r <= r1; r += 1) {
    const off = r * cols;
    for (let c = c0; c <= c1; c += 1) grid[off + c] = val;
  }
}

function pruneIsNearDirtyVal(s: PruneRoadState, b: BBox4, minVal: number): boolean {
  const inv = s.dirtyCellInv;
  const maxC = s.dirtyMaxC;
  const maxR = s.dirtyMaxR;
  const cols = s.dirtyCols;
  const grid = s.dirtyGrid;
  const fx0 = b.minX * inv;
  const fx1 = b.maxX * inv;
  const fy0 = b.minY * inv;
  const fy1 = b.maxY * inv;
  const c0 = fx0 <= 0 ? 0 : fx0 >= maxC ? maxC : fx0 | 0;
  const c1 = fx1 <= 0 ? 0 : fx1 >= maxC ? maxC : fx1 | 0;
  const r0 = fy0 <= 0 ? 0 : fy0 >= maxR ? maxR : fy0 | 0;
  const r1 = fy1 <= 0 ? 0 : fy1 >= maxR ? maxR : fy1 | 0;
  for (let r = r0; r <= r1; r += 1) {
    const off = r * cols;
    for (let c = c0; c <= c1; c += 1) {
      if (grid[off + c] >= minVal) return true;
    }
  }
  return false;
}

function pruneMarkChangedBox(s: PruneRoadState, b: BBox4, curDirtyVal: number): void {
  if (b.minX < s.allChgMinX) s.allChgMinX = b.minX;
  if (b.minY < s.allChgMinY) s.allChgMinY = b.minY;
  if (b.maxX > s.allChgMaxX) s.allChgMaxX = b.maxX;
  if (b.maxY > s.allChgMaxY) s.allChgMaxY = b.maxY;
  if (!s.allInserted && (b.minX < s.wMinX + 150 || b.maxX > s.wMaxX - 150 || b.minY < s.wMinY + 150 || b.maxY > s.wMaxY - 150)) {
    pruneEnsureAllInGrid(s);
  }
  pruneStampDirtyGrid(s, b, curDirtyVal);
}

function pruneEnsureEndpointInGrid(s: PruneRoadState, ep0: number, ep1: number): void {
  if (s.allInserted) return;
  let covered = ep0 >= s.wMinX + 20 && ep0 <= s.wMaxX - 20 && ep1 >= s.wMinY + 20 && ep1 <= s.wMaxY - 20;
  if (!covered) {
    const extraHalos = s.extraHalos;
    for (let hi = 0; hi < extraHalos.length; hi += 1) {
      const h = extraHalos[hi];
      if (ep0 >= h.minX + 20 && ep0 <= h.maxX - 20 && ep1 >= h.minY + 20 && ep1 <= h.maxY - 20) {
        covered = true;
        break;
      }
    }
  }
  if (!covered) pruneEnsureAllInGrid(s);
}

function pruneFineEndConnected(s: PruneRoadState, i: number, ep0: number, ep1: number): boolean {
  const stHalf = s.halfWArr[i];
  const qPad = stHalf + 1.5;
  const stFineHalf = stHalf > 0.35 ? stHalf : 0.35;
  const grid = s.stGrid;
  const gInv = grid.invCell;
  const gCols = grid.cols;
  const gMaxC = gCols - 1;
  const gMaxR = grid.rows - 1;
  const gCells = grid.cells;
  const fx0 = (ep0 - qPad) * gInv;
  const fx1 = (ep0 + qPad) * gInv;
  const fy0 = (ep1 - qPad) * gInv;
  const fy1 = (ep1 + qPad) * gInv;
  const c0 = fx0 <= 0 ? 0 : fx0 >= gMaxC ? gMaxC : fx0 | 0;
  const c1 = fx1 <= 0 ? 0 : fx1 >= gMaxC ? gMaxC : fx1 | 0;
  const r0 = fy0 <= 0 ? 0 : fy0 >= gMaxR ? gMaxR : fy0 | 0;
  const r1 = fy1 <= 0 ? 0 : fy1 >= gMaxR ? gMaxR : fy1 | 0;
  const multiCell = c0 !== c1 || r0 !== r1;
  const dead = s.dead;
  const stVisit = s.stVisit;
  const halfWArr = s.halfWArr;
  const boxMinX = s.boxMinX;
  const boxMinY = s.boxMinY;
  const boxMaxX = s.boxMaxX;
  const boxMaxY = s.boxMaxY;
  const ptsArr = s.ptsArr;
  const isMultiSegArr = s.isMultiSegArr;
  const segAx = s.segAx;
  const segAy = s.segAy;
  const segBx = s.segBx;
  const segBy = s.segBy;
  let cur = 0;
  if (multiCell) {
    s.stStamp += 1;
    cur = s.stStamp;
  }
  for (let gr = r0; gr <= r1; gr += 1) {
    const rowOff = gr * gCols;
    for (let gc = c0; gc <= c1; gc += 1) {
      const bucket = gCells[rowOff + gc];
      if (!bucket) continue;
      for (let bi2 = 0; bi2 < bucket.length; bi2 += 1) {
        const j = bucket[bi2];
        if (j === i || dead[j]) continue;
        if (multiCell) {
          if (stVisit[j] === cur) continue;
          stVisit[j] = cur;
        }
        const directTol = halfWArr[j] + stFineHalf + 0.45;
        if (
          ep0 < boxMinX[j] - directTol ||
          ep0 > boxMaxX[j] + directTol ||
          ep1 < boxMinY[j] - directTol ||
          ep1 > boxMaxY[j] + directTol
        ) {
          continue;
        }
        if (isMultiSegArr[j] === 0) {
          const ax = segAx[j];
          const ay = segAy[j];
          const dx = segBx[j] - ax;
          const dy = segBy[j] - ay;
          const l2 = dx * dx + dy * dy;
          let u = l2 > 1e-12 ? ((ep0 - ax) * dx + (ep1 - ay) * dy) / l2 : 0;
          if (u < 0) u = 0;
          else if (u > 1) u = 1;
          const qx = ep0 - (ax + dx * u);
          const qy = ep1 - (ay + dy * u);
          if (qx * qx + qy * qy <= directTol * directTol) return true;
        } else if (polylineWithinDist(ep0, ep1, ptsArr[j], directTol)) {
          return true;
        }
      }
    }
  }
  return false;
}

function pruneCoarseEndConnected(
  s: PruneRoadState,
  i: number,
  pts: readonly Vec2[],
  ep0: number,
  ep1: number,
  atStart: boolean,
): boolean {
  let ux = 0;
  let uy = 0;
  let hasUnit = false;
  const stHalf = s.halfWArr[i];
  const qPad = stHalf + 3.8;
  const stFineHalf = stHalf > 0.35 ? stHalf : 0.35;
  const perpTol = stHalf + 1.8;
  const grid = s.stGrid;
  const gInv = grid.invCell;
  const gCols = grid.cols;
  const gMaxC = gCols - 1;
  const gMaxR = grid.rows - 1;
  const gCells = grid.cells;
  const fx0 = (ep0 - qPad) * gInv;
  const fx1 = (ep0 + qPad) * gInv;
  const fy0 = (ep1 - qPad) * gInv;
  const fy1 = (ep1 + qPad) * gInv;
  const c0 = fx0 <= 0 ? 0 : fx0 >= gMaxC ? gMaxC : fx0 | 0;
  const c1 = fx1 <= 0 ? 0 : fx1 >= gMaxC ? gMaxC : fx1 | 0;
  const r0 = fy0 <= 0 ? 0 : fy0 >= gMaxR ? gMaxR : fy0 | 0;
  const r1 = fy1 <= 0 ? 0 : fy1 >= gMaxR ? gMaxR : fy1 | 0;
  const multiCell = c0 !== c1 || r0 !== r1;
  const dead = s.dead;
  const stVisit = s.stVisit;
  const halfWArr = s.halfWArr;
  const boxMinX = s.boxMinX;
  const boxMinY = s.boxMinY;
  const boxMaxX = s.boxMaxX;
  const boxMaxY = s.boxMaxY;
  const ptsArr = s.ptsArr;
  const isFineArr = s.isFineArr;
  const isQuayArr = s.isQuayArr;
  let cur = 0;
  if (multiCell) {
    s.stStamp += 1;
    cur = s.stStamp;
  }
  for (let gr = r0; gr <= r1; gr += 1) {
    const rowOff = gr * gCols;
    for (let gc = c0; gc <= c1; gc += 1) {
      const bucket = gCells[rowOff + gc];
      if (!bucket) continue;
      for (let bi2 = 0; bi2 < bucket.length; bi2 += 1) {
        const j = bucket[bi2];
        if (j === i || dead[j]) continue;
        if (multiCell) {
          if (stVisit[j] === cur) continue;
          stVisit[j] = cur;
        }
        const oHalf = halfWArr[j];
        const isFinePair = isFineArr[j] === 1;
        const directTol = isFinePair
          ? oHalf + stFineHalf + 0.45
          : isQuayArr[j] === 1
            ? (stHalf > oHalf ? stHalf : oHalf) + 1.8
            : oHalf + 1.5;
        const alongTol = oHalf + 0.8;
        const maxCheck = isFinePair ? directTol : directTol > perpTol + alongTol ? directTol : perpTol + alongTol;
        if (
          ep0 < boxMinX[j] - maxCheck ||
          ep0 > boxMaxX[j] + maxCheck ||
          ep1 < boxMinY[j] - maxCheck ||
          ep1 > boxMaxY[j] + maxCheck
        ) {
          continue;
        }
        const opts2 = ptsArr[j];
        let bestD2: number;
        let bestQx: number;
        let bestQy: number;
        if (opts2.length === 2) {
          const a = opts2[0];
          const b = opts2[1];
          const sdx = b[0] - a[0];
          const sdy = b[1] - a[1];
          const l2 = sdx * sdx + sdy * sdy;
          let u = l2 > 1e-9 ? ((ep0 - a[0]) * sdx + (ep1 - a[1]) * sdy) / l2 : 0;
          if (u < 0) u = 0;
          else if (u > 1) u = 1;
          bestQx = a[0] + sdx * u;
          bestQy = a[1] + sdy * u;
          const qdx = ep0 - bestQx;
          const qdy = ep1 - bestQy;
          bestD2 = qdx * qdx + qdy * qdy;
        } else {
          bestD2 = Infinity;
          bestQx = 0;
          bestQy = 0;
          for (let k = 1; k < opts2.length; k += 1) {
            const a = opts2[k - 1];
            const b = opts2[k];
            const sdx = b[0] - a[0];
            const sdy = b[1] - a[1];
            const l2 = sdx * sdx + sdy * sdy;
            let u = l2 > 1e-9 ? ((ep0 - a[0]) * sdx + (ep1 - a[1]) * sdy) / l2 : 0;
            if (u < 0) u = 0;
            else if (u > 1) u = 1;
            const qx = a[0] + sdx * u;
            const qy = a[1] + sdy * u;
            const d2 = (ep0 - qx) * (ep0 - qx) + (ep1 - qy) * (ep1 - qy);
            if (d2 < bestD2) {
              bestD2 = d2;
              bestQx = qx;
              bestQy = qy;
            }
          }
        }
        if (bestD2 <= directTol * directTol) return true;
        if (isFinePair) continue;
        if (bestD2 > (perpTol + alongTol) * (perpTol + alongTol)) continue;
        if (!hasUnit) {
          const adj = atStart ? pts[1] : pts[pts.length - 2];
          const tdx = ep0 - adj[0];
          const tdy = ep1 - adj[1];
          const tLen = Math.sqrt(tdx * tdx + tdy * tdy);
          ux = tLen > 1e-6 ? tdx / tLen : 1;
          uy = tLen > 1e-6 ? tdy / tLen : 0;
          hasUnit = true;
        }
        const vx = bestQx - ep0;
        const vy = bestQy - ep1;
        const along = Math.abs(vx * ux + vy * uy);
        const perp = Math.abs(-vx * uy + vy * ux);
        if (along <= alongTol && perp <= perpTol) return true;
      }
    }
  }
  return false;
}

function pruneCheckAcuteWedge(s: PruneRoadState, i: number, st: StreetSegment, p0: Vec2, p1: Vec2): boolean {
  const artIdx = s.arterialIdx;
  if (artIdx.length < 2) return false;
  const hitArts: number[] = [];
  const dead = s.dead;
  const boxes = s.boxes;
  const workStreets = s.workStreets;
  const stW = st.width;
  const p0x = p0[0];
  const p0y = p0[1];
  const p1x = p1[0];
  const p1y = p1[1];
  for (let ai = 0; ai < artIdx.length; ai += 1) {
    const j = artIdx[ai];
    if (j === i || dead[j]) continue;
    const o = workStreets[j];
    const tol = (stW > o.width ? stW : o.width) * 0.5 + 1.8;
    const ob = boxes[j];
    const near0 =
      p0x >= ob.minX - tol &&
      p0x <= ob.maxX + tol &&
      p0y >= ob.minY - tol &&
      p0y <= ob.maxY + tol &&
      polylineWithinDist(p0x, p0y, o.points, tol);
    if (near0) {
      hitArts.push(j);
      continue;
    }
    const near1 =
      p1x >= ob.minX - tol &&
      p1x <= ob.maxX + tol &&
      p1y >= ob.minY - tol &&
      p1y <= ob.maxY + tol &&
      polylineWithinDist(p1x, p1y, o.points, tol);
    if (near1) hitArts.push(j);
  }
  if (hitArts.length < 2) return false;
  for (let a = 0; a < hitArts.length; a += 1) {
    const sA = workStreets[hitArts[a]].points;
    const dAx = sA[sA.length - 1][0] - sA[0][0];
    const dAy = sA[sA.length - 1][1] - sA[0][1];
    const lA = Math.hypot(dAx, dAy);
    if (lA < 1e-4) continue;
    for (let b = a + 1; b < hitArts.length; b += 1) {
      const sB = workStreets[hitArts[b]].points;
      const dBx = sB[sB.length - 1][0] - sB[0][0];
      const dBy = sB[sB.length - 1][1] - sB[0][1];
      const lB = Math.hypot(dBx, dBy);
      if (lB < 1e-4) continue;
      if (Math.abs((dAx * dBx + dAy * dBy) / (lA * lB)) > 0.866) return true;
    }
  }
  return false;
}

function pruneTrySnapEnd(
  s: PruneRoadState,
  i: number,
  pts: Vec2[],
  isSub: boolean,
  atStart: boolean,
): Vec2 | null {
  const ep = atStart ? pts[0] : pts[pts.length - 1];
  const prev = atStart ? pts[1] : pts[pts.length - 2];
  const ep0 = ep[0];
  const ep1 = ep[1];
  const dx = ep0 - prev[0];
  const dy = ep1 - prev[1];
  const dLen = Math.hypot(dx, dy);
  if (dLen < 1e-4) return null;
  const ux = dx / dLen;
  const uy = dy / dLen;
  const maxSnap = s.isPassageArr[i] === 1 ? 10.0 : isSub ? 14.0 : 28.0;
  const rdx = ux * maxSnap;
  const rdy = uy * maxSnap;
  const rayEndX = ep0 + rdx;
  const rayEndY = ep1 + rdy;
  let bestD = maxSnap;
  let bestPt: Vec2 | null = null;
  let bestProjD = maxSnap < 4.8 ? maxSnap : 4.8;
  let bestProjPt: Vec2 | null = null;
  s.stStamp += 1;
  const sCur = s.stStamp;
  const grid = s.stGrid;
  const gInv = grid.invCell;
  const gCols = grid.cols;
  const gMaxC = gCols - 1;
  const gMaxR = grid.rows - 1;
  const gCells = grid.cells;
  const rMinX = ep0 < rayEndX ? ep0 : rayEndX;
  const rMaxX = ep0 > rayEndX ? ep0 : rayEndX;
  const rMinY = ep1 < rayEndY ? ep1 : rayEndY;
  const rMaxY = ep1 > rayEndY ? ep1 : rayEndY;
  const sfx0 = (rMinX - 6) * gInv;
  const sfx1 = (rMaxX + 6) * gInv;
  const sfy0 = (rMinY - 6) * gInv;
  const sfy1 = (rMaxY + 6) * gInv;
  const sc0 = sfx0 <= 0 ? 0 : sfx0 >= gMaxC ? gMaxC : sfx0 | 0;
  const sc1 = sfx1 <= 0 ? 0 : sfx1 >= gMaxC ? gMaxC : sfx1 | 0;
  const sr0 = sfy0 <= 0 ? 0 : sfy0 >= gMaxR ? gMaxR : sfy0 | 0;
  const sr1 = sfy1 <= 0 ? 0 : sfy1 >= gMaxR ? gMaxR : sfy1 | 0;
  const dead = s.dead;
  const stVisit = s.stVisit;
  const boxes = s.boxes;
  const ptsArr = s.ptsArr;
  const roadHalf = s.halfWArr[i];
  const rMinX5 = rMinX - 5;
  const rMaxX5 = rMaxX + 5;
  const rMinY5 = rMinY - 5;
  const rMaxY5 = rMaxY + 5;
  for (let gr = sr0; gr <= sr1; gr += 1) {
    const rowOff = gr * gCols;
    for (let gc = sc0; gc <= sc1; gc += 1) {
      const bucket = gCells[rowOff + gc];
      if (!bucket) continue;
      for (let bk = 0; bk < bucket.length; bk += 1) {
        const j = bucket[bk];
        if (j === i || dead[j] || stVisit[j] === sCur) continue;
        stVisit[j] = sCur;
        const ob2 = boxes[j];
        if (rMaxX5 < ob2.minX || rMinX5 > ob2.maxX || rMaxY5 < ob2.minY || rMinY5 > ob2.maxY) {
          continue;
        }
        const opts2 = ptsArr[j];
        for (let k = 1; k < opts2.length; k += 1) {
          const oa = opts2[k - 1];
          const ob = opts2[k];
          const oax = oa[0];
          const obx = ob[0];
          const oMinX = oax < obx ? oax : obx;
          const oMaxX = oax > obx ? oax : obx;
          if (oMaxX < rMinX5 || oMinX > rMaxX5) continue;
          const oay = oa[1];
          const oby = ob[1];
          const oMinY = oay < oby ? oay : oby;
          const oMaxY = oay > oby ? oay : oby;
          if (oMaxY < rMinY5 || oMinY > rMaxY5) continue;
          const sdx = obx - oax;
          const sdy = oby - oay;
          const den = rdx * sdy - rdy * sdx;
          if (den < -1e-12 || den > 1e-12) {
            const ox = oax - ep0;
            const oy = oay - ep1;
            const t = (ox * sdy - oy * sdx) / den;
            if (t > 0.005 && t < 1 - 1e-7) {
              const u = (ox * rdy - oy * rdx) / den;
              if (u > 1e-7 && u < 1 - 1e-7) {
                const hitD = t * maxSnap;
                if (hitD < bestD) {
                  const cand: Vec2 = roundPt([ep0 + ux * hitD, ep1 + uy * hitD]);
                  if (pruneSegClearForSnap(s, ep, cand, roadHalf)) {
                    bestD = hitD;
                    bestPt = cand;
                  }
                }
              }
            }
          }
          if (!bestPt && ep0 + bestProjD >= oMinX && ep0 - bestProjD <= oMaxX && ep1 + bestProjD >= oMinY && ep1 - bestProjD <= oMaxY) {
            const qd2 = pointToSegDistSq(ep0, ep1, oax, oay, obx, oby);
            if (qd2 > 0.0025 && qd2 < bestProjD * bestProjD) {
              const q = closestPointOnSeg(ep, oa, ob);
              const qd = Math.sqrt(qd2);
              const cand = roundPt(q);
              if (pruneSegClearForSnap(s, ep, cand, roadHalf)) {
                bestProjD = qd;
                bestProjPt = cand;
              }
            }
          }
        }
      }
    }
  }
  const chosen = bestPt ?? bestProjPt;
  if (chosen) {
    const cLen = Math.hypot(chosen[0] - ep0, chosen[1] - ep1);
    const cCos = cLen > 1e-6 ? ((chosen[0] - ep0) * ux + (chosen[1] - ep1) * uy) / cLen : 1;
    const prev2 = pts.length >= 3 ? (atStart ? pts[2] : pts[pts.length - 3]) : null;
    let prevTurnOk = dist(prev, chosen) >= 1.2;
    if (prevTurnOk && prev2) {
      const p1x = prev[0] - prev2[0];
      const p1y = prev[1] - prev2[1];
      const p2x = chosen[0] - prev[0];
      const p2y = chosen[1] - prev[1];
      const l1 = Math.hypot(p1x, p1y);
      const l2p = Math.hypot(p2x, p2y);
      if (l1 > 1e-6 && l2p > 1e-6 && (p1x * p2x + p1y * p2y) / (l1 * l2p) < -0.1) {
        prevTurnOk = false;
      }
    }
    const wantReplace = bestPt !== null || cCos < -0.1 || (cCos >= 0.96 && cLen <= 14);
    if (wantReplace && prevTurnOk && (bestPt !== null || pruneSegClearForSnap(s, prev, chosen, roadHalf))) {
      if (atStart) pts[0] = chosen;
      else pts[pts.length - 1] = chosen;
    } else if (cCos >= -0.1) {
      if (atStart) pts.unshift(chosen);
      else pts.push(chosen);
    } else {
      return null;
    }
    while (pts.length > 2 && dist(pts[0], pts[1]) < 0.15) pts.splice(1, 1);
    while (pts.length > 2 && dist(pts[pts.length - 1], pts[pts.length - 2]) < 0.15) pts.splice(pts.length - 2, 1);
    return chosen;
  }
  return null;
}

/** Zero-alloc exact parameter t in [0, 1] on segment A of the closest/crossing point with segment B. */
export function segSegClosestArcT(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): number {
  const rx = bx - ax;
  const ry = by - ay;
  const sx = dx - cx;
  const sy = dy - cy;
  const den = rx * sy - ry * sx;
  if (den < -1e-12 || den > 1e-12) {
    const qx = cx - ax;
    const qy = cy - ay;
    const t = (qx * sy - qy * sx) / den;
    if (t > 1e-7 && t < 1 - 1e-7) {
      const u = (qx * ry - qy * rx) / den;
      if (u > 1e-7 && u < 1 - 1e-7) return t;
    }
  }
  const rLen2 = rx * rx + ry * ry;
  const sLen2 = sx * sx + sy * sy;
  // Candidate 1: a0 -> B
  let bestD2 = pointToSegDistSq(ax, ay, cx, cy, dx, dy);
  let bestT = 0;
  // Candidate 2: a1 -> B
  const d1 = pointToSegDistSq(bx, by, cx, cy, dx, dy);
  if (d1 < bestD2) {
    bestD2 = d1;
    bestT = 1;
  }
  // Candidate 3: c -> A
  if (rLen2 > 1e-12) {
    let tc = ((cx - ax) * rx + (cy - ay) * ry) / rLen2;
    if (tc < 0) tc = 0;
    else if (tc > 1) tc = 1;
    const ex = cx - (ax + rx * tc);
    const ey = cy - (ay + ry * tc);
    const dc = ex * ex + ey * ey;
    if (dc < bestD2) {
      bestD2 = dc;
      bestT = tc;
    }
    // Candidate 4: d -> A
    let td = ((dx - ax) * rx + (dy - ay) * ry) / rLen2;
    if (td < 0) td = 0;
    else if (td > 1) td = 1;
    const fx = dx - (ax + rx * td);
    const fy = dy - (ay + ry * td);
    const dd = fx * fx + fy * fy;
    if (dd < bestD2) {
      bestT = td;
    }
  } else if (sLen2 < 0) {
    return 0;
  }
  return bestT;
}

function pruneTrimOrKillDisconnected(
  s: PruneRoadState,
  i: number,
  pts: Vec2[],
  bi: BBox4,
  isSub: boolean,
  totalLen: number,
  c0: boolean,
  c1: boolean,
  curDirtyVal: number,
): boolean {
  const p0 = pts[0];
  const p1 = pts[pts.length - 1];
  const boxes = s.boxes;
  const stHalf = s.halfWArr[i];
  const isPassage = s.isPassageArr[i] === 1;
  const cum: number[] = [0];
  for (let k = 1; k < pts.length; k += 1) cum.push(cum[k - 1] + dist(pts[k - 1], pts[k]));

  const junctions: number[] = [];
  if (c0) junctions.push(0);
  if (c1) junctions.push(totalLen);
  s.stStamp += 1;
  const jCur = s.stStamp;
  const jPad = (stHalf > s.maxHalfW ? stHalf : s.maxHalfW) + 1.8;
  const grid = s.stGrid;
  const gInv = grid.invCell;
  const gCols = grid.cols;
  const gMaxC = gCols - 1;
  const gMaxR = grid.rows - 1;
  const gCells = grid.cells;
  const jfx0 = (bi.minX - jPad) * gInv;
  const jfx1 = (bi.maxX + jPad) * gInv;
  const jfy0 = (bi.minY - jPad) * gInv;
  const jfy1 = (bi.maxY + jPad) * gInv;
  const jc0 = jfx0 <= 0 ? 0 : jfx0 >= gMaxC ? gMaxC : jfx0 | 0;
  const jc1 = jfx1 <= 0 ? 0 : jfx1 >= gMaxC ? gMaxC : jfx1 | 0;
  const jr0 = jfy0 <= 0 ? 0 : jfy0 >= gMaxR ? gMaxR : jfy0 | 0;
  const jr1 = jfy1 <= 0 ? 0 : jfy1 >= gMaxR ? gMaxR : jfy1 | 0;
  const dead = s.dead;
  const stVisit = s.stVisit;
  const ptsArr = s.ptsArr;
  const halfWArr = s.halfWArr;
  for (let gr = jr0; gr <= jr1; gr += 1) {
    const rowOff = gr * gCols;
    for (let gc = jc0; gc <= jc1; gc += 1) {
      const bucket = gCells[rowOff + gc];
      if (!bucket) continue;
      for (let bk = 0; bk < bucket.length; bk += 1) {
        const j = bucket[bk];
        if (j === i || dead[j] || stVisit[j] === jCur) continue;
        stVisit[j] = jCur;
        const oHalf = halfWArr[j];
        const tol = (stHalf > oHalf ? stHalf : oHalf) + 1.5;
        const ob = boxes[j];
        if (bi.maxX + tol < ob.minX || bi.minX - tol > ob.maxX || bi.maxY + tol < ob.minY || bi.minY - tol > ob.maxY) continue;
        const opts2 = ptsArr[j];
        const tolSq = tol * tol;
        for (let aIdx = 1; aIdx < pts.length; aIdx += 1) {
          const a0 = pts[aIdx - 1];
          const a1 = pts[aIdx];
          const a0x = a0[0];
          const a0y = a0[1];
          const a1x = a1[0];
          const a1y = a1[1];
          const aMinX = (a0x < a1x ? a0x : a1x) - tol;
          const aMaxX = (a0x > a1x ? a0x : a1x) + tol;
          const aMinY = (a0y < a1y ? a0y : a1y) - tol;
          const aMaxY = (a0y > a1y ? a0y : a1y) + tol;
          if (aMaxX < ob.minX || aMinX > ob.maxX || aMaxY < ob.minY || aMinY > ob.maxY) continue;
          const segL = Math.max(1e-6, cum[aIdx] - cum[aIdx - 1]);
          for (let bIdx = 1; bIdx < opts2.length; bIdx += 1) {
            const b0 = opts2[bIdx - 1];
            const b1 = opts2[bIdx];
            const b0x = b0[0];
            const b1x = b1[0];
            if ((b0x > b1x ? b0x : b1x) < aMinX || (b0x < b1x ? b0x : b1x) > aMaxX) continue;
            const b0y = b0[1];
            const b1y = b1[1];
            if ((b0y > b1y ? b0y : b1y) < aMinY || (b0y < b1y ? b0y : b1y) > aMaxY) continue;
            const dSq = segSegDistSqXY(a0x, a0y, a1x, a1y, b0x, b0y, b1x, b1y);
            if (dSq > tolSq) continue;
            const arcT = segSegClosestArcT(a0x, a0y, a1x, a1y, b0x, b0y, b1x, b1y);
            junctions.push(cum[aIdx - 1] + arcT * segL);
          }
        }
      }
    }
  }

  if (junctions.length === 0) {
    dead[i] = 1;
    pruneMarkChangedBox(s, bi, curDirtyVal);
    return true;
  }

  if (!c0 && !c1) {
    const oldP0 = pts[0];
    const oldP1 = pts[pts.length - 1];
    const ch0 = pruneTrySnapEnd(s, i, pts, isSub, true);
    const ch1 = pruneTrySnapEnd(s, i, pts, isSub, false);
    if (ch0 || ch1) {
      const nb = bboxOfPts(pts);
      boxes[i] = nb;
      s.boxMinX[i] = nb.minX;
      s.boxMinY[i] = nb.minY;
      s.boxMaxX[i] = nb.maxX;
      s.boxMaxY[i] = nb.maxY;
      if (ch0) {
        pruneMarkChangedBox(s, {
          minX: Math.min(oldP0[0], ch0[0]) - 2,
          minY: Math.min(oldP0[1], ch0[1]) - 2,
          maxX: Math.max(oldP0[0], ch0[0]) + 2,
          maxY: Math.max(oldP0[1], ch0[1]) + 2,
        }, curDirtyVal);
      }
      if (ch1) {
        pruneMarkChangedBox(s, {
          minX: Math.min(oldP1[0], ch1[0]) - 2,
          minY: Math.min(oldP1[1], ch1[1]) - 2,
          maxX: Math.max(oldP1[0], ch1[0]) + 2,
          maxY: Math.max(oldP1[1], ch1[1]) + 2,
        }, curDirtyVal);
      }
      if (pts.length > 2) {
        s.isMultiSegArr[i] = 1;
      } else {
        s.isMultiSegArr[i] = 0;
        s.segAx[i] = pts[0][0];
        s.segAy[i] = pts[0][1];
        s.segBx[i] = pts[1][0];
        s.segBy[i] = pts[1][1];
      }
      pruneInsertStreetToGrid(s, i, s.workStreets[i], stHalf + 0.5);
      return true;
    }
  }

  junctions.sort((a, b) => a - b);
  const sMin = c0 ? 0 : junctions[0];
  const sMax = c1 ? totalLen : junctions[junctions.length - 1];
  if (sMax - sMin < (isPassage ? 5.5 : isSub ? 8.5 : 12.0)) {
    dead[i] = 1;
    pruneMarkChangedBox(s, bi, curDirtyVal);
    return true;
  }
  if (sMin > 0.5 || sMax < totalLen - 0.5) {
    const trimmed = pruneSliceByArc(pts, cum, sMin, sMax);
    if (trimmed.length >= 2 && polylineLength(trimmed) >= (isPassage ? 5.0 : 8.5)) {
      s.workStreets[i] = { ...s.workStreets[i], points: trimmed };
      s.ptsArr[i] = trimmed;
      const nb = bboxOfPts(trimmed);
      boxes[i] = nb;
      s.boxMinX[i] = nb.minX;
      s.boxMinY[i] = nb.minY;
      s.boxMaxX[i] = nb.maxX;
      s.boxMaxY[i] = nb.maxY;
      if (trimmed.length > 2) {
        s.isMultiSegArr[i] = 1;
      } else {
        s.isMultiSegArr[i] = 0;
        s.segAx[i] = trimmed[0][0];
        s.segAy[i] = trimmed[0][1];
        s.segBx[i] = trimmed[1][0];
        s.segBy[i] = trimmed[1][1];
      }
    } else {
      dead[i] = 1;
    }
    pruneMarkChangedBox(s, bi, curDirtyVal);
    return true;
  }
  if (
    (!c0 && !c1) ||
    isPassage ||
    isSub ||
    totalLen < 36 ||
    (!c0 && pruneNearWallAwayFromGate(s.gates, s.wallRingsOpen, p0)) ||
    (!c1 && pruneNearWallAwayFromGate(s.gates, s.wallRingsOpen, p1))
  ) {
    dead[i] = 1;
    pruneMarkChangedBox(s, bi, curDirtyVal);
    return true;
  }
  return false;
}

function pruneHandleDisconnected(
  s: PruneRoadState,
  i: number,
  pts: Vec2[],
  bi: BBox4,
  isSub: boolean,
  totalLen: number,
  c0: boolean,
  c1: boolean,
  curDirtyVal: number,
): boolean {
  if (c0 !== c1) {
    const oldEp = !c0 ? pts[0] : pts[pts.length - 1];
    const chosen = pruneTrySnapEnd(s, i, pts, isSub, !c0);
    if (chosen) {
      const nb = bboxOfPts(pts);
      s.boxes[i] = nb;
      s.boxMinX[i] = nb.minX;
      s.boxMinY[i] = nb.minY;
      s.boxMaxX[i] = nb.maxX;
      s.boxMaxY[i] = nb.maxY;
      pruneMarkChangedBox(
        s,
        {
          minX: Math.min(oldEp[0], chosen[0]) - 2,
          minY: Math.min(oldEp[1], chosen[1]) - 2,
          maxX: Math.max(oldEp[0], chosen[0]) + 2,
          maxY: Math.max(oldEp[1], chosen[1]) + 2,
        },
        curDirtyVal,
      );
      if (pts.length > 2) {
        s.isMultiSegArr[i] = 1;
      } else {
        s.isMultiSegArr[i] = 0;
        s.segAx[i] = pts[0][0];
        s.segAy[i] = pts[0][1];
        s.segBx[i] = pts[1][0];
        s.segBy[i] = pts[1][1];
      }
      pruneInsertStreetToGrid(s, i, s.workStreets[i], s.halfWArr[i] + 0.5);
      return true;
    }
  }
  return pruneTrimOrKillDisconnected(s, i, pts, bi, isSub, totalLen, c0, c1, curDirtyVal);
}

export function pruneFixpointPass(s: PruneRoadState, pass: number): boolean {
  let changed = false;
  const prevDirtyVal = pass + 1;
  const curDirtyVal = pass + 2;
  const dead = s.dead;
  const clean = s.clean;
  const isProtArr = s.isProtArr;
  const isSubArr = s.isSubArr;
  const boxes = s.boxes;
  const ptsArr = s.ptsArr;
  const workStreets = s.workStreets;
  const idxList = s.idxList;
  const checkDirty0 = pass === 0 && s.hasSeedDirty;
  for (let li = 0; li < s.idxLen; li += 1) {
    const i = idxList[li];
    if (dead[i] || isProtArr[i] === 1) continue;
    const pts = ptsArr[i];
    const bi = boxes[i];
    if (pass > 0 && clean[i] === 1) {
      const ep0 = pts[0];
      const ep1 = pts[pts.length - 1];
      const dInv = s.dirtyCellInv;
      const dMaxC = s.dirtyMaxC;
      const dMaxR = s.dirtyMaxR;
      const dCols = s.dirtyCols;
      const dGrid = s.dirtyGrid;
      const f0x = ep0[0] * dInv;
      const f0y = ep0[1] * dInv;
      const c0d = f0x <= 0 ? 0 : f0x >= dMaxC ? dMaxC : f0x | 0;
      const r0d = f0y <= 0 ? 0 : f0y >= dMaxR ? dMaxR : f0y | 0;
      if (dGrid[r0d * dCols + c0d] < prevDirtyVal) {
        const f1x = ep1[0] * dInv;
        const f1y = ep1[1] * dInv;
        const c1d = f1x <= 0 ? 0 : f1x >= dMaxC ? dMaxC : f1x | 0;
        const r1d = f1y <= 0 ? 0 : f1y >= dMaxR ? dMaxR : f1y | 0;
        if (dGrid[r1d * dCols + c1d] < prevDirtyVal) continue;
      }
    } else if (checkDirty0 && !pruneIsNearDirtyVal(s, bi, prevDirtyVal)) {
      clean[i] = 1;
      continue;
    }
    clean[i] = 0;

    const isSub = isSubArr[i] === 1;
    let totalLen = 0;
    if (pts.length === 2) {
      const ddx = pts[1][0] - pts[0][0];
      const ddy = pts[1][1] - pts[0][1];
      totalLen = Math.sqrt(ddx * ddx + ddy * ddy);
    } else {
      for (let k = 1; k < pts.length; k += 1) totalLen += dist(pts[k - 1], pts[k]);
    }
    if (totalLen < 6) {
      dead[i] = 1;
      changed = true;
      pruneMarkChangedBox(s, bi, curDirtyVal);
      continue;
    }

    const p0 = pts[0];
    const p1 = pts[pts.length - 1];
    const p0x = p0[0];
    const p0y = p0[1];
    const p1x = p1[0];
    const p1y = p1[1];
    const isFineI = s.isFineArr[i] === 1;
    let c0: boolean;
    if (p0x < 24 || p0x > 1576 || p0y < 24 || p0y > 976) {
      c0 = true;
    } else {
      if (!s.allInserted) pruneEnsureEndpointInGrid(s, p0x, p0y);
      c0 = isFineI ? pruneFineEndConnected(s, i, p0x, p0y) : pruneCoarseEndConnected(s, i, pts, p0x, p0y, true);
    }
    let c1: boolean;
    if (p1x < 24 || p1x > 1576 || p1y < 24 || p1y > 976) {
      c1 = true;
    } else {
      if (!s.allInserted) pruneEnsureEndpointInGrid(s, p1x, p1y);
      c1 = isFineI ? pruneFineEndConnected(s, i, p1x, p1y) : pruneCoarseEndConnected(s, i, pts, p1x, p1y, false);
    }
    if (c0 && c1) {
      if (isSub && totalLen < 20 && pruneCheckAcuteWedge(s, i, workStreets[i], p0, p1)) {
        dead[i] = 1;
        changed = true;
        pruneMarkChangedBox(s, bi, curDirtyVal);
        continue;
      }
      clean[i] = 1;
      continue;
    }

    if (pruneHandleDisconnected(s, i, pts, bi, isSub, totalLen, c0, c1, curDirtyVal)) {
      changed = true;
    } else {
      clean[i] = 1;
    }
  }
  return changed;
}
