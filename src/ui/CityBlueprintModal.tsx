/**
 * World Map Studio — Multi-Tier Vertical City & RPG Blueprint Customizer Modal (`CityBlueprintModal.tsx`)
 *
 * Clean 3-zone workflow in plain Chinese (zero native alert/confirm/prompt dialogs):
 *  1. Top Zone   : 3 spatial stack-mode cards (`单层平铺` / `阶梯多层塔城` / `同宽叠层巨构`)
 *                  + 3 one-click RPG presets (`CITY_BLUEPRINT_PRESETS`)
 *  2. Middle Zone: Plain-language prompt textarea (supports drag-drop / picking `.json`/`.txt` Worldbook)
 *                  + Dual actions:「⚡ 本地秒解析（0 费用）」and「✨ AI 深度规划」(reusing saved BYOK config)
 *  3. Lower Zone : Lightweight interactive blueprint editor for Tiers, Quick-Add Landmark Chips,
 *                  16-category RPG Landmarks (name / category / tier / size / summary), and Named Streets
 *  4. Footer     : Primary CTA「开始生成多层城池」or「确认重塑当前城池」
 */

import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Building2,
  CheckCircle2,
  Dices,
  FileUp,
  KeyRound,
  Landmark,
  Layers,
  Loader2,
  MapPin,
  Plus,
  Route,
  Sparkles,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import {
  extractKnownPlacesFromWorldbookText,
  loadAiVisionConfig,
  loadSavedAiVisionProfiles,
  planCityBlueprintWithAi,
  queryWorldbookForCity,
  saveAiVisionConfig,
  stripCityMapSuffixes,
  type AiVisionProviderConfig,
  type SavedAiVisionProfile,
  type WorldbookCityQueryResult,
} from '../adapters';
import {
  CITY_BLUEPRINT_EXTENSION_KEY,
  CITY_BLUEPRINT_PRESETS,
  CITY_LANDMARK_CATEGORY_META,
  STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY,
  deepClone,
  normalizeCityBlueprintSpec,
  parseCityBlueprintPrompt,
} from '../engine';
import {
  ALL_CITY_LANDMARK_CATEGORIES,
  ALL_CITY_MORPHOLOGIES,
  ALL_CITY_PROSPERITY_TIERS,
  ALL_CITY_SCALE_TIERS,
  ALL_CITY_WALL_RING_COUNTS,
  ALL_CITY_WATER_FEATURE_MODES,
  type CityBlueprintPreset,
  type CityBlueprintSpec,
  type CityLandmarkCategory,
  type CityLandmarkRingHint,
  type CityLandmarkSize,
  type CityLandmarkSpec,
  type CityMorphology,
  type CityNamedStreetSpec,
  type CityProsperityTier,
  type CityScaleTier,
  type CityStackMode,
  type CityTierSpec,
  type CityWallRingCount,
  type CityWaterFeatureMode,
  type MapDocumentV1,
  type SettlementKind,
  type StreetLayoutScene,
} from '../schema';
import {
  buildCityBlueprintFromWorldbookQuery,
  collectOtherOverworldSettlementNames,
  generateRandomSeed,
  type UseMapStudioReturn,
} from '../state';
import { useDialogFocusTrap } from './useDialogFocusTrap';

interface CityBlueprintModalProps {
  studio: UseMapStudioReturn;
}

const STACK_MODE_CARDS: ReadonlyArray<{
  mode: CityStackMode;
  title: string;
  subtitle: string;
  badge: string;
}> = [
  {
    mode: 'single',
    title: '单层平铺',
    subtitle: '传统单层城墙城市、海港商埠或乡村聚落',
    badge: '1 层',
  },
  {
    mode: 'tiered_citadel',
    title: '阶梯多层塔城',
    subtitle: '外城 → 中城 → 顶层王宫逐层收窄抬升，可附地下层',
    badge: '推荐',
  },
  {
    mode: 'stacked_decks',
    title: '同宽叠层巨构',
    subtitle: '上下同宽甲板都市（蒸汽工业、赛博上下城、浮空城）',
    badge: '叠层',
  },
];

const LANDMARK_SIZE_LABELS: Record<CityLandmarkSize, string> = {
  monumental: '宏伟',
  large: '大型',
  medium: '中型',
  small: '小型',
};

const CITY_MORPHOLOGY_OPTIONS: Record<CityMorphology, { label: string; desc: string }> = {
  organic_medieval: { label: '中世纪有机古城', desc: '自然放射干道与不规则历史街区' },
  imperial_grid: { label: '东方/罗马棋盘帝都', desc: '中轴对称坊市棋盘与规整宫城' },
  river_metropolis: { label: '穿城大河都城', desc: '大河蜿蜒穿城，石桥连通两岸繁华区' },
  crescent_harbor: { label: '弯月海湾港都', desc: '环抱海湾的阶梯港口与远洋栈桥' },
  canal_venice: { label: '纵横运河水城', desc: '河心岛与交错运河网构成的水上商都' },
  haussmann_baroque: {
    label: '巴洛克/奥斯曼轴线都城',
    desc: '星形环岛、林荫大道斜切、曼萨德切角街墙与几何园池',
  },
  japanese_castletown: {
    label: '日式城下町/空虚中心',
    desc: '螺旋护城河、镇守之森绿核、错位丁字街与町屋',
  },
  soviet_mikrorayon: {
    label: '苏联现代主义微区',
    desc: '人车分流外环道、公园弧形板楼、圆心湖与高塔点锚',
  },
  modern_metropolis: {
    label: '现代垂直大都会',
    desc: '摩天长阴影集群、中央公园巨肺或细胞绿广场',
  },
};

const WAVE7_MORPHOLOGY_PRESETS: readonly CityBlueprintPreset[] = [
  {
    id: 'haussmann-star-boulevard-capital',
    name: '星环林荫帝都',
    subtitle: '巴洛克/奥斯曼 · 星形环岛 · 曼萨德切角街墙',
    description: '12 条放射林荫大道交汇于凯旋星形环岛，连续共墙曼萨德街屋与几何倒影园池构成经典欧陆帝都。',
    samplePrompt:
      '一座巴洛克奥斯曼星形环岛帝都，有林荫大道斜切放射与几何皇家园池。核心有凯旋星环广场、歌剧院与大教堂；周边有议会大厦、皇家图书馆、林荫大道商街与左岸学院。',
    blueprint: {
      title: '星环林荫帝都',
      settlementKind: 'capital',
      stackMode: 'single',
      morphology: 'haussmann_baroque',
      wallRings: 0,
      waterFeatureMode: 'through_river',
      cityScale: 'grand_city',
      prosperity: 'metropolis',
      presetId: 'haussmann-star-boulevard-capital',
      rawPrompt:
        '一座巴洛克奥斯曼星形环岛帝都，有林荫大道斜切放射与几何皇家园池。核心有凯旋星环广场、歌剧院与大教堂；周边有议会大厦、皇家图书馆、林荫大道商街与左岸学院。',
      districts: ['星环中枢区', '皇家园池区', '歌剧大道坊', '左岸学院区', '南岸商贸区', '外环住宅区'],
      districtZones: {
        星环中枢区: 'royal_civic',
        皇家园池区: 'noble_wealthy',
        歌剧大道坊: 'commercial_bustling',
        左岸学院区: 'residential_middle',
        南岸商贸区: 'commercial_bustling',
        外环住宅区: 'residential_middle',
      },
      tiers: [{ id: 'floor-1f', zIndex: 0, label: '1F 星环大道全景', shortCode: '1F', role: 'outer', radiusRatio: 1.0 }],
      landmarks: [
        { id: 'lm_hb_palace', name: '凯旋星环殿', category: 'palace', tierId: 'floor-1f', size: 'monumental', districtHint: 'core', ringHint: 'palace', summary: '放射林荫大道的视觉与礼仪焦点。' },
        { id: 'lm_hb_cathedral', name: '圣光大教堂', category: 'cathedral', tierId: 'floor-1f', size: 'large', districtHint: 'core', ringHint: 'inner', summary: '对称轴线端的双塔圣殿。' },
        { id: 'lm_hb_academy', name: '左岸人文学院', category: 'academy', tierId: 'floor-1f', size: 'large', districtHint: 'residential', ringHint: 'middle', summary: '沿林荫广场展开的石砌学院。' },
        { id: 'lm_hb_market', name: '大拱廊市集', category: 'market', tierId: 'floor-1f', size: 'large', districtHint: 'commercial', ringHint: 'middle', summary: '切角街墙合围的玻璃拱廊商业大厅。' },
      ],
      namedStreets: [],
    },
  },
  {
    id: 'edo-pine-moat-castletown',
    name: '苍松水堀城下町',
    subtitle: '日式城下町 · 螺旋护城河 · 镇守之森绿核',
    description: '深苍松针林海与内堀拱卫空虚中心天守本丸，外围错位丁字街、武家屋敷与窄深町屋层层环绕。',
    samplePrompt:
      '一座日式江户城下町，拥有螺旋护城河与镇守之森苍松绿核。核心是天守阁本丸；中环为武家屋敷与神社林；外围为错位丁字街、町屋商街、渔港与宿场驿站。',
    blueprint: {
      title: '苍松城下町',
      settlementKind: 'capital',
      stackMode: 'single',
      morphology: 'japanese_castletown',
      morphologySubtype: 'edo_spiral',
      wallRings: 2,
      waterFeatureMode: 'moat_ring',
      cityScale: 'grand_city',
      prosperity: 'bustling',
      presetId: 'edo-pine-moat-castletown',
      rawPrompt:
        '一座日式江户城下町，拥有螺旋护城河与镇守之森苍松绿核。核心是天守阁本丸；中环为武家屋敷与神社林；外围为错位丁字街、町屋商街、渔港与宿场驿站。',
      districts: ['本丸苍松核', '武家屋敷街', '东城町屋坊', '西町商市街', '南岸鱼市坊', '外堀宿场区'],
      districtZones: {
        本丸苍松核: 'royal_civic',
        武家屋敷街: 'noble_wealthy',
        东城町屋坊: 'residential_middle',
        西町商市街: 'commercial_bustling',
        南岸鱼市坊: 'workshop_harbor',
        外堀宿场区: 'residential_middle',
      },
      tiers: [{ id: 'floor-1f', zIndex: 0, label: '1F 城下町全景', shortCode: '1F', role: 'outer', radiusRatio: 1.0 }],
      landmarks: [
        { id: 'lm_jp_keep', name: '苍松天守本丸', category: 'palace', tierId: 'floor-1f', size: 'monumental', districtHint: 'core', ringHint: 'palace', summary: '隐映于深绿松海与石垣水堀中的主天守。' },
        { id: 'lm_jp_market', name: '通町市集', category: 'market', tierId: 'floor-1f', size: 'large', districtHint: 'commercial', ringHint: 'middle', summary: '町屋连檐的繁华商市。' },
        { id: 'lm_jp_guard', name: '大手门番所', category: 'guardhouse', tierId: 'floor-1f', size: 'medium', districtHint: 'gate', ringHint: 'inner', summary: '把守内堀正门的枡形虎口哨城。' },
        { id: 'lm_jp_harbor', name: '川岸鱼港', category: 'harbor', tierId: 'floor-1f', size: 'medium', districtHint: 'waterfront', ringHint: 'outer', summary: '连通外堀水路的渔货码头。' },
      ],
      namedStreets: [],
    },
  },
  {
    id: 'morning-star-mikrorayon',
    name: '晨星圆环微区',
    subtitle: '苏联微区 · 人车分流外环 · 公园弧形板楼',
    description: '外环车道将机动车隔绝在外，宽阔绿园内核散布弧形预制板楼、16 层角隅点塔、中心湖池与运动操场。',
    samplePrompt:
      '一座苏联现代主义圆环微区，人车分流外环车道包围中央公园绿核。内部有弧形板楼、16层高层点塔、圆心喷泉湖池、砖红跑道运动场、中央校舍与社区文化宫。',
    blueprint: {
      title: '晨星圆环微区',
      settlementKind: 'city',
      stackMode: 'single',
      morphology: 'soviet_mikrorayon',
      wallRings: 0,
      waterFeatureMode: 'none',
      cityScale: 'grand_city',
      prosperity: 'bustling',
      presetId: 'morning-star-mikrorayon',
      rawPrompt:
        '一座苏联现代主义圆环微区，人车分流外环车道包围中央公园绿核。内部有弧形板楼、16层高层点塔、圆心喷泉湖池、砖红跑道运动场、中央校舍与社区文化宫。',
      districts: ['圆心湖景区', '北环板楼组团', '东环高塔组团', '南环学校运动场', '西环林园住宅', '外环服务带'],
      districtZones: {
        圆心湖景区: 'royal_civic',
        北环板楼组团: 'residential_middle',
        东环高塔组团: 'residential_middle',
        南环学校运动场: 'workshop_harbor',
        西环林园住宅: 'residential_middle',
        外环服务带: 'commercial_bustling',
      },
      tiers: [{ id: 'floor-1f', zIndex: 0, label: '1F 微区全景', shortCode: '1F', role: 'outer', radiusRatio: 1.0 }],
      landmarks: [
        { id: 'lm_su_academy', name: '晨星中学与礼堂', category: 'academy', tierId: 'floor-1f', size: 'large', districtHint: 'core', ringHint: 'inner', summary: '位于步行绿核中央的低层公共校舍。' },
        { id: 'lm_su_library', name: '人民文化宫图书馆', category: 'library', tierId: 'floor-1f', size: 'medium', districtHint: 'core', ringHint: 'middle', summary: '面向中心湖池的现代主义文化中心。' },
        { id: 'lm_su_market', name: '环路百货公社', category: 'market', tierId: 'floor-1f', size: 'large', districtHint: 'commercial', ringHint: 'outer', summary: '临外环车道的综合社区商业体。' },
        { id: 'lm_su_station', name: '电车枢纽站', category: 'station', tierId: 'floor-1f', size: 'medium', districtHint: 'gate', ringHint: 'outer', summary: '衔接外环干道的有轨电车总站。' },
      ],
      namedStreets: [],
    },
  },
  {
    id: 'central-park-metropolis',
    name: '中央公园摩天都',
    subtitle: '现代大都会 · 摩天长阴影 · 巨型中央公园',
    description: '高密度垂直摩天楼墙环抱起伏落叶林海与深蓝水库的中央公园巨肺，退台塔冠与长阴影彰显现代都会气势。',
    samplePrompt:
      '一座现代垂直大都会，曼哈顿式高密度摩天大楼墙围绕巨型中央公园绿肺。核心有金融中心摩天塔、中央公园湖区与大都会艺术馆；周边有中央车站、商业大道与现代住宅区。',
    blueprint: {
      title: '中央公园摩天都',
      settlementKind: 'capital',
      stackMode: 'single',
      morphology: 'modern_metropolis',
      morphologySubtype: 'manhattan_cliff',
      wallRings: 0,
      waterFeatureMode: 'through_river',
      cityScale: 'megacity',
      prosperity: 'metropolis',
      presetId: 'central-park-metropolis',
      rawPrompt:
        '一座现代垂直大都会，曼哈顿式高密度摩天大楼墙围绕巨型中央公园绿肺。核心有金融中心摩天塔、中央公园湖区与大都会艺术馆；周边有中央车站、商业大道与现代住宅区。',
      districts: ['中央金融核', '中央公园绿肺', '中城商业走廊', '东岸住宅区', '西岸港口区', '南端枢纽区'],
      districtZones: {
        中央金融核: 'royal_civic',
        中央公园绿肺: 'noble_wealthy',
        中城商业走廊: 'commercial_bustling',
        东岸住宅区: 'residential_middle',
        西岸港口区: 'workshop_harbor',
        南端枢纽区: 'commercial_bustling',
      },
      tiers: [{ id: 'floor-1f', zIndex: 0, label: '1F 都会全景', shortCode: '1F', role: 'outer', radiusRatio: 1.0 }],
      landmarks: [
        { id: 'lm_mm_tower', name: '天穹金融中心', category: 'palace', tierId: 'floor-1f', size: 'monumental', districtHint: 'core', ringHint: 'palace', summary: '退台塔冠与长阴影统治天际线的地标摩天楼。' },
        { id: 'lm_mm_library', name: '大都会艺术图书馆', category: 'library', tierId: 'floor-1f', size: 'large', districtHint: 'core', ringHint: 'inner', summary: '毗邻公园东缘的现代文化地标。' },
        { id: 'lm_mm_station', name: '中央枢纽总站', category: 'station', tierId: 'floor-1f', size: 'large', districtHint: 'commercial', ringHint: 'middle', summary: '地下铁与城际轨道交汇的巨型枢纽。' },
        { id: 'lm_mm_harbor', name: '西岸客运码头', category: 'harbor', tierId: 'floor-1f', size: 'large', districtHint: 'waterfront', ringHint: 'outer', summary: '面向大河两岸的现代化轮渡码头。' },
      ],
      namedStreets: [],
    },
  },
];

