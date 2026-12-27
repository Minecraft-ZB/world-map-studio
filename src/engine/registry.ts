import { INTERIOR_FLOORPLAN_PLUGIN } from '../generators/interiorPlanGenerator';
import type { CityPlan } from '../schema/cityPlan';
import type { CitySurvey } from './atlas/citySurvey';
import { ATLAS_WINDOW, generateWindow, type Survey } from './atlas/window';
/**
 * World Map Studio — Pluggable Map Generator Plugin Registry (`src/engine/registry.ts`)
 *
 * Pure TypeScript, zero React / DOM / browser dependencies.
 * Registers built-in generators:
 * - `'procedural-world'` : Standard multi-biome world generator
 * - `'blank-ocean'`      : Hand-sculpting blank ocean canvas (0 realms/towns/rivers)
 * - `'image-backdrop'`   : Clean tracing-overlay canvas anchored to a user backdrop image
 * - `'child-skeleton'`   : Drill-down child map skeleton inheriting parent boundary anchors
 */

import {
  createDefaultBuildingZLayers,
  createDefaultWorldZLayers,
  getDefaultMetersPerUnit,
  type BackdropImageConfig,
  type BoundaryAnchor,
  type EraPresetId,
  type MapNodeParentAnchorRef,
  type MapScaleKind,
  type ZLayerKind,
} from '../schema/atlas';
import type { CityBlueprintSpec, CityLandmarkCategory } from '../schema/engine-contract';
import {
  DEFAULT_COORDINATE_HEIGHT,
  DEFAULT_COORDINATE_WIDTH,
  createDefaultGeneratorParams,
  type AnnotationEntity,
  type GeneratorParams,
  type BiomeId,
  type MapDocumentV1,
  type RegionEntity,
  type RouteEntity,
  type SettlementEntity,
  type SettlementKind,
  type ThemeId,
  type Vec2,
} from '../schema/types';
import { SETTLEMENT_STREET_PLUGIN } from '../generators/settlementStreetGenerator';
import { generateDocument, getOrBuildMesh } from './generator';
import { clamp, clamp01 } from './geometry';
import { buildAirLaneArc } from './pathfinding';
import { createPrng } from './prng';
import { deepClone } from './utils';

export interface ChildTerrainContext {
  elevation: number;
  elevationMeters: number;
  biome: BiomeId;
  temperature: number;
  moisture: number;
  roughness?: number;
  coastDirection?: 'north' | 'east' | 'south' | 'west';
  seaEdge?: 'north' | 'east' | 'south' | 'west';
  riverDirection?: 'north' | 'east' | 'south' | 'west';
}

export interface MapGeneratorContext {
  interiorCategory?: CityLandmarkCategory;
  terrainContext?: ChildTerrainContext;
  cityPlan?: CityPlan;
  atlasWindow?: Survey;
  survey?: CitySurvey;
  seed: string;
  title?: string;
  themeId?: ThemeId;
  scaleKind?: MapScaleKind;
  metersPerUnit?: number;
  params?: Partial<GeneratorParams>;
  backdrop?: BackdropImageConfig | null;
  boundaryAnchors?: BoundaryAnchor[];
  parentNodeId?: string | null;
  parentAnchorRef?: MapNodeParentAnchorRef;
  nodeId?: string;
  worldKey?: string;
  atlasId?: string;
  childBounds?: { width: number; height: number };
  /** Parent settlement kind used by `'settlement-street'` to choose walled_city / port_city / rural_village. */
  settlementKind?: SettlementKind;
  /** Optional parent world era preset (e.g. `'fantasy' | 'steam' | 'modern' | 'mixed'`) controlling vertical link style & city details. */
  eraPreset?: EraPresetId;
  /** Optional multi-tier city blueprint controlling vertical tiers, RPG landmarks, and named streets. */
  cityBlueprint?: CityBlueprintSpec;
}

