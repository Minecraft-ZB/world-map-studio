/**
 * World Map Studio — Four-Layer Temporal World Evaluator (`src/bridge/evaluator.ts`)
 *
 * 100% pure TypeScript, zero React / DOM / browser dependencies.
 * Evaluates a `BaseMapDocument` (or multi-world collection) + `WorldMapSnapshotAtTick`
 * at any `targetTick` with ZERO base-map duplication and ZERO input mutation:
 *
 *   Layer 1 · Terrain Mutations (`activeTerrainMutations`, honoring `revertedAtTick`)
 *   Layer 2 · Territorial Control (`territories`, folded by opaque `regionId` + faction baseline)
 *   Layer 3 · Routes & Infrastructure (`routes`, folded by opaque `routeId` + exact arc-length slicing)
 *   Layer 4 · Activity Pins & Unbound Places (`pins` + `unboundPlaces` for UI placement workflow)
 */

import { clamp01, polygonCentroid } from '../engine/geometry';
import { REALM_COLOR_PALETTE } from '../engine/utils';
import { buildAirLaneGeometry } from '../renderer/drawRoutes';
import {
  DEFAULT_WORLD_KEY,
  normalizeWorldKey,
  type BaseMapDocument,
  type BaseMapPlace,
  type BaseMapRegion,
  type BridgeRouteKind,
  type BridgeRouteStatus,
  type MapActivityPinKind,
  type MapBindingTable,
  type MapFactionInfo,
  type MapVisibility,
  type OrgScaleTier,
  type RouteDelta,
  type TerrainMutation,
  type TerrainMutationOp,
  type TerritoryControlDelta,
  type TerritoryControlKind,
  type UnboundPlaceItem,
  type WorldMapSnapshotAtTick,
} from './map-bridge-contract';
import { filterSnapshotForSpoilers } from './spoilers';

/* -------------------------------------------------------------------------- */
/* 1. Evaluated Pure Snapshot Output Types                                    */
/* -------------------------------------------------------------------------- */

export interface EvaluateWorldOptions {
  targetTick?: number;
  spoilers?: boolean;
  activeWorldKey?: string;
  bindings?: MapBindingTable;
}

export interface ResolvedTerrainMutation {
  id: string;
  tick: number;
  revertedAtTick?: number;
  worldKey: string;
  op: TerrainMutationOp;
  target: {
    regionIds: string[];
    polygon?: [number, number][];
    center?: [number, number];
    radius?: number;
  };
  resolvedCenter?: [number, number];
  intensity: number;
  label: string;
  description?: string;
  sourceOccurrenceId?: string;
  sourceEventId?: string;
  visibility: MapVisibility;
  playerVisible: boolean;
}

export interface ResolvedTerritoryControl {
  regionId: string;
  regionName?: string;
  worldKey: string;
  orgId: string | null;
  factionName?: string;
  color?: string;
  borderColor?: string;
  scaleTier?: OrgScaleTier;
  scaleWeight?: number;
  dissolved: boolean;
  controlKind: TerritoryControlKind;
  contestedByOrgIds: string[];
  contestedByNames: string[];
  tick: number;
  deltaId?: string;
  sourceOccurrenceId?: string;
  source: 'delta' | 'baseline';
}

export type CoordResolutionSource =
  | 'pin'
  | 'binding'
  | 'base_place'
  | 'base_region'
  | 'waypoint'
  | 'unbound';

export interface ResolvedRouteWaypoint {
  placeId?: string;
  coord: [number, number];
  worldKey: string;
  coordSource: 'binding' | 'base_place' | 'waypoint';
}

export interface ResolvedRoute {
  id: string;
  routeId: string;
  tick: number;
  worldKey: string;
  isCrossWorld: boolean;
  kind: BridgeRouteKind;
  name: string;
  status: BridgeRouteStatus;
  progress: number;
  waypoints: ResolvedRouteWaypoint[];
  polyline: [number, number][];
  builtPolyline: [number, number][];
  plannedPolyline: [number, number][];
  totalLength: number;
  builtLength: number;
  controllerOrgId?: string;
  controllerName?: string;
  controllerColor?: string;
  sourceOccurrenceId?: string;
}

