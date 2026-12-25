/**
 * World Map Studio — Backdrop 14K Tile Pyramid Streaming, Image Ingest, Worldbook Empower & AI Orchestration
 *
 * Extracted cleanly from `useMapStudio.ts` with zero behavioral change.
 */

import { useCallback } from 'react';
import {
  buildGeographySculptPlanFromWorldbook,
  indexWorldbookText,
  ingestBackdropImage,
  type WorldbookGeoIndex,
} from '../../adapters';
import {
  REALM_COLOR_PALETTE,
  STREET_LAYOUT_EXTENSION_KEY,
  STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY,
  applyMutation,
  buildRenderScene,
  deepClone,
  planSmartRoadNetwork,
  sculptGeographyFromFeatures,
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
  type BackdropImageConfig,
  type ImageTilePyramidMeta,
  type MapDocumentV1,
  type MutationResult,
  type SingleWorldMutation,
  type ThemeId,
  type WorldMutation,
} from '../../schema';
import type { BackdropImportMode, PendingBackdropReplaceState } from '../types';
import type { StudioCore } from './studioContext';
import {
  MAX_PERSISTED_LABEL_LENGTH,
  MAX_PERSISTED_TITLE_LENGTH,
  closeCanvasSource,
  computeSceneFitViewport,
  decodeBlobToCanvasSource,
  decodeUrlToCanvasSource,
  ensureDocZLayers,
  resolveActiveBackdrop,
  resolveActiveZLayer,
  sanitizeBoundedText,
  sanitizeNonEmptyLabel,
} from './studioHelpers';
import { useAiExtraction } from './useAiExtraction';

/**
 * Low-level GPU backdrop overview, live source & 512px tile LRU cache streaming.
 * Has zero dependency on persistence/atlas hooks so it initializes at Stage 1 cleanly.
 */
export function useBackdropStreaming(core: StudioCore) {
  const {
    setBackdropOverviewImage,
    setBackdropLiveImage,
    setBackdropVersion,
    docRef,
    docGenerationRef,
    backdropOverviewRef,
    liveBackdropSourceRef,
    liveBackdropHashRef,
    liveBackdropSeqRef,
    backdropHydrateSeqRef,
    tileCacheRef,
    pendingTileHashesRef,
    backdropRepaintRafRef,
    getIdbAdapter,
  } = core;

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
  }, [backdropRepaintRafRef, setBackdropVersion]);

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
    [backdropOverviewRef, setBackdropOverviewImage, setBackdropVersion],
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
    [
      backdropHydrateSeqRef,
      docGenerationRef,
      getIdbAdapter,
      setBackdropOverviewSafely,
    ],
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
    [getIdbAdapter, pendingTileHashesRef, scheduleBackdropRepaint, tileCacheRef],
  );

  const peekBackdropTileImage = useCallback(
    (hash: string): CanvasImageSource | null => {
      if (!hash) return null;
      const cached = tileCacheRef.current.peek(hash);
      return cached ? (cached as CanvasImageSource) : null;
    },
    [tileCacheRef],
  );

  const pinVisibleBackdropTiles = useCallback(
    (hashes: ReadonlySet<string>) => {
      tileCacheRef.current.pinKeys(hashes);
    },
    [tileCacheRef],
  );

  const clearLiveBackdropReference = useCallback(() => {
    liveBackdropSeqRef.current += 1;
    liveBackdropSourceRef.current = null;
    liveBackdropHashRef.current = null;
    setBackdropLiveImage(null);
  }, [liveBackdropHashRef, liveBackdropSeqRef, liveBackdropSourceRef, setBackdropLiveImage]);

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
  }, [backdropOverviewRef, docRef, getIdbAdapter, liveBackdropHashRef, liveBackdropSourceRef]);

  return {
    scheduleBackdropRepaint,
    setBackdropOverviewSafely,
    hydrateBackdropForDoc,
    resolveBackdropTileImage,
    peekBackdropTileImage,
    pinVisibleBackdropTiles,
    clearLiveBackdropReference,
    loadBackdropHighResImage,
  };
}

export interface UseBackdropAndAiDeps {
  pendingBackdropReplace: PendingBackdropReplaceState | null;
  setBackdropOverviewSafely: (nextSource: CanvasImageSource | null) => void;
  clearLiveBackdropReference: () => void;
  loadBackdropHighResImage: () => Promise<{
    source: CanvasImageSource;
    width: number;
    height: number;
    isNativeFullRes: boolean;
    release: () => void;
  } | null>;
  runMutation: (
    mutation: WorldMutation,
    options?: ApplyMutationOptions,
  ) => MutationResult;
  scheduleAutoSave: (docToSave: MapDocumentV1) => void;
  setTheme: (themeId: ThemeId) => void;
}

