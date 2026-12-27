/**
 * World Map Studio — Zero-Cost Local Natural-Language City Blueprint Parser & RPG Presets
 * (`src/generators/cityBlueprintParser.ts`)
 *
 * 100% pure TypeScript — ZERO React, ZERO DOM, ZERO browser globals.
 * Parses Chinese/English tabletop RPG city descriptions into structured
 * `CityBlueprintSpec` documents, provides 16 landmark category definitions,
 * 3 ready-to-play RPG presets, and defensive normalization for external / AI JSON.
 */

import {
  ALL_CITY_LANDMARK_CATEGORIES,
  ALL_CITY_LANDMARK_RING_HINTS,
  ALL_CITY_MORPHOLOGIES,
  ALL_CITY_MORPHOLOGY_SUBTYPES,
  type CityMorphologySubtype,
  ALL_CITY_PROSPERITY_TIERS,
  ALL_CITY_SCALE_TIERS,
  ALL_CITY_STACK_MODES,
  ALL_CITY_URBAN_ZONE_ARCHETYPES,
  ALL_CITY_WALL_RING_COUNTS,
  ALL_CITY_WATER_FEATURE_MODES,
  type CityBlueprintPreset,
  type CityBlueprintSpec,
  type CityCompassHint,
  type CityLandmarkCategory,
  type CityLandmarkDistrictHint,
  type CityLandmarkRingHint,
  type CityLandmarkSize,
  type CityLandmarkSpec,
  type CityMorphology,
  type CityNamedStreetSpec,
  type CityProsperityTier,
  type CityScaleTier,
  type CityStackMode,
  type CityTierSpec,
  type CityUrbanZoneArchetype,
  type CityWallRingCount,
  type CityWaterFeatureMode,
  type MonumentalStreetStyle,
} from '../schema/engine-contract';
import { ALL_SETTLEMENT_KINDS, type SettlementKind } from '../schema/types';

/* -------------------------------------------------------------------------- */
/* 1. 16 RPG Landmark Category Metadata                                       */
/* -------------------------------------------------------------------------- */

export interface CityLandmarkCategoryMeta {
  labelZh: string;
  badgeText: string;
  defaultSize: CityLandmarkSize;
  defaultDistrict: CityLandmarkDistrictHint;
  defaultSummary: string;
}

export const CITY_LANDMARK_CATEGORY_META: Record<
  CityLandmarkCategory,
  CityLandmarkCategoryMeta
> = {
  palace: {
    labelZh: '王宫/议政厅',
    badgeText: '王',
    defaultSize: 'monumental',
    defaultDistrict: 'core',
    defaultSummary: '俯瞰全城的统治中枢，重兵把守的石砌宫廷与议政大厅。',
  },
  alchemy_guild: {
    labelZh: '炼金公会',
    badgeText: '炼',
    defaultSize: 'large',
    defaultDistrict: 'workshop',
    defaultSummary: '飘散着草药与硫磺气息的蒸馏高塔，专司药剂配制与秘术交易。',
  },
  adventurer_guild: {
    labelZh: '冒险者公会',
    badgeText: '冒',
    defaultSize: 'large',
    defaultDistrict: 'commercial',
    defaultSummary: '悬赏告示板密密麻麻的热闹大厅，冒险小队接取委托与结算赏金的据点。',
  },
  inn: {
    labelZh: '旅店/客栈',
    badgeText: '宿',
    defaultSize: 'medium',
    defaultDistrict: 'commercial',
    defaultSummary: '温暖炉火与干净客房齐全的落脚处，旅商与异乡人在此歇脚打听风声。',
  },
  tavern: {
    labelZh: '酒馆',
    badgeText: '酒',
    defaultSize: 'medium',
    defaultDistrict: 'commercial',
    defaultSummary: '麦酒与吟游诗歌彻夜不息的喧闹酒馆，流言蜚语与隐秘线报的交汇地。',
  },
  cathedral: {
    labelZh: '圣殿/神庙',
    badgeText: '圣',
    defaultSize: 'monumental',
    defaultDistrict: 'core',
    defaultSummary: '彩绘穹顶高耸入云的祈祷圣所，神职人员在此施放治愈祈福与主持仪典。',
  },
  academy: {
    labelZh: '学院/法师塔',
    badgeText: '学',
    defaultSize: 'large',
    defaultDistrict: 'core',
    defaultSummary: '星象仪与典籍环绕的高等学府，学者与施法者研习奥术与工艺的象牙塔。',
  },
  market: {
    labelZh: '商会/集市',
    badgeText: '商',
    defaultSize: 'large',
    defaultDistrict: 'commercial',
    defaultSummary: '商队云集、帐篷林立的繁华贸易中枢，从日常补给到奇珍异宝一应俱全。',
  },
  smith: {
    labelZh: '铁匠铺/工坊',
    badgeText: '锻',
    defaultSize: 'medium',
    defaultDistrict: 'workshop',
    defaultSummary: '炉火终日不熄的锻造工坊，打造精良兵刃、修补护甲与定制机械构件。',
  },
  library: {
    labelZh: '图书馆/档案馆',
    badgeText: '书',
    defaultSize: 'large',
    defaultDistrict: 'core',
    defaultSummary: '珍藏古老羊皮卷、地图档案与失传文献的静谧馆阁，适合追查历史秘辛。',
  },
  harbor: {
    labelZh: '海港/码头',
    badgeText: '港',
    defaultSize: 'large',
    defaultDistrict: 'waterfront',
    defaultSummary: '桅杆如林的货栈与栈桥泊位，远洋商船与快艇在此装卸补给。',
  },
  black_market: {
    labelZh: '黑市/地下帮派',
    badgeText: '暗',
    defaultSize: 'medium',
    defaultDistrict: 'underworld',
    defaultSummary: '藏匿于暗巷深处或地下暗渠的秘密交易所，流通违禁品、情报与灰色委托。',
  },
  guardhouse: {
    labelZh: '卫戍/兵营',
    badgeText: '卫',
    defaultSize: 'medium',
    defaultDistrict: 'gate',
    defaultSummary: '城防军驻扎与轮值巡逻的石砌营垒，设有兵器库、瞭望台与拘留牢房。',
  },
  hospital: {
    labelZh: '医馆/救济院',
    badgeText: '医',
    defaultSize: 'medium',
    defaultDistrict: 'residential',
    defaultSummary: '备有草药煎剂与洁净病床的诊疗所，为伤患与旅人提供紧急救治。',
  },
  station: {
    labelZh: '车站/空港',
    badgeText: '站',
    defaultSize: 'large',
    defaultDistrict: 'gate',
    defaultSummary: '蒸汽列车或飞艇停靠的交通枢纽，通往周边城邦的客货干线起点。',
  },
  custom: {
    labelZh: '特色地标',
    badgeText: '标',
    defaultSize: 'medium',
    defaultDistrict: 'commercial',
    defaultSummary: '城中极具辨识度的标志性场所，常成为城内人物碰头与剧情展开的舞台。',
  },
};

/* -------------------------------------------------------------------------- */
/* 2. Five Ready-to-Play Phase 7 Megacity & RPG Presets                       */
/* -------------------------------------------------------------------------- */

