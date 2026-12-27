import { updateTerrainRoutes } from './terrainRoutes';
/**
 * World Map Studio — AI Visual Extraction, 1:1 Drag-Crop & Auto Geography Extraction Hook
 *
 * Extracted cleanly from `useMapStudio.ts` with zero behavioral change.
 */

import { useCallback } from 'react';
import {
  formatWorldbookContextForAiGeography,
  planAiExtractMergeMutations,
  runAutoAiGeographyExtraction,
  runAutoAiMapExtraction,
  type AiAutoExtractionMode,
  type AiExtractMergePlan,
  type AiMapExtractPayload,
  type AiVisionProviderConfig,
  type RunAutoAiMapExtractionSummary,
} from '../../adapters';
import {
  applyMutation,
  buildRenderScene,
  deepClone,
  sculptGeographyFromFeatures,
} from '../../engine';
import { resolveBackdropBounds } from '../../renderer';
import type {
  ApplyMutationOptions,
  BBox,
  MapDocumentV1,
  MutationResult,
  SingleWorldMutation,
  WorldMutation,
} from '../../schema';
import type { StudioCore } from './studioContext';
import { resolveActiveBackdrop, resolveActiveZLayer } from './studioHelpers';

export interface UseAiExtractionDeps {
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
}

export function useAiExtraction(
  core: StudioCore,
  deps: UseAiExtractionDeps,
) {
  const {
    setDocument,
    setScene,
    setRevision,
    setPolygonDraft,
    setGeoDraft,
    setRouteDraft,
    setAiExtractOpen,
    setAiCropMode,
    setAiCropRect,
    setAiAutoState,
    setAiAutoChunkLogs,
    setAiGeoState,
    setBackdropAiHintDismissed,
    setTimelinePlaying,
    docRef,
    sceneRef,
    revisionRef,
    activeNodeIdRef,
    undoManagerRef,
    mountedWorldbookRef,
    aiAutoStateRef,
    aiAutoAbortRef,
    aiAutoRunIdRef,
    aiAutoRunningRef,
    aiGeoAbortRef,
    aiGeoRunIdRef,
    aiGeoRunningRef,
    bridgeRef,
    hasUserActedRef,
    showToast,
    syncUndoFlags,
    syncRealmBrushDefault,
  } = core;
  const { loadBackdropHighResImage, runMutation, scheduleAutoSave } = deps;

  const openAiExtract = useCallback(() => {
    setAiCropMode(false);
    setAiExtractOpen(true);
  }, [setAiCropMode, setAiExtractOpen]);

  const closeAiExtract = useCallback(() => {
    setAiExtractOpen(false);
  }, [setAiExtractOpen]);

  const startAiCropSelection = useCallback(() => {
    setAiExtractOpen(false);
    setAiCropMode(true);
    setPolygonDraft([]);
    setGeoDraft([]);
    setRouteDraft(null);
    showToast('请在画布上按住左键拖框选择要 1:1 裁切的局部区域（按 Esc 取消）', 'info');
  }, [
    setAiCropMode,
    setAiExtractOpen,
    setGeoDraft,
    setPolygonDraft,
    setRouteDraft,
    showToast,
  ]);

  const completeAiCropSelection = useCallback(
    (worldRect: BBox) => {
      setAiCropRect(worldRect);
      setAiCropMode(false);
      setAiExtractOpen(true);
      showToast('已框选局部区域，可直接导出 1:1 原像素参考图与提示词', 'success');
    },
    [setAiCropMode, setAiCropRect, setAiExtractOpen, showToast],
  );

  const cancelAiCropSelection = useCallback(() => {
    setAiCropMode(false);
    setAiExtractOpen(true);
  }, [setAiCropMode, setAiExtractOpen]);

  const clearAiCropRect = useCallback(() => {
    setAiCropRect(null);
  }, [setAiCropRect]);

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
    [docRef, runMutation, sceneRef, showToast],
  );

  const dismissBackdropAiHint = useCallback(() => {
    setBackdropAiHintDismissed(true);
  }, [setBackdropAiHintDismissed]);

  const setAiAutoMode = useCallback(
    (mode: AiAutoExtractionMode) => {
      setAiAutoState((prev) => (prev.mode === mode ? prev : { ...prev, mode }));
    },
    [setAiAutoState],
  );

  const setAiAutoKnownPlaces = useCallback(
    (places: string[], worldbookName: string | null) => {
      setAiAutoState((prev) => ({
        ...prev,
        knownPlaces: places,
        worldbookName,
      }));
    },
    [setAiAutoState],
  );

  const clearAiAutoSummary = useCallback(() => {
    setAiAutoState((prev) => ({
      ...prev,
      summary: null,
      progress: prev.running ? prev.progress : null,
    }));
    setAiAutoChunkLogs([]);
  }, [setAiAutoChunkLogs, setAiAutoState]);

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
  }, [aiAutoAbortRef, setAiAutoState]);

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
              {
                chunkBounds: result.chunkBounds ?? result.worldBounds,
                isMacro: result.isMacro,
              },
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
              statusMessage: checkpointSummary ? '已保留已识别成果' : msg,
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
      activeNodeIdRef,
      aiAutoAbortRef,
      aiAutoRunIdRef,
      aiAutoRunningRef,
      aiAutoStateRef,
      bridgeRef,
      docRef,
      hasUserActedRef,
      loadBackdropHighResImage,
      revisionRef,
      sceneRef,
      scheduleAutoSave,
      setAiAutoChunkLogs,
      setAiAutoState,
      setDocument,
      setRevision,
      setScene,
      setTimelinePlaying,
      showToast,
      syncRealmBrushDefault,
      syncUndoFlags,
      undoManagerRef,
    ],
  );

  const clearAiGeoStatus = useCallback(() => {
    setAiGeoState((prev) => ({
      ...prev,
      lastResult: null,
      lastError: null,
      statusMessage: prev.running ? prev.statusMessage : null,
    }));
  }, [setAiGeoState]);

  const stopAutoAiGeographyExtraction = useCallback(() => {
    if (aiGeoAbortRef.current && !aiGeoAbortRef.current.signal.aborted) {
      aiGeoAbortRef.current.abort();
      setAiGeoState((prev) =>
        prev.running
          ? { ...prev, statusMessage: '正在取消 AI 自然地理提取...' }
          : prev,
      );
    }
  }, [aiGeoAbortRef, setAiGeoState]);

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

        const finalDoc = updateTerrainRoutes(sculpted.document, sculpted.scene).document;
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
          changedLayers: ['terrain', 'biomes', 'water', 'routes'],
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
    [
      activeNodeIdRef,
      aiAutoRunningRef,
      aiGeoAbortRef,
      aiGeoRunIdRef,
      aiGeoRunningRef,
      bridgeRef,
      docRef,
      hasUserActedRef,
      loadBackdropHighResImage,
      mountedWorldbookRef,
      revisionRef,
      sceneRef,
      scheduleAutoSave,
      setAiGeoState,
      setDocument,
      setRevision,
      setScene,
      setTimelinePlaying,
      showToast,
      syncUndoFlags,
      undoManagerRef,
    ],
  );

  return {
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
