/**
 * World Map Studio — Organic City Engine Orchestrator (`src/generators/organicCityEngine.ts`)
 *
 * Clean-sheet, pure TypeScript urban cartography generator decomposed into
 * a strict zero-cycle DAG under `./city/` plus standalone `./buildingSynthesizer.ts`.
 * ZERO React, ZERO DOM, ZERO Zod, ZERO upward `../engine/generator` runtime imports.
 */

import {
  createDefaultBuildingZLayers,
  createDefaultWorldZLayers,
  type MapScaleKind,
  type ZLayer,
} from '../schema/atlas';
import type { CityBlueprintSpec } from '../schema/engine-contract';
import {
  CURRENT_SCHEMA_VERSION,
  DEFAULT_COORDINATE_HEIGHT,
  DEFAULT_COORDINATE_WIDTH,
  DOCUMENT_FORMAT,
  createDefaultCoordinateSystem,
  createDefaultGeneratorParams,
  createDefaultLayerVisibility,
  createEmptyOverrides,
  type GeneratorParams,
  type MapDocumentV1,
  type SettlementKind,
  type Vec2,
} from '../schema/types';
import type { MapGeneratorContext, MapGeneratorPlugin } from '../engine/registry';
import { deepClone } from '../engine/utils';
import { normalizeCityBlueprintSpec } from './cityBlueprintParser';
import { FastXoshiroPrng, getSettlementMetersPerUnit } from './buildingSynthesizer';
import {
  CITY_BLUEPRINT_EXTENSION_KEY,
  SETTLEMENT_STREET_GENERATOR_ID,
  STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY,
  STREET_LAYOUT_EXTENSION_KEY,
  resolveCityConfig,
  type ResolvedCityConfig,
} from './city/cityConfigAndPalettes';
import {
  bindNamedStreets,
  buildForecourtPlazasAndBridgeheads,
  enforceWallRoadContract,
  placeTierLandmarksAndClaimParcels,
} from './city/cityLandmarksAndStreets';
import {
  buildCityByMorphology,
  buildUnderworldTierBundle,
  buildUpperTierBundle,
  computeAlignedVerticalLinks,
  finalizeStreetLayoutBuildings,
  type BuiltTierBundle,
} from './city/citySettlementVariants';
import {
  buildHydrologyAwareMicroContours,
  createCityElevationField,
  type CardinalEdge,
} from './city/cityTerrainContours';
import {
  buildRoadGraphFromSegments,
  createUrbanTensorField,
  exportRoadGraphToSegments,
  extractJunctionHints,
  pruneRoadGraphDeadEnds,
} from './city/cityRoadGraph';
import {
  getMorphologyModule,
  type MorphologyHookContext,
} from './city/morphologies';
import type { StreetBuildingFootprint, StreetLayoutScene } from '../schema/engine-contract';