const ALL_CITY_BLUEPRINT_PRESETS: readonly CityBlueprintPreset[] = [
  ...CITY_BLUEPRINT_PRESETS,
  ...WAVE7_MORPHOLOGY_PRESETS,
];

const CITY_WALL_RING_OPTIONS: Record<CityWallRingCount, { label: string; desc: string }> = {
  0: { label: '无城墙开放', desc: '无围墙，自由向外延展街区与郊野' },
  1: { label: '单城墙', desc: '经典外城防御石墙与城门瓮城' },
  2: { label: '外城+内城', desc: '双重同心城墙划分外郭与核心城区' },
  3: { label: '外郭+内城+宫城', desc: '三重宏伟同心城墙与核心皇宫禁苑' },
};

const CITY_WATER_MODE_OPTIONS: Record<CityWaterFeatureMode, { label: string }> = {
  auto: { label: '自动' },
  none: { label: '无水' },
  through_river: { label: '穿城大河' },
  river_island: { label: '河心岛' },
  canal_network: { label: '纵横运河' },
  coastal_harbor: { label: '弯月海湾' },
  moat_ring: { label: '环形护城河' },
};

const CITY_SCALE_OPTIONS: Record<CityScaleTier, { label: string }> = {
  town: { label: '小镇' },
  grand_city: { label: '大城' },
  megacity: { label: '巨都' },
};

const CITY_PROSPERITY_OPTIONS: Record<CityProsperityTier, { label: string }> = {
  quiet: { label: '清幽' },
  bustling: { label: '繁华' },
  metropolis: { label: '寸土寸金' },
};

const LANDMARK_RING_HINT_LABELS: Record<CityLandmarkRingHint, string> = {
  outer: '外城',
  middle: '中城',
  inner: '内城',
  palace: '宫城',
};

const NAMED_STREET_KIND_LABELS: Record<NonNullable<CityNamedStreetSpec['kind']>, string> = {
  arterial: '主干大道',
  street: '商业街',
  alley: '暗巷',
  passage: '里弄小径',
  rail: '铁道线',
  dirt_path: '土路',
};

const MONUMENTAL_STREET_STYLE_LABELS: Record<
  NonNullable<CityNamedStreetSpec['style']>,
  string
> = {
  normal: '常规道路',
  monumental_bridge: '奇观拱桥',
  viaduct: '高架长廊',
  grand_avenue: '宏伟大路',
};

const QUICK_ADD_LANDMARK_CHIPS: ReadonlyArray<{
  label: string;
  category: CityLandmarkCategory;
  defaultName: string;
}> = [
  { label: '王宫', category: 'palace', defaultName: '星辉王宫' },
  { label: '炼金公会', category: 'alchemy_guild', defaultName: '炼金术师公会' },
  { label: '冒险者公会', category: 'adventurer_guild', defaultName: '冒险者公会' },
  { label: '旅店', category: 'inn', defaultName: '金穗旅店' },
  { label: '酒馆', category: 'tavern', defaultName: '橡木酒馆' },
  { label: '圣殿', category: 'cathedral', defaultName: '晨曦圣殿' },
  { label: '学院', category: 'academy', defaultName: '奥术学院' },
  { label: '集市', category: 'market', defaultName: '白银大集市' },
  { label: '铁匠铺', category: 'smith', defaultName: '矮人炉坊' },
  { label: '黑市', category: 'black_market', defaultName: '影巷黑市' },
];

const SYSTEM_WORLDBOOK_TITLE_RE =
  /(?:状态栏|属性栏|提示词|写作规则|输出格式|规则说明|更新日志|思维链|系统提示|变量|正则|前端|美化|mvu|ooc|system|prompt|rules?|template|regex)/i;

const BUILTIN_PRESET_ID_SET = new Set(ALL_CITY_BLUEPRINT_PRESETS.map((p) => p.id));
const BUILTIN_PRESET_LANDMARK_NAMES = new Set(
  ALL_CITY_BLUEPRINT_PRESETS.flatMap((p) => p.blueprint.landmarks.map((l) => l.name.trim())),
);

function isBuiltInOrUntailoredBlueprint(
  bp: CityBlueprintSpec,
  hasAppliedWorldbook: boolean,
): boolean {
  if (bp.presetId && BUILTIN_PRESET_ID_SET.has(bp.presetId)) {
    return true;
  }
  if (hasAppliedWorldbook) {
    return false;
  }
  if (bp.landmarks.length === 0) {
    return true;
  }
  const presetHitCount = bp.landmarks.filter((l) =>
    BUILTIN_PRESET_LANDMARK_NAMES.has(l.name.trim()),
  ).length;
  return presetHitCount >= 2;
}

function makeLocalId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

function getPreferredTierIdForCategory(
  tiers: readonly CityTierSpec[],
  category: CityLandmarkCategory,
): string {
  if (tiers.length === 0) return 'floor-1f';
  const sortedAsc = [...tiers].sort((a, b) => a.zIndex - b.zIndex);
  const aboveGround = sortedAsc.filter((t) => t.zIndex >= 0);
  const underground = sortedAsc.filter((t) => t.zIndex < 0);
  const ground = aboveGround[0] ?? sortedAsc[0];
  const top = aboveGround[aboveGround.length - 1] ?? sortedAsc[sortedAsc.length - 1];
  const mid =
    aboveGround.length >= 3
      ? aboveGround[Math.floor(aboveGround.length / 2)]
      : aboveGround[aboveGround.length - 1] ?? ground;

  if (category === 'black_market' && underground.length > 0) {
    return underground[underground.length - 1].id;
  }
  if (category === 'palace' || category === 'cathedral') {
    return top.id;
  }
  if (
    category === 'alchemy_guild' ||
    category === 'academy' ||
    category === 'library' ||
    category === 'market'
  ) {
    return mid.id;
  }
  return ground.id;
}

function buildInitialBlueprintFromDoc(
  targetDoc: MapDocumentV1,
  fallbackStreetLayout: StreetLayoutScene | undefined,
  fallbackTitle: string,
  fallbackKind: SettlementKind,
): CityBlueprintSpec {
  const savedBp = targetDoc.extensions[CITY_BLUEPRINT_EXTENSION_KEY] as
    | unknown
    | undefined as CityBlueprintSpec | undefined;
  if (savedBp && typeof savedBp === 'object') {
    return normalizeCityBlueprintSpec(deepClone(savedBp), {
      title: savedBp.title?.trim() || fallbackTitle,
      settlementKind: savedBp.settlementKind ?? fallbackKind,
    });
  }

  const byLayer = targetDoc.extensions[STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY] as
    | Record<string, StreetLayoutScene>
    | undefined;
  const floorLayers = (targetDoc.zLayers ?? []).filter((l) => l.kind === 'floor');

  if (byLayer && floorLayers.length > 0) {
    const tiers: CityTierSpec[] = [...floorLayers]
      .sort((a, b) => a.zIndex - b.zIndex)
      .map((layer) => {
        const meta = byLayer[layer.id]?.tierMeta;
        return {
          id: layer.id,
          zIndex: layer.zIndex,
          label: layer.label,
          shortCode:
            meta?.shortCode ??
            (layer.zIndex < 0 ? `B${Math.abs(layer.zIndex)}` : `${layer.zIndex + 1}F`),
          role:
            (meta?.role as CityTierSpec['role']) ??
            (layer.zIndex < 0 ? 'underworld' : layer.zIndex === 0 ? 'outer' : 'citadel'),
          radiusRatio: meta?.radiusRatio ?? 1,
        };
      });

    const landmarks: CityLandmarkSpec[] = [];
    const namedStreets: CityNamedStreetSpec[] = [];
    const seenStreetKeys = new Set<string>();

    for (const tier of tiers) {
      const layout = byLayer[tier.id];
      if (!layout) continue;
      for (const lm of layout.landmarks ?? []) {
        landmarks.push({
          id: lm.id,
          name: lm.name,
          category: lm.category,
          tierId: tier.id,
          size: lm.size,
          summary: lm.summary,
        });
      }
      for (const st of layout.streets ?? []) {
        if (!st.name?.trim()) continue;
        const key = `${tier.id}::${st.name.trim()}`;
        if (seenStreetKeys.has(key)) continue;
        seenStreetKeys.add(key);
        namedStreets.push({
          id: st.id,
          name: st.name.trim(),
          tierId: tier.id,
          kind: st.kind,
          summary: st.summary,
        });
      }
    }

    const firstLayout = byLayer[tiers[0]?.id];
    const firstMeta = firstLayout?.tierMeta;
    const inferredWalls = firstLayout?.walls
      ? (Math.min(3, Math.max(0, firstLayout.walls.length)) as CityWallRingCount)
      : firstLayout?.wall
        ? 1
        : undefined;
    return normalizeCityBlueprintSpec(
      {
        title: fallbackTitle,
        settlementKind: fallbackKind,
        stackMode:
          firstMeta?.stackMode ?? (tiers.length > 1 ? 'tiered_citadel' : 'single'),
        ...(firstLayout?.morphology ? { morphology: firstLayout.morphology } : {}),
        ...(inferredWalls !== undefined ? { wallRings: inferredWalls } : {}),
        tiers,
        landmarks,
        namedStreets,
      },
      { title: fallbackTitle, settlementKind: fallbackKind },
    );
  }

  // Fallback for existing single-layer street map without a saved blueprint
  const layout =
    fallbackStreetLayout ??
    (targetDoc.extensions['wms.streetLayout'] as unknown as
      | StreetLayoutScene
      | undefined);
  const singleLandmarks: CityLandmarkSpec[] = (layout?.landmarks ?? []).map((lm) => ({
    id: lm.id,
    name: lm.name,
    category: lm.category,
    tierId: 'floor-1f',
    size: lm.size,
    summary: lm.summary,
  }));
  const singleStreets: CityNamedStreetSpec[] = (layout?.streets ?? [])
    .filter((st) => Boolean(st.name?.trim()))
    .map((st) => ({
      id: st.id,
      name: st.name!.trim(),
      tierId: 'floor-1f',
      kind: st.kind,
      summary: st.summary,
    }));
  const inferredWalls = layout?.walls
    ? (Math.min(3, Math.max(0, layout.walls.length)) as CityWallRingCount)
    : layout?.wall
      ? 1
      : undefined;

  return normalizeCityBlueprintSpec(
    {
      title: fallbackTitle,
      settlementKind: fallbackKind,
      stackMode: 'single',
      ...(layout?.morphology ? { morphology: layout.morphology } : {}),
      ...(inferredWalls !== undefined ? { wallRings: inferredWalls } : {}),
      tiers: [
        {
          id: 'floor-1f',
          zIndex: 0,
          label: `${fallbackTitle}·主城区`,
          shortCode: '1F',
          role: 'outer',
          radiusRatio: 1,
        },
      ],
      landmarks: singleLandmarks,
      namedStreets: singleStreets,
    },
    { title: fallbackTitle, settlementKind: fallbackKind },
  );
}

