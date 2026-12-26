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
  createLightweightSyncBundle,
  createTileImageCache,
  downloadTextFile,
  estimateExportSizes,
  exportWorldMapZip,
  extractMagicWandPolygonFromImage,
  importWorldMapFile,
  sanitizeDownloadFilename,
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
  REALM_COLOR_PALETTE,
  STREET_LAYOUT_EXTENSION_KEY,
  STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY,
  applyMutation,
  buildRenderScene,
  createAtlasManifest,
  createSnapshot,
  createUndoManager,
  deepClone,
  deleteSnapshot,
  exportAtlasNodesToBaseMaps,
  findEntityBounds,
  generateDocument,
  getNodeBreadcrumb,
  hasUnsavedChangesComparedToActiveSnapshot,
  listMaterializedNodes,
  switchSnapshot,
  updateSnapshot,
  type UndoRedoManager,
} from '../engine';
import {
  applyUrlLayerVisibility,
  parseUrlLaunchOptions,
  type HostBridge,
} from '../integration';
import {
  computeDynamicMaxZoom,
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
  CUSTOM_GEOGRAPHY_EXTENSION_KEY,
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
  type CityStackMode,
  type CityTierSpec,
  type CreateSnapshotInput,
  type CustomGeographyExtension,
  type EraPresetId,
  type GeneratorParams,
  type HitTestResult,
  type LayerId,
  type LayerToggleId,
  type LayerVisibility,
  type MapDocumentV1,
  type MapNodeParentAnchorRef,
  type MapNodeStub,
  type MapScaleKind,
  type MapSummary,
  type MutationResult,
  type OnionSkinConfig,
  type OptionalLayerId,
  type RenderScene,
  type RoadDensityTier,
  type RouteEntity,
  type ScaleUpdateMutation,
  type SettlementEntity,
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
import { getThemeTokens } from '../themes';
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

import {
  OPTIONAL_LAYER_DEFAULTS,
  TIMELINE_PLAYBACK_INTERVAL_MS,
  buildLocalFloorLandmarkBriefing,
  buildRegularPolygonRing,
  closeCanvasSource,
  collectOtherOverworldSettlementNames,
  computeProvinceFallbackBounds,
  computeSceneFitViewport,
  createInitialStudioBundle,
  decodeBlobToCanvasSource,
  decodeUrlToCanvasSource,
  ensureDocZLayers,
  findEntityLayerInDoc,
  generateRandomSeed,
  getSnapshotById,
  hasDocumentManualEdits,
  inferMetersPerUnitFromScale,
  persistTouchBrushHintDismissed,
  prefersReducedMotion,
  readTouchBrushHintDismissed,
  removeStreetLandmarkByEntityId,
  resolveActiveBackdrop,
  resolveActiveZLayer,
  resolveEntityObject,
  resolveParentSettlementNameForNode,
  resolveSmartOnionSkinTargetId,
  syncStreetLandmarkWithSettlement,
} from './studioHelpers';
import { useAtlasPersistence, useBackdropAndAi, useCityAndWorldbook, useHostBridgeSync, useStudioShortcuts, type AtlasPersistenceOps } from './hooks';
export { buildCityBlueprintFromWorldbookQuery } from '../adapters/worldbookCityMapper';
export { collectOtherOverworldSettlementNames, generateRandomSeed, hasDocumentManualEdits };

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
    options?: { mode?: BackdropImportMode; autoSwitchTracing?: boolean },
  ) => Promise<void>;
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
  const [toast, setToast] = useState<StudioToast | null>(null);
  const [hostLockedOrigin, setHostLockedOrigin] = useState<string | null>(null);
  const [canUndo, setCanUndo] = useState<boolean>(false);
  const [canRedo, setCanRedo] = useState<boolean>(false);

  // Synchronous mirrors so burst postMessage commands & rapid pointer events never read stale closures
  const docRef = useRef<MapDocumentV1>(initialBundle.document);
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
  const saveSeqRef = useRef<number>(0);
  const dirtyNodeIdsRef = useRef<Set<string>>(new Set());
  const draftLoadSeqRef = useRef<number>(0);
  const brushEventSeqRef = useRef<number>(0);
  const isMountedRef = useRef<boolean>(true);
  const saveStateRef = useRef<SaveIndicatorState>('idle');
  saveStateRef.current = saveState;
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

  const hasManualEdits = useMemo(
    () =>
      hasDocumentManualEdits(document, {
        nodesById,
        manifest: atlasManifest,
      }),
    [atlasManifest, document, nodesById],
  );
  const hasUnsavedSnapshotChanges = useMemo(
    () => hasUnsavedChangesComparedToActiveSnapshot(document),
    [document],
  );

  const showToast = useCallback(
    (message: string, tone: StudioToast['tone'] = 'info') => {
      toastCounterRef.current += 1;
      const id = toastCounterRef.current;
      setToast({ id, message, tone });
      if (toastTimerRef.current !== null) {
        clearTimeout(toastTimerRef.current);
      }
      toastTimerRef.current = setTimeout(() => {
        setToast((prev) => (prev && prev.id === id ? null : prev));
      }, 3400);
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
      const zIdsChanged =
        nextZIds !== curStub.zLayerIds &&
        (!nextZIds ||
          !curStub.zLayerIds ||
          nextZIds.length !== curStub.zLayerIds.length ||
          nextZIds.some((id, idx) => id !== curStub.zLayerIds![idx]));
      const nextMetersPerUnit = inferMetersPerUnitFromScale(
        docToSync.coordinateSystem.scale,
      );
      const titleChanged = curStub.title !== docToSync.meta.title;
      const scaleChanged = Math.abs(curStub.metersPerUnit - nextMetersPerUnit) > 1e-6;
      const rootTitleChanged =
        curNodeId === curManifest.rootNodeId && curManifest.title !== docToSync.meta.title;
      if (titleChanged || scaleChanged || rootTitleChanged || zIdsChanged) {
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

  const atlasOpsRef = useRef<AtlasPersistenceOps | null>(null);
  const {
    scheduleAutoSave,
    refreshSavedDrafts,
    loadSavedDraft,
    deleteSavedDraft,
  } = useAtlasPersistence({
    getIdbAdapter,
    syncActiveDocIntoAtlas,
    showToast,
    atlasOpsRef,
    modeRef,
    configRef,
    docRef,
    nodesByIdRef,
    atlasManifestRef,
    activeNodeIdRef,
    hasUserActedRef,
    isMountedRef,
    saveTimerRef,
    saveSeqRef,
    saveStateRef,
    dirtyNodeIdsRef,
    draftLoadSeqRef,
    setSaveState,
    setSavedDrafts,
    setImportExportOpen,
  });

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

        if (seq !== backdropHydrateSeqRef.current) {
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
              if (!isMountedRef.current) {
                closeCanvasSource(drawable);
                return;
              }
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
      viewportRef.current = next;
      setViewport(next);
      if (emitEvent && bridgeRef.current) {
        const state = viewportTransformToState(next);
        bridgeRef.current.emit('viewport:change', {
          center: state.center,
          zoom: state.zoom,
          visibleBounds: getVisibleWorldBounds(next),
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
      const next = zoomAtPoint(vp, focal, factor, 0.35, maxZoom);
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
      const factor = targetScale / Math.max(0.01, vp.scale);
      const next = zoomAtPoint(vp, focal, factor, 0.35, maxZoom);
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
        dirty: hasDocumentManualEdits(nextDoc),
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
      brushEventSeqRef.current += 1;
      finalDoc.timeline.eventLog.push({
        id: `evt_brush_${Date.now().toString(36)}_${brushEventSeqRef.current}`,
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

  const validateSelectionForDoc = useCallback((targetDoc: MapDocumentV1) => {
    setSelection((prev) => {
      if (!prev) return null;
      if (prev.layer === 'overlays') return prev;
      if (prev.layer === 'provinces') {
        return (targetDoc.layers.provinces ?? []).some((p) => p.id === prev.entityId)
          ? prev
          : null;
      }
      if (prev.layer === 'routes' && prev.entityId.startsWith('monumental:')) return prev;
      return resolveEntityObject(targetDoc, prev.layer, prev.entityId) ? prev : null;
    });
  }, []);

  const undo = useCallback(() => {
    if (aiAutoRunningRef.current) {
      showToast('AI 全自动识图进行中，请先点击「停止并保留」后再撤销', 'warning');
      return;
    }
    setTimelinePlaying(false);
    const prevDoc = undoManagerRef.current.undo();
    if (!prevDoc) return;
    const rebuilt = buildRenderScene(prevDoc);
    docRef.current = prevDoc;
    sceneRef.current = rebuilt;
    revisionRef.current += 1;
    setDocument(prevDoc);
    setScene(rebuilt);
    setRevision(revisionRef.current);
    setRouteDraft(null);
    setPolygonDraft([]);
    setGeoDraft([]);
    validateSelectionForDoc(prevDoc);
    syncUndoFlags();
    syncRealmBrushDefault(prevDoc);
    hydrateBackdropForDoc(prevDoc);
    scheduleAutoSave(prevDoc);
    showToast('已撤销上一步编辑', 'info');
  }, [hydrateBackdropForDoc, scheduleAutoSave, showToast, syncRealmBrushDefault, syncUndoFlags, validateSelectionForDoc]);

  const redo = useCallback(() => {
    if (aiAutoRunningRef.current) {
      showToast('AI 全自动识图进行中，请先点击「停止并保留」后再重做', 'warning');
      return;
    }
    setTimelinePlaying(false);
    const nextDoc = undoManagerRef.current.redo();
    if (!nextDoc) return;
    const rebuilt = buildRenderScene(nextDoc);
    docRef.current = nextDoc;
    sceneRef.current = rebuilt;
    revisionRef.current += 1;
    setDocument(nextDoc);
    setScene(rebuilt);
    setRevision(revisionRef.current);
    setRouteDraft(null);
    setPolygonDraft([]);
    setGeoDraft([]);
    validateSelectionForDoc(nextDoc);
    syncUndoFlags();
    syncRealmBrushDefault(nextDoc);
    hydrateBackdropForDoc(nextDoc);
    scheduleAutoSave(nextDoc);
    showToast('已重做编辑', 'info');
  }, [hydrateBackdropForDoc, scheduleAutoSave, showToast, syncRealmBrushDefault, syncUndoFlags, validateSelectionForDoc]);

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

  const {
    importBackdropImage,
    updateBackdropConfig,
    removeBackdropImage,
    openAiExtract,
    closeAiExtract,
    startAiCropSelection,
    completeAiCropSelection,
    cancelAiCropSelection,
    clearAiCropRect,
    applyAiExtractPayload,
    dismissBackdropAiHint,
    setAiAutoMode,
    setAiAutoKnownPlaces,
    clearAiAutoSummary,
    stopAutoAiExtraction,
    startAutoAiExtraction,
    clearAiGeoStatus,
    stopAutoAiGeographyExtraction,
    startAutoAiGeographyExtraction,
  } = useBackdropAndAi({
    activeNodeIdRef,
    aiAutoAbortRef,
    aiAutoRunIdRef,
    aiAutoRunningRef,
    aiAutoStateRef,
    aiGeoAbortRef,
    aiGeoRunIdRef,
    aiGeoRunningRef,
    bridgeRef,
    docRef,
    hasUserActedRef,
    highlightColorsRef,
    highlightsRef,
    liveBackdropHashRef,
    liveBackdropSeqRef,
    liveBackdropSourceRef,
    mountedWorldbookRef,
    nodesByIdRef,
    revisionRef,
    sceneRef,
    undoManagerRef,
    viewportRef,
    animateViewportTo,
    clearLiveBackdropReference,
    getIdbAdapter,
    loadBackdropHighResImage,
    runMutation,
    scheduleAutoSave,
    setBackdropOverviewSafely,
    showToast,
    syncRealmBrushDefault,
    syncUndoFlags,
    setAiAutoChunkLogs,
    setAiAutoState,
    setAiCropMode,
    setAiCropRect,
    setAiExtractOpen,
    setAiGeoState,
    setBackdropAiHintDismissed,
    setBackdropImportState,
    setBackdropLiveImage,
    setBackdropVersion,
    setDocument,
    setGeoDraft,
    setHighlightColors,
    setHighlightedEntityIds,
    setNodesById,
    setPolygonDraft,
    setRevision,
    setRouteDraft,
    setScene,
    setSelection,
    setTimelinePlaying,
  });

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
    ): { id: string; name: string; isProvince: boolean } | null => {
      if (ring.length < 3) return null;
      const curDoc = docRef.current;
      const settings = toolSettingsRef.current;
      const subtractOthers = settings.realmSubtractOthers;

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
    [runMutation],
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
      const wandNodeId = activeNodeIdRef.current;
      const wandLayerId = curLayer.id;
      const wandBackdropHash = curBd.hash;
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

      if (
        activeNodeIdRef.current !== wandNodeId ||
        resolveActiveZLayer(docRef.current).id !== wandLayerId ||
        resolveActiveBackdrop(docRef.current, resolveActiveZLayer(docRef.current))?.hash !== wandBackdropHash
      ) {
        releaseTemp();
        return false;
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
        const committed = commitRingToActiveTerritory(res.ring, '魔棒吸色圈地');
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

  // Smart road, worldbook & scale calibration provided by `useCityAndWorldbook` hook below

  // AI extraction & geography actions provided by `useBackdropAndAi` hook above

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
      hydrateBackdropForDoc(nextDoc);
      scheduleAutoSave(nextDoc);
      showToast(`已开启并切换至「${targetLayer.label}」层`, 'success');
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
      hydrateBackdropForDoc(nextDoc);
      scheduleAutoSave(nextDoc);
    },
    [hydrateBackdropForDoc, scheduleAutoSave],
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

  const {
    smartCompleteRoadNetwork,
    rebuildRoadNetworkFromTerrain,
    populateEraSettlements,
    mountWorldbookText,
    mountWorldbookFile,
    clearMountedWorldbook,
    applyMountedWorldbookToWorld,
    openScalePopover,
    closeScalePopover,
    toggleScalePopover,
    startTwoPointCalibration,
    pickTwoPointCalibrationPoint,
    resetTwoPointCalibrationPoints,
    cancelTwoPointCalibration,
    applyScaleUpdate,
    resetAtlasToSingleDoc,
    replaceAtlasState,
    getNodeDocument,
    getChildNodeForEntity,
    navigateToAtlasNode,
    enterChildNode,
    navigateToParentNode,
    createAndEnterChildNode,
    rerollStreetLayout,
    rerollChildCityNode,
    rebuildCurrentCityFromWorldbook,
    openCityBlueprintModal,
    closeCityBlueprintModal,
    generateCityFromBlueprint,
  } = useCityAndWorldbook({
    activeNodeId,
    atlasManifest,
    cityBlueprintModalState,
    mode,
    selection,
    activeNodeIdRef,
    aiAutoAbortRef,
    aiAutoRunIdRef,
    aiAutoRunningRef,
    aiGeoAbortRef,
    aiGeoRunIdRef,
    aiGeoRunningRef,
    atlasManifestRef,
    bridgeRef,
    dirtyNodeIdsRef,
    docRef,
    hasUserActedRef,
    liveBackdropHashRef,
    liveBackdropSeqRef,
    liveBackdropSourceRef,
    mountedWorldbookRef,
    nodesByIdRef,
    revisionRef,
    sceneRef,
    toolSettingsRef,
    undoManagerRef,
    undoManagersByNodeRef,
    viewportRef,
    animateViewportTo,
    clearLiveBackdropReference,
    getIdbAdapter,
    hydrateBackdropForDoc,
    replaceDocumentState,
    runMutation,
    scheduleAutoSave,
    setBackdropOverviewSafely,
    showToast,
    syncRealmBrushDefault,
    syncUndoFlags,
    setActiveNodeId,
    setAiAutoState,
    setAiCropMode,
    setAiCropRect,
    setAiGeoState,
    setAtlasManifest,
    setBackdropImportState,
    setBackdropLiveImage,
    setBackdropVersion,
    setCityBlueprintModalState,
    setDocument,
    setGeoDraft,
    setMountedWorldbook,
    setNodesById,
    setPolygonDraft,
    setRevision,
    setRouteDraft,
    setScalePopoverOpen,
    setScene,
    setSelection,
    setTimelinePlaying,
    setTwoPointCalibration,
  });
  atlasOpsRef.current = {
    replaceAtlasState,
    resetAtlasToSingleDoc,
    replaceDocumentState,
  };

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
      if (aiGeoAbortRef.current) {
        aiGeoRunIdRef.current += 1;
        aiGeoAbortRef.current.abort();
        aiGeoAbortRef.current = null;
        aiGeoRunningRef.current = false;
        setAiGeoState((prev) => ({ ...prev, running: false, statusMessage: null }));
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
      if (
        hasDocumentManualEdits(docRef.current, {
          nodesById: nodesByIdRef.current,
          manifest: atlasManifestRef.current,
        })
      ) {
        setPendingRegenerate({
          seed,
          params: { ...params },
          description:
            description ??
            '当前地图包含手动编辑、时间线快照或自定义标注，重新生成将覆盖这些修改。建议先导出 .worldmap.json 备份。',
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

  const setActiveTool = useCallback((tool: StudioTool) => {
    setActiveToolState(tool);
    setRouteDraft(null);
    if (tool !== 'realm') {
      setPolygonDraft([]);
    }
    if (tool !== 'terrain') {
      setGeoDraft([]);
    }
  }, []);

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
      setAiExtractOpen(false);
      setCityBlueprintModalState((prev) => ({ ...prev, open: false }));
      setImportExportOpen(false);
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

  // Drafts CRUD provided by live-wired `useAtlasPersistence` hook above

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
          const manifest = createAtlasManifest(rootDoc, {
            worldKey: baseDocs[0].worldKey ?? 'main',
          });
          const nodeMap: Record<string, MapDocumentV1> = {
            [manifest.rootNodeId]: rootDoc,
          };
          for (let i = 1; i < docs.length; i++) {
            const nid = `node_${i}`;
            nodeMap[nid] = docs[i];
            manifest.nodes[nid] = {
              nodeId: nid,
              worldKey: baseDocs[i].worldKey ?? `main::${nid}`,
              title: docs[i].meta.title,
              parentNodeId: manifest.rootNodeId,
              scaleKind: docs[i].scaleKind ?? 'settlement',
              metersPerUnit: inferMetersPerUnitFromScale(docs[i].coordinateSystem.scale),
              seed: docs[i].generator.seed,
              generatorId: docs[i].scaleKind === 'interior' ? 'interior-floorplan' : 'child-skeleton',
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
          setSelection({ layer: 'overlays', entityId: pin.id });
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
          setSelection({ layer: 'provinces', entityId: prov.id });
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
          setSelection({ layer: matchedLayer as SelectableLayer, entityId: hit.entityId });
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

      setSelection(null);
      bridgeRef.current?.emit('canvas:click', {
        canvasPoint: hit.worldPoint,
        terrainInfo: hit.terrainInfo,
      });
    },
    [],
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

  // Complete 16-command / 9-event Host Bridge wiring (extracted hook)
  useHostBridgeSync({
    configRef,
    bridgeRef,
    docRef,
    sceneRef,
    revisionRef,
    viewportRef,
    overlaysRef,
    highlightsRef,
    highlightColorsRef,
    undoManagerRef,
    hasUserActedRef,
    setHostLockedOrigin,
    setDocument,
    setRevision,
    setHighlightedEntityIds,
    setHighlightColors,
    setOverlaysByNamespace,
    animateViewportTo,
    clearOverlayNamespace,
    focusEntity,
    replaceDocumentState,
    resetAtlasToSingleDoc,
    runMutation,
    scheduleAutoSave,
    setTheme,
    syncUndoFlags,
  });

  // Modal-safe global keyboard shortcuts (extracted hook)
  useStudioShortcuts({
    configRef,
    modeRef,
    atlasManifestRef,
    activeNodeIdRef,
    toolSettingsRef,
    polygonDraftRef,
    geoDraftRef,
    activeTool,
    aiCropMode,
    aiExtractOpen,
    cityBlueprintModalState,
    generateDrawerOpen,
    importExportOpen,
    layersSearchOpen,
    pendingRegenerate,
    pendingSnapshotSwitch,
    routeDraft,
    scalePopoverOpen,
    selection,
    twoPointCalibrationActive: twoPointCalibration.active,
    setAiExtractOpen,
    setCityBlueprintModalState,
    setGenerateDrawerOpen,
    setGeoDraft,
    setImportExportOpen,
    setLayersSearchOpen,
    setPanelsHidden,
    setPendingRegenerate,
    setPendingSnapshotSwitch,
    setPolygonDraft,
    setRouteDraft,
    setScalePopoverOpen,
    setSelection,
    setActiveToolState,
    cancelAiCropSelection,
    cancelTwoPointCalibration,
    commitGeoDraft,
    commitPolygonDraft,
    fitToScreen,
    navigateToParentNode,
    openLayersSearch,
    popGeoDraftPoint,
    popPolygonDraftPoint,
    redo,
    requestMobileSheetTab,
    setActiveTool,
    undo,
  });

  // Clean up timers, animation frames & GPU bitmap caches on unmount
  useEffect(() => {
    const cache = tileCacheRef.current;
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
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
    setLeftPanelOpen: setGenerateDrawerOpen,
    leftPanelTab,
    setLeftPanelTab,
    generateDrawerOpen,
    setGenerateDrawerOpen,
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
    setSelection,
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
