/**
 * World Map Studio — Worldbook Geo & City Indexer Contracts, Constants & Leaf Utilities
 *
 * Pure TypeScript, zero DOM / React dependencies.
 */

import type { GeographySculptInput, PreferredRoadPair } from '../../engine';
import type {
  CityCompassHint,
  CityLandmarkCategory,
  CityLandmarkRingHint,
  CityMorphology,
  CityNamedStreetSpec,
  CityProsperityTier,
  CityScaleTier,
  CityUrbanZoneArchetype,
  CityWallRingCount,
  CityWaterFeatureMode,
  MapScaleConfig,
  MonumentalStreetStyle,
  RouteKind,
  SettlementCreateInput,
  Vec2,
} from '../../schema';

/* -------------------------------------------------------------------------- */
/* 1. Public Contract Types & Constants                                       */
/* -------------------------------------------------------------------------- */

export type WorldbookCategoryBucket =
  | 'terrain'
  | 'polities'
  | 'cities'
  | 'landmarks'
  | 'transport'
  | 'other';

export const ALL_WORLDBOOK_BUCKETS: readonly WorldbookCategoryBucket[] = [
  'terrain',
  'polities',
  'cities',
  'landmarks',
  'transport',
  'other',
];

export type WorldbookAnchorKind =
  | 'continent'
  | 'polity'
  | 'province'
  | 'capital'
  | 'city'
  | 'town'
  | 'village'
  | 'fortress'
  | 'port'
  | 'airport'
  | 'ruin'
  | 'landmark'
  | 'mountain'
  | 'plateau'
  | 'hill'
  | 'forest'
  | 'taiga'
  | 'tropical_forest'
  | 'desert'
  | 'wetland'
  | 'tundra'
  | 'snow'
  | 'farmland'
  | 'plains'
  | 'basin'
  | 'sea'
  | 'lake'
  | 'river'
  | 'island'
  | 'other';

export interface WorldbookIndexedEntry {
  uid: string;
  order: number;
  title: string;
  /** Cleaned entry title with leading `[分类]` / `Category:` tags stripped. */
  cleanTitle: string;
  keys: string[];
  secondaryKeys: string[];
  content: string;
  bucket: WorldbookCategoryBucket;
  /** Optional parent city or polity inferred from `<Parent>-<Child>` or `（属 <Parent>）`. */
  parentName?: string;
}

export interface WorldbookNormalizedAnchor {
  name: string;
  kind: WorldbookAnchorKind;
  rawCategory?: string;
  /** Normalized X coordinate in [0, 1] (0 = west edge, 1 = east edge). */
  nx: number;
  /** Normalized Y coordinate in [0, 1] (0 = north edge, 1 = south edge). */
  ny: number;
  parentName?: string;
  summary?: string;
  sourceEntryUid?: string;
}

export interface WorldbookExtractedRoute {
  fromName: string;
  toName: string;
  kind: RouteKind;
  distanceKm?: number;
  travelDays?: string;
  name?: string;
  summary?: string;
  sourceEntryUid?: string;
}

export interface WorldbookCanvasScaleInfo {
  pixelWidth?: number;
  pixelHeight?: number;
  kmPerPx?: number;
  spanWidthKm?: number;
  spanHeightKm?: number;
  rawNotes?: string[];
}

export interface WorldbookMacroReliefCue {
  westToEast?: number;
  northToSouth?: number;
  centerUplift?: number;
  coastalRing?: boolean;
  matchedCues: string[];
}

export interface WorldbookSpeedHint {
  mode: string;
  routeKind?: RouteKind;
  speedText: string;
  kmPerDay?: number;
}

export interface WorldbookCityLandmarkHint {
  name: string;
  category: CityLandmarkCategory;
  ringHint?: CityLandmarkRingHint;
  compassHint?: CityCompassHint;
  summary?: string;
  sourceEntryUid?: string;
}

export interface WorldbookCityStreetHint {
  name: string;
  kind?: CityNamedStreetSpec['kind'];
  style?: MonumentalStreetStyle;
  connectsFrom?: string;
  connectsTo?: string;
  widthMeters?: number;
  ringHint?: CityLandmarkRingHint;
  summary?: string;
  sourceEntryUid?: string;
}

