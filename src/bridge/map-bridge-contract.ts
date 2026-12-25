/**
 * World Map Studio <-> WorldLoom / SillyTavern Bidirectional Bridge Contract (v1.0.0)
 *
 * 100% pure TypeScript, zero React / DOM / browser dependencies.
 * All entity identifiers (`mapId`, `worldKey`, `regionId`, `placeId`, `orgId`,
 * `routeId`, `pinId`, `entityId`, `branchId`, etc.) are strictly opaque strings:
 * NEVER split on delimiters (e.g. `::`, `:`, `.`, `/`, `-`) and NEVER coerce to numbers.
 */

import { closeRing, ensurePositiveWinding, polygonCentroid } from '../engine/geometry';
import type { ReliefStampItem } from '../renderer/reliefStamps';
import type { BackdropImageConfig, BoundaryAnchor, ZLayer } from '../schema/atlas';
import type {
  BathymetryZone,
  ElevationContourLevel,
  RenderedBathymetry,
  RenderedCoastline,
  RenderedFeatureSymbol,
  RenderedProvince,
  RenderedRiver,
  StreetLayoutScene,
} from '../schema/engine-contract';
import { sanitizeUnsafeObject } from '../schema/sanitize';
import type {
  BiomeId,
  LayerVisibility,
  MapDocumentV1,
  SettlementEntity,
  Vec2,
} from '../schema/types';

/* -------------------------------------------------------------------------- */
/* 1. Canonical Enumerations & Constants                                      */
/* -------------------------------------------------------------------------- */

export const BRIDGE_SCHEMA_VERSION = '1.0.0' as const;
export const DEFAULT_WORLD_KEY = 'main' as const;

export const ALL_ORG_SCALE_TIERS = [
  'nascent',
  'local',
  'regional',
  'continental',
  'transcendent',
] as const;
export type OrgScaleTier = (typeof ALL_ORG_SCALE_TIERS)[number];

export const ALL_MAP_VISIBILITIES = ['public', 'restricted', 'secret'] as const;
export type MapVisibility = (typeof ALL_MAP_VISIBILITIES)[number];

export const ALL_TERRAIN_MUTATION_OPS = [
  'crater',
  'flood',
  'uplift',
  'rift',
  'scorch',
  'ruin',
  'terraforming',
  'biome_change',
  'continent_merge',
  'continent_split',
  'custom_mask',
] as const;
export type TerrainMutationOp = (typeof ALL_TERRAIN_MUTATION_OPS)[number];

export const ALL_TERRITORY_CONTROL_KINDS = [
  'sovereign',
  'occupied',
  'contested',
  'vassal',
  'influence',
] as const;
export type TerritoryControlKind = (typeof ALL_TERRITORY_CONTROL_KINDS)[number];

export const ALL_BRIDGE_ROUTE_KINDS = [
  'railway',
  'road',
  'sea_lane',
  'air_lane',
  'portal',
  'barrier',
  'cross_world_bridge',
  'custom',
] as const;
export type BridgeRouteKind = (typeof ALL_BRIDGE_ROUTE_KINDS)[number];

export const ALL_BRIDGE_ROUTE_STATUSES = [
  'planned',
  'building',
  'active',
  'damaged',
  'destroyed',
  'abandoned',
] as const;
export type BridgeRouteStatus = (typeof ALL_BRIDGE_ROUTE_STATUSES)[number];

export const ALL_MAP_ACTIVITY_PIN_KINDS = [
  'event',
  'battle',
  'catastrophe',
  'person',
  'rumor',
  'portal_event',
] as const;
export type MapActivityPinKind = (typeof ALL_MAP_ACTIVITY_PIN_KINDS)[number];

/* -------------------------------------------------------------------------- */
/* 2. Four-Layer Temporal Data Contract                                       */
/* -------------------------------------------------------------------------- */

export interface BaseMapRegion {
  regionId: string;
  name: string;
  center: [number, number];
  tags?: string[];
}

export interface BaseMapPlace {
  placeId: string;
  name: string;
  regionId?: string;
  coord: [number, number];
  kind?: string;
}

export interface BaseMapDocument {
  schemaVersion: '1.0.0';
  mapId: string;
  worldKey?: string;
  title: string;
  originTick: number;
  bounds: { width: number; height: number };
  geometry: unknown;
  regions: BaseMapRegion[];
  places: BaseMapPlace[];
}

export interface TerrainMutationTarget {
  regionIds?: string[];
  polygon?: [number, number][];
  center?: [number, number];
  radius?: number;
}

export interface TerrainMutation {
  id: string;
  tick: number;
  revertedAtTick?: number;
  worldKey?: string;
  op: TerrainMutationOp;
  target: TerrainMutationTarget;
  intensity?: number;
  label: string;
  description?: string;
  sourceOccurrenceId?: string;
  sourceEventId?: string;
  visibility?: MapVisibility;
  playerVisible?: boolean;
}

export interface MapFactionInfo {
  orgId: string;
  worldKey?: string;
  name: string;
  color?: string;
  scaleTier?: OrgScaleTier;
  scaleWeight?: number;
  dissolved?: boolean;
  territoryIds?: string[];
}

export interface TerritoryControlDelta {
  id: string;
  tick: number;
  worldKey?: string;
  regionId: string;
  orgId: string | null;
  controlKind: TerritoryControlKind;
  contestedByOrgIds?: string[];
  sourceOccurrenceId?: string;
  visibility?: MapVisibility;
  playerVisible?: boolean;
}

export interface RouteWaypoint {
  placeId?: string;
  coord: [number, number];
  worldKey?: string;
}

export interface RouteDelta {
  id: string;
  routeId: string;
  tick: number;
  worldKey?: string;
  kind: BridgeRouteKind;
  name: string;
  waypoints: RouteWaypoint[];
  status: BridgeRouteStatus;
  progress?: number;
  controllerOrgId?: string;
  sourceOccurrenceId?: string;
  visibility?: MapVisibility;
  playerVisible?: boolean;
}

export interface MapActivityPin {
  pinId: string;
  kind: MapActivityPinKind;
  title: string;
  summary?: string;
  worldKey?: string;
  entityId?: string;
  occurrenceId?: string;
  packEventId?: string;
  placeId?: string;
  regionId?: string;
  coord?: [number, number];
  tickLo: number;
  tickHi: number;
  importance?: number;
  anchorClass?: string;
  erosionStatus?: string;
  visibility?: MapVisibility;
  playerVisible?: boolean;
}

export interface WorldMapSnapshotAtTick {
  tick: number;
  clockTick: number;
  clockLabel?: string;
  branchId?: string;
  mode: 'current' | 'pack';
  spoilers: boolean;
  factions: MapFactionInfo[];
  terrainMutations: TerrainMutation[];
  territories: TerritoryControlDelta[];
  routes: RouteDelta[];
  pins: MapActivityPin[];
  highlightedEntityIds?: string[];
}

/* -------------------------------------------------------------------------- */
/* 3. Binding Table & Editor Proposals                                        */
/* -------------------------------------------------------------------------- */

export interface PlaceBindingEntry {
  coord: [number, number];
  regionId?: string;
  worldKey?: string;
  label?: string;
  kind?: string;
}

export interface OrgBindingEntry {
  color?: string;
  borderColor?: string;
  emblem?: string;
  label?: string;
  worldKey?: string;
}

export interface MapBindingTable {
  placeBindings: Record<string, PlaceBindingEntry>;
  orgBindings: Record<string, OrgBindingEntry>;
}

export interface TerrainMutationProposal {
  kind: 'terrain_mutation';
  tick: number;
  worldKey?: string;
  mutation: Omit<TerrainMutation, 'id' | 'tick'> & { id?: string; tick?: number };
  reason?: string;
}

export interface TerritoryControlProposal {
  kind: 'territory_control';
  tick: number;
  worldKey?: string;
  delta: Omit<TerritoryControlDelta, 'id' | 'tick'> & { id?: string; tick?: number };
  reason?: string;
}

