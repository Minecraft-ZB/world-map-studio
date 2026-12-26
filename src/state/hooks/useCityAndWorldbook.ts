/**
 * World Map Studio — Smart Roads, Worldbook & Atlas City Tree Hook
 * (`src/state/hooks/useCityAndWorldbook.ts`)
 *
 * Extracted from `useMapStudio.ts` (Wave 2 Slice D decomposition).
 * Owns smart road completion, era settlement population, Worldbook indexing/apply,
 * scale calibration, infinite lazy atlas tree navigation, city blueprint modal,
 * and in-place city reroll/reshape with fresh parent boundary anchors.
 */

import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import {
  buildCityBlueprintFromWorldbookQuery,
  buildGeographySculptPlanFromWorldbook,
  indexWorldbookText,
  ingestBackdropImage,
  queryWorldbookForCity,
  stripCityMapSuffixes,
  type IndexedDbStorageAdapter,
  type WorldbookGeoIndex,
} from '../../adapters';
import {
  CITY_BLUEPRINT_EXTENSION_KEY,
  REALM_COLOR_PALETTE,
  STREET_LAYOUT_EXTENSION_KEY,
  applyMutation,
  buildRenderScene,
  computeBoundaryAnchors,
  createAtlasManifest,
  createUndoManager,
  deepClone,
  getMapGenerator,
  materializeChildNode,
  normalizeCityBlueprintSpec,
  planSmartRoadNetwork,
  populateEraRuralSettlements,
  sculptGeographyFromFeatures,
  type PreferredRoadPair,
  type UndoRedoManager,
} from '../../engine';
import type { HostBridge } from '../../integration';
import {
  getVisibleWorldBounds,
  resolveBackdropBounds,
  viewportTransformToState,
} from '../../renderer';
import type {
  AppMode,
  ApplyMutationOptions,
  AtlasManifest,
  BBox,
  BackdropImageConfig,
  CityBlueprintSpec,
  EraPresetId,
  ImageTilePyramidMeta,
  MapDocumentV1,
  MapNodeParentAnchorRef,
  MapNodeStub,
  MapScaleKind,
  MutationResult,
  RenderScene,
  RoadDensityTier,
  ScaleUpdateMutation,
  SettlementKind,
  SingleWorldMutation,
  ThemeId,
  Vec2,
  ViewportTransform,
  WorldMutation,
} from '../../schema';
import {
  ERA_TOAST_LABELS,
  ROAD_DENSITY_TOAST_LABELS,
  collectOtherOverworldSettlementNames,
  computeSceneFitViewport,
  decodeBlobToCanvasSource,
  generateRandomSeed,
  inferMetersPerUnitFromScale,
  resolveActiveBackdrop,
  resolveActiveZLayer,
  resolveParentSettlementNameForNode,
  resolveProceduralCityTheme,
} from '../studioHelpers';
import type {
  AiAutoExtractionState,
  AiGeographyExtractionState,
  BackdropImportState,
  CityBlueprintModalMode,
  CityBlueprintModalState,
  EntitySelection,
  RouteDraftState,
  StudioToast,
  ToolSettings,
  TwoPointCalibrationState,
} from '../types';

export interface UseCityAndWorldbookParams {
  activeNodeId: string;
  atlasManifest: AtlasManifest;
  cityBlueprintModalState: CityBlueprintModalState;
  mode: AppMode;
  selection: EntitySelection | null;

  activeNodeIdRef: MutableRefObject<string>;
  aiAutoAbortRef: MutableRefObject<AbortController | null>;
  aiAutoRunIdRef: MutableRefObject<number>;
  aiAutoRunningRef: MutableRefObject<boolean>;
  aiGeoAbortRef: MutableRefObject<AbortController | null>;
  aiGeoRunIdRef: MutableRefObject<number>;
  aiGeoRunningRef: MutableRefObject<boolean>;
  atlasManifestRef: MutableRefObject<AtlasManifest>;
  bridgeRef: MutableRefObject<HostBridge | null>;
  dirtyNodeIdsRef: MutableRefObject<Set<string>>;
  docRef: MutableRefObject<MapDocumentV1>;
  hasUserActedRef: MutableRefObject<boolean>;
  liveBackdropHashRef: MutableRefObject<string | null>;
  liveBackdropSeqRef: MutableRefObject<number>;
  liveBackdropSourceRef: MutableRefObject<CanvasImageSource | null>;
  mountedWorldbookRef: MutableRefObject<WorldbookGeoIndex | null>;
  nodesByIdRef: MutableRefObject<Record<string, MapDocumentV1>>;
  revisionRef: MutableRefObject<number>;
  sceneRef: MutableRefObject<RenderScene>;
  toolSettingsRef: MutableRefObject<ToolSettings>;
  undoManagerRef: MutableRefObject<UndoRedoManager>;
  undoManagersByNodeRef: MutableRefObject<Map<string, UndoRedoManager>>;
  viewportRef: MutableRefObject<ViewportTransform>;

  animateViewportTo: (target: ViewportTransform, animate?: boolean) => void;
  clearLiveBackdropReference: () => void;
  getIdbAdapter: () => IndexedDbStorageAdapter;
  hydrateBackdropForDoc: (targetDoc: MapDocumentV1) => void;
  replaceDocumentState: (
    nextDoc: MapDocumentV1,
    nextScene: RenderScene,
    reason: 'generate' | 'import' | 'timeline',
    options?: { resetUndo?: boolean; fitViewport?: boolean },
  ) => void;
  runMutation: (
    mutation: WorldMutation,
    options?: ApplyMutationOptions,
  ) => MutationResult;
  scheduleAutoSave: (docToSave: MapDocumentV1) => void;
  setBackdropOverviewSafely: (nextSource: CanvasImageSource | null) => void;
  showToast: (message: string, tone?: StudioToast['tone']) => void;
  syncRealmBrushDefault: (doc: MapDocumentV1) => void;
  syncUndoFlags: () => void;

