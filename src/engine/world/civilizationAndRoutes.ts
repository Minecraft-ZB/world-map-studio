/**
 * World Map Studio — Stage 5: Settlements, Terrain-Weighted Routes, Feature Symbols (incl. Volcano Peaks) & Regions
 *
 * Pure TypeScript, zero DOM / React dependencies, 100% deterministic.
 */

import type {
  FeatureSymbolKind,
  MeshData,
  RenderedFeatureSymbol,
} from '../../schema/engine-contract';
import type {
  BiomeId,
  MapDocumentV1,
  RegionEntity,
  RegionKind,
  RoadDensityTier,
  RouteEntity,
  SettlementEntity,
  SettlementKind,
  Vec2,
} from '../../schema/types';
import {
  chaikinSmoothClosed,
  clamp,
  clamp01,
  computeBBox,
  dist,
  distSq,
  extractBoundaryRings,
  pointInPolygon,
  polygonArea,
  stripClosingDuplicate,
} from '../geometry';
import {
  generateRegionName,
  generateRouteName,
  generateSettlementName,
} from '../names';
import {
  LandRoutePlanarGuard,
  buildAirLaneArc,
  classifyOverlandRoadTier,
  computeConnectedRailBackboneEdgeKeys,
  computeHubDepartureAngleRad,
  computePortSeaLanePlan,
  computeRoadLoopQuota,
  findTerrainPath,
  repairMaterializedRailBackboneConnectivity,
  splitEdgeViaIntermediateHubs,
  synthesizeNonCrossingLandPath,
  type PathfindingTerrain,
  type PlanarOverlandEdgeInput,
} from '../pathfinding';
import { createPrng, cyrb128 } from '../prng';
import {
  cellHashUint32,
  cellHashUnit,
  type HydrologyStageData,
  type ProceduralRealmStageData,
  extractCustomGeographyFromDoc,
} from './meshAndElevation';
import { findInteriorAnchor } from './realmsAndProvinces';

export function scatterFeatureSymbols(
  mesh: MeshData,
  width: number,
  height: number,
  seed: string,
  seaLevel: number,
  roughness: number,
  elevation: Float64Array,
  flux: Float64Array,
  isLand: Uint8Array,
  isLake: Uint8Array,
  biomes: readonly BiomeId[],
): RenderedFeatureSymbol[] {
  const n = mesh.cellCount;
  const params = { roughness };
  // Scatter deterministic cartographic feature symbols via independent per-cell hashing.
  // Eliminates sequential PRNG butterfly effects: editing cell C never shifts any non-adjacent cell.
  interface FeatureCandidate {
    kind: FeatureSymbolKind;
    position: Vec2;
    scale: number;
    variant: number;
    priority: number;
  }

  const featureSeedHashes = cyrb128(`${seed}::rivers::features`);
  const candidates: Array<FeatureCandidate | undefined> = new Array(n);
  const spacingScale = Math.sqrt((width * height) / Math.max(100, n));
  const minSymbolSpacingSq = Math.pow(spacingScale * 0.85, 2);
  const jitter = spacingScale * 0.22;

  for (let i = 0; i < n; i++) {
    if (isLand[i] === 0) continue;
    const biome = biomes[i];
    const aboveSea =
      seaLevel < 0.99 ? Math.max(0, (elevation[i] - seaLevel) / (1 - seaLevel)) : 0;

    const uVolcano = cellHashUnit(featureSeedHashes, i, 1);
    const uScale = cellHashUnit(featureSeedHashes, i, 2);
    const uProb = cellHashUnit(featureSeedHashes, i, 3);
    const uJx = cellHashUnit(featureSeedHashes, i, 4);
    const uJy = cellHashUnit(featureSeedHashes, i, 5);
    const uVar = cellHashUint32(featureSeedHashes, i, 6) & 3;
    const uPriority = cellHashUint32(featureSeedHashes, i, 7);

    let kind: FeatureSymbolKind | null = null;
    let prob = 0;
    let baseScale = 1.0;

    if (biome === 'mountain' || (biome === 'snow' && aboveSea > 0.6)) {
      kind =
        aboveSea > 0.88 && params.roughness > 0.65 && uVolcano < 0.08
          ? 'volcano'
          : 'mountain';
      prob = 0.52;
      baseScale = 0.85 + aboveSea * 0.55;
    } else if (aboveSea > 0.42 && aboveSea <= 0.56) {
      kind = 'hill';
      prob = 0.34;
      baseScale = 0.85 + uScale * 0.25;
    } else if (biome === 'taiga') {
      kind = 'pine_tree';
      prob = 0.32;
      baseScale = 0.8 + uScale * 0.35;
    } else if (biome === 'temperate_forest') {
      kind = 'deciduous_tree';
      prob = 0.3;
      baseScale = 0.82 + uScale * 0.32;
    } else if (biome === 'tropical_forest') {
      kind = 'palm_tree';
      prob = 0.28;
      baseScale = 0.85 + uScale * 0.3;
    } else if (biome === 'desert') {
      kind = 'dune';
      prob = 0.22;
      baseScale = 0.85 + uScale * 0.3;
    } else if (biome === 'wetland') {
      kind = 'marsh';
      prob = 0.36;
      baseScale = 0.85 + uScale * 0.25;
    }

    if (!kind || uProb >= prob) continue;

    const px = clamp(mesh.points[i * 2] + (uJx * 2 - 1) * jitter, 8, width - 8);
    const py = clamp(mesh.points[i * 2 + 1] + (uJy * 2 - 1) * jitter, 8, height - 8);
    candidates[i] = {
      kind,
      position: [px, py],
      scale: Math.round(baseScale * 100) / 100,
      variant: uVar,
      priority: uPriority,
    };
  }

  const featureSymbols: RenderedFeatureSymbol[] = [];
  for (let i = 0; i < n; i++) {
    const cand = candidates[i];
    if (!cand) continue;
    let crowded = false;
    const nbs = mesh.cellNeighbors[i];
    for (let j = 0; j < nbs.length; j++) {
      const nb = nbs[j];
      const nbCand = candidates[nb];
      if (!nbCand) continue;
      if (distSq(cand.position, nbCand.position) < minSymbolSpacingSq) {
        if (
          nbCand.priority > cand.priority ||
          (nbCand.priority === cand.priority && nb < i)
        ) {
          crowded = true;
          break;
        }
      }
    }
    if (crowded) continue;
    featureSymbols.push({
      id: `feat_${i}`,
      kind: cand.kind,
      position: cand.position,
      scale: cand.scale,
      cellId: i,
      variant: cand.variant,
    });
  }

  // Guarantee at least one volcanic peak symbol on high-roughness worlds (`roughness > 0.72`)
  // with prominent alpine summits (`aboveSea > 0.74`), preferring inland off-river peaks so
  // natural rough worlds reliably render copperplate `'volcano'` relief stamps without affecting default roughness.
  if (params.roughness > 0.72 && !featureSymbols.some((f) => f.kind === 'volcano')) {
    let bestInlandVolcCell = -1;
    let bestInlandVolcElev = -1;
    let bestAnyVolcCell = -1;
    let bestAnyVolcElev = -1;
    let highPeakCount = 0;
    for (let i = 0; i < n; i += 1) {
      if (isLand[i] === 0) continue;
      const aboveSea =
        seaLevel < 0.99 ? Math.max(0, (elevation[i] - seaLevel) / (1 - seaLevel)) : 0;
      if (aboveSea > 0.74) {
        highPeakCount += 1;
        if (elevation[i] > bestAnyVolcElev) {
          bestAnyVolcElev = elevation[i];
          bestAnyVolcCell = i;
        }
        const nbs = mesh.cellNeighbors[i];
        let allLandNbs = nbs.length > 0;
        for (let j = 0; j < nbs.length; j += 1) {
          const nb = nbs[j];
          if (isLand[nb] === 0 || isLake[nb] === 1) {
            allLandNbs = false;
            break;
          }
        }
        if (allLandNbs && flux[i] < 8 && elevation[i] > bestInlandVolcElev) {
          bestInlandVolcElev = elevation[i];
          bestInlandVolcCell = i;
        }
      }
    }
    const bestVolcCell = bestInlandVolcCell >= 0 ? bestInlandVolcCell : bestAnyVolcCell;
    if (highPeakCount >= 2 && bestVolcCell >= 0) {
      const existingIdx = featureSymbols.findIndex((f) => f.cellId === bestVolcCell);
      if (existingIdx >= 0) {
        featureSymbols[existingIdx] = {
          ...featureSymbols[existingIdx],
          kind: 'volcano',
        };
      } else {
        featureSymbols.push({
          id: `feat_${bestVolcCell}`,
          kind: 'volcano',
          position: [mesh.points[bestVolcCell * 2], mesh.points[bestVolcCell * 2 + 1]],
          scale: 1.35,
          cellId: bestVolcCell,
          variant: cellHashUint32(featureSeedHashes, bestVolcCell, 6) & 3,
        });
      }
    }
  }

  return featureSymbols;
}

