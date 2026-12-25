/**
 * World Map Studio — Generic Large SillyTavern Worldbook Geo & City Indexer
 * (`src/adapters/worldbookGeoIndexer.ts`)
 *
 * Thin backward-compatible barrel re-exporting all worldbook indexing, city query,
 * landmark classification, geography sculpt planning, and prompt formatting APIs
 * from modular, acyclic files under `src/adapters/worldbook/`.
 *
 * 100% pure TypeScript — ZERO React, ZERO DOM, ZERO third-party dependencies.
 */

export {
  ALL_WORLDBOOK_BUCKETS,
  DEFAULT_CITY_QUERY_MAX_ENTRIES,
  MAX_CITY_AGGREGATED_CHARS,
  type WorldbookAnchorKind,
  type WorldbookCanvasScaleInfo,
  type WorldbookCategoryBucket,
  type WorldbookCityLandmarkHint,
  type WorldbookCityQueryResult,
  type WorldbookCityStreetHint,
  type WorldbookExtractedRoute,
  type WorldbookGeoIndex,
  type WorldbookGeographySculptPlan,
  type WorldbookIndexedEntry,
  type WorldbookMacroReliefCue,
  type WorldbookNormalizedAnchor,
  type WorldbookSpeedHint,
} from './worldbook/types';

export { indexWorldbookText } from './worldbook/entryParser';

export { stripCityMapSuffixes } from './worldbook/landmarkClassifier';

export { queryWorldbookForCity } from './worldbook/cityQueryEngine';

export { buildGeographySculptPlanFromWorldbook } from './worldbook/sculptPlanBuilder';

export { formatWorldbookContextForAiGeography } from './worldbook/promptFormatter';
