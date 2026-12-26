/**
 * World Map Studio — Runtime Validation, Prototype Sanitization, SemVer Guards,
 * Migration Pipeline, and Canonical Serialization.
 *
 * Pure TypeScript, zero React / DOM dependencies.
 */

import { z } from 'zod';
import {
  ALL_BOUNDARY_ANCHOR_EDGES,
  ALL_BOUNDARY_ANCHOR_KINDS,
  ALL_ERA_PRESET_IDS,
  ALL_MAP_SCALE_KINDS,
  ALL_VERTICAL_PORTAL_KINDS,
  ALL_Z_LAYER_KINDS,
  ATLAS_MANIFEST_FORMAT,
  type AtlasManifest,
} from './atlas';
import {
  ALL_ANNOTATION_KINDS,
  ALL_BIOME_IDS,
  ALL_CONTINENT_TEMPLATES,
  ALL_LAYER_IDS,
  ALL_MAP_SCALE_UNITS,
  ALL_OPTIONAL_LAYER_IDS,
  ALL_OVERLAY_PIN_KINDS,
  ALL_REALM_TYPES,
  ALL_REGION_KINDS,
  ALL_ROAD_DENSITY_TIERS,
  ALL_ROUTE_KINDS,
  ALL_ROUTE_STATUSES,
  ALL_SETTLEMENT_KINDS,
  ALL_SETTLEMENT_STATUSES,
  ALL_THEME_IDS,
  CURRENT_SCHEMA_VERSION,
  DOCUMENT_FORMAT,
  EXTENSION_NAMESPACE_REGEX,
  SUPPORTED_SCHEMA_MAJOR,
  SUPPORTED_SCHEMA_MINOR,
  createDefaultCoordinateSystem,
  createDefaultGeneratorParams,
  createDefaultLayerVisibility,
  createEmptyLayers,
  createEmptyOverrides,
  type LayerVisibility,
  type MapDocumentV1,
  type ThemeId,
  type TransientOverlayPin,
  type WorldMutation,
  type WorldTimeline,
} from './types';

import {
  UNSAFE_OBJECT_KEYS,
  isSafeAssetUrl,
  isSafePreviewUrl,
  isUnsafeObjectKey,
  sanitizeUnsafeObject,
  type SanitizeResult,
} from './sanitize';

export {
  UNSAFE_OBJECT_KEYS,
  isSafeAssetUrl,
  isSafePreviewUrl,
  isUnsafeObjectKey,
  sanitizeUnsafeObject,
  type SanitizeResult,
};

/* -------------------------------------------------------------------------- */
/* 1. Prototype Pollution Sanitization & Security Helpers                     */
/* -------------------------------------------------------------------------- */

export const MAX_DOCUMENT_JSON_BYTES = 20 * 1024 * 1024; // 20 MB DoS guard for light-shell JSON

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function measureInlineDataUrlBytes(rawDoc: Record<string, unknown>): number {
  let total = 0;
  const assets = rawDoc.assets;
  if (isPlainRecord(assets)) {
    for (const record of Object.values(assets)) {
      if (isPlainRecord(record) && typeof record.dataUrl === 'string') {
        total += record.dataUrl.length;
      }
    }
  }
  const view = rawDoc.view;
  if (
    isPlainRecord(view) &&
    isPlainRecord(view.backdrop) &&
    typeof view.backdrop.previewUrl === 'string' &&
    view.backdrop.previewUrl.startsWith('data:')
  ) {
    total += view.backdrop.previewUrl.length;
  }
  const zLayers = rawDoc.zLayers;
  if (Array.isArray(zLayers)) {
    for (let i = 0; i < zLayers.length; i += 1) {
      const zl = zLayers[i];
      if (
        isPlainRecord(zl) &&
        isPlainRecord(zl.backdrop) &&
        typeof zl.backdrop.previewUrl === 'string' &&
        zl.backdrop.previewUrl.startsWith('data:')
      ) {
        total += zl.backdrop.previewUrl.length;
      }
    }
  }
  return total;
}

/* -------------------------------------------------------------------------- */
/* 2. SemVer Parsing & Compatibility Checks                                   */
/* -------------------------------------------------------------------------- */

export interface SemVerParts {
  major: number;
  minor: number;
  patch: number;
  prerelease?: string;
}

const SEMVER_REGEX = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;

export function parseSemVer(version: string): SemVerParts | null {
  const match = SEMVER_REGEX.exec(version.trim());
  if (!match) {
    return null;
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4],
  };
}

/* -------------------------------------------------------------------------- */
/* 3. Zod Runtime Schemas                                                     */
/* -------------------------------------------------------------------------- */

const finiteNumber = z.number().finite();
const vec2Schema = z.tuple([finiteNumber, finiteNumber]);
const bboxSchema = z.tuple([finiteNumber, finiteNumber, finiteNumber, finiteNumber]);

const extensionNamespaceKeySchema = z
  .string()
  .regex(
    EXTENSION_NAMESPACE_REGEX,
    '扩展命名空间必须采用反向域名格式（例如 example.lorebook）',
  );

const extensionMapSchema = z.record(
  extensionNamespaceKeySchema,
  z.record(z.string(), z.unknown()),
);

const entitySourceSchema = z.enum(['generated', 'edited', 'manual']);
const themeIdSchema = z.enum(ALL_THEME_IDS);
const mapScaleUnitSchema = z.enum(ALL_MAP_SCALE_UNITS);
const continentTemplateSchema = z.enum(ALL_CONTINENT_TEMPLATES);
const roadDensityTierSchema = z.enum(ALL_ROAD_DENSITY_TIERS);
const biomeIdSchema = z.enum(ALL_BIOME_IDS);
const settlementKindSchema = z.enum(ALL_SETTLEMENT_KINDS);
const settlementStatusSchema = z.enum(ALL_SETTLEMENT_STATUSES);
const routeKindSchema = z.enum(ALL_ROUTE_KINDS);
const routeStatusSchema = z.enum(ALL_ROUTE_STATUSES);
const realmTypeSchema = z.enum(ALL_REALM_TYPES);
const regionKindSchema = z.enum(ALL_REGION_KINDS);
const annotationKindSchema = z.enum(ALL_ANNOTATION_KINDS);
const overlayPinKindSchema = z.enum(ALL_OVERLAY_PIN_KINDS);
const zLayerKindSchema = z.enum(ALL_Z_LAYER_KINDS);
const mapScaleKindSchema = z.enum(ALL_MAP_SCALE_KINDS);
const eraPresetIdSchema = z.enum(ALL_ERA_PRESET_IDS);
const verticalPortalKindSchema = z.enum(ALL_VERTICAL_PORTAL_KINDS);
const boundaryAnchorEdgeSchema = z.enum(ALL_BOUNDARY_ANCHOR_EDGES);
const boundaryAnchorKindSchema = z.enum(ALL_BOUNDARY_ANCHOR_KINDS);

const hexColorSchema = z
  .string()
  .regex(/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/, '颜色必须为合法十六进制色值');

const mapMetaSchema = z
  .object({
    id: z.string().min(1),
    title: z.string().min(1).max(200),
    description: z.string().max(4000).default(''),
    author: z.string().max(200).default(''),
    tags: z.array(z.string().max(64)).max(64).default([]),
    license: z.string().max(128).default('CC-BY-4.0'),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
    appVersion: z.string().min(1).default('0.1.0'),
  })
  .passthrough();

