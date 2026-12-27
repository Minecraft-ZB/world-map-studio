import { populateAirServices } from './aviation';
/**
 * World Map Studio — Top-Level Document Generation & World Geography Sculpting
 *
 * Pure TypeScript, zero DOM / React dependencies, 100% deterministic.
 */

import { fitTerrain, type TerrainConstraints } from '../reconstruction/terrain';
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
  dist,
  computeBBox,
  distSq,
  pointInPolygon,
  polygonArea,
} from '../geometry';
import { generateRealmName, generateWorldTitle } from '../names';
import {
  buildCurvedCordilleraSpine,
  createSimplex2D,
  fbm2D,
  minPolylineDistance,
  normalizeContinentTemplate,
  sampleTectonicSpineUplift,
  type TectonicCordilleraSpine,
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
  computePhysicalSnowlineMeters,
  type HydrologyStageData,
  extractCustomGeographyFromDoc,
  getOrBuildBaseElevation,
  mergeAndSmoothCustomLakeEntities,
} from './meshAndElevation';
import {
  metersToNormalizedElevation,
  normalizedElevationToMeters,
} from './contoursAndBathymetry';
import {
  getOrBuildProceduralRealms,
  resolveRenderedRealms,
  polygonsToRealmGeometry,
  generateProceduralProvinces,
} from './realmsAndProvinces';
import { generateProceduralCivilization } from './civilizationAndRoutes';
import { getOrBuildHydrologyStage, traceDownhillRiversFromElevation } from './hydrologyAndRivers';
import { formBasinsAndBays } from './settlementRelief';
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
    hydrologyModel: params?.hydrologyModel ?? (options?.eraPreset === 'modern' ? 'classic' : 'relief'),
    template: normalizedTemplate,
    ...(options?.eraPreset==='modern'?{modernExtent:params?.modernExtent==='region'?'region' as const:'world' as const}:{}),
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
  if(mergedParams.modernExtent==='region')coordinateSystem.scale={units:'km',unitsPerLogicalUnit:.5};
  const titleRng = createPrng(normalizedSeed).fork('names').fork('world');
  const title =
    options?.title && options.title.trim().length > 0
      ? options.title.trim()
      : mergedParams.modernExtent==='region'?'现代城市群':generateWorldTitle(titleRng);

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
      themeId: options?.themeId ?? (mergedParams.modernExtent?'modern-atlas':'parchment-fantasy'),
      layerVisibility: { ...createDefaultLayerVisibility(),...(mergedParams.modernExtent ? {reliefStamps:false}: {}) },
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
  const hydroPrefix = `${normalizedSeed}|${mesh.width}|${mesh.height}|${mesh.cellCount}|${mergedParams.template}|${mergedParams.roughness.toFixed(4)}|${mergedParams.seaLevel.toFixed(4)}|${mergedParams.moisture.toFixed(4)}|${mergedParams.hydrologyModel ?? "classic"}|none`;
  const procRealms = getOrBuildProceduralRealms(
    hydro,
    normalizedSeed,
    mergedParams.realmCount,
    hydroPrefix,
  );

  // Materialize procedural RealmEntity objects
  const realmTypes: readonly RealmType[] = mergedParams.modernExtent ? ['republic','federation'] : [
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
    const name = generateRealmName(realmNameRng, type, r, usedRealmNames,mergedParams.modernExtent);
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
  if(mergedParams.modernExtent)populateAirServices(doc);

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
  reconstruction?: TerrainConstraints;
  baseLandFill?: boolean;
  settlementSites?: Array<Pick<SettlementEntity, 'kind' | 'position'>>;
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
  const tectonicFoldNoise = createSimplex2D(
    createPrng(nextDoc.generator.seed).fork('sculpt-tectonic-fold'),
  );
  const spineRng = createPrng(nextDoc.generator.seed).fork('sculpt-cordillera');

  const sites = [...doc.layers.settlements, ...(input.settlementSites ?? [])];
  const cities = sites.filter(s => s.kind === 'city' || s.kind === 'capital');
  const spacing = Math.sqrt(width * height / n);
  const scale = Math.min(bw, bh) / 1000;
  const shelfMask = new Uint8Array(n);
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
    // Keep the original fault belts and foothills even where the macro slope
    // calls for a plain. On a blank ocean, seed a continental relief field.
    const basement = getOrBuildBaseElevation(mesh, doc.generator.seed,
      doc.generator.params.template === 'blank-ocean' ? 'single-continent' : doc.generator.params.template,
      doc.generator.params.roughness, seaLevel);
    const coastalMargin = input.macroSlope?.coastalRing ? 0.14 : 0.08;
    const headlands = (input.elevationAnchors ?? []).filter(a => a.kind === 'peak' || a.kind === 'mountain');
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
      // Keep coastal ranges on a headland attached to the mainland. Lifting
      // only the crest at the old waterline produces a wall of enclosed lakes.
      const coast = fbm2D(reliefNoise, nx * 5 - 2.2, ny * 5 + 2.6, { octaves: 3 });
      let inland = edgeDist + nVal * 0.052 + coast * 0.036;
      for (const anchor of headlands) {
        const gap = Math.hypot(x - anchor.position[0], y - anchor.position[1]);
        inland = Math.max(inland, coastalMargin * (1.12 - gap / (155 * scale)));
      }
      const edgeTaper = clamp01(inland / coastalMargin);
      const smoothEdge = edgeTaper * edgeTaper * (3 - 2 * edgeTaper);
      if (basement[i] < seaLevel) shelfMask[i] = 1;
      const relief = Math.max(0, basement[i] - seaLevel);
      const landTarget = seaLevel + 0.081 + nVal * 0.06
        + 0.32 * Math.min(0.13, relief) + 0.87 * Math.max(0, relief - 0.13);
      const seaTarget = Math.max(0.06, seaLevel - 0.16 + nVal * 0.03);
      targetElev[i] = clamp01(seaTarget + (landTarget - seaTarget) * smoothEdge);
      touched[i] = 1;
    }
  }

  const inputBiomeZones = input.biomeZones ?? [];
  const rawAnchors = input.elevationAnchors ?? [];
  const anchors: SculptElevationAnchor[] = [...rawAnchors];
  if (input.baseLandFill) {
    for (const region of nextDoc.layers.regions) {
      if (region.kind !== 'mountain_range' && !/山|峰|岭|脉|岳|高原/.test(region.name)) continue;
      if (!anchors.some(a => a.name === region.name && (a.kind === 'peak' || a.kind === 'mountain'))) {
        anchors.push({ kind: 'mountain', position: region.labelAnchor, name: region.name, radius: 100 * scale });
      }
    }
  }

  // Physical snowline enforcement for worldbook/manual 'snow' and mid/south 'tundra' biomeZones:
  // Never leave a mid/south 'snow' anchor flat on warm lowlands — automatically uplift into an
  // alpine snow-peak cordillera spine above local computePhysicalSnowlineMeters(ny)!
  for (let zIdx = 0; zIdx < inputBiomeZones.length; zIdx += 1) {
    const zone = inputBiomeZones[zIdx];
    if (!zone || !Array.isArray(zone.position)) continue;
    const [zx, zy] = zone.position;
    if (!Number.isFinite(zx) || !Number.isFinite(zy)) continue;
    const ny = clamp01(zy / Math.max(1, height));
    const zr = Math.max(24, Number.isFinite(zone.radius) ? zone.radius : 95);

    if (zone.biome === 'snow' && ny >= 0.14) {
      const hasNearbyAlpine = anchors.some(
        (a) =>
          (a.kind === 'peak' || a.kind === 'mountain') &&
          Math.hypot(a.position[0] - zx, a.position[1] - zy) <= zr * 1.15,
      );
      if (!hasNearbyAlpine) {
        anchors.push({
          name: zone.name ?? 'Alpine Snow Ridge',
          position: [zx, zy],
          radius: clamp(zr * 0.92, 56, 155),
          kind: 'peak',
          intensity: 0.94,
        });
      }
    } else if (zone.biome === 'tundra' && ny >= 0.42) {
      const hasNearbyHighland = anchors.some(
        (a) =>
          (a.kind === 'peak' || a.kind === 'mountain' || a.kind === 'plateau') &&
          Math.hypot(a.position[0] - zx, a.position[1] - zy) <= zr * 1.1,
      );
      if (!hasNearbyHighland) {
        anchors.push({
          name: zone.name ?? 'Highland Tundra Tableland',
          position: [zx, zy],
          radius: clamp(zr * 0.95, 60, 165),
          kind: 'plateau',
          intensity: 0.56,
        });
      }
    }
  }

  // Helper applying non-orogenic elevation anchors (continent, sea, elongated plateau, basin, valley).
  // Mountain/peak/hill anchors are NEVER stamped as circular Gaussian mounds; they are synthesized
  // below as sweeping curved multi-point Tectonic Cordillera Spines!
  const applyNonOrogenicAnchorGroup = (group: readonly SculptElevationAnchor[]): void => {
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

      // Elongated anisotropic orientation for plateaus (tectonic tableland escarpment, ~2.6:1 aspect,
      // capped cleanly at realistic ~820..1120m tableland elevation so plateaus never form circular >=1200m blobs)
      const plateauAngle =
        Math.atan2(ay - (by0 + bh * 0.5), ax - (bx0 + bw * 0.5)) +
        Math.PI * 0.5 +
        ((aIdx % 3) - 1) * 0.32;
      const pCos = Math.cos(plateauAngle);
      const pSin = Math.sin(plateauAngle);
      const plateauRx = r * 1.45;
      const plateauRy = Math.max(18, r * 0.56);

      const sigma = r * 0.56;
      const invTwoSigmaSq = 1 / (2 * sigma * sigma);
      const cutoff = anchor.kind === 'plateau' ? plateauRx * 1.85 : r * 2.35;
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
        if (gaussian < 1e-4 && anchor.kind !== 'plateau') continue;

        const cur = targetElev[i];
        let next = cur;

        switch (anchor.kind) {
          case 'continent': {
            const desired =
              seaLevel +
              (0.1 + 0.08 * intensity + nVal * 0.038) * Math.min(1, gaussian * 1.45);
            next =
              cur < desired
                ? cur + (desired - cur) * Math.min(1, gaussian * 1.35)
                : cur + 0.03 * intensity * gaussian;
            break;
          }
          case 'plateau': {
            const uLong = (dx * pCos + dy * pSin) / plateauRx;
            const uShort = (-dx * pSin + dy * pCos) / plateauRy;
            const anisoDist = Math.hypot(uLong, uShort) * (1 + 0.14 * nVal);
            const flatTop = Math.exp(-(anisoDist * anisoDist * anisoDist)) * fade;
            if (flatTop < 1e-4) continue;
            // Realistic tableland elevation (~780..1120m): rich escarpment contours without round >=1200m blobs
            const plateauTargetMeters = 780 + 340 * intensity;
            const plateauNorm = metersToNormalizedElevation(plateauTargetMeters, seaLevel);
            const desired = seaLevel + (plateauNorm - seaLevel + nVal * 0.018) * flatTop;
            next = Math.max(cur, cur + (desired - cur) * Math.min(1, flatTop * 1.35));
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
          default:
            break;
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
  const seaSuppression = new Float32Array(n);
  const mountainDominance = new Float32Array(n);
  const lowReliefCenters: Array<{ pos: Vec2; radius: number }> = [];

  for (let aIdx = 0; aIdx < anchors.length; aIdx += 1) {
    const anchor = anchors[aIdx];
    if (!anchor || !Array.isArray(anchor.position)) continue;
    const isLowAnchor =
      anchor.kind === 'basin' || anchor.kind === 'valley' || anchor.kind === 'sea';
    if (!isLowAnchor) continue;
    const [ax, ay] = anchor.position;
    const r = Math.max(18, Number.isFinite(anchor.radius) ? anchor.radius : 120);
    lowReliefCenters.push({ pos: [ax, ay], radius: r });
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
      if (w > lowReliefSuppression[i]) {
        lowReliefSuppression[i] = w;
      }
      if (anchor.kind === 'sea' && w > seaSuppression[i]) {
        seaSuppression[i] = w;
      }
    }
  }
  for (let zIdx = 0; zIdx < inputBiomeZones.length; zIdx += 1) {
    const zone = inputBiomeZones[zIdx];
    if (!zone || !LOW_RELIEF_BIOMES.has(zone.biome)) continue;
    const [zx, zy] = zone.position;
    const r = Math.max(18, Number.isFinite(zone.radius) ? zone.radius : 95);
    lowReliefCenters.push({ pos: [zx, zy], radius: r });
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

  // Order: 2. Continents -> 3. Macro slope -> 4. Seas -> 5. Plateaus & Tectonic Cordillera Spines -> 6. Basins/Valleys
  applyNonOrogenicAnchorGroup(anchors.filter((a) => a.kind === 'continent'));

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
          delta += (0.5 - nx) * w2e * 0.2;
        }
        if (Math.abs(n2s) > 1e-4) {
          delta += (0.5 - ny) * n2s * 0.2;
        }
        if (Math.abs(centerUp) > 1e-4) {
          const upliftRaw = (0.55 - radial * 0.65) * centerUp * 0.16;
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

  // Bays are cut after uplift so no later ridge can plug the outlet.
  // Re-assert gentle terrestrial dry-land cushion under compact inland settlement/lake-rim anchors
  // (where NOT directly inside an explicit sea-anchor core) so neighboring bay/sea carvings never
  // drown inland capitals or leave custom freshwater lakes floating out in open ocean.
  {
    const localDryAnchors = anchors.filter(
      (a) => a.kind === 'continent' && Number.isFinite(a.radius) && a.radius <= 116,
    );
    for (let aIdx = 0; aIdx < localDryAnchors.length; aIdx += 1) {
      const anchor = localDryAnchors[aIdx];
      const [ax, ay] = anchor.position;
      const r = Math.max(24, anchor.radius);
      const cutoff = r * 1.18;
      const cutoffSq = cutoff * cutoff;
      const sigma = r * 0.68;
      const invTwoSigmaSq = 1 / (2 * sigma * sigma);
      const intensity = clamp01(anchor.intensity ?? 0.34);
      const landFloor = seaLevel + 0.055 + 0.075 * intensity;
      for (let i = 0; i < n; i += 1) {
        if (seaSuppression[i] > 0.72) continue;
        const dx = mesh.points[i * 2] - ax;
        const dy = mesh.points[i * 2 + 1] - ay;
        const d2 = dx * dx + dy * dy;
        if (d2 > cutoffSq) continue;
        const w = Math.exp(-d2 * invTwoSigmaSq);
        if (w < 0.22) continue;
        const desired = seaLevel + (landFloor - seaLevel) * clamp01(w * 1.35);
        if (targetElev[i] < desired) {
          targetElev[i] = clamp01(desired);
          touched[i] = 1;
        }
      }
    }
    const rawLakes = input.lakes ?? [];
    for (let lIdx = 0; lIdx < rawLakes.length; lIdx += 1) {
      const poly = rawLakes[lIdx]?.polygon;
      if (!poly || poly.length < 3) continue;
      const [lx0, ly0, lx1, ly1] = computeBBox(poly);
      const cx = (lx0 + lx1) * 0.5;
      const cy = (ly0 + ly1) * 0.5;
      const rad = Math.max(22, Math.hypot(lx1 - lx0, ly1 - ly0) * 0.5 + 34);
      const radSq = rad * rad;
      const rimFloor = seaLevel + 0.065;
      for (let i = 0; i < n; i += 1) {
        if (seaSuppression[i] > 0.8) continue;
        const dx = mesh.points[i * 2] - cx;
        const dy = mesh.points[i * 2 + 1] - cy;
        const d2 = dx * dx + dy * dy;
        if (d2 > radSq) continue;
        const t = 1 - Math.sqrt(d2) / rad;
        if (t < 0.15) continue;
        const desired = seaLevel + (rimFloor - seaLevel) * clamp01(t * 1.6);
        if (targetElev[i] < desired) {
          targetElev[i] = clamp01(desired);
          touched[i] = 1;
        }
      }
    }
  }
  applyNonOrogenicAnchorGroup(anchors.filter((a) => a.kind === 'plateau'));

  // 5B. Tectonic Cordillera Spine Engine for 'mountain' / 'peak' / 'hill' anchors (0 circular mounds!)
  // Clusters & chains nearby mountain/peak anchors into continuous curved multi-point cordilleras;
  // auto-projects standalone mountain/peak/hill anchors into curved 5-point tectonic spines (aspect 5:1-9:1).
  const applyOrogenicCordilleraSpines = (
    group: readonly SculptElevationAnchor[],
    isHillGroup: boolean,
  ): void => {
    const valid = group.filter(
      (a) =>
        a &&
        Array.isArray(a.position) &&
        Number.isFinite(a.position[0]) &&
        Number.isFinite(a.position[1]),
    );
    if (valid.length === 0) return;

    const diag = Math.hypot(bw, bh);
    const mapCx = bx0 + bw * 0.5;
    const mapCy = by0 + bh * 0.5;
    const clampToBounds = (x: number, y: number): readonly [number, number] => [
      clamp(x, bx0 + bw * 0.05, bx0 + bw * 0.95),
      clamp(y, by0 + bh * 0.06, by0 + bh * 0.94),
    ];

    // Proximity-based single-linkage clustering to chain nearby mountain/peak anchors into ranges
    const visitedAnchor = new Uint8Array(valid.length);
    const clusters: number[][] = [];
    for (let i = 0; i < valid.length; i += 1) {
      if (visitedAnchor[i] === 1) continue;
      visitedAnchor[i] = 1;
      const comp: number[] = [i];
      const q: number[] = [i];
      while (q.length > 0) {
        const u = q.shift()!;
        const aU = valid[u];
        for (let v = 0; v < valid.length; v += 1) {
          if (visitedAnchor[v] === 1) continue;
          const aV = valid[v];
          const linkDist = diag * 0.09;
          const d = Math.hypot(
            aU.position[0] - aV.position[0],
            aU.position[1] - aV.position[1],
          );
          if (d <= linkDist) {
            visitedAnchor[v] = 1;
            comp.push(v);
            q.push(v);
          }
        }
      }
      clusters.push(comp);
    }

    const builtSpines: Array<{ spine: TectonicCordilleraSpine; isHighAlpine: boolean }> = [];
    const worldFoldingFreq = 0.006 / scale;
    // Deflect the centre line around urban basins before carving the flanks.
    const skirtCities = (points: ReadonlyArray<readonly [number, number]>): Vec2[] => {
      const out: Vec2[] = [];
      for (let k = 0; k < points.length; k++) {
        const p = points[k];
        const q = points[k + 1] ?? p;
        const dx = q[0] - p[0], dy = q[1] - p[1];
        const length = Math.hypot(dx, dy);
        const steps = Math.max(1, Math.ceil(length / (18 * scale)));
        for (let j = 0; j < steps; j++) {
          let x = p[0] + dx * j / steps, y = p[1] + dy * j / steps;
          for (const city of cities) {
            const [cx, cy] = city.position;
            const d = Math.hypot(x - cx, y - cy);
            const radius = 38 * scale;
            if (d >= radius) continue;
            const sign = dx * (y - cy) - dy * (x - cx) < 0 ? -1 : 1;
            const push = (radius - d) * sign / (length || 1);
            x -= dy * push;
            y += (length ? dx : 1) * push;
          }
          out.push([x, y]);
        }
      }
      return out;
    };

    // Score candidate strike angle for standalone anchors: prefer continent tangent while
    // steering cleanly away from explicit sea/desert/basin centers and already-built spines
    const pickBestStandaloneStrike = (
      ax: number,
      ay: number,
      len: number,
      baseTangent: number,
    ): number => {
      let bestAng = baseTangent;
      let bestScore = -Infinity;
      const halfL = len * 0.5;
      for (let k = 0; k < 12; k += 1) {
        const cand = baseTangent + (k / 12) * Math.PI;
        const dx = Math.cos(cand);
        const dy = Math.sin(cand);
        const samplePts: Array<readonly [number, number]> = [
          clampToBounds(ax - dx * halfL, ay - dy * halfL),
          clampToBounds(ax - dx * halfL * 0.5, ay - dy * halfL * 0.5),
          [ax, ay],
          clampToBounds(ax + dx * halfL * 0.5, ay + dy * halfL * 0.5),
          clampToBounds(ax + dx * halfL, ay + dy * halfL),
        ];

        // Gentle preference for natural continent-rim tangent alignment
        const alignDiff = Math.abs(Math.sin(cand - baseTangent));
        let score = -alignDiff * 24;

        // Strong avoidance of explicit desert / basin / sea zones
        for (let lr = 0; lr < lowReliefCenters.length; lr += 1) {
          const zone = lowReliefCenters[lr];
          for (let s = 0; s < samplePts.length; s += 1) {
            if (s === 2) continue; // anchor center itself is fixed
            const d = Math.hypot(samplePts[s][0] - zone.pos[0], samplePts[s][1] - zone.pos[1]);
            const clear = zone.radius * 1.1;
            if (d < clear) {
              score -= ((clear - d) / Math.max(1, clear)) * 120;
            }
          }
        }

        // Strong avoidance of intersecting previously built spines (prevents X-blobs!)
        for (let b = 0; b < builtSpines.length; b += 1) {
          const minD = minPolylineDistance(samplePts, builtSpines[b].spine.samples);
          const wantGap = Math.max(115, builtSpines[b].spine.gentleWidth * 3.1);
          if (minD < wantGap) {
            score -= ((wantGap - minD) / wantGap) * 160;
          }
        }

        // Mild penalty if spine clips out of map boundaries
        const rawEnd1X = ax - dx * halfL;
        const rawEnd1Y = ay - dy * halfL;
        const rawEnd2X = ax + dx * halfL;
        const rawEnd2Y = ay + dy * halfL;
        if (
          rawEnd1X < bx0 + bw * 0.04 ||
          rawEnd1X > bx0 + bw * 0.96 ||
          rawEnd1Y < by0 + bh * 0.05 ||
          rawEnd1Y > by0 + bh * 0.95 ||
          rawEnd2X < bx0 + bw * 0.04 ||
          rawEnd2X > bx0 + bw * 0.96 ||
          rawEnd2Y < by0 + bh * 0.05 ||
          rawEnd2Y > by0 + bh * 0.95
        ) {
          score -= 40;
        }

        if (score > bestScore) {
          bestScore = score;
          bestAng = cand;
        }
      }
      return bestAng;
    };

    for (let cIdx = 0; cIdx < clusters.length; cIdx += 1) {
      const comp = clusters[cIdx];

      if (comp.length === 1) {
        // Standalone mountain / peak / hill anchor -> curved 5-point tectonic cordillera spine
        const a = valid[comp[0]];
        const [ax, ay] = a.position;
        const r = Math.max(24, Number.isFinite(a.radius) ? a.radius : 120);
        const intensity = clamp(a.intensity ?? 0.82, 0.1, 1.0);
        const isPeak = a.kind === 'peak';

        // Compute continent tangent (perpendicular to vector from map center) + deterministic seed tilt
        const radialAng = Math.atan2(ay - mapCy, ax - mapCx);
        const baseTangent = radialAng + Math.PI * 0.5 + spineRng.range(-0.35, 0.35);
        const spineLen = clamp(
          r * (isHillGroup ? 2.4 : isPeak ? 2.85 : 3.05),
          isHillGroup ? 165 : 220,
          Math.min(bw, bh) * (isHillGroup ? 0.36 : 0.46),
        );
        const strikeAng = pickBestStandaloneStrike(ax, ay, spineLen, baseTangent);
        const dirX = Math.cos(strikeAng);
        const dirY = Math.sin(strikeAng);
        const perpX = -dirY;
        const perpY = dirX;
        const sagSign = spineRng.next() < 0.5 ? 1 : -1;
        const sagitta = sagSign * spineLen * spineRng.range(0.065, 0.115);

        // 5 curved control points passing RIGHT THROUGH [ax, ay] at center index 2!
        const ctrlPts: Array<readonly [number, number]> = [
          clampToBounds(ax - dirX * spineLen * 0.5 - perpX * sagitta, ay - dirY * spineLen * 0.5 - perpY * sagitta),
          clampToBounds(ax - dirX * spineLen * 0.25 - perpX * sagitta * 0.22, ay - dirY * spineLen * 0.25 - perpY * sagitta * 0.22),
          [ax, ay],
          clampToBounds(ax + dirX * spineLen * 0.25 - perpX * sagitta * 0.22, ay + dirY * spineLen * 0.25 - perpY * sagitta * 0.22),
          clampToBounds(ax + dirX * spineLen * 0.5 - perpX * sagitta, ay + dirY * spineLen * 0.5 - perpY * sagitta),
        ];

        const halfWidth = scale * (isHillGroup ? spineRng.range(4, 7) : spineRng.range(8, 13));
        const targetPeakMeters = isHillGroup
          ? 700 + 360 * intensity
          : isPeak
            ? 3680 + 520 * intensity
            : 2950 + 900 * intensity;
        const targetPeakNorm = metersToNormalizedElevation(targetPeakMeters, seaLevel);
        const peakHeight = Math.max(0.14, targetPeakNorm - seaLevel);

        const spine = buildCurvedCordilleraSpine({
          controlPoints: skirtCities(ctrlPts),
          halfWidth,
          peakHeight,
          steepSide: sagSign === 1 ? 1 : -1,
          saddleCount: 2,
          spurCount: isHillGroup ? 1 : spineRng.nextInt(5, 10),
          rng: spineRng,
        });
        builtSpines.push({ spine, isHighAlpine: !isHillGroup });
      } else {
        // Keep every MST edge, including the shorter forks at a junction.
        const kCount = comp.length;
        // Build MST over cluster anchors
        const inTree = new Uint8Array(kCount);
        inTree[0] = 1;
        const adj: number[][] = Array.from({ length: kCount }, () => []);
        for (let step = 1; step < kCount; step += 1) {
          let bestU = -1;
          let bestV = -1;
          let bestD = Infinity;
          for (let u = 0; u < kCount; u += 1) {
            if (inTree[u] === 0) continue;
            for (let v = 0; v < kCount; v += 1) {
              if (inTree[v] === 1) continue;
              const aU = valid[comp[u]].position;
              const aV = valid[comp[v]].position;
              const d = Math.hypot(aU[0] - aV[0], aU[1] - aV[1]);
              if (d < bestD) {
                bestD = d;
                bestU = u;
                bestV = v;
              }
            }
          }
          if (bestU >= 0 && bestV >= 0) {
            inTree[bestV] = 1;
            adj[bestU].push(bestV);
            adj[bestV].push(bestU);
          }
        }

        // Each edge of the spanning tree contributes a ridge, including forks.
        for (let u = 0; u < kCount; u++) {
          for (const v of adj[u]) {
            if (u >= v) continue;
            const chainAnchors = [valid[comp[u]], valid[comp[v]]];
            const ctrlPts: Array<readonly [number, number]> = [];

            const first = chainAnchors[0];
            const second = chainAnchors[1];
            const startAng = Math.atan2(
              first.position[1] - second.position[1],
              first.position[0] - second.position[0],
            );
            const startExt = clamp(
              Math.max(45, (first.radius || 100) * 0.72),
              50,
              120,
            );
            ctrlPts.push(
              clampToBounds(
                first.position[0] + Math.cos(startAng) * startExt,
                first.position[1] + Math.sin(startAng) * startExt,
              ),
            );

            for (let m = 0; m < chainAnchors.length; m += 1) {
              const curA = chainAnchors[m];
              ctrlPts.push([curA.position[0], curA.position[1]]);

              if (m < chainAnchors.length - 1) {
                const nxtA = chainAnchors[m + 1];
                const dx = nxtA.position[0] - curA.position[0];
                const dy = nxtA.position[1] - curA.position[1];
                const segLen = Math.hypot(dx, dy);
                if (segLen > 40) {
                  const bendSign = (m + cIdx) % 2 === 0 ? 1 : -1;
                  const bend = bendSign * segLen * spineRng.range(0.06, 0.12);
                  const mx = (curA.position[0] + nxtA.position[0]) * 0.5 - (dy / segLen) * bend;
                  const my = (curA.position[1] + nxtA.position[1]) * 0.5 + (dx / segLen) * bend;
                  ctrlPts.push(clampToBounds(mx, my));
                }
              }
            }

            const last = chainAnchors[chainAnchors.length - 1];
            const prev = chainAnchors[chainAnchors.length - 2];
            const endAng = Math.atan2(
              last.position[1] - prev.position[1],
              last.position[0] - prev.position[0],
            );
            const endExt = clamp(Math.max(45, (last.radius || 100) * 0.72), 50, 120);
            ctrlPts.push(
              clampToBounds(
                last.position[0] + Math.cos(endAng) * endExt,
                last.position[1] + Math.sin(endAng) * endExt,
              ),
            );

            const maxIntensity = Math.max(
              ...chainAnchors.map((ca) => clamp(ca.intensity ?? 0.84, 0.1, 1.0)),
            );
            const hasPeak = chainAnchors.some((ca) => ca.kind === 'peak');
            const halfWidth = scale * (isHillGroup ? spineRng.range(4, 7) : spineRng.range(8, 13));
            const targetPeakMeters = isHillGroup
              ? 720 + 360 * maxIntensity
              : hasPeak
                ? 3700 + 500 * maxIntensity
                : 3000 + 850 * maxIntensity;
            const targetPeakNorm = metersToNormalizedElevation(targetPeakMeters, seaLevel);
            const peakHeight = Math.max(0.16, targetPeakNorm - seaLevel);

            const spine = buildCurvedCordilleraSpine({
              controlPoints: skirtCities(ctrlPts),
              halfWidth,
              peakHeight,
              steepSide: cIdx % 2 === 0 ? 1 : -1,
              saddleCount: Math.min(2, chainAnchors.length),
              spurCount: isHillGroup ? 1 : spineRng.nextInt(5, 8),
              rng: spineRng,
            });
            builtSpines.push({ spine, isHighAlpine: !isHillGroup });
          }
        }
      }
    }

    // Apply all built curved cordillera spines smoothly onto Voronoi cells
    if (!isHillGroup && input.baseLandFill) {
      const folds = createPrng(nextDoc.generator.seed).fork('secondary-folds');
      const addFold = (cx: number, cy: number, bearing: number, span: number) => {
        const dx = Math.cos(bearing), dy = Math.sin(bearing);
        const bend = folds.range(-0.23, 0.23) * span;
        const controls = [-0.5, -0.25, 0, 0.25, 0.5].map(t => {
          const offset = 4 * t * t * bend + folds.range(-0.04, 0.04) * span;
          return clampToBounds(cx + t * span * dx - offset * dy, cy + t * span * dy + offset * dx);
        });
        const spine = buildCurvedCordilleraSpine({
          controlPoints: skirtCities(controls),
          halfWidth: folds.range(5, 8.5) * scale,
          peakHeight: metersToNormalizedElevation(folds.range(1500, 2550), seaLevel) - seaLevel - 0.055,
          steepSide: folds.next() < 0.5 ? 1 : -1,
          saddleCount: span > 180 * scale ? 2 : 1,
          spurCount: folds.nextInt(1, 3), rng: folds,
        });
        builtSpines.push({ spine, isHighAlpine: false });
      };
      // A named range has short, offset companion folds as well as its main
      // divide. Use a separate stream so adding a fold never moves a main peak.
      for (const a of valid) {
        if (!/山|峰|岭|脉|岳|高原/.test(a.name ?? '')) continue;
        const [x, y] = a.position;
        const angle = Math.atan2(y - mapCy, x - mapCx);
        for (const side of [-1, 1]) {
          const r = side * folds.range(32, 68) * scale;
          addFold(x + Math.cos(angle) * r, y + Math.sin(angle) * r,
            angle + Math.PI / 2 + folds.range(-0.48, 0.48), folds.range(93, 175) * scale);
        }
      }
      // Newly exposed shelf has no pre-existing continental relief. Scatter
      // separated fault blocks there, preserving explicit lowland basins.
      const occupied = valid.map(a => a.position);
      for (let trial = 0; trial < 180 && occupied.length < valid.length + 9; trial++) {
        const id = folds.nextInt(0, n - 1);
        const p = mesh.cellCenters[id];
        if (!shelfMask[id] || targetElev[id] < seaLevel + 0.05 ||
            lowReliefSuppression[id] > 0.25 || seaSuppression[id] > 0 ||
            occupied.some(a => dist(a, p) < 145 * scale)) continue;
        occupied.push(p);
        addFold(p[0], p[1], Math.atan2(p[1] - mapCy, p[0] - mapCx) +
          Math.PI / 2 + folds.range(-0.74, 0.74), folds.range(155, 270) * scale);
      }
    }

    for (let i = 0; i < n; i += 1) {
      if (seaSuppression[i] > 0.72 || (input.baseLandFill && targetElev[i] < seaLevel)) continue;
      const px = mesh.points[i * 2];
      const py = mesh.points[i * 2 + 1];
      let bestUplift = 0;
      let bestHighRatio = 0;
      const baseFloor = Math.max(targetElev[i], seaLevel + 0.03);
      // Invert both elevation envelopes used below at the target pass.
      const liftToPass = (m: number) => {
        const pass = metersToNormalizedElevation(m, seaLevel);
        return Math.min((pass - seaLevel - 0.04) / 1.16, (pass - baseFloor) / 0.94);
      };

      for (let s = 0; s < builtSpines.length; s += 1) {
        const { spine, isHighAlpine } = builtSpines[s];
        const u = sampleTectonicSpineUplift(
          spine,
          px,
          py,
          tectonicFoldNoise,
          worldFoldingFreq,
          spacing * 0.38,
          liftToPass,
        );
        if (u > 1e-4) {
          if (u > bestUplift) {
            bestUplift = u + bestUplift * 0.08;
          } else {
            bestUplift += u * 0.08;
          }
          if (isHighAlpine) {
            const ratio = clamp01(u / Math.max(0.08, spine.peakHeight));
            if (ratio > bestHighRatio) bestHighRatio = ratio;
          }
        }
      }

      if (bestUplift <= 1e-4) continue;
      // Gently taper off if right beside an explicit sea anchor
      const coastalFactor = seaSuppression[i] > 0.15 ? clamp01(1 - (seaSuppression[i] - 0.15) / 0.57) : 1;
      const effUplift = bestUplift * coastalFactor;
      if (effUplift <= 1e-4) continue;

      const cur = targetElev[i];
      // Lift cordillera crests cleanly above local snowline (2400..4200m) while preserving foothill valleys
      const lifted = isHillGroup
        ? Math.max(seaLevel + 0.02 + effUplift, baseFloor + effUplift * 0.55)
        : Math.max(seaLevel + 0.04 + effUplift * 1.16, baseFloor + effUplift * 0.94);
      targetElev[i] = clamp01(Math.max(cur, lifted));
      touched[i] = 1;

      if (bestHighRatio > mountainDominance[i]) {
        mountainDominance[i] = bestHighRatio;
      }
    }
  };

  applyOrogenicCordilleraSpines(
    anchors.filter((a) => a.kind === 'mountain' || a.kind === 'peak'),
    false,
  );
  applyOrogenicCordilleraSpines(
    anchors.filter((a) => a.kind === 'hill'),
    true,
  );
  applyNonOrogenicAnchorGroup(anchors.filter((a) => a.kind === 'basin' || a.kind === 'valley'));

  // Gently keep explicit desert/wetland/tundra/plains/farmland/basin zones at realistic lowland relief (~100–450m)
  // unless an explicit cordillera spine strongly dominates right on top of the cell.
  const lowReliefCapMin = metersToNormalizedElevation(180, seaLevel);
  const lowReliefCapMax = metersToNormalizedElevation(430, seaLevel);
  for (let i = 0; i < n; i += 1) {
    const supp = lowReliefSuppression[i];
    if (supp < 0.25 || targetElev[i] < seaLevel) continue;
    if (mountainDominance[i] > 0.42) continue;
    const capElev = lowReliefCapMax - (lowReliefCapMax - lowReliefCapMin) * clamp01(supp * 0.55);
    if (targetElev[i] > capElev) {
      const reliefWeight = 1 - clamp01((targetElev[i] - lowReliefCapMax) * 4.5);
      const blend = clamp01((supp - 0.2) * 0.56) * (1 - mountainDominance[i]) * reliefWeight;
      targetElev[i] = clamp01(targetElev[i] + (capElev - targetElev[i]) * blend);
      touched[i] = 1;
    }
  }

  // Commit sculpted elevation overrides and sync `targetElev` to exact 4-decimal committed values
  if (input.baseLandFill || anchors.length || inputBiomeZones.length) {
    formBasinsAndBays(mesh, targetElev, seaLevel, sites, anchors, scale, Boolean(input.baseLandFill));
  }

  const regionalClimate = input.reconstruction
    ? fitTerrain(nextDoc, mesh, targetElev, input.reconstruction) : undefined;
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

  // 7. Apply biome zones STRICTLY onto land cells while enforcing physical snowline coupling!
  const biomeZones = input.biomeZones ?? [];
  const biomeTouched = new Uint8Array(n);
  const invWorldH = 1 / Math.max(1, height);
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

      const cellNy = clamp01(cy * invWorldH);
      const cellMeters = normalizedElevationToMeters(targetElev[i], seaLevel);
      const snowlineM = computePhysicalSnowlineMeters(cellNy);

      let resolvedBiome: BiomeId = zone.biome;
      if (cellMeters >= snowlineM) {
        // High-peak snow invariant: alpine peaks above local snowline MUST remain 'snow' even over biomeZones
        resolvedBiome = 'snow';
      } else if (zone.biome === 'snow' && cellNy >= 0.14) {
        // Zero mid/south lowland snow invariant: never stamp flat 'snow' below local snowline!
        if (cellMeters >= Math.max(1250, snowlineM * 0.62)) {
          resolvedBiome = 'mountain';
        } else if (cellNy < 0.34) {
          resolvedBiome = 'tundra';
        } else if (cellMeters >= 600) {
          resolvedBiome = 'taiga';
        } else {
          continue; // Keep natural climate biome on warm lowlands < 600m
        }
      }

      const key = String(i);
      const prev = nextDoc.overrides.cells[key];
      nextDoc.overrides.cells[key] = prev
        ? { ...prev, biome: resolvedBiome }
        : { biome: resolvedBiome };
      if (touched[i] === 0 && biomeTouched[i] === 0) {
        biomeTouched[i] = 1;
        modifiedCells += 1;
      }
    }
  }

  // 7B. Final Physical Snowline Reconciliation Pass over all sculpted land cells:
  // Guarantees 100% of land cells above local snowlineMeters(ny) (incl. >3200m peaks) are 'snow',
  // and 0% of mid/south lowland cells (ny >= 0.22, < 600m) carry 'snow'.
  for (let i = 0; i < n; i += 1) {
    if (targetElev[i] < seaLevel) continue;
    const cellNy = clamp01(mesh.points[i * 2 + 1] * invWorldH);
    const cellMeters = normalizedElevationToMeters(targetElev[i], seaLevel);
    const snowlineM = computePhysicalSnowlineMeters(cellNy);
    const key = String(i);
    const prev = nextDoc.overrides.cells[key];

    if (cellMeters >= snowlineM) {
      if (prev?.biome !== 'snow') {
        nextDoc.overrides.cells[key] = prev ? { ...prev, biome: 'snow' } : { biome: 'snow' };
        if (touched[i] === 0 && biomeTouched[i] === 0) {
          biomeTouched[i] = 1;
          modifiedCells += 1;
        }
      }
    } else if (prev?.biome === 'snow' && cellNy >= 0.14) {
      const nextOv: CellOverride = { ...prev };
      if (cellMeters >= Math.max(1250, snowlineM * 0.62)) {
        nextOv.biome = 'mountain';
      } else {
        delete nextOv.biome;
      }
      nextDoc.overrides.cells[key] = nextOv;
    }
  }

  regionalClimate?.forEach((biome, id) => {
    nextDoc.overrides.cells[id] = {
      ...nextDoc.overrides.cells[id], biome, ...(biome === 'snow' ? { regionalIce: true } : {}),
    };
  });

  // 8. Merge custom rivers & lakes into doc.extensions['wms.geography'] and mark hasSculptedTerrain
  const existingGeo = extractCustomGeographyFromDoc(nextDoc);
  const mergedRivers: CustomRiverEntity[] = existingGeo?.rivers
    ? deepClone(existingGeo.rivers)
    : [];
  let mergedLakes: CustomLakeEntity[] = existingGeo?.lakes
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

  // 8a. Run exact vector polygon boolean Union + organic smoothing (>= 36 vertices)
  //     on all overlapping, touching, or nearby custom lakes and level their Voronoi basin cells
  //     so Priority-Flood hydrology naturally drains surrounding slopes into the lake shoreline!
  if (mergedLakes.length > 0) {
    mergedLakes = mergeAndSmoothCustomLakeEntities(mergedLakes, width, height, 5);

    for (let lkIdx = 0; lkIdx < mergedLakes.length; lkIdx += 1) {
      const lakePoly = mergedLakes[lkIdx].polygon;
      const bb = computeBBox(lakePoly);
      const coveredCells: number[] = [];
      for (let i = 0; i < n; i += 1) {
        if (targetElev[i] < seaLevel) continue;
        const cx = mesh.points[i * 2];
        const cy = mesh.points[i * 2 + 1];
        if (cx < bb[0] || cx > bb[2] || cy < bb[1] || cy > bb[3]) continue;
        if (pointInPolygon([cx, cy], lakePoly)) {
          coveredCells.push(i);
        }
      }
      if (coveredCells.length === 0) continue;

      const coveredSet = new Set<number>(coveredCells);
      let minRimElev = Infinity;
      for (let k = 0; k < coveredCells.length; k += 1) {
        const nbs = mesh.cellNeighbors[coveredCells[k]];
        for (let j = 0; j < nbs.length; j += 1) {
          const nb = nbs[j];
          if (!coveredSet.has(nb) && targetElev[nb] >= seaLevel && targetElev[nb] < minRimElev) {
            minRimElev = targetElev[nb];
          }
        }
      }
      if (!Number.isFinite(minRimElev)) continue;

      const lakeFloor =
        Math.floor(
          clamp01(Math.max(seaLevel + 0.0004, minRimElev - 0.0012)) * 10000,
        ) / 10000;
      for (let k = 0; k < coveredCells.length; k += 1) {
        const cid = coveredCells[k];
        if (targetElev[cid] > lakeFloor) {
          targetElev[cid] = lakeFloor;
          const key = String(cid);
          const prev = nextDoc.overrides.cells[key];
          const nextOv: CellOverride = prev
            ? { ...prev, elevation: lakeFloor }
            : { elevation: lakeFloor };
          delete nextOv.elevationDelta;
          nextDoc.overrides.cells[key] = nextOv;
          if (touched[cid] === 0) {
            touched[cid] = 1;
            modifiedCells += 1;
          }
        }
      }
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
