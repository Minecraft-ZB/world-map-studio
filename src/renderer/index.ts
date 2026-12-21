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
  DEFAULT_BACKDROP_MAX_SCALE,
  computeDynamicMaxZoom,
  ZOOM_LOD_THRESHOLDS,
  ZOOM_LOD_LABELS_ZH,
  getZoomLodTier,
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
  formatScaleNumber,
  formatScaleDistance,
  formatScaleArea,
  computeScaleBarMetrics,
  type ScaleBarMetrics,
  type ZoomLodTier,
} from './viewport';

export {
  estimateTextWidth,
  getLabelAnchorOffset,
  computeScreenFontSize,
  getLabelLetterSpacing,
  layoutVisibleLabels,
  type LabelQuadrant,
  type PositionedLabel,
  type LabelLayoutOptions,
} from './labels';

export {
  smoothRoutePolyline,
  sampleRouteAlongArc,
  offsetPolyline,
  computeRouteScaleComp,
  buildAirLaneGeometry,
  drawAirplaneGlyph,
  drawAirLaneStroke,
  drawRailwayStroke,
  drawRoadStroke,
  drawSeaLaneStroke,
  drawRoutes,
  type RouteArcSample,
  type AirLaneGeometry,
  type DrawRoutesOptions,
} from './drawRoutes';

export {
  deterministicHashUnit,
  buildStarPolygon,
  resolveAnnotationBadgeKind,
  resolveOverlayPinColor,
  resolveRealmPaletteColor,
  resolveRealmBorderColor,
  selectMajorRiverLabels,
  drawRiverLabels,
  normalizeContourAngleRad,
  computeFarmlandCellFurrows,
  collectFarmlandFurrows,
  selectContourElevationLabels,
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
  formatBoundaryAnchorText,
  drawBoundaryAnchors,
  type DrawBoundaryAnchorsOptions,
  type DrawFeatureSymbolsOptions,
  type RiverLabelPlacement,
  type DrawRiverLabelsOptions,
  type FarmlandFurrowSet,
  type PlacedContourLabel,
  type SelectContourLabelsOptions,
} from './drawSymbols';

export {
  computeAspectFitBackdropBounds,
  resolveBackdropBounds,
  isDrawableImageSource,
  hasRenderableBackdrop,
  selectVisibleBackdropTiles,
  computeDevicePixelTileRect,
  drawBackdropToContext,
  type CanvasBackdropSource,
  type VisibleBackdropTile,
  type BackdropDrawResult,
} from './backdropRenderer';

export {
  isUnderworldStreetLayout,
  isUpperTieredCitadel,
  getStreetLayoutPalette,
  getStreetLayoutBackdropColor,
  computeFarmFurrows,
  splitWallRingByGates,
  normalizeUprightAngleRad,
  computeStreetLabelPlacements,
  renderStreetLayoutToContext,
  renderStreetLayoutOnionSkinToContext,
  buildStreetLayoutSvg,
  type StreetLayoutPalette,
  type StreetLabelPlacement,
  type RenderStreetLayoutOptions,
  type RenderStreetLayoutOnionSkinOptions,
  type BuildStreetLayoutSvgOptions,
} from './drawStreetLayout';

export {
  derivePitchedRoofColors,
  computePitchedRoofFacets,
  orientRingForNonZero,
  resolveStreetWallRings,
  resolveWallRingRole,
  computeDockedSailboats,
  solveMegacityLabels,
  type PitchedRoofShadingColors,
  type PitchedRoofFacetGeometry,
  type DockedSailboat,
  type PlacedLandmarkLabelItem,
  type PlacedVerticalLinkPillItem,
  type PlacedDistrictLabelItem,
  type MegacityLabelSolution,
  type SolveMegacityLabelsOptions,
} from './streetLayoutGeometry';

export {
  MapCanvasRenderer,
  extractContourSegments,
  resolveCellBathymetryZone,
  getBathymetryZonePalette,
  resolveHypsometricBandIndex,
  getHypsometricLandPalette,
  resolveHypsometricLandColor,
  resolveOnionSkinStreetLayout,
  renderGeographyBaseToContext,
  renderHypsometricBackdropOverlayToContext,
  renderElevationAndBathymetryContoursToContext,
  renderRealmsToContext,
  renderProvincesToContext,
  renderWaterAndCoastlinesToContext,
  renderBaseLayersToContext,
  renderSceneToContext,
  resolveLabelColor,
  resolveLabelFontFamily,
  type CanvasSafeInsets,
  type CanvasOnionSkinOptions,
  type CanvasRenderOptions,
  type DrawContoursOptions,
  type MapCanvasRendererStats,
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
  type OverlayRouteHandle,
  type InteractiveOverlayModel,
} from './overlayModel';

export {
  clampExportDimensions,
  exportToPng,
  type ExportPngExtras,
  type ExportPngResult,
} from './exportPng';

export {
  SVG_LAYER_IDS,
  escapeXml,
  exportToSvg,
  type SvgLayerId,
} from './exportSvg';
