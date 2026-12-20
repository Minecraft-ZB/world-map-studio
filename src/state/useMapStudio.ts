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
  type ImportFileLike,
} from '../adapters';
import {
  describeLocationAtTick,
  makeRealmRegionId,
  makeZoneRegionId,
  mapDocumentToBaseMap,
  mapDocumentToSnapshotAtTick,
  type WorldMapLocationQuery,
} from '../bridge';
import {
  REALM_COLOR_PALETTE,
  applyMutation,
  buildRenderScene,
  createSnapshot,
  createUndoManager,
  deepClone,
  deleteSnapshot,
  findEntityBounds,
  generateDocument,
  getEntityCounts,
  hasUnsavedChangesComparedToActiveSnapshot,
  switchSnapshot,
  updateSnapshot,
  type UndoRedoManager,
} from '../engine';
import {
  ALL_WMS_COMMAND_TYPES,
  applyUrlLayerVisibility,
  createHostBridge,
  parseUrlLaunchOptions,
  type HostBridge,
} from '../integration';
import {
  exportToPng,
  exportToSvg,
  fitSceneToViewport,
  focusBoundsInViewport,
  focusPointInViewport,
  getVisibleWorldBounds,
  viewportTransformToState,
  zoomAtPoint,
} from '../renderer';
import {
  CURRENT_SCHEMA_VERSION,
  WMS_PROTOCOL_VERSION,
  exportToGeoJSON,
  serializeDocument,
  type AppMode,
  type ApplyMutationOptions,
  type CreateSnapshotInput,
  type ExportGeoJsonOptions,
  type ExportPngOptions,
  type ExportSvgOptions,
  type GeneratorParams,
  type HitTestResult,
  type LayerId,
  type LayerVisibility,
  type MapDocumentV1,
  type MapSummary,
  type MutationResult,
  type RenderScene,
  type ThemeId,
  type ThemeTokens,
  type TransientOverlayPin,
  type Vec2,
  type ViewportTransform,
  type WorldMutation,
} from '../schema';
import { DEFAULT_THEME_ID, getThemeTokens } from '../themes';
import type {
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

export function hasDocumentManualEdits(doc: MapDocumentV1): boolean {
  if (Object.keys(doc.overrides.cells).length > 0) return true;
  if (Object.keys(doc.overrides.realmCells).length > 0) return true;
  if (doc.timeline.snapshots.length > 0) return true;
  if (doc.timeline.eventLog.length > 0) return true;
  if (doc.layers.annotations.length > 0) return true;
  if (doc.layers.settlements.some((s) => s.source !== 'generated')) return true;
  if (doc.layers.routes.some((r) => r.source !== 'generated')) return true;
  if (doc.layers.realms.some((r) => r.source !== 'generated')) return true;
  return false;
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
): 'settlements' | 'realms' | 'routes' | 'regions' | 'annotations' | null {
  if (doc.layers.settlements.some((e) => e.id === entityId)) return 'settlements';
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

function createInitialStudioBundle(): {
  config: StudioRuntimeConfig;
  document: MapDocumentV1;
  scene: RenderScene;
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

  const config: StudioRuntimeConfig = {
    mode: launch.mode,
    controls: launch.controls,
    parentOrigin: launch.parentOrigin,
    locale: launch.locale,
    initialFocus: launch.focus,
    initialSnapshot: launch.snapshot,
    explicitSeedProvided: Boolean(launch.seed),
  };

  return { config, document: doc, scene };
}

export interface UseMapStudioReturn {
  // Core document & scene
  document: MapDocumentV1;
  scene: RenderScene;
  theme: ThemeTokens;
  revision: number;
  hasManualEdits: boolean;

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
  importProjectFileViaPicker: () => Promise<{ ok: boolean; error?: string; warnings?: string[] }>;
  importProjectFileBlob: (
    file: ImportFileLike,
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
  fitToScreen: (animate?: boolean) => void;
  focusEntity: (
    layer: 'regions' | 'realms' | 'settlements' | 'routes' | 'annotations',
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
  beginBrushStroke: () => void;
  applyBrushStep: (mutation: WorldMutation, summary: string) => void;
  endBrushStroke: () => void;
  canUndo: boolean;
  canRedo: boolean;
  undo: () => void;
  redo: () => void;
  setTheme: (themeId: ThemeId) => void;
  toggleLayerVisibility: (layerId: LayerId, value?: boolean) => void;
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
    fitSceneToViewport(
      initialBundle.scene.width,
      initialBundle.scene.height,
      typeof window !== 'undefined' ? window.innerWidth : 1280,
      typeof window !== 'undefined' ? window.innerHeight : 720,
      28,
    ),
  );

  const [activeTool, setActiveToolState] = useState<StudioTool>('select');
  const [toolSettings, setToolSettings] = useState<ToolSettings>(() => ({
    settlementKind: 'town',
    routeKind: 'railway',
    annotationKind: 'pin',
    annotationPreset: 'pin',
    terrainBrushMode: 'raise',
    terrainBrushBiome: 'temperate_forest',
    terrainBrushRadius: 56,
    realmBrushTargetId: initialBundle.document.layers.realms[0]?.id ?? null,
    realmBrushRadius: 56,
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

  const undoManagerRef = useRef<UndoRedoManager>(
    createUndoManager(initialBundle.document, 50),
  );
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

  const allOverlays = useMemo(
    () => Object.values(overlaysByNamespace).flat(),
    [overlaysByNamespace],
  );

  const hasManualEdits = useMemo(() => hasDocumentManualEdits(document), [document]);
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

  const scheduleAutoSave = useCallback(
    (docToSave: MapDocumentV1) => {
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
        void getIdbAdapter()
          .save(docToSave)
          .then(() => {
            setSaveState('saved');
          })
          .catch(() => {
            setSaveState('error');
          });
      }, 650);
    },
    [getIdbAdapter],
  );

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
      const target = fitSceneToViewport(
        sc.width,
        sc.height,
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
      const next = zoomAtPoint(vp, focal, factor, 0.35, 6);
      commitViewport(next, true);
    },
    [cancelViewportAnimation, commitViewport],
  );

  const focusEntity = useCallback(
    (
      layer: 'regions' | 'realms' | 'settlements' | 'routes' | 'annotations',
      entityId: string,
      options?: { zoom?: number; highlight?: boolean; animate?: boolean },
    ): { focused: boolean; bounds?: [number, number, number, number] } => {
      const bounds = findEntityBounds(docRef.current, sceneRef.current, layer, entityId);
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
        const fitted = fitSceneToViewport(sc.width, sc.height, width, height, 24);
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
      if (
        prev.realmBrushTargetId &&
        doc.layers.realms.some((r) => r.id === prev.realmBrushTargetId)
      ) {
        return prev;
      }
      return {
        ...prev,
        realmBrushTargetId: doc.layers.realms[0]?.id ?? null,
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
        const fitted = fitSceneToViewport(
          nextScene.width,
          nextScene.height,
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

      docRef.current = result.document;
      sceneRef.current = result.scene;
      revisionRef.current += 1;
      const nextRev = revisionRef.current;

      undoManagerRef.current.push(result.document);
      syncUndoFlags();

      setDocument(result.document);
      setScene(result.scene);
      setRevision(nextRev);
      syncRealmBrushDefault(result.document);
      scheduleAutoSave(result.document);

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

  const beginBrushStroke = useCallback(() => {
    setTimelinePlaying(false);
    brushStrokeActiveRef.current = true;
    brushStrokeDirtyRef.current = false;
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

    const finalDoc = deepClone(docRef.current);
    const lastMut = brushStrokeLastMutationRef.current;
    if (lastMut) {
      finalDoc.timeline.eventLog.push({
        id: `evt_brush_${Date.now().toString(36)}`,
        timestamp: new Date().toISOString(),
        snapshotId: finalDoc.timeline.activeSnapshotId,
        actor: 'user',
        summary: brushStrokeSummaryRef.current || '画笔地形/势力绘制',
        mutation: deepClone(lastMut),
      });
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
    syncUndoFlags();
    syncRealmBrushDefault(prevDoc);
    scheduleAutoSave(prevDoc);
    showToast('已撤销上一步编辑', 'info');
  }, [scheduleAutoSave, showToast, syncRealmBrushDefault, syncUndoFlags]);

  const redo = useCallback(() => {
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
    syncUndoFlags();
    syncRealmBrushDefault(nextDoc);
    scheduleAutoSave(nextDoc);
    showToast('已重做编辑', 'info');
  }, [scheduleAutoSave, showToast, syncRealmBrushDefault, syncUndoFlags]);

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

  const toggleLayerVisibility = useCallback(
    (layerId: LayerId, value?: boolean) => {
      hasUserActedRef.current = true;
      const cur = docRef.current.view.layerVisibility;
      const nextVal = value !== undefined ? value : !cur[layerId];
      const nextVis: LayerVisibility = { ...cur, [layerId]: nextVal };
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
      const cleanSeed = seed.trim() || generateRandomSeed();
      const nextDoc = generateDocument(cleanSeed, params, {
        themeId: docRef.current.view.themeId,
      });
      nextDoc.view.layerVisibility = { ...docRef.current.view.layerVisibility };
      const nextScene = buildRenderScene(nextDoc);
      highlightsRef.current = new Set();
      highlightColorsRef.current = new Map();
      setHighlightedEntityIds(new Set());
      setHighlightColors(new Map());
      replaceDocumentState(nextDoc, nextScene, 'generate', {
        resetUndo: true,
        fitViewport: true,
      });
      if (options?.closeDrawerOnSuccess) {
        setGenerateDrawerOpen(false);
      }
      showToast(`已生成新世界「${nextDoc.meta.title}」`, 'success');
    },
    [replaceDocumentState, showToast],
  );

  const requestRegenerate = useCallback(
    (
      seed: string,
      params: GeneratorParams,
      description?: string,
      options?: { closeDrawerOnSuccess?: boolean },
    ) => {
      if (hasDocumentManualEdits(docRef.current)) {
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
  }, []);

  const updateToolSettings = useCallback((patch: Partial<ToolSettings>) => {
    setToolSettings((prev) => ({ ...prev, ...patch }));
  }, []);

  const setMode = useCallback((nextMode: AppMode) => {
    if (configRef.current.mode === 'embed') return;
    modeRef.current = nextMode;
    setModeState(nextMode);
    if (nextMode === 'viewer') {
      setActiveToolState('select');
      setRouteDraft(null);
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
        const { document: loaded } = await getIdbAdapter().load(id);
        const rebuilt = buildRenderScene(loaded);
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
    [getIdbAdapter, replaceDocumentState, showToast],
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
        const stl = curDoc.layers.settlements.find((s) => s.id === query.entityId);
        if (!stl) return null;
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

  const importProjectFileViaPicker = useCallback(async () => {
    try {
      const res = await getLocalFileAdapter().openFromFile();
      hasUserActedRef.current = true;
      const rebuilt = buildRenderScene(res.document);
      replaceDocumentState(res.document, rebuilt, 'import', {
        resetUndo: true,
        fitViewport: true,
      });
      const warnings = res.warnings.map((w) => w.message);
      const baseTitle = res.document.meta.title;
      const successText =
        res.sourceFormat === 'base-map'
          ? res.hasEmbeddedStudioGeometry
            ? `已从 WorldLoom 基准底图无损导入「${baseTitle}」`
            : `已导入外部 WorldLoom 基准底图「${baseTitle}」（已自动合成可编辑地形）`
          : `已成功导入「${baseTitle}」`;
      showToast(
        warnings.length > 0 ? `${successText}（含 ${warnings.length} 条兼容提示）` : successText,
        warnings.length > 0 ? 'warning' : 'success',
      );
      return { ok: true, warnings };
    } catch (err) {
      if (err instanceof StorageAdapterError && err.code === 'FILE_CANCELLED') {
        return { ok: false };
      }
      const message = err instanceof Error ? err.message : '导入地图文件失败';
      return { ok: false, error: message };
    }
  }, [getLocalFileAdapter, replaceDocumentState, showToast]);

  const importProjectFileBlob = useCallback(
    async (file: ImportFileLike) => {
      try {
        const res = await getLocalFileAdapter().importFileBlob(file);
        hasUserActedRef.current = true;
        const rebuilt = buildRenderScene(res.document);
        replaceDocumentState(res.document, rebuilt, 'import', {
          resetUndo: true,
          fitViewport: true,
        });
        const warnings = res.warnings.map((w) => w.message);
        const baseTitle = res.document.meta.title;
        const successText =
          res.sourceFormat === 'base-map'
            ? res.hasEmbeddedStudioGeometry
              ? `已从 WorldLoom 基准底图无损导入「${baseTitle}」`
              : `已导入外部 WorldLoom 基准底图「${baseTitle}」（已自动合成可编辑地形）`
            : `已成功导入「${baseTitle}」`;
        showToast(
          warnings.length > 0 ? `${successText}（含 ${warnings.length} 条兼容提示）` : successText,
          warnings.length > 0 ? 'warning' : 'success',
        );
        return { ok: true, warnings };
      } catch (err) {
        const message = err instanceof Error ? err.message : '导入地图文件失败';
        return { ok: false, error: message };
      }
    },
    [getLocalFileAdapter, replaceDocumentState, showToast],
  );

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
        const loaded = await adapter.load(items[0].id);
        if (cancelled || hasUserActedRef.current) {
          return;
        }
        let nextDoc = loaded.document;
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

        docRef.current = nextDoc;
        sceneRef.current = rebuilt;
        undoManagerRef.current.reset(nextDoc);
        setDocument(nextDoc);
        setScene(rebuilt);
        syncUndoFlags();
        syncRealmBrushDefault(nextDoc);
        setSaveState('saved');

        const vp = viewportRef.current;
        if (vp.viewportWidth > 0 && vp.viewportHeight > 0) {
          commitViewport(
            fitSceneToViewport(
              rebuilt.width,
              rebuilt.height,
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
  }, [commitViewport, getIdbAdapter, syncRealmBrushDefault, syncUndoFlags]);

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
            target = fitSceneToViewport(
              sc.width,
              sc.height,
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
        if (layersSearchOpen) {
          setLayersSearchOpen(false);
          return;
        }
        if (generateDrawerOpen) {
          setGenerateDrawerOpen(false);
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

      // Tab: toggle zen canvas mode
      if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        setPanelsHidden((prev) => !prev);
        return;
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
    fitToScreen,
    generateDrawerOpen,
    importExportOpen,
    layersSearchOpen,
    openLayersSearch,
    pendingRegenerate,
    pendingSnapshotSwitch,
    redo,
    requestMobileSheetTab,
    routeDraft,
    selection,
    setActiveTool,
    undo,
  ]);

  // Clean up timers & animation frames on unmount
  useEffect(() => {
    return () => {
      cancelViewportAnimation();
      if (saveTimerRef.current !== null) clearTimeout(saveTimerRef.current);
      if (toastTimerRef.current !== null) clearTimeout(toastTimerRef.current);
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
    importProjectFileViaPicker,
    importProjectFileBlob,
    generateLocationBriefing,
    viewport,
    setViewportDirect,
    handleViewportResize,
    zoomByFactor,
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
