import type {GeoItem} from '../../engine/atlas/features';
import type {PlanCommand, PlanResponse,AviationCommand,AviationResponse} from '../../schema';
/**
 * World Map Studio — Public `UseMapStudioReturn` Contract & Internal Stable Core Context
 *
 * `StudioCore` holds strictly referentially-stable refs, React state dispatchers,
 * and zero-churn callbacks so domain hooks keep 100% identical memoization & effect
 * semantics to the pre-split monolithic `useMapStudio.ts`.
 */

import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import type {
  AiAutoExtractionMode,
  AiExtractMergePlan,
  AiMapExtractPayload,
  AiVisionProviderConfig,
  ImportFileLike,
  ImportableWorldMapFile,
  IndexedDbStorageAdapter,
  LocalFileStorageAdapter,
  RunAutoAiMapExtractionSummary,
  TileImageCache,
  WorldbookGeoIndex,
} from '../../adapters';
import type { UndoRedoManager } from '../../engine';
import type { HostBridge } from '../../integration';
import type {
  AnnotationEntity,
  AppMode,
  ApplyMutationOptions,
  AtlasManifest,
  BBox,
  BackdropImageConfig,
  CityBlueprintSpec,
  CreateSnapshotInput,
  EraPresetId,
  GeneratorParams,
  HitTestResult,
  LayerToggleId,
  MapDocumentV1,
  MapNodeParentAnchorRef,
  MapNodeStub,
  MapScaleKind,
  MapSummary,
  MutationResult,
  OnionSkinConfig,
  RenderScene,
  RoadDensityTier,
  RouteEntity,
  ScaleUpdateMutation,
  SettlementEntity,
  ThemeId,
  ThemeTokens,
  TransientOverlayPin,
  Vec2,
  ViewportTransform,
  WorldMutation,
  ZLayer,
  ZLayerKind,
} from '../../schema';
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
  PersistenceErrorKind,
  RouteDraftState,
  SaveIndicatorState,
  StudioRuntimeConfig,
  StudioToast,
  StudioToastAction,
  StudioTool,
  ToolSettings,
  TwoPointCalibrationState,
} from '../types';

export interface UseMapStudioReturn {
  editAtlasFeature: (item:GeoItem,points:Vec2[])=>void;
  cutAtlasFeature: (item:GeoItem,edge:number)=>string;
  syncAtlasParent: ()=>string;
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
  rebuildWorld: (seed: string, image?: File, hydrologyModel?: GeneratorParams['hydrologyModel']) => Promise<boolean>;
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
  saveErrorKind: PersistenceErrorKind | null;
  cleanOrphanBackdropCache: () => Promise<{ freedCount: number; saved: boolean }>;
  savedDrafts: MapSummary[];
  refreshSavedDrafts: () => Promise<void>;
  loadSavedDraft: (id: string) => Promise<void>;
  deleteSavedDraft: (id: string) => Promise<void>;
  exportProjectFile: () => Promise<void>;
  exportBaseMapFile: () => void;
  planCity: (payload: PlanCommand) => PlanResponse;
  planAviation: (payload:AviationCommand)=>AviationResponse;
  exportZipArchive: (mode?:'personal'|'share') => Promise<void>;
  exportLightweightSyncBundle: (selectedNodeIds?: string[]) => Promise<void>;
  exportLightweightWorldLoomBundle: (selectedNodeIds?: string[]) => Promise<void>;
  estimateAtlasExportSizes: (selectedNodeIds?: string[]) => Promise<{
    zipBytes: number;
    lightweightJsonBytes: number;
    nodeCount: number;
    assetCount: number;
  }>;
  importProjectFileViaPicker: () => Promise<{
    ok: boolean;
    error?: string;
    warnings?: string[];
  }>;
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
  toggleCityProjection: () => void;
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
  showToast: (
    message: string,
    tone?: StudioToast['tone'],
    options?: { action?: StudioToastAction; durationMs?: number },
  ) => void;
  dismissToast: () => void;
  hostLockedOrigin: string | null;
}

