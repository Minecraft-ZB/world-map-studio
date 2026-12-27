/**
 * World Map Studio — Single Source of Truth Document & Living World Types (v1.0.0)
 *
 * Pure TypeScript, zero React / DOM / browser dependencies.
 * All layers (engine, renderer, themes, integration, adapters, state, ui) align to these types.
 */

import type {
  BackdropImageConfig,
  EraPresetId,
  ImageTilePyramidMeta,
  MapScaleKind,
  OnionSkinConfig,
  VerticalPortal,
  ZLayer,
} from './atlas';

export const DOCUMENT_FORMAT = 'world-map-studio/document' as const;
export const CURRENT_SCHEMA_VERSION = '1.0.0' as const;
export const SUPPORTED_SCHEMA_MAJOR = 1 as const;
export const SUPPORTED_SCHEMA_MINOR = 0 as const;

export const DEFAULT_COORDINATE_WIDTH = 1600 as const;
export const DEFAULT_COORDINATE_HEIGHT = 1000 as const;

export const EXTENSION_NAMESPACE_REGEX = /^[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)+$/;

export type Vec2 = [number, number];
export type BBox = [number, number, number, number];

/** Reverse-DNS keyed third-party extension payloads, preserved losslessly across load/edit/save. */
export type ExtensionMap = Record<string, Record<string, unknown>>;

export type EntitySource = 'generated' | 'edited' | 'manual';

export const ALL_THEME_IDS = [
  'parchment-fantasy',
  'modern-atlas',
  'dark-tactical',
  'tracing-overlay',
] as const;
export type ThemeId = (typeof ALL_THEME_IDS)[number];

export const ALL_CONTINENT_TEMPLATES = [
  'single-continent',
  'archipelago',
  'shattered',
  'inland-sea',
  'blank-ocean',
] as const;
export type ContinentTemplate = (typeof ALL_CONTINENT_TEMPLATES)[number];

export const ALL_ROAD_DENSITY_TIERS = ['sparse', 'standard', 'dense'] as const;
export type RoadDensityTier = (typeof ALL_ROAD_DENSITY_TIERS)[number];

export const ALL_LAYER_IDS = [
  'terrain',
  'biomes',
  'water',
  'realms',
  'provinces',
  'routes',
  'settlements',
  'labels',
  'annotations',
  'grid',
  'decorations',
] as const;
export type LayerId = (typeof ALL_LAYER_IDS)[number];

export const ALL_OPTIONAL_LAYER_IDS = [
  'contours',
  'hypsometric',
  'vegetation',
  'farmland',
  'reliefStamps',
] as const;
export type OptionalLayerId = (typeof ALL_OPTIONAL_LAYER_IDS)[number];
export type LayerToggleId = LayerId | OptionalLayerId;

export type LayerVisibility = Record<LayerId, boolean> &
  Partial<Record<OptionalLayerId, boolean>>;

export const ALL_BIOME_IDS = [
  'ocean',
  'shallow_sea',
  'lake',
  'tundra',
  'snow',
  'taiga',
  'temperate_forest',
  'grassland',
  'desert',
  'savanna',
  'tropical_forest',
  'wetland',
  'mountain',
  'farmland',
] as const;
export type BiomeId = (typeof ALL_BIOME_IDS)[number];

export const ALL_SETTLEMENT_KINDS = [
  'capital',
  'city',
  'town',
  'village',
  'fortress',
  'port',
  'airport',
  'ruin',
  'landmark',
] as const;
export type SettlementKind = (typeof ALL_SETTLEMENT_KINDS)[number];

export const ALL_SETTLEMENT_STATUSES = [
  'thriving',
  'building',
  'damaged',
  'ruined',
] as const;
export type SettlementStatus = (typeof ALL_SETTLEMENT_STATUSES)[number];

export const ALL_ROUTE_KINDS = ['road', 'railway', 'sea_lane', 'air_lane'] as const;
export type RouteKind = (typeof ALL_ROUTE_KINDS)[number];

