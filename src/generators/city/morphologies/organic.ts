/**
 * World Map Studio — Organic Medieval Morphology Module (`src/generators/city/morphologies/organic.ts`)
 *
 * Composes the `organic_medieval` macro ring-allee pass (`./organicMacro`) and
 * Tudor kitchen-garden / lightwell breathing-void pass (`./organicBlocks`) with
 * the canonical breathing profile from `cityConfigAndPalettes`.
 */

import { MORPHOLOGY_BREATHING_PROFILES } from '../cityConfigAndPalettes';
import { applyOrganicBlocks } from './organicBlocks';
import { applyOrganicMacro } from './organicMacro';
import type { CityMorphologyModule } from './types';

export const ORGANIC_MEDIEVAL_MODULE: CityMorphologyModule = {
  id: 'organic_medieval',
  profile: MORPHOLOGY_BREATHING_PROFILES.organic_medieval,
  postProcessMacro: applyOrganicMacro,
  postProcessBlocks: applyOrganicBlocks,
};
