/**
 * World Map Studio — Phase 12 Organic City Engine (`src/generators/organicCityEngine.ts`)
 *
 * Clean-sheet, pure TypeScript urban cartography generator barrel re-export.
 * Modular implementation lives under `src/generators/city/*`.
 * - ZERO React, ZERO DOM, ZERO browser globals.
 * - ZERO Voronoi / Delaunator city block generation.
 * - Strictly 100% generic open-source procedural cartography.
 */

export {
  SETTLEMENT_STREET_GENERATOR_ID,
  getSettlementMetersPerUnit,
  resolveStreetStyle,
} from './city/shared';
export {
  SETTLEMENT_STREET_PLUGIN,
  generateSettlementStreetMap,
} from './city/orchestrator';
export { synthesizeFineUrbanBuildings } from './city/fineBuildingSynthesizer';