export const ALL_ROUTE_STATUSES = ['active', 'building', 'disrupted'] as const;
export type RouteStatus = (typeof ALL_ROUTE_STATUSES)[number];

export const ALL_REALM_TYPES = [
  'empire',
  'kingdom',
  'republic',
  'federation',
  'city_state',
  'guild',
  'order',
  'tribal',
  'unclaimed',
] as const;
export type RealmType = (typeof ALL_REALM_TYPES)[number];

export const ALL_REGION_KINDS = [
  'mountain_range',
  'forest',
  'desert',
  'sea',
  'plains',
  'swamp',
  'tundra',
  'island_chain',
  'region',
] as const;
export type RegionKind = (typeof ALL_REGION_KINDS)[number];

export const ALL_ANNOTATION_KINDS = ['pin', 'label', 'area', 'note'] as const;
export type AnnotationKind = (typeof ALL_ANNOTATION_KINDS)[number];

export const ALL_OVERLAY_PIN_KINDS = [
  'party',
  'army',
  'quest',
  'marker',
  'alert',
  'custom',
] as const;
export type OverlayPinKind = (typeof ALL_OVERLAY_PIN_KINDS)[number];

export type GeoProjectionPreset = 'mercator-friendly' | 'full-world' | 'custom';

export const GEO_PROJECTION_BOUNDS: Record<
  Exclude<GeoProjectionPreset, 'custom'>,
  BBox
> = {
  'mercator-friendly': [-60, -36, 60, 36],
  'full-world': [-180, -85, 180, 85],
};

export interface MapMeta {
  id: string;
  title: string;
  description: string;
  author: string;
  tags: string[];
  license: string;
  createdAt: string;
  updatedAt: string;
  appVersion: string;
}

export const ALL_MAP_SCALE_UNITS = ['m', 'km', 'mi', 'leagues'] as const;
export type MapScaleUnit = (typeof ALL_MAP_SCALE_UNITS)[number];

export interface MapScaleConfig {
  units: MapScaleUnit;
  unitsPerLogicalUnit: number;
}

export interface GeoProjectionConfig {
  preset: GeoProjectionPreset;
  /** [west, south, east, north] in WGS84 degrees */
  bounds: BBox;
}

export interface CoordinateSystem {
  width: number;
  height: number;
  origin: 'top-left';
  scale: MapScaleConfig;
  geoProjection: GeoProjectionConfig;
}

export interface GeneratorParams {
  /** Missing in pre-upgrade documents. Keep their original geography. */
  hydrologyModel?: 'classic' | 'relief';
  /** New modern maps only. Absent in existing projects, which retain point symbols. */
  modernExtent?: 'world' | 'region';
  template: ContinentTemplate;
  /** Target Voronoi cell count (default 4500; presets 2500 / 4500 / 8000). */
  cellCount: number;
  /** Normalized ocean threshold in [0, 1]. */
  seaLevel: number;
  /** Terrain elevation roughness / noise persistence in [0, 1]. */
  roughness: number;
  /** Global climate moisture level in [0, 1]. */
  moisture: number;
  /** Initial procedural realm/faction count (0..16). */
  realmCount: number;
  /** Procedural settlement density in [0, 1]. */
  settlementDensity: number;
  /** Initial procedural overworld road density ('sparse' | 'standard' | 'dense', default 'standard'). */
  roadDensity?: RoadDensityTier;
}

export interface GeneratorConfig {
  engine: 'wms-core';
  engineVersion: string;
  seed: string;
  params: GeneratorParams;
}

export interface CellOverride {
  /** Absolute normalized elevation override in [0, 1]. */
  elevation?: number;
  /** Additive elevation adjustment (applied before clamping to [0, 1]). */
  elevationDelta?: number;
  /** Permanent regional ice explicitly mapped below the alpine snowline. */
  regionalIce?: boolean;
  /** Explicit biome override painted by user or mutation. */
  biome?: BiomeId;
}

