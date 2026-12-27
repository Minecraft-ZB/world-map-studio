/**
 * World Map Studio — Timeline Chapters/Playback, Import/Export, Location Briefings,
 * Global Keyboard Shortcuts & Unmount Cleanup Hook
 *
 * Extracted cleanly from `useMapStudio.ts` with zero behavioral change.
 */

import { useCallback, useEffect } from 'react';
import {
  StorageAdapterError,
  WORLDMAP_FILE_EXTENSION,
  createLightweightSyncBundle,
  downloadTextFile,
  estimateExportSizes,
  exportWorldMapZip,
  importWorldMapFile,
  sanitizeDownloadFilename,
  triggerWorldMapFileOpen,
  type ImportFileLike,
  type ImportableWorldMapFile,
  type WorldMapImportResult,
} from '../../adapters';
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
} from '../../bridge';
import {
  buildRenderScene,
  createAtlasManifest,
  createSnapshot,
  deleteSnapshot,
  exportAtlasNodesToBaseMaps,
  hasUnsavedChangesComparedToActiveSnapshot,
  switchSnapshot,
  updateSnapshot,
} from '../../engine';
import { viewportTransformToState } from '../../renderer';
import {
  ATLAS_MANIFEST_FORMAT,
  serializeDocument,
  validateAtlasManifest,
  validateDocument,
  type AtlasManifest,
  type CreateSnapshotInput,
  type MapDocumentV1,
  type MapNodeParentAnchorRef,
  type RenderScene,
} from '../../schema';
import type {
  ImportExportTab,
  PendingSnapshotSwitchState,
} from '../types';
import type { StudioCore } from './studioContext';
import {
  TIMELINE_PLAYBACK_INTERVAL_MS,
  buildLocalFloorLandmarkBriefing,
  closeCanvasSource,
  getSnapshotById,
  inferMetersPerUnitFromScale,
  resolveActiveZLayer,
} from './studioHelpers';

import { saveHistory, type HistoryStatus } from '../../engine/atlas/history';
import { shareAtlas } from '../../engine/atlas/share';

export interface UseTimelineAndExportDeps {
  timelinePlaying: boolean;
  pendingSnapshotSwitch: PendingSnapshotSwitchState | null;
  replaceDocumentState: (
    nextDoc: MapDocumentV1,
    nextScene: RenderScene,
    reason: 'generate' | 'import' | 'timeline',
    options?: { resetUndo?: boolean; fitViewport?: boolean },
  ) => void;
  replaceAtlasState: (
    nextManifest: AtlasManifest,
    nextNodes: Record<string, MapDocumentV1>,
    targetNodeId?: string,
    reason?: 'generate' | 'import' | 'timeline',
  ) => HistoryStatus | undefined;
  resetAtlasToSingleDoc: (nextDoc: MapDocumentV1) => void;
  scheduleAutoSave: (docToSave: MapDocumentV1) => void;
}

