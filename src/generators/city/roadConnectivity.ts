/**
 * World Map Studio — Organic City Engine: Step 5d — BFS Orphan Cleanup, Arterial Termini Seating & Hairpin Sanitization
 * (`src/generators/city/roadConnectivity.ts`)
 *
 * Pure TypeScript — ZERO React, ZERO DOM, ZERO browser globals.
 */

import type {
  StreetLayoutScene,
  StreetSegment,
  StreetWallRing,
} from '../../schema/engine-contract';
import { DEFAULT_COORDINATE_HEIGHT, DEFAULT_COORDINATE_WIDTH, type Vec2 } from '../../schema/types';
import { dist } from '../../engine/geometry';
import { closeRing, roundPt, stripClosingDuplicate } from './shared';
import {
  type BBox4,
  bboxOfPts,
  buildPolyCache,
  FlatSpatialGrid,
  minDistToOpenRing,
  minDistToPolylineXY,
  pointInPolyCache,
  pointToPolyDistance,
  pointToSegDistSq,
  type PolyCache,
  polylineWithinDist,
  segSegDistSqXY,
} from './geometry';
import {
  closestPointOnSeg,
  pointInAnyWater,
  polylineLength,
  properCrossPoint,
} from './polylineOps';
import { computeMonumentalOverlookDisks } from './landmarksAndPlazas';
import {
  pruneFixpointPass,
  pruneInitStreetMeta,
  pruneNearBorder,
  type PruneRoadState,
  pruneStampDirtyGrid,
  segSegClosestArcT,
} from './roadPruner';

interface PruneBfsGraph {
  adjHead: Int32Array;
  adjTo: Int32Array;
  adjNext: Int32Array;
  adjLen: number;
  e0Head: Int32Array;
  e1Head: Int32Array;
  eTo: Int32Array;
  eNext: Int32Array;
  eLen: number;
  end0Border: Uint8Array;
  end1Border: Uint8Array;
}

function pruneGraphAddAdj(g: PruneBfsGraph, u: number, v: number): void {
  let len = g.adjLen;
  if (len + 2 > g.adjTo.length) {
    const nextCap = g.adjTo.length * 2;
    const nt = new Int32Array(nextCap);
    const nn = new Int32Array(nextCap);
    nt.set(g.adjTo);
    nn.set(g.adjNext);
    g.adjTo = nt;
    g.adjNext = nn;
  }
  g.adjTo[len] = v;
  g.adjNext[len] = g.adjHead[u];
  g.adjHead[u] = len;
  len += 1;
  g.adjTo[len] = u;
  g.adjNext[len] = g.adjHead[v];
  g.adjHead[v] = len;
  g.adjLen = len + 1;
}

function pruneGraphAddEnd(g: PruneBfsGraph, isEnd0: boolean, u: number, v: number): void {
  const len = g.eLen;
  if (len >= g.eTo.length) {
    const nextCap = g.eTo.length * 2;
    const nt = new Int32Array(nextCap);
    const nn = new Int32Array(nextCap);
    nt.set(g.eTo);
    nn.set(g.eNext);
    g.eTo = nt;
    g.eNext = nn;
  }
  const head = isEnd0 ? g.e0Head : g.e1Head;
  g.eTo[len] = v;
  g.eNext[len] = head[u];
  head[u] = len;
  g.eLen = len + 1;
}

function pruneScanEnd(
  s: PruneRoadState,
  i: number,
  ep: Vec2,
  isEnd0: boolean,
  g: PruneBfsGraph,
): void {
  const isFineSelf = s.isFineArr[i] === 1;
  const hwSelf = s.halfWArr[i];
  if (pruneNearBorder(ep)) {
    if (isEnd0) g.end0Border[i] = 1;
    else g.end1Border[i] = 1;
  }
  const qPad = isFineSelf ? hwSelf + 1.5 : hwSelf + 3.5;
  const ep0 = ep[0];
  const ep1 = ep[1];
  const stFineHalf = hwSelf > 0.35 ? hwSelf : 0.35;
  const grid = s.stGrid;
  const gInvB = grid.invCell;
  const gColsB = grid.cols;
  const gMaxCB = gColsB - 1;
  const gMaxRB = grid.rows - 1;
  const gCellsB = grid.cells;
  const fx0 = (ep0 - qPad) * gInvB;
  const fx1 = (ep0 + qPad) * gInvB;
  const fy0 = (ep1 - qPad) * gInvB;
  const fy1 = (ep1 + qPad) * gInvB;
  const c0 = fx0 <= 0 ? 0 : fx0 >= gMaxCB ? gMaxCB : fx0 | 0;
  const c1 = fx1 <= 0 ? 0 : fx1 >= gMaxCB ? gMaxCB : fx1 | 0;
  const r0 = fy0 <= 0 ? 0 : fy0 >= gMaxRB ? gMaxRB : fy0 | 0;
  const r1 = fy1 <= 0 ? 0 : fy1 >= gMaxRB ? gMaxRB : fy1 | 0;
  const multiCell = c0 !== c1 || r0 !== r1;
  let cur = 0;
  if (multiCell) {
    s.stStamp += 1;
    cur = s.stStamp;
  }
  const isPassageSelf = s.isPassageArr[i] === 1;
  const dead = s.dead;
  const stVisit = s.stVisit;
  const isFineArr = s.isFineArr;
  const isMultiSegArr = s.isMultiSegArr;
  const segAx = s.segAx;
  const segAy = s.segAy;
  const segBx = s.segBx;
  const segBy = s.segBy;
  const halfWArr = s.halfWArr;
  const boxMinX = s.boxMinX;
  const boxMinY = s.boxMinY;
  const boxMaxX = s.boxMaxX;
  const boxMaxY = s.boxMaxY;
  const ptsArr = s.ptsArr;
  for (let gr = r0; gr <= r1; gr += 1) {
    const rowOff = gr * gColsB;
    for (let gc = c0; gc <= c1; gc += 1) {
      const bucket = gCellsB[rowOff + gc];
      if (!bucket) continue;
      for (let bi2 = 0; bi2 < bucket.length; bi2 += 1) {
        const j = bucket[bi2];
        if (j === i || dead[j]) continue;
        if (multiCell) {
          if (stVisit[j] === cur) continue;
          stVisit[j] = cur;
        }
        if (!isFineSelf && isFineArr[j] === 0) continue;
        const tol = halfWArr[j] + stFineHalf + 0.50;
        if (ep0 < boxMinX[j] - tol || ep0 > boxMaxX[j] + tol || ep1 < boxMinY[j] - tol || ep1 > boxMaxY[j] + tol) {
          continue;
        }
        let within: boolean;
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
          within = qx * qx + qy * qy <= tol * tol;
        } else {
          within = polylineWithinDist(ep0, ep1, ptsArr[j], tol);
        }
        if (within) {
          if (isPassageSelf) pruneGraphAddEnd(g, isEnd0, i, j);
          pruneGraphAddAdj(g, i, j);
        }
      }
    }
  }
}

