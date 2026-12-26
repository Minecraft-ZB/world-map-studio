/**
 * World Map Studio — Atlas Persistence & Drafts Hook (`useAtlasPersistence.ts`)
 *
 * Extracted from `useMapStudio.ts` (Wave 2 Slice D decomposition).
 * Manages debounced IndexedDB/MemoryStorage autosave with:
 * - monotonic `saveSeqRef` guard (prevents slow Save #1 from masking Save #2 error)
 * - `dirtyNodeIdsRef` incremental dirty-node persistence via `adapter.saveAtlas(..., { dirtyNodeIds })`
 * - persistent `'error'` & `'memory-only'` volatile-fallback surfacing
 * - draft list refresh, sequence-guarded draft loading, and deletion
 */

import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import type { IndexedDbStorageAdapter } from '../../adapters';
import { buildRenderScene } from '../../engine';
import type {
  AppMode,
  AtlasManifest,
  MapDocumentV1,
  MapSummary,
} from '../../schema';
import type {
  SaveIndicatorState,
  StudioRuntimeConfig,
  StudioToast,
} from '../types';

export interface AtlasPersistenceOps {
  replaceAtlasState: (
    nextManifest: AtlasManifest,
    nextNodes: Record<string, MapDocumentV1>,
    targetNodeId?: string,
    reason?: 'generate' | 'import' | 'timeline',
  ) => void;
  resetAtlasToSingleDoc: (nextDoc: MapDocumentV1) => void;
  replaceDocumentState: (
    nextDoc: MapDocumentV1,
    nextScene: ReturnType<typeof buildRenderScene>,
    reason: 'generate' | 'import' | 'timeline',
    options?: { resetUndo?: boolean; fitViewport?: boolean },
  ) => void;
}

export interface UseAtlasPersistenceParams {
  getIdbAdapter: () => IndexedDbStorageAdapter;
  syncActiveDocIntoAtlas: (docToSync: MapDocumentV1) => void;
  showToast: (message: string, tone?: StudioToast['tone']) => void;
  atlasOpsRef: MutableRefObject<AtlasPersistenceOps | null>;

  modeRef: MutableRefObject<AppMode>;
  configRef: MutableRefObject<StudioRuntimeConfig>;
  docRef: MutableRefObject<MapDocumentV1>;
  nodesByIdRef: MutableRefObject<Record<string, MapDocumentV1>>;
  atlasManifestRef: MutableRefObject<AtlasManifest>;
  activeNodeIdRef: MutableRefObject<string>;
  hasUserActedRef: MutableRefObject<boolean>;
  isMountedRef: MutableRefObject<boolean>;

  saveTimerRef: MutableRefObject<ReturnType<typeof setTimeout> | null>;
  saveSeqRef: MutableRefObject<number>;
  saveStateRef: MutableRefObject<SaveIndicatorState>;
  dirtyNodeIdsRef: MutableRefObject<Set<string>>;
  draftLoadSeqRef: MutableRefObject<number>;

  setSaveState: Dispatch<SetStateAction<SaveIndicatorState>>;
  setSavedDrafts: Dispatch<SetStateAction<MapSummary[]>>;
  setImportExportOpen: Dispatch<SetStateAction<boolean>>;
}

export function useAtlasPersistence(p: UseAtlasPersistenceParams) {
  const {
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
  } = p;

  const scheduleAutoSave = useCallback(
    (docToSave: MapDocumentV1) => {
      const dirtyId = activeNodeIdRef.current;
      dirtyNodeIdsRef.current.add(dirtyId);
      syncActiveDocIntoAtlas(docToSave);

      // Strictly never overwrite user's personal drafts in embed or viewer mode
      if (modeRef.current !== 'editor' || configRef.current.mode === 'embed') {
        return;
      }
      if (saveTimerRef.current !== null) {
        clearTimeout(saveTimerRef.current);
      }
      setSaveState('saving');
      const seq = ++saveSeqRef.current;
      saveTimerRef.current = setTimeout(() => {
        saveTimerRef.current = null;
        const adapter = getIdbAdapter();
        const latestActiveDoc = docRef.current;
        const allNodes = {
          ...nodesByIdRef.current,
          [activeNodeIdRef.current]: latestActiveDoc,
        };
        const dirtySnapshot = Array.from(dirtyNodeIdsRef.current);
        const hasMultiNode = Object.keys(allNodes).length > 1;
        const savePromise = hasMultiNode
          ? adapter.saveAtlas(atlasManifestRef.current, allNodes, {
              dirtyNodeIds: dirtySnapshot,
            })
          : adapter.save(latestActiveDoc);

        void savePromise
          .then(() => {
            if (!isMountedRef.current || seq !== saveSeqRef.current) return;
            for (const nid of dirtySnapshot) {
              dirtyNodeIdsRef.current.delete(nid);
            }
            if (adapter.isFallbackActive?.()) {
              if (saveStateRef.current !== 'memory-only') {
                showToast(
                  '浏览器本地存储不可用，当前仅内存暂存；关闭页面将丢失改动，请及时导出备份',
                  'warning',
                );
              }
              setSaveState('memory-only');
            } else {
              setSaveState('saved');
            }
          })
          .catch(() => {
            if (!isMountedRef.current || seq !== saveSeqRef.current) return;
            if (saveStateRef.current !== 'error') {
              showToast(
                '本地自动保存失败（可能是存储配额已满），请立即点击「导入导出」备份工程',
                'error',
              );
            }
            setSaveState('error');
          });
      }, 650);
    },
    [
      activeNodeIdRef,
      atlasManifestRef,
      configRef,
      dirtyNodeIdsRef,
      docRef,
      getIdbAdapter,
      isMountedRef,
      modeRef,
      nodesByIdRef,
      saveSeqRef,
      saveStateRef,
      saveTimerRef,
      setSaveState,
      showToast,
      syncActiveDocIntoAtlas,
    ],
  );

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
      const loadSeq = ++draftLoadSeqRef.current;
      try {
        hasUserActedRef.current = true;
        const adapter = getIdbAdapter();
        const loadedAtlas = await adapter.loadAtlas(id);
        if (!isMountedRef.current || loadSeq !== draftLoadSeqRef.current) return;
        if (loadedAtlas && Object.keys(loadedAtlas.nodes).length > 0) {
          atlasOpsRef.current?.replaceAtlasState(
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
        if (!isMountedRef.current || loadSeq !== draftLoadSeqRef.current) return;
        const rebuilt = buildRenderScene(loaded);
        atlasOpsRef.current?.resetAtlasToSingleDoc(loaded);
        atlasOpsRef.current?.replaceDocumentState(loaded, rebuilt, 'import', {
          resetUndo: true,
          fitViewport: true,
        });
        setImportExportOpen(false);
        showToast(`已载入草稿「${loaded.meta.title}」`, 'success');
      } catch (err) {
        if (!isMountedRef.current || loadSeq !== draftLoadSeqRef.current) return;
        const msg = err instanceof Error ? err.message : '读取草稿失败';
        showToast(msg, 'error');
      }
    },
    [
      atlasOpsRef,
      draftLoadSeqRef,
      getIdbAdapter,
      hasUserActedRef,
      isMountedRef,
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

  return {
    scheduleAutoSave,
    refreshSavedDrafts,
    loadSavedDraft,
    deleteSavedDraft,
  };
}