export interface RouteChangeProposal {
  kind: 'route_change';
  tick: number;
  worldKey?: string;
  route: Omit<RouteDelta, 'id' | 'tick'> & { id?: string; tick?: number };
  reason?: string;
}

export interface BindPlaceProposal {
  kind: 'bind_place';
  placeId: string;
  coord: [number, number];
  regionId?: string;
  worldKey?: string;
  label?: string;
  kindHint?: string;
  reason?: string;
}

export type MapEditorProposal =
  | TerrainMutationProposal
  | TerritoryControlProposal
  | RouteChangeProposal
  | BindPlaceProposal;

/* -------------------------------------------------------------------------- */
/* 4. Runtime Controller Contract                                             */
/* -------------------------------------------------------------------------- */

export interface WorldMapLayerMask {
  terrain: boolean;
  terrainMutations: boolean;
  territories: boolean;
  routes: boolean;
  places: boolean;
  pins: boolean;
  labels: boolean;
  grid: boolean;
  decorations: boolean;
}

export function createDefaultWorldMapLayerMask(): WorldMapLayerMask {
  return {
    terrain: true,
    terrainMutations: true,
    territories: true,
    routes: true,
    places: true,
    pins: true,
    labels: true,
    grid: false,
    decorations: true,
  };
}

export interface WorldMapFocusTarget {
  placeId?: string;
  regionId?: string;
  orgId?: string;
  entityId?: string;
  routeId?: string;
  pinId?: string;
  worldKey?: string;
}

export interface WorldMapLocationQuery {
  regionId?: string;
  placeId?: string;
  coord?: [number, number];
  radius?: number;
  worldKey?: string;
}

export interface UnboundPlaceItem {
  placeId: string;
  title?: string;
  kind?: string;
  worldKey?: string;
  sourcePinId?: string;
}

export interface WorldMapCallbacks {
  onTimeCursorChange?: (tick: number) => void;
  onSelectPin?: (pin: MapActivityPin) => void;
  onSelectOrg?: (orgId: string, faction?: MapFactionInfo) => void;
  onSelectRegion?: (regionId: string, worldKey?: string) => void;
  onSelectRoute?: (routeId: string, route?: RouteDelta) => void;
  onProposeDelta?: (proposal: MapEditorProposal) => void;
  onRequestUnboundPlaces?: () => UnboundPlaceItem[] | Promise<UnboundPlaceItem[]>;
}

export interface MountWorldMapOptions {
  theme: 'dark' | 'light';
  locale?: 'zh' | 'en';
  readonly?: boolean;
  spoilers?: boolean;
  baseMaps: BaseMapDocument[];
  bindings?: MapBindingTable;
  callbacks?: WorldMapCallbacks;
  initialSnapshot?: WorldMapSnapshotAtTick;
  /** Optional host clock formatter used to render live time labels while scrubbing ticks. */
  formatTickLabel?: (tick: number) => string;
}

export interface SetTimeCursorOptions {
  silent?: boolean;
  animate?: boolean;
}

export interface WorldMapControllerState {
  tick: number;
  theme: 'dark' | 'light';
  locale: 'zh' | 'en';
  readonly: boolean;
  spoilers: boolean;
  activeWorldKey: string;
  layerVisibility: WorldMapLayerMask;
  highlightedEntityIds: string[];
  hasSnapshot: boolean;
}

export interface WorldMapController {
  setSnapshot(snapshot: WorldMapSnapshotAtTick): void;
  setTimeCursor(tick: number, opts?: SetTimeCursorOptions): void;
  focusTarget(target: WorldMapFocusTarget): void;
  setHighlightEntities(entityIds: string[]): void;
  setTheme(theme: 'dark' | 'light'): void;
  setLayerVisibility(mask: Partial<WorldMapLayerMask>): void;
  setActiveWorld?(worldKey: string): void;
  setBindings?(bindings: MapBindingTable): void;
  resize(): void;
  destroy(): void;
  describeLocationAtTick(tick: number, query: WorldMapLocationQuery): string;
  getState?(): WorldMapControllerState;
}

/* -------------------------------------------------------------------------- */
/* 5. Lightweight Runtime Validation & Sanitization Helpers                   */
/* -------------------------------------------------------------------------- */

export interface BridgeValidationIssue {
  path: string;
  code: string;
  message: string;
}

export type BridgeValidationResult<T> =
  | { ok: true; value: T; warnings: BridgeValidationIssue[] }
  | { ok: false; errors: BridgeValidationIssue[]; warnings: BridgeValidationIssue[] };

const RESERVED_UNSAFE_IDS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_OPAQUE_ID_LENGTH = 512;

const ORG_SCALE_TIER_SET: ReadonlySet<string> = new Set(ALL_ORG_SCALE_TIERS);
const MAP_VISIBILITY_SET: ReadonlySet<string> = new Set(ALL_MAP_VISIBILITIES);
const TERRAIN_MUTATION_OP_SET: ReadonlySet<string> = new Set(ALL_TERRAIN_MUTATION_OPS);
const TERRITORY_CONTROL_KIND_SET: ReadonlySet<string> = new Set(ALL_TERRITORY_CONTROL_KINDS);
const BRIDGE_ROUTE_KIND_SET: ReadonlySet<string> = new Set(ALL_BRIDGE_ROUTE_KINDS);
const BRIDGE_ROUTE_STATUS_SET: ReadonlySet<string> = new Set(ALL_BRIDGE_ROUTE_STATUSES);
const MAP_ACTIVITY_PIN_KIND_SET: ReadonlySet<string> = new Set(ALL_MAP_ACTIVITY_PIN_KINDS);

function hasControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isCoordTuple(value: unknown): value is [number, number] {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    isFiniteNumber(value[0]) &&
    isFiniteNumber(value[1])
  );
}

/**
 * Validates any opaque bridge identifier.
 * Accepts arbitrary delimiter characters (`::`, `:`, `.`, `/`, `-`, Unicode, etc.)
 * without splitting or numeric coercion; rejects empty/whitespace-only strings,
 * control characters, prototype-pollution keys, and oversized strings.
 */
export function isOpaqueIdValid(id: unknown): id is string {
  if (typeof id !== 'string') {
    return false;
  }
  if (id.length === 0 || id.length > MAX_OPAQUE_ID_LENGTH) {
    return false;
  }
  if (id.trim().length === 0) {
    return false;
  }
  if (RESERVED_UNSAFE_IDS.has(id)) {
    return false;
  }
  if (hasControlCharacters(id)) {
    return false;
  }
  return true;
}

/**
 * Resolves an optional `worldKey` to a canonical non-empty opaque string (default `'main'`).
 * Never splits or alters valid non-empty keys.
 */
export function normalizeWorldKey(worldKey?: string): string {
  if (typeof worldKey === 'string' && worldKey.trim().length > 0) {
    return worldKey;
  }
  return DEFAULT_WORLD_KEY;
}

/**
 * Validates and sanitizes an unknown value as a `BaseMapDocument` (v1.0.0).
 * Strips prototype-pollution keys and returns a clean cloned object without mutating input.
 */