export interface MapOverrides {
  format: 'engine-delta/v1';
  /** Sparse map of stringified cellId -> elevation/biome override. */
  cells: Record<string, CellOverride>;
  /** Sparse map of stringified cellId -> owning realmId (or null for unclaimed). */
  realmCells: Record<string, string | null>;
}

export interface SimplePolygonGeometry {
  type: 'Polygon';
  coordinates: Vec2[][];
}

export interface SimpleMultiPolygonGeometry {
  type: 'MultiPolygon';
  coordinates: Vec2[][][];
}

export interface SimpleLineStringGeometry {
  type: 'LineString';
  coordinates: Vec2[];
}

export type RegionGeometry =
  | SimplePolygonGeometry
  | SimpleMultiPolygonGeometry
  | SimpleLineStringGeometry;

export type RealmGeometry = SimplePolygonGeometry | SimpleMultiPolygonGeometry;

export interface RegionEntity {
  id: string;
  name: string;
  kind: RegionKind;
  labelAnchor: Vec2;
  geometry: RegionGeometry;
  summary?: string;
  source: EntitySource;
  locked?: boolean;
  extensions?: ExtensionMap;
}

export interface RealmEntity {
  id: string;
  name: string;
  type: RealmType;
  color: string;
  borderColor?: string;
  capitalId?: string | null;
  labelAnchor: Vec2;
  /** Materialized boundary geometry so external consumers need not run the generator. */
  geometry?: RealmGeometry;
  summary?: string;
  source: EntitySource;
  locked?: boolean;
  extensions?: ExtensionMap;
}

export interface ProvinceEntity {
  id: string;
  name: string;
  realmId: string | null;
  color?: string;
  /** MultiPolygon: [polygonIndex][ringIndex][vertexIndex] (CW outer / CCW holes). */
  polygons: Vec2[][][];
  labelAnchor: Vec2;
  capitalId?: string | null;
  notes?: string;
  source?: EntitySource;
  locked?: boolean;
  extensions?: ExtensionMap;
}

export interface SettlementEntity {
  id: string;
  name: string;
  kind: SettlementKind;
  status: SettlementStatus;
  position: Vec2;
  realmId?: string | null;
  /** Display & label priority on a 1..5 scale (5 = highest, e.g., capital). */
  importance: number;
  population?: number;
  summary?: string;
  source: EntitySource;
  locked?: boolean;
  extensions?: ExtensionMap;
}

export interface RouteEntity {
  id: string;
  name: string;
  kind: RouteKind;
  status: RouteStatus;
  /** Optional construction completion fraction (`0..1`), used when `status === 'building'`. */
  progress?: number;
  fromId?: string | null;
  toId?: string | null;
  waypoints: Vec2[];
  summary?: string;
  source: EntitySource;
  locked?: boolean;
  extensions?: ExtensionMap;
}

export interface AnnotationTargetRef {
  layer: 'regions' | 'realms' | 'settlements' | 'routes';
  entityId: string;
}

export interface AnnotationStyle {
  color?: string;
  fontSize?: number;
  icon?: string;
  badge?: string;
}

export interface AnnotationEntity {
  id: string;
  kind: AnnotationKind;
  text: string;
  position: Vec2;
  /** Optional closed vertex list when kind === 'area'. */
  polygon?: Vec2[];
  targetRef?: AnnotationTargetRef | null;
  style?: AnnotationStyle;
  source?: EntitySource;
  extensions?: ExtensionMap;
}

export interface MapLayers {
  regions: RegionEntity[];
  realms: RealmEntity[];
  provinces?: ProvinceEntity[];
  settlements: SettlementEntity[];
  routes: RouteEntity[];
  annotations: AnnotationEntity[];
}

export interface ViewportState {
  center: Vec2;
  zoom: number;
}

export interface ViewState {
  themeId: ThemeId;
  cityProjection?: 'birdseye' | 'plan';
  layerVisibility: LayerVisibility;
  viewport: ViewportState;
  activeZLayerId?: string;
  onionSkin?: OnionSkinConfig;
  backdrop?: BackdropImageConfig | null;
  eraPreset?: EraPresetId;
}