function pruneEndHeadAlive(dead: Uint8Array, head: Int32Array, eTo: Int32Array, eNext: Int32Array, i: number): boolean {
  let e = head[i];
  while (e !== -1) {
    if (!dead[eTo[e]]) return true;
    e = eNext[e];
  }
  return false;
}

function pruneRunBfs(s: PruneRoadState): void {
  const nTotal = s.nTotal;
  const dead = s.dead;
  const boxes = s.boxes;
  const ptsArr = s.ptsArr;
  const isProtArr = s.isProtArr;
  const isFineArr = s.isFineArr;
  const isPassageArr = s.isPassageArr;
  const isElevatedArr = s.isElevatedArr;
  const isBackboneArr = s.isBackboneArr;
  const adjHead = new Int32Array(nTotal).fill(-1);
  const e0Head = new Int32Array(nTotal).fill(-1);
  const e1Head = new Int32Array(nTotal).fill(-1);
  const initAdjCap = Math.max(256, nTotal * 8);
  const initECap = Math.max(128, nTotal * 2);
  const g: PruneBfsGraph = {
    adjHead,
    adjTo: new Int32Array(initAdjCap),
    adjNext: new Int32Array(initAdjCap),
    adjLen: 0,
    e0Head,
    e1Head,
    eTo: new Int32Array(initECap),
    eNext: new Int32Array(initECap),
    eLen: 0,
    end0Border: new Uint8Array(nTotal),
    end1Border: new Uint8Array(nTotal),
  };

  const bfsEvalIdx: number[] = [];
  const bfsInScope = new Uint8Array(nTotal);
  if (s.hasSeedDirty) {
    const bMinX = s.allChgMinX - 140;
    const bMinY = s.allChgMinY - 140;
    const bMaxX = s.allChgMaxX + 140;
    const bMaxY = s.allChgMaxY + 140;
    for (let i = 0; i < nTotal; i += 1) {
      if (dead[i]) continue;
      const b = boxes[i];
      if (b.minX >= bMinX && b.maxX <= bMaxX && b.minY >= bMinY && b.maxY <= bMaxY) {
        bfsEvalIdx.push(i);
        bfsInScope[i] = 1;
      }
    }
  } else {
    for (let i = 0; i < nTotal; i += 1) {
      if (!dead[i]) {
        bfsEvalIdx.push(i);
        bfsInScope[i] = 1;
      }
    }
  }
  for (let ei = 0; ei < bfsEvalIdx.length; ei += 1) {
    const i = bfsEvalIdx[ei];
    if (dead[i] || isProtArr[i] === 1 || isElevatedArr[i] === 1) continue;
    const pts = ptsArr[i];
    if (!pts || pts.length < 2) continue;
    pruneScanEnd(s, i, pts[0], true, g);
    pruneScanEnd(s, i, pts[pts.length - 1], false, g);
  }

  const reached = new Uint8Array(nTotal);
  const q = new Int32Array(nTotal);
  const hasSeedDirty = s.hasSeedDirty;
  const end0Border = g.end0Border;
  const end1Border = g.end1Border;
  const adjTo = g.adjTo;
  const adjNext = g.adjNext;
  const eTo = g.eTo;
  const eNext = g.eNext;
  for (let bfsPass = 0; bfsPass < 4; bfsPass += 1) {
    let dropped = 0;
    for (let ei = 0; ei < bfsEvalIdx.length; ei += 1) {
      const i = bfsEvalIdx[ei];
      if (dead[i] || isProtArr[i] === 1 || isPassageArr[i] === 0 || isElevatedArr[i] === 1) continue;
      const c0 = end0Border[i] === 1 || pruneEndHeadAlive(dead, e0Head, eTo, eNext, i);
      const c1 = end1Border[i] === 1 || pruneEndHeadAlive(dead, e1Head, eTo, eNext, i);
      if (!c0 || !c1) {
        dead[i] = 1;
        dropped += 1;
      }
    }
    reached.fill(0);
    let qTail = 0;
    for (let i = 0; i < nTotal; i += 1) {
      if (dead[i] || isElevatedArr[i] === 1) continue;
      const pts = ptsArr[i];
      if (!pts || pts.length < 2) continue;
      if (isBackboneArr[i] === 1 || (hasSeedDirty && !bfsInScope[i])) {
        reached[i] = 1;
        if (!hasSeedDirty || adjHead[i] !== -1) {
          q[qTail] = i;
          qTail += 1;
        }
      }
    }
    for (let head = 0; head < qTail; head += 1) {
      const u = q[head];
      let e = adjHead[u];
      while (e !== -1) {
        const v = adjTo[e];
        if (!reached[v] && !dead[v]) {
          reached[v] = 1;
          q[qTail] = v;
          qTail += 1;
        }
        e = adjNext[e];
      }
    }
    for (let ei = 0; ei < bfsEvalIdx.length; ei += 1) {
      const i = bfsEvalIdx[ei];
      if (dead[i] || isProtArr[i] === 1 || isElevatedArr[i] === 1) continue;
      if (isFineArr[i] === 1 && !reached[i]) {
        dead[i] = 1;
        dropped += 1;
      }
    }
    if (dropped === 0) break;
  }
}

