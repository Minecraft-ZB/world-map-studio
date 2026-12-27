import { normalizedElevationToMeters } from './elevationScale';
import type { ChildTerrainContext } from './registry';
import { ALL_CITY_LANDMARK_CATEGORIES } from '../schema/engine-contract';
import { planCity, uncertainLayout } from '../generators/city/cityPlan';
import type { CityPlan } from '../schema/cityPlan';
import { CHANNEL_KEY,features } from './atlas/features';
import { ATLAS_WINDOW, finishCity, surveyParent } from './atlas/window';
import { getWindow } from './atlas/terrain';
import { metroSeed, metroScale } from './metro';
/**
 * World Map Studio — Infinite Lazy-Generated Recursive Atlas Tree & Boundary Anchor Projection
 * (`src/engine/atlasTree.ts`)
 *
 * Pure TypeScript, zero React / DOM / browser dependencies.
 * Zero modifications to `src/bridge/**`: consumes `mapDocumentToBaseMap` read-only and
 * populates Contract #56 ④ optional `geometry` slots (`backdropImage`, `bathymetry`, `stylePreset`).
 */

import { mapDocumentToBaseMap } from '../bridge/converter';
import type { BaseMapDocument } from '../bridge/map-bridge-contract';
import {
  ATLAS_MANIFEST_FORMAT,
  PREMISES_METERS_PER_UNIT,
  getDefaultMetersPerUnit,
  type AtlasManifest,
  type BackdropImageConfig,
  type BoundaryAnchor,
  type BoundaryAnchorEdge,
  type BoundaryAnchorKind,
  type MapNodeParentAnchorRef,
  type MapNodeStub,
  type MapScaleKind,
} from '../schema/atlas';
import type { CityBlueprintSpec, RenderScene } from '../schema/engine-contract';
import {
  CUSTOM_GEOGRAPHY_EXTENSION_KEY,
  DEFAULT_COORDINATE_HEIGHT,
  DEFAULT_COORDINATE_WIDTH,
  type BBox,
  type CustomGeographyExtension,
  type GeneratorParams,
  type MapDocumentV1,
  type RouteEntity,
  type SettlementKind,
  type ThemeId,
  type Vec2,
} from '../schema/types';
import {
  SETTLEMENT_STREET_GENERATOR_ID,
  getSettlementMetersPerUnit,
} from '../generators/settlementStreetGenerator';
import {
  CITY_BLUEPRINT_EXTENSION_KEY,
  STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY,
  STREET_LAYOUT_EXTENSION_KEY,
  buildRenderScene,
} from './generator';
import {
  clamp,
  clamp01,
  dist,
  distanceToPolyline,
  scaleUnitToMeters,
} from './geometry';
import { cyrb128 } from './prng';
import { getMapGenerator } from './registry';
import { deepClone } from './utils';

/* -------------------------------------------------------------------------- */
/* 1. Public Option & Result Types                                            */
/* -------------------------------------------------------------------------- */

export interface CreateAtlasManifestOptions {
  atlasId?: string;
  title?: string;
  rootNodeId?: string;
  worldKey?: string;
  generatorId?: string;
}

export interface EnsureNodeStubOptions {
  nodeId?: string;
  worldKey?: string;
  title?: string;
  scaleKind?: MapScaleKind;
  metersPerUnit?: number;
  seed?: string;
  generatorId?: string;
}

export interface EnsureNodeStubResult {
  manifest: AtlasManifest;
  stub: MapNodeStub;
  created: boolean;
}

export type MaterializeTargetInput =
  | MapNodeStub
  | string
  | {
      parentNodeId?: string;
      anchorRef: MapNodeParentAnchorRef;
      nodeId?: string;
      worldKey?: string;
      title?: string;
      themeId?: ThemeId;
      scaleKind?: MapScaleKind;
      metersPerUnit?: number;
      seed?: string;
      generatorId?: string;
      backdrop?: BackdropImageConfig | null;
      settlementKind?: SettlementKind;
      cityBlueprint?: CityBlueprintSpec;
    };

export interface MaterializeChildNodeOptions {
  cityPlan?: CityPlan;
  generatorId?: string;
  title?: string;
  themeId?: ThemeId;
  scaleKind?: MapScaleKind;
  metersPerUnit?: number;
  backdrop?: BackdropImageConfig | null;
  params?: Partial<GeneratorParams>;
  childBounds?: { width: number; height: number };
  settlementKind?: SettlementKind;
  cityBlueprint?: CityBlueprintSpec;
  /** Whether to update `manifest.activeNodeId` to the newly materialized node (default true). */
  activate?: boolean;
}

export interface MaterializeChildNodeResult {
  manifest: AtlasManifest;
  node: MapNodeStub;
  document: MapDocumentV1;
  boundaryAnchors: BoundaryAnchor[];
}

export interface RefreshChildNodeBoundaryAnchorsResult {
  manifest: AtlasManifest;
  node: MapNodeStub;
  document: MapDocumentV1;
  boundaryAnchors: BoundaryAnchor[];
  changed: boolean;
  preservedEdits?: boolean;
}

export interface ExportAtlasBaseMapsOptions {
  originTick?: number;
  scenesByNodeId?: Record<string, RenderScene> | ReadonlyMap<string, RenderScene>;
  resolveBackdropUrl?: (
    backdrop: BackdropImageConfig,
    node: MapNodeStub,
    doc: MapDocumentV1,
  ) => string | undefined;
}

/* -------------------------------------------------------------------------- */
/* 2. Internal Helpers                                                        */
/* -------------------------------------------------------------------------- */

function inferMetersPerUnitFromDoc(doc: MapDocumentV1): number {
  const { units, unitsPerLogicalUnit } = doc.coordinateSystem.scale;
  if (Number.isFinite(unitsPerLogicalUnit) && unitsPerLogicalUnit > 0) {
    return unitsPerLogicalUnit * scaleUnitToMeters(units);
  }
  return getDefaultMetersPerUnit(doc.scaleKind ?? 'world');
}

function inferChildScaleKind(
  parentScale: MapScaleKind,
  anchorLayer: MapNodeParentAnchorRef['layer'],
): MapScaleKind {
  switch (parentScale) {
    case 'world':
      return anchorLayer === 'regions' || anchorLayer === 'realms'
        ? 'region'
        : 'settlement';
    case 'region':
      return 'settlement';
    case 'settlement':
      return 'district';
    case 'district':
      return 'manor';
    case 'manor':
    case 'interior':
      return 'interior';
  }
}

function shortDeterministicHash(input: string): string {
  const [h0, h1] = cyrb128(input);
  return `${h0.toString(36).slice(0, 4)}${h1.toString(36).slice(0, 4)}`;
}

/** Revision excludes view state. Panning, changing floors and reopening an
 * archive must not reset a child map. Changed geometry is refreshed as a
 * whole only if the child is still the original generated sheet. */
export function geographyRevision(doc:MapDocumentV1):string {
  // Archive writers sort entity arrays and keys, but path vertex order matters.
  // A local plan already propagates its own geometry. Its overview symbols
  // must never invalidate and reroll an unrelated neighbouring city.
  const sorted=<T extends {id:string}>(list:readonly T[]=[])=>list.filter(v=>
    !('extensions' in v&&(v.extensions as MapDocumentV1['extensions']|undefined)?.['wms.planRef']))
    .sort((a,b)=>a.id.localeCompare(b.id));
  const {layers,coordinateSystem:c}=doc;
  const snapshot=[doc.generator.seed,doc.generator.params,c.scale,c.width,c.height,doc.view.eraPreset,
    getWindow(doc)?.parentRevision,sorted(layers.settlements),sorted(layers.routes),sorted(layers.annotations),
    sorted(layers.regions),sorted(layers.realms),sorted(layers.provinces),doc.overrides,sorted(doc.verticalPortals),
    doc.zLayers?.map(z=>[z.id,sorted(z.settlements),sorted(z.routes),sorted(z.annotations),z.platforms]),
    doc.extensions[CUSTOM_GEOGRAPHY_EXTENSION_KEY],doc.extensions[CHANNEL_KEY],
    doc.extensions[STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY]??doc.extensions[STREET_LAYOUT_EXTENSION_KEY]];
  return cyrb128(JSON.stringify(snapshot,(_key,value)=>{
    if(!value||typeof value!=='object'||Array.isArray(value))return value;
    return Object.fromEntries(Object.keys(value).sort().map(key=>[key,value[key]]));
  })).join('-');
}

