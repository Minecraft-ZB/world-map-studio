/**
 * World Map Studio — Organic City Engine: Step 6a — Zone Building Profiles, Compound Shapes & Spatial Building Context
 * (`src/generators/city/buildingContext.ts`)
 *
 * Pure TypeScript — ZERO React, ZERO DOM, ZERO browser globals.
 */

import type {
  CityUrbanZoneArchetype,
  StreetBlockKind,
  StreetLayoutScene,
} from '../../schema/engine-contract';
import { DEFAULT_COORDINATE_HEIGHT, DEFAULT_COORDINATE_WIDTH, type Vec2 } from '../../schema/types';
import { polygonCentroid } from '../../engine/geometry';
import { closeRing, mToUClamped, stripClosingDuplicate } from './shared';
import {
  type BBox4,
  bboxGap4,
  bboxOfPts,
  buildPolyCache,
  FlatSpatialGrid,
  minDistToOpenRing,
  pointInOpenPolyXY,
  type PolyCache,
  polyPolyCloserThan,
  polyPolylineCloserThan,
  polySegCloserThan,
} from './geometry';
import { polyHitsWater } from './polylineOps';
import { computeMonumentalOverlookDisks } from './landmarksAndPlazas';

/* -------------------------------------------------------------------------- */
/* 9. Step 6 — 6-Archetype Megacity Architecture + Poisson Clustered Ecology  */
/* -------------------------------------------------------------------------- */
interface BuildingTypeSpec {
  kind: StreetBlockKind;
  wMin: number;
  wMax: number;
  dMin: number;
  dMax: number;
}

interface ZoneBuildingProfile {
  spec: BuildingTypeSpec;
  altSpec: BuildingTypeSpec;
  blockInset: number;
  minGap: number;
  gapLo: number;
  gapHi: number;
  frontOffLo: number;
  frontOffHi: number;
  maxInnerRings: number;
  targetCoverage: number;
  allowCornerL: number;
  skewJitter: number;
  tier3Prob: number;
  tier2Prob: number;
}

function makeBuildingSpec(
  kind: StreetBlockKind,
  wMin: number,
  wMax: number,
  dMin: number,
  dMax: number,
): BuildingTypeSpec {
  return { kind, wMin, wMax, dMin, dMax };
}

makeBuildingSpec('residential', 0.5, 0.5, 0.5, 0.5);

export const COTTAGE_SPEC: BuildingTypeSpec = makeBuildingSpec('residential', 11.0, 18.5, 9.0, 14.5);

function makeZoneProfile(p: ZoneBuildingProfile): ZoneBuildingProfile {
  return {
    spec: makeBuildingSpec(p.spec.kind, p.spec.wMin, p.spec.wMax, p.spec.dMin, p.spec.dMax),
    altSpec: makeBuildingSpec(p.altSpec.kind, p.altSpec.wMin, p.altSpec.wMax, p.altSpec.dMin, p.altSpec.dMax),
    blockInset: p.blockInset,
    minGap: p.minGap,
    gapLo: p.gapLo,
    gapHi: p.gapHi,
    frontOffLo: p.frontOffLo,
    frontOffHi: p.frontOffHi,
    maxInnerRings: p.maxInnerRings,
    targetCoverage: p.targetCoverage,
    allowCornerL: p.allowCornerL,
    skewJitter: p.skewJitter,
    tier3Prob: p.tier3Prob,
    tier2Prob: p.tier2Prob,
  };
}

makeZoneProfile({
  spec: COTTAGE_SPEC,
  altSpec: COTTAGE_SPEC,
  blockInset: 0.5,
  minGap: 0.5,
  gapLo: 0.5,
  gapHi: 0.5,
  frontOffLo: 0.5,
  frontOffHi: 0.5,
  maxInnerRings: 1,
  targetCoverage: 0.5,
  allowCornerL: 0.5,
  skewJitter: 0.5,
  tier3Prob: 0.5,
  tier2Prob: 0.5,
});