export function validateBaseMapDocument(
  input: unknown,
): BridgeValidationResult<BaseMapDocument> {
  const errors: BridgeValidationIssue[] = [];
  const warnings: BridgeValidationIssue[] = [];

  const sanitized = sanitizeUnsafeObject(input);
  if (sanitized.strippedPaths.length > 0) {
    warnings.push({
      path: sanitized.strippedPaths.join(', '),
      code: 'PROTOTYPE_POLLUTION_STRIPPED',
      message: `Stripped unsafe prototype keys: ${sanitized.strippedPaths.join(', ')}`,
    });
  }

  const raw = sanitized.value;
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      warnings,
      errors: [
        {
          path: '$',
          code: 'INVALID_ROOT',
          message: 'BaseMapDocument root must be a plain object.',
        },
      ],
    };
  }

  if (raw.schemaVersion !== BRIDGE_SCHEMA_VERSION) {
    errors.push({
      path: 'schemaVersion',
      code: 'INVALID_SCHEMA_VERSION',
      message: `Expected schemaVersion "${BRIDGE_SCHEMA_VERSION}".`,
    });
  }

  if (!isOpaqueIdValid(raw.mapId)) {
    errors.push({
      path: 'mapId',
      code: 'INVALID_OPAQUE_ID',
      message: 'mapId must be a non-empty valid opaque string.',
    });
  }

  if (raw.worldKey !== undefined && !isOpaqueIdValid(raw.worldKey)) {
    errors.push({
      path: 'worldKey',
      code: 'INVALID_OPAQUE_ID',
      message: 'worldKey, when provided, must be a valid opaque string.',
    });
  }

  if (typeof raw.title !== 'string' || raw.title.trim().length === 0) {
    errors.push({
      path: 'title',
      code: 'INVALID_TITLE',
      message: 'title must be a non-empty string.',
    });
  }

  if (!isFiniteNumber(raw.originTick)) {
    errors.push({
      path: 'originTick',
      code: 'INVALID_TICK',
      message: 'originTick must be a finite number.',
    });
  }

  let width = 0;
  let height = 0;
  if (!isPlainObject(raw.bounds)) {
    errors.push({
      path: 'bounds',
      code: 'INVALID_BOUNDS',
      message: 'bounds must be an object with positive width and height.',
    });
  } else {
    if (!isFiniteNumber(raw.bounds.width) || raw.bounds.width <= 0) {
      errors.push({
        path: 'bounds.width',
        code: 'INVALID_BOUNDS_WIDTH',
        message: 'bounds.width must be a finite positive number.',
      });
    } else {
      width = raw.bounds.width;
    }
    if (!isFiniteNumber(raw.bounds.height) || raw.bounds.height <= 0) {
      errors.push({
        path: 'bounds.height',
        code: 'INVALID_BOUNDS_HEIGHT',
        message: 'bounds.height must be a finite positive number.',
      });
    } else {
      height = raw.bounds.height;
    }
  }

  const regions: BaseMapRegion[] = [];
  if (!Array.isArray(raw.regions)) {
    errors.push({
      path: 'regions',
      code: 'INVALID_REGIONS',
      message: 'regions must be an array.',
    });
  } else {
    const seenRegionIds = new Set<string>();
    for (let i = 0; i < raw.regions.length; i++) {
      const item = raw.regions[i];
      const basePath = `regions[${i}]`;
      if (!isPlainObject(item)) {
        errors.push({
          path: basePath,
          code: 'INVALID_REGION',
          message: 'Region entry must be an object.',
        });
        continue;
      }
      if (!isOpaqueIdValid(item.regionId)) {
        errors.push({
          path: `${basePath}.regionId`,
          code: 'INVALID_OPAQUE_ID',
          message: 'regionId must be a valid opaque string.',
        });
        continue;
      }
      if (seenRegionIds.has(item.regionId)) {
        warnings.push({
          path: `${basePath}.regionId`,
          code: 'DUPLICATE_REGION_ID',
          message: `Duplicate regionId "${item.regionId}" detected.`,
        });
      }
      seenRegionIds.add(item.regionId);

      if (typeof item.name !== 'string' || item.name.trim().length === 0) {
        errors.push({
          path: `${basePath}.name`,
          code: 'INVALID_NAME',
          message: 'Region name must be a non-empty string.',
        });
        continue;
      }
      if (!isCoordTuple(item.center)) {
        errors.push({
          path: `${basePath}.center`,
          code: 'INVALID_COORD',
          message: 'Region center must be a finite [x, y] tuple.',
        });
        continue;
      }

      let tags: string[] | undefined;
      if (item.tags !== undefined) {
        if (!Array.isArray(item.tags) || !item.tags.every((t) => typeof t === 'string')) {
          errors.push({
            path: `${basePath}.tags`,
            code: 'INVALID_TAGS',
            message: 'Region tags must be an array of strings.',
          });
          continue;
        }
        tags = [...item.tags];
      }

      const regionEntry: BaseMapRegion = {
        regionId: item.regionId,
        name: item.name,
        center: [item.center[0], item.center[1]],
      };
      if (tags !== undefined) {
        regionEntry.tags = tags;
      }
      regions.push(regionEntry);
    }
  }

  const places: BaseMapPlace[] = [];
  if (!Array.isArray(raw.places)) {
    errors.push({
      path: 'places',
      code: 'INVALID_PLACES',
      message: 'places must be an array.',
    });
  } else {
    const seenPlaceIds = new Set<string>();
    for (let i = 0; i < raw.places.length; i++) {
      const item = raw.places[i];
      const basePath = `places[${i}]`;
      if (!isPlainObject(item)) {
        errors.push({
          path: basePath,
          code: 'INVALID_PLACE',
          message: 'Place entry must be an object.',
        });
        continue;
      }
      if (!isOpaqueIdValid(item.placeId)) {
        errors.push({
          path: `${basePath}.placeId`,
          code: 'INVALID_OPAQUE_ID',
          message: 'placeId must be a valid opaque string.',
        });
        continue;
      }
      if (seenPlaceIds.has(item.placeId)) {
        warnings.push({
          path: `${basePath}.placeId`,
          code: 'DUPLICATE_PLACE_ID',
          message: `Duplicate placeId "${item.placeId}" detected.`,
        });
      }
      seenPlaceIds.add(item.placeId);

      if (typeof item.name !== 'string' || item.name.trim().length === 0) {
        errors.push({
          path: `${basePath}.name`,
          code: 'INVALID_NAME',
          message: 'Place name must be a non-empty string.',
        });
        continue;
      }
      if (item.regionId !== undefined && !isOpaqueIdValid(item.regionId)) {
        errors.push({
          path: `${basePath}.regionId`,
          code: 'INVALID_OPAQUE_ID',
          message: 'Place regionId, when provided, must be a valid opaque string.',
        });
        continue;
      }
      if (!isCoordTuple(item.coord)) {
        errors.push({
          path: `${basePath}.coord`,
          code: 'INVALID_COORD',
          message: 'Place coord must be a finite [x, y] tuple.',
        });
        continue;
      }
      if (item.kind !== undefined && typeof item.kind !== 'string') {
        errors.push({
          path: `${basePath}.kind`,
          code: 'INVALID_KIND',
          message: 'Place kind, when provided, must be a string.',
        });
        continue;
      }

      const placeEntry: BaseMapPlace = {
        placeId: item.placeId,
        name: item.name,
        coord: [item.coord[0], item.coord[1]],
      };
      if (item.regionId !== undefined) {
        placeEntry.regionId = item.regionId;
      }
      if (item.kind !== undefined) {
        placeEntry.kind = item.kind;
      }
      places.push(placeEntry);
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors, warnings };
  }

  const doc: BaseMapDocument = {
    schemaVersion: BRIDGE_SCHEMA_VERSION,
    mapId: raw.mapId as string,
    title: raw.title as string,
    originTick: raw.originTick as number,
    bounds: { width, height },
    geometry: raw.geometry ?? null,
    regions,
    places,
  };
  if (raw.worldKey !== undefined) {
    doc.worldKey = raw.worldKey as string;
  }

  return { ok: true, value: doc, warnings };
}

function validateVisibilityField(
  value: unknown,
  path: string,
  errors: BridgeValidationIssue[],
): MapVisibility | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !MAP_VISIBILITY_SET.has(value)) {
    errors.push({
      path,
      code: 'INVALID_VISIBILITY',
      message: `visibility must be one of: ${ALL_MAP_VISIBILITIES.join(', ')}.`,
    });
    return undefined;
  }
  return value as MapVisibility;
}

/**
 * Validates and sanitizes an unknown value as a `WorldMapSnapshotAtTick`.
 * Strips prototype-pollution keys and returns a clean cloned object without mutating input.
 */
