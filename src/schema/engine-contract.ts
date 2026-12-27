/**
 * World Map Studio — Cross-Layer Engine, Renderer, Adapter & Protocol Contracts
 *
 * Pure TypeScript, zero React / DOM dependencies.
 * Downstream workers (engine, renderer/themes, integration/adapters, state/ui)
 * MUST implement and consume these exact interfaces.
 */

import type { PlanCommand, PlanResponse, AviationCommand, AviationResponse } from './cityPlan';
import type { CoordinateGeography } from './geography';
import type { BoundaryAnchor, EraPresetId } from './atlas';
import type {
  AnnotationEntity,
  BBox,
  BiomeId,
  EntitySource,
  GeneratorParams,
  GeoProjectionPreset,
  LayerId,
  LayerVisibility,
  MapDocumentV1,
  RealmEntity,
  RealmType,
  RegionEntity,
  RouteEntity,
  SettlementEntity,
  SettlementKind,
  ThemeId,
  TimelineSnapshot,
  TransientOverlayPin,
  Vec2,
  ViewportState,
  WorldEventLogEntry,
  WorldMutation,
} from './types';

/* -------------------------------------------------------------------------- */
/* 1. Voronoi / Delaunay Mesh & Headless RenderScene                          */
/* -------------------------------------------------------------------------- */

export interface MeshData {
  readonly width: number;
  readonly height: number;
  readonly cellCount: number;
  readonly seed: string;
  /** Flat coordinate buffer [x0, y0, x1, y1, ...] with length === cellCount * 2. */
  readonly points: Float64Array;
  /** Convenience [x, y] centers indexed by cellId. */
  readonly cellCenters: readonly Vec2[];
  /** Clipped Voronoi polygon ring per cellId. */
  readonly cellPolygons: readonly Vec2[][];
  /** Adjacent Voronoi cell IDs per cellId. */
  readonly cellNeighbors: readonly number[][];
  /** 1 if cell touches the map bounding box, 0 otherwise. */
  readonly cellIsBoundary: Uint8Array;
  /** Fast spatial lookup returning nearest cellId (or -1 if outside map bounds). */
  findCell(x: number, y: number, hintCellId?: number): number;
}

export interface RenderedCoastline {
  id: string;
  /** Smoothed closed polygon ring (first and last vertex match or implicitly closed). */
  points: Vec2[];
  isLake: boolean;
  isIsland: boolean;
  area: number;
  bbox: BBox;
  /** Optional hydrological basin classification for inland lakes (`exorheic` with outlet river vs `endorheic_salt` terminal basin). */
  hydrologyType?: 'exorheic' | 'endorheic_salt';
  /** Optional ID of the outflow river draining this exorheic lake. */
  outletRiverId?: string;
}

export interface RenderedRiver {
  id: string;
  name?: string;
  /** Smoothed polyline from upstream source to sea/lake mouth. */
  points: Vec2[];
  /** Stroke width per point proportional to accumulated flow. */
  widths: number[];
  /** Peak discharge value at mouth. */
  flow: number;
}

export const ALL_BATHYMETRY_ZONES = [
  'shoal',
  'shelf',
  'slope',
  'basin',
  'trench',
] as const;
export type BathymetryZone = (typeof ALL_BATHYMETRY_ZONES)[number];

export interface BathymetryContourLevel {
  level: number;
  depthMeters: number;
  segments: Array<[Vec2, Vec2]>;
}

export interface RenderedBathymetry {
  maxDepthMeters: number;
  zoneThresholds: number[];
  contourSegments?: BathymetryContourLevel[];
}

export interface ElevationContourLevel {
  elevationMeters: number;
  normalizedElevation: number;
  isIndex: boolean;
  polylines: Vec2[][];
  labelAnchors: Array<{ position: Vec2; angle: number; text: string }>;
  downhillHachures?: Array<{ position: Vec2; downhillAngle: number }>;
}

export interface TerrainPointSample {
  isLand: boolean;
  isLake: boolean;
  elevationMeters: number;
  waterDepthMeters: number;
  biome: BiomeId;
  bathymetryZone?: BathymetryZone;
  biomeLabelZh: string;
  summaryZh: string;
}

export interface RenderedBiomeCell {
  cellId: number;
  polygon: Vec2[];
  center: Vec2;
  /** Normalized elevation in [0, 1]. */
  elevation: number;
  /** Normalized moisture in [0, 1]. */
  moisture: number;
  /** Normalized temperature in [0, 1]. */
  temperature: number;
  isLand: boolean;
  isLake: boolean;
  biome: BiomeId;
  realmId: string | null;
  /** Normalized ocean depth in [0, 1] for marine cells (undefined for land). */
  waterDepthNormalized?: number;
  /** Estimated ocean depth in meters for marine cells (undefined for land). */
  waterDepthMeters?: number;
  /** Classified bathymetric zone for marine cells (undefined for land). */
  bathymetryZone?: BathymetryZone;
}

export interface RenderedRealm {
  id: string;
  name: string;
  type: RealmType;
  color: string;
  borderColor: string;
  capitalId: string | null;
  labelAnchor: Vec2;
  /** MultiPolygon: [polygonIndex][ringIndex][vertexIndex] where ring 0 is outer ring. */
  polygons: Vec2[][][];
  /** Smoothed border segments for crisp stroke rendering. */
  borderSegments: Vec2[][];
  area: number;
  cellIds: number[];
  /** Origin of this realm ('generated' auto-maps to theme palette; 'edited'/'manual' keeps custom color). */
  source?: EntitySource;
}

export interface RenderedProvince {
  id: string;
  name: string;
  realmId: string | null;
  color: string;
  borderColor: string;
  polygons: Vec2[][][];
  labelAnchor: Vec2;
  area: number;
  capitalId: string | null;
  notes?: string;
  locked?: boolean;
}

export const ALL_CITY_MORPHOLOGIES = [
  'organic_medieval',
  'imperial_grid',
  'river_metropolis',
  'crescent_harbor',
  'canal_venice',
  'haussmann_baroque',
  'japanese_castletown',
  'soviet_mikrorayon',
  'modern_metropolis',
] as const;
export type CityMorphology = (typeof ALL_CITY_MORPHOLOGIES)[number];

export const ALL_BUILDING_ROOF_STYLES = [
  'gable',
  'hip',
  'mansard',
  'flat_stepped',
  'curved_slab',
  'courtyard_wing',
  'matouqiang',
  'pagoda_eave',
] as const;
export type BuildingRoofStyle = (typeof ALL_BUILDING_ROOF_STYLES)[number];

