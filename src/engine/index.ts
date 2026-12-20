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
  BATHYMETRY_ZONE_THRESHOLDS,
  buildRenderScene,
  classifyBathymetry,
  clearEngineCaches,
  generateDocument,
  getOrBuildMesh,
  type BuildRenderSceneOptions,
} from './generator';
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
import { buildAirLaneArc, findTerrainPath, type PathfindingTerrain } from './pathfinding';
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
  // Bathymetry helpers
  BATHYMETRY_ZONE_THRESHOLDS,
  classifyBathymetry,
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
};