  setActiveNodeId: Dispatch<SetStateAction<string>>;
  setAiAutoState: Dispatch<SetStateAction<AiAutoExtractionState>>;
  setAiCropMode: Dispatch<SetStateAction<boolean>>;
  setAiCropRect: Dispatch<SetStateAction<BBox | null>>;
  setAiGeoState: Dispatch<SetStateAction<AiGeographyExtractionState>>;
  setAtlasManifest: Dispatch<SetStateAction<AtlasManifest>>;
  setBackdropImportState: Dispatch<SetStateAction<BackdropImportState>>;
  setBackdropLiveImage: Dispatch<SetStateAction<CanvasImageSource | null>>;
  setBackdropVersion: Dispatch<SetStateAction<number>>;
  setCityBlueprintModalState: Dispatch<SetStateAction<CityBlueprintModalState>>;
  setDocument: Dispatch<SetStateAction<MapDocumentV1>>;
  setGeoDraft: Dispatch<SetStateAction<Vec2[]>>;
  setMountedWorldbook: Dispatch<SetStateAction<WorldbookGeoIndex | null>>;
  setNodesById: Dispatch<SetStateAction<Record<string, MapDocumentV1>>>;
  setPolygonDraft: Dispatch<SetStateAction<Vec2[]>>;
  setRevision: Dispatch<SetStateAction<number>>;
  setRouteDraft: Dispatch<SetStateAction<RouteDraftState | null>>;
  setScalePopoverOpen: Dispatch<SetStateAction<boolean>>;
  setScene: Dispatch<SetStateAction<RenderScene>>;
  setSelection: Dispatch<SetStateAction<EntitySelection | null>>;
  setTimelinePlaying: Dispatch<SetStateAction<boolean>>;
  setTwoPointCalibration: Dispatch<SetStateAction<TwoPointCalibrationState>>;
}

