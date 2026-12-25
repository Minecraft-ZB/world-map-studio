/**
 * World Map Studio — Unified Studio State, Undo/Redo, Persistence & Living World Host Bridge
 *
 * Orchestrates:
 * - URL launch option parsing (`editor` | `viewer` | `embed`)
 * - Procedural world generation & manual-edit overwrite protection
 * - Unified `applyMutation` pipeline for all UI edits & external `world:mutate` commands
 * - 50-step Undo/Redo via `createUndoManager` (including single-step grouping for brush strokes)
 * - Debounced IndexedDB persistence (editor mode only; embed mode never overwrites local drafts)
 * - Complete 16-command / 9-event `world-map-studio/v1` Host Bridge via `createHostBridge`
 * - Smooth animated ViewportTransform transitions synchronized between Canvas & SVG layers
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  IndexedDbStorageAdapter,
  LocalFileStorageAdapter,
  StorageAdapterError,
  WORLDMAP_FILE_EXTENSION,
  buildGeographySculptPlanFromWorldbook,
  createLightweightSyncBundle,
  createTileImageCache,
  downloadTextFile,
  estimateExportSizes,
  exportWorldMapZip,
  extractMagicWandPolygonFromImage,
  type MagicWandPolygon,
  formatWorldbookContextForAiGeography,
  importWorldMapFile,
  indexWorldbookText,
  ingestBackdropImage,
  planAiExtractMergeMutations,
  queryWorldbookForCity,
  runAutoAiGeographyExtraction,
  runAutoAiMapExtraction,
  sanitizeDownloadFilename,
  stripCityMapSuffixes,
  triggerWorldMapFileOpen,
  type AiAutoExtractionMode,
  type AiExtractMergePlan,
  type AiMapExtractPayload,
  type AiVisionProviderConfig,
  type ImportFileLike,
  type ImportableWorldMapFile,
  type RunAutoAiMapExtractionSummary,
  type TileImageCache,
  type WorldMapImportResult,
  type WorldbookCityQueryResult,
  type WorldbookGeoIndex,
} from '../adapters';
import {
  baseMapToMapDocument,
  describeLocationAtTick,
  makeRealmRegionId,
  makeZoneRegionId,
  mapDocumentToBaseMap,
  mapDocumentToSnapshotAtTick,
  validateBaseMapDocument,
  type BaseMapDocument,
  type WorldMapLocationQuery,
} from '../bridge';
import {
  CITY_BLUEPRINT_EXTENSION_KEY,
  CITY_LANDMARK_CATEGORY_META,
  REALM_COLOR_PALETTE,
  STREET_LAYOUT_EXTENSION_KEY,
  STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY,
  applyMutation,
  buildRenderScene,
  computeBoundaryAnchors,
  createAtlasManifest,
  createSnapshot,
  createUndoManager,
  deepClone,
  deleteSnapshot,
  exportAtlasNodesToBaseMaps,
  findEntityBounds,
  generateDocument,
  getEntityCounts,
  getMapGenerator,
  getNodeBreadcrumb,
  hasUnsavedChangesComparedToActiveSnapshot,
  listMaterializedNodes,
  materializeChildNode,
  normalizeCityBlueprintSpec,
  parseCityBlueprintPrompt,
  planSmartRoadNetwork,
  populateEraRuralSettlements,
  sculptGeographyFromFeatures,
  switchSnapshot,
  updateSnapshot,
  type PreferredRoadPair,
  type UndoRedoManager,
} from '../engine';
import { refreshChildNodeBoundaryAnchors } from '../engine/atlasTree';
import {
  ALL_WMS_COMMAND_TYPES,
  applyUrlLayerVisibility,
  createHostBridge,
  parseUrlLaunchOptions,
  type HostBridge,
} from '../integration';
import {
  clampViewportToScene,
  computeDynamicMaxZoom,
  exportToPng,
  exportToSvg,
  fitCitySceneToViewport,
  fitSceneToViewport,
  focusBoundsInViewport,
  focusPointInViewport,
  getVisibleWorldBounds,
  resolveBackdropBounds,
  shouldRenderReliefStamps,
  viewportTransformToState,
  zoomAtPoint,
} from '../renderer';
import {
  ATLAS_MANIFEST_FORMAT,
  CURRENT_SCHEMA_VERSION,
  CUSTOM_GEOGRAPHY_EXTENSION_KEY,
  WMS_PROTOCOL_VERSION,
  createDefaultBuildingZLayers,
  createDefaultWorldZLayers,
  createEmptyLayers,
  createEmptyOverrides,
  exportToGeoJSON,
  serializeDocument,
  validateAtlasManifest,
  validateDocument,
  type AnnotationEntity,
  type AppMode,
  type ApplyMutationOptions,
  type AtlasManifest,
  type BBox,
  type BackdropImageConfig,
  type CityBlueprintSpec,
  type CityLandmarkCategory,
  type CityLandmarkSpec,
  type CityNamedStreetSpec,
  type CityStackMode,
  type CityTierSpec,
  type CreateSnapshotInput,
  type CustomGeographyExtension,
  type EraPresetId,
  type ExportGeoJsonOptions,
  type ExportPngOptions,
  type ExportSvgOptions,
  type GeneratorParams,
  type HitTestResult,
  type ImageTilePyramidMeta,
  type LayerId,
  type LayerToggleId,
  type LayerVisibility,
  type MapDocumentV1,
  type MapNodeParentAnchorRef,
  type MapNodeStub,
  type MapScaleConfig,
  type MapScaleKind,
  type MapSummary,
  type MutationResult,
  type OnionSkinConfig,
  type OptionalLayerId,
  type ProvinceEntity,
  type RenderScene,
  type RenderedCityLandmark,
  type RoadDensityTier,
  type RouteEntity,
  type ScaleUpdateMutation,
  type SettlementEntity,
  type SettlementKind,
  type SingleWorldMutation,
  type StreetLayoutScene,
  type StreetVerticalLink,
  type ThemeId,
  type ThemeTokens,
  type TransientOverlayPin,
  type Vec2,
  type VerticalPortal,
  type ViewportTransform,
  type WorldMutation,
  type ZLayer,
  type ZLayerKind,
} from '../schema';
import { DEFAULT_THEME_ID, getThemeTokens } from '../themes';
import type {
  AiAutoChunkLogEntry,
  AiAutoExtractionState,
  AiGeographyExtractionState,
  BackdropImportMode,
  BackdropImportState,
  CityBlueprintModalMode,
  CityBlueprintModalState,
  EntitySelection,
  ImportExportTab,
  LeftPanelTab,
  PendingBackdropReplaceState,
  PendingRegenerateState,
  PendingSnapshotSwitchState,
  RouteDraftState,
  SaveIndicatorState,
  SelectableLayer,
  StudioRuntimeConfig,
  StudioToast,
  StudioTool,
  ToolSettings,
  TwoPointCalibrationState,
} from './types';

const DEFAULT_STUDIO_SEED = 'emerald-crown-108';
const TOUCH_BRUSH_HINT_KEY = 'wms_touch_brush_hint_dismissed_v1';
const TIMELINE_PLAYBACK_INTERVAL_MS = 1800;

function readTouchBrushHintDismissed(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(TOUCH_BRUSH_HINT_KEY) === '1';
  } catch {
    return false;
  }
}

function persistTouchBrushHintDismissed(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(TOUCH_BRUSH_HINT_KEY, '1');
  } catch {
    // Ignore storage quota or sandbox restrictions
  }
}

function getSnapshotById(doc: MapDocumentV1, snapshotId: string) {
  if (snapshotId === 'base' || snapshotId === doc.timeline.base.id) {
    return doc.timeline.base;
  }
  return (
    doc.timeline.snapshots.find((s) => s.id === snapshotId) ?? doc.timeline.base
  );
}

const SEED_ADJECTIVES = [
  'emerald',
  'silver',
  'azure',
  'amber',
  'crimson',
  'ivory',
  'obsidian',
  'golden',
  'misty',
  'northern',
  'sunken',
  'iron',
];

const SEED_NOUNS = [
  'crown',
  'archipelago',
  'bastion',
  'fjord',
  'horizon',
  'meridian',
  'haven',
  'reach',
  'citadel',
  'crest',
  'vale',
  'spire',
];

export function generateRandomSeed(): string {
  const adj = SEED_ADJECTIVES[Math.floor(Math.random() * SEED_ADJECTIVES.length)];
  const noun = SEED_NOUNS[Math.floor(Math.random() * SEED_NOUNS.length)];
  const num = Math.floor(100 + Math.random() * 900);
  return `${adj}-${noun}-${num}`;
}

export function hasDocumentManualEdits(
  doc: MapDocumentV1,
  atlasManifest?: AtlasManifest | null,
  nodesById?: Record<string, MapDocumentV1> | null,
): boolean {
  if (atlasManifest && atlasManifest.nodes) {
    const manifestNodes = Object.values(atlasManifest.nodes);
    if (manifestNodes.length > 1) return true;
    if (
      manifestNodes.some(
        (n) =>
          n.nodeId !== atlasManifest.rootNodeId &&
          n.status === 'materialized',
      )
    ) {
      return true;
    }
  }
  if (nodesById && Object.keys(nodesById).length > 1) {
    return true;
  }
  const baseCells = doc.timeline?.base?.state?.overrides?.cells ?? {};
  const curCellKeys = Object.keys(doc.overrides.cells);
  const baseCellKeys = Object.keys(baseCells);
  if (
    curCellKeys.length !== baseCellKeys.length ||
    curCellKeys.some(
      (k) => JSON.stringify(doc.overrides.cells[k]) !== JSON.stringify(baseCells[k]),
    )
  ) {
    return true;
  }
  const baseRealmCells = doc.timeline?.base?.state?.overrides?.realmCells ?? {};
  const curRealmKeys = Object.keys(doc.overrides.realmCells);
  const baseRealmKeys = Object.keys(baseRealmCells);
  if (
    curRealmKeys.length !== baseRealmKeys.length ||
    curRealmKeys.some((k) => doc.overrides.realmCells[k] !== baseRealmCells[k])
  ) {
    return true;
  }
  if (doc.timeline.snapshots.length > 0) return true;
  if (doc.timeline.eventLog.length > 0) return true;
  if (doc.layers.annotations.length > 0) return true;
  if (doc.layers.settlements.some((s) => s.source !== 'generated')) return true;
  if (doc.layers.routes.some((r) => r.source !== 'generated')) return true;
  if (doc.layers.realms.some((r) => r.source !== 'generated')) return true;
  if ((doc.layers.provinces ?? []).some((p) => p.source !== 'generated')) return true;
  const geoExt = doc.extensions?.[CUSTOM_GEOGRAPHY_EXTENSION_KEY] as
    | CustomGeographyExtension
    | undefined;
  if (
    geoExt &&
    (geoExt.hasSculptedTerrain ||
      (geoExt.rivers && geoExt.rivers.length > 0) ||
      (geoExt.lakes && geoExt.lakes.length > 0))
  ) {
    return true;
  }
  return false;
}

function inferMetersPerUnitFromScale(scale: MapScaleConfig): number {
  const v = Number.isFinite(scale.unitsPerLogicalUnit) && scale.unitsPerLogicalUnit > 0
    ? scale.unitsPerLogicalUnit
    : 2.5;
  switch (scale.units) {
    case 'm':
      return v;
    case 'km':
      return v * 1000;
    case 'mi':
      return v * 1609.344;
    case 'leagues':
      return v * 4828.032;
  }
}

function computeProvinceFallbackBounds(
  prov: ProvinceEntity,
): [number, number, number, number] {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const poly of prov.polygons) {
    const outer = poly[0];
    if (!outer) continue;
    for (const [x, y] of outer) {
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }
  if (Number.isFinite(minX) && Number.isFinite(minY)) {
    return [minX, minY, maxX, maxY];
  }
  const [ax, ay] = prov.labelAnchor;
  return [ax - 60, ay - 60, ax + 60, ay + 60];
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function pickSnapshotSummary(
  snap: MapDocumentV1['timeline']['base'],
): Pick<
  MapDocumentV1['timeline']['base'],
  'id' | 'label' | 'era' | 'description' | 'createdAt'
> {
  return {
    id: snap.id,
    label: snap.label,
    era: snap.era,
    description: snap.description,
    createdAt: snap.createdAt,
  };
}

function findEntityLayerInDoc(
  doc: MapDocumentV1,
  entityId: string,
): 'settlements' | 'realms' | 'provinces' | 'routes' | 'regions' | 'annotations' | null {
  if (doc.layers.settlements.some((e) => e.id === entityId)) return 'settlements';
  if ((doc.layers.provinces ?? []).some((e) => e.id === entityId)) return 'provinces';
  if (doc.layers.realms.some((e) => e.id === entityId)) return 'realms';
  if (doc.layers.routes.some((e) => e.id === entityId)) return 'routes';
  if (doc.layers.annotations.some((e) => e.id === entityId)) return 'annotations';
  if (doc.layers.regions.some((e) => e.id === entityId)) return 'regions';
  return null;
}

function resolveEntityObject(
  doc: MapDocumentV1,
  layer: 'regions' | 'realms' | 'settlements' | 'routes' | 'annotations',
  entityId: string,
) {
  switch (layer) {
    case 'settlements':
      return doc.layers.settlements.find((s) => s.id === entityId);
    case 'realms':
      return doc.layers.realms.find((r) => r.id === entityId);
    case 'routes':
      return doc.layers.routes.find((r) => r.id === entityId);
    case 'regions':
      return doc.layers.regions.find((r) => r.id === entityId);
    case 'annotations':
      return doc.layers.annotations.find((a) => a.id === entityId);
  }
}

function ensureDocZLayers(doc: MapDocumentV1): ZLayer[] {
  if (doc.zLayers && doc.zLayers.length > 0) {
    return doc.zLayers;
  }
  return doc.scaleKind === 'manor' || doc.scaleKind === 'interior'
    ? createDefaultBuildingZLayers()
    : createDefaultWorldZLayers();
}

function resolveActiveZLayer(doc: MapDocumentV1): ZLayer {
  const layers = ensureDocZLayers(doc);
  const targetId = doc.view.activeZLayerId ?? 'surface';
  return (
    layers.find((l) => l.id === targetId) ??
    layers.find((l) => l.enabled) ??
    layers[0]
  );
}

function resolveActiveBackdrop(
  doc: MapDocumentV1,
  activeLayer: ZLayer,
): BackdropImageConfig | null {
  if (activeLayer.id !== 'surface' && activeLayer.backdrop) {
    return activeLayer.backdrop;
  }
  return activeLayer.id === 'surface' ? (doc.view.backdrop ?? null) : (activeLayer.backdrop ?? null);
}

/**
 * Resolves the smartest Onion Skin reference Z-layer ID for the active layer:
 * - Multi-tier / floor layers: prefers the immediately lower floor (e.g. 3F->2F, 2F->1F),
 *   for underground floors (B1) prefers 1F (closest floor above), and for 1F prefers B1 or 2F.
 * - World/region Z-layers: defaults to `'surface'`.
 */
function resolveSmartOnionSkinTargetId(
  layers: readonly ZLayer[],
  activeLayer: ZLayer,
): string {
  if (activeLayer.kind !== 'floor') {
    return 'surface';
  }
  const candidates = layers.filter((l) => l.enabled && l.id !== activeLayer.id);
  if (candidates.length === 0) {
    return 'surface';
  }
  if (activeLayer.zIndex < 0) {
    // Underground (e.g. B1 -> 1F, B2 -> B1/1F): pick closest floor above
    const above = candidates
      .filter((l) => l.zIndex > activeLayer.zIndex)
      .sort((a, b) => a.zIndex - b.zIndex);
    if (above.length > 0) return above[0].id;
  } else if (activeLayer.zIndex > 0) {
    // Upper floor (e.g. 3F -> 2F, 2F -> 1F): pick immediately lower floor
    const below = candidates
      .filter((l) => l.zIndex < activeLayer.zIndex)
      .sort((a, b) => b.zIndex - a.zIndex);
    if (below.length > 0) return below[0].id;
  } else {
    // Ground floor (1F at zIndex 0): prefer B1 if present, else 2F
    const below = candidates
      .filter((l) => l.zIndex < 0)
      .sort((a, b) => b.zIndex - a.zIndex);
    if (below.length > 0) return below[0].id;
    const above = candidates
      .filter((l) => l.zIndex > 0)
      .sort((a, b) => a.zIndex - b.zIndex);
    if (above.length > 0) return above[0].id;
  }
  return candidates[0].id;
}

function translateRingPoints(pts: readonly Vec2[], dx: number, dy: number): Vec2[] {
  return pts.map((p): Vec2 => [
    Math.round((p[0] + dx) * 100) / 100,
    Math.round((p[1] + dy) * 100) / 100,
  ]);
}

function syncLandmarkArrayWithSettlement(
  landmarks: RenderedCityLandmark[] | undefined,
  settlement: SettlementEntity,
): boolean {
  if (!Array.isArray(landmarks)) return false;
  let touched = false;
  for (const lm of landmarks) {
    if (lm.entityId !== settlement.id) continue;
    const dx = settlement.position[0] - lm.position[0];
    const dy = settlement.position[1] - lm.position[1];
    lm.name = settlement.name;
    lm.summary = settlement.summary;
    lm.position = [settlement.position[0], settlement.position[1]];
    if (Math.abs(dx) > 1e-4 || Math.abs(dy) > 1e-4) {
      lm.footprint = translateRingPoints(lm.footprint, dx, dy);
      if (lm.courtyard) {
        lm.courtyard = translateRingPoints(lm.courtyard, dx, dy);
      }
      if (lm.wings) {
        lm.wings = lm.wings.map((wing) => translateRingPoints(wing, dx, dy));
      }
    }
    const extMeta = settlement.extensions?.['wms.landmark'] as
      | { category?: CityLandmarkCategory }
      | undefined;
    if (extMeta?.category) {
      lm.category = extMeta.category;
    }
    touched = true;
  }
  return touched;
}

function syncStreetLandmarkWithSettlement(
  doc: MapDocumentV1,
  layerId: string,
  settlement: SettlementEntity,
): boolean {
  let touched = false;
  let matchedBlueprintLmId: string | null = null;
  let previousLandmarkName: string | null = null;

  const byLayer = doc.extensions[STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY] as
    | Record<string, StreetLayoutScene>
    | undefined;
  if (byLayer && byLayer[layerId]) {
    const existingLm = (byLayer[layerId].landmarks ?? []).find(
      (lm) => lm.entityId === settlement.id,
    );
    if (existingLm) {
      matchedBlueprintLmId = existingLm.id;
      previousLandmarkName = existingLm.name;
    }
    if (syncLandmarkArrayWithSettlement(byLayer[layerId].landmarks, settlement)) {
      touched = true;
    }
  }
  const primary = doc.extensions[STREET_LAYOUT_EXTENSION_KEY] as
    | unknown
    | undefined as StreetLayoutScene | undefined;
  if (primary) {
    if (!matchedBlueprintLmId) {
      const existingLm = (primary.landmarks ?? []).find(
        (lm) => lm.entityId === settlement.id,
      );
      if (existingLm) {
        matchedBlueprintLmId = existingLm.id;
        previousLandmarkName = existingLm.name;
      }
    }
    if (syncLandmarkArrayWithSettlement(primary.landmarks, settlement)) {
      touched = true;
    }
  }
  const mirrorIdx = doc.layers.settlements.findIndex((s) => s.id === settlement.id);
  if (mirrorIdx >= 0) {
    if (!previousLandmarkName) {
      previousLandmarkName = doc.layers.settlements[mirrorIdx].name;
    }
    doc.layers.settlements[mirrorIdx] = deepClone(settlement);
    touched = true;
  }

  // Keep persisted wms.cityBlueprint in sync as single source of truth so reshaping preserves user edits
  const savedBp = doc.extensions[CITY_BLUEPRINT_EXTENSION_KEY] as
    | unknown
    | undefined as CityBlueprintSpec | undefined;
  if (savedBp && Array.isArray(savedBp.landmarks)) {
    const extMeta = settlement.extensions?.['wms.landmark'] as
      | { category?: CityLandmarkCategory; blueprintLandmarkId?: string }
      | undefined;
    const targetBpId = extMeta?.blueprintLandmarkId ?? matchedBlueprintLmId;
    let bpLm = savedBp.landmarks.find(
      (lm) =>
        lm.id === settlement.id ||
        (targetBpId !== null && lm.id === targetBpId),
    );
    if (!bpLm && previousLandmarkName) {
      bpLm = savedBp.landmarks.find(
        (lm) =>
          lm.name === previousLandmarkName &&
          (!lm.tierId || lm.tierId === layerId || layerId === 'surface'),
      );
    }
    if (bpLm) {
      bpLm.name = settlement.name;
      bpLm.summary = settlement.summary;
      if (extMeta?.category) {
        bpLm.category = extMeta.category;
      }
      touched = true;
    }
  }

  return touched;
}

function removeStreetLandmarkByEntityId(
  doc: MapDocumentV1,
  layerId: string,
  entityId: string,
): boolean {
  let touched = false;
  let removedLmId: string | null = null;
  let removedLmName: string | null = null;

  const byLayer = doc.extensions[STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY] as
    | Record<string, StreetLayoutScene>
    | undefined;
  if (byLayer && byLayer[layerId] && Array.isArray(byLayer[layerId].landmarks)) {
    const match = byLayer[layerId].landmarks!.find((lm) => lm.entityId === entityId);
    if (match) {
      removedLmId = match.id;
      removedLmName = match.name;
    }
    const before = byLayer[layerId].landmarks!.length;
    byLayer[layerId].landmarks = byLayer[layerId].landmarks!.filter(
      (lm) => lm.entityId !== entityId,
    );
    if (byLayer[layerId].landmarks!.length !== before) touched = true;
  }
  const primary = doc.extensions[STREET_LAYOUT_EXTENSION_KEY] as
    | unknown
    | undefined as StreetLayoutScene | undefined;
  if (primary && Array.isArray(primary.landmarks)) {
    if (!removedLmId) {
      const match = primary.landmarks.find((lm) => lm.entityId === entityId);
      if (match) {
        removedLmId = match.id;
        removedLmName = match.name;
      }
    }
    const before = primary.landmarks.length;
    primary.landmarks = primary.landmarks.filter((lm) => lm.entityId !== entityId);
    if (primary.landmarks.length !== before) touched = true;
  }
  const beforeMirror = doc.layers.settlements.length;
  const mirrorMatch = doc.layers.settlements.find((s) => s.id === entityId);
  if (mirrorMatch && !removedLmName) {
    removedLmName = mirrorMatch.name;
  }
  doc.layers.settlements = doc.layers.settlements.filter((s) => s.id !== entityId);
  if (doc.layers.settlements.length !== beforeMirror) touched = true;

  const savedBp = doc.extensions[CITY_BLUEPRINT_EXTENSION_KEY] as
    | unknown
    | undefined as CityBlueprintSpec | undefined;
  if (savedBp && Array.isArray(savedBp.landmarks)) {
    const beforeBp = savedBp.landmarks.length;
    savedBp.landmarks = savedBp.landmarks.filter((lm) => {
      if (lm.id === entityId) return false;
      if (removedLmId && lm.id === removedLmId) return false;
      if (
        removedLmName &&
        lm.name === removedLmName &&
        (!lm.tierId || lm.tierId === layerId || layerId === 'surface')
      ) {
        return false;
      }
      return true;
    });
    if (savedBp.landmarks.length !== beforeBp) touched = true;
  }

  return touched;
}

function computeDynamicMinZoom(
  vp: ViewportTransform,
  sc: RenderScene,
): number {
  const vw = Math.max(120, vp.viewportWidth || 1280);
  const vh = Math.max(120, vp.viewportHeight || 720);
  const sw = Math.max(1, sc.width || 1600);
  const sh = Math.max(1, sc.height || 1000);
  const fitScale = Math.min((vw - 24) / sw, (vh - 24) / sh);
  return Math.min(0.25, Math.max(0.08, fitScale * 0.85));
}

function isSelectionValidInDoc(
  sel: EntitySelection | null,
  doc: MapDocumentV1,
  scene: RenderScene,
  overlaysByNs: Record<string, TransientOverlayPin[]>,
): boolean {
  if (!sel) return false;
  const activeLayer = resolveActiveZLayer(doc);
  switch (sel.layer) {
    case 'settlements':
      return (
        doc.layers.settlements.some((s) => s.id === sel.entityId) ||
        (activeLayer.settlements ?? []).some((s) => s.id === sel.entityId)
      );
    case 'routes':
      if (sel.entityId.startsWith('monumental-street:')) {
        const sid = sel.entityId.slice('monumental-street:'.length);
        return Boolean(scene.streetLayout?.streets?.some((s) => s.id === sid));
      }
      return (
        doc.layers.routes.some((r) => r.id === sel.entityId) ||
        (activeLayer.routes ?? []).some((r) => r.id === sel.entityId)
      );
    case 'realms':
      return doc.layers.realms.some((r) => r.id === sel.entityId);
    case 'provinces':
      return (doc.layers.provinces ?? []).some((p) => p.id === sel.entityId);
    case 'regions':
      return doc.layers.regions.some((r) => r.id === sel.entityId);
    case 'annotations':
      return (
        doc.layers.annotations.some((a) => a.id === sel.entityId) ||
        (activeLayer.annotations ?? []).some((a) => a.id === sel.entityId)
      );
    case 'overlays':
      return Object.values(overlaysByNs)
        .flat()
        .some((p) => p.id === sel.entityId);
  }
}

function preserveViewPreferencesAcrossUndo(
  restoredDoc: MapDocumentV1,
  currentDoc: MapDocumentV1,
): MapDocumentV1 {
  const restoredLayers = ensureDocZLayers(restoredDoc);
  const currentActiveZ = currentDoc.view.activeZLayerId ?? 'surface';
  const keepCurrentZ = restoredLayers.some(
    (l) => l.id === currentActiveZ && l.enabled,
  );
  const nextActiveZLayerId = keepCurrentZ
    ? currentActiveZ
    : (restoredDoc.view.activeZLayerId ?? 'surface');

  // Preserve backdrop opacity/brightness when the restored doc keeps the same backdrop image
  let nextBackdrop = restoredDoc.view.backdrop;
  if (
    nextBackdrop &&
    currentDoc.view.backdrop &&
    nextBackdrop.hash === currentDoc.view.backdrop.hash
  ) {
    nextBackdrop = {
      ...nextBackdrop,
      opacity: currentDoc.view.backdrop.opacity,
      brightness: currentDoc.view.backdrop.brightness,
    };
  }

  let nextZLayers = restoredDoc.zLayers;
  if (nextZLayers && currentDoc.zLayers) {
    nextZLayers = nextZLayers.map((zl) => {
      if (!zl.backdrop) return zl;
      const curMatch = currentDoc.zLayers?.find((cl) => cl.id === zl.id);
      if (curMatch?.backdrop && curMatch.backdrop.hash === zl.backdrop.hash) {
        return {
          ...zl,
          backdrop: {
            ...zl.backdrop,
            opacity: curMatch.backdrop.opacity,
            brightness: curMatch.backdrop.brightness,
          },
        };
      }
      return zl;
    });
  }

  return {
    ...restoredDoc,
    ...(nextZLayers ? { zLayers: nextZLayers } : {}),
    view: {
      ...restoredDoc.view,
      themeId: currentDoc.view.themeId,
      layerVisibility: { ...currentDoc.view.layerVisibility },
      activeZLayerId: nextActiveZLayerId,
      onionSkin: currentDoc.view.onionSkin
        ? { ...currentDoc.view.onionSkin }
        : restoredDoc.view.onionSkin,
      backdrop: nextBackdrop,
    },
  };
}

function buildRegularPolygonRing(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  sides = 24,
): Vec2[] {
  const ring: Vec2[] = [];
  for (let i = 0; i < sides; i += 1) {
    const angle = (i / sides) * Math.PI * 2;
    ring.push([
      Math.round((cx + Math.cos(angle) * rx) * 100) / 100,
      Math.round((cy + Math.sin(angle) * ry) * 100) / 100,
    ]);
  }
  if (ring.length > 0) {
    ring.push([ring[0][0], ring[0][1]]);
  }
  return ring;
}

function buildLocalFloorLandmarkBriefing(
  doc: MapDocumentV1,
  scene: RenderScene,
  activeLayer: ZLayer,
  stl: SettlementEntity,
): string {
  const lines: string[] = [];
  const extLandmark = stl.extensions?.['wms.landmark'] as
    | { category?: CityLandmarkCategory; size?: string }
    | undefined;
  const matchedRendered = scene.streetLayout?.landmarks?.find(
    (lm) => lm.entityId === stl.id,
  );
  const category = extLandmark?.category ?? matchedRendered?.category;
  const categoryLabel =
    category && CITY_LANDMARK_CATEGORY_META[category]
      ? CITY_LANDMARK_CATEGORY_META[category].labelZh
      : '城内建筑地标';

  lines.push(
    `【${stl.name}】位于「${doc.meta.title}」的 ${activeLayer.label}，属于「${categoryLabel}」类重要地标。`,
  );

  const summary = stl.summary?.trim() || matchedRendered?.summary?.trim();
  if (summary) {
    lines.push(`场景风貌：${summary}`);
  }

  // Nearby landmarks on the same floor
  const others = (activeLayer.settlements ?? [])
    .filter((s) => s.id !== stl.id)
    .map((s) => ({
      name: s.name,
      dist: Math.hypot(s.position[0] - stl.position[0], s.position[1] - stl.position[1]),
    }))
    .sort((a, b) => a.dist - b.dist)
    .slice(0, 3);
  if (others.length > 0) {
    const unit = doc.coordinateSystem.scale.units;
    const upl = doc.coordinateSystem.scale.unitsPerLogicalUnit;
    const formatted = others
      .map((o) => {
        const real = Math.max(1, Math.round(o.dist * upl));
        return `${o.name}（约 ${real} ${unit}）`;
      })
      .join('、');
    lines.push(`同层邻近地标：${formatted}。`);
  }

  // Named streets on this floor
  const namedStreets = (scene.streetLayout?.streets ?? [])
    .filter((st) => Boolean(st.name?.trim()))
    .map((st) => st.name!.trim());
  const uniqueStreets = Array.from(new Set(namedStreets)).slice(0, 3);
  if (uniqueStreets.length > 0) {
    lines.push(`周边地标街道：${uniqueStreets.join('、')}。`);
  }

  // Nearest vertical access (stairs / elevator / ramp / portal)
  const links = scene.streetLayout?.verticalLinks ?? [];
  if (links.length > 0) {
    const nearest = [...links]
      .map((link) => ({
        link,
        dist: Math.hypot(
          link.position[0] - stl.position[0],
          link.position[1] - stl.position[1],
        ),
      }))
      .sort((a, b) => a.dist - b.dist)
      .slice(0, 2);
    const linkDesc = nearest
      .map(({ link }) => link.label || '垂直阶梯')
      .join('、');
    lines.push(`最近垂直连通设施：${linkDesc}（可直通相邻楼层）。`);
  }

  return lines.join('\n');
}

async function decodeBlobToCanvasSource(
  blob: Blob,
): Promise<ImageBitmap | HTMLImageElement | null> {
  if (typeof createImageBitmap === 'function') {
    try {
      return await createImageBitmap(blob);
    } catch {
      // Fallback to HTMLImageElement below
    }
  }
  if (typeof Image === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return null;
  }
  return new Promise<HTMLImageElement | null>((resolve) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(null);
    };
    img.src = url;
  });
}

