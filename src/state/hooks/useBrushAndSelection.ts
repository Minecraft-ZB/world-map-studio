/**
 * World Map Studio — Viewport Controls, Brush Strokes, Polygon/Geo/Magic-Wand Tools & Selection Hook
 *
 * Extracted cleanly from `useMapStudio.ts` with zero behavioral change.
 */

import { useCallback } from 'react';
import {
  extractMagicWandPolygonFromImage,
  type MagicWandPolygon,
} from '../../adapters';
import {
  REALM_COLOR_PALETTE,
  applyMutation,
  buildRenderScene,
  deepClone,
  findEntityBounds,
} from '../../engine';
import {
  computeDynamicMaxZoom,
  focusBoundsInViewport,
  focusPointInViewport,
  resolveBackdropBounds,
  viewportTransformToState,
  zoomAtPoint,
} from '../../renderer';
import {
  CUSTOM_GEOGRAPHY_EXTENSION_KEY,
  type AppMode,
  type ApplyMutationOptions,
  type CustomGeographyExtension,
  type HitTestResult,
  type MapDocumentV1,
  type MutationResult,
  type SingleWorldMutation,
  type TransientOverlayPin,
  type Vec2,
  type ViewportTransform,
  type WorldMutation,
} from '../../schema';
import type {
  EntitySelection,
  SelectableLayer,
  StudioTool,
  ToolSettings,
} from '../types';
import type { StudioCore } from './studioContext';
import {
  closeCanvasSource,
  computeDynamicMinZoom,
  computeProvinceFallbackBounds,
  computeSceneFitViewport,
  decodeBlobToCanvasSource,
  findEntityLayerInDoc,
  persistTouchBrushHintDismissed,
  resolveActiveBackdrop,
  resolveActiveZLayer,
  resolveEntityObject,
} from './studioHelpers';

export interface UseBrushAndSelectionDeps {
  runMutation: (
    mutation: WorldMutation,
    options?: ApplyMutationOptions,
  ) => MutationResult;
  scheduleAutoSave: (docToSave: MapDocumentV1) => void;
}

