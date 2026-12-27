import {cityAtPhase,type CityPhase} from '../engine/world/structure';
import {isValidStreetLayoutRecord} from '../engine/world/sceneBuilder';
import type {StreetLayoutScene} from '../schema';
/**
 * World Map Studio — Dual-Layer Canvas 2D + Synchronized Lightweight SVG Viewport
 *
 * Guarantees exact 1:1 ViewportTransform alignment between the offscreen-cached
 * Canvas 2D cartographic base and the <300-node interactive SVG overlay layer.
 * Supports desktop wheel/drag/Space-pan/settlement-drag/brush-painting and
 * mobile single-finger pan + two-finger pinch-to-zoom via unified Pointer Events.
 */

import { SpatialTools } from './viewport/SpatialTools';
import { useMemo, useState } from 'react';
import type { UseMapStudioReturn } from '../state';
import { ViewportHudOverlays } from './viewport/ViewportHudOverlays';
import { ViewportInteractiveOverlays } from './viewport/ViewportInteractiveOverlays';
import { useViewportPointer } from './viewport/useViewportPointer';
import { useViewportRenderLoop } from './viewport/useViewportRenderLoop';
import { computeScaleBarTriggerRect } from './viewport/viewportHelpers';

interface MapViewportProps {
  studio: UseMapStudioReturn;
}

export function MapViewport({ studio }: MapViewportProps) {
  const {
    document: doc,
    scene,
    viewport,
    mode,
    isEmbed,
    atlasBreadcrumb,
    panelsHidden,
    aiExtractOpen,
    aiAutoState,
    backdropAiHintDismissed,
    aiCropMode,
    activeBackdrop,
    activeZLayerId,
    twoPointCalibration,
  } = studio;

  const shouldShowCityZonePill =
    !isEmbed &&
    !panelsHidden &&
    Boolean(scene.streetLayout) &&
    !aiCropMode &&
    !twoPointCalibration.active;

  const shouldShowTerrainHover =
    !isEmbed &&
    !panelsHidden &&
    ((activeZLayerId === 'surface' && !scene.streetLayout) || !!scene.relief) &&
    (doc.view.layerVisibility.contours === true ||
      doc.view.layerVisibility.hypsometric === true ||
      Boolean(scene.hasSculptedTerrain) ||
      !activeBackdrop);

  const [comparison,setComparison]=useState<{node:string;phase:CityPhase}>();
  const phase=comparison?.node===studio.activeNodeId?comparison.phase:'aloft';
  const plan=scene.streetLayout;
  const preview=useMemo(()=>plan?.structure&&plan.island?.ruined&&phase!=='aloft'
    ? {...scene,streetLayout:cityAtPhase(plan,phase)}:scene,[scene,plan,phase]);
  const {activeNodeId,atlasManifest,nodesById}=studio;
  const parentId=plan?atlasManifest.nodes[activeNodeId]?.parentNodeId:activeNodeId;
  const surveys=useMemo(()=>{
    const result=new Map<string,StreetLayoutScene>();
    for(const n of Object.values(atlasManifest.nodes)){
      if(n.parentNodeId!==parentId||!n.parentAnchorRef)continue;
      const base=nodesById[n.nodeId]?.extensions?.['wms.streetLayout'];
      if(isValidStreetLayoutRecord(base)&&base.structure&&base.island)
        result.set(n.parentAnchorRef.entityId,base);
    }
    return result;
  },[parentId,atlasManifest.nodes,nodesById]);
  const renderLoop = useViewportRenderLoop(studio,preview,surveys);
  const pointer = useViewportPointer({
    studio,
    containerRef: renderLoop.containerRef,
    viewportRef: renderLoop.viewportRef,
    minZoomRef: renderLoop.minZoomRef,
    maxZoomRef: renderLoop.maxZoomRef,
    overlayRouteHandlesRef: renderLoop.overlayRouteHandlesRef,
    shouldShowTerrainHover,
    shouldShowCityZonePill,
  });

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

  const topBannerOffsetClass =
    atlasBreadcrumb.length > 1
      ? 'top-[96px] sm:top-[102px] md:top-[108px]'
      : 'top-[94px] sm:top-[100px] md:top-[64px]';

  const scaleBarTriggerRect = useMemo(
    () =>
      computeScaleBarTriggerRect(
        viewport.viewportWidth,
        renderLoop.canvasSafeInsets,
        renderLoop.overlayModel.scaleBar.pixelWidth,
      ),
    [
      renderLoop.canvasSafeInsets,
      renderLoop.overlayModel.scaleBar.pixelWidth,
      viewport.viewportWidth,
    ],
  );

  return (<>
    <div
      data-map-viewport=""
      ref={renderLoop.containerRef}
      className={`relative h-full w-full overflow-hidden select-none touch-none ${pointer.cursorClass}`}
      onPointerDown={pointer.onPointerDown}
      onPointerMove={pointer.onPointerMove}
      onPointerUp={pointer.onPointerUp}
      onPointerCancel={pointer.onPointerCancel}
      onDoubleClick={pointer.handleDoubleClick}
      onDragEnter={pointer.handleCanvasDragEnter}
      onDragOver={pointer.handleCanvasDragOver}
      onDragLeave={pointer.handleCanvasDragLeave}
      onDrop={pointer.handleCanvasDrop}
      onPointerLeave={pointer.onPointerLeave}
      onContextMenu={pointer.handleContextMenu}
    >
      {/* Layer 1: High-DPR Offscreen-Cached Canvas 2D */}
      <canvas
        ref={renderLoop.canvasRef}
        className="block h-full w-full"
        aria-label="交互式架空世界地图画布"
      />

      {/* HUD Overlays: AI progress/hint, street quickbar, scale bar button, legends, zoom capsule */}
      <ViewportHudOverlays
        studio={studio}
        viewportDpr={renderLoop.viewportDpr}
        scaleBarTriggerRect={scaleBarTriggerRect}
        shouldShowCityZonePill={shouldShowCityZonePill}
        cityZoneHover={pointer.cityZoneHover}
        isPanning={pointer.isPanning}
        isDraggingSettlement={Boolean(pointer.dragSettlement?.active)}
        showAutoRunningBar={showAutoRunningBar}
        showEmptyBackdropAiHint={showEmptyBackdropAiHint}
        showStreetQuickBar={showStreetQuickBar}
        topBannerOffsetClass={topBannerOffsetClass}
      />

      {/* Layer 2 SVG Overlay & Transient Interactive Overlays (DnD, Calibration, AI Crop, Hover Readouts) */}
      <ViewportInteractiveOverlays
        studio={studio}
        overlayModel={renderLoop.overlayModel}
        canvasSafeInsets={renderLoop.canvasSafeInsets}
        scaleBarTriggerRect={scaleBarTriggerRect}
        pointerScreen={pointer.pointerScreen}
        spacePressed={pointer.spacePressed}
        isPanning={pointer.isPanning}
        dragSettlement={pointer.dragSettlement}
        dragRouteVertex={pointer.dragRouteVertex}
        aiCropDraft={pointer.aiCropDraft}
        canvasImageDragOver={pointer.canvasImageDragOver}
        shouldShowTerrainHover={shouldShowTerrainHover}
        terrainHover={pointer.terrainHover}
        bathymetryHover={pointer.bathymetryHover}
      />
    </div>
    {!isEmbed&&!panelsHidden&&!aiCropMode&&!twoPointCalibration.active&&<SpatialTools studio={studio} surveys={surveys} phase={phase} compare={value=>setComparison({node:activeNodeId,phase:value})}/>}
  </>);
}
