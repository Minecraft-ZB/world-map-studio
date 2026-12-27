/**
 * World Map Studio — Deterministic Fictional Atlas Naming Engine
 *
 * Pure PRNG-driven morpheme combiner producing natural, cohesive Chinese
 * fantasy/atlas names for worlds, realms, settlements, natural regions,
 * rivers, and trade/rail routes. Zero gibberish, zero duplicates per map.
 */

import type {
  BiomeId,
  RealmType,
  RegionKind,
  RouteKind,
  SettlementKind,
} from '../schema/types';
import type { Prng } from './prng';

interface CultureLexicon {
  readonly prefixes: readonly string[];
  readonly cores: readonly string[];
  readonly suffixes: readonly string[];
}

const CULTURES: readonly CultureLexicon[] = [
  // Imperial / Solar Highland
  {
    prefixes: ['晨', '曦', '曜', '金', '圣', '白', '赤', '辉', '崇', '御'],
    cores: ['岩', '冠', '阳', '岭', '原', '都', '锋', '光', '庭', '川'],
    suffixes: ['安', '宁', '城', '京', '邑', '原', '堡'],
  },
  // Maritime / Coastal League
  {
    prefixes: ['银', '苍', '蔚', '潮', '星', '岚', '碧', '鸥', '浪', '帆'],
    cores: ['湾', '汐', '礁', '帆', '津', '汀', '港', '洲', '镜', '澜'],
    suffixes: ['港', '湾', '汀', '津', '浦', '城'],
  },
  // Sylvan / Emerald Valley
  {
    prefixes: ['翠', '青', '林', '风', '鹿', '藤', '松', '雾', '泉', '幽'],
    cores: ['林', '溪', '谷', '枝', '苔', '木', '语', '影', '泽', '岚'],
    suffixes: ['林', '谷', '溪', '镇', '村', '园'],
  },
  // Northern / Frost Citadel
  {
    prefixes: ['霜', '寒', '雪', '铁', '凛', '北', '灰', '狼', '冰', '玄'],
    cores: ['脊', '峰', '铁', '盾', '凇', '原', '崖', '锤', '冬', '关'],
    suffixes: ['堡', '关', '卫', '岭', '城', '垒'],
  },
  // Sun-baked / Steppe & Desert
  {
    prefixes: ['炽', '沙', '琥', '赤', '绯', '烈', '铜', '驼', '阳', '金'],
    cores: ['漠', '丘', '泉', '帐', '壁', '砾', '风', '塔', '市', '原'],
    suffixes: ['绿洲', '集', '驿', '城', '堡', '镇'],
  },
  // Arcane / Astral Order
  {
    prefixes: ['星', '月', '辰', '灵', '渊', '紫', '秘', '镜', '穹', '霄'],
    cores: ['坠', '塔', '湖', '辉', '歌', '渡', '纹', '台', '石', '灯'],
    suffixes: ['塔', '台', '渡', '城', '院', '镇'],
  },
];

const REALM_TYPE_TITLES: Record<RealmType, readonly string[]> = {
  empire: ['帝国', '皇朝'],
  kingdom: ['王国', '公国'],
  republic: ['共和国', '自由城邦'],
  federation: ['联邦', '同盟'],
  city_state: ['城邦', '都领'],
  guild: ['商会联盟', '行会领'],
  order: ['圣团', '骑士团'],
  tribal: ['部族联酋', '大汗国'],
  unclaimed: ['无主之地'],
};

const SETTLEMENT_KIND_SUFFIXES: Record<SettlementKind, readonly string[]> = {
  capital: ['王城', '帝都', '都城', '京'],
  city: ['城', '都', '府', '市'],
  town: ['镇', '集', '驿', '坪'],
  village: ['村', '庄', '屯', '坞'],
  fortress: ['要塞', '关', '堡', '铁卫'],
  port: ['港', '湾', '津', '锚地'],
  airport: ['国际机场', '空港', '航空港', '机场'],
  ruin: ['古墟', '遗迹', '断壁', '废城'],
  landmark: ['圣碑', '高塔', '奇峰', '遗殿'],
};

const REGION_KIND_SUFFIXES: Record<RegionKind, readonly string[]> = {
  mountain_range: ['山脉', '峻岭', '群峰'],
  forest: ['林海', '密林', '森域'],
  desert: ['大漠', '沙海', '荒原'],
  sea: ['海', '内海', '海域'],
  plains: ['大平原', '草原', '原野'],
  swamp: ['大泽', '幽沼', '湿地'],
  tundra: ['冻原', '雪荒'],
  island_chain: ['群岛', '列岛'],
  region: ['之境', '高地'],
};

const RIVER_PREFIXES: readonly string[] = [
  '苍', '银', '翠', '青', '白', '霜', '星', '月', '晨', '碧',
  '岚', '雾', '寒', '清', '流', '赤', '金', '曜', '云', '风',
  '松', '鹿', '镜', '澜', '玉', '幽', '墨', '玄', '琥', '绯',
];

const RIVER_CORES: readonly string[] = [
  '澜', '渡', '岚', '镜', '溪', '湾', '谷', '泉', '影', '露',
  '浪', '歌', '石', '松', '烟', '沙', '羽', '崖', '洲', '泽',
  '辉', '雪', '林', '风', '波', '津', '原', '岭',
];

