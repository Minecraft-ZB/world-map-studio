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
  ALL_CITY_STACK_MODES,
  type CityBlueprintPreset,
  type CityBlueprintSpec,
  type CityLandmarkCategory,
  type CityLandmarkDistrictHint,
  type CityLandmarkSize,
  type CityLandmarkSpec,
  type CityNamedStreetSpec,
  type CityStackMode,
  type CityTierSpec,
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
/* 2. Three Ready-to-Play RPG City Presets                                    */
/* -------------------------------------------------------------------------- */

export const CITY_BLUEPRINT_PRESETS: readonly CityBlueprintPreset[] = [
  {
    id: 'fantasy-three-tier-capital',
    name: '经典三层奇幻王都',
    subtitle: '阶梯三层塔城 · 王宫 / 商业公会 / 外城酒馆',
    description:
      '依山拾级而上的三层白石王都：1F 承接外部城门与冒险者公会、酒馆旅店；2F 汇聚白银商业大道与炼金公会；3F 坐落星辉王宫与皇家圣殿。',
    samplePrompt:
      '一座分三层的阶梯奇幻王都。底层是外城平民层，有冒险者公会、老酒馆街、两家旅店和外城卫戍营；中层是商业与公会层，有白银商业大道、炼金术师公会、黄金商会和铁匠铺；顶层是星辉王宫层，有星辉王宫、皇家圣殿、皇家花园和星穹图书馆。',
    blueprint: {
      title: '星辉王都',
      settlementKind: 'capital',
      stackMode: 'tiered_citadel',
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
          summary: '王都最大的委托大厅，悬赏榜上从清剿史莱姆到讨伐古龙一应俱全。',
        },
        {
          id: 'lm_cap_inn_1',
          name: '金穗旅店',
          category: 'inn',
          tierId: 'floor-1f',
          size: 'medium',
          districtHint: 'commercial',
          summary: '紧邻外城主街的老牌客栈，以烤麦面包与干净温暖的马厩闻名。',
        },
        {
          id: 'lm_cap_inn_2',
          name: '旅人驿站',
          category: 'inn',
          tierId: 'floor-1f',
          size: 'medium',
          districtHint: 'gate',
          summary: '靠近城门的平价旅社，常有刚进城的商队护卫在此交换路途情报。',
        },
        {
          id: 'lm_cap_tavern',
          name: '铜杯酒馆',
          category: 'tavern',
          tierId: 'floor-1f',
          size: 'medium',
          districtHint: 'commercial',
          summary: '老酒馆街人气最旺的酒馆，吟游诗人每晚都会唱响王都秘闻。',
        },
        {
          id: 'lm_cap_guard',
          name: '外城卫戍营',
          category: 'guardhouse',
          tierId: 'floor-1f',
          size: 'medium',
          districtHint: 'gate',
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
    id: 'frontier-port-adventurer',
    name: '冒险者边陲港城',
    subtitle: '单层海港据点 · 码头 / 商会集市 / 冒险者公会',
    description:
      '适合作为跑团初始城邦的单层开放港城：海港码头、商会集市、老酒馆街、冒险者公会、两家旅店与暗巷黑市布局分明。',
    samplePrompt:
      '一座单层冒险者边陲港城，有海港码头、商会集市、老酒馆街、冒险者公会、两家旅店、船坞铁匠铺和暗巷黑市。',
    blueprint: {
      title: '自由风港',
      settlementKind: 'port',
      stackMode: 'single',
      presetId: 'frontier-port-adventurer',
      rawPrompt:
        '一座单层冒险者边陲港城，有海港码头、商会集市、老酒馆街、冒险者公会、两家旅店、船坞铁匠铺和暗巷黑市。',
      tiers: [
        {
          id: 'floor-1f',
          zIndex: 0,
          label: '1F 港城主层',
          shortCode: '1F',
          role: 'outer',
          radiusRatio: 1.0,
          description: '面朝碧海栈桥的开放商港，冒险者出海与陆路商队交汇的边陲枢纽。',
        },
      ],
      landmarks: [
        {
          id: 'lm_port_harbor',
          name: '海港码头',
          category: 'harbor',
          tierId: 'floor-1f',
          size: 'large',
          districtHint: 'waterfront',
          summary: '可停泊远洋帆船的深水栈桥与货栈，水手与走私客昼夜穿梭。',
        },
        {
          id: 'lm_port_market',
          name: '商会集市',
          category: 'market',
          tierId: 'floor-1f',
          size: 'large',
          districtHint: 'commercial',
          summary: '色彩斑斓的露天贸易广场，香料、海图与冒险补给琳琅满目。',
        },
        {
          id: 'lm_port_adv',
          name: '冒险者公会',
          category: 'adventurer_guild',
          tierId: 'floor-1f',
          size: 'large',
          districtHint: 'commercial',
          summary: '面朝港湾广场的木石双层大厅，常发布海域探索与遗迹护航委托。',
        },
        {
          id: 'lm_port_inn_1',
          name: '金穗旅店',
          category: 'inn',
          tierId: 'floor-1f',
          size: 'medium',
          districtHint: 'commercial',
          summary: '视野开阔的临街旅店，老板娘手艺极佳且消息灵通。',
        },
        {
          id: 'lm_port_inn_2',
          name: '海风驿站',
          category: 'inn',
          tierId: 'floor-1f',
          size: 'medium',
          districtHint: 'waterfront',
          summary: '靠近栈桥的水手客栈，价格实惠，窗外便是桅杆林立的海湾。',
        },
        {
          id: 'lm_port_tavern',
          name: '断锚老酒馆',
          category: 'tavern',
          tierId: 'floor-1f',
          size: 'medium',
          districtHint: 'commercial',
          summary: '弥漫朗姆酒与咸海风味的传奇酒馆，流传着沉船宝藏的真假海图。',
        },
        {
          id: 'lm_port_smith',
          name: '船坞铁匠铺',
          category: 'smith',
          tierId: 'floor-1f',
          size: 'medium',
          districtHint: 'workshop',
          summary: '兼营船锚锻造与防锈弯刀打磨的临港工坊。',
        },
        {
          id: 'lm_port_black',
          name: '礁影黑市',
          category: 'black_market',
          tierId: 'floor-1f',
          size: 'small',
          districtHint: 'underworld',
          summary: '隐于旧仓库后巷的地下交易点，只有暗号熟客才能敲开铁门。',
        },
      ],
      namedStreets: [
        {
          id: 'nst_port_tavern',
          name: '老酒馆街',
          tierId: 'floor-1f',
          kind: 'street',
          summary: '从港务广场一路延伸的石板街，挂满鲸油灯笼与各色店招。',
        },
        {
          id: 'nst_port_quay',
          name: '白帆海滨大道',
          tierId: 'floor-1f',
          kind: 'arterial',
          summary: '贯通全港泊位与货栈的临海主干道。',
        },
        {
          id: 'nst_port_alley',
          name: '雾灯暗巷',
          tierId: 'floor-1f',
          kind: 'alley',
          summary: '终年笼罩海雾的狭窄小巷，通往黑市与走私暗渠。',
        },
      ],
    },
  },
  {
    id: 'dual-deck-steam-city',
    name: '上下双层蒸汽都市',
    subtitle: '同宽叠层巨构 · 上城议会甲板 / 下城工坊黑市',
    description:
      '钢铁巨柱托起的上下双层蒸汽/赛博都市：2F 上城甲板坐落大议会厅、蒸汽学院与中央空港；1F 下城甲板遍布齿轮工坊、地下黑市与暗巷酒馆。',
    samplePrompt:
      '一座上下双层的蒸汽叠层都市。上城议会甲板有大议会厅、蒸汽学院、中央空港和天穹大道；下城工坊黑市有齿轮工坊、地下黑市、暗巷酒馆、两家旅店和蒸汽管道长街。',
    blueprint: {
      title: '双穹齿轮城',
      settlementKind: 'city',
      stackMode: 'stacked_decks',
      presetId: 'dual-deck-steam-city',
      rawPrompt:
        '一座上下双层的蒸汽叠层都市。上城议会甲板有大议会厅、蒸汽学院、中央空港和天穹大道；下城工坊黑市有齿轮工坊、地下黑市、暗巷酒馆、两家旅店和蒸汽管道长街。',
      tiers: [
        {
          id: 'floor-1f',
          zIndex: 0,
          label: '1F 下城工坊黑市',
          shortCode: '1F',
          role: 'deck',
          radiusRatio: 0.96,
          description: '蒸汽管道纵横、黄铜灯火迷离的下层巨构甲板，工坊、黑市与底层酒馆交错。',
        },
        {
          id: 'floor-2f',
          zIndex: 1,
          label: '2F 上城议会甲板',
          shortCode: '2F',
          role: 'deck',
          radiusRatio: 0.96,
          description: '沐浴晴空与飞艇航道的上层钢铁甲板，大议会厅、学院与中央空港矗立其上。',
        },
      ],
      landmarks: [
        {
          id: 'lm_stm_council',
          name: '大议会厅',
          category: 'palace',
          tierId: 'floor-2f',
          size: 'monumental',
          districtHint: 'core',
          summary: '黄铜穹顶与齿轮钟楼并立的最高权力殿堂，财阀与元老在此博弈。',
        },
        {
          id: 'lm_stm_academy',
          name: '蒸汽学院',
          category: 'academy',
          tierId: 'floor-2f',
          size: 'large',
          districtHint: 'core',
          summary: '研发以太锅炉、差分机与飞行翼的顶尖学府，实验室终日嗡鸣。',
        },
        {
          id: 'lm_stm_station',
          name: '中央空港',
          category: 'station',
          tierId: 'floor-2f',
          size: 'large',
          districtHint: 'gate',
          summary: '巨型飞艇系留塔与高架列车站合为一体的立体交通枢纽。',
        },
        {
          id: 'lm_stm_market',
          name: '云端商会',
          category: 'market',
          tierId: 'floor-2f',
          size: 'large',
          districtHint: 'commercial',
          summary: '上城精英云集的证券与奢侈品交易大厅。',
        },
        {
          id: 'lm_stm_hosp',
          name: '白塔医馆',
          category: 'hospital',
          tierId: 'floor-2f',
          size: 'medium',
          districtHint: 'residential',
          summary: '配备义体外科与炼金蒸馏室的现代综合诊疗机构。',
        },
        {
          id: 'lm_stm_smith',
          name: '齿轮工坊',
          category: 'smith',
          tierId: 'floor-1f',
          size: 'large',
          districtHint: 'workshop',
          summary: '昼夜轰鸣的重型锻造与精密机械工坊，改装武器与义体的首选之地。',
        },
        {
          id: 'lm_stm_black',
          name: '地下黑市',
          category: 'black_market',
          tierId: 'floor-1f',
          size: 'large',
          districtHint: 'underworld',
          summary: '藏于废热锅炉群阴影中的灰色自由港，流通禁制芯片、秘药与黑客情报。',
        },
        {
          id: 'lm_stm_tavern',
          name: '暗巷酒馆',
          category: 'tavern',
          tierId: 'floor-1f',
          size: 'medium',
          districtHint: 'commercial',
          summary: '霓虹铜管闪烁的底层酒馆，赏金猎人与情报贩子的秘密接头点。',
        },
        {
          id: 'lm_stm_inn_1',
          name: '红灯笼旅店',
          category: 'inn',
          tierId: 'floor-1f',
          size: 'medium',
          districtHint: 'commercial',
          summary: '不问来历、只收现钞的下城暖气旅店，后门直通隐蔽逃生通道。',
        },
        {
          id: 'lm_stm_inn_2',
          name: '齿轮驿站',
          category: 'inn',
          tierId: 'floor-1f',
          size: 'medium',
          districtHint: 'gate',
          summary: '紧靠重型升降梯井的旅人宿驿，方便往返上下甲板的佣兵落脚。',
        },
      ],
      namedStreets: [
        {
          id: 'nst_stm_2f_sky',
          name: '天穹大道',
          tierId: 'floor-2f',
          kind: 'arterial',
          summary: '横贯上城甲板的宏伟玻璃穹顶大道，连接议会厅与中央空港。',
        },
        {
          id: 'nst_stm_1f_pipe',
          name: '蒸汽管道长街',
          tierId: 'floor-1f',
          kind: 'arterial',
          summary: '头顶巨型输汽铜管纵横的下城主干道，常年弥漫温热白雾。',
        },
        {
          id: 'nst_stm_1f_alley',
          name: '黑煤暗巷',
          tierId: 'floor-1f',
          kind: 'alley',
          summary: '工坊区背后幽暗曲折的小巷，直通地下黑市入口。',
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
  inn: ['金穗旅店', '旅人驿站', '红灯笼旅店', '松木客栈', '月影旅社', '晨曦驿馆'],
  tavern: ['铜杯酒馆', '断剑酒馆', '夜莺酒馆', '橡木桶酒馆', '银锚酒馆', '醉鹿酒馆'],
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
      '王宫',
      '皇宫',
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
      '钟楼',
      '大钟楼',
      '天文台',
      '纪念碑',
      '温泉浴场',
      '浴场',
      '马戏团',
      '博物馆',
    ],
  },
];

const CHINESE_NUMERALS: Record<string, number> = {
  一: 1,
  二: 2,
  两: 2,
  俩: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
};

function parseChineseOrArabicCount(token: string): number {
  const trimmed = token.trim();
  if (/^\d+$/.test(trimmed)) {
    return Math.min(6, Math.max(1, Number(trimmed)));
  }
  const val = CHINESE_NUMERALS[trimmed];
  if (val !== undefined) {
    return Math.min(6, Math.max(1, val));
  }
  return 1;
}

const LEADING_STOP_WORDS_REGEX =
  /^(?:这里|这层|该层|此层|其中|并且|而且|以及|还有|外加|附带|配有|设有|建有|坐落着|矗立着|分布着|包括|包含|拥有|有着|带有|沿着|穿过|一条|一座|一家|一间|一处|一栋|一个|几家|几座|若干|著名|古老|繁华|热闹|隐秘|宏伟|大型|小型|主要|带|的|有|含|是|在|和|与|及|、|，|,|：|:|\s)+/;

function cleanExtractedName(raw: string, maxLen = 14): string {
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
  }
  // Remove leading tier prefixes that might bleed into entity name
  s = s.replace(
    /^(?:底层|中层|顶层|一层|二层|三层|四层|五层|六层|七层|1层|2层|3层|4层|5层|6层|7层|1F|2F|3F|4F|5F|6F|7F|B1|上城|下城|上层|下层|外城层|内城层|王宫层|商业层|地下层|地下暗渠层?)(?:是|为|有|的|中|内|里|上|处)?/i,
    '',
  ).trim();
  s = s.replace(/^[的地得之着了]+/, '').trim();
  if (s.length > maxLen) {
    s = s.slice(s.length - maxLen);
  }
  return s;
}

function inferSettlementKindFromPrompt(
  text: string,
  fallback?: SettlementKind,
): SettlementKind {
  if (fallback && VALID_SETTLEMENT_KIND_SET.has(fallback)) return fallback;
  if (/王都|帝都|首都|王城|皇城|京城|圣都/.test(text)) return 'capital';
  if (/港城|海港|港口|商港|船坞|码头/.test(text)) return 'port';
  if (/要塞|堡垒|关隘|军堡|边塞|堡城/.test(text)) return 'fortress';
  if (/空港|浮空港|飞艇港/.test(text) && !/王都|城市|都市/.test(text)) return 'airport';
  if (/村落|村庄|小村|山村|渔村/.test(text)) return 'village';
  if (/小镇|城镇|集镇|边陲镇/.test(text)) return 'town';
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
  // Check explicit layer count phrases
  let surfaceCount = 0;
  const countPatterns: Array<[RegExp, number]> = [
    [/(?:分|共|有|设|建)?(?:七|7)\s*(?:层|-?tier)/i, 7],
    [/(?:分|共|有|设|建)?(?:六|6)\s*(?:层|-?tier)/i, 6],
    [/(?:分|共|有|设|建)?(?:五|5)\s*(?:层|-?tier)/i, 5],
    [/(?:分|共|有|设|建)?(?:四|4)\s*(?:层|-?tier)/i, 4],
    [/(?:分|共|有|设|建)?(?:三|3)\s*(?:层|-?tier)/i, 3],
    [/(?:分|共|有|设|建)?(?:双|两|二|2)\s*(?:层|-?tier)/i, 2],
  ];
  for (const [rx, n] of countPatterns) {
    if (rx.test(text)) {
      surfaceCount = Math.max(surfaceCount, n);
    }
  }

  // Check explicit highest floor mentions (e.g. 4F, 三层, 中层, 顶层, 上城+下城)
  if (/7F|七楼|第七层|7层/i.test(text)) surfaceCount = Math.max(surfaceCount, 7);
  else if (/6F|六楼|第六层|6层/i.test(text)) surfaceCount = Math.max(surfaceCount, 6);
  else if (/5F|五楼|第五层|5层/i.test(text)) surfaceCount = Math.max(surfaceCount, 5);
  else if (/4F|四楼|第四层|4层/i.test(text)) surfaceCount = Math.max(surfaceCount, 4);
  else if (/3F|三楼|第三层|3层/i.test(text)) surfaceCount = Math.max(surfaceCount, 3);
  else if (/中层/.test(text) && /顶层|上层|底层/.test(text)) {
    surfaceCount = Math.max(surfaceCount, 3);
  } else if (/2F|二楼|第二层|2层/i.test(text)) {
    surfaceCount = Math.max(surfaceCount, 2);
  } else if (
    (/上城|上层|顶层/.test(text) && /下城|下层|底层/.test(text)) ||
    /上下城|上下双层|双层甲板/.test(text)
  ) {
    surfaceCount = Math.max(surfaceCount, 2);
  }

  // Check explicit underground tier (avoid false positive on standalone "地下黑市" inside 1F/down-deck!)
  const hasUndergroundTier =
    /\bB1\b/i.test(text) ||
    /地下层|地底层|地下暗渠|地下城|下水道层|暗渠层|负一层/.test(text) ||
    /(?:^|[。；;，,\n\s])地下(?:有|设|建|分布|包含|是|区|通道|水道|暗河|迷宫)/.test(text);

  const explicitSingle = /(?:单层|平铺|一层平铺)/.test(text) && surfaceCount <= 1 && !hasUndergroundTier;
  const hasDeckSignal =
    /上下城|上下双层|双层甲板|叠层|甲板|赛博|浮空层|双穹|上下层甲板/.test(text);
  const hasCitadelSignal =
    /阶梯|塔城|白城|拾级|多层|逐层|同心|山城|高台/.test(text);

  let stackMode: CityStackMode;
  if (explicitSingle) {
    stackMode = 'single';
    surfaceCount = 1;
  } else if (hasDeckSignal) {
    stackMode = 'stacked_decks';
    surfaceCount = Math.max(2, surfaceCount);
  } else if (hasCitadelSignal || surfaceCount >= 3) {
    stackMode = 'tiered_citadel';
    surfaceCount = Math.max(surfaceCount >= 2 ? surfaceCount : 3, 2);
  } else if (surfaceCount >= 2) {
    stackMode =
      preferredStackMode === 'stacked_decks' ? 'stacked_decks' : 'tiered_citadel';
  } else if (hasUndergroundTier) {
    stackMode =
      preferredStackMode === 'stacked_decks' ? 'stacked_decks' : 'tiered_citadel';
    surfaceCount = 1;
  } else if (preferredStackMode && VALID_STACK_MODE_SET.has(preferredStackMode)) {
    stackMode = preferredStackMode;
    surfaceCount =
      stackMode === 'tiered_citadel'
        ? 3
        : stackMode === 'stacked_decks'
          ? 2
          : 1;
  } else {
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

  // 5) Bottom / Lower deck
  const botHit = matchHeader(
    /^\s*(?:底层|最底层|下城|下层|外城层?|平民层)/,
    bottomSurface,
    /^\s*下城/.test(clause),
  );
  if (botHit) return botHit;

  return null;
}

function splitPromptIntoTierClauses(text: string): string[] {
  const majorSegments = text
    .split(/[。；;！？!?\r\n]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  const tierTransitionRegex =
    /(?=[，,：:]\s*(?:底层|中层|顶层|一层|二层|三层|四层|五层|六层|七层|1层|2层|3层|4层|5层|6层|7层|1F|2F|3F|4F|5F|6F|7F|B1|上城|下城|上层|下层|地下层|地下暗渠|地下城|地下(?:有|是|为|设|建)))/gi;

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

function inferStreetKindFromName(
  name: string,
): NonNullable<CityNamedStreetSpec['kind']> {
  if (/铁道|轨道|铁路|轻轨/.test(name)) return 'rail';
  if (/暗巷|巷|弄|胡同/.test(name)) return 'alley';
  if (/小路|土路|林道|乡道/.test(name)) return 'dirt_path';
  if (/大道|大街|主街|礼仪|通衢|长街/.test(name)) return 'arterial';
  return 'street';
}

const STREET_NAME_PATTERN =
  /([\u4e00-\u9fa5A-Za-z0-9]{1,10}(?:商业大道|商业街|酒馆街|大道|大街|主街|商街|长街|暗巷|走廊|街|巷|广场|码头))/g;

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
  const settlementKind = inferSettlementKindFromPrompt(
    rawPrompt,
    options?.settlementKind,
  );
  const title = inferTitleFromPrompt(rawPrompt, settlementKind, options?.title);

  const plan = detectTierPlan(rawPrompt, options?.preferredStackMode);
  const tiers: CityTierSpec[] = plan.tiers.map((t) => ({ ...t }));
  const tierMap = new Map<string, CityTierSpec>(tiers.map((t) => [t.id, t]));

  const landmarks: CityLandmarkSpec[] = [];
  const namedStreets: CityNamedStreetSpec[] = [];
  const usedLandmarkNames = new Set<string>();
  const usedStreetKeys = new Set<string>();
  let lmSeq = 1;
  let stSeq = 1;

  const pickDistinctPoolName = (
    category: CityLandmarkCategory,
    preferredFirst?: string,
  ): string => {
    if (preferredFirst && !usedLandmarkNames.has(preferredFirst)) {
      usedLandmarkNames.add(preferredFirst);
      return preferredFirst;
    }
    const pool = EXPANSION_NAME_POOLS[category];
    for (const candidate of pool) {
      if (!usedLandmarkNames.has(candidate)) {
        usedLandmarkNames.add(candidate);
        return candidate;
      }
    }
    const base = preferredFirst || CITY_LANDMARK_CATEGORY_META[category].labelZh.split('/')[0];
    let idx = 2;
    while (usedLandmarkNames.has(`${base}${idx}号`)) {
      idx += 1;
    }
    const fallbackName = `${base}${idx}号`;
    usedLandmarkNames.add(fallbackName);
    return fallbackName;
  };

  const clauses = splitPromptIntoTierClauses(rawPrompt);
  let activeTierId: string | null = null;

  for (const clause of clauses) {
    const tierHit = detectClauseTier(clause, tiers);
    if (tierHit) {
      activeTierId = tierHit.tierId;
      if (tierHit.customLabel) {
        const t = tierMap.get(tierHit.tierId);
        if (t) {
          t.label = tierHit.customLabel;
        }
      }
    }

    // Remove exact consumed tier header prefix so landmarks like "3F: 星辉王宫" stay intact
    const bodyText = tierHit
      ? clause.slice(tierHit.consumedPrefixLength).trim()
      : clause.trim();

    if (bodyText.length === 0) continue;

    // Split body into item phrases separated by enumeration punctuation
    const itemTokens = bodyText
      .split(/[、，,]|(?:以及|还有|外加|和|与|及)/)
      .map((t) => t.trim())
      .filter((t) => t.length > 0);

    for (const rawToken of itemTokens) {
      // Skip pure introductory city-description clauses (e.g. "一座分三层的阶梯奇幻王都", "一座单层海港城")
      if (
        !/(?:有|含|设有|建有|包括|包含|带)/.test(rawToken) &&
        /(?:王都|都市|城邦|城市|港城|海港城|塔城|白城|堡城|山城|叠层城|小镇|村庄|村落)$/.test(
          rawToken,
        )
      ) {
        continue;
      }

      // 1) Check if this token is primarily a named street (e.g. "老酒馆街", "白银商业大道", "天穹大道")
      const isHarborDockOnly =
        /码头$/.test(rawToken) && !/(?:大道|大街|主街|商街|长街|街|巷|走廊)$/.test(rawToken);

      let matchedAsStreet = false;
      if (!isHarborDockOnly) {
        STREET_NAME_PATTERN.lastIndex = 0;
        let streetMatch: RegExpExecArray | null;
        while ((streetMatch = STREET_NAME_PATTERN.exec(rawToken)) !== null) {
          const candidateStreet = cleanExtractedName(streetMatch[1], 12);
          if (candidateStreet.length < 2) continue;
          // Skip generic non-street phrases like "城门广场" only if empty prefix
          if (/^(?:街|巷|大道|大街|广场|码头|走廊)$/.test(candidateStreet)) continue;
          const streetTierId =
            activeTierId ??
            (tiers.find((t) => t.zIndex === 0)?.id ?? tiers[0].id);
          const key = `${streetTierId}::${candidateStreet}`;
          if (!usedStreetKeys.has(key)) {
            usedStreetKeys.add(key);
            const stKind = inferStreetKindFromName(candidateStreet);
            namedStreets.push({
              id: `nst_${stSeq++}`,
              name: candidateStreet,
              tierId: streetTierId,
              kind: stKind,
              summary: `${candidateStreet}，城内人流如织的标志性街道。`,
            });
          }
          // If the entire token was just this street (e.g. "老酒馆街", "白银商业大道"), don't also create a tavern building
          if (
            rawToken.endsWith(streetMatch[1]) &&
            !/[一二两三四五六七八九十\d]+\s*(?:家|座|间|栋|所|个)/.test(rawToken)
          ) {
            matchedAsStreet = true;
          }
        }
      }

      if (matchedAsStreet) {
        continue;
      }

      // 2) Match landmark category & optional quantity prefix ("三家旅店", "两座酒馆", "3家旅店", "两间铁匠铺")
      let bestRule: {
        category: CityLandmarkCategory;
        keyword: string;
        matchIdx: number;
      } | null = null;

      const lowerToken = rawToken.toLowerCase();
      for (const rule of LANDMARK_KEYWORD_RULES) {
        for (const kw of rule.keywords) {
          const idx = lowerToken.indexOf(kw.toLowerCase());
          if (idx >= 0) {
            if (
              !bestRule ||
              kw.length > bestRule.keyword.length ||
              (kw.length === bestRule.keyword.length && idx < bestRule.matchIdx)
            ) {
              bestRule = { category: rule.category, keyword: kw, matchIdx: idx };
            }
          }
        }
      }

      if (!bestRule) continue;

      // Detect quantity modifier preceding the keyword
      const prefixText = rawToken.slice(0, bestRule.matchIdx);
      const qtyMatch = /([一二两俩三四五六七八九十\d]+)\s*(?:家|座|间|处|栋|所|个|片)?\s*$/.exec(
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
          const expandedName = pickDistinctPoolName(bestRule.category);
          landmarks.push({
            id: `lm_${lmSeq++}`,
            name: expandedName,
            category: bestRule.category,
            tierId: targetTierId,
            size: meta.defaultSize,
            districtHint: meta.defaultDistrict,
            summary: meta.defaultSummary,
          });
        }
      } else {
        // Keep the user's bespoke custom name (e.g. "星辉王宫", "炼金术师公会", "齿轮工坊")
        const rawCandidate = cleanExtractedName(
          rawToken.slice(0, bestRule.matchIdx + bestRule.keyword.length),
          14,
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
          summary: meta.defaultSummary,
        });
      }
    }
  }

  // If the user gave a very short/vague prompt with zero recognized landmarks, populate sensible starter landmarks
  if (landmarks.length === 0) {
    const groundTierId = tiers.find((t) => t.zIndex === 0)?.id ?? tiers[0].id;
    const topTierId =
      [...tiers].sort((a, b) => b.zIndex - a.zIndex)[0]?.id ?? groundTierId;
    const midTierId =
      tiers.find((t) => t.zIndex === 1)?.id ?? groundTierId;

    if (plan.stackMode === 'tiered_citadel' && tiers.length >= 3) {
      const defaults: Array<[string, CityLandmarkCategory, string]> = [
        ['冒险者公会', 'adventurer_guild', groundTierId],
        ['金穗旅店', 'inn', groundTierId],
        ['炼金术师公会', 'alchemy_guild', midTierId],
        ['黄金商会', 'market', midTierId],
        ['星辉王宫', 'palace', topTierId],
        ['皇家圣殿', 'cathedral', topTierId],
      ];
      for (const [name, cat, tid] of defaults) {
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
    } else if (plan.stackMode === 'stacked_decks' && tiers.length >= 2) {
      const defaults: Array<[string, CityLandmarkCategory, string]> = [
        ['齿轮工坊', 'smith', groundTierId],
        ['地下黑市', 'black_market', groundTierId],
        ['暗巷酒馆', 'tavern', groundTierId],
        ['大议会厅', 'palace', topTierId],
        ['蒸汽学院', 'academy', topTierId],
        ['中央空港', 'station', topTierId],
      ];
      for (const [name, cat, tid] of defaults) {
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
    } else {
      const defaults: Array<[string, CityLandmarkCategory, string]> =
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
            ];
      for (const [name, cat, tid] of defaults) {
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
    }
  }

  return normalizeCityBlueprintSpec(
    {
      title,
      settlementKind,
      stackMode: plan.stackMode,
      tiers,
      landmarks,
      namedStreets,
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
      districtHint,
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
    const summary =
      typeof item.summary === 'string' && item.summary.trim().length > 0
        ? item.summary.trim().slice(0, 240)
        : undefined;

    namedStreets.push({
      id,
      name,
      tierId,
      kind,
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

  return {
    ...(rawTitle !== undefined ? { title: rawTitle } : {}),
    ...(rawSettlementKind !== undefined ? { settlementKind: rawSettlementKind } : {}),
    stackMode,
    tiers,
    landmarks,
    namedStreets,
    ...(rawPrompt !== undefined ? { rawPrompt } : {}),
    ...(presetId !== undefined ? { presetId } : {}),
  };
}
