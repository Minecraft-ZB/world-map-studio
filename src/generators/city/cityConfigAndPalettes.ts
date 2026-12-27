import type { CitySurvey } from '../../engine/atlas/citySurvey';
/**
 * World Map Studio — City Config, Extension Keys & Palette Tables
 * (`src/generators/city/cityConfigAndPalettes.ts`)
 */

import type { BoundaryAnchor } from '../../schema/atlas';
import type {
  BlockVoidSemantic,
  CityBlueprintSpec,
  CityLandmarkCategory,
  CityMorphology,
  CityMorphologySubtype,
  CityProsperityTier,
  CityScaleTier,
  CityUrbanZoneArchetype,
  CityWallRingCount,
  CityWaterFeatureMode,
  StreetLayoutScene,
} from '../../schema/engine-contract';
import type { SettlementKind } from '../../schema/types';
import type { Prng } from '../../engine/prng';
import {
  CITY_BLUEPRINT_EXTENSION_KEY,
  STREET_LAYOUT_EXTENSION_KEY,
  STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY,
} from '../../engine/extensionKeys';

export {
  CITY_BLUEPRINT_EXTENSION_KEY,
  STREET_LAYOUT_EXTENSION_KEY,
  STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY,
};
export const SETTLEMENT_STREET_GENERATOR_ID = 'settlement-street' as const;

export function resolveStreetStyle(
  settlementKind: SettlementKind,
): StreetLayoutScene['style'] {
  if (
    settlementKind === 'capital' ||
    settlementKind === 'city' ||
    settlementKind === 'fortress'
  ) {
    return 'walled_city';
  }
  if (settlementKind === 'port') {
    return 'port_city';
  }
  return 'rural_village';
}

export interface MorphologyBreathingProfile {
  /** Party-wall gap range between adjacent rowhouse buildings (meters). */
  partyWallGapM: readonly [number, number];
  /** Target typical urban block footprint ranges (meters). */
  blockSizeM: {
    width: readonly [number, number];
    depth: readonly [number, number];
  };
  /** Target interior courtyard fraction per perimeter block. */
  courtyardRatio: readonly [number, number];
  /** Target share of deliberate large-scale open/water/park breathing lungs. */
  macroVoidRatio: readonly [number, number];
  /** Target L1 arterial vs L3/L4 lane width ratio. */
  arterialToAlleyWidthRatio: number;
  /** Corner chamfer range (meters) applied to acute block corners. */
  cornerChamferM: readonly [number, number];
  /** Acute corner angle threshold (degrees) triggering pan-coupe chamfering. */
  cornerChamferAngleDeg?: number;
  /** Target L1 road brightness lift above average roof luminance [0..1]. */
  figureGroundDelta: number;
  /** Cast-shadow length multiplier for signature landmarks / towers. */
  landmarkShadowMultiplier: number;
  /** Default semantic fill assigned to open block interiors & macro voids. */
  defaultVoidSemantic: BlockVoidSemantic;
  /** Explicit Anti-Chandler flag: true only for modernist slab/tower-in-park morphologies. */
  allowWideBuildingSpacing: boolean;
}

export const MORPHOLOGY_BREATHING_PROFILES: Record<
  CityMorphology,
  MorphologyBreathingProfile
