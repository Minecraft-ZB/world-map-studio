/**
 * World Map Studio — Persistence, Autosave, Undo/Redo, Unified Mutation Pipeline & IDB Hydration
 *
 * Extracted cleanly from `useMapStudio.ts` with zero behavioral change.
 */

import { useCallback, useEffect } from 'react';
import {
  STREET_LAYOUT_EXTENSION_KEY,
  STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY,
  applyMutation,
  buildRenderScene,
  deepClone,
  switchSnapshot,
} from '../../engine';
import {
  applyUrlLayerVisibility,
  parseUrlLaunchOptions,
} from '../../integration';
import type {
  ApplyMutationOptions,
  AtlasManifest,
  MapDocumentV1,
  MutationResult,
  RenderScene,
  WorldMutation,
} from '../../schema';
import type { StudioCore } from './studioContext';
import {
  computeSceneFitViewport,
  hasDocumentManualEdits,
  inferMetersPerUnitFromScale,
  isSelectionValidInDoc,
  preserveViewPreferencesAcrossUndo,
  removeStreetLandmarkByEntityId,
  syncStreetLandmarkWithSettlement,
} from './studioHelpers';

export interface UsePersistenceAndUndoDeps {
  hydrateBackdropForDoc: (targetDoc: MapDocumentV1) => void;
}

export function usePersistenceAndUndo(
  core: StudioCore,
  deps: UsePersistenceAndUndoDeps,
) {
  const {
    setDocument,
    setScene,
    setRevision,
    setAtlasManifest,
    setNodesById,
    setRouteDraft,
    setSelection,
    setTimelinePlaying,
    setSaveState,
    configRef,
    docRef,
    docGenerationRef,
    lastSaveErrorToastRef,
    sceneRef,
    revisionRef,
    viewportRef,
    overlaysRef,
    modeRef,
    atlasManifestRef,
    nodesByIdRef,
    activeNodeIdRef,
    undoManagerRef,
    aiAutoRunningRef,
    bridgeRef,
    saveTimerRef,
    hasUserActedRef,
    getIdbAdapter,
    showToast,
    syncUndoFlags,
    syncRealmBrushDefault,
    animateViewportTo,
  } = core;
  const { hydrateBackdropForDoc } = deps;

  const syncActiveDocIntoAtlas = useCallback(
    (docToSync: MapDocumentV1) => {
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
          curNodeId === curManifest.rootNodeId &&
          curManifest.title !== docToSync.meta.title;
        if (
          titleChanged ||
          scaleChanged ||
          rootTitleChanged ||
          nextZIds !== curStub.zLayerIds
        ) {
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
    },
    [activeNodeIdRef, atlasManifestRef, nodesByIdRef, setAtlasManifest, setNodesById],
  );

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
    [
      activeNodeIdRef,
      atlasManifestRef,
      configRef,
      getIdbAdapter,
      lastSaveErrorToastRef,
      modeRef,
      nodesByIdRef,
      saveTimerRef,
      setSaveState,
      showToast,
      syncActiveDocIntoAtlas,
    ],
  );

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
    [
      animateViewportTo,
      atlasManifestRef,
      bridgeRef,
      docGenerationRef,
      docRef,
      nodesByIdRef,
      revisionRef,
      sceneRef,
      scheduleAutoSave,
      setDocument,
      setRevision,
      setRouteDraft,
      setScene,
      setSelection,
      syncRealmBrushDefault,
      syncUndoFlags,
      undoManagerRef,
      viewportRef,
    ],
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
    [
      bridgeRef,
      docRef,
      hasUserActedRef,
      revisionRef,
      sceneRef,
      scheduleAutoSave,
      setDocument,
      setRevision,
      setScene,
      setTimelinePlaying,
      syncRealmBrushDefault,
      syncUndoFlags,
      undoManagerRef,
    ],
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
  }, [
    aiAutoRunningRef,
    docRef,
    hydrateBackdropForDoc,
    overlaysRef,
    revisionRef,
    sceneRef,
    scheduleAutoSave,
    setDocument,
    setRevision,
    setScene,
    setSelection,
    setTimelinePlaying,
    showToast,
    syncRealmBrushDefault,
    syncUndoFlags,
    undoManagerRef,
  ]);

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
  }, [
    aiAutoRunningRef,
    docRef,
    hydrateBackdropForDoc,
    overlaysRef,
    revisionRef,
    sceneRef,
    scheduleAutoSave,
    setDocument,
    setRevision,
    setScene,
    setSelection,
    setTimelinePlaying,
    showToast,
    syncRealmBrushDefault,
    syncUndoFlags,
    undoManagerRef,
  ]);

  return {
    syncActiveDocIntoAtlas,
    scheduleAutoSave,
    replaceDocumentState,
    runMutation,
    recomputeTerrainHydrology,
    undo,
    redo,
  };
}