export function useCityAndWorldbook(p: UseCityAndWorldbookParams) {
  const {
    activeNodeId,
    atlasManifest,
    cityBlueprintModalState,
    selection,
    activeNodeIdRef,
    aiAutoAbortRef,
    aiAutoRunIdRef,
    aiAutoRunningRef,
    aiGeoAbortRef,
    aiGeoRunIdRef,
    aiGeoRunningRef,
    atlasManifestRef,
    bridgeRef,
    dirtyNodeIdsRef,
    docRef,
    hasUserActedRef,
    liveBackdropHashRef,
    liveBackdropSeqRef,
    liveBackdropSourceRef,
    mountedWorldbookRef,
    nodesByIdRef,
    revisionRef,
    sceneRef,
    toolSettingsRef,
    undoManagerRef,
    undoManagersByNodeRef,
    viewportRef,
    animateViewportTo,
    clearLiveBackdropReference,
    getIdbAdapter,
    hydrateBackdropForDoc,
    replaceDocumentState,
    runMutation,
    scheduleAutoSave,
    setBackdropOverviewSafely,
    showToast,
    syncRealmBrushDefault,
    syncUndoFlags,
    setActiveNodeId,
    setAiAutoState,
    setAiCropMode,
    setAiCropRect,
    setAiGeoState,
    setAtlasManifest,
    setBackdropImportState,
    setBackdropLiveImage,
    setBackdropVersion,
    setCityBlueprintModalState,
    setDocument,
    setGeoDraft,
    setMountedWorldbook,
    setNodesById,
    setPolygonDraft,
    setRevision,
    setRouteDraft,
    setScalePopoverOpen,
    setScene,
    setSelection,
    setTimelinePlaying,
    setTwoPointCalibration,
  } = p;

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
    [],
  );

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
      if (plan.routesToCreate.length === 0) {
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
      const summary = `按「${densityLabel}」智能补全 ${plan.routesToCreate.length} 条邻城路线`;
      runMutation(
        {
          type: 'world:batch',
          mutations,
          summary,
        },
        { actor: 'user', summary },
      );
      showToast(
        `已按「${densityLabel}」智能补全 ${plan.routesToCreate.length} 条邻城路线（跳过 ${plan.skippedExistingPairs} 对已连通城对，可 Ctrl+Z 撤销）`,
        'success',
      );
      return {
        created: plan.routesToCreate.length,
        skipped: plan.skippedExistingPairs,
      };
    },
    [resolvePreferredPairsFromWorldbook, runMutation, showToast],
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
    [resolvePreferredPairsFromWorldbook, runMutation, showToast],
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
  }, [runMutation, showToast]);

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
    [showToast],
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
  }, [showToast]);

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

    // Non-destructively merge new realms & settlements from worldbook (preserve all existing!)
    // Strong dedup: normalized name equality OR tight proximity (<= 24u) with similar/overlapping names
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
      const key = normEntityKey(r.name);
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
          name: r.name.trim(),
          type: 'kingdom',
          color: REALM_COLOR_PALETTE[realmColorIdx % REALM_COLOR_PALETTE.length],
          labelAnchor: r.position,
          summary: r.summary,
          source: 'manual',
          allowAnyCanvas: true,
        },
      });
      realmColorIdx += 1;
      realmsAdded += 1;
    }

    for (const s of plan.settlementsToCreate) {
      const key = normEntityKey(s.name);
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
        settlement: s,
      });
      settlementsAdded += 1;
    }

    if (entityMutations.length > 0) {
      const merged = applyMutation(
        workingDoc,
        {
          type: 'world:batch',
          mutations: entityMutations,
          summary: '世界书实体坐标合并',
        },
        { actor: 'user', recordLog: false },
      );
      workingDoc = merged.document;
      workingScene = merged.scene;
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

    // Only auto-enable contours/hypsometric when we actually sculpted terrain!
    // In backdrop-safe empower mode, NEVER flood the user's artwork with green ocean wash!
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
      mutation: {
        type: 'world:batch',
        mutations: entityMutations.slice(0, 120),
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
  }, [scheduleAutoSave, showToast, syncRealmBrushDefault, syncUndoFlags]);

  const openScalePopover = useCallback(() => {
    setTwoPointCalibration({ active: false, pointA: null, pointB: null });
    setScalePopoverOpen(true);
  }, []);

  const closeScalePopover = useCallback(() => {
    setScalePopoverOpen(false);
  }, []);

  const toggleScalePopover = useCallback(() => {
    setTwoPointCalibration({ active: false, pointA: null, pointB: null });
    setScalePopoverOpen((prev) => !prev);
  }, []);

  const startTwoPointCalibration = useCallback(() => {
    setScalePopoverOpen(false);
    setAiCropMode(false);
    setRouteDraft(null);
    setPolygonDraft([]);
    setGeoDraft([]);
    setTwoPointCalibration({ active: true, pointA: null, pointB: null });
    showToast('已进入图上两点定尺：请先点击第 1 个参考点（按 Esc 取消）', 'info');
  }, [showToast]);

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
    [showToast],
  );

  const resetTwoPointCalibrationPoints = useCallback(() => {
    setTwoPointCalibration({ active: true, pointA: null, pointB: null });
  }, []);

  const cancelTwoPointCalibration = useCallback(() => {
    setTwoPointCalibration({ active: false, pointA: null, pointB: null });
  }, []);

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

      // Keep active backdrop's cached calibrated scale aligned if present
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
    [runMutation, scheduleAutoSave, showToast],
  );

  const resetAtlasToSingleDoc = useCallback(
    (nextDoc: MapDocumentV1) => {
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
      const nextManifest = createAtlasManifest(nextDoc);
      const nextNodes = { [nextManifest.rootNodeId]: nextDoc };
      atlasManifestRef.current = nextManifest;
      nodesByIdRef.current = nextNodes;
      activeNodeIdRef.current = nextManifest.rootNodeId;
      dirtyNodeIdsRef.current = new Set([nextManifest.rootNodeId]);
      const freshUndo = createUndoManager(nextDoc, 50);
      undoManagersByNodeRef.current = new Map([[nextManifest.rootNodeId, freshUndo]]);
      undoManagerRef.current = freshUndo;
      setAtlasManifest(nextManifest);
      setNodesById(nextNodes);
      setActiveNodeId(nextManifest.rootNodeId);
      clearLiveBackdropReference();
      setBackdropImportState({ stage: 'idle', percent: 0 });
      setPolygonDraft([]);
      setGeoDraft([]);
      setAiCropRect(null);
      hydrateBackdropForDoc(nextDoc);
    },
    [clearLiveBackdropReference, hydrateBackdropForDoc],
  );

  const replaceAtlasState = useCallback(
    (
      nextManifest: AtlasManifest,
      nextNodes: Record<string, MapDocumentV1>,
      targetNodeId?: string,
      reason: 'generate' | 'import' | 'timeline' = 'import',
    ) => {
      const resolvedId =
        (targetNodeId && nextNodes[targetNodeId] ? targetNodeId : undefined) ??
        (nextNodes[nextManifest.activeNodeId] ? nextManifest.activeNodeId : undefined) ??
        (nextNodes[nextManifest.rootNodeId] ? nextManifest.rootNodeId : undefined) ??
        Object.keys(nextNodes)[0];
      const activeDoc = resolvedId ? nextNodes[resolvedId] : undefined;
      if (!activeDoc || !resolvedId) return;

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
      const normalizedManifest: AtlasManifest = {
        ...nextManifest,
        activeNodeId: resolvedId,
      };
      atlasManifestRef.current = normalizedManifest;
      nodesByIdRef.current = { ...nextNodes };
      activeNodeIdRef.current = resolvedId;
      dirtyNodeIdsRef.current = new Set(Object.keys(nextNodes));

      const map = new Map<string, UndoRedoManager>();
      for (const [nid, ndoc] of Object.entries(nextNodes)) {
        map.set(nid, createUndoManager(ndoc, 50));
      }
      undoManagersByNodeRef.current = map;
      undoManagerRef.current = map.get(resolvedId)!;

      setAtlasManifest(normalizedManifest);
      setNodesById({ ...nextNodes });
      setActiveNodeId(resolvedId);
      clearLiveBackdropReference();
      setBackdropImportState({ stage: 'idle', percent: 0 });
      setPolygonDraft([]);
      setGeoDraft([]);
      setAiCropRect(null);

      const nextScene = buildRenderScene(activeDoc);
      replaceDocumentState(activeDoc, nextScene, reason, {
        resetUndo: true,
        fitViewport: true,
      });
      hydrateBackdropForDoc(activeDoc);
    },
    [clearLiveBackdropReference, hydrateBackdropForDoc, replaceDocumentState],
  );

  const getNodeDocument = useCallback((nodeId: string): MapDocumentV1 | null => {
    if (!nodeId) return null;
    if (nodeId === activeNodeIdRef.current) {
      return docRef.current;
    }
    return nodesByIdRef.current[nodeId] ?? null;
  }, []);

  const getChildNodeForEntity = useCallback(
    (
      entityId: string,
      layer: MapNodeParentAnchorRef['layer'] = 'settlements',
    ): MapNodeStub | null => {
      const curNodeId = activeNodeId;
      for (const node of Object.values(atlasManifest.nodes)) {
        if (
          node.status === 'materialized' &&
          node.parentNodeId === curNodeId &&
          node.parentAnchorRef?.layer === layer &&
          node.parentAnchorRef?.entityId === entityId
        ) {
          return node;
        }
      }
      return null;
    },
    [activeNodeId, atlasManifest.nodes],
  );

  const navigateToAtlasNode = useCallback(
    (nodeId: string) => {
      if (nodeId === activeNodeIdRef.current) return;
      const targetDoc = nodesByIdRef.current[nodeId];
      if (!targetDoc) {
        showToast('目标地图节点尚未展开或不存在', 'warning');
        return;
      }

      hasUserActedRef.current = true;
      setTimelinePlaying(false);

      // Persist current node's latest edits + viewport before switching
      const savedCurrentDoc: MapDocumentV1 = {
        ...docRef.current,
        view: {
          ...docRef.current.view,
          viewport: viewportTransformToState(viewportRef.current),
        },
      };
      const updatedNodes: Record<string, MapDocumentV1> = {
        ...nodesByIdRef.current,
        [activeNodeIdRef.current]: savedCurrentDoc,
      };
      nodesByIdRef.current = updatedNodes;

      const updatedManifest: AtlasManifest = {
        ...atlasManifestRef.current,
        activeNodeId: nodeId,
        updatedAt: new Date().toISOString(),
      };
      atlasManifestRef.current = updatedManifest;
      activeNodeIdRef.current = nodeId;

      let nodeUndo = undoManagersByNodeRef.current.get(nodeId);
      if (!nodeUndo) {
        nodeUndo = createUndoManager(targetDoc, 50);
        undoManagersByNodeRef.current.set(nodeId, nodeUndo);
      }
      undoManagerRef.current = nodeUndo;

      const nextScene = buildRenderScene(targetDoc);
      docRef.current = targetDoc;
      sceneRef.current = nextScene;
      revisionRef.current += 1;

      setAtlasManifest(updatedManifest);
      setNodesById(updatedNodes);
      setActiveNodeId(nodeId);
      setDocument(targetDoc);
      setScene(nextScene);
      setRevision(revisionRef.current);
      setSelection(null);
      setRouteDraft(null);
      setPolygonDraft([]);
      setGeoDraft([]);
      setAiCropRect(null);
      setScalePopoverOpen(false);
      setTwoPointCalibration({ active: false, pointA: null, pointB: null });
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
      clearLiveBackdropReference();
      setBackdropImportState({ stage: 'idle', percent: 0 });
      syncUndoFlags();
      syncRealmBrushDefault(targetDoc);

      // Restore saved viewport for returning nodes when valid; otherwise fit cleanly
      const vp = viewportRef.current;
      const savedVp = targetDoc.view.viewport;
      const hasValidSavedVp =
        savedVp &&
        Number.isFinite(savedVp.zoom) &&
        savedVp.zoom > 0 &&
        Number.isFinite(savedVp.center?.[0]) &&
        Number.isFinite(savedVp.center?.[1]) &&
        vp.viewportWidth > 0 &&
        vp.viewportHeight > 0;
      const nextVp: ViewportTransform = hasValidSavedVp
        ? {
            scale: savedVp.zoom,
            tx: vp.viewportWidth * 0.5 - savedVp.center[0] * savedVp.zoom,
            ty: vp.viewportHeight * 0.5 - savedVp.center[1] * savedVp.zoom,
            viewportWidth: vp.viewportWidth,
            viewportHeight: vp.viewportHeight,
          }
        : computeSceneFitViewport(
            nextScene,
            vp.viewportWidth,
            vp.viewportHeight,
            24,
          );
      animateViewportTo(nextVp, true);
      hydrateBackdropForDoc(targetDoc);
      scheduleAutoSave(targetDoc);
    },
    [
      animateViewportTo,
      clearLiveBackdropReference,
      hydrateBackdropForDoc,
      scheduleAutoSave,
      showToast,
      syncRealmBrushDefault,
      syncUndoFlags,
    ],
  );

  const enterChildNode = useCallback(
    (nodeId: string) => {
      navigateToAtlasNode(nodeId);
    },
    [navigateToAtlasNode],
  );

  const navigateToParentNode = useCallback(() => {
    const curStub = atlasManifestRef.current.nodes[activeNodeIdRef.current];
    if (curStub?.parentNodeId) {
      navigateToAtlasNode(curStub.parentNodeId);
    }
  }, [navigateToAtlasNode]);

  const createAndEnterChildNode = useCallback(
    async (
      anchorRef: MapNodeParentAnchorRef,
      options?: {
        title?: string;
        scaleKind?: MapScaleKind;
        generatorId?: string;
        backdropFile?: File;
        cityBlueprint?: CityBlueprintSpec;
      },
    ) => {
      hasUserActedRef.current = true;
      setTimelinePlaying(false);

      const parentNodeId = activeNodeIdRef.current;
      const parentDoc: MapDocumentV1 = {
        ...docRef.current,
        view: {
          ...docRef.current.view,
          viewport: viewportTransformToState(viewportRef.current),
        },
      };
      const parentScene = sceneRef.current;

      try {
        let ingestedOverview: CanvasImageSource | null = null;
        let ingestedAssetRecord: MapDocumentV1['assets'][string] | null = null;
        let ingestedBackdrop: BackdropImageConfig | null = null;
        let tilingPromise: Promise<ImageTilePyramidMeta> | null = null;

        let childNodeIdForPartial: string | null = null;
        let childAssetIdForPartial = '';
        let childBackdropHashForPartial = '';

        const applyChildTilePyramid = (
          pyramid: ImageTilePyramidMeta,
          isComplete: boolean,
        ) => {
          if (!childNodeIdForPartial || !childAssetIdForPartial || !childBackdropHashForPartial) {
            return;
          }
          const targetId = childNodeIdForPartial;
          const sourceChild = nodesByIdRef.current[targetId] ?? docRef.current;
          const nextAssets = sourceChild.assets[childAssetIdForPartial]
            ? {
                ...sourceChild.assets,
                [childAssetIdForPartial]: {
                  ...sourceChild.assets[childAssetIdForPartial],
                  tilePyramid: pyramid,
                },
              }
            : sourceChild.assets;
          const nextView =
            sourceChild.view.backdrop?.hash === childBackdropHashForPartial
              ? {
                  ...sourceChild.view,
                  backdrop: {
                    ...sourceChild.view.backdrop,
                    tilePyramid: pyramid,
                  },
                }
              : sourceChild.view;
          const latestChild: MapDocumentV1 = {
            ...sourceChild,
            assets: nextAssets,
            view: nextView,
          };
          const updatedNodes = { ...nodesByIdRef.current, [targetId]: latestChild };
          nodesByIdRef.current = updatedNodes;
          if (activeNodeIdRef.current === targetId) {
            docRef.current = latestChild;
            setDocument(latestChild);
            setNodesById(updatedNodes);
            setBackdropVersion((v) => v + 1);
            if (isComplete) {
              scheduleAutoSave(latestChild);
            }
          } else {
            setNodesById(updatedNodes);
          }
        };

        let childLiveImage: CanvasImageSource | null = null;
        let childLiveSeq = 0;
        let childLiveReleased = false;

        if (options?.backdropFile) {
          childLiveSeq = ++liveBackdropSeqRef.current;
          liveBackdropSourceRef.current = null;
          liveBackdropHashRef.current = null;
          setBackdropLiveImage(null);
          setBackdropImportState({
            stage: 'reading',
            percent: 5,
            fileName: options.backdropFile.name,
          });
          const res = await ingestBackdropImage(options.backdropFile, getIdbAdapter(), {
            filename: options.backdropFile.name,
            sceneWidth: parentDoc.coordinateSystem.width,
            sceneHeight: parentDoc.coordinateSystem.height,
            onProgress: (stage, percent) => {
              setBackdropImportState({
                stage,
                percent,
                fileName: options.backdropFile?.name,
              });
            },
            onPartialPyramid: (partialPyramid, _lvl, isComplete) => {
              applyChildTilePyramid(partialPyramid, isComplete);
            },
            onLiveSourceReleased: () => {
              childLiveReleased = true;
              if (liveBackdropSeqRef.current === childLiveSeq) {
                liveBackdropSourceRef.current = null;
                liveBackdropHashRef.current = null;
                setBackdropLiveImage(null);
                setBackdropVersion((v) => v + 1);
              }
            },
            getPriorityViewport: () => {
              if (!childNodeIdForPartial || activeNodeIdRef.current !== childNodeIdForPartial) {
                return null;
              }
              const vp = viewportRef.current;
              if (!vp || vp.viewportWidth <= 0 || vp.viewportHeight <= 0) return null;
              return {
                visibleWorldBounds: getVisibleWorldBounds(vp),
                scale: vp.scale,
                dpr: typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1,
              };
            },
          });
          ingestedBackdrop = { ...res.backdrop, previewUrl: undefined };
          ingestedAssetRecord = { ...res.assetRecord };
          delete ingestedAssetRecord.dataUrl;
          childAssetIdForPartial = ingestedAssetRecord.id;
          childBackdropHashForPartial = ingestedBackdrop.hash;
          childLiveImage = !childLiveReleased ? (res.liveSourceImage ?? null) : null;
          ingestedOverview = await decodeBlobToCanvasSource(res.overviewBlob);
          tilingPromise = res.tilingPromise;
        }

        const resolvedChildGeneratorId =
          options?.generatorId ??
          (ingestedBackdrop
            ? 'image-backdrop'
            : anchorRef.layer === 'settlements'
              ? 'settlement-street'
              : 'child-skeleton');

        const resolvedChildThemeId: ThemeId = ingestedBackdrop
          ? 'tracing-overlay'
          : resolvedChildGeneratorId === 'settlement-street'
            ? resolveProceduralCityTheme(
                parentDoc.view.themeId,
                parentDoc.view.eraPreset,
              )
            : parentDoc.view.themeId;

        let resolvedCityBlueprint = options?.cityBlueprint;
        if (
          !resolvedCityBlueprint &&
          resolvedChildGeneratorId === 'settlement-street' &&
          mountedWorldbookRef.current
        ) {
          const anchorSettlement =
            anchorRef.layer === 'settlements'
              ? parentDoc.layers.settlements.find((s) => s.id === anchorRef.entityId) ??
                (resolveActiveZLayer(parentDoc).settlements ?? []).find(
                  (s) => s.id === anchorRef.entityId,
                )
              : undefined;
          const queryTargetTitle = options?.title?.trim() || anchorSettlement?.name || '';
          if (queryTargetTitle || anchorSettlement?.name) {
            const excludeSettlementNames = collectOtherOverworldSettlementNames(
              parentDoc,
              anchorSettlement?.id ?? (anchorRef.layer === 'settlements' ? anchorRef.entityId : null),
              queryTargetTitle || anchorSettlement?.name || null,
            );
            const wbCity = queryWorldbookForCity(
              mountedWorldbookRef.current,
              queryTargetTitle || anchorSettlement!.name,
              {
                parentSettlementName: anchorSettlement?.name,
                excludeSettlementNames,
              },
            );
            if (wbCity.totalMatchedCount > 0) {
              resolvedCityBlueprint = buildCityBlueprintFromWorldbookQuery(wbCity, {
                cityTitle: options?.title?.trim() || anchorSettlement?.name || wbCity.cityName,
                settlementKind: anchorSettlement?.kind ?? 'city',
              });
            }
          }
        }

        const materialized = materializeChildNode(
          atlasManifestRef.current,
          parentDoc,
          parentScene,
          {
            parentNodeId,
            anchorRef,
            title: options?.title,
            scaleKind: options?.scaleKind,
            generatorId: resolvedChildGeneratorId,
          },
          {
            generatorId: resolvedChildGeneratorId,
            title: options?.title,
            scaleKind: options?.scaleKind,
            themeId: resolvedChildThemeId,
            backdrop: ingestedBackdrop,
            cityBlueprint: resolvedCityBlueprint,
            settlementKind: resolvedCityBlueprint?.settlementKind,
            activate: true,
          },
        );

        const childDoc = deepClone(materialized.document);
        if (ingestedAssetRecord) {
          childDoc.assets = {
            ...childDoc.assets,
            [ingestedAssetRecord.id]: ingestedAssetRecord,
          };
        }

        const childId = materialized.node.nodeId;
        childNodeIdForPartial = childId;
        const nextNodes: Record<string, MapDocumentV1> = {
          ...nodesByIdRef.current,
          [parentNodeId]: parentDoc,
          [childId]: childDoc,
        };
        atlasManifestRef.current = materialized.manifest;
        nodesByIdRef.current = nextNodes;
        activeNodeIdRef.current = childId;

        const childUndo = createUndoManager(childDoc, 50);
        undoManagersByNodeRef.current.set(childId, childUndo);
        undoManagerRef.current = childUndo;

        const childScene = buildRenderScene(childDoc);
        docRef.current = childDoc;
        sceneRef.current = childScene;
        revisionRef.current += 1;

        setAtlasManifest(materialized.manifest);
        setNodesById(nextNodes);
        setActiveNodeId(childId);
        setDocument(childDoc);
        setScene(childScene);
        setRevision(revisionRef.current);
        setSelection(null);
        setRouteDraft(null);
        syncUndoFlags();
        syncRealmBrushDefault(childDoc);

        if (ingestedOverview) {
          if (
            childLiveImage &&
            !childLiveReleased &&
            liveBackdropSeqRef.current === childLiveSeq &&
            ingestedBackdrop
          ) {
            liveBackdropSourceRef.current = childLiveImage;
            liveBackdropHashRef.current = ingestedBackdrop.hash;
            setBackdropLiveImage(childLiveImage);
          }
          setBackdropOverviewSafely(ingestedOverview);
        } else {
          clearLiveBackdropReference();
          setBackdropOverviewSafely(null);
        }

        const vp = viewportRef.current;
        const fitted = computeSceneFitViewport(
          childScene,
          vp.viewportWidth,
          vp.viewportHeight,
          24,
        );
        animateViewportTo(fitted, true);
        scheduleAutoSave(childDoc);

        const anchorHint =
          materialized.boundaryAnchors.length > 0
            ? `（已承接 ${materialized.boundaryAnchors.length} 处外部路口）`
            : '';
        showToast(`已进入「${materialized.node.title}」${anchorHint}`, 'success');

        if (tilingPromise && ingestedBackdrop && ingestedAssetRecord) {
          const assetId = ingestedAssetRecord.id;
          const backdropHash = ingestedBackdrop.hash;
          void tilingPromise
            .then((pyramid) => {
              const latestChild = deepClone(
                nodesByIdRef.current[childId] ?? docRef.current,
              );
              if (latestChild.assets[assetId]) {
                latestChild.assets[assetId] = {
                  ...latestChild.assets[assetId],
                  tilePyramid: pyramid,
                };
              }
              if (latestChild.view.backdrop?.hash === backdropHash) {
                latestChild.view = {
                  ...latestChild.view,
                  backdrop: {
                    ...latestChild.view.backdrop,
                    tilePyramid: pyramid,
                  },
                };
              }
              if (activeNodeIdRef.current === childId) {
                docRef.current = latestChild;
                setDocument(latestChild);
                setBackdropVersion((v) => v + 1);
                scheduleAutoSave(latestChild);
              } else {
                const updatedMap = { ...nodesByIdRef.current, [childId]: latestChild };
                nodesByIdRef.current = updatedMap;
                setNodesById(updatedMap);
              }
              setBackdropImportState({ stage: 'done', percent: 100 });
            })
            .catch(() => {
              setBackdropImportState({ stage: 'idle', percent: 0 });
            });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : '创建内部详图失败';
        showToast(msg, 'error');
      }
    },
    [
      animateViewportTo,
      clearLiveBackdropReference,
      getIdbAdapter,
      scheduleAutoSave,
      setBackdropOverviewSafely,
      showToast,
      syncRealmBrushDefault,
      syncUndoFlags,
    ],
  );

  const rebuildCityNodeInPlace = useCallback(
    (
      targetNodeId: string,
      opts: {
        blueprint?: CityBlueprintSpec;
        seed?: string;
        isReroll: boolean;
      },
    ): boolean => {
      const curManifest = atlasManifestRef.current;
      const targetStub = curManifest.nodes[targetNodeId];
      const isActiveTarget = targetNodeId === activeNodeIdRef.current;
      const prevTargetDoc = isActiveTarget
        ? docRef.current
        : nodesByIdRef.current[targetNodeId];

      if (!prevTargetDoc) {
        showToast('目标城池节点不存在或尚未生成', 'warning');
        return false;
      }

      const streetPlugin = getMapGenerator('settlement-street');
      if (!streetPlugin) {
        showToast('街道生成器卡带尚未注册', 'error');
        return false;
      }

      const parentDoc = targetStub?.parentNodeId
        ? targetStub.parentNodeId === activeNodeIdRef.current
          ? docRef.current
          : nodesByIdRef.current[targetStub.parentNodeId]
        : undefined;
      const parentSettlement =
        parentDoc && targetStub?.parentAnchorRef?.layer === 'settlements'
          ? parentDoc.layers.settlements.find(
              (s) => s.id === targetStub.parentAnchorRef?.entityId,
            )
          : undefined;

      const prevLayout = prevTargetDoc.extensions[STREET_LAYOUT_EXTENSION_KEY] as
        | { settlementKind?: SettlementKind }
        | undefined;
      const settlementKind: SettlementKind =
        opts.blueprint?.settlementKind ??
        (isActiveTarget ? sceneRef.current.streetLayout?.settlementKind : undefined) ??
        prevLayout?.settlementKind ??
        parentSettlement?.kind ??
        'city';

      const atlasExt = prevTargetDoc.extensions['wms.atlas'] as
        | { boundaryAnchors?: typeof sceneRef.current.boundaryAnchors }
        | undefined;
      const freshParentAnchors =
        parentDoc && targetStub?.parentAnchorRef
          ? computeBoundaryAnchors(
              parentDoc,
              targetStub.parentNodeId === activeNodeIdRef.current
                ? sceneRef.current
                : buildRenderScene(parentDoc),
              targetStub.parentAnchorRef,
              {
                width: prevTargetDoc.coordinateSystem.width,
                height: prevTargetDoc.coordinateSystem.height,
              },
            )
          : undefined;
      const boundaryAnchors = deepClone(
        (freshParentAnchors && freshParentAnchors.length > 0
          ? freshParentAnchors
          : undefined) ??
          (isActiveTarget ? sceneRef.current.boundaryAnchors : undefined) ??
          targetStub?.boundaryAnchors ??
          atlasExt?.boundaryAnchors ??
          [],
      );

      const savedBlueprint = prevTargetDoc.extensions[CITY_BLUEPRINT_EXTENSION_KEY] as
        | unknown
        | undefined as CityBlueprintSpec | undefined;
      const effectiveBlueprint = opts.blueprint
        ? normalizeCityBlueprintSpec(opts.blueprint, {
            title: opts.blueprint.title?.trim() || prevTargetDoc.meta.title,
            settlementKind,
          })
        : savedBlueprint
          ? deepClone(savedBlueprint)
          : undefined;

      const nextSeed = opts.seed?.trim() || generateRandomSeed();
      const resolvedTheme = resolveProceduralCityTheme(
        prevTargetDoc.view.themeId,
        parentDoc?.view.eraPreset ?? prevTargetDoc.view.eraPreset,
      );
      const resolvedTitle =
        opts.blueprint?.title?.trim() || prevTargetDoc.meta.title;

      const regenerated = streetPlugin.generate({
        seed: nextSeed,
        title: resolvedTitle,
        themeId: resolvedTheme,
        scaleKind: prevTargetDoc.scaleKind ?? targetStub?.scaleKind ?? 'settlement',
        boundaryAnchors,
        parentNodeId: targetStub?.parentNodeId ?? null,
        parentAnchorRef: targetStub?.parentAnchorRef,
        nodeId: targetNodeId,
        worldKey: targetStub?.worldKey ?? 'main',
        atlasId: curManifest.atlasId,
        settlementKind,
        ...(effectiveBlueprint ? { cityBlueprint: effectiveBlueprint } : {}),
        childBounds: {
          width: prevTargetDoc.coordinateSystem.width,
          height: prevTargetDoc.coordinateSystem.height,
        },
      });

      // Preserve document ID, eraPreset & atlas linkage losslessly
      regenerated.meta.id = prevTargetDoc.meta.id;
      if (prevTargetDoc.view.eraPreset ?? parentDoc?.view.eraPreset) {
        regenerated.view.eraPreset =
          prevTargetDoc.view.eraPreset ?? parentDoc?.view.eraPreset;
      }
      const existingAtlasMeta = (prevTargetDoc.extensions['wms.atlas'] ?? {}) as Record<
        string,
        unknown
      >;
      regenerated.extensions['wms.atlas'] = {
        ...existingAtlasMeta,
        atlasId: curManifest.atlasId,
        nodeId: targetNodeId,
        worldKey: targetStub?.worldKey ?? 'main',
        parentNodeId: targetStub?.parentNodeId ?? null,
        ...(targetStub?.parentAnchorRef
          ? { parentAnchorRef: deepClone(targetStub.parentAnchorRef) }
          : {}),
        boundaryAnchors: deepClone(boundaryAnchors),
      };
      if (!regenerated.extensionsUsed.includes('wms.atlas')) {
        regenerated.extensionsUsed = [...regenerated.extensionsUsed, 'wms.atlas'].sort(
          (a, b) => a.localeCompare(b),
        );
      }

      hasUserActedRef.current = true;
      setTimelinePlaying(false);

      // Persist previously active node's viewport when entering the reshaped/rerolled child node
      const prevActiveId = activeNodeIdRef.current;
      const nextNodes: Record<string, MapDocumentV1> = {
        ...nodesByIdRef.current,
        ...(!isActiveTarget
          ? {
              [prevActiveId]: {
                ...docRef.current,
                view: {
                  ...docRef.current.view,
                  viewport: viewportTransformToState(viewportRef.current),
                },
              },
            }
          : {}),
        [targetNodeId]: regenerated,
      };
      nodesByIdRef.current = nextNodes;

      // Single Undo checkpoint: 1x Ctrl+Z inside targetNodeId restores the pre-reshape/pre-reroll city
      let targetUndo = undoManagersByNodeRef.current.get(targetNodeId);
      if (!targetUndo) {
        targetUndo = createUndoManager(prevTargetDoc, 50);
        undoManagersByNodeRef.current.set(targetNodeId, targetUndo);
      }
      targetUndo.push(regenerated);
      undoManagerRef.current = targetUndo;

      const now = new Date().toISOString();
      const updatedManifest: AtlasManifest = {
        ...curManifest,
        activeNodeId: targetNodeId,
        updatedAt: now,
        nodes: targetStub
          ? {
              ...curManifest.nodes,
              [targetNodeId]: {
                ...targetStub,
                title: regenerated.meta.title,
                seed: nextSeed,
                generatorId: 'settlement-street',
                boundaryAnchors: deepClone(boundaryAnchors),
                zLayerIds: regenerated.zLayers?.map((z) => z.id) ?? targetStub.zLayerIds,
                metersPerUnit: inferMetersPerUnitFromScale(
                  regenerated.coordinateSystem.scale,
                ),
                updatedAt: now,
              },
            }
          : curManifest.nodes,
      };
      atlasManifestRef.current = updatedManifest;
      activeNodeIdRef.current = targetNodeId;

      const nextScene = buildRenderScene(regenerated);
      docRef.current = regenerated;
      sceneRef.current = nextScene;
      revisionRef.current += 1;

      setAtlasManifest(updatedManifest);
      setNodesById(nextNodes);
      setActiveNodeId(targetNodeId);
      clearLiveBackdropReference();
      setBackdropOverviewSafely(null);
      setBackdropImportState({ stage: 'idle', percent: 0 });
      setDocument(regenerated);
      setScene(nextScene);
      setRevision(revisionRef.current);
      if (!isActiveTarget) {
        hydrateBackdropForDoc(regenerated);
      }
      setSelection(null);
      setRouteDraft(null);
      setPolygonDraft([]);
      setGeoDraft([]);
      setAiCropRect(null);
      setScalePopoverOpen(false);
      setTwoPointCalibration({ active: false, pointA: null, pointB: null });
      syncUndoFlags();
      syncRealmBrushDefault(regenerated);

      if (!isActiveTarget || !opts.isReroll) {
        const vp = viewportRef.current;
        const fitted = computeSceneFitViewport(
          nextScene,
          vp.viewportWidth,
          vp.viewportHeight,
          24,
        );
        animateViewportTo(fitted, true);
      }

      scheduleAutoSave(regenerated);

      if (opts.isReroll) {
        showToast(
          `已换种子（${nextSeed}）重摇「${regenerated.meta.title}」街区布局（支持 Ctrl+Z 一键撤销）`,
          'success',
        );
      } else if (effectiveBlueprint) {
        showToast(
          `已按蓝图重塑「${regenerated.meta.title}」（${effectiveBlueprint.tiers.length} 层 · ${effectiveBlueprint.landmarks.length} 处地标，按 Ctrl+Z 可一键还原）`,
          'success',
        );
      }
      return true;
    },
    [
      animateViewportTo,
      clearLiveBackdropReference,
      hydrateBackdropForDoc,
      scheduleAutoSave,
      setBackdropOverviewSafely,
      showToast,
      syncRealmBrushDefault,
      syncUndoFlags,
    ],
  );

  const rerollStreetLayout = useCallback((): boolean => {
    return rebuildCityNodeInPlace(activeNodeIdRef.current, { isReroll: true });
  }, [rebuildCityNodeInPlace]);

  const rerollChildCityNode = useCallback(
    (childNodeId: string): boolean => {
      return rebuildCityNodeInPlace(childNodeId, { isReroll: true });
    },
    [rebuildCityNodeInPlace],
  );

  const rebuildCurrentCityFromWorldbook = useCallback((): boolean => {
    const wb = mountedWorldbookRef.current;
    if (!wb) {
      showToast('请先挂载世界书后再使用世界书重建城池', 'warning');
      return false;
    }

    const curNodeId = activeNodeIdRef.current;
    const curDoc = docRef.current;
    const curScene = sceneRef.current;
    const parentSettlementName = resolveParentSettlementNameForNode(
      atlasManifestRef.current,
      curNodeId,
      nodesByIdRef.current,
    );

    const curStub = atlasManifestRef.current.nodes[curNodeId];
    const parentDoc = curStub?.parentNodeId
      ? nodesByIdRef.current[curStub.parentNodeId]
      : undefined;
    const excludeSettlementNames = collectOtherOverworldSettlementNames(
      parentDoc,
      curStub?.parentAnchorRef?.layer === 'settlements'
        ? curStub.parentAnchorRef.entityId
        : null,
      curDoc.meta.title,
    );

    const queryRes = queryWorldbookForCity(wb, curDoc.meta.title, {
      parentSettlementName: parentSettlementName ?? undefined,
      excludeSettlementNames,
    });
    if (queryRes.totalMatchedCount === 0) {
      showToast(
        `在世界书「${wb.sourceName}」中未找到与「${stripCityMapSuffixes(curDoc.meta.title) || curDoc.meta.title}」匹配的城池设定`,
        'warning',
      );
      return false;
    }

    const parentSettlement =
      parentDoc && curStub?.parentAnchorRef?.layer === 'settlements'
        ? parentDoc.layers.settlements.find((s) => s.id === curStub.parentAnchorRef?.entityId)
        : undefined;
    const prevLayout = curDoc.extensions[STREET_LAYOUT_EXTENSION_KEY] as
      | { settlementKind?: SettlementKind }
      | undefined;
    const settlementKind: SettlementKind =
      curScene.streetLayout?.settlementKind ??
      prevLayout?.settlementKind ??
      parentSettlement?.kind ??
      'city';

    const wbBlueprint = buildCityBlueprintFromWorldbookQuery(queryRes, {
      cityTitle: curDoc.meta.title,
      settlementKind,
    });

    const ok = rebuildCityNodeInPlace(curNodeId, {
      blueprint: wbBlueprint,
      isReroll: false,
    });
    if (ok) {
      showToast(
        `已按世界书「${wb.sourceName}」${queryRes.totalMatchedCount} 条设定重建「${queryRes.cityName}」（${wbBlueprint.landmarks.length} 处地标 · ${wbBlueprint.namedStreets.length} 条街，按 Ctrl+Z 可一键撤销）`,
        'success',
      );
    }
    return ok;
  }, [rebuildCityNodeInPlace, showToast]);

  const openCityBlueprintModal = useCallback(
    (opts: {
      mode: CityBlueprintModalMode;
      targetSettlementId?: string | null;
      targetChildNodeId?: string | null;
    }) => {
      setScalePopoverOpen(false);
      setCityBlueprintModalState({
        open: true,
        mode: opts.mode,
        targetSettlementId: opts.targetSettlementId ?? null,
        targetChildNodeId: opts.targetChildNodeId ?? null,
      });
    },
    [],
  );

  const closeCityBlueprintModal = useCallback(() => {
    setCityBlueprintModalState((prev) =>
      prev.open ? { ...prev, open: false } : prev,
    );
  }, []);

  const generateCityFromBlueprint = useCallback(
    async (
      blueprint: CityBlueprintSpec,
      options?: { seed?: string },
    ): Promise<boolean> => {
      const modalState = cityBlueprintModalState;
      const curDoc = docRef.current;

      const cleanBlueprint = normalizeCityBlueprintSpec(blueprint, {
        title: blueprint.title?.trim() || curDoc.meta.title,
        settlementKind: blueprint.settlementKind,
      });

      if (modalState.mode === 'create-child') {
        const targetId =
          modalState.targetSettlementId ??
          (selection?.layer === 'settlements' ? selection.entityId : null);
        const curLayer = resolveActiveZLayer(curDoc);
        const targetSettlement =
          (targetId
            ? curDoc.layers.settlements.find((s) => s.id === targetId) ??
              (curLayer.settlements ?? []).find((s) => s.id === targetId)
            : undefined) ?? curDoc.layers.settlements[0];

        if (!targetSettlement) {
          showToast('未找到目标城镇，请先在地图上选中一座城镇再定制生成城池', 'warning');
          return false;
        }

        const finalBp = normalizeCityBlueprintSpec(cleanBlueprint, {
          title: cleanBlueprint.title?.trim() || targetSettlement.name,
          settlementKind: cleanBlueprint.settlementKind ?? targetSettlement.kind,
        });

        setCityBlueprintModalState((prev) => ({ ...prev, open: false }));
        await createAndEnterChildNode(
          {
            entityId: targetSettlement.id,
            layer: 'settlements',
            position: [targetSettlement.position[0], targetSettlement.position[1]],
          },
          {
            title: finalBp.title?.trim() || `${targetSettlement.name}城池图`,
            generatorId: 'settlement-street',
            cityBlueprint: finalBp,
          },
        );
        return true;
      }

      if (modalState.mode === 'reshape-child') {
        const targetChildId = modalState.targetChildNodeId;
        if (!targetChildId) {
          showToast('未指定需要重塑的子城池节点', 'warning');
          return false;
        }
        const ok = rebuildCityNodeInPlace(targetChildId, {
          blueprint: cleanBlueprint,
          seed: options?.seed,
          isReroll: false,
        });
        if (ok) {
          setCityBlueprintModalState((prev) => ({ ...prev, open: false }));
        }
        return ok;
      }

      // `mode === 'reshape-current'`: rebuild current city street map in-place as a single Undo checkpoint
      const ok = rebuildCityNodeInPlace(activeNodeIdRef.current, {
        blueprint: cleanBlueprint,
        seed: options?.seed,
        isReroll: false,
      });
      if (ok) {
        setCityBlueprintModalState((prev) => ({ ...prev, open: false }));
      }
      return ok;
    },
    [
      cityBlueprintModalState,
      createAndEnterChildNode,
      rebuildCityNodeInPlace,
      selection,
      showToast,
    ],
  );

  return {
    smartCompleteRoadNetwork,
    rebuildRoadNetworkFromTerrain,
    populateEraSettlements,
    mountWorldbookText,
    mountWorldbookFile,
    clearMountedWorldbook,
    applyMountedWorldbookToWorld,
    openScalePopover,
    closeScalePopover,
    toggleScalePopover,
    startTwoPointCalibration,
    pickTwoPointCalibrationPoint,
    resetTwoPointCalibrationPoints,
    cancelTwoPointCalibration,
    applyScaleUpdate,
    resetAtlasToSingleDoc,
    replaceAtlasState,
    getNodeDocument,
    getChildNodeForEntity,
    navigateToAtlasNode,
    enterChildNode,
    navigateToParentNode,
    createAndEnterChildNode,
    rebuildCityNodeInPlace,
    rerollStreetLayout,
    rerollChildCityNode,
    rebuildCurrentCityFromWorldbook,
    openCityBlueprintModal,
    closeCityBlueprintModal,
    generateCityFromBlueprint,
  };
}
