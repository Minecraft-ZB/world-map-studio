/**
 * World Map Studio — World Canvas Renderer Public Barrel
 *
 * Compatibility barrel re-exporting 100% of the modularized public surface.
 * Pure TypeScript, zero React dependencies.
 */

export {
  type CanvasSafeInsets, type CanvasOnionSkinOptions, type CanvasRenderOptions,
  type MapCanvasRendererStats, type DrawContoursOptions,
} from './world/shared';

export {
  resolveHypsometricBandIndex, getHypsometricLandPalette, resolveHypsometricLandColor,
  resolveElevationContourColor, resolveBathymetryContourColor, resolveCellBathymetryZone,
  getBathymetryZonePalette, extractContourSegments,
} from './world/terrainPalettes';

export {
  resolveOnionSkinStreetLayout, resolveLabelColor, resolveLabelFontFamily,
} from './world/entitiesAndLabels';

export {
  renderHypsometricBackdropOverlayToContext, renderGeographyBaseToContext,
} from './world/geographyBase';

export {
  renderElevationAndBathymetryContoursToContext, renderWaterAndCoastlinesToContext,
} from './world/contoursAndWater';

export {
  renderRealmsToContext, renderProvincesToContext, renderBaseLayersToContext,
} from './world/politicalAndProvinces';

export {
  MapCanvasRenderer,
} from './world/cacheAndPipeline';

export {
  renderSceneToContext,
} from './world/scenePipeline';
