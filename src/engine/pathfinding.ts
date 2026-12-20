/**
 * World Map Studio — Terrain-Weighted A* Pathfinding for Roads, Railways, Sea Lanes & Air Lanes
 *
 * Pure TypeScript, operates directly on MeshData + per-cell topography arrays.
 */

import type { MeshData } from '../schema/engine-contract';
import type { BiomeId, RouteKind, Vec2 } from '../schema/types';
import { chaikinSmoothOpen, clamp, dist } from './geometry';
import { MinHeap } from './heap';

export interface PathfindingTerrain {
  mesh: MeshData;
  elevation: Float64Array;
  isLand: Uint8Array;
  isLake: Uint8Array;
  isShallow: Uint8Array;
  biomes: readonly BiomeId[];
  seaLevel: number;
}

function edgeCost(
  terrain: PathfindingTerrain,
  fromCell: number,
  toCell: number,
  kind: RouteKind,
  allowFallbackCrossing: boolean,
): number {
  const { mesh, elevation, isLand, isLake, isShallow, biomes } = terrain;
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

  if (kind === 'air_lane') {
    return d;
  }

  if (kind === 'sea_lane') {
    if (toLand) {
      return allowFallbackCrossing ? d * 18 : Infinity;
    }
    if (toLake) {
      return allowFallbackCrossing ? d * 6 : Infinity;
    }
    // Prefer coastal shallow waters slightly for realistic trade corridors, then open sea
    return toShallow ? d * 0.95 : d * 1.15;
  }

  if (kind === 'railway') {
    if (!toLand) {
      // Railways strongly avoid water crossings except short bridges/ferries when forced
      if (toShallow || toLake) {
        return allowFallbackCrossing ? d * 14 : Infinity;
      }
      return allowFallbackCrossing ? d * 28 : Infinity;
    }
    // Railways penalize steep grades and mountains much more strongly than roads
    let mult = 1.0 + slope * 18;
    if (biome === 'mountain' || biome === 'snow') mult += 4.2;
    else if (biome === 'wetland') mult += 2.2;
    else if (biome === 'desert' || biome === 'tundra') mult += 1.3;
    return d * mult;
  }

  // Default: 'road'
  if (!toLand) {
    if (toShallow || toLake) {
      return allowFallbackCrossing ? d * 10 : Infinity;
    }
    return allowFallbackCrossing ? d * 22 : Infinity;
  }

  let mult = 1.0 + slope * 10;
  if (biome === 'mountain' || biome === 'snow') mult += 2.8;
  else if (biome === 'wetland') mult += 1.7;
  else if (biome === 'desert' || biome === 'tropical_forest') mult += 1.25;
  return d * mult;
}

function runAStar(
  terrain: PathfindingTerrain,
  startCell: number,
  goalCell: number,
  kind: RouteKind,
  allowFallbackCrossing: boolean,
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

  const heuristicScale = kind === 'sea_lane' ? 0.9 : 0.95;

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
      const step = isGoal
        ? Math.hypot(
            mesh.points[nb * 2] - mesh.points[curr * 2],
            mesh.points[nb * 2 + 1] - mesh.points[curr * 2 + 1],
          )
        : edgeCost(terrain, curr, nb, kind, allowFallbackCrossing);

      if (!Number.isFinite(step)) continue;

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
  options?: { allowFallback?: boolean },
): Vec2[] | null {
  const { mesh } = terrain;
  const allowFallback = options?.allowFallback !== false;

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
  let cellPath = runAStar(terrain, startCell, goalCell, kind, false);
  if (!cellPath && allowFallback) {
    cellPath = runAStar(terrain, startCell, goalCell, kind, true);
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
