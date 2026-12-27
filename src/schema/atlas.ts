/**
 * World Map Studio — Infinite Atlas Tree, Vertical Z-Layers, Backdrop Tile Pyramids & Era Presets
 *
 * Pure TypeScript, zero React / DOM / browser dependencies.
 * Follows shared contract #56 across engine, storage/adapters, renderer/themes, and state/UI.
 */

import type {
  AnnotationEntity,
  BBox,
  ExtensionMap,
  RouteEntity,
  RouteKind,
  SettlementEntity,
  SettlementKind,
  Vec2,
} from './types';

/* -------------------------------------------------------------------------- */
/* 1. Vertical Z-Layers, Scales & Era Presets                                 */
/* -------------------------------------------------------------------------- */

export const ALL_Z_LAYER_KINDS = [
  'sky',
  'surface',
  'bathymetry',
  'subterranean',
  'floor',
] as const;
export type ZLayerKind = (typeof ALL_Z_LAYER_KINDS)[number];

/** The default survey frame fits a building, its courtyard and access paths. */
export const PREMISES_METERS_PER_UNIT = 0.05;

export const ALL_MAP_SCALE_KINDS = [
  'world',
  'region',
  'settlement',
  'district',
  'manor',
  'interior',
] as const;
export type MapScaleKind = (typeof ALL_MAP_SCALE_KINDS)[number];

export const ALL_ERA_PRESET_IDS = [
  'fantasy',
  'steam',
  'modern',
  'mixed',
] as const;
export type EraPresetId = (typeof ALL_ERA_PRESET_IDS)[number];

export interface OnionSkinConfig {
  enabled: boolean;
  targetZLayerId?: string;
  /** Reference layer overlay opacity in [0, 0.6] (default ~0.25). */
  opacity: number;
}

/* -------------------------------------------------------------------------- */
/* 2. Binary Backdrop & 512px Image Tile Pyramid Metadata                     */
/* -------------------------------------------------------------------------- */

export interface ImageTilePyramidLevel {
  level: number;
  width: number;
  height: number;
  cols: number;
  rows: number;
  /** Map of `"col_row"` (e.g. `"0_0"`) -> content hash in binary blob pool. */
  tiles: Record<string, string>;
}

export interface ImageTilePyramidMeta {
  tileSize: number;
  maxZoomLevel: number;
  overviewHash?: string;
  overviewWidth?: number;
  overviewHeight?: number;
  levels: ImageTilePyramidLevel[];
}

export interface BackdropImageConfig {
  assetId: string;
  hash: string;
  mimeType: string;
  width: number;
  height: number;
  byteSize: number;
  opacity: number;
  brightness: number;
  bounds?: BBox;
  calibratedUnitsPerLogicalUnit?: number;
  tilePyramid?: ImageTilePyramidMeta;
  /** Ephemeral ObjectURL or lightweight overview preview URL (stripped on disk save if needed). */
  previewUrl?: string;
}

/* -------------------------------------------------------------------------- */
/* 3. Vertical ZLayer & VerticalPortal                                        */
/* -------------------------------------------------------------------------- */

/** Equal-time displacements in map units from the authored position. Keyframe
 * zero is the rest pose. The last frame connects back to zero. */
export interface MovingPlatform {
  inferred?: boolean;
  id: string;
  settlementIds: string[];
  annotationIds?: string[];
  periodSeconds: number;
  phaseSeconds?: number;
  offsets: Vec2[];
}

export interface ZLayer {
  /** Local carriers. A city and its docks share one transform. */
  platforms?: MovingPlatform[];
  medium?: 'air' | 'cloud' | 'ground' | 'water';
  id: string;
  kind: ZLayerKind;
  zIndex: number;
  label: string;
  enabled: boolean;
  annotations?: AnnotationEntity[];
  settlements?: SettlementEntity[];
  routes?: RouteEntity[];
  backdrop?: BackdropImageConfig;
  extensions?: ExtensionMap;
}

export const ALL_VERTICAL_PORTAL_KINDS = [
  'stairs',
  'cave_mouth',
  'dive_site',
  'elevator',
  'sky_dock',
  'portal',
] as const;
export type VerticalPortalKind = (typeof ALL_VERTICAL_PORTAL_KINDS)[number];

