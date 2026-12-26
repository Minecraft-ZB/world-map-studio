/**
 * World Map Studio — Terrain-Weighted A* Pathfinding, Zero-Crossing Road Planner
 * & Era-Aware Rural Settlement Populator (`src/engine/pathfinding.ts`)
 *
 * Pure TypeScript, zero React / DOM / browser dependencies.
 * Operates directly on MeshData + per-cell topography arrays.
 */

import type { EraPresetId } from '../schema/atlas';
import type { MeshData, RenderScene } from '../schema/engine-contract';
import type {
  BBox,
  BiomeId,
  MapDocumentV1,
  RoadDensityTier,
  RouteCreateInput,
  RouteKind,
  SettlementCreateInput,
  SettlementEntity,
  SettlementKind,
  Vec2,
} from '../schema/types';
import {
  chaikinSmoothOpen,
  clamp,
  computeBBox,
  dist,
  distSq,
  distanceToPolyline,
  pointInPolygon,
  pointInPolygonWithHoles,
  pointToSegmentDistance,
} from './geometry';
import { MinHeap } from './heap';
import { generateRouteName, generateSettlementName } from './names';
import { createPrng } from './prng';

export interface PathfindingTerrain {
  mesh: MeshData;
  elevation: Float64Array;
  isLand: Uint8Array;
  isLake: Uint8Array;
  isShallow: Uint8Array;
  biomes: readonly BiomeId[];
  seaLevel: number;
}

export interface FindTerrainPathOptions {
  allowFallback?: boolean;
  /** Optional set of interior Voronoi cell IDs to penalize heavily (e.g. crossing avoidance). */
  avoidCells?: ReadonlySet<number>;
  /** Extra distance multiplier added when stepping onto an avoided cell (default 35). */
  avoidPenalty?: number;
}

function edgeCost(
  terrain: PathfindingTerrain,
  fromCell: number,
  toCell: number,
  kind: RouteKind,
  allowFallbackCrossing: boolean,
  avoidCells?: ReadonlySet<number>,
  avoidPenalty = 35,
): number {
  const { mesh, elevation, isLand, isLake, isShallow, biomes, seaLevel } = terrain;
  const ax = mesh.points[fromCell * 2];
  const ay = mesh.points[fromCell * 2 + 1];
  const bx = mesh.points[toCell * 2];
  const by = mesh.points[toCell * 2 + 1];
  const d = Math.hypot(bx - ax, by - ay);

  const toLand = isLand[toCell] === 1;
  const toLake = isLake[toCell] === 1;
  const toShallow = isShallow[toCell] === 1;
  const slope = Math.abs(elevation[toCell] - elevation[fromCell]);
  const biome = biomes[toCell];
  const extraAvoid = avoidCells && avoidCells.has(toCell) ? avoidPenalty : 0;

  if (kind === 'air_lane') {
    return d;
  }

  if (kind === 'sea_lane') {
    if (toLand) {
      return allowFallbackCrossing ? d * (18 + extraAvoid) : Infinity;
    }
    if (toLake) {
      return allowFallbackCrossing ? d * (6 + extraAvoid) : Infinity;
    }
    // Prefer coastal shallow waters slightly for realistic trade corridors, then open sea
    return d * ((toShallow ? 0.95 : 1.15) + extraAvoid);
  }

  const aboveSea =
    seaLevel < 0.99 ? Math.max(0, (elevation[toCell] - seaLevel) / (1 - seaLevel)) : 0;

  if (kind === 'railway') {
    if (!toLand) {
      // Railways strongly avoid water crossings except short bridges/ferries when forced
      if (toShallow || toLake) {
        return allowFallbackCrossing ? d * (16 + extraAvoid) : Infinity;
      }
      return allowFallbackCrossing ? d * (32 + extraAvoid) : Infinity;
    }
    // Railways strongly avoid steep grades and mountain/snow ridges, favoring flat valleys & farmland
    let mult = 1.0 + slope * 34 + slope * slope * 220;
    if (biome === 'snow' || aboveSea > 0.72) mult += 10.5;
    else if (biome === 'mountain' || aboveSea > 0.54) mult += 7.8;
    else if (biome === 'wetland') mult += 2.8;
    else if (biome === 'desert' || biome === 'tundra') mult += 1.5;
    else if (biome === 'farmland' || biome === 'grassland') mult *= 0.92;
    return d * (mult + extraAvoid);
  }

  // Default: 'road'
  if (!toLand) {
    if (toShallow || toLake) {
      return allowFallbackCrossing ? d * (12 + extraAvoid) : Infinity;
    }
    return allowFallbackCrossing ? d * (26 + extraAvoid) : Infinity;
  }

  // Roads curve naturally around mountain peaks & steep slopes, preferring valleys/plains/farmland
  let mult = 1.0 + slope * 22 + slope * slope * 150;
  if (biome === 'snow' || aboveSea > 0.74) mult += 7.5;
  else if (biome === 'mountain' || aboveSea > 0.56) mult += 5.0;
  else if (biome === 'wetland') mult += 2.1;
  else if (biome === 'desert' || biome === 'tropical_forest' || biome === 'tundra') mult += 1.5;
  else if (biome === 'taiga') mult += 0.8;
  else if (biome === 'farmland' || biome === 'grassland') mult *= 0.94;
  return d * (mult + extraAvoid);
}

function runAStar(
  terrain: PathfindingTerrain,
  startCell: number,
  goalCell: number,
  kind: RouteKind,
  allowFallbackCrossing: boolean,
  avoidCells?: ReadonlySet<number>,
  avoidPenalty = 35,
): number[] | null {
  const { mesh } = terrain;
  const n = mesh.cellCount;
  if (startCell < 0 || startCell >= n || goalCell < 0 || goalCell >= n) {
    return null;
  }
  if (startCell === goalCell) {
    return [startCell];
  }

  const gx = mesh.points[goalCell * 2];
  const gy = mesh.points[goalCell * 2 + 1];

  const gScore = new Float64Array(n).fill(Infinity);
  const cameFrom = new Int32Array(n).fill(-1);
  const closed = new Uint8Array(n);
  const heap = new MinHeap(512);

  gScore[startCell] = 0;
  const h0 = Math.hypot(mesh.points[startCell * 2] - gx, mesh.points[startCell * 2 + 1] - gy);
  heap.push(startCell, h0);

  // Admissible heuristic scale (strictly below minimum land/sea edge multiplier)
  const heuristicScale = kind === 'sea_lane' ? 0.88 : 0.9;

  while (heap.size > 0) {
    const curr = heap.pop();
    if (curr === goalCell) {
      const path: number[] = [];
      let p = goalCell;
      while (p !== -1) {
        path.push(p);
        p = cameFrom[p];
      }
      path.reverse();
      return path;
    }

    if (closed[curr] === 1) continue;
    closed[curr] = 1;

    const neighbors = mesh.cellNeighbors[curr];
    const baseG = gScore[curr];

    for (let i = 0; i < neighbors.length; i++) {
      const nb = neighbors[i];
      if (closed[nb] === 1) continue;

      // Always permit stepping directly into the destination cell (e.g. a coastal port for sea_lane)
      const isGoal = nb === goalCell;
      let step = isGoal
        ? Math.hypot(
            mesh.points[nb * 2] - mesh.points[curr * 2],
            mesh.points[nb * 2 + 1] - mesh.points[curr * 2 + 1],
          )
        : edgeCost(
            terrain,
            curr,
            nb,
            kind,
            allowFallbackCrossing,
            avoidCells,
            avoidPenalty,
          );

      if (!Number.isFinite(step)) continue;

      // Penalize sharp hairpin turns for railways (`ENG-26`)
      if (kind === 'railway' && !isGoal) {
        const prev = cameFrom[curr];
        if (prev >= 0) {
          const ax = mesh.points[curr * 2] - mesh.points[prev * 2];
          const ay = mesh.points[curr * 2 + 1] - mesh.points[prev * 2 + 1];
          const bx = mesh.points[nb * 2] - mesh.points[curr * 2];
          const by = mesh.points[nb * 2 + 1] - mesh.points[curr * 2 + 1];
          const la = Math.hypot(ax, ay);
          const lb = Math.hypot(bx, by);
          if (la > 1e-4 && lb > 1e-4) {
            const cosTheta = (ax * bx + ay * by) / (la * lb);
            if (cosTheta < 0.72) {
              step += lb * (0.72 - cosTheta) * 1.45;
            }
          }
        }
      }

      const tentativeG = baseG + step;
      if (tentativeG < gScore[nb]) {
        cameFrom[nb] = curr;
        gScore[nb] = tentativeG;
        const h =
          Math.hypot(mesh.points[nb * 2] - gx, mesh.points[nb * 2 + 1] - gy) *
          heuristicScale;
        heap.push(nb, tentativeG + h);
      }
    }
  }

  return null;
}

/**
 * Simplifies a polyline by dropping points closer than `minDist` from the previous kept vertex,
 * always preserving start and end vertices.
 */
function decimateWaypoints(points: readonly Vec2[], minDist: number): Vec2[] {
  if (points.length <= 2) {
    return points.map((p) => [p[0], p[1]]);
  }
  const out: Vec2[] = [[points[0][0], points[0][1]]];
  for (let i = 1; i < points.length - 1; i++) {
    if (dist(out[out.length - 1], points[i]) >= minDist) {
      out.push([points[i][0], points[i][1]]);
    }
  }
  const last = points[points.length - 1];
  out.push([last[0], last[1]]);
  return out;
}

/**
 * Builds a graceful great-circle / gentle arched flight polyline connecting `fromPos` to `toPos`.
 * Ignores terrain and ocean barriers and produces smooth intermediate waypoints suitable
 * for rendering both elevated flight arcs and ground shadow projections.
 */
export function buildAirLaneArc(
  fromPos: Vec2,
  toPos: Vec2,
  bounds?: { width: number; height: number },
): Vec2[] {
  const dx = toPos[0] - fromPos[0];
  const dy = toPos[1] - fromPos[1];
  const distance = Math.hypot(dx, dy);
  if (distance < 1e-3) {
    return [
      [fromPos[0], fromPos[1]],
      [toPos[0], toPos[1]],
    ];
  }

  // Perpendicular unit vector pointing gently northward/upward by default
  let nx = -dy / distance;
  let ny = dx / distance;
  if (ny > 0.05 || (Math.abs(ny) <= 0.05 && nx < 0)) {
    nx = -nx;
    ny = -ny;
  }

  const maxSpan = bounds ? Math.min(bounds.width, bounds.height) : distance;
  const arcLift = Math.min(distance * 0.16, Math.max(24, maxSpan * 0.18));

  // Flip arc downward if midpoint would hug the top edge of the canvas
  if (bounds) {
    const midY = (fromPos[1] + toPos[1]) * 0.5 + ny * arcLift;
    if (midY < bounds.height * 0.08) {
      nx = -nx;
      ny = -ny;
    }
  }

  const steps = clamp(Math.round(distance / 32), 6, 24);
  const points: Vec2[] = new Array(steps + 1);
  points[0] = [fromPos[0], fromPos[1]];
  points[steps] = [toPos[0], toPos[1]];

  for (let k = 1; k < steps; k++) {
    const t = k / steps;
    const lift = Math.sin(Math.PI * t) * arcLift;
    let px = fromPos[0] + dx * t + nx * lift;
    let py = fromPos[1] + dy * t + ny * lift;
    if (bounds) {
      px = clamp(px, 0, bounds.width);
      py = clamp(py, 0, bounds.height);
    }
    points[k] = [Math.round(px * 100) / 100, Math.round(py * 100) / 100];
  }

  return points;
}

/**
 * Finds a terrain-aware smoothed polyline connecting `fromPos` to `toPos`.
 * For `'air_lane'`, returns a smooth high-altitude great-circle arc directly over all terrain.
 * Always returns at least 2 valid finite waypoints starting at `fromPos` and ending at `toPos`.
 */
