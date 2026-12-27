/**
 * World Map Studio — Viewport Interactive SVG & Transient Mode Overlays
 *
 * Renders the synchronized <300-node interactive SVG layer (highlights, copperplate
 * landmark/bridge hover glows, overlay paths, annotations, settlements, route/brush/
 * polygon/geo/crop/route-handle/calibration drafts, labels, pins), canvas image
 * drag-and-drop dropzone, two-point scale calibration guide & floating input card,
 * AI 1:1 crop banner, and live surface terrain / bathymetry hover readout pills.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Crop,
  Mountain,
  RotateCcw,
  Ruler,
  Upload,
  Waves,
  X,
} from 'lucide-react';
import { computeScaleFromTwoPoints } from '../../engine';
import {
  MONUMENTAL_STREET_SELECTION_PREFIX,
  worldToScreen,
  type CanvasSafeInsets,
  type InteractiveOverlayModel,
} from '../../renderer';
import type {
  BBox,
  MapScaleUnit,
  TerrainPointSample,
  Vec2,
} from '../../schema';
import type { BathymetryHoverInfo, UseMapStudioReturn } from '../../state';
import { BATHYMETRY_ZONE_LABELS, SCALE_UNIT_LABELS } from '../labelsZh';
import { formatDistanceWithUnitZh } from '../ScaleCalibratePopover';
import {
  renderAnnotationGlyph,
  renderOverlayPin,
  renderSettlementGlyph,
} from './ViewportSvgGlyphs';
import {
  ALL_CALIBRATION_UNITS,
  clamp,
  pointsToSvgAttr,
  type DragRouteVertexState,
  type DragSettlementState,
  type ScaleBarTriggerRect,
} from './viewportHelpers';

export interface ViewportInteractiveOverlaysProps {
  studio: UseMapStudioReturn;
  overlayModel: InteractiveOverlayModel;
  canvasSafeInsets: CanvasSafeInsets;
  scaleBarTriggerRect: ScaleBarTriggerRect;
  pointerScreen: Vec2 | null;
  spacePressed: boolean;
  isPanning: boolean;
  dragSettlement: DragSettlementState | null;
  dragRouteVertex: DragRouteVertexState | null;
  aiCropDraft: BBox | null;
  canvasImageDragOver: boolean;
  shouldShowTerrainHover: boolean;
  terrainHover: TerrainPointSample | null;
  bathymetryHover: BathymetryHoverInfo | null;
}

export function ViewportInteractiveOverlays({
  studio,
  overlayModel,
  canvasSafeInsets,
  scaleBarTriggerRect,
  pointerScreen,
  spacePressed,
  isPanning,
  dragSettlement,
  dragRouteVertex,
  aiCropDraft,
  canvasImageDragOver,
  shouldShowTerrainHover,
  terrainHover,
  bathymetryHover,
}: ViewportInteractiveOverlaysProps) {
  const {
    document: doc,
    scene,
    theme,
    viewport,
    mode,
    isEmbed,
    activeTool,
    toolSettings,
    routeDraft,
    polygonDraft,
    geoDraft,
    aiCropMode,
    cancelAiCropSelection,
    selection,
    hoveredEntityId,
    activeZLayerId,
    activeZLayer,
    getChildNodeForEntity,
    twoPointCalibration,
    resetTwoPointCalibrationPoints,
    cancelTwoPointCalibration,
    applyScaleUpdate,
    showToast,
  } = studio;

  const [calibDistDraft, setCalibDistDraft] = useState<string>('500');
  const [calibUnitsDraft, setCalibUnitsDraft] = useState<MapScaleUnit>(
    doc.coordinateSystem.scale.units,
  );
  const calibInputRef = useRef<HTMLInputElement | null>(null);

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

  return (
    <>
      {/* Layer 2: Synchronized Lightweight Interactive SVG Overlay (<300 nodes) */}
      <svg
        width={viewport.viewportWidth}
        height={viewport.viewportHeight}
        viewBox={`0 0 ${viewport.viewportWidth} ${viewport.viewportHeight}`}
        className="pointer-events-none absolute inset-0 h-full w-full"
        aria-hidden="true"
      >
        {/* 2.1 Selection & Highlight Pulse Rings */}
        <g id="wms-ov-highlights">
          {overlayModel.highlights.map((hl) => (
            <g key={hl.id}>
              {hl.pulse && (
                <circle
                  cx={hl.screenPosition[0]}
                  cy={hl.screenPosition[1]}
                  r={hl.radius + 3}
                  fill="none"
                  stroke={hl.color}
                  strokeWidth={2}
                  className="wms-pulse-ring"
                />
              )}
              <circle
                cx={hl.screenPosition[0]}
                cy={hl.screenPosition[1]}
                r={hl.radius}
                fill={hl.color}
                fillOpacity={hl.kind === 'selected' ? 0.14 : 0.08}
                stroke={hl.color}
                strokeWidth={hl.kind === 'selected' ? 2.2 : 1.7}
                strokeDasharray={hl.kind === 'hovered' ? '4 3' : undefined}
              />
            </g>
          ))}
        </g>

        {/* 2.1b Warm-Gold Engraved Copperplate Outline Glow for Hovered/Selected Landmarks & Monumental Bridges */}
        {scene.streetLayout && (hoveredEntityId || selection?.entityId) && (
          <g id="wms-ov-street-hover-glow">
            {(scene.streetLayout.landmarks ?? []).map((lm) => {
              const isSelected = selection?.entityId === lm.entityId;
              const isHovered = hoveredEntityId === lm.entityId;
              if (!isSelected && !isHovered) return null;
              const poly = lm.courtyard && lm.courtyard.length >= 3 ? lm.courtyard : lm.footprint;
              if (!poly || poly.length < 3) return null;
              const screenPts = pointsToSvgAttr(poly.map((p) => worldToScreen(p, viewport)));
              return (
                <g key={`glow_lm_${lm.id}`} aria-hidden="true">
                  <polygon
                    points={screenPts}
                    fill="#c89a3f"
                    fillOpacity={isSelected ? 0.14 : 0.08}
                    stroke="#edd082"
                    strokeOpacity={isSelected ? 0.65 : 0.45}
                    strokeWidth={isSelected ? 5.5 : 4.2}
                    strokeLinejoin="round"
                  />
                  <polygon
                    points={screenPts}
                    fill="none"
                    stroke="#b8862b"
                    strokeOpacity={isSelected ? 0.92 : 0.78}
                    strokeWidth={isSelected ? 2 : 1.5}
                    strokeLinejoin="round"
                  />
                </g>
              );
            })}
            {(scene.streetLayout.streets ?? []).map((st) => {
              const keyId = `${MONUMENTAL_STREET_SELECTION_PREFIX}${st.id}`;
              const isSelected = selection?.entityId === keyId;
              const isHovered = hoveredEntityId === keyId;
              if (!isSelected && !isHovered) return null;
              if (!st.points || st.points.length < 2) return null;
              const screenPts = pointsToSvgAttr(st.points.map((p) => worldToScreen(p, viewport)));
              const baseW = Math.max(8, st.width * viewport.scale);
              return (
                <g key={`glow_st_${st.id}`} aria-hidden="true">
                  <polyline
                    points={screenPts}
                    fill="none"
                    stroke="#edd082"
                    strokeOpacity={isSelected ? 0.55 : 0.38}
                    strokeWidth={baseW + 6}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                  <polyline
                    points={screenPts}
                    fill="none"
                    stroke="#b8862b"
                    strokeOpacity={isSelected ? 0.9 : 0.75}
                    strokeWidth={isSelected ? 2.4 : 1.8}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </g>
              );
            })}
          </g>
        )}

        {/* 2.2 Dynamic Overlay Trajectories (rendered beneath pins & settlements) */}
        <g id="wms-ov-paths">
          {overlayModel.overlays.map((pin) =>
            pin.screenPath && pin.screenPath.length >= 2 ? (
              <polyline
                key={`path_${pin.namespace}_${pin.id}`}
                points={pointsToSvgAttr(pin.screenPath)}
                fill="none"
                stroke={pin.color}
                strokeWidth={2.4}
                strokeOpacity={0.82}
                strokeDasharray="6 5"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="wms-dash-flow"
              />
            ) : null,
          )}
        </g>

        {/* 2.3 Custom Annotations */}
        <g id="wms-ov-annotations">
          {overlayModel.annotations.map((ann) =>
            renderAnnotationGlyph(ann, theme.typography.haloColor),
          )}
        </g>

        {/* 2.4 Settlements (with live position override when user drags a settlement + sub-map corner badge) */}
        <g id="wms-ov-settlements">
          {overlayModel.settlements.map((node) => {
            const isDraggingThis = Boolean(
              dragSettlement?.active && dragSettlement.id === node.entityId,
            );
            if(!isDraggingThis&&activeZLayer.kind==='sky'&&doc.view.layerVisibility.terrain&&
              activeZLayer.settlements?.some(s=>s.id===node.entityId&&s.extensions?.['wms.skySite']?.areaKm2))return null;
            const screenPos =
              isDraggingThis && dragSettlement
                ? worldToScreen(dragSettlement.worldPos, viewport)
                : node.screenPosition;
            const hasChildMap =
              (activeZLayerId === 'surface' || activeZLayer.kind === 'floor') &&
              getChildNodeForEntity(node.entityId, 'settlements') !== null;
            return renderSettlementGlyph(
              node,
              screenPos,
              hasChildMap,
              theme.ui.accent,
              isDraggingThis,
            );
          })}
        </g>

        {/* 2.5 Active Route Creation Preview */}
        {routeDraftScreenStart && pointerScreen && (
          <g id="wms-ov-route-draft">
            <line
              x1={routeDraftScreenStart[0]}
              y1={routeDraftScreenStart[1]}
              x2={pointerScreen[0]}
              y2={pointerScreen[1]}
              stroke={theme.ui.accent}
              strokeWidth={2.4}
              strokeDasharray="7 5"
              strokeLinecap="round"
            />
            <circle
              cx={routeDraftScreenStart[0]}
              cy={routeDraftScreenStart[1]}
              r={6.5}
              fill={theme.ui.accent}
              stroke={theme.typography.haloColor}
              strokeWidth={2}
            />
          </g>
        )}

        {/* 2.6 Terrain / Realm Brush Preview Ring */}
        {showBrushPreview && pointerScreen && (
          <g id="wms-ov-brush-preview">
            <circle
              cx={pointerScreen[0]}
              cy={pointerScreen[1]}
              r={Math.max(8, brushScreenRadius)}
              fill={
                activeTool === 'realm' && toolSettings.realmToolMode === 'eraser'
                  ? '#ef4444'
                  : activeTool === 'realm'
                    ? polygonDraftColor
                    : theme.ui.accent
              }
              fillOpacity={0.14}
              stroke={
                activeTool === 'realm' && toolSettings.realmToolMode === 'eraser'
                  ? '#ef4444'
                  : activeTool === 'realm'
                    ? polygonDraftColor
                    : theme.ui.accent
              }
              strokeWidth={1.6}
              strokeDasharray="5 4"
            />
          </g>
        )}

        {/* 2.6b Realm Polygon Drawing Live Preview */}
        {polygonDraftScreenPoints.length > 0 && (
          <g id="wms-ov-realm-polygon-draft">
            {(polygonDraftScreenPoints.length >= 2 && pointerScreen) ||
            polygonDraftScreenPoints.length >= 3 ? (
              <polygon
                points={pointsToSvgAttr(
                  pointerScreen && !hoveringPolygonCloseAnchor
                    ? [...polygonDraftScreenPoints, pointerScreen]
                    : polygonDraftScreenPoints,
                )}
                fill={polygonDraftColor}
                fillOpacity={0.18}
                stroke="none"
              />
            ) : null}

            {polygonDraftScreenPoints.length >= 2 && (
              <polyline
                points={pointsToSvgAttr(polygonDraftScreenPoints)}
                fill="none"
                stroke={polygonDraftColor}
                strokeWidth={2.4}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            )}

            {pointerScreen && (
              <>
                <line
                  x1={polygonDraftScreenPoints[polygonDraftScreenPoints.length - 1][0]}
                  y1={polygonDraftScreenPoints[polygonDraftScreenPoints.length - 1][1]}
                  x2={
                    hoveringPolygonCloseAnchor
                      ? polygonDraftScreenPoints[0][0]
                      : pointerScreen[0]
                  }
                  y2={
                    hoveringPolygonCloseAnchor
                      ? polygonDraftScreenPoints[0][1]
                      : pointerScreen[1]
                  }
                  stroke={polygonDraftColor}
                  strokeWidth={2}
                  strokeDasharray="6 4"
                  strokeLinecap="round"
                />
                {polygonDraftScreenPoints.length >= 2 && !hoveringPolygonCloseAnchor && (
                  <line
                    x1={pointerScreen[0]}
                    y1={pointerScreen[1]}
                    x2={polygonDraftScreenPoints[0][0]}
                    y2={polygonDraftScreenPoints[0][1]}
                    stroke={polygonDraftColor}
                    strokeWidth={1.4}
                    strokeOpacity={0.55}
                    strokeDasharray="4 4"
                  />
                )}
              </>
            )}

            {polygonDraftScreenPoints.map((pt, idx) => {
              const isStart = idx === 0;
              const showCloseRing = isStart && polygonDraftScreenPoints.length >= 3;
              return (
                <g key={idx}>
                  {showCloseRing && (
                    <circle
                      cx={pt[0]}
                      cy={pt[1]}
                      r={hoveringPolygonCloseAnchor ? 12 : 9.5}
                      fill={polygonDraftColor}
                      fillOpacity={hoveringPolygonCloseAnchor ? 0.28 : 0.14}
                      stroke={polygonDraftColor}
                      strokeWidth={hoveringPolygonCloseAnchor ? 2.4 : 1.6}
                    />
                  )}
                  <circle
                    cx={pt[0]}
                    cy={pt[1]}
                    r={isStart ? 5 : 3.8}
                    fill={isStart ? polygonDraftColor : '#ffffff'}
                    stroke={isStart ? '#ffffff' : polygonDraftColor}
                    strokeWidth={2}
                  />
                </g>
              );
            })}
          </g>
        )}

        {/* 2.6b2 Hand-Drawn River / Lake Live Preview */}
        {geoDraftScreenPoints.length > 0 && (
          <g id="wms-ov-geo-draft">
            {toolSettings.terrainBrushMode === 'lake' &&
              ((geoDraftScreenPoints.length >= 2 && pointerScreen) ||
                geoDraftScreenPoints.length >= 3) && (
                <polygon
                  points={pointsToSvgAttr(
                    pointerScreen && !hoveringGeoCloseAnchor
                      ? [...geoDraftScreenPoints, pointerScreen]
                      : geoDraftScreenPoints,
                  )}
                  fill="#0284c7"
                  fillOpacity={0.22}
                  stroke="none"
                />
              )}
            {geoDraftScreenPoints.length >= 2 && (
              <polyline
                points={pointsToSvgAttr(geoDraftScreenPoints)}
                fill="none"
                stroke="#0284c7"
                strokeWidth={
                  toolSettings.terrainBrushMode === 'river'
                    ? Math.max(2.2, toolSettings.riverBrushWidth * Math.min(2, viewport.scale))
                    : 2.2
                }
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            )}
            {pointerScreen && (
              <>
                <line
                  x1={geoDraftScreenPoints[geoDraftScreenPoints.length - 1][0]}
                  y1={geoDraftScreenPoints[geoDraftScreenPoints.length - 1][1]}
                  x2={
                    hoveringGeoCloseAnchor
                      ? geoDraftScreenPoints[0][0]
                      : pointerScreen[0]
                  }
                  y2={
                    hoveringGeoCloseAnchor
                      ? geoDraftScreenPoints[0][1]
                      : pointerScreen[1]
                  }
                  stroke="#0284c7"
                  strokeWidth={2}
                  strokeDasharray="6 4"
                  strokeLinecap="round"
                />
                {toolSettings.terrainBrushMode === 'lake' &&
                  geoDraftScreenPoints.length >= 2 &&
                  !hoveringGeoCloseAnchor && (
                    <line
                      x1={pointerScreen[0]}
                      y1={pointerScreen[1]}
                      x2={geoDraftScreenPoints[0][0]}
                      y2={geoDraftScreenPoints[0][1]}
                      stroke="#0284c7"
                      strokeWidth={1.4}
                      strokeOpacity={0.55}
                      strokeDasharray="4 4"
                    />
                  )}
              </>
            )}
            {geoDraftScreenPoints.map((pt, idx) => {
              const isStart = idx === 0;
              const showCloseRing =
                toolSettings.terrainBrushMode === 'lake' &&
                isStart &&
                geoDraftScreenPoints.length >= 3;
              return (
                <g key={`geo_${idx}`}>
                  {showCloseRing && (
                    <circle
                      cx={pt[0]}
                      cy={pt[1]}
                      r={hoveringGeoCloseAnchor ? 12 : 9.5}
                      fill="#0284c7"
                      fillOpacity={hoveringGeoCloseAnchor ? 0.28 : 0.14}
                      stroke="#0284c7"
                      strokeWidth={hoveringGeoCloseAnchor ? 2.4 : 1.6}
                    />
                  )}
                  <circle
                    cx={pt[0]}
                    cy={pt[1]}
                    r={isStart ? 5 : 3.6}
                    fill={isStart ? '#0284c7' : '#ffffff'}
                    stroke={isStart ? '#ffffff' : '#0284c7'}
                    strokeWidth={2}
                  />
                </g>
              );
            })}
          </g>
        )}

        {/* 2.6c AI 1:1 Local Crop Drag Box */}
        {aiCropMode && aiCropScreenRect && aiCropDraft && (
          <g id="wms-ov-ai-crop-rect">
            <rect
              x={aiCropScreenRect.x}
              y={aiCropScreenRect.y}
              width={Math.max(1, aiCropScreenRect.w)}
              height={Math.max(1, aiCropScreenRect.h)}
              fill={theme.ui.accent}
              fillOpacity={0.14}
              stroke={theme.ui.accent}
              strokeWidth={2.2}
              strokeDasharray="8 5"
            />
            <rect
              x={aiCropScreenRect.x + 6}
              y={Math.max(8, aiCropScreenRect.y - 24)}
              width={166}
              height={20}
              rx={6}
              fill="#0f172a"
              fillOpacity={0.86}
            />
            <text
              x={aiCropScreenRect.x + 14}
              y={Math.max(8, aiCropScreenRect.y - 24) + 13}
              fontSize={11}
              fontFamily="ui-monospace, monospace"
              fill="#f8fafc"
            >
              {`X:${Math.round(aiCropDraft[0])}..${Math.round(aiCropDraft[2])} Y:${Math.round(aiCropDraft[1])}..${Math.round(aiCropDraft[3])}`}
            </text>
          </g>
        )}

        {/* 2.6d Selected Route Editable Vertex & Midpoint '+' Handles (surface & non-surface Z-layers) */}
        {mode === 'editor' && !isEmbed && (
          <g id="wms-ov-route-handles">
            {dragRouteVertex ? (
              <>
                <polyline
                  points={pointsToSvgAttr(
                    dragRouteVertex.waypoints.map((pt) => worldToScreen(pt, viewport)),
                  )}
                  fill="none"
                  stroke={theme.ui.accent}
                  strokeWidth={3}
                  strokeOpacity={0.92}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                {dragRouteVertex.waypoints.map((pt, idx) => {
                  const sp = worldToScreen(pt, viewport);
                  const isActive = idx === dragRouteVertex.activeIndex;
                  const isEnd =
                    idx === 0 || idx === dragRouteVertex.waypoints.length - 1;
                  return (
                    <g key={`drag_v_${idx}`}>
                      {isActive && (
                        <circle
                          cx={sp[0]}
                          cy={sp[1]}
                          r={11}
                          fill={theme.ui.accent}
                          fillOpacity={0.22}
                          stroke={theme.ui.accent}
                          strokeWidth={1.5}
                        />
                      )}
                      <circle
                        cx={sp[0]}
                        cy={sp[1]}
                        r={isActive ? 6.5 : isEnd ? 6 : 5}
                        fill={isEnd ? '#ffffff' : theme.ui.accent}
                        stroke={isEnd ? theme.ui.accent : '#ffffff'}
                        strokeWidth={2.2}
                      />
                    </g>
                  );
                })}
              </>
            ) : overlayModel.selectedRouteHandles &&
              overlayModel.selectedRouteHandles.length > 0 ? (
              <>
                {/* Midpoint '+' insertion handles rendered beneath vertices */}
                {overlayModel.selectedRouteHandles
                  .filter((h) => h.kind === 'midpoint')
                  .map((h) => (
                    <g
                      key={`rh_mid_${h.routeId}_${h.index}`}
                      style={{ pointerEvents: 'auto', cursor: 'copy' }}
                    >
                      <circle
                        cx={h.screenPosition[0]}
                        cy={h.screenPosition[1]}
                        r={5.8}
                        fill="#ffffff"
                        fillOpacity={0.86}
                        stroke={theme.ui.accent}
                        strokeOpacity={0.78}
                        strokeWidth={1.5}
                      />
                      <path
                        d={`M${h.screenPosition[0] - 2.6},${h.screenPosition[1]}L${h.screenPosition[0] + 2.6},${h.screenPosition[1]}M${h.screenPosition[0]},${h.screenPosition[1] - 2.6}L${h.screenPosition[0]},${h.screenPosition[1] + 2.6}`}
                        stroke={theme.ui.accent}
                        strokeWidth={1.5}
                        strokeLinecap="round"
                      />
                      <title>点击或拖动在此段插入新弯点</title>
                    </g>
                  ))}

                {/* Vertex drag handles (distinct styling for endpoints vs interior bends) */}
                {overlayModel.selectedRouteHandles
                  .filter((h) => h.kind === 'vertex')
                  .map((h) => (
                    <g
                      key={`rh_vtx_${h.routeId}_${h.index}`}
                      style={{ pointerEvents: 'auto', cursor: 'grab' }}
                    >
                      {h.isEndpoint ? (
                        <>
                          <circle
                            cx={h.screenPosition[0]}
                            cy={h.screenPosition[1]}
                            r={6.8}
                            fill="#ffffff"
                            stroke={theme.ui.accent}
                            strokeWidth={2.4}
                          />
                          <circle
                            cx={h.screenPosition[0]}
                            cy={h.screenPosition[1]}
                            r={2.5}
                            fill={theme.ui.accent}
                          />
                          <title>拖动调整路线起止端点</title>
                        </>
                      ) : (
                        <>
                          <circle
                            cx={h.screenPosition[0]}
                            cy={h.screenPosition[1]}
                            r={5.6}
                            fill={theme.ui.accent}
                            stroke="#ffffff"
                            strokeWidth={2}
                          />
                          <title>拖动调整路线拐点 · 右键点击删除该拐点</title>
                        </>
                      )}
                    </g>
                  ))}
              </>
            ) : null}
          </g>
        )}

        {/* 2.6e Two-Point Scale Calibration Live Measuring Line */}
        {twoPointCalibration.active && calibScreenA && (
          <g id="wms-ov-scale-calibration">
            {calibLiveEndScreen && (
              <>
                <line
                  x1={calibScreenA[0]}
                  y1={calibScreenA[1]}
                  x2={calibLiveEndScreen[0]}
                  y2={calibLiveEndScreen[1]}
                  stroke="#ffffff"
                  strokeWidth={4.2}
                  strokeOpacity={0.8}
                  strokeLinecap="round"
                />
                <line
                  x1={calibScreenA[0]}
                  y1={calibScreenA[1]}
                  x2={calibLiveEndScreen[0]}
                  y2={calibLiveEndScreen[1]}
                  stroke={theme.ui.accent}
                  strokeWidth={2.2}
                  strokeDasharray="7 5"
                  strokeLinecap="round"
                />
              </>
            )}
            <circle
              cx={calibScreenA[0]}
              cy={calibScreenA[1]}
              r={6.5}
              fill={theme.ui.accent}
              stroke="#ffffff"
              strokeWidth={2.2}
            />
            {calibScreenB && (
              <circle
                cx={calibScreenB[0]}
                cy={calibScreenB[1]}
                r={6.5}
                fill={theme.ui.accent}
                stroke="#ffffff"
                strokeWidth={2.2}
              />
            )}
          </g>
        )}

        {/* 2.7 Collision-Avoided Cartographic Labels */}
        <g id="wms-ov-labels">
          {overlayModel.labels.map((lbl) => (
            <text
              key={lbl.id}
              x={lbl.screenPosition[0]}
              y={lbl.screenPosition[1]}
              textAnchor="middle"
              dominantBaseline="central"
              fontFamily={lbl.fontFamily}
              fontSize={lbl.fontSize}
              fontWeight={lbl.fontWeight}
              fontStyle={lbl.italic ? 'italic' : 'normal'}
              letterSpacing={lbl.letterSpacing > 0.2 ? lbl.letterSpacing : undefined}
              fill={lbl.fill}
              fillOpacity={lbl.opacity}
              stroke={lbl.haloColor}
              strokeWidth={lbl.haloWidth}
              strokeLinejoin="round"
              paintOrder="stroke"
              style={{ userSelect: 'none' }}
            >
              {lbl.text}
            </text>
          ))}
        </g>

        {/* 2.8 Living World Dynamic Overlay Pins */}
        <g id="wms-ov-pins">
          {overlayModel.overlays.map((pin) =>
            renderOverlayPin(pin, theme.typography.sansFamily),
          )}
        </g>
      </svg>

      {/* Direct Canvas Image Drag-and-Drop Overlay */}
      {canvasImageDragOver && !isEmbed && mode === 'editor' && (
        <div
          aria-live="polite"
          className="pointer-events-none absolute inset-3 z-40 flex items-center justify-center rounded-3xl border-2 border-dashed border-[var(--wms-accent)] bg-[var(--wms-surface)]/80 backdrop-blur-xs"
        >
          <div className="wms-glass-elevated flex flex-col items-center gap-2 rounded-2xl border border-[var(--wms-accent)]/50 px-6 py-4 text-center shadow-lg">
            <div className="flex h-11 w-11 items-center justify-center rounded-2xl bg-[var(--wms-accent-soft)] text-[var(--wms-accent)]">
              <Upload className="h-5 w-5" />
            </div>
            <div className="text-[14px] font-semibold text-[var(--wms-text)]">
              松开鼠标，导入高清地图底图
            </div>
            <div className="text-[12px] text-[var(--wms-text-muted)]">
              导入后即可点两下启动「✨ AI 全自动识图」
            </div>
          </div>
        </div>
      )}

      {/* Two-Point Scale Calibration Top Guide Banner */}
      {twoPointCalibration.active && (
        <div
          role="status"
          aria-live="polite"
          onPointerDown={(e) => e.stopPropagation()}
          className="wms-glass-elevated pointer-events-auto absolute left-1/2 top-16 z-30 flex max-w-[calc(100vw-24px)] -translate-x-1/2 flex-wrap items-center justify-center gap-2 rounded-2xl border border-[var(--wms-accent)] px-3.5 py-2 text-[12.5px] font-medium text-[var(--wms-text)] shadow-md sm:flex-nowrap sm:rounded-full"
        >
          <Ruler className="h-4 w-4 shrink-0 text-[var(--wms-accent)]" />
          <span className="truncate">
            {!twoPointCalibration.pointA
              ? '第 1/2 步：请在图上点击起点（滚轮可缩放、按住空格可拖图）'
              : !twoPointCalibration.pointB
                ? '第 2/2 步：请在图上点击终点'
                : '已选定两点，请在下方输入框填写这两点的真实距离'}
          </span>
          {twoPointCalibration.pointA && (
            <button
              type="button"
              onClick={resetTwoPointCalibrationPoints}
              aria-label="重新选择两点"
              className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1 text-[11.5px] text-[var(--wms-text)] hover:bg-[var(--wms-surface-hover)]"
            >
              <RotateCcw className="h-3 w-3" />
              重选
            </button>
          )}
          <button
            type="button"
            onClick={cancelTwoPointCalibration}
            aria-label="取消两点定尺校准 (Esc)"
            className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--wms-surface-hover)] px-2.5 py-1 text-[11.5px] text-[var(--wms-text)] hover:opacity-85"
          >
            <X className="h-3.5 w-3.5" />
            取消 (Esc)
          </button>
        </div>
      )}

      {/* Two-Point Scale Calibration In-Place Distance Input Card */}
      {twoPointCalibration.active &&
        twoPointCalibration.pointA &&
        twoPointCalibration.pointB &&
        calibInlinePopupPos && (
          <div
            role="dialog"
            aria-label="输入两点真实距离"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            style={{
              left: `${calibInlinePopupPos.left}px`,
              top: `${calibInlinePopupPos.top}px`,
            }}
            className="wms-glass-elevated pointer-events-auto absolute z-40 flex w-[286px] flex-col gap-2.5 rounded-2xl border border-[var(--wms-accent)]/70 p-3 text-[12.5px] text-[var(--wms-text)] shadow-xl"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--wms-text)]">
                <Ruler className="h-3.5 w-3.5 text-[var(--wms-accent)]" />
                输入这两点的真实距离
              </span>
              <button
                type="button"
                onClick={cancelTwoPointCalibration}
                aria-label="取消定尺"
                className="flex h-6 w-6 items-center justify-center rounded-lg text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>

            <div className="flex items-center gap-1.5">
              <input
                ref={calibInputRef}
                type="number"
                aria-label="两点间真实距离数值"
                min={0.01}
                step="any"
                value={calibDistDraft}
                onChange={(e) => setCalibDistDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleConfirmTwoPointCalibration();
                  } else if (e.key === 'Escape') {
                    e.stopPropagation();
                    cancelTwoPointCalibration();
                  }
                }}
                placeholder="如 600 或 200"
                className="min-w-0 flex-1 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1.5 font-mono text-[13px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
              />
              <select
                aria-label="两点距离单位"
                value={calibUnitsDraft}
                onChange={(e) => setCalibUnitsDraft(e.target.value as MapScaleUnit)}
                className="shrink-0 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2 py-1.5 text-[12px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
              >
                {ALL_CALIBRATION_UNITS.map((u) => (
                  <option key={u} value={u}>
                    {SCALE_UNIT_LABELS[u]}
                  </option>
                ))}
              </select>
            </div>

            {calibPreviewTotalWidth !== null && (
              <div className="rounded-lg bg-[var(--wms-surface)] px-2.5 py-1.5 text-[11.5px] text-[var(--wms-text-muted)]">
                反算后整张地图宽度 ≈{' '}
                <strong className="font-mono text-[var(--wms-accent)]">
                  {formatDistanceWithUnitZh(calibPreviewTotalWidth, calibUnitsDraft)}
                </strong>
              </div>
            )}

            <div className="flex items-center justify-end gap-1.5">
              <button
                type="button"
                onClick={resetTwoPointCalibrationPoints}
                className="rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1.5 text-[12px] text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]"
              >
                重选两点
              </button>
              <button
                type="button"
                disabled={!isCalibDistValid}
                onClick={handleConfirmTwoPointCalibration}
                className="inline-flex items-center gap-1 rounded-lg bg-[var(--wms-accent)] px-3 py-1.5 text-[12px] font-semibold text-[var(--wms-accent-text)] transition-opacity hover:opacity-90 disabled:opacity-45"
              >
                <Check className="h-3.5 w-3.5" />
                确认定尺
              </button>
            </div>
          </div>
        )}

      {/* AI 1:1 Drag-Crop Mode Banner */}
      {aiCropMode && (
        <div
          role="status"
          aria-live="polite"
          onPointerDown={(e) => e.stopPropagation()}
          className="wms-glass-elevated pointer-events-auto absolute left-1/2 top-16 z-30 flex max-w-[calc(100vw-24px)] -translate-x-1/2 items-center gap-2.5 rounded-full border border-[var(--wms-accent)] px-3.5 py-2 text-[12.5px] font-medium text-[var(--wms-text)] shadow-md"
        >
          <Crop className="h-4 w-4 shrink-0 text-[var(--wms-accent)]" />
          <span className="truncate">
            按住左键拖框选择局部区域，松手即回弹窗导出 1:1 原像素参考图
          </span>
          <button
            type="button"
            onClick={cancelAiCropSelection}
            aria-label="取消框选并返回 AI 识图窗口"
            className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--wms-surface-hover)] px-2.5 py-1 text-[12px] text-[var(--wms-text)] hover:opacity-85"
          >
            <X className="h-3.5 w-3.5" />
            取消 (Esc)
          </button>
        </div>
      )}

      {/* Live Surface Elevation / Biome Hover Readout Pill directly above Scale Bar (zero layout shift) */}
      {shouldShowTerrainHover && terrainHover && !isPanning && !dragSettlement?.active && (
        <div
          role="status"
          aria-live="polite"
          style={{
            left: `${
              doc.view.layerVisibility.decorations
                ? scaleBarTriggerRect.left
                : (canvasSafeInsets.left ?? 0) + 16
            }px`,
            bottom: `${
              doc.view.layerVisibility.decorations
                ? scaleBarTriggerRect.bottom + 44
                : (canvasSafeInsets.bottom ?? 0) + 14
            }px`,
          }}
          className="wms-glass pointer-events-none absolute z-20 hidden max-w-[260px] items-center gap-1.5 rounded-full border border-[var(--wms-border)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--wms-text)] shadow-xs sm:inline-flex"
        >
          {terrainHover.isLand && !terrainHover.isLake ? (
            <Mountain className="h-3.5 w-3.5 shrink-0 text-[var(--wms-accent)]" />
          ) : (
            <Waves className="h-3.5 w-3.5 shrink-0 text-[var(--wms-accent)]" />
          )}
          <span className="truncate font-mono">{terrainHover.summaryZh}</span>
        </div>
      )}

      {/* Live Bathymetry Depth Readout Pill (visible only while hovering ocean in Bathymetry layer) */}
      {activeZLayer.kind === 'bathymetry' && bathymetryHover && (
        <div
          role="status"
          aria-live="polite"
          className="wms-glass-elevated pointer-events-none absolute bottom-[154px] left-2 z-20 inline-flex max-w-[calc(100vw-24px)] items-center gap-1.5 rounded-full px-3 py-1.5 text-[12px] font-medium text-[var(--wms-text)] md:bottom-[68px] md:left-[72px]"
        >
          <Waves className="h-3.5 w-3.5 shrink-0 text-[var(--wms-accent)]" />
          <span className="truncate font-mono">
            水深约 {Math.round(bathymetryHover.depthMeters).toLocaleString('zh-CN')} m
          </span>
          <span className="text-[var(--wms-text-muted)]">·</span>
          <span className="shrink-0 font-semibold text-[var(--wms-accent)]">
            {BATHYMETRY_ZONE_LABELS[bathymetryHover.zone]}
          </span>
        </div>
      )}
    </>
  );
}