function resolveEntityPositionAndName(
  parentDoc: MapDocumentV1,
  anchorRef: MapNodeParentAnchorRef,
): {
  position: Vec2;
  name?: string;
  settlementKind?: SettlementKind;
  isLandmarkBuilding?: boolean;
  zLayerId?: string;
} {
  const orderedZLayers = parentDoc.zLayers
    ? [...parentDoc.zLayers].sort((a, b) => {
        const aActive = a.id === parentDoc.view.activeZLayerId ? 0 : 1;
        const bActive = b.id === parentDoc.view.activeZLayerId ? 0 : 1;
        return aActive - bActive;
      })
    : [];

  if (anchorRef.layer === 'regions' && anchorRef.focusSettlementId) {
    return resolveEntityPositionAndName(parentDoc, {
      layer:'settlements',entityId:anchorRef.focusSettlementId,position:anchorRef.position,
    });
  }
  if (anchorRef.layer === 'settlements') {
    for (const zl of orderedZLayers) {
      const zFound = zl.settlements?.find((s) => s.id === anchorRef.entityId);
      if (zFound) {
        return {
          position: [zFound.position[0], zFound.position[1]],
          name: zFound.name,
          settlementKind: zFound.kind,
          isLandmarkBuilding:
            Boolean(zFound.extensions?.['wms.landmark']) ||
            zFound.kind === 'landmark',
          zLayerId: zl.id,
        };
      }
    }
    const found = parentDoc.layers.settlements.find((s) => s.id === anchorRef.entityId);
    if (found) {
      return {
        position: [found.position[0], found.position[1]],
        name: found.name,
        settlementKind: found.kind,
        isLandmarkBuilding:
          Boolean(found.extensions?.['wms.landmark']) || found.kind === 'landmark',
      };
    }
  } else if (anchorRef.layer === 'regions') {
    const found = parentDoc.layers.regions.find((r) => r.id === anchorRef.entityId);
    if (found) return { position: [found.labelAnchor[0], found.labelAnchor[1]], name: found.name };
  } else if (anchorRef.layer === 'realms') {
    const found = parentDoc.layers.realms.find((r) => r.id === anchorRef.entityId);
    if (found) return { position: [found.labelAnchor[0], found.labelAnchor[1]], name: found.name };
  } else if (anchorRef.layer === 'annotations') {
    for (const zl of orderedZLayers) {
      const zFound = zl.annotations?.find((a) => a.id === anchorRef.entityId);
      if (zFound) {
        return {
          position: [zFound.position[0], zFound.position[1]],
          name: zFound.text,
          zLayerId: zl.id,
        };
      }
    }
    const found = parentDoc.layers.annotations.find((a) => a.id === anchorRef.entityId);
    if (found) return { position: [found.position[0], found.position[1]], name: found.text };
  }
  return { position: [anchorRef.position[0], anchorRef.position[1]] };
}

function projectRayToChildEdge(
  angleRad: number,
  width: number,
  height: number,
): { edge: BoundaryAnchorEdge; edgeOffset: number; position: Vec2 } {
  const ux = Math.cos(angleRad);
  const uy = Math.sin(angleRad);
  const halfW = width * 0.5;
  const halfH = height * 0.5;

  const tx = Math.abs(ux) > 1e-6 ? halfW / Math.abs(ux) : Infinity;
  const ty = Math.abs(uy) > 1e-6 ? halfH / Math.abs(uy) : Infinity;
  const t = Math.min(tx, ty);

  const hitX = clamp(halfW + ux * t, 0, width);
  const hitY = clamp(halfH + uy * t, 0, height);

  let edge: BoundaryAnchorEdge;
  let edgeOffset: number;

  if (tx < ty) {
    edge = ux >= 0 ? 'east' : 'west';
    edgeOffset = clamp(hitY / height, 0.08, 0.92);
  } else {
    edge = uy >= 0 ? 'south' : 'north';
    edgeOffset = clamp(hitX / width, 0.08, 0.92);
  }

  return {
    edge,
    edgeOffset: Math.round(edgeOffset * 1000) / 1000,
    position: positionOnEdge(edge, edgeOffset, width, height),
  };
}

function positionOnEdge(
  edge: BoundaryAnchorEdge,
  edgeOffset: number,
  width: number,
  height: number,
): Vec2 {
  const off = clamp(edgeOffset, 0.06, 0.94);
  switch (edge) {
    case 'north':
      return [Math.round(off * width * 100) / 100, 0];
    case 'south':
      return [Math.round(off * width * 100) / 100, height];
    case 'west':
      return [0, Math.round(off * height * 100) / 100];
    case 'east':
      return [width, Math.round(off * height * 100) / 100];
  }
}

const EDGE_ARROW: Record<BoundaryAnchorEdge, string> = {
  north: '↑',
  south: '↓',
  east: '→',
  west: '←',
};

const EDGE_CARDINAL_ZH: Record<BoundaryAnchorEdge, string> = {
  north: '北',
  south: '南',
  east: '东',
  west: '西',
};

function formatAnchorLabel(
  edge: BoundaryAnchorEdge,
  kind: BoundaryAnchorKind,
  targetName?: string,
  routeOrFeatureName?: string,
): string {
  const arrow = EDGE_ARROW[edge];
  const dir = EDGE_CARDINAL_ZH[edge];
  const dest = targetName
    ? ` · 往${targetName}`
    : routeOrFeatureName
      ? ` · 接${routeOrFeatureName}`
      : '';

  switch (kind) {
    case 'road':
      return `${arrow} ${dir}门大道${dest}`;
    case 'railway':
      return `${arrow} ${dir}线铁道${dest}`;
    case 'sea_lane':
      return `⚓ ${dir}港码头${dest}`;
    case 'air_lane':
      return `✈ ${dir}向航路${dest}`;
    case 'river':
      return `${arrow} ${dir}岸水道${routeOrFeatureName ? ` · ${routeOrFeatureName}` : ''}`;
    case 'coastline':
      return `⚓ ${dir}岸临海 · 海岸边界`;
  }
}

function sampleOutgoingVector(
  origin: Vec2,
  waypoints: readonly Vec2[],
  startIndex: number,
  stepDir: 1 | -1,
): Vec2 | null {
  let chosen: Vec2 | null = null;
  for (
    let idx = startIndex + stepDir;
    idx >= 0 && idx < waypoints.length;
    idx += stepDir
  ) {
    const pt = waypoints[idx];
    const d = dist(origin, pt);
    if (d >= 6) {
      chosen = pt;
      if (d >= 26) break;
    }
  }
  if (!chosen) return null;
  const dx = chosen[0] - origin[0];
  const dy = chosen[1] - origin[1];
  if (Math.hypot(dx, dy) < 1e-4) return null;
  return [dx, dy];
}