export function validateSnapshotAtTick(
  input: unknown,
): BridgeValidationResult<WorldMapSnapshotAtTick> {
  const errors: BridgeValidationIssue[] = [];
  const warnings: BridgeValidationIssue[] = [];

  const sanitized = sanitizeUnsafeObject(input);
  if (sanitized.strippedPaths.length > 0) {
    warnings.push({
      path: sanitized.strippedPaths.join(', '),
      code: 'PROTOTYPE_POLLUTION_STRIPPED',
      message: `Stripped unsafe prototype keys: ${sanitized.strippedPaths.join(', ')}`,
    });
  }

  const raw = sanitized.value;
  if (!isPlainObject(raw)) {
    return {
      ok: false,
      warnings,
      errors: [
        {
          path: '$',
          code: 'INVALID_ROOT',
          message: 'WorldMapSnapshotAtTick root must be a plain object.',
        },
      ],
    };
  }

  if (!isFiniteNumber(raw.tick)) {
    errors.push({
      path: 'tick',
      code: 'INVALID_TICK',
      message: 'tick must be a finite number.',
    });
  }
  if (!isFiniteNumber(raw.clockTick)) {
    errors.push({
      path: 'clockTick',
      code: 'INVALID_CLOCK_TICK',
      message: 'clockTick must be a finite number.',
    });
  }
  if (raw.clockLabel !== undefined && typeof raw.clockLabel !== 'string') {
    errors.push({
      path: 'clockLabel',
      code: 'INVALID_CLOCK_LABEL',
      message: 'clockLabel must be a string when provided.',
    });
  }
  if (raw.branchId !== undefined && !isOpaqueIdValid(raw.branchId)) {
    errors.push({
      path: 'branchId',
      code: 'INVALID_OPAQUE_ID',
      message: 'branchId must be a valid opaque string when provided.',
    });
  }
  if (raw.mode !== 'current' && raw.mode !== 'pack') {
    errors.push({
      path: 'mode',
      code: 'INVALID_MODE',
      message: 'mode must be "current" or "pack".',
    });
  }
  if (typeof raw.spoilers !== 'boolean') {
    errors.push({
      path: 'spoilers',
      code: 'INVALID_SPOILERS',
      message: 'spoilers must be a boolean.',
    });
  }

  // Factions
  const factions: MapFactionInfo[] = [];
  if (!Array.isArray(raw.factions)) {
    errors.push({
      path: 'factions',
      code: 'INVALID_FACTIONS',
      message: 'factions must be an array.',
    });
  } else {
    for (let i = 0; i < raw.factions.length; i++) {
      const item = raw.factions[i];
      const basePath = `factions[${i}]`;
      if (!isPlainObject(item)) {
        errors.push({ path: basePath, code: 'INVALID_FACTION', message: 'Faction must be an object.' });
        continue;
      }
      if (!isOpaqueIdValid(item.orgId)) {
        errors.push({ path: `${basePath}.orgId`, code: 'INVALID_OPAQUE_ID', message: 'orgId must be a valid opaque string.' });
        continue;
      }
      if (item.worldKey !== undefined && !isOpaqueIdValid(item.worldKey)) {
        errors.push({ path: `${basePath}.worldKey`, code: 'INVALID_OPAQUE_ID', message: 'worldKey must be a valid opaque string.' });
        continue;
      }
      if (typeof item.name !== 'string' || item.name.trim().length === 0) {
        errors.push({ path: `${basePath}.name`, code: 'INVALID_NAME', message: 'Faction name must be a non-empty string.' });
        continue;
      }
      if (item.color !== undefined && typeof item.color !== 'string') {
        errors.push({ path: `${basePath}.color`, code: 'INVALID_COLOR', message: 'Faction color must be a string.' });
        continue;
      }
      if (
        item.scaleTier !== undefined &&
        (typeof item.scaleTier !== 'string' || !ORG_SCALE_TIER_SET.has(item.scaleTier))
      ) {
        errors.push({
          path: `${basePath}.scaleTier`,
          code: 'INVALID_SCALE_TIER',
          message: `scaleTier must be one of: ${ALL_ORG_SCALE_TIERS.join(', ')}.`,
        });
        continue;
      }
      if (item.scaleWeight !== undefined && !isFiniteNumber(item.scaleWeight)) {
        errors.push({ path: `${basePath}.scaleWeight`, code: 'INVALID_NUMBER', message: 'scaleWeight must be a finite number.' });
        continue;
      }
      if (item.dissolved !== undefined && typeof item.dissolved !== 'boolean') {
        errors.push({ path: `${basePath}.dissolved`, code: 'INVALID_BOOLEAN', message: 'dissolved must be a boolean.' });
        continue;
      }
      let territoryIds: string[] | undefined;
      if (item.territoryIds !== undefined) {
        if (
          !Array.isArray(item.territoryIds) ||
          !item.territoryIds.every((tid) => isOpaqueIdValid(tid))
        ) {
          errors.push({
            path: `${basePath}.territoryIds`,
            code: 'INVALID_TERRITORY_IDS',
            message: 'territoryIds must be an array of valid opaque strings.',
          });
          continue;
        }
        territoryIds = [...item.territoryIds];
      }

      const faction: MapFactionInfo = {
        orgId: item.orgId,
        name: item.name,
      };
      if (item.worldKey !== undefined) faction.worldKey = item.worldKey;
      if (item.color !== undefined) faction.color = item.color;
      if (item.scaleTier !== undefined) faction.scaleTier = item.scaleTier as OrgScaleTier;
      if (item.scaleWeight !== undefined) faction.scaleWeight = item.scaleWeight;
      if (item.dissolved !== undefined) faction.dissolved = item.dissolved;
      if (territoryIds !== undefined) faction.territoryIds = territoryIds;
      factions.push(faction);
    }
  }

  // Terrain Mutations
  const terrainMutations: TerrainMutation[] = [];
  if (!Array.isArray(raw.terrainMutations)) {
    errors.push({
      path: 'terrainMutations',
      code: 'INVALID_TERRAIN_MUTATIONS',
      message: 'terrainMutations must be an array.',
    });
  } else {
    for (let i = 0; i < raw.terrainMutations.length; i++) {
      const item = raw.terrainMutations[i];
      const basePath = `terrainMutations[${i}]`;
      if (!isPlainObject(item)) {
        errors.push({ path: basePath, code: 'INVALID_TERRAIN_MUTATION', message: 'TerrainMutation must be an object.' });
        continue;
      }
      if (!isOpaqueIdValid(item.id)) {
        errors.push({ path: `${basePath}.id`, code: 'INVALID_OPAQUE_ID', message: 'TerrainMutation id must be a valid opaque string.' });
        continue;
      }
      if (!isFiniteNumber(item.tick)) {
        errors.push({ path: `${basePath}.tick`, code: 'INVALID_TICK', message: 'TerrainMutation tick must be a finite number.' });
        continue;
      }
      if (item.revertedAtTick !== undefined && !isFiniteNumber(item.revertedAtTick)) {
        errors.push({ path: `${basePath}.revertedAtTick`, code: 'INVALID_TICK', message: 'revertedAtTick must be a finite number.' });
        continue;
      }
      if (item.worldKey !== undefined && !isOpaqueIdValid(item.worldKey)) {
        errors.push({ path: `${basePath}.worldKey`, code: 'INVALID_OPAQUE_ID', message: 'worldKey must be a valid opaque string.' });
        continue;
      }
      if (typeof item.op !== 'string' || !TERRAIN_MUTATION_OP_SET.has(item.op)) {
        errors.push({
          path: `${basePath}.op`,
          code: 'INVALID_TERRAIN_OP',
          message: `op must be one of: ${ALL_TERRAIN_MUTATION_OPS.join(', ')}.`,
        });
        continue;
      }
      if (!isPlainObject(item.target)) {
        errors.push({ path: `${basePath}.target`, code: 'INVALID_TARGET', message: 'target must be an object.' });
        continue;
      }

      const target: TerrainMutationTarget = {};
      let targetValid = true;
      if (item.target.regionIds !== undefined) {
        if (
          !Array.isArray(item.target.regionIds) ||
          !item.target.regionIds.every((rid) => isOpaqueIdValid(rid))
        ) {
          errors.push({ path: `${basePath}.target.regionIds`, code: 'INVALID_OPAQUE_ID', message: 'target.regionIds must contain valid opaque strings.' });
          targetValid = false;
        } else {
          target.regionIds = [...item.target.regionIds];
        }
      }
      if (item.target.polygon !== undefined) {
        if (
          !Array.isArray(item.target.polygon) ||
          !item.target.polygon.every((pt) => isCoordTuple(pt))
        ) {
          errors.push({ path: `${basePath}.target.polygon`, code: 'INVALID_POLYGON', message: 'target.polygon must be an array of finite [x, y] tuples.' });
          targetValid = false;
        } else {
          target.polygon = item.target.polygon.map((pt) => [pt[0], pt[1]]);
        }
      }
      if (item.target.center !== undefined) {
        if (!isCoordTuple(item.target.center)) {
          errors.push({ path: `${basePath}.target.center`, code: 'INVALID_COORD', message: 'target.center must be a finite [x, y] tuple.' });
          targetValid = false;
        } else {
          target.center = [item.target.center[0], item.target.center[1]];
        }
      }
      if (item.target.radius !== undefined) {
        if (!isFiniteNumber(item.target.radius) || item.target.radius < 0) {
          errors.push({ path: `${basePath}.target.radius`, code: 'INVALID_RADIUS', message: 'target.radius must be a non-negative finite number.' });
          targetValid = false;
        } else {
          target.radius = item.target.radius;
        }
      }
      if (!targetValid) continue;

      if (item.intensity !== undefined && !isFiniteNumber(item.intensity)) {
        errors.push({ path: `${basePath}.intensity`, code: 'INVALID_NUMBER', message: 'intensity must be a finite number.' });
        continue;
      }
      if (typeof item.label !== 'string') {
        errors.push({ path: `${basePath}.label`, code: 'INVALID_LABEL', message: 'label must be a string.' });
        continue;
      }
      if (item.description !== undefined && typeof item.description !== 'string') {
        errors.push({ path: `${basePath}.description`, code: 'INVALID_STRING', message: 'description must be a string.' });
        continue;
      }
      if (item.sourceOccurrenceId !== undefined && !isOpaqueIdValid(item.sourceOccurrenceId)) {
        errors.push({ path: `${basePath}.sourceOccurrenceId`, code: 'INVALID_OPAQUE_ID', message: 'sourceOccurrenceId must be a valid opaque string.' });
        continue;
      }
      if (item.sourceEventId !== undefined && !isOpaqueIdValid(item.sourceEventId)) {
        errors.push({ path: `${basePath}.sourceEventId`, code: 'INVALID_OPAQUE_ID', message: 'sourceEventId must be a valid opaque string.' });
        continue;
      }
      const visibility = validateVisibilityField(item.visibility, `${basePath}.visibility`, errors);
      if (item.visibility !== undefined && visibility === undefined) continue;
      if (item.playerVisible !== undefined && typeof item.playerVisible !== 'boolean') {
        errors.push({ path: `${basePath}.playerVisible`, code: 'INVALID_BOOLEAN', message: 'playerVisible must be a boolean.' });
        continue;
      }

      const mut: TerrainMutation = {
        id: item.id,
        tick: item.tick,
        op: item.op as TerrainMutationOp,
        target,
        label: item.label,
      };
      if (item.revertedAtTick !== undefined) mut.revertedAtTick = item.revertedAtTick;
      if (item.worldKey !== undefined) mut.worldKey = item.worldKey;
      if (item.intensity !== undefined) mut.intensity = item.intensity;
      if (item.description !== undefined) mut.description = item.description;
      if (item.sourceOccurrenceId !== undefined) mut.sourceOccurrenceId = item.sourceOccurrenceId;
      if (item.sourceEventId !== undefined) mut.sourceEventId = item.sourceEventId;
      if (visibility !== undefined) mut.visibility = visibility;
      if (item.playerVisible !== undefined) mut.playerVisible = item.playerVisible;
      terrainMutations.push(mut);
    }
  }

  // Territories
  const territories: TerritoryControlDelta[] = [];
  if (!Array.isArray(raw.territories)) {
    errors.push({
      path: 'territories',
      code: 'INVALID_TERRITORIES',
      message: 'territories must be an array.',
    });
  } else {
    for (let i = 0; i < raw.territories.length; i++) {
      const item = raw.territories[i];
      const basePath = `territories[${i}]`;
      if (!isPlainObject(item)) {
        errors.push({ path: basePath, code: 'INVALID_TERRITORY', message: 'TerritoryControlDelta must be an object.' });
        continue;
      }
      if (!isOpaqueIdValid(item.id)) {
        errors.push({ path: `${basePath}.id`, code: 'INVALID_OPAQUE_ID', message: 'TerritoryControlDelta id must be a valid opaque string.' });
        continue;
      }
      if (!isFiniteNumber(item.tick)) {
        errors.push({ path: `${basePath}.tick`, code: 'INVALID_TICK', message: 'TerritoryControlDelta tick must be a finite number.' });
        continue;
      }
      if (item.worldKey !== undefined && !isOpaqueIdValid(item.worldKey)) {
        errors.push({ path: `${basePath}.worldKey`, code: 'INVALID_OPAQUE_ID', message: 'worldKey must be a valid opaque string.' });
        continue;
      }
      if (!isOpaqueIdValid(item.regionId)) {
        errors.push({ path: `${basePath}.regionId`, code: 'INVALID_OPAQUE_ID', message: 'regionId must be a valid opaque string.' });
        continue;
      }
      if (item.orgId !== null && !isOpaqueIdValid(item.orgId)) {
        errors.push({ path: `${basePath}.orgId`, code: 'INVALID_OPAQUE_ID', message: 'orgId must be null or a valid opaque string.' });
        continue;
      }
      if (typeof item.controlKind !== 'string' || !TERRITORY_CONTROL_KIND_SET.has(item.controlKind)) {
        errors.push({
          path: `${basePath}.controlKind`,
          code: 'INVALID_CONTROL_KIND',
          message: `controlKind must be one of: ${ALL_TERRITORY_CONTROL_KINDS.join(', ')}.`,
        });
        continue;
      }
      let contestedByOrgIds: string[] | undefined;
      if (item.contestedByOrgIds !== undefined) {
        if (
          !Array.isArray(item.contestedByOrgIds) ||
          !item.contestedByOrgIds.every((cid) => isOpaqueIdValid(cid))
        ) {
          errors.push({ path: `${basePath}.contestedByOrgIds`, code: 'INVALID_OPAQUE_ID', message: 'contestedByOrgIds must contain valid opaque strings.' });
          continue;
        }
        contestedByOrgIds = [...item.contestedByOrgIds];
      }
      if (item.sourceOccurrenceId !== undefined && !isOpaqueIdValid(item.sourceOccurrenceId)) {
        errors.push({ path: `${basePath}.sourceOccurrenceId`, code: 'INVALID_OPAQUE_ID', message: 'sourceOccurrenceId must be a valid opaque string.' });
        continue;
      }
      const visibility = validateVisibilityField(item.visibility, `${basePath}.visibility`, errors);
      if (item.visibility !== undefined && visibility === undefined) continue;
      if (item.playerVisible !== undefined && typeof item.playerVisible !== 'boolean') {
        errors.push({ path: `${basePath}.playerVisible`, code: 'INVALID_BOOLEAN', message: 'playerVisible must be a boolean.' });
        continue;
      }

      const delta: TerritoryControlDelta = {
        id: item.id,
        tick: item.tick,
        regionId: item.regionId,
        orgId: item.orgId,
        controlKind: item.controlKind as TerritoryControlKind,
      };
      if (item.worldKey !== undefined) delta.worldKey = item.worldKey;
      if (contestedByOrgIds !== undefined) delta.contestedByOrgIds = contestedByOrgIds;
      if (item.sourceOccurrenceId !== undefined) delta.sourceOccurrenceId = item.sourceOccurrenceId;
      if (visibility !== undefined) delta.visibility = visibility;
      if (item.playerVisible !== undefined) delta.playerVisible = item.playerVisible;
      territories.push(delta);
    }
  }

  // Routes
  const routes: RouteDelta[] = [];
  if (!Array.isArray(raw.routes)) {
    errors.push({
      path: 'routes',
      code: 'INVALID_ROUTES',
      message: 'routes must be an array.',
    });
  } else {
    for (let i = 0; i < raw.routes.length; i++) {
      const item = raw.routes[i];
      const basePath = `routes[${i}]`;
      if (!isPlainObject(item)) {
        errors.push({ path: basePath, code: 'INVALID_ROUTE', message: 'RouteDelta must be an object.' });
        continue;
      }
      if (!isOpaqueIdValid(item.id)) {
        errors.push({ path: `${basePath}.id`, code: 'INVALID_OPAQUE_ID', message: 'RouteDelta id must be a valid opaque string.' });
        continue;
      }
      if (!isOpaqueIdValid(item.routeId)) {
        errors.push({ path: `${basePath}.routeId`, code: 'INVALID_OPAQUE_ID', message: 'routeId must be a valid opaque string.' });
        continue;
      }
      if (!isFiniteNumber(item.tick)) {
        errors.push({ path: `${basePath}.tick`, code: 'INVALID_TICK', message: 'RouteDelta tick must be a finite number.' });
        continue;
      }
      if (item.worldKey !== undefined && !isOpaqueIdValid(item.worldKey)) {
        errors.push({ path: `${basePath}.worldKey`, code: 'INVALID_OPAQUE_ID', message: 'worldKey must be a valid opaque string.' });
        continue;
      }
      if (typeof item.kind !== 'string' || !BRIDGE_ROUTE_KIND_SET.has(item.kind)) {
        errors.push({
          path: `${basePath}.kind`,
          code: 'INVALID_ROUTE_KIND',
          message: `Route kind must be one of: ${ALL_BRIDGE_ROUTE_KINDS.join(', ')}.`,
        });
        continue;
      }
      if (typeof item.name !== 'string') {
        errors.push({ path: `${basePath}.name`, code: 'INVALID_NAME', message: 'Route name must be a string.' });
        continue;
      }
      if (typeof item.status !== 'string' || !BRIDGE_ROUTE_STATUS_SET.has(item.status)) {
        errors.push({
          path: `${basePath}.status`,
          code: 'INVALID_ROUTE_STATUS',
          message: `Route status must be one of: ${ALL_BRIDGE_ROUTE_STATUSES.join(', ')}.`,
        });
        continue;
      }
      if (!Array.isArray(item.waypoints)) {
        errors.push({ path: `${basePath}.waypoints`, code: 'INVALID_WAYPOINTS', message: 'waypoints must be an array.' });
        continue;
      }
      const waypoints: RouteWaypoint[] = [];
      let wpValid = true;
      for (let w = 0; w < item.waypoints.length; w++) {
        const wp = item.waypoints[w];
        const wpPath = `${basePath}.waypoints[${w}]`;
        if (!isPlainObject(wp)) {
          errors.push({ path: wpPath, code: 'INVALID_WAYPOINT', message: 'Waypoint must be an object.' });
          wpValid = false;
          continue;
        }
        if (wp.placeId !== undefined && !isOpaqueIdValid(wp.placeId)) {
          errors.push({ path: `${wpPath}.placeId`, code: 'INVALID_OPAQUE_ID', message: 'Waypoint placeId must be a valid opaque string.' });
          wpValid = false;
          continue;
        }
        if (!isCoordTuple(wp.coord)) {
          errors.push({ path: `${wpPath}.coord`, code: 'INVALID_COORD', message: 'Waypoint coord must be a finite [x, y] tuple.' });
          wpValid = false;
          continue;
        }
        if (wp.worldKey !== undefined && !isOpaqueIdValid(wp.worldKey)) {
          errors.push({ path: `${wpPath}.worldKey`, code: 'INVALID_OPAQUE_ID', message: 'Waypoint worldKey must be a valid opaque string.' });
          wpValid = false;
          continue;
        }
        const cleanWp: RouteWaypoint = { coord: [wp.coord[0], wp.coord[1]] };
        if (wp.placeId !== undefined) cleanWp.placeId = wp.placeId;
        if (wp.worldKey !== undefined) cleanWp.worldKey = wp.worldKey;
        waypoints.push(cleanWp);
      }
      if (!wpValid) continue;

      if (item.progress !== undefined && !isFiniteNumber(item.progress)) {
        errors.push({ path: `${basePath}.progress`, code: 'INVALID_NUMBER', message: 'progress must be a finite number.' });
        continue;
      }
      if (item.controllerOrgId !== undefined && !isOpaqueIdValid(item.controllerOrgId)) {
        errors.push({ path: `${basePath}.controllerOrgId`, code: 'INVALID_OPAQUE_ID', message: 'controllerOrgId must be a valid opaque string.' });
        continue;
      }
      if (item.sourceOccurrenceId !== undefined && !isOpaqueIdValid(item.sourceOccurrenceId)) {
        errors.push({ path: `${basePath}.sourceOccurrenceId`, code: 'INVALID_OPAQUE_ID', message: 'sourceOccurrenceId must be a valid opaque string.' });
        continue;
      }
      const visibility = validateVisibilityField(item.visibility, `${basePath}.visibility`, errors);
      if (item.visibility !== undefined && visibility === undefined) continue;
      if (item.playerVisible !== undefined && typeof item.playerVisible !== 'boolean') {
        errors.push({ path: `${basePath}.playerVisible`, code: 'INVALID_BOOLEAN', message: 'playerVisible must be a boolean.' });
        continue;
      }

      const route: RouteDelta = {
        id: item.id,
        routeId: item.routeId,
        tick: item.tick,
        kind: item.kind as BridgeRouteKind,
        name: item.name,
        waypoints,
        status: item.status as BridgeRouteStatus,
      };
      if (item.worldKey !== undefined) route.worldKey = item.worldKey;
      if (item.progress !== undefined) route.progress = item.progress;
      if (item.controllerOrgId !== undefined) route.controllerOrgId = item.controllerOrgId;
      if (item.sourceOccurrenceId !== undefined) route.sourceOccurrenceId = item.sourceOccurrenceId;
      if (visibility !== undefined) route.visibility = visibility;
      if (item.playerVisible !== undefined) route.playerVisible = item.playerVisible;
      routes.push(route);
    }
  }

  // Activity Pins
  const pins: MapActivityPin[] = [];
  if (!Array.isArray(raw.pins)) {
    errors.push({
      path: 'pins',
      code: 'INVALID_PINS',
      message: 'pins must be an array.',
    });
  } else {
    for (let i = 0; i < raw.pins.length; i++) {
      const item = raw.pins[i];
      const basePath = `pins[${i}]`;
      if (!isPlainObject(item)) {
        errors.push({ path: basePath, code: 'INVALID_PIN', message: 'MapActivityPin must be an object.' });
        continue;
      }
      if (!isOpaqueIdValid(item.pinId)) {
        errors.push({ path: `${basePath}.pinId`, code: 'INVALID_OPAQUE_ID', message: 'pinId must be a valid opaque string.' });
        continue;
      }
      if (typeof item.kind !== 'string' || !MAP_ACTIVITY_PIN_KIND_SET.has(item.kind)) {
        errors.push({
          path: `${basePath}.kind`,
          code: 'INVALID_PIN_KIND',
          message: `Pin kind must be one of: ${ALL_MAP_ACTIVITY_PIN_KINDS.join(', ')}.`,
        });
        continue;
      }
      if (typeof item.title !== 'string' || item.title.trim().length === 0) {
        errors.push({ path: `${basePath}.title`, code: 'INVALID_TITLE', message: 'Pin title must be a non-empty string.' });
        continue;
      }
      if (item.summary !== undefined && typeof item.summary !== 'string') {
        errors.push({ path: `${basePath}.summary`, code: 'INVALID_STRING', message: 'Pin summary must be a string.' });
        continue;
      }
      if (item.worldKey !== undefined && !isOpaqueIdValid(item.worldKey)) {
        errors.push({ path: `${basePath}.worldKey`, code: 'INVALID_OPAQUE_ID', message: 'worldKey must be a valid opaque string.' });
        continue;
      }
      if (item.entityId !== undefined && !isOpaqueIdValid(item.entityId)) {
        errors.push({ path: `${basePath}.entityId`, code: 'INVALID_OPAQUE_ID', message: 'entityId must be a valid opaque string.' });
        continue;
      }
      if (item.occurrenceId !== undefined && !isOpaqueIdValid(item.occurrenceId)) {
        errors.push({ path: `${basePath}.occurrenceId`, code: 'INVALID_OPAQUE_ID', message: 'occurrenceId must be a valid opaque string.' });
        continue;
      }
      if (item.packEventId !== undefined && !isOpaqueIdValid(item.packEventId)) {
        errors.push({ path: `${basePath}.packEventId`, code: 'INVALID_OPAQUE_ID', message: 'packEventId must be a valid opaque string.' });
        continue;
      }
      if (item.placeId !== undefined && !isOpaqueIdValid(item.placeId)) {
        errors.push({ path: `${basePath}.placeId`, code: 'INVALID_OPAQUE_ID', message: 'placeId must be a valid opaque string.' });
        continue;
      }
      if (item.regionId !== undefined && !isOpaqueIdValid(item.regionId)) {
        errors.push({ path: `${basePath}.regionId`, code: 'INVALID_OPAQUE_ID', message: 'regionId must be a valid opaque string.' });
        continue;
      }
      if (item.coord !== undefined && !isCoordTuple(item.coord)) {
        errors.push({ path: `${basePath}.coord`, code: 'INVALID_COORD', message: 'Pin coord must be a finite [x, y] tuple.' });
        continue;
      }
      if (!isFiniteNumber(item.tickLo)) {
        errors.push({ path: `${basePath}.tickLo`, code: 'INVALID_TICK', message: 'Pin tickLo must be a finite number.' });
        continue;
      }
      if (!isFiniteNumber(item.tickHi)) {
        errors.push({ path: `${basePath}.tickHi`, code: 'INVALID_TICK', message: 'Pin tickHi must be a finite number.' });
        continue;
      }
      if (item.tickHi < item.tickLo) {
        warnings.push({
          path: `${basePath}.tickHi`,
          code: 'PIN_TICK_RANGE_INVERTED',
          message: `Pin "${item.pinId}" has tickHi (${item.tickHi}) < tickLo (${item.tickLo}).`,
        });
      }
      if (item.importance !== undefined && !isFiniteNumber(item.importance)) {
        errors.push({ path: `${basePath}.importance`, code: 'INVALID_NUMBER', message: 'Pin importance must be a finite number.' });
        continue;
      }
      if (item.anchorClass !== undefined && typeof item.anchorClass !== 'string') {
        errors.push({ path: `${basePath}.anchorClass`, code: 'INVALID_STRING', message: 'anchorClass must be a string.' });
        continue;
      }
      if (item.erosionStatus !== undefined && typeof item.erosionStatus !== 'string') {
        errors.push({ path: `${basePath}.erosionStatus`, code: 'INVALID_STRING', message: 'erosionStatus must be a string.' });
        continue;
      }
      const visibility = validateVisibilityField(item.visibility, `${basePath}.visibility`, errors);
      if (item.visibility !== undefined && visibility === undefined) continue;
      if (item.playerVisible !== undefined && typeof item.playerVisible !== 'boolean') {
        errors.push({ path: `${basePath}.playerVisible`, code: 'INVALID_BOOLEAN', message: 'playerVisible must be a boolean.' });
        continue;
      }

      const pin: MapActivityPin = {
        pinId: item.pinId,
        kind: item.kind as MapActivityPinKind,
        title: item.title,
        tickLo: item.tickLo,
        tickHi: item.tickHi,
      };
      if (item.summary !== undefined) pin.summary = item.summary;
      if (item.worldKey !== undefined) pin.worldKey = item.worldKey;
      if (item.entityId !== undefined) pin.entityId = item.entityId;
      if (item.occurrenceId !== undefined) pin.occurrenceId = item.occurrenceId;
      if (item.packEventId !== undefined) pin.packEventId = item.packEventId;
      if (item.placeId !== undefined) pin.placeId = item.placeId;
      if (item.regionId !== undefined) pin.regionId = item.regionId;
      if (item.coord !== undefined) pin.coord = [item.coord[0], item.coord[1]];
      if (item.importance !== undefined) pin.importance = item.importance;
      if (item.anchorClass !== undefined) pin.anchorClass = item.anchorClass;
      if (item.erosionStatus !== undefined) pin.erosionStatus = item.erosionStatus;
      if (visibility !== undefined) pin.visibility = visibility;
      if (item.playerVisible !== undefined) pin.playerVisible = item.playerVisible;
      pins.push(pin);
    }
  }

  let highlightedEntityIds: string[] | undefined;
  if (raw.highlightedEntityIds !== undefined) {
    if (
      !Array.isArray(raw.highlightedEntityIds) ||
      !raw.highlightedEntityIds.every((eid) => isOpaqueIdValid(eid))
    ) {
      errors.push({
        path: 'highlightedEntityIds',
        code: 'INVALID_OPAQUE_ID',
        message: 'highlightedEntityIds must be an array of valid opaque strings.',
      });
    } else {
      highlightedEntityIds = [...raw.highlightedEntityIds];
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors, warnings };
  }

  const snapshot: WorldMapSnapshotAtTick = {
    tick: raw.tick as number,
    clockTick: raw.clockTick as number,
    mode: raw.mode as 'current' | 'pack',
    spoilers: raw.spoilers as boolean,
    factions,
    terrainMutations,
    territories,
    routes,
    pins,
  };
  if (raw.clockLabel !== undefined) snapshot.clockLabel = raw.clockLabel as string;
  if (raw.branchId !== undefined) snapshot.branchId = raw.branchId as string;
  if (highlightedEntityIds !== undefined) snapshot.highlightedEntityIds = highlightedEntityIds;

  return { ok: true, value: snapshot, warnings };
}