export interface StudioCore {
  // Stable React state dispatchers
  setDocument: Dispatch<SetStateAction<MapDocumentV1>>;
  setScene: Dispatch<SetStateAction<RenderScene>>;
  setRevision: Dispatch<SetStateAction<number>>;
  setModeState: Dispatch<SetStateAction<AppMode>>;
  setAtlasManifest: Dispatch<SetStateAction<AtlasManifest>>;
  setNodesById: Dispatch<SetStateAction<Record<string, MapDocumentV1>>>;
  setActiveNodeId: Dispatch<SetStateAction<string>>;
  setBackdropImportState: Dispatch<SetStateAction<BackdropImportState>>;
  setBackdropOverviewImage: Dispatch<SetStateAction<CanvasImageSource | null>>;
  setBackdropLiveImage: Dispatch<SetStateAction<CanvasImageSource | null>>;
  setBackdropVersion: Dispatch<SetStateAction<number>>;
  setPolygonDraft: Dispatch<SetStateAction<Vec2[]>>;
  setGeoDraft: Dispatch<SetStateAction<Vec2[]>>;
  setMountedWorldbook: Dispatch<SetStateAction<WorldbookGeoIndex | null>>;
  setAiGeoState: Dispatch<SetStateAction<AiGeographyExtractionState>>;
  setScalePopoverOpen: Dispatch<SetStateAction<boolean>>;
  setTwoPointCalibration: Dispatch<SetStateAction<TwoPointCalibrationState>>;
  setAiExtractOpen: Dispatch<SetStateAction<boolean>>;
  setAiCropMode: Dispatch<SetStateAction<boolean>>;
  setAiCropRect: Dispatch<SetStateAction<BBox | null>>;
  setAiAutoState: Dispatch<SetStateAction<AiAutoExtractionState>>;
  setAiAutoChunkLogs: Dispatch<SetStateAction<AiAutoChunkLogEntry[]>>;
  setBackdropAiHintDismissed: Dispatch<SetStateAction<boolean>>;
  setCityBlueprintModalState: Dispatch<SetStateAction<CityBlueprintModalState>>;
  setGenerateDrawerOpen: Dispatch<SetStateAction<boolean>>;
  setLayersSearchOpen: Dispatch<SetStateAction<boolean>>;
  setLayersSearchFocusToken: Dispatch<SetStateAction<number>>;
  setMobileSheetRequest: Dispatch<
    SetStateAction<{
      tab: 'generate' | 'layers' | 'timeline' | 'inspector';
      seq: number;
    } | null>
  >;
  setPanelsHidden: Dispatch<SetStateAction<boolean>>;
  setTimelinePlaying: Dispatch<SetStateAction<boolean>>;
  setPendingSnapshotSwitch: Dispatch<SetStateAction<PendingSnapshotSwitchState | null>>;
  setTouchBrushHintDismissed: Dispatch<SetStateAction<boolean>>;
  setImportExportOpen: Dispatch<SetStateAction<boolean>>;
  setImportExportTab: Dispatch<SetStateAction<ImportExportTab>>;
  setSaveState: Dispatch<SetStateAction<SaveIndicatorState>>;
  setSaveErrorKind: Dispatch<SetStateAction<PersistenceErrorKind | null>>;
  setSavedDrafts: Dispatch<SetStateAction<MapSummary[]>>;
  setViewport: Dispatch<SetStateAction<ViewportTransform>>;
  setActiveToolState: Dispatch<SetStateAction<StudioTool>>;
  setToolSettings: Dispatch<SetStateAction<ToolSettings>>;
  setRouteDraft: Dispatch<SetStateAction<RouteDraftState | null>>;
  setSelection: Dispatch<SetStateAction<EntitySelection | null>>;
  setHighlightedEntityIds: Dispatch<SetStateAction<Set<string>>>;
  setHighlightColors: Dispatch<SetStateAction<Map<string, string>>>;
  setOverlaysByNamespace: Dispatch<SetStateAction<Record<string, TransientOverlayPin[]>>>;
  setPendingRegenerate: Dispatch<SetStateAction<PendingRegenerateState | null>>;
  setPendingBackdropReplace: Dispatch<SetStateAction<PendingBackdropReplaceState | null>>;
  setHostLockedOrigin: Dispatch<SetStateAction<string | null>>;
  setCanUndo: Dispatch<SetStateAction<boolean>>;
  setCanRedo: Dispatch<SetStateAction<boolean>>;

