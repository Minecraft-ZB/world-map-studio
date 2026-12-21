/**
 * World Map Studio — Headless Core Engine Barrel Export (`src/engine/index.ts`)
 *
 * 100% pure TypeScript, zero React / DOM / browser globals.
 * Implements `WorldEngineAPI` plus deterministic PRNG, Simplex noise,
 * Voronoi/Delaunay mesh, A* pathfinding, Living World mutations,
 * timeline snapshots, 50-step Undo/Redo manager, and precision hit-testing.
 */

import type { WorldEngineAPI } from '../schema/engine-contract';
import {
  computeBoundaryAnchors,
  createAtlasManifest,
  ensureNodeStub,
  exportAtlasNodesToBaseMaps,
  getNodeBreadcrumb,
  listMaterializedNodes,
  materializeChildNode,
  type CreateAtlasManifestOptions,
  type EnsureNodeStubOptions,
  type EnsureNodeStubResult,
  type ExportAtlasBaseMapsOptions,
  type MaterializeChildNodeOptions,
  type MaterializeChildNodeResult,
  type MaterializeTargetInput,
} from './atlasTree';
import {
  CITY_BLUEPRINT_PRESETS,
  CITY_LANDMARK_CATEGORY_META,
  computeDefaultTierRadiusRatio,
  normalizeCityBlueprintSpec,
  parseCityBlueprintPrompt,
  type CityLandmarkCategoryMeta,
  type NormalizeCityBlueprintFallback,
  type ParseCityBlueprintOptions,
} from '../generators/cityBlueprintParser';
import {
  SETTLEMENT_STREET_GENERATOR_ID,
  SETTLEMENT_STREET_PLUGIN,
  generateSettlementStreetMap,
  getSettlementMetersPerUnit,
  resolveStreetStyle,
} from '../generators/settlementStreetGenerator';
import {
  BATHYMETRY_ZONE_THRESHOLDS,
  CITY_BLUEPRINT_EXTENSION_KEY,
  STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY,
  STREET_LAYOUT_EXTENSION_KEY,
  buildRenderScene,
  classifyBathymetry,
  clearEngineCaches,
  generateDocument,
  getOrBuildMesh,
  type BuildRenderSceneOptions,
} from './generator';
import {
  computeScaleFromTotalWidth,
  computeScaleFromTwoPoints,
  computeTotalMapMetrics,
  scaleUnitToMeters,
  type TotalMapMetrics,
} from './geometry';
import { hitTest } from './hitTest';
import { buildMesh } from './mesh';
import { applyMutation } from './mutations';
import {
  createElevationField,
  createSimplex2D,
  fbm2D,
  normalizeContinentTemplate,
  ridgedFbm2D,
  type ElevationFieldEvaluator,
  type FbmOptions,
  type SimplexNoise2D,
} from './noise';
import {
  buildAirLaneArc,
  computePortSeaLanePlan,
  computeRoadLoopQuota,
  findTerrainPath,
  planSmartRoadNetwork,
  segmentsStrictlyIntersect,
  type PathfindingTerrain,
  type SmartRoadCompletionOptions,
  type SmartRoadCompletionResult,
} from './pathfinding';
import {
  mergeRealmPolygons,
  normalizeMultiPolygonWinding,
  normalizePolygonWinding,
  signedRingArea,
  subtractRealmOverlap,
  type PolygonBooleanOptions,
  type PolygonRings,
} from './polygonBoolean';
import { createPrng, cyrb128, type Prng } from './prng';
import {
  getMapGenerator,
  hasMapGenerator,
  listMapGenerators,
  registerMapGenerator,
  type MapGeneratorContext,
  type MapGeneratorPlugin,
} from './registry';
import {
  createSnapshot,
  createUndoManager,
  deleteSnapshot,
  hasUnsavedChangesComparedToActiveSnapshot,
  switchSnapshot,
  updateSnapshot,
  type UndoRedoManager,
  type UpdateSnapshotPatch,
} from './timeline';
import {
  REALM_COLOR_PALETTE,
  darkenHexColor,
  deepClone,
  deriveProvinceColors,
  findEntityBounds,
  getEntityCounts,
} from './utils';