const coordinateSystemSchema = z
  .object({
    width: finiteNumber.positive().max(100_000),
    height: finiteNumber.positive().max(100_000),
    origin: z.literal('top-left'),
    scale: z.object({
      units: mapScaleUnitSchema,
      unitsPerLogicalUnit: finiteNumber.positive(),
    }),
    geoProjection: z.object({
      preset: z.enum(['mercator-friendly', 'full-world', 'custom']),
      bounds: bboxSchema.refine(
        ([west, south, east, north]) =>
          west >= -180 &&
          east <= 180 &&
          west < east &&
          south >= -90 &&
          north <= 90 &&
          south < north,
        '经纬度投影边界必须满足 -180 <= west < east <= 180 且 -90 <= south < north <= 90',
      ),
    }),
  })
  .passthrough();

const generatorParamsSchema = z
  .object({
    template: continentTemplateSchema.default('single-continent'),
    cellCount: z.number().int().min(16).max(50_000).default(4500),
    seaLevel: finiteNumber.min(0).max(1),
    roughness: finiteNumber.min(0).max(1),
    moisture: finiteNumber.min(0).max(1).default(0.55),
    realmCount: z.number().int().min(0).max(32),
    settlementDensity: finiteNumber.min(0).max(1),
    roadDensity: roadDensityTierSchema.optional(),
  })
  .passthrough();

const generatorConfigSchema = z
  .object({
    engine: z.literal('wms-core'),
    engineVersion: z.string().min(1),
    seed: z.string().min(1).max(256),
    params: generatorParamsSchema,
  })
  .passthrough();

const cellOverrideSchema = z.object({
  elevation: finiteNumber.min(0).max(1).optional(),
  elevationDelta: finiteNumber.min(-1).max(1).optional(),
  biome: biomeIdSchema.optional(),
});

const mapOverridesSchema = z
  .object({
    format: z.literal('engine-delta/v1'),
    cells: z.record(z.string(), cellOverrideSchema).default({}),
    realmCells: z.record(z.string(), z.string().nullable()).default({}),
  })
  .passthrough();

const simplePolygonSchema = z.object({
  type: z.literal('Polygon'),
  coordinates: z.array(z.array(vec2Schema).min(4)).min(1),
});

const simpleMultiPolygonSchema = z.object({
  type: z.literal('MultiPolygon'),
  coordinates: z.array(z.array(z.array(vec2Schema).min(4)).min(1)).min(1),
});

const simpleLineStringSchema = z.object({
  type: z.literal('LineString'),
  coordinates: z.array(vec2Schema).min(2),
});

const regionGeometrySchema = z.union([
  simplePolygonSchema,
  simpleMultiPolygonSchema,
  simpleLineStringSchema,
]);

const realmGeometrySchema = z.union([
  simplePolygonSchema,
  simpleMultiPolygonSchema,
]);

const regionEntitySchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    kind: regionKindSchema,
    labelAnchor: vec2Schema,
    geometry: regionGeometrySchema,
    summary: z.string().optional(),
    source: entitySourceSchema,
    locked: z.boolean().optional(),
    extensions: extensionMapSchema.optional(),
  })
  .passthrough();

const realmEntitySchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    type: realmTypeSchema,
    color: hexColorSchema,
    borderColor: hexColorSchema.optional(),
    capitalId: z.string().nullable().optional(),
    labelAnchor: vec2Schema,
    geometry: realmGeometrySchema.optional(),
    summary: z.string().optional(),
    source: entitySourceSchema,
    locked: z.boolean().optional(),
    extensions: extensionMapSchema.optional(),
  })
  .passthrough();

const provinceRingSchema = z.array(vec2Schema).min(3);
const provinceMultiPolygonSchema = z.array(z.array(provinceRingSchema).min(1));

const provinceEntitySchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    realmId: z.string().nullable(),
    color: hexColorSchema.optional(),
    polygons: provinceMultiPolygonSchema,
    labelAnchor: vec2Schema,
    capitalId: z.string().nullable().optional(),
    notes: z.string().optional(),
    source: entitySourceSchema.optional(),
    locked: z.boolean().optional(),
    extensions: extensionMapSchema.optional(),
  })
  .passthrough();

const settlementEntitySchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    kind: settlementKindSchema,
    status: settlementStatusSchema.default('thriving'),
    position: vec2Schema,
    realmId: z.string().nullable().optional(),
    importance: finiteNumber.min(1).max(5).default(2),
    population: z.number().int().nonnegative().optional(),
    summary: z.string().optional(),
    source: entitySourceSchema,
    locked: z.boolean().optional(),
    extensions: extensionMapSchema.optional(),
  })
  .passthrough();

const routeEntitySchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1),
    kind: routeKindSchema,
    status: routeStatusSchema.default('active'),
    fromId: z.string().nullable().optional(),
    toId: z.string().nullable().optional(),
    waypoints: z.array(vec2Schema).min(2),
    progress: finiteNumber.min(0).max(1).optional(),
    summary: z.string().optional(),
    source: entitySourceSchema,
    locked: z.boolean().optional(),
    extensions: extensionMapSchema.optional(),
  })
  .passthrough();

const annotationTargetRefSchema = z.object({
  layer: z.enum(['regions', 'realms', 'settlements', 'routes']),
  entityId: z.string().min(1),
});

const annotationStyleSchema = z.object({
  color: z.string().optional(),
  fontSize: finiteNumber.positive().max(128).optional(),
  icon: z.string().max(64).optional(),
  badge: z.string().max(64).optional(),
});

const annotationEntitySchema = z
  .object({
    id: z.string().min(1),
    kind: annotationKindSchema,
    text: z.string(),
    position: vec2Schema,
    polygon: z.array(vec2Schema).min(3).optional(),
    targetRef: annotationTargetRefSchema.nullable().optional(),
    style: annotationStyleSchema.optional(),
    source: entitySourceSchema.optional(),
    extensions: extensionMapSchema.optional(),
  })
  .passthrough();

const mapLayersSchema = z.object({
  regions: z.array(regionEntitySchema).default([]),
  realms: z.array(realmEntitySchema).default([]),
  provinces: z.array(provinceEntitySchema).optional(),
  settlements: z.array(settlementEntitySchema).default([]),
  routes: z.array(routeEntitySchema).default([]),
  annotations: z.array(annotationEntitySchema).default([]),
});

const layerVisibilitySchema = z
  .object({
    terrain: z.boolean().default(true),
    biomes: z.boolean().default(true),
    water: z.boolean().default(true),
    realms: z.boolean().default(true),
    provinces: z.boolean().default(true),
    routes: z.boolean().default(true),
    settlements: z.boolean().default(true),
    labels: z.boolean().default(true),
    annotations: z.boolean().default(true),
    grid: z.boolean().default(false),
    decorations: z.boolean().default(true),
    contours: z.boolean().optional(),
    hypsometric: z.boolean().optional(),
    vegetation: z.boolean().optional(),
    farmland: z.boolean().optional(),
    reliefStamps: z.boolean().optional(),
  })
  .passthrough();

