/**
 * World Map Studio — Host Bridge Sync Hook (`useHostBridgeSync.ts`)
 *
 * Extracted from `useMapStudio.ts` (Wave 2 Slice D decomposition).
 * Wires the complete 16-command / 9-event `world-map-studio/v1` Host Bridge
 * for cross-web iframe embedding, ensuring `map:load` / `map:generate` reset
 * the atlas tree cleanly (`XMOD-01`).
 */

import { useEffect, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import {
  buildRenderScene,
  createSnapshot,
  deepClone,
  generateDocument,
  getEntityCounts,
  switchSnapshot,
  type UndoRedoManager,
} from '../../engine';
import {
  ALL_WMS_COMMAND_TYPES,
  createHostBridge,
  type HostBridge,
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
import { computeSceneFitViewport, pickSnapshotSummary } from '../studioHelpers';
import type { SelectableLayer, StudioRuntimeConfig } from '../types';

export interface UseHostBridgeSyncParams {
  configRef: MutableRefObject<StudioRuntimeConfig>;
  bridgeRef: MutableRefObject<HostBridge | null>;
  docRef: MutableRefObject<MapDocumentV1>;
  sceneRef: MutableRefObject<RenderScene>;
  revisionRef: MutableRefObject<number>;
  viewportRef: MutableRefObject<ViewportTransform>;
  overlaysRef: MutableRefObject<Record<string, TransientOverlayPin[]>>;
  highlightsRef: MutableRefObject<Set<string>>;
  highlightColorsRef: MutableRefObject<Map<string, string>>;
  undoManagerRef: MutableRefObject<UndoRedoManager>;
  hasUserActedRef: MutableRefObject<boolean>;

  setHostLockedOrigin: Dispatch<SetStateAction<string | null>>;
  setDocument: Dispatch<SetStateAction<MapDocumentV1>>;
  setRevision: Dispatch<SetStateAction<number>>;
  setHighlightedEntityIds: Dispatch<SetStateAction<Set<string>>>;
  setHighlightColors: Dispatch<SetStateAction<Map<string, string>>>;
  setOverlaysByNamespace: Dispatch<
    SetStateAction<Record<string, TransientOverlayPin[]>>
  >;

  animateViewportTo: (target: ViewportTransform, animate?: boolean) => void;
  clearOverlayNamespace: (namespace?: string) => number;
  focusEntity: (
    layer: Exclude<SelectableLayer, 'overlays'>,
    entityId: string,
    options?: { zoom?: number; highlight?: boolean; animate?: boolean },
  ) => { focused: boolean; bounds?: [number, number, number, number] };
  replaceDocumentState: (
    nextDoc: MapDocumentV1,
    nextScene: RenderScene,
    reason: 'generate' | 'import' | 'timeline',
    options?: { resetUndo?: boolean; fitViewport?: boolean },
  ) => void;
  resetAtlasToSingleDoc: (nextDoc: MapDocumentV1) => void;
  runMutation: (
    mutation: WorldMutation,
    options?: ApplyMutationOptions,
  ) => MutationResult;
  scheduleAutoSave: (docToSave: MapDocumentV1) => void;
  setTheme: (themeId: ThemeId) => void;
  syncUndoFlags: () => void;
}

export function useHostBridgeSync(p: UseHostBridgeSyncParams): void {
  const {
    configRef,
    bridgeRef,
    docRef,
    sceneRef,
    revisionRef,
    viewportRef,
    overlaysRef,
    highlightsRef,
    highlightColorsRef,
    undoManagerRef,
    hasUserActedRef,
    setHostLockedOrigin,
    setDocument,
    setRevision,
    setHighlightedEntityIds,
    setHighlightColors,
    setOverlaysByNamespace,
    animateViewportTo,
    clearOverlayNamespace,
    focusEntity,
    replaceDocumentState,
    resetAtlasToSingleDoc,
    runMutation,
    scheduleAutoSave,
    setTheme,
    syncUndoFlags,
  } = p;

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

        'map:generate': (payload) => {
          hasUserActedRef.current = true;
          const nextDoc = generateDocument(payload.seed, payload.params, {
            themeId: docRef.current.view.themeId,
          });
          const rebuilt = buildRenderScene(nextDoc);
          resetAtlasToSingleDoc(nextDoc);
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
    bridgeRef,
    animateViewportTo,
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
  ]);
}
