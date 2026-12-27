import {harborFront} from './surveyQuays';
import { alignRoads } from '../../engine/atlas/citySurvey';
/**
 * World Map Studio — Organic City Engine: Step 9 — Full-Morphology City Pipeline & Multi-Tier Vertical Builders
 * (`src/generators/city/landmarksAndMultiTier.ts`)
 *
 * Pure TypeScript — ZERO React, ZERO DOM, ZERO browser globals.
 */

import { expandFringe, growStreetNetwork } from './cityGrowth';
import { planCivicSites, settleWards } from './civicPlan';
import { serveOuterTerminus } from './terminus';
import { bringRailInside } from './railAccess';
import { connectCivicSites, clipPrecincts, buildStationYards } from './civicStreets';
import type {
  BoundaryAnchor,
  EraPresetId,
  VerticalPortal,
  VerticalPortalKind,
} from '../../schema/atlas';
import type {
  CityLandmarkRingHint,
  CityStackMode,
  CityTierSpec,
  CityUrbanZoneArchetype,
  StreetBlockKind,
  StreetBlockZone,
  StreetBridgeSpec,
  StreetBuildingFootprint,
  StreetLayoutScene,
  StreetSegment,
  StreetVerticalLinkKind,
  StreetWallRing,
  StreetWaterFeature,
} from '../../schema/engine-contract';
import type {
  AnnotationEntity,
  RouteEntity,
  SettlementEntity,
  SettlementKind,
  Vec2,
} from '../../schema/types';
import {
  clamp,
  dist,
  ensurePositiveWinding,
  polygonCentroid,
} from '../../engine/geometry';
import type { Prng } from '../../engine/prng';
import { deepClone } from '../../engine/utils';
import { computeDefaultTierRadiusRatio } from '../cityBlueprintParser';
import {
  closeRing,
  minCardinalDiffDeg,
  mToUClamped,
  r2,
  type ResolvedCityConfig,
  roundPt,
  stripClosingDuplicate,
} from './shared';
import {
  buildPolyCache,
  minDistToOpenRing,
  minDistToPolylineXY,
  pointInPolyCache,
  polyCacheSegCloserThan,
  polyCacheWithinDist,
  polySegDistance,
} from './geometry';
import {
  buildRibbonPolygon,
  buildWallSegCaches,
  makeRectPoly,
  samplePolylineAtT,
  scaleRingAround,
  type WallSegCache,
} from './polylineOps';
import { buildAnchoredHarborPiers, buildWaterStep, type WaterBuildResult } from './hydrology';
import { buildWallsStep, computeOutwardNormalAngle } from './wallBuilder';
import {
  buildCityZonePlan,
  buildDistrictLabels,
  buildMicroContours,
  type CityZonePlan,
  createMicroTerrainField,
} from './zoningAndDistricts';
import { buildArterialsAndExternalRoads } from './roadNetwork';
import { buildBlocksAndAlleys } from './planarBlocksAndLots';
import {
  buildAirportLayout,
  buildMarketTownLayout,
  buildRuinLayout,
  buildRuralVillage,
  type BuiltCityBundle,
} from './nonCapitalSettlements';

