/**
 * World Map Studio — Renderer Public Barrel Export
 *
 * Pure TypeScript, zero React dependencies.
 * Viewport math, label collision avoidance, interactive SVG overlay model,
 * and 10-layer true-vector SVG export are 100% Headless (Node-compatible).
 */

export {
  DEFAULT_MIN_SCALE,
  DEFAULT_MAX_SCALE,
  worldToScreen,
  screenToWorld,
  fitSceneToViewport,
  zoomAtPoint,
  panViewport,
  getVisibleWorldBounds,
  focusBoundsInViewport,
  focusPointInViewport,
  viewportTransformToState,
  viewportStateToTransform,
  clampViewportToScene,
  computeScaleBarMetrics,
  type ScaleBarMetrics,
} from './viewport';

export {
  estimateTextWidth,
  getLabelAnchorOffset,
  computeScreenFontSize,
  getLabelLetterSpacing,
  layoutVisibleLabels,
  type PositionedLabel,
  type LabelLayoutOptions,
} from './labels';

export {
  smoothRoutePolyline,
  sampleRouteAlongArc,
  offsetPolyline,
  drawRoutes,
  type RouteArcSample,
  type DrawRoutesOptions,
} from './drawRoutes';

export {
  deterministicHashUnit,
  buildStarPolygon,
  resolveAnnotationBadgeKind,
  resolveOverlayPinColor,
  getSettlementRadius,
  drawFeatureSymbols,
  drawSettlementIcon,
  drawAnnotationMarker,
  drawOverlayPin,
  drawCompassRose,
  drawScaleBar,
  drawMapFrameAndVignette,
  drawExportTitleCartouche,
  drawExportLegend,
} from './drawSymbols';

export {
  MapCanvasRenderer,
  renderBaseLayersToContext,
  renderSceneToContext,
  resolveLabelColor,
  resolveLabelFontFamily,
  type CanvasSafeInsets,
  type CanvasRenderOptions,
} from './canvasRenderer';

export {
  MAX_INTERACTIVE_OVERLAY_NODES,
  buildInteractiveOverlayModel,
  type OverlayInteractionState,
  type OverlaySettlementNode,
  type OverlayLabelNode,
  type OverlayAnnotationNode,
  type OverlayPinNode,
  type OverlayHighlightRing,
  type InteractiveOverlayModel,
} from './overlayModel';

export {
  clampExportDimensions,
  exportToPng,
  type ExportPngResult,
} from './exportPng';

export {
  SVG_LAYER_IDS,
  escapeXml,
  exportToSvg,
  type SvgLayerId,
} from './exportSvg';
