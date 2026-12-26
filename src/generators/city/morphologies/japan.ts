/**
 * World Map Studio — Japanese Castletown Morphology Module
 * (`src/generators/city/morphologies/japan.ts`)
 *
 * Composes Edo spiral inner/outer moats, empty-center uchibori ring boulevard,
 * and defensive T-junction / gate clearances (`japanMacro.ts`) with the
 * `pine_forest_core` + `gravel_forecourt` empty center and reverse-density
 * daimyo → machiya zoning (`japanBlocks.ts`).
 */

import { MORPHOLOGY_BREATHING_PROFILES } from '../cityConfigAndPalettes';
import { applyJapanBlocks, applyJapanPostBuildings } from './japanBlocks';
import { applyJapanMacro } from './japanMacro';
import type { CityMorphologyModule } from './types';

export const JAPANESE_CASTLETOWN_MODULE: CityMorphologyModule = {
  id: 'japanese_castletown',
  profile: MORPHOLOGY_BREATHING_PROFILES.japanese_castletown,
  postProcessMacro: applyJapanMacro,
  postProcessBlocks: applyJapanBlocks,
  postProcessBuildings: applyJapanPostBuildings,
};
