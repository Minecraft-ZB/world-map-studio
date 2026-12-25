/**
 * World Map Studio — Viewport Pointer, Pinch-Zoom, Drag & Canvas DnD Hook
 *
 * Handles unified Pointer Events (desktop mouse pan/click/drag/brush + mobile
 * single-finger pan & two-finger pinch-to-zoom), route vertex/midpoint editing,
 * settlement dragging, AI 1:1 local crop drag, double-click drill-down,
 * right-click route vertex deletion, Spacebar temporary pan, hover readouts,
 * and direct canvas image drag-and-drop.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { hitTest, sampleTerrainAtPoint } from '../../engine';
import {
  MONUMENTAL_STREET_SELECTION_PREFIX,
  hitTestMonumentalStreet,
  panViewport,
  screenToWorld,
  zoomAtPoint,
  type OverlayRouteHandle,
} from '../../renderer';
import type {
  BBox,
  TerrainPointSample,
  Vec2,
  ViewportTransform,
} from '../../schema';
import type { BathymetryHoverInfo, UseMapStudioReturn } from '../../state';
import { useViewportToolActions } from './viewportBrushAndTools';
import {
  DRAG_THRESHOLD_PX,
  ROUTE_HANDLE_HIT_PX,
  clamp,
  findHoveredCityZone,
  findNearestRouteHandle,
  getViewportCursorClass,
  indexCityZoneBlocks,
  isPointInsideBackdrop,
  type CityZoneHoverInfo,
  type DragRouteVertexState,
  type DragSettlementState,
} from './viewportHelpers';

export interface UseViewportPointerParams {
  studio: UseMapStudioReturn;
  containerRef: { current: HTMLDivElement | null };
  viewportRef: { current: ViewportTransform };
  minZoomRef: { current: number };
  maxZoomRef: { current: number };
  overlayRouteHandlesRef: { current: readonly OverlayRouteHandle[] | undefined };
  shouldShowTerrainHover: boolean;
  shouldShowCityZonePill: boolean;
}

export interface UseViewportPointerResult {
  spacePressed: boolean;
  isPanning: boolean;
  pointerScreen: Vec2 | null;
  dragSettlement: DragSettlementState | null;
  dragRouteVertex: DragRouteVertexState | null;
  bathymetryHover: BathymetryHoverInfo | null;
  terrainHover: TerrainPointSample | null;
  cityZoneHover: CityZoneHoverInfo | null;
  aiCropDraft: BBox | null;
  canvasImageDragOver: boolean;
  cursorClass: string;
  onPointerDown: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerMove: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerUp: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerCancel: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerLeave: () => void;
  handleDoubleClick: (e: ReactMouseEvent<HTMLDivElement>) => void;
  handleContextMenu: (e: ReactMouseEvent<HTMLDivElement>) => void;
  handleCanvasDragEnter: (e: ReactDragEvent<HTMLDivElement>) => void;
  handleCanvasDragOver: (e: ReactDragEvent<HTMLDivElement>) => void;
  handleCanvasDragLeave: (e: ReactDragEvent<HTMLDivElement>) => void;
  handleCanvasDrop: (e: ReactDragEvent<HTMLDivElement>) => void;
}

export function useViewportPointer({
  studio,
  containerRef,
  viewportRef,
  minZoomRef,
  maxZoomRef,
  overlayRouteHandlesRef,
  shouldShowTerrainHover,
  shouldShowCityZonePill,
}: UseViewportPointerParams): UseViewportPointerResult {
  const {
    document: doc,
    scene,
    mode,
    isEmbed,
    setGenerateDrawerOpen,
    activeTool,
    toolSettings,
    aiCropMode,
    completeAiCropSelection,
    setSelection,
    hoveredEntityId,
    setHoveredEntityId,
    allOverlays,
    activeBackdrop,
    importBackdropImage,
    activeZLayerId,
    activeZLayer,
    twoPointCalibration,
    pickTwoPointCalibrationPoint,
    upsertActiveZLayerSettlement,
    upsertActiveZLayerRoute,
    setViewportDirect,
    runMutation,
    beginBrushStroke,
    endBrushStroke,
    showToast,
  } = studio;

  const [spacePressed, setSpacePressed] = useState<boolean>(false);
  const [isPanning, setIsPanning] = useState<boolean>(false);
  const [pointerScreen, setPointerScreen] = useState<Vec2 | null>(null);
  const [dragSettlement, setDragSettlement] = useState<DragSettlementState | null>(null);
  const [dragRouteVertex, setDragRouteVertex] = useState<DragRouteVertexState | null>(null);
  const [bathymetryHover, setBathymetryHover] = useState<BathymetryHoverInfo | null>(null);
  const [terrainHover, setTerrainHover] = useState<TerrainPointSample | null>(null);
  const [cityZoneHover, setCityZoneHover] = useState<CityZoneHoverInfo | null>(null);
  const [aiCropDraft, setAiCropDraft] = useState<BBox | null>(null);
  const [canvasImageDragOver, setCanvasImageDragOver] = useState<boolean>(false);

  const dragDepthRef = useRef<number>(0);
  const lastTerrainHoverTimeRef = useRef<number>(0);
  const lastCityZoneHoverTimeRef = useRef<number>(0);

  const indexedCityZoneBlocks = useMemo(
    () => indexCityZoneBlocks(scene.streetLayout),
    [scene.streetLayout],
  );

  useEffect(() => {
    if (activeZLayer.kind !== 'bathymetry') {
      setBathymetryHover(null);
    }
  }, [activeZLayer.kind]);

  useEffect(() => {
    if (!shouldShowTerrainHover) {
      setTerrainHover(null);
    }
  }, [shouldShowTerrainHover]);

  useEffect(() => {
    if (!shouldShowCityZonePill) {
      setCityZoneHover(null);
    }
  }, [shouldShowCityZonePill]);

  useEffect(() => {
    if (!aiCropMode) {
      setAiCropDraft(null);
    }
  }, [aiCropMode]);

  // Spacebar temporary hand pan
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code !== 'Space') return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
      setSpacePressed(true);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') {
        setSpacePressed(false);
      }
    };
    const onBlur = () => setSpacePressed(false);

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, []);

  const activePointersRef = useRef<Map<number, Vec2>>(new Map());
  const panStateRef = useRef<{
    pointerId: number;
    lastScreen: Vec2;
    startScreen: Vec2;
    moved: boolean;
    button: number;
  } | null>(null);
  const pinchStateRef = useRef<{
    lastDist: number;
    lastMid: Vec2;
  } | null>(null);
  const brushActivePointerRef = useRef<number | null>(null);
  const pendingTouchBrushRef = useRef<{
    pointerId: number;
    startScreen: Vec2;
    startWorld: Vec2;
  } | null>(null);
  const dragSettleRef = useRef<DragSettlementState | null>(null);
  dragSettleRef.current = dragSettlement;
  const dragRouteVertexRef = useRef<DragRouteVertexState | null>(null);
  dragRouteVertexRef.current = dragRouteVertex;
  const aiCropDragRef = useRef<{
    pointerId: number;
    startScreen: Vec2;
    startWorld: Vec2;
    currentWorld: Vec2;
  } | null>(null);

  const getLocalScreenPoint = useCallback(
    (clientX: number, clientY: number): Vec2 => {
      const rect = containerRef.current?.getBoundingClientRect();
      if (!rect) return [clientX, clientY];
      return [clientX - rect.left, clientY - rect.top];
    },
    [containerRef],
  );

  const {
    findHitZLayerSettlement,
    findHitZLayerRoute,
    applyBrushAtWorld,
    resetBrushThrottle,
    resetProvinceBrushAutoId,
    handleEditorToolClick,
    handleContextMenu,
    handleDoubleClick,
  } = useViewportToolActions({
    studio,
    viewportRef,
    overlayRouteHandlesRef,
    getLocalScreenPoint,
  });

  const onPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.button === 2) return;
      const screenPt = getLocalScreenPoint(e.clientX, e.clientY);
      setPointerScreen(screenPt);

      activePointersRef.current.set(e.pointerId, screenPt);
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Ignore capture failure on synthetic events
      }

      // Two-finger pinch-to-zoom initialization
      if (activePointersRef.current.size === 2) {
        const pts = Array.from(activePointersRef.current.values());
        const dist = Math.hypot(pts[1][0] - pts[0][0], pts[1][1] - pts[0][1]);
        const mid: Vec2 = [(pts[0][0] + pts[1][0]) * 0.5, (pts[0][1] + pts[1][1]) * 0.5];
        pinchStateRef.current = { lastDist: Math.max(1, dist), lastMid: mid };
        panStateRef.current = null;
        pendingTouchBrushRef.current = null;
        aiCropDragRef.current = null;
        setAiCropDraft(null);
        if (brushActivePointerRef.current !== null) {
          brushActivePointerRef.current = null;
          endBrushStroke();
        }
        setDragSettlement(null);
        return;
      }

      const worldPt = screenToWorld(screenPt, viewportRef.current);
      const isForcePan = e.button === 1 || spacePressed;

      // Two-point scale calibration click picking (pan still works via Space/middle mouse)
      if (twoPointCalibration.active && !isForcePan && e.button === 0) {
        if (!twoPointCalibration.pointB) {
          const clampedPt: Vec2 = [
            clamp(worldPt[0], 0, scene.width),
            clamp(worldPt[1], 0, scene.height),
          ];
          pickTwoPointCalibrationPoint(clampedPt);
        }
        return;
      }

      // AI 1:1 local drag-crop selection mode
      if (aiCropMode && !isForcePan && e.button === 0) {
        const startWorld: Vec2 = [
          clamp(worldPt[0], 0, scene.width),
          clamp(worldPt[1], 0, scene.height),
        ];
        aiCropDragRef.current = {
          pointerId: e.pointerId,
          startScreen: screenPt,
          startWorld,
          currentWorld: startWorld,
        };
        setAiCropDraft([startWorld[0], startWorld[1], startWorld[0], startWorld[1]]);
        return;
      }

      // Selected route handle drag / midpoint '+' bend insertion (works on BOTH surface and non-surface Z-layers!)
      if (
        mode === 'editor' &&
        !isEmbed &&
        !isForcePan &&
        e.button === 0 &&
        overlayRouteHandlesRef.current &&
        overlayRouteHandlesRef.current.length > 0
      ) {
        const hitHandle = findNearestRouteHandle(
          overlayRouteHandlesRef.current,
          screenPt,
          ROUTE_HANDLE_HIT_PX,
        );
        if (hitHandle) {
          const isZRoute = activeZLayerId !== 'surface';
          const candidateRoutes = isZRoute
            ? (activeZLayer.routes ?? [])
            : doc.layers.routes;
          const rte = candidateRoutes.find((r) => r.id === hitHandle.routeId);
          if (rte) {
            if (rte.locked) {
              showToast(`路线「${rte.name}」已锁定，无法拖动拐点`, 'warning');
              return;
            }
            const clonedWaypoints = rte.waypoints.map((p): Vec2 => [p[0], p[1]]);
            if (hitHandle.kind === 'midpoint') {
              const insertIdx = clamp(hitHandle.index + 1, 1, clonedWaypoints.length);
              const insertedPt: Vec2 = [
                Math.round(clamp(hitHandle.worldPosition[0], 4, scene.width - 4) * 10) / 10,
                Math.round(clamp(hitHandle.worldPosition[1], 4, scene.height - 4) * 10) / 10,
              ];
              clonedWaypoints.splice(insertIdx, 0, insertedPt);
              setDragRouteVertex({
                routeId: rte.id,
                pointerId: e.pointerId,
                waypoints: clonedWaypoints,
                activeIndex: insertIdx,
                insertedFromMidpoint: true,
                startScreen: screenPt,
                moved: false,
                fromZLayer: isZRoute,
              });
              return;
            }
            if (hitHandle.index >= 0 && hitHandle.index < clonedWaypoints.length) {
              setDragRouteVertex({
                routeId: rte.id,
                pointerId: e.pointerId,
                waypoints: clonedWaypoints,
                activeIndex: hitHandle.index,
                insertedFromMidpoint: false,
                startScreen: screenPt,
                moved: false,
                fromZLayer: isZRoute,
              });
              return;
            }
          }
        }
      }

      const isTerrainDragBrush =
        activeTool === 'terrain' &&
        toolSettings.terrainBrushMode !== 'river' &&
        toolSettings.terrainBrushMode !== 'lake';
      const isRealmDragBrush =
        activeTool === 'realm' &&
        (toolSettings.realmToolMode === 'brush' ||
          toolSettings.realmToolMode === 'eraser');
      const isBrushTool =
        mode === 'editor' &&
        activeZLayer.kind === 'surface' &&
        (isTerrainDragBrush || isRealmDragBrush);
      const canBrushWithPointer =
        isBrushTool &&
        !isForcePan &&
        e.button === 0 &&
        (e.pointerType !== 'touch' || toolSettings.touchDrawLocked);

      if (canBrushWithPointer) {
        if (e.pointerType === 'touch') {
          // Defer touch stroke start slightly so a 2-finger pinch-zoom never leaves an accidental dab
          pendingTouchBrushRef.current = {
            pointerId: e.pointerId,
            startScreen: screenPt,
            startWorld: worldPt,
          };
          return;
        }
        brushActivePointerRef.current = e.pointerId;
        resetBrushThrottle();
        beginBrushStroke();
        applyBrushAtWorld(worldPt, true);
        return;
      }

      // Settlement / city landmark direct drag in editor select mode (surface AND 1F/2F/3F/B1 floor layers)
      if (mode === 'editor' && activeTool === 'select' && !isForcePan && e.button === 0) {
        const tol = Math.max(11, 15 / Math.max(0.35, viewportRef.current.scale));
        if (activeZLayerId !== 'surface') {
          const zStl = findHitZLayerSettlement(worldPt, tol);
          if (zStl) {
            setDragSettlement({
              id: zStl.id,
              startScreen: screenPt,
              worldPos: [zStl.position[0], zStl.position[1]],
              active: false,
              fromZLayer: true,
            });
            panStateRef.current = {
              pointerId: e.pointerId,
              lastScreen: screenPt,
              startScreen: screenPt,
              moved: false,
              button: e.button,
            };
            return;
          }
        } else {
          const hit = hitTest(scene, worldPt, tol, allOverlays, {
            layerVisibility: doc.view.layerVisibility,
            includeRegions: false,
          });
          if (hit.kind === 'settlement' && hit.entityId) {
            const stl = doc.layers.settlements.find((s) => s.id === hit.entityId);
            if (stl) {
              setDragSettlement({
                id: stl.id,
                startScreen: screenPt,
                worldPos: [stl.position[0], stl.position[1]],
                active: false,
                fromZLayer: false,
              });
              panStateRef.current = {
                pointerId: e.pointerId,
                lastScreen: screenPt,
                startScreen: screenPt,
                moved: false,
                button: e.button,
              };
              return;
            }
          }
        }
      }

      // Default: track pan (or click on release if movement < DRAG_THRESHOLD_PX)
      panStateRef.current = {
        pointerId: e.pointerId,
        lastScreen: screenPt,
        startScreen: screenPt,
        moved: false,
        button: e.button,
      };
      if (isForcePan) {
        setIsPanning(true);
      }
    },
    [
      activeTool,
      activeZLayer.kind,
      activeZLayer.routes,
      activeZLayerId,
      aiCropMode,
      allOverlays,
      applyBrushAtWorld,
      beginBrushStroke,
      doc.layers.routes,
      doc.layers.settlements,
      doc.view.layerVisibility,
      endBrushStroke,
      findHitZLayerSettlement,
      getLocalScreenPoint,
      isEmbed,
      mode,
      overlayRouteHandlesRef,
      pickTwoPointCalibrationPoint,
      resetBrushThrottle,
      scene,
      showToast,
      spacePressed,
      toolSettings.realmToolMode,
      toolSettings.terrainBrushMode,
      toolSettings.touchDrawLocked,
      twoPointCalibration.active,
      twoPointCalibration.pointB,
      viewportRef,
    ],
  );

  const onPointerMove = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      const screenPt = getLocalScreenPoint(e.clientX, e.clientY);
      setPointerScreen(screenPt);

      if (activePointersRef.current.has(e.pointerId)) {
        activePointersRef.current.set(e.pointerId, screenPt);
      }

      // Handle 2-finger pinch zoom & pan
      if (activePointersRef.current.size === 2 && pinchStateRef.current) {
        const pts = Array.from(activePointersRef.current.values());
        const dist = Math.max(1, Math.hypot(pts[1][0] - pts[0][0], pts[1][1] - pts[0][1]));
        const mid: Vec2 = [(pts[0][0] + pts[1][0]) * 0.5, (pts[0][1] + pts[1][1]) * 0.5];

        const prev = pinchStateRef.current;
        const dx = mid[0] - prev.lastMid[0];
        const dy = mid[1] - prev.lastMid[1];
        const ratio = dist / prev.lastDist;

        let nextVp = panViewport(viewportRef.current, dx, dy);
        nextVp = zoomAtPoint(nextVp, mid, ratio, minZoomRef.current, maxZoomRef.current);
        setViewportDirect(nextVp);

        pinchStateRef.current = { lastDist: dist, lastMid: mid };
        return;
      }

      // Active route vertex / midpoint bend-point dragging
      const curRouteDrag = dragRouteVertexRef.current;
      if (curRouteDrag && curRouteDrag.pointerId === e.pointerId) {
        const totalDist = Math.hypot(
          screenPt[0] - curRouteDrag.startScreen[0],
          screenPt[1] - curRouteDrag.startScreen[1],
        );
        if (
          curRouteDrag.moved ||
          curRouteDrag.insertedFromMidpoint ||
          totalDist > 2.5
        ) {
          const wp = screenToWorld(screenPt, viewportRef.current);
          const clamped: Vec2 = [
            Math.round(clamp(wp[0], 4, scene.width - 4) * 10) / 10,
            Math.round(clamp(wp[1], 4, scene.height - 4) * 10) / 10,
          ];
          const nextWps = curRouteDrag.waypoints.map((p): Vec2 => [p[0], p[1]]);
          nextWps[curRouteDrag.activeIndex] = clamped;
          setDragRouteVertex({
            ...curRouteDrag,
            waypoints: nextWps,
            moved: true,
          });
        }
        return;
      }

      // Active AI 1:1 local drag-crop selection
      const cropDrag = aiCropDragRef.current;
      if (cropDrag && cropDrag.pointerId === e.pointerId) {
        const wp = screenToWorld(screenPt, viewportRef.current);
        const clamped: Vec2 = [
          clamp(wp[0], 0, scene.width),
          clamp(wp[1], 0, scene.height),
        ];
        cropDrag.currentWorld = clamped;
        setAiCropDraft([
          Math.min(cropDrag.startWorld[0], clamped[0]),
          Math.min(cropDrag.startWorld[1], clamped[1]),
          Math.max(cropDrag.startWorld[0], clamped[0]),
          Math.max(cropDrag.startWorld[1], clamped[1]),
        ]);
        return;
      }

      // Promote pending single-finger touch brush once finger moves past jitter threshold
      const pendingTouch = pendingTouchBrushRef.current;
      if (pendingTouch && pendingTouch.pointerId === e.pointerId) {
        const movedDist = Math.hypot(
          screenPt[0] - pendingTouch.startScreen[0],
          screenPt[1] - pendingTouch.startScreen[1],
        );
        if (movedDist >= 3) {
          pendingTouchBrushRef.current = null;
          brushActivePointerRef.current = e.pointerId;
          resetBrushThrottle();
          beginBrushStroke();
          applyBrushAtWorld(pendingTouch.startWorld, true);
          const worldPt = screenToWorld(screenPt, viewportRef.current);
          applyBrushAtWorld(worldPt, false);
        }
        return;
      }

      // Active brush dragging
      if (brushActivePointerRef.current === e.pointerId) {
        const worldPt = screenToWorld(screenPt, viewportRef.current);
        applyBrushAtWorld(worldPt, false);
        return;
      }

      // Active settlement dragging
      const curDrag = dragSettleRef.current;
      if (curDrag && panStateRef.current?.pointerId === e.pointerId) {
        const totalDist = Math.hypot(
          screenPt[0] - curDrag.startScreen[0],
          screenPt[1] - curDrag.startScreen[1],
        );
        if (curDrag.active || totalDist > DRAG_THRESHOLD_PX) {
          const wp = screenToWorld(screenPt, viewportRef.current);
          const clamped: Vec2 = [
            Math.round(clamp(wp[0], 10, scene.width - 10) * 10) / 10,
            Math.round(clamp(wp[1], 10, scene.height - 10) * 10) / 10,
          ];
          setDragSettlement({
            ...curDrag,
            active: true,
            worldPos: clamped,
          });
          panStateRef.current.moved = true;
        }
        return;
      }

      // Map panning
      const pan = panStateRef.current;
      if (pan && pan.pointerId === e.pointerId) {
        const dx = screenPt[0] - pan.lastScreen[0];
        const dy = screenPt[1] - pan.lastScreen[1];
        const totalDist = Math.hypot(
          screenPt[0] - pan.startScreen[0],
          screenPt[1] - pan.startScreen[1],
        );
        const isTerrainDragBrush =
          activeTool === 'terrain' &&
          toolSettings.terrainBrushMode !== 'river' &&
          toolSettings.terrainBrushMode !== 'lake';
        const isRealmDragBrush =
          activeTool === 'realm' &&
          (toolSettings.realmToolMode === 'brush' ||
            toolSettings.realmToolMode === 'eraser');
        const allowPan =
          pan.button === 1 ||
          spacePressed ||
          mode !== 'editor' ||
          activeTool === 'select' ||
          ((isTerrainDragBrush || isRealmDragBrush) &&
            e.pointerType === 'touch' &&
            !toolSettings.touchDrawLocked);

        if (allowPan && (pan.moved || totalDist > DRAG_THRESHOLD_PX)) {
          pan.moved = true;
          pan.lastScreen = screenPt;
          setIsPanning(true);
          setViewportDirect(panViewport(viewportRef.current, dx, dy));
        }
        return;
      }

      // Lightweight hover detection for pointer feedback & bathymetry live depth readout (mouse only)
      if (e.pointerType === 'mouse') {
        const worldPt = screenToWorld(screenPt, viewportRef.current);
        const tol = Math.max(10, 14 / Math.max(0.35, viewportRef.current.scale));
        let nextHover: string | null = null;
        if (activeZLayerId !== 'surface') {
          const zStl = findHitZLayerSettlement(worldPt, tol);
          if (zStl) {
            nextHover = zStl.id;
          } else {
            const zAnn = (activeZLayer.annotations ?? []).find(
              (a) =>
                Math.hypot(a.position[0] - worldPt[0], a.position[1] - worldPt[1]) <=
                tol * 1.25,
            );
            if (zAnn) {
              nextHover = zAnn.id;
            } else {
              const zRoute = findHitZLayerRoute(worldPt, tol);
              if (zRoute) {
                nextHover = zRoute.id;
              } else {
                const hitStreet = hitTestMonumentalStreet(scene.streetLayout, worldPt, tol);
                nextHover = hitStreet
                  ? `${MONUMENTAL_STREET_SELECTION_PREFIX}${hitStreet.id}`
                  : null;
              }
            }
          }
        }
        const hit =
          nextHover === null
            ? hitTest(scene, worldPt, tol, allOverlays, {
                layerVisibility: doc.view.layerVisibility,
                includeRegions: true,
              })
            : null;
        if (nextHover === null && hit) {
          nextHover =
            hit.kind === 'overlay' ||
            hit.kind === 'settlement' ||
            hit.kind === 'annotation' ||
            hit.kind === 'route' ||
            hit.kind === 'province' ||
            hit.kind === 'region'
              ? (hit.entityId ?? null)
              : null;
        }
        if (nextHover === null && scene.streetLayout) {
          const hitStreet = hitTestMonumentalStreet(scene.streetLayout, worldPt, tol);
          if (hitStreet) {
            nextHover = `${MONUMENTAL_STREET_SELECTION_PREFIX}${hitStreet.id}`;
          }
        }
        if (nextHover !== hoveredEntityId) {
          setHoveredEntityId(nextHover);
        }

        const insideBackdrop = isPointInsideBackdrop(
          worldPt,
          activeBackdrop,
          scene.width,
          scene.height,
        );

        if (!insideBackdrop) {
          setBathymetryHover(null);
          setTerrainHover(null);
        } else {
          if (activeZLayer.kind === 'bathymetry' && hit) {
            const info = hit.terrainInfo;
            if (
              info &&
              !info.isLand &&
              !info.isLake &&
              info.waterDepthMeters !== undefined &&
              info.bathymetryZone
            ) {
              setBathymetryHover({
                depthMeters: info.waterDepthMeters,
                zone: info.bathymetryZone,
                worldPoint: worldPt,
              });
            } else {
              setBathymetryHover(null);
            }
          }

          if (shouldShowTerrainHover) {
            const nowHover = performance.now();
            if (nowHover - lastTerrainHoverTimeRef.current >= 45) {
              lastTerrainHoverTimeRef.current = nowHover;
              const sample = sampleTerrainAtPoint(scene, worldPt[0], worldPt[1]);
              setTerrainHover((prev) => {
                if (!sample) return prev ? null : prev;
                if (prev && prev.summaryZh === sample.summaryZh) return prev;
                return sample;
              });
            }
          }

          if (shouldShowCityZonePill && indexedCityZoneBlocks.length > 0) {
            const nowZone = performance.now();
            if (nowZone - lastCityZoneHoverTimeRef.current >= 55) {
              lastCityZoneHoverTimeRef.current = nowZone;
              const matched = findHoveredCityZone(
                worldPt,
                indexedCityZoneBlocks,
                scene.streetLayout?.districtLabels,
              );
              setCityZoneHover((prev) => {
                if (!matched) return prev ? null : prev;
                if (
                  prev &&
                  prev.zone === matched.zone &&
                  prev.districtName === matched.districtName
                ) {
                  return prev;
                }
                return matched;
              });
            }
          }
        }
      }
    },
    [
      activeBackdrop,
      activeTool,
      activeZLayer.annotations,
      activeZLayer.kind,
      activeZLayerId,
      allOverlays,
      applyBrushAtWorld,
      beginBrushStroke,
      doc.view.layerVisibility,
      findHitZLayerRoute,
      findHitZLayerSettlement,
      getLocalScreenPoint,
      hoveredEntityId,
      indexedCityZoneBlocks,
      maxZoomRef,
      minZoomRef,
      mode,
      resetBrushThrottle,
      scene,
      setHoveredEntityId,
      setViewportDirect,
      shouldShowCityZonePill,
      shouldShowTerrainHover,
      spacePressed,
      toolSettings.realmToolMode,
      toolSettings.terrainBrushMode,
      toolSettings.touchDrawLocked,
      viewportRef,
    ],
  );

  const finishPointer = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
      const screenPt = getLocalScreenPoint(e.clientX, e.clientY);
      activePointersRef.current.delete(e.pointerId);

      if (activePointersRef.current.size < 2) {
        pinchStateRef.current = null;
      }

      const curRouteDrag = dragRouteVertexRef.current;
      if (curRouteDrag && curRouteDrag.pointerId === e.pointerId) {
        setDragRouteVertex(null);
        if (!cancelled && (curRouteDrag.moved || curRouteDrag.insertedFromMidpoint)) {
          const isZRoute = curRouteDrag.fromZLayer === true;
          const candidateRoutes = isZRoute
            ? (activeZLayer.routes ?? [])
            : doc.layers.routes;
          const candidateSettlements = isZRoute
            ? (activeZLayer.settlements ?? [])
            : doc.layers.settlements;
          const rte = candidateRoutes.find((r) => r.id === curRouteDrag.routeId);
          if (rte) {
            const finalWaypoints = curRouteDrag.waypoints.map((p): Vec2 => [p[0], p[1]]);
            const patch: {
              waypoints: Vec2[];
              fromId?: string | null;
              toId?: string | null;
            } = { waypoints: finalWaypoints };

            // Snap endpoint drags cleanly to nearby settlements (or detach if moved far away)
            const isStart = curRouteDrag.activeIndex === 0;
            const isEnd = curRouteDrag.activeIndex === finalWaypoints.length - 1;
            if ((isStart || isEnd) && !curRouteDrag.insertedFromMidpoint) {
              const dropPt = finalWaypoints[curRouteDrag.activeIndex];
              let nearestSettleId: string | null = null;
              let nearestSettlePos: Vec2 | null = null;
              let bestD = 18;
              for (const stl of candidateSettlements) {
                const d = Math.hypot(
                  stl.position[0] - dropPt[0],
                  stl.position[1] - dropPt[1],
                );
                if (d <= bestD) {
                  bestD = d;
                  nearestSettleId = stl.id;
                  nearestSettlePos = [stl.position[0], stl.position[1]];
                }
              }
              if (nearestSettleId && nearestSettlePos) {
                finalWaypoints[curRouteDrag.activeIndex] = nearestSettlePos;
                if (isStart) patch.fromId = nearestSettleId;
                else patch.toId = nearestSettleId;
              } else {
                const linkedId = isStart ? rte.fromId : rte.toId;
                if (linkedId) {
                  const linked = candidateSettlements.find((s) => s.id === linkedId);
                  if (
                    linked &&
                    Math.hypot(
                      linked.position[0] - dropPt[0],
                      linked.position[1] - dropPt[1],
                    ) > 22
                  ) {
                    if (isStart) patch.fromId = null;
                    else patch.toId = null;
                  }
                }
              }
            }

            if (isZRoute) {
              upsertActiveZLayerRoute({
                ...rte,
                ...patch,
              });
            } else {
              runMutation(
                {
                  type: 'route:update',
                  id: curRouteDrag.routeId,
                  patch,
                },
                {
                  actor: 'user',
                  summary: curRouteDrag.insertedFromMidpoint
                    ? `插入路线「${rte.name}」弯点`
                    : `调整路线「${rte.name}」拐点`,
                },
              );
            }
          }
        }
        return;
      }

      const cropDrag = aiCropDragRef.current;
      if (cropDrag && cropDrag.pointerId === e.pointerId) {
        aiCropDragRef.current = null;
        setAiCropDraft(null);
        if (!cancelled) {
          const dxScreen = Math.abs(screenPt[0] - cropDrag.startScreen[0]);
          const dyScreen = Math.abs(screenPt[1] - cropDrag.startScreen[1]);
          if (dxScreen < 12 || dyScreen < 12) {
            showToast('框选区域过小，请按住左键拖出更大范围', 'warning');
          } else {
            const wp = screenToWorld(screenPt, viewportRef.current);
            const endWorld: Vec2 = [
              clamp(wp[0], 0, scene.width),
              clamp(wp[1], 0, scene.height),
            ];
            completeAiCropSelection([
              Math.round(Math.min(cropDrag.startWorld[0], endWorld[0]) * 10) / 10,
              Math.round(Math.min(cropDrag.startWorld[1], endWorld[1]) * 10) / 10,
              Math.round(Math.max(cropDrag.startWorld[0], endWorld[0]) * 10) / 10,
              Math.round(Math.max(cropDrag.startWorld[1], endWorld[1]) * 10) / 10,
            ]);
          }
        }
        return;
      }

      const pendingTouch = pendingTouchBrushRef.current;
      if (pendingTouch && pendingTouch.pointerId === e.pointerId) {
        pendingTouchBrushRef.current = null;
        if (!cancelled) {
          resetBrushThrottle();
          beginBrushStroke();
          applyBrushAtWorld(pendingTouch.startWorld, true);
          endBrushStroke();
        }
        return;
      }

      if (brushActivePointerRef.current === e.pointerId) {
        brushActivePointerRef.current = null;
        resetProvinceBrushAutoId();
        endBrushStroke();
        return;
      }

      const curDrag = dragSettleRef.current;
      const pan = panStateRef.current;

      if (curDrag && pan?.pointerId === e.pointerId) {
        setDragSettlement(null);
        panStateRef.current = null;
        setIsPanning(false);

        if (curDrag.active && !cancelled) {
          if (curDrag.fromZLayer) {
            const zStl = (activeZLayer.settlements ?? []).find((s) => s.id === curDrag.id);
            if (zStl) {
              upsertActiveZLayerSettlement({
                ...zStl,
                position: curDrag.worldPos,
              });
            }
          } else {
            runMutation(
              {
                type: 'settlement:update',
                id: curDrag.id,
                patch: { position: curDrag.worldPos },
              },
              { actor: 'user', summary: '移动聚落位置' },
            );
          }
          setSelection({ layer: 'settlements', entityId: curDrag.id });
          return;
        }

        if (!cancelled) {
          const worldPt = screenToWorld(screenPt, viewportRef.current);
          handleEditorToolClick(worldPt, screenPt, {
            shift: e.shiftKey,
            ctrl: e.ctrlKey,
            alt: e.altKey,
            meta: e.metaKey,
          });
        }
        return;
      }

      if (pan && pan.pointerId === e.pointerId) {
        const wasMoved = pan.moved;
        const btn = pan.button;
        panStateRef.current = null;
        setIsPanning(false);

        if (!wasMoved && !cancelled && btn === 0 && !spacePressed) {
          const worldPt = screenToWorld(screenPt, viewportRef.current);
          handleEditorToolClick(worldPt, screenPt, {
            shift: e.shiftKey,
            ctrl: e.ctrlKey,
            alt: e.altKey,
            meta: e.metaKey,
          });
        }
      }
    },
    [
      activeZLayer.routes,
      activeZLayer.settlements,
      applyBrushAtWorld,
      beginBrushStroke,
      completeAiCropSelection,
      doc.layers.routes,
      doc.layers.settlements,
      endBrushStroke,
      getLocalScreenPoint,
      handleEditorToolClick,
      resetBrushThrottle,
      resetProvinceBrushAutoId,
      runMutation,
      scene.height,
      scene.width,
      setSelection,
      showToast,
      spacePressed,
      upsertActiveZLayerRoute,
      upsertActiveZLayerSettlement,
      viewportRef,
    ],
  );

  const onPointerUp = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => finishPointer(e, false),
    [finishPointer],
  );

  const onPointerCancel = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => finishPointer(e, true),
    [finishPointer],
  );

  const onPointerLeave = useCallback(() => {
    setPointerScreen(null);
    setHoveredEntityId(null);
    setBathymetryHover(null);
    setTerrainHover(null);
    setCityZoneHover(null);
  }, [setHoveredEntityId]);

  const handleCanvasDragEnter = useCallback(
    (e: ReactDragEvent<HTMLDivElement>) => {
      if (isEmbed || mode !== 'editor') return;
      if (!e.dataTransfer.types.includes('Files')) return;
      e.preventDefault();
      dragDepthRef.current += 1;
      setCanvasImageDragOver(true);
    },
    [isEmbed, mode],
  );

  const handleCanvasDragOver = useCallback(
    (e: ReactDragEvent<HTMLDivElement>) => {
      if (isEmbed || mode !== 'editor') return;
      if (!e.dataTransfer.types.includes('Files')) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      if (!canvasImageDragOver) {
        setCanvasImageDragOver(true);
      }
    },
    [canvasImageDragOver, isEmbed, mode],
  );

  const handleCanvasDragLeave = useCallback((e: ReactDragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer.types.includes('Files')) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setCanvasImageDragOver(false);
    }
  }, []);

  const handleCanvasDrop = useCallback(
    (e: ReactDragEvent<HTMLDivElement>) => {
      dragDepthRef.current = 0;
      setCanvasImageDragOver(false);
      if (isEmbed || mode !== 'editor') return;
      const file = e.dataTransfer.files?.[0];
      if (!file) return;
      const isImageFile =
        file.type.startsWith('image/') ||
        /\.(png|jpe?g|webp|avif)$/i.test(file.name);
      if (!isImageFile) return;
      e.preventDefault();
      setGenerateDrawerOpen(false);
      void importBackdropImage(file, {
        mode: 'clean-canvas',
        autoSwitchTracing: true,
      });
    },
    [importBackdropImage, isEmbed, mode, setGenerateDrawerOpen],
  );

  const cursorClass = useMemo(
    () =>
      getViewportCursorClass({
        isPanning,
        spacePressed,
        twoPointCalibrationActive: twoPointCalibration.active,
        aiCropMode,
        hasDragRouteVertex: Boolean(dragRouteVertex),
        isDraggingSettlement: Boolean(dragSettlement?.active),
        mode,
        activeTool,
        hoveredEntityId,
      }),
    [
      activeTool,
      aiCropMode,
      dragRouteVertex,
      dragSettlement?.active,
      hoveredEntityId,
      isPanning,
      mode,
      spacePressed,
      twoPointCalibration.active,
    ],
  );

  return {
    spacePressed,
    isPanning,
    pointerScreen,
    dragSettlement,
    dragRouteVertex,
    bathymetryHover,
    terrainHover,
    cityZoneHover,
    aiCropDraft,
    canvasImageDragOver,
    cursorClass,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel,
    onPointerLeave,
    handleDoubleClick,
    handleContextMenu,
    handleCanvasDragEnter,
    handleCanvasDragOver,
    handleCanvasDragLeave,
    handleCanvasDrop,
  };
}