function extractCityLoreFromWorldbookFile(
  rawText: string,
  fileName: string,
  cityName: string,
): { excerpt: string; summaryLabel: string } {
  const cleaned = rawText.replace(/^\uFEFF/, '').trim();
  if (!cleaned) {
    return { excerpt: '', summaryLabel: '文件内容为空' };
  }

  if (cleaned.startsWith('{') || cleaned.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(cleaned);
      const rawEntries: Record<string, unknown>[] = [];
      const collectEntries = (node: unknown) => {
        if (Array.isArray(node)) {
          for (const item of node) {
            if (item && typeof item === 'object' && !Array.isArray(item)) {
              rawEntries.push(item as Record<string, unknown>);
            }
          }
        } else if (node && typeof node === 'object') {
          const rec = node as Record<string, unknown>;
          for (const val of Object.values(rec)) {
            if (val && typeof val === 'object' && !Array.isArray(val)) {
              rawEntries.push(val as Record<string, unknown>);
            }
          }
        }
      };

      if (Array.isArray(parsed)) {
        collectEntries(parsed);
      } else if (parsed && typeof parsed === 'object') {
        const root = parsed as Record<string, unknown>;
        if (root.entries) {
          collectEntries(root.entries);
        } else if (
          root.character_book &&
          typeof root.character_book === 'object' &&
          'entries' in (root.character_book as Record<string, unknown>)
        ) {
          collectEntries((root.character_book as Record<string, unknown>).entries);
        } else if (
          root.data &&
          typeof root.data === 'object' &&
          (root.data as Record<string, unknown>).character_book &&
          typeof (root.data as Record<string, unknown>).character_book === 'object'
        ) {
          collectEntries(
            ((root.data as Record<string, unknown>).character_book as Record<string, unknown>)
              .entries,
          );
        }
      }

      const cityKey = (stripCityMapSuffixes(cityName) || cityName.trim()).toLowerCase();
      const scored: Array<{ score: number; text: string }> = [];

      for (const entry of rawEntries) {
        const title = [entry.comment, entry.name, entry.title]
          .find((v): v is string => typeof v === 'string' && v.trim().length > 0)
          ?.trim();
        const content = [entry.content, entry.description, entry.text]
          .find((v): v is string => typeof v === 'string' && v.trim().length > 0)
          ?.trim();
        if (title && SYSTEM_WORLDBOOK_TITLE_RE.test(title)) continue;
        if (!title && !content) continue;

        const combined = `${title ?? ''} ${content ?? ''}`;
        let score = 1;
        if (cityKey && combined.toLowerCase().includes(cityKey)) {
          score += 10;
        }
        if (/(?:城|王都|港|街|层|公会|王宫|酒馆|旅店|圣殿|学院|黑市|城区)/.test(combined)) {
          score += 3;
        }
        const snippet = [title ? `【${title}】` : '', (content ?? '').slice(0, 380)]
          .filter(Boolean)
          .join('');
        scored.push({ score, text: snippet });
      }

      if (scored.length > 0) {
        scored.sort((a, b) => b.score - a.score);
        const picked = scored.slice(0, 8).map((s) => s.text);
        const excerpt = picked.join('\n').slice(0, 2800);
        return {
          excerpt,
          summaryLabel: `已从「${fileName}」提取 ${picked.length} 条城池相关设定`,
        };
      }
    } catch {
      // Fallback to place-name extraction / raw text below
    }
  }

  const placeRes = extractKnownPlacesFromWorldbookText(cleaned, fileName);
  if (placeRes.places.length > 0 && /\.json$/i.test(fileName)) {
    return {
      excerpt: `相关地名与建筑参考：${placeRes.places.slice(0, 30).join('、')}`,
      summaryLabel: `已从「${fileName}」提取 ${placeRes.places.length} 个地名参考`,
    };
  }

  return {
    excerpt: cleaned.slice(0, 2800),
    summaryLabel: `已导入文本设定「${fileName}」（${Math.min(cleaned.length, 2800)} 字）`,
  };
}

