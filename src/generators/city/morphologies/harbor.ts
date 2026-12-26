/**
 * World Map Studio — Crescent Harbor Morphology Module
 * (`src/generators/city/morphologies/harbor.ts`)
 *
 * Composes Georgian crescent seafront tree-allee avenues and coastal wetland
 * wing groves (`harborMacro.ts`, preserving Wave 6 harbor/road geometry) with
 * Bath crescent lawn macro-voids, symmetric acute-corner chamfers, and
 * zero-bare-courtyard harbor block semantics (`harborBlocks.ts`).
 */

import { MORPHOLOGY_BREATHING_PROFILES } from '../cityConfigAndPalettes';
import { applyHarborBlocks, applyHarborPostBuildings } from './harborBlocks';
import { applyHarborMacro } from './harborMacro';
import type { CityMorphologyModule } from './types';

export const CRESCENT_HARBOR_MODULE: CityMorphologyModule = {
  id: 'crescent_harbor',
  profile: MORPHOLOGY_BREATHING_PROFILES.crescent_harbor,
  postProcessMacro: applyHarborMacro,
  postProcessBlocks: applyHarborBlocks,
  postProcessBuildings: (ctx) => applyHarborPostBuildings(ctx),
};