export function pruneOrphanRoadFragments(
  layout: StreetLayoutScene,
  seedDirtyBoxes?: readonly BBox4[],
): void {
  const walls = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  const gates: Vec2[] = [];
  const wallRingsOpen: Vec2[][] = [];
  for (let wi = 0; wi < walls.length; wi += 1) {
    const w = walls[wi];
    for (let gi = 0; gi < w.gates.length; gi += 1) gates.push(w.gates[gi].position);
    const wTowers = w.watergateTowers;
    if (wTowers) {
      for (let ti = 0; ti < wTowers.length; ti += 1) gates.push(wTowers[ti]);
    }
    const openR = stripClosingDuplicate(w.outerRing);
    if (openR.length >= 3) wallRingsOpen.push(openR);
  }

  const hasSeedDirty = Boolean(seedDirtyBoxes && seedDirtyBoxes.length > 0);
  const workStreets = layout.streets.slice();
  const nTotal = workStreets.length;
  const boxes: BBox4[] = [];
  const boxMinX = new Float64Array(nTotal);
  const boxMinY = new Float64Array(nTotal);
  const boxMaxX = new Float64Array(nTotal);
  const boxMaxY = new Float64Array(nTotal);
  const ptsArr: Vec2[][] = [];
  let maxGX: number = DEFAULT_COORDINATE_WIDTH;
  let maxGY: number = DEFAULT_COORDINATE_HEIGHT;
  let sdMinX = Infinity;
  let sdMinY = Infinity;
  let sdMaxX = -Infinity;
  let sdMaxY = -Infinity;
  if (hasSeedDirty) {
    for (let si = 0; si < seedDirtyBoxes!.length; si += 1) {
      const sb = seedDirtyBoxes![si];
      if (sb.minX < sdMinX) sdMinX = sb.minX;
      if (sb.minY < sdMinY) sdMinY = sb.minY;
      if (sb.maxX > sdMaxX) sdMaxX = sb.maxX;
      if (sb.maxY > sdMaxY) sdMaxY = sb.maxY;
    }
  }
  const winPad = 280;
  const wMinX = sdMinX - winPad;
  const wMaxX = sdMaxX + winPad;
  const wMinY = sdMinY - winPad;
  const wMaxY = sdMaxY + winPad;
  const inWin = hasSeedDirty ? new Uint8Array(nTotal) : null;
  const winIdx: number[] = [];
  const extraHalos: BBox4[] = [];
  for (let i = 0; i < nTotal; i += 1) {
    const pts = workStreets[i].points;
    ptsArr.push(pts);
    if (pts.length === 0) {
      boxMinX[i] = Infinity;
      boxMinY[i] = Infinity;
      boxMaxX[i] = -Infinity;
      boxMaxY[i] = -Infinity;
      boxes.push({ minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity });
      continue;
    }
    let bMinX = pts[0][0];
    let bMaxX = bMinX;
    let bMinY = pts[0][1];
    let bMaxY = bMinY;
    for (let k = 1; k < pts.length; k += 1) {
      const px = pts[k][0];
      const py = pts[k][1];
      if (px < bMinX) bMinX = px;
      else if (px > bMaxX) bMaxX = px;
      if (py < bMinY) bMinY = py;
      else if (py > bMaxY) bMaxY = py;
    }
    if (bMaxX > maxGX) maxGX = bMaxX;
    if (bMaxY > maxGY) maxGY = bMaxY;
    boxMinX[i] = bMinX;
    boxMinY[i] = bMinY;
    boxMaxX[i] = bMaxX;
    boxMaxY[i] = bMaxY;
    boxes.push({ minX: bMinX, minY: bMinY, maxX: bMaxX, maxY: bMaxY });
    if (inWin) {
      if (bMaxX >= wMinX && bMinX <= wMaxX && bMaxY >= wMinY && bMinY <= wMaxY) {
        inWin[i] = 1;
        winIdx.push(i);
        if (bMaxX >= sdMinX - 12 && bMinX <= sdMaxX + 12 && bMaxY >= sdMinY - 12 && bMinY <= sdMaxY + 12) {
          const ep0 = pts[0];
          const ep1 = pts[pts.length - 1];
          if (ep0[0] < wMinX + 40 || ep0[0] > wMaxX - 40 || ep0[1] < wMinY + 40 || ep0[1] > wMaxY - 40) {
            extraHalos.push({ minX: ep0[0] - 44, minY: ep0[1] - 44, maxX: ep0[0] + 44, maxY: ep0[1] + 44 });
          }
          if (ep1[0] < wMinX + 40 || ep1[0] > wMaxX - 40 || ep1[1] < wMinY + 40 || ep1[1] > wMaxY - 40) {
            extraHalos.push({ minX: ep1[0] - 44, minY: ep1[1] - 44, maxX: ep1[0] + 44, maxY: ep1[1] + 44 });
          }
        }
      }
    }
  }
  if (inWin && extraHalos.length > 0) {
    for (let i = 0; i < nTotal; i += 1) {
      if (inWin[i]) continue;
      const b = boxes[i];
      for (let hi = 0; hi < extraHalos.length; hi += 1) {
        const h = extraHalos[hi];
        if (b.maxX >= h.minX && b.minX <= h.maxX && b.maxY >= h.minY && b.minY <= h.maxY) {
          inWin[i] = 1;
          winIdx.push(i);
          break;
        }
      }
    }
  }
  const dirtyCellInv = 1 / 16;
  const dirtyCols = Math.max(1, Math.ceil((maxGX + 64) * dirtyCellInv) + 2);
  const dirtyRows = Math.max(1, Math.ceil((maxGY + 64) * dirtyCellInv) + 2);
  const idxList = new Int32Array(nTotal);
  let idxLen = 0;
  if (inWin) {
    idxLen = winIdx.length;
    for (let wi = 0; wi < idxLen; wi += 1) idxList[wi] = winIdx[wi];
  } else {
    idxLen = nTotal;
    for (let i = 0; i < nTotal; i += 1) idxList[i] = i;
  }
  const state: PruneRoadState = {
    layout,
    walls,
    gates,
    wallRingsOpen,
    snapCtxInit: false,
    wallLines: [],
    waterCaches: [],
    lmPolys: [],
    balconyDisks: [],
    hasSeedDirty,
    workStreets,
    nTotal,
    boxes,
    boxMinX,
    boxMinY,
    boxMaxX,
    boxMaxY,
    wMinX,
    wMaxX,
    wMinY,
    wMaxY,
    inWin,
    allInserted: !hasSeedDirty,
    winIdx,
    extraHalos,
    stGrid: new FlatSpatialGrid<number>(Math.ceil(maxGX + 64), Math.ceil(maxGY + 64), 14),
    dead: new Uint8Array(nTotal),
    clean: new Uint8Array(nTotal),
    isFineArr: new Uint8Array(nTotal),
    isPassageArr: new Uint8Array(nTotal),
    isElevatedArr: new Uint8Array(nTotal),
    isBackboneArr: new Uint8Array(nTotal),
    isMultiSegArr: new Uint8Array(nTotal),
    segAx: new Float64Array(nTotal),
    segAy: new Float64Array(nTotal),
    segBx: new Float64Array(nTotal),
    segBy: new Float64Array(nTotal),
    ptsArr,
    halfWArr: new Float64Array(nTotal),
    maxHalfW: 0,
    isQuayArr: new Uint8Array(nTotal),
    isProtArr: new Uint8Array(nTotal),
    isSubArr: new Uint8Array(nTotal),
    idxList,
    idxLen,
    arterialIdx: [],
    stVisit: new Int32Array(Math.max(1, nTotal)),
    stStamp: 0,
    dirtyCellInv,
    dirtyCols,
    dirtyMaxC: dirtyCols - 1,
    dirtyMaxR: dirtyRows - 1,
    dirtyGrid: new Uint8Array(dirtyCols * dirtyRows),
    anyChangedOverall: false,
    allChgMinX: Infinity,
    allChgMinY: Infinity,
    allChgMaxX: -Infinity,
    allChgMaxY: -Infinity,
  };
  if (inWin) {
    for (let wi = 0; wi < winIdx.length; wi += 1) pruneInitStreetMeta(state, winIdx[wi]);
  } else {
    for (let i = 0; i < nTotal; i += 1) pruneInitStreetMeta(state, i);
  }
  if (hasSeedDirty) {
    for (let si = 0; si < seedDirtyBoxes!.length; si += 1) {
      pruneStampDirtyGrid(state, seedDirtyBoxes![si], 1);
    }
  }
  for (let pass = 0; pass < 16; pass += 1) {
    const changed = pruneFixpointPass(state, pass);
    if (changed) state.anyChangedOverall = true;
    else break;
  }
  if (hasSeedDirty && !state.anyChangedOverall) return;

  pruneRunBfs(state);

  const finalStreets: StreetSegment[] = [];
  for (let i = 0; i < nTotal; i += 1) {
    if (!state.dead[i]) finalStreets.push(workStreets[i]);
  }
  layout.streets = finalStreets;
}

