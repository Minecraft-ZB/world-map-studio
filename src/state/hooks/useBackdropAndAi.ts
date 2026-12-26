/**
 * World Map Studio — Backdrop Tile Pyramid & AI Extraction Hook
 * (`src/state/hooks/useBackdropAndAi.ts`)
 *
 * Extracted from `useMapStudio.ts` (Wave 2 Slice D decomposition).
 * Owns 14K backdrop ingestion/update/removal, AI crop mode, auto map extraction,
 * and auto geography extraction with strict sequence/abort guards.
 */

import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import {
  formatWorldbookContextForAiGeography,
  ingestBackdropImage,
  planAiExtractMergeMutations,
  runAutoAiGeographyExtraction,
  runAutoAiMapExtraction,
  type AiAutoExtractionMode,
  type AiExtractMergePlan,
  type AiMapExtractPayload,
  type AiVisionProviderConfig,
  type IndexedDbStorageAdapter,
  type RunAutoAiMapExtractionSummary,
  type WorldbookGeoIndex,
} from '../../adapters';
import {
  STREET_LAYOUT_EXTENSION_KEY,
  STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY,
  applyMutation,
  buildRenderScene,
  deepClone,
  sculptGeographyFromFeatures,
  type UndoRedoManager,
} from '../../engine';
import {
  getVisibleWorldBounds,
  resolveBackdropBounds,
} from '../../renderer';
import {
  CUSTOM_GEOGRAPHY_EXTENSION_KEY,
  createEmptyLayers,
  createEmptyOverrides,
  type ApplyMutationOptions,
  type BBox,
  type BackdropImageConfig,
  type ImageTilePyramidMeta,
  type MapDocumentV1,
  type MutationResult,
  type RenderScene,
  type SingleWorldMutation,
  type ViewportTransform,
  type WorldMutation,
} from '../../schema';
import {
  closeCanvasSource,
  computeSceneFitViewport,
  decodeBlobToCanvasSource,
  ensureDocZLayers,
  resolveActiveBackdrop,
  resolveActiveZLayer,
} from '../studioHelpers';
import type {
  AiAutoChunkLogEntry,
  AiAutoExtractionState,
  AiGeographyExtractionState,
  BackdropImportMode,
  BackdropImportState,
  EntitySelection,
  RouteDraftState,
  StudioToast,
} from '../types';
import type { HostBridge } from '../../integration';
import type { Vec2 } from '../../schema';

export interface UseBackdropAndAiParams {
  activeNodeIdRef: MutableRefObject<string>;
  aiAutoAbortRef: MutableRefObject<AbortController | null>;
  aiAutoRunIdRef: MutableRefObject<number>;
  aiAutoRunningRef: MutableRefObject<boolean>;
  aiAutoStateRef: MutableRefObject<AiAutoExtractionState>;
  aiGeoAbortRef: MutableRefObject<AbortController | null>;
  aiGeoRunIdRef: MutableRefObject<number>;
  aiGeoRunningRef: MutableRefObject<boolean>;
  bridgeRef: MutableRefObject<HostBridge | null>;
  docRef: MutableRefObject<MapDocumentV1>;
  hasUserActedRef: MutableRefObject<boolean>;
  highlightColorsRef: MutableRefObject<Map<string, string>>;
  highlightsRef: MutableRefObject<Set<string>>;
  liveBackdropHashRef: MutableRefObject<string | null>;
  liveBackdropSeqRef: MutableRefObject<number>;
  liveBackdropSourceRef: MutableRefObject<CanvasImageSource | null>;
  mountedWorldbookRef: MutableRefObject<WorldbookGeoIndex | null>;
  nodesByIdRef: MutableRefObject<Record<string, MapDocumentV1>>;
  revisionRef: MutableRefObject<number>;
  sceneRef: MutableRefObject<RenderScene>;
  undoManagerRef: MutableRefObject<UndoRedoManager>;
  viewportRef: MutableRefObject<ViewportTransform>;

  animateViewportTo: (target: ViewportTransform, animate?: boolean) => void;
  clearLiveBackdropReference: () => void;
  getIdbAdapter: () => IndexedDbStorageAdapter;
  loadBackdropHighResImage: () => Promise<{
    source: CanvasImageSource;
    width: number;
    height: number;
    release: () => void;
  } | null>;
  runMutation: (
    mutation: WorldMutation,
    options?: ApplyMutationOptions,
  ) => MutationResult;
  scheduleAutoSave: (docToSave: MapDocumentV1) => void;
  setBackdropOverviewSafely: (nextSource: CanvasImageSource | null) => void;
  showToast: (message: string, tone?: StudioToast['tone']) => void;
  syncRealmBrushDefault: (doc: MapDocumentV1) => void;
  syncUndoFlags: () => void;