export type AssetPurpose = 'icon' | 'overlay' | 'thumbnail' | 'backdrop' | 'tile';

export interface AssetRecord {
  id: string;
  mimeType: string;
  filename?: string;
  purpose: AssetPurpose;
  width?: number;
  height?: number;
  byteSize?: number;
  hash?: string;
  tilePyramid?: ImageTilePyramidMeta;
  /** Optional safe inline data URL (images only, never text/html or javascript:). */
  dataUrl?: string;
}

export const CUSTOM_GEOGRAPHY_EXTENSION_KEY = 'wms.geography' as const;

export interface CustomRiverEntity {
  id: string;
  name?: string;
  points: Vec2[];
  width?: number;
  source?: EntitySource;
}

export interface CustomLakeEntity {
  id: string;
  name?: string;
  polygon: Vec2[];
  source?: EntitySource;
}

export interface CustomGeographyExtension {
  rivers?: CustomRiverEntity[];
  lakes?: CustomLakeEntity[];
  hasSculptedTerrain?: boolean;
}

/* -------------------------------------------------------------------------- */
/* Living World: Unified WorldMutation Protocol                               */
/* -------------------------------------------------------------------------- */

export type TerrainModifyCoreMode = 'raise' | 'lower' | 'set_elevation' | 'set_biome';
export type TerrainSculptOp = TerrainModifyCoreMode | 'smooth';
export type TerrainModifyMode = TerrainSculptOp;

export interface TerrainModifyMutation {
  type: 'terrain:modify';
  /**
   * Terrain sculpting operation mode, including `'smooth'` Laplacian smoothing,
   * fully typed across schema, engine, and WorldLoom bridge contracts.
   */
  mode: TerrainSculptOp;
  /** Coordinate brush target (resolved against Voronoi mesh by engine). */
  center?: Vec2;
  radius?: number;
  /** Direct cell IDs target (takes precedence or unions with center/radius). */
  cellIds?: number[];
  /** Magnitude for 'raise' / 'lower' (default ~0.12) or smoothing strength for 'smooth' (0..1). */
  delta?: number;
  /** Target elevation in [0, 1] for 'set_elevation'. */
  elevation?: number;
  /** Target biome for 'set_biome'. */
  biome?: BiomeId;
  falloff?: 'smooth' | 'flat';
  /** Brush falloff sharpness in [0, 1]: 0 = soft Gaussian dome, 1 = crisp sharp plateau. */
  falloffSharpness?: number;
  /** Fractal natural coastline jaggedness in [0, 1]. */
  jagged?: number;
  /** Skip full hydrology/river recomputation during interactive drag preview. */
  skipHydrology?: boolean;
  reason?: string;
}

export type TerrainSmoothModifyMutation = Omit<TerrainModifyMutation, 'mode'> & {
  mode: 'smooth';
};

/** Constructs a typed `terrain:modify` smooth-brush mutation compatible with `WorldMutation`. */
export function createTerrainSmoothMutation(
  input: Omit<TerrainSmoothModifyMutation, 'type' | 'mode'>,
): TerrainModifyMutation {
  return {
    type: 'terrain:modify',
    mode: 'smooth',
    ...input,
  };
}

export interface TerrainRecomputeHydrologyMutation {
  type: 'terrain:recomputeHydrology';
  /** When true (default), recomputes natural biomes from sculpted elevations while preserving custom wms.geography & entities. */
  recomputeBiomes?: boolean;
  reason?: string;
}

export interface SettlementCreateInput {
  id?: string;
  name: string;
  kind: SettlementKind;
  status?: SettlementStatus;
  position: Vec2;
  realmId?: string | null;
  importance?: number;
  population?: number;
  summary?: string;
  source?: EntitySource;
  locked?: boolean;
  extensions?: ExtensionMap;
}