function spreadOverlappingEdgeAnchors(
  anchors: BoundaryAnchor[],
  width: number,
  height: number,
): BoundaryAnchor[] {
  const byEdge: Record<BoundaryAnchorEdge, BoundaryAnchor[]> = {
    north: [],
    south: [],
    east: [],
    west: [],
  };

  for (const a of anchors) {
    byEdge[a.edge].push(a);
  }

  const minGap = 0.12;
  const result: BoundaryAnchor[] = [];
  const edges: readonly BoundaryAnchorEdge[] = ['north', 'east', 'south', 'west'];

  for (const edge of edges) {
    const group = byEdge[edge];
    group.sort((a, b) => a.edgeOffset - b.edgeOffset || a.id.localeCompare(b.id));
    if (group.length > 1) {
      // Forward pass: push overlapping anchors apart
      for (let i = 1; i < group.length; i++) {
        if (group[i].edgeOffset - group[i - 1].edgeOffset < minGap) {
          group[i].edgeOffset = Math.min(0.92, group[i - 1].edgeOffset + minGap);
        }
      }
      // Backward pass: pull back inside [0.08, 0.92]
      for (let i = group.length - 2; i >= 0; i--) {
        if (group[i + 1].edgeOffset - group[i].edgeOffset < minGap) {
          group[i].edgeOffset = Math.max(0.08, group[i + 1].edgeOffset - minGap);
        }
      }
      for (const a of group) {
        a.edgeOffset = Math.round(clamp(a.edgeOffset, 0.08, 0.92) * 1000) / 1000;
        a.position = positionOnEdge(a.edge, a.edgeOffset, width, height);
      }
    }
    result.push(...group);
  }

  return result;
}

/* -------------------------------------------------------------------------- */
/* 3. Public Atlas Tree API                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Creates a fresh `AtlasManifest` rooted at `rootDoc` (materialized root node).
 */
export function createAtlasManifest(
  rootDoc: MapDocumentV1,
  options?: CreateAtlasManifestOptions,
): AtlasManifest {
  const rootNodeId = options?.rootNodeId?.trim() || 'root';
  const worldKey = options?.worldKey?.trim() || 'main';
  const scaleKind: MapScaleKind = rootDoc.scaleKind ?? 'world';
  const now = rootDoc.meta.updatedAt || rootDoc.meta.createdAt || new Date().toISOString();
  const generatorId =
    options?.generatorId ??
    (rootDoc.view.backdrop
      ? 'image-backdrop'
      : rootDoc.generator.params.template === 'blank-ocean'
        ? 'blank-ocean'
        : 'procedural-world');

  const rootStub: MapNodeStub = {
    nodeId: rootNodeId,
    worldKey,
    title: rootDoc.meta.title,
    parentNodeId: null,
    scaleKind,
    metersPerUnit: inferMetersPerUnitFromDoc(rootDoc),
    seed: rootDoc.generator.seed,
    generatorId,
    status: 'materialized',
    zLayerIds: rootDoc.zLayers?.map((z) => z.id) ?? ['surface'],
    createdAt: rootDoc.meta.createdAt || now,
    updatedAt: now,
  };

  return {
    format: ATLAS_MANIFEST_FORMAT,
    schemaVersion: '1.0.0',
    atlasId: options?.atlasId?.trim() || `atlas_${rootDoc.meta.id}`,
    title: options?.title?.trim() || rootDoc.meta.title,
    rootNodeId,
    activeNodeId: rootNodeId,
    nodes: {
      [rootNodeId]: rootStub,
    },
    createdAt: rootDoc.meta.createdAt || now,
    updatedAt: now,
  };
}

/**
 * Ensures a lightweight child `MapNodeStub` exists under `parentNodeId` for `anchorRef`.
 * Zero generation work is performed (`status: 'stub'`); calling repeatedly for the same
 * `(parentNodeId, anchorRef.layer, anchorRef.entityId)` is idempotent.
 */
export function ensureNodeStub(
  manifest: AtlasManifest,
  parentNodeId: string,
  anchorRef: MapNodeParentAnchorRef,
  options?: EnsureNodeStubOptions,
): EnsureNodeStubResult {
  const parent = manifest.nodes[parentNodeId];
  if (!parent) {
    throw new Error(`Parent atlas node "${parentNodeId}" does not exist in manifest.`);
  }

  // Idempotent lookup by (parentNodeId, anchorRef.layer, anchorRef.entityId)
  for (const node of Object.values(manifest.nodes)) {
    if (
      node.parentNodeId === parentNodeId &&
      node.parentAnchorRef?.layer === anchorRef.layer &&
      node.parentAnchorRef?.entityId === anchorRef.entityId
    ) {
      return { manifest, stub: node, created: false };
    }
  }

  const baseId =
    options?.nodeId?.trim() ||
    `node_${shortDeterministicHash(`${parentNodeId}::${anchorRef.layer}::${anchorRef.entityId}`)}`;
  let nodeId = baseId;
  let suffix = 2;
  while (manifest.nodes[nodeId]) {
    nodeId = `${baseId}_${suffix++}`;
  }

  const scaleKind =
    options?.scaleKind ?? inferChildScaleKind(parent.scaleKind, anchorRef.layer);
  const metersPerUnit =
    options?.metersPerUnit ?? getDefaultMetersPerUnit(scaleKind);
  const worldKey = options?.worldKey?.trim() || `${parent.worldKey}::${nodeId}`;
  const seed = options?.seed?.trim() || `${parent.seed}::${nodeId}`;
  const defaultGeneratorId = scaleKind==='interior' ? 'interior-floorplan' :
    anchorRef.layer === 'settlements' &&
    (scaleKind === 'settlement' || scaleKind === 'district')
      ? SETTLEMENT_STREET_GENERATOR_ID
      : 'child-skeleton';
  const generatorId = options?.generatorId?.trim() || defaultGeneratorId;
  const now = new Date().toISOString();

  const stub: MapNodeStub = {
    nodeId,
    worldKey,
    title: options?.title?.trim() || anchorRef.entityId,
    parentNodeId,
    parentAnchorRef: {
      entityId: anchorRef.entityId,
      ...(anchorRef.focusSettlementId?{focusSettlementId:anchorRef.focusSettlementId}:{}),
      layer: anchorRef.layer,
      position: [anchorRef.position[0], anchorRef.position[1]],
    },
    scaleKind,
    metersPerUnit,
    seed,
    generatorId,
    status: 'stub',
    createdAt: now,
    updatedAt: now,
  };

  const nextManifest: AtlasManifest = {
    ...manifest,
    updatedAt: now,
    nodes: {
      ...manifest.nodes,
      [nodeId]: stub,
    },
  };

  return { manifest: nextManifest, stub, created: true };
}

/**
 * Scans the parent document and scene around `anchorRef` to compute true compass bearings
 * of connected routes (`road`/`railway`/`sea_lane`/`air_lane`), adjacent rivers, and nearby
 * coastlines, projecting them cleanly onto the child map's north/south/east/west edges.
 */