/**
 * Phase 17 Micro-Fix A: Seats every ground arterial endpoint terminating inside the palace ring
 * strictly flush onto a non-passage connecting street (`gap <= 0.12u`, 0 crossing overshoot) or
 * flush on a plaza boundary edge (`<= 0.65u`, never poking deep inside a plaza).
 */
interface PalaceClearCtx {
  layout: StreetLayoutScene;
  walls: readonly StreetWallRing[];
  init: boolean;
  wallLines: Array<{ line: Vec2[]; half: number; box: BBox4 }>;
  waterCaches: PolyCache[];
  lmPolys: Array<{ poly: Vec2[]; box: BBox4 }>;
  balconyDisks: Array<{ center: Vec2; radius: number }>;
}

function palaceSegClear(ctx: PalaceClearCtx, a: Vec2, b: Vec2, halfW: number): boolean {
  if (!ctx.init) {
    ctx.init = true;
    for (let wi = 0; wi < ctx.walls.length; wi += 1) {
      const w = ctx.walls[wi];
      const segs = w.segments && w.segments.length > 0 ? w.segments : [closeRing(stripClosingDuplicate(w.outerRing))];
      for (let si = 0; si < segs.length; si += 1) {
        ctx.wallLines.push({ line: segs[si], half: w.thickness * 0.5, box: bboxOfPts(segs[si]) });
      }
    }
    ctx.waterCaches = ctx.layout.waterFeatures.map((wf) => buildPolyCache(wf.polygon)).filter((c) => c.open.length >= 3);
    ctx.lmPolys = (ctx.layout.landmarks ?? [])
      .flatMap((lm) => [lm.footprint, ...(lm.wings ?? [])])
      .map((p) => stripClosingDuplicate(p))
      .filter((p) => p.length >= 3)
      .map((poly) => ({ poly, box: bboxOfPts(poly) }));
    const mpu = ctx.layout.metersPerUnit ?? 5;
    for (let si = 0; si < ctx.layout.streets.length; si += 1) {
      const st = ctx.layout.streets[si];
      const isElev = Boolean(st.elevated) || st.style === 'monumental_bridge' || st.style === 'viaduct';
      if (isElev && st.points.length >= 2) {
        ctx.balconyDisks.push(...computeMonumentalOverlookDisks(st.points, st.width, mpu));
      }
    }
  }
  const steps = Math.max(3, Math.ceil(dist(a, b) / 1.8));
  const waterCaches = ctx.waterCaches;
  const wallLines = ctx.wallLines;
  const lmPolys = ctx.lmPolys;
  const balconyDisks = ctx.balconyDisks;
  for (let s = 1; s <= steps; s += 1) {
    const t = s / steps;
    const px = a[0] + (b[0] - a[0]) * t;
    const py = a[1] + (b[1] - a[1]) * t;
    const waterPad = s >= steps - 1 ? 0.45 : halfW + 0.25;
    if (pointInAnyWater(px, py, waterCaches, waterPad)) return false;
    for (let wi = 0; wi < wallLines.length; wi += 1) {
      const wl = wallLines[wi];
      const need = wl.half + halfW + 3.2;
      if (px < wl.box.minX - need || px > wl.box.maxX + need || py < wl.box.minY - need || py > wl.box.maxY + need) continue;
      if (minDistToPolylineXY(px, py, wl.line) < need) return false;
    }
    for (let li = 0; li < lmPolys.length; li += 1) {
      const lp = lmPolys[li];
      const need = halfW + 3.15;
      if (px < lp.box.minX - need || px > lp.box.maxX + need || py < lp.box.minY - need || py > lp.box.maxY + need) continue;
      if (pointToPolyDistance(px, py, lp.poly) < need) return false;
    }
    for (let di = 0; di < balconyDisks.length; di += 1) {
      const dk = balconyDisks[di];
      const need = dk.radius + halfW + 1.4;
      const dx = px - dk.center[0];
      const dy = py - dk.center[1];
      if (dx * dx + dy * dy < need * need) return false;
    }
  }
  return true;
}

function checkArterialEndSeating(
  st: StreetSegment,
  ep: Vec2,
  prev: Vec2,
  nonPassageTargets: ReadonlyArray<{ st: StreetSegment; box: BBox4 }>,
  npGrid: FlatSpatialGrid<number>,
  npVisit: Int32Array,
  stampRef: { v: number },
  plazas: ReadonlyArray<{ open: Vec2[]; box: BBox4 }>,
): { seated: boolean; vPartnerId: string | null } {
  for (let pi = 0; pi < plazas.length; pi += 1) {
    const pr = plazas[pi];
    if (ep[0] < pr.box.minX - 0.8 || ep[0] > pr.box.maxX + 0.8 || ep[1] < pr.box.minY - 0.8 || ep[1] > pr.box.maxY + 0.8) continue;
    if (minDistToOpenRing(ep[0], ep[1], pr.open) <= 0.65) return { seated: true, vPartnerId: null };
  }
  const segMinX = ep[0] < prev[0] ? ep[0] : prev[0];
  const segMaxX = ep[0] > prev[0] ? ep[0] : prev[0];
  const segMinY = ep[1] < prev[1] ? ep[1] : prev[1];
  const segMaxY = ep[1] > prev[1] ? ep[1] : prev[1];
  const ux0 = ep[0] - prev[0];
  const uy0 = ep[1] - prev[1];
  const ul0 = Math.hypot(ux0, uy0) || 1;
  const ux = ux0 / ul0;
  const uy = uy0 / ul0;
  let vPartnerId: string | null = null;
  stampRef.v += 1;
  const curStp = stampRef.v;
  const gInv = npGrid.invCell;
  const gCols = npGrid.cols;
  const gMaxC = gCols - 1;
  const gMaxR = npGrid.rows - 1;
  const gCells = npGrid.cells;
  const qPad = 5.0;
  const fx0 = (ep[0] - qPad) * gInv;
  const fx1 = (ep[0] + qPad) * gInv;
  const fy0 = (ep[1] - qPad) * gInv;
  const fy1 = (ep[1] + qPad) * gInv;
  const c0 = fx0 <= 0 ? 0 : fx0 >= gMaxC ? gMaxC : fx0 | 0;
  const c1 = fx1 <= 0 ? 0 : fx1 >= gMaxC ? gMaxC : fx1 | 0;
  const r0 = fy0 <= 0 ? 0 : fy0 >= gMaxR ? gMaxR : fy0 | 0;
  const r1 = fy1 <= 0 ? 0 : fy1 >= gMaxR ? gMaxR : fy1 | 0;
  for (let gr = r0; gr <= r1; gr += 1) {
    const rowOff = gr * gCols;
    for (let gc = c0; gc <= c1; gc += 1) {
      const bucket = gCells[rowOff + gc];
      if (!bucket) continue;
      for (let bi = 0; bi < bucket.length; bi += 1) {
        const ti = bucket[bi];
        if (npVisit[ti] === curStp) continue;
        npVisit[ti] = curStp;
        const { st: o, box: ob } = nonPassageTargets[ti];
        if (o.id === st.id) continue;
        const oHalf = o.width * 0.5;
        const pad = oHalf + 0.5;
        if (segMaxX + pad < ob.minX || segMinX - pad > ob.maxX || segMaxY + pad < ob.minY || segMinY - pad > ob.maxY) continue;
        let minGap = Infinity;
        let overshoots = false;
        for (let k = 1; k < o.points.length; k += 1) {
          const oa = o.points[k - 1];
          const obPt = o.points[k];
          const d = Math.sqrt(pointToSegDistSq(ep[0], ep[1], oa[0], oa[1], obPt[0], obPt[1]));
          if (d - oHalf < minGap) minGap = d - oHalf;
          const hit = properCrossPoint(prev, ep, oa, obPt);
          if (hit && dist(ep, hit) > oHalf + 0.10) {
            overshoots = true;
          }
        }
        if (minGap <= 0.15 && !overshoots) {
          const op0 = o.points[0];
          const op1 = o.points[o.points.length - 1];
          const d0 = dist(ep, op0);
          const d1 = dist(ep, op1);
          const endTol = Math.max(st.width, o.width) * 0.5 + 3.5;
          if (d0 <= endTol || d1 <= endTol) {
            const oEp = d0 <= d1 ? op0 : op1;
            const oPrev = d0 <= d1 ? o.points[1] : o.points[o.points.length - 2];
            const vx0 = oEp[0] - oPrev[0];
            const vy0 = oEp[1] - oPrev[1];
            const vl0 = Math.hypot(vx0, vy0) || 1;
            const dot = ux * (vx0 / vl0) + uy * (vy0 / vl0);
            if (dot > 0.45) {
              vPartnerId = o.id;
              continue;
            }
          }
          return { seated: true, vPartnerId: null };
        }
      }
    }
  }
  return { seated: false, vPartnerId };
}