export function buildCityByMorphology(
  settlementKind: SettlementKind,
  placeBaseTitle: string,
  width: number,
  height: number,
  anchors: readonly BoundaryAnchor[],
  config: ResolvedCityConfig,
  seed: string,
  rng: Prng,
): BuiltCityBundle {
  if (config.isRuralVillage) {
    if (settlementKind === 'airport') {
      return buildAirportLayout(placeBaseTitle, width, height, anchors, config, seed, rng);
    }
    if (settlementKind === 'ruin') {
      return buildRuinLayout(placeBaseTitle, width, height, anchors, config, seed, rng);
    }
    if (settlementKind === 'town') {
      return buildMarketTownLayout(placeBaseTitle, width, height, anchors, config, seed, rng);
    }
    return buildRuralVillage(settlementKind, placeBaseTitle, width, height, anchors, config, rng);
  }

  const front=config.survey&&harborFront(width,height,config.survey.water);
  if(front)config={...config,seaAngleRad:front.harborSeaAngleRad,seaEdge:front.harborSeaEdge};
  const isHarbor = config.survey ? !!front : config.morphology === 'crescent_harbor' || config.waterFeatureMode === 'coastal_harbor';
  const seaEdge = config.seaEdge ?? 'south';
  const isObliqueHarbor = isHarbor && config.seaAngleRad !== undefined && minCardinalDiffDeg(config.seaAngleRad) > 12;
  const jitterX = config.cityScale === 'megacity' ? 0.022 : 0.055;
  const jitterY = config.cityScale === 'megacity' ? 0.020 : 0.04;
  const baseCx = isHarbor
    ? isObliqueHarbor
      ? width * 0.5 - Math.cos(config.seaAngleRad!) * width * 0.08
      : seaEdge === 'east'
        ? width * 0.42
        : seaEdge === 'west'
          ? width * 0.58
          : width * 0.5
    : width * 0.5;
  const baseCy = isHarbor
    ? isObliqueHarbor
      ? height * 0.48 - Math.sin(config.seaAngleRad!) * height * 0.08
      : seaEdge === 'north'
        ? height * 0.58
        : seaEdge === 'south'
          ? height * 0.42
          : height * 0.48
    : height * 0.48;
  const coreCenter: Vec2 = [
    baseCx + rng.range(-width * jitterX, width * jitterX),
    baseCy + rng.range(-height * jitterY, height * jitterY),
  ];

  // STEP 1 — Water, Winding Variable-Width Rivers, Sandbars & Continuous Stone Quay
  const water = buildWaterStep(width, height, coreCenter, config, anchors, rng);

  // STEP 2 — Organic Curved Walls (opened around quays / bridges) + Patrol Buffer
  const externalWards = config.blueprint?.spatialPlan?.extramural && config.wallRings > 0 && !isHarbor;
  const ramparts = externalWards
    ? { ...config, rxRatio: config.rxRatio * 0.77, ryRatio: config.ryRatio * 0.76 }
    : config;
  const wallRes = buildWallsStep(width, height, coreCenter, ramparts, water, anchors, rng);
  if (externalWards) {
    wallRes.urbanBoundaryRing = buildWallsStep(width, height, coreCenter, { ...config, wallRings: 0 },
      water, anchors, rng).urbanBoundaryRing;
  }
  if (config.blueprint?.spatialPlan?.river && (config.waterFeatureMode === 'canal_network' || water.waterFeatures[0]?.kind === 'river') && water.waterFeatures[0]) {
    water.waterFeatures[0].kind = 'river';
    water.waterFeatures[0].name = config.blueprint.spatialPlan.river;
  }

  // STEP 2a — Clamp walled coastal-harbor piers strictly inside ACTUAL coastal wall terminal endpoints (all 360° directions!)
  const harbor=water.waterFeatures.find(w=>w.kind==='harbor');
  const serviced=settlementKind==='port'||config.hasHarborLandmark||config.morphology==='crescent_harbor';
  if (isHarbor && (wallRes.walls.length > 0 || (front && serviced)) && water.harborCoastline && harbor && (!front||serviced)) {
    const w0 = wallRes.walls[0];
    const wSeaEdge = water.harborSeaEdge ?? 'south';
    const wSeaDir = water.harborSeaDir ?? [0, 1];
    const wOblique = Boolean(water.harborIsOblique);
    const isVertCoast = !wOblique && (wSeaEdge === 'east' || wSeaEdge === 'west');
    const tangX = -wSeaDir[1];
    const tangY = wSeaDir[0];
    const coordOf = (p: Vec2): number =>
      wOblique ? p[0] * tangX + p[1] * tangY : isVertCoast ? p[1] : p[0];
    const coastTerms: Vec2[] = [];
    for (const t of w0?.watergateTowers ?? []) {
      if (minDistToPolylineXY(t[0], t[1], water.harborCoastline) <= 44) {
        coastTerms.push(t);
      }
    }
    if (coastTerms.length < 2 && w0?.segments && w0?.segments.length > 0) {
      for (const seg of w0.segments) {
        if (seg.length < 2) continue;
        for (const ep of [seg[0], seg[seg.length - 1]]) {
          if (minDistToPolylineXY(ep[0], ep[1], water.harborCoastline) <= 52) {
            coastTerms.push(ep);
          }
        }
      }
    }
    let coastMinC: number;
    let coastMaxC: number;
    if (coastTerms.length >= 2) {
      coastMinC = Math.min(...coastTerms.map(coordOf));
      coastMaxC = Math.max(...coastTerms.map(coordOf));
    } else {
      const outerOpen = stripClosingDuplicate(w0?.outerRing ?? wallRes.urbanBoundaryRing);
      const nearCoast = outerOpen.filter((p) => minDistToPolylineXY(p[0], p[1], water.harborCoastline!) <= 64);
      const refPts = nearCoast.length >= 2 ? nearCoast : outerOpen;
      const coords = refPts.map(coordOf);
      coastMinC = Math.min(...coords);
      coastMaxC = Math.max(...coords);
    }
    const seaAnchor = anchors.find((a) => a.kind === 'sea_lane' || a.kind === 'coastline');
    harbor.piers = buildAnchoredHarborPiers(
      water.harborCoastline,
      width,
      rng.fork('harbor-piers-clamped'),
      seaAnchor,
      coastMinC + 28,
      coastMaxC - 28,
      wSeaDir,
      wSeaEdge,
      wOblique,
      height,
    );
  }
  // STEP 2b — On canal cities, prune any canal bridge or pier sitting outside the outer wall (0 dead-end farmland bridges!)
  if (
    (config.morphology === 'canal_venice' || config.waterFeatureMode === 'canal_network') &&
    wallRes.walls.length > 0
  ) {
    const outerCache = buildPolyCache(wallRes.urbanBoundaryRing);
    const isInsideSafe = (pt: Vec2, margin: number): boolean =>
      pointInPolyCache(pt[0], pt[1], outerCache) && minDistToOpenRing(pt[0], pt[1], outerCache.open) >= margin;
    const keptBridgeKeys = new Set<string>();
    water.bridgeSpecs = water.bridgeSpecs.filter((bs) => {
      const ok = isInsideSafe(bs.spec.position, 14) && isInsideSafe(bs.a, 8) && isInsideSafe(bs.b, 8);
      if (ok) keptBridgeKeys.add(`${bs.waterId}|${bs.spec.position[0]}|${bs.spec.position[1]}`);
      return ok;
    });
    for (const wf of water.waterFeatures) {
      if (wf.kind !== 'canal' && wf.kind !== 'river') continue;
      if (wf.bridges) {
        wf.bridges = wf.bridges.filter((br) => {
          const halfL = (br.length ?? 20) * 0.5;
          const e1: Vec2 = [br.position[0] + Math.cos(br.angle) * halfL, br.position[1] + Math.sin(br.angle) * halfL];
          const e2: Vec2 = [br.position[0] - Math.cos(br.angle) * halfL, br.position[1] - Math.sin(br.angle) * halfL];
          return isInsideSafe(br.position, 14) && isInsideSafe(e1, 6) && isInsideSafe(e2, 6);
        });
      }
      if (wf.piers) {
        wf.piers = wf.piers.filter((pier) => pier.every((p) => isInsideSafe(p, 16)));
      }
    }
  }

  // STEP 2.5 — Underlying Micro-Terrain Field (with natural acropolis/citadel knoll so microContours,
  // blk.microElevationMeters & 6-zone placement share one physically consistent terrain) + L1 Arterials
  const acropolisHub: Vec2 =
    wallRes.walls.length >= 2
      ? polygonCentroid(stripClosingDuplicate(wallRes.walls[wallRes.walls.length - 1].outerRing))
      : coreCenter;
  const isCitadelTopo = Boolean(
    config.isMultiTierGround || (config.citadelPlinthRatio && config.citadelPlinthRatio > 0.3),
  );
  const microTerrain = createMicroTerrainField(width, height, seed, {
    hub: acropolisHub,
    rx: Math.max(120, width * config.rxRatio),
    ry: Math.max(90, height * config.ryRatio),
    amp: isCitadelTopo ? 0.34 : 0.22,
    outerTaper: isCitadelTopo ? 0.12 : 0.04,
  });

  const blueprint = config.blueprint;
  // Authored templates can specify a separate palace ring and pre-routed monumental streets.
  // A spatial plan instead supplies containment facts that must precede parcel subdivision.
  const canPlan = blueprint?.spatialPlan && !blueprint.tiers.some(t => t.zIndex > 0);
  // STEP 3 — Gate-to-Core Staggered T/Y Arterials + Non-Uniform Bridges + External Gate Roads
  const l1Streets = buildArterialsAndExternalRoads(
    width,
    height,
    coreCenter,
    config,
    water,
    wallRes.walls,
    anchors,
    rng,
  );

  if(config.survey)alignRoads(l1Streets,config.survey,anchors);
  const civic = canPlan ? planCivicSites(blueprint, wallRes.walls, wallRes.urbanBoundaryRing,
    water, microTerrain, acropolisHub, config.metersPerUnit, l1Streets) : undefined;
  if(!config.survey)bringRailInside(l1Streets,wallRes.walls,water.waterFeatures,civic?.precincts ?? [],
    blueprint?.spatialPlan?.railAccess,config.metersPerUnit);
  if (civic) connectCivicSites(civic, l1Streets, wallRes.walls, water.waterFeatures);
  const terminalName=blueprint?.spatialPlan?.railAccess==='outer' && blueprint.spatialPlan.railTerminus;
  const central=terminalName ? serveOuterTerminus(width,height,anchors,l1Streets,water.waterFeatures,
    wallRes.walls,civic?.precincts??[],terminalName) : undefined;
  const stationYards = central ?? buildStationYards(l1Streets, water.waterFeatures, wallRes.walls, civic?.precincts ?? []);
  if(terminalName && !central && anchors.filter(a=>a.kind==='railway').length>1)
    civic?.planningWarnings.push('城外没有可容纳全部进站方向的连续用地，已保留分站');
  const organic = config.morphology !== 'imperial_grid' && (!blueprint || canPlan);
  const mayExpand = externalWards || (!isHarbor && !wallRes.walls.length);
  if (organic && (config.cityScale === 'megacity' || (canPlan && config.cityScale === 'grand_city'))) {
    if (mayExpand) {
      wallRes.urbanBoundaryRing=expandFringe(wallRes.urbanBoundaryRing,coreCenter,width,height,l1Streets,1);
    }
    growStreetNetwork(seed,wallRes.urbanBoundaryRing,wallRes.walls,water.waterFeatures,
      civic?.precincts ?? [],stationYards.map(y=>y.site),l1Streets);
  }
  // STEP 3b — 6-Archetype Contiguous Urban Zone Planner driven by micro-elevation + L1 arterials & bridges!
  const zonePlan = buildCityZonePlan(
    coreCenter,
    config,
    water,
    wallRes.walls,
    wallRes.urbanBoundaryRing,
    seed,
    microTerrain,
    l1Streets,
  );

  // STEP 4 — Dry-ground ward cuts + zone-aware megacity BSP blocks + connected farmland
  const sub = buildBlocksAndAlleys(
    width,
    height,
    coreCenter,
    config,
    water,
    wallRes.walls,
    wallRes.urbanBoundaryRing,
    l1Streets,
    rng,
    { farmland: true, zonePlan, microTerrain, stationSites: stationYards.map(y => y.site) },
  );

  const streets = [...l1Streets, ...sub.blockStreets];
  if (civic) clipPrecincts(streets,civic.precincts);
  const districtLabels = civic && blueprint?.spatialPlan?.wards.length
    ? settleWards(blueprint.spatialPlan.wards.map(w=>({...w,zone:w.zone ?? config.districtZones[w.name]})),civic,sub.blocks,streets)
    : buildDistrictLabels(
    config,
    coreCenter,
    wallRes.urbanBoundaryRing,
    water.waterCaches,
    wallRes.wallSegCaches,
    zonePlan,
    sub.blocks,
  );
  if(central?.length && terminalName) districtLabels.unshift({name:terminalName,
    position:central[0].forecourt[0],kind:'commercial'});
  const microContours = buildMicroContours(width, height, seed, microTerrain);

  const style: StreetLayoutScene['style'] =
    config.morphology === 'crescent_harbor' || settlementKind === 'port' ? 'port_city' : 'walled_city';

  const streetLayout: StreetLayoutScene = {
    settlementKind,
    style,
    eraPreset: config.eraPreset,
    morphology: config.morphology,
    metersPerUnit: config.metersPerUnit,
    cityScale: config.cityScale,
    prosperity: config.prosperity,
    ...(wallRes.walls.length > 0 ? { wall: wallRes.walls[0], walls: wallRes.walls } : { walls: [] }),
    waterFeatures: water.waterFeatures,
    streets,
    ...(stationYards.length ? { stationYards } : {}),
    ...(externalWards || (mayExpand && organic && config.cityScale==='megacity') ? { urbanBoundary:wallRes.urbanBoundaryRing } : {}),
    ...(civic ? { landmarks:civic.landmarks, precincts:civic.precincts, planningWarnings:civic.planningWarnings } : {}),
    blocks: sub.blocks,
    suburbZones: sub.suburbZones,
    districtLabels,
    marketStalls: [],
    trees: [],
    microContours,
    coreCenter: roundPt(coreCenter),
  };

  const routes: RouteEntity[] = [];
  const harborWf = water.waterFeatures.find((wf) => wf.kind === 'harbor');
  const seaDir = water.harborSeaDir ?? [0, 1];
  if (harborWf && harborWf.piers && harborWf.piers.length > 0) {
    for (const anchor of anchors) {
      if (anchor.kind !== 'sea_lane') continue;
      const startPt: Vec2 = anchor.position;
      let bestTip: Vec2 = harborWf.piers[0][2] ?? harborWf.piers[0][0];
      let bestD = Infinity;
      for (const pier of harborWf.piers) {
        const tip = pier[2] ?? pier[0];
        const d = dist(startPt, tip);
        if (d < bestD) {
          bestD = d;
          bestTip = tip;
        }
      }
      const midPt: Vec2 = [
        clamp((startPt[0] + bestTip[0]) * 0.5 + seaDir[0] * 28, 4, width - 4),
        clamp((startPt[1] + bestTip[1]) * 0.5 + seaDir[1] * 28, 4, height - 4),
      ];
      routes.push({
        id: `route-sea-${anchor.id}`,
        name: anchor.label?.trim() || '港湾航线',
        kind: 'sea_lane',
        waypoints: [roundPt(startPt), roundPt(midPt), roundPt(bestTip)],
        status: 'active',
        source: 'generated',
      });
    }
  }

  return {
    streetLayout,
    settlements: [
      ...(civic?.settlements ?? []),
      {
        id: 'center-settlement',
        name: placeBaseTitle,
        kind: settlementKind,
        position: roundPt(coreCenter),
        population: config.cityScale === 'megacity' ? 1200000 : 120000,
        importance: config.cityScale === 'megacity' ? 5 : 4,
        status: 'thriving',
        source: 'generated',
      },
    ],
    routes,
    annotations: [],
    urbanBoundaryRing: wallRes.urbanBoundaryRing,
    ringRolesByBlockId: sub.ringRolesByBlockId,
    wallSegCaches: wallRes.wallSegCaches,
    zonePlan,
  };
}