function createMorphologyHookContext(
  layout: StreetLayoutScene,
  config: ResolvedCityConfig,
  width: number,
  height: number,
  rng: FastXoshiroPrng,
  elevationField?: ReturnType<typeof createCityElevationField>,
): { ctx: MorphologyHookContext; syncBack: () => void } {
  const cx = layout.coreCenter?.[0] ?? width * 0.5;
  const cy = layout.coreCenter?.[1] ?? height * 0.48;
  const rx = width * config.rxRatio;
  const ry = height * config.ryRatio;
  const suburbZones = layout.suburbZones ?? [];
  const walls = layout.walls ?? [];
  const landmarks = layout.landmarks ?? [];
  const trees = layout.trees ?? [];
  const districtLabels = layout.districtLabels ?? [];
  const marketStalls = layout.marketStalls ?? [];
  const junctions = layout.junctions ?? [];
  const culDeSacs = layout.culDeSacs ?? [];
  const ctx: MorphologyHookContext = {
    config,
    subtype: config.morphologySubtype ?? 'default',
    width,
    height,
    bounds: [0, 0, width, height],
    center: [cx, cy],
    cx,
    cy,
    rx,
    ry,
    metersPerUnit: layout.metersPerUnit ?? config.metersPerUnit,
    rng,
    waterFeatures: layout.waterFeatures,
    streets: layout.streets,
    walls,
    blocks: layout.blocks,
    suburbZones,
    landmarks,
    trees,
    districtLabels,
    marketStalls,
    junctions,
    culDeSacs,
    elevationField,
  };
  const syncBack = () => {
    if (layout.walls || walls.length > 0) layout.walls = walls;
    if (layout.suburbZones || suburbZones.length > 0) layout.suburbZones = suburbZones;
    if (layout.landmarks || landmarks.length > 0) layout.landmarks = landmarks;
    if (layout.trees || trees.length > 0) layout.trees = trees;
    if (layout.districtLabels || districtLabels.length > 0) layout.districtLabels = districtLabels;
    if (layout.marketStalls || marketStalls.length > 0) layout.marketStalls = marketStalls;
    if (layout.junctions || junctions.length > 0) layout.junctions = junctions;
    if (layout.culDeSacs || culDeSacs.length > 0) layout.culDeSacs = culDeSacs;
  };
  return { ctx, syncBack };
}

function collectEagerBuildings(layout: StreetLayoutScene): StreetBuildingFootprint[] {
  const out: StreetBuildingFootprint[] = [];
  for (const blk of layout.blocks) {
    for (const b of blk.buildings) out.push(b);
  }
  for (const blk of layout.suburbZones ?? []) {
    for (const b of blk.buildings) out.push(b);
  }
  return out;
}

export {
  SETTLEMENT_STREET_GENERATOR_ID,
  resolveStreetStyle,
} from './city/cityConfigAndPalettes';
export {
  getSettlementMetersPerUnit,
  synthesizeFineUrbanBuildings,
} from './buildingSynthesizer';