export const ZONE_PROFILES: Record<CityUrbanZoneArchetype, ZoneBuildingProfile> = {
  slum_tenement: makeZoneProfile({
    spec: { kind: 'residential', wMin: 9.5, wMax: 10.3, dMin: 15.0, dMax: 17.8 },
    altSpec: { kind: 'residential', wMin: 9.4, wMax: 10.1, dMin: 13.6, dMax: 16.4 },
    blockInset: 0.04,
    minGap: 0.03,
    gapLo: 0.02,
    gapHi: 0.05,
    frontOffLo: 0.0,
    frontOffHi: 0.02,
    maxInnerRings: 1,
    targetCoverage: 0.96,
    allowCornerL: 0.0,
    skewJitter: 0.025,
    tier3Prob: 0.0,
    tier2Prob: 0.14,
  }),
  noble_wealthy: makeZoneProfile({
    spec: { kind: 'core', wMin: 34.0, wMax: 48.0, dMin: 26.5, dMax: 36.5 },
    altSpec: { kind: 'residential', wMin: 28.0, wMax: 40.0, dMin: 24.5, dMax: 33.5 },
    blockInset: 0.65,
    minGap: 0.85,
    gapLo: 0.9,
    gapHi: 1.8,
    frontOffLo: 0.2,
    frontOffHi: 0.65,
    maxInnerRings: 0,
    targetCoverage: 0.38,
    allowCornerL: 0.0,
    skewJitter: 0.0,
    tier3Prob: 0.50,
    tier2Prob: 0.95,
  }),
  commercial_bustling: makeZoneProfile({
    spec: { kind: 'commercial', wMin: 13.4, wMax: 14.2, dMin: 22.0, dMax: 27.6 },
    altSpec: { kind: 'commercial', wMin: 13.2, wMax: 14.0, dMin: 20.8, dMax: 25.5 },
    blockInset: 0.08,
    minGap: 0.04,
    gapLo: 0.03,
    gapHi: 0.07,
    frontOffLo: 0.0,
    frontOffHi: 0.03,
    maxInnerRings: 1,
    targetCoverage: 0.90,
    allowCornerL: 0.14,
    skewJitter: 0.0,
    tier3Prob: 0.26,
    tier2Prob: 0.84,
  }),
  royal_civic: makeZoneProfile({
    spec: { kind: 'core', wMin: 11.4, wMax: 13.6, dMin: 21.0, dMax: 27.0 },
    altSpec: { kind: 'core', wMin: 11.0, wMax: 13.0, dMin: 19.0, dMax: 24.0 },
    blockInset: 0.08,
    minGap: 0.04,
    gapLo: 0.03,
    gapHi: 0.07,
    frontOffLo: 0.01,
    frontOffHi: 0.03,
    maxInnerRings: 1,
    targetCoverage: 0.92,
    allowCornerL: 0.16,
    skewJitter: 0.0,
    tier3Prob: 0.58,
    tier2Prob: 0.95,
  }),
  workshop_harbor: makeZoneProfile({
    spec: { kind: 'workshop', wMin: 14.5, wMax: 15.5, dMin: 24.8, dMax: 31.8 },
    altSpec: { kind: 'dock', wMin: 14.2, wMax: 15.1, dMin: 23.4, dMax: 29.4 },
    blockInset: 0.10,
    minGap: 0.06,
    gapLo: 0.05,
    gapHi: 0.14,
    frontOffLo: 0.01,
    frontOffHi: 0.05,
    maxInnerRings: 1,
    targetCoverage: 0.70,
    allowCornerL: 0.12,
    skewJitter: 0.0,
    tier3Prob: 0.06,
    tier2Prob: 0.45,
  }),
  residential_middle: makeZoneProfile({
    spec: { kind: 'residential', wMin: 11.4, wMax: 12.0, dMin: 18.0, dMax: 21.8 },
    altSpec: { kind: 'residential', wMin: 11.2, wMax: 11.8, dMin: 16.8, dMax: 20.4 },
    blockInset: 0.09,
    minGap: 0.04,
    gapLo: 0.04,
    gapHi: 0.10,
    frontOffLo: 0.01,
    frontOffHi: 0.05,
    maxInnerRings: 1,
    targetCoverage: 0.76,
    allowCornerL: 0.10,
    skewJitter: 0.0,
    tier3Prob: 0.12,
    tier2Prob: 0.56,
  }),
};