export function seatUnseatedArterialTermini(layout: StreetLayoutScene): BBox4[] {
  if (layout.morphology === 'imperial_grid') return [];
  const walls = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  if (walls.length === 0) return [];
  const outerRing = stripClosingDuplicate(walls[0].outerRing);
  if (outerRing.length < 3) return [];
  const outerCache = buildPolyCache(outerRing);
  const allGates: Vec2[] = [];
  for (let wi = 0; wi < walls.length; wi += 1) {
    for (let gi = 0; gi < walls[wi].gates.length; gi += 1) allGates.push(walls[wi].gates[gi].position);
  }
  const lmCenters: Vec2[] = [];
  for (const lm of layout.landmarks ?? []) {
    if (lm.position) lmCenters.push(lm.position);
  }
  const nearMajorLandmark = (p: Vec2): boolean => {
    for (let li = 0; li < lmCenters.length; li += 1) {
      const dx = lmCenters[li][0] - p[0];
      const dy = lmCenters[li][1] - p[1];
      if (dx * dx + dy * dy <= 70 * 70) return true;
    }
    return false;
  };
  const candArterials: StreetSegment[] = [];
  for (let si = 0; si < layout.streets.length; si += 1) {
    const st = layout.streets[si];
    if (
      st.elevated ||
      st.points.length < 2 ||
      st.id.startsWith('st-ext-') ||
      st.id.startsWith('st-rail-ext-') ||
      st.id.startsWith('st-bridge-')
    ) {
      continue;
    }
    const isArt = st.kind === 'arterial';
    const isWideLmStreet = st.kind === 'street' && st.width >= 4.05;
    if (!isArt && !isWideLmStreet) continue;
    const p0 = st.points[0];
    const p1 = st.points[st.points.length - 1];
    if (!pointInPolyCache(p0[0], p0[1], outerCache) && !pointInPolyCache(p1[0], p1[1], outerCache)) continue;
    if (isArt || nearMajorLandmark(p0) || nearMajorLandmark(p1)) {
      candArterials.push(st);
    }
  }
  if (candArterials.length === 0) return [];

  const plazas: Array<{ open: Vec2[]; box: BBox4 }> = [];
  for (let bi = 0; bi < layout.blocks.length; bi += 1) {
    const b = layout.blocks[bi];
    if (b.kind !== 'plaza') continue;
    const open = stripClosingDuplicate(b.polygon);
    if (open.length >= 3) plazas.push({ open, box: bboxOfPts(open) });
  }
  const nonPassageTargets: Array<{ st: StreetSegment; box: BBox4 }> = [];
  const targetIdxById = new Map<string, number>();
  const npGrid = new FlatSpatialGrid<number>(1664, 1064, 48);
  for (let si = 0; si < layout.streets.length; si += 1) {
    const s = layout.streets[si];
    if (s.elevated || s.kind === 'passage' || s.points.length < 2) continue;
    const box = bboxOfPts(s.points);
    const idx = nonPassageTargets.length;
    nonPassageTargets.push({ st: s, box });
    targetIdxById.set(s.id, idx);
    npGrid.insert(box.minX, box.minY, box.maxX, box.maxY, idx);
  }
  const npVisit = new Int32Array(Math.max(1, nonPassageTargets.length));
  const npStamp = { v: 0 };

  const clearCtx: PalaceClearCtx = {
    layout,
    walls,
    init: false,
    wallLines: [],
    waterCaches: [],
    lmPolys: [],
    balconyDisks: [],
  };
  const modBoxes: BBox4[] = [];
  const recordMod = (st: StreetSegment, a: Vec2, b: Vec2): void => {
    const tidx = targetIdxById.get(st.id);
    if (tidx !== undefined) {
      const nb = bboxOfPts(st.points);
      nonPassageTargets[tidx].box = nb;
      npGrid.insert(nb.minX, nb.minY, nb.maxX, nb.maxY, tidx);
    }
    modBoxes.push({
      minX: Math.min(a[0], b[0]) - 14,
      minY: Math.min(a[1], b[1]) - 14,
      maxX: Math.max(a[0], b[0]) + 14,
      maxY: Math.max(a[1], b[1]) + 14,
    });
  };
  const collapseShortEnds = (pts: Vec2[]): void => {
    while (pts.length > 2 && dist(pts[0], pts[1]) < 0.25) pts.splice(1, 1);
    while (pts.length > 2 && dist(pts[pts.length - 1], pts[pts.length - 2]) < 0.25) pts.splice(pts.length - 2, 1);
  };

  for (let ai = 0; ai < candArterials.length; ai += 1) {
    const st = candArterials[ai];
    for (let endIdx = 0; endIdx < 2; endIdx += 1) {
      const atStart = endIdx === 0;
      if (st.points.length < 2) break;
      const ep = atStart ? st.points[0] : st.points[st.points.length - 1];
      const prev = atStart ? st.points[1] : st.points[st.points.length - 2];
      if (pruneNearBorder(ep) || !pointInPolyCache(ep[0], ep[1], outerCache)) continue;
      if (st.kind !== 'arterial' && !nearMajorLandmark(ep)) continue;
      let nearGate = false;
      for (let gi = 0; gi < allGates.length; gi += 1) {
        if (dist(allGates[gi], ep) <= 12) {
          nearGate = true;
          break;
        }
      }
      if (nearGate) continue;
      const seatCheck = checkArterialEndSeating(st, ep, prev, nonPassageTargets, npGrid, npVisit, npStamp, plazas);
      if (seatCheck.seated) continue;
      const vPartnerId = seatCheck.vPartnerId;

      let fixed = false;
      const segCount = st.points.length - 1;
      if (!vPartnerId) {
        let walked = 0;
        for (let step = 0; step < segCount && walked < 48; step += 1) {
          const segIdx = atStart ? step : segCount - 1 - step;
          const a = st.points[segIdx];
          const b = st.points[segIdx + 1];
          walked += dist(a, b);
          if (!pointInPolyCache(a[0], a[1], outerCache) && !pointInPolyCache(b[0], b[1], outerCache)) break;
          let bestHit: Vec2 | null = null;
          let bestDistToEp = Infinity;
          const aMinX = a[0] < b[0] ? a[0] : b[0];
          const aMaxX = a[0] > b[0] ? a[0] : b[0];
          const aMinY = a[1] < b[1] ? a[1] : b[1];
          const aMaxY = a[1] > b[1] ? a[1] : b[1];
          for (let ti = 0; ti < nonPassageTargets.length; ti += 1) {
            const { st: o, box: ob } = nonPassageTargets[ti];
            if (o.id === st.id) continue;
            if (aMaxX < ob.minX || aMinX > ob.maxX || aMaxY < ob.minY || aMinY > ob.maxY) continue;
            for (let k = 1; k < o.points.length; k += 1) {
              const hit = properCrossPoint(a, b, o.points[k - 1], o.points[k]);
              if (!hit) continue;
              const dEp = dist(hit, ep);
              if (dEp < bestDistToEp) {
                bestDistToEp = dEp;
                bestHit = roundPt(hit);
              }
            }
          }
          if (bestHit) {
            st.points = atStart ? [bestHit, ...st.points.slice(segIdx + 1)] : [...st.points.slice(0, segIdx + 1), bestHit];
            collapseShortEnds(st.points);
            recordMod(st, ep, bestHit);
            fixed = true;
            break;
          }
        }
      }
      if (fixed) continue;

      const ux0 = ep[0] - prev[0];
      const uy0 = ep[1] - prev[1];
      const ul0 = Math.hypot(ux0, uy0) || 1;
      const ux = ux0 / ul0;
      const uy = uy0 / ul0;
      const halfW = st.width * 0.5;
      const prev2 = st.points.length >= 3 ? (atStart ? st.points[2] : st.points[st.points.length - 3]) : null;
      const canReplaceEnd = (q: Vec2): boolean => {
        if (dist(prev, q) < 2.0) return false;
        if (prev2) {
          const p1x = prev[0] - prev2[0];
          const p1y = prev[1] - prev2[1];
          const p2x = q[0] - prev[0];
          const p2y = q[1] - prev[1];
          const l1 = Math.hypot(p1x, p1y);
          const l2p = Math.hypot(p2x, p2y);
          if (l1 > 1e-6 && l2p > 1e-6 && (p1x * p2x + p1y * p2y) / (l1 * l2p) < -0.1) return false;
        }
        return palaceSegClear(clearCtx, prev, q, halfW);
      };
      const candTargets: Array<{ pt: Vec2; d: number; score: number; isPlaza: boolean }> = [];
      let bestRoadSnap: Vec2 | null = null;
      let bestRoadD = Infinity;
      let bestRoadScore = 88;
      let bestRoadCos = 1;
      let bestRoadReplaceOnly = false;
      let bestPlazaSnap: Vec2 | null = null;
      let bestPlazaD = Infinity;
      let bestPlazaScore = 88;
      let bestPlazaCos = 1;
      const considerCandidate = (qRaw: Vec2, targetKind: 'major' | 'alley' | 'plaza'): void => {
        const d = dist(ep, qRaw);
        if (d < 0.15 || d >= 72) return;
        const fwdCos = ((qRaw[0] - ep[0]) * ux + (qRaw[1] - ep[1]) * uy) / d;
        const isPlaza = targetKind === 'plaza';
        // Strictly forbid sharp > 95 deg backward snaps (and > 70 deg plaza-corner hooks!)
        if (isPlaza && fwdCos < 0.34) return;
        const q = roundPt(qRaw);
        let replaceOnly = false;
        if (fwdCos < -0.1) {
          if (d > 3.2 || !canReplaceEnd(q)) return;
          replaceOnly = true;
        }
        const score =
          d +
          (fwdCos < 0.34 ? 22 : fwdCos < 0.7 ? 6 : 0) +
          (isPlaza ? 36 : targetKind === 'alley' ? 18 : 0);
        if (!replaceOnly && d >= 2.5 && pointInPolyCache(q[0], q[1], outerCache)) {
          candTargets.push({ pt: q, d, score, isPlaza });
        }
        if (d < 68) {
          if (!isPlaza) {
            if (score < bestRoadScore && (replaceOnly || palaceSegClear(clearCtx, ep, q, halfW))) {
              bestRoadScore = score;
              bestRoadD = d;
              bestRoadSnap = q;
              bestRoadCos = fwdCos;
              bestRoadReplaceOnly = replaceOnly;
            }
          } else if (!bestRoadSnap && score < bestPlazaScore && palaceSegClear(clearCtx, ep, q, halfW)) {
            bestPlazaScore = score;
            bestPlazaD = d;
            bestPlazaSnap = q;
            bestPlazaCos = fwdCos;
          }
        }
      };

      npStamp.v += 1;
      const candStp = npStamp.v;
      const cgInv = npGrid.invCell;
      const cgCols = npGrid.cols;
      const cgMaxC = cgCols - 1;
      const cgMaxR = npGrid.rows - 1;
      const cgCells = npGrid.cells;
      const cfx0 = (ep[0] - 72) * cgInv;
      const cfx1 = (ep[0] + 72) * cgInv;
      const cfy0 = (ep[1] - 72) * cgInv;
      const cfy1 = (ep[1] + 72) * cgInv;
      const cc0 = cfx0 <= 0 ? 0 : cfx0 >= cgMaxC ? cgMaxC : cfx0 | 0;
      const cc1 = cfx1 <= 0 ? 0 : cfx1 >= cgMaxC ? cgMaxC : cfx1 | 0;
      const cr0 = cfy0 <= 0 ? 0 : cfy0 >= cgMaxR ? cgMaxR : cfy0 | 0;
      const cr1 = cfy1 <= 0 ? 0 : cfy1 >= cgMaxR ? cgMaxR : cfy1 | 0;
      for (let gr = cr0; gr <= cr1; gr += 1) {
        const rowOff = gr * cgCols;
        for (let gc = cc0; gc <= cc1; gc += 1) {
          const bucket = cgCells[rowOff + gc];
          if (!bucket) continue;
          for (let bi = 0; bi < bucket.length; bi += 1) {
            const ti = bucket[bi];
            if (npVisit[ti] === candStp) continue;
            npVisit[ti] = candStp;
            const { st: o, box: ob } = nonPassageTargets[ti];
            if (o.id === st.id || o.id === vPartnerId) continue;
            if (ep[0] < ob.minX - 72 || ep[0] > ob.maxX + 72 || ep[1] < ob.minY - 72 || ep[1] > ob.maxY + 72) continue;
            const oKind: 'major' | 'alley' = o.kind === 'alley' ? 'alley' : 'major';
            for (let k = 1; k < o.points.length; k += 1) {
              considerCandidate(closestPointOnSeg(ep, o.points[k - 1], o.points[k]), oKind);
            }
          }
        }
      }
      if (!bestRoadSnap) {
        for (let pi = 0; pi < plazas.length; pi += 1) {
          const pr = plazas[pi];
          if (ep[0] < pr.box.minX - 72 || ep[0] > pr.box.maxX + 72 || ep[1] < pr.box.minY - 72 || ep[1] > pr.box.maxY + 72) continue;
          const pl = pr.open;
          for (let k = 0; k < pl.length; k += 1) {
            considerCandidate(closestPointOnSeg(ep, pl[k], pl[(k + 1) % pl.length]), 'plaza');
          }
        }
      }
      const bestSnap = bestRoadSnap ?? bestPlazaSnap;
      const bestSnapD = bestRoadSnap ? bestRoadD : bestPlazaD;
      const bestSnapCos = bestRoadSnap ? bestRoadCos : bestPlazaCos;
      const bestReplaceOnly = bestRoadSnap ? bestRoadReplaceOnly : false;
      if (bestSnap) {
        const wantReplace = bestReplaceOnly || bestSnapD <= 3.2 || (bestSnapCos >= 0.96 && bestSnapD <= 18);
        if (wantReplace && (bestReplaceOnly || canReplaceEnd(bestSnap))) {
          if (atStart) st.points[0] = bestSnap;
          else st.points[st.points.length - 1] = bestSnap;
          collapseShortEnds(st.points);
          recordMod(st, ep, bestSnap);
          continue;
        }
        if (!bestReplaceOnly && bestSnapCos >= -0.1) {
          if (atStart) st.points.unshift(bestSnap);
          else st.points.push(bestSnap);
          collapseShortEnds(st.points);
          recordMod(st, ep, bestSnap);
          continue;
        }
      }

      candTargets.sort((a, b) => a.score - b.score);
      let bestDoglegElb: Vec2 | null = null;
      let bestDoglegQ: Vec2 | null = null;
      let bestDoglegScore = Infinity;
      const maxCand = Math.min(12, candTargets.length);
      for (let ci = 0; ci < maxCand; ci += 1) {
        const cand = candTargets[ci];
        if (cand.score >= bestDoglegScore) break;
        const q = cand.pt;
        const fwd = (q[0] - ep[0]) * ux + (q[1] - ep[1]) * uy;
        const lat = (q[0] - ep[0]) * -uy + (q[1] - ep[1]) * ux;
        const fHalf = Math.max(8, fwd * 0.45);
        const fMid = Math.max(10, fwd * 0.5);
        const latSide = lat >= 0 ? Math.max(lat, 20) : Math.min(lat, -20);
        const elbows: Vec2[] = [
          roundPt([ep[0] + ux * fHalf - uy * (lat * 0.85), ep[1] + uy * fHalf + ux * (lat * 0.85)]),
          roundPt([ep[0] + ux * fMid - uy * latSide, ep[1] + uy * fMid + ux * latSide]),
          roundPt([ep[0] + ux * 16 - uy * 20, ep[1] + uy * 16 + ux * 20]),
          roundPt([ep[0] + ux * 16 + uy * 20, ep[1] + uy * 16 - ux * 20]),
          roundPt([q[0], ep[1]]),
          roundPt([ep[0], q[1]]),
          roundPt([(ep[0] + q[0]) * 0.5, ep[1] - 16]),
          roundPt([(ep[0] + q[0]) * 0.5, ep[1] + 16]),
          roundPt([ep[0] - 16, (ep[1] + q[1]) * 0.5]),
          roundPt([ep[0] + 16, (ep[1] + q[1]) * 0.5]),
        ];
        for (let ei = 0; ei < elbows.length; ei += 1) {
          const elb = elbows[ei];
          const ed = dist(ep, elb);
          if (ed < 2.5) continue;
          const qd = dist(elb, q);
          if (qd < 2.5) continue;
          const e2x = (elb[0] - ep[0]) / ed;
          const e2y = (elb[1] - ep[1]) / ed;
          // Strictly forbid > 95 deg at BOTH turns (ep -> elb AND elb -> q) AND forbid U-turn reversals vs heading u!
          const eCos = e2x * ux + e2y * uy;
          if (eCos < -0.1) continue;
          const q2x = (q[0] - elb[0]) / qd;
          const q2y = (q[1] - elb[1]) / qd;
          const qCos = q2x * e2x + q2y * e2y;
          if (qCos < -0.1) continue;
          const qHeadingCos = q2x * ux + q2y * uy;
          if (qHeadingCos < -0.1) continue;
          if (cand.isPlaza && (eCos < 0.34 || qCos < 0.34)) continue;
          const dScore =
            cand.score +
            (ed + qd - cand.d) * 0.8 +
            (eCos < 0.34 ? 18 : 0) +
            (qCos < 0.34 ? 18 : 0);
          if (dScore >= bestDoglegScore) continue;
          if (
            pointInPolyCache(elb[0], elb[1], outerCache) &&
            palaceSegClear(clearCtx, ep, elb, halfW) &&
            palaceSegClear(clearCtx, elb, q, halfW)
          ) {
            bestDoglegScore = dScore;
            bestDoglegElb = elb;
            bestDoglegQ = q;
          }
        }
      }
      if (bestDoglegElb && bestDoglegQ) {
        if (atStart) st.points.unshift(bestDoglegQ, bestDoglegElb);
        else st.points.push(bestDoglegElb, bestDoglegQ);
        collapseShortEnds(st.points);
        recordMod(st, ep, bestDoglegQ);
        continue;
      }

      // Final fallback: trim cleanly back to the nearest real non-passage junction or wall gate along `st`.
      let trimmedPt: Vec2 | null = null;
      let trimmedSegIdx = -1;
      for (let step = 0; step < segCount; step += 1) {
        const segIdx = atStart ? step : segCount - 1 - step;
        const a = st.points[segIdx];
        const b = st.points[segIdx + 1];
        const aMinX = Math.min(a[0], b[0]);
        const aMaxX = Math.max(a[0], b[0]);
        const aMinY = Math.min(a[1], b[1]);
        const aMaxY = Math.max(a[1], b[1]);
        let bestDToEp = Infinity;
        let candHit: Vec2 | null = null;
        for (let ti = 0; ti < nonPassageTargets.length; ti += 1) {
          const { st: o, box: ob } = nonPassageTargets[ti];
          if (o.id === st.id || o.id === vPartnerId) continue;
          const tol = Math.max(halfW, o.width * 0.5) + 1.5;
          if (aMaxX + tol < ob.minX || aMinX - tol > ob.maxX || aMaxY + tol < ob.minY || aMinY - tol > ob.maxY) continue;
          for (let k = 1; k < o.points.length; k += 1) {
            const oa = o.points[k - 1];
            const obPt = o.points[k];
            const dSq = segSegDistSqXY(a[0], a[1], b[0], b[1], oa[0], oa[1], obPt[0], obPt[1]);
            if (dSq > tol * tol) continue;
            const arcT = segSegClosestArcT(a[0], a[1], b[0], b[1], oa[0], oa[1], obPt[0], obPt[1]);
            const hit: Vec2 = roundPt([a[0] + (b[0] - a[0]) * arcT, a[1] + (b[1] - a[1]) * arcT]);
            const dEp = dist(hit, ep);
            if (dEp > 1.0 && dEp < bestDToEp) {
              bestDToEp = dEp;
              candHit = hit;
            }
          }
        }
        for (let gi = 0; gi < allGates.length; gi += 1) {
          const g = allGates[gi];
          if (Math.sqrt(pointToSegDistSq(g[0], g[1], a[0], a[1], b[0], b[1])) <= 10) {
            const hit = roundPt(closestPointOnSeg(g, a, b));
            const dEp = dist(hit, ep);
            if (dEp > 1.0 && dEp < bestDToEp) {
              bestDToEp = dEp;
              candHit = hit;
            }
          }
        }
        if (candHit) {
          trimmedPt = candHit;
          trimmedSegIdx = segIdx;
          break;
        }
      }
      if (trimmedPt && trimmedSegIdx >= 0) {
        const nextPts = atStart
          ? [trimmedPt, ...st.points.slice(trimmedSegIdx + 1)]
          : [...st.points.slice(0, trimmedSegIdx + 1), trimmedPt];
        collapseShortEnds(nextPts);
        if (nextPts.length >= 2 && polylineLength(nextPts) >= 12) {
          st.points = nextPts;
          recordMod(st, ep, trimmedPt);
        }
      }
    }
  }
  return modBoxes;
}

