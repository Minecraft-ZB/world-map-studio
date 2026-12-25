/**
 * World Map Studio — Top-Level Document Generation & World Geography Sculpting
 *
 * Pure TypeScript, zero DOM / React dependencies, 100% deterministic.
 */

import type { EraPresetId } from '../../schema/atlas';
import type { RenderScene, RenderedRealm } from '../../schema/engine-contract';
import {
  ALL_ROAD_DENSITY_TIERS,
  CURRENT_SCHEMA_VERSION,
  CUSTOM_GEOGRAPHY_EXTENSION_KEY,
  DOCUMENT_FORMAT,
  createDefaultCoordinateSystem,
  createDefaultGeneratorParams,
  createDefaultLayerVisibility,
  createEmptyOverrides,
  type BiomeId,
  type CellOverride,
  type CustomGeographyExtension,
  type CustomLakeEntity,
  type CustomRiverEntity,
  type GeneratorParams,
  type MapDocumentV1,
  type MapScaleUnit,
  type RealmType,
  type RoadDensityTier,
  type SettlementEntity,
  type ThemeId,
  type Vec2,
} from '../../schema/types';
import {
  clamp,
  clamp01,
  closeRing,
  computeBBox,
  distSq,
  pointInPolygon,
  polygonArea,
} from '../geometry';
import { generateRealmName, generateWorldTitle } from '../names';
import {
  createSimplex2D,
  fbm2D,
  normalizeContinentTemplate,
} from '../noise';
import { createPrng, cyrb128 } from '../prng';
import {
  REALM_COLOR_PALETTE,
  darkenHexColor,
  deepClone,
} from '../utils';
import {
  DEFAULT_TIMESTAMP,
  cellHashUnit,
  type HydrologyStageData,
  extractCustomGeographyFromDoc,
} from './meshAndElevation';
import { metersToNormalizedElevation } from './contoursAndBathymetry';
import {
  getOrBuildProceduralRealms,
  resolveRenderedRealms,
  polygonsToRealmGeometry,
  generateProceduralProvinces,
} from './realmsAndProvinces';
import { generateProceduralCivilization } from './civilizationAndRoutes';
import { getOrBuildHydrologyStage, traceDownhillRiversFromElevation } from './hydrologyAndRivers';
import { buildRenderScene } from './sceneBuilder';

/**
 * Classifies fertile lowland cells near major settlements (capitals, cities, towns) into
 * natural `'farmland'` patches during procedural generation, keeping elevation & realms intact.
 */
function applyProceduralSettlementFarmland(
  doc: MapDocumentV1,
  hydro: HydrologyStageData,
  settlements: readonly SettlementEntity[],
): void {
  if (hydro.landCellCount === 0 || settlements.length === 0) return;
  const { mesh, isLand, isLake, elevation, temperature, moisture, biomes, flux, seaLevel } = hydro;
  const scaleFactor = Math.sqrt((mesh.width * mesh.height) / (1600 * 1000));
  const farmSeedHashes = cyrb128(`${doc.generator.seed}::farmland::belts`);

  for (let sIdx = 0; sIdx < settlements.length; sIdx += 1) {
    const s = settlements[sIdx];
    if (s.status === 'ruined') continue;
    if (s.kind !== 'capital' && s.kind !== 'city' && s.kind !== 'town') continue;

    const maxHops = s.kind === 'capital' ? 4 : s.kind === 'city' ? 3 : 2;
    const radius =
      (s.kind === 'capital' ? 76 : s.kind === 'city' ? 56 : 40) * scaleFactor;
    const radiusSq = radius * radius;
    const originCell = mesh.findCell(s.position[0], s.position[1]);
    if (originCell < 0) continue;

    const visited = new Map<number, number>([[originCell, 0]]);
    const bfs: number[] = [originCell];
    let head = 0;

    while (head < bfs.length) {
      const u = bfs[head++];
      const hop = visited.get(u) ?? 0;

      if (isLand[u] === 1 && isLake[u] === 0) {
        const aboveSea =
          seaLevel < 0.99 ? Math.max(0, (elevation[u] - seaLevel) / (1 - seaLevel)) : 0;
        const baseBiome = biomes[u];
        if (
          aboveSea < 0.3 &&
          temperature[u] >= 0.3 &&
          temperature[u] <= 0.8 &&
          moisture[u] >= 0.3 &&
          moisture[u] <= 0.78 &&
          (baseBiome === 'grassland' ||
            baseBiome === 'temperate_forest' ||
            baseBiome === 'savanna')
        ) {
          const d2 = distSq(mesh.cellCenters[u], s.position);
          if (d2 <= radiusSq) {
            const distRatio = Math.sqrt(d2) / Math.max(1, radius);
            const riverBonus = flux[u] >= 5 ? 0.25 : 0;
            const threshold = clamp(0.84 - distRatio * 0.38 + riverBonus, 0.35, 0.95);
            if (cellHashUnit(farmSeedHashes, u, 1) < threshold) {
              const key = String(u);
              const existing = doc.overrides.cells[key];
              doc.overrides.cells[key] = existing
                ? { ...existing, biome: 'farmland' }
                : { biome: 'farmland' };
            }
          }
        }
      }

      if (hop >= maxHops) continue;
      const nbs = mesh.cellNeighbors[u];
      for (let j = 0; j < nbs.length; j += 1) {
        const nb = nbs[j];
        if (!visited.has(nb) && isLand[nb] === 1) {
          visited.set(nb, hop + 1);
          bfs.push(nb);
        }
      }
    }
  }
}