export const ALL_BLOCK_VOID_SEMANTICS = [
  'kitchen_garden',
  'binnentuinen',
  'lightwell',
  'bosquets',
  'pine_forest_core',
  'gravel_forecourt',
  'mikrorayon_park',
  'central_park',
  'cellular_square',
  'athletic_field',
] as const;
export type BlockVoidSemantic = (typeof ALL_BLOCK_VOID_SEMANTICS)[number];

export const ALL_CITY_MORPHOLOGY_SUBTYPES = [
  'default',
  'manhattan_cliff',
  'riverbend_cbd',
  'cellular_squares',
  'amsterdam_ring',
  'jiangnan_watertown',
  'edo_spiral',
  'kyoto_basin',
] as const;
export type CityMorphologySubtype = (typeof ALL_CITY_MORPHOLOGY_SUBTYPES)[number];

export const ALL_CITY_WALL_RING_COUNTS = [0, 1, 2, 3] as const;
export type CityWallRingCount = (typeof ALL_CITY_WALL_RING_COUNTS)[number];

export const ALL_CITY_WATER_FEATURE_MODES = [
  'auto',
  'none',
  'through_river',
  'river_island',
  'canal_network',
  'coastal_harbor',
  'moat_ring',
] as const;
export type CityWaterFeatureMode = (typeof ALL_CITY_WATER_FEATURE_MODES)[number];

export const ALL_CITY_SCALE_TIERS = ['town', 'grand_city', 'megacity'] as const;
export type CityScaleTier = (typeof ALL_CITY_SCALE_TIERS)[number];

export const ALL_CITY_PROSPERITY_TIERS = ['quiet', 'bustling', 'metropolis'] as const;
export type CityProsperityTier = (typeof ALL_CITY_PROSPERITY_TIERS)[number];

export const ALL_CITY_LANDMARK_RING_HINTS = ['outer', 'middle', 'inner', 'palace'] as const;
export type CityLandmarkRingHint = (typeof ALL_CITY_LANDMARK_RING_HINTS)[number];

export const ALL_CITY_URBAN_ZONE_ARCHETYPES = [
  'slum_tenement',
  'noble_wealthy',
  'commercial_bustling',
  'royal_civic',
  'workshop_harbor',
  'residential_middle',
] as const;
export type CityUrbanZoneArchetype = (typeof ALL_CITY_URBAN_ZONE_ARCHETYPES)[number];

export type StreetBlockKind =
  | 'core'
  | 'commercial'
  | 'residential'
  | 'workshop'
  | 'farm'
  | 'dock'
  | 'plaza'
  | 'park';

export interface StreetBuildingFootprint {
  roofStyle?: BuildingRoofStyle;
  heightFloors?: number;
  crownPoly?: Vec2[];
  toneShift?: number;
  manual?: boolean;
  locked?: boolean;
  /** Fraction of the original structure remaining. The surveyed footprint never shears. */
  integrity?: number;
  id: string;
  /** Measured geometry, shared across renderers and regenerated from the same plot. */
  plot?: {
    blockId: string;
    development: NonNullable<StreetBlockZone['development']>;
    use: 'dwelling' | 'shop_house' | 'warehouse' | 'workshop' | 'civic' | 'villa';
    entrance: Vec2;
    frontageMeters: number;
    floors: number;
    partyWallWith?: string;
  };
  polygon: Vec2[];
  kind: StreetBlockKind;
  roofColor?: string;
  /** Determined by the lot, building use and age of its street. */
  roofForm?: 'mansard' | 'gable' | 'hip' | 'shed' | 'pavilion' | 'terrace';
  heightTier?: 1 | 2 | 3;
  ringRole?: CityLandmarkRingHint;
  ridgeAngle?: number;
  zoneArchetype?: CityUrbanZoneArchetype;
}

export interface StreetBlockZone {
  voidSemantic?: BlockVoidSemantic;
  intentionalMacroVoid?: boolean;
  locked?: boolean;
  planId?: string;
  manual?: boolean;
  parkRole?:'central'|'district';
  riverFront?:string;
  /** Dry freight yard in polygon. The quay extends from it out over the water. */
  terminal?: { seaId:string; gateRoad:string; quay:Vec2[]; apron:Vec2[]; stacks:Vec2[][]; breakwater:Vec2[]; fairway?:Vec2[] };
  /** Deterministic, metre-scale residential infill, evaluated on demand. */
  fabric?: { angle:number; coverage:number; seed:number; /** Change in demand across the two parcel axes. */ gradient?:Vec2;
    /** Shared street and lot layout. Omitted for the original uninterrupted grid. */
    pattern?: 'lanes'|'gardens'|'avenues'|'courts'|'frontage' };
  partId?: string;
  id: string;
  name?: string;
  kind: StreetBlockKind;
  polygon: Vec2[];
  buildings: StreetBuildingFootprint[];
  /** Optional open interior courtyard / garden polygon carved out by perimeter-block layout. */
  courtyard?: Vec2[];
  /** True when the interior courtyard should render lush green lawn / garden shading. */
  hasCourtyardGarden?: boolean;
  zoneArchetype?: CityUrbanZoneArchetype;
  /** Optional local micro-elevation in meters sampled from the city's underlying terrain noise. */
  microElevationMeters?: number;
  development?: 'historic' | 'extension' | 'industrial' | 'garden';
}

export interface StreetWallGate {
  id: string;
  name: string;
  position: Vec2;
  angle: number;
  anchorId?: string;
  kind: 'gate' | 'rail_gate' | 'harbor_gate';
}

export interface StreetWallRing {
  gateLimit?: number;
  outerRing: Vec2[];
  gates: StreetWallGate[];
  thickness: number;
  ringRole?: CityLandmarkRingHint;
  label?: string;
  hasMoat?: boolean;
  moatOuterRing?: Vec2[];
  moatInnerRing?: Vec2[];
  bastions?: Vec2[];
  /** Optional riverbank-terminated wall polylines so walls never spike across rivers. */
  segments?: Vec2[][];
  /** Optional twin watergate towers rendered where wall segments meet a river/canal bank. */
  watergateTowers?: Vec2[];
}

export interface StreetDistrictLabel {
  planId?: string;
  partId?: string;
  name: string;
  position: Vec2;
  kind: StreetBlockKind;
  ringRole?: string;
  zoneArchetype?: CityUrbanZoneArchetype;
}

