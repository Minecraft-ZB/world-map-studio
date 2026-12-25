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
  const defaultGeneratorId =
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
    if (!vec) return;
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
  if (matchedZLayer?.routes) {
    for (const r of matchedZLayer.routes) {
      if (!seenRouteIds.has(r.id)) {
        seenRouteIds.add(r.id);
        candidateRoutes.push(r);
      }
    }
  }
  for (const r of parentDoc.layers.routes) {
    if (!seenRouteIds.has(r.id)) {
      seenRouteIds.add(r.id);
      candidateRoutes.push(r);
    }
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

    // Spatial proximity fallback for unnamed or pass-through routes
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

  // 2. Scan nearby rivers from parent RenderScene AND custom `wms.geography` rivers fallback
  const candidateRivers: Array<{ id: string; name?: string; points: Vec2[] }> = [];
  const seenRiverIds = new Set<string>();
  if (parentScene && parentScene.rivers.length > 0) {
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
  if (customGeo && Array.isArray(customGeo.rivers)) {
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

  if (candidateRivers.length > 0) {
    const riverTol = 42;
    let riverAnchorsAdded = 0;
    for (const river of candidateRivers) {
      if (riverAnchorsAdded >= 2 || river.points.length < 2) break;
      if (distanceToPolyline(origin, river.points) > riverTol) continue;

      let nearestIdx = 0;
      let nearestD = Infinity;
      for (let i = 0; i < river.points.length; i++) {
        const d = dist(origin, river.points[i]);
        if (d < nearestD) {
          nearestD = d;
          nearestIdx = i;
        }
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
      const downVec = sampleOutgoingVector(origin, river.points, nearestIdx, 1);
      if (downVec && riverAnchorsAdded < 2) {
        pushAnchor(Math.atan2(downVec[1], downVec[0]), 'river', {
          targetName: river.name,
          routeOrFeatureName: river.name ?? '下游河道',
          parentEntityId: river.id,
        });
        riverAnchorsAdded++;
      }
    }
  }

  // 3. Detect nearby ocean coastline direction (within 2 Voronoi hops)
  if (parentScene) {
    const originCell = parentScene.mesh.findCell(origin[0], origin[1]);
    if (originCell >= 0) {
      const seaVectors: Vec2[] = [];
      const visited = new Set<number>([originCell]);
      const hop1 = parentScene.mesh.cellNeighbors[originCell] ?? [];

      const inspectSeaCell = (cid: number, weight: number) => {
        const cell = parentScene.cells[cid];
        if (!cell || cell.isLand || cell.isLake) return;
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
      seed: stubOrInput.seed,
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

  const boundaryAnchors: BoundaryAnchor[] = stub.parentAnchorRef
    ? computeBoundaryAnchors(parentDoc, parentScene, stub.parentAnchorRef, childBounds)
    : deepClone(stub.boundaryAnchors ?? []);

  const scaleKind = options?.scaleKind ?? stub.scaleKind;
  const title = options?.title?.trim() || stub.title;
  const resolvedBackdrop = options?.backdrop !== undefined ? options.backdrop : inputBackdrop;
  const resolvedThemeId = options?.themeId ?? inputThemeId;
  const resolvedCityBlueprint = options?.cityBlueprint ?? inputCityBlueprint;
  const generatorId =
    options?.generatorId ??
    (resolvedBackdrop
      ? 'image-backdrop'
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
      ? getSettlementMetersPerUnit(
          settlementKind ?? 'city',
          scaleKind,
          resolvedCityBlueprint?.cityScale,
        )
      : options?.scaleKind
        ? getDefaultMetersPerUnit(scaleKind)
        : stub.metersPerUnit);

  const plugin =
    getMapGenerator(generatorId) ?? getMapGenerator('child-skeleton');
  if (!plugin) {
    throw new Error(`Map generator plugin "${generatorId}" is not registered.`);
  }

  const childDoc = plugin.generate({
    seed: stub.seed,
    title,
    themeId: effectiveThemeId,
    scaleKind,
    metersPerUnit,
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
      ? { parentAnchorRef: deepClone(stub.parentAnchorRef) }
      : {}),
    boundaryAnchors: deepClone(boundaryAnchors),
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

  const boundaryAnchors: BoundaryAnchor[] = anchorRef
    ? computeBoundaryAnchors(parentDoc, parentScene, anchorRef, childBounds)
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