export const CITY_BLUEPRINT_PRESETS: readonly CityBlueprintPreset[] = [
  {
    id: 'triple-ring-imperial-metropolis',
    name: '三重城墙大帝都',
    subtitle: '外郭 + 内城 + 宫城 · 穿城大河 · 寸土寸金巨都',
    description:
      '横跨穿城大河的三重同心城墙巨型帝都：外郭城墙汇聚商贸集市、冒险者公会、河畔码头与旅店酒馆；内城墙拱卫学院、炼金公会与圣殿；核心宫城墙环绕紫曜帝宫与御苑。',
    samplePrompt:
      '一座寸土寸金的三重城墙大帝都，有穿城大河。外城有冒险者公会、东关大集市、铜杯老酒馆、两家旅店、百炼铁匠铺和河畔货栈码头，以及老酒馆街和银币商道；内城有炼金术师公会、皇家奥术学院、星穹大图书馆和晨光大教堂；宫城有紫曜帝宫、御苑星坛和帝国凯旋大道。',
    blueprint: {
      title: '紫曜大帝都',
      settlementKind: 'capital',
      stackMode: 'single',
      morphology: 'organic_medieval',
      wallRings: 3,
      waterFeatureMode: 'through_river',
      cityScale: 'megacity',
      prosperity: 'metropolis',
      districts: [
        '紫曜宫廷区',
        '高庭白银苑邸区',
        '东关金麦商贸区',
        '河畔港务工坊区',
        '南城暗渠贫民区',
        '北关居民坊',
        '西厢民居区',
      ],
      districtZones: {
        紫曜宫廷区: 'royal_civic',
        高庭白银苑邸区: 'noble_wealthy',
        东关金麦商贸区: 'commercial_bustling',
        河畔港务工坊区: 'workshop_harbor',
        南城暗渠贫民区: 'slum_tenement',
        北关居民坊: 'residential_middle',
        西厢民居区: 'residential_middle',
      },
      presetId: 'triple-ring-imperial-metropolis',
      rawPrompt:
        '一座寸土寸金的三重城墙大帝都，有穿城大河。外城有冒险者公会、东关大集市、铜杯老酒馆、两家旅店、百炼铁匠铺和河畔货栈码头，以及老酒馆街和银币商道；内城有炼金术师公会、皇家奥术学院、星穹大图书馆和晨光大教堂；宫城有紫曜帝宫、御苑星坛和帝国凯旋大道。',
      tiers: [
        {
          id: 'floor-1f',
          zIndex: 0,
          label: '1F 三重帝都全景',
          shortCode: '1F',
          role: 'outer',
          radiusRatio: 1.0,
          description: '外郭、内城与宫城层层拱卫、穿城大河与千栋檐瓦交错的百万人口大帝都。',
        },
      ],
      landmarks: [
        {
          id: 'lm_tri_palace',
          name: '紫曜帝宫',
          category: 'palace',
          tierId: 'floor-1f',
          size: 'monumental',
          districtHint: 'core',
          ringHint: 'palace',
          summary: '矗立于宫城正中的朱金穹顶帝国皇宫，金瓦重檐俯瞰三环城郭与穿城长河。',
        },
        {
          id: 'lm_tri_garden',
          name: '御苑星坛',
          category: 'custom',
          tierId: 'floor-1f',
          size: 'medium',
          districtHint: 'core',
          ringHint: 'palace',
          summary: '紧邻帝宫的石泉观星御苑，皇室祭典与重臣密议的清幽圣境。',
        },
        {
          id: 'lm_tri_cathedral',
          name: '晨光大教堂',
          category: 'cathedral',
          tierId: 'floor-1f',
          size: 'large',
          districtHint: 'core',
          ringHint: 'inner',
          summary: '内城石砌广场上的双尖塔圣殿，彩绘玫瑰窗将晨曦洒满内城青石板路。',
        },
        {
          id: 'lm_tri_academy',
          name: '皇家奥术学院',
          category: 'academy',
          tierId: 'floor-1f',
          size: 'large',
          districtHint: 'core',
          ringHint: 'inner',
          summary: '内城高塔林立的帝国最高学府，星象浑仪与奥术穹顶日夜流转。',
        },
        {
          id: 'lm_tri_alchemy',
          name: '炼金术师公会',
          category: 'alchemy_guild',
          tierId: 'floor-1f',
          size: 'large',
          districtHint: 'workshop',
          ringHint: 'inner',
          summary: '翠绿玻璃穹顶与蒸汽蒸馏塔交织的内城行会，专售高阶魔药与罕见秘材。',
        },
        {
          id: 'lm_tri_library',
          name: '星穹大图书馆',
          category: 'library',
          tierId: 'floor-1f',
          size: 'large',
          districtHint: 'core',
          ringHint: 'inner',
          summary: '珍藏千年帝国典籍与海陆舆图的内城石阁，深廊藏有禁书密室。',
        },
        {
          id: 'lm_tri_adv',
          name: '冒险者公会',
          category: 'adventurer_guild',
          tierId: 'floor-1f',
          size: 'large',
          districtHint: 'commercial',
          ringHint: 'outer',
          summary: '外城最喧腾的帝国总委托大厅，百余支冒险小队在此承接边疆与地下城悬赏。',
        },
        {
          id: 'lm_tri_market',
          name: '东关大集市',
          category: 'market',
          tierId: 'floor-1f',
          size: 'large',
          districtHint: 'commercial',
          ringHint: 'outer',
          summary: '帐篷彩棚绵延数街的外城商贸总汇，万国商队车马昼夜不绝。',
        },
        {
          id: 'lm_tri_harbor',
          name: '河畔货栈码头',
          category: 'harbor',
          tierId: 'floor-1f',
          size: 'large',
          districtHint: 'waterfront',
          ringHint: 'outer',
          summary: '紧贴穿城大河堤岸的繁忙漕运码头，木栈桥与货船源源不断输运粮帛军械。',
        },
        {
          id: 'lm_tri_tavern',
          name: '铜杯老酒馆',
          category: 'tavern',
          tierId: 'floor-1f',
          size: 'medium',
          districtHint: 'commercial',
          ringHint: 'outer',
          summary: '外城老酒馆街的招牌酒肆，麦酒香气与四方江湖传闻彻夜回荡。',
        },
        {
          id: 'lm_tri_inn',
          name: '金穗驿馆',
          category: 'inn',
          tierId: 'floor-1f',
          size: 'medium',
          districtHint: 'gate',
          ringHint: 'outer',
          summary: '临近外郭城门的三层木石大客栈，附设宽敞车马院与热食灶堂。',
        },
        {
          id: 'lm_tri_smith',
          name: '百炼铁匠坊',
          category: 'smith',
          tierId: 'floor-1f',
          size: 'medium',
          districtHint: 'workshop',
          ringHint: 'outer',
          summary: '炉火彻夜通明的外城匠作区中心，精铸甲胄、弩机与附魔兵刃。',
        },
      ],
      namedStreets: [
        {
          id: 'nst_tri_triumph',
          name: '帝国凯旋大道',
          tierId: 'floor-1f',
          kind: 'arterial',
          style: 'grand_avenue',
          widthMeters: 22,
          summary: '贯穿外郭、内城直抵紫曜帝宫正门的宏伟石砌礼仪主道。',
        },
        {
          id: 'nst_tri_silver',
          name: '银币商道',
          tierId: 'floor-1f',
          kind: 'arterial',
          summary: '连通东关集市、大河石桥与西郊关厢的繁华横贯商道。',
        },
        {
          id: 'nst_tri_tavern',
          name: '老酒馆街',
          tierId: 'floor-1f',
          kind: 'street',
          summary: '酒旗林立、石板泛光的外城烟火长街。',
        },
        {
          id: 'nst_tri_alley',
          name: '暗河小巷',
          tierId: 'floor-1f',
          kind: 'alley',
          summary: '临近河堤货栈背后曲折幽深的秘密捷径。',
        },
      ],
    },
  },
  {
    id: 'eastern-imperial-grid-capital',
    name: '东方棋盘仪仗皇城',
    subtitle: '中轴对称坊市 · 双重方城 + 护城河 · 东西二市',
    description:
      '仿长安与盛唐坊市规制的棋盘巨都：笔直宽阔的朱雀御街纵贯南北，林荫夹道直抵内城紫宸殿；东西对称坐落繁华的东市与西市，外环护城河与百余座规整里坊。',
    samplePrompt:
      '一座棋盘坊市布局的东方仪仗皇城，双重城墙配环形护城河，寸土寸金的大帝都。内城有太极紫宸殿、皇家国子监、天文秘藏阁、镇国大祀殿和太医院署；外城有东市万国商会、西市百工坊、镇远冒险公会、醉仙楼酒肆、迎宾鸿胪驿，以及朱雀御街、东西长安大道和东市绸缎街。',
    blueprint: {
      title: '天京皇城',
      settlementKind: 'capital',
      stackMode: 'single',
      morphology: 'imperial_grid',
      wallRings: 2,
      waterFeatureMode: 'moat_ring',
      cityScale: 'megacity',
      prosperity: 'metropolis',
      districts: [
        '中枢皇廷区',
        '北苑高庭贵族坊',
        '东市金麦商贸坊',
        '西市百工锻造坊',
        '南隅下城棚户坊',
        '朱雀居民坊',
        '北阙居民坊',
      ],
      districtZones: {
        中枢皇廷区: 'royal_civic',
        北苑高庭贵族坊: 'noble_wealthy',
        东市金麦商贸坊: 'commercial_bustling',
        西市百工锻造坊: 'workshop_harbor',
        南隅下城棚户坊: 'slum_tenement',
        朱雀居民坊: 'residential_middle',
        北阙居民坊: 'residential_middle',
      },
      presetId: 'eastern-imperial-grid-capital',
      rawPrompt:
        '一座棋盘坊市布局的东方仪仗皇城，双重城墙配环形护城河，寸土寸金的大帝都。内城有太极紫宸殿、皇家国子监、天文秘藏阁、镇国大祀殿和太医院署；外城有东市万国商会、西市百工坊、镇远冒险公会、醉仙楼酒肆、迎宾鸿胪驿，以及朱雀御街、东西长安大道和东市绸缎街。',
      tiers: [
        {
          id: 'floor-1f',
          zIndex: 0,
          label: '1F 皇城坊市全景',
          shortCode: '1F',
          role: 'outer',
          radiusRatio: 1.0,
          description: '经纬分明、坊市井然的东方大都，护城河环抱方正城垣，御街中轴气势恢宏。',
        },
      ],
      landmarks: [
        {
          id: 'lm_imp_palace',
          name: '太极紫宸殿',
          category: 'palace',
          tierId: 'floor-1f',
          size: 'monumental',
          districtHint: 'core',
          ringHint: 'inner',
          summary: '坐北朝南、朱墙黄瓦的重檐大殿，中轴御道直抵丹墀石阶。',
        },
        {
          id: 'lm_imp_academy',
          name: '皇家国子监',
          category: 'academy',
          tierId: 'floor-1f',
          size: 'large',
          districtHint: 'core',
          ringHint: 'inner',
          summary: '内城青瓦书声琅琅的最高学宫，举子、术士与谋臣云集讲学。',
        },
        {
          id: 'lm_imp_library',
          name: '天文秘藏阁',
          category: 'library',
          tierId: 'floor-1f',
          size: 'large',
          districtHint: 'core',
          ringHint: 'inner',
          summary: '收藏历代舆图、星历秘卷与皇家档册的八角重楼。',
        },
        {
          id: 'lm_imp_cathedral',
          name: '镇国大祀殿',
          category: 'cathedral',
          tierId: 'floor-1f',
          size: 'large',
          districtHint: 'core',
          ringHint: 'inner',
          summary: '香火鼎盛、钟磬齐鸣的皇家祈福圣坛与社稷大庙。',
        },
        {
          id: 'lm_imp_hosp',
          name: '太医院署',
          category: 'hospital',
          tierId: 'floor-1f',
          size: 'medium',
          districtHint: 'residential',
          ringHint: 'inner',
          summary: '百草药香弥漫的官办医署，珍藏奇方丹药与疗伤良剂。',
        },
        {
          id: 'lm_imp_east_mkt',
          name: '东市万国商会',
          category: 'market',
          tierId: 'floor-1f',
          size: 'large',
          districtHint: 'commercial',
          ringHint: 'outer',
          summary: '面向达官贵胄的东市巨贾总汇，丝绸、玉器、香料与奇珍琳琅满目。',
        },
        {
          id: 'lm_imp_west_smith',
          name: '西市百工坊',
          category: 'smith',
          tierId: 'floor-1f',
          size: 'large',
          districtHint: 'workshop',
          ringHint: 'outer',
          summary: '胡商与百工云集的西市匠坊，锻造名刀、机关弩与精巧器物。',
        },
        {
          id: 'lm_imp_adv',
          name: '镇远冒险公会',
          category: 'adventurer_guild',
          tierId: 'floor-1f',
          size: 'large',
          districtHint: 'commercial',
          ringHint: 'outer',
          summary: '官民合设的游侠镖局与委托总堂，专发边塞护镖与除妖悬赏。',
        },
        {
          id: 'lm_imp_tavern',
          name: '醉仙楼酒肆',
          category: 'tavern',
          tierId: 'floor-1f',
          size: 'medium',
          districtHint: 'commercial',
          ringHint: 'outer',
          summary: '朱漆画栋的三层大酒楼，文人侠客推杯换盏、打探朝野风声的必去之处。',
        },
        {
          id: 'lm_imp_inn',
          name: '迎宾鸿胪驿',
          category: 'inn',
          tierId: 'floor-1f',
          size: 'medium',
          districtHint: 'gate',
          ringHint: 'outer',
          summary: '紧邻南郭正门的四合庭院大客栈，接待四海使节与远行商旅。',
        },
      ],
      namedStreets: [
        {
          id: 'nst_imp_axis',
          name: '朱雀御街',
          tierId: 'floor-1f',
          kind: 'arterial',
          summary: '笔直百步宽、林荫夹道的帝国南北仪仗中轴大道。',
        },
        {
          id: 'nst_imp_ew',
          name: '东西长安大道',
          tierId: 'floor-1f',
          kind: 'arterial',
          summary: '横贯东市与西市、连通东西两座大城门的宽阔横街。',
        },
        {
          id: 'nst_imp_silk',
          name: '东市绸缎街',
          tierId: 'floor-1f',
          kind: 'street',
          summary: '绣庄、茶楼与画舫灯笼连绵不绝的坊间繁华商街。',
        },
        {
          id: 'nst_imp_west_alley',
          name: '西市胡商巷',
          tierId: 'floor-1f',
          kind: 'alley',
          summary: '驼铃与异域香料交织的坊内十字深巷。',
        },
      ],
    },
  },
  {
    id: 'fantasy-three-tier-capital',
    name: '经典三层立体王都',
    subtitle: '阶梯三层塔城 · 双重城墙 · 王宫 / 商业公会 / 外城酒馆',
    description:
      '依山拾级而上的三层白石奇幻王都：1F 双环外城承接四方城门与冒险者公会、酒馆旅店；2F 汇聚白银商业大道与炼金公会；3F 坐落星辉王宫与皇家圣殿。',
    samplePrompt:
      '一座分三层的阶梯奇幻王都。底层是外城平民层，有冒险者公会、老酒馆街、两家旅店和外城卫戍营；中层是商业与公会层，有白银商业大道、炼金术师公会、黄金商会和铁匠铺；顶层是星辉王宫层，有星辉王宫、皇家圣殿、皇家花园和星穹图书馆。',
    blueprint: {
      title: '星辉王都',
      settlementKind: 'capital',
      stackMode: 'tiered_citadel',
      morphology: 'organic_medieval',
      wallRings: 2,
      waterFeatureMode: 'auto',
      cityScale: 'grand_city',
      prosperity: 'bustling',
      districts: [
        '星辉宫廷区',
        '白银贵族苑邸区',
        '东街金麦商贸区',
        '西区百炼工坊区',
        '南隅暗渠贫民区',
        '北门居民坊',
      ],
      districtZones: {
        星辉宫廷区: 'royal_civic',
        白银贵族苑邸区: 'noble_wealthy',
        东街金麦商贸区: 'commercial_bustling',
        西区百炼工坊区: 'workshop_harbor',
        南隅暗渠贫民区: 'slum_tenement',
        北门居民坊: 'residential_middle',
      },
      presetId: 'fantasy-three-tier-capital',
      rawPrompt:
        '一座分三层的阶梯奇幻王都。底层是外城平民层，有冒险者公会、老酒馆街、两家旅店和外城卫戍营；中层是商业与公会层，有白银商业大道、炼金术师公会、黄金商会和铁匠铺；顶层是星辉王宫层，有星辉王宫、皇家圣殿、皇家花园和星穹图书馆。',
      tiers: [
        {
          id: 'floor-1f',
          zIndex: 0,
          label: '1F 外城平民层',
          shortCode: '1F',
          role: 'outer',
          radiusRatio: 1.0,
          description: '承接四方城门官道的外城烟火区，冒险者与旅商初入王都的第一站。',
        },
        {
          id: 'floor-2f',
          zIndex: 1,
          label: '2F 商业与公会层',
          shortCode: '2F',
          role: 'commercial',
          radiusRatio: 0.72,
          description: '向内收窄抬升的中层石台，白银商道、各大行会与炼金工坊云集。',
        },
        {
          id: 'floor-3f',
          zIndex: 2,
          label: '3F 星辉王宫层',
          shortCode: '3F',
          role: 'citadel',
          radiusRatio: 0.48,
          description: '俯瞰全城的最高白石圣台，王宫、皇家圣殿与御苑坐落于此。',
        },
      ],
      landmarks: [
        {
          id: 'lm_cap_adv',
          name: '冒险者公会',
          category: 'adventurer_guild',
          tierId: 'floor-1f',
          size: 'large',
          districtHint: 'commercial',
          ringHint: 'outer',
          summary: '王都最大的委托大厅，悬赏榜上从清剿史莱姆到讨伐古龙一应俱全。',
        },
        {
          id: 'lm_cap_inn_1',
          name: '金穗旅店',
          category: 'inn',
          tierId: 'floor-1f',
          size: 'medium',
          districtHint: 'commercial',
          ringHint: 'outer',
          summary: '紧邻外城主街的老牌客栈，以烤麦面包与干净温暖的马厩闻名。',
        },
        {
          id: 'lm_cap_inn_2',
          name: '旅人驿站',
          category: 'inn',
          tierId: 'floor-1f',
          size: 'medium',
          districtHint: 'gate',
          ringHint: 'outer',
          summary: '靠近城门的平价旅社，常有刚进城的商队护卫在此交换路途情报。',
        },
        {
          id: 'lm_cap_tavern',
          name: '铜杯酒馆',
          category: 'tavern',
          tierId: 'floor-1f',
          size: 'medium',
          districtHint: 'commercial',
          ringHint: 'outer',
          summary: '老酒馆街人气最旺的酒馆，吟游诗人每晚都会唱响王都秘闻。',
        },
        {
          id: 'lm_cap_guard',
          name: '外城卫戍营',
          category: 'guardhouse',
          tierId: 'floor-1f',
          size: 'medium',
          districtHint: 'gate',
          ringHint: 'outer',
          summary: '负责城门盘查与外城治安巡逻的守备军驻所。',
        },
        {
          id: 'lm_cap_alchemy',
          name: '炼金术师公会',
          category: 'alchemy_guild',
          tierId: 'floor-2f',
          size: 'large',
          districtHint: 'workshop',
          summary: '拥有翠绿玻璃穹顶与蒸馏高塔的行会总部，可购得稀有魔药与催化材料。',
        },
        {
          id: 'lm_cap_market',
          name: '黄金商会',
          category: 'market',
          tierId: 'floor-2f',
          size: 'large',
          districtHint: 'commercial',
          summary: '掌控全境远程商路的大商会总部，汇集拍卖行、钱庄与珍宝陈列厅。',
        },
        {
          id: 'lm_cap_smith',
          name: '百炼铁匠铺',
          category: 'smith',
          tierId: 'floor-2f',
          size: 'medium',
          districtHint: 'workshop',
          summary: '王都工艺最精湛的精钢锻造坊，擅长铭刻符文兵刃与定制轻甲。',
        },
        {
          id: 'lm_cap_palace',
          name: '星辉王宫',
          category: 'palace',
          tierId: 'floor-3f',
          size: 'monumental',
          districtHint: 'core',
          summary: '白石拱柱与镀金穹顶交辉的王室主殿，矗立于王都最高露台中央。',
        },
        {
          id: 'lm_cap_cathedral',
          name: '皇家圣殿',
          category: 'cathedral',
          tierId: 'floor-3f',
          size: 'large',
          districtHint: 'core',
          summary: '供奉星辉圣火的大教堂，彩窗洒下柔和圣光，提供高阶驱邪与疗愈仪典。',
        },
        {
          id: 'lm_cap_garden',
          name: '皇家花园',
          category: 'custom',
          tierId: 'floor-3f',
          size: 'medium',
          districtHint: 'core',
          summary: '环绕白石喷泉与银叶回廊的王室阶梯花园，贵族与使节常在此密谈。',
        },
        {
          id: 'lm_cap_library',
          name: '星穹图书馆',
          category: 'library',
          tierId: 'floor-3f',
          size: 'large',
          districtHint: 'core',
          summary: '收藏三百年编年史与古老星图的皇家典籍馆，深处设有禁书密室。',
        },
      ],
      namedStreets: [
        {
          id: 'nst_cap_1f_tavern',
          name: '老酒馆街',
          tierId: 'floor-1f',
          kind: 'street',
          summary: '酒旗招展的石板长街，夜幕降临后成为冒险者最喧闹的聚会地。',
        },
        {
          id: 'nst_cap_1f_ring',
          name: '外城巡礼大道',
          tierId: 'floor-1f',
          kind: 'arterial',
          summary: '串联四方城门与阶梯广场的宽阔石砌主道。',
        },
        {
          id: 'nst_cap_2f_silver',
          name: '白银商业大道',
          tierId: 'floor-2f',
          kind: 'arterial',
          summary: '商铺林立、灯火璀璨的王都中层核心商街。',
        },
        {
          id: 'nst_cap_3f_royal',
          name: '星辉礼仪大道',
          tierId: 'floor-3f',
          kind: 'arterial',
          summary: '铺设白色大理石的仪仗通衢，直抵王宫正门与圣殿广场。',
        },
      ],
    },
  },
  {
    id: 'crescent-harbor-trade-port',
    name: '弯月海湾贸易港都',
    subtitle: '弯月港湾 + 栈桥防波堤 · 单环陆防城墙 · 远洋海贸',
    description:
      '怀抱弯月形深水海湾的繁华商港大城：半弧形海堤与多座木栈桥伸入碧波，临岸货栈林立，商业街区与民居呈扇形依山向内陆铺展，陆侧筑有坚固城墙拱卫。',
    samplePrompt:
      '一座繁华的弯月海湾贸易港都，带单城墙与防波堤码头。有深水白帆总港、万国海贸交易所、自由风冒险者公会、断锚酒馆、海风驿站、船坞铁匠铺、观海总督府和雾礁黑市，以及白帆海滨大道、老酒馆街和雾灯暗巷。',
    blueprint: {
      title: '自由风港都',
      settlementKind: 'port',
      stackMode: 'single',
      morphology: 'crescent_harbor',
      wallRings: 1,
      waterFeatureMode: 'coastal_harbor',
      cityScale: 'grand_city',
      prosperity: 'bustling',
      districts: [
        '观海宫廷高台区',
        '东山白银苑邸区',
        '海贸商栈集市区',
        '白帆港务船坞区',
        '西隅雾礁棚户区',
        '北关居民坊',
      ],
      districtZones: {
        观海宫廷高台区: 'royal_civic',
        东山白银苑邸区: 'noble_wealthy',
        海贸商栈集市区: 'commercial_bustling',
        白帆港务船坞区: 'workshop_harbor',
        西隅雾礁棚户区: 'slum_tenement',
        北关居民坊: 'residential_middle',
      },
      presetId: 'crescent-harbor-trade-port',
      rawPrompt:
        '一座繁华的弯月海湾贸易港都，带单城墙与防波堤码头。有深水白帆总港、万国海贸交易所、自由风冒险者公会、断锚酒馆、海风驿站、船坞铁匠铺、观海总督府和雾礁黑市，以及白帆海滨大道、老酒馆街和雾灯暗巷。',
      tiers: [
        {
          id: 'floor-1f',
          zIndex: 0,
          label: '1F 弯月港都全景',
          shortCode: '1F',
          role: 'outer',
          radiusRatio: 1.0,
          description: '面朝碧海弯月港湾、栈桥桅杆如林的繁华海贸都城。',
        },
      ],
      landmarks: [
        {
          id: 'lm_harbor_dock',
          name: '深水白帆总港',
          category: 'harbor',
          tierId: 'floor-1f',
          size: 'large',
          districtHint: 'waterfront',
          ringHint: 'outer',
          summary: '可停泊远洋巨舰的深水栈桥泊位与关税货栈，商船与快艇终日川流不息。',
        },
        {
          id: 'lm_harbor_market',
          name: '万国海贸交易所',
          category: 'market',
          tierId: 'floor-1f',
          size: 'large',
          districtHint: 'commercial',
          ringHint: 'outer',
          summary: '紧邻海港广场的宏伟拱廊商馆，香料、丝绸、海图与冒险补给琳琅满目。',
        },
        {
          id: 'lm_harbor_adv',
          name: '自由风冒险者公会',
          category: 'adventurer_guild',
          tierId: 'floor-1f',
          size: 'large',
          districtHint: 'commercial',
          ringHint: 'outer',
          summary: '面向港湾的木石双层大厅，常发布远海探险、岛屿护航与海怪清剿委托。',
        },
        {
          id: 'lm_harbor_palace',
          name: '观海总督府',
          category: 'palace',
          tierId: 'floor-1f',
          size: 'large',
          districtHint: 'core',
          ringHint: 'outer',
          summary: '扼守内陆高地的白石议政堡垒，俯瞰整座弯月海湾与入港航道。',
        },
        {
          id: 'lm_harbor_inn',
          name: '海风驿站',
          category: 'inn',
          tierId: 'floor-1f',
          size: 'medium',
          districtHint: 'waterfront',
          ringHint: 'outer',
          summary: '推窗即见白帆桅杆的临岸旅店，船长与异乡旅商最钟爱的落脚处。',
        },
        {
          id: 'lm_harbor_tavern',
          name: '断锚酒馆',
          category: 'tavern',
          tierId: 'floor-1f',
          size: 'medium',
          districtHint: 'commercial',
          ringHint: 'outer',
          summary: '朗姆酒与海盐气息交织的传奇老酒馆，总能打听到沉船宝藏与海盗航线。',
        },
        {
          id: 'lm_harbor_smith',
          name: '船坞铁匠铺',
          category: 'smith',
          tierId: 'floor-1f',
          size: 'medium',
          districtHint: 'workshop',
          ringHint: 'outer',
          summary: '专精锚链锻造、防锈弯刀与舰炮修补的临港工坊。',
        },
        {
          id: 'lm_harbor_black',
          name: '雾礁黑市',
          category: 'black_market',
          tierId: 'floor-1f',
          size: 'small',
          districtHint: 'underworld',
          ringHint: 'outer',
          summary: '藏于旧货栈暗巷深处的秘密交易窝点，流通违禁古物与走私海图。',
        },
      ],
      namedStreets: [
        {
          id: 'nst_harbor_quay',
          name: '白帆海滨大道',
          tierId: 'floor-1f',
          kind: 'arterial',
          summary: '沿弯月港湾堤岸蜿蜒展开的宽阔临海主干道。',
        },
        {
          id: 'nst_harbor_tavern',
          name: '老酒馆街',
          tierId: 'floor-1f',
          kind: 'street',
          summary: '从港务广场一路向内陆爬升的灯火石板街。',
        },
        {
          id: 'nst_harbor_alley',
          name: '雾灯暗巷',
          tierId: 'floor-1f',
          kind: 'alley',
          summary: '常年氤氲海雾的货栈后巷，通往走私水道与雾礁黑市。',
        },
      ],
    },
  },
  {
    id: 'river-island-canal-venice',
    name: '河心岛运河水城',
    subtitle: '河心圣岛 + 纵横支流运河 · 拱桥商街 · 水上威尼斯',
    description:
      '大河环抱河心圣岛、纵横支流运河将城郭切分为十余座浮岛的水上明珠：数十座石拱桥飞跨碧波，总督宫与圣殿傲立河心岛，沿岸商街与炼金玻璃工坊倒映水影。',
    samplePrompt:
      '一座繁华的河心岛运河水城，大河绕河心岛分流并有纵横运河网与外城墙。有圣岛总督宫、水上圣辉大教堂、贡多拉总码头、玻璃炼金工坊、拱桥大商市、运河冒险者行会、水镜旅店和假面歌剧院，以及黄金大运河岸街、拱桥商街和钟楼水巷。',
    blueprint: {
      title: '圣水威尼斯城',
      settlementKind: 'city',
      stackMode: 'single',
      morphology: 'canal_venice',
      wallRings: 1,
      waterFeatureMode: 'river_island',
      cityScale: 'grand_city',
      prosperity: 'bustling',
      districts: [
        '圣岛王庭区',
        '北岸白银水苑区',
        '拱桥商贸集市区',
        '西渠船坞工坊区',
        '南渠下城贫民区',
        '东岸民居坊',
      ],
      districtZones: {
        圣岛王庭区: 'royal_civic',
        北岸白银水苑区: 'noble_wealthy',
        拱桥商贸集市区: 'commercial_bustling',
        西渠船坞工坊区: 'workshop_harbor',
        南渠下城贫民区: 'slum_tenement',
        东岸民居坊: 'residential_middle',
      },
      presetId: 'river-island-canal-venice',
      rawPrompt:
        '一座繁华的河心岛运河水城，大河绕河心岛分流并有纵横运河网与外城墙。有圣岛总督宫、水上圣辉大教堂、贡多拉总码头、玻璃炼金工坊、拱桥大商市、运河冒险者行会、水镜旅店和假面歌剧院，以及黄金大运河岸街、拱桥商街和钟楼水巷。',
      tiers: [
        {
          id: 'floor-1f',
          zIndex: 0,
          label: '1F 运河浮岛全景',
          shortCode: '1F',
          role: 'outer',
          radiusRatio: 1.0,
          description: '大运河与支流交错、石拱桥星罗棋布的水上商业共和国都城。',
        },
      ],
      landmarks: [
        {
          id: 'lm_ven_palace',
          name: '圣岛总督宫',
          category: 'palace',
          tierId: 'floor-1f',
          size: 'monumental',
          districtHint: 'core',
          summary: '傲立河心圣岛的白石拱廊议政宫，水师仪仗船队常泊于宫前石阶。',
        },
        {
          id: 'lm_ven_cathedral',
          name: '水上圣辉大教堂',
          category: 'cathedral',
          tierId: 'floor-1f',
          size: 'large',
          districtHint: 'core',
          summary: '镶金圆顶倒映大运河波光的宏伟教堂，钟声随水波传遍全城浮岛。',
        },
        {
          id: 'lm_ven_harbor',
          name: '贡多拉总码头',
          category: 'harbor',
          tierId: 'floor-1f',
          size: 'large',
          districtHint: 'waterfront',
          summary: '大运河主干道畔的繁忙渡口与木栈码头，数百艘尖头小舟与货驳在此穿梭。',
        },
        {
          id: 'lm_ven_alchemy',
          name: '玻璃炼金工坊',
          category: 'alchemy_guild',
          tierId: 'floor-1f',
          size: 'large',
          districtHint: 'workshop',
          summary: '依傍支流运河的吹制水晶与魔药秘坊，以澄澈晶瓶与秘银镀镜闻名诸国。',
        },
        {
          id: 'lm_ven_market',
          name: '拱桥大商市',
          category: 'market',
          tierId: 'floor-1f',
          size: 'large',
          districtHint: 'commercial',
          summary: '紧靠大运河石桥两侧展开的露天彩棚商市，汇集丝绸、面具与水运奇货。',
        },
        {
          id: 'lm_ven_adv',
          name: '运河冒险者行会',
          category: 'adventurer_guild',
          tierId: 'floor-1f',
          size: 'large',
          districtHint: 'commercial',
          summary: '兼具护航商船与古迹寻宝委托的热闹行会大厅。',
        },
        {
          id: 'lm_ven_inn',
          name: '水镜旅店',
          category: 'inn',
          tierId: 'floor-1f',
          size: 'medium',
          districtHint: 'commercial',
          summary: '自带私家石阶船泊的雅致临水旅店，夜色中灯影摇曳。',
        },
        {
          id: 'lm_ven_opera',
          name: '假面歌剧院',
          category: 'custom',
          tierId: 'floor-1f',
          size: 'medium',
          districtHint: 'commercial',
          summary: '贵族与密探戴着羽饰面具交锋博弈的华丽水上剧场。',
        },
      ],
      namedStreets: [
        {
          id: 'nst_ven_grand',
          name: '黄金大运河岸街',
          tierId: 'floor-1f',
          kind: 'arterial',
          summary: '沿大运河石堤蜿蜒延伸的华美滨水长街。',
        },
        {
          id: 'nst_ven_bridge',
          name: '拱桥商街',
          tierId: 'floor-1f',
          kind: 'street',
          summary: '串联多座石拱桥与河心岛广场的繁华商贸步道。',
        },
        {
          id: 'nst_ven_alley',
          name: '钟楼水巷',
          tierId: 'floor-1f',
          kind: 'alley',
          summary: '穿过拱门与细窄支流石桥的静谧水城深巷。',
        },
      ],
    },
  },
];

/* -------------------------------------------------------------------------- */
/* 3. Internal Parsing Dictionaries & Helpers                                 */
/* -------------------------------------------------------------------------- */

const VALID_STACK_MODE_SET = new Set<string>(ALL_CITY_STACK_MODES);
const VALID_LANDMARK_CATEGORY_SET = new Set<string>(ALL_CITY_LANDMARK_CATEGORIES);
const VALID_SETTLEMENT_KIND_SET = new Set<string>(ALL_SETTLEMENT_KINDS);
const VALID_MORPHOLOGY_SET = new Set<string>(ALL_CITY_MORPHOLOGIES);
const VALID_WALL_RING_SET = new Set<number>(ALL_CITY_WALL_RING_COUNTS);
const VALID_WATER_FEATURE_MODE_SET = new Set<string>(ALL_CITY_WATER_FEATURE_MODES);
const VALID_CITY_SCALE_SET = new Set<string>(ALL_CITY_SCALE_TIERS);
const VALID_PROSPERITY_SET = new Set<string>(ALL_CITY_PROSPERITY_TIERS);
import type { CitySpatialPlan } from '../schema';
function normalizeSpatialPlan(plan: Record<string, unknown>): CitySpatialPlan {
  const clean = (s: unknown) => typeof s === 'string' ? s.trim().slice(0, 80) : '';
  return {
    railAccess: plan.railAccess==='outer'||plan.railAccess==='urban'||plan.railAccess==='none'?plan.railAccess:undefined,
    railTerminus: clean(plan.railTerminus)||undefined,
    riverBend: plan.riverBend==='ne'||plan.riverBend==='nw'||plan.riverBend==='se'||plan.riverBend==='sw'?plan.riverBend:undefined,
    transit: plan.transit===true || undefined,
    premises: isRecord(plan.premises) && clean(plan.premises.name) ? {
      name:clean(plan.premises.name), source:clean(plan.premises.source),
      category:ALL_CITY_LANDMARK_CATEGORIES.find(c=>c===(plan.premises as Record<string,unknown>).category)??'custom',
      capacity:typeof plan.premises.capacity==='number' && Number.isSafeInteger(plan.premises.capacity) && plan.premises.capacity>0 ? plan.premises.capacity:undefined,
      garden:clean(plan.premises.garden)||undefined,
      floors:(Array.isArray(plan.premises.floors)?plan.premises.floors:[]).filter(isRecord)
        .filter(f=>Number.isInteger(f.level)&&Number(f.level)>0&&Number(f.level)<=24&&Array.isArray(f.rooms))
        .map(f=>({level:Number(f.level),rooms:(f.rooms as unknown[]).slice(0,32).map(clean).filter(Boolean)}))
        .filter((f,i,all)=>f.rooms.length>0&&all.findIndex(x=>x.level===f.level)===i)
        .sort((a,b)=>a.level-b.level)
    }:undefined,
    walls: Array.isArray(plan.walls) ? plan.walls.slice(0, 3).map(clean) : [],
    extramural: plan.extramural === true,
    publicGates: typeof plan.publicGates==='number' && Number.isInteger(plan.publicGates) && plan.publicGates>0 && plan.publicGates<=24 ? plan.publicGates : undefined,
    below: clean(plan.below) || undefined, river: clean(plan.river) || undefined,
    wards: (Array.isArray(plan.wards) ? plan.wards : []).slice(0, 48).filter(isRecord).map(w => ({
      name: clean(w.name), street: w.street === true,
      ring: VALID_RING_HINT_SET.has(clean(w.ring)) ? w.ring as CityLandmarkRingHint : undefined,
      zone: VALID_URBAN_ZONE_ARCHETYPE_SET.has(clean(w.zone)) ? w.zone as CityUrbanZoneArchetype : undefined,
      direction: VALID_COMPASS_HINT_SET.has(w.direction as CityCompassHint) ? w.direction as CityCompassHint : undefined,
    })).filter(w => w.name),
  };
}
const VALID_RING_HINT_SET = new Set<string>(ALL_CITY_LANDMARK_RING_HINTS);
const VALID_COMPASS_HINT_SET = new Set<CityCompassHint>([
  'north',
  'south',
  'east',
  'west',
  'northeast',
  'northwest',
  'southeast',
  'southwest',
  'center',
]);
const VALID_URBAN_ZONE_ARCHETYPE_SET = new Set<string>(ALL_CITY_URBAN_ZONE_ARCHETYPES);