async function decodeUrlToCanvasSource(url: string): Promise<HTMLImageElement | null> {
  if (typeof Image === 'undefined') return null;
  return new Promise<HTMLImageElement | null>((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

function closeCanvasSource(source: CanvasImageSource | null): void {
  if (!source || typeof source !== 'object') return;
  const maybeClose = (source as { close?: () => void }).close;
  if (typeof maybeClose === 'function') {
    try {
      maybeClose.call(source);
    } catch {
      // Ignore already-closed bitmap
    }
  }
}

function resolveProceduralCityTheme(
  currentTheme: ThemeId,
  eraPreset?: EraPresetId,
): ThemeId {
  if (currentTheme !== 'tracing-overlay') {
    return currentTheme;
  }
  return eraPreset === 'modern' ? 'modern-atlas' : 'parchment-fantasy';
}

function pickPreferredTierIdForWorldbookLandmark(
  tiers: readonly CityTierSpec[],
  category: CityLandmarkCategory,
): string {
  if (tiers.length === 0) return 'floor-1f';
  const sortedAsc = [...tiers].sort((a, b) => a.zIndex - b.zIndex);
  const aboveGround = sortedAsc.filter((t) => t.zIndex >= 0);
  const underground = sortedAsc.filter((t) => t.zIndex < 0);
  const ground = aboveGround[0] ?? sortedAsc[0];
  const top = aboveGround[aboveGround.length - 1] ?? sortedAsc[sortedAsc.length - 1];
  const mid =
    aboveGround.length >= 3
      ? aboveGround[Math.floor(aboveGround.length / 2)]
      : aboveGround[aboveGround.length - 1] ?? ground;

  if (category === 'black_market' && underground.length > 0) {
    return underground[underground.length - 1].id;
  }
  if (category === 'palace' || category === 'cathedral') {
    return top.id;
  }
  if (
    category === 'alchemy_guild' ||
    category === 'academy' ||
    category === 'library' ||
    category === 'market'
  ) {
    return mid.id;
  }
  return ground.id;
}

/**
 * Builds a clean, lore-authentic `CityBlueprintSpec` directly from a matched
 * `WorldbookCityQueryResult` with ZERO fake built-in preset names (`presetId` cleared).
 */
export function buildCityBlueprintFromWorldbookQuery(
  queryRes: WorldbookCityQueryResult,
  options: {
    cityTitle: string;
    settlementKind: SettlementKind;
    preferredStackMode?: CityStackMode;
  },
): CityBlueprintSpec {
  const cleanTitle =
    stripCityMapSuffixes(options.cityTitle) ||
    options.cityTitle.trim() ||
    queryRes.cityName;
  const displayTitle = options.cityTitle.trim() || cleanTitle;
  const nextPrompt = queryRes.promptForBlueprint || queryRes.aggregatedText;
  const parsed = parseCityBlueprintPrompt(nextPrompt, {
    title: cleanTitle,
    settlementKind: options.settlementKind,
    preferredStackMode: options.preferredStackMode ?? 'single',
  });

  // Populate landmarks strictly from real worldbook entries (never fallback to fake preset names)
  const realLandmarks: CityLandmarkSpec[] = [];
  const seenLmKeys = new Set<string>();
  let lmSeq = 1;

  for (const lm of queryRes.landmarks) {
    const cleanName = lm.name.trim();
    const key = cleanName.toLowerCase();
    if (!cleanName || seenLmKeys.has(key)) continue;
    seenLmKeys.add(key);
    const meta = CITY_LANDMARK_CATEGORY_META[lm.category];
    realLandmarks.push({
      id: `wb_lm_${lmSeq++}`,
      name: cleanName,
      category: lm.category,
      tierId: pickPreferredTierIdForWorldbookLandmark(parsed.tiers, lm.category),
      size: meta?.defaultSize ?? 'medium',
      districtHint: meta?.defaultDistrict,
      ...(lm.ringHint ? { ringHint: lm.ringHint } : {}),
      ...(lm.compassHint ? { compassHint: lm.compassHint } : {}),
      summary: lm.summary ?? meta?.defaultSummary,
    });
  }

  // Only if worldbook yielded no explicit landmarks, adopt parsed landmarks that literally appear in the worldbook prompt
  if (realLandmarks.length === 0 && nextPrompt) {
    const promptLower = nextPrompt.toLowerCase();
    for (const plm of parsed.landmarks) {
      const cleanName = plm.name.trim();
      const key = cleanName.toLowerCase();
      if (!cleanName || seenLmKeys.has(key) || !promptLower.includes(key)) continue;
      seenLmKeys.add(key);
      realLandmarks.push({
        ...plm,
        id: `wb_lm_${lmSeq++}`,
      });
    }
  }

  const realStreets: CityNamedStreetSpec[] = [];
  const seenStreetKeys = new Set<string>();
  const groundTierId =
    (parsed.tiers.find((t) => t.zIndex === 0) ?? parsed.tiers[0])?.id ?? 'floor-1f';
  let stSeq = 1;

  if (queryRes.namedStreetHints && queryRes.namedStreetHints.length > 0) {
    for (const stHint of queryRes.namedStreetHints) {
      const clean = stHint.name.trim();
      const key = clean.toLowerCase();
      if (!clean || seenStreetKeys.has(key)) continue;
      seenStreetKeys.add(key);
      const stStyle = stHint.style && stHint.style !== 'normal' ? stHint.style : undefined;
      realStreets.push({
        id: `wb_st_${stSeq++}`,
        name: clean,
        tierId: groundTierId,
        kind: stHint.kind ?? (realStreets.length === 0 || stStyle ? 'arterial' : 'street'),
        ...(stStyle ? { style: stStyle } : {}),
        ...(stHint.connectsFrom ? { connectsFrom: stHint.connectsFrom } : {}),
        ...(stHint.connectsTo ? { connectsTo: stHint.connectsTo } : {}),
        ...(stHint.widthMeters !== undefined ? { widthMeters: stHint.widthMeters } : {}),
        ...(stHint.summary ? { summary: stHint.summary } : {}),
      });
    }
  } else {
    for (const stName of queryRes.streets) {
      const clean = stName.trim();
      const key = clean.toLowerCase();
      if (!clean || seenStreetKeys.has(key)) continue;
      seenStreetKeys.add(key);
      realStreets.push({
        id: `wb_st_${stSeq++}`,
        name: clean,
        tierId: groundTierId,
        kind: realStreets.length === 0 ? 'arterial' : 'street',
      });
    }
  }

  const normalized = normalizeCityBlueprintSpec(
    {
      title: displayTitle,
      settlementKind: options.settlementKind,
      stackMode: parsed.stackMode,
      tiers: parsed.tiers,
      morphology: queryRes.suggestedMorphology ?? parsed.morphology,
      wallRings:
        queryRes.suggestedWallRings !== undefined
          ? queryRes.suggestedWallRings
          : parsed.wallRings,
      waterFeatureMode: queryRes.suggestedWaterMode ?? parsed.waterFeatureMode,
      cityScale: queryRes.suggestedCityScale ?? parsed.cityScale,
      prosperity: queryRes.suggestedProsperity ?? parsed.prosperity,
      landmarks: realLandmarks,
      namedStreets: realStreets,
      ...(queryRes.districts.length > 0 ? { districts: queryRes.districts } : {}),
      rawPrompt: nextPrompt,
    },
    {
      title: displayTitle,
      settlementKind: options.settlementKind,
    },
  );
  delete normalized.presetId;
  return normalized;
}

export function collectOtherOverworldSettlementNames(
  parentDoc: MapDocumentV1 | null | undefined,
  excludeSettlementId?: string | null,
  excludeCityTitle?: string | null,
): string[] {
  if (!parentDoc) return [];
  const activeKeys = new Set<string>();
  if (excludeCityTitle) {
    const stripped = stripCityMapSuffixes(excludeCityTitle).trim().toLowerCase();
    if (stripped) activeKeys.add(stripped);
    const raw = excludeCityTitle.trim().toLowerCase();
    if (raw) activeKeys.add(raw);
  }
  const names: string[] = [];
  const seen = new Set<string>();
  const push = (id: string, name: string) => {
    if (excludeSettlementId && id === excludeSettlementId) return;
    const clean = name.trim();
    if (!clean) return;
    const lower = clean.toLowerCase();
    if (activeKeys.has(lower) || seen.has(lower)) return;
    seen.add(lower);
    names.push(clean);
  };
  for (const s of parentDoc.layers.settlements) {
    push(s.id, s.name);
  }
  for (const zl of parentDoc.zLayers ?? []) {
    for (const s of zl.settlements ?? []) {
      push(s.id, s.name);
    }
  }
  return names;
}

function resolveParentSettlementNameForNode(
  manifest: AtlasManifest,
  nodeId: string,
  allNodes: Record<string, MapDocumentV1>,
): string | null {
  const stub = manifest.nodes[nodeId];
  if (!stub?.parentNodeId || stub.parentAnchorRef?.layer !== 'settlements') {
    return null;
  }
  const parentDoc = allNodes[stub.parentNodeId];
  if (!parentDoc) return null;
  const entityId = stub.parentAnchorRef.entityId;
  const surfaceMatch = parentDoc.layers.settlements.find((s) => s.id === entityId);
  if (surfaceMatch?.name) return surfaceMatch.name;
  for (const zl of parentDoc.zLayers ?? []) {
    const zMatch = (zl.settlements ?? []).find((s) => s.id === entityId);
    if (zMatch?.name) return zMatch.name;
  }
  return null;
}

const ROAD_DENSITY_TOAST_LABELS: Record<RoadDensityTier, string> = {
  sparse: '精简主干',
  standard: '标准路网',
  dense: '繁华密网',
};

const OPTIONAL_LAYER_DEFAULTS: Record<OptionalLayerId, boolean> = {
  contours: false,
  hypsometric: false,
  reliefStamps: true,
  vegetation: true,
  farmland: true,
};

function computeSceneFitViewport(
  scene: RenderScene,
  viewportWidth: number,
  viewportHeight: number,
  worldPadding = 24,
): ViewportTransform {
  if (scene.streetLayout) {
    const outerRing =
      scene.streetLayout.walls?.[0]?.outerRing ?? scene.streetLayout.wall?.outerRing;
    let contentBounds: BBox | undefined;
    if (outerRing && outerRing.length >= 3) {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (let i = 0; i < outerRing.length; i += 1) {
        const [x, y] = outerRing[i];
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
      if (Number.isFinite(minX) && maxX > minX && maxY > minY) {
        contentBounds = [minX, minY, maxX, maxY];
      }
    }
    return fitCitySceneToViewport(
      scene.width,
      scene.height,
      viewportWidth,
      viewportHeight,
      contentBounds ? { contentBounds } : undefined,
    );
  }
  return fitSceneToViewport(
    scene.width,
    scene.height,
    viewportWidth,
    viewportHeight,
    worldPadding,
  );
}

const ERA_TOAST_LABELS: Record<EraPresetId, string> = {
  fantasy: '奇幻古典',
  steam: '蒸汽工业',
  modern: '现代近未来',
  mixed: '自由混搭',
};

function createInitialStudioBundle(): {
  config: StudioRuntimeConfig;
  document: MapDocumentV1;
  scene: RenderScene;
  atlasManifest: AtlasManifest;
} {
  const launch = parseUrlLaunchOptions(
    typeof window !== 'undefined' ? window.location.search : '',
  );
  const initialSeed = launch.seed ?? DEFAULT_STUDIO_SEED;
  const initialTheme: ThemeId = launch.theme ?? DEFAULT_THEME_ID;

  let doc = generateDocument(initialSeed, undefined, {
    themeId: initialTheme,
  });

  if (launch.layers || launch.hideLayers) {
    doc = {
      ...doc,
      view: {
        ...doc.view,
        layerVisibility: applyUrlLayerVisibility(doc.view.layerVisibility, launch),
      },
    };
  }

  let scene = buildRenderScene(doc);
  if (launch.snapshot) {
    const hasSnap =
      launch.snapshot === 'base' ||
      doc.timeline.snapshots.some((s) => s.id === launch.snapshot);
    if (hasSnap) {
      const switched = switchSnapshot(doc, launch.snapshot);
      doc = switched.document;
      scene = switched.scene;
    }
  }

  const atlasManifest = createAtlasManifest(doc);

  const config: StudioRuntimeConfig = {
    mode: launch.mode,
    controls: launch.controls,
    parentOrigin: launch.parentOrigin,
    locale: launch.locale,
    initialFocus: launch.focus,
    initialSnapshot: launch.snapshot,
    explicitSeedProvided: Boolean(launch.seed),
  };

  return { config, document: doc, scene, atlasManifest };
}

export interface UseMapStudioReturn {
  // Core document & scene
  document: MapDocumentV1;
  scene: RenderScene;
  theme: ThemeTokens;
  revision: number;
  hasManualEdits: boolean;

  // Infinite Atlas Tree & Lazy Drill-down
  atlasManifest: AtlasManifest;
  activeNodeId: string;
  activeParentSettlementName: string | null;
  atlasBreadcrumb: MapNodeStub[];
  materializedNodes: MapNodeStub[];
  nodesById: Record<string, MapDocumentV1>;
  getNodeDocument: (nodeId: string) => MapDocumentV1 | null;
  getChildNodeForEntity: (
    entityId: string,
    layer?: MapNodeParentAnchorRef['layer'],
  ) => MapNodeStub | null;
  createAndEnterChildNode: (
    anchorRef: MapNodeParentAnchorRef,
    options?: {
      title?: string;
      scaleKind?: MapScaleKind;
      generatorId?: string;
      backdropFile?: File;
      cityBlueprint?: CityBlueprintSpec;
    },
  ) => Promise<void>;
  enterChildNode: (nodeId: string) => void;
  navigateToAtlasNode: (nodeId: string) => void;
  navigateToParentNode: () => void;
  rerollStreetLayout: () => boolean;
  rerollChildCityNode: (childNodeId: string) => boolean;
  rebuildCurrentCityFromWorldbook: () => boolean;
  cityBlueprintModalState: CityBlueprintModalState;
  openCityBlueprintModal: (opts: {
    mode: CityBlueprintModalMode;
    targetSettlementId?: string | null;
    targetChildNodeId?: string | null;
  }) => void;
  closeCityBlueprintModal: () => void;
  generateCityFromBlueprint: (
    blueprint: CityBlueprintSpec,
    options?: { seed?: string },
  ) => Promise<boolean>;
  addCustomCityFloor: (
    label?: string,
    options?: { underground?: boolean },
  ) => string | null;

  // Smart Road Completion, Era Settlements & Scale Calibration / Two-Point Calibration
  smartCompleteRoadNetwork: (options?: {
    density?: RoadDensityTier;
  }) => { created: number; skipped: number };
  rebuildRoadNetworkFromTerrain: (options?: {
    density?: RoadDensityTier;
  }) => { removed: number; created: number };
  populateEraSettlements: () => { settlementsAdded: number; routesAdded: number };
  scalePopoverOpen: boolean;
  openScalePopover: () => void;
  closeScalePopover: () => void;
  toggleScalePopover: () => void;
  twoPointCalibration: TwoPointCalibrationState;
  startTwoPointCalibration: () => void;
  pickTwoPointCalibrationPoint: (worldPoint: Vec2) => void;
  resetTwoPointCalibrationPoints: () => void;
  cancelTwoPointCalibration: () => void;
  applyScaleUpdate: (
    input: Omit<ScaleUpdateMutation, 'type'>,
    customSummary?: string,
  ) => boolean;
  createNewProvince: (options?: {
    name?: string;
    realmId?: string | null;
    color?: string;
  }) => string | null;

  // Era Preset
  eraPreset: EraPresetId;
  setEraPreset: (preset: EraPresetId) => void;

  // Ultra-HD Backdrop Image Ingestion & Controls
  activeBackdrop: BackdropImageConfig | null;
  backdropImportState: BackdropImportState;
  backdropOverviewImage: CanvasImageSource | null;
  backdropLiveImage: CanvasImageSource | null;
  backdropVersion: number;
  resolveBackdropTileImage: (hash: string) => CanvasImageSource | null;
  peekBackdropTileImage: (hash: string) => CanvasImageSource | null;
  pinVisibleBackdropTiles: (hashes: ReadonlySet<string>) => void;
  loadBackdropHighResImage: () => Promise<{
    source: CanvasImageSource;
    width: number;
    height: number;
    isNativeFullRes: boolean;
    release: () => void;
  } | null>;
  importBackdropImage: (
    file: File,
    options?: {
      mode?: BackdropImportMode;
      autoSwitchTracing?: boolean;
      preserveUndo?: boolean;
      clearStreetLayout?: boolean;
    },
  ) => Promise<void>;
  pendingBackdropReplace: PendingBackdropReplaceState | null;
  requestReplaceCityBackdrop: (
    file: File,
    options?: { mode?: BackdropImportMode; autoSwitchTracing?: boolean },
  ) => void;
  confirmBackdropReplace: () => void;
  cancelBackdropReplace: () => void;
  updateBackdropConfig: (
    patch: Partial<
      Pick<
        BackdropImageConfig,
        'opacity' | 'brightness' | 'calibratedUnitsPerLogicalUnit'
      >
    >,
  ) => void;
  removeBackdropImage: () => void;
  switchToTracingOverlay: () => void;

  // Realm Polygon, Hand-Drawn Geography & Magic Wand Drawing
  polygonDraft: Vec2[];
  appendPolygonDraftPoint: (point: Vec2) => void;
  popPolygonDraftPoint: () => void;
  clearPolygonDraft: () => void;
  commitPolygonDraft: () => boolean;
  geoDraft: Vec2[];
  appendGeoDraftPoint: (point: Vec2) => void;
  popGeoDraftPoint: () => void;
  clearGeoDraft: () => void;
  commitGeoDraft: () => boolean;
  runMagicWandAtPoint: (worldPoint: Vec2) => Promise<boolean>;

  // Session-Wide Mounted Worldbook & 0-Cost Geography Empower
  mountedWorldbook: WorldbookGeoIndex | null;
  mountWorldbookFile: (file: File) => Promise<WorldbookGeoIndex | null>;
  mountWorldbookText: (raw: string, name?: string) => WorldbookGeoIndex | null;
  clearMountedWorldbook: () => void;
  applyMountedWorldbookToWorld: (options?: { forceSculptOnBackdrop?: boolean }) => {
    modifiedCells: number;
    settlementsAdded: number;
    realmsAdded: number;
    riversAdded: number;
    lakesAdded: number;
    routesAdded: number;
  } | null;

  // AI Visual Map Extraction Modal & 1:1 Drag-Crop
  aiExtractOpen: boolean;
  openAiExtract: () => void;
  closeAiExtract: () => void;
  aiCropMode: boolean;
  aiCropRect: BBox | null;
  startAiCropSelection: () => void;
  completeAiCropSelection: (worldRect: BBox) => void;
  cancelAiCropSelection: () => void;
  clearAiCropRect: () => void;
  applyAiExtractPayload: (
    payload: AiMapExtractPayload,
    options?: { proximityThreshold?: number },
  ) => AiExtractMergePlan;

  // Full-Auto BYOK AI Vision Extraction & Top Banner Prompt
  aiAutoState: AiAutoExtractionState;
  aiAutoChunkLogs: AiAutoChunkLogEntry[];
  startAutoAiExtraction: (
    config: AiVisionProviderConfig,
    mode: AiAutoExtractionMode,
    knownPlaces?: string[],
  ) => Promise<RunAutoAiMapExtractionSummary | null>;
  stopAutoAiExtraction: () => void;
  setAiAutoMode: (mode: AiAutoExtractionMode) => void;
  setAiAutoKnownPlaces: (places: string[], worldbookName: string | null) => void;
  clearAiAutoSummary: () => void;
  aiGeoState: AiGeographyExtractionState;
  startAutoAiGeographyExtraction: (config: AiVisionProviderConfig) => Promise<boolean>;
  stopAutoAiGeographyExtraction: () => void;
  clearAiGeoStatus: () => void;
  backdropAiHintDismissed: boolean;
  dismissBackdropAiHint: () => void;

  // Vertical Z-Layers & Onion Skin
  zLayers: ZLayer[];
  activeZLayerId: string;
  activeZLayer: ZLayer;
  enableZLayer: (kind: ZLayerKind, label?: string) => void;
  setActiveZLayer: (layerId: string) => void;
  onionSkin: OnionSkinConfig;
  toggleOnionSkin: () => void;
  setOnionSkinOpacity: (opacity: number) => void;
  upsertActiveZLayerAnnotation: (
    annotation: Omit<AnnotationEntity, 'id'> & { id?: string },
  ) => string | null;
  removeActiveZLayerAnnotation: (id: string) => void;
  upsertActiveZLayerSettlement: (
    settlement: Omit<SettlementEntity, 'id'> & { id?: string },
  ) => string | null;
  removeActiveZLayerSettlement: (id: string) => void;
  upsertActiveZLayerRoute: (
    route: Omit<RouteEntity, 'id'> & { id?: string },
  ) => string | null;
  removeActiveZLayerRoute: (id: string) => void;

  // Mode & layout
  mode: AppMode;
  isEmbed: boolean;
  isReadOnly: boolean;
  controls: StudioRuntimeConfig['controls'];
  leftPanelOpen: boolean;
  setLeftPanelOpen: (open: boolean) => void;
  leftPanelTab: LeftPanelTab;
  setLeftPanelTab: (tab: LeftPanelTab) => void;
  generateDrawerOpen: boolean;
  setGenerateDrawerOpen: (open: boolean) => void;
  layersSearchOpen: boolean;
  setLayersSearchOpen: (open: boolean) => void;
  layersSearchFocusToken: number;
  openLayersSearch: (focusInput?: boolean) => void;
  mobileSheetRequest: {
    tab: 'generate' | 'layers' | 'timeline' | 'inspector';
    seq: number;
  } | null;
  requestMobileSheetTab: (
    tab: 'generate' | 'layers' | 'timeline' | 'inspector',
  ) => void;
  panelsHidden: boolean;
  setPanelsHidden: (hidden: boolean) => void;
  togglePanelsHidden: () => void;
  setMode: (nextMode: AppMode) => void;

  // Import/Export modal & drafts
  importExportOpen: boolean;
  importExportTab: ImportExportTab;
  openImportExport: (tab?: ImportExportTab) => void;
  closeImportExport: () => void;
  saveState: SaveIndicatorState;
  savedDrafts: MapSummary[];
  refreshSavedDrafts: () => Promise<void>;
  loadSavedDraft: (id: string) => Promise<void>;
  deleteSavedDraft: (id: string) => Promise<void>;
  exportProjectFile: () => Promise<void>;
  exportBaseMapFile: () => void;
  exportZipArchive: () => Promise<void>;
  exportLightweightSyncBundle: (selectedNodeIds?: string[]) => Promise<void>;
  exportLightweightWorldLoomBundle: (selectedNodeIds?: string[]) => Promise<void>;
  estimateAtlasExportSizes: (selectedNodeIds?: string[]) => Promise<{
    zipBytes: number;
    lightweightJsonBytes: number;
    nodeCount: number;
    assetCount: number;
  }>;
  importProjectFileViaPicker: () => Promise<{ ok: boolean; error?: string; warnings?: string[] }>;
  importProjectFileBlob: (
    file: ImportFileLike | ImportableWorldMapFile,
  ) => Promise<{ ok: boolean; error?: string; warnings?: string[] }>;
  generateLocationBriefing: (query: {
    layer: 'settlements' | 'realms' | 'regions';
    entityId: string;
    locale?: 'zh' | 'en';
  }) => string | null;

  // Viewport
  viewport: ViewportTransform;
  setViewportDirect: (next: ViewportTransform) => void;
  handleViewportResize: (width: number, height: number) => void;
  zoomByFactor: (factor: number, focalScreenPoint?: Vec2) => void;
  zoomToScale: (targetScale: number, animate?: boolean) => void;
  fitToScreen: (animate?: boolean) => void;
  focusEntity: (
    layer: 'regions' | 'realms' | 'provinces' | 'settlements' | 'routes' | 'annotations',
    entityId: string,
    options?: { zoom?: number; highlight?: boolean; animate?: boolean },
  ) => { focused: boolean; bounds?: [number, number, number, number] };

  // Tools & Selection
  activeTool: StudioTool;
  setActiveTool: (tool: StudioTool) => void;
  toolSettings: ToolSettings;
  updateToolSettings: (patch: Partial<ToolSettings>) => void;
  touchBrushHintDismissed: boolean;
  dismissTouchBrushHint: () => void;
  routeDraft: RouteDraftState | null;
  setRouteDraft: (draft: RouteDraftState | null) => void;
  selection: EntitySelection | null;
  setSelection: (sel: EntitySelection | null) => void;
  hoveredEntityId: string | null;
  setHoveredEntityId: (id: string | null) => void;
  highlightedEntityIds: ReadonlySet<string>;
  highlightColors: ReadonlyMap<string, string>;
  clearHighlights: () => void;

  // Transient Living World overlays
  overlaysByNamespace: Record<string, TransientOverlayPin[]>;
  allOverlays: TransientOverlayPin[];
  clearOverlayNamespace: (namespace?: string) => number;

  // Unified mutations, brush strokes, undo/redo, timeline & generator
  runMutation: (
    mutation: WorldMutation,
    options?: ApplyMutationOptions,
  ) => MutationResult;
  recomputeTerrainHydrology: (recomputeBiomes?: boolean) => void;
  beginBrushStroke: () => void;
  applyBrushStep: (mutation: WorldMutation, summary: string) => void;
  endBrushStroke: () => void;
  canUndo: boolean;
  canRedo: boolean;
  undo: () => void;
  redo: () => void;
  setTheme: (themeId: ThemeId) => void;
  toggleLayerVisibility: (layerId: LayerToggleId, value?: boolean) => void;
  hasUnsavedSnapshotChanges: boolean;
  timelinePlaying: boolean;
  setTimelinePlaying: (playing: boolean) => void;
  toggleTimelinePlayback: () => void;
  createTimelineSnapshot: (input: CreateSnapshotInput) => void;
  switchTimelineSnapshot: (snapshotId: string) => void;
  requestSwitchTimelineSnapshot: (
    snapshotId: string,
    options?: { resumePlayback?: boolean },
  ) => void;
  updateTimelineSnapshot: (
    snapshotId: string,
    patch: {
      label?: string;
      era?: string;
      description?: string;
      overwriteState?: boolean;
    },
  ) => void;
  deleteTimelineSnapshot: (snapshotId: string) => void;
  pendingSnapshotSwitch: PendingSnapshotSwitchState | null;
  resolveSnapshotSwitchOverwrite: () => void;
  resolveSnapshotSwitchSaveAsNew: (input: CreateSnapshotInput) => void;
  resolveSnapshotSwitchDiscard: () => void;
  cancelSnapshotSwitch: () => void;
  requestRegenerate: (
    seed: string,
    params: GeneratorParams,
    description?: string,
    options?: { closeDrawerOnSuccess?: boolean },
  ) => void;
  requestRandomWorld: () => void;
  pendingRegenerate: PendingRegenerateState | null;
  confirmRegenerate: () => void;
  cancelRegenerate: () => void;

  // Map click dispatch (handles both UI selection and external postMessage click events)
  notifyMapClick: (
    hit: HitTestResult,
    screenPoint: Vec2,
    modifiers: { shift: boolean; ctrl: boolean; alt: boolean; meta: boolean },
  ) => void;

  // Toast & host connection status
  toast: StudioToast | null;
  showToast: (message: string, tone?: StudioToast['tone']) => void;
  dismissToast: () => void;
  hostLockedOrigin: string | null;
}

export function useMapStudio(): UseMapStudioReturn {
  const initialBundle = useMemo(() => createInitialStudioBundle(), []);
  const configRef = useRef<StudioRuntimeConfig>(initialBundle.config);

  const [document, setDocument] = useState<MapDocumentV1>(initialBundle.document);
  const [scene, setScene] = useState<RenderScene>(initialBundle.scene);
  const [revision, setRevision] = useState<number>(1);
  const [mode, setModeState] = useState<AppMode>(initialBundle.config.mode);

  // Infinite Atlas Tree state (root node initially active)
  const [atlasManifest, setAtlasManifest] = useState<AtlasManifest>(
    initialBundle.atlasManifest,
  );
  const [nodesById, setNodesById] = useState<Record<string, MapDocumentV1>>(() => ({
    [initialBundle.atlasManifest.rootNodeId]: initialBundle.document,
  }));
  const [activeNodeId, setActiveNodeId] = useState<string>(
    initialBundle.atlasManifest.rootNodeId,
  );

  // Ultra-HD Backdrop Image Ingestion & GPU Drawable state
  const [backdropImportState, setBackdropImportState] = useState<BackdropImportState>({
    stage: 'idle',
    percent: 0,
  });
  const [backdropOverviewImage, setBackdropOverviewImage] =
    useState<CanvasImageSource | null>(null);
  const [backdropLiveImage, setBackdropLiveImage] =
    useState<CanvasImageSource | null>(null);
  const [backdropVersion, setBackdropVersion] = useState<number>(0);

  // Realm/Province polygon draft, hand-drawn river/lake draft, mounted worldbook, scale calibration & AI state
  const [polygonDraft, setPolygonDraft] = useState<Vec2[]>([]);
  const [geoDraft, setGeoDraft] = useState<Vec2[]>([]);
  const [mountedWorldbook, setMountedWorldbook] = useState<WorldbookGeoIndex | null>(null);
  const [aiGeoState, setAiGeoState] = useState<AiGeographyExtractionState>({
    running: false,
    statusMessage: null,
    lastResult: null,
    lastError: null,
  });
  const [scalePopoverOpen, setScalePopoverOpen] = useState<boolean>(false);
  const [twoPointCalibration, setTwoPointCalibration] = useState<TwoPointCalibrationState>({
    active: false,
    pointA: null,
    pointB: null,
  });
  const [aiExtractOpen, setAiExtractOpen] = useState<boolean>(false);
  const [aiCropMode, setAiCropMode] = useState<boolean>(false);
  const [aiCropRect, setAiCropRect] = useState<BBox | null>(null);
  const [aiAutoState, setAiAutoState] = useState<AiAutoExtractionState>(() => ({
    running: false,
    mode: 'macro',
    progress: null,
    summary: null,
    knownPlaces: [],
    worldbookName: null,
  }));
  const [aiAutoChunkLogs, setAiAutoChunkLogs] = useState<AiAutoChunkLogEntry[]>([]);
  const [backdropAiHintDismissed, setBackdropAiHintDismissed] = useState<boolean>(false);
  const [cityBlueprintModalState, setCityBlueprintModalState] =
    useState<CityBlueprintModalState>({
      open: false,
      targetSettlementId: null,
      targetChildNodeId: null,
      mode: 'create-child',
    });

  // Desktop director's desk: both drawers closed by default so map canvas >= 85%
  const [generateDrawerOpen, setGenerateDrawerOpen] = useState<boolean>(false);
  const [layersSearchOpen, setLayersSearchOpen] = useState<boolean>(false);
  const [layersSearchFocusToken, setLayersSearchFocusToken] = useState<number>(0);
  const [leftPanelTab, setLeftPanelTab] = useState<LeftPanelTab>('generate');
  const [mobileSheetRequest, setMobileSheetRequest] = useState<{
    tab: 'generate' | 'layers' | 'timeline' | 'inspector';
    seq: number;
  } | null>(null);
  const [panelsHidden, setPanelsHidden] = useState<boolean>(false);
  const [timelinePlaying, setTimelinePlaying] = useState<boolean>(false);
  const [pendingSnapshotSwitch, setPendingSnapshotSwitch] =
    useState<PendingSnapshotSwitchState | null>(null);
  const [touchBrushHintDismissed, setTouchBrushHintDismissed] = useState<boolean>(
    () => readTouchBrushHintDismissed(),
  );

  const [importExportOpen, setImportExportOpen] = useState<boolean>(false);
  const [importExportTab, setImportExportTab] = useState<ImportExportTab>('project');
  const [saveState, setSaveState] = useState<SaveIndicatorState>('idle');
  const [savedDrafts, setSavedDrafts] = useState<MapSummary[]>([]);

  const [viewport, setViewport] = useState<ViewportTransform>(() =>
    computeSceneFitViewport(
      initialBundle.scene,
      typeof window !== 'undefined' ? window.innerWidth : 1280,
      typeof window !== 'undefined' ? window.innerHeight : 720,
      28,
    ),
  );

  const [activeTool, setActiveToolState] = useState<StudioTool>('select');
  const [toolSettings, setToolSettings] = useState<ToolSettings>(() => ({
    settlementKind: 'town',
    routeKind: 'railway',
    roadDensity: 'standard',
    annotationKind: 'pin',
    annotationPreset: 'pin',
    terrainBrushMode: 'raise',
    terrainBrushBiome: 'temperate_forest',
    terrainBrushRadius: 56,
    terrainBrushSharpness: 0.35,
    terrainBrushJagged: true,
    terrainBrushJaggedStrength: 0.65,
    riverBrushWidth: 2.4,
    realmBrushTargetId: initialBundle.document.layers.realms[0]?.id ?? null,
    realmBrushRadius: 56,
    realmToolMode: 'brush',
    territoryEditTarget: 'realm',
    provinceBrushTargetId: initialBundle.document.layers.provinces?.[0]?.id ?? null,
    provinceParentRealmId: initialBundle.document.layers.realms[0]?.id ?? null,
    wandTolerance: 24,
    realmSubtractOthers: true,
    touchDrawLocked: true,
  }));
  const [routeDraft, setRouteDraft] = useState<RouteDraftState | null>(null);
  const [selection, setSelection] = useState<EntitySelection | null>(null);
  const [hoveredEntityId, setHoveredEntityId] = useState<string | null>(null);
  const [highlightedEntityIds, setHighlightedEntityIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [highlightColors, setHighlightColors] = useState<Map<string, string>>(
    () => new Map(),
  );
  const [overlaysByNamespace, setOverlaysByNamespace] = useState<
    Record<string, TransientOverlayPin[]>
  >({});

  const [pendingRegenerate, setPendingRegenerate] =
    useState<PendingRegenerateState | null>(null);
  const [pendingBackdropReplace, setPendingBackdropReplace] =
    useState<PendingBackdropReplaceState | null>(null);
  const [toast, setToast] = useState<StudioToast | null>(null);
  const [hostLockedOrigin, setHostLockedOrigin] = useState<string | null>(null);
  const [canUndo, setCanUndo] = useState<boolean>(false);
  const [canRedo, setCanRedo] = useState<boolean>(false);

  // Synchronous mirrors so burst postMessage commands & rapid pointer events never read stale closures
  const docRef = useRef<MapDocumentV1>(initialBundle.document);
  const docGenerationRef = useRef<number>(1);
  const savedViewportsByNodeRef = useRef<Map<string, { center: Vec2; zoom: number }>>(
    new Map(),
  );
  const lastSaveErrorToastRef = useRef<number>(0);
  const hasManualEditsRef = useRef<boolean>(false);
  const hasUnsavedSnapshotChangesRef = useRef<boolean>(false);
  const sceneRef = useRef<RenderScene>(initialBundle.scene);
  const revisionRef = useRef<number>(1);
  const viewportRef = useRef<ViewportTransform>(viewport);
  const overlaysRef = useRef<Record<string, TransientOverlayPin[]>>({});
  const highlightsRef = useRef<Set<string>>(new Set());
  const highlightColorsRef = useRef<Map<string, string>>(new Map());
  const modeRef = useRef<AppMode>(initialBundle.config.mode);

  const atlasManifestRef = useRef<AtlasManifest>(initialBundle.atlasManifest);
  const nodesByIdRef = useRef<Record<string, MapDocumentV1>>({
    [initialBundle.atlasManifest.rootNodeId]: initialBundle.document,
  });
  const activeNodeIdRef = useRef<string>(initialBundle.atlasManifest.rootNodeId);
  const undoManagersByNodeRef = useRef<Map<string, UndoRedoManager>>(
    new Map([
      [
        initialBundle.atlasManifest.rootNodeId,
        createUndoManager(initialBundle.document, 50),
      ],
    ]),
  );
  const undoManagerRef = useRef<UndoRedoManager>(
    undoManagersByNodeRef.current.get(initialBundle.atlasManifest.rootNodeId)!,
  );

  // Backdrop overview, zero-wait live source & 512px tile LRU cache (GPU memory bounded)
  const backdropOverviewRef = useRef<CanvasImageSource | null>(null);
  const liveBackdropSourceRef = useRef<CanvasImageSource | null>(null);
  const liveBackdropHashRef = useRef<string | null>(null);
  const liveBackdropSeqRef = useRef<number>(0);
  const backdropHydrateSeqRef = useRef<number>(0);
  const tileCacheRef = useRef<TileImageCache>(createTileImageCache(384));
  const pendingTileHashesRef = useRef<Set<string>>(new Set());
  const backdropRepaintRafRef = useRef<number | null>(null);
  const toolSettingsRef = useRef<ToolSettings>(toolSettings);
  toolSettingsRef.current = toolSettings;
  const polygonDraftRef = useRef<Vec2[]>(polygonDraft);
  polygonDraftRef.current = polygonDraft;
  const geoDraftRef = useRef<Vec2[]>(geoDraft);
  geoDraftRef.current = geoDraft;
  const mountedWorldbookRef = useRef<WorldbookGeoIndex | null>(mountedWorldbook);
  mountedWorldbookRef.current = mountedWorldbook;
  const aiAutoStateRef = useRef<AiAutoExtractionState>(aiAutoState);
  aiAutoStateRef.current = aiAutoState;
  const aiAutoAbortRef = useRef<AbortController | null>(null);
  const aiAutoRunIdRef = useRef<number>(0);
  const aiAutoRunningRef = useRef<boolean>(false);
  const aiGeoAbortRef = useRef<AbortController | null>(null);
  const aiGeoRunIdRef = useRef<number>(0);
  const aiGeoRunningRef = useRef<boolean>(false);

  const idbRef = useRef<IndexedDbStorageAdapter | null>(null);
  const localFileRef = useRef<LocalFileStorageAdapter | null>(null);
  const bridgeRef = useRef<HostBridge | null>(null);
  const animRafRef = useRef<number | null>(null);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toastCounterRef = useRef<number>(0);

  const hasViewportMeasuredRef = useRef<boolean>(false);
  const initialFocusAppliedRef = useRef<boolean>(false);
  const hasUserActedRef = useRef<boolean>(false);

  // Brush stroke batching refs
  const brushStrokeActiveRef = useRef<boolean>(false);
  const brushStrokeDirtyRef = useRef<boolean>(false);
  const brushStrokeSkippedHydrologyRef = useRef<boolean>(false);
  const brushStrokeLastMutationRef = useRef<WorldMutation | null>(null);
  const brushStrokeSummaryRef = useRef<string>('');

  const getIdbAdapter = useCallback((): IndexedDbStorageAdapter => {
    if (!idbRef.current) {
      idbRef.current = new IndexedDbStorageAdapter();
    }
    return idbRef.current;
  }, []);

  const getLocalFileAdapter = useCallback((): LocalFileStorageAdapter => {
    if (!localFileRef.current) {
      localFileRef.current = new LocalFileStorageAdapter();
    }
    return localFileRef.current;
  }, []);

  const theme = useMemo(
    () => getThemeTokens(document.view.themeId),
    [document.view.themeId],
  );

  const zLayers = useMemo(() => ensureDocZLayers(document), [document]);
  const activeZLayer = useMemo(() => resolveActiveZLayer(document), [document]);
  const activeZLayerId = activeZLayer.id;
  const activeBackdrop = useMemo(
    () => resolveActiveBackdrop(document, activeZLayer),
    [activeZLayer, document],
  );
  const eraPreset: EraPresetId = document.view.eraPreset ?? 'fantasy';
  const onionSkin = useMemo<OnionSkinConfig>(() => {
    const raw = document.view.onionSkin;
    const isFloor = activeZLayer.kind === 'floor';
    const defaultOpacity = isFloor ? 0.3 : 0.25;
    let targetId = raw?.targetZLayerId;
    if (
      isFloor &&
      (!targetId ||
        targetId === 'surface' ||
        targetId === activeZLayer.id ||
        !zLayers.some((l) => l.id === targetId))
    ) {
      targetId = resolveSmartOnionSkinTargetId(zLayers, activeZLayer);
    }
    return {
      enabled: raw?.enabled ?? false,
      targetZLayerId: targetId ?? 'surface',
      opacity: raw?.opacity ?? defaultOpacity,
    };
  }, [activeZLayer, document.view.onionSkin, zLayers]);

  const atlasBreadcrumb = useMemo(
    () => getNodeBreadcrumb(atlasManifest, activeNodeId),
    [activeNodeId, atlasManifest],
  );
  const activeParentSettlementName = useMemo(
    () => resolveParentSettlementNameForNode(atlasManifest, activeNodeId, nodesById),
    [activeNodeId, atlasManifest, nodesById],
  );
  const materializedNodes = useMemo(
    () => listMaterializedNodes(atlasManifest),
    [atlasManifest],
  );

  const allOverlays = useMemo(
    () => Object.values(overlaysByNamespace).flat(),
    [overlaysByNamespace],
  );

  const hasManualEdits = useMemo(() => {
    if (brushStrokeActiveRef.current) {
      return hasManualEditsRef.current;
    }
    const edited = hasDocumentManualEdits(document, atlasManifest, nodesById);
    hasManualEditsRef.current = edited;
    return edited;
  }, [atlasManifest, document, nodesById]);
  const hasUnsavedSnapshotChanges = useMemo(() => {
    if (brushStrokeActiveRef.current) {
      return hasUnsavedSnapshotChangesRef.current;
    }
    const dirty = hasUnsavedChangesComparedToActiveSnapshot(document);
    hasUnsavedSnapshotChangesRef.current = dirty;
    return dirty;
  }, [document]);

  const showToast = useCallback(
    (message: string, tone: StudioToast['tone'] = 'info') => {
      toastCounterRef.current += 1;
      const id = toastCounterRef.current;
      setToast({ id, message, tone });
      if (toastTimerRef.current !== null) {
        clearTimeout(toastTimerRef.current);
      }
      const durationMs = tone === 'error' ? 7500 : tone === 'warning' ? 4800 : 3400;
      toastTimerRef.current = setTimeout(() => {
        setToast((prev) => (prev && prev.id === id ? null : prev));
      }, durationMs);
    },
    [],
  );

  const dismissToast = useCallback(() => {
    if (toastTimerRef.current !== null) {
      clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    setToast(null);
  }, []);

  const syncUndoFlags = useCallback(() => {
    setCanUndo(undoManagerRef.current.canUndo());
    setCanRedo(undoManagerRef.current.canRedo());
  }, []);

  const syncActiveDocIntoAtlas = useCallback((docToSync: MapDocumentV1) => {
    const curNodeId = activeNodeIdRef.current;
    const nextNodes: Record<string, MapDocumentV1> = {
      ...nodesByIdRef.current,
      [curNodeId]: docToSync,
    };
    nodesByIdRef.current = nextNodes;
    setNodesById(nextNodes);

    const curManifest = atlasManifestRef.current;
    const curStub = curManifest.nodes[curNodeId];
    if (curStub) {
      const nextZIds = docToSync.zLayers?.map((z) => z.id) ?? curStub.zLayerIds;
      const nextMetersPerUnit = inferMetersPerUnitFromScale(
        docToSync.coordinateSystem.scale,
      );
      const titleChanged = curStub.title !== docToSync.meta.title;
      const scaleChanged = Math.abs(curStub.metersPerUnit - nextMetersPerUnit) > 1e-6;
      const rootTitleChanged =
        curNodeId === curManifest.rootNodeId && curManifest.title !== docToSync.meta.title;
      if (titleChanged || scaleChanged || rootTitleChanged || nextZIds !== curStub.zLayerIds) {
        const now = docToSync.meta.updatedAt || new Date().toISOString();
        const nextManifest: AtlasManifest = {
          ...curManifest,
          title: rootTitleChanged ? docToSync.meta.title : curManifest.title,
          updatedAt: now,
          nodes: {
            ...curManifest.nodes,
            [curNodeId]: {
              ...curStub,
              title: docToSync.meta.title,
              metersPerUnit: nextMetersPerUnit,
              zLayerIds: nextZIds,
              updatedAt: now,
            },
          },
        };
        atlasManifestRef.current = nextManifest;
        setAtlasManifest(nextManifest);
      }
    }
  }, []);

  const scheduleAutoSave = useCallback(
    (docToSave: MapDocumentV1) => {
      syncActiveDocIntoAtlas(docToSave);

      // Strictly never overwrite user's personal drafts in embed or viewer mode
      if (modeRef.current !== 'editor' || configRef.current.mode === 'embed') {
        return;
      }
      if (saveTimerRef.current !== null) {
        clearTimeout(saveTimerRef.current);
      }
      setSaveState('saving');
      saveTimerRef.current = setTimeout(() => {
        saveTimerRef.current = null;
        const adapter = getIdbAdapter();
        const allNodes = {
          ...nodesByIdRef.current,
          [activeNodeIdRef.current]: docToSave,
        };
        const hasMultiNode = Object.keys(allNodes).length > 1;
        const savePromise = hasMultiNode
          ? adapter.saveAtlas(atlasManifestRef.current, allNodes)
          : adapter.save(docToSave);

        void savePromise
          .then(() => {
            setSaveState('saved');
            lastSaveErrorToastRef.current = 0;
          })
          .catch(() => {
            setSaveState('error');
            const now = Date.now();
            if (now - lastSaveErrorToastRef.current > 25_000) {
              lastSaveErrorToastRef.current = now;
              showToast(
                '本地自动保存失败（浏览器存储配额可能已满），请立即点击右上角「保存失败 · 立即备份」导出本地工程文件！',
                'error',
              );
            }
          });
      }, 650);
    },
    [getIdbAdapter, showToast, syncActiveDocIntoAtlas],
  );

  const scheduleBackdropRepaint = useCallback(() => {
    if (backdropRepaintRafRef.current !== null) return;
    if (typeof requestAnimationFrame === 'function') {
      backdropRepaintRafRef.current = requestAnimationFrame(() => {
        backdropRepaintRafRef.current = null;
        setBackdropVersion((v) => v + 1);
      });
    } else {
      setBackdropVersion((v) => v + 1);
    }
  }, []);

  const setBackdropOverviewSafely = useCallback(
    (nextSource: CanvasImageSource | null) => {
      const prev = backdropOverviewRef.current;
      if (prev && prev !== nextSource) {
        closeCanvasSource(prev);
      }
      backdropOverviewRef.current = nextSource;
      setBackdropOverviewImage(nextSource);
      setBackdropVersion((v) => v + 1);
    },
    [],
  );

  const hydrateBackdropForDoc = useCallback(
    (targetDoc: MapDocumentV1) => {
      const seq = ++backdropHydrateSeqRef.current;
      const expectedGen = docGenerationRef.current;
      const layer = resolveActiveZLayer(targetDoc);
      const bd = resolveActiveBackdrop(targetDoc, layer);

      if (!bd) {
        setBackdropOverviewSafely(null);
        return;
      }

      void (async () => {
        const adapter = getIdbAdapter();
        const ovHash = bd.tilePyramid?.overviewHash;
        let blob: Blob | null = null;
        if (ovHash) {
          blob = await adapter.getBlob(ovHash);
        }
        if (!blob && bd.hash) {
          blob = await adapter.getBlob(bd.hash);
        }

        let drawable: CanvasImageSource | null = null;
        if (blob) {
          drawable = await decodeBlobToCanvasSource(blob);
        } else if (bd.previewUrl) {
          drawable = await decodeUrlToCanvasSource(bd.previewUrl);
        } else {
          const matchingAsset = Object.values(targetDoc.assets ?? {}).find(
            (a) => a.id === bd.assetId || (bd.hash && a.hash === bd.hash),
          );
          if (matchingAsset?.dataUrl) {
            drawable = await decodeUrlToCanvasSource(matchingAsset.dataUrl);
          }
        }

        if (
          seq !== backdropHydrateSeqRef.current ||
          expectedGen !== docGenerationRef.current
        ) {
          closeCanvasSource(drawable);
          return;
        }
        setBackdropOverviewSafely(drawable);
      })();
    },
    [getIdbAdapter, setBackdropOverviewSafely],
  );

  const resolveBackdropTileImage = useCallback(
    (hash: string): CanvasImageSource | null => {
      if (!hash) return null;
      const cached = tileCacheRef.current.get(hash);
      if (cached) {
        return cached as CanvasImageSource;
      }
      if (!pendingTileHashesRef.current.has(hash)) {
        pendingTileHashesRef.current.add(hash);
        void getIdbAdapter()
          .getBlob(hash)
          .then((blob) => (blob ? decodeBlobToCanvasSource(blob) : null))
          .then((drawable) => {
            if (drawable) {
              tileCacheRef.current.set(hash, drawable);
              scheduleBackdropRepaint();
            }
          })
          .catch(() => {
            // Gracefully stay on overview fallback when a tile cannot decode
          })
          .finally(() => {
            pendingTileHashesRef.current.delete(hash);
          });
      }
      return null;
    },
    [getIdbAdapter, scheduleBackdropRepaint],
  );

  const peekBackdropTileImage = useCallback(
    (hash: string): CanvasImageSource | null => {
      if (!hash) return null;
      const cached = tileCacheRef.current.peek(hash);
      return cached ? (cached as CanvasImageSource) : null;
    },
    [],
  );

  const pinVisibleBackdropTiles = useCallback((hashes: ReadonlySet<string>) => {
    tileCacheRef.current.pinKeys(hashes);
  }, []);

  const cancelViewportAnimation = useCallback(() => {
    if (animRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(animRafRef.current);
      animRafRef.current = null;
    }
  }, []);

  const commitViewport = useCallback(
    (next: ViewportTransform, emitEvent = true) => {
      const clamped =
        next.viewportWidth > 0 && next.viewportHeight > 0
          ? clampViewportToScene(
              next,
              sceneRef.current.width,
              sceneRef.current.height,
              96,
            )
          : next;
      viewportRef.current = clamped;
      setViewport(clamped);
      if (emitEvent && bridgeRef.current) {
        const state = viewportTransformToState(clamped);
        bridgeRef.current.emit('viewport:change', {
          center: state.center,
          zoom: state.zoom,
          visibleBounds: getVisibleWorldBounds(clamped),
        });
      }
    },
    [],
  );

  const animateViewportTo = useCallback(
    (target: ViewportTransform, animate = true) => {
      cancelViewportAnimation();
      const start = viewportRef.current;

      if (
        !animate ||
        prefersReducedMotion() ||
        typeof requestAnimationFrame !== 'function'
      ) {
        commitViewport(target, true);
        return;
      }

      const durationMs = 360;
      const t0 = performance.now();

      const step = (now: number) => {
        const raw = Math.min(1, (now - t0) / durationMs);
        const eased = 1 - Math.pow(1 - raw, 3);
        const current: ViewportTransform = {
          tx: start.tx + (target.tx - start.tx) * eased,
          ty: start.ty + (target.ty - start.ty) * eased,
          scale: start.scale + (target.scale - start.scale) * eased,
          viewportWidth: target.viewportWidth,
          viewportHeight: target.viewportHeight,
        };
        commitViewport(current, raw >= 1);
        if (raw < 1) {
          animRafRef.current = requestAnimationFrame(step);
        } else {
          animRafRef.current = null;
        }
      };

      animRafRef.current = requestAnimationFrame(step);
    },
    [cancelViewportAnimation, commitViewport],
  );

  const setViewportDirect = useCallback(
    (next: ViewportTransform) => {
      cancelViewportAnimation();
      commitViewport(next, true);
    },
    [cancelViewportAnimation, commitViewport],
  );

  const fitToScreen = useCallback(
    (animate = true) => {
      const vp = viewportRef.current;
      const sc = sceneRef.current;
      const target = computeSceneFitViewport(
        sc,
        vp.viewportWidth,
        vp.viewportHeight,
        24,
      );
      animateViewportTo(target, animate);
    },
    [animateViewportTo],
  );

  const zoomByFactor = useCallback(
    (factor: number, focalScreenPoint?: Vec2) => {
      cancelViewportAnimation();
      const vp = viewportRef.current;
      const focal: Vec2 = focalScreenPoint ?? [
        vp.viewportWidth * 0.5,
        vp.viewportHeight * 0.5,
      ];
      const activeLayer = resolveActiveZLayer(docRef.current);
      const currentBackdrop =
        activeLayer.kind === 'surface'
          ? docRef.current.view.backdrop ?? null
          : activeLayer.backdrop ?? null;
      const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
      const maxZoom = computeDynamicMaxZoom(
        sceneRef.current.width,
        sceneRef.current.height,
        currentBackdrop,
        6,
        undefined,
        { hasStreetLayout: Boolean(sceneRef.current.streetLayout), dpr },
      );
      const minZoom = computeDynamicMinZoom(vp, sceneRef.current);
      const next = zoomAtPoint(vp, focal, factor, minZoom, maxZoom);
      commitViewport(next, true);
    },
    [cancelViewportAnimation, commitViewport],
  );

  const zoomToScale = useCallback(
    (targetScale: number, animate = true) => {
      if (!Number.isFinite(targetScale) || targetScale <= 0) return;
      const vp = viewportRef.current;
      const focal: Vec2 = [vp.viewportWidth * 0.5, vp.viewportHeight * 0.5];
      const activeLayer = resolveActiveZLayer(docRef.current);
      const currentBackdrop =
        activeLayer.kind === 'surface'
          ? docRef.current.view.backdrop ?? null
          : activeLayer.backdrop ?? null;
      const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
      const maxZoom = computeDynamicMaxZoom(
        sceneRef.current.width,
        sceneRef.current.height,
        currentBackdrop,
        6,
        undefined,
        { hasStreetLayout: Boolean(sceneRef.current.streetLayout), dpr },
      );
      const minZoom = computeDynamicMinZoom(vp, sceneRef.current);
      const factor = targetScale / Math.max(0.01, vp.scale);
      const next = zoomAtPoint(vp, focal, factor, minZoom, maxZoom);
      animateViewportTo(next, animate);
    },
    [animateViewportTo],
  );

  const focusEntity = useCallback(
    (
      layer: 'regions' | 'realms' | 'provinces' | 'settlements' | 'routes' | 'annotations',
      entityId: string,
      options?: { zoom?: number; highlight?: boolean; animate?: boolean },
    ): { focused: boolean; bounds?: [number, number, number, number] } => {
      let bounds: [number, number, number, number] | null = null;
      if (layer === 'provinces') {
        const prov = (docRef.current.layers.provinces ?? []).find(
          (p) => p.id === entityId,
        );
        if (prov) {
          bounds = computeProvinceFallbackBounds(prov);
        }
      } else {
        bounds = findEntityBounds(docRef.current, sceneRef.current, layer, entityId);
        if (!bounds) {
          const curLayer = resolveActiveZLayer(docRef.current);
          if (layer === 'settlements') {
            const zStl = (curLayer.settlements ?? []).find((s) => s.id === entityId);
            if (zStl) {
              bounds = [
                zStl.position[0] - 45,
                zStl.position[1] - 45,
                zStl.position[0] + 45,
                zStl.position[1] + 45,
              ];
            }
          } else if (layer === 'annotations') {
            const zAnn = (curLayer.annotations ?? []).find((a) => a.id === entityId);
            if (zAnn) {
              bounds = [
                zAnn.position[0] - 40,
                zAnn.position[1] - 40,
                zAnn.position[0] + 40,
                zAnn.position[1] + 40,
              ];
            }
          } else if (layer === 'routes') {
            const zRte = (curLayer.routes ?? []).find((r) => r.id === entityId);
            if (zRte && zRte.waypoints.length > 0) {
              let minX = Infinity;
              let minY = Infinity;
              let maxX = -Infinity;
              let maxY = -Infinity;
              for (const [x, y] of zRte.waypoints) {
                if (x < minX) minX = x;
                if (y < minY) minY = y;
                if (x > maxX) maxX = x;
                if (y > maxY) maxY = y;
              }
              bounds = [minX - 20, minY - 20, maxX + 20, maxY + 20];
            }
          }
        }
      }
      if (!bounds) {
        return { focused: false };
      }

      const vp = viewportRef.current;
      let target: ViewportTransform;
      if (options?.zoom !== undefined && Number.isFinite(options.zoom)) {
        const cx = (bounds[0] + bounds[2]) * 0.5;
        const cy = (bounds[1] + bounds[3]) * 0.5;
        target = focusPointInViewport(
          [cx, cy],
          options.zoom,
          vp.viewportWidth,
          vp.viewportHeight,
        );
      } else {
        target = focusBoundsInViewport(
          bounds,
          vp.viewportWidth,
          vp.viewportHeight,
          2.4,
          56,
        );
      }

      animateViewportTo(target, options?.animate !== false);

      if (options?.highlight) {
        const nextSet = new Set(highlightsRef.current);
        nextSet.add(entityId);
        highlightsRef.current = nextSet;
        setHighlightedEntityIds(nextSet);
      }

      return { focused: true, bounds };
    },
    [animateViewportTo],
  );

  const handleViewportResize = useCallback(
    (width: number, height: number) => {
      if (width <= 0 || height <= 0) return;
      const prev = viewportRef.current;

      if (!hasViewportMeasuredRef.current) {
        hasViewportMeasuredRef.current = true;
        const sc = sceneRef.current;
        const fitted = computeSceneFitViewport(sc, width, height, 24);
        commitViewport(fitted, false);

        // Apply optional URL ?focus=entityId once viewport has real dimensions
        if (!initialFocusAppliedRef.current && configRef.current.initialFocus) {
          initialFocusAppliedRef.current = true;
          const targetId = configRef.current.initialFocus;
          const layer = findEntityLayerInDoc(docRef.current, targetId);
          if (layer) {
            focusEntity(layer, targetId, { highlight: true, animate: false });
          }
        }
        return;
      }

      if (prev.viewportWidth === width && prev.viewportHeight === height) {
        return;
      }

      // Keep world center stationary when container resizes
      const centerState = viewportTransformToState(prev);
      const preserved = focusPointInViewport(
        centerState.center,
        centerState.zoom,
        width,
        height,
      );
      commitViewport(preserved, false);
    },
    [commitViewport, focusEntity],
  );

  const syncRealmBrushDefault = useCallback((doc: MapDocumentV1) => {
    setToolSettings((prev) => {
      const provinces = doc.layers.provinces ?? [];
      const nextRealmId =
        prev.realmBrushTargetId &&
        doc.layers.realms.some((r) => r.id === prev.realmBrushTargetId)
          ? prev.realmBrushTargetId
          : (doc.layers.realms[0]?.id ?? null);
      const nextProvinceId =
        prev.provinceBrushTargetId &&
        provinces.some((p) => p.id === prev.provinceBrushTargetId)
          ? prev.provinceBrushTargetId
          : (provinces[0]?.id ?? null);
      const nextParentRealmId =
        prev.provinceParentRealmId &&
        doc.layers.realms.some((r) => r.id === prev.provinceParentRealmId)
          ? prev.provinceParentRealmId
          : (doc.layers.realms[0]?.id ?? null);

      if (
        nextRealmId === prev.realmBrushTargetId &&
        nextProvinceId === prev.provinceBrushTargetId &&
        nextParentRealmId === prev.provinceParentRealmId
      ) {
        return prev;
      }
      return {
        ...prev,
        realmBrushTargetId: nextRealmId,
        provinceBrushTargetId: nextProvinceId,
        provinceParentRealmId: nextParentRealmId,
      };
    });
  }, []);

  const replaceDocumentState = useCallback(
    (
      nextDoc: MapDocumentV1,
      nextScene: RenderScene,
      reason: 'generate' | 'import' | 'timeline',
      options?: { resetUndo?: boolean; fitViewport?: boolean },
    ) => {
      docRef.current = nextDoc;
      sceneRef.current = nextScene;
      revisionRef.current += 1;
      const nextRev = revisionRef.current;

      setDocument(nextDoc);
      setScene(nextScene);
      setRevision(nextRev);
      setRouteDraft(null);
      syncRealmBrushDefault(nextDoc);

      if (options?.resetUndo) {
        docGenerationRef.current += 1;
        undoManagerRef.current.reset(nextDoc);
        syncUndoFlags();
        setSelection(null);
      }

      if (options?.fitViewport) {
        const vp = viewportRef.current;
        const fitted = computeSceneFitViewport(
          nextScene,
          vp.viewportWidth,
          vp.viewportHeight,
          24,
        );
        animateViewportTo(fitted, false);
      }

      scheduleAutoSave(nextDoc);

      bridgeRef.current?.emit('document:change', {
        mapId: nextDoc.meta.id,
        revision: nextRev,
        reason,
        dirty: hasDocumentManualEdits(
          nextDoc,
          atlasManifestRef.current,
          nodesByIdRef.current,
        ),
        changedLayers: [
          'terrain',
          'biomes',
          'water',
          'realms',
          'routes',
          'settlements',
          'labels',
          'annotations',
        ],
      });
    },
    [animateViewportTo, scheduleAutoSave, syncRealmBrushDefault, syncUndoFlags],
  );

  const runMutation = useCallback(
    (mutation: WorldMutation, options?: ApplyMutationOptions): MutationResult => {
      hasUserActedRef.current = true;
      setTimelinePlaying(false);
      const result = applyMutation(docRef.current, mutation, options);

      // Keep single-layer street landmark visuals synchronized when editing/removing surface settlements
      let finalDoc = result.document;
      let finalScene = result.scene;
      if (
        (mutation.type === 'settlement:update' || mutation.type === 'settlement:remove') &&
        (finalDoc.extensions[STREET_LAYOUT_EXTENSION_KEY] ||
          finalDoc.extensions[STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY])
      ) {
        const syncedDoc = deepClone(finalDoc);
        const curLayerId = syncedDoc.view.activeZLayerId ?? 'surface';
        let synced = false;
        if (mutation.type === 'settlement:update') {
          const updatedStl = syncedDoc.layers.settlements.find((s) => s.id === mutation.id);
          if (updatedStl) {
            synced = syncStreetLandmarkWithSettlement(syncedDoc, curLayerId, updatedStl);
          }
        } else {
          synced = removeStreetLandmarkByEntityId(syncedDoc, curLayerId, mutation.id);
        }
        if (synced) {
          finalDoc = syncedDoc;
          finalScene = buildRenderScene(syncedDoc);
        }
      }

      docRef.current = finalDoc;
      sceneRef.current = finalScene;
      revisionRef.current += 1;
      const nextRev = revisionRef.current;

      undoManagerRef.current.push(finalDoc);
      syncUndoFlags();

      setDocument(finalDoc);
      setScene(finalScene);
      setRevision(nextRev);
      syncRealmBrushDefault(finalDoc);
      scheduleAutoSave(finalDoc);

      bridgeRef.current?.emit('world:mutated', {
        mapId: result.document.meta.id,
        revision: nextRev,
        mutationType: mutation.type,
        summary: result.logEntry.summary,
        era: result.logEntry.era,
        changedLayers: result.changedLayers,
        affectedEntityIds: result.affectedEntityIds,
      });
      bridgeRef.current?.emit('document:change', {
        mapId: result.document.meta.id,
        revision: nextRev,
        reason: options?.actor === 'user' ? 'edit' : 'mutate',
        dirty: true,
        changedLayers: result.changedLayers,
      });

      return result;
    },
    [scheduleAutoSave, syncRealmBrushDefault, syncUndoFlags],
  );

  const recomputeTerrainHydrology = useCallback(
    (recomputeBiomes = true) => {
      runMutation(
        {
          type: 'terrain:recomputeHydrology',
          recomputeBiomes,
        },
        {
          actor: 'user',
          summary: recomputeBiomes ? '一键重算水系与生态' : '一键重算自然水系',
        },
      );
      showToast(
        recomputeBiomes
          ? '已重算自然水系与气候生态（保留全部手绘河湖、城邦与路线，按 Ctrl+Z 可撤销）'
          : '已重算自然水系（保留手绘河湖与生态涂抹，按 Ctrl+Z 可撤销）',
        'success',
      );
    },
    [runMutation, showToast],
  );

  const beginBrushStroke = useCallback(() => {
    setTimelinePlaying(false);
    brushStrokeActiveRef.current = true;
    brushStrokeDirtyRef.current = false;
    brushStrokeSkippedHydrologyRef.current = false;
    brushStrokeLastMutationRef.current = null;
    brushStrokeSummaryRef.current = '';
  }, []);

  const applyBrushStep = useCallback((mutation: WorldMutation, summary: string) => {
    hasUserActedRef.current = true;
    const result = applyMutation(docRef.current, mutation, {
      actor: 'user',
      summary,
      recordLog: false,
    });
    docRef.current = result.document;
    sceneRef.current = result.scene;
    brushStrokeDirtyRef.current = true;
    if (mutation.type === 'terrain:modify' && mutation.skipHydrology) {
      brushStrokeSkippedHydrologyRef.current = true;
    }
    brushStrokeLastMutationRef.current = mutation;
    brushStrokeSummaryRef.current = summary;
    setDocument(result.document);
    setScene(result.scene);
  }, []);

  const endBrushStroke = useCallback(() => {
    if (!brushStrokeActiveRef.current) return;
    brushStrokeActiveRef.current = false;

    if (!brushStrokeDirtyRef.current) return;
    brushStrokeDirtyRef.current = false;
    const neededHydrologyCommit = brushStrokeSkippedHydrologyRef.current;
    brushStrokeSkippedHydrologyRef.current = false;

    const finalDoc = deepClone(docRef.current);
    const lastMut = brushStrokeLastMutationRef.current;
    if (lastMut) {
      const cleanedMut = deepClone(lastMut);
      if (cleanedMut.type === 'terrain:modify' && 'skipHydrology' in cleanedMut) {
        delete cleanedMut.skipHydrology;
      }
      finalDoc.timeline.eventLog.push({
        id: `evt_brush_${Date.now().toString(36)}`,
        timestamp: new Date().toISOString(),
        snapshotId: finalDoc.timeline.activeSnapshotId,
        actor: 'user',
        summary: brushStrokeSummaryRef.current || '画笔地形/势力绘制',
        mutation: cleanedMut,
      });
    }

    // Recompute full hydrology & rivers exactly once on pointer release
    if (neededHydrologyCommit) {
      const fullScene = buildRenderScene(finalDoc, { skipHydrology: false });
      sceneRef.current = fullScene;
      setScene(fullScene);
    }

    docRef.current = finalDoc;
    revisionRef.current += 1;
    const nextRev = revisionRef.current;

    undoManagerRef.current.push(finalDoc);
    syncUndoFlags();
    setDocument(finalDoc);
    setRevision(nextRev);
    scheduleAutoSave(finalDoc);

    bridgeRef.current?.emit('document:change', {
      mapId: finalDoc.meta.id,
      revision: nextRev,
      reason: 'edit',
      dirty: true,
      changedLayers: ['terrain', 'biomes', 'water', 'realms', 'labels'],
    });
  }, [scheduleAutoSave, syncUndoFlags]);

  const undo = useCallback(() => {
    if (aiAutoRunningRef.current) {
      showToast('AI 全自动识图进行中，请先点击「停止并保留」后再撤销', 'warning');
      return;
    }
    setTimelinePlaying(false);
    const rawPrevDoc = undoManagerRef.current.undo();
    if (!rawPrevDoc) return;
    const prevDoc = preserveViewPreferencesAcrossUndo(rawPrevDoc, docRef.current);
    const rebuilt = buildRenderScene(prevDoc);
    docRef.current = prevDoc;
    sceneRef.current = rebuilt;
    revisionRef.current += 1;
    setDocument(prevDoc);
    setScene(rebuilt);
    setRevision(revisionRef.current);
    setSelection((prevSel) =>
      prevSel && isSelectionValidInDoc(prevSel, prevDoc, rebuilt, overlaysRef.current)
        ? prevSel
        : null,
    );
    syncUndoFlags();
    syncRealmBrushDefault(prevDoc);
    hydrateBackdropForDoc(prevDoc);
    scheduleAutoSave(prevDoc);
    showToast('已撤销上一步编辑', 'info');
  }, [hydrateBackdropForDoc, scheduleAutoSave, showToast, syncRealmBrushDefault, syncUndoFlags]);

  const redo = useCallback(() => {
    if (aiAutoRunningRef.current) {
      showToast('AI 全自动识图进行中，请先点击「停止并保留」后再重做', 'warning');
      return;
    }
    setTimelinePlaying(false);
    const rawNextDoc = undoManagerRef.current.redo();
    if (!rawNextDoc) return;
    const nextDoc = preserveViewPreferencesAcrossUndo(rawNextDoc, docRef.current);
    const rebuilt = buildRenderScene(nextDoc);
    docRef.current = nextDoc;
    sceneRef.current = rebuilt;
    revisionRef.current += 1;
    setDocument(nextDoc);
    setScene(rebuilt);
    setRevision(revisionRef.current);
    setSelection((prevSel) =>
      prevSel && isSelectionValidInDoc(prevSel, nextDoc, rebuilt, overlaysRef.current)
        ? prevSel
        : null,
    );
    syncUndoFlags();
    syncRealmBrushDefault(nextDoc);
    hydrateBackdropForDoc(nextDoc);
    scheduleAutoSave(nextDoc);
    showToast('已重做编辑', 'info');
  }, [hydrateBackdropForDoc, scheduleAutoSave, showToast, syncRealmBrushDefault, syncUndoFlags]);

  const setTheme = useCallback(
    (themeId: ThemeId) => {
      hasUserActedRef.current = true;
      const nextDoc: MapDocumentV1 = {
        ...docRef.current,
        view: {
          ...docRef.current.view,
          themeId,
        },
      };
      docRef.current = nextDoc;
      setDocument(nextDoc);
      scheduleAutoSave(nextDoc);
    },
    [scheduleAutoSave],
  );

  const setEraPreset = useCallback(
    (preset: EraPresetId) => {
      hasUserActedRef.current = true;
      const nextDoc: MapDocumentV1 = {
        ...docRef.current,
        view: {
          ...docRef.current.view,
          eraPreset: preset,
        },
      };
      docRef.current = nextDoc;
      setDocument(nextDoc);
      scheduleAutoSave(nextDoc);
    },
    [scheduleAutoSave],
  );

  const switchToTracingOverlay = useCallback(() => {
    setTheme('tracing-overlay');
    showToast('已切换至「透明描图」风格，原图细节将忠实透出', 'success');
  }, [setTheme, showToast]);

  const clearLiveBackdropReference = useCallback(() => {
    liveBackdropSeqRef.current += 1;
    liveBackdropSourceRef.current = null;
    liveBackdropHashRef.current = null;
    setBackdropLiveImage(null);
  }, []);

  const loadBackdropHighResImage = useCallback(async (): Promise<{
    source: CanvasImageSource;
    width: number;
    height: number;
    isNativeFullRes: boolean;
    release: () => void;
  } | null> => {
    const curDoc = docRef.current;
    const curLayer = resolveActiveZLayer(curDoc);
    const curBd = resolveActiveBackdrop(curDoc, curLayer);
    if (!curBd) return null;

    // 1. Reuse in-memory 1:1 liveSourceImage when still active for this backdrop
    if (
      liveBackdropSourceRef.current &&
      liveBackdropHashRef.current === curBd.hash
    ) {
      return {
        source: liveBackdropSourceRef.current,
        width: curBd.width,
        height: curBd.height,
        isNativeFullRes: true,
        release: () => {},
      };
    }

    // 2. Decode lossless original binary Blob from IndexedDB for exact 1:1 native pixels
    if (curBd.hash) {
      try {
        const originalBlob = await getIdbAdapter().getBlob(curBd.hash);
        if (originalBlob) {
          const decoded = await decodeBlobToCanvasSource(originalBlob);
          if (decoded) {
            return {
              source: decoded,
              width: curBd.width,
              height: curBd.height,
              isNativeFullRes: true,
              release: () => closeCanvasSource(decoded),
            };
          }
        }
      } catch {
        // Fall through to overview fallback if browser cannot decode giant image
      }
    }

    // 3. Fallback to in-memory overview image (e.g. lightweight JSON import without original blob)
    if (backdropOverviewRef.current) {
      const rec = backdropOverviewRef.current as unknown as Record<string, unknown>;
      const w =
        typeof rec.naturalWidth === 'number' && rec.naturalWidth > 0
          ? rec.naturalWidth
          : typeof rec.width === 'number' && rec.width > 0
            ? rec.width
            : curBd.width;
      const h =
        typeof rec.naturalHeight === 'number' && rec.naturalHeight > 0
          ? rec.naturalHeight
          : typeof rec.height === 'number' && rec.height > 0
            ? rec.height
            : curBd.height;
      return {
        source: backdropOverviewRef.current,
        width: w,
        height: h,
        isNativeFullRes: false,
        release: () => {},
      };
    }

    return null;
  }, [getIdbAdapter]);

  const importBackdropImage = useCallback(
    async (
      file: File,
      options?: {
        mode?: BackdropImportMode;
        autoSwitchTracing?: boolean;
        preserveUndo?: boolean;
        clearStreetLayout?: boolean;
      },
    ) => {
      hasUserActedRef.current = true;
      const targetNodeId = activeNodeIdRef.current;
      const expectedDocGen = docGenerationRef.current;
      const initialTargetDoc = nodesByIdRef.current[targetNodeId] ?? docRef.current;
      const targetZLayerId = resolveActiveZLayer(initialTargetDoc).id;
      const hasProceduralCityStreetLayout = Boolean(
        initialTargetDoc.extensions[STREET_LAYOUT_EXTENSION_KEY] ||
          initialTargetDoc.extensions[STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY],
      );
      const importMode: BackdropImportMode = options?.mode ?? 'clean-canvas';
      const shouldClearCityBuildings =
        hasProceduralCityStreetLayout &&
        (importMode === 'clean-canvas' || options?.clearStreetLayout === true);
      const shouldCleanCanvas =
        importMode === 'clean-canvas' &&
        (targetZLayerId === 'surface' || shouldClearCityBuildings);
      const shouldPreserveUndo =
        options?.preserveUndo === true || shouldClearCityBuildings;
      const shouldSwitchTracing =
        options?.autoSwitchTracing !== undefined
          ? options.autoSwitchTracing
          : shouldCleanCanvas;

      const liveSeq = ++liveBackdropSeqRef.current;
      const isStaleImport = () =>
        docGenerationRef.current !== expectedDocGen ||
        liveBackdropSeqRef.current !== liveSeq;
      if (aiAutoAbortRef.current) {
        aiAutoRunIdRef.current += 1;
        aiAutoAbortRef.current.abort();
        aiAutoAbortRef.current = null;
        aiAutoRunningRef.current = false;
        setAiAutoState((prev) => ({ ...prev, running: false, progress: null }));
      }
      liveBackdropSourceRef.current = null;
      liveBackdropHashRef.current = null;
      setBackdropLiveImage(null);
      let liveSourceReleased = false;

      setBackdropImportState({
        stage: 'reading',
        percent: 5,
        fileName: file.name,
      });

      try {
        const adapter = getIdbAdapter();
        const targetSceneDoc = nodesByIdRef.current[targetNodeId] ?? docRef.current;

        let cleanAssetId = '';
        let cleanBackdropHash = '';
        let lastSavedLevel = -1;

        const applyTilePyramidToTarget = (
          pyramid: ImageTilePyramidMeta,
          completedLevel: number,
          isComplete: boolean,
        ) => {
          if (isStaleImport()) return;
          if (!cleanAssetId || !cleanBackdropHash) return;
          const sourceDoc = nodesByIdRef.current[targetNodeId] ?? docRef.current;
          const nextAssets = sourceDoc.assets[cleanAssetId]
            ? {
                ...sourceDoc.assets,
                [cleanAssetId]: {
                  ...sourceDoc.assets[cleanAssetId],
                  tilePyramid: pyramid,
                },
              }
            : sourceDoc.assets;

          let nextView = sourceDoc.view;
          let nextZLayers = sourceDoc.zLayers;

          if (sourceDoc.view.backdrop?.hash === cleanBackdropHash) {
            nextView = {
              ...sourceDoc.view,
              backdrop: {
                ...sourceDoc.view.backdrop,
                tilePyramid: pyramid,
              },
            };
          }
          if (sourceDoc.zLayers) {
            nextZLayers = sourceDoc.zLayers.map((l) =>
              l.backdrop?.hash === cleanBackdropHash
                ? { ...l, backdrop: { ...l.backdrop, tilePyramid: pyramid } }
                : l,
            );
          }

          const latestDoc: MapDocumentV1 = {
            ...sourceDoc,
            assets: nextAssets,
            view: nextView,
            ...(nextZLayers ? { zLayers: nextZLayers } : {}),
          };

          const updatedNodes = {
            ...nodesByIdRef.current,
            [targetNodeId]: latestDoc,
          };
          nodesByIdRef.current = updatedNodes;

          if (activeNodeIdRef.current === targetNodeId) {
            docRef.current = latestDoc;
            setDocument(latestDoc);
            setNodesById(updatedNodes);
            setBackdropVersion((v) => v + 1);
            if (isComplete || completedLevel > lastSavedLevel) {
              lastSavedLevel = Math.max(lastSavedLevel, completedLevel);
              scheduleAutoSave(latestDoc);
            }
          } else {
            setNodesById(updatedNodes);
          }
        };

        const result = await ingestBackdropImage(file, adapter, {
          filename: file.name,
          sceneWidth: targetSceneDoc.coordinateSystem.width,
          sceneHeight: targetSceneDoc.coordinateSystem.height,
          onProgress: (stage, percent) => {
            if (isStaleImport()) return;
            setBackdropImportState((prev) => ({
              ...prev,
              stage,
              percent,
              fileName: file.name,
            }));
          },
          onPartialPyramid: (partialPyramid, completedLevel, isComplete) => {
            applyTilePyramidToTarget(partialPyramid, completedLevel, isComplete);
          },
          onLiveSourceReleased: () => {
            liveSourceReleased = true;
            if (liveBackdropSeqRef.current === liveSeq) {
              liveBackdropSourceRef.current = null;
              liveBackdropHashRef.current = null;
              setBackdropLiveImage(null);
              setBackdropVersion((v) => v + 1);
            }
          },
          getPriorityViewport: () => {
            if (isStaleImport() || activeNodeIdRef.current !== targetNodeId) return null;
            const vp = viewportRef.current;
            if (!vp || vp.viewportWidth <= 0 || vp.viewportHeight <= 0) return null;
            return {
              visibleWorldBounds: getVisibleWorldBounds(vp),
              scale: vp.scale,
              dpr: typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1,
            };
          },
        });

        // Abort safely if the user created/loaded another world while decoding
        if (isStaleImport()) {
          if (result.liveSourceImage) {
            closeCanvasSource(result.liveSourceImage);
          }
          return;
        }

        // Strip ephemeral blob URL before writing metadata to document
        const cleanBackdrop: BackdropImageConfig = {
          ...result.backdrop,
          previewUrl: undefined,
        };
        const cleanAssetRecord = { ...result.assetRecord };
        delete cleanAssetRecord.dataUrl;
        cleanAssetId = cleanAssetRecord.id;
        cleanBackdropHash = cleanBackdrop.hash;

        // Wire zero-wait 1:1 liveSourceImage immediately before overview decode
        if (
          !liveSourceReleased &&
          result.liveSourceImage &&
          activeNodeIdRef.current === targetNodeId &&
          !isStaleImport()
        ) {
          liveBackdropSourceRef.current = result.liveSourceImage;
          liveBackdropHashRef.current = cleanBackdrop.hash;
          setBackdropLiveImage(result.liveSourceImage);
        }

        const nowIso = new Date().toISOString();
        const baseDoc = deepClone(
          nodesByIdRef.current[targetNodeId] ?? docRef.current,
        );

        if (shouldClearCityBuildings) {
          // City submap backdrop replacement: clear procedural synthesized buildings across ALL layers
          // ('surface', 'floor-1f', 'floor-2f', 'floor-b1', etc.) while preserving undo stack!
          const clearedExtensions = new Set<string>([
            STREET_LAYOUT_EXTENSION_KEY,
            STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY,
          ]);
          for (const ns of clearedExtensions) {
            delete baseDoc.extensions[ns];
          }
          baseDoc.extensionsUsed = baseDoc.extensionsUsed.filter(
            (ns) => !clearedExtensions.has(ns),
          );
          baseDoc.assets = {
            ...baseDoc.assets,
            [cleanAssetRecord.id]: cleanAssetRecord,
          };
          baseDoc.view = {
            ...baseDoc.view,
            backdrop: cleanBackdrop,
            layerVisibility: {
              ...baseDoc.view.layerVisibility,
              realms: true,
              provinces: true,
              settlements: true,
              routes: true,
              labels: true,
              annotations: true,
              contours: false,
              hypsometric: false,
            },
            ...(shouldSwitchTracing ? { themeId: 'tracing-overlay' } : {}),
          };
          if (targetZLayerId !== 'surface') {
            baseDoc.zLayers = ensureDocZLayers(baseDoc).map((l) =>
              l.id === targetZLayerId ? { ...l, backdrop: cleanBackdrop } : l,
            );
          }
        } else if (shouldCleanCanvas) {
          const cleanTitle = file.name.replace(/\.[^.]+$/, '').trim();
          if (cleanTitle) {
            baseDoc.meta.title = cleanTitle;
          }
          baseDoc.generator = {
            ...baseDoc.generator,
            params: {
              ...baseDoc.generator.params,
              template: 'blank-ocean',
              realmCount: 0,
              settlementDensity: 0,
            },
          };
          baseDoc.overrides = createEmptyOverrides();
          baseDoc.layers = createEmptyLayers();
          const clearedExtensions = new Set<string>([
            STREET_LAYOUT_EXTENSION_KEY,
            STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY,
            CUSTOM_GEOGRAPHY_EXTENSION_KEY,
          ]);
          for (const ns of clearedExtensions) {
            delete baseDoc.extensions[ns];
          }
          baseDoc.extensionsUsed = baseDoc.extensionsUsed.filter(
            (ns) => !clearedExtensions.has(ns),
          );
          baseDoc.assets = {
            [cleanAssetRecord.id]: cleanAssetRecord,
          };
          baseDoc.view = {
            ...baseDoc.view,
            backdrop: cleanBackdrop,
            activeZLayerId: 'surface',
            layerVisibility: {
              ...baseDoc.view.layerVisibility,
              realms: true,
              provinces: true,
              settlements: true,
              routes: true,
              labels: true,
              annotations: true,
              contours: false,
              hypsometric: false,
            },
            ...(shouldSwitchTracing ? { themeId: 'tracing-overlay' } : {}),
          };
          baseDoc.timeline = {
            base: {
              id: 'base',
              label: '初版底图',
              era: baseDoc.timeline.base.era,
              description: `基于底图「${file.name}」新建的干净画布`,
              createdAt: nowIso,
              parentSnapshotId: null,
              state: {
                overrides: createEmptyOverrides(),
                layers: createEmptyLayers(),
              },
            },
            snapshots: [],
            activeSnapshotId: 'base',
            eventLog: [],
          };
        } else {
          baseDoc.assets = {
            ...baseDoc.assets,
            [cleanAssetRecord.id]: cleanAssetRecord,
          };
          if (targetZLayerId === 'surface') {
            baseDoc.view = {
              ...baseDoc.view,
              backdrop: cleanBackdrop,
              ...(shouldSwitchTracing ? { themeId: 'tracing-overlay' } : {}),
            };
          } else {
            const layers = ensureDocZLayers(baseDoc).map((l) =>
              l.id === targetZLayerId ? { ...l, backdrop: cleanBackdrop } : l,
            );
            baseDoc.zLayers = layers;
            if (shouldSwitchTracing) {
              baseDoc.view = { ...baseDoc.view, themeId: 'tracing-overlay' };
            }
          }
        }
        baseDoc.meta.updatedAt = nowIso;

        // Immediately decode <=2560px overview fallback while liveSourceImage delivers instant 1:1 clarity
        const overviewDrawable = await decodeBlobToCanvasSource(result.overviewBlob);
        if (isStaleImport()) {
          closeCanvasSource(overviewDrawable);
          return;
        }
        if (activeNodeIdRef.current === targetNodeId) {
          const nextScene = buildRenderScene(baseDoc);
          docRef.current = baseDoc;
          sceneRef.current = nextScene;
          const nextNodes = { ...nodesByIdRef.current, [targetNodeId]: baseDoc };
          nodesByIdRef.current = nextNodes;
          revisionRef.current += 1;

          if (shouldCleanCanvas && !shouldPreserveUndo) {
            undoManagerRef.current.reset(baseDoc);
            setSelection(null);
            setRouteDraft(null);
            setPolygonDraft([]);
            setGeoDraft([]);
            setAiCropRect(null);
            highlightsRef.current = new Set();
            highlightColorsRef.current = new Map();
            setHighlightedEntityIds(new Set());
            setHighlightColors(new Map());
            const vp = viewportRef.current;
            if (vp.viewportWidth > 0 && vp.viewportHeight > 0) {
              const fitted = computeSceneFitViewport(
                nextScene,
                vp.viewportWidth,
                vp.viewportHeight,
                24,
              );
              animateViewportTo(fitted, false);
            }
          } else {
            undoManagerRef.current.push(baseDoc);
            if (shouldClearCityBuildings) {
              setSelection(null);
              const vp = viewportRef.current;
              if (vp.viewportWidth > 0 && vp.viewportHeight > 0) {
                const fitted = computeSceneFitViewport(
                  nextScene,
                  vp.viewportWidth,
                  vp.viewportHeight,
                  24,
                );
                animateViewportTo(fitted, false);
              }
            }
          }

          syncUndoFlags();
          syncRealmBrushDefault(baseDoc);
          setDocument(baseDoc);
          setScene(nextScene);
          setNodesById(nextNodes);
          setRevision(revisionRef.current);
          setBackdropAiHintDismissed(false);
          setBackdropOverviewSafely(overviewDrawable);
          scheduleAutoSave(baseDoc);
        } else {
          closeCanvasSource(overviewDrawable);
          const nextNodes = { ...nodesByIdRef.current, [targetNodeId]: baseDoc };
          nodesByIdRef.current = nextNodes;
          setNodesById(nextNodes);
        }

        showToast(
          shouldClearCityBuildings
            ? `已改贴城图「${file.name}」并隐藏全部楼层程序化建筑（支持按 Ctrl+Z 撤销恢复原城池）`
            : shouldCleanCanvas
              ? `已以「${file.name}」新建干净画布（透明描图就绪），可直接圈地标注或使用 AI 智能识图`
              : `已替换底图「${file.name}」（原有势力、城镇与标注均已完整保留）`,
          'success',
        );

        // Background silent 512px tile pyramid completion (progressive batches already pushed live)
        void result.tilingPromise
          .then((pyramid) => {
            if (isStaleImport()) return;
            applyTilePyramidToTarget(pyramid, pyramid.maxZoomLevel, true);
            setBackdropImportState({
              stage: 'done',
              percent: 100,
              fileName: file.name,
            });
          })
          .catch((err) => {
            if (isStaleImport()) return;
            setBackdropImportState({
              stage: 'error',
              percent: 0,
              fileName: file.name,
              error: err instanceof Error ? err.message : '后台切片失败（仍可使用概览图）',
            });
          });
      } catch (err) {
        if (isStaleImport()) return;
        const msg = err instanceof Error ? err.message : '导入底图图片失败';
        setBackdropImportState({
          stage: 'error',
          percent: 0,
          fileName: file.name,
          error: msg,
        });
        showToast(msg, 'error');
      }
    },
    [
      animateViewportTo,
      getIdbAdapter,
      scheduleAutoSave,
      setBackdropOverviewSafely,
      showToast,
      syncRealmBrushDefault,
      syncUndoFlags,
    ],
  );

  const requestReplaceCityBackdrop = useCallback(
    (
      file: File,
      options?: { mode?: BackdropImportMode; autoSwitchTracing?: boolean },
    ) => {
      const curDoc = docRef.current;
      const hasProceduralCity = Boolean(
        curDoc.extensions[STREET_LAYOUT_EXTENSION_KEY] ||
          curDoc.extensions[STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY],
      );
      if (hasProceduralCity) {
        setPendingBackdropReplace({
          file,
          mode: options?.mode ?? 'clean-canvas',
          autoSwitchTracing: options?.autoSwitchTracing ?? true,
          preserveUndo: true,
          title: '确认改贴现成城图？',
          description: `将使用「${file.name}」替换当前城池底图，并清空所有楼层的程序化生成建筑与街道（原有地标标记保留，且支持按 Ctrl+Z 一键撤销恢复原城池）。`,
        });
        return;
      }
      void importBackdropImage(file, {
        mode: options?.mode ?? 'clean-canvas',
        autoSwitchTracing: options?.autoSwitchTracing ?? true,
        preserveUndo: true,
      });
    },
    [importBackdropImage],
  );

  const confirmBackdropReplace = useCallback(() => {
    const pending = pendingBackdropReplace;
    if (!pending) return;
    setPendingBackdropReplace(null);
    void importBackdropImage(pending.file, {
      mode: pending.mode,
      autoSwitchTracing: pending.autoSwitchTracing,
      preserveUndo: pending.preserveUndo ?? true,
      clearStreetLayout: true,
    });
  }, [importBackdropImage, pendingBackdropReplace]);

  const cancelBackdropReplace = useCallback(() => {
    setPendingBackdropReplace(null);
  }, []);

  const updateBackdropConfig = useCallback(
    (
      patch: Partial<
        Pick<
          BackdropImageConfig,
          'opacity' | 'brightness' | 'calibratedUnitsPerLogicalUnit'
        >
      >,
    ) => {
      hasUserActedRef.current = true;
      const curDoc = docRef.current;
      const curLayer = resolveActiveZLayer(curDoc);
      const curBackdrop = resolveActiveBackdrop(curDoc, curLayer);
      if (!curBackdrop) return;

      const updatedBackdrop: BackdropImageConfig = {
        ...curBackdrop,
        ...patch,
      };

      const nextDoc: MapDocumentV1 = {
        ...curDoc,
        coordinateSystem:
          patch.calibratedUnitsPerLogicalUnit !== undefined &&
          Number.isFinite(patch.calibratedUnitsPerLogicalUnit) &&
          patch.calibratedUnitsPerLogicalUnit > 0
            ? {
                ...curDoc.coordinateSystem,
                scale: {
                  ...curDoc.coordinateSystem.scale,
                  unitsPerLogicalUnit: patch.calibratedUnitsPerLogicalUnit,
                },
              }
            : curDoc.coordinateSystem,
        view:
          curLayer.id === 'surface'
            ? { ...curDoc.view, backdrop: updatedBackdrop }
            : curDoc.view,
        zLayers:
          curLayer.id !== 'surface'
            ? ensureDocZLayers(curDoc).map((l) =>
                l.id === curLayer.id ? { ...l, backdrop: updatedBackdrop } : l,
              )
            : curDoc.zLayers,
      };

      docRef.current = nextDoc;
      setDocument(nextDoc);
      setBackdropVersion((v) => v + 1);
      scheduleAutoSave(nextDoc);
    },
    [scheduleAutoSave],
  );

  const removeBackdropImage = useCallback(() => {
    hasUserActedRef.current = true;
    const curDoc = docRef.current;
    const curLayer = resolveActiveZLayer(curDoc);
    const nextDoc: MapDocumentV1 = {
      ...curDoc,
      view:
        curLayer.id === 'surface'
          ? { ...curDoc.view, backdrop: null }
          : curDoc.view,
      zLayers:
        curLayer.id !== 'surface'
          ? ensureDocZLayers(curDoc).map((l) =>
              l.id === curLayer.id ? { ...l, backdrop: undefined } : l,
            )
          : curDoc.zLayers,
    };

    docRef.current = nextDoc;
    revisionRef.current += 1;
    undoManagerRef.current.push(nextDoc);
    syncUndoFlags();
    setDocument(nextDoc);
    setRevision(revisionRef.current);
    clearLiveBackdropReference();
    if (aiAutoAbortRef.current) {
      aiAutoRunIdRef.current += 1;
      aiAutoAbortRef.current.abort();
      aiAutoAbortRef.current = null;
      aiAutoRunningRef.current = false;
      setAiAutoState((prev) => ({ ...prev, running: false, progress: null }));
    }
    setBackdropAiHintDismissed(false);
    setBackdropOverviewSafely(null);
    setBackdropImportState({ stage: 'idle', percent: 0 });
    setAiCropRect(null);
    scheduleAutoSave(nextDoc);
    showToast('已移除当前底图图片', 'info');
  }, [
    clearLiveBackdropReference,
    scheduleAutoSave,
    setBackdropOverviewSafely,
    showToast,
    syncUndoFlags,
  ]);

  /* ---- Realm / Province Polygon Drawing, Local Magic Wand & AI Visual Extraction ---- */

  const createNewProvince = useCallback(
    (options?: {
      name?: string;
      realmId?: string | null;
      color?: string;
    }): string | null => {
      const curDoc = docRef.current;
      const curScene = sceneRef.current;
      const existingProvinces = curDoc.layers.provinces ?? [];
      const idx = existingProvinces.length;
      const parentRealmId =
        options?.realmId !== undefined
          ? options.realmId
          : toolSettingsRef.current.provinceParentRealmId;
      const validParentId =
        parentRealmId && curDoc.layers.realms.some((r) => r.id === parentRealmId)
          ? parentRealmId
          : null;
      const name = options?.name?.trim() || `新行省 ${idx + 1}`;
      const anchor: Vec2 = [curScene.width * 0.5, curScene.height * 0.5];
      const res = runMutation(
        {
          type: 'province:create',
          province: {
            name,
            realmId: validParentId,
            ...(options?.color ? { color: options.color } : {}),
            labelAnchor: anchor,
            source: 'manual',
          },
        },
        { actor: 'user', summary: `建立新行省「${name}」` },
      );
      const createdId = res.affectedEntityIds[0] ?? null;
      if (createdId) {
        setToolSettings((prev) => ({
          ...prev,
          territoryEditTarget: 'province',
          provinceBrushTargetId: createdId,
          ...(prev.realmToolMode === 'eraser' ? { realmToolMode: 'brush' } : {}),
        }));
      }
      return createdId;
    },
    [runMutation],
  );

  const commitRingToActiveTerritory = useCallback(
    (
      ring: Vec2[],
      actionVerb: string,
      holes?: Vec2[][],
    ): { id: string; name: string; isProvince: boolean } | null => {
      if (ring.length < 3) return null;
      const curDoc = docRef.current;
      const curLayer = resolveActiveZLayer(curDoc);
      if (curLayer.kind !== 'surface') {
        showToast(
          `当前位于「${curLayer.label}」，国家与行省疆域绘制仅在地表层可用`,
          'warning',
        );
        return null;
      }
      const settings = toolSettingsRef.current;
      const subtractOthers = settings.realmSubtractOthers;
      const holesPatch = holes && holes.length > 0 ? { holes } : {};

      if (settings.territoryEditTarget === 'province') {
        const existingProvinces = curDoc.layers.provinces ?? [];
        const targetProv = settings.provinceBrushTargetId
          ? existingProvinces.find((p) => p.id === settings.provinceBrushTargetId)
          : undefined;

        if (targetProv) {
          runMutation(
            {
              type: 'province:addPolygon',
              provinceId: targetProv.id,
              ring,
              ...holesPatch,
              mode: 'append',
              smoothPasses: 0,
              subtractOthers,
            },
            { actor: 'user', summary: `${actionVerb}「${targetProv.name}」行省边界` },
          );
          return { id: targetProv.id, name: targetProv.name, isProvince: true };
        }

        const usedIds = new Set(existingProvinces.map((p) => p.id));
        let idx = existingProvinces.length + 1;
        while (usedIds.has(`prov_${idx}`)) {
          idx += 1;
        }
        const newProvId = `prov_${idx}`;
        const newProvName = `新行省 ${existingProvinces.length + 1}`;
        const parentRealmId =
          settings.provinceParentRealmId &&
          curDoc.layers.realms.some((r) => r.id === settings.provinceParentRealmId)
            ? settings.provinceParentRealmId
            : null;

        let cx = 0;
        let cy = 0;
        for (const pt of ring) {
          cx += pt[0];
          cy += pt[1];
        }
        const anchor: Vec2 = [
          Math.round((cx / ring.length) * 10) / 10,
          Math.round((cy / ring.length) * 10) / 10,
        ];

        const batchMutations: SingleWorldMutation[] = [
          {
            type: 'province:create',
            province: {
              id: newProvId,
              name: newProvName,
              realmId: parentRealmId,
              labelAnchor: anchor,
              source: 'manual',
            },
          },
          {
            type: 'province:addPolygon',
            provinceId: newProvId,
            ring,
            ...holesPatch,
            mode: 'append',
            smoothPasses: 0,
            subtractOthers,
          },
        ];

        runMutation(
          {
            type: 'world:batch',
            mutations: batchMutations,
            summary: `${actionVerb}并新建行省「${newProvName}」`,
          },
          { actor: 'user', summary: `${actionVerb}并新建行省「${newProvName}」` },
        );

        setToolSettings((prev) => ({
          ...prev,
          provinceBrushTargetId: newProvId,
        }));
        return { id: newProvId, name: newProvName, isProvince: true };
      }

      const targetId = settings.realmBrushTargetId;
      const existingRealm = targetId
        ? curDoc.layers.realms.find((r) => r.id === targetId)
        : undefined;

      if (existingRealm) {
        runMutation(
          {
            type: 'realm:addPolygon',
            realmId: existingRealm.id,
            ring,
            ...holesPatch,
            mode: 'append',
            smoothPasses: 0,
            updateSettlements: true,
            subtractOthers,
          },
          { actor: 'user', summary: `${actionVerb}「${existingRealm.name}」疆域` },
        );
        return { id: existingRealm.id, name: existingRealm.name, isProvince: false };
      }

      // Auto-create a new realm atomically alongside its first polygon on clean canvases
      const usedIds = new Set(curDoc.layers.realms.map((r) => r.id));
      let idx = curDoc.layers.realms.length + 1;
      while (usedIds.has(`realm_${idx}`)) {
        idx += 1;
      }
      const newRealmId = `realm_${idx}`;
      const newRealmName = `新势力 ${curDoc.layers.realms.length + 1}`;
      const color =
        REALM_COLOR_PALETTE[curDoc.layers.realms.length % REALM_COLOR_PALETTE.length];

      let cx = 0;
      let cy = 0;
      for (const pt of ring) {
        cx += pt[0];
        cy += pt[1];
      }
      const anchor: Vec2 = [
        Math.round((cx / ring.length) * 10) / 10,
        Math.round((cy / ring.length) * 10) / 10,
      ];

      const batchMutations: SingleWorldMutation[] = [
        {
          type: 'realm:create',
          realm: {
            id: newRealmId,
            name: newRealmName,
            type: 'kingdom',
            color,
            labelAnchor: anchor,
            source: 'manual',
            allowAnyCanvas: true,
          },
        },
        {
          type: 'realm:addPolygon',
          realmId: newRealmId,
          ring,
          ...holesPatch,
          mode: 'append',
          smoothPasses: 0,
          updateSettlements: true,
          subtractOthers,
        },
      ];

      runMutation(
        {
          type: 'world:batch',
          mutations: batchMutations,
          summary: `${actionVerb}并新建势力「${newRealmName}」`,
        },
        { actor: 'user', summary: `${actionVerb}并新建势力「${newRealmName}」` },
      );

      setToolSettings((prev) => ({ ...prev, realmBrushTargetId: newRealmId }));
      return { id: newRealmId, name: newRealmName, isProvince: false };
    },
    [runMutation, showToast],
  );

  const appendPolygonDraftPoint = useCallback((point: Vec2) => {
    setPolygonDraft((prev) => [...prev, [Math.round(point[0] * 10) / 10, Math.round(point[1] * 10) / 10]]);
  }, []);

  const popPolygonDraftPoint = useCallback(() => {
    setPolygonDraft((prev) => (prev.length > 0 ? prev.slice(0, -1) : prev));
  }, []);

  const clearPolygonDraft = useCallback(() => {
    setPolygonDraft([]);
  }, []);

  const commitPolygonDraft = useCallback((): boolean => {
    const pts = polygonDraftRef.current;
    if (pts.length < 3) {
      showToast('多边形至少需要 3 个顶点才能闭合', 'warning');
      return false;
    }
    const committed = commitRingToActiveTerritory(pts, '多边形圈地');
    setPolygonDraft([]);
    if (committed) {
      showToast(
        committed.isProvince
          ? `已为行省「${committed.name}」写入多边形边界（${pts.length} 个顶点，可 Ctrl+Z 撤销）`
          : `已为「${committed.name}」写入多边形疆域（${pts.length} 个顶点，可 Ctrl+Z 撤销）`,
        'success',
      );
      return true;
    }
    return false;
  }, [commitRingToActiveTerritory, showToast]);

  const appendGeoDraftPoint = useCallback((point: Vec2) => {
    setGeoDraft((prev) => [
      ...prev,
      [Math.round(point[0] * 10) / 10, Math.round(point[1] * 10) / 10],
    ]);
  }, []);

  const popGeoDraftPoint = useCallback(() => {
    setGeoDraft((prev) => (prev.length > 0 ? prev.slice(0, -1) : prev));
  }, []);

  const clearGeoDraft = useCallback(() => {
    setGeoDraft([]);
  }, []);

  const commitGeoDraft = useCallback((): boolean => {
    const curLayer = resolveActiveZLayer(docRef.current);
    if (curLayer.kind !== 'surface') {
      showToast(
        `当前位于「${curLayer.label}」，手绘河湖仅在地表层可用`,
        'warning',
      );
      setGeoDraft([]);
      return false;
    }
    const pts = geoDraftRef.current;
    const brushMode = toolSettingsRef.current.terrainBrushMode;
    const geoExt = docRef.current.extensions?.[CUSTOM_GEOGRAPHY_EXTENSION_KEY] as
      | CustomGeographyExtension
      | undefined;

    if (brushMode === 'river') {
      if (pts.length < 2) {
        showToast('手绘河道至少需要 2 个点', 'warning');
        return false;
      }
      const nextNum = (geoExt?.rivers?.length ?? 0) + 1;
      const width = toolSettingsRef.current.riverBrushWidth;
      runMutation(
        {
          type: 'geography:add_river',
          river: {
            name: `手绘河道 ${nextNum}`,
            points: pts,
            width,
            source: 'manual',
          },
        },
        { actor: 'user', summary: `手绘河道 ${nextNum}（${pts.length} 点）` },
      );
      setGeoDraft([]);
      showToast(`已绘制河道（${pts.length} 个拐点，可 Ctrl+Z 撤销）`, 'success');
      return true;
    }

    if (brushMode === 'lake') {
      if (pts.length < 3) {
        showToast('手绘湖泊至少需要 3 个顶点才能闭合', 'warning');
        return false;
      }
      const nextNum = (geoExt?.lakes?.length ?? 0) + 1;
      runMutation(
        {
          type: 'geography:add_lake',
          lake: {
            name: `手绘湖泊 ${nextNum}`,
            polygon: pts,
            source: 'manual',
          },
        },
        { actor: 'user', summary: `手绘湖泊 ${nextNum}（${pts.length} 顶点）` },
      );
      setGeoDraft([]);
      showToast(`已绘制湖泊（${pts.length} 个顶点，可 Ctrl+Z 撤销）`, 'success');
      return true;
    }

    setGeoDraft([]);
    return false;
  }, [runMutation, showToast]);

  const runMagicWandAtPoint = useCallback(
    async (worldPoint: Vec2): Promise<boolean> => {
      const curDoc = docRef.current;
      const curScene = sceneRef.current;
      const curLayer = resolveActiveZLayer(curDoc);
      const curBd = resolveActiveBackdrop(curDoc, curLayer);
      if (!curBd) {
        showToast('请先在「新建 / 底图」导入地图图片，再使用魔棒吸色圈地', 'warning');
        return false;
      }

      const bounds = resolveBackdropBounds(curBd, curScene.width, curScene.height);
      if (
        worldPoint[0] < bounds[0] ||
        worldPoint[0] > bounds[2] ||
        worldPoint[1] < bounds[1] ||
        worldPoint[1] > bounds[3]
      ) {
        showToast('请点击底图图片区域内部的色块', 'warning');
        return false;
      }

      const tolerance = toolSettingsRef.current.wandTolerance;
      let source: CanvasImageSource | null = null;
      let releaseTemp = () => {};

      // Prefer zero-latency in-memory image (liveSourceImage or <=2560px overview) since wand samples <=1024px
      if (
        liveBackdropSourceRef.current &&
        liveBackdropHashRef.current === curBd.hash
      ) {
        source = liveBackdropSourceRef.current;
      } else if (backdropOverviewRef.current) {
        source = backdropOverviewRef.current;
      } else if (curBd.hash) {
        const blob = await getIdbAdapter().getBlob(curBd.hash);
        if (blob) {
          const decoded = await decodeBlobToCanvasSource(blob);
          if (decoded) {
            source = decoded;
            releaseTemp = () => closeCanvasSource(decoded);
          }
        }
      }

      if (!source) {
        showToast('底图图像尚未就绪，请稍候重试', 'warning');
        return false;
      }

      try {
        const res = extractMagicWandPolygonFromImage(source, worldPoint, bounds, {
          tolerance,
        });
        if (!res || res.ring.length < 3) {
          showToast(
            `未识别到封闭色块（当前容差 ${tolerance}），请点击色块内部或适当调高容差`,
            'warning',
          );
          return false;
        }
        const wandHoles = (res as MagicWandPolygon & { holes?: Vec2[][] }).holes;
        const committed = commitRingToActiveTerritory(
          res.ring,
          '魔棒吸色圈地',
          wandHoles,
        );
        if (committed) {
          showToast(
            committed.isProvince
              ? `魔棒已圈选行省「${committed.name}」边界（${res.ring.length} 个边界点，可 Ctrl+Z 撤销）`
              : `魔棒已圈选「${committed.name}」疆域（${res.ring.length} 个边界点，可 Ctrl+Z 撤销）`,
            'success',
          );
          return true;
        }
        return false;
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : '魔棒色块提取失败，请适当调整容差重试',
          'error',
        );
        return false;
      } finally {
        releaseTemp();
      }
    },
    [commitRingToActiveTerritory, getIdbAdapter, showToast],
  );

  /* ---- Smart Road Completion, Era Rural Settlements & Scale Calibration ---- */

  const resolvePreferredPairsFromWorldbook = useCallback(
    (docForBounds: MapDocumentV1, sceneForBounds: RenderScene): PreferredRoadPair[] => {
      const wb = mountedWorldbookRef.current;
      if (!wb || wb.routes.length === 0) return [];
      const curLayer = resolveActiveZLayer(docForBounds);
      const curBd = resolveActiveBackdrop(docForBounds, curLayer);
      const backdropBounds = curBd
        ? resolveBackdropBounds(curBd, sceneForBounds.width, sceneForBounds.height)
        : undefined;
      return buildGeographySculptPlanFromWorldbook(
        wb,
        sceneForBounds.width,
        sceneForBounds.height,
        backdropBounds,
      ).preferredRoutePairs;
    },
    [],
  );

  const smartCompleteRoadNetwork = useCallback(
    (options?: {
      density?: RoadDensityTier;
    }): {
      created: number;
      skipped: number;
    } => {
      const curDoc = docRef.current;
      const curScene = sceneRef.current;
      if (curDoc.layers.settlements.length < 2) {
        showToast('地图上至少需要 2 座城镇才能智能补全路网', 'warning');
        return { created: 0, skipped: 0 };
      }

      const density: RoadDensityTier =
        options?.density ?? toolSettingsRef.current.roadDensity ?? 'standard';
      const densityLabel = ROAD_DENSITY_TOAST_LABELS[density] ?? '标准路网';
      const preferredPairs = resolvePreferredPairsFromWorldbook(curDoc, curScene);
      const curEra: EraPresetId = curDoc.view.eraPreset ?? 'fantasy';

      const plan = planSmartRoadNetwork(curDoc, curScene, {
        density,
        preferredPairs: preferredPairs.length > 0 ? preferredPairs : undefined,
        eraPreset: curEra,
      });
      if (plan.routesToCreate.length === 0) {
        showToast(
          plan.skippedExistingPairs > 0
            ? `当前「${densityLabel}」档位的邻近城镇已全部连通（跳过 ${plan.skippedExistingPairs} 对已连通城对）`
            : '当前暂无需要补全的邻城路线',
          'info',
        );
        return { created: 0, skipped: plan.skippedExistingPairs };
      }

      const mutations: SingleWorldMutation[] = plan.routesToCreate.map((route) => ({
        type: 'route:create',
        route,
      }));
      const summary = `按「${densityLabel}」智能补全 ${plan.routesToCreate.length} 条邻城路线`;
      runMutation(
        {
          type: 'world:batch',
          mutations,
          summary,
        },
        { actor: 'user', summary },
      );
      showToast(
        `已按「${densityLabel}」智能补全 ${plan.routesToCreate.length} 条邻城路线（跳过 ${plan.skippedExistingPairs} 对已连通城对，可 Ctrl+Z 撤销）`,
        'success',
      );
      return {
        created: plan.routesToCreate.length,
        skipped: plan.skippedExistingPairs,
      };
    },
    [resolvePreferredPairsFromWorldbook, runMutation, showToast],
  );

  const rebuildRoadNetworkFromTerrain = useCallback(
    (options?: {
      density?: RoadDensityTier;
    }): { removed: number; created: number } => {
      const curDoc = docRef.current;
      const curScene = sceneRef.current;
      if (curDoc.layers.settlements.length < 2) {
        showToast('地图上至少需要 2 座城镇才能按地形重铺路网', 'warning');
        return { removed: 0, created: 0 };
      }

      const density: RoadDensityTier =
        options?.density ?? toolSettingsRef.current.roadDensity ?? 'standard';
      const densityLabel = ROAD_DENSITY_TOAST_LABELS[density] ?? '标准路网';
      const preferredPairs = resolvePreferredPairsFromWorldbook(curDoc, curScene);
      const curEra: EraPresetId = curDoc.view.eraPreset ?? 'fantasy';

      const plan = planSmartRoadNetwork(curDoc, curScene, {
        density,
        ignoreExistingRoutes: true,
        preferredPairs: preferredPairs.length > 0 ? preferredPairs : undefined,
        eraPreset: curEra,
      });

      const removableRoutes = curDoc.layers.routes.filter((r) => !r.locked);
      const mutations: SingleWorldMutation[] = [
        ...removableRoutes.map((r): SingleWorldMutation => ({
          type: 'route:remove',
          id: r.id,
        })),
        ...plan.routesToCreate.map((route): SingleWorldMutation => ({
          type: 'route:create',
          route,
        })),
      ];

      if (mutations.length === 0) {
        showToast('当前暂无可重铺的城镇路网', 'info');
        return { removed: 0, created: 0 };
      }

      const summary = `清空 ${removableRoutes.length} 条旧路并按「${densityLabel}」重铺 ${plan.routesToCreate.length} 条地形路网`;
      runMutation(
        {
          type: 'world:batch',
          mutations,
          summary,
        },
        { actor: 'user', summary },
      );
      showToast(
        `已清空 ${removableRoutes.length} 条旧路并按地形重铺 ${plan.routesToCreate.length} 条零交叉路线（可 Ctrl+Z 一键还原）`,
        'success',
      );
      return {
        removed: removableRoutes.length,
        created: plan.routesToCreate.length,
      };
    },
    [resolvePreferredPairsFromWorldbook, runMutation, showToast],
  );

  const populateEraSettlements = useCallback((): {
    settlementsAdded: number;
    routesAdded: number;
  } => {
    const curDoc = docRef.current;
    const curScene = sceneRef.current;
    const curEra: EraPresetId = curDoc.view.eraPreset ?? 'fantasy';
    const wb = mountedWorldbookRef.current;

    const result = populateEraRuralSettlements(curDoc, curScene, {
      eraPreset: curEra,
      preferredNames:
        wb && wb.minorSettlementNames.length > 0 ? wb.minorSettlementNames : undefined,
    });

    const mutations: SingleWorldMutation[] = [
      ...result.settlementsToCreate.map((settlement): SingleWorldMutation => ({
        type: 'settlement:create',
        settlement,
      })),
      ...result.routesToCreate.map((route): SingleWorldMutation => ({
        type: 'route:create',
        route,
      })),
    ];

    if (mutations.length === 0) {
      showToast('当前地形与聚落分布已较完善，暂无适合新增的村落或设施点位', 'info');
      return { settlementsAdded: 0, routesAdded: 0 };
    }

    const eraName = ERA_TOAST_LABELS[curEra] ?? '当前时代';
    const summary = `按「${eraName}」地形补全 ${result.settlementsToCreate.length} 处村落/设施${
      result.routesToCreate.length > 0 ? `与 ${result.routesToCreate.length} 条干线` : ''
    }`;

    runMutation(
      {
        type: 'world:batch',
        mutations,
        summary,
      },
      { actor: 'user', summary },
    );

    showToast(
      `已按「${eraName}」地形补全 ${result.settlementsToCreate.length} 处村落/设施${
        result.routesToCreate.length > 0 ? `、${result.routesToCreate.length} 条时代干线` : ''
      }（可 Ctrl+Z 撤销）`,
      'success',
    );
    return {
      settlementsAdded: result.settlementsToCreate.length,
      routesAdded: result.routesToCreate.length,
    };
  }, [runMutation, showToast]);

  /* ---- Session-Wide Mounted Worldbook & 0-Cost World Empower ---- */

  const mountWorldbookText = useCallback(
    (raw: string, name?: string): WorldbookGeoIndex | null => {
      const sourceName = name?.trim() || 'worldbook.txt';
      const indexed = indexWorldbookText(raw, sourceName);
      if (indexed.entryCount === 0 && indexed.knownPlaces.length === 0) {
        showToast(
          `未能在「${sourceName}」中解析出有效世界书条目，请确认文件为 .json 或 .txt 文本`,
          'warning',
        );
        return null;
      }
      mountedWorldbookRef.current = indexed;
      setMountedWorldbook(indexed);
      if (indexed.knownPlaces.length > 0) {
        setAiAutoState((prev) => ({
          ...prev,
          knownPlaces: indexed.knownPlaces,
          worldbookName: indexed.sourceName,
        }));
      }
      return indexed;
    },
    [showToast],
  );

  const mountWorldbookFile = useCallback(
    async (file: File): Promise<WorldbookGeoIndex | null> => {
      try {
        const rawText = await file.text();
        const indexed = mountWorldbookText(rawText, file.name);
        if (indexed) {
          showToast(
            `已挂载世界书「${indexed.sourceName}」（${indexed.entryCount} 条有效设定 · ${indexed.anchors.length} 处坐标锚点 · ${indexed.routes.length} 条交通线）`,
            'success',
          );
        }
        return indexed;
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : '读取世界书文件失败',
          'error',
        );
        return null;
      }
    },
    [mountWorldbookText, showToast],
  );

  const clearMountedWorldbook = useCallback(() => {
    mountedWorldbookRef.current = null;
    setMountedWorldbook(null);
    showToast('已卸载当前会话世界书', 'info');
  }, [showToast]);

  const applyMountedWorldbookToWorld = useCallback(
    (options?: { forceSculptOnBackdrop?: boolean }): {
      modifiedCells: number;
      settlementsAdded: number;
      realmsAdded: number;
      riversAdded: number;
      lakesAdded: number;
      routesAdded: number;
    } | null => {
    const wb = mountedWorldbookRef.current;
    if (!wb) {
      showToast('请先导入并挂载世界书文件（.json / .txt）', 'warning');
      return null;
    }

    hasUserActedRef.current = true;
    setTimelinePlaying(false);

    const curDoc = docRef.current;
    const curScene = sceneRef.current;
    const curLayer = resolveActiveZLayer(curDoc);
    const curBackdrop = resolveActiveBackdrop(curDoc, curLayer);
    const backdropBounds = curBackdrop
      ? resolveBackdropBounds(curBackdrop, curScene.width, curScene.height)
      : undefined;

    const hasBackdrop = Boolean(curDoc.view.backdrop || curBackdrop);
    const forceSculpt = options?.forceSculptOnBackdrop === true;
    const isSafeBackdropEmpower = hasBackdrop && !forceSculpt;

    const plan = buildGeographySculptPlanFromWorldbook(
      wb,
      curScene.width,
      curScene.height,
      backdropBounds,
      { hasBackdrop, forceSculptOnBackdrop: forceSculpt },
    );

    const sculptInputWithScale = {
      ...plan.sculptInput,
      ...(plan.scaleConfig
        ? {
            scaleOverride: {
              units: plan.scaleConfig.units,
              unitsPerLogicalUnit: plan.scaleConfig.unitsPerLogicalUnit,
            },
          }
        : {}),
    };

    const sculpted = isSafeBackdropEmpower
      ? (() => {
          const nextDoc = deepClone(curDoc);
          if (plan.scaleConfig) {
            nextDoc.coordinateSystem = {
              ...nextDoc.coordinateSystem,
              scale: {
                ...nextDoc.coordinateSystem.scale,
                units: plan.scaleConfig.units,
                unitsPerLogicalUnit: plan.scaleConfig.unitsPerLogicalUnit,
              },
            };
          }
          return {
            document: nextDoc,
            scene: buildRenderScene(nextDoc),
            modifiedCells: 0,
            riversAdded: 0,
            lakesAdded: 0,
          };
        })()
      : sculptGeographyFromFeatures(curDoc, curScene, sculptInputWithScale);

    let workingDoc = sculpted.document;
    let workingScene = sculpted.scene;

    // Non-destructively merge new realms & settlements from worldbook (preserve all existing!)
    // Strong dedup: normalized name equality OR tight proximity (<= 24u) with similar/overlapping names
    const normEntityKey = (raw: string): string =>
      raw
        .trim()
        .toLowerCase()
        .replace(/[\s·\-—_'"「」『』《》【】[\]()（）]+/g, '');
    const existingRealmNames = new Set(
      workingDoc.layers.realms.map((r) => normEntityKey(r.name)),
    );
    const existingSettlementNames = new Set(
      workingDoc.layers.settlements.map((s) => normEntityKey(s.name)),
    );
    const entityMutations: SingleWorldMutation[] = [];
    let realmsAdded = 0;
    let settlementsAdded = 0;
    let realmColorIdx = workingDoc.layers.realms.length;

    for (const r of plan.realmsToCreate) {
      const key = normEntityKey(r.name);
      if (!key || existingRealmNames.has(key)) continue;
      const tooCloseSameRealm = workingDoc.layers.realms.some((ex) => {
        const exKey = normEntityKey(ex.name);
        if (!exKey) return false;
        const anchor = ex.labelAnchor;
        const close =
          Boolean(anchor) &&
          Math.hypot(anchor![0] - r.position[0], anchor![1] - r.position[1]) <= 24;
        return close && (exKey.includes(key) || key.includes(exKey));
      });
      if (tooCloseSameRealm) continue;
      existingRealmNames.add(key);
      entityMutations.push({
        type: 'realm:create',
        realm: {
          name: r.name.trim(),
          type: 'kingdom',
          color: REALM_COLOR_PALETTE[realmColorIdx % REALM_COLOR_PALETTE.length],
          labelAnchor: r.position,
          summary: r.summary,
          source: 'manual',
          allowAnyCanvas: true,
        },
      });
      realmColorIdx += 1;
      realmsAdded += 1;
    }

    for (const s of plan.settlementsToCreate) {
      const key = normEntityKey(s.name);
      if (!key || existingSettlementNames.has(key)) continue;
      const tooCloseSame = workingDoc.layers.settlements.some((ex) => {
        const exKey = normEntityKey(ex.name);
        const distUnits = Math.hypot(
          ex.position[0] - s.position[0],
          ex.position[1] - s.position[1],
        );
        if (distUnits <= 24 && (exKey.includes(key) || key.includes(exKey))) {
          return true;
        }
        return false;
      });
      if (tooCloseSame) continue;
      existingSettlementNames.add(key);
      entityMutations.push({
        type: 'settlement:create',
        settlement: s,
      });
      settlementsAdded += 1;
    }

    if (entityMutations.length > 0) {
      const merged = applyMutation(
        workingDoc,
        {
          type: 'world:batch',
          mutations: entityMutations,
          summary: '世界书实体坐标合并',
        },
        { actor: 'user', recordLog: false },
      );
      workingDoc = merged.document;
      workingScene = merged.scene;
    }

    let routesAdded = 0;
    if (
      workingDoc.layers.settlements.length >= 2 &&
      plan.preferredRoutePairs.length > 0
    ) {
      const routePlan = planSmartRoadNetwork(workingDoc, workingScene, {
        density: toolSettingsRef.current.roadDensity ?? 'standard',
        preferredPairs: plan.preferredRoutePairs,
        eraPreset: workingDoc.view.eraPreset ?? 'fantasy',
      });
      if (routePlan.routesToCreate.length > 0) {
        const routeMerged = applyMutation(
          workingDoc,
          {
            type: 'world:batch',
            mutations: routePlan.routesToCreate.map((route): SingleWorldMutation => ({
              type: 'route:create',
              route,
            })),
            summary: '世界书地形交通网补全',
          },
          { actor: 'user', recordLog: false },
        );
        workingDoc = routeMerged.document;
        workingScene = routeMerged.scene;
        routesAdded = routePlan.routesToCreate.length;
      }
    }

    // Only auto-enable contours/hypsometric when we actually sculpted terrain!
    // In backdrop-safe empower mode, NEVER flood the user's artwork with green ocean wash!
    const finalDoc = deepClone(workingDoc);
    if (!isSafeBackdropEmpower) {
      finalDoc.view = {
        ...finalDoc.view,
        layerVisibility: {
          ...finalDoc.view.layerVisibility,
          contours: true,
          ...(hasBackdrop && forceSculpt ? { hypsometric: true } : {}),
        },
      };
    }
    const waterFeaturesAdded = sculpted.riversAdded + sculpted.lakesAdded;
    const summaryText = isSafeBackdropEmpower
      ? `按原画保护模式赋能世界书「${wb.sourceName}」（校准比例尺、补齐 ${settlementsAdded} 座城镇${realmsAdded > 0 ? `、${realmsAdded} 个政权` : ''}与 ${routesAdded} 条优先路线，未覆写原画海陆地形）`
      : `从世界书「${wb.sourceName}」0费用赋能地形（雕刻 ${sculpted.modifiedCells} 格、新增 ${settlementsAdded} 城镇、${waterFeaturesAdded} 条河湖${routesAdded > 0 ? `、${routesAdded} 条路线` : ''}）`;
    finalDoc.timeline.eventLog.push({
      id: `evt_wb_empower_${Date.now().toString(36)}`,
      timestamp: new Date().toISOString(),
      snapshotId: finalDoc.timeline.activeSnapshotId,
      actor: 'user',
      summary: summaryText,
      mutation: {
        type: 'world:batch',
        mutations: entityMutations.slice(0, 120),
        summary: summaryText,
      },
    });
    finalDoc.meta.updatedAt = new Date().toISOString();

    const finalScene = buildRenderScene(finalDoc);
    docRef.current = finalDoc;
    sceneRef.current = finalScene;
    revisionRef.current += 1;
    const nextRev = revisionRef.current;

    undoManagerRef.current.push(finalDoc);
    syncUndoFlags();
    setDocument(finalDoc);
    setScene(finalScene);
    setRevision(nextRev);
    syncRealmBrushDefault(finalDoc);
    scheduleAutoSave(finalDoc);

    bridgeRef.current?.emit('document:change', {
      mapId: finalDoc.meta.id,
      revision: nextRev,
      reason: 'edit',
      dirty: true,
      changedLayers: isSafeBackdropEmpower
        ? ['realms', 'settlements', 'routes', 'labels']
        : ['terrain', 'biomes', 'water', 'realms', 'settlements', 'routes', 'labels'],
    });

    if (isSafeBackdropEmpower) {
      showToast(
        `已按原画保护模式赋能：校准比例尺、补齐 ${settlementsAdded} 座城镇与 ${routesAdded} 条优先路线（未覆写原画海陆地形）`,
        'success',
      );
    } else {
      showToast(
        `已从世界书赋能地形与等高线（雕刻 ${sculpted.modifiedCells} 格、新增 ${settlementsAdded} 城镇、${waterFeaturesAdded} 条河湖${routesAdded > 0 ? `、${routesAdded} 条路线` : ''}，可 Ctrl+Z 撤销）`,
        'success',
      );
    }

    return {
      modifiedCells: sculpted.modifiedCells,
      settlementsAdded,
      realmsAdded,
      riversAdded: sculpted.riversAdded,
      lakesAdded: sculpted.lakesAdded,
      routesAdded,
    };
  }, [scheduleAutoSave, showToast, syncRealmBrushDefault, syncUndoFlags]);

  const openScalePopover = useCallback(() => {
    setTwoPointCalibration({ active: false, pointA: null, pointB: null });
    setScalePopoverOpen(true);
  }, []);

  const closeScalePopover = useCallback(() => {
    setScalePopoverOpen(false);
  }, []);

  const toggleScalePopover = useCallback(() => {
    setTwoPointCalibration({ active: false, pointA: null, pointB: null });
    setScalePopoverOpen((prev) => !prev);
  }, []);

  const startTwoPointCalibration = useCallback(() => {
    setScalePopoverOpen(false);
    setAiCropMode(false);
    setRouteDraft(null);
    setPolygonDraft([]);
    setGeoDraft([]);
    setTwoPointCalibration({ active: true, pointA: null, pointB: null });
    showToast('已进入图上两点定尺：请先点击第 1 个参考点（按 Esc 取消）', 'info');
  }, [showToast]);

  const pickTwoPointCalibrationPoint = useCallback(
    (worldPoint: Vec2) => {
      const snapped: Vec2 = [
        Math.round(worldPoint[0] * 10) / 10,
        Math.round(worldPoint[1] * 10) / 10,
      ];
      setTwoPointCalibration((prev) => {
        if (!prev.active) return prev;
        if (!prev.pointA) {
          return { active: true, pointA: snapped, pointB: null };
        }
        if (!prev.pointB) {
          const d = Math.hypot(
            snapped[0] - prev.pointA[0],
            snapped[1] - prev.pointA[1],
          );
          if (d < 2) {
            showToast('两点距离过近，请点击距离更远的第 2 个参考点', 'warning');
            return prev;
          }
          return { active: true, pointA: prev.pointA, pointB: snapped };
        }
        return prev;
      });
    },
    [showToast],
  );

  const resetTwoPointCalibrationPoints = useCallback(() => {
    setTwoPointCalibration({ active: true, pointA: null, pointB: null });
  }, []);

  const cancelTwoPointCalibration = useCallback(() => {
    setTwoPointCalibration({ active: false, pointA: null, pointB: null });
  }, []);

  const applyScaleUpdate = useCallback(
    (
      input: Omit<ScaleUpdateMutation, 'type'>,
      customSummary?: string,
    ): boolean => {
      const res = runMutation(
        {
          type: 'scale:update',
          ...input,
        },
        { actor: 'user', summary: customSummary ?? '调整地图世界大小与比例尺' },
      );

      // Keep active backdrop's cached calibrated scale aligned if present
      const curDoc = res.document;
      const nextScale = curDoc.coordinateSystem.scale;
      const curLayer = resolveActiveZLayer(curDoc);
      const curBd = resolveActiveBackdrop(curDoc, curLayer);
      if (
        curBd &&
        curBd.calibratedUnitsPerLogicalUnit !== nextScale.unitsPerLogicalUnit
      ) {
        const syncedDoc: MapDocumentV1 = {
          ...curDoc,
          view:
            curLayer.id === 'surface' && curDoc.view.backdrop
              ? {
                  ...curDoc.view,
                  backdrop: {
                    ...curDoc.view.backdrop,
                    calibratedUnitsPerLogicalUnit: nextScale.unitsPerLogicalUnit,
                  },
                }
              : curDoc.view,
          zLayers:
            curLayer.id !== 'surface' && curDoc.zLayers
              ? curDoc.zLayers.map((l) =>
                  l.id === curLayer.id && l.backdrop
                    ? {
                        ...l,
                        backdrop: {
                          ...l.backdrop,
                          calibratedUnitsPerLogicalUnit: nextScale.unitsPerLogicalUnit,
                        },
                      }
                    : l,
                )
              : curDoc.zLayers,
        };
        docRef.current = syncedDoc;
        setDocument(syncedDoc);
        scheduleAutoSave(syncedDoc);
      }

      setTwoPointCalibration({ active: false, pointA: null, pointB: null });
      showToast(customSummary ?? '已更新地图比例尺（可 Ctrl+Z 撤销）', 'success');
      return true;
    },
    [runMutation, scheduleAutoSave, showToast],
  );

  const openAiExtract = useCallback(() => {
    setAiCropMode(false);
    setAiExtractOpen(true);
  }, []);

  const closeAiExtract = useCallback(() => {
    setAiExtractOpen(false);
  }, []);

  const startAiCropSelection = useCallback(() => {
    setAiExtractOpen(false);
    setAiCropMode(true);
    setPolygonDraft([]);
    setGeoDraft([]);
    setRouteDraft(null);
    showToast('请在画布上按住左键拖框选择要 1:1 裁切的局部区域（按 Esc 取消）', 'info');
  }, [showToast]);

  const completeAiCropSelection = useCallback(
    (worldRect: BBox) => {
      setAiCropRect(worldRect);
      setAiCropMode(false);
      setAiExtractOpen(true);
      showToast('已框选局部区域，可直接导出 1:1 原像素参考图与提示词', 'success');
    },
    [showToast],
  );

  const cancelAiCropSelection = useCallback(() => {
    setAiCropMode(false);
    setAiExtractOpen(true);
  }, []);

  const clearAiCropRect = useCallback(() => {
    setAiCropRect(null);
  }, []);

  const applyAiExtractPayload = useCallback(
    (
      payload: AiMapExtractPayload,
      options?: { proximityThreshold?: number },
    ): AiExtractMergePlan => {
      const plan = planAiExtractMergeMutations(
        docRef.current,
        sceneRef.current,
        payload,
        options,
      );
      if (plan.mutation.mutations.length > 0) {
        runMutation(plan.mutation, {
          actor: 'user',
          summary: plan.summary,
        });
        showToast(`${plan.summary}（支持一键 Ctrl+Z 整步撤销）`, 'success');
      } else {
        showToast(plan.summary, 'info');
      }
      return plan;
    },
    [runMutation, showToast],
  );

  const dismissBackdropAiHint = useCallback(() => {
    setBackdropAiHintDismissed(true);
  }, []);

  const setAiAutoMode = useCallback((mode: AiAutoExtractionMode) => {
    setAiAutoState((prev) => (prev.mode === mode ? prev : { ...prev, mode }));
  }, []);

  const setAiAutoKnownPlaces = useCallback(
    (places: string[], worldbookName: string | null) => {
      setAiAutoState((prev) => ({
        ...prev,
        knownPlaces: places,
        worldbookName,
      }));
    },
    [],
  );

  const clearAiAutoSummary = useCallback(() => {
    setAiAutoState((prev) => ({
      ...prev,
      summary: null,
      progress: prev.running ? prev.progress : null,
    }));
    setAiAutoChunkLogs([]);
  }, []);

  const stopAutoAiExtraction = useCallback(() => {
    if (aiAutoAbortRef.current && !aiAutoAbortRef.current.signal.aborted) {
      aiAutoAbortRef.current.abort();
      setAiAutoState((prev) =>
        prev.running && prev.progress
          ? {
              ...prev,
              progress: {
                ...prev.progress,
                statusMessage: '正在停止并保留已识别成果...',
              },
            }
          : prev,
      );
    }
  }, []);

  const startAutoAiExtraction = useCallback(
    async (
      config: AiVisionProviderConfig,
      mode: AiAutoExtractionMode,
      knownPlaces?: string[],
    ): Promise<RunAutoAiMapExtractionSummary | null> => {
      if (aiAutoRunningRef.current) {
        showToast('AI 全自动识图正在进行中，请等待完成或先点击停止', 'info');
        return null;
      }

      const curDoc = docRef.current;
      const curLayer = resolveActiveZLayer(curDoc);
      const curBackdrop = resolveActiveBackdrop(curDoc, curLayer);
      if (!curBackdrop) {
        showToast('请先导入高清地图底图后再启动全自动识图', 'warning');
        return null;
      }

      const controller = new AbortController();
      const runId = ++aiAutoRunIdRef.current;
      aiAutoAbortRef.current = controller;
      aiAutoRunningRef.current = true;

      const effectivePlaces =
        knownPlaces !== undefined ? knownPlaces : aiAutoStateRef.current.knownPlaces;

      setAiAutoChunkLogs([]);
      setAiAutoState((prev) => ({
        ...prev,
        running: true,
        mode,
        summary: null,
        knownPlaces: effectivePlaces,
        progress: {
          phase: 'preparing',
          completedSteps: 0,
          totalSteps: 1,
          activeChunkLabels: [],
          failedChunks: 0,
          retriedChunks: 0,
          discoveredRealms: 0,
          discoveredSettlements: 0,
          discoveredRoutes: 0,
          statusMessage: '正在准备底图高清原图...',
        },
      }));

      const handle = await loadBackdropHighResImage();
      if (!handle || controller.signal.aborted || runId !== aiAutoRunIdRef.current) {
        handle?.release();
        if (runId === aiAutoRunIdRef.current) {
          aiAutoRunningRef.current = false;
          aiAutoAbortRef.current = null;
          setAiAutoState((prev) => ({
            ...prev,
            running: false,
            progress: controller.signal.aborted
              ? {
                  phase: 'aborted',
                  completedSteps: 0,
                  totalSteps: 1,
                  activeChunkLabels: [],
                  failedChunks: 0,
                  retriedChunks: 0,
                  discoveredRealms: 0,
                  discoveredSettlements: 0,
                  discoveredRoutes: 0,
                  statusMessage: '已取消全自动识图',
                }
              : {
                  phase: 'error',
                  completedSteps: 0,
                  totalSteps: 1,
                  activeChunkLabels: [],
                  failedChunks: 0,
                  retriedChunks: 0,
                  discoveredRealms: 0,
                  discoveredSettlements: 0,
                  discoveredRoutes: 0,
                  statusMessage: '无法读取当前底图高清原图，请重新导入底图后再试',
                  lastError: '无法读取当前底图高清原图',
                },
          }));
          if (!controller.signal.aborted) {
            showToast('无法读取当前底图高清原图，请重新导入底图后再试', 'error');
          }
        }
        return null;
      }

      // Snapshot pre-run document so the entire multi-chunk run becomes 1 clean undo checkpoint
      const preAutoDoc = deepClone(docRef.current);
      const targetNodeId = activeNodeIdRef.current;
      const worldBounds = resolveBackdropBounds(
        curBackdrop,
        sceneRef.current.width,
        sceneRef.current.height,
      );

      let appliedRealmsCreated = 0;
      let appliedRealmsUpdated = 0;
      let appliedProvincesCreated = 0;
      let appliedProvincesUpdated = 0;
      let appliedSettlementsCreated = 0;
      let appliedRoutesCreated = 0;
      const collectedMutations: SingleWorldMutation[] = [];

      const commitSingleUndoCheckpoint = (
        status: RunAutoAiMapExtractionSummary['status'],
      ): string | null => {
        if (
          collectedMutations.length === 0 ||
          activeNodeIdRef.current !== targetNodeId ||
          docRef.current.meta.id !== preAutoDoc.meta.id
        ) {
          return null;
        }

        const modeLabel = mode === 'hd-chunks' ? '高清全细节' : '极速宏观';
        const statusSuffix =
          status === 'aborted'
            ? '（已停止并保留成果）'
            : status === 'partial_error'
              ? '（部分分块失败，已保留成果）'
              : '';
        const statParts: string[] = [];
        if (appliedRealmsCreated > 0) statParts.push(`新增 ${appliedRealmsCreated} 个势力`);
        if (appliedRealmsUpdated > 0) statParts.push(`融合 ${appliedRealmsUpdated} 处势力边界`);
        if (appliedProvincesCreated > 0) statParts.push(`新增 ${appliedProvincesCreated} 个行省`);
        if (appliedProvincesUpdated > 0) statParts.push(`融合 ${appliedProvincesUpdated} 处行省边界`);
        if (appliedSettlementsCreated > 0) {
          statParts.push(`新增 ${appliedSettlementsCreated} 座城镇`);
        }
        if (appliedRoutesCreated > 0) statParts.push(`新增 ${appliedRoutesCreated} 条路线`);
        const summaryText = `AI 全自动识图（${modeLabel}）${statusSuffix}：${statParts.join('、') || '已增量更新地图'}`;

        // Security invariant: summary & eventLog strictly exclude API keys and base URLs
        const finalDoc = deepClone(docRef.current);
        finalDoc.timeline.eventLog.push({
          id: `evt_ai_auto_${Date.now().toString(36)}`,
          timestamp: new Date().toISOString(),
          snapshotId: finalDoc.timeline.activeSnapshotId,
          actor: 'user',
          summary: summaryText,
          mutation: {
            type: 'world:batch',
            mutations: collectedMutations.slice(0, 200),
            summary: summaryText,
          },
        });

        docRef.current = finalDoc;
        revisionRef.current += 1;
        const nextRev = revisionRef.current;

        undoManagerRef.current.push(finalDoc);
        syncUndoFlags();
        setDocument(finalDoc);
        setRevision(nextRev);
        scheduleAutoSave(finalDoc);

        bridgeRef.current?.emit('document:change', {
          mapId: finalDoc.meta.id,
          revision: nextRev,
          reason: 'edit',
          dirty: true,
          changedLayers: ['realms', 'provinces', 'settlements', 'routes', 'labels'],
        });

        return summaryText;
      };

      try {
        const summary = await runAutoAiMapExtraction({
          config,
          mode,
          sourceImage: handle.source,
          sourceWidth: curBackdrop.width,
          sourceHeight: curBackdrop.height,
          worldBounds,
          knownPlaces: effectivePlaces.length > 0 ? effectivePlaces : undefined,
          signal: controller.signal,
          onProgress: (progress) => {
            if (runId !== aiAutoRunIdRef.current) return;
            setAiAutoState((prev) => ({
              ...prev,
              progress,
            }));
          },
          onChunkResult: (result) => {
            if (
              runId !== aiAutoRunIdRef.current ||
              activeNodeIdRef.current !== targetNodeId ||
              docRef.current.meta.id !== preAutoDoc.meta.id
            ) {
              return;
            }
            const plan = planAiExtractMergeMutations(
              docRef.current,
              sceneRef.current,
              result.payload,
            );

            setAiAutoChunkLogs((prev) => [
              ...prev,
              {
                id: `chunk_${runId}_${result.stepIndex}_${prev.length}`,
                stepIndex: result.stepIndex,
                totalSteps: result.totalSteps,
                chunkLabel: result.chunkLabel,
                isMacro: result.isMacro,
                isRoadPass: result.isRoadPass,
                realmsAdded: plan.stats.realmsCreated,
                realmsUpdated: plan.stats.realmsUpdated,
                provincesAdded: plan.stats.provincesCreated,
                provincesUpdated: plan.stats.provincesUpdated,
                settlementsAdded: plan.stats.settlementsCreated,
                routesAdded: plan.stats.routesCreated,
                warnings: [...result.warnings, ...plan.warnings].slice(0, 5),
                timestamp: new Date().toISOString(),
              },
            ]);

            if (plan.mutation.mutations.length === 0) {
              return;
            }

            // Stream-merge directly onto the canvas without creating fragmented undo entries
            hasUserActedRef.current = true;
            setTimelinePlaying(false);
            const mutRes = applyMutation(docRef.current, plan.mutation, {
              actor: 'user',
              summary: `AI 识图块「${result.chunkLabel}」`,
              recordLog: false,
            });
            docRef.current = mutRes.document;
            sceneRef.current = mutRes.scene;
            revisionRef.current += 1;
            setDocument(mutRes.document);
            setScene(mutRes.scene);
            setRevision(revisionRef.current);
            syncRealmBrushDefault(mutRes.document);

            appliedRealmsCreated += plan.stats.realmsCreated;
            appliedRealmsUpdated += plan.stats.realmsUpdated;
            appliedProvincesCreated += plan.stats.provincesCreated;
            appliedProvincesUpdated += plan.stats.provincesUpdated;
            appliedSettlementsCreated += plan.stats.settlementsCreated;
            appliedRoutesCreated += plan.stats.routesCreated;
            for (const m of plan.mutation.mutations) {
              if (collectedMutations.length < 200) {
                collectedMutations.push(m);
              }
            }
          },
        });

        const checkpointSummary = commitSingleUndoCheckpoint(summary.status);

        if (runId === aiAutoRunIdRef.current) {
          setAiAutoState((prev) => ({
            ...prev,
            running: false,
            summary,
            progress: prev.progress
              ? {
                  ...prev.progress,
                  phase:
                    summary.status === 'aborted'
                      ? 'aborted'
                      : summary.status === 'partial_error' && summary.completedSteps === 0
                        ? 'error'
                        : 'completed',
                  completedSteps: summary.completedSteps,
                  totalSteps: summary.totalSteps,
                  failedChunks: summary.failedSteps,
                  activeChunkLabels: [],
                }
              : null,
          }));

          if (summary.status === 'aborted') {
            showToast(
              checkpointSummary
                ? `${checkpointSummary}（按 Ctrl+Z 可一键还原）`
                : '已停止全自动识图（未改动当前画布）',
              'info',
            );
          } else if (checkpointSummary) {
            showToast(
              `${checkpointSummary}（按 Ctrl+Z 可一键还原）`,
              summary.status === 'partial_error' ? 'warning' : 'success',
            );
          } else if (summary.errors.length > 0) {
            showToast(`全自动识图失败：${summary.errors[0]}`, 'error');
          } else {
            showToast('全自动识图完成，当前画面未检测到需要新增的实体', 'info');
          }
        }

        return summary;
      } catch (err) {
        const msg = err instanceof Error ? err.message : '全自动识图执行出现意外中断';
        const fallbackStatus: RunAutoAiMapExtractionSummary['status'] = controller.signal.aborted
          ? 'aborted'
          : 'partial_error';
        const checkpointSummary = commitSingleUndoCheckpoint(fallbackStatus);

        const fallbackSummary: RunAutoAiMapExtractionSummary = {
          status: fallbackStatus,
          completedSteps: aiAutoStateRef.current.progress?.completedSteps ?? 0,
          totalSteps: aiAutoStateRef.current.progress?.totalSteps ?? 1,
          failedSteps: 1,
          discoveredRealms: appliedRealmsCreated,
          discoveredSettlements: appliedSettlementsCreated,
          discoveredRoutes: appliedRoutesCreated,
          errors: [msg],
        };

        if (runId === aiAutoRunIdRef.current) {
          setAiAutoState((prev) => ({
            ...prev,
            running: false,
            summary: fallbackSummary,
            progress: {
              phase: fallbackStatus === 'aborted' ? 'aborted' : 'error',
              completedSteps: fallbackSummary.completedSteps,
              totalSteps: fallbackSummary.totalSteps,
              activeChunkLabels: [],
              failedChunks: 1,
              retriedChunks: prev.progress?.retriedChunks ?? 0,
              discoveredRealms: appliedRealmsCreated,
              discoveredSettlements: appliedSettlementsCreated,
              discoveredRoutes: appliedRoutesCreated,
              statusMessage: checkpointSummary
                ? '已保留已识别成果'
                : msg,
              lastError: msg,
            },
          }));
          showToast(
            checkpointSummary
              ? `${checkpointSummary}（按 Ctrl+Z 可一键还原）`
              : `全自动识图中断：${msg}`,
            checkpointSummary ? 'warning' : 'error',
          );
        }
        return fallbackSummary;
      } finally {
        handle.release();
        if (runId === aiAutoRunIdRef.current) {
          aiAutoRunningRef.current = false;
          aiAutoAbortRef.current = null;
        }
      }
    },
    [
      loadBackdropHighResImage,
      scheduleAutoSave,
      showToast,
      syncRealmBrushDefault,
      syncUndoFlags,
    ],
  );

  const clearAiGeoStatus = useCallback(() => {
    setAiGeoState((prev) => ({
      ...prev,
      lastResult: null,
      lastError: null,
      statusMessage: prev.running ? prev.statusMessage : null,
    }));
  }, []);

  const stopAutoAiGeographyExtraction = useCallback(() => {
    if (aiGeoAbortRef.current && !aiGeoAbortRef.current.signal.aborted) {
      aiGeoAbortRef.current.abort();
      setAiGeoState((prev) =>
        prev.running
          ? { ...prev, statusMessage: '正在取消 AI 自然地理提取...' }
          : prev,
      );
    }
  }, []);

  const startAutoAiGeographyExtraction = useCallback(
    async (config: AiVisionProviderConfig): Promise<boolean> => {
      if (aiGeoRunningRef.current || aiAutoRunningRef.current) {
        showToast('AI 识图或地理提取正在运行中，请稍候或先点击停止', 'info');
        return false;
      }

      const curDoc = docRef.current;
      const curLayer = resolveActiveZLayer(curDoc);
      const curBackdrop = resolveActiveBackdrop(curDoc, curLayer);
      if (!curBackdrop) {
        showToast('请先导入高清地图底图后再提取自然地理地形', 'warning');
        return false;
      }

      const controller = new AbortController();
      const runId = ++aiGeoRunIdRef.current;
      aiGeoAbortRef.current = controller;
      aiGeoRunningRef.current = true;
      const targetNodeId = activeNodeIdRef.current;
      const targetDocId = curDoc.meta.id;

      setAiGeoState({
        running: true,
        statusMessage: '正在准备底图并请求 AI 分析山海地形、河湖与植被...',
        lastResult: null,
        lastError: null,
      });

      const handle = await loadBackdropHighResImage();
      if (!handle || controller.signal.aborted || runId !== aiGeoRunIdRef.current) {
        handle?.release();
        if (runId === aiGeoRunIdRef.current) {
          aiGeoRunningRef.current = false;
          aiGeoAbortRef.current = null;
          const msg = controller.signal.aborted
            ? '已取消 AI 自然地理提取'
            : '无法读取当前底图高清原图，请重新导入底图后再试';
          setAiGeoState({
            running: false,
            statusMessage: null,
            lastResult: null,
            lastError: controller.signal.aborted ? null : msg,
          });
          showToast(msg, controller.signal.aborted ? 'info' : 'error');
        }
        return false;
      }

      try {
        const worldBounds = resolveBackdropBounds(
          curBackdrop,
          sceneRef.current.width,
          sceneRef.current.height,
        );
        const wb = mountedWorldbookRef.current;
        const worldbookContext = wb
          ? formatWorldbookContextForAiGeography(wb, 4000)
          : undefined;

        const res = await runAutoAiGeographyExtraction(config, {
          sourceImage: handle.source,
          sourceWidth: curBackdrop.width,
          sourceHeight: curBackdrop.height,
          worldBounds,
          worldbookContext,
          signal: controller.signal,
          onProgress: (progress) => {
            if (runId !== aiGeoRunIdRef.current) return;
            setAiGeoState((prev) => ({ ...prev, statusMessage: progress.message }));
          },
        });

        if (runId !== aiGeoRunIdRef.current) {
          return false;
        }

        if (res.aborted || controller.signal.aborted) {
          setAiGeoState({
            running: false,
            statusMessage: null,
            lastResult: null,
            lastError: null,
          });
          showToast('已取消 AI 自然地理提取', 'info');
          return false;
        }

        if (!res.ok || !res.sculptInput) {
          const errMsg = res.message || 'AI 自然地理提取未能返回有效地形数据';
          setAiGeoState({
            running: false,
            statusMessage: null,
            lastResult: null,
            lastError: errMsg,
          });
          showToast(`AI 自然地理提取失败：${errMsg}`, 'error');
          return false;
        }

        if (
          activeNodeIdRef.current !== targetNodeId ||
          docRef.current.meta.id !== targetDocId
        ) {
          setAiGeoState({
            running: false,
            statusMessage: null,
            lastResult: null,
            lastError: '当前已切换地图，未覆盖新画布',
          });
          return false;
        }

        // Strictly non-destructive to existing realms, provinces, settlements, routes & annotations!
        hasUserActedRef.current = true;
        setTimelinePlaying(false);
        const sculpted = sculptGeographyFromFeatures(
          docRef.current,
          sceneRef.current,
          res.sculptInput,
        );

        const finalDoc = deepClone(sculpted.document);
        finalDoc.view = {
          ...finalDoc.view,
          layerVisibility: {
            ...finalDoc.view.layerVisibility,
            contours: true,
          },
        };
        const summaryText = `AI 自然地理提取：雕刻 ${sculpted.modifiedCells} 格地形、新增 ${sculpted.riversAdded} 河道 / ${sculpted.lakesAdded} 湖泊`;
        finalDoc.timeline.eventLog.push({
          id: `evt_ai_geo_${Date.now().toString(36)}`,
          timestamp: new Date().toISOString(),
          snapshotId: finalDoc.timeline.activeSnapshotId,
          actor: 'user',
          summary: summaryText,
          mutation: {
            type: 'world:batch',
            mutations: [],
            summary: summaryText,
          },
        });
        finalDoc.meta.updatedAt = new Date().toISOString();

        const finalScene = buildRenderScene(finalDoc);
        docRef.current = finalDoc;
        sceneRef.current = finalScene;
        revisionRef.current += 1;
        const nextRev = revisionRef.current;

        undoManagerRef.current.push(finalDoc);
        syncUndoFlags();
        setDocument(finalDoc);
        setScene(finalScene);
        setRevision(nextRev);
        scheduleAutoSave(finalDoc);

        bridgeRef.current?.emit('document:change', {
          mapId: finalDoc.meta.id,
          revision: nextRev,
          reason: 'edit',
          dirty: true,
          changedLayers: ['terrain', 'biomes', 'water'],
        });

        setAiGeoState({
          running: false,
          statusMessage: null,
          lastResult: {
            modifiedCells: sculpted.modifiedCells,
            riversAdded: sculpted.riversAdded,
            lakesAdded: sculpted.lakesAdded,
            warnings: res.warnings,
          },
          lastError: null,
        });

        showToast(
          `AI 自然地理提取完成（雕刻 ${sculpted.modifiedCells} 格、新增 ${sculpted.riversAdded} 河道 / ${sculpted.lakesAdded} 湖泊，已自动开启等高线，可 Ctrl+Z 撤销）`,
          'success',
        );
        return true;
      } catch (err) {
        if (runId === aiGeoRunIdRef.current) {
          const msg = err instanceof Error ? err.message : 'AI 自然地理提取出现意外错误';
          setAiGeoState({
            running: false,
            statusMessage: null,
            lastResult: null,
            lastError: msg,
          });
          showToast(`AI 自然地理提取失败：${msg}`, 'error');
        }
        return false;
      } finally {
        handle.release();
        if (runId === aiGeoRunIdRef.current) {
          aiGeoRunningRef.current = false;
          aiGeoAbortRef.current = null;
        }
      }
    },
    [loadBackdropHighResImage, scheduleAutoSave, showToast, syncUndoFlags],
  );

  /* ---- Vertical Z-Layers & Onion Skin ---- */

  const enableZLayer = useCallback(
    (kind: ZLayerKind, label?: string) => {
      hasUserActedRef.current = true;
      const nextDoc = deepClone(docRef.current);
      const layers = ensureDocZLayers(nextDoc);
      let targetLayer: ZLayer | undefined;

      if (kind === 'floor') {
        const floorLabel = label?.trim() || `${layers.length + 1}F`;
        const isBasement = /^B\d+/i.test(floorLabel);
        const minZ = layers.reduce((m, l) => Math.min(m, l.zIndex), 0);
        const maxZ = layers.reduce((m, l) => Math.max(m, l.zIndex), 0);
        const zIndex = isBasement ? minZ - 1 : maxZ + 1;
        const id = `floor-${floorLabel.toLowerCase().replace(/[^a-z0-9]/g, '')}-${Date.now().toString(36).slice(-3)}`;
        targetLayer = {
          id,
          kind: 'floor',
          zIndex,
          label: floorLabel,
          enabled: true,
          annotations: [],
          settlements: [],
          routes: [],
        };
        layers.push(targetLayer);
      } else {
        targetLayer = layers.find((l) => l.kind === kind);
        if (targetLayer) {
          targetLayer.enabled = true;
        } else {
          const defaultMeta: Record<
            Exclude<ZLayerKind, 'floor'>,
            { id: string; zIndex: number; label: string }
          > = {
            sky: { id: 'sky', zIndex: 1, label: '空岛层' },
            surface: { id: 'surface', zIndex: 0, label: '地表' },
            bathymetry: { id: 'bathymetry', zIndex: -1, label: '海深/海床' },
            subterranean: { id: 'subterranean', zIndex: -2, label: '地下层' },
          };
          const meta = defaultMeta[kind];
          targetLayer = {
            id: meta.id,
            kind,
            zIndex: meta.zIndex,
            label: label?.trim() || meta.label,
            enabled: true,
            annotations: [],
            settlements: [],
            routes: [],
          };
          layers.push(targetLayer);
        }
      }

      nextDoc.zLayers = layers;
      nextDoc.view = {
        ...nextDoc.view,
        activeZLayerId: targetLayer.id,
      };
      nextDoc.meta.updatedAt = new Date().toISOString();

      const nextScene = buildRenderScene(nextDoc);
      docRef.current = nextDoc;
      sceneRef.current = nextScene;
      revisionRef.current += 1;
      undoManagerRef.current.push(nextDoc);
      syncUndoFlags();
      setDocument(nextDoc);
      setScene(nextScene);
      setRevision(revisionRef.current);
      setSelection(null);
      setRouteDraft(null);
      if (targetLayer.kind !== 'surface') {
        setActiveToolState((prev) =>
          prev === 'terrain' || prev === 'realm' ? 'select' : prev,
        );
        setPolygonDraft([]);
        setGeoDraft([]);
      }
      hydrateBackdropForDoc(nextDoc);
      scheduleAutoSave(nextDoc);
      const displayLayerName = targetLayer.label.endsWith('层')
        ? targetLayer.label
        : `${targetLayer.label}层`;
      showToast(`已开启并切换至「${displayLayerName}」`, 'success');
    },
    [hydrateBackdropForDoc, scheduleAutoSave, showToast, syncUndoFlags],
  );

  const setActiveZLayer = useCallback(
    (layerId: string) => {
      const curDoc = docRef.current;
      const layers = ensureDocZLayers(curDoc);
      const target = layers.find((l) => l.id === layerId);
      if (!target) return;
      if ((curDoc.view.activeZLayerId ?? 'surface') === layerId) return;

      hasUserActedRef.current = true;
      const updatedLayers = layers.map((l) =>
        l.id === layerId ? { ...l, enabled: true } : l,
      );
      const nextOnion = curDoc.view.onionSkin
        ? {
            ...curDoc.view.onionSkin,
            targetZLayerId:
              target.kind === 'floor'
                ? resolveSmartOnionSkinTargetId(updatedLayers, target)
                : 'surface',
          }
        : undefined;

      const nextDoc: MapDocumentV1 = {
        ...curDoc,
        zLayers: updatedLayers,
        view: {
          ...curDoc.view,
          activeZLayerId: layerId,
          ...(nextOnion ? { onionSkin: nextOnion } : {}),
        },
      };
      const nextScene = buildRenderScene(nextDoc);
      docRef.current = nextDoc;
      sceneRef.current = nextScene;
      setDocument(nextDoc);
      setScene(nextScene);
      setSelection(null);
      setRouteDraft(null);
      if (target.kind !== 'surface') {
        setActiveToolState((prev) => {
          if (prev === 'terrain' || prev === 'realm') {
            showToast(
              `已切至「${target.label}」，地形与疆域画笔仅在地表层可用，已自动切回选择工具`,
              'info',
            );
            return 'select';
          }
          return prev;
        });
        setPolygonDraft([]);
        setGeoDraft([]);
      }
      hydrateBackdropForDoc(nextDoc);
      scheduleAutoSave(nextDoc);
    },
    [hydrateBackdropForDoc, scheduleAutoSave, showToast],
  );

  const toggleOnionSkin = useCallback(() => {
    hasUserActedRef.current = true;
    const curDoc = docRef.current;
    const layers = ensureDocZLayers(curDoc);
    const activeLayer = resolveActiveZLayer(curDoc);
    const cur = curDoc.view.onionSkin;
    const isFloor = activeLayer.kind === 'floor';
    const nextEnabled = !(cur?.enabled ?? false);
    const smartTarget = isFloor
      ? resolveSmartOnionSkinTargetId(layers, activeLayer)
      : (cur?.targetZLayerId ?? 'surface');
    const defaultOpacity = isFloor ? 0.3 : 0.25;
    const nextOnion: OnionSkinConfig = {
      enabled: nextEnabled,
      targetZLayerId: smartTarget,
      opacity: Math.max(0, Math.min(0.6, cur?.opacity ?? defaultOpacity)),
    };
    const nextDoc: MapDocumentV1 = {
      ...curDoc,
      view: {
        ...curDoc.view,
        onionSkin: nextOnion,
      },
    };
    docRef.current = nextDoc;
    setDocument(nextDoc);
    scheduleAutoSave(nextDoc);
  }, [scheduleAutoSave]);

  const setOnionSkinOpacity = useCallback(
    (opacity: number) => {
      hasUserActedRef.current = true;
      const curDoc = docRef.current;
      const layers = ensureDocZLayers(curDoc);
      const activeLayer = resolveActiveZLayer(curDoc);
      const isFloor = activeLayer.kind === 'floor';
      const defaultOpacity = isFloor ? 0.3 : 0.25;
      const clamped = Math.max(
        0,
        Math.min(0.6, Number.isFinite(opacity) ? opacity : defaultOpacity),
      );
      const cur = curDoc.view.onionSkin;
      const smartTarget = isFloor
        ? resolveSmartOnionSkinTargetId(layers, activeLayer)
        : (cur?.targetZLayerId ?? 'surface');
      const nextOnion: OnionSkinConfig = {
        enabled: cur?.enabled ?? true,
        targetZLayerId: smartTarget,
        opacity: clamped,
      };
      const nextDoc: MapDocumentV1 = {
        ...curDoc,
        view: {
          ...curDoc.view,
          onionSkin: nextOnion,
        },
      };
      docRef.current = nextDoc;
      setDocument(nextDoc);
      scheduleAutoSave(nextDoc);
    },
    [scheduleAutoSave],
  );

  const mutateActiveZLayer = useCallback(
    (updater: (layer: ZLayer, doc: MapDocumentV1) => void) => {
      hasUserActedRef.current = true;
      const nextDoc = deepClone(docRef.current);
      const layers = ensureDocZLayers(nextDoc);
      const activeId = nextDoc.view.activeZLayerId ?? 'surface';
      const target = layers.find((l) => l.id === activeId);
      if (!target) return;
      updater(target, nextDoc);
      nextDoc.zLayers = layers;
      nextDoc.meta.updatedAt = new Date().toISOString();

      const nextScene = buildRenderScene(nextDoc);
      docRef.current = nextDoc;
      sceneRef.current = nextScene;
      revisionRef.current += 1;
      undoManagerRef.current.push(nextDoc);
      syncUndoFlags();
      setDocument(nextDoc);
      setScene(nextScene);
      setRevision(revisionRef.current);
      scheduleAutoSave(nextDoc);
    },
    [scheduleAutoSave, syncUndoFlags],
  );

  const upsertActiveZLayerAnnotation = useCallback(
    (annotation: Omit<AnnotationEntity, 'id'> & { id?: string }): string | null => {
      const id =
        annotation.id?.trim() || `zann_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      mutateActiveZLayer((layer) => {
        const list = layer.annotations ? [...layer.annotations] : [];
        const full: AnnotationEntity = { ...annotation, id };
        const idx = list.findIndex((a) => a.id === id);
        if (idx >= 0) list[idx] = full;
        else list.push(full);
        layer.annotations = list;
      });
      return id;
    },
    [mutateActiveZLayer],
  );

  const removeActiveZLayerAnnotation = useCallback(
    (id: string) => {
      mutateActiveZLayer((layer) => {
        layer.annotations = (layer.annotations ?? []).filter((a) => a.id !== id);
      });
    },
    [mutateActiveZLayer],
  );

  const upsertActiveZLayerSettlement = useCallback(
    (settlement: Omit<SettlementEntity, 'id'> & { id?: string }): string | null => {
      const id =
        settlement.id?.trim() || `zstl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      mutateActiveZLayer((layer, nextDoc) => {
        const list = layer.settlements ? [...layer.settlements] : [];
        const full: SettlementEntity = { ...settlement, id };
        const idx = list.findIndex((s) => s.id === id);
        if (idx >= 0) list[idx] = full;
        else list.push(full);
        layer.settlements = list;
        syncStreetLandmarkWithSettlement(nextDoc, layer.id, full);
      });
      return id;
    },
    [mutateActiveZLayer],
  );

  const removeActiveZLayerSettlement = useCallback(
    (id: string) => {
      mutateActiveZLayer((layer, nextDoc) => {
        layer.settlements = (layer.settlements ?? []).filter((s) => s.id !== id);
        removeStreetLandmarkByEntityId(nextDoc, layer.id, id);
      });
    },
    [mutateActiveZLayer],
  );

  const addCustomCityFloor = useCallback(
    (label?: string, options?: { underground?: boolean }): string | null => {
      hasUserActedRef.current = true;
      setTimelinePlaying(false);

      const nextDoc = deepClone(docRef.current);
      const layers = ensureDocZLayers(nextDoc);
      const rawLabel = label?.trim() ?? '';
      const isBasement =
        options?.underground === true || /^B\d+/i.test(rawLabel);

      const existingFloors = layers.filter((l) => l.kind === 'floor');
      const hasZeroFloor = existingFloors.some((l) => l.zIndex === 0);
      const isStreetCity = Boolean(
        nextDoc.extensions[STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY] ||
          nextDoc.extensions[STREET_LAYOUT_EXTENSION_KEY] ||
          nextDoc.extensions[CITY_BLUEPRINT_EXTENSION_KEY],
      );

      // Promote single-layer street map seamlessly to floor-1f if adding a second floor
      if (isStreetCity && existingFloors.length === 0) {
        const existingPrimary = nextDoc.extensions[STREET_LAYOUT_EXTENSION_KEY] as
          | unknown
          | undefined as StreetLayoutScene | undefined;
        const mainFloor: ZLayer = {
          id: 'floor-1f',
          kind: 'floor',
          zIndex: 0,
          label: '一层·主城 (1F)',
          enabled: true,
          annotations: deepClone(nextDoc.layers.annotations),
          settlements: deepClone(nextDoc.layers.settlements),
          routes: deepClone(nextDoc.layers.routes),
        };
        nextDoc.zLayers = [mainFloor];
        if (existingPrimary) {
          const mapByLayer: Record<string, StreetLayoutScene> = {
            'floor-1f': {
              ...deepClone(existingPrimary),
              tierMeta: existingPrimary.tierMeta ?? {
                layerId: 'floor-1f',
                zIndex: 0,
                label: mainFloor.label,
                shortCode: '1F',
                stackMode: 'tiered_citadel',
                radiusRatio: 1,
                role: 'outer',
              },
            },
          };
          nextDoc.extensions[STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY] = mapByLayer;
          if (!nextDoc.extensionsUsed.includes(STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY)) {
            nextDoc.extensionsUsed = [
              ...nextDoc.extensionsUsed,
              STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY,
            ].sort((a, b) => a.localeCompare(b));
          }
        }
      }

      const workingLayers = ensureDocZLayers(nextDoc);
      const floorOnly = workingLayers.filter((l) => l.kind === 'floor');
      const minZ = floorOnly.reduce((m, l) => Math.min(m, l.zIndex), 0);
      const maxZ = floorOnly.reduce((m, l) => Math.max(m, l.zIndex), hasZeroFloor || isStreetCity ? 0 : 1);

      const newZIndex = isBasement ? (minZ < 0 ? minZ - 1 : -1) : maxZ + 1;
      const aboveCount = floorOnly.filter((l) => l.zIndex >= 0).length;
      const defaultShortCode = isBasement
        ? `B${Math.abs(newZIndex)}`
        : `${hasZeroFloor || isStreetCity ? aboveCount + 1 : Math.max(2, newZIndex)}F`;
      const floorLabel =
        rawLabel ||
        (isBasement
          ? `地下${Math.abs(newZIndex)}层·暗区 (${defaultShortCode})`
          : `第${hasZeroFloor || isStreetCity ? aboveCount + 1 : newZIndex}层 (${defaultShortCode})`);

      const baseId = `floor-${defaultShortCode.toLowerCase()}`;
      let newLayerId = baseId;
      let suffix = 2;
      while (workingLayers.some((l) => l.id === newLayerId)) {
        newLayerId = `${baseId}-${suffix}`;
        suffix += 1;
      }

      const newLayer: ZLayer = {
        id: newLayerId,
        kind: 'floor',
        zIndex: newZIndex,
        label: floorLabel,
        enabled: true,
        annotations: [],
        settlements: [],
        routes: [],
      };
      workingLayers.push(newLayer);
      nextDoc.zLayers = workingLayers;

      // Attach lightweight street deck & aligned vertical links when inside a street city
      const layoutsByLayer = nextDoc.extensions[STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY] as
        | Record<string, StreetLayoutScene>
        | undefined;
      if (isStreetCity && layoutsByLayer) {
        const adjacentLayer = isBasement
          ? [...floorOnly]
              .filter((l) => l.zIndex > newZIndex)
              .sort((a, b) => a.zIndex - b.zIndex)[0]
          : [...floorOnly]
              .filter((l) => l.zIndex < newZIndex)
              .sort((a, b) => b.zIndex - a.zIndex)[0];
        const adjLayout = adjacentLayer ? layoutsByLayer[adjacentLayer.id] : undefined;

        const w = nextDoc.coordinateSystem.width;
        const h = nextDoc.coordinateSystem.height;
        const cx = w * 0.5;
        const cy = h * 0.5;
        const stackMode: CityStackMode =
          adjLayout?.tierMeta?.stackMode ?? 'tiered_citadel';
        const prevRadiusRatio = adjLayout?.tierMeta?.radiusRatio ?? 0.85;
        const radiusRatio = isBasement
          ? 0.84
          : stackMode === 'stacked_decks'
            ? 0.96
            : Math.max(0.36, Math.round(prevRadiusRatio * 0.82 * 100) / 100);
        const rx = w * 0.39 * radiusRatio;
        const ry = h * 0.39 * radiusRatio;
        const terraceOuterRing = buildRegularPolygonRing(cx, cy, rx, ry, 28);
        const lowerTierShadowRing = !isBasement
          ? deepClone(
              adjLayout?.tierMeta?.terraceOuterRing ??
                adjLayout?.wall?.outerRing ??
                buildRegularPolygonRing(cx, cy, w * 0.39 * prevRadiusRatio, h * 0.39 * prevRadiusRatio, 28),
            )
          : undefined;

        const linkPositions: Vec2[] = [
          [Math.round(cx * 10) / 10, Math.round((cy + ry * 0.34) * 10) / 10],
          [Math.round((cx - rx * 0.28) * 10) / 10, Math.round((cy - ry * 0.22) * 10) / 10],
        ];
        const linkKind = isBasement
          ? 'stairway'
          : stackMode === 'stacked_decks'
            ? 'elevator'
            : 'stairway';
        const portalKind = linkKind === 'elevator' ? 'elevator' : 'stairs';
        const adjShort =
          adjLayout?.tierMeta?.shortCode ??
          adjacentLayer?.label.slice(0, 3) ??
          '1F';

        const newFloorLinks: StreetVerticalLink[] = [];
        if (adjacentLayer && adjLayout) {
          if (!Array.isArray(adjLayout.verticalLinks)) {
            adjLayout.verticalLinks = [];
          }
          const existingPortals: VerticalPortal[] = Array.isArray(nextDoc.verticalPortals)
            ? [...nextDoc.verticalPortals]
            : [];

          linkPositions.forEach((pos, idx) => {
            const linkId = `vlink_${newLayerId}_${idx + 1}`;
            const labelOnNew = isBasement
              ? `▲ 往${adjShort}`
              : `▼ 往${adjShort}`;
            const labelOnAdj = isBasement
              ? `▼ 往${defaultShortCode}`
              : `▲ 往${defaultShortCode}`;
            newFloorLinks.push({
              id: `${linkId}_to_adj`,
              kind: linkKind,
              label: labelOnNew,
              position: pos,
              fromLayerId: newLayerId,
              toLayerId: adjacentLayer.id,
              direction: isBasement ? 'up' : 'down',
            });
            adjLayout.verticalLinks!.push({
              id: `${linkId}_to_new`,
              kind: linkKind,
              label: labelOnAdj,
              position: pos,
              fromLayerId: adjacentLayer.id,
              toLayerId: newLayerId,
              direction: isBasement ? 'down' : 'up',
            });
            existingPortals.push({
              id: `portal_${linkId}`,
              label: `${defaultShortCode} ↔ ${adjShort}`,
              fromZLayerId: adjacentLayer.id,
              toZLayerId: newLayerId,
              position: pos,
              kind: portalKind,
            });
          });
          nextDoc.verticalPortals = existingPortals;
        }

        const deckLayout: StreetLayoutScene = {
          settlementKind: adjLayout?.settlementKind ?? 'city',
          style: adjLayout?.style ?? 'walled_city',
          groundTint: isBasement ? '#222631' : adjLayout?.groundTint,
          waterFeatures: [],
          streets: [
            {
              id: `st_${newLayerId}_ns`,
              kind: 'arterial',
              points: [
                [cx, Math.round((cy - ry * 0.78) * 10) / 10],
                [cx, Math.round((cy + ry * 0.78) * 10) / 10],
              ],
              width: 8,
            },
            {
              id: `st_${newLayerId}_ew`,
              kind: 'street',
              points: [
                [Math.round((cx - rx * 0.78) * 10) / 10, cy],
                [Math.round((cx + rx * 0.78) * 10) / 10, cy],
              ],
              width: 6,
            },
          ],
          blocks: [],
          tierMeta: {
            layerId: newLayerId,
            zIndex: newZIndex,
            label: floorLabel,
            shortCode: defaultShortCode,
            stackMode,
            radiusRatio,
            terraceOuterRing,
            lowerTierShadowRing,
            role: isBasement ? 'underworld' : stackMode === 'stacked_decks' ? 'deck' : 'citadel',
          },
          landmarks: [],
          verticalLinks: newFloorLinks,
        };

        layoutsByLayer[newLayerId] = deckLayout;
        nextDoc.extensions[STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY] = layoutsByLayer;

        // Keep saved CityBlueprintSpec synchronized so re-opening the modal shows this new floor
        const existingBp = nextDoc.extensions[CITY_BLUEPRINT_EXTENSION_KEY] as
          | unknown
          | undefined as CityBlueprintSpec | undefined;
        if (existingBp && Array.isArray(existingBp.tiers)) {
          const newTierSpec: CityTierSpec = {
            id: newLayerId,
            zIndex: newZIndex,
            label: floorLabel,
            shortCode: defaultShortCode,
            role: isBasement ? 'underworld' : stackMode === 'stacked_decks' ? 'deck' : 'citadel',
            radiusRatio,
          };
          nextDoc.extensions[CITY_BLUEPRINT_EXTENSION_KEY] = {
            ...existingBp,
            stackMode: existingBp.stackMode === 'single' ? 'tiered_citadel' : existingBp.stackMode,
            tiers: [...existingBp.tiers, newTierSpec].sort((a, b) => a.zIndex - b.zIndex),
          };
        }
      }

      const nextOnion = nextDoc.view.onionSkin
        ? {
            ...nextDoc.view.onionSkin,
            targetZLayerId: resolveSmartOnionSkinTargetId(workingLayers, newLayer),
          }
        : undefined;
      nextDoc.view = {
        ...nextDoc.view,
        activeZLayerId: newLayerId,
        ...(nextOnion ? { onionSkin: nextOnion } : {}),
      };
      nextDoc.meta.updatedAt = new Date().toISOString();

      const nextScene = buildRenderScene(nextDoc);
      docRef.current = nextDoc;
      sceneRef.current = nextScene;
      revisionRef.current += 1;
      undoManagerRef.current.push(nextDoc);
      syncUndoFlags();
      setDocument(nextDoc);
      setScene(nextScene);
      setRevision(revisionRef.current);
      setSelection(null);
      setRouteDraft(null);
      hydrateBackdropForDoc(nextDoc);
      scheduleAutoSave(nextDoc);

      showToast(
        `已新增楼层「${floorLabel}」并附带对齐垂直通道（可按 Ctrl+Z 撤销）`,
        'success',
      );
      return newLayerId;
    },
    [hydrateBackdropForDoc, scheduleAutoSave, showToast, syncUndoFlags],
  );

  const upsertActiveZLayerRoute = useCallback(
    (route: Omit<RouteEntity, 'id'> & { id?: string }): string | null => {
      const id =
        route.id?.trim() || `zrte_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      mutateActiveZLayer((layer) => {
        const list = layer.routes ? [...layer.routes] : [];
        const full: RouteEntity = { ...route, id };
        const idx = list.findIndex((r) => r.id === id);
        if (idx >= 0) list[idx] = full;
        else list.push(full);
        layer.routes = list;
      });
      return id;
    },
    [mutateActiveZLayer],
  );

  const removeActiveZLayerRoute = useCallback(
    (id: string) => {
      mutateActiveZLayer((layer) => {
        layer.routes = (layer.routes ?? []).filter((r) => r.id !== id);
      });
    },
    [mutateActiveZLayer],
  );

  /* ---- Infinite Lazy Atlas Tree Navigation & Drill-Down ---- */

  const resetAtlasToSingleDoc = useCallback(
    (nextDoc: MapDocumentV1) => {
      docGenerationRef.current += 1;
      savedViewportsByNodeRef.current.clear();
      const nextManifest = createAtlasManifest(nextDoc);
      const nextNodes = { [nextManifest.rootNodeId]: nextDoc };
      atlasManifestRef.current = nextManifest;
      nodesByIdRef.current = nextNodes;
      activeNodeIdRef.current = nextManifest.rootNodeId;
      const freshUndo = createUndoManager(nextDoc, 50);
      undoManagersByNodeRef.current = new Map([[nextManifest.rootNodeId, freshUndo]]);
      undoManagerRef.current = freshUndo;
      setAtlasManifest(nextManifest);
      setNodesById(nextNodes);
      setActiveNodeId(nextManifest.rootNodeId);
      clearLiveBackdropReference();
      setBackdropImportState({ stage: 'idle', percent: 0 });
      setPolygonDraft([]);
      setGeoDraft([]);
      setAiCropRect(null);
      hydrateBackdropForDoc(nextDoc);
    },
    [clearLiveBackdropReference, hydrateBackdropForDoc],
  );

  const replaceAtlasState = useCallback(
    (
      nextManifest: AtlasManifest,
      nextNodes: Record<string, MapDocumentV1>,
      targetNodeId?: string,
      reason: 'generate' | 'import' | 'timeline' = 'import',
    ) => {
      const resolvedId =
        (targetNodeId && nextNodes[targetNodeId] ? targetNodeId : undefined) ??
        (nextNodes[nextManifest.activeNodeId] ? nextManifest.activeNodeId : undefined) ??
        (nextNodes[nextManifest.rootNodeId] ? nextManifest.rootNodeId : undefined) ??
        Object.keys(nextNodes)[0];
      const activeDoc = resolvedId ? nextNodes[resolvedId] : undefined;
      if (!activeDoc || !resolvedId) return;

      docGenerationRef.current += 1;
      savedViewportsByNodeRef.current.clear();

      const normalizedManifest: AtlasManifest = {
        ...nextManifest,
        activeNodeId: resolvedId,
      };
      atlasManifestRef.current = normalizedManifest;
      nodesByIdRef.current = { ...nextNodes };
      activeNodeIdRef.current = resolvedId;

      const map = new Map<string, UndoRedoManager>();
      for (const [nid, ndoc] of Object.entries(nextNodes)) {
        map.set(nid, createUndoManager(ndoc, 50));
      }
      undoManagersByNodeRef.current = map;
      undoManagerRef.current = map.get(resolvedId)!;

      setAtlasManifest(normalizedManifest);
      setNodesById({ ...nextNodes });
      setActiveNodeId(resolvedId);
      clearLiveBackdropReference();
      setBackdropImportState({ stage: 'idle', percent: 0 });
      setPolygonDraft([]);
      setGeoDraft([]);
      setAiCropRect(null);

      const nextScene = buildRenderScene(activeDoc);
      replaceDocumentState(activeDoc, nextScene, reason, {
        resetUndo: true,
        fitViewport: true,
      });
      hydrateBackdropForDoc(activeDoc);
    },
    [clearLiveBackdropReference, hydrateBackdropForDoc, replaceDocumentState],
  );

  const getNodeDocument = useCallback((nodeId: string): MapDocumentV1 | null => {
    if (!nodeId) return null;
    if (nodeId === activeNodeIdRef.current) {
      return docRef.current;
    }
    return nodesByIdRef.current[nodeId] ?? null;
  }, []);

  const getChildNodeForEntity = useCallback(
    (
      entityId: string,
      layer: MapNodeParentAnchorRef['layer'] = 'settlements',
    ): MapNodeStub | null => {
      const curNodeId = activeNodeId;
      for (const node of Object.values(atlasManifest.nodes)) {
        if (
          node.status === 'materialized' &&
          node.parentNodeId === curNodeId &&
          node.parentAnchorRef?.layer === layer &&
          node.parentAnchorRef?.entityId === entityId
        ) {
          return node;
        }
      }
      return null;
    },
    [activeNodeId, atlasManifest.nodes],
  );

  const navigateToAtlasNode = useCallback(
    (nodeId: string) => {
      if (nodeId === activeNodeIdRef.current) return;
      const targetDoc = nodesByIdRef.current[nodeId];
      if (!targetDoc) {
        showToast('目标地图节点尚未展开或不存在', 'warning');
        return;
      }

      hasUserActedRef.current = true;
      setTimelinePlaying(false);

      // Persist current node's latest edits + viewport before switching
      const currentVpState = viewportTransformToState(viewportRef.current);
      savedViewportsByNodeRef.current.set(activeNodeIdRef.current, {
        center: [currentVpState.center[0], currentVpState.center[1]],
        zoom: currentVpState.zoom,
      });
      const prevActiveId = activeNodeIdRef.current;
      const savedCurrentDoc: MapDocumentV1 = {
        ...docRef.current,
        view: {
          ...docRef.current.view,
          viewport: currentVpState,
        },
      };
      const updatedNodes: Record<string, MapDocumentV1> = {
        ...nodesByIdRef.current,
        [prevActiveId]: savedCurrentDoc,
      };

      let effectiveTargetDoc = targetDoc;
      let workingManifest = atlasManifestRef.current;
      let refreshedAnchorCount = 0;
      let anchorsSynced = false;

      // Dynamically sync child boundaryAnchors when re-entering an already materialized child submap
      const targetStub = workingManifest.nodes[nodeId];
      if (targetStub?.parentNodeId && targetStub.parentAnchorRef) {
        const parentDoc =
          targetStub.parentNodeId === prevActiveId
            ? savedCurrentDoc
            : updatedNodes[targetStub.parentNodeId];
        if (parentDoc) {
          const parentScene =
            targetStub.parentNodeId === prevActiveId
              ? sceneRef.current
              : buildRenderScene(parentDoc);
          const refreshed = refreshChildNodeBoundaryAnchors(
            workingManifest,
            parentDoc,
            parentScene,
            nodeId,
            targetDoc,
          );
          if (refreshed.changed) {
            workingManifest = refreshed.manifest;
            effectiveTargetDoc = refreshed.document;
            updatedNodes[nodeId] = effectiveTargetDoc;
            refreshedAnchorCount = refreshed.boundaryAnchors.length;
            anchorsSynced = true;
          }
        }
      }

      nodesByIdRef.current = updatedNodes;

      const updatedManifest: AtlasManifest = {
        ...workingManifest,
        activeNodeId: nodeId,
        updatedAt: new Date().toISOString(),
      };
      atlasManifestRef.current = updatedManifest;
      activeNodeIdRef.current = nodeId;

      let nodeUndo = undoManagersByNodeRef.current.get(nodeId);
      if (!nodeUndo) {
        nodeUndo = createUndoManager(effectiveTargetDoc, 50);
        undoManagersByNodeRef.current.set(nodeId, nodeUndo);
      } else if (anchorsSynced) {
        nodeUndo.push(effectiveTargetDoc);
      }
      undoManagerRef.current = nodeUndo;

      const nextScene = buildRenderScene(effectiveTargetDoc);
      docRef.current = effectiveTargetDoc;
      sceneRef.current = nextScene;
      revisionRef.current += 1;

      setAtlasManifest(updatedManifest);
      setNodesById(updatedNodes);
      setActiveNodeId(nodeId);
      setDocument(effectiveTargetDoc);
      setScene(nextScene);
      setRevision(revisionRef.current);
      setSelection(null);
      setRouteDraft(null);
      setPolygonDraft([]);
      setGeoDraft([]);
      setAiCropRect(null);
      setScalePopoverOpen(false);
      setTwoPointCalibration({ active: false, pointA: null, pointB: null });
      if (aiAutoAbortRef.current) {
        aiAutoRunIdRef.current += 1;
        aiAutoAbortRef.current.abort();
        aiAutoAbortRef.current = null;
        aiAutoRunningRef.current = false;
        setAiAutoState((prev) => ({ ...prev, running: false, progress: null }));
      }
      if (aiGeoAbortRef.current) {
        aiGeoRunIdRef.current += 1;
        aiGeoAbortRef.current.abort();
        aiGeoAbortRef.current = null;
        aiGeoRunningRef.current = false;
        setAiGeoState((prev) => ({ ...prev, running: false, statusMessage: null }));
      }
      clearLiveBackdropReference();
      setBackdropImportState({ stage: 'idle', percent: 0 });
      syncUndoFlags();
      syncRealmBrushDefault(effectiveTargetDoc);

      // Restore remembered viewport center/zoom (e.g. parent overworld zoom) or fit on first visit
      const vp = viewportRef.current;
      const remembered = savedViewportsByNodeRef.current.get(nodeId);
      if (
        remembered &&
        Number.isFinite(remembered.zoom) &&
        remembered.zoom > 0 &&
        Number.isFinite(remembered.center[0]) &&
        Number.isFinite(remembered.center[1])
      ) {
        const vw = Math.max(120, vp.viewportWidth || 1280);
        const vh = Math.max(120, vp.viewportHeight || 720);
        const targetLayer = resolveActiveZLayer(effectiveTargetDoc);
        const targetBd = resolveActiveBackdrop(effectiveTargetDoc, targetLayer);
        const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
        const maxZ = computeDynamicMaxZoom(
          nextScene.width,
          nextScene.height,
          targetBd,
          6,
          undefined,
          { hasStreetLayout: Boolean(nextScene.streetLayout), dpr },
        );
        const minZ = computeDynamicMinZoom(vp, nextScene);
        const restoredScale = Math.max(minZ, Math.min(maxZ, remembered.zoom));
        const restoredVp = clampViewportToScene(
          {
            tx: vw * 0.5 - remembered.center[0] * restoredScale,
            ty: vh * 0.5 - remembered.center[1] * restoredScale,
            scale: restoredScale,
            viewportWidth: vw,
            viewportHeight: vh,
          },
          nextScene.width,
          nextScene.height,
          96,
        );
        animateViewportTo(restoredVp, true);
      } else {
        const fitted = computeSceneFitViewport(
          nextScene,
          vp.viewportWidth,
          vp.viewportHeight,
          24,
        );
        animateViewportTo(fitted, true);
      }
      hydrateBackdropForDoc(effectiveTargetDoc);
      scheduleAutoSave(effectiveTargetDoc);
      if (anchorsSynced && targetStub) {
        showToast(
          `父级路网/水系已变更，已同步「${targetStub.title}」的 ${refreshedAnchorCount} 处外部路口（点击「重塑城池 / 换种子重摇」可按新路口重排城门）`,
          'info',
        );
      }
    },
    [
      animateViewportTo,
      clearLiveBackdropReference,
      hydrateBackdropForDoc,
      scheduleAutoSave,
      showToast,
      syncRealmBrushDefault,
      syncUndoFlags,
    ],
  );

  const enterChildNode = useCallback(
    (nodeId: string) => {
      navigateToAtlasNode(nodeId);
    },
    [navigateToAtlasNode],
  );

  const navigateToParentNode = useCallback(() => {
    const curStub = atlasManifestRef.current.nodes[activeNodeIdRef.current];
    if (curStub?.parentNodeId) {
      navigateToAtlasNode(curStub.parentNodeId);
    }
  }, [navigateToAtlasNode]);

  const createAndEnterChildNode = useCallback(
    async (
      anchorRef: MapNodeParentAnchorRef,
      options?: {
        title?: string;
        scaleKind?: MapScaleKind;
        generatorId?: string;
        backdropFile?: File;
        cityBlueprint?: CityBlueprintSpec;
      },
    ) => {
      hasUserActedRef.current = true;
      setTimelinePlaying(false);

      const parentNodeId = activeNodeIdRef.current;
      const parentVpState = viewportTransformToState(viewportRef.current);
      savedViewportsByNodeRef.current.set(parentNodeId, {
        center: [parentVpState.center[0], parentVpState.center[1]],
        zoom: parentVpState.zoom,
      });
      const parentDoc: MapDocumentV1 = {
        ...docRef.current,
        view: {
          ...docRef.current.view,
          viewport: parentVpState,
        },
      };
      const parentScene = sceneRef.current;

      try {
        let ingestedOverview: CanvasImageSource | null = null;
        let ingestedAssetRecord: MapDocumentV1['assets'][string] | null = null;
        let ingestedBackdrop: BackdropImageConfig | null = null;
        let tilingPromise: Promise<ImageTilePyramidMeta> | null = null;

        let childNodeIdForPartial: string | null = null;
        let childAssetIdForPartial = '';
        let childBackdropHashForPartial = '';

        const applyChildTilePyramid = (
          pyramid: ImageTilePyramidMeta,
          isComplete: boolean,
        ) => {
          if (!childNodeIdForPartial || !childAssetIdForPartial || !childBackdropHashForPartial) {
            return;
          }
          const targetId = childNodeIdForPartial;
          const sourceChild = nodesByIdRef.current[targetId] ?? docRef.current;
          const nextAssets = sourceChild.assets[childAssetIdForPartial]
            ? {
                ...sourceChild.assets,
                [childAssetIdForPartial]: {
                  ...sourceChild.assets[childAssetIdForPartial],
                  tilePyramid: pyramid,
                },
              }
            : sourceChild.assets;
          const nextView =
            sourceChild.view.backdrop?.hash === childBackdropHashForPartial
              ? {
                  ...sourceChild.view,
                  backdrop: {
                    ...sourceChild.view.backdrop,
                    tilePyramid: pyramid,
                  },
                }
              : sourceChild.view;
          const latestChild: MapDocumentV1 = {
            ...sourceChild,
            assets: nextAssets,
            view: nextView,
          };
          const updatedNodes = { ...nodesByIdRef.current, [targetId]: latestChild };
          nodesByIdRef.current = updatedNodes;
          if (activeNodeIdRef.current === targetId) {
            docRef.current = latestChild;
            setDocument(latestChild);
            setNodesById(updatedNodes);
            setBackdropVersion((v) => v + 1);
            if (isComplete) {
              scheduleAutoSave(latestChild);
            }
          } else {
            setNodesById(updatedNodes);
          }
        };

        let childLiveImage: CanvasImageSource | null = null;
        let childLiveSeq = 0;
        let childLiveReleased = false;

        if (options?.backdropFile) {
          childLiveSeq = ++liveBackdropSeqRef.current;
          liveBackdropSourceRef.current = null;
          liveBackdropHashRef.current = null;
          setBackdropLiveImage(null);
          setBackdropImportState({
            stage: 'reading',
            percent: 5,
            fileName: options.backdropFile.name,
          });
          const res = await ingestBackdropImage(options.backdropFile, getIdbAdapter(), {
            filename: options.backdropFile.name,
            sceneWidth: parentDoc.coordinateSystem.width,
            sceneHeight: parentDoc.coordinateSystem.height,
            onProgress: (stage, percent) => {
              setBackdropImportState({
                stage,
                percent,
                fileName: options.backdropFile?.name,
              });
            },
            onPartialPyramid: (partialPyramid, _lvl, isComplete) => {
              applyChildTilePyramid(partialPyramid, isComplete);
            },
            onLiveSourceReleased: () => {
              childLiveReleased = true;
              if (liveBackdropSeqRef.current === childLiveSeq) {
                liveBackdropSourceRef.current = null;
                liveBackdropHashRef.current = null;
                setBackdropLiveImage(null);
                setBackdropVersion((v) => v + 1);
              }
            },
            getPriorityViewport: () => {
              if (!childNodeIdForPartial || activeNodeIdRef.current !== childNodeIdForPartial) {
                return null;
              }
              const vp = viewportRef.current;
              if (!vp || vp.viewportWidth <= 0 || vp.viewportHeight <= 0) return null;
              return {
                visibleWorldBounds: getVisibleWorldBounds(vp),
                scale: vp.scale,
                dpr: typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1,
              };
            },
          });
          ingestedBackdrop = { ...res.backdrop, previewUrl: undefined };
          ingestedAssetRecord = { ...res.assetRecord };
          delete ingestedAssetRecord.dataUrl;
          childAssetIdForPartial = ingestedAssetRecord.id;
          childBackdropHashForPartial = ingestedBackdrop.hash;
          childLiveImage = !childLiveReleased ? (res.liveSourceImage ?? null) : null;
          ingestedOverview = await decodeBlobToCanvasSource(res.overviewBlob);
          tilingPromise = res.tilingPromise;
        }

        const resolvedChildGeneratorId =
          options?.generatorId ??
          (ingestedBackdrop
            ? 'image-backdrop'
            : anchorRef.layer === 'settlements'
              ? 'settlement-street'
              : 'child-skeleton');

        const resolvedChildThemeId: ThemeId = ingestedBackdrop
          ? 'tracing-overlay'
          : resolvedChildGeneratorId === 'settlement-street'
            ? resolveProceduralCityTheme(
                parentDoc.view.themeId,
                parentDoc.view.eraPreset,
              )
            : parentDoc.view.themeId;

        let resolvedCityBlueprint = options?.cityBlueprint;
        if (
          !resolvedCityBlueprint &&
          resolvedChildGeneratorId === 'settlement-street' &&
          mountedWorldbookRef.current
        ) {
          const anchorSettlement =
            anchorRef.layer === 'settlements'
              ? parentDoc.layers.settlements.find((s) => s.id === anchorRef.entityId) ??
                (resolveActiveZLayer(parentDoc).settlements ?? []).find(
                  (s) => s.id === anchorRef.entityId,
                )
              : undefined;
          const queryTargetTitle = options?.title?.trim() || anchorSettlement?.name || '';
          if (queryTargetTitle || anchorSettlement?.name) {
            const excludeSettlementNames = collectOtherOverworldSettlementNames(
              parentDoc,
              anchorSettlement?.id ?? (anchorRef.layer === 'settlements' ? anchorRef.entityId : null),
              queryTargetTitle || anchorSettlement?.name || null,
            );
            const wbCity = queryWorldbookForCity(
              mountedWorldbookRef.current,
              queryTargetTitle || anchorSettlement!.name,
              {
                parentSettlementName: anchorSettlement?.name,
                excludeSettlementNames,
              },
            );
            if (wbCity.totalMatchedCount > 0) {
              resolvedCityBlueprint = buildCityBlueprintFromWorldbookQuery(wbCity, {
                cityTitle: options?.title?.trim() || anchorSettlement?.name || wbCity.cityName,
                settlementKind: anchorSettlement?.kind ?? 'city',
              });
            }
          }
        }

        const materialized = materializeChildNode(
          atlasManifestRef.current,
          parentDoc,
          parentScene,
          {
            parentNodeId,
            anchorRef,
            title: options?.title,
            scaleKind: options?.scaleKind,
            generatorId: resolvedChildGeneratorId,
          },
          {
            generatorId: resolvedChildGeneratorId,
            title: options?.title,
            scaleKind: options?.scaleKind,
            themeId: resolvedChildThemeId,
            backdrop: ingestedBackdrop,
            cityBlueprint: resolvedCityBlueprint,
            settlementKind: resolvedCityBlueprint?.settlementKind,
            activate: true,
          },
        );

        const childDoc = deepClone(materialized.document);
        if (ingestedAssetRecord) {
          childDoc.assets = {
            ...childDoc.assets,
            [ingestedAssetRecord.id]: ingestedAssetRecord,
          };
        }

        const childId = materialized.node.nodeId;
        childNodeIdForPartial = childId;
        const nextNodes: Record<string, MapDocumentV1> = {
          ...nodesByIdRef.current,
          [parentNodeId]: parentDoc,
          [childId]: childDoc,
        };
        atlasManifestRef.current = materialized.manifest;
        nodesByIdRef.current = nextNodes;
        activeNodeIdRef.current = childId;

        const childUndo = createUndoManager(childDoc, 50);
        undoManagersByNodeRef.current.set(childId, childUndo);
        undoManagerRef.current = childUndo;

        const childScene = buildRenderScene(childDoc);
        docRef.current = childDoc;
        sceneRef.current = childScene;
        revisionRef.current += 1;

        setAtlasManifest(materialized.manifest);
        setNodesById(nextNodes);
        setActiveNodeId(childId);
        setDocument(childDoc);
        setScene(childScene);
        setRevision(revisionRef.current);
        setSelection(null);
        setRouteDraft(null);
        syncUndoFlags();
        syncRealmBrushDefault(childDoc);

        if (ingestedOverview) {
          if (
            childLiveImage &&
            !childLiveReleased &&
            liveBackdropSeqRef.current === childLiveSeq &&
            ingestedBackdrop
          ) {
            liveBackdropSourceRef.current = childLiveImage;
            liveBackdropHashRef.current = ingestedBackdrop.hash;
            setBackdropLiveImage(childLiveImage);
          }
          setBackdropOverviewSafely(ingestedOverview);
        } else {
          clearLiveBackdropReference();
          setBackdropOverviewSafely(null);
        }

        const vp = viewportRef.current;
        const fitted = computeSceneFitViewport(
          childScene,
          vp.viewportWidth,
          vp.viewportHeight,
          24,
        );
        animateViewportTo(fitted, true);
        scheduleAutoSave(childDoc);

        const anchorHint =
          materialized.boundaryAnchors.length > 0
            ? `（已承接 ${materialized.boundaryAnchors.length} 处外部路口）`
            : '';
        showToast(`已进入「${materialized.node.title}」${anchorHint}`, 'success');

        if (tilingPromise && ingestedBackdrop && ingestedAssetRecord) {
          const assetId = ingestedAssetRecord.id;
          const backdropHash = ingestedBackdrop.hash;
          void tilingPromise
            .then((pyramid) => {
              const latestChild = deepClone(
                nodesByIdRef.current[childId] ?? docRef.current,
              );
              if (latestChild.assets[assetId]) {
                latestChild.assets[assetId] = {
                  ...latestChild.assets[assetId],
                  tilePyramid: pyramid,
                };
              }
              if (latestChild.view.backdrop?.hash === backdropHash) {
                latestChild.view = {
                  ...latestChild.view,
                  backdrop: {
                    ...latestChild.view.backdrop,
                    tilePyramid: pyramid,
                  },
                };
              }
              if (activeNodeIdRef.current === childId) {
                docRef.current = latestChild;
                setDocument(latestChild);
                setBackdropVersion((v) => v + 1);
                scheduleAutoSave(latestChild);
              } else {
                const updatedMap = { ...nodesByIdRef.current, [childId]: latestChild };
                nodesByIdRef.current = updatedMap;
                setNodesById(updatedMap);
              }
              setBackdropImportState({ stage: 'done', percent: 100 });
            })
            .catch(() => {
              setBackdropImportState({ stage: 'idle', percent: 0 });
            });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : '创建内部详图失败';
        showToast(msg, 'error');
      }
    },
    [
      animateViewportTo,
      clearLiveBackdropReference,
      getIdbAdapter,
      scheduleAutoSave,
      setBackdropOverviewSafely,
      showToast,
      syncRealmBrushDefault,
      syncUndoFlags,
    ],
  );

  const rebuildCityNodeInPlace = useCallback(
    (
      targetNodeId: string,
      opts: {
        blueprint?: CityBlueprintSpec;
        seed?: string;
        isReroll: boolean;
      },
    ): boolean => {
      const curManifest = atlasManifestRef.current;
      const targetStub = curManifest.nodes[targetNodeId];
      const isActiveTarget = targetNodeId === activeNodeIdRef.current;
      const prevTargetDoc = isActiveTarget
        ? docRef.current
        : nodesByIdRef.current[targetNodeId];

      if (!prevTargetDoc) {
        showToast('目标城池节点不存在或尚未生成', 'warning');
        return false;
      }

      const streetPlugin = getMapGenerator('settlement-street');
      if (!streetPlugin) {
        showToast('街道生成器卡带尚未注册', 'error');
        return false;
      }

      const parentDoc = targetStub?.parentNodeId
        ? targetStub.parentNodeId === activeNodeIdRef.current
          ? docRef.current
          : nodesByIdRef.current[targetStub.parentNodeId]
        : undefined;
      const parentSettlement =
        parentDoc && targetStub?.parentAnchorRef?.layer === 'settlements'
          ? parentDoc.layers.settlements.find(
              (s) => s.id === targetStub.parentAnchorRef?.entityId,
            )
          : undefined;

      const prevLayout = prevTargetDoc.extensions[STREET_LAYOUT_EXTENSION_KEY] as
        | { settlementKind?: SettlementKind }
        | undefined;
      const settlementKind: SettlementKind =
        opts.blueprint?.settlementKind ??
        (isActiveTarget ? sceneRef.current.streetLayout?.settlementKind : undefined) ??
        prevLayout?.settlementKind ??
        parentSettlement?.kind ??
        'city';

      const atlasExt = prevTargetDoc.extensions['wms.atlas'] as
        | { boundaryAnchors?: typeof sceneRef.current.boundaryAnchors }
        | undefined;
      // ALWAYS recompute fresh boundaryAnchors from current parent map on reshape/reroll
      // rather than deep-cloning potentially stale old anchors!
      const childBounds = {
        width: prevTargetDoc.coordinateSystem.width,
        height: prevTargetDoc.coordinateSystem.height,
      };
      const boundaryAnchors =
        parentDoc && targetStub?.parentAnchorRef
          ? computeBoundaryAnchors(
              parentDoc,
              targetStub.parentNodeId === activeNodeIdRef.current
                ? sceneRef.current
                : buildRenderScene(parentDoc),
              targetStub.parentAnchorRef,
              childBounds,
            )
          : deepClone(
              (isActiveTarget ? sceneRef.current.boundaryAnchors : undefined) ??
                targetStub?.boundaryAnchors ??
                atlasExt?.boundaryAnchors ??
                [],
            );

      const savedBlueprint = prevTargetDoc.extensions[CITY_BLUEPRINT_EXTENSION_KEY] as
        | unknown
        | undefined as CityBlueprintSpec | undefined;
      const effectiveBlueprint = opts.blueprint
        ? normalizeCityBlueprintSpec(opts.blueprint, {
            title: opts.blueprint.title?.trim() || prevTargetDoc.meta.title,
            settlementKind,
          })
        : savedBlueprint
          ? deepClone(savedBlueprint)
          : undefined;

      const nextSeed = opts.seed?.trim() || generateRandomSeed();
      const effectiveEraPreset = parentDoc?.view.eraPreset ?? prevTargetDoc.view.eraPreset;
      const resolvedTheme = resolveProceduralCityTheme(
        prevTargetDoc.view.themeId,
        effectiveEraPreset,
      );
      const resolvedTitle =
        opts.blueprint?.title?.trim() || prevTargetDoc.meta.title;

      const regenerated = streetPlugin.generate({
        seed: nextSeed,
        title: resolvedTitle,
        themeId: resolvedTheme,
        scaleKind: prevTargetDoc.scaleKind ?? targetStub?.scaleKind ?? 'settlement',
        boundaryAnchors,
        parentNodeId: targetStub?.parentNodeId ?? null,
        parentAnchorRef: targetStub?.parentAnchorRef,
        nodeId: targetNodeId,
        worldKey: targetStub?.worldKey ?? 'main',
        atlasId: curManifest.atlasId,
        settlementKind,
        ...(effectiveEraPreset !== undefined ? { eraPreset: effectiveEraPreset } : {}),
        ...(effectiveBlueprint ? { cityBlueprint: effectiveBlueprint } : {}),
        childBounds,
      });

      // Preserve document ID, eraPreset & atlas linkage losslessly
      regenerated.meta.id = prevTargetDoc.meta.id;
      if (prevTargetDoc.view.eraPreset ?? parentDoc?.view.eraPreset) {
        regenerated.view.eraPreset =
          prevTargetDoc.view.eraPreset ?? parentDoc?.view.eraPreset;
      }
      const existingAtlasMeta = (prevTargetDoc.extensions['wms.atlas'] ?? {}) as Record<
        string,
        unknown
      >;
      regenerated.extensions['wms.atlas'] = {
        ...existingAtlasMeta,
        atlasId: curManifest.atlasId,
        nodeId: targetNodeId,
        worldKey: targetStub?.worldKey ?? 'main',
        parentNodeId: targetStub?.parentNodeId ?? null,
        ...(targetStub?.parentAnchorRef
          ? { parentAnchorRef: deepClone(targetStub.parentAnchorRef) }
          : {}),
        boundaryAnchors: deepClone(boundaryAnchors),
      };
      if (!regenerated.extensionsUsed.includes('wms.atlas')) {
        regenerated.extensionsUsed = [...regenerated.extensionsUsed, 'wms.atlas'].sort(
          (a, b) => a.localeCompare(b),
        );
      }

      hasUserActedRef.current = true;
      setTimelinePlaying(false);

      // Persist previously active node's viewport when entering the reshaped/rerolled child node
      const prevActiveId = activeNodeIdRef.current;
      const nextNodes: Record<string, MapDocumentV1> = {
        ...nodesByIdRef.current,
        ...(!isActiveTarget
          ? {
              [prevActiveId]: {
                ...docRef.current,
                view: {
                  ...docRef.current.view,
                  viewport: viewportTransformToState(viewportRef.current),
                },
              },
            }
          : {}),
        [targetNodeId]: regenerated,
      };
      nodesByIdRef.current = nextNodes;

      // Single Undo checkpoint: 1x Ctrl+Z inside targetNodeId restores the pre-reshape/pre-reroll city
      let targetUndo = undoManagersByNodeRef.current.get(targetNodeId);
      if (!targetUndo) {
        targetUndo = createUndoManager(prevTargetDoc, 50);
        undoManagersByNodeRef.current.set(targetNodeId, targetUndo);
      }
      targetUndo.push(regenerated);
      undoManagerRef.current = targetUndo;

      const now = new Date().toISOString();
      const updatedManifest: AtlasManifest = {
        ...curManifest,
        activeNodeId: targetNodeId,
        updatedAt: now,
        nodes: targetStub
          ? {
              ...curManifest.nodes,
              [targetNodeId]: {
                ...targetStub,
                title: regenerated.meta.title,
                seed: nextSeed,
                generatorId: 'settlement-street',
                boundaryAnchors: deepClone(boundaryAnchors),
                zLayerIds: regenerated.zLayers?.map((z) => z.id) ?? targetStub.zLayerIds,
                metersPerUnit: inferMetersPerUnitFromScale(
                  regenerated.coordinateSystem.scale,
                ),
                updatedAt: now,
              },
            }
          : curManifest.nodes,
      };
      atlasManifestRef.current = updatedManifest;
      activeNodeIdRef.current = targetNodeId;

      const nextScene = buildRenderScene(regenerated);
      docRef.current = regenerated;
      sceneRef.current = nextScene;
      revisionRef.current += 1;

      setAtlasManifest(updatedManifest);
      setNodesById(nextNodes);
      setActiveNodeId(targetNodeId);
      clearLiveBackdropReference();
      setBackdropOverviewSafely(null);
      setBackdropImportState({ stage: 'idle', percent: 0 });
      setDocument(regenerated);
      setScene(nextScene);
      setRevision(revisionRef.current);
      setSelection(null);
      setRouteDraft(null);
      setPolygonDraft([]);
      setGeoDraft([]);
      setAiCropRect(null);
      setScalePopoverOpen(false);
      setTwoPointCalibration({ active: false, pointA: null, pointB: null });
      syncUndoFlags();
      syncRealmBrushDefault(regenerated);

      if (!isActiveTarget || !opts.isReroll) {
        const vp = viewportRef.current;
        const fitted = computeSceneFitViewport(
          nextScene,
          vp.viewportWidth,
          vp.viewportHeight,
          24,
        );
        animateViewportTo(fitted, true);
      }

      scheduleAutoSave(regenerated);

      if (opts.isReroll) {
        showToast(
          `已换种子（${nextSeed}）重摇「${regenerated.meta.title}」街区布局（支持 Ctrl+Z 一键撤销）`,
          'success',
        );
      } else if (effectiveBlueprint) {
        showToast(
          `已按蓝图重塑「${regenerated.meta.title}」（${effectiveBlueprint.tiers.length} 层 · ${effectiveBlueprint.landmarks.length} 处地标，按 Ctrl+Z 可一键还原）`,
          'success',
        );
      }
      return true;
    },
    [
      animateViewportTo,
      clearLiveBackdropReference,
      scheduleAutoSave,
      setBackdropOverviewSafely,
      showToast,
      syncRealmBrushDefault,
      syncUndoFlags,
    ],
  );

  const rerollStreetLayout = useCallback((): boolean => {
    return rebuildCityNodeInPlace(activeNodeIdRef.current, { isReroll: true });
  }, [rebuildCityNodeInPlace]);

  const rerollChildCityNode = useCallback(
    (childNodeId: string): boolean => {
      return rebuildCityNodeInPlace(childNodeId, { isReroll: true });
    },
    [rebuildCityNodeInPlace],
  );

  const rebuildCurrentCityFromWorldbook = useCallback((): boolean => {
    const wb = mountedWorldbookRef.current;
    if (!wb) {
      showToast('请先挂载世界书后再使用世界书重建城池', 'warning');
      return false;
    }

    const curNodeId = activeNodeIdRef.current;
    const curDoc = docRef.current;
    const curScene = sceneRef.current;
    const parentSettlementName = resolveParentSettlementNameForNode(
      atlasManifestRef.current,
      curNodeId,
      nodesByIdRef.current,
    );

    const curStub = atlasManifestRef.current.nodes[curNodeId];
    const parentDoc = curStub?.parentNodeId
      ? nodesByIdRef.current[curStub.parentNodeId]
      : undefined;
    const excludeSettlementNames = collectOtherOverworldSettlementNames(
      parentDoc,
      curStub?.parentAnchorRef?.layer === 'settlements'
        ? curStub.parentAnchorRef.entityId
        : null,
      curDoc.meta.title,
    );

    const queryRes = queryWorldbookForCity(wb, curDoc.meta.title, {
      parentSettlementName: parentSettlementName ?? undefined,
      excludeSettlementNames,
    });
    if (queryRes.totalMatchedCount === 0) {
      showToast(
        `在世界书「${wb.sourceName}」中未找到与「${stripCityMapSuffixes(curDoc.meta.title) || curDoc.meta.title}」匹配的城池设定`,
        'warning',
      );
      return false;
    }

    const parentSettlement =
      parentDoc && curStub?.parentAnchorRef?.layer === 'settlements'
        ? parentDoc.layers.settlements.find((s) => s.id === curStub.parentAnchorRef?.entityId)
        : undefined;
    const prevLayout = curDoc.extensions[STREET_LAYOUT_EXTENSION_KEY] as
      | { settlementKind?: SettlementKind }
      | undefined;
    const settlementKind: SettlementKind =
      curScene.streetLayout?.settlementKind ??
      prevLayout?.settlementKind ??
      parentSettlement?.kind ??
      'city';

    const wbBlueprint = buildCityBlueprintFromWorldbookQuery(queryRes, {
      cityTitle: curDoc.meta.title,
      settlementKind,
    });

    const ok = rebuildCityNodeInPlace(curNodeId, {
      blueprint: wbBlueprint,
      isReroll: false,
    });
    if (ok) {
      showToast(
        `已按世界书「${wb.sourceName}」${queryRes.totalMatchedCount} 条设定重建「${queryRes.cityName}」（${wbBlueprint.landmarks.length} 处地标 · ${wbBlueprint.namedStreets.length} 条街，按 Ctrl+Z 可一键撤销）`,
        'success',
      );
    }
    return ok;
  }, [rebuildCityNodeInPlace, showToast]);

  const openCityBlueprintModal = useCallback(
    (opts: {
      mode: CityBlueprintModalMode;
      targetSettlementId?: string | null;
      targetChildNodeId?: string | null;
    }) => {
      setScalePopoverOpen(false);
      setCityBlueprintModalState({
        open: true,
        mode: opts.mode,
        targetSettlementId: opts.targetSettlementId ?? null,
        targetChildNodeId: opts.targetChildNodeId ?? null,
      });
    },
    [],
  );

  const closeCityBlueprintModal = useCallback(() => {
    setCityBlueprintModalState((prev) =>
      prev.open ? { ...prev, open: false } : prev,
    );
  }, []);

  const generateCityFromBlueprint = useCallback(
    async (
      blueprint: CityBlueprintSpec,
      options?: { seed?: string },
    ): Promise<boolean> => {
      const modalState = cityBlueprintModalState;
      const curDoc = docRef.current;

      const cleanBlueprint = normalizeCityBlueprintSpec(blueprint, {
        title: blueprint.title?.trim() || curDoc.meta.title,
        settlementKind: blueprint.settlementKind,
      });

      if (modalState.mode === 'create-child') {
        const targetId =
          modalState.targetSettlementId ??
          (selection?.layer === 'settlements' ? selection.entityId : null);
        const curLayer = resolveActiveZLayer(curDoc);
        const targetSettlement =
          (targetId
            ? curDoc.layers.settlements.find((s) => s.id === targetId) ??
              (curLayer.settlements ?? []).find((s) => s.id === targetId)
            : undefined) ?? curDoc.layers.settlements[0];

        if (!targetSettlement) {
          showToast('未找到目标城镇，请先在地图上选中一座城镇再定制生成城池', 'warning');
          return false;
        }

        const finalBp = normalizeCityBlueprintSpec(cleanBlueprint, {
          title: cleanBlueprint.title?.trim() || targetSettlement.name,
          settlementKind: cleanBlueprint.settlementKind ?? targetSettlement.kind,
        });

        setCityBlueprintModalState((prev) => ({ ...prev, open: false }));
        await createAndEnterChildNode(
          {
            entityId: targetSettlement.id,
            layer: 'settlements',
            position: [targetSettlement.position[0], targetSettlement.position[1]],
          },
          {
            title: finalBp.title?.trim() || `${targetSettlement.name}城池图`,
            generatorId: 'settlement-street',
            cityBlueprint: finalBp,
          },
        );
        return true;
      }

      if (modalState.mode === 'reshape-child') {
        const targetChildId = modalState.targetChildNodeId;
        if (!targetChildId) {
          showToast('未指定需要重塑的子城池节点', 'warning');
          return false;
        }
        const ok = rebuildCityNodeInPlace(targetChildId, {
          blueprint: cleanBlueprint,
          seed: options?.seed,
          isReroll: false,
        });
        if (ok) {
          setCityBlueprintModalState((prev) => ({ ...prev, open: false }));
        }
        return ok;
      }

      // `mode === 'reshape-current'`: rebuild current city street map in-place as a single Undo checkpoint
      const ok = rebuildCityNodeInPlace(activeNodeIdRef.current, {
        blueprint: cleanBlueprint,
        seed: options?.seed,
        isReroll: false,
      });
      if (ok) {
        setCityBlueprintModalState((prev) => ({ ...prev, open: false }));
      }
      return ok;
    },
    [
      cityBlueprintModalState,
      createAndEnterChildNode,
      rebuildCityNodeInPlace,
      selection,
      showToast,
    ],
  );

  const toggleLayerVisibility = useCallback(
    (layerId: LayerToggleId, value?: boolean) => {
      hasUserActedRef.current = true;
      const cur = docRef.current.view.layerVisibility;
      const activeBackdropNow = resolveActiveBackdrop(
        docRef.current,
        resolveActiveZLayer(docRef.current),
      );
      const currentVal =
        layerId === 'reliefStamps'
          ? shouldRenderReliefStamps(cur, {
              hasBackdrop: Boolean(activeBackdropNow),
              themeId: docRef.current.view.themeId,
              hasStreetLayout: Boolean(sceneRef.current.streetLayout),
            })
          : layerId in OPTIONAL_LAYER_DEFAULTS
            ? (cur[layerId as OptionalLayerId] ??
                OPTIONAL_LAYER_DEFAULTS[layerId as OptionalLayerId])
            : cur[layerId as LayerId] !== false;
      const nextVal = value !== undefined ? value : !currentVal;
      const nextVis: LayerVisibility = { ...cur, [layerId]: nextVal };
      if (
        layerId === 'contours' &&
        nextVal === true &&
        (docRef.current.view.themeId === 'tracing-overlay' ||
          Boolean(
            resolveActiveBackdrop(docRef.current, resolveActiveZLayer(docRef.current)),
          )) &&
        cur.hypsometric !== true
      ) {
        nextVis.hypsometric = true;
      }
      const nextDoc: MapDocumentV1 = {
        ...docRef.current,
        view: {
          ...docRef.current.view,
          layerVisibility: nextVis,
        },
      };
      docRef.current = nextDoc;
      setDocument(nextDoc);
      scheduleAutoSave(nextDoc);
    },
    [scheduleAutoSave],
  );

  const createTimelineSnapshot = useCallback(
    (input: CreateSnapshotInput) => {
      hasUserActedRef.current = true;
      const nextDoc = createSnapshot(docRef.current, input);
      docRef.current = nextDoc;
      revisionRef.current += 1;
      undoManagerRef.current.push(nextDoc);
      syncUndoFlags();
      setDocument(nextDoc);
      setRevision(revisionRef.current);
      scheduleAutoSave(nextDoc);

      const created =
        nextDoc.timeline.snapshots.find(
          (s) => s.id === nextDoc.timeline.activeSnapshotId,
        ) ?? nextDoc.timeline.base;

      bridgeRef.current?.emit('timeline:changed', {
        mapId: nextDoc.meta.id,
        activeSnapshotId: created.id,
        label: created.label,
        era: created.era,
        snapshotCount: nextDoc.timeline.snapshots.length,
      });
      showToast(`已存为章节快照「${created.label}」`, 'success');
    },
    [scheduleAutoSave, showToast, syncUndoFlags],
  );

  const switchTimelineSnapshot = useCallback(
    (snapshotId: string, options?: { silent?: boolean }) => {
      hasUserActedRef.current = true;
      const switched = switchSnapshot(docRef.current, snapshotId);
      replaceDocumentState(switched.document, switched.scene, 'timeline', {
        resetUndo: false,
        fitViewport: false,
      });
      undoManagerRef.current.push(switched.document);
      syncUndoFlags();

      const target = getSnapshotById(
        switched.document,
        switched.document.timeline.activeSnapshotId,
      );

      bridgeRef.current?.emit('timeline:changed', {
        mapId: switched.document.meta.id,
        activeSnapshotId: target.id,
        label: target.label,
        era: target.era,
        snapshotCount: switched.document.timeline.snapshots.length,
      });
      if (!options?.silent) {
        showToast(`已切换至「${target.label}」`, 'info');
      }
    },
    [replaceDocumentState, showToast, syncUndoFlags],
  );

  const updateTimelineSnapshot = useCallback(
    (
      snapshotId: string,
      patch: {
        label?: string;
        era?: string;
        description?: string;
        overwriteState?: boolean;
      },
    ) => {
      hasUserActedRef.current = true;
      const nextDoc = updateSnapshot(docRef.current, snapshotId, patch);
      docRef.current = nextDoc;
      revisionRef.current += 1;
      undoManagerRef.current.push(nextDoc);
      syncUndoFlags();
      setDocument(nextDoc);
      setRevision(revisionRef.current);
      scheduleAutoSave(nextDoc);

      const updated = getSnapshotById(nextDoc, snapshotId);
      const active = getSnapshotById(nextDoc, nextDoc.timeline.activeSnapshotId);
      bridgeRef.current?.emit('timeline:changed', {
        mapId: nextDoc.meta.id,
        activeSnapshotId: active.id,
        label: active.label,
        era: active.era,
        snapshotCount: nextDoc.timeline.snapshots.length,
      });

      if (patch.overwriteState) {
        showToast(`已将当前改动覆盖保存至「${updated.label}」`, 'success');
      } else {
        showToast(`已更新章节「${updated.label}」信息`, 'success');
      }
    },
    [scheduleAutoSave, showToast, syncUndoFlags],
  );

  const deleteTimelineSnapshot = useCallback(
    (snapshotId: string) => {
      if (snapshotId === 'base' || snapshotId === docRef.current.timeline.base.id) {
        showToast('初版快照受保护，无法删除', 'warning');
        return;
      }
      hasUserActedRef.current = true;
      setTimelinePlaying(false);
      const prevActiveId = docRef.current.timeline.activeSnapshotId;
      const removedLabel = getSnapshotById(docRef.current, snapshotId).label;
      const nextDoc = deleteSnapshot(docRef.current, snapshotId);

      if (prevActiveId === snapshotId) {
        const nextScene = buildRenderScene(nextDoc);
        replaceDocumentState(nextDoc, nextScene, 'timeline', {
          resetUndo: false,
          fitViewport: false,
        });
        undoManagerRef.current.push(nextDoc);
        syncUndoFlags();
      } else {
        docRef.current = nextDoc;
        revisionRef.current += 1;
        undoManagerRef.current.push(nextDoc);
        syncUndoFlags();
        setDocument(nextDoc);
        setRevision(revisionRef.current);
        scheduleAutoSave(nextDoc);
      }

      const active = getSnapshotById(nextDoc, nextDoc.timeline.activeSnapshotId);
      bridgeRef.current?.emit('timeline:changed', {
        mapId: nextDoc.meta.id,
        activeSnapshotId: active.id,
        label: active.label,
        era: active.era,
        snapshotCount: nextDoc.timeline.snapshots.length,
      });
      showToast(
        prevActiveId === snapshotId
          ? `已删除章节「${removedLabel}」，已切回「${active.label}」`
          : `已删除章节「${removedLabel}」`,
        'info',
      );
    },
    [replaceDocumentState, scheduleAutoSave, showToast, syncUndoFlags],
  );

  const requestSwitchTimelineSnapshot = useCallback(
    (snapshotId: string, options?: { resumePlayback?: boolean }) => {
      const curDoc = docRef.current;
      if (snapshotId === curDoc.timeline.activeSnapshotId) {
        if (options?.resumePlayback) {
          setTimelinePlaying(true);
        }
        return;
      }

      if (
        modeRef.current === 'editor' &&
        hasUnsavedChangesComparedToActiveSnapshot(curDoc)
      ) {
        setTimelinePlaying(false);
        const activeSnap = getSnapshotById(curDoc, curDoc.timeline.activeSnapshotId);
        const targetSnap = getSnapshotById(curDoc, snapshotId);
        setPendingSnapshotSwitch({
          targetSnapshotId: snapshotId,
          targetLabel: targetSnap.label,
          activeSnapshotId: activeSnap.id,
          activeLabel: activeSnap.label,
          resumePlayback: options?.resumePlayback,
        });
        return;
      }

      setTimelinePlaying(Boolean(options?.resumePlayback));
      switchTimelineSnapshot(snapshotId, { silent: Boolean(options?.resumePlayback) });
    },
    [switchTimelineSnapshot],
  );

  const resolveSnapshotSwitchOverwrite = useCallback(() => {
    if (!pendingSnapshotSwitch) return;
    const { activeSnapshotId, activeLabel, targetSnapshotId, targetLabel, resumePlayback } =
      pendingSnapshotSwitch;
    setPendingSnapshotSwitch(null);

    const updatedDoc = updateSnapshot(docRef.current, activeSnapshotId, {
      overwriteState: true,
    });
    docRef.current = updatedDoc;
    switchTimelineSnapshot(targetSnapshotId, { silent: true });
    showToast(`已覆盖保存「${activeLabel}」并切换至「${targetLabel}」`, 'success');
    if (resumePlayback) {
      setTimelinePlaying(true);
    }
  }, [pendingSnapshotSwitch, showToast, switchTimelineSnapshot]);

  const resolveSnapshotSwitchSaveAsNew = useCallback(
    (input: CreateSnapshotInput) => {
      if (!pendingSnapshotSwitch) return;
      const { targetSnapshotId, targetLabel, resumePlayback } = pendingSnapshotSwitch;
      setPendingSnapshotSwitch(null);

      const savedDoc = createSnapshot(docRef.current, input);
      docRef.current = savedDoc;
      const created = getSnapshotById(savedDoc, savedDoc.timeline.activeSnapshotId);
      switchTimelineSnapshot(targetSnapshotId, { silent: true });
      showToast(`已另存为「${created.label}」并切换至「${targetLabel}」`, 'success');
      if (resumePlayback) {
        setTimelinePlaying(true);
      }
    },
    [pendingSnapshotSwitch, showToast, switchTimelineSnapshot],
  );

  const resolveSnapshotSwitchDiscard = useCallback(() => {
    if (!pendingSnapshotSwitch) return;
    const { targetSnapshotId, resumePlayback } = pendingSnapshotSwitch;
    setPendingSnapshotSwitch(null);
    switchTimelineSnapshot(targetSnapshotId, { silent: Boolean(resumePlayback) });
    if (resumePlayback) {
      setTimelinePlaying(true);
    }
  }, [pendingSnapshotSwitch, switchTimelineSnapshot]);

  const cancelSnapshotSwitch = useCallback(() => {
    setPendingSnapshotSwitch(null);
  }, []);

  const toggleTimelinePlayback = useCallback(() => {
    if (timelinePlaying) {
      setTimelinePlaying(false);
      return;
    }
    const curDoc = docRef.current;
    const allSnaps = [curDoc.timeline.base, ...curDoc.timeline.snapshots];
    if (allSnaps.length <= 1) {
      showToast('请先保存至少 1 个新章节后再播放演进', 'info');
      return;
    }

    const curIdx = Math.max(
      0,
      allSnaps.findIndex((s) => s.id === curDoc.timeline.activeSnapshotId),
    );
    const nextIdx = curIdx >= allSnaps.length - 1 ? 0 : curIdx + 1;
    const targetSnap = allSnaps[nextIdx];

    if (
      modeRef.current === 'editor' &&
      hasUnsavedChangesComparedToActiveSnapshot(curDoc)
    ) {
      const activeSnap = getSnapshotById(curDoc, curDoc.timeline.activeSnapshotId);
      setPendingSnapshotSwitch({
        targetSnapshotId: targetSnap.id,
        targetLabel: targetSnap.label,
        activeSnapshotId: activeSnap.id,
        activeLabel: activeSnap.label,
        resumePlayback: true,
      });
      return;
    }

    if (curIdx >= allSnaps.length - 1) {
      switchTimelineSnapshot(allSnaps[0].id, { silent: true });
    }
    setTimelinePlaying(true);
  }, [showToast, switchTimelineSnapshot, timelinePlaying]);

  useEffect(() => {
    if (!timelinePlaying) return;
    const timer = setInterval(() => {
      const curDoc = docRef.current;
      const allSnaps = [curDoc.timeline.base, ...curDoc.timeline.snapshots];
      if (allSnaps.length <= 1) {
        setTimelinePlaying(false);
        return;
      }
      const curIdx = allSnaps.findIndex(
        (s) => s.id === curDoc.timeline.activeSnapshotId,
      );
      if (curIdx < 0 || curIdx >= allSnaps.length - 1) {
        setTimelinePlaying(false);
        return;
      }
      const nextSnap = allSnaps[curIdx + 1];
      switchTimelineSnapshot(nextSnap.id, { silent: true });
      if (curIdx + 1 >= allSnaps.length - 1) {
        setTimelinePlaying(false);
      }
    }, TIMELINE_PLAYBACK_INTERVAL_MS);

    return () => clearInterval(timer);
  }, [switchTimelineSnapshot, timelinePlaying]);

  const executeRegenerate = useCallback(
    (
      seed: string,
      params: GeneratorParams,
      options?: { closeDrawerOnSuccess?: boolean },
    ) => {
      hasUserActedRef.current = true;
      setTimelinePlaying(false);
      if (aiAutoAbortRef.current) {
        aiAutoRunIdRef.current += 1;
        aiAutoAbortRef.current.abort();
        aiAutoAbortRef.current = null;
        aiAutoRunningRef.current = false;
        setAiAutoState((prev) => ({ ...prev, running: false, progress: null }));
      }
      const cleanSeed = seed.trim() || generateRandomSeed();
      const nextDoc = generateDocument(cleanSeed, params, {
        themeId: docRef.current.view.themeId,
      });
      nextDoc.view.layerVisibility = { ...docRef.current.view.layerVisibility };
      nextDoc.view.eraPreset = docRef.current.view.eraPreset ?? 'fantasy';
      const nextScene = buildRenderScene(nextDoc);
      highlightsRef.current = new Set();
      highlightColorsRef.current = new Map();
      setHighlightedEntityIds(new Set());
      setHighlightColors(new Map());
      resetAtlasToSingleDoc(nextDoc);
      replaceDocumentState(nextDoc, nextScene, 'generate', {
        resetUndo: true,
        fitViewport: true,
      });
      if (options?.closeDrawerOnSuccess) {
        setGenerateDrawerOpen(false);
      }
      if (params.template === 'blank-ocean') {
        setActiveToolState('terrain');
        setToolSettings((prev) => ({
          ...prev,
          terrainBrushMode: 'raise',
          terrainBrushJagged: true,
        }));
        showToast('已生成空白海洋画布，直接涂抹即可造陆', 'success');
      } else {
        showToast(`已生成新世界「${nextDoc.meta.title}」`, 'success');
      }
    },
    [replaceDocumentState, resetAtlasToSingleDoc, showToast],
  );

  const requestRegenerate = useCallback(
    (
      seed: string,
      params: GeneratorParams,
      description?: string,
      options?: { closeDrawerOnSuccess?: boolean },
    ) => {
      const manifest = atlasManifestRef.current;
      const allNodes = nodesByIdRef.current;
      if (hasDocumentManualEdits(docRef.current, manifest, allNodes)) {
        const childCount = Math.max(
          Object.keys(manifest.nodes).length - 1,
          Object.keys(allNodes).length - 1,
        );
        const childWarning =
          childCount > 0
            ? `（同时将不可撤销地清空已展开的 ${childCount} 张子地图及城池精修内容）`
            : '';
        setPendingRegenerate({
          seed,
          params: { ...params },
          description:
            description
              ? `${description}${childWarning}`
              : `当前地图包含手动编辑、已展开子地图、时间线快照或自定义标注，重新生成将覆盖这些修改${childWarning}。建议先导出 .worldmap.zip / .worldmap.json 备份。`,
          closeDrawerOnSuccess: options?.closeDrawerOnSuccess,
        });
        return;
      }
      executeRegenerate(seed, params, options);
    },
    [executeRegenerate],
  );

  const requestRandomWorld = useCallback(() => {
    const newSeed = generateRandomSeed();
    requestRegenerate(
      newSeed,
      docRef.current.generator.params,
      '当前地图存在手动修改或已保存的演进快照，随机生成新世界将覆盖当前画布内容。',
    );
  }, [requestRegenerate]);

  const confirmRegenerate = useCallback(() => {
    if (!pendingRegenerate) return;
    const { seed, params, closeDrawerOnSuccess } = pendingRegenerate;
    setPendingRegenerate(null);
    executeRegenerate(seed, params, {
      closeDrawerOnSuccess: closeDrawerOnSuccess ?? true,
    });
  }, [executeRegenerate, pendingRegenerate]);

  const cancelRegenerate = useCallback(() => {
    setPendingRegenerate(null);
  }, []);

  const openLayersSearch = useCallback((focusInput = true) => {
    setPanelsHidden(false);
    setLayersSearchOpen(true);
    if (focusInput) {
      setLayersSearchFocusToken((prev) => prev + 1);
    }
  }, []);

  const requestMobileSheetTab = useCallback(
    (tab: 'generate' | 'layers' | 'timeline' | 'inspector') => {
      setPanelsHidden(false);
      setMobileSheetRequest((prev) => ({ tab, seq: (prev?.seq ?? 0) + 1 }));
    },
    [],
  );

  const dismissTouchBrushHint = useCallback(() => {
    setTouchBrushHintDismissed(true);
    persistTouchBrushHintDismissed();
  }, []);

  const clearOverlayNamespace = useCallback((namespace?: string): number => {
    const current = overlaysRef.current;
    let cleared = 0;
    const next: Record<string, TransientOverlayPin[]> = {};
    if (namespace) {
      for (const [ns, pins] of Object.entries(current)) {
        if (ns === namespace) {
          cleared += pins.length;
        } else {
          next[ns] = pins;
        }
      }
    } else {
      for (const pins of Object.values(current)) {
        cleared += pins.length;
      }
    }
    overlaysRef.current = next;
    setOverlaysByNamespace(next);
    return cleared;
  }, []);

  const clearHighlights = useCallback(() => {
    highlightsRef.current = new Set();
    highlightColorsRef.current = new Map();
    setHighlightedEntityIds(new Set());
    setHighlightColors(new Map());
  }, []);

  const setGenerateDrawerOpenSafe = useCallback((open: boolean) => {
    setGenerateDrawerOpen(open);
    if (open) {
      setActiveToolState('select');
      setRouteDraft(null);
      setPolygonDraft([]);
      setGeoDraft([]);
    }
  }, []);

  const setSelectionSafe = useCallback((sel: EntitySelection | null) => {
    setSelection(sel);
    if (sel !== null) {
      setLayersSearchOpen(false);
    }
  }, []);

  const setActiveTool = useCallback(
    (tool: StudioTool) => {
      const curLayer = resolveActiveZLayer(docRef.current);
      if (curLayer.kind !== 'surface' && (tool === 'terrain' || tool === 'realm')) {
        showToast(
          `当前位于「${curLayer.label}」，地形与势力疆域画笔仅在地表层可用（避免误涂毁坏地表大陆与版图）`,
          'warning',
        );
        setActiveToolState('select');
        return;
      }
      setActiveToolState(tool);
      if (tool !== 'select') {
        setGenerateDrawerOpen(false);
      }
      setRouteDraft(null);
      if (tool !== 'realm') {
        setPolygonDraft([]);
      }
      if (tool !== 'terrain') {
        setGeoDraft([]);
      }
    },
    [showToast],
  );

  const updateToolSettings = useCallback((patch: Partial<ToolSettings>) => {
    const prevTerrainMode = toolSettingsRef.current.terrainBrushMode;
    setToolSettings((prev) => ({ ...prev, ...patch }));
    if (
      (patch.realmToolMode && patch.realmToolMode !== 'polygon') ||
      patch.territoryEditTarget !== undefined
    ) {
      setPolygonDraft([]);
    }
    if (
      patch.terrainBrushMode !== undefined &&
      patch.terrainBrushMode !== prevTerrainMode
    ) {
      setGeoDraft([]);
    }
  }, []);

  const setMode = useCallback((nextMode: AppMode) => {
    if (configRef.current.mode === 'embed') return;
    modeRef.current = nextMode;
    setModeState(nextMode);
    if (nextMode === 'viewer') {
      setActiveToolState('select');
      setRouteDraft(null);
      setPolygonDraft([]);
      setGeoDraft([]);
      setAiCropMode(false);
      setScalePopoverOpen(false);
      setTwoPointCalibration({ active: false, pointA: null, pointB: null });
      setGenerateDrawerOpen(false);
    }
  }, []);

  const togglePanelsHidden = useCallback(() => {
    setPanelsHidden((prev) => !prev);
  }, []);

  const openImportExport = useCallback((tab: ImportExportTab = 'project') => {
    setImportExportTab(tab);
    setImportExportOpen(true);
  }, []);

  const closeImportExport = useCallback(() => {
    setImportExportOpen(false);
  }, []);

  const refreshSavedDrafts = useCallback(async () => {
    try {
      const res = await getIdbAdapter().list({ limit: 30 });
      setSavedDrafts(res.items);
    } catch {
      setSavedDrafts([]);
    }
  }, [getIdbAdapter]);

  const loadSavedDraft = useCallback(
    async (id: string) => {
      try {
        hasUserActedRef.current = true;
        const adapter = getIdbAdapter();
        const loadedAtlas = await adapter.loadAtlas(id);
        if (loadedAtlas && Object.keys(loadedAtlas.nodes).length > 0) {
          replaceAtlasState(
            loadedAtlas.manifest,
            loadedAtlas.nodes,
            loadedAtlas.manifest.activeNodeId,
            'import',
          );
          setImportExportOpen(false);
          showToast(
            `已载入图谱草稿「${loadedAtlas.manifest.title}」（共 ${Object.keys(loadedAtlas.nodes).length} 张）`,
            'success',
          );
          return;
        }

        const { document: loaded } = await adapter.load(id);
        const rebuilt = buildRenderScene(loaded);
        resetAtlasToSingleDoc(loaded);
        replaceDocumentState(loaded, rebuilt, 'import', {
          resetUndo: true,
          fitViewport: true,
        });
        setImportExportOpen(false);
        showToast(`已载入草稿「${loaded.meta.title}」`, 'success');
      } catch (err) {
        const msg = err instanceof Error ? err.message : '读取草稿失败';
        showToast(msg, 'error');
      }
    },
    [
      getIdbAdapter,
      replaceAtlasState,
      replaceDocumentState,
      resetAtlasToSingleDoc,
      showToast,
    ],
  );

  const deleteSavedDraft = useCallback(
    async (id: string) => {
      try {
        await getIdbAdapter().delete(id);
        await refreshSavedDrafts();
        showToast('已删除本地草稿', 'info');
      } catch (err) {
        showToast(err instanceof Error ? err.message : '删除草稿失败', 'error');
      }
    },
    [getIdbAdapter, refreshSavedDrafts, showToast],
  );

  const buildCurrentAtlasSnapshot = useCallback((): {
    manifest: AtlasManifest;
    nodes: Record<string, MapDocumentV1>;
  } => {
    const activeDocWithVp: MapDocumentV1 = {
      ...docRef.current,
      view: {
        ...docRef.current.view,
        viewport: viewportTransformToState(viewportRef.current),
      },
    };
    const allNodes: Record<string, MapDocumentV1> = {
      ...nodesByIdRef.current,
      [activeNodeIdRef.current]: activeDocWithVp,
    };
    return {
      manifest: atlasManifestRef.current,
      nodes: allNodes,
    };
  }, []);

  const exportProjectFile = useCallback(async () => {
    try {
      const docToExport: MapDocumentV1 = {
        ...docRef.current,
        view: {
          ...docRef.current.view,
          viewport: viewportTransformToState(viewportRef.current),
        },
      };
      await getLocalFileAdapter().save(docToExport, { extension: WORLDMAP_FILE_EXTENSION });
      showToast('已导出原生无损工程文件 (.worldmap.json)', 'success');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '导出工程文件失败', 'error');
    }
  }, [getLocalFileAdapter, showToast]);

  const exportBaseMapFile = useCallback(() => {
    try {
      const docToExport: MapDocumentV1 = {
        ...docRef.current,
        view: {
          ...docRef.current.view,
          viewport: viewportTransformToState(viewportRef.current),
        },
      };
      getLocalFileAdapter().exportBaseMap(docToExport, sceneRef.current);
      showToast('已导出 WorldLoom 基准底图 (BaseMapDocument .worldmap.json)', 'success');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '导出 WorldLoom 基准底图失败', 'error');
    }
  }, [getLocalFileAdapter, showToast]);

  const exportZipArchive = useCallback(async () => {
    try {
      const { manifest, nodes } = buildCurrentAtlasSnapshot();
      const res = await exportWorldMapZip({
        manifest,
        nodes,
        blobStore: getIdbAdapter(),
        triggerDownload: true,
      });
      showToast(
        `已导出完整工程包 ${res.filename}（${res.nodeCount} 张地图，${res.assetCount} 项无损原图）`,
        'success',
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : '导出 .worldmap.zip 失败', 'error');
    }
  }, [buildCurrentAtlasSnapshot, getIdbAdapter, showToast]);

  const exportLightweightSyncBundle = useCallback(
    async (selectedNodeIds?: string[]) => {
      try {
        const { manifest, nodes } = buildCurrentAtlasSnapshot();
        const bundle = await createLightweightSyncBundle(
          manifest,
          nodes,
          getIdbAdapter(),
          { selectedNodeIds },
        );
        const nodeIds = Object.keys(bundle.nodes);
        const stem = `${manifest.title || docRef.current.meta.title || 'world-map'}-sync`;
        const filename = sanitizeDownloadFilename(stem, WORLDMAP_FILE_EXTENSION);

        if (nodeIds.length === 1) {
          const singleDoc = bundle.nodes[nodeIds[0]];
          downloadTextFile(
            serializeDocument(singleDoc, { canonical: true }),
            filename,
            'application/json;charset=utf-8',
          );
        } else {
          downloadTextFile(bundle.jsonText, filename, 'application/json;charset=utf-8');
        }

        showToast(
          bundle.warnings.length > 0
            ? `已导出轻量同步包（${nodeIds.length} 张地图，含 ${bundle.warnings.length} 条压缩提示）`
            : `已导出轻量同步包 ${filename}（${nodeIds.length} 张地图）`,
          bundle.warnings.length > 0 ? 'warning' : 'success',
        );
      } catch (err) {
        showToast(err instanceof Error ? err.message : '导出轻量同步包失败', 'error');
      }
    },
    [buildCurrentAtlasSnapshot, getIdbAdapter, showToast],
  );

  const exportLightweightWorldLoomBundle = useCallback(
    async (selectedNodeIds?: string[]) => {
      try {
        const { manifest, nodes } = buildCurrentAtlasSnapshot();
        const bundle = await createLightweightSyncBundle(
          manifest,
          nodes,
          getIdbAdapter(),
          { selectedNodeIds },
        );
        const targetIds = Object.keys(bundle.nodes);
        const baseMaps = exportAtlasNodesToBaseMaps(
          bundle.manifest,
          bundle.nodes,
          targetIds,
        );
        if (baseMaps.length === 0) {
          showToast('没有可导出的已展开地图节点', 'warning');
          return;
        }

        const stem =
          baseMaps.length > 1
            ? `${manifest.title || 'world-map'}-worldloom-bundle`
            : `${docRef.current.meta.title || 'world-map'}-basemap`;
        const filename = sanitizeDownloadFilename(stem, WORLDMAP_FILE_EXTENSION);
        const jsonText =
          baseMaps.length === 1
            ? JSON.stringify(baseMaps[0], null, 2)
            : JSON.stringify(baseMaps, null, 2);

        downloadTextFile(jsonText, filename, 'application/json;charset=utf-8');
        showToast(
          baseMaps.length > 1
            ? `已导出 WorldLoom 多节点基准底图组（共 ${baseMaps.length} 张，自动压缩底图）`
            : '已导出轻量 WorldLoom 基准底图 (BaseMapDocument)',
          'success',
        );
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : '导出 WorldLoom 基准底图失败',
          'error',
        );
      }
    },
    [buildCurrentAtlasSnapshot, getIdbAdapter, showToast],
  );

  const estimateAtlasExportSizes = useCallback(
    async (selectedNodeIds?: string[]) => {
      try {
        const { manifest, nodes } = buildCurrentAtlasSnapshot();
        const est = await estimateExportSizes(manifest, nodes, getIdbAdapter(), {
          selectedNodeIds,
        });
        return {
          zipBytes: est.zipArchiveBytes,
          lightweightJsonBytes: est.lightweightJsonBytes,
          nodeCount: est.nodeCount,
          assetCount: est.assetCount,
        };
      } catch {
        return {
          zipBytes: 0,
          lightweightJsonBytes: 0,
          nodeCount: Object.keys(nodesByIdRef.current).length,
          assetCount: 0,
        };
      }
    },
    [buildCurrentAtlasSnapshot, getIdbAdapter],
  );

  const generateLocationBriefing = useCallback(
    (query: {
      layer: 'settlements' | 'realms' | 'regions';
      entityId: string;
      locale?: 'zh' | 'en';
    }): string | null => {
      const curDoc = docRef.current;
      const curScene = sceneRef.current;

      let locationQuery: WorldMapLocationQuery | null = null;
      if (query.layer === 'settlements') {
        const activeLayer = resolveActiveZLayer(curDoc);
        const zStl =
          activeLayer.id !== 'surface'
            ? (activeLayer.settlements ?? []).find((s) => s.id === query.entityId)
            : undefined;
        const stl = zStl ?? curDoc.layers.settlements.find((s) => s.id === query.entityId);
        if (!stl) return null;
        if (
          zStl &&
          (curScene.streetLayout ||
            !curDoc.layers.settlements.some((s) => s.id === query.entityId))
        ) {
          return buildLocalFloorLandmarkBriefing(curDoc, curScene, activeLayer, zStl);
        }
        locationQuery = {
          placeId: stl.id,
          coord: [stl.position[0], stl.position[1]],
          radius: 220,
        };
      } else if (query.layer === 'realms') {
        const realm = curDoc.layers.realms.find((r) => r.id === query.entityId);
        if (!realm) return null;
        locationQuery = {
          regionId: makeRealmRegionId(realm.id),
          coord: [realm.labelAnchor[0], realm.labelAnchor[1]],
          radius: 260,
        };
      } else if (query.layer === 'regions') {
        const reg = curDoc.layers.regions.find((r) => r.id === query.entityId);
        if (!reg) return null;
        locationQuery = {
          regionId: makeZoneRegionId(reg.id),
          coord: [reg.labelAnchor[0], reg.labelAnchor[1]],
          radius: 240,
        };
      }

      if (!locationQuery) return null;

      // Keep active snapshot layers aligned with current live canvas edits for real-time briefing
      const activeId = curDoc.timeline.activeSnapshotId;
      const liveDoc: MapDocumentV1 = {
        ...curDoc,
        timeline: {
          ...curDoc.timeline,
          base:
            activeId === 'base'
              ? {
                  ...curDoc.timeline.base,
                  state: {
                    ...curDoc.timeline.base.state,
                    layers: curDoc.layers,
                  },
                }
              : curDoc.timeline.base,
          snapshots: curDoc.timeline.snapshots.map((snap) =>
            snap.id === activeId
              ? {
                  ...snap,
                  state: {
                    ...snap.state,
                    layers: curDoc.layers,
                  },
                }
              : snap,
          ),
        },
      };

      const baseMap = mapDocumentToBaseMap(curDoc, curScene);
      const snapshot = mapDocumentToSnapshotAtTick(liveDoc, curScene, { baseMap });
      return describeLocationAtTick(baseMap, snapshot, snapshot.tick, locationQuery, {
        locale: query.locale ?? 'zh',
        spoilers: false,
      });
    },
    [],
  );

  const applyUnifiedImportResult = useCallback(
    (res: WorldMapImportResult): { ok: boolean; error?: string; warnings?: string[] } => {
      if (!res.ok) {
        return { ok: false, error: res.message };
      }

      hasUserActedRef.current = true;
      const warnings = res.warnings.map((w) => w.message);

      if (res.format === 'worldmap-zip') {
        replaceAtlasState(res.manifest, res.nodes, res.manifest.activeNodeId, 'import');
        const nodeCount = Object.keys(res.nodes).length;
        const assetCount = res.assets.size;
        const successText = `已无损导入工程包「${res.manifest.title}」（${nodeCount} 张地图，${assetCount} 项二进制资产）`;
        showToast(
          warnings.length > 0 ? `${successText}（含 ${warnings.length} 条兼容提示）` : successText,
          warnings.length > 0 ? 'warning' : 'success',
        );
        return { ok: true, warnings };
      }

      const rebuilt = buildRenderScene(res.document);
      resetAtlasToSingleDoc(res.document);
      replaceDocumentState(res.document, rebuilt, 'import', {
        resetUndo: true,
        fitViewport: true,
      });
      const baseTitle = res.document.meta.title;
      const successText =
        res.format === 'base-map'
          ? res.hasEmbeddedStudioGeometry
            ? `已从 WorldLoom 基准底图无损导入「${baseTitle}」`
            : `已导入外部 WorldLoom 基准底图「${baseTitle}」（已自动合成可编辑地形）`
          : `已成功导入「${baseTitle}」`;
      showToast(
        warnings.length > 0 ? `${successText}（含 ${warnings.length} 条兼容提示）` : successText,
        warnings.length > 0 ? 'warning' : 'success',
      );
      return { ok: true, warnings };
    },
    [replaceAtlasState, replaceDocumentState, resetAtlasToSingleDoc, showToast],
  );

  const tryParseMultiNodeJsonFallback = useCallback(
    async (
      file: ImportFileLike | ImportableWorldMapFile,
    ): Promise<{ ok: boolean; error?: string; warnings?: string[] } | null> => {
      try {
        const lowerName = ('name' in file && typeof file.name === 'string' ? file.name : '').toLowerCase();
        if (lowerName.endsWith('.zip') || lowerName.endsWith('.worldmap.zip')) {
          return null;
        }
        const text = await file.text();
        const raw: unknown = JSON.parse(text);

        // 1. Lightweight multi-node Atlas sync bundle (`format: 'world-map-studio/atlas'`)
        if (
          raw !== null &&
          typeof raw === 'object' &&
          !Array.isArray(raw) &&
          (raw as Record<string, unknown>).format === ATLAS_MANIFEST_FORMAT
        ) {
          const rec = raw as Record<string, unknown>;
          const mCheck = validateAtlasManifest(rec.manifest);
          if (!mCheck.ok) {
            return { ok: false, error: mCheck.errors[0]?.message ?? '图谱清单校验失败' };
          }
          const rawNodes = rec.nodes as Record<string, unknown> | undefined;
          if (!rawNodes || typeof rawNodes !== 'object') {
            return { ok: false, error: '轻量图谱包缺少 nodes 节点数据' };
          }
          const validatedNodes: Record<string, MapDocumentV1> = {};
          const warnings: string[] = [];
          for (const [nid, ndoc] of Object.entries(rawNodes)) {
            const dCheck = validateDocument(ndoc);
            if (!dCheck.ok) {
              return {
                ok: false,
                error: `节点「${nid}」校验失败：${dCheck.errors[0]?.message ?? '格式无效'}`,
              };
            }
            validatedNodes[nid] = dCheck.document;
            warnings.push(...dCheck.warnings.map((w) => w.message));
          }
          hasUserActedRef.current = true;
          replaceAtlasState(mCheck.manifest, validatedNodes, mCheck.manifest.activeNodeId, 'import');
          showToast(
            `已导入轻量图谱同步包「${mCheck.manifest.title}」（共 ${Object.keys(validatedNodes).length} 张）`,
            warnings.length > 0 ? 'warning' : 'success',
          );
          return { ok: true, warnings };
        }

        // 2. Multi-node WorldLoom `BaseMapDocument[]` array bundle
        if (Array.isArray(raw) && raw.length > 0) {
          const baseDocs: BaseMapDocument[] = [];
          const warnings: string[] = [];
          for (const item of raw) {
            const bmCheck = validateBaseMapDocument(item);
            if (!bmCheck.ok) {
              return {
                ok: false,
                error: `基准底图组校验失败：${bmCheck.errors[0]?.message ?? '格式无效'}`,
              };
            }
            baseDocs.push(bmCheck.value);
            warnings.push(...bmCheck.warnings.map((w) => w.message));
          }
          const docs = baseDocs.map((bm) => baseMapToMapDocument(bm));
          const rootDoc = docs[0];
          const rootWorldKey = baseDocs[0].worldKey ?? 'main';
          const manifest = createAtlasManifest(rootDoc, {
            worldKey: rootWorldKey,
          });
          const nodeMap: Record<string, MapDocumentV1> = {
            [manifest.rootNodeId]: rootDoc,
          };

          // Preserve multi-node atlas hierarchy from wms.atlas metadata or hierarchical `::` worldKeys
          const assignedNodeIds: string[] = [manifest.rootNodeId];
          const worldKeyToNodeId = new Map<string, string>([
            [rootWorldKey, manifest.rootNodeId],
          ]);
          const usedNodeIds = new Set<string>([manifest.rootNodeId]);

          for (let i = 1; i < docs.length; i++) {
            const atlasExt = docs[i].extensions?.['wms.atlas'] as
              | { nodeId?: string; parentNodeId?: string; parentAnchorRef?: MapNodeParentAnchorRef; generatorId?: string }
              | undefined;
            let candidateId =
              typeof atlasExt?.nodeId === 'string' && atlasExt.nodeId.trim().length > 0
                ? atlasExt.nodeId.trim()
                : `node_${i}`;
            while (usedNodeIds.has(candidateId)) {
              candidateId = `${candidateId}_${i}`;
            }
            usedNodeIds.add(candidateId);
            assignedNodeIds.push(candidateId);
            const wk = baseDocs[i].worldKey ?? `${rootWorldKey}::${candidateId}`;
            if (!worldKeyToNodeId.has(wk)) {
              worldKeyToNodeId.set(wk, candidateId);
            }
          }

          for (let i = 1; i < docs.length; i++) {
            const nid = assignedNodeIds[i];
            const childDoc = docs[i];
            const wk = baseDocs[i].worldKey ?? `${rootWorldKey}::${nid}`;
            const atlasExt = childDoc.extensions?.['wms.atlas'] as
              | {
                  parentNodeId?: string;
                  parentAnchorRef?: MapNodeParentAnchorRef;
                  generatorId?: string;
                }
              | undefined;

            let resolvedParentId = manifest.rootNodeId;
            if (
              typeof atlasExt?.parentNodeId === 'string' &&
              usedNodeIds.has(atlasExt.parentNodeId) &&
              atlasExt.parentNodeId !== nid
            ) {
              resolvedParentId = atlasExt.parentNodeId;
            } else if (wk.includes('::')) {
              const segments = wk.split('::');
              for (let cut = segments.length - 1; cut >= 1; cut -= 1) {
                const prefix = segments.slice(0, cut).join('::');
                const matchedParent = worldKeyToNodeId.get(prefix);
                if (matchedParent && matchedParent !== nid) {
                  resolvedParentId = matchedParent;
                  break;
                }
              }
            }

            nodeMap[nid] = childDoc;
            manifest.nodes[nid] = {
              nodeId: nid,
              worldKey: wk,
              title: childDoc.meta.title,
              parentNodeId: resolvedParentId,
              ...(atlasExt?.parentAnchorRef
                ? { parentAnchorRef: atlasExt.parentAnchorRef }
                : {}),
              scaleKind: childDoc.scaleKind ?? 'settlement',
              metersPerUnit: inferMetersPerUnitFromScale(
                childDoc.coordinateSystem.scale,
              ),
              seed: childDoc.generator.seed,
              generatorId: atlasExt?.generatorId ?? 'child-skeleton',
              status: 'materialized',
            };
          }
          hasUserActedRef.current = true;
          replaceAtlasState(manifest, nodeMap, manifest.rootNodeId, 'import');
          showToast(
            `已导入 WorldLoom 基准底图组（共 ${docs.length} 张）`,
            warnings.length > 0 ? 'warning' : 'success',
          );
          return { ok: true, warnings };
        }

        return null;
      } catch {
        return null;
      }
    },
    [replaceAtlasState, showToast],
  );

  const importProjectFileBlob = useCallback(
    async (file: ImportFileLike | ImportableWorldMapFile) => {
      try {
        const res = await importWorldMapFile(file, { blobStore: getIdbAdapter() });
        if (res.ok) {
          return applyUnifiedImportResult(res);
        }
        const multiRes = await tryParseMultiNodeJsonFallback(file);
        if (multiRes) {
          return multiRes;
        }
        return { ok: false, error: res.message };
      } catch (err) {
        const message = err instanceof Error ? err.message : '导入地图文件失败';
        return { ok: false, error: message };
      }
    },
    [applyUnifiedImportResult, getIdbAdapter, tryParseMultiNodeJsonFallback],
  );

  const importProjectFileViaPicker = useCallback(async () => {
    if (typeof window === 'undefined' || typeof window.document === 'undefined') {
      try {
        const res = await triggerWorldMapFileOpen({ blobStore: getIdbAdapter() });
        return applyUnifiedImportResult(res);
      } catch (err) {
        if (err instanceof StorageAdapterError && err.code === 'FILE_CANCELLED') {
          return { ok: false };
        }
        const message = err instanceof Error ? err.message : '导入地图文件失败';
        return { ok: false, error: message };
      }
    }

    return new Promise<{ ok: boolean; error?: string; warnings?: string[] }>((resolve) => {
      const input = window.document.createElement('input');
      input.type = 'file';
      input.accept =
        '.worldmap.zip,.worldmap.json,.wms.json,.json,application/zip,application/json';
      input.style.display = 'none';
      window.document.body.appendChild(input);

      let settled = false;
      const cleanup = () => {
        input.removeEventListener('change', onChange);
        input.removeEventListener('cancel', onCancel);
        if (input.parentNode) {
          input.parentNode.removeChild(input);
        }
      };
      const onCancel = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ ok: false });
      };
      const onChange = () => {
        if (settled) return;
        settled = true;
        const picked = input.files?.[0];
        cleanup();
        if (!picked) {
          resolve({ ok: false });
          return;
        }
        void importProjectFileBlob(picked).then(resolve);
      };

      input.addEventListener('change', onChange);
      input.addEventListener('cancel', onCancel);
      input.click();
    });
  }, [applyUnifiedImportResult, getIdbAdapter, importProjectFileBlob]);

  const notifyMapClick = useCallback(
    (
      hit: HitTestResult,
      screenPoint: Vec2,
      modifiers: { shift: boolean; ctrl: boolean; alt: boolean; meta: boolean },
    ) => {
      if (hit.kind === 'overlay' && hit.entityId) {
        const pin = Object.values(overlaysRef.current)
          .flat()
          .find((p) => p.id === hit.entityId);
        if (pin) {
          setSelectionSafe({ layer: 'overlays', entityId: pin.id });
          bridgeRef.current?.emit('overlay:click', {
            pin,
            canvasPoint: hit.worldPoint,
            screenPoint,
          });
          return;
        }
      }

      if (hit.kind === 'province' && hit.entityId) {
        const prov = (docRef.current.layers.provinces ?? []).find(
          (p) => p.id === hit.entityId,
        );
        if (prov) {
          setSelectionSafe({ layer: 'provinces', entityId: prov.id });
          return;
        }
      }

      const layerMap: Partial<
        Record<
          HitTestResult['kind'],
          'settlements' | 'annotations' | 'routes' | 'realms' | 'regions'
        >
      > = {
        settlement: 'settlements',
        annotation: 'annotations',
        route: 'routes',
        realm: 'realms',
        region: 'regions',
      };

      const matchedLayer = layerMap[hit.kind];
      if (matchedLayer && hit.entityId) {
        const entity = resolveEntityObject(docRef.current, matchedLayer, hit.entityId);
        if (entity) {
          setSelectionSafe({ layer: matchedLayer as SelectableLayer, entityId: hit.entityId });
          bridgeRef.current?.emit('entity:click', {
            layer: matchedLayer,
            entityId: hit.entityId,
            entity,
            canvasPoint: hit.worldPoint,
            screenPoint,
            modifiers,
          });
          return;
        }
      }

      setSelectionSafe(null);
      bridgeRef.current?.emit('canvas:click', {
        canvasPoint: hit.worldPoint,
        terrainInfo: hit.terrainInfo,
      });
    },
    [setSelectionSafe],
  );

  // Hydrate latest local draft from IndexedDB in editor mode when no explicit URL seed was requested
  useEffect(() => {
    if (
      configRef.current.mode !== 'editor' ||
      configRef.current.explicitSeedProvided
    ) {
      return;
    }

    let cancelled = false;
    void (async () => {
      try {
        const adapter = getIdbAdapter();
        const { items } = await adapter.list({ limit: 1 });
        if (cancelled || hasUserActedRef.current || items.length === 0) {
          return;
        }
        const loadedAtlas = await adapter.loadAtlas(items[0].id);
        let nextDoc: MapDocumentV1;
        let hydratedManifest: AtlasManifest | null = null;
        let hydratedNodes: Record<string, MapDocumentV1> | null = null;
        let hydratedActiveNodeId = 'root';

        if (loadedAtlas && Object.keys(loadedAtlas.nodes).length > 0) {
          hydratedManifest = loadedAtlas.manifest;
          hydratedNodes = loadedAtlas.nodes;
          hydratedActiveNodeId = loadedAtlas.nodes[loadedAtlas.manifest.activeNodeId]
            ? loadedAtlas.manifest.activeNodeId
            : loadedAtlas.manifest.rootNodeId;
          nextDoc =
            loadedAtlas.nodes[hydratedActiveNodeId] ??
            Object.values(loadedAtlas.nodes)[0];
        } else {
          const loaded = await adapter.load(items[0].id);
          nextDoc = loaded.document;
        }
        if (cancelled || hasUserActedRef.current) {
          return;
        }
        const launch = parseUrlLaunchOptions(window.location.search);
        if (launch.theme) {
          nextDoc = { ...nextDoc, view: { ...nextDoc.view, themeId: launch.theme } };
        }
        if (launch.layers || launch.hideLayers) {
          nextDoc = {
            ...nextDoc,
            view: {
              ...nextDoc.view,
              layerVisibility: applyUrlLayerVisibility(
                nextDoc.view.layerVisibility,
                launch,
              ),
            },
          };
        }
        let rebuilt = buildRenderScene(nextDoc);
        if (
          launch.snapshot &&
          (launch.snapshot === 'base' ||
            nextDoc.timeline.snapshots.some((s) => s.id === launch.snapshot))
        ) {
          const sw = switchSnapshot(nextDoc, launch.snapshot);
          nextDoc = sw.document;
          rebuilt = sw.scene;
        }

        if (hydratedManifest && hydratedNodes) {
          const nextNodesMap = { ...hydratedNodes, [hydratedActiveNodeId]: nextDoc };
          atlasManifestRef.current = {
            ...hydratedManifest,
            activeNodeId: hydratedActiveNodeId,
          };
          nodesByIdRef.current = nextNodesMap;
          activeNodeIdRef.current = hydratedActiveNodeId;
          setAtlasManifest(atlasManifestRef.current);
          setNodesById(nextNodesMap);
          setActiveNodeId(hydratedActiveNodeId);
        } else {
          resetAtlasToSingleDoc(nextDoc);
        }

        docRef.current = nextDoc;
        sceneRef.current = rebuilt;
        undoManagerRef.current.reset(nextDoc);
        setDocument(nextDoc);
        setScene(rebuilt);
        syncUndoFlags();
        syncRealmBrushDefault(nextDoc);
        hydrateBackdropForDoc(nextDoc);
        setSaveState('saved');

        const vp = viewportRef.current;
        if (vp.viewportWidth > 0 && vp.viewportHeight > 0) {
          commitViewport(
            computeSceneFitViewport(
              rebuilt,
              vp.viewportWidth,
              vp.viewportHeight,
              24,
            ),
            false,
          );
        }
      } catch {
        // Silently keep freshly generated default world if IndexedDB is unavailable or empty
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    commitViewport,
    getIdbAdapter,
    hydrateBackdropForDoc,
    resetAtlasToSingleDoc,
    syncRealmBrushDefault,
    syncUndoFlags,
  ]);

  // Wire complete 16-command `createHostBridge` for cross-web iframe embedding
  useEffect(() => {
    const metaEnv = (
      import.meta as ImportMeta & { env?: Record<string, string | undefined> }
    ).env;
    const allowedOriginsEnv = metaEnv?.VITE_EMBED_ALLOWED_ORIGINS;

    const bridge = createHostBridge({
      mode: configRef.current.mode,
      parentOrigin: configRef.current.parentOrigin,
      allowedOriginsEnv,
      capabilities: [...ALL_WMS_COMMAND_TYPES],
      onHandshake: (origin) => {
        setHostLockedOrigin(origin);
      },
      handlers: {
        'host:init': (payload) => {
          if (payload.theme) {
            setTheme(payload.theme);
          }
          return {
            protocolVersion: WMS_PROTOCOL_VERSION,
            schemaVersion: CURRENT_SCHEMA_VERSION,
            capabilities: [...ALL_WMS_COMMAND_TYPES],
          };
        },

        'map:load': (payload) => {
          hasUserActedRef.current = true;
          const rebuilt = buildRenderScene(payload.document);
          replaceDocumentState(payload.document, rebuilt, 'import', {
            resetUndo: true,
            fitViewport: true,
          });
          return {
            mapId: payload.document.meta.id,
            entityCounts: getEntityCounts(payload.document),
            warnings: [],
          };
        },

        'map:generate': (payload) => {
          hasUserActedRef.current = true;
          const nextDoc = generateDocument(payload.seed, payload.params, {
            themeId: docRef.current.view.themeId,
          });
          const rebuilt = buildRenderScene(nextDoc);
          replaceDocumentState(nextDoc, rebuilt, 'generate', {
            resetUndo: true,
            fitViewport: true,
          });
          return {
            mapId: nextDoc.meta.id,
            seed: nextDoc.generator.seed,
            entityCounts: getEntityCounts(nextDoc),
          };
        },

        'map:getDocument': (payload) => {
          const snapshotDoc: MapDocumentV1 = {
            ...deepClone(docRef.current),
            view: {
              ...deepClone(docRef.current.view),
              viewport: viewportTransformToState(viewportRef.current),
            },
          };
          return {
            document:
              payload.format === 'json'
                ? serializeDocument(snapshotDoc)
                : snapshotDoc,
          };
        },

        'view:focusEntity': (payload) => {
          return focusEntity(payload.layer, payload.entityId, {
            zoom: payload.zoom,
            highlight: payload.highlight,
            animate: payload.animate !== false,
          });
        },

        'view:highlightEntities': (payload) => {
          const nextSet =
            payload.clearOthers !== false
              ? new Set<string>()
              : new Set(highlightsRef.current);
          const nextColors =
            payload.clearOthers !== false
              ? new Map<string, string>()
              : new Map(highlightColorsRef.current);

          for (const item of payload.items) {
            nextSet.add(item.entityId);
            if (item.style?.color) {
              nextColors.set(item.entityId, item.style.color);
            }
          }

          highlightsRef.current = nextSet;
          highlightColorsRef.current = nextColors;
          setHighlightedEntityIds(nextSet);
          setHighlightColors(nextColors);
          return { count: nextSet.size };
        },

        'view:setViewport': (payload) => {
          const vp = viewportRef.current;
          const sc = sceneRef.current;
          let target: ViewportTransform;

          if (payload.fitAll) {
            target = computeSceneFitViewport(
              sc,
              vp.viewportWidth,
              vp.viewportHeight,
              24,
            );
          } else {
            const curState = viewportTransformToState(vp);
            const nextCenter = payload.center ?? curState.center;
            const nextZoom = payload.zoom ?? curState.zoom;
            target = focusPointInViewport(
              nextCenter,
              nextZoom,
              vp.viewportWidth,
              vp.viewportHeight,
            );
          }

          animateViewportTo(target, Boolean(payload.animate));
          return { viewport: viewportTransformToState(target) };
        },

        'view:setLayers': (payload) => {
          const nextVis: LayerVisibility = {
            ...docRef.current.view.layerVisibility,
            ...payload.visibility,
          };
          const nextDoc: MapDocumentV1 = {
            ...docRef.current,
            view: {
              ...docRef.current.view,
              layerVisibility: nextVis,
            },
          };
          docRef.current = nextDoc;
          setDocument(nextDoc);
          return { visibility: nextVis };
        },

        'view:setTheme': (payload) => {
          setTheme(payload.themeId);
          return { themeId: payload.themeId };
        },

        'export:snapshot': async (payload) => {
          const curDoc = docRef.current;
          const curScene = sceneRef.current;
          const curTheme = getThemeTokens(curDoc.view.themeId);
          const curPins = Object.values(overlaysRef.current).flat();

          if (payload.format === 'svg') {
            const svg = exportToSvg(
              curScene,
              curDoc,
              curTheme,
              payload.options as ExportSvgOptions | undefined,
              curPins,
            );
            return {
              mimeType: 'image/svg+xml;charset=utf-8',
              data: svg,
              width: curScene.width,
              height: curScene.height,
            };
          }

          if (payload.format === 'geojson') {
            const geoOpts = (payload.options as ExportGeoJsonOptions | undefined) ?? {};
            const fc = exportToGeoJSON(curDoc, {
              ...geoOpts,
              landmassPolygons:
                geoOpts.landmassPolygons ??
                curScene.landmasses.map((lm) => [lm.points]),
            });
            return {
              mimeType: 'application/geo+json;charset=utf-8',
              data: JSON.stringify(fc, null, 2),
            };
          }

          const pngOpts = (payload.options as ExportPngOptions | undefined) ?? {};
          const png = await exportToPng(
            curScene,
            curDoc,
            curTheme,
            {
              ...pngOpts,
              viewport: pngOpts.viewport ?? viewportRef.current,
            },
            curPins,
          );
          return {
            mimeType: 'image/png',
            data: png.buffer,
            width: png.width,
            height: png.height,
          };
        },

        'world:mutate': (payload) => {
          const res = runMutation(payload.mutation, {
            summary: payload.summary,
            era: payload.era,
            actor: payload.actor ?? 'external-host',
            recordLog: payload.recordLog,
          });
          return {
            mapId: res.document.meta.id,
            revision: revisionRef.current,
            changedLayers: res.changedLayers,
            affectedEntityIds: res.affectedEntityIds,
            logEntry: res.logEntry,
          };
        },

        'timeline:snapshot': (payload) => {
          const nextDoc = createSnapshot(docRef.current, payload);
          docRef.current = nextDoc;
          revisionRef.current += 1;
          undoManagerRef.current.push(nextDoc);
          syncUndoFlags();
          setDocument(nextDoc);
          setRevision(revisionRef.current);
          scheduleAutoSave(nextDoc);

          const active =
            nextDoc.timeline.snapshots.find(
              (s) => s.id === nextDoc.timeline.activeSnapshotId,
            ) ?? nextDoc.timeline.base;

          bridge.emit('timeline:changed', {
            mapId: nextDoc.meta.id,
            activeSnapshotId: active.id,
            label: active.label,
            era: active.era,
            snapshotCount: nextDoc.timeline.snapshots.length,
          });

          return {
            snapshotId: active.id,
            activeSnapshotId: active.id,
            snapshotCount: nextDoc.timeline.snapshots.length,
          };
        },

        'timeline:switch': (payload) => {
          const switched = switchSnapshot(docRef.current, payload.snapshotId);
          replaceDocumentState(switched.document, switched.scene, 'timeline', {
            resetUndo: false,
            fitViewport: false,
          });
          undoManagerRef.current.push(switched.document);
          syncUndoFlags();

          const active =
            switched.document.timeline.activeSnapshotId === 'base'
              ? switched.document.timeline.base
              : switched.document.timeline.snapshots.find(
                  (s) => s.id === switched.document.timeline.activeSnapshotId,
                ) ?? switched.document.timeline.base;

          bridge.emit('timeline:changed', {
            mapId: switched.document.meta.id,
            activeSnapshotId: active.id,
            label: active.label,
            era: active.era,
            snapshotCount: switched.document.timeline.snapshots.length,
          });

          return {
            activeSnapshotId: active.id,
            label: active.label,
            era: active.era,
          };
        },

        'timeline:list': () => {
          const tl = docRef.current.timeline;
          return {
            activeSnapshotId: tl.activeSnapshotId,
            base: pickSnapshotSummary(tl.base),
            snapshots: tl.snapshots.map(pickSnapshotSummary),
            eventLogCount: tl.eventLog.length,
          };
        },

        'overlay:setPins': (payload) => {
          const ns = payload.namespace;
          const prev = overlaysRef.current;
          const nextPins =
            payload.replace !== false
              ? payload.pins.map((p) => ({ ...p, namespace: ns }))
              : (() => {
                  const byId = new Map<string, TransientOverlayPin>();
                  for (const existing of prev[ns] ?? []) {
                    byId.set(existing.id, existing);
                  }
                  for (const incoming of payload.pins) {
                    byId.set(incoming.id, { ...incoming, namespace: ns });
                  }
                  return Array.from(byId.values());
                })();

          const nextMap = {
            ...prev,
            [ns]: nextPins,
          };
          overlaysRef.current = nextMap;
          setOverlaysByNamespace(nextMap);

          return {
            namespace: ns,
            count: nextPins.length,
          };
        },

        'overlay:clear': (payload) => {
          const clearedCount = clearOverlayNamespace(payload.namespace);
          return { clearedCount };
        },
      },
    });

    bridgeRef.current = bridge;

    return () => {
      bridge.destroy();
      bridgeRef.current = null;
    };
  }, [
    animateViewportTo,
    clearOverlayNamespace,
    focusEntity,
    replaceDocumentState,
    runMutation,
    scheduleAutoSave,
    setTheme,
    syncUndoFlags,
  ]);

  // Global keyboard shortcuts (disabled while typing inside form inputs)
  useEffect(() => {
    if (configRef.current.mode === 'embed') return;

    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const isEditable =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);

      // Global quick entity search & layers drawer shortcut: Ctrl+K / Cmd+K
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (typeof window !== 'undefined' && window.innerWidth < 768) {
          requestMobileSheetTab('layers');
        } else {
          openLayersSearch(true);
        }
        return;
      }

      if (e.key === 'Escape') {
        if (twoPointCalibration.active) {
          cancelTwoPointCalibration();
          return;
        }
        if (scalePopoverOpen) {
          setScalePopoverOpen(false);
          return;
        }
        if (aiCropMode) {
          cancelAiCropSelection();
          return;
        }
        if (aiExtractOpen) {
          setAiExtractOpen(false);
          return;
        }
        if (cityBlueprintModalState.open) {
          setCityBlueprintModalState((prev) => ({ ...prev, open: false }));
          return;
        }
        if (pendingSnapshotSwitch) {
          setPendingSnapshotSwitch(null);
          return;
        }
        if (importExportOpen) {
          setImportExportOpen(false);
          return;
        }
        if (pendingRegenerate) {
          setPendingRegenerate(null);
          return;
        }
        if (pendingBackdropReplace) {
          setPendingBackdropReplace(null);
          return;
        }
        if (layersSearchOpen) {
          setLayersSearchOpen(false);
          return;
        }
        if (generateDrawerOpen) {
          setGenerateDrawerOpen(false);
          return;
        }
        if (polygonDraftRef.current.length > 0) {
          setPolygonDraft([]);
          return;
        }
        if (geoDraftRef.current.length > 0) {
          setGeoDraft([]);
          return;
        }
        if (routeDraft) {
          setRouteDraft(null);
          return;
        }
        if (selection) {
          setSelection(null);
          return;
        }
        if (activeTool !== 'select') {
          setActiveToolState('select');
          return;
        }
        return;
      }

      if (isEditable) return;

      // Enter in realm polygon mode closes & commits draft polygon
      if (
        e.key === 'Enter' &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        modeRef.current === 'editor' &&
        activeTool === 'realm' &&
        toolSettingsRef.current.realmToolMode === 'polygon' &&
        polygonDraftRef.current.length >= 3
      ) {
        e.preventDefault();
        commitPolygonDraft();
        return;
      }

      // Enter in terrain river/lake draw mode commits draft river/lake
      if (
        e.key === 'Enter' &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        modeRef.current === 'editor' &&
        activeTool === 'terrain' &&
        ((toolSettingsRef.current.terrainBrushMode === 'river' &&
          geoDraftRef.current.length >= 2) ||
          (toolSettingsRef.current.terrainBrushMode === 'lake' &&
            geoDraftRef.current.length >= 3))
      ) {
        e.preventDefault();
        commitGeoDraft();
        return;
      }

      // Undo / Redo
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        if (modeRef.current !== 'editor') return;
        e.preventDefault();
        if (e.shiftKey) {
          redo();
        } else {
          undo();
        }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
        if (modeRef.current !== 'editor') return;
        e.preventDefault();
        redo();
        return;
      }

      // Tab: toggle zen canvas mode ONLY when no modal/dialog is open and focus is not on an interactive control
      if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const domDoc = typeof window !== 'undefined' ? window.document : undefined;
        const hasOpenModal =
          importExportOpen ||
          aiExtractOpen ||
          cityBlueprintModalState.open ||
          pendingRegenerate !== null ||
          pendingSnapshotSwitch !== null ||
          pendingBackdropReplace !== null ||
          scalePopoverOpen ||
          Boolean(
            domDoc?.querySelector(
              '[role="dialog"], [role="alertdialog"], [aria-modal="true"]',
            ),
          );
        const activeEl = (domDoc?.activeElement as HTMLElement | null) ?? null;
        const isInteractiveTarget = (el: HTMLElement | null): boolean => {
          if (!el) return false;
          const tag = el.tagName;
          if (
            tag === 'INPUT' ||
            tag === 'TEXTAREA' ||
            tag === 'SELECT' ||
            tag === 'BUTTON' ||
            tag === 'A' ||
            el.isContentEditable
          ) {
            return true;
          }
          if (el.hasAttribute('tabindex') && el.getAttribute('tabindex') !== '-1') {
            return true;
          }
          return Boolean(
            el.closest(
              'button, a, input, textarea, select, [tabindex]:not([tabindex="-1"]), [role="dialog"], [role="alertdialog"], [aria-modal="true"]',
            ),
          );
        };
        if (
          hasOpenModal ||
          isInteractiveTarget(target) ||
          isInteractiveTarget(activeEl)
        ) {
          return;
        }
        e.preventDefault();
        setPanelsHidden((prev) => !prev);
        return;
      }

      // Backspace in realm polygon mode pops the last vertex
      if (
        e.key === 'Backspace' &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        modeRef.current === 'editor' &&
        activeTool === 'realm' &&
        toolSettingsRef.current.realmToolMode === 'polygon' &&
        polygonDraftRef.current.length > 0
      ) {
        e.preventDefault();
        popPolygonDraftPoint();
        return;
      }

      // Backspace in terrain river/lake mode pops the last drawn point
      if (
        e.key === 'Backspace' &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        modeRef.current === 'editor' &&
        activeTool === 'terrain' &&
        (toolSettingsRef.current.terrainBrushMode === 'river' ||
          toolSettingsRef.current.terrainBrushMode === 'lake') &&
        geoDraftRef.current.length > 0
      ) {
        e.preventDefault();
        popGeoDraftPoint();
        return;
      }

      // Backspace (outside editable inputs & modals): return to parent atlas node
      if (
        e.key === 'Backspace' &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !aiExtractOpen &&
        !cityBlueprintModalState.open &&
        !importExportOpen &&
        !pendingRegenerate &&
        !pendingBackdropReplace &&
        !pendingSnapshotSwitch
      ) {
        const curStub = atlasManifestRef.current.nodes[activeNodeIdRef.current];
        if (curStub?.parentNodeId) {
          e.preventDefault();
          navigateToParentNode();
          return;
        }
      }

      if (e.ctrlKey || e.metaKey || e.altKey) return;

      // Single-key tool shortcuts in editor mode
      if (modeRef.current === 'editor') {
        switch (e.key.toLowerCase()) {
          case 'v':
            setActiveTool('select');
            return;
          case 'p':
            setActiveTool('settlement');
            return;
          case 'l':
            setActiveTool('route');
            return;
          case 't':
            setActiveTool('annotation');
            return;
          case 'b':
            setActiveTool('terrain');
            return;
          case 'r':
            setActiveTool('realm');
            return;
        }
      }

      // Fit full map with 0
      if (e.key === '0') {
        fitToScreen(true);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activeTool,
    aiCropMode,
    aiExtractOpen,
    cancelAiCropSelection,
    cancelTwoPointCalibration,
    cityBlueprintModalState.open,
    commitGeoDraft,
    commitPolygonDraft,
    fitToScreen,
    generateDrawerOpen,
    importExportOpen,
    layersSearchOpen,
    navigateToParentNode,
    openLayersSearch,
    pendingBackdropReplace,
    pendingRegenerate,
    pendingSnapshotSwitch,
    popGeoDraftPoint,
    popPolygonDraftPoint,
    redo,
    requestMobileSheetTab,
    routeDraft,
    scalePopoverOpen,
    selection,
    setActiveTool,
    twoPointCalibration.active,
    undo,
  ]);

  // Clean up timers, animation frames & GPU bitmap caches on unmount
  useEffect(() => {
    const cache = tileCacheRef.current;
    return () => {
      if (aiAutoAbortRef.current) {
        aiAutoRunIdRef.current += 1;
        aiAutoAbortRef.current.abort();
        aiAutoAbortRef.current = null;
        aiAutoRunningRef.current = false;
      }
      if (aiGeoAbortRef.current) {
        aiGeoRunIdRef.current += 1;
        aiGeoAbortRef.current.abort();
        aiGeoAbortRef.current = null;
        aiGeoRunningRef.current = false;
      }
      cancelViewportAnimation();
      if (saveTimerRef.current !== null) clearTimeout(saveTimerRef.current);
      if (toastTimerRef.current !== null) clearTimeout(toastTimerRef.current);
      if (
        backdropRepaintRafRef.current !== null &&
        typeof cancelAnimationFrame === 'function'
      ) {
        cancelAnimationFrame(backdropRepaintRafRef.current);
        backdropRepaintRafRef.current = null;
      }
      liveBackdropSourceRef.current = null;
      liveBackdropHashRef.current = null;
      closeCanvasSource(backdropOverviewRef.current);
      backdropOverviewRef.current = null;
      cache.clear();
    };
  }, [cancelViewportAnimation]);

  // Refresh drafts list whenever modal opens
  useEffect(() => {
    if (importExportOpen) {
      void refreshSavedDrafts();
    }
  }, [importExportOpen, refreshSavedDrafts]);

  const isEmbed = mode === 'embed';
  const isReadOnly = mode !== 'editor';

  return {
    document,
    scene,
    theme,
    revision,
    hasManualEdits,
    atlasManifest,
    activeNodeId,
    activeParentSettlementName,
    atlasBreadcrumb,
    materializedNodes,
    nodesById,
    getNodeDocument,
    getChildNodeForEntity,
    createAndEnterChildNode,
    enterChildNode,
    navigateToAtlasNode,
    navigateToParentNode,
    rerollStreetLayout,
    rerollChildCityNode,
    rebuildCurrentCityFromWorldbook,
    cityBlueprintModalState,
    openCityBlueprintModal,
    closeCityBlueprintModal,
    generateCityFromBlueprint,
    addCustomCityFloor,
    smartCompleteRoadNetwork,
    rebuildRoadNetworkFromTerrain,
    populateEraSettlements,
    scalePopoverOpen,
    openScalePopover,
    closeScalePopover,
    toggleScalePopover,
    twoPointCalibration,
    startTwoPointCalibration,
    pickTwoPointCalibrationPoint,
    resetTwoPointCalibrationPoints,
    cancelTwoPointCalibration,
    applyScaleUpdate,
    createNewProvince,
    eraPreset,
    setEraPreset,
    activeBackdrop,
    backdropImportState,
    backdropOverviewImage,
    backdropLiveImage,
    backdropVersion,
    resolveBackdropTileImage,
    peekBackdropTileImage,
    pinVisibleBackdropTiles,
    loadBackdropHighResImage,
    importBackdropImage,
    pendingBackdropReplace,
    requestReplaceCityBackdrop,
    confirmBackdropReplace,
    cancelBackdropReplace,
    updateBackdropConfig,
    removeBackdropImage,
    switchToTracingOverlay,
    polygonDraft,
    appendPolygonDraftPoint,
    popPolygonDraftPoint,
    clearPolygonDraft,
    commitPolygonDraft,
    geoDraft,
    appendGeoDraftPoint,
    popGeoDraftPoint,
    clearGeoDraft,
    commitGeoDraft,
    runMagicWandAtPoint,
    mountedWorldbook,
    mountWorldbookFile,
    mountWorldbookText,
    clearMountedWorldbook,
    applyMountedWorldbookToWorld,
    aiExtractOpen,
    openAiExtract,
    closeAiExtract,
    aiCropMode,
    aiCropRect,
    startAiCropSelection,
    completeAiCropSelection,
    cancelAiCropSelection,
    clearAiCropRect,
    applyAiExtractPayload,
    aiAutoState,
    aiAutoChunkLogs,
    startAutoAiExtraction,
    stopAutoAiExtraction,
    setAiAutoMode,
    setAiAutoKnownPlaces,
    clearAiAutoSummary,
    aiGeoState,
    startAutoAiGeographyExtraction,
    stopAutoAiGeographyExtraction,
    clearAiGeoStatus,
    backdropAiHintDismissed,
    dismissBackdropAiHint,
    zLayers,
    activeZLayerId,
    activeZLayer,
    enableZLayer,
    setActiveZLayer,
    onionSkin,
    toggleOnionSkin,
    setOnionSkinOpacity,
    upsertActiveZLayerAnnotation,
    removeActiveZLayerAnnotation,
    upsertActiveZLayerSettlement,
    removeActiveZLayerSettlement,
    upsertActiveZLayerRoute,
    removeActiveZLayerRoute,
    mode,
    isEmbed,
    isReadOnly,
    controls: configRef.current.controls,
    leftPanelOpen: generateDrawerOpen,
    setLeftPanelOpen: setGenerateDrawerOpenSafe,
    leftPanelTab,
    setLeftPanelTab,
    generateDrawerOpen,
    setGenerateDrawerOpen: setGenerateDrawerOpenSafe,
    layersSearchOpen,
    setLayersSearchOpen,
    layersSearchFocusToken,
    openLayersSearch,
    mobileSheetRequest,
    requestMobileSheetTab,
    panelsHidden,
    setPanelsHidden,
    togglePanelsHidden,
    setMode,
    importExportOpen,
    importExportTab,
    openImportExport,
    closeImportExport,
    saveState,
    savedDrafts,
    refreshSavedDrafts,
    loadSavedDraft,
    deleteSavedDraft,
    exportProjectFile,
    exportBaseMapFile,
    exportZipArchive,
    exportLightweightSyncBundle,
    exportLightweightWorldLoomBundle,
    estimateAtlasExportSizes,
    importProjectFileViaPicker,
    importProjectFileBlob,
    generateLocationBriefing,
    viewport,
    setViewportDirect,
    handleViewportResize,
    zoomByFactor,
    zoomToScale,
    fitToScreen,
    focusEntity,
    activeTool,
    setActiveTool,
    toolSettings,
    updateToolSettings,
    touchBrushHintDismissed,
    dismissTouchBrushHint,
    routeDraft,
    setRouteDraft,
    selection,
    setSelection: setSelectionSafe,
    hoveredEntityId,
    setHoveredEntityId,
    highlightedEntityIds,
    highlightColors,
    clearHighlights,
    overlaysByNamespace,
    allOverlays,
    clearOverlayNamespace,
    runMutation,
    recomputeTerrainHydrology,
    beginBrushStroke,
    applyBrushStep,
    endBrushStroke,
    canUndo,
    canRedo,
    undo,
    redo,
    setTheme,
    toggleLayerVisibility,
    hasUnsavedSnapshotChanges,
    timelinePlaying,
    setTimelinePlaying,
    toggleTimelinePlayback,
    createTimelineSnapshot,
    switchTimelineSnapshot,
    requestSwitchTimelineSnapshot,
    updateTimelineSnapshot,
    deleteTimelineSnapshot,
    pendingSnapshotSwitch,
    resolveSnapshotSwitchOverwrite,
    resolveSnapshotSwitchSaveAsNew,
    resolveSnapshotSwitchDiscard,
    cancelSnapshotSwitch,
    requestRegenerate,
    requestRandomWorld,
    pendingRegenerate,
    confirmRegenerate,
    cancelRegenerate,
    notifyMapClick,
    toast,
    showToast,
    dismissToast,
    hostLockedOrigin,
  };
}

export { REALM_COLOR_PALETTE };