/* -------------------------------------------------------------------------- */
/* 11. Multi-Tier Vertical Builders (`tiered_citadel`, `stacked_decks`, `B1`) */
/* -------------------------------------------------------------------------- */
export interface BuiltTierBundle {
  tier: CityTierSpec;
  streetLayout: StreetLayoutScene;
  settlements: SettlementEntity[];
  routes: RouteEntity[];
  annotations: AnnotationEntity[];
  terraceRing: Vec2[];
  ringRolesByBlockId: Map<string, CityLandmarkRingHint>;
  wallSegCaches: WallSegCache[];
  zonePlan?: CityZonePlan | null;
}

export function buildUpperTierBundle(
  tier: CityTierSpec,
  stackMode: CityStackMode,
  settlementKind: SettlementKind,
  placeBaseTitle: string,
  width: number,
  height: number,
  baseRing1F: readonly Vec2[],
  prevRing: readonly Vec2[],
  prevRatio: number,
  surfaceTierCount: number,
  config: ResolvedCityConfig,
  seed: string,
  rng: Prng,
): BuiltTierBundle {
  // Always scale directly against 1F baseRing1F (NEVER cumulatively against prevRing!) so 3F never collapses below 0.45!
  const baseCache = buildPolyCache(baseRing1F);
  const rawRatio = tier.radiusRatio ?? computeDefaultTierRadiusRatio(stackMode, tier.zIndex, surfaceTierCount);
  const ratio =
    stackMode === 'stacked_decks'
      ? clamp(rawRatio, 0.88, 0.98)
      : clamp(Math.min(rawRatio, Math.max(0.48, prevRatio - 0.08)), 0.48, 0.85);
  let shiftY = 0;
  if (stackMode === 'tiered_citadel') {
    const baseRy = Math.max(80, (baseCache.maxY - baseCache.minY) * 0.5);
    const maxSafeShift = Math.max(0, (1.0 - ratio - 0.05) * baseRy);
    shiftY = -Math.min(baseRy * (tier.zIndex === 1 ? 0.19 : 0.22), maxSafeShift);
  }
  const terraceRing = closeRing(
    ensurePositiveWinding(
      scaleRingAround(baseCache.open, baseCache.cx, baseCache.cy, ratio, ratio).map(
        ([px, py]) => roundPt([px, py + shiftY]),
      ),
    ),
  );
  const tOpen = stripClosingDuplicate(terraceRing);
  const tCenter = polygonCentroid(tOpen);
  const findExtremeIdx = (dirY: 1 | -1): number => {
    let bestI = 0;
    let bestScore = -Infinity;
    for (let i = 0; i < tOpen.length; i += 1) {
      const score = (tOpen[i][1] - tCenter[1]) * dirY - Math.abs(tOpen[i][0] - tCenter[0]) * 0.35;
      if (score > bestScore) {
        bestScore = score;
        bestI = i;
      }
    }
    return bestI;
  };
  const sIdx = findExtremeIdx(1);
  const nIdx = findExtremeIdx(-1);
  const sPt = roundPt(tOpen[sIdx]);
  const nPt = roundPt(tOpen[nIdx]);
  const isOrthTier = config.morphology === 'imperial_grid';
  const sAng = computeOutwardNormalAngle(
    sPt,
    tOpen[(sIdx - 1 + tOpen.length) % tOpen.length],
    tOpen[(sIdx + 1) % tOpen.length],
    tCenter,
    isOrthTier,
  );
  const nAng = computeOutwardNormalAngle(
    nPt,
    tOpen[(nIdx - 1 + tOpen.length) % tOpen.length],
    tOpen[(nIdx + 1) % tOpen.length],
    tCenter,
    isOrthTier,
  );
  const wall: StreetWallRing = {
    outerRing: terraceRing,
    gates: [
      { id: `gate-${tier.id}-s`, name: `${tier.shortCode} 南门`, position: sPt, angle: sAng, kind: stackMode === 'stacked_decks' ? 'rail_gate' : 'gate' },
      { id: `gate-${tier.id}-n`, name: `${tier.shortCode} 北门`, position: nPt, angle: nAng, kind: 'gate' },
    ],
    thickness: 6.2,
    ringRole: 'outer',
  };
  const tierSpine: StreetSegment = {
    id: `st-tier-axis-${tier.id}`,
    kind: 'arterial',
    points: [nPt, roundPt(tCenter), sPt],
    width: r2(mToUClamped(20.0, config.metersPerUnit, 3.8, 6.8)),
  };
  const wallSegCaches = buildWallSegCaches([wall], 5.5);
  const emptyWater: WaterBuildResult = {
    waterFeatures: [],
    waterCaches: [],
    quayStreets: [],
    riverCenterlines: [],
    islandPolys: [],
    bridgeSpecs: [],
  };
  const tierMicroTerrain = createMicroTerrainField(width, height, `${seed}:${tier.id}`, {
    hub: tCenter,
    rx: Math.max(90, (baseCache.maxX - baseCache.minX) * 0.5 * ratio),
    ry: Math.max(70, (baseCache.maxY - baseCache.minY) * 0.5 * ratio),
    amp: 0.24,
    outerTaper: 0.08,
  });
  const tierZonePlan = buildCityZonePlan(
    tCenter,
    { ...config, waterFeatureMode: 'none' },
    emptyWater,
    [wall],
    terraceRing,
    `${seed}:${tier.id}`,
    tierMicroTerrain,
    [tierSpine],
  );
  const sub = buildBlocksAndAlleys(
    width,
    height,
    tCenter,
    { ...config, waterFeatureMode: 'none' },
    emptyWater,
    [wall],
    terraceRing,
    [tierSpine],
    rng,
    { farmland: false, zonePlan: tierZonePlan, microTerrain: tierMicroTerrain },
  );

  const streetLayout: StreetLayoutScene = {
    settlementKind,
    style: 'walled_city',
    morphology: config.morphology,
    metersPerUnit: config.metersPerUnit,
    cityScale: config.cityScale,
    prosperity: config.prosperity,
    ...(stackMode === 'stacked_decks' ? { groundTint: '#D8D5CE' } : {}),
    wall,
    walls: [wall],
    waterFeatures: [],
    streets: [tierSpine, ...sub.blockStreets],
    blocks: sub.blocks,
    coreCenter: roundPt(tCenter),
    tierMeta: {
      layerId: tier.id,
      zIndex: tier.zIndex,
      label: tier.label,
      shortCode: tier.shortCode,
      stackMode,
      radiusRatio: r2(ratio),
      terraceOuterRing: deepClone(terraceRing),
      lowerTierShadowRing: deepClone(prevRing.slice()),
      ...(tier.role ? { role: tier.role } : {}),
    },
  };

  return {
    tier,
    streetLayout,
    settlements: [
      {
        id: `center-${tier.id}`,
        name: `${placeBaseTitle} · ${tier.shortCode}`,
        kind: settlementKind,
        position: roundPt(tCenter),
        population: 12000,
        importance: 4,
        status: 'thriving',
        source: 'generated',
      },
    ],
    routes: [],
    annotations: [],
    terraceRing,
    ringRolesByBlockId: sub.ringRolesByBlockId,
    wallSegCaches,
    zonePlan: tierZonePlan,
  };
}