export interface StreetMarketStall {
  center: Vec2;
  angle: number;
  width: number;
  height: number;
  awningColor: string;
}

export interface StreetTreeDot {
  position: Vec2;
  radius: number;
  kind: 'park' | 'avenue' | 'grove';
  clusterId?: string;
}

export interface StreetBridgeSpec {
  railId?:string;
  position: Vec2;
  angle: number;
  width: number;
  length?: number;
}

export interface StreetMicroContourLevel {
  elevationMeters: number;
  isIndex: boolean;
  polylines: Vec2[][];
}

export interface StreetWaterFeature {
  /** Local drainage runs upstream to downstream. The last vertex lies in this receiving water. */
  drainsTo?: string;
  name?: string;
  id: string;
  kind: 'river' | 'harbor' | 'canal' | 'pond';
  polygon: Vec2[];
  centerline?: Vec2[];
  bridges?: StreetBridgeSpec[];
  piers?: Vec2[][];
  sandbars?: Vec2[][];
  /** Local intertidal detail. The surveyed water boundary remains unchanged. */
  tide?: { shelf:Vec2[][]; flats:{polygon:Vec2[]; reeds?:Vec2[]; creeks:Vec2[][]}[] };
  banks?:{kind:'quay'|'wetland'|'meadow';polygon:Vec2[];walk:Vec2[]}[];
  riverWidths?: number[];
}

export const ALL_CITY_STACK_MODES = [
  'single',
  'tiered_citadel',
  'stacked_decks',
] as const;
export type CityStackMode = (typeof ALL_CITY_STACK_MODES)[number];

export const ALL_CITY_LANDMARK_CATEGORIES = [
  'palace',
  'alchemy_guild',
  'adventurer_guild',
  'inn',
  'tavern',
  'cathedral',
  'academy',
  'market',
  'smith',
  'library',
  'harbor',
  'black_market',
  'guardhouse',
  'hospital',
  'station',
  'custom',
] as const;
export type CityLandmarkCategory = (typeof ALL_CITY_LANDMARK_CATEGORIES)[number];

export type CityLandmarkSize = 'monumental' | 'large' | 'medium' | 'small';

export type CityLandmarkDistrictHint =
  | 'core'
  | 'commercial'
  | 'residential'
  | 'workshop'
  | 'waterfront'
  | 'gate'
  | 'underworld';

export type StreetVerticalLinkKind = 'stairway' | 'elevator' | 'ramp' | 'portal';

export interface CityTierSpec {
  id: string;
  zIndex: number;
  label: string;
  shortCode: string;
  role?: 'outer' | 'commercial' | 'citadel' | 'underworld' | 'deck';
  radiusRatio?: number;
  description?: string;
}

export type CityCompassHint =
  | 'north'
  | 'south'
  | 'east'
  | 'west'
  | 'northeast'
  | 'northwest'
  | 'southeast'
  | 'southwest'
  | 'center';

export interface CityLandmarkSpec {
  id: string;
  name: string;
  category: CityLandmarkCategory;
  tierId: string;
  size?: CityLandmarkSize;
  /** Authored width and depth in metres. A strict request, independent of display zoom. */
  dimensionsMeters?: Vec2;
  districtHint?: CityLandmarkDistrictHint;
  ringHint?: CityLandmarkRingHint;
  compassHint?: CityCompassHint;
  summary?: string;
}

export type MonumentalStreetStyle =
  | 'normal'
  | 'monumental_bridge'
  | 'viaduct'
  | 'grand_avenue';

export interface CityNamedStreetSpec {
  id: string;
  name: string;
  tierId: string;
  kind?: 'arterial' | 'street' | 'alley' | 'passage' | 'rail' | 'dirt_path';
  style?: MonumentalStreetStyle;
  connectsFrom?: string;
  connectsTo?: string;
  widthMeters?: number;
  summary?: string;
}

/** Spatial facts, kept separate from inferred drawing styles and from source prose. */
export interface CityWard {
  name: string;
  ring?: CityLandmarkRingHint;
  direction?: CityCompassHint;
  zone?: CityUrbanZoneArchetype;
  street?: boolean;
}

export interface CitySpatialPlan {
  /** A self-contained site owns its rooms, never its surrounding town's services. */
  premises?: { name: string; source: string; category: CityLandmarkCategory; capacity?: number;
    floors: { level: number; rooms: string[] }[]; garden?: string };
  railAccess?: 'outer' | 'urban' | 'none';
  railTerminus?: string;
  riverBend?: 'ne'|'nw'|'se'|'sw';
  transit?: boolean;
  publicGates?: number;
  extramural: boolean;
  walls: string[];
  wards: CityWard[];
  below?: string;
  river?: string;
}

export interface SkySite {
  /** Outlying bodies in addition to the primary island. The source may describe a group. */
  satellites?: number;
  groupSource?: string;
  disaster?: 'rupture' | 'decay';
  seal?: boolean;
  storm?: boolean;
  /** Overrides for a reconstructed mobile site, in km relative to the reference anchor. */
  flight?: { periodSeconds:number; offsetsKm: Vec2[] };
  shapeSeed?:string;
  alias?:string;
  areaKm2?:number;
  altitudeM?:number;
  drifting?:boolean;
  ruined?:boolean;
  source?:string;
  features?:string[];
}

export type MetroForm = 'corridor' | 'orbital' | 'avenues' | 'linear';
export interface MetroPlan {
  form: MetroForm;
  angle: number;
  hubs: Vec2[];
  /** Joined station-to-station axes, in local chart coordinates. */
  axes: Vec2[][];
}

export interface CityBlueprintSpec {
  /** Explicitly compose a city with the morphology registry. Omitted on existing blueprints. */
  urbanPattern?: boolean;
  morphologySubtype?: CityMorphologySubtype;
  metroForm?: MetroForm;
  cityModel?: 'historic'|'modern'|'floating';
  sky?: SkySite;
  spatialPlan?: CitySpatialPlan;
  title?: string;
  settlementKind?: SettlementKind;
  stackMode: CityStackMode;
  tiers: CityTierSpec[];
  landmarks: CityLandmarkSpec[];
  namedStreets: CityNamedStreetSpec[];
  rawPrompt?: string;
  presetId?: string;
  morphology?: CityMorphology;
  wallRings?: CityWallRingCount;
  waterFeatureMode?: CityWaterFeatureMode;
  cityScale?: CityScaleTier;
  prosperity?: CityProsperityTier;
  districts?: string[];
  districtZones?: Record<string, CityUrbanZoneArchetype>;
}

