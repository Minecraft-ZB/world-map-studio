/**
 * World Map Studio — Modern Metropolis Morphology Module
 * (`src/generators/city/morphologies/modern.ts`)
 *
 * Composes Manhattan Central Park + reservoir macro cuts and bilateral
 * tree-allee avenues (`modernMacro.ts`) with three-subtype block zoning
 * (`manhattan_cliff`, `riverbend_cbd`, `cellular_squares`) and post-building
 * bare-park semantic patching (`modernBlocks.ts`).
 */

import { MORPHOLOGY_BREATHING_PROFILES } from '../cityConfigAndPalettes';
import { applyModernBlocks, applyModernPostBuildings } from './modernBlocks';
import { applyModernMacro } from './modernMacro';
import type { CityMorphologyModule } from './types';

export const MODERN_METROPOLIS_MODULE: CityMorphologyModule = {
  id: 'modern_metropolis',
  profile: MORPHOLOGY_BREATHING_PROFILES.modern_metropolis,
  postProcessMacro: applyModernMacro,
  postProcessBlocks: applyModernBlocks,
  postProcessBuildings: (ctx) => applyModernPostBuildings(ctx),
};