> = {
  organic_medieval: {
    partyWallGapM: [0.0, 0.25],
    blockSizeM: { width: [40, 95], depth: [50, 120] },
    courtyardRatio: [0.12, 0.22],
    macroVoidRatio: [0.18, 0.26],
    arterialToAlleyWidthRatio: 3.0,
    cornerChamferM: [0, 2],
    figureGroundDelta: 0.22,
    landmarkShadowMultiplier: 1.8,
    defaultVoidSemantic: 'kitchen_garden',
    allowWideBuildingSpacing: false,
  },
  imperial_grid: {
    partyWallGapM: [0.0, 0.2],
    blockSizeM: { width: [200, 450], depth: [60, 105] },
    courtyardRatio: [0.15, 0.24],
    macroVoidRatio: [0.16, 0.24],
    arterialToAlleyWidthRatio: 4.5,
    cornerChamferM: [0, 0],
    figureGroundDelta: 0.2,
    landmarkShadowMultiplier: 2.4,
    defaultVoidSemantic: 'gravel_forecourt',
    allowWideBuildingSpacing: false,
  },
  canal_venice: {
    partyWallGapM: [0.0, 0.15],
    blockSizeM: { width: [140, 280], depth: [75, 110] },
    courtyardRatio: [0.38, 0.5],
    macroVoidRatio: [0.26, 0.36],
    arterialToAlleyWidthRatio: 3.2,
    cornerChamferM: [0, 2],
    figureGroundDelta: 0.24,
    landmarkShadowMultiplier: 1.9,
    defaultVoidSemantic: 'binnentuinen',
    allowWideBuildingSpacing: false,
  },
  river_metropolis: {
    partyWallGapM: [0.0, 0.25],
    blockSizeM: { width: [55, 120], depth: [70, 150] },
    courtyardRatio: [0.16, 0.26],
    macroVoidRatio: [0.22, 0.3],
    arterialToAlleyWidthRatio: 3.8,
    cornerChamferM: [3, 5],
    cornerChamferAngleDeg: 70,
    figureGroundDelta: 0.28,
    landmarkShadowMultiplier: 2.2,
    defaultVoidSemantic: 'lightwell',
    allowWideBuildingSpacing: false,
  },
  crescent_harbor: {
    partyWallGapM: [0.0, 0.25],
    blockSizeM: { width: [45, 100], depth: [55, 120] },
    courtyardRatio: [0.14, 0.24],
    macroVoidRatio: [0.24, 0.34],
    arterialToAlleyWidthRatio: 3.2,
    cornerChamferM: [2, 4],
    figureGroundDelta: 0.24,
    landmarkShadowMultiplier: 2.0,
    defaultVoidSemantic: 'kitchen_garden',
    allowWideBuildingSpacing: false,
  },
  haussmann_baroque: {
    partyWallGapM: [0.0, 0.1],
    blockSizeM: { width: [60, 130], depth: [80, 170] },
    courtyardRatio: [0.22, 0.34],
    macroVoidRatio: [0.24, 0.34],
    arterialToAlleyWidthRatio: 4.5,
    cornerChamferM: [5, 8],
    cornerChamferAngleDeg: 65,
    figureGroundDelta: 0.34,
    landmarkShadowMultiplier: 2.3,
    defaultVoidSemantic: 'lightwell',
    allowWideBuildingSpacing: false,
  },
  japanese_castletown: {
    partyWallGapM: [0.0, 0.2],
    blockSizeM: { width: [55, 240], depth: [55, 180] },
    courtyardRatio: [0.16, 0.62],
    macroVoidRatio: [0.3, 0.42],
    arterialToAlleyWidthRatio: 3.2,
    cornerChamferM: [0, 0],
    figureGroundDelta: 0.26,
    landmarkShadowMultiplier: 2.5,
    defaultVoidSemantic: 'pine_forest_core',
    allowWideBuildingSpacing: false,
  },
  soviet_mikrorayon: {
    partyWallGapM: [14, 32],
    blockSizeM: { width: [350, 450], depth: [350, 450] },
    courtyardRatio: [0.58, 0.72],
    macroVoidRatio: [0.55, 0.68],
    arterialToAlleyWidthRatio: 3.5,
    cornerChamferM: [6, 12],
    figureGroundDelta: 0.18,
    landmarkShadowMultiplier: 3.2,
    defaultVoidSemantic: 'mikrorayon_park',
    allowWideBuildingSpacing: true,
  },
  modern_metropolis: {
    partyWallGapM: [0.0, 45.0],
    blockSizeM: { width: [140, 360], depth: [120, 260] },
    courtyardRatio: [0.06, 0.72],
    macroVoidRatio: [0.26, 0.42],
    arterialToAlleyWidthRatio: 4.0,
    cornerChamferM: [3, 6],
    figureGroundDelta: 0.3,
    landmarkShadowMultiplier: 4.2,
    defaultVoidSemantic: 'central_park',
    allowWideBuildingSpacing: true,
  },
};

export interface ResolvedCityConfig {
  survey?: CitySurvey;
  morphology: CityMorphology;
  morphologySubtype?: CityMorphologySubtype;
  wallRings: CityWallRingCount;
  waterFeatureMode: CityWaterFeatureMode;
  includeMoat: boolean;
  cityScale: CityScaleTier;
  prosperity: CityProsperityTier;
  metersPerUnit: number;
  hasHarborLandmark: boolean;
  isRuralVillage: boolean;
  isMultiTierGround?: boolean;
  settlementKind?: SettlementKind;
  rxRatio: number;
  ryRatio: number;
  districts: readonly string[];
  districtZones: Readonly<Record<string, CityUrbanZoneArchetype>>;
  rawPrompt: string;
}