const ZONE_SLUM_RE =
  /(?:贫民|下城|黑市|棚户|暗渠|贫窟|鼠道|流民|苦力|旧巷|棚屋|贫巷|slum|tenement|shanty|underworld|rookery|lower\s*ward)/i;
const ZONE_ROYAL_CIVIC_RE =
  /(?:宫廷|王庭|皇廷|宫城|皇城|圣殿|学府|法政|皇宫|王宫|帝宫|大教堂|神殿|学院|书院|太学|学者|中枢|政务|议政|圣岛|观海高台|典籍|royal|civic|palace|cathedral|academy|scholar|citadel|temple|chancery)/i;
const ZONE_NOBLE_WEALTHY_RE =
  /(?:贵族|庄园|富人|高庭|苑邸|白银|御苑|花苑|水苑|豪宅|华邸|别苑|贵胄|王公|侯府|公爵|伯爵|上流|noble|wealthy|estate|manor|patrician|mansion|silver\s*(?:quarter|ward|garden))/i;
const ZONE_WORKSHOP_HARBOR_RE =
  /(?:工坊|锻造|重工|码头|港务|船坞|铁匠|百工|匠作|熔炉|炼金|船厂|海港|河岸货栈|河畔货栈|港口|白帆港|西市|workshop|forge|foundry|harbor|harbour|dock|shipyard|industrial|artisan|warehouse)/i;
const ZONE_COMMERCIAL_BUSTLING_RE =
  /(?:商业|集市|商栈|金麦|商贸|交易|市场|市集|商会|商行|商街|货栈|百货|银币|绸缎|酒馆|茶楼|钱庄|银行|东市|繁华|commercial|market|bazaar|trade|merchant|exchange|guildhall)/i;

function classifyZoneFromSingleText(text: string): CityUrbanZoneArchetype | null {
  if (!text) return null;
  if (ZONE_SLUM_RE.test(text)) return 'slum_tenement';
  if (ZONE_ROYAL_CIVIC_RE.test(text)) return 'royal_civic';
  if (ZONE_NOBLE_WEALTHY_RE.test(text)) return 'noble_wealthy';
  if (ZONE_WORKSHOP_HARBOR_RE.test(text)) return 'workshop_harbor';
  if (ZONE_COMMERCIAL_BUSTLING_RE.test(text)) return 'commercial_bustling';
  return null;
}

/**
 * Classifies a district name (and optional descriptive summary) into one of the
 * 6 canonical `CityUrbanZoneArchetype`s so district names align 100% with their
 * underlying block, building, street, and greenery morphology.
 */
export function inferUrbanZoneArchetype(
  districtName: string,
  summary?: string,
): CityUrbanZoneArchetype {
  const fromName = classifyZoneFromSingleText(districtName.trim());
  if (fromName) return fromName;
  if (summary && summary.trim().length > 0) {
    const fromSummary = classifyZoneFromSingleText(summary.trim());
    if (fromSummary) return fromSummary;
  }
  return 'residential_middle';
}
const VALID_LANDMARK_SIZES = new Set<CityLandmarkSize>([
  'monumental',
  'large',
  'medium',
  'small',
]);
const VALID_DISTRICT_HINTS = new Set<CityLandmarkDistrictHint>([
  'core',
  'commercial',
  'residential',
  'workshop',
  'waterfront',
  'gate',
  'underworld',
]);
const VALID_STREET_KINDS = new Set<
  NonNullable<CityNamedStreetSpec['kind']>
>(['arterial', 'street', 'alley', 'rail', 'dirt_path']);
const VALID_MONUMENTAL_STREET_STYLES = new Set<MonumentalStreetStyle>([
  'normal',
  'monumental_bridge',
  'viaduct',
  'grand_avenue',
]);
const VALID_TIER_ROLES = new Set<NonNullable<CityTierSpec['role']>>([
  'outer',
  'commercial',
  'citadel',
  'underworld',
  'deck',
]);

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function stripUnsafeKeys(input: unknown): unknown {
  if (Array.isArray(input)) {
    return input.map((item) => stripUnsafeKeys(item));
  }
  if (input !== null && typeof input === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.getOwnPropertyNames(input)) {
      if (UNSAFE_KEYS.has(key)) continue;
      const desc = Object.getOwnPropertyDescriptor(input, key);
      if (!desc || !desc.enumerable) continue;
      out[key] = stripUnsafeKeys(desc.value);
    }
    return out;
  }
  return input;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Computes default terrace radiusRatio per tier for a given stack mode & surface tier count.
 */
export function computeDefaultTierRadiusRatio(
  stackMode: CityStackMode,
  zIndex: number,
  surfaceTierCount: number,
): number {
  if (stackMode === 'single') return 1.0;
  if (stackMode === 'stacked_decks') {
    return zIndex < 0 ? 0.88 : 0.96;
  }
  // tiered_citadel
  if (zIndex < 0) return 0.86;
  if (surfaceTierCount <= 1 || zIndex <= 0) return 1.0;
  if (surfaceTierCount === 2) {
    return zIndex === 1 ? 0.68 : 1.0;
  }
  if (surfaceTierCount === 3) {
    if (zIndex === 1) return 0.72;
    return 0.48;
  }
  // 4..7 tiers: smooth linear contraction down to >= 0.36
  const maxZ = Math.max(1, surfaceTierCount - 1);
  const t = Math.min(1, Math.max(0, zIndex / maxZ));
  return Math.round((1.0 - t * 0.62) * 100) / 100;
}

function defaultTierIdForZ(zIndex: number): string {
  if (zIndex < 0) {
    return `floor-b${Math.abs(zIndex)}`;
  }
  return `floor-${zIndex + 1}f`;
}

function defaultShortCodeForZ(zIndex: number): string {
  if (zIndex < 0) {
    return `B${Math.abs(zIndex)}`;
  }
  return `${zIndex + 1}F`;
}

function defaultTierLabelForZ(
  zIndex: number,
  surfaceCount: number,
  stackMode: CityStackMode,
): string {
  if (zIndex < 0) {
    return `B${Math.abs(zIndex)} 地下暗渠层`;
  }
  if (stackMode === 'single' || surfaceCount <= 1) {
    return '1F 主城层';
  }
  if (stackMode === 'stacked_decks') {
    if (surfaceCount === 2) {
      return zIndex === 0 ? '1F 下城甲板层' : '2F 上城甲板层';
    }
    return `${zIndex + 1}F 第${zIndex + 1}层甲板`;
  }
  // tiered_citadel
  if (zIndex === 0) return '1F 外城平民层';
  if (zIndex === surfaceCount - 1) return `${zIndex + 1}F 顶层王宫圣台`;
  if (surfaceCount === 3 && zIndex === 1) return '2F 商业与公会层';
  return `${zIndex + 1}F 第${zIndex + 1}层高台`;
}

function defaultTierRoleForZ(
  zIndex: number,
  surfaceCount: number,
  stackMode: CityStackMode,
): NonNullable<CityTierSpec['role']> {
  if (zIndex < 0) return 'underworld';
  if (stackMode === 'stacked_decks') return 'deck';
  if (zIndex === 0) return 'outer';
  if (surfaceCount >= 2 && zIndex === surfaceCount - 1) return 'citadel';
  return 'commercial';
}

const EXPANSION_NAME_POOLS: Record<CityLandmarkCategory, readonly string[]> = {
  palace: ['星辉王宫', '白石议政殿', '王冠主堡', '大议会厅', '黄金宫廷', '霜冠城堡'],
  alchemy_guild: ['炼金术师公会', '秘药蒸馏塔', '翡翠炼金坊', '星辰秘药所', '硫磺工坊', '贤者之石行会'],
  adventurer_guild: ['冒险者公会', '银盾猎手大厅', '佣兵委托所', '开拓者协会', '曙光冒险大厅', '铁剑行会'],
  inn: [
    '金穗旅店',
    '旅人驿站',
    '红灯笼旅店',
    '松木客栈',
    '月影旅社',
    '晨曦驿馆',
    '银铃旅店',
    '橡树客栈',
    '青石驿站',
    '星光旅社',
    '暖炉旅店',
    '白鸽客栈',
  ],
  tavern: [
    '铜杯酒馆',
    '断剑酒馆',
    '夜莺酒馆',
    '橡木桶酒馆',
    '银锚酒馆',
    '醉鹿酒馆',
    '琥珀酒馆',
    '金麦酒馆',
    '灯塔酒馆',
    '松风酒馆',
    '白鹿酒馆',
    '星火酒馆',
  ],
  cathedral: ['皇家圣殿', '晨光大教堂', '白银神庙', '圣辉礼拜堂', '星光祭坛', '苍穹修道院'],
  academy: ['皇家奥术学院', '星象法师塔', '蒸汽工艺学院', '贤者学宫', '白塔研究院', '秘典讲堂'],
  market: ['黄金商会', '万国集市', '银币交易所', '丝绸商馆', '星辉贸易厅', '远洋商会'],
  smith: ['百炼铁匠铺', '红炉锻造坊', '铁砧工坊', '齿轮锻坊', '黑锤兵刃铺', '星钢工坊'],
  library: ['星穹图书馆', '皇家档案馆', '古籍藏书阁', '贤者书院', '秘闻资料馆', '白石文库'],
  harbor: ['海港码头', '白帆船坞', '深水栈桥码头', '远洋货栈港', '潮汐泊位', '旧港灯塔码头'],
  black_market: ['地下黑市', '暗影交易所', '夜枭秘市', '鼠道暗市', '暗渠自由港', '灰影帮据点'],
  guardhouse: ['城防卫戍营', '铁卫兵营', '巡夜司驻地', '城门守备营', '鹰眼哨塔', '禁卫军营'],
  hospital: ['白鸽医馆', '圣疗救济院', '草药诊疗所', '城南医署', '仁心施药坊', '炼金医馆'],
  station: ['中央空港', '蒸汽列车总站', '天穹飞艇站', '铁道枢纽站', '云桥停泊站', '北线车站'],
  custom: ['皇家花园', '星晷钟楼', '英雄纪念广场', '白石剧场', '古泉秘亭', '角斗竞技场'],
};

interface CategoryKeywordRule {
  category: CityLandmarkCategory;
  /** Keywords ordered from longest/most specific to shorter forms. */
  keywords: readonly string[];
}

const LANDMARK_KEYWORD_RULES: readonly CategoryKeywordRule[] = [
  {
    category: 'alchemy_guild',
    keywords: [
      '炼金术师公会',
      '炼金师公会',
      '炼金术公会',
      '炼金公会',
      '炼金工坊',
      '炼金坊',
      '炼金塔',
      '药剂公会',
      '魔药工坊',
      '秘药坊',
      'alchemy guild',
      'alchemist',
    ],
  },
  {
    category: 'adventurer_guild',
    keywords: [
      '冒险者公会',
      '冒险家公会',
      '冒险公会',
      '佣兵公会',
      '赏金猎人公会',
      '猎手公会',
      '委托大厅',
      'adventurer guild',
    ],
  },
  {
    category: 'black_market',
    keywords: [
      '地下黑市',
      '暗渠黑市',
      '暗巷黑市',
      '黑市',
      '地下市场',
      '地下交易所',
      '地下帮派',
      '盗贼公会',
      '刺客公会',
      '暗影帮',
      '走私市场',
      'black market',
    ],
  },
  {
    category: 'palace',
    keywords: [
      '大议会厅',
      '议会大厅',
      '市政大厅',
      '总督府',
      '领主城堡',
      '紫宸殿',
      '太极殿',
      '金銮殿',
      '大殿',
      '正殿',
      '王宫',
      '皇宫',
      '帝宫',
      '宫殿',
      '王堡',
      '内堡',
      '主堡',
      '城堡',
      '议会厅',
      '元老院',
      '城主府',
      '市政厅',
      'palace',
      'citadel',
      'castle',
    ],
  },
  {
    category: 'cathedral',
    keywords: [
      '皇家圣殿',
      '大教堂',
      '大神殿',
      '大圣堂',
      '圣殿',
      '神庙',
      '神殿',
      '教堂',
      '修道院',
      '祭坛',
      '礼拜堂',
      'cathedral',
      'temple',
    ],
  },
  {
    category: 'academy',
    keywords: [
      '魔法学院',
      '奥术学院',
      '蒸汽学院',
      '皇家学院',
      '法师塔',
      '魔导塔',
      '观星塔',
      '星象塔',
      '研究院',
      '学院',
      '学宫',
      '大学',
      'academy',
      'mage tower',
    ],
  },
  {
    category: 'library',
    keywords: [
      '大图书馆',
      '皇家图书馆',
      '图书馆',
      '档案馆',
      '藏书阁',
      '藏书楼',
      '文献馆',
      '书院',
      'library',
      'archive',
    ],
  },
  {
    category: 'harbor',
    keywords: [
      '海港码头',
      '港湾码头',
      '货运码头',
      '外港码头',
      '码头',
      '海港',
      '船坞',
      '造船厂',
      '港务局',
      '灯塔',
      'harbor',
      'dock',
    ],
  },
  {
    category: 'station',
    keywords: [
      '中央空港',
      '飞艇空港',
      '蒸汽车站',
      '火车总站',
      '铁路总站',
      '空港',
      '飞艇港',
      '飞艇站',
      '车站',
      '火车站',
      '列车站',
      '枢纽站',
      'station',
      'airship',
    ],
  },
  {
    category: 'market',
    keywords: [
      '商会集市',
      '大商会',
      '交易大厅',
      '拍卖行',
      '大集市',
      '大市场',
      '商会',
      '集市',
      '市场',
      '市集',
      '交易所',
      '商馆',
      '钱庄',
      '银行',
      '百货行',
      'market',
      'bazaar',
      'guildhall',
    ],
  },
  {
    category: 'smith',
    keywords: [
      '铁匠铺',
      '锻造坊',
      '锻造厂',
      '齿轮工坊',
      '机械工坊',
      '蒸汽工坊',
      '兵刃铺',
      '武器店',
      '护甲店',
      '铁匠',
      '工坊',
      '熔炉',
      '铸造厂',
      'smith',
      'forge',
      'workshop',
    ],
  },
  {
    category: 'inn',
    keywords: [
      '旅店',
      '客栈',
      '旅馆',
      '旅社',
      '驿站',
      '宿驿',
      '大饭店',
      '饭店',
      'inn',
      'hostel',
    ],
  },
  {
    category: 'tavern',
    keywords: [
      '老酒馆',
      '暗巷酒馆',
      '酒馆',
      '酒吧',
      '酒肆',
      '酒楼',
      '酒家',
      '茶馆',
      'tavern',
      'pub',
    ],
  },
  {
    category: 'guardhouse',
    keywords: [
      '卫戍营',
      '卫戍所',
      '城防营',
      '守备营',
      '警备所',
      '治安所',
      '兵营',
      '军营',
      '卫所',
      '瞭望塔',
      '哨塔',
      '岗哨',
      '监狱',
      '地牢',
      'guardhouse',
      'barracks',
    ],
  },
  {
    category: 'hospital',
    keywords: [
      '救济院',
      '诊疗所',
      '医馆',
      '医院',
      '诊所',
      '药堂',
      '药铺',
      '圣疗院',
      'hospital',
      'clinic',
    ],
  },
  {
    category: 'custom',
    keywords: [
      '皇家花园',
      '御花园',
      '空中花园',
      '植物园',
      '花园',
      '大剧院',
      '剧场',
      '歌剧院',
      '竞技场',
      '角斗场',
      '斗兽场',
      '大钟楼',
      '钟楼',
      '观测大高塔',
      '大高塔',
      '塔楼',
      '高塔',
      '天文台',
      '纪念碑',
      '温泉浴场',
      '浴场',
      '马戏团',
      '博物馆',
    ],
  },
];

const CN_DIGIT_MAP: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  壹: 1,
  二: 2,
  两: 2,
  俩: 2,
  贰: 2,
  三: 3,
  叁: 3,
  四: 4,
  肆: 4,
  五: 5,
  伍: 5,
  六: 6,
  陆: 6,
  七: 7,
  柒: 7,
  八: 8,
  捌: 8,
  九: 9,
  玖: 9,
};

const CN_SMALL_UNIT_MAP: Record<string, number> = {
  十: 10,
  拾: 10,
  百: 100,
  佰: 100,
  千: 1000,
  仟: 1000,
};

const CN_BIG_UNIT_MAP: Record<string, number> = {
  万: 10_000,
  萬: 10_000,
  亿: 100_000_000,
  億: 100_000_000,
};

const ARABIC_UNIT_FACTORS: Record<string, number> = {
  十: 10,
  拾: 10,
  百: 100,
  佰: 100,
  千: 1000,
  仟: 1000,
  万: 10_000,
  萬: 10_000,
  百万: 1_000_000,
  千万: 10_000_000,
  亿: 100_000_000,
  億: 100_000_000,
};

/**
 * Full compound Chinese & Arabic numeral parser.
 * Supports:
 * - Single digits (`零/〇`..`九`, `两/俩` = 2)
 * - Tens (`十` = 10, `十一`..`十九`, `二十`..`九十九`, `廿` = 20, `卅` = 30)
 * - Hundreds (`百`, `一百零五` = 105, `一百五` = 150, `两百三十` = 230)
 * - Thousands (`千`, `三千` = 3000, `两千五百` = 2500, `两千五` = 2500)
 * - Ten-thousands & hundred-millions (`一万二千` = 12000, `五十万` = 500000, `一百万` = 1000000, `百万` = 1000000)
 * - Arabic numerals & mixed units (`12`, `3,000`, `1.5万`, `30万`, `2.5百万`)
 */
export function parseChineseNumeral(text: string): number | undefined {
  if (typeof text !== 'string') return undefined;
  const s = text.trim().replace(/\s+/g, '');
  if (!s) return undefined;

  // 1) Arabic numerals with optional commas, decimals, and trailing Chinese scale suffix
  const arabicMatch =
    /^(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(百万|千万|十|拾|百|佰|千|仟|万|萬|亿|億)?$/.exec(
      s,
    );
  if (arabicMatch) {
    const intPart = arabicMatch[1].replace(/,/g, '');
    const fracPart = arabicMatch[2] ? `.${arabicMatch[2]}` : '';
    const base = Number(`${intPart}${fracPart}`);
    if (!Number.isFinite(base)) return undefined;
    const unit = arabicMatch[3];
    const factor = unit ? (ARABIC_UNIT_FACTORS[unit] ?? 1) : 1;
    const value = base * factor;
    return Number.isFinite(value) ? value : undefined;
  }

  // 2) Expand shorthand Chinese decade glyphs (`廿` -> `二十`, `卅` -> `三十`)
  const normalized = s.replace(/廿/g, '二十').replace(/卅/g, '三十');

  let total = 0;
  let section = 0;
  let pendingDigit: number | null = null;
  let hadZero = false;
  let lastUnit = 0;
  let seenAny = false;

  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i];
    if (ch in CN_DIGIT_MAP) {
      const d = CN_DIGIT_MAP[ch];
      seenAny = true;
      if (d === 0) {
        if (normalized.length === 1) return 0;
        hadZero = true;
        if (pendingDigit !== null) {
          section += pendingDigit;
          pendingDigit = null;
        }
      } else {
        if (pendingDigit !== null) {
          // Consecutive non-zero digits without a unit (e.g. colloquial range "两三")
          return undefined;
        }
        pendingDigit = d;
      }
      continue;
    }

    if (ch in CN_SMALL_UNIT_MAP) {
      const u = CN_SMALL_UNIT_MAP[ch];
      seenAny = true;
      const mult = pendingDigit !== null ? pendingDigit : 1;
      section += mult * u;
      pendingDigit = null;
      hadZero = false;
      lastUnit = u;
      continue;
    }

    if (ch in CN_BIG_UNIT_MAP) {
      const u = CN_BIG_UNIT_MAP[ch];
      seenAny = true;
      if (pendingDigit !== null) {
        section += pendingDigit;
        pendingDigit = null;
      }
      if (section === 0) {
        if (total === 0) {
          total = u;
        } else if (u > lastUnit) {
          total *= u;
        } else {
          total += u;
        }
      } else {
        total += section * u;
        section = 0;
      }
      hadZero = false;
      lastUnit = u;
      continue;
    }

    // Any unrecognized character disqualifies the token
    return undefined;
  }

  if (!seenAny) return undefined;

  if (pendingDigit !== null) {
    if (!hadZero && lastUnit >= 100) {
      // Colloquial shorthand: "一百五" = 150, "两千五" = 2500, "一万二" = 12000
      section += pendingDigit * (lastUnit / 10);
    } else {
      section += pendingDigit;
    }
  }

  const result = total + section;
  return Number.isFinite(result) ? result : undefined;
}