/* -------------------------------------------------------------------------- */
/* Stage 5: Procedural Regions, Settlements & Terrain-Weighted Routes         */
/* -------------------------------------------------------------------------- */

function extractProceduralRegions(
  hydro: HydrologyStageData,
  seed: string,
): RegionEntity[] {
  const { mesh, isLand, biomes } = hydro;
  const { width, height } = mesh;
  const n = mesh.cellCount;
  const rng = createPrng(seed).fork('regions');
  const nameRng = createPrng(seed).fork('names').fork('regions');
  const usedNames = new Set<string>();

  interface ClusterCandidate {
    kind: RegionKind;
    cells: number[];
  }

  const targetDefs: Array<{
    kind: RegionKind;
    match: (cid: number) => boolean;
    minCells: number;
    maxKeep: number;
  }> = [
    {
      kind: 'mountain_range',
      match: (c) => isLand[c] === 1 && (biomes[c] === 'mountain' || biomes[c] === 'snow'),
      minCells: Math.max(12, Math.round(n * 0.005)),
      maxKeep: 2,
    },
    {
      kind: 'forest',
      match: (c) =>
        isLand[c] === 1 &&
        (biomes[c] === 'temperate_forest' ||
          biomes[c] === 'taiga' ||
          biomes[c] === 'tropical_forest'),
      minCells: Math.max(22, Math.round(n * 0.01)),
      maxKeep: 2,
    },
    {
      kind: 'desert',
      match: (c) => isLand[c] === 1 && biomes[c] === 'desert',
      minCells: Math.max(16, Math.round(n * 0.008)),
      maxKeep: 1,
    },
    {
      kind: 'plains',
      match: (c) =>
        isLand[c] === 1 &&
        (biomes[c] === 'grassland' || biomes[c] === 'savanna' || biomes[c] === 'farmland'),
      minCells: Math.max(24, Math.round(n * 0.012)),
      maxKeep: 1,
    },
    {
      kind: 'swamp',
      match: (c) => isLand[c] === 1 && biomes[c] === 'wetland',
      minCells: Math.max(10, Math.round(n * 0.004)),
      maxKeep: 1,
    },
  ];

  const chosen: ClusterCandidate[] = [];

  for (const def of targetDefs) {
    const visited = new Uint8Array(n);
    const comps: number[][] = [];

    for (let i = 0; i < n; i++) {
      if (visited[i] === 1 || !def.match(i)) continue;
      const comp: number[] = [];
      const stack: number[] = [i];
      visited[i] = 1;
      while (stack.length > 0) {
        const u = stack.pop()!;
        comp.push(u);
        const nbs = mesh.cellNeighbors[u];
        for (let j = 0; j < nbs.length; j++) {
          const nb = nbs[j];
          if (visited[nb] === 0 && def.match(nb)) {
            visited[nb] = 1;
            stack.push(nb);
          }
        }
      }
      if (comp.length >= def.minCells) {
        comps.push(comp);
      }
    }

    comps.sort((a, b) => b.length - a.length);
    for (let k = 0; k < Math.min(def.maxKeep, comps.length); k++) {
      chosen.push({ kind: def.kind, cells: comps[k] });
    }
  }

  // Deterministic tie-break shuffle weight (keeps order stable while using rng)
  void rng.next();

  const regions: RegionEntity[] = [];
  for (let idx = 0; idx < chosen.length; idx++) {
    const { kind, cells } = chosen[idx];
    const boundary = extractBoundaryRings(cells, mesh.cellPolygons);
    if (boundary.outerRings.length === 0) continue;

    // Pick largest outer ring
    let bestRing = boundary.outerRings[0];
    let bestArea = polygonArea(bestRing);
    for (let r = 1; r < boundary.outerRings.length; r++) {
      const a = polygonArea(boundary.outerRings[r]);
      if (a > bestArea) {
        bestArea = a;
        bestRing = boundary.outerRings[r];
      }
    }

    const smoothed = chaikinSmoothClosed(bestRing, 1, width, height);
    if (smoothed.length < 4) continue;

    const cellSet = new Set<number>(cells);
    const anchor = findInteriorAnchor(cells, cellSet, mesh, smoothed[0]);

    regions.push({
      id: `region_${regions.length}`,
      name: generateRegionName(nameRng, kind, usedNames),
      kind,
      labelAnchor: anchor,
      geometry: {
        type: 'Polygon',
        coordinates: [smoothed],
      },
      source: 'generated',
    });
  }

  return regions;
}

