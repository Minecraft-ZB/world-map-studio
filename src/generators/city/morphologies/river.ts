/**
 * World Map Studio — River Metropolis Morphology Module (`src/generators/city/morphologies/river.ts`)
 *
 * Composes 19th-century Seine-inspired riverside avenue hierarchy (`riverMacro`)
 * and ceremonial `bosquets` green axes / pan coupé chamfers / lightwells (`riverBlocks`).
 */

import { MORPHOLOGY_BREATHING_PROFILES } from '../cityConfigAndPalettes';
import { applyRiverBlocks } from './riverBlocks';
import { applyRiverMacro } from './riverMacro';
import type { CityMorphologyModule } from './types';

export const RIVER_METROPOLIS_MODULE: CityMorphologyModule = {
  id: 'river_metropolis',
  profile: MORPHOLOGY_BREATHING_PROFILES.river_metropolis,
  postProcessMacro(ctx) {
    applyRiverMacro(ctx);
  },
  postProcessBlocks(ctx) {
    applyRiverBlocks(ctx);
  },
};
