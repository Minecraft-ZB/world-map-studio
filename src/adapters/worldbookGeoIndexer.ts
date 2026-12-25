/**
 * World Map Studio — Generic Large SillyTavern Worldbook Geo & City Indexer
 * (`src/adapters/worldbookGeoIndexer.ts`)
 *
 * 100% pure TypeScript — ZERO React, ZERO DOM, ZERO third-party dependencies.
 * 100% generic structural & semantic parsing (no hardcoded private works, names, or paths).
 *
 * Capabilities:
 *  - `indexWorldbookText`                   : Parses SillyTavern `.json` (dict/array/character_book)
 *                                             and `.md`/`.txt` worldbooks in < 80ms for 300–1,000+ entries,
 *                                             auto-filtering disabled & system/prompt/regex/UI entries,
 *                                             classifying into 5 generic buckets, and extracting canvas scale,
 *                                             normalized `(nx, ny)` coordinate anchors, macro relief cues,
 *                                             intercity route tables, and travel speed hints.
 *  - `queryWorldbookForCity`                : Deep per-city aggregation (default up to 36 entries / ~12,000 chars)
 *                                             extracting concentric wall rings, water features, districts,
 *                                             named streets, and categorized landmark hints for both 0-cost
 *                                             `parseCityBlueprintPrompt` and `planCityBlueprintWithAi`.
 *  - `buildGeographySculptPlanFromWorldbook`: Maps extracted normalized anchors, macro relief, rivers/lakes,
 *                                             scale, settlements, realms, and preferred route pairs into a
 *                                             ready-to-apply `GeographySculptInput` plan.
 *  - `formatWorldbookContextForAiGeography` : Compact natural-geography context digest for Vision AI.
 */

import type {
  GeographySculptInput,
  GeographySculptMacroSlope,
  PreferredRoadPair,
  SculptBiomeZone,
  SculptElevationAnchor,
} from '../engine';
import {
  extractCompassHint,
  extractPopulationCount,
  inferUrbanZoneArchetype,
  maskNegatedClauses,
  parseChineseNumeral,
  smartTruncateLandmarkName,
  stripPeripheralCityReferences,
} from '../generators/cityBlueprintParser';
import type {
  BBox,
  BiomeId,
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
  SettlementKind,
  Vec2,
} from '../schema';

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

/* -------------------------------------------------------------------------- */
/* 2. Precompiled Generic Patterns & Dictionaries (Zero Private Content)      */
/* -------------------------------------------------------------------------- */

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const SYSTEM_TITLE_PREFIX_RE =
  /^\s*[[【(（]\s*(?:系统|规则|指令|提示词|提示|状态栏|属性栏|变量|前端|美化|正则|脚本|模板|预设|更新日志|作者说明|注意事项|写作规则|输出格式|思维链|角色卡说明|mvu|ooc|system|rules?|prompt|regex|script|ui|hud|status|meta|config|template|changelog)\b[^\]】)）]*[\]】)）]/i;

const SYSTEM_TITLE_KEYWORD_RE =
  /(?:状态栏|属性栏|任务栏|状态面板|提示词|写作规则|写作要求|输出格式|输出规则|格式说明|格式要求|规则说明|注意事项|作者说明|更新日志|思维链|防抢话|系统提示|系统设定|系统指令|系统规则|变量模板|变量更新|前端美化|正则脚本|美化代码|界面代码|样式表|\bmvu\b|\booc\b|\bcot\b|\bregex\b|\bsystem\s*prompt\b|\bstatus\s*bar\b|\bchangelog\b)/i;

