/**
 * World Map Studio — City Morphology Registry (`src/generators/city/morphologies/index.ts`)
 *
 * Central zero-cycle registry mapping all 9 CityMorphology IDs to their
 * breathing profiles and optional Phase 1–3 macro/block/building hooks.
 */

import {
  ALL_CITY_MORPHOLOGIES,
  type CityMorphology,
} from '../../../schema/engine-contract';
import { CANAL_VENICE_MODULE } from './canal';
import { CRESCENT_HARBOR_MODULE } from './harbor';
import { HAUSSMANN_BAROQUE_MODULE } from './haussmann';
import { IMPERIAL_GRID_MODULE } from './imperial';
import { JAPANESE_CASTLETOWN_MODULE } from './japan';
import { MODERN_METROPOLIS_MODULE } from './modern';
import { ORGANIC_MEDIEVAL_MODULE } from './organic';
import { RIVER_METROPOLIS_MODULE } from './river';
import { SOVIET_MIKRORAYON_MODULE } from './soviet';
import type { CityMorphologyModule } from './types';

export type {
  CityMorphologyModule,
  MorphologyHookContext,
} from './types';

export const MORPHOLOGY_MODULES: Readonly<Record<CityMorphology, CityMorphologyModule>> = {
  organic_medieval: ORGANIC_MEDIEVAL_MODULE,
  imperial_grid: IMPERIAL_GRID_MODULE,
  river_metropolis: RIVER_METROPOLIS_MODULE,
  crescent_harbor: CRESCENT_HARBOR_MODULE,
  canal_venice: CANAL_VENICE_MODULE,
  haussmann_baroque: HAUSSMANN_BAROQUE_MODULE,
  japanese_castletown: JAPANESE_CASTLETOWN_MODULE,
  soviet_mikrorayon: SOVIET_MIKRORAYON_MODULE,
  modern_metropolis: MODERN_METROPOLIS_MODULE,
};

export function getMorphologyModule(id: CityMorphology): CityMorphologyModule {
  return MORPHOLOGY_MODULES[id] ?? MORPHOLOGY_MODULES.organic_medieval;
}

export function listRegisteredMorphologies(): readonly CityMorphology[] {
  return ALL_CITY_MORPHOLOGIES;
}