export function useBrushAndSelection(
  core: StudioCore,
  deps: UseBrushAndSelectionDeps,
) {
  const {
    setDocument,
    setScene,
    setRevision,
    setModeState,
    setPolygonDraft,
    setGeoDraft,
    setScalePopoverOpen,
    setTwoPointCalibration,
    setAiCropMode,
    setGenerateDrawerOpen,
    setLayersSearchOpen,
    setLayersSearchFocusToken,
    setMobileSheetRequest,
    setPanelsHidden,
    setTimelinePlaying,
    setTouchBrushHintDismissed,
    setActiveToolState,
    setToolSettings,
    setRouteDraft,
    setSelection,
    setHighlightedEntityIds,
    setHighlightColors,
    setOverlaysByNamespace,
    configRef,
    docRef,
    sceneRef,
    revisionRef,
    viewportRef,
    overlaysRef,
    highlightsRef,
    highlightColorsRef,
    modeRef,
    undoManagerRef,
    backdropOverviewRef,
    liveBackdropSourceRef,
    liveBackdropHashRef,
    toolSettingsRef,
    polygonDraftRef,
    geoDraftRef,
    bridgeRef,
    hasViewportMeasuredRef,
    initialFocusAppliedRef,
    hasUserActedRef,
    brushStrokeActiveRef,
    brushStrokeDirtyRef,
    brushStrokeSkippedHydrologyRef,
    brushStrokeLastMutationRef,
    brushStrokeSummaryRef,
    getIdbAdapter,
    showToast,
    syncUndoFlags,
    cancelViewportAnimation,
    commitViewport,
    animateViewportTo,
  } = core;
  const { runMutation, scheduleAutoSave } = deps;

  /* ---- Viewport Navigation & Entity Focus ---- */

  const setViewportDirect = useCallback(
    (next: ViewportTransform) => {
      cancelViewportAnimation();
      commitViewport(next, true);
    },
    [cancelViewportAnimation, commitViewport],
  );

  const fitToScreen = useCallback(
    (animate = true) => {
      const vp = viewportRef.current;
      const sc = sceneRef.current;
      const target = computeSceneFitViewport(
        sc,
        vp.viewportWidth,
        vp.viewportHeight,
        24,
      );
      animateViewportTo(target, animate);
    },
    [animateViewportTo, sceneRef, viewportRef],
  );

  const zoomByFactor = useCallback(
    (factor: number, focalScreenPoint?: Vec2) => {
      cancelViewportAnimation();
      const vp = viewportRef.current;
      const focal: Vec2 = focalScreenPoint ?? [
        vp.viewportWidth * 0.5,
        vp.viewportHeight * 0.5,
      ];
      const activeLayer = resolveActiveZLayer(docRef.current);
      const currentBackdrop =
        activeLayer.kind === 'surface'
          ? (docRef.current.view.backdrop ?? null)
          : (activeLayer.backdrop ?? null);
      const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
      const maxZoom = computeDynamicMaxZoom(
        sceneRef.current.width,
        sceneRef.current.height,
        currentBackdrop,
        6,
        undefined,
        { hasStreetLayout: Boolean(sceneRef.current.streetLayout), dpr },
      );
      const minZoom = computeDynamicMinZoom(vp, sceneRef.current);
      const next = zoomAtPoint(vp, focal, factor, minZoom, maxZoom);
      commitViewport(next, true);
    },
    [cancelViewportAnimation, commitViewport, docRef, sceneRef, viewportRef],
  );

  const zoomToScale = useCallback(
    (targetScale: number, animate = true) => {
      if (!Number.isFinite(targetScale) || targetScale <= 0) return;
      const vp = viewportRef.current;
      const focal: Vec2 = [vp.viewportWidth * 0.5, vp.viewportHeight * 0.5];
      const activeLayer = resolveActiveZLayer(docRef.current);
      const currentBackdrop =
        activeLayer.kind === 'surface'
          ? (docRef.current.view.backdrop ?? null)
          : (activeLayer.backdrop ?? null);
      const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
      const maxZoom = computeDynamicMaxZoom(
        sceneRef.current.width,
        sceneRef.current.height,
        currentBackdrop,
        6,
        undefined,
        { hasStreetLayout: Boolean(sceneRef.current.streetLayout), dpr },
      );
      const minZoom = computeDynamicMinZoom(vp, sceneRef.current);
      const factor = targetScale / Math.max(0.01, vp.scale);
      const next = zoomAtPoint(vp, focal, factor, minZoom, maxZoom);
      animateViewportTo(next, animate);
    },
    [animateViewportTo, docRef, sceneRef, viewportRef],
  );

  const focusEntity = useCallback(
    (
      layer: 'regions' | 'realms' | 'provinces' | 'settlements' | 'routes' | 'annotations',
      entityId: string,
      options?: { zoom?: number; highlight?: boolean; animate?: boolean },
    ): { focused: boolean; bounds?: [number, number, number, number] } => {
      let bounds: [number, number, number, number] | null = null;
      if (layer === 'provinces') {
        const prov = (docRef.current.layers.provinces ?? []).find(
          (p) => p.id === entityId,
        );
        if (prov) {
          bounds = computeProvinceFallbackBounds(prov);
        }
      } else {
        bounds = findEntityBounds(docRef.current, sceneRef.current, layer, entityId);
        if (!bounds) {
          const curLayer = resolveActiveZLayer(docRef.current);
          if (layer === 'settlements') {
            const zStl = (curLayer.settlements ?? []).find((s) => s.id === entityId);
            if (zStl) {
              bounds = [
                zStl.position[0] - 45,
                zStl.position[1] - 45,
                zStl.position[0] + 45,
                zStl.position[1] + 45,
              ];
            }
          } else if (layer === 'annotations') {
            const zAnn = (curLayer.annotations ?? []).find((a) => a.id === entityId);
            if (zAnn) {
              bounds = [
                zAnn.position[0] - 40,
                zAnn.position[1] - 40,
                zAnn.position[0] + 40,
                zAnn.position[1] + 40,
              ];
            }
          } else if (layer === 'routes') {
            const zRte = (curLayer.routes ?? []).find((r) => r.id === entityId);
            if (zRte && zRte.waypoints.length > 0) {
              let minX = Infinity;
              let minY = Infinity;
              let maxX = -Infinity;
              let maxY = -Infinity;
              for (const [x, y] of zRte.waypoints) {
                if (x < minX) minX = x;
                if (y < minY) minY = y;
                if (x > maxX) maxX = x;
                if (y > maxY) maxY = y;
              }
              bounds = [minX - 20, minY - 20, maxX + 20, maxY + 20];
            }
          }
        }
      }
      if (!bounds) {
        return { focused: false };
      }

      const vp = viewportRef.current;
      let target: ViewportTransform;
      if (options?.zoom !== undefined && Number.isFinite(options.zoom)) {
        const cx = (bounds[0] + bounds[2]) * 0.5;
        const cy = (bounds[1] + bounds[3]) * 0.5;
        target = focusPointInViewport(
          [cx, cy],
          options.zoom,
          vp.viewportWidth,
          vp.viewportHeight,
        );
      } else {
        target = focusBoundsInViewport(
          bounds,
          vp.viewportWidth,
          vp.viewportHeight,
          2.4,
          56,
        );
      }

      animateViewportTo(target, options?.animate !== false);

      if (options?.highlight) {
        const nextSet = new Set(highlightsRef.current);
        nextSet.add(entityId);
        highlightsRef.current = nextSet;
        setHighlightedEntityIds(nextSet);
      }

      return { focused: true, bounds };
    },
    [
      animateViewportTo,
      docRef,
      highlightsRef,
      sceneRef,
      setHighlightedEntityIds,
      viewportRef,
    ],
  );

  const handleViewportResize = useCallback(
    (width: number, height: number) => {
      if (width <= 0 || height <= 0) return;
      const prev = viewportRef.current;

      if (!hasViewportMeasuredRef.current) {
        hasViewportMeasuredRef.current = true;
        const sc = sceneRef.current;
        const fitted = computeSceneFitViewport(sc, width, height, 24);
        commitViewport(fitted, false);

        if (!initialFocusAppliedRef.current && configRef.current.initialFocus) {
          initialFocusAppliedRef.current = true;
          const targetId = configRef.current.initialFocus;
          const layer = findEntityLayerInDoc(docRef.current, targetId);
          if (layer) {
            focusEntity(layer, targetId, { highlight: true, animate: false });
          }
        }
        return;
      }

      if (prev.viewportWidth === width && prev.viewportHeight === height) {
        return;
      }

      const centerState = viewportTransformToState(prev);
      const preserved = focusPointInViewport(
        centerState.center,
        centerState.zoom,
        width,
        height,
      );
      commitViewport(preserved, false);
    },
    [
      commitViewport,
      configRef,
      docRef,
      focusEntity,
      hasViewportMeasuredRef,
      initialFocusAppliedRef,
      sceneRef,
      viewportRef,
    ],
  );

  /* ---- Brush Stroke Grouping ---- */

  const beginBrushStroke = useCallback(() => {
    setTimelinePlaying(false);
    brushStrokeActiveRef.current = true;
    brushStrokeDirtyRef.current = false;
    brushStrokeSkippedHydrologyRef.current = false;
    brushStrokeLastMutationRef.current = null;
    brushStrokeSummaryRef.current = '';
  }, [
    brushStrokeActiveRef,
    brushStrokeDirtyRef,
    brushStrokeLastMutationRef,
    brushStrokeSkippedHydrologyRef,
    brushStrokeSummaryRef,
    setTimelinePlaying,
  ]);

  const applyBrushStep = useCallback(
    (mutation: WorldMutation, summary: string) => {
      hasUserActedRef.current = true;
      const result = applyMutation(docRef.current, mutation, {
        actor: 'user',
        summary,
        recordLog: false,
      });
      docRef.current = result.document;
      sceneRef.current = result.scene;
      brushStrokeDirtyRef.current = true;
      if (mutation.type === 'terrain:modify' && mutation.skipHydrology) {
        brushStrokeSkippedHydrologyRef.current = true;
      }
      brushStrokeLastMutationRef.current = mutation;
      brushStrokeSummaryRef.current = summary;
      setDocument(result.document);
      setScene(result.scene);
    },
    [
      brushStrokeDirtyRef,
      brushStrokeLastMutationRef,
      brushStrokeSkippedHydrologyRef,
      brushStrokeSummaryRef,
      docRef,
      hasUserActedRef,
      sceneRef,
      setDocument,
      setScene,
    ],
  );

  const endBrushStroke = useCallback(() => {
    if (!brushStrokeActiveRef.current) return;
    brushStrokeActiveRef.current = false;

    if (!brushStrokeDirtyRef.current) return;
    brushStrokeDirtyRef.current = false;
    const neededHydrologyCommit = brushStrokeSkippedHydrologyRef.current;
    brushStrokeSkippedHydrologyRef.current = false;

    const finalDoc = deepClone(docRef.current);
    const lastMut = brushStrokeLastMutationRef.current;
    if (lastMut) {
      const cleanedMut = deepClone(lastMut);
      if (cleanedMut.type === 'terrain:modify' && 'skipHydrology' in cleanedMut) {
        delete cleanedMut.skipHydrology;
      }
      finalDoc.timeline.eventLog.push({
        id: `evt_brush_${Date.now().toString(36)}`,
        timestamp: new Date().toISOString(),
        snapshotId: finalDoc.timeline.activeSnapshotId,
        actor: 'user',
        summary: brushStrokeSummaryRef.current || '画笔地形/势力绘制',
        mutation: cleanedMut,
      });
    }

    if (neededHydrologyCommit) {
      const fullScene = buildRenderScene(finalDoc, { skipHydrology: false });
      sceneRef.current = fullScene;
      setScene(fullScene);
    }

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
      changedLayers: ['terrain', 'biomes', 'water', 'realms', 'labels'],
    });
  }, [
    bridgeRef,
    brushStrokeActiveRef,
    brushStrokeDirtyRef,
    brushStrokeLastMutationRef,
    brushStrokeSkippedHydrologyRef,
    brushStrokeSummaryRef,
    docRef,
    revisionRef,
    sceneRef,
    scheduleAutoSave,
    setDocument,
    setRevision,
    setScene,
    syncUndoFlags,
    undoManagerRef,
  ]);

  /* ---- Realm / Province Polygon Drawing, Hand-Drawn Geography & Local Magic Wand ---- */

  const createNewProvince = useCallback(
    (options?: {
      name?: string;
      realmId?: string | null;
      color?: string;
    }): string | null => {
      const curDoc = docRef.current;
      const curScene = sceneRef.current;
      const existingProvinces = curDoc.layers.provinces ?? [];
      const idx = existingProvinces.length;
      const parentRealmId =
        options?.realmId !== undefined
          ? options.realmId
          : toolSettingsRef.current.provinceParentRealmId;
      const validParentId =
        parentRealmId && curDoc.layers.realms.some((r) => r.id === parentRealmId)
          ? parentRealmId
          : null;
      const name = options?.name?.trim() || `新行省 ${idx + 1}`;
      const anchor: Vec2 = [curScene.width * 0.5, curScene.height * 0.5];
      const res = runMutation(
        {
          type: 'province:create',
          province: {
            name,
            realmId: validParentId,
            ...(options?.color ? { color: options.color } : {}),
            labelAnchor: anchor,
            source: 'manual',
          },
        },
        { actor: 'user', summary: `建立新行省「${name}」` },
      );
      const createdId = res.affectedEntityIds[0] ?? null;
      if (createdId) {
        setToolSettings((prev) => ({
          ...prev,
          territoryEditTarget: 'province',
          provinceBrushTargetId: createdId,
          ...(prev.realmToolMode === 'eraser' ? { realmToolMode: 'brush' } : {}),
        }));
      }
      return createdId;
    },
    [docRef, runMutation, sceneRef, setToolSettings, toolSettingsRef],
  );

  const commitRingToActiveTerritory = useCallback(
    (
      ring: Vec2[],
      actionVerb: string,
      holes?: Vec2[][],
    ): { id: string; name: string; isProvince: boolean } | null => {
      if (ring.length < 3) return null;
      const curDoc = docRef.current;
      const curLayer = resolveActiveZLayer(curDoc);
      if (curLayer.kind !== 'surface') {
        showToast(
          `当前位于「${curLayer.label}」，国家与行省疆域绘制仅在地表层可用`,
          'warning',
        );
        return null;
      }
      const settings = toolSettingsRef.current;
      const subtractOthers = settings.realmSubtractOthers;
      const holesPatch = holes && holes.length > 0 ? { holes } : {};

      if (settings.territoryEditTarget === 'province') {
        const existingProvinces = curDoc.layers.provinces ?? [];
        const targetProv = settings.provinceBrushTargetId
          ? existingProvinces.find((p) => p.id === settings.provinceBrushTargetId)
          : undefined;

        if (targetProv) {
          runMutation(
            {
              type: 'province:addPolygon',
              provinceId: targetProv.id,
              ring,
              ...holesPatch,
              mode: 'append',
              smoothPasses: 0,
              subtractOthers,
            },
            { actor: 'user', summary: `${actionVerb}「${targetProv.name}」行省边界` },
          );
          return { id: targetProv.id, name: targetProv.name, isProvince: true };
        }

        const usedIds = new Set(existingProvinces.map((p) => p.id));
        let idx = existingProvinces.length + 1;
        while (usedIds.has(`prov_${idx}`)) {
          idx += 1;
        }
        const newProvId = `prov_${idx}`;
        const newProvName = `新行省 ${existingProvinces.length + 1}`;
        const parentRealmId =
          settings.provinceParentRealmId &&
          curDoc.layers.realms.some((r) => r.id === settings.provinceParentRealmId)
            ? settings.provinceParentRealmId
            : null;

        let cx = 0;
        let cy = 0;
        for (const pt of ring) {
          cx += pt[0];
          cy += pt[1];
        }
        const anchor: Vec2 = [
          Math.round((cx / ring.length) * 10) / 10,
          Math.round((cy / ring.length) * 10) / 10,
        ];

        const batchMutations: SingleWorldMutation[] = [
          {
            type: 'province:create',
            province: {
              id: newProvId,
              name: newProvName,
              realmId: parentRealmId,
              labelAnchor: anchor,
              source: 'manual',
            },
          },
          {
            type: 'province:addPolygon',
            provinceId: newProvId,
            ring,
            ...holesPatch,
            mode: 'append',
            smoothPasses: 0,
            subtractOthers,
          },
        ];

        runMutation(
          {
            type: 'world:batch',
            mutations: batchMutations,
            summary: `${actionVerb}并新建行省「${newProvName}」`,
          },
          { actor: 'user', summary: `${actionVerb}并新建行省「${newProvName}」` },
        );

        setToolSettings((prev) => ({
          ...prev,
          provinceBrushTargetId: newProvId,
        }));
        return { id: newProvId, name: newProvName, isProvince: true };
      }

      const targetId = settings.realmBrushTargetId;
      const existingRealm = targetId
        ? curDoc.layers.realms.find((r) => r.id === targetId)
        : undefined;

      if (existingRealm) {
        runMutation(
          {
            type: 'realm:addPolygon',
            realmId: existingRealm.id,
            ring,
            ...holesPatch,
            mode: 'append',
            smoothPasses: 0,
            updateSettlements: true,
            subtractOthers,
          },
          { actor: 'user', summary: `${actionVerb}「${existingRealm.name}」疆域` },
        );
        return { id: existingRealm.id, name: existingRealm.name, isProvince: false };
      }

      const usedIds = new Set(curDoc.layers.realms.map((r) => r.id));
      let idx = curDoc.layers.realms.length + 1;
      while (usedIds.has(`realm_${idx}`)) {
        idx += 1;
      }
      const newRealmId = `realm_${idx}`;
      const newRealmName = `新势力 ${curDoc.layers.realms.length + 1}`;
      const color =
        REALM_COLOR_PALETTE[curDoc.layers.realms.length % REALM_COLOR_PALETTE.length];

      let cx = 0;
      let cy = 0;
      for (const pt of ring) {
        cx += pt[0];
        cy += pt[1];
      }
      const anchor: Vec2 = [
        Math.round((cx / ring.length) * 10) / 10,
        Math.round((cy / ring.length) * 10) / 10,
      ];

      const batchMutations: SingleWorldMutation[] = [
        {
          type: 'realm:create',
          realm: {
            id: newRealmId,
            name: newRealmName,
            type: 'kingdom',
            color,
            labelAnchor: anchor,
            source: 'manual',
            allowAnyCanvas: true,
          },
        },
        {
          type: 'realm:addPolygon',
          realmId: newRealmId,
          ring,
          ...holesPatch,
          mode: 'append',
          smoothPasses: 0,
          updateSettlements: true,
          subtractOthers,
        },
      ];

      runMutation(
        {
          type: 'world:batch',
          mutations: batchMutations,
          summary: `${actionVerb}并新建势力「${newRealmName}」`,
        },
        { actor: 'user', summary: `${actionVerb}并新建势力「${newRealmName}」` },
      );

      setToolSettings((prev) => ({ ...prev, realmBrushTargetId: newRealmId }));
      return { id: newRealmId, name: newRealmName, isProvince: false };
    },
    [docRef, runMutation, setToolSettings, showToast, toolSettingsRef],
  );

  const appendPolygonDraftPoint = useCallback(
    (point: Vec2) => {
      setPolygonDraft((prev) => [
        ...prev,
        [Math.round(point[0] * 10) / 10, Math.round(point[1] * 10) / 10],
      ]);
    },
    [setPolygonDraft],
  );

  const popPolygonDraftPoint = useCallback(() => {
    setPolygonDraft((prev) => (prev.length > 0 ? prev.slice(0, -1) : prev));
  }, [setPolygonDraft]);

  const clearPolygonDraft = useCallback(() => {
    setPolygonDraft([]);
  }, [setPolygonDraft]);

  const commitPolygonDraft = useCallback((): boolean => {
    const pts = polygonDraftRef.current;
    if (pts.length < 3) {
      showToast('多边形至少需要 3 个顶点才能闭合', 'warning');
      return false;
    }
    const committed = commitRingToActiveTerritory(pts, '多边形圈地');
    setPolygonDraft([]);
    if (committed) {
      showToast(
        committed.isProvince
          ? `已为行省「${committed.name}」写入多边形边界（${pts.length} 个顶点，可 Ctrl+Z 撤销）`
          : `已为「${committed.name}」写入多边形疆域（${pts.length} 个顶点，可 Ctrl+Z 撤销）`,
        'success',
      );
      return true;
    }
    return false;
  }, [commitRingToActiveTerritory, polygonDraftRef, setPolygonDraft, showToast]);

  const appendGeoDraftPoint = useCallback(
    (point: Vec2) => {
      setGeoDraft((prev) => [
        ...prev,
        [Math.round(point[0] * 10) / 10, Math.round(point[1] * 10) / 10],
      ]);
    },
    [setGeoDraft],
  );

  const popGeoDraftPoint = useCallback(() => {
    setGeoDraft((prev) => (prev.length > 0 ? prev.slice(0, -1) : prev));
  }, [setGeoDraft]);

  const clearGeoDraft = useCallback(() => {
    setGeoDraft([]);
  }, [setGeoDraft]);

  const commitGeoDraft = useCallback((): boolean => {
    const curLayer = resolveActiveZLayer(docRef.current);
    if (curLayer.kind !== 'surface') {
      showToast(`当前位于「${curLayer.label}」，手绘河湖仅在地表层可用`, 'warning');
      setGeoDraft([]);
      return false;
    }
    const pts = geoDraftRef.current;
    const brushMode = toolSettingsRef.current.terrainBrushMode;
    const geoExt = docRef.current.extensions?.[CUSTOM_GEOGRAPHY_EXTENSION_KEY] as
      | CustomGeographyExtension
      | undefined;

    if (brushMode === 'river') {
      if (pts.length < 2) {
        showToast('手绘河道至少需要 2 个点', 'warning');
        return false;
      }
      const nextNum = (geoExt?.rivers?.length ?? 0) + 1;
      const width = toolSettingsRef.current.riverBrushWidth;
      runMutation(
        {
          type: 'geography:add_river',
          river: {
            name: `手绘河道 ${nextNum}`,
            points: pts,
            width,
            source: 'manual',
          },
        },
        { actor: 'user', summary: `手绘河道 ${nextNum}（${pts.length} 点）` },
      );
      setGeoDraft([]);
      showToast(`已绘制河道（${pts.length} 个拐点，可 Ctrl+Z 撤销）`, 'success');
      return true;
    }

    if (brushMode === 'lake') {
      if (pts.length < 3) {
        showToast('手绘湖泊至少需要 3 个顶点才能闭合', 'warning');
        return false;
      }
      const nextNum = (geoExt?.lakes?.length ?? 0) + 1;
      runMutation(
        {
          type: 'geography:add_lake',
          lake: {
            name: `手绘湖泊 ${nextNum}`,
            polygon: pts,
            source: 'manual',
          },
        },
        { actor: 'user', summary: `手绘湖泊 ${nextNum}（${pts.length} 顶点）` },
      );
      setGeoDraft([]);
      showToast(`已绘制湖泊（${pts.length} 个顶点，可 Ctrl+Z 撤销）`, 'success');
      return true;
    }

    setGeoDraft([]);
    return false;
  }, [docRef, geoDraftRef, runMutation, setGeoDraft, showToast, toolSettingsRef]);

  const runMagicWandAtPoint = useCallback(
    async (worldPoint: Vec2): Promise<boolean> => {
      const curDoc = docRef.current;
      const curScene = sceneRef.current;
      const curLayer = resolveActiveZLayer(curDoc);
      const curBd = resolveActiveBackdrop(curDoc, curLayer);
      if (!curBd) {
        showToast('请先在「新建 / 底图」导入地图图片，再使用魔棒吸色圈地', 'warning');
        return false;
      }

      const bounds = resolveBackdropBounds(curBd, curScene.width, curScene.height);
      if (
        worldPoint[0] < bounds[0] ||
        worldPoint[0] > bounds[2] ||
        worldPoint[1] < bounds[1] ||
        worldPoint[1] > bounds[3]
      ) {
        showToast('请点击底图图片区域内部的色块', 'warning');
        return false;
      }

      const tolerance = toolSettingsRef.current.wandTolerance;
      let source: CanvasImageSource | null = null;
      let releaseTemp = () => {};

      if (
        liveBackdropSourceRef.current &&
        liveBackdropHashRef.current === curBd.hash
      ) {
        source = liveBackdropSourceRef.current;
      } else if (backdropOverviewRef.current) {
        source = backdropOverviewRef.current;
      } else if (curBd.hash) {
        const blob = await getIdbAdapter().getBlob(curBd.hash);
        if (blob) {
          const decoded = await decodeBlobToCanvasSource(blob);
          if (decoded) {
            source = decoded;
            releaseTemp = () => closeCanvasSource(decoded);
          }
        }
      }

      if (!source) {
        showToast('底图图像尚未就绪，请稍候重试', 'warning');
        return false;
      }

      try {
        const res = extractMagicWandPolygonFromImage(source, worldPoint, bounds, {
          tolerance,
        });
        if (!res || res.ring.length < 3) {
          showToast(
            `未识别到封闭色块（当前容差 ${tolerance}），请点击色块内部或适当调高容差`,
            'warning',
          );
          return false;
        }
        const wandHoles = (res as MagicWandPolygon & { holes?: Vec2[][] }).holes;
        const committed = commitRingToActiveTerritory(
          res.ring,
          '魔棒吸色圈地',
          wandHoles,
        );
        if (committed) {
          showToast(
            committed.isProvince
              ? `魔棒已圈选行省「${committed.name}」边界（${res.ring.length} 个边界点，可 Ctrl+Z 撤销）`
              : `魔棒已圈选「${committed.name}」疆域（${res.ring.length} 个边界点，可 Ctrl+Z 撤销）`,
            'success',
          );
          return true;
        }
        return false;
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : '魔棒色块提取失败，请适当调整容差重试',
          'error',
        );
        return false;
      } finally {
        releaseTemp();
      }
    },
    [
      backdropOverviewRef,
      commitRingToActiveTerritory,
      docRef,
      getIdbAdapter,
      liveBackdropHashRef,
      liveBackdropSourceRef,
      sceneRef,
      showToast,
      toolSettingsRef,
    ],
  );

  /* ---- UI Panels, Tool Selection, Overlays, Highlights & Click Dispatch ---- */

  const openLayersSearch = useCallback(
    (focusInput = true) => {
      setPanelsHidden(false);
      setLayersSearchOpen(true);
      if (focusInput) {
        setLayersSearchFocusToken((prev) => prev + 1);
      }
    },
    [setLayersSearchFocusToken, setLayersSearchOpen, setPanelsHidden],
  );

  const requestMobileSheetTab = useCallback(
    (tab: 'generate' | 'layers' | 'timeline' | 'inspector') => {
      setPanelsHidden(false);
      setMobileSheetRequest((prev) => ({ tab, seq: (prev?.seq ?? 0) + 1 }));
    },
    [setMobileSheetRequest, setPanelsHidden],
  );

  const dismissTouchBrushHint = useCallback(() => {
    setTouchBrushHintDismissed(true);
    persistTouchBrushHintDismissed();
  }, [setTouchBrushHintDismissed]);

  const clearOverlayNamespace = useCallback(
    (namespace?: string): number => {
      const current = overlaysRef.current;
      let cleared = 0;
      const next: Record<string, TransientOverlayPin[]> = {};
      if (namespace) {
        for (const [ns, pins] of Object.entries(current)) {
          if (ns === namespace) {
            cleared += pins.length;
          } else {
            next[ns] = pins;
          }
        }
      } else {
        for (const pins of Object.values(current)) {
          cleared += pins.length;
        }
      }
      overlaysRef.current = next;
      setOverlaysByNamespace(next);
      return cleared;
    },
    [overlaysRef, setOverlaysByNamespace],
  );

  const clearHighlights = useCallback(() => {
    highlightsRef.current = new Set();
    highlightColorsRef.current = new Map();
    setHighlightedEntityIds(new Set());
    setHighlightColors(new Map());
  }, [
    highlightColorsRef,
    highlightsRef,
    setHighlightColors,
    setHighlightedEntityIds,
  ]);

  const setGenerateDrawerOpenSafe = useCallback(
    (open: boolean) => {
      setGenerateDrawerOpen(open);
      if (open) {
        setActiveToolState('select');
        setRouteDraft(null);
        setPolygonDraft([]);
        setGeoDraft([]);
      }
    },
    [
      setActiveToolState,
      setGenerateDrawerOpen,
      setGeoDraft,
      setPolygonDraft,
      setRouteDraft,
    ],
  );

  const setSelectionSafe = useCallback(
    (sel: EntitySelection | null) => {
      setSelection(sel);
      if (sel !== null) {
        setLayersSearchOpen(false);
      }
    },
    [setLayersSearchOpen, setSelection],
  );

  const setActiveTool = useCallback(
    (tool: StudioTool) => {
      const curLayer = resolveActiveZLayer(docRef.current);
      if (curLayer.kind !== 'surface' && (tool === 'terrain' || tool === 'realm')) {
        showToast(
          `当前位于「${curLayer.label}」，地形与势力疆域画笔仅在地表层可用（避免误涂毁坏地表大陆与版图）`,
          'warning',
        );
        setActiveToolState('select');
        return;
      }
      setActiveToolState(tool);
      if (tool !== 'select') {
        setGenerateDrawerOpen(false);
      }
      setRouteDraft(null);
      if (tool !== 'realm') {
        setPolygonDraft([]);
      }
      if (tool !== 'terrain') {
        setGeoDraft([]);
      }
    },
    [
      docRef,
      setActiveToolState,
      setGenerateDrawerOpen,
      setGeoDraft,
      setPolygonDraft,
      setRouteDraft,
      showToast,
    ],
  );

  const updateToolSettings = useCallback(
    (patch: Partial<ToolSettings>) => {
      const prevTerrainMode = toolSettingsRef.current.terrainBrushMode;
      setToolSettings((prev) => ({ ...prev, ...patch }));
      if (
        (patch.realmToolMode && patch.realmToolMode !== 'polygon') ||
        patch.territoryEditTarget !== undefined
      ) {
        setPolygonDraft([]);
      }
      if (
        patch.terrainBrushMode !== undefined &&
        patch.terrainBrushMode !== prevTerrainMode
      ) {
        setGeoDraft([]);
      }
    },
    [setGeoDraft, setPolygonDraft, setToolSettings, toolSettingsRef],
  );

  const setMode = useCallback(
    (nextMode: AppMode) => {
      if (configRef.current.mode === 'embed') return;
      modeRef.current = nextMode;
      setModeState(nextMode);
      if (nextMode === 'viewer') {
        setActiveToolState('select');
        setRouteDraft(null);
        setPolygonDraft([]);
        setGeoDraft([]);
        setAiCropMode(false);
        setScalePopoverOpen(false);
        setTwoPointCalibration({ active: false, pointA: null, pointB: null });
        setGenerateDrawerOpen(false);
      }
    },
    [
      configRef,
      modeRef,
      setActiveToolState,
      setAiCropMode,
      setGenerateDrawerOpen,
      setGeoDraft,
      setModeState,
      setPolygonDraft,
      setRouteDraft,
      setScalePopoverOpen,
      setTwoPointCalibration,
    ],
  );

  const togglePanelsHidden = useCallback(() => {
    setPanelsHidden((prev) => !prev);
  }, [setPanelsHidden]);

  const notifyMapClick = useCallback(
    (
      hit: HitTestResult,
      screenPoint: Vec2,
      modifiers: { shift: boolean; ctrl: boolean; alt: boolean; meta: boolean },
    ) => {
      if (hit.kind === 'overlay' && hit.entityId) {
        const pin = Object.values(overlaysRef.current)
          .flat()
          .find((p) => p.id === hit.entityId);
        if (pin) {
          setSelectionSafe({ layer: 'overlays', entityId: pin.id });
          bridgeRef.current?.emit('overlay:click', {
            pin,
            canvasPoint: hit.worldPoint,
            screenPoint,
          });
          return;
        }
      }

      if (hit.kind === 'province' && hit.entityId) {
        const prov = (docRef.current.layers.provinces ?? []).find(
          (p) => p.id === hit.entityId,
        );
        if (prov) {
          setSelectionSafe({ layer: 'provinces', entityId: prov.id });
          return;
        }
      }

      const layerMap: Partial<
        Record<
          HitTestResult['kind'],
          'settlements' | 'annotations' | 'routes' | 'realms' | 'regions'
        >
      > = {
        settlement: 'settlements',
        annotation: 'annotations',
        route: 'routes',
        realm: 'realms',
        region: 'regions',
      };

      const matchedLayer = layerMap[hit.kind];
      if (matchedLayer && hit.entityId) {
        const entity = resolveEntityObject(docRef.current, matchedLayer, hit.entityId);
        if (entity) {
          setSelectionSafe({
            layer: matchedLayer as SelectableLayer,
            entityId: hit.entityId,
          });
          bridgeRef.current?.emit('entity:click', {
            layer: matchedLayer,
            entityId: hit.entityId,
            entity,
            canvasPoint: hit.worldPoint,
            screenPoint,
            modifiers,
          });
          return;
        }
      }

      setSelectionSafe(null);
      bridgeRef.current?.emit('canvas:click', {
        canvasPoint: hit.worldPoint,
        terrainInfo: hit.terrainInfo,
      });
    },
    [bridgeRef, docRef, overlaysRef, setSelectionSafe],
  );

  return {
    setViewportDirect,
    fitToScreen,
    zoomByFactor,
    zoomToScale,
    focusEntity,
    handleViewportResize,
    beginBrushStroke,
    applyBrushStep,
    endBrushStroke,
    createNewProvince,
    commitRingToActiveTerritory,
    appendPolygonDraftPoint,
    popPolygonDraftPoint,
    clearPolygonDraft,
    commitPolygonDraft,
    appendGeoDraftPoint,
    popGeoDraftPoint,
    clearGeoDraft,
    commitGeoDraft,
    runMagicWandAtPoint,
    openLayersSearch,
    requestMobileSheetTab,
    dismissTouchBrushHint,
    clearOverlayNamespace,
    clearHighlights,
    setGenerateDrawerOpenSafe,
    setSelectionSafe,
    setActiveTool,
    updateToolSettings,
    setMode,
    togglePanelsHidden,
    notifyMapClick,
  };
}