const imageTilePyramidLevelSchema = z.object({
  level: z.number().int().nonnegative(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  cols: z.number().int().positive(),
  rows: z.number().int().positive(),
  tiles: z.record(z.string(), z.string().min(1)),
});

const imageTilePyramidMetaSchema = z.object({
  tileSize: z.number().int().min(64).max(4096),
  maxZoomLevel: z.number().int().nonnegative(),
  overviewHash: z.string().min(1).optional(),
  overviewWidth: z.number().int().positive().optional(),
  overviewHeight: z.number().int().positive().optional(),
  levels: z.array(imageTilePyramidLevelSchema),
});

const backdropImageConfigSchema = z
  .object({
    assetId: z.string().min(1),
    hash: z.string().min(1),
    mimeType: z.string().min(1),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    byteSize: z.number().int().nonnegative(),
    opacity: finiteNumber.min(0).max(1),
    brightness: finiteNumber.min(0).max(3),
    bounds: bboxSchema.optional(),
    calibratedUnitsPerLogicalUnit: finiteNumber.positive().optional(),
    tilePyramid: imageTilePyramidMetaSchema.optional(),
    previewUrl: z
      .string()
      .refine(isSafePreviewUrl, '底图预览链接包含不安全的协议头或不受支持的 URL 类型')
      .optional(),
  })
  .passthrough();

const onionSkinConfigSchema = z.object({
  enabled: z.boolean(),
  targetZLayerId: z.string().min(1).optional(),
  opacity: finiteNumber.min(0).max(1),
});

const viewStateSchema = z
  .object({
    themeId: themeIdSchema,
    layerVisibility: layerVisibilitySchema,
    viewport: z.object({
      center: vec2Schema,
      zoom: finiteNumber.positive().max(64),
    }),
    activeZLayerId: z.string().min(1).optional(),
    onionSkin: onionSkinConfigSchema.optional(),
    backdrop: backdropImageConfigSchema.nullable().optional(),
    eraPreset: eraPresetIdSchema.optional(),
  })
  .passthrough();

const assetRecordSchema = z
  .object({
    id: z.string().min(1),
    mimeType: z.string().min(1),
    filename: z.string().optional(),
    purpose: z.enum(['icon', 'overlay', 'thumbnail', 'backdrop', 'tile']),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    byteSize: z.number().int().nonnegative().optional(),
    hash: z.string().min(1).optional(),
    tilePyramid: imageTilePyramidMetaSchema.optional(),
    /** Optional inline data URL; binary-pool assets omit dataUrl and reference by hash. */
    dataUrl: z
      .string()
      .refine(isSafeAssetUrl, '资产链接包含不安全的协议头或不受支持的 data URL 类型')
      .optional(),
  })
  .passthrough();

const zLayerSchema = z
  .object({
    id: z.string().min(1),
    kind: zLayerKindSchema,
    zIndex: finiteNumber,
    label: z.string().min(1).max(120),
    enabled: z.boolean(),
    annotations: z.array(annotationEntitySchema).optional(),
    settlements: z.array(settlementEntitySchema).optional(),
    routes: z.array(routeEntitySchema).optional(),
    backdrop: backdropImageConfigSchema.optional(),
    extensions: extensionMapSchema.optional(),
  })
  .passthrough();

const verticalPortalSchema = z
  .object({
    id: z.string().min(1),
    label: z.string().min(1).max(120),
    fromZLayerId: z.string().min(1),
    toZLayerId: z.string().min(1),
    position: vec2Schema,
    kind: verticalPortalKindSchema,
    extensions: extensionMapSchema.optional(),
  })
  .passthrough();

const boundaryAnchorSchema = z
  .object({
    id: z.string().min(1),
    edge: boundaryAnchorEdgeSchema,
    edgeOffset: finiteNumber.min(0).max(1),
    position: vec2Schema,
    angleRad: finiteNumber,
    kind: boundaryAnchorKindSchema,
    label: z.string().min(1).max(200),
    targetName: z.string().max(200).optional(),
    parentRouteId: z.string().min(1).optional(),
    parentEntityId: z.string().min(1).optional(),
  })
  .passthrough();

const mapNodeParentAnchorRefSchema = z.object({
  entityId: z.string().min(1),
  layer: z.enum(['settlements', 'regions', 'realms', 'annotations']),
  position: vec2Schema,
});

const mapNodeStubSchema = z
  .object({
    nodeId: z.string().min(1),
    worldKey: z.string().min(1),
    title: z.string().min(1).max(200),
    parentNodeId: z.string().min(1).nullable(),
    parentAnchorRef: mapNodeParentAnchorRefSchema.optional(),
    scaleKind: mapScaleKindSchema,
    metersPerUnit: finiteNumber.positive(),
    seed: z.string().min(1).max(256),
    generatorId: z.string().min(1).max(128),
    status: z.enum(['stub', 'materialized']),
    boundaryAnchors: z.array(boundaryAnchorSchema).optional(),
    zLayerIds: z.array(z.string().min(1)).optional(),
    createdAt: z.string().min(1).optional(),
    updatedAt: z.string().min(1).optional(),
    extensions: extensionMapSchema.optional(),
  })
  .passthrough();

const atlasManifestSchema = z
  .object({
    format: z.literal(ATLAS_MANIFEST_FORMAT),
    schemaVersion: z.string().min(1),
    atlasId: z.string().min(1),
    title: z.string().min(1).max(200),
    rootNodeId: z.string().min(1),
    activeNodeId: z.string().min(1),
    nodes: z.record(z.string().min(1), mapNodeStubSchema),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
    extensions: extensionMapSchema.optional(),
  })
  .passthrough();

/* ---- Living World Mutation Schemas ---- */

const singleWorldMutationSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('terrain:modify'),
    mode: z.enum(['raise', 'lower', 'smooth', 'set_elevation', 'set_biome']),
    center: vec2Schema.optional(),
    radius: finiteNumber.positive().optional(),
    cellIds: z.array(z.number().int().nonnegative()).optional(),
    delta: finiteNumber.min(-1).max(1).optional(),
    elevation: finiteNumber.min(0).max(1).optional(),
    biome: biomeIdSchema.optional(),
    falloff: z.enum(['smooth', 'flat']).optional(),
    falloffSharpness: finiteNumber.min(0).max(1).optional(),
    jagged: finiteNumber.min(0).max(1).optional(),
    skipHydrology: z.boolean().optional(),
    reason: z.string().optional(),
  }),
  z.object({
    type: z.literal('terrain:recomputeHydrology'),
    recomputeBiomes: z.boolean().optional(),
    reason: z.string().optional(),
  }),
  z.object({
    type: z.literal('settlement:create'),
    settlement: z.object({
      id: z.string().min(1).optional(),
      name: z.string().min(1),
      kind: settlementKindSchema,
      status: settlementStatusSchema.optional(),
      position: vec2Schema,
      realmId: z.string().nullable().optional(),
      importance: finiteNumber.min(1).max(5).optional(),
      population: z.number().int().nonnegative().optional(),
      summary: z.string().optional(),
      source: entitySourceSchema.optional(),
      locked: z.boolean().optional(),
      extensions: extensionMapSchema.optional(),
    }),
  }),
  z.object({
    type: z.literal('settlement:update'),
    id: z.string().min(1),
    patch: settlementEntitySchema.omit({ id: true }).partial(),
  }),
  z.object({
    type: z.literal('settlement:remove'),
    id: z.string().min(1),
    removeConnectedRoutes: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('route:create'),
    route: z.object({
      id: z.string().min(1).optional(),
      name: z.string().min(1),
      kind: routeKindSchema,
      status: routeStatusSchema.optional(),
      fromId: z.string().nullable().optional(),
      toId: z.string().nullable().optional(),
      waypoints: z.array(vec2Schema).min(2).optional(),
      autoPath: z.boolean().optional(),
      summary: z.string().optional(),
      source: entitySourceSchema.optional(),
      locked: z.boolean().optional(),
      extensions: extensionMapSchema.optional(),
    }),
  }),
  z.object({
    type: z.literal('route:update'),
    id: z.string().min(1),
    patch: routeEntitySchema.omit({ id: true }).partial(),
  }),
  z.object({
    type: z.literal('route:remove'),
    id: z.string().min(1),
  }),
  z.object({
    type: z.literal('realm:create'),
    realm: z.object({
      id: z.string().min(1).optional(),
      name: z.string().min(1),
      type: realmTypeSchema,
      color: hexColorSchema,
      borderColor: hexColorSchema.optional(),
      capitalId: z.string().nullable().optional(),
      labelAnchor: vec2Schema,
      geometry: realmGeometrySchema.optional(),
      summary: z.string().optional(),
      source: entitySourceSchema.optional(),
      locked: z.boolean().optional(),
      extensions: extensionMapSchema.optional(),
      seedCellIds: z.array(z.number().int().nonnegative()).optional(),
      seedPosition: vec2Schema.optional(),
      initialRadius: finiteNumber.positive().optional(),
      allowAnyCanvas: z.boolean().optional(),
    }),
  }),
  z.object({
    type: z.literal('realm:update'),
    id: z.string().min(1),
    patch: realmEntitySchema.omit({ id: true }).partial(),
  }),
  z.object({
    type: z.literal('realm:merge'),
    sourceRealmId: z.string().min(1),
    targetRealmId: z.string().min(1),
    newName: z.string().min(1).optional(),
    newColor: hexColorSchema.optional(),
  }),
  z.object({
    type: z.literal('realm:remove'),
    id: z.string().min(1),
    reassignToRealmId: z.string().nullable().optional(),
  }),
  z.object({
    type: z.literal('realm:addPolygon'),
    realmId: z.string().min(1),
    ring: z.array(vec2Schema).min(3),
    holes: z.array(z.array(vec2Schema).min(3)).optional(),
    mode: z.enum(['append', 'replace']).optional(),
    smoothPasses: z.number().int().min(0).max(6).optional(),
    updateSettlements: z.boolean().optional(),
    subtractOthers: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('realm:clearCustomGeometry'),
    realmId: z.string().min(1),
    polygonIndex: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal('province:create'),
    province: z.object({
      id: z.string().min(1).optional(),
      name: z.string().min(1),
      realmId: z.string().nullable().optional(),
      color: hexColorSchema.optional(),
      polygons: provinceMultiPolygonSchema.optional(),
      labelAnchor: vec2Schema.optional(),
      capitalId: z.string().nullable().optional(),
      notes: z.string().optional(),
      source: entitySourceSchema.optional(),
      locked: z.boolean().optional(),
      extensions: extensionMapSchema.optional(),
    }),
  }),
  z.object({
    type: z.literal('province:update'),
    id: z.string().min(1),
    patch: provinceEntitySchema.omit({ id: true }).partial(),
  }),
  z.object({
    type: z.literal('province:remove'),
    id: z.string().min(1),
  }),
  z.object({
    type: z.literal('province:addPolygon'),
    provinceId: z.string().min(1),
    ring: z.array(vec2Schema).min(3),
    holes: z.array(z.array(vec2Schema).min(3)).optional(),
    mode: z.enum(['append', 'replace']).optional(),
    smoothPasses: z.number().int().min(0).max(6).optional(),
    subtractOthers: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('province:transferRealm'),
    id: z.string().min(1),
    targetRealmId: z.string().min(1).nullable(),
    syncRealmGeometry: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('territory:transfer'),
    targetRealmId: z.string().min(1).nullable(),
    fromRealmId: z.string().min(1).optional(),
    center: vec2Schema.optional(),
    radius: finiteNumber.positive().optional(),
    cellIds: z.array(z.number().int().nonnegative()).optional(),
    polygon: z.array(vec2Schema).min(3).optional(),
    updateSettlements: z.boolean().optional(),
    allowAnyCanvas: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('region:upsert'),
    region: regionEntitySchema.extend({
      id: z.string().min(1).optional(),
      source: entitySourceSchema.optional(),
    }),
  }),
  z.object({
    type: z.literal('region:remove'),
    id: z.string().min(1),
  }),
  z.object({
    type: z.literal('annotation:upsert'),
    annotation: annotationEntitySchema.extend({
      id: z.string().min(1).optional(),
    }),
  }),
  z.object({
    type: z.literal('annotation:remove'),
    id: z.string().min(1),
  }),
  z.object({
    type: z.literal('scale:update'),
    units: mapScaleUnitSchema.optional(),
    unitsPerLogicalUnit: finiteNumber.positive().optional(),
    totalWidth: finiteNumber.positive().optional(),
    twoPointCalibration: z
      .object({
        pointA: vec2Schema,
        pointB: vec2Schema,
        realDistance: finiteNumber.positive(),
        units: mapScaleUnitSchema.optional(),
      })
      .optional(),
  }),
  z.object({
    type: z.literal('meta:update'),
    patch: mapMetaSchema
      .pick({ title: true, description: true, author: true, tags: true, license: true })
      .partial(),
  }),
  z.object({
    type: z.literal('geography:add_river'),
    river: z.object({
      id: z.string().min(1).optional(),
      name: z.string().max(200).optional(),
      points: z.array(vec2Schema).min(2),
      width: finiteNumber.positive().optional(),
      source: entitySourceSchema.optional(),
    }),
  }),
  z.object({
    type: z.literal('geography:add_lake'),
    lake: z.object({
      id: z.string().min(1).optional(),
      name: z.string().max(200).optional(),
      polygon: z.array(vec2Schema).min(3),
      source: entitySourceSchema.optional(),
    }),
  }),
  z.object({
    type: z.literal('geography:remove'),
    kind: z.enum(['river', 'lake']),
    id: z.string().min(1),
  }),
]);