const MAX_QUANTIFIED_LANDMARK_EXPANSION = 12;

function parseChineseOrArabicCount(token: string, maxCap = MAX_QUANTIFIED_LANDMARK_EXPANSION): number {
  const parsed = parseChineseNumeral(token);
  if (parsed === undefined || !Number.isFinite(parsed) || parsed < 1) {
    return 1;
  }
  return Math.min(maxCap, Math.max(1, Math.round(parsed)));
}

/* -------------------------------------------------------------------------- */
/* 3b. Directional Compass Hint, Negation Scope Filter & Semantic Truncation  */
/* -------------------------------------------------------------------------- */

const COMPASS_LABEL_ZH: Record<CityCompassHint, string> = {
  north: '城北',
  south: '城南',
  east: '城东',
  west: '城西',
  northeast: '城东北',
  northwest: '城西北',
  southeast: '城东南',
  southwest: '城西南',
  center: '城心',
};

const COMPASS_PATTERNS: ReadonlyArray<{ hint: CityCompassHint; re: RegExp }> = [
  // Intercardinals MUST be tested before cardinals so "东北" never degrades to "东"/"北"
  {
    hint: 'northeast',
    re: /(?:东北(?:角|隅|方|部|侧|区|城|门|郊|高台|高地|丘陵)?|\bnorth[\s-]?east(?:ern)?\b)/i,
  },
  {
    hint: 'northwest',
    re: /(?:西北(?:角|隅|方|部|侧|区|城|门|郊|高台|高地|丘陵)?|\bnorth[\s-]?west(?:ern)?\b)/i,
  },
  {
    hint: 'southeast',
    re: /(?:东南(?:角|隅|方|部|侧|区|城|门|郊|高台|高地|丘陵)?|\bsouth[\s-]?east(?:ern)?\b)/i,
  },
  {
    hint: 'southwest',
    re: /(?:西南(?:角|隅|方|部|侧|区|城|门|郊|高台|高地|丘陵)?|\bsouth[\s-]?west(?:ern)?\b)/i,
  },
  {
    hint: 'north',
    re: /(?:城北|北城|北门|北关|北郭|北郊|北隅|北侧|北部|北方|北岸|北山|正北|以北|\bnorth(?:ern)?\b)/i,
  },
  {
    hint: 'south',
    re: /(?:城南|南城|南门|南关|南郭|南郊|南隅|南侧|南部|南方|南岸|南山|正南|以南|\bsouth(?:ern)?\b)/i,
  },
  {
    hint: 'east',
    re: /(?:城东|东城|东门|东关|东郭|东郊|东隅|东侧|东部|东方|东岸|东山|正东|以东|\beast(?:ern)?\b)/i,
  },
  {
    hint: 'west',
    re: /(?:城西|西城|西门|西关|西郭|西郊|西隅|西侧|西部|西方|西岸|西山|正西|以西|\bwest(?:ern)?\b)/i,
  },
  {
    hint: 'center',
    re: /(?:城心|城中|城正中|市中心|正中央|中央|中心|\b(?:city\s+)?center\b|\bcentral\b)/i,
  },
];

/**
 * Extracts a structured `CityCompassHint` from a Chinese/English landmark or clause phrase
 * BEFORE directional prefixes are stripped from the feature name.
 */
export function extractCompassHint(text: string): CityCompassHint | undefined {
  if (!text) return undefined;
  // Mask dual-axis compounds ("东西", "南北") so axis names never falsely trigger one direction
  const sanitized = text.replace(/东西向?|南北向?/g, ' ');
  for (const rule of COMPASS_PATTERNS) {
    if (rule.re.test(sanitized)) {
      return rule.hint;
    }
  }
  return undefined;
}

interface ClauseCompassMatch {
  compassHint: CityCompassHint;
  consumedPrefixLength: number;
}

function detectClauseCompassHeader(clause: string): ClauseCompassMatch | null {
  const m =
    /^\s*(?:位于|坐落于|建于|处于|在)?\s*(东北(?:角|隅|方|部|侧|城|门外?|郊)?|西北(?:角|隅|方|部|侧|城|门外?|郊)?|东南(?:角|隅|方|部|侧|城|门外?|郊)?|西南(?:角|隅|方|部|侧|城|门外?|郊)?|城[东西南北]|[东西南北]城|[东西南北]门[外内旁]?|城心|城中|市中心)(?:高台|高地|高岗|低谷|丘陵|山坡|台地|一带|附近)?(?:\s*(?:[：:,，]|有|含|设有|建有|分布着|坐落着|矗立着|包括|包含))+/i.exec(
      clause,
    );
  if (!m) return null;
  const hint = extractCompassHint(m[1]);
  if (!hint) return null;
  return {
    compassHint: hint,
    consumedPrefixLength: m[0].length,
  };
}

const DIRECTIONAL_LEADING_PREFIX_ZH_RE =
  /^(?:(?:位于|坐落于|建于|处于|立于|座落于|在)\s*)?(?:(?:城?(?:东北|西北|东南|西南)|城[东西南北]|[东西南北]城|[东西南北]门[外内旁侧]?|正[东西南北]|城心|城中|市中心)(?:(?:门[外内旁侧]?|区|城|[内外侧旁角隅部方岸郊])?)(?:(?:高台|高地|高岗|低谷|山谷|丘陵|山坡|山丘|台地|平原|广场|河畔|河岸|水畔|湖畔|海畔|坡地|角落|一带|附近|之[上下内外旁])?[的地之]|(?:高台|高地|高岗|低谷|山谷|丘陵|山坡|山丘|台地|平原|河畔|河岸|水畔|一带|附近))|(?:城?(?:东北|西北|东南|西南)角|城[东西南北]|[东西南北]城|[东西南北]门外|城心|城中)(?=(?:有|建有|设有|分布着|坐落着|矗立着|[\u4e00-\u9fff]{3,})))/;

const DIRECTIONAL_LEADING_PREFIX_EN_RE =
  /^(?:(?:in|on|at|to)\s+(?:the\s+)?)?(?:north[\s-]?east|north[\s-]?west|south[\s-]?east|south[\s-]?west|north|south|east|west|central|center)(?:ern)?(?:\s+(?:side|gate|hill|ridge|valley|quarter|district|ward|part))?(?:\s+of\s+(?:the\s+)?(?:city|town))?\s+/i;

const NEGATION_TRIGGER_RE =
  /(?:(?:也|亦|更|且|都|均|仍|从来|从|绝|并|再)?(?:没有|并无|也无|绝无|毫无|已无|尚无|暂无|不设|禁止|严禁|未建|未设|未有|未曾建|未修建|并非|不是|不得|不再有|缺乏|缺少|不含|不存在|无任何)|(?<![并绝毫再虚有也已尚暂])无(?!(?:论|数|尽|名|双|忧|畏|垠|边|限|穷|与|暇|尘|垢|影|声|光|形|极|常|妄|端|量|疆|恙|碍|妨|愧|悔|聊|奈|辜|意|心|情|力|能|法|比|敌|休))|\b(?:no|without|lacks?|lacking|never\s+built|neither|nor|forbids?|forbidding|prohibits?|banned|not\s+(?:a|an|have|having|built|set))\b)/gi;

const NEGATION_POSITIVE_BREAK_RE =
  /^(?:但是|但|却|不过|然而|而是|只有|仅有|唯有|另有|还有|却有|但有|设有|建有|拥有|坐落|矗立|分布|包含|包括|\bbut\b|\bhowever\b|\byet\b|\binstead\b|\bwith\b|\bhas\b|\bhave\b)/i;

const NEGATION_SETTLEMENT_HEAD_AFTER_DE_RE =
  /^[\u4e00-\u9fff]{0,8}(?:贸易镇|边陲镇|边境镇|小镇|集镇|市镇|城镇|渔村|山村|村庄|村落|小城|古城|大城|边城|山城|水城|港城|城邦|城市|都市|大帝都|帝都|王都|首都|都城|皇城|巨都|要塞|堡垒|港口|海港|聚落|城|镇|村|都)/;

const NEGATION_SETTLEMENT_HEAD_DIRECT_RE =
  /^(?:边陲|边境|海滨|内陆|山谷|古老|宁静|繁华|小型|大型|巨型|开放式?)?(?:贸易镇|边陲镇|小镇|集镇|城镇|市镇|渔村|山村|村庄|村落|小城|古城|大城|大帝都|帝都|王都|首都|都城|皇城|城市|都市|巨都|要塞|堡垒|港口|海港)/;

/**
 * Masks negated clauses (e.g. `没有运河`, `也没有皇宫`, `不设黑市`, `禁止...`, `未建...`,
 * `并非...`, `不是...`, `并无...`, `绝无...`, `无...`) while preserving positive clauses and
 * trailing settlement head nouns (e.g. `的边陲贸易镇`) in the same sentence.
 */
export function maskNegatedClauses(text: string): {
  positiveText: string;
  negatedSpans: string[];
} {
  if (!text) return { positiveText: '', negatedSpans: [] };
  const negatedSpans: string[] = [];
  const chars = text.split('');
  const len = text.length;

  NEGATION_TRIGGER_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = NEGATION_TRIGGER_RE.exec(text)) !== null) {
    const start = match.index;
    const triggerText = match[0];
    const triggerEnd = start + triggerText.length;
    const isCopulaNeg = /(?:并非|不是|\bnot\s+(?:a|an)\b)/i.test(triggerText);

    let pos = triggerEnd;
    while (pos < len) {
      const ch = text[pos];
      // Hard clause boundary punctuation
      if (/[。；;！？!?\r\n，,）)\]】]/.test(ch)) {
        break;
      }

      const rest = text.slice(pos);
      // Contrastive or positive existential transition terminates negation immediately
      if (NEGATION_POSITIVE_BREAK_RE.test(rest)) {
        break;
      }

      // Enumeration `、` continues shared negation UNLESS the next item starts a new negation
      // trigger or contains a positive existential verb
      if (ch === '、') {
        const nextSeg = rest.slice(1).split(/[、，,。；;！？!?\r\n]/)[0] ?? '';
        NEGATION_TRIGGER_RE.lastIndex = 0;
        const startsWithNewNeg =
          /^(?:(?:也|亦|更|且|都|均|仍|绝|并)?(?:没有|并无|也无|绝无|不设|禁止|未建|未设|并非|不是)|无)/.test(
            nextSeg.trim(),
          );
        const hasPositiveVerb =
          /(?:但|却|只有|仅有|唯有|设有|建有|拥有|坐落|矗立|分布|(?:^|[^没未并绝])有)/.test(
            nextSeg,
          );
        if (startsWithNewNeg || hasPositiveVerb) {
          break;
        }
      }

      // Attributive `的` before a settlement noun ends the negated modifier ("不设黑市的边陲贸易镇")
      if (ch === '的' && NEGATION_SETTLEMENT_HEAD_AFTER_DE_RE.test(rest.slice(1))) {
        break;
      }

      // Direct non-copula negation followed by settlement head ("无城墙大帝都" stops after "城墙")
      if (
        !isCopulaNeg &&
        pos > triggerEnd &&
        NEGATION_SETTLEMENT_HEAD_DIRECT_RE.test(rest)
      ) {
        break;
      }

      pos += 1;
    }

    const span = text.slice(start, pos).trim();
    if (span.length > triggerText.length) {
      negatedSpans.push(span);
      for (let i = start; i < pos; i += 1) {
        chars[i] = ' ';
      }
    }
    NEGATION_TRIGGER_RE.lastIndex = Math.max(pos, triggerEnd);
  }

  return {
    positiveText: chars.join(''),
    negatedSpans,
  };
}

/**
 * Strips peripheral cross-references to OTHER settlements (e.g. character biographies like
 * `"年轻时曾游历王都"`, `"来自帝国首都"`, `"通往帝都"`, `"距王都三百公里"`) so they never
 * inflate the target settlement's `cityScale`.
 */
export function stripPeripheralCityReferences(text: string): string {
  if (!text) return '';
  return text
    .replace(
      /(?:曾|曾经|年轻时|早年|昔日|当年|从前|原|原本|出身|出生|来自|源自|迁自|逃自|流亡自|辞官自|归隐自|游历|去过|到过|造访|访问|旅居|求学于|任职于|效力于|通往|直通|远赴|前往|远在|距离|距|以东|以西|以南|以北|向东|向西|向南|向北|出口至|运往|输往|仰望|效忠于?)[^。；;！？!?\r\n，,]{0,18}(?:王都|帝都|首都|皇城|大都|巨都|国都|大城|主城|首府|都市|大都会|超级都市|港都|capital|metropolis|megacity)/gi,
      ' ',
    )
    .replace(
      /\b(?:from|visited|traveled\s+to|travelled\s+to|studied\s+in|born\s+in|leads?\s+to|roads?\s+to|distant|far\s+from)\s+(?:the\s+)?(?:imperial\s+)?(?:capital|metropolis|megacity|grand\s+city)\b/gi,
      ' ',
    );
}

const POPULATION_EXPLICIT_RE =
  /(?:常住人口|总人口|城内人口|全城人口|全镇人口|全村人口|人口约?|人口达|人口近|人口超过|人口逾|约有人口|居住着|居民约?|居民有|聚居着?)\s*(?:约|近|逾|超过|不足|大约|大概|多达|高达|有)?\s*([零〇一二两俩三四五六七八九十百千万亿\d,.]+)\s*(?:余|多)?\s*(?:名|位|个)?\s*(户(?:人家|居民)?|人|口|居民|百姓|市民|人口)?/gi;

const POPULATION_UNIT_RE =
  /(?:约|近|逾|超过|不足|大约|高达|多达|坐拥|拥有)?\s*([零〇一二两俩三四五六七八九十百千万亿\d,.]+)\s*(?:余|多)?\s*(人口|户(?:人家|居民|农家)?|人(?:之|的|规模|大都|巨都|大城|都市|城市|小镇|集镇|市镇|村落|村庄|边陲)?|居民)/gi;

const POPULATION_EN_RE =
  /\b(?:population(?:\s+of)?|pop\.?|about|roughly|around)?\s*([\d,]+(?:\.\d+)?)\s*(k|m|million|thousand)?\s*(people|inhabitants|residents|citizens|souls|households)\b/gi;

/**
 * Extracts explicit settlement population counts (`三千人`, `3000人`, `五百户`, `五十万人口`,
 * `百万人口`, `1.5万人`, `3,000 inhabitants`, etc.) via `parseChineseNumeral`.
 * Households (`户` / `households`) convert at 4 persons per household.
 */
export function extractPopulationCount(text: string): number | undefined {
  if (!text) return undefined;
  const candidates: number[] = [];

  POPULATION_EXPLICIT_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = POPULATION_EXPLICIT_RE.exec(text)) !== null) {
    const val = parseChineseNumeral(m[1]);
    if (val === undefined || val <= 0) continue;
    const unit = m[2] ?? '';
    const people = unit.startsWith('户') ? Math.round(val * 4) : Math.round(val);
    if (people >= 10) {
      candidates.push(people);
    }
  }

  POPULATION_UNIT_RE.lastIndex = 0;
  while ((m = POPULATION_UNIT_RE.exec(text)) !== null) {
    const val = parseChineseNumeral(m[1]);
    if (val === undefined || val <= 0) continue;
    const unit = m[2] ?? '';
    const isHousehold = unit.startsWith('户');
    const isExplicitPop = unit === '人口';
    const people = isHousehold ? Math.round(val * 4) : Math.round(val);
    // Avoid small non-population squad/party counts ("三人小队", "十人卫队")
    if (isExplicitPop || isHousehold ? people >= 20 : people >= 50) {
      candidates.push(people);
    }
  }

  POPULATION_EN_RE.lastIndex = 0;
  while ((m = POPULATION_EN_RE.exec(text)) !== null) {
    const rawNum = Number(m[1].replace(/,/g, ''));
    if (!Number.isFinite(rawNum) || rawNum <= 0) continue;
    const scaleTok = (m[2] ?? '').toLowerCase();
    const mult =
      scaleTok === 'm' || scaleTok === 'million'
        ? 1_000_000
        : scaleTok === 'k' || scaleTok === 'thousand'
          ? 1_000
          : 1;
    const unit = (m[3] ?? '').toLowerCase();
    const people = Math.round(rawNum * mult * (unit === 'households' ? 4 : 1));
    if (people >= 20) {
      candidates.push(people);
    }
  }

  if (candidates.length === 0) return undefined;
  return Math.max(...candidates);
}

const CORE_LANDMARK_TAIL_RE =
  /(?:大图书馆|图书馆|档案馆|藏书阁|藏书楼|文献馆|冒险者公会|炼金术师公会|炼金公会|魔药工坊|锻造工坊|铁匠铺|锻造坊|大教堂|大神殿|大圣堂|修道院|议会大厅|大议会厅|议政厅|总督府|城主府|市政厅|大集市|大市场|大商会|交易所|卫戍营|守备营|救济院|诊疗所|观星塔|法师塔|魔导塔|瞭望塔|大高塔|大钟楼|大剧院|歌剧院|竞技场|角斗场|图书馆|博物馆|天文台|纪念碑|火车站|列车站|飞艇港|皇宫|王宫|帝宫|宫殿|城堡|圣殿|神殿|神庙|教堂|学院|学宫|书院|公会|商会|集市|市场|工坊|旅店|客栈|旅社|驿站|酒馆|酒楼|酒肆|码头|海港|船坞|黑市|兵营|医馆|医院|车站|空港|花园|广场|钟楼|塔楼|高塔|圣坛|祭坛)$/;

const REDUNDANT_MIDDLE_MODIFIERS: readonly RegExp[] = [
  /奥术炼金术师协会|炼金术师协会|炼金术师公会|术师协会|魔导师协会|魔法师协会|学者协会|工匠协会|商贸协会|骑士团协会/,
  /委员会|联合会|总协会|协会|联盟|行会|总署|总会|分部|支部/,
  /中央|中心|直属|首席|第一|综合|联合|国立|官方|皇家|帝国|王国/,
  /奥术|秘银|白银|黄金|璀璨|神圣|古老|宏伟|大型|著名|主要/,
];

/**
 * Smart semantic long-name truncation that NEVER left-chops leading proper nouns.
 * Preserves recognizable leading proper-noun head (e.g. `帝国`) + core trailing noun
 * (e.g. `大图书馆` / `图书馆`), dropping redundant middle modifiers instead.
 */
export function smartTruncateLandmarkName(
  name: string,
  maxLen = 14,
  coreSuffix?: string,
): string {
  const s = name.trim();
  const isAscii = /^[\x20-\x7E]+$/.test(s);
  const limit = isAscii ? Math.max(maxLen, 28) : maxLen;
  if (s.length <= limit) return s;

  if (isAscii) {
    const words = s.split(/\s+/).filter(Boolean);
    if (words.length >= 3) {
      const first = words[0];
      const last = words[words.length - 1];
      let built = `${first} ${last}`;
      for (let i = 1; i < words.length - 1; i += 1) {
        const candidate = `${first} ${words[i]} ${last}`;
        if (candidate.length <= limit) {
          built = candidate;
          break;
        }
      }
      if (built.length <= limit) return built;
    }
    return s.slice(0, limit).trim();
  }

  // 1) Identify core trailing noun (`tail`), optionally including a 1-char size prefix (`大`/`总`/`古`/`老`)
  let tail = '';
  if (coreSuffix && s.endsWith(coreSuffix) && coreSuffix.length < limit - 2) {
    tail = coreSuffix;
    const beforeIdx = s.length - tail.length - 1;
    if (
      beforeIdx >= 2 &&
      /[大总古主老新]/.test(s[beforeIdx]) &&
      !tail.startsWith(s[beforeIdx]) &&
      tail.length + 1 <= limit - 2
    ) {
      tail = `${s[beforeIdx]}${tail}`;
    }
  } else {
    const tailMatch = CORE_LANDMARK_TAIL_RE.exec(s);
    if (tailMatch && tailMatch[0].length <= limit - 2) {
      tail = tailMatch[0];
    } else {
      tail = s.slice(-Math.min(4, Math.max(2, Math.floor(limit / 3))));
    }
  }

  const prefix = s.slice(0, s.length - tail.length);
  const maxPrefixLen = Math.max(2, limit - tail.length);
  if (prefix.length <= maxPrefixLen) {
    return `${prefix}${tail}`;
  }

  // 2) Protect leading proper-noun head (first 2 chars) while dropping redundant middle modifiers
  const leadLen = Math.min(2, prefix.length);
  const lead = prefix.slice(0, leadLen);
  let mid = prefix.slice(leadLen);

  for (const modRe of REDUNDANT_MIDDLE_MODIFIERS) {
    if (lead.length + mid.length <= maxPrefixLen) break;
    const gRe = new RegExp(modRe.source, 'g');
    let nextMid = mid;
    let m: RegExpExecArray | null;
    while (lead.length + nextMid.length > maxPrefixLen && (m = gRe.exec(nextMid)) !== null) {
      nextMid = `${nextMid.slice(0, m.index)}${nextMid.slice(m.index + m[0].length)}`;
      gRe.lastIndex = 0;
    }
    mid = nextMid;
  }

  if (lead.length + mid.length <= maxPrefixLen) {
    return `${lead}${mid}${tail}`;
  }

  // 3) Final fallback: keep leading proper head up to `maxPrefixLen` + core trailing noun (NEVER left-chop!)
  const trimmedPrefix = `${lead}${mid}`.slice(0, maxPrefixLen);
  return `${trimmedPrefix}${tail}`;
}

