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
import {
  selectVisibleSnapshotItems,
  type SelectedVisibleSnapshot,
} from './spoilers';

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
  const out = new Array<[number, number]>(points.length);
  for (let i = 0; i < points.length; i++) {
    const pt = points[i];
    out[i] = [pt[0], pt[1]];
  }
  return out;
}

function pointsClose(a: [number, number], b: [number, number]): boolean {
  const dx = a[0] - b[0];
  const dy = a[1] - b[1];
  return dx * dx + dy * dy <= 1e-14;
}

/**
 * Computes total Euclidean arc length of a 2D polyline.
 */
export function computePolylineLength(points: readonly [number, number][]): number {
  if (points.length < 2) return 0;
  let total = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const dx = points[i + 1][0] - points[i][0];
    const dy = points[i + 1][1] - points[i][1];
    total += Math.sqrt(dx * dx + dy * dy);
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
    const dx = points[i + 1][0] - points[i][0];
    const dy = points[i + 1][1] - points[i][1];
    const len = Math.sqrt(dx * dx + dy * dy);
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
/* 4. Cached BaseMap Index & Public Four-Layer Evaluator                      */
/* -------------------------------------------------------------------------- */

interface CachedRouteGeometry {
  worldKey: string;
  routeWk: string;
  routeName: string;
  routeKind: BridgeRouteKind;
  routeStatus: BridgeRouteStatus;
  routeProgress: number | undefined;
  wpCount: number;
  firstX: number;
  firstY: number;
  lastX: number;
  lastY: number;
  midX: number;
  midY: number;
  isCrossWorld: boolean;
  progress: number;
  resolvedWaypoints: ResolvedRouteWaypoint[];
  polyline: [number, number][];
  builtPolyline: [number, number][];
  plannedPolyline: [number, number][];
  totalLength: number;
  builtLength: number;
}

export interface BaseMapLookupCache {
  worldKey: string;
  regionById: Map<string, BaseMapRegion>;
  placeById: Map<string, BaseMapPlace>;
  routeGeomCache: WeakMap<RouteDelta, CachedRouteGeometry>;
}

const EMPTY_REGION_MAP: ReadonlyMap<string, BaseMapRegion> = new Map();
const EMPTY_PLACE_MAP: ReadonlyMap<string, BaseMapPlace> = new Map();
const EMPTY_TERRAIN_MUTS: ResolvedTerrainMutation[] = [];

const baseMapLookupWeakCache = new WeakMap<BaseMapDocument, BaseMapLookupCache>();

export function getBaseMapLookup(baseMap: BaseMapDocument): BaseMapLookupCache {
  const cached = baseMapLookupWeakCache.get(baseMap);
  const wk = normalizeWorldKey(baseMap.worldKey);
  if (cached && cached.worldKey === wk) {
    return cached;
  }
  const regionById = new Map<string, BaseMapRegion>();
  for (let i = 0; i < baseMap.regions.length; i++) {
    const reg = baseMap.regions[i];
    regionById.set(reg.regionId, reg);
  }
  const placeById = new Map<string, BaseMapPlace>();
  for (let i = 0; i < baseMap.places.length; i++) {
    const place = baseMap.places[i];
    placeById.set(place.placeId, place);
  }
  const entry: BaseMapLookupCache = {
    worldKey: wk,
    regionById,
    placeById,
    routeGeomCache: new WeakMap(),
  };
  baseMapLookupWeakCache.set(baseMap, entry);
  return entry;
}

/**
 * Evaluates a single `BaseMapDocument` or multi-world array against a
 * `WorldMapSnapshotAtTick` at `targetTick` (defaulting to `snapshot.tick`).
 *
 * Guarantees:
 * - Always applies the anti-spoiler gate before any layer resolution.
 * - Never mutates `baseMaps`, `snapshot`, or `options.bindings`.
 * - Never duplicates base maps across ticks.
 * - Treats every identifier strictly as an opaque string.
 */
export function evaluateWorldAtTick(
  baseMapsInput: BaseMapDocument | readonly BaseMapDocument[],
  snapshot: WorldMapSnapshotAtTick,
  options?: EvaluateWorldOptions,
): EvaluatedWorldState {
  return evaluateWorldInternal(baseMapsInput, snapshot, options, undefined, false);
}

/**
 * Internal evaluator allowing `briefing.ts` to pass an already spoiler-gated
 * snapshot selection (eliminating double filtering) and skip building unused
 * polyline copies.
 */
export function evaluateWorldInternal(
  baseMapsInput: BaseMapDocument | readonly BaseMapDocument[],
  snapshot: WorldMapSnapshotAtTick,
  options?: EvaluateWorldOptions,
  prefiltered?: SelectedVisibleSnapshot,
  lightweightForBriefing = false,
): EvaluatedWorldState {
  const baseMaps: readonly BaseMapDocument[] = Array.isArray(baseMapsInput)
    ? baseMapsInput
    : [baseMapsInput as BaseMapDocument];

  const rawTargetTick = options?.targetTick ?? snapshot.tick;
  const targetTick = Number.isFinite(rawTargetTick) ? rawTargetTick : 0;
  const spoilers = options?.spoilers ?? snapshot.spoilers;
  const bindings = options?.bindings;

  // Enforce blind-play anti-spoiler gate before any layer folding (zero redundant deep-clone)
  const safeSnapshot =
    prefiltered ?? selectVisibleSnapshotItems(snapshot, rawTargetTick, spoilers);

  // Build world registry using cached per-BaseMap lookup maps
  const isSingleBaseMap = baseMaps.length === 1;
  let availableWorldKeys: string[];
  let activeWorldKey: string;
  let activeBaseMap: BaseMapDocument | null;
  let activeLookup: BaseMapLookupCache | null;
  let allPlaceByWorldAndId: Map<string, Map<string, BaseMapPlace>> | null = null;

  if (isSingleBaseMap) {
    const bm0 = baseMaps[0];
    const lookup0 = getBaseMapLookup(bm0);
    const wk0 = lookup0.worldKey;
    availableWorldKeys = [wk0];
    activeWorldKey =
      options?.activeWorldKey && options.activeWorldKey.trim().length > 0
        ? options.activeWorldKey
        : wk0;
    if (activeWorldKey === wk0) {
      activeBaseMap = bm0;
      activeLookup = lookup0;
    } else {
      activeBaseMap = null;
      activeLookup = null;
    }
  } else {
    availableWorldKeys = [];
    const baseMapByWorld = new Map<string, BaseMapDocument>();
    allPlaceByWorldAndId = new Map<string, Map<string, BaseMapPlace>>();

    for (let i = 0; i < baseMaps.length; i++) {
      const bm = baseMaps[i];
      const lookup = getBaseMapLookup(bm);
      const wk = lookup.worldKey;
      if (!baseMapByWorld.has(wk)) {
        baseMapByWorld.set(wk, bm);
        availableWorldKeys.push(wk);
      }
      if (!allPlaceByWorldAndId.has(wk)) {
        allPlaceByWorldAndId.set(wk, lookup.placeById);
      }
    }

    activeWorldKey =
      options?.activeWorldKey && options.activeWorldKey.trim().length > 0
        ? options.activeWorldKey
        : availableWorldKeys[0] ?? DEFAULT_WORLD_KEY;

    activeBaseMap = baseMapByWorld.get(activeWorldKey) ?? null;
    activeLookup = activeBaseMap ? getBaseMapLookup(activeBaseMap) : null;
  }

  const activeRegionById: ReadonlyMap<string, BaseMapRegion> =
    activeLookup?.regionById ?? EMPTY_REGION_MAP;
  const activePlaceById: ReadonlyMap<string, BaseMapPlace> =
    activeLookup?.placeById ?? EMPTY_PLACE_MAP;

  const findPlaceAnyWorld = (placeId: string): BaseMapPlace | undefined => {
    if (!allPlaceByWorldAndId) {
      return activePlaceById.get(placeId);
    }
    for (const worldPlaces of allPlaceByWorldAndId.values()) {
      const hit = worldPlaces.get(placeId);
      if (hit) return hit;
    }
    return undefined;
  };

  // Faction lookup: prefer active-world faction entry if duplicate orgIds exist across worlds
  const factionByOrgId = new Map<string, MapFactionInfo>();
  const activeWorldFactions: MapFactionInfo[] = [];
  const srcFactions = safeSnapshot.factions;
  for (let i = 0; i < srcFactions.length; i++) {
    const faction = srcFactions[i];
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

  const srcMuts = safeSnapshot.terrainMutations;
  const activeTerrainMutations: ResolvedTerrainMutation[] =
    srcMuts.length === 0 ? (lightweightForBriefing ? EMPTY_TERRAIN_MUTS : []) : [];

  if (srcMuts.length > 0) {
    const indexedMutations: Array<{ idx: number; mut: TerrainMutation }> = [];

    for (let i = 0; i < srcMuts.length; i++) {
      const mut = srcMuts[i];
      const wk = normalizeWorldKey(mut.worldKey);
      if (wk !== activeWorldKey) continue;
      if (mut.tick > targetTick) continue;
      if (mut.revertedAtTick !== undefined && mut.revertedAtTick <= targetTick) continue;
      indexedMutations.push({ idx: i, mut });
    }

    if (indexedMutations.length > 1) {
      indexedMutations.sort((a, b) => a.mut.tick - b.mut.tick || a.idx - b.idx);
    }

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

  const routes: ResolvedRoute[] = [];
  if (!lightweightForBriefing && safeSnapshot.routes.length > 0) {
    const latestRouteById = new Map<string, { route: RouteDelta; order: number }>();
    const srcRoutes = safeSnapshot.routes;

    for (let i = 0; i < srcRoutes.length; i++) {
      const route = srcRoutes[i];
      if (route.tick > targetTick) continue;

      const routeWk = normalizeWorldKey(route.worldKey);
      let touchesActiveWorld =
        routeWk === activeWorldKey || route.kind === 'cross_world_bridge';
      if (!touchesActiveWorld) {
        const wps = route.waypoints;
        for (let w = 0; w < wps.length; w++) {
          const wwk = wps[w].worldKey;
          if (wwk !== undefined && normalizeWorldKey(wwk) === activeWorldKey) {
            touchesActiveWorld = true;
            break;
          }
        }
      }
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

    const canUseRouteCache = isSingleBaseMap && bindings === undefined && activeLookup !== null;
    const routeGeomCache = canUseRouteCache ? activeLookup!.routeGeomCache : null;
    const placeBindings = bindings?.placeBindings;

    for (const { route } of latestRouteById.values()) {
      if (route.removed === true) continue;
      const srcWps = route.waypoints;
      const wpCount = srcWps.length;
      const firstWp = wpCount > 0 ? srcWps[0] : undefined;
      const lastWp = wpCount > 0 ? srcWps[wpCount - 1] : undefined;
      const midWp = wpCount > 2 ? srcWps[wpCount >> 1] : firstWp;
      const firstX = firstWp ? firstWp.coord[0] : 0;
      const firstY = firstWp ? firstWp.coord[1] : 0;
      const lastX = lastWp ? lastWp.coord[0] : 0;
      const lastY = lastWp ? lastWp.coord[1] : 0;
      const midX = midWp ? midWp.coord[0] : 0;
      const midY = midWp ? midWp.coord[1] : 0;

      let geom: CachedRouteGeometry | undefined;
      if (routeGeomCache) {
        const hit = routeGeomCache.get(route);
        if (
          hit &&
          hit.worldKey === activeWorldKey &&
          hit.routeKind === route.kind &&
          hit.routeStatus === route.status &&
          hit.routeProgress === route.progress &&
          hit.wpCount === wpCount &&
          hit.firstX === firstX &&
          hit.firstY === firstY &&
          hit.lastX === lastX &&
          hit.lastY === lastY &&
          hit.midX === midX &&
          hit.midY === midY
        ) {
          geom = hit;
        }
      }

      if (!geom) {
        const routeWk = normalizeWorldKey(route.worldKey);
        const resolvedWaypoints: ResolvedRouteWaypoint[] = new Array(wpCount);
        const polyline: [number, number][] = new Array(wpCount);
        let isCrossWorld = route.kind === 'cross_world_bridge';
        let totalLength = 0;
        let prevX = 0;
        let prevY = 0;

        for (let w = 0; w < wpCount; w++) {
          const wp = srcWps[w];
          const wpWk = wp.worldKey !== undefined ? normalizeWorldKey(wp.worldKey) : routeWk;
          if (wpWk !== routeWk) isCrossWorld = true;

          let cx = wp.coord[0];
          let cy = wp.coord[1];
          let coordSource: ResolvedRouteWaypoint['coordSource'] = 'waypoint';

          if (wp.placeId !== undefined) {
            const binding = placeBindings ? placeBindings[wp.placeId] : undefined;
            if (binding && isWorldMatchingBinding(binding.worldKey, wpWk)) {
              cx = binding.coord[0];
              cy = binding.coord[1];
              coordSource = 'binding';
            } else {
              const sameWorldPlace = allPlaceByWorldAndId
                ? allPlaceByWorldAndId.get(wpWk)?.get(wp.placeId)
                : wpWk === activeWorldKey
                  ? activePlaceById.get(wp.placeId)
                  : undefined;
              const fallbackPlace =
                sameWorldPlace ??
                activePlaceById.get(wp.placeId) ??
                findPlaceAnyWorld(wp.placeId);
              if (fallbackPlace) {
                cx = fallbackPlace.coord[0];
                cy = fallbackPlace.coord[1];
                coordSource = 'base_place';
              }
            }
          }

          polyline[w] = [cx, cy];
          resolvedWaypoints[w] =
            wp.placeId !== undefined
              ? { placeId: wp.placeId, coord: [cx, cy], worldKey: wpWk, coordSource }
              : { coord: [cx, cy], worldKey: wpWk, coordSource };

          if (w > 0) {
            const dx = cx - prevX;
            const dy = cy - prevY;
            totalLength += Math.sqrt(dx * dx + dy * dy);
          }
          prevX = cx;
          prevY = cy;
        }

        let progress: number;
        let builtPolyline: [number, number][];
        let plannedPolyline: [number, number][];
        let builtLength: number;

        if (route.status === 'planned') {
          progress = 0;
          builtPolyline = [];
          plannedPolyline = clonePolyline(polyline);
          builtLength = 0;
        } else if (route.status === 'building') {
          progress = clamp01(route.progress ?? 0);
          const slice = slicePolylineByArcLength(polyline, progress);
          builtPolyline = slice.builtPolyline;
          plannedPolyline = slice.plannedPolyline;
          totalLength = slice.totalLength;
          builtLength = slice.builtLength;
        } else {
          progress = route.progress !== undefined ? clamp01(route.progress) : 1;
          builtPolyline = clonePolyline(polyline);
          plannedPolyline = [];
          builtLength = totalLength;
        }

        geom = {
          worldKey: activeWorldKey,
          routeWk,
          routeName: route.name,
          routeKind: route.kind,
          routeStatus: route.status,
          routeProgress: route.progress,
          wpCount,
          firstX,
          firstY,
          lastX,
          lastY,
          midX,
          midY,
          isCrossWorld,
          progress,
          resolvedWaypoints,
          polyline,
          builtPolyline,
          plannedPolyline,
          totalLength,
          builtLength,
        };
        if (routeGeomCache) {
          routeGeomCache.set(route, geom);
        }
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
        worldKey: geom.routeWk,
        isCrossWorld: geom.isCrossWorld,
        kind: route.kind,
        name: route.name,
        status: route.status,
        progress: geom.progress,
        waypoints: geom.resolvedWaypoints,
        polyline: geom.polyline,
        builtPolyline: geom.builtPolyline,
        plannedPolyline: geom.plannedPolyline,
        totalLength: geom.totalLength,
        builtLength: geom.builtLength,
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
  }

  /* ------------------------------------------------------------------------ */
  /* Layer 4: Activity Pins & Unbound Places                                  */
  /* ------------------------------------------------------------------------ */

  const pins: ResolvedActivityPin[] = [];
  const unboundPlaces: UnboundPlaceItem[] = [];
  const srcPins = safeSnapshot.pins;
  let seenUnboundPlaceIds: Set<string> | null = null;

  for (let i = 0; i < srcPins.length; i++) {
    const pin = srcPins[i];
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
      !basePlace
    ) {
      if (seenUnboundPlaceIds === null) seenUnboundPlaceIds = new Set<string>();
      if (!seenUnboundPlaceIds.has(pin.placeId)) {
        seenUnboundPlaceIds.add(pin.placeId);
        unboundPlaces.push({
          placeId: pin.placeId,
          title: pin.title,
          kind: pin.kind,
          worldKey: activeWorldKey,
          sourcePinId: pin.pinId,
        });
      }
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

  if (pins.length > 1) {
    pins.sort((a, b) => b.importance - a.importance || a.tickLo - b.tickLo);
  }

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