export interface MapGeneratorPlugin {
  readonly id: string;
  readonly label: string;
  readonly supportedScales: readonly MapScaleKind[];
  readonly supportedZKinds: readonly ZLayerKind[];
  readonly defaultParams: Partial<GeneratorParams>;
  generate(ctx: MapGeneratorContext): MapDocumentV1;
}

const generatorRegistry = new Map<string, MapGeneratorPlugin>();

export function registerMapGenerator(plugin: MapGeneratorPlugin): void {
  const id = plugin.id.trim();
  if (id.length === 0) {
    throw new Error('MapGeneratorPlugin id must be a non-empty string.');
  }
  generatorRegistry.set(id, plugin);
}

export function getMapGenerator(id: string): MapGeneratorPlugin | undefined {
  return generatorRegistry.get(id);
}

export function hasMapGenerator(id: string): boolean {
  return generatorRegistry.has(id);
}

export function listMapGenerators(): MapGeneratorPlugin[] {
  return Array.from(generatorRegistry.values());
}

/* -------------------------------------------------------------------------- */
/* Internal Helpers for Built-In Generator Plugins                            */
/* -------------------------------------------------------------------------- */

function applyScaleAndZLayers(
  doc: MapDocumentV1,
  scaleKind: MapScaleKind,
  metersPerUnitOverride?: number,
  childBounds?: { width: number; height: number },
): void {
  const width = Math.max(
    100,
    Math.round(childBounds?.width ?? doc.coordinateSystem.width ?? DEFAULT_COORDINATE_WIDTH),
  );
  const height = Math.max(
    100,
    Math.round(childBounds?.height ?? doc.coordinateSystem.height ?? DEFAULT_COORDINATE_HEIGHT),
  );
  const metersPerUnit = Math.max(
    1e-4,
    metersPerUnitOverride ?? getDefaultMetersPerUnit(scaleKind),
  );

  doc.scaleKind = scaleKind;
  doc.coordinateSystem.width = width;
  doc.coordinateSystem.height = height;
  doc.coordinateSystem.scale =
    metersPerUnit < 500
      ? {
          units: 'm',
          unitsPerLogicalUnit: Math.max(1e-4, metersPerUnit),
        }
      : {
          units: 'km',
          unitsPerLogicalUnit: Math.max(1e-6, metersPerUnit / 1000),
        };
  doc.view.viewport = {
    center: [width * 0.5, height * 0.5],
    zoom: 1,
  };

  const isBuildingScale = scaleKind === 'manor' || scaleKind === 'interior';
  doc.zLayers = isBuildingScale
    ? createDefaultBuildingZLayers()
    : createDefaultWorldZLayers();
  doc.view.activeZLayerId = isBuildingScale ? 'floor-1f' : 'surface';
}

function attachAtlasExtension(
  doc: MapDocumentV1,
  ctx: MapGeneratorContext,
  anchors: readonly BoundaryAnchor[] | undefined,
): void {
  const hasAtlasMeta =
    ctx.atlasId !== undefined ||
    ctx.nodeId !== undefined ||
    ctx.worldKey !== undefined ||
    ctx.parentNodeId !== undefined ||
    ctx.parentAnchorRef !== undefined ||
    (anchors !== undefined && anchors.length > 0);

  if (!hasAtlasMeta) return;

  const existing = (doc.extensions['wms.atlas'] ?? {}) as Record<string, unknown>;
  const nextAtlasExt: Record<string, unknown> = { ...existing };
  if (ctx.atlasId !== undefined) nextAtlasExt.atlasId = ctx.atlasId;
  if (ctx.nodeId !== undefined) nextAtlasExt.nodeId = ctx.nodeId;
  if (ctx.worldKey !== undefined) nextAtlasExt.worldKey = ctx.worldKey;
  if (ctx.parentNodeId !== undefined) nextAtlasExt.parentNodeId = ctx.parentNodeId;
  if (ctx.parentAnchorRef !== undefined) {
    nextAtlasExt.parentAnchorRef = deepClone(ctx.parentAnchorRef);
  }
  if (anchors && anchors.length > 0) {
    nextAtlasExt.boundaryAnchors = deepClone(anchors);
  }
  doc.extensions['wms.atlas'] = nextAtlasExt;

  if (!doc.extensionsUsed.includes('wms.atlas')) {
    doc.extensionsUsed = [...doc.extensionsUsed, 'wms.atlas'].sort((a, b) =>
      a.localeCompare(b),
    );
  }
}