export interface ResolvedActivityPin {
  pinId: string;
  kind: MapActivityPinKind;
  title: string;
  summary?: string;
  worldKey: string;
  entityId?: string;
  occurrenceId?: string;
  packEventId?: string;
  placeId?: string;
  regionId?: string;
  coord?: [number, number];
  coordSource: CoordResolutionSource;
  tickLo: number;
  tickHi: number;
  importance: number;
  anchorClass?: string;
  erosionStatus?: string;
  visibility: MapVisibility;
  playerVisible: boolean;
}

export interface EvaluatedWorldState {
  targetTick: number;
  clockTick: number;
  clockLabel?: string;
  branchId?: string;
  mode: 'current' | 'pack';
  spoilers: boolean;
  activeWorldKey: string;
  availableWorldKeys: string[];
  baseMap: BaseMapDocument | null;
  factions: MapFactionInfo[];
  activeTerrainMutations: ResolvedTerrainMutation[];
  territories: ResolvedTerritoryControl[];
  territoryByRegionId: Record<string, ResolvedTerritoryControl>;
  routes: ResolvedRoute[];
  pins: ResolvedActivityPin[];
  unboundPlaces: UnboundPlaceItem[];
  highlightedEntityIds: string[];
}

export interface PolylineSliceResult {
  builtPolyline: [number, number][];
  plannedPolyline: [number, number][];
  totalLength: number;
  builtLength: number;
}

/* -------------------------------------------------------------------------- */
/* 2. Exact Arc-Length Polyline Slicing Utilities                             */
/* -------------------------------------------------------------------------- */

const EPSILON = 1e-9;

function clonePolyline(points: readonly [number, number][]): [number, number][] {
  return points.map((pt) => [pt[0], pt[1]]);
}

function pointsClose(a: [number, number], b: [number, number]): boolean {
  return Math.hypot(a[0] - b[0], a[1] - b[1]) <= 1e-7;
}

/**
 * Computes total Euclidean arc length of a 2D polyline.
 */
export function computePolylineLength(points: readonly [number, number][]): number {
  if (points.length < 2) return 0;
  let total = 0;
  for (let i = 0; i < points.length - 1; i++) {
    total += Math.hypot(
      points[i + 1][0] - points[i][0],
      points[i + 1][1] - points[i][1],
    );
  }
  return total;
}

/**
 * Splits a 2D polyline strictly by cumulative arc-length proportion `progress` in `[0, 1]`.
 * Used for `status === 'building'` routes so the renderer can draw the constructed track
 * (`builtPolyline`) and the remaining planned segment (`plannedPolyline`) smoothly as the
 * time cursor scrubs forward or backward.
 */
export function slicePolylineByArcLength(
  points: readonly [number, number][],
  progress: number,
): PolylineSliceResult {
  const p = clamp01(Number.isFinite(progress) ? progress : 0);

  if (points.length === 0) {
    return {
      builtPolyline: [],
      plannedPolyline: [],
      totalLength: 0,
      builtLength: 0,
    };
  }

  if (points.length === 1) {
    const pt: [number, number] = [points[0][0], points[0][1]];
    if (p <= 0) {
      return { builtPolyline: [], plannedPolyline: [pt], totalLength: 0, builtLength: 0 };
    }
    if (p >= 1) {
      return { builtPolyline: [pt], plannedPolyline: [], totalLength: 0, builtLength: 0 };
    }
    return { builtPolyline: [pt], plannedPolyline: [[pt[0], pt[1]]], totalLength: 0, builtLength: 0 };
  }

  const segLengths: number[] = new Array(points.length - 1);
  let totalLength = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const len = Math.hypot(
      points[i + 1][0] - points[i][0],
      points[i + 1][1] - points[i][1],
    );
    segLengths[i] = len;
    totalLength += len;
  }

  if (p <= 0 || totalLength <= EPSILON) {
    if (p >= 1) {
      return {
        builtPolyline: clonePolyline(points),
        plannedPolyline: [],
        totalLength,
        builtLength: totalLength,
      };
    }
    return {
      builtPolyline: [],
      plannedPolyline: clonePolyline(points),
      totalLength,
      builtLength: 0,
    };
  }

  if (p >= 1) {
    return {
      builtPolyline: clonePolyline(points),
      plannedPolyline: [],
      totalLength,
      builtLength: totalLength,
    };
  }

  const targetDist = totalLength * p;
  const built: [number, number][] = [[points[0][0], points[0][1]]];
  const planned: [number, number][] = [];

  let acc = 0;
  let splitDone = false;

  for (let i = 0; i < segLengths.length; i++) {
    const segLen = segLengths[i];
    const a = points[i];
    const b = points[i + 1];

    if (!splitDone) {
      if (acc + segLen < targetDist - EPSILON) {
        built.push([b[0], b[1]]);
        acc += segLen;
      } else {
        const remaining = Math.max(0, targetDist - acc);
        const t = segLen > EPSILON ? clamp01(remaining / segLen) : 0;
        const splitPt: [number, number] = [
          a[0] + (b[0] - a[0]) * t,
          a[1] + (b[1] - a[1]) * t,
        ];
        if (!pointsClose(built[built.length - 1], splitPt)) {
          built.push(splitPt);
        }
        planned.push([splitPt[0], splitPt[1]]);
        if (!pointsClose(splitPt, b)) {
          planned.push([b[0], b[1]]);
        }
        splitDone = true;
      }
    } else {
      if (planned.length === 0 || !pointsClose(planned[planned.length - 1], b)) {
        planned.push([b[0], b[1]]);
      }
    }
  }

  if (!splitDone) {
    return {
      builtPolyline: clonePolyline(points),
      plannedPolyline: [],
      totalLength,
      builtLength: totalLength,
    };
  }

  return {
    builtPolyline: built,
    plannedPolyline: planned,
    totalLength,
    builtLength: targetDist,
  };
}

