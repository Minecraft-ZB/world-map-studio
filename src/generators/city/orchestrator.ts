import { trimBankLots } from './surveyQuays';
import { generatePatternCity } from '../patternCityEngine';
import { planCity } from './cityPlan';
import { metroScale } from '../../engine/metro';
/**
 * World Map Studio — Organic City Engine: Step 10 — Top-Level Plugin Entry Point (`generateSettlementStreetMap`)
 * (`src/generators/city/orchestrator.ts`)
 *
 * Pure TypeScript — ZERO React, ZERO DOM, ZERO browser globals.
 */

import {
  createDefaultBuildingZLayers,
  createDefaultWorldZLayers,
  type MapScaleKind,
  type ZLayer,
} from '../../schema/atlas';
import type {
  CityBlueprintSpec,
  CityLandmarkSpec,
  CityTierSpec,
  StreetBlockZone,
  StreetDistrictLabel,
  StreetLayoutScene,
  StreetSegment,
} from '../../schema/engine-contract';
import {
  createDefaultCoordinateSystem,
  createDefaultGeneratorParams,
  createDefaultLayerVisibility,
  createEmptyOverrides,
  CURRENT_SCHEMA_VERSION,
  DEFAULT_COORDINATE_HEIGHT,
  DEFAULT_COORDINATE_WIDTH,
  DOCUMENT_FORMAT,
  type GeneratorParams,
  type MapDocumentV1,
  type SettlementKind,
  type Vec2,
} from '../../schema/types';
import {
  CITY_BLUEPRINT_EXTENSION_KEY,
  STREET_LAYOUT_EXTENSION_KEY,
  STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY,
} from '../../engine/generator';
import { clamp, dist, polygonCentroid } from '../../engine/geometry';
import type { MapGeneratorContext, MapGeneratorPlugin } from '../../engine/registry';
import { PREMISES_METERS_PER_UNIT } from '../../schema/atlas';
import { floatingCity } from './floating';
import { modernCity } from './modern';
import { buildPremises } from './premises';
import { deepClone } from '../../engine/utils';
import { computeDefaultTierRadiusRatio, normalizeCityBlueprintSpec } from '../cityBlueprintParser';
import {
  FastXoshiroPrng,
  getSettlementMetersPerUnit,
  mToUClamped,
  r2,
  resolveCityConfig,
  type ResolvedCityConfig,
  roundPt,
  SETTLEMENT_STREET_GENERATOR_ID,
  stripClosingDuplicate,
} from './shared';
import {
  buildPolyCache,
  pointInOpenPolyXY,
  pointInPolyCache,
  polyCacheSegCloserThan,
  polyCacheWithinDist,
} from './geometry';
import {
  buildRibbonPolygon,
  estimateRibbonHalfWidths,
  offsetRadialRing,
  pointInAnyWater,
  polylineLength,
  simplifyRdp,
} from './polylineOps';
import { placeTierLandmarksAndClaimParcels } from './landmarksAndPlazas';
import { bindNamedStreets, buildForecourtPlazasAndBridgeheads } from './namedStreetsAndBridges';
import { serveTrams } from './railAccess';
import { enforceWallRoadContract } from './wallRoadContract';
import { finalizeStreetLayoutBuildings } from './fineBuildingSynthesizer';
import {
  buildCityByMorphology,
  buildUnderworldTierBundle,
  buildUpperTierBundle,
  type BuiltTierBundle,
  computeAlignedVerticalLinks,
} from './landmarksAndMultiTier';

/* -------------------------------------------------------------------------- */
/* 12. Plugin Entry Point (`generateSettlementStreetMap`)                     */
/* -------------------------------------------------------------------------- */
function clipStreetsOutsidePlinth(
  streets: readonly StreetSegment[],
  plinthCache: ReturnType<typeof buildPolyCache>,
): StreetSegment[] {
  const out: StreetSegment[] = [];
  for (const st of streets) {
    if (st.elevated || st.points.length < 2) {
      out.push(st);
      continue;
    }
    let segPieces: Vec2[][] = [];
    let cur: Vec2[] = [];
    for (let pi = 1; pi < st.points.length; pi += 1) {
      const a = st.points[pi - 1];
      const b = st.points[pi];
      const dLen = dist(a, b);
      const steps = Math.max(2, Math.ceil(dLen / 6));
      for (let s = 0; s <= steps; s += 1) {
        const t = s / steps;
        const px = a[0] + (b[0] - a[0]) * t;
        const py = a[1] + (b[1] - a[1]) * t;
        const insidePlinth = pointInPolyCache(px, py, plinthCache);
        if (!insidePlinth) {
          if (cur.length === 0 || dist(cur[cur.length - 1], [px, py]) > 0.8) {
            cur.push(roundPt([px, py]));
          }
        } else if (cur.length >= 2) {
          if (polylineLength(cur) >= 8) segPieces.push(cur);
          cur = [];
        } else {
          cur = [];
        }
      }
    }
    if (cur.length >= 2 && polylineLength(cur) >= 8) segPieces.push(cur);
    segPieces = segPieces.map((pts) => (pts.length > 4 ? simplifyRdp(pts, 0.35).map(roundPt) : pts));
    if (segPieces.length === 1) {
      out.push({ ...st, points: segPieces[0] });
    } else {
      for (let k = 0; k < segPieces.length; k += 1) {
        out.push({
          ...st,
          id: `${st.id}-p${k}`,
          points: segPieces[k],
        });
      }
    }
  }
  return out;
}