export const worldMutationSchema = z.union([
  singleWorldMutationSchema,
  z.object({
    type: z.literal('world:batch'),
    mutations: z.array(singleWorldMutationSchema).min(1).max(200),
    summary: z.string().optional(),
    era: z.string().optional(),
  }),
]);

const timelineSnapshotSchema = z
  .object({
    id: z.string().min(1),
    label: z.string().min(1),
    era: z.string().optional(),
    description: z.string().optional(),
    createdAt: z.string().min(1),
    parentSnapshotId: z.string().nullable().optional(),
    state: z.object({
      overrides: mapOverridesSchema,
      layers: mapLayersSchema,
    }),
    extensions: extensionMapSchema.optional(),
  })
  .passthrough();

const worldEventLogEntrySchema = z
  .object({
    id: z.string().min(1),
    timestamp: z.string().min(1),
    era: z.string().optional(),
    snapshotId: z.string().nullable().optional(),
    actor: z.string().optional(),
    summary: z.string(),
    mutation: worldMutationSchema,
    extensions: extensionMapSchema.optional(),
  })
  .passthrough();

const worldTimelineSchema = z
  .object({
    base: timelineSnapshotSchema,
    snapshots: z.array(timelineSnapshotSchema).default([]),
    activeSnapshotId: z.string().min(1),
    eventLog: z.array(worldEventLogEntrySchema).default([]),
  })
  .passthrough();