/* -------------------------------------------------------------------------- */
/* 3. Internal Helpers (Opaque-ID Safe)                                       */
/* -------------------------------------------------------------------------- */

function hashOpaqueId(id: string): number {
  let hash = 2166136261;
  for (let i = 0; i < id.length; i++) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function deterministicOrgColor(orgId: string): string {
  const idx = hashOpaqueId(orgId) % REALM_COLOR_PALETTE.length;
  return REALM_COLOR_PALETTE[idx];
}

function resolveOrgVisualColor(
  orgId: string | null,
  faction: MapFactionInfo | undefined,
  bindings: MapBindingTable | undefined,
): { color?: string; borderColor?: string } {
  if (orgId === null) {
    return {};
  }
  const binding = bindings?.orgBindings[orgId];
  const color = binding?.color ?? faction?.color ?? deterministicOrgColor(orgId);
  const borderColor = binding?.borderColor;
  return borderColor !== undefined ? { color, borderColor } : { color };
}

function resolveTerrainMutationCenter(
  mutation: TerrainMutation,
  activeRegionById: ReadonlyMap<string, BaseMapRegion>,
): [number, number] | undefined {
  if (mutation.target.center) {
    return [mutation.target.center[0], mutation.target.center[1]];
  }
  if (mutation.target.polygon && mutation.target.polygon.length > 0) {
    return polygonCentroid(mutation.target.polygon);
  }
  if (mutation.target.regionIds && mutation.target.regionIds.length > 0) {
    let sx = 0;
    let sy = 0;
    let count = 0;
    for (const rid of mutation.target.regionIds) {
      const reg = activeRegionById.get(rid);
      if (reg) {
        sx += reg.center[0];
        sy += reg.center[1];
        count++;
      }
    }
    if (count > 0) {
      return [sx / count, sy / count];
    }
  }
  return undefined;
}

function isWorldMatchingBinding(
  bindingWorldKey: string | undefined,
  targetWorldKey: string,
): boolean {
  if (bindingWorldKey === undefined || bindingWorldKey.trim().length === 0) {
    return true;
  }
  return bindingWorldKey === targetWorldKey;
}

/* -------------------------------------------------------------------------- */
/* 4. Public Four-Layer Evaluator                                             */
/* -------------------------------------------------------------------------- */

/**
 * Evaluates a single `BaseMapDocument` or multi-world array against a
 * `WorldMapSnapshotAtTick` at `targetTick` (defaulting to `snapshot.tick`).
 *
 * Guarantees:
 * - Always applies `filterSnapshotForSpoilers` before any layer resolution.
 * - Never mutates `baseMaps`, `snapshot`, or `options.bindings`.
 * - Never duplicates base maps across ticks.
 * - Treats every identifier strictly as an opaque string.
 */
export function evaluateWorldAtTick(
  baseMapsInput: BaseMapDocument | readonly BaseMapDocument[],
  snapshot: WorldMapSnapshotAtTick,
  options?: EvaluateWorldOptions,
): EvaluatedWorldState {
  const baseMaps: readonly BaseMapDocument[] = Array.isArray(baseMapsInput)
    ? baseMapsInput
    : [baseMapsInput as BaseMapDocument];

  const targetTick = options?.targetTick ?? snapshot.tick;
  const spoilers = options?.spoilers ?? snapshot.spoilers;
  const bindings = options?.bindings;

  // Enforce blind-play anti-spoiler gate before any layer folding
  const safeSnapshot = filterSnapshotForSpoilers(snapshot, targetTick, spoilers);

  // Build world registry without altering opaque worldKey strings
  const availableWorldKeys: string[] = [];
  const baseMapByWorld = new Map<string, BaseMapDocument>();
  const allPlaceById = new Map<string, { place: BaseMapPlace; worldKey: string }>();
  const allPlaceByWorldAndId = new Map<string, Map<string, BaseMapPlace>>();

  for (let i = 0; i < baseMaps.length; i++) {
    const bm = baseMaps[i];
    const wk = normalizeWorldKey(bm.worldKey);
    if (!baseMapByWorld.has(wk)) {
      baseMapByWorld.set(wk, bm);
      availableWorldKeys.push(wk);
    }
    let worldPlaces = allPlaceByWorldAndId.get(wk);
    if (!worldPlaces) {
      worldPlaces = new Map<string, BaseMapPlace>();
      allPlaceByWorldAndId.set(wk, worldPlaces);
    }
    for (let p = 0; p < bm.places.length; p++) {
      const place = bm.places[p];
      worldPlaces.set(place.placeId, place);
      if (!allPlaceById.has(place.placeId)) {
        allPlaceById.set(place.placeId, { place, worldKey: wk });
      }
    }
  }

  const activeWorldKey =
    options?.activeWorldKey && options.activeWorldKey.trim().length > 0
      ? options.activeWorldKey
      : availableWorldKeys[0] ?? DEFAULT_WORLD_KEY;

  const activeBaseMap = baseMapByWorld.get(activeWorldKey) ?? null;

  const activeRegionById = new Map<string, BaseMapRegion>();
  const activePlaceById = new Map<string, BaseMapPlace>();
  if (activeBaseMap) {
    for (let i = 0; i < activeBaseMap.regions.length; i++) {
      const reg = activeBaseMap.regions[i];
      activeRegionById.set(reg.regionId, reg);
    }
    for (let i = 0; i < activeBaseMap.places.length; i++) {
      const place = activeBaseMap.places[i];
      activePlaceById.set(place.placeId, place);
    }
  }

  // Faction lookup: prefer active-world faction entry if duplicate orgIds exist across worlds
  const factionByOrgId = new Map<string, MapFactionInfo>();
  const activeWorldFactions: MapFactionInfo[] = [];
  for (let i = 0; i < safeSnapshot.factions.length; i++) {
    const faction = safeSnapshot.factions[i];
    const factionWk = normalizeWorldKey(faction.worldKey);
    if (factionWk === activeWorldKey) {
      factionByOrgId.set(faction.orgId, faction);
      activeWorldFactions.push(faction);
    } else if (!factionByOrgId.has(faction.orgId)) {
      factionByOrgId.set(faction.orgId, faction);
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Layer 1: Active Terrain Mutations                                        */
  /* ------------------------------------------------------------------------ */

  const activeTerrainMutations: ResolvedTerrainMutation[] = [];
  const indexedMutations: Array<{ idx: number; mut: TerrainMutation }> = [];

  for (let i = 0; i < safeSnapshot.terrainMutations.length; i++) {
    const mut = safeSnapshot.terrainMutations[i];
    const wk = normalizeWorldKey(mut.worldKey);
    if (wk !== activeWorldKey) continue;
    if (mut.tick > targetTick) continue;
    if (mut.revertedAtTick !== undefined && mut.revertedAtTick <= targetTick) continue;
    indexedMutations.push({ idx: i, mut });
  }

  indexedMutations.sort((a, b) => a.mut.tick - b.mut.tick || a.idx - b.idx);

  for (let i = 0; i < indexedMutations.length; i++) {
    const { mut } = indexedMutations[i];
    const regionIds = mut.target.regionIds ? [...mut.target.regionIds] : [];
    const resolvedTarget: ResolvedTerrainMutation['target'] = { regionIds };
    if (mut.target.polygon !== undefined) {
      resolvedTarget.polygon = mut.target.polygon.map((pt) => [pt[0], pt[1]]);
    }
    if (mut.target.center !== undefined) {
      resolvedTarget.center = [mut.target.center[0], mut.target.center[1]];
    }
    if (mut.target.radius !== undefined) {
      resolvedTarget.radius = mut.target.radius;
    }

    const resolvedCenter = resolveTerrainMutationCenter(mut, activeRegionById);
    const resolvedMut: ResolvedTerrainMutation = {
      id: mut.id,
      tick: mut.tick,
      worldKey: activeWorldKey,
      op: mut.op,
      target: resolvedTarget,
      intensity: clamp01(mut.intensity ?? 0.7),
      label: mut.label,
      visibility: mut.visibility ?? 'public',
      playerVisible:
        mut.playerVisible ?? (mut.visibility === undefined || mut.visibility === 'public'),
    };
    if (mut.revertedAtTick !== undefined) {
      resolvedMut.revertedAtTick = mut.revertedAtTick;
    }
    if (resolvedCenter !== undefined) {
      resolvedMut.resolvedCenter = resolvedCenter;
    }
    if (mut.description !== undefined) {
      resolvedMut.description = mut.description;
    }
    if (mut.sourceOccurrenceId !== undefined) {
      resolvedMut.sourceOccurrenceId = mut.sourceOccurrenceId;
    }
    if (mut.sourceEventId !== undefined) {
      resolvedMut.sourceEventId = mut.sourceEventId;
    }
    activeTerrainMutations.push(resolvedMut);
  }

  /* ------------------------------------------------------------------------ */
  /* Layer 2: Territorial Control Folding                                     */
  /* ------------------------------------------------------------------------ */

  const baselineByRegion = new Map<string, MapFactionInfo>();
  for (let i = 0; i < activeWorldFactions.length; i++) {
    const faction = activeWorldFactions[i];
    if (!faction.territoryIds) continue;
    for (let t = 0; t < faction.territoryIds.length; t++) {
      const regionId = faction.territoryIds[t];
      if (!baselineByRegion.has(regionId)) {
        baselineByRegion.set(regionId, faction);
      }
    }
  }

  const latestDeltaByRegion = new Map<
    string,
    { delta: TerritoryControlDelta; order: number }
  >();
  for (let i = 0; i < safeSnapshot.territories.length; i++) {
    const delta = safeSnapshot.territories[i];
    const wk = normalizeWorldKey(delta.worldKey);
    if (wk !== activeWorldKey) continue;
    if (delta.tick > targetTick) continue;

    const existing = latestDeltaByRegion.get(delta.regionId);
    if (
      !existing ||
      delta.tick > existing.delta.tick ||
      (delta.tick === existing.delta.tick && i > existing.order)
    ) {
      latestDeltaByRegion.set(delta.regionId, { delta, order: i });
    }
  }

  const orderedRegionIds: string[] = [];
  const seenRegionIds = new Set<string>();
  const addRegionId = (rid: string) => {
    if (!seenRegionIds.has(rid)) {
      seenRegionIds.add(rid);
      orderedRegionIds.push(rid);
    }
  };
  if (activeBaseMap) {
    for (let i = 0; i < activeBaseMap.regions.length; i++) {
      const rid = activeBaseMap.regions[i].regionId;
      if (latestDeltaByRegion.has(rid) || baselineByRegion.has(rid)) {
        addRegionId(rid);
      }
    }
  }
  for (const rid of baselineByRegion.keys()) addRegionId(rid);
  for (const rid of latestDeltaByRegion.keys()) addRegionId(rid);

  const territories: ResolvedTerritoryControl[] = [];
  const territoryByRegionId: Record<string, ResolvedTerritoryControl> = Object.create(null);

  for (let i = 0; i < orderedRegionIds.length; i++) {
    const regionId = orderedRegionIds[i];
    const regionInfo = activeRegionById.get(regionId);
    const deltaRec = latestDeltaByRegion.get(regionId);

    if (deltaRec) {
      const { delta } = deltaRec;
      const faction = delta.orgId !== null ? factionByOrgId.get(delta.orgId) : undefined;
      const { color, borderColor } = resolveOrgVisualColor(delta.orgId, faction, bindings);
      const contestedByOrgIds = delta.contestedByOrgIds ? [...delta.contestedByOrgIds] : [];
      const contestedByNames = contestedByOrgIds.map(
        (cid) => factionByOrgId.get(cid)?.name ?? cid,
      );

      const resolved: ResolvedTerritoryControl = {
        regionId,
        worldKey: activeWorldKey,
        orgId: delta.orgId,
        dissolved: faction?.dissolved ?? false,
        controlKind: delta.controlKind,
        contestedByOrgIds,
        contestedByNames,
        tick: delta.tick,
        deltaId: delta.id,
        source: 'delta',
      };
      if (regionInfo?.name !== undefined) resolved.regionName = regionInfo.name;
      if (faction?.name !== undefined) {
        resolved.factionName = faction.name;
      } else if (delta.orgId !== null && bindings?.orgBindings[delta.orgId]?.label) {
        resolved.factionName = bindings.orgBindings[delta.orgId].label;
      }
      if (color !== undefined) resolved.color = color;
      if (borderColor !== undefined) resolved.borderColor = borderColor;
      if (faction?.scaleTier !== undefined) resolved.scaleTier = faction.scaleTier;
      if (faction?.scaleWeight !== undefined) resolved.scaleWeight = faction.scaleWeight;
      if (delta.sourceOccurrenceId !== undefined) {
        resolved.sourceOccurrenceId = delta.sourceOccurrenceId;
      }
      territories.push(resolved);
      territoryByRegionId[regionId] = resolved;
    } else {
      const baselineFaction = baselineByRegion.get(regionId);
      if (!baselineFaction) continue;
      const { color, borderColor } = resolveOrgVisualColor(
        baselineFaction.orgId,
        baselineFaction,
        bindings,
      );
      const resolved: ResolvedTerritoryControl = {
        regionId,
        worldKey: activeWorldKey,
        orgId: baselineFaction.orgId,
        factionName: baselineFaction.name,
        dissolved: baselineFaction.dissolved ?? false,
        controlKind: 'sovereign',
        contestedByOrgIds: [],
        contestedByNames: [],
        tick: activeBaseMap?.originTick ?? 0,
        source: 'baseline',
      };
      if (regionInfo?.name !== undefined) resolved.regionName = regionInfo.name;
      if (color !== undefined) resolved.color = color;
      if (borderColor !== undefined) resolved.borderColor = borderColor;
      if (baselineFaction.scaleTier !== undefined) {
        resolved.scaleTier = baselineFaction.scaleTier;
      }
      if (baselineFaction.scaleWeight !== undefined) {
        resolved.scaleWeight = baselineFaction.scaleWeight;
      }
      territories.push(resolved);
      territoryByRegionId[regionId] = resolved;
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Layer 3: Routes & Infrastructure (Folded by Opaque routeId + Arc Slice)  */
  /* ------------------------------------------------------------------------ */

  const latestRouteById = new Map<string, { route: RouteDelta; order: number }>();

  for (let i = 0; i < safeSnapshot.routes.length; i++) {
    const route = safeSnapshot.routes[i];
    if (route.tick > targetTick) continue;

    const routeWk = normalizeWorldKey(route.worldKey);
    const touchesActiveWorld =
      routeWk === activeWorldKey ||
      route.kind === 'cross_world_bridge' ||
      route.waypoints.some(
        (wp) => wp.worldKey !== undefined && normalizeWorldKey(wp.worldKey) === activeWorldKey,
      );
    if (!touchesActiveWorld) continue;

    const existing = latestRouteById.get(route.routeId);
    if (
      !existing ||
      route.tick > existing.route.tick ||
      (route.tick === existing.route.tick && i > existing.order)
    ) {
      latestRouteById.set(route.routeId, { route, order: i });
    }
  }

  const routes: ResolvedRoute[] = [];
  for (const { route } of latestRouteById.values()) {
    const routeWk = normalizeWorldKey(route.worldKey);
    const waypointWorlds = new Set<string>([routeWk]);

    const resolvedWaypoints: ResolvedRouteWaypoint[] = route.waypoints.map((wp) => {
      const wpWk = wp.worldKey !== undefined ? normalizeWorldKey(wp.worldKey) : routeWk;
      waypointWorlds.add(wpWk);

      let coord: [number, number] = [wp.coord[0], wp.coord[1]];
      let coordSource: ResolvedRouteWaypoint['coordSource'] = 'waypoint';

      if (wp.placeId !== undefined) {
        const binding = bindings?.placeBindings[wp.placeId];
        if (binding && isWorldMatchingBinding(binding.worldKey, wpWk)) {
          coord = [binding.coord[0], binding.coord[1]];
          coordSource = 'binding';
        } else {
          const sameWorldPlace = allPlaceByWorldAndId.get(wpWk)?.get(wp.placeId);
          const fallbackPlace =
            sameWorldPlace ??
            activePlaceById.get(wp.placeId) ??
            allPlaceById.get(wp.placeId)?.place;
          if (fallbackPlace) {
            coord = [fallbackPlace.coord[0], fallbackPlace.coord[1]];
            coordSource = 'base_place';
          }
        }
      }

      const resolvedWp: ResolvedRouteWaypoint = {
        coord,
        worldKey: wpWk,
        coordSource,
      };
      if (wp.placeId !== undefined) resolvedWp.placeId = wp.placeId;
      return resolvedWp;
    });

    const polyline: [number, number][] = resolvedWaypoints.map((wp) => [
      wp.coord[0],
      wp.coord[1],
    ]);

    // [ROUTE-P1-5] For elevated `air_lane` routes, arch the FULL flight corridor curve FIRST
    // and slice strictly along the parabolic arc so partial `building` progress stays aloft
    // at true flight altitude instead of plunging down to the straight chord.
    const arcPolyline: [number, number][] =
      route.kind === 'air_lane' && polyline.length >= 2
        ? buildAirLaneGeometry(polyline).airArc.map((pt) => [pt[0], pt[1]] as [number, number])
        : polyline;

    let progress: number;
    let slice: PolylineSliceResult;
    if (route.status === 'planned') {
      progress = 0;
      const totalLength = computePolylineLength(arcPolyline);
      slice = {
        builtPolyline: [],
        plannedPolyline: clonePolyline(arcPolyline),
        totalLength,
        builtLength: 0,
      };
    } else if (route.status === 'building') {
      progress = clamp01(route.progress ?? 0);
      slice = slicePolylineByArcLength(arcPolyline, progress);
    } else {
      progress = route.progress !== undefined ? clamp01(route.progress) : 1;
      const totalLength = computePolylineLength(arcPolyline);
      slice = {
        builtPolyline: clonePolyline(arcPolyline),
        plannedPolyline: [],
        totalLength,
        builtLength: totalLength,
      };
    }

    const controllerFaction = route.controllerOrgId
      ? factionByOrgId.get(route.controllerOrgId)
      : undefined;
    const controllerVisual = route.controllerOrgId
      ? resolveOrgVisualColor(route.controllerOrgId, controllerFaction, bindings)
      : {};

    const resolvedRoute: ResolvedRoute = {
      id: route.id,
      routeId: route.routeId,
      tick: route.tick,
      worldKey: routeWk,
      isCrossWorld: route.kind === 'cross_world_bridge' || waypointWorlds.size > 1,
      kind: route.kind,
      name: route.name,
      status: route.status,
      progress,
      waypoints: resolvedWaypoints,
      polyline,
      builtPolyline: slice.builtPolyline,
      plannedPolyline: slice.plannedPolyline,
      totalLength: slice.totalLength,
      builtLength: slice.builtLength,
    };
    if (route.controllerOrgId !== undefined) {
      resolvedRoute.controllerOrgId = route.controllerOrgId;
    }
    if (controllerFaction?.name !== undefined) {
      resolvedRoute.controllerName = controllerFaction.name;
    }
    if (controllerVisual.color !== undefined) {
      resolvedRoute.controllerColor = controllerVisual.color;
    }
    if (route.sourceOccurrenceId !== undefined) {
      resolvedRoute.sourceOccurrenceId = route.sourceOccurrenceId;
    }
    routes.push(resolvedRoute);
  }

  /* ------------------------------------------------------------------------ */
  /* Layer 4: Activity Pins & Unbound Places                                  */
  /* ------------------------------------------------------------------------ */

  const pins: ResolvedActivityPin[] = [];
  const unboundPlaces: UnboundPlaceItem[] = [];
  const seenUnboundPlaceIds = new Set<string>();

  for (let i = 0; i < safeSnapshot.pins.length; i++) {
    const pin = safeSnapshot.pins[i];
    const pinWk = normalizeWorldKey(pin.worldKey);
    if (pinWk !== activeWorldKey) continue;
    if (targetTick < pin.tickLo || targetTick > pin.tickHi) continue;

    let coord: [number, number] | undefined;
    let coordSource: CoordResolutionSource = 'unbound';
    let resolvedRegionId = pin.regionId;

    const binding =
      pin.placeId !== undefined ? bindings?.placeBindings[pin.placeId] : undefined;
    const bindingMatchesWorld =
      binding !== undefined && isWorldMatchingBinding(binding.worldKey, activeWorldKey);
    const basePlace =
      pin.placeId !== undefined ? activePlaceById.get(pin.placeId) : undefined;

    if (pin.coord !== undefined) {
      coord = [pin.coord[0], pin.coord[1]];
      coordSource = 'pin';
      if (resolvedRegionId === undefined) {
        resolvedRegionId =
          (bindingMatchesWorld ? binding?.regionId : undefined) ?? basePlace?.regionId;
      }
    } else if (bindingMatchesWorld && binding) {
      coord = [binding.coord[0], binding.coord[1]];
      coordSource = 'binding';
      if (resolvedRegionId === undefined && binding.regionId !== undefined) {
        resolvedRegionId = binding.regionId;
      }
    } else if (basePlace) {
      coord = [basePlace.coord[0], basePlace.coord[1]];
      coordSource = 'base_place';
      if (resolvedRegionId === undefined && basePlace.regionId !== undefined) {
        resolvedRegionId = basePlace.regionId;
      }
    } else if (pin.regionId !== undefined && activeRegionById.has(pin.regionId)) {
      const reg = activeRegionById.get(pin.regionId)!;
      coord = [reg.center[0], reg.center[1]];
      coordSource = 'base_region';
    }

    // Collect unbound placeIds (only from spoiler-filtered active pins!)
    if (
      pin.placeId !== undefined &&
      pin.coord === undefined &&
      !bindingMatchesWorld &&
      !basePlace &&
      !seenUnboundPlaceIds.has(pin.placeId)
    ) {
      seenUnboundPlaceIds.add(pin.placeId);
      unboundPlaces.push({
        placeId: pin.placeId,
        title: pin.title,
        kind: pin.kind,
        worldKey: activeWorldKey,
        sourcePinId: pin.pinId,
      });
    }

    const resolvedPin: ResolvedActivityPin = {
      pinId: pin.pinId,
      kind: pin.kind,
      title: pin.title,
      worldKey: activeWorldKey,
      coordSource,
      tickLo: pin.tickLo,
      tickHi: pin.tickHi,
      importance: pin.importance ?? 1,
      visibility: pin.visibility ?? 'public',
      playerVisible:
        pin.playerVisible ?? (pin.visibility === undefined || pin.visibility === 'public'),
    };
    if (pin.summary !== undefined) resolvedPin.summary = pin.summary;
    if (pin.entityId !== undefined) resolvedPin.entityId = pin.entityId;
    if (pin.occurrenceId !== undefined) resolvedPin.occurrenceId = pin.occurrenceId;
    if (pin.packEventId !== undefined) resolvedPin.packEventId = pin.packEventId;
    if (pin.placeId !== undefined) resolvedPin.placeId = pin.placeId;
    if (resolvedRegionId !== undefined) resolvedPin.regionId = resolvedRegionId;
    if (coord !== undefined) resolvedPin.coord = coord;
    if (pin.anchorClass !== undefined) resolvedPin.anchorClass = pin.anchorClass;
    if (pin.erosionStatus !== undefined) resolvedPin.erosionStatus = pin.erosionStatus;
    pins.push(resolvedPin);
  }

  pins.sort((a, b) => b.importance - a.importance || a.tickLo - b.tickLo);

  const out: EvaluatedWorldState = {
    targetTick,
    clockTick: safeSnapshot.clockTick,
    mode: safeSnapshot.mode,
    spoilers,
    activeWorldKey,
    availableWorldKeys,
    baseMap: activeBaseMap,
    factions: safeSnapshot.factions,
    activeTerrainMutations,
    territories,
    territoryByRegionId,
    routes,
    pins,
    unboundPlaces,
    highlightedEntityIds: safeSnapshot.highlightedEntityIds
      ? [...safeSnapshot.highlightedEntityIds]
      : [],
  };
  if (safeSnapshot.clockLabel !== undefined) out.clockLabel = safeSnapshot.clockLabel;
  if (safeSnapshot.branchId !== undefined) out.branchId = safeSnapshot.branchId;
  return out;
}
