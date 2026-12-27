import type { CitySurvey } from '../../engine/atlas/citySurvey';
/**
 * World Map Studio — Organic City Engine: Shared Constants, PRNG, Scale Helpers, Config Resolution & Color Palettes
 * (`src/generators/city/shared.ts`)
 *
 * Pure TypeScript — ZERO React, ZERO DOM, ZERO browser globals.
 */

import type {
  BoundaryAnchor,
  EraPresetId,
  MapScaleKind,
} from '../../schema/atlas';
import type {
  CityBlueprintSpec,
  CityLandmarkCategory,
  CityMorphology,
  CityProsperityTier,
  CityScaleTier,
  CityUrbanZoneArchetype,
  CityWallRingCount,
  CityWaterFeatureMode,
  StreetLayoutScene,
} from '../../schema/engine-contract';
import {
  DEFAULT_COORDINATE_HEIGHT,
  DEFAULT_COORDINATE_WIDTH,
  type SettlementKind,
  type Vec2,
} from '../../schema/types';
import { clamp } from '../../engine/geometry';
import type { Prng } from '../../engine/prng';

/* -------------------------------------------------------------------------- */
/* 0. Public API Constants & Scale Helpers                                    */
/* -------------------------------------------------------------------------- */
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

export function getSettlementMetersPerUnit(
  settlementKind: SettlementKind,
  scaleKind: MapScaleKind,
  cityScale?: CityScaleTier,
): number {
  if (scaleKind === 'interior') return 0.05;
  if (scaleKind === 'manor') return 0.1;
  if (scaleKind === 'district') return 0.5;
  const isRuralKind =
    settlementKind === 'village' ||
    settlementKind === 'ruin' ||
    settlementKind === 'landmark';
  if (cityScale !== undefined) {
    if (cityScale === 'megacity') return 5.0;
    if (cityScale === 'grand_city') return 3.0;
    if (cityScale === 'town') return isRuralKind ? 1.4 : 2.0;
  }
  switch (settlementKind) {
    case 'capital':
      return 5.0;
    case 'city':
    case 'port':
    case 'airport':
      return 3.0;
    case 'fortress':
    case 'town':
      return 2.0;
    case 'village':
    case 'ruin':
    case 'landmark':
      return 1.4;
  }
}

export function mToU(meters: number, mpu: number): number {
  return meters / Math.max(0.01, mpu);
}

export function mToUClamped(meters: number, mpu: number, minU: number, maxU: number): number {
  return clamp(mToU(meters, mpu), minU, maxU);
}

export function r2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function roundPt(p: Vec2): Vec2 {
  return [r2(p[0]), r2(p[1])];
}

export function roundRing(ring: readonly Vec2[]): Vec2[] {
  return ring.map(roundPt);
}

/** Fast shallow ring stripper — avoids per-vertex `[p[0], p[1]]` tuple cloning in tight loops. */
export function stripClosingDuplicate(ring: readonly Vec2[]): Vec2[] {
  const n = ring.length;
  if (n > 1) {
    const first = ring[0];
    const last = ring[n - 1];
    if (Math.abs(first[0] - last[0]) < 1e-6 && Math.abs(first[1] - last[1]) < 1e-6) {
      return ring.slice(0, n - 1);
    }
  }
  return ring.slice();
}

export function closeRing(ring: readonly Vec2[]): Vec2[] {
  const open = stripClosingDuplicate(ring);
  if (open.length < 3) return open;
  open.push([open[0][0], open[0][1]]);
  return open;
}

/* -------------------------------------------------------------------------- */
/* 2. City Config Resolution                                                  */
/* -------------------------------------------------------------------------- */
export interface ResolvedCityConfig {
  survey?: CitySurvey;
  blueprint?: CityBlueprintSpec;
  settlementKind: SettlementKind;
  morphology: CityMorphology;
  wallRings: CityWallRingCount;
  waterFeatureMode: CityWaterFeatureMode;
  includeMoat: boolean;
  cityScale: CityScaleTier;
  prosperity: CityProsperityTier;
  metersPerUnit: number;
  hasHarborLandmark: boolean;
  isRuralVillage: boolean;
  isFortress: boolean;
  isMultiTierGround?: boolean;
  citadelPlinthRatio?: number;
  eraPreset?: EraPresetId;
  seaAngleRad?: number;
  seaEdge?: 'north' | 'east' | 'south' | 'west';
  rxRatio: number;
  ryRatio: number;
  districts: readonly string[];
  districtZones: Readonly<Record<string, CityUrbanZoneArchetype>>;
  rawPrompt: string;
}