function syncBaseTimelineSnapshot(doc: MapDocumentV1): void {
  doc.timeline.base.state = {
    overrides: deepClone(doc.overrides),
    layers: deepClone(doc.layers),
  };
}

function carveCoastalEdgeWater(
  doc: MapDocumentV1,
  seaEdges: ReadonlySet<BoundaryAnchor['edge']>,
): void {
  if (seaEdges.size === 0) return;

  const { width, height } = doc.coordinateSystem;
  const mesh = getOrBuildMesh(
    width,
    height,
    doc.generator.params.cellCount,
    doc.generator.seed,
  );
  const stripDepthRatio = 0.14;

  for (let i = 0; i < mesh.cellCount; i++) {
    const x = mesh.points[i * 2];
    const y = mesh.points[i * 2 + 1];
    const nx = x / width;
    const ny = y / height;

    let waterWeight = 0;
    if (seaEdges.has('north') && ny < stripDepthRatio) {
      waterWeight = Math.max(waterWeight, 1 - ny / stripDepthRatio);
    }
    if (seaEdges.has('south') && ny > 1 - stripDepthRatio) {
      waterWeight = Math.max(waterWeight, 1 - (1 - ny) / stripDepthRatio);
    }
    if (seaEdges.has('west') && nx < stripDepthRatio) {
      waterWeight = Math.max(waterWeight, 1 - nx / stripDepthRatio);
    }
    if (seaEdges.has('east') && nx > 1 - stripDepthRatio) {
      waterWeight = Math.max(waterWeight, 1 - (1 - nx) / stripDepthRatio);
    }

    if (waterWeight > 0.15) {
      doc.overrides.cells[String(i)] = {
        elevation: clamp01(0.32 - waterWeight * 0.22),
      };
    } else {
      doc.overrides.cells[String(i)] = {
        elevation: 0.56,
      };
    }
  }
}

function buildCurvedSkeletonWaypoints(
  fromPos: Vec2,
  toPos: Vec2,
  width: number,
  height: number,
  bendSign: number,
): Vec2[] {
  const dx = toPos[0] - fromPos[0];
  const dy = toPos[1] - fromPos[1];
  const len = Math.hypot(dx, dy);
  if (len < 10) {
    return [
      [fromPos[0], fromPos[1]],
      [toPos[0], toPos[1]],
    ];
  }

  const perpX = (-dy / len) * bendSign;
  const perpY = (dx / len) * bendSign;
  const offset = Math.min(len * 0.1, 42);

  const p1: Vec2 = [
    clamp(fromPos[0] + dx * 0.35 + perpX * offset, 4, width - 4),
    clamp(fromPos[1] + dy * 0.35 + perpY * offset, 4, height - 4),
  ];
  const p2: Vec2 = [
    clamp(fromPos[0] + dx * 0.7 - perpX * offset * 0.5, 4, width - 4),
    clamp(fromPos[1] + dy * 0.7 - perpY * offset * 0.5, 4, height - 4),
  ];

  return [
    [fromPos[0], fromPos[1]],
    p1,
    p2,
    [toPos[0], toPos[1]],
  ];
}

/* -------------------------------------------------------------------------- */
/* Built-In Plugins                                                           */
/* -------------------------------------------------------------------------- */