/* -------------------------------------------------------------------------- */
/* 6. Zero-Engine Studio Geometry & Pre-Baked Runtime Scene Contracts         */
/* -------------------------------------------------------------------------- */

export const WMS_BASE_MAP_GEOMETRY_KIND = 'wms-base-geometry/v1' as const;

export interface BaseMapRegionGeometry {
  regionId: string;
  name: string;
  center: [number, number];
  /** MultiPolygon: [polygonIdx][ringIdx][vertexIdx] with closed rings. */
  polygons: [number, number][][][];
  cellIds?: number[];
  realmId?: string | null;
  tags?: string[];
}

export interface WmsRuntimeBiomeCell {
  cellId: number;
  polygon: Vec2[];
  center: Vec2;
  elevation: number;
  isLand: boolean;
  isLake: boolean;
  biome: BiomeId;
  bathymetryZone?: BathymetryZone;
  waterDepthNormalized?: number;
}

/**
 * Compact, 100% JSON-serializable pre-baked scene snapshot stored inside `WmsBaseMapGeometry`
 * so the slim offline `RuntimeMapRenderer` renders rich Studio overworlds, provinces,
 * relief stamps, colored elevation contours, vertical Z-layers, 14K backdrop tile pyramids,
 * and 3-tier LOD city street layouts with ZERO `buildRenderScene` / `generator.ts` dependency.
 */