/**
 * Removes degenerate hairpin fold-backs (`cos < -0.5` / `> 120°` at endpoints, `cos < -0.85`
 * anywhere), zero-length duplicate vertices, redundant short collinear stubs, and extreme
 * adjacent-segment length jumps (`> 3.2×`) that would cause uniform Catmull-Rom smoothing
 * (`smoothRoutePolyline`) to overshoot past a butt-capped terminus and draw a semicircular
 * `U`-blister with `lineJoin = 'round'`.
 */
export function sanitizeStreetHairpins(streets: StreetSegment[]): void {
  for (let si = 0; si < streets.length; si += 1) {
    const st = streets[si];
    if (st.elevated || st.points.length < 3) continue;
    const pts = st.points;
    let changed = true;
    while (changed && pts.length >= 3) {
      changed = false;
      for (let k = pts.length - 1; k >= 1; k -= 1) {
        const dx = pts[k][0] - pts[k - 1][0];
        const dy = pts[k][1] - pts[k - 1][1];
        if (dx * dx + dy * dy < 0.04 && pts.length > 2) {
          pts.splice(k, 1);
          changed = true;
        }
      }
      for (let k = 1; k < pts.length - 1; k += 1) {
        const v1x = pts[k][0] - pts[k - 1][0];
        const v1y = pts[k][1] - pts[k - 1][1];
        const v2x = pts[k + 1][0] - pts[k][0];
        const v2y = pts[k + 1][1] - pts[k][1];
        const l1Sq = v1x * v1x + v1y * v1y;
        const l2Sq = v2x * v2x + v2y * v2y;
        if (l1Sq > 1e-8 && l2Sq > 1e-8) {
          const dot = v1x * v2x + v1y * v2y;
          const isEndAdj = k === 1 || k === pts.length - 2;
          const cosSqThresh = isEndAdj ? 0.25 : 0.7225;
          if (dot < 0 && dot * dot > cosSqThresh * l1Sq * l2Sq) {
            if (k === 1 && l1Sq < l2Sq) pts.shift();
            else if (k === pts.length - 2 && l2Sq < l1Sq) pts.pop();
            else pts.splice(k, 1);
            changed = true;
            break;
          }
          // Collapse redundant collinear short stub vertices (e.g. straight 3u snap after 120u span)
          const minSq = l1Sq < l2Sq ? l1Sq : l2Sq;
          const maxSq = l1Sq > l2Sq ? l1Sq : l2Sq;
          if (maxSq > 9.0 * minSq && dot > 0 && dot * dot >= 0.9604 * l1Sq * l2Sq) {
            const cx = pts[k + 1][0] - pts[k - 1][0];
            const cy = pts[k + 1][1] - pts[k - 1][1];
            const cSq = cx * cx + cy * cy;
            if (cSq > 1e-8) {
              const cross = v1x * cy - v1y * cx;
              if (cross * cross <= 0.1225 * cSq) {
                pts.splice(k, 1);
                changed = true;
                break;
              }
            }
          }
        }
      }
    }
    // Guard uniform Catmull-Rom monotonicity: ensure no remaining bend has adjacent segment ratio > 3.2x
    // by inserting exact collinear guard points along the longer segment (0.000u path deviation!).
    let guardInserts = 0;
    while (pts.length >= 3 && guardInserts < 10) {
      let inserted = false;
      for (let k = 1; k < pts.length - 1; k += 1) {
        const v1x = pts[k][0] - pts[k - 1][0];
        const v1y = pts[k][1] - pts[k - 1][1];
        const v2x = pts[k + 1][0] - pts[k][0];
        const v2y = pts[k + 1][1] - pts[k][1];
        const l1Sq = v1x * v1x + v1y * v1y;
        const l2Sq = v2x * v2x + v2y * v2y;
        if (l1Sq <= 1e-8 || l2Sq <= 1e-8) continue;
        if (l1Sq > 10.24 * l2Sq) {
          const l1 = Math.sqrt(l1Sq);
          const l2 = Math.sqrt(l2Sq);
          const step = Math.min(l1 * 0.5, l2 * 2.5);
          const t = step / l1;
          pts.splice(k, 0, roundPt([pts[k][0] - v1x * t, pts[k][1] - v1y * t]));
          inserted = true;
          guardInserts += 1;
          break;
        }
        if (l2Sq > 10.24 * l1Sq) {
          const l1 = Math.sqrt(l1Sq);
          const l2 = Math.sqrt(l2Sq);
          const step = Math.min(l2 * 0.5, l1 * 2.5);
          const t = step / l2;
          pts.splice(k + 1, 0, roundPt([pts[k][0] + v2x * t, pts[k][1] + v2y * t]));
          inserted = true;
          guardInserts += 1;
          break;
        }
      }
      if (!inserted) break;
    }
  }
}
