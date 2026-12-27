/**
 * World Map Studio — Haussmann Baroque Morphology Module
 * (`src/generators/city/morphologies/haussmann.ts`)
 *
 * Composes macro Étoile star-ring radial boulevards (`haussmannMacro.ts`)
 * with micro pan-coupé block chamfers, `bosquets` ceremonial green axes,
 * and deep `lightwell` courtyard semantics (`haussmannBlocks.ts`).
 */

import { MORPHOLOGY_BREATHING_PROFILES } from '../cityConfigAndPalettes';
import { applyHaussmannBlocks } from './haussmannBlocks';
import { applyHaussmannMacro } from './haussmannMacro';
import type { CityMorphologyModule } from './types';

export const HAUSSMANN_BAROQUE_MODULE: CityMorphologyModule = {
  id: 'haussmann_baroque',
  profile: MORPHOLOGY_BREATHING_PROFILES.haussmann_baroque,
  postProcessMacro: applyHaussmannMacro,
  postProcessBlocks: applyHaussmannBlocks,
};
