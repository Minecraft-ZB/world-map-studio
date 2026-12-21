/**
 * World Map Studio — Terrain-Weighted A* Pathfinding for Roads, Railways, Sea Lanes & Air Lanes
 *
 * Pure TypeScript, operates directly on MeshData + per-cell topography arrays.
 */

import type { MeshData, RenderScene } from '../schema/engine-contract';
import type {
  BiomeId,
  MapDocumentV1,
  RoadDensityTier,
  RouteCreateInput,
  RouteKind,
  SettlementEntity,
  Vec2,
} from '../schema/types';
import {
  chaikinSmoothOpen,
  clamp,
  dist,
  distSq,
  pointInPolygonWithHoles,
} from './geometry';
import { MinHeap } from './heap';
import { generateRouteName } from './names';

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

/* -------------------------------------------------------------------------- */
/* Planar Crossing Guard & Road Density Helpers                               */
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

export interface SmartRoadCompletionOptions {
  /** Road network density tier ('sparse' | 'standard' | 'dense', default 'standard'). */
  density?: RoadDensityTier;
  /** Explicit override for additional non-MST loop roads (honored verbatim when provided). */
  maxExtraLoops?: number;
  /** Whether to connect coastal ports and separated islands via sea lanes (default true). */
  includeSeaLanes?: boolean;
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

/**
 * Pure planner that computes a natural, planar-clean neighboring road & sea-lane network
 * across existing settlements using:
 * 1. Realm/province-aware weighted Minimum Spanning Tree (Kruskal MST);
 * 2. Planar-clean Gabriel-graph regional loops (+ relaxed trade/cross-border links in `'dense'`),
 *    strictly guarded against X-crossings via `segmentsStrictlyIntersect`;
 * 3. Density-scaled cross-sea shipping lanes between coastal ports (`includeSeaLanes !== false`).
 *
 * Automatically skips settlement pairs already directly linked by any existing route,
 * and uses terrain-weighted A* when land topography is available or 3–5 gentle curved
 * waypoints on pure backdrop / landless canvases.
 */
export function planSmartRoadNetwork(
  doc: MapDocumentV1,
  scene: RenderScene,
  options?: SmartRoadCompletionOptions,
): SmartRoadCompletionResult {
  const density: RoadDensityTier = options?.density ?? 'standard';
  const includeSeaLanes = options?.includeSeaLanes !== false;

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

  // 1. Collect all existing directly-connected settlement pairs AND existing land-route segments
  const existingPairs = new Set<string>();
  const selectedLandSegments: Array<[Vec2, Vec2]> = [];
  const nodeById = new Map<string, SettlementEntity>();
  for (let i = 0; i < nodes.length; i += 1) {
    nodeById.set(nodes[i].id, nodes[i]);
  }
  const endpointSnapTolSq = 28 * 28;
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

  for (const route of doc.layers.routes) {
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

    if (route.kind === 'road' || route.kind === 'railway') {
      const pA =
        (aId ? nodeById.get(aId)?.position : undefined) ??
        (route.waypoints.length >= 2 ? route.waypoints[0] : undefined);
      const pB =
        (bId ? nodeById.get(bId)?.position : undefined) ??
        (route.waypoints.length >= 2
          ? route.waypoints[route.waypoints.length - 1]
          : undefined);
      if (pA && pB && !pointsNearlyEqual(pA, pB, 1e-6)) {
        selectedLandSegments.push([pA, pB]);
      }
    }
  }

  const crossesAnyLandSegment = (u: number, v: number): boolean => {
    const pu = nodes[u].position;
    const pv = nodes[v].position;
    for (let s = 0; s < selectedLandSegments.length; s += 1) {
      const [sa, sb] = selectedLandSegments[s];
      if (segmentsStrictlyIntersect(pu, pv, sa, sb)) {
        return true;
      }
    }
    return false;
  };

  // 2. Inspect terrain availability and per-node province + landmass membership
  const { terrain, landCellCount, landComponentByCell } =
    buildPathfindingTerrainFromScene(scene);
  const hasUsableLandTerrain =
    !doc.view.backdrop && scene.landmasses.length > 0 && landCellCount > 20;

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

  // 3. Kruskal's Minimum Spanning Tree across all settlements
  const dsu = new DisjointSet(nodes.length);
  const selectedPairKeys = new Set<string>();
  const selectedEdges: Array<{ u: number; v: number; forceSea: boolean }> = [];

  for (let i = 0; i < allPairs.length; i += 1) {
    const edge = allPairs[i];
    if (dsu.union(edge.u, edge.v)) {
      const pk = makeSettlementPairKey(nodes[edge.u].id, nodes[edge.v].id);
      selectedPairKeys.add(pk);
      const forceSea = hasUsableLandTerrain && !edge.sameLandmass;
      selectedEdges.push({
        u: edge.u,
        v: edge.v,
        forceSea,
      });
      if (!forceSea) {
        selectedLandSegments.push([nodes[edge.u].position, nodes[edge.v].position]);
      }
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
      if (crossesAnyLandSegment(edge.u, edge.v)) continue;

      selectedPairKeys.add(pk);
      selectedEdges.push({ u: edge.u, v: edge.v, forceSea: false });
      selectedLandSegments.push([nodes[edge.u].position, nodes[edge.v].position]);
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
        if (crossesAnyLandSegment(edge.u, edge.v)) continue;

        selectedPairKeys.add(pk);
        selectedEdges.push({ u: edge.u, v: edge.v, forceSea: false });
        selectedLandSegments.push([nodes[edge.u].position, nodes[edge.v].position]);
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
        selectedEdges.push({ u: pe.u, v: pe.v, forceSea: true });
        portDegree.set(pe.u, (portDegree.get(pe.u) ?? 0) + 1);
        portDegree.set(pe.v, (portDegree.get(pe.v) ?? 0) + 1);
        addedSea += 1;
      }
    }
  }

