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
  buildRenderScene,
  clearEngineCaches,
  generateDocument,
  getOrBuildMesh,
} from './generator';
import { hitTest } from './hitTest';
import { buildMesh } from './mesh';
import { applyMutation } from './mutations';
import {
  createElevationField,
  createSimplex2D,
  fbm2D,
  ridgedFbm2D,
  type ElevationFieldEvaluator,
  type FbmOptions,
  type SimplexNoise2D,
} from './noise';
import { findTerrainPath, type PathfindingTerrain } from './pathfinding';
import { createPrng, cyrb128, type Prng } from './prng';
import {
  createSnapshot,
  createUndoManager,
  switchSnapshot,
  type UndoRedoManager,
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
  hitTest,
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
  createElevationField,
  buildMesh,
  getOrBuildMesh,
  findTerrainPath,
};

export type {
  Prng,
  SimplexNoise2D,
  FbmOptions,
  ElevationFieldEvaluator,
  PathfindingTerrain,
  UndoRedoManager,
};
