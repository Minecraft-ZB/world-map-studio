/**
 * World Map Studio — Entity & World Mutations, Smart Road Completion,
 * Era Settlements, Scale Calibration & World Regeneration Hook
 *
 * Extracted cleanly from `useMapStudio.ts` with zero behavioral change.
 */

import { decodeMapRaster } from '../../adapters/mapRaster';
import { worldbookPlan } from '../../adapters/worldbook/reconstruction';
import { createDefaultGeneratorParams } from '../../schema';
import { reconstructWorld } from './reconstructWorld';
import { updateTerrainRoutes } from './terrainRoutes';
import { useCallback } from 'react';
import { buildGeographySculptPlanFromWorldbook } from '../../adapters';
import {
  buildRenderScene,
  generateDocument,
  planSmartRoadNetwork,
  populateEraRuralSettlements,
  type PreferredRoadPair,
} from '../../engine';
import {
  resolveBackdropBounds,
  shouldRenderReliefStamps,
} from '../../renderer';
import type {
  ApplyMutationOptions,
  EraPresetId,
  GeneratorParams,
  LayerId,
  LayerToggleId,
  LayerVisibility,
  MapDocumentV1,
  MutationResult,
  OptionalLayerId,
  RenderScene,
  RoadDensityTier,
  ScaleUpdateMutation,
  SingleWorldMutation,
  ThemeId,
  Vec2,
  WorldMutation,
} from '../../schema';
import type { PendingRegenerateState } from '../types';
import type { StudioCore } from './studioContext';
import {
  ERA_TOAST_LABELS,
  OPTIONAL_LAYER_DEFAULTS,
  ROAD_DENSITY_TOAST_LABELS,
  generateRandomSeed,
  hasDocumentManualEdits,
  resolveActiveBackdrop,
  resolveActiveZLayer,
} from './studioHelpers';

export interface UseEntityMutationsDeps {
  pendingRegenerate: PendingRegenerateState | null;
  runMutation: (
    mutation: WorldMutation,
    options?: ApplyMutationOptions,
  ) => MutationResult;
  scheduleAutoSave: (docToSave: MapDocumentV1) => void;
  replaceDocumentState: (
    nextDoc: MapDocumentV1,
    nextScene: RenderScene,
    reason: 'generate' | 'import' | 'timeline',
    options?: { resetUndo?: boolean; fitViewport?: boolean },
  ) => void;
  resetAtlasToSingleDoc: (nextDoc: MapDocumentV1) => void;
}