export interface SettlementCreateMutation {
  type: 'settlement:create';
  settlement: SettlementCreateInput;
}

export interface SettlementUpdateMutation {
  type: 'settlement:update';
  id: string;
  patch: Partial<Omit<SettlementEntity, 'id'>>;
}

export interface SettlementRemoveMutation {
  type: 'settlement:remove';
  id: string;
  removeConnectedRoutes?: boolean;
}

export interface RouteCreateInput {
  id?: string;
  name: string;
  kind: RouteKind;
  status?: RouteStatus;
  fromId?: string | null;
  toId?: string | null;
  waypoints?: Vec2[];
  /** When true and fromId/toId are provided, engine computes terrain-aware path automatically. */
  autoPath?: boolean;
  summary?: string;
  source?: EntitySource;
  locked?: boolean;
  extensions?: ExtensionMap;
}

export interface RouteCreateMutation {
  type: 'route:create';
  route: RouteCreateInput;
}

export interface RouteUpdateMutation {
  type: 'route:update';
  id: string;
  patch: Partial<Omit<RouteEntity, 'id'>>;
}

export interface RouteRemoveMutation {
  type: 'route:remove';
  id: string;
}

export interface RealmCreateInput {
  id?: string;
  name: string;
  type: RealmType;
  color: string;
  borderColor?: string;
  capitalId?: string | null;
  labelAnchor: Vec2;
  geometry?: RealmGeometry;
  summary?: string;
  source?: EntitySource;
  locked?: boolean;
  extensions?: ExtensionMap;
  /** Optional initial territory assignment when founding a new faction. */
  seedCellIds?: number[];
  seedPosition?: Vec2;
  initialRadius?: number;
  /** Allow painting initial territory cells across the full canvas regardless of land mask. */
  allowAnyCanvas?: boolean;
}

export interface RealmCreateMutation {
  type: 'realm:create';
  realm: RealmCreateInput;
}

export interface RealmUpdateMutation {
  type: 'realm:update';
  id: string;
  patch: Partial<Omit<RealmEntity, 'id'>>;
}

export interface RealmMergeMutation {
  type: 'realm:merge';
  sourceRealmId: string;
  targetRealmId: string;
  newName?: string;
  newColor?: string;
}

export interface RealmRemoveMutation {
  type: 'realm:remove';
  id: string;
  reassignToRealmId?: string | null;
}

export interface RealmAddPolygonMutation {
  type: 'realm:addPolygon';
  realmId: string;
  ring: Vec2[];
  holes?: Vec2[][];
  mode?: 'append' | 'replace';
  smoothPasses?: number;
  updateSettlements?: boolean;
  /** Subtract overlapping regions from other unlocked custom-polygon realms (default true). */
  subtractOthers?: boolean;
}

export interface RealmClearCustomGeometryMutation {
  type: 'realm:clearCustomGeometry';
  realmId: string;
  polygonIndex?: number;
}

export interface TerritoryTransferMutation {
  type: 'territory:transfer';
  /** Destination realm ID, or null to revert territory to unclaimed land. */
  targetRealmId: string | null;
  /** Optional filter: transfer only cells currently held by this realm. */
  fromRealmId?: string;
  center?: Vec2;
  radius?: number;
  cellIds?: number[];
  /** Optional polygon region in logical map coordinates. */
  polygon?: Vec2[];
  /** Update settlement.realmId for settlements inside transferred cells (default true). */
  updateSettlements?: boolean;
  /** Allow painting or erasing cells across the full canvas regardless of land mask. */
  allowAnyCanvas?: boolean;
}

export interface RegionUpsertMutation {
  type: 'region:upsert';
  region: Omit<RegionEntity, 'id' | 'source'> & {
    id?: string;
    source?: EntitySource;
  };
}

export interface RegionRemoveMutation {
  type: 'region:remove';
  id: string;
}

export interface AnnotationUpsertMutation {
  type: 'annotation:upsert';
  annotation: Omit<AnnotationEntity, 'id'> & { id?: string };
}

