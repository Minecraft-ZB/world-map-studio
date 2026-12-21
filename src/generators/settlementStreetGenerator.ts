/**
 * World Map Studio — Settlement Street Generator Façade
 * (`src/generators/settlementStreetGenerator.ts`)
 *
 * Backward-compatible thin façade delegating directly to the clean-sheet
 * Phase 12 Organic City Engine (`./organicCityEngine.ts`).
 *
 * Pure TypeScript, zero React, zero DOM, zero Voronoi / Delaunator city blocks.
 */

export {
  SETTLEMENT_STREET_GENERATOR_ID,
  SETTLEMENT_STREET_PLUGIN,
  generateSettlementStreetMap,
  getSettlementMetersPerUnit,
  resolveStreetStyle,
  synthesizeFineUrbanBuildings,
} from './organicCityEngine';