export interface WmsRuntimeSceneSnapshot {
  width: number;
  height: number;
  seed: string;
  seaLevel: number;
  geographyRevision: number;
  landmasses: RenderedCoastline[];
  lakes: RenderedCoastline[];
  shallowWaterPolygons: Vec2[][];
  rivers: RenderedRiver[];
  biomeCells?: WmsRuntimeBiomeCell[];
  elevationContours?: ElevationContourLevel[];
  bathymetry?: RenderedBathymetry;
  provinces?: RenderedProvince[];
  reliefStamps?: ReliefStampItem[];
  featureSymbols?: RenderedFeatureSymbol[];
  settlements?: SettlementEntity[];
  boundaryAnchors?: BoundaryAnchor[];
  activeZLayerId?: string;
  zLayers?: ZLayer[];
  streetLayout?: StreetLayoutScene;
  streetLayoutsByLayer?: Record<string, StreetLayoutScene>;
  hasSculptedTerrain?: boolean;
  backdropImage?: BackdropImageConfig | null;
  layerVisibility?: LayerVisibility;
}

export interface WmsBaseMapGeometry {
  kind: typeof WMS_BASE_MAP_GEOMETRY_KIND;
  document: MapDocumentV1;
  regionGeometries: Record<string, BaseMapRegionGeometry>;
  realmToRegionIds: Record<string, string[]>;
  cellToRegionId: Record<string, string>;
  /** Optional pre-baked JSON-serializable scene snapshot for zero-engine offline rendering. */
  runtimeScene?: WmsRuntimeSceneSnapshot;
}