export function resolveCityConfig(
  settlementKind: SettlementKind,
  blueprint: CityBlueprintSpec | undefined,
  anchors: readonly BoundaryAnchor[],
  metersPerUnit: number,
  rng: Prng,
): ResolvedCityConfig {
  const baseStyle = resolveStreetStyle(settlementKind);
  const rawPrompt = blueprint?.rawPrompt ?? '';
  const hasHarborLandmark =
    blueprint?.landmarks.some((l) => l.category === 'harbor') ?? false;
  const promptMentionsWater =
    /港|码头|河|运河|海湾|水城|江心|河心岛|桥|拱桥|大桥|长桥|虹桥|浮桥|harbor|dock|river|canal|bay|bridge/i.test(rawPrompt);

  const explicitUrbanOverride =
    blueprint !== undefined &&
    (blueprint.morphology !== undefined ||
      (blueprint.wallRings !== undefined && blueprint.wallRings > 0) ||
      blueprint.cityScale === 'megacity' ||
      blueprint.cityScale === 'grand_city' ||
      blueprint.stackMode !== 'single');

  const isRuralVillage = baseStyle === 'rural_village' && !explicitUrbanOverride;

  let morphology: CityMorphology =
    blueprint?.morphology ??
    (settlementKind === 'port' ? 'crescent_harbor' : 'organic_medieval');

  const morphologySubtype = blueprint?.morphologySubtype;

  let wallRings: CityWallRingCount;
  if (blueprint?.wallRings !== undefined) {
    wallRings = blueprint.wallRings;
  } else if (isRuralVillage) {
    wallRings = 0;
  } else if (
    settlementKind === 'port' ||
    morphology === 'crescent_harbor' ||
    morphology === 'haussmann_baroque' ||
    morphology === 'japanese_castletown' ||
    morphology === 'soviet_mikrorayon' ||
    morphology === 'modern_metropolis' ||
    (morphology === 'canal_venice' && morphologySubtype === 'jiangnan_watertown')
  ) {
    wallRings = 0;
  } else if (settlementKind === 'capital') {
    wallRings = 2;
  } else {
    wallRings = 1;
  }

  const cityScale: CityScaleTier =
    blueprint?.cityScale ??
    (wallRings === 3
      ? 'megacity'
      : settlementKind === 'capital' || settlementKind === 'city' || settlementKind === 'port'
        ? 'grand_city'
        : 'town');

  const prosperity: CityProsperityTier =
    blueprint?.prosperity ??
    (cityScale === 'megacity'
      ? 'metropolis'
      : isRuralVillage || settlementKind === 'fortress'
        ? 'quiet'
        : 'bustling');

  let waterFeatureMode: CityWaterFeatureMode = blueprint?.waterFeatureMode ?? 'auto';
  let includeMoat = waterFeatureMode === 'moat_ring';

  if (morphology === 'crescent_harbor') {
    waterFeatureMode = 'coastal_harbor';
    includeMoat = false;
  } else if (morphology === 'canal_venice') {
    if (waterFeatureMode !== 'river_island') {
      waterFeatureMode = 'canal_network';
    }
    includeMoat = false;
  } else if (morphology === 'river_metropolis') {
    if (waterFeatureMode !== 'river_island') {
      waterFeatureMode = 'through_river';
    }
    includeMoat = false;
  } else if (morphology === 'haussmann_baroque' && waterFeatureMode === 'auto') {
    waterFeatureMode = 'through_river';
    includeMoat = false;
  } else if (morphology === 'japanese_castletown' && waterFeatureMode === 'auto') {
    if (morphologySubtype === 'kyoto_basin') {
      waterFeatureMode = 'through_river';
      includeMoat = false;
    } else if (wallRings > 0) {
      waterFeatureMode = 'moat_ring';
      includeMoat = true;
    } else {
      waterFeatureMode = 'none';
      includeMoat = false;
    }
  } else if (morphology === 'soviet_mikrorayon' && waterFeatureMode === 'auto') {
    waterFeatureMode = 'none';
    includeMoat = false;
  } else if (morphology === 'modern_metropolis' && waterFeatureMode === 'auto') {
    if (morphologySubtype === 'riverbend_cbd' || anchors.some((a) => a.kind === 'river')) {
      waterFeatureMode = 'through_river';
    } else if (hasHarborLandmark) {
      waterFeatureMode = 'coastal_harbor';
    } else {
      waterFeatureMode = 'none';
    }
    includeMoat = false;
  } else if (waterFeatureMode === 'auto') {
    if (anchors.some((a) => a.kind === 'river')) {
      waterFeatureMode = 'through_river';
    } else if (hasHarborLandmark || promptMentionsWater) {
      if (/弯月|海湾|海港|港都|临海|harbor|bay/i.test(rawPrompt) || settlementKind === 'port') {
        waterFeatureMode = 'coastal_harbor';
        morphology = 'crescent_harbor';
      } else if (/运河|水城|威尼斯|canal/i.test(rawPrompt)) {
        waterFeatureMode = 'canal_network';
      } else if (/河心岛|江心洲|island/i.test(rawPrompt)) {
        waterFeatureMode = 'river_island';
      } else {
        waterFeatureMode = 'through_river';
      }
    } else if (settlementKind === 'fortress') {
      waterFeatureMode = 'moat_ring';
      includeMoat = true;
    } else if (!isRuralVillage) {
      if (wallRings >= 2 && rng.chance(0.5)) {
        waterFeatureMode = 'through_river';
      } else if (wallRings >= 1 && rng.chance(0.45)) {
        waterFeatureMode = 'moat_ring';
        includeMoat = true;
      } else {
        waterFeatureMode = 'none';
      }
    } else {
      waterFeatureMode = 'none';
    }
  }

  // Hard Anti-Dry-Dock: harbor landmark must sit by water
  if (hasHarborLandmark && (waterFeatureMode === 'none' || waterFeatureMode === 'moat_ring')) {
    waterFeatureMode = 'through_river';
    includeMoat = false;
  }
  if (waterFeatureMode === 'moat_ring' && wallRings > 0) {
    includeMoat = true;
  }

  const isImp = morphology === 'imperial_grid';
  const rxRatio =
    isImp && cityScale === 'megacity'
      ? 0.272
      : morphology === 'modern_metropolis' && morphologySubtype === 'manhattan_cliff'
        ? 0.31
        : morphology === 'soviet_mikrorayon'
          ? 0.365
          : morphology === 'japanese_castletown'
            ? 0.34
            : morphology === 'haussmann_baroque'
              ? 0.345
              : cityScale === 'megacity'
                ? 0.288
                : cityScale === 'grand_city'
                  ? 0.34
                  : 0.29;
  const ryRatio =
    isImp && cityScale === 'megacity'
      ? 0.386
      : morphology === 'modern_metropolis' && morphologySubtype === 'manhattan_cliff'
        ? 0.39
        : morphology === 'soviet_mikrorayon'
          ? 0.365
          : morphology === 'japanese_castletown'
            ? 0.34
            : morphology === 'haussmann_baroque'
              ? 0.34
              : cityScale === 'megacity'
                ? 0.390
                : cityScale === 'grand_city'
                  ? 0.35
                  : 0.30;

  return {
    morphology,
    morphologySubtype,
    wallRings,
    waterFeatureMode,
    includeMoat,
    cityScale,
    prosperity,
    metersPerUnit,
    hasHarborLandmark,
    isRuralVillage,
    settlementKind,
    rxRatio,
    ryRatio,
    districts: blueprint?.districts ?? [],
    districtZones: blueprint?.districtZones ?? {},
    rawPrompt,
  };
}