export function computeBoundaryAnchors(
  parentDoc: MapDocumentV1,
  parentScene: RenderScene | null | undefined,
  anchorRef: MapNodeParentAnchorRef,
  childBounds?: { width: number; height: number },
  blueprint?: CityBlueprintSpec,
): BoundaryAnchor[] {
  const width = Math.max(100, childBounds?.width ?? DEFAULT_COORDINATE_WIDTH);
  const height = Math.max(100, childBounds?.height ?? DEFAULT_COORDINATE_HEIGHT);
  const resolved = resolveEntityPositionAndName(parentDoc, anchorRef);
  const origin = resolved.position;

  const settlementById = new Map(
    parentDoc.layers.settlements.map((s) => [s.id, s]),
  );
  if (parentDoc.zLayers) {
    for (const zl of parentDoc.zLayers) {
      if (!zl.settlements) continue;
      for (const s of zl.settlements) {
        if (!settlementById.has(s.id)) {
          settlementById.set(s.id, s);
        }
      }
    }
  }

  const anchors: BoundaryAnchor[] = [];
  let seq = 0;

  const pushAnchor = (
    angleRad: number,
    kind: BoundaryAnchorKind,
    opts: {
      targetName?: string;
      routeOrFeatureName?: string;
      parentRouteId?: string;
      parentEntityId?: string;
    } = {},
  ): void => {
    const projected = projectRayToChildEdge(angleRad, width, height);
    const label = formatAnchorLabel(
      projected.edge,
      kind,
      opts.targetName,
      opts.routeOrFeatureName,
    );
    const anchor: BoundaryAnchor = {
      id: `ba_${kind}_${seq++}`,
      edge: projected.edge,
      edgeOffset: projected.edgeOffset,
      position: projected.position,
      angleRad: Math.round(angleRad * 10000) / 10000,
      kind,
      label,
    };
    if (opts.targetName !== undefined) anchor.targetName = opts.targetName;
    if (opts.parentRouteId !== undefined) anchor.parentRouteId = opts.parentRouteId;
    if (opts.parentEntityId !== undefined) anchor.parentEntityId = opts.parentEntityId;
    anchors.push(anchor);
  };

  // 1. Scan routes linked to or passing near this anchor
  const routeProximityTol = 26;
  const emitRouteDirection = (
    route: RouteEntity,
    vec: Vec2 | null,
    targetId?: string | null,
  ) => {
    if (!vec || (route.kind === 'railway' && blueprint?.spatialPlan?.railAccess === 'none')) return;
    const angleRad = Math.atan2(vec[1], vec[0]);
    const targetName = targetId ? settlementById.get(targetId)?.name : undefined;
    pushAnchor(angleRad, route.kind, {
      targetName,
      routeOrFeatureName: route.name,
      parentRouteId: route.id,
      parentEntityId: targetId ?? undefined,
    });
  };

  const candidateRoutes: RouteEntity[] = [];
  const seenRouteIds = new Set<string>();
  const matchedZLayer = resolved.zLayerId
    ? parentDoc.zLayers?.find((z) => z.id === resolved.zLayerId)
    : undefined;
  const onSurface=!matchedZLayer || matchedZLayer.kind==='surface';
  if (matchedZLayer?.settlements) for(const s of matchedZLayer.settlements) settlementById.set(s.id,s);
  if (matchedZLayer?.routes) {
    for (const r of matchedZLayer.routes) {
      if (!seenRouteIds.has(r.id)) {
        seenRouteIds.add(r.id);
        candidateRoutes.push(r);
      }
    }
  }
  // A non-surface layer owns its connections even at identical horizontal coordinates.
  for (const r of onSurface ? parentDoc.layers.routes : []) {
    if (!seenRouteIds.has(r.id)) {
      seenRouteIds.add(r.id);
      candidateRoutes.push(r);
    }
  }

  // Exports canonicalize routes by id. Give modern city entrances the same
  // ordering up front, including the tie-break for two lines on one bearing.
  // Do not renumber legacy world connections when reopening an old project.
  if (blueprint?.cityModel === 'modern' || (parentDoc.generator.params.modernExtent && parentDoc.view.eraPreset === 'modern')) {
    candidateRoutes.sort((a, b) => a.id.localeCompare(b.id));
  }

  for (const route of candidateRoutes) {
    const wps = route.waypoints;
    if (wps.length < 2) continue;

    const matchFrom =
      anchorRef.layer === 'settlements' && route.fromId === anchorRef.entityId;
    const matchTo =
      anchorRef.layer === 'settlements' && route.toId === anchorRef.entityId;

    if (matchFrom) {
      emitRouteDirection(route, sampleOutgoingVector(origin, wps, 0, 1), route.toId);
      continue;
    }
    if (matchTo) {
      emitRouteDirection(
        route,
        sampleOutgoingVector(origin, wps, wps.length - 1, -1),
        route.fromId,
      );
      continue;
    }

    // Passing a building or settlement does not grant a stop there. Unbound
    // hand-drawn lines may terminate at a settlement without an entity id.
    if (anchorRef.layer === 'settlements') {
      const tolerance = 0.5;
      if (!route.fromId && dist(origin, wps[0]) <= tolerance)
        emitRouteDirection(route, sampleOutgoingVector(origin, wps, 0, 1), route.toId);
      else if (!route.toId && dist(origin, wps[wps.length - 1]) <= tolerance)
        emitRouteDirection(route, sampleOutgoingVector(origin, wps, wps.length - 1, -1), route.fromId);
      continue;
    }
    if (distanceToPolyline(origin, wps) <= routeProximityTol) {
      let nearestIdx = 0;
      let nearestD = Infinity;
      for (let i = 0; i < wps.length; i++) {
        const d = dist(origin, wps[i]);
        if (d < nearestD) {
          nearestD = d;
          nearestIdx = i;
        }
      }
      if (nearestIdx === 0) {
        emitRouteDirection(route, sampleOutgoingVector(origin, wps, 0, 1), route.toId);
      } else if (nearestIdx === wps.length - 1) {
        emitRouteDirection(
          route,
          sampleOutgoingVector(origin, wps, wps.length - 1, -1),
          route.fromId,
        );
      } else {
        emitRouteDirection(
          route,
          sampleOutgoingVector(origin, wps, nearestIdx, -1),
          route.fromId,
        );
        emitRouteDirection(
          route,
          sampleOutgoingVector(origin, wps, nearestIdx, 1),
          route.toId,
        );
      }
    }
  }

  // A river within city-scale search distance need not enter an individual
  // property. Only direct transport connections project onto its boundary.
  if (blueprint?.spatialPlan?.premises) return spreadOverlappingEdgeAnchors(anchors, width, height);

  // 2. Scan nearby rivers from parent RenderScene AND custom `wms.geography` rivers fallback
  const candidateRivers: Array<{ id: string; name?: string; points: Vec2[] }> = [];
  const seenRiverIds = new Set<string>();
  if (onSurface && parentScene && parentScene.rivers.length > 0) {
    for (const river of parentScene.rivers) {
      if (river.points.length >= 2 && !seenRiverIds.has(river.id)) {
        seenRiverIds.add(river.id);
        candidateRivers.push(river);
      }
    }
  }
  const customGeo = parentDoc.extensions?.[CUSTOM_GEOGRAPHY_EXTENSION_KEY] as
    | CustomGeographyExtension
    | undefined;
  if (onSurface && customGeo && Array.isArray(customGeo.rivers)) {
    for (const river of customGeo.rivers) {
      if (
        river &&
        typeof river.id === 'string' &&
        Array.isArray(river.points) &&
        river.points.length >= 2 &&
        !seenRiverIds.has(river.id)
      ) {
        seenRiverIds.add(river.id);
        candidateRivers.push(river);
      }
    }
  }

  if (blueprint?.cityModel==='floating') return anchors.filter(a=>a.kind==='air_lane');
  const mpu=metroScale(resolved.settlementKind??'city','settlement',blueprint,parentDoc.view.eraPreset)??getSettlementMetersPerUnit(resolved.settlementKind??'city','settlement',blueprint?.cityScale);
  const reachMeters=Math.min(width,height)*mpu*0.42;
  const cityRadius=reachMeters/inferMetersPerUnitFromDoc(parentDoc);
  const dry=blueprint?.waterFeatureMode==='none';
  if (!dry && candidateRivers.length > 0) {
    // The parent map and its child have different units. Only a channel
    // reaching the urban footprint (plus the painted bank) is a city river.
    const riverTol = cityRadius + 0.35;
    candidateRivers.sort((a,b)=>distanceToPolyline(origin,a.points)-distanceToPolyline(origin,b.points));
    let riverAnchorsAdded = 0;
    for (const river of candidateRivers) {
      if (riverAnchorsAdded >= 2 || river.points.length < 2) break;
      const widthHint=customGeo?.rivers?.find(r=>r.id===river.id)?.width;
      const bank=typeof widthHint==='number'?widthHint*0.5:0;
      if (distanceToPolyline(origin, river.points) > riverTol+bank) continue;

      let nearestIdx = 0;
      let nearestD = Infinity;
      for (let i=1;i<river.points.length;i++){
        const d=distanceToPolyline(origin,[river.points[i-1],river.points[i]]);
        if(d<nearestD){nearestD=d;nearestIdx=i;}
      }

      const upVec = sampleOutgoingVector(origin, river.points, nearestIdx, -1);
      if (upVec) {
        pushAnchor(Math.atan2(upVec[1], upVec[0]), 'river', {
          targetName: river.name,
          routeOrFeatureName: river.name ?? '上游河道',
          parentEntityId: river.id,
        });
        riverAnchorsAdded++;
      }
      const downVec = sampleOutgoingVector(origin, river.points, nearestIdx-1, 1);
      if (downVec && riverAnchorsAdded < 2) {
        pushAnchor(Math.atan2(downVec[1], downVec[0]), 'river', {
          targetName: river.name,
          routeOrFeatureName: river.name ?? '下游河道',
          parentEntityId: river.id,
        });
        riverAnchorsAdded++;
      }
      if(riverAnchorsAdded) break;
    }
  }

  // 3. Detect nearby ocean coastline direction (within 2 Voronoi hops)
  if (!dry && onSurface && parentScene) {
    const originCell = parentScene.mesh.findCell(origin[0], origin[1]);
    if (originCell >= 0) {
      const seaVectors: Vec2[] = [];
      const visited = new Set<number>([originCell]);
      const hop1 = parentScene.mesh.cellNeighbors[originCell] ?? [];

      const inspectSeaCell = (cid: number, weight: number) => {
        const cell = parentScene.cells[cid];
        if (!cell || cell.isLand || cell.isLake) return;
        if(resolved.settlementKind!=='port' && distanceToPolyline(origin,parentScene.mesh.cellPolygons[cid])>cityRadius+0.35) return;
        const dx = cell.center[0] - origin[0];
        const dy = cell.center[1] - origin[1];
        const len = Math.hypot(dx, dy);
        if (len > 1e-3) {
          seaVectors.push([(dx / len) * weight, (dy / len) * weight]);
        }
      };

      for (const nb of hop1) {
        visited.add(nb);
        inspectSeaCell(nb, 1.0);
      }
      for (const nb of hop1) {
        const hop2 = parentScene.mesh.cellNeighbors[nb] ?? [];
        for (const nb2 of hop2) {
          if (visited.has(nb2)) continue;
          visited.add(nb2);
          inspectSeaCell(nb2, 0.45);
        }
      }

      if (seaVectors.length > 0) {
        let sx = 0;
        let sy = 0;
        for (const [vx, vy] of seaVectors) {
          sx += vx;
          sy += vy;
        }
        if (Math.hypot(sx, sy) > 1e-3) {
          const seaAngle = Math.atan2(sy, sx);
          const projected = projectRayToChildEdge(seaAngle, width, height);
          const alreadyHasSeaLaneOnEdge = anchors.some(
            (a) =>
              a.kind === 'sea_lane' &&
              a.edge === projected.edge &&
              Math.abs(a.edgeOffset - projected.edgeOffset) < 0.16,
          );
          if (!alreadyHasSeaLaneOnEdge) {
            pushAnchor(seaAngle, 'coastline');
          }
        }
      }
    }
  }

  return spreadOverlappingEdgeAnchors(anchors, width, height);
}