export interface UseDraftsAndHydrationDeps {
  importExportOpen: boolean;
  hydrateBackdropForDoc: (targetDoc: MapDocumentV1) => void;
  replaceAtlasState: (
    nextManifest: AtlasManifest,
    nextNodes: Record<string, MapDocumentV1>,
    targetNodeId?: string,
    reason?: 'generate' | 'import' | 'timeline',
  ) => void;
  replaceDocumentState: (
    nextDoc: MapDocumentV1,
    nextScene: RenderScene,
    reason: 'generate' | 'import' | 'timeline',
    options?: { resetUndo?: boolean; fitViewport?: boolean },
  ) => void;
  resetAtlasToSingleDoc: (nextDoc: MapDocumentV1) => void;
}

export function useDraftsAndHydration(
  core: StudioCore,
  deps: UseDraftsAndHydrationDeps,
) {
  const {
    setDocument,
    setScene,
    setAtlasManifest,
    setNodesById,
    setActiveNodeId,
    setImportExportOpen,
    setSaveState,
    setSavedDrafts,
    configRef,
    docRef,
    sceneRef,
    viewportRef,
    atlasManifestRef,
    nodesByIdRef,
    activeNodeIdRef,
    undoManagerRef,
    hasUserActedRef,
    getIdbAdapter,
    showToast,
    syncUndoFlags,
    syncRealmBrushDefault,
    commitViewport,
  } = core;
  const {
    importExportOpen,
    hydrateBackdropForDoc,
    replaceAtlasState,
    replaceDocumentState,
    resetAtlasToSingleDoc,
  } = deps;

  const refreshSavedDrafts = useCallback(async () => {
    try {
      const res = await getIdbAdapter().list({ limit: 30 });
      setSavedDrafts(res.items);
    } catch {
      setSavedDrafts([]);
    }
  }, [getIdbAdapter, setSavedDrafts]);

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
      hasUserActedRef,
      replaceAtlasState,
      replaceDocumentState,
      resetAtlasToSingleDoc,
      setImportExportOpen,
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
    activeNodeIdRef,
    atlasManifestRef,
    commitViewport,
    configRef,
    docRef,
    getIdbAdapter,
    hasUserActedRef,
    hydrateBackdropForDoc,
    nodesByIdRef,
    resetAtlasToSingleDoc,
    sceneRef,
    setActiveNodeId,
    setAtlasManifest,
    setDocument,
    setNodesById,
    setSaveState,
    setScene,
    syncRealmBrushDefault,
    syncUndoFlags,
    undoManagerRef,
    viewportRef,
  ]);

  // Refresh drafts list whenever modal opens
  useEffect(() => {
    if (importExportOpen) {
      void refreshSavedDrafts();
    }
  }, [importExportOpen, refreshSavedDrafts]);

  return {
    refreshSavedDrafts,
    loadSavedDraft,
    deleteSavedDraft,
  };
}