export const transientOverlayPinSchema = z.object({
  id: z.string().min(1),
  namespace: z.string().min(1).default('default'),
  kind: overlayPinKindSchema,
  label: z.string().min(1),
  position: vec2Schema,
  targetRef: annotationTargetRefSchema.nullable().optional(),
  color: z.string().optional(),
  icon: z.string().optional(),
  pulse: z.boolean().optional(),
  heading: finiteNumber.optional(),
  path: z.array(vec2Schema).min(2).optional(),
  tooltip: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

const mapDocumentV1Schema = z
  .object({
    $schema: z.string().optional(),
    format: z.literal(DOCUMENT_FORMAT),
    schemaVersion: z.string().min(1),
    meta: mapMetaSchema,
    coordinateSystem: coordinateSystemSchema,
    generator: generatorConfigSchema,
    overrides: mapOverridesSchema,
    view: viewStateSchema,
    layers: mapLayersSchema,
    timeline: worldTimelineSchema.optional(),
    assets: z.record(z.string(), assetRecordSchema).default({}),
    zLayers: z.array(zLayerSchema).optional(),
    verticalPortals: z.array(verticalPortalSchema).optional(),
    scaleKind: mapScaleKindSchema.optional(),
    extensionsUsed: z.array(extensionNamespaceKeySchema).default([]),
    extensions: extensionMapSchema.default({}),
  })
  .passthrough();

/* -------------------------------------------------------------------------- */
/* 4. Public Validation, Migration & Parsing API                              */
/* -------------------------------------------------------------------------- */

export interface ValidationIssue {
  path: string;
  code: string;
  message: string;
  severity: 'error' | 'warning';
}

export type DocumentValidationResult =
  | { ok: true; document: MapDocumentV1; warnings: ValidationIssue[] }
  | { ok: false; errors: ValidationIssue[]; warnings: ValidationIssue[] };

export type MutationValidationResult =
  | { ok: true; mutation: WorldMutation; warnings: ValidationIssue[] }
  | { ok: false; errors: ValidationIssue[]; warnings: ValidationIssue[] };

export type OverlayPinValidationResult =
  | { ok: true; pin: TransientOverlayPin; warnings: ValidationIssue[] }
  | { ok: false; errors: ValidationIssue[]; warnings: ValidationIssue[] };

export type AtlasManifestValidationResult =
  | { ok: true; manifest: AtlasManifest; warnings: ValidationIssue[] }
  | { ok: false; errors: ValidationIssue[]; warnings: ValidationIssue[] };

function formatZodIssues(error: z.ZodError): ValidationIssue[] {
  return error.issues.map((issue) => ({
    path: issue.path.join('.') || '$',
    code: issue.code,
    message: issue.message,
    severity: 'error',
  }));
}

function deepCloneJson<T>(value: T): T {
  const seen = new WeakSet<object>();
  const walk = (node: unknown): unknown => {
    if (node === null || typeof node !== 'object') {
      return node;
    }
    if (seen.has(node)) {
      return undefined;
    }
    seen.add(node);
    try {
      if (Array.isArray(node)) {
        return node.map((item) => walk(item));
      }
      if (isPlainRecord(node)) {
        const out: Record<string, unknown> = {};
        for (const key of Object.keys(node)) {
          const val = node[key];
          if (val !== undefined) {
            out[key] = walk(val);
          }
        }
        return out;
      }
      return node;
    } finally {
      seen.delete(node);
    }
  };
  return walk(value) as T;
}

function isValidReservedStreetLayoutShape(raw: unknown): boolean {
  if (!isPlainRecord(raw)) return false;
  return (
    typeof raw.settlementKind === 'string' &&
    (raw.style === 'walled_city' ||
      raw.style === 'port_city' ||
      raw.style === 'rural_village') &&
    Array.isArray(raw.waterFeatures) &&
    Array.isArray(raw.streets) &&
    Array.isArray(raw.blocks)
  );
}

function isStreetLayoutRefShape(raw: unknown): boolean {
  return (
    isPlainRecord(raw) &&
    typeof raw.$refLayer === 'string' &&
    raw.$refLayer.length > 0
  );
}

function sanitizeReservedExtensions(
  doc: MapDocumentV1,
  warnings: ValidationIssue[],
): void {
  const exts = doc.extensions;
  if (!isPlainRecord(exts)) return;

  if (Object.hasOwn(exts, 'wms.streetLayout')) {
    const raw = exts['wms.streetLayout'];
    if (!isValidReservedStreetLayoutShape(raw) && !isStreetLayoutRefShape(raw)) {
      delete exts['wms.streetLayout'];
      warnings.push({
        path: 'extensions.wms.streetLayout',
        code: 'INVALID_RESERVED_EXTENSION_STRIPPED',
        severity: 'warning',
        message: '检测到损坏的 wms.streetLayout 扩展数据，已安全剥离以避免渲染崩溃。',
      });
    }
  }

  if (Object.hasOwn(exts, 'wms.streetLayoutsByLayer')) {
    const rawMap = exts['wms.streetLayoutsByLayer'];
    if (!isPlainRecord(rawMap)) {
      delete exts['wms.streetLayoutsByLayer'];
      warnings.push({
        path: 'extensions.wms.streetLayoutsByLayer',
        code: 'INVALID_RESERVED_EXTENSION_STRIPPED',
        severity: 'warning',
        message: '检测到损坏的 wms.streetLayoutsByLayer 扩展数据，已安全剥离。',
      });
    } else {
      for (const layerId of Object.keys(rawMap)) {
        const entry = rawMap[layerId];
        if (!isValidReservedStreetLayoutShape(entry) && !isStreetLayoutRefShape(entry)) {
          delete rawMap[layerId];
          warnings.push({
            path: `extensions.wms.streetLayoutsByLayer.${layerId}`,
            code: 'INVALID_RESERVED_EXTENSION_STRIPPED',
            severity: 'warning',
            message: `图层 "${layerId}" 的街道布局数据损坏，已安全剥离。`,
          });
        }
      }
    }
  }

  if (Object.hasOwn(exts, 'wms.cityBlueprint')) {
    const bp = exts['wms.cityBlueprint'];
    if (
      !isPlainRecord(bp) ||
      typeof bp.stackMode !== 'string' ||
      !Array.isArray(bp.tiers) ||
      !Array.isArray(bp.landmarks) ||
      !Array.isArray(bp.namedStreets)
    ) {
      delete exts['wms.cityBlueprint'];
      warnings.push({
        path: 'extensions.wms.cityBlueprint',
        code: 'INVALID_RESERVED_EXTENSION_STRIPPED',
        severity: 'warning',
        message: '检测到损坏的 wms.cityBlueprint 扩展数据，已安全剥离。',
      });
    }
  }

  if (Object.hasOwn(exts, 'wms.geography')) {
    const geo = exts['wms.geography'];
    if (!isPlainRecord(geo)) {
      delete exts['wms.geography'];
      warnings.push({
        path: 'extensions.wms.geography',
        code: 'INVALID_RESERVED_EXTENSION_STRIPPED',
        severity: 'warning',
        message: '检测到损坏的 wms.geography 扩展数据，已安全剥离。',
      });
    } else {
      if (geo.rivers !== undefined && !Array.isArray(geo.rivers)) {
        delete geo.rivers;
        warnings.push({
          path: 'extensions.wms.geography.rivers',
          code: 'INVALID_RESERVED_EXTENSION_STRIPPED',
          severity: 'warning',
          message: '检测到损坏的 wms.geography.rivers，已剥离。',
        });
      }
      if (geo.lakes !== undefined && !Array.isArray(geo.lakes)) {
        delete geo.lakes;
        warnings.push({
          path: 'extensions.wms.geography.lakes',
          code: 'INVALID_RESERVED_EXTENSION_STRIPPED',
          severity: 'warning',
          message: '检测到损坏的 wms.geography.lakes，已剥离。',
        });
      }
    }
  }
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function buildDefaultTimeline(
  overrides: MapDocumentV1['overrides'],
  layers: MapDocumentV1['layers'],
  createdAt: string,
): WorldTimeline {
  return {
    base: {
      id: 'base',
      label: '初版世界',
      createdAt,
      parentSnapshotId: null,
      state: {
        overrides: deepCloneJson(overrides),
        layers: deepCloneJson(layers),
      },
    },
    snapshots: [],
    activeSnapshotId: 'base',
    eventLog: [],
  };
}

/**
 * Pure, idempotent schema migration pipeline (currently v1.0.x normalizer;
 * ready for future v1 -> v2 sequential migrations without mutating input).
 */
export function migrateDocument(raw: unknown): {
  migrated: unknown;
  warnings: ValidationIssue[];
} {
  const warnings: ValidationIssue[] = [];
  if (!isPlainRecord(raw)) {
    return { migrated: raw, warnings };
  }

  const copy = deepCloneJson(raw);

  // Graceful non-fatal fallback if a document references a custom/unknown themeId
  if (isPlainRecord(copy.view) && typeof copy.view.themeId === 'string') {
    const knownThemes: readonly string[] = ALL_THEME_IDS;
    if (!knownThemes.includes(copy.view.themeId)) {
      warnings.push({
        path: 'view.themeId',
        code: 'UNKNOWN_THEME_FALLBACK',
        severity: 'warning',
        message: `未识别的主题 "${copy.view.themeId}"，已自动回退至默认主题 "parchment-fantasy"。`,
      });
      copy.view.themeId = 'parchment-fantasy' satisfies ThemeId;
    }
  }

  // Ensure layerVisibility fills any newly added LayerId defaults gracefully
  // while preserving optional natural-geography toggles when explicitly set
  if (isPlainRecord(copy.view) && isPlainRecord(copy.view.layerVisibility)) {
    const defaults = createDefaultLayerVisibility();
    const merged: LayerVisibility = { ...defaults };
    for (const [k, v] of Object.entries(copy.view.layerVisibility)) {
      if (typeof v === 'boolean') {
        (merged as Record<string, boolean>)[k] = v;
      }
    }
    for (const layerId of ALL_LAYER_IDS) {
      const candidate = copy.view.layerVisibility[layerId];
      if (typeof candidate === 'boolean') {
        merged[layerId] = candidate;
      }
    }
    for (const optLayerId of ALL_OPTIONAL_LAYER_IDS) {
      const candidate = copy.view.layerVisibility[optLayerId];
      if (typeof candidate === 'boolean') {
        merged[optLayerId] = candidate;
      }
    }
    copy.view.layerVisibility = merged;
  }

  return { migrated: copy, warnings };
}

/**
 * Validates any parsed object as a `MapDocumentV1`:
 * 1. Strips prototype-pollution keys (`__proto__`, `constructor`, `prototype`);
 * 2. Checks format & SemVer compatibility (rejects higher MAJOR, warns on higher MINOR);
 * 3. Runs pure `migrateDocument` normalization;
 * 4. Runs strict Zod validation while preserving unknown reverse-DNS `extensions`;
 * 5. Backfills `timeline` when omitted in minimal v1 documents.
 */
export function validateDocument(input: unknown): DocumentValidationResult {
  const warnings: ValidationIssue[] = [];

  const sanitized = sanitizeUnsafeObject(input);
  if (sanitized.strippedPaths.length > 0) {
    warnings.push({
      path: sanitized.strippedPaths.join(', '),
      code: 'PROTOTYPE_POLLUTION_STRIPPED',
      severity: 'warning',
      message: `检测到并已剥离潜在原型链污染键（${sanitized.strippedPaths.join(', ')}）。`,
    });
  }

  const raw = sanitized.value;
  if (!isPlainRecord(raw)) {
    return {
      ok: false,
      warnings,
      errors: [
        {
          path: '$',
          code: 'INVALID_ROOT',
          severity: 'error',
          message: '地图文件根节点必须是一个 JSON 对象。',
        },
      ],
    };
  }

  if (raw.format !== DOCUMENT_FORMAT) {
    return {
      ok: false,
      warnings,
      errors: [
        {
          path: 'format',
          code: 'INVALID_FORMAT',
          severity: 'error',
          message: `不是有效的 World Map Studio 文档：期望 format 为 "${DOCUMENT_FORMAT}"。`,
        },
      ],
    };
  }

  if (typeof raw.schemaVersion !== 'string') {
    return {
      ok: false,
      warnings,
      errors: [
        {
          path: 'schemaVersion',
          code: 'MISSING_SCHEMA_VERSION',
          severity: 'error',
          message: '缺少合法的 schemaVersion 版本字段。',
        },
      ],
    };
  }

  const semver = parseSemVer(raw.schemaVersion);
  if (!semver) {
    return {
      ok: false,
      warnings,
      errors: [
        {
          path: 'schemaVersion',
          code: 'INVALID_SCHEMA_VERSION',
          severity: 'error',
          message: `schemaVersion "${raw.schemaVersion}" 不是合法的 SemVer 语义版本号（如 1.0.0）。`,
        },
      ],
    };
  }

  if (semver.major > SUPPORTED_SCHEMA_MAJOR) {
    return {
      ok: false,
      warnings,
      errors: [
        {
          path: 'schemaVersion',
          code: 'UNSUPPORTED_MAJOR_VERSION',
          severity: 'error',
          message: `文档主版本 ${raw.schemaVersion} 高于当前应用支持的 ${SUPPORTED_SCHEMA_MAJOR}.x，已拒绝加载以防覆盖损坏数据，请升级 World Map Studio 后重试。`,
        },
      ],
    };
  }

  if (semver.major < SUPPORTED_SCHEMA_MAJOR) {
    return {
      ok: false,
      warnings,
      errors: [
        {
          path: 'schemaVersion',
          code: 'UNSUPPORTED_MAJOR_VERSION',
          severity: 'error',
          message: `文档主版本 ${raw.schemaVersion} 低于当前最低支持版本 ${SUPPORTED_SCHEMA_MAJOR}.0.0。`,
        },
      ],
    };
  }

  if (semver.minor > SUPPORTED_SCHEMA_MINOR) {
    warnings.push({
      path: 'schemaVersion',
      code: 'NEWER_MINOR_VERSION',
      severity: 'warning',
      message: `文档版本 ${raw.schemaVersion} 高于当前 ${CURRENT_SCHEMA_VERSION}，已以兼容模式打开并保留未知扩展字段；保存前请注意兼容风险。`,
    });
  }

  if (measureInlineDataUrlBytes(raw) > MAX_DOCUMENT_JSON_BYTES) {
    return {
      ok: false,
      warnings,
      errors: [
        {
          path: 'assets',
          code: 'PAYLOAD_TOO_LARGE',
          severity: 'error',
          message:
            '轻壳文档内联资源体积超过 20MB 安全上限；超清底图请使用二进制资产池与 .worldmap.zip 归档存储。',
        },
      ],
    };
  }

  const { migrated, warnings: migrationWarnings } = migrateDocument(raw);
  warnings.push(...migrationWarnings);

  const parsed = mapDocumentV1Schema.safeParse(migrated);
  if (!parsed.success) {
    return {
      ok: false,
      warnings,
      errors: formatZodIssues(parsed.error),
    };
  }

  const data = parsed.data;
  const timeline: WorldTimeline =
    (data.timeline as WorldTimeline | undefined) ??
    buildDefaultTimeline(data.overrides, data.layers, data.meta.createdAt);

  const activeValid =
    timeline.activeSnapshotId === 'base' ||
    timeline.activeSnapshotId === timeline.base.id ||
    timeline.snapshots.some((s) => s.id === timeline.activeSnapshotId);
  if (!activeValid) {
    warnings.push({
      path: 'timeline.activeSnapshotId',
      code: 'ACTIVE_SNAPSHOT_FALLBACK',
      severity: 'warning',
      message: `活跃快照 "${timeline.activeSnapshotId}" 不存在，已自动回退至 "${timeline.base.id}"。`,
    });
    timeline.activeSnapshotId = timeline.base.id;
  }

  const document: MapDocumentV1 = {
    ...(data as Omit<MapDocumentV1, 'timeline'>),
    timeline,
  };

  sanitizeReservedExtensions(document, warnings);

  return {
    ok: true,
    document,
    warnings,
  };
}

/**
 * Parses a raw JSON string into a validated `MapDocumentV1` without throwing.
 */
export function parseDocumentJson(rawText: string): DocumentValidationResult {
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    return {
      ok: false,
      warnings: [],
      errors: [
        {
          path: '$',
          code: 'EMPTY_INPUT',
          severity: 'error',
          message: '导入内容为空，请选择有效的 .wms.json 地图文件。',
        },
      ],
    };
  }

  if (rawText.length > MAX_DOCUMENT_JSON_BYTES || utf8ByteLength(rawText) > MAX_DOCUMENT_JSON_BYTES) {
    return {
      ok: false,
      warnings: [],
      errors: [
        {
          path: '$',
          code: 'PAYLOAD_TOO_LARGE',
          severity: 'error',
          message:
            '轻壳 JSON 地图文件体积超过 20MB 安全上限，已拒绝导入；含超清原图的大工程请使用 .worldmap.zip 归档。',
        },
      ],
    };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      warnings: [],
      errors: [
        {
          path: '$',
          code: 'INVALID_JSON',
          severity: 'error',
          message: `JSON 语法损坏，无法解析地图文件（${detail}）。当前画布未被修改。`,
        },
      ],
    };
  }

  return validateDocument(parsedJson);
}

/**
 * Validates an inbound `WorldMutation` (from UI, script, or postMessage host).
 */
export function validateWorldMutation(input: unknown): MutationValidationResult {
  const warnings: ValidationIssue[] = [];
  const sanitized = sanitizeUnsafeObject(input);
  if (sanitized.strippedPaths.length > 0) {
    warnings.push({
      path: sanitized.strippedPaths.join(', '),
      code: 'PROTOTYPE_POLLUTION_STRIPPED',
      severity: 'warning',
      message: `已剥离变更指令中的潜在原型链污染键（${sanitized.strippedPaths.join(', ')}）。`,
    });
  }

  const parsed = worldMutationSchema.safeParse(sanitized.value);
  if (!parsed.success) {
    return {
      ok: false,
      warnings,
      errors: formatZodIssues(parsed.error),
    };
  }

  return {
    ok: true,
    mutation: parsed.data as WorldMutation,
    warnings,
  };
}

/**
 * Validates an inbound `TransientOverlayPin`.
 */
export function validateOverlayPin(input: unknown): OverlayPinValidationResult {
  const warnings: ValidationIssue[] = [];
  const sanitized = sanitizeUnsafeObject(input);
  if (sanitized.strippedPaths.length > 0) {
    warnings.push({
      path: sanitized.strippedPaths.join(', '),
      code: 'PROTOTYPE_POLLUTION_STRIPPED',
      severity: 'warning',
      message: `已剥离临时棋子中的潜在原型链污染键（${sanitized.strippedPaths.join(', ')}）。`,
    });
  }

  const parsed = transientOverlayPinSchema.safeParse(sanitized.value);
  if (!parsed.success) {
    return {
      ok: false,
      warnings,
      errors: formatZodIssues(parsed.error),
    };
  }

  return {
    ok: true,
    pin: parsed.data as TransientOverlayPin,
    warnings,
  };
}

/**
 * Lightweight validator & prototype-pollution sanitizer for `AtlasManifest`.
 */
export function validateAtlasManifest(rawInput: unknown): AtlasManifestValidationResult {
  const warnings: ValidationIssue[] = [];
  const sanitized = sanitizeUnsafeObject(rawInput);
  if (sanitized.strippedPaths.length > 0) {
    warnings.push({
      path: sanitized.strippedPaths.join(', '),
      code: 'PROTOTYPE_POLLUTION_STRIPPED',
      severity: 'warning',
      message: `检测到并已剥离图谱清单中的潜在原型链污染键（${sanitized.strippedPaths.join(', ')}）。`,
    });
  }

  const raw = sanitized.value;
  if (!isPlainRecord(raw)) {
    return {
      ok: false,
      warnings,
      errors: [
        {
          path: '$',
          code: 'INVALID_ROOT',
          severity: 'error',
          message: '图谱清单（manifest.json）根节点必须是一个 JSON 对象。',
        },
      ],
    };
  }

  if (raw.format !== ATLAS_MANIFEST_FORMAT) {
    return {
      ok: false,
      warnings,
      errors: [
        {
          path: 'format',
          code: 'INVALID_FORMAT',
          severity: 'error',
          message: `不是有效的图谱清单：期望 format 为 "${ATLAS_MANIFEST_FORMAT}"。`,
        },
      ],
    };
  }

  if (typeof raw.schemaVersion !== 'string') {
    return {
      ok: false,
      warnings,
      errors: [
        {
          path: 'schemaVersion',
          code: 'MISSING_SCHEMA_VERSION',
          severity: 'error',
          message: '图谱清单缺少合法的 schemaVersion 版本字段。',
        },
      ],
    };
  }

  const semver = parseSemVer(raw.schemaVersion);
  if (!semver) {
    return {
      ok: false,
      warnings,
      errors: [
        {
          path: 'schemaVersion',
          code: 'INVALID_SCHEMA_VERSION',
          severity: 'error',
          message: `图谱清单 schemaVersion "${raw.schemaVersion}" 不是合法的 SemVer 版本号。`,
        },
      ],
    };
  }

  if (semver.major !== SUPPORTED_SCHEMA_MAJOR) {
    return {
      ok: false,
      warnings,
      errors: [
        {
          path: 'schemaVersion',
          code: 'UNSUPPORTED_MAJOR_VERSION',
          severity: 'error',
          message: `图谱清单主版本 ${raw.schemaVersion} 与当前支持的 ${SUPPORTED_SCHEMA_MAJOR}.x 不兼容，已拒绝加载。`,
        },
      ],
    };
  }

  if (semver.minor > SUPPORTED_SCHEMA_MINOR) {
    warnings.push({
      path: 'schemaVersion',
      code: 'NEWER_MINOR_VERSION',
      severity: 'warning',
      message: `图谱清单版本 ${raw.schemaVersion} 高于当前 ${CURRENT_SCHEMA_VERSION}，已以兼容模式读取。`,
    });
  }

  const parsed = atlasManifestSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      warnings,
      errors: formatZodIssues(parsed.error),
    };
  }

  const data = parsed.data;
  if (!Object.prototype.hasOwnProperty.call(data.nodes, data.rootNodeId)) {
    return {
      ok: false,
      warnings,
      errors: [
        {
          path: 'rootNodeId',
          code: 'MISSING_ROOT_NODE',
          severity: 'error',
          message: `图谱清单的根节点 "${data.rootNodeId}" 未在 nodes 映射中找到。`,
        },
      ],
    };
  }

  if (data.nodes[data.rootNodeId].parentNodeId !== null) {
    return {
      ok: false,
      warnings,
      errors: [
        {
          path: `nodes.${data.rootNodeId}.parentNodeId`,
          code: 'ROOT_HAS_PARENT',
          severity: 'error',
          message: `图谱根节点 "${data.rootNodeId}" 的 parentNodeId 必须为 null。`,
        },
      ],
    };
  }

  // Detect any parentNodeId cycle (e.g. A -> B -> A)
  for (const startKey of Object.keys(data.nodes)) {
    const visited = new Set<string>();
    let curr: string | null = startKey;
    while (curr !== null && Object.prototype.hasOwnProperty.call(data.nodes, curr)) {
      if (visited.has(curr)) {
        return {
          ok: false,
          warnings,
          errors: [
            {
              path: `nodes.${curr}.parentNodeId`,
              code: 'CYCLIC_PARENT_NODE',
              severity: 'error',
              message: `图谱清单存在循环父子引用（涉及节点 "${curr}"），已拒绝加载。`,
            },
          ],
        };
      }
      visited.add(curr);
      curr = data.nodes[curr].parentNodeId;
    }
  }

  let activeNodeId = data.activeNodeId;
  if (!Object.prototype.hasOwnProperty.call(data.nodes, activeNodeId)) {
    warnings.push({
      path: 'activeNodeId',
      code: 'ACTIVE_NODE_FALLBACK',
      severity: 'warning',
      message: `活跃节点 "${activeNodeId}" 不存在，已自动回退至根节点 "${data.rootNodeId}"。`,
    });
    activeNodeId = data.rootNodeId;
  }

  for (const [key, stub] of Object.entries(data.nodes)) {
    if (stub.nodeId !== key) {
      warnings.push({
        path: `nodes.${key}.nodeId`,
        code: 'NODE_KEY_MISMATCH',
        severity: 'warning',
        message: `节点键名 "${key}" 与 nodeId "${stub.nodeId}" 不一致。`,
      });
    }
    if (
      stub.parentNodeId !== null &&
      !Object.prototype.hasOwnProperty.call(data.nodes, stub.parentNodeId)
    ) {
      warnings.push({
        path: `nodes.${key}.parentNodeId`,
        code: 'DANGLING_PARENT_NODE',
        severity: 'warning',
        message: `节点 "${key}" 引用了不存在的父节点 "${stub.parentNodeId}"。`,
      });
    }
  }

  const manifest: AtlasManifest = {
    ...(data as Omit<AtlasManifest, 'schemaVersion' | 'activeNodeId'>),
    schemaVersion: data.schemaVersion as AtlasManifest['schemaVersion'],
    activeNodeId,
  };

  return {
    ok: true,
    manifest,
    warnings,
  };
}

