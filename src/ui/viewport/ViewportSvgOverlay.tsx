/**
 * World Map Studio — Synchronized Lightweight Interactive SVG Overlay
 * (`src/ui/viewport/ViewportSvgOverlay.tsx`)
 */

import type {
  BBox,
  AppMode,
  RenderScene,
  ThemeTokens,
  Vec2,
  ViewportTransform,
  ZLayer,
} from '../../schema';
import {
  MONUMENTAL_STREET_SELECTION_PREFIX,
  worldToScreen,
  type InteractiveOverlayModel,
} from '../../renderer';
import type { EntitySelection, StudioTool, ToolSettings, TwoPointCalibrationState } from '../../state';
import {
  pointsToSvgAttr,
  renderAnnotationGlyph,
  renderOverlayPin,
  renderSettlementGlyph,
  type DragRouteVertexState,
  type DragSettlementState,
} from './viewportGlyphs';

export interface ViewportSvgOverlayProps {
  activeTool: StudioTool;
  activeZLayer: ZLayer;
  activeZLayerId: string;
  aiCropDraft: BBox | null;
  aiCropMode: boolean;
  aiCropScreenRect: { x: number; y: number; w: number; h: number } | null;
  brushScreenRadius: number;
  calibLiveEndScreen: Vec2 | null;
  calibScreenA: Vec2 | null;
  calibScreenB: Vec2 | null;
  dragRouteVertex: DragRouteVertexState | null;
  dragSettlement: DragSettlementState | null;
  geoDraftScreenPoints: Vec2[];
  getChildNodeForEntity: (entityId: string, layer?: 'settlements' | 'regions' | 'realms' | 'annotations') => unknown;
  hoveredEntityId: string | null;
  hoveringGeoCloseAnchor: boolean;
  hoveringPolygonCloseAnchor: boolean;
  isEmbed: boolean;
  mode: AppMode;
  overlayModel: InteractiveOverlayModel;
  pointerScreen: Vec2 | null;
  polygonDraftColor: string;
  polygonDraftScreenPoints: Vec2[];
  routeDraftScreenStart: Vec2 | null;
  scene: RenderScene;
  selection: EntitySelection | null;
  showBrushPreview: boolean;
  theme: ThemeTokens;
  toolSettings: ToolSettings;
  twoPointCalibration: TwoPointCalibrationState;
  viewport: ViewportTransform;
}

export function ViewportSvgOverlay(props: ViewportSvgOverlayProps) {
  const {
    activeTool,
    activeZLayer,
    activeZLayerId,
    aiCropDraft,
    aiCropMode,
    aiCropScreenRect,
    brushScreenRadius,
    calibLiveEndScreen,
    calibScreenA,
    calibScreenB,
    dragRouteVertex,
    dragSettlement,
    geoDraftScreenPoints,
    getChildNodeForEntity,
    hoveredEntityId,
    hoveringGeoCloseAnchor,
    hoveringPolygonCloseAnchor,
    isEmbed,
    mode,
    overlayModel,
    pointerScreen,
    polygonDraftColor,
    polygonDraftScreenPoints,
    routeDraftScreenStart,
    scene,
    selection,
    showBrushPreview,
    theme,
    toolSettings,
    twoPointCalibration,
    viewport,
  } = props;

  return (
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
            const screenPos = isDraggingThis && dragSettlement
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

        {/* 2.6d Selected Route Editable Vertex & Midpoint '+' Handles */}
        {mode === 'editor' && !isEmbed && activeZLayerId === 'surface' && (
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
  );
}