export function classifySeaCardinalEdge(angleRad: number): 'north' | 'east' | 'south' | 'west' {
  const norm = Math.atan2(Math.sin(angleRad), Math.cos(angleRad));
  if (norm >= -Math.PI * 0.25 && norm < Math.PI * 0.25) return 'east';
  if (norm >= Math.PI * 0.25 && norm < Math.PI * 0.75) return 'south';
  if (norm >= -Math.PI * 0.75 && norm < -Math.PI * 0.25) return 'north';
  return 'west';
}

export function resolveCoastalBearing(
  anchors: readonly BoundaryAnchor[],
  width: number,
  height: number,
): number | undefined {
  const coastAnchors = anchors.filter((a) => a.kind === 'coastline');
  const seaAnchors = coastAnchors.length > 0 ? coastAnchors : anchors.filter((a) => a.kind === 'sea_lane');
  if (seaAnchors.length === 0) return undefined;
  let sx = 0;
  let sy = 0;
  const cx = width * 0.5;
  const cy = height * 0.5;
  for (const a of seaAnchors) {
    if (typeof a.angleRad === 'number' && Number.isFinite(a.angleRad)) {
      sx += Math.cos(a.angleRad);
      sy += Math.sin(a.angleRad);
    } else if (Array.isArray(a.position) && a.position.length === 2) {
      const dx = a.position[0] - cx;
      const dy = a.position[1] - cy;
      const len = Math.hypot(dx, dy);
      if (len > 1e-4) {
        sx += dx / len;
        sy += dy / len;
      }
    } else {
      const eAng =
        a.edge === 'east' ? 0 : a.edge === 'south' ? Math.PI * 0.5 : a.edge === 'north' ? -Math.PI * 0.5 : Math.PI;
      sx += Math.cos(eAng);
      sy += Math.sin(eAng);
    }
  }
  if (Math.hypot(sx, sy) < 1e-4) return Math.PI * 0.5;
  return Math.atan2(sy, sx);
}

export function minCardinalDiffDeg(angleRad: number): number {
  const cardinals = [0, Math.PI * 0.5, -Math.PI * 0.5, Math.PI];
  let best = 180;
  for (let i = 0; i < cardinals.length; i += 1) {
    let diff = Math.abs(angleRad - cardinals[i]) % (Math.PI * 2);
    if (diff > Math.PI) diff = Math.PI * 2 - diff;
    const deg = (diff * 180) / Math.PI;
    if (deg < best) best = deg;
  }
  return best;
}

export function angularDiffDegLocal(a: number, b: number): number {
  let diff = Math.abs(a - b) % (Math.PI * 2);
  if (diff > Math.PI) diff = Math.PI * 2 - diff;
  return (diff * 180) / Math.PI;
}