export interface CityBlueprintPreset {
  id: string;
  name: string;
  subtitle: string;
  description: string;
  samplePrompt: string;
  blueprint: CityBlueprintSpec;
}

export interface StreetTierMeta {
  layerId: string;
  zIndex: number;
  label: string;
  shortCode: string;
  stackMode: CityStackMode;
  radiusRatio: number;
  terraceOuterRing?: Vec2[];
  lowerTierShadowRing?: Vec2[];
  role?: string;
}

export interface RenderedCityLandmark {
  partId?: string;
  form?: 'tower'|'sanctuary'|'seal'|'hall'|'citadel';
  integrity?: number;
  heightM?: number;
  id: string;
  entityId: string;
  name: string;
  category: CityLandmarkCategory;
  size: CityLandmarkSize;
  position: Vec2;
  footprint: Vec2[];
  courtyard?: Vec2[];
  wings?: Vec2[][];
  accentColor: string;
  roofColor: string;
  summary?: string;
}

export interface StreetVerticalLink {
  id: string;
  kind: StreetVerticalLinkKind;
  label: string;
  position: Vec2;
  fromLayerId: string;
  toLayerId: string;
  direction: 'up' | 'down' | 'both';
}

export interface StreetSegment {
  treeAllee?: boolean;
  locked?: boolean;
  planId?: string;
  manual?: boolean;
  parentStreetId?: string;
  /** Corridor on the immediately enclosing map. Through services have no local terminus. */
  sourceRouteId?: string;
  through?: boolean;
  /** Original primary route, retained on fragments after a collapse. */
  corridor?: 'belt' | 'avenue' | 'landing' | 'quay';
  partId?: string;
  id: string;
  kind: 'arterial' | 'street' | 'alley' | 'passage' | 'rail' | 'dirt_path';
  points: Vec2[];
  width: number;
  name?: string;
  isLandmarkStreet?: boolean;
  style?: MonumentalStreetStyle;
  connectsFrom?: string;
  connectsTo?: string;
  elevated?: boolean;
  railService?: 'intercity' | 'commuter' | 'tram' | 'metro';
  serviceCode?:string;
  /** Initial auto-name; a later change is a local edit even without a separate flag. */
  generatedName?:string;
  transfers?:Vec2[];
  hostStreetId?: string;
  stops?: Vec2[];
  summary?: string;
}

export const STREET_LAYOUT_STYLES = ['walled_city','port_city','rural_village','modern_city','sky_island'] as const;

export interface IslandBody {
  /** Land use of the original precinct before detachment. */
  precinct?: 'exchange' | 'dock' | 'garden' | 'foundry' | 'citadel' | 'quarter';
  id: string;
  rim: Vec2[];
  /** Horizontal displacement from the undamaged survey, in local units. */
  shift: Vec2;
  elevationM: number;
  thicknessM: number;
}

export interface CityStructure {
  /** Matched abutments in the survey frame. Neither end is a live crossing. */
  abutments?: {partId:string; inner:Vec2; outer:Vec2}[];
  epicentre?: Vec2;
  bodies: IslandBody[];
  heightM: number;
  supports: Vec2[];
  breaches: Vec2[][];
  /** Removed links and spans, stored in original local coordinates. */
  lost: StreetSegment[];
  /** Non-reversible count retained when a share copy omits lost geometry. */
  lostSpanCount?: number;
  initialBuildings: number;
  destroyed: number;
  phase: 'whole'|'broken'|'aloft';
}

/** Old sheets store only the primary strip. New layouts also carry all strips in order. */
export interface CityAirport {
  name: string;
  planId: string;
  position: Vec2;
  accessId?: string;
  site: Vec2[];
  runway: Vec2[];
  runways?: Vec2[][];
  accessTunnel?: Vec2[];
  taxiways: Vec2[][];
  apron: Vec2[];
  terminal: Vec2[];
  stands: Vec2[];
  hangars: Vec2[][];
  loop: Vec2[];
}

export interface StreetJunctionHint {
  id: string;
  position: Vec2;
  degree: number;
  kind: 'turn' | 'tee' | 'cross' | 'multi' | 'cul_de_sac';
  /** Recommended curb fillet radius in logical scene units. */
  filletRadius: number;
  /** Half-width of the widest incident road at this junction. */
  maxHalfWidth: number;
  /** Outgoing unit tangent angles (radians) sorted ascending. */
  branchAngles: number[];
  /** Optional radius for a cul-de-sac turnaround head when `kind === 'cul_de_sac'`. */
  turnaroundRadius?: number;
}

export interface StreetCulDeSacHint {
  id: string;
  position: Vec2;
  radius: number;
  /** Approach angle (radians) pointing from the dead-end head back along the street. */
  approachAngle: number;
}

export type InteriorRoomKind =
  | 'main_hall'
  | 'corridor'
  | 'nave'
  | 'transept'
  | 'sanctuary'
  | 'cloister'
  | 'throne_room'
  | 'council'
  | 'courtyard'
  | 'garden'
  | 'dining'
  | 'bar'
  | 'kitchen'
  | 'guest_room'
  | 'cellar'
  | 'reading_rotunda'
  | 'archive'
  | 'lecture'
  | 'gatehouse'
  | 'armory'
  | 'barracks'
  | 'training_yard'
  | 'market_hall'
  | 'office'
  | 'storage'
  | 'shop_front'
  | 'workshop'
  | 'chamber'
  | 'stairwell'
  | 'restroom';

export type InteriorFloorMaterial =
  | 'stone'
  | 'marble'
  | 'wood'
  | 'carpet'
  | 'tile'
  | 'garden'
  | 'dirt'
  | 'slate';

export type InteriorFurnitureKind =
  | 'throne'
  | 'altar'
  | 'long_table'
  | 'round_table'
  | 'bar_counter'
  | 'fireplace'
  | 'bed'
  | 'bookshelf'
  | 'desk'
  | 'weapon_rack'
  | 'crate'
  | 'barrel'
  | 'anvil'
  | 'cauldron'
  | 'fountain'
  | 'pillar'
  | 'pew_row'
  | 'statue'
  | 'carpet_runner'
  | 'bed_infirmary';