  // Synchronous mutable refs
  configRef: MutableRefObject<StudioRuntimeConfig>;
  docRef: MutableRefObject<MapDocumentV1>;
  docGenerationRef: MutableRefObject<number>;
  savedViewportsByNodeRef: MutableRefObject<Map<string, { center: Vec2; zoom: number }>>;
  lastSaveErrorToastRef: MutableRefObject<number>;
  lastSaveErrorKindRef: MutableRefObject<PersistenceErrorKind | null>;
  autoSaveSeqRef: MutableRefObject<number>;
  activeBackdropIngestCountRef: MutableRefObject<number>;
  sceneRef: MutableRefObject<RenderScene>;
  revisionRef: MutableRefObject<number>;
  viewportRef: MutableRefObject<ViewportTransform>;
  overlaysRef: MutableRefObject<Record<string, TransientOverlayPin[]>>;
  highlightsRef: MutableRefObject<Set<string>>;
  highlightColorsRef: MutableRefObject<Map<string, string>>;
  modeRef: MutableRefObject<AppMode>;
  atlasManifestRef: MutableRefObject<AtlasManifest>;
  nodesByIdRef: MutableRefObject<Record<string, MapDocumentV1>>;
  activeNodeIdRef: MutableRefObject<string>;
  undoManagersByNodeRef: MutableRefObject<Map<string, UndoRedoManager>>;
  undoManagerRef: MutableRefObject<UndoRedoManager>;
  backdropOverviewRef: MutableRefObject<CanvasImageSource | null>;
  liveBackdropSourceRef: MutableRefObject<CanvasImageSource | null>;
  liveBackdropHashRef: MutableRefObject<string | null>;
  liveBackdropSeqRef: MutableRefObject<number>;
  backdropHydrateSeqRef: MutableRefObject<number>;
  tileCacheRef: MutableRefObject<TileImageCache>;
  pendingTileHashesRef: MutableRefObject<Set<string>>;
  backdropRepaintRafRef: MutableRefObject<number | null>;
  toolSettingsRef: MutableRefObject<ToolSettings>;
  polygonDraftRef: MutableRefObject<Vec2[]>;
  geoDraftRef: MutableRefObject<Vec2[]>;
  mountedWorldbookRef: MutableRefObject<WorldbookGeoIndex | null>;
  aiAutoStateRef: MutableRefObject<AiAutoExtractionState>;
  aiAutoAbortRef: MutableRefObject<AbortController | null>;
  aiAutoRunIdRef: MutableRefObject<number>;
  aiAutoRunningRef: MutableRefObject<boolean>;
  aiGeoAbortRef: MutableRefObject<AbortController | null>;
  aiGeoRunIdRef: MutableRefObject<number>;
  aiGeoRunningRef: MutableRefObject<boolean>;
  bridgeRef: MutableRefObject<HostBridge | null>;
  animRafRef: MutableRefObject<number | null>;
  saveTimerRef: MutableRefObject<ReturnType<typeof setTimeout> | null>;
  toastTimerRef: MutableRefObject<ReturnType<typeof setTimeout> | null>;
  hasViewportMeasuredRef: MutableRefObject<boolean>;
  initialFocusAppliedRef: MutableRefObject<boolean>;
  hasUserActedRef: MutableRefObject<boolean>;
  brushStrokeActiveRef: MutableRefObject<boolean>;
  brushStrokeDirtyRef: MutableRefObject<boolean>;
  brushStrokeSkippedHydrologyRef: MutableRefObject<boolean>;
  brushStrokeLastMutationRef: MutableRefObject<WorldMutation | null>;
  brushStrokeSummaryRef: MutableRefObject<string>;

  // Stable core callbacks
  getIdbAdapter: () => IndexedDbStorageAdapter;
  getLocalFileAdapter: () => LocalFileStorageAdapter;
  getProtectedBlobHashes: (extraHashes?: Iterable<string>) => Set<string>;
  scheduleOrphanBlobGc: (options?: {
    delayMs?: number;
    useIdleCallback?: boolean;
    extraProtectedHashes?: Iterable<string>;
  }) => () => void;
  cleanOrphanBackdropCache: () => Promise<{ freedCount: number; saved: boolean }>;
  showToast: (
    message: string,
    tone?: StudioToast['tone'],
    options?: { action?: StudioToastAction; durationMs?: number },
  ) => void;
  dismissToast: () => void;
  syncUndoFlags: () => void;
  syncRealmBrushDefault: (doc: MapDocumentV1) => void;
  cancelViewportAnimation: () => void;
  commitViewport: (next: ViewportTransform, emitEvent?: boolean) => void;
  animateViewportTo: (target: ViewportTransform, animate?: boolean) => void;
}
