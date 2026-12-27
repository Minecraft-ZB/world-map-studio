/**
 * World Map Studio — Deep Per-City Worldbook Query & Long-Entry Multi-District Extraction Engine
 *
 * Pure TypeScript, zero DOM / React dependencies.
 */

import {
  extractCompassHint,
  extractPopulationCount,
  maskNegatedClauses,
  parseChineseNumeral,
  smartTruncateLandmarkName,
  stripPeripheralCityReferences,
} from '../../generators/cityBlueprintParser';
import type {
  CityLandmarkRingHint,
  CityMorphology,
  CityProsperityTier,
  CityScaleTier,
  CityWallRingCount,
  CityWaterFeatureMode,
} from '../../schema';
import {
  type WorldbookAnchorKind,
  type WorldbookIndexedEntry,
  type WorldbookCityLandmarkHint,
  type WorldbookCityStreetHint,
  type WorldbookCityQueryResult,
  type WorldbookGeoIndex,
  DEFAULT_CITY_QUERY_MAX_ENTRIES,
  MAX_CITY_AGGREGATED_CHARS,
  GENERIC_NON_PLACE_WORDS,
  clamp,
  normalizeNameKey,
  stripParentheticalTags,
} from './types';
import {
  LANDMARK_HEAD_SUFFIX_RULES,
  LINEAR_WONDER_SUFFIX_RE,
  SETTLEMENT_SUFFIX_RE,
  STREET_NAME_EXTRACT_RE,
  STREET_NOISE_RE,
  STREET_GENERIC_ONLY_RE,
  POLITY_SEGMENT_SUFFIX_RE,
  TRAILING_META_SEGMENT_RE,
  GENERIC_CITY_PREFIX_OR_EPITHET_RE,
  SECTION_OVERVIEW_HEADING_RE,
  NON_PHYSICAL_FEATURE_NAME_RE,
  stripCityMapSuffixes,
  isCityNoiseTitle,
  countOccurrences,
  inferMonumentalStreetStyleFromName,
  inferStreetWidthMetersFromStyle,
  inferStreetKindFromName,
  extractStreetEndpointsFromText,
  stripNeighborLandmarkClausesForCompass,
  inferLandmarkCategory,
  inferLandmarkRingHint,
  extractFirstCleanSentence,
  buildCityStemCandidates,
  cleanCityFeatureName,
  parseDistrictHeadingLine,
  findColonOutsideBrackets,
  splitOutsideParens,
  inferDistrictRingFromSemantics,
  inferLandmarkRingFromCategory,
  STRUCTURED_LANDMARK_FIELD_RE,
  STRUCTURED_STREET_FIELD_RE,
  STRUCTURED_HYDRO_FIELD_RE,
  sanitizeShortLandmarkToken,
} from './landmarkClassifier';
import { buildCityBlueprintPromptAndZones } from './promptFormatter';

/**
 * Deeply aggregates ALL relevant `cities`, `landmarks`, and `polities` entries for a
 * specific city (default up to 36 entries / ~12,000 chars — NEVER truncating at 8 entries / 2800 chars).
 * Recursively strips map suffixes (`内部详图`/`街道图`/`城池图`/`平面图`/`详图` etc.),
 * merges optional `parentSettlementName` scoring, filters out cross-country comparison / price-list /
 * meta-table noise entries, and strips redundant polity/city/district prefixes from landmarks & streets.
 */