const LEADING_STOP_WORDS_REGEX =
  /^(?:这里|这层|该层|此层|其中|并且|而且|以及|还有|另有|另设|另建|外加|附带|配有|设有|建有|坐落着|矗立着|分布着|包括|包含|拥有|有着|带有|沿着|穿过|但是|但|却|不过|然而|而是|只有|仅有|唯有|城内|城中|城外|全城|一条|一座|一家|一间|一处|一栋|一个|几家|几座|若干|著名|古老|繁华|热闹|隐秘|宏伟|大型|小型|主要|带|的|有|含|是|在|和|与|及|、|，|,|：|:|\s)+/;

function cleanExtractedName(raw: string, maxLen = 14, coreSuffix?: string): string {
  let s = raw.trim();
  // Drop any introductory prefix before a colon (e.g. "王都分三层：底层有冒险者公会")
  const colonIdx = Math.max(s.lastIndexOf('：'), s.lastIndexOf(':'));
  if (colonIdx >= 0 && colonIdx + 1 < s.length) {
    s = s.slice(colonIdx + 1).trim();
  }
  let prev = '';
  while (s !== prev) {
    prev = s;
    s = s.replace(LEADING_STOP_WORDS_REGEX, '').trim();
    // Strip leading directional + topographic prefix AFTER compassHint has been extracted
    const zhDirMatch = DIRECTIONAL_LEADING_PREFIX_ZH_RE.exec(s);
    if (zhDirMatch) {
      const rem = s.slice(zhDirMatch[0].length).trim();
      const suffixOk = !coreSuffix || rem.toLowerCase().includes(coreSuffix.toLowerCase());
      if (rem.length >= 2 && suffixOk && (!coreSuffix || rem.length > coreSuffix.length || /[的地之]/.test(zhDirMatch[0]))) {
        s = rem;
      }
    } else {
      const enDirMatch = DIRECTIONAL_LEADING_PREFIX_EN_RE.exec(s);
      if (enDirMatch) {
        const rem = s.slice(enDirMatch[0].length).trim();
        const suffixOk = !coreSuffix || rem.toLowerCase().includes(coreSuffix.toLowerCase());
        if (rem.length >= 2 && suffixOk) {
          s = rem;
        }
      }
    }
  }
  // Remove leading tier prefixes that might bleed into entity name
  s = s.replace(
    /^(?:底层|中层|顶层|一层|二层|三层|四层|五层|六层|七层|1层|2层|3层|4层|5层|6层|7层|1F|2F|3F|4F|5F|6F|7F|B1|上城|下城|上层|下层|外城层|内城层|王宫层|商业层|地下层|地下暗渠层?)(?:是|为|有|的|中|内|里|上|处)?/i,
    '',
  ).trim();
  s = s.replace(/^[的地得之着了]+/, '').trim();
  if (s.length > maxLen) {
    s = smartTruncateLandmarkName(s, maxLen, coreSuffix);
  }
  return s;
}

function inferSettlementKindFromPrompt(
  text: string,
  fallback?: SettlementKind,
): SettlementKind {
  if (fallback && VALID_SETTLEMENT_KIND_SET.has(fallback)) return fallback;
  const cleaned = stripPeripheralCityReferences(text);
  if (/边陲小镇|边境小镇|贸易小镇|贸易镇|边陲镇|小镇|集镇|市镇|城镇|县城/.test(cleaned) && !/王都|帝都|首都|皇城/.test(cleaned)) {
    return 'town';
  }
  if (/王都|帝都|首都|王城|皇城|京城|圣都/.test(cleaned)) return 'capital';
  if (/港城|海港|港口|商港|船坞|码头/.test(cleaned)) return 'port';
  if (/要塞|堡垒|关隘|军堡|边塞|堡城/.test(cleaned)) return 'fortress';
  if (/空港|浮空港|飞艇港/.test(cleaned) && !/王都|城市|都市/.test(cleaned)) return 'airport';
  if (/村落|村庄|小村|山村|渔村|小渔村/.test(cleaned)) return 'village';
  if (/小镇|城镇|集镇|边陲镇|贸易镇/.test(cleaned)) return 'town';
  return 'city';
}

function inferTitleFromPrompt(
  text: string,
  settlementKind: SettlementKind,
  fallback?: string,
): string {
  if (fallback && fallback.trim().length > 0) return fallback.trim();
  const quotedMatch = /(?:名为|叫做|叫|称为)[「《“"']?([\u4e00-\u9fa5A-Za-z0-9]{2,14})[」》”"']?/.exec(
    text,
  );
  if (quotedMatch?.[1]) {
    return quotedMatch[1];
  }
  if (/蒸汽|赛博|齿轮|叠层|甲板/.test(text)) return '双穹齿轮城';
  if (settlementKind === 'capital') return '星辉王都';
  if (settlementKind === 'port') return '自由风港';
  if (settlementKind === 'fortress') return '铁壁要塞';
  if (settlementKind === 'village') return '青溪村';
  if (settlementKind === 'town') return '微风镇';
  return '星徽城';
}

interface DetectedTierPlan {
  stackMode: CityStackMode;
  tiers: CityTierSpec[];
}

function detectTierPlan(
  text: string,
  preferredStackMode?: CityStackMode,
): DetectedTierPlan {
  // Single-tier default iron rule:
  // Strip ALL negative-guard phrases that frequently appear in single-plane capitals
  // so they NEVER falsely trigger vertical multi-tier stacking.
  const textForVertical = text
    // 1) Horizontal concentric walls / rings ("三层城墙", "三重城郭", "三道城墙", "双层环墙")
    .replace(
      /(?:双|两|二|三|四|五|多|2|3|4|5)\s*(?:层|重|道|环|圈)\s*(?:同心)?\s*(?:城墙|城郭|环墙|外墙|内墙|宫墙|石墙|墙垣|防线|防御|围墙)/g,
      ' ',
    )
    .replace(
      /同心\s*(?:双|两|二|三|四|五|多|2|3|4|5)?\s*(?:重|道|环|圈|层)?\s*(?:城墙|城郭|环墙|外墙|内墙|宫墙|石墙)/g,
      ' ',
    )
    // 2) Building stories ("三层楼", "三层客栈", "高层塔楼", "两层木屋", "五层宝塔")
    .replace(
      /(?:(?:第)?[一二两三四五六七八九十百\d]+|多|高|低)\s*层\s*(?:高?楼阁?|楼房|大楼|楼|客栈|旅店|旅馆|酒馆|酒楼|茶楼|木屋|石屋|屋舍|房屋|建筑|民居|宅邸|宝塔|高塔|塔楼|塔|殿宇|大殿|大厅|商铺|铺面|店铺|仓库|货栈|住宅|公寓|阁楼|回廊|拱桥|桥|钟楼|剧场|书院|馆|堂|府|宫|院)/g,
      ' ',
    )
    // 3) Social classes / strata ("上层贵族", "中层市民", "底层贫民", "下层奴隶")
    .replace(
      /(?:上|中|下|底|高|低)\s*层\s*(?:贵族|王公|皇族|显贵|权贵|阶层|阶级|社会|人士|人群|市民|商人|工匠|平民|贫民|民众|百姓|奴隶|居民|工人|苦力|游民|流浪者|治安|生态|文化|圈子|生活|官僚|精英)/g,
      ' ',
    )
    // 4) Single elevated terrain / steps ("阶梯起伏", "阶梯地形", "阶梯高地", "石阶", "高台")
    .replace(/(?:阶梯(?:状|式)?(?:起伏|地形|地势|高地|台地|广场|步道)?|台地高地|高台|石阶)/g, ' ');

  const CITY_NOUN =
    '(?:城市|都城|王都|帝都|首都|城池|古城|巨都|主城|大城|全城|整座城|城邦|都市|塔城|白城|山城|浮空城|天空城|叠层城|城|都)';

  // Explicit whole-city vertical stacking count detection
  let surfaceCount = 0;
  let hasExplicitCityVerticalSignal = false;

  const parseLayerNum = (tok: string): number => {
    const t = tok.trim();
    if (t === '双') return 2;
    const val = parseChineseNumeral(t);
    if (val !== undefined && val >= 2) return Math.min(7, Math.max(2, Math.round(val)));
    return 0;
  };

  const citySplitPatterns: RegExp[] = [
    new RegExp(
      `${CITY_NOUN}\\s*(?:共|被)?\\s*(?:分|分为|划分|划分为|分成|呈|设|建|由)\\s*(?:成|为)?\\s*([二两双三四五六七2-7])\\s*层`,
      'g',
    ),
    /(?:垂直|立体|浮空|悬空|叠层|阶梯立体|逐层抬升)\s*(?:的)?\s*([二两双三四五六七2-7])\s*层\s*(?:城市|都城|王都|帝都|首都|城池|都市|城邦|巨构|甲板|城层|城|都)/g,
    new RegExp(
      `(?:分|分为|划分|划分为|分成)\\s*([二两双三四五六七2-7])\\s*层\\s*(?:的)?[^。；;!?！？\\r\\n]{0,10}${CITY_NOUN}`,
      'g',
    ),
    /([二两双三四五六七2-7])\s*层\s*(?:垂直|立体|叠层|浮空|悬空|阶梯式?|塔式)\s*(?:城市|都城|王都|帝都|首都|城池|都市|城邦|甲板|城区|城层|城|都)/g,
    /([2-7])\s*-?\s*tier\s*(?:city|capital|citadel|metropolis|deck)/gi,
  ];
  for (const rx of citySplitPatterns) {
    rx.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = rx.exec(textForVertical)) !== null) {
      const n = parseLayerNum(m[1]);
      if (n >= 2) {
        surfaceCount = Math.max(surfaceCount, n);
        hasExplicitCityVerticalSignal = true;
      }
    }
  }

  // Explicit stacked-deck / floating-city vertical phrases
  const hasDeckSignal =
    /(?:浮空|悬空|天空|巨型|垂直|全城|整座城|城市|都城|王都|叠层)[^。；;\r\n]{0,8}(?:上下双层|上下两层|双层甲板|上下层甲板)/.test(
      textForVertical,
    ) ||
    /(?:上下双层|双层|浮空)甲板/.test(textForVertical) ||
    /上城(?:区)?\s*(?:悬于|悬浮于|架于|凌驾于|悬空于)\s*下城(?:区)?\s*之上/.test(
      textForVertical,
    ) ||
    /(?:全城|整座城|城市|都城|王都)\s*(?:分|分为|划分为)\s*(?:上\s*下|上下双)\s*层/.test(
      textForVertical,
    ) ||
    /(?:全城|整座城|城市|都城|王都)\s*(?:分|分为|划分为)\s*上\s*中\s*下\s*(?:三)?\s*层/.test(
      textForVertical,
    ) ||
    /浮空层|双穹|上下层甲板/.test(textForVertical);
  if (hasDeckSignal) {
    hasExplicitCityVerticalSignal = true;
    surfaceCount = Math.max(surfaceCount, /上\s*中\s*下/.test(textForVertical) ? 3 : 2);
  }

  // Explicit whole-city multi-floor clause headers (requires >= 2 distinct floor headers with verb/colon)
  const hasFloor1Header =
    /(?:^|[。；;：:，,\r\n\s])(?:底层|最底层|下层甲板|下城层|1F)\s*(?:是|为|有|设|建|：|:)/i.test(
      textForVertical,
    );
  const hasFloor2Header =
    /(?:^|[。；;：:，,\r\n\s])(?:中层|中间层|2F)\s*(?:是|为|有|设|建|：|:)/i.test(
      textForVertical,
    );
  const hasFloor3Header =
    /(?:^|[。；;：:，,\r\n\s])(?:顶层|最高层|上层甲板|上城层|3F)\s*(?:是|为|有|设|建|：|:)/i.test(
      textForVertical,
    );
  if (hasFloor1Header && (hasFloor2Header || hasFloor3Header)) {
    hasExplicitCityVerticalSignal = true;
    surfaceCount = Math.max(surfaceCount, hasFloor2Header && hasFloor3Header ? 3 : 2);
  }

  // Explicit whole-city underground layer (NEVER trigger on standalone "地下黑市" or "暗渠")
  const explicitUndergroundOnly =
    /\bB1\b/i.test(textForVertical) ||
    /(?:地下层|地底层|地下暗渠层|下水道层|暗渠层|负一层|地下城层)/.test(textForVertical);
  const undergroundClauseWithVerticalCity =
    hasExplicitCityVerticalSignal &&
    /(?:^|[。；;，,\r\n\s])地下\s*(?:有|设|建|分布|包含|是|为)/.test(textForVertical);
  const hasUndergroundTier = explicitUndergroundOnly || undergroundClauseWithVerticalCity;

  const explicitSingle =
    /(?:单层|平铺|一层平铺)/.test(textForVertical) &&
    !hasExplicitCityVerticalSignal &&
    !hasUndergroundTier;

  const hasExplicitMultiPreferred =
    preferredStackMode === 'tiered_citadel' || preferredStackMode === 'stacked_decks';

  let stackMode: CityStackMode;
  if (explicitSingle) {
    stackMode = 'single';
    surfaceCount = 1;
  } else if (hasDeckSignal) {
    stackMode = 'stacked_decks';
    surfaceCount = Math.max(2, surfaceCount);
  } else if (hasExplicitCityVerticalSignal) {
    stackMode =
      preferredStackMode === 'stacked_decks' ? 'stacked_decks' : 'tiered_citadel';
    surfaceCount = Math.max(2, surfaceCount);
  } else if (hasUndergroundTier) {
    stackMode =
      preferredStackMode === 'stacked_decks' ? 'stacked_decks' : 'tiered_citadel';
    surfaceCount = Math.max(1, surfaceCount);
  } else if (hasExplicitMultiPreferred) {
    // Respect explicit user UI toggle to multi-tier
    stackMode = preferredStackMode;
    surfaceCount = stackMode === 'tiered_citadel' ? 3 : 2;
  } else {
    // Iron rule: ordinary single-plane capitals default strictly to 1F 'single'
    stackMode = 'single';
    surfaceCount = 1;
  }

  surfaceCount = Math.min(7, Math.max(1, surfaceCount));

  const tiers: CityTierSpec[] = [];
  if (hasUndergroundTier) {
    tiers.push({
      id: 'floor-b1',
      zIndex: -1,
      label: 'B1 地下暗渠层',
      shortCode: 'B1',
      role: 'underworld',
      radiusRatio: computeDefaultTierRadiusRatio(stackMode, -1, surfaceCount),
      description: '潜藏于地表的暗渠、密道与地下交易网络。',
    });
  }

  for (let z = 0; z < surfaceCount; z += 1) {
    tiers.push({
      id: defaultTierIdForZ(z),
      zIndex: z,
      label: defaultTierLabelForZ(z, surfaceCount, stackMode),
      shortCode: defaultShortCodeForZ(z),
      role: defaultTierRoleForZ(z, surfaceCount, stackMode),
      radiusRatio: computeDefaultTierRadiusRatio(stackMode, z, surfaceCount),
    });
  }

  return { stackMode, tiers };
}

interface ClauseTierMatch {
  tierId: string;
  customLabel?: string;
  consumedPrefixLength: number;
}

function detectClauseTier(
  clause: string,
  tiers: readonly CityTierSpec[],
): ClauseTierMatch | null {
  const surfaceTiers = tiers
    .filter((t) => t.zIndex >= 0)
    .sort((a, b) => a.zIndex - b.zIndex);
  const topSurface = surfaceTiers[surfaceTiers.length - 1] ?? tiers[0];
  const bottomSurface = surfaceTiers[0] ?? tiers[0];
  const midSurface =
    surfaceTiers.length >= 3
      ? surfaceTiers[Math.floor(surfaceTiers.length / 2)]
      : surfaceTiers[Math.min(1, surfaceTiers.length - 1)] ?? bottomSurface;
  const undergroundTier = tiers.find((t) => t.zIndex < 0);

  const byZ = (z: number): CityTierSpec | undefined =>
    tiers.find((t) => t.zIndex === z);

  // Match optional subtitle ONLY when it ends in an explicit floor/deck suffix OR sits before "有/含/设有/建有/："
  const matchHeader = (
    headRx: RegExp,
    target: CityTierSpec,
    includeHeadInDeckTitle = false,
  ): ClauseTierMatch | null => {
    const m = headRx.exec(clause);
    if (!m) return null;
    let consumed = m[0].length;
    let customLabel: string | undefined;

    const rest = clause.slice(consumed);
    // Pattern A: "是/为 <Label ending in 层/甲板/高台/圣台/区/黑市> [，,：: ] (有/含...)?"
    const namedFloorRx =
      /^(?:\s*(?:是|为|-|·)?\s*)([\u4e00-\u9fa5A-Za-z0-9与和]{2,12}(?:层|甲板|高台|圣台|街区))(?:\s*(?:[，,：:]|有|含|设有|建有|分布着|坐落着|包含|包括))+/;
    const namedDeckBeforeHasRx =
      /^([\u4e00-\u9fa5A-Za-z0-9]{2,10})(?:\s*(?:有|含|设有|建有|分布着|坐落着|包含|包括))/;

    const mA = namedFloorRx.exec(rest);
    if (mA) {
      const sub = mA[1].trim();
      if (sub.length >= 2 && !/^(?:有|含|包括|分布|坐落)/.test(sub)) {
        customLabel = sub.startsWith(target.shortCode)
          ? sub
          : `${target.shortCode} ${sub}`;
      }
      consumed += mA[0].length;
    } else if (includeHeadInDeckTitle) {
      const mB = namedDeckBeforeHasRx.exec(rest);
      if (mB && mB[1].trim().length >= 2) {
        const combined = `${m[0].trim()}${mB[1].trim()}`;
        customLabel = `${target.shortCode} ${combined}`;
        consumed += mB[0].length;
      }
    }

    // Also consume immediate separator/verb right after the tier header (e.g. ": ", "：", "有", "设有")
    const afterSub = clause.slice(consumed);
    const sepMatch =
      /^(?:\s*(?:[：:,，\-·]|有|含|设有|建有|分布着|坐落着|包含|包括))+/i.exec(
        afterSub,
      );
    if (sepMatch) {
      consumed += sepMatch[0].length;
    }

    return {
      tierId: target.id,
      ...(customLabel ? { customLabel } : {}),
      consumedPrefixLength: consumed,
    };
  };

  // 1) Underground header
  if (undergroundTier) {
    const uHit = matchHeader(
      /^\s*(?:B1|负一层|地下暗渠层?|地下层|地底层|地下城|下水道层|地下(?=(?:有|含|是|为|设|建|：|:)))/i,
      undergroundTier,
    );
    if (uHit) return uHit;
  }

  // 2) Explicit numbered floors 1..7 (e.g. 3F, 三层, 第三层, 三楼)
  const numHead = /^\s*(?:第)?([一二三四五六七1-7])\s*(?:F|层|楼)/i.exec(clause);
  if (numHead) {
    const floorNum = parseChineseOrArabicCount(numHead[1]);
    const target = byZ(floorNum - 1) ?? topSurface;
    const hit = matchHeader(/^\s*(?:第)?[一二三四五六七1-7]\s*(?:F|层|楼)/i, target);
    if (hit) return hit;
  }

  // 3) Top / Upper deck
  const topHit = matchHeader(
    /^\s*(?:顶层|最高层|上城|上层|王宫层|圣台层)/,
    topSurface,
    /^\s*上城/.test(clause),
  );
  if (topHit) return topHit;

  // 4) Middle tier
  const midHit = matchHeader(/^\s*(?:中层|中间层|商业层|公会层)/, midSurface);
  if (midHit) return midHit;

  // 5) Bottom / Lower deck (require explicit "层" for 外城层 so horizontal "外城有..." binds to ringHint)
  const botHit = matchHeader(
    /^\s*(?:底层|最底层|下城|下层|外城层|平民层)/,
    bottomSurface,
    /^\s*下城/.test(clause),
  );
  if (botHit) return botHit;

  return null;
}

interface ClauseRingMatch {
  ringHint: CityLandmarkRingHint;
  consumedPrefixLength: number;
}