export function resolveCityConfig(
  settlementKind: SettlementKind,
  blueprint: CityBlueprintSpec | undefined,
  anchors: readonly BoundaryAnchor[],
  metersPerUnit: number,
  _rng: Prng,
  width: number = DEFAULT_COORDINATE_WIDTH,
  height: number = DEFAULT_COORDINATE_HEIGHT,
  eraPreset?: EraPresetId,
): ResolvedCityConfig {
  const baseStyle = resolveStreetStyle(settlementKind);
  const rawPrompt = blueprint?.rawPrompt ?? '';
  const hasHarborLandmark =
    !blueprint?.spatialPlan && !!blueprint?.landmarks.some((l) => l.category === 'harbor');
  const promptMentionsWater = !blueprint?.spatialPlan &&
    /穿城河|沿河|运河|河流|河畔|海湾|河心岛|harbor|river|canal|bay/i.test(rawPrompt);

  const explicitUrbanOverride =
    blueprint !== undefined &&
    (blueprint.morphology !== undefined ||
      (blueprint.wallRings !== undefined && blueprint.wallRings > 0) ||
      blueprint.cityScale === 'megacity' ||
      blueprint.cityScale === 'grand_city' ||
      blueprint.stackMode !== 'single');

  const isRuralVillage = baseStyle === 'rural_village' && !explicitUrbanOverride;
  const isFortress = settlementKind === 'fortress';
  const seaAngleRad = resolveCoastalBearing(anchors, width, height);
  const seaEdge = seaAngleRad !== undefined ? classifySeaCardinalEdge(seaAngleRad) : undefined;

  let morphology: CityMorphology =
    blueprint?.morphology ??
    (settlementKind === 'port' ? 'crescent_harbor' : 'organic_medieval');

  let wallRings: CityWallRingCount;
  if (blueprint?.wallRings !== undefined) {
    wallRings = blueprint.wallRings;
  } else if (isRuralVillage) {
    wallRings = 0;
  } else if (settlementKind === 'port' || morphology === 'crescent_harbor') {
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
      : isRuralVillage || isFortress
        ? 'quiet'
        : 'bustling');

  let waterFeatureMode: CityWaterFeatureMode = blueprint?.waterFeatureMode ?? 'auto';
  let includeMoat = waterFeatureMode === 'moat_ring' || isFortress;

  if (waterFeatureMode === 'none') {
    includeMoat=false;
    if (['crescent_harbor','canal_venice','river_metropolis'].includes(morphology)) morphology='organic_medieval';
  } else if (morphology === 'crescent_harbor') {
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
  } else if (waterFeatureMode === 'auto') {
    if (seaAngleRad !== undefined && !isRuralVillage) {
      // Coastal non-port settlements (capital/city/fortress) preserve genuine coastal harbor water along the parent sea edge;
      // coastal fortresses ALSO retain a sea-fed landward defensive moat!
      waterFeatureMode = 'coastal_harbor';
      includeMoat = isFortress;
    } else if (anchors.some((a) => a.kind === 'river')) {
      waterFeatureMode = 'through_river';
    } else if (hasHarborLandmark || promptMentionsWater) {
      if (hasHarborLandmark || /弯月|海湾|海港|港都|临海|harbor|bay/i.test(rawPrompt) || settlementKind === 'port') {
        waterFeatureMode = 'coastal_harbor';
        morphology = 'crescent_harbor';
      } else if (/运河|水城|威尼斯|canal/i.test(rawPrompt)) {
        waterFeatureMode = 'canal_network';
      } else if (/河心岛|江心洲|island/i.test(rawPrompt)) {
        waterFeatureMode = 'river_island';
      } else {
        waterFeatureMode = 'through_river';
      }
    } else if (isFortress) {
      waterFeatureMode = 'moat_ring';
      includeMoat = true;
    } else {
      waterFeatureMode = 'none';
    }
  }
  // A specifically authored harbour requires a shore, never a random river.
  if(hasHarborLandmark && !blueprint?.spatialPlan && waterFeatureMode==='none'){
    waterFeatureMode='coastal_harbor';
    morphology='crescent_harbor';
  }
  if (waterFeatureMode==='moat_ring' && wallRings>0) includeMoat=true;

  const isImp = morphology === 'imperial_grid';
  const rxRatio =
    isImp && cityScale === 'megacity'
      ? 0.272
      : cityScale === 'megacity'
        ? 0.288
        : cityScale === 'grand_city'
          ? 0.34
          : 0.29;
  const ryRatio =
    isImp && cityScale === 'megacity'
      ? 0.386
      : cityScale === 'megacity'
        ? 0.390
        : cityScale === 'grand_city'
          ? 0.35
          : 0.30;

  return {
    settlementKind,
    morphology,
    wallRings,
    waterFeatureMode,
    includeMoat,
    cityScale,
    prosperity,
    metersPerUnit,
    hasHarborLandmark,
    blueprint,
    isRuralVillage,
    isFortress,
    eraPreset,
    seaAngleRad,
    seaEdge,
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
export const ROOF_PALETTES_BY_ZONE: Record<CityUrbanZoneArchetype, readonly string[]> = {
  slum_tenement: ['#8e7d6c', '#837465', '#978673', '#807264', '#8b7a69'],
  noble_wealthy: ['#a3a8a5', '#b2ab9d', '#98a1a5', '#b9b1a2', '#959ea2'],
  commercial_bustling: ['#b87d5e', '#c38867', '#ac7356', '#be8363', '#a66e53'],
  royal_civic: ['#c1a47b', '#b5926d', '#c7ad86', '#ae8d6a', '#ba9a74'],
  workshop_harbor: ['#917763', '#876e5c', '#9b816c', '#836c5b', '#937a65'],
  residential_middle: ['#b28a6c', '#a67f62', '#bc9475', '#9e785e', '#ab8365'],
};

export const LANDMARK_COLOR_BY_CATEGORY: Record<
  CityLandmarkCategory,
  { accent: string; roof: string }
> = {
  palace: { accent: '#c4a478', roof: '#c4a379' },
  alchemy_guild: { accent: '#b3a396', roof: '#aba09a' },
  adventurer_guild: { accent: '#c4966e', roof: '#bc8d68' },
  inn: { accent: '#c29873', roof: '#b88e6b' },
  tavern: { accent: '#c39577', roof: '#bc8e70' },
  cathedral: { accent: '#c7b494', roof: '#c2b092' },
  academy: { accent: '#a8afa9', roof: '#a2aba7' },
  market: { accent: '#c48d6e', roof: '#bc8567' },
  smith: { accent: '#b8a390', roof: '#b19b88' },
  library: { accent: '#b0ada1', roof: '#a8a79c' },
  harbor: { accent: '#aab6b8', roof: '#a4b0b2' },
  black_market: { accent: '#b0a49a', roof: '#aaa097' },
  guardhouse: { accent: '#b0a698', roof: '#a79e90' },
  hospital: { accent: '#a9b3a3', roof: '#a2ac9d' },
  station: { accent: '#b2a89a', roof: '#a89f92' },
  custom: { accent: '#bfa584', roof: '#b89d7d' },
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
  haussmann_baroque: ['星形广场','滨河大道','歌剧院区','花园区'],
  japanese_castletown: ['本丸','武家地','町人街','寺町'],
  soviet_mikrorayon: ['中央绿地','文化宫','工人新村','运动公园'],
  modern_metropolis: ['中央商务区','都会公园','市民广场','商业街'],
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
    '港务督署高台区',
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
};

export const FORTRESS_DISTRICTS: readonly string[] = [
  '内堡指挥区',
  '演武校场区',
  '精锐兵营区',
  '军械锻造坊',
  '辎重粮草库',
  '外堡哨卫区',
];

export function sanitizeDryDistrictNames(
  names: readonly string[],
  hasOpenWater: boolean,
  isUserSpecified: boolean,
): readonly string[] {
  if (hasOpenWater || isUserSpecified) return names;
  return names.map((nm) =>
    nm
      .replace(/河畔港务/g, '百工锻造')
      .replace(/白帆港务/g, '车马商驿')
      .replace(/河畔|港务|临海|码头/g, '百工'),
  );
}

const TWO_PI = Math.PI * 2;

export function normalizeAngle(a: number): number {
  let x = a;
  if (x > Math.PI || x <= -Math.PI) {
    x = (((x + Math.PI) % TWO_PI) + TWO_PI) % TWO_PI - Math.PI;
    if (x <= -Math.PI) x += TWO_PI;
  }
  return x;
}

export const EMPTY_POLY: Vec2[] = (() => {
  const a: Vec2[] = [[0, 0]];
  a.length = 0;
  return a;
})();

export function nowHighResMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

const INV_2_POW_32 = 2.3283064365386963e-10;

 // exact 2^-32

/** Zero-closure, bit-exact xoshiro128** + streaming cyrb128 PRNG for hot per-block building synthesis. */
export class FastXoshiroPrng implements Prng {
  seed = '';
  s0 = 0x9e3779b9;
  s1 = 0x243f6a88;
  s2 = 0xb7e15162;
  s3 = 0x6a09e667;

  static fromSeed(seed: string): FastXoshiroPrng {
    const normalizedSeed = seed.length > 0 ? seed : 'default-world-seed';
    const p = new FastXoshiroPrng();
    p.seed = normalizedSeed;
    p.reseedFromPrefix(1779033703, 3144134277, 1013904242, 2773480762, normalizedSeed, '');
    return p;
  }

  static hashPrefix(prefix: string): [number, number, number, number] {
    let h1 = 1779033703;
    let h2 = 3144134277;
    let h3 = 1013904242;
    let h4 = 2773480762;
    for (let i = 0; i < prefix.length; i += 1) {
      const k = prefix.charCodeAt(i);
      h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
      h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
      h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
      h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
    }
    return [h1, h2, h3, h4];
  }

  reseedFromPrefix(bh1: number, bh2: number, bh3: number, bh4: number, mid: string, suffix: string): void {
    let h1 = bh1;
    let h2 = bh2;
    let h3 = bh3;
    let h4 = bh4;
    for (let i = 0; i < mid.length; i += 1) {
      const k = mid.charCodeAt(i);
      h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
      h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
      h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
      h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
    }
    for (let i = 0; i < suffix.length; i += 1) {
      const k = suffix.charCodeAt(i);
      h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
      h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
      h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
      h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
    }
    h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
    h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
    h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
    h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
    const s0 = h1 ^ h2 ^ h3 ^ h4;
    const s1 = h2 ^ h1;
    const s2 = h3 ^ h1;
    const s3 = h4 ^ h1;
    if ((s0 | s1 | s2 | s3) === 0) {
      this.s0 = 0x9e3779b9 | 0;
      this.s1 = 0x243f6a88;
      this.s2 = 0xb7e15162 | 0;
      this.s3 = 0x6a09e667;
    } else {
      this.s0 = s0;
      this.s1 = s1;
      this.s2 = s2;
      this.s3 = s3;
    }
  }

  next(): number {
    const s1 = this.s1;
    const m = Math.imul(s1, 5);
    const result = Math.imul((m << 7) | (m >>> 25), 9);
    const t = s1 << 9;
    const s2 = this.s2 ^ this.s0;
    const s3 = this.s3 ^ s1;
    this.s1 = s1 ^ s2;
    this.s0 = this.s0 ^ s3;
    this.s2 = s2 ^ t;
    this.s3 = (s3 << 11) | (s3 >>> 21);
    return (result >>> 0) * INV_2_POW_32;
  }

  range(min: number, max: number): number {
    const s1 = this.s1;
    const m = Math.imul(s1, 5);
    const result = Math.imul((m << 7) | (m >>> 25), 9);
    const t = s1 << 9;
    const s2 = this.s2 ^ this.s0;
    const s3 = this.s3 ^ s1;
    this.s1 = s1 ^ s2;
    this.s0 = this.s0 ^ s3;
    this.s2 = s2 ^ t;
    this.s3 = (s3 << 11) | (s3 >>> 21);
    return min + (result >>> 0) * INV_2_POW_32 * (max - min);
  }

  chance(probability: number): boolean {
    if (probability <= 0) return false;
    if (probability >= 1) return true;
    const s1 = this.s1;
    const m = Math.imul(s1, 5);
    const result = Math.imul((m << 7) | (m >>> 25), 9);
    const t = s1 << 9;
    const s2 = this.s2 ^ this.s0;
    const s3 = this.s3 ^ s1;
    this.s1 = s1 ^ s2;
    this.s0 = this.s0 ^ s3;
    this.s2 = s2 ^ t;
    this.s3 = (s3 << 11) | (s3 >>> 21);
    return (result >>> 0) * INV_2_POW_32 < probability;
  }

  nextInt(min: number, max: number): number {
    const lo = (min | 0) === min && min <= max ? min : Math.ceil(min < max ? min : max);
    const hi = (max | 0) === max && min <= max ? max : Math.floor(min < max ? max : min);
    if (lo >= hi) return lo;
    const s1 = this.s1;
    const m = Math.imul(s1, 5);
    const result = Math.imul((m << 7) | (m >>> 25), 9);
    const t = s1 << 9;
    const s2 = this.s2 ^ this.s0;
    const s3 = this.s3 ^ s1;
    this.s1 = s1 ^ s2;
    this.s0 = this.s0 ^ s3;
    this.s2 = s2 ^ t;
    this.s3 = (s3 << 11) | (s3 >>> 21);
    return lo + (((result >>> 0) * INV_2_POW_32 * (hi - lo + 1)) | 0);
  }

  pick<T>(items: readonly T[]): T {
    if (items.length === 0) throw new Error('Cannot pick from an empty array.');
    return items[Math.floor(this.next() * items.length)];
  }

  shuffle<T>(items: readonly T[]): T[] {
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i -= 1) {
      const j = Math.floor(this.next() * (i + 1));
      const tmp = copy[i];
      copy[i] = copy[j];
      copy[j] = tmp;
    }
    return copy;
  }

  fork(domain: string): Prng {
    return FastXoshiroPrng.fromSeed(`${this.seed}::${domain}`);
  }
}