/**
 * Parses raw JSON text into a validated `AtlasManifest` without throwing.
 */
export function parseAtlasManifestJson(rawText: string): AtlasManifestValidationResult {
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    return {
      ok: false,
      warnings: [],
      errors: [
        {
          path: '$',
          code: 'EMPTY_INPUT',
          severity: 'error',
          message: '图谱清单内容为空。',
        },
      ],
    };
  }

  if (rawText.length > MAX_DOCUMENT_JSON_BYTES || utf8ByteLength(rawText) > MAX_DOCUMENT_JSON_BYTES) {
    return {
      ok: false,
      warnings: [],
      errors: [
        {
          path: '$',
          code: 'PAYLOAD_TOO_LARGE',
          severity: 'error',
          message: '图谱清单体积超过 20MB 安全上限，已拒绝解析。',
        },
      ],
    };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      warnings: [],
      errors: [
        {
          path: '$',
          code: 'INVALID_JSON',
          severity: 'error',
          message: `图谱清单 JSON 语法损坏（${detail}）。`,
        },
      ],
    };
  }

  return validateAtlasManifest(parsedJson);
}

/* -------------------------------------------------------------------------- */
/* 5. Canonicalization, Serialization & Empty Document Factory                */
/* -------------------------------------------------------------------------- */