  // 6. Deduplicate against existing routes & synthesize waypoints
  const plannedPairs = new Set<string>();
  const routesToCreate: RouteCreateInput[] = [];
  let skippedExistingPairs = 0;
  let routeSeq = doc.layers.routes.length + 1;

  for (let i = 0; i < selectedEdges.length; i += 1) {
    const { u, v, forceSea } = selectedEdges[i];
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
    let kind: RouteKind = forceSea ? 'sea_lane' : 'road';
    let waypoints: Vec2[] | null = null;

    if (hasUsableLandTerrain) {
      if (forceSea) {
        if (!includeSeaLanes) continue;
        waypoints = findTerrainPath(terrain, from.position, to.position, 'sea_lane', {
          allowFallback: false,
        });
        if (!waypoints || waypoints.length < 2) {
          continue;
        }
      } else {
        waypoints = findTerrainPath(terrain, from.position, to.position, 'road', {
          allowFallback: false,
        });
        if (!waypoints || waypoints.length < 2) {
          if (includeSeaLanes) {
            const sea = findTerrainPath(terrain, from.position, to.position, 'sea_lane', {
              allowFallback: false,
            });
            if (sea && sea.length >= 2) {
              kind = 'sea_lane';
              waypoints = sea;
            }
          }
        }
        if (!waypoints || waypoints.length < 2) {
          waypoints = findTerrainPath(terrain, from.position, to.position, 'road', {
            allowFallback: true,
          });
        }
      }

      if (waypoints && waypoints.length === 2) {
        waypoints = buildGentleBackdropWaypoints(
          from.position,
          to.position,
          width,
          height,
          pairHash,
          kind === 'sea_lane',
        );
      }
    } else {
      if (forceSea && !includeSeaLanes) continue;
      waypoints = buildGentleBackdropWaypoints(
        from.position,
        to.position,
        width,
        height,
        pairHash,
        kind === 'sea_lane',
      );
    }

    if (!waypoints || waypoints.length < 2) continue;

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
