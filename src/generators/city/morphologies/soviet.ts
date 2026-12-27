/**
 * World Map Studio — Soviet Mikrorayon Morphology Module
 * (`src/generators/city/morphologies/soviet.ts`)
 *
 * Composes 1970s Väike-Õismäe circular ring boulevard, pedestrianized central
 * pond, and conifer shelter belt (`sovietMacro.ts`) with inverted pedestrian
 * core park, brick-red athletic field, low-rise school core, and sunny panelki
 * park superblocks (`sovietBlocks.ts`).
 */

import { MORPHOLOGY_BREATHING_PROFILES } from '../cityConfigAndPalettes';
import { applySovietBlocks, applySovietPostBuildings } from './sovietBlocks';
import { applySovietMacro } from './sovietMacro';
import type { CityMorphologyModule } from './types';

export const SOVIET_MIKRORAYON_MODULE: CityMorphologyModule = {
  id: 'soviet_mikrorayon',
  profile: MORPHOLOGY_BREATHING_PROFILES.soviet_mikrorayon,
  postProcessMacro: applySovietMacro,
  postProcessBlocks: applySovietBlocks,
  postProcessBuildings: (ctx) => applySovietPostBuildings(ctx),
};
