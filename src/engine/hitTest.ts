/**
 * World Map Studio — Layered Precision Hit-Testing (`hitTest`)
 *
 * Pure TypeScript, zero DOM dependencies.
 * Priority hierarchy (respecting optional `layerVisibility` filtering):
 *   overlay > settlement > annotation > route > region (labelAnchor) > province > realm > region (geometry) > cell > none
 * Uses O(1) amortized `scene.mesh.findCell` and always attaches `terrainInfo` when inside bounds.
 */

import type {
  HitTestOptions,
  HitTestResult,
  RenderScene,
  TerrainPointInfo,
} from '../schema/engine-contract';
import type { RegionEntity, TransientOverlayPin, Vec2 } from '../schema/types';
import {
  dist,
  distanceToPolyline,
  pointInPolygon,
  pointInPolygonWithHoles,
  polygonArea,
} from './geometry';
import {
  computeAirLaneArcPolyline,
  smoothCentripetalPolyline,
} from './pathfinding';


// The rendered arc and its bounds are shared by all pointer events for an immutable route.
type Route = RenderScene['routes'][number];
const curves = new WeakMap<Route, {points: Vec2[]; x0:number; x1:number; y0:number; y1:number}>();
function routeCurve(route: Route) {
  const previous = curves.get(route);
  if (previous) return previous;
  const curvePoints =
    route.kind === 'air_lane'
      ? route.extensions?.['wms.planRef']?.kind === 'air_lane' ? route.waypoints : computeAirLaneArcPolyline(route.waypoints)
      : route.waypoints.length > 2
        ? smoothCentripetalPolyline(route.waypoints, 4)
        : route.waypoints;
  let x0=Infinity, y0=Infinity, x1=-Infinity, y1=-Infinity;
  for (const [x,y] of curvePoints) {
    x0=Math.min(x0,x); x1=Math.max(x1,x); y0=Math.min(y0,y); y1=Math.max(y1,y);
  }
  const curve={points:curvePoints,x0,x1,y0,y1};
  curves.set(route,curve);
  return curve;
}

export interface ExtendedHitTestOptions extends HitTestOptions {
  /** Optional current viewport scale so world-tier hidden roads / feeder air lanes never ghost-hit. */
  viewportScale?: number;
  selectedEntityId?: string | null;
  highlightedEntityIds?: ReadonlySet<string>;
}

function findRegionAnchorHit(
  regions: readonly RegionEntity[],
  pt: Vec2,
  anchorTolerance: number,
): { id: string; distance: number } | null {
  let bestId: string | null = null;
  let bestDist = Infinity;

  for (let i = 0; i < regions.length; i++) {
    const region = regions[i];
    const d = dist(pt, region.labelAnchor);
    if (d <= anchorTolerance && d < bestDist) {
      bestDist = d;
      bestId = region.id;
    }
  }

  return bestId !== null ? { id: bestId, distance: bestDist } : null;
}

function findRegionGeometryHit(
  regions: readonly RegionEntity[],
  pt: Vec2,
  lineTolerance: number,
): { id: string; distance: number } | null {
  let bestLineId: string | null = null;
  let bestLineDist = Infinity;
  let bestPolyId: string | null = null;
  let bestPolyArea = Infinity;

  for (let i = 0; i < regions.length; i++) {
    const region = regions[i];
    const geom = region.geometry;
    if (geom.type === 'LineString') {
      if (geom.coordinates.length < 2) continue;
      const d = distanceToPolyline(pt, geom.coordinates);
      if (d <= lineTolerance && d < bestLineDist) {
        bestLineDist = d;
        bestLineId = region.id;
      }
    } else if (geom.type === 'Polygon') {
      if (geom.coordinates.length > 0 && pointInPolygonWithHoles(pt, geom.coordinates)) {
        const area = polygonArea(geom.coordinates[0]);
        if (area < bestPolyArea) {
          bestPolyArea = area;
          bestPolyId = region.id;
        }
      }
    } else if (geom.type === 'MultiPolygon') {
      for (let p = 0; p < geom.coordinates.length; p++) {
        const poly = geom.coordinates[p];
        if (poly.length > 0 && pointInPolygonWithHoles(pt, poly)) {
          const area = polygonArea(poly[0]);
          if (area < bestPolyArea) {
            bestPolyArea = area;
            bestPolyId = region.id;
          }
          break;
        }
      }
    }
  }

  if (bestLineId !== null) {
    return { id: bestLineId, distance: bestLineDist };
  }
  if (bestPolyId !== null) {
    return { id: bestPolyId, distance: 0 };
  }
  return null;
}

