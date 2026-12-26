/**
 * World Map Studio — Dual-Layer Canvas 2D + Synchronized Lightweight SVG Viewport
 *
 * Guarantees exact 1:1 ViewportTransform alignment between the offscreen-cached
 * Canvas 2D cartographic base and the <300-node interactive SVG overlay layer.
 * Supports desktop wheel/drag/Space-pan/settlement-drag/brush-painting and
 * mobile single-finger pan + two-finger pinch-to-zoom via unified Pointer Events.
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent as ReactDragEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { queryWorldbookForCity } from '../adapters';
import {
  computeScaleFromTwoPoints,
  hitTest,
  sampleTerrainAtPoint,
  subtractRealmOverlap,
} from '../engine';
import {
  MONUMENTAL_STREET_SELECTION_PREFIX,
  MapCanvasRenderer,
  ZOOM_LOD_LABELS_ZH,
  buildInteractiveOverlayModel,  computeDisplayZoomPercent,
  computeDynamicMaxZoom,
  computeNative1to1Scale,
  getZoomLodTier,
  hitTestMonumentalStreet,
  panViewport,
  resolveBackdropBounds,
  screenToWorld,
  worldToScreen,
  zoomAtPoint,
  type CanvasBackdropSource,  type OverlayRouteHandle,} from '../renderer';
import {
  createTerrainSmoothMutation,
  type BBox,
  type CityLandmarkCategory,
  type CityLandmarkSize,
  type CityUrbanZoneArchetype,
  type MapScaleUnit,
  type TerrainPointSample,
  type Vec2,
  type ViewportTransform,
} from '../schema';
import {
  collectOtherOverworldSettlementNames,
  type BathymetryHoverInfo,
  type UseMapStudioReturn,
} from '../state';
import { ConfirmDialog } from './ConfirmDialog';
import { formatDistanceWithUnitZh } from './ScaleCalibratePopover';
import {  ROUTE_KIND_LABELS,  SETTLEMENT_KIND_LABELS,
} from './labelsZh';

interface MapViewportProps {
  studio: UseMapStudioReturn;
}

import { ViewportCanvasLayer } from './viewport/ViewportCanvasLayer';
import { ViewportHudOverlays } from './viewport/ViewportHudOverlays';
import { ViewportSvgOverlay } from './viewport/ViewportSvgOverlay';
import {  BASE_MAX_ZOOM,  DRAG_THRESHOLD_PX,
  MIN_ZOOM,
  REALM_BRUSH_THROTTLE_MS,
  ROUTE_HANDLE_HIT_PX,
  TERRAIN_BRUSH_THROTTLE_MS,
  buildCircleBrushRing,
  clamp,
  findNearestRouteHandle,
  pointInPolygonSimple,  type DragRouteVertexState,
  type DragSettlementState,
} from './viewport/viewportGlyphs';

export function MapViewport({ studio }: MapViewportProps) {
  const {
    document: doc,
    scene,
    theme,
    viewport,
    mode,
    isEmbed,
    controls,
    atlasManifest,
    activeNodeId,
    nodesById,
    getNodeDocument,
    atlasBreadcrumb,
    activeParentSettlementName,
    generateDrawerOpen,
    setGenerateDrawerOpen,
    layersSearchOpen,
    panelsHidden,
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
    aiExtractOpen,
    openAiExtract,
    aiAutoState,
    stopAutoAiExtraction,
    backdropAiHintDismissed,
    dismissBackdropAiHint,
    aiCropMode,
    completeAiCropSelection,
    cancelAiCropSelection,
    selection,
    setSelection,
    hoveredEntityId,
    setHoveredEntityId,
    highlightedEntityIds,
    highlightColors,
    allOverlays,
    activeBackdrop,
    backdropOverviewImage,
    backdropLiveImage,
    backdropVersion,
    resolveBackdropTileImage,
    peekBackdropTileImage,
    pinVisibleBackdropTiles,
    importBackdropImage,
    zLayers,
    activeZLayerId,
    activeZLayer,
    onionSkin,
    getChildNodeForEntity,
    createAndEnterChildNode,
    enterChildNode,
    rerollStreetLayout,
    rebuildCurrentCityFromWorldbook,
    mountedWorldbook,
    openCityBlueprintModal,
    scalePopoverOpen,
    toggleScalePopover,
    openScalePopover,
    twoPointCalibration,
    pickTwoPointCalibrationPoint,
    resetTwoPointCalibrationPoints,
    cancelTwoPointCalibration,
    applyScaleUpdate,
    createNewProvince,
    upsertActiveZLayerAnnotation,
    upsertActiveZLayerSettlement,
    upsertActiveZLayerRoute,
    setViewportDirect,
    handleViewportResize,
    zoomByFactor,
    zoomToScale,
    fitToScreen,
    runMutation,
    beginBrushStroke,
    applyBrushStep,
    endBrushStroke,
    notifyMapClick,
    showToast,
  } = studio;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<MapCanvasRenderer | null>(null);

  const [spacePressed, setSpacePressed] = useState<boolean>(false);
  const [isPanning, setIsPanning] = useState<boolean>(false);
  const [pointerScreen, setPointerScreen] = useState<Vec2 | null>(null);
  const [dragSettlement, setDragSettlement] = useState<DragSettlementState | null>(null);
  const [dragRouteVertex, setDragRouteVertex] = useState<DragRouteVertexState | null>(null);
  const [bathymetryHover, setBathymetryHover] = useState<BathymetryHoverInfo | null>(null);
  const [terrainHover, setTerrainHover] = useState<TerrainPointSample | null>(null);
  const [cityZoneHover, setCityZoneHover] = useState<{
    districtName: string | null;
    zone: CityUrbanZoneArchetype;
  } | null>(null);
  const [cityZoneLegendOpen, setCityZoneLegendOpen] = useState<boolean>(false);
  const [aiCropDraft, setAiCropDraft] = useState<BBox | null>(null);
  const [canvasImageDragOver, setCanvasImageDragOver] = useState<boolean>(false);
  const [pendingStreetBackdropFile, setPendingStreetBackdropFile] = useState<File | null>(null);
  const [calibDistDraft, setCalibDistDraft] = useState<string>('500');
  const [calibUnitsDraft, setCalibUnitsDraft] = useState<MapScaleUnit>(
    doc.coordinateSystem.scale.units,
  );
  const dragDepthRef = useRef<number>(0);
  const streetBackdropInputRef = useRef<HTMLInputElement | null>(null);
  const calibInputRef = useRef<HTMLInputElement | null>(null);
  const provinceBrushAutoIdRef = useRef<string | null>(null);
  const lastTerrainHoverTimeRef = useRef<number>(0);
  const lastCityZoneHoverTimeRef = useRef<number>(0);

  const shouldShowCityZonePill =
    !isEmbed &&
    !panelsHidden &&
    Boolean(scene.streetLayout) &&
    !aiCropMode &&
    !twoPointCalibration.active;

  const indexedCityZoneBlocks = useMemo(() => {
    const sl = scene.streetLayout;
    if (!sl) return [];
    const list: Array<{
      zone: CityUrbanZoneArchetype;
      name: string | null;
      polygon: readonly Vec2[];
      minX: number;
      minY: number;
      maxX: number;
      maxY: number;
    }> = [];
    const allBlks = [...sl.blocks, ...(sl.suburbZones ?? [])];
    for (let i = 0; i < allBlks.length; i += 1) {
      const blk = allBlks[i];
      if (!blk.zoneArchetype || blk.polygon.length < 3) continue;
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (let k = 0; k < blk.polygon.length; k += 1) {
        const [px, py] = blk.polygon[k];
        if (px < minX) minX = px;
        if (py < minY) minY = py;
        if (px > maxX) maxX = px;
        if (py > maxY) maxY = py;
      }
      list.push({
        zone: blk.zoneArchetype,
        name: blk.name?.trim() || null,
        polygon: blk.polygon,
        minX,
        minY,
        maxX,
        maxY,
      });
    }
    return list;
  }, [scene.streetLayout]);

  const shouldShowTerrainHover =
    !isEmbed &&
    !panelsHidden &&
    activeZLayerId === 'surface' &&
    !scene.streetLayout &&
    (doc.view.layerVisibility.contours === true ||
      doc.view.layerVisibility.hypsometric === true ||
      Boolean(scene.hasSculptedTerrain) ||
      !activeBackdrop);

  // Sync sensible default distance when user finishes picking pointA and pointB
  useEffect(() => {
    if (twoPointCalibration.active && twoPointCalibration.pointA && twoPointCalibration.pointB) {
      const logicalDist = Math.hypot(
        twoPointCalibration.pointB[0] - twoPointCalibration.pointA[0],
        twoPointCalibration.pointB[1] - twoPointCalibration.pointA[1],
      );
      const currentScale = doc.coordinateSystem.scale;
      const estimated = logicalDist * currentScale.unitsPerLogicalUnit;
      const rounded =
        estimated >= 100
          ? Math.round(estimated)
          : estimated >= 10
            ? Math.round(estimated * 10) / 10
            : Math.max(0.1, Math.round(estimated * 100) / 100);
      setCalibDistDraft(String(rounded));
      setCalibUnitsDraft(currentScale.units);
      requestAnimationFrame(() => {
        calibInputRef.current?.focus();
        calibInputRef.current?.select();
      });
    }
  }, [
    doc.coordinateSystem.scale,
    twoPointCalibration.active,
    twoPointCalibration.pointA,
    twoPointCalibration.pointB,
  ]);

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
      setCityZoneLegendOpen(false);
    }
  }, [shouldShowCityZonePill]);

  useEffect(() => {
    if (!aiCropMode) {
      setAiCropDraft(null);
    }
  }, [aiCropMode]);

  // Refs for low-latency pointer handling without re-subscribing listeners
  const viewportRef = useRef<ViewportTransform>(viewport);
  viewportRef.current = viewport;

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
  const lastBrushTimeRef = useRef<number>(0);
  const lastBrushWorldRef = useRef<Vec2 | null>(null);
  const dragSettleRef = useRef<DragSettlementState | null>(null);
  dragSettleRef.current = dragSettlement;
  const dragRouteVertexRef = useRef<DragRouteVertexState | null>(null);
  dragRouteVertexRef.current = dragRouteVertex;
  const overlayRouteHandlesRef = useRef<readonly OverlayRouteHandle[] | undefined>(undefined);
  const aiCropDragRef = useRef<{
    pointerId: number;
    startScreen: Vec2;
    startWorld: Vec2;
    currentWorld: Vec2;
  } | null>(null);

  // Initialize Canvas renderer once
  useEffect(() => {
    const renderer = new MapCanvasRenderer();
    rendererRef.current = renderer;
    return () => {
      renderer.dispose();
      rendererRef.current = null;
    };
  }, []);

  // Measure container size via ResizeObserver
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const measure = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        handleViewportResize(Math.round(rect.width), Math.round(rect.height));
      }
    };

    measure();
    const ro = new ResizeObserver(() => measure());
    ro.observe(el);
    return () => ro.disconnect();
  }, [handleViewportResize]);

  // Spacebar temporary hand pan (disabled inside modals, inputs & interactive controls)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code !== 'Space') return;
      if (
        studio.aiExtractOpen ||
        studio.cityBlueprintModalState.open ||
        studio.importExportOpen ||
        studio.pendingRegenerate !== null ||
        studio.pendingSnapshotSwitch !== null ||
        studio.scalePopoverOpen
      ) {
        return;
      }
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable ||
          Boolean(
            typeof target.closest === 'function' &&
              target.closest('[role="dialog"], [role="alertdialog"], button, a'),
          ))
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
  }, [
    studio.aiExtractOpen,
    studio.cityBlueprintModalState.open,
    studio.importExportOpen,
    studio.pendingRegenerate,
    studio.pendingSnapshotSwitch,
    studio.scalePopoverOpen,
  ]);

  const viewportDpr =
    typeof window !== 'undefined' && Number.isFinite(window.devicePixelRatio) && window.devicePixelRatio > 0
      ? window.devicePixelRatio
      : 1;

  const dynamicMaxZoom = useMemo(
    () =>
      computeDynamicMaxZoom(
        scene.width,
        scene.height,
        activeBackdrop,
        BASE_MAX_ZOOM,
        undefined,
        { hasStreetLayout: Boolean(scene.streetLayout), dpr: viewportDpr },
      ),
    [activeBackdrop, scene.height, scene.streetLayout, scene.width, viewportDpr],
  );
  const maxZoomRef = useRef<number>(dynamicMaxZoom);
  maxZoomRef.current = dynamicMaxZoom;

  const dynamicMinZoom = useMemo(() => {
    if (viewport.viewportWidth <= 0 || viewport.viewportHeight <= 0) return MIN_ZOOM;
    const fitScale = Math.min(
      viewport.viewportWidth / Math.max(1, scene.width),
      viewport.viewportHeight / Math.max(1, scene.height),
    );
    return Math.max(0.08, Math.min(MIN_ZOOM, fitScale * 0.75));
  }, [scene.height, scene.width, viewport.viewportHeight, viewport.viewportWidth]);
  const minZoomRef = useRef<number>(dynamicMinZoom);
  minZoomRef.current = dynamicMinZoom;

  // Clear stale hover readouts when switching Z-layers, atlas nodes, or hover visibility modes
  useEffect(() => {
    setBathymetryHover(null);
    setTerrainHover(null);
    setCityZoneHover(null);
  }, [activeNodeId, activeZLayerId, shouldShowCityZonePill, shouldShowTerrainHover]);

  // Non-passive wheel listener for cursor-centered zooming (dynamicMinZoom .. dynamicMaxZoom up to 16x for 14K maps)
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const localPoint: Vec2 = [e.clientX - rect.left, e.clientY - rect.top];
      const delta = e.deltaMode === 1 ? e.deltaY * 18 : e.deltaY;
      const factor = Math.exp(-delta * 0.00145);
      const next = zoomAtPoint(
        viewportRef.current,
        localPoint,
        factor,
        minZoomRef.current,
        maxZoomRef.current,
      );
      setViewportDirect(next);
    };

    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [setViewportDirect]);

  // Compute UI-aware safe insets so compass rose & scale bar stay 100% unobstructed
  // alongside the 48px vertical left ToolDock, bottom-center TimelineBar, and mobile chrome.
  const canvasSafeInsets = useMemo(() => {
    if (isEmbed || panelsHidden) {
      return { left: 0, bottom: 0, right: 0, top: 0 };
    }
    const vw = viewport.viewportWidth;
    if (vw < 768) {
      // Mobile: clear collapsed MobileSheet (56px) + Mini TimelineBar (46px) + editor entry/sub-bar
      const mobileBottom =
        mode === 'editor' ? (activeTool === 'select' ? 154 : 212) : 112;
      return { left: 0, bottom: mobileBottom, right: 0, top: 0 };
    }
    // Desktop: clear narrow 48px vertical left ToolDock (72px) or on-demand GenerateDrawer (320px)
    const desktopLeft = generateDrawerOpen ? 320 : mode === 'editor' ? 72 : 0;
    const desktopRight = selection || layersSearchOpen ? 320 : 0;
    // Lift compass + scale bar neatly above bottom-center TimelineBar on narrower desktop widths
    const desktopBottom = vw < 1280 || generateDrawerOpen ? 72 : 0;
    return { left: desktopLeft, bottom: desktopBottom, right: desktopRight, top: 0 };
  }, [
    activeTool,
    generateDrawerOpen,
    isEmbed,
    layersSearchOpen,
    mode,
    panelsHidden,
    selection,
    viewport.viewportWidth,
  ]);

  const backdropSource = useMemo<CanvasBackdropSource | null>(() => {
    if (!activeBackdrop) return null;
    return {
      config: activeBackdrop,
      overviewImage: backdropOverviewImage,
      liveSourceImage: backdropLiveImage,
      liveSourceWidth: activeBackdrop.width,
      liveSourceHeight: activeBackdrop.height,
      resolveTileImage: resolveBackdropTileImage,
      peekTileImage: peekBackdropTileImage,
      onVisibleTileHashes: pinVisibleBackdropTiles,
    };
  }, [
    activeBackdrop,
    backdropLiveImage,
    backdropOverviewImage,
    peekBackdropTileImage,
    pinVisibleBackdropTiles,
    resolveBackdropTileImage,
  ]);

  const onionSkinOption = useMemo(() => {
    if (!onionSkin.enabled) return null;
    const refLayer = onionSkin.targetZLayerId
      ? zLayers.find((l) => l.id === onionSkin.targetZLayerId) ?? null
      : null;
    return {
      enabled: true,
      opacity: onionSkin.opacity,
      targetZLayerId: onionSkin.targetZLayerId,
      targetZLayerKind: refLayer?.kind ?? 'surface',
      referenceLayer: refLayer,
    };
  }, [onionSkin.enabled, onionSkin.opacity, onionSkin.targetZLayerId, zLayers]);

  // Synchronous Canvas 2D frame paint matched strictly to React's SVG overlay viewport
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    const renderer = rendererRef.current;
    if (!canvas || !renderer) return;
    if (viewport.viewportWidth <= 0 || viewport.viewportHeight <= 0) return;

    renderer.render(canvas, scene, theme, {
      visibility: doc.view.layerVisibility,
      viewport,
      selectedEntityId: selection?.entityId ?? null,
      highlightedEntityIds,
      highlightColors,
      overlays: allOverlays,
      scaleConfig: doc.coordinateSystem.scale,
      renderInteractiveOnCanvas: false,
      drawScreenDecorations: true,
      decorationLayout: 'bottom-left',
      safeInsets: canvasSafeInsets,
      showFrame: false,
      backdropSource,
      activeZLayerKind: activeZLayer.kind,
      activeZLayer,
      onionSkin: onionSkinOption,
      verticalPortals: doc.verticalPortals,
    });
  }, [
    activeZLayer,
    allOverlays,
    backdropSource,
    backdropVersion,
    canvasSafeInsets,
    doc.coordinateSystem.scale,
    doc.verticalPortals,
    doc.view.layerVisibility,
    highlightColors,
    highlightedEntityIds,
    onionSkinOption,
    scene,
    selection?.entityId,
    theme,
    viewport,
  ]);

  // Compute lightweight (<300 nodes) SVG overlay model sharing the exact same ViewportTransform
  const overlayModel = useMemo(
    () =>
      buildInteractiveOverlayModel(scene, theme, doc.view.layerVisibility, viewport, {
        selectedEntityId: selection?.entityId ?? null,
        hoveredEntityId,
        highlightedEntityIds,
        highlightColors,
        overlays: allOverlays,
        scaleConfig: doc.coordinateSystem.scale,
        activeZLayerKind: activeZLayer.kind,
        activeZLayer,
        readonly: isEmbed || mode !== 'editor',
      }),
    [
      activeZLayer,
      allOverlays,
      doc.coordinateSystem.scale,
      doc.view.layerVisibility,
      highlightColors,
      highlightedEntityIds,
      hoveredEntityId,
      isEmbed,
      mode,
      scene,
      selection?.entityId,
      theme,
      viewport,
    ],
  );
  overlayRouteHandlesRef.current = overlayModel.selectedRouteHandles;

  const getLocalScreenPoint = useCallback((clientX: number, clientY: number): Vec2 => {
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return [clientX, clientY];
    return [clientX - rect.left, clientY - rect.top];
  }, []);

  /**
   * Finds a settlement / RPG landmark owned by the active non-surface Z-layer (e.g. 1F/2F/3F/B1)
   * using either point proximity or RenderedCityLandmark composite footprint bounding box.
   */
  const findHitZLayerSettlement = useCallback(
    (worldPt: Vec2, tolerance: number) => {
      const zList = activeZLayer.settlements ?? [];
      if (zList.length === 0) return null;

      let best: (typeof zList)[number] | null = null;
      let bestDist = Infinity;

      for (const s of zList) {
        const d = Math.hypot(s.position[0] - worldPt[0], s.position[1] - worldPt[1]);
        if (d <= tolerance * 1.45 && d < bestDist) {
          bestDist = d;
          best = s;
        }
      }
      if (best) return best;

      // Also hit-test rendered composite landmark footprints so clicking anywhere on a palace/guild roof selects it
      const renderedLandmarks = scene.streetLayout?.landmarks ?? [];
      for (const lm of renderedLandmarks) {
        const pts = lm.courtyard && lm.courtyard.length >= 3 ? lm.courtyard : lm.footprint;
        if (!pts || pts.length < 3) continue;
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const [px, py] of pts) {
          if (px < minX) minX = px;
          if (py < minY) minY = py;
          if (px > maxX) maxX = px;
          if (py > maxY) maxY = py;
        }
        const pad = Math.min(12, tolerance * 0.45);
        if (
          worldPt[0] >= minX - pad &&
          worldPt[0] <= maxX + pad &&
          worldPt[1] >= minY - pad &&
          worldPt[1] <= maxY + pad
        ) {
          const matched = zList.find((s) => s.id === lm.entityId);
          if (matched) return matched;
        }
      }

      return null;
    },
    [activeZLayer.settlements, scene.streetLayout?.landmarks],
  );

  const applyBrushAtWorld = useCallback(
    (worldPt: Vec2, force = false) => {
      // Strictly isolate surface-only terrain & realm brushes from non-surface Z-layers
      if (activeZLayerId !== 'surface') {
        if (force) {
          showToast('地形与势力画笔仅作用于「地表」层，请先切回地表层再涂抹', 'warning');
        }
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
      activeZLayerId,
      applyBrushStep,
      createNewProvince,
      doc.generator.params.seaLevel,
      doc.layers.provinces,
      doc.layers.realms,
      showToast,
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
            (a) => Math.hypot(a.position[0] - worldPt[0], a.position[1] - worldPt[1]) <= worldTolerance * 1.25,
          );
          if (zAnn) {
            setSelection({ layer: 'annotations', entityId: zAnn.id });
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
          showToast(`已在「${activeZLayer.label}」层新建${kindLabel}`, 'success');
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
          showToast(`已在「${activeZLayer.label}」层修筑「${routeName}」`, 'success');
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
          showToast(`已在「${activeZLayer.label}」层添加标注`, 'success');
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
    ],
  );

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
        setDragRouteVertex(null);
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

      // Selected route handle drag / midpoint '+' bend insertion (highest edit priority on surface)
      if (
        mode === 'editor' &&
        !isEmbed &&
        activeZLayerId === 'surface' &&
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
          const rte = doc.layers.routes.find((r) => r.id === hitHandle.routeId);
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
        mode === 'editor' && (isTerrainDragBrush || isRealmDragBrush);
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
        lastBrushTimeRef.current = 0;
        lastBrushWorldRef.current = null;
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
      pickTwoPointCalibrationPoint,
      scene,
      showToast,
      spacePressed,
      toolSettings.realmToolMode,
      toolSettings.terrainBrushMode,
      toolSettings.touchDrawLocked,
      twoPointCalibration.active,
      twoPointCalibration.pointB,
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
          lastBrushTimeRef.current = 0;
          lastBrushWorldRef.current = null;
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
              (a) => Math.hypot(a.position[0] - worldPt[0], a.position[1] - worldPt[1]) <= tol * 1.25,
            );
            if (zAnn) {
              nextHover = zAnn.id;
            } else {
              const hitStreet = hitTestMonumentalStreet(scene.streetLayout, worldPt, tol);
              nextHover = hitStreet ? `${MONUMENTAL_STREET_SELECTION_PREFIX}${hitStreet.id}` : null;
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

        const insideBackdrop = !activeBackdrop
          ? true
          : (() => {
              const [bx0, by0, bx1, by1] = resolveBackdropBounds(
                activeBackdrop,
                scene.width,
                scene.height,
              );
              return (
                worldPt[0] >= bx0 &&
                worldPt[0] <= bx1 &&
                worldPt[1] >= by0 &&
                worldPt[1] <= by1
              );
            })();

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
              let matched: { districtName: string | null; zone: CityUrbanZoneArchetype } | null = null;
              for (let i = 0; i < indexedCityZoneBlocks.length; i += 1) {
                const blk = indexedCityZoneBlocks[i];
                if (
                  worldPt[0] < blk.minX ||
                  worldPt[0] > blk.maxX ||
                  worldPt[1] < blk.minY ||
                  worldPt[1] > blk.maxY
                ) {
                  continue;
                }
                if (pointInPolygonSimple(worldPt, blk.polygon)) {
                  let distName = blk.name;
                  if (!distName && scene.streetLayout?.districtLabels) {
                    let bestD = 220;
                    for (const dl of scene.streetLayout.districtLabels) {
                      if (dl.zoneArchetype && dl.zoneArchetype !== blk.zone) continue;
                      const d = Math.hypot(
                        dl.position[0] - worldPt[0],
                        dl.position[1] - worldPt[1],
                      );
                      if (d < bestD) {
                        bestD = d;
                        distName = dl.name;
                      }
                    }
                  }
                  matched = { districtName: distName, zone: blk.zone };
                  break;
                }
              }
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
      findHitZLayerSettlement,
      getLocalScreenPoint,
      hoveredEntityId,
      indexedCityZoneBlocks,
      mode,
      scene,
      setHoveredEntityId,
      setViewportDirect,
      shouldShowCityZonePill,
      shouldShowTerrainHover,
      spacePressed,
      toolSettings.realmToolMode,
      toolSettings.terrainBrushMode,
      toolSettings.touchDrawLocked,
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
          const rte = doc.layers.routes.find((r) => r.id === curRouteDrag.routeId);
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
              for (const stl of doc.layers.settlements) {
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
                  const linked = doc.layers.settlements.find((s) => s.id === linkedId);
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
          lastBrushTimeRef.current = 0;
          lastBrushWorldRef.current = null;
          beginBrushStroke();
          applyBrushAtWorld(pendingTouch.startWorld, true);
          endBrushStroke();
        }
        return;
      }

      if (brushActivePointerRef.current === e.pointerId) {
        brushActivePointerRef.current = null;
        provinceBrushAutoIdRef.current = null;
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
      activeZLayer.settlements,
      applyBrushAtWorld,
      beginBrushStroke,
      completeAiCropSelection,
      doc.layers.routes,
      doc.layers.settlements,
      endBrushStroke,
      getLocalScreenPoint,
      handleEditorToolClick,
      runMutation,
      scene.height,
      scene.width,
      setSelection,
      showToast,
      spacePressed,
      upsertActiveZLayerSettlement,
    ],
  );

  const cursorClass = useMemo(() => {
    if (isPanning || spacePressed) return isPanning ? 'cursor-grabbing' : 'cursor-grab';
    if (twoPointCalibration.active || aiCropMode) return 'cursor-crosshair';
    if (dragRouteVertex) return 'cursor-grabbing';
    if (dragSettlement?.active) return 'cursor-move';
    if (mode !== 'editor') return hoveredEntityId ? 'cursor-pointer' : 'cursor-grab';
    if (activeTool === 'terrain' || activeTool === 'realm') return 'cursor-crosshair';
    if (activeTool === 'settlement' || activeTool === 'route' || activeTool === 'annotation') {
      return 'cursor-crosshair';
    }
    return hoveredEntityId ? 'cursor-pointer' : 'cursor-grab';
  }, [
    activeTool,
    aiCropMode,
    dragRouteVertex,
    dragSettlement?.active,
    hoveredEntityId,
    isPanning,
    mode,
    spacePressed,
    twoPointCalibration.active,
  ]);

  const showBrushPreview =
    !aiCropMode &&
    mode === 'editor' &&
    ((activeTool === 'terrain' &&
      toolSettings.terrainBrushMode !== 'river' &&
      toolSettings.terrainBrushMode !== 'lake') ||
      (activeTool === 'realm' &&
        (toolSettings.realmToolMode === 'brush' ||
          toolSettings.realmToolMode === 'eraser'))) &&
    pointerScreen !== null &&
    !spacePressed &&
    !isPanning;

  const brushScreenRadius =
    (activeTool === 'terrain'
      ? toolSettings.terrainBrushRadius
      : toolSettings.realmBrushRadius) * viewport.scale;

  const routeDraftScreenStart = routeDraft
    ? worldToScreen(routeDraft.fromPoint, viewport)
    : null;

  const polygonDraftScreenPoints = useMemo<Vec2[]>(
    () =>
      mode === 'editor' &&
      activeTool === 'realm' &&
      toolSettings.realmToolMode === 'polygon' &&
      polygonDraft.length > 0
        ? polygonDraft.map((pt) => worldToScreen(pt, viewport))
        : [],
    [activeTool, mode, polygonDraft, toolSettings.realmToolMode, viewport],
  );

  const polygonDraftColor = useMemo(() => {
    if (toolSettings.territoryEditTarget === 'province') {
      const prov = toolSettings.provinceBrushTargetId
        ? (doc.layers.provinces ?? []).find(
            (p) => p.id === toolSettings.provinceBrushTargetId,
          )
        : undefined;
      if (prov?.color) return prov.color;
      const parentRealmId = prov?.realmId ?? toolSettings.provinceParentRealmId;
      if (parentRealmId) {
        const parentRealm = doc.layers.realms.find((r) => r.id === parentRealmId);
        if (parentRealm) return parentRealm.color;
      }
      return theme.ui.accent;
    }
    if (toolSettings.realmBrushTargetId) {
      const target = doc.layers.realms.find((r) => r.id === toolSettings.realmBrushTargetId);
      if (target) return target.color;
    }
    return theme.ui.accent;
  }, [
    doc.layers.provinces,
    doc.layers.realms,
    theme.ui.accent,
    toolSettings.provinceBrushTargetId,
    toolSettings.provinceParentRealmId,
    toolSettings.realmBrushTargetId,
    toolSettings.territoryEditTarget,
  ]);

  const hoveringPolygonCloseAnchor =
    polygonDraftScreenPoints.length >= 3 &&
    pointerScreen !== null &&
    Math.hypot(
      pointerScreen[0] - polygonDraftScreenPoints[0][0],
      pointerScreen[1] - polygonDraftScreenPoints[0][1],
    ) <= 14;

  const isGeoDrawMode =
    mode === 'editor' &&
    activeTool === 'terrain' &&
    (toolSettings.terrainBrushMode === 'river' ||
      toolSettings.terrainBrushMode === 'lake');

  const geoDraftScreenPoints = useMemo<Vec2[]>(
    () =>
      isGeoDrawMode && geoDraft.length > 0
        ? geoDraft.map((pt) => worldToScreen(pt, viewport))
        : [],
    [geoDraft, isGeoDrawMode, viewport],
  );

  const hoveringGeoCloseAnchor =
    toolSettings.terrainBrushMode === 'lake' &&
    geoDraftScreenPoints.length >= 3 &&
    pointerScreen !== null &&
    Math.hypot(
      pointerScreen[0] - geoDraftScreenPoints[0][0],
      pointerScreen[1] - geoDraftScreenPoints[0][1],
    ) <= 14;

  const aiCropScreenRect = useMemo(() => {
    if (!aiCropDraft) return null;
    const tl = worldToScreen([aiCropDraft[0], aiCropDraft[1]], viewport);
    const br = worldToScreen([aiCropDraft[2], aiCropDraft[3]], viewport);
    return {
      x: Math.min(tl[0], br[0]),
      y: Math.min(tl[1], br[1]),
      w: Math.abs(br[0] - tl[0]),
      h: Math.abs(br[1] - tl[1]),
    };
  }, [aiCropDraft, viewport]);

  const showZoomControls = !(isEmbed && controls === 'none');
  const native1to1Scale = computeNative1to1Scale(scene.width, activeBackdrop, viewportDpr);
  const zoomPercent = computeDisplayZoomPercent(
    viewport.scale,
    scene.width,
    activeBackdrop,
    viewportDpr,
  );
  const isNearNative1to1 =
    native1to1Scale !== null &&
    (Math.abs(zoomPercent - 100) <= 3 ||
      Math.abs(viewport.scale - native1to1Scale) / Math.max(0.01, native1to1Scale) <= 0.04);
  const handleZoomCapsuleClick = () => {
    if (native1to1Scale !== null) {
      if (isNearNative1to1) {
        fitToScreen(true);
      } else {
        zoomToScale(native1to1Scale, true);
      }
      return;
    }
    fitToScreen(true);
  };
  const zoomCapsuleTitle =
    native1to1Scale !== null
      ? isNearNative1to1
        ? `当前为原图 100%（1 原图像素 = 1 屏幕像素），点击切回「适配全图」（快捷键 0）`
        : `当前为原图物理像素 ${zoomPercent}%（100% = 1 原图像素 : 1 屏幕像素），点击切至「原图 100%（1:1）」（快捷键 0 适配全图）`
      : '点击适配全图 (快捷键 0)';
  const zoomCapsuleAriaLabel =
    native1to1Scale !== null
      ? isNearNative1to1
        ? `当前原图 100% 物理像素，点击适配全图`
        : `当前原图物理像素 ${zoomPercent}%，点击切换至原图 100%（1:1）`
      : '重置缩放并适配全图 (0)';
  const zoomLodTier = getZoomLodTier(viewport.scale);
  const zoomLodLabel = ZOOM_LOD_LABELS_ZH[zoomLodTier];

  const isCanvasEmptyOfEntities =
    doc.layers.realms.length === 0 &&
    doc.layers.settlements.length === 0 &&
    doc.layers.routes.length === 0 &&
    doc.layers.annotations.length === 0;

  const showAutoRunningBar =
    !isEmbed &&
    !panelsHidden &&
    !aiCropMode &&
    aiAutoState.running &&
    !aiExtractOpen;

  const showEmptyBackdropAiHint =
    !isEmbed &&
    !panelsHidden &&
    !aiCropMode &&
    mode === 'editor' &&
    !aiAutoState.running &&
    !aiExtractOpen &&
    activeBackdrop !== null &&
    !backdropAiHintDismissed &&
    isCanvasEmptyOfEntities;

  const showStreetQuickBar =
    !isEmbed &&
    !panelsHidden &&
    mode === 'editor' &&
    Boolean(scene.streetLayout) &&
    !aiCropMode &&
    !twoPointCalibration.active &&
    !showAutoRunningBar &&
    !showEmptyBackdropAiHint;

  const streetWorldbookMatch = useMemo(() => {
    if (!showStreetQuickBar || !mountedWorldbook) return null;
    const activeStub = atlasManifest.nodes[activeNodeId];
    const parentDoc = activeStub?.parentNodeId
      ? getNodeDocument(activeStub.parentNodeId) ?? nodesById[activeStub.parentNodeId] ?? null
      : null;
    const excludeSettlementNames = collectOtherOverworldSettlementNames(
      parentDoc,
      activeStub?.parentAnchorRef?.layer === 'settlements'
        ? activeStub.parentAnchorRef.entityId
        : null,
      doc.meta.title,
    );
    const res = queryWorldbookForCity(mountedWorldbook, doc.meta.title, {
      parentSettlementName: activeParentSettlementName ?? undefined,
      excludeSettlementNames,
    });
    return res.totalMatchedCount > 0 ? res : null;
  }, [
    activeNodeId,
    activeParentSettlementName,
    atlasManifest.nodes,
    doc.meta.title,
    getNodeDocument,
    mountedWorldbook,
    nodesById,
    showStreetQuickBar,
  ]);

  const showElevationLegend =
    !isEmbed &&
    !panelsHidden &&
    !scene.streetLayout &&
    activeZLayer.kind === 'surface' &&
    (doc.view.layerVisibility.contours === true ||
      doc.view.layerVisibility.hypsometric === true);

  const elevationLegendStops = useMemo(
    () =>
      theme.isDark
        ? [
            { label: '深海 -3000m', shortLabel: '-3000m', color: '#1d4ed8' },
            { label: '海岸 0m', shortLabel: '0m', color: '#38bdf8' },
            { label: '平原 200m', shortLabel: '200m', color: '#4ade80' },
            { label: '丘陵 600m', shortLabel: '600m', color: '#fbbf24' },
            { label: '高原 1500m', shortLabel: '1500m', color: '#fb923c' },
            { label: '雪峰 3500m+', shortLabel: '3500m+', color: '#f0abfc' },
          ]
        : [
            { label: '深海 -3000m', shortLabel: '-3000m', color: '#1d4ed8' },
            { label: '海岸 0m', shortLabel: '0m', color: '#0284c7' },
            { label: '平原 200m', shortLabel: '200m', color: '#2d8a56' },
            { label: '丘陵 600m', shortLabel: '600m', color: '#c98818' },
            { label: '高原 1500m', shortLabel: '1500m', color: '#c9581a' },
            { label: '雪峰 3500m+', shortLabel: '3500m+', color: '#5a1e46' },
          ],
    [theme.isDark],
  );

  const showClickableScaleBarTrigger =
    doc.view.layerVisibility.decorations &&
    !isEmbed &&
    !panelsHidden &&
    !twoPointCalibration.active &&
    viewport.viewportWidth > 0 &&
    viewport.viewportHeight > 0;

  // Match exact screen coordinates of canvasRenderer.ts bottom-left scale bar
  const scaleBarTriggerRect = useMemo(() => {
    const compact = viewport.viewportWidth < 640;
    const compassR = compact ? 18 : 24;
    const leftMargin = canvasSafeInsets.left + (compact ? 14 : 20);
    const compassCx = leftMargin + compassR * 1.32 + 4;
    const left = Math.round(compassCx + compassR * 1.42 + 10);
    const bottom = Math.round(canvasSafeInsets.bottom + 12);
    const width = Math.max(96, Math.round(overlayModel.scaleBar.pixelWidth + 24));
    return { left, bottom, width };
  }, [
    canvasSafeInsets.bottom,
    canvasSafeInsets.left,
    overlayModel.scaleBar.pixelWidth,
    viewport.viewportWidth,
  ]);

  // Two-point calibration screen projections & inline input card position
  const calibScreenA = twoPointCalibration.pointA
    ? worldToScreen(twoPointCalibration.pointA, viewport)
    : null;
  const calibScreenB = twoPointCalibration.pointB
    ? worldToScreen(twoPointCalibration.pointB, viewport)
    : null;
  const calibLiveEndScreen = calibScreenB ?? (twoPointCalibration.active ? pointerScreen : null);

  const calibInlinePopupPos = useMemo(() => {
    if (!calibScreenA || !calibScreenB) return null;
    const midX = (calibScreenA[0] + calibScreenB[0]) * 0.5;
    const midY = (calibScreenA[1] + calibScreenB[1]) * 0.5;
    const cardW = 286;
    const cardH = 178;
    const left = clamp(
      Math.round(midX - cardW * 0.5),
      12,
      Math.max(12, viewport.viewportWidth - cardW - 12),
    );
    const top = clamp(
      Math.round(midY + 18),
      72,
      Math.max(72, viewport.viewportHeight - cardH - 16),
    );
    return { left, top };
  }, [calibScreenA, calibScreenB, viewport.viewportHeight, viewport.viewportWidth]);

  const parsedCalibDist = Number(calibDistDraft.trim());
  const isCalibDistValid = Number.isFinite(parsedCalibDist) && parsedCalibDist > 0;
  const calibPreviewTotalWidth = useMemo(() => {
    if (
      !twoPointCalibration.pointA ||
      !twoPointCalibration.pointB ||
      !isCalibDistValid
    ) {
      return null;
    }
    const upl = computeScaleFromTwoPoints(
      twoPointCalibration.pointA,
      twoPointCalibration.pointB,
      parsedCalibDist,
    );
    if (upl <= 0) return null;
    return upl * doc.coordinateSystem.width;
  }, [
    doc.coordinateSystem.width,
    isCalibDistValid,
    parsedCalibDist,
    twoPointCalibration.pointA,
    twoPointCalibration.pointB,
  ]);

  const handleConfirmTwoPointCalibration = useCallback(() => {
    if (
      !twoPointCalibration.pointA ||
      !twoPointCalibration.pointB ||
      !isCalibDistValid
    ) {
      showToast('请输入大于 0 的真实距离数值', 'warning');
      return;
    }
    applyScaleUpdate(
      {
        twoPointCalibration: {
          pointA: twoPointCalibration.pointA,
          pointB: twoPointCalibration.pointB,
          realDistance: parsedCalibDist,
          units: calibUnitsDraft,
        },
      },
      `已按两点实距 ${formatDistanceWithUnitZh(parsedCalibDist, calibUnitsDraft)} 完成定尺校准`,
    );
  }, [
    applyScaleUpdate,
    calibUnitsDraft,
    isCalibDistValid,
    parsedCalibDist,
    showToast,
    twoPointCalibration.pointA,
    twoPointCalibration.pointB,
  ]);

  const handleContextMenu = useCallback(
    (e: ReactMouseEvent<HTMLDivElement>) => {
      e.preventDefault();
      if (
        mode !== 'editor' ||
        isEmbed ||
        activeZLayerId !== 'surface' ||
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

      const rte = doc.layers.routes.find((r) => r.id === hitVertex.routeId);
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
      runMutation(
        {
          type: 'route:update',
          id: rte.id,
          patch: { waypoints: nextWaypoints },
        },
        { actor: 'user', summary: `删除路线「${rte.name}」拐点` },
      );
      showToast(`已删除「${rte.name}」拐点（可 Ctrl+Z 撤销）`, 'info');
    },
    [
      activeZLayerId,
      aiCropMode,
      doc.layers.routes,
      getLocalScreenPoint,
      isEmbed,
      mode,
      runMutation,
      showToast,
      twoPointCalibration.active,
    ],
  );

  const handleStreetBackdropFile = useCallback(
    (file: File | null | undefined) => {
      if (!file || isEmbed || mode !== 'editor') return;
      if (scene.streetLayout) {
        setPendingStreetBackdropFile(file);
        return;
      }
      void importBackdropImage(file, {
        mode: 'clean-canvas',
        autoSwitchTracing: true,
      });
    },
    [importBackdropImage, isEmbed, mode, scene.streetLayout],
  );

  const topBannerOffsetClass =
    atlasBreadcrumb.length > 1
      ? 'top-[96px] sm:top-[102px] md:top-[108px]'
      : 'top-[94px] sm:top-[100px] md:top-[64px]';

  const autoProgress = aiAutoState.progress;
  const autoTotalSteps = Math.max(1, autoProgress?.totalSteps ?? 1);
  const autoCompletedSteps = Math.min(autoTotalSteps, autoProgress?.completedSteps ?? 0);
  const autoCurrentStep = Math.min(
    autoTotalSteps,
    Math.max(
      1,
      autoCompletedSteps + ((autoProgress?.activeChunkLabels.length ?? 0) > 0 ? 1 : 0),
    ),
  );
  const autoPercent =
    autoProgress?.phase === 'preparing'
      ? 8
      : Math.max(
          10,
          Math.min(
            98,
            Math.round(
              ((autoCompletedSteps +
                ((autoProgress?.activeChunkLabels.length ?? 0) > 0 ? 0.35 : 0)) /
                autoTotalSteps) *
                100,
            ),
          ),
        );
  const autoLiveRealms = Math.max(
    autoProgress?.discoveredRealms ?? 0,
    doc.layers.realms.length,
  );
  const autoLiveProvinces = Math.max(
    autoProgress?.discoveredProvinces ?? 0,
    (doc.layers.provinces ?? []).length,
  );
  const autoLiveSettlements = Math.max(
    autoProgress?.discoveredSettlements ?? 0,
    doc.layers.settlements.length,
  );
  const autoLiveRoutes = Math.max(
    autoProgress?.discoveredRoutes ?? 0,
    doc.layers.routes.length,
  );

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

      if (activeZLayer.kind === 'floor' || activeZLayerId !== 'surface') {
        const zStl = findHitZLayerSettlement(worldPt, tol);
        if (zStl) {
          const child = getChildNodeForEntity(zStl.id, 'settlements');
          if (child) {
            enterChildNode(child.nodeId);
            return;
          }
          if (mode === 'editor' && activeZLayer.kind === 'floor') {
            const lmExt = zStl.extensions?.['wms.landmark'] as
              | { category?: CityLandmarkCategory; size?: CityLandmarkSize; tierId?: string }
              | undefined;
            const renderedLm = scene.streetLayout?.landmarks?.find((lm) => lm.entityId === zStl.id);
            const lmCategory = lmExt?.category ?? renderedLm?.category;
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
                ...(lmCategory
                  ? {
                      cityBlueprint: {
                        title: zStl.name,
                        stackMode: 'single' as const,
                        tiers: [{ id: 'floor-1f', zIndex: 0, label: '一层', shortCode: '1F' }],
                        landmarks: [
                          {
                            id: zStl.id,
                            name: zStl.name,
                            category: lmCategory,
                            tierId: 'floor-1f',
                            ...(lmExt?.size ?? renderedLm?.size ? { size: lmExt?.size ?? renderedLm?.size } : {}),
                          },
                        ],
                        namedStreets: [],
                      },
                    }
                  : {}),
              },
            );
          }
        }
        return;
      }

      const hit = hitTest(scene, worldPt, tol, [], {
        layerVisibility: doc.view.layerVisibility,
        includeRegions: false,
      });
      if (hit.kind === 'settlement' && hit.entityId) {
        const child = getChildNodeForEntity(hit.entityId, 'settlements');
        if (child) {
          enterChildNode(child.nodeId);
          return;
        }
        if (mode === 'editor' && scene.streetLayout) {
          const stl = doc.layers.settlements.find((s) => s.id === hit.entityId);
          if (stl) {
            const lmExt = stl.extensions?.['wms.landmark'] as
              | { category?: CityLandmarkCategory; size?: CityLandmarkSize; tierId?: string }
              | undefined;
            const renderedLm = scene.streetLayout?.landmarks?.find((lm) => lm.entityId === stl.id);
            const lmCategory = lmExt?.category ?? renderedLm?.category;
            void createAndEnterChildNode(
              {
                entityId: stl.id,
                layer: 'settlements',
                position: [stl.position[0], stl.position[1]],
              },
              {
                title: `${stl.name}室内平面`,
                scaleKind: 'interior',
                generatorId: 'interior-floorplan',
                ...(lmCategory
                  ? {
                      cityBlueprint: {
                        title: stl.name,
                        stackMode: 'single' as const,
                        tiers: [{ id: 'floor-1f', zIndex: 0, label: '一层', shortCode: '1F' }],
                        landmarks: [
                          {
                            id: stl.id,
                            name: stl.name,
                            category: lmCategory,
                            tierId: 'floor-1f',
                            ...(lmExt?.size ?? renderedLm?.size ? { size: lmExt?.size ?? renderedLm?.size } : {}),
                          },
                        ],
                        namedStreets: [],
                      },
                    }
                  : {}),
              },
            );
          }
          return;
        }
        if (mode === 'editor' && !scene.streetLayout) {
          openCityBlueprintModal({
            mode: 'create-child',
            targetSettlementId: hit.entityId,
          });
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
      createAndEnterChildNode,
      doc.layers.settlements,
      doc.view.layerVisibility,
      enterChildNode,
      findHitZLayerSettlement,
      geoDraft.length,
      getChildNodeForEntity,
      getLocalScreenPoint,
      mode,
      openCityBlueprintModal,
      polygonDraft.length,
      scene,
      toolSettings.realmToolMode,
      toolSettings.terrainBrushMode,
    ],
  );

  return (
    <div
      ref={containerRef}
      className={`relative h-full w-full overflow-hidden select-none touch-none ${cursorClass}`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(e) => finishPointer(e, false)}
      onPointerCancel={(e) => finishPointer(e, true)}
      onDoubleClick={handleDoubleClick}
      onDragEnter={handleCanvasDragEnter}
      onDragOver={handleCanvasDragOver}
      onDragLeave={handleCanvasDragLeave}
      onDrop={handleCanvasDrop}
      onPointerLeave={() => {
        setPointerScreen(null);
        setHoveredEntityId(null);
        setBathymetryHover(null);
        setTerrainHover(null);
        setCityZoneHover(null);
      }}
      onContextMenu={handleContextMenu}
    >
      {/* Hidden file picker for switching a generated street sub-map to a custom city image */}
      <input
        ref={streetBackdropInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/avif,.avif,image/*"
        aria-label="改贴现成城图图片"
        className="hidden"
        onChange={(e) => {
          handleStreetBackdropFile(e.target.files?.[0]);
          e.currentTarget.value = '';
        }}
      />

      {/* Layer 1: High-DPR Offscreen-Cached Canvas 2D */}
      <ViewportCanvasLayer canvasRef={canvasRef} />

      <ViewportSvgOverlay
        activeTool={activeTool}
        activeZLayer={activeZLayer}
        activeZLayerId={activeZLayerId}
        aiCropDraft={aiCropDraft}
        aiCropMode={aiCropMode}
        aiCropScreenRect={aiCropScreenRect}
        brushScreenRadius={brushScreenRadius}
        calibLiveEndScreen={calibLiveEndScreen}
        calibScreenA={calibScreenA}
        calibScreenB={calibScreenB}
        dragRouteVertex={dragRouteVertex}
        dragSettlement={dragSettlement}
        geoDraftScreenPoints={geoDraftScreenPoints}
        getChildNodeForEntity={getChildNodeForEntity}
        hoveredEntityId={hoveredEntityId}
        hoveringGeoCloseAnchor={hoveringGeoCloseAnchor}
        hoveringPolygonCloseAnchor={hoveringPolygonCloseAnchor}
        isEmbed={isEmbed}
        mode={mode}
        overlayModel={overlayModel}
        pointerScreen={pointerScreen}
        polygonDraftColor={polygonDraftColor}
        polygonDraftScreenPoints={polygonDraftScreenPoints}
        routeDraftScreenStart={routeDraftScreenStart}
        scene={scene}
        selection={selection}
        showBrushPreview={showBrushPreview}
        theme={theme}
        toolSettings={toolSettings}
        twoPointCalibration={twoPointCalibration}
        viewport={viewport}
      />

      <ViewportHudOverlays
        activeZLayer={activeZLayer}
        aiAutoState={aiAutoState}
        aiCropMode={aiCropMode}
        atlasBreadcrumb={atlasBreadcrumb}
        autoCurrentStep={autoCurrentStep}
        autoLiveProvinces={autoLiveProvinces}
        autoLiveRealms={autoLiveRealms}
        autoLiveRoutes={autoLiveRoutes}
        autoLiveSettlements={autoLiveSettlements}
        autoPercent={autoPercent}
        autoProgress={autoProgress}
        autoTotalSteps={autoTotalSteps}
        bathymetryHover={bathymetryHover}
        calibDistDraft={calibDistDraft}
        calibInlinePopupPos={calibInlinePopupPos}
        calibInputRef={calibInputRef}
        calibPreviewTotalWidth={calibPreviewTotalWidth}
        calibUnitsDraft={calibUnitsDraft}
        cancelAiCropSelection={cancelAiCropSelection}
        cancelTwoPointCalibration={cancelTwoPointCalibration}
        canvasImageDragOver={canvasImageDragOver}
        canvasSafeInsets={canvasSafeInsets}
        cityZoneHover={cityZoneHover}
        cityZoneLegendOpen={cityZoneLegendOpen}
        dismissBackdropAiHint={dismissBackdropAiHint}
        doc={doc}
        dragSettlement={dragSettlement}
        elevationLegendStops={elevationLegendStops}
        fitToScreen={fitToScreen}
        generateDrawerOpen={generateDrawerOpen}
        handleConfirmTwoPointCalibration={handleConfirmTwoPointCalibration}
        handleZoomCapsuleClick={handleZoomCapsuleClick}
        isCalibDistValid={isCalibDistValid}
        isEmbed={isEmbed}
        isPanning={isPanning}
        layersSearchOpen={layersSearchOpen}
        mode={mode}
        mountedWorldbook={mountedWorldbook}
        openAiExtract={openAiExtract}
        openCityBlueprintModal={openCityBlueprintModal}
        openScalePopover={openScalePopover}
        panelsHidden={panelsHidden}
        rebuildCurrentCityFromWorldbook={rebuildCurrentCityFromWorldbook}
        rerollStreetLayout={rerollStreetLayout}
        resetTwoPointCalibrationPoints={resetTwoPointCalibrationPoints}
        scaleBarTriggerRect={scaleBarTriggerRect}
        scalePopoverOpen={scalePopoverOpen}
        selection={selection}
        setCalibDistDraft={setCalibDistDraft}
        setCalibUnitsDraft={setCalibUnitsDraft}
        setCityZoneLegendOpen={setCityZoneLegendOpen}
        setGenerateDrawerOpen={setGenerateDrawerOpen}
        shouldShowCityZonePill={shouldShowCityZonePill}
        shouldShowTerrainHover={shouldShowTerrainHover}
        showAutoRunningBar={showAutoRunningBar}
        showClickableScaleBarTrigger={showClickableScaleBarTrigger}
        showElevationLegend={showElevationLegend}
        showEmptyBackdropAiHint={showEmptyBackdropAiHint}
        showStreetQuickBar={showStreetQuickBar}
        showZoomControls={showZoomControls}
        stopAutoAiExtraction={stopAutoAiExtraction}
        streetBackdropInputRef={streetBackdropInputRef}
        streetWorldbookMatch={streetWorldbookMatch}
        terrainHover={terrainHover}
        theme={theme}
        toggleScalePopover={toggleScalePopover}
        topBannerOffsetClass={topBannerOffsetClass}
        twoPointCalibration={twoPointCalibration}
        zoomByFactor={zoomByFactor}
        zoomCapsuleAriaLabel={zoomCapsuleAriaLabel}
        zoomCapsuleTitle={zoomCapsuleTitle}
        zoomLodLabel={zoomLodLabel}
        zoomPercent={zoomPercent}
      />

      <ConfirmDialog
        open={pendingStreetBackdropFile !== null}
        title="改贴现成城图？"
        description={`导入「${pendingStreetBackdropFile?.name ?? ''}」将清空当前自动生成的街道布局并重置撤销历史（支持后续重新生成）。确定继续吗？`}
        confirmLabel="清空并导入底图"
        cancelLabel="保留当前街区"
        onConfirm={() => {
          const f = pendingStreetBackdropFile;
          setPendingStreetBackdropFile(null);
          if (f) {
            void importBackdropImage(f, {
              mode: 'clean-canvas',
              autoSwitchTracing: true,
            });
          }
        }}
        onCancel={() => setPendingStreetBackdropFile(null)}
      />
    </div>
  );
}
