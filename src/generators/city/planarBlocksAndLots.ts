/**
 * World Map Studio — Organic City Engine: Step 4b — Planar Urban Block & Alley Subdivision
 * (`src/generators/city/planarBlocksAndLots.ts`)
 *
 * Pure TypeScript — ZERO React, ZERO DOM, ZERO browser globals.
 */

import type {
  CityLandmarkRingHint,
  CityUrbanZoneArchetype,
  StreetBlockKind,
  StreetBlockZone,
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
import type { Prng } from '../../engine/prng';
import {
  closeRing,
  mToUClamped,
  r2,
  type ResolvedCityConfig,
  roundPt,
  stripClosingDuplicate,
} from './shared';
import {
  bboxOutsidePolyBands,
  buildPolyCache,
  FlatSpatialGrid,
  insetConvexPolyFast,
  minDistToOpenRing,
  minDistToPolylineXY,
  pointInOpenPolyXY,
  pointInPolyCache,
  pointToSegDistSq,
  type PolyCache,
  polyCacheSegCloserThan,
  polyCacheWithinDist,
  polylineWithinDist,
  segSegDistSqXY,
  signedArea,
} from './geometry';
import {
  applyWardSplitLine,
  decimatePolyline,
  estimateRibbonHalfWidths,
  extendPolyline,
  insetPolygonByHalfPlanes,
  pointInAnyWater,
  pointInAnyWaterMargin,
  polylineLength,
  segIntersectParams,
} from './polylineOps';
import { buildGrowthField, growthAt } from './cityGrowth';
import type { WaterBuildResult } from './hydrology';
import type { CityZonePlan, MicroTerrainField } from './zoningAndDistricts';
import {
  createBspCityEval,
  createSnapChordState,
  type ObstacleSeg,
  pushObstaclePolyline,
  registerEmittedChordPolyline,
  runObstacleBsp,
  snapBspChordEndpoint,
} from './obstacleBsp';

/* -------------------------------------------------------------------------- */
/* 7. Step 4 — Dry-Ground Polygon + L1 Ward Cuts + Recursive Half-Plane BSP    */
/*             (100% ZERO Voronoi / ZERO floating grid tiles)                 */
/* -------------------------------------------------------------------------- */
function classifyBlockKind(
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

interface SubdividedBlocksResult {
  blocks: StreetBlockZone[];
  blockStreets: StreetSegment[];
  suburbZones: StreetBlockZone[];
  ringRolesByBlockId: Map<string, CityLandmarkRingHint>;
}

/** Point-clearance index over thick segments (walls / roads). */
class SegClearanceIndex {
  private readonly grid: FlatSpatialGrid<number>;
  private readonly segs: Array<{ ax: number; ay: number; bx: number; by: number; half: number }> = [];
  private visit: Int32Array = new Int32Array(1);
  private stamp = 0;

  constructor(width: number, height: number, private readonly reach: number) {
    this.grid = new FlatSpatialGrid<number>(width + 64, height + 64, 32);
  }

  add(line: readonly Vec2[], half: number): void {
    for (let i = 1; i < line.length; i += 1) {
      const a = line[i - 1];
      const b = line[i];
      this.segs.push({ ax: a[0], ay: a[1], bx: b[0], by: b[1], half });
      const r = half + this.reach;
      this.grid.insert(
        Math.min(a[0], b[0]) - r,
        Math.min(a[1], b[1]) - r,
        Math.max(a[0], b[0]) + r,
        Math.max(a[1], b[1]) + r,
        this.segs.length - 1,
      );
    }
    if (this.visit.length < this.segs.length) this.visit = new Int32Array(this.segs.length * 2);
  }

  /** True when the point is closer than `half + extra` to any indexed segment. */
  hits(px: number, py: number, extra: number): boolean {
    const g = this.grid;
    const fx = px * g.invCell;
    const fy = py * g.invCell;
    const gc = fx <= 0 ? 0 : fx >= g.cols - 1 ? g.cols - 1 : fx | 0;
    const gr = fy <= 0 ? 0 : fy >= g.rows - 1 ? g.rows - 1 : fy | 0;
    const bucket = g.cells[gr * g.cols + gc];
    if (!bucket) return false;
    this.stamp += 1;
    const st = this.stamp;
    const visit = this.visit;
    const segs = this.segs;
    for (let i = 0; i < bucket.length; i += 1) {
      const idx = bucket[i];
      if (visit[idx] === st) continue;
      visit[idx] = st;
      const s = segs[idx];
      const need = s.half + extra;
      if (pointToSegDistSq(px, py, s.ax, s.ay, s.bx, s.by) < need * need) return true;
    }
    return false;
  }

  /** Fast conservative check whether any indexed segment lies within `half + extra` of a segment's bbox. */
  hitsSegBox(ax: number, ay: number, bx: number, by: number, extra: number): boolean {
    const g = this.grid;
    const minX = ax < bx ? ax : bx;
    const maxX = ax > bx ? ax : bx;
    const minY = ay < by ? ay : by;
    const maxY = ay > by ? ay : by;
    const maxC = g.cols - 1;
    const maxR = g.rows - 1;
    const fx0 = minX * g.invCell;
    const fx1 = maxX * g.invCell;
    const fy0 = minY * g.invCell;
    const fy1 = maxY * g.invCell;
    const c0 = fx0 <= 0 ? 0 : fx0 >= maxC ? maxC : fx0 | 0;
    const c1 = fx1 <= 0 ? 0 : fx1 >= maxC ? maxC : fx1 | 0;
    const r0 = fy0 <= 0 ? 0 : fy0 >= maxR ? maxR : fy0 | 0;
    const r1 = fy1 <= 0 ? 0 : fy1 >= maxR ? maxR : fy1 | 0;
    const multiCell = c0 !== c1 || r0 !== r1;
    let st = 0;
    if (multiCell) {
      this.stamp += 1;
      st = this.stamp;
    }
    const visit = this.visit;
    const segs = this.segs;
    const cols = g.cols;
    const cells = g.cells;
    for (let gr = r0; gr <= r1; gr += 1) {
      const rowOff = gr * cols;
      for (let gc = c0; gc <= c1; gc += 1) {
        const bucket = cells[rowOff + gc];
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i += 1) {
          const idx = bucket[i];
          if (multiCell) {
            if (visit[idx] === st) continue;
            visit[idx] = st;
          }
          const s = segs[idx];
          const need = s.half + extra;
          if (segSegDistSqXY(ax, ay, bx, by, s.ax, s.ay, s.bx, s.by) < need * need) return true;
        }
      }
    }
    return false;
  }
}

export function applyRadialWardLines(wards: Vec2[][], radials: Vec2[][], hub: Vec2, farExt: number, hubExt: number): Vec2[][] {
  const lines = radials.filter((r) => r.length >= 2);
  if (lines.length === 0) return wards;
  let out = wards;
  if (lines.length >= 2) {
    const ang = lines.map((l) => Math.atan2(l[l.length - 1][1] - hub[1], l[l.length - 1][0] - hub[0]));
    let bi = 0;
    let bj = 1;
    let best = -1;
    for (let i = 0; i < lines.length; i += 1) {
      for (let j = i + 1; j < lines.length; j += 1) {
        let d = Math.abs(ang[i] - ang[j]);
        if (d > Math.PI) d = Math.PI * 2 - d;
        if (d > best) {
          best = d;
          bi = i;
          bj = j;
        }
      }
    }
    const pair = extendPolyline([...lines[bi].slice().reverse(), ...lines[bj]], farExt, farExt);
    out = applyWardSplitLine(out, pair, false);
  }
  for (const l of lines) out = applyWardSplitLine(out, extendPolyline(l, hubExt, farExt), false);
  return out;
}

function splitChordSegmentRuns(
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
  opts: { farmland: boolean; stationSites?: Vec2[][]; zonePlan?: CityZonePlan | null; microTerrain?: MicroTerrainField | null },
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
  const patrol = mToUClamped(14, mpu, 4.5, 9.0);
  const wallBand = Math.max(patrol, 5.2);
  // Tightened inner-wall clearance band eliminates oversized 50m dead-bands around inner/palace curtain walls
  // while keeping strict zero wall<->building and wall<->road overlap!
  const innerWallBand = mToUClamped(10.5, mpu, 2.2, 4.0);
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
    const band = ri === 0 ? wallBand : innerWallBand;
    const lines = wall.segments && wall.segments.length > 0 ? wall.segments : [closeRing(stripClosingDuplicate(wall.outerRing))];
    for (const line of lines) {
      pushObstaclePolyline(
        obstacles,
        decimatePolyline(line, 16),
        wh + band + 0.5,
        0,
        ri === 0 && !config.blueprint?.spatialPlan?.extramural ? { p: outerCenter, sign: 1 } : undefined,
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
  // Protect the station reservation before subdividing adjacent lots into houses and lanes.
  for (const [a,b,c,d] of opts.stationSites ?? []) {
    const mid = (p:Vec2, q:Vec2):Vec2 => [(p[0]+q[0])/2,(p[1]+q[1])/2];
    pushObstaclePolyline(obstacles, [mid(a,d),mid(b,c)], Math.hypot(a[0]-d[0],a[1]-d[1])/2 + 0.5);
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
  for (let ri = config.blueprint?.spatialPlan?.extramural ? 0 : 1; ri < walls.length; ri += 1) {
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
    isMega &&
    !isImperial &&
    walls.length >= 3 &&
    !water.harborPoly &&
    config.waterFeatureMode !== 'canal_network';
  const isCanalMega =
    isMega && !isImperial && (config.waterFeatureMode === 'canal_network' || config.morphology === 'canal_venice');
  const isHarborMega = isMega && !isImperial && !isCanalMega && Boolean(water.harborPoly);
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
    0,
    isCanalMega,
    isHarborMega,
  );
  if (!isImperial && (!config.blueprint || !!config.blueprint.spatialPlan)) {
    cityEval.growth = buildGrowthField(coreCenter,maxRadius,walls,l1Streets);
  }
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
    const wallClear = halfW + 3.4;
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
  if (!config.blueprint?.spatialPlan?.extramural && outerDrawnSegs && water.waterCaches.length > 0) {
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
    // Small dedicated parks ONLY in noble_wealthy or outer residential fringe (STRICTLY 0 parks in slums or fortresses!)
    if (
      !config.isFortress &&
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
      const pPark = zoneArchetype === 'noble_wealthy' ? 0.032 : nearWall ? 0.025 : 0.008;
      if (rng.chance(pPark)) kind = 'park';
    }
    const microElevM = opts.microTerrain ? r2(opts.microTerrain.sampleMeters(c[0], c[1])) : undefined;
    // Convert tiny residual urban slivers (< 600 m²) into paved pocket squares / micro-parks instead of naked beige voids
    const areaM2 = area * mpu * mpu;
    let isPocketPlaza = false;
    if (areaM2 < 600 && kind !== 'farm' && kind !== 'park' && kind !== 'plaza') {
      kind =
        !config.isFortress &&
        (zoneArchetype === 'noble_wealthy' || (zoneArchetype === 'residential_middle' && rng.chance(0.45)))
          ? 'park'
          : 'plaza';
      if (kind === 'plaza') isPocketPlaza = true;
    }
    const id = isPocketPlaza ? `plaza-pocket-${blocks.length}` : `blk-${blocks.length}`;
    const blk: StreetBlockZone = {
      id,
      kind,
      zoneArchetype,
      ...(microElevM !== undefined ? { microElevationMeters: microElevM } : {}),
      polygon: closeRing(poly),
      buildings: [],
      courtyard: undefined,
      hasCourtyardGarden: undefined,
    };
    const dn = clamp(dist(c, coreCenter) / Math.max(1, maxRadius), 0, 1);
    if (cityEval.growth) {
      blk.development = zoneArchetype === 'workshop_harbor' ? 'industrial'
        : zoneArchetype === 'noble_wealthy' ? 'garden' : growthAt(cityEval.growth,...c).old ? 'historic' : 'extension';
    }
    if (kind !== 'park' && kind !== 'plaza' && kind !== 'farm') {
      if (zoneArchetype === 'noble_wealthy') {
        const dIn = clamp(10 / mpu, 1.8, 4.2);
        const inner = insetConvexPolyFast(poly, dIn, 1) ?? insetPolygonByHalfPlanes(poly, dIn);
        if (inner.length >= 3 && Math.abs(signedArea(inner)) >= Math.max(22, area * 0.28)) {
          blk.courtyard = closeRing(ensurePositiveWinding(inner.map(roundPt)));
        }
        blk.hasCourtyardGarden = !config.isFortress && rng.chance(0.72);
      } else if (isImperial && zoneArchetype !== 'slum_tenement' && zoneArchetype !== 'workshop_harbor') {
        if (rng.chance(area >= 240 ? 0.90 : 0.80)) {
          const dIn = clamp(15 / mpu, 2.2, 5.2);
          const inner = insetConvexPolyFast(poly, dIn, 1) ?? insetPolygonByHalfPlanes(poly, dIn);
          if (inner.length >= 3 && Math.abs(signedArea(inner)) >= Math.max(12, area * 0.14)) {
            blk.courtyard = closeRing(ensurePositiveWinding(inner.map(roundPt)));
            if (!config.isFortress && dn > 0.72 && rng.chance(0.24)) {
              blk.hasCourtyardGarden = true;
            }
          }
        }
      } else if (zoneArchetype !== 'slum_tenement') {
        // Real enclosed urban courtyards (20%–40% interior breathing room) framed by street-fronting perimeter rows!
        const dIn = clamp(
          (zoneArchetype === 'commercial_bustling' || zoneArchetype === 'workshop_harbor' ? 25.0 : 21.5) / mpu,
          3.0,
          9.5,
        );
        const inner = insetConvexPolyFast(poly, dIn, 1) ?? insetPolygonByHalfPlanes(poly, dIn);
        const innerA = inner.length >= 3 ? Math.abs(signedArea(inner)) : 0;
        if (inner.length >= 3 && innerA >= Math.max(18, area * 0.14) && innerA <= area * 0.50) {
          blk.courtyard = closeRing(ensurePositiveWinding(inner.map(roundPt)));
          if (!config.isFortress && zoneArchetype === 'residential_middle' && dn > 0.66 && rng.chance(0.32)) {
            blk.hasCourtyardGarden = true;
          }
        }
      }
      if (zoneArchetype === 'commercial_bustling' && area >= 220 && area <= 2200) {
        commercialSquareCandidates.push({ blk, c, area });
      }
    }
    blocks.push(blk);
    ringRolesByBlockId.set(id, cls.ringRole);
  }

  // Designate 2-4 well-spaced open stone-paved market squares inside commercial_bustling!
  if (commercialSquareCandidates.length >= 3) {
    commercialSquareCandidates.sort((a, b) => b.area - a.area);
    const targetSquares = Math.min(isMega ? 4 : 3, Math.max(2, Math.floor(commercialSquareCandidates.length / 8)));
    const pickedCenters: Vec2[] = [];
    for (const cand of commercialSquareCandidates) {
      if (pickedCenters.length >= targetSquares) break;
      if (pickedCenters.some((p) => dist(p, cand.c) < 75)) continue;
      const oldId = cand.blk.id;
      const newId = `plaza-market-${pickedCenters.length}`;
      const prevRole = ringRolesByBlockId.get(oldId);
      cand.blk.id = newId;
      if (prevRole) {
        ringRolesByBlockId.delete(oldId);
        ringRolesByBlockId.set(newId, prevRole);
      }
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
    // Subdivide exterior agriculture along riverbanks & outgoing roads into staggered 50–150m strip/terrace parcels
    const farmTargetU = clamp(340 / mpu, 68, 96);
    const farmEval = createBspCityEval(null, false, false, false, false, false, mpu, coreX, coreY, invMaxRadius, farmTargetU);
    const fb = runObstacleBsp(
      fwards,
      farmObs,
      width,
      height,
      {
        orthogonal: false,
        cityEval: farmEval,
        minLeafArea: 520,
        minLeafWidth: 13.5,
        gridOrigin: coreCenter,
        pitch: 0,
        maxNodes: 20000,
      },
      rng,
    );
    const farms: StreetBlockZone[] = [];
    for (const leaf of fb.leaves) {
      const poly = ensurePositiveWinding(leaf.map(roundPt));
      if (poly.length < 3 || Math.abs(signedArea(poly)) < 520) continue;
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
