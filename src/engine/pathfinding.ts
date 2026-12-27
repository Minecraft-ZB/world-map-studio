import { readShores } from './reconstruction/shores';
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
  ExtensionMap,
  MapDocumentV1,
  RoadDensityTier,
  RouteCreateInput,
  RouteEntity,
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
  stripClosingDuplicate,
  scaleUnitToMeters,
} from './geometry';
import { bayNavigation, buildTerrainGraph, gradeCost } from './terrainGraph';
import { normalizedElevationToMeters } from './world/contoursAndBathymetry';
import { MinHeap } from './heap';
import { generateRouteName, generateSettlementName } from './names';
import { createPrng } from './prng';

export interface PathfindingTerrain {
  metersPerUnit?: number;
  rivers?: Readonly<RenderScene['rivers']>;
  mesh: MeshData;
  elevation: Float64Array;
  isLand: Uint8Array;
  isLake: Uint8Array;
  isShallow: Uint8Array;
  biomes: readonly BiomeId[];
  seaLevel: number;
  /** Optional smoothed landmass coastline polygons (open rings) for bay-cut & sea-lane guards. */
  landPolygons?: readonly Vec2[][];
  /** Optional procedural + custom lake polygons (open rings) for strict lake avoidance. */
  lakePolygons?: readonly Vec2[][];
}

export interface ForbiddenRouteCorridor {
  smoothed: readonly Vec2[];
  bbox: BBox;
  sharedAnchors: readonly Vec2[];
}

export interface FindTerrainPathOptions {
  allowFallback?: boolean;
  /** Optional set of interior Voronoi cell IDs to penalize heavily (e.g. crossing avoidance). */
  avoidCells?: ReadonlySet<number>;
  /** Extra distance multiplier added when stepping onto an avoided cell (default 35). */
  avoidPenalty?: number;
  /** When true, cells in `avoidCells` are strictly impassable (Infinity) in strict pass. */
  hardAvoidCells?: boolean;
  /** Optional existing route corridors whose interior segments Voronoi edges may not cross. */
  forbiddenRoutes?: readonly ForbiddenRouteCorridor[];
  /** Optional O(1) spatial-grid edge crossing predicate used during A* expansion. */
  forbiddenEdgeCheck?: (a: Vec2, b: Vec2, checkTargetProximityPt?: Vec2) => boolean;
  /** Optional set of Voronoi cells along previously built trunks for 0.28x trunk-sharing cost discount. */
  preferredCorridorCells?: ReadonlySet<number>;
  /** Cost multiplier (< 1) applied on `preferredCorridorCells` (default 0.28). */
  corridorDiscount?: number;
  /** Skip Chaikin smoothing (useful when retrying around tight crossing/coastal corridors). */
  skipChaikin?: boolean;
}

/**
 * Pure engine-side centripetal Catmull-Rom (`alpha = 0.5`) matching `smoothRoutePolyline`
 * in `src/renderer/drawRoutes.ts` bit-for-bit, keeping zero cross-layer imports.
 */
export function smoothCentripetalPolyline(
  points: readonly Vec2[],
  subdivisions = 4,
): Vec2[] {
  if (points.length <= 2) {
    return points.map((p) => [p[0], p[1]] as Vec2);
  }

  const clean: Vec2[] = [[points[0][0], points[0][1]]];
  for (let i = 1; i < points.length; i += 1) {
    const prev = clean[clean.length - 1];
    const cur = points[i];
    if (Math.hypot(cur[0] - prev[0], cur[1] - prev[1]) > 1e-6) {
      clean.push([cur[0], cur[1]]);
    }
  }
  const origLast = points[points.length - 1];
  if (clean.length === 1) {
    return [
      [points[0][0], points[0][1]],
      [origLast[0], origLast[1]],
    ];
  }
  clean[clean.length - 1] = [origLast[0], origLast[1]];
  if (clean.length <= 2) {
    return clean;
  }

  const out: Vec2[] = [[clean[0][0], clean[0][1]]];
  const n = clean.length;
  const steps = Math.max(2, Math.min(8, subdivisions));
  const EPS_DT = 1e-4;

  const knotStep = (a: Vec2, b: Vec2): number =>
    Math.max(EPS_DT, Math.sqrt(Math.hypot(b[0] - a[0], b[1] - a[1])));

  for (let i = 0; i < n - 1; i += 1) {
    const p1 = clean[i];
    const p2 = clean[i + 1];
    const p0: Vec2 =
      i > 0 ? clean[i - 1] : [2 * p1[0] - p2[0], 2 * p1[1] - p2[1]];
    const p3: Vec2 =
      i + 2 < n ? clean[i + 2] : [2 * p2[0] - p1[0], 2 * p2[1] - p1[1]];

    const t0 = 0;
    const t1 = t0 + knotStep(p0, p1);
    const t2 = t1 + knotStep(p1, p2);
    const t3 = t2 + knotStep(p2, p3);

    const inv10 = 1 / (t1 - t0);
    const inv21 = 1 / (t2 - t1);
    const inv32 = 1 / (t3 - t2);
    const inv20 = 1 / (t2 - t0);
    const inv31 = 1 / (t3 - t1);

    for (let s = 1; s <= steps; s += 1) {
      if (s === steps) {
        out.push([p2[0], p2[1]]);
        continue;
      }
      const t = t1 + (t2 - t1) * (s / steps);

      const a1x = ((t1 - t) * p0[0] + (t - t0) * p1[0]) * inv10;
      const a1y = ((t1 - t) * p0[1] + (t - t0) * p1[1]) * inv10;
      const a2x = ((t2 - t) * p1[0] + (t - t1) * p2[0]) * inv21;
      const a2y = ((t2 - t) * p1[1] + (t - t1) * p2[1]) * inv21;
      const a3x = ((t3 - t) * p2[0] + (t - t2) * p3[0]) * inv32;
      const a3y = ((t3 - t) * p2[1] + (t - t2) * p3[1]) * inv32;

      const b1x = ((t2 - t) * a1x + (t - t0) * a2x) * inv20;
      const b1y = ((t2 - t) * a1y + (t - t0) * a2y) * inv20;
      const b2x = ((t3 - t) * a2x + (t - t1) * a3x) * inv31;
      const b2y = ((t3 - t) * a2y + (t - t1) * a3y) * inv31;

      const cx = ((t2 - t) * b1x + (t - t1) * b2x) * inv21;
      const cy = ((t2 - t) * b1y + (t - t1) * b2y) * inv21;

      if (Number.isFinite(cx) && Number.isFinite(cy)) {
        out.push([cx, cy]);
      }
    }
  }

  out[out.length - 1] = [origLast[0], origLast[1]];
  return out;
}

/**
 * Computes the exact elevated parabolic air-lane arc polyline matching
 * `buildAirLaneGeometry(waypoints).airArc` in `src/renderer/drawRoutes.ts`.
 */
export function computeAirLaneArcPolyline(waypoints: readonly Vec2[]): Vec2[] {
  if (waypoints.length < 2) {
    return waypoints.map((p) => [p[0], p[1]] as Vec2);
  }
  const start = waypoints[0];
  const end = waypoints[waypoints.length - 1];
  const chordDx = end[0] - start[0];
  const chordDy = end[1] - start[1];
  const chordLen = Math.hypot(chordDx, chordDy);

  let maxDeviation = 0;
  if (waypoints.length > 2 && chordLen > 1e-4) {
    for (let i = 1; i < waypoints.length - 1; i += 1) {
      const px = waypoints[i][0] - start[0];
      const py = waypoints[i][1] - start[1];
      const cross = Math.abs(px * chordDy - py * chordDx) / chordLen;
      if (cross > maxDeviation) maxDeviation = cross;
    }
  }

  if (waypoints.length === 2 || maxDeviation < Math.max(4, chordLen * 0.025)) {
    const airArc: Vec2[] = [];
    for (let i = 0; i < waypoints.length - 1; i += 1) {
      const a = waypoints[i];
      const b = waypoints[i + 1];
      const segLen = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const lift = Math.min(72, Math.max(16, segLen * 0.17));
      const mx = (a[0] + b[0]) * 0.5;
      const my = (a[1] + b[1]) * 0.5 - lift;
      const steps = 14;
      for (let s = 0; s < steps; s += 1) {
        const t = s / steps;
        const omt = 1 - t;
        airArc.push([
          omt * omt * a[0] + 2 * omt * t * mx + t * t * b[0],
          omt * omt * a[1] + 2 * omt * t * my + t * t * b[1],
        ]);
      }
    }
    airArc.push([end[0], end[1]]);
    return airArc;
  }

  return smoothCentripetalPolyline(waypoints, 4);
}

/* -------------------------------------------------------------------------- */
/* Coastal & Lakeshore Polygon Envelope Helpers                               */
/* -------------------------------------------------------------------------- */

function openPolygonRing(ring: readonly Vec2[]): Vec2[] {
  return stripClosingDuplicate(ring);
}

function pointInBBox(pt: Vec2, bb: BBox, pad = 0): boolean {
  return (
    pt[0] >= bb[0] - pad &&
    pt[0] <= bb[2] + pad &&
    pt[1] >= bb[1] - pad &&
    pt[1] <= bb[3] + pad
  );
}

function closestPointOnPolygonBoundary(
  pt: Vec2,
  ring: readonly Vec2[],
): { point: Vec2; dist: number; edgeA: Vec2; edgeB: Vec2 } {
  let bestDist = Infinity;
  let bestPt: Vec2 = [pt[0], pt[1]];
  let bestA: Vec2 = ring[0] ?? [pt[0], pt[1]];
  let bestB: Vec2 = ring[1] ?? bestA;
  const n = ring.length;

  for (let i = 0; i < n; i += 1) {
    const a = ring[i];
    const b = ring[(i + 1) % n];
    const vx = b[0] - a[0];
    const vy = b[1] - a[1];
    const lenSq = vx * vx + vy * vy;
    let qx = a[0];
    let qy = a[1];
    if (lenSq > 1e-12) {
      const t = clamp(((pt[0] - a[0]) * vx + (pt[1] - a[1]) * vy) / lenSq, 0, 1);
      qx = a[0] + t * vx;
      qy = a[1] + t * vy;
    }
    const d = Math.hypot(pt[0] - qx, pt[1] - qy);
    if (d < bestDist) {
      bestDist = d;
      bestPt = [qx, qy];
      bestA = a;
      bestB = b;
    }
  }

  return { point: bestPt, dist: bestDist, edgeA: bestA, edgeB: bestB };
}

function isPointInAnyPolygon(
  pt: Vec2,
  polys: readonly Vec2[][],
  bboxes: readonly BBox[],
): number {
  for (let i = 0; i < polys.length; i += 1) {
    if (!pointInBBox(pt, bboxes[i])) continue;
    if (pointInPolygon(pt, polys[i])) return i;
  }
  return -1;
}

function minBoundaryDistanceToPolygons(
  pt: Vec2,
  polys: readonly Vec2[][],
  bboxes: readonly BBox[],
): { polyIdx: number; dist: number; point: Vec2; edgeA: Vec2; edgeB: Vec2 } {
  let bestPolyIdx = -1;
  let bestDist = Infinity;
  let bestPt: Vec2 = [pt[0], pt[1]];
  let bestA: Vec2 = [pt[0], pt[1]];
  let bestB: Vec2 = [pt[0], pt[1]];

  for (let i = 0; i < polys.length; i += 1) {
    const bb = bboxes[i];
    const dx = pt[0] < bb[0] ? bb[0] - pt[0] : pt[0] > bb[2] ? pt[0] - bb[2] : 0;
    const dy = pt[1] < bb[1] ? bb[1] - pt[1] : pt[1] > bb[3] ? pt[1] - bb[3] : 0;
    if (Math.hypot(dx, dy) >= bestDist) continue;
    const hit = closestPointOnPolygonBoundary(pt, polys[i]);
    if (hit.dist < bestDist) {
      bestDist = hit.dist;
      bestPolyIdx = i;
      bestPt = hit.point;
      bestA = hit.edgeA;
      bestB = hit.edgeB;
    }
  }
  return { polyIdx: bestPolyIdx, dist: bestDist, point: bestPt, edgeA: bestA, edgeB: bestB };
}

function segmentEntersAnyPolygon(
  a: Vec2,
  b: Vec2,
  polys: readonly Vec2[][],
  bboxes: readonly BBox[],
): boolean {
  const segMinX = a[0] < b[0] ? a[0] : b[0];
  const segMaxX = a[0] > b[0] ? a[0] : b[0];
  const segMinY = a[1] < b[1] ? a[1] : b[1];
  const segMaxY = a[1] > b[1] ? a[1] : b[1];

  for (let p = 0; p < polys.length; p += 1) {
    const bb = bboxes[p];
    if (segMaxX < bb[0] || segMinX > bb[2] || segMaxY < bb[1] || segMinY > bb[3]) {
      continue;
    }
    const poly = polys[p];
    for (const t of [0.25, 0.5, 0.75]) {
      const mx = a[0] + (b[0] - a[0]) * t;
      const my = a[1] + (b[1] - a[1]) * t;
      if (pointInPolygon([mx, my], poly)) return true;
    }
    const n = poly.length;
    for (let i = 0; i < n; i += 1) {
      if (segmentsStrictlyIntersect(a, b, poly[i], poly[(i + 1) % n])) {
        return true;
      }
    }
  }
  return false;
}

function samplePolylineFixedStep(
  pts: readonly Vec2[],
  stepUnits: number,
  endpointTrimUnits: number,
): Array<{ point: Vec2; along: number }> {
  let total = 0;
  for (let i = 1; i < pts.length; i += 1) {
    total += dist(pts[i - 1], pts[i]);
  }
  if (total <= endpointTrimUnits * 2 + 1) return [];

  const samples: Array<{ point: Vec2; along: number }> = [];
  let acc = 0;
  let nextTarget = endpointTrimUnits;
  const maxTarget = total - endpointTrimUnits;

  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1];
    const b = pts[i];
    const segLen = dist(a, b);
    if (segLen < 1e-6) continue;
    while (nextTarget <= acc + segLen && nextTarget <= maxTarget) {
      const t = (nextTarget - acc) / segLen;
      samples.push({
        point: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t],
        along: nextTarget,
      });
      nextTarget += stepUnits;
    }
    acc += segLen;
  }
  return samples;
}

function computePolygonCentroidApprox(ring: readonly Vec2[]): Vec2 {
  if (ring.length === 0) return [0, 0];
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < ring.length; i += 1) {
    sx += ring[i][0];
    sy += ring[i][1];
  }
  return [sx / ring.length, sy / ring.length];
}

function pullPointToSafeLand(
  pt: Vec2,
  violation: { kind: 'lake'; polyIdx: number } | { kind: 'ocean' },
  terrain: PathfindingTerrain,
  landPolys: readonly Vec2[][],
  landBBoxes: readonly BBox[],
  lakePolys: readonly Vec2[][],
  lakeBBoxes: readonly BBox[],
): Vec2 | null {
  const w = terrain.mesh.width;
  const h = terrain.mesh.height;

  const isSafe = (cand: Vec2, requireLakeMargin = 3.0): boolean => {
    if (cand[0] < 2 || cand[0] > w - 2 || cand[1] < 2 || cand[1] > h - 2) {
      return false;
    }
    if (lakePolys.length > 0) {
      if (isPointInAnyPolygon(cand, lakePolys, lakeBBoxes) >= 0) return false;
      if (requireLakeMargin > 0) {
        const lakeHit = minBoundaryDistanceToPolygons(cand, lakePolys, lakeBBoxes);
        if (lakeHit.dist < requireLakeMargin) return false;
      }
    }
    if (landPolys.length > 0) {
      if (isPointInAnyPolygon(cand, landPolys, landBBoxes) < 0) return false;
    }
    return true;
  };

  if (violation.kind === 'lake') {
    const poly = lakePolys[violation.polyIdx];
    const hit = closestPointOnPolygonBoundary(pt, poly);
    const ex = hit.edgeB[0] - hit.edgeA[0];
    const ey = hit.edgeB[1] - hit.edgeA[1];
    const eLen = Math.hypot(ex, ey);
    const dirs: Vec2[] = [];
    if (eLen > 1e-5) {
      const n1: Vec2 = [-ey / eLen, ex / eLen];
      const n2: Vec2 = [ey / eLen, -ex / eLen];
      if (!pointInPolygon([hit.point[0] + n1[0] * 2, hit.point[1] + n1[1] * 2], poly)) {
        dirs.push(n1);
      }
      if (!pointInPolygon([hit.point[0] + n2[0] * 2, hit.point[1] + n2[1] * 2], poly)) {
        dirs.push(n2);
      }
    }
    const c = computePolygonCentroidApprox(poly);
    const rx = hit.point[0] - c[0];
    const ry = hit.point[1] - c[1];
    const rLen = Math.hypot(rx, ry);
    if (rLen > 1e-4) dirs.push([rx / rLen, ry / rLen]);

    for (const dir of dirs) {
      for (const offset of [7, 13, 21, 32, 46]) {
        const cand: Vec2 = [
          clamp(hit.point[0] + dir[0] * offset, 3, w - 3),
          clamp(hit.point[1] + dir[1] * offset, 3, h - 3),
        ];
        if (isSafe(cand, 3.0)) return cand;
      }
    }
    for (const dir of dirs) {
      for (const offset of [4, 10, 18, 28]) {
        const cand: Vec2 = [
          clamp(hit.point[0] + dir[0] * offset, 3, w - 3),
          clamp(hit.point[1] + dir[1] * offset, 3, h - 3),
        ];
        if (isSafe(cand, 0)) return cand;
      }
    }
  } else {
    // Ocean / bay dip: pull perpendicularly inward into nearest landmass polygon
    const hit = minBoundaryDistanceToPolygons(pt, landPolys, landBBoxes);
    if (hit.polyIdx >= 0) {
      const poly = landPolys[hit.polyIdx];
      const ex = hit.edgeB[0] - hit.edgeA[0];
      const ey = hit.edgeB[1] - hit.edgeA[1];
      const eLen = Math.hypot(ex, ey);
      const dirs: Vec2[] = [];
      if (eLen > 1e-5) {
        const n1: Vec2 = [-ey / eLen, ex / eLen];
        const n2: Vec2 = [ey / eLen, -ex / eLen];
        if (pointInPolygon([hit.point[0] + n1[0] * 2.5, hit.point[1] + n1[1] * 2.5], poly)) {
          dirs.push(n1);
        }
        if (pointInPolygon([hit.point[0] + n2[0] * 2.5, hit.point[1] + n2[1] * 2.5], poly)) {
          dirs.push(n2);
        }
      }
      const dx = hit.point[0] - pt[0];
      const dy = hit.point[1] - pt[1];
      const dLen = Math.hypot(dx, dy);
      if (dLen > 1e-4) dirs.push([dx / dLen, dy / dLen]);

      for (const dir of dirs) {
        for (const offset of [6, 12, 20, 30, 42]) {
          const cand: Vec2 = [
            clamp(hit.point[0] + dir[0] * offset, 3, w - 3),
            clamp(hit.point[1] + dir[1] * offset, 3, h - 3),
          ];
          if (isSafe(cand, 2.0)) return cand;
        }
      }
      for (const dir of dirs) {
        for (const offset of [3, 8, 15]) {
          const cand: Vec2 = [
            clamp(hit.point[0] + dir[0] * offset, 3, w - 3),
            clamp(hit.point[1] + dir[1] * offset, 3, h - 3),
          ];
          if (isSafe(cand, 0)) return cand;
        }
      }
    }
  }

  // Fallback: nearest safe land Voronoi cell center within 2 hops
  const nearCid = terrain.mesh.findCell(pt[0], pt[1]);
  if (nearCid >= 0) {
    const visited = new Set<number>([nearCid]);
    let frontier = [nearCid];
    let bestCand: Vec2 | null = null;
    let bestD = Infinity;
    for (let hop = 0; hop <= 2 && frontier.length > 0; hop += 1) {
      const nextFrontier: number[] = [];
      for (const cid of frontier) {
        if (terrain.isLand[cid] === 1 && terrain.isLake[cid] === 0) {
          const cand: Vec2 = [terrain.mesh.points[cid * 2], terrain.mesh.points[cid * 2 + 1]];
          if (isSafe(cand, 0)) {
            const d = dist(pt, cand);
            if (d < bestD) {
              bestD = d;
              bestCand = cand;
            }
          }
        }
        for (const nb of terrain.mesh.cellNeighbors[cid]) {
          if (!visited.has(nb)) {
            visited.add(nb);
            nextFrontier.push(nb);
          }
        }
      }
      if (bestCand) return bestCand;
      frontier = nextFrontier;
    }
  }
  return null;
}