export interface AnnotationRemoveMutation {
  type: 'annotation:remove';
  id: string;
}

export interface ProvinceCreateInput {
  id?: string;
  name: string;
  realmId?: string | null;
  color?: string;
  polygons?: Vec2[][][];
  labelAnchor?: Vec2;
  capitalId?: string | null;
  notes?: string;
  source?: EntitySource;
  locked?: boolean;
  extensions?: ExtensionMap;
}

export interface ProvinceCreateMutation {
  type: 'province:create';
  province: ProvinceCreateInput;
}

export interface ProvinceUpdateMutation {
  type: 'province:update';
  id: string;
  patch: Partial<Omit<ProvinceEntity, 'id'>>;
}

export interface ProvinceRemoveMutation {
  type: 'province:remove';
  id: string;
}

export interface ProvinceAddPolygonMutation {
  type: 'province:addPolygon';
  provinceId: string;
  ring: Vec2[];
  holes?: Vec2[][];
  mode?: 'append' | 'replace';
  smoothPasses?: number;
  subtractOthers?: boolean;
}

export interface ProvinceTransferRealmMutation {
  type: 'province:transferRealm';
  id: string;
  targetRealmId: string | null;
  /** Sync source/target realm custom geometry when present (default true). */
  syncRealmGeometry?: boolean;
}

export interface ScaleTwoPointCalibration {
  pointA: Vec2;
  pointB: Vec2;
  realDistance: number;
  units?: MapScaleUnit;
}

export interface ScaleUpdateMutation {
  type: 'scale:update';
  units?: MapScaleUnit;
  unitsPerLogicalUnit?: number;
  totalWidth?: number;
  twoPointCalibration?: ScaleTwoPointCalibration;
}

export interface MetaUpdateMutation {
  type: 'meta:update';
  patch: Partial<Pick<MapMeta, 'title' | 'description' | 'author' | 'tags' | 'license'>>;
}

export interface GeographyAddRiverMutation {
  type: 'geography:add_river';
  river: Omit<CustomRiverEntity, 'id'> & { id?: string };
}

export interface GeographyAddLakeMutation {
  type: 'geography:add_lake';
  lake: Omit<CustomLakeEntity, 'id'> & { id?: string };
}

export interface GeographyRemoveMutation {
  type: 'geography:remove';
  kind: 'river' | 'lake';
  id: string;
}

export type SingleWorldMutation =
  | TerrainModifyMutation
  | TerrainRecomputeHydrologyMutation
  | SettlementCreateMutation
  | SettlementUpdateMutation
  | SettlementRemoveMutation
  | RouteCreateMutation
  | RouteUpdateMutation
  | RouteRemoveMutation
  | RealmCreateMutation
  | RealmUpdateMutation
  | RealmMergeMutation
  | RealmRemoveMutation
  | RealmAddPolygonMutation
  | RealmClearCustomGeometryMutation
  | ProvinceCreateMutation
  | ProvinceUpdateMutation
  | ProvinceRemoveMutation
  | ProvinceAddPolygonMutation
  | ProvinceTransferRealmMutation
  | TerritoryTransferMutation
  | RegionUpsertMutation
  | RegionRemoveMutation
  | AnnotationUpsertMutation
  | AnnotationRemoveMutation
  | ScaleUpdateMutation
  | MetaUpdateMutation
  | GeographyAddRiverMutation
  | GeographyAddLakeMutation
  | GeographyRemoveMutation;

export interface WorldBatchMutation {
  type: 'world:batch';
  mutations: SingleWorldMutation[];
  summary?: string;
  era?: string;
}

export type WorldMutation = SingleWorldMutation | WorldBatchMutation;

/* -------------------------------------------------------------------------- */
/* Living World: Timeline Snapshots & Event Log                               */
/* -------------------------------------------------------------------------- */

export interface WorldStateSnapshotData {
  overrides: MapOverrides;
  layers: MapLayers;
}