export function hitTest(
  scene: RenderScene,
  worldPoint: Vec2,
  tolerance = 14,
  overlays: readonly TransientOverlayPin[] = [],
  options?: ExtendedHitTestOptions,
): HitTestResult {
  const safeTolerance = Math.max(2, Number.isFinite(tolerance) ? tolerance : 14);
  const [wx, wy] = worldPoint;
  const pt: Vec2 = [wx, wy];

  const vis = options?.layerVisibility;
  const allowSettlements = vis?.settlements !== false;
  const allowAnnotations = vis?.annotations !== false;
  const allowRoutes = vis?.routes !== false;
  const allowProvinces = vis?.provinces !== false;
  const allowRealms = vis?.realms !== false;
  const allowLabels = vis?.labels !== false;
  const allowTerrain = vis?.terrain !== false;
  const allowRegions =
    options?.includeRegions !== false && (allowTerrain || allowLabels);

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
        ...(cell.waterDepthMeters !== undefined
          ? { waterDepthMeters: cell.waterDepthMeters }
          : {}),
        ...(cell.bathymetryZone !== undefined
          ? { bathymetryZone: cell.bathymetryZone }
          : {}),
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
  if (allowSettlements && scene.settlements.length > 0) {
    let bestId: string | null = null;
    let bestDist = Infinity;
    for (let i = 0; i < scene.settlements.length; i++) {
      const s = scene.settlements[i];
      const radius =
        s.kind === 'capital'
          ? safeTolerance * 1.25
          : s.kind === 'city' || s.kind === 'airport'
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
  if (allowAnnotations && scene.annotations.length > 0) {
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

  // 4. Routes (true parabolic air_lane arc + centripetal spline distance; ignores hidden routes)
  if (allowRoutes && scene.routes.length > 0) {
    const routeTol = Math.max(6, safeTolerance * 0.7);
    const hasStreetLayout = Boolean(scene.streetLayout);
    const isWorldLod =
      options?.viewportScale !== undefined &&
      Number.isFinite(options.viewportScale) &&
      options.viewportScale < 0.8;

    let hubIds: Set<string> | null = null;
    if (isWorldLod && scene.settlements.length > 0) {
      hubIds = new Set<string>();
      for (let i = 0; i < scene.settlements.length; i += 1) {
        const s = scene.settlements[i];
        if (s.kind === 'capital' || s.kind === 'airport' || s.kind === 'city') {
          hubIds.add(s.id);
        }
      }
    }

    let bestId: string | null = null;
    let bestDist = Infinity;
    for (let i = 0; i < scene.routes.length; i++) {
      const route = scene.routes[i];
      if (route.waypoints.length < 2) continue;

      // Hidden submap routes (non-manual routes & air_lanes on street-layout cities) never ghost-hit
      if (hasStreetLayout && (route.source !== 'manual' || route.kind === 'air_lane')) {
        continue;
      }

      // Hidden low-zoom world-tier land roads & non-hub feeder air lanes never ghost-hit
      if (isWorldLod) {
        const isBoosted =
          options?.selectedEntityId === route.id ||
          Boolean(options?.highlightedEntityIds?.has(route.id));
        if (!isBoosted) {
          if (route.kind === 'road') continue;
          if (route.kind === 'air_lane' && hubIds && hubIds.size > 0 && route.extensions?.['wms.planRef']?.kind!=='air_lane') {
            const hasEndpointRef = Boolean(route.fromId || route.toId);
            if (hasEndpointRef) {
              const fromIsHub = !route.fromId || hubIds.has(route.fromId);
              const toIsHub = !route.toId || hubIds.has(route.toId);
              if (!fromIsHub || !toIsHub) continue;
            }
          }
        }
      }

      const {points:curvePoints,x0,x1,y0,y1} = routeCurve(route);
      if (wx < x0-routeTol || wx > x1+routeTol || wy < y0-routeTol || wy > y1+routeTol) continue;
      const d = distanceToPolyline(pt, curvePoints);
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

  // 5. Geographic Region label anchor hit (takes precedence over realm fill when clicking a visible region label)
  if (allowRegions && allowLabels && scene.regions.length > 0) {
    const regionAnchorTol = Math.max(safeTolerance * 1.4, 22);
    const anchorHit = findRegionAnchorHit(scene.regions, pt, regionAnchorTol);
    if (anchorHit) {
      return {
        kind: 'region',
        entityId: anchorHit.id,
        layer: 'regions',
        cellId: cellId >= 0 ? cellId : undefined,
        worldPoint: pt,
        distance: anchorHit.distance,
        terrainInfo,
      };
    }
  }

  // 6. Out-of-bounds check
  if (cellId < 0 || !cell || !terrainInfo) {
    return {
      kind: 'none',
      worldPoint: pt,
    };
  }

  // 7. Secondary Province polygon hit (takes precedence over parent realm fill when visible)
  if (allowProvinces && scene.provinces && scene.provinces.length > 0) {
    let bestProvId: string | null = null;
    let bestProvArea = Infinity;
    for (let i = 0; i < scene.provinces.length; i += 1) {
      const prov = scene.provinces[i];
      if (!prov.polygons || prov.polygons.length === 0) continue;
      for (let p = 0; p < prov.polygons.length; p += 1) {
        const poly = prov.polygons[p];
        if (poly.length > 0 && pointInPolygonWithHoles(pt, poly)) {
          const area = prov.area > 0 ? prov.area : polygonArea(poly[0]);
          if (area < bestProvArea) {
            bestProvArea = area;
            bestProvId = prov.id;
          }
          break;
        }
      }
    }
    if (bestProvId !== null) {
      return {
        kind: 'province',
        entityId: bestProvId,
        layer: 'provinces',
        cellId,
        worldPoint: pt,
        distance: 0,
        terrainInfo,
      };
    }
  }

  // 8. Realm territory hit: check materialized/custom realm polygons (respecting holes) first,
  // preferring the smallest enclosing polygon area so clicking an inner enclave inside a hole
  // hits the enclave and never the surrounding ring realm; then fall back to Voronoi cell.realmId.
  if (allowRealms) {
    let bestRealmId: string | null = null;
    let bestRealmArea = Infinity;

    for (let i = 0; i < scene.realms.length; i += 1) {
      const realm = scene.realms[i];
      if (!realm.polygons || realm.polygons.length === 0) continue;
      for (let p = 0; p < realm.polygons.length; p += 1) {
        const poly = realm.polygons[p];
        if (poly.length === 0) continue;
        if (pointInPolygonWithHoles(pt, poly)) {
          let netArea = polygonArea(poly[0]);
          for (let h = 1; h < poly.length; h += 1) {
            netArea -= polygonArea(poly[h]);
          }
          const effectiveArea = netArea > 0 ? netArea : polygonArea(poly[0]);
          if (effectiveArea < bestRealmArea) {
            bestRealmArea = effectiveArea;
            bestRealmId = realm.id;
          }
          break;
        }
      }
    }

    if (bestRealmId !== null) {
      return {
        kind: 'realm',
        entityId: bestRealmId,
        layer: 'realms',
        cellId,
        worldPoint: pt,
        distance: 0,
        terrainInfo,
      };
    }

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
  }

  // 8. Geographic Region geometry hit (Polygon / MultiPolygon containment or LineString distance)
  if (allowRegions && scene.regions.length > 0) {
    const geomHit = findRegionGeometryHit(
      scene.regions,
      pt,
      Math.max(safeTolerance, 14),
    );
    if (geomHit) {
      return {
        kind: 'region',
        entityId: geomHit.id,
        layer: 'regions',
        cellId,
        worldPoint: pt,
        distance: geomHit.distance,
        terrainInfo,
      };
    }
  }

  // 9. Fallback to raw terrain/water Voronoi cell hit
  return {
    kind: 'cell',
    layer: 'terrain',
    cellId,
    worldPoint: pt,
    distance: 0,
    terrainInfo,
  };
}