import { collectSpatialPlan, readPremises } from './spatialPlan';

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
  const ownsTitle = (entry: WorldbookIndexedEntry) => {
    const heading=entry.cleanTitle.trim().split(/[-—–：:/／|｜]/).at(-1) ?? '';
    return normalizeNameKey(heading)===normalizeNameKey(strippedCity) ||
      normalizeNameKey(entry.content.split(/[:：\n]/,1)[0])===normalizeNameKey(strippedCity);
  };
  const premises=scored.find(({entry})=>entry.bucket==='landmarks' && ownsTitle(entry))?.entry;
  const scoped=premises && !scored.some(({entry})=>entry.bucket==='cities' && ownsTitle(entry))
    ? scored.filter(({entry})=>ownsTitle(entry)) : scored;
  const totalMatchedCount = scoped.length;
  const matchedEntries = scoped.slice(0, maxEntries).map((s) => s.entry);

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
  const { positiveText: positiveCorpus } =
    maskNegatedClauses(combinedCorpus);

  // Regional references remain searchable, but a river in a province is not
  // evidence for every place mentioned by that entry. Only passages owned by
  // this settlement may override its measured boundary on the parent map.
  const ownerKey=normalizeNameKey(strippedCity);
  const localEntries=matchedEntries.filter(entry=>ownsTitle(entry) ||
    (ownerKey && entry.cleanTitle.split(/[-—–：:/／|｜]/).some(part=>{
      const name=normalizeNameKey(part.replace(/（.*?）|\(.*?\)/g,'').replace(/^(?:王都|帝都|首都|都城)/,''));
      return name===ownerKey || (name.startsWith(ownerKey) && /^(?:城市|地理|水系|街区|城镇|总览|区划|地图|城区|交通)/.test(name.slice(ownerKey.length)));
    })));
  const localText=localEntries.map(e=>e.content.slice(0,12000)).join('\n');
  const { positiveText:waterCorpus,negatedSpans:corpusNegatedSpans }=maskNegatedClauses(localText);
  const isInlandNoSea =
    /(?:内陆无海|无海|不临海|不靠海|远离海岸|非沿海|深居内陆|内陆腹地|内陆(?:城市|王都|帝都|首都|城池)|no\s+sea|landlocked)/i.test(
      localText,
    );
  const hasTerraceClue =
    /(?:台地|高地|阶梯|层台|台城|坡地|依山而建|高低错落|高差|起伏|丘陵|highland|terrace|hilltop|tiered)/i.test(
      positiveCorpus,
    );
  const hasRiverClue =
    /(?:[河江川](?:流|道)?(?:绕经|绕行|穿城|横穿|流经|贯穿|穿过|自.{0,12}贯穿)|穿城(?:而过的)?[大小]?[河江川]|跨河大桥|河道穿城|河畔|河岸|运河|河港码头|\briver\b|\bcanal\b)/i.test(waterCorpus);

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
  if (/(?:纵横运河|运河网|水城|运河交错|canal\s*network)/i.test(waterCorpus)) {
    suggestedWaterMode = 'canal_network';
  } else if (/(?:河心岛|江心岛|分流岛|river\s*island)/i.test(waterCorpus)) {
    suggestedWaterMode = 'river_island';
  } else if (!isInlandNoSea &&
    /(?:弯月港|海湾|海港|深水港|商港|远洋码头|防波堤|出海口|海岸线|coastal\s*harbor)/i.test(waterCorpus)) {
    suggestedWaterMode = 'coastal_harbor';
  } else if (hasRiverClue) {
    suggestedWaterMode = 'through_river';
  } else if (/(?:护城河|环城河|环城水渠|moat)/i.test(waterCorpus)) {
    suggestedWaterMode = 'moat_ring';
  } else if (corpusNegatedSpans.some(sp=>/(?:运河|河流|大河|河道|水系|护城河|canal|river)/i.test(sp))) {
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
    if (/摘录自|合并自|来源[:：]|混合条目/.test(raw)) return;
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

  const spatialPlan = collectSpatialPlan(matchedEntries, landmarks, namedStreetHints, districts,localText);
  if (premises && scoped !== scored) {
    spatialPlan.premises=readPremises(strippedCity,premises,inferLandmarkCategory(strippedCity,''));
    landmarks.splice(0,landmarks.length,{name:strippedCity,category:spatialPlan.premises.category,
      sourceEntryUid:premises.uid});
    namedStreetHints.length=0;
    districts.length=0;
    spatialPlan.wards=[];
    delete spatialPlan.below;
  }
  streets.splice(0, streets.length, ...namedStreetHints.map(st => st.name));
  if (spatialPlan.below) {
    const i = districts.indexOf(spatialPlan.below);
    if (i >= 0) districts.splice(i, 1);
  }
  if (!explicitWallRingMatch && spatialPlan.extramural && (spatialPlan.walls.length || hasInnerRing)) {
    suggestedWallRings = hasInnerRing || spatialPlan.walls.length > 1 ? 2 : 1;
  }
  if (/(?:运河|水道|河渠).{0,12}(?:纵横|交错|成网|密布)|canal network/i.test(waterCorpus) &&
      suggestedMorphology !== 'crescent_harbor') {
    suggestedWaterMode = 'canal_network';
    if (suggestedMorphology !== 'imperial_grid') suggestedMorphology = 'canal_venice';
  }
  const { promptForBlueprint, districtZones } = buildCityBlueprintPromptAndZones({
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
  });

  return {
    cityName: targetClean,
    matchedEntries,
    totalMatchedCount,
    spatialPlan,
    aggregatedText,
    promptForBlueprint,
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