/* -------------------------------------------------------------------------- */
/* 3. Color Palettes (Muted Warm Copperplate Vintage Engraving by Zone)       */
/* -------------------------------------------------------------------------- */


export const LANDMARK_COLOR_BY_CATEGORY: Record<
  CityLandmarkCategory,
  { accent: string; roof: string }
> = {
  palace: { accent: '#cb7e68', roof: '#d48a74' },
  alchemy_guild: { accent: '#889a8e', roof: '#93a599' },
  adventurer_guild: { accent: '#cf9066', roof: '#d79b73' },
  inn: { accent: '#c88a68', roof: '#d09574' },
  tavern: { accent: '#c58268', roof: '#cd8c73' },
  cathedral: { accent: '#9a8aa6', roof: '#a595b1' },
  academy: { accent: '#72a0ba', roof: '#7eaac3' },
  market: { accent: '#ca9854', roof: '#d4a25e' },
  smith: { accent: '#a69081', roof: '#b09a8b' },
  library: { accent: '#ad8f62', roof: '#b6986a' },
  harbor: { accent: '#6c9da8', roof: '#77a7b2' },
  black_market: { accent: '#9c928b', roof: '#a69c95' },
  guardhouse: { accent: '#989da2', roof: '#a3a8ad' },
  hospital: { accent: '#86a697', roof: '#92b1a2' },
  station: { accent: '#869aa8', roof: '#92a6b4' },
  custom: { accent: '#bc9670', roof: '#c5a07b' },
};

