/**
 * World Map Studio — Worldbook-to-CityBlueprint Canonical Mapper
 * (`src/adapters/worldbookCityMapper.ts`)
 *
 * Pure TypeScript, zero React / DOM dependencies.
 * Moved out of `src/state/useMapStudio.ts` (XMOD-02) to preserve clean layer boundaries:
 * maps a `WorldbookCityQueryResult` directly into a lore-authentic `CityBlueprintSpec`
 * with ZERO fake built-in preset names, preserving real districts, district zone archetypes,
 * and per-tier landmark / street bindings.
 */

import {
  CITY_LANDMARK_CATEGORY_META,
  normalizeCityBlueprintSpec,
  parseCityBlueprintPrompt,
} from '../generators/cityBlueprintParser';
import type {
  CityBlueprintSpec,
  CityLandmarkCategory,
  CityLandmarkSpec,
  CityNamedStreetSpec,
  CityStackMode,
  CityTierSpec,
  SettlementKind,
} from '../schema';
import {
  stripCityMapSuffixes,
  type WorldbookCityLandmarkHint,
  type WorldbookCityQueryResult,
  type WorldbookCityStreetHint,
} from './worldbookGeoIndexer';

function inferLandmarkDistrictHintFromWorldbook(
  lm: WorldbookCityLandmarkHint,
  fallbackDefault: CityLandmarkSpec['districtHint'],
): CityLandmarkSpec['districtHint'] {
  if (lm.districtHint) return lm.districtHint;
  const text = `${lm.name} ${lm.summary ?? ''}`;
  if (/(?:地下|暗渠|暗市|黑市|下城|贫民|underworld|sewer|crypt)/i.test(text)) {
    return 'underworld';
  }
  if (/(?:城门|关隘|瓮城|外郭|gate|bastion)/i.test(text)) {
    return 'gate';
  }
  if (/(?:码头|港口|海港|河畔|河岸|运河|船坞|港务|waterfront|harbor|dock|canal|river)/i.test(text)) {
    return 'waterfront';
  }
  if (/(?:工坊|锻造|铁匠|炉|船厂|厂区|workshop|forge|foundry)/i.test(text)) {
    return 'workshop';
  }
  if (/(?:商贸|商业|集市|市集|商会|商栈|交易所|市场|market|commercial|bazaar)/i.test(text)) {
    return 'commercial';
  }
  if (/(?:住宅|民居|居民|市井|苑邸|庄园|贵族|residential|noble|manor)/i.test(text)) {
    return 'residential';
  }
  if (lm.ringHint === 'palace' || /(?:皇宫|王宫|帝宫|宫城|宫廷|圣殿|学府|核心|royal|palace|core)/i.test(text)) {
    return 'core';
  }
  return fallbackDefault;
}

function pickPreferredTierIdForWorldbookStreet(
  tiers: readonly CityTierSpec[],
  stHint: WorldbookCityStreetHint,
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

  if (stHint.tierId && tiers.some((t) => t.id === stHint.tierId)) {
    return stHint.tierId;
  }

  const text = `${stHint.tierHint ?? ''} ${stHint.name} ${stHint.summary ?? ''}`;
  // Explicit underground cue (only when underground tier exists)
  if (underground.length > 0 && /(?:b\d+|地下|暗渠|地底|下水道|暗道|underground|subterranean|sewer)/i.test(text)) {
    return underground[underground.length - 1].id;
  }
  // Explicit upper/palace/skywalk cue
  if (aboveGround.length >= 2) {
    if (/(?:3f|三层|顶层|天廊|空中长廊|天桥|宫城|royal|palace|uppermost|top)/i.test(text) || stHint.ringHint === 'palace') {
      return top.id;
    }
    if (
      /(?:2f|二层|中层|上城|高台|高架|stack|viaduct|upper|terrace|inner)/i.test(text) ||
      stHint.style === 'viaduct' ||
      stHint.ringHint === 'inner'
    ) {
      return mid.id;
    }
  }
  return ground.id;
}