/**
 * Lazily materializes a child node in the atlas tree using the registered `MapGeneratorPlugin`.
 * Computes parent boundary anchors automatically, injects them into `childDoc.extensions['wms.atlas']`,
 * and returns the immutably updated `AtlasManifest` alongside the newly generated `MapDocumentV1`.
 */
export function materializeChildNode(
  manifest: AtlasManifest,
  parentDoc: MapDocumentV1,
  parentScene: RenderScene | null | undefined,
  stubOrInput: MaterializeTargetInput,
  options?: MaterializeChildNodeOptions,
): MaterializeChildNodeResult {
  let workingManifest = manifest;
  let stub: MapNodeStub;
  let inputBackdrop: BackdropImageConfig | null | undefined;
  let inputThemeId: ThemeId | undefined;
  let inputMetersPerUnit: number | undefined;
  let inputSettlementKind: SettlementKind | undefined;
  let inputCityBlueprint: CityBlueprintSpec | undefined;

  if (typeof stubOrInput === 'string') {
    const found = workingManifest.nodes[stubOrInput];
    if (!found) {
      throw new Error(`Atlas node "${stubOrInput}" not found in manifest.`);
    }
    stub = found;
  } else if ('nodeId' in stubOrInput && 'status' in stubOrInput) {
    stub = workingManifest.nodes[stubOrInput.nodeId] ?? stubOrInput;
    if (!workingManifest.nodes[stub.nodeId]) {
      workingManifest = {
        ...workingManifest,
        nodes: {
          ...workingManifest.nodes,
          [stub.nodeId]: stub,
        },
      };
    }
  } else {
    inputBackdrop = stubOrInput.backdrop;
    inputThemeId = stubOrInput.themeId;
    inputMetersPerUnit = stubOrInput.metersPerUnit;
    inputSettlementKind = stubOrInput.settlementKind;
    inputCityBlueprint = stubOrInput.cityBlueprint;
    const effectiveBackdrop = options?.backdrop ?? inputBackdrop;
    const effectiveBlueprint = options?.cityBlueprint ?? inputCityBlueprint;
    const parentNodeId = stubOrInput.parentNodeId ?? workingManifest.activeNodeId;
    const parentStub = workingManifest.nodes[parentNodeId];
    const resolvedEntity = resolveEntityPositionAndName(parentDoc, stubOrInput.anchorRef);
    const parentScale = parentStub?.scaleKind ?? parentDoc.scaleKind ?? 'world';
    const isCityLandmarkDrillDown =
      parentScale === 'settlement' &&
      stubOrInput.anchorRef.layer === 'settlements' &&
      (resolvedEntity.isLandmarkBuilding === true ||
        Boolean(parentDoc.extensions?.[STREET_LAYOUT_EXTENSION_KEY]) ||
        Boolean(parentDoc.extensions?.[STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY]));
    const resolvedScaleKind =
      stubOrInput.scaleKind ??
      options?.scaleKind ??
      (isCityLandmarkDrillDown
        ? 'manor'
        : parentStub
          ? inferChildScaleKind(parentStub.scaleKind, stubOrInput.anchorRef.layer)
          : 'settlement');
    const defaultGenForInput = effectiveBackdrop
      ? 'image-backdrop'
      : resolvedScaleKind==='interior' ? 'interior-floorplan'
      : effectiveBlueprint
        ? SETTLEMENT_STREET_GENERATOR_ID
        : stubOrInput.anchorRef.layer === 'settlements' &&
            (resolvedScaleKind === 'settlement' || resolvedScaleKind === 'district')
          ? SETTLEMENT_STREET_GENERATOR_ID
          : 'child-skeleton';
    const ensured = ensureNodeStub(workingManifest, parentNodeId, stubOrInput.anchorRef, {
      nodeId: stubOrInput.nodeId,
      worldKey: stubOrInput.worldKey,
      title: stubOrInput.title ?? options?.title ?? resolvedEntity.name,
      scaleKind: resolvedScaleKind,
      metersPerUnit: stubOrInput.metersPerUnit ?? options?.metersPerUnit,
      seed: stubOrInput.seed ?? (parentDoc.generator.params.modernExtent && parentDoc.view.eraPreset==='modern' &&
        stubOrInput.anchorRef.layer==='settlements' ? metroSeed(getWindow(parentDoc)?.sourceSeed??parentDoc.generator.seed,stubOrInput.anchorRef.entityId) : undefined),
      generatorId:
        stubOrInput.generatorId ?? options?.generatorId ?? defaultGenForInput,
    });
    workingManifest = ensured.manifest;
    stub = ensured.stub;
  }

  const childBounds = options?.childBounds ?? {
    width: DEFAULT_COORDINATE_WIDTH,
    height: DEFAULT_COORDINATE_HEIGHT,
  };

  const resolvedParentEntity = stub.parentAnchorRef
    ? resolveEntityPositionAndName(parentDoc, stub.parentAnchorRef)
    : undefined;
  const settlementKind =
    options?.settlementKind ??
    inputSettlementKind ??
    resolvedParentEntity?.settlementKind;

  let resolvedCityBlueprint = options?.cityBlueprint ?? inputCityBlueprint;
  const floatingSite=stub.parentAnchorRef?.layer==='settlements' && parentDoc.zLayers
    ?.find(z=>z.id===resolvedParentEntity?.zLayerId && z.kind==='sky')
    ?.settlements?.find(s=>s.id===stub.parentAnchorRef?.entityId);
  if(floatingSite && !resolvedCityBlueprint?.cityModel) {
    const survey=floatingSite.extensions?.['wms.skySite'];
    resolvedCityBlueprint={stackMode:'single',tiers:[],landmarks:[],namedStreets:[],...resolvedCityBlueprint,
      cityModel:'floating',sky:{...survey,ruined:floatingSite.status==='ruined'}};
  }
  const scaleKind = options?.scaleKind ?? stub.scaleKind;
  const title = options?.title?.trim() || stub.title;
  const resolvedBackdrop = options?.backdrop !== undefined ? options.backdrop : inputBackdrop;
  const resolvedThemeId = options?.themeId ?? inputThemeId;
  const takeWindow=!resolvedBackdrop && !!stub.parentAnchorRef &&
    (scaleKind==='region'||(scaleKind==='district' && !!(parentDoc.extensions[STREET_LAYOUT_EXTENSION_KEY]||
      parentDoc.extensions[STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY])));
  const generatorId = takeWindow ? ATLAS_WINDOW :
    options?.generatorId ??
    (resolvedBackdrop
      ? 'image-backdrop'
      : scaleKind==='interior' && (!stub.generatorId || stub.generatorId==='child-skeleton' || stub.generatorId==='interior-floorplan') ? 'interior-floorplan'
      : resolvedCityBlueprint
        ? SETTLEMENT_STREET_GENERATOR_ID
        : stub.generatorId || 'child-skeleton');

  // Auto-escape `'tracing-overlay'` when materializing procedural settlement street maps without a backdrop
  const candidateThemeId = resolvedThemeId ?? parentDoc.view.themeId;
  const effectiveThemeId: ThemeId | undefined =
    generatorId === SETTLEMENT_STREET_GENERATOR_ID &&
    !resolvedBackdrop &&
    candidateThemeId === 'tracing-overlay'
      ? parentDoc.view.eraPreset === 'modern'
        ? 'modern-atlas'
        : 'parchment-fantasy'
      : resolvedThemeId;

  const explicitMetersPerUnit = options?.metersPerUnit ?? inputMetersPerUnit;
  const metersPerUnit =
    explicitMetersPerUnit ??
    (generatorId === SETTLEMENT_STREET_GENERATOR_ID
      ? metroScale(settlementKind??'city',scaleKind,resolvedCityBlueprint,parentDoc.view.eraPreset) ?? (resolvedCityBlueprint?.spatialPlan?.premises ? PREMISES_METERS_PER_UNIT : getSettlementMetersPerUnit(
          settlementKind ?? 'city',
          scaleKind,
          resolvedCityBlueprint?.cityScale,
        ))
      : options?.scaleKind
        ? getDefaultMetersPerUnit(scaleKind)
        : stub.metersPerUnit);

  const inheritCity=generatorId===SETTLEMENT_STREET_GENERATOR_ID && scaleKind==='settlement' &&
    parentDoc.scaleKind==='region' && !!getWindow(parentDoc) && !!stub.parentAnchorRef;
  const survey=(takeWindow||inheritCity) && resolvedParentEntity
    ? surveyParent(parentDoc,parentScene??buildRenderScene(parentDoc),{...stub,scaleKind,title},
      resolvedParentEntity.position,childBounds.width,childBounds.height,
      inheritCity?metersPerUnit:explicitMetersPerUnit,resolvedCityBlueprint)
    : undefined;
  const boundaryAnchors: BoundaryAnchor[]=survey?.anchors??(stub.parentAnchorRef
    ? computeBoundaryAnchors(parentDoc,parentScene,stub.parentAnchorRef,childBounds,resolvedCityBlueprint)
    : deepClone(stub.boundaryAnchors??[]));

  const plugin =
    getMapGenerator(generatorId) ?? getMapGenerator('child-skeleton');
  if (!plugin) {
    throw new Error(`Map generator plugin "${generatorId}" is not registered.`);
  }

  // Extract parent world terrain, climate, coastal & river context so child settlements inherit real geography
  let terrainContext: ChildTerrainContext | undefined;
  if (scaleKind === 'settlement' && stub.parentAnchorRef && parentScene && parentScene.cells.length > 0) {
    const [px, py] = resolvedParentEntity?.position ?? stub.parentAnchorRef.position;
    const cid = parentScene.mesh.findCell(px, py);
    const cell = cid >= 0 ? parentScene.cells[cid] : undefined;
    if (cell) {
      const coastAnchor = boundaryAnchors.find(
        (a) => a.kind === 'coastline' || a.kind === 'sea_lane',
      );
      const riverAnchor = boundaryAnchors.find((a) => a.kind === 'river');
      let seaEdge: BoundaryAnchor['edge'] | undefined = coastAnchor?.edge;
      if (!seaEdge && !survey && cid >= 0) {
        // Fallback: inspect up to 2 Voronoi hops to detect immediate shoreline bearing
        const nbs = parentScene.mesh.cellNeighbors[cid] ?? [];
        let bestDist = Infinity;
        let bestVec: Vec2 | null = null;
        const seen = new Set<number>([cid]);
        let frontier: number[] = [...nbs];
        for (let hop = 0; hop < 2 && frontier.length > 0; hop += 1) {
          const nextFrontier: number[] = [];
          for (const nb of frontier) {
            if (seen.has(nb)) continue;
            seen.add(nb);
            const nc = parentScene.cells[nb];
            if (!nc) continue;
            if (!nc.isLand && !nc.isLake) {
              const d = dist([px, py], nc.center);
              if (d < bestDist) {
                bestDist = d;
                bestVec = [nc.center[0] - px, nc.center[1] - py];
              }
            } else {
              for (const n2 of parentScene.mesh.cellNeighbors[nb] ?? []) {
                if (!seen.has(n2)) nextFrontier.push(n2);
              }
            }
          }
          frontier = nextFrontier;
        }
        if (bestVec) {
          seaEdge =
            Math.abs(bestVec[0]) >= Math.abs(bestVec[1])
              ? bestVec[0] >= 0
                ? 'east'
                : 'west'
              : bestVec[1] >= 0
                ? 'south'
                : 'north';
        }
      }
      terrainContext = {
        elevation: cell.elevation,
        elevationMeters: normalizedElevationToMeters(cell.elevation, parentScene.seaLevel),
        biome: cell.biome,
        temperature: cell.temperature,
        moisture: cell.moisture,
        roughness: parentDoc.generator.params.roughness,
        ...(seaEdge ? { coastDirection: seaEdge, seaEdge } : {}),
        ...(riverAnchor ? { riverDirection: riverAnchor.edge } : {}),
      };
    }
  }


  const interior = plugin.id === 'interior-floorplan';
  const anchorId = stub.parentAnchorRef?.entityId;
  const place = interior && anchorId ? parentDoc.layers.settlements.find(t => t.id===anchorId)
    ?? parentDoc.zLayers?.find(z=>z.id===resolvedParentEntity?.zLayerId)?.settlements?.find(t=>t.id===anchorId) : undefined;
  const category = place?.extensions?.['wms.landmark']?.category ??
    (interior && anchorId ? parentScene?.streetLayout?.landmarks?.find(l=>l.entityId===anchorId)?.category : undefined);
  let childDoc = plugin.generate({
    interiorCategory: ALL_CITY_LANDMARK_CATEGORIES.find(c=>c===category),
    terrainContext,
    atlasWindow:survey,
    survey:survey?.constraints,
    seed: stub.seed,
    title,
    themeId: effectiveThemeId,
    scaleKind,
    metersPerUnit: interior ? explicitMetersPerUnit : metersPerUnit,
    params: options?.params,
    backdrop: resolvedBackdrop,
    boundaryAnchors,
    parentNodeId: stub.parentNodeId,
    parentAnchorRef: stub.parentAnchorRef,
    nodeId: stub.nodeId,
    worldKey: stub.worldKey,
    atlasId: workingManifest.atlasId,
    childBounds,
    settlementKind,
    ...(parentDoc.view.eraPreset !== undefined
      ? { eraPreset: parentDoc.view.eraPreset }
      : {}),
    ...(resolvedCityBlueprint !== undefined
      ? { cityBlueprint: resolvedCityBlueprint }
      : {}),
  });

  if(inheritCity&&survey)finishCity(childDoc,survey);
  if(options?.cityPlan){
    if(survey)survey.t.bindings={original:deepClone(features(childDoc))};
    childDoc=planCity(childDoc,options.cityPlan).document;
  }
  if(survey){
    const window=getWindow(childDoc)??survey.t;
    window.bindings={original:deepClone(features(childDoc)),...(options?.cityPlan?{pinned:true}:{})};
    window.parentRevision=geographyRevision(parentDoc);
    window.generatedRevision=geographyRevision(childDoc);
  }
  const finalMetersPerUnit = inferMetersPerUnitFromDoc(childDoc);

  // Guarantee atlas metadata & boundary anchors are stored on the document
  const existingAtlasExt = (childDoc.extensions['wms.atlas'] ?? {}) as Record<
    string,
    unknown
  >;
  childDoc.extensions['wms.atlas'] = {
    ...existingAtlasExt,
    atlasId: workingManifest.atlasId,
    nodeId: stub.nodeId,
    worldKey: stub.worldKey,
    parentNodeId: stub.parentNodeId,
    ...(stub.parentAnchorRef
      ? { parentAnchorRef: deepClone({...stub.parentAnchorRef,position:resolvedParentEntity?.position??stub.parentAnchorRef.position}) }
      : {}),
    boundaryAnchors: deepClone(boundaryAnchors),
    ...(terrainContext ? {terrainContext} : {}),
  };
  if (!childDoc.extensionsUsed.includes('wms.atlas')) {
    childDoc.extensionsUsed = [...childDoc.extensionsUsed, 'wms.atlas'].sort((a, b) =>
      a.localeCompare(b),
    );
  }

  const now = new Date().toISOString();
  const updatedStub: MapNodeStub = {
    ...stub,
    title,
    scaleKind,
    ...(stub.parentAnchorRef && resolvedParentEntity ? {
      parentAnchorRef:{...stub.parentAnchorRef,position:resolvedParentEntity.position}
    } : {}),
    metersPerUnit: finalMetersPerUnit,
    generatorId: plugin.id,
    status: 'materialized',
    boundaryAnchors: deepClone(boundaryAnchors),
    zLayerIds: childDoc.zLayers?.map((z) => z.id) ?? ['surface'],
    updatedAt: now,
  };

  const nextManifest: AtlasManifest = {
    ...workingManifest,
    activeNodeId:
      options?.activate === false ? workingManifest.activeNodeId : updatedStub.nodeId,
    updatedAt: now,
    nodes: {
      ...workingManifest.nodes,
      [updatedStub.nodeId]: updatedStub,
    },
  };

  return {
    manifest: nextManifest,
    node: updatedStub,
    document: childDoc,
    boundaryAnchors,
  };
}