export interface VerticalPortal {
  id: string;
  label: string;
  fromZLayerId: string;
  toZLayerId: string;
  position: Vec2;
  kind: VerticalPortalKind;
  fromSettlementId?: string;
  toSettlementId?: string;
  extensions?: ExtensionMap;
}

/* -------------------------------------------------------------------------- */
/* 4. Infinite Lazy Atlas Tree & Boundary Anchors                             */
/* -------------------------------------------------------------------------- */

export const ALL_BOUNDARY_ANCHOR_EDGES = [
  'north',
  'south',
  'east',
  'west',
] as const;
export type BoundaryAnchorEdge = (typeof ALL_BOUNDARY_ANCHOR_EDGES)[number];

export const ALL_BOUNDARY_ANCHOR_KINDS = [
  'road',
  'railway',
  'sea_lane',
  'air_lane',
  'river',
  'coastline',
] as const;
export type BoundaryAnchorKind = (typeof ALL_BOUNDARY_ANCHOR_KINDS)[number];

export interface BoundaryAnchor {
  id: string;
  edge: BoundaryAnchorEdge;
  /** Normalized offset along the edge in [0, 1]. */
  edgeOffset: number;
  /** World coordinates in the child document's coordinate system. */
  position: Vec2;
  /** Outward bearing angle in radians (0 = East, +PI/2 = South, -PI/2 = North). */
  angleRad: number;
  kind: BoundaryAnchorKind;
  label: string;
  targetName?: string;
  parentRouteId?: string;
  parentEntityId?: string;
}

export interface MapNodeParentAnchorRef {
  entityId: string;
  /** A regional sheet centred on a settlement follows its parent when moved. */
  focusSettlementId?: string;
  layer: 'settlements' | 'regions' | 'realms' | 'annotations';
  position: Vec2;
}

export interface MapNodeStub {
  nodeId: string;
  worldKey: string;
  title: string;
  parentNodeId: string | null;
  parentAnchorRef?: MapNodeParentAnchorRef;
  scaleKind: MapScaleKind;
  metersPerUnit: number;
  seed: string;
  generatorId: string;
  status: 'stub' | 'materialized';
  boundaryAnchors?: BoundaryAnchor[];
  zLayerIds?: string[];
  createdAt?: string;
  updatedAt?: string;
  extensions?: ExtensionMap;
}

export const ATLAS_MANIFEST_FORMAT = 'world-map-studio/atlas' as const;

export interface AtlasManifest {
  format: typeof ATLAS_MANIFEST_FORMAT;
  schemaVersion: '1.0.0';
  atlasId: string;
  title: string;
  rootNodeId: string;
  activeNodeId: string;
  nodes: Record<string, MapNodeStub>;
  createdAt: string;
  updatedAt: string;
  extensions?: ExtensionMap;
}

/* -------------------------------------------------------------------------- */
/* 5. Pure Factory Helpers & Era Preset Configuration                         */
/* -------------------------------------------------------------------------- */

export interface DefaultWorldZLayersOptions {
  /** Include disabled optional templates (bathymetry / subterranean / sky). Defaults to true. */
  includeOptionalTemplates?: boolean;
}

/**
 * Creates the canonical world-scale vertical Z-layers.
 * `surface` (zIndex 0) is always active by default; `bathymetry`, `subterranean`,
 * and `sky` are provided as disabled templates ready to be toggled on.
 */
export function createDefaultWorldZLayers(
  options: DefaultWorldZLayersOptions = {},
): ZLayer[] {
  const includeTemplates = options.includeOptionalTemplates ?? true;
  const surface: ZLayer = {
    id: 'surface',
    kind: 'surface',
    zIndex: 0,
    label: '地表',
    enabled: true,
  };

  if (!includeTemplates) {
    return [surface];
  }

  return [
    {
      id: 'sky',
      kind: 'sky',
      zIndex: 1,
      label: '空岛层',
      enabled: false,
      annotations: [],
      settlements: [],
      routes: [],
    },
    surface,
    {
      id: 'bathymetry',
      kind: 'bathymetry',
      zIndex: -1,
      label: '海深/海床',
      enabled: false,
      annotations: [],
      settlements: [],
      routes: [],
    },
    {
      id: 'subterranean',
      kind: 'subterranean',
      zIndex: -2,
      label: '地下层',
      enabled: false,
      annotations: [],
      settlements: [],
      routes: [],
    },
  ];
}