export function isWmsBaseMapGeometry(geometry: unknown): geometry is WmsBaseMapGeometry {
  if (geometry === null || typeof geometry !== 'object' || Array.isArray(geometry)) {
    return false;
  }
  const rec = geometry as Record<string, unknown>;
  return (
    rec.kind === WMS_BASE_MAP_GEOMETRY_KIND &&
    typeof rec.document === 'object' &&
    rec.document !== null &&
    typeof rec.regionGeometries === 'object' &&
    rec.regionGeometries !== null
  );
}

function cloneBridgePolygons(polygons: readonly Vec2[][][]): [number, number][][][] {
  return polygons.map((poly) =>
    poly.map((ring) => closeRing(ring).map((pt) => [pt[0], pt[1]] as [number, number])),
  );
}

function clipPolygonByHalfPlane(
  polygon: readonly [number, number][],
  midX: number,
  midY: number,
  nx: number,
  ny: number,
): [number, number][] {
  if (polygon.length < 3) return [];
  const out: [number, number][] = [];
  const evalPt = (p: [number, number]) => (p[0] - midX) * nx + (p[1] - midY) * ny;

  let prev = polygon[polygon.length - 1];
  let prevVal = evalPt(prev);
  let prevIn = prevVal <= 1e-9;

  for (let i = 0; i < polygon.length; i++) {
    const curr = polygon[i];
    const currVal = evalPt(curr);
    const currIn = currVal <= 1e-9;

    if (currIn) {
      if (!prevIn) {
        const denom = currVal - prevVal;
        const t = Math.abs(denom) < 1e-12 ? 0 : -prevVal / denom;
        out.push([
          prev[0] + t * (curr[0] - prev[0]),
          prev[1] + t * (curr[1] - prev[1]),
        ]);
      }
      out.push([curr[0], curr[1]]);
    } else if (prevIn) {
      const denom = currVal - prevVal;
      const t = Math.abs(denom) < 1e-12 ? 0 : -prevVal / denom;
      out.push([
        prev[0] + t * (curr[0] - prev[0]),
        prev[1] + t * (curr[1] - prev[1]),
      ]);
    }

    prev = curr;
    prevVal = currVal;
    prevIn = currIn;
  }

  const deduped: [number, number][] = [];
  for (let i = 0; i < out.length; i++) {
    const pt = out[i];
    const prevPt = deduped[deduped.length - 1];
    if (!prevPt || Math.hypot(pt[0] - prevPt[0], pt[1] - prevPt[1]) > 1e-5) {
      deduped.push(pt);
    }
  }
  if (deduped.length > 1) {
    const first = deduped[0];
    const last = deduped[deduped.length - 1];
    if (Math.hypot(first[0] - last[0], first[1] - last[1]) <= 1e-5) {
      deduped.pop();
    }
  }
  return deduped;
}

