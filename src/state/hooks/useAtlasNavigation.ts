import { upgradeWindows } from '../../engine/atlas/legacy';
import { cutFeature } from '../../engine/atlas/cut';
import { editFeature, type GeoItem } from '../../engine/atlas/features';
import { syncUp } from '../../engine/atlas/sync';
import type { Vec2 } from '../../schema';
/**
 * World Map Studio — Infinite Atlas Tree Navigation, Lazy Drill-Down,
 * Boundary Anchor Refresh, Parent Viewport Memory & City Blueprint Generation Hook
 *
 * Extracted cleanly from `useMapStudio.ts` with zero behavioral change.
 */

import { useCallback } from 'react';
import {
  ingestBackdropImage,
  queryWorldbookForCity,
  stripCityMapSuffixes,
} from '../../adapters';
import {
  CITY_BLUEPRINT_EXTENSION_KEY,
  STREET_LAYOUT_EXTENSION_KEY,
  buildRenderScene,
  computeBoundaryAnchors,
  createAtlasManifest,
  createUndoManager,
  deepClone,
  getMapGenerator,
  materializeChildNode,
  normalizeCityBlueprintSpec,
} from '../../engine';
import { openHistory, withoutHistory } from '../../engine/atlas/history';
import { refreshChildNodeBoundaryAnchors } from '../../engine/atlasTree';
import {
  clampViewportToScene,
  computeDynamicMaxZoom,
  getVisibleWorldBounds,
  viewportTransformToState,
} from '../../renderer';
import type {
  AtlasManifest,
  BackdropImageConfig,
  CityBlueprintSpec,
  ImageTilePyramidMeta,
  MapDocumentV1,
  MapNodeParentAnchorRef,
  MapNodeStub,
  MapScaleKind,
  RenderScene,
  SettlementKind,
  ThemeId,
} from '../../schema';
import type {
  CityBlueprintModalMode,
  CityBlueprintModalState,
  EntitySelection,
} from '../types';
import type { StudioCore } from './studioContext';
import {
  MAX_PERSISTED_META_DESCRIPTION_LENGTH,
  MAX_PERSISTED_TITLE_LENGTH,
  buildCityBlueprintFromWorldbookQuery,
  collectInMemoryProtectedBlobHashes,
  collectOtherOverworldSettlementNames,
  computeDynamicMinZoom,
  computeSceneFitViewport,
  decodeBlobToCanvasSource,
  resolveCityRebuildSeed,
  inferMetersPerUnitFromScale,
  resolveActiveBackdrop,
  resolveActiveZLayer,
  resolveParentSettlementNameForNode,
  resolveProceduralCityTheme,
  sanitizeBoundaryAnchor,
  sanitizeBoundedText,
  sanitizeNonEmptyLabel,
} from './studioHelpers';

export interface UseAtlasNavigationDeps {
  activeNodeId: string;
  atlasManifest: AtlasManifest;
  cityBlueprintModalState: CityBlueprintModalState;
  selection: EntitySelection | null;
  clearLiveBackdropReference: () => void;
  setBackdropOverviewSafely: (nextSource: CanvasImageSource | null) => void;
  hydrateBackdropForDoc: (targetDoc: MapDocumentV1) => void;
  scheduleAutoSave: (docToSave: MapDocumentV1) => void;
  replaceDocumentState: (
    nextDoc: MapDocumentV1,
    nextScene: RenderScene,
    reason: 'generate' | 'import' | 'timeline',
    options?: { resetUndo?: boolean; fitViewport?: boolean },
  ) => void;
}