export function makeUShapePoly(
  cx: number,
  cy: number,
  w: number,
  d: number,
  wingW: number,
  wingD: number,
  angle: number,
): Vec2[] {
  const hw = w * 0.5;
  const hd = d * 0.5;
  const ww = Math.min(wingW, w * 0.34);
  const wd = Math.min(wingD, d * 0.48);
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const xL = -hw;
  const xR = hw;
  const xIL = -hw + ww;
  const xIR = hw - ww;
  const yT = -hd;
  const yB = hd;
  const yM = -hd + wd;
  return [
    [cx + xL * c - yT * s, cy + xL * s + yT * c],
    [cx + xR * c - yT * s, cy + xR * s + yT * c],
    [cx + xR * c - yB * s, cy + xR * s + yB * c],
    [cx + xIR * c - yB * s, cy + xIR * s + yB * c],
    [cx + xIR * c - yM * s, cy + xIR * s + yM * c],
    [cx + xIL * c - yM * s, cy + xIL * s + yM * c],
    [cx + xIL * c - yB * s, cy + xIL * s + yB * c],
    [cx + xL * c - yB * s, cy + xL * s + yB * c],
  ];
}

export function makeLShapeManorPoly(
  cx: number,
  cy: number,
  w: number,
  d: number,
  wingW: number,
  wingD: number,
  angle: number,
): Vec2[] {
  const hw = w * 0.5;
  const hd = d * 0.5;
  const ww = Math.min(wingW, w * 0.46);
  const wd = Math.min(wingD, d * 0.52);
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const xL = -hw;
  const xR = hw;
  const xI = -hw + ww;
  const yT = -hd;
  const yB = hd;
  const yM = -hd + wd;
  return [
    [cx + xL * c - yT * s, cy + xL * s + yT * c],
    [cx + xR * c - yT * s, cy + xR * s + yT * c],
    [cx + xR * c - yM * s, cy + xR * s + yM * c],
    [cx + xI * c - yM * s, cy + xI * s + yM * c],
    [cx + xI * c - yB * s, cy + xI * s + yB * c],
    [cx + xL * c - yB * s, cy + xL * s + yB * c],
  ];
}

export interface UrbanFrontRoadSeg {
  a: Vec2;
  b: Vec2;
  ax: number;
  ay: number;
  bx: number;
  by: number;
  dx: number;
  dy: number;
  l2: number;
  halfW: number;
  tx: number;
  ty: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  box: BBox4;
}

export interface BuildingCtx {
  waterCaches: PolyCache[];
  wtrMinX: number;
  wtrMinY: number;
  wtrMaxX: number;
  wtrMaxY: number;
  walls: Array<{
    a: Vec2;
    b: Vec2;
    ax: number;
    ay: number;
    bx: number;
    by: number;
    dx: number;
    dy: number;
    l2: number;
    buf: number;
    ringIdx: number;
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
    box: BBox4;
  }>;
  wallGrid: FlatSpatialGrid<number>;
  landmarks: Array<{ open: Vec2[]; box: BBox4 }>;
  lmGrid: FlatSpatialGrid<number>;
  visitL: Int32Array;
  lmMinX: number;
  lmMinY: number;
  lmMaxX: number;
  lmMaxY: number;
  roads: Array<{
    a: Vec2;
    b: Vec2;
    ax: number;
    ay: number;
    bx: number;
    by: number;
    dx: number;
    dy: number;
    nx: number;
    ny: number;
    l2: number;
    half: number;
    rawHalf: number;
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
    box: BBox4;
  }>;
  roadGrid: FlatSpatialGrid<number>;
  urbanRoads: UrbanFrontRoadSeg[];
  urbanRoadGrid: FlatSpatialGrid<number>;
  moats: Array<{
    outer: Vec2[];
    outerClosed: Vec2[];
    outerCache: PolyCache;
    inner: Vec2[] | null;
    innerClosed: Vec2[] | null;
    innerCache: PolyCache | null;
    box: BBox4;
    innerCx: number;
    innerCy: number;
    innerSafeRadSq: number;
  }>;
  visitW: Int32Array;
  visitR: Int32Array;
  visitU: Int32Array;
  stamp: { v: number };
}