export const MARKET_AWNING_COLORS = [
  '#c28668',
  '#b89a72',
  '#9ea998',
  '#b58d78',
  '#c5aa7e',
  '#99a5a8',
] as const;

export const DEFAULT_DISTRICTS_BY_MORPH: Record<CityMorphology, readonly string[]> = {
  organic_medieval: [
    '中心宫廷区',
    '高庭白银苑邸区',
    '东关金麦商贸区',
    '河畔港务工坊区',
    '南隅暗渠贫民区',
    '北门居民坊',
    '西厢民居区',
  ],
  imperial_grid: [
    '中枢皇廷区',
    '北苑高庭贵族坊',
    '东市金麦商贸坊',
    '西市百工锻造坊',
    '南隅下城棚户坊',
    '朱雀居民坊',
    '北阙居民坊',
  ],
  river_metropolis: [
    '北岸宫廷学府区',
    '西苑白银贵族区',
    '石桥金麦商贸区',
    '河畔港务工坊区',
    '南岸暗渠贫民区',
    '东关民居坊',
    '北门居民坊',
  ],
  crescent_harbor: [
    '观海宫廷高台区',
    '东山白银苑邸区',
    '海贸商栈集市区',
    '白帆港务船坞区',
    '西隅雾礁棚户区',
    '北关居民坊',
  ],
  canal_venice: [
    '圣岛王庭区',
    '北岸白银水苑区',
    '拱桥商贸集市区',
    '西渠船坞工坊区',
    '南渠下城贫民区',
    '东岸民居坊',
  ],
  haussmann_baroque: [
    '星形凯旋广场区',
    '杜乐丽宫苑轴线区',
    '歌剧院林荫商业区',
    '塞纳左岸学府区',
    '玛黑历史街坊区',
    '蒙马特高地住宅区',
  ],
  japanese_castletown: [
    '本丸天守森林区',
    '二之丸大名屋敷区',
    '丸之内官署街区',
    '日本桥町人商肆区',
    '下町工坊运河区',
    '山麓寺社门前町',
  ],
  soviet_mikrorayon: [
    '中心圆湖文教公园',
    '内环阳光板楼区',
    '外环林荫社区坊',
    '塔楼交通枢纽角',
    '青年体育绿地环',
    '北麓仓储配套区',
  ],
  modern_metropolis: [
    '中央商务超高层区',
    '中央公园生态巨肺',
    '滨江金融雕塑区',
    '中城高密写字楼带',
    '文化艺术广场区',
    '外围都市住宅街坊',
  ],
};

/* -------------------------------------------------------------------------- */
/* 4. Step 1 — Water, Islands & Continuous Stone Quay                         */
/* -------------------------------------------------------------------------- */

export const FORTRESS_DISTRICTS: readonly string[] = [
  '主堡指挥区',
  '东营演武场',
  '西营军械坊',
  '北门哨戒营',
  '南营驻军坊',
  '西隅粮秣区',
] as const;

export function getDefaultDistrictsForCity(
  config: ResolvedCityConfig,
  settlementKind: SettlementKind,
  hasWater: boolean,
): readonly string[] {
  if (settlementKind === 'fortress') {
    return FORTRESS_DISTRICTS;
  }
  if (config.morphology === 'canal_venice' && config.morphologySubtype === 'jiangnan_watertown') {
    return [
      '西栅水巷坊',
      '东市丝绸坊',
      '平江书院坊',
      '南塘石桥坊',
      '北岸茶肆坊',
      '临河茶楼区',
    ];
  }
  if (config.morphology === 'modern_metropolis' && config.morphologySubtype === 'cellular_squares') {
    return [
      '中央绿广场区',
      '泰辛街排屋坊',
      '博蒙特书院区',
      '码头商栈区',
      '奥格尔索普广场',
      '南苑林荫住宅坊',
    ];
  }
  const base = DEFAULT_DISTRICTS_BY_MORPH[config.morphology];
  if (!hasWater && config.morphology === 'organic_medieval') {
    return base.map((d) => d.replace('河畔港务工坊区', '百工冶铸工坊区'));
  }
  if (config.morphology === 'crescent_harbor' && settlementKind === 'port' && config.cityScale !== 'megacity') {
    return base.map((d) => d.replace('观海宫廷高台区', '港务领主高台区'));
  }
  return base;
}
