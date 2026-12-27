/**
 * World Map Studio — City Feature, Landmark Head-Noun Classification, Compass Hints & District Token Cleaning
 *
 * Pure TypeScript, zero DOM / React dependencies.
 */

import type {
  CityLandmarkCategory,
  CityLandmarkRingHint,
  CityNamedStreetSpec,
  MonumentalStreetStyle,
} from '../../schema';
import { normalizeNameKey, stripParentheticalTags } from './types';

/**
 * Trailing head-noun rules checked FIRST on landmark names so compound names such as
 * `"帝国皇家奥术炼金术师协会中央秘银大图书馆"` classify strictly by their facility head noun
 * (`library`) rather than an earlier institutional modifier (`炼金` -> `alchemy_guild`).
 */
export const LANDMARK_HEAD_SUFFIX_RULES: ReadonlyArray<{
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

export const LINEAR_WONDER_SUFFIX_RE =
  /(?:拱桥|大桥|长桥|天桥|虹桥|浮桥|栈桥|高架桥|栈道|天廊|空中长廊|长廊|回廊|运河|水渠|奇观大道|大道|御道|大街|长街|大路)$/;

export const SETTLEMENT_SUFFIX_RE = /(?:城|镇|村|港|堡)$/;

export const STREET_NAME_EXTRACT_RE =
  /([^\s，,。、；;！？!?：:()（）[\]【】「」『』“”"'`与和及的在为是有从到至经过沿穿跨通\-—–·/／|｜]{2,14}(?:空中长廊|奇观大道|高架桥|拱桥|大桥|长桥|天桥|虹桥|浮桥|栈桥|栈道|天廊|长廊|回廊|运河|水渠|大道|御道|大街|长街|大路|御街|商道|商街|主街|街|巷|胡同|步道|环路|运河岸))/g;

export const STREET_NOISE_RE =
  /^(?:这条|一条|那条|主要|中心|繁华|古老|宽阔|狭窄|周边|附近|两侧|沿途|南北|东西|各条|所有|整个|整条|商业|居民|内部|外部|城内|城中|城外|主干|普通|环城)/;

export const STREET_GENERIC_ONLY_RE =
  /^(?:主干大道|主干道|主街|大街|大道|长街|大路|御道|小巷|暗巷|商业街|居民街|石板街|青石街|街道|巷道|胡同|步道|环路|长廊|回廊|天廊|空中长廊|奇观大道|拱桥|大桥|长桥|天桥|虹桥|浮桥|栈桥|高架桥|栈道|运河|水渠)$/;

const STREET_LEADING_VERB_RE =
  /^(?:穿过|沿着|沿|位于|坐落于|通往|直通|连接|连通|贯穿|横贯|纵贯|进入|驶入|名为|称作|叫做|称为|包括|设有|建有|拥有|开辟|修建|直抵|前往|紧邻|毗邻|靠近|跨过|面向|北起|南至|东起|西至|从|由|在|经|过|到|至|与|和|及|以及|还有|如|像|呈|为|是)/;

const CITY_MAP_SUFFIX_RE =
  /[\s\-—–·_:：/／]*(?:内部详图|街道详图|室内详图|城池详图|城市详图|区域详图|建筑详图|室内平面图|内部平面图|城池平面图|城市平面图|街道平面图|建筑平面图|室内平面|平面图|街道图|城池图|城市图|内部图|俯视图|布局图|缩略图|详图|地图|城图|总图|全图|street\s*map|city\s*map|floor\s*plan|detail\s*map|interior\s*map|map)$/i;

const CITY_QUERY_NOISE_TITLE_RE =
  /(?:(?:各国|多国|列国|诸国|大陆|全大陆|世界|全境|全球|跨国|各地|全洲|各大国|主要国家|各城)[^\n]{0,18}(?:建筑风格|建筑特色|建筑特点|建筑形制|风格|建筑|总览|概览|概况|对比|对照|汇总|汇编|一览|排名|排行|物价|房价|房产|地价|价格|租金|经济|货币|物产|人口|军力|文化|风俗|民俗|气候|地形|势力|城市))|(?:(?:通用|常见|典型)(?:建筑风格|建筑形制|物价|房价|房产|地价|租金))|(?:建筑风格|风格对比|风格对照|对比表?|对照表?|汇总表?|汇编|总览表|一览表|名录表|房产价格|房价表?|地价表?|物价表?|物价参考|价格表|价目表|收费标准|消费水平|居住成本|生活成本|房产与租金|住房与物价|货币换算|货币体系|度量衡|规则|目录|索引|年表|编年史|大事记|时间线|统计表?|里程表|速度参考|参考表|设定集|百科|词典|总目|glossary|compendium|comparison|price\s*list|directory|chronology|statistics)/i;

export const POLITY_SEGMENT_SUFFIX_RE =
  /(?:帝国|王国|共和国|联邦|公国|圣国|教国|汗国|酋长国|联合体|同盟|联盟|城邦|国|行省|自治领|直辖区|省|州|郡|领|大区)$/;

const CITY_SEGMENT_SUFFIX_RE =
  /(?:王都|帝都|首都|国都|皇都|都城|皇城|大城|重镇|首府|城|市|都|港|镇)$/;

const DISTRICT_SEGMENT_SUFFIX_RE =
  /(?:外城|内城|中城|宫城|皇城|外郭|内郭|外环|中环|内环|核心环|城区|市区|街区|片区|区域|区|环|坊|段|带|层|地标|建筑|场所|设施|街道|道路|主街|分支|概述)$/;

const GENERIC_RING_INDEX_SEG_RE =
  /^(?:第?[一二三四五六七八九十\d]+[环层区段]|(?:东|西|南|北|中|上|下|内|外|核心|旧|新|老)[环城区坊])$/;

export const TRAILING_META_SEGMENT_RE =
  /^(?:总览|概览|概要|简介|介绍|详情|设定|说明|背景|历史|结构|布局|内部|外观|功能|资料|档案|概述)$/;

export const GENERIC_CITY_PREFIX_OR_EPITHET_RE =
  /^(?:皇都|王都|帝都|首都|国都|首府|主城|圣城|圣都|都城|皇城|王城|港城|名城|古城|要塞|重镇|大城|都市|城市|帝国首都|帝国皇都|帝国帝都|王国首都|王国王都|联邦首都|圣国圣都|教国圣都|首都圈)$/;

const GLUED_POLITY_PREFIX_RE =
  /^([\u4e00-\u9fff]{2,6}(?:帝国|王国|共和国|联邦|公国|圣国|教国|汗国|国))/;

const GLUED_CITY_PREFIX_RE =
  /^([\u4e00-\u9fff]{2,5}(?:王都|帝都|首都|国都|皇城|王城|圣城|大城))/;

const GLUED_DISTRICT_PREFIX_RE =
  /^(?:外城|内城|中城|宫城|外郭|内郭|外环|中环|内环|东城区|西城区|南城区|北城区|中城区|老城区|新城区|商业区|贵族区|平民区|港口区|学院区|圣殿区|工坊区|[\u4e00-\u9fff]{1,3}城区|[\u4e00-\u9fff]{1,2}环区?)/;

export const SECTION_OVERVIEW_HEADING_RE =
  /(?:地理分化|城市地理|特色建筑|地理概览|建筑概览|建筑总览|风貌概览|城市风貌|空间结构|分区概览|城市分区|城市结构|区域划分|建筑列表|地标列表|设定汇总|设定总览|总览|概览|导览|目录|汇总)$/;

export const NON_PHYSICAL_FEATURE_NAME_RE =
  /(?:历史|沿革|政治|政体|制度|体制|法律|律法|治安制度|军制|兵制|城防体系|城防部署|城防概况|经济|税收|赋税|财政|物价|房价|房产|租金|货币|气候|天气|季节|人口|阶层|种族|民族|文化|风俗|民俗|习俗|节庆|节日|饮食|服饰|语言|文字|宗教信仰|信仰|派系|势力|外交|关系|人物|角色|名人|交通概况|交通网络|交通体系|路线|航线|商路|里程|建筑风格|建筑特色|建筑特点|建筑形制|城市规划|城市格局|地理分化|城市地理|特色建筑|地理概览|建筑概览|建筑总览|风貌概览|城市风貌|空间结构|分区概览|城市分区|城市结构|区域划分|建筑列表|地标列表|设定汇总|设定总览|格局|布局|结构|全貌|概况|总览|概览|导览|概要|简介|介绍|设定|背景|说明|对比|对照|汇总|汇编|统计|年表|目录|索引|规则|指南|攻略|参考)/i;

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

export function isCityNoiseTitle(title: string, cleanTitle?: string): boolean {
  if (title && CITY_QUERY_NOISE_TITLE_RE.test(title)) return true;
  if (cleanTitle && CITY_QUERY_NOISE_TITLE_RE.test(cleanTitle)) return true;
  return false;
}

/* -------------------------------------------------------------------------- */
/* 7. Deep Per-City Aggregation (`queryWorldbookForCity`, default 36 entries) */
/* -------------------------------------------------------------------------- */

export function countOccurrences(haystackLower: string, needleLower: string): number {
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

export function inferMonumentalStreetStyleFromName(name: string): MonumentalStreetStyle {
  const clean = name.trim();
  if (/(?:高架桥|空中长廊|天廊|栈道|水渠)$/.test(clean)) return 'viaduct';
  if (/(?:拱桥|大桥|长桥|虹桥|天桥|浮桥|栈桥)$/.test(clean)) return 'monumental_bridge';
  if (/(?:奇观大道|大道|御道)$/.test(clean)) return 'grand_avenue';
  return 'normal';
}

export function inferStreetWidthMetersFromStyle(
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

export function inferStreetKindFromName(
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

export function extractStreetEndpointsFromText(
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

export function stripNeighborLandmarkClausesForCompass(content: string): string {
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

export function inferLandmarkCategory(name: string, content: string): CityLandmarkCategory {
  const cleanName = name.trim().replace(/[（(][^()（）]*[）)]$/, '').trim();
  // A port can have smuggling, a shrine can have guards. The subject outranks incidental activities.
  if (/(?:港|码头|船埠|商埠)$/.test(cleanName) && /(?:河畔|沿岸|码头|船|栈桥|货运|泊位|港口)/.test(content)) return 'harbor';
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

export function inferLandmarkRingHint(title: string, content: string): CityLandmarkRingHint | undefined {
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

export function extractFirstCleanSentence(content: string, maxLen = 78): string | undefined {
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

export function buildCityStemCandidates(cleanCity: string): string[] {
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

export function cleanCityFeatureName(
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

export const findColonOutsideBrackets = (text: string): number => {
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

export const splitOutsideParens = (rawValue: string): string[] => {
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

export const stripLeadingVerboseItemPrefix = (rawItem: string): string =>
  rawItem
    .replace(/^(?:[-*•·+]\s*)/, '')
    .replace(/\*\*/g, '')
    .replace(/^(?:例如|比如|譬如|包括|包含|主要有|设有|建有|拥有|常见|分布着|坐落着|位于|如|及|以及|还有|含)\s*/g, '')
    .replace(/[。！!？?等]+$/g, '')
    .trim();

export const inferDistrictRingFromSemantics = (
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

export const inferLandmarkRingFromCategory = (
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

export const NON_DISTRICT_SECTION_TITLE_RE =
  /^(?:总览|概览|概要|简介|介绍|说明|备注|背景|历史|沿革|地理|地形|水系|地理与水利|水利|气候|交通|路线|交通与方位|方位|比例尺|坐标|规则|注意事项|目录|索引|总结|小结|城防|治安|经济|文化|宗教|人口|建筑风格|城市布局|整体格局|整体布局|城市概览)$/;

export const parseDistrictHeadingLine = (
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

export const STRUCTURED_LANDMARK_FIELD_RE =
  /^(?:[-*•·+]\s*)?(?:\*\*)?(?:(?:城内|城中|区内|本城|全城|内城|外城|主要)\s*)?(?:核心地标|特色地标|标志地标|主要地标|特殊地点|重要地点|代表地点|主要建筑|代表建筑|核心建筑|标志建筑|代表性建筑|重点建筑|主要场所|关键地点|地标建筑|地点|地标|建筑)(?:\*\*)?\s*[:：]\s*(.+)$/;
export const STRUCTURED_STREET_FIELD_RE =
  /^(?:[-*•·+]\s*)?(?:\*\*)?(?:(?:城内|城中|区内|本城|全城|内城|外城)\s*)?(?:街道举例|代表街道|主要街道|著名街道|核心街道|道路举例|主要道路|常见街道|街巷举例|街道|街巷|道路)(?:\*\*)?\s*[:：]\s*(.+)$/;
export const STRUCTURED_HYDRO_FIELD_RE =
  /^(?:[-*•·+]\s*)?(?:\*\*)?(?:地理与水利|地形与水利|水系与地理|地理水系|水系|水利|地理|地形|地势|位置与地形)(?:\*\*)?\s*[:：]\s*(.+)$/;

export const sanitizeShortLandmarkToken = (rawItem: string): string => {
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