export function isPolyStreetFronted(
  poly: readonly Vec2[],
  localUrbanRoads: readonly UrbanFrontRoadSeg[],
  maxFactor = 1.30,
  cxIn?: number,
  cyIn?: number,
  minSideIn = 0,
  diagIn = 0,
): boolean {
  const n = localUrbanRoads.length;
  if (n === 0) return true;
  let cx: number;
  let cy: number;
  if (cxIn !== undefined && cyIn !== undefined && poly.length === 4) {
    cx = cxIn;
    cy = cyIn;
  } else {
    const c = polygonCentroid(poly);
    cx = c[0];
    cy = c[1];
  }
  const hasBounds = minSideIn > 0 && diagIn > 0;
  const earlyAcceptD = hasBounds ? maxFactor * minSideIn : -1;
  let bestEdgeD = hasBounds ? maxFactor * diagIn + 1e-4 : Infinity;
  let foundAny = false;
  let bestTx = 1;
  let bestTy = 0;
  for (let i = 0; i < n; i += 1) {
    const r = localUrbanRoads[i];
    const hw = r.halfW;
    const cap = bestEdgeD + hw;
    if (cx < r.minX - cap || cx > r.maxX + cap || cy < r.minY - cap || cy > r.maxY + cap) {
      continue;
    }
    const rax = r.ax;
    const ray = r.ay;
    const rdx = r.dx;
    const rdy = r.dy;
    const rl2 = r.l2;
    let ru = rl2 > 1e-12 ? ((cx - rax) * rdx + (cy - ray) * rdy) / rl2 : 0;
    if (ru < 0) ru = 0;
    else if (ru > 1) ru = 1;
    const rqx = cx - (rax + rdx * ru);
    const rqy = cy - (ray + rdy * ru);
    const d2 = rqx * rqx + rqy * rqy;
    if (d2 >= cap * cap) continue;
    const d = Math.sqrt(d2);
    const ed = d > hw ? d - hw : 0;
    if (ed <= earlyAcceptD) return true;
    if (ed < bestEdgeD) {
      bestEdgeD = ed;
      bestTx = r.tx;
      bestTy = r.ty;
      foundAny = true;
      if (ed === 0) break;
    }
  }
  if (!foundAny) return false;
  const nx = -bestTy;
  const ny = bestTx;
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < poly.length; i += 1) {
    const p = poly[i][0] * nx + poly[i][1] * ny;
    if (p < lo) lo = p;
    if (p > hi) hi = p;
  }
  const eaveDepthU = Math.max(0, hi - lo);
  return bestEdgeD <= maxFactor * eaveDepthU;
}

export const buildingCtxCache = new WeakMap<
  StreetLayoutScene,
  { ctx: BuildingCtx; sig: string; hasUrbanRoads: boolean; gw: number; gh: number }
>();

function populateBuildingCtxUrbanRoads(layout: StreetLayoutScene, gw: number, gh: number, ctx: BuildingCtx): void {
  const urbanRoads: UrbanFrontRoadSeg[] = [];
  const urbanRoadGrid = new FlatSpatialGrid<number>(gw, gh, 36);
  const streets = layout.streets;
  for (let si = 0; si < streets.length; si += 1) {
    const st = streets[si];
    const pts = st.points;
    if (pts.length < 2) continue;
    if (Boolean(st.elevated) || st.style === 'monumental_bridge' || st.style === 'viaduct') continue;
    const kind = st.kind;
    if (kind !== 'arterial' && kind !== 'street' && kind !== 'alley' && kind !== 'passage') continue;
    const id = st.id;
    if (id.startsWith('st-ext-') || id.startsWith('st-rail-ext-')) continue;
    const rawHalfW = st.width * 0.5;
    for (let k = 1; k < pts.length; k += 1) {
      const a = pts[k - 1];
      const b = pts[k];
      const ax = a[0];
      const ay = a[1];
      const bx = b[0];
      const by = b[1];
      const dx = bx - ax;
      const dy = by - ay;
      const l2 = dx * dx + dy * dy;
      const len = Math.sqrt(l2);
      if (len > 1e-6) {
        const minX = ax < bx ? ax : bx;
        const maxX = ax > bx ? ax : bx;
        const minY = ay < by ? ay : by;
        const maxY = ay > by ? ay : by;
        const box: BBox4 = { minX, minY, maxX, maxY };
        const uIdx = urbanRoads.length;
        urbanRoads.push({
          a,
          b,
          ax,
          ay,
          bx,
          by,
          dx,
          dy,
          l2,
          halfW: rawHalfW,
          tx: dx / len,
          ty: dy / len,
          minX,
          minY,
          maxX,
          maxY,
          box,
        });
        urbanRoadGrid.insert(
          minX - rawHalfW - 2,
          minY - rawHalfW - 2,
          maxX + rawHalfW + 2,
          maxY + rawHalfW + 2,
          uIdx,
        );
      }
    }
  }
  ctx.urbanRoads = urbanRoads;
  ctx.urbanRoadGrid = urbanRoadGrid;
  ctx.visitU = new Int32Array(Math.max(1, urbanRoads.length));
}