export function generateSettlementStreetMap(
  ctx: MapGeneratorContext,
): MapDocumentV1 {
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
  const terrainCtx = ctx.terrainContext;
  const mergedParams: GeneratorParams = {
    ...defaultParams,
    template: 'single-continent',
    cellCount: 240,
    seaLevel: 0,
    roughness: terrainCtx?.roughness ?? 0.04,
    moisture: terrainCtx?.moisture ?? 0.42,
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
      appVersion: '0.3.0',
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

  const metersPerUnit = Math.max(
    0.01,
    ctx.metersPerUnit ??
      getSettlementMetersPerUnit(settlementKind, scaleKind, normalizedBlueprint?.cityScale),
  );
  doc.scaleKind = scaleKind;
  doc.coordinateSystem.width = width;
  doc.coordinateSystem.height = height;
  doc.coordinateSystem.scale = { units: 'm', unitsPerLogicalUnit: metersPerUnit };
  doc.view.viewport = { center: [width * 0.5, height * 0.5], zoom: 1 };
  if (ctx.backdrop !== undefined) {
    doc.view.backdrop = ctx.backdrop ? deepClone(ctx.backdrop) : null;
  }

  const rawAnchors = ctx.boundaryAnchors ?? [];
  const inheritedSeaEdge: CardinalEdge | undefined =
    terrainCtx?.seaEdge ?? terrainCtx?.coastDirection;
  const hasExistingSeaAnchor = rawAnchors.some(
    (a) => a.kind === 'coastline' || a.kind === 'sea_lane',
  );
  const anchors =
    inheritedSeaEdge && !hasExistingSeaAnchor
      ? [
          ...rawAnchors,
          {
            id: `terrain-coast-${inheritedSeaEdge}`,
            edge: inheritedSeaEdge,
            edgeOffset: 0.5,
            position: (
              inheritedSeaEdge === 'north'
                ? [width * 0.5, 0]
                : inheritedSeaEdge === 'south'
                  ? [width * 0.5, height]
                  : inheritedSeaEdge === 'west'
                    ? [0, height * 0.5]
                    : [width, height * 0.5]
            ) as Vec2,
            angleRad:
              inheritedSeaEdge === 'north'
                ? -Math.PI * 0.5
                : inheritedSeaEdge === 'south'
                  ? Math.PI * 0.5
                  : inheritedSeaEdge === 'west'
                    ? Math.PI
                    : 0,
            kind: 'coastline' as const,
            label:
              inheritedSeaEdge === 'north'
                ? '北岸临海'
                : inheritedSeaEdge === 'south'
                  ? '南岸临海'
                  : inheritedSeaEdge === 'west'
                    ? '西岸临海'
                    : '东岸临海',
          },
        ]
      : rawAnchors;
  const rng = FastXoshiroPrng.fromSeed(ctx.seed).fork('organic-city-v12').fork(settlementKind);
  const config = resolveCityConfig(settlementKind, normalizedBlueprint, anchors, metersPerUnit, rng);
  const placeBaseTitle = rawTitle.replace(/(?:街道详图|街道图|内部详图|详图)$/, '').trim() || rawTitle;

  const extUsed = new Set<string>(doc.extensionsUsed);
  const isMultiTier =
    normalizedBlueprint !== undefined &&
    normalizedBlueprint.stackMode !== 'single' &&
    normalizedBlueprint.tiers.length >= 2;

  // Step 0: Build preliminary continuous CityElevationField & UrbanTensorField BEFORE roads/blocks/walls
  const initialCoastEdge =
    inheritedSeaEdge ??
    anchors.find((a) => a.kind === 'coastline' || a.kind === 'sea_lane')?.edge;
  const initialElevField = createCityElevationField({
    width,
    height,
    seed: ctx.seed,
    coreCenter: [width * 0.5, height * 0.44],
    coastEdge: initialCoastEdge,
    baseElevationNormalized: terrainCtx?.elevation,
    roughness: terrainCtx?.roughness ?? mergedParams.roughness,
    settlementKind,
  });
  const initialTensorField = createUrbanTensorField({
    coreCenter: [width * 0.5, height * 0.44],
    gridAngle: config.morphology === 'imperial_grid' ? 0 : 0.14,
    gridWeight: config.morphology === 'imperial_grid' ? 0.85 : 0.28,
    radialWeight: config.morphology === 'imperial_grid' ? 0.05 : 0.26,
    terrainWeight: 0.65,
    waterWeight: 0.4,
    elevationField: initialElevField,
  });

  if (!isMultiTier) {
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
      { elevationField: initialElevField, tensorField: initialTensorField },
    );
    built.streetLayout.fineBuildingSeed = ctx.seed;
    built.streetLayout.morphology = config.morphology;
    if (config.morphologySubtype !== undefined) {
      built.streetLayout.morphologySubtype = config.morphologySubtype;
    }
    const morphMod = getMorphologyModule(config.morphology);
    const morphRng = FastXoshiroPrng.fromSeed(`${ctx.seed}::morph::${config.morphology}`);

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
          ? { terraceOuterRing: built.streetLayout.wall.outerRing.map((p) => [p[0], p[1]] as Vec2) }
          : {}),
        ...(singleTier.role ? { role: singleTier.role } : {}),
      };
      const lmRng = FastXoshiroPrng.fromSeed(`${ctx.seed}::city-landmarks::${singleTier.id}`);
      built.streetLayout.landmarks = placeTierLandmarksAndClaimParcels(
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
      bindNamedStreets(normalizedBlueprint.namedStreets, built.streetLayout, lmRng);
      buildForecourtPlazasAndBridgeheads(built.streetLayout);

      doc.extensions[CITY_BLUEPRINT_EXTENSION_KEY] =
        normalizedBlueprint as unknown as Record<string, unknown>;
      extUsed.add(CITY_BLUEPRINT_EXTENSION_KEY);
    } else {
      buildForecourtPlazasAndBridgeheads(built.streetLayout);
    }
    enforceWallRoadContract(built.streetLayout);
    const { ctx: morphCtx, syncBack: syncMorphBack } = createMorphologyHookContext(
      built.streetLayout,
      config,
      width,
      height,
      morphRng,
      initialElevField,
    );
    morphMod.postProcessMacro?.(morphCtx);
    syncMorphBack();
    const moatRings = (built.streetLayout.walls ?? [])
      .filter((w) => w.hasMoat && (w.moatOuterRing || w.moatInnerRing))
      .map((w) => ({ inner: w.moatInnerRing, outer: w.moatOuterRing }));
    const contourParams = {
      width,
      height,
      seed: ctx.seed,
      coreCenter: built.streetLayout.coreCenter,
      waterFeatures: built.streetLayout.waterFeatures,
      moatRings,
      coastEdge:
        inheritedSeaEdge ??
        anchors.find((a) => a.kind === 'coastline' || a.kind === 'sea_lane')?.edge,
      baseElevationNormalized: terrainCtx?.elevation,
      roughness: terrainCtx?.roughness ?? mergedParams.roughness,
      settlementKind,
    };
    const elevationField = createCityElevationField(contourParams);
    morphCtx.elevationField = elevationField;
    const roadGraph = buildRoadGraphFromSegments(built.streetLayout.streets, {
      width,
      height,
      elevationField,
      gatePositions: (built.streetLayout.walls ?? []).flatMap((w) =>
        w.gates.map((g) => g.position),
      ),
    });
    const prunedCount = pruneRoadGraphDeadEnds(roadGraph, { maxStubLength: 14 });
    if (prunedCount > 0) {
      const exported = exportRoadGraphToSegments(roadGraph);
      built.streetLayout.streets.splice(0, built.streetLayout.streets.length, ...exported);
    }
    const { junctions, culDeSacs } = extractJunctionHints(roadGraph);
    if (junctions.length > 0) built.streetLayout.junctions = junctions;
    if (culDeSacs.length > 0) built.streetLayout.culDeSacs = culDeSacs;
    morphCtx.junctions.splice(0, morphCtx.junctions.length, ...junctions);
    morphCtx.culDeSacs.splice(0, morphCtx.culDeSacs.length, ...culDeSacs);
    built.streetLayout.microContours = buildHydrologyAwareMicroContours(
      contourParams,
      elevationField,
    );
    morphMod.postProcessBlocks?.(morphCtx);
    syncMorphBack();
    const preFinalizeTrees =
      built.streetLayout.trees && built.streetLayout.trees.length > 0
        ? [...built.streetLayout.trees]
        : [];
    finalizeStreetLayoutBuildings(
      built.streetLayout,
      width,
      height,
      built.urbanBoundaryRing,
      built.wallSegCaches,
    );
    if (preFinalizeTrees.length > 0) {
      built.streetLayout.trees = [...preFinalizeTrees, ...(built.streetLayout.trees ?? [])];
    }
    if (morphMod.postProcessBuildings) {
      const eagerBuildings = collectEagerBuildings(built.streetLayout);
      if (eagerBuildings.length > 0) {
        const { ctx: postCtx, syncBack: syncPostBack } = createMorphologyHookContext(
          built.streetLayout,
          config,
          width,
          height,
          morphRng,
          elevationField,
        );
        morphMod.postProcessBuildings(postCtx, eagerBuildings);
        syncPostBack();
      }
    }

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
    const groundKind: SettlementKind =
      settlementKind === 'village' ||
      settlementKind === 'town' ||
      settlementKind === 'ruin' ||
      settlementKind === 'airport' ||
      settlementKind === 'landmark'
        ? 'city'
        : settlementKind;
    const groundConfig: ResolvedCityConfig = {
      ...config,
      isRuralVillage: false,
      isMultiTierGround: true,
    };
    const groundBuilt = buildCityByMorphology(
      groundKind,
      placeBaseTitle,
      width,
      height,
      anchors,
      groundConfig,
      ctx.seed,
      rng,
      { elevationField: initialElevField, tensorField: initialTensorField },
    );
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
    groundBuilt.streetLayout.landmarks = [];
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

    for (const tier of sortedTiers.filter((t) => t.zIndex > mainTier.zIndex)) {
      const tierRng = FastXoshiroPrng.fromSeed(`${ctx.seed}::tier::${tier.id}`);
      const upper = buildUpperTierBundle(
        tier,
        blueprint.stackMode,
        groundKind,
        placeBaseTitle,
        width,
        height,
        baseOuterRing,
        groundConfig,
        ctx.seed,
        tierRng,
      );
      bundleByTierId.set(tier.id, upper);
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
      if (b.tier.zIndex >= 0) {
        b.streetLayout.morphology = config.morphology;
        if (config.morphologySubtype !== undefined) {
          b.streetLayout.morphologySubtype = config.morphologySubtype;
        }
      }
      if (!b.streetLayout.prosperity) b.streetLayout.prosperity = config.prosperity;
    }

    const verticalPortals = computeAlignedVerticalLinks(orderedAsc, width, height);
    const tierMorphMod = getMorphologyModule(config.morphology);

    for (const b of orderedAsc) {
      const lmRng = FastXoshiroPrng.fromSeed(`${ctx.seed}::city-landmarks::${b.tier.id}`);
      b.streetLayout.landmarks = placeTierLandmarksAndClaimParcels(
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
      );
      bindNamedStreets(
        blueprint.namedStreets.filter((ns) => ns.tierId === b.tier.id),
        b.streetLayout,
        lmRng,
      );
      buildForecourtPlazasAndBridgeheads(b.streetLayout);
      enforceWallRoadContract(b.streetLayout);
      let tierMorphCtx: MorphologyHookContext | undefined;
      let syncTierMorphBack: (() => void) | undefined;
      if (b.tier.zIndex >= 0) {
        const tierMorphRng = FastXoshiroPrng.fromSeed(
          `${ctx.seed}::morph::${config.morphology}::${b.tier.id}`,
        );
        const created = createMorphologyHookContext(
          b.streetLayout,
          groundConfig,
          width,
          height,
          tierMorphRng,
          initialElevField,
        );
        tierMorphCtx = created.ctx;
        syncTierMorphBack = created.syncBack;
        tierMorphMod.postProcessMacro?.(tierMorphCtx);
        syncTierMorphBack();
        const tierMoatRings = (b.streetLayout.walls ?? [])
          .filter((w) => w.hasMoat && (w.moatOuterRing || w.moatInnerRing))
          .map((w) => ({ inner: w.moatInnerRing, outer: w.moatOuterRing }));
        const tierContourParams = {
          width,
          height,
          seed: `${ctx.seed}:${b.tier.id}`,
          coreCenter: b.streetLayout.coreCenter,
          waterFeatures: b.streetLayout.waterFeatures,
          moatRings: tierMoatRings,
          coastEdge:
            inheritedSeaEdge ??
            anchors.find((a) => a.kind === 'coastline' || a.kind === 'sea_lane')?.edge,
          baseElevationNormalized: terrainCtx?.elevation,
          roughness: terrainCtx?.roughness ?? mergedParams.roughness,
          settlementKind: b.tier.zIndex === 0 ? settlementKind : groundKind,
        };
        const tierElevField = createCityElevationField(tierContourParams);
        tierMorphCtx.elevationField = tierElevField;
        const tierGraph = buildRoadGraphFromSegments(b.streetLayout.streets, {
          width,
          height,
          elevationField: tierElevField,
          gatePositions: (b.streetLayout.walls ?? []).flatMap((w) =>
            w.gates.map((g) => g.position),
          ),
        });
        const tierPruned = pruneRoadGraphDeadEnds(tierGraph, { maxStubLength: 14 });
        if (tierPruned > 0) {
          const exported = exportRoadGraphToSegments(tierGraph);
          b.streetLayout.streets.splice(0, b.streetLayout.streets.length, ...exported);
        }
        const { junctions: tJunc, culDeSacs: tCds } = extractJunctionHints(tierGraph);
        if (tJunc.length > 0) b.streetLayout.junctions = tJunc;
        if (tCds.length > 0) b.streetLayout.culDeSacs = tCds;
        tierMorphCtx.junctions.splice(0, tierMorphCtx.junctions.length, ...tJunc);
        tierMorphCtx.culDeSacs.splice(0, tierMorphCtx.culDeSacs.length, ...tCds);
        b.streetLayout.microContours = buildHydrologyAwareMicroContours(
          tierContourParams,
          tierElevField,
        );
        tierMorphMod.postProcessBlocks?.(tierMorphCtx);
        syncTierMorphBack();
      }
      const tierPreFinalizeTrees =
        b.streetLayout.trees && b.streetLayout.trees.length > 0
          ? [...b.streetLayout.trees]
          : [];
      finalizeStreetLayoutBuildings(
        b.streetLayout,
        width,
        height,
        b.terraceRing,
        b.wallSegCaches,
      );
      if (tierPreFinalizeTrees.length > 0) {
        b.streetLayout.trees = [...tierPreFinalizeTrees, ...(b.streetLayout.trees ?? [])];
      }
      if (tierMorphCtx && syncTierMorphBack && tierMorphMod.postProcessBuildings) {
        const eagerBuildings = collectEagerBuildings(b.streetLayout);
        if (eagerBuildings.length > 0) {
          const tierPostRng = FastXoshiroPrng.fromSeed(
            `${ctx.seed}::morph-post::${config.morphology}::${b.tier.id}`,
          );
          const { ctx: postCtx, syncBack: syncPostBack } = createMorphologyHookContext(
            b.streetLayout,
            groundConfig,
            width,
            height,
            tierPostRng,
            tierMorphCtx.elevationField,
          );
          tierMorphMod.postProcessBuildings(postCtx, eagerBuildings);
          syncPostBack();
        }
      }
    }

    doc.zLayers = [...orderedAsc]
      .sort((a, b) => b.tier.zIndex - a.tier.zIndex)
      .map((b): ZLayer => ({
        id: b.tier.id,
        kind: b.tier.zIndex < 0 ? 'subterranean' : b.tier.zIndex === 0 ? 'surface' : 'floor',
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
    const layoutsByLayer: Record<string, unknown> = {};
    for (const b of orderedAsc) {
      if (b.tier.id === mainTier.id) {
        // Canonical 1F deduplication: keep full 1F scene in wms.streetLayout and store O(1) ref pointer here!
        layoutsByLayer[b.tier.id] = { $refLayer: '__primary__' };
      } else {
        layoutsByLayer[b.tier.id] = b.streetLayout;
      }
    }
    doc.extensions[STREET_LAYOUT_EXTENSION_KEY] =
      mainBundle.streetLayout as unknown as Record<string, unknown>;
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
    if (terrainCtx) atlasExt.terrainContext = deepClone(terrainCtx);
    doc.extensions['wms.atlas'] = atlasExt;
    extUsed.add('wms.atlas');
  }

  doc.extensionsUsed = Array.from(extUsed).sort();
  doc.timeline.base.state = {
    overrides: createEmptyOverrides(),
    layers: {
      regions: [],
      realms: [],
      settlements: doc.layers.settlements.slice(),
      routes: doc.layers.routes.slice(),
      annotations: doc.layers.annotations.slice(),
    },
  };
  return doc;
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
