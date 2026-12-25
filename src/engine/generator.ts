/**
 * World Map Studio — 6-Stage Pure Procedural Generation Pipeline & Dirty-Stage Cache
 *
 * Thin backward-compatible barrel re-exporting all public world generation stages,
 * hydrology/contour primitives, realm/province builders, scene assembly, and sculpting APIs
 * from modular, acyclic files under `src/engine/world/`.
 *
 * Pure TypeScript, zero DOM / React dependencies, 100% deterministic.
 */

export {
  CITY_BLUEPRINT_EXTENSION_KEY,
  CUSTOM_GEOMETRY_EXTENSION_KEY,
  FREE_CANVAS_EXTENSION_KEY,
  STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY,
  STREET_LAYOUT_EXTENSION_KEY,
  clearEngineCaches,
  getOrBuildMesh,
  type BuildRenderSceneOptions,
  type HydrologyStageData,
} from './world/meshAndElevation';

export {
  BATHYMETRY_ZONE_THRESHOLDS,
  ELEVATION_CONTOUR_LEVELS_METERS,
  classifyBathymetry,
  normalizedElevationToMeters,
  sampleTerrainAtPoint,
} from './world/contoursAndBathymetry';

export { getOrBuildHydrologyStage } from './world/hydrologyAndRivers';

export {
  findMultiPolygonInteriorAnchor,
  findPolygonInteriorPoint,
  hasCustomRealmGeometry,
  hasFreeCanvasRealm,
  polygonWithHolesNetArea,
  polygonsToRealmGeometry,
  realmGeometryToPolygons,
  syncMaterializedRealmsToDocument,
} from './world/realmsAndProvinces';

export {
  buildRenderScene,
  getCoastlineVertexCount,
  getPathfindingTerrainForDocument,
} from './world/sceneBuilder';

export {
  generateDocument,
  sculptGeographyFromFeatures,
  type GeographySculptInput,
  type GeographySculptMacroSlope,
  type GeographySculptResult,
  type SculptBiomeZone,
  type SculptElevationAnchor,
  type SculptElevationAnchorKind,
} from './world/documentBuilder';