  setAiAutoChunkLogs: Dispatch<SetStateAction<AiAutoChunkLogEntry[]>>;
  setAiAutoState: Dispatch<SetStateAction<AiAutoExtractionState>>;
  setAiCropMode: Dispatch<SetStateAction<boolean>>;
  setAiCropRect: Dispatch<SetStateAction<BBox | null>>;
  setAiExtractOpen: Dispatch<SetStateAction<boolean>>;
  setAiGeoState: Dispatch<SetStateAction<AiGeographyExtractionState>>;
  setBackdropAiHintDismissed: Dispatch<SetStateAction<boolean>>;
  setBackdropImportState: Dispatch<SetStateAction<BackdropImportState>>;
  setBackdropLiveImage: Dispatch<SetStateAction<CanvasImageSource | null>>;
  setBackdropVersion: Dispatch<SetStateAction<number>>;
  setDocument: Dispatch<SetStateAction<MapDocumentV1>>;
  setGeoDraft: Dispatch<SetStateAction<Vec2[]>>;
  setHighlightColors: Dispatch<SetStateAction<Map<string, string>>>;
  setHighlightedEntityIds: Dispatch<SetStateAction<Set<string>>>;
  setNodesById: Dispatch<SetStateAction<Record<string, MapDocumentV1>>>;
  setPolygonDraft: Dispatch<SetStateAction<Vec2[]>>;
  setRevision: Dispatch<SetStateAction<number>>;
  setRouteDraft: Dispatch<SetStateAction<RouteDraftState | null>>;
  setScene: Dispatch<SetStateAction<RenderScene>>;
  setSelection: Dispatch<SetStateAction<EntitySelection | null>>;
  setTimelinePlaying: Dispatch<SetStateAction<boolean>>;
}

export function useBackdropAndAi(p: UseBackdropAndAiParams) {
  const {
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
  } = p;

  const importBackdropImage = useCallback(
    async (
      file: File,
      options?: { mode?: BackdropImportMode; autoSwitchTracing?: boolean },
    ) => {
      hasUserActedRef.current = true;
      const targetNodeId = activeNodeIdRef.current;
      const targetZLayerId = resolveActiveZLayer(docRef.current).id;
      const importMode: BackdropImportMode = options?.mode ?? 'clean-canvas';
      const shouldCleanCanvas =
        targetZLayerId === 'surface' && importMode === 'clean-canvas';
      const shouldSwitchTracing =
        options?.autoSwitchTracing !== undefined
          ? options.autoSwitchTracing
          : shouldCleanCanvas;

      const liveSeq = ++liveBackdropSeqRef.current;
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
          if (liveBackdropSeqRef.current !== liveSeq) return;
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

          if (
            targetZLayerId === 'surface' &&
            sourceDoc.view.backdrop?.hash === cleanBackdropHash
          ) {
            nextView = {
              ...sourceDoc.view,
              backdrop: {
                ...sourceDoc.view.backdrop,
                tilePyramid: pyramid,
              },
            };
          } else if (targetZLayerId !== 'surface' && sourceDoc.zLayers) {
            nextZLayers = sourceDoc.zLayers.map((l) =>
              l.id === targetZLayerId && l.backdrop?.hash === cleanBackdropHash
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
            if (liveBackdropSeqRef.current !== liveSeq) return;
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
            if (activeNodeIdRef.current !== targetNodeId) return null;
            const vp = viewportRef.current;
            if (!vp || vp.viewportWidth <= 0 || vp.viewportHeight <= 0) return null;
            return {
              visibleWorldBounds: getVisibleWorldBounds(vp),
              scale: vp.scale,
              dpr: typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1,
            };
          },
        });

        // Abort cleanly if user regenerated world, switched drafts, or started another import
        if (liveBackdropSeqRef.current !== liveSeq) {
          closeCanvasSource(result.liveSourceImage ?? null);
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
          liveBackdropSeqRef.current === liveSeq
        ) {
          liveBackdropSourceRef.current = result.liveSourceImage;
          liveBackdropHashRef.current = cleanBackdrop.hash;
          setBackdropLiveImage(result.liveSourceImage);
        }

        const nowIso = new Date().toISOString();
        const baseDoc = deepClone(
          nodesByIdRef.current[targetNodeId] ?? docRef.current,
        );

        if (shouldCleanCanvas) {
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
        if (liveBackdropSeqRef.current !== liveSeq) {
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

          if (shouldCleanCanvas) {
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
          shouldCleanCanvas
            ? `已以「${file.name}」新建干净画布（透明描图就绪），可直接圈地标注或使用 AI 智能识图`
            : `已替换底图「${file.name}」（原有势力、城镇与标注均已完整保留）`,
          'success',
        );

        // Background silent 512px tile pyramid completion (progressive batches already pushed live)
        void result.tilingPromise
          .then((pyramid) => {
            if (liveBackdropSeqRef.current !== liveSeq) return;
            applyTilePyramidToTarget(pyramid, pyramid.maxZoomLevel, true);
            setBackdropImportState({
              stage: 'done',
              percent: 100,
              fileName: file.name,
            });
          })
          .catch((err) => {
            if (liveBackdropSeqRef.current !== liveSeq) return;
            setBackdropImportState({
              stage: 'error',
              percent: 0,
              fileName: file.name,
              error: err instanceof Error ? err.message : '后台切片失败（仍可使用概览图）',
            });
          });
      } catch (err) {
        if (liveBackdropSeqRef.current !== liveSeq) return;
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

  return {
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
  };
}