const CODE_OR_RULE_CONTENT_RE =
  /(?:<!doctype\s+html|<style\b|<script\b|<div\s+class=|_\.set\(|UpdateVariable|stat_data|\{\{setvar::|\{\{getvar::|@keyframes\s)/i;

const GEO_CONTENT_SIGNAL_RE =
  /(?:大陆|山脉|高原|平原|森林|沙漠|沼泽|海域|海洋|河流|湖泊|王国|帝国|联邦|共和国|行省|城市|王都|首都|港口|要塞|街区|地标|城墙|航线|商路|坐标|海拔|公里|\bkm\b|terrain|polity|city|landmark|transport|mountain|river|kingdom|empire)/i;

const EXPLICIT_PREFIX_RE =
  /^\s*(?:[[【(（]\s*([^\]】)）]{1,24})\s*[\]】)）]\s*[:：\-—·]?\s*|([A-Za-z\u4e00-\u9fff]{2,18})\s*[:：]\s+)/;

const BUCKET_PREFIX_RULES: ReadonlyArray<{
  bucket: WorldbookCategoryBucket;
  pattern: RegExp;
}> = [
  {
    bucket: 'terrain',
    pattern:
      /^(?:世界地形|自然地形|自然地理|地形地貌|地形|地理|地貌|山川|水系|海域|气候|大陆|地图总览|世界地图|总图|坐标索引|地形总览|自然环境|terrain|geography|topography|climate|continent|world\s*map|nature)$/i,
  },
  {
    bucket: 'polities',
    pattern:
      /^(?:国家与地区|国家与势力|政权与势力|国家|政权|势力|地区|区域|王国|帝国|联邦|共和国|公国|城邦|行省|州郡|领地|阵营|政治|国度|polity|polities|nation|nations|realm|realms|faction|factions|kingdom|empire|region|regions|province|provinces)$/i,
  },
  {
    bucket: 'cities',
    pattern:
      /^(?:城市与街区|城市与城镇|城镇与聚落|城市|城镇|都城|王都|帝都|首都|街区|城区|市区|聚落|村镇|港口|要塞|city|cities|town|towns|settlement|settlements|district|districts|urban|capital|capitals)$/i,
  },
  {
    bucket: 'landmarks',
    pattern:
      /^(?:建筑与地标|地标与建筑|建筑|地标|景点|遗迹|场所|设施|名胜|机构|公会|学院|神殿|王宫|城堡|酒馆|旅店|landmark|landmarks|building|buildings|location|locations|poi|site|sites|monument|monuments|ruin|ruins)$/i,
  },
  {
    bucket: 'transport',
    pattern:
      /^(?:交通与方位|交通与路线|交通|路线|航线|商路|路网|里程|距离|方位|铁路|运河|旅行|行军|速度|航运|transport|transportation|route|routes|travel|transit|logistics|distance|corridor|navigation)$/i,
  },
];

const BUCKET_SEMANTIC_RULES: ReadonlyArray<{
  bucket: Exclude<WorldbookCategoryBucket, 'other'>;
  regex: RegExp;
}> = [
  {
    bucket: 'transport',
    regex:
      /(?:↔|->|→|⇄|里程|航线|商路|官道|铁路|干线|日行程|天行程|航程|驿道|交通网|通行时间|速度参考|km\/[天日h]|公里\/[天日]|transport|route|travel\s*time|maritime|overland)/gi,
  },
  {
    bucket: 'cities',
    regex:
      /(?:街区|外城|内城|外环|中环|内环|宫城|城墙|城门|市集|商业区|居民区|贫民窟|贵族区|港区|城市布局|城区|城郭|大道|广场|主街|city|district|ward|quarter|wall\s*ring|boulevard)/gi,
  },
  {
    bucket: 'landmarks',
    regex:
      /(?:大厅|高塔|宫殿|教堂|圣殿|神庙|学院|图书馆|档案馆|公会|酒馆|旅店|客栈|工坊|铁匠铺|黑市|兵营|卫戍|医馆|医院|车站|空港|遗迹|地标|纪念碑|坐落于|位于.*区|landmark|tower|palace|cathedral|guild|tavern|inn|academy|ruin)/gi,
  },
  {
    bucket: 'polities',
    regex:
      /(?:王国|帝国|共和国|联邦|公国|城邦|政权|疆域|边境|国境|行省|州郡|自治领|统治|政体|议会|王室|皇室|首都为|领土|外交|军制|kingdom|empire|republic|federation|realm|polity|province|border)/gi,
  },
  {
    bucket: 'terrain',
    regex:
      /(?:山脉|高原|平原|盆地|沙漠|戈壁|森林|雨林|针叶林|沼泽|湿地|冻土|苔原|冰原|雪山|大河|流域|湖泊|海峡|海湾|大洋|群岛|半岛|西高东低|东高西低|北高南低|南高北低|海拔|地势|洋流|季风|mountain|plateau|forest|desert|swamp|river|ocean|elevation)/gi,
  },
];

const PIXEL_DIM_RE =
  /(?:画布|尺寸|分辨率|底图|原图|地图|图片|canvas|size|resolution|image)?[^\n\d]{0,14}(\d{3,5})\s*[×xX*]\s*(\d{3,5})\s*(像素|px|pixels?)?/i;
const KM_PER_PX_RE =
  /(\d+(?:[.,]\d+)?)\s*(?:km|公里|千米)\s*[/／每]\s*(?:像素|px|pixel)/i;
const PX_TO_KM_RE =
  /1\s*(?:像素|px|pixel)\s*[=≈约:]\s*(\d+(?:[.,]\d+)?)\s*(?:km|公里|千米)/i;
const SPAN_WIDTH_KM_RE =
  /(?:东西跨度|东西宽|东西长|东西向|横向跨度|全图宽|地图宽|总宽|e-w\s*span|width)[^\n\d]{0,14}([\d,]+(?:\.\d+)?)\s*(?:km|公里|千米)/i;
const SPAN_HEIGHT_KM_RE =
  /(?:南北跨度|南北高|南北长|南北向|纵向跨度|全图高|地图高|总高|n-s\s*span|height)[^\n\d]{0,14}([\d,]+(?:\.\d+)?)\s*(?:km|公里|千米)/i;

const COORD_PAIR_RE =
  /[（(]\s*(0(?:\.\d+)?|1(?:\.0+)?)\s*[,，]\s*(0(?:\.\d+)?|1(?:\.0+)?)\s*[）)]|\bx\s*[=:]\s*(0(?:\.\d+)?|1(?:\.0+)?)\s*[,，;\s]+\s*y\s*[=:]\s*(0(?:\.\d+)?|1(?:\.0+)?)/i;

const SECTION_ANCHOR_HEADING_RE =
  /^(?:[-*•·]\s*|#{1,6}\s*)?([^\s:：()（）[\]【】]{2,26})\s*[（(]\s*(?:共\s*)?\d+\s*(?:处|个|项)?\s*(?:坐标|锚点|点位|地标|地点)[^()（）]*[）)]\s*[:：]?\s*$/;

const ROUTE_ARROW_RE = /\s*(?:↔|<->|⇄|⇌|→|->|←|<-)\s*/;
const DISTANCE_KM_RE = /([\d,]+(?:\.\d+)?)\s*(?:km|公里|千米)/i;
const TRAVEL_DAYS_RE =
  /(\d+(?:\.\d+)?(?:\s*[-~～至到]\s*\d+(?:\.\d+)?)?\s*(?:天|日|小时|周|月|days?|hours?))/i;
const SPEED_HINT_RE =
  /(\d+(?:\.\d+)?(?:\s*[-~～至到]\s*\d+(?:\.\d+)?)?)\s*(?:km|公里|千米)\s*[/／每]\s*(天|日|小时|时|h|day|hour)/i;

const GENERIC_SECTION_STOPWORDS = new Set([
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

const GENERIC_NON_PLACE_WORDS = new Set([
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

/**
 * Trailing head-noun rules checked FIRST on landmark names so compound names such as
 * `"帝国皇家奥术炼金术师协会中央秘银大图书馆"` classify strictly by their facility head noun
 * (`library`) rather than an earlier institutional modifier (`炼金` -> `alchemy_guild`).
 */
const LANDMARK_HEAD_SUFFIX_RULES: ReadonlyArray<{
  category: CityLandmarkCategory;
  re: RegExp;
}> = [
  {
    category: 'library',
    re: /(?:大图书馆|图书馆|档案馆|藏书阁|藏书楼|藏书馆|文献馆|书院|文库|博物院|博物馆|\blibrary|\barchive|\bmuseum)$/i,
  },
  {
    category: 'alchemy_guild',
    re: /(?:炼金术师公会|炼金师公会|炼金术公会|炼金公会|炼金工坊|炼金坊|炼金行|炼金塔|魔药工坊|药剂公会|秘药坊|秘药所|蒸馏塔|\balchemy\s*guild|\balchemist)$/i,
  },
  {
    category: 'adventurer_guild',
    re: /(?:冒险者公会|冒险家公会|冒险公会|佣兵公会|猎手公会|委托大厅|冒险大厅|冒险者行会|\badventurer\s*guild)$/i,
  },
  {
    category: 'black_market',
    re: /(?:黑市|暗市|地下市场|地下交易所|盗贼公会|刺客公会|暗影帮|地下帮|\bblack\s*market)$/i,
  },
  {
    category: 'palace',
    re: /(?:大议会厅|议会大厅|议会厅|市政大厅|市政厅|议政厅|议政宫|议政殿|总督府|总督宫|城主府|元老院|紫宸殿|太极殿|金銮殿|王宫|皇宫|帝宫|宫殿|大殿|正殿|王堡|内堡|主堡|城堡|\bpalace|\bcitadel|\bcastle|\bcapitol)$/i,
  },
  {
    category: 'cathedral',
    re: /(?:大教堂|大神殿|大圣堂|修道院|礼拜堂|圣殿|神殿|神庙|教堂|祭坛|圣堂|清真寺|寺院|\bcathedral|\btemple|\bshrine|\babbey)$/i,
  },
  {
    category: 'academy',
    re: /(?:魔法学院|奥术学院|蒸汽学院|皇家学院|学院|大学|学宫|法师塔|魔导塔|观星塔|星象塔|研究院|研究所|讲堂|学府|\bacademy|\buniversity|\bcollege|\bmage\s*tower)$/i,
  },
  {
    category: 'harbor',
    re: /(?:海港码头|港湾码头|货运码头|货栈码头|总码头|总港|码头|海港|港湾|船坞|造船厂|港务局|泊位|灯塔|渡口|\bharbor|\bharbour|\bdock|\bwharf|\bport)$/i,
  },
  {
    category: 'station',
    re: /(?:火车总站|铁路总站|火车站|列车站|蒸汽车站|枢纽站|轨道站|飞艇港|飞艇站|飞艇空港|航站楼|空港|车站|站台|机场|\bstation|\bterminal|\bairship)$/i,
  },
  {
    category: 'market',
    re: /(?:总商会|大商会|商会|大集市|大市场|大商市|集市|市场|市集|交易所|商馆|拍卖行|钱庄|银行|货栈|商行|百货行|\bmarket|\bbazaar|\bexchange|\bguildhall|\bbank)$/i,
  },
  {
    category: 'smith',
    re: /(?:铁匠铺|铁匠坊|锻造坊|锻造所|锻造厂|铁工坊|齿轮工坊|机械工坊|蒸汽工坊|工坊|熔炉|铸造厂|兵刃铺|武器店|护甲店|机械厂|工厂|车间|\bsmith|\bforge|\bfoundry|\bworkshop)$/i,
  },
  {
    category: 'inn',
    re: /(?:大客栈|大旅店|大饭店|旅店|客栈|旅馆|旅社|驿站|驿馆|宿驿|饭店|宾馆|\binn|\bhostel|\bhotel)$/i,
  },
  {
    category: 'tavern',
    re: /(?:老酒馆|酒馆|酒吧|酒肆|酒楼|酒家|茶馆|茶楼|酒坊|\btavern|\bpub|\bbar)$/i,
  },
  {
    category: 'guardhouse',
    re: /(?:卫戍营|卫戍所|卫兵所|城防营|守备营|警备所|治安所|巡检署|大兵营|兵营|军营|卫所|警局|瞭望哨|瞭望塔|哨塔|岗哨|监狱|地牢|\bbarracks|\bguardhouse|\bprison|\bgarrison)$/i,
  },
  {
    category: 'hospital',
    re: /(?:圣疗医院署|太医院署|医院署|医馆|医院|救济院|诊疗所|诊所|药堂|药铺|圣疗院|医署|\bhospital|\bclinic|\binfirmary)$/i,
  },
];

const LANDMARK_CATEGORY_RULES: ReadonlyArray<{
  category: CityLandmarkCategory;
  re: RegExp;
}> = [
  { category: 'alchemy_guild', re: /炼金|魔药|药剂|蒸馏|秘药|alchem/i },
  { category: 'adventurer_guild', re: /冒险者|冒险公会|佣兵公会|赏金|委托大厅|猎手公会|adventurer/i },
  { category: 'black_market', re: /黑市|暗市|地下交易|暗巷|盗贼公会|刺客|走私|帮派|地下帮|black\s*market/i },
  { category: 'palace', re: /王宫|皇宫|帝宫|宫殿|大殿|议政|总督府|市政厅|议会厅|元老院|城主府|王堡|城堡|主堡|紫宸|太极殿|palace|citadel|castle|capitol/i },
  { category: 'cathedral', re: /圣殿|神殿|神庙|教堂|大教堂|修道院|祭坛|礼拜堂|圣堂|清真寺|寺院|cathedral|temple|shrine|abbey/i },
  { category: 'academy', re: /学院|大学|学宫|法师塔|魔导塔|观星塔|研究院|研究所|讲堂|学府|academy|university|college|mage\s*tower/i },
  { category: 'library', re: /图书馆|档案馆|藏书|文献馆|书院|文库|博物|library|archive|museum/i },
  { category: 'harbor', re: /码头|海港|港湾|船坞|造船|港务|泊位|栈桥|灯塔|渡口|harbor|harbour|dock|wharf|port/i },
  { category: 'station', re: /车站|火车站|列车站|空港|飞艇|枢纽站|站台|轨道站|机场|station|terminal|airship/i },
  { category: 'market', re: /商会|集市|市场|市集|交易所|商馆|拍卖行|钱庄|银行|货栈|商行|百货|market|bazaar|exchange|guildhall|bank/i },
  { category: 'smith', re: /铁匠|锻造|工坊|熔炉|铸造|兵刃|武器店|护甲|机械厂|工厂|车间|smith|forge|foundry|workshop/i },
  { category: 'inn', re: /旅店|客栈|旅馆|旅社|驿站|宿驿|饭店|宾馆|inn|hostel|hotel/i },
  { category: 'tavern', re: /酒馆|酒吧|酒肆|酒楼|酒家|茶馆|茶楼|酒坊|tavern|pub|bar/i },
  { category: 'guardhouse', re: /卫戍|兵营|军营|城防|守备|警备|治安|警局|哨塔|监狱|地牢|要塞|城门|barracks|guard|prison|garrison/i },
  { category: 'hospital', re: /医馆|医院|救济院|诊疗所|诊所|药堂|药铺|圣疗|医署|hospital|clinic|infirmary/i },
];

const LINEAR_WONDER_SUFFIX_RE =
  /(?:拱桥|大桥|长桥|天桥|虹桥|浮桥|栈桥|高架桥|栈道|天廊|空中长廊|长廊|回廊|运河|水渠|奇观大道|大道|御道|大街|长街|大路)$/;

const SETTLEMENT_SUFFIX_RE = /(?:城|镇|村|港|堡)$/;

const STREET_NAME_EXTRACT_RE =
  /([^\s，,。、；;！？!?：:()（）[\]【】「」『』“”"'`与和及的在为是有从到至经过沿穿跨通\-—–·/／|｜]{2,14}(?:空中长廊|奇观大道|高架桥|拱桥|大桥|长桥|天桥|虹桥|浮桥|栈桥|栈道|天廊|长廊|回廊|运河|水渠|大道|御道|大街|长街|大路|御街|商道|商街|主街|街|巷|胡同|步道|环路|运河岸))/g;

const STREET_NOISE_RE =
  /^(?:这条|一条|那条|主要|中心|繁华|古老|宽阔|狭窄|周边|附近|两侧|沿途|南北|东西|各条|所有|整个|整条|商业|居民|内部|外部|城内|城中|城外|主干|普通|环城)/;

const STREET_GENERIC_ONLY_RE =
  /^(?:主干大道|主干道|主街|大街|大道|长街|大路|御道|小巷|暗巷|商业街|居民街|石板街|青石街|街道|巷道|胡同|步道|环路|长廊|回廊|天廊|空中长廊|奇观大道|拱桥|大桥|长桥|天桥|虹桥|浮桥|栈桥|高架桥|栈道|运河|水渠)$/;

const STREET_LEADING_VERB_RE =
  /^(?:穿过|沿着|沿|位于|坐落于|通往|直通|连接|连通|贯穿|横贯|纵贯|进入|驶入|名为|称作|叫做|称为|包括|设有|建有|拥有|开辟|修建|直抵|前往|紧邻|毗邻|靠近|跨过|面向|北起|南至|东起|西至|从|由|在|经|过|到|至|与|和|及|以及|还有|如|像|呈|为|是)/;

const CITY_MAP_SUFFIX_RE =
  /[\s\-—–·_:：/／]*(?:内部详图|街道详图|室内详图|城池详图|城市详图|区域详图|建筑详图|室内平面图|内部平面图|城池平面图|城市平面图|街道平面图|建筑平面图|室内平面|平面图|街道图|城池图|城市图|内部图|俯视图|布局图|缩略图|详图|地图|城图|总图|全图|street\s*map|city\s*map|floor\s*plan|detail\s*map|interior\s*map|map)$/i;

const CITY_QUERY_NOISE_TITLE_RE =
  /(?:(?:各国|多国|列国|诸国|大陆|全大陆|世界|全境|全球|跨国|各地|全洲|各大国|主要国家|各城)[^\n]{0,18}(?:建筑风格|建筑特色|建筑特点|建筑形制|风格|建筑|总览|概览|概况|对比|对照|汇总|汇编|一览|排名|排行|物价|房价|房产|地价|价格|租金|经济|货币|物产|人口|军力|文化|风俗|民俗|气候|地形|势力|城市))|(?:(?:通用|常见|典型)(?:建筑风格|建筑形制|物价|房价|房产|地价|租金))|(?:建筑风格|风格对比|风格对照|对比表?|对照表?|汇总表?|汇编|总览表|一览表|名录表|房产价格|房价表?|地价表?|物价表?|物价参考|价格表|价目表|收费标准|消费水平|居住成本|生活成本|房产与租金|住房与物价|货币换算|货币体系|度量衡|规则|目录|索引|年表|编年史|大事记|时间线|统计表?|里程表|速度参考|参考表|设定集|百科|词典|总目|glossary|compendium|comparison|price\s*list|directory|chronology|statistics)/i;

const POLITY_SEGMENT_SUFFIX_RE =
  /(?:帝国|王国|共和国|联邦|公国|圣国|教国|汗国|酋长国|联合体|同盟|联盟|城邦|国|行省|自治领|直辖区|省|州|郡|领|大区)$/;

const CITY_SEGMENT_SUFFIX_RE =
  /(?:王都|帝都|首都|国都|皇都|都城|皇城|大城|重镇|首府|城|市|都|港|镇)$/;

const DISTRICT_SEGMENT_SUFFIX_RE =
  /(?:外城|内城|中城|宫城|皇城|外郭|内郭|外环|中环|内环|核心环|城区|市区|街区|片区|区域|区|环|坊|段|带|层|地标|建筑|场所|设施|街道|道路|主街|分支|概述)$/;

const GENERIC_RING_INDEX_SEG_RE =
  /^(?:第?[一二三四五六七八九十\d]+[环层区段]|(?:东|西|南|北|中|上|下|内|外|核心|旧|新|老)[环城区坊])$/;

const TRAILING_META_SEGMENT_RE =
  /^(?:总览|概览|概要|简介|介绍|详情|设定|说明|背景|历史|结构|布局|内部|外观|功能|资料|档案|概述)$/;

const GENERIC_CITY_PREFIX_OR_EPITHET_RE =
  /^(?:皇都|王都|帝都|首都|国都|首府|主城|圣城|圣都|都城|皇城|王城|港城|名城|古城|要塞|重镇|大城|都市|城市|帝国首都|帝国皇都|帝国帝都|王国首都|王国王都|联邦首都|圣国圣都|教国圣都|首都圈)$/;

const GLUED_POLITY_PREFIX_RE =
  /^([\u4e00-\u9fff]{2,6}(?:帝国|王国|共和国|联邦|公国|圣国|教国|汗国|国))/;

const GLUED_CITY_PREFIX_RE =
  /^([\u4e00-\u9fff]{2,5}(?:王都|帝都|首都|国都|皇城|王城|圣城|大城))/;

const GLUED_DISTRICT_PREFIX_RE =
  /^(?:外城|内城|中城|宫城|外郭|内郭|外环|中环|内环|东城区|西城区|南城区|北城区|中城区|老城区|新城区|商业区|贵族区|平民区|港口区|学院区|圣殿区|工坊区|[\u4e00-\u9fff]{1,3}城区|[\u4e00-\u9fff]{1,2}环区?)/;

const SECTION_OVERVIEW_HEADING_RE =
  /(?:地理分化|城市地理|特色建筑|地理概览|建筑概览|建筑总览|风貌概览|城市风貌|空间结构|分区概览|城市分区|城市结构|区域划分|建筑列表|地标列表|设定汇总|设定总览|总览|概览|导览|目录|汇总)$/;

const NON_PHYSICAL_FEATURE_NAME_RE =
  /(?:历史|沿革|政治|政体|制度|体制|法律|律法|治安制度|军制|兵制|城防体系|城防部署|城防概况|经济|税收|赋税|财政|物价|房价|房产|租金|货币|气候|天气|季节|人口|阶层|种族|民族|文化|风俗|民俗|习俗|节庆|节日|饮食|服饰|语言|文字|宗教信仰|信仰|派系|势力|外交|关系|人物|角色|名人|交通概况|交通网络|交通体系|路线|航线|商路|里程|建筑风格|建筑特色|建筑特点|建筑形制|城市规划|城市格局|地理分化|城市地理|特色建筑|地理概览|建筑概览|建筑总览|风貌概览|城市风貌|空间结构|分区概览|城市分区|城市结构|区域划分|建筑列表|地标列表|设定汇总|设定总览|格局|布局|结构|全貌|概况|总览|概览|导览|概要|简介|介绍|设定|背景|说明|对比|对照|汇总|汇编|统计|年表|目录|索引|规则|指南|攻略|参考)/i;

/* -------------------------------------------------------------------------- */
/* 3. Small Pure Utilities                                                    */
/* -------------------------------------------------------------------------- */

function nowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function round4(v: number): number {
  return Math.round(v * 10000) / 10000;
}

function normalizeNameKey(name: string): string {
  return name.trim().toLowerCase().replace(/[\s·\-—_'"「」『』《》【】[\]()（）]+/g, '');
}

function parseLocaleNumber(raw: string): number | undefined {
  const cleaned = raw.replace(/,/g, '').trim();
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : undefined;
}

function stripParentheticalTags(raw: string): string {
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

/**
 * Recursively strips trailing map/plan suffixes (e.g. `内部详图`, `街道详图`, `街道图`,
 * `城池图`, `平面图`, `内部图`, `详图`, `地图`, `城图`, `室内详图`, `室内平面`, `总图`)
 * and parenthetical tags so child map titles like `"星辉王都内部详图"` resolve cleanly to `"星辉王都"`.
 */
export function stripCityMapSuffixes(rawName: string): string {
  if (typeof rawName !== 'string') return '';
  let current = rawName.trim();
  if (!current) return '';

  for (let iter = 0; iter < 8; iter += 1) {
    const prev = current;
    const withoutParens = stripParentheticalTags(current)
      .replace(/^[\s\-—–·_:：/／]+|[\s\-—–·_:：/／]+$/g, '')
      .trim();
    if (withoutParens.length >= 2) {
      current = withoutParens;
    }

    const match = CITY_MAP_SUFFIX_RE.exec(current);
    if (match) {
      const candidate = current
        .slice(0, match.index)
        .replace(/[\s\-—–·_:：/／]+$/g, '')
        .trim();
      if (candidate.length >= 2) {
        current = candidate;
      }
    }

    if (current === prev) break;
  }

  return current;
}

function isCityNoiseTitle(title: string, cleanTitle?: string): boolean {
  if (title && CITY_QUERY_NOISE_TITLE_RE.test(title)) return true;
  if (cleanTitle && CITY_QUERY_NOISE_TITLE_RE.test(cleanTitle)) return true;
  return false;
}

function normalizeKeysField(val: unknown): string[] {
  const out: string[] = [];
  const pushToken = (tok: string) => {
    const trimmed = tok.trim();
    if (!trimmed) return;
    if (/^\/.+\/[gimsuy]*$/.test(trimmed)) return;
    out.push(trimmed);
  };
  if (typeof val === 'string') {
    for (const part of val.split(/[\r\n,，、;；|]+/)) {
      pushToken(part);
    }
  } else if (Array.isArray(val)) {
    for (const item of val) {
      if (typeof item === 'string') {
        for (const part of item.split(/[\r\n,，、;；|]+/)) {
          pushToken(part);
        }
      }
    }
  }
  return out;
}

function isDisabledRawEntry(rec: Record<string, unknown>): boolean {
  if (rec.disable === true || rec.disabled === true) return true;
  if (rec.enabled === false) return true;
  return false;
}

function isSystemOrNoiseEntry(title: string, content: string): boolean {
  const trimmedTitle = title.trim();
  if (trimmedTitle) {
    if (SYSTEM_TITLE_PREFIX_RE.test(trimmedTitle)) return true;
    if (SYSTEM_TITLE_KEYWORD_RE.test(trimmedTitle)) return true;
  }
  const sample = content.slice(0, 600);
  if (CODE_OR_RULE_CONTENT_RE.test(sample) && !GEO_CONTENT_SIGNAL_RE.test(sample)) {
    return true;
  }
  return false;
}

function stripTitlePrefix(title: string): {
  prefixTag?: string;
  cleanTitle: string;
} {
  const trimmed = title.trim();
  const match = EXPLICIT_PREFIX_RE.exec(trimmed);
  if (!match) {
    return { cleanTitle: trimmed };
  }
  const tag = (match[1] ?? match[2] ?? '').trim();
  const rest = trimmed.slice(match[0].length).trim();
  if (!rest) {
    return { prefixTag: tag || undefined, cleanTitle: trimmed };
  }
  return {
    prefixTag: tag || undefined,
    cleanTitle: rest,
  };
}

function inferParentFromTitle(cleanTitle: string): string | undefined {
  // Pattern 1: "Name（属 Parent）" / "Name（属于 Parent）" / "Name(隶属 Parent)"
  const attrMatch = /[（(]\s*(?:属于?|隶属于?|位于|归属)\s*([^()（）,，;；]{2,20})\s*[）)]/.exec(
    cleanTitle,
  );
  if (attrMatch?.[1]) {
    return attrMatch[1].trim();
  }
  // Pattern 2: "Parent-Child" / "Parent·Child" / "Parent—Child"
  const dashMatch = /^([\u4e00-\u9fffA-Za-z0-9]{2,14})\s*[-—–·／/]\s*([^\s].{1,30})$/.exec(
    cleanTitle,
  );
  if (dashMatch?.[1]) {
    const candidate = dashMatch[1].trim();
    if (!GENERIC_SECTION_STOPWORDS.has(candidate) && !GENERIC_NON_PLACE_WORDS.has(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function classifyEntryBucket(
  rawTitle: string,
  prefixTag: string | undefined,
  keys: readonly string[],
  content: string,
): WorldbookCategoryBucket {
  if (prefixTag) {
    const normalizedTag = prefixTag.trim();
    for (const rule of BUCKET_PREFIX_RULES) {
      if (rule.pattern.test(normalizedTag)) {
        return rule.bucket;
      }
    }
  }

  // Fallback: semantic scoring on title (weight 3), keys (weight 2), content sample (weight 1)
  const scores: Record<Exclude<WorldbookCategoryBucket, 'other'>, number> = {
    terrain: 0,
    polities: 0,
    cities: 0,
    landmarks: 0,
    transport: 0,
  };

  const titleSample = rawTitle.slice(0, 120);
  const keySample = keys.slice(0, 12).join(' ');
  const contentSample = content.slice(0, 900);

  for (const rule of BUCKET_SEMANTIC_RULES) {
    const tHits = titleSample.match(rule.regex)?.length ?? 0;
    const kHits = keySample.match(rule.regex)?.length ?? 0;
    const cHits = contentSample.match(rule.regex)?.length ?? 0;
    scores[rule.bucket] = tHits * 3 + Math.min(kHits, 4) * 2 + Math.min(cHits, 12);
  }

  let bestBucket: WorldbookCategoryBucket = 'other';
  let bestScore = 1; // require >= 2 to leave 'other'
  const order: Array<Exclude<WorldbookCategoryBucket, 'other'>> = [
    'transport',
    'cities',
    'landmarks',
    'polities',
    'terrain',
  ];
  for (const b of order) {
    if (scores[b] > bestScore) {
      bestScore = scores[b];
      bestBucket = b;
    }
  }
  return bestBucket;
}

/* -------------------------------------------------------------------------- */
/* 4. Input Normalization (SillyTavern JSON Dict/Array, Markdown, Plain Text) */
/* -------------------------------------------------------------------------- */

interface RawWorldbookEntry {
  uid: string;
  order: number;
  title: string;
  keys: string[];
  secondaryKeys: string[];
  content: string;
  disabled: boolean;
}

function extractSillyTavernRawEntries(root: Record<string, unknown>): unknown[] | null {
  const unwrap = (node: unknown): unknown[] | null => {
    if (Array.isArray(node)) return node;
    if (node && typeof node === 'object') {
      const rec = node as Record<string, unknown>;
      const ownKeys = Object.keys(rec).filter((k) => !FORBIDDEN_KEYS.has(k));
      if (ownKeys.length === 0) return [];
      const values = ownKeys.map((k) => rec[k]);
      const looksLikeEntries = values.some(
        (v) =>
          v &&
          typeof v === 'object' &&
          !Array.isArray(v) &&
          ('content' in (v as Record<string, unknown>) ||
            'comment' in (v as Record<string, unknown>) ||
            'key' in (v as Record<string, unknown>) ||
            'keys' in (v as Record<string, unknown>) ||
            'uid' in (v as Record<string, unknown>)),
      );
      if (looksLikeEntries) return values;
    }
    return null;
  };

  if ('entries' in root) {
    const direct = unwrap(root.entries);
    if (direct !== null) return direct;
  }
  const charBook = root.character_book;
  if (charBook && typeof charBook === 'object' && !Array.isArray(charBook)) {
    const nested = unwrap((charBook as Record<string, unknown>).entries);
    if (nested !== null) return nested;
  }
  const dataNode = root.data;
  if (dataNode && typeof dataNode === 'object' && !Array.isArray(dataNode)) {
    const dataBook = (dataNode as Record<string, unknown>).character_book;
    if (dataBook && typeof dataBook === 'object' && !Array.isArray(dataBook)) {
      const nested = unwrap((dataBook as Record<string, unknown>).entries);
      if (nested !== null) return nested;
    }
  }
  return null;
}

function toRawEntryFromObject(obj: Record<string, unknown>, fallbackIdx: number): RawWorldbookEntry {
  const uidVal = obj.uid ?? obj.id;
  const uid =
    typeof uidVal === 'string' && uidVal.trim()
      ? uidVal.trim()
      : typeof uidVal === 'number' && Number.isFinite(uidVal)
        ? String(uidVal)
        : `entry_${fallbackIdx}`;

  const orderVal = obj.order ?? obj.insertion_order ?? obj.position;
  const order =
    typeof orderVal === 'number' && Number.isFinite(orderVal) ? orderVal : fallbackIdx;

  const title =
    [obj.comment, obj.name, obj.title, obj.label].find(
      (v): v is string => typeof v === 'string' && v.trim().length > 0,
    )?.trim() ?? '';

  const content =
    [obj.content, obj.description, obj.text, obj.body].find(
      (v): v is string => typeof v === 'string' && v.trim().length > 0,
    )?.trim() ?? '';

  const keys = [
    ...normalizeKeysField(obj.key),
    ...normalizeKeysField(obj.keys),
    ...normalizeKeysField(obj.aliases),
  ];
  const secondaryKeys = [
    ...normalizeKeysField(obj.keysecondary),
    ...normalizeKeysField(obj.secondary_keys),
  ];

  return {
    uid,
    order,
    title: title || keys[0] || `条目 ${fallbackIdx + 1}`,
    keys,
    secondaryKeys,
    content,
    disabled: isDisabledRawEntry(obj),
  };
}

function splitMarkdownOrPlainTextEntries(
  rawText: string,
): { format: 'markdown' | 'plain-text'; entries: RawWorldbookEntry[] } {
  const lines = rawText.split(/\r?\n/);
  const hasMdHeadings = lines.some((l) => /^#{1,4}\s+\S/.test(l));
  const hasBracketSections = lines.some((l) => /^[[【][^\]】]{1,24}[\]】]\s*\S/.test(l));

  const entries: RawWorldbookEntry[] = [];
  let curTitle = '';
  let curLines: string[] = [];
  let idx = 0;

  const flush = () => {
    const content = curLines.join('\n').trim();
    if (!curTitle && !content) return;
    entries.push({
      uid: `txt_${idx}`,
      order: idx,
      title: curTitle || `段落 ${idx + 1}`,
      keys: curTitle ? [curTitle] : [],
      secondaryKeys: [],
      content,
      disabled: false,
    });
    idx += 1;
    curTitle = '';
    curLines = [];
  };

  if (hasMdHeadings || hasBracketSections) {
    for (const line of lines) {
      const mdMatch = /^#{1,4}\s+(.+?)\s*#*$/.exec(line);
      const bracketMatch = !mdMatch ? /^([[【][^\]】]{1,24}[\]】]\s*.+?)\s*$/.exec(line) : null;
      if (mdMatch) {
        flush();
        curTitle = mdMatch[1].trim();
      } else if (bracketMatch && !COORD_PAIR_RE.test(line)) {
        flush();
        curTitle = bracketMatch[1].trim();
      } else {
        curLines.push(line);
      }
    }
    flush();
    return { format: hasMdHeadings ? 'markdown' : 'plain-text', entries };
  }

  // Fallback plain-text: split by blank lines into sections (or single entry if small)
  const blocks = rawText
    .split(/\r?\n\s*\r?\n+/)
    .map((b) => b.trim())
    .filter(Boolean);
  for (const block of blocks) {
    const blockLines = block.split(/\r?\n/);
    const firstLine = blockLines[0].trim();
    const title = firstLine.length <= 42 && !COORD_PAIR_RE.test(firstLine) ? firstLine : `世界书片段 ${idx + 1}`;
    const body = title === firstLine && blockLines.length > 1 ? blockLines.slice(1).join('\n').trim() : block;
    entries.push({
      uid: `txt_${idx}`,
      order: idx,
      title,
      keys: [],
      secondaryKeys: [],
      content: body,
      disabled: false,
    });
    idx += 1;
  }

  return { format: 'plain-text', entries };
}

/* -------------------------------------------------------------------------- */
/* 5. Zero-Cost Structured Extractors (Scale, Anchors, Relief, Routes, Speed) */
/* -------------------------------------------------------------------------- */

function extractScaleFromText(
  content: string,
  target: WorldbookCanvasScaleInfo,
): void {
  const lines = content.split(/\r?\n/);
  for (const rawLine of lines) {
    if (
      !rawLine.includes('km') &&
      !rawLine.includes('KM') &&
      !rawLine.includes('公里') &&
      !rawLine.includes('千米') &&
      !rawLine.includes('像素') &&
      !rawLine.includes('px') &&
      !rawLine.includes('PX') &&
      !rawLine.includes('×')
    ) {
      continue;
    }

    const dimMatch = PIXEL_DIM_RE.exec(rawLine);
    if (dimMatch && (dimMatch[3] || /画布|尺寸|分辨率|底图|原图|地图|canvas|size|resolution/i.test(rawLine))) {
      const w = Number(dimMatch[1]);
      const h = Number(dimMatch[2]);
      if (w >= 256 && h >= 256 && w <= 65536 && h <= 65536) {
        if (!target.pixelWidth) target.pixelWidth = w;
        if (!target.pixelHeight) target.pixelHeight = h;
      }
    }

    const kmPerPxMatch = KM_PER_PX_RE.exec(rawLine) ?? PX_TO_KM_RE.exec(rawLine);
    if (kmPerPxMatch && !target.kmPerPx) {
      const val = parseLocaleNumber(kmPerPxMatch[1]);
      if (val !== undefined && val > 0 && val < 10_000) {
        target.kmPerPx = val;
      }
    }

    const widthSpanMatch = SPAN_WIDTH_KM_RE.exec(rawLine);
    if (widthSpanMatch && !target.spanWidthKm) {
      const val = parseLocaleNumber(widthSpanMatch[1]);
      if (val !== undefined && val > 0 && val < 5_000_000) {
        target.spanWidthKm = val;
      }
    }

    const heightSpanMatch = SPAN_HEIGHT_KM_RE.exec(rawLine);
    if (heightSpanMatch && !target.spanHeightKm) {
      const val = parseLocaleNumber(heightSpanMatch[1]);
      if (val !== undefined && val > 0 && val < 5_000_000) {
        target.spanHeightKm = val;
      }
    }

    if (dimMatch || kmPerPxMatch || widthSpanMatch || heightSpanMatch) {
      if (!target.rawNotes) target.rawNotes = [];
      if (target.rawNotes.length < 6) {
        target.rawNotes.push(rawLine.trim().slice(0, 120));
      }
    }
  }
}

function finalizeScaleInfo(info: WorldbookCanvasScaleInfo): WorldbookCanvasScaleInfo | undefined {
  if (info.pixelWidth && info.kmPerPx && !info.spanWidthKm) {
    info.spanWidthKm = Math.round(info.pixelWidth * info.kmPerPx);
  }
  if (info.pixelHeight && info.kmPerPx && !info.spanHeightKm) {
    info.spanHeightKm = Math.round(info.pixelHeight * info.kmPerPx);
  }
  if (info.spanWidthKm && info.pixelWidth && !info.kmPerPx) {
    info.kmPerPx = round4(info.spanWidthKm / info.pixelWidth);
  }
  if (
    info.pixelWidth ||
    info.pixelHeight ||
    info.kmPerPx ||
    info.spanWidthKm ||
    info.spanHeightKm
  ) {
    return info;
  }
  return undefined;
}

const ANCHOR_KIND_RULES: ReadonlyArray<{ kind: WorldbookAnchorKind; re: RegExp }> = [
  { kind: 'capital', re: /(?:首都|王都|帝都|国都|都城|皇城|首府|capital)/i },
  { kind: 'port', re: /(?:海港|商港|军港|港城|港口|良港|码头|port|harbor|harbour)/i },
  { kind: 'fortress', re: /(?:要塞|堡垒|关隘|雄关|边塞|军堡|卫所|城塞|fortress|fort|citadel|bastion)/i },
  { kind: 'airport', re: /(?:空港|飞艇港|机场|航空港|airport|airfield)/i },
  { kind: 'ruin', re: /(?:遗迹|废墟|古迹|遗址|古城址|ruin|ruins)/i },
  { kind: 'continent', re: /(?:主大陆|次大陆|大陆|板块|洲|continent|mainland)/i },
  { kind: 'polity', re: /(?:国家|政权|势力|王国|帝国|联邦|共和国|公国|城邦|政体|polity|realm|nation|kingdom|empire|federation|republic)/i },
  { kind: 'province', re: /(?:行省|自治领|行政区|州郡|大区|省|州|郡|province|duchy|prefecture|state)/i },
  { kind: 'taiga', re: /(?:针叶林|泰加林|寒林|松林|冷杉林|taiga|boreal)/i },
  { kind: 'tropical_forest', re: /(?:热带雨林|雨林|丛林|热带密林|rainforest|jungle)/i },
  { kind: 'forest', re: /(?:大森林|森林|林海|林地|树海|密林|绿林|forest|woods|woodland)/i },
  { kind: 'desert', re: /(?:大漠|沙漠|沙海|戈壁|荒漠|赤漠|沙丘|desert|dunes|wasteland)/i },
  { kind: 'wetland', re: /(?:沼泽|湿地|泥潭|水泽|泽地|红树林|swamp|marsh|wetland|bog|fen)/i },
  { kind: 'snow', re: /(?:冰原|雪原|冰川|极地|冰盖|永冻冰|glacier|snowfield|ice\s*sheet)/i },
  { kind: 'tundra', re: /(?:冻土|苔原|寒原|冻原|荒原|tundra|permafrost)/i },
  { kind: 'farmland', re: /(?:农田|粮仓|沃野|耕地|田园|农场|种植园|farmland|cropland|orchard)/i },
  { kind: 'basin', re: /(?:盆地|裂谷|大峡谷|峡谷|洼地|河谷|basin|valley|rift|canyon)/i },
  { kind: 'plains', re: /(?:大草原|平原|草原|牧场|草场|原野|plains|steppe|grassland|savanna|prairie)/i },
  { kind: 'plateau', re: /(?:高原|台地|高地|plateau|highland|mesa)/i },
  { kind: 'mountain', re: /(?:山脉|山系|雪山|火山|主峰|高峰|山峰|山岭|山口|山岳|mountain|peak|range|volcano)/i },
  { kind: 'hill', re: /(?:丘陵|岗地|山丘|高丘|hill|hills)/i },
  { kind: 'lake', re: /(?:大湖|内陆湖|咸水湖|淡水湖|湖泊|湖|lake|lagoon)/i },
  { kind: 'river', re: /(?:大河|河流|江河|河系|流域|运河|河口|三角洲|水系|river|estuary|delta|canal)/i },
  { kind: 'sea', re: /(?:大洋|海洋|海域|内海|海湾|海峡|洋|sea|ocean|bay|gulf|strait)/i },
  { kind: 'island', re: /(?:群岛|列岛|岛屿|海岛|半岛|island|archipelago|isle|peninsula)/i },
  { kind: 'village', re: /(?:村落|村庄|渔村|山村|哨站|营地|聚居点|village|hamlet|outpost)/i },
  { kind: 'town', re: /(?:城镇|小镇|市镇|集镇|矿镇|驿镇|重镇|town|borough)/i },
  { kind: 'city', re: /(?:大城|都市|城市|名城|古城|枢纽|城|city|metropolis)/i },
  { kind: 'landmark', re: /(?:地标|奇观|建筑|神殿|圣殿|学院|高塔|灯塔|大桥|landmark|monument|tower|temple)/i },
];

function classifyAnchorKind(
  rawCategory: string | undefined,
  name: string,
  summary: string | undefined,
  sectionKindHint?: WorldbookAnchorKind,
): WorldbookAnchorKind {
  // Priority 1: explicit bracket category tag
  if (rawCategory) {
    for (const rule of ANCHOR_KIND_RULES) {
      if (rule.re.test(rawCategory)) return rule.kind;
    }
  }

  // Priority 2: entity name suffix / keywords (check low-relief biomes/basins BEFORE mountain/plateau!)
  const cleanName = name.trim();
  if (/(?:帝国|王国|共和国|联邦|公国|汗国|酋长国|教国|联合体)$/.test(cleanName)) {
    return 'polity';
  }
  if (/(?:沙漠|大漠|戈壁|荒漠|赤漠|沙海|沙丘)$/.test(cleanName)) return 'desert';
  if (/(?:沼泽|湿地|水泽|泥潭)$/.test(cleanName)) return 'wetland';
  if (/(?:冰原|雪原|冰川)$/.test(cleanName)) return 'snow';
  if (/(?:冻土|苔原|寒原|冻原|荒原)$/.test(cleanName)) return 'tundra';
  if (/(?:盆地|峡谷|裂谷|谷地|洼地)$/.test(cleanName)) return 'basin';
  if (/(?:农田|粮仓|沃野)$/.test(cleanName)) return 'farmland';
  if (/(?:平原|大草原|草原|原野)$/.test(cleanName)) return 'plains';
  if (/(?:雨林|丛林)$/.test(cleanName)) return 'tropical_forest';
  if (/(?:针叶林|泰加林|松林)$/.test(cleanName)) return 'taiga';
  if (/(?:森林|林海|密林|树海)$/.test(cleanName)) return 'forest';
  if (/(?:沙海|沙漠|大漠|戈壁|荒漠|沙丘)/.test(cleanName) && !/(?:城|市|镇|村|堡|关|港)$/.test(cleanName)) {
    return 'desert';
  }
  if (/(?:盆地|沼泽|湿地|苔原|冻原|平原)/.test(cleanName) && !/(?:城|市|镇|村|堡|关|港)$/.test(cleanName)) {
    if (/盆地/.test(cleanName)) return 'basin';
    if (/沼泽|湿地/.test(cleanName)) return 'wetland';
    if (/苔原|冻原/.test(cleanName)) return 'tundra';
    return 'plains';
  }
  if (/(?:山脉|雪山|主峰|高峰|山峰|山岭|火山|峰|岭|山)$/.test(cleanName)) {
    return 'mountain';
  }
  if (/(?:高原|高地|台地)$/.test(cleanName)) return 'plateau';
  if (/(?:丘陵|山丘)$/.test(cleanName)) return 'hill';
  if (/(?:海峡|海湾|大洋|海洋|海域|内海|海|洋|湾)$/.test(cleanName)) return 'sea';
  if (/(?:湖泊|大湖|盐湖|湖)$/.test(cleanName)) return 'lake';
  if (/(?:大河|河流|江|河|运河|水道|水系)$/.test(cleanName)) return 'river';
  if (/(?:群岛|列岛|岛屿|半岛|岛)$/.test(cleanName)) return 'island';
  if (/(?:大陆|主大陆|次大陆)$/.test(cleanName)) return 'continent';
  if (/(?:港口|海港|商港|军港|港)$/.test(cleanName)) return 'port';
  if (/(?:要塞|关隘|雄关|堡垒|军堡|关|堡)$/.test(cleanName)) return 'fortress';
  if (/(?:空港|机场)$/.test(cleanName)) return 'airport';
  if (/(?:遗迹|废墟|遗址)$/.test(cleanName)) return 'ruin';
  if (/(?:村落|村庄|村)$/.test(cleanName)) return 'village';
  if (/(?:城镇|小镇|市镇|集镇|镇)$/.test(cleanName)) return 'town';
  if (/(?:王都|帝都|首都|皇城)$/.test(cleanName)) return 'capital';
  if (/(?:行省|省|州|郡)$/.test(cleanName)) return 'province';
  if (/(?:大城|城|市|都)$/.test(cleanName)) return 'city';

  // Priority 3: explicit cues in summary
  if (summary) {
    const shortSummary = summary.slice(0, 80);
    for (const rule of ANCHOR_KIND_RULES) {
      if (rule.re.test(shortSummary)) return rule.kind;
    }
  }

  // Priority 4: enclosing section hint
  if (sectionKindHint) return sectionKindHint;

  return 'other';
}

function detectSectionKindHint(heading: string): WorldbookAnchorKind | undefined {
  for (const rule of ANCHOR_KIND_RULES) {
    if (rule.re.test(heading)) return rule.kind;
  }
  return undefined;
}

function extractAnchorsFromEntry(
  entry: WorldbookIndexedEntry,
  out: WorldbookNormalizedAnchor[],
): void {
  const content = entry.content;
  // Fast pre-check: skip entries that clearly have no coordinate pairs
  if (
    !content.includes('0.') &&
    !content.includes('1.0') &&
    !content.includes('x=') &&
    !content.includes('X=')
  ) {
    return;
  }

  const lines = content.split(/\r?\n/);
  let currentSectionParent: string | undefined =
    entry.bucket === 'polities' ? stripParentheticalTags(entry.cleanTitle) : undefined;
  let currentSectionKindHint: WorldbookAnchorKind | undefined;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    // 1. Check coordinate pair on this line
    const coordMatch = COORD_PAIR_RE.exec(trimmed);
    if (!coordMatch) {
      // Check if this line is a section heading such as "<PolityName>（12 处坐标锚点）:"
      const anchorHeadingMatch = SECTION_ANCHOR_HEADING_RE.exec(trimmed);
      if (anchorHeadingMatch?.[1]) {
        const heading = anchorHeadingMatch[1].trim();
        if (GENERIC_SECTION_STOPWORDS.has(heading)) {
          currentSectionParent = undefined;
          currentSectionKindHint = detectSectionKindHint(heading);
        } else {
          currentSectionParent = heading;
          currentSectionKindHint = undefined;
        }
        continue;
      }

      const mdOrBracketHeading =
        /^#{1,6}\s+(.+?)\s*#*$/.exec(trimmed) ??
        /^【([^】]{2,26})】\s*[:：]?$/.exec(trimmed) ??
        /^([^\s:：()（）[\]【】\-*•|]{2,20})\s*[:：]\s*$/.exec(trimmed);
      if (mdOrBracketHeading?.[1]) {
        const heading = stripParentheticalTags(mdOrBracketHeading[1]).trim();
        if (!heading) continue;
        if (GENERIC_SECTION_STOPWORDS.has(heading)) {
          currentSectionParent = undefined;
          currentSectionKindHint = detectSectionKindHint(heading);
        } else {
          const hint = detectSectionKindHint(heading);
          if (
            hint &&
            hint !== 'polity' &&
            hint !== 'province' &&
            hint !== 'continent' &&
            hint !== 'other'
          ) {
            currentSectionParent = undefined;
            currentSectionKindHint = hint;
          } else if (heading.length <= 20) {
            currentSectionParent = heading;
            currentSectionKindHint = undefined;
          }
        }
      }
      continue;
    }

    const rawX = coordMatch[1] ?? coordMatch[3];
    const rawY = coordMatch[2] ?? coordMatch[4];
    if (!rawX || !rawY) continue;
    // Guard against integer footnotes like `(0, 1)`: require at least one decimal point unless x=/y=
    if (!coordMatch[3] && !rawX.includes('.') && !rawY.includes('.')) continue;

    const nx = Number(rawX);
    const ny = Number(rawY);
    if (!Number.isFinite(nx) || !Number.isFinite(ny) || nx < 0 || nx > 1 || ny < 0 || ny > 1) {
      continue;
    }

    const matchIdx = coordMatch.index;
    const prefixRaw = trimmed.slice(0, matchIdx).trim();
    const suffixRaw = trimmed.slice(matchIdx + coordMatch[0].length).trim();

    // Parse Markdown table rows (`| Name | Category | (0.12, 0.34) | Summary |`)
    let workingPrefix = prefixRaw;
    let rawCategory: string | undefined;
    let parentName: string | undefined;
    let summary: string | undefined;

    if (trimmed.startsWith('|') && workingPrefix.includes('|')) {
      const cells = workingPrefix
        .split('|')
        .map((c) => c.trim())
        .filter(Boolean);
      if (cells.length >= 1) {
        workingPrefix = cells[0];
        if (cells.length >= 2) {
          rawCategory = cells[1];
        }
      }
      const suffixCells = suffixRaw
        .split('|')
        .map((c) => c.trim())
        .filter(Boolean);
      if (suffixCells.length >= 1) {
        summary = suffixCells.join(' · ').slice(0, 160);
      }
    } else {
      // Strip leading list marker and bold markup
      workingPrefix = workingPrefix
        .replace(/^(?:[-*+•·]|#{1,6}|\d+[.、)）])\s+/, '')
        .replace(/\*\*/g, '')
        .trim();

      // Extract `[CategoryTag]` or `【CategoryTag】` in prefix
      const bracketTagPrefix = /[[【]\s*([^\]】]{1,20})\s*[\]】]/.exec(workingPrefix);
      if (bracketTagPrefix?.[1]) {
        rawCategory = bracketTagPrefix[1].trim();
        workingPrefix = workingPrefix.replace(bracketTagPrefix[0], ' ').trim();
      }

      // Extract explicit parent attribution `（属 ParentName）` / `(属于 ParentName)`
      const attrMatch =
        /[（(]\s*(?:属于?|隶属于?|位于|归属|from|in)\s*([^()（）,，;；]{1,24})\s*[）)]/i.exec(
          workingPrefix,
        );
      if (attrMatch?.[1]) {
        parentName = attrMatch[1].trim();
        workingPrefix = workingPrefix.replace(attrMatch[0], ' ').trim();
      }

      // Inspect any remaining parenthetical tag in prefix (e.g. `（首都）` or `（某省）`)
      const extraParen = /[（(]\s*([^()（）]{1,20})\s*[）)]/.exec(workingPrefix);
      if (extraParen?.[1]) {
        const inner = extraParen[1].trim();
        if (!rawCategory && ANCHOR_KIND_RULES.some((r) => r.re.test(inner))) {
          rawCategory = inner;
        } else if (!parentName && inner.length >= 2 && !/^\d+$/.test(inner)) {
          parentName = inner;
        }
        workingPrefix = workingPrefix.replace(extraParen[0], ' ').trim();
      }

      // Extract optional `[Category]` & summary from suffix
      let cleanSuffix = suffixRaw.replace(/\*\*/g, '').trim();
      if (!rawCategory) {
        const bracketTagSuffix = /^[[【]\s*([^\]】]{1,20})\s*[\]】]/.exec(cleanSuffix);
        if (bracketTagSuffix?.[1]) {
          rawCategory = bracketTagSuffix[1].trim();
          cleanSuffix = cleanSuffix.slice(bracketTagSuffix[0].length).trim();
        }
      }
      if (!parentName) {
        const suffixAttr =
          /[（(]\s*(?:属于?|隶属于?|位于|归属)\s*([^()（）,，;；]{1,24})\s*[）)]/.exec(
            cleanSuffix,
          );
        if (suffixAttr?.[1]) {
          parentName = suffixAttr[1].trim();
        }
      }
      const colonIdx = cleanSuffix.search(/[:：—–|]/);
      const beforeColon = colonIdx >= 0 ? cleanSuffix.slice(0, colonIdx) : cleanSuffix;
      if (!rawCategory && beforeColon) {
        const parenInSuffix = /[（(]\s*([^()（）]{1,24})\s*[）)]/.exec(beforeColon);
        const catCandidate = parenInSuffix?.[1]?.trim() ?? beforeColon.trim();
        if (catCandidate && catCandidate.length <= 24 && ANCHOR_KIND_RULES.some((r) => r.re.test(catCandidate))) {
          rawCategory = catCandidate;
        }
      }
      if (colonIdx >= 0) {
        summary = cleanSuffix.slice(colonIdx + 1).trim().slice(0, 180);
      } else if (cleanSuffix.length > 0) {
        summary = cleanSuffix.replace(/^[,，;；、\s]+/, '').trim().slice(0, 180);
      }
    }

    const name = workingPrefix
      .replace(/^[:：\-—·\s]+|[:：\-—·\s]+$/g, '')
      .replace(/^[「『“"'`]+|[」』”"'`]+$/g, '')
      .trim();

    if (!name || name.length > 36 || /^\d+$/.test(name) || GENERIC_NON_PLACE_WORDS.has(name)) {
      continue;
    }

    const resolvedParent = parentName ?? currentSectionParent;
    const kind = classifyAnchorKind(rawCategory, name, summary, currentSectionKindHint);

    out.push({
      name,
      kind,
      ...(rawCategory ? { rawCategory } : {}),
      nx: round4(nx),
      ny: round4(ny),
      ...(resolvedParent && normalizeNameKey(resolvedParent) !== normalizeNameKey(name)
        ? { parentName: resolvedParent }
        : {}),
      ...(summary ? { summary } : {}),
      sourceEntryUid: entry.uid,
    });
  }
}

function deduplicateAnchors(rawAnchors: readonly WorldbookNormalizedAnchor[]): WorldbookNormalizedAnchor[] {
  const byNameKind = new Map<string, WorldbookNormalizedAnchor>();
  const ordered: WorldbookNormalizedAnchor[] = [];

  for (const anchor of rawAnchors) {
    const nameKey = normalizeNameKey(anchor.name);
    if (!nameKey) continue;

    // Check if an existing anchor shares the same name (and same kind or very close position)
    const exactKey = `${nameKey}::${anchor.kind}`;
    let existing = byNameKind.get(exactKey);
    if (!existing) {
      existing = ordered.find(
        (item) =>
          normalizeNameKey(item.name) === nameKey &&
          Math.hypot(item.nx - anchor.nx, item.ny - anchor.ny) <= 0.015,
      );
    }

    if (existing) {
      // Enrich existing record when new duplicate carries better metadata
      if (existing.kind === 'other' && anchor.kind !== 'other') {
        existing.kind = anchor.kind;
      }
      if (!existing.rawCategory && anchor.rawCategory) {
        existing.rawCategory = anchor.rawCategory;
      }
      if (!existing.parentName && anchor.parentName) {
        existing.parentName = anchor.parentName;
      }
      if ((!existing.summary || existing.summary.length < 6) && anchor.summary) {
        existing.summary = anchor.summary;
      }
      continue;
    }

    const copy: WorldbookNormalizedAnchor = { ...anchor };
    byNameKind.set(exactKey, copy);
    ordered.push(copy);
  }

  return ordered;
}

const MACRO_RELIEF_PATTERNS: ReadonlyArray<{
  cue: string;
  re: RegExp;
  apply: (relief: WorldbookMacroReliefCue) => void;
}> = [
  {
    cue: '西高东低',
    re: /(?:西高东低|西高而东低|地势西高东低|west[- ]to[- ]east\s+slope)/i,
    apply: (r) => {
      r.westToEast = 0.22;
    },
  },
  {
    cue: '东高西低',
    re: /(?:东高西低|东高而西低|地势东高西低|east[- ]to[- ]west\s+slope)/i,
    apply: (r) => {
      r.westToEast = -0.22;
    },
  },
  {
    cue: '北高南低',
    re: /(?:北高南低|北高而南低|地势北高南低|north[- ]to[- ]south\s+slope)/i,
    apply: (r) => {
      r.northToSouth = 0.22;
    },
  },
  {
    cue: '南高北低',
    re: /(?:南高北低|南高而北低|地势南高北低|south[- ]to[- ]north\s+slope)/i,
    apply: (r) => {
      r.northToSouth = -0.22;
    },
  },
  {
    cue: '中央隆起/高原',
    re: /(?:中央隆起|中部高原|中部隆起|中间高四周低|中耸周低|中央高地|central\s+(?:highland|plateau|uplift))/i,
    apply: (r) => {
      r.centerUplift = 0.22;
    },
  },
  {
    cue: '中央盆地/内海',
    re: /(?:中央盆地|中部低洼|四周高中间低|内海盆地|central\s+(?:basin|inland\s*sea))/i,
    apply: (r) => {
      r.centerUplift = -0.16;
    },
  },
  {
    cue: '四周环海/海岛',
    re: /(?:四周环海|四面环海|三面临海|环海大陆|群岛世界|岛屿环绕|surrounded\s+by\s+(?:sea|ocean))/i,
    apply: (r) => {
      r.coastalRing = true;
    },
  },
];

function extractMacroReliefFromText(
  content: string,
  target: WorldbookMacroReliefCue,
  seenCues: Set<string>,
): void {
  for (const rule of MACRO_RELIEF_PATTERNS) {
    if (seenCues.has(rule.cue)) continue;
    if (rule.re.test(content)) {
      seenCues.add(rule.cue);
      target.matchedCues.push(rule.cue);
      rule.apply(target);
    }
  }
}

function classifyRouteKindFromText(segment: string): RouteKind | null {
  if (
    /(?:空运|飞空艇|浮空艇|飞艇|空艇|航飞|航空|空路|空航|空中|飞舟|飞船|龙骑|飞行|飞机|flight|airship|zeppelin|air\s*lane|aviation|aerial)/i.test(
      segment,
    )
  ) {
    return 'air_lane';
  }
  if (/(?:铁路|铁道|火车|蒸汽列车|魔导列车|列车|轨交|轻轨|高铁|rail|train|railway)/i.test(segment)) {
    return 'railway';
  }
  if (
    /(?:海运|海路|海航|海上|航线|水路|河运|内河|渡海|跨海|帆船|商船|客船|货船|轮船|海船|航船|船运|渡船|运河船|船|海道|maritime|sea\s*lane|ship|boat|ferry|voyage|waterway|riverboat)/i.test(
      segment,
    )
  ) {
    return 'sea_lane';
  }
  if (
    /(?:陆路|公路|官道|大道|商道|马车|驿道|步行|徒步|骑马|驼队|商队|山道|车队|陆行|road|overland|highway|caravan|land|wagon|foot)/i.test(
      segment,
    )
  ) {
    return 'road';
  }
  return null;
}

function cleanRouteEndpoint(raw: string): string {
  let s = raw
    .replace(/^(?:[-*+•·]|#{1,6}|\d+[.、)）])\s+/, '')
    .replace(/\*\*/g, '')
    .replace(/^\|+\s*|\s*\|+$/g, '')
    .trim();
  s = stripParentheticalTags(s);
  s = s.replace(/^[「『“"'`]+|[」』”"'`]+$/g, '').trim();
  s = s.replace(/^[:：,，;；—–\-\s]+|[:：,，;；—–\-\s]+$/g, '').trim();
  return s;
}

function extractRoutesAndSpeedHints(
  entry: WorldbookIndexedEntry,
  routesOut: WorldbookExtractedRoute[],
  speedHintsOut: WorldbookSpeedHint[],
): void {
  const content = entry.content;
  const hasRouteCue =
    content.includes('↔') ||
    content.includes('→') ||
    content.includes('->') ||
    content.includes('⇄') ||
    content.includes('⇌') ||
    content.includes('km') ||
    content.includes('公里');
  if (!hasRouteCue) return;

  const lines = content.split(/\r?\n/);
  let currentSpeedSectionUnit: string | null = null;
  const speedSectionHeaderRe =
    /[（(]\s*(?:km|公里|千米)\s*[/／每]\s*(天|日|小时|时|h|day|hour)\s*[）)]/i;
  const speedRowNumberRe =
    /^([^0-9:：|｜\t]{1,26})[\s:：|｜\t]+(\d+(?:\.\d+)?(?:\s*[-~～至到]\s*\d+(?:\.\d+)?)?)(?:\s*(?:km|公里|千米))?/i;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    // 1. Speed reference lines (e.g. "- 商队马车：35-45 km/天" or section-header "(km/天)" table rows)
    const speedMatch = SPEED_HINT_RE.exec(line);
    if (speedMatch && !ROUTE_ARROW_RE.test(line)) {
      const prefix = line
        .slice(0, speedMatch.index)
        .replace(/^(?:[-*+•·]|\d+[.、)）])\s+/, '')
        .replace(/[:：≈约\s]+$/, '')
        .trim();
      const modeLabel = stripParentheticalTags(prefix) || '常规交通';
      const unit = speedMatch[2].toLowerCase();
      const rawRange = speedMatch[1];
      const nums = rawRange.match(/\d+(?:\.\d+)?/g)?.map(Number) ?? [];
      const avg = nums.length > 0 ? nums.reduce((a, b) => a + b, 0) / nums.length : undefined;
      const kmPerDay =
        avg !== undefined
          ? unit === '小时' || unit === '时' || unit === 'h' || unit === 'hour'
            ? Math.round(avg * 10)
            : Math.round(avg)
          : undefined;

      speedHintsOut.push({
        mode: modeLabel.slice(0, 28),
        routeKind: classifyRouteKindFromText(line) ?? undefined,
        speedText: `${rawRange} km/${speedMatch[2]}`,
        ...(kmPerDay !== undefined ? { kmPerDay } : {}),
      });
      continue;
    }

    if (!ROUTE_ARROW_RE.test(line)) {
      const headerUnitMatch = speedSectionHeaderRe.exec(line);
      if (headerUnitMatch && !/\d/.test(line)) {
        currentSpeedSectionUnit = headerUnitMatch[1];
        continue;
      }
      if (/^(?:#{1,6}\s+|【.*】$|(?:主要|常见|城际|跨国)?(?:路线|航线|距离|里程表))/.test(line)) {
        currentSpeedSectionUnit = null;
      }
      if (currentSpeedSectionUnit) {
        const cleanRow = line
          .replace(/^(?:[-*+•·]|\d+[.、)）])\s+/, '')
          .replace(/^\|+\s*|\s*\|+$/g, '')
          .trim();
        const rowMatch = speedRowNumberRe.exec(cleanRow);
        if (rowMatch) {
          const modeLabel = stripParentheticalTags(rowMatch[1]).trim();
          const rawRange = rowMatch[2].trim();
          if (modeLabel && !GENERIC_NON_PLACE_WORDS.has(modeLabel)) {
            const unit = currentSpeedSectionUnit.toLowerCase();
            const nums = rawRange.match(/\d+(?:\.\d+)?/g)?.map(Number) ?? [];
            const avg = nums.length > 0 ? nums.reduce((a, b) => a + b, 0) / nums.length : undefined;
            const kmPerDay =
              avg !== undefined
                ? unit === '小时' || unit === '时' || unit === 'h' || unit === 'hour'
                  ? Math.round(avg * 10)
                  : Math.round(avg)
                : undefined;
            speedHintsOut.push({
              mode: modeLabel.slice(0, 28),
              routeKind: classifyRouteKindFromText(cleanRow) ?? undefined,
              speedText: `${rawRange} km/${currentSpeedSectionUnit}`,
              ...(kmPerDay !== undefined ? { kmPerDay } : {}),
            });
            continue;
          }
        }
      }
    }

    // 2. Intercity route lines (`<PlaceA> ↔ <PlaceB>` / `<PlaceA> -> <PlaceB>` / `<PlaceA> → <PlaceB>`)
    const arrowMatch = ROUTE_ARROW_RE.exec(line);
    if (!arrowMatch) continue;

    const leftPart = line.slice(0, arrowMatch.index);
    const rightPart = line.slice(arrowMatch.index + arrowMatch[0].length);

    const fromName = cleanRouteEndpoint(leftPart);
    if (!fromName || fromName.length > 26 || GENERIC_NON_PLACE_WORDS.has(fromName)) continue;

    // Split `rightPart` into destination place name vs metadata (distance/days/mode),
    // skipping any punctuation enclosed inside parentheses such as `（北—东海）`.
    let rawTo = rightPart;
    let metaText = '';
    let sepIdx = -1;
    let parenDepth = 0;
    for (let ci = 0; ci < rightPart.length; ci += 1) {
      const ch = rightPart[ci];
      if (ch === '(' || ch === '（' || ch === '[' || ch === '【') {
        parenDepth += 1;
      } else if (ch === ')' || ch === '）' || ch === ']' || ch === '】') {
        parenDepth = Math.max(0, parenDepth - 1);
      } else if (
        parenDepth === 0 &&
        (ch === ':' || ch === '：' || ch === '|' || ch === '—' || ch === '–' || ch === '\t')
      ) {
        sepIdx = ci;
        break;
      }
    }
    if (sepIdx >= 0) {
      rawTo = rightPart.slice(0, sepIdx);
      metaText = rightPart.slice(sepIdx + 1).trim();
    } else {
      // Split at whitespace followed by distance/mode cue
      const spaceCue =
        /\s+(?=(?:约|共|全程|距|陆路|海运|海路|铁路|铁道|空运|飞艇|官道|水路|\d))/.exec(
          rightPart,
        );
      if (spaceCue) {
        rawTo = rightPart.slice(0, spaceCue.index);
        metaText = rightPart.slice(spaceCue.index).trim();
      } else {
        // Check trailing parenthetical containing travel metadata like `翡翠港（海运 5 天）`
        const trailingMetaParen = /[（(]([^()（）]*(?:km|公里|千米|天|日|小时|陆路|海运|海路|铁路|铁道|空运|飞艇)[^()（）]*)[）)]\s*$/i.exec(
          rightPart,
        );
        if (trailingMetaParen) {
          rawTo = rightPart.slice(0, trailingMetaParen.index);
          metaText = trailingMetaParen[1].trim();
        }
      }
    }

    const toName = cleanRouteEndpoint(rawTo);
    if (
      !toName ||
      toName.length > 26 ||
      GENERIC_NON_PLACE_WORDS.has(toName) ||
      normalizeNameKey(fromName) === normalizeNameKey(toName)
    ) {
      continue;
    }

    const lineDistMatch = DISTANCE_KM_RE.exec(metaText);
    const lineDistanceKm = lineDistMatch ? parseLocaleNumber(lineDistMatch[1]) : undefined;
    const lineDaysMatch = TRAVEL_DAYS_RE.exec(metaText);
    const lineTravelDays = lineDaysMatch ? lineDaysMatch[1].trim() : undefined;

    // Recognize multi-mode splits (`陆路 15天 ／ 海运 6天` or `铁路 / 公路`)
    const modeSegments = metaText
      .split(/[／/]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    const emittedKinds = new Set<RouteKind>();
    for (const seg of modeSegments) {
      const kind = classifyRouteKindFromText(seg);
      if (!kind || emittedKinds.has(kind)) continue;
      emittedKinds.add(kind);
      const segDist = DISTANCE_KM_RE.exec(seg);
      const segDays = TRAVEL_DAYS_RE.exec(seg);
      routesOut.push({
        fromName,
        toName,
        kind,
        distanceKm: (segDist ? parseLocaleNumber(segDist[1]) : undefined) ?? lineDistanceKm,
        travelDays: (segDays ? segDays[1].trim() : undefined) ?? lineTravelDays,
        summary: seg.slice(0, 120) || undefined,
        sourceEntryUid: entry.uid,
      });
    }

    if (emittedKinds.size === 0) {
      const inferredKind = classifyRouteKindFromText(metaText) ?? 'road';
      routesOut.push({
        fromName,
        toName,
        kind: inferredKind,
        distanceKm: lineDistanceKm,
        travelDays: lineTravelDays,
        summary: metaText.slice(0, 120) || undefined,
        sourceEntryUid: entry.uid,
      });
    }
  }
}

function deduplicateRoutes(rawRoutes: readonly WorldbookExtractedRoute[]): WorldbookExtractedRoute[] {
  const byKey = new Map<string, WorldbookExtractedRoute>();
  const ordered: WorldbookExtractedRoute[] = [];

  for (const r of rawRoutes) {
    const a = normalizeNameKey(r.fromName);
    const b = normalizeNameKey(r.toName);
    if (!a || !b || a === b) continue;
    const pairKey = a < b ? `${a}::${b}::${r.kind}` : `${b}::${a}::${r.kind}`;
    const existing = byKey.get(pairKey);
    if (existing) {
      if (existing.distanceKm === undefined && r.distanceKm !== undefined) {
        existing.distanceKm = r.distanceKm;
      }
      if (!existing.travelDays && r.travelDays) {
        existing.travelDays = r.travelDays;
      }
      if (!existing.summary && r.summary) {
        existing.summary = r.summary;
      }
      continue;
    }
    const copy: WorldbookExtractedRoute = { ...r };
    byKey.set(pairKey, copy);
    ordered.push(copy);
  }
  return ordered;
}

/* -------------------------------------------------------------------------- */
/* 6. Main Entrypoint: `indexWorldbookText` (< 80ms for 300–1,000+ entries)   */
/* -------------------------------------------------------------------------- */

const SETTLEMENT_ANCHOR_KINDS = new Set<WorldbookAnchorKind>([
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

const MINOR_SETTLEMENT_ANCHOR_KINDS = new Set<WorldbookAnchorKind>([
  'town',
  'village',
  'fortress',
  'ruin',
]);

/**
 * Indexes ANY SillyTavern `.json` (`entries` dict or array, or `character_book`) or
 * `.md`/`.txt` worldbook in `< 80ms` for 300–1,000+ entries using 100% generic
 * structural & semantic parsing.
 */
export function indexWorldbookText(
  rawText: string,
  sourceName = 'worldbook',
): WorldbookGeoIndex {
  const startedAt = nowMs();
  const cleaned = typeof rawText === 'string' ? rawText.replace(/^\uFEFF/, '').trim() : '';

  const buckets: Record<WorldbookCategoryBucket, WorldbookIndexedEntry[]> = {
    terrain: [],
    polities: [],
    cities: [],
    landmarks: [],
    transport: [],
    other: [],
  };

  if (!cleaned) {
    return {
      sourceName,
      sourceFormat: 'plain-text',
      totalRawEntries: 0,
      filteredOutCount: 0,
      entryCount: 0,
      entries: [],
      buckets,
      bucketCounts: {
        terrain: 0,
        polities: 0,
        cities: 0,
        landmarks: 0,
        transport: 0,
        other: 0,
      },
      anchors: [],
      routes: [],
      macroRelief: { matchedCues: [] },
      speedHints: [],
      knownPlaces: [],
      minorSettlementNames: [],
      parseMs: Math.max(0, round2(nowMs() - startedAt)),
    };
  }

  let sourceFormat: WorldbookGeoIndex['sourceFormat'] = 'plain-text';
  let rawEntries: RawWorldbookEntry[] = [];

  if (cleaned.startsWith('{') || cleaned.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(cleaned);
      if (Array.isArray(parsed)) {
        sourceFormat = 'json-array';
        rawEntries = parsed
          .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item))
          .map((obj, idx) => toRawEntryFromObject(obj, idx));
      } else if (parsed && typeof parsed === 'object') {
        const root = parsed as Record<string, unknown>;
        const stList = extractSillyTavernRawEntries(root);
        if (stList !== null) {
          sourceFormat = 'sillytavern-json';
          rawEntries = stList
            .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item))
            .map((obj, idx) => toRawEntryFromObject(obj, idx));
        }
      }
    } catch {
      // Fall through to markdown/plain-text parser
    }
  }

  if (rawEntries.length === 0 && sourceFormat === 'plain-text') {
    const split = splitMarkdownOrPlainTextEntries(cleaned);
    sourceFormat = split.format;
    rawEntries = split.entries;
  }

  const totalRawEntries = rawEntries.length;
  let filteredOutCount = 0;
  const entries: WorldbookIndexedEntry[] = [];

  for (const raw of rawEntries) {
    if (raw.disabled) {
      filteredOutCount += 1;
      continue;
    }
    if (!raw.title.trim() && !raw.content.trim()) {
      filteredOutCount += 1;
      continue;
    }
    if (isSystemOrNoiseEntry(raw.title, raw.content)) {
      filteredOutCount += 1;
      continue;
    }

    const { prefixTag, cleanTitle } = stripTitlePrefix(raw.title);
    const bucket = classifyEntryBucket(raw.title, prefixTag, raw.keys, raw.content);
    const parentName = inferParentFromTitle(cleanTitle);

    const indexed: WorldbookIndexedEntry = {
      uid: raw.uid,
      order: raw.order,
      title: raw.title,
      cleanTitle,
      keys: raw.keys,
      secondaryKeys: raw.secondaryKeys,
      content: raw.content,
      bucket,
      ...(parentName ? { parentName } : {}),
    };

    entries.push(indexed);
    buckets[bucket].push(indexed);
  }

  // Zero-cost structured extraction across indexed entries
  const scaleAcc: WorldbookCanvasScaleInfo = {};
  const rawAnchors: WorldbookNormalizedAnchor[] = [];
  const rawRoutes: WorldbookExtractedRoute[] = [];
  const speedHints: WorldbookSpeedHint[] = [];
  const macroRelief: WorldbookMacroReliefCue = { matchedCues: [] };
  const seenReliefCues = new Set<string>();

  for (const entry of entries) {
    extractScaleFromText(entry.content, scaleAcc);
    extractAnchorsFromEntry(entry, rawAnchors);

    if (entry.bucket === 'terrain' || entry.bucket === 'other') {
      extractMacroReliefFromText(entry.content, macroRelief, seenReliefCues);
    }
    if (
      entry.bucket === 'transport' ||
      entry.content.includes('↔') ||
      entry.content.includes('→') ||
      entry.content.includes('->')
    ) {
      extractRoutesAndSpeedHints(entry, rawRoutes, speedHints);
    }
  }

  const canvasScale = finalizeScaleInfo(scaleAcc);
  const anchors = deduplicateAnchors(rawAnchors);
  const routes = deduplicateRoutes(rawRoutes);

  // Deduplicated known places (prioritizing anchors, routes, polities, cities, landmarks)
  const knownPlaces: string[] = [];
  const seenPlaceKeys = new Set<string>();
  const addKnownPlace = (raw: string) => {
    const clean = stripParentheticalTags(raw).trim();
    if (clean.length < 2 || clean.length > 26 || GENERIC_NON_PLACE_WORDS.has(clean)) return;
    const key = normalizeNameKey(clean);
    if (!key || seenPlaceKeys.has(key)) return;
    seenPlaceKeys.add(key);
    knownPlaces.push(clean);
  };

  for (const a of anchors) addKnownPlace(a.name);
  for (const r of routes) {
    addKnownPlace(r.fromName);
    addKnownPlace(r.toName);
  }
  for (const e of [...buckets.polities, ...buckets.cities, ...buckets.terrain]) {
    if (!e.parentName) {
      addKnownPlace(e.cleanTitle);
    }
    if (knownPlaces.length >= 240) break;
  }

  // Minor settlements pool for `populateEraRuralSettlements({ preferredNames })`
  const minorSettlementNames: string[] = [];
  const seenMinorKeys = new Set<string>();
  const addMinorName = (raw: string) => {
    const clean = stripParentheticalTags(raw).trim();
    if (clean.length < 2 || clean.length > 18 || GENERIC_NON_PLACE_WORDS.has(clean)) return;
    const key = normalizeNameKey(clean);
    if (!key || seenMinorKeys.has(key)) return;
    seenMinorKeys.add(key);
    minorSettlementNames.push(clean);
  };

  for (const a of anchors) {
    if (MINOR_SETTLEMENT_ANCHOR_KINDS.has(a.kind)) {
      addMinorName(a.name);
    }
  }
  for (const e of [...buckets.cities, ...buckets.landmarks]) {
    const title = stripParentheticalTags(e.cleanTitle);
    if (/(?:村|镇|堡|关|营|哨|驿|渡|寨|屯|遗址|遗迹)$/.test(title)) {
      addMinorName(title);
    }
    if (minorSettlementNames.length >= 80) break;
  }

  const bucketCounts: Record<WorldbookCategoryBucket, number> = {
    terrain: buckets.terrain.length,
    polities: buckets.polities.length,
    cities: buckets.cities.length,
    landmarks: buckets.landmarks.length,
    transport: buckets.transport.length,
    other: buckets.other.length,
  };

  return {
    sourceName,
    sourceFormat,
    totalRawEntries,
    filteredOutCount,
    entryCount: entries.length,
    entries,
    buckets,
    bucketCounts,
    ...(canvasScale ? { canvasScale } : {}),
    anchors,
    routes,
    macroRelief,
    speedHints,
    knownPlaces,
    minorSettlementNames,
    parseMs: Math.max(0, round2(nowMs() - startedAt)),
  };
}

/* -------------------------------------------------------------------------- */
/* 7. Deep Per-City Aggregation (`queryWorldbookForCity`, default 36 entries) */
/* -------------------------------------------------------------------------- */

function countOccurrences(haystackLower: string, needleLower: string): number {
  if (!needleLower) return 0;
  let count = 0;
  let pos = 0;
  while (pos < haystackLower.length) {
    const idx = haystackLower.indexOf(needleLower, pos);
    if (idx < 0) break;
    count += 1;
    pos = idx + needleLower.length;
    if (count >= 10) break;
  }
  return count;
}

function inferMonumentalStreetStyleFromName(name: string): MonumentalStreetStyle {
  const clean = name.trim();
  if (/(?:高架桥|空中长廊|天廊|栈道|水渠)$/.test(clean)) return 'viaduct';
  if (/(?:拱桥|大桥|长桥|虹桥|天桥|浮桥|栈桥)$/.test(clean)) return 'monumental_bridge';
  if (/(?:奇观大道|大道|御道)$/.test(clean)) return 'grand_avenue';
  return 'normal';
}

function inferStreetWidthMetersFromStyle(
  name: string,
  style: MonumentalStreetStyle,
): number | undefined {
  if (style === 'monumental_bridge') {
    if (/(?:大桥|虹桥)$/.test(name)) return 28;
    if (/(?:浮桥|栈桥|天桥)$/.test(name)) return 24;
    return 26;
  }
  if (style === 'viaduct') {
    return /(?:高架桥|空中长廊|天廊)$/.test(name) ? 24 : 22;
  }
  if (style === 'grand_avenue') {
    return /(?:奇观大道|御道)$/.test(name) ? 22 : 20;
  }
  return undefined;
}

function inferStreetKindFromName(
  name: string,
): NonNullable<CityNamedStreetSpec['kind']> {
  if (/铁道|轨道|铁路|轻轨/.test(name)) return 'rail';
  if (/暗巷|巷|弄|胡同/.test(name)) return 'alley';
  if (/小路|土路|林道|乡道/.test(name)) return 'dirt_path';
  if (/(?:拱桥|大桥|长桥|天桥|虹桥|浮桥|栈桥|高架桥|空中长廊|天廊|奇观大道|大道|御道|大街|长街|大路|主街|礼仪|通衢)$/.test(name)) {
    return 'arterial';
  }
  return 'street';
}

function cleanStreetEndpointName(raw: string): string | undefined {
  const s = raw
    .trim()
    .replace(/^[「『“"'`《【[\s]+/, '')
    .replace(/^(?:横跨|跨过|穿过|位于|坐落于|紧邻|毗邻|从|自|由|将|把|北起|南起|东起|西起)+/, '')
    .replace(/[，,。；;！？!?（(【[].*$/, '')
    .replace(
      /的(?:魔法奇观|宏伟建筑|宏伟通道|古老石桥|石砌大桥|交通枢纽|重要通道|奇观|桥梁|大道|建筑|区域|一带|地区|两侧|两岸).*$/,
      '',
    )
    .replace(/(?:之间|两岸|两侧|一带|附近|周边|等处|等地|等等)$/, '')
    .replace(/^[的之\s]+|[的之\s」』”"'`》】\]]+$/g, '')
    .trim();
  const maxLen = /^[A-Za-z0-9' -]+$/.test(s) ? 28 : 16;
  if (s.length < 2 || s.length > maxLen) return undefined;
  if (/^(?:两侧|两岸|两地|两区|双方|彼此|这里|那里|东西|南北)$/.test(s)) return undefined;
  return s;
}

function extractStreetEndpointsFromText(
  text: string,
): { connectsFrom?: string; connectsTo?: string } {
  if (!text) return {};
  const patterns: RegExp[] = [
    /(?:横跨[^，,。；;\r\n]{0,20}?)?(?:连接|连通|衔接|沟通|贯通)\s*([^与和及至到，,。；;\r\n]{2,20}?)\s*(?:与|和|及|至|到)\s*([^，,。；;！？!?\r\n）)]{2,24})/,
    /(?:北起|南起|东起|西起|起自|自)\s*([^，,。；;至到抵\r\n]{2,18}?)[，,\s]*(?:北至|南至|东至|西至|直抵|直通|通往|至|到|抵)\s*([^，,。；;！？!?\r\n）)]{2,22})/,
    /\b(?:connects?|connecting|links?|linking)\s+([A-Za-z0-9' -]{2,28}?)\s+(?:and|to|with)\s+([A-Za-z0-9' -]{2,28}?)(?=[.,;!?\r\n)]|$)/i,
  ];
  for (const rx of patterns) {
    const m = rx.exec(text);
    if (!m) continue;
    const from = cleanStreetEndpointName(m[1]);
    const to = cleanStreetEndpointName(m[2]);
    if (from && to && from !== to) {
      return { connectsFrom: from, connectsTo: to };
    }
  }
  return {};
}

function stripRelationalReferencesForCategory(content: string): string {
  return content
    .replace(
      /(?:连接|连通|衔接|通往|直通|通向|紧邻|毗邻|邻近|临近|跨过|横跨|俯瞰|遥望|远眺|面对|面向|对面是|对面为|隔壁是|隔壁为|旁边是|旁为|紧挨着?|背靠|面临|依傍|隔河相望|正对)[^。；;！？!?\r\n，,]{0,40}/g,
      ' ',
    )
    .replace(
      /(?:位于|坐落于|建于)[^。；;！？!?\r\n，,]{0,20}(?:旁|侧|对面|隔壁|附近|以东|以西|以南|以北|东侧|西侧|南侧|北侧|脚下|之下|之上)/g,
      ' ',
    )
    .replace(
      /\b(?:connects?|connecting|connected\s+to|links?|linking|leading\s+to|adjacent\s+to|next\s+to|beside|overlooks?|overlooking|facing|opposite|across\s+from)\b[^.;!?\r\n,]{0,44}/gi,
      ' ',
    );
}

function stripNeighborLandmarkClausesForCompass(content: string): string {
  return content
    .replace(
      /(?:连接|连通|衔接|通往|直通|通向|紧邻|毗邻|邻近|临近|跨过|横跨|俯瞰|遥望|远眺|面对|面向|对面是|对面为|隔壁是|隔壁为|旁边是|旁为|紧挨着?|背靠|面临|依傍|隔河相望|正对)[^。；;！？!?\r\n，,]{0,40}/g,
      ' ',
    )
    .replace(
      /(?:位于|坐落于|建于)(?!(?:全城|城[东西南北]|内城|外城|中城|宫城|东北|西北|东南|西南))[^。；;！？!?\r\n，,]{0,20}(?:旁|对面|隔壁|附近|以东|以西|以南|以北|脚下|之下|之上)/g,
      ' ',
    )
    .replace(
      /\b(?:connects?|connecting|connected\s+to|links?|linking|leading\s+to|adjacent\s+to|next\s+to|beside|overlooks?|overlooking|facing|opposite|across\s+from)\b[^.;!?\r\n,]{0,44}/gi,
      ' ',
    );
}

function inferLandmarkCategory(name: string, content: string): CityLandmarkCategory {
  const cleanName = name.trim().replace(/[（(][^()（）]*[）)]$/, '').trim();
  // Priority 1: trailing facility head noun wins over mid-string institutional modifiers
  for (const rule of LANDMARK_HEAD_SUFFIX_RULES) {
    if (rule.re.test(cleanName)) return rule.category;
  }
  // Priority 2: broader substring match on the landmark name itself
  for (const rule of LANDMARK_CATEGORY_RULES) {
    if (rule.re.test(cleanName)) return rule.category;
  }
  // Priority 3: anti-bleeding guard before scanning entry body text for category cues
  const sanitizedContent = stripRelationalReferencesForCategory(content.slice(0, 320));
  for (const rule of LANDMARK_CATEGORY_RULES) {
    if (rule.re.test(sanitizedContent)) return rule.category;
  }
  return 'custom';
}

function inferLandmarkRingHint(title: string, content: string): CityLandmarkRingHint | undefined {
  const combined = `${title} ${content.slice(0, 280)}`;
  if (/(?:宫城|皇城核心|内廷|王宫区|禁城|禁苑|palace\s*(?:ring|district|quarter))/i.test(combined)) {
    return 'palace';
  }
  if (/(?:内环|内城|核心环|第三环|贵族环|inner\s*(?:ring|wall|city))/i.test(combined)) {
    return 'inner';
  }
  if (/(?:中环|中城|中圈|内郭|第二环|middle\s*(?:ring|wall|city))/i.test(combined)) {
    return 'middle';
  }
  if (/(?:外环|外城|外郭|外圈|第一环|城门外|关厢|outer\s*(?:ring|wall|city))/i.test(combined)) {
    return 'outer';
  }
  return undefined;
}

function extractFirstCleanSentence(content: string, maxLen = 78): string | undefined {
  const compact = content
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^#+\s*/gm, '')
    .replace(/\*\*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!compact) return undefined;
  const endIdx = compact.search(/[。！？!?]/);
  const first = endIdx > 8 && endIdx < maxLen ? compact.slice(0, endIdx + 1) : compact.slice(0, maxLen);
  return first.trim() || undefined;
}

function buildCityStemCandidates(cleanCity: string): string[] {
  const stems: string[] = [];
  const pushStem = (s: string) => {
    const trimmed = s.trim();
    if (trimmed.length >= 2 && !stems.includes(trimmed)) {
      stems.push(trimmed);
    }
  };

  if (
    cleanCity.length >= 4 &&
    /(?:王都|帝都|首都|国都|皇城|王城|圣城|大城|商港|海港|军港|要塞|堡垒)$/.test(cleanCity)
  ) {
    pushStem(cleanCity.slice(0, -2));
  }
  if (cleanCity.length >= 3 && /(?:城|市|都|港|镇|堡)$/.test(cleanCity)) {
    pushStem(cleanCity.slice(0, -1));
  }
  return stems;
}

function cleanCityFeatureName(
  rawName: string,
  options: {
    cityNames: readonly string[];
    parentPolity?: string;
    mode: 'landmark' | 'district' | 'street';
  },
): string {
  const { cityNames, parentPolity, mode } = options;
  let current = stripCityMapSuffixes(rawName)
    .replace(/^[「『“"'`《【[]+|[」』”"'`》】\]]+$/g, '')
    .trim();
  if (!current) return '';

  const cityKeys = new Set(cityNames.map((n) => normalizeNameKey(n)).filter(Boolean));
  const cityLowers = cityNames
    .map((n) => n.trim().toLowerCase())
    .filter((n) => n.length >= 2)
    .sort((a, b) => b.length - a.length);
  const polityClean = parentPolity?.trim() ?? '';
  const polityKey = polityClean ? normalizeNameKey(polityClean) : '';
  const polityLower = polityClean.toLowerCase();

  // 1. Split on hierarchy delimiters (`-`, `—`, `·`, `/`, `：`, `:`, `|`, `→`)
  let parts = current
    .split(/\s*[-—–·：:/／|｜>＞→]\s*/)
    .map((p) => p.replace(/^[「『“"'`]+|[」』”"'`]+$/g, '').trim())
    .filter(Boolean);

  // Also split whitespace-separated segments when the leading token is clearly a polity/city/district prefix
  if (parts.length === 1 && /\s+/.test(parts[0])) {
    const wsParts = parts[0].split(/\s+/).filter(Boolean);
    if (wsParts.length >= 2) {
      const firstSeg = wsParts[0];
      const firstKey = normalizeNameKey(firstSeg);
      const isPrefixToken =
        cityKeys.has(firstKey) ||
        (polityKey && firstKey === polityKey) ||
        POLITY_SEGMENT_SUFFIX_RE.test(firstSeg) ||
        CITY_SEGMENT_SUFFIX_RE.test(firstSeg) ||
        (mode !== 'district' && DISTRICT_SEGMENT_SUFFIX_RE.test(firstSeg));
      if (isPrefixToken) {
        parts = wsParts;
      }
    }
  }

  // Drop trailing generic meta-segments like "-简介" / "-详情"
  while (parts.length > 1 && TRAILING_META_SEGMENT_RE.test(parts[parts.length - 1])) {
    parts.pop();
  }

  // Drop redundant leading polity / city / (for landmarks & streets) district / ring segments
  while (parts.length > 1) {
    const head = parts[0];
    const headKey = normalizeNameKey(head);
    const headLower = head.toLowerCase();
    const matchesCity =
      cityKeys.has(headKey) || cityLowers.some((c) => headLower.includes(c));
    const matchesPolity = Boolean(
      polityKey && (headKey === polityKey || (polityLower.length >= 2 && headLower.includes(polityLower))),
    );
    const isRedundantHierarchy =
      matchesCity ||
      matchesPolity ||
      POLITY_SEGMENT_SUFFIX_RE.test(head) ||
      CITY_SEGMENT_SUFFIX_RE.test(head) ||
      (mode !== 'district' &&
        (DISTRICT_SEGMENT_SUFFIX_RE.test(head) || GENERIC_RING_INDEX_SEG_RE.test(head)));
    if (!isRedundantHierarchy) break;
    parts.shift();
  }

  if (mode !== 'district' && parts.length > 1) {
    const joined = parts.join('·');
    current = joined.length > 10 ? parts[parts.length - 1] : joined;
  } else {
    current = parts.join('·');
  }

  // 2. Strip leading verbs/prepositions on streets
  if (mode === 'street') {
    for (let i = 0; i < 4; i += 1) {
      const m = STREET_LEADING_VERB_RE.exec(current);
      if (!m) break;
      const rem = current.slice(m[0].length).replace(/^[的之\s]+/, '').trim();
      if (rem.length >= 3) {
        current = rem;
      } else {
        break;
      }
    }
  }

  // 3. Strip glued (un-delimited) polity / city / district prefixes
  for (let iter = 0; iter < 5; iter += 1) {
    const prev = current;
    const minRem = mode === 'street' ? 3 : 2;

    if (
      polityLower.length >= 2 &&
      current.toLowerCase().startsWith(polityLower) &&
      current.length - polityLower.length >= minRem
    ) {
      current = current
        .slice(polityLower.length)
        .replace(/^[\s\-—–·：:/／的之]+/, '')
        .trim();
    }

    const curLower = current.toLowerCase();
    // Preserve 2-char bare generic landmark nouns (e.g. keep '云澜王宫', never reduce to bare '王宫'),
    // while still stripping redundant city stems from 3+ char proper/official names (e.g. '银澜议政厅' -> '议政厅')
    const BARE_TWO_CHAR_LANDMARK_RE =
      /^(?:王宫|皇宫|帝宫|宫殿|书院|学院|圣殿|神殿|神庙|教堂|集市|市场|广场|港口|码头|船坞|酒馆|旅店|客栈|工坊|兵营|黑市|车站|医馆|钟楼|城门|高塔|塔楼)$/;
    for (const cLower of cityLowers) {
      if (curLower.startsWith(cLower) && current.length - cLower.length >= minRem) {
        const rem = current
          .slice(cLower.length)
          .replace(/^[\s\-—–·：:/／的之]+/, '')
          .trim();
        if (
          rem.length >= minRem &&
          !(mode === 'landmark' && rem.length === 2 && BARE_TWO_CHAR_LANDMARK_RE.test(rem))
        ) {
          current = rem;
          break;
        }
      }
    }

    if (current.length > 6) {
      const pm = GLUED_POLITY_PREFIX_RE.exec(current);
      if (pm && current.length - pm[1].length >= minRem) {
        current = current
          .slice(pm[1].length)
          .replace(/^[\s\-—–·：:/／的之]+/, '')
          .trim();
      }
    }

    if (mode !== 'district' && current.length > 6) {
      const cm = GLUED_CITY_PREFIX_RE.exec(current);
      if (cm && current.length - cm[1].length >= minRem) {
        current = current
          .slice(cm[1].length)
          .replace(/^[\s\-—–·：:/／的之]+/, '')
          .trim();
      }
    }

    if (mode !== 'district' && current.length > 5) {
      const dm = GLUED_DISTRICT_PREFIX_RE.exec(current);
      if (dm && current.length - dm[0].length >= minRem) {
        const rem = current
          .slice(dm[0].length)
          .replace(/^[\s\-—–·：:/／的之]+/, '')
          .trim();
        if (rem.length >= minRem) {
          current = rem;
        }
      }
    }

    if (mode === 'street') {
      const vm = STREET_LEADING_VERB_RE.exec(current);
      if (vm && current.length - vm[0].length >= 3) {
        const rem = current.slice(vm[0].length).replace(/^[的之\s]+/, '').trim();
        if (rem.length >= 3) {
          current = rem;
        }
      }
    }

    if (current === prev) break;
  }

  // 4. Keep landmark names crisp & concise (strip trailing commentary clauses if overly long)
  current = current
    .replace(/^[\s\-—–·：:/／,，、]+|[\s\-—–·：:/／,，、]+$/g, '')
    .replace(/^[「『“"'`]+|[」』”"'`]+$/g, '')
    .trim();

  if (mode === 'landmark' && current.length > 10) {
    const clauseHead = current.split(/[，,。；;！？!?\s与和及、]+/)[0]?.trim() ?? '';
    if (clauseHead.length >= 2 && clauseHead.length <= 10) {
      current = clauseHead;
    }
  }

  return current;
}

/**
 * Deeply aggregates ALL relevant `cities`, `landmarks`, and `polities` entries for a
 * specific city (default up to 36 entries / ~12,000 chars — NEVER truncating at 8 entries / 2800 chars).
 * Recursively strips map suffixes (`内部详图`/`街道图`/`城池图`/`平面图`/`详图` etc.),
 * merges optional `parentSettlementName` scoring, filters out cross-country comparison / price-list /
 * meta-table noise entries, and strips redundant polity/city/district prefixes from landmarks & streets.
 */
export function queryWorldbookForCity(
  index: WorldbookGeoIndex,
  cityName: string,
  options?: {
    maxEntries?: number;
    parentSettlementName?: string;
    excludeSettlementNames?: string[];
  },
): WorldbookCityQueryResult {
  const trimmedCity = cityName.trim();
  const maxEntries = clamp(
    Math.round(options?.maxEntries ?? DEFAULT_CITY_QUERY_MAX_ENTRIES),
    1,
    120,
  );

  const strippedCity = stripCityMapSuffixes(trimmedCity);
  const strippedParent = options?.parentSettlementName
    ? stripCityMapSuffixes(options.parentSettlementName)
    : '';

  if ((!strippedCity && !strippedParent) || index.entries.length === 0) {
    return {
      cityName: strippedCity || trimmedCity,
      matchedEntries: [],
      totalMatchedCount: 0,
      aggregatedText: '',
      promptForBlueprint: '',
      districts: [],
      districtZones: {},
      streets: [],
      namedStreetHints: [],
      landmarks: [],
    };
  }

  interface QueryTarget {
    clean: string;
    lower: string;
    key: string;
    stems: string[];
  }

  const queryTargets: QueryTarget[] = [];
  let prefixPolityCandidate: string | undefined;

  const pushRawTargetToken = (rawToken: string) => {
    const clean = rawToken.trim();
    if (!clean) return;
    const key = normalizeNameKey(clean);
    if (!key || queryTargets.some((t) => t.key === key)) return;
    queryTargets.push({
      clean,
      lower: clean.toLowerCase(),
      key,
      stems: buildCityStemCandidates(clean),
    });
  };

  const pushTarget = (rawTarget: string, originalWithParens?: string) => {
    const clean = rawTarget.trim();
    if (!clean) return;
    pushRawTargetToken(clean);

    // Handle delimited polity/epithet-prefixed anchor titles (e.g. `皇都·星辉王都`, `星辉帝国-星辉王都`, `星辉王都·帝国皇都`)
    if (/[-—–·：:/／|｜]/.test(clean)) {
      const parts = clean
        .split(/\s*[-—–·：:/／|｜]\s*/)
        .map((p) => p.replace(/^[「『“"'`]+|[」』”"'`]+$/g, '').trim())
        .filter(Boolean);

      while (parts.length > 1 && TRAILING_META_SEGMENT_RE.test(parts[parts.length - 1])) {
        parts.pop();
      }

      if (parts.length >= 2) {
        const isUsableCitySeg = (seg: string): boolean =>
          seg.length >= 2 &&
          !GENERIC_NON_PLACE_WORDS.has(seg) &&
          !TRAILING_META_SEGMENT_RE.test(seg) &&
          !GENERIC_CITY_PREFIX_OR_EPITHET_RE.test(seg) &&
          !POLITY_SEGMENT_SUFFIX_RE.test(seg);

        let chosenIdx = -1;
        for (let i = parts.length - 1; i >= 0; i -= 1) {
          if (isUsableCitySeg(parts[i])) {
            chosenIdx = i;
            break;
          }
        }
        if (chosenIdx >= 0) {
          pushRawTargetToken(parts[chosenIdx]);
          // Capture any leading polity segment before the base city for prefix cleaning
          for (let i = 0; i < chosenIdx; i += 1) {
            if (!prefixPolityCandidate && POLITY_SEGMENT_SUFFIX_RE.test(parts[i])) {
              prefixPolityCandidate = parts[i];
              break;
            }
          }
        }
      } else if (parts.length === 1 && parts[0] !== clean) {
        pushRawTargetToken(parts[0]);
      }
    }

    // If the outer title was a bare generic epithet with the true city name inside parens (e.g. `皇都（星辉王都）`), extract it too
    if (originalWithParens && GENERIC_CITY_PREFIX_OR_EPITHET_RE.test(clean)) {
      const parenMatch = /[（(]([^()（）]{2,18})[）)]/.exec(originalWithParens);
      if (parenMatch) {
        const inner = stripCityMapSuffixes(parenMatch[1]);
        if (
          inner.length >= 2 &&
          !GENERIC_NON_PLACE_WORDS.has(inner) &&
          !GENERIC_CITY_PREFIX_OR_EPITHET_RE.test(inner)
        ) {
          pushRawTargetToken(inner);
        }
      }
    }
  };

  pushTarget(strippedCity || trimmedCity, trimmedCity);
  if (strippedParent) {
    pushTarget(strippedParent, options?.parentSettlementName);
  }

  // Infer parent polity from worldbook anchors when available (helps strip polity prefixes cleanly)
  const targetKeySet = new Set(queryTargets.map((t) => t.key));
  const targetStemKeySet = new Set<string>();
  for (const t of queryTargets) {
    targetStemKeySet.add(t.key);
    for (const st of t.stems) {
      const sk = normalizeNameKey(st);
      if (sk.length >= 2) targetStemKeySet.add(sk);
    }
  }
  const isTargetRelatedName = (raw: string | undefined): boolean => {
    if (!raw) return false;
    const clean = stripCityMapSuffixes(stripParentheticalTags(raw)).trim();
    if (!clean) return false;
    const key = normalizeNameKey(clean);
    if (key && targetKeySet.has(key)) return true;
    const lower = clean.toLowerCase();
    for (const t of queryTargets) {
      if (lower === t.lower || lower.includes(t.lower)) return true;
      for (const st of t.stems) {
        const sl = st.toLowerCase();
        if (
          sl.length >= 2 &&
          (lower === sl ||
            lower.startsWith(`${sl}-`) ||
            lower.startsWith(`${sl}—`) ||
            lower.startsWith(`${sl}·`) ||
            lower.startsWith(`${sl}都`) ||
            lower.startsWith(`${sl}城`) ||
            lower.startsWith(`${sl}港`))
        ) {
          return true;
        }
      }
    }
    return false;
  };

  const excludedFullKeys = new Set<string>();
  const excludedBaseKeys = new Set<string>();
  const registerExcludedSettlement = (rawExcl: string) => {
    if (typeof rawExcl !== 'string') return;
    const strippedExcl = stripCityMapSuffixes(stripParentheticalTags(rawExcl)).trim();
    if (!strippedExcl || isTargetRelatedName(strippedExcl)) return;
    const fullKey = normalizeNameKey(strippedExcl);
    if (!fullKey || fullKey.length < 2 || targetKeySet.has(fullKey)) return;
    excludedFullKeys.add(fullKey);
    if (SETTLEMENT_SUFFIX_RE.test(strippedExcl) && strippedExcl.length >= 3) {
      const base = strippedExcl.slice(0, -1).trim();
      const baseKey = normalizeNameKey(base);
      if (
        baseKey.length >= 2 &&
        !targetKeySet.has(baseKey) &&
        !targetStemKeySet.has(baseKey) &&
        !GENERIC_NON_PLACE_WORDS.has(base)
      ) {
        excludedBaseKeys.add(baseKey);
      }
    }
  };

  for (const rawExcl of options?.excludeSettlementNames ?? []) {
    registerExcludedSettlement(rawExcl);
  }

  // Auto-populate sibling non-target worldbook settlements from anchors & city entries
  // so external towns/villages/cities never leak into the active city even without caller options
  const SIBLING_SETTLEMENT_ANCHOR_KINDS = new Set<WorldbookAnchorKind>([
    'capital',
    'city',
    'town',
    'village',
    'fortress',
    'port',
  ]);
  for (const anchor of index.anchors) {
    if (!SIBLING_SETTLEMENT_ANCHOR_KINDS.has(anchor.kind)) continue;
    if (isTargetRelatedName(anchor.name) || isTargetRelatedName(anchor.parentName)) continue;
    registerExcludedSettlement(anchor.name);
  }
  const DISTRICT_OR_LM_TAG_RE = /^[[【]\s*(?:分区|城区|街区|地标|建筑|区域|街道)/;
  const SIBLING_CITY_ENTRY_SUFFIX_RE = /(?:城|镇|村|港|堡|都|乡|县|郡|省)$/;
  for (const entry of index.buckets.cities) {
    if (DISTRICT_OR_LM_TAG_RE.test(entry.title.trim())) continue;
    if (isTargetRelatedName(entry.cleanTitle) || isTargetRelatedName(entry.parentName)) continue;
    const rawClean = stripCityMapSuffixes(stripParentheticalTags(entry.cleanTitle)).trim();
    if (!rawClean) continue;
    const parts = rawClean
      .split(/\s*[-—–·：:/／|｜]\s*/)
      .map((p) => p.trim())
      .filter((p) => p.length > 0 && !TRAILING_META_SEGMENT_RE.test(p));
    const candidate = parts.length > 0 ? parts[parts.length - 1] : rawClean;
    if (
      candidate.length >= 2 &&
      candidate.length <= 12 &&
      SIBLING_CITY_ENTRY_SUFFIX_RE.test(candidate) &&
      !isTargetRelatedName(candidate)
    ) {
      registerExcludedSettlement(candidate);
    }
  }

  const isExcludedExternalName = (rawCandidate: string): boolean => {
    if (excludedFullKeys.size === 0) return false;
    const clean = stripCityMapSuffixes(stripParentheticalTags(rawCandidate)).trim();
    if (!clean) return false;
    const key = normalizeNameKey(clean);
    if (!key || targetKeySet.has(key)) return false;
    if (excludedFullKeys.has(key)) return true;
    if (key.length >= 3 && excludedBaseKeys.has(key)) return true;
    if (SETTLEMENT_SUFFIX_RE.test(clean) && clean.length >= 3) {
      const baseKey = normalizeNameKey(clean.slice(0, -1));
      if (baseKey.length >= 2 && !targetKeySet.has(baseKey) && excludedBaseKeys.has(baseKey)) {
        return true;
      }
    }
    return false;
  };

  let inferredParentPolity: string | undefined;
  for (const anchor of index.anchors) {
    if (anchor.parentName && targetKeySet.has(normalizeNameKey(anchor.name))) {
      inferredParentPolity = anchor.parentName.trim();
      break;
    }
  }
  if (!inferredParentPolity && prefixPolityCandidate) {
    inferredParentPolity = prefixPolityCandidate;
  }

  const candidatePool = [
    ...index.buckets.cities,
    ...index.buckets.landmarks,
    ...index.buckets.polities,
    ...index.buckets.other,
  ];

  const scoreEntryForTarget = (
    entry: WorldbookIndexedEntry,
    target: QueryTarget,
  ): number => {
    const cleanTitle = stripCityMapSuffixes(entry.cleanTitle) || entry.cleanTitle;
    const titleLower = cleanTitle.toLowerCase();
    const titleKey = normalizeNameKey(stripParentheticalTags(cleanTitle));
    const parentLower = entry.parentName?.toLowerCase() ?? '';
    const contentLower = entry.content.toLowerCase();
    const titleParts = cleanTitle
      .split(/\s*[-—–·：:/／|｜]\s*/)
      .map((p) => p.trim().toLowerCase())
      .filter(Boolean);

    let score = 0;

    // 1. Direct title match (exact city or overview entry ALWAYS ranks above minor sub-buildings)
    const targetPosInTitle = titleLower.indexOf(target.lower);
    const afterTargetInTitle =
      targetPosInTitle >= 0 ? titleLower.slice(targetPosInTitle + target.lower.length) : '';
    const isOverviewTitle =
      targetPosInTitle >= 0 &&
      /^[\s\-—–·：:/／]*(?:总览|概览|概要|全景|简介|布局|结构|城防|规划|城区|全貌|概况|介绍|overview|guide|layout)/i.test(
        afterTargetInTitle,
      );

    if (titleKey === target.key || titleLower === target.lower) {
      score += 180;
    } else if (isOverviewTitle) {
      score += targetPosInTitle === 0 ? 170 : 155;
    } else if (titleParts.length > 1 && titleParts[titleParts.length - 1] === target.lower) {
      score += 165;
    } else if (
      titleLower.startsWith(`${target.lower}-`) ||
      titleLower.startsWith(`${target.lower}—`) ||
      titleLower.startsWith(`${target.lower}·`) ||
      titleLower.startsWith(`${target.lower}：`) ||
      titleLower.startsWith(`${target.lower}:`) ||
      titleLower.startsWith(`${target.lower}（`) ||
      titleLower.startsWith(`${target.lower}(`) ||
      parentLower === target.lower ||
      (titleParts.length > 1 && titleParts.slice(0, -1).includes(target.lower))
    ) {
      score += 95;
    } else if (titleLower.includes(target.lower)) {
      score += 56;
    } else {
      for (const stem of target.stems) {
        const stemLower = stem.toLowerCase();
        if (
          titleLower.startsWith(`${stemLower}-`) ||
          titleLower.startsWith(`${stemLower}—`) ||
          titleLower.startsWith(`${stemLower}·`) ||
          titleLower.startsWith(`${stemLower}都`) ||
          titleLower.startsWith(`${stemLower}城`) ||
          parentLower === stemLower ||
          titleParts.some(
            (part) =>
              part === stemLower ||
              part.endsWith(`${stemLower}都`) ||
              part.endsWith(`${stemLower}城`) ||
              part.endsWith(`${stemLower}王都`) ||
              part.endsWith(`${stemLower}帝都`) ||
              part.endsWith(`${stemLower}皇城`) ||
              part.endsWith(`${stemLower}港`),
          )
        ) {
          score += 64;
          break;
        }
      }
    }

    // 2. Primary & secondary keys
    const exactPrimaryKey = entry.keys.some((k) => normalizeNameKey(k) === target.key);
    const partialPrimaryKey =
      !exactPrimaryKey && entry.keys.some((k) => k.toLowerCase().includes(target.lower));
    const exactSecondaryKey = entry.secondaryKeys.some((k) => normalizeNameKey(k) === target.key);

    if (exactPrimaryKey) score += 70;
    else if (partialPrimaryKey) score += 36;
    if (exactSecondaryKey) score += 48;

    // 3. Parenthetical attribution or strong content reference
    const attrPattern =
      contentLower.includes(`属 ${target.lower}`) ||
      contentLower.includes(`属${target.lower}`) ||
      contentLower.includes(`位于${target.lower}`) ||
      contentLower.includes(`坐落于${target.lower}`) ||
      contentLower.includes(`${target.lower}城内`) ||
      contentLower.includes(`${target.lower}境内`);
    if (attrPattern) {
      score += 44;
    }

    const bodyHits = countOccurrences(contentLower, target.lower);
    if (bodyHits >= 3) score += 32;
    else if (bodyHits === 2) score += 22;
    else if (bodyHits === 1 && (entry.bucket === 'cities' || entry.bucket === 'landmarks')) {
      score += 14;
    }

    return score;
  };

  const scored: Array<{ entry: WorldbookIndexedEntry; score: number }> = [];
  const targetMatchCounts = new Array<number>(queryTargets.length).fill(0);

  for (const entry of candidatePool) {
    // STRICT NOISE FILTERING: never let cross-country comparison / compendium / price-list / meta-table entries match a city!
    if (isCityNoiseTitle(entry.title, entry.cleanTitle)) {
      continue;
    }
    // EXTERNAL SETTLEMENT EXCLUSION FIREWALL: never leak sibling overworld towns/cities into this city
    if (isExcludedExternalName(entry.cleanTitle)) {
      continue;
    }

    let bestTargetScore = 0;
    let matchedTargetNum = 0;
    for (let tIdx = 0; tIdx < queryTargets.length; tIdx += 1) {
      const s = scoreEntryForTarget(entry, queryTargets[tIdx]);
      if (s > 0) {
        matchedTargetNum += 1;
        if (s > bestTargetScore) bestTargetScore = s;
        if (s >= 22) targetMatchCounts[tIdx] += 1;
      }
    }

    if (bestTargetScore <= 0) continue;

    let score = bestTargetScore + (matchedTargetNum > 1 ? 12 : 0);
    const titleKey = normalizeNameKey(stripParentheticalTags(entry.cleanTitle));

    // 4. Bucket relevance adjustments
    if (entry.bucket === 'cities') score += 12;
    else if (entry.bucket === 'landmarks') score += 10;
    else if (entry.bucket === 'polities') {
      // Penalize broad multi-anchor coordinate index tables so real city lore ranks first
      const coordLines = entry.content.match(/\(0\.\d+/g)?.length ?? 0;
      if (coordLines >= 10 && !targetKeySet.has(titleKey)) {
        score -= 35;
      }
    }

    if (score >= 22) {
      scored.push({ entry, score });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.entry.order - b.entry.order);
  const totalMatchedCount = scored.length;
  const matchedEntries = scored.slice(0, maxEntries).map((s) => s.entry);

  // Pick the most productive display city name (highest matched count; ties preserve earliest clean target)
  let bestTargetIdx = 0;
  for (let i = 1; i < queryTargets.length; i += 1) {
    if (targetMatchCounts[i] > targetMatchCounts[bestTargetIdx]) {
      bestTargetIdx = i;
    }
  }
  const effectiveTarget = queryTargets[bestTargetIdx];
  const targetClean = effectiveTarget.clean;

  if (matchedEntries.length === 0) {
    return {
      cityName: targetClean,
      matchedEntries: [],
      totalMatchedCount: 0,
      aggregatedText: '',
      promptForBlueprint: '',
      districts: [],
      districtZones: {},
      streets: [],
      namedStreetHints: [],
      landmarks: [],
    };
  }

  // Collect all city name variants & stems for thorough verbose prefix stripping
  const allCityPrefixVariants: string[] = [];
  for (const t of queryTargets) {
    allCityPrefixVariants.push(t.clean);
    for (const st of t.stems) {
      allCityPrefixVariants.push(st, `${st}都`, `${st}城`, `${st}王都`, `${st}帝都`);
    }
  }

  // Analyze walls, water, morphology, scale, prosperity, districts, streets, landmarks
  // Read full long entries (up to 12,000 chars each) so 3,000+ char multi-district entries are NEVER truncated!
  const combinedCorpus = matchedEntries
    .map((e) => `${e.cleanTitle}\n${e.content.slice(0, 12_000)}`)
    .join('\n');
  const { positiveText: positiveCorpus, negatedSpans: corpusNegatedSpans } =
    maskNegatedClauses(combinedCorpus);

  const isInlandNoSea =
    /(?:内陆无海|无海|不临海|不靠海|远离海岸|非沿海|深居内陆|内陆腹地|内陆(?:城市|王都|帝都|首都|城池)|no\s+sea|landlocked)/i.test(
      combinedCorpus,
    );
  const hasTerraceClue =
    /(?:台地|高地|阶梯|层台|台城|坡地|依山而建|高低错落|高差|起伏|丘陵|highland|terrace|hilltop|tiered)/i.test(
      positiveCorpus,
    );
  const hasAqueductOrBridgeClue =
    /(?:绕经|引水渠|水渠|拱桥|石桥|跨河|渡口|支流|运河|河道|河畔|河岸|aqueduct|canal|arch\s*bridge)/i.test(
      positiveCorpus,
    );

  const hasOuterRing = /(?:外环|外城|外郭|外圈|第一环|outer\s*(?:ring|wall))/i.test(positiveCorpus);
  const hasMidRing = /(?:中环|中城|中圈|内郭|第二环|middle\s*(?:ring|wall))/i.test(positiveCorpus);
  const hasInnerRing = /(?:内环|内城|核心环|宫城|皇城|第三环|inner\s*(?:ring|wall)|palace\s*wall)/i.test(
    positiveCorpus,
  );

  let suggestedWallRings: CityWallRingCount | undefined;
  const explicitWallRingMatch =
    /([一二两双三四五六七八九十\d]+)\s*(?:重|道|环|圈|层)\s*(?:同心)?\s*(?:城墙|城郭|环墙|石墙)/.exec(
      positiveCorpus,
    );
  if (explicitWallRingMatch) {
    const rawTok = explicitWallRingMatch[1].trim();
    const parsedRings = rawTok === '双' ? 2 : parseChineseNumeral(rawTok);
    if (parsedRings !== undefined && parsedRings >= 1) {
      suggestedWallRings = Math.min(3, Math.max(1, Math.round(parsedRings))) as CityWallRingCount;
    }
  }
  if (suggestedWallRings === undefined) {
    if (
      /(?:三重城墙|三环|三层城墙|三道城墙|外郭.*内城.*宫城|外环.*中环.*内环)/i.test(positiveCorpus) ||
      (hasOuterRing && hasMidRing && hasInnerRing)
    ) {
      suggestedWallRings = 3;
    } else if (
      /(?:双重城墙|双环|两重城墙|两道城墙|外城.*内城)/i.test(positiveCorpus) ||
      (hasOuterRing && hasInnerRing)
    ) {
      suggestedWallRings = 2;
    } else if (/(?:无城墙|没有城墙|不设城墙|并无城墙|未建城墙|开放式城市|open\s*city)/i.test(combinedCorpus)) {
      suggestedWallRings = 0;
    } else if (/(?:城墙|城门|瓮城|城垣|石墙|city\s*wall)/i.test(positiveCorpus)) {
      suggestedWallRings = 1;
    }
  }

  let suggestedWaterMode: CityWaterFeatureMode | undefined;
  if (/(?:纵横运河|运河网|水城|运河交错|canal\s*network)/i.test(positiveCorpus)) {
    suggestedWaterMode = 'canal_network';
  } else if (/(?:河心岛|江心岛|分流岛|river\s*island)/i.test(positiveCorpus)) {
    suggestedWaterMode = 'river_island';
  } else if (
    !isInlandNoSea &&
    /(?:弯月港|海湾|海港|深水港|商港|远洋码头|防波堤|出海口|海岸线|coastal\s*harbor)/i.test(
      positiveCorpus,
    )
  ) {
    suggestedWaterMode = 'coastal_harbor';
  } else if (
    hasAqueductOrBridgeClue ||
    /(?:穿城河|穿城大河|横贯.*河|流经.*城|跨河大桥|河畔|河岸|运河|码头|river|canal)/i.test(
      positiveCorpus,
    )
  ) {
    suggestedWaterMode = 'through_river';
  } else if (/(?:护城河|环城河|环城水渠|moat)/i.test(positiveCorpus)) {
    suggestedWaterMode = 'moat_ring';
  } else if (
    isInlandNoSea ||
    corpusNegatedSpans.some((sp) => /(?:运河|河流|大河|河道|水系|护城河|canal|river)/i.test(sp))
  ) {
    suggestedWaterMode = 'none';
  }

  let suggestedMorphology: CityMorphology | undefined;
  if (/(?:棋盘|坊市|中轴对称|东西二市|方正城垣|imperial\s*grid)/i.test(positiveCorpus)) {
    suggestedMorphology = 'imperial_grid';
  } else if (suggestedWaterMode === 'canal_network' || suggestedWaterMode === 'river_island') {
    suggestedMorphology = 'canal_venice';
  } else if (!isInlandNoSea && suggestedWaterMode === 'coastal_harbor') {
    suggestedMorphology = 'crescent_harbor';
  } else if (suggestedWaterMode === 'through_river') {
    suggestedMorphology = 'river_metropolis';
  } else if (suggestedWallRings !== undefined && suggestedWallRings >= 1) {
    suggestedMorphology = 'organic_medieval';
  }

  // Extract distinct districts, streets, and landmarks (with strict noise exclusion & verbose prefix cleaning)
  const districts: string[] = [];
  const seenDistrictKeys = new Set<string>();
  const districtContextByKey = new Map<string, string>();
  const addDistrict = (raw: string, contextText?: string) => {
    const clean = cleanCityFeatureName(raw, {
      cityNames: allCityPrefixVariants,
      parentPolity: inferredParentPolity,
      mode: 'district',
    });
    if (
      clean.length < 2 ||
      clean.length > 14 ||
      isCityNoiseTitle(clean) ||
      SECTION_OVERVIEW_HEADING_RE.test(clean) ||
      NON_PHYSICAL_FEATURE_NAME_RE.test(clean) ||
      GENERIC_NON_PLACE_WORDS.has(clean) ||
      TRAILING_META_SEGMENT_RE.test(clean)
    ) {
      return;
    }
    const key = normalizeNameKey(clean);
    if (
      !key ||
      targetKeySet.has(key) ||
      isExcludedExternalName(clean)
    ) {
      return;
    }
    if (contextText && contextText.trim().length > 0) {
      const prevCtx = districtContextByKey.get(key) ?? '';
      if (prevCtx.length < 240) {
        districtContextByKey.set(key, `${prevCtx} ${contextText.trim()}`.trim().slice(0, 320));
      }
    }
    if (seenDistrictKeys.has(key)) {
      return;
    }
    seenDistrictKeys.add(key);
    districts.push(clean);
  };

  const streets: string[] = [];
  const namedStreetHints: WorldbookCityStreetHint[] = [];
  const seenStreetIdxByKey = new Map<string, number>();
  const addStreet = (
    rawOrHint: string | WorldbookCityStreetHint,
    extra?: Partial<Omit<WorldbookCityStreetHint, 'name'>>,
  ) => {
    const rawName = typeof rawOrHint === 'string' ? rawOrHint : rawOrHint.name;
    const meta = typeof rawOrHint === 'string' ? extra : { ...rawOrHint, ...extra };
    const clean = cleanCityFeatureName(rawName, {
      cityNames: allCityPrefixVariants,
      parentPolity: inferredParentPolity,
      mode: 'street',
    });
    const isLinearWonder = LINEAR_WONDER_SUFFIX_RE.test(clean);
    const maxStreetLen = isLinearWonder ? 16 : 12;
    if (
      clean.length < 3 ||
      clean.length > maxStreetLen ||
      STREET_NOISE_RE.test(clean) ||
      STREET_GENERIC_ONLY_RE.test(clean) ||
      (!isLinearWonder && /[的了着是有在被将把]/.test(clean)) ||
      isCityNoiseTitle(clean) ||
      isExcludedExternalName(clean)
    ) {
      return;
    }
    const key = normalizeNameKey(clean);
    if (!key || targetKeySet.has(key)) return;
    const style = meta?.style ?? inferMonumentalStreetStyleFromName(clean);
    const widthMeters =
      meta?.widthMeters ??
      (style !== 'normal' ? inferStreetWidthMetersFromStyle(clean, style) : undefined);
    const kind = meta?.kind ?? inferStreetKindFromName(clean);
    const nextHint: WorldbookCityStreetHint = {
      name: clean,
      kind,
      ...(style !== 'normal' ? { style } : {}),
      ...(meta?.connectsFrom ? { connectsFrom: meta.connectsFrom } : {}),
      ...(meta?.connectsTo ? { connectsTo: meta.connectsTo } : {}),
      ...(widthMeters !== undefined ? { widthMeters } : {}),
      ...(meta?.ringHint ? { ringHint: meta.ringHint } : {}),
      ...(meta?.summary ? { summary: meta.summary } : {}),
      ...(meta?.sourceEntryUid ? { sourceEntryUid: meta.sourceEntryUid } : {}),
    };
    const existingIdx = seenStreetIdxByKey.get(key);
    if (existingIdx !== undefined) {
      const prev = namedStreetHints[existingIdx];
      namedStreetHints[existingIdx] = {
        ...prev,
        ...(!prev.style && nextHint.style ? { style: nextHint.style } : {}),
        ...(!prev.connectsFrom && nextHint.connectsFrom
          ? { connectsFrom: nextHint.connectsFrom }
          : {}),
        ...(!prev.connectsTo && nextHint.connectsTo ? { connectsTo: nextHint.connectsTo } : {}),
        ...(!prev.widthMeters && nextHint.widthMeters ? { widthMeters: nextHint.widthMeters } : {}),
        ...(!prev.ringHint && nextHint.ringHint ? { ringHint: nextHint.ringHint } : {}),
        ...(!prev.summary && nextHint.summary
          ? { summary: nextHint.summary }
          : nextHint.summary && prev.summary && nextHint.summary.length > prev.summary.length
            ? { summary: nextHint.summary }
            : {}),
      };
      return;
    }
    seenStreetIdxByKey.set(key, streets.length);
    streets.push(clean);
    namedStreetHints.push(nextHint);
  };

  const landmarks: WorldbookCityLandmarkHint[] = [];
  const seenLandmarkKeys = new Set<string>();
  const addLandmark = (lm: WorldbookCityLandmarkHint) => {
    // Reject corrupted names with unmatched or literal bracket artifacts (e.g. "[px")
    if (/[[\]【】]/.test(lm.name)) return;
    // Prefer an explicit non-'center' directional cue in summary over an institutional "中央" ('center') in lm.name
    const nameCompass = extractCompassHint(lm.name);
    const summaryCompass = extractCompassHint(
      stripNeighborLandmarkClausesForCompass(lm.summary ?? ''),
    );
    const detectedCompass =
      lm.compassHint ??
      (nameCompass && nameCompass !== 'center'
        ? nameCompass
        : summaryCompass ?? nameCompass);
    let cleanedName = cleanCityFeatureName(lm.name, {
      cityNames: allCityPrefixVariants,
      parentPolity: inferredParentPolity,
      mode: 'landmark',
    });
    // Route linear monumental bridges / viaducts / corridors / grand avenues FIRST to namedStreets (NEVER landmarks!)
    if (LINEAR_WONDER_SUFFIX_RE.test(cleanedName)) {
      const endpoints = extractStreetEndpointsFromText(lm.summary ?? '');
      addStreet(cleanedName, {
        ...endpoints,
        ringHint: lm.ringHint,
        summary: lm.summary,
        sourceEntryUid: lm.sourceEntryUid,
      });
      return;
    }
    if (isExcludedExternalName(cleanedName) || /(?:镇|村|乡|县|郡|省)$/.test(cleanedName)) {
      return;
    }
    const hasPhysicalBuildingSuffix =
      /(?:官署|衙署|府|院|馆|阁|堂|殿|宫|楼|塔|坊|铺|站|营|署|所|市|行|庄|堡|祠|庙|寺|场|栈|厅|司|局|库|仓|门|关|台|苑|园|窑|厂|炉|港|坞|陵|墓|坛|祠)$/.test(
        cleanedName,
      );
    // Smart semantic truncation for overly long authentic building names (never left-chop proper heads)
    if (cleanedName.length > 14 && (hasPhysicalBuildingSuffix || lm.category !== 'custom')) {
      cleanedName = smartTruncateLandmarkName(cleanedName, 14);
    }
    if (
      cleanedName.length < 2 ||
      cleanedName.length > 14 ||
      isCityNoiseTitle(cleanedName) ||
      SECTION_OVERVIEW_HEADING_RE.test(cleanedName) ||
      (!hasPhysicalBuildingSuffix && NON_PHYSICAL_FEATURE_NAME_RE.test(cleanedName)) ||
      GENERIC_NON_PLACE_WORDS.has(cleanedName) ||
      TRAILING_META_SEGMENT_RE.test(cleanedName)
    ) {
      return;
    }
    const key = normalizeNameKey(cleanedName);
    if (!key || targetKeySet.has(key) || seenLandmarkKeys.has(key)) return;
    seenLandmarkKeys.add(key);
    landmarks.push({
      ...lm,
      name: cleanedName,
      ...(detectedCompass ? { compassHint: detectedCompass } : {}),
    });
  };

  const findColonOutsideBrackets = (text: string): number => {
    let depth = 0;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (ch === '[' || ch === '【' || ch === '(' || ch === '（') {
        depth += 1;
      } else if (ch === ']' || ch === '】' || ch === ')' || ch === '）') {
        depth = Math.max(0, depth - 1);
      } else if (depth === 0 && (ch === ':' || ch === '：')) {
        return i;
      }
    }
    return -1;
  };

  const splitOutsideParens = (rawValue: string): string[] => {
    const out: string[] = [];
    let buf = '';
    let depth = 0;
    for (let i = 0; i < rawValue.length; i += 1) {
      const ch = rawValue[i];
      if (ch === '(' || ch === '（' || ch === '[' || ch === '【' || ch === '「' || ch === '『') {
        depth += 1;
        buf += ch;
      } else if (
        ch === ')' ||
        ch === '）' ||
        ch === ']' ||
        ch === '】' ||
        ch === '」' ||
        ch === '』'
      ) {
        depth = Math.max(0, depth - 1);
        buf += ch;
      } else if (
        depth === 0 &&
        (ch === '；' ||
          ch === ';' ||
          ch === '、' ||
          ch === '/' ||
          ch === '／' ||
          ch === '，' ||
          ch === ',' ||
          ch === '|' ||
          ch === '｜')
      ) {
        const piece = buf.trim();
        if (piece) out.push(piece);
        buf = '';
      } else {
        buf += ch;
      }
    }
    const tail = buf.trim();
    if (tail) out.push(tail);
    return out;
  };

  const stripLeadingVerboseItemPrefix = (rawItem: string): string =>
    rawItem
      .replace(/^(?:[-*•·+]\s*)/, '')
      .replace(/\*\*/g, '')
      .replace(/^(?:例如|比如|譬如|包括|包含|主要有|设有|建有|拥有|常见|分布着|坐落着|位于|如|及|以及|还有|含)\s*/g, '')
      .replace(/[。！!？?等]+$/g, '')
      .trim();

  const inferDistrictRingFromSemantics = (
    heading: string,
    rawDescriptor: string,
  ): CityLandmarkRingHint | undefined => {
    const text = `${heading} ${rawDescriptor}`;
    if (
      /(?:王宫|皇宫|帝宫|宫殿|宫城|皇城|内廷|禁城|禁苑|紫禁|御苑|王室|皇室|元首|最高法院|大法院|最高议政|palace|imperial\s*core|royal)/i.test(
        text,
      )
    ) {
      return 'palace';
    }
    if (
      /(?:内城|内环|核心环|贵族|官署|政务|行政|议会|议政|枢密|元老|部省|学院|学宫|大学|圣殿|大教堂|神殿|神庙|教堂|图书馆|档案馆|academy|cathedral|chancery|noble|inner\s*(?:ring|wall|city))/i.test(
        text,
      )
    ) {
      return 'inner';
    }
    if (/(?:中城|中环|中圈|内郭|商会总|行会总|middle\s*(?:ring|wall|city))/i.test(text)) {
      return 'middle';
    }
    if (
      /(?:外城|外环|外郭|外圈|关厢|集市|市集|商业|商贸|交易|市场|工坊|匠作|锻造|手工|公会|酒馆|旅店|客栈|黑市|暗市|暗巷|贫民|平民|下城|码头|货栈|仓库|城门|兵营|卫戍|军营|market|workshop|guild|tavern|inn|black\s*market|outer\s*(?:ring|wall|city))/i.test(
        text,
      )
    ) {
      return 'outer';
    }
    return undefined;
  };

  const inferLandmarkRingFromCategory = (
    category: CityLandmarkCategory,
  ): CityLandmarkRingHint | undefined => {
    if (category === 'palace') return 'palace';
    if (category === 'academy' || category === 'cathedral' || category === 'library') {
      return 'inner';
    }
    if (
      category === 'market' ||
      category === 'smith' ||
      category === 'adventurer_guild' ||
      category === 'alchemy_guild' ||
      category === 'tavern' ||
      category === 'inn' ||
      category === 'black_market' ||
      category === 'guardhouse' ||
      category === 'harbor' ||
      category === 'station'
    ) {
      return 'outer';
    }
    return undefined;
  };

  const NON_DISTRICT_SECTION_TITLE_RE =
    /^(?:总览|概览|概要|简介|介绍|说明|备注|背景|历史|沿革|地理|地形|水系|地理与水利|水利|气候|交通|路线|交通与方位|方位|比例尺|坐标|规则|注意事项|目录|索引|总结|小结|城防|治安|经济|文化|宗教|人口|建筑风格|城市布局|整体格局|整体布局|城市概览)$/;

  const parseDistrictHeadingLine = (
    rawLine: string,
  ): { cleanName: string; descriptor: string } | null => {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.length > 160) return null;

    // Pattern A: `1. 【XX区（...）】` / `1、【XX区】` / `【1. XX区】` / `① 【XX区】`
    const mNumBracket =
      /^(?:[-*•·]\s*)?(?:\d+\s*[.、)）]\s*|（\d+）\s*|\(\d+\)\s*|[①②③④⑤⑥⑦⑧⑨⑩⑪⑫]\s*)?[[【]\s*([^\]】]+?)\s*[\]】]\s*[:：\-—]?\s*(.*)$/.exec(
        trimmed,
      );
    // Pattern B: `一、XX区（...）` / `二、XX区`
    const mCnNum =
      /^(?:[一二三四五六七八九十百]{1,3})\s*[、.．]\s*(?:\*\*)?([^:：*]{2,42})(?:\*\*)?\s*[:：]?\s*$/.exec(
        trimmed,
      );
    // Pattern C: `### XX区（...）` / `#### XX区`
    const mMd = /^#{2,6}\s*(?:\d+[.、)）]\s*)?(.+?)\s*#*$/.exec(trimmed);
    // Pattern D: `**1. XX区（...）**` / `**XX区**`
    const mBold =
      /^(?:[-*•·]\s*)?\*\*\s*(?:\d+[.、)）]\s*)?([^*]{2,48}?)\s*\*\*\s*[:：]?\s*$/.exec(trimmed);
    // Pattern E: `- 紫宸宫廷区：描述...` / `- 南渠贫民窟：描述...` (bullet-colon district line)
    const mBulletDistrict =
      /^(?:[-*•·]\s+)(?:\d+[.、)）]\s*)?([^:：\s]{2,18}(?:区|环|坊|园|苑|邸|港|关|厢|湾|岛|台|城|市|带|郭|坞|棚户|市集|窟))\s*[:：]\s*(.+)$/.exec(
        trimmed,
      );

    const rawCandidate =
      mNumBracket?.[1] ?? mCnNum?.[1] ?? mMd?.[1] ?? mBold?.[1] ?? mBulletDistrict?.[1] ?? null;
    if (!rawCandidate) return null;
    const isExplicitDistrictShape = Boolean(
      mNumBracket ||
        mCnNum ||
        mBulletDistrict ||
        /(?:区|环|坊|园|苑|邸|港|关|厢|湾|岛|台|城|市|带|坞|棚户|市集|窟)$/.test(
          stripParentheticalTags(rawCandidate),
        ),
    );
    if (!isExplicitDistrictShape) return null;

    const inner = rawCandidate
      .trim()
      .replace(/^(?:\d+\s*[.、)）]\s*|[一二三四五六七八九十]{1,2}\s*[、.．]\s*|[①②③④⑤⑥⑦⑧⑨⑩⑪⑫]\s*)/, '')
      .replace(/\*\*/g, '')
      .trim();

    // Capture parenthetical descriptor before stripping
    const parenMatches = inner.match(/[（(]([^()（）]*)[）)]/g) ?? [];
    const descriptorParts = parenMatches.map((p) => p.slice(1, -1).trim());
    if (mNumBracket?.[2]) descriptorParts.push(mNumBracket[2].trim());
    if (mBulletDistrict?.[2]) descriptorParts.push(mBulletDistrict[2].trim());
    const descriptor = descriptorParts.join(' ');

    const cleanName = stripParentheticalTags(inner)
      .replace(/[:：\-—·\s]+$/g, '')
      .trim();

    if (
      cleanName.length < 2 ||
      cleanName.length > 14 ||
      NON_DISTRICT_SECTION_TITLE_RE.test(cleanName) ||
      isCityNoiseTitle(cleanName) ||
      SECTION_OVERVIEW_HEADING_RE.test(cleanName) ||
      NON_PHYSICAL_FEATURE_NAME_RE.test(cleanName)
    ) {
      return null;
    }

    // Reject obvious field labels formatted in brackets/bold like `【核心地标】`
    if (/^(?:核心地标|特色地标|特殊地点|主要建筑|代表建筑|街道举例|主要街道|代表街道|街道|地点|地标|地理与水利|水系|水利)$/.test(cleanName)) {
      return null;
    }

    // Must either look like a district name suffix OR be explicitly numbered bracket heading
    const hasDistrictSuffix =
      /(?:区|环|城|坊|园|苑|邸|港|关|厢|湾|岛|台|殿|署|院|街|带|市|郭|坞|棚户|市集|窟)$/.test(cleanName);
    const hasLeadingOrdinal =
      /^(?:\d+\s*[.、)）]|[①②③④⑤⑥⑦⑧⑨⑩⑪⑫]|[一二三四五六七八九十]+\s*[、.．]|【\s*\d+\s*[.、])/.test(
        trimmed,
      );
    if (!hasDistrictSuffix && !hasLeadingOrdinal) return null;

    return { cleanName, descriptor };
  };

  const STRUCTURED_LANDMARK_FIELD_RE =
    /^(?:[-*•·+]\s*)?(?:\*\*)?(?:(?:城内|城中|区内|本城|全城|内城|外城|主要)\s*)?(?:核心地标|特色地标|标志地标|主要地标|特殊地点|重要地点|代表地点|主要建筑|代表建筑|核心建筑|标志建筑|代表性建筑|重点建筑|主要场所|关键地点|地标建筑|地点|地标|建筑)(?:\*\*)?\s*[:：]\s*(.+)$/;
  const STRUCTURED_STREET_FIELD_RE =
    /^(?:[-*•·+]\s*)?(?:\*\*)?(?:(?:城内|城中|区内|本城|全城|内城|外城)\s*)?(?:街道举例|代表街道|主要街道|著名街道|核心街道|道路举例|主要道路|常见街道|街巷举例|街道|街巷|道路)(?:\*\*)?\s*[:：]\s*(.+)$/;
  const STRUCTURED_HYDRO_FIELD_RE =
    /^(?:[-*•·+]\s*)?(?:\*\*)?(?:地理与水利|地形与水利|水系与地理|地理水系|水系|水利|地理|地形|地势|位置与地形)(?:\*\*)?\s*[:：]\s*(.+)$/;

  const sanitizeShortLandmarkToken = (rawItem: string): string => {
    let s = stripLeadingVerboseItemPrefix(rawItem);
    // Strip parenthetical explanations
    s = stripParentheticalTags(s);
    // If item carries `roleLabel: RealName` or `RealName: long description`, pick the concise name
    const cIdx = findColonOutsideBrackets(s);
    if (cIdx > 0) {
      const left = s.slice(0, cIdx).trim();
      const right = s.slice(cIdx + 1).trim();
      if (
        /^(?:地标|核心|特色|建筑|酒馆|旅店|公会|黑市|市场|集市|工坊|神殿|圣殿|学院|图书馆|王宫|皇宫)$/.test(
          left,
        ) &&
        right.length >= 2 &&
        right.length <= 12
      ) {
        s = right;
      } else if (left.length >= 2) {
        s = left;
      }
    }
    // Strip trailing dash commentary
    s = s.split(/\s*[—–]\s*/)[0]?.trim() ?? s;
    s = s.replace(/^[「『“"'`《]+|[」』”"'`》]+$/g, '').trim();
    s = s.replace(/^[:：\-—·\s]+|[:：\-—·\s。！!？?等]+$/g, '').trim();
    if (s.length > 10) {
      const head = s.split(/[，,。；;！？!?\s]+/)[0]?.trim() ?? s;
      if (head.length >= 2 && head.length <= 12) s = head;
    }
    return s;
  };

  for (const entry of matchedEntries) {
    const cleanEntryTitle = stripCityMapSuffixes(entry.cleanTitle) || entry.cleanTitle;
    const isEntryOverview = queryTargets.some((t) => {
      const tl = cleanEntryTitle.toLowerCase();
      const idx = tl.indexOf(t.lower);
      if (idx < 0) return false;
      const tail = tl.slice(idx + t.lower.length).trim();
      return (
        tail.length === 0 ||
        /^[\s\-—–·：:/／]*(?:总览|概览|概要|全景|简介|布局|结构|城防|规划|城区|全貌|概况|介绍|overview|guide|layout)$/i.test(
          tail,
        )
      );
    });

    const childDistrictName = cleanCityFeatureName(cleanEntryTitle, {
      cityNames: allCityPrefixVariants,
      parentPolity: inferredParentPolity,
      mode: 'district',
    });
    const childLandmarkName = cleanCityFeatureName(cleanEntryTitle, {
      cityNames: allCityPrefixVariants,
      parentPolity: inferredParentPolity,
      mode: 'landmark',
    });
    const ringHint = inferLandmarkRingHint(entry.cleanTitle, entry.content);
    const summary = extractFirstCleanSentence(entry.content);
    const entryStreetSummary = extractFirstCleanSentence(entry.content, 160);
    const entryEndpoints = extractStreetEndpointsFromText(entry.content.slice(0, 600));

    if (entry.bucket === 'cities') {
      if (!isEntryOverview && !targetKeySet.has(normalizeNameKey(childDistrictName))) {
        if (LINEAR_WONDER_SUFFIX_RE.test(childLandmarkName)) {
          addStreet(childLandmarkName, {
            ...entryEndpoints,
            ringHint,
            summary: entryStreetSummary,
            sourceEntryUid: entry.uid,
          });
        } else if (/(?:区|环|城|坊|巷|港|关|厢|市|原|湾|岛)$/.test(childDistrictName)) {
          addDistrict(childDistrictName, entry.content.slice(0, 260));
        } else {
          // Could be a landmark placed inside the cities bucket
          const cat = inferLandmarkCategory(childLandmarkName, entry.content);
          if (cat !== 'custom') {
            addLandmark({
              name: childLandmarkName,
              category: cat,
              ...(ringHint ? { ringHint } : {}),
              ...(summary ? { summary } : {}),
              sourceEntryUid: entry.uid,
            });
          } else {
            addDistrict(childDistrictName, entry.content.slice(0, 260));
          }
        }
      }
    } else if (entry.bucket === 'landmarks') {
      if (!isEntryOverview && !targetKeySet.has(normalizeNameKey(childLandmarkName))) {
        if (LINEAR_WONDER_SUFFIX_RE.test(childLandmarkName)) {
          addStreet(childLandmarkName, {
            ...entryEndpoints,
            ringHint,
            summary: entryStreetSummary,
            sourceEntryUid: entry.uid,
          });
        } else {
          addLandmark({
            name: childLandmarkName,
            category: inferLandmarkCategory(childLandmarkName, entry.content),
            ...(ringHint ? { ringHint } : {}),
            ...(summary ? { summary } : {}),
            sourceEntryUid: entry.uid,
          });
        }
      }
    } else if (
      entry.bucket === 'other' &&
      !isEntryOverview &&
      (/[-—–·：:/／]/.test(cleanEntryTitle) ||
        normalizeNameKey(childLandmarkName) !== normalizeNameKey(cleanEntryTitle))
    ) {
      // Poetic child entries titled e.g. `XX国XX都·净羽台` or `XX王都净羽台` without explicit category tags
      if (!targetKeySet.has(normalizeNameKey(childLandmarkName))) {
        if (LINEAR_WONDER_SUFFIX_RE.test(childLandmarkName)) {
          addStreet(childLandmarkName, {
            ...entryEndpoints,
            ringHint,
            summary: entryStreetSummary,
            sourceEntryUid: entry.uid,
          });
        } else if (/(?:区|环|坊|街区|城区)$/.test(childDistrictName)) {
          addDistrict(childDistrictName, entry.content.slice(0, 260));
        } else if (childLandmarkName.length >= 2 && childLandmarkName.length <= 10) {
          addLandmark({
            name: childLandmarkName,
            category: inferLandmarkCategory(childLandmarkName, entry.content),
            ...(ringHint ? { ringHint } : {}),
            ...(summary ? { summary } : {}),
            sourceEntryUid: entry.uid,
          });
        }
      }
    }

    // Deep multi-district structured scan across FULL entry text (handles 3,000+ char single-entry capitals!)
    const bodyLines = entry.content.split(/\r?\n/);
    let currentDistrictName: string | undefined;
    let currentDistrictRing: CityLandmarkRingHint | undefined = ringHint;

    for (const rawLine of bodyLines) {
      const lineTrimmed = rawLine.trim();
      if (!lineTrimmed) continue;

      // 1) District heading line (e.g. `1. 【XX区（...）】`, `【2. XX区】`, `一、XX区`, `### XX区`)
      const districtHeading = parseDistrictHeadingLine(lineTrimmed);
      if (districtHeading) {
        addDistrict(districtHeading.cleanName, districtHeading.descriptor);
        currentDistrictName = districtHeading.cleanName;
        currentDistrictRing =
          inferDistrictRingFromSemantics(
            districtHeading.cleanName,
            districtHeading.descriptor,
          ) ??
          inferLandmarkRingHint(districtHeading.cleanName, districtHeading.descriptor) ??
          ringHint;
        continue;
      }

      // Accumulate first descriptive line(s) under a district heading for accurate zone archetype mapping
      if (
        currentDistrictName &&
        !STRUCTURED_LANDMARK_FIELD_RE.test(lineTrimmed) &&
        !STRUCTURED_STREET_FIELD_RE.test(lineTrimmed) &&
        !STRUCTURED_HYDRO_FIELD_RE.test(lineTrimmed)
      ) {
        const dk = normalizeNameKey(currentDistrictName);
        const prev = districtContextByKey.get(dk) ?? '';
        if (prev.length < 220) {
          districtContextByKey.set(dk, `${prev} ${lineTrimmed.slice(0, 120)}`.trim().slice(0, 320));
        }
      }

      // 2) Structured Landmark field (`核心地标:` / `特殊地点:` / `主要建筑:` / `代表建筑:` / `地点:` / `地标:`)
      const lmFieldMatch = STRUCTURED_LANDMARK_FIELD_RE.exec(lineTrimmed);
      if (lmFieldMatch?.[1] && landmarks.length < 48) {
        const items = splitOutsideParens(lmFieldMatch[1]);
        for (const rawItem of items) {
          if (landmarks.length >= 48) break;
          const cleanItem = sanitizeShortLandmarkToken(rawItem);
          if (cleanItem.length < 2 || cleanItem.length > 28) continue;
          if (/[[\]【】]/.test(cleanItem)) continue;
          if (isCityNoiseTitle(cleanItem)) continue;
          if (LINEAR_WONDER_SUFFIX_RE.test(cleanItem)) {
            if (cleanItem.length > 16) continue;
            const itemEndpoints = extractStreetEndpointsFromText(rawItem);
            const itemDesc =
              /[（(]([^()（）]{3,140})[）)]/.exec(rawItem)?.[1]?.trim() ??
              (currentDistrictName ? `位于${currentDistrictName}` : undefined);
            addStreet(cleanItem, {
              ...itemEndpoints,
              ringHint: currentDistrictRing,
              summary: itemDesc,
              sourceEntryUid: entry.uid,
            });
            continue;
          }
          const cat = inferLandmarkCategory(cleanItem, rawItem);
          const hasHeadFacilityNoun = LANDMARK_HEAD_SUFFIX_RULES.some((r) => r.re.test(cleanItem));
          if (cleanItem.length > 12 && !hasHeadFacilityNoun) continue;
          const itemRing =
            inferDistrictRingFromSemantics(cleanItem, rawItem) ??
            currentDistrictRing ??
            inferLandmarkRingFromCategory(cat);
          const itemSummary =
            /[（(]([^()（）]{3,78})[）)]/.exec(rawItem)?.[1]?.trim() ??
            (currentDistrictName ? `位于${currentDistrictName}` : undefined);
          addLandmark({
            name: cleanItem,
            category: cat,
            ...(itemRing ? { ringHint: itemRing } : {}),
            ...(itemSummary ? { summary: itemSummary.slice(0, 78) } : {}),
            sourceEntryUid: entry.uid,
          });
        }
        continue;
      }

      // 3) Structured Street field (`街道举例:` / `主要街道:` / `街道:`)
      const stFieldMatch = STRUCTURED_STREET_FIELD_RE.exec(lineTrimmed);
      if (stFieldMatch?.[1] && streets.length < 28) {
        const items = splitOutsideParens(stFieldMatch[1]);
        for (const rawItem of items) {
          if (streets.length >= 28) break;
          const cleanSt = sanitizeShortLandmarkToken(rawItem);
          if (cleanSt.length >= 2 && cleanSt.length <= 16) {
            const stEndpoints = extractStreetEndpointsFromText(rawItem);
            const stDesc = /[（(]([^()（）]{3,140})[）)]/.exec(rawItem)?.[1]?.trim();
            addStreet(cleanSt, {
              ...stEndpoints,
              ringHint: currentDistrictRing,
              ...(stDesc ? { summary: stDesc } : {}),
              sourceEntryUid: entry.uid,
            });
          }
        }
        continue;
      }

      // 4) Structured Hydro/Terrain field (`地理与水利:` / `水系:` / `地形:`)
      const hydroFieldMatch = STRUCTURED_HYDRO_FIELD_RE.exec(lineTrimmed);
      if (hydroFieldMatch?.[1]) {
        // Already included in combinedCorpus full scan; skip treating it as a landmark bullet
        continue;
      }

      // 5) Concise bullet lines inside matched city entries for embedded landmark buildings
      if (entry.bucket === 'cities' && landmarks.length < 48 && /^[-*•·]/.test(lineTrimmed)) {
        const bulletBody = lineTrimmed.replace(/^[-*•·]\s*/, '').replace(/\*\*/g, '').trim();
        // Split on `:`/`：` strictly OUTSIDE `[...]`/`【...】`/`(...)` so `[px: 123, 456]` is never cut in half!
        const bColon = findColonOutsideBrackets(bulletBody);
        const rawHead = (bColon > 0 ? bulletBody.slice(0, bColon) : bulletBody).trim();
        const headWithoutMeta = rawHead
          .replace(/[[【][^[\]【】]*[\]】]/g, '')
          .replace(/[（(]\s*\d+(?:\.\d+)?\s*[,，]\s*\d+(?:\.\d+)?\s*[）)]/g, '')
          .trim();
        // Discard any candidate that still contains unmatched brackets/parens
        if (/[[\]【】]/.test(headWithoutMeta)) continue;
        const cleanHead = cleanCityFeatureName(headWithoutMeta, {
          cityNames: allCityPrefixVariants,
          parentPolity: inferredParentPolity,
          mode: 'landmark',
        });
        if (cleanHead.length >= 2 && cleanHead.length <= 16 && !isCityNoiseTitle(cleanHead)) {
          if (LINEAR_WONDER_SUFFIX_RE.test(cleanHead)) {
            const lineEndpoints = extractStreetEndpointsFromText(bulletBody);
            const lineSummary =
              bColon > 0 ? bulletBody.slice(bColon + 1).trim().slice(0, 160) : undefined;
            addStreet(cleanHead, {
              ...lineEndpoints,
              ringHint: inferLandmarkRingHint(rawHead, bulletBody) ?? currentDistrictRing,
              summary: lineSummary,
              sourceEntryUid: entry.uid,
            });
            continue;
          }
          const cat = inferLandmarkCategory(cleanHead, '');
          if (cat !== 'custom' && cleanHead.length <= 12) {
            const lineRing =
              inferLandmarkRingHint(rawHead, bulletBody) ??
              currentDistrictRing ??
              inferLandmarkRingFromCategory(cat);
            const lineSummary =
              bColon > 0 ? bulletBody.slice(bColon + 1).trim().slice(0, 78) : undefined;
            addLandmark({
              name: cleanHead,
              category: cat,
              ...(lineRing ? { ringHint: lineRing } : {}),
              ...(lineSummary ? { summary: lineSummary } : {}),
              sourceEntryUid: entry.uid,
            });
          }
        }
      }
    }

    // Scan entry text for named streets (negation-masked so "没有运河" never leaks as a street)
    if (streets.length < 28) {
      const positiveEntryContent = maskNegatedClauses(entry.content).positiveText;
      let m: RegExpExecArray | null;
      STREET_NAME_EXTRACT_RE.lastIndex = 0;
      while ((m = STREET_NAME_EXTRACT_RE.exec(positiveEntryContent)) !== null) {
        const snippet =
          positiveEntryContent
            .slice(m.index, m.index + m[0].length + 72)
            .split(/[。；;\r\n]/)[0] ?? '';
        const endpoints = extractStreetEndpointsFromText(snippet);
        addStreet(m[1], {
          ...endpoints,
          ringHint,
          sourceEntryUid: entry.uid,
        });
        if (streets.length >= 28) break;
      }
    }
  }

  // Classify target cityScale & prosperity strictly from primary target settlement descriptions
  // (explicit population > explicit target settlement-kind head nouns > structural urban rings/districts).
  // Never inflate a 3,000-pop frontier town merely because >= 4 landmark entries matched or an NPC
  // biography mentions "年轻时曾游历王都" / "来自帝国首都"!
  const primaryEntries = matchedEntries.filter((e) => {
    const ct = stripCityMapSuffixes(e.cleanTitle) || e.cleanTitle;
    const ctl = ct.toLowerCase();
    const isDirectOverview = queryTargets.some((t) => {
      const idx = ctl.indexOf(t.lower);
      if (idx < 0) return false;
      const tail = ctl.slice(idx + t.lower.length).trim();
      return (
        tail.length === 0 ||
        /^[\s\-—–·：:/／]*(?:总览|概览|概要|全景|简介|布局|结构|城防|规划|城区|全貌|概况|介绍|完整设定|设定|overview|guide|layout)/i.test(
          tail,
        ) ||
        (e.bucket === 'cities' && !/^[\s]*[-—–·：:/／]/.test(tail))
      );
    });
    return isDirectOverview;
  });
  const scaleSourceEntries = primaryEntries.length > 0 ? primaryEntries : [matchedEntries[0]];
  const targetAnchor = index.anchors.find((a) => targetKeySet.has(normalizeNameKey(a.name)));
  const primaryRawText = [
    ...scaleSourceEntries.map((e) => `${e.cleanTitle}\n${e.content.slice(0, 4000)}`),
    targetAnchor ? `${targetAnchor.name} ${targetAnchor.rawCategory ?? ''} ${targetAnchor.summary ?? ''}` : '',
  ]
    .filter(Boolean)
    .join('\n');
  const primaryScaleText = stripPeripheralCityReferences(
    maskNegatedClauses(primaryRawText).positiveText,
  );

  // Extract explicit population from primary target text first; fallback to target-anchored sentences
  let targetPopulation = extractPopulationCount(primaryScaleText);
  if (targetPopulation === undefined) {
    const anchoredPopLines: string[] = [];
    for (const e of matchedEntries) {
      if (scaleSourceEntries.includes(e)) continue;
      for (const line of e.content.split(/[。；;\r\n]+/)) {
        if (
          /(?:常住人口|总人口|全城人口|全镇人口|全村人口)/.test(line) ||
          queryTargets.some((t) => line.toLowerCase().includes(t.lower))
        ) {
          anchoredPopLines.push(line);
        }
      }
    }
    if (anchoredPopLines.length > 0) {
      targetPopulation = extractPopulationCount(
        stripPeripheralCityReferences(maskNegatedClauses(anchoredPopLines.join('\n')).positiveText),
      );
    }
  }

  const SMALL_SETTLEMENT_HEAD_RE =
    /(?:边陲小镇|边境小镇|山谷小镇|海滨小镇|贸易小镇|贸易镇|小渔村|渔村|山村|小村|村落|村庄|小镇|集镇|市镇|矿镇|驿镇|村镇|小城|县城|镇子|small\s*town|frontier\s*town|village|hamlet)/i;
  const MEGACITY_HEAD_RE =
    /(?:百万人口|巨都|巨型大都|巨型都市|帝都|大帝都|帝国首都|王国首都|首都|王都|国都|大都会|超大城市|超级都市|巨城|megacity|imperial\s*capital)/i;
  const GRAND_CITY_HEAD_RE =
    /(?:大城|重镇|首府|港都|大都|都城|皇城|都市|grand\s*city)/i;

  const hasSmallSettlementHead = SMALL_SETTLEMENT_HEAD_RE.test(primaryScaleText);
  const hasMegacityHead = MEGACITY_HEAD_RE.test(primaryScaleText);
  const hasGrandCityHead = GRAND_CITY_HEAD_RE.test(primaryScaleText);

  let suggestedCityScale: CityScaleTier;
  if (targetPopulation !== undefined) {
    if (targetPopulation >= 150_000) {
      suggestedCityScale = 'megacity';
    } else if (targetPopulation >= 15_000) {
      suggestedCityScale = 'grand_city';
    } else {
      suggestedCityScale = 'town';
    }
  } else if (hasSmallSettlementHead && !hasMegacityHead) {
    suggestedCityScale = 'town';
  } else if (
    (targetAnchor?.kind === 'town' || targetAnchor?.kind === 'village') &&
    !hasMegacityHead
  ) {
    suggestedCityScale = 'town';
  } else if (hasMegacityHead || targetAnchor?.kind === 'capital') {
    suggestedCityScale = 'megacity';
  } else if (hasGrandCityHead) {
    suggestedCityScale = 'grand_city';
  } else if (/(?:镇|村)$/.test(targetClean) && !/重镇$/.test(targetClean)) {
    suggestedCityScale = 'town';
  } else if (
    suggestedWallRings === 3 ||
    (districts.length >= 6 && (suggestedWallRings ?? 0) >= 2)
  ) {
    suggestedCityScale = 'megacity';
  } else if (districts.length >= 2 || suggestedWallRings === 2) {
    suggestedCityScale = 'grand_city';
  } else {
    suggestedCityScale = 'town';
  }

  let suggestedProsperity: CityProsperityTier;
  if (suggestedCityScale === 'town') {
    suggestedProsperity = /(?:繁华|商贸|集市|热闹|商队|贸易|bustling)/i.test(primaryScaleText)
      ? 'bustling'
      : 'quiet';
  } else if (
    suggestedCityScale === 'megacity' ||
    /(?:寸土寸金|繁华极盛|百万|商业总汇|世界中心|metropolis)/i.test(primaryScaleText)
  ) {
    suggestedProsperity = 'metropolis';
  } else if (
    /(?:繁华|商贸|集市|热闹|商队|bustling)/i.test(primaryScaleText) ||
    districts.length >= 3
  ) {
    suggestedProsperity = 'bustling';
  } else {
    suggestedProsperity = 'quiet';
  }

  // Build compact aggregatedText up to ~12,000 chars across ALL matched entries (up to maxEntries)
  // Allow single long entries up to 6,000 chars instead of chopping them at 900 chars!
  const perEntryBudget = clamp(
    Math.floor((MAX_CITY_AGGREGATED_CHARS - matchedEntries.length * 32) / matchedEntries.length),
    180,
    6000,
  );
  const aggregatedParts: string[] = [];
  let usedChars = 0;
  for (const entry of matchedEntries) {
    const cleanBody = entry.content.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    const snippet =
      cleanBody.length > perEntryBudget
        ? `${cleanBody.slice(0, perEntryBudget - 1).trim()}…`
        : cleanBody;
    const block = `【${entry.cleanTitle}】\n${snippet}`;
    if (usedChars + block.length + 2 > MAX_CITY_AGGREGATED_CHARS) {
      const remaining = MAX_CITY_AGGREGATED_CHARS - usedChars - 2;
      if (remaining > 80) {
        aggregatedParts.push(block.slice(0, remaining));
      }
      break;
    }
    aggregatedParts.push(block);
    usedChars += block.length + 2;
  }
  const aggregatedText = aggregatedParts.join('\n\n');

  // Build structured prompt optimized for 0-cost `parseCityBlueprintPrompt`
  const promptSegments: string[] = [];
  const scaleZh =
    suggestedCityScale === 'megacity'
      ? '巨型大都'
      : suggestedCityScale === 'grand_city'
        ? '繁华大城'
        : '城镇';
  const wallZh =
    suggestedWallRings === 3
      ? '三重城墙'
      : suggestedWallRings === 2
        ? '双重城墙'
        : suggestedWallRings === 1
          ? '单城墙'
          : suggestedWallRings === 0
            ? '无城墙开放布局'
            : '';
  const waterZhMap: Record<CityWaterFeatureMode, string> = {
    auto: '',
    none: '',
    through_river: '穿城大河',
    river_island: '河心岛与分流河道',
    canal_network: '纵横运河水城',
    coastal_harbor: '弯月海湾港口',
    moat_ring: '环形护城河',
  };
  const waterZh = suggestedWaterMode ? waterZhMap[suggestedWaterMode] : '';
  const morphZh = suggestedMorphology === 'imperial_grid' ? '棋盘坊市格局' : '';

  const introPieces = [scaleZh, morphZh, wallZh, waterZh].filter(Boolean);
  const introHeadNoun = suggestedCityScale === 'town' ? '市镇' : '城市';
  promptSegments.push(`${targetClean}是一座${introPieces.join('、')}的${introHeadNoun}。`);
  if (isInlandNoSea) {
    promptSegments.push('内陆无海。');
  }
  if (hasTerraceClue) {
    promptSegments.push('地势特征：台地高地起伏，城池依地势错落布局。');
  }

  // Category cue map matching `parseCityBlueprintPrompt`'s `LANDMARK_KEYWORD_RULES`
  // so landmarks classified from entry body text retain both name & category in 0-cost parsing.
  const parserKeywordCheck: Record<Exclude<CityLandmarkCategory, 'custom'>, { re: RegExp; cue: string }> = {
    palace: {
      re: /(?:大议会厅|议会大厅|市政大厅|总督府|领主城堡|紫宸殿|太极殿|金銮殿|大殿|正殿|王宫|皇宫|帝宫|宫殿|王堡|内堡|主堡|城堡|议会厅|元老院|城主府|市政厅|palace|citadel|castle)/i,
      cue: '王宫',
    },
    alchemy_guild: {
      re: /(?:炼金术师公会|炼金师公会|炼金术公会|炼金公会|炼金工坊|炼金坊|炼金塔|药剂公会|魔药工坊|秘药坊|alchemy\s*guild|alchemist)/i,
      cue: '炼金公会',
    },
    adventurer_guild: {
      re: /(?:冒险者公会|冒险家公会|冒险公会|佣兵公会|赏金猎人公会|猎手公会|委托大厅|adventurer\s*guild)/i,
      cue: '冒险公会',
    },
    inn: {
      re: /(?:旅店|客栈|旅馆|旅社|驿站|宿驿|大饭店|饭店|inn|hostel)/i,
      cue: '旅店',
    },
    tavern: {
      re: /(?:酒馆|酒吧|酒肆|酒楼|酒家|茶馆|tavern|pub)/i,
      cue: '酒馆',
    },
    cathedral: {
      re: /(?:大教堂|大神殿|大圣堂|圣殿|神庙|神殿|教堂|修道院|祭坛|礼拜堂|cathedral|temple)/i,
      cue: '圣殿',
    },
    academy: {
      re: /(?:学院|学宫|大学|法师塔|魔导塔|观星塔|星象塔|研究院|academy|mage\s*tower)/i,
      cue: '学院',
    },
    market: {
      re: /(?:商会|集市|市场|市集|交易所|商馆|交易大厅|拍卖行|钱庄|银行|百货行|market|bazaar|guildhall)/i,
      cue: '商会',
    },
    smith: {
      re: /(?:铁匠|锻造|工坊|兵刃铺|武器店|护甲店|熔炉|铸造厂|smith|forge|workshop)/i,
      cue: '工坊',
    },
    library: {
      re: /(?:图书馆|档案馆|藏书阁|藏书楼|文献馆|书院|library|archive)/i,
      cue: '图书馆',
    },
    harbor: {
      re: /(?:码头|海港|船坞|造船厂|港务局|灯塔|harbor|dock)/i,
      cue: '码头',
    },
    black_market: {
      re: /(?:黑市|地下市场|地下交易所|地下帮派|盗贼公会|刺客公会|暗影帮|走私市场|black\s*market)/i,
      cue: '黑市',
    },
    guardhouse: {
      re: /(?:卫戍营|卫戍所|城防营|守备营|警备所|治安所|兵营|军营|卫所|岗哨|监狱|地牢|guardhouse|barracks)/i,
      cue: '卫戍营',
    },
    hospital: {
      re: /(?:救济院|诊疗所|医馆|医院|诊所|药堂|药铺|圣疗院|hospital|clinic)/i,
      cue: '医馆',
    },
    station: {
      re: /(?:空港|飞艇港|飞艇站|车站|火车站|列车站|枢纽站|station|airship)/i,
      cue: '车站',
    },
  };

  const COMPASS_PROMPT_PREFIX_ZH: Partial<Record<CityCompassHint, string>> = {
    north: '城北的',
    south: '城南的',
    east: '城东的',
    west: '城西的',
    northeast: '城东北的',
    northwest: '城西北的',
    southeast: '城东南的',
    southwest: '城西南的',
  };

  const formatLandmarkToken = (lm: WorldbookCityLandmarkHint): string => {
    const baseName = lm.name.trim();
    const compassPrefix =
      lm.compassHint && lm.compassHint !== 'center'
        ? (COMPASS_PROMPT_PREFIX_ZH[lm.compassHint] ?? '')
        : '';
    if (lm.category === 'custom') return `${compassPrefix}${baseName}`;
    const rule = parserKeywordCheck[lm.category];
    if (rule.re.test(baseName)) return `${compassPrefix}${baseName}`;
    const maxBaseLen = Math.max(2, 14 - rule.cue.length);
    const trimmedBase = baseName.length > maxBaseLen ? baseName.slice(0, maxBaseLen) : baseName;
    return `${compassPrefix}${trimmedBase}${rule.cue}`;
  };

  // Group landmarks by ringHint. Emit `general` FIRST (with `：` colon) BEFORE any ring clauses
  // so `parseCityBlueprintPrompt`'s sticky `activeRingHint` never leaks onto general landmarks!
  const byRing: Record<'outer' | 'middle' | 'inner' | 'palace' | 'general', string[]> = {
    outer: [],
    middle: [],
    inner: [],
    palace: [],
    general: [],
  };
  for (const lm of landmarks.slice(0, 48)) {
    const bucketKey = lm.ringHint ?? 'general';
    byRing[bucketKey].push(formatLandmarkToken(lm));
  }
  if (byRing.general.length > 0) {
    promptSegments.push(`城内重要地标建筑：${byRing.general.join('、')}。`);
  }
  if (streets.length > 0) {
    const formattedStreets = namedStreetHints.slice(0, 24).map((st) =>
      st.connectsFrom && st.connectsTo
        ? `${st.name}（连接${st.connectsFrom}与${st.connectsTo}）`
        : st.name,
    );
    promptSegments.push(`主要命名街道：${formattedStreets.join('、')}。`);
  }
  if (byRing.outer.length > 0) {
    promptSegments.push(`外城有${byRing.outer.join('、')}。`);
  }
  if (byRing.middle.length > 0) {
    promptSegments.push(`中城有${byRing.middle.join('、')}。`);
  }
  if (byRing.inner.length > 0) {
    promptSegments.push(`内城有${byRing.inner.join('、')}。`);
  }
  if (byRing.palace.length > 0) {
    promptSegments.push(`宫城有${byRing.palace.join('、')}。`);
  }
  const districtZones: Record<string, CityUrbanZoneArchetype> = {};
  const ZONE_CUE_ZH: Record<CityUrbanZoneArchetype, string> = {
    slum_tenement: '贫民棚户',
    noble_wealthy: '贵族庄园',
    commercial_bustling: '商业集市',
    royal_civic: '宫廷学府',
    workshop_harbor: '工坊码头',
    residential_middle: '居民坊',
  };
  for (const d of districts) {
    const dk = normalizeNameKey(d);
    const ctxText = districtContextByKey.get(dk);
    districtZones[d] = inferUrbanZoneArchetype(d, ctxText);
  }
  if (districts.length > 0) {
    const formattedDistricts = districts.slice(0, 24).map((d) => {
      const zone = districtZones[d];
      const nameOnlyZone = inferUrbanZoneArchetype(d);
      if (zone && zone !== 'residential_middle' && zone !== nameOnlyZone) {
        return `${d}（${ZONE_CUE_ZH[zone]}）`;
      }
      return d;
    });
    promptSegments.push(`城区有：${formattedDistricts.join('、')}。`);
  }

  return {
    cityName: targetClean,
    matchedEntries,
    totalMatchedCount,
    aggregatedText,
    promptForBlueprint: promptSegments.join('\n'),
    ...(suggestedWallRings !== undefined ? { suggestedWallRings } : {}),
    ...(suggestedWaterMode ? { suggestedWaterMode } : {}),
    ...(suggestedMorphology ? { suggestedMorphology } : {}),
    suggestedCityScale,
    suggestedProsperity,
    districts,
    districtZones,
    streets,
    namedStreetHints,
    landmarks,
  };
}

/* -------------------------------------------------------------------------- */
/* 8. Zero-Cost One-Click World Sculpt Plan from Worldbook                    */
/* -------------------------------------------------------------------------- */

const BIOME_ANCHOR_MAP: Partial<Record<WorldbookAnchorKind, BiomeId>> = {
  forest: 'temperate_forest',
  taiga: 'taiga',
  tropical_forest: 'tropical_forest',
  desert: 'desert',
  wetland: 'wetland',
  tundra: 'tundra',
  snow: 'snow',
  farmland: 'farmland',
  plains: 'grassland',
  mountain: 'mountain',
};

function mapAnchorKindToSettlementKind(kind: WorldbookAnchorKind): SettlementKind | null {
  switch (kind) {
    case 'capital':
    case 'city':
    case 'town':
    case 'village':
    case 'fortress':
    case 'port':
    case 'airport':
    case 'ruin':
    case 'landmark':
      return kind;
    default:
      return null;
  }
}

function defaultImportanceForKind(kind: SettlementKind): number {
  switch (kind) {
    case 'capital':
      return 5;
    case 'city':
      return 4;
    case 'port':
    case 'fortress':
    case 'airport':
      return 3;
    case 'town':
    case 'landmark':
      return 3;
    default:
      return 2;
  }
}

function buildOrganicLakePolygon(center: Vec2, radius: number, seed: number): Vec2[] {
  const pts: Vec2[] = [];
  const count = 10;
  for (let i = 0; i < count; i += 1) {
    const angle = (i / count) * Math.PI * 2;
    const wobble = 0.82 + 0.34 * Math.abs(Math.sin(angle * 2 + seed * 1.37));
    const rx = radius * 1.15 * wobble;
    const ry = radius * 0.82 * wobble;
    pts.push([round2(center[0] + Math.cos(angle) * rx), round2(center[1] + Math.sin(angle) * ry)]);
  }
  return pts;
}

/**
 * Converts a `WorldbookGeoIndex` into a zero-cost one-click geography sculpt plan
 * (`GeographySculptInput` + settlements + realms + preferred intercity route pairs + scale),
 * mapping normalized `(nx, ny)` coordinates into `backdropBounds` (when present) or
 * `[0, 0, sceneWidth, sceneHeight]`.
 *
 * Emits `riverSeedAnchors` for true steepest-descent downhill hydrology inside
 * `sculptGeographyFromFeatures` (never synthetic 3-point arcs) and sets
 * `skipSyntheticRivers: true` whenever `options?.hasBackdrop === true`.
 */
export function buildGeographySculptPlanFromWorldbook(
  index: WorldbookGeoIndex,
  sceneWidth: number,
  sceneHeight: number,
  backdropBounds?: BBox,
  options?: { hasBackdrop?: boolean; forceSculptOnBackdrop?: boolean },
): WorldbookGeographySculptPlan {
  const safeW = Math.max(1, Number.isFinite(sceneWidth) ? sceneWidth : 1600);
  const safeH = Math.max(1, Number.isFinite(sceneHeight) ? sceneHeight : 1000);
  const bounds: BBox = backdropBounds
    ? [
        Math.min(backdropBounds[0], backdropBounds[2]),
        Math.min(backdropBounds[1], backdropBounds[3]),
        Math.max(backdropBounds[0], backdropBounds[2]),
        Math.max(backdropBounds[1], backdropBounds[3]),
      ]
    : [0, 0, safeW, safeH];

  const bx0 = bounds[0];
  const by0 = bounds[1];
  const bw = Math.max(1, bounds[2] - bx0);
  const bh = Math.max(1, bounds[3] - by0);
  const diag = Math.hypot(bw, bh);
  const safeSemanticOnly =
    options?.hasBackdrop === true && !options?.forceSculptOnBackdrop;

  const toWorld = (nx: number, ny: number): Vec2 => [
    round2(bx0 + clamp(nx, 0, 1) * bw),
    round2(by0 + clamp(ny, 0, 1) * bh),
  ];

  const elevationAnchors: SculptElevationAnchor[] = [];
  const biomeZones: SculptBiomeZone[] = [];
  const riverSeedAnchors: Array<{ name?: string; position: Vec2 }> = [];
  const lakes: Array<{ name?: string; polygon: Vec2[] }> = [];
  const settlementsToCreate: SettlementCreateInput[] = [];
  const realmsToCreate: Array<{ name: string; position: Vec2; summary?: string }> = [];

  const seenSettlementKeys = new Set<string>();
  const seenRealmKeys = new Set<string>();
  const childPositionsByParent = new Map<string, { displayName: string; pts: Vec2[] }>();

  for (let i = 0; i < index.anchors.length; i += 1) {
    const a = index.anchors[i];
    const pos = toWorld(a.nx, a.ny);

    // Track parent polity cluster centroids in case no explicit polity anchor exists
    if (a.parentName && SETTLEMENT_ANCHOR_KINDS.has(a.kind)) {
      const pKey = normalizeNameKey(a.parentName);
      if (pKey) {
        const group = childPositionsByParent.get(pKey) ?? {
          displayName: a.parentName,
          pts: [],
        };
        group.pts.push(pos);
        childPositionsByParent.set(pKey, group);
      }
    }

    // 1. Elevation sculpting anchors
    if (a.kind === 'mountain') {
      const isPeak = /(?:主峰|高峰|雪峰|最高峰|火山|peak|volcano)/i.test(
        `${a.rawCategory ?? ''} ${a.name}`,
      );
      elevationAnchors.push({
        name: a.name,
        position: pos,
        radius: round2(clamp(diag * (isPeak ? 0.065 : 0.09), 48, 175)),
        kind: isPeak ? 'peak' : 'mountain',
        intensity: isPeak ? 0.94 : 0.84,
      });
    } else if (a.kind === 'plateau') {
      elevationAnchors.push({
        name: a.name,
        position: pos,
        radius: round2(clamp(diag * 0.115, 70, 215)),
        kind: 'plateau',
        intensity: 0.68,
      });
    } else if (a.kind === 'hill') {
      elevationAnchors.push({
        name: a.name,
        position: pos,
        radius: round2(clamp(diag * 0.072, 46, 135)),
        kind: 'hill',
        intensity: 0.46,
      });
    } else if (a.kind === 'basin') {
      const isValley = /(?:峡谷|河谷|裂谷|valley|canyon|rift)/i.test(
        `${a.rawCategory ?? ''} ${a.name}`,
      );
      elevationAnchors.push({
        name: a.name,
        position: pos,
        radius: round2(clamp(diag * 0.075, 45, 145)),
        kind: isValley ? 'valley' : 'basin',
        intensity: 0.42,
      });
    } else if (a.kind === 'sea') {
      elevationAnchors.push({
        name: a.name,
        position: pos,
        radius: round2(clamp(diag * 0.135, 85, 255)),
        kind: 'sea',
        intensity: 0.88,
      });
    } else if (a.kind === 'continent' || a.kind === 'island') {
      elevationAnchors.push({
        name: a.name,
        position: pos,
        radius: round2(
          clamp(diag * (a.kind === 'island' ? 0.062 : 0.19), a.kind === 'island' ? 40 : 120, 340),
        ),
        kind: 'continent',
        intensity: a.kind === 'island' ? 0.54 : 0.64,
      });
    } else if (a.kind === 'polity' || a.kind === 'province') {
      elevationAnchors.push({
        name: a.name,
        position: pos,
        radius: round2(clamp(diag * (a.kind === 'polity' ? 0.105 : 0.075), 55, 195)),
        kind: 'continent',
        intensity: 0.36,
      });
    }

    // 2. Biome zones
    const biome = BIOME_ANCHOR_MAP[a.kind];
    if (biome) {
      biomeZones.push({
        name: a.name,
        position: pos,
        radius: round2(
          clamp(
            diag * (a.kind === 'mountain' ? 0.055 : 0.082),
            a.kind === 'mountain' ? 36 : 52,
            165,
          ),
        ),
        biome,
      });
    }

    // 3. Lakes & River Seed Anchors (traced strictly downhill on sculpted elevation in generator.ts)
    if (a.kind === 'lake') {
      const lakeRadius = clamp(diag * 0.022, 16, 46);
      lakes.push({
        name: a.name,
        polygon: buildOrganicLakePolygon(pos, lakeRadius, i + 1),
      });
    } else if (a.kind === 'river') {
      riverSeedAnchors.push({ name: a.name, position: pos });
    }

    // 4. Settlements
    const stlKind = mapAnchorKindToSettlementKind(a.kind);
    if (stlKind) {
      const sKey = normalizeNameKey(a.name);
      if (sKey && !seenSettlementKeys.has(sKey)) {
        seenSettlementKeys.add(sKey);
        const summaryParts: string[] = [];
        if (a.parentName) summaryParts.push(`属 ${a.parentName}`);
        if (a.summary) summaryParts.push(a.summary);
        settlementsToCreate.push({
          name: a.name,
          kind: stlKind,
          status: stlKind === 'ruin' ? 'ruined' : 'thriving',
          position: pos,
          importance: defaultImportanceForKind(stlKind),
          summary: summaryParts.join(' · ') || undefined,
          source: 'manual',
        });
      }
      if (stlKind !== 'port' && elevationAnchors.length < 96) {
        // Gentle local land support so inland settlements don't sink on blank-ocean canvas
        elevationAnchors.push({
          name: a.name,
          position: pos,
          radius: round2(clamp(diag * 0.048, 32, 95)),
          kind: 'continent',
          intensity: 0.28,
        });
      }
    }

    // 5. Realms
    if (a.kind === 'polity') {
      const rKey = normalizeNameKey(a.name);
      if (rKey && !seenRealmKeys.has(rKey)) {
        seenRealmKeys.add(rKey);
        realmsToCreate.push({
          name: a.name,
          position: pos,
          ...(a.summary ? { summary: a.summary } : {}),
        });
      }
    }
  }

  // Synthesize missing realm centroids from grouped child settlements (>= 2 settlements under a parent polity)
  for (const [pKey, group] of childPositionsByParent.entries()) {
    if (seenRealmKeys.has(pKey) || group.pts.length < 2) continue;
    seenRealmKeys.add(pKey);
    const avgX = group.pts.reduce((s, p) => s + p[0], 0) / group.pts.length;
    const avgY = group.pts.reduce((s, p) => s + p[1], 0) / group.pts.length;
    realmsToCreate.push({
      name: group.displayName,
      position: [round2(avgX), round2(avgY)],
    });
  }

  // Compute scale override from `canvasScale`
  let scaleConfig: MapScaleConfig | undefined;
  if (index.canvasScale) {
    const cs = index.canvasScale;
    const totalWidthKm =
      cs.spanWidthKm ??
      (cs.pixelWidth && cs.kmPerPx ? cs.pixelWidth * cs.kmPerPx : undefined);
    const totalHeightKm =
      cs.spanHeightKm ??
      (cs.pixelHeight && cs.kmPerPx ? cs.pixelHeight * cs.kmPerPx : undefined);

    if (totalWidthKm && totalWidthKm > 0) {
      scaleConfig = {
        units: 'km',
        unitsPerLogicalUnit: round4(totalWidthKm / bw),
      };
    } else if (totalHeightKm && totalHeightKm > 0) {
      scaleConfig = {
        units: 'km',
        unitsPerLogicalUnit: round4(totalHeightKm / bh),
      };
    }
  }

  if (safeSemanticOnly) {
    // Backdrop-safe semantic empower: preserve user artwork completely!
    // Return scaleConfig, non-duplicate settlements, realms & preferred routes ONLY.
    const sculptInput: GeographySculptInput = {
      baseLandFill: false,
      elevationAnchors: [],
      biomeZones: [],
      lakes: [],
      riverSeedAnchors: [],
      skipSyntheticRivers: true,
      ...(scaleConfig ? { scaleOverride: scaleConfig } : {}),
    };
    const preferredRoutePairs: PreferredRoadPair[] = index.routes.map((r) => ({
      fromName: r.fromName,
      toName: r.toName,
      kind: r.kind,
    }));
    return {
      sculptInput,
      settlementsToCreate,
      realmsToCreate,
      preferredRoutePairs,
      ...(scaleConfig ? { scaleConfig } : {}),
    };
  }

  const macroSlope: GeographySculptMacroSlope | undefined =
    index.macroRelief.westToEast !== undefined ||
    index.macroRelief.northToSouth !== undefined ||
    index.macroRelief.centerUplift !== undefined ||
    index.macroRelief.coastalRing !== undefined
      ? {
          ...(index.macroRelief.westToEast !== undefined
            ? { westToEast: index.macroRelief.westToEast }
            : {}),
          ...(index.macroRelief.northToSouth !== undefined
            ? { northToSouth: index.macroRelief.northToSouth }
            : {}),
          ...(index.macroRelief.centerUplift !== undefined
            ? { centerUplift: index.macroRelief.centerUplift }
            : {}),
          ...(index.macroRelief.coastalRing !== undefined
            ? { coastalRing: index.macroRelief.coastalRing }
            : {}),
        }
      : undefined;

  const hasLandFeatures =
    elevationAnchors.some((a) => a.kind !== 'sea') ||
    biomeZones.length > 0 ||
    settlementsToCreate.length > 0 ||
    macroSlope !== undefined;

  const sculptInput: GeographySculptInput = {
    baseLandFill: hasLandFeatures,
    ...(macroSlope ? { macroSlope } : {}),
    ...(elevationAnchors.length > 0 ? { elevationAnchors } : {}),
    ...(biomeZones.length > 0 ? { biomeZones } : {}),
    ...(riverSeedAnchors.length > 0 ? { riverSeedAnchors } : {}),
    skipSyntheticRivers: Boolean(options?.hasBackdrop && !options?.forceSculptOnBackdrop),
    ...(lakes.length > 0 ? { lakes } : {}),
    ...(scaleConfig ? { scaleOverride: scaleConfig } : {}),
  };

  const preferredRoutePairs: PreferredRoadPair[] = index.routes.map((r) => ({
    fromName: r.fromName,
    toName: r.toName,
    kind: r.kind,
  }));

  return {
    sculptInput,
    settlementsToCreate,
    realmsToCreate,
    preferredRoutePairs,
    ...(scaleConfig ? { scaleConfig } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* 9. Compact Natural Geography Context Digest for Vision AI                  */
/* -------------------------------------------------------------------------- */

/**
 * Formats a concise, high-signal Chinese natural-geography digest from a `WorldbookGeoIndex`
 * to guide Vision AI topography, river, lake, and biome extraction (`<= maxChars`, default 4000).
 */
export function formatWorldbookContextForAiGeography(
  index: WorldbookGeoIndex,
  maxChars = 4000,
): string {
  const limit = clamp(Math.round(maxChars), 300, 12_000);
  const lines: string[] = [];

  if (index.canvasScale) {
    const cs = index.canvasScale;
    const parts: string[] = [];
    if (cs.pixelWidth && cs.pixelHeight) parts.push(`原图 ${cs.pixelWidth}×${cs.pixelHeight} px`);
    if (cs.kmPerPx) parts.push(`比例约 ${cs.kmPerPx} km/px`);
    if (cs.spanWidthKm) parts.push(`东西跨度约 ${cs.spanWidthKm} km`);
    if (cs.spanHeightKm) parts.push(`南北跨度约 ${cs.spanHeightKm} km`);
    if (parts.length > 0) {
      lines.push(`【比例尺与跨度】${parts.join('，')}`);
    }
  }

  if (index.macroRelief.matchedCues.length > 0) {
    lines.push(`【宏观地势趋势】${index.macroRelief.matchedCues.join('、')}`);
  }

  const terrainAnchors = index.anchors.filter(
    (a) =>
      a.kind === 'continent' ||
      a.kind === 'mountain' ||
      a.kind === 'plateau' ||
      a.kind === 'hill' ||
      a.kind === 'basin' ||
      a.kind === 'forest' ||
      a.kind === 'taiga' ||
      a.kind === 'tropical_forest' ||
      a.kind === 'desert' ||
      a.kind === 'wetland' ||
      a.kind === 'tundra' ||
      a.kind === 'snow' ||
      a.kind === 'farmland' ||
      a.kind === 'plains' ||
      a.kind === 'sea' ||
      a.kind === 'lake' ||
      a.kind === 'river' ||
      a.kind === 'island',
  );

  if (terrainAnchors.length > 0) {
    lines.push('【已知自然地貌坐标锚点（归一化 0..1）】');
    for (const a of terrainAnchors.slice(0, 48)) {
      const tag = a.rawCategory || a.kind;
      const sum = a.summary ? `：${a.summary.slice(0, 48)}` : '';
      lines.push(`- ${a.name} [${tag}] (${a.nx.toFixed(3)}, ${a.ny.toFixed(3)})${sum}`);
    }
  }

  if (index.buckets.terrain.length > 0) {
    lines.push('【自然地形设定摘要】');
    for (const entry of index.buckets.terrain.slice(0, 10)) {
      const snippet = entry.content.replace(/\s+/g, ' ').trim().slice(0, 260);
      if (snippet) {
        lines.push(`- ${entry.cleanTitle}：${snippet}`);
      }
    }
  }

  const joined = lines.join('\n').trim();
  if (joined.length <= limit) return joined;
  return `${joined.slice(0, limit - 1).trim()}…`;
}
