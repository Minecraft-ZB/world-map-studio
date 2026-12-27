import { openAtlasWindow, enterAtlasTown } from './AtlasWindows';
import {urbanAreaAt} from '../../engine/world/metroAreas';
import {aerialSites,plateHit} from '../../renderer/world/sky';
/**
 * World Map Studio — Viewport Brush & Editor Tool Click Actions
 *
 * Encapsulates terrain/realm/province brush strokes (with strict non-surface Z-layer guards)
 * and editor single-click actions (entity selection, settlements, routes, annotations,
 * hand-drawn rivers/lakes, realm polygons, and magic wand).
 */

import { useCallback, useRef, type MouseEvent as ReactMouseEvent } from 'react';
import { hitTest, subtractRealmOverlap } from '../../engine';
import {
  MONUMENTAL_STREET_SELECTION_PREFIX,
  hitTestMonumentalStreet,
  screenToWorld,
  worldToScreen,
  type OverlayRouteHandle,
} from '../../renderer';
import {
  createTerrainSmoothMutation,
  type Vec2,
  type ViewportTransform,
} from '../../schema';
import type { UseMapStudioReturn } from '../../state';
import { ROUTE_KIND_LABELS, SETTLEMENT_KIND_LABELS } from '../labelsZh';
import {
  REALM_BRUSH_THROTTLE_MS,
  ROUTE_HANDLE_HIT_PX,
  TERRAIN_BRUSH_THROTTLE_MS,
  buildCircleBrushRing,
  clamp,
  findHitZLayerRoutePure,
  findHitZLayerSettlementPure,
  findNearestRouteHandle,
} from './viewportHelpers';

export interface UseViewportToolActionsParams {
  studio: UseMapStudioReturn;
  viewportRef: { current: ViewportTransform };
  overlayRouteHandlesRef: { current: readonly OverlayRouteHandle[] | undefined };
  getLocalScreenPoint: (clientX: number, clientY: number) => Vec2;
}

export interface UseViewportToolActionsResult {
  findHitZLayerSettlement: (
    worldPt: Vec2,
    tolerance: number,
  ) => ReturnType<typeof findHitZLayerSettlementPure>;
  findHitZLayerRoute: (
    worldPt: Vec2,
    tolerance: number,
  ) => ReturnType<typeof findHitZLayerRoutePure>;
  applyBrushAtWorld: (worldPt: Vec2, force?: boolean) => void;
  resetBrushThrottle: () => void;
  resetProvinceBrushAutoId: () => void;
  handleEditorToolClick: (
    worldPt: Vec2,
    screenPt: Vec2,
    modifiers: { shift: boolean; ctrl: boolean; alt: boolean; meta: boolean },
  ) => void;
  handleContextMenu: (e: ReactMouseEvent<HTMLDivElement>) => void;
  handleDoubleClick: (e: ReactMouseEvent<HTMLDivElement>) => void;
}

