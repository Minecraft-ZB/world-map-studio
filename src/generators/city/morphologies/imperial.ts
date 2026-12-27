/**
 * World Map Studio — Imperial Grid Morphology Module
 * (`src/generators/city/morphologies/imperial.ts`)
 *
 * Composes 1750 Beijing Three-Seas linked lake chain & imperial tree-allee
 * avenues (`imperialMacro.ts`) with lakeside park protection, temple/prince
 * garden macro-voids, and zero-bare-courtyard ward semantics (`imperialBlocks.ts`).
 */

import { MORPHOLOGY_BREATHING_PROFILES } from '../cityConfigAndPalettes';
import { applyImperialBlocks, applyImperialPostBuildings } from './imperialBlocks';
import { applyImperialMacro } from './imperialMacro';
import type { CityMorphologyModule } from './types';

export const IMPERIAL_GRID_MODULE: CityMorphologyModule = {
  id: 'imperial_grid',
  profile: MORPHOLOGY_BREATHING_PROFILES.imperial_grid,
  postProcessMacro: applyImperialMacro,
  postProcessBlocks: applyImperialBlocks,
  postProcessBuildings: (ctx) => applyImperialPostBuildings(ctx),
};