/**
 * Creates default multi-story architectural floor Z-layers (`2F / 1F / B1`)
 * for manor / interior scale child maps.
 */
export function createDefaultBuildingZLayers(): ZLayer[] {
  return [
    {
      id: 'floor-2f',
      kind: 'floor',
      zIndex: 2,
      label: '2F',
      enabled: true,
      annotations: [],
      settlements: [],
      routes: [],
    },
    {
      id: 'floor-1f',
      kind: 'floor',
      zIndex: 1,
      label: '1F',
      enabled: true,
      annotations: [],
      settlements: [],
      routes: [],
    },
    {
      id: 'floor-b1',
      kind: 'floor',
      zIndex: -1,
      label: 'B1',
      enabled: true,
      annotations: [],
      settlements: [],
      routes: [],
    },
  ];
}

const DEFAULT_METERS_PER_UNIT: Record<MapScaleKind, number> = {
  world: 2500,
  region: 500,
  settlement: 2,
  district: 0.5,
  manor: 0.2,
  interior: 0.05,
};

/**
 * Returns the canonical physical scale (meters per logical coordinate unit) for a map scale kind.
 */
export function getDefaultMetersPerUnit(scaleKind: MapScaleKind): number {
  return DEFAULT_METERS_PER_UNIT[scaleKind];
}

export interface EraPresetConfig {
  id: EraPresetId;
  label: string;
  description: string;
  primarySettlementKinds: readonly SettlementKind[];
  secondarySettlementKinds: readonly SettlementKind[];
  primaryRouteKinds: readonly RouteKind[];
  secondaryRouteKinds: readonly RouteKind[];
}

export const ERA_PRESET_CONFIG: Record<EraPresetId, EraPresetConfig> = {
  fantasy: {
    id: 'fantasy',
    label: '奇幻古典',
    description: '城邦、要塞、村镇、古迹与陆海商路',
    primarySettlementKinds: [
      'capital',
      'city',
      'town',
      'village',
      'fortress',
      'port',
    ],
    secondarySettlementKinds: ['ruin', 'landmark', 'airport'],
    primaryRouteKinds: ['road', 'sea_lane'],
    secondaryRouteKinds: ['railway', 'air_lane'],
  },
  steam: {
    id: 'steam',
    label: '蒸汽工业',
    description: '铁道干线、海港、要塞与工业城镇',
    primarySettlementKinds: [
      'capital',
      'city',
      'town',
      'port',
      'fortress',
      'village',
    ],
    secondarySettlementKinds: ['landmark', 'ruin', 'airport'],
    primaryRouteKinds: ['road', 'railway', 'sea_lane'],
    secondaryRouteKinds: ['air_lane'],
  },
  modern: {
    id: 'modern',
    label: '现代近未来',
    description: '都市、机场、港口、公路、铁路与高空航线',
    primarySettlementKinds: [
      'capital',
      'city',
      'town',
      'airport',
      'port',
      'landmark',
    ],
    secondarySettlementKinds: ['village', 'fortress', 'ruin'],
    primaryRouteKinds: ['road', 'railway', 'air_lane', 'sea_lane'],
    secondaryRouteKinds: [],
  },
  mixed: {
    id: 'mixed',
    label: '自由混搭',
    description: '开放全部时代地点与交通路网要素',
    primarySettlementKinds: [
      'capital',
      'city',
      'town',
      'village',
      'port',
      'airport',
    ],
    secondarySettlementKinds: ['fortress', 'ruin', 'landmark'],
    primaryRouteKinds: ['road', 'railway', 'sea_lane', 'air_lane'],
    secondaryRouteKinds: [],
  },
};
