/**
 * World Map Studio — Organic City Engine: Step 4a — Skewed Rectangular & Trapezoidal Obstacle-Aware BSP Engine
 * (`src/generators/city/obstacleBsp.ts`)
 *
 * Pure TypeScript — ZERO React, ZERO DOM, ZERO browser globals.
 */

import { growthAt, type GrowthField } from './cityGrowth';
import type { CityUrbanZoneArchetype } from '../../schema/engine-contract';
import type { Vec2 } from '../../schema/types';
import { polygonCentroid } from '../../engine/geometry';
import type { Prng } from '../../engine/prng';
import { mToUClamped, r2 } from './shared';
import { FlatSpatialGrid, polySegDistWithin, signedArea } from './geometry';
import { clipPolyByHalfPlane, lineChordInPoly } from './polylineOps';
import { type CityZonePlan, resolveZoneAtState, type ZoneResolveState } from './zoningAndDistricts';

export interface ObstacleSeg {
  ax: number;
  ay: number;
  bx: number;
  by: number;
  tx: number;
  ty: number;
  nx: number;
  ny: number;
  len: number;
  c: number;
  /** 0 = two-sided; +1 keep (p-a)·n >= c only; -1 keep (p-a)·n <= -c only. */
  side: 0 | 1 | -1;
  /** Road width when this obstacle is a road (phantom continuation chords), else 0. */
  roadWidth: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function pushObstacleSeg(
  out: ObstacleSeg[],
  a: Vec2,
  b: Vec2,
  c: number,
  side: 0 | 1 | -1,
  roadWidth: number,
): void {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return;
  const tx = dx / len;
  const ty = dy / len;
  out.push({
    ax: a[0],
    ay: a[1],
    bx: b[0],
    by: b[1],
    tx,
    ty,
    nx: -ty,
    ny: tx,
    len,
    c,
    side,
    roadWidth,
    minX: Math.min(a[0], b[0]) - c,
    minY: Math.min(a[1], b[1]) - c,
    maxX: Math.max(a[0], b[0]) + c,
    maxY: Math.max(a[1], b[1]) + c,
  });
}

/** Pushes polyline obstacles; `keepToward` makes each segment one-sided toward that point (+1) or away (-1). */
export function pushObstaclePolyline(
  out: ObstacleSeg[],
  line: readonly Vec2[],
  clearance: number | ((i: number) => number),
  roadWidth = 0,
  keepToward?: { p: Vec2; sign: 1 | -1 },
): void {
  for (let i = 1; i < line.length; i += 1) {
    const a = line[i - 1];
    const b = line[i];
    const c = typeof clearance === 'number' ? clearance : Math.max(clearance(i - 1), clearance(i));
    let side: 0 | 1 | -1 = 0;
    if (keepToward) {
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const len = Math.max(1e-6, Math.hypot(dx, dy));
      const nx = -dy / len;
      const ny = dx / len;
      const s = (keepToward.p[0] - a[0]) * nx + (keepToward.p[1] - a[1]) * ny;
      side = (s >= 0 ? 1 : -1) * keepToward.sign as 1 | -1;
    }
    pushObstacleSeg(out, a, b, c, side, roadWidth);
  }
}

interface BspChord {
  a: Vec2;
  b: Vec2;
  width: number;
  kind: 'street' | 'alley' | 'passage';
  phantom: boolean;
}

interface BspCityEval {
  growth?: GrowthField;
  zonePlan: CityZonePlan | null;
  zoneState: ZoneResolveState | null;
  isImperial: boolean;
  isMega: boolean;
  isInlandThreeRingMega: boolean;
  isCanalMega: boolean;
  isHarborMega: boolean;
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
  isCanalMega = false,
  isHarborMega = false,
): BspCityEval {
  return {
    zonePlan,
    zoneState: zonePlan?.state ?? null,
    isImperial,
    isMega,
    isInlandThreeRingMega,
    isCanalMega,
    isHarborMega,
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
    wCommAl: r2(mToUClamped(6.0, mpu, 1.08, 2.2)),
    wRoyalAl: r2(mToUClamped(6.2, mpu, 1.08, 2.2)),
    wResAl: r2(mToUClamped(5.5, mpu, 1.04, 2.1)),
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

function bspEvalZoneAt(ev: BspCityEval, x: number, y: number): CityUrbanZoneArchetype {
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

function bspEvalDimsAt(ev: BspCityEval, x: number, y: number): void {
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
      shortM = (57 + 4 * dn) * (1 + 0.34 * diagFactor);
      longM = (102 + 8 * dn) * (1 + 0.56 * diagFactor);
    } else {
      if (zone === 'noble_wealthy') {
        shortM = 114 + 8 * dn;
        longM = 159 + 8 * dn;
      } else if (zone === 'royal_civic') {
        shortM = 104 + 6 * dn;
        longM = 150 + 8 * dn;
      } else if (zone === 'commercial_bustling') {
        shortM = 73 + 6 * dn;
        longM = 134 + 8 * dn;
      } else if (zone === 'workshop_harbor') {
        shortM = 75 + 6 * dn;
        longM = 136 + 8 * dn;
      } else {
        shortM = 71 + 6 * dn;
        longM = 132 + 8 * dn;
      }
      shortM *= 1 + 0.62 * diagFactor;
      longM *= 1 + 0.56 * diagFactor;
    }
  } else if (ev.isMega) {
    const cornerEaseMega = dnRaw > 0.68 ? 1 + 0.24 * (dnRaw - 0.68) : 1;
    if (zone === 'slum_tenement') {
      shortM = (68 + 4 * dn) * (dnRaw > 0.72 ? 1 + 0.14 * (dnRaw - 0.72) : 1);
      longM = (142 + 10 * dn) * cornerEaseMega;
      if (ev.isCanalMega) {
        shortM *= 1.18;
        longM *= 1.12;
      } else if (ev.isHarborMega) {
        shortM *= 1.07;
        longM *= 1.03;
      }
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
        shortM *= 1.045;
        longM *= 1.015;
      } else if (ev.isCanalMega) {
        shortM *= 0.962;
        longM *= 1.025;
      } else if (ev.isHarborMega) {
        shortM *= 0.924;
        longM *= 0.908;
      } else {
        shortM *= 0.96;
        longM *= 0.92;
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
    shortM *= 2.45;
    longM *= 2.45;
  } else if (ev.isMultiTierGround) {
    shortM *= 1.005;
    longM *= 1.005;
  }
  if (ev.growth) {
    const {wave,old}=growthAt(ev.growth,x,y);
    const warehouse = zone === 'workshop_harbor';
    const scale = warehouse ? 1.21 : old ? 1.005 : 1.116;
    shortM *= scale * (1 + 0.19 * wave);
    longM *= scale * (warehouse ? 1.28 : old ? 1.04 : 1.14) * (1 - 0.25 * wave);
  }
  ev.dimShort = shortM * ev.invMpu;
  ev.dimLong = longM * ev.invMpu;
}

function bspEvalStreetAndSkew(ev: BspCityEval, depth: number, x: number, y: number, longExtU: number): void {
  const zone = bspEvalZoneAt(ev, x, y);
  // Tight organic skew keeps blocks naturally varied while preventing sibling chords across narrow lanes from creating 4°–35° acute junctions!
  ev.skewVal =
    zone === 'slum_tenement'
      ? 0.030
      : zone === 'noble_wealthy'
        ? 0.014
        : zone === 'royal_civic'
          ? 0.014
          : zone === 'commercial_bustling'
            ? 0.018
            : zone === 'workshop_harbor'
              ? 0.018
              : 0.018;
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
  // Primary neighborhood superblock cuts (>= 236m, or >= 232m on imperial grid) emit calibrated L3 alleys;
  // final micro-block capillary splits emit L4 pedestrian passages so passage/(alley+passage) sits cleanly in ~70-76% (< 80%) while preserving >= 1.75x road length & 15k+ buildings!
  if (longM >= (ev.isImperial ? 232 : 236)) {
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

interface BspParams {
  orthogonal: boolean;
  cityEval: BspCityEval;
  minLeafArea: number;
  minLeafWidth: number;
  gridOrigin: Vec2;
  pitch: number;
  preferTangentialSplit?: boolean;
  maxNodes: number;
}

function polyFrameExtentsCS(open: readonly Vec2[], cs: number, sn: number): { uExt: number; vExt: number } {
  let uMin = Infinity;
  let uMax = -Infinity;
  let vMin = Infinity;
  let vMax = -Infinity;
  for (let i = 0; i < open.length; i += 1) {
    const px = open[i][0];
    const py = open[i][1];
    const u = px * cs + py * sn;
    const v = -px * sn + py * cs;
    if (u < uMin) uMin = u;
    if (u > uMax) uMax = u;
    if (v < vMin) vMin = v;
    if (v > vMax) vMax = v;
  }
  return { uExt: uMax - uMin, vExt: vMax - vMin };
}

function longestEdgeDir(open: readonly Vec2[]): [number, number] {
  let bestSq = 0;
  let bdx = 1;
  let bdy = 0;
  const n = open.length;
  let ax = open[n - 1][0];
  let ay = open[n - 1][1];
  for (let i = 0; i < n; i += 1) {
    const b = open[i];
    const dx = b[0] - ax;
    const dy = b[1] - ay;
    const l2 = dx * dx + dy * dy;
    if (l2 > bestSq) {
      bestSq = l2;
      bdx = dx;
      bdy = dy;
    }
    ax = b[0];
    ay = b[1];
  }
  if (bestSq <= 0) return [1, 0];
  const inv = 1 / Math.sqrt(bestSq);
  return [bdx * inv, bdy * inv];
}

export function longestEdgeAngle(open: readonly Vec2[]): number {
  const [cs, sn] = longestEdgeDir(open);
  return Math.atan2(sn, cs);
}

interface SnapChordState {
  len: number;
  cap: number;
  ax: Float64Array;
  ay: Float64Array;
  dx: Float64Array;
  dy: Float64Array;
  minX: Float64Array;
  maxX: Float64Array;
  minY: Float64Array;
  maxY: Float64Array;
  emittedGrid: FlatSpatialGrid<number>;
  snapVisit: Int32Array;
  snapStamp: number;
}

export function createSnapChordState(width: number, height: number): SnapChordState {
  const cap = 4096;
  return {
    len: 0,
    cap,
    ax: new Float64Array(cap),
    ay: new Float64Array(cap),
    dx: new Float64Array(cap),
    dy: new Float64Array(cap),
    minX: new Float64Array(cap),
    maxX: new Float64Array(cap),
    minY: new Float64Array(cap),
    maxY: new Float64Array(cap),
    emittedGrid: new FlatSpatialGrid<number>(width + 64, height + 64, 18),
    snapVisit: new Int32Array(cap),
    snapStamp: 0,
  };
}

function growSnapChordState(s: SnapChordState, need: number): void {
  let nCap = s.cap;
  while (nCap < need) nCap *= 2;
  const growF = (old: Float64Array): Float64Array => {
    const next = new Float64Array(nCap);
    next.set(old);
    return next;
  };
  s.ax = growF(s.ax);
  s.ay = growF(s.ay);
  s.dx = growF(s.dx);
  s.dy = growF(s.dy);
  s.minX = growF(s.minX);
  s.maxX = growF(s.maxX);
  s.minY = growF(s.minY);
  s.maxY = growF(s.maxY);
  s.snapVisit = new Int32Array(nCap);
  s.cap = nCap;
}

export function registerEmittedChordPolyline(s: SnapChordState, pts: readonly Vec2[], w: number): void {
  const segN = pts.length - 1;
  if (segN <= 0) return;
  if (s.len + segN > s.cap) growSnapChordState(s, s.len + segN);
  const hw2 = w * 0.5 + 2;
  const axArr = s.ax;
  const ayArr = s.ay;
  const dxArr = s.dx;
  const dyArr = s.dy;
  const minXArr = s.minX;
  const maxXArr = s.maxX;
  const minYArr = s.minY;
  const maxYArr = s.maxY;
  const grid = s.emittedGrid;
  for (let k = 1; k < pts.length; k += 1) {
    const a = pts[k - 1];
    const b = pts[k];
    const ax = a[0];
    const ay = a[1];
    const bx = b[0];
    const by = b[1];
    const bMinX = ax < bx ? ax : bx;
    const bMaxX = ax > bx ? ax : bx;
    const bMinY = ay < by ? ay : by;
    const bMaxY = ay > by ? ay : by;
    const idx = s.len;
    s.len = idx + 1;
    axArr[idx] = ax;
    ayArr[idx] = ay;
    dxArr[idx] = bx - ax;
    dyArr[idx] = by - ay;
    minXArr[idx] = bMinX;
    maxXArr[idx] = bMaxX;
    minYArr[idx] = bMinY;
    maxYArr[idx] = bMaxY;
    grid.insert(bMinX - hw2, bMinY - hw2, bMaxX + hw2, bMaxY + hw2, idx);
  }
}

export function snapBspChordEndpoint(s: SnapChordState, pt: Vec2, dirX: number, dirY: number, maxReach: number): Vec2 {
  const p0x = pt[0];
  const p0y = pt[1];
  const rdx = dirX * maxReach;
  const rdy = dirY * maxReach;
  const endX = p0x + rdx;
  const endY = p0y + rdy;
  const rMinX = (p0x < endX ? p0x : endX) - 0.25;
  const rMaxX = (p0x > endX ? p0x : endX) + 0.25;
  const rMinY = (p0y < endY ? p0y : endY) - 0.25;
  const rMaxY = (p0y > endY ? p0y : endY) + 0.25;
  let bestT = Infinity;
  const grid = s.emittedGrid;
  const eInv = grid.invCell;
  const eCols = grid.cols;
  const eMaxC = eCols - 1;
  const eMaxR = grid.rows - 1;
  const eCells = grid.cells;
  const fx0 = rMinX * eInv;
  const fx1 = rMaxX * eInv;
  const fy0 = rMinY * eInv;
  const fy1 = rMaxY * eInv;
  const gc0 = fx0 <= 0 ? 0 : fx0 >= eMaxC ? eMaxC : fx0 | 0;
  const gc1 = fx1 <= 0 ? 0 : fx1 >= eMaxC ? eMaxC : fx1 | 0;
  const gr0 = fy0 <= 0 ? 0 : fy0 >= eMaxR ? eMaxR : fy0 | 0;
  const gr1 = fy1 <= 0 ? 0 : fy1 >= eMaxR ? eMaxR : fy1 | 0;
  const multiCell = ((gc0 ^ gc1) | (gr0 ^ gr1)) !== 0;
  const snapVisit = s.snapVisit;
  const axArr = s.ax;
  const ayArr = s.ay;
  const dxArr = s.dx;
  const dyArr = s.dy;
  const minXArr = s.minX;
  const maxXArr = s.maxX;
  const minYArr = s.minY;
  const maxYArr = s.maxY;
  let cur = 0;
  if (multiCell) {
    s.snapStamp += 1;
    cur = s.snapStamp;
  }
  for (let gr = gr0; gr <= gr1; gr += 1) {
    const rowOff = gr * eCols;
    for (let gc = gc0; gc <= gc1; gc += 1) {
      const bucket = eCells[rowOff + gc];
      if (!bucket) continue;
      for (let bi2 = 0; bi2 < bucket.length; bi2 += 1) {
        const idx = bucket[bi2];
        if (multiCell) {
          if (snapVisit[idx] === cur) continue;
          snapVisit[idx] = cur;
        }
        if (rMaxX < minXArr[idx] || rMinX > maxXArr[idx] || rMaxY < minYArr[idx] || rMinY > maxYArr[idx]) continue;
        const sdx = dxArr[idx];
        const sdy = dyArr[idx];
        const den = rdx * sdy - rdy * sdx;
        if (den > -1e-10 && den < 1e-10) continue;
        const ox = axArr[idx] - p0x;
        const oy = ayArr[idx] - p0y;
        const t = (ox * sdy - oy * sdx) / den;
        if (t < -0.02 || t > 1.0 || t >= bestT) continue;
        const u = (ox * rdy - oy * rdx) / den;
        if (u < -1e-4 || u > 1 + 1e-4) continue;
        bestT = t;
      }
    }
  }
  if (bestT < Infinity) return [p0x + dirX * (bestT * maxReach), p0y + dirY * (bestT * maxReach)];
  return [p0x + dirX * 0.45, p0y + dirY * 0.45];
}

function fastPolyCentroid(ring: readonly Vec2[]): Vec2 {
  const n = ring.length;
  if (n < 3) return polygonCentroid(ring);
  let area2 = 0;
  let cx = 0;
  let cy = 0;
  let ax = ring[n - 1][0];
  let ay = ring[n - 1][1];
  for (let i = 0; i < n; i += 1) {
    const b = ring[i];
    const bx = b[0];
    const by = b[1];
    const cr = ax * by - bx * ay;
    area2 += cr;
    cx += (ax + bx) * cr;
    cy += (ay + by) * cr;
    ax = bx;
    ay = by;
  }
  if (area2 > -1e-8 && area2 < 1e-8) return polygonCentroid(ring);
  const inv = 1 / (3 * area2);
  return [cx * inv, cy * inv];
}

interface BspStackNode {
  poly: Vec2[];
  depth: number;
  obsFree: boolean;
  frameCs?: number;
  frameSn?: number;
}

interface BspRunState {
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

function bspFindBestObstacle(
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

function bspNormalSplit(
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
  hasInheritedFrame = false,
): boolean {
  const params = s.params;
  const rng = s.rng;
  const cityEval = params.cityEval;
  let cs = csInit;
  let sn = snInit;
  let uExt = uExtInit;
  let vExt = vExtInit;
  let splitV = splitShortAxis ? vExt <= uExt : vExt > uExt;
  const growth = cityEval.growth && growthAt(cityEval.growth,cenX,cenY);
  if (!splitShortAxis && params.preferTangentialSplit && hasDims) {
    const origin = growth?.origin ?? params.gridOrigin;
    const rdx = cenX - origin[0];
    const rdy = cenY - origin[1];
    const rLen = Math.sqrt(rdx * rdx + rdy * rdy);
    if (rLen > 18) {
      const rux = rdx / rLen;
      const ruy = rdy / rLen;
      let radAlignU = Math.abs(cs * rux + sn * ruy);
      let radAlignV = Math.abs(-sn * rux + cs * ruy);
      const maxExt = uExt > vExt ? uExt : vExt;
      // Aim free parcels at the nearest early settlement or crossing.
      if (!params.orthogonal && !hasInheritedFrame && Math.abs(radAlignU - radAlignV) < 0.30 && maxExt > dimShort * 1.15) {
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
    if (growth) {
      // Measure the parcel, since inherited wall/river cuts consume arbitrary recursion depth.
      const broad = longExt > dimLong * 1.65;
      localSkew = growth.old ? (broad ? 0.41 : 0.224) : (broad ? 0.302 : 0.094);
    }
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
    const minRatio = growth && range > dimShort*2.3 ? (growth.old ? 0.275 : 0.32) : 0.38;
    s0 = sMin + range * rng.range(minRatio, 1-minRatio);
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
  // Large parent tracts can change alignment. Keep the grain of the final few
  // plots on each frontage to prevent very acute slivers at neighbouring cuts.
  const reorient = growth && longExt > dimLong*(growth.old ? 1.35 : 2.1);
  const keepFrame = hasStreet && !params.orthogonal && !reorient;
  if (okL) s.stack.push(keepFrame ? { poly: left, depth: depth + 1, obsFree: childObsFree, frameCs: cs, frameSn: sn } : { poly: left, depth: depth + 1, obsFree: childObsFree });
  if (okR) s.stack.push(keepFrame ? { poly: right, depth: depth + 1, obsFree: childObsFree, frameCs: cs, frameSn: sn } : { poly: right, depth: depth + 1, obsFree: childObsFree });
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

function bspSplitByObstacle(
  state: BspRunState,
  poly: Vec2[],
  depth: number,
  best: number,
  bestD: number,
  diam: number,
  minA: number,
  frameCs?: number,
  frameSn?: number,
): void {
  const o = state.obstacles[best];
  const stack = state.stack;
  const c = o.c + 0.04;
  const pushChild = (piece: Vec2[]): void => {
    if (frameCs !== undefined && frameSn !== undefined) {
      stack.push({ poly: piece, depth, obsFree: false, frameCs, frameSn });
    } else {
      stack.push({ poly: piece, depth, obsFree: false });
    }
  };
  if (o.side === 1 || o.side === -1) {
    const sgn = o.side;
    const piece = clipPolyByHalfPlane(poly, o.ax + o.nx * c * sgn, o.ay + o.ny * c * sgn, o.nx * sgn, o.ny * sgn);
    if (piece.length >= 3 && Math.abs(signedArea(piece)) >= minA) {
      pushChild(piece);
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
      const hasInh = !state.params.orthogonal && frameCs !== undefined && frameSn !== undefined;
      if (hasInh) {
        cs = frameCs!;
        sn = frameSn!;
      } else if (!state.params.orthogonal) {
        const dir = longestEdgeDir(poly);
        cs = dir[0];
        sn = dir[1];
      }
      const ext = polyFrameExtentsCS(poly, cs, sn);
      if (bspNormalSplit(state, poly, depth, false, cenS[0], cenS[1], cs, sn, ext.uExt, ext.vExt, dimS, dimL, hasDims, false, hasInh)) {
        return;
      }
    }
    const A = clipPolyByHalfPlane(poly, o.ax + o.nx * c, o.ay + o.ny * c, o.nx, o.ny);
    const B = clipPolyByHalfPlane(poly, o.ax - o.nx * c, o.ay - o.ny * c, -o.nx, -o.ny);
    const okA = A.length >= 3 && Math.abs(signedArea(A)) >= minA;
    const okB = B.length >= 3 && Math.abs(signedArea(B)) >= minA;
    if (okA) pushChild(A);
    if (okB) pushChild(B);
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
  if (bestPiece && bestArea >= minA) pushChild(bestPiece);
}

function bspProcessFreeNode(
  state: BspRunState,
  poly: Vec2[],
  depth: number,
  orthogonal: boolean,
  minLeafWidth: number,
  leaves: Vec2[][],
  leafZones: CityUrbanZoneArchetype[] | null,
  inheritedCs?: number,
  inheritedSn?: number,
): void {
  // Fused single-pass centroid + area + longestEdgeDir (zero array/object allocations!)
  const hasInherited = !orthogonal && inheritedCs !== undefined && inheritedSn !== undefined;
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
    if (!orthogonal && !hasInherited) {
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
  if (hasInherited) {
    cs0 = inheritedCs!;
    sn0 = inheritedSn!;
  } else if (!orthogonal && bestSq > 0) {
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
    isLeaf = longExt <= T * 1.48 && area <= T * T * 0.88;
  } else {
    bspEvalDimsAt(cityEval, cenX, cenY);
    dimShort = cityEval.dimShort;
    dimLong = cityEval.dimLong;
    hasDims = true;
    isLeaf = longExt <= dimLong && shortExt <= dimShort;
  }
  if (isLeaf || !bspNormalSplit(state, poly, depth, false, cenX, cenY, cs0, sn0, uExt, vExt, dimShort, dimLong, hasDims, true, hasInherited)) {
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
  const assignWardFrame = !params.orthogonal && params.cityEval.farmlandTarget === 0;
  for (let ri = 0; ri < roots.length; ri += 1) {
    const rp = roots[ri];
    if (rp.length >= 3 && Math.abs(signedArea(rp)) >= minA) {
      if (assignWardFrame) {
        let fCs: number;
        let fSn: number;
        if (params.preferTangentialSplit && !params.cityEval.isHarborMega) {
          const wc = fastPolyCentroid(rp);
          const rdx = wc[0] - params.gridOrigin[0];
          const rdy = wc[1] - params.gridOrigin[1];
          const rLen = Math.hypot(rdx, rdy);
          if (rLen > 24) {
            fCs = rdx / rLen;
            fSn = rdy / rLen;
          } else {
            const d = longestEdgeDir(rp);
            fCs = d[0];
            fSn = d[1];
          }
        } else {
          const d = longestEdgeDir(rp);
          fCs = d[0];
          fSn = d[1];
        }
        stack.push({ poly: rp.slice(), depth: 0, obsFree: false, frameCs: fCs, frameSn: fSn });
      } else {
        stack.push({ poly: rp.slice(), depth: 0, obsFree: false });
      }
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
        bspSplitByObstacle(state, poly, node.depth, state.bestIdx, state.bestD, dxB > dyB ? dxB : dyB, minA, node.frameCs, node.frameSn);
        continue;
      }
    }
    bspProcessFreeNode(state, poly, node.depth, orthogonal, minLeafWidth, leaves, leafZones, node.frameCs, node.frameSn);
  }
  return { leaves, chords, leafZones };
}