const PROCEDURAL_WORLD_PLUGIN: MapGeneratorPlugin = {
  id: 'procedural-world',
  label: '程序化世界生成',
  supportedScales: ['world', 'region'],
  supportedZKinds: ['surface', 'bathymetry', 'subterranean', 'sky'],
  defaultParams: createDefaultGeneratorParams(),
  generate(ctx: MapGeneratorContext): MapDocumentV1 {
    const scaleKind = ctx.scaleKind ?? 'world';
    const doc = generateDocument(
      ctx.seed,
      { ...this.defaultParams, ...ctx.params },
      { title: ctx.title, themeId: ctx.themeId },
    );
    applyScaleAndZLayers(doc, scaleKind, ctx.metersPerUnit, ctx.childBounds);
    if (ctx.backdrop !== undefined) {
      doc.view.backdrop = ctx.backdrop ? deepClone(ctx.backdrop) : null;
    }
    attachAtlasExtension(doc, ctx, ctx.boundaryAnchors);
    syncBaseTimelineSnapshot(doc);
    return doc;
  },
};

const BLANK_OCEAN_PLUGIN: MapGeneratorPlugin = {
  id: 'blank-ocean',
  label: '空白海洋手绘',
  supportedScales: ['world', 'region'],
  supportedZKinds: ['surface', 'bathymetry', 'subterranean', 'sky'],
  defaultParams: {
    ...createDefaultGeneratorParams(),
    template: 'blank-ocean',
    realmCount: 0,
    settlementDensity: 0,
  },
  generate(ctx: MapGeneratorContext): MapDocumentV1 {
    const scaleKind = ctx.scaleKind ?? 'world';
    const doc = generateDocument(
      ctx.seed,
      {
        ...this.defaultParams,
        ...ctx.params,
        template: 'blank-ocean',
        realmCount: 0,
        settlementDensity: 0,
      },
      { title: ctx.title ?? '空白海域·手绘画布', themeId: ctx.themeId },
    );
    applyScaleAndZLayers(doc, scaleKind, ctx.metersPerUnit, ctx.childBounds);
    if (ctx.backdrop !== undefined) {
      doc.view.backdrop = ctx.backdrop ? deepClone(ctx.backdrop) : null;
    }
    attachAtlasExtension(doc, ctx, ctx.boundaryAnchors);
    syncBaseTimelineSnapshot(doc);
    return doc;
  },
};

const IMAGE_BACKDROP_PLUGIN: MapGeneratorPlugin = {
  id: 'image-backdrop',
  label: '底图原画画布',
  supportedScales: ['world', 'region', 'settlement', 'district', 'manor', 'interior'],
  supportedZKinds: ['surface', 'bathymetry', 'subterranean', 'sky', 'floor'],
  defaultParams: {
    template: 'blank-ocean',
    cellCount: 400,
    seaLevel: 0.45,
    roughness: 0.2,
    moisture: 0.5,
    realmCount: 0,
    settlementDensity: 0,
  },
  generate(ctx: MapGeneratorContext): MapDocumentV1 {
    const scaleKind = ctx.scaleKind ?? 'settlement';
    const doc = generateDocument(
      ctx.seed,
      {
        ...this.defaultParams,
        ...ctx.params,
        template: 'blank-ocean',
        realmCount: 0,
        settlementDensity: 0,
      },
      {
        title: ctx.title ?? '原画底图空间',
        themeId: ctx.themeId ?? 'tracing-overlay',
      },
    );
    applyScaleAndZLayers(doc, scaleKind, ctx.metersPerUnit, ctx.childBounds);
    doc.view.backdrop = ctx.backdrop ? deepClone(ctx.backdrop) : null;
    if (scaleKind === 'interior' || scaleKind === 'manor') {
      doc.view.layerVisibility.grid = true;
    }
    attachAtlasExtension(doc, ctx, ctx.boundaryAnchors);
    syncBaseTimelineSnapshot(doc);
    return doc;
  },
};