export interface InteriorRoomSpec {
  id: string;
  name: string;
  kind: InteriorRoomKind;
  polygon: Vec2[];
  floorMaterial: InteriorFloorMaterial;
  labelPosition?: Vec2;
  areaSqm?: number;
  elevationLevel?: number;
  summary?: string;
}

export interface InteriorWallSpec {
  id: string;
  from: Vec2;
  to: Vec2;
  thickness: number;
  isExterior: boolean;
}

export interface InteriorOpeningSpec {
  id: string;
  kind: 'door' | 'double_door' | 'arch' | 'window';
  position: Vec2;
  angle: number;
  width: number;
  wallThickness?: number;
  swingSign?: 1 | -1;
  fromRoomId?: string;
  toRoomId?: string;
}

export interface InteriorStairSpec {
  id: string;
  polygon: Vec2[];
  directionAngle: number;
  steps: number;
  label?: string;
  leadsTo?: 'up' | 'down';
}

export interface InteriorFurnitureSpec {
  id: string;
  kind: InteriorFurnitureKind;
  position: Vec2;
  width: number;
  height: number;
  angle: number;
  label?: string;
  roomId?: string;
}

export interface InteriorFloorplanSpec {
  buildingName: string;
  category: string;
  floorLabel?: string;
  envelope: Vec2[];
  widthMeters: number;
  heightMeters: number;
  wallThickness: number;
  rooms: InteriorRoomSpec[];
  walls: InteriorWallSpec[];
  openings: InteriorOpeningSpec[];
  stairs: InteriorStairSpec[];
  pillars: Array<{ position: Vec2; radius: number }>;
  furniture: InteriorFurnitureSpec[];
}

export interface StreetLayoutScene {
  urbanPattern?: boolean;
  morphologySubtype?: CityMorphologySubtype;
  junctions?: StreetJunctionHint[];
  culDeSacs?: StreetCulDeSacHint[];
  interiorPlan?: InteriorFloorplanSpec;
  airports?: CityAirport[];
  districtFrame?: {origin:Vec2;zoom:number};
  /** Render-only land samples from the live atlas scene. */
  surveyedTerrain?: RenderedBiomeCell[];
  surveyedRelief?: ReliefGrid;
  metropolis?: MetroPlan;
  structure?: CityStructure;
  cityModel?: CityBlueprintSpec['cityModel'];
  island?: SkySite & {rim:Vec2[]};
  eraPreset?: EraPresetId;
  /** Ground areas reserved before subdividing wards. */
  precincts?: { id: string; polygon: Vec2[]; entrance: Vec2; purpose: CityLandmarkCategory; frontageLot?: boolean }[];
  planningWarnings?: string[];
  urbanBoundary?: Vec2[];
  stationYards?: { partId?:string; planId?: string; name?:string; approachIds?:string[]; junction?:Vec2; railId?: string; accessId?: string; location?: 'urban' | 'outer'; site: Vec2[]; tracks: Vec2[][]; platforms: Vec2[][]; hall: Vec2[]; forecourt: Vec2[] }[];
  projection?: 'plan' | 'birdseye';
  settlementKind: SettlementKind;
  style: (typeof STREET_LAYOUT_STYLES)[number];
  groundTint?: string;
  morphology?: CityMorphology;
  metersPerUnit?: number;
  fineBuildingSeed?: string;
  cityScale?: CityScaleTier;
  prosperity?: CityProsperityTier;
  wall?: StreetWallRing;
  walls?: StreetWallRing[];
  waterFeatures: StreetWaterFeature[];
  streets: StreetSegment[];
  blocks: StreetBlockZone[];
  suburbZones?: StreetBlockZone[];
  districtLabels?: StreetDistrictLabel[];
  marketStalls?: StreetMarketStall[];
  trees?: StreetTreeDot[];
  tierMeta?: StreetTierMeta;
  landmarks?: RenderedCityLandmark[];
  verticalLinks?: StreetVerticalLink[];
  microContours?: StreetMicroContourLevel[];
  coreCenter?: Vec2;
}

export interface FineUrbanBuildingSynthesisResult {
  buildings: StreetBuildingFootprint[];
  urbanCount: number;
  suburbCount: number;
  synthesisMs: number;
}

export type FeatureSymbolKind =
  | 'mountain'
  | 'hill'
  | 'pine_tree'
  | 'deciduous_tree'
  | 'palm_tree'
  | 'dune'
  | 'marsh'
  | 'volcano';

export interface RenderedFeatureSymbol {
  id: string;
  kind: FeatureSymbolKind;
  position: Vec2;
  scale: number;
  cellId: number;
  /** Deterministic visual variant index (0..3). */
  variant: number;
}

export type LabelStyleKind =
  | 'realm'
  | 'province'
  | 'region'
  | 'capital'
  | 'city'
  | 'town'
  | 'water'
  | 'annotation';

export interface RenderedLabel {
  /** Keep a station and the enclosing city eligible for opposite label positions. */
  stationLabel?:boolean;
  id: string;
  entityId: string;
  layer: 'realms' | 'provinces' | 'regions' | 'settlements' | 'annotations';
  text: string;
  position: Vec2;
  /** Higher priority labels win collision avoidance. */
  priority: number;
  fontSize: number;
  style: LabelStyleKind;
  color?: string;
  italic?: boolean;
  uppercase?: boolean;
}

/** Regular height samples in metres. Coarse cells remain addressable by their original IDs. */
export interface ReliefGrid {
  nx:number;
  ny:number;
  width:number;
  height:number;
  heights:number[];
}
export interface RenderScene {
  relief?: ReliefGrid;
  /** Local urban extent in the same projection as street submaps. */
  urbanAreas?: {id:string; bands:Vec2[][][]; axes:Vec2[][]; hubs:Vec2[]; streets:Vec2[]}[];
  /** A source-driven world, with inferred geography and only supplied place names. */
  reconstructed?: boolean;
  width: number;
  height: number;
  seed: string;
  seaLevel: number;
  /** Monotonically increasing revision counter for renderer cache invalidation. */
  revision: number;
  /** Layered revision incremented only when mesh, elevation, coastlines, lakes, biomes, rivers, or feature symbols change. */
  geographyRevision?: number;
  /** Layered revision incremented only when political territories, realm borders, colors, or realm ownership change. */
  politicalRevision?: number;
  /** Layered revision incremented when settlements, routes, annotations, regions, or labels change. */
  entityRevision?: number;
  mesh: MeshData;
  cells: RenderedBiomeCell[];
  landmasses: RenderedCoastline[];
  lakes: RenderedCoastline[];
  /** Coastal shelf polygons used for ocean contour / ripple shading. */
  shallowWaterPolygons: Vec2[][];
  rivers: RenderedRiver[];
  featureSymbols: RenderedFeatureSymbol[];
  realms: RenderedRealm[];
  provinces?: RenderedProvince[];
  regions: RegionEntity[];
  settlements: SettlementEntity[];
  routes: RouteEntity[];
  annotations: AnnotationEntity[];
  labels: RenderedLabel[];
  bathymetry?: RenderedBathymetry;
  elevationContours?: ElevationContourLevel[];
  hasSculptedTerrain?: boolean;
  surveyedWindow?: boolean;
  boundaryAnchors?: BoundaryAnchor[];
  activeZLayerId?: string;
  streetLayout?: StreetLayoutScene;
  streetLayoutsByLayer?: Record<string, StreetLayoutScene>;
}