export function findTerrainPath(
  terrain: PathfindingTerrain,
  fromPos: Vec2,
  toPos: Vec2,
  kind: RouteKind,
  options?: FindTerrainPathOptions,
): Vec2[] | null {
  const { mesh } = terrain;
  const allowFallback = options?.allowFallback !== false;
  const avoidCells = options?.avoidCells;
  const avoidPenalty = options?.avoidPenalty ?? 35;

  if (kind === 'air_lane') {
    return buildAirLaneArc(fromPos, toPos, {
      width: mesh.width,
      height: mesh.height,
    });
  }

  const startCell = mesh.findCell(fromPos[0], fromPos[1]);
  const goalCell = mesh.findCell(toPos[0], toPos[1]);

  if (startCell < 0 || goalCell < 0) {
    return allowFallback
      ? [
          [fromPos[0], fromPos[1]],
          [toPos[0], toPos[1]],
        ]
      : null;
  }

  // First try strict medium-appropriate path (land-only for road/railway, water-only for sea_lane)
  let cellPath = runAStar(
    terrain,
    startCell,
    goalCell,
    kind,
    false,
    avoidCells,
    avoidPenalty,
  );
  if (!cellPath && allowFallback) {
    cellPath = runAStar(
      terrain,
      startCell,
      goalCell,
      kind,
      true,
      avoidCells,
      avoidPenalty,
    );
  }

  if (!cellPath || cellPath.length === 0) {
    return allowFallback
      ? [
          [fromPos[0], fromPos[1]],
          [toPos[0], toPos[1]],
        ]
      : null;
  }

  const rawPoints: Vec2[] = [[fromPos[0], fromPos[1]]];
  for (let i = 1; i < cellPath.length - 1; i++) {
    const cid = cellPath[i];
    rawPoints.push([mesh.points[cid * 2], mesh.points[cid * 2 + 1]]);
  }
  rawPoints.push([toPos[0], toPos[1]]);

  if (rawPoints.length <= 2) {
    return rawPoints;
  }

  const smoothed = chaikinSmoothOpen(rawPoints, 1, mesh.width, mesh.height);
  return decimateWaypoints(smoothed, 10);
}

/* -------------------------------------------------------------------------- */
/* Planar Crossing Guard, Full-Polyline Anti-Crossing & Corridor Dedup        */
/* -------------------------------------------------------------------------- */

function pointsNearlyEqual(p: Vec2, q: Vec2, eps: number): boolean {
  return Math.abs(p[0] - q[0]) <= eps && Math.abs(p[1] - q[1]) <= eps;
}