function pullPointToOpenSea(
  pt: Vec2,
  polyIdx: number,
  terrain: PathfindingTerrain,
  landPolys: readonly Vec2[][],
  landBBoxes: readonly BBox[],
): Vec2 | null {
  const w = terrain.mesh.width;
  const h = terrain.mesh.height;
  const poly = landPolys[polyIdx];
  const hit = closestPointOnPolygonBoundary(pt, poly);

  const isOceanSafe = (cand: Vec2): boolean => {
    if (cand[0] < 2 || cand[0] > w - 2 || cand[1] < 2 || cand[1] > h - 2) return false;
    if (isPointInAnyPolygon(cand, landPolys, landBBoxes) >= 0) return false;
    return true;
  };

  const ex = hit.edgeB[0] - hit.edgeA[0];
  const ey = hit.edgeB[1] - hit.edgeA[1];
  const eLen = Math.hypot(ex, ey);
  const dirs: Vec2[] = [];
  if (eLen > 1e-5) {
    const n1: Vec2 = [-ey / eLen, ex / eLen];
    const n2: Vec2 = [ey / eLen, -ex / eLen];
    if (!pointInPolygon([hit.point[0] + n1[0] * 2.5, hit.point[1] + n1[1] * 2.5], poly)) {
      dirs.push(n1);
    }
    if (!pointInPolygon([hit.point[0] + n2[0] * 2.5, hit.point[1] + n2[1] * 2.5], poly)) {
      dirs.push(n2);
    }
  }
  const dx = hit.point[0] - pt[0];
  const dy = hit.point[1] - pt[1];
  const dLen = Math.hypot(dx, dy);
  if (dLen > 1e-4) dirs.push([dx / dLen, dy / dLen]);

  for (const dir of dirs) {
    for (const offset of [8, 16, 26, 38, 52]) {
      const cand: Vec2 = [
        clamp(hit.point[0] + dir[0] * offset, 3, w - 3),
        clamp(hit.point[1] + dir[1] * offset, 3, h - 3),
      ];
      if (isOceanSafe(cand)) return cand;
    }
  }

  // Fallback: nearest ocean Voronoi cell center
  const nearCid = terrain.mesh.findCell(pt[0], pt[1]);
  if (nearCid >= 0) {
    const visited = new Set<number>([nearCid]);
    let frontier = [nearCid];
    let bestCand: Vec2 | null = null;
    let bestD = Infinity;
    for (let hop = 0; hop <= 2 && frontier.length > 0; hop += 1) {
      const nextFrontier: number[] = [];
      for (const cid of frontier) {
        if (terrain.isLand[cid] === 0 && terrain.isLake[cid] === 0) {
          const cand: Vec2 = [terrain.mesh.points[cid * 2], terrain.mesh.points[cid * 2 + 1]];
          if (isOceanSafe(cand)) {
            const d = dist(pt, cand);
            if (d < bestD) {
              bestD = d;
              bestCand = cand;
            }
          }
        }
        for (const nb of terrain.mesh.cellNeighbors[cid]) {
          if (!visited.has(nb)) {
            visited.add(nb);
            nextFrontier.push(nb);
          }
        }
      }
      if (bestCand) return bestCand;
      frontier = nextFrontier;
    }
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* WeakMap-Cached Per-Terrain Spatial Acceleration Masks & Polygon Grids      */
/* -------------------------------------------------------------------------- */

interface IndexedPolyEdge {
  readonly ax: number;
  readonly ay: number;
  readonly bx: number;
  readonly by: number;
}

interface IndexedPolygon {
  readonly ring: readonly Vec2[];
  readonly bbox: BBox;
  readonly yMin: number;
  readonly yRows: ReadonlyArray<readonly IndexedPolyEdge[]>;
}

interface CoastGridEdge {
  readonly polyIdx: number;
  readonly a: Vec2;
  readonly b: Vec2;
}

const POLY_Y_STRIP = 32;
const COAST_GRID_CELL = 64;

function buildIndexedPolygon(ring: readonly Vec2[]): IndexedPolygon {
  const bbox = computeBBox(ring);
  const yMin = bbox[1];
  const rowCount = Math.max(1, Math.floor((bbox[3] - yMin) / POLY_Y_STRIP) + 1);
  const yRows: IndexedPolyEdge[][] = Array.from({ length: rowCount }, () => []);
  const n = ring.length;
  for (let i = 0; i < n; i += 1) {
    const a = ring[i];
    const b = ring[(i + 1) % n];
    if (a[1] === b[1]) continue;
    const edge: IndexedPolyEdge = { ax: a[0], ay: a[1], bx: b[0], by: b[1] };
    const r0 = Math.max(0, Math.floor((Math.min(a[1], b[1]) - yMin) / POLY_Y_STRIP));
    const r1 = Math.min(rowCount - 1, Math.floor((Math.max(a[1], b[1]) - yMin) / POLY_Y_STRIP));
    for (let r = r0; r <= r1; r += 1) {
      yRows[r].push(edge);
    }
  }
  return { ring, bbox, yMin, yRows };
}

function pointInIndexedPolygon(pt: Vec2, ip: IndexedPolygon): boolean {
  const px = pt[0];
  const py = pt[1];
  const bb = ip.bbox;
  if (px < bb[0] || px > bb[2] || py < bb[1] || py > bb[3]) return false;
  const rowIdx = Math.floor((py - ip.yMin) / POLY_Y_STRIP);
  if (rowIdx < 0 || rowIdx >= ip.yRows.length) return false;
  const row = ip.yRows[rowIdx];
  let inside = false;
  for (let i = 0; i < row.length; i += 1) {
    const e = row[i];
    if (
      (e.ay > py) !== (e.by > py) &&
      px < ((e.bx - e.ax) * (py - e.ay)) / (e.by - e.ay) + e.ax
    ) {
      inside = !inside;
    }
  }
  return inside;
}

function pointInAnyIndexedPolygon(
  pt: Vec2,
  polys: readonly IndexedPolygon[],
): number {
  for (let i = 0; i < polys.length; i += 1) {
    if (pointInIndexedPolygon(pt, polys[i])) return i;
  }
  return -1;
}

function coastGridKey(gx: number, gy: number): number {
  return (gx + 2048) * 8192 + (gy + 2048);
}

function buildPolygonEdgeGrid(
  polys: readonly Vec2[][],
): Map<number, CoastGridEdge[]> {
  const grid = new Map<number, CoastGridEdge[]>();
  for (let p = 0; p < polys.length; p += 1) {
    const ring = polys[p];
    const n = ring.length;
    for (let i = 0; i < n; i += 1) {
      const a = ring[i];
      const b = ring[(i + 1) % n];
      const entry: CoastGridEdge = { polyIdx: p, a, b };
      const gx0 = Math.floor(Math.min(a[0], b[0]) / COAST_GRID_CELL);
      const gx1 = Math.floor(Math.max(a[0], b[0]) / COAST_GRID_CELL);
      const gy0 = Math.floor(Math.min(a[1], b[1]) / COAST_GRID_CELL);
      const gy1 = Math.floor(Math.max(a[1], b[1]) / COAST_GRID_CELL);
      for (let gx = gx0; gx <= gx1; gx += 1) {
        for (let gy = gy0; gy <= gy1; gy += 1) {
          const k = coastGridKey(gx, gy);
          const bucket = grid.get(k);
          if (bucket) bucket.push(entry);
          else grid.set(k, [entry]);
        }
      }
    }
  }
  return grid;
}

function isBoundaryWithinRadius(
  pt: Vec2,
  grid: ReadonlyMap<number, CoastGridEdge[]>,
  maxDist: number,
  polyIdxFilter = -1,
): boolean {
  const px = pt[0];
  const py = pt[1];
  const maxDistSq = maxDist * maxDist;
  const gx0 = Math.floor((px - maxDist) / COAST_GRID_CELL);
  const gx1 = Math.floor((px + maxDist) / COAST_GRID_CELL);
  const gy0 = Math.floor((py - maxDist) / COAST_GRID_CELL);
  const gy1 = Math.floor((py + maxDist) / COAST_GRID_CELL);

  for (let gx = gx0; gx <= gx1; gx += 1) {
    for (let gy = gy0; gy <= gy1; gy += 1) {
      const bucket = grid.get(coastGridKey(gx, gy));
      if (!bucket) continue;
      for (let k = 0; k < bucket.length; k += 1) {
        const e = bucket[k];
        if (polyIdxFilter >= 0 && e.polyIdx !== polyIdxFilter) continue;
        const a = e.a;
        const b = e.b;
        const vx = b[0] - a[0];
        const vy = b[1] - a[1];
        const lenSq = vx * vx + vy * vy;
        let qx = a[0];
        let qy = a[1];
        if (lenSq > 1e-12) {
          const t = clamp(((px - a[0]) * vx + (py - a[1]) * vy) / lenSq, 0, 1);
          qx = a[0] + t * vx;
          qy = a[1] + t * vy;
        }
        const dx = px - qx;
        const dy = py - qy;
        if (dx * dx + dy * dy <= maxDistSq) {
          return true;
        }
      }
    }
  }
  return false;
}

interface TerrainSpatialCache {
  readonly landPolys: readonly Vec2[][];
  readonly landBBoxes: readonly BBox[];
  readonly indexedLandPolys: readonly IndexedPolygon[];
  readonly landEdgeGrid: Map<number, CoastGridEdge[]>;
  readonly lakePolys: readonly Vec2[][];
  readonly lakeBBoxes: readonly BBox[];
  readonly indexedLakePolys: readonly IndexedPolygon[];
  readonly coastalLandMask: Uint8Array;
  readonly isSafeInteriorLandCell: Uint8Array;
  readonly coastalOceanMask: Uint8Array;
  readonly isDeepOpenOceanCell: Uint8Array;
  /** Memoized per-Voronoi-edge (lo*65536+hi) bay/lake/headland clearance flags. */
  readonly landEdgeBayCutCache: Map<number, boolean>;
  readonly landEdgeLakeCutCache: Map<number, boolean>;
  readonly seaEdgeHeadlandCutCache: Map<number, boolean>;
}

const terrainSpatialCacheMap = new WeakMap<PathfindingTerrain, TerrainSpatialCache>();

function getTerrainSpatialCache(terrain: PathfindingTerrain): TerrainSpatialCache {
  const existing = terrainSpatialCacheMap.get(terrain);
  if (existing) return existing;

  const { mesh, isLand, isLake } = terrain;
  const n = mesh.cellCount;
  const landPolys = terrain.landPolygons ?? [];
  const lakePolys = terrain.lakePolygons ?? [];
  const indexedLandPolys = landPolys.map((p) => buildIndexedPolygon(p));
  const indexedLakePolys = lakePolys.map((p) => buildIndexedPolygon(p));
  const landBBoxes = indexedLandPolys.map((ip) => ip.bbox);
  const lakeBBoxes = indexedLakePolys.map((ip) => ip.bbox);
  const landEdgeGrid = buildPolygonEdgeGrid(landPolys);

  const coastalLandMask = new Uint8Array(n);
  const isSafeInteriorLandCell = new Uint8Array(n);
  const coastalOceanMask = new Uint8Array(n);
  const isDeepOpenOceanCell = new Uint8Array(n);

  const hasLakes = lakeBBoxes.length > 0;

  for (let i = 0; i < n; i += 1) {
    const nbs = mesh.cellNeighbors[i];
    if (isLand[i] === 1 && isLake[i] === 0) {
      let touchesNonLand = false;
      for (let j = 0; j < nbs.length; j += 1) {
        const nb = nbs[j];
        if (isLand[nb] === 0 || isLake[nb] === 1) {
          touchesNonLand = true;
          break;
        }
      }
      if (touchesNonLand) {
        coastalLandMask[i] = 1;
      } else {
        // Interior land cell surrounded on all sides by dry land: O(1) safe unless its cell bbox overlaps a lake bbox
        let nearLake = false;
        if (hasLakes) {
          const cPoly = mesh.cellPolygons[i];
          if (cPoly && cPoly.length > 0) {
            const cbb = computeBBox(cPoly);
            for (let l = 0; l < lakeBBoxes.length; l += 1) {
              const lb = lakeBBoxes[l];
              if (
                cbb[2] + 2 >= lb[0] &&
                cbb[0] - 2 <= lb[2] &&
                cbb[3] + 2 >= lb[1] &&
                cbb[1] - 2 <= lb[3]
              ) {
                nearLake = true;
                break;
              }
            }
          } else {
            nearLake = true;
          }
        }
        if (!nearLake) {
          isSafeInteriorLandCell[i] = 1;
        }
      }
    } else if (isLand[i] === 0 && isLake[i] === 0) {
      let touchesLand = false;
      for (let j = 0; j < nbs.length; j += 1) {
        const nb = nbs[j];
        if (isLand[nb] === 1 || isLake[nb] === 1) {
          touchesLand = true;
          break;
        }
      }
      if (touchesLand) {
        coastalOceanMask[i] = 1;
      } else {
        isDeepOpenOceanCell[i] = 1;
      }
    }
  }

  const built: TerrainSpatialCache = {
    landPolys,
    landBBoxes,
    indexedLandPolys,
    landEdgeGrid,
    lakePolys,
    lakeBBoxes,
    indexedLakePolys,
    coastalLandMask,
    isSafeInteriorLandCell,
    coastalOceanMask,
    isDeepOpenOceanCell,
    landEdgeBayCutCache: new Map<number, boolean>(),
    landEdgeLakeCutCache: new Map<number, boolean>(),
    seaEdgeHeadlandCutCache: new Map<number, boolean>(),
  };
  terrainSpatialCacheMap.set(terrain, built);
  return built;
}

/**
 * Verifies and pulls back any post-smooth (`smoothCentripetalPolyline`) overland
 * route samples that dip into open ocean/bays or custom/procedural lakes.
 */
export function pullbackOverlandWaypoints(
  waypoints: readonly Vec2[],
  terrain: PathfindingTerrain,
): { waypoints: Vec2[]; violations: number } {
  const spatial = getTerrainSpatialCache(terrain);
  const {
    landPolys,
    landBBoxes,
    indexedLandPolys,
    landEdgeGrid,
    lakePolys,
    lakeBBoxes,
    indexedLakePolys,
    isSafeInteriorLandCell,
  } = spatial;
  if (waypoints.length < 2 || (landPolys.length === 0 && lakePolys.length === 0)) {
    return {
      waypoints: waypoints.map((p) => [p[0], p[1]] as Vec2),
      violations: 0,
    };
  }

  const mesh = terrain.mesh;
  let lastCellHint = -1;

  const checkPoint = (
    pt: Vec2,
    oceanTol = 0.65,
  ): { kind: 'lake'; polyIdx: number } | { kind: 'ocean' } | null => {
    // O(1) interior dry-land short-circuit: surrounded by land cells & outside all lake AABBs
    const cid = mesh.findCell(pt[0], pt[1], lastCellHint >= 0 ? lastCellHint : undefined);
    if (cid >= 0) {
      lastCellHint = cid;
      if (isSafeInteriorLandCell[cid] === 1) {
        return null;
      }
    }
    if (indexedLakePolys.length > 0) {
      const lkIdx = pointInAnyIndexedPolygon(pt, indexedLakePolys);
      if (lkIdx >= 0) return { kind: 'lake', polyIdx: lkIdx };
    }
    if (indexedLandPolys.length > 0) {
      if (pointInAnyIndexedPolygon(pt, indexedLandPolys) < 0) {
        if (!isBoundaryWithinRadius(pt, landEdgeGrid, oceanTol)) {
          return { kind: 'ocean' };
        }
      }
    }
    return null;
  };

  let pts: Vec2[] = waypoints.map((p) => [p[0], p[1]] as Vec2);
  const startPos = pts[0];
  const endPos = pts[pts.length - 1];

  const countViolations = (candidate: readonly Vec2[]): number => {
    const sm = smoothCentripetalPolyline(candidate, 4);
    const samples = samplePolylineFixedStep(sm, 4, 7);
    let count = 0;
    for (let i = 0; i < samples.length; i += 1) {
      if (checkPoint(samples[i].point, 0.75) !== null) count += 1;
    }
    return count;
  };

  for (let iter = 0; iter < 8; iter += 1) {
    // Pass A: Pull any violating interior control vertices straight onto safe dry land
    for (let k = 1; k < pts.length - 1; k += 1) {
      const v = checkPoint(pts[k], 0.25);
      if (v !== null) {
        const pulled = pullPointToSafeLand(
          pts[k],
          v,
          terrain,
          landPolys,
          landBBoxes,
          lakePolys,
          lakeBBoxes,
        );
        if (pulled) pts[k] = pulled;
      }
    }

    // Pass B: Inspect dense samples of the ACTUAL smoothed rendered spline
    const sm = smoothCentripetalPolyline(pts, 4);
    const samples = samplePolylineFixedStep(sm, 4, 7);

    // Map each violating sample to its nearest control segment [i, i+1]
    const segWorst = new Map<
      number,
      { pt: Vec2; violation: { kind: 'lake'; polyIdx: number } | { kind: 'ocean' }; severity: number }
    >();

    for (let s = 0; s < samples.length; s += 1) {
      const sp = samples[s].point;
      if (dist(sp, startPos) < 7.5 || dist(sp, endPos) < 7.5) continue;
      const v = checkPoint(sp, 0.65);
      if (v === null) continue;

      let bestSeg = 0;
      let bestSegDist = Infinity;
      for (let i = 0; i < pts.length - 1; i += 1) {
        const d = pointToSegmentDistance(sp, pts[i], pts[i + 1]);
        if (d < bestSegDist) {
          bestSegDist = d;
          bestSeg = i;
        }
      }

      const severity =
        v.kind === 'lake'
          ? 100 + closestPointOnPolygonBoundary(sp, lakePolys[v.polyIdx]).dist
          : minBoundaryDistanceToPolygons(sp, landPolys, landBBoxes).dist;

      const prev = segWorst.get(bestSeg);
      if (!prev || severity > prev.severity) {
        segWorst.set(bestSeg, { pt: sp, violation: v, severity });
      }
    }

    if (segWorst.size === 0) {
      return { waypoints: pts, violations: 0 };
    }

    // Rebuild polyline inserting pulled-back landward anchor points on offending segments
    const nextPts: Vec2[] = [pts[0]];
    let changed = false;

    for (let i = 0; i < pts.length - 1; i += 1) {
      const bad = segWorst.get(i);
      if (bad && nextPts.length < 180) {
        const safe = pullPointToSafeLand(
          bad.pt,
          bad.violation,
          terrain,
          landPolys,
          landBBoxes,
          lakePolys,
          lakeBBoxes,
        );
        if (safe) {
          const prevKept = nextPts[nextPts.length - 1];
          const nextCtrl = pts[i + 1];
          if (dist(safe, prevKept) >= 3.5 && dist(safe, nextCtrl) >= 3.5) {
            nextPts.push(safe);
            changed = true;
          } else if (i > 0 && dist(safe, prevKept) < 3.5) {
            // Nudge interior control point slightly further inland
            nextPts[nextPts.length - 1] = safe;
            changed = true;
          } else if (i + 1 < pts.length - 1 && dist(safe, nextCtrl) < 3.5) {
            pts[i + 1] = safe;
            changed = true;
          }
        }
      }
      nextPts.push(pts[i + 1]);
    }

    pts = nextPts;
    if (!changed) break;
  }

  return { waypoints: pts, violations: countViolations(pts) };
}

/**
 * Checks whether a smoothed overland polyline has zero bay/ocean cuts and zero custom-lake hits.
 */
export function hasOverlandWaterViolation(
  waypoints: readonly Vec2[],
  terrain: PathfindingTerrain,
): boolean {
  const spatial = getTerrainSpatialCache(terrain);
  const {
    indexedLandPolys,
    landEdgeGrid,
    indexedLakePolys,
    isSafeInteriorLandCell,
  } = spatial;
  if (waypoints.length < 2 || (indexedLandPolys.length === 0 && indexedLakePolys.length === 0)) {
    return false;
  }
  const mesh = terrain.mesh;
  let hint = -1;
  const sm = smoothCentripetalPolyline(waypoints, 4);
  const samples = samplePolylineFixedStep(sm, 5, 7.5);
  for (let i = 0; i < samples.length; i += 1) {
    const pt = samples[i].point;
    const cid = mesh.findCell(pt[0], pt[1], hint >= 0 ? hint : undefined);
    if (cid >= 0) {
      hint = cid;
      if (isSafeInteriorLandCell[cid] === 1) continue;
    }
    if (indexedLakePolys.length > 0 && pointInAnyIndexedPolygon(pt, indexedLakePolys) >= 0) {
      return true;
    }
    if (indexedLandPolys.length > 0 && pointInAnyIndexedPolygon(pt, indexedLandPolys) < 0) {
      if (!isBoundaryWithinRadius(pt, landEdgeGrid, 0.85)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Ensures a `'sea_lane'` exits coastal ports cleanly into open water and pulls back any
 * post-smooth interior bends that graze dry inland terrain (`> 4u` inland).
 * Returns `null` if the sea lane cannot avoid sailing across dry inland terrain.
 */
export function pullbackAndValidateSeaLane(
  waypoints: readonly Vec2[],
  terrain: PathfindingTerrain,
): Vec2[] | null {
  const spatial = getTerrainSpatialCache(terrain);
  const {
    landPolys,
    landBBoxes,
    indexedLandPolys,
    landEdgeGrid,
    isDeepOpenOceanCell,
  } = spatial;
  if (waypoints.length < 2 || landPolys.length === 0) {
    return waypoints.map((p) => [p[0], p[1]] as Vec2);
  }

  let pts: Vec2[] = waypoints.map((p) => [p[0], p[1]] as Vec2);
  let hint = -1;

  // 1. Insert immediate perpendicular harbor-mouth exit / arrival waypoints when endpoints sit on land
  const startPolyIdx = pointInAnyIndexedPolygon(pts[0], indexedLandPolys);
  if (startPolyIdx >= 0) {
    const exitPt = pullPointToOpenSea(pts[0], startPolyIdx, terrain, landPolys, landBBoxes);
    if (exitPt && dist(pts[0], exitPt) >= 2.5 && dist(exitPt, pts[1]) >= 4) {
      pts.splice(1, 0, exitPt);
    }
  }
  const lastIdx = pts.length - 1;
  const endPolyIdx = pointInAnyIndexedPolygon(pts[lastIdx], indexedLandPolys);
  if (endPolyIdx >= 0) {
    const arrivePt = pullPointToOpenSea(pts[lastIdx], endPolyIdx, terrain, landPolys, landBBoxes);
    if (
      arrivePt &&
      dist(pts[lastIdx], arrivePt) >= 2.5 &&
      dist(arrivePt, pts[lastIdx - 1]) >= 4
    ) {
      pts.splice(lastIdx, 0, arrivePt);
    }
  }

  const findDeepLandViolation = (pt: Vec2, maxDepth: number): number => {
    const cid = terrain.mesh.findCell(pt[0], pt[1], hint >= 0 ? hint : undefined);
    if (cid >= 0) {
      hint = cid;
      if (isDeepOpenOceanCell[cid] === 1 || terrain.isLand[cid] === 0) return -1;
    }
    const pIdx = pointInAnyIndexedPolygon(pt, indexedLandPolys);
    if (pIdx < 0) return -1;
    return isBoundaryWithinRadius(pt, landEdgeGrid, maxDepth, pIdx) ? -1 : pIdx;
  };

  // 2. Iteratively push any land-clipping interior vertices and smoothed curve bends out to sea
  for (let iter = 0; iter < 8; iter += 1) {
    for (let k = 1; k < pts.length - 1; k += 1) {
      const pIdx = pointInAnyIndexedPolygon(pts[k], indexedLandPolys);
      if (pIdx >= 0) {
        const pushed = pullPointToOpenSea(pts[k], pIdx, terrain, landPolys, landBBoxes);
        if (pushed) pts[k] = pushed;
      }
    }

    const sm = smoothCentripetalPolyline(pts, 4);
    const samples = samplePolylineFixedStep(sm, 6, 18);
    const segWorst = new Map<number, { pt: Vec2; polyIdx: number; depth: number }>();

    for (let s = 0; s < samples.length; s += 1) {
      const sp = samples[s].point;
      const pIdx = findDeepLandViolation(sp, 3.8);
      if (pIdx < 0) continue;
      const depth = closestPointOnPolygonBoundary(sp, landPolys[pIdx]).dist;

      let bestSeg = 0;
      let bestSegDist = Infinity;
      for (let i = 0; i < pts.length - 1; i += 1) {
        const d = pointToSegmentDistance(sp, pts[i], pts[i + 1]);
        if (d < bestSegDist) {
          bestSegDist = d;
          bestSeg = i;
        }
      }

      const prev = segWorst.get(bestSeg);
      if (!prev || depth > prev.depth) {
        segWorst.set(bestSeg, { pt: sp, polyIdx: pIdx, depth });
      }
    }

    if (segWorst.size === 0) break;

    const nextPts: Vec2[] = [pts[0]];
    let changed = false;
    for (let i = 0; i < pts.length - 1; i += 1) {
      const bad = segWorst.get(i);
      if (bad && nextPts.length < 160) {
        const seaPt = pullPointToOpenSea(bad.pt, bad.polyIdx, terrain, landPolys, landBBoxes);
        if (seaPt) {
          const prevKept = nextPts[nextPts.length - 1];
          const nextCtrl = pts[i + 1];
          if (dist(seaPt, prevKept) >= 3.5 && dist(seaPt, nextCtrl) >= 3.5) {
            nextPts.push(seaPt);
            changed = true;
          }
        }
      }
      nextPts.push(pts[i + 1]);
    }
    pts = nextPts;
    if (!changed) break;
  }

  // 3. Final hard verification gate: ZERO interior samples > 5.0u inland
  const finalSm = smoothCentripetalPolyline(pts, 4);
  for (const [step, trim, depthLimit] of [
    [10, 22, 5.5],
    [6, 20, 5.2],
  ] as const) {
    const checkSamples = samplePolylineFixedStep(finalSm, step, trim);
    for (let i = 0; i < checkSamples.length; i += 1) {
      if (findDeepLandViolation(checkSamples[i].point, depthLimit) >= 0) {
        return null;
      }
    }
  }

  return pts;
}

function edgeCost(
  terrain: PathfindingTerrain,
  fromCell: number,
  toCell: number,
  kind: RouteKind,
  allowFallbackCrossing: boolean,
  avoidCells?: ReadonlySet<number>,
  avoidPenalty = 35,
  hardAvoidCells = false,
  preferredCorridorCells?: ReadonlySet<number>,
  corridorDiscount = 0.8,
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
  const high = normalizedElevationToMeters(Math.max(elevation[toCell], elevation[fromCell]), seaLevel);
  const low = normalizedElevationToMeters(Math.min(elevation[toCell], elevation[fromCell]), seaLevel);
  const slope = (high - low) / Math.max(1, d * (terrain.metersPerUnit ?? 2500));
  const biome = biomes[toCell];
  const isAvoided = avoidCells !== undefined && avoidCells.has(toCell);
  if (isAvoided && hardAvoidCells && !allowFallbackCrossing) {
    return Infinity;
  }
  const extraAvoid = isAvoided ? avoidPenalty : 0;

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
  const corridorMult =
    !isAvoided && preferredCorridorCells !== undefined && preferredCorridorCells.has(toCell)
      ? clamp(corridorDiscount, 0.2, 1.0)
      : 1.0;

  if (kind === 'railway') {
    if (!toLand || toLake) {
      // Railways strongly avoid water crossings except short bridges/ferries when forced
      if (toShallow || toLake) {
        return allowFallbackCrossing ? d * (16 + extraAvoid) : Infinity;
      }
      return allowFallbackCrossing ? d * (32 + extraAvoid) : Infinity;
    }
    // Railways strongly avoid steep grades, permafrost tundra & > 2000m alpine ridges (aboveSea > 0.57)
    let mult = gradeCost(true, slope, high);
    if (aboveSea > 0.45) {
      mult += (aboveSea - 0.45) * 14;
    }
    if (biome === 'snow' || aboveSea > 0.72) mult += 16.0;
    else if (biome === 'mountain' || aboveSea > 0.57) mult += 11.5;
    else if (biome === 'tundra') mult += 4.2;
    else if (biome === 'wetland') mult += 3.0;
    else if (biome === 'desert') mult += 1.6;
    else if (biome === 'farmland' || biome === 'grassland') mult *= 0.92;
    return d * (mult * corridorMult + extraAvoid);
  }

  // Default: 'road'
  if (!toLand || toLake) {
    if (toShallow || toLake) {
      return allowFallbackCrossing ? d * (12 + extraAvoid) : Infinity;
    }
    return allowFallbackCrossing ? d * (26 + extraAvoid) : Infinity;
  }

  // Roads curve naturally around mountain peaks, steep slopes & permafrost tundra, favoring valleys/plains/farmland
  let mult = gradeCost(false, slope, high);
  if (biome === 'snow' || aboveSea > 0.74) mult += 7.8;
  else if (biome === 'mountain' || aboveSea > 0.56) mult += 5.2;
  else if (biome === 'tundra') mult += 3.6;
  else if (biome === 'wetland') mult += 2.2;
  else if (biome === 'desert' || biome === 'tropical_forest') mult += 1.4;
  else if (biome === 'farmland' || biome === 'grassland') mult *= 0.94;
  return d * (mult * corridorMult + extraAvoid);
}

function edgeCrossesForbiddenRoutes(
  a: Vec2,
  b: Vec2,
  forbiddenRoutes: readonly ForbiddenRouteCorridor[],
  checkTargetProximityPt?: Vec2,
): boolean {
  const minX = (a[0] < b[0] ? a[0] : b[0]) - 8;
  const maxX = (a[0] > b[0] ? a[0] : b[0]) + 8;
  const minY = (a[1] < b[1] ? a[1] : b[1]) - 8;
  const maxY = (a[1] > b[1] ? a[1] : b[1]) + 8;

  for (let r = 0; r < forbiddenRoutes.length; r += 1) {
    const fr = forbiddenRoutes[r];
    if (
      maxX < fr.bbox[0] ||
      minX > fr.bbox[2] ||
      maxY < fr.bbox[1] ||
      minY > fr.bbox[3]
    ) {
      continue;
    }
    const wps = fr.smoothed;
    for (let k = 1; k < wps.length; k += 1) {
      const s1 = wps[k - 1];
      const s2 = wps[k];
      if (segmentsStrictlyIntersect(a, b, s1, s2)) {
        const ix = segmentIntersectionPoint(a, b, s1, s2);
        if (
          !ix ||
          !fr.sharedAnchors.some((sh) => dist(ix, sh) <= SHARED_ENDPOINT_EXEMPT_RADIUS - 1)
        ) {
          return true;
        }
      }
      if (checkTargetProximityPt) {
        const d = pointToSegmentDistance(checkTargetProximityPt, s1, s2);
        if (
          d <= 7.0 &&
          !fr.sharedAnchors.some(
            (sh) => dist(checkTargetProximityPt, sh) <= SHARED_ENDPOINT_EXEMPT_RADIUS + 4,
          )
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

function runAStar(
  terrain: PathfindingTerrain,
  startCell: number,
  goalCell: number,
  kind: RouteKind,
  allowFallbackCrossing: boolean,
  options?: {
    avoidCells?: ReadonlySet<number>;
    avoidPenalty?: number;
    hardAvoidCells?: boolean;
    forbiddenRoutes?: readonly ForbiddenRouteCorridor[];
    forbiddenEdgeCheck?: (a: Vec2, b: Vec2, checkTargetProximityPt?: Vec2) => boolean;
    preferredCorridorCells?: ReadonlySet<number>;
    corridorDiscount?: number;
    fromPos?: Vec2;
    toPos?: Vec2;
  },
): number[] | null {
  const { mesh, isLake } = terrain;
  const n = mesh.cellCount;
  if (startCell < 0 || startCell >= n || goalCell < 0 || goalCell >= n) {
    return null;
  }
  if (startCell === goalCell) {
    return [startCell];
  }

  const avoidCells = options?.avoidCells;
  const avoidPenalty = options?.avoidPenalty ?? 35;
  const hardAvoidCells = options?.hardAvoidCells === true;
  const forbiddenRoutes = options?.forbiddenRoutes;
  const forbiddenEdgeCheck = options?.forbiddenEdgeCheck;
  const preferredCorridorCells = options?.preferredCorridorCells;
  const corridorDiscount = options?.corridorDiscount ?? 0.28;
  const fromPos: Vec2 = options?.fromPos ?? [mesh.points[startCell * 2], mesh.points[startCell * 2 + 1]];
  const toPos: Vec2 = options?.toPos ?? [mesh.points[goalCell * 2], mesh.points[goalCell * 2 + 1]];

  // Reuse WeakMap-cached polygon BBoxes, indexed Y-strip polygons, coastline grids, and memoized edge clearance tables
  const spatial = getTerrainSpatialCache(terrain);
  const {
    landPolys,
    indexedLandPolys,
    landEdgeGrid,
    lakePolys,
    lakeBBoxes,
    coastalLandMask,
    coastalOceanMask,
    landEdgeBayCutCache,
    landEdgeLakeCutCache,
    seaEdgeHeadlandCutCache,
  } = spatial;
  const isOverlandKind = kind === 'road' || kind === 'railway';
  const checkLandEdges = !allowFallbackCrossing && isOverlandKind && landPolys.length > 0;
  const checkLakeEdges = !allowFallbackCrossing && isOverlandKind && lakePolys.length > 0;
  const checkSeaEdges = !allowFallbackCrossing && kind === 'sea_lane' && landPolys.length > 0;

  const gx = mesh.points[goalCell * 2];
  const gy = mesh.points[goalCell * 2 + 1];

  const gScore = new Float64Array(n).fill(Infinity);
  const cameFrom = new Int32Array(n).fill(-1);
  const closed = new Uint8Array(n);
  const heap = new MinHeap(512);

  gScore[startCell] = 0;
  const h0 = Math.hypot(mesh.points[startCell * 2] - gx, mesh.points[startCell * 2 + 1] - gy);
  heap.push(startCell, h0);

  // Admissible heuristic scale strictly below minimum possible edge multiplier (including 0.28x trunk discount)
  const effectiveDiscount = clamp(corridorDiscount, 0.2, 1.0);
  const heuristicScale =
    kind === 'sea_lane'
      ? 0.88
      : preferredCorridorCells && preferredCorridorCells.size > 0
        ? Math.min(0.86, effectiveDiscount * 0.88)
        : 0.88;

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
    const currPt: Vec2 = [mesh.points[curr * 2], mesh.points[curr * 2 + 1]];
    const prevCell = cameFrom[curr];
    let prevDx = 0;
    let prevDy = 0;
    let prevLen = 0;
    if (kind === 'railway' && prevCell >= 0) {
      prevDx = currPt[0] - mesh.points[prevCell * 2];
      prevDy = currPt[1] - mesh.points[prevCell * 2 + 1];
      prevLen = Math.hypot(prevDx, prevDy);
    }

    for (let i = 0; i < neighbors.length; i++) {
      const nb = neighbors[i];
      if (closed[nb] === 1) continue;

      const isGoal = nb === goalCell;

      // 1. Cheap O(1) terrain passability & cost check FIRST (rejects ocean/land/lake & worse gScore in ~5ns!)
      if (!allowFallbackCrossing && isOverlandKind && !isGoal && isLake[nb] === 1) {
        continue;
      }

      const nbPt: Vec2 = [mesh.points[nb * 2], mesh.points[nb * 2 + 1]];
      let step = isGoal
        ? Math.hypot(nbPt[0] - currPt[0], nbPt[1] - currPt[1])
        : edgeCost(
            terrain,
            curr,
            nb,
            kind,
            allowFallbackCrossing,
            avoidCells,
            avoidPenalty,
            hardAvoidCells,
            preferredCorridorCells,
            corridorDiscount,
          );

      if (!Number.isFinite(step)) continue;

      // Railway turn-angle smoothing penalty (discourages sharp rail zigzags, favors gentle sweeping curves)
      if (kind === 'railway' && prevLen > 1e-4) {
        const nx = nbPt[0] - currPt[0];
        const ny = nbPt[1] - currPt[1];
        const nLen = Math.hypot(nx, ny);
        if (nLen > 1e-4) {
          const cosTheta = clamp((prevDx * nx + prevDy * ny) / (prevLen * nLen), -1, 1);
          if (cosTheta < 0.88) {
            const turnFactor = cosTheta < 0.5 ? 4.2 : 2.3;
            step += nLen * (1 - cosTheta) * turnFactor;
          }
        }
      }

      const tentativeG = baseG + step;
      if (tentativeG >= gScore[nb]) continue;

      // 2. Strict geometric guards ONLY for edges that actually improve gScore[nb]!
      if (isOverlandKind) {
        if (forbiddenEdgeCheck) {
          const segA = curr === startCell ? fromPos : currPt;
          const segB = isGoal ? toPos : nbPt;
          if (forbiddenEdgeCheck(segA, segB, isGoal ? undefined : nbPt)) {
            continue;
          }
        } else if (forbiddenRoutes && forbiddenRoutes.length > 0) {
          const segA = curr === startCell ? fromPos : currPt;
          const segB = isGoal ? toPos : nbPt;
          if (
            edgeCrossesForbiddenRoutes(
              segA,
              segB,
              forbiddenRoutes,
              isGoal ? undefined : nbPt,
            )
          ) {
            continue;
          }
        }
      }

      const isInteriorVoronoiEdge = curr !== startCell && !isGoal;
      const edgeCacheKey =
        curr < nb ? curr * 65536 + nb : nb * 65536 + curr;

      // Strict custom/procedural lake edge guard (memoized per Voronoi edge!)
      if (checkLakeEdges) {
        if (isInteriorVoronoiEdge) {
          let cutsLake = landEdgeLakeCutCache.get(edgeCacheKey);
          if (cutsLake === undefined) {
            cutsLake = segmentEntersAnyPolygon(currPt, nbPt, lakePolys, lakeBBoxes);
            landEdgeLakeCutCache.set(edgeCacheKey, cutsLake);
          }
          if (cutsLake) continue;
        } else {
          const segA = curr === startCell ? fromPos : currPt;
          const segB = isGoal ? toPos : nbPt;
          if (segmentEntersAnyPolygon(segA, segB, lakePolys, lakeBBoxes)) {
            continue;
          }
        }
      }

      // Strict coastal bay-cutting guard: only coast-to-coast land edges can bridge an ocean bay (memoized!)
      if (
        checkLandEdges &&
        coastalLandMask[curr] === 1 &&
        coastalLandMask[nb] === 1
      ) {
        if (isInteriorVoronoiEdge) {
          let cutsBay = landEdgeBayCutCache.get(edgeCacheKey);
          if (cutsBay === undefined) {
            cutsBay = false;
            for (const t of [0.25, 0.5, 0.75]) {
              const sample: Vec2 = [
                currPt[0] + (nbPt[0] - currPt[0]) * t,
                currPt[1] + (nbPt[1] - currPt[1]) * t,
              ];
              if (
                pointInAnyIndexedPolygon(sample, indexedLandPolys) < 0 &&
                !isBoundaryWithinRadius(sample, landEdgeGrid, 1.0)
              ) {
                cutsBay = true;
                break;
              }
            }
            landEdgeBayCutCache.set(edgeCacheKey, cutsBay);
          }
          if (cutsBay) continue;
        } else {
          const segA = curr === startCell ? fromPos : currPt;
          const segB = isGoal ? toPos : nbPt;
          let cutsBay = false;
          for (const t of [0.25, 0.5, 0.75]) {
            const sample: Vec2 = [
              segA[0] + (segB[0] - segA[0]) * t,
              segA[1] + (segB[1] - segA[1]) * t,
            ];
            if (dist(sample, fromPos) <= 8 || dist(sample, toPos) <= 8) continue;
            if (
              pointInAnyIndexedPolygon(sample, indexedLandPolys) < 0 &&
              !isBoundaryWithinRadius(sample, landEdgeGrid, 1.0)
            ) {
              cutsBay = true;
              break;
            }
          }
          if (cutsBay) continue;
        }
      }

      // Strict headland/island cutting guard for ocean sea lanes: only coast-to-coast ocean edges (memoized!)
      if (
        checkSeaEdges &&
        isInteriorVoronoiEdge &&
        coastalOceanMask[curr] === 1 &&
        coastalOceanMask[nb] === 1
      ) {
        let cutsHeadland = seaEdgeHeadlandCutCache.get(edgeCacheKey);
        if (cutsHeadland === undefined) {
          cutsHeadland = false;
          for (const t of [0.25, 0.5, 0.75]) {
            const sample: Vec2 = [
              currPt[0] + (nbPt[0] - currPt[0]) * t,
              currPt[1] + (nbPt[1] - currPt[1]) * t,
            ];
            const pIdx = pointInAnyIndexedPolygon(sample, indexedLandPolys);
            if (pIdx >= 0 && !isBoundaryWithinRadius(sample, landEdgeGrid, 3.5, pIdx)) {
              cutsHeadland = true;
              break;
            }
          }
          seaEdgeHeadlandCutCache.set(edgeCacheKey, cutsHeadland);
        }
        if (cutsHeadland) continue;
      }

      cameFrom[nb] = curr;
      gScore[nb] = tentativeG;
      const h =
        Math.hypot(nbPt[0] - gx, nbPt[1] - gy) *
        heuristicScale;
      heap.push(nb, tentativeG + h);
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
 * Returns null when the endpoints cannot be joined on the requested medium.
 */
export function findTerrainPath(
  terrain: PathfindingTerrain,
  fromPos: Vec2,
  toPos: Vec2,
  kind: RouteKind,
  options?: FindTerrainPathOptions,
): Vec2[] | null {
  const { mesh } = terrain;
  const allowFallback = kind === 'sea_lane' && options?.allowFallback !== false;
  const astarOpts = {
    avoidCells: options?.avoidCells,
    avoidPenalty: options?.avoidPenalty ?? 35,
    hardAvoidCells: options?.hardAvoidCells,
    forbiddenRoutes: options?.forbiddenRoutes,
    forbiddenEdgeCheck: options?.forbiddenEdgeCheck,
    preferredCorridorCells: options?.preferredCorridorCells,
    corridorDiscount: options?.corridorDiscount,
    fromPos,
    toPos,
  };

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
  let cellPath = runAStar(terrain, startCell, goalCell, kind, false, astarOpts);
  let usedFallback = false;
  if (!cellPath && allowFallback) {
    cellPath = runAStar(terrain, startCell, goalCell, kind, true, astarOpts);
    usedFallback = true;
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

  let candidate: Vec2[];
  if (rawPoints.length <= 2 || options?.skipChaikin) {
    candidate = rawPoints;
  } else {
    const smoothed = chaikinSmoothOpen(rawPoints, 1, mesh.width, mesh.height);
    candidate = decimateWaypoints(smoothed, 10);
  }

  // Enforce coastal & lakeshore envelope pullback on overland routes so rendered centripetal
  // Catmull-Rom curves never dip into ocean bays or custom/procedural lakes.
  if (
    (kind === 'road' || kind === 'railway') &&
    !usedFallback &&
    ((terrain.landPolygons && terrain.landPolygons.length > 0) ||
      (terrain.lakePolygons && terrain.lakePolygons.length > 0))
  ) {
    const pulled = pullbackOverlandWaypoints(candidate, terrain);
    if (pulled.violations === 0) {
      return pulled.waypoints;
    }
    // Retry pullback on un-smoothed Voronoi cell centers if Chaikin/decimation caused bay cut
    const pulledRaw = pullbackOverlandWaypoints(rawPoints, terrain);
    if (pulledRaw.violations <= pulled.violations) {
      candidate = pulledRaw.waypoints;
      if (pulledRaw.violations > 0 && !allowFallback) {
        return null;
      }
    } else {
      candidate = pulled.waypoints;
      if (pulled.violations > 0 && !allowFallback) {
        return null;
      }
    }
  } else if (
    kind === 'sea_lane' &&
    !usedFallback &&
    terrain.landPolygons &&
    terrain.landPolygons.length > 0
  ) {
    const validatedSea = pullbackAndValidateSeaLane(candidate, terrain);
    if (validatedSea) {
      return validatedSea;
    }
    const validatedRawSea = pullbackAndValidateSeaLane(rawPoints, terrain);
    if (validatedRawSea) {
      return validatedRawSea;
    }
    // A port can face away from the destination. Routing from the harbour
    // cell alone can choose the opposite coast and cut across the island.
    // Try reachable neighbouring sea cells, validating the full entry/exit.
    const exits = (cell: number, pos: Vec2) => mesh.cellNeighbors[cell]
      .filter(i => !terrain.isLand[i] && !terrain.isLake[i])
      .sort((a, b) => dist(pos, mesh.cellCenters[a]) - dist(pos, mesh.cellCenters[b]));
    for (const start of exits(startCell, fromPos)) {
      for (const end of exits(goalCell, toPos)) {
        const sailing = runAStar(terrain, start, end, 'sea_lane', false, {
          ...astarOpts, fromPos: mesh.cellCenters[start], toPos: mesh.cellCenters[end],
        });
        if (!sailing) continue;
        const valid = pullbackAndValidateSeaLane(
          [fromPos, ...sailing.map(i => mesh.cellCenters[i]), toPos], terrain);
        if (valid) return valid;
      }
    }
    return allowFallback ? candidate : null;
  }

  return candidate;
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
  smoothedWaypoints: Vec2[];
  bbox: BBox;
  kind: RouteKind;
}

function mergeBBoxes(a: BBox, b: BBox): BBox {
  return [
    Math.min(a[0], b[0]),
    Math.min(a[1], b[1]),
    Math.max(a[2], b[2]),
    Math.max(a[3], b[3]),
  ];
}

const GUARD_GRID_CELL = 64;

interface GuardGridSegment {
  readonly routeIdx: number;
  readonly a: Vec2;
  readonly b: Vec2;
}

function guardGridKey(gx: number, gy: number): number {
  return (gx + 2048) * 8192 + (gy + 2048);
}

/**
 * Full-polyline post-smooth segment-by-segment anti-crossing guard & parallel corridor deduplicator,
 * accelerated by a 64u integer-keyed spatial segment hash grid and incremental trunk cell cache.
 * Shared by `planSmartRoadNetwork` (`pathfinding.ts`), procedural generation (`generator.ts`),
 * and user `route:create` (`mutations.ts`).
 */
export class LandRoutePlanarGuard {
  private readonly landRoutes: StoredLandRouteRecord[] = [];
  private readonly allCorridorRoutes: StoredLandRouteRecord[] = [];
  private readonly chords: Array<[Vec2, Vec2]> = [];
  private readonly segGrid = new Map<number, GuardGridSegment[]>();
  private trunkCachedMesh: MeshData | null = null;
  private trunkCachedRouteCount = 0;
  private trunkNeighborCells = new Set<number>();
  private trunkExactCachedMesh: MeshData | null = null;
  private trunkExactCachedRouteCount = 0;
  private trunkTraversedCells = new Set<number>();

  addChord(a: Vec2, b: Vec2): void {
    if (!pointsNearlyEqual(a, b, 1e-6)) {
      this.chords.push([a, b]);
    }
  }

  addRoute(
    record: Omit<StoredLandRouteRecord, 'bbox' | 'smoothedWaypoints'> & {
      bbox?: BBox;
      smoothedWaypoints?: Vec2[];
    },
  ): void {
    if (record.waypoints.length < 2) return;
    const smoothedWaypoints =
      record.smoothedWaypoints ?? smoothCentripetalPolyline(record.waypoints, 4);
    const rawBBox = record.bbox ?? computeBBox(record.waypoints);
    const smBBox = computeBBox(smoothedWaypoints);
    const full: StoredLandRouteRecord = {
      ...record,
      smoothedWaypoints,
      bbox: mergeBBoxes(rawBBox, smBBox),
    };
    this.allCorridorRoutes.push(full);
    if (full.kind === 'road' || full.kind === 'railway') {
      const routeIdx = this.landRoutes.length;
      this.landRoutes.push(full);
      this.addChord(full.startPos, full.endPos);

      // Index every post-smooth segment into the 64u spatial hash grid
      const swps = full.smoothedWaypoints;
      for (let i = 1; i < swps.length; i += 1) {
        const a = swps[i - 1];
        const b = swps[i];
        const entry: GuardGridSegment = { routeIdx, a, b };
        const gx0 = Math.floor(Math.min(a[0], b[0]) / GUARD_GRID_CELL);
        const gx1 = Math.floor(Math.max(a[0], b[0]) / GUARD_GRID_CELL);
        const gy0 = Math.floor(Math.min(a[1], b[1]) / GUARD_GRID_CELL);
        const gy1 = Math.floor(Math.max(a[1], b[1]) / GUARD_GRID_CELL);
        for (let gx = gx0; gx <= gx1; gx += 1) {
          for (let gy = gy0; gy <= gy1; gy += 1) {
            const k = guardGridKey(gx, gy);
            const bucket = this.segGrid.get(k);
            if (bucket) bucket.push(entry);
            else this.segGrid.set(k, [entry]);
          }
        }
      }
    }
  }

  /**
   * Builds an O(1)-grid-accelerated A* edge-crossing predicate for `(fromId, toId, startPos, endPos)`.
   */
  createEdgeCrossingPredicate(
    fromId: string | null,
    toId: string | null,
    startPos: Vec2,
    endPos: Vec2,
  ): ((a: Vec2, b: Vec2, checkTargetProximityPt?: Vec2) => boolean) | undefined {
    if (this.landRoutes.length === 0) return undefined;

    // Precompute per-route shared anchors ONCE for this A* search
    const sharedByRoute: Vec2[][] = new Array(this.landRoutes.length);
    for (let i = 0; i < this.landRoutes.length; i += 1) {
      const stored = this.landRoutes[i];
      const anchors: Vec2[] = [];
      const bStart = stored.smoothedWaypoints[0] ?? stored.startPos;
      const bEnd =
        stored.smoothedWaypoints[stored.smoothedWaypoints.length - 1] ?? stored.endPos;
      if (
        (fromId !== null && (fromId === stored.fromId || fromId === stored.toId)) ||
        dist(startPos, bStart) <= ENDPOINT_MATCH_TOL ||
        dist(startPos, bEnd) <= ENDPOINT_MATCH_TOL
      ) {
        anchors.push(startPos);
      }
      if (
        (toId !== null && (toId === stored.fromId || toId === stored.toId)) ||
        dist(endPos, bStart) <= ENDPOINT_MATCH_TOL ||
        dist(endPos, bEnd) <= ENDPOINT_MATCH_TOL
      ) {
        anchors.push(endPos);
      }
      sharedByRoute[i] = anchors;
    }

    const exemptR = SHARED_ENDPOINT_EXEMPT_RADIUS - 1;
    const proxExemptR = SHARED_ENDPOINT_EXEMPT_RADIUS + 4;
    const grid = this.segGrid;

    return (a: Vec2, b: Vec2, checkTargetProximityPt?: Vec2): boolean => {
      const pad = checkTargetProximityPt ? 8 : 0;
      const gx0 = Math.floor((Math.min(a[0], b[0]) - pad) / GUARD_GRID_CELL);
      const gx1 = Math.floor((Math.max(a[0], b[0]) + pad) / GUARD_GRID_CELL);
      const gy0 = Math.floor((Math.min(a[1], b[1]) - pad) / GUARD_GRID_CELL);
      const gy1 = Math.floor((Math.max(a[1], b[1]) + pad) / GUARD_GRID_CELL);

      for (let gx = gx0; gx <= gx1; gx += 1) {
        for (let gy = gy0; gy <= gy1; gy += 1) {
          const bucket = grid.get(guardGridKey(gx, gy));
          if (!bucket) continue;
          for (let k = 0; k < bucket.length; k += 1) {
            const seg = bucket[k];
            const anchors = sharedByRoute[seg.routeIdx];
            if (segmentsStrictlyIntersect(a, b, seg.a, seg.b)) {
              const ix = segmentIntersectionPoint(a, b, seg.a, seg.b);
              if (
                !ix ||
                (anchors.length === 0 ||
                  !anchors.some((sh) => dist(ix, sh) <= exemptR))
              ) {
                return true;
              }
            }
            if (checkTargetProximityPt) {
              const px = checkTargetProximityPt[0];
              const py = checkTargetProximityPt[1];
              const sx0 = seg.a[0] < seg.b[0] ? seg.a[0] : seg.b[0];
              const sx1 = seg.a[0] > seg.b[0] ? seg.a[0] : seg.b[0];
              const sy0 = seg.a[1] < seg.b[1] ? seg.a[1] : seg.b[1];
              const sy1 = seg.a[1] > seg.b[1] ? seg.a[1] : seg.b[1];
              if (px >= sx0 - 7 && px <= sx1 + 7 && py >= sy0 - 7 && py <= sy1 + 7) {
                const d = pointToSegmentDistance(checkTargetProximityPt, seg.a, seg.b);
                if (
                  d <= 7.0 &&
                  (anchors.length === 0 ||
                    !anchors.some((sh) => dist(checkTargetProximityPt, sh) <= proxExemptR))
                ) {
                  return true;
                }
              }
            }
          }
        }
      }
      return false;
    };
  }

  /**
   * Builds `ForbiddenRouteCorridor[]` for A* edge-crossing rejection relative to `(fromId, toId, startPos, endPos)`.
   */
  getForbiddenCorridors(
    fromId: string | null,
    toId: string | null,
    startPos: Vec2,
    endPos: Vec2,
  ): ForbiddenRouteCorridor[] {
    const out: ForbiddenRouteCorridor[] = [];
    for (let i = 0; i < this.landRoutes.length; i += 1) {
      const stored = this.landRoutes[i];
      const sharedAnchors: Vec2[] = [];
      const aStart = stored.smoothedWaypoints[0] ?? stored.startPos;
      const aEnd =
        stored.smoothedWaypoints[stored.smoothedWaypoints.length - 1] ?? stored.endPos;
      if (
        (fromId !== null && (fromId === stored.fromId || fromId === stored.toId)) ||
        dist(startPos, aStart) <= ENDPOINT_MATCH_TOL ||
        dist(startPos, aEnd) <= ENDPOINT_MATCH_TOL
      ) {
        sharedAnchors.push(startPos);
      }
      if (
        (toId !== null && (toId === stored.fromId || toId === stored.toId)) ||
        dist(endPos, aStart) <= ENDPOINT_MATCH_TOL ||
        dist(endPos, aEnd) <= ENDPOINT_MATCH_TOL
      ) {
        sharedAnchors.push(endPos);
      }
      out.push({
        smoothed: stored.smoothedWaypoints,
        bbox: stored.bbox,
        sharedAnchors,
      });
    }
    return out;
  }

  /**
   * Incrementally maintains the set of Voronoi cells adjacent to existing trunk corridors
   * to gently attract Y-merging approaches with O(1) amortized cost per route.
   */
  collectTrunkCorridorNeighborCells(mesh: MeshData): ReadonlySet<number> {
    if (this.trunkCachedMesh !== mesh) {
      this.trunkCachedMesh = mesh;
      this.trunkCachedRouteCount = 0;
      this.trunkNeighborCells = new Set<number>();
    }
    let hint = -1;
    for (let r = this.trunkCachedRouteCount; r < this.landRoutes.length; r += 1) {
      const wps = this.landRoutes[r].waypoints;
      for (let i = 0; i < wps.length; i += 1) {
        const cid = mesh.findCell(wps[i][0], wps[i][1], hint >= 0 ? hint : undefined);
        if (cid < 0) continue;
        hint = cid;
        const nbs = mesh.cellNeighbors[cid];
        for (let k = 0; k < nbs.length; k += 1) {
          this.trunkNeighborCells.add(nbs[k]);
        }
      }
    }
    this.trunkCachedRouteCount = this.landRoutes.length;
    return this.trunkNeighborCells;
  }

  /**
   * Incrementally maintains the EXACT set of Voronoi cells traversed by previously built
   * overland trunk roads and railways (densely sampled along each polyline) so subsequent
   * A* searches apply the `0.28x` trunk-sharing traversal discount on existing corridors.
   */
  collectTrunkTraversedCells(mesh: MeshData): ReadonlySet<number> {
    if (this.trunkExactCachedMesh !== mesh) {
      this.trunkExactCachedMesh = mesh;
      this.trunkExactCachedRouteCount = 0;
      this.trunkTraversedCells = new Set<number>();
    }
    let hint = -1;
    for (let r = this.trunkExactCachedRouteCount; r < this.landRoutes.length; r += 1) {
      const wps = this.landRoutes[r].waypoints;
      for (let i = 0; i < wps.length; i += 1) {
        const cid = mesh.findCell(wps[i][0], wps[i][1], hint >= 0 ? hint : undefined);
        if (cid >= 0) {
          hint = cid;
          this.trunkTraversedCells.add(cid);
        }
        if (i + 1 < wps.length) {
          const a = wps[i];
          const b = wps[i + 1];
          const segLen = dist(a, b);
          if (segLen > 12) {
            const steps = Math.min(16, Math.ceil(segLen / 10));
            for (let s = 1; s < steps; s += 1) {
              const t = s / steps;
              const midCid = mesh.findCell(
                a[0] + (b[0] - a[0]) * t,
                a[1] + (b[1] - a[1]) * t,
                hint >= 0 ? hint : undefined,
              );
              if (midCid >= 0) {
                hint = midCid;
                this.trunkTraversedCells.add(midCid);
              }
            }
          }
        }
      }
    }
    this.trunkExactCachedRouteCount = this.landRoutes.length;
    return this.trunkTraversedCells;
  }

  /**
   * Aligns a trunk-discounted candidate polyline's shared-endpoint prefix or suffix
   * verbatim onto an existing trunk's exact vertices before its clean branch point,
   * eliminating Chaikin/Catmull-Rom weave crossings along shared trunk corridors.
   */
  snapSharedTrunkEndpointCorridor(
    waypoints: readonly Vec2[],
    fromId: string | null,
    toId: string | null,
    fromPos: Vec2,
    toPos: Vec2,
  ): Vec2[] | null {
    if (waypoints.length < 3 || this.landRoutes.length === 0) return null;
    let pts: Vec2[] = waypoints.map((p) => [p[0], p[1]] as Vec2);
    let modified = false;

    const trySnapFromStart = (
      currPts: Vec2[],
      anchorId: string | null,
      anchorPos: Vec2,
    ): Vec2[] | null => {
      let bestRouteWps: Vec2[] | null = null;
      let bestFollowIdx = 0;
      let bestTrunkIdx = 0;

      for (let r = 0; r < this.landRoutes.length; r += 1) {
        const stored = this.landRoutes[r];
        if (stored.waypoints.length < 3) continue;
        const matchesStart =
          (anchorId !== null && stored.fromId === anchorId) ||
          dist(anchorPos, stored.startPos) <= ENDPOINT_MATCH_TOL;
        const matchesEnd =
          (anchorId !== null && stored.toId === anchorId) ||
          dist(anchorPos, stored.endPos) <= ENDPOINT_MATCH_TOL;
        if (!matchesStart && !matchesEnd) continue;

        const rWps: Vec2[] = matchesStart
          ? stored.waypoints
          : [...stored.waypoints].reverse();

        let followIdx = 0;
        for (let i = 1; i < currPts.length - 1; i += 1) {
          if (distanceToPolyline(currPts[i], rWps) <= 22) {
            followIdx = i;
          } else {
            break;
          }
        }
        if (followIdx >= 1 && followIdx > bestFollowIdx) {
          const divPt = currPts[followIdx];
          let closestRj = 1;
          let closestD = Infinity;
          for (let j = 1; j < rWps.length - 1; j += 1) {
            const d = dist(divPt, rWps[j]);
            if (d < closestD) {
              closestD = d;
              closestRj = j;
            }
          }
          if (closestD <= 26) {
            bestFollowIdx = followIdx;
            bestTrunkIdx = closestRj;
            bestRouteWps = rWps;
          }
        }
      }

      if (!bestRouteWps || bestFollowIdx < 1) return null;
      const snapped: Vec2[] = [[currPts[0][0], currPts[0][1]]];
      for (let j = 1; j <= bestTrunkIdx; j += 1) {
        snapped.push([bestRouteWps[j][0], bestRouteWps[j][1]]);
      }
      for (let i = bestFollowIdx + 1; i < currPts.length; i += 1) {
        const prev = snapped[snapped.length - 1];
        if (dist(prev, currPts[i]) > 2.5 || i === currPts.length - 1) {
          snapped.push([currPts[i][0], currPts[i][1]]);
        }
      }
      return snapped.length >= 2 ? snapped : null;
    };

    const snappedStart = trySnapFromStart(pts, fromId, fromPos);
    if (snappedStart) {
      pts = snappedStart;
      modified = true;
    }

    const revPts = [...pts].reverse();
    const snappedEndRev = trySnapFromStart(revPts, toId, toPos);
    if (snappedEndRev) {
      pts = snappedEndRev.reverse();
      modified = true;
    }

    return modified ? pts : null;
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
   * Checks every rendered post-smooth (`smoothCentripetalPolyline`) segment of a candidate land route
   * against all stored land routes' post-smooth polylines using the 64u spatial segment hash grid.
   * Intersections occurring within `<= 23.5` logical units of a shared endpoint settlement are exempted;
   * any interior X-crossing is returned.
   */
  findCrossedLandRoutes(
    waypoints: readonly Vec2[],
    fromId: string | null,
    toId: string | null,
    startPos: Vec2,
    endPos: Vec2,
    _settlementPositions?: readonly Vec2[],
  ): StoredLandRouteRecord[] {
    if (waypoints.length < 2 || this.landRoutes.length === 0) {
      return [];
    }
    const candSmoothed = smoothCentripetalPolyline(waypoints, 4);
    const candStart = candSmoothed[0] ?? startPos;
    const candEnd = candSmoothed[candSmoothed.length - 1] ?? endPos;
    const safeExemptR = SHARED_ENDPOINT_EXEMPT_RADIUS - 0.5;

    const crossedIndices = new Set<number>();
    const sharedAnchorsCache = new Map<number, Vec2[]>();

    const getSharedAnchors = (rIdx: number): Vec2[] => {
      let cached = sharedAnchorsCache.get(rIdx);
      if (cached) return cached;
      const stored = this.landRoutes[rIdx];
      const swps = stored.smoothedWaypoints;
      const bStart = swps[0] ?? stored.startPos;
      const bEnd = swps[swps.length - 1] ?? stored.endPos;
      cached = [];
      if (
        (fromId !== null && (fromId === stored.fromId || fromId === stored.toId)) ||
        dist(candStart, bStart) <= ENDPOINT_MATCH_TOL ||
        dist(candStart, bEnd) <= ENDPOINT_MATCH_TOL
      ) {
        cached.push(candStart);
      }
      if (
        (toId !== null && (toId === stored.fromId || toId === stored.toId)) ||
        dist(candEnd, bStart) <= ENDPOINT_MATCH_TOL ||
        dist(candEnd, bEnd) <= ENDPOINT_MATCH_TOL
      ) {
        cached.push(candEnd);
      }
      sharedAnchorsCache.set(rIdx, cached);
      return cached;
    };

    const grid = this.segGrid;
    for (let i = 0; i < candSmoothed.length - 1; i += 1) {
      const a1 = candSmoothed[i];
      const a2 = candSmoothed[i + 1];
      const gx0 = Math.floor(Math.min(a1[0], a2[0]) / GUARD_GRID_CELL);
      const gx1 = Math.floor(Math.max(a1[0], a2[0]) / GUARD_GRID_CELL);
      const gy0 = Math.floor(Math.min(a1[1], a2[1]) / GUARD_GRID_CELL);
      const gy1 = Math.floor(Math.max(a1[1], a2[1]) / GUARD_GRID_CELL);

      for (let gx = gx0; gx <= gx1; gx += 1) {
        for (let gy = gy0; gy <= gy1; gy += 1) {
          const bucket = grid.get(guardGridKey(gx, gy));
          if (!bucket) continue;
          for (let k = 0; k < bucket.length; k += 1) {
            const seg = bucket[k];
            if (crossedIndices.has(seg.routeIdx)) continue;
            if (!segmentsStrictlyIntersect(a1, a2, seg.a, seg.b)) continue;

            const ix = segmentIntersectionPoint(a1, a2, seg.a, seg.b);
            if (!ix) {
              crossedIndices.add(seg.routeIdx);
              continue;
            }
            const shared = getSharedAnchors(seg.routeIdx);
            let exempt = false;
            for (let m = 0; m < shared.length; m += 1) {
              if (dist(ix, shared[m]) <= safeExemptR) {
                exempt = true;
                break;
              }
            }
            if (!exempt) {
              crossedIndices.add(seg.routeIdx);
            }
          }
        }
      }
    }

    if (crossedIndices.size === 0) return [];
    const crossed: StoredLandRouteRecord[] = [];
    for (const rIdx of crossedIndices) {
      crossed.push(this.landRoutes[rIdx]);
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
  options?: {
    /** @deprecated Retained for API compatibility. Land paths may never cross water. */
    allowWaterFallback?: boolean;
    settlementPositions?: readonly Vec2[];
    /** @deprecated Trunk reuse is determined per edge on the shared graph. */
    trunkDiscount?: number;
  },
): Vec2[] | null {
  const settlementPositions = options?.settlementPositions;

  if (!hasUsableLandTerrain) {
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

  // A single autoPath edit can meet a previously drawn road between towns.
  // Make the old vertices available as real junctions. Only strict X-crossings
  // are forbidden, so sharing a point or following the trunk is legal.
  const plan = (junctions: Vec2[], crossing?: (a: Vec2, b: Vec2) => boolean) => {
    const graph = buildTerrainGraph(terrain, [fromPos, toPos, ...junctions], crossing);
    const path = graph.path(0, 1, kind === 'railway');
    if (path) graph.fitCorridors([path]);
    return path;
  };
  const path = plan([]);
  if (!path) return null;
  const crossed = guard.findCrossedLandRoutes(path, fromId, toId, fromPos, toPos, settlementPositions);
  if (!crossed.length) return path;
  const crossing = guard.createEdgeCrossingPredicate(fromId, toId, fromPos, toPos);
  return plan(crossed.flatMap(r => r.waypoints), crossing);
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
  crossing?: 'bridge' | 'tunnel';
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
  upgradeRouteIds?: string[];
  /** Authored land services with no viable connection, including transfers. */
  unserved?: Array<PreferredRoadPair & {reason:'unknown_endpoint'|'separated_land'|'no_path'}>;
}

function makeSettlementPairKey(a: string, b: string): string {
  return a < b ? `${a}::${b}` : `${b}::${a}`;
}

export type OverlandRoadTier = 1 | 2 | 3;

const HUB_SPLIT_CONE_RAD = (15 * Math.PI) / 180;
const HUB_PARALLEL_FAN_GUARD_RAD = (13.5 * Math.PI) / 180;

/**
 * Returns the undirected angle in `[0, PI]` between vectors `(a - origin)` and `(b - origin)`.
 */
export function computeHubDepartureAngleRad(origin: Vec2, a: Vec2, b: Vec2): number {
  const ax = a[0] - origin[0];
  const ay = a[1] - origin[1];
  const bx = b[0] - origin[0];
  const by = b[1] - origin[1];
  const la = Math.hypot(ax, ay);
  const lb = Math.hypot(bx, by);
  if (la < 1e-6 || lb < 1e-6) return Math.PI;
  const cosVal = clamp((ax * bx + ay * by) / (la * lb), -1, 1);
  return Math.acos(cosVal);
}

/**
 * Deterministic 3-tier overland road hierarchy classifier shared across engine & renderer:
 * - Tier 1 (Imperial Highway / Trunk Road): connects `capital <-> capital/city/port/airport`
 *   or major inter-realm / high-degree hub bridges.
 * - Tier 3 (Frontier Trail / Forest Track): connects `village`, `ruin`, or `landmark`.
 * - Tier 2 (Provincial / Intercity Road): connects `city`, `town`, `port`, `fortress`, `airport`.
 */
export function classifyOverlandRoadTier(
  from: Pick<SettlementEntity, 'id' | 'kind' | 'importance' | 'realmId'> | undefined,
  to: Pick<SettlementEntity, 'id' | 'kind' | 'importance' | 'realmId'> | undefined,
  overlandDegreeById?: ReadonlyMap<string, number>,
): OverlandRoadTier {
  if (!from && !to) return 2;
  const fk = from?.kind;
  const tk = to?.kind;
  if (
    fk === 'village' ||
    tk === 'village' ||
    fk === 'ruin' ||
    tk === 'ruin' ||
    fk === 'landmark' ||
    tk === 'landmark'
  ) {
    return 3;
  }

  const isMajorHub = (k: SettlementKind | undefined): boolean =>
    k === 'capital' || k === 'city' || k === 'port' || k === 'airport';

  if (
    (fk === 'capital' && isMajorHub(tk)) ||
    (tk === 'capital' && isMajorHub(fk))
  ) {
    return 1;
  }

  if (isMajorHub(fk) && isMajorHub(tk)) {
    const crossRealm = Boolean(from?.realmId && to?.realmId && from.realmId !== to.realmId);
    const degA = from ? (overlandDegreeById?.get(from.id) ?? 0) : 0;
    const degB = to ? (overlandDegreeById?.get(to.id) ?? 0) : 0;
    if (
      crossRealm ||
      ((from?.importance ?? 0) >= 4 && (to?.importance ?? 0) >= 4) ||
      (degA >= 3 && degB >= 3)
    ) {
      return 1;
    }
  }

  return 2;
}

/**
 * Intermediate Hub Splitting:
 * Before routing `u -> v`, checks if another settlement `b` on the same landmass lies inside
 * the narrow forward cone between `u` and `v` (`angle < 15°`, distance along `u->v` in `18%..82%`,
 * modest perpendicular offset). If so, recursively splits `u -> v` into `u -> b` + `b -> v`
 * so capitals and major hubs NEVER shoot 4–5 nearly parallel direct laser rays in the same sector!
 */
export function splitEdgeViaIntermediateHubs(
  u: number,
  v: number,
  nodes: readonly Pick<SettlementEntity, 'position' | 'importance'>[],
  nodeLandComp: readonly number[],
  hasUsableLandTerrain: boolean,
  maxDepth = 6,
): Array<[number, number]> {
  const splitRec = (
    a: number,
    b: number,
    depth: number,
    visited: Set<number>,
  ): Array<[number, number]> => {
    if (depth >= maxDepth || a === b) return [[a, b]];
    const pa = nodes[a].position;
    const pb = nodes[b].position;
    const vx = pb[0] - pa[0];
    const vy = pb[1] - pa[1];
    const len = Math.hypot(vx, vy);
    if (len < 55) return [[a, b]];

    const ux = vx / len;
    const uy = vy / len;
    const compA = nodeLandComp[a];
    if (hasUsableLandTerrain && (compA < 0 || compA !== nodeLandComp[b])) {
      return [[a, b]];
    }

    const maxPerp = Math.min(len * 0.18, 96);
    let bestMid = -1;
    let bestScore = Infinity;

    for (let m = 0; m < nodes.length; m += 1) {
      if (m === a || m === b || visited.has(m)) continue;
      if (hasUsableLandTerrain && nodeLandComp[m] !== compA) continue;

      const pm = nodes[m].position;
      const dx = pm[0] - pa[0];
      const dy = pm[1] - pa[1];
      const proj = dx * ux + dy * uy;
      const t = proj / len;
      if (t < 0.18 || t > 0.82) continue;

      const perp = Math.abs(dx * -uy + dy * ux);
      if (perp > maxPerp) continue;

      const angleFromA = Math.atan2(perp, Math.max(1e-6, proj));
      const angleFromB = Math.atan2(perp, Math.max(1e-6, len - proj));
      if (angleFromA >= HUB_SPLIT_CONE_RAD && angleFromB >= HUB_SPLIT_CONE_RAD) {
        continue;
      }

      const dAM = Math.hypot(dx, dy);
      const dMB = dist(pm, pb);
      if (dAM >= len * 0.92 || dMB >= len * 0.92) continue;
      if (dAM + dMB > len * 1.12) continue;

      const hubBonus = nodes[m].importance >= 4 ? -6 : 0;
      const score = perp + Math.abs(t - 0.5) * len * 0.12 + hubBonus;
      if (score < bestScore) {
        bestScore = score;
        bestMid = m;
      }
    }

    if (bestMid < 0) return [[a, b]];
    const nextVisited = new Set(visited);
    nextVisited.add(bestMid);
    return [
      ...splitRec(a, bestMid, depth + 1, nextVisited),
      ...splitRec(bestMid, b, depth + 1, nextVisited),
    ];
  };

  return splitRec(u, v, 0, new Set<number>([u, v]));
}

export interface PlanarOverlandEdgeInput {
  u: number;
  v: number;
  isPreferredRail?: boolean;
}

/**
 * Builds a Connected Capital-Core National Railway Backbone Network across each landmass
 * using a terrain-slope-weighted Kou-Markowsky-Berman (KMB) Steiner tree over the planar
 * overland settlement graph PLUS `1–2` core economic ring loops:
 * - Connects 100% of all `capital` settlements (mandatory on any landmass with >= 2 settlements)
 * - Connects 100% of all `city` settlements (`>= 75%` guaranteed even under rugged terrain)
 * - Connects major `port` / `airport` industrial railheads & worldbook preferred railway nodes
 * - Guarantees ZERO isolated stray railway fragments on each landmass and avoids steep alpine climbs
 */
export function computeConnectedRailBackboneEdgeKeys(
  nodes: readonly Pick<SettlementEntity, 'id' | 'kind' | 'importance' | 'position'>[],
  nodeLandComp: readonly number[],
  planarEdges: readonly PlanarOverlandEdgeInput[],
  terrain: PathfindingTerrain | null,
  hasUsableLandTerrain: boolean,
  options?: {
    preferredRailNodeIds?: ReadonlySet<string>;
    maxRingLoops?: number;
  },
): Set<string> {
  const railKeys = new Set<string>();
  if (nodes.length < 2 || planarEdges.length === 0) return railKeys;

  const preferredRailNodeIds = options?.preferredRailNodeIds;
  const maxRingLoops = options?.maxRingLoops ?? 2;

  // Group nodes by connected landmass component (single component 0 when no usable land terrain)
  const compNodes = new Map<number, number[]>();
  for (let i = 0; i < nodes.length; i += 1) {
    const comp = hasUsableLandTerrain ? nodeLandComp[i] : 0;
    if (comp < 0) continue;
    const list = compNodes.get(comp);
    if (list) list.push(i);
    else compNodes.set(comp, [i]);
  }

  // Deduplicate undirected overland edges and compute terrain-slope-weighted railway cost
  interface WeightedRailEdge {
    u: number;
    v: number;
    key: string;
    cost: number;
    terrainFactor: number;
    rawDist: number;
  }

  const sampleRailEdgeTerrainFactor = (a: Vec2, b: Vec2): number => {
    if (!terrain || !hasUsableLandTerrain) return 1.0;
    const { mesh, elevation, biomes, seaLevel, isLand, isLake } = terrain;
    const steps = 7;
    let penaltySum = 0;
    let prevElev: number | null = null;
    let hint = -1;
    for (let s = 1; s < steps; s += 1) {
      const t = s / steps;
      const px = a[0] + (b[0] - a[0]) * t;
      const py = a[1] + (b[1] - a[1]) * t;
      const cid = mesh.findCell(px, py, hint >= 0 ? hint : undefined);
      if (cid < 0) continue;
      hint = cid;
      const elev = elevation[cid];
      const aboveSea =
        seaLevel < 0.99 ? Math.max(0, (elev - seaLevel) / (1 - seaLevel)) : 0;
      const bio = biomes[cid];

      let p = 0;
      if (isLand[cid] === 0 || isLake[cid] === 1) {
        p += 6.0;
      } else {
        if (bio === 'snow' || aboveSea > 0.72) p += 9.5;
        else if (bio === 'mountain' || aboveSea > 0.56) p += 5.8;
        else if (aboveSea > 0.44) p += (aboveSea - 0.44) * 12;
        else if (bio === 'tundra') p += 2.2;
        else if (bio === 'wetland') p += 1.6;
        else if (bio === 'farmland' || bio === 'grassland') p -= 0.08;
      }
      if (prevElev !== null) {
        const slope = Math.abs(elev - prevElev);
        p += slope * 28 + slope * slope * 140;
      }
      prevElev = elev;
      penaltySum += p;
    }
    return Math.max(0.84, 1.0 + penaltySum / (steps - 1));
  };

  const edgeByKey = new Map<string, WeightedRailEdge>();
  for (let i = 0; i < planarEdges.length; i += 1) {
    const pe = planarEdges[i];
    if (pe.u === pe.v) continue;
    const compU = hasUsableLandTerrain ? nodeLandComp[pe.u] : 0;
    const compV = hasUsableLandTerrain ? nodeLandComp[pe.v] : 0;
    if (compU < 0 || compU !== compV) continue;

    const pk = makeSettlementPairKey(nodes[pe.u].id, nodes[pe.v].id);
    const existing = edgeByKey.get(pk);
    if (existing) {
      if (pe.isPreferredRail) {
        existing.cost *= 0.78;
      }
      continue;
    }
    const rawDist = dist(nodes[pe.u].position, nodes[pe.v].position);
    const terrainFactor = sampleRailEdgeTerrainFactor(
      nodes[pe.u].position,
      nodes[pe.v].position,
    );
    const prefMult = pe.isPreferredRail ? 0.78 : 1.0;
    edgeByKey.set(pk, {
      u: pe.u,
      v: pe.v,
      key: pk,
      cost: rawDist * terrainFactor * prefMult,
      terrainFactor,
      rawDist,
    });
  }

  for (const [comp, members] of compNodes.entries()) {
    if (members.length < 2) continue;

    const adj = new Map<number, WeightedRailEdge[]>();
    const compEdges: WeightedRailEdge[] = [];
    for (const m of members) adj.set(m, []);
    for (const e of edgeByKey.values()) {
      const cu = hasUsableLandTerrain ? nodeLandComp[e.u] : 0;
      if (cu !== comp) continue;
      compEdges.push(e);
      adj.get(e.u)?.push(e);
      adj.get(e.v)?.push(e);
    }
    if (compEdges.length === 0) continue;

    // Select Core Rail Terminal Hubs: 100% capitals + 100% cities + major ports/airports + preferred rail hubs
    const terminalSet = new Set<number>();
    const portCandidates: number[] = [];
    for (const idx of members) {
      const s = nodes[idx];
      if ((adj.get(idx)?.length ?? 0) === 0) continue;
      if (s.kind === 'capital' || s.kind === 'city') {
        terminalSet.add(idx);
      } else if (preferredRailNodeIds?.has(s.id)) {
        terminalSet.add(idx);
      } else if (s.kind === 'port' || s.kind === 'airport') {
        portCandidates.push(idx);
      }
    }
    // Include major ports/airports (importance >= 3, or top ports on the landmass)
    portCandidates.sort(
      (a, b) =>
        nodes[b].importance - nodes[a].importance ||
        nodes[a].id.localeCompare(nodes[b].id),
    );
    const portQuota = Math.max(2, Math.ceil(portCandidates.length * 0.75));
    for (let i = 0; i < portCandidates.length; i += 1) {
      const pIdx = portCandidates[i];
      if (nodes[pIdx].importance >= 3 || i < portQuota) {
        terminalSet.add(pIdx);
      }
    }

    // Ensure any landmass with a lone capital/city still links to its best neighbor hub
    if (terminalSet.size === 1) {
      const lone = Array.from(terminalSet)[0];
      const neighbors = (adj.get(lone) ?? [])
        .map((e) => ({ nb: e.u === lone ? e.v : e.u, cost: e.cost }))
        .sort(
          (a, b) =>
            nodes[b.nb].importance - nodes[a.nb].importance ||
            a.cost - b.cost ||
            a.nb - b.nb,
        );
      if (neighbors.length > 0) {
        terminalSet.add(neighbors[0].nb);
      }
    }

    const terminals = Array.from(terminalSet).sort((a, b) => a - b);
    if (terminals.length < 2) continue;

    // 1. Dijkstra from each terminal on the planar landmass graph
    const dijkstraFrom = (
      src: number,
    ): { distMap: Map<number, number>; prevEdgeMap: Map<number, WeightedRailEdge> } => {
      const distMap = new Map<number, number>();
      const prevEdgeMap = new Map<number, WeightedRailEdge>();
      const visited = new Set<number>();
      for (const m of members) distMap.set(m, Infinity);
      distMap.set(src, 0);

      for (let step = 0; step < members.length; step += 1) {
        let bestU = -1;
        let bestD = Infinity;
        for (const m of members) {
          if (visited.has(m)) continue;
          const dm = distMap.get(m) ?? Infinity;
          if (dm < bestD) {
            bestD = dm;
            bestU = m;
          }
        }
        if (bestU < 0 || !Number.isFinite(bestD)) break;
        visited.add(bestU);

        const list = adj.get(bestU) ?? [];
        for (let i = 0; i < list.length; i += 1) {
          const e = list[i];
          const nb = e.u === bestU ? e.v : e.u;
          if (visited.has(nb)) continue;
          const alt = bestD + e.cost;
          if (alt < (distMap.get(nb) ?? Infinity)) {
            distMap.set(nb, alt);
            prevEdgeMap.set(nb, e);
          }
        }
      }
      return { distMap, prevEdgeMap };
    };

    const shortestByTerminal = new Map<
      number,
      { distMap: Map<number, number>; prevEdgeMap: Map<number, WeightedRailEdge> }
    >();
    for (const t of terminals) {
      shortestByTerminal.set(t, dijkstraFrom(t));
    }

    // 2. Metric-closure Kruskal MST over all terminal hubs
    interface TerminalPair {
      ti: number;
      tj: number;
      cost: number;
    }
    const metricPairs: TerminalPair[] = [];
    for (let i = 0; i < terminals.length; i += 1) {
      const src = terminals[i];
      const sp = shortestByTerminal.get(src)!;
      for (let j = i + 1; j < terminals.length; j += 1) {
        const dst = terminals[j];
        const c = sp.distMap.get(dst) ?? Infinity;
        if (Number.isFinite(c)) {
          metricPairs.push({ ti: i, tj: j, cost: c });
        }
      }
    }
    metricPairs.sort((a, b) => a.cost - b.cost || a.ti - b.ti || a.tj - b.tj);

    const termDsu = new DisjointSet(terminals.length);
    const compRailEdges = new Map<string, WeightedRailEdge>();
    const railNodes = new Set<number>();

    for (let i = 0; i < metricPairs.length; i += 1) {
      const mp = metricPairs[i];
      if (!termDsu.union(mp.ti, mp.tj)) continue;
      const src = terminals[mp.ti];
      const dst = terminals[mp.tj];
      const prevEdgeMap = shortestByTerminal.get(src)!.prevEdgeMap;
      let cur = dst;
      let guardCount = 0;
      while (cur !== src && guardCount <= members.length) {
        const e = prevEdgeMap.get(cur);
        if (!e) break;
        compRailEdges.set(e.key, e);
        railNodes.add(e.u);
        railNodes.add(e.v);
        cur = e.u === cur ? e.v : e.u;
        guardCount += 1;
      }
    }

    // 3. Add 1–2 core economic ring loops across already rail-served major hubs
    const targetRings = Math.min(
      Math.max(0, maxRingLoops),
      railNodes.size >= 6 ? 2 : railNodes.size >= 4 ? 1 : 0,
    );

    const computeRailHopDist = (start: number, goal: number): number => {
      if (start === goal) return 0;
      const q: Array<[number, number]> = [[start, 0]];
      const seen = new Set<number>([start]);
      let head = 0;
      while (head < q.length) {
        const [u, d] = q[head++];
        for (const e of compRailEdges.values()) {
          if (e.u !== u && e.v !== u) continue;
          const nb = e.u === u ? e.v : e.u;
          if (nb === goal) return d + 1;
          if (!seen.has(nb)) {
            seen.add(nb);
            q.push([nb, d + 1]);
          }
        }
      }
      return Infinity;
    };

    for (let rLoop = 0; rLoop < targetRings; rLoop += 1) {
      let bestRing: WeightedRailEdge | null = null;
      let bestRingScore = -Infinity;
      for (let i = 0; i < compEdges.length; i += 1) {
        const e = compEdges[i];
        if (compRailEdges.has(e.key)) continue;
        if (!railNodes.has(e.u) || !railNodes.has(e.v)) continue;
        if (e.terrainFactor > 3.6) continue; // Keep economic rail rings off sheer alpine cliffs

        const hops = computeRailHopDist(e.u, e.v);
        const minHops = railNodes.size >= 5 ? 3 : 2;
        if (hops < minHops || !Number.isFinite(hops)) continue;

        const bothTerminals = terminalSet.has(e.u) && terminalSet.has(e.v);
        const hubImp = nodes[e.u].importance + nodes[e.v].importance;
        const score =
          (bothTerminals ? 420 : 180) +
          hubImp * 48 +
          Math.min(6, hops) * 70 -
          e.cost * 0.42;
        if (score > bestRingScore) {
          bestRingScore = score;
          bestRing = e;
        }
      }
      if (!bestRing) break;
      compRailEdges.set(bestRing.key, bestRing);
    }

    for (const key of compRailEdges.keys()) {
      railKeys.add(key);
    }
  }

  return railKeys;
}

export interface MaterializedOverlandRouteLike {
  name: string;
  kind: RouteKind;
  fromId?: string | null;
  toId?: string | null;
  waypoints?: Vec2[];
  extensions?: ExtensionMap;
}

/**
 * Connect materialized rail components using the shortest existing road
 * corridors. New edges are upgraded in place. Existing automatic edges are
 * returned by ID for the caller to update in the same undoable transaction.
 */
export function repairMaterializedRailBackboneConnectivity(
  nodes: readonly SettlementEntity[],
  nodeLandComp: readonly number[],
  routes: MaterializedOverlandRouteLike[],
  existingRoutes: readonly RouteEntity[],
  hasUsableLandTerrain: boolean,
): string[] {
  const upgrades: string[] = [];
  const nodeIndexById = new Map<string, number>();
  const compMembers = new Map<number, number[]>();
  for (let i = 0; i < nodes.length; i += 1) {
    nodeIndexById.set(nodes[i].id, i);
    const comp = hasUsableLandTerrain ? nodeLandComp[i] : 0;
    if (comp < 0) continue;
    let list = compMembers.get(comp);
    if (!list) {
      list = [];
      compMembers.set(comp, list);
    }
    list.push(i);
  }

  interface OverlandEdgeRec {
    u: number;
    v: number;
    routeIdx: number; // Negative indices encode -(existingIndex + 1).
    isRail: boolean;
    length: number;
  }

  const measureWaypoints = (pts: readonly Vec2[]): number => {
    let total = 0;
    for (let i = 0; i < pts.length - 1; i += 1) {
      total += dist(pts[i], pts[i + 1]);
    }
    return Math.max(1, total);
  };

  const adjByComp = new Map<number, Map<number, OverlandEdgeRec[]>>();
  const ensureAdj = (comp: number, idx: number): OverlandEdgeRec[] => {
    let map = adjByComp.get(comp);
    if (!map) {
      map = new Map<number, OverlandEdgeRec[]>();
      adjByComp.set(comp, map);
    }
    let arr = map.get(idx);
    if (!arr) {
      arr = [];
      map.set(idx, arr);
    }
    return arr;
  };

  const registerEdge = (
    fromId: string | null | undefined,
    toId: string | null | undefined,
    kind: RouteKind,
    waypoints: readonly Vec2[] | undefined,
    routeIdx: number,
  ): void => {
    if (kind !== 'road' && kind !== 'railway') return;
    if (!fromId || !toId || fromId === toId || !waypoints || waypoints.length < 2) return;
    const u = nodeIndexById.get(fromId);
    const v = nodeIndexById.get(toId);
    if (u === undefined || v === undefined) return;
    const cu = hasUsableLandTerrain ? nodeLandComp[u] : 0;
    const cv = hasUsableLandTerrain ? nodeLandComp[v] : 0;
    if (cu < 0 || cu !== cv) return;
    // Immutable existing 'road' cannot be upgraded in place, so only include immutable railways
    if (routeIdx < 0 && kind === 'road' && existingRoutes[-routeIdx - 1].source === 'manual') return;

    const rec: OverlandEdgeRec = {
      u,
      v,
      routeIdx,
      isRail: kind === 'railway',
      length: measureWaypoints(waypoints),
    };
    ensureAdj(cu, u).push(rec);
    ensureAdj(cu, v).push(rec);
  };

  for (let i = 0; i < existingRoutes.length; i += 1) {
    const r = existingRoutes[i];
    registerEdge(r.fromId, r.toId, r.kind, r.waypoints, -i - 1);
  }
  for (let i = 0; i < routes.length; i += 1) {
    const r = routes[i];
    registerEdge(r.fromId, r.toId, r.kind, r.waypoints, i);
  }

  for (const [comp, members] of compMembers.entries()) {
    if (members.length < 2) continue;
    const adj = adjByComp.get(comp);
    if (!adj) continue;

    // Collect every overland-connected capital, city, and already-rail-served node on this landmass
    const targetHubs = new Set<number>();
    const currentRailNodes = new Set<number>();
    for (const m of members) {
      const edges = adj.get(m);
      if (!edges || edges.length === 0) continue;
      const hasRail = edges.some((e) => e.isRail);
      if (hasRail) {
        currentRailNodes.add(m);
        targetHubs.add(m);
      }
      if (nodes[m].kind === 'capital' || nodes[m].kind === 'city' || nodes[m].kind === 'port') {
        targetHubs.add(m);
      }
    }
    if (targetHubs.size < 2) continue;

    const floodRailComponent = (start: number): Set<number> => {
      const compSet = new Set<number>([start]);
      const q: number[] = [start];
      for (let h = 0; h < q.length; h += 1) {
        const cur = q[h];
        const edges = adj.get(cur) ?? [];
        for (let i = 0; i < edges.length; i += 1) {
          const e = edges[i];
          if (!e.isRail) continue;
          const nb = e.u === cur ? e.v : e.u;
          if (!compSet.has(nb)) {
            compSet.add(nb);
            q.push(nb);
          }
        }
      }
      return compSet;
    };

    // Anchor the backbone on the largest existing railway component (or highest-importance capital)
    let backboneSet = new Set<number>();
    if (currentRailNodes.size > 0) {
      const seen = new Set<number>();
      for (const rn of currentRailNodes) {
        if (seen.has(rn)) continue;
        const cSet = floodRailComponent(rn);
        for (const v of cSet) seen.add(v);
        if (cSet.size > backboneSet.size) {
          backboneSet = cSet;
        }
      }
    } else {
      const sortedTargets = Array.from(targetHubs).sort(
        (a, b) =>
          (nodes[b].kind === 'capital' ? 1 : 0) - (nodes[a].kind === 'capital' ? 1 : 0) ||
          nodes[b].importance - nodes[a].importance ||
          a - b,
      );
      backboneSet.add(sortedTargets[0]);
    }

    // Iteratively bridge every unmerged target hub (other rail components + missing capitals/cities)
    // using shortest materialized overland road bridges!
    for (let guardIter = 0; guardIter < members.length; guardIter += 1) {
      const missingTargets: number[] = [];
      for (const t of targetHubs) {
        if (!backboneSet.has(t)) missingTargets.push(t);
      }
      if (missingTargets.length === 0) break;

      // Multi-source Dijkstra from `backboneSet` over materialized overland routes
      const distMap = new Map<number, number>();
      const prevEdge = new Map<number, OverlandEdgeRec>();
      const visited = new Set<number>();
      for (const m of members) distMap.set(m, Infinity);
      for (const src of backboneSet) distMap.set(src, 0);

      for (let step = 0; step < members.length; step += 1) {
        let bestU = -1;
        let bestD = Infinity;
        for (const m of members) {
          if (visited.has(m)) continue;
          const dm = distMap.get(m) ?? Infinity;
          if (dm < bestD) {
            bestD = dm;
            bestU = m;
          }
        }
        if (bestU < 0 || !Number.isFinite(bestD)) break;
        visited.add(bestU);

        const edges = adj.get(bestU) ?? [];
        for (let i = 0; i < edges.length; i += 1) {
          const e = edges[i];
          const nb = e.u === bestU ? e.v : e.u;
          if (visited.has(nb)) continue;
          const stepCost = e.isRail ? 0 : e.length;
          const alt = bestD + stepCost;
          if (alt < (distMap.get(nb) ?? Infinity)) {
            distMap.set(nb, alt);
            prevEdge.set(nb, e);
          }
        }
      }

      // Pick the closest reachable missing target hub
      let chosenTarget = -1;
      let chosenDist = Infinity;
      for (let i = 0; i < missingTargets.length; i += 1) {
        const t = missingTargets[i];
        const d = distMap.get(t) ?? Infinity;
        if (d < chosenDist) {
          chosenDist = d;
          chosenTarget = t;
        }
      }
      if (chosenTarget < 0 || !Number.isFinite(chosenDist)) break;

      // Upgrade every materialized road edge along the shortest bridge path to `'railway'`
      let cur = chosenTarget;
      let walkGuard = 0;
      while (!backboneSet.has(cur) && walkGuard <= members.length) {
        const e = prevEdge.get(cur);
        if (!e) break;
        if (!e.isRail && e.routeIdx < 0) {
          e.isRail = true;
          upgrades.push(existingRoutes[-e.routeIdx - 1].id);
        } else if (!e.isRail) {
          e.isRail = true;
          const rt = routes[e.routeIdx];
          rt.kind = 'railway';
          rt.name = generateRouteName(
            'railway',
            nodes[e.u].name,
            nodes[e.v].name,
            e.routeIdx + 1,
          );
          if (rt.extensions && 'wms.routing' in rt.extensions) {
            const nextExt = { ...rt.extensions };
            delete nextExt['wms.routing'];
            rt.extensions = Object.keys(nextExt).length > 0 ? nextExt : undefined;
          }
        }
        cur = e.u === cur ? e.v : e.u;
        walkGuard += 1;
      }

      // Absorb the newly connected target and any entire rail component attached to it
      const absorbed = floodRailComponent(chosenTarget);
      for (const v of absorbed) backboneSet.add(v);
    }
  }
  return upgrades;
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

  const landPolygons = scene.landmasses
    .filter((lm) => !lm.isLake && lm.points.length >= 3)
    .map((lm) => openPolygonRing(lm.points));
  const lakePolygons = scene.lakes
    .filter((lk) => lk.points.length >= 3)
    .map((lk) => openPolygonRing(lk.points));
  const lakeBBoxes = lakePolygons.map((p) => computeBBox(p));

  for (let i = 0; i < n; i += 1) {
    const c = scene.cells[i];
    elevation[i] = c.elevation;
    const inCustomLake =
      lakePolygons.length > 0 &&
      isPointInAnyPolygon(c.center, lakePolygons, lakeBBoxes) >= 0;
    if (c.isLake || inCustomLake) {
      isLake[i] = 1;
      biomes[i] = 'lake';
    } else if (c.isLand) {
      isLand[i] = 1;
      landCellCount += 1;
      biomes[i] = c.biome;
    } else {
      biomes[i] = c.biome;
    }
    if (!inCustomLake && c.biome === 'shallow_sea') isShallow[i] = 1;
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
      rivers: scene.rivers,
      elevation,
      isLand,
      isLake,
      isShallow,
      biomes,
      seaLevel: scene.seaLevel,
      landPolygons,
      lakePolygons,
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

interface TerrainPreference { u: number; v: number; rail: boolean; crossing?: PreferredRoadPair['crossing'] }
type FixedSpan={kind:'bridge'|'tunnel';from:Vec2;to:Vec2};
interface TerrainLink extends TerrainPreference { span?: FixedSpan; isMst: boolean; royal: boolean; terrainPoints: Vec2[] }

/** Shared by initial world generation and subsequent edits. Rail gets first
 * choice of gradients. Roads then connect the remaining settlements. */
export function planTerrainLinks(
  terrain: PathfindingTerrain,
  nodes: readonly SettlementEntity[],
  railEnabled: boolean,
  maxLoops: number,
  preferences: TerrainPreference[] = [],
  existing: readonly RouteEntity[] = [],
): TerrainLink[] {
  const graph = buildTerrainGraph(terrain, nodes.map(s => s.position));
  const n = nodes.length;
  const road = graph.matrix(false);
  const rail = railEnabled ? graph.matrix(true) : road;
  const core = nodes.map(s => ['capital', 'city', 'port'].includes(s.kind));
  const destination = nodes.map(s => s.kind === 'landmark' || s.kind === 'ruin');
  const requestedStops = new Set(preferences.filter(p => p.rail).flatMap(p => [p.u, p.v]));
  const specifiedAccess = new Set(preferences.flatMap(p => [p.u, p.v]));
  const dsu = [new DisjointSet(n), new DisjointSet(n)];
  const key = (a: number, b: number, train: boolean) => (Math.min(a,b)*n + Math.max(a,b))*2 + Number(train);
  const selected = new Map<number, TerrainLink>();
  const pairs: Array<{u: number; v: number}> = [];
  for (let u=0; u<n; u++) {
    for(let v=u+1; v<n; v++) {
      if (!destination[u] && !destination[v] && Number.isFinite(road[u][v])) pairs.push({u,v});
    }
  }
  const join = (u: number, v: number, train: boolean, royal: boolean, tree: boolean): void => {
    const cost = train ? rail : road;
    const direct = cost[u][v];
    if (!Number.isFinite(direct) || u===v) return;
    const known = selected.get(key(u,v,train));
    if (known) { known.royal ||= royal; return; }
    // Split a corridor only at a plausible stop on the way. A hilltop
    // sanctuary must never become a through station for a neighbouring town.
    let via = -1, limit = direct * (tree ? 1.12 : 1.035);
    if (!destination[u] && !destination[v]) for(let w=0; w<n; w++) {
      if (w===u || w===v || destination[w] || (train && !(core[w] || requestedStops.has(w)))) continue;
      const a=cost[u][w], b=cost[w][v];
      if (a>=direct || b>=direct || a+b>limit) continue;
      via=w;
      limit=a+b;
    }
    if(via>=0) {
      join(u,via,train,royal,tree);
      join(via,v,train,royal,tree);
      return;
    }
    const terrainPoints=graph.path(u,v,train);
    if(!terrainPoints) return;
    selected.set(key(u,v,train),{u,v,rail:train,isMst:tree,royal,terrainPoints});
    dsu[Number(train)].union(u,v);
  };

  // Densify where the current itinerary is costly compared with a feasible
  // shortcut. A service centre draws from several directions, in both modes.
  const shortcuts = (train:boolean, budget:number) => {
    const cost=train ? rail : road;
    const adjacent=Array.from({length:n},()=>new Set<number>());
    const refresh=()=>{
      for(const e of selected.values()) if(e.rail===train) {
        adjacent[e.u].add(e.v); adjacent[e.v].add(e.u);
      }
    };
    refresh();
    const hubs=nodes.map((s,i)=>({s,i})).filter(({i})=>core[i])
      .sort((a,b)=>Number(b.s.kind==='capital')-Number(a.s.kind==='capital'));
    const initial=selected.size;
    while(selected.size-initial<budget) {
      const before=selected.size;
      for(const {s,i} of hubs) {
        if(selected.size-initial>=budget) break;
        const best=new Float64Array(n).fill(Infinity);
        best[i]=0;
        const queue=[i];
        for(let k=0;k<queue.length;k++) {
          const v=queue[k];
          for(const w of adjacent[v]) {
            const d=best[v]+cost[v][w];
            if(d+1e-6<best[w]) { best[w]=d; queue.push(w); }
          }
        }
        const capital=s.kind==='capital';
        const nearby=hubs.map(h=>h.i).filter(j=>j!==i && Number.isFinite(best[j]) && cost[i][j]>0)
          .sort((a,b)=>cost[i][a]-cost[i][b]).slice(0,capital?8:5);
        let choice=-1, highest=0;
        for(const j of nearby) {
          if(adjacent[i].has(j)) continue;
          const detour=best[j]/cost[i][j];
          const threshold=capital?1.22:1.45;
          if(detour<threshold) continue;
          const gain=(detour-1)*(nodes[j].kind==='capital'?1.35:1)/Math.sqrt(cost[i][j]);
          if(gain>highest){choice=j;highest=gain;}
        }
        if(choice>=0) {
          join(i,choice,train,capital,false);
          refresh();
        }
      }
      if(before===selected.size) break;
    }
  };
  if(railEnabled) {
    for(const p of preferences) if(p.rail) join(p.u,p.v,true,false,false);
    const serves = (i: number) => core[i] || requestedStops.has(i);
    const trunk=pairs.filter(p=>serves(p.u) && serves(p.v));
    trunk.sort((a,b)=>rail[a.u][a.v]-rail[b.u][b.v]);
    for(const {u,v} of trunk) if(dsu[1].find(u)!==dsu[1].find(v)) join(u,v,true,false,true);
    shortcuts(true, Math.ceil(maxLoops*0.3));
  }
  for (const p of preferences) if(!p.rail || !railEnabled) {
    join(p.u,p.v,false,p.rail || (core[p.u] && core[p.v]),false);
  }
  pairs.sort((a,b)=>road[a.u][a.v]-road[b.u][b.v]);
  for(const {u,v} of pairs) if(dsu[0].find(u)!==dsu[0].find(v)) join(u,v,false,false,true);
  for(let i=0;i<n;i++) if(destination[i] && !specifiedAccess.has(i)) {
    let nearest=-1;
    for(let j=0;j<n;j++) if(!destination[j] && Number.isFinite(road[i][j]) &&
      (nearest<0 || road[i][j]<road[i][nearest])) nearest=j;
    if(nearest>=0) join(i,nearest,false,false,false);
  }
  const baseSize=selected.size;
  shortcuts(false,Math.ceil(maxLoops*0.45));
  for(const factor of [1,0.78]) for(const {u,v} of pairs) {
    if(selected.size-baseSize>=maxLoops) break;
    if(selected.has(key(u,v,false))) continue;
    const r2=road[u][v]**2*factor;
    if(nodes.some((_,w)=>w!==u && w!==v && !destination[w] && road[u][w]**2 + road[w][v]**2<r2)) continue;
    join(u,v,false,false,false);
  }
  const links = Array.from(selected.values());
  // Adding loops can turn a previously relaxed bend into a junction. Reuse the
  // existing coordinates of that graph vertex across *all* branches.
  const pinned = new Map<Vec2, Vec2>();
  const byPair = new Map(existing.flatMap(r =>
    r.fromId && r.toId && r.source !== 'manual' && (r.kind === 'road' || r.kind === 'railway')
      ? [[r.kind+makeSettlementPairKey(r.fromId, r.toId), r] as const] : []));
  for (const { u, v, terrainPoints, rail: train } of links) {
    const route = byPair.get((train?'railway':'road')+makeSettlementPairKey(nodes[u].id, nodes[v].id));
    if (!route) continue;
    let waypoints = route.fromId === nodes[u].id ? route.waypoints : [...route.waypoints].reverse();
    if (waypoints.length>terrainPoints.length) {
      // Strip derived midpoints before matching the original terrain vertices.
      waypoints=waypoints.filter((p,i,a)=>i===0 || i===a.length-1 ||
        p[0] !== (a[i-1][0]+a[i+1][0])/2 || p[1] !== (a[i-1][1]+a[i+1][1])/2);
    }
    if(waypoints.length===terrainPoints.length) graph.pinCorridor(terrainPoints, waypoints, pinned);
  }
  graph.fitCorridors(links.map(link => link.terrainPoints), pinned);
  for(const {u,v,rail:requested,crossing} of preferences) {
    const train=requested && railEnabled;
    if(!crossing || Number.isFinite(road[u][v]) || selected.has(key(u,v,train))) continue;
    const bridge=graph.crossing(u,v,train);
    if(!bridge) continue;
    const link={u,v,rail:train,isMst:false,royal:true,terrainPoints:bridge.path,
      span:{kind:crossing,from:bridge.from,to:bridge.to}};
    selected.set(key(u,v,train),link);
    links.push(link);
  }
  return links;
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
 * Reuse existing links and select new ones on the terrain cost graph. Only
 * unsculpted canvases and protected illustrations use planar distances.
 */
export function planSmartRoadNetwork(
  doc: MapDocumentV1,
  scene: RenderScene,
  options?: SmartRoadCompletionOptions,
): SmartRoadCompletionResult {
  const density: RoadDensityTier = options?.density ?? 'standard';
  const includeSeaLanes = options?.includeSeaLanes !== false;
  const ignoreExistingRoutes = options?.ignoreExistingRoutes === true;
  const eraPreset = options?.eraPreset ?? doc.view.eraPreset ?? 'fantasy';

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
  const existingModes = new Set<string>();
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
    if (route.waypoints.length >= 2 && (!route.fromId || !route.toId || route.source === 'manual')) {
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
            existingModes.add(route.kind+makeSettlementPairKey(uNode.id,vNode.id));
            existingDsu.union(uNode.idx, vNode.idx);
          }
        }
      }

    }

    if (aId && bId) existingModes.add(route.kind+makeSettlementPairKey(aId,bId));
    // Register all existing geometry so later densification sees the same
    // occupied corridors as the first pass, including generated sea lanes.
    if (route.waypoints.length >= 2) {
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
  terrain.metersPerUnit = doc.coordinateSystem.scale.unitsPerLogicalUnit * scaleUnitToMeters(doc.coordinateSystem.scale.units);
  const sail=bayNavigation(terrain,readShores(doc)?.bays??[]);
  const hasUsableLandTerrain =
    (!doc.view.backdrop && scene.landmasses.length > 0 && landCellCount > 20) ||
    (scene.hasSculptedTerrain === true && landCellCount > 20);

  const nodeLandComp: number[] = nodes.map((node) => {
    if (!hasUsableLandTerrain) return -1;
    const cid = scene.mesh.findCell(node.position[0], node.position[1]);
    return cid >= 0 ? landComponentByCell[cid] : -1;
  });

  interface PlannedEdgeSpec {
    u: number;
    v: number;
    preferredKind?: RouteKind;
    forceSea: boolean;
    isMst: boolean;
    isPreferred?: boolean;
    terrainPoints?: Vec2[];
    span?: FixedSpan;
    royal?: boolean;
  }
  const selectedPairKeys = new Set<string>();
  const selectedEdges: PlannedEdgeSpec[] = [];
  const incidentLandNeighbors = new Map<number, Set<number>>();
  const enableRailBackbone = eraPreset === 'steam' || eraPreset === 'modern' || eraPreset === 'mixed';
  if (hasUsableLandTerrain) {
    const preferences: TerrainPreference[] = [];
    for (const p of options?.preferredPairs ?? []) {
      const u = resolveSettlementIndexByName(p.fromName, nodes, exactNameMap, normalizedNameMap);
      const v = resolveSettlementIndexByName(p.toName, nodes, exactNameMap, normalizedNameMap);
      if (u < 0 || v < 0 || u === v) continue;
      if (p.kind === 'air_lane' || p.kind === 'sea_lane') {
        selectedEdges.push({u, v, preferredKind: p.kind, forceSea: p.kind === 'sea_lane', isMst: false});
        continue;
      }
      preferences.push({u, v, rail: p.kind === 'railway', crossing:p.crossing});
    }
    const links = planTerrainLinks(terrain, nodes, enableRailBackbone, maxExtraLoops, preferences, existingRoutes);
    for (const link of links) {
      selectedPairKeys.add(makeSettlementPairKey(nodes[link.u].id, nodes[link.v].id));
      for (const [a, b] of [[link.u, link.v], [link.v, link.u]]) {
        const adjacent = incidentLandNeighbors.get(a) ?? new Set<number>();
        adjacent.add(b);
        incidentLandNeighbors.set(a, adjacent);
      }
      selectedEdges.push({ ...link, preferredKind: link.rail ? 'railway' : 'road', forceSea: false });
    }
  } else {
    // A protected illustration has no elevation graph. Keep its planar layout separate.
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

    interface CandidateEdge {
      u: number;
      v: number;
      rawDist: number;
      weightedDist: number;
    }

    const allPairs: CandidateEdge[] = [];
    for (let i = 0; i < nodes.length; i += 1) {
      for (let j = i + 1; j < nodes.length; j += 1) {
        const rawDist = dist(nodes[i].position, nodes[j].position);
        const sameProvince =
          nodeProvinceIds[i] !== null && nodeProvinceIds[i] === nodeProvinceIds[j];
        const sameRealm =
          Boolean(nodes[i].realmId) && nodes[i].realmId === nodes[j].realmId;
        let weightMult = 1.0;
        if (sameProvince) weightMult *= 0.76;
        else if (sameRealm) weightMult *= 0.86;

        allPairs.push({
          u: i,
          v: j,
          rawDist,
          weightedDist: rawDist * weightMult,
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

    const dsu = new DisjointSet(nodes.length);
    const plannedChordGuard = new LandRoutePlanarGuard();
    const existingOverlandEdges: PlanarOverlandEdgeInput[] = [];
    const preferredRailNodeIds = new Set<string>();

    const addIncidentLand = (a: number, b: number): void => {
      let sa = incidentLandNeighbors.get(a);
      if (!sa) {
        sa = new Set<number>();
        incidentLandNeighbors.set(a, sa);
      }
      sa.add(b);
      let sb = incidentLandNeighbors.get(b);
      if (!sb) {
        sb = new Set<number>();
        incidentLandNeighbors.set(b, sb);
      }
      sb.add(a);
    };

    // Seed plannedChordGuard & incident hub angles with existing overland routes
    for (const route of existingRoutes) {
      if ((route.kind === 'road' || route.kind === 'railway') && route.waypoints.length >= 2) {
        const pA =
          (route.fromId ? nodeById.get(route.fromId)?.position : undefined) ??
          route.waypoints[0];
        const pB =
          (route.toId ? nodeById.get(route.toId)?.position : undefined) ??
          route.waypoints[route.waypoints.length - 1];
        if (pA && pB) plannedChordGuard.addChord(pA, pB);

        const idxA = route.fromId ? nodeIndexById.get(route.fromId) : undefined;
        const idxB = route.toId ? nodeIndexById.get(route.toId) : undefined;
        if (idxA !== undefined && idxB !== undefined && idxA !== idxB) {
          addIncidentLand(idxA, idxB);
          existingOverlandEdges.push({
            u: idxA,
            v: idxB,
            isPreferredRail: route.kind === 'railway',
          });
          if (route.kind === 'railway') {
            preferredRailNodeIds.add(nodes[idxA].id);
            preferredRailNodeIds.add(nodes[idxB].id);
          }
        }
      }
    }

    const inspectHubDepartureFan = (
      a: number,
      b: number,
    ): { conflict: boolean; rerouteVia?: [number, number] } => {
      const dAB = dist(nodes[a].position, nodes[b].position);
      const checkEndpoint = (
        hub: number,
        other: number,
      ): { conflict: boolean; pivot?: number } => {
        const nbs = incidentLandNeighbors.get(hub);
        if (!nbs || nbs.size === 0) return { conflict: false };
        const pHub = nodes[hub].position;
        const pOther = nodes[other].position;
        let bestPivot = -1;
        let bestPivotScore = Infinity;
        let hasNarrowConflict = false;
        for (const w of nbs) {
          if (w === other) continue;
          const ang = computeHubDepartureAngleRad(pHub, pOther, nodes[w].position);
          if (ang < HUB_PARALLEL_FAN_GUARD_RAD) {
            hasNarrowConflict = true;
            const dHW = dist(pHub, nodes[w].position);
            const dWO = dist(nodes[w].position, pOther);
            if (dHW < dAB * 0.96 && dWO < dAB * 0.96 && dHW + dWO < bestPivotScore) {
              bestPivotScore = dHW + dWO;
              bestPivot = w;
            }
          }
        }
        if (!hasNarrowConflict) return { conflict: false };
        return bestPivot >= 0 ? { conflict: true, pivot: bestPivot } : { conflict: true };
      };

      const hitA = checkEndpoint(a, b);
      if (hitA.conflict) {
        return hitA.pivot !== undefined
          ? { conflict: true, rerouteVia: [hitA.pivot, b] }
          : { conflict: true };
      }
      const hitB = checkEndpoint(b, a);
      if (hitB.conflict) {
        return hitB.pivot !== undefined
          ? { conflict: true, rerouteVia: [a, hitB.pivot] }
          : { conflict: true };
      }
      return { conflict: false };
    };

    // Helper: add an overland edge (u, v) with Intermediate Hub Splitting (< 15° forward cone)
    // AND Hub Departure-Angle Fan Guard (< 13.5°), reusing existing edges seamlessly!
    const addOverlandEdgeClean = (
      u: number,
      v: number,
      opts: {
        preferredKind?: RouteKind;
        isMst: boolean;
        isPreferred?: boolean;
        allowNarrowFan?: boolean;
        depth?: number;
      },
    ): boolean => {
      const depth = opts.depth ?? 0;
      if (u === v || depth > 8) return false;

      const subEdges = splitEdgeViaIntermediateHubs(
        u,
        v,
        nodes,
        nodeLandComp,
        hasUsableLandTerrain,
      );

      let allConnected = true;
      for (let s = 0; s < subEdges.length; s += 1) {
        const [a, b] = subEdges[s];
        const pk = makeSettlementPairKey(nodes[a].id, nodes[b].id);
        if (selectedPairKeys.has(pk)) {
          // Reuse existing edge seamlessly (upgrade to railway if requested)
          if (opts.preferredKind === 'railway') {
            const exSpec = selectedEdges.find(
              (e) => makeSettlementPairKey(nodes[e.u].id, nodes[e.v].id) === pk,
            );
            if (exSpec && !exSpec.forceSea && exSpec.preferredKind !== 'air_lane') {
              exSpec.preferredKind = 'railway';
            }
          }
          dsu.union(a, b);
          continue;
        }

        // Hub Departure-Angle Fan Guard: prevent < 12° parallel rays leaving the same hub
        if (!opts.allowNarrowFan) {
          const fanCheck = inspectHubDepartureFan(a, b);
          if (fanCheck.conflict) {
            if (fanCheck.rerouteVia) {
              const [ra, rb] = fanCheck.rerouteVia;
              const rerouted = addOverlandEdgeClean(ra, rb, {
                ...opts,
                depth: depth + 1,
              });
              if (!rerouted || dsu.find(a) !== dsu.find(b)) {
                allConnected = false;
              }
              continue;
            }
            allConnected = false;
            continue;
          }
        }

        if (plannedChordGuard.chordCrossesAny(nodes[a].position, nodes[b].position)) {
          allConnected = false;
          continue;
        }

        selectedPairKeys.add(pk);
        plannedChordGuard.addChord(nodes[a].position, nodes[b].position);
        addIncidentLand(a, b);
        dsu.union(a, b);
        selectedEdges.push({
          u: a,
          v: b,
          preferredKind: opts.preferredKind,
          forceSea: false,
          isMst: opts.isMst,
          isPreferred: opts.isPreferred,
        });
      }

      return allConnected && dsu.find(u) === dsu.find(v);
    };

    // 2B. Prioritize mounted Worldbook `preferredPairs` shortest-first with Intermediate Hub Splitting!
    if (options?.preferredPairs && options.preferredPairs.length > 0) {
      interface ResolvedPrefPair {
        u: number;
        v: number;
        requestedKind: RouteKind;
        rawDist: number;
        origIdx: number;
      }
      const resolvedPrefs: ResolvedPrefPair[] = [];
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
        const requestedKind = pref.kind ?? 'road';
        if (requestedKind === 'railway') {
          preferredRailNodeIds.add(nodes[u].id);
          preferredRailNodeIds.add(nodes[v].id);
        }
        resolvedPrefs.push({
          u,
          v,
          requestedKind,
          rawDist: dist(nodes[u].position, nodes[v].position),
          origIdx: i,
        });
      }
      // Shortest-first ensures inner hubs are anchored before outer rays split through them
      resolvedPrefs.sort((a, b) => a.rawDist - b.rawDist || a.origIdx - b.origIdx);

      for (let i = 0; i < resolvedPrefs.length; i += 1) {
        const rp = resolvedPrefs[i];
        if (rp.requestedKind === 'road' || rp.requestedKind === 'railway') {
          addOverlandEdgeClean(rp.u, rp.v, {
            preferredKind: rp.requestedKind,
            isMst: true,
            isPreferred: true,
          });
        } else {
          const pk = makeSettlementPairKey(nodes[rp.u].id, nodes[rp.v].id);
          if (selectedPairKeys.has(pk)) continue;
          selectedPairKeys.add(pk);
          dsu.union(rp.u, rp.v);
          selectedEdges.push({
            u: rp.u,
            v: rp.v,
            preferredKind: rp.requestedKind,
            forceSea: rp.requestedKind === 'sea_lane',
            isMst: true,
            isPreferred: true,
          });
        }
      }
    }

    // 3A. Kruskal's Minimum Spanning Tree — strict planar crossing guard + < 13.5° Hub Fan Guard first
    for (let i = 0; i < allPairs.length; i += 1) {
      const edge = allPairs[i];
      if (dsu.find(edge.u) === dsu.find(edge.v)) continue;
      addOverlandEdgeClean(edge.u, edge.v, {
        isMst: true,
      });
    }

    // 3B. Safety Net: if any two settlements remain disconnected after the strict pass, bridge via
    //     the shortest crossing-free pair (relaxing fan guard only as a last resort)
    for (let i = 0; i < allPairs.length; i += 1) {
      const edge = allPairs[i];
      if (dsu.find(edge.u) === dsu.find(edge.v)) continue;

      if (!addOverlandEdgeClean(edge.u, edge.v, { isMst: true, allowNarrowFan: true })) {
        if (dsu.find(edge.u) !== dsu.find(edge.v)) {
          const pk = makeSettlementPairKey(nodes[edge.u].id, nodes[edge.v].id);
          if (!selectedPairKeys.has(pk)) {
            selectedPairKeys.add(pk);
            dsu.union(edge.u, edge.v);
            plannedChordGuard.addChord(nodes[edge.u].position, nodes[edge.v].position);
            addIncidentLand(edge.u, edge.v);
            selectedEdges.push({
              u: edge.u,
              v: edge.v,
              forceSea: false,
              isMst: true,
            });
          }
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
        includeSeaLanes &&
        nodes[u].kind === 'port' &&
        nodes[v].kind === 'port';

      // Pass 4A: Strict Gabriel-graph loops with Planar Crossing + Departure-Angle Fan Guard
      for (let i = 0; i < allPairs.length && addedLoops < maxExtraLoops; i += 1) {
        const edge = allPairs[i];
        if (edge.rawDist > maxLoopDist) continue;
        if (isBackdropPortPairReservedForSea(edge.u, edge.v)) continue;
        const pk = makeSettlementPairKey(nodes[edge.u].id, nodes[edge.v].id);
        if (selectedPairKeys.has(pk)) continue;
        if (!passesEmptyCircle(edge, 0.999)) continue;
        if (plannedChordGuard.chordCrossesAny(nodes[edge.u].position, nodes[edge.v].position)) {
          continue;
        }
        if (inspectHubDepartureFan(edge.u, edge.v).conflict) continue;

        selectedPairKeys.add(pk);
        selectedEdges.push({ u: edge.u, v: edge.v, forceSea: false, isMst: false });
        plannedChordGuard.addChord(nodes[edge.u].position, nodes[edge.v].position);
        addIncidentLand(edge.u, edge.v);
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
          if (edge.rawDist > secondaryMaxDist) continue;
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
          if (inspectHubDepartureFan(edge.u, edge.v).conflict) continue;

          selectedPairKeys.add(pk);
          selectedEdges.push({ u: edge.u, v: edge.v, forceSea: false, isMst: false });
          plannedChordGuard.addChord(nodes[edge.u].position, nodes[edge.v].position);
          addIncidentLand(edge.u, edge.v);
          addedLoops += 1;
        }
      }
    }

    // Backdrop-only selection has no relief or coastlines to sample.
    if (enableRailBackbone) {
      const planarOverlandPool: PlanarOverlandEdgeInput[] = [...existingOverlandEdges];
      for (let i = 0; i < selectedEdges.length; i += 1) {
        const se = selectedEdges[i];
        if (se.forceSea || se.preferredKind === 'air_lane' || se.preferredKind === 'sea_lane') {
          continue;
        }
        planarOverlandPool.push({
          u: se.u,
          v: se.v,
          isPreferredRail: se.preferredKind === 'railway',
        });
      }
      const railBackboneKeys = computeConnectedRailBackboneEdgeKeys(
        nodes,
        nodeLandComp,
        planarOverlandPool,
        terrain,
        hasUsableLandTerrain,
        {
          preferredRailNodeIds,
          maxRingLoops: options?.maxExtraLoops === 0 ? 0 : 2,
        },
      );
      for (let i = 0; i < selectedEdges.length; i += 1) {
        const se = selectedEdges[i];
        if (se.forceSea || se.preferredKind === 'air_lane' || se.preferredKind === 'sea_lane') {
          continue;
        }
        const pk = makeSettlementPairKey(nodes[se.u].id, nodes[se.v].id);
        if (railBackboneKeys.has(pk)) {
          se.preferredKind = 'railway';
        }
      }
    }
  }

  // Maritime shipping lanes between coastal ports (scaled by density)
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
  // Materialize railways FIRST (seeding valley trunks for 0.28x discount), then primary MST roads,
  // then regional road loops, then sea/air corridors.
  const materializeOrder = selectedEdges
    .map((spec, origIdx) => ({ spec, origIdx }))
    .sort((a, b) => {
      const rank = (s: PlannedEdgeSpec): number => {
        if (s.preferredKind === 'railway') return 0;
        if (!s.forceSea && s.preferredKind !== 'sea_lane' && s.preferredKind !== 'air_lane') {
          return s.isMst ? 1 : 2;
        }
        return 3;
      };
      return rank(a.spec) - rank(b.spec) || a.origIdx - b.origIdx;
    });

  // Precompute planned overland hub degrees for clean 3-tier road classification
  const overlandDegreeById = new Map<string, number>();
  for (const [nIdx, nbs] of incidentLandNeighbors.entries()) {
    overlandDegreeById.set(nodes[nIdx].id, nbs.size);
  }

  const plannedPairs = new Set<string>();

  const routesToCreate: RouteCreateInput[] = [];
  let skippedExistingPairs = 0;
  let routeSeq = existingRoutes.length + 1;

  for (let i = 0; i < materializeOrder.length; i += 1) {
    const { u, v, preferredKind, forceSea, isMst, terrainPoints, royal, span } = materializeOrder[i].spec;
    const from = nodes[u];
    const to = nodes[v];
    const pk = makeSettlementPairKey(from.id, to.id);

    const modeKey=(preferredKind??(forceSea?'sea_lane':'road'))+pk;
    if (plannedPairs.has(modeKey)) continue;
    plannedPairs.add(modeKey);

    if (hasUsableLandTerrain ? existingModes.has(modeKey) : existingPairs.has(pk)) {
      skippedExistingPairs += 1;
      continue;
    }

    const pairHash = deterministicPairHash(from.id, to.id);
    let kind: RouteKind = preferredKind ?? (forceSea ? 'sea_lane' : 'road');
    if (!enableRailBackbone && kind === 'railway') kind = 'road';
    let surveyedPair=false;
    let waypoints: Vec2[] | null = null;

    if (terrainPoints) {
      waypoints = terrainPoints;
    } else if (kind === 'air_lane') {
      waypoints = buildAirLaneArc(from.position, to.position, { width, height });
    } else if (kind === 'sea_lane') {
      if (!includeSeaLanes && !preferredKind) continue;
      if (hasUsableLandTerrain) {
        // Strict water-only sea lane: NEVER emit land-sailing fallback boats over dry terrain!
        const surveyed=sail?.(from.position,to.position);
        // Distinct requested destinations may share one harbour fairway.
        surveyedPair=!!surveyed && preferredKind==='sea_lane';
        waypoints = surveyed!==undefined?surveyed:findTerrainPath(terrain, from.position, to.position, 'sea_lane', {
          allowFallback: false,
        });
        if (!waypoints || waypoints.length < 2) {
          continue;
        }
        if (waypoints.length === 2) {
          const gentleSea = buildGentleBackdropWaypoints(
            from.position,
            to.position,
            width,
            height,
            pairHash,
            true,
          );
          const validatedGentle = pullbackAndValidateSeaLane(gentleSea, terrain);
          if (validatedGentle) waypoints = validatedGentle;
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
      // Terrain itineraries already carry their vertices. This path is for an unsculpted canvas.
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
    }

    if (!waypoints || waypoints.length < 2) continue;

    // Only planar backdrop strokes and sea/air lanes use proximity dedup.
    // Land routes on a mesh share exact segments and can branch at a junction.
    const required = kind === 'railway' || (kind === 'road' && isMst && existingDsu.find(u) !== existingDsu.find(v));
    if (!terrainPoints && !required && !surveyedPair && guard.isParallelDuplicate(waypoints, kind, from.position, to.position)) {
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

    const roadTier =
      kind === 'road'
        ? (royal || preferredKind === 'railway' ? 1 : classifyOverlandRoadTier(from, to, overlandDegreeById))
        : undefined;

    routesToCreate.push({
      name: generateRouteName(kind, from.name, to.name, routeSeq++),
      kind,
      status: 'active',
      fromId: from.id,
      toId: to.id,
      waypoints,
      source: 'generated',
      ...(span ? {summary:'资料指定'+(span.kind==='bridge'?'桥梁':'隧道')+'，两岸接点按地形估算'} : {}),
      ...(roadTier !== undefined || span ? { extensions: { 'wms.routing': { roadTier, ...(span?{span}:{}) } } } : {}),
    });
  }

  // Post-materialization rail backbone connectivity invariant:
  // Bridges any fragmented railway components and connects any overland-reachable capital/city
  // via verified materialized road corridors (0 new crossings, 0 water cuts, 0 < 12° rays).
  let upgradeRouteIds: string[] = [];
  if (enableRailBackbone && !hasUsableLandTerrain) {
    upgradeRouteIds = repairMaterializedRailBackboneConnectivity(
      nodes,
      nodeLandComp,
      routesToCreate,
      existingRoutes,
      hasUsableLandTerrain,
    );
  }

  const unserved:NonNullable<SmartRoadCompletionResult['unserved']>=[];
  if (hasUsableLandTerrain && options?.preferredPairs?.length) {
    const service=[new DisjointSet(nodes.length),new DisjointSet(nodes.length)];
    const index=new Map(nodes.map((s,i)=>[s.id,i]));
    for(const route of [...existingRoutes,...routesToCreate]) {
      if(!route.fromId || !route.toId || !['road','railway'].includes(route.kind)) continue;
      const from=index.get(route.fromId),to=index.get(route.toId);
      if(from!==undefined && to!==undefined) service[Number(route.kind==='railway')].union(from,to);
    }
    for(const pair of options.preferredPairs) {
      if(pair.kind==='sea_lane' || pair.kind==='air_lane') continue;
      const a=resolveSettlementIndexByName(pair.fromName,nodes,exactNameMap,normalizedNameMap);
      const b=resolveSettlementIndexByName(pair.toName,nodes,exactNameMap,normalizedNameMap);
      const graph=service[Number(pair.kind==='railway' && enableRailBackbone)];
      if(a<0 || b<0) unserved.push({...pair,reason:'unknown_endpoint'});
      else if(graph.find(a)!==graph.find(b)) unserved.push({...pair,
        reason:nodeLandComp[a]!==nodeLandComp[b]?'separated_land':'no_path'});
    }
  }
  return { routesToCreate, skippedExistingPairs, upgradeRouteIds, ...(unserved.length?{unserved}:{}) };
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

  // Precompute landmasses already containing active settlements so rural villages prefer
  // reachable inhabited continents/islands instead of spawning stranded on empty rocks.
  const populatedLandComps = new Set<number>();
  if (hasUsableLandTerrain) {
    for (const s of existingSettlements) {
      if (s.status === 'ruined') continue;
      const cid = scene.mesh.findCell(s.position[0], s.position[1]);
      if (cid >= 0 && landComponentByCell[cid] >= 0) {
        populatedLandComps.add(landComponentByCell[cid]);
      }
    }
  }
  const villageCompBonus = (c: HabitableCell): number => {
    if (!hasUsableLandTerrain || populatedLandComps.size === 0) return 0;
    const comp = landComponentByCell[c.cellId];
    return comp >= 0 && populatedLandComps.has(comp) ? 6.0 : -8.0;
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
        let sc = 2.0 + villageCompBonus(c);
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
    // Narrow valleys can have fewer viable plots than industrial targets. Reserve
    // one reachable food source before mining towns consume every accessible site.
    const placeSupply = (count: number) => pickBestCells(
      count,
      (c) => {
        let sc = 2.0 + villageCompBonus(c);
        if (c.biome === 'farmland' || c.biome === 'grassland') sc += 3.2;
        if (c.nearRiver) sc += 2.4;
        if (c.aboveSea < 0.32) sc += 1.5;
        return sc;
      },
      'village',
      { popRange: [1_200, 5_500], importance: 2, summary: '铁道沿线农牧补给村镇' },
    );
    const available = maxNew - placeSupply(1);
    const miningTownQuota = Math.min(available, Math.max(2, Math.round(maxNew * 0.5)));
    const portQuota = hasUsableLandTerrain ? Math.min(available-miningTownQuota, Math.max(1, Math.round(maxNew * 0.3))) : 0;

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
    if (portQuota > 0) {
      pickBestCells(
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

    // Allocate unfilled industrial and port slots to additional supply sites.
    placeSupply(maxNew - settlementsToCreate.length);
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
        villageCompBonus(c) +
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

  // --- Era Trunk Infrastructure & Rural Village Branch Roads (ALL eras!) ---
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
  const combinedById = new Map<string, (typeof combinedNodes)[number]>();
  for (const nd of combinedNodes) combinedById.set(nd.id, nd);
  const guard = new LandRoutePlanarGuard();
  const existingPairs = new Set<string>();
  const incidentLandById = new Map<string, Set<string>>();
  const existingRailServedIds = new Set<string>();

  const recordIncidentLand = (idA: string, idB: string): void => {
    let sa = incidentLandById.get(idA);
    if (!sa) {
      sa = new Set<string>();
      incidentLandById.set(idA, sa);
    }
    sa.add(idB);
    let sb = incidentLandById.get(idB);
    if (!sb) {
      sb = new Set<string>();
      incidentLandById.set(idB, sb);
    }
    sb.add(idA);
  };

  const ERA_FAN_GUARD_RAD = (13.5 * Math.PI) / 180;
  const hasEraNarrowHubFanConflict = (idA: string, idB: string): boolean => {
    const nodeA = combinedById.get(idA);
    const nodeB = combinedById.get(idB);
    if (!nodeA || !nodeB) return false;
    const checkEnd = (hubId: string, hubPos: Vec2, otherId: string, otherPos: Vec2): boolean => {
      const nbs = incidentLandById.get(hubId);
      if (!nbs || nbs.size === 0) return false;
      for (const wId of nbs) {
        if (wId === otherId) continue;
        const wNode = combinedById.get(wId);
        if (!wNode) continue;
        if (computeHubDepartureAngleRad(hubPos, otherPos, wNode.position) < ERA_FAN_GUARD_RAD) {
          return true;
        }
      }
      return false;
    };
    return (
      checkEnd(idA, nodeA.position, idB, nodeB.position) ||
      checkEnd(idB, nodeB.position, idA, nodeA.position)
    );
  };

  for (const r of doc.layers.routes) {
    if (r.fromId && r.toId) {
      existingPairs.add(makeSettlementPairKey(r.fromId, r.toId));
      if (r.kind === 'road' || r.kind === 'railway') {
        recordIncidentLand(r.fromId, r.toId);
      }
      if (r.kind === 'railway') {
        existingRailServedIds.add(r.fromId);
        existingRailServedIds.add(r.toId);
      }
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

  if (era === 'steam' || era === 'modern' || era === 'mixed') {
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
        // If a connected railway backbone already exists, extend from it cleanly rather than spawning an isolated fragment
        if (
          existingRailServedIds.size > 0 &&
          !existingRailServedIds.has(a.id) &&
          !existingRailServedIds.has(b.id)
        ) {
          continue;
        }
        if (hasEraNarrowHubFanConflict(a.id, b.id)) continue;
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
        recordIncidentLand(a.id, b.id);
        existingRailServedIds.add(a.id);
        existingRailServedIds.add(b.id);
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
        const rankedHubs = [...fallbackHubs].sort(
          (h1, h2) => dist(sat.position, h1.position) - dist(sat.position, h2.position),
        );
        for (let h = 0; h < rankedHubs.length; h += 1) {
          const nearestHub = rankedHubs[h];
          const pk = makeSettlementPairKey(sat.id!, nearestHub.id);
          if (existingPairs.has(pk)) continue;
          if (hasEraNarrowHubFanConflict(sat.id!, nearestHub.id)) continue;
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
          recordIncidentLand(sat.id!, nearestHub.id);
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
            extensions: { 'wms.routing': { roadTier: nearestHub.kind === 'capital' ? 1 : 2 } },
          });
          addedHighways += 1;
          break;
        }
      }
    }
  }

  // D. Connect EVERY newly added era village (across fantasy / steam / mixed / modern)
  //    to its nearest reachable settlement on the same landmass via a crossing-free branch road!
  if (combinedNodes.length >= 2) {
    const connectedNewIds = new Set<string>();
    for (const r of routesToCreate) {
      if (r.fromId) connectedNewIds.add(r.fromId);
      if (r.toId) connectedNewIds.add(r.toId);
    }

    const newVillages = settlementsToCreate.filter(
      (s) => s.kind === 'village' && s.status !== 'ruined' && Boolean(s.id),
    );
    const nodeCompMap = new Map<string, number>();
    if (hasUsableLandTerrain) {
      for (const nd of combinedNodes) {
        const cid = scene.mesh.findCell(nd.position[0], nd.position[1]);
        nodeCompMap.set(nd.id, cid >= 0 ? landComponentByCell[cid] : -1);
      }
    }

    for (const vil of newVillages) {
      const vid = vil.id!;
      if (connectedNewIds.has(vid)) continue;
      const vComp = hasUsableLandTerrain ? (nodeCompMap.get(vid) ?? -1) : 0;

      // Rank candidate targets on the same landmass by distance (preferring already-connected / existing hubs)
      const targets = combinedNodes
        .filter((nd) => {
          if (nd.id === vid) return false;
          if (hasUsableLandTerrain && vComp >= 0) {
            return (nodeCompMap.get(nd.id) ?? -1) === vComp;
          }
          return true;
        })
        .map((nd) => ({
          node: nd,
          d: dist(vil.position, nd.position),
          isExisting: existingSettlements.some((es) => es.id === nd.id),
        }))
        .sort(
          (a, b) =>
            a.d * (a.isExisting ? 0.92 : 1.0) - b.d * (b.isExisting ? 0.92 : 1.0) ||
            a.node.id.localeCompare(b.node.id),
        );

      let linked = false;
      const maxDirectTargets = Math.min(24, targets.length);
      // Pass 1: strictly honor < 13.5° Hub Departure-Angle Fan Guard; Pass 2: relax only if boxed in
      for (let pass = 0; pass < 2 && !linked; pass += 1) {
        for (let tIdx = 0; tIdx < maxDirectTargets; tIdx += 1) {
          const target = targets[tIdx].node;
          const pk = makeSettlementPairKey(vid, target.id);
          if (existingPairs.has(pk)) continue;
          if (pass === 0 && hasEraNarrowHubFanConflict(vid, target.id)) continue;

          const branchPath = synthesizeNonCrossingLandPath(
            terrain,
            hasUsableLandTerrain,
            guard,
            vid,
            target.id,
            vil.position,
            target.position,
            'road',
            width,
            height,
            deterministicPairHash(vid, target.id),
            {
              allowWaterFallback: false,
              settlementPositions: combinedPositions,
            },
          );
          if (!branchPath || branchPath.length < 2) continue;

          existingPairs.add(pk);
          recordIncidentLand(vid, target.id);
          connectedNewIds.add(vid);
          connectedNewIds.add(target.id);
          guard.addRoute({
            fromId: vid,
            toId: target.id,
            startPos: vil.position,
            endPos: target.position,
            waypoints: branchPath,
            kind: 'road',
          });
          routesToCreate.push({
            name: generateRouteName('road', vil.name, target.name, routeSeq++),
            kind: 'road',
            status: 'active',
            fromId: vid,
            toId: target.id,
            waypoints: branchPath,
            source: 'generated',
            extensions: { 'wms.routing': { roadTier: 3 } },
          });
          linked = true;
          break;
        }
      }

      // [RG-P1-6] Guarded boxed-in village fallback: scan remaining same-landmass targets using
      // strict `forbiddenEdgeCheck` + `skipChaikin: true` + `guard.findCrossedLandRoutes === 0`
      // so boxed-in villages still link cleanly without EVER emitting an unguarded X-crossing!
      if (!linked && targets.length > 0) {
        const trunkCells = hasUsableLandTerrain
          ? guard.collectTrunkTraversedCells(terrain.mesh)
          : undefined;
        for (let tIdx = 0; tIdx < targets.length && !linked; tIdx += 1) {
          const target = targets[tIdx].node;
          const pk = makeSettlementPairKey(vid, target.id);
          if (existingPairs.has(pk)) continue;
          const forbiddenEdgeCheck = guard.createEdgeCrossingPredicate(
            vid,
            target.id,
            vil.position,
            target.position,
          );
          const guardedFallback = findTerrainPath(
            terrain,
            vil.position,
            target.position,
            'road',
            {
              allowFallback: false,
              forbiddenEdgeCheck,
              preferredCorridorCells: trunkCells && trunkCells.size > 0 ? trunkCells : undefined,
              corridorDiscount: 0.28,
              skipChaikin: true,
            },
          );
          if (
            guardedFallback &&
            guardedFallback.length >= 2 &&
            guard.findCrossedLandRoutes(
              guardedFallback,
              vid,
              target.id,
              vil.position,
              target.position,
              combinedPositions,
            ).length === 0
          ) {
            existingPairs.add(pk);
            connectedNewIds.add(vid);
            connectedNewIds.add(target.id);
            guard.addRoute({
              fromId: vid,
              toId: target.id,
              startPos: vil.position,
              endPos: target.position,
              waypoints: guardedFallback,
              kind: 'road',
            });
            routesToCreate.push({
              name: generateRouteName('road', vil.name, target.name, routeSeq++),
              kind: 'road',
              status: 'active',
              fromId: vid,
              toId: target.id,
              waypoints: guardedFallback,
              source: 'generated',
              extensions: { 'wms.routing': { roadTier: 3 } },
            });
            linked = true;
          }
        }
      }
    }
  }

  return {
    settlementsToCreate,
    routesToCreate,
    skippedCount,
  };
}