/* -------------------------------------------------------------------------- */
/* 2. Engine Service Contract                                                 */
/* -------------------------------------------------------------------------- */

export interface ApplyMutationOptions {
  actor?: string;
  summary?: string;
  era?: string;
  recordLog?: boolean;
}

export interface MutationResult {
  document: MapDocumentV1;
  scene: RenderScene;
  changedLayers: LayerId[];
  affectedEntityIds: string[];
  logEntry: WorldEventLogEntry;
}

export interface CreateSnapshotInput {
  id?: string;
  label: string;
  era?: string;
  description?: string;
}

export interface WorldEngineAPI {
  generateDocument(
    seed: string,
    params?: Partial<GeneratorParams>,
    options?: { title?: string; themeId?: ThemeId },
  ): MapDocumentV1;
  buildRenderScene(doc: MapDocumentV1): RenderScene;
  applyMutation(
    doc: MapDocumentV1,
    mutation: WorldMutation,
    options?: ApplyMutationOptions,
  ): MutationResult;
  createSnapshot(doc: MapDocumentV1, input: CreateSnapshotInput): MapDocumentV1;
  switchSnapshot(
    doc: MapDocumentV1,
    snapshotId: string,
  ): { document: MapDocumentV1; scene: RenderScene };
  hitTest(
    scene: RenderScene,
    worldPoint: Vec2,
    tolerance?: number,
    overlays?: readonly TransientOverlayPin[],
    options?: HitTestOptions,
  ): HitTestResult;
}

/* -------------------------------------------------------------------------- */
/* 3. Theme Tokens Contract                                                   */
/* -------------------------------------------------------------------------- */

export interface ThemeTokens {
  id: ThemeId;
  name: string;
  description: string;
  isDark: boolean;
  ocean: {
    deep: string;
    mid: string;
    shallow: string;
    coastRipple: string;
    coastRippleCount: number;
    gridLine: string;
  };
  land: {
    base: string;
    paperTextureOpacity: number;
    coastlineStroke: string;
    coastlineWidth: number;
    /** Optional subtle shoreline glow aura color (e.g. dark tactical coastal glow). */
    coastGlow?: string;
    contourLine: string;
    hillshadeOpacity: number;
  };
  biomes: Record<BiomeId, string>;
  water: {
    riverStroke: string;
    lakeFill: string;
    lakeStroke: string;
  };
  realms: {
    fillOpacity: number;
    borderWidth: number;
    /** Optional thick inner-edge border width for grand-strategy / watercolor realms. */
    innerBorderWidth?: number;
    /** Optional inner-edge border glow/wash opacity in [0, 1]. */
    innerGlowOpacity?: number;
    borderDash: number[];
    palette: string[];
  };
  routes: {
    roadColor: string;
    roadWidth: number;
    railwayColor: string;
    railwayTieColor: string;
    railwayWidth: number;
    seaLaneColor: string;
    seaLaneWidth: number;
    buildingColor: string;
    disruptedColor: string;
  };
  settlements: {
    capitalFill: string;
    capitalStroke: string;
    cityFill: string;
    cityStroke: string;
    townFill: string;
    townStroke: string;
    damagedColor: string;
    ruinedColor: string;
    buildingColor: string;
  };
  features: {
    mountainStroke: string;
    mountainFill: string;
    mountainSnow: string;
    treeStroke: string;
    treeFill: string;
    duneStroke: string;
  };
  typography: {
    serifFamily: string;
    sansFamily: string;
    monoFamily: string;
    realmColor: string;
    regionColor: string;
    settlementColor: string;
    waterColor: string;
    haloColor: string;
    haloWidth: number;
  };
  decorations: {
    frameStroke: string;
    compassPrimary: string;
    compassSecondary: string;
    scaleBarFill: string;
    scaleBarStroke: string;
    vignetteColor: string;
    vignetteOpacity: number;
  };
  overlays: {
    selectionRing: string;
    hoverRing: string;
    partyColor: string;
    armyColor: string;
    questColor: string;
    alertColor: string;
  };
  ui: {
    surface: string;
    surfaceElevated: string;
    border: string;
    textPrimary: string;
    textSecondary: string;
    accent: string;
    accentText: string;
    danger: string;
  };
}

/* -------------------------------------------------------------------------- */
/* 4. Viewport & Hit-Test Contracts                                           */
/* -------------------------------------------------------------------------- */

export interface ViewportTransform {
  /** Translation X in CSS pixels. */
  tx: number;
  /** Translation Y in CSS pixels. */
  ty: number;
  /** Scale factor converting logical map units -> CSS pixels. */
  scale: number;
  viewportWidth: number;
  viewportHeight: number;
}

export interface TerrainPointInfo {
  isLand: boolean;
  isLake: boolean;
  elevation: number;
  biome: BiomeId;
  realmId: string | null;
  waterDepthMeters?: number;
  bathymetryZone?: BathymetryZone;
}

export interface HitTestOptions {
  layerVisibility?: Partial<LayerVisibility>;
  includeRegions?: boolean;
}

export interface HitTestResult {
  kind:
    | 'overlay'
    | 'settlement'
    | 'annotation'
    | 'route'
    | 'province'
    | 'realm'
    | 'region'
    | 'cell'
    | 'none';
  entityId?: string;
  layer?: LayerId | 'regions' | 'overlays';
  cellId?: number;
  worldPoint: Vec2;
  distance?: number;
  terrainInfo?: TerrainPointInfo;
}