export const worldEngine: WorldEngineAPI = {
  generateDocument,
  buildRenderScene,
  applyMutation,
  createSnapshot,
  switchSnapshot,
  hitTest,
};

export {
  // WorldEngineAPI named exports
  generateDocument,
  buildRenderScene,
  applyMutation,
  createSnapshot,
  switchSnapshot,
  updateSnapshot,
  deleteSnapshot,
  hasUnsavedChangesComparedToActiveSnapshot,
  hitTest,
  // Bathymetry & Street Layout helpers
  BATHYMETRY_ZONE_THRESHOLDS,
  STREET_LAYOUT_EXTENSION_KEY,
  STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY,
  CITY_BLUEPRINT_EXTENSION_KEY,
  classifyBathymetry,
  SETTLEMENT_STREET_GENERATOR_ID,
  SETTLEMENT_STREET_PLUGIN,
  generateSettlementStreetMap,
  getSettlementMetersPerUnit,
  resolveStreetStyle,
  // Multi-Tier City Blueprint Parser & RPG Presets
  CITY_BLUEPRINT_PRESETS,
  CITY_LANDMARK_CATEGORY_META,
  computeDefaultTierRadiusRatio,
  parseCityBlueprintPrompt,
  normalizeCityBlueprintSpec,
  // Scale calibration utilities
  scaleUnitToMeters,
  computeScaleFromTotalWidth,
  computeScaleFromTwoPoints,
  computeTotalMapMetrics,
  // Infinite Atlas Tree & Pluggable Generator Registry
  registerMapGenerator,
  getMapGenerator,
  hasMapGenerator,
  listMapGenerators,
  createAtlasManifest,
  ensureNodeStub,
  computeBoundaryAnchors,
  materializeChildNode,
  getNodeBreadcrumb,
  listMaterializedNodes,
  exportAtlasNodesToBaseMaps,
  // Undo / Redo & Caches
  createUndoManager,
  clearEngineCaches,
  // Helpers for UI / Integration / Renderer consumers
  getEntityCounts,
  findEntityBounds,
  REALM_COLOR_PALETTE,
  darkenHexColor,
  deriveProvinceColors,
  deepClone,
  // Low-level deterministic primitives
  createPrng,
  cyrb128,
  createSimplex2D,
  fbm2D,
  ridgedFbm2D,
  normalizeContinentTemplate,
  createElevationField,
  buildMesh,
  getOrBuildMesh,
  findTerrainPath,
  buildAirLaneArc,
  segmentsStrictlyIntersect,
  computeRoadLoopQuota,
  computePortSeaLanePlan,
  planSmartRoadNetwork,
  // Pure-memory polygon boolean & winding primitives
  signedRingArea,
  normalizePolygonWinding,
  normalizeMultiPolygonWinding,
  mergeRealmPolygons,
  subtractRealmOverlap,
};

export type {
  Prng,
  SimplexNoise2D,
  FbmOptions,
  ElevationFieldEvaluator,
  PathfindingTerrain,
  SmartRoadCompletionOptions,
  SmartRoadCompletionResult,
  TotalMapMetrics,
  UndoRedoManager,
  UpdateSnapshotPatch,
  BuildRenderSceneOptions,
  MapGeneratorContext,
  MapGeneratorPlugin,
  CreateAtlasManifestOptions,
  EnsureNodeStubOptions,
  EnsureNodeStubResult,
  MaterializeTargetInput,
  MaterializeChildNodeOptions,
  MaterializeChildNodeResult,
  ExportAtlasBaseMapsOptions,
  PolygonRings,
  PolygonBooleanOptions,
  CityLandmarkCategoryMeta,
  ParseCityBlueprintOptions,
  NormalizeCityBlueprintFallback,
};