export function useAtlasNavigation(
  core: StudioCore,
  deps: UseAtlasNavigationDeps,
) {
  const {
    setDocument,
    setScene,
    setRevision,
    setAtlasManifest,
    setNodesById,
    setActiveNodeId,
    setBackdropImportState,
    setBackdropLiveImage,
    setBackdropVersion,
    setPolygonDraft,
    setGeoDraft,
    setAiGeoState,
    setScalePopoverOpen,
    setTwoPointCalibration,
    setAiCropRect,
    setAiAutoState,
    setCityBlueprintModalState,
    setTimelinePlaying,
    setRouteDraft,
    setSelection,
    docRef,
    docGenerationRef,
    savedViewportsByNodeRef,
    sceneRef,
    revisionRef,
    viewportRef,
    atlasManifestRef,
    nodesByIdRef,
    activeNodeIdRef,
    undoManagersByNodeRef,
    undoManagerRef,
    liveBackdropSourceRef,
    liveBackdropHashRef,
    liveBackdropSeqRef,
    activeBackdropIngestCountRef,
    mountedWorldbookRef,
    aiAutoAbortRef,
    aiAutoRunIdRef,
    aiAutoRunningRef,
    aiGeoAbortRef,
    aiGeoRunIdRef,
    aiGeoRunningRef,
    hasUserActedRef,
    getIdbAdapter,
    scheduleOrphanBlobGc,
    showToast,
    syncUndoFlags,
    syncRealmBrushDefault,
    animateViewportTo,
  } = core;
  const {
    activeNodeId,
    atlasManifest,
    cityBlueprintModalState,
    selection,
    clearLiveBackdropReference,
    setBackdropOverviewSafely,
    hydrateBackdropForDoc,
    scheduleAutoSave,
    replaceDocumentState,
  } = deps;

  function saveSurvey(next:MapDocumentV1,up?:{id:string;previous:MapDocumentV1;document:MapDocumentV1}){
    const nextScene=buildRenderScene(next);
    const working={...nodesByIdRef.current,[activeNodeIdRef.current]:next};
    const step=up?{child:activeNodeIdRef.current,parent:up.id}:undefined;
    if(up){
      const undo=undoManagersByNodeRef.current.get(up.id)??createUndoManager(up.previous,50);
      undo.push(up.document,step);
      undoManagersByNodeRef.current.set(up.id,undo);
      working[up.id]=up.document;
    }
    hasUserActedRef.current=true;
    setTimelinePlaying(false);
    nodesByIdRef.current=working;
    docRef.current=next;
    sceneRef.current=nextScene;
    revisionRef.current+=1;
    undoManagerRef.current.push(next,step);
    syncUndoFlags();
    setNodesById(working);
    setDocument(next);
    setScene(nextScene);
    setRevision(revisionRef.current);
    setSelection(null);
    scheduleAutoSave(next);
  }

  function editAtlasFeature(item:GeoItem,points:Vec2[]){
    try{saveSurvey(editFeature(docRef.current,item,points));}
    catch(error){showToast(error instanceof Error?error.message:'未能修改坐标','warning');}
  }

  function cutAtlasFeature(item:GeoItem,edge:number){
    try{
      saveSurvey(cutFeature(docRef.current,item,edge));
      return item.kind==='town'?'已移除地点，尚未同步。':'只删除了选中段，断点两侧均保留。';
    }catch(error){return error instanceof Error?error.message:'未能删除';}
  }

  function syncAtlasParent(){
    const pid=atlasManifestRef.current.nodes[activeNodeIdRef.current]?.parentNodeId;
    const parent=pid&&nodesByIdRef.current[pid];
    if(!pid||!parent)return '缺少上级地图，请打开完整工程包';
    try{
      const result=syncUp(parent,docRef.current);
      if(result.conflicts.length)return '未写入，两边均已保留。'+result.conflicts.slice(0,3).join('、');
      if(!result.count)return '没有待同步的位置变动';
      saveSurvey(result.child,{id:pid,previous:parent,document:result.parent});
      const message='已同步 '+result.count+' 处到「'+parent.meta.title+'」，在任一级都能撤销同步';
      showToast(message,'success');
      return message;
    }catch(error){
      return error instanceof Error?error.message:'同步未完成，地图已保留';
    }
  }

  const resetAtlasToSingleDoc = useCallback(
    (nextDoc: MapDocumentV1) => {
      docGenerationRef.current += 1;
      savedViewportsByNodeRef.current.clear();
      const nextManifest = createAtlasManifest(nextDoc);
      const nextNodes = { [nextManifest.rootNodeId]: nextDoc };
      atlasManifestRef.current = nextManifest;
      nodesByIdRef.current = nextNodes;
      activeNodeIdRef.current = nextManifest.rootNodeId;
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
      // Schedule non-blocking orphan GC after persistence, protecting current in-memory hashes
      const protectedForNextDoc = collectInMemoryProtectedBlobHashes(
        nextNodes,
        nextDoc,
        null,
      );
      scheduleOrphanBlobGc({
        delayMs: 1200,
        useIdleCallback: true,
        extraProtectedHashes: protectedForNextDoc,
      });
    },
    [
      activeNodeIdRef,
      atlasManifestRef,
      clearLiveBackdropReference,
      docGenerationRef,
      hydrateBackdropForDoc,
      nodesByIdRef,
      savedViewportsByNodeRef,
      scheduleOrphanBlobGc,
      setActiveNodeId,
      setAiCropRect,
      setAtlasManifest,
      setBackdropImportState,
      setGeoDraft,
      setNodesById,
      setPolygonDraft,
      undoManagerRef,
      undoManagersByNodeRef,
    ],
  );

  const replaceAtlasState = useCallback(
    (
      nextManifest: AtlasManifest,
      nextNodes: Record<string, MapDocumentV1>,
      targetNodeId?: string,
      reason: 'generate' | 'import' | 'timeline' = 'import',
    ) => {
      nextNodes=upgradeWindows(nextManifest,nextNodes);
      const resolvedId =
        (targetNodeId && nextNodes[targetNodeId] ? targetNodeId : undefined) ??
        (nextNodes[nextManifest.activeNodeId] ? nextManifest.activeNodeId : undefined) ??
        (nextNodes[nextManifest.rootNodeId] ? nextManifest.rootNodeId : undefined) ??
        Object.keys(nextNodes)[0];
      const activeDoc = resolvedId ? nextNodes[resolvedId] : undefined;
      if (!activeDoc || !resolvedId) return;

      docGenerationRef.current += 1;
      savedViewportsByNodeRef.current.clear();

      const { managers, status } = openHistory(nextManifest, nextNodes);
      const normalizedManifest: AtlasManifest = {
        ...withoutHistory(nextManifest),
        activeNodeId: resolvedId,
      };
      atlasManifestRef.current = normalizedManifest;
      nodesByIdRef.current = { ...nextNodes };
      activeNodeIdRef.current = resolvedId;

      undoManagersByNodeRef.current = managers;
      undoManagerRef.current = managers.get(resolvedId)!;
      syncUndoFlags();
      setSelection(null);

      setAtlasManifest(normalizedManifest);
      setNodesById({ ...nextNodes });
      setActiveNodeId(resolvedId);
      clearLiveBackdropReference();
      setBackdropImportState({ stage: 'idle', percent: 0 });
      setPolygonDraft([]);
      setGeoDraft([]);
      setAiCropRect(null);

      const nextScene = buildRenderScene(activeDoc);
      replaceDocumentState(activeDoc, nextScene, reason, { fitViewport: true });
      hydrateBackdropForDoc(activeDoc);
      return status;
    },
    [
      activeNodeIdRef,
      atlasManifestRef,
      clearLiveBackdropReference,
      docGenerationRef,
      hydrateBackdropForDoc,
      nodesByIdRef,
      replaceDocumentState,
      savedViewportsByNodeRef,
      setActiveNodeId,
      setAiCropRect,
      setAtlasManifest,
      setBackdropImportState,
      setGeoDraft,
      setNodesById,
      setPolygonDraft,
      setSelection,
      syncUndoFlags,
      undoManagerRef,
      undoManagersByNodeRef,
    ],
  );

  const getNodeDocument = useCallback(
    (nodeId: string): MapDocumentV1 | null => {
      if (!nodeId) return null;
      if (nodeId === activeNodeIdRef.current) {
        return docRef.current;
      }
      return nodesByIdRef.current[nodeId] ?? null;
    },
    [activeNodeIdRef, docRef, nodesByIdRef],
  );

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
      const currentVpState = viewportTransformToState(viewportRef.current);
      savedViewportsByNodeRef.current.set(activeNodeIdRef.current, {
        center: [currentVpState.center[0], currentVpState.center[1]],
        zoom: currentVpState.zoom,
      });
      const prevActiveId = activeNodeIdRef.current;
      const savedCurrentDoc: MapDocumentV1 = {
        ...docRef.current,
        view: {
          ...docRef.current.view,
          viewport: currentVpState,
        },
      };
      const updatedNodes: Record<string, MapDocumentV1> = {
        ...nodesByIdRef.current,
        [prevActiveId]: savedCurrentDoc,
      };

      let effectiveTargetDoc = targetDoc;
      let workingManifest = atlasManifestRef.current;
      let refreshedAnchorCount = 0;
      let anchorsSynced = false;

      // Dynamically sync child boundaryAnchors when re-entering an already materialized child submap
      const targetStub = workingManifest.nodes[nodeId];
      if (targetStub?.parentNodeId && targetStub.parentAnchorRef) {
        const parentDoc =
          targetStub.parentNodeId === prevActiveId
            ? savedCurrentDoc
            : updatedNodes[targetStub.parentNodeId];
        if (parentDoc) {
          const parentScene =
            targetStub.parentNodeId === prevActiveId
              ? sceneRef.current
              : buildRenderScene(parentDoc);
          const refreshed = refreshChildNodeBoundaryAnchors(
            workingManifest,
            parentDoc,
            parentScene,
            nodeId,
            targetDoc,
          );
          if(refreshed.preservedEdits){
            showToast('上级地图已变化。这里有本地修改或原位置已移除，已保留这张子图。','warning');
          }
          if (refreshed.changed) {
            workingManifest = refreshed.manifest;
            effectiveTargetDoc = refreshed.document;
            updatedNodes[nodeId] = effectiveTargetDoc;
            refreshedAnchorCount = refreshed.boundaryAnchors.length;
            anchorsSynced = true;
          }
        }
      }

      nodesByIdRef.current = updatedNodes;

      const updatedManifest: AtlasManifest = {
        ...workingManifest,
        activeNodeId: nodeId,
        updatedAt: new Date().toISOString(),
      };
      atlasManifestRef.current = updatedManifest;
      activeNodeIdRef.current = nodeId;

      let nodeUndo = undoManagersByNodeRef.current.get(nodeId);
      if (!nodeUndo) {
        nodeUndo = createUndoManager(effectiveTargetDoc, 50);
        undoManagersByNodeRef.current.set(nodeId, nodeUndo);
      } else if (anchorsSynced) {
        nodeUndo.push(effectiveTargetDoc);
      }
      undoManagerRef.current = nodeUndo;

      const nextScene = buildRenderScene(effectiveTargetDoc);
      docRef.current = effectiveTargetDoc;
      sceneRef.current = nextScene;
      revisionRef.current += 1;

      setAtlasManifest(updatedManifest);
      setNodesById(updatedNodes);
      setActiveNodeId(nodeId);
      setDocument(effectiveTargetDoc);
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
      syncRealmBrushDefault(effectiveTargetDoc);

      // Restore remembered viewport center/zoom (e.g. parent overworld zoom) or fit on first visit
      const vp = viewportRef.current;
      const remembered = savedViewportsByNodeRef.current.get(nodeId);
      if (
        remembered &&
        Number.isFinite(remembered.zoom) &&
        remembered.zoom > 0 &&
        Number.isFinite(remembered.center[0]) &&
        Number.isFinite(remembered.center[1])
      ) {
        const vw = Math.max(120, vp.viewportWidth || 1280);
        const vh = Math.max(120, vp.viewportHeight || 720);
        const targetLayer = resolveActiveZLayer(effectiveTargetDoc);
        const targetBd = resolveActiveBackdrop(effectiveTargetDoc, targetLayer);
        const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
        const maxZ = computeDynamicMaxZoom(
          nextScene.width,
          nextScene.height,
          targetBd,
          6,
          undefined,
          { hasStreetLayout: Boolean(nextScene.streetLayout), dpr },
        );
        const minZ = computeDynamicMinZoom(vp, nextScene);
        const restoredScale = Math.max(minZ, Math.min(maxZ, remembered.zoom));
        const restoredVp = clampViewportToScene(
          {
            tx: vw * 0.5 - remembered.center[0] * restoredScale,
            ty: vh * 0.5 - remembered.center[1] * restoredScale,
            scale: restoredScale,
            viewportWidth: vw,
            viewportHeight: vh,
          },
          nextScene.width,
          nextScene.height,
          96,
        );
        animateViewportTo(restoredVp, true);
      } else {
        const fitted = computeSceneFitViewport(
          nextScene,
          vp.viewportWidth,
          vp.viewportHeight,
          24,
        );
        animateViewportTo(fitted, true);
      }
      hydrateBackdropForDoc(effectiveTargetDoc);
      scheduleAutoSave(effectiveTargetDoc);
      if (anchorsSynced && targetStub) {
        showToast(
          effectiveTargetDoc.extensions['wms.atlasWindow']
            ? '已按上级地图更新地形、水系与交通，可撤销。'
            : `父级路网/水系已变更，已同步「${targetStub.title}」的 ${refreshedAnchorCount} 处外部路口（点击「重塑城池 / 换种子重摇」可按新路口重排城门）`,
          'info',
        );
      }
    },
    [
      activeNodeIdRef,
      aiAutoAbortRef,
      aiAutoRunIdRef,
      aiAutoRunningRef,
      aiGeoAbortRef,
      aiGeoRunIdRef,
      aiGeoRunningRef,
      animateViewportTo,
      atlasManifestRef,
      clearLiveBackdropReference,
      docRef,
      hasUserActedRef,
      hydrateBackdropForDoc,
      nodesByIdRef,
      revisionRef,
      savedViewportsByNodeRef,
      sceneRef,
      scheduleAutoSave,
      setActiveNodeId,
      setAiAutoState,
      setAiCropRect,
      setAiGeoState,
      setAtlasManifest,
      setBackdropImportState,
      setDocument,
      setGeoDraft,
      setNodesById,
      setPolygonDraft,
      setRevision,
      setRouteDraft,
      setScalePopoverOpen,
      setScene,
      setSelection,
      setTimelinePlaying,
      setTwoPointCalibration,
      showToast,
      syncRealmBrushDefault,
      syncUndoFlags,
      undoManagerRef,
      undoManagersByNodeRef,
      viewportRef,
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
  }, [activeNodeIdRef, atlasManifestRef, navigateToAtlasNode]);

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
      const parentVpState = viewportTransformToState(viewportRef.current);
      savedViewportsByNodeRef.current.set(parentNodeId, {
        center: [parentVpState.center[0], parentVpState.center[1]],
        zoom: parentVpState.zoom,
      });
      const parentDoc: MapDocumentV1 = {
        ...docRef.current,
        view: {
          ...docRef.current.view,
          viewport: parentVpState,
        },
      };
      const parentScene = sceneRef.current;

      let childIngestGuardReleased = true;
      const releaseChildIngestGuard = () => {
        if (childIngestGuardReleased) return;
        childIngestGuardReleased = true;
        activeBackdropIngestCountRef.current = Math.max(
          0,
          activeBackdropIngestCountRef.current - 1,
        );
      };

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
          activeBackdropIngestCountRef.current += 1;
          childIngestGuardReleased = false;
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
            : options?.scaleKind==='interior' ? 'interior-floorplan'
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
              anchorSettlement?.id ??
                (anchorRef.layer === 'settlements' ? anchorRef.entityId : null),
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
                cityTitle:
                  options?.title?.trim() || anchorSettlement?.name || wbCity.cityName,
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
        childDoc.meta.title = sanitizeNonEmptyLabel(
          childDoc.meta.title,
          '未命名子图',
          MAX_PERSISTED_TITLE_LENGTH,
        );
        childDoc.meta.description = sanitizeBoundedText(
          childDoc.meta.description,
          MAX_PERSISTED_META_DESCRIPTION_LENGTH,
        );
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
            })
            .finally(() => {
              releaseChildIngestGuard();
              scheduleOrphanBlobGc({
                delayMs: 1200,
                useIdleCallback: true,
                extraProtectedHashes: [
                  backdropHash,
                  ...(ingestedBackdrop?.tilePyramid?.overviewHash
                    ? [ingestedBackdrop.tilePyramid.overviewHash]
                    : []),
                ],
              });
            });
        } else {
          releaseChildIngestGuard();
        }
      } catch (err) {
        releaseChildIngestGuard();
        const msg = err instanceof Error ? err.message : '创建内部详图失败';
        showToast(msg, 'error');
      }
    },
    [
      activeBackdropIngestCountRef,
      activeNodeIdRef,
      animateViewportTo,
      atlasManifestRef,
      clearLiveBackdropReference,
      docRef,
      getIdbAdapter,
      hasUserActedRef,
      liveBackdropHashRef,
      liveBackdropSeqRef,
      liveBackdropSourceRef,
      mountedWorldbookRef,
      nodesByIdRef,
      revisionRef,
      savedViewportsByNodeRef,
      sceneRef,
      scheduleAutoSave,
      scheduleOrphanBlobGc,
      setActiveNodeId,
      setAtlasManifest,
      setBackdropImportState,
      setBackdropLiveImage,
      setBackdropOverviewSafely,
      setBackdropVersion,
      setDocument,
      setNodesById,
      setRevision,
      setRouteDraft,
      setScene,
      setSelection,
      setTimelinePlaying,
      showToast,
      syncRealmBrushDefault,
      syncUndoFlags,
      undoManagerRef,
      undoManagersByNodeRef,
      viewportRef,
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

      const savedBlueprint = prevTargetDoc.extensions[CITY_BLUEPRINT_EXTENSION_KEY] as
        | unknown
        | undefined as CityBlueprintSpec | undefined;
      const effectiveBlueprint = opts.blueprint
        ? normalizeCityBlueprintSpec(opts.blueprint, {
            title: sanitizeNonEmptyLabel(
              opts.blueprint.title?.trim() || prevTargetDoc.meta.title,
              '未命名城池',
              MAX_PERSISTED_TITLE_LENGTH,
            ),
            settlementKind,
          })
        : savedBlueprint
          ? deepClone(savedBlueprint)
          : undefined;
      // ALWAYS recompute fresh boundaryAnchors from current parent map on reshape/reroll
      const childBounds = {
        width: prevTargetDoc.coordinateSystem.width,
        height: prevTargetDoc.coordinateSystem.height,
      };
      const surveyed=parentDoc?.scaleKind==='region' && parentDoc.extensions['wms.atlasWindow'] &&
        targetStub?.parentAnchorRef && targetStub.scaleKind==='settlement';
      const rawBoundaryAnchors = surveyed ? [] :
        parentDoc && targetStub?.parentAnchorRef
          ? computeBoundaryAnchors(
              parentDoc,
              targetStub.parentNodeId === activeNodeIdRef.current
                ? sceneRef.current
                : buildRenderScene(parentDoc),
              targetStub.parentAnchorRef,
              childBounds,
              effectiveBlueprint,
            )
          : deepClone(
              (isActiveTarget ? sceneRef.current.boundaryAnchors : undefined) ??
                targetStub?.boundaryAnchors ??
                atlasExt?.boundaryAnchors ??
                [],
            );
      const boundaryAnchors = rawBoundaryAnchors.map((a, idx) =>
        sanitizeBoundaryAnchor(a, idx),
      );


      const nextSeed = resolveCityRebuildSeed(prevTargetDoc.generator.seed,opts);
      const effectiveEraPreset = parentDoc?.view.eraPreset ?? prevTargetDoc.view.eraPreset;
      const resolvedTheme = resolveProceduralCityTheme(
        prevTargetDoc.view.themeId,
        effectiveEraPreset,
      );
      const resolvedTitle = sanitizeNonEmptyLabel(
        opts.blueprint?.title?.trim() || prevTargetDoc.meta.title,
        '未命名城池',
        MAX_PERSISTED_TITLE_LENGTH,
      );

      const rebuilt=surveyed && parentDoc && targetStub
        ? materializeChildNode({...curManifest,nodes:{...curManifest.nodes,
            [targetNodeId]:{...targetStub,seed:nextSeed}}},parentDoc,buildRenderScene(parentDoc),targetNodeId,{
            generatorId:'settlement-street',themeId:resolvedTheme,title:resolvedTitle,childBounds,
            settlementKind,cityBlueprint:effectiveBlueprint})
        : undefined;
      if(rebuilt)boundaryAnchors.splice(0,boundaryAnchors.length,...rebuilt.boundaryAnchors);
      const regenerated = rebuilt?.document ?? streetPlugin.generate({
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
        ...(effectiveEraPreset !== undefined ? { eraPreset: effectiveEraPreset } : {}),
        ...(effectiveBlueprint ? { cityBlueprint: effectiveBlueprint } : {}),
        childBounds,
      });

      regenerated.meta.id = prevTargetDoc.meta.id;
      regenerated.meta.title = sanitizeNonEmptyLabel(
        regenerated.meta.title,
        resolvedTitle,
        MAX_PERSISTED_TITLE_LENGTH,
      );
      regenerated.meta.description = sanitizeBoundedText(
        regenerated.meta.description,
        MAX_PERSISTED_META_DESCRIPTION_LENGTH,
      );
      if (effectiveBlueprint?.cityModel!=='modern' && (prevTargetDoc.view.eraPreset ?? parentDoc?.view.eraPreset)) {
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

      const warnings = (regenerated.extensions[STREET_LAYOUT_EXTENSION_KEY] as {planningWarnings?:string[]})?.planningWarnings;
      if (warnings?.length) {
        showToast(`已生成街道图，有 ${warnings.length} 处地标暂时无法安放。${warnings[0]}`, 'warning');
      } else if (opts.isReroll) {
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
      activeNodeIdRef,
      animateViewportTo,
      atlasManifestRef,
      clearLiveBackdropReference,
      docRef,
      hasUserActedRef,
      nodesByIdRef,
      revisionRef,
      sceneRef,
      scheduleAutoSave,
      setActiveNodeId,
      setAiCropRect,
      setAtlasManifest,
      setBackdropImportState,
      setBackdropOverviewSafely,
      setDocument,
      setGeoDraft,
      setNodesById,
      setPolygonDraft,
      setRevision,
      setRouteDraft,
      setScalePopoverOpen,
      setScene,
      setSelection,
      setTimelinePlaying,
      setTwoPointCalibration,
      showToast,
      syncRealmBrushDefault,
      syncUndoFlags,
      undoManagerRef,
      undoManagersByNodeRef,
      viewportRef,
    ],
  );

  const rerollStreetLayout = useCallback((): boolean => {
    return rebuildCityNodeInPlace(activeNodeIdRef.current, { isReroll: true });
  }, [activeNodeIdRef, rebuildCityNodeInPlace]);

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
    const layout = nodesByIdRef.current[curNodeId]?.extensions[STREET_LAYOUT_EXTENSION_KEY] as {planningWarnings?:string[]};
    if (ok && !layout?.planningWarnings?.length) {
      showToast(
        `已按世界书「${wb.sourceName}」${queryRes.totalMatchedCount} 条设定重建「${queryRes.cityName}」（${wbBlueprint.landmarks.length} 处地标 · ${wbBlueprint.namedStreets.length} 条街，按 Ctrl+Z 可一键撤销）`,
        'success',
      );
    }
    return ok;
  }, [
    activeNodeIdRef,
    atlasManifestRef,
    docRef,
    mountedWorldbookRef,
    nodesByIdRef,
    rebuildCityNodeInPlace,
    sceneRef,
    showToast,
  ]);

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
    [setCityBlueprintModalState, setScalePopoverOpen],
  );

  const closeCityBlueprintModal = useCallback(() => {
    setCityBlueprintModalState((prev) =>
      prev.open ? { ...prev, open: false } : prev,
    );
  }, [setCityBlueprintModalState]);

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
      activeNodeIdRef,
      cityBlueprintModalState,
      createAndEnterChildNode,
      docRef,
      rebuildCityNodeInPlace,
      selection,
      setCityBlueprintModalState,
      showToast,
    ],
  );

  return {
    editAtlasFeature,cutAtlasFeature,syncAtlasParent,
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