export type HitTarget =
  | { kind: 'overlay'; id: string; distance: number; worldPoint: Vec2 }
  | { kind: 'settlement'; id: string; distance: number; worldPoint: Vec2 }
  | { kind: 'annotation'; id: string; distance: number; worldPoint: Vec2 }
  | { kind: 'route'; id: string; distance: number; worldPoint: Vec2 }
  | { kind: 'province'; id: string; distance: number; worldPoint: Vec2 }
  | { kind: 'realm'; id: string; distance: number; worldPoint: Vec2 }
  | { kind: 'region'; id: string; distance: number; worldPoint: Vec2 }
  | { kind: 'cell'; cellId: number; distance: number; worldPoint: Vec2 }
  | { kind: 'none'; distance: number; worldPoint: Vec2 };

/* -------------------------------------------------------------------------- */
/* 5. Multi-Format Export Options                                             */
/* -------------------------------------------------------------------------- */

export interface ExportDecorationsOptions {
  title?: boolean;
  legend?: boolean;
  scaleBar?: boolean;
  compass?: boolean;
  frame?: boolean;
}

export interface ExportPngOptions {
  scale?: 1 | 2 | 3 | 4;
  area?: 'full' | 'viewport';
  viewport?: ViewportTransform;
  layers?: Partial<LayerVisibility>;
  decorations?: ExportDecorationsOptions;
  background?: 'theme' | 'transparent' | string;
  themeId?: ThemeId;
  includeOverlays?: boolean;
  /** Optional explicit city LOD zoom override (defaults to viewport.scale * effectiveExportScale). */
  lodZoom?: number;
}

export interface ExportSvgOptions {
  layers?: Partial<LayerVisibility>;
  decorations?: ExportDecorationsOptions;
  background?: 'theme' | 'transparent' | string;
  themeId?: ThemeId;
  /** Coordinate decimal precision (default 2). */
  precision?: number;
  includeOverlays?: boolean;
  /** Optional explicit city street-layout LOD zoom (defaults to LOD 3 fine detail for city exports). */
  lodZoom?: number;
}

export interface ExportGeoJsonOptions {
  preset?: GeoProjectionPreset;
  /** Explicit [west, south, east, north] bounds overriding document defaults. */
  bounds?: BBox;
  layers?: Array<
    'realms' | 'provinces' | 'regions' | 'routes' | 'settlements' | 'annotations' | 'terrain'
  >;
  /** Optional landmass MultiPolygon rings from RenderScene when 'terrain' is included. */
  landmassPolygons?: Vec2[][][];
  includeExtensions?: boolean;
  /** Optional geographic anchor [lon, lat] for metric local/city submap projection (defaults to [0, 0]). */
  localAnchorLonLat?: [number, number];
}

/* -------------------------------------------------------------------------- */
/* 6. Pluggable Storage & Asset Adapters                                      */
/* -------------------------------------------------------------------------- */

export interface MapSummary {
  id: string;
  title: string;
  updatedAt: string;
  createdAt?: string;
  seed?: string;
  themeId?: ThemeId;
  thumbnailUrl?: string;
  tags?: string[];
  revision?: string;
}

export interface AssetRef {
  id: string;
  mimeType: string;
  filename?: string;
  purpose: 'icon' | 'overlay' | 'thumbnail';
  size: number;
  width?: number;
  height?: number;
  hash?: string;
}

export interface StorageCapabilities {
  list: boolean;
  delete: boolean;
  revisions: boolean;
  offline: boolean;
}

export interface StorageAdapter {
  readonly name: string;
  readonly capabilities: StorageCapabilities;
  list(query?: {
    search?: string;
    limit?: number;
    cursor?: string;
  }): Promise<{ items: MapSummary[]; nextCursor?: string }>;
  load(id: string): Promise<{ document: MapDocumentV1; revision: string }>;
  save(
    document: MapDocumentV1,
    options?: { expectedRevision?: string },
  ): Promise<{ id: string; revision: string; updatedAt: string }>;
  delete?(id: string): Promise<void>;
}

export interface AssetAdapter {
  readonly name: string;
  put(
    file: Blob,
    meta?: { filename?: string; purpose?: 'icon' | 'overlay' | 'thumbnail' },
  ): Promise<AssetRef>;
  resolveUrl(assetId: string): Promise<string>;
  delete?(assetId: string): Promise<void>;
}

/* -------------------------------------------------------------------------- */
/* 7. URL Launch Mode & iframe postMessage Protocol (world-map-studio/v1)     */
/* -------------------------------------------------------------------------- */

export const WMS_PROTOCOL_VERSION = 'world-map-studio/v1' as const;

export type AppMode = 'editor' | 'viewer' | 'embed';
export type EmbedControlsMode = 'minimal' | 'none';

export interface UrlLaunchOptions {
  mode: AppMode;
  seed?: string;
  theme?: ThemeId;
  layers?: LayerId[];
  hideLayers?: LayerId[];
  focus?: string;
  snapshot?: string;
  controls: EmbedControlsMode;
  parentOrigin?: string;
  locale: 'zh-CN' | 'en-US';
}

export interface EntityCounts {
  regions: number;
  realms: number;
  provinces?: number;
  settlements: number;
  routes: number;
  annotations: number;
}

export interface WmsCommandMap {
  'atlas:load': {archive:Blob;nodeId?:string};
  'atlas:export': {mode?:'personal'|'share'};
  'atlas:navigate': {nodeId:string};
  'atlas:history': {planId:string;direction:'undo'|'redo';expectedRevision?:number};
  'city:plan': PlanCommand;
  'aviation:plan': AviationCommand;
  'host:init': {
    locale?: 'zh-CN' | 'en-US';
    theme?: ThemeId;
    interactive?: boolean;
    emitHover?: boolean;
  };
  'map:load': {
    document: MapDocumentV1;
  };
  'map:generate': {
    seed: string;
    geography?: CoordinateGeography;
    params?: Partial<GeneratorParams>;
  };
  'map:getDocument': {
    format?: 'object' | 'json';
  };
  'view:focusEntity': {
    layer: 'regions' | 'realms' | 'settlements' | 'routes' | 'annotations';
    entityId: string;
    zoom?: number;
    highlight?: boolean;
    animate?: boolean;
  };
  'view:highlightEntities': {
    items: Array<{
      layer: 'regions' | 'realms' | 'settlements' | 'routes' | 'annotations';
      entityId: string;
      style?: { color?: string };
    }>;
    clearOthers?: boolean;
  };
  'view:setViewport': {
    center?: Vec2;
    zoom?: number;
    fitAll?: boolean;
    animate?: boolean;
  };
  'view:setLayers': {
    visibility: Partial<LayerVisibility>;
  };
  'view:setTheme': {
    themeId: ThemeId;
  };
  'export:snapshot': {
    format: 'png' | 'svg' | 'geojson';
    options?: ExportPngOptions | ExportSvgOptions | ExportGeoJsonOptions;
  };
  'world:mutate': {
    mutation: WorldMutation;
    summary?: string;
    era?: string;
    actor?: string;
    recordLog?: boolean;
  };
  'timeline:snapshot': CreateSnapshotInput;
  'timeline:switch': {
    snapshotId: string;
  };
  'timeline:list': Record<string, never>;
  'overlay:setPins': {
    namespace: string;
    pins: TransientOverlayPin[];
    replace?: boolean;
  };
  'overlay:clear': {
    namespace?: string;
  };
}