function detectClauseRingHint(clause: string): ClauseRingMatch | null {
  const rules: Array<[RegExp, CityLandmarkRingHint]> = [
    [
      /^\s*(?:外郭城墙?内|外郭城区?|外郭|外城区?|外环)(?=\s*(?:[：:,，]|是|为|有|含|设|建|分布|坐落|包括|包含|内|中|里))/i,
      'outer',
    ],
    [
      /^\s*(?:中郭|中城区?|中环)(?=\s*(?:[：:,，]|是|为|有|含|设|建|分布|坐落|包括|包含|内|中|里))/i,
      'middle',
    ],
    [
      /^\s*(?:内城区?|内环)(?=\s*(?:[：:,，]|是|为|有|含|设|建|分布|坐落|包括|包含|内|中|里))/i,
      'inner',
    ],
    [
      /^\s*(?:宫城区?|皇城区?|王宫区?|内宫|紫禁城)(?=\s*(?:[：:,，]|是|为|有|含|设|建|分布|坐落|包括|包含|内|中|里))/i,
      'palace',
    ],
  ];

  for (const [rx, ringHint] of rules) {
    const m = rx.exec(clause);
    if (!m) continue;
    let consumed = m[0].length;
    const after = clause.slice(consumed);
    const sepMatch =
      /^(?:\s*(?:内|中|里)?\s*(?:[：:,，\-·]|是|为|有|含|设有|建有|分布着|坐落着|包含|包括))+/i.exec(
        after,
      );
    if (sepMatch) {
      consumed += sepMatch[0].length;
    }
    return { ringHint, consumedPrefixLength: consumed };
  }
  return null;
}

function detectWallRingsFromPrompt(
  rawText: string,
  positiveText: string,
  settlementKind: SettlementKind,
): CityWallRingCount | undefined {
  // 1) Check explicit positive ring counts on negation-masked text first
  const explicitPositiveCount =
    /([一二两双三四五六七八九十\d]+)\s*(?:重|道|环|圈|层)\s*(?:同心)?\s*(?:城墙|城郭|环墙|石墙)/.exec(
      positiveText,
    );
  if (explicitPositiveCount) {
    const tok = explicitPositiveCount[1].trim();
    const num = tok === '双' ? 2 : parseChineseNumeral(tok);
    if (num !== undefined && num >= 1) {
      return Math.min(3, Math.max(1, Math.round(num))) as CityWallRingCount;
    }
  }
  if (/triple[\s-]*(?:ring|wall)/i.test(positiveText)) return 3;
  if (/内外双城|double[\s-]*(?:ring|wall)/i.test(positiveText)) return 2;
  if (/单城墙|单重城墙|single[\s-]*wall/i.test(positiveText)) return 1;

  // 2) Explicit unwalled / no-wall declaration on raw text
  if (
    /(?:无|没有|不设|并无|未建|未设|绝无)\s*(?:任何)?\s*城墙|开放式|开放城|敞开式|open\s+city|no\s+walls?|unwalled/i.test(
      rawText,
    )
  ) {
    return 0;
  }

  // 3) Infer ring count from positive named ring bands
  const hasOuterMention = /外城|外郭/.test(positiveText) && !/外城(?:平民)?层/.test(positiveText);
  const hasInnerMention = /内城/.test(positiveText);
  const hasPalaceRingMention = /宫城|皇城|紫禁城/.test(positiveText);

  if (
    /外郭城墙/.test(positiveText) ||
    (hasOuterMention && hasInnerMention && hasPalaceRingMention)
  ) {
    return 3;
  }
  if (
    /内城墙|内外城/.test(positiveText) ||
    (hasOuterMention && (hasInnerMention || hasPalaceRingMention)) ||
    (hasInnerMention && hasPalaceRingMention)
  ) {
    return 2;
  }
  if (/城墙/.test(positiveText)) {
    return 1;
  }
  if (settlementKind === 'village') return 0;
  return undefined;
}

const INLAND_NO_SEA_RE =
  /(?:内陆无海|无海|不临海|不靠海|远离海岸|非沿海|深居内陆|内陆腹地|内陆(?:城市|王都|帝都|首都|城池)|no\s+sea|landlocked)/i;

function detectMorphologyAndSubtypeFromPrompt(
  text: string,

): { morphology?: CityMorphology; morphologySubtype?: CityMorphologySubtype } {

  if (
    /(?:巴黎|豪斯曼|奧斯曼式|凡尔赛|凡爾賽|星形广场|星形廣場|凯旋门|凱旋門|巴洛克|曼萨德|曼薩德|haussmann|baroque|versailles|etoile|boulevard\s+grid)/i.test(
      text,
    )
  ) {
    return { morphology: 'haussmann_baroque' };
  }
  if (
    /(?:江户|江戶|京都|城下町|天守|皇居|町屋|水堀|神社林|镇守之森|鎮守之森|castletown|castle\s*town|\bedo\b|kyoto|machiya)/i.test(
      text,
    )
  ) {
    const subtype: CityMorphologySubtype | undefined = /(?:京都|kyoto|平安京)/i.test(text)
      ? 'kyoto_basin'
      : /(?:江户|江戶|东京|東京|皇居|水堀|\bedo\b|tokyo|spiral)/i.test(text)
        ? 'edo_spiral'
        : undefined;
    return { morphology: 'japanese_castletown', ...(subtype ? { morphologySubtype: subtype } : {}) };
  }
  if (
    /(?:苏联|蘇聯|微区|微區|米克罗拉永|米克羅拉永|板楼|板樓|赫鲁晓夫楼|赫魯曉夫樓|公社新村|现代主义住区|mikrorayon|microdistrict|panelki|khrushchyovka|soviet)/i.test(
      text,
    )
  ) {
    return { morphology: 'soviet_mikrorayon' };
  }
  if (
    /(?:曼哈顿|曼哈頓|摩天大楼|摩天大樓|摩天楼|摩天樓|陆家嘴|陸家嘴|萨凡纳|薩凡納|金融城|\bcbd\b|skyscraper|manhattan|modern[\s_-]*metropolis|savannah)/i.test(
      text,
    )
  ) {
    const subtype: CityMorphologySubtype | undefined = /(?:曼哈顿|曼哈頓|manhattan)/i.test(text)
      ? 'manhattan_cliff'
      : /(?:陆家嘴|陸家嘴|金融城|riverbend|lujiazui)/i.test(text)
        ? 'riverbend_cbd'
        : /(?:萨凡纳|薩凡納|细胞广场|細胞廣場|savannah|cellular)/i.test(text)
          ? 'cellular_squares'
          : undefined;
    return { morphology: 'modern_metropolis', ...(subtype ? { morphologySubtype: subtype } : {}) };
  }
  if (
    /棋盘|长安|唐风|坊市|中轴|对称|纵横大街|仪仗皇城|罗马方城|方城|皇城布局|imperial[\s_-]*grid|grid[\s_-]*city|orthogonal/i.test(
      text,
    )
  ) {
    return { morphology: 'imperial_grid' };
  }
  if (
    /水城|运河网|纵横运河|威尼斯|运河城|水上都市|河道纵横|阿姆斯特丹|荷兰|荷蘭|江南|乌镇|烏鎮|苏州|蘇州|水乡|水鄉|canal[\s_-]*venice|venice|canal\s*city|amsterdam|dutch|jiangnan|wuzhen|suzhou/i.test(
      text,
    )
  ) {
    const subtype: CityMorphologySubtype | undefined = /(?:阿姆斯特丹|荷兰|荷蘭|amsterdam|dutch)/i.test(text)
      ? 'amsterdam_ring'
      : /(?:江南|乌镇|烏鎮|苏州|蘇州|水乡|水鄉|jiangnan|wuzhen|suzhou)/i.test(text)
        ? 'jiangnan_watertown'
        : undefined;
    return { morphology: 'canal_venice', ...(subtype ? { morphologySubtype: subtype } : {}) };
  }
  return {};
}

function detectMorphologyFromPrompt(
  rawText: string,
  positiveText: string,
  settlementKind: SettlementKind,
): CityMorphology | undefined {
  const isInlandNoSea = INLAND_NO_SEA_RE.test(rawText);
  if (
    /棋盘|长安|唐风|坊市|中轴|对称|纵横大街|仪仗皇城|罗马方城|方城|皇城布局|imperial[\s_-]*grid|grid[\s_-]*city|orthogonal/i.test(
      positiveText,
    )
  ) {
    return 'imperial_grid';
  }
  if (/水城|运河网|纵横运河|威尼斯|运河城|水上都市|河道纵横|canal[\s_-]*venice|venice|canal\s*city/i.test(positiveText)) {
    return 'canal_venice';
  }
  if (
    !isInlandNoSea &&
    /弯月海湾|月牙湾|海湾|港都|商港|海港|港湾|港口|良港|港城|crescent[\s_-]*harbor|harbor[\s_-]*city|bay\s*port/i.test(
      positiveText,
    )
  ) {
    return 'crescent_harbor';
  }
  if (/中世纪|有机古城|欧洲古城|medieval|organic/i.test(positiveText)) {
    return 'organic_medieval';
  }
  if (
    /穿城河|穿城大河|大河穿城|河心岛|江心洲|江心岛|双岸|临江大都|河都|绕经|引水渠|水渠|拱桥|river[\s_-]*metropolis|river[\s_-]*city/i.test(
      positiveText,
    )
  ) {
    return 'river_metropolis';
  }
  if (!isInlandNoSea && settlementKind === 'port') return 'crescent_harbor';
  return undefined;
}

function detectWaterFeatureModeFromPrompt(
  rawText: string,
  positiveText: string,
  negatedSpans: readonly string[],
  morphology?: CityMorphology,
): CityWaterFeatureMode | undefined {
  const isInlandNoSea = INLAND_NO_SEA_RE.test(rawText);
  if (/无水|干旱|沙漠城|旱城|无河|no\s*water/i.test(rawText) && !/穿城|大河|引水渠|护城河/.test(positiveText)) {
    return 'none';
  }
  if (/河心岛|江心洲|江心岛|湖心岛|river[\s_-]*island/i.test(positiveText)) {
    return 'river_island';
  }
  if (/纵横运河|运河网|水城|威尼斯|运河交错|canal[\s_-]*network/i.test(positiveText)) {
    return 'canal_network';
  }
  if (
    !isInlandNoSea &&
    /弯月海湾|月牙湾|海湾|临海|海港|港湾|港都|商港|港口|港城|coastal|harbor|bay/i.test(positiveText)
  ) {
    return 'coastal_harbor';
  }
  if (
    /穿城大河|穿城河|大河穿城|跨河|河流穿过|绕经|引水渠|水渠|运河|拱桥|石桥|大河|江河|河流|aqueduct|canal|through[\s_-]*river|river/i.test(
      positiveText,
    )
  ) {
    return 'through_river';
  }
  if (/护城河|城壕|壕沟|moat/i.test(positiveText)) {
    return 'moat_ring';
  }
  if (/码头|船坞|dock/i.test(positiveText)) {
    return !isInlandNoSea && morphology === 'crescent_harbor'
      ? 'coastal_harbor'
      : 'through_river';
  }
  if (!isInlandNoSea && morphology === 'crescent_harbor') return 'coastal_harbor';
  if (morphology === 'canal_venice') return 'canal_network';
  if (morphology === 'river_metropolis') return 'through_river';
  const hasNegatedWater = negatedSpans.some((sp) =>
    /(?:运河|河流|大河|河道|水系|水渠|护城河|海港|码头|river|canal|harbor|water)/i.test(sp),
  );
  if (isInlandNoSea || hasNegatedWater) return 'none';
  return undefined;
}

function splitTextOutsideParens(raw: string): string[] {
  const out: string[] = [];
  let buf = '';
  let depth = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '(' || ch === '（' || ch === '[' || ch === '【') {
      depth += 1;
      buf += ch;
    } else if (ch === ')' || ch === '）' || ch === ']' || ch === '】') {
      depth = Math.max(0, depth - 1);
      buf += ch;
    } else if (depth === 0 && (ch === '、' || ch === '，' || ch === ',' || ch === '；' || ch === ';')) {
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
}

