/**
 * World Map Studio — Living World `world-map-studio/v1` Host Bridge Hook
 *
 * Extracted cleanly from `useMapStudio.ts` with zero behavioral change.
 */

import { runAtlasPlan } from '../../engine/atlas/plan';
import { runAviationPlan } from '../../engine/atlas/aviation';
import { createUndoManager } from '../../engine/timeline';
import { packWorldMapZip, unpackWorldMapZip } from '../../adapters/zipArchive';
import { saveHistory, type HistoryStatus } from '../../engine/atlas/history';
import { shareAtlas } from '../../engine/atlas/share';
import type { AtlasManifest } from '../../schema';
import { useCallback, useEffect } from 'react';
import type { PlanCommand, AviationCommand } from '../../schema';
import { coordinatePlan } from '../../adapters/worldbook/reconstruction';
import { reconstructWorld } from './reconstructWorld';
import {
  buildRenderScene,
  createSnapshot,
  deepClone,
  generateDocument,
  getEntityCounts,
  switchSnapshot,
} from '../../engine';
import {
  ALL_WMS_COMMAND_TYPES,
  createHostBridge,
} from '../../integration';
import {
  exportToPng,
  exportToSvg,
  focusPointInViewport,
  viewportTransformToState,
} from '../../renderer';
import {
  CURRENT_SCHEMA_VERSION,
  WMS_PROTOCOL_VERSION,
  exportToGeoJSON,
  serializeDocument,
  type ApplyMutationOptions,
  type ExportGeoJsonOptions,
  type ExportPngOptions,
  type ExportSvgOptions,
  type LayerVisibility,
  type MapDocumentV1,
  type MutationResult,
  type RenderScene,
  type ThemeId,
  type TransientOverlayPin,
  type ViewportTransform,
  type WorldMutation,
} from '../../schema';
import { getThemeTokens } from '../../themes';
import type { StudioCore } from './studioContext';
import {
  computeSceneFitViewport,
  pickSnapshotSummary,
} from './studioHelpers';

export interface UseHostBridgeDeps {
  replaceAtlasState:(manifest:AtlasManifest,nodes:Record<string,MapDocumentV1>,active:string)=>HistoryStatus | undefined;
  navigateToAtlasNode:(id:string)=>void;
  undo:()=>void;
  redo:()=>void;
  clearOverlayNamespace: (namespace?: string) => number;
  focusEntity: (
    layer: 'regions' | 'realms' | 'provinces' | 'settlements' | 'routes' | 'annotations',
    entityId: string,
    options?: { zoom?: number; highlight?: boolean; animate?: boolean },
  ) => { focused: boolean; bounds?: [number, number, number, number] };
  resetAtlasToSingleDoc: (doc: MapDocumentV1) => void;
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
  setTheme: (themeId: ThemeId) => void;
}