/**
 * Wave 2 `[CITY-P0-3]`: Distinct B1 underworld cavern architecture — subterranean stone vaults,
 * dark underground canal, dock/workshop/commercial/plaza cavern chambers, and tunnel galleries,
 * with ZERO surface pitched-roof `'residential'` blocks!
 */
export function buildUnderworldTierBundle(
  tier: CityTierSpec,
  stackMode: CityStackMode,
  settlementKind: SettlementKind,
  placeBaseTitle: string,
  width: number,
  height: number,
  baseRing: readonly Vec2[],
  mpu: number,
  rng: Prng,
): BuiltTierBundle {
  const bc = buildPolyCache(baseRing);
  const cx = bc.cx;
  const cy = bc.cy;
  const blocks: StreetBlockZone[] = [];
  const streets: StreetSegment[] = [];
  const waterFeatures: StreetWaterFeature[] = [];

  // 1. Subterranean dark canal running beneath the city with 2 stone tunnel bridges
  const canalPts: Vec2[] = [];
  const canalHWs: number[] = [];
  for (let i = 0; i <= 24; i += 1) {
    const t = i / 24;
    const x = clamp(cx - 260 + t * 520, 60, width - 60);
    const y = clamp(cy + 78 + Math.sin(t * Math.PI * 1.8) * 32, 80, height - 80);
    canalPts.push(roundPt([x, y]));
    canalHWs.push(11.5);
  }
  const canalPoly = buildRibbonPolygon(canalPts, canalHWs);
  const canalCache = buildPolyCache(canalPoly);
  const uwBridges: StreetBridgeSpec[] = [0.35, 0.65].map((t) => {
    const s = samplePolylineAtT(canalPts, t);
    return {
      position: roundPt(s.point),
      angle: r2(Math.atan2(s.normal[1], s.normal[0])),
      width: 5.5,
      length: 30,
    };
  });
  waterFeatures.push({
    id: 'wf-underworld-canal',
    kind: 'canal',
    polygon: canalPoly,
    centerline: canalPts,
    bridges: uwBridges,
  });

  // 2. Central subterranean vaulted hub plaza
  const hubPts: Vec2[] = [];
  for (let k = 0; k < 8; k += 1) {
    const a = (k / 8) * Math.PI * 2;
    hubPts.push(roundPt([cx + Math.cos(a) * 34, cy + Math.sin(a) * 28]));
  }
  blocks.push({
    id: 'uw-hub-plaza',
    kind: 'plaza',
    zoneArchetype: 'commercial_bustling',
    polygon: closeRing(ensurePositiveWinding(hubPts)),
    buildings: [],
  });

  // 3. Ring of subterranean vaulted stone chambers strictly using underworld kinds (`dock | workshop | commercial | plaza`, ZERO `residential` & ZERO surface terracotta pitched roofs!)
  const chamberKinds: readonly StreetBlockKind[] = ['workshop', 'commercial', 'dock', 'plaza'];
  const basaltVaultPalette = ['#343848', '#2d3140', '#3d4254', '#313646'];
  let vaultSeq = 0;
  for (let i = 0; i < 12; i += 1) {
    const a = (i / 12) * Math.PI * 2 + rng.range(-0.12, 0.12);
    const r = rng.range(92, 225);
    const px = clamp(cx + Math.cos(a) * r, 85, width - 85);
    const py = clamp(cy + Math.sin(a) * r * 0.72, 85, height - 85);
    if (pointInPolyCache(px, py, canalCache) || polyCacheWithinDist(px, py, canalCache, 18)) continue;
    const chW = rng.range(26, 36);
    const chH = rng.range(20, 28);
    const chAng = rng.range(-0.35, 0.35);
    const poly = closeRing(
      ensurePositiveWinding(makeRectPoly(px, py, chW, chH, chAng).map(roundPt)),
    );
    const nearCanal = polyCacheWithinDist(px, py, canalCache, 62);
    const cKind: StreetBlockKind = nearCanal ? 'dock' : chamberKinds[i % chamberKinds.length];
    const cZone: CityUrbanZoneArchetype =
      cKind === 'commercial' || cKind === 'plaza' ? 'commercial_bustling' : 'workshop_harbor';
    // Build compact subterranean vaulted stone alcoves / carved basalt pillars inside non-plaza chambers
    const chamberVaults: StreetBuildingFootprint[] = [];
    if (cKind !== 'plaza') {
      const ca = Math.cos(chAng);
      const sa = Math.sin(chAng);
      const alcoveOffsets: Array<[number, number, number, number]> = [
        [-chW * 0.42, -chH * 0.38, chW * 0.34, chH * 0.32],
        [chW * 0.42, -chH * 0.38, chW * 0.32, chH * 0.30],
        [-chW * 0.40, chH * 0.38, chW * 0.32, chH * 0.30],
        [chW * 0.40, chH * 0.38, chW * 0.34, chH * 0.32],
      ];
      for (const [ox, oy, hw, hh] of alcoveOffsets) {
        if (rng.chance(0.22)) continue;
        const vx = px + ox * ca - oy * sa;
        const vy = py + ox * sa + oy * ca;
        if (pointInPolyCache(vx, vy, canalCache) || polyCacheWithinDist(vx, vy, canalCache, 10)) continue;
        chamberVaults.push({
          id: `uw-vault-${vaultSeq}`,
          polygon: closeRing(ensurePositiveWinding(makeRectPoly(vx, vy, hw, hh, chAng).map(roundPt))),
          kind: cKind,
          roofColor: basaltVaultPalette[vaultSeq % basaltVaultPalette.length],
          heightTier: 1,
          ridgeAngle: r2(chAng),
          zoneArchetype: cZone,
        });
        vaultSeq += 1;
      }
    }
    blocks.push({
      id: `uw-${i}`,
      kind: cKind,
      zoneArchetype: cZone,
      polygon: poly,
      buildings: chamberVaults,
    });
    const open = stripClosingDuplicate(poly);
    let endPt: Vec2 = [px, py];
    for (let s = 0; s < 40; s += 1) {
      if (polySegDistance(open, cx, cy, endPt[0], endPt[1]) >= 3.4) break;
      endPt = [cx + (endPt[0] - cx) * 0.94, cy + (endPt[1] - cy) * 0.94];
    }
    if (dist([cx, cy], endPt) > 14 && !polyCacheSegCloserThan(canalCache, cx, cy, endPt[0], endPt[1], 2.5)) {
      streets.push({
        id: `uw-st-${i}`,
        kind: 'alley',
        points: [roundPt([cx, cy]), roundPt(endPt)],
        width: 5.2,
      });
    }
  }

  // Main subterranean W-E gallery arterial north of the dark canal + canal-side gallery + 2 stone bridge crossing tunnels
  streets.push({
    id: 'uw-main-gallery',
    kind: 'arterial',
    points: [
      roundPt([clamp(cx - 260, 60, width - 60), cy]),
      roundPt([cx, cy]),
      roundPt([clamp(cx + 260, 60, width - 60), cy]),
    ],
    width: 6.4,
  });
  streets.push({
    id: 'uw-canal-gallery',
    kind: 'street',
    points: [
      roundPt([clamp(cx - 220, 60, width - 60), clamp(cy + 145, 70, height - 70)]),
      roundPt([cx, clamp(cy + 150, 70, height - 70)]),
      roundPt([clamp(cx + 220, 60, width - 60), clamp(cy + 145, 70, height - 70)]),
    ],
    width: 5.0,
  });
  for (let bi = 0; bi < uwBridges.length; bi += 1) {
    const br = uwBridges[bi];
    const ca = Math.cos(br.angle);
    const sa = Math.sin(br.angle);
    const halfL = (br.length ?? 30) * 0.5;
    const pA = roundPt([br.position[0] - ca * halfL, br.position[1] - sa * halfL]);
    const pB = roundPt([br.position[0] + ca * halfL, br.position[1] + sa * halfL]);
    const northEnd = pA[1] < pB[1] ? pA : pB;
    const southEnd = pA[1] < pB[1] ? pB : pA;
    streets.push({
      id: `uw-bridge-link-${bi}`,
      kind: 'street',
      points: [
        roundPt([northEnd[0], cy]),
        northEnd,
        br.position,
        southEnd,
        roundPt([southEnd[0], clamp(cy + 148, 70, height - 70)]),
      ],
      width: 5.2,
    });
  }

  const streetLayout: StreetLayoutScene = {
    settlementKind,
    style: 'walled_city',
    groundTint: '#232028',
    metersPerUnit: mpu,
    walls: [],
    waterFeatures,
    streets,
    blocks,
    districtLabels: [
      { name: '暗渠黑市大厅', position: roundPt([cx, cy]), kind: 'plaza', zoneArchetype: 'commercial_bustling' },
      { name: '地下暗渠码头', position: roundPt([cx + 120, cy + 54]), kind: 'dock', zoneArchetype: 'workshop_harbor' },
      { name: '深层地窖石廊', position: roundPt([cx - 135, cy - 42]), kind: 'workshop', zoneArchetype: 'workshop_harbor' },
    ],
    coreCenter: roundPt([cx, cy]),
    tierMeta: {
      layerId: tier.id,
      zIndex: tier.zIndex,
      label: tier.label,
      shortCode: tier.shortCode,
      stackMode,
      radiusRatio: 0.72,
      role: 'underworld',
    },
  };
  return {
    tier,
    streetLayout,
    settlements: [
      {
        id: `center-${tier.id}`,
        name: `${placeBaseTitle} · ${tier.shortCode}`,
        kind: 'landmark',
        position: roundPt([cx, cy]),
        population: 2000,
        importance: 3,
        status: 'thriving',
        source: 'generated',
      },
    ],
    routes: [],
    annotations: [],
    terraceRing: baseRing.slice(),
    ringRolesByBlockId: new Map(),
    wallSegCaches: [],
    zonePlan: null,
  };
}