const RIVER_SUFFIXES: readonly string[] = ['河', '江', '川', '溪', '水'];

const WORLD_TITLE_PREFIXES: readonly string[] = [
  '艾尔兰蒂亚',
  '苍澜纪元',
  '星海群域',
  '晨曜大陆',
  '霜冠诸境',
  '银帆群岛',
  '翠岚世界',
  '绯岩古陆',
  '穹镜大陆',
  '风语诸邦',
];

const WORLD_TITLE_SUFFIXES: readonly string[] = [
  '舆图',
  '全图',
  '疆域图志',
  '世界图册',
];

function pickUnique(
  used: Set<string>,
  buildCandidate: () => string,
  fallbackPrefix: string,
): string {
  for (let attempt = 0; attempt < 24; attempt++) {
    const candidate = buildCandidate();
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
  let idx = 2;
  while (used.has(`${fallbackPrefix}${idx}`)) {
    idx++;
  }
  const fallback = `${fallbackPrefix}${idx}`;
  used.add(fallback);
  return fallback;
}

export function generateWorldTitle(rng: Prng): string {
  const base = rng.pick(WORLD_TITLE_PREFIXES);
  const suffix = rng.pick(WORLD_TITLE_SUFFIXES);
  return `${base}·${suffix}`;
}

export function generateRealmName(
  rng: Prng,
  type: RealmType,
  cultureIndex: number,
  used: Set<string>,
  modernExtent?: 'region'|'world',
): string {
  const lex = CULTURES[((cultureIndex % CULTURES.length) + CULTURES.length) % CULTURES.length];
  const titles = modernExtent==='region'?['都市圈','城市群']:
    modernExtent==='world'?[type==='federation'?'联邦':'共和国']:REALM_TYPE_TITLES[type];
  return pickUnique(
    used,
    () => {
      const a = rng.pick(lex.prefixes);
      let b = rng.pick(lex.cores);
      if (b === a) b = rng.pick(lex.cores);
      const title = rng.pick(titles);
      return `${a}${b}${title}`;
    },
    '远境王国',
  );
}

export function generateSettlementName(
  rng: Prng,
  kind: SettlementKind,
  cultureIndex: number,
  biome: BiomeId,
  used: Set<string>,
  modern=false,
): string {
  // Subtle biome flavor bias while respecting realm culture
  let lexIdx = cultureIndex;
  if (biome === 'desert' && rng.chance(0.45)) lexIdx = 4;
  else if ((biome === 'snow' || biome === 'tundra') && rng.chance(0.45)) lexIdx = 3;
  else if (kind === 'port' && rng.chance(0.5)) lexIdx = 1;

  const lex = CULTURES[((lexIdx % CULTURES.length) + CULTURES.length) % CULTURES.length];
  const suffixes = modern && (kind==='capital'||kind==='city')?['市']:
    modern && kind==='town'?['镇','新区']:SETTLEMENT_KIND_SUFFIXES[kind];

  return pickUnique(
    used,
    () => {
      const a = rng.pick(lex.prefixes);
      let b = rng.pick(lex.cores);
      if (b === a) b = rng.pick(lex.cores);
      const suf = rng.pick(suffixes);
      // Avoid double suffix characters like 港港 or 城城
      if (suf.startsWith(b)) {
        return `${a}${suf}`;
      }
      return `${a}${b}${suf}`;
    },
    '新邑',
  );
}

export function generateRegionName(
  rng: Prng,
  kind: RegionKind,
  used: Set<string>,
): string {
  const lexIdx =
    kind === 'mountain_range'
      ? 3
      : kind === 'forest'
        ? 2
        : kind === 'desert'
          ? 4
          : kind === 'sea'
            ? 1
            : kind === 'tundra'
              ? 3
              : rng.nextInt(0, CULTURES.length - 1);
  const lex = CULTURES[lexIdx];
  const suffixes = REGION_KIND_SUFFIXES[kind];

  return pickUnique(
    used,
    () => {
      const a = rng.pick(lex.prefixes);
      let b = rng.pick(lex.cores);
      if (b === a) b = rng.pick(lex.cores);
      const suf = rng.pick(suffixes);
      if (suf.startsWith(b)) {
        return `${a}${suf}`;
      }
      return `${a}${b}${suf}`;
    },
    '远域',
  );
}

export function generateRiverName(rng: Prng, used: Set<string>): string {
  return pickUnique(
    used,
    () => {
      const a = rng.pick(RIVER_PREFIXES);
      let b = rng.pick(RIVER_CORES);
      if (b === a) b = rng.pick(RIVER_CORES);
      let suf = rng.pick(RIVER_SUFFIXES);
      if (suf === b || suf === a) {
        suf = b === '溪' ? '河' : '江';
      }
      return `${a}${b}${suf}`;
    },
    '清川',
  );
}

export function generateRouteName(
  kind: RouteKind,
  fromName?: string,
  toName?: string,
  index = 1,
): string {
  const suffix =
    kind === 'railway'
      ? '铁道'
      : kind === 'sea_lane'
        ? '航线'
        : kind === 'air_lane'
          ? '飞行航线'
          : '官道';
  if (fromName && toName) {
    const shortA = fromName.slice(0, 2);
    const shortB = toName.slice(0, 2);
    return `${shortA}—${shortB}${suffix}`;
  }
  return `第${index}号${suffix}`;
}