export interface WorldbookCityQueryResult {
  cityName: string;
  matchedEntries: WorldbookIndexedEntry[];
  totalMatchedCount: number;
  /** Compact aggregated setting summary (up to ~12,000 chars) for `planCityBlueprintWithAi`. */
  aggregatedText: string;
  /** Structured plain-Chinese specification ready for 0-cost `parseCityBlueprintPrompt`. */
  promptForBlueprint: string;
  suggestedWallRings?: CityWallRingCount;
  suggestedWaterMode?: CityWaterFeatureMode;
  suggestedMorphology?: CityMorphology;
  suggestedCityScale?: CityScaleTier;
  suggestedProsperity?: CityProsperityTier;
  districts: string[];
  /** Optional mapping from each extracted district name to its urban zone archetype. */
  districtZones?: Record<string, CityUrbanZoneArchetype>;
  streets: string[];
  /** Rich structured street & monumental-bridge metadata aligned 1:1 with `streets`. */
  namedStreetHints?: WorldbookCityStreetHint[];
  landmarks: WorldbookCityLandmarkHint[];
}

export interface WorldbookGeoIndex {
  sourceName: string;
  sourceFormat: 'sillytavern-json' | 'json-array' | 'markdown' | 'plain-text';
  totalRawEntries: number;
  filteredOutCount: number;
  /** Count of active indexed entries (`entries.length`). */
  entryCount: number;
  entries: WorldbookIndexedEntry[];
  buckets: Record<WorldbookCategoryBucket, WorldbookIndexedEntry[]>;
  bucketCounts: Record<WorldbookCategoryBucket, number>;
  canvasScale?: WorldbookCanvasScaleInfo;
  anchors: WorldbookNormalizedAnchor[];
  routes: WorldbookExtractedRoute[];
  macroRelief: WorldbookMacroReliefCue;
  speedHints: WorldbookSpeedHint[];
  /** Deduplicated geographic place names suitable for AI Vision OCR hints. */
  knownPlaces: string[];
  /** Minor towns/villages/fortresses/outposts suitable for era rural settlement placement. */
  minorSettlementNames: string[];
  /** Parse & index execution time in milliseconds. */
  parseMs: number;
}

export interface WorldbookGeographySculptPlan {
  sculptInput: GeographySculptInput;
  settlementsToCreate: SettlementCreateInput[];
  realmsToCreate: Array<{ name: string; position: Vec2; summary?: string }>;
  preferredRoutePairs: PreferredRoadPair[];
  scaleConfig?: MapScaleConfig;
}

export const DEFAULT_CITY_QUERY_MAX_ENTRIES = 36;

export const MAX_CITY_AGGREGATED_CHARS = 12_000;

export const GENERIC_SECTION_STOPWORDS = new Set([
  '世界地形',
  '自然地理',
  '主要山脉',
  '主要河流',
  '主要海域',
  '海域',
  '山脉',
  '水系',
  '气候',
  '比例尺',
  '坐标系',
  '图例',
  '说明',
  '备注',
  '总览',
  '概览',
  '交通',
  '交通与方位',
  '路线',
  '速度参考',
  '航线',
  '世界地图',
  '地图总览',
  '坐标索引',
  '地理坐标',
]);

export const GENERIC_NON_PLACE_WORDS = new Set([
  '坐标',
  '锚点',
  '比例尺',
  '图例',
  '备注',
  '说明',
  '总览',
  '概览',
  '世界观',
  '背景',
  '目录',
  '索引',
  '位置',
  '方位',
  '方向',
  '距离',
  '速度',
  '路线',
  '航线',
  '时间',
  '气候',
  '地形',
  '参考',
  '示例',
  '格式',
  '总结',
  '系统',
  '规则',
]);

/* -------------------------------------------------------------------------- */
/* 6. Main Entrypoint: `indexWorldbookText` (< 80ms for 300–1,000+ entries)   */
/* -------------------------------------------------------------------------- */

export const SETTLEMENT_ANCHOR_KINDS = new Set<WorldbookAnchorKind>([
  'capital',
  'city',
  'town',
  'village',
  'fortress',
  'port',
  'airport',
  'ruin',
  'landmark',
]);

export const MINOR_SETTLEMENT_ANCHOR_KINDS = new Set<WorldbookAnchorKind>([
  'town',
  'village',
  'fortress',
  'ruin',
]);

/* -------------------------------------------------------------------------- */
/* 3. Small Pure Utilities                                                    */
/* -------------------------------------------------------------------------- */

export function nowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

export function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

export function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

export function round4(v: number): number {
  return Math.round(v * 10000) / 10000;
}

export function normalizeNameKey(name: string): string {
  return name.trim().toLowerCase().replace(/[\s·\-—_'"「」『』《》【】[\]()（）]+/g, '');
}

export function parseLocaleNumber(raw: string): number | undefined {
  const cleaned = raw.replace(/,/g, '').trim();
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : undefined;
}

export function stripParentheticalTags(raw: string): string {
  let current = raw;
  for (let i = 0; i < 4; i += 1) {
    const next = current
      .replace(/[（(][^()（）]{0,120}[）)]/g, '')
      .replace(/[[【][^[\]【】]{0,120}[\]】]/g, '');
    if (next === current) break;
    current = next;
  }
  return current.trim();
}