function sortObjectKeysDeep<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => sortObjectKeysDeep(item)) as T;
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    const keys = Object.keys(value).sort(compareCodeUnits);
    for (const key of keys) {
      const child = value[key];
      if (child === undefined) {
        continue;
      }
      out[key] = sortObjectKeysDeep(child);
    }
    return out as T;
  }
  return value;
}

function sortById<T extends { id: string }>(items: readonly T[]): T[] {
  return [...items].sort((a, b) => compareCodeUnits(a.id, b.id));
}

function canonicalizeLayers(layers: MapDocumentV1['layers']): MapDocumentV1['layers'] {
  return {
    regions: sortById(layers.regions),
    realms: sortById(layers.realms),
    ...(layers.provinces !== undefined ? { provinces: sortById(layers.provinces) } : {}),
    settlements: sortById(layers.settlements),
    routes: sortById(layers.routes),
    annotations: sortById(layers.annotations),
  };
}

/**
 * Returns a deterministically ordered deep clone of a `MapDocumentV1` suitable for
 * round-trip equality assertions and clean Git diffs.
 */
export function canonicalizeDocument(doc: MapDocumentV1): MapDocumentV1 {
  const cloned = deepCloneJson(doc);
  cloned.layers = canonicalizeLayers(cloned.layers);
  if (Array.isArray(cloned.zLayers)) {
    cloned.zLayers = cloned.zLayers.map((zLayer) => ({
      ...zLayer,
      ...(zLayer.annotations ? { annotations: sortById(zLayer.annotations) } : {}),
      ...(zLayer.settlements ? { settlements: sortById(zLayer.settlements) } : {}),
      ...(zLayer.routes ? { routes: sortById(zLayer.routes) } : {}),
    }));
  }
  if (Array.isArray(cloned.verticalPortals)) {
    cloned.verticalPortals = sortById(cloned.verticalPortals);
  }
  cloned.extensionsUsed = Array.from(new Set(cloned.extensionsUsed)).sort(
    compareCodeUnits,
  );
  cloned.timeline = {
    ...cloned.timeline,
    base: {
      ...cloned.timeline.base,
      state: {
        ...cloned.timeline.base.state,
        layers: canonicalizeLayers(cloned.timeline.base.state.layers),
      },
    },
    snapshots: cloned.timeline.snapshots.map((snap) => ({
      ...snap,
      state: {
        ...snap.state,
        layers: canonicalizeLayers(snap.state.layers),
      },
    })),
  };
  return sortObjectKeysDeep(cloned);
}