export interface WmsResponseDataMap {
  'atlas:load': {nodeId:string;mapId:string;revision:number;nodes:string[];history?:'restored'|'empty'|'skipped'};
  'atlas:export': {archive:Blob;nodeId:string;revision:number;mode?:'personal'|'share'};
  'atlas:navigate': {nodeId:string;mapId:string;revision:number};
  'atlas:history': {applied:boolean;revision:number};
  'city:plan': PlanResponse;
  'aviation:plan': AviationResponse;
  'host:init': {
    protocolVersion: typeof WMS_PROTOCOL_VERSION;
    schemaVersion: string;
    capabilities: string[];
  };
  'map:load': {
    mapId: string;
    entityCounts: EntityCounts;
    warnings: string[];
  };
  'map:generate': {
    mapId: string;
    seed: string;
    entityCounts: EntityCounts;
  };
  'map:getDocument': {
    document: MapDocumentV1 | string;
  };
  'view:focusEntity': {
    focused: boolean;
    bounds?: BBox;
  };
  'view:highlightEntities': {
    count: number;
  };
  'view:setViewport': {
    viewport: ViewportState;
  };
  'view:setLayers': {
    visibility: LayerVisibility;
  };
  'view:setTheme': {
    themeId: ThemeId;
  };
  'export:snapshot': {
    mimeType: string;
    data: ArrayBuffer | string;
    width?: number;
    height?: number;
  };
  'world:mutate': {
    mapId: string;
    revision: number;
    changedLayers: LayerId[];
    affectedEntityIds: string[];
    logEntry: WorldEventLogEntry;
  };
  'timeline:snapshot': {
    snapshotId: string;
    activeSnapshotId: string;
    snapshotCount: number;
  };
  'timeline:switch': {
    activeSnapshotId: string;
    label: string;
    era?: string;
  };
  'timeline:list': {
    activeSnapshotId: string;
    base: Pick<TimelineSnapshot, 'id' | 'label' | 'era' | 'description' | 'createdAt'>;
    snapshots: Array<
      Pick<TimelineSnapshot, 'id' | 'label' | 'era' | 'description' | 'createdAt'>
    >;
    eventLogCount: number;
  };
  'overlay:setPins': {
    namespace: string;
    count: number;
  };
  'overlay:clear': {
    clearedCount: number;
  };
}

export interface WmsEventMap {
  'wms:ready': {
    protocolVersion: typeof WMS_PROTOCOL_VERSION;
    schemaVersion: string;
    mode: AppMode;
    capabilities: string[];
  };
  'entity:click': {
    layer: 'regions' | 'realms' | 'settlements' | 'routes' | 'annotations';
    entityId: string;
    entity: RegionEntity | RealmEntity | SettlementEntity | RouteEntity | AnnotationEntity;
    canvasPoint: Vec2;
    screenPoint: Vec2;
    modifiers: { shift: boolean; ctrl: boolean; alt: boolean; meta: boolean };
  };
  'overlay:click': {
    pin: TransientOverlayPin;
    canvasPoint: Vec2;
    screenPoint: Vec2;
  };
  'canvas:click': {
    canvasPoint: Vec2;
    terrainInfo?: TerrainPointInfo;
  };
  'viewport:change': {
    center: Vec2;
    zoom: number;
    visibleBounds: BBox;
  };
  'document:change': {
    mapId: string;
    revision: number;
    reason: 'generate' | 'edit' | 'import' | 'mutate' | 'timeline';
    dirty: boolean;
    changedLayers: LayerId[];
  };
  'world:mutated': {
    mapId: string;
    revision: number;
    mutationType: WorldMutation['type'];
    summary: string;
    era?: string;
    changedLayers: LayerId[];
    affectedEntityIds: string[];
  };
  'timeline:changed': {
    mapId: string;
    activeSnapshotId: string;
    label: string;
    era?: string;
    snapshotCount: number;
  };
  'wms:error': {
    code: string;
    message: string;
    recoverable: boolean;
    details?: unknown;
  };
}

export type WmsCommandType = keyof WmsCommandMap;
export type WmsEventType = keyof WmsEventMap;

export interface WmsCommandMessage<T extends WmsCommandType = WmsCommandType> {
  protocol: typeof WMS_PROTOCOL_VERSION;
  kind: 'command';
  id: string;
  type: T;
  timestamp: number;
  payload: WmsCommandMap[T];
}

export interface WmsSuccessResponseMessage<
  T extends WmsCommandType = WmsCommandType,
> {
  protocol: typeof WMS_PROTOCOL_VERSION;
  kind: 'response';
  id: string;
  replyTo: string;
  type: T;
  timestamp: number;
  ok: true;
  data: WmsResponseDataMap[T];
}

export interface WmsErrorResponseMessage<
  T extends WmsCommandType = WmsCommandType,
> {
  protocol: typeof WMS_PROTOCOL_VERSION;
  kind: 'response';
  id: string;
  replyTo: string;
  type: T;
  timestamp: number;
  ok: false;
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

export type WmsResponseMessage<T extends WmsCommandType = WmsCommandType> =
  | WmsSuccessResponseMessage<T>
  | WmsErrorResponseMessage<T>;

export interface WmsEventMessage<T extends WmsEventType = WmsEventType> {
  protocol: typeof WMS_PROTOCOL_VERSION;
  kind: 'event';
  id: string;
  type: T;
  timestamp: number;
  payload: WmsEventMap[T];
}

export type ProtocolMessage =
  | WmsCommandMessage
  | WmsResponseMessage
  | WmsEventMessage;