function orient2D(a: Vec2, b: Vec2, c: Vec2): number {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

/**
 * Deterministic planar crossing guard: returns `true` iff line segments `a1-a2` and `b1-b2`
 * strictly intersect in their interiors. Shared endpoints (within `eps`) and collinear/touching
 * cases return `false`.
 */
export function segmentsStrictlyIntersect(
  a1: Vec2,
  a2: Vec2,
  b1: Vec2,
  b2: Vec2,
  eps = 1e-6,
): boolean {
  if (
    pointsNearlyEqual(a1, b1, eps) ||
    pointsNearlyEqual(a1, b2, eps) ||
    pointsNearlyEqual(a2, b1, eps) ||
    pointsNearlyEqual(a2, b2, eps)
  ) {
    return false;
  }

  const minAx = a1[0] < a2[0] ? a1[0] : a2[0];
  const maxAx = a1[0] > a2[0] ? a1[0] : a2[0];
  const minBx = b1[0] < b2[0] ? b1[0] : b2[0];
  const maxBx = b1[0] > b2[0] ? b1[0] : b2[0];
  if (maxAx < minBx - eps || maxBx < minAx - eps) return false;

  const minAy = a1[1] < a2[1] ? a1[1] : a2[1];
  const maxAy = a1[1] > a2[1] ? a1[1] : a2[1];
  const minBy = b1[1] < b2[1] ? b1[1] : b2[1];
  const maxBy = b1[1] > b2[1] ? b1[1] : b2[1];
  if (maxAy < minBy - eps || maxBy < minAy - eps) return false;

  const d1 = orient2D(a1, a2, b1);
  const d2 = orient2D(a1, a2, b2);
  const d3 = orient2D(b1, b2, a1);
  const d4 = orient2D(b1, b2, a2);

  return (
    ((d1 > eps && d2 < -eps) || (d1 < -eps && d2 > eps)) &&
    ((d3 > eps && d4 < -eps) || (d3 < -eps && d4 > eps))
  );
}

function segmentIntersectionPoint(a1: Vec2, a2: Vec2, b1: Vec2, b2: Vec2): Vec2 | null {
  const rx = a2[0] - a1[0];
  const ry = a2[1] - a1[1];
  const sx = b2[0] - b1[0];
  const sy = b2[1] - b1[1];
  const denom = rx * sy - ry * sx;
  if (Math.abs(denom) < 1e-10) return null;
  const t = ((b1[0] - a1[0]) * sy - (b1[1] - a1[1]) * sx) / denom;
  if (!Number.isFinite(t)) return null;
  return [a1[0] + t * rx, a1[1] + t * ry];
}

function bboxesIntersectWithPad(a: BBox, b: BBox, pad = 0): boolean {
  return !(
    a[2] + pad < b[0] ||
    b[2] + pad < a[0] ||
    a[3] + pad < b[1] ||
    b[3] + pad < a[1]
  );
}

function projectPointOntoPolyline(
  point: Vec2,
  waypoints: readonly Vec2[],
): { dist: number; along: number } {
  if (waypoints.length === 0) return { dist: Infinity, along: 0 };
  if (waypoints.length === 1) return { dist: dist(point, waypoints[0]), along: 0 };

  let bestDist = Infinity;
  let bestAlong = 0;
  let accum = 0;

  for (let i = 0; i < waypoints.length - 1; i += 1) {
    const a = waypoints[i];
    const b = waypoints[i + 1];
    const vx = b[0] - a[0];
    const vy = b[1] - a[1];
    const lenSq = vx * vx + vy * vy;
    const segLen = Math.sqrt(lenSq);

    let t = 0;
    let d: number;
    if (lenSq < 1e-12) {
      d = dist(point, a);
    } else {
      t = clamp(((point[0] - a[0]) * vx + (point[1] - a[1]) * vy) / lenSq, 0, 1);
      const px = a[0] + t * vx;
      const py = a[1] + t * vy;
      d = Math.hypot(point[0] - px, point[1] - py);
    }

    if (d < bestDist) {
      bestDist = d;
      bestAlong = accum + t * segLen;
    }
    accum += segLen;
  }

  return { dist: bestDist, along: bestAlong };
}

function sampleInteriorPolylinePoints(
  waypoints: readonly Vec2[],
  sampleCount: number,
): { totalLength: number; samples: Vec2[] } {
  if (waypoints.length < 2) {
    return { totalLength: 0, samples: [] };
  }
  const cumLen: number[] = [0];
  let total = 0;
  for (let i = 0; i < waypoints.length - 1; i += 1) {
    total += dist(waypoints[i], waypoints[i + 1]);
    cumLen.push(total);
  }
  if (total < 1e-4) {
    return { totalLength: 0, samples: [] };
  }

  const samples: Vec2[] = [];
  let segIdx = 0;
  for (let s = 1; s <= sampleCount; s += 1) {
    const target = (total * s) / (sampleCount + 1);
    while (segIdx + 1 < cumLen.length - 1 && cumLen[segIdx + 1] < target) {
      segIdx += 1;
    }
    const segStart = cumLen[segIdx];
    const segEnd = cumLen[segIdx + 1];
    const span = segEnd - segStart;
    const t = span > 1e-6 ? clamp((target - segStart) / span, 0, 1) : 0;
    const a = waypoints[segIdx];
    const b = waypoints[segIdx + 1];
    samples.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
  }

  return { totalLength: total, samples };
}

const SHARED_ENDPOINT_EXEMPT_RADIUS = 24;
const ENDPOINT_MATCH_TOL = 28;
const PASS_THROUGH_TOL = 36;
const PARALLEL_CORRIDOR_TOL = 22;
const PARALLEL_CORRIDOR_RATIO = 0.6;

export interface StoredLandRouteRecord {
  fromId: string | null;
  toId: string | null;
  startPos: Vec2;
  endPos: Vec2;
  waypoints: Vec2[];
  bbox: BBox;
  kind: RouteKind;
}

/**
 * Full-polyline segment-by-segment anti-crossing guard & parallel corridor deduplicator.
 * Shared by both `planSmartRoadNetwork` (`pathfinding.ts`) and procedural generation (`generator.ts`).
 */
export class LandRoutePlanarGuard {
  private readonly landRoutes: StoredLandRouteRecord[] = [];
  private readonly allCorridorRoutes: StoredLandRouteRecord[] = [];
  private readonly chords: Array<[Vec2, Vec2]> = [];

  addChord(a: Vec2, b: Vec2): void {
    if (!pointsNearlyEqual(a, b, 1e-6)) {
      this.chords.push([a, b]);
    }
  }

  addRoute(record: Omit<StoredLandRouteRecord, 'bbox'> & { bbox?: BBox }): void {
    if (record.waypoints.length < 2) return;
    const full: StoredLandRouteRecord = {
      ...record,
      bbox: record.bbox ?? computeBBox(record.waypoints),
    };
    this.allCorridorRoutes.push(full);
    if (full.kind === 'road' || full.kind === 'railway') {
      this.landRoutes.push(full);
      this.addChord(full.startPos, full.endPos);
    }
  }

  chordCrossesAny(startPos: Vec2, endPos: Vec2): boolean {
    for (let i = 0; i < this.chords.length; i += 1) {
      const [sa, sb] = this.chords[i];
      if (segmentsStrictlyIntersect(startPos, endPos, sa, sb)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Checks every polyline segment of a candidate land route against all stored land route
   * polylines. Intersections occurring within `<= 24` logical units of a shared endpoint
   * settlement/village are cleanly exempted; any interior X-crossing in open terrain is returned.
   */
  findCrossedLandRoutes(
    waypoints: readonly Vec2[],
    fromId: string | null,
    toId: string | null,
    startPos: Vec2,
    endPos: Vec2,
    settlementPositions?: readonly Vec2[],
  ): StoredLandRouteRecord[] {
    if (waypoints.length < 2 || this.landRoutes.length === 0) {
      return [];
    }
    const candBBox = computeBBox(waypoints);
    const crossed: StoredLandRouteRecord[] = [];

    for (let rIdx = 0; rIdx < this.landRoutes.length; rIdx += 1) {
      const stored = this.landRoutes[rIdx];
      if (!bboxesIntersectWithPad(candBBox, stored.bbox, 1e-3)) continue;

      // Determine shared endpoint anchors between candidate and stored route
      const sharedAnchors: Vec2[] = [];
      const sharesStartWithStoredStart =
        (fromId !== null && fromId === stored.fromId) ||
        dist(startPos, stored.startPos) <= ENDPOINT_MATCH_TOL;
      const sharesStartWithStoredEnd =
        (fromId !== null && fromId === stored.toId) ||
        dist(startPos, stored.endPos) <= ENDPOINT_MATCH_TOL;
      const sharesEndWithStoredStart =
        (toId !== null && toId === stored.fromId) ||
        dist(endPos, stored.startPos) <= ENDPOINT_MATCH_TOL;
      const sharesEndWithStoredEnd =
        (toId !== null && toId === stored.toId) ||
        dist(endPos, stored.endPos) <= ENDPOINT_MATCH_TOL;

      if (sharesStartWithStoredStart) {
        sharedAnchors.push(startPos, stored.startPos);
      }
      if (sharesStartWithStoredEnd) {
        sharedAnchors.push(startPos, stored.endPos);
      }
      if (sharesEndWithStoredStart) {
        sharedAnchors.push(endPos, stored.startPos);
      }
      if (sharesEndWithStoredEnd) {
        sharedAnchors.push(endPos, stored.endPos);
      }

      let foundOpenCrossing = false;
      const swps = stored.waypoints;

      for (let i = 0; i < waypoints.length - 1 && !foundOpenCrossing; i += 1) {
        const a1 = waypoints[i];
        const a2 = waypoints[i + 1];
        for (let j = 0; j < swps.length - 1; j += 1) {
          const b1 = swps[j];
          const b2 = swps[j + 1];
          if (!segmentsStrictlyIntersect(a1, a2, b1, b2)) continue;

          const ix = segmentIntersectionPoint(a1, a2, b1, b2);
          if (!ix) {
            foundOpenCrossing = true;
            break;
          }

          let exempt = false;
          for (let k = 0; k < sharedAnchors.length; k += 1) {
            if (dist(ix, sharedAnchors[k]) <= SHARED_ENDPOINT_EXEMPT_RADIUS) {
              exempt = true;
              break;
            }
          }

          // Also exempt intersections right on a known shared settlement hub that both routes touch
          if (!exempt && settlementPositions) {
            for (let s = 0; s < settlementPositions.length; s += 1) {
              const sp = settlementPositions[s];
              if (
                dist(ix, sp) <= SHARED_ENDPOINT_EXEMPT_RADIUS &&
                (dist(sp, startPos) <= ENDPOINT_MATCH_TOL ||
                  dist(sp, endPos) <= ENDPOINT_MATCH_TOL) &&
                (dist(sp, stored.startPos) <= ENDPOINT_MATCH_TOL ||
                  dist(sp, stored.endPos) <= ENDPOINT_MATCH_TOL)
              ) {
                exempt = true;
                break;
              }
            }
          }

          if (!exempt) {
            foundOpenCrossing = true;
            break;
          }
        }
      }

      if (foundOpenCrossing) {
        crossed.push(stored);
      }
    }

    return crossed;
  }

  /**
   * Parallel corridor deduplication: samples interior points along `waypoints`;
   * returns `true` iff `>= 60%` of valid interior samples fall within `<= 22` logical units
   * of existing/accepted routes of the same `kind`.
   */
  isParallelDuplicate(
    waypoints: readonly Vec2[],
    kind: RouteKind,
    startPos: Vec2,
    endPos: Vec2,
  ): boolean {
    if (waypoints.length < 2) return false;
    const sameKind: StoredLandRouteRecord[] = [];
    const candBBox = computeBBox(waypoints);
    for (let i = 0; i < this.allCorridorRoutes.length; i += 1) {
      const rec = this.allCorridorRoutes[i];
      if (rec.kind !== kind) continue;
      if (bboxesIntersectWithPad(candBBox, rec.bbox, PARALLEL_CORRIDOR_TOL)) {
        sameKind.push(rec);
      }
    }
    if (sameKind.length === 0) return false;

    const { totalLength, samples } = sampleInteriorPolylinePoints(waypoints, 12);
    if (totalLength < 52 || samples.length === 0) {
      return false;
    }

    // Only inspect interior points away from the shared endpoint junctions
    const validSamples: Vec2[] = [];
    for (let i = 0; i < samples.length; i += 1) {
      const pt = samples[i];
      if (
        dist(pt, startPos) > PARALLEL_CORRIDOR_TOL &&
        dist(pt, endPos) > PARALLEL_CORRIDOR_TOL
      ) {
        validSamples.push(pt);
      }
    }
    if (validSamples.length < 3) {
      return false;
    }

    let covered = 0;
    for (let i = 0; i < validSamples.length; i += 1) {
      const pt = validSamples[i];
      let near = false;
      for (let r = 0; r < sameKind.length; r += 1) {
        if (distanceToPolyline(pt, sameKind[r].waypoints) <= PARALLEL_CORRIDOR_TOL) {
          near = true;
          break;
        }
      }
      if (near) covered += 1;
    }

    return covered / validSamples.length >= PARALLEL_CORRIDOR_RATIO;
  }
}

function collectAvoidCellsForCrossedRoutes(
  crossedRoutes: readonly StoredLandRouteRecord[],
  mesh: MeshData,
  startPos: Vec2,
  endPos: Vec2,
  expandNeighbors: boolean,
  target: Set<number>,
): void {
  const safeEndClearance = 30;
  const startCell = mesh.findCell(startPos[0], startPos[1]);
  const goalCell = mesh.findCell(endPos[0], endPos[1]);

  for (let r = 0; r < crossedRoutes.length; r += 1) {
    const wps = crossedRoutes[r].waypoints;
    for (let i = 0; i < wps.length - 1; i += 1) {
      const a = wps[i];
      const b = wps[i + 1];
      const segLen = dist(a, b);
      const steps = Math.max(1, Math.ceil(segLen / 16));
      for (let s = 0; s <= steps; s += 1) {
        const t = s / steps;
        const px = a[0] + (b[0] - a[0]) * t;
        const py = a[1] + (b[1] - a[1]) * t;
        if (
          Math.hypot(px - startPos[0], py - startPos[1]) <= safeEndClearance ||
          Math.hypot(px - endPos[0], py - endPos[1]) <= safeEndClearance
        ) {
          continue;
        }
        const cid = mesh.findCell(px, py);
        if (cid >= 0 && cid !== startCell && cid !== goalCell) {
          target.add(cid);
          if (expandNeighbors) {
            const nbs = mesh.cellNeighbors[cid];
            for (let k = 0; k < nbs.length; k += 1) {
              const nb = nbs[k];
              if (nb === startCell || nb === goalCell) continue;
              const nx = mesh.points[nb * 2];
              const ny = mesh.points[nb * 2 + 1];
              if (
                Math.hypot(nx - startPos[0], ny - startPos[1]) > safeEndClearance &&
                Math.hypot(nx - endPos[0], ny - endPos[1]) > safeEndClearance &&
                pointToSegmentDistance([nx, ny], a, b) <= 26
              ) {
                target.add(nb);
              }
            }
          }
        }
      }
    }
  }
}

/**
 * Synthesizes a land route polyline (`'road'` or `'railway'`) that strictly avoids
 * open-terrain X-crossings against all routes already stored in `guard`.
 * Returns `null` if no crossing-free land polyline can be constructed.
 */
export function synthesizeNonCrossingLandPath(
  terrain: PathfindingTerrain,
  hasUsableLandTerrain: boolean,
  guard: LandRoutePlanarGuard,
  fromId: string | null,
  toId: string | null,
  fromPos: Vec2,
  toPos: Vec2,
  kind: 'road' | 'railway',
  width: number,
  height: number,
  pairHash: number,
  options?: { allowWaterFallback?: boolean; settlementPositions?: readonly Vec2[] },
): Vec2[] | null {
  const allowFallback = options?.allowWaterFallback === true;
  const settlementPositions = options?.settlementPositions;

  if (!hasUsableLandTerrain) {
    // Try primary gentle curve, opposite bend, and near-straight 3-point curve
    const candidates: Vec2[][] = [
      buildGentleBackdropWaypoints(fromPos, toPos, width, height, pairHash, false),
      buildGentleBackdropWaypoints(fromPos, toPos, width, height, pairHash ^ 1, false),
      [
        [fromPos[0], fromPos[1]],
        [(fromPos[0] + toPos[0]) * 0.5, (fromPos[1] + toPos[1]) * 0.5],
        [toPos[0], toPos[1]],
      ],
    ];
    for (let i = 0; i < candidates.length; i += 1) {
      const cand = candidates[i];
      if (
        guard.findCrossedLandRoutes(cand, fromId, toId, fromPos, toPos, settlementPositions)
          .length === 0
      ) {
        return cand;
      }
    }
    return null;
  }

  let primary = findTerrainPath(terrain, fromPos, toPos, kind, { allowFallback: false });
  if ((!primary || primary.length < 2) && allowFallback) {
    primary = findTerrainPath(terrain, fromPos, toPos, kind, { allowFallback: true });
  }
  if (!primary || primary.length < 2) {
    return null;
  }

  if (primary.length === 2) {
    const gentle = buildGentleBackdropWaypoints(
      fromPos,
      toPos,
      width,
      height,
      pairHash,
      false,
    );
    if (
      guard.findCrossedLandRoutes(gentle, fromId, toId, fromPos, toPos, settlementPositions)
        .length === 0
    ) {
      return gentle;
    }
  }

  let crossed = guard.findCrossedLandRoutes(
    primary,
    fromId,
    toId,
    fromPos,
    toPos,
    settlementPositions,
  );
  if (crossed.length === 0) {
    return primary;
  }

  // Retry A* with cumulative cell-avoidance penalties around the crossed route interiors
  const avoidCells = new Set<number>();
  const penalties = [45, 160, 480];
  for (let attempt = 0; attempt < penalties.length; attempt += 1) {
    collectAvoidCellsForCrossedRoutes(
      crossed,
      terrain.mesh,
      fromPos,
      toPos,
      attempt >= 1,
      avoidCells,
    );
    const rerouted = findTerrainPath(terrain, fromPos, toPos, kind, {
      allowFallback,
      avoidCells,
      avoidPenalty: penalties[attempt],
    });
    if (!rerouted || rerouted.length < 2) continue;
    const nextCrossed = guard.findCrossedLandRoutes(
      rerouted,
      fromId,
      toId,
      fromPos,
      toPos,
      settlementPositions,
    );
    if (nextCrossed.length === 0) {
      return rerouted;
    }
    crossed = nextCrossed;
  }

  // Last clean geometric fallback: if the direct chord does not cross any stored polyline
  // and stays over land (or fallback allowed), return a clean 3-point chord path
  const directChord: Vec2[] = [
    [fromPos[0], fromPos[1]],
    [(fromPos[0] + toPos[0]) * 0.5, (fromPos[1] + toPos[1]) * 0.5],
    [toPos[0], toPos[1]],
  ];
  if (
    guard.findCrossedLandRoutes(
      directChord,
      fromId,
      toId,
      fromPos,
      toPos,
      settlementPositions,
    ).length === 0
  ) {
    const midCell = terrain.mesh.findCell(directChord[1][0], directChord[1][1]);
    if (allowFallback || (midCell >= 0 && terrain.isLand[midCell] === 1)) {
      return directChord;
    }
  }

  return null;
}

/**
 * Computes the dynamic non-MST regional loop quota scaled by settlement count `N` and `density`.
 */
export function computeRoadLoopQuota(
  settlementCount: number,
  density: RoadDensityTier = 'standard',
): number {
  const n = Math.max(0, Math.round(settlementCount));
  if (n < 3) return 0;
  switch (density) {
    case 'sparse':
      return Math.max(4, Math.round(n * 0.15));
    case 'dense':
      return Math.max(16, Math.round(n * 1.15));
    case 'standard':
    default:
      return Math.max(10, Math.round(n * 0.55));
  }
}

/**
 * Computes scaled coastal port sea-lane quota and per-port degree cap.
 */
export function computePortSeaLanePlan(
  portCount: number,
  density: RoadDensityTier = 'standard',
): { quota: number; maxDegree: number } {
  const count = Math.max(0, Math.round(portCount));
  if (count < 2) return { quota: 0, maxDegree: 2 };
  switch (density) {
    case 'sparse':
      return {
        quota: Math.max(2, Math.round(count * 0.75)),
        maxDegree: 2,
      };
    case 'dense':
      return {
        quota: Math.max(4, Math.round(count * 1.25)),
        maxDegree: 3,
      };
    case 'standard':
    default:
      return {
        quota: Math.max(3, count),
        maxDegree: 2,
      };
  }
}

/* -------------------------------------------------------------------------- */
/* Smart Neighboring-Settlement Road Network Completion                       */
/* -------------------------------------------------------------------------- */

export interface PreferredRoadPair {
  fromName: string;
  toName: string;
  kind?: RouteKind;
}

export interface SmartRoadCompletionOptions {
  /** Road network density tier ('sparse' | 'standard' | 'dense', default 'standard'). */
  density?: RoadDensityTier;
  /** Explicit override for additional non-MST loop roads (honored verbatim when provided). */
  maxExtraLoops?: number;
  /** Whether to connect coastal ports and separated islands via sea lanes (default true). */
  includeSeaLanes?: boolean;
  /** Optional Worldbook-preferred intercity route pairs prioritized before generic MST loops. */
  preferredPairs?: PreferredRoadPair[];
  /** When true, ignores `doc.layers.routes` for fresh terrain road rebuilds. */
  ignoreExistingRoutes?: boolean;
  /** Optional era preset guiding trunk railways / modern air lanes. */
  eraPreset?: EraPresetId;
}

export interface SmartRoadCompletionResult {
  routesToCreate: RouteCreateInput[];
  skippedExistingPairs: number;
}

function makeSettlementPairKey(a: string, b: string): string {
  return a < b ? `${a}::${b}` : `${b}::${a}`;
}

function deterministicPairHash(a: string, b: string): number {
  const key = makeSettlementPairKey(a, b);
  let h = 2166136261 >>> 0;
  for (let i = 0; i < key.length; i += 1) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/**
 * Generates 3–5 smooth, gently-curved waypoints for backdrop / landless canvases
 * so users can immediately grab and adjust road bends without rigid straight lines.
 */
function buildGentleBackdropWaypoints(
  fromPos: Vec2,
  toPos: Vec2,
  width: number,
  height: number,
  seedHash: number,
  isSeaLane: boolean,
): Vec2[] {
  const dx = toPos[0] - fromPos[0];
  const dy = toPos[1] - fromPos[1];
  const length = Math.hypot(dx, dy);
  if (length < 1e-3) {
    return [
      [fromPos[0], fromPos[1]],
      [toPos[0], toPos[1]],
    ];
  }

  const bendSign = (seedHash & 1) === 0 ? 1 : -1;
  const nx = (-dy / length) * bendSign;
  const ny = (dx / length) * bendSign;
  const frac = isSeaLane
    ? 0.09 + ((seedHash >>> 2) % 6) * 0.01
    : 0.045 + ((seedHash >>> 2) % 5) * 0.01;
  const maxAmp = isSeaLane ? 54 : 36;
  const amp = Math.min(length * frac, maxAmp);

  // 3..5 total waypoints (including endpoints) based on distance
  const interiorCount = length < 150 ? 1 : length < 360 ? 2 : 3;
  const points: Vec2[] = [[fromPos[0], fromPos[1]]];
  const sCurve = !isSeaLane && interiorCount >= 2 && ((seedHash >>> 8) & 1) === 1;

  for (let i = 1; i <= interiorCount; i += 1) {
    const t = i / (interiorCount + 1);
    const wave = sCurve
      ? Math.sin(Math.PI * 2 * t) * 0.72 + Math.sin(Math.PI * t) * 0.35
      : Math.sin(Math.PI * t);
    const px = clamp(fromPos[0] + dx * t + nx * amp * wave, 6, Math.max(6, width - 6));
    const py = clamp(fromPos[1] + dy * t + ny * amp * wave, 6, Math.max(6, height - 6));
    points.push([Math.round(px * 100) / 100, Math.round(py * 100) / 100]);
  }

  points.push([toPos[0], toPos[1]]);
  return points;
}

function buildPathfindingTerrainFromScene(scene: RenderScene): {
  terrain: PathfindingTerrain;
  landCellCount: number;
  landComponentByCell: Int32Array;
} {
  const n = scene.cells.length;
  const elevation = new Float64Array(n);
  const isLand = new Uint8Array(n);
  const isLake = new Uint8Array(n);
  const isShallow = new Uint8Array(n);
  const biomes: BiomeId[] = new Array(n);
  let landCellCount = 0;

  for (let i = 0; i < n; i += 1) {
    const c = scene.cells[i];
    elevation[i] = c.elevation;
    if (c.isLand) {
      isLand[i] = 1;
      landCellCount += 1;
    }
    if (c.isLake) isLake[i] = 1;
    if (c.biome === 'shallow_sea') isShallow[i] = 1;
    biomes[i] = c.biome;
  }

  // Label connected land components in O(V + E) so cross-sea pairs are detected immediately
  const landComponentByCell = new Int32Array(n).fill(-1);
  let compId = 0;
  const queue = new Int32Array(n);
  for (let i = 0; i < n; i += 1) {
    if (isLand[i] === 0 || landComponentByCell[i] >= 0) continue;
    let head = 0;
    let tail = 0;
    landComponentByCell[i] = compId;
    queue[tail++] = i;
    while (head < tail) {
      const u = queue[head++];
      const nbs = scene.mesh.cellNeighbors[u];
      for (let j = 0; j < nbs.length; j += 1) {
        const nb = nbs[j];
        if (isLand[nb] === 1 && landComponentByCell[nb] < 0) {
          landComponentByCell[nb] = compId;
          queue[tail++] = nb;
        }
      }
    }
    compId += 1;
  }

  return {
    terrain: {
      mesh: scene.mesh,
      elevation,
      isLand,
      isLake,
      isShallow,
      biomes,
      seaLevel: scene.seaLevel,
    },
    landCellCount,
    landComponentByCell,
  };
}

class DisjointSet {
  private readonly parent: Int32Array;
  private readonly rank: Uint8Array;

  constructor(size: number) {
    this.parent = new Int32Array(size);
    this.rank = new Uint8Array(size);
    for (let i = 0; i < size; i += 1) {
      this.parent[i] = i;
    }
  }

  find(x: number): number {
    let r = x;
    while (this.parent[r] !== r) {
      r = this.parent[r];
    }
    let curr = x;
    while (curr !== r) {
      const next = this.parent[curr];
      this.parent[curr] = r;
      curr = next;
    }
    return r;
  }

  union(a: number, b: number): boolean {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return false;
    if (this.rank[ra] < this.rank[rb]) {
      this.parent[ra] = rb;
    } else if (this.rank[ra] > this.rank[rb]) {
      this.parent[rb] = ra;
    } else {
      this.parent[rb] = ra;
      this.rank[ra] += 1;
    }
    return true;
  }
}

function normalizePlaceNameKey(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/\s+/g, '');
}

function resolveSettlementIndexByName(
  name: string,
  nodes: readonly SettlementEntity[],
  exactMap: ReadonlyMap<string, number>,
  normalizedMap: ReadonlyMap<string, number>,
): number {
  const trimmed = name.trim();
  if (!trimmed) return -1;
  const exact = exactMap.get(trimmed);
  if (exact !== undefined) return exact;
  const norm = normalizePlaceNameKey(trimmed);
  const normMatch = normalizedMap.get(norm);
  if (normMatch !== undefined) return normMatch;

  // Unambiguous prefix/contains match for slight naming variations
  if (norm.length >= 2) {
    let found = -1;
    for (let i = 0; i < nodes.length; i += 1) {
      const cand = normalizePlaceNameKey(nodes[i].name);
      if (cand.length >= 2 && (cand.includes(norm) || norm.includes(cand))) {
        if (found >= 0) return -1; // Ambiguous
        found = i;
      }
    }
    return found;
  }
  return -1;
}

/**
 * Pure planner that computes a natural, zero-duplicate, zero-crossing neighboring road,
 * railway, sea-lane & air-lane network across settlements using:
 * 1. Dual deduplication: endpoint + pass-through intermediate settlement dedup (`<= 36u`)
 *    AND parallel corridor dedup (`>= 60%` of interior samples within `<= 22u`);
 * 2. Optional Worldbook `preferredPairs` prioritization;
 * 3. Realm/province-aware weighted Minimum Spanning Tree (Kruskal MST);
 * 4. Planar-clean Gabriel-graph regional loops (+ relaxed trade/cross-border links in `'dense'`),
 *    strictly guarded on BOTH chords AND actual curved A* polylines (0 open-terrain X-crossings!);
 * 5. Density-scaled cross-sea shipping lanes between coastal ports & era trunk railways/air lanes.
 *
 * Activates true terrain-weighted A* whenever procedural land OR sculpted backdrop terrain
 * (`scene.hasSculptedTerrain && landCellCount > 20`) is available.
 */
export function planSmartRoadNetwork(
  doc: MapDocumentV1,
  scene: RenderScene,
  options?: SmartRoadCompletionOptions,
): SmartRoadCompletionResult {
  const density: RoadDensityTier = options?.density ?? 'standard';
  const includeSeaLanes = options?.includeSeaLanes !== false;
  const ignoreExistingRoutes = options?.ignoreExistingRoutes === true;
  const eraPreset: EraPresetId | undefined = options?.eraPreset ?? doc.view.eraPreset;

  const allSettlements = doc.layers.settlements;
  const activeSettlements = allSettlements.filter((s) => s.status !== 'ruined');
  const nodes: SettlementEntity[] =
    activeSettlements.length >= 2 ? activeSettlements : allSettlements;

  if (nodes.length < 2) {
    return { routesToCreate: [], skippedExistingPairs: 0 };
  }

  const maxExtraLoops =
    options?.maxExtraLoops !== undefined
      ? Math.max(0, Math.round(options.maxExtraLoops))
      : computeRoadLoopQuota(nodes.length, density);

  const width = doc.coordinateSystem.width;
  const height = doc.coordinateSystem.height;
  const maxSpan = Math.max(width, height);

  const nodeById = new Map<string, SettlementEntity>();
  const nodeIndexById = new Map<string, number>();
  const nodePositions: Vec2[] = new Array(nodes.length);
  const exactNameMap = new Map<string, number>();
  const normalizedNameMap = new Map<string, number>();

  for (let i = 0; i < nodes.length; i += 1) {
    const n = nodes[i];
    nodeById.set(n.id, n);
    nodeIndexById.set(n.id, i);
    nodePositions[i] = n.position;
    exactNameMap.set(n.name.trim(), i);
    const norm = normalizePlaceNameKey(n.name);
    if (norm && !normalizedNameMap.has(norm)) {
      normalizedNameMap.set(norm, i);
    }
  }

  // 1. Collect existing directly-connected pairs, pass-through pairs (<= 36u),
  //    AND full-polyline segments into our LandRoutePlanarGuard
  const existingPairs = new Set<string>();
  const existingRoutes = ignoreExistingRoutes ? [] : doc.layers.routes;
  const guard = new LandRoutePlanarGuard();
  const existingDsu = new DisjointSet(nodes.length);

  const endpointSnapTolSq = ENDPOINT_MATCH_TOL * ENDPOINT_MATCH_TOL;
  const findNearestNodeId = (pt: Vec2): string | null => {
    let bestId: string | null = null;
    let bestD2 = endpointSnapTolSq;
    for (let i = 0; i < nodes.length; i += 1) {
      const d2 = distSq(pt, nodes[i].position);
      if (d2 <= bestD2) {
        bestD2 = d2;
        bestId = nodes[i].id;
      }
    }
    return bestId;
  };

  for (const route of existingRoutes) {
    let aId: string | null = null;
    let bId: string | null = null;
    if (route.fromId && route.toId && route.fromId !== route.toId) {
      aId = route.fromId;
      bId = route.toId;
      existingPairs.add(makeSettlementPairKey(aId, bId));
    } else if (route.waypoints.length >= 2) {
      aId = route.fromId ?? findNearestNodeId(route.waypoints[0]);
      bId = route.toId ?? findNearestNodeId(route.waypoints[route.waypoints.length - 1]);
      if (aId && bId && aId !== bId) {
        existingPairs.add(makeSettlementPairKey(aId, bId));
      }
    }

    if (aId && bId) {
      const idxA = nodeIndexById.get(aId);
      const idxB = nodeIndexById.get(bId);
      if (idxA !== undefined && idxB !== undefined) {
        existingDsu.union(idxA, idxB);
      }
    }

    // Pass-through intermediate settlement dedup: find all settlements within <= 36u
    // of the full route polyline, sort by projection along the route, and record every adjacent pair.
    if (route.waypoints.length >= 2) {
      const routeBBox = computeBBox(route.waypoints);
      const alongNodes: Array<{ id: string; idx: number; along: number }> = [];
      for (let i = 0; i < nodes.length; i += 1) {
        const pt = nodes[i].position;
        if (
          pt[0] < routeBBox[0] - PASS_THROUGH_TOL ||
          pt[0] > routeBBox[2] + PASS_THROUGH_TOL ||
          pt[1] < routeBBox[1] - PASS_THROUGH_TOL ||
          pt[1] > routeBBox[3] + PASS_THROUGH_TOL
        ) {
          continue;
        }
        const proj = projectPointOntoPolyline(pt, route.waypoints);
        if (proj.dist <= PASS_THROUGH_TOL) {
          alongNodes.push({ id: nodes[i].id, idx: i, along: proj.along });
        }
      }
      if (alongNodes.length >= 2) {
        alongNodes.sort((x, y) => x.along - y.along || x.idx - y.idx);
        for (let k = 0; k < alongNodes.length - 1; k += 1) {
          const uNode = alongNodes[k];
          const vNode = alongNodes[k + 1];
          if (uNode.id !== vNode.id) {
            existingPairs.add(makeSettlementPairKey(uNode.id, vNode.id));
            existingDsu.union(uNode.idx, vNode.idx);
          }
        }
      }

      const pA =
        (aId ? nodeById.get(aId)?.position : undefined) ?? route.waypoints[0];
      const pB =
        (bId ? nodeById.get(bId)?.position : undefined) ??
        route.waypoints[route.waypoints.length - 1];
      if (pA && pB && !pointsNearlyEqual(pA, pB, 1e-6)) {
        guard.addRoute({
          fromId: aId,
          toId: bId,
          startPos: pA,
          endPos: pB,
          waypoints: route.waypoints,
          kind: route.kind,
        });
      }
    }
  }

  // 2. Inspect terrain availability (activate true terrain A* on BOTH procedural land
  //    AND sculpted backdrop maps!)
  const { terrain, landCellCount, landComponentByCell } =
    buildPathfindingTerrainFromScene(scene);
  const hasUsableLandTerrain =
    (!doc.view.backdrop && scene.landmasses.length > 0 && landCellCount > 20) ||
    (scene.hasSculptedTerrain === true && landCellCount > 20);

  const provinces = scene.provinces ?? [];
  const nodeProvinceIds: Array<string | null> = nodes.map((node) => {
    for (let p = 0; p < provinces.length; p += 1) {
      const prov = provinces[p];
      if (prov.polygons.some((poly) => pointInPolygonWithHoles(node.position, poly))) {
        return prov.id;
      }
    }
    return null;
  });

  const nodeLandComp: number[] = nodes.map((node) => {
    if (!hasUsableLandTerrain) return -1;
    const cid = scene.mesh.findCell(node.position[0], node.position[1]);
    return cid >= 0 ? landComponentByCell[cid] : -1;
  });

  interface CandidateEdge {
    u: number;
    v: number;
    rawDist: number;
    weightedDist: number;
    sameLandmass: boolean;
  }

  const allPairs: CandidateEdge[] = [];
  for (let i = 0; i < nodes.length; i += 1) {
    for (let j = i + 1; j < nodes.length; j += 1) {
      const rawDist = dist(nodes[i].position, nodes[j].position);
      const sameProvince =
        nodeProvinceIds[i] !== null && nodeProvinceIds[i] === nodeProvinceIds[j];
      const sameRealm =
        Boolean(nodes[i].realmId) && nodes[i].realmId === nodes[j].realmId;
      const sameLandmass =
        !hasUsableLandTerrain ||
        (nodeLandComp[i] >= 0 && nodeLandComp[i] === nodeLandComp[j]);

      let weightMult = 1.0;
      if (sameProvince) weightMult *= 0.76;
      else if (sameRealm) weightMult *= 0.86;
      if (!sameLandmass) weightMult *= 1.48;

      allPairs.push({
        u: i,
        v: j,
        rawDist,
        weightedDist: rawDist * weightMult,
        sameLandmass,
      });
    }
  }

  allPairs.sort(
    (a, b) =>
      a.weightedDist - b.weightedDist ||
      a.rawDist - b.rawDist ||
      a.u - b.u ||
      a.v - b.v,
  );

  interface PlannedEdgeSpec {
    u: number;
    v: number;
    preferredKind?: RouteKind;
    forceSea: boolean;
    isMst: boolean;
    isPreferred?: boolean;
  }

  const dsu = new DisjointSet(nodes.length);
  const selectedPairKeys = new Set<string>();
  const selectedEdges: PlannedEdgeSpec[] = [];
  const plannedChordGuard = new LandRoutePlanarGuard();

  // Seed plannedChordGuard with existing chords for fast candidate screening
  for (const route of existingRoutes) {
    if ((route.kind === 'road' || route.kind === 'railway') && route.waypoints.length >= 2) {
      const pA =
        (route.fromId ? nodeById.get(route.fromId)?.position : undefined) ??
        route.waypoints[0];
      const pB =
        (route.toId ? nodeById.get(route.toId)?.position : undefined) ??
        route.waypoints[route.waypoints.length - 1];
      if (pA && pB) plannedChordGuard.addChord(pA, pB);
    }
  }

  // 2B. Prioritize mounted Worldbook `preferredPairs` first (still guarded against crossings!)
  if (options?.preferredPairs && options.preferredPairs.length > 0) {
    for (let i = 0; i < options.preferredPairs.length; i += 1) {
      const pref = options.preferredPairs[i];
      const u = resolveSettlementIndexByName(
        pref.fromName,
        nodes,
        exactNameMap,
        normalizedNameMap,
      );
      const v = resolveSettlementIndexByName(
        pref.toName,
        nodes,
        exactNameMap,
        normalizedNameMap,
      );
      if (u < 0 || v < 0 || u === v) continue;
      const pk = makeSettlementPairKey(nodes[u].id, nodes[v].id);
      if (selectedPairKeys.has(pk)) continue;

      const sameLandmass =
        !hasUsableLandTerrain ||
        (nodeLandComp[u] >= 0 && nodeLandComp[u] === nodeLandComp[v]);
      const requestedKind: RouteKind =
        pref.kind ?? (hasUsableLandTerrain && !sameLandmass ? 'sea_lane' : 'road');

      if (requestedKind === 'road' || requestedKind === 'railway') {
        if (plannedChordGuard.chordCrossesAny(nodes[u].position, nodes[v].position)) {
          continue;
        }
        plannedChordGuard.addChord(nodes[u].position, nodes[v].position);
      }

      selectedPairKeys.add(pk);
      dsu.union(u, v);
      selectedEdges.push({
        u,
        v,
        preferredKind: requestedKind,
        forceSea: requestedKind === 'sea_lane',
        isMst: true,
        isPreferred: true,
      });
    }
  }

  // 3. Kruskal's Minimum Spanning Tree across all settlements
  const mstLandEdgeIndices: number[] = [];
  for (let i = 0; i < allPairs.length; i += 1) {
    const edge = allPairs[i];
    if (dsu.union(edge.u, edge.v)) {
      const pk = makeSettlementPairKey(nodes[edge.u].id, nodes[edge.v].id);
      if (selectedPairKeys.has(pk)) continue;
      selectedPairKeys.add(pk);
      const forceSea = hasUsableLandTerrain && !edge.sameLandmass;
      const idx = selectedEdges.length;
      selectedEdges.push({
        u: edge.u,
        v: edge.v,
        forceSea,
        isMst: true,
      });
      if (!forceSea) {
        mstLandEdgeIndices.push(idx);
        plannedChordGuard.addChord(nodes[edge.u].position, nodes[edge.v].position);
      }
    }
  }

  // Era railway promotion on top overland major-city MST trunks (steam / modern)
  if (eraPreset === 'steam' || eraPreset === 'modern') {
    const railQuota = eraPreset === 'steam' ? 3 : 2;
    const railCands: Array<{ edgeIdx: number; score: number }> = [];
    for (let k = 0; k < mstLandEdgeIndices.length; k += 1) {
      const edgeIdx = mstLandEdgeIndices[k];
      const spec = selectedEdges[edgeIdx];
      if (spec.preferredKind) continue;
      const su = nodes[spec.u];
      const sv = nodes[spec.v];
      if (
        (su.kind === 'capital' || su.kind === 'city' || su.kind === 'port') &&
        (sv.kind === 'capital' || sv.kind === 'city' || sv.kind === 'port')
      ) {
        const d = dist(su.position, sv.position);
        railCands.push({
          edgeIdx,
          score: (su.importance + sv.importance) * 100 - Math.abs(d - 320),
        });
      }
    }
    railCands.sort((a, b) => b.score - a.score || a.edgeIdx - b.edgeIdx);
    for (let k = 0; k < Math.min(railQuota, railCands.length); k += 1) {
      selectedEdges[railCands[k].edgeIdx].preferredKind = 'railway';
    }
  }

  // 4. Planar-clean Gabriel-graph regional loops + dense secondary nearby trade/cross-border links
  if (maxExtraLoops > 0 && nodes.length >= 3) {
    const maxLoopDist =
      Math.min(width, height) *
      (density === 'dense' ? 0.6 : density === 'standard' ? 0.54 : 0.46);
    let addedLoops = 0;

    const passesEmptyCircle = (edge: CandidateEdge, radiusSqFactor: number): boolean => {
      const pu = nodes[edge.u].position;
      const pv = nodes[edge.v].position;
      const mx = (pu[0] + pv[0]) * 0.5;
      const my = (pu[1] + pv[1]) * 0.5;
      const rSq = edge.rawDist * 0.5 * (edge.rawDist * 0.5) * radiusSqFactor;
      for (let k = 0; k < nodes.length; k += 1) {
        if (k === edge.u || k === edge.v) continue;
        const pw = nodes[k].position;
        const dx = pw[0] - mx;
        const dy = pw[1] - my;
        if (dx * dx + dy * dy < rSq) {
          return false;
        }
      }
      return true;
    };

    const isBackdropPortPairReservedForSea = (u: number, v: number): boolean =>
      !hasUsableLandTerrain &&
      includeSeaLanes &&
      nodes[u].kind === 'port' &&
      nodes[v].kind === 'port';

    // Pass 4A: Strict Gabriel-graph loops with Planar Crossing Guard
    for (let i = 0; i < allPairs.length && addedLoops < maxExtraLoops; i += 1) {
      const edge = allPairs[i];
      if (!edge.sameLandmass || edge.rawDist > maxLoopDist) continue;
      if (isBackdropPortPairReservedForSea(edge.u, edge.v)) continue;
      const pk = makeSettlementPairKey(nodes[edge.u].id, nodes[edge.v].id);
      if (selectedPairKeys.has(pk)) continue;
      if (!passesEmptyCircle(edge, 0.999)) continue;
      if (plannedChordGuard.chordCrossesAny(nodes[edge.u].position, nodes[edge.v].position)) {
        continue;
      }

      selectedPairKeys.add(pk);
      selectedEdges.push({ u: edge.u, v: edge.v, forceSea: false, isMst: false });
      plannedChordGuard.addChord(nodes[edge.u].position, nodes[edge.v].position);
      addedLoops += 1;
    }

    // Pass 4B: In `'dense'` tier, fill remaining loop quota with relaxed nearby trade/cross-border links
    if (
      density === 'dense' &&
      options?.maxExtraLoops === undefined &&
      addedLoops < maxExtraLoops
    ) {
      const secondaryMaxDist = Math.min(width, height) * 0.52;
      const secondaryCandidates: Array<{ edge: CandidateEdge; score: number }> = [];

      for (let i = 0; i < allPairs.length; i += 1) {
        const edge = allPairs[i];
        if (!edge.sameLandmass || edge.rawDist > secondaryMaxDist) continue;
        if (isBackdropPortPairReservedForSea(edge.u, edge.v)) continue;
        const pk = makeSettlementPairKey(nodes[edge.u].id, nodes[edge.v].id);
        if (selectedPairKeys.has(pk)) continue;
        if (!passesEmptyCircle(edge, 0.52)) continue;

        const isCrossBorder =
          nodes[edge.u].realmId !== nodes[edge.v].realmId ||
          nodeProvinceIds[edge.u] !== nodeProvinceIds[edge.v];
        secondaryCandidates.push({
          edge,
          score: edge.rawDist * (isCrossBorder ? 0.88 : 1.0),
        });
      }

      secondaryCandidates.sort(
        (a, b) =>
          a.score - b.score ||
          a.edge.rawDist - b.edge.rawDist ||
          a.edge.u - b.edge.u ||
          a.edge.v - b.edge.v,
      );

      for (let i = 0; i < secondaryCandidates.length && addedLoops < maxExtraLoops; i += 1) {
        const { edge } = secondaryCandidates[i];
        const pk = makeSettlementPairKey(nodes[edge.u].id, nodes[edge.v].id);
        if (selectedPairKeys.has(pk)) continue;
        if (plannedChordGuard.chordCrossesAny(nodes[edge.u].position, nodes[edge.v].position)) {
          continue;
        }

        selectedPairKeys.add(pk);
        selectedEdges.push({ u: edge.u, v: edge.v, forceSea: false, isMst: false });
        plannedChordGuard.addChord(nodes[edge.u].position, nodes[edge.v].position);
        addedLoops += 1;
      }
    }
  }

  // 5. Maritime shipping lanes between coastal ports (scaled by density)
  if (includeSeaLanes) {
    const portIndices: number[] = [];
    for (let i = 0; i < nodes.length; i += 1) {
      if (nodes[i].kind === 'port') {
        portIndices.push(i);
      }
    }
    if (portIndices.length >= 2) {
      const portEdges: Array<{ u: number; v: number; d: number; crossSea: boolean }> = [];
      const maxSeaDist =
        maxSpan * (density === 'dense' ? 0.78 : density === 'standard' ? 0.68 : 0.58);
      for (let a = 0; a < portIndices.length; a += 1) {
        for (let b = a + 1; b < portIndices.length; b += 1) {
          const u = portIndices[a];
          const v = portIndices[b];
          const d = dist(nodes[u].position, nodes[v].position);
          if (d <= maxSeaDist) {
            const crossSea =
              hasUsableLandTerrain &&
              (nodeLandComp[u] < 0 || nodeLandComp[u] !== nodeLandComp[v]);
            portEdges.push({ u, v, d, crossSea });
          }
        }
      }
      portEdges.sort(
        (a, b) =>
          Number(b.crossSea) - Number(a.crossSea) ||
          a.d - b.d ||
          a.u - b.u ||
          a.v - b.v,
      );
      const { quota: seaQuota, maxDegree: maxPortDegree } = computePortSeaLanePlan(
        portIndices.length,
        density,
      );
      const portDegree = new Map<number, number>();
      let addedSea = 0;
      for (let i = 0; i < portEdges.length && addedSea < seaQuota; i += 1) {
        const pe = portEdges[i];
        const pk = makeSettlementPairKey(nodes[pe.u].id, nodes[pe.v].id);
        if (selectedPairKeys.has(pk)) continue;
        if (
          (portDegree.get(pe.u) ?? 0) >= maxPortDegree ||
          (portDegree.get(pe.v) ?? 0) >= maxPortDegree
        ) {
          continue;
        }
        selectedPairKeys.add(pk);
        selectedEdges.push({ u: pe.u, v: pe.v, forceSea: true, isMst: false });
        portDegree.set(pe.u, (portDegree.get(pe.u) ?? 0) + 1);
        portDegree.set(pe.v, (portDegree.get(pe.v) ?? 0) + 1);
        addedSea += 1;
      }
    }
  }

  // 5B. In 'modern' / 'mixed' era, link airports via clean great-circle air lanes
  if (eraPreset === 'modern' || eraPreset === 'mixed') {
    const airportIndices: number[] = [];
    for (let i = 0; i < nodes.length; i += 1) {
      if (nodes[i].kind === 'airport') airportIndices.push(i);
    }
    if (airportIndices.length >= 2) {
      const airPairs: Array<{ u: number; v: number; d: number }> = [];
      for (let a = 0; a < airportIndices.length; a += 1) {
        for (let b = a + 1; b < airportIndices.length; b += 1) {
          const u = airportIndices[a];
          const v = airportIndices[b];
          const d = dist(nodes[u].position, nodes[v].position);
          if (d >= 120) {
            airPairs.push({ u, v, d });
          }
        }
      }
      airPairs.sort((a, b) => a.d - b.d || a.u - b.u || a.v - b.v);
      const airDeg = new Map<number, number>();
      const maxAirLinks = Math.min(8, airportIndices.length * 2);
      let addedAir = 0;
      for (let i = 0; i < airPairs.length && addedAir < maxAirLinks; i += 1) {
        const ap = airPairs[i];
        const pk = makeSettlementPairKey(nodes[ap.u].id, nodes[ap.v].id);
        if (selectedPairKeys.has(pk)) continue;
        if ((airDeg.get(ap.u) ?? 0) >= 2 || (airDeg.get(ap.v) ?? 0) >= 2) continue;
        selectedPairKeys.add(pk);
        selectedEdges.push({
          u: ap.u,
          v: ap.v,
          preferredKind: 'air_lane',
          forceSea: false,
          isMst: false,
        });
        airDeg.set(ap.u, (airDeg.get(ap.u) ?? 0) + 1);
        airDeg.set(ap.v, (airDeg.get(ap.v) ?? 0) + 1);
        addedAir += 1;
      }
    }
  }

  // 6. Dual deduplication + full-polyline segment-by-segment anti-crossing synthesis
  const plannedPairs = new Set<string>();
  const routesToCreate: RouteCreateInput[] = [];
  let skippedExistingPairs = 0;
  let routeSeq = existingRoutes.length + 1;

  for (let i = 0; i < selectedEdges.length; i += 1) {
    const { u, v, preferredKind, forceSea, isMst } = selectedEdges[i];
    const from = nodes[u];
    const to = nodes[v];
    const pk = makeSettlementPairKey(from.id, to.id);

    if (plannedPairs.has(pk)) continue;
    plannedPairs.add(pk);

    if (existingPairs.has(pk)) {
      skippedExistingPairs += 1;
      continue;
    }

    const pairHash = deterministicPairHash(from.id, to.id);
    let kind: RouteKind = preferredKind ?? (forceSea ? 'sea_lane' : 'road');
    let waypoints: Vec2[] | null = null;

    if (kind === 'air_lane') {
      waypoints = buildAirLaneArc(from.position, to.position, { width, height });
    } else if (kind === 'sea_lane') {
      if (!includeSeaLanes && !preferredKind) continue;
      if (hasUsableLandTerrain) {
        waypoints = findTerrainPath(terrain, from.position, to.position, 'sea_lane', {
          allowFallback: false,
        });
        if (!waypoints || waypoints.length < 2) {
          if (isMst) {
            waypoints = findTerrainPath(terrain, from.position, to.position, 'sea_lane', {
              allowFallback: true,
            });
          } else {
            continue;
          }
        }
        if (waypoints && waypoints.length === 2) {
          waypoints = buildGentleBackdropWaypoints(
            from.position,
            to.position,
            width,
            height,
            pairHash,
            true,
          );
        }
      } else {
        waypoints = buildGentleBackdropWaypoints(
          from.position,
          to.position,
          width,
          height,
          pairHash,
          true,
        );
      }
    } else {
      // Land route ('road' or 'railway') — full-polyline anti-crossing enforced strictly!
      const landKind: 'road' | 'railway' = kind === 'railway' ? 'railway' : 'road';
      waypoints = synthesizeNonCrossingLandPath(
        terrain,
        hasUsableLandTerrain,
        guard,
        from.id,
        to.id,
        from.position,
        to.position,
        landKind,
        width,
        height,
        pairHash,
        {
          allowWaterFallback: false,
          settlementPositions: nodePositions,
        },
      );

      if ((!waypoints || waypoints.length < 2) && landKind === 'railway') {
        kind = 'road';
        waypoints = synthesizeNonCrossingLandPath(
          terrain,
          hasUsableLandTerrain,
          guard,
          from.id,
          to.id,
          from.position,
          to.position,
          'road',
          width,
          height,
          pairHash,
          {
            allowWaterFallback: false,
            settlementPositions: nodePositions,
          },
        );
      }

      // If strict land routing failed on a required MST edge, try sea_lane or fallback
      if ((!waypoints || waypoints.length < 2) && isMst) {
        if (hasUsableLandTerrain && includeSeaLanes) {
          const sea = findTerrainPath(terrain, from.position, to.position, 'sea_lane', {
            allowFallback: false,
          });
          if (sea && sea.length >= 2) {
            kind = 'sea_lane';
            waypoints = sea;
          }
        }
        if ((!waypoints || waypoints.length < 2) && existingDsu.find(u) !== existingDsu.find(v)) {
          kind = 'road';
          waypoints = synthesizeNonCrossingLandPath(
            terrain,
            hasUsableLandTerrain,
            guard,
            from.id,
            to.id,
            from.position,
            to.position,
            'road',
            width,
            height,
            pairHash,
            {
              allowWaterFallback: true,
              settlementPositions: nodePositions,
            },
          );
        }
      }
    }

    if (!waypoints || waypoints.length < 2) continue;

    // Parallel corridor deduplication (reject candidate overlapping >= 60% within <= 22u of same-kind route)
    if (guard.isParallelDuplicate(waypoints, kind, from.position, to.position)) {
      skippedExistingPairs += 1;
      continue;
    }

    guard.addRoute({
      fromId: from.id,
      toId: to.id,
      startPos: from.position,
      endPos: to.position,
      waypoints,
      kind,
    });
    existingDsu.union(u, v);

    routesToCreate.push({
      name: generateRouteName(kind, from.name, to.name, routeSeq++),
      kind,
      status: 'active',
      fromId: from.id,
      toId: to.id,
      waypoints,
      source: 'generated',
    });
  }

  return { routesToCreate, skippedExistingPairs };
}

/* -------------------------------------------------------------------------- */
/* Deliverable 3: Era-Aware Rural Settlements & Trunk Infrastructure          */
/* -------------------------------------------------------------------------- */

export interface EraRuralSettlementOptions {
  eraPreset?: EraPresetId;
  preferredNames?: string[];
  maxNewSettlements?: number;
}

export interface EraRuralSettlementResult {
  settlementsToCreate: SettlementCreateInput[];
  routesToCreate: RouteCreateInput[];
  skippedCount: number;
}

function pointInsideAnyLake(pt: Vec2, lakes: RenderScene['lakes']): boolean {
  for (let i = 0; i < lakes.length; i += 1) {
    const lk = lakes[i];
    const [x0, y0, x1, y1] = lk.bbox;
    if (pt[0] < x0 || pt[0] > x1 || pt[1] < y0 || pt[1] > y1) continue;
    if (pointInPolygon(pt, lk.points)) return true;
  }
  return false;
}

function resolveRealmIdForPoint(scene: RenderScene, cellId: number, pt: Vec2): string | null {
  if (cellId >= 0 && cellId < scene.cells.length && scene.cells[cellId].realmId) {
    return scene.cells[cellId].realmId;
  }
  for (let i = 0; i < scene.realms.length; i += 1) {
    const r = scene.realms[i];
    if (r.polygons.some((poly) => pointInPolygonWithHoles(pt, poly))) {
      return r.id;
    }
  }
  return null;
}

/**
 * Pure era-aware rural settlement & infrastructure populator.
 * Inspects terrain habitability strictly (`isLand && !isLake && elevation < 0.86`,
 * never in ocean, lakes, or sheer snow peaks!), consumes mounted Worldbook minor place names
 * first, and adapts rural sites & trunk infrastructure to `'fantasy'`, `'steam'`, `'modern'`, or `'mixed'`.
 */
export function populateEraRuralSettlements(
  doc: MapDocumentV1,
  scene: RenderScene,
  options?: EraRuralSettlementOptions,
): EraRuralSettlementResult {
  const era: EraPresetId = options?.eraPreset ?? doc.view.eraPreset ?? 'fantasy';
  const width = doc.coordinateSystem.width;
  const height = doc.coordinateSystem.height;
  const existingSettlements = doc.layers.settlements;

  const { terrain, landCellCount, landComponentByCell } =
    buildPathfindingTerrainFromScene(scene);
  const hasUsableLandTerrain =
    (!doc.view.backdrop && scene.landmasses.length > 0 && landCellCount > 20) ||
    (scene.hasSculptedTerrain === true && landCellCount > 20);

  const bounds: BBox = doc.view.backdrop?.bounds ?? [0, 0, width, height];
  const padX = Math.min(28, (bounds[2] - bounds[0]) * 0.04);
  const padY = Math.min(28, (bounds[3] - bounds[1]) * 0.04);
  const minX = bounds[0] + padX;
  const maxX = bounds[2] - padX;
  const minY = bounds[1] + padY;
  const maxY = bounds[3] - padY;

  const maxNew =
    options?.maxNewSettlements !== undefined
      ? Math.max(0, Math.round(options.maxNewSettlements))
      : clamp(Math.round(Math.max(6, Math.min(18, existingSettlements.length * 0.7 + 5))), 6, 18);

  if (maxNew === 0) {
    return { settlementsToCreate: [], routesToCreate: [], skippedCount: 0 };
  }

  const rng = createPrng(
    `${doc.generator.seed}::era-rural::${era}::${existingSettlements.length}`,
  );

  // Prepare unique names queue (preferring Worldbook minor place names first!)
  const usedNames = new Set<string>(existingSettlements.map((s) => s.name.trim()));
  const preferredQueue: string[] = [];
  if (options?.preferredNames) {
    const seenPref = new Set<string>();
    for (let i = 0; i < options.preferredNames.length; i += 1) {
      const cleaned = options.preferredNames[i].trim();
      if (!cleaned || usedNames.has(cleaned) || seenPref.has(cleaned)) continue;
      seenPref.add(cleaned);
      preferredQueue.push(cleaned);
    }
  }

  const realmCultureMap = new Map<string, number>();
  doc.layers.realms.forEach((r, idx) => realmCultureMap.set(r.id, idx));

  const nextName = (
    kind: SettlementKind,
    biome: BiomeId,
    realmId: string | null,
    hubName?: string,
  ): string => {
    if (kind === 'airport' && hubName) {
      const shortHub = hubName.replace(/(王城|帝都|都城|城|市|港|镇)$/u, '').slice(0, 3) || hubName.slice(0, 2);
      const airportPrefIdx = preferredQueue.findIndex((nm) =>
        /机场|空港|航空/u.test(nm),
      );
      if (airportPrefIdx >= 0) {
        const picked = preferredQueue.splice(airportPrefIdx, 1)[0];
        usedNames.add(picked);
        return picked;
      }
      const cand = `${shortHub}国际机场`;
      if (!usedNames.has(cand)) {
        usedNames.add(cand);
        return cand;
      }
    } else if (preferredQueue.length > 0) {
      const picked = preferredQueue.shift()!;
      usedNames.add(picked);
      return picked;
    }

    const cultureIdx =
      realmId !== null ? (realmCultureMap.get(realmId) ?? 0) : rng.nextInt(0, 5);
    return generateSettlementName(rng, kind, cultureIdx, biome, usedNames);
  };

  // Unique settlement ID generator (so routesToCreate can reference new settlements cleanly)
  const usedIds = new Set<string>(existingSettlements.map((s) => s.id));
  let idSeq = 1;
  const nextSettleId = (): string => {
    while (usedIds.has(`settle_era_${idSeq}`)) idSeq += 1;
    const id = `settle_era_${idSeq++}`;
    usedIds.add(id);
    return id;
  };

  // Precompute major hubs & spatial helpers
  const majorHubs = existingSettlements
    .filter((s) => s.status !== 'ruined' && (s.kind === 'capital' || s.kind === 'city' || s.kind === 'port'))
    .sort((a, b) => b.importance - a.importance || a.id.localeCompare(b.id));
  const fallbackHubs =
    majorHubs.length > 0
      ? majorHubs
      : existingSettlements.filter((s) => s.status !== 'ruined');

  const placedPositions: Vec2[] = existingSettlements.map((s) => s.position);
  const effectiveArea = Math.max(10_000, (maxX - minX) * (maxY - minY));
  const minSep = clamp(
    Math.sqrt(effectiveArea / Math.max(16, (existingSettlements.length + maxNew) * 2.7)) *
      0.58,
    40,
    110,
  );
  const minSepSq = minSep * minSep;

  const isTooClose = (pt: Vec2, customMinSepSq = minSepSq): boolean => {
    for (let i = 0; i < placedPositions.length; i += 1) {
      if (distSq(pt, placedPositions[i]) < customMinSepSq) return true;
    }
    return false;
  };

  // Build candidate habitable cells
  interface HabitableCell {
    cellId: number;
    pos: Vec2;
    elevation: number;
    aboveSea: number;
    biome: BiomeId;
    realmId: string | null;
    coastal: boolean;
    mountainEdge: boolean;
    realmBorder: boolean;
    nearRiver: boolean;
    nearestHubDist: number;
  }

  const habitableCells: HabitableCell[] = [];
  let skippedCount = 0;

  const riverBBoxes = scene.rivers.map((r) => computeBBox(r.points));
  const isNearAnyRiver = (pt: Vec2): boolean => {
    for (let r = 0; r < scene.rivers.length; r += 1) {
      const bb = riverBBoxes[r];
      if (
        pt[0] < bb[0] - 36 ||
        pt[0] > bb[2] + 36 ||
        pt[1] < bb[1] - 36 ||
        pt[1] > bb[3] + 36
      ) {
        continue;
      }
      if (distanceToPolyline(pt, scene.rivers[r].points) <= 36) {
        return true;
      }
    }
    return false;
  };

  const n = scene.cells.length;
  for (let i = 0; i < n; i += 1) {
    const cell = scene.cells[i];
    const pt = cell.center;
    if (pt[0] < minX || pt[0] > maxX || pt[1] < minY || pt[1] > maxY) {
      continue;
    }
    if (hasUsableLandTerrain) {
      // STRICT habitability gate: land, non-lake, elevation < 0.86, non-snow, not inside custom lakes
      if (!cell.isLand || cell.isLake || cell.elevation >= 0.86 || cell.biome === 'snow') {
        continue;
      }
      if (scene.lakes.length > 0 && pointInsideAnyLake(pt, scene.lakes)) {
        continue;
      }
    } else if (scene.lakes.length > 0 && pointInsideAnyLake(pt, scene.lakes)) {
      continue;
    }

    const nbs = scene.mesh.cellNeighbors[i] ?? [];
    let coastal = false;
    let mountainEdge = false;
    let realmBorder = false;

    for (let j = 0; j < nbs.length; j += 1) {
      const nb = scene.cells[nbs[j]];
      if (!nb) continue;
      if (!nb.isLand && !nb.isLake) coastal = true;
      if (nb.isLand && (nb.biome === 'mountain' || nb.elevation >= 0.72)) {
        mountainEdge = true;
      }
      if (cell.realmId && nb.isLand && nb.realmId && nb.realmId !== cell.realmId) {
        realmBorder = true;
      }
    }

    const aboveSea =
      scene.seaLevel < 0.99
        ? Math.max(0, (cell.elevation - scene.seaLevel) / (1 - scene.seaLevel))
        : 0;
    let nearestHubDist = Infinity;
    for (let h = 0; h < fallbackHubs.length; h += 1) {
      const d = dist(pt, fallbackHubs[h].position);
      if (d < nearestHubDist) nearestHubDist = d;
    }

    habitableCells.push({
      cellId: i,
      pos: pt,
      elevation: cell.elevation,
      aboveSea,
      biome: cell.biome,
      realmId: resolveRealmIdForPoint(scene, i, pt),
      coastal,
      mountainEdge,
      realmBorder,
      nearRiver: isNearAnyRiver(pt),
      nearestHubDist,
    });
  }

  const settlementsToCreate: SettlementCreateInput[] = [];
  const routesToCreate: RouteCreateInput[] = [];
  const usedCellIds = new Set<number>();

  const pickBestCells = (
    count: number,
    scorer: (c: HabitableCell) => number,
    kind: SettlementKind,
    opts?: {
      status?: SettlementCreateInput['status'];
      importance?: number;
      popRange?: [number, number];
      summary?: string;
      customMinSepSq?: number;
    },
  ): number => {
    if (count <= 0 || habitableCells.length === 0) return 0;
    const ranked: Array<{ cell: HabitableCell; score: number }> = [];
    for (let i = 0; i < habitableCells.length; i += 1) {
      const c = habitableCells[i];
      if (usedCellIds.has(c.cellId)) continue;
      const sc = scorer(c);
      if (!Number.isFinite(sc) || sc <= -999) continue;
      ranked.push({ cell: c, score: sc + rng.range(0, 0.9) });
    }
    ranked.sort((a, b) => b.score - a.score || a.cell.cellId - b.cell.cellId);

    let added = 0;
    const sepSq = opts?.customMinSepSq ?? minSepSq;
    for (let i = 0; i < ranked.length && added < count; i += 1) {
      const c = ranked[i].cell;
      if (usedCellIds.has(c.cellId) || isTooClose(c.pos, sepSq)) {
        skippedCount += 1;
        continue;
      }
      usedCellIds.add(c.cellId);
      placedPositions.push(c.pos);

      const id = nextSettleId();
      const [pMin, pMax] = opts?.popRange ?? [800, 4_500];
      const population =
        opts?.status === 'ruined' ? 0 : rng.nextInt(pMin, pMax);

      settlementsToCreate.push({
        id,
        name: nextName(kind, c.biome, c.realmId),
        kind,
        status: opts?.status ?? 'thriving',
        position: [c.pos[0], c.pos[1]],
        realmId: c.realmId,
        importance: opts?.importance ?? (kind === 'town' || kind === 'port' || kind === 'fortress' ? 3 : 2),
        population,
        ...(opts?.summary ? { summary: opts.summary } : {}),
        source: 'generated',
      });
      added += 1;
    }
    return added;
  };

  // --- Era-specific site allocation ---
  if (era === 'fantasy') {
    const villageQuota = Math.max(3, Math.round(maxNew * 0.55));
    const fortressQuota = Math.max(1, Math.round(maxNew * 0.28));
    const ruinQuota = Math.max(1, maxNew - villageQuota - fortressQuota);

    // 1. Riverside & farmland villages
    pickBestCells(
      villageQuota,
      (c) => {
        if (c.biome === 'mountain' || c.biome === 'desert') return -1000;
        let sc = 2.0;
        if (c.biome === 'farmland') sc += 4.2;
        else if (c.biome === 'grassland') sc += 2.8;
        else if (c.biome === 'temperate_forest' || c.biome === 'savanna') sc += 1.4;
        if (c.nearRiver) sc += 3.5;
        if (c.aboveSea < 0.3) sc += 1.2;
        if (c.nearestHubDist >= 55 && c.nearestHubDist <= 220) sc += 2.2;
        return sc;
      },
      'village',
      { popRange: [450, 2_800], importance: 2, summary: '河谷农耕村落' },
    );

    // 2. Mountain-pass & realm-border fortresses
    pickBestCells(
      fortressQuota,
      (c) => {
        let sc = 1.0;
        if (c.mountainEdge) sc += 4.2;
        if (c.realmBorder) sc += 3.8;
        if (c.biome === 'mountain' && c.elevation < 0.84) sc += 2.0;
        if (c.aboveSea >= 0.28 && c.aboveSea <= 0.65) sc += 1.6;
        if (c.nearRiver) sc += 1.0;
        return sc;
      },
      'fortress',
      { popRange: [1_500, 7_500], importance: 3, summary: '山口边境关隘要塞' },
    );

    // 3. Deep-forest / wilderness ruins
    pickBestCells(
      ruinQuota,
      (c) => {
        let sc = 1.0;
        if (
          c.biome === 'temperate_forest' ||
          c.biome === 'taiga' ||
          c.biome === 'tropical_forest' ||
          c.biome === 'wetland' ||
          c.biome === 'desert'
        ) {
          sc += 3.4;
        }
        if (c.nearestHubDist > 120) sc += 2.6;
        if (c.mountainEdge) sc += 1.2;
        return sc;
      },
      'ruin',
      { status: 'ruined', popRange: [0, 0], importance: 2, summary: '荒野密林古迹遗墟' },
    );
  } else if (era === 'steam') {
    const miningTownQuota = Math.max(2, Math.round(maxNew * 0.5));
    const portQuota = hasUsableLandTerrain ? Math.max(1, Math.round(maxNew * 0.3)) : 0;
    const supplyQuota = Math.max(1, maxNew - miningTownQuota - portQuota);

    // 1. Mountain-edge mining & industrial towns
    pickBestCells(
      miningTownQuota,
      (c) => {
        let sc = 1.5;
        if (c.mountainEdge) sc += 4.5;
        if (c.aboveSea >= 0.2 && c.aboveSea <= 0.62) sc += 2.4;
        if (c.nearRiver) sc += 2.2; // Waterpower & coal transport
        if (c.biome === 'mountain' && c.elevation < 0.84) sc += 1.8;
        if (c.nearestHubDist >= 60 && c.nearestHubDist <= 280) sc += 1.4;
        return sc;
      },
      'town',
      { popRange: [6_000, 26_000], importance: 3, summary: '山麓矿业与蒸汽工业镇' },
    );

    // 2. Coastal industrial ports
    let portsPlaced = 0;
    if (portQuota > 0) {
      portsPlaced = pickBestCells(
        portQuota,
        (c) => {
          if (!c.coastal) return -1000;
          let sc = 4.0;
          if (c.nearRiver) sc += 2.2;
          if (c.aboveSea < 0.22) sc += 1.6;
          return sc;
        },
        'port',
        { popRange: [10_000, 38_000], importance: 3, summary: '蒸汽商贸海港' },
      );
    }

    // 3. Remaining supply towns/villages
    const remaining = Math.max(0, supplyQuota + (portQuota - portsPlaced));
    pickBestCells(
      remaining,
      (c) => {
        let sc = 2.0;
        if (c.biome === 'farmland' || c.biome === 'grassland') sc += 3.2;
        if (c.nearRiver) sc += 2.4;
        if (c.aboveSea < 0.32) sc += 1.5;
        return sc;
      },
      'village',
      { popRange: [1_200, 5_500], importance: 2, summary: '铁道沿线农牧补给村镇' },
    );
  } else if (era === 'modern') {
    const existingAirports = existingSettlements.filter((s) => s.kind === 'airport');
    const targetNewAirports = clamp(
      Math.min(4, Math.max(0, 5 - existingAirports.length), Math.ceil(maxNew * 0.3)),
      0,
      Math.max(1, fallbackHubs.length),
    );
    const satTownQuota = Math.max(2, Math.round((maxNew - targetNewAirports) * 0.72));
    const portQuota = Math.max(0, maxNew - targetNewAirports - satTownQuota);

    // 1. Strategic airports beside top hub cities (suburban flat land, 34..86u from hub)
    let airportsPlaced = 0;
    const airportSepSq = 32 * 32;
    const allAirportNodes: Array<{ id: string; name: string; position: Vec2 }> =
      existingAirports.map((a) => ({ id: a.id, name: a.name, position: a.position }));

    for (let h = 0; h < fallbackHubs.length && airportsPlaced < targetNewAirports; h += 1) {
      const hub = fallbackHubs[h];
      // Skip if hub already has an airport nearby
      if (allAirportNodes.some((ap) => dist(ap.position, hub.position) <= 115)) {
        continue;
      }
      let bestCell: HabitableCell | null = null;
      let bestScore = -Infinity;

      for (let i = 0; i < habitableCells.length; i += 1) {
        const c = habitableCells[i];
        if (usedCellIds.has(c.cellId)) continue;
        if (hasUsableLandTerrain && (c.elevation >= 0.78 || c.biome === 'mountain' || c.biome === 'wetland')) {
          continue;
        }
        const dHub = dist(c.pos, hub.position);
        if (dHub < 34 || dHub > 88) continue;
        if (isTooClose(c.pos, airportSepSq)) continue;

        let sc = 4.0 - Math.abs(dHub - 56) * 0.05;
        if (c.aboveSea < 0.28) sc += 2.2;
        if (c.biome === 'grassland' || c.biome === 'farmland' || c.biome === 'savanna') sc += 1.6;
        sc += rng.range(0, 0.5);
        if (sc > bestScore) {
          bestScore = sc;
          bestCell = c;
        }
      }

      if (bestCell) {
        usedCellIds.add(bestCell.cellId);
        placedPositions.push(bestCell.pos);
        const id = nextSettleId();
        const name = nextName('airport', bestCell.biome, bestCell.realmId, hub.name);
        settlementsToCreate.push({
          id,
          name,
          kind: 'airport',
          status: 'thriving',
          position: [bestCell.pos[0], bestCell.pos[1]],
          realmId: bestCell.realmId ?? hub.realmId ?? null,
          importance: 4,
          population: rng.nextInt(8_000, 28_000),
          summary: `${hub.name}枢纽航空港`,
          source: 'generated',
        });
        allAirportNodes.push({ id, name, position: bestCell.pos });
        airportsPlaced += 1;
      } else {
        skippedCount += 1;
      }
    }

    // 2. Satellite towns around major cities
    pickBestCells(
      satTownQuota + (targetNewAirports - airportsPlaced),
      (c) => {
        if (c.biome === 'mountain') return -1000;
        let sc = 2.0;
        if (c.nearestHubDist >= 48 && c.nearestHubDist <= 145) sc += 4.2;
        else if (c.nearestHubDist <= 220) sc += 1.8;
        if (c.aboveSea < 0.34) sc += 1.6;
        if (c.biome === 'farmland' || c.biome === 'grassland') sc += 1.5;
        if (c.nearRiver) sc += 1.4;
        return sc;
      },
      'town',
      { popRange: [15_000, 68_000], importance: 3, summary: '现代都市卫星城镇' },
    );

    // 3. Modern coastal container ports (fallback to satellite towns if landlocked)
    if (portQuota > 0) {
      const portsAdded = hasUsableLandTerrain
        ? pickBestCells(
            portQuota,
            (c) => {
              if (!c.coastal) return -1000;
              return 4.0 + (c.nearRiver ? 1.8 : 0) + (c.aboveSea < 0.25 ? 1.4 : 0);
            },
            'port',
            { popRange: [22_000, 85_000], importance: 4, summary: '现代深水集装箱港' },
          )
        : 0;
      if (portsAdded < portQuota) {
        pickBestCells(
          portQuota - portsAdded,
          (c) => 2.5 + (c.aboveSea < 0.3 ? 1.5 : 0) + (c.nearRiver ? 1.5 : 0),
          'town',
          { popRange: [12_000, 48_000], importance: 3, summary: '区域交通节点市镇' },
        );
      }
    }
  } else {
    // 'mixed': balanced mix across villages, fortresses, towns, ports, and 1-2 airports
    const villageQ = Math.max(2, Math.round(maxNew * 0.35));
    const townQ = Math.max(1, Math.round(maxNew * 0.3));
    const fortressQ = Math.max(1, Math.round(maxNew * 0.2));
    const extraQ = Math.max(0, maxNew - villageQ - townQ - fortressQ);

    pickBestCells(
      villageQ,
      (c) =>
        2.0 +
        (c.biome === 'farmland' ? 3.5 : c.biome === 'grassland' ? 2.4 : 0) +
        (c.nearRiver ? 2.6 : 0),
      'village',
      { popRange: [600, 3_500], importance: 2 },
    );
    pickBestCells(
      townQ,
      (c) =>
        2.0 +
        (c.nearestHubDist >= 55 && c.nearestHubDist <= 180 ? 3.0 : 1.0) +
        (c.nearRiver ? 1.8 : 0),
      'town',
      { popRange: [6_000, 28_000], importance: 3 },
    );
    pickBestCells(
      fortressQ,
      (c) => 1.5 + (c.mountainEdge ? 3.8 : 0) + (c.realmBorder ? 3.2 : 0),
      'fortress',
      { popRange: [2_000, 9_000], importance: 3 },
    );
    if (extraQ > 0) {
      const addedPorts = hasUsableLandTerrain
        ? pickBestCells(
            extraQ,
            (c) => (c.coastal ? 4.0 + (c.nearRiver ? 1.5 : 0) : -1000),
            'port',
            { popRange: [10_000, 38_000], importance: 3 },
          )
        : 0;
      if (addedPorts < extraQ) {
        pickBestCells(
          extraQ - addedPorts,
          (c) => 2.0 + (c.aboveSea < 0.3 ? 1.5 : 0),
          'town',
          { popRange: [5_000, 22_000], importance: 3 },
        );
      }
    }
  }

  // --- Era Trunk Infrastructure (Steam railways, Modern air lanes + high-speed rail/highways) ---
  if (era === 'steam' || era === 'modern' || era === 'mixed') {
    const combinedNodes: Array<{
      id: string;
      name: string;
      kind: SettlementKind;
      importance: number;
      position: Vec2;
    }> = [
      ...existingSettlements
        .filter((s) => s.status !== 'ruined')
        .map((s) => ({
          id: s.id,
          name: s.name,
          kind: s.kind,
          importance: s.importance,
          position: s.position,
        })),
      ...settlementsToCreate
        .filter((s) => s.status !== 'ruined' && s.id)
        .map((s) => ({
          id: s.id!,
          name: s.name,
          kind: s.kind,
          importance: s.importance ?? 3,
          position: s.position,
        })),
    ];

    const combinedPositions = combinedNodes.map((nd) => nd.position);
    const guard = new LandRoutePlanarGuard();
    const existingPairs = new Set<string>();
    for (const r of doc.layers.routes) {
      if (r.fromId && r.toId) {
        existingPairs.add(makeSettlementPairKey(r.fromId, r.toId));
      }
      if (r.waypoints.length >= 2) {
        guard.addRoute({
          fromId: r.fromId ?? null,
          toId: r.toId ?? null,
          startPos: r.waypoints[0],
          endPos: r.waypoints[r.waypoints.length - 1],
          waypoints: r.waypoints,
          kind: r.kind,
        });
      }
    }

    let routeSeq = doc.layers.routes.length + 1;

    // A. Modern / Mixed great-circle air lanes between airports
    if (era === 'modern' || era === 'mixed') {
      const airports = combinedNodes.filter((nd) => nd.kind === 'airport');
      if (airports.length >= 2) {
        const airEdges: Array<{ a: (typeof airports)[number]; b: (typeof airports)[number]; d: number }> = [];
        for (let i = 0; i < airports.length; i += 1) {
          for (let j = i + 1; j < airports.length; j += 1) {
            const d = dist(airports[i].position, airports[j].position);
            if (d >= 95) {
              airEdges.push({ a: airports[i], b: airports[j], d });
            }
          }
        }
        airEdges.sort((x, y) => x.d - y.d || x.a.id.localeCompare(y.a.id));
        const deg = new Map<string, number>();
        const maxAir = Math.min(6, airports.length * 2);
        let addedAir = 0;
        for (let i = 0; i < airEdges.length && addedAir < maxAir; i += 1) {
          const { a, b } = airEdges[i];
          const pk = makeSettlementPairKey(a.id, b.id);
          if (existingPairs.has(pk)) continue;
          if ((deg.get(a.id) ?? 0) >= 2 || (deg.get(b.id) ?? 0) >= 2) continue;
          const arc = buildAirLaneArc(a.position, b.position, { width, height });
          existingPairs.add(pk);
          deg.set(a.id, (deg.get(a.id) ?? 0) + 1);
          deg.set(b.id, (deg.get(b.id) ?? 0) + 1);
          routesToCreate.push({
            name: generateRouteName('air_lane', a.name, b.name, routeSeq++),
            kind: 'air_lane',
            status: 'active',
            fromId: a.id,
            toId: b.id,
            waypoints: arc,
            source: 'generated',
          });
          addedAir += 1;
        }
      }
    }

    // B. Flat-terrain trunk railway links between top cities / ports / capitals & new era hubs
    const existingRailHubs = combinedNodes
      .filter(
        (nd) =>
          existingSettlements.some((es) => es.id === nd.id) &&
          (nd.kind === 'capital' ||
            nd.kind === 'city' ||
            (era === 'steam' && nd.kind === 'port')),
      )
      .sort((a, b) => b.importance - a.importance || a.id.localeCompare(b.id))
      .slice(0, 7);
    const newRailHubs = combinedNodes
      .filter(
        (nd) =>
          !existingSettlements.some((es) => es.id === nd.id) &&
          (nd.kind === 'town' || nd.kind === 'port' || nd.kind === 'city'),
      )
      .sort((a, b) => b.importance - a.importance || a.id.localeCompare(b.id))
      .slice(0, 5);
    const railHubs = [...existingRailHubs, ...newRailHubs];

    if (railHubs.length >= 2) {
      const railPairs: Array<{ a: (typeof railHubs)[number]; b: (typeof railHubs)[number]; d: number }> = [];
      for (let i = 0; i < railHubs.length; i += 1) {
        for (let j = i + 1; j < railHubs.length; j += 1) {
          const a = railHubs[i];
          const b = railHubs[j];
          if (hasUsableLandTerrain) {
            const ca = scene.mesh.findCell(a.position[0], a.position[1]);
            const cb = scene.mesh.findCell(b.position[0], b.position[1]);
            if (
              ca < 0 ||
              cb < 0 ||
              landComponentByCell[ca] < 0 ||
              landComponentByCell[ca] !== landComponentByCell[cb]
            ) {
              continue;
            }
          }
          railPairs.push({ a, b, d: dist(a.position, b.position) });
        }
      }
      railPairs.sort((x, y) => x.d - y.d || x.a.id.localeCompare(y.a.id));

      const maxRailTrunks = era === 'steam' ? 4 : era === 'modern' ? 3 : 2;
      const railDeg = new Map<string, number>();
      let addedRail = 0;

      for (let i = 0; i < railPairs.length && addedRail < maxRailTrunks; i += 1) {
        const { a, b } = railPairs[i];
        const pk = makeSettlementPairKey(a.id, b.id);
        if (existingPairs.has(pk)) continue;
        if ((railDeg.get(a.id) ?? 0) >= 2 || (railDeg.get(b.id) ?? 0) >= 2) continue;
        if (guard.chordCrossesAny(a.position, b.position)) continue;

        const path = synthesizeNonCrossingLandPath(
          terrain,
          hasUsableLandTerrain,
          guard,
          a.id,
          b.id,
          a.position,
          b.position,
          'railway',
          width,
          height,
          deterministicPairHash(a.id, b.id),
          {
            allowWaterFallback: false,
            settlementPositions: combinedPositions,
          },
        );
        if (!path || path.length < 2) continue;
        if (guard.isParallelDuplicate(path, 'railway', a.position, b.position)) continue;

        existingPairs.add(pk);
        railDeg.set(a.id, (railDeg.get(a.id) ?? 0) + 1);
        railDeg.set(b.id, (railDeg.get(b.id) ?? 0) + 1);
        guard.addRoute({
          fromId: a.id,
          toId: b.id,
          startPos: a.position,
          endPos: b.position,
          waypoints: path,
          kind: 'railway',
        });
        routesToCreate.push({
          name: generateRouteName('railway', a.name, b.name, routeSeq++),
          kind: 'railway',
          status: 'active',
          fromId: a.id,
          toId: b.id,
          waypoints: path,
          source: 'generated',
        });
        addedRail += 1;
      }
    }

    // C. In 'modern' era, connect newly created satellite towns to their nearest hub city via highway
    if (era === 'modern' && fallbackHubs.length > 0) {
      const newSatTowns = settlementsToCreate.filter(
        (s) => (s.kind === 'town' || s.kind === 'airport') && s.id,
      );
      let addedHighways = 0;
      for (let i = 0; i < newSatTowns.length && addedHighways < 6; i += 1) {
        const sat = newSatTowns[i];
        let nearestHub = fallbackHubs[0];
        let bestD = dist(sat.position, nearestHub.position);
        for (let h = 1; h < fallbackHubs.length; h += 1) {
          const d = dist(sat.position, fallbackHubs[h].position);
          if (d < bestD) {
            bestD = d;
            nearestHub = fallbackHubs[h];
          }
        }
        const pk = makeSettlementPairKey(sat.id!, nearestHub.id);
        if (existingPairs.has(pk)) continue;
        if (guard.chordCrossesAny(sat.position, nearestHub.position)) continue;

        const path = synthesizeNonCrossingLandPath(
          terrain,
          hasUsableLandTerrain,
          guard,
          sat.id!,
          nearestHub.id,
          sat.position,
          nearestHub.position,
          'road',
          width,
          height,
          deterministicPairHash(sat.id!, nearestHub.id),
          {
            allowWaterFallback: false,
            settlementPositions: combinedPositions,
          },
        );
        if (!path || path.length < 2) continue;
        if (guard.isParallelDuplicate(path, 'road', sat.position, nearestHub.position)) continue;

        existingPairs.add(pk);
        guard.addRoute({
          fromId: sat.id!,
          toId: nearestHub.id,
          startPos: sat.position,
          endPos: nearestHub.position,
          waypoints: path,
          kind: 'road',
        });
        routesToCreate.push({
          name: generateRouteName('road', sat.name, nearestHub.name, routeSeq++),
          kind: 'road',
          status: 'active',
          fromId: sat.id!,
          toId: nearestHub.id,
          waypoints: path,
          source: 'generated',
        });
        addedHighways += 1;
      }
    }
  }

  return {
    settlementsToCreate,
    routesToCreate,
    skippedCount,
  };
}