function serializeBoundaryAnchorsForDiff(
  anchors: readonly BoundaryAnchor[] | undefined,
): string {
  if (!anchors || anchors.length === 0) return '[]';
  return JSON.stringify(
    anchors.map((a) => ({
      edge: a.edge,
      edgeOffset: Math.round(a.edgeOffset * 1000) / 1000,
      px: Math.round(a.position[0] * 100) / 100,
      py: Math.round(a.position[1] * 100) / 100,
      angleRad: Math.round(a.angleRad * 10000) / 10000,
      kind: a.kind,
      label: a.label,
      targetName: a.targetName ?? '',
      parentRouteId: a.parentRouteId ?? '',
      parentEntityId: a.parentEntityId ?? '',
    })),
  );
}

/**
 * Recomputes fresh parent `boundaryAnchors` for an already materialized child atlas node
 * and immutably synchronizes both `manifest.nodes[childNodeId].boundaryAnchors` and
 * `childDoc.extensions['wms.atlas'].boundaryAnchors`.
 */
export function refreshChildNodeBoundaryAnchors(
  manifest: AtlasManifest,
  parentDoc: MapDocumentV1,
  parentScene: RenderScene | null | undefined,
  childNodeId: string,
  childDoc: MapDocumentV1,
): RefreshChildNodeBoundaryAnchorsResult {
  const existingNode = manifest.nodes[childNodeId];
  if (!existingNode) {
    throw new Error(`Atlas node "${childNodeId}" not found in manifest.`);
  }

  // A captured window has surveyed intersections. Replacing only its labels
  // with radial projections would detach them from their source geometry.
  const survey=getWindow(childDoc);
  if(survey){
    const keep={manifest,node:existingNode,document:childDoc,
      boundaryAnchors:existingNode.boundaryAnchors??[],changed:false};
    if(!survey.parentRevision || survey.parentRevision===geographyRevision(parentDoc))return keep;
    const ref=existingNode.parentAnchorRef;
    const edited=(childDoc.extensions[STREET_LAYOUT_EXTENSION_KEY]&&uncertainLayout(childDoc)) ||
      survey.bindings?.pinned || childDoc.timeline.snapshots.length>0 || childDoc.view.backdrop ||
      Object.keys(childDoc.assets).length>0 || survey.generatedRevision!==geographyRevision(childDoc);
    const missing=ref && (ref.layer==='settlements'||ref.focusSettlementId) &&
      !resolveEntityPositionAndName(parentDoc,ref).name;
    if(edited||missing||!ref)return {...keep,preservedEdits:true};
    const {width,height}=childDoc.coordinateSystem;
    const onLayer=parentDoc.view.activeZLayerId===survey.frame.layer?parentDoc:{
      ...parentDoc,view:{...parentDoc.view,activeZLayerId:survey.frame.layer}};
    const result=materializeChildNode(manifest,onLayer,parentScene,childNodeId,{
      childBounds:{width,height},themeId:childDoc.view.themeId,activate:false,
      cityBlueprint:childDoc.extensions[CITY_BLUEPRINT_EXTENSION_KEY] as unknown as CityBlueprintSpec|undefined
    });
    const current=childDoc.view.activeZLayerId;
    if(current&&result.document.zLayers?.some(z=>z.id===current))result.document.view.activeZLayerId=current;
    result.document.view.viewport=childDoc.view.viewport;
    result.document.view.layerVisibility=childDoc.view.layerVisibility;
    result.document.view.cityProjection=childDoc.view.cityProjection;
    return {...result,changed:true};
  }
  const existingAtlasExt = (childDoc.extensions?.['wms.atlas'] ?? {}) as Record<
    string,
    unknown
  >;
  const anchorRef: MapNodeParentAnchorRef | undefined =
    existingNode.parentAnchorRef ??
    (existingAtlasExt.parentAnchorRef as MapNodeParentAnchorRef | undefined);

  const childBounds = {
    width: childDoc.coordinateSystem.width,
    height: childDoc.coordinateSystem.height,
  };

  const blueprint = childDoc.extensions[CITY_BLUEPRINT_EXTENSION_KEY] as unknown as CityBlueprintSpec | undefined;
  const boundaryAnchors: BoundaryAnchor[] = anchorRef
    ? computeBoundaryAnchors(parentDoc, parentScene, anchorRef, childBounds, blueprint)
    : deepClone(existingNode.boundaryAnchors ?? []);

  const prevStubAnchors = existingNode.boundaryAnchors;
  const prevDocAnchors = Array.isArray(existingAtlasExt.boundaryAnchors)
    ? (existingAtlasExt.boundaryAnchors as BoundaryAnchor[])
    : undefined;

  const freshSig = serializeBoundaryAnchorsForDiff(boundaryAnchors);
  const changed =
    freshSig !== serializeBoundaryAnchorsForDiff(prevStubAnchors) ||
    freshSig !== serializeBoundaryAnchorsForDiff(prevDocAnchors);

  const nextDoc = deepClone(childDoc);
  const nextAtlasExt: Record<string, unknown> = {
    ...((nextDoc.extensions?.['wms.atlas'] ?? {}) as Record<string, unknown>),
    atlasId: manifest.atlasId,
    nodeId: existingNode.nodeId,
    worldKey: existingNode.worldKey,
    parentNodeId: existingNode.parentNodeId,
    ...(anchorRef ? { parentAnchorRef: deepClone(anchorRef) } : {}),
    boundaryAnchors: deepClone(boundaryAnchors),
  };
  nextDoc.extensions['wms.atlas'] = nextAtlasExt;
  if (!nextDoc.extensionsUsed.includes('wms.atlas')) {
    nextDoc.extensionsUsed = [...nextDoc.extensionsUsed, 'wms.atlas'].sort((a, b) =>
      a.localeCompare(b),
    );
  }

  const now = changed
    ? new Date().toISOString()
    : (existingNode.updatedAt ?? manifest.updatedAt);
  const updatedNode: MapNodeStub = {
    ...existingNode,
    boundaryAnchors: deepClone(boundaryAnchors),
    updatedAt: now,
  };

  const nextManifest: AtlasManifest = {
    ...manifest,
    updatedAt: changed ? now : manifest.updatedAt,
    nodes: {
      ...manifest.nodes,
      [childNodeId]: updatedNode,
    },
  };

  return {
    manifest: nextManifest,
    node: updatedNode,
    document: nextDoc,
    boundaryAnchors,
    changed,
  };
}

