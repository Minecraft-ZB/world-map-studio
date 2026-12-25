/**
 * World Map Studio — Landmark Token Formatting, City Blueprint Prompt Builder & AI Geography Context Digest
 *
 * Pure TypeScript, zero DOM / React dependencies.
 */

import { inferUrbanZoneArchetype } from '../../generators/cityBlueprintParser';
import type {
  CityCompassHint,
  CityLandmarkCategory,
  CityMorphology,
  CityScaleTier,
  CityUrbanZoneArchetype,
  CityWallRingCount,
  CityWaterFeatureMode,
} from '../../schema';
import {
  type WorldbookCityLandmarkHint,
  type WorldbookCityStreetHint,
  type WorldbookGeoIndex,
  clamp,
  normalizeNameKey,
} from './types';

// Category cue map matching `parseCityBlueprintPrompt`'s `LANDMARK_KEYWORD_RULES`
// so landmarks classified from entry body text retain both name & category in 0-cost parsing.
export const PARSER_KEYWORD_CHECK: Record<Exclude<CityLandmarkCategory, 'custom'>, { re: RegExp; cue: string }> = {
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

export const COMPASS_PROMPT_PREFIX_ZH: Partial<Record<CityCompassHint, string>> = {
  north: '城北的',
  south: '城南的',
  east: '城东的',
  west: '城西的',
  northeast: '城东北的',
  northwest: '城西北的',
  southeast: '城东南的',
  southwest: '城西南的',
};

export const formatLandmarkToken = (lm: WorldbookCityLandmarkHint): string => {
  const baseName = lm.name.trim();
  const compassPrefix =
    lm.compassHint && lm.compassHint !== 'center'
      ? (COMPASS_PROMPT_PREFIX_ZH[lm.compassHint] ?? '')
      : '';
  if (lm.category === 'custom') return `${compassPrefix}${baseName}`;
  const rule = PARSER_KEYWORD_CHECK[lm.category];
  if (rule.re.test(baseName)) return `${compassPrefix}${baseName}`;
  const maxBaseLen = Math.max(2, 14 - rule.cue.length);
  const trimmedBase = baseName.length > maxBaseLen ? baseName.slice(0, maxBaseLen) : baseName;
  return `${compassPrefix}${trimmedBase}${rule.cue}`;
};

export interface CityBlueprintPromptBuildInput {
  targetClean: string;
  suggestedCityScale: CityScaleTier;
  suggestedWallRings: CityWallRingCount | undefined;
  suggestedWaterMode: CityWaterFeatureMode | undefined;
  suggestedMorphology: CityMorphology | undefined;
  isInlandNoSea: boolean;
  hasTerraceClue: boolean;
  landmarks: readonly WorldbookCityLandmarkHint[];
  streets: readonly string[];
  namedStreetHints: readonly WorldbookCityStreetHint[];
  districts: readonly string[];
  districtContextByKey: ReadonlyMap<string, string>;
}

export interface CityBlueprintPromptBuildResult {
  promptForBlueprint: string;
  districtZones: Record<string, CityUrbanZoneArchetype>;
}

export function buildCityBlueprintPromptAndZones(
  input: CityBlueprintPromptBuildInput,
): CityBlueprintPromptBuildResult {
  const {
    targetClean,
    suggestedCityScale,
    suggestedWallRings,
    suggestedWaterMode,
    suggestedMorphology,
    isInlandNoSea,
    hasTerraceClue,
    landmarks,
    streets,
    namedStreetHints,
    districts,
    districtContextByKey,
  } = input;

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
    promptForBlueprint: promptSegments.join('\n'),
    districtZones,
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