function extractDistrictsFromPrompt(rawPrompt: string): {
  districts: string[];
  districtZones: Record<string, CityUrbanZoneArchetype>;
} {
  const out: string[] = [];
  const districtZones: Record<string, CityUrbanZoneArchetype> = {};
  const seen = new Set<string>();
  const push = (raw: string, extraContext?: string) => {
    const parenMatches = raw.match(/[（(]([^()（）]{1,120})[）)]/g) ?? [];
    const parenDesc = parenMatches.map((p) => p.slice(1, -1).trim()).join(' ');
    const cleaned = raw
      .replace(/^(?:\d+\s*[.、)）]\s*|[一二三四五六七八九十]+\s*[、.．]\s*|[①②③④⑤⑥⑦⑧⑨⑩]\s*)/, '')
      .replace(/[（(][^()（）]{0,120}[）)]/g, '')
      .replace(/[[【\]]/g, '')
      .replace(/\*\*/g, '')
      .replace(/^[「『“"'`\s]+|[」』”"'`。\s：:]+$/g, '')
      .trim();
    if (cleaned.length < 2 || cleaned.length > 16) return;
    if (/^(?:总览|概览|简介|说明|地理与水利|核心地标|特殊地点|主要建筑|街道举例|交通|气候)$/.test(cleaned)) {
      return;
    }
    const key = cleaned.toLowerCase();
    const combinedDesc = [parenDesc, extraContext ?? ''].filter(Boolean).join(' ');
    const inferred = inferUrbanZoneArchetype(cleaned, combinedDesc);
    if (seen.has(key)) {
      if (districtZones[cleaned] === 'residential_middle' && inferred !== 'residential_middle') {
        districtZones[cleaned] = inferred;
      }
      return;
    }
    seen.add(key);
    out.push(cleaned);
    districtZones[cleaned] = inferred;
  };

  const DISTRICT_CONJUNCTION_LEFT_SUFFIX_RE =
    /(?:区|坊|环|苑|邸|港|园|带|厢|城|市|窟|坞|岛|台|关|湾|郭|户|栈|里)$/;
  const splitDistrictConjunctions = (part: string): string[] => {
    const pieces: string[] = [];
    let buf = '';
    let depth = 0;
    for (let i = 0; i < part.length; i += 1) {
      const ch = part[i];
      if (ch === '(' || ch === '（' || ch === '[' || ch === '【' || ch === '「' || ch === '『') {
        depth += 1;
        buf += ch;
        continue;
      }
      if (ch === ')' || ch === '）' || ch === ']' || ch === '】' || ch === '」' || ch === '』') {
        depth = Math.max(0, depth - 1);
        buf += ch;
        continue;
      }
      if (depth === 0) {
        const isYiji = ch === '以' && part[i + 1] === '及';
        const isHeYu = ch === '和' || ch === '与';
        if (isYiji || isHeYu) {
          const leftClean = buf
            .replace(/[（(][^()（）]{0,120}[）)]/g, '')
            .replace(/[[【\]】「『」』“”"'`\s]/g, '')
            .trim();
          const conjLen = isYiji ? 2 : 1;
          const rightClean = part
            .slice(i + conjLen)
            .replace(/[（(][^()（）]{0,120}[）)]/g, '')
            .replace(/[[【\]】「『」』“”"'`\s]/g, '')
            .trim();
          if (
            leftClean.length >= 2 &&
            rightClean.length >= 2 &&
            (isYiji || DISTRICT_CONJUNCTION_LEFT_SUFFIX_RE.test(leftClean))
          ) {
            const piece = buf.trim();
            if (piece) pieces.push(piece);
            buf = '';
            if (isYiji) i += 1;
            continue;
          }
        }
      }
      buf += ch;
    }
    const tail = buf.trim();
    if (tail) pieces.push(tail);
    return pieces;
  };

  // 1. Explicit `城区有：...` / `主要街区与环带：...` / `城区：...` / `分设XX区、YY坊与ZZ窟`
  const listFieldRe =
    /(?:(?:城区有|主要城区|主要街区与环带|主要街区|行政区|街区|分区|城区)\s*[:：]|(?:分设|划分为))\s*([^。\r\n]+)/g;
  let m: RegExpExecArray | null;
  while ((m = listFieldRe.exec(rawPrompt)) !== null) {
    for (const part of splitTextOutsideParens(m[1])) {
      for (const sub of splitDistrictConjunctions(part)) {
        push(sub);
      }
    }
  }

  // 2. Numbered/bracketed district headings: `1. 【XX区（...）】`, `【2. XX区】`, `一、XX区`, `### XX区`
  const lines = rawPrompt.split(/\r?\n/);
  for (let li = 0; li < lines.length; li += 1) {
    const line = lines[li].trim();
    const hm =
      /^(?:[-*•·]\s*)?(?:\d+\s*[.、)）]\s*|[①②③④⑤⑥⑦⑧⑨⑩]\s*)?[[【]\s*([^\]】]{2,80}?)\s*[\]】]\s*[:：\-—]?\s*(.*)$/.exec(
        line,
      ) ??
      /^(?:[一二三四五六七八九十]{1,2}\s*[、.．]\s*)([^:：。]{2,64}(?:区|环|坊|园|苑|邸|港|关|厢|湾|岛|台|城|带|窟))\s*[:：]?\s*(.*)$/.exec(
        line,
      ) ??
      /^#{2,6}\s*(?:\d+[.、)）]\s*)?([^#]{2,64}(?:区|环|坊|园|苑|邸|港|关|厢|湾|岛|台|城|带|窟))\s*(.*)$/.exec(
        line,
      );
    if (hm?.[1]) {
      const nextLine = li + 1 < lines.length ? lines[li + 1].trim().slice(0, 120) : '';
      push(hm[1], `${hm[2] ?? ''} ${nextLine}`);
    }
  }

  const sliced = out.slice(0, 32);
  const trimmedZones: Record<string, CityUrbanZoneArchetype> = {};
  for (const d of sliced) {
    trimmedZones[d] = districtZones[d] ?? inferUrbanZoneArchetype(d);
  }
  return { districts: sliced, districtZones: trimmedZones };
}

function detectCityScaleFromPrompt(
  positiveText: string,
  settlementKind: SettlementKind,
): CityScaleTier | undefined {
  const targetText = stripPeripheralCityReferences(positiveText);

  // 1) Explicit population takes highest priority
  const pop = extractPopulationCount(targetText);
  if (pop !== undefined) {
    if (pop >= 150_000) return 'megacity';
    if (pop >= 15_000) return 'grand_city';
    return 'town';
  }

  // 2) Explicit settlement-kind head nouns describing the target settlement
  const hasMegacityHead =
    /巨都|巨型大都|巨型都市|大帝都|帝都|超级都市|巨城|超大城|大都市|megacity/i.test(
      targetText,
    );
  const hasSmallHead =
    /边陲小镇|边境小镇|贸易小镇|贸易镇|小渔村|渔村|山村|小镇|小城|村镇|边陲镇|集镇|市镇|县城|村庄|村落|small\s*town|frontier\s*town|town|village/i.test(
      targetText,
    );

  if (hasSmallHead && !hasMegacityHead) {
    return 'town';
  }
  if (hasMegacityHead) {
    return 'megacity';
  }
  if (/大城|王都|大都|重镇|港都|都城|皇城|grand[\s_-]*city/i.test(targetText)) {
    return 'grand_city';
  }
  if (settlementKind === 'village' || settlementKind === 'town') return 'town';
  return undefined;
}

function detectProsperityFromPrompt(
  text: string,
  cityScale?: CityScaleTier,
  settlementKind?: SettlementKind,
): CityProsperityTier | undefined {
  if (
    /寸土寸金|百万人口|极度繁华|人烟稠密|鳞次栉比|熙熙攘攘|摩肩接踵|大帝都|巨都|metropolis|packed|ultra[\s-]*dense/i.test(
      text,
    )
  ) {
    return 'metropolis';
  }
  if (/清幽|宁静|寂静|稀落|冷清|偏僻|幽静|稀疏|quiet|sparse|peaceful/i.test(text)) {
    return 'quiet';
  }
  if (/繁华|热闹|兴盛|兴旺|商贾云集|bustling|busy|lively/i.test(text)) {
    return 'bustling';
  }
  if (cityScale === 'megacity') return 'metropolis';
  if (settlementKind === 'village') return 'quiet';
  return undefined;
}

function splitPromptIntoTierClauses(text: string): string[] {
  const majorSegments = text
    .split(/[。；;！？!?\r\n]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  const tierTransitionRegex =
    /(?=[，,：:]\s*(?:底层|中层|顶层|一层|二层|三层|四层|五层|六层|七层|1层|2层|3层|4层|5层|6层|7层|1F|2F|3F|4F|5F|6F|7F|B1|上城|下城|上层|下层|地下层|地下暗渠|地下城|地下(?:有|是|为|设|建)|(?:外郭城?|外城区?|中郭|中城区?|内城区?|宫城区?|皇城区?|紫禁城)(?=\s*(?:[：:,，]|是|为|有|含|设|建|分布|坐落|包括|包含|内|中|里))))/gi;

  const out: string[] = [];
  for (const seg of majorSegments) {
    const parts = seg
      .split(tierTransitionRegex)
      .map((p) => p.replace(/^[，,：:\s]+/, '').trim())
      .filter((p) => p.length > 0);
    out.push(...parts);
  }
  return out;
}

function defaultTierIdForCategoryWhenUnspecified(
  category: CityLandmarkCategory,
  tiers: readonly CityTierSpec[],
  stackMode: CityStackMode,
): string {
  const surfaceTiers = tiers.filter((t) => t.zIndex >= 0).sort((a, b) => a.zIndex - b.zIndex);
  const bottom = surfaceTiers[0] ?? tiers[0];
  const top = surfaceTiers[surfaceTiers.length - 1] ?? bottom;
  const mid =
    surfaceTiers.length >= 3
      ? surfaceTiers[Math.floor(surfaceTiers.length / 2)]
      : top;
  const underworld = tiers.find((t) => t.zIndex < 0);

  if (stackMode === 'single' || tiers.length <= 1) {
    return bottom.id;
  }
  if (category === 'black_market') {
    return underworld?.id ?? bottom.id;
  }
  if (category === 'palace' || category === 'cathedral' || category === 'library') {
    return top.id;
  }
  if (category === 'academy' || category === 'alchemy_guild' || category === 'market') {
    return mid.id;
  }
  return bottom.id;
}

const LINEAR_WONDER_SUFFIX_RE =
  /(?:拱桥|大桥|长桥|天桥|虹桥|浮桥|栈桥|高架桥|栈道|天廊|空中长廊|长廊|回廊|运河|水渠|奇观大道|大道|御道|大街|长街|大路)$/;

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

function cleanStreetEndpointName(raw: string): string | undefined {
  const s = raw
    .trim()
    .replace(/^[「『“"'`《【[\s]+/, '')
    .replace(/^(?:横跨|跨过|穿过|位于|坐落于|紧邻|毗邻|从|自|由|将|把|北起|南起|东起|西起)+/, '')
    .replace(/[，,。；;！？!?（(【[].*$/, '')
    .replace(/的(?:魔法奇观|宏伟建筑|宏伟通道|古老石桥|石砌大桥|交通枢纽|重要通道|奇观|桥梁|大道|建筑|区域|一带|地区|两侧|两岸).*$/, '')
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
    /(?:连接|连通|衔接|沟通|贯通)\s*([^与和及至到，,。；;\r\n]{2,20}?)\s*(?:与|和|及|至|到)\s*([^，,。；;！？!?\r\n）)]{2,24})/,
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

function inferStreetKindFromName(
  name: string,
): NonNullable<CityNamedStreetSpec['kind']> {
  if (/铁道|轨道|铁路|轻轨/.test(name)) return 'rail';
  if (/暗巷|巷|弄|胡同/.test(name)) return 'alley';
  if (/小路|土路|林道|乡道/.test(name)) return 'dirt_path';
  if (
    LINEAR_WONDER_SUFFIX_RE.test(name) &&
    /(?:拱桥|大桥|长桥|天桥|虹桥|浮桥|栈桥|高架桥|空中长廊|天廊|奇观大道|大道|御道|大街|长街|大路)$/.test(
      name,
    )
  ) {
    return 'arterial';
  }
  if (/大道|大街|主街|礼仪|通衢|长街|御道/.test(name)) return 'arterial';
  return 'street';
}

const STREET_NAME_PATTERN =
  /([\u4e00-\u9fa5A-Za-z0-9]{1,18}(?:空中长廊|奇观大道|商业大道|商业街|酒馆街|高架桥|拱桥|大桥|长桥|天桥|虹桥|浮桥|栈桥|栈道|天廊|长廊|回廊|运河|水渠|大道|御道|大街|主街|商街|长街|大路|暗巷|走廊|街|巷|广场|码头))/g;

/* -------------------------------------------------------------------------- */
/* 4. Public Parser: parseCityBlueprintPrompt                                 */
/* -------------------------------------------------------------------------- */

export interface ParseCityBlueprintOptions {
  title?: string;
  settlementKind?: SettlementKind;
  preferredStackMode?: CityStackMode;
}

/**
 * Pure local zero-cost natural language parser that turns a Chinese/English city wish
 * into a structured, normalized `CityBlueprintSpec` with tiers, expanded landmarks,
 * and named landmark streets. Never throws.
 */
export function parseCityBlueprintPrompt(
  promptText: string,
  options?: ParseCityBlueprintOptions,
): CityBlueprintSpec {
  const rawPrompt = typeof promptText === 'string' ? promptText.trim() : '';
  const { positiveText, negatedSpans } = maskNegatedClauses(rawPrompt);

  // Track explicitly negated landmark categories so fallback starter landmarks never inject them
  const negatedCategories = new Set<CityLandmarkCategory>();
  for (const span of negatedSpans) {
    const lowerSpan = span.toLowerCase();
    for (const rule of LANDMARK_KEYWORD_RULES) {
      if (rule.keywords.some((kw) => lowerSpan.includes(kw.toLowerCase()))) {
        negatedCategories.add(rule.category);
      }
    }
  }

  const settlementKind = inferSettlementKindFromPrompt(
    positiveText,
    options?.settlementKind,
  );
  const title = inferTitleFromPrompt(positiveText, settlementKind, options?.title);

  const plan = detectTierPlan(positiveText, options?.preferredStackMode);
  const tiers: CityTierSpec[] = plan.tiers.map((t) => ({ ...t }));
  const tierMap = new Map<string, CityTierSpec>(tiers.map((t) => [t.id, t]));

  const design = detectMorphologyAndSubtypeFromPrompt(positiveText);
  const detectedMorphology = design.morphology ?? detectMorphologyFromPrompt(
    rawPrompt,
    positiveText,
    settlementKind,
  );
  const detectedWallRings = detectWallRingsFromPrompt(
    rawPrompt,
    positiveText,
    settlementKind,
  );
  const detectedWaterMode = detectWaterFeatureModeFromPrompt(
    rawPrompt,
    positiveText,
    negatedSpans,
    detectedMorphology,
  );
  const detectedCityScale = detectCityScaleFromPrompt(positiveText, settlementKind);
  const detectedProsperity = detectProsperityFromPrompt(
    positiveText,
    detectedCityScale,
    settlementKind,
  );
  const extractedDistrictInfo = extractDistrictsFromPrompt(positiveText);
  const extractedDistricts = extractedDistrictInfo.districts;
  const extractedDistrictZones = extractedDistrictInfo.districtZones;

  const landmarks: CityLandmarkSpec[] = [];
  const namedStreets: CityNamedStreetSpec[] = [];
  const usedLandmarkNames = new Set<string>();
  const usedStreetKeys = new Set<string>();
  let lmSeq = 1;
  let stSeq = 1;

  const CUSTOM_EXPANSION_PREFIXES = [
    '星曜',
    '白石',
    '苍穹',
    '银月',
    '翡翠',
    '金穗',
    '晨曦',
    '暮鼓',
    '风吟',
    '青铜',
    '赤焰',
    '寒霜',
  ];

  const pickDistinctPoolName = (
    category: CityLandmarkCategory,
    preferredFirst?: string,
    customKeyword?: string,
  ): string => {
    if (preferredFirst && !usedLandmarkNames.has(preferredFirst)) {
      usedLandmarkNames.add(preferredFirst);
      return preferredFirst;
    }
    if (category === 'custom' && customKeyword && customKeyword.length >= 2) {
      for (const prefix of CUSTOM_EXPANSION_PREFIXES) {
        const candidate = `${prefix}${customKeyword}`;
        if (!usedLandmarkNames.has(candidate)) {
          usedLandmarkNames.add(candidate);
          return candidate;
        }
      }
    }
    const pool = EXPANSION_NAME_POOLS[category];
    for (const candidate of pool) {
      if (!usedLandmarkNames.has(candidate)) {
        usedLandmarkNames.add(candidate);
        return candidate;
      }
    }
    const base =
      customKeyword ||
      preferredFirst ||
      CITY_LANDMARK_CATEGORY_META[category].labelZh.split('/')[0];
    let idx = 2;
    while (usedLandmarkNames.has(`${base}${idx}号`)) {
      idx += 1;
    }
    const fallbackName = `${base}${idx}号`;
    usedLandmarkNames.add(fallbackName);
    return fallbackName;
  };

  const clauses = splitPromptIntoTierClauses(positiveText);
  let activeTierId: string | null = null;
  let activeRingHint: CityLandmarkRingHint | undefined;

  for (const clause of clauses) {
    const tierHit = detectClauseTier(clause, tiers);
    let bodyText = clause.trim();
    if (tierHit) {
      activeTierId = tierHit.tierId;
      activeRingHint = undefined;
      if (tierHit.customLabel) {
        const t = tierMap.get(tierHit.tierId);
        if (t) {
          t.label = tierHit.customLabel;
        }
      }
      bodyText = clause.slice(tierHit.consumedPrefixLength).trim();
    }

    const ringHit = detectClauseRingHint(bodyText);
    if (ringHit) {
      activeRingHint = ringHit.ringHint;
      bodyText = bodyText.slice(ringHit.consumedPrefixLength).trim();
    }

    let clauseCompassHint: CityCompassHint | undefined;
    const compassHeaderHit = detectClauseCompassHeader(bodyText);
    if (compassHeaderHit) {
      clauseCompassHint = compassHeaderHit.compassHint;
      bodyText = bodyText.slice(compassHeaderHit.consumedPrefixLength).trim();
    }

    if (bodyText.length === 0) continue;

    // Split body into item phrases separated by enumeration punctuation
    const itemTokens = bodyText
      .split(/[、，,]|(?:以及|还有|外加|和|与|及)/)
      .map((t) => t.trim())
      .filter((t) => t.length > 0);

    for (const rawToken of itemTokens) {
      // Skip pure introductory city-description clauses (e.g. "一座分三层的阶梯奇幻王都", "边陲贸易镇")
      if (
        !/(?:有|含|设有|建有|包括|包含|带)/.test(rawToken) &&
        /(?:王都|都市|城邦|城市|港城|海港城|塔城|白城|堡城|山城|叠层城|小镇|贸易镇|边陲镇|集镇|市镇|城镇|村庄|村落|渔村)$/.test(
          rawToken,
        )
      ) {
        continue;
      }

      // Extract directional compass hint BEFORE cleaning strips directional prefixes.
      // Never let an interior institutional "中央" ('center') override an explicit clause-level cardinal header (e.g. "城北矗立着...中央...").
      const rawTokenCompass = extractCompassHint(rawToken);
      const tokenCompassHint =
        rawTokenCompass &&
        !(rawTokenCompass === 'center' && clauseCompassHint && clauseCompassHint !== 'center')
          ? rawTokenCompass
          : clauseCompassHint;

      // 1) Check if this token is primarily a named street (e.g. "老酒馆街", "白银商业大道", "东门外的百炼铁匠街")
      const isHarborDockOnly =
        /码头$/.test(rawToken) && !/(?:大道|大街|主街|商街|长街|街|巷|走廊)$/.test(rawToken);

      let matchedAsStreet = false;
      if (!isHarborDockOnly) {
        STREET_NAME_PATTERN.lastIndex = 0;
        let streetMatch: RegExpExecArray | null;
        while ((streetMatch = STREET_NAME_PATTERN.exec(rawToken)) !== null) {
          const streetTokenCompass = extractCompassHint(streetMatch[1]) ?? tokenCompassHint;
          const strippedStreet = streetMatch[1].replace(
            /^[零〇一二两俩三四五六七八九十百千万\d,]+\s*(?:条|座|道)\s*/,
            '',
          );
          const candidateStreet = cleanExtractedName(strippedStreet, 16);
          if (candidateStreet.length < 2) continue;
          // Skip generic bare suffix words
          if (
            /^(?:街|巷|大道|大街|长街|大路|御道|广场|码头|走廊|长廊|回廊|天廊|拱桥|大桥|长桥|天桥|虹桥|浮桥|栈桥|高架桥|栈道|运河|水渠)$/.test(
              candidateStreet,
            )
          ) {
            continue;
          }
          const streetTierId =
            activeTierId ??
            (tiers.find((t) => t.zIndex === 0)?.id ?? tiers[0].id);
          const stStyle = inferMonumentalStreetStyleFromName(candidateStreet);
          const stWidthMeters = inferStreetWidthMetersFromStyle(candidateStreet, stStyle);
          const stKind = inferStreetKindFromName(candidateStreet);
          // Look up endpoint clues in the surrounding sentence so splitting on "与" never loses "连接A与B"
          const localCtxIdx = positiveText.indexOf(candidateStreet);
          const localCtx =
            localCtxIdx >= 0
              ? positiveText.slice(localCtxIdx, localCtxIdx + candidateStreet.length + 72).split(/[。；;\r\n]/)[0] ?? ''
              : clause;
          const endpoints = extractStreetEndpointsFromText(localCtx);
          const compassPrefix = streetTokenCompass
            ? `位于${COMPASS_LABEL_ZH[streetTokenCompass]}，`
            : '';
          const key = `${streetTierId}::${candidateStreet}`;
          if (!usedStreetKeys.has(key)) {
            usedStreetKeys.add(key);
            namedStreets.push({
              id: `nst_${stSeq++}`,
              name: candidateStreet,
              tierId: streetTierId,
              kind: stKind,
              ...(stStyle !== 'normal' ? { style: stStyle } : {}),
              ...(endpoints.connectsFrom ? { connectsFrom: endpoints.connectsFrom } : {}),
              ...(endpoints.connectsTo ? { connectsTo: endpoints.connectsTo } : {}),
              ...(stWidthMeters !== undefined ? { widthMeters: stWidthMeters } : {}),
              summary:
                stStyle === 'monumental_bridge'
                  ? `${compassPrefix}${candidateStreet}，横跨城内水道的标志性宏伟石桥。`
                  : stStyle === 'viaduct'
                    ? `${compassPrefix}${candidateStreet}，连通高低片区的架空奇观长廊。`
                    : stStyle === 'grand_avenue'
                      ? `${compassPrefix}${candidateStreet}，宽阔庄重的城内仪仗大道。`
                      : `${compassPrefix}${candidateStreet}，城内人流如织的标志性街道。`,
            });
          } else if (endpoints.connectsFrom || endpoints.connectsTo) {
            const existing = namedStreets.find(
              (s) => s.tierId === streetTierId && s.name === candidateStreet,
            );
            if (existing) {
              if (!existing.connectsFrom && endpoints.connectsFrom) {
                existing.connectsFrom = endpoints.connectsFrom;
              }
              if (!existing.connectsTo && endpoints.connectsTo) {
                existing.connectsTo = endpoints.connectsTo;
              }
            }
          }
          // If the token is a street/linear wonder, don't also create a building landmark
          if (
            LINEAR_WONDER_SUFFIX_RE.test(candidateStreet) ||
            (rawToken.endsWith(streetMatch[1]) &&
              !/[一二两三四五六七八九十百千万\d]+\s*(?:家|座|间|栋|所|个)/.test(rawToken))
          ) {
            matchedAsStreet = true;
          }
        }
      }

      if (matchedAsStreet) {
        continue;
      }

      // 2) Match landmark category & optional compound quantity prefix ("十二家旅店", "三座酒馆", "3家旅店")
      // Prefer end-anchored head nouns so e.g. "帝国皇家炼金术师协会中央秘银大图书馆" resolves to `library`
      let bestRule: {
        category: CityLandmarkCategory;
        keyword: string;
        matchIdx: number;
        endAnchored: boolean;
      } | null = null;

      const lowerToken = rawToken.toLowerCase();
      const trimmedLowerLen = lowerToken.replace(/[。！？!?）)」』”"'`\s]+$/, '').length;
      for (const rule of LANDMARK_KEYWORD_RULES) {
        for (const kw of rule.keywords) {
          const kwLower = kw.toLowerCase();
          const idx = lowerToken.lastIndexOf(kwLower);
          if (idx >= 0) {
            const endAnchored = idx + kwLower.length === trimmedLowerLen;
            if (
              !bestRule ||
              (endAnchored && !bestRule.endAnchored) ||
              (endAnchored === bestRule.endAnchored &&
                (kw.length > bestRule.keyword.length ||
                  (kw.length === bestRule.keyword.length && idx > bestRule.matchIdx)))
            ) {
              bestRule = {
                category: rule.category,
                keyword: kw,
                matchIdx: idx,
                endAnchored,
              };
            }
          }
        }
      }

      if (!bestRule) continue;

      // Detect compound Chinese or Arabic quantity modifier preceding the keyword
      const prefixText = rawToken.slice(0, bestRule.matchIdx);
      const qtyMatch =
        /([零〇一二两俩三四五六七八九十百千万\d,]+)\s*(?:家|座|间|处|栋|所|个|片)?\s*$/.exec(
          prefixText,
        );
      const count = qtyMatch ? parseChineseOrArabicCount(qtyMatch[1]) : 1;

      const targetTierId =
        activeTierId ??
        defaultTierIdForCategoryWhenUnspecified(
          bestRule.category,
          tiers,
          plan.stackMode,
        );
      const meta = CITY_LANDMARK_CATEGORY_META[bestRule.category];

      if (count > 1) {
        for (let k = 0; k < count; k += 1) {
          const expandedName = pickDistinctPoolName(
            bestRule.category,
            undefined,
            bestRule.category === 'custom' ? bestRule.keyword : undefined,
          );
          landmarks.push({
            id: `lm_${lmSeq++}`,
            name: expandedName,
            category: bestRule.category,
            tierId: targetTierId,
            size: meta.defaultSize,
            districtHint: meta.defaultDistrict,
            ...(activeRingHint ? { ringHint: activeRingHint } : {}),
            ...(tokenCompassHint ? { compassHint: tokenCompassHint } : {}),
            summary: meta.defaultSummary,
          });
        }
      } else {
        // Keep the user's bespoke custom name (smart-truncated without left-chopping proper heads)
        const rawCandidate = cleanExtractedName(
          rawToken.slice(0, bestRule.matchIdx + bestRule.keyword.length),
          14,
          bestRule.keyword,
        );
        const preferredName =
          rawCandidate.length >= bestRule.keyword.length
            ? rawCandidate
            : bestRule.keyword;
        const finalName = pickDistinctPoolName(bestRule.category, preferredName);
        landmarks.push({
          id: `lm_${lmSeq++}`,
          name: finalName,
          category: bestRule.category,
          tierId: targetTierId,
          size: meta.defaultSize,
          districtHint: meta.defaultDistrict,
          ...(activeRingHint ? { ringHint: activeRingHint } : {}),
          ...(tokenCompassHint ? { compassHint: tokenCompassHint } : {}),
          summary: meta.defaultSummary,
        });
      }
    }
  }

  // If the user gave a very short/vague prompt with zero recognized landmarks, populate sensible starter landmarks
  // while strictly respecting any explicitly negated landmark categories!
  if (landmarks.length === 0) {
    const groundTierId = tiers.find((t) => t.zIndex === 0)?.id ?? tiers[0].id;
    const topTierId =
      [...tiers].sort((a, b) => b.zIndex - a.zIndex)[0]?.id ?? groundTierId;
    const midTierId =
      tiers.find((t) => t.zIndex === 1)?.id ?? groundTierId;

    const pushStarterDefaults = (
      defaults: ReadonlyArray<[string, CityLandmarkCategory, string]>,
    ) => {
      for (const [name, cat, tid] of defaults) {
        if (negatedCategories.has(cat)) continue;
        const m = CITY_LANDMARK_CATEGORY_META[cat];
        landmarks.push({
          id: `lm_${lmSeq++}`,
          name,
          category: cat,
          tierId: tid,
          size: m.defaultSize,
          districtHint: m.defaultDistrict,
          summary: m.defaultSummary,
        });
      }
    };

    if (plan.stackMode === 'tiered_citadel' && tiers.length >= 3) {
      pushStarterDefaults([
        ['冒险者公会', 'adventurer_guild', groundTierId],
        ['金穗旅店', 'inn', groundTierId],
        ['炼金术师公会', 'alchemy_guild', midTierId],
        ['黄金商会', 'market', midTierId],
        ['星辉王宫', 'palace', topTierId],
        ['皇家圣殿', 'cathedral', topTierId],
      ]);
    } else if (plan.stackMode === 'stacked_decks' && tiers.length >= 2) {
      pushStarterDefaults([
        ['齿轮工坊', 'smith', groundTierId],
        ['地下黑市', 'black_market', groundTierId],
        ['暗巷酒馆', 'tavern', groundTierId],
        ['大议会厅', 'palace', topTierId],
        ['蒸汽学院', 'academy', topTierId],
        ['中央空港', 'station', topTierId],
      ]);
    } else {
      pushStarterDefaults(
        settlementKind === 'port'
          ? [
              ['海港码头', 'harbor', groundTierId],
              ['商会集市', 'market', groundTierId],
              ['冒险者公会', 'adventurer_guild', groundTierId],
              ['金穗旅店', 'inn', groundTierId],
            ]
          : [
              ['冒险者公会', 'adventurer_guild', groundTierId],
              ['商会集市', 'market', groundTierId],
              ['金穗旅店', 'inn', groundTierId],
              ['铜杯酒馆', 'tavern', groundTierId],
            ],
      );
    }
  }

  return normalizeCityBlueprintSpec(
    {
      title,
      settlementKind,
      stackMode: plan.stackMode,
      ...(/(?:浮空|悬空|漂浮|空中|天空)(?:的)?(?:大|巨)?(?:群?岛|都?市|城)/u.test(rawPrompt)
        ? { cityModel:'floating',sky:{ruined:/遗迹|废弃|废墟/u.test(rawPrompt)} }
        : /(?:现代|近未来|当代)(?:化|的)?(?:大|港口)?(?:都?市|城|街区)/u.test(rawPrompt) ? {cityModel:'modern'} : {}),
      ...(design.morphologySubtype ? {morphologySubtype:design.morphologySubtype} : {}),
      ...(detectedMorphology !== undefined ? { morphology: detectedMorphology } : {}),
      ...(detectedWallRings !== undefined ? { wallRings: detectedWallRings } : {}),
      ...(detectedWaterMode !== undefined ? { waterFeatureMode: detectedWaterMode } : {}),
      ...(detectedCityScale !== undefined ? { cityScale: detectedCityScale } : {}),
      ...(detectedProsperity !== undefined ? { prosperity: detectedProsperity } : {}),
      tiers,
      landmarks,
      namedStreets,
      ...(extractedDistricts.length > 0 ? { districts: extractedDistricts } : {}),
      ...(Object.keys(extractedDistrictZones).length > 0 ? { districtZones: extractedDistrictZones } : {}),
      ...(rawPrompt.length > 0 ? { rawPrompt } : {}),
    },
    { title, settlementKind },
  );
}

/* -------------------------------------------------------------------------- */
/* 5. Defensive Normalizer: normalizeCityBlueprintSpec                        */
/* -------------------------------------------------------------------------- */

export interface NormalizeCityBlueprintFallback {
  title?: string;
  settlementKind?: SettlementKind;
}

/**
 * Sanitizes and normalizes any arbitrary local or AI-returned JSON into a safe,
 * contract-compliant `CityBlueprintSpec`:
 * - Strips prototype-pollution keys
 * - Guarantees >= 1 valid tier with unique IDs & integer zIndex
 * - Clamps unknown landmark categories safely to `'custom'`
 * - Repairs dangling `tierId` references on landmarks & namedStreets
 * - Guarantees unique IDs, valid sizes, district hints, and readable summaries
 * - NEVER throws
 */
export function normalizeCityBlueprintSpec(
  raw: unknown,
  fallback?: NormalizeCityBlueprintFallback,
): CityBlueprintSpec {
  const safeRaw = stripUnsafeKeys(raw);
  const rec = isRecord(safeRaw) ? safeRaw : {};

  const rawTitle =
    typeof rec.title === 'string' && rec.title.trim().length > 0
      ? rec.title.trim().slice(0, 80)
      : fallback?.title?.trim() || undefined;

  const rawSettlementKind =
    typeof rec.settlementKind === 'string' &&
    VALID_SETTLEMENT_KIND_SET.has(rec.settlementKind)
      ? (rec.settlementKind as SettlementKind)
      : fallback?.settlementKind;

  // 1) Normalize tiers
  const rawTiers = Array.isArray(rec.tiers) ? rec.tiers : [];
  const tentativeTiers: CityTierSpec[] = [];
  const usedTierIds = new Set<string>();

  for (let i = 0; i < rawTiers.length && tentativeTiers.length < 8; i += 1) {
    const item = rawTiers[i];
    if (!isRecord(item)) continue;

    const rawZ =
      typeof item.zIndex === 'number' && Number.isFinite(item.zIndex)
        ? Math.max(-2, Math.min(6, Math.round(item.zIndex)))
        : i;
    const baseId =
      typeof item.id === 'string' && item.id.trim().length > 0
        ? item.id.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || defaultTierIdForZ(rawZ)
        : defaultTierIdForZ(rawZ);
    let tierId = baseId;
    let suffix = 2;
    while (usedTierIds.has(tierId)) {
      tierId = `${baseId}-${suffix++}`;
    }
    usedTierIds.add(tierId);

    const shortCode =
      typeof item.shortCode === 'string' && item.shortCode.trim().length > 0
        ? item.shortCode.trim().slice(0, 8)
        : defaultShortCodeForZ(rawZ);
    const label =
      typeof item.label === 'string' && item.label.trim().length > 0
        ? item.label.trim().slice(0, 48)
        : `${shortCode} 城层`;
    const role =
      typeof item.role === 'string' &&
      VALID_TIER_ROLES.has(item.role as NonNullable<CityTierSpec['role']>)
        ? (item.role as NonNullable<CityTierSpec['role']>)
        : undefined;
    const radiusRatio =
      typeof item.radiusRatio === 'number' &&
      Number.isFinite(item.radiusRatio) &&
      item.radiusRatio >= 0.3 &&
      item.radiusRatio <= 1.0
        ? Math.round(item.radiusRatio * 100) / 100
        : undefined;
    const description =
      typeof item.description === 'string' && item.description.trim().length > 0
        ? item.description.trim().slice(0, 240)
        : undefined;

    tentativeTiers.push({
      id: tierId,
      zIndex: rawZ,
      label,
      shortCode,
      ...(role !== undefined ? { role } : {}),
      ...(radiusRatio !== undefined ? { radiusRatio } : {}),
      ...(description !== undefined ? { description } : {}),
    });
  }

  let stackMode: CityStackMode =
    typeof rec.stackMode === 'string' && VALID_STACK_MODE_SET.has(rec.stackMode)
      ? (rec.stackMode as CityStackMode)
      : tentativeTiers.length > 1
        ? 'tiered_citadel'
        : 'single';

  if(rec.cityModel==='modern') stackMode='single';
  if(rec.cityModel==='floating') {
    if(stackMode!=='stacked_decks') stackMode='tiered_citadel';
    if(tentativeTiers.length<2){
      // A list of buildings is not a list of floors. Only explicit tiers name levels.
      tentativeTiers.length=0;
      ['基座城区','中层台地','核心高台'].forEach((label,i)=>{
        tentativeTiers.push({id:'sky-'+(i+1),zIndex:i,label,shortCode:(i+1)+'F',role:'deck'});
      });
    }
    tentativeTiers.splice(7);
  }
  if (tentativeTiers.length === 0) {
    const defaultCount =
      stackMode === 'tiered_citadel' ? 3 : stackMode === 'stacked_decks' ? 2 : 1;
    for (let z = 0; z < defaultCount; z += 1) {
      tentativeTiers.push({
        id: defaultTierIdForZ(z),
        zIndex: z,
        label: defaultTierLabelForZ(z, defaultCount, stackMode),
        shortCode: defaultShortCodeForZ(z),
        role: defaultTierRoleForZ(z, defaultCount, stackMode),
        radiusRatio: computeDefaultTierRadiusRatio(stackMode, z, defaultCount),
      });
    }
  } else if (stackMode === 'single' && tentativeTiers.length > 1) {
    // Keep only the ground/first tier when stackMode is explicitly 'single'
    const ground =
      tentativeTiers.find((t) => t.zIndex === 0) ?? tentativeTiers[0];
    tentativeTiers.length = 0;
    tentativeTiers.push({
      ...ground,
      zIndex: 0,
      radiusRatio: 1.0,
    });
  } else if (stackMode !== 'single' && tentativeTiers.length === 1) {
    stackMode = 'single';
  }

  // Sort tiers by zIndex ascending and ensure distinct zIndex integers
  tentativeTiers.sort((a, b) => a.zIndex - b.zIndex || a.id.localeCompare(b.id));
  const usedZ = new Set<number>();
  for (const tier of tentativeTiers) {
    while (usedZ.has(tier.zIndex)) {
      tier.zIndex += 1;
    }
    usedZ.add(tier.zIndex);
  }
  tentativeTiers.sort((a, b) => a.zIndex - b.zIndex);

  const surfaceTierCount = tentativeTiers.filter((t) => t.zIndex >= 0).length || 1;
  const tiers: CityTierSpec[] = tentativeTiers.map((t) => ({
    ...t,
    role: t.role ?? defaultTierRoleForZ(t.zIndex, surfaceTierCount, stackMode),
    radiusRatio:
      t.radiusRatio ??
      computeDefaultTierRadiusRatio(stackMode, t.zIndex, surfaceTierCount),
  }));

  // Build lookup tables to repair tierId references (by id, shortCode, or label)
  const tierIdSet = new Set(tiers.map((t) => t.id));
  const tierByShortCode = new Map<string, string>();
  const tierByLabel = new Map<string, string>();
  for (const t of tiers) {
    tierByShortCode.set(t.shortCode.toLowerCase(), t.id);
    tierByLabel.set(t.label.toLowerCase(), t.id);
  }
  const mainTierId =
    tiers.find((t) => t.zIndex === 0)?.id ??
    tiers.find((t) => t.zIndex > 0)?.id ??
    tiers[0].id;

  const resolveValidTierId = (
    candidate: unknown,
    category?: CityLandmarkCategory,
  ): string => {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (tierIdSet.has(trimmed)) return trimmed;
      const lower = trimmed.toLowerCase();
      const byCode = tierByShortCode.get(lower);
      if (byCode) return byCode;
      const byLbl = tierByLabel.get(lower);
      if (byLbl) return byLbl;
      // Fuzzy match (e.g. "2f" -> "floor-2f")
      for (const t of tiers) {
        if (
          t.id.toLowerCase().includes(lower) ||
          t.label.toLowerCase().includes(lower)
        ) {
          return t.id;
        }
      }
    }
    if (category) {
      return defaultTierIdForCategoryWhenUnspecified(category, tiers, stackMode);
    }
    return mainTierId;
  };

  // 2) Normalize landmarks
  const rawLandmarks = Array.isArray(rec.landmarks) ? rec.landmarks : [];
  const landmarks: CityLandmarkSpec[] = [];
  const usedLandmarkIds = new Set<string>();

  for (let i = 0; i < rawLandmarks.length && landmarks.length < 48; i += 1) {
    const item = rawLandmarks[i];
    if (!isRecord(item)) continue;
    const name =
      typeof item.name === 'string' && item.name.trim().length > 0
        ? item.name.trim().slice(0, 48)
        : '';
    if (!name) continue;

    const category: CityLandmarkCategory =
      typeof item.category === 'string' &&
      VALID_LANDMARK_CATEGORY_SET.has(item.category)
        ? (item.category as CityLandmarkCategory)
        : 'custom';
    const meta = CITY_LANDMARK_CATEGORY_META[category];

    const baseId =
      typeof item.id === 'string' && item.id.trim().length > 0
        ? item.id.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || `lm_${i + 1}`
        : `lm_${i + 1}`;
    let id = baseId;
    let suffix = 2;
    while (usedLandmarkIds.has(id)) {
      id = `${baseId}_${suffix++}`;
    }
    usedLandmarkIds.add(id);

    const tierId = resolveValidTierId(item.tierId, category);
    const size: CityLandmarkSize =
      typeof item.size === 'string' &&
      VALID_LANDMARK_SIZES.has(item.size as CityLandmarkSize)
        ? (item.size as CityLandmarkSize)
        : meta.defaultSize;
    const districtHint: CityLandmarkDistrictHint =
      typeof item.districtHint === 'string' &&
      VALID_DISTRICT_HINTS.has(item.districtHint as CityLandmarkDistrictHint)
        ? (item.districtHint as CityLandmarkDistrictHint)
        : meta.defaultDistrict;
    const ringHint: CityLandmarkRingHint | undefined =
      typeof item.ringHint === 'string' && VALID_RING_HINT_SET.has(item.ringHint)
        ? (item.ringHint as CityLandmarkRingHint)
        : undefined;
    const compassHint: CityCompassHint | undefined =
      typeof item.compassHint === 'string' &&
      VALID_COMPASS_HINT_SET.has(item.compassHint as CityCompassHint)
        ? (item.compassHint as CityCompassHint)
        : undefined;
    const summary =
      typeof item.summary === 'string' && item.summary.trim().length > 0
        ? item.summary.trim().slice(0, 280)
        : meta.defaultSummary;

    landmarks.push({
      id,
      name,
      category,
      tierId,
      size,
      ...(Array.isArray(item.dimensionsMeters) && item.dimensionsMeters.length===2 &&
        item.dimensionsMeters.every(n=>typeof n==='number' && n>=2 && n<=3000)
        ? { dimensionsMeters: [item.dimensionsMeters[0],item.dimensionsMeters[1]] as [number,number] } : {}),
      districtHint,
      ...(ringHint !== undefined ? { ringHint } : {}),
      ...(compassHint !== undefined ? { compassHint } : {}),
      summary,
    });
  }

  // 3) Normalize namedStreets
  const rawStreets = Array.isArray(rec.namedStreets) ? rec.namedStreets : [];
  const namedStreets: CityNamedStreetSpec[] = [];
  const usedStreetIds = new Set<string>();
  const seenStreetNamePerTier = new Set<string>();

  for (let i = 0; i < rawStreets.length && namedStreets.length < 32; i += 1) {
    const item = rawStreets[i];
    if (!isRecord(item)) continue;
    const name =
      typeof item.name === 'string' && item.name.trim().length > 0
        ? item.name.trim().slice(0, 40)
        : '';
    if (!name) continue;

    const tierId = resolveValidTierId(item.tierId);
    const dedupKey = `${tierId}::${name}`;
    if (seenStreetNamePerTier.has(dedupKey)) continue;
    seenStreetNamePerTier.add(dedupKey);

    const baseId =
      typeof item.id === 'string' && item.id.trim().length > 0
        ? item.id.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || `nst_${i + 1}`
        : `nst_${i + 1}`;
    let id = baseId;
    let suffix = 2;
    while (usedStreetIds.has(id)) {
      id = `${baseId}_${suffix++}`;
    }
    usedStreetIds.add(id);

    const kind =
      typeof item.kind === 'string' &&
      VALID_STREET_KINDS.has(
        item.kind as NonNullable<CityNamedStreetSpec['kind']>,
      )
        ? (item.kind as NonNullable<CityNamedStreetSpec['kind']>)
        : inferStreetKindFromName(name);
    const inferredStyle = inferMonumentalStreetStyleFromName(name);
    const style: MonumentalStreetStyle | undefined =
      typeof item.style === 'string' &&
      VALID_MONUMENTAL_STREET_STYLES.has(item.style as MonumentalStreetStyle)
        ? (item.style as MonumentalStreetStyle)
        : inferredStyle !== 'normal'
          ? inferredStyle
          : undefined;
    const connectsFrom =
      typeof item.connectsFrom === 'string' && item.connectsFrom.trim().length > 0
        ? item.connectsFrom.trim().slice(0, 32)
        : undefined;
    const connectsTo =
      typeof item.connectsTo === 'string' && item.connectsTo.trim().length > 0
        ? item.connectsTo.trim().slice(0, 32)
        : undefined;
    const widthMeters =
      typeof item.widthMeters === 'number' && Number.isFinite(item.widthMeters)
        ? Math.round(Math.max(4, Math.min(60, item.widthMeters)) * 10) / 10
        : style && style !== 'normal'
          ? inferStreetWidthMetersFromStyle(name, style)
          : undefined;
    const summary =
      typeof item.summary === 'string' && item.summary.trim().length > 0
        ? item.summary.trim().slice(0, 240)
        : undefined;

    namedStreets.push({
      id,
      name,
      tierId,
      kind,
      ...(style !== undefined ? { style } : {}),
      ...(connectsFrom !== undefined ? { connectsFrom } : {}),
      ...(connectsTo !== undefined ? { connectsTo } : {}),
      ...(widthMeters !== undefined ? { widthMeters } : {}),
      ...(summary !== undefined ? { summary } : {}),
    });
  }

  const rawPrompt =
    typeof rec.rawPrompt === 'string' && rec.rawPrompt.trim().length > 0
      ? rec.rawPrompt.trim().slice(0, 4000)
      : undefined;
  const presetId =
    typeof rec.presetId === 'string' && rec.presetId.trim().length > 0
      ? rec.presetId.trim().slice(0, 64)
      : undefined;
  const morphology: CityMorphology | undefined =
    typeof rec.morphology === 'string' && VALID_MORPHOLOGY_SET.has(rec.morphology)
      ? (rec.morphology as CityMorphology)
      : undefined;
  let wallRings: CityWallRingCount | undefined;
  if (typeof rec.wallRings === 'number' && Number.isFinite(rec.wallRings)) {
    const clampedRings = Math.max(0, Math.min(3, Math.round(rec.wallRings)));
    if (VALID_WALL_RING_SET.has(clampedRings)) {
      wallRings = clampedRings as CityWallRingCount;
    }
  }
  const waterFeatureMode: CityWaterFeatureMode | undefined =
    typeof rec.waterFeatureMode === 'string' &&
    VALID_WATER_FEATURE_MODE_SET.has(rec.waterFeatureMode)
      ? (rec.waterFeatureMode as CityWaterFeatureMode)
      : undefined;
  const cityScale: CityScaleTier | undefined =
    typeof rec.cityScale === 'string' && VALID_CITY_SCALE_SET.has(rec.cityScale)
      ? (rec.cityScale as CityScaleTier)
      : undefined;
  const prosperity: CityProsperityTier | undefined =
    typeof rec.prosperity === 'string' && VALID_PROSPERITY_SET.has(rec.prosperity)
      ? (rec.prosperity as CityProsperityTier)
      : undefined;

  let districts: string[] | undefined;
  if (Array.isArray(rec.districts)) {
    const cleanedDistricts: string[] = [];
    const seenDist = new Set<string>();
    for (const d of rec.districts) {
      if (typeof d !== 'string') continue;
      const trimmed = d.trim().slice(0, 24);
      if (trimmed.length < 2) continue;
      const key = trimmed.toLowerCase();
      if (seenDist.has(key)) continue;
      seenDist.add(key);
      cleanedDistricts.push(trimmed);
      if (cleanedDistricts.length >= 32) break;
    }
    if (cleanedDistricts.length > 0) {
      districts = cleanedDistricts;
    }
  }

  let districtZones: Record<string, CityUrbanZoneArchetype> | undefined;
  const rawZones = isRecord(rec.districtZones) ? rec.districtZones : null;
  const promptExtractedZones = rawPrompt ? extractDistrictsFromPrompt(rawPrompt).districtZones : {};
  const normalizedZones: Record<string, CityUrbanZoneArchetype> = {};
  if (rawZones) {
    for (const [k, v] of Object.entries(rawZones)) {
      if (UNSAFE_KEYS.has(k)) continue;
      const cleanK = k.trim().slice(0, 24);
      if (cleanK.length < 2) continue;
      if (typeof v === 'string' && VALID_URBAN_ZONE_ARCHETYPE_SET.has(v)) {
        normalizedZones[cleanK] = v as CityUrbanZoneArchetype;
      }
    }
  }
  if (districts) {
    for (const d of districts) {
      if (!normalizedZones[d]) {
        normalizedZones[d] = promptExtractedZones[d] ?? inferUrbanZoneArchetype(d);
      }
    }
  }
  if (Object.keys(normalizedZones).length > 0) {
    districtZones = normalizedZones;
  }

  return {
    ...(rawTitle !== undefined ? { title: rawTitle } : {}),
    ...(rawSettlementKind !== undefined ? { settlementKind: rawSettlementKind } : {}),
    stackMode,
    ...(morphology !== undefined ? { morphology } : {}),
    ...(rec.urbanPattern === true ? {urbanPattern:true} : {}),
    ...(typeof rec.morphologySubtype === 'string' && ALL_CITY_MORPHOLOGY_SUBTYPES.includes(rec.morphologySubtype as CityMorphologySubtype)
      ? {morphologySubtype:rec.morphologySubtype as CityMorphologySubtype} : {}),
    ...(wallRings !== undefined ? { wallRings } : {}),
    ...(waterFeatureMode !== undefined ? { waterFeatureMode } : {}),
    ...(cityScale !== undefined ? { cityScale } : {}),
    ...(prosperity !== undefined ? { prosperity } : {}),
    tiers,
    landmarks,
    namedStreets,
    ...(districts !== undefined ? { districts } : {}),
    ...(districtZones !== undefined ? { districtZones } : {}),
    ...(rec.cityModel==='modern' && (rec.metroForm==='corridor'||rec.metroForm==='orbital'||
      rec.metroForm==='avenues'||rec.metroForm==='linear') ? {metroForm:rec.metroForm} : {}),
    ...(rec.cityModel==='modern'||rec.cityModel==='floating'||rec.cityModel==='historic' ? {cityModel:rec.cityModel} : {}),
    ...(isRecord(rec.sky) && rec.cityModel==='floating' ? { sky: {
      areaKm2:typeof rec.sky.areaKm2==='number' && rec.sky.areaKm2>0 && rec.sky.areaKm2<=1000000?rec.sky.areaKm2:undefined,
      altitudeM:typeof rec.sky.altitudeM==='number' && rec.sky.altitudeM>0 && rec.sky.altitudeM<=1000000?rec.sky.altitudeM:undefined,
      shapeSeed:typeof rec.sky.shapeSeed==='string'?rec.sky.shapeSeed.slice(0,256):undefined,
      alias:typeof rec.sky.alias==='string'?rec.sky.alias.slice(0,80):undefined,
      features:Array.isArray(rec.sky.features)?rec.sky.features.filter(x=>typeof x==='string').slice(0,24).map(x=>x.slice(0,70)):undefined,
      source:typeof rec.sky.source==='string'?rec.sky.source.slice(0,64):undefined,
      satellites:typeof rec.sky.satellites==='number' && Number.isFinite(rec.sky.satellites)?Math.max(0,Math.min(32,Math.floor(rec.sky.satellites))):0,
      groupSource:typeof rec.sky.groupSource==='string'?rec.sky.groupSource.slice(0,64):undefined,
      disaster:rec.sky.disaster==='rupture'?'rupture':'decay',
      seal:rec.sky.seal===true,storm:rec.sky.storm===true,
      ...(isRecord(rec.sky.flight)&&typeof rec.sky.flight.periodSeconds==='number'&&Number.isFinite(rec.sky.flight.periodSeconds)
        &&rec.sky.flight.periodSeconds>0&&Array.isArray(rec.sky.flight.offsetsKm)&&rec.sky.flight.offsetsKm.length>=2
        &&rec.sky.flight.offsetsKm.every(p=>Array.isArray(p)&&p.length===2&&p.every(Number.isFinite))
        &&rec.sky.flight.offsetsKm[0].every((v:number)=>v===0)
        ?{flight:{periodSeconds:rec.sky.flight.periodSeconds,offsetsKm:rec.sky.flight.offsetsKm.map(p=>[p[0],p[1]])}}:{}),
      drifting:rec.sky.drifting===true,ruined:rec.sky.ruined===true,
    }} : {}),
    ...(isRecord(rec.spatialPlan) ? { spatialPlan: normalizeSpatialPlan(rec.spatialPlan) } : {}),
    ...(rawPrompt !== undefined ? { rawPrompt } : {}),
    ...(presetId !== undefined ? { presetId } : {}),
  };
}
