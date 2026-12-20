/**
 * World Map Studio — Layered Precision Hit-Testing (`hitTest`)
 *
 * Pure TypeScript, zero DOM dependencies.
 * Priority hierarchy:
 *   overlay > settlement > annotation > route (point-to-polyline distance) > realm / cell
 * Uses O(1) amortized `scene.mesh.findCell` and always attaches `terrainInfo` when inside bounds.
 */

import type {
  HitTestResult,
  RenderScene,
  TerrainPointInfo,
} from '../schema/engine-contract';
import type { TransientOverlayPin, Vec2 } from '../schema/types';
import { dist, distanceToPolyline, pointInPolygon } from './geometry';

export function hitTest(
  scene: RenderScene,
  worldPoint: Vec2,
  tolerance = 14,
  overlays: readonly TransientOverlayPin[] = [],
): HitTestResult {
  const safeTolerance = Math.max(2, Number.isFinite(tolerance) ? tolerance : 14);
  const [wx, wy] = worldPoint;
  const pt: Vec2 = [wx, wy];

  // Resolve underlying Voronoi cell & terrainInfo upfront (O(1) amortized)
  const cellId = scene.mesh.findCell(wx, wy);
  const cell = cellId >= 0 ? scene.cells[cellId] : undefined;
  const terrainInfo: TerrainPointInfo | undefined = cell
    ? {
        isLand: cell.isLand,
        isLake: cell.isLake,
        elevation: cell.elevation,
        biome: cell.biome,
        realmId: cell.realmId,
      }
    : undefined;

  // 1. Transient Overlay Pins (highest interactive priority)
  if (overlays.length > 0) {
    const overlayTol = Math.max(safeTolerance, 16);
    let bestPin: TransientOverlayPin | null = null;
    let bestDist = Infinity;
    for (let i = 0; i < overlays.length; i++) {
      const pin = overlays[i];
      const d = dist(pt, pin.position);
      if (d <= overlayTol && d < bestDist) {
        bestDist = d;
        bestPin = pin;
      }
    }
    if (bestPin) {
      return {
        kind: 'overlay',
        entityId: bestPin.id,
        layer: 'overlays',
        cellId: cellId >= 0 ? cellId : undefined,
        worldPoint: pt,
        distance: bestDist,
        terrainInfo,
      };
    }
  }

  // 2. Settlements (weighted slightly by settlement kind)
  if (scene.settlements.length > 0) {
    let bestId: string | null = null;
    let bestDist = Infinity;
    for (let i = 0; i < scene.settlements.length; i++) {
      const s = scene.settlements[i];
      const radius =
        s.kind === 'capital'
          ? safeTolerance * 1.25
          : s.kind === 'city'
            ? safeTolerance * 1.1
            : safeTolerance * 0.95;
      const d = dist(pt, s.position);
      if (d <= radius && d < bestDist) {
        bestDist = d;
        bestId = s.id;
      }
    }
    if (bestId !== null) {
      return {
        kind: 'settlement',
        entityId: bestId,
        layer: 'settlements',
        cellId: cellId >= 0 ? cellId : undefined,
        worldPoint: pt,
        distance: bestDist,
        terrainInfo,
      };
    }
  }

  // 3. Annotations (point distance or area polygon hit)
  if (scene.annotations.length > 0) {
    let bestId: string | null = null;
    let bestDist = Infinity;
    for (let i = 0; i < scene.annotations.length; i++) {
      const ann = scene.annotations[i];
      if (ann.kind === 'area' && ann.polygon && ann.polygon.length >= 3) {
        if (pointInPolygon(pt, ann.polygon)) {
          bestId = ann.id;
          bestDist = 0;
          break;
        }
      }
      const d = dist(pt, ann.position);
      if (d <= safeTolerance && d < bestDist) {
        bestDist = d;
        bestId = ann.id;
      }
    }
    if (bestId !== null) {
      return {
        kind: 'annotation',
        entityId: bestId,
        layer: 'annotations',
        cellId: cellId >= 0 ? cellId : undefined,
        worldPoint: pt,
        distance: bestDist,
        terrainInfo,
      };
    }
  }

  // 4. Routes (exact point-to-polyline segment distance)
  if (scene.routes.length > 0) {
    const routeTol = Math.max(6, safeTolerance * 0.7);
    let bestId: string | null = null;
    let bestDist = Infinity;
    for (let i = 0; i < scene.routes.length; i++) {
      const route = scene.routes[i];
      if (route.waypoints.length < 2) continue;
      const d = distanceToPolyline(pt, route.waypoints);
      if (d <= routeTol && d < bestDist) {
        bestDist = d;
        bestId = route.id;
      }
    }
    if (bestId !== null) {
      return {
        kind: 'route',
        entityId: bestId,
        layer: 'routes',
        cellId: cellId >= 0 ? cellId : undefined,
        worldPoint: pt,
        distance: bestDist,
        terrainInfo,
      };
    }
  }

  // 5. Out-of-bounds check
  if (cellId < 0 || !cell || !terrainInfo) {
    return {
      kind: 'none',
      worldPoint: pt,
    };
  }

  // 6. Realm territory hit (via O(1) Voronoi cell lookup)
  if (cell.realmId !== null) {
    return {
      kind: 'realm',
      entityId: cell.realmId,
      layer: 'realms',
      cellId,
      worldPoint: pt,
      distance: 0,
      terrainInfo,
    };
  }

  // 7. Fallback to raw terrain/water Voronoi cell hit
  return {
    kind: 'cell',
    layer: 'terrain',
    cellId,
    worldPoint: pt,
    distance: 0,
    terrainInfo,
  };
}