export interface TimelineSnapshot {
  id: string;
  label: string;
  era?: string;
  description?: string;
  createdAt: string;
  parentSnapshotId?: string | null;
  state: WorldStateSnapshotData;
  extensions?: ExtensionMap;
}

export interface WorldEventLogEntry {
  id: string;
  timestamp: string;
  era?: string;
  snapshotId?: string | null;
  actor?: string;
  summary: string;
  mutation: WorldMutation;
  extensions?: ExtensionMap;
}

export interface WorldTimeline {
  /** Base generated world state; enables one-click reset to chapter 0. */
  base: TimelineSnapshot;
  /** Ordered story/era snapshots built atop the base world. */
  snapshots: TimelineSnapshot[];
  /** Currently active snapshot ID ('base' or a snapshot ID in snapshots[]). */
  activeSnapshotId: string;
  /** Chronological audit trail of world evolution events. */
  eventLog: WorldEventLogEntry[];
}

/* -------------------------------------------------------------------------- */
/* Living World: Transient Dynamic Overlay Pins (Not Persisted in Document)   */
/* -------------------------------------------------------------------------- */

export interface TransientOverlayPin {
  id: string;
  namespace: string;
  kind: OverlayPinKind;
  label: string;
  position: Vec2;
  targetRef?: AnnotationTargetRef | null;
  color?: string;
  icon?: string;
  pulse?: boolean;
  /** Optional heading angle in degrees (0 = East, 90 = South) for armies/ships. */
  heading?: number;
  /** Optional projected trajectory polyline rendered beneath the pin. */
  path?: Vec2[];
  tooltip?: string;
  metadata?: Record<string, unknown>;
}

/* -------------------------------------------------------------------------- */
/* Root Map Document v1.0.0                                                   */
/* -------------------------------------------------------------------------- */

export interface MapDocumentV1 {
  $schema?: string;
  format: typeof DOCUMENT_FORMAT;
  schemaVersion: string;
  meta: MapMeta;
  coordinateSystem: CoordinateSystem;
  generator: GeneratorConfig;
  overrides: MapOverrides;
  view: ViewState;
  layers: MapLayers;
  timeline: WorldTimeline;
  assets: Record<string, AssetRecord>;
  zLayers?: ZLayer[];
  verticalPortals?: VerticalPortal[];
  scaleKind?: MapScaleKind;
  extensionsUsed: string[];
  extensions: ExtensionMap;
}

/* -------------------------------------------------------------------------- */
/* Canonical Default Factories                                                */
/* -------------------------------------------------------------------------- */

export function createDefaultLayerVisibility(): LayerVisibility {
  return {
    terrain: true,
    biomes: true,
    water: true,
    realms: true,
    provinces: true,
    routes: true,
    settlements: true,
    labels: true,
    annotations: true,
    grid: false,
    decorations: true,
  };
}

export function createDefaultCoordinateSystem(): CoordinateSystem {
  return {
    width: DEFAULT_COORDINATE_WIDTH,
    height: DEFAULT_COORDINATE_HEIGHT,
    origin: 'top-left',
    scale: {
      units: 'km',
      unitsPerLogicalUnit: 2.5,
    },
    geoProjection: {
      preset: 'mercator-friendly',
      bounds: [...GEO_PROJECTION_BOUNDS['mercator-friendly']],
    },
  };
}

export function createDefaultGeneratorParams(): GeneratorParams {
  return {
    template: 'single-continent',
    cellCount: 4500,
    seaLevel: 0.45,
    roughness: 0.55,
    moisture: 0.55,
    realmCount: 6,
    settlementDensity: 0.5,
    roadDensity: 'standard',
  };
}

export function createEmptyOverrides(): MapOverrides {
  return {
    format: 'engine-delta/v1',
    cells: {},
    realmCells: {},
  };
}

export function createEmptyLayers(): MapLayers {
  return {
    regions: [],
    realms: [],
    settlements: [],
    routes: [],
    annotations: [],
  };
}