export function useViewportToolActions({
  studio,
  viewportRef,
  overlayRouteHandlesRef,
  getLocalScreenPoint,
}: UseViewportToolActionsParams): UseViewportToolActionsResult {
  const {
    document: doc,
    scene,
    theme,
    mode,
    isEmbed,
    activeTool,
    toolSettings,
    routeDraft,
    setRouteDraft,
    polygonDraft,
    appendPolygonDraftPoint,
    commitPolygonDraft,
    geoDraft,
    appendGeoDraftPoint,
    commitGeoDraft,
    runMagicWandAtPoint,
    aiCropMode,
    setSelection,
    allOverlays,
    activeZLayerId,
    activeZLayer,
    getChildNodeForEntity,
    createAndEnterChildNode,
    enterChildNode,
    twoPointCalibration,
    createNewProvince,
    upsertActiveZLayerAnnotation,
    upsertActiveZLayerSettlement,
    upsertActiveZLayerRoute,
    runMutation,
    applyBrushStep,
    notifyMapClick,
    showToast,
  } = studio;

  const provinceBrushAutoIdRef = useRef<string | null>(null);
  const lastBrushTimeRef = useRef<number>(0);
  const lastBrushWorldRef = useRef<Vec2 | null>(null);

  const resetBrushThrottle = useCallback(() => {
    lastBrushTimeRef.current = 0;
    lastBrushWorldRef.current = null;
  }, []);

  const resetProvinceBrushAutoId = useCallback(() => {
    provinceBrushAutoIdRef.current = null;
  }, []);

  const findHitZLayerSettlement = useCallback(
    (worldPt: Vec2, tolerance: number) =>
      (activeZLayer.kind==='sky'&&doc.view.layerVisibility.terrain?
        plateHit(activeZLayer.settlements??[],doc.coordinateSystem.scale,worldPt,viewportRef.current.scale,'sky'):undefined)??
      findHitZLayerSettlementPure(
        activeZLayer.settlements,
        scene.streetLayout?.landmarks,
        worldPt,
        tolerance,
      ),
    [activeZLayer.kind,activeZLayer.settlements,doc.view.layerVisibility.terrain,doc.coordinateSystem.scale,viewportRef,scene.streetLayout?.landmarks],
  );

  const findHitZLayerRoute = useCallback(
    (worldPt: Vec2, tolerance: number) =>
      findHitZLayerRoutePure(
        activeZLayer.routes,
        doc.view.layerVisibility.routes,
        worldPt,
        tolerance,
      ),
    [activeZLayer.routes, doc.view.layerVisibility.routes],
  );

  const applyBrushAtWorld = useCallback(
    (worldPt: Vec2, force = false) => {
      // Strictly isolate non-surface Z-layers from surface terrain & realm paint brushes
      if (activeZLayer.kind !== 'surface') {
        return;
      }
      const now = performance.now();
      const radius =
        activeTool === 'terrain'
          ? toolSettings.terrainBrushRadius
          : toolSettings.realmBrushRadius;
      const throttleMs =
        activeTool === 'terrain'
          ? TERRAIN_BRUSH_THROTTLE_MS
          : REALM_BRUSH_THROTTLE_MS;

      if (!force) {
        const dt = now - lastBrushTimeRef.current;
        const prevPt = lastBrushWorldRef.current;
        const distMoved = prevPt
          ? Math.hypot(worldPt[0] - prevPt[0], worldPt[1] - prevPt[1])
          : Infinity;
        if (dt < throttleMs && distMoved < radius * 0.25) {
          return;
        }
      }

      lastBrushTimeRef.current = now;
      lastBrushWorldRef.current = worldPt;

      if (activeTool === 'terrain') {
        const jagged = toolSettings.terrainBrushJagged
          ? toolSettings.terrainBrushJaggedStrength
          : 0;
        const sharpness = toolSettings.terrainBrushSharpness;
        const seaLevel = doc.generator.params.seaLevel ?? 0.45;
        if (toolSettings.terrainBrushMode === 'set_biome') {
          applyBrushStep(
            {
              type: 'terrain:modify',
              mode: 'set_biome',
              center: worldPt,
              radius,
              biome: toolSettings.terrainBrushBiome,
              falloff: 'flat',
              jagged,
              skipHydrology: true,
            },
            '绘制生物群系',
          );
        } else if (toolSettings.terrainBrushMode === 'smooth') {
          applyBrushStep(
            createTerrainSmoothMutation({
              center: worldPt,
              radius,
              delta: 0.5,
              falloff: 'smooth',
              falloffSharpness: sharpness,
              jagged,
              skipHydrology: true,
            }),
            '笔刷平滑地形',
          );
        } else if (toolSettings.terrainBrushMode === 'hill') {
          applyBrushStep(
            {
              type: 'terrain:modify',
              mode: 'set_elevation',
              center: worldPt,
              radius,
              elevation: Math.min(0.84, seaLevel + 0.24),
              falloff: 'smooth',
              falloffSharpness: sharpness,
              jagged,
              skipHydrology: true,
            },
            '笔刷雕刻丘陵',
          );
        } else if (toolSettings.terrainBrushMode === 'plain') {
          applyBrushStep(
            {
              type: 'terrain:modify',
              mode: 'set_elevation',
              center: worldPt,
              radius,
              elevation: Math.min(0.68, seaLevel + 0.09),
              falloff: 'smooth',
              falloffSharpness: sharpness,
              jagged,
              skipHydrology: true,
            },
            '笔刷铺展平原陆地',
          );
        } else if (
          toolSettings.terrainBrushMode === 'raise' ||
          toolSettings.terrainBrushMode === 'lower'
        ) {
          applyBrushStep(
            {
              type: 'terrain:modify',
              mode: toolSettings.terrainBrushMode,
              center: worldPt,
              radius,
              delta: 0.16,
              falloff: 'smooth',
              falloffSharpness: sharpness,
              jagged,
              skipHydrology: true,
            },
            toolSettings.terrainBrushMode === 'raise' ? '笔刷抬高山脉' : '笔刷挖为海洋',
          );
        }
      } else if (activeTool === 'realm') {
        const isEraser = toolSettings.realmToolMode === 'eraser';
        if (toolSettings.territoryEditTarget === 'province') {
          const circleRing = buildCircleBrushRing(worldPt, radius, 16);
          const provinces = doc.layers.provinces ?? [];
          if (isEraser) {
            const brushMinX = worldPt[0] - radius - 2;
            const brushMinY = worldPt[1] - radius - 2;
            const brushMaxX = worldPt[0] + radius + 2;
            const brushMaxY = worldPt[1] + radius + 2;
            for (const prov of provinces) {
              if (prov.locked || prov.polygons.length === 0) continue;
              let touchesBBox = false;
              for (const poly of prov.polygons) {
                const outer = poly[0];
                if (!outer) continue;
                let pMinX = Infinity;
                let pMinY = Infinity;
                let pMaxX = -Infinity;
                let pMaxY = -Infinity;
                for (const [px, py] of outer) {
                  if (px < pMinX) pMinX = px;
                  if (py < pMinY) pMinY = py;
                  if (px > pMaxX) pMaxX = px;
                  if (py > pMaxY) pMaxY = py;
                }
                if (
                  pMaxX >= brushMinX &&
                  pMinX <= brushMaxX &&
                  pMaxY >= brushMinY &&
                  pMinY <= brushMaxY
                ) {
                  touchesBBox = true;
                  break;
                }
              }
              if (!touchesBBox) continue;
              const remaining = subtractRealmOverlap(prov.polygons, [[circleRing]]);
              applyBrushStep(
                {
                  type: 'province:update',
                  id: prov.id,
                  patch: { polygons: remaining },
                },
                `擦除行省「${prov.name}」边界`,
              );
            }
            return;
          }

          let targetProvId =
            toolSettings.provinceBrushTargetId ?? provinceBrushAutoIdRef.current;
          if (!targetProvId || !provinces.some((p) => p.id === targetProvId)) {
            targetProvId = createNewProvince();
            provinceBrushAutoIdRef.current = targetProvId;
          }
          if (targetProvId) {
            const targetProv = provinces.find((p) => p.id === targetProvId);
            applyBrushStep(
              {
                type: 'province:addPolygon',
                provinceId: targetProvId,
                ring: circleRing,
                mode: 'append',
                smoothPasses: 0,
                subtractOthers: toolSettings.realmSubtractOthers,
              },
              targetProv ? `涂抹行省「${targetProv.name}」边界` : '涂抹行省边界',
            );
          }
          return;
        }

        const targetRealm =
          !isEraser && toolSettings.realmBrushTargetId
            ? doc.layers.realms.find((r) => r.id === toolSettings.realmBrushTargetId)
            : null;
        applyBrushStep(
          {
            type: 'territory:transfer',
            targetRealmId: targetRealm ? targetRealm.id : null,
            center: worldPt,
            radius,
            updateSettlements: true,
            allowAnyCanvas: true,
          },
          targetRealm ? `扩划「${targetRealm.name}」疆域` : '擦除势力疆域为无主之地',
        );
      }
    },
    [
      activeTool,
      activeZLayer.kind,
      applyBrushStep,
      createNewProvince,
      doc.generator.params.seaLevel,
      doc.layers.provinces,
      doc.layers.realms,
      toolSettings,
    ],
  );

  const handleEditorToolClick = useCallback(
    (
      worldPt: Vec2,
      screenPt: Vec2,
      modifiers: { shift: boolean; ctrl: boolean; alt: boolean; meta: boolean },
    ) => {
      const clampedWorld: Vec2 = [
        Math.round(clamp(worldPt[0], 10, scene.width - 10) * 10) / 10,
        Math.round(clamp(worldPt[1], 10, scene.height - 10) * 10) / 10,
      ];
      const worldTolerance = Math.max(10, 15 / Math.max(0.35, viewportRef.current.scale));

      if (mode !== 'editor' || activeTool === 'select') {
        // When editing a non-surface Z-layer, prioritize hitting entities owned by this Z-layer
        if (activeZLayerId !== 'surface') {
          const zSettle = findHitZLayerSettlement(worldPt, worldTolerance);
          if (zSettle) {
            setSelection({ layer: 'settlements', entityId: zSettle.id });
            return;
          }
          const zAnn = (activeZLayer.annotations ?? []).find(
            (a) =>
              Math.hypot(a.position[0] - worldPt[0], a.position[1] - worldPt[1]) <=
              worldTolerance * 1.25,
          );
          if (zAnn) {
            setSelection({ layer: 'annotations', entityId: zAnn.id });
            return;
          }
          const zRoute = findHitZLayerRoute(worldPt, worldTolerance);
          if (zRoute) {
            setSelection({ layer: 'routes', entityId: zRoute.id });
            return;
          }
          const hitStreet = hitTestMonumentalStreet(scene.streetLayout, worldPt, worldTolerance);
          if (hitStreet) {
            setSelection({
              layer: 'routes',
              entityId: `${MONUMENTAL_STREET_SELECTION_PREFIX}${hitStreet.id}`,
            });
            return;
          }
          // Reference layer under onion skin is strictly locked against accidental clicks
          if (activeZLayer.kind !== 'bathymetry') {
            setSelection(null);
            return;
          }
        }

        const hit = hitTest(scene, worldPt, worldTolerance, allOverlays, {
          layerVisibility: doc.view.layerVisibility,
          includeRegions: true,
        });
        if (
          scene.streetLayout &&
          hit.kind !== 'overlay' &&
          hit.kind !== 'settlement' &&
          hit.kind !== 'annotation' &&
          hit.kind !== 'route'
        ) {
          const hitStreet = hitTestMonumentalStreet(scene.streetLayout, worldPt, worldTolerance);
          if (hitStreet) {
            setSelection({
              layer: 'routes',
              entityId: `${MONUMENTAL_STREET_SELECTION_PREFIX}${hitStreet.id}`,
            });
            return;
          }
        }
        notifyMapClick(hit, screenPt, modifiers);
        return;
      }

      if (activeTool === 'settlement') {
        const kind = toolSettings.settlementKind;
        const kindLabel = SETTLEMENT_KIND_LABELS[kind];
        if (activeZLayerId !== 'surface') {
          const zList = activeZLayer.settlements ?? [];
          const createdId = upsertActiveZLayerSettlement({
            name: `${activeZLayer.label}${kindLabel} ${zList.length + 1}`,
            kind,
            status: 'thriving',
            importance: 3,
            position: clampedWorld,
            source: 'manual',
          });
          if (createdId) {
            setSelection({ layer: 'settlements', entityId: createdId });
          }
          const layerDisplay = activeZLayer.label.endsWith('层')
            ? activeZLayer.label
            : `${activeZLayer.label}层`;
          showToast(`已在「${layerDisplay}」新建${kindLabel}`, 'success');
          return;
        }
        const nextNum = doc.layers.settlements.length + 1;
        const res = runMutation(
          {
            type: 'settlement:create',
            settlement: {
              name: `新${kindLabel} ${nextNum}`,
              kind,
              status: 'thriving',
              position: clampedWorld,
              source: 'manual',
            },
          },
          { actor: 'user' },
        );
        const createdId = res.affectedEntityIds[0];
        if (createdId) {
          setSelection({ layer: 'settlements', entityId: createdId });
        }
        showToast(`已新建${kindLabel}，可在右侧面板修改名称与属性`, 'success');
        return;
      }

      if (activeTool === 'route') {
        const hit = hitTest(scene, worldPt, worldTolerance * 1.25, [], {
          layerVisibility: doc.view.layerVisibility,
          includeRegions: false,
        });
        const snappedSettlement =
          activeZLayerId === 'surface' && hit.kind === 'settlement' && hit.entityId
            ? doc.layers.settlements.find((s) => s.id === hit.entityId)
            : undefined;

        const targetPoint: Vec2 = snappedSettlement
          ? [snappedSettlement.position[0], snappedSettlement.position[1]]
          : clampedWorld;
        const targetId = snappedSettlement?.id ?? null;
        const targetLabel = snappedSettlement?.name ?? '自定义点位';

        if (!routeDraft) {
          setRouteDraft({
            fromId: targetId,
            fromPoint: targetPoint,
            fromLabel: targetLabel,
          });
          showToast(
            `已选起点「${targetLabel}」，请点击终点城镇或画布完成${ROUTE_KIND_LABELS[toolSettings.routeKind]}修筑`,
            'info',
          );
          return;
        }

        if (targetId && routeDraft.fromId && targetId === routeDraft.fromId) {
          showToast('终点与起点相同，请选择另一座城镇或画布位置', 'warning');
          return;
        }

        const kind = toolSettings.routeKind;
        const kindLabel = ROUTE_KIND_LABELS[kind];
        const routeName =
          routeDraft.fromId && targetId
            ? `${routeDraft.fromLabel}—${targetLabel}${kindLabel}`
            : `新${kindLabel} ${(activeZLayerId === 'surface' ? doc.layers.routes.length : (activeZLayer.routes?.length ?? 0)) + 1}`;

        if (activeZLayerId !== 'surface') {
          const createdId = upsertActiveZLayerRoute({
            name: routeName,
            kind,
            status: 'active',
            fromId: null,
            toId: null,
            waypoints: [routeDraft.fromPoint, targetPoint],
            source: 'manual',
          });
          setRouteDraft(null);
          if (createdId) {
            setSelection({ layer: 'routes', entityId: createdId });
          }
          const layerDisplay = activeZLayer.label.endsWith('层')
            ? activeZLayer.label
            : `${activeZLayer.label}层`;
          showToast(`已在「${layerDisplay}」修筑「${routeName}」`, 'success');
          return;
        }

        const res = runMutation(
          {
            type: 'route:create',
            route: {
              name: routeName,
              kind,
              status: 'active',
              fromId: routeDraft.fromId,
              toId: targetId,
              autoPath: Boolean(routeDraft.fromId && targetId),
              waypoints:
                routeDraft.fromId && targetId
                  ? undefined
                  : [routeDraft.fromPoint, targetPoint],
              source: 'manual',
            },
          },
          { actor: 'user' },
        );

        setRouteDraft(null);
        const createdId = res.affectedEntityIds[0];
        if (createdId) {
          setSelection({ layer: 'routes', entityId: createdId });
        }
        showToast(`已修筑「${routeName}」`, 'success');
        return;
      }

      if (activeTool === 'annotation') {
        const preset = toolSettings.annotationPreset;
        const styleMap = {
          pin: {
            kind: 'pin' as const,
            text:
              activeZLayer.kind === 'bathymetry'
                ? '海底遗迹 / 沉船点'
                : '新地图标注',
            style: { color: theme.overlays.questColor },
          },
          warning: {
            kind: 'pin' as const,
            text: '危险警示点',
            style: { color: theme.overlays.alertColor, badge: '警示', icon: 'warning' },
          },
          battle: {
            kind: 'pin' as const,
            text: '战役发生地',
            style: { color: theme.overlays.armyColor, badge: '战地', icon: 'battle' },
          },
          label: {
            kind: 'label' as const,
            text: '新地理标注',
            style: { color: theme.typography.settlementColor, fontSize: 13 },
          },
        }[preset];

        if (activeZLayerId !== 'surface') {
          const createdId = upsertActiveZLayerAnnotation({
            kind: styleMap.kind,
            text: styleMap.text,
            position: clampedWorld,
            style: styleMap.style,
            source: 'manual',
          });
          if (createdId) {
            setSelection({ layer: 'annotations', entityId: createdId });
          }
          const layerDisplay = activeZLayer.label.endsWith('层')
            ? activeZLayer.label
            : `${activeZLayer.label}层`;
          showToast(`已在「${layerDisplay}」添加标注`, 'success');
          return;
        }

        const res = runMutation(
          {
            type: 'annotation:upsert',
            annotation: {
              kind: styleMap.kind,
              text: styleMap.text,
              position: clampedWorld,
              style: styleMap.style,
              source: 'manual',
            },
          },
          { actor: 'user' },
        );
        const createdId = res.affectedEntityIds[0];
        if (createdId) {
          setSelection({ layer: 'annotations', entityId: createdId });
        }
        showToast('已添加地图标注，可在右侧面板修改文字', 'success');
        return;
      }

      if (
        activeTool === 'terrain' &&
        (toolSettings.terrainBrushMode === 'river' ||
          toolSettings.terrainBrushMode === 'lake')
      ) {
        if (activeZLayer.kind !== 'surface') {
          showToast(
            `当前位于「${activeZLayer.label}」，地形与河湖画笔仅在地表层可用`,
            'warning',
          );
          return;
        }
        const geoPoint: Vec2 = [
          Math.round(clamp(worldPt[0], 0, scene.width) * 10) / 10,
          Math.round(clamp(worldPt[1], 0, scene.height) * 10) / 10,
        ];
        if (toolSettings.terrainBrushMode === 'lake' && geoDraft.length >= 3) {
          const firstScreen = worldToScreen(geoDraft[0], viewportRef.current);
          if (
            Math.hypot(screenPt[0] - firstScreen[0], screenPt[1] - firstScreen[1]) <= 14
          ) {
            commitGeoDraft();
            return;
          }
        }
        if (geoDraft.length > 0) {
          const lastScreen = worldToScreen(
            geoDraft[geoDraft.length - 1],
            viewportRef.current,
          );
          if (
            Math.hypot(screenPt[0] - lastScreen[0], screenPt[1] - lastScreen[1]) < 4
          ) {
            return;
          }
        }
        appendGeoDraftPoint(geoPoint);
        return;
      }

      if (activeTool === 'realm') {
        if (activeZLayer.kind !== 'surface') {
          showToast(
            `当前位于「${activeZLayer.label}」，国家与行省疆域画笔仅在地表层可用`,
            'warning',
          );
          return;
        }
        if (toolSettings.realmToolMode === 'polygon') {
          const polyPoint: Vec2 = [
            Math.round(clamp(worldPt[0], 0, scene.width) * 10) / 10,
            Math.round(clamp(worldPt[1], 0, scene.height) * 10) / 10,
          ];
          if (polygonDraft.length >= 3) {
            const firstScreen = worldToScreen(polygonDraft[0], viewportRef.current);
            if (
              Math.hypot(screenPt[0] - firstScreen[0], screenPt[1] - firstScreen[1]) <= 14
            ) {
              commitPolygonDraft();
              return;
            }
          }
          if (polygonDraft.length > 0) {
            const lastScreen = worldToScreen(
              polygonDraft[polygonDraft.length - 1],
              viewportRef.current,
            );
            if (
              Math.hypot(screenPt[0] - lastScreen[0], screenPt[1] - lastScreen[1]) < 4
            ) {
              // Avoid duplicate tail vertex right before a closing double-click
              return;
            }
          }
          appendPolygonDraftPoint(polyPoint);
          return;
        }

        if (toolSettings.realmToolMode === 'wand') {
          void runMagicWandAtPoint(worldPt);
          return;
        }
      }
    },
    [
      activeTool,
      activeZLayer,
      activeZLayerId,
      allOverlays,
      appendGeoDraftPoint,
      appendPolygonDraftPoint,
      commitGeoDraft,
      commitPolygonDraft,
      doc.layers.routes.length,
      doc.layers.settlements,
      doc.view.layerVisibility,
      findHitZLayerRoute,
      findHitZLayerSettlement,
      geoDraft,
      mode,
      notifyMapClick,
      polygonDraft,
      routeDraft,
      runMagicWandAtPoint,
      runMutation,
      scene,
      setRouteDraft,
      setSelection,
      showToast,
      theme.overlays.alertColor,
      theme.overlays.armyColor,
      theme.overlays.questColor,
      theme.typography.settlementColor,
      toolSettings,
      upsertActiveZLayerAnnotation,
      upsertActiveZLayerRoute,
      upsertActiveZLayerSettlement,
      viewportRef,
    ],
  );

  const handleContextMenu = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>) => {
      e.preventDefault();
      if (
        mode !== 'editor' ||
        isEmbed ||
        aiCropMode ||
        twoPointCalibration.active
      ) {
        return;
      }
      const handles = overlayRouteHandlesRef.current;
      if (!handles || handles.length === 0) return;

      const screenPt = getLocalScreenPoint(e.clientX, e.clientY);
      const hitVertex = findNearestRouteHandle(
        handles,
        screenPt,
        ROUTE_HANDLE_HIT_PX + 2,
        'vertex',
      );
      if (!hitVertex) return;

      const isZRoute = activeZLayerId !== 'surface';
      const candidateRoutes = isZRoute
        ? (activeZLayer.routes ?? [])
        : doc.layers.routes;
      const rte = candidateRoutes.find((r) => r.id === hitVertex.routeId);
      if (!rte) return;
      if (rte.locked) {
        showToast(`路线「${rte.name}」已锁定，无法删除拐点`, 'warning');
        return;
      }
      if (hitVertex.isEndpoint || rte.waypoints.length <= 2) {
        showToast('起止端点不可删除（路线至少保留 2 个端点）', 'info');
        return;
      }
      if (hitVertex.index <= 0 || hitVertex.index >= rte.waypoints.length - 1) {
        return;
      }
      const nextWaypoints = rte.waypoints
        .filter((_, idx) => idx !== hitVertex.index)
        .map((p): Vec2 => [p[0], p[1]]);
      if (isZRoute) {
        upsertActiveZLayerRoute({
          ...rte,
          waypoints: nextWaypoints,
        });
      } else {
        runMutation(
          {
            type: 'route:update',
            id: rte.id,
            patch: { waypoints: nextWaypoints },
          },
          { actor: 'user', summary: `删除路线「${rte.name}」拐点` },
        );
      }
      showToast(`已删除「${rte.name}」拐点（可 Ctrl+Z 撤销）`, 'info');
    },
    [
      activeZLayer.routes,
      activeZLayerId,
      aiCropMode,
      doc.layers.routes,
      getLocalScreenPoint,
      isEmbed,
      mode,
      overlayRouteHandlesRef,
      runMutation,
      showToast,
      twoPointCalibration.active,
      upsertActiveZLayerRoute,
    ],
  );

  const handleDoubleClick = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>) => {
      if (aiCropMode) return;
      if (
        mode === 'editor' &&
        activeTool === 'terrain' &&
        (toolSettings.terrainBrushMode === 'river' ||
          toolSettings.terrainBrushMode === 'lake')
      ) {
        const minPts = toolSettings.terrainBrushMode === 'river' ? 2 : 3;
        if (geoDraft.length >= minPts) {
          commitGeoDraft();
        }
        return;
      }
      if (
        mode === 'editor' &&
        activeTool === 'realm' &&
        toolSettings.realmToolMode === 'polygon'
      ) {
        if (polygonDraft.length >= 3) {
          commitPolygonDraft();
        }
        return;
      }
      if (activeTool !== 'select' && mode === 'editor') return;
      const screenPt = getLocalScreenPoint(e.clientX, e.clientY);
      const worldPt = screenToWorld(screenPt, viewportRef.current);
      const tol = Math.max(12, 16 / Math.max(0.35, viewportRef.current.scale));

      const openWard=mode==='editor' && !!scene.streetLayout && doc.scaleKind==='settlement';
      if (activeZLayer.kind === 'floor' || activeZLayerId !== 'surface') {
        const zStl = findHitZLayerSettlement(worldPt, tol);
        if (!zStl && openWard) return openAtlasWindow(studio,worldPt);
        if (zStl) {
          const child = getChildNodeForEntity(zStl.id, 'settlements');
          if (child) {
            enterChildNode(child.nodeId);
            return;
          }
          if(mode==='editor' && activeZLayer.kind==='sky'){
            if(!scene.streetLayout && (doc.scaleKind??'world')==='world' && !doc.view.backdrop)
              return openAtlasWindow(studio,zStl.position,zStl);
            void createAndEnterChildNode(
              {entityId:zStl.id,layer:'settlements',position:zStl.position},
              {title:zStl.name+' · 浮空岛',scaleKind:'settlement',generatorId:'settlement-street'},
            );
          } else if (mode === 'editor' && activeZLayer.kind === 'floor') {
            void createAndEnterChildNode(
              {
                entityId: zStl.id,
                layer: 'settlements',
                position: [zStl.position[0], zStl.position[1]],
              },
              {
                title: `${zStl.name}室内平面`,
                scaleKind: 'interior',
                generatorId: 'interior-floorplan',
              },
            );
          }
        }
        return;
      }

      if(doc.view.layerVisibility.terrain&&!scene.streetLayout){
        const plate=plateHit(aerialSites(doc),doc.coordinateSystem.scale,worldPt,viewportRef.current.scale,'surface');
        const child=plate&&getChildNodeForEntity(plate.id,'settlements');
        if(child){enterChildNode(child.nodeId);return;}
        if(plate && mode==='editor'){
          if(doc.scaleKind==='region')return enterAtlasTown(studio,plate);
          if((doc.scaleKind??'world')==='world')return openAtlasWindow(studio,plate.position,plate);
        }
      }
      const hit = hitTest(scene, worldPt, tol, [], {
        layerVisibility: doc.view.layerVisibility,
        includeRegions: false,
      });
      const settlementId = hit.kind==='settlement'?hit.entityId:
        doc.view.layerVisibility.settlements ? urbanAreaAt(scene,worldPt) : undefined;
      if(!settlementId && mode==='editor' && (openWard || (!scene.streetLayout && (doc.scaleKind??'world')==='world' && !doc.view.backdrop))){
        if(worldPt[0]>=0 && worldPt[1]>=0 && worldPt[0]<=scene.width && worldPt[1]<=scene.height)
          openAtlasWindow(studio,worldPt);
        return;
      }
      if (settlementId) {
        const child = getChildNodeForEntity(settlementId, 'settlements');
        if (child) {
          enterChildNode(child.nodeId);
          return;
        }
        if (mode === 'editor') {
          const stl = doc.layers.settlements.find((s) => s.id === settlementId);
          if (stl) {
            if(!scene.streetLayout && (doc.scaleKind??'world')==='world' && !doc.view.backdrop){
              openAtlasWindow(studio,stl.position,stl);
              return;
            }
            void createAndEnterChildNode(
              {
                entityId: stl.id,
                layer: 'settlements',
                position: [stl.position[0], stl.position[1]],
              },
              scene.streetLayout
                ? {
                    title: `${stl.name}室内平面`,
                    scaleKind: 'interior',
                    generatorId: 'interior-floorplan',
                  }
                : {
                    title: `${stl.name}街道图`,
                    generatorId: 'settlement-street',
                  },
            );
          }
        }
      }
    },
    [
      activeTool,
      activeZLayer.kind,
      activeZLayerId,
      aiCropMode,
      commitGeoDraft,
      commitPolygonDraft,
      studio,
      createAndEnterChildNode,
      doc,
      enterChildNode,
      findHitZLayerSettlement,
      geoDraft.length,
      getChildNodeForEntity,
      getLocalScreenPoint,
      mode,
      polygonDraft.length,
      scene,
      toolSettings.realmToolMode,
      toolSettings.terrainBrushMode,
      viewportRef,
    ],
  );

  return {
    findHitZLayerSettlement,
    findHitZLayerRoute,
    applyBrushAtWorld,
    resetBrushThrottle,
    resetProvinceBrushAutoId,
    handleEditorToolClick,
    handleContextMenu,
    handleDoubleClick,
  };
}