export function CityBlueprintModal({ studio }: CityBlueprintModalProps) {
  const {
    document: doc,
    scene,
    atlasManifest,
    activeNodeId,
    activeZLayer,
    activeParentSettlementName,
    nodesById,
    getNodeDocument,
    cityBlueprintModalState,
    closeCityBlueprintModal,
    generateCityFromBlueprint,
    mountedWorldbook,
    mountWorldbookText,
    aiExtractOpen,
    openAiExtract,
    showToast,
  } = studio;

  const isOpen = cityBlueprintModalState.open;
  const isReshapeCurrent = cityBlueprintModalState.mode === 'reshape-current';
  const isReshapeChild = cityBlueprintModalState.mode === 'reshape-child';
  const isReshape = isReshapeCurrent || isReshapeChild;
  const targetChildNodeId = cityBlueprintModalState.targetChildNodeId ?? null;

  const targetChildDoc = useMemo(() => {
    if (!isReshapeChild || !targetChildNodeId) return null;
    return getNodeDocument(targetChildNodeId) ?? nodesById[targetChildNodeId] ?? null;
  }, [getNodeDocument, isReshapeChild, nodesById, targetChildNodeId]);

  // Resolve target settlement context
  const targetSettlement = useMemo(() => {
    if (isReshapeCurrent) return null;
    const targetId = cityBlueprintModalState.targetSettlementId;
    if (!targetId) return null;
    return (
      doc.layers.settlements.find((s) => s.id === targetId) ??
      (activeZLayer.settlements ?? []).find((s) => s.id === targetId) ??
      null
    );
  }, [
    activeZLayer.settlements,
    cityBlueprintModalState.targetSettlementId,
    doc.layers.settlements,
    isReshapeCurrent,
  ]);

  const initialCityTitle = isReshapeCurrent
    ? doc.meta.title
    : isReshapeChild
      ? targetChildDoc?.meta.title ?? targetSettlement?.name ?? doc.meta.title ?? '王都'
      : targetSettlement?.name ?? doc.meta.title ?? '王都';
  const initialSettlementKind: SettlementKind = isReshapeCurrent
    ? scene.streetLayout?.settlementKind ?? 'city'
    : isReshapeChild
      ? ((targetChildDoc?.extensions['wms.streetLayout'] as
          | { settlementKind?: SettlementKind }
          | undefined)?.settlementKind ??
        targetSettlement?.kind ??
        'city')
      : targetSettlement?.kind ?? 'city';

  const effectiveParentSettlementName = isReshapeCurrent
    ? activeParentSettlementName ?? undefined
    : targetSettlement?.name ?? undefined;

  const excludeSettlementNames = useMemo(() => {
    const activeStub = atlasManifest.nodes[activeNodeId];
    const targetChildStub = targetChildNodeId ? atlasManifest.nodes[targetChildNodeId] : undefined;
    const parentDoc = isReshapeCurrent
      ? activeStub?.parentNodeId
        ? getNodeDocument(activeStub.parentNodeId) ?? nodesById[activeStub.parentNodeId] ?? null
        : null
      : doc;
    const excludeId = isReshapeCurrent
      ? activeStub?.parentAnchorRef?.layer === 'settlements'
        ? activeStub.parentAnchorRef.entityId
        : null
      : isReshapeChild
        ? (targetChildStub?.parentAnchorRef?.layer === 'settlements'
            ? targetChildStub.parentAnchorRef.entityId
            : cityBlueprintModalState.targetSettlementId)
        : targetSettlement?.id ?? null;
    return collectOtherOverworldSettlementNames(parentDoc, excludeId, initialCityTitle);
  }, [
    activeNodeId,
    atlasManifest.nodes,
    cityBlueprintModalState.targetSettlementId,
    doc,
    getNodeDocument,
    initialCityTitle,
    isReshapeChild,
    isReshapeCurrent,
    nodesById,
    targetChildNodeId,
    targetSettlement?.id,
  ]);

  const [cityTitle, setCityTitle] = useState<string>(initialCityTitle);
  const [promptText, setPromptText] = useState<string>('');
  const [blueprint, setBlueprint] = useState<CityBlueprintSpec>(() =>
    deepClone(CITY_BLUEPRINT_PRESETS[0].blueprint),
  );
  const [customSeed, setCustomSeed] = useState<string>('');
  const [worldbookName, setWorldbookName] = useState<string | null>(null);
  const [worldbookExcerpt, setWorldbookExcerpt] = useState<string>('');
  const [worldbookDragOver, setWorldbookDragOver] = useState<boolean>(false);

  // BYOK AI config synced from localStorage (0 duplicate config)
  const [aiConfig, setAiConfig] = useState<AiVisionProviderConfig>(() =>
    loadAiVisionConfig(),
  );
  const [savedProfiles, setSavedProfiles] = useState<SavedAiVisionProfile[]>(() =>
    loadSavedAiVisionProfiles(),
  );
  const [activeProfileId, setActiveProfileId] = useState<string>('');
  const [aiMissingKeyHint, setAiMissingKeyHint] = useState<boolean>(false);
  const [aiPlanning, setAiPlanning] = useState<boolean>(false);
  const [plannerNotice, setPlannerNotice] = useState<{
    tone: 'success' | 'warning' | 'error';
    message: string;
  } | null>(null);
  const [submitting, setSubmitting] = useState<boolean>(false);

  const aiAbortRef = useRef<AbortController | null>(null);
  const worldbookInputRef = useRef<HTMLInputElement | null>(null);
  const dialogRef = useDialogFocusTrap<HTMLDivElement>(isOpen && !studio.aiExtractOpen);

  // Abort any in-flight AI request if the modal unmounts unexpectedly
  useEffect(() => {
    return () => {
      aiAbortRef.current?.abort();
      aiAbortRef.current = null;
    };
  }, []);

  // Initialize modal state cleanly every time it opens
  useEffect(() => {
    if (!isOpen) {
      aiAbortRef.current?.abort();
      aiAbortRef.current = null;
      setAiPlanning(false);
      setSubmitting(false);
      return;
    }

    const cfg = loadAiVisionConfig();
    const profiles = loadSavedAiVisionProfiles();
    setAiConfig(cfg);
    setSavedProfiles(profiles);
    const matched = profiles.find(
      (p) =>
        p.config.provider === cfg.provider &&
        p.config.baseUrl === cfg.baseUrl &&
        p.config.model === cfg.model &&
        p.config.apiKey === cfg.apiKey,
    );
    setActiveProfileId(matched?.id ?? '');
    setAiMissingKeyHint(false);
    setPlannerNotice(null);
    setWorldbookName(null);
    setWorldbookExcerpt('');
    setCustomSeed('');
    setCityTitle(initialCityTitle);

    if (isReshapeCurrent) {
      const initialBp = buildInitialBlueprintFromDoc(
        doc,
        scene.streetLayout,
        initialCityTitle,
        initialSettlementKind,
      );
      setBlueprint(initialBp);
      setPromptText(initialBp.rawPrompt ?? '');
    } else if (isReshapeChild && targetChildDoc) {
      const initialBp = buildInitialBlueprintFromDoc(
        targetChildDoc,
        undefined,
        initialCityTitle,
        initialSettlementKind,
      );
      setBlueprint(initialBp);
      setPromptText(initialBp.rawPrompt ?? '');
    } else {
      // Auto-hydrate directly from mounted worldbook whenever it matches this city (ZERO fake presets!)
      if (mountedWorldbook) {
        const autoQuery = queryWorldbookForCity(mountedWorldbook, initialCityTitle, {
          parentSettlementName: effectiveParentSettlementName,
          excludeSettlementNames,
        });
        if (autoQuery.totalMatchedCount > 0) {
          const wbBp = buildCityBlueprintFromWorldbookQuery(autoQuery, {
            cityTitle: initialCityTitle,
            settlementKind: initialSettlementKind,
          });
          setBlueprint(wbBp);
          setPromptText(wbBp.rawPrompt ?? autoQuery.promptForBlueprint);
          setWorldbookName(mountedWorldbook.sourceName);
          setWorldbookExcerpt(autoQuery.aggregatedText);
          const featureParts: string[] = [];
          if (autoQuery.suggestedWallRings !== undefined) {
            featureParts.push(`${autoQuery.suggestedWallRings} 环城墙`);
          }
          if (autoQuery.districts.length > 0) {
            featureParts.push(`${autoQuery.districts.length} 处街区`);
          }
          if (wbBp.landmarks.length > 0) {
            featureParts.push(`${wbBp.landmarks.length} 处地标`);
          }
          if (wbBp.namedStreets.length > 0) {
            featureParts.push(`${wbBp.namedStreets.length} 条街道`);
          }
          setPlannerNotice({
            tone: 'success',
            message: `已自动从当前世界书「${mountedWorldbook.sourceName}」载入「${autoQuery.cityName}」真实设定 ${autoQuery.totalMatchedCount} 条${
              featureParts.length > 0 ? `（含 ${featureParts.join(' / ')}）` : ''
            }，已跳过默认预设模板。`,
          });
          return;
        }
      }

      // Pick a fitting default preset based on settlement kind ONLY when no worldbook lore matches
      const defaultPreset =
        (initialSettlementKind === 'port'
          ? CITY_BLUEPRINT_PRESETS.find(
              (p) =>
                p.id === 'crescent-harbor-trade-port' ||
                p.blueprint.morphology === 'crescent_harbor' ||
                p.blueprint.settlementKind === 'port',
            )
          : CITY_BLUEPRINT_PRESETS[0]) ?? CITY_BLUEPRINT_PRESETS[0];
      const nextBp = normalizeCityBlueprintSpec(deepClone(defaultPreset.blueprint), {
        title: initialCityTitle,
        settlementKind: initialSettlementKind,
      });
      setBlueprint(nextBp);
      setPromptText(defaultPreset.samplePrompt);
    }
  }, [
    isOpen,
    isReshapeCurrent,
    isReshapeChild,
    cityBlueprintModalState.targetSettlementId,
    targetChildNodeId,
  ]);

  // Refresh BYOK config immediately when user returns from AiExtractModal
  useEffect(() => {
    if (isOpen && !aiExtractOpen) {
      const refreshed = loadAiVisionConfig();
      const profiles = loadSavedAiVisionProfiles();
      setAiConfig(refreshed);
      setSavedProfiles(profiles);
      if (refreshed.apiKey.trim()) {
        setAiMissingKeyHint(false);
      }
    }
  }, [aiExtractOpen, isOpen]);

  useEffect(() => {
    return () => {
      aiAbortRef.current?.abort();
      aiAbortRef.current = null;
    };
  }, []);

  const sortedTiersDesc = useMemo(
    () => [...blueprint.tiers].sort((a, b) => b.zIndex - a.zIndex),
    [blueprint.tiers],
  );

  const tierLabelMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const t of blueprint.tiers) {
      map.set(t.id, `${t.shortCode} · ${t.label}`);
    }
    return map;
  }, [blueprint.tiers]);

  const effectiveTargetCityName = cityTitle.trim() || initialCityTitle;

  const mountedCityQuery = useMemo<WorldbookCityQueryResult | null>(() => {
    if (!isOpen || !mountedWorldbook || !effectiveTargetCityName) return null;
    return queryWorldbookForCity(mountedWorldbook, effectiveTargetCityName, {
      parentSettlementName: effectiveParentSettlementName,
      excludeSettlementNames,
    });
  }, [
    effectiveParentSettlementName,
    effectiveTargetCityName,
    excludeSettlementNames,
    isOpen,
    mountedWorldbook,
  ]);

  const showReplacePresetWithWorldbookCta = Boolean(
    isReshape &&
      mountedWorldbook &&
      mountedCityQuery &&
      mountedCityQuery.totalMatchedCount > 0 &&
      isBuiltInOrUntailoredBlueprint(blueprint, Boolean(worldbookName)),
  );

  if (!isOpen) {
    return null;
  }

  /* ---- Stack Mode & Presets ---- */

  const handleSelectStackMode = (nextMode: CityStackMode) => {
    setBlueprint((prev) => {
      if (nextMode === 'single') {
        const primaryTier =
          prev.tiers.find((t) => t.zIndex === 0) ??
          prev.tiers[0] ?? {
            id: 'floor-1f',
            zIndex: 0,
            label: `${cityTitle || '城池'}·主城区`,
            shortCode: '1F',
            role: 'outer' as const,
            radiusRatio: 1,
          };
        const singleTier: CityTierSpec = {
          ...primaryTier,
          zIndex: 0,
          shortCode: '1F',
          radiusRatio: 1,
        };
        return {
          ...prev,
          stackMode: 'single',
          tiers: [singleTier],
          landmarks: prev.landmarks.map((lm) => ({ ...lm, tierId: singleTier.id })),
          namedStreets: prev.namedStreets.map((st) => ({ ...st, tierId: singleTier.id })),
        };
      }

      if (prev.tiers.length < 2) {
        const baseTier: CityTierSpec = prev.tiers[0]
          ? { ...prev.tiers[0], zIndex: 0, shortCode: '1F', radiusRatio: 1 }
          : {
              id: 'floor-1f',
              zIndex: 0,
              label: nextMode === 'stacked_decks' ? '下城工坊层' : '一层·外城平民区',
              shortCode: '1F',
              role: nextMode === 'stacked_decks' ? 'deck' : 'outer',
              radiusRatio: nextMode === 'stacked_decks' ? 0.96 : 1,
            };
        const nextTiers: CityTierSpec[] =
          nextMode === 'stacked_decks'
            ? [
                { ...baseTier, radiusRatio: 0.96, role: 'deck' },
                {
                  id: 'floor-2f',
                  zIndex: 1,
                  label: '上城议会甲板',
                  shortCode: '2F',
                  role: 'deck',
                  radiusRatio: 0.96,
                },
              ]
            : [
                baseTier,
                {
                  id: 'floor-2f',
                  zIndex: 1,
                  label: '二层·商业与公会层',
                  shortCode: '2F',
                  role: 'commercial',
                  radiusRatio: 0.72,
                },
                {
                  id: 'floor-3f',
                  zIndex: 2,
                  label: '三层·王宫高台',
                  shortCode: '3F',
                  role: 'citadel',
                  radiusRatio: 0.48,
                },
              ];
        return {
          ...prev,
          stackMode: nextMode,
          tiers: nextTiers,
        };
      }

      let aboveRank = 0;
      const adjustedTiers = prev.tiers.map((t) => {
        if (nextMode === 'stacked_decks') {
          return { ...t, radiusRatio: 0.96 };
        }
        if (t.zIndex < 0) {
          return { ...t, radiusRatio: 0.85 };
        }
        const ratio =
          aboveRank === 0 ? 1 : Math.max(0.4, Math.round((1 - aboveRank * 0.22) * 100) / 100);
        aboveRank += 1;
        return { ...t, radiusRatio: ratio };
      });
      return {
        ...prev,
        stackMode: nextMode,
        tiers: adjustedTiers,
      };
    });
  };

  const handleApplyPreset = (preset: CityBlueprintPreset) => {
    const resolvedTitle = cityTitle.trim() || preset.blueprint.title || initialCityTitle;
    const parsed = normalizeCityBlueprintSpec(deepClone(preset.blueprint), {
      title: resolvedTitle,
      settlementKind: initialSettlementKind,
    });
    parsed.title = resolvedTitle;
    parsed.presetId = preset.id;
    parsed.rawPrompt = preset.samplePrompt;
    setPromptText(preset.samplePrompt);
    setBlueprint(parsed);
    setPlannerNotice({
      tone: 'success',
      message: `已载入预设「${preset.name}」（${parsed.tiers.length} 层 · ${parsed.landmarks.length} 处地标 · ${parsed.namedStreets.length} 条街道），可直接生成或微调。`,
    });
  };

  /* ---- Mounted Worldbook City Load & Auto-Parse ---- */

  const applyWorldbookCityQueryResult = (
    queryRes: WorldbookCityQueryResult,
    sourceLabel: string,
  ): CityBlueprintSpec => {
    const targetName = cityTitle.trim() || initialCityTitle;
    const wbBlueprint = buildCityBlueprintFromWorldbookQuery(queryRes, {
      cityTitle: targetName,
      settlementKind: initialSettlementKind,
      preferredStackMode: blueprint.stackMode,
    });
    const nextPrompt = wbBlueprint.rawPrompt ?? queryRes.promptForBlueprint ?? queryRes.aggregatedText;
    setWorldbookName(sourceLabel);
    setWorldbookExcerpt(queryRes.aggregatedText);
    setPromptText(nextPrompt);
    setBlueprint(wbBlueprint);

    setAiMissingKeyHint(false);
    const featureParts: string[] = [];
    if (queryRes.suggestedWallRings !== undefined) {
      featureParts.push(`${queryRes.suggestedWallRings} 环城墙`);
    }
    if (queryRes.districts.length > 0) {
      featureParts.push(`${queryRes.districts.length} 处街区`);
    }
    if (wbBlueprint.landmarks.length > 0) {
      featureParts.push(`${wbBlueprint.landmarks.length} 处地标`);
    }
    if (wbBlueprint.namedStreets.length > 0) {
      featureParts.push(`${wbBlueprint.namedStreets.length} 条街道`);
    }
    setPlannerNotice({
      tone: 'success',
      message: `已从世界书「${sourceLabel}」载入并解析「${queryRes.cityName}」专属设定 ${queryRes.totalMatchedCount} 条${
        featureParts.length > 0 ? `（含 ${featureParts.join(' / ')}）` : ''
      }，可直接生成或点击「✨ AI 深度规划」深度扩写。`,
    });
    return wbBlueprint;
  };

  const handleReplacePresetAndRebuildFromWorldbook = async () => {
    if (submitting || aiPlanning || !mountedWorldbook || !mountedCityQuery) return;
    setSubmitting(true);
    try {
      const wbBlueprint = applyWorldbookCityQueryResult(
        mountedCityQuery,
        mountedWorldbook.sourceName,
      );
      await generateCityFromBlueprint(wbBlueprint, {
        seed: customSeed.trim() || undefined,
      });
    } finally {
      setSubmitting(false);
    }
  };

  /* ---- Worldbook Drop / Upload ---- */

  const handleWorldbookFile = async (file: File | null | undefined) => {
    if (!file) return;
    try {
      const text = await file.text();
      const mounted = mountWorldbookText(text, file.name);
      if (mounted) {
        const cityRes = queryWorldbookForCity(
          mounted,
          cityTitle.trim() || initialCityTitle,
          {
            parentSettlementName: effectiveParentSettlementName,
            excludeSettlementNames,
          },
        );
        if (cityRes.totalMatchedCount > 0) {
          applyWorldbookCityQueryResult(cityRes, mounted.sourceName);
          return;
        }
      }
      const extracted = extractCityLoreFromWorldbookFile(
        text,
        file.name,
        cityTitle || initialCityTitle,
      );
      if (!extracted.excerpt) {
        showToast('未能从该文件提取到有效的城池设定文本', 'warning');
        return;
      }
      setWorldbookName(file.name);
      setWorldbookExcerpt(extracted.excerpt);
      setPromptText((prev) =>
        prev.trim()
          ? `${prev.trim()}\n\n${extracted.excerpt}`
          : extracted.excerpt,
      );
      setPlannerNotice({
        tone: 'success',
        message: `${extracted.summaryLabel}，点击「⚡ 本地秒解析」或「✨ AI 深度规划」即可生成蓝图。`,
      });
    } catch (err) {
      showToast(err instanceof Error ? err.message : '读取世界书文件失败', 'error');
    }
  };

  const handlePromptDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setWorldbookDragOver(false);
    const file = e.dataTransfer.files?.[0];
    void handleWorldbookFile(file);
  };

  /* ---- Local 0-Cost Parse & AI Deep Plan ---- */

  const handleLocalParse = () => {
    const combinedPrompt = promptText.trim() || worldbookExcerpt.trim();
    if (!combinedPrompt) {
      setPlannerNotice({
        tone: 'warning',
        message: '请先输入一段大白话城池设想，或点上方 RPG 预设模板体验！',
      });
      return;
    }
    const parsed = parseCityBlueprintPrompt(combinedPrompt, {
      title: cityTitle.trim() || initialCityTitle,
      settlementKind: initialSettlementKind,
      preferredStackMode: blueprint.stackMode,
    });
    setBlueprint((prev) => ({
      ...parsed,
      morphology: parsed.morphology ?? prev.morphology,
      wallRings: parsed.wallRings ?? prev.wallRings,
      waterFeatureMode: parsed.waterFeatureMode ?? prev.waterFeatureMode,
      cityScale: parsed.cityScale ?? prev.cityScale,
      prosperity: parsed.prosperity ?? prev.prosperity,
      ...(parsed.districts && parsed.districts.length > 0
        ? { districts: parsed.districts }
        : prev.districts && prev.districts.length > 0
          ? { districts: prev.districts }
          : {}),
    }));
    setAiMissingKeyHint(false);
    setPlannerNotice({
      tone: 'success',
      message: `本地秒解析完成（0 费用）：已识别 ${parsed.tiers.length} 层、${parsed.landmarks.length} 处地标与 ${parsed.namedStreets.length} 条地标街道。`,
    });
  };

  const handleAiDeepPlan = async () => {
    if (aiPlanning) return;
    const latestConfig = aiConfig;
    if (!latestConfig.apiKey.trim()) {
      setAiMissingKeyHint(true);
      setPlannerNotice({
        tone: 'warning',
        message: '尚未配置 AI 接口 Key，可先用免费「⚡ 本地秒解析」，或点右侧「去配置 API」填一次 Key 后全站通用。',
      });
      return;
    }

    const combinedPrompt = promptText.trim() || worldbookExcerpt.trim();
    if (!combinedPrompt) {
      setPlannerNotice({
        tone: 'warning',
        message: '请先填写城池构想描述或导入世界书片段，再让 AI 深度规划。',
      });
      return;
    }

    aiAbortRef.current?.abort();
    const controller = new AbortController();
    aiAbortRef.current = controller;
    setAiMissingKeyHint(false);
    setAiPlanning(true);
    setPlannerNotice(null);

    const anchorsSummary = (scene.boundaryAnchors ?? [])
      .map((a) => a.label)
      .filter(Boolean);

    try {
      const res = await planCityBlueprintWithAi({
        config: latestConfig,
        promptText: promptText.trim(),
        context: {
          cityName: cityTitle.trim() || initialCityTitle,
          settlementKind: initialSettlementKind,
          preferredStackMode: blueprint.stackMode,
          existingAnchorsSummary: anchorsSummary.length > 0 ? anchorsSummary : undefined,
          worldbookExcerpt: worldbookExcerpt.trim() || undefined,
        },
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;

      if (res.ok && res.blueprint) {
        setBlueprint(res.blueprint);
        if (res.blueprint.title?.trim() && !cityTitle.trim()) {
          setCityTitle(res.blueprint.title.trim());
        }
        setPlannerNotice({
          tone: 'success',
          message: `✨ ${res.message}`,
        });
      } else {
        setPlannerNotice({
          tone: 'error',
          message: res.message,
        });
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      setPlannerNotice({
        tone: 'error',
        message: err instanceof Error ? err.message : 'AI 城池规划请求失败，请稍后重试。',
      });
    } finally {
      if (aiAbortRef.current === controller) {
        aiAbortRef.current = null;
        setAiPlanning(false);
      }
    }
  };

  const handleCancelAiPlan = () => {
    aiAbortRef.current?.abort();
    aiAbortRef.current = null;
    setAiPlanning(false);
    setPlannerNotice({
      tone: 'warning',
      message: '已取消 AI 城池规划请求。',
    });
  };

  const handleSelectSavedProfile = (profileId: string) => {
    setActiveProfileId(profileId);
    const found = savedProfiles.find((p) => p.id === profileId);
    if (!found) return;
    setAiConfig(found.config);
    saveAiVisionConfig(found.config);
    if (found.config.apiKey.trim()) {
      setAiMissingKeyHint(false);
    }
  };

  /* ---- Lower Blueprint Editor Mutations ---- */

  const handleAddTier = (underground: boolean) => {
    setBlueprint((prev) => {
      const above = prev.tiers.filter((t) => t.zIndex >= 0);
      const below = prev.tiers.filter((t) => t.zIndex < 0);
      const nextZ = underground
        ? below.length > 0
          ? Math.min(...below.map((t) => t.zIndex)) - 1
          : -1
        : above.length > 0
          ? Math.max(...above.map((t) => t.zIndex)) + 1
          : 0;
      const shortCode = underground
        ? `B${Math.abs(nextZ)}`
        : `${above.length + 1}F`;
      let tierId = `floor-${shortCode.toLowerCase()}`;
      let suffix = 2;
      while (prev.tiers.some((t) => t.id === tierId)) {
        tierId = `floor-${shortCode.toLowerCase()}-${suffix}`;
        suffix += 1;
      }
      const nextMode: CityStackMode =
        prev.stackMode === 'single' ? 'tiered_citadel' : prev.stackMode;
      const label = underground
        ? `地下${Math.abs(nextZ)}层·暗渠黑市`
        : nextMode === 'stacked_decks'
          ? `${shortCode}·上层甲板`
          : `第${above.length + 1}层·高台城区`;
      const radiusRatio = underground
        ? 0.84
        : nextMode === 'stacked_decks'
          ? 0.96
          : Math.max(0.38, Math.round((1 - above.length * 0.22) * 100) / 100);
      const newTier: CityTierSpec = {
        id: tierId,
        zIndex: nextZ,
        label,
        shortCode,
        role: underground ? 'underworld' : nextMode === 'stacked_decks' ? 'deck' : 'citadel',
        radiusRatio,
      };
      return {
        ...prev,
        stackMode: nextMode,
        tiers: [...prev.tiers, newTier].sort((a, b) => a.zIndex - b.zIndex),
      };
    });
  };

  const handleUpdateTierLabel = (tierId: string, nextLabel: string) => {
    setBlueprint((prev) => ({
      ...prev,
      tiers: prev.tiers.map((t) => (t.id === tierId ? { ...t, label: nextLabel } : t)),
    }));
  };

  const handleDeleteTier = (tierId: string) => {
    setBlueprint((prev) => {
      if (prev.tiers.length <= 1) return prev;
      const remaining = prev.tiers.filter((t) => t.id !== tierId);
      const fallbackTier =
        remaining.find((t) => t.zIndex === 0) ?? remaining[0];
      return {
        ...prev,
        stackMode: remaining.length === 1 ? 'single' : prev.stackMode,
        tiers: remaining,
        landmarks: prev.landmarks.map((lm) =>
          lm.tierId === tierId ? { ...lm, tierId: fallbackTier.id } : lm,
        ),
        namedStreets: prev.namedStreets.map((st) =>
          st.tierId === tierId ? { ...st, tierId: fallbackTier.id } : st,
        ),
      };
    });
  };

  const handleQuickAddLandmark = (
    category: CityLandmarkCategory,
    defaultName: string,
  ) => {
    setBlueprint((prev) => {
      const meta = CITY_LANDMARK_CATEGORY_META[category];
      const existingSameCat = prev.landmarks.filter((l) => l.category === category).length;
      const name =
        existingSameCat === 0 ? defaultName : `${defaultName} ${existingSameCat + 1}`;
      const tierId = getPreferredTierIdForCategory(prev.tiers, category);
      const added: CityLandmarkSpec = {
        id: makeLocalId('lm'),
        name,
        category,
        tierId,
        size: meta.defaultSize,
        districtHint: meta.defaultDistrict,
        summary: meta.defaultSummary,
      };
      return {
        ...prev,
        landmarks: [...prev.landmarks, added],
      };
    });
  };

  const handleQuickAddStreet = () => {
    setBlueprint((prev) => {
      const primaryTier =
        prev.tiers.find((t) => t.zIndex === 0) ?? prev.tiers[0];
      const count = prev.namedStreets.length + 1;
      const added: CityNamedStreetSpec = {
        id: makeLocalId('st'),
        name: count === 1 ? '白银商业大道' : `星辉长街 ${count}`,
        tierId: primaryTier?.id ?? 'floor-1f',
        kind: count === 1 ? 'arterial' : 'street',
      };
      return {
        ...prev,
        namedStreets: [...prev.namedStreets, added],
      };
    });
  };

  const handleUpdateLandmark = (
    landmarkId: string,
    patch: Partial<CityLandmarkSpec>,
  ) => {
    setBlueprint((prev) => ({
      ...prev,
      landmarks: prev.landmarks.map((lm) =>
        lm.id === landmarkId ? { ...lm, ...patch } : lm,
      ),
    }));
  };

  const handleDeleteLandmark = (landmarkId: string) => {
    setBlueprint((prev) => ({
      ...prev,
      landmarks: prev.landmarks.filter((lm) => lm.id !== landmarkId),
    }));
  };

  const handleUpdateStreet = (
    streetId: string,
    patch: Partial<CityNamedStreetSpec>,
  ) => {
    setBlueprint((prev) => ({
      ...prev,
      namedStreets: prev.namedStreets.map((st) =>
        st.id === streetId ? { ...st, ...patch } : st,
      ),
    }));
  };

  const handleDeleteStreet = (streetId: string) => {
    setBlueprint((prev) => ({
      ...prev,
      namedStreets: prev.namedStreets.filter((st) => st.id !== streetId),
    }));
  };

  /* ---- Final Submit ---- */

  const handleConfirmGenerate = async () => {
    if (submitting) return;
    setSubmitting(true);
    try {
      const finalSpec = normalizeCityBlueprintSpec(
        {
          ...blueprint,
          title: cityTitle.trim() || initialCityTitle,
          settlementKind: initialSettlementKind,
          rawPrompt: promptText.trim() || undefined,
        },
        {
          title: cityTitle.trim() || initialCityTitle,
          settlementKind: initialSettlementKind,
        },
      );
      await generateCityFromBlueprint(finalSpec, {
        seed: customSeed.trim() || undefined,
      });
    } catch (err) {
      setPlannerNotice({
        tone: 'error',
        message: err instanceof Error ? err.message : '生成城池失败，请检查参数后重试。',
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={isReshape ? '定制分层与地标' : '定制多层城池'}
      className="fixed inset-0 z-[45] flex items-center justify-center bg-black/45 p-2 backdrop-blur-xs sm:p-4 md:p-6"
      onClick={closeCityBlueprintModal}
    >
      <div
        ref={dialogRef}
        className="wms-glass-elevated flex max-h-[92vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl text-[13px] text-[var(--wms-text)]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Hidden Worldbook File Input */}
        <input
          ref={worldbookInputRef}
          type="file"
          accept=".json,.txt,application/json,text/plain"
          aria-label="导入世界书城池设定文件"
          className="hidden"
          onChange={(e) => {
            void handleWorldbookFile(e.target.files?.[0]);
            e.currentTarget.value = '';
          }}
        />

        {/* ==================== HEADER ==================== */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--wms-border)] px-4 py-3 sm:px-5">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[var(--wms-accent-soft)] text-[var(--wms-accent)]">
              <Landmark className="h-4 w-4" />
            </div>
            <div className="min-w-0 flex-1">
              <h2 className="m-0 truncate text-[15px] font-semibold sm:text-[16px]">
                {isReshapeChild
                  ? `重新定制「${cityTitle || initialCityTitle}」并进入`
                  : isReshapeCurrent
                    ? '重塑当前城池的骨架与地标'
                    : '定制城池蓝图与 RPG 地标'}
              </h2>
              <p className="m-0 truncate text-[11.5px] text-[var(--wms-text-muted)]">
                用大白话写下楼层、公会、酒馆和地标街，支持 0 费用本地秒解析或 AI 深度扩写
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <label className="hidden items-center gap-1.5 text-[12px] text-[var(--wms-text-muted)] sm:inline-flex">
              <span>城池名</span>
              <input
                type="text"
                value={cityTitle}
                onChange={(e) => setCityTitle(e.target.value)}
                placeholder="输入城池名称"
                aria-label="城池名称"
                className="w-[148px] rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1 text-[12.5px] font-medium text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
              />
            </label>
            <button
              type="button"
              onClick={closeCityBlueprintModal}
              aria-label="关闭定制城池弹窗"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl text-[var(--wms-text-muted)] transition-colors hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* ==================== SCROLLABLE BODY (3 ZONES) ==================== */}
        <div className="wms-scroll flex flex-1 flex-col gap-4 overflow-y-auto px-4 py-3.5 sm:px-5">
          {/* Mobile city name input */}
          <div className="flex items-center gap-2 sm:hidden">
            <label className="shrink-0 text-[12px] text-[var(--wms-text-muted)]">
              城池名称
            </label>
            <input
              type="text"
              value={cityTitle}
              onChange={(e) => setCityTitle(e.target.value)}
              placeholder="输入城池名称"
              aria-label="移动端城池名称"
              className="min-w-0 flex-1 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1.5 text-[13px] font-medium text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
            />
          </div>

          {/* Prominent 1-Click Top CTA when reshaping an untailored preset city while mounted worldbook matches */}
          {showReplacePresetWithWorldbookCta && mountedWorldbook && mountedCityQuery && (
            <div
              role="region"
              aria-label="用世界书真实设定替换当前预设"
              className="flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border border-emerald-500/45 bg-emerald-500/12 px-3.5 py-2.5 text-[12.5px] text-[var(--wms-text)] shadow-xs"
            >
              <div className="flex min-w-0 flex-1 items-start gap-2">
                <BookOpen className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                <div className="min-w-0">
                  <div className="font-semibold text-[var(--wms-text)]">
                    检测到世界书「{mountedWorldbook.sourceName}」含「{mountedCityQuery.cityName}」真实设定（{mountedCityQuery.totalMatchedCount} 条）
                  </div>
                  <div className="mt-0.5 text-[11.5px] text-[var(--wms-text-muted)]">
                    当前城池仍在使用内置预设，可一键替换为世界书真实的城墙、街区、地标与街道（Ctrl+Z 可撤销）。
                  </div>
                </div>
              </div>
              <button
                type="button"
                disabled={submitting || aiPlanning}
                onClick={() => void handleReplacePresetAndRebuildFromWorldbook()}
                aria-label="用世界书真实设定替换当前预设并重建"
                className="inline-flex min-h-[34px] shrink-0 items-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 py-1.5 text-[12.5px] font-semibold text-white shadow-xs transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                {submitting ? (
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                ) : (
                  <Sparkles className="h-3.5 w-3.5 shrink-0" />
                )}
                用世界书真实设定替换当前预设并重建
              </button>
            </div>
          )}

          {/* ---------- TOP ZONE: Stack Mode 3 Cards + 3 One-Click RPG Presets ---------- */}
          <section className="flex flex-col gap-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-[var(--wms-text)]">
                <Layers className="h-3.5 w-3.5 text-[var(--wms-accent)]" />
                1. 选择城池空间形态
              </span>
              <span className="text-[11px] text-[var(--wms-text-muted)]">
                支持单层平铺或 2–7 层立体纵深
              </span>
            </div>

            <div
              role="radiogroup"
              aria-label="选择城池空间形态"
              className="grid grid-cols-1 gap-2 sm:grid-cols-3"
            >
              {STACK_MODE_CARDS.map((card) => {
                const active = blueprint.stackMode === card.mode;
                return (
                  <button
                    key={card.mode}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    onClick={() => handleSelectStackMode(card.mode)}
                    className={`flex flex-col gap-1 rounded-xl border p-2.5 text-left transition-colors ${
                      active
                        ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)]'
                        : 'border-[var(--wms-border)] bg-[var(--wms-surface)] hover:bg-[var(--wms-surface-hover)]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <span
                        className={`text-[13px] font-semibold ${
                          active ? 'text-[var(--wms-accent)]' : 'text-[var(--wms-text)]'
                        }`}
                      >
                        {card.title}
                      </span>
                      <span
                        className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                          active
                            ? 'bg-[var(--wms-accent)] text-[var(--wms-accent-text)]'
                            : 'bg-[var(--wms-surface-elevated)] text-[var(--wms-text-muted)]'
                        }`}
                      >
                        {card.badge}
                      </span>
                    </div>
                    <p className="m-0 text-[11.5px] leading-snug text-[var(--wms-text-muted)]">
                      {card.subtitle}
                    </p>
                  </button>
                );
              })}
            </div>

            {/* Phase 7 Quick Cartographic Architecture Pills (Morphology / Wall Rings / Water / Scale & Prosperity) */}
            <div className="grid grid-cols-1 gap-2.5 rounded-2xl border border-[var(--wms-border)] bg-[var(--wms-surface)] p-3 md:grid-cols-2">
              {/* 1. City Morphology */}
              <div className="flex flex-col gap-1.5 md:col-span-2">
                <span className="text-[11.5px] font-semibold text-[var(--wms-text-muted)]">
                  城市骨架
                </span>
                <div
                  role="group"
                  aria-label="选择城市骨架形态"
                  className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-3"
                >
                  {ALL_CITY_MORPHOLOGIES.map((morph) => {
                    const info = CITY_MORPHOLOGY_OPTIONS[morph];
                    const active = (blueprint.morphology ?? 'organic_medieval') === morph;
                    return (
                      <button
                        key={morph}
                        type="button"
                        aria-pressed={active}
                        title={info.desc}
                        onClick={() =>
                          setBlueprint((prev) => ({
                            ...prev,
                            morphology: morph,
                            morphologySubtype: 'default',
                          }))
                        }
                        className={`flex min-h-[34px] flex-col items-start justify-center rounded-lg border px-2.5 py-1.5 text-left transition-colors ${
                          active
                            ? 'border-[var(--wms-accent)] bg-[var(--wms-accent)] text-[var(--wms-accent-text)] shadow-xs'
                            : 'border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] text-[var(--wms-text)] hover:bg-[var(--wms-surface-hover)]'
                        }`}
                      >
                        <span className="w-full truncate text-[12px] font-semibold">
                          {info.label}
                        </span>
                        <span
                          className={`w-full truncate text-[10.5px] ${
                            active
                              ? 'text-[var(--wms-accent-text)]/85'
                              : 'text-[var(--wms-text-muted)]'
                          }`}
                        >
                          {info.desc}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 2. Planar Wall Rings */}
              <div className="flex flex-col gap-1.5">
                <span className="text-[11.5px] font-semibold text-[var(--wms-text-muted)]">
                  平面城墙
                </span>
                <div
                  role="group"
                  aria-label="选择平面城墙环数"
                  className="grid grid-cols-2 gap-1 sm:grid-cols-4"
                >
                  {ALL_CITY_WALL_RING_COUNTS.map((rings) => {
                    const info = CITY_WALL_RING_OPTIONS[rings];
                    const defaultRings: CityWallRingCount =
                      initialSettlementKind === 'village' ? 0 : 1;
                    const active = (blueprint.wallRings ?? defaultRings) === rings;
                    return (
                      <button
                        key={rings}
                        type="button"
                        aria-pressed={active}
                        title={info.desc}
                        onClick={() =>
                          setBlueprint((prev) => ({ ...prev, wallRings: rings }))
                        }
                        className={`min-h-[30px] whitespace-nowrap rounded-lg border px-1.5 py-1 text-center text-[11.5px] font-medium transition-colors ${
                          active
                            ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)] font-semibold text-[var(--wms-accent)]'
                            : 'border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] text-[var(--wms-text)] hover:bg-[var(--wms-surface-hover)]'
                        }`}
                      >
                        {info.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* 3. Scale & Prosperity */}
              <div className="flex flex-col gap-1.5">
                <span className="text-[11.5px] font-semibold text-[var(--wms-text-muted)]">
                  规模与繁荣度
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  <div
                    role="group"
                    aria-label="选择城市规模档位"
                    className="inline-flex flex-1 gap-0.5 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] p-0.5"
                  >
                    {ALL_CITY_SCALE_TIERS.map((scale) => {
                      const defaultScale: CityScaleTier =
                        initialSettlementKind === 'capital'
                          ? 'megacity'
                          : initialSettlementKind === 'village' ||
                              initialSettlementKind === 'town'
                            ? 'town'
                            : 'grand_city';
                      const active = (blueprint.cityScale ?? defaultScale) === scale;
                      return (
                        <button
                          key={scale}
                          type="button"
                          aria-pressed={active}
                          onClick={() =>
                            setBlueprint((prev) => ({ ...prev, cityScale: scale }))
                          }
                          className={`min-h-[26px] flex-1 whitespace-nowrap rounded-md px-2 py-0.5 text-[11.5px] font-medium transition-colors ${
                            active
                              ? 'bg-[var(--wms-accent)] text-[var(--wms-accent-text)] shadow-xs'
                              : 'text-[var(--wms-text-muted)] hover:text-[var(--wms-text)]'
                          }`}
                        >
                          {CITY_SCALE_OPTIONS[scale].label}
                        </button>
                      );
                    })}
                  </div>
                  <div
                    role="group"
                    aria-label="选择城市繁荣度"
                    className="inline-flex flex-1 gap-0.5 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] p-0.5"
                  >
                    {ALL_CITY_PROSPERITY_TIERS.map((prosp) => {
                      const defaultProsp: CityProsperityTier =
                        initialSettlementKind === 'capital' ? 'metropolis' : 'bustling';
                      const active = (blueprint.prosperity ?? defaultProsp) === prosp;
                      return (
                        <button
                          key={prosp}
                          type="button"
                          aria-pressed={active}
                          onClick={() =>
                            setBlueprint((prev) => ({ ...prev, prosperity: prosp }))
                          }
                          className={`min-h-[26px] flex-1 whitespace-nowrap rounded-md px-1.5 py-0.5 text-[11.5px] font-medium transition-colors ${
                            active
                              ? 'bg-[var(--wms-accent)] text-[var(--wms-accent-text)] shadow-xs'
                              : 'text-[var(--wms-text-muted)] hover:text-[var(--wms-text)]'
                          }`}
                        >
                          {CITY_PROSPERITY_OPTIONS[prosp].label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>

              {/* 4. Water Feature Mode */}
              <div className="flex flex-col gap-1.5 md:col-span-2">
                <span className="text-[11.5px] font-semibold text-[var(--wms-text-muted)]">
                  水系格局
                </span>
                <div
                  role="group"
                  aria-label="选择水系格局"
                  className="flex flex-wrap gap-1.5"
                >
                  {ALL_CITY_WATER_FEATURE_MODES.map((wMode) => {
                    const active = (blueprint.waterFeatureMode ?? 'auto') === wMode;
                    return (
                      <button
                        key={wMode}
                        type="button"
                        aria-pressed={active}
                        onClick={() =>
                          setBlueprint((prev) => ({ ...prev, waterFeatureMode: wMode }))
                        }
                        className={`min-h-[28px] whitespace-nowrap rounded-lg border px-2.5 py-0.5 text-[11.5px] font-medium transition-colors ${
                          active
                            ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)] font-semibold text-[var(--wms-accent)]'
                            : 'border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] text-[var(--wms-text)] hover:bg-[var(--wms-surface-hover)]'
                        }`}
                      >
                        {CITY_WATER_MODE_OPTIONS[wMode].label}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* One-Click RPG Preset Buttons (9 Morphologies incl. Wave 7 Cross-Civilization Presets) */}
            <div className="flex flex-col gap-1.5 pt-0.5">
              <span className="text-[11.5px] font-medium text-[var(--wms-text-muted)]">
                一键开箱 RPG 预设（点击立刻填入示例描述并同步全部骨架与蓝图）：
              </span>
              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
                {ALL_CITY_BLUEPRINT_PRESETS.map((preset) => {
                  const isActivePreset = blueprint.presetId === preset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() => handleApplyPreset(preset)}
                      className={`flex flex-col gap-0.5 rounded-xl border px-2.5 py-2 text-left transition-colors ${
                        isActivePreset
                          ? 'border-[var(--wms-accent)] bg-[var(--wms-accent-soft)]/70'
                          : 'border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] hover:bg-[var(--wms-surface-hover)]'
                      }`}
                    >
                      <span className="truncate text-[12.5px] font-semibold text-[var(--wms-text)]">
                        {preset.name}
                      </span>
                      <span className="truncate text-[11px] text-[var(--wms-text-muted)]">
                        {preset.subtitle}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          </section>

          {/* ---------- MIDDLE ZONE: Plain-Language Prompt + Worldbook + Parse / AI Plan ---------- */}
          <section className="flex flex-col gap-2 rounded-2xl border border-[var(--wms-border)] bg-[var(--wms-surface)] p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label
                htmlFor="wms-city-blueprint-prompt"
                className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-[var(--wms-text)]"
              >
                <BookOpen className="h-3.5 w-3.5 text-[var(--wms-accent)]" />
                2. 描述你的城池（支持大白话或拖入世界书 .json / .txt）
              </label>

              <div className="flex items-center gap-1.5">
                {worldbookName && (
                  <span className="inline-flex max-w-[180px] items-center gap-1 rounded-full bg-[var(--wms-accent-soft)] px-2 py-0.5 text-[11px] text-[var(--wms-accent)]">
                    <span className="truncate">{worldbookName}</span>
                    <button
                      type="button"
                      onClick={() => {
                        setWorldbookName(null);
                        setWorldbookExcerpt('');
                      }}
                      aria-label="清除已导入世界书"
                      className="hover:opacity-75"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => worldbookInputRef.current?.click()}
                  aria-label="导入世界书片段 (.json / .txt)"
                  className="inline-flex min-h-[28px] items-center gap-1 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)]"
                >
                  <FileUp className="h-3.5 w-3.5 text-[var(--wms-accent)]" />
                  导入世界书 (.json / .txt)
                </button>
              </div>
            </div>

            {/* Auto-Detected Session Mounted Worldbook City Lore Banner */}
            {mountedWorldbook && mountedCityQuery && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--wms-accent)]/50 bg-[var(--wms-accent-soft)]/60 px-3 py-2 text-[12px]">
                <div className="flex min-w-0 flex-1 items-start gap-2">
                  <BookOpen className="mt-0.5 h-4 w-4 shrink-0 text-[var(--wms-accent)]" />
                  <div className="min-w-0">
                    <div className="font-semibold text-[var(--wms-text)]">
                      {mountedCityQuery.totalMatchedCount > 0
                        ? `已关联当前世界书 · 找到「${mountedCityQuery.cityName}」专属设定 ${mountedCityQuery.totalMatchedCount} 条（含多环城墙/街区/地标）`
                        : `已关联当前世界书「${mountedWorldbook.sourceName}」（暂未匹配到「${mountedCityQuery.cityName}」同名条目，可修改上方城池名检索）`}
                    </div>
                    {mountedCityQuery.totalMatchedCount > 0 && (
                      <div className="mt-0.5 flex flex-wrap gap-x-2 gap-y-0.5 text-[11px] text-[var(--wms-text-muted)]">
                        {mountedCityQuery.suggestedWallRings !== undefined && (
                          <span>城墙：{mountedCityQuery.suggestedWallRings} 环</span>
                        )}
                        {mountedCityQuery.districts.length > 0 && (
                          <span>街区：{mountedCityQuery.districts.length} 处</span>
                        )}
                        {mountedCityQuery.landmarks.length > 0 && (
                          <span>地标：{mountedCityQuery.landmarks.length} 处</span>
                        )}
                        {mountedCityQuery.streets.length > 0 && (
                          <span>街道：{mountedCityQuery.streets.length} 条</span>
                        )}
                      </div>
                    )}
                  </div>
                </div>
                {mountedCityQuery.totalMatchedCount > 0 && (
                  <button
                    type="button"
                    disabled={aiPlanning}
                    onClick={() =>
                      applyWorldbookCityQueryResult(
                        mountedCityQuery,
                        mountedWorldbook.sourceName,
                      )
                    }
                    aria-label="载入该城全部设定并解析"
                    className="inline-flex min-h-[32px] shrink-0 items-center gap-1.5 rounded-xl bg-[var(--wms-accent)] px-3 py-1.5 text-[12px] font-semibold text-[var(--wms-accent-text)] shadow-xs transition-opacity hover:opacity-90 disabled:opacity-50"
                  >
                    <Zap className="h-3.5 w-3.5 shrink-0" />
                    载入该城全部设定并解析
                  </button>
                )}
              </div>
            )}

            <div
              onDragOver={(e) => {
                e.preventDefault();
                setWorldbookDragOver(true);
              }}
              onDragLeave={() => setWorldbookDragOver(false)}
              onDrop={handlePromptDrop}
              className={`relative rounded-xl transition-colors ${
                worldbookDragOver
                  ? 'ring-2 ring-[var(--wms-accent)] ring-offset-1'
                  : ''
              }`}
            >
              <textarea
                id="wms-city-blueprint-prompt"
                rows={3}
                value={promptText}
                onChange={(e) => setPromptText(e.target.value)}
                placeholder="例：这是一座分三层的白石王都。一层外城有冒险者公会、老酒馆街和三家旅店；二层中城有白银商业大道、炼金术师公会和铁匠铺；三层顶层是星辉王宫与皇家圣殿；地下还有一层暗巷黑市。"
                className="w-full resize-y rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] p-2.5 text-[13px] leading-relaxed text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
              />
              {worldbookDragOver && (
                <div className="pointer-events-none absolute inset-0 flex items-center justify-center rounded-xl bg-[var(--wms-accent-soft)]/90 text-[13px] font-semibold text-[var(--wms-accent)]">
                  松开鼠标，提取世界书城池设定片段
                </div>
              )}
            </div>

            {/* Dual Action Buttons: 0-Cost Local Parse vs AI Deep Plan */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={handleLocalParse}
                  disabled={aiPlanning}
                  aria-label="本地秒解析（0 费用）"
                  className="inline-flex min-h-[34px] items-center gap-1.5 rounded-xl border border-[var(--wms-border-strong)] bg-[var(--wms-surface-elevated)] px-3 py-1.5 text-[12.5px] font-semibold text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)] disabled:opacity-50"
                >
                  <Zap className="h-3.5 w-3.5 text-amber-500" />
                  本地秒解析（0 费用）
                </button>

                {aiPlanning ? (
                  <button
                    type="button"
                    onClick={handleCancelAiPlan}
                    className="inline-flex min-h-[34px] items-center gap-1.5 rounded-xl border border-[var(--wms-danger)]/50 bg-[var(--wms-danger-soft)] px-3 py-1.5 text-[12.5px] font-medium text-[var(--wms-danger)]"
                  >
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    AI 规划中...（点击取消）
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => void handleAiDeepPlan()}
                    aria-label="AI 深度规划"
                    className="inline-flex min-h-[34px] items-center gap-1.5 rounded-xl bg-[var(--wms-accent-soft)] px-3 py-1.5 text-[12.5px] font-semibold text-[var(--wms-accent)] transition-opacity hover:opacity-90"
                  >
                    <Sparkles className="h-3.5 w-3.5" />
                    AI 深度规划
                  </button>
                )}
              </div>

              {/* Active BYOK Model / Saved Profile Switcher (0 duplicate setup) */}
              <div className="flex items-center gap-1.5 text-[11.5px] text-[var(--wms-text-muted)]">
                {savedProfiles.length > 0 && (
                  <select
                    aria-label="切换已保存 AI 配置方案"
                    value={activeProfileId}
                    onChange={(e) => handleSelectSavedProfile(e.target.value)}
                    className="max-w-[156px] rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2 py-1 text-[11.5px] text-[var(--wms-text)] outline-none"
                  >
                    <option value="">
                      当前：{aiConfig.model || '未填模型'}
                    </option>
                    {savedProfiles.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                )}
                {savedProfiles.length === 0 && aiConfig.apiKey.trim() && (
                  <span className="rounded-lg bg-[var(--wms-surface-elevated)] px-2 py-1 font-mono text-[11px]">
                    已复用：{aiConfig.model}
                  </span>
                )}
                <button
                  type="button"
                  onClick={openAiExtract}
                  aria-label="打开 AI 接口配置"
                  title="复用全站本机 AI 接口配置（API Key 仅存于本机浏览器）"
                  className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11.5px] text-[var(--wms-text-muted)] transition-colors hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]"
                >
                  <KeyRound className="h-3 w-3" />
                  {aiConfig.apiKey.trim() ? '接口设置' : '配置 API'}
                </button>
              </div>
            </div>

            {/* Gentle inline hint when API key is missing (zero native dialogs) */}
            {aiMissingKeyHint && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[12px] text-[var(--wms-text)]">
                <span className="inline-flex items-center gap-1.5">
                  <AlertTriangle className="h-4 w-4 shrink-0 text-amber-500" />
                  尚未填写 AI API Key（本地秒解析完全免费可用，如需 AI 深度扩写请先填一次 Key）
                </span>
                <button
                  type="button"
                  onClick={openAiExtract}
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--wms-accent)] px-2.5 py-1 text-[11.5px] font-semibold text-[var(--wms-accent-text)] transition-opacity hover:opacity-90"
                >
                  <KeyRound className="h-3 w-3" />
                  去配置 API
                </button>
              </div>
            )}

            {/* Inline status / parse / AI result notice */}
            {plannerNotice && !aiMissingKeyHint && (
              <div
                className={`flex items-start gap-1.5 rounded-xl border px-3 py-2 text-[12px] ${
                  plannerNotice.tone === 'success'
                    ? 'border-emerald-500/35 bg-emerald-500/10 text-[var(--wms-text)]'
                    : plannerNotice.tone === 'warning'
                      ? 'border-amber-500/35 bg-amber-500/10 text-[var(--wms-text)]'
                      : 'border-[var(--wms-danger)]/40 bg-[var(--wms-danger-soft)] text-[var(--wms-danger)]'
                }`}
              >
                {plannerNotice.tone === 'success' ? (
                  <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-500" />
                ) : (
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                )}
                <span>{plannerNotice.message}</span>
              </div>
            )}
          </section>

          {/* ---------- LOWER ZONE: Interactive Tiers, Landmarks & Named Streets Editor ---------- */}
          <section className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-[12.5px] font-semibold text-[var(--wms-text)]">
                <Building2 className="h-3.5 w-3.5 text-[var(--wms-accent)]" />
                3. 蓝图清单预览与微调（楼层 · 地标建筑 · 地标街道）
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => handleAddTier(false)}
                  aria-label="新增地上楼层"
                  className="inline-flex min-h-[28px] items-center gap-1 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2 py-1 text-[11.5px] font-medium text-[var(--wms-text)] hover:bg-[var(--wms-surface-hover)]"
                >
                  <Plus className="h-3 w-3 text-[var(--wms-accent)]" />
                  新增上层
                </button>
                <button
                  type="button"
                  onClick={() => handleAddTier(true)}
                  aria-label="新增地下楼层"
                  className="inline-flex min-h-[28px] items-center gap-1 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2 py-1 text-[11.5px] font-medium text-[var(--wms-text)] hover:bg-[var(--wms-surface-hover)]"
                >
                  <Plus className="h-3 w-3 text-[var(--wms-accent)]" />
                  新增地下层
                </button>
              </div>
            </div>

            {/* 3.1 Tiers List */}
            <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
              {sortedTiersDesc.map((tier) => {
                const lmCount = blueprint.landmarks.filter(
                  (l) => l.tierId === tier.id,
                ).length;
                const stCount = blueprint.namedStreets.filter(
                  (s) => s.tierId === tier.id,
                ).length;
                return (
                  <div
                    key={tier.id}
                    className="flex items-center gap-2 rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2.5 py-1.5"
                  >
                    <span className="flex h-7 w-9 shrink-0 items-center justify-center rounded-lg bg-[var(--wms-accent-soft)] font-mono text-[11px] font-bold text-[var(--wms-accent)]">
                      {tier.shortCode}
                    </span>
                    <input
                      type="text"
                      value={tier.label}
                      onChange={(e) => handleUpdateTierLabel(tier.id, e.target.value)}
                      aria-label={`编辑楼层 ${tier.shortCode} 名称`}
                      className="min-w-0 flex-1 rounded-md border border-transparent bg-transparent px-1.5 py-0.5 text-[12.5px] font-medium text-[var(--wms-text)] outline-none hover:border-[var(--wms-border)] focus:border-[var(--wms-accent)] focus:bg-[var(--wms-surface)]"
                    />
                    <span className="shrink-0 font-mono text-[10.5px] text-[var(--wms-text-muted)]">
                      {lmCount}地标 · {stCount}街
                    </span>
                    <button
                      type="button"
                      disabled={blueprint.tiers.length <= 1}
                      onClick={() => handleDeleteTier(tier.id)}
                      aria-label={`删除楼层 ${tier.label}`}
                      title={
                        blueprint.tiers.length <= 1
                          ? '至少保留 1 个楼层'
                          : '删除该层（其地标会自动合并到主层）'
                      }
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--wms-text-muted)] transition-colors hover:bg-[var(--wms-danger-soft)] hover:text-[var(--wms-danger)] disabled:opacity-30"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                );
              })}
            </div>

            {/* 3.2 Quick-Add RPG Landmark & Street Chips */}
            <div className="flex flex-wrap items-center gap-1.5 rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface)] px-2.5 py-2">
              <span className="mr-0.5 text-[11.5px] font-medium text-[var(--wms-text-muted)]">
                快捷添加：
              </span>
              {QUICK_ADD_LANDMARK_CHIPS.map((chip) => (
                <button
                  key={chip.category}
                  type="button"
                  onClick={() => handleQuickAddLandmark(chip.category, chip.defaultName)}
                  className="inline-flex items-center gap-0.5 rounded-full border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2 py-0.5 text-[11.5px] font-medium text-[var(--wms-text)] transition-colors hover:border-[var(--wms-accent)] hover:bg-[var(--wms-accent-soft)] hover:text-[var(--wms-accent)]"
                >
                  <Plus className="h-3 w-3" />
                  {chip.label}
                </button>
              ))}
              <button
                type="button"
                onClick={handleQuickAddStreet}
                className="inline-flex items-center gap-0.5 rounded-full border border-[var(--wms-accent)]/50 bg-[var(--wms-accent-soft)] px-2 py-0.5 text-[11.5px] font-semibold text-[var(--wms-accent)] transition-opacity hover:opacity-90"
              >
                <Plus className="h-3 w-3" />
                地标街
              </button>
            </div>

            {/* 3.3 Landmarks Editable List */}
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between text-[12px] text-[var(--wms-text-muted)]">
                <span className="inline-flex items-center gap-1 font-medium">
                  <MapPin className="h-3.5 w-3.5 text-[var(--wms-accent)]" />
                  RPG 地标建筑（{blueprint.landmarks.length}）
                </span>
                <span className="text-[11px]">
                  每座地标均带专属复合建筑造型，生成后可点选、拖拽与继续下钻室内
                </span>
              </div>

              {blueprint.landmarks.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[var(--wms-border)] py-4 text-center text-[12px] text-[var(--wms-text-muted)]">
                  暂未指定地标建筑，可点上方快捷标签添加（或直接生成基础街区）
                </div>
              ) : (
                <div className="flex flex-col gap-1.5">
                  {blueprint.landmarks.map((lm) => {
                    const meta = CITY_LANDMARK_CATEGORY_META[lm.category];
                    return (
                      <div
                        key={lm.id}
                        className="flex flex-col gap-1.5 rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] p-2"
                      >
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            title={meta?.labelZh}
                            className="inline-flex h-6 min-w-[28px] shrink-0 items-center justify-center rounded-md bg-[var(--wms-accent-soft)] px-1.5 text-[11px] font-bold text-[var(--wms-accent)]"
                          >
                            {meta?.badgeText ?? '标'}
                          </span>
                          <input
                            type="text"
                            value={lm.name}
                            onChange={(e) =>
                              handleUpdateLandmark(lm.id, { name: e.target.value })
                            }
                            aria-label="地标名称"
                            placeholder="地标建筑名称"
                            className="min-w-[120px] flex-1 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface)] px-2 py-1 text-[12.5px] font-medium text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
                          />
                          <select
                            aria-label={`选择「${lm.name}」建筑分类`}
                            value={lm.category}
                            onChange={(e) =>
                              handleUpdateLandmark(lm.id, {
                                category: e.target.value as CityLandmarkCategory,
                              })
                            }
                            className="rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface)] px-2 py-1 text-[11.5px] text-[var(--wms-text)] outline-none"
                          >
                            {ALL_CITY_LANDMARK_CATEGORIES.map((cat) => (
                              <option key={cat} value={cat}>
                                {CITY_LANDMARK_CATEGORY_META[cat].labelZh}
                              </option>
                            ))}
                          </select>
                          <select
                            aria-label={`选择「${lm.name}」所属楼层`}
                            value={lm.tierId}
                            onChange={(e) =>
                              handleUpdateLandmark(lm.id, { tierId: e.target.value })
                            }
                            className="max-w-[140px] rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface)] px-2 py-1 text-[11.5px] text-[var(--wms-text)] outline-none"
                          >
                            {sortedTiersDesc.map((tier) => (
                              <option key={tier.id} value={tier.id}>
                                {tierLabelMap.get(tier.id) ?? tier.label}
                              </option>
                            ))}
                          </select>
                          <select
                            aria-label={`选择「${lm.name}」建筑体量`}
                            value={lm.size ?? 'medium'}
                            onChange={(e) =>
                              handleUpdateLandmark(lm.id, {
                                size: e.target.value as CityLandmarkSize,
                              })
                            }
                            className="rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface)] px-1.5 py-1 text-[11.5px] text-[var(--wms-text)] outline-none"
                          >
                            {(
                              ['monumental', 'large', 'medium', 'small'] as const
                            ).map((sz) => (
                              <option key={sz} value={sz}>
                                {LANDMARK_SIZE_LABELS[sz]}
                              </option>
                            ))}
                          </select>
                          <select
                            aria-label={`选择「${lm.name}」所在环带`}
                            title="所在平面城墙环带（选填）"
                            value={lm.ringHint ?? ''}
                            onChange={(e) =>
                              handleUpdateLandmark(lm.id, {
                                ringHint: (e.target.value || undefined) as
                                  | CityLandmarkRingHint
                                  | undefined,
                              })
                            }
                            className="rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface)] px-1.5 py-1 text-[11.5px] text-[var(--wms-text)] outline-none"
                          >
                            <option value="">环带：自动</option>
                            {(
                              ['outer', 'middle', 'inner', 'palace'] as const
                            ).map((rh) => (
                              <option key={rh} value={rh}>
                                {LANDMARK_RING_HINT_LABELS[rh]}
                              </option>
                            ))}
                          </select>
                          <button
                            type="button"
                            onClick={() => handleDeleteLandmark(lm.id)}
                            aria-label={`删除地标「${lm.name}」`}
                            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--wms-text-muted)] transition-colors hover:bg-[var(--wms-danger-soft)] hover:text-[var(--wms-danger)]"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>

                        <input
                          type="text"
                          value={lm.summary ?? ''}
                          onChange={(e) =>
                            handleUpdateLandmark(lm.id, { summary: e.target.value })
                          }
                          aria-label={`编辑「${lm.name}」跑团简介`}
                          placeholder="跑团场景简介（选填，点击地标即可查看与复制）"
                          className="w-full rounded-lg border border-transparent bg-[var(--wms-surface)]/70 px-2 py-1 text-[11.5px] text-[var(--wms-text-muted)] outline-none hover:border-[var(--wms-border)] focus:border-[var(--wms-accent)] focus:text-[var(--wms-text)]"
                        />
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* 3.4 Named Streets Editable List */}
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between text-[12px] text-[var(--wms-text-muted)]">
                <span className="inline-flex items-center gap-1 font-medium">
                  <Route className="h-3.5 w-3.5 text-[var(--wms-accent)]" />
                  地标街道（{blueprint.namedStreets.length}）
                </span>
                <span className="text-[11px]">街名将沿真实道路曲线优雅排字</span>
              </div>

              {blueprint.namedStreets.length > 0 && (
                <div className="flex flex-col gap-1.5">
                  {blueprint.namedStreets.map((st) => (
                    <div
                      key={st.id}
                      className="flex flex-wrap items-center gap-1.5 rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] p-2"
                    >
                      <input
                        type="text"
                        value={st.name}
                        onChange={(e) =>
                          handleUpdateStreet(st.id, { name: e.target.value })
                        }
                        aria-label="地标街道名称"
                        placeholder="街道名称（如 白银商业大道）"
                        className="min-w-[130px] flex-1 rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface)] px-2 py-1 text-[12.5px] font-medium text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
                      />
                      <select
                        aria-label={`选择「${st.name}」所属楼层`}
                        value={st.tierId}
                        onChange={(e) =>
                          handleUpdateStreet(st.id, { tierId: e.target.value })
                        }
                        className="max-w-[140px] rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface)] px-2 py-1 text-[11.5px] text-[var(--wms-text)] outline-none"
                      >
                        {sortedTiersDesc.map((tier) => (
                          <option key={tier.id} value={tier.id}>
                            {tierLabelMap.get(tier.id) ?? tier.label}
                          </option>
                        ))}
                      </select>
                      <select
                        aria-label={`选择「${st.name}」道路等级`}
                        value={st.kind ?? 'arterial'}
                        onChange={(e) =>
                          handleUpdateStreet(st.id, {
                            kind: e.target.value as NonNullable<
                              CityNamedStreetSpec['kind']
                            >,
                          })
                        }
                        className="rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface)] px-2 py-1 text-[11.5px] text-[var(--wms-text)] outline-none"
                      >
                        {(
                          ['arterial', 'street', 'alley', 'rail', 'dirt_path'] as const
                        ).map((k) => (
                          <option key={k} value={k}>
                            {NAMED_STREET_KIND_LABELS[k]}
                          </option>
                        ))}
                      </select>
                      <select
                        aria-label={`选择「${st.name}」奇观样式`}
                        value={st.style ?? 'normal'}
                        onChange={(e) => {
                          const nextStyle = e.target.value as NonNullable<
                            CityNamedStreetSpec['style']
                          >;
                          handleUpdateStreet(st.id, {
                            style: nextStyle === 'normal' ? undefined : nextStyle,
                          });
                        }}
                        className="rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface)] px-2 py-1 text-[11.5px] text-[var(--wms-text)] outline-none"
                      >
                        {(
                          ['normal', 'monumental_bridge', 'viaduct', 'grand_avenue'] as const
                        ).map((sk) => (
                          <option key={sk} value={sk}>
                            {MONUMENTAL_STREET_STYLE_LABELS[sk]}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        onClick={() => handleDeleteStreet(st.id)}
                        aria-label={`删除街道「${st.name}」`}
                        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--wms-text-muted)] transition-colors hover:bg-[var(--wms-danger-soft)] hover:text-[var(--wms-danger)]"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                      {(st.style && st.style !== 'normal') ||
                      st.connectsFrom ||
                      st.connectsTo ||
                      st.summary ? (
                        <div className="flex w-full flex-wrap items-center gap-1.5 pt-0.5 text-[11px] text-[var(--wms-text-muted)]">
                          {st.style && st.style !== 'normal' && (
                            <span className="rounded-md bg-[var(--wms-accent)]/12 px-1.5 py-0.5 font-medium text-[var(--wms-accent)]">
                              {MONUMENTAL_STREET_STYLE_LABELS[st.style]}
                              {st.widthMeters ? ` · ${st.widthMeters}m` : ''}
                            </span>
                          )}
                          <input
                            type="text"
                            value={st.connectsFrom ?? ''}
                            onChange={(e) =>
                              handleUpdateStreet(st.id, {
                                connectsFrom: e.target.value || undefined,
                              })
                            }
                            aria-label={`「${st.name}」起点`}
                            placeholder="起点（如 王宫区）"
                            className="w-[104px] rounded-md border border-[var(--wms-border)] bg-[var(--wms-surface)] px-1.5 py-0.5 text-[11px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
                          />
                          <span>↔</span>
                          <input
                            type="text"
                            value={st.connectsTo ?? ''}
                            onChange={(e) =>
                              handleUpdateStreet(st.id, {
                                connectsTo: e.target.value || undefined,
                              })
                            }
                            aria-label={`「${st.name}」终点`}
                            placeholder="终点（如 大教堂）"
                            className="w-[104px] rounded-md border border-[var(--wms-border)] bg-[var(--wms-surface)] px-1.5 py-0.5 text-[11px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
                          />
                          {st.summary && (
                            <span className="min-w-[140px] flex-1 truncate" title={st.summary}>
                              {st.summary}
                            </span>
                          )}
                        </div>
                      ) : null}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </section>
        </div>

        {/* ==================== FOOTER ==================== */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--wms-border)] bg-[var(--wms-surface)]/80 px-4 py-3 sm:px-5">
          <div className="flex flex-wrap items-center gap-2 text-[12px] text-[var(--wms-text-muted)]">
            <span className="font-medium text-[var(--wms-text)]">
              共 {blueprint.tiers.length} 层 · {blueprint.landmarks.length} 处地标 ·{' '}
              {blueprint.namedStreets.length} 条街
            </span>
            {isReshape && (
              <div className="flex items-center gap-1">
                <input
                  type="text"
                  value={customSeed}
                  onChange={(e) => setCustomSeed(e.target.value)}
                  placeholder="自动随机新种子"
                  aria-label="重塑城池自定义种子（选填）"
                  className="w-[126px] rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-2 py-1 font-mono text-[11px] text-[var(--wms-text)] outline-none focus:border-[var(--wms-accent)]"
                />
                <button
                  type="button"
                  onClick={() => setCustomSeed(generateRandomSeed())}
                  aria-label="随机生成种子"
                  title="掷骰子填入新种子"
                  className="flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] text-[var(--wms-text-muted)] hover:bg-[var(--wms-surface-hover)] hover:text-[var(--wms-text)]"
                >
                  <Dices className="h-3.5 w-3.5" />
                </button>
                <span className="hidden text-[11px] md:inline">
                  （保留父级路口 · Ctrl+Z 可撤销）
                </span>
              </div>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={closeCityBlueprintModal}
              className="min-h-[38px] rounded-xl border border-[var(--wms-border)] bg-[var(--wms-surface-elevated)] px-3.5 py-1.5 text-[13px] font-medium text-[var(--wms-text)] transition-colors hover:bg-[var(--wms-surface-hover)]"
            >
              取消
            </button>
            <button
              type="button"
              disabled={submitting || aiPlanning}
              onClick={() => void handleConfirmGenerate()}
              className="inline-flex min-h-[38px] items-center justify-center gap-1.5 rounded-xl bg-[var(--wms-accent)] px-4 py-1.5 text-[13px] font-semibold text-[var(--wms-accent-text)] shadow-xs transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {submitting ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Sparkles className="h-4 w-4" />
              )}
              {submitting
                ? '正在构建城池...'
                : isReshapeChild
                  ? '确认重塑该城并进入'
                  : isReshapeCurrent
                    ? '确认重塑当前城池'
                    : blueprint.tiers.length > 1
                      ? '开始生成多层城池'
                      : '开始生成城池'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