export function generateProceduralCivilization(
  doc: MapDocumentV1,
  hydro: HydrologyStageData,
  procRealms: ProceduralRealmStageData,
  cellRealmIds: readonly (string | null)[],
): {
  settlements: SettlementEntity[];
  routes: RouteEntity[];
  regions: RegionEntity[];
} {
  const { mesh, isLand, isOcean, elevation, biomes, flux, seaLevel } = hydro;
  const { seed, params } = doc.generator;
  const n = mesh.cellCount;

  const townRng = createPrng(seed).fork('towns');
  const nameRng = createPrng(seed).fork('names').fork('towns');
  const usedNames = new Set<string>();

  const realmCultureMap = new Map<string, number>();
  doc.layers.realms.forEach((realm, idx) => {
    realmCultureMap.set(realm.id, idx);
  });

  const settlements: SettlementEntity[] = [];
  const usedCells = new Set<number>();

  // Helper: check if cell touches ocean
  const isCoastalCell = (cid: number): boolean => {
    const nbs = mesh.cellNeighbors[cid];
    for (let j = 0; j < nbs.length; j++) {
      if (isOcean[nbs[j]] === 1) return true;
    }
    return false;
  };

  // Helper: check if cell lies on a realm border
  const isBorderCell = (cid: number): boolean => {
    const myRealm = cellRealmIds[cid];
    if (!myRealm) return false;
    const nbs = mesh.cellNeighbors[cid];
    for (let j = 0; j < nbs.length; j++) {
      const nb = nbs[j];
      if (isLand[nb] === 1 && cellRealmIds[nb] !== myRealm) return true;
    }
    return false;
  };

  // 1. Place one capital per procedural realm at its capital cell (guaranteed on land)
  for (let r = 0; r < procRealms.actualCount; r++) {
    const realmId = `realm_${r}`;
    const capCell = procRealms.capitalCells[r];
    if (capCell < 0 || capCell >= n || isLand[capCell] === 0) continue;

    usedCells.add(capCell);
    const id = `settle_${settlements.length}`;
    const pos: Vec2 = [mesh.points[capCell * 2], mesh.points[capCell * 2 + 1]];
    const name = generateSettlementName(
      nameRng,
      'capital',
      r,
      biomes[capCell],
      usedNames,
    );
    const population = townRng.nextInt(55_000, 185_000);

    settlements.push({
      id,
      name,
      kind: 'capital',
      status: 'thriving',
      position: pos,
      realmId,
      importance: 5,
      population,
      source: 'generated',
    });

    const realmEntity = doc.layers.realms.find((rl) => rl.id === realmId);
    if (realmEntity) {
      realmEntity.capitalId = id;
    }
  }

  // 2. Score remaining land cells and place towns / cities / ports / fortresses / ruins
  const density = clamp01(params.settlementDensity);
  const extraTarget =
    hydro.landCellCount === 0 || density <= 0
      ? 0
      : Math.min(
          42,
          Math.max(
            density > 0.05 ? 3 : 0,
            Math.round(Math.sqrt(hydro.landCellCount) * density * 1.1),
          ),
        );

  if (extraTarget > 0) {
    // Precompute connected land components so archipelago/shattered islands get balanced settlement quotas
    const settleCompId = new Int32Array(n).fill(-1);
    const settleCompCells: number[][] = [];
    const compQ = new Int32Array(n);
    for (let i = 0; i < n; i += 1) {
      if (isLand[i] === 0 || settleCompId[i] >= 0) continue;
      const cid = settleCompCells.length;
      const list: number[] = [];
      let qH = 0;
      let qT = 0;
      settleCompId[i] = cid;
      compQ[qT++] = i;
      while (qH < qT) {
        const u = compQ[qH++];
        list.push(u);
        const nbs = mesh.cellNeighbors[u];
        for (let j = 0; j < nbs.length; j += 1) {
          const nb = nbs[j];
          if (isLand[nb] === 1 && settleCompId[nb] < 0) {
            settleCompId[nb] = cid;
            compQ[qT++] = nb;
          }
        }
      }
      settleCompCells.push(list);
    }

    const scored: Array<{
      cellId: number;
      score: number;
      coastal: boolean;
      border: boolean;
      fertileInland: boolean;
      compId: number;
    }> = [];
    for (let i = 0; i < n; i++) {
      if (isLand[i] === 0 || usedCells.has(i)) continue;
      const b = biomes[i];
      const aboveSea =
        seaLevel < 0.99 ? Math.max(0, (elevation[i] - seaLevel) / (1 - seaLevel)) : 0;
      const coastal = isCoastalCell(i);
      const border = isBorderCell(i);
      const fertileInland =
        !coastal &&
        aboveSea < 0.34 &&
        (b === 'grassland' || b === 'farmland' || b === 'temperate_forest' || b === 'savanna');

      let score = 1.0;
      if (b === 'grassland' || b === 'temperate_forest' || b === 'farmland') score += 2.6;
      else if (b === 'savanna' || b === 'taiga') score += 1.6;
      else if (b === 'tropical_forest') score += 1.0;
      else if (b === 'desert' || b === 'tundra') score -= 0.8;
      else if (b === 'mountain' || b === 'snow' || b === 'wetland') score -= 2.2;

      if (aboveSea < 0.32) score += 1.2;
      if (flux[i] > 8) score += 2.1; // Rivers attract towns
      if (coastal) score += 1.85; // Natural harbors (balanced so inland plains stay competitive)
      if (border) score += 0.6;
      score += townRng.range(0, 1.8);

      scored.push({
        cellId: i,
        score,
        coastal,
        border,
        fertileInland,
        compId: settleCompId[i],
      });
    }

    scored.sort((a, b) => b.score - a.score);

    const totalExpected = settlements.length + extraTarget;
    let minSep = Math.sqrt((mesh.width * mesh.height) / Math.max(4, totalExpected * 2.2)) * 0.65;
    let placedExtra = 0;

    const placeCandidateSettlement = (
      cand: (typeof scored)[number],
      sepSq: number,
      forceInlandTown = false,
    ): boolean => {
      if (usedCells.has(cand.cellId)) return false;
      const pos: Vec2 = [mesh.points[cand.cellId * 2], mesh.points[cand.cellId * 2 + 1]];
      for (let s = 0; s < settlements.length; s++) {
        if (distSq(pos, settlements[s].position) < sepSq) {
          return false;
        }
      }

      usedCells.add(cand.cellId);
      placedExtra++;

      const realmId = cellRealmIds[cand.cellId];
      const cultureIdx = realmId !== null ? (realmCultureMap.get(realmId) ?? 0) : townRng.nextInt(0, 5);
      const biome = biomes[cand.cellId];

      const eraPreset = doc.view.eraPreset;
      let kind: SettlementKind;
      let status: SettlementEntity['status'] = 'thriving';
      let importance = 3;
      let population = townRng.nextInt(3_500, 16_000);

      if (!forceInlandTown && cand.coastal && townRng.chance(eraPreset === 'steam' ? 0.65 : 0.55)) {
        kind = 'port';
        importance = placedExtra <= Math.ceil(extraTarget * 0.35) ? 4 : 3;
        population = townRng.nextInt(12_000, 48_000);
      } else if (placedExtra <= Math.ceil(extraTarget * 0.25)) {
        kind = 'city';
        importance = 4;
        population = townRng.nextInt(22_000, 75_000);
      } else if (
        eraPreset === 'modern' &&
        placedExtra <= Math.ceil(extraTarget * 0.65) &&
        biome !== 'mountain' &&
        biome !== 'snow' &&
        biome !== 'wetland' &&
        townRng.chance(0.48)
      ) {
        kind = 'airport';
        importance = 4;
        population = townRng.nextInt(10_000, 32_000);
      } else if (
        !forceInlandTown &&
        eraPreset !== 'modern' &&
        (cand.border || biome === 'mountain' || biome === 'tundra') &&
        townRng.chance(eraPreset === 'fantasy' ? 0.44 : 0.35)
      ) {
        kind = 'fortress';
        importance = 3;
        population = townRng.nextInt(2_000, 11_000);
      } else if (
        !forceInlandTown &&
        eraPreset !== 'modern' &&
        townRng.chance(eraPreset === 'fantasy' ? 0.11 : 0.08)
      ) {
        kind = 'ruin';
        status = 'ruined';
        importance = 2;
        population = 0;
      } else if (
        forceInlandTown ||
        placedExtra <=
          Math.ceil(extraTarget * (eraPreset === 'steam' ? 0.82 : eraPreset === 'modern' ? 0.86 : 0.72))
      ) {
        kind = 'town';
        importance = 3;
        population = townRng.nextInt(4_500, 19_000);
      } else {
        kind = 'village';
        importance = 2;
        population = townRng.nextInt(600, 3_800);
      }

      settlements.push({
        id: `settle_${settlements.length}`,
        name: generateSettlementName(nameRng, kind, cultureIdx, biome, usedNames),
        kind,
        status,
        position: pos,
        realmId,
        importance,
        population,
        source: 'generated',
      });
      return true;
    };

    // Pass 0A: Inhabited Island Quota — ensure major habitable islands (>= 18 cells) aren't left desolate
    if (settleCompCells.length > 1) {
      const settledComps = new Set<number>();
      for (let s = 0; s < settlements.length; s += 1) {
        const cid = mesh.findCell(settlements[s].position[0], settlements[s].position[1]);
        if (cid >= 0 && settleCompId[cid] >= 0) {
          settledComps.add(settleCompId[cid]);
        }
      }
      const islandQuota = Math.min(extraTarget, Math.max(2, Math.floor(extraTarget * 0.35)));
      const emptyIslands = settleCompCells
        .map((cells, cid) => ({ cid, size: cells.length }))
        .filter((it) => it.size >= 18 && !settledComps.has(it.cid))
        .sort((a, b) => b.size - a.size);
      const islandSepSq = Math.pow(minSep * 0.72, 2);
      let placedIslands = 0;
      for (let idx = 0; idx < emptyIslands.length && placedIslands < islandQuota && placedExtra < extraTarget; idx += 1) {
        const targetComp = emptyIslands[idx].cid;
        for (let k = 0; k < scored.length; k += 1) {
          const cand = scored[k];
          if (cand.compId !== targetComp) continue;
          if (placeCandidateSettlement(cand, islandSepSq, false)) {
            placedIslands += 1;
            settledComps.add(targetComp);
            break;
          }
        }
      }
    }

    // Pass 0B: Fertile Inland Plains Quota — keep broad fertile continental/inland-sea interiors populated
    if (extraTarget >= 6) {
      const inlandQuota = Math.min(extraTarget - placedExtra, Math.max(2, Math.floor(extraTarget * 0.25)));
      const inlandSepSq = Math.pow(minSep * 1.05, 2);
      let placedInland = 0;
      for (let k = 0; k < scored.length && placedInland < inlandQuota && placedExtra < extraTarget; k += 1) {
        const cand = scored[k];
        if (!cand.fertileInland) continue;
        if (placeCandidateSettlement(cand, inlandSepSq, true)) {
          placedInland += 1;
        }
      }
    }

    // Standard multi-pass global placement for remaining settlement quota
    for (let pass = 0; pass < 3 && placedExtra < extraTarget; pass++) {
      const minSepSq = minSep * minSep;
      for (let k = 0; k < scored.length && placedExtra < extraTarget; k++) {
        placeCandidateSettlement(scored[k], minSepSq, false);
      }
      minSep *= 0.65;
    }
  }

  // Modern-era guarantee: raise airport pairing reliability (>= 2 airports on populated modern maps)
  if (doc.view.eraPreset === 'modern' && settlements.length >= 4) {
    const curAirports = settlements.filter((s) => s.kind === 'airport' && s.status !== 'ruined');
    const desiredMinAirports = Math.min(3, Math.max(2, Math.floor(settlements.length / 5)));
    if (curAirports.length < desiredMinAirports) {
      let needed = desiredMinAirports - curAirports.length;
      const hubs = settlements
        .filter((s) => s.status !== 'ruined' && (s.kind === 'capital' || s.kind === 'city'))
        .sort((a, b) => b.importance - a.importance || a.id.localeCompare(b.id));
      for (let h = 0; h < hubs.length && needed > 0; h += 1) {
        const hub = hubs[h];
        if (settlements.some((s) => s.kind === 'airport' && dist(s.position, hub.position) < 110)) {
          continue;
        }
        let bestCell = -1;
        let bestScore = -Infinity;
        for (let i = 0; i < n; i += 1) {
          if (isLand[i] === 0 || usedCells.has(i)) continue;
          const b = biomes[i];
          if (b === 'mountain' || b === 'snow' || b === 'wetland') continue;
          const pt: Vec2 = [mesh.points[i * 2], mesh.points[i * 2 + 1]];
          const dHub = dist(pt, hub.position);
          if (dHub < 32 || dHub > 105) continue;
          if (settlements.some((s) => dist(s.position, pt) < 30)) continue;
          const sc = 4.0 - Math.abs(dHub - 58) * 0.04 + (b === 'grassland' || b === 'farmland' ? 1.2 : 0);
          if (sc > bestScore) {
            bestScore = sc;
            bestCell = i;
          }
        }
        if (bestCell >= 0) {
          usedCells.add(bestCell);
          const realmId = cellRealmIds[bestCell];
          const cultureIdx =
            realmId !== null ? (realmCultureMap.get(realmId) ?? 0) : townRng.nextInt(0, 5);
          settlements.push({
            id: `settle_${settlements.length}`,
            name: generateSettlementName(
              nameRng,
              'airport',
              cultureIdx,
              biomes[bestCell],
              usedNames,
            ),
            kind: 'airport',
            status: 'thriving',
            position: [mesh.points[bestCell * 2], mesh.points[bestCell * 2 + 1]],
            realmId,
            importance: 4,
            population: townRng.nextInt(12_000, 36_000),
            source: 'generated',
          });
          needed -= 1;
        }
      }
      if (needed > 0) {
        for (const s of settlements) {
          if (needed <= 0) break;
          if (s.kind !== 'town' || s.status === 'ruined') continue;
          const cid = mesh.findCell(s.position[0], s.position[1]);
          const b = cid >= 0 ? biomes[cid] : 'grassland';
          if (b === 'mountain' || b === 'snow' || b === 'wetland') continue;
          if (settlements.some((o) => o.kind === 'airport' && dist(o.position, s.position) < 95)) {
            continue;
          }
          s.kind = 'airport';
          s.importance = Math.max(s.importance, 4);
          needed -= 1;
        }
      }
    }
  }

  // 3. Connect FULL non-ruin settlement network via Terrain-Weighted A* with Planar Crossing Guard
  const routes: RouteEntity[] = [];
  const roadDensity: RoadDensityTier = params.roadDensity ?? 'standard';
  const customGeoForCiv = extractCustomGeographyFromDoc(doc);
  const civLandPolys: Vec2[][] = hydro.landmasses
    .filter((lm) => !lm.isLake && lm.points.length >= 3)
    .map((lm) => stripClosingDuplicate(lm.points));
  const civLakePolys: Vec2[][] = [
    ...hydro.lakes
      .filter((lk) => lk.points.length >= 3)
      .map((lk) => stripClosingDuplicate(lk.points)),
    ...(customGeoForCiv?.lakes ?? [])
      .filter((lk) => lk.polygon.length >= 3)
      .map((lk) => stripClosingDuplicate(lk.polygon)),
  ];

  // Clone land/lake masks when custom lakes exist so we never mutate cached hydro arrays
  let civIsLand = isLand;
  let civIsLake = hydro.isLake;
  let civBiomes: readonly BiomeId[] = biomes;
  if (customGeoForCiv?.lakes && customGeoForCiv.lakes.length > 0) {
    civIsLand = new Uint8Array(isLand);
    civIsLake = new Uint8Array(hydro.isLake);
    const mutableBiomes = [...biomes];
    const customLakeRings = customGeoForCiv.lakes
      .filter((lk) => lk.polygon.length >= 3)
      .map((lk) => ({
        ring: stripClosingDuplicate(lk.polygon),
        bbox: computeBBox(lk.polygon),
      }));
    for (let i = 0; i < n; i += 1) {
      const px = mesh.points[i * 2];
      const py = mesh.points[i * 2 + 1];
      for (let l = 0; l < customLakeRings.length; l += 1) {
        const bb = customLakeRings[l].bbox;
        if (px < bb[0] || px > bb[2] || py < bb[1] || py > bb[3]) continue;
        if (pointInPolygon([px, py], customLakeRings[l].ring)) {
          civIsLand[i] = 0;
          civIsLake[i] = 1;
          mutableBiomes[i] = 'lake';
          break;
        }
      }
    }
    civBiomes = mutableBiomes;
  }

  const terrainForPath: PathfindingTerrain = {
    mesh,
    elevation,
    isLand: civIsLand,
    isLake: civIsLake,
    isShallow: hydro.isShallow,
    biomes: civBiomes,
    seaLevel,
    landPolygons: civLandPolys,
    lakePolygons: civLakePolys,
  };

  // Helper: distance from point to nearest smoothed landmass shoreline boundary (AABB-accelerated)
  const civLandBBoxes = civLandPolys.map((p) => computeBBox(p));
  const distToNearestCoast = (pt: Vec2): { dist: number; coastPt: Vec2; polyIdx: number } => {
    let bestD = Infinity;
    let bestPt: Vec2 = [pt[0], pt[1]];
    let bestPoly = -1;
    for (let p = 0; p < civLandPolys.length; p += 1) {
      const bb = civLandBBoxes[p];
      const bdx = pt[0] < bb[0] ? bb[0] - pt[0] : pt[0] > bb[2] ? pt[0] - bb[2] : 0;
      const bdy = pt[1] < bb[1] ? bb[1] - pt[1] : pt[1] > bb[3] ? pt[1] - bb[3] : 0;
      if (Math.hypot(bdx, bdy) >= bestD) continue;
      const ring = civLandPolys[p];
      for (let k = 0; k < ring.length; k += 1) {
        const a = ring[k];
        const b = ring[(k + 1) % ring.length];
        const vx = b[0] - a[0];
        const vy = b[1] - a[1];
        const lenSq = vx * vx + vy * vy;
        let qx = a[0];
        let qy = a[1];
        if (lenSq > 1e-12) {
          const t = clamp(((pt[0] - a[0]) * vx + (pt[1] - a[1]) * vy) / lenSq, 0, 1);
          qx = a[0] + t * vx;
          qy = a[1] + t * vy;
        }
        const d = Math.hypot(pt[0] - qx, pt[1] - qy);
        if (d < bestD) {
          bestD = d;
          bestPt = [qx, qy];
          bestPoly = p;
        }
      }
    }
    return { dist: bestD, coastPt: bestPt, polyIdx: bestPoly };
  };

  // Helper: snap a coastal port/harbor position authentically near the smoothed shoreline (6..10u inland)
  // while staying strictly inside its own land Voronoi cell and smoothed landmass polygon.
  const computeCoastalHarborPosition = (cid: number, fallbackPos: Vec2): Vec2 => {
    if (civLandPolys.length === 0) return [fallbackPos[0], fallbackPos[1]];
    const hit = distToNearestCoast(fallbackPos);
    if (hit.polyIdx < 0 || hit.dist <= 9.5) return [fallbackPos[0], fallbackPos[1]];
    const poly = civLandPolys[hit.polyIdx];
    const dx = fallbackPos[0] - hit.coastPt[0];
    const dy = fallbackPos[1] - hit.coastPt[1];
    const len = Math.hypot(dx, dy);
    if (len < 1e-4) return [fallbackPos[0], fallbackPos[1]];
    const ux = dx / len;
    const uy = dy / len;
    for (const inset of [6.5, 8.5, 11.0, 14.0]) {
      if (inset >= len) break;
      const cand: Vec2 = [
        Math.round((hit.coastPt[0] + ux * inset) * 100) / 100,
        Math.round((hit.coastPt[1] + uy * inset) * 100) / 100,
      ];
      if (
        mesh.findCell(cand[0], cand[1]) === cid &&
        pointInPolygon(cand, poly)
      ) {
        return cand;
      }
    }
    return [fallbackPos[0], fallbackPos[1]];
  };

  const routePairs = new Set<string>();
  const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);

  // Label connected land components in O(V + E) so island settlements route via sea lanes cleanly
  const landComponentByCell = new Int32Array(n).fill(-1);
  const compQueue = new Int32Array(n);
  let compCounter = 0;
  for (let i = 0; i < n; i += 1) {
    if (civIsLand[i] === 0 || landComponentByCell[i] >= 0) continue;
    let qHead = 0;
    let qTail = 0;
    landComponentByCell[i] = compCounter;
    compQueue[qTail++] = i;
    while (qHead < qTail) {
      const u = compQueue[qHead++];
      const nbs = mesh.cellNeighbors[u];
      for (let j = 0; j < nbs.length; j += 1) {
        const nb = nbs[j];
        if (civIsLand[nb] === 1 && landComponentByCell[nb] < 0) {
          landComponentByCell[nb] = compCounter;
          compQueue[qTail++] = nb;
        }
      }
    }
    compCounter += 1;
  }

  // Snap existing coastal ports to the authentic coastal rim so sea lanes depart cleanly over water
  for (let i = 0; i < settlements.length; i += 1) {
    const s = settlements[i];
    if (s.kind !== 'port' || s.status === 'ruined') continue;
    const cid = mesh.findCell(s.position[0], s.position[1]);
    if (cid >= 0 && isCoastalCell(cid)) {
      s.position = computeCoastalHarborPosition(cid, s.position);
    }
  }

  // Multi-island / archipelago coastal harbor guarantee: ensure every populated island
  // has a genuine coastal harbor anchor near its shoreline so sea lanes NEVER sail over dry inland terrain!
  if (compCounter > 1 && settlements.length >= 2) {
    const compSettlements = new Map<number, SettlementEntity[]>();
    for (const s of settlements) {
      if (s.status === 'ruined') continue;
      const cid = mesh.findCell(s.position[0], s.position[1]);
      const comp = cid >= 0 ? landComponentByCell[cid] : -1;
      if (comp < 0) continue;
      const arr = compSettlements.get(comp);
      if (arr) arr.push(s);
      else compSettlements.set(comp, [s]);
    }

    if (compSettlements.size > 1) {
      const compCoastalCells = new Map<number, number[]>();
      for (let i = 0; i < n; i += 1) {
        const comp = landComponentByCell[i];
        if (comp < 0 || !compSettlements.has(comp)) continue;
        if (!isCoastalCell(i)) continue;
        const arr = compCoastalCells.get(comp);
        if (arr) arr.push(i);
        else compCoastalCells.set(comp, [i]);
      }

      for (const [comp, members] of compSettlements.entries()) {
        const hasShorePort = members.some((s) => {
          const cid = mesh.findCell(s.position[0], s.position[1]);
          return (
            cid >= 0 &&
            isCoastalCell(cid) &&
            distToNearestCoast(s.position).dist <= 12.5
          );
        });
        if (hasShorePort) continue;

        const existingCoastal = members.find((s) => {
          const cid = mesh.findCell(s.position[0], s.position[1]);
          return cid >= 0 && isCoastalCell(cid);
        });

        const coastalCandidates = (compCoastalCells.get(comp) ?? []).filter(
          (cid) => !usedCells.has(cid),
        );

        if (coastalCandidates.length > 0) {
          let bestCell = -1;
          let bestScore = Infinity;
          const anchorRef = members[0].position;
          for (let k = 0; k < coastalCandidates.length; k += 1) {
            const cid = coastalCandidates[k];
            const pos: Vec2 = [mesh.points[cid * 2], mesh.points[cid * 2 + 1]];
            if (settlements.some((s) => dist(s.position, pos) < 22)) continue;
            const dAnchor = dist(pos, anchorRef);
            if (dAnchor < bestScore) {
              bestScore = dAnchor;
              bestCell = cid;
            }
          }
          if (bestCell >= 0) {
            usedCells.add(bestCell);
            const rawPos: Vec2 = [mesh.points[bestCell * 2], mesh.points[bestCell * 2 + 1]];
            const harborPos = computeCoastalHarborPosition(bestCell, rawPos);
            const realmId = cellRealmIds[bestCell] ?? members[0].realmId ?? null;
            const cultureIdx =
              realmId !== null ? (realmCultureMap.get(realmId) ?? 0) : townRng.nextInt(0, 5);
            settlements.push({
              id: `settle_${settlements.length}`,
              name: generateSettlementName(
                nameRng,
                'port',
                cultureIdx,
                civBiomes[bestCell],
                usedNames,
              ),
              kind: 'port',
              status: 'thriving',
              position: harborPos,
              realmId,
              importance: 3,
              population: townRng.nextInt(6_000, 24_000),
              source: 'generated',
            });
            continue;
          }
        }

        // Tiny 1-cell island fallback: nudge its existing coastal settlement to the harbor rim
        if (existingCoastal) {
          const cid = mesh.findCell(existingCoastal.position[0], existingCoastal.position[1]);
          if (cid >= 0) {
            existingCoastal.position = computeCoastalHarborPosition(
              cid,
              existingCoastal.position,
            );
          }
        }
      }
    }
  }

  // Include ALL non-ruin settlements (capitals, cities, towns, villages, fortresses, ports) — ZERO isolated towns!
  const activeNodes = settlements.filter((s) => s.status !== 'ruined');

  if (activeNodes.length >= 2) {
    const nodeLandComp: number[] = activeNodes.map((s) => {
      const cid = mesh.findCell(s.position[0], s.position[1]);
      return cid >= 0 ? landComponentByCell[cid] : -1;
    });
    const nodeIsCoastalHarbor: boolean[] = activeNodes.map((s) => {
      const cid = mesh.findCell(s.position[0], s.position[1]);
      return (
        cid >= 0 &&
        isCoastalCell(cid) &&
        distToNearestCoast(s.position).dist <= 14.5
      );
    });

    interface WorldRoadCandidate {
      u: number;
      v: number;
      rawDist: number;
      weightedDist: number;
      sameLandmass: boolean;
    }

    const allPairs: WorldRoadCandidate[] = [];
    for (let i = 0; i < activeNodes.length; i += 1) {
      for (let j = i + 1; j < activeNodes.length; j += 1) {
        const rawDist = dist(activeNodes[i].position, activeNodes[j].position);
        const sameRealm =
          Boolean(activeNodes[i].realmId) &&
          activeNodes[i].realmId === activeNodes[j].realmId;
        const sameLandmass =
          nodeLandComp[i] >= 0 && nodeLandComp[i] === nodeLandComp[j];

        let weightMult = 1.0;
        if (sameRealm) weightMult *= 0.84;
        if (!sameLandmass) {
          weightMult *= 1.52;
          // Strongly prefer coastal harbor-to-harbor sea crossings over inland island settlements
          if (nodeIsCoastalHarbor[i] && nodeIsCoastalHarbor[j]) {
            weightMult *= 0.58;
          } else if (!nodeIsCoastalHarbor[i] || !nodeIsCoastalHarbor[j]) {
            weightMult *= 2.8;
          }
        }

        allPairs.push({
          u: i,
          v: j,
          rawDist,
          weightedDist: rawDist * weightMult,
          sameLandmass,
        });
      }
    }

    allPairs.sort(
      (a, b) =>
        a.weightedDist - b.weightedDist ||
        a.rawDist - b.rawDist ||
        a.u - b.u ||
        a.v - b.v,
    );

    // Kruskal's MST across ALL non-ruin settlements
    const dsuParent = new Int32Array(activeNodes.length);
    const dsuRank = new Uint8Array(activeNodes.length);
    for (let i = 0; i < activeNodes.length; i += 1) dsuParent[i] = i;
    const dsuFind = (x: number): number => {
      let r = x;
      while (dsuParent[r] !== r) r = dsuParent[r];
      let c = x;
      while (c !== r) {
        const nxt = dsuParent[c];
        dsuParent[c] = r;
        c = nxt;
      }
      return r;
    };
    const dsuUnion = (a: number, b: number): boolean => {
      const ra = dsuFind(a);
      const rb = dsuFind(b);
      if (ra === rb) return false;
      if (dsuRank[ra] < dsuRank[rb]) dsuParent[ra] = rb;
      else if (dsuRank[ra] > dsuRank[rb]) dsuParent[rb] = ra;
      else {
        dsuParent[rb] = ra;
        dsuRank[ra] += 1;
      }
      return true;
    };

    const mstEdges: WorldRoadCandidate[] = [];
    const selectedPairKeys = new Set<string>();
    const plannedChordGuard = new LandRoutePlanarGuard();
    const incidentLandNeighbors = new Map<number, Set<number>>();
    const HUB_FAN_GUARD_RAD = (13.5 * Math.PI) / 180;

    const addIncidentLand = (a: number, b: number): void => {
      let sa = incidentLandNeighbors.get(a);
      if (!sa) {
        sa = new Set<number>();
        incidentLandNeighbors.set(a, sa);
      }
      sa.add(b);
      let sb = incidentLandNeighbors.get(b);
      if (!sb) {
        sb = new Set<number>();
        incidentLandNeighbors.set(b, sb);
      }
      sb.add(a);
    };

    const hasNarrowHubFanConflict = (a: number, b: number): boolean => {
      const checkEnd = (hub: number, other: number): boolean => {
        const nbs = incidentLandNeighbors.get(hub);
        if (!nbs || nbs.size === 0) return false;
        const pHub = activeNodes[hub].position;
        const pOther = activeNodes[other].position;
        for (const w of nbs) {
          if (w === other || nodeLandComp[w] !== nodeLandComp[hub]) continue;
          if (computeHubDepartureAngleRad(pHub, pOther, activeNodes[w].position) < HUB_FAN_GUARD_RAD) {
            return true;
          }
        }
        return false;
      };
      return checkEnd(a, b) || checkEnd(b, a);
    };

    // Pass 1: Kruskal MST with strict Intermediate Hub Splitting (< 15° cone),
    // planar crossing guard, AND < 13.5° Hub Departure-Angle Fan Guard
    for (let i = 0; i < allPairs.length; i += 1) {
      const edge = allPairs[i];
      if (dsuFind(edge.u) === dsuFind(edge.v)) continue;

      if (!edge.sameLandmass) {
        dsuUnion(edge.u, edge.v);
        const pk = pairKey(activeNodes[edge.u].id, activeNodes[edge.v].id);
        if (!selectedPairKeys.has(pk)) {
          selectedPairKeys.add(pk);
          mstEdges.push(edge);
        }
        continue;
      }

      const subPairs = splitEdgeViaIntermediateHubs(
        edge.u,
        edge.v,
        activeNodes,
        nodeLandComp,
        true,
      );
      for (let s = 0; s < subPairs.length; s += 1) {
        const [a, b] = subPairs[s];
        const pk = pairKey(activeNodes[a].id, activeNodes[b].id);
        if (selectedPairKeys.has(pk)) {
          dsuUnion(a, b);
          continue;
        }
        if (hasNarrowHubFanConflict(a, b)) continue;
        if (
          plannedChordGuard.chordCrossesAny(
            activeNodes[a].position,
            activeNodes[b].position,
          )
        ) {
          continue;
        }
        selectedPairKeys.add(pk);
        dsuUnion(a, b);
        plannedChordGuard.addChord(
          activeNodes[a].position,
          activeNodes[b].position,
        );
        addIncidentLand(a, b);
        const subRaw = dist(activeNodes[a].position, activeNodes[b].position);
        mstEdges.push({
          u: a,
          v: b,
          rawDist: subRaw,
          weightedDist: subRaw,
          sameLandmass: true,
        });
      }
    }

    // Pass 2 (Safety Net): connect any remaining disconnected same-landmass components
    for (let i = 0; i < allPairs.length; i += 1) {
      const edge = allPairs[i];
      if (!edge.sameLandmass || dsuFind(edge.u) === dsuFind(edge.v)) continue;
      const pk = pairKey(activeNodes[edge.u].id, activeNodes[edge.v].id);
      if (selectedPairKeys.has(pk)) {
        dsuUnion(edge.u, edge.v);
        continue;
      }
      if (
        plannedChordGuard.chordCrossesAny(
          activeNodes[edge.u].position,
          activeNodes[edge.v].position,
        )
      ) {
        continue;
      }
      selectedPairKeys.add(pk);
      dsuUnion(edge.u, edge.v);
      mstEdges.push(edge);
      plannedChordGuard.addChord(
        activeNodes[edge.u].position,
        activeNodes[edge.v].position,
      );
      addIncidentLand(edge.u, edge.v);
    }

    // Pass 3 (Last-resort connectivity): guarantee zero isolated settlements even on tight peninsulas
    for (let i = 0; i < allPairs.length; i += 1) {
      const edge = allPairs[i];
      if (!edge.sameLandmass || dsuFind(edge.u) === dsuFind(edge.v)) continue;
      const pk = pairKey(activeNodes[edge.u].id, activeNodes[edge.v].id);
      if (!selectedPairKeys.has(pk)) {
        selectedPairKeys.add(pk);
        dsuUnion(edge.u, edge.v);
        mstEdges.push(edge);
        plannedChordGuard.addChord(
          activeNodes[edge.u].position,
          activeNodes[edge.v].position,
        );
        addIncidentLand(edge.u, edge.v);
      }
    }

    const crossesAnySelectedLand = (u: number, v: number): boolean =>
      plannedChordGuard.chordCrossesAny(
        activeNodes[u].position,
        activeNodes[v].position,
      );

    const passesEmptyCircle = (
      edge: WorldRoadCandidate,
      radiusSqFactor: number,
    ): boolean => {
      const pu = activeNodes[edge.u].position;
      const pv = activeNodes[edge.v].position;
      const mx = (pu[0] + pv[0]) * 0.5;
      const my = (pu[1] + pv[1]) * 0.5;
      const rSq = edge.rawDist * 0.5 * (edge.rawDist * 0.5) * radiusSqFactor;
      for (let k = 0; k < activeNodes.length; k += 1) {
        if (k === edge.u || k === edge.v) continue;
        const pw = activeNodes[k].position;
        const dx = pw[0] - mx;
        const dy = pw[1] - my;
        if (dx * dx + dy * dy < rSq) {
          return false;
        }
      }
      return true;
    };

    // Planar-clean Gabriel regional loops scaled by roadDensity (ZERO strict X-crossings & ZERO < 12° parallel rays!)
    const loopQuota = computeRoadLoopQuota(activeNodes.length, roadDensity);
    const maxLoopDist =
      Math.min(mesh.width, mesh.height) *
      (roadDensity === 'dense' ? 0.6 : roadDensity === 'standard' ? 0.54 : 0.46);
    const loopEdges: WorldRoadCandidate[] = [];

    if (loopQuota > 0 && activeNodes.length >= 3) {
      for (let i = 0; i < allPairs.length && loopEdges.length < loopQuota; i += 1) {
        const edge = allPairs[i];
        if (!edge.sameLandmass || edge.rawDist > maxLoopDist) continue;
        const pk = pairKey(activeNodes[edge.u].id, activeNodes[edge.v].id);
        if (selectedPairKeys.has(pk)) continue;
        if (!passesEmptyCircle(edge, 0.999)) continue;
        if (crossesAnySelectedLand(edge.u, edge.v)) continue;
        if (hasNarrowHubFanConflict(edge.u, edge.v)) continue;

        selectedPairKeys.add(pk);
        plannedChordGuard.addChord(
          activeNodes[edge.u].position,
          activeNodes[edge.v].position,
        );
        addIncidentLand(edge.u, edge.v);
        loopEdges.push(edge);
      }

      // Secondary nearby trade/cross-border links in `'dense'` when strict Gabriel pool runs short
      if (roadDensity === 'dense' && loopEdges.length < loopQuota) {
        const secondaryMaxDist = Math.min(mesh.width, mesh.height) * 0.52;
        const secondaryCandidates: Array<{ edge: WorldRoadCandidate; score: number }> = [];
        for (let i = 0; i < allPairs.length; i += 1) {
          const edge = allPairs[i];
          if (!edge.sameLandmass || edge.rawDist > secondaryMaxDist) continue;
          const pk = pairKey(activeNodes[edge.u].id, activeNodes[edge.v].id);
          if (selectedPairKeys.has(pk)) continue;
          if (!passesEmptyCircle(edge, 0.52)) continue;
          const isCrossBorder =
            activeNodes[edge.u].realmId !== activeNodes[edge.v].realmId;
          secondaryCandidates.push({
            edge,
            score: edge.rawDist * (isCrossBorder ? 0.88 : 1.0),
          });
        }
        secondaryCandidates.sort(
          (a, b) =>
            a.score - b.score ||
            a.edge.rawDist - b.edge.rawDist ||
            a.edge.u - b.edge.u ||
            a.edge.v - b.edge.v,
        );
        for (
          let i = 0;
          i < secondaryCandidates.length && loopEdges.length < loopQuota;
          i += 1
        ) {
          const { edge } = secondaryCandidates[i];
          const pk = pairKey(activeNodes[edge.u].id, activeNodes[edge.v].id);
          if (selectedPairKeys.has(pk)) continue;
          if (crossesAnySelectedLand(edge.u, edge.v)) continue;
          if (hasNarrowHubFanConflict(edge.u, edge.v)) continue;

          selectedPairKeys.add(pk);
          plannedChordGuard.addChord(
            activeNodes[edge.u].position,
            activeNodes[edge.v].position,
          );
          addIncidentLand(edge.u, edge.v);
          loopEdges.push(edge);
        }
      }
    }

    // Connected Capital-Core National Railway Backbone Network ONLY in steam/modern/mixed eras
    // (pure / default 'fantasy' worlds MUST emit strictly 0 railways!)
    const activeEraPreset = doc.view.eraPreset ?? 'fantasy';
    const allowOverworldRailways =
      activeEraPreset === 'steam' ||
      activeEraPreset === 'modern' ||
      activeEraPreset === 'mixed';

    const railPairKey = (a: string, b: string): string =>
      a < b ? `${a}::${b}` : `${b}::${a}`;

    const railBackboneKeys = allowOverworldRailways
      ? computeConnectedRailBackboneEdgeKeys(
          activeNodes,
          nodeLandComp,
          [
            ...mstEdges
              .filter((e) => e.sameLandmass)
              .map((e): PlanarOverlandEdgeInput => ({ u: e.u, v: e.v })),
            ...loopEdges
              .filter((e) => e.sameLandmass)
              .map((e): PlanarOverlandEdgeInput => ({ u: e.u, v: e.v })),
          ],
          terrainForPath,
          true,
          { maxRingLoops: 2 },
        )
      : new Set<string>();

    const overlandDegreeById = new Map<string, number>();
    for (const [nIdx, nbs] of incidentLandNeighbors.entries()) {
      overlandDegreeById.set(activeNodes[nIdx].id, nbs.size);
    }

    // Full-polyline segment-by-segment anti-crossing guard for procedural road network
    const routeGuard = new LandRoutePlanarGuard();
    const activeNodePositions = activeNodes.map((nd) => nd.position);

    interface PlannedProceduralRoute {
      edge: WorldRoadCandidate;
      isMst: boolean;
      wantRail: boolean;
      origIdx: number;
    }

    const plannedList: PlannedProceduralRoute[] = [
      ...mstEdges.map((edge, idx) => ({
        edge,
        isMst: true,
        wantRail:
          edge.sameLandmass &&
          railBackboneKeys.has(railPairKey(activeNodes[edge.u].id, activeNodes[edge.v].id)),
        origIdx: idx,
      })),
      ...loopEdges.map((edge, idx) => ({
        edge,
        isMst: false,
        wantRail:
          edge.sameLandmass &&
          railBackboneKeys.has(railPairKey(activeNodes[edge.u].id, activeNodes[edge.v].id)),
        origIdx: mstEdges.length + idx,
      })),
    ];

    // Materialize railways FIRST (seeding valley trunks for 0.28x discount), then MST edges, then road loops
    plannedList.sort((a, b) => {
      const rank = (it: PlannedProceduralRoute): number =>
        it.wantRail ? 0 : it.isMst ? 1 : 2;
      return rank(a) - rank(b) || a.origIdx - b.origIdx;
    });

    for (let idx = 0; idx < plannedList.length; idx += 1) {
      const { edge, isMst, wantRail } = plannedList[idx];
      const from = activeNodes[edge.u];
      const to = activeNodes[edge.v];
      const key = pairKey(from.id, to.id);
      if (routePairs.has(key)) continue;

      if (!edge.sameLandmass) {
        // Strict water-only sea lane: findTerrainPath already runs pullbackAndValidateSeaLane!
        const seaPath = findTerrainPath(
          terrainForPath,
          from.position,
          to.position,
          'sea_lane',
          { allowFallback: false },
        );
        if (seaPath && seaPath.length >= 2) {
          routePairs.add(key);
          routeGuard.addRoute({
            fromId: from.id,
            toId: to.id,
            startPos: from.position,
            endPos: to.position,
            waypoints: seaPath,
            kind: 'sea_lane',
          });
          routes.push({
            id: `route_${routes.length}`,
            name: generateRouteName('sea_lane', from.name, to.name, routes.length + 1),
            kind: 'sea_lane',
            status: 'active',
            fromId: from.id,
            toId: to.id,
            waypoints: seaPath,
            source: 'generated',
          });
        }
        continue;
      }

      let kind: RouteEntity['kind'] = wantRail ? 'railway' : 'road';
      const pairHash = (edge.u * 73856093) ^ (edge.v * 19349663);
      let waypoints = synthesizeNonCrossingLandPath(
        terrainForPath,
        true,
        routeGuard,
        from.id,
        to.id,
        from.position,
        to.position,
        kind,
        mesh.width,
        mesh.height,
        pairHash,
        { allowWaterFallback: false, settlementPositions: activeNodePositions },
      );

      if ((!waypoints || waypoints.length < 2) && wantRail) {
        kind = 'road';
        waypoints = synthesizeNonCrossingLandPath(
          terrainForPath,
          true,
          routeGuard,
          from.id,
          to.id,
          from.position,
          to.position,
          'road',
          mesh.width,
          mesh.height,
          pairHash,
          { allowWaterFallback: false, settlementPositions: activeNodePositions },
        );
      }

      if ((!waypoints || waypoints.length < 2) && isMst) {
        const seaPath = findTerrainPath(
          terrainForPath,
          from.position,
          to.position,
          'sea_lane',
          { allowFallback: false },
        );
        if (seaPath && seaPath.length >= 2) {
          kind = 'sea_lane';
          waypoints = seaPath;
        }
      }

      if (!waypoints || waypoints.length < 2) continue;
      if (
        !isMst &&
        !wantRail &&
        routeGuard.isParallelDuplicate(waypoints, kind, from.position, to.position)
      ) {
        continue;
      }

      routePairs.add(key);
      routeGuard.addRoute({
        fromId: from.id,
        toId: to.id,
        startPos: from.position,
        endPos: to.position,
        waypoints,
        kind,
      });

      const roadTier =
        kind === 'road'
          ? classifyOverlandRoadTier(from, to, overlandDegreeById)
          : undefined;

      routes.push({
        id: `route_${routes.length}`,
        name: generateRouteName(kind, from.name, to.name, routes.length + 1),
        kind,
        status: 'active',
        fromId: from.id,
        toId: to.id,
        waypoints,
        source: 'generated',
        ...(roadTier !== undefined ? { extensions: { 'wms.routing': { roadTier } } } : {}),
      });
    }

    // Post-materialization Shift-Left rail backbone connectivity guarantee:
    // Ensures 1 connected rail component per overland-connected landmass + 100% capital/city rail access
    if (allowOverworldRailways && routes.length > 0) {
      repairMaterializedRailBackboneConnectivity(
        activeNodes,
        nodeLandComp,
        routes,
        [],
        true,
      );
    }

    // In 'modern' / 'mixed' era, connect airports via clean great-circle air lanes (high pairing rate)
    if (doc.view.eraPreset === 'modern' || doc.view.eraPreset === 'mixed') {
      const airports = activeNodes.filter((s) => s.kind === 'airport');
      if (airports.length >= 2) {
        const airEdges: Array<{ a: SettlementEntity; b: SettlementEntity; d: number }> = [];
        for (let a = 0; a < airports.length; a += 1) {
          for (let b = a + 1; b < airports.length; b += 1) {
            const d = dist(airports[a].position, airports[b].position);
            if (d >= 90) {
              airEdges.push({ a: airports[a], b: airports[b], d });
            }
          }
        }
        airEdges.sort((x, y) => x.d - y.d || x.a.id.localeCompare(y.a.id));
        const airDeg = new Map<string, number>();
        const maxAirDeg = doc.view.eraPreset === 'modern' ? 3 : 2;
        const maxAirTotal = Math.min(10, airports.length * 2);
        let airCount = 0;
        for (let i = 0; i < airEdges.length && airCount < maxAirTotal; i += 1) {
          const { a: from, b: to } = airEdges[i];
          const key = pairKey(from.id, to.id);
          if (routePairs.has(key)) continue;
          if ((airDeg.get(from.id) ?? 0) >= maxAirDeg || (airDeg.get(to.id) ?? 0) >= maxAirDeg) {
            continue;
          }
          routePairs.add(key);
          airDeg.set(from.id, (airDeg.get(from.id) ?? 0) + 1);
          airDeg.set(to.id, (airDeg.get(to.id) ?? 0) + 1);
          routes.push({
            id: `route_${routes.length}`,
            name: generateRouteName('air_lane', from.name, to.name, routes.length + 1),
            kind: 'air_lane',
            status: 'active',
            fromId: from.id,
            toId: to.id,
            waypoints: buildAirLaneArc(from.position, to.position, {
              width: mesh.width,
              height: mesh.height,
            }),
            source: 'generated',
          });
          airCount += 1;
        }
      }
    }

    // Connect coastal ports with density-scaled maritime shipping lanes
    const portIndices: number[] = [];
    for (let i = 0; i < activeNodes.length; i += 1) {
      if (activeNodes[i].kind === 'port') {
        portIndices.push(i);
      }
    }
    if (portIndices.length >= 2) {
      const maxSpan = Math.max(mesh.width, mesh.height);
      const maxSeaDist =
        maxSpan * (roadDensity === 'dense' ? 0.78 : roadDensity === 'standard' ? 0.68 : 0.58);
      const portPairs: Array<{ u: number; v: number; d: number; crossSea: boolean }> = [];
      for (let a = 0; a < portIndices.length; a += 1) {
        for (let b = a + 1; b < portIndices.length; b += 1) {
          const u = portIndices[a];
          const v = portIndices[b];
          const d = dist(activeNodes[u].position, activeNodes[v].position);
          if (d <= maxSeaDist) {
            const crossSea =
              nodeLandComp[u] < 0 || nodeLandComp[u] !== nodeLandComp[v];
            portPairs.push({ u, v, d, crossSea });
          }
        }
      }
      portPairs.sort(
        (a, b) =>
          Number(b.crossSea) - Number(a.crossSea) ||
          a.d - b.d ||
          a.u - b.u ||
          a.v - b.v,
      );
      const { quota: seaQuota, maxDegree: maxPortDegree } = computePortSeaLanePlan(
        portIndices.length,
        roadDensity,
      );
      const portDegree = new Map<number, number>();
      let seaLinks = 0;
      for (let i = 0; i < portPairs.length && seaLinks < seaQuota; i += 1) {
        const pp = portPairs[i];
        const from = activeNodes[pp.u];
        const to = activeNodes[pp.v];
        const key = pairKey(from.id, to.id);
        if (routePairs.has(key)) continue;
        if (
          (portDegree.get(pp.u) ?? 0) >= maxPortDegree ||
          (portDegree.get(pp.v) ?? 0) >= maxPortDegree
        ) {
          continue;
        }
        const seaPath = findTerrainPath(
          terrainForPath,
          from.position,
          to.position,
          'sea_lane',
          { allowFallback: false },
        );
        if (seaPath && seaPath.length >= 2) {
          routePairs.add(key);
          routes.push({
            id: `route_${routes.length}`,
            name: generateRouteName('sea_lane', from.name, to.name, routes.length + 1),
            kind: 'sea_lane',
            status: 'active',
            fromId: from.id,
            toId: to.id,
            waypoints: seaPath,
            source: 'generated',
          });
          portDegree.set(pp.u, (portDegree.get(pp.u) ?? 0) + 1);
          portDegree.set(pp.v, (portDegree.get(pp.v) ?? 0) + 1);
          seaLinks += 1;
        }
      }
    }
  }

  // 4. Natural geographic regions
  const regions = extractProceduralRegions(hydro, seed);

  return { settlements, routes, regions };
}