export function buildBuildingCtx(layout: StreetLayoutScene, mpu: number, needUrbanRoads = true): BuildingCtx {
  const sig = `${layout.streets.length}|${layout.walls?.length ?? 0}|${layout.landmarks?.length ?? 0}|${layout.verticalLinks?.length ?? 0}|${layout.waterFeatures.length}|${layout.blocks.length}|${mpu}`;
  const cached = buildingCtxCache.get(layout);
  if (cached && cached.sig === sig) {
    if (needUrbanRoads && !cached.hasUrbanRoads) {
      populateBuildingCtxUrbanRoads(layout, cached.gw, cached.gh, cached.ctx);
      cached.hasUrbanRoads = true;
    }
    return cached.ctx;
  }
  let maxX: number = DEFAULT_COORDINATE_WIDTH;
  let maxY: number = DEFAULT_COORDINATE_HEIGHT;
  for (const blk of layout.blocks) {
    for (const p of blk.polygon) {
      if (p[0] > maxX) maxX = p[0];
      if (p[1] > maxY) maxY = p[1];
    }
  }
  const gw = Math.ceil(maxX + 64);
  const gh = Math.ceil(maxY + 64);
  const wallsList = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  const outerPatrol = mToUClamped(14, mpu, 4.5, 9.0);
  const innerPatrol = mToUClamped(6.8, mpu, 1.4, 2.8);
  const walls: BuildingCtx['walls'] = [];
  const wallGrid = new FlatSpatialGrid<number>(gw, gh, 24);
  for (let wi = 0; wi < wallsList.length; wi += 1) {
    const w = wallsList[wi];
    const lines = w.segments && w.segments.length > 0 ? w.segments : [closeRing(stripClosingDuplicate(w.outerRing))];
    const buf = w.thickness * 0.5 + (wi === 0 ? outerPatrol : innerPatrol);
    for (const line of lines) {
      for (let k = 1; k < line.length; k += 1) {
        const a = line[k - 1];
        const b = line[k];
        const ax = a[0];
        const ay = a[1];
        const bx = b[0];
        const by = b[1];
        const dx = bx - ax;
        const dy = by - ay;
        const l2 = dx * dx + dy * dy;
        const minX = ax < bx ? ax : bx;
        const maxX = ax > bx ? ax : bx;
        const minY = ay < by ? ay : by;
        const maxY = ay > by ? ay : by;
        const box: BBox4 = { minX, minY, maxX, maxY };
        walls.push({ a, b, ax, ay, bx, by, dx, dy, l2, buf, ringIdx: wi, minX, minY, maxX, maxY, box });
        wallGrid.insert(minX - buf, minY - buf, maxX + buf, maxY + buf, walls.length - 1);
      }
    }
  }
  const roads: BuildingCtx['roads'] = [];
  const roadGrid = new FlatSpatialGrid<number>(gw, gh, 20);
  const urbanRoads: UrbanFrontRoadSeg[] = [];
  const urbanRoadGrid = new FlatSpatialGrid<number>(needUrbanRoads ? gw : 1, needUrbanRoads ? gh : 1, 36);
  for (const st of layout.streets) {
    if (st.points.length < 2) continue;
    const isElevatedMon = Boolean(st.elevated) || st.style === 'monumental_bridge' || st.style === 'viaduct';
    const margin =
      st.kind === 'arterial'
        ? 1.51
        : st.kind === 'passage'
          ? 0.31
          : 0.86;
    const half = isElevatedMon ? Math.max(6.5, st.width) * 0.5 + 3.0 : st.width * 0.5 + margin;
    const isUrbanFront =
      needUrbanRoads &&
      !isElevatedMon &&
      !st.id.startsWith('st-ext-') &&
      !st.id.startsWith('st-rail-ext-') &&
      (st.kind === 'arterial' || st.kind === 'street' || st.kind === 'alley' || st.kind === 'passage');
    const rawHalfW = st.width * 0.5;
    for (let k = 1; k < st.points.length; k += 1) {
      const a = st.points[k - 1];
      const b = st.points[k];
      const ax = a[0];
      const ay = a[1];
      const bx = b[0];
      const by = b[1];
      const dx = bx - ax;
      const dy = by - ay;
      const l2 = dx * dx + dy * dy;
      const len = Math.sqrt(l2);
      const invLen = len > 1e-6 ? 1 / len : 0;
      const rNx = -dy * invLen;
      const rNy = dx * invLen;
      const minX = ax < bx ? ax : bx;
      const maxX = ax > bx ? ax : bx;
      const minY = ay < by ? ay : by;
      const maxY = ay > by ? ay : by;
      const box: BBox4 = { minX, minY, maxX, maxY };
      roads.push({ a, b, ax, ay, bx, by, dx, dy, nx: rNx, ny: rNy, l2, half, rawHalf: rawHalfW, minX, minY, maxX, maxY, box });
      roadGrid.insert(minX - half - 1, minY - half - 1, maxX + half + 1, maxY + half + 1, roads.length - 1);
      if (isUrbanFront) {
        if (len > 1e-6) {
          const uIdx = urbanRoads.length;
          urbanRoads.push({
            a,
            b,
            ax,
            ay,
            bx,
            by,
            dx,
            dy,
            l2,
            halfW: rawHalfW,
            tx: dx / len,
            ty: dy / len,
            minX,
            minY,
            maxX,
            maxY,
            box,
          });
          urbanRoadGrid.insert(
            minX - rawHalfW - 2,
            minY - rawHalfW - 2,
            maxX + rawHalfW + 2,
            maxY + rawHalfW + 2,
            uIdx,
          );
        }
      }
    }
  }
  const landmarks: BuildingCtx['landmarks'] = [];
  for (const lm of layout.landmarks ?? []) {
    for (const part of [lm.footprint, ...(lm.wings ?? [])]) {
      const open = stripClosingDuplicate(part);
      if (open.length >= 3) landmarks.push({ open, box: bboxOfPts(open) });
    }
  }
  // Include monumental bridge semicircular overlook balconies so roofs never clip under protruding balconies
  for (const st of layout.streets) {
    const isElevatedMon = Boolean(st.elevated) || st.style === 'monumental_bridge' || st.style === 'viaduct';
    if (!isElevatedMon || st.points.length < 2) continue;
    for (const dk of computeMonumentalOverlookDisks(st.points, st.width, mpu)) {
      const oct: Vec2[] = [];
      const r = dk.radius + 0.8;
      for (let oi = 0; oi < 8; oi += 1) {
        const a = (oi / 8) * Math.PI * 2;
        oct.push([dk.center[0] + Math.cos(a) * r, dk.center[1] + Math.sin(a) * r]);
      }
      landmarks.push({ open: oct, box: bboxOfPts(oct) });
    }
  }
  // Reserve clear landing plazas around EVERY vertical link (stairs/ramps/lifts) so ZERO ordinary buildings ever bury a vertical link!
  for (const vl of layout.verticalLinks ?? []) {
    const oct: Vec2[] = [];
    const r = 10.5;
    for (let oi = 0; oi < 8; oi += 1) {
      const a = (oi / 8) * Math.PI * 2;
      oct.push([vl.position[0] + Math.cos(a) * r, vl.position[1] + Math.sin(a) * r]);
    }
    landmarks.push({ open: oct, box: bboxOfPts(oct) });
  }
  const moats: BuildingCtx['moats'] = [];
  for (const w of wallsList) {
    if (!w.hasMoat || !w.moatOuterRing) continue;
    const outer = stripClosingDuplicate(w.moatOuterRing);
    const inner = w.moatInnerRing ? stripClosingDuplicate(w.moatInnerRing) : null;
    let innerCx = 0;
    let innerCy = 0;
    let innerSafeRadSq = -1;
    if (inner && inner.length >= 3) {
      const ic = polygonCentroid(inner);
      innerCx = ic[0];
      innerCy = ic[1];
      if (pointInOpenPolyXY(innerCx, innerCy, inner)) {
        const minR = minDistToOpenRing(innerCx, innerCy, inner) - 2.6;
        if (minR > 0) innerSafeRadSq = minR * minR;
      }
    }
    const outerCache = buildPolyCache(outer);
    const innerCache = inner && inner.length >= 3 ? buildPolyCache(inner) : null;
    moats.push({
      outer,
      outerClosed: [...outer, outer[0]],
      outerCache,
      inner,
      innerClosed: inner ? [...inner, inner[0]] : null,
      innerCache,
      box: bboxOfPts(outer),
      innerCx,
      innerCy,
      innerSafeRadSq,
    });
  }
  const waterCaches = layout.waterFeatures.map((wf) => buildPolyCache(wf.polygon));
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
  const lmGrid = new FlatSpatialGrid<number>(gw, gh, 64);
  let lmMinX = Infinity;
  let lmMinY = Infinity;
  let lmMaxX = -Infinity;
  let lmMaxY = -Infinity;
  for (let i = 0; i < landmarks.length; i += 1) {
    const lb = landmarks[i].box;
    if (lb.minX < lmMinX) lmMinX = lb.minX;
    if (lb.maxX > lmMaxX) lmMaxX = lb.maxX;
    if (lb.minY < lmMinY) lmMinY = lb.minY;
    if (lb.maxY > lmMaxY) lmMaxY = lb.maxY;
    lmGrid.insert(lb.minX - 4, lb.minY - 4, lb.maxX + 4, lb.maxY + 4, i);
  }
  const outCtx: BuildingCtx = {
    waterCaches,
    wtrMinX,
    wtrMinY,
    wtrMaxX,
    wtrMaxY,
    walls,
    wallGrid,
    landmarks,
    lmGrid,
    visitL: new Int32Array(Math.max(1, landmarks.length)),
    lmMinX,
    lmMinY,
    lmMaxX,
    lmMaxY,
    roads,
    roadGrid,
    urbanRoads,
    urbanRoadGrid,
    moats,
    visitW: new Int32Array(Math.max(1, walls.length)),
    visitR: new Int32Array(Math.max(1, roads.length)),
    visitU: new Int32Array(Math.max(1, urbanRoads.length)),
    stamp: { v: 0 },
  };
  buildingCtxCache.set(layout, { ctx: outCtx, sig, hasUrbanRoads: needUrbanRoads, gw, gh });
  return outCtx;
}