/**
 * Returns the ordered breadcrumb trail from the root atlas node down to `nodeId`
 * (defaults to `manifest.activeNodeId`), guarded against malformed parent cycles.
 */
export function getNodeBreadcrumb(
  manifest: AtlasManifest,
  nodeId?: string,
): MapNodeStub[] {
  const startId = nodeId ?? manifest.activeNodeId;
  const trail: MapNodeStub[] = [];
  const seen = new Set<string>();
  let currId: string | null = startId;

  while (currId !== null && !seen.has(currId)) {
    const node: MapNodeStub | undefined = manifest.nodes[currId];
    if (!node) break;
    seen.add(currId);
    trail.push(node);
    currId = node.parentNodeId;
  }

  trail.reverse();
  return trail;
}

/**
 * Lists all materialized nodes in deterministic tree order (root-first pre-order DFS).
 */
export function listMaterializedNodes(manifest: AtlasManifest): MapNodeStub[] {
  const childrenByParent = new Map<string | null, MapNodeStub[]>();
  for (const node of Object.values(manifest.nodes)) {
    const key = node.parentNodeId ?? null;
    let bucket = childrenByParent.get(key);
    if (!bucket) {
      bucket = [];
      childrenByParent.set(key, bucket);
    }
    bucket.push(node);
  }
  for (const bucket of childrenByParent.values()) {
    bucket.sort((a, b) => a.nodeId.localeCompare(b.nodeId));
  }

  const ordered: MapNodeStub[] = [];
  const visited = new Set<string>();

  const walk = (id: string) => {
    if (visited.has(id)) return;
    const node = manifest.nodes[id];
    if (!node) return;
    visited.add(id);
    if (node.status === 'materialized') {
      ordered.push(node);
    }
    const children = childrenByParent.get(id) ?? [];
    for (const child of children) {
      walk(child.nodeId);
    }
  };

  if (manifest.nodes[manifest.rootNodeId]) {
    walk(manifest.rootNodeId);
  }

  // Append any remaining materialized nodes deterministically
  const remaining = Object.values(manifest.nodes)
    .filter((n) => n.status === 'materialized' && !visited.has(n.nodeId))
    .sort((a, b) => a.nodeId.localeCompare(b.nodeId));
  ordered.push(...remaining);

  return ordered;
}

