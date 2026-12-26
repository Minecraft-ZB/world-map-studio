/**
 * World Map Studio — Settlement Street Generator Façade
 * (src/generators/settlementStreetGenerator.ts)
 *
 * Backward-compatible thin façade delegating runtime building synthesis
 * directly to standalone ./buildingSynthesizer.ts and full city generation
 * to ./organicCityEngine.ts.
 *
 * Pure TypeScript, zero React, zero DOM, zero Voronoi / Delaunator city blocks.
 */

export {
  getSettlementMetersPerUnit,
  synthesizeFineUrbanBuildings,
} from './buildingSynthesizer';
export {
  SETTLEMENT_STREET_GENERATOR_ID,
  SETTLEMENT_STREET_PLUGIN,
  generateSettlementStreetMap,
  resolveStreetStyle,
} from './organicCityEngine';