export function useEntityMutations(
  core: StudioCore,
  deps: UseEntityMutationsDeps,
) {
  const {
    setDocument,
    undoManagerRef,
    syncUndoFlags,
    setPolygonDraft,
    setGeoDraft,
    setScalePopoverOpen,
    setTwoPointCalibration,
    setAiCropMode,
    setAiAutoState,
    setGenerateDrawerOpen,
    setTimelinePlaying,
    setActiveToolState,
    setToolSettings,
    setRouteDraft,
    setHighlightedEntityIds,
    setHighlightColors,
    setPendingRegenerate,
    docRef,
    sceneRef,
    highlightsRef,
    highlightColorsRef,
    atlasManifestRef,
    nodesByIdRef,
    toolSettingsRef,
    mountedWorldbookRef,
    aiAutoAbortRef,
    aiAutoRunIdRef,
    aiAutoRunningRef,
    hasUserActedRef,
    showToast,
  } = core;
  const {
    pendingRegenerate,
    runMutation,
    scheduleAutoSave,
    replaceDocumentState,
    resetAtlasToSingleDoc,
  } = deps;

  /* ---- Theme, Era Preset & Layer Visibility ---- */

  const { setScene, setRevision, revisionRef } = core;
  const toggleCityProjection = useCallback(() => {
    const prev = docRef.current;
    if (!sceneRef.current.streetLayout) return;
    const next: MapDocumentV1 = {
      ...prev, view: { ...prev.view, cityProjection: prev.view.cityProjection === 'birdseye' ? 'plan' : 'birdseye' },
    };
    hasUserActedRef.current = true;
    docRef.current = next;
    sceneRef.current = buildRenderScene(next);
    setScene(sceneRef.current);
    setDocument(next);
    setRevision(++revisionRef.current);
    scheduleAutoSave(next);
  }, [docRef, hasUserActedRef, revisionRef, scheduleAutoSave, sceneRef, setDocument, setRevision, setScene]);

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
    [docRef, hasUserActedRef, scheduleAutoSave, setDocument],
  );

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
    [docRef, hasUserActedRef, sceneRef, scheduleAutoSave, setDocument],
  );

  /* ---- Smart Road Completion & Era Rural Settlements ---- */

  const resolvePreferredPairsFromWorldbook = useCallback(
    (docForBounds: MapDocumentV1, sceneForBounds: RenderScene): PreferredRoadPair[] => {
      const wb = mountedWorldbookRef.current;
      if (!wb || wb.routes.length === 0) return [];
      const curLayer = resolveActiveZLayer(docForBounds);
      const curBd = resolveActiveBackdrop(docForBounds, curLayer);
      const backdropBounds = curBd
        ? resolveBackdropBounds(curBd, sceneForBounds.width, sceneForBounds.height)
        : undefined;
      return buildGeographySculptPlanFromWorldbook(
        wb,
        sceneForBounds.width,
        sceneForBounds.height,
        backdropBounds,
      ).preferredRoutePairs;
    },
    [mountedWorldbookRef],
  );

  const setEraPreset = useCallback((preset: EraPresetId) => {
    const cur = docRef.current;
    if (cur.view.eraPreset === preset) return;
    hasUserActedRef.current = true;
    const next = { ...cur, view: { ...cur.view, eraPreset: preset } };
    if(preset==='modern'&&!cur.generator.params.modernExtent&&!cur.view.backdrop&&(!cur.scaleKind||cur.scaleKind==='world'||cur.scaleKind==='region')){
      next.generator={...cur.generator,params:{...cur.generator.params,modernExtent:'world'}};
    }
    const scene = sceneRef.current;
    if (scene.streetLayout || (cur.view.backdrop && !scene.hasSculptedTerrain) ||
        !scene.landmasses.length || cur.layers.settlements.length < 2) {
      docRef.current = next;
      setDocument(next);
      scheduleAutoSave(next);
      return;
    }
    const updated = updateTerrainRoutes(next, scene,
      resolvePreferredPairsFromWorldbook(next, scene), toolSettingsRef.current.roadDensity);
    undoManagerRef.current.push(updated.document);
    syncUndoFlags();
    replaceDocumentState(updated.document, updated.scene, 'timeline');
  }, [docRef, hasUserActedRef, replaceDocumentState, resolvePreferredPairsFromWorldbook,
    sceneRef, scheduleAutoSave, setDocument, syncUndoFlags, toolSettingsRef, undoManagerRef]);

  const smartCompleteRoadNetwork = useCallback(
    (options?: {
      density?: RoadDensityTier;
    }): {
      created: number;
      skipped: number;
    } => {
      const curDoc = docRef.current;
      const curScene = sceneRef.current;
      if (curDoc.layers.settlements.length < 2) {
        showToast('地图上至少需要 2 座城镇才能智能补全路网', 'warning');
        return { created: 0, skipped: 0 };
      }

      const density: RoadDensityTier =
        options?.density ?? toolSettingsRef.current.roadDensity ?? 'standard';
      const densityLabel = ROAD_DENSITY_TOAST_LABELS[density] ?? '标准路网';
      const preferredPairs = resolvePreferredPairsFromWorldbook(curDoc, curScene);
      const curEra: EraPresetId = curDoc.view.eraPreset ?? 'fantasy';

      const plan = planSmartRoadNetwork(curDoc, curScene, {
        density,
        preferredPairs: preferredPairs.length > 0 ? preferredPairs : undefined,
        eraPreset: curEra,
      });
      const upgrades = plan.upgradeRouteIds ?? [];
      if (!plan.routesToCreate.length && !upgrades.length) {
        showToast(
          plan.skippedExistingPairs > 0
            ? `当前「${densityLabel}」档位的邻近城镇已全部连通（跳过 ${plan.skippedExistingPairs} 对已连通城对）`
            : '当前暂无需要补全的邻城路线',
          'info',
        );
        return { created: 0, skipped: plan.skippedExistingPairs };
      }

      const mutations: SingleWorldMutation[] = plan.routesToCreate.map((route) => ({
        type: 'route:create',
        route,
      }));
      for (const id of upgrades) {
        mutations.push({type: 'route:update', id, patch: { kind: 'railway' }});
      }
      const summary = `按「${densityLabel}」补全 ${plan.routesToCreate.length} 条路线，升级 ${upgrades.length} 条铁路`;
      runMutation(
        {
          type: 'world:batch',
          mutations,
          summary,
        },
        { actor: 'user', summary },
      );
      showToast(
        `已${summary}（跳过 ${plan.skippedExistingPairs} 对已连通城对，可 Ctrl+Z 撤销）`,
        'success',
      );
      return {
        created: plan.routesToCreate.length,
        skipped: plan.skippedExistingPairs,
      };
    },
    [
      docRef,
      resolvePreferredPairsFromWorldbook,
      runMutation,
      sceneRef,
      showToast,
      toolSettingsRef,
    ],
  );

  const rebuildRoadNetworkFromTerrain = useCallback(
    (options?: {
      density?: RoadDensityTier;
    }): { removed: number; created: number } => {
      const curDoc = docRef.current;
      const curScene = sceneRef.current;
      if (curDoc.layers.settlements.length < 2) {
        showToast('地图上至少需要 2 座城镇才能按地形重铺路网', 'warning');
        return { removed: 0, created: 0 };
      }

      const density: RoadDensityTier =
        options?.density ?? toolSettingsRef.current.roadDensity ?? 'standard';
      const densityLabel = ROAD_DENSITY_TOAST_LABELS[density] ?? '标准路网';
      const preferredPairs = resolvePreferredPairsFromWorldbook(curDoc, curScene);
      const curEra: EraPresetId = curDoc.view.eraPreset ?? 'fantasy';

      const plan = planSmartRoadNetwork(curDoc, curScene, {
        density,
        ignoreExistingRoutes: true,
        preferredPairs: preferredPairs.length > 0 ? preferredPairs : undefined,
        eraPreset: curEra,
      });

      const removableRoutes = curDoc.layers.routes.filter((r) => !r.locked);
      const mutations: SingleWorldMutation[] = [
        ...removableRoutes.map((r): SingleWorldMutation => ({
          type: 'route:remove',
          id: r.id,
        })),
        ...plan.routesToCreate.map((route): SingleWorldMutation => ({
          type: 'route:create',
          route,
        })),
      ];

      if (mutations.length === 0) {
        showToast('当前暂无可重铺的城镇路网', 'info');
        return { removed: 0, created: 0 };
      }

      const summary = `清空 ${removableRoutes.length} 条旧路并按「${densityLabel}」重铺 ${plan.routesToCreate.length} 条地形路网`;
      runMutation(
        {
          type: 'world:batch',
          mutations,
          summary,
        },
        { actor: 'user', summary },
      );
      showToast(
        `已清空 ${removableRoutes.length} 条旧路并按地形重铺 ${plan.routesToCreate.length} 条零交叉路线（可 Ctrl+Z 一键还原）`,
        'success',
      );
      return {
        removed: removableRoutes.length,
        created: plan.routesToCreate.length,
      };
    },
    [
      docRef,
      resolvePreferredPairsFromWorldbook,
      runMutation,
      sceneRef,
      showToast,
      toolSettingsRef,
    ],
  );

  const populateEraSettlements = useCallback((): {
    settlementsAdded: number;
    routesAdded: number;
  } => {
    const curDoc = docRef.current;
    const curScene = sceneRef.current;
    const curEra: EraPresetId = curDoc.view.eraPreset ?? 'fantasy';
    const wb = mountedWorldbookRef.current;

    const result = populateEraRuralSettlements(curDoc, curScene, {
      eraPreset: curEra,
      preferredNames:
        wb && wb.minorSettlementNames.length > 0 ? wb.minorSettlementNames : undefined,
    });

    const mutations: SingleWorldMutation[] = [
      ...result.settlementsToCreate.map((settlement): SingleWorldMutation => ({
        type: 'settlement:create',
        settlement,
      })),
      ...result.routesToCreate.map((route): SingleWorldMutation => ({
        type: 'route:create',
        route,
      })),
    ];

    if (mutations.length === 0) {
      showToast('当前地形与聚落分布已较完善，暂无适合新增的村落或设施点位', 'info');
      return { settlementsAdded: 0, routesAdded: 0 };
    }

    const eraName = ERA_TOAST_LABELS[curEra] ?? '当前时代';
    const summary = `按「${eraName}」地形补全 ${result.settlementsToCreate.length} 处村落/设施${
      result.routesToCreate.length > 0 ? `与 ${result.routesToCreate.length} 条干线` : ''
    }`;

    runMutation(
      {
        type: 'world:batch',
        mutations,
        summary,
      },
      { actor: 'user', summary },
    );

    showToast(
      `已按「${eraName}」地形补全 ${result.settlementsToCreate.length} 处村落/设施${
        result.routesToCreate.length > 0 ? `、${result.routesToCreate.length} 条时代干线` : ''
      }（可 Ctrl+Z 撤销）`,
      'success',
    );
    return {
      settlementsAdded: result.settlementsToCreate.length,
      routesAdded: result.routesToCreate.length,
    };
  }, [docRef, mountedWorldbookRef, runMutation, sceneRef, showToast]);

  /* ---- Scale Calibration & Two-Point Calibration ---- */

  const openScalePopover = useCallback(() => {
    setTwoPointCalibration({ active: false, pointA: null, pointB: null });
    setScalePopoverOpen(true);
  }, [setScalePopoverOpen, setTwoPointCalibration]);

  const closeScalePopover = useCallback(() => {
    setScalePopoverOpen(false);
  }, [setScalePopoverOpen]);

  const toggleScalePopover = useCallback(() => {
    setTwoPointCalibration({ active: false, pointA: null, pointB: null });
    setScalePopoverOpen((prev) => !prev);
  }, [setScalePopoverOpen, setTwoPointCalibration]);

  const startTwoPointCalibration = useCallback(() => {
    setScalePopoverOpen(false);
    setAiCropMode(false);
    setRouteDraft(null);
    setPolygonDraft([]);
    setGeoDraft([]);
    setTwoPointCalibration({ active: true, pointA: null, pointB: null });
    showToast('已进入图上两点定尺：请先点击第 1 个参考点（按 Esc 取消）', 'info');
  }, [
    setAiCropMode,
    setGeoDraft,
    setPolygonDraft,
    setRouteDraft,
    setScalePopoverOpen,
    setTwoPointCalibration,
    showToast,
  ]);

  const pickTwoPointCalibrationPoint = useCallback(
    (worldPoint: Vec2) => {
      const snapped: Vec2 = [
        Math.round(worldPoint[0] * 10) / 10,
        Math.round(worldPoint[1] * 10) / 10,
      ];
      setTwoPointCalibration((prev) => {
        if (!prev.active) return prev;
        if (!prev.pointA) {
          return { active: true, pointA: snapped, pointB: null };
        }
        if (!prev.pointB) {
          const d = Math.hypot(
            snapped[0] - prev.pointA[0],
            snapped[1] - prev.pointA[1],
          );
          if (d < 2) {
            showToast('两点距离过近，请点击距离更远的第 2 个参考点', 'warning');
            return prev;
          }
          return { active: true, pointA: prev.pointA, pointB: snapped };
        }
        return prev;
      });
    },
    [setTwoPointCalibration, showToast],
  );

  const resetTwoPointCalibrationPoints = useCallback(() => {
    setTwoPointCalibration({ active: true, pointA: null, pointB: null });
  }, [setTwoPointCalibration]);

  const cancelTwoPointCalibration = useCallback(() => {
    setTwoPointCalibration({ active: false, pointA: null, pointB: null });
  }, [setTwoPointCalibration]);

  const applyScaleUpdate = useCallback(
    (
      input: Omit<ScaleUpdateMutation, 'type'>,
      customSummary?: string,
    ): boolean => {
      const res = runMutation(
        {
          type: 'scale:update',
          ...input,
        },
        { actor: 'user', summary: customSummary ?? '调整地图世界大小与比例尺' },
      );

      const curDoc = res.document;
      const nextScale = curDoc.coordinateSystem.scale;
      const curLayer = resolveActiveZLayer(curDoc);
      const curBd = resolveActiveBackdrop(curDoc, curLayer);
      if (
        curBd &&
        curBd.calibratedUnitsPerLogicalUnit !== nextScale.unitsPerLogicalUnit
      ) {
        const syncedDoc: MapDocumentV1 = {
          ...curDoc,
          view:
            curLayer.id === 'surface' && curDoc.view.backdrop
              ? {
                  ...curDoc.view,
                  backdrop: {
                    ...curDoc.view.backdrop,
                    calibratedUnitsPerLogicalUnit: nextScale.unitsPerLogicalUnit,
                  },
                }
              : curDoc.view,
          zLayers:
            curLayer.id !== 'surface' && curDoc.zLayers
              ? curDoc.zLayers.map((l) =>
                  l.id === curLayer.id && l.backdrop
                    ? {
                        ...l,
                        backdrop: {
                          ...l.backdrop,
                          calibratedUnitsPerLogicalUnit: nextScale.unitsPerLogicalUnit,
                        },
                      }
                    : l,
                )
              : curDoc.zLayers,
        };
        docRef.current = syncedDoc;
        setDocument(syncedDoc);
        scheduleAutoSave(syncedDoc);
      }

      setTwoPointCalibration({ active: false, pointA: null, pointB: null });
      showToast(customSummary ?? '已更新地图比例尺（可 Ctrl+Z 撤销）', 'success');
      return true;
    },
    [
      docRef,
      runMutation,
      scheduleAutoSave,
      setDocument,
      setTwoPointCalibration,
      showToast,
    ],
  );

  /* ---- Procedural World Regeneration & Manual-Edit / Submap Protection ---- */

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
      const cleanSeed = seed.trim() || generateRandomSeed();
      const activeEra: EraPresetId = docRef.current.view.eraPreset ?? 'fantasy';
      const nextDoc = generateDocument(cleanSeed, params, {
        themeId: docRef.current.view.themeId,
        eraPreset: activeEra,
      });
      nextDoc.view.layerVisibility = { ...nextDoc.view.layerVisibility,...docRef.current.view.layerVisibility };
      nextDoc.view.eraPreset = activeEra;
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
    [
      aiAutoAbortRef,
      aiAutoRunIdRef,
      aiAutoRunningRef,
      docRef,
      hasUserActedRef,
      highlightColorsRef,
      highlightsRef,
      replaceDocumentState,
      resetAtlasToSingleDoc,
      setActiveToolState,
      setAiAutoState,
      setGenerateDrawerOpen,
      setHighlightColors,
      setHighlightedEntityIds,
      setTimelinePlaying,
      setToolSettings,
      showToast,
    ],
  );

  const requestRegenerate = useCallback(
    (
      seed: string,
      params: GeneratorParams,
      description?: string,
      options?: { closeDrawerOnSuccess?: boolean },
    ) => {
      const manifest = atlasManifestRef.current;
      const allNodes = nodesByIdRef.current;
      if (hasDocumentManualEdits(docRef.current, manifest, allNodes)) {
        const childCount = Math.max(
          Object.keys(manifest.nodes).length - 1,
          Object.keys(allNodes).length - 1,
        );
        const childWarning =
          childCount > 0
            ? `（同时将不可撤销地清空已展开的 ${childCount} 张子地图及城池精修内容）`
            : '';
        setPendingRegenerate({
          seed,
          params: { ...params },
          description: description
            ? `${description}${childWarning}`
            : `当前地图包含手动编辑、已展开子地图、时间线快照或自定义标注，重新生成将覆盖这些修改${childWarning}。建议先导出 .worldmap.zip / .worldmap.json 备份。`,
          closeDrawerOnSuccess: options?.closeDrawerOnSuccess,
        });
        return;
      }
      executeRegenerate(seed, params, options);
    },
    [atlasManifestRef, docRef, executeRegenerate, nodesByIdRef, setPendingRegenerate],
  );

  const rebuildWorld = useCallback(async (seed: string, image?: File, hydrologyModel?: GeneratorParams['hydrologyModel']) => {
    const book = mountedWorldbookRef.current;
    if (!book) return false;
    const previous = docRef.current;
    try {
      const raster = image ? await decodeMapRaster(image) : undefined;
      if (docRef.current !== previous || book !== mountedWorldbookRef.current) {
        throw new Error('读取期间地图或世界书已变更，已保留当前地图，请重新生成');
      }
      const theme = previous.view.themeId;
      const {document, scene, unserved} = reconstructWorld(worldbookPlan(book), {
        seed: seed.trim() || previous.generator.seed, raster, params: { hydrologyModel },
        themeId: theme === 'tracing-overlay' ? 'parchment-fantasy' : theme,
        eraPreset: previous.view.eraPreset ?? 'fantasy',
      });
      hasUserActedRef.current = true;
      setTimelinePlaying(false);
      aiAutoAbortRef.current?.abort();
      highlightsRef.current = new Set();
      highlightColorsRef.current = new Map();
      setHighlightedEntityIds(new Set());
      setHighlightColors(new Map());
      resetAtlasToSingleDoc(document);
      replaceDocumentState(document, scene, 'generate', {resetUndo: true, fitViewport: true});
      const pending=document.extensions['wms.reconstruction']?.unresolvedWater;
      const hydro=Array.isArray(pending)&&pending.length?' · '+pending.length+' 处水岸待核对，含'+pending[0]:'';
      const first=unserved[0];
      const warning=first ? ' · '+unserved.length+' 条陆路未连通，'+first.fromName+' 至 '+first.toName+
        (first.reason==='separated_land'?' 隔水':' 未找到可行路线') : '';
      showToast('重建完成 · ' + scene.realms.length + ' 个政权 · ' + scene.settlements.length +
        ' 处聚落与地标 · ' + scene.landmasses.length + ' 块陆地'+warning+hydro, hydro?'warning':'success');
      return true;
    } catch (error) {
      showToast(error instanceof Error ? error.message : '重建失败，请核对原图和坐标', 'error');
      return false;
    }
  }, [mountedWorldbookRef, docRef, hasUserActedRef, setTimelinePlaying, aiAutoAbortRef, highlightsRef,
    highlightColorsRef, setHighlightedEntityIds, setHighlightColors, resetAtlasToSingleDoc,
    replaceDocumentState, showToast]);

  const requestRandomWorld = useCallback(() => {
    const newSeed = generateRandomSeed();
    requestRegenerate(
      newSeed,
      docRef.current.meta.tags.some(tag => tag.endsWith('-reconstruction'))
        ? createDefaultGeneratorParams() : docRef.current.generator.params,
      '当前地图存在手动修改或已保存的演进快照，随机生成新世界将覆盖当前画布内容。',
    );
  }, [docRef, requestRegenerate]);

  const confirmRegenerate = useCallback(() => {
    if (!pendingRegenerate) return;
    const { seed, params, closeDrawerOnSuccess } = pendingRegenerate;
    setPendingRegenerate(null);
    executeRegenerate(seed, params, {
      closeDrawerOnSuccess: closeDrawerOnSuccess ?? true,
    });
  }, [executeRegenerate, pendingRegenerate, setPendingRegenerate]);

  const cancelRegenerate = useCallback(() => {
    setPendingRegenerate(null);
  }, [setPendingRegenerate]);

  return {
    rebuildWorld,
    toggleCityProjection,
    setTheme,
    setEraPreset,
    toggleLayerVisibility,
    smartCompleteRoadNetwork,
    rebuildRoadNetworkFromTerrain,
    populateEraSettlements,
    openScalePopover,
    closeScalePopover,
    toggleScalePopover,
    startTwoPointCalibration,
    pickTwoPointCalibrationPoint,
    resetTwoPointCalibrationPoints,
    cancelTwoPointCalibration,
    applyScaleUpdate,
    executeRegenerate,
    requestRegenerate,
    requestRandomWorld,
    confirmRegenerate,
    cancelRegenerate,
  };
}