/**
 * Deterministically generates a full, validated `MapDocumentV1` from `seed` and optional `params`.
 * Same `(seed, params, options)` always produces 100% identical output.
 */
export function generateDocument(
  seed: string,
  params?: Partial<GeneratorParams>,
  options?: { title?: string; themeId?: ThemeId; eraPreset?: EraPresetId },
): MapDocumentV1 {
  const normalizedSeed = seed.trim().length > 0 ? seed.trim() : 'avalon-42';
  const defaultParams = createDefaultGeneratorParams();
  const normalizedTemplate = normalizeContinentTemplate(
    params?.template ?? defaultParams.template,
  );
  const isBlankOcean = normalizedTemplate === 'blank-ocean';
  const normalizedRoadDensity: RoadDensityTier =
    params?.roadDensity &&
    (ALL_ROAD_DENSITY_TIERS as readonly string[]).includes(params.roadDensity)
      ? params.roadDensity
      : (defaultParams.roadDensity ?? 'standard');
  const mergedParams: GeneratorParams = {
    template: normalizedTemplate,
    cellCount: clamp(
      Math.round(params?.cellCount ?? defaultParams.cellCount),
      100,
      50_000,
    ),
    seaLevel: clamp01(params?.seaLevel ?? defaultParams.seaLevel),
    roughness: clamp01(params?.roughness ?? defaultParams.roughness),
    moisture: clamp01(params?.moisture ?? defaultParams.moisture),
    realmCount: isBlankOcean
      ? 0
      : clamp(Math.round(params?.realmCount ?? defaultParams.realmCount), 0, 32),
    settlementDensity: isBlankOcean
      ? 0
      : clamp01(params?.settlementDensity ?? defaultParams.settlementDensity),
    roadDensity: normalizedRoadDensity,
  };

  const coordinateSystem = createDefaultCoordinateSystem();
  const titleRng = createPrng(normalizedSeed).fork('names').fork('world');
  const title =
    options?.title && options.title.trim().length > 0
      ? options.title.trim()
      : generateWorldTitle(titleRng);

  // Deterministic document ID derived from seed hash
  const idRng = createPrng(normalizedSeed).fork('meta');
  const idHash = Math.floor(idRng.next() * 0xffffffff)
    .toString(16)
    .padStart(8, '0');

  const doc: MapDocumentV1 = {
    format: DOCUMENT_FORMAT,
    schemaVersion: CURRENT_SCHEMA_VERSION,
    meta: {
      id: `map_${idHash}`,
      title,
      description: '',
      author: '',
      tags: [mergedParams.template],
      license: 'CC-BY-4.0',
      createdAt: DEFAULT_TIMESTAMP,
      updatedAt: DEFAULT_TIMESTAMP,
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
      themeId: options?.themeId ?? 'parchment-fantasy',
      layerVisibility: createDefaultLayerVisibility(),
      viewport: {
        center: [coordinateSystem.width / 2, coordinateSystem.height / 2],
        zoom: 1,
      },
      ...(options?.eraPreset ? { eraPreset: options.eraPreset } : {}),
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
        createdAt: DEFAULT_TIMESTAMP,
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

  // Run Stages 1-3 (cached) & Stage 4 procedural realms
  const hydro = getOrBuildHydrologyStage(doc);
  const { mesh } = hydro;
  const hydroPrefix = `${normalizedSeed}|${mesh.width}|${mesh.height}|${mesh.cellCount}|${mergedParams.template}|${mergedParams.roughness.toFixed(4)}|${mergedParams.seaLevel.toFixed(4)}|${mergedParams.moisture.toFixed(4)}|none`;
  const procRealms = getOrBuildProceduralRealms(
    hydro,
    normalizedSeed,
    mergedParams.realmCount,
    hydroPrefix,
  );

  // Materialize procedural RealmEntity objects
  const realmTypes: readonly RealmType[] = [
    'empire',
    'kingdom',
    'republic',
    'federation',
    'kingdom',
    'city_state',
    'order',
    'guild',
  ];
  const realmRng = createPrng(normalizedSeed).fork('states').fork('meta');
  const realmNameRng = createPrng(normalizedSeed).fork('names').fork('realms');
  const usedRealmNames = new Set<string>();

  for (let r = 0; r < procRealms.actualCount; r++) {
    const capCell = procRealms.capitalCells[r];
    const type = realmTypes[r % realmTypes.length];
    const color = REALM_COLOR_PALETTE[r % REALM_COLOR_PALETTE.length];
    const borderColor = darkenHexColor(color, 0.65);
    const name = generateRealmName(realmNameRng, type, r, usedRealmNames);
    const anchor: Vec2 = [mesh.points[capCell * 2], mesh.points[capCell * 2 + 1]];
    void realmRng.next();

    doc.layers.realms.push({
      id: `realm_${r}`,
      name,
      type,
      color,
      borderColor,
      capitalId: null,
      labelAnchor: anchor,
      source: 'generated',
    });
  }

  // Resolve cell -> realmId mapping and stitched polygons
  const { cellRealmIds, renderedRealms } = resolveRenderedRealms(
    doc,
    hydro,
    procRealms,
  );

  // Materialize smoothed realm polygons & interior label anchors into doc.layers.realms
  const renderedMap = new Map<string, RenderedRealm>();
  for (const rr of renderedRealms) {
    renderedMap.set(rr.id, rr);
  }
  for (const realm of doc.layers.realms) {
    const rr = renderedMap.get(realm.id);
    if (rr) {
      realm.labelAnchor = [rr.labelAnchor[0], rr.labelAnchor[1]];
      const geom = polygonsToRealmGeometry(rr.polygons);
      if (geom) {
        realm.geometry = geom;
      }
    }
  }

  // Stage 5: Settlements, Routes, Regions & Agricultural Farmland Belts
  const civ = generateProceduralCivilization(doc, hydro, procRealms, cellRealmIds);
  doc.layers.settlements = civ.settlements;
  doc.layers.routes = civ.routes;
  doc.layers.regions = civ.regions;

  // Stage 5B: Partition large procedural realms into secondary administrative provinces
  // (activated for standard/large worlds `cellCount >= 1600` whenever any realm has >= 48 cells,
  // preserving lightweight small-map hitTest contracts while covering archipelago & single-continent cleanly)
  if (
    !isBlankOcean &&
    mergedParams.cellCount >= 1600 &&
    renderedRealms.some((rr) => rr.cellIds.length >= 48)
  ) {
    const proceduralProvinces = generateProceduralProvinces(
      doc,
      hydro,
      renderedRealms,
      civ.settlements,
    );
    if (proceduralProvinces.length > 0) {
      doc.layers.provinces = proceduralProvinces;
    }
  }

  if (!isBlankOcean) {
    applyProceduralSettlementFarmland(doc, hydro, civ.settlements);
  }

  // Snapshot base state into timeline.base for one-click reset to chapter 0
  doc.timeline.base.state = {
    overrides: deepClone(doc.overrides),
    layers: deepClone(doc.layers),
  };

  return doc;
}

export type SculptElevationAnchorKind =
  | 'mountain'
  | 'peak'
  | 'plateau'
  | 'hill'
  | 'basin'
  | 'valley'
  | 'sea'
  | 'continent';

export interface SculptElevationAnchor {
  name?: string;
  position: Vec2;
  radius: number;
  kind: SculptElevationAnchorKind;
  intensity?: number; // 0..1
}

export interface SculptBiomeZone {
  name?: string;
  position: Vec2;
  radius: number;
  biome: BiomeId;
  polygon?: Vec2[];
}

export interface GeographySculptMacroSlope {
  /** Positive = 西高东低 (west higher sloping down eastward); negative = 东高西低. */
  westToEast?: number; // -1..1
  /** Positive = 北高南低 (north higher sloping down southward); negative = 南高北低. */
  northToSouth?: number; // -1..1
  /** Positive = 中央隆起 (center higher sloping down outward). */
  centerUplift?: number; // -1..1
  /** When true, depresses the outer coastal perimeter smoothly below seaLevel (四周环海). */
  coastalRing?: boolean;
}

export interface GeographySculptInput {
  baseLandFill?: boolean;
  macroSlope?: GeographySculptMacroSlope;
  elevationAnchors?: SculptElevationAnchor[];
  biomeZones?: SculptBiomeZone[];
  rivers?: Array<{ name?: string; points: Vec2[]; width?: number }>;
  /**
   * Optional river midpoint/corridor seed anchors (e.g. from worldbook entries).
   * When `!skipSyntheticRivers`, traced strictly downhill via Priority-Flood steepest-descent
   * over the sculpted Voronoi elevation field (NEVER climbing uphill across mountains).
   */
  riverSeedAnchors?: Array<{ name?: string; position: Vec2 }>;
  /**
   * When true (e.g. sculpting over an imported artwork backdrop), skips synthetic river tracing
   * from `riverSeedAnchors` so user artwork is never painted over by generated river paths.
   */
  skipSyntheticRivers?: boolean;
  lakes?: Array<{ name?: string; polygon: Vec2[] }>;
  scaleOverride?: { units: MapScaleUnit; unitsPerLogicalUnit: number };
}

export interface GeographySculptResult {
  document: MapDocumentV1;
  scene: RenderScene;
  modifiedCells: number;
  riversAdded: number;
  lakesAdded: number;
}

function nextCustomGeoId(prefix: string, used: Set<string>): string {
  let idx = 1;
  while (used.has(`${prefix}_${idx}`)) idx += 1;
  const id = `${prefix}_${idx}`;
  used.add(id);
  return id;
}

/**
 * Pure immutable natural geography sculptor using smooth distance-field Gaussian relief
 * over Voronoi cells (`doc.overrides.cells`) and custom rivers/lakes (`doc.extensions['wms.geography']`).
 *
 * CRITICAL GUARANTEE: NEVER overwrites or deletes existing `doc.layers.realms`, `provinces`,
 * `settlements`, `routes`, `regions`, or `annotations`!
 */
export function sculptGeographyFromFeatures(
  doc: MapDocumentV1,
  scene: RenderScene,
  input: GeographySculptInput,
): GeographySculptResult {
  const nextDoc = deepClone(doc);
  const mesh = scene.mesh;
  const n = mesh.cellCount;
  const width = mesh.width;
  const height = mesh.height;
  const seaLevel = clamp01(nextDoc.generator.params.seaLevel);

  const bounds = nextDoc.view.backdrop?.bounds ?? [0, 0, width, height];
  const bx0 = bounds[0];
  const by0 = bounds[1];
  const bw = Math.max(1, bounds[2] - bounds[0]);
  const bh = Math.max(1, bounds[3] - bounds[1]);

  const reliefNoise = createSimplex2D(
    createPrng(nextDoc.generator.seed).fork('sculpt-relief'),
  );

  const origElev = new Float64Array(n);
  const targetElev = new Float64Array(n);
  const touched = new Uint8Array(n);

  for (let i = 0; i < n; i += 1) {
    const e = scene.cells[i]?.elevation ?? Math.max(0.05, seaLevel - 0.14);
    origElev[i] = e;
    targetElev[i] = e;
  }

  // 1. Optional continental base land fill (lifts interior above seaLevel while tapering edges into sea)
  if (input.baseLandFill === true) {
    const coastalMargin = input.macroSlope?.coastalRing ? 0.14 : 0.08;
    for (let i = 0; i < n; i += 1) {
      const x = mesh.points[i * 2];
      const y = mesh.points[i * 2 + 1];
      const nx = (x - bx0) / bw;
      const ny = (y - by0) / bh;
      const nVal = fbm2D(reliefNoise, nx * 3.8 + 2.1, ny * 3.8 - 1.4, { octaves: 3 });

      if (nx < -0.02 || nx > 1.02 || ny < -0.02 || ny > 1.02) {
        targetElev[i] = clamp01(Math.min(targetElev[i], seaLevel - 0.14));
        touched[i] = 1;
        continue;
      }

      const edgeDist = Math.min(nx, 1 - nx, ny, 1 - ny);
      const edgeTaper = clamp01((edgeDist + nVal * 0.035) / Math.max(0.02, coastalMargin));
      const smoothEdge = edgeTaper * edgeTaper * (3 - 2 * edgeTaper);
      const landTarget = seaLevel + 0.095 + nVal * 0.055;
      const seaTarget = Math.max(0.06, seaLevel - 0.16 + nVal * 0.03);
      targetElev[i] = clamp01(seaTarget + (landTarget - seaTarget) * smoothEdge);
      touched[i] = 1;
    }
  }

  const anchors = input.elevationAnchors ?? [];

  // Helper applying a list of elevation anchors with smooth Gaussian / super-Gaussian falloff
  const applyAnchorGroup = (group: readonly SculptElevationAnchor[]): void => {
    for (let aIdx = 0; aIdx < group.length; aIdx += 1) {
      const anchor = group[aIdx];
      if (
        !anchor ||
        !Array.isArray(anchor.position) ||
        !Number.isFinite(anchor.position[0]) ||
        !Number.isFinite(anchor.position[1])
      ) {
        continue;
      }
      const [ax, ay] = anchor.position;
      const r = Math.max(18, Number.isFinite(anchor.radius) ? anchor.radius : 120);
      const intensity = clamp(anchor.intensity ?? 0.78, 0.05, 1.0);
      const sigma = r * 0.56;
      const invTwoSigmaSq = 1 / (2 * sigma * sigma);
      const cutoff = r * 2.35;
      const cutoffSq = cutoff * cutoff;

      for (let i = 0; i < n; i += 1) {
        const dx = mesh.points[i * 2] - ax;
        const dy = mesh.points[i * 2 + 1] - ay;
        const d2 = dx * dx + dy * dy;
        if (d2 > cutoffSq) continue;

        const d = Math.sqrt(d2);
        const nx = (mesh.points[i * 2] - bx0) / bw;
        const ny = (mesh.points[i * 2 + 1] - by0) / bh;
        const nVal = fbm2D(reliefNoise, nx * 5.2 + aIdx * 3.7, ny * 5.2 - aIdx * 2.3, {
          octaves: 3,
        });
        const organicD = Math.max(0, d * (1 + 0.16 * nVal));

        // Smooth cubic fade to zero at cutoff radius
        const fadeT = clamp01(1 - d / cutoff);
        const fade = fadeT * fadeT * (3 - 2 * fadeT);
        const gaussian = Math.exp(-(organicD * organicD) * invTwoSigmaSq) * fade;
        if (gaussian < 1e-4) continue;

        const cur = targetElev[i];
        let next = cur;

        switch (anchor.kind) {
          case 'continent': {
            const desired = seaLevel + (0.11 + 0.1 * intensity + nVal * 0.04) * Math.min(1, gaussian * 1.45);
            next = cur < desired ? cur + (desired - cur) * Math.min(1, gaussian * 1.35) : cur + 0.04 * intensity * gaussian;
            break;
          }
          case 'sea': {
            const seaFloor = Math.max(0.03, seaLevel - (0.28 + 0.14 * intensity));
            const pull = Math.min(1, gaussian * 1.45);
            const depressed = cur - (cur - seaFloor) * pull - 0.12 * intensity * gaussian;
            next = Math.min(cur, depressed);
            break;
          }
          case 'peak': {
            const lift = (0.48 * intensity + 0.04 * nVal) * gaussian;
            const floorPeak = seaLevel + 0.44 * intensity * gaussian;
            next = Math.max(cur + lift, floorPeak);
            break;
          }
          case 'mountain': {
            const lift = (0.38 * intensity + 0.035 * nVal) * gaussian;
            const floorMtn = seaLevel + 0.34 * intensity * gaussian;
            next = Math.max(cur + lift, floorMtn);
            break;
          }
          case 'plateau': {
            const u = organicD / Math.max(12, r * 0.78);
            const flatTop = Math.exp(-(u * u * u)) * fade;
            const desired = seaLevel + (0.24 + 0.14 * intensity + nVal * 0.025) * flatTop;
            next = Math.max(cur, cur + (desired - cur) * Math.min(1, flatTop * 1.35));
            break;
          }
          case 'hill': {
            const lift = (0.19 * intensity + 0.02 * nVal) * gaussian;
            const floorHill = seaLevel + 0.16 * intensity * gaussian;
            next = Math.max(cur + lift, floorHill);
            break;
          }
          case 'basin': {
            const drop = 0.18 * intensity * gaussian;
            next = cur >= seaLevel ? Math.max(seaLevel + 0.024, cur - drop) : cur - drop * 0.4;
            break;
          }
          case 'valley': {
            const drop = 0.14 * intensity * gaussian;
            next = cur >= seaLevel ? Math.max(seaLevel + 0.018, cur - drop) : cur - drop * 0.3;
            break;
          }
        }

        targetElev[i] = clamp01(next);
        touched[i] = 1;
      }
    }
  };

  // Compute smooth suppression mask for explicit basins, valleys, seas, and low-relief biomes
  // (desert / wetland / tundra / grassland / farmland / savanna) so `macroSlope.centerUplift`
  // and stacked continent anchors NEVER turn deserts/basins/swamps into 2,500m alpine volcanoes!
  const LOW_RELIEF_BIOMES = new Set<BiomeId>([
    'desert',
    'wetland',
    'tundra',
    'grassland',
    'farmland',
    'savanna',
  ]);
  const lowReliefSuppression = new Float32Array(n);
  const mountainDominance = new Float32Array(n);
  const inputBiomeZones = input.biomeZones ?? [];

  for (let aIdx = 0; aIdx < anchors.length; aIdx += 1) {
    const anchor = anchors[aIdx];
    if (!anchor || !Array.isArray(anchor.position)) continue;
    const isLowAnchor =
      anchor.kind === 'basin' || anchor.kind === 'valley' || anchor.kind === 'sea';
    const isHighAnchor = anchor.kind === 'mountain' || anchor.kind === 'peak';
    if (!isLowAnchor && !isHighAnchor) continue;
    const [ax, ay] = anchor.position;
    const r = Math.max(18, Number.isFinite(anchor.radius) ? anchor.radius : 120);
    const cutoff = r * 1.65;
    const cutoffSq = cutoff * cutoff;
    const sigma = r * 0.72;
    const invTwoSigmaSq = 1 / (2 * sigma * sigma);
    for (let i = 0; i < n; i += 1) {
      const dx = mesh.points[i * 2] - ax;
      const dy = mesh.points[i * 2 + 1] - ay;
      const d2 = dx * dx + dy * dy;
      if (d2 > cutoffSq) continue;
      const w = Math.exp(-d2 * invTwoSigmaSq);
      if (isLowAnchor && w > lowReliefSuppression[i]) {
        lowReliefSuppression[i] = w;
      }
      if (isHighAnchor && w > mountainDominance[i]) {
        mountainDominance[i] = w;
      }
    }
  }
  for (let zIdx = 0; zIdx < inputBiomeZones.length; zIdx += 1) {
    const zone = inputBiomeZones[zIdx];
    if (!zone || !LOW_RELIEF_BIOMES.has(zone.biome)) continue;
    const [zx, zy] = zone.position;
    const r = Math.max(18, Number.isFinite(zone.radius) ? zone.radius : 95);
    const cutoff = r * 1.55;
    const cutoffSq = cutoff * cutoff;
    const sigma = r * 0.8;
    const invTwoSigmaSq = 1 / (2 * sigma * sigma);
    for (let i = 0; i < n; i += 1) {
      const dx = mesh.points[i * 2] - zx;
      const dy = mesh.points[i * 2 + 1] - zy;
      const d2 = dx * dx + dy * dy;
      if (d2 > cutoffSq) continue;
      const w = Math.exp(-d2 * invTwoSigmaSq);
      if (w > lowReliefSuppression[i]) {
        lowReliefSuppression[i] = w;
      }
    }
  }

  // Order: 2. Continents -> 3. Macro slope -> 4. Seas -> 5. Highlands/Mountains -> 6. Basins/Valleys
  applyAnchorGroup(anchors.filter((a) => a.kind === 'continent'));

  if (input.macroSlope) {
    const w2e = clamp(input.macroSlope.westToEast ?? 0, -1, 1);
    const n2s = clamp(input.macroSlope.northToSouth ?? 0, -1, 1);
    const centerUp = clamp(input.macroSlope.centerUplift ?? 0, -1, 1);
    const coastalRing = input.macroSlope.coastalRing === true;
    const hasSlope =
      Math.abs(w2e) > 1e-4 ||
      Math.abs(n2s) > 1e-4 ||
      Math.abs(centerUp) > 1e-4 ||
      coastalRing;

    if (hasSlope) {
      for (let i = 0; i < n; i += 1) {
        const nx = clamp01((mesh.points[i * 2] - bx0) / bw);
        const ny = clamp01((mesh.points[i * 2 + 1] - by0) / bh);
        const rx = (nx - 0.5) * 2;
        const ry = (ny - 0.5) * 2;
        const radial = Math.min(1.42, Math.hypot(rx, ry));

        let delta = 0;
        // Sign convention: westToEast > 0 => 西高东低; northToSouth > 0 => 北高南低
        if (Math.abs(w2e) > 1e-4) {
          delta += (0.5 - nx) * w2e * 0.22;
        }
        if (Math.abs(n2s) > 1e-4) {
          delta += (0.5 - ny) * n2s * 0.22;
        }
        if (Math.abs(centerUp) > 1e-4) {
          const upliftRaw = (0.55 - radial * 0.65) * centerUp * 0.24;
          // Suppress positive centerUplift around explicit basin/valley/sea/desert/wetland/tundra/plains
          const upliftFactor =
            upliftRaw > 0 ? Math.max(0, 1 - lowReliefSuppression[i] * 1.15) : 1;
          delta += upliftRaw * upliftFactor;
        }
        if (coastalRing && radial > 0.78) {
          const rimT = clamp01((radial - 0.78) / 0.34);
          delta -= rimT * rimT * 0.34;
        }

        if (Math.abs(delta) > 1e-4) {
          // Gently keep existing ocean from accidentally rising above seaLevel solely from mild slope
          const cur = targetElev[i];
          let next = cur + delta;
          if (!input.baseLandFill && cur < seaLevel && delta > 0 && next >= seaLevel) {
            next = seaLevel - 0.015;
          }
          targetElev[i] = clamp01(next);
          touched[i] = 1;
        }
      }
    }
  }

  applyAnchorGroup(anchors.filter((a) => a.kind === 'sea'));
  applyAnchorGroup(
    anchors.filter(
      (a) =>
        a.kind === 'plateau' ||
        a.kind === 'hill' ||
        a.kind === 'mountain' ||
        a.kind === 'peak',
    ),
  );
  applyAnchorGroup(anchors.filter((a) => a.kind === 'basin' || a.kind === 'valley'));

  // Gently keep explicit desert/wetland/tundra/plains/farmland/basin zones at realistic lowland relief (~100–450m)
  // unless an explicit mountain/peak anchor strongly dominates right on top of the cell.
  const lowReliefCapMin = metersToNormalizedElevation(180, seaLevel);
  const lowReliefCapMax = metersToNormalizedElevation(430, seaLevel);
  for (let i = 0; i < n; i += 1) {
    const supp = lowReliefSuppression[i];
    if (supp < 0.25 || targetElev[i] < seaLevel) continue;
    if (mountainDominance[i] > 0.48) continue;
    const capElev = lowReliefCapMax - (lowReliefCapMax - lowReliefCapMin) * clamp01(supp * 0.55);
    if (targetElev[i] > capElev) {
      const blend = clamp01((supp - 0.2) * 1.25) * (1 - mountainDominance[i]);
      targetElev[i] = clamp01(targetElev[i] + (capElev - targetElev[i]) * blend);
      touched[i] = 1;
    }
  }

  // Commit sculpted elevation overrides and sync `targetElev` to exact 4-decimal committed values
  let modifiedCells = 0;
  for (let i = 0; i < n; i += 1) {
    if (touched[i] === 0 && Math.abs(targetElev[i] - origElev[i]) <= 1e-4) continue;
    const key = String(i);
    const rounded = Math.round(clamp01(targetElev[i]) * 10000) / 10000;
    targetElev[i] = rounded;
    const prev = nextDoc.overrides.cells[key];
    const nextOv: CellOverride = prev ? { ...prev, elevation: rounded } : { elevation: rounded };
    delete nextOv.elevationDelta;
    nextDoc.overrides.cells[key] = nextOv;
    modifiedCells += 1;
  }

  // 7. Apply biome zones STRICTLY onto land cells (never paint desert/forest/farmland over ocean!)
  const biomeZones = input.biomeZones ?? [];
  const biomeTouched = new Uint8Array(n);
  for (let zIdx = 0; zIdx < biomeZones.length; zIdx += 1) {
    const zone = biomeZones[zIdx];
    if (!zone || !zone.biome) continue;
    const isWaterBiome =
      zone.biome === 'ocean' || zone.biome === 'shallow_sea' || zone.biome === 'lake';
    if (isWaterBiome) continue;

    const hasPoly = Array.isArray(zone.polygon) && zone.polygon.length >= 3;
    const polyBBox = hasPoly ? computeBBox(zone.polygon!) : null;
    const r = Math.max(16, Number.isFinite(zone.radius) ? zone.radius : 95);
    const maxR = r * 1.22;
    const maxRSq = maxR * maxR;
    const [zx, zy] = zone.position;

    for (let i = 0; i < n; i += 1) {
      // Strictly land only!
      if (targetElev[i] < seaLevel) continue;
      const cx = mesh.points[i * 2];
      const cy = mesh.points[i * 2 + 1];

      let inside = false;
      if (hasPoly && polyBBox) {
        if (
          cx >= polyBBox[0] &&
          cx <= polyBBox[2] &&
          cy >= polyBBox[1] &&
          cy <= polyBBox[3] &&
          pointInPolygon([cx, cy], zone.polygon!)
        ) {
          inside = true;
        }
      } else {
        const dx = cx - zx;
        const dy = cy - zy;
        const d2 = dx * dx + dy * dy;
        if (d2 <= maxRSq) {
          const nVal = fbm2D(
            reliefNoise,
            ((cx - bx0) / bw) * 6.0 + zIdx * 2.9,
            ((cy - by0) / bh) * 6.0 - zIdx * 1.7,
            { octaves: 2 },
          );
          const effR = r * (1 + 0.16 * nVal);
          if (d2 <= effR * effR) {
            inside = true;
          }
        }
      }

      if (!inside) continue;
      const key = String(i);
      const prev = nextDoc.overrides.cells[key];
      nextDoc.overrides.cells[key] = prev
        ? { ...prev, biome: zone.biome }
        : { biome: zone.biome };
      if (touched[i] === 0 && biomeTouched[i] === 0) {
        biomeTouched[i] = 1;
        modifiedCells += 1;
      }
    }
  }

  // 8. Merge custom rivers & lakes into doc.extensions['wms.geography'] and mark hasSculptedTerrain
  const existingGeo = extractCustomGeographyFromDoc(nextDoc);
  const mergedRivers: CustomRiverEntity[] = existingGeo?.rivers
    ? deepClone(existingGeo.rivers)
    : [];
  const mergedLakes: CustomLakeEntity[] = existingGeo?.lakes
    ? deepClone(existingGeo.lakes)
    : [];
  const usedRiverIds = new Set(mergedRivers.map((r) => r.id));
  const usedLakeIds = new Set(mergedLakes.map((l) => l.id));

  let riversAdded = 0;
  if (input.rivers) {
    for (let i = 0; i < input.rivers.length; i += 1) {
      const rv = input.rivers[i];
      if (!rv || !Array.isArray(rv.points)) continue;
      const pts: Vec2[] = [];
      for (const pt of rv.points) {
        if (
          Array.isArray(pt) &&
          pt.length >= 2 &&
          Number.isFinite(pt[0]) &&
          Number.isFinite(pt[1])
        ) {
          const prev = pts[pts.length - 1];
          if (!prev || Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) > 1e-4) {
            pts.push([pt[0], pt[1]]);
          }
        }
      }
      if (pts.length < 2) continue;
      const entity: CustomRiverEntity = {
        id: nextCustomGeoId('custom_river', usedRiverIds),
        points: pts,
        source: 'manual',
      };
      if (rv.name && rv.name.trim().length > 0) entity.name = rv.name.trim();
      if (rv.width !== undefined && Number.isFinite(rv.width) && rv.width > 0) {
        entity.width = rv.width;
      }
      mergedRivers.push(entity);
      riversAdded += 1;
    }
  }

  let lakesAdded = 0;
  if (input.lakes) {
    for (let i = 0; i < input.lakes.length; i += 1) {
      const lk = input.lakes[i];
      if (!lk || !Array.isArray(lk.polygon)) continue;
      const pts: Vec2[] = [];
      for (const pt of lk.polygon) {
        if (
          Array.isArray(pt) &&
          pt.length >= 2 &&
          Number.isFinite(pt[0]) &&
          Number.isFinite(pt[1])
        ) {
          const prev = pts[pts.length - 1];
          if (!prev || Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) > 1e-4) {
            pts.push([pt[0], pt[1]]);
          }
        }
      }
      const closed = closeRing(pts);
      if (closed.length < 4 || polygonArea(closed) <= 1) continue;
      const entity: CustomLakeEntity = {
        id: nextCustomGeoId('custom_lake', usedLakeIds),
        polygon: closed,
        source: 'manual',
      };
      if (lk.name && lk.name.trim().length > 0) entity.name = lk.name.trim();
      mergedLakes.push(entity);
      lakesAdded += 1;
    }
  }

  // 8b. Trace true steepest-descent downhill rivers from `riverSeedAnchors` unless skipped (e.g. backdrop artwork)
  if (
    input.skipSyntheticRivers !== true &&
    input.riverSeedAnchors &&
    input.riverSeedAnchors.length > 0
  ) {
    const traced = traceDownhillRiversFromElevation(
      mesh,
      targetElev,
      seaLevel,
      input.riverSeedAnchors,
      mergedLakes.map((lk) => lk.polygon),
    );
    for (let i = 0; i < traced.carvedCells.length; i += 1) {
      const cid = traced.carvedCells[i];
      const key = String(cid);
      const rounded = Math.round(clamp01(targetElev[cid]) * 10000) / 10000;
      const prev = nextDoc.overrides.cells[key];
      const nextOv: CellOverride = prev ? { ...prev, elevation: rounded } : { elevation: rounded };
      delete nextOv.elevationDelta;
      nextDoc.overrides.cells[key] = nextOv;
      if (touched[cid] === 0) {
        touched[cid] = 1;
        modifiedCells += 1;
      }
    }
    for (let i = 0; i < traced.rivers.length; i += 1) {
      const rv = traced.rivers[i];
      const entity: CustomRiverEntity = {
        id: nextCustomGeoId('custom_river', usedRiverIds),
        points: rv.points,
        width: rv.width,
        source: 'manual',
      };
      if (rv.name) entity.name = rv.name;
      mergedRivers.push(entity);
      riversAdded += 1;
    }
  }

  const nextGeoExt: CustomGeographyExtension = {
    ...(mergedRivers.length > 0 ? { rivers: mergedRivers } : {}),
    ...(mergedLakes.length > 0 ? { lakes: mergedLakes } : {}),
    hasSculptedTerrain: true,
  };
  nextDoc.extensions = {
    ...nextDoc.extensions,
    [CUSTOM_GEOGRAPHY_EXTENSION_KEY]: nextGeoExt as Record<string, unknown>,
  };
  if (!nextDoc.extensionsUsed.includes(CUSTOM_GEOGRAPHY_EXTENSION_KEY)) {
    nextDoc.extensionsUsed = [...nextDoc.extensionsUsed, CUSTOM_GEOGRAPHY_EXTENSION_KEY].sort(
      (a, b) => a.localeCompare(b),
    );
  }

  // 9. Optional scale override
  if (
    input.scaleOverride &&
    Number.isFinite(input.scaleOverride.unitsPerLogicalUnit) &&
    input.scaleOverride.unitsPerLogicalUnit > 0
  ) {
    nextDoc.coordinateSystem.scale = {
      units: input.scaleOverride.units,
      unitsPerLogicalUnit: Math.max(1e-6, input.scaleOverride.unitsPerLogicalUnit),
    };
  }

  nextDoc.meta.updatedAt = new Date().toISOString();
  const nextScene = buildRenderScene(nextDoc);

  return {
    document: nextDoc,
    scene: nextScene,
    modifiedCells,
    riversAdded,
    lakesAdded,
  };
}