function pickPreferredTierIdForWorldbookLandmark(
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

/**
 * Builds a clean, lore-authentic `CityBlueprintSpec` directly from a matched
 * `WorldbookCityQueryResult` with ZERO fake built-in preset names (`presetId` cleared).
 */
export function buildCityBlueprintFromWorldbookQuery(
  queryRes: WorldbookCityQueryResult,
  options: {
    cityTitle: string;
    settlementKind: SettlementKind;
    preferredStackMode?: CityStackMode;
  },
): CityBlueprintSpec {
  const cleanTitle =
    stripCityMapSuffixes(options.cityTitle) ||
    options.cityTitle.trim() ||
    queryRes.cityName;
  const displayTitle = options.cityTitle.trim() || cleanTitle;
  const nextPrompt = queryRes.promptForBlueprint || queryRes.aggregatedText;

  // Respect explicit caller `preferredStackMode`; default strictly to `'single'`
  // (never silently inflate flat cities into multi-tier stacks).
  const resolvedPreferredStackMode: CityStackMode =
    options.preferredStackMode ?? 'single';

  const parsed = parseCityBlueprintPrompt(nextPrompt, {
    title: cleanTitle,
    settlementKind: options.settlementKind,
    preferredStackMode: resolvedPreferredStackMode,
  });

  // Populate landmarks strictly from real worldbook entries (never fallback to fake preset names)
  const realLandmarks: CityLandmarkSpec[] = [];
  const seenLmKeys = new Set<string>();
  let lmSeq = 1;

  for (const lm of queryRes.landmarks) {
    const cleanName = lm.name.trim();
    const key = cleanName.toLowerCase();
    if (!cleanName || seenLmKeys.has(key)) continue;
    seenLmKeys.add(key);
    const meta = CITY_LANDMARK_CATEGORY_META[lm.category];
    realLandmarks.push({
      id: `wb_lm_${lmSeq++}`,
      name: cleanName,
      category: lm.category,
      tierId: pickPreferredTierIdForWorldbookLandmark(parsed.tiers, lm.category),
      size: meta?.defaultSize ?? 'medium',
      districtHint: inferLandmarkDistrictHintFromWorldbook(lm, meta?.defaultDistrict),
      ...(lm.ringHint ? { ringHint: lm.ringHint } : {}),
      summary: lm.summary ?? meta?.defaultSummary,
    });
  }

  // Only if worldbook yielded no explicit landmarks, adopt parsed landmarks that literally appear in the worldbook prompt
  if (realLandmarks.length === 0 && nextPrompt) {
    const promptLower = nextPrompt.toLowerCase();
    for (const plm of parsed.landmarks) {
      const cleanName = plm.name.trim();
      const key = cleanName.toLowerCase();
      if (!cleanName || seenLmKeys.has(key) || !promptLower.includes(key)) continue;
      seenLmKeys.add(key);
      realLandmarks.push({
        ...plm,
        id: `wb_lm_${lmSeq++}`,
      });
    }
  }

  const realStreets: CityNamedStreetSpec[] = [];
  const seenStreetKeys = new Set<string>();
  const groundTierId =
    (parsed.tiers.find((t) => t.zIndex === 0) ?? parsed.tiers[0])?.id ?? 'floor-1f';
  let stSeq = 1;

  if (queryRes.namedStreetHints && queryRes.namedStreetHints.length > 0) {
    for (const stHint of queryRes.namedStreetHints) {
      const clean = stHint.name.trim();
      const key = clean.toLowerCase();
      if (!clean || seenStreetKeys.has(key)) continue;
      seenStreetKeys.add(key);
      const stStyle = stHint.style && stHint.style !== 'normal' ? stHint.style : undefined;
      realStreets.push({
        id: `wb_st_${stSeq++}`,
        name: clean,
        tierId: pickPreferredTierIdForWorldbookStreet(parsed.tiers, stHint),
        kind: stHint.kind ?? (realStreets.length === 0 || stStyle ? 'arterial' : 'street'),
        ...(stStyle ? { style: stStyle } : {}),
        ...(stHint.connectsFrom ? { connectsFrom: stHint.connectsFrom } : {}),
        ...(stHint.connectsTo ? { connectsTo: stHint.connectsTo } : {}),
        ...(stHint.widthMeters !== undefined ? { widthMeters: stHint.widthMeters } : {}),
        ...(stHint.summary ? { summary: stHint.summary } : {}),
      });
    }
  } else {
    for (const stName of queryRes.streets) {
      const clean = stName.trim();
      const key = clean.toLowerCase();
      if (!clean || seenStreetKeys.has(key)) continue;
      seenStreetKeys.add(key);
      realStreets.push({
        id: `wb_st_${stSeq++}`,
        name: clean,
        tierId: groundTierId,
        kind: realStreets.length === 0 ? 'arterial' : 'street',
      });
    }
  }

  const normalized = normalizeCityBlueprintSpec(
    {
      title: displayTitle,
      settlementKind: options.settlementKind,
      stackMode:
        options.preferredStackMode === 'single' ? 'single' : parsed.stackMode,
      tiers: parsed.tiers,
      morphology: queryRes.suggestedMorphology ?? parsed.morphology,
      wallRings:
        queryRes.suggestedWallRings !== undefined
          ? queryRes.suggestedWallRings
          : parsed.wallRings,
      waterFeatureMode: queryRes.suggestedWaterMode ?? parsed.waterFeatureMode,
      cityScale: queryRes.suggestedCityScale ?? parsed.cityScale,
      prosperity: queryRes.suggestedProsperity ?? parsed.prosperity,
      landmarks: realLandmarks,
      namedStreets: realStreets,
      ...(queryRes.districts.length > 0 ? { districts: queryRes.districts } : {}),
      ...(queryRes.districtZones && Object.keys(queryRes.districtZones).length > 0
        ? { districtZones: queryRes.districtZones }
        : {}),
      rawPrompt: nextPrompt,
    },
    {
      title: displayTitle,
      settlementKind: options.settlementKind,
    },
  );
  delete normalized.presetId;
  return normalized;
}