export function generateSettlementStreetMap(
  ctx: MapGeneratorContext,
): MapDocumentV1 {
  const requested = ctx.cityBlueprint;
  if (requested && requested.cityModel !== 'floating' && !requested.spatialPlan?.premises &&
      (!ctx.scaleKind || ctx.scaleKind === 'settlement') && (
        requested.urbanPattern || requested.morphologySubtype ||
        ['haussmann_baroque','japanese_castletown','soviet_mikrorayon','modern_metropolis'].includes(requested.morphology ?? '')
      )) {
    const city=generatePatternCity(ctx);
    city.extensions['wms.layoutSource']={version:1};
    city.extensionsUsed=[...new Set([...city.extensionsUsed,'wms.layoutSource'])].sort();
    return ctx.cityPlan ? planCity(city,ctx.cityPlan).document : city;
  }
  const hasBlueprint = ctx.cityBlueprint !== undefined;
  const rawTitle = ctx.title?.trim() || ctx.cityBlueprint?.title?.trim() || '城镇街道详图';
  const normalizedBlueprint: CityBlueprintSpec | undefined = hasBlueprint
    ? normalizeCityBlueprintSpec(ctx.cityBlueprint, {
        title: rawTitle,
        settlementKind: ctx.settlementKind,
      })
    : undefined;

  const settlementKind: SettlementKind =
    ctx.settlementKind ?? normalizedBlueprint?.settlementKind ?? 'city';
  const scaleKind: MapScaleKind = ctx.scaleKind ?? 'settlement';
  const width = Math.max(400, Math.round(ctx.childBounds?.width ?? DEFAULT_COORDINATE_WIDTH));
  const height = Math.max(300, Math.round(ctx.childBounds?.height ?? DEFAULT_COORDINATE_HEIGHT));

  const normalizedSeed = ctx.seed.trim().length > 0 ? ctx.seed.trim() : 'avalon-42';
  const defaultParams = createDefaultGeneratorParams();
  const mergedParams: GeneratorParams = {
    ...defaultParams,
    template: 'single-continent',
    cellCount: 240,
    seaLevel: 0,
    roughness: 0.04,
    moisture: 0.42,
    realmCount: 0,
    settlementDensity: 0,
    ...ctx.params,
  };
  const idRng = FastXoshiroPrng.fromSeed(normalizedSeed).fork('meta');
  const idHash = Math.floor(idRng.next() * 0xffffffff)
    .toString(16)
    .padStart(8, '0');
  const defaultTs = '2026-01-01T00:00:00Z';
  const coordinateSystem = createDefaultCoordinateSystem();
  const doc: MapDocumentV1 = {
    format: DOCUMENT_FORMAT,
    schemaVersion: CURRENT_SCHEMA_VERSION,
    meta: {
      id: `map_${idHash}`,
      title: rawTitle,
      description: '',
      author: '',
      tags: [mergedParams.template],
      license: 'CC-BY-4.0',
      createdAt: defaultTs,
      updatedAt: defaultTs,
      appVersion: '0.1.0',
    },
    coordinateSystem,
    generator: {
      engine: 'wms-core',
      engineVersion: '1.0.0',
      seed: normalizedSeed,
      params: mergedParams,
    },
    overrides: createEmptyOverrides(),
    view: {
      eraPreset: ctx.eraPreset,
      themeId: ctx.themeId ?? (ctx.backdrop ? 'tracing-overlay' : 'parchment-fantasy'),
      layerVisibility: createDefaultLayerVisibility(),
      viewport: { center: [width * 0.5, height * 0.5], zoom: 1 },
    },
    layers: {
      regions: [],
      realms: [],
      settlements: [],
      routes: [],
      annotations: [],
    },
    timeline: {
      base: {
        id: 'base',
        label: '初版世界',
        createdAt: defaultTs,
        parentSnapshotId: null,
        state: {
          overrides: createEmptyOverrides(),
          layers: {
            regions: [],
            realms: [],
            settlements: [],
            routes: [],
            annotations: [],
          },
        },
      },
      snapshots: [],
      activeSnapshotId: 'base',
      eventLog: [],
    },
    assets: {},
    extensionsUsed: [],
    extensions: {},
  };

  const modernMeters=metroScale(settlementKind,scaleKind,normalizedBlueprint,ctx.eraPreset);
  if(modernMeters && !ctx.themeId && !ctx.backdrop)doc.view.themeId='modern-atlas';
  const metersPerUnit = Math.max(
    0.01,
    ctx.metersPerUnit ?? modernMeters ??
      (normalizedBlueprint?.spatialPlan?.premises ? PREMISES_METERS_PER_UNIT : getSettlementMetersPerUnit(settlementKind, scaleKind, normalizedBlueprint?.cityScale)),
  );
  doc.scaleKind = scaleKind;
  doc.coordinateSystem.width = width;
  doc.coordinateSystem.height = height;
  doc.coordinateSystem.scale = { units: 'm', unitsPerLogicalUnit: metersPerUnit };
  // Keep authored plans in their survey projection. Generated and worldbook towns open in relief.
  if (scaleKind === 'settlement' && (!normalizedBlueprint || normalizedBlueprint.spatialPlan)) {
    doc.view.cityProjection = 'birdseye';
  }
  doc.view.viewport = { center: [width * 0.5, height * 0.5], zoom: 1 };
  if (ctx.backdrop !== undefined) {
    doc.view.backdrop = ctx.backdrop ? deepClone(ctx.backdrop) : null;
  }

  const anchors = (ctx.boundaryAnchors ?? []).filter(a=>
    !(a.kind==='railway' && normalizedBlueprint?.spatialPlan?.railAccess==='none'));
  const rng = FastXoshiroPrng.fromSeed(ctx.seed).fork('organic-city-v12').fork(settlementKind);
  const config = resolveCityConfig(
    settlementKind,
    normalizedBlueprint,
    anchors,
    metersPerUnit,
    rng,
    width,
    height,
    ctx.eraPreset,
  );
  if(ctx.survey)config.survey=ctx.survey;
  const placeBaseTitle = rawTitle.replace(/(?:街道详图|街道图|内部详图|详图)$/, '').trim() || rawTitle;

  const extUsed = new Set<string>(doc.extensionsUsed);
  const isMultiTier =
    normalizedBlueprint !== undefined &&
    normalizedBlueprint.stackMode !== 'single' &&
    normalizedBlueprint.tiers.length >= 2;

  const premises=normalizedBlueprint?.spatialPlan?.premises;
  const model=normalizedBlueprint?.cityModel ?? (
    ctx.eraPreset==='modern' && !isMultiTier && !normalizedBlueprint?.presetId &&
    ['city','capital','town','port'].includes(settlementKind) ? 'modern' : 'historic');
  const useModel=scaleKind==='settlement' && model!=='historic';
  if (useModel || (premises && settlementKind==='landmark')) {
    const bp=normalizedBlueprint ?? normalizeCityBlueprintSpec({title:rawTitle,settlementKind,cityModel:model});
    const {base,layouts}=!useModel ? buildPremises(doc,premises!,anchors,metersPerUnit)
      : model==='floating' ? floatingCity(doc,bp,rng)
      : modernCity(doc,bp,config,anchors,rng);
    doc.extensions[STREET_LAYOUT_EXTENSION_KEY]=base as unknown as Record<string,unknown>;
    // Single-surface plans already live in streetLayout. Duplicating one in
    // JSON would store every parcel and tree twice, even in zipped projects.
    if (Object.keys(layouts).length !== 1 || layouts.surface !== base) {
      doc.extensions[STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY]=layouts as unknown as Record<string,unknown>;
      extUsed.add(STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY);
    }
    doc.extensions[CITY_BLUEPRINT_EXTENSION_KEY]=deepClone(bp) as unknown as Record<string,unknown>;
    for(const k of [STREET_LAYOUT_EXTENSION_KEY,CITY_BLUEPRINT_EXTENSION_KEY]) extUsed.add(k);
  } else if (!isMultiTier) {
    const isBuildingScale = scaleKind === 'manor' || scaleKind === 'interior';
    doc.zLayers = isBuildingScale ? createDefaultBuildingZLayers() : createDefaultWorldZLayers();
    doc.view.activeZLayerId = isBuildingScale ? 'floor-1f' : 'surface';

    const built = buildCityByMorphology(
      settlementKind,
      placeBaseTitle,
      width,
      height,
      anchors,
      config,
      ctx.seed,
      rng,
    );
    if (config.survey?.reconstructed) trimBankLots(built.streetLayout);
    built.streetLayout.fineBuildingSeed = ctx.seed;

    if (normalizedBlueprint) {
      const singleTier = normalizedBlueprint.tiers[0];
      built.streetLayout.tierMeta = {
        layerId: singleTier.id,
        zIndex: singleTier.zIndex,
        label: singleTier.label,
        shortCode: singleTier.shortCode,
        stackMode: 'single',
        radiusRatio: 1.0,
        ...(built.streetLayout.wall?.outerRing
          ? { terraceOuterRing: deepClone(built.streetLayout.wall.outerRing) }
          : {}),
        ...(singleTier.role ? { role: singleTier.role } : {}),
      };
      const lmRng = FastXoshiroPrng.fromSeed(`${ctx.seed}::city-landmarks::${singleTier.id}`);
      built.streetLayout.landmarks ??= placeTierLandmarksAndClaimParcels(
        singleTier,
        normalizedBlueprint.landmarks,
        built.streetLayout,
        built.settlements,
        width,
        height,
        lmRng,
        built.streetLayout.wall?.outerRing ?? built.urbanBoundaryRing,
        built.ringRolesByBlockId,
        built.zonePlan ?? null,
      );
      bindNamedStreets(normalizedBlueprint.namedStreets.filter(ns => !built.streetLayout.streets.some(st=>st.name===ns.name)), built.streetLayout, lmRng);
      buildForecourtPlazasAndBridgeheads(built.streetLayout);

      doc.extensions[CITY_BLUEPRINT_EXTENSION_KEY] =
        deepClone(normalizedBlueprint) as unknown as Record<string, unknown>;
      extUsed.add(CITY_BLUEPRINT_EXTENSION_KEY);
    } else {
      // Dedicated default fortress landmarks (barracks/barbican guardhouse + inner keep) when no user blueprint landmarks were provided
      if (settlementKind === 'fortress') {
        const fortTier: CityTierSpec = { id: 'floor-1f', zIndex: 0, label: '1F 要塞层', shortCode: '1F' };
        const fortSpecs: CityLandmarkSpec[] = [
          {
            id: 'lm_fort_barracks',
            name: '要塞兵营与瓮城',
            category: 'guardhouse',
            tierId: 'floor-1f',
            size: 'large',
            districtHint: 'gate',
            summary: '重装守军驻扎的石砌兵营、军械库与瓮城演武场。',
          },
          {
            id: 'lm_fort_keep',
            name: '内堡主塔',
            category: 'palace',
            tierId: 'floor-1f',
            size: 'large',
            districtHint: 'core',
            summary: '俯瞰护城壕与四方箭楼的厚重石构指挥主堡。',
          },
        ];
        const lmRng = FastXoshiroPrng.fromSeed(`${ctx.seed}::fortress-landmarks`);
        built.streetLayout.landmarks = placeTierLandmarksAndClaimParcels(
          fortTier,
          fortSpecs,
          built.streetLayout,
          built.settlements,
          width,
          height,
          lmRng,
          built.streetLayout.wall?.outerRing ?? built.urbanBoundaryRing,
          built.ringRolesByBlockId,
          built.zonePlan ?? null,
        );
      }
      buildForecourtPlazasAndBridgeheads(built.streetLayout);
    }
    enforceWallRoadContract(built.streetLayout);
    if (normalizedBlueprint?.spatialPlan?.transit) serveTrams(built.streetLayout);
    finalizeStreetLayoutBuildings(
      built.streetLayout,
      width,
      height,
      built.urbanBoundaryRing,
      built.wallSegCaches,
    );

    doc.layers = {
      regions: [],
      realms: [],
      settlements: built.settlements,
      routes: built.routes,
      annotations: built.annotations,
    };
    doc.extensions[STREET_LAYOUT_EXTENSION_KEY] =
      built.streetLayout as unknown as Record<string, unknown>;
    extUsed.add(STREET_LAYOUT_EXTENSION_KEY);
  } else {
    const blueprint = normalizedBlueprint;
    const sortedTiers = [...blueprint.tiers].sort((a, b) => a.zIndex - b.zIndex);
    const surfaceTiers = sortedTiers.filter((t) => t.zIndex >= 0);
    const mainTier = surfaceTiers[0] ?? sortedTiers[0];
    const upperTiers = sortedTiers.filter((t) => t.zIndex > mainTier.zIndex);
    const tier2FSpec = upperTiers[0];
    const citadelPlinthRatio =
      blueprint.stackMode === 'tiered_citadel' && tier2FSpec
        ? clamp(
            tier2FSpec.radiusRatio ?? computeDefaultTierRadiusRatio(blueprint.stackMode, tier2FSpec.zIndex, surfaceTiers.length),
            0.48,
            0.85,
          )
        : undefined;
    const groundKind: SettlementKind =
      settlementKind === 'village' || settlementKind === 'town' ? 'city' : settlementKind;
    const groundConfig: ResolvedCityConfig = {
      ...config,
      isRuralVillage: false,
      isMultiTierGround: true,
      citadelPlinthRatio,
      morphology: config.morphology === 'crescent_harbor' ? 'organic_medieval' : config.morphology,
    };
    const groundBuilt = buildCityByMorphology(
      groundKind === 'port' ? 'city' : groundKind,
      placeBaseTitle,
      width,
      height,
      anchors,
      groundConfig,
      ctx.seed,
      rng,
    );
    if (config.survey?.reconstructed) trimBankLots(groundBuilt.streetLayout);
    const baseOuterRing = groundBuilt.streetLayout.wall?.outerRing ?? groundBuilt.urbanBoundaryRing;
    if (blueprint.stackMode === 'stacked_decks') {
      groundBuilt.streetLayout.groundTint = '#D8D5CE';
    }
    groundBuilt.streetLayout.tierMeta = {
      layerId: mainTier.id,
      zIndex: mainTier.zIndex,
      label: mainTier.label,
      shortCode: mainTier.shortCode,
      stackMode: blueprint.stackMode,
      radiusRatio: 1.0,
      terraceOuterRing: deepClone(baseOuterRing),
      ...(mainTier.role ? { role: mainTier.role } : {}),
    };
    if (!groundBuilt.streetLayout.precincts) groundBuilt.streetLayout.landmarks = [];
    groundBuilt.streetLayout.verticalLinks = [];

    const bundleByTierId = new Map<string, BuiltTierBundle>();
    bundleByTierId.set(mainTier.id, {
      tier: mainTier,
      streetLayout: groundBuilt.streetLayout,
      settlements: groundBuilt.settlements,
      routes: groundBuilt.routes,
      annotations: groundBuilt.annotations,
      terraceRing: baseOuterRing,
      ringRolesByBlockId: groundBuilt.ringRolesByBlockId,
      wallSegCaches: groundBuilt.wallSegCaches,
      zonePlan: groundBuilt.zonePlan ?? null,
    });

    let prevRing: Vec2[] = baseOuterRing;
    let prevRatio = 1.0;
    let plinthRing2F: Vec2[] | undefined;
    for (const tier of upperTiers) {
      const tierRng = FastXoshiroPrng.fromSeed(`${ctx.seed}::tier::${tier.id}`);
      const upper = buildUpperTierBundle(
        tier,
        blueprint.stackMode,
        groundKind,
        placeBaseTitle,
        width,
        height,
        baseOuterRing,
        prevRing,
        prevRatio,
        surfaceTiers.length,
        groundConfig,
        ctx.seed,
        tierRng,
      );
      bundleByTierId.set(tier.id, upper);
      if (!plinthRing2F && blueprint.stackMode === 'tiered_citadel') {
        plinthRing2F = upper.terraceRing;
      }
      prevRing = upper.terraceRing;
      prevRatio = upper.streetLayout.tierMeta?.radiusRatio ?? prevRatio;
    }

    // Wave 2 `[CITY-P0-3]`: On `tiered_citadel` 1F, strictly exclude ordinary urban blocks & open river inside 2F solid stone terrace base!
    if (plinthRing2F && plinthRing2F.length >= 4) {
      const plinthCache = buildPolyCache(plinthRing2F);
      const kept1FBlocks: StreetBlockZone[] = [];
      for (const blk of groundBuilt.streetLayout.blocks) {
        if (blk.kind === 'farm' || blk.kind === 'plaza' || blk.kind === 'park' || blk.polygon.length < 3) {
          kept1FBlocks.push(blk);
          continue;
        }
        const c = polygonCentroid(stripClosingDuplicate(blk.polygon));
        if (pointInPolyCache(c[0], c[1], plinthCache)) {
          continue;
        }
        kept1FBlocks.push(blk);
      }
      // Represent 2F's solid stone terrace plinth cleanly as a paved citadel plinth plaza on 1F
      kept1FBlocks.unshift({
        id: 'plaza-citadel-2f-plinth',
        kind: 'plaza',
        zoneArchetype: 'royal_civic',
        polygon: deepClone(plinthRing2F),
        buildings: [],
      });
      groundBuilt.streetLayout.blocks = kept1FBlocks;

      // Clip ALL non-elevated 1F streets cleanly outside 2F's solid stone terrace plinth so ZERO ghost streets cross the stone pedestal!
      const plinthOpen = stripClosingDuplicate(plinthRing2F);
      const clipped1FStreets: StreetSegment[] = clipStreetsOutsidePlinth(
        groundBuilt.streetLayout.streets,
        plinthCache,
      );
      // Add a crisp perimeter plinth-ring avenue outside 2F's stone base (clipped dry & clear of ALL 1F walls) so outer approaches tie seamlessly!
      const walls1F =
        groundBuilt.streetLayout.walls && groundBuilt.streetLayout.walls.length > 0
          ? groundBuilt.streetLayout.walls
          : groundBuilt.streetLayout.wall
            ? [groundBuilt.streetLayout.wall]
            : [];
      const outerWall1FCache = walls1F[0]?.outerRing ? buildPolyCache(walls1F[0].outerRing) : null;
      const allWall1FCaches = walls1F.map((w) => buildPolyCache(w.outerRing));
      const water1FCaches = groundBuilt.streetLayout.waterFeatures
        .map((wf) => buildPolyCache(wf.polygon))
        .filter((c) => c.open.length >= 3);
      const rawRingPts = offsetRadialRing(plinthOpen, plinthCache.cx, plinthCache.cy, 5.5).map(roundPt);
      if (rawRingPts.length >= 4) {
        rawRingPts.push(rawRingPts[0]);
        let ringCur: Vec2[] = [];
        let ringSegIdx = 0;
        for (let i = 0; i < rawRingPts.length; i += 1) {
          const p = rawRingPts[i];
          const dryOk =
            !pointInAnyWater(p[0], p[1], water1FCaches, 5) &&
            (!outerWall1FCache || pointInPolyCache(p[0], p[1], outerWall1FCache)) &&
            !allWall1FCaches.some((wc) => polyCacheWithinDist(p[0], p[1], wc, 9));
          if (dryOk) {
            ringCur.push(p);
          } else if (ringCur.length >= 2) {
            if (polylineLength(ringCur) >= 20) {
              clipped1FStreets.push({
                id: `st-citadel-plinth-ring-${ringSegIdx++}`,
                kind: 'street',
                points: ringCur,
                width: r2(mToUClamped(11.5, metersPerUnit, 2.4, 4.2)),
              });
            }
            ringCur = [];
          } else {
            ringCur = [];
          }
        }
        if (ringCur.length >= 2 && polylineLength(ringCur) >= 20) {
          clipped1FStreets.push({
            id: `st-citadel-plinth-ring-${ringSegIdx}`,
            kind: 'street',
            points: ringCur,
            width: r2(mToUClamped(11.5, metersPerUnit, 2.4, 4.2)),
          });
        }
      }
      groundBuilt.streetLayout.streets = clipped1FStreets;

      // Filter/relocate 1F district labels strictly OUTSIDE 2F's stone plinth & strip upper-tier palace names!
      const raw1FLabels = groundBuilt.streetLayout.districtLabels ?? [];
      const outer1FBlocks = kept1FBlocks.filter(
        (b) =>
          b.id !== 'plaza-citadel-2f-plinth' &&
          b.kind !== 'farm' &&
          b.kind !== 'park' &&
          b.polygon.length >= 3,
      );
      const kept1FLabels: StreetDistrictLabel[] = [];
      const usedLabelPos: Vec2[] = [];
      for (const dl of raw1FLabels) {
        // Upper-tier palace/imperial court names belong on 3F/2F, never floating over 1F stone plinth!
        if (/宫廷|王宫|皇宫|圣殿|神殿/.test(dl.name)) continue;
        let pos = dl.position;
        const onPlinth =
          pointInPolyCache(pos[0], pos[1], plinthCache) || polyCacheWithinDist(pos[0], pos[1], plinthCache, 14);
        if (onPlinth) {
          // Relocate to nearest valid outer 1F urban block centroid well clear of plinth & existing labels
          let bestPt: Vec2 | null = null;
          let bestD = Infinity;
          for (const ob of outer1FBlocks) {
            const c = polygonCentroid(stripClosingDuplicate(ob.polygon));
            if (pointInPolyCache(c[0], c[1], plinthCache) || polyCacheWithinDist(c[0], c[1], plinthCache, 14)) continue;
            if (pointInAnyWater(c[0], c[1], water1FCaches, 10)) continue;
            if (usedLabelPos.some((up) => dist(up, c) < 95)) continue;
            const d = dist(c, pos);
            if (d < bestD) {
              bestD = d;
              bestPt = roundPt(c);
            }
          }
          if (!bestPt) continue;
          pos = bestPt;
        }
        usedLabelPos.push(pos);
        kept1FLabels.push({ ...dl, position: pos });
      }
      groundBuilt.streetLayout.districtLabels = kept1FLabels;

      // Guarantee 0 open river centerline samples on 1F clip inside 2F terrace plinth!
      for (const wf of groundBuilt.streetLayout.waterFeatures) {
        if (wf.kind !== 'river' || !wf.centerline || wf.centerline.length < 4) continue;
        let clipped = false;
        for (const p of wf.centerline) {
          if (pointInPolyCache(p[0], p[1], plinthCache)) {
            clipped = true;
            break;
          }
        }
        if (clipped) {
          const halfWs = estimateRibbonHalfWidths(wf);
          const pushedCl: Vec2[] = wf.centerline.map((p, idx) => {
            if (!pointInPolyCache(p[0], p[1], plinthCache) && !polyCacheWithinDist(p[0], p[1], plinthCache, 12)) {
              return p;
            }
            const dx = p[0] - plinthCache.cx;
            const dy = p[1] - plinthCache.cy;
            const len = Math.max(1e-4, Math.hypot(dx, dy));
            const ux = dx / len;
            const uy = dy / len;
            let rad = len;
            while (
              rad < Math.max(width, height) &&
              (pointInPolyCache(plinthCache.cx + ux * rad, plinthCache.cy + uy * rad, plinthCache) ||
                polyCacheWithinDist(plinthCache.cx + ux * rad, plinthCache.cy + uy * rad, plinthCache, (halfWs[idx] ?? 16) + 8))
            ) {
              rad += 6;
            }
            return roundPt([
              clamp(plinthCache.cx + ux * rad, 0, width),
              clamp(plinthCache.cy + uy * rad, 0, height),
            ]);
          });
          wf.centerline = pushedCl;
          wf.polygon = buildRibbonPolygon(pushedCl, halfWs);
        }
      }
    }

    for (const tier of sortedTiers.filter((t) => t.zIndex < mainTier.zIndex)) {
      const tierRng = FastXoshiroPrng.fromSeed(`${ctx.seed}::underworld::${tier.id}`);
      bundleByTierId.set(
        tier.id,
        buildUnderworldTierBundle(
          tier,
          blueprint.stackMode,
          groundKind,
          placeBaseTitle,
          width,
          height,
          baseOuterRing,
          metersPerUnit,
          tierRng,
        ),
      );
    }

    const orderedAsc = sortedTiers
      .map((t) => bundleByTierId.get(t.id))
      .filter((b): b is BuiltTierBundle => b !== undefined);
    for (const b of orderedAsc) {
      b.streetLayout.metersPerUnit = metersPerUnit;
      b.streetLayout.fineBuildingSeed = `${ctx.seed}:${b.tier.id}`;
      b.streetLayout.cityScale = config.cityScale;
      if (!b.streetLayout.prosperity) b.streetLayout.prosperity = config.prosperity;
    }

    const verticalPortals = computeAlignedVerticalLinks(
      orderedAsc,
      width,
      height,
      ctx.eraPreset,
      blueprint.stackMode,
    );

    for (const b of orderedAsc) {
      const lmRng = FastXoshiroPrng.fromSeed(`${ctx.seed}::city-landmarks::${b.tier.id}`);
      if (!b.streetLayout.precincts) b.streetLayout.landmarks = placeTierLandmarksAndClaimParcels(
        b.tier,
        blueprint.landmarks.filter((l) => l.tierId === b.tier.id),
        b.streetLayout,
        b.settlements,
        width,
        height,
        lmRng,
        b.terraceRing,
        b.ringRolesByBlockId,
        b.zonePlan ?? null,
        b.tier.id === mainTier.id ? plinthRing2F : undefined,
      );
      // On B1 underworld: wire every vertical shaft (西井/东井) directly into the subterranean gallery network & clear overlapping vaults!
      if (b.tier.role === 'underworld' || b.tier.zIndex < 0) {
        const uwCenter = b.streetLayout.coreCenter ?? [width * 0.5, height * 0.5];
        const uwCanalCaches = b.streetLayout.waterFeatures
          .map((wf) => buildPolyCache(wf.polygon))
          .filter((c) => c.open.length >= 3);
        const uwLinks = b.streetLayout.verticalLinks ?? [];
        for (let li = 0; li < uwLinks.length; li += 1) {
          const vl = uwLinks[li];
          const midY = uwCenter[1];
          const elbow: Vec2 = roundPt([vl.position[0], midY]);
          const pts: Vec2[] =
            dist(vl.position, elbow) > 6 && !uwCanalCaches.some((cc) => polyCacheSegCloserThan(cc, vl.position[0], vl.position[1], elbow[0], elbow[1], 3))
              ? [roundPt(vl.position), elbow, roundPt([clamp(vl.position[0] < uwCenter[0] ? uwCenter[0] - 240 : uwCenter[0] + 240, 60, width - 60), midY])]
              : [roundPt(vl.position), roundPt(uwCenter)];
          b.streetLayout.streets.push({
            id: `uw-shaft-link-${li}`,
            kind: 'street',
            points: pts,
            width: 5.4,
          });
        }
        const uwLmPolys = (b.streetLayout.landmarks ?? []).map((lm) => buildPolyCache(lm.footprint));
        for (const blk of b.streetLayout.blocks) {
          if (blk.buildings.length === 0) continue;
          blk.buildings = blk.buildings.filter((vb) => {
            const open = stripClosingDuplicate(vb.polygon);
            const vc = polygonCentroid(open);
            if (uwLinks.some((vl) => pointInOpenPolyXY(vl.position[0], vl.position[1], open) || dist(vc, vl.position) < 18)) {
              return false;
            }
            if (uwLmPolys.some((lc) => pointInPolyCache(vc[0], vc[1], lc) || polyCacheWithinDist(vc[0], vc[1], lc, 10))) {
              return false;
            }
            return true;
          });
        }
      }
      bindNamedStreets(
        blueprint.namedStreets.filter((ns) => ns.tierId === b.tier.id && !b.streetLayout.streets.some(st=>st.name===ns.name)),
        b.streetLayout,
        lmRng,
      );
      buildForecourtPlazasAndBridgeheads(b.streetLayout);
      enforceWallRoadContract(b.streetLayout);
      // [RG-P1-8] Re-clip any st-br-tie-* / st-quay-* streets added during enforceWallRoadContract against 2F plinth!
      if (b.tier.id === mainTier.id && plinthRing2F && plinthRing2F.length >= 4) {
        b.streetLayout.streets = clipStreetsOutsidePlinth(
          b.streetLayout.streets,
          buildPolyCache(plinthRing2F),
        );
      }
      finalizeStreetLayoutBuildings(
        b.streetLayout,
        width,
        height,
        b.terraceRing,
        b.wallSegCaches,
      );
    }

    doc.zLayers = [...orderedAsc]
      .sort((a, b) => b.tier.zIndex - a.tier.zIndex)
      .map((b): ZLayer => ({
        id: b.tier.id,
        kind: 'floor',
        zIndex: b.tier.zIndex,
        label: b.tier.label,
        enabled: true,
        settlements: deepClone(b.settlements),
        routes: deepClone(b.routes),
        annotations: deepClone(b.annotations),
        extensions: {
          'wms.tierMeta': {
            shortCode: b.tier.shortCode,
            stackMode: blueprint.stackMode,
            radiusRatio: b.streetLayout.tierMeta?.radiusRatio ?? 1.0,
            ...(b.tier.role ? { role: b.tier.role } : {}),
          },
        },
      }));
    doc.verticalPortals = verticalPortals;
    doc.view.activeZLayerId = mainTier.id;

    const mainBundle = bundleByTierId.get(mainTier.id) ?? orderedAsc[0];
    doc.layers = {
      regions: [],
      realms: [],
      settlements: deepClone(mainBundle.settlements),
      routes: deepClone(mainBundle.routes),
      annotations: deepClone(mainBundle.annotations),
    };
    const layoutsByLayer: Record<string, StreetLayoutScene> = {};
    for (const b of orderedAsc) layoutsByLayer[b.tier.id] = b.streetLayout;
    doc.extensions[STREET_LAYOUT_EXTENSION_KEY] =
      deepClone(mainBundle.streetLayout) as unknown as Record<string, unknown>;
    doc.extensions[STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY] =
      layoutsByLayer as unknown as Record<string, unknown>;
    doc.extensions[CITY_BLUEPRINT_EXTENSION_KEY] =
      deepClone(blueprint) as unknown as Record<string, unknown>;
    extUsed.add(STREET_LAYOUT_EXTENSION_KEY);
    extUsed.add(STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY);
    extUsed.add(CITY_BLUEPRINT_EXTENSION_KEY);
  }

  if (
    ctx.atlasId !== undefined ||
    ctx.nodeId !== undefined ||
    ctx.worldKey !== undefined ||
    ctx.parentNodeId !== undefined ||
    ctx.parentAnchorRef !== undefined ||
    anchors.length > 0
  ) {
    const atlasExt: Record<string, unknown> = { ...(doc.extensions['wms.atlas'] ?? {}) };
    if (ctx.atlasId !== undefined) atlasExt.atlasId = ctx.atlasId;
    if (ctx.nodeId !== undefined) atlasExt.nodeId = ctx.nodeId;
    if (ctx.worldKey !== undefined) atlasExt.worldKey = ctx.worldKey;
    if (ctx.parentNodeId !== undefined) atlasExt.parentNodeId = ctx.parentNodeId;
    if (ctx.parentAnchorRef !== undefined) atlasExt.parentAnchorRef = deepClone(ctx.parentAnchorRef);
    if (anchors.length > 0) atlasExt.boundaryAnchors = deepClone(anchors);
    doc.extensions['wms.atlas'] = atlasExt;
    extUsed.add('wms.atlas');
  }

  // Only a newly built city may vouch for its unmarked procedural lots.
  // Import, archive migration and re-projection must not grant that permission.
  doc.extensions['wms.layoutSource']={version:1};
  extUsed.add('wms.layoutSource');
  doc.extensionsUsed = Array.from(extUsed).sort();
  doc.timeline.base.state = {
    overrides: deepClone(doc.overrides),
    layers: deepClone(doc.layers),
  };
  return ctx.cityPlan ? planCity(doc,ctx.cityPlan).document : doc;
}

export const SETTLEMENT_STREET_PLUGIN: MapGeneratorPlugin = {
  id: SETTLEMENT_STREET_GENERATOR_ID,
  label: '城镇与乡村街道布局',
  supportedScales: ['settlement', 'district', 'manor', 'interior'],
  supportedZKinds: ['surface', 'floor', 'subterranean', 'sky'],
  defaultParams: {
    template: 'single-continent',
    cellCount: 240,
    seaLevel: 0,
    roughness: 0.04,
    moisture: 0.42,
    realmCount: 0,
    settlementDensity: 0,
  },
  generate: generateSettlementStreetMap,
};
