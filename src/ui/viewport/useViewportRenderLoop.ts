import {aerialSites,type IslandSurveys} from '../../renderer/world/sky';
/**
 * World Map Studio — Viewport Canvas Render Loop & Layout Lifecycle Hook
 *
 * Manages MapCanvasRenderer lifecycle, ResizeObserver viewport sizing, DPR/zoom bounds,
 * non-passive cursor-centered wheel zooming, UI-aware safe insets, backdrop/onion-skin
 * sources, synchronous Canvas 2D frame paint, and the synchronized interactive SVG model.
 */

import { portalEndpoints } from '../../engine/world/platforms';
import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import {
  MapCanvasRenderer,
  buildInteractiveOverlayModel,
  computeDynamicMaxZoom,
  zoomAtPoint,
  type CanvasBackdropSource,
  type CanvasSafeInsets,
  type InteractiveOverlayModel,
  type OverlayRouteHandle,
} from '../../renderer';
import type { Vec2, ViewportTransform } from '../../schema';
import type { UseMapStudioReturn } from '../../state';
import { BASE_MAX_ZOOM } from './viewportHelpers';

export interface UseViewportRenderLoopResult {
  containerRef: { current: HTMLDivElement | null };
  canvasRef: { current: HTMLCanvasElement | null };
  viewportRef: { current: ViewportTransform };
  minZoomRef: { current: number };
  maxZoomRef: { current: number };
  viewportDpr: number;
  canvasSafeInsets: CanvasSafeInsets;
  overlayModel: InteractiveOverlayModel;
  overlayRouteHandlesRef: { current: readonly OverlayRouteHandle[] | undefined };
}

export function useViewportRenderLoop(
  studio: UseMapStudioReturn,
  scene=studio.scene,
  surveys?:IslandSurveys,
): UseViewportRenderLoopResult {
  const {
    document: doc,
    theme,
    viewport,
    mode,
    isEmbed,
    generateDrawerOpen,
    layersSearchOpen,
    panelsHidden,
    activeTool,
    selection,
    hoveredEntityId,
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
    zLayers,
    activeZLayer,
    onionSkin,
    setViewportDirect,
    handleViewportResize,
  } = studio;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<MapCanvasRenderer | null>(null);

  // Refs for low-latency pointer & wheel handling without re-subscribing listeners
  const viewportRef = useRef<ViewportTransform>(viewport);
  viewportRef.current = viewport;

  const overlayRouteHandlesRef = useRef<readonly OverlayRouteHandle[] | undefined>(
    undefined,
  );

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

  const viewportDpr =
    typeof window !== 'undefined' &&
    Number.isFinite(window.devicePixelRatio) &&
    window.devicePixelRatio > 0
      ? window.devicePixelRatio
      : 1;

  const dynamicMinZoom = useMemo(() => {
    const vw = Math.max(120, viewport.viewportWidth || 1280);
    const vh = Math.max(120, viewport.viewportHeight || 720);
    const sw = Math.max(1, scene.width || 1600);
    const sh = Math.max(1, scene.height || 1000);
    const fitScale = Math.min((vw - 24) / sw, (vh - 24) / sh);
    return Math.min(0.25, Math.max(0.08, fitScale * 0.85));
  }, [scene.height, scene.width, viewport.viewportHeight, viewport.viewportWidth]);
  const minZoomRef = useRef<number>(dynamicMinZoom);
  minZoomRef.current = dynamicMinZoom;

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

  // Non-passive wheel listener for cursor-centered zooming (dynamicMinZoom .. dynamicMaxZoom up to 16x+ for 14K maps)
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
  // alongside the 48px vertical left ToolDock, shifted GenerateDrawer (left-[72px] + 308px), bottom-center TimelineBar, and mobile chrome.
  const canvasSafeInsets = useMemo<CanvasSafeInsets>(() => {
    if (isEmbed || panelsHidden) {
      return { left: 0, bottom: 0, right: 0, top: 0 };
    }
    const vw = viewport.viewportWidth;
    if (vw < 768) {
      // Mobile: clear collapsed MobileSheet (72px) + Mini TimelineBar (46px) + editor entry/sub-bar
      const mobileBottom =
        mode === 'editor' ? (activeTool === 'select' ? 170 : 228) : 128;
      return { left: 0, bottom: mobileBottom, right: 0, top: 0 };
    }
    // Desktop: clear narrow 48px vertical left ToolDock (72px) or shifted GenerateDrawer (72 + 308 + 16 = 396px)
    const desktopLeft = generateDrawerOpen ? 396 : mode === 'editor' ? 72 : 0;
    const desktopRight = layersSearchOpen ? 348 : selection ? 320 : 0;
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
      skySites:activeZLayer.kind==='surface'?aerialSites(doc):undefined,
      surveys,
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
      verticalPortals: doc.verticalPortals?.flatMap(portal=>{
        if(!portal.fromSettlementId && !portal.toSettlementId) return [portal];
        try{
          const ends=portalEndpoints(doc,portal);
          return [{...portal,position:activeZLayer.id===portal.toZLayerId?ends.to:ends.from}];
        } catch { return []; } // The linked site may have been deleted in this chapter.
      }),
    });
  }, [
    activeZLayer,
    allOverlays,
    backdropSource,
    backdropVersion,
    canvasSafeInsets,
    doc.coordinateSystem.scale,
    doc.verticalPortals,
    doc.zLayers,
    surveys,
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
        skySites:activeZLayer.kind==='surface'?aerialSites(doc):undefined,
        scaleConfig: doc.coordinateSystem.scale,
        activeZLayerKind: activeZLayer.kind,
        activeZLayer,
        readonly: isEmbed || mode !== 'editor',
      }),
    [
      activeZLayer,
      allOverlays,
      doc.zLayers,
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

  return {
    containerRef,
    canvasRef,
    viewportRef,
    minZoomRef,
    maxZoomRef,
    viewportDpr,
    canvasSafeInsets,
    overlayModel,
    overlayRouteHandlesRef,
  };
}
