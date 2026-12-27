/**
 * World Map Studio — Canal Venice Morphology Module (`src/generators/city/morphologies/canal.ts`)
 *
 * Composes dual-mode macro canal waterfront tuning (`canalMacro`: Amsterdam
 * Golden Age tree-lined quays & Jiangnan watertown narrow stone towpaths)
 * with semantic courtyard blocks (`canalBlocks`: vibrant `binnentuinen`
 * private garden cores and Jiangnan `kitchen_garden` / `lightwell` parcels).
 */

import { MORPHOLOGY_BREATHING_PROFILES } from '../cityConfigAndPalettes';
import { applyCanalBlocks } from './canalBlocks';
import { applyCanalMacro } from './canalMacro';
import type { CityMorphologyModule } from './types';

export const CANAL_VENICE_MODULE: CityMorphologyModule = {
  id: 'canal_venice',
  profile: MORPHOLOGY_BREATHING_PROFILES.canal_venice,
  postProcessMacro: applyCanalMacro,
  postProcessBlocks: applyCanalBlocks,
};