export const EMPTY_WALLS: BuildingCtx['walls'] = [];

export interface BlockClearScope {
  skipWater: boolean;
  walls: BuildingCtx['walls'];
  skipMoat: boolean;
  landmarks: BuildingCtx['landmarks'];
  roads: BuildingCtx['roads'];
}

/** Exact polygon clearance vs water, wall patrol band, landmarks (+3.5u), moats and road corridors. */
export function buildingIsClear(
  poly: readonly Vec2[],
  ctx: BuildingCtx,
  scope: BlockClearScope,
  bbIn?: BBox4,
  cxIn?: number,
  cyIn?: number,
  radIn?: number,
): boolean {
  const bb = bbIn ?? bboxOfPts(poly);
  const cx = cxIn ?? (bb.minX + bb.maxX) * 0.5;
  const cy = cyIn ?? (bb.minY + bb.maxY) * 0.5;
  const rad = radIn ?? Math.hypot(bb.maxX - cx, bb.maxY - cy);
  if (!scope.skipWater && ctx.waterCaches.length > 0 && polyHitsWater(poly, ctx.waterCaches, 1.0)) return false;
  const scopeWalls = scope.walls;
  for (let i = 0; i < scopeWalls.length; i += 1) {
    const w = scopeWalls[i];
    const buf = w.buf;
    if (bb.maxX + buf < w.minX || bb.minX - buf > w.maxX || bb.maxY + buf < w.minY || bb.minY - buf > w.maxY) {
      continue;
    }
    const need = rad + buf;
    const wax = w.ax;
    const way = w.ay;
    const wdx = w.dx;
    const wdy = w.dy;
    const wl2 = w.l2;
    let wu = wl2 > 1e-12 ? ((cx - wax) * wdx + (cy - way) * wdy) / wl2 : 0;
    if (wu < 0) wu = 0;
    else if (wu > 1) wu = 1;
    const wqx = cx - (wax + wdx * wu);
    const wqy = cy - (way + wdy * wu);
    if (wqx * wqx + wqy * wqy >= need * need) continue;
    if (polySegCloserThan(poly, wax, way, w.bx, w.by, buf, bb.minX, bb.minY, bb.maxX, bb.maxY)) return false;
  }
  for (let i = 0; i < scope.landmarks.length; i += 1) {
    const lm = scope.landmarks[i];
    if (bboxGap4(bb, lm.box) >= 3.6) continue;
    if (polyPolyCloserThan(poly, lm.open, 3.5)) return false;
  }
  if (!scope.skipMoat) {
    for (const m of ctx.moats) {
      if (bboxGap4(bb, m.box) > 2) continue;
      for (const p of poly) {
        if (pointInOpenPolyXY(p[0], p[1], m.outer) && !(m.inner && pointInOpenPolyXY(p[0], p[1], m.inner))) return false;
      }
      if (polyPolylineCloserThan(poly, m.outerClosed, 1.5)) return false;
      if (m.innerClosed && polyPolylineCloserThan(poly, m.innerClosed, 1.5)) return false;
    }
  }
  const scopeRoads = scope.roads;
  for (let i = 0; i < scopeRoads.length; i += 1) {
    const r = scopeRoads[i];
    const lim = r.half + 0.02;
    if (bb.maxX + lim < r.minX || bb.minX - lim > r.maxX || bb.maxY + lim < r.minY || bb.minY - lim > r.maxY) {
      continue;
    }
    const need = rad + lim;
    const rax = r.ax;
    const ray = r.ay;
    const rdx = r.dx;
    const rdy = r.dy;
    const rl2 = r.l2;
    let ru = rl2 > 1e-12 ? ((cx - rax) * rdx + (cy - ray) * rdy) / rl2 : 0;
    if (ru < 0) ru = 0;
    else if (ru > 1) ru = 1;
    const rqx = cx - (rax + rdx * ru);
    const rqy = cy - (ray + rdy * ru);
    if (rqx * rqx + rqy * rqy >= need * need) continue;
    if (polySegCloserThan(poly, rax, ray, r.bx, r.by, lim, bb.minX, bb.minY, bb.maxX, bb.maxY)) return false;
  }
  return true;
}

/**
 * Packs zone-differentiated true-scale urban building fabric across all 6 urban archetypes:
 * - `slum_tenement`: ultra-dense skewed tiny shacks (7–11m) filling 82%–92% of block via concentric rings
 * - `noble_wealthy`: spacious low-density (28%–45%) U/L courtyard estate manors (26–50m) amidst gardens
 * - `commercial_bustling`: wide-frontage (16–27m) abutting row-shops & corner L-arcades (72%–84% fill)
 * - `royal_civic`: stately multi-tier civic halls & ceremonial L/U wings (66%–76% fill)
 * - `workshop_harbor`: long parallel warehouse halls (22–42m) flanking open loading yards (52%–66% fill)
 * - `residential_middle`: dense cohesive multi-depth abutting townhouses (70%–82% inner/mid, tapering near outer wall)
 */
export const EMPTY_LANDMARKS: BuildingCtx['landmarks'] = [];