function getFromRecordOrMap<T>(
  source: Record<string, T> | ReadonlyMap<string, T> | undefined,
  key: string,
): T | undefined {
  if (!source) return undefined;
  if (source instanceof Map) {
    return source.get(key);
  }
  return (source as Record<string, T>)[key];
}

/**
 * Exports selected (or all materialized) atlas nodes as standard WorldLoom `BaseMapDocument[]`
 * using `mapDocumentToBaseMap` read-only (`src/bridge/**` untouched).
 *
 * Each exported `BaseMapDocument` preserves its opaque `worldKey` (e.g. `main`, `main::node_xxx`)
 * and enriches `geometry` with Contract #56 ④ optional slots:
 * - `stylePreset`
 * - `bathymetry`
 * - `backdropImage` (when a backdrop is configured on the node)
 */
export function exportAtlasNodesToBaseMaps(
  manifest: AtlasManifest,
  docsByNodeId: Record<string, MapDocumentV1> | ReadonlyMap<string, MapDocumentV1>,
  selectedNodeIds?: readonly string[],
  options?: ExportAtlasBaseMapsOptions,
): BaseMapDocument[] {
  const candidates: MapNodeStub[] = selectedNodeIds
    ? selectedNodeIds
        .map((id) => manifest.nodes[id])
        .filter((n): n is MapNodeStub => n !== undefined)
    : listMaterializedNodes(manifest);

  const results: BaseMapDocument[] = [];

  for (const node of candidates) {
    const doc = getFromRecordOrMap(docsByNodeId, node.nodeId);
    if (!doc) continue;

    const scene =
      getFromRecordOrMap(options?.scenesByNodeId, node.nodeId) ??
      buildRenderScene(doc);

    const baseMap = mapDocumentToBaseMap(doc, scene, {
      worldKey: node.worldKey,
      originTick: options?.originTick ?? 0,
    });

    if (baseMap.geometry && typeof baseMap.geometry === 'object') {
      const geomRec = baseMap.geometry as Record<string, unknown>;
      geomRec.stylePreset = doc.view.themeId;

      const bathymetryEnabled =
        doc.view.activeZLayerId === 'bathymetry' ||
        Boolean(doc.zLayers?.some((z) => z.kind === 'bathymetry' && z.enabled));
      geomRec.bathymetry = {
        enabled: bathymetryEnabled,
        maxDepthMeters: scene.bathymetry?.maxDepthMeters ?? 0,
      };

      const bd = doc.view.backdrop;
      if (bd) {
        const resolvedUrl =
          options?.resolveBackdropUrl?.(bd, node, doc) ?? bd.previewUrl;
        const backdropSlot: {
          url?: string;
          hash?: string;
          width: number;
          height: number;
          opacity?: number;
          brightness?: number;
          bounds?: BBox;
        } = {
          hash: bd.hash,
          width: bd.width,
          height: bd.height,
          opacity: clamp01(bd.opacity),
          brightness: clamp(bd.brightness, 0, 2),
          bounds: bd.bounds
            ? ([...bd.bounds] as BBox)
            : ([
                0,
                0,
                doc.coordinateSystem.width,
                doc.coordinateSystem.height,
              ] as BBox),
        };
        if (resolvedUrl) {
          backdropSlot.url = resolvedUrl;
        }
        geomRec.backdropImage = backdropSlot;
      }
    }

    results.push(baseMap);
  }

  return results;
}