const CHILD_SKELETON_PLUGIN: MapGeneratorPlugin = {
  id: 'child-skeleton',
  label: '子图空间骨架',
  supportedScales: ['region', 'settlement', 'district', 'manor', 'interior'],
  supportedZKinds: ['surface', 'floor', 'subterranean', 'sky', 'bathymetry'],
  defaultParams: {
    template: 'single-continent',
    cellCount: 600,
    seaLevel: 0,
    roughness: 0.22,
    moisture: 0.5,
    realmCount: 0,
    settlementDensity: 0,
  },
  generate(ctx: MapGeneratorContext): MapDocumentV1 {
    const scaleKind = ctx.scaleKind ?? 'settlement';
    const anchors = ctx.boundaryAnchors ?? [];
    const seaEdges = new Set<BoundaryAnchor['edge']>();
    for (const anchor of anchors) {
      if (anchor.kind === 'coastline' || anchor.kind === 'sea_lane') {
        seaEdges.add(anchor.edge);
      }
    }

    const hasCoast = seaEdges.size > 0;
    const doc = generateDocument(
      ctx.seed,
      {
        ...this.defaultParams,
        ...ctx.params,
        seaLevel: hasCoast ? 0.35 : 0,
        realmCount: 0,
        settlementDensity: 0,
      },
      {
        title: ctx.title ?? '内部空间详图',
        themeId: ctx.themeId ?? (ctx.backdrop ? 'tracing-overlay' : 'parchment-fantasy'),
      },
    );

    applyScaleAndZLayers(doc, scaleKind, ctx.metersPerUnit, ctx.childBounds);

    const { width, height } = doc.coordinateSystem;
    const center: Vec2 = [width * 0.5, height * 0.5];

    if (hasCoast) {
      carveCoastalEdgeWater(doc, seaEdges);
    }

    if (ctx.backdrop) {
      doc.view.backdrop = deepClone(ctx.backdrop);
    }

    const isInterior = scaleKind === 'interior' || scaleKind === 'manor';
    if (isInterior) {
      doc.view.layerVisibility.grid = true;
    }

    const settlements: SettlementEntity[] = [];
    const routes: RouteEntity[] = [];
    const regions: RegionEntity[] = [];
    const annotations: AnnotationEntity[] = [];

    const hubId = 'hub_center';
    const hubTitle = ctx.title?.trim() || (isInterior ? '主厅中枢' : '中心广场');

    if (isInterior) {
      annotations.push({
        id: 'ann_hub_center',
        kind: 'label',
        text: hubTitle,
        position: [center[0], center[1]],
        source: 'generated',
      });
    } else {
      settlements.push({
        id: hubId,
        name: hubTitle,
        kind: scaleKind === 'region' ? 'city' : 'landmark',
        status: 'thriving',
        position: [center[0], center[1]],
        realmId: null,
        importance: 4,
        source: 'generated',
      });
    }

    const skelRng = createPrng(ctx.seed).fork('child-skeleton');

    for (let i = 0; i < anchors.length; i++) {
      const anchor = anchors[i];
      const bendSign = skelRng.chance(0.5) ? 1 : -1;

      if (anchor.kind === 'road' || anchor.kind === 'railway') {
        const waypoints = buildCurvedSkeletonWaypoints(
          anchor.position,
          center,
          width,
          height,
          bendSign,
        );
        routes.push({
          id: `skel_route_${i}`,
          name: anchor.label,
          kind: anchor.kind,
          status: 'active',
          fromId: null,
          toId: isInterior ? null : hubId,
          waypoints,
          source: 'generated',
        });
      } else if (anchor.kind === 'sea_lane') {
        // Connect sea edge to a coastal harbor dock ~20% inward toward center
        const dockPos: Vec2 = [
          clamp(anchor.position[0] + (center[0] - anchor.position[0]) * 0.22, 24, width - 24),
          clamp(anchor.position[1] + (center[1] - anchor.position[1]) * 0.22, 24, height - 24),
        ];
        const dockId = `skel_dock_${i}`;
        settlements.push({
          id: dockId,
          name: anchor.targetName ? `${anchor.targetName}方向码头` : '外港码头',
          kind: 'port',
          status: 'thriving',
          position: dockPos,
          realmId: null,
          importance: 3,
          source: 'generated',
        });
        routes.push({
          id: `skel_sea_${i}`,
          name: anchor.label,
          kind: 'sea_lane',
          status: 'active',
          fromId: null,
          toId: dockId,
          waypoints: [
            [anchor.position[0], anchor.position[1]],
            dockPos,
          ],
          source: 'generated',
        });
        if (!isInterior) {
          routes.push({
            id: `skel_dock_road_${i}`,
            name: '港区连道',
            kind: 'road',
            status: 'active',
            fromId: dockId,
            toId: hubId,
            waypoints: buildCurvedSkeletonWaypoints(
              dockPos,
              center,
              width,
              height,
              bendSign,
            ),
            source: 'generated',
          });
        }
      } else if (anchor.kind === 'air_lane') {
        routes.push({
          id: `skel_air_${i}`,
          name: anchor.label,
          kind: 'air_lane',
          status: 'active',
          fromId: null,
          toId: isInterior ? null : hubId,
          waypoints: buildAirLaneArc(anchor.position, center, { width, height }),
          source: 'generated',
        });
      } else if (anchor.kind === 'river') {
        const inward: Vec2 = [
          clamp(anchor.position[0] + (center[0] - anchor.position[0]) * 0.45, 16, width - 16),
          clamp(anchor.position[1] + (center[1] - anchor.position[1]) * 0.45, 16, height - 16),
        ];
        regions.push({
          id: `skel_river_${i}`,
          name: anchor.targetName ?? '入城水道',
          kind: 'sea',
          labelAnchor: [
            (anchor.position[0] + inward[0]) * 0.5,
            (anchor.position[1] + inward[1]) * 0.5,
          ],
          geometry: {
            type: 'LineString',
            coordinates: buildCurvedSkeletonWaypoints(
              anchor.position,
              inward,
              width,
              height,
              bendSign,
            ),
          },
          source: 'generated',
        });
      } else if (anchor.kind === 'coastline') {
        const shorePos: Vec2 = [
          clamp(anchor.position[0] + (center[0] - anchor.position[0]) * 0.18, 24, width - 24),
          clamp(anchor.position[1] + (center[1] - anchor.position[1]) * 0.18, 24, height - 24),
        ];
        annotations.push({
          id: `skel_coast_${i}`,
          kind: 'pin',
          text: anchor.label,
          position: shorePos,
          source: 'generated',
        });
      }
    }

    doc.layers = {
      regions,
      realms: [],
      settlements,
      routes,
      annotations,
    };

    attachAtlasExtension(doc, ctx, anchors);
    syncBaseTimelineSnapshot(doc);
    return doc;
  },
};

// Register built-in plugins on module initialization
registerMapGenerator(PROCEDURAL_WORLD_PLUGIN);
registerMapGenerator(BLANK_OCEAN_PLUGIN);
registerMapGenerator(IMAGE_BACKDROP_PLUGIN);
registerMapGenerator(CHILD_SKELETON_PLUGIN);
registerMapGenerator(SETTLEMENT_STREET_PLUGIN);
registerMapGenerator(INTERIOR_FLOORPLAN_PLUGIN);

registerMapGenerator({
  id:ATLAS_WINDOW,label:'上级地图实地截取',supportedScales:['region','district'],
  supportedZKinds:['surface','sky','floor','subterranean','bathymetry'],defaultParams:{},
  generate(ctx){
    if(!ctx.atlasWindow)throw new Error('区域详图和街区详图需要上一级地图');
    return generateWindow(ctx.atlasWindow);
  },
});