export function useBackdropAndAi(
  core: StudioCore,
  deps: UseBackdropAndAiDeps,
) {
  const {
    setDocument,
    setScene,
    setRevision,
    setNodesById,
    setBackdropImportState,
    setBackdropLiveImage,
    setBackdropVersion,
    setPolygonDraft,
    setGeoDraft,
    setMountedWorldbook,
    setAiCropRect,
    setAiAutoState,
    setBackdropAiHintDismissed,
    setTimelinePlaying,
    setRouteDraft,
    setSelection,
    setHighlightedEntityIds,
    setHighlightColors,
    setPendingBackdropReplace,
    docRef,
    docGenerationRef,
    sceneRef,
    revisionRef,
    viewportRef,
    highlightsRef,
    highlightColorsRef,
    nodesByIdRef,
    activeNodeIdRef,
    undoManagerRef,
    liveBackdropSourceRef,
    liveBackdropHashRef,
    liveBackdropSeqRef,
    activeBackdropIngestCountRef,
    toolSettingsRef,
    mountedWorldbookRef,
    aiAutoAbortRef,
    aiAutoRunIdRef,
    aiAutoRunningRef,
    bridgeRef,
    hasUserActedRef,
    getIdbAdapter,
    scheduleOrphanBlobGc,
    showToast,
    syncUndoFlags,
    syncRealmBrushDefault,
    animateViewportTo,
  } = core;
  const {
    pendingBackdropReplace,
    setBackdropOverviewSafely,
    clearLiveBackdropReference,
    loadBackdropHighResImage,
    runMutation,
    scheduleAutoSave,
    setTheme,
  } = deps;

  const switchToTracingOverlay = useCallback(() => {
    setTheme('tracing-overlay');
    showToast('已切换至「透明描图」风格，原图细节将忠实透出', 'success');
  }, [setTheme, showToast]);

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

      // Guard background orphan-blob GC while new backdrop + tile blobs are being written to IDB
      activeBackdropIngestCountRef.current += 1;
      let ingestGuardReleased = false;
      const releaseIngestGuard = () => {
        if (ingestGuardReleased) return;
        ingestGuardReleased = true;
        activeBackdropIngestCountRef.current = Math.max(
          0,
          activeBackdropIngestCountRef.current - 1,
        );
      };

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
          releaseIngestGuard();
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
            baseDoc.meta.title = sanitizeNonEmptyLabel(
              cleanTitle,
              baseDoc.meta.title,
              MAX_PERSISTED_TITLE_LENGTH,
            );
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

        const overviewDrawable = await decodeBlobToCanvasSource(result.overviewBlob);
        if (isStaleImport()) {
          releaseIngestGuard();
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
          })
          .finally(() => {
            releaseIngestGuard();
            // Trigger non-blocking orphan GC after debounced autosave persists the swapped backdrop
            // while protecting all in-memory + live backdrop hashes.
            if (!isStaleImport()) {
              scheduleOrphanBlobGc({
                delayMs: 1200,
                useIdleCallback: true,
                extraProtectedHashes: [
                  cleanBackdropHash,
                  ...(cleanBackdrop.tilePyramid?.overviewHash
                    ? [cleanBackdrop.tilePyramid.overviewHash]
                    : []),
                ],
              });
            }
          });
      } catch (err) {
        releaseIngestGuard();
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
      activeBackdropIngestCountRef,
      activeNodeIdRef,
      aiAutoAbortRef,
      aiAutoRunIdRef,
      aiAutoRunningRef,
      animateViewportTo,
      docGenerationRef,
      docRef,
      getIdbAdapter,
      hasUserActedRef,
      highlightColorsRef,
      highlightsRef,
      liveBackdropHashRef,
      liveBackdropSeqRef,
      liveBackdropSourceRef,
      nodesByIdRef,
      revisionRef,
      sceneRef,
      scheduleAutoSave,
      scheduleOrphanBlobGc,
      setAiAutoState,
      setAiCropRect,
      setBackdropAiHintDismissed,
      setBackdropImportState,
      setBackdropLiveImage,
      setBackdropOverviewSafely,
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
      showToast,
      syncRealmBrushDefault,
      syncUndoFlags,
      undoManagerRef,
      viewportRef,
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
    [docRef, importBackdropImage, setPendingBackdropReplace],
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
  }, [importBackdropImage, pendingBackdropReplace, setPendingBackdropReplace]);

  const cancelBackdropReplace = useCallback(() => {
    setPendingBackdropReplace(null);
  }, [setPendingBackdropReplace]);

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
    [docRef, hasUserActedRef, scheduleAutoSave, setBackdropVersion, setDocument],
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
    // Schedule non-blocking GC after debounced autosave flushes the backdrop removal
    scheduleOrphanBlobGc({ delayMs: 1200, useIdleCallback: true });
    showToast('已移除当前底图图片', 'info');
  }, [
    aiAutoAbortRef,
    aiAutoRunIdRef,
    aiAutoRunningRef,
    clearLiveBackdropReference,
    docRef,
    hasUserActedRef,
    revisionRef,
    scheduleAutoSave,
    scheduleOrphanBlobGc,
    setAiAutoState,
    setAiCropRect,
    setBackdropAiHintDismissed,
    setBackdropImportState,
    setBackdropOverviewSafely,
    setDocument,
    setRevision,
    showToast,
    syncUndoFlags,
    undoManagerRef,
  ]);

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
    [mountedWorldbookRef, setAiAutoState, setMountedWorldbook, showToast],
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
  }, [mountedWorldbookRef, setMountedWorldbook, showToast]);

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
        const safeRealmName = sanitizeNonEmptyLabel(
          r.name,
          `势力 ${realmColorIdx + 1}`,
          MAX_PERSISTED_LABEL_LENGTH,
        );
        const key = normEntityKey(safeRealmName);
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
            name: safeRealmName,
            type: 'kingdom',
            color: REALM_COLOR_PALETTE[realmColorIdx % REALM_COLOR_PALETTE.length],
            labelAnchor: r.position,
            summary:
              r.summary !== undefined ? sanitizeBoundedText(r.summary, 1000) : undefined,
            source: 'manual',
            allowAnyCanvas: true,
          },
        });
        realmColorIdx += 1;
        realmsAdded += 1;
      }

      for (const s of plan.settlementsToCreate) {
        const safeSettlementName = sanitizeNonEmptyLabel(
          s.name,
          `聚落 ${settlementsAdded + 1}`,
          MAX_PERSISTED_LABEL_LENGTH,
        );
        const key = normEntityKey(safeSettlementName);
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
          settlement: {
            ...s,
            name: safeSettlementName,
            ...(s.summary !== undefined
              ? { summary: sanitizeBoundedText(s.summary, 1000) }
              : {}),
          },
        });
        settlementsAdded += 1;
      }

      if (entityMutations.length > 0) {
        // Chunk batches <= 200 to satisfy world:batch schema limit on 300+ entry worldbooks
        for (let offset = 0; offset < entityMutations.length; offset += 200) {
          const batchSlice = entityMutations.slice(offset, offset + 200);
          const merged = applyMutation(
            workingDoc,
            {
              type: 'world:batch',
              mutations: batchSlice,
              summary: '世界书实体坐标合并',
            },
            { actor: 'user', recordLog: false },
          );
          workingDoc = merged.document;
          workingScene = merged.scene;
        }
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
        mutation:
          entityMutations.length > 0
            ? {
                type: 'world:batch',
                mutations: entityMutations.slice(0, 120),
                summary: summaryText,
              }
            : {
                type: 'meta:update',
                patch: {},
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
    },
    [
      bridgeRef,
      docRef,
      hasUserActedRef,
      mountedWorldbookRef,
      revisionRef,
      sceneRef,
      scheduleAutoSave,
      setDocument,
      setRevision,
      setScene,
      setTimelinePlaying,
      showToast,
      syncRealmBrushDefault,
      syncUndoFlags,
      toolSettingsRef,
      undoManagerRef,
    ],
  );

  const aiActions = useAiExtraction(core, {
    loadBackdropHighResImage,
    runMutation,
    scheduleAutoSave,
  });

  return {
    switchToTracingOverlay,
    importBackdropImage,
    requestReplaceCityBackdrop,
    confirmBackdropReplace,
    cancelBackdropReplace,
    updateBackdropConfig,
    removeBackdropImage,
    mountWorldbookText,
    mountWorldbookFile,
    clearMountedWorldbook,
    applyMountedWorldbookToWorld,
    ...aiActions,
  };
}
