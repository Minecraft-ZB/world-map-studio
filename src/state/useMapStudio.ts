/**
 * World Map Studio — Unified Studio State, Undo/Redo, Persistence & Living World Host Bridge
 *
 * Clean domain orchestrator composing focused domain hooks under `src/state/hooks/`:
 * - `studioHelpers.ts`: Pure helpers, Z-layer & landmark sync, worldbook blueprint builder
 * - `usePersistenceAndUndo.ts`: IndexedDB autosave, undo/redo, draft switching, backup warning
 * - `useBackdropAndAi.ts` + `useAiExtraction.ts`: Backdrop ingest, 14K tiles, worldbook & AI
 * - `useAtlasNavigation.ts` + `useZLayers.ts`: Infinite Atlas Tree drill-down, Z-layers, floors
 * - `useBrushAndSelection.ts`: Viewport, brushes, polygon/geo/magic-wand, selection & hover
 * - `useEntityMutations.ts`: Theme/era/visibility, smart roads, scale calibration, regeneration
 * - `useTimelineAndExport.ts` + `useHostBridge.ts`: Chapters, import/export, shortcuts, Host Bridge
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  IndexedDbStorageAdapter,
  LocalFileStorageAdapter,
  createTileImageCache,
  type TileImageCache,
  type WorldbookGeoIndex,
} from '../adapters';
import {
  REALM_COLOR_PALETTE,
  createUndoManager,
  getNodeBreadcrumb,
  hasUnsavedChangesComparedToActiveSnapshot,
  listMaterializedNodes,
  type UndoRedoManager,
} from '../engine';
import type { HostBridge } from '../integration';
import {
  clampViewportToScene,
  getVisibleWorldBounds,
  viewportTransformToState,
} from '../renderer';
import type {
  AppMode,
  AtlasManifest,
  BBox,
  EraPresetId,
  MapDocumentV1,
  MapSummary,
  OnionSkinConfig,
  RenderScene,
  TransientOverlayPin,
  Vec2,
  ViewportTransform,
  WorldMutation,
} from '../schema';
import { getThemeTokens } from '../themes';
import type {
  AiAutoChunkLogEntry,
  AiAutoExtractionState,
  AiGeographyExtractionState,
  BackdropImportState,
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
} from './types';
import type { StudioCore, UseMapStudioReturn } from './hooks/studioContext';
import {
  buildCityBlueprintFromWorldbookQuery,
  collectInMemoryProtectedBlobHashes,
  collectOtherOverworldSettlementNames,
  computeSceneFitViewport,
  createInitialStudioBundle,
  ensureDocZLayers,
  generateRandomSeed,
  hasDocumentManualEdits,
  prefersReducedMotion,
  readTouchBrushHintDismissed,
  resolveActiveBackdrop,
  resolveActiveZLayer,
  resolveParentSettlementNameForNode,
  resolveSmartOnionSkinTargetId,
  sanitizeAtlasManifestForPersistence,
  sanitizeBoundaryAnchor,
  sanitizeBoundedText,
  sanitizeDocumentForPersistence,
  sanitizeNonEmptyLabel,
} from './hooks/studioHelpers';
import { useAtlasNavigation } from './hooks/useAtlasNavigation';
import { useBackdropAndAi, useBackdropStreaming } from './hooks/useBackdropAndAi';
import { useBrushAndSelection } from './hooks/useBrushAndSelection';
import { useEntityMutations } from './hooks/useEntityMutations';
import { useHostBridge } from './hooks/useHostBridge';
import {
  classifyPersistenceError,
  executePersistenceSaveWithRecovery,
  logPersistenceDiagnostic,
  useDraftsAndHydration,
  usePersistenceAndUndo,
  type ClassifiedPersistenceError,
  type PersistWithRecoveryAdapter,
  type PersistWithRecoveryInput,
  type PersistWithRecoveryResult,
  type PersistenceValidationIssueSummary,
} from './hooks/usePersistenceAndUndo';
import { useTimelineAndExport } from './hooks/useTimelineAndExport';
import { useZLayers } from './hooks/useZLayers';

export {
  REALM_COLOR_PALETTE,
  buildCityBlueprintFromWorldbookQuery,
  classifyPersistenceError,
  collectInMemoryProtectedBlobHashes,
  collectOtherOverworldSettlementNames,
  executePersistenceSaveWithRecovery,
  generateRandomSeed,
  hasDocumentManualEdits,
  logPersistenceDiagnostic,
  sanitizeAtlasManifestForPersistence,
  sanitizeBoundaryAnchor,
  sanitizeBoundedText,
  sanitizeDocumentForPersistence,
  sanitizeNonEmptyLabel,
};
export type {
  ClassifiedPersistenceError,
  PersistWithRecoveryAdapter,
  PersistWithRecoveryInput,
  PersistWithRecoveryResult,
  PersistenceValidationIssueSummary,
  UseMapStudioReturn,
};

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
  const [saveErrorKind, setSaveErrorKind] = useState<PersistenceErrorKind | null>(null);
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
  const lastSaveErrorKindRef = useRef<PersistenceErrorKind | null>(null);
  const autoSaveSeqRef = useRef<number>(0);
  const activeBackdropIngestCountRef = useRef<number>(0);
  const orphanBlobGcCancelRef = useRef<(() => void) | null>(null);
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
      idbRef.current = new IndexedDbStorageAdapter(configRef.current.temporary ? { indexedDb: null } : {});
    }
    return idbRef.current;
  }, []);

  const getLocalFileAdapter = useCallback((): LocalFileStorageAdapter => {
    if (!localFileRef.current) {
      localFileRef.current = new LocalFileStorageAdapter();
    }
    return localFileRef.current;
  }, []);

  const showToast = useCallback(
    (
      message: string,
      tone: StudioToast['tone'] = 'info',
      options?: { action?: StudioToastAction; durationMs?: number },
    ) => {
      toastCounterRef.current += 1;
      const id = toastCounterRef.current;
      setToast({
        id,
        message,
        tone,
        ...(options?.action ? { action: options.action } : {}),
      });
      if (toastTimerRef.current !== null) {
        clearTimeout(toastTimerRef.current);
      }
      const defaultDurationMs = options?.action
        ? 12_000
        : tone === 'error'
          ? 7500
          : tone === 'warning'
            ? 4800
            : 3400;
      const durationMs = options?.durationMs ?? defaultDurationMs;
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

  const getProtectedBlobHashes = useCallback(
    (extraHashes?: Iterable<string>): Set<string> =>
      collectInMemoryProtectedBlobHashes(
        nodesByIdRef.current,
        docRef.current,
        liveBackdropHashRef.current,
        extraHashes,
      ),
    [],
  );

  const scheduleOrphanBlobGc = useCallback(
    (options?: {
      delayMs?: number;
      useIdleCallback?: boolean;
      extraProtectedHashes?: Iterable<string>;
    }): (() => void) => {
      if (modeRef.current !== 'editor' || configRef.current.mode === 'embed') {
        return () => {};
      }
      orphanBlobGcCancelRef.current?.();
      orphanBlobGcCancelRef.current = null;

      let cancelled = false;
      let timerId: ReturnType<typeof setTimeout> | null = null;
      let idleId: number | null = null;
      const snapshotExtra = options?.extraProtectedHashes
        ? Array.from(options.extraProtectedHashes)
        : undefined;

      const cancel = () => {
        cancelled = true;
        if (timerId !== null) {
          clearTimeout(timerId);
          timerId = null;
        }
        if (
          idleId !== null &&
          typeof window !== 'undefined' &&
          typeof window.cancelIdleCallback === 'function'
        ) {
          window.cancelIdleCallback(idleId);
          idleId = null;
        }
      };

      const executeGc = () => {
        if (cancelled) return;
        // Never race with an in-flight backdrop ingest / 512px tile write
        if (activeBackdropIngestCountRef.current > 0) {
          timerId = setTimeout(scheduleExecution, 1500);
          return;
        }
        const protectedHashes = getProtectedBlobHashes(snapshotExtra);
        void getIdbAdapter()
          .garbageCollectOrphanBlobs(protectedHashes)
          .catch(() => {
            // Non-blocking background maintenance
          });
      };

      const scheduleExecution = () => {
        if (cancelled) return;
        if (
          options?.useIdleCallback &&
          typeof window !== 'undefined' &&
          typeof window.requestIdleCallback === 'function'
        ) {
          idleId = window.requestIdleCallback(
            () => {
              idleId = null;
              executeGc();
            },
            { timeout: 2000 },
          );
        } else {
          executeGc();
        }
      };

      const delayMs = options?.delayMs ?? 1200;
      if (delayMs > 0) {
        timerId = setTimeout(() => {
          timerId = null;
          scheduleExecution();
        }, delayMs);
      } else {
        scheduleExecution();
      }

      orphanBlobGcCancelRef.current = cancel;
      return cancel;
    },
    [getIdbAdapter, getProtectedBlobHashes],
  );

  const cleanOrphanBackdropCache = useCallback(async (): Promise<{
    freedCount: number;
    saved: boolean;
  }> => {
    const adapter = getIdbAdapter();
    const protectedHashes = getProtectedBlobHashes();
    let freedCount = 0;

    try {
      const deleted = await adapter.garbageCollectOrphanBlobs(protectedHashes);
      freedCount = deleted.length;
    } catch (gcErr) {
      console.error(
        '[WorldMapStudio:Persistence] Manual orphan backdrop cache cleanup failed:',
        gcErr,
      );
    }

    const activeId = activeNodeIdRef.current;
    const currentDoc = docRef.current;
    const allNodes = {
      ...nodesByIdRef.current,
      [activeId]: currentDoc,
    };

    setSaveState('saving');
    const saveSeq = ++autoSaveSeqRef.current;
    const outcome = await executePersistenceSaveWithRecovery({
      adapter,
      docToSave: currentDoc,
      manifest: atlasManifestRef.current,
      allNodes,
      activeNodeId: activeId,
      protectedHashes: getProtectedBlobHashes(),
      skipQuotaAutoGc: true,
    });

    if (saveSeq !== autoSaveSeqRef.current) {
      return { freedCount, saved: outcome.ok };
    }

    if (outcome.ok) {
      setSaveState('saved');
      setSaveErrorKind(null);
      lastSaveErrorKindRef.current = null;
      lastSaveErrorToastRef.current = 0;
      showToast(
        freedCount > 0
          ? `已清理 ${freedCount} 项历史底图缓存，并重新保存当前地图`
          : '未发现可释放的历史底图缓存，当前地图已成功保存',
        'success',
      );
      return { freedCount, saved: true };
    }

    setSaveState('error');
    setSaveErrorKind(outcome.classified.kind);
    lastSaveErrorKindRef.current = outcome.classified.kind;
    lastSaveErrorToastRef.current = Date.now();
    showToast(
      freedCount > 0
        ? `已清理 ${freedCount} 项历史底图缓存，但自动保存仍失败，请点击右上角「保存失败 · 立即备份」导出工程文件`
        : '未发现可清理的历史底图缓存，存储空间仍不足，请删除旧草稿或点击右上角立即导出备份',
      'error',
    );
    return { freedCount, saved: false };
  }, [getIdbAdapter, getProtectedBlobHashes, showToast]);

  // Cancel any scheduled background orphan-blob GC on unmount
  useEffect(() => {
    return () => {
      orphanBlobGcCancelRef.current?.();
      orphanBlobGcCancelRef.current = null;
    };
  }, []);

  const syncUndoFlags = useCallback(() => {
    setCanUndo(undoManagerRef.current.canUndo());
    setCanRedo(undoManagerRef.current.canRedo());
  }, []);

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

  const cancelViewportAnimation = useCallback(() => {
    if (animRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(animRafRef.current);
      animRafRef.current = null;
    }
  }, []);

  const commitViewport = useCallback((next: ViewportTransform, emitEvent = true) => {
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
  }, []);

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

  // Derived read-only view models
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

  // Stable core bag passed to all domain hooks (100% referentially stable)
  const core = useMemo<StudioCore>(
    () => ({
      setDocument,
      setScene,
      setRevision,
      setModeState,
      setAtlasManifest,
      setNodesById,
      setActiveNodeId,
      setBackdropImportState,
      setBackdropOverviewImage,
      setBackdropLiveImage,
      setBackdropVersion,
      setPolygonDraft,
      setGeoDraft,
      setMountedWorldbook,
      setAiGeoState,
      setScalePopoverOpen,
      setTwoPointCalibration,
      setAiExtractOpen,
      setAiCropMode,
      setAiCropRect,
      setAiAutoState,
      setAiAutoChunkLogs,
      setBackdropAiHintDismissed,
      setCityBlueprintModalState,
      setGenerateDrawerOpen,
      setLayersSearchOpen,
      setLayersSearchFocusToken,
      setMobileSheetRequest,
      setPanelsHidden,
      setTimelinePlaying,
      setPendingSnapshotSwitch,
      setTouchBrushHintDismissed,
      setImportExportOpen,
      setImportExportTab,
      setSaveState,
      setSaveErrorKind,
      setSavedDrafts,
      setViewport,
      setActiveToolState,
      setToolSettings,
      setRouteDraft,
      setSelection,
      setHighlightedEntityIds,
      setHighlightColors,
      setOverlaysByNamespace,
      setPendingRegenerate,
      setPendingBackdropReplace,
      setHostLockedOrigin,
      setCanUndo,
      setCanRedo,
      configRef,
      docRef,
      docGenerationRef,
      savedViewportsByNodeRef,
      lastSaveErrorToastRef,
      lastSaveErrorKindRef,
      autoSaveSeqRef,
      activeBackdropIngestCountRef,
      sceneRef,
      revisionRef,
      viewportRef,
      overlaysRef,
      highlightsRef,
      highlightColorsRef,
      modeRef,
      atlasManifestRef,
      nodesByIdRef,
      activeNodeIdRef,
      undoManagersByNodeRef,
      undoManagerRef,
      backdropOverviewRef,
      liveBackdropSourceRef,
      liveBackdropHashRef,
      liveBackdropSeqRef,
      backdropHydrateSeqRef,
      tileCacheRef,
      pendingTileHashesRef,
      backdropRepaintRafRef,
      toolSettingsRef,
      polygonDraftRef,
      geoDraftRef,
      mountedWorldbookRef,
      aiAutoStateRef,
      aiAutoAbortRef,
      aiAutoRunIdRef,
      aiAutoRunningRef,
      aiGeoAbortRef,
      aiGeoRunIdRef,
      aiGeoRunningRef,
      bridgeRef,
      animRafRef,
      saveTimerRef,
      toastTimerRef,
      hasViewportMeasuredRef,
      initialFocusAppliedRef,
      hasUserActedRef,
      brushStrokeActiveRef,
      brushStrokeDirtyRef,
      brushStrokeSkippedHydrologyRef,
      brushStrokeLastMutationRef,
      brushStrokeSummaryRef,
      getIdbAdapter,
      getLocalFileAdapter,
      getProtectedBlobHashes,
      scheduleOrphanBlobGc,
      cleanOrphanBackdropCache,
      showToast,
      dismissToast,
      syncUndoFlags,
      syncRealmBrushDefault,
      cancelViewportAnimation,
      commitViewport,
      animateViewportTo,
    }),
    [
      animateViewportTo,
      cancelViewportAnimation,
      cleanOrphanBackdropCache,
      commitViewport,
      dismissToast,
      getIdbAdapter,
      getLocalFileAdapter,
      getProtectedBlobHashes,
      scheduleOrphanBlobGc,
      showToast,
      syncRealmBrushDefault,
      syncUndoFlags,
    ],
  );

  // Compose domain hooks in acyclic dependency order
  const backdropStream = useBackdropStreaming(core);

  const persistence = usePersistenceAndUndo(core, {
    hydrateBackdropForDoc: backdropStream.hydrateBackdropForDoc,
  });

  const brushAndSelection = useBrushAndSelection(core, {
    runMutation: persistence.runMutation,
    scheduleAutoSave: persistence.scheduleAutoSave,
  });

  const zLayerActions = useZLayers(core, {
    hydrateBackdropForDoc: backdropStream.hydrateBackdropForDoc,
    scheduleAutoSave: persistence.scheduleAutoSave,
  });

  const atlasNav = useAtlasNavigation(core, {
    activeNodeId,
    atlasManifest,
    cityBlueprintModalState,
    selection,
    clearLiveBackdropReference: backdropStream.clearLiveBackdropReference,
    setBackdropOverviewSafely: backdropStream.setBackdropOverviewSafely,
    hydrateBackdropForDoc: backdropStream.hydrateBackdropForDoc,
    scheduleAutoSave: persistence.scheduleAutoSave,
    replaceDocumentState: persistence.replaceDocumentState,
  });

  const drafts = useDraftsAndHydration(core, {
    importExportOpen,
    hydrateBackdropForDoc: backdropStream.hydrateBackdropForDoc,
    replaceAtlasState: atlasNav.replaceAtlasState,
    replaceDocumentState: persistence.replaceDocumentState,
    resetAtlasToSingleDoc: atlasNav.resetAtlasToSingleDoc,
  });

  const entityMutations = useEntityMutations(core, {
    pendingRegenerate,
    runMutation: persistence.runMutation,
    scheduleAutoSave: persistence.scheduleAutoSave,
    replaceDocumentState: persistence.replaceDocumentState,
    resetAtlasToSingleDoc: atlasNav.resetAtlasToSingleDoc,
  });

  const backdropAndAi = useBackdropAndAi(core, {
    pendingBackdropReplace,
    setBackdropOverviewSafely: backdropStream.setBackdropOverviewSafely,
    clearLiveBackdropReference: backdropStream.clearLiveBackdropReference,
    loadBackdropHighResImage: backdropStream.loadBackdropHighResImage,
    runMutation: persistence.runMutation,
    scheduleAutoSave: persistence.scheduleAutoSave,
    setTheme: entityMutations.setTheme,
  });

  const {planCity,planAviation}=useHostBridge(core, {
    replaceAtlasState: atlasNav.replaceAtlasState,
    navigateToAtlasNode: atlasNav.navigateToAtlasNode,
    undo: persistence.undo, redo: persistence.redo,
    resetAtlasToSingleDoc: atlasNav.resetAtlasToSingleDoc,
    clearOverlayNamespace: brushAndSelection.clearOverlayNamespace,
    focusEntity: brushAndSelection.focusEntity,
    replaceDocumentState: persistence.replaceDocumentState,
    runMutation: persistence.runMutation,
    scheduleAutoSave: persistence.scheduleAutoSave,
    setTheme: entityMutations.setTheme,
  });

  const timelineAndExport = useTimelineAndExport(core, {
    timelinePlaying,
    pendingSnapshotSwitch,
    replaceDocumentState: persistence.replaceDocumentState,
    replaceAtlasState: atlasNav.replaceAtlasState,
    resetAtlasToSingleDoc: atlasNav.resetAtlasToSingleDoc,
    scheduleAutoSave: persistence.scheduleAutoSave,
  });

  // Global keyboard shortcuts (disabled while typing inside form inputs)
  const {
    fitToScreen,
    openLayersSearch,
    requestMobileSheetTab,
    setActiveTool,
    commitPolygonDraft,
    popPolygonDraftPoint,
    commitGeoDraft,
    popGeoDraftPoint,
  } = brushAndSelection;
  const { undo, redo } = persistence;
  const { navigateToParentNode } = atlasNav;
  const { cancelAiCropSelection } = backdropAndAi;
  const { cancelTwoPointCalibration } = entityMutations;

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
    getNodeDocument: atlasNav.getNodeDocument,
    getChildNodeForEntity: atlasNav.getChildNodeForEntity,
    createAndEnterChildNode: atlasNav.createAndEnterChildNode,
    enterChildNode: atlasNav.enterChildNode,
    navigateToAtlasNode: atlasNav.navigateToAtlasNode,
    cutAtlasFeature: atlasNav.cutAtlasFeature,
    editAtlasFeature: atlasNav.editAtlasFeature,
    syncAtlasParent: atlasNav.syncAtlasParent,
    navigateToParentNode: atlasNav.navigateToParentNode,
    rerollStreetLayout: atlasNav.rerollStreetLayout,
    rerollChildCityNode: atlasNav.rerollChildCityNode,
    rebuildCurrentCityFromWorldbook: atlasNav.rebuildCurrentCityFromWorldbook,
    cityBlueprintModalState,
    openCityBlueprintModal: atlasNav.openCityBlueprintModal,
    closeCityBlueprintModal: atlasNav.closeCityBlueprintModal,
    generateCityFromBlueprint: atlasNav.generateCityFromBlueprint,
    addCustomCityFloor: zLayerActions.addCustomCityFloor,
    smartCompleteRoadNetwork: entityMutations.smartCompleteRoadNetwork,
    rebuildRoadNetworkFromTerrain: entityMutations.rebuildRoadNetworkFromTerrain,
    populateEraSettlements: entityMutations.populateEraSettlements,
    scalePopoverOpen,
    openScalePopover: entityMutations.openScalePopover,
    closeScalePopover: entityMutations.closeScalePopover,
    toggleScalePopover: entityMutations.toggleScalePopover,
    twoPointCalibration,
    startTwoPointCalibration: entityMutations.startTwoPointCalibration,
    pickTwoPointCalibrationPoint: entityMutations.pickTwoPointCalibrationPoint,
    resetTwoPointCalibrationPoints: entityMutations.resetTwoPointCalibrationPoints,
    cancelTwoPointCalibration: entityMutations.cancelTwoPointCalibration,
    applyScaleUpdate: entityMutations.applyScaleUpdate,
    createNewProvince: brushAndSelection.createNewProvince,
    eraPreset,
    setEraPreset: entityMutations.setEraPreset,
    activeBackdrop,
    backdropImportState,
    backdropOverviewImage,
    backdropLiveImage,
    backdropVersion,
    resolveBackdropTileImage: backdropStream.resolveBackdropTileImage,
    peekBackdropTileImage: backdropStream.peekBackdropTileImage,
    pinVisibleBackdropTiles: backdropStream.pinVisibleBackdropTiles,
    loadBackdropHighResImage: backdropStream.loadBackdropHighResImage,
    importBackdropImage: backdropAndAi.importBackdropImage,
    pendingBackdropReplace,
    requestReplaceCityBackdrop: backdropAndAi.requestReplaceCityBackdrop,
    confirmBackdropReplace: backdropAndAi.confirmBackdropReplace,
    cancelBackdropReplace: backdropAndAi.cancelBackdropReplace,
    updateBackdropConfig: backdropAndAi.updateBackdropConfig,
    removeBackdropImage: backdropAndAi.removeBackdropImage,
    switchToTracingOverlay: backdropAndAi.switchToTracingOverlay,
    polygonDraft,
    appendPolygonDraftPoint: brushAndSelection.appendPolygonDraftPoint,
    popPolygonDraftPoint: brushAndSelection.popPolygonDraftPoint,
    clearPolygonDraft: brushAndSelection.clearPolygonDraft,
    commitPolygonDraft: brushAndSelection.commitPolygonDraft,
    geoDraft,
    appendGeoDraftPoint: brushAndSelection.appendGeoDraftPoint,
    popGeoDraftPoint: brushAndSelection.popGeoDraftPoint,
    clearGeoDraft: brushAndSelection.clearGeoDraft,
    commitGeoDraft: brushAndSelection.commitGeoDraft,
    runMagicWandAtPoint: brushAndSelection.runMagicWandAtPoint,
    mountedWorldbook,
    mountWorldbookFile: backdropAndAi.mountWorldbookFile,
    mountWorldbookText: backdropAndAi.mountWorldbookText,
    clearMountedWorldbook: backdropAndAi.clearMountedWorldbook,
    rebuildWorld: entityMutations.rebuildWorld,
    applyMountedWorldbookToWorld: backdropAndAi.applyMountedWorldbookToWorld,
    aiExtractOpen,
    openAiExtract: backdropAndAi.openAiExtract,
    closeAiExtract: backdropAndAi.closeAiExtract,
    aiCropMode,
    aiCropRect,
    startAiCropSelection: backdropAndAi.startAiCropSelection,
    completeAiCropSelection: backdropAndAi.completeAiCropSelection,
    cancelAiCropSelection: backdropAndAi.cancelAiCropSelection,
    clearAiCropRect: backdropAndAi.clearAiCropRect,
    applyAiExtractPayload: backdropAndAi.applyAiExtractPayload,
    aiAutoState,
    aiAutoChunkLogs,
    startAutoAiExtraction: backdropAndAi.startAutoAiExtraction,
    stopAutoAiExtraction: backdropAndAi.stopAutoAiExtraction,
    setAiAutoMode: backdropAndAi.setAiAutoMode,
    setAiAutoKnownPlaces: backdropAndAi.setAiAutoKnownPlaces,
    clearAiAutoSummary: backdropAndAi.clearAiAutoSummary,
    aiGeoState,
    startAutoAiGeographyExtraction: backdropAndAi.startAutoAiGeographyExtraction,
    stopAutoAiGeographyExtraction: backdropAndAi.stopAutoAiGeographyExtraction,
    clearAiGeoStatus: backdropAndAi.clearAiGeoStatus,
    backdropAiHintDismissed,
    dismissBackdropAiHint: backdropAndAi.dismissBackdropAiHint,
    zLayers,
    activeZLayerId,
    activeZLayer,
    enableZLayer: zLayerActions.enableZLayer,
    setActiveZLayer: zLayerActions.setActiveZLayer,
    onionSkin,
    toggleOnionSkin: zLayerActions.toggleOnionSkin,
    setOnionSkinOpacity: zLayerActions.setOnionSkinOpacity,
    upsertActiveZLayerAnnotation: zLayerActions.upsertActiveZLayerAnnotation,
    removeActiveZLayerAnnotation: zLayerActions.removeActiveZLayerAnnotation,
    upsertActiveZLayerSettlement: zLayerActions.upsertActiveZLayerSettlement,
    removeActiveZLayerSettlement: zLayerActions.removeActiveZLayerSettlement,
    upsertActiveZLayerRoute: zLayerActions.upsertActiveZLayerRoute,
    removeActiveZLayerRoute: zLayerActions.removeActiveZLayerRoute,
    mode,
    isEmbed,
    isReadOnly,
    controls: configRef.current.controls,
    leftPanelOpen: generateDrawerOpen,
    setLeftPanelOpen: brushAndSelection.setGenerateDrawerOpenSafe,
    leftPanelTab,
    setLeftPanelTab,
    generateDrawerOpen,
    setGenerateDrawerOpen: brushAndSelection.setGenerateDrawerOpenSafe,
    layersSearchOpen,
    setLayersSearchOpen,
    layersSearchFocusToken,
    openLayersSearch: brushAndSelection.openLayersSearch,
    mobileSheetRequest,
    requestMobileSheetTab: brushAndSelection.requestMobileSheetTab,
    panelsHidden,
    setPanelsHidden,
    togglePanelsHidden: brushAndSelection.togglePanelsHidden,
    setMode: brushAndSelection.setMode,
    importExportOpen,
    importExportTab,
    openImportExport: timelineAndExport.openImportExport,
    closeImportExport: timelineAndExport.closeImportExport,
    saveState,
    saveErrorKind,
    cleanOrphanBackdropCache,
    savedDrafts,
    refreshSavedDrafts: drafts.refreshSavedDrafts,
    loadSavedDraft: drafts.loadSavedDraft,
    deleteSavedDraft: drafts.deleteSavedDraft,
    exportProjectFile: timelineAndExport.exportProjectFile,
    exportBaseMapFile: timelineAndExport.exportBaseMapFile,
    planCity,planAviation,
    exportZipArchive: timelineAndExport.exportZipArchive,
    exportLightweightSyncBundle: timelineAndExport.exportLightweightSyncBundle,
    exportLightweightWorldLoomBundle: timelineAndExport.exportLightweightWorldLoomBundle,
    estimateAtlasExportSizes: timelineAndExport.estimateAtlasExportSizes,
    importProjectFileViaPicker: timelineAndExport.importProjectFileViaPicker,
    importProjectFileBlob: timelineAndExport.importProjectFileBlob,
    generateLocationBriefing: timelineAndExport.generateLocationBriefing,
    viewport,
    setViewportDirect: brushAndSelection.setViewportDirect,
    handleViewportResize: brushAndSelection.handleViewportResize,
    zoomByFactor: brushAndSelection.zoomByFactor,
    zoomToScale: brushAndSelection.zoomToScale,
    fitToScreen: brushAndSelection.fitToScreen,
    focusEntity: brushAndSelection.focusEntity,
    activeTool,
    setActiveTool: brushAndSelection.setActiveTool,
    toolSettings,
    updateToolSettings: brushAndSelection.updateToolSettings,
    touchBrushHintDismissed,
    dismissTouchBrushHint: brushAndSelection.dismissTouchBrushHint,
    routeDraft,
    setRouteDraft,
    selection,
    setSelection: brushAndSelection.setSelectionSafe,
    hoveredEntityId,
    setHoveredEntityId,
    highlightedEntityIds,
    highlightColors,
    clearHighlights: brushAndSelection.clearHighlights,
    overlaysByNamespace,
    allOverlays,
    clearOverlayNamespace: brushAndSelection.clearOverlayNamespace,
    runMutation: persistence.runMutation,
    recomputeTerrainHydrology: persistence.recomputeTerrainHydrology,
    beginBrushStroke: brushAndSelection.beginBrushStroke,
    applyBrushStep: brushAndSelection.applyBrushStep,
    endBrushStroke: brushAndSelection.endBrushStroke,
    canUndo,
    canRedo,
    undo: persistence.undo,
    redo: persistence.redo,
    setTheme: entityMutations.setTheme,
    toggleLayerVisibility: entityMutations.toggleLayerVisibility,
    toggleCityProjection: entityMutations.toggleCityProjection,
    hasUnsavedSnapshotChanges,
    timelinePlaying,
    setTimelinePlaying,
    toggleTimelinePlayback: timelineAndExport.toggleTimelinePlayback,
    createTimelineSnapshot: timelineAndExport.createTimelineSnapshot,
    switchTimelineSnapshot: timelineAndExport.switchTimelineSnapshot,
    requestSwitchTimelineSnapshot: timelineAndExport.requestSwitchTimelineSnapshot,
    updateTimelineSnapshot: timelineAndExport.updateTimelineSnapshot,
    deleteTimelineSnapshot: timelineAndExport.deleteTimelineSnapshot,
    pendingSnapshotSwitch,
    resolveSnapshotSwitchOverwrite: timelineAndExport.resolveSnapshotSwitchOverwrite,
    resolveSnapshotSwitchSaveAsNew: timelineAndExport.resolveSnapshotSwitchSaveAsNew,
    resolveSnapshotSwitchDiscard: timelineAndExport.resolveSnapshotSwitchDiscard,
    cancelSnapshotSwitch: timelineAndExport.cancelSnapshotSwitch,
    requestRegenerate: entityMutations.requestRegenerate,
    requestRandomWorld: entityMutations.requestRandomWorld,
    pendingRegenerate,
    confirmRegenerate: entityMutations.confirmRegenerate,
    cancelRegenerate: entityMutations.cancelRegenerate,
    notifyMapClick: brushAndSelection.notifyMapClick,
    toast,
    showToast,
    dismissToast,
    hostLockedOrigin,
  };
}