/**
 * Extracts materialized region polygons from `baseMap.geometry` when present, OR
 * deterministically synthesizes clean, watertight Voronoi polygons clipped to
 * `baseMap.bounds` from `baseMap.regions` centers when `geometry` is `null` or
 * an unknown external format. (Zero engine/generator dependencies.)
 */
export function extractOrSynthesizeRegionPolygons(
  baseMap: BaseMapDocument,
): Record<string, BaseMapRegionGeometry> {
  const result: Record<string, BaseMapRegionGeometry> = {};
  const { width, height } = baseMap.bounds;

  if (isWmsBaseMapGeometry(baseMap.geometry)) {
    const stored = baseMap.geometry.regionGeometries;
    for (const rid of Object.keys(stored)) {
      const entry = stored[rid];
      if (!entry) continue;
      const copy: BaseMapRegionGeometry = {
        regionId: entry.regionId,
        name: entry.name,
        center: [entry.center[0], entry.center[1]],
        polygons: cloneBridgePolygons(entry.polygons),
      };
      if (entry.cellIds !== undefined) copy.cellIds = [...entry.cellIds];
      if (entry.realmId !== undefined) copy.realmId = entry.realmId;
      if (entry.tags !== undefined) copy.tags = [...entry.tags];
      result[rid] = copy;
    }

    const allCovered = baseMap.regions.every((r) => result[r.regionId] !== undefined);
    if (allCovered) {
      return result;
    }
  }

  const regions = baseMap.regions;
  const n = regions.length;
  if (n === 0) {
    return result;
  }

  const sites: [number, number][] = regions.map((r, idx) => {
    const x = Math.max(0, Math.min(width, r.center[0]));
    const y = Math.max(0, Math.min(height, r.center[1]));
    for (let prev = 0; prev < idx; prev++) {
      if (Math.hypot(x - regions[prev].center[0], y - regions[prev].center[1]) < 1e-4) {
        const angle = (idx * 2.399963229728653) % (Math.PI * 2);
        return [
          Math.max(0.01, Math.min(width - 0.01, x + Math.cos(angle) * 0.05)),
          Math.max(0.01, Math.min(height - 0.01, y + Math.sin(angle) * 0.05)),
        ];
      }
    }
    return [x, y];
  });

  const maxClipNeighbors = 48;
  for (let i = 0; i < n; i++) {
    const reg = regions[i];
    if (result[reg.regionId]) continue;

    let poly: [number, number][] = [
      [0, 0],
      [width, 0],
      [width, height],
      [0, height],
    ];

    const siteA = sites[i];
    let neighborIndices: number[];
    if (n - 1 <= maxClipNeighbors) {
      neighborIndices = [];
      for (let j = 0; j < n; j++) {
        if (j !== i) neighborIndices.push(j);
      }
    } else {
      const scored: Array<{ j: number; d2: number }> = [];
      for (let j = 0; j < n; j++) {
        if (j === i) continue;
        const dx = sites[j][0] - siteA[0];
        const dy = sites[j][1] - siteA[1];
        scored.push({ j, d2: dx * dx + dy * dy });
      }
      scored.sort((a, b) => a.d2 - b.d2);
      neighborIndices = scored.slice(0, maxClipNeighbors).map((s) => s.j);
    }

    for (let k = 0; k < neighborIndices.length; k++) {
      const siteB = sites[neighborIndices[k]];
      const dx = siteB[0] - siteA[0];
      const dy = siteB[1] - siteA[1];
      if (dx * dx + dy * dy < 1e-10) continue;
      const midX = (siteA[0] + siteB[0]) * 0.5;
      const midY = (siteA[1] + siteB[1]) * 0.5;
      poly = clipPolygonByHalfPlane(poly, midX, midY, dx, dy);
      if (poly.length < 3) break;
    }

    const normalized = poly.length >= 3 ? closeRing(ensurePositiveWinding(poly)) : [];
    const polygons: [number, number][][][] =
      normalized.length >= 4
        ? [[normalized.map((pt) => [pt[0], pt[1]] as [number, number])]]
        : [];

    const entry: BaseMapRegionGeometry = {
      regionId: reg.regionId,
      name: reg.name,
      center:
        normalized.length >= 4
          ? polygonCentroid(normalized)
          : [reg.center[0], reg.center[1]],
      polygons,
    };
    if (reg.tags !== undefined) entry.tags = [...reg.tags];
    result[reg.regionId] = entry;
  }

  return result;
}