export function useHostBridge(core: StudioCore, deps: UseHostBridgeDeps) {
  const {
    atlasManifestRef,activeNodeIdRef,nodesByIdRef,undoManagersByNodeRef,setNodesById,setAtlasManifest,
    setDocument,
    setRevision,
    setHighlightedEntityIds,
    setHighlightColors,
    setOverlaysByNamespace,
    setHostLockedOrigin,
    configRef,
    docRef,
    sceneRef,
    revisionRef,
    viewportRef,
    overlaysRef,
    highlightsRef,
    highlightColorsRef,
    undoManagerRef,
    bridgeRef,
    hasUserActedRef,
    syncUndoFlags,
    animateViewportTo,
  } = core;
  const {
    replaceAtlasState,navigateToAtlasNode,undo,redo,
    clearOverlayNamespace,
    focusEntity,
    replaceDocumentState,
    resetAtlasToSingleDoc,
    runMutation,
    scheduleAutoSave,
    setTheme,
  } = deps;

  const applyPlan=useCallback((result:ReturnType<typeof runAtlasPlan>|ReturnType<typeof runAviationPlan>,planId:string)=>{
    const active=activeNodeIdRef.current;
    const source={...nodesByIdRef.current,[active]:docRef.current};
    if(result.nodes&&result.manifest){
      const next=result.nodes[active];
      const scene=buildRenderScene(next);
      hasUserActedRef.current=true;
      const members=result.response.report!.affectedNodes!;
      const step={child:active,parent:members[1]??active,members,planId};
      for(const id of members){
        const manager=id===active?undoManagerRef.current:
          undoManagersByNodeRef.current.get(id)??createUndoManager(source[id]);
        manager.push(result.nodes[id],step);
        undoManagersByNodeRef.current.set(id,manager);
      }
      nodesByIdRef.current=result.nodes;
      setNodesById(result.nodes);
      atlasManifestRef.current=result.manifest;
      setAtlasManifest(result.manifest);
      syncUndoFlags();
      replaceDocumentState(next,scene,'generate');
    }
  },[activeNodeIdRef,nodesByIdRef,docRef,atlasManifestRef,revisionRef,hasUserActedRef,
    undoManagerRef,undoManagersByNodeRef,setNodesById,setAtlasManifest,syncUndoFlags,replaceDocumentState]);

  const planCity=useCallback((payload:PlanCommand)=>{
    const id=activeNodeIdRef.current;
    const result=runAtlasPlan(atlasManifestRef.current,{...nodesByIdRef.current,[id]:docRef.current},
      id,revisionRef.current,payload);
    applyPlan(result,payload.plan.id);
    return result.response;
  },[applyPlan,activeNodeIdRef,atlasManifestRef,nodesByIdRef,docRef,revisionRef]);
  const planAviation=useCallback((payload:AviationCommand)=>{
    const id=activeNodeIdRef.current;
    const result=runAviationPlan(atlasManifestRef.current,{...nodesByIdRef.current,[id]:docRef.current},
      id,revisionRef.current,payload);
    applyPlan(result,payload.id);
    return result.response;
  },[applyPlan,activeNodeIdRef,atlasManifestRef,nodesByIdRef,docRef,revisionRef]);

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
          resetAtlasToSingleDoc(payload.document);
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

        'atlas:load': async ({archive,nodeId})=>{
          const rev=revisionRef.current;
          const {manifest,nodes,assets}=await unpackWorldMapZip(archive);
          const active=nodeId??manifest.activeNodeId;
          if(assets.size||Object.values(nodes).some(d=>Object.keys(d.assets).length))
            throw Error('含外部贴图的工程请在编辑器导入，以保留资源');
          if(!Object.hasOwn(nodes,active)||!Object.hasOwn(manifest.nodes,active)||
            Object.values(manifest.nodes).some(n=>n.status==='materialized'&&!Object.hasOwn(nodes,n.nodeId)))
            throw Error('图册节点不完整');
          if(revisionRef.current!==rev)throw Error('读取期间地图已变化，已保留当前编辑');
          hasUserActedRef.current=true;
          const history=replaceAtlasState(manifest,nodes,active);
          return {nodeId:active,mapId:docRef.current.meta.id,revision:revisionRef.current,nodes:Object.keys(nodes),history};
        },
        'atlas:export': async ({mode='personal'})=>{
          const revision=revisionRef.current,nodeId=activeNodeIdRef.current;
          const nodes={...nodesByIdRef.current,[nodeId]:docRef.current};
          const base={...atlasManifestRef.current,activeNodeId:nodeId};
          const project=mode==='share'?shareAtlas(base,nodes):
            {manifest:saveHistory(base,nodes,undoManagersByNodeRef.current),nodes};
          if(Object.values(project.nodes).some(d=>Object.keys(d.assets).length))
            throw Error('含外部贴图的工程请在编辑器导出，以保留资源');
          const archive=await packWorldMapZip({...project,assets:new Map()});
          if(revision!==revisionRef.current)throw Error('导出期间地图已变化，请重新导出');
          return {archive,nodeId:project.manifest.activeNodeId,revision,mode};
        },
        'atlas:navigate': ({nodeId})=>{
          if(!Object.hasOwn(nodesByIdRef.current,nodeId))throw Error('未找到已展开的地图');
          navigateToAtlasNode(nodeId);
          return {nodeId:activeNodeIdRef.current,mapId:docRef.current.meta.id,revision:revisionRef.current};
        },
        'atlas:history': ({direction,planId,expectedRevision})=>{
          const rev=revisionRef.current;
          if((expectedRevision===undefined||rev===expectedRevision)&&undoManagerRef.current.linkedStep(direction)?.planId===planId)
            (direction==='undo'?undo:redo)();
          return {applied:revisionRef.current!==rev,revision:revisionRef.current};
        },
        'city:plan': planCity,
        'aviation:plan': planAviation,

        'map:generate': (payload) => {
          hasUserActedRef.current = true;
          const themeId = docRef.current.view.themeId;
          const fitted = payload.geography ? reconstructWorld(coordinatePlan(payload.geography), {
            seed: payload.seed, params: payload.params, themeId, eraPreset: docRef.current.view.eraPreset,
          }) : null;
          const nextDoc = fitted?.document ?? generateDocument(payload.seed, payload.params, { themeId });
          const rebuilt = fitted?.scene ?? buildRenderScene(nextDoc);
          if (fitted) resetAtlasToSingleDoc(nextDoc);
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
            target = computeSceneFitViewport(
              sc,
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
    planCity,planAviation,
    animateViewportTo,
    bridgeRef,
    clearOverlayNamespace,
    configRef,
    docRef,
    focusEntity,
    hasUserActedRef,
    highlightColorsRef,
    highlightsRef,
    overlaysRef,
    replaceDocumentState,
    resetAtlasToSingleDoc,
    revisionRef,
    runMutation,
    sceneRef,
    scheduleAutoSave,
    setDocument,
    setHighlightColors,
    setHighlightedEntityIds,
    setHostLockedOrigin,
    setOverlaysByNamespace,
    setRevision,
    setTheme,
    syncUndoFlags,
    undoManagerRef,
    viewportRef,
    atlasManifestRef,activeNodeIdRef,nodesByIdRef,undoManagersByNodeRef,setNodesById,setAtlasManifest,
    replaceAtlasState,navigateToAtlasNode,undo,redo,
  ]);
  return {planCity,planAviation};
}