export function computeAlignedVerticalLinks(
  orderedBundlesAsc: readonly BuiltTierBundle[],
  width: number,
  height: number,
  eraPreset?: EraPresetId,
  stackMode: CityStackMode = 'tiered_citadel',
): VerticalPortal[] {
  const portals: VerticalPortal[] = [];
  for (let i = 0; i < orderedBundlesAsc.length; i += 1) {
    orderedBundlesAsc[i].streetLayout.verticalLinks = [];
  }
  const allowSurfaceElevators =
    eraPreset === 'modern' ||
    eraPreset === 'steam' ||
    (stackMode === 'stacked_decks' && eraPreset !== 'fantasy');

  for (let i = 0; i < orderedBundlesAsc.length - 1; i += 1) {
    const lower = orderedBundlesAsc[i];
    const upper = orderedBundlesAsc[i + 1];
    const upperOpen = stripClosingDuplicate(upper.terraceRing);
    const upperCache = buildPolyCache(upperOpen);
    const center: Vec2 = upper.streetLayout.coreCenter ?? [upperCache.cx, upperCache.cy];
    const rxU = Math.max(48, (upperCache.maxX - upperCache.minX) * 0.5);
    const ryU = Math.max(40, (upperCache.maxY - upperCache.minY) * 0.5);

    const lowerWaters = lower.streetLayout.waterFeatures.map((wf) => buildPolyCache(wf.polygon));
    const upperWaters = upper.streetLayout.waterFeatures.map((wf) => buildPolyCache(wf.polygon));
    const existingLinksOnBoth = [
      ...(lower.streetLayout.verticalLinks ?? []),
      ...(upper.streetLayout.verticalLinks ?? []),
    ];

    // Pick DISTINCT well-separated positions per adjacent tier pair so `2F` up & down links are ALWAYS >= 24u apart!
    const isUnderworldLink = lower.tier.zIndex < 0;
    const isFirstAscent = lower.tier.zIndex === 0 && upper.tier.zIndex === 1;
    let rawTargets: Array<[Vec2, string]>;
    if (isUnderworldLink) {
      // B1 <-> 1F: place outside 2F plinth (if tiered_citadel) along W/E flanks of 1F outer ring
      const tier2F = orderedBundlesAsc.find((b) => b.tier.zIndex === 1);
      const r2F = tier2F?.streetLayout.tierMeta?.radiusRatio ?? 0.72;
      const fracX = stackMode === 'tiered_citadel' ? clamp((r2F + 1.0) * 0.49, 0.78, 0.88) : 0.42;
      rawTargets = [
        [[center[0] - rxU * fracX, center[1] - 18], '西井'],
        [[center[0] + rxU * fracX, center[1] - 18], '东井'],
      ];
    } else if (isFirstAscent) {
      // 1F <-> 2F: South & North terrace grand stairways along 2F outer cliff edge
      rawTargets = [
        [[center[0], center[1] + ryU * 0.78], '南阶'],
        [[center[0], center[1] - ryU * 0.78], '北阶'],
      ];
    } else if (upper.tier.zIndex === 2) {
      // 2F <-> 3F: West & East upper citadel stairways/ramps (orthogonal to N/S 1F<->2F links -> > 120u separation!)
      rawTargets = [
        [[center[0] - rxU * 0.68, center[1]], '西阶'],
        [[center[0] + rxU * 0.68, center[1]], '东阶'],
      ];
    } else {
      const alt = upper.tier.zIndex % 2 === 0;
      rawTargets = alt
        ? [
            [[center[0] - rxU * 0.56, center[1] - ryU * 0.52], '西北阶'],
            [[center[0] + rxU * 0.56, center[1] + ryU * 0.52], '东南阶'],
          ]
        : [
            [[center[0] + rxU * 0.56, center[1] - ryU * 0.52], '东北阶'],
            [[center[0] - rxU * 0.56, center[1] + ryU * 0.52], '西南阶'],
          ];
    }

    if (isUnderworldLink && upper.streetLayout.precincts?.length) {
      const core = upper.streetLayout.precincts.find(p=>p.purpose==='palace');
      if (core) {
        const [[x1,y1],,[x2,y2]]=core.polygon;
        rawTargets = [[[x1-7,(y1+y2)/2],'西井'],[[x2+7,(y1+y2)/2],'东井']];
      }
    }
    const snapCleanLanding = (target: Vec2): Vec2 => {
      const clamped: Vec2 = [clamp(target[0], 70, width - 70), clamp(target[1], 70, height - 70)];
      const isOk = (pt: Vec2): boolean => {
        if (lowerWaters.some((wc) => pointInPolyCache(pt[0], pt[1], wc) || polyCacheWithinDist(pt[0], pt[1], wc, 10))) {
          return false;
        }
        if (upperWaters.some((wc) => pointInPolyCache(pt[0], pt[1], wc) || polyCacheWithinDist(pt[0], pt[1], wc, 10))) {
          return false;
        }
        if (upper.streetLayout.precincts?.some(p=>pointInPolyCache(...pt,buildPolyCache(p.polygon)))) return false;
        if (existingLinksOnBoth.some((el) => dist(el.position, pt) < 36)) return false;
        return true;
      };
      if (isOk(clamped)) return clamped;
      for (const rad of [18, 36, 56, 80]) {
        for (let d = 0; d < 12; d += 1) {
          const ang = (d / 12) * Math.PI * 2;
          const cand: Vec2 = [
            clamp(clamped[0] + Math.cos(ang) * rad, 70, width - 70),
            clamp(clamped[1] + Math.sin(ang) * rad, 70, height - 70),
          ];
          if (isOk(cand)) return cand;
        }
      }
      return clamped;
    };

    for (let k = 0; k < rawTargets.length; k += 1) {
      const [rawPos, dir] = rawTargets[k];
      const pos = roundPt(snapCleanLanding(rawPos));
      const useElevator = !isUnderworldLink && allowSurfaceElevators;
      const kind: VerticalPortalKind = useElevator ? 'elevator' : 'stairs';
      const linkKind: StreetVerticalLinkKind = useElevator
        ? 'elevator'
        : k % 2 === 0
          ? 'stairway'
          : 'ramp';
      const pid = `vportal-${lower.tier.id}-${upper.tier.id}-${k}`;
      portals.push({
        id: pid,
        kind,
        label: `${lower.tier.shortCode} ↔ ${upper.tier.shortCode} (${dir})`,
        fromZLayerId: lower.tier.id,
        toZLayerId: upper.tier.id,
        position: pos,
      });
      const upLink = {
        id: `${pid}-up`,
        kind: linkKind,
        label: `通往 ${upper.tier.shortCode} (${dir})`,
        position: pos,
        fromLayerId: lower.tier.id,
        toLayerId: upper.tier.id,
        direction: 'up' as const,
      };
      const downLink = {
        id: `${pid}-down`,
        kind: linkKind,
        label: `通往 ${lower.tier.shortCode} (${dir})`,
        position: pos,
        fromLayerId: upper.tier.id,
        toLayerId: lower.tier.id,
        direction: 'down' as const,
      };
      lower.streetLayout.verticalLinks!.push(upLink);
      upper.streetLayout.verticalLinks!.push(downLink);
      existingLinksOnBoth.push(upLink, downLink);
    }
  }
  return portals;
}