/**
 * Serializes a `MapDocumentV1` to UTF-8 JSON (2-space indented canonical form by default).
 */
export function serializeDocument(
  doc: MapDocumentV1,
  options?: { minified?: boolean; canonical?: boolean },
): string {
  const canonical = options?.canonical !== false;
  const payload = canonical ? canonicalizeDocument(doc) : doc;
  return options?.minified
    ? JSON.stringify(payload)
    : JSON.stringify(payload, null, 2);
}

/**
 * Creates a clean, valid minimal `MapDocumentV1` for testing, initialization, or engine bootstrapping.
 */
export function createEmptyDocument(options?: {
  id?: string;
  title?: string;
  seed?: string;
  themeId?: ThemeId;
  timestamp?: string;
}): MapDocumentV1 {
  const now = options?.timestamp ?? '2026-01-01T00:00:00Z';
  const coordinateSystem = createDefaultCoordinateSystem();
  const overrides = createEmptyOverrides();
  const layers = createEmptyLayers();

  return {
    format: DOCUMENT_FORMAT,
    schemaVersion: CURRENT_SCHEMA_VERSION,
    meta: {
      id: options?.id ?? 'map_default',
      title: options?.title ?? '未命名世界',
      description: '',
      author: '',
      tags: [],
      license: 'CC-BY-4.0',
      createdAt: now,
      updatedAt: now,
      appVersion: '0.1.0',
    },
    coordinateSystem,
    generator: {
      engine: 'wms-core',
      engineVersion: '1.0.0',
      seed: options?.seed ?? 'avalon-42',
      params: createDefaultGeneratorParams(),
    },
    overrides,
    view: {
      themeId: options?.themeId ?? 'parchment-fantasy',
      layerVisibility: createDefaultLayerVisibility(),
      viewport: {
        center: [coordinateSystem.width / 2, coordinateSystem.height / 2],
        zoom: 1,
      },
    },
    layers,
    timeline: buildDefaultTimeline(overrides, layers, now),
    assets: {},
    extensionsUsed: [],
    extensions: {},
  };
}
