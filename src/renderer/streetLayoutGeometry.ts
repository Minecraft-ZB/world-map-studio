/**
 * World Map Studio — Street Layout Geometry Public Barrel
 *
 * Compatibility barrel re-exporting 100% of the modularized public surface.
 * Pure TypeScript, zero React dependencies.
 */

export {
  CLASSICAL_SERIF_FONT, parseCssHexRgb, rgbToHex, blendHexColors,
  computeHexRelativeLuminance, enforceCopperplateLightLuminance, resolveStreetZoomLod,
  type StreetZoomLodState,
} from './city/geometry/lod';

export {
  derivePitchedRoofColors, computeRoofTileHatchSegments, computePitchedRoofFacets,
  PARCHMENT_ZONE_ROOF_SWATCHES, inferBuildingZoneArchetype, resolveRingAwareRoofColor,
  computeBuildingDoorwayTick, type PitchedRoofShadingColors, type RoofTileHatchOptions,
  type PitchedRoofPart, type PitchedRoofFacetGeometry,
} from './city/geometry/roofGeometry';

export {
  signedRingAreaScreenYDown, cleanOpenRing, orientRingForNonZero, computeAreaCentroid,
  computeRingBBox, longestEdgeAngle, pointInRing, rayDistanceToRingBoundary,
  clampPointInsideRing, clampSegmentEndpointsInsideRing, resolveStreetWallRings,
  resolveWallRingRole, jitterPolyline, jitterClosedRing,
} from './city/geometry/ringMath';

export {
  computeDockedSailboats, computeBridgeDimensions, computeTreeCanopyLobes,
  MONUMENTAL_STREET_SELECTION_PREFIX, isMonumentalStreet, isElevatedMonumentalStreet,
  computeMonumentalBridgeGeometry, hitTestMonumentalStreet, computeWaterRippleSegments,
  computeFarmOrchardTrees, computeFarmHedgerowDots, computeSandbarStipples,
  extractWaterLandShorelines, computeQuayMasonryDetails, computeQuayMasonryTicks,
  computeFarmFurrowControl, type DockedSailboat, type BridgeDrawDimensions,
  type TreeCanopyLobe, type MonumentalPierStation, type MonumentalBridgeGeometry,
  type OrchardTreeDot, type QuayMasonryDetails,
} from './city/geometry/featureGeometry';

export {
  resolveLandmarkBadgeRadius, resolveLandmarkTitleFontSize, resolveLandmarkAnchorPoint,
  formatVerticalLinkLabel, solveMegacityLabels, resolveDistrictLabelTracking,
  solveStreetLayoutBoundaryAnchorPlaques, type PlacedLandmarkLabelItem,
  type PlacedVerticalLinkPillItem, type PlacedDistrictLabelItem, type MegacityLabelSolution,
  type SolveMegacityLabelsOptions, type SolvedBoundaryAnchorPlaque,
  type SolveBoundaryAnchorPlaquesOptions,
} from './city/geometry/labelPlacement';

export {
  EMPTY_LABEL_OBSTACLE_FIELD, buildLabelObstacleField, orientedLabelHitsWall,
  orientedLabelHitsBridge, orientedLabelHitsWater, segmentCrossesWater,
  orientedLabelRoofHits, type LabelWallSegment, type LabelRoofObstacle,
  type LabelWaterObstacle, type LabelObstacleField, type OrientedLabelBox,
} from './city/geometry/labelObstacles';