export function useTimelineAndExport(
  core: StudioCore,
  deps: UseTimelineAndExportDeps,
) {
  const {
    setDocument,
    setRevision,
    setTimelinePlaying,
    setPendingSnapshotSwitch,
    setImportExportOpen,
    setImportExportTab,
    docRef,
    sceneRef,
    revisionRef,
    viewportRef,
    modeRef,
    atlasManifestRef,
    nodesByIdRef,
    activeNodeIdRef,
    undoManagersByNodeRef,
    undoManagerRef,
    backdropOverviewRef,
    liveBackdropSourceRef,
    liveBackdropHashRef,
    tileCacheRef,
    backdropRepaintRafRef,
    aiAutoAbortRef,
    aiAutoRunIdRef,
    aiAutoRunningRef,
    aiGeoAbortRef,
    aiGeoRunIdRef,
    aiGeoRunningRef,
    bridgeRef,
    saveTimerRef,
    toastTimerRef,
    hasUserActedRef,
    getIdbAdapter,
    getLocalFileAdapter,
    showToast,
    syncUndoFlags,
    cancelViewportAnimation,
  } = core;

  const {
    timelinePlaying,
    pendingSnapshotSwitch,
    replaceDocumentState,
    replaceAtlasState,
    resetAtlasToSingleDoc,
    scheduleAutoSave,
  } = deps;

  /* ---- Timeline Chapters & Playback ---- */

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
    [
      bridgeRef,
      docRef,
      hasUserActedRef,
      revisionRef,
      scheduleAutoSave,
      setDocument,
      setRevision,
      showToast,
      syncUndoFlags,
      undoManagerRef,
    ],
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
    [
      bridgeRef,
      docRef,
      hasUserActedRef,
      replaceDocumentState,
      showToast,
      syncUndoFlags,
      undoManagerRef,
    ],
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
    [
      bridgeRef,
      docRef,
      hasUserActedRef,
      revisionRef,
      scheduleAutoSave,
      setDocument,
      setRevision,
      showToast,
      syncUndoFlags,
      undoManagerRef,
    ],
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
    [
      bridgeRef,
      docRef,
      hasUserActedRef,
      replaceDocumentState,
      revisionRef,
      scheduleAutoSave,
      setDocument,
      setRevision,
      setTimelinePlaying,
      showToast,
      syncUndoFlags,
      undoManagerRef,
    ],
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
    [
      docRef,
      modeRef,
      setPendingSnapshotSwitch,
      setTimelinePlaying,
      switchTimelineSnapshot,
    ],
  );

  const resolveSnapshotSwitchOverwrite = useCallback(() => {
    if (!pendingSnapshotSwitch) return;
    const {
      activeSnapshotId,
      activeLabel,
      targetSnapshotId,
      targetLabel,
      resumePlayback,
    } = pendingSnapshotSwitch;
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
  }, [
    docRef,
    pendingSnapshotSwitch,
    setPendingSnapshotSwitch,
    setTimelinePlaying,
    showToast,
    switchTimelineSnapshot,
  ]);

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
    [
      docRef,
      pendingSnapshotSwitch,
      setPendingSnapshotSwitch,
      setTimelinePlaying,
      showToast,
      switchTimelineSnapshot,
    ],
  );

  const resolveSnapshotSwitchDiscard = useCallback(() => {
    if (!pendingSnapshotSwitch) return;
    const { targetSnapshotId, resumePlayback } = pendingSnapshotSwitch;
    setPendingSnapshotSwitch(null);
    switchTimelineSnapshot(targetSnapshotId, { silent: Boolean(resumePlayback) });
    if (resumePlayback) {
      setTimelinePlaying(true);
    }
  }, [
    pendingSnapshotSwitch,
    setPendingSnapshotSwitch,
    setTimelinePlaying,
    switchTimelineSnapshot,
  ]);

  const cancelSnapshotSwitch = useCallback(() => {
    setPendingSnapshotSwitch(null);
  }, [setPendingSnapshotSwitch]);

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
  }, [
    docRef,
    modeRef,
    setPendingSnapshotSwitch,
    setTimelinePlaying,
    showToast,
    switchTimelineSnapshot,
    timelinePlaying,
  ]);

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
  }, [docRef, setTimelinePlaying, switchTimelineSnapshot, timelinePlaying]);

  /* ---- Import / Export & Location Briefing ---- */

  const openImportExport = useCallback(
    (tab: ImportExportTab = 'project') => {
      setImportExportTab(tab);
      setImportExportOpen(true);
    },
    [setImportExportOpen, setImportExportTab],
  );

  const closeImportExport = useCallback(() => {
    setImportExportOpen(false);
  }, [setImportExportOpen]);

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
  }, [activeNodeIdRef, atlasManifestRef, docRef, nodesByIdRef, viewportRef]);

  const exportProjectFile = useCallback(async () => {
    try {
      const docToExport: MapDocumentV1 = {
        ...docRef.current,
        view: {
          ...docRef.current.view,
          viewport: viewportTransformToState(viewportRef.current),
        },
      };
      await getLocalFileAdapter().save(docToExport, {
        extension: WORLDMAP_FILE_EXTENSION,
      });
      showToast('已导出原生无损工程文件 (.worldmap.json)', 'success');
    } catch (err) {
      showToast(err instanceof Error ? err.message : '导出工程文件失败', 'error');
    }
  }, [docRef, getLocalFileAdapter, showToast, viewportRef]);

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
      showToast(
        err instanceof Error ? err.message : '导出 WorldLoom 基准底图失败',
        'error',
      );
    }
  }, [docRef, getLocalFileAdapter, sceneRef, showToast, viewportRef]);

  const exportZipArchive = useCallback(async (mode:'personal'|'share'='personal') => {
    try {
      const { manifest, nodes } = buildCurrentAtlasSnapshot();
      const res = await exportWorldMapZip({
        ...(mode==='share' ? shareAtlas(manifest, nodes)
          : { manifest: saveHistory(manifest, nodes, undoManagersByNodeRef.current), nodes }),
        blobStore: getIdbAdapter(),
        triggerDownload: true,
      });
      const size=res.byteSize<1048576 ? Math.ceil(res.byteSize/1024)+' KB' : (res.byteSize/1048576).toFixed(2)+' MB';
      const label=mode==='share'?'分享副本':'自用工程';
      const summary=`${label}已导出（${res.nodeCount} 张地图，${size}）`;
      const inline=new Set(Object.values(nodes).flatMap(d=>Object.values(d.assets).filter(a=>a.dataUrl).map(a=>a.hash)));
      const missing=res.missingAssetHashes.filter(hash=>!inline.has(hash)).length;
      if(missing)showToast(`${summary}，缺少 ${missing} 项图片资源，请检查底图原件后再使用。`,'warning',{durationMs:9000});
      else showToast(summary+(mode==='share'?'，原工程和撤销记录未改动。':`，含 ${res.assetCount} 项外部图片资源。`),'success');
    } catch (err) {
      showToast(
        err instanceof Error ? err.message : '导出 .worldmap.zip 失败',
        'error',
      );
    }
  }, [buildCurrentAtlasSnapshot, getIdbAdapter, showToast, undoManagersByNodeRef]);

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
    [buildCurrentAtlasSnapshot, docRef, getIdbAdapter, showToast],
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
    [buildCurrentAtlasSnapshot, docRef, getIdbAdapter, showToast],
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
    [buildCurrentAtlasSnapshot, getIdbAdapter, nodesByIdRef],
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
    [docRef, sceneRef],
  );

  const applyUnifiedImportResult = useCallback(
    (res: WorldMapImportResult): { ok: boolean; error?: string; warnings?: string[] } => {
      if (!res.ok) {
        return { ok: false, error: res.message };
      }

      hasUserActedRef.current = true;
      const warnings = res.warnings.map((w) => w.message);

      if (res.format === 'worldmap-zip') {
        const history = replaceAtlasState(res.manifest, res.nodes, res.manifest.activeNodeId, 'import');
        if (history === 'skipped') warnings.push('撤销记录与当前工程不符，已保留地图并跳过历史。');
        const nodeCount = Object.keys(res.nodes).length;
        const assetCount = res.assets.size;
        const successText = `已导入工程包「${res.manifest.title}」（${nodeCount} 张地图，${assetCount} 项二进制资产）` +
          (history === 'restored' ? '，已恢复撤销与重做' : history === 'skipped' ? '，不匹配的历史已跳过' : '');
        showToast(
          warnings.length > 0
            ? `${successText}（含 ${warnings.length} 条兼容提示）`
            : successText,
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
        warnings.length > 0
          ? `${successText}（含 ${warnings.length} 条兼容提示）`
          : successText,
        warnings.length > 0 ? 'warning' : 'success',
      );
      return { ok: true, warnings };
    },
    [
      hasUserActedRef,
      replaceAtlasState,
      replaceDocumentState,
      resetAtlasToSingleDoc,
      showToast,
    ],
  );

  const tryParseMultiNodeJsonFallback = useCallback(
    async (
      file: ImportFileLike | ImportableWorldMapFile,
    ): Promise<{ ok: boolean; error?: string; warnings?: string[] } | null> => {
      try {
        const lowerName = (
          'name' in file && typeof file.name === 'string' ? file.name : ''
        ).toLowerCase();
        if (lowerName.endsWith('.zip') || lowerName.endsWith('.worldmap.zip')) {
          return null;
        }
        const text = await file.text();
        const raw: unknown = JSON.parse(text);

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
          replaceAtlasState(
            mCheck.manifest,
            validatedNodes,
            mCheck.manifest.activeNodeId,
            'import',
          );
          showToast(
            `已导入轻量图谱同步包「${mCheck.manifest.title}」（共 ${Object.keys(validatedNodes).length} 张）`,
            warnings.length > 0 ? 'warning' : 'success',
          );
          return { ok: true, warnings };
        }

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

          const assignedNodeIds: string[] = [manifest.rootNodeId];
          const worldKeyToNodeId = new Map<string, string>([
            [rootWorldKey, manifest.rootNodeId],
          ]);
          const usedNodeIds = new Set<string>([manifest.rootNodeId]);

          for (let i = 1; i < docs.length; i++) {
            const atlasExt = docs[i].extensions?.['wms.atlas'] as
              | {
                  nodeId?: string;
                  parentNodeId?: string;
                  parentAnchorRef?: MapNodeParentAnchorRef;
                  generatorId?: string;
                }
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
    [hasUserActedRef, replaceAtlasState, showToast],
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

  /* ---- Clean up timers, animation frames & GPU bitmap caches on unmount ---- */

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
  }, [
    aiAutoAbortRef,
    aiAutoRunIdRef,
    aiAutoRunningRef,
    aiGeoAbortRef,
    aiGeoRunIdRef,
    aiGeoRunningRef,
    backdropOverviewRef,
    backdropRepaintRafRef,
    cancelViewportAnimation,
    liveBackdropHashRef,
    liveBackdropSourceRef,
    saveTimerRef,
    tileCacheRef,
    toastTimerRef,
  ]);

  return {
    createTimelineSnapshot,
    switchTimelineSnapshot,
    updateTimelineSnapshot,
    deleteTimelineSnapshot,
    requestSwitchTimelineSnapshot,
    resolveSnapshotSwitchOverwrite,
    resolveSnapshotSwitchSaveAsNew,
    resolveSnapshotSwitchDiscard,
    cancelSnapshotSwitch,
    toggleTimelinePlayback,
    openImportExport,
    closeImportExport,
    exportProjectFile,
    exportBaseMapFile,
    exportZipArchive,
    exportLightweightSyncBundle,
    exportLightweightWorldLoomBundle,
    estimateAtlasExportSizes,
    generateLocationBriefing,
    importProjectFileBlob,
    importProjectFileViaPicker,
  };
}
