/**
 * World Map Studio — City Street Layout Renderer Public Barrel
 *
 * Compatibility barrel re-exporting 100% of the modularized public surface.
 * Pure TypeScript, zero React dependencies.
 */

export {
  isUnderworldStreetLayout, isUpperTieredCitadel, getStreetLayoutPalette,
  getStreetLayoutBackdropColor, type StreetLayoutPalette,
} from './city/palette';

export {
  computeFarmFurrows, normalizeUprightAngleRad, type StreetLabelPlacement,
  type RenderStreetLayoutOptions, type RenderStreetLayoutOnionSkinOptions,
  type BuildStreetLayoutSvgOptions,
} from './city/sharedGeometry';

export {
  splitWallRingByGates,
} from './city/wallsAndGates';

export {
  computeStreetLabelPlacements, drawStreetLayoutBoundaryAnchors,
} from './city/labelsAndAnchors';

export {
  renderStreetLayoutToContext, renderStreetLayoutOnionSkinToContext,
} from './city/canvasOrchestrator';

export {
  buildStreetLayoutSvg,
} from './city/svgExporter';
