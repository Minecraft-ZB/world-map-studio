/**
 * World Map Studio — 6-Stage Pure Procedural Generation Pipeline & Dirty-Stage Cache
 *
 * Pure TypeScript, zero DOM / React dependencies, 100% deterministic.
 *
 * Pipeline stages (DAG with domain-separated PRNG forks & LRU stage caching):
 *   Stage 1 · Mesh        (depends on: seed, width, height, cellCount)
 *   Stage 2 · Topography  (depends on: Stage 1, template, seaLevel, roughness, cell elevation overrides)
 *   Stage 3 · Hydrology & Biomes (depends on: Stage 2, moisture, cell biome overrides)
 *   Stage 4 · Realms      (depends on: Stage 3, realmCount, realmCells overrides, doc.layers.realms)
 *   Stage 5 · Civilization (generateDocument only: settlements, terrain-weighted A* routes, regions)
 *   Stage 6 · Labels & RenderScene (immutable RenderScene with monotonically increasing revision)
 *
 * Domain Separation Guarantee:
 *   Changing `realmCount` or `settlementDensity` NEVER alters Stages 1-3 (mesh, coastlines, lakes, rivers, biomes).
 */

import type { BoundaryAnchor } from '../schema/atlas';
import type {
  BathymetryContourLevel,
  BathymetryZone,
  FeatureSymbolKind,
  MeshData,
  RenderScene,
  RenderedBathymetry,
  RenderedBiomeCell,
  RenderedCoastline,
  RenderedFeatureSymbol,
  RenderedLabel,
  RenderedProvince,
  RenderedRealm,
  RenderedRiver,
  StreetLayoutScene,
} from '../schema/engine-contract';
import {
  ALL_ROAD_DENSITY_TIERS,
  CURRENT_SCHEMA_VERSION,
  DOCUMENT_FORMAT,
  createDefaultCoordinateSystem,
  createDefaultGeneratorParams,
  createDefaultLayerVisibility,
  createEmptyOverrides,
  type BiomeId,
  type CellOverride,
  type GeneratorParams,
  type MapDocumentV1,
  type ProvinceEntity,
  type RealmEntity,
  type RealmGeometry,
  type RealmType,
  type RegionEntity,
  type RegionKind,
  type RoadDensityTier,
  type RouteEntity,
  type SettlementEntity,
  type SettlementKind,
  type ThemeId,
  type Vec2,
} from '../schema/types';
import {
  assembleMultiPolygon,
  chaikinSmoothClosed,
  chaikinSmoothOpen,
  clamp,
  clamp01,
  computeBBox,
  dist,
  distSq,
  extractBoundaryRings,
  pointInPolygonWithHoles,
  pointToSegmentDistance,
  polygonArea,
  polygonCentroid,
  stripClosingDuplicate,
  vertexKey,
} from './geometry';
import { MinHeap } from './heap';
import { buildMesh } from './mesh';
import {
  generateRealmName,
  generateRegionName,
  generateRiverName,
  generateRouteName,
  generateSettlementName,
  generateWorldTitle,
} from './names';
import {
  createElevationField,
  createSimplex2D,
  fbm2D,
  normalizeContinentTemplate,
} from './noise';
import {
  computePortSeaLanePlan,
  computeRoadLoopQuota,
  findTerrainPath,
  segmentsStrictlyIntersect,
  type PathfindingTerrain,
} from './pathfinding';
import { normalizeMultiPolygonWinding } from './polygonBoolean';
import { createPrng, cyrb128 } from './prng';
import {
  REALM_COLOR_PALETTE,
  darkenHexColor,
  deepClone,
  deriveProvinceColors,
} from './utils';

/* -------------------------------------------------------------------------- */
/* Internal Stage Data Structures & LRU Cache                                 */
/* -------------------------------------------------------------------------- */

const DEFAULT_TIMESTAMP = '2026-01-01T00:00:00Z';
const MAX_CACHE_ENTRIES = 6;

export const BATHYMETRY_ZONE_THRESHOLDS: readonly number[] = [
  0.14,
  0.34,
  0.58,
  0.82,
];
const BATHYMETRY_CONTOUR_DEPTHS: readonly number[] = [180, 600, 2800, 5500];

/**
 * Classifies a normalized marine depth in [0, 1] into one of five bathymetric zones
 * and maps it continuously to an estimated physical water depth in meters (10..9600m).
 */
export function classifyBathymetry(
  waterDepthNormalized: number,
): { zone: BathymetryZone; depthMeters: number } {
  const d = clamp01(waterDepthNormalized);
  if (d < 0.14) {
    const t = d / 0.14;
    return { zone: 'shoal', depthMeters: Math.round(10 + t * (180 - 10)) };
  }
  if (d < 0.34) {
    const t = (d - 0.14) / (0.34 - 0.14);
    return { zone: 'shelf', depthMeters: Math.round(180 + t * (600 - 180)) };
  }
  if (d < 0.58) {
    const t = (d - 0.34) / (0.58 - 0.34);
    return { zone: 'slope', depthMeters: Math.round(600 + t * (2800 - 600)) };
  }
  if (d < 0.82) {
    const t = (d - 0.58) / (0.82 - 0.58);
    return { zone: 'basin', depthMeters: Math.round(2800 + t * (5500 - 2800)) };
  }
  const t = (d - 0.82) / (1 - 0.82);
  return { zone: 'trench', depthMeters: Math.round(5500 + t * (9600 - 5500)) };
}

function mixUint32(h: number): number {
  let x = h >>> 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x85ebca6b) >>> 0;
  x ^= x >>> 13;
  x = Math.imul(x, 0xc2b2ae35) >>> 0;
  x ^= x >>> 16;
  return x >>> 0;
}

function cellHashUint32(
  seedHashes: readonly [number, number, number, number],
  cellId: number,
  salt: number,
): number {
  const a = (seedHashes[0] ^ Math.imul(cellId + 1, 0x9e3779b1)) >>> 0;
  const b = (seedHashes[1] ^ Math.imul(salt + 1, 0x85ebca6b)) >>> 0;
  const c = (seedHashes[2] ^ Math.imul(cellId ^ salt, 0xc2b2ae35)) >>> 0;
  return mixUint32(a ^ Math.imul(b, 0x27d4eb2d) ^ c ^ seedHashes[3]);
}

function cellHashUnit(
  seedHashes: readonly [number, number, number, number],
  cellId: number,
  salt: number,
): number {
  return cellHashUint32(seedHashes, cellId, salt) / 4294967296;
}

class LruCache<K, V> {
  private readonly map = new Map<K, V>();
  private readonly maxEntries: number;

  constructor(maxEntries = MAX_CACHE_ENTRIES) {
    this.maxEntries = maxEntries;
  }

  get(key: K): V | undefined {
    const val = this.map.get(key);
    if (val !== undefined) {
      this.map.delete(key);
      this.map.set(key, val);
    }
    return val;
  }

  set(key: K, value: V): void {
    if (this.map.has(key)) {
      this.map.delete(key);
    } else if (this.map.size >= this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) {
        this.map.delete(oldest);
      }
    }
    this.map.set(key, value);
  }

  clear(): void {
    this.map.clear();
  }
}

export interface BuildRenderSceneOptions {
  /** Skip expensive Priority-Flood hydrology, river extraction, and contour passes for 60FPS drag preview. */
  skipHydrology?: boolean;
}

export interface HydrologyStageData {
  readonly mesh: MeshData;
  readonly seaLevel: number;
  readonly elevation: Float64Array;
  readonly filledElevation: Float64Array;
  readonly downhill: Int32Array;
  readonly flux: Float64Array;
  readonly isLand: Uint8Array;
  readonly isOcean: Uint8Array;
  readonly isLake: Uint8Array;
  readonly isShallow: Uint8Array;
  readonly temperature: Float64Array;
  readonly moisture: Float64Array;
  readonly biomes: readonly BiomeId[];
  readonly waterDepthNormalized: Float64Array;
  readonly waterDepthMeters: Int32Array;
  readonly bathymetryZones: readonly (BathymetryZone | undefined)[];
  readonly bathymetry: RenderedBathymetry;
  readonly landmasses: readonly RenderedCoastline[];
  readonly lakes: readonly RenderedCoastline[];
  readonly shallowWaterPolygons: readonly Vec2[][];
  readonly rivers: readonly RenderedRiver[];
  readonly featureSymbols: readonly RenderedFeatureSymbol[];
  readonly landCellCount: number;
}

interface ProceduralRealmStageData {
  /** Procedural realm index (-1 for unclaimed/water, 0..actualCount-1 for realm_i). */
  readonly cellRealmIdx: Int32Array;
  readonly capitalCells: Int32Array;
  readonly actualCount: number;
}

interface ResolvedRealmsCacheEntry {
  readonly cellRealmIds: readonly (string | null)[];
  readonly renderedRealms: readonly RenderedRealm[];
}

const meshCache = new LruCache<string, MeshData>(6);
const baseElevationCache = new LruCache<string, Float64Array>(6);
const hydroCache = new LruCache<string, HydrologyStageData>(6);
const proceduralRealmCache = new LruCache<string, ProceduralRealmStageData>(6);
const resolvedRealmCache = new LruCache<string, ResolvedRealmsCacheEntry>(6);

const geoRevisionCache = new LruCache<string, number>(64);
const politicalRevisionCache = new LruCache<string, number>(64);
const entityRevisionCache = new LruCache<string, number>(64);

let sceneRevisionCounter = 0;
let geoRevisionCounter = 0;
let politicalRevisionCounter = 0;
let entityRevisionCounter = 0;

function digestFingerprint(input: string): string {
  const [h0, h1, h2, h3] = cyrb128(input);
  return `${input.length}:${h0.toString(16)}_${h1.toString(16)}_${h2.toString(16)}_${h3.toString(16)}`;
}

function resolveStageRevision(
  cache: LruCache<string, number>,
  digest: string,
  increment: () => number,
): number {
  const existing = cache.get(digest);
  if (existing !== undefined) {
    return existing;
  }
  const next = increment();
  cache.set(digest, next);
  return next;
}

/**
 * Clears all internal stage caches (useful for cold-start benchmarks or memory cleanup).
 */
export function clearEngineCaches(): void {
  meshCache.clear();
  baseElevationCache.clear();
  hydroCache.clear();
  proceduralRealmCache.clear();
  resolvedRealmCache.clear();
  geoRevisionCache.clear();
  politicalRevisionCache.clear();
  entityRevisionCache.clear();
}

export const CUSTOM_GEOMETRY_EXTENSION_KEY = 'wms.customGeometry' as const;
export const FREE_CANVAS_EXTENSION_KEY = 'wms.freeCanvas' as const;
export const STREET_LAYOUT_EXTENSION_KEY = 'wms.streetLayout' as const;
export const STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY =
  'wms.streetLayoutsByLayer' as const;
export const CITY_BLUEPRINT_EXTENSION_KEY = 'wms.cityBlueprint' as const;

export function hasCustomRealmGeometry(realm: RealmEntity): boolean {
  const ext = realm.extensions?.[CUSTOM_GEOMETRY_EXTENSION_KEY];
  return Boolean(ext && ext.enabled === true);
}

export function hasFreeCanvasRealm(realm: RealmEntity): boolean {
  const ext = realm.extensions?.[FREE_CANVAS_EXTENSION_KEY];
  return Boolean(ext && ext.enabled === true);
}

/**
 * Converts a `RealmGeometry` (Polygon or MultiPolygon) into winding-normalized closed rings
 * `[polygonIdx][ringIdx][vertexIdx]` (outer CW, holes CCW), filtering degenerate rings.
 */
export function realmGeometryToPolygons(
  geometry: RealmGeometry | undefined,
): Vec2[][][] {
  if (!geometry) return [];
  const rawPolys =
    geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
  return normalizeMultiPolygonWinding(rawPolys);
}

export function polygonWithHolesNetArea(poly: readonly Vec2[][]): number {
  if (poly.length === 0) return 0;
  let net = polygonArea(poly[0]);
  for (let i = 1; i < poly.length; i += 1) {
    net -= polygonArea(poly[i]);
  }
  return Math.max(0, net);
}

function minDistanceToPolygonRings(point: Vec2, poly: readonly Vec2[][]): number {
  let minD = Infinity;
  for (let r = 0; r < poly.length; r += 1) {
    const ring = poly[r];
    const len = ring.length;
    if (len < 2) continue;
    for (let i = 0; i < len; i += 1) {
      const a = ring[i];
      const b = ring[(i + 1) % len];
      if (Math.abs(a[0] - b[0]) < 1e-9 && Math.abs(a[1] - b[1]) < 1e-9) continue;
      const d = pointToSegmentDistance(point, a, b);
      if (d < minD) minD = d;
    }
  }
  return minD;
}

/**
 * Finds a deterministic deep interior visual anchor point inside a polygon with optional holes
 * (approximate pole of inaccessibility via 2-stage grid search + scanline fallback for slivers).
 */
export function findPolygonInteriorPoint(
  poly: readonly Vec2[][],
  fallback: Vec2,
): Vec2 {
  const outer = poly[0];
  if (!outer || outer.length < 3) {
    return [fallback[0], fallback[1]];
  }

  const [minX, minY, maxX, maxY] = computeBBox(outer);
  const w = maxX - minX;
  const h = maxY - minY;
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 1e-6 || h <= 1e-6) {
    return [fallback[0], fallback[1]];
  }

  const best: { pt: Vec2 | null; dist: number } = { pt: null, dist: -1 };

  const consider = (pt: Vec2): void => {
    if (!Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) return;
    if (!pointInPolygonWithHoles(pt, poly)) return;
    const d = minDistanceToPolygonRings(pt, poly);
    if (d > best.dist) {
      best.dist = d;
      best.pt = [pt[0], pt[1]];
    }
  };

  const openOuter = stripClosingDuplicate(outer);
  const centroid = polygonCentroid(openOuter);
  consider(centroid);
  consider([(minX + maxX) * 0.5, (minY + maxY) * 0.5]);

  const coarseSteps = 9;
  const cellW = w / coarseSteps;
  const cellH = h / coarseSteps;
  for (let gy = 0; gy < coarseSteps; gy += 1) {
    const py = minY + (gy + 0.5) * cellH;
    for (let gx = 0; gx < coarseSteps; gx += 1) {
      consider([minX + (gx + 0.5) * cellW, py]);
    }
  }

  // Horizontal scanline fallback for very thin/sliver polygons
  if (!best.pt) {
    const scanCount = 7;
    for (let s = 1; s <= scanCount; s += 1) {
      const scanY = minY + (h * s) / (scanCount + 1);
      const xs: number[] = [];
      for (let i = 0; i < openOuter.length; i += 1) {
        const a = openOuter[i];
        const b = openOuter[(i + 1) % openOuter.length];
        if ((a[1] > scanY) !== (b[1] > scanY)) {
          const x = a[0] + ((scanY - a[1]) * (b[0] - a[0])) / (b[1] - a[1]);
          if (Number.isFinite(x)) xs.push(x);
        }
      }
      xs.sort((a, b) => a - b);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        consider([(xs[k] + xs[k + 1]) * 0.5, scanY]);
      }
    }
  }

  if (best.pt) {
    const [bx, by] = best.pt;
    const fineSteps = 5;
    const halfW = cellW * 0.6;
    const halfH = cellH * 0.6;
    for (let fy = 0; fy < fineSteps; fy += 1) {
      const ty = (fy / (fineSteps - 1)) * 2 - 1;
      for (let fx = 0; fx < fineSteps; fx += 1) {
        const tx = (fx / (fineSteps - 1)) * 2 - 1;
        consider([bx + tx * halfW, by + ty * halfH]);
      }
    }
    return best.pt;
  }

  if (Number.isFinite(centroid[0]) && Number.isFinite(centroid[1])) {
    return centroid;
  }
  return [fallback[0], fallback[1]];
}

/**
 * Picks the largest-area polygon block in a MultiPolygon and computes a guaranteed interior anchor.
 */
export function findMultiPolygonInteriorAnchor(
  polygons: readonly Vec2[][][],
  fallback: Vec2,
): Vec2 {
  if (polygons.length === 0) {
    return [fallback[0], fallback[1]];
  }
  let largestPoly = polygons[0];
  let largestArea = polygonWithHolesNetArea(largestPoly);
  for (let i = 1; i < polygons.length; i += 1) {
    const a = polygonWithHolesNetArea(polygons[i]);
    if (a > largestArea) {
      largestArea = a;
      largestPoly = polygons[i];
    }
  }
  return findPolygonInteriorPoint(largestPoly, fallback);
}

function fingerprintRealmState(
  realmCells: Record<string, string | null>,
  realms: readonly RealmEntity[],
): string {
  const rcKeys = Object.keys(realmCells);
  rcKeys.sort();
  let acc = `rc=${rcKeys.length}:`;
  for (let i = 0; i < rcKeys.length; i++) {
    const k = rcKeys[i];
    acc += `${k}=${realmCells[k] ?? ''};`;
  }
  acc += `|r=${realms.length}:`;
  for (let i = 0; i < realms.length; i++) {
    const r = realms[i];
    const isCustomGeom = hasCustomRealmGeometry(r);
    const isFreeCanvas = hasFreeCanvasRealm(r);
    const geomSig =
      (isCustomGeom || r.source === 'manual') && r.geometry
        ? JSON.stringify(r.geometry)
        : '';
    acc += `${r.id},${r.name},${r.type},${r.color},${r.borderColor ?? ''},${r.capitalId ?? ''},${r.locked ? '1' : '0'},${r.labelAnchor[0].toFixed(1)},${r.labelAnchor[1].toFixed(1)},${r.source},cg=${isCustomGeom ? '1' : '0'},fc=${isFreeCanvas ? '1' : '0'},${geomSig};`;
  }
  return acc;
}

function fingerprintProvinceState(
  provinces: readonly ProvinceEntity[] | undefined,
): string {
  if (!provinces || provinces.length === 0) return 'p=0';
  let acc = `p=${provinces.length}:`;
  for (let i = 0; i < provinces.length; i += 1) {
    const p = provinces[i];
    acc += `${p.id},${p.name},${p.realmId ?? ''},${p.color ?? ''},${p.capitalId ?? ''},${p.locked ? '1' : '0'},${p.labelAnchor[0].toFixed(1)},${p.labelAnchor[1].toFixed(1)},${JSON.stringify(p.polygons)};`;
  }
  return acc;
}

function fingerprintEntityLayers(doc: MapDocumentV1): string {
  const activeZId = doc.view.activeZLayerId ?? 'surface';
  const activeZ = doc.zLayers?.find((z) => z.id === activeZId) ?? null;
  return JSON.stringify({
    settlements: doc.layers.settlements,
    routes: doc.layers.routes,
    annotations: doc.layers.annotations,
    regions: doc.layers.regions,
    activeZLayer: activeZ
      ? {
          id: activeZ.id,
          settlements: activeZ.settlements ?? [],
          routes: activeZ.routes ?? [],
          annotations: activeZ.annotations ?? [],
        }
      : null,
    streetLayout: doc.extensions?.[STREET_LAYOUT_EXTENSION_KEY] ?? null,
    streetLayoutsByLayer:
      doc.extensions?.[STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY] ?? null,
  });
}

function fingerprintCellOverrides(cells: Record<string, CellOverride>): string {
  const keys = Object.keys(cells);
  if (keys.length === 0) return 'none';
  keys.sort();
  let acc = `${keys.length}:`;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const ov = cells[k];
    acc += `${k}=${ov.elevation ?? ''},${ov.elevationDelta ?? ''},${ov.biome ?? ''};`;
  }
  return acc;
}

/* -------------------------------------------------------------------------- */
/* Stage 1: Mesh (Cached)                                                     */
/* -------------------------------------------------------------------------- */

export function getOrBuildMesh(
  width: number,
  height: number,
  cellCount: number,
  seed: string,
): MeshData {
  const key = `${seed}|${width}|${height}|${Math.round(cellCount)}`;
  const cached = meshCache.get(key);
  if (cached) return cached;
  const mesh = buildMesh(width, height, cellCount, seed);
  meshCache.set(key, mesh);
  return mesh;
}

/* -------------------------------------------------------------------------- */
/* Stage 2 & 3: Topography, Coastlines, Priority-Flood Rivers & Biomes        */
/* -------------------------------------------------------------------------- */

function getOrBuildBaseElevation(
  mesh: MeshData,
  seed: string,
  template: GeneratorParams['template'],
  roughness: number,
): Float64Array {
  const safeTemplate = normalizeContinentTemplate(template);
  const key = `${seed}|${mesh.width}|${mesh.height}|${mesh.cellCount}|${safeTemplate}|${roughness.toFixed(4)}`;
  const cached = baseElevationCache.get(key);
  if (cached) return cached;

  const rng = createPrng(seed).fork('elevation');
  const field = createElevationField(rng, safeTemplate, roughness);
  const base = new Float64Array(mesh.cellCount);
  const invW = 1 / mesh.width;
  const invH = 1 / mesh.height;

  for (let i = 0; i < mesh.cellCount; i++) {
    const nx = mesh.points[i * 2] * invW;
    const ny = mesh.points[i * 2 + 1] * invH;
    base[i] = field.sample(nx, ny);
  }

  baseElevationCache.set(key, base);
  return base;
}

function classifyBiome(
  isLand: boolean,
  isLake: boolean,
  isShallow: boolean,
  elevation: number,
  seaLevel: number,
  temperature: number,
  moisture: number,
): BiomeId {
  if (isLake) return 'lake';
  if (!isLand) return isShallow ? 'shallow_sea' : 'ocean';

  const aboveSea =
    seaLevel < 0.99 ? (elevation - seaLevel) / (1 - seaLevel) : 0;

  if (aboveSea > 0.78 || (aboveSea > 0.64 && temperature < 0.25)) {
    return 'snow';
  }
  if (aboveSea > 0.56) {
    return 'mountain';
  }
  if (temperature < 0.19) {
    return moisture > 0.58 ? 'snow' : 'tundra';
  }
  if (temperature < 0.37) {
    return moisture > 0.36 ? 'taiga' : 'tundra';
  }
  if (temperature < 0.68) {
    if (moisture > 0.76 && aboveSea < 0.18) return 'wetland';
    if (moisture < 0.28) return 'desert';
    if (moisture < 0.5) return 'grassland';
    return 'temperate_forest';
  }
  // Warm / tropical
  if (moisture < 0.3) return 'desert';
  if (moisture > 0.8 && aboveSea < 0.15) return 'wetland';
  if (moisture < 0.56) return 'savanna';
  return 'tropical_forest';
}

export function getOrBuildHydrologyStage(
  doc: MapDocumentV1,
  options?: BuildRenderSceneOptions,
): HydrologyStageData {
  const skipHydrology = options?.skipHydrology === true;
  const { width, height } = doc.coordinateSystem;
  const { seed, params } = doc.generator;
  const safeTemplate = normalizeContinentTemplate(params.template);
  const mesh = getOrBuildMesh(width, height, params.cellCount, seed);
  const cellOvSig = fingerprintCellOverrides(doc.overrides.cells);
  const hydroKey = `${seed}|${width}|${height}|${mesh.cellCount}|${safeTemplate}|${params.roughness.toFixed(4)}|${params.seaLevel.toFixed(4)}|${params.moisture.toFixed(4)}|${cellOvSig}${skipHydrology ? '|fast' : ''}`;

  if (!skipHydrology) {
    const cached = hydroCache.get(hydroKey);
    if (cached) return cached;
  }

  const baseElevation = getOrBuildBaseElevation(
    mesh,
    seed,
    safeTemplate,
    params.roughness,
  );
  const n = mesh.cellCount;
  const seaLevel = clamp01(params.seaLevel);

  // Apply template floor guard (blank-ocean starts strictly underwater before sparse user edits)
  const elevation = new Float64Array(baseElevation);
  if (safeTemplate === 'blank-ocean') {
    const maxOceanBase = Math.max(0, seaLevel - 0.04);
    for (let i = 0; i < n; i++) {
      if (elevation[i] > maxOceanBase) {
        elevation[i] = maxOceanBase;
      }
    }
  }

  // Apply sparse cell elevation overrides
  const cellOverrides = doc.overrides.cells;
  for (const key of Object.keys(cellOverrides)) {
    const cid = Number(key);
    if (!Number.isInteger(cid) || cid < 0 || cid >= n) continue;
    const ov = cellOverrides[key];
    if (!ov) continue;
    let e = elevation[cid];
    if (ov.elevation !== undefined) {
      e = ov.elevation;
    }
    if (ov.elevationDelta !== undefined) {
      e += ov.elevationDelta;
    }
    elevation[cid] = clamp01(e);
  }

  // Classify water vs land: BFS from boundary water cells marks true Ocean;
  // enclosed water pockets become inland Lakes.
  const isWater = new Uint8Array(n);
  const isOcean = new Uint8Array(n);
  const isLake = new Uint8Array(n);
  const isLand = new Uint8Array(n);
  const queue = new Int32Array(n);
  let qHead = 0;
  let qTail = 0;

  for (let i = 0; i < n; i++) {
    // At seaLevel === 0 treat all cells as land; at seaLevel === 1 treat all as water
    const water = seaLevel >= 1 ? true : seaLevel <= 0 ? false : elevation[i] < seaLevel;
    if (water) {
      isWater[i] = 1;
      if (mesh.cellIsBoundary[i] === 1) {
        isOcean[i] = 1;
        queue[qTail++] = i;
      }
    } else {
      isLand[i] = 1;
    }
  }

  while (qHead < qTail) {
    const u = queue[qHead++];
    const nbs = mesh.cellNeighbors[u];
    for (let j = 0; j < nbs.length; j++) {
      const nb = nbs[j];
      if (isWater[nb] === 1 && isOcean[nb] === 0) {
        isOcean[nb] = 1;
        queue[qTail++] = nb;
      }
    }
  }

  let landCellCount = 0;
  for (let i = 0; i < n; i++) {
    if (isWater[i] === 1 && isOcean[i] === 0) {
      isLake[i] = 1;
    }
    if (isLand[i] === 1) {
      landCellCount++;
    }
  }

  // Continuous seafloor bathymetry depth & zone classification for marine cells
  const waterDepthNormalized = new Float64Array(n).fill(-1);
  const waterDepthMeters = new Int32Array(n).fill(-1);
  const bathymetryZones: Array<BathymetryZone | undefined> = new Array(n);
  const depthDenom = Math.max(seaLevel, 0.05);
  let maxDepthMeters = 0;

  for (let i = 0; i < n; i++) {
    if (isOcean[i] === 1) {
      const norm = clamp01((seaLevel - elevation[i]) / depthDenom);
      waterDepthNormalized[i] = norm;
      const classified = classifyBathymetry(norm);
      waterDepthMeters[i] = classified.depthMeters;
      bathymetryZones[i] = classified.zone;
      if (classified.depthMeters > maxDepthMeters) {
        maxDepthMeters = classified.depthMeters;
      }
    }
  }

  // Bathymetric contour segments across Voronoi shared edges between marine depth zones
  const contourBuckets: Array<Array<[Vec2, Vec2]>> = BATHYMETRY_ZONE_THRESHOLDS.map(
    () => [],
  );
  if (!skipHydrology) {
    const halfEdges = new Map<string, { cellId: number; a: Vec2; b: Vec2 }>();
    for (let i = 0; i < n; i++) {
      if (isOcean[i] === 0) continue;
      const poly = mesh.cellPolygons[i];
      const plen = poly.length;
      for (let k = 0; k < plen; k++) {
        const a = poly[k];
        const b = poly[(k + 1) % plen];
        const ka = vertexKey(a);
        const kb = vertexKey(b);
        if (ka === kb) continue;
        const revKey = `${kb}->${ka}`;
        const mate = halfEdges.get(revKey);
        if (mate !== undefined) {
          halfEdges.delete(revKey);
          const dA = waterDepthNormalized[i];
          const dB = waterDepthNormalized[mate.cellId];
          for (let tIdx = 0; tIdx < BATHYMETRY_ZONE_THRESHOLDS.length; tIdx++) {
            const thr = BATHYMETRY_ZONE_THRESHOLDS[tIdx];
            if ((dA < thr) !== (dB < thr)) {
              contourBuckets[tIdx].push([
                [a[0], a[1]],
                [b[0], b[1]],
              ]);
            }
          }
        } else {
          halfEdges.set(`${ka}->${kb}`, { cellId: i, a, b });
        }
      }
    }
  }

  const contourSegments: BathymetryContourLevel[] = BATHYMETRY_ZONE_THRESHOLDS.map(
    (level, idx) => ({
      level,
      depthMeters: BATHYMETRY_CONTOUR_DEPTHS[idx],
      segments: contourBuckets[idx],
    }),
  );
  const bathymetry: RenderedBathymetry = {
    maxDepthMeters,
    zoneThresholds: [...BATHYMETRY_ZONE_THRESHOLDS],
    contourSegments,
  };

  // Shallow sea detection: ocean cells within 2 hops of land (or high seafloor)
  const isShallow = new Uint8Array(n);
  const waterDistFromLand = new Int32Array(n).fill(999);
  qHead = 0;
  qTail = 0;
  for (let i = 0; i < n; i++) {
    if (isLand[i] === 1) {
      waterDistFromLand[i] = 0;
      queue[qTail++] = i;
    }
  }
  while (qHead < qTail) {
    const u = queue[qHead++];
    const d = waterDistFromLand[u];
    if (d >= 2) continue;
    const nbs = mesh.cellNeighbors[u];
    for (let j = 0; j < nbs.length; j++) {
      const nb = nbs[j];
      if (isOcean[nb] === 1 && waterDistFromLand[nb] > d + 1) {
        waterDistFromLand[nb] = d + 1;
        isShallow[nb] = 1;
        queue[qTail++] = nb;
      }
    }
  }
  for (let i = 0; i < n; i++) {
    if (isOcean[i] === 1 && seaLevel > 0.1 && elevation[i] >= seaLevel - 0.065) {
      isShallow[i] = 1;
    }
  }

  // Extract smooth closed coastlines: landmasses, lakes, and coastal shallow shelf
  const smoothPasses = skipHydrology ? 1 : 2;
  const landOrLakeIds: number[] = [];
  const lakeIds: number[] = [];
  const shelfIds: number[] = [];
  for (let i = 0; i < n; i++) {
    if (isLand[i] === 1 || isLake[i] === 1) {
      landOrLakeIds.push(i);
      if (!skipHydrology) shelfIds.push(i);
    } else if (!skipHydrology && isShallow[i] === 1) {
      shelfIds.push(i);
    }
    if (isLake[i] === 1) {
      lakeIds.push(i);
    }
  }

  const rawLandBoundary = extractBoundaryRings(landOrLakeIds, mesh.cellPolygons);
  const smoothedLandRings = rawLandBoundary.outerRings
    .map((ring) => chaikinSmoothClosed(ring, smoothPasses, width, height))
    .filter((ring) => ring.length >= 4)
    .map((ring) => ({
      ring,
      area: polygonArea(ring),
      bbox: computeBBox(ring),
    }))
    .filter((item) => item.area > 12)
    .sort((a, b) => b.area - a.area);

  const largestLandArea = smoothedLandRings[0]?.area ?? 0;
  const landmasses: RenderedCoastline[] = smoothedLandRings.map((item, idx) => ({
    id: `landmass_${idx}`,
    points: item.ring,
    isLake: false,
    isIsland: idx > 0 && item.area < largestLandArea * 0.25,
    area: item.area,
    bbox: item.bbox,
  }));

  const rawLakeBoundary = extractBoundaryRings(lakeIds, mesh.cellPolygons);
  const lakes: RenderedCoastline[] = rawLakeBoundary.outerRings
    .map((ring) => chaikinSmoothClosed(ring, smoothPasses, width, height))
    .filter((ring) => ring.length >= 4)
    .map((ring) => ({
      ring,
      area: polygonArea(ring),
      bbox: computeBBox(ring),
    }))
    .filter((item) => item.area > 8)
    .sort((a, b) => b.area - a.area)
    .map((item, idx) => ({
      id: `lake_${idx}`,
      points: item.ring,
      isLake: true,
      isIsland: false,
      area: item.area,
      bbox: item.bbox,
    }));

  const shallowWaterPolygons: Vec2[][] = skipHydrology
    ? []
    : extractBoundaryRings(shelfIds, mesh.cellPolygons)
        .outerRings.map((ring) => chaikinSmoothClosed(ring, 2, width, height))
        .filter((ring) => ring.length >= 4 && polygonArea(ring) > 20);

  const filledElevation = new Float64Array(n);
  const downhill = new Int32Array(n).fill(-1);
  const flux = new Float64Array(n);
  const temperature = new Float64Array(n);
  const moisture = new Float64Array(n);
  const globalMoisture = clamp01(params.moisture);
  let rivers: RenderedRiver[] = [];

  if (skipHydrology) {
    // Lightweight drag-preview path: skip Priority-Flood, climate fBm, and river tracing
    filledElevation.set(elevation);
    for (let i = 0; i < n; i++) {
      const ny = mesh.points[i * 2 + 1] / height;
      const lat = 1 - Math.abs(ny * 2 - 1);
      const aboveSea =
        isLand[i] === 1 && seaLevel < 0.99
          ? Math.max(0, (elevation[i] - seaLevel) / (1 - seaLevel))
          : 0;
      temperature[i] = clamp01(lat * 0.85 + 0.1 - aboveSea * 0.62);
      moisture[i] = clamp01(globalMoisture * 0.78 + 0.14 - aboveSea * 0.14);
    }
  } else {
    // Stage 3A: Priority-Flood depression filling (guarantees strictly downhill, cycle-free drainage)
    const visited = new Uint8Array(n);
    const heap = new MinHeap(n);

    for (let i = 0; i < n; i++) {
      if (isOcean[i] === 1 || isLake[i] === 1) {
        visited[i] = 1;
        filledElevation[i] = elevation[i];
        heap.push(i, elevation[i]);
      }
    }

    // Fallback for 100% land maps (seaLevel === 0): map boundary cells act as outlets
    if (heap.size === 0) {
      for (let i = 0; i < n; i++) {
        if (mesh.cellIsBoundary[i] === 1) {
          visited[i] = 1;
          filledElevation[i] = elevation[i];
          heap.push(i, elevation[i]);
        }
      }
    }

    const FILL_EPS = 1e-4;
    while (heap.size > 0) {
      const u = heap.pop();
      const uElev = filledElevation[u];
      const nbs = mesh.cellNeighbors[u];
      for (let j = 0; j < nbs.length; j++) {
        const v = nbs[j];
        if (visited[v] === 0) {
          visited[v] = 1;
          const vElev = Math.max(elevation[v], uElev + FILL_EPS);
          filledElevation[v] = vElev;
          downhill[v] = u;
          heap.push(v, vElev);
        }
      }
    }

    // Refine downhill pointer to steepest strictly-lower neighbor (preserves strict DAG monotonicity)
    for (let i = 0; i < n; i++) {
      if (isLand[i] === 0) continue;
      const myElev = filledElevation[i];
      const nbs = mesh.cellNeighbors[i];
      let bestNb = downhill[i];
      let bestSlope = -1;
      const ix = mesh.points[i * 2];
      const iy = mesh.points[i * 2 + 1];
      for (let j = 0; j < nbs.length; j++) {
        const nb = nbs[j];
        const drop = myElev - filledElevation[nb];
        if (drop > 0) {
          const d = Math.hypot(mesh.points[nb * 2] - ix, mesh.points[nb * 2 + 1] - iy);
          const slope = drop / Math.max(1e-3, d);
          if (slope > bestSlope) {
            bestSlope = slope;
            bestNb = nb;
          }
        }
      }
      downhill[i] = bestNb;
    }

    // Distance from water (ocean or lake) for climate moisture diffusion
    const distFromWater = new Int32Array(n).fill(999);
    qHead = 0;
    qTail = 0;
    for (let i = 0; i < n; i++) {
      if (isOcean[i] === 1 || isLake[i] === 1) {
        distFromWater[i] = 0;
        queue[qTail++] = i;
      }
    }
    while (qHead < qTail) {
      const u = queue[qHead++];
      const d = distFromWater[u];
      if (d >= 18) continue;
      const nbs = mesh.cellNeighbors[u];
      for (let j = 0; j < nbs.length; j++) {
        const nb = nbs[j];
        if (distFromWater[nb] > d + 1) {
          distFromWater[nb] = d + 1;
          queue[qTail++] = nb;
        }
      }
    }

    // Preliminary climate noise for precipitation & temperature
    const riverRng = createPrng(seed).fork('rivers');
    const climateNoise = createSimplex2D(riverRng.fork('climate'));
    const landIndices: number[] = [];

    for (let i = 0; i < n; i++) {
      const nx = mesh.points[i * 2] / width;
      const ny = mesh.points[i * 2 + 1] / height;
      const climNoise = fbm2D(climateNoise, nx * 2.4, ny * 1.8, { octaves: 3 });

      // Latitude gradient (poles cold, center warm) + altitude lapse rate
      const lat = 1 - Math.abs(ny * 2 - 1);
      const aboveSea =
        isLand[i] === 1 && seaLevel < 0.99
          ? Math.max(0, (elevation[i] - seaLevel) / (1 - seaLevel))
          : 0;
      temperature[i] = clamp01(lat * 0.85 + 0.1 + climNoise * 0.12 - aboveSea * 0.62);

      // Coastal moisture decay + climate variation
      const coastFactor = Math.exp(-distFromWater[i] * 0.15);
      moisture[i] = clamp01(
        globalMoisture * 0.68 + coastFactor * 0.34 + climNoise * 0.16 - aboveSea * 0.14,
      );

      if (isLand[i] === 1) {
        landIndices.push(i);
      }
    }

    // Flow accumulation in descending filledElevation order
    landIndices.sort((a, b) => filledElevation[b] - filledElevation[a]);
    for (let k = 0; k < landIndices.length; k++) {
      const cid = landIndices[k];
      flux[cid] += 0.45 + moisture[cid] * 0.9;
      const target = downhill[cid];
      if (target >= 0) {
        flux[target] += flux[cid];
      }
    }

    // Boost moisture slightly near major rivers
    for (let i = 0; i < n; i++) {
      if (isLand[i] === 1 && flux[i] > 6) {
        moisture[i] = clamp01(moisture[i] + Math.min(0.28, Math.log10(flux[i]) * 0.14));
      }
    }

    // Extract main river network (strictly monotonic, cycle-free)
    const riverFluxThreshold = Math.max(
      10,
      Math.min(48, landCellCount * (0.017 - globalMoisture * 0.007)),
    );
    const isRiverCell = new Uint8Array(n);
    const upstreamRiverCount = new Int32Array(n);

    for (let i = 0; i < n; i++) {
      if (isLand[i] === 1 && flux[i] >= riverFluxThreshold && downhill[i] >= 0) {
        isRiverCell[i] = 1;
        upstreamRiverCount[downhill[i]]++;
      }
    }

    // Order candidate river headwaters (river cells with 0 river-threshold tributaries)
    // Trace longest/highest-discharge stems first so major rivers claim the full trunk to sea
    const riverHeadwaters: number[] = [];
    for (let i = 0; i < n; i++) {
      if (isRiverCell[i] === 1 && upstreamRiverCount[i] === 0) {
        riverHeadwaters.push(i);
      }
    }

    // Pre-evaluate downstream mouth discharge for each headwater so trunks sort first
    const headwaterScore = new Float64Array(n);
    for (const hw of riverHeadwaters) {
      let curr = hw;
      let peak = flux[hw];
      let steps = 0;
      while (curr >= 0 && isLand[curr] === 1 && steps < n) {
        if (flux[curr] > peak) peak = flux[curr];
        curr = downhill[curr];
        steps++;
      }
      headwaterScore[hw] = peak * 10 + steps;
    }
    riverHeadwaters.sort((a, b) => headwaterScore[b] - headwaterScore[a]);

    const claimedByRiver = new Uint8Array(n);
    const riverNameRng = createPrng(seed).fork('names').fork('rivers');
    const usedRiverNames = new Set<string>();
    const rawRivers: Array<{
      points: Vec2[];
      widths: number[];
      flow: number;
    }> = [];

    for (const hw of riverHeadwaters) {
      if (rawRivers.length >= 26) break;
      const chain: number[] = [];
      const seen = new Set<number>();
      let curr = hw;
      let joinedExisting = false;

      while (curr >= 0 && !seen.has(curr)) {
        seen.add(curr);
        chain.push(curr);
        if (isLand[curr] === 0) {
          break; // Reached ocean or lake mouth!
        }
        if (claimedByRiver[curr] === 1) {
          joinedExisting = true;
          break;
        }
        curr = downhill[curr];
      }

      if (chain.length < (joinedExisting ? 4 : 4)) {
        continue;
      }

      for (let k = 0; k < chain.length - 1; k++) {
        claimedByRiver[chain[k]] = 1;
      }

      const rawPts: Vec2[] = chain.map((cid) => [mesh.points[cid * 2], mesh.points[cid * 2 + 1]]);
      const rawWidths: number[] = chain.map((cid, idx) => {
        const f = idx === chain.length - 1 && idx > 0 ? flux[chain[idx - 1]] : flux[cid];
        return Math.min(4.8, 0.9 + Math.sqrt(Math.max(1, f)) * 0.24);
      });

      const peakFlow = rawWidths.length > 0 ? flux[chain[Math.max(0, chain.length - 2)]] : 0;
      const smoothedPts = chaikinSmoothOpen(rawPts, 1, width, height);

      // Resample widths smoothly along the smoothed polyline
      const widths: number[] = new Array(smoothedPts.length);
      for (let k = 0; k < smoothedPts.length; k++) {
        const t = smoothedPts.length > 1 ? k / (smoothedPts.length - 1) : 0;
        const fIdx = t * (rawWidths.length - 1);
        const lo = Math.floor(fIdx);
        const hi = Math.min(rawWidths.length - 1, lo + 1);
        const frac = fIdx - lo;
        widths[k] = rawWidths[lo] * (1 - frac) + rawWidths[hi] * frac;
      }

      rawRivers.push({ points: smoothedPts, widths, flow: peakFlow });
    }

    rawRivers.sort((a, b) => b.flow - a.flow);
    rivers = rawRivers.map((r, idx) => ({
      id: `river_${idx}`,
      name: generateRiverName(riverNameRng, usedRiverNames),
      points: r.points,
      widths: r.widths,
      flow: r.flow,
    }));
  }

  // Compute biomes (applying explicit biome overrides last)
  const biomes: BiomeId[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const ov = cellOverrides[String(i)];
    if (ov?.biome !== undefined) {
      biomes[i] = ov.biome;
    } else {
      biomes[i] = classifyBiome(
        isLand[i] === 1,
        isLake[i] === 1,
        isShallow[i] === 1,
        elevation[i],
        seaLevel,
        temperature[i],
        moisture[i],
      );
    }
  }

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

  const stage: HydrologyStageData = {
    mesh,
    seaLevel,
    elevation,
    filledElevation,
    downhill,
    flux,
    isLand,
    isOcean,
    isLake,
    isShallow,
    temperature,
    moisture,
    biomes,
    waterDepthNormalized,
    waterDepthMeters,
    bathymetryZones,
    bathymetry,
    landmasses,
    lakes,
    shallowWaterPolygons,
    rivers,
    featureSymbols,
    landCellCount,
  };

  if (!skipHydrology) {
    hydroCache.set(hydroKey, stage);
  }
  return stage;
}

/* -------------------------------------------------------------------------- */
/* Stage 4: Multi-Source Dijkstra Realms & Watertight Border Stitching        */
/* -------------------------------------------------------------------------- */

function getOrBuildProceduralRealms(
  hydro: HydrologyStageData,
  seed: string,
  realmCount: number,
  cachePrefix: string,
): ProceduralRealmStageData {
  const safeCount = Math.max(0, Math.min(32, Math.round(realmCount)));
  const key = `${cachePrefix}|realms=${safeCount}`;
  const cached = proceduralRealmCache.get(key);
  if (cached) return cached;

  const { mesh, isLand, isShallow, elevation, biomes, flux, seaLevel } = hydro;
  const n = mesh.cellCount;
  const cellRealmIdx = new Int32Array(n).fill(-1);

  if (safeCount === 0 || hydro.landCellCount === 0) {
    const empty: ProceduralRealmStageData = {
      cellRealmIdx,
      capitalCells: new Int32Array(0),
      actualCount: 0,
    };
    proceduralRealmCache.set(key, empty);
    return empty;
  }

  const stateSeedHashes = cyrb128(`${seed}::states`);

  // Score candidate capital cells on habitable land (per-cell hash prevents stream shifts)
  const candidateScores: Array<{ cellId: number; score: number }> = [];
  for (let i = 0; i < n; i++) {
    if (isLand[i] === 0) continue;
    const b = biomes[i];
    const aboveSea =
      seaLevel < 0.99 ? Math.max(0, (elevation[i] - seaLevel) / (1 - seaLevel)) : 0;

    let score = 2.0;
    if (b === 'grassland' || b === 'temperate_forest') score += 3.2;
    else if (b === 'savanna' || b === 'taiga') score += 1.8;
    else if (b === 'tropical_forest') score += 1.2;
    else if (b === 'desert' || b === 'tundra') score -= 1.2;
    else if (b === 'mountain' || b === 'snow' || b === 'wetland') score -= 2.5;

    if (aboveSea < 0.35) score += 1.5;
    if (flux[i] > 10) score += 1.8;

    // Coastal access bonus
    const nbs = mesh.cellNeighbors[i];
    for (let j = 0; j < nbs.length; j++) {
      if (isLand[nbs[j]] === 0) {
        score += 1.2;
        break;
      }
    }

    score += cellHashUnit(stateSeedHashes, i, 1) * 1.4;
    candidateScores.push({ cellId: i, score });
  }

  candidateScores.sort((a, b) => b.score - a.score);

  // Furthest-point spaced capital selection
  const targetCount = Math.min(safeCount, candidateScores.length);
  const capitals: number[] = [];
  let minSep = Math.sqrt((mesh.width * mesh.height) / Math.max(1, targetCount)) * 0.42;

  for (let pass = 0; pass < 3 && capitals.length < targetCount; pass++) {
    const minSepSq = minSep * minSep;
    const poolLimit = Math.min(candidateScores.length, Math.max(200, targetCount * 45));
    for (let k = 0; k < poolLimit && capitals.length < targetCount; k++) {
      const cid = candidateScores[k].cellId;
      if (capitals.includes(cid)) continue;
      const pt: Vec2 = [mesh.points[cid * 2], mesh.points[cid * 2 + 1]];
      let farEnough = true;
      for (const cap of capitals) {
        const capPt: Vec2 = [mesh.points[cap * 2], mesh.points[cap * 2 + 1]];
        if (distSq(pt, capPt) < minSepSq) {
          farEnough = false;
          break;
        }
      }
      if (farEnough) {
        capitals.push(cid);
      }
    }
    minSep *= 0.55;
  }

  // Fallback fill if map land is tiny
  for (let k = 0; k < candidateScores.length && capitals.length < targetCount; k++) {
    const cid = candidateScores[k].cellId;
    if (!capitals.includes(cid)) {
      capitals.push(cid);
    }
  }

  const actualCount = capitals.length;
  const capitalCells = Int32Array.from(capitals);

  // Multi-source terrain-weighted Dijkstra expansion
  const bestCost = new Float64Array(n).fill(Infinity);
  const owner = new Int32Array(n).fill(-1);
  const expansionPower = new Float64Array(actualCount);
  const heap = new MinHeap(n);

  for (let r = 0; r < actualCount; r++) {
    const cap = capitals[r];
    expansionPower[r] = 0.84 + cellHashUnit(stateSeedHashes, r, 2) * (1.18 - 0.84);
    bestCost[cap] = 0;
    owner[cap] = r;
    heap.push(cap, 0);
  }

  while (heap.size > 0) {
    const u = heap.pop();
    const r = owner[u];
    const uCost = bestCost[u];
    const ux = mesh.points[u * 2];
    const uy = mesh.points[u * 2 + 1];
    const nbs = mesh.cellNeighbors[u];

    for (let j = 0; j < nbs.length; j++) {
      const nb = nbs[j];
      const stepDist = Math.hypot(mesh.points[nb * 2] - ux, mesh.points[nb * 2 + 1] - uy);
      let mult = 1.0;

      if (isLand[nb] === 0) {
        // Sea crossing is heavily penalized so realms prefer contiguous landmasses
        // but can still jump narrow straits in archipelago/shattered templates
        mult = isShallow[nb] === 1 ? 8.5 : 18.0;
      } else {
        const b = biomes[nb];
        const slope = Math.abs(elevation[nb] - elevation[u]);
        mult = 1.0 + slope * 7.5;
        if (b === 'mountain' || b === 'snow') mult += 3.6;
        else if (b === 'desert' || b === 'wetland' || b === 'tundra') mult += 1.4;
      }

      const nextCost = uCost + (stepDist * mult) / expansionPower[r];
      if (nextCost < bestCost[nb]) {
        bestCost[nb] = nextCost;
        owner[nb] = r;
        heap.push(nb, nextCost);
      }
    }
  }

  // Assign only land cells
  for (let i = 0; i < n; i++) {
    if (isLand[i] === 1) {
      cellRealmIdx[i] = owner[i];
    }
  }

  // Clean 1-cell isolated exclaves (if all land neighbors belong to a single different realm)
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < n; i++) {
      if (isLand[i] === 0) continue;
      const myRealm = cellRealmIdx[i];
      if (myRealm < 0) continue;
      const nbs = mesh.cellNeighbors[i];
      let sameCount = 0;
      let dominantOther = -1;
      let dominantCount = 0;
      const counts = new Map<number, number>();
      for (let j = 0; j < nbs.length; j++) {
        const nb = nbs[j];
        if (isLand[nb] === 0) continue;
        const nbR = cellRealmIdx[nb];
        if (nbR === myRealm) {
          sameCount++;
        } else if (nbR >= 0) {
          const c = (counts.get(nbR) ?? 0) + 1;
          counts.set(nbR, c);
          if (c > dominantCount) {
            dominantCount = c;
            dominantOther = nbR;
          }
        }
      }
      if (sameCount === 0 && dominantOther >= 0) {
        cellRealmIdx[i] = dominantOther;
      }
    }
  }

  const stage: ProceduralRealmStageData = {
    cellRealmIdx,
    capitalCells,
    actualCount,
  };
  proceduralRealmCache.set(key, stage);
  return stage;
}

/**
 * Finds the deepest interior cell of a realm (visual pole of inaccessibility)
 * via inward BFS from boundary cells so realm labels sit squarely inside core territory.
 */
function findInteriorAnchor(
  cellIds: readonly number[],
  cellSet: ReadonlySet<number>,
  mesh: MeshData,
  fallback: Vec2,
): Vec2 {
  if (cellIds.length === 0) return [fallback[0], fallback[1]];
  if (cellIds.length === 1) {
    const c = cellIds[0];
    return [mesh.points[c * 2], mesh.points[c * 2 + 1]];
  }

  // Find largest connected component so label sits in the mainland rather than a tiny exclave
  const visited = new Set<number>();
  let largestComp: number[] = [];

  for (const start of cellIds) {
    if (visited.has(start)) continue;
    const comp: number[] = [];
    const stack: number[] = [start];
    visited.add(start);
    while (stack.length > 0) {
      const u = stack.pop()!;
      comp.push(u);
      const nbs = mesh.cellNeighbors[u];
      for (let j = 0; j < nbs.length; j++) {
        const nb = nbs[j];
        if (cellSet.has(nb) && !visited.has(nb)) {
          visited.add(nb);
          stack.push(nb);
        }
      }
    }
    if (comp.length > largestComp.length) {
      largestComp = comp;
    }
  }

  if (largestComp.length === 0) return [fallback[0], fallback[1]];

  // Multi-source BFS inward from component boundary cells
  const compSet = new Set<number>(largestComp);
  const depth = new Map<number, number>();
  const bfs: number[] = [];

  for (const c of largestComp) {
    const nbs = mesh.cellNeighbors[c];
    let isEdge = mesh.cellIsBoundary[c] === 1;
    if (!isEdge) {
      for (let j = 0; j < nbs.length; j++) {
        if (!compSet.has(nbs[j])) {
          isEdge = true;
          break;
        }
      }
    }
    if (isEdge) {
      depth.set(c, 0);
      bfs.push(c);
    }
  }

  let head = 0;
  let deepestCell = largestComp[0];
  let maxDepth = -1;

  while (head < bfs.length) {
    const u = bfs[head++];
    const d = depth.get(u) ?? 0;
    if (d > maxDepth) {
      maxDepth = d;
      deepestCell = u;
    }
    const nbs = mesh.cellNeighbors[u];
    for (let j = 0; j < nbs.length; j++) {
      const nb = nbs[j];
      if (compSet.has(nb) && !depth.has(nb)) {
        depth.set(nb, d + 1);
        bfs.push(nb);
      }
    }
  }

  // Average the top deepest cells slightly for balanced centering
  let sx = 0;
  let sy = 0;
  let cnt = 0;
  for (const c of largestComp) {
    if ((depth.get(c) ?? 0) === maxDepth) {
      sx += mesh.points[c * 2];
      sy += mesh.points[c * 2 + 1];
      cnt++;
    }
  }

  if (cnt > 0) {
    const avg: Vec2 = [sx / cnt, sy / cnt];
    const nearest = mesh.findCell(avg[0], avg[1], deepestCell);
    if (nearest >= 0 && compSet.has(nearest)) {
      return avg;
    }
  }

  return [mesh.points[deepestCell * 2], mesh.points[deepestCell * 2 + 1]];
}

/**
 * Resolves per-cell owning realmId and stitches watertight smoothed realm polygons
 * and border segments, pinning all triple-junction vertices so neighboring borders
 * align with zero gaps or overlaps.
 */
function resolveRenderedRealms(
  doc: MapDocumentV1,
  hydro: HydrologyStageData,
  procRealms: ProceduralRealmStageData,
): {
  cellRealmIds: Array<string | null>;
  renderedRealms: RenderedRealm[];
} {
  const { mesh, isLand } = hydro;
  const { width, height } = mesh;
  const n = mesh.cellCount;

  const realmById = new Map<string, RealmEntity>();
  for (const realm of doc.layers.realms) {
    realmById.set(realm.id, realm);
  }

  const cellRealmIds: Array<string | null> = new Array(n).fill(null);

  if (doc.layers.realms.length === 0) {
    return { cellRealmIds, renderedRealms: [] };
  }

  // 1. Seed from procedural realm assignment (only if that realm still exists in doc.layers.realms)
  for (let i = 0; i < n; i++) {
    if (isLand[i] === 0) continue;
    const pIdx = procRealms.cellRealmIdx[i];
    if (pIdx >= 0) {
      const candidateId = `realm_${pIdx}`;
      if (realmById.has(candidateId)) {
        cellRealmIds[i] = candidateId;
      }
    }
  }

  // 2. Apply sparse realmCells overrides (explicit territory transfers / creations / removals)
  // In backdrop mode, landless maps, or realms flagged with `wms.freeCanvas`, allow painting across the full canvas.
  const allowAnyCanvasGlobal =
    Boolean(doc.view.backdrop) || hydro.landmasses.length === 0;
  const realmOverrides = doc.overrides.realmCells;
  for (const key of Object.keys(realmOverrides)) {
    const cid = Number(key);
    if (!Number.isInteger(cid) || cid < 0 || cid >= n) continue;
    const target = realmOverrides[key];
    if (target === null) {
      cellRealmIds[cid] = null;
      continue;
    }
    const targetRealm = realmById.get(target);
    if (!targetRealm) continue;
    const allowWaterForTarget =
      allowAnyCanvasGlobal || hasFreeCanvasRealm(targetRealm);
    if (isLand[cid] === 0 && !allowWaterForTarget) {
      cellRealmIds[cid] = null;
      continue;
    }
    cellRealmIds[cid] = target;
  }

  // Group cells by realmId
  const cellsByRealm = new Map<string, number[]>();
  for (const realm of doc.layers.realms) {
    cellsByRealm.set(realm.id, []);
  }
  for (let i = 0; i < n; i++) {
    const rid = cellRealmIds[i];
    if (rid !== null) {
      cellsByRealm.get(rid)?.push(i);
    }
  }

  // 3. Fallback for imported handcrafted realms that carry explicit geometry but 0 assigned cells
  // (skipped for exact custom-geometry realms and backdrop/landless canvases to preserve vector crispness)
  for (const realm of doc.layers.realms) {
    const list = cellsByRealm.get(realm.id);
    if (
      list &&
      list.length === 0 &&
      realm.geometry &&
      realm.source === 'manual' &&
      !hasCustomRealmGeometry(realm) &&
      !allowAnyCanvasGlobal
    ) {
      const polys =
        realm.geometry.type === 'Polygon'
          ? [realm.geometry.coordinates]
          : realm.geometry.coordinates;
      for (let i = 0; i < n; i++) {
        if (isLand[i] === 0 || cellRealmIds[i] !== null) continue;
        const pt: Vec2 = [mesh.points[i * 2], mesh.points[i * 2 + 1]];
        for (const poly of polys) {
          if (pointInPolygonWithHoles(pt, poly)) {
            cellRealmIds[i] = realm.id;
            list.push(i);
            break;
          }
        }
      }
    }
  }

  // 4. Identify triple-junction vertices across all realm/water/unclaimed labels
  // so pinned Chaikin smoothing makes shared realm borders fit identically.
  const vertexOwners = new Map<string, Set<string>>();
  for (let i = 0; i < n; i++) {
    const ownerTag =
      cellRealmIds[i] !== null
        ? cellRealmIds[i]!
        : isLand[i] === 0
          ? '__WATER__'
          : '__UNCLAIMED__';
    const poly = mesh.cellPolygons[i];
    for (let k = 0; k < poly.length; k++) {
      const vk = vertexKey(poly[k]);
      let set = vertexOwners.get(vk);
      if (!set) {
        set = new Set<string>();
        vertexOwners.set(vk, set);
      }
      set.add(ownerTag);
    }
  }

  const pinnedKeys = new Set<string>();
  for (const [vk, owners] of vertexOwners.entries()) {
    if (owners.size >= 3) {
      pinnedKeys.add(vk);
    }
  }

  // 5. Stitch smoothed MultiPolygons & borderSegments for each realm
  // Merges authoritative custom vector polygons (`wms.customGeometry` or cell-less `realm.geometry`)
  // with Voronoi brush-painted `overrides.realmCells` seamlessly.
  const renderedRealms: RenderedRealm[] = [];

  for (const realm of doc.layers.realms) {
    const cellIds = cellsByRealm.get(realm.id) ?? [];
    const borderColor = realm.borderColor ?? darkenHexColor(realm.color, 0.65);
    const useCustomGeometry =
      hasCustomRealmGeometry(realm) ||
      (cellIds.length === 0 &&
        realm.geometry !== undefined &&
        realm.source !== 'generated');

    const customPolygons = useCustomGeometry
      ? realmGeometryToPolygons(realm.geometry)
      : [];
    const customBorders: Vec2[][] = [];
    let customArea = 0;
    for (const poly of customPolygons) {
      customArea += polygonWithHolesNetArea(poly);
      for (const ring of poly) {
        customBorders.push(ring);
      }
    }

    let cellPolygons: Vec2[][][] = [];
    const cellBorders: Vec2[][] = [];
    let cellArea = 0;

    if (cellIds.length > 0) {
      const raw = extractBoundaryRings(cellIds, mesh.cellPolygons);
      const smoothedOuters = raw.outerRings
        .map((ring) => chaikinSmoothClosed(ring, 1, width, height, pinnedKeys))
        .filter((ring) => ring.length >= 4 && polygonArea(ring) > 4);

      const smoothedHoles = raw.holeRings
        .map((ring) => chaikinSmoothClosed(ring, 1, width, height, pinnedKeys))
        .filter((ring) => ring.length >= 4 && polygonArea(ring) > 4);

      cellPolygons = normalizeMultiPolygonWinding(
        assembleMultiPolygon(smoothedOuters, smoothedHoles),
      );
      for (const poly of cellPolygons) {
        for (let rIdx = 0; rIdx < poly.length; rIdx++) {
          const ring = poly[rIdx];
          const a = polygonArea(ring);
          cellArea += rIdx === 0 ? a : -a;
          cellBorders.push(ring);
        }
      }
      cellArea = Math.max(0, cellArea);
    }

    const polygons: Vec2[][][] = normalizeMultiPolygonWinding([
      ...customPolygons,
      ...cellPolygons,
    ]);
    const borderSegments: Vec2[][] = [...customBorders, ...cellBorders];
    const totalArea = Math.max(0, customArea + cellArea);

    let labelAnchor: Vec2;
    if (realm.locked) {
      labelAnchor = [realm.labelAnchor[0], realm.labelAnchor[1]];
    } else if (customPolygons.length > 0 && customArea >= cellArea) {
      labelAnchor = findMultiPolygonInteriorAnchor(customPolygons, realm.labelAnchor);
    } else if (cellIds.length > 0) {
      const cellSet = new Set<number>(cellIds);
      labelAnchor = findInteriorAnchor(cellIds, cellSet, mesh, realm.labelAnchor);
    } else {
      labelAnchor = [realm.labelAnchor[0], realm.labelAnchor[1]];
    }

    renderedRealms.push({
      id: realm.id,
      name: realm.name,
      type: realm.type,
      color: realm.color,
      borderColor,
      capitalId: realm.capitalId ?? null,
      labelAnchor,
      polygons,
      borderSegments,
      area: totalArea,
      cellIds,
      source: realm.source,
    });
  }

  return { cellRealmIds, renderedRealms };
}

/**
 * Converts `RenderedRealm.polygons` into a valid, winding-normalized Zod/GeoJSON `RealmGeometry`.
 */
export function polygonsToRealmGeometry(
  polygons: Vec2[][][],
): RealmGeometry | undefined {
  const validPolys = normalizeMultiPolygonWinding(polygons);

  if (validPolys.length === 0) {
    return undefined;
  }
  if (validPolys.length === 1) {
    return {
      type: 'Polygon',
      coordinates: validPolys[0],
    };
  }
  return {
    type: 'MultiPolygon',
    coordinates: validPolys,
  };
}

/**
 * Synchronizes materialized realm geometry & labelAnchor from a built `RenderScene`
 * onto a mutable clone of `doc.layers.realms` so external consumers get up-to-date polygons.
 */
export function syncMaterializedRealmsToDocument(
  doc: MapDocumentV1,
  scene: RenderScene,
): void {
  const renderedMap = new Map<string, RenderedRealm>();
  for (const rr of scene.realms) {
    renderedMap.set(rr.id, rr);
  }

  doc.layers.realms = doc.layers.realms.map((realm) => {
    const rr = renderedMap.get(realm.id);
    if (!rr) return realm;
    const next: RealmEntity = {
      ...realm,
      borderColor: realm.borderColor ?? rr.borderColor,
      labelAnchor: realm.locked ? realm.labelAnchor : [rr.labelAnchor[0], rr.labelAnchor[1]],
    };
    // Keep authoritative custom vector geometry intact so brush cell merges never duplicate it
    if (hasCustomRealmGeometry(realm)) {
      return next;
    }
    const geometry = polygonsToRealmGeometry(rr.polygons);
    if (geometry) {
      next.geometry = geometry;
    } else {
      delete next.geometry;
    }
    return next;
  });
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
        isLand[c] === 1 && (biomes[c] === 'grassland' || biomes[c] === 'savanna'),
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

function generateProceduralCivilization(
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
    const scored: Array<{ cellId: number; score: number; coastal: boolean; border: boolean }> = [];
    for (let i = 0; i < n; i++) {
      if (isLand[i] === 0 || usedCells.has(i)) continue;
      const b = biomes[i];
      const aboveSea =
        seaLevel < 0.99 ? Math.max(0, (elevation[i] - seaLevel) / (1 - seaLevel)) : 0;
      const coastal = isCoastalCell(i);
      const border = isBorderCell(i);

      let score = 1.0;
      if (b === 'grassland' || b === 'temperate_forest') score += 2.6;
      else if (b === 'savanna' || b === 'taiga') score += 1.6;
      else if (b === 'tropical_forest') score += 1.0;
      else if (b === 'desert' || b === 'tundra') score -= 0.8;
      else if (b === 'mountain' || b === 'snow' || b === 'wetland') score -= 2.2;

      if (aboveSea < 0.32) score += 1.2;
      if (flux[i] > 8) score += 2.1; // Rivers attract towns
      if (coastal) score += 2.0; // Natural harbors
      if (border) score += 0.6;
      score += townRng.range(0, 1.8);

      scored.push({ cellId: i, score, coastal, border });
    }

    scored.sort((a, b) => b.score - a.score);

    const totalExpected = settlements.length + extraTarget;
    let minSep = Math.sqrt((mesh.width * mesh.height) / Math.max(4, totalExpected * 2.2)) * 0.65;
    let placedExtra = 0;

    for (let pass = 0; pass < 3 && placedExtra < extraTarget; pass++) {
      const minSepSq = minSep * minSep;
      for (let k = 0; k < scored.length && placedExtra < extraTarget; k++) {
        const cand = scored[k];
        if (usedCells.has(cand.cellId)) continue;
        const pos: Vec2 = [mesh.points[cand.cellId * 2], mesh.points[cand.cellId * 2 + 1]];

        let tooClose = false;
        for (let s = 0; s < settlements.length; s++) {
          if (distSq(pos, settlements[s].position) < minSepSq) {
            tooClose = true;
            break;
          }
        }
        if (tooClose) continue;

        usedCells.add(cand.cellId);
        placedExtra++;

        const realmId = cellRealmIds[cand.cellId];
        const cultureIdx = realmId !== null ? (realmCultureMap.get(realmId) ?? 0) : townRng.nextInt(0, 5);
        const biome = biomes[cand.cellId];

        let kind: SettlementKind;
        let status: SettlementEntity['status'] = 'thriving';
        let importance = 3;
        let population = townRng.nextInt(3_500, 16_000);

        if (cand.coastal && townRng.chance(0.55)) {
          kind = 'port';
          importance = placedExtra <= Math.ceil(extraTarget * 0.35) ? 4 : 3;
          population = townRng.nextInt(12_000, 48_000);
        } else if (placedExtra <= Math.ceil(extraTarget * 0.25)) {
          kind = 'city';
          importance = 4;
          population = townRng.nextInt(22_000, 75_000);
        } else if (
          (cand.border || biome === 'mountain' || biome === 'tundra') &&
          townRng.chance(0.35)
        ) {
          kind = 'fortress';
          importance = 3;
          population = townRng.nextInt(2_000, 11_000);
        } else if (townRng.chance(0.08)) {
          kind = 'ruin';
          status = 'ruined';
          importance = 2;
          population = 0;
        } else if (placedExtra <= Math.ceil(extraTarget * 0.72)) {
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
      }
      minSep *= 0.65;
    }
  }

  // 3. Connect FULL non-ruin settlement network via Terrain-Weighted A* with Planar Crossing Guard
  const routes: RouteEntity[] = [];
  const roadDensity: RoadDensityTier = params.roadDensity ?? 'standard';
  const terrainForPath: PathfindingTerrain = {
    mesh,
    elevation,
    isLand,
    isLake: hydro.isLake,
    isShallow: hydro.isShallow,
    biomes,
    seaLevel,
  };

  const routePairs = new Set<string>();
  const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);

  // Label connected land components in O(V + E) so island settlements route via sea lanes cleanly
  const landComponentByCell = new Int32Array(n).fill(-1);
  const compQueue = new Int32Array(n);
  let compCounter = 0;
  for (let i = 0; i < n; i += 1) {
    if (isLand[i] === 0 || landComponentByCell[i] >= 0) continue;
    let qHead = 0;
    let qTail = 0;
    landComponentByCell[i] = compCounter;
    compQueue[qTail++] = i;
    while (qHead < qTail) {
      const u = compQueue[qHead++];
      const nbs = mesh.cellNeighbors[u];
      for (let j = 0; j < nbs.length; j += 1) {
        const nb = nbs[j];
        if (isLand[nb] === 1 && landComponentByCell[nb] < 0) {
          landComponentByCell[nb] = compCounter;
          compQueue[qTail++] = nb;
        }
      }
    }
    compCounter += 1;
  }

  // Include ALL non-ruin settlements (capitals, cities, towns, villages, fortresses, ports) — ZERO isolated towns!
  const activeNodes = settlements.filter((s) => s.status !== 'ruined');

  if (activeNodes.length >= 2) {
    const nodeLandComp: number[] = activeNodes.map((s) => {
      const cid = mesh.findCell(s.position[0], s.position[1]);
      return cid >= 0 ? landComponentByCell[cid] : -1;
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
        if (!sameLandmass) weightMult *= 1.52;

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
    const selectedLandSegments: Array<[Vec2, Vec2]> = [];

    for (let i = 0; i < allPairs.length; i += 1) {
      const edge = allPairs[i];
      if (dsuUnion(edge.u, edge.v)) {
        const pk = pairKey(activeNodes[edge.u].id, activeNodes[edge.v].id);
        selectedPairKeys.add(pk);
        mstEdges.push(edge);
        if (edge.sameLandmass) {
          selectedLandSegments.push([
            activeNodes[edge.u].position,
            activeNodes[edge.v].position,
          ]);
        }
      }
    }

    const crossesAnySelectedLand = (u: number, v: number): boolean => {
      const pu = activeNodes[u].position;
      const pv = activeNodes[v].position;
      for (let s = 0; s < selectedLandSegments.length; s += 1) {
        const [sa, sb] = selectedLandSegments[s];
        if (segmentsStrictlyIntersect(pu, pv, sa, sb)) {
          return true;
        }
      }
      return false;
    };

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

    // Promote flagship overland capital/city corridors to railways (1 in sparse, 2 in standard, 3 in dense)
    const targetRailways =
      roadDensity === 'dense' ? 3 : roadDensity === 'standard' ? 2 : 1;
    const railCandidates: Array<{ idx: number; score: number }> = [];
    for (let eIdx = 0; eIdx < mstEdges.length; eIdx += 1) {
      const edge = mstEdges[eIdx];
      if (!edge.sameLandmass) continue;
      const su = activeNodes[edge.u];
      const sv = activeNodes[edge.v];
      if (
        (su.kind === 'capital' || su.kind === 'city') &&
        (sv.kind === 'capital' || sv.kind === 'city')
      ) {
        const score = (su.importance + sv.importance) * 100 - Math.abs(edge.rawDist - 320);
        railCandidates.push({ idx: eIdx, score });
      }
    }
    railCandidates.sort((a, b) => b.score - a.score || a.idx - b.idx);
    const railwayEdgeIndices = new Set<number>(
      railCandidates.slice(0, targetRailways).map((c) => c.idx),
    );

    // Planar-clean Gabriel regional loops scaled by roadDensity (ZERO strict X-crossings!)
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

        selectedPairKeys.add(pk);
        selectedLandSegments.push([
          activeNodes[edge.u].position,
          activeNodes[edge.v].position,
        ]);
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

          selectedPairKeys.add(pk);
          selectedLandSegments.push([
            activeNodes[edge.u].position,
            activeNodes[edge.v].position,
          ]);
          loopEdges.push(edge);
        }
      }
    }

    // Materialize MST edges (guaranteed connected — sea lane or fallback across islands/straits)
    for (let eIdx = 0; eIdx < mstEdges.length; eIdx += 1) {
      const edge = mstEdges[eIdx];
      const from = activeNodes[edge.u];
      const to = activeNodes[edge.v];
      const key = pairKey(from.id, to.id);
      if (routePairs.has(key)) continue;

      if (!edge.sameLandmass) {
        let seaPath = findTerrainPath(
          terrainForPath,
          from.position,
          to.position,
          'sea_lane',
          { allowFallback: false },
        );
        if (!seaPath || seaPath.length < 2) {
          seaPath = findTerrainPath(
            terrainForPath,
            from.position,
            to.position,
            'sea_lane',
            { allowFallback: true },
          );
        }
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
        }
        continue;
      }

      const wantRail = railwayEdgeIndices.has(eIdx);
      let kind: RouteEntity['kind'] = wantRail ? 'railway' : 'road';
      let waypoints = findTerrainPath(
        terrainForPath,
        from.position,
        to.position,
        kind,
        { allowFallback: false },
      );

      if ((!waypoints || waypoints.length < 2) && wantRail) {
        kind = 'road';
        waypoints = findTerrainPath(
          terrainForPath,
          from.position,
          to.position,
          'road',
          { allowFallback: false },
        );
      }

      if (!waypoints || waypoints.length < 2) {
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

      if (!waypoints || waypoints.length < 2) {
        kind = 'road';
        waypoints = findTerrainPath(
          terrainForPath,
          from.position,
          to.position,
          'road',
          { allowFallback: true },
        );
      }

      if (waypoints && waypoints.length >= 2) {
        routePairs.add(key);
        routes.push({
          id: `route_${routes.length}`,
          name: generateRouteName(kind, from.name, to.name, routes.length + 1),
          kind,
          status: 'active',
          fromId: from.id,
          toId: to.id,
          waypoints,
          source: 'generated',
        });
      }
    }

    // Materialize planar-clean regional loops
    for (let i = 0; i < loopEdges.length; i += 1) {
      const edge = loopEdges[i];
      const from = activeNodes[edge.u];
      const to = activeNodes[edge.v];
      const key = pairKey(from.id, to.id);
      if (routePairs.has(key)) continue;

      const landPath = findTerrainPath(
        terrainForPath,
        from.position,
        to.position,
        'road',
        { allowFallback: false },
      );
      if (landPath && landPath.length >= 2) {
        routePairs.add(key);
        routes.push({
          id: `route_${routes.length}`,
          name: generateRouteName('road', from.name, to.name, routes.length + 1),
          kind: 'road',
          status: 'active',
          fromId: from.id,
          toId: to.id,
          waypoints: landPath,
          source: 'generated',
        });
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

/* -------------------------------------------------------------------------- */
/* Stage 6: Labels & Immutable RenderScene Assembly                           */
/* -------------------------------------------------------------------------- */

function resolveRenderedProvinces(
  doc: MapDocumentV1,
  renderedRealms: readonly RenderedRealm[],
): RenderedProvince[] {
  const rawProvinces = doc.layers.provinces;
  if (!rawProvinces || rawProvinces.length === 0) {
    return [];
  }

  const realmColorById = new Map<string, string>();
  for (const r of renderedRealms) {
    realmColorById.set(r.id, r.color);
  }
  for (const r of doc.layers.realms) {
    if (!realmColorById.has(r.id)) {
      realmColorById.set(r.id, r.color);
    }
  }

  const out: RenderedProvince[] = [];
  for (let i = 0; i < rawProvinces.length; i += 1) {
    const prov = rawProvinces[i];
    const polygons = normalizeMultiPolygonWinding(prov.polygons ?? []);
    let area = 0;
    for (let p = 0; p < polygons.length; p += 1) {
      area += polygonWithHolesNetArea(polygons[p]);
    }

    const parentColor = prov.realmId ? realmColorById.get(prov.realmId) : undefined;
    const { color, borderColor } = deriveProvinceColors(
      prov.color,
      parentColor,
      prov.id,
    );

    let labelAnchor: Vec2 = [prov.labelAnchor[0], prov.labelAnchor[1]];
    if (!prov.locked && polygons.length > 0) {
      const anchorInside = polygons.some((poly) =>
        pointInPolygonWithHoles(labelAnchor, poly),
      );
      if (!anchorInside) {
        labelAnchor = findMultiPolygonInteriorAnchor(polygons, labelAnchor);
      }
    }

    const rendered: RenderedProvince = {
      id: prov.id,
      name: prov.name,
      realmId: prov.realmId ?? null,
      color,
      borderColor,
      polygons,
      labelAnchor,
      area: Math.max(0, area),
      capitalId: prov.capitalId ?? null,
    };
    if (prov.notes !== undefined) rendered.notes = prov.notes;
    if (prov.locked !== undefined) rendered.locked = prov.locked;
    out.push(rendered);
  }

  return out;
}

function isValidStreetLayoutRecord(raw: unknown): raw is StreetLayoutScene {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return false;
  }
  const rec = raw as Record<string, unknown>;
  return (
    typeof rec.settlementKind === 'string' &&
    (rec.style === 'walled_city' ||
      rec.style === 'port_city' ||
      rec.style === 'rural_village') &&
    Array.isArray(rec.waterFeatures) &&
    Array.isArray(rec.streets) &&
    Array.isArray(rec.blocks)
  );
}

function normalizeExtractedStreetLayout(raw: StreetLayoutScene): StreetLayoutScene {
  const cloned = deepClone(raw);
  // Maintain Contract ① invariant: whenever `walls` has >= 1 ring, `wall` mirrors `walls[0]`.
  if (Array.isArray(cloned.walls)) {
    if (cloned.walls.length > 0 && !cloned.wall) {
      cloned.wall = deepClone(cloned.walls[0]);
    } else if (cloned.walls.length === 0 && cloned.wall) {
      delete cloned.wall;
    }
  }
  return cloned;
}

function extractStreetLayoutFromDoc(
  doc: MapDocumentV1,
): StreetLayoutScene | undefined {
  const raw = doc.extensions?.[STREET_LAYOUT_EXTENSION_KEY];
  if (!isValidStreetLayoutRecord(raw)) {
    return undefined;
  }
  return normalizeExtractedStreetLayout(raw);
}

function extractStreetLayoutsByLayerFromDoc(
  doc: MapDocumentV1,
): Record<string, StreetLayoutScene> | undefined {
  const raw = doc.extensions?.[STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const out: Record<string, StreetLayoutScene> = {};
  let count = 0;
  for (const [layerId, candidate] of Object.entries(raw)) {
    if (isValidStreetLayoutRecord(candidate)) {
      out[layerId] = normalizeExtractedStreetLayout(candidate);
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

function buildRenderedLabels(
  doc: MapDocumentV1,
  renderedRealms: readonly RenderedRealm[],
  renderedProvinces: readonly RenderedProvince[],
): RenderedLabel[] {
  const labels: RenderedLabel[] = [];

  // Realms (highest priority, scaled slightly by territory area)
  const maxArea = renderedRealms.reduce((m, r) => Math.max(m, r.area), 1);
  for (const realm of renderedRealms) {
    if (realm.polygons.length === 0 && realm.cellIds.length === 0) continue;
    const ratio = clamp01(realm.area / maxArea);
    labels.push({
      id: `label_realm_${realm.id}`,
      entityId: realm.id,
      layer: 'realms',
      text: realm.name,
      position: [realm.labelAnchor[0], realm.labelAnchor[1]],
      priority: Math.round(90 + ratio * 10),
      fontSize: Math.round(16 + ratio * 7),
      style: 'realm',
      color: realm.borderColor,
      uppercase: true,
    });
  }

  // Secondary provinces (emerge smoothly at regional / close zoom)
  const maxProvArea = renderedProvinces.reduce((m, p) => Math.max(m, p.area), 1);
  for (const prov of renderedProvinces) {
    if (prov.polygons.length === 0) continue;
    const ratio = clamp01(prov.area / maxProvArea);
    labels.push({
      id: `label_province_${prov.id}`,
      entityId: prov.id,
      layer: 'provinces',
      text: prov.name,
      position: [prov.labelAnchor[0], prov.labelAnchor[1]],
      priority: Math.round(62 + ratio * 8),
      fontSize: Math.round((12.5 + ratio * 2.5) * 2) / 2,
      style: 'province',
      color: prov.borderColor,
    });
  }

  // Settlements
  for (const s of doc.layers.settlements) {
    const isCapital = s.kind === 'capital';
    const isCity = s.kind === 'city' || s.kind === 'airport';
    const style: RenderedLabel['style'] = isCapital
      ? 'capital'
      : isCity
        ? 'city'
        : 'town';
    const priority = isCapital
      ? 86
      : isCity
        ? 68 + s.importance * 2
        : 36 + s.importance * 5;
    const fontSize = isCapital ? 14.5 : isCity ? 12.5 : 11;

    labels.push({
      id: `label_settle_${s.id}`,
      entityId: s.id,
      layer: 'settlements',
      text: s.name,
      position: [s.position[0], s.position[1]],
      priority,
      fontSize,
      style,
    });
  }

  // Geographic regions
  for (const region of doc.layers.regions) {
    labels.push({
      id: `label_region_${region.id}`,
      entityId: region.id,
      layer: 'regions',
      text: region.name,
      position: [region.labelAnchor[0], region.labelAnchor[1]],
      priority: 54,
      fontSize: 13.5,
      style: region.kind === 'sea' ? 'water' : 'region',
      italic: true,
    });
  }

  // Annotations with visible text
  for (const ann of doc.layers.annotations) {
    if (!ann.text || ann.text.trim().length === 0) continue;
    labels.push({
      id: `label_ann_${ann.id}`,
      entityId: ann.id,
      layer: 'annotations',
      text: ann.text,
      position: [ann.position[0], ann.position[1]],
      priority: 72,
      fontSize: ann.style?.fontSize ?? 12,
      style: 'annotation',
      color: ann.style?.color,
    });
  }

  labels.sort((a, b) => b.priority - a.priority);
  return labels;
}

/* -------------------------------------------------------------------------- */
/* Public Engine Core Functions: buildRenderScene & generateDocument          */
/* -------------------------------------------------------------------------- */

function extractBoundaryAnchorsFromDoc(
  doc: MapDocumentV1,
): BoundaryAnchor[] | undefined {
  const atlasExt = doc.extensions?.['wms.atlas'];
  if (!atlasExt || !Array.isArray(atlasExt.boundaryAnchors)) {
    return undefined;
  }
  const anchors: BoundaryAnchor[] = [];
  for (const item of atlasExt.boundaryAnchors) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Partial<BoundaryAnchor>;
    if (
      typeof rec.id !== 'string' ||
      typeof rec.edge !== 'string' ||
      typeof rec.edgeOffset !== 'number' ||
      !Array.isArray(rec.position) ||
      rec.position.length !== 2 ||
      typeof rec.angleRad !== 'number' ||
      typeof rec.kind !== 'string' ||
      typeof rec.label !== 'string'
    ) {
      continue;
    }
    const anchor: BoundaryAnchor = {
      id: rec.id,
      edge: rec.edge,
      edgeOffset: rec.edgeOffset,
      position: [rec.position[0], rec.position[1]],
      angleRad: rec.angleRad,
      kind: rec.kind,
      label: rec.label,
    };
    if (rec.targetName !== undefined) anchor.targetName = rec.targetName;
    if (rec.parentRouteId !== undefined) anchor.parentRouteId = rec.parentRouteId;
    if (rec.parentEntityId !== undefined) anchor.parentEntityId = rec.parentEntityId;
    anchors.push(anchor);
  }
  return anchors.length > 0 ? anchors : undefined;
}

/**
 * Pure function building a complete headless `RenderScene` from any valid `MapDocumentV1`.
 * Does NOT mutate `doc`. Uses internal dirty-stage caches for fast incremental rebuilds.
 */
export function buildRenderScene(
  doc: MapDocumentV1,
  options?: BuildRenderSceneOptions,
): RenderScene {
  const skipHydrology = options?.skipHydrology === true;
  const hydro = getOrBuildHydrologyStage(doc, options);
  const { mesh } = hydro;
  const { seed, params } = doc.generator;
  const safeTemplate = normalizeContinentTemplate(params.template);

  const cellOvSig = fingerprintCellOverrides(doc.overrides.cells);
  const baseHydroPrefix = `${seed}|${mesh.width}|${mesh.height}|${mesh.cellCount}|${safeTemplate}|${params.roughness.toFixed(4)}|${params.seaLevel.toFixed(4)}|${params.moisture.toFixed(4)}|none`;
  const hydroPrefix = `${seed}|${mesh.width}|${mesh.height}|${mesh.cellCount}|${safeTemplate}|${params.roughness.toFixed(4)}|${params.seaLevel.toFixed(4)}|${params.moisture.toFixed(4)}|${cellOvSig}${skipHydrology ? '|fast' : ''}`;

  // Anchor procedural realms to un-overridden base hydrology so local terrain brush edits
  // never trigger distant political border reshuffles across untouched regions of the map.
  let procRealms: ProceduralRealmStageData;
  if (doc.layers.realms.length === 0 || params.realmCount === 0) {
    procRealms = {
      cellRealmIdx: new Int32Array(mesh.cellCount).fill(-1),
      capitalCells: new Int32Array(0),
      actualCount: 0,
    };
  } else {
    const baseHydro =
      cellOvSig === 'none' && !skipHydrology
        ? hydro
        : getOrBuildHydrologyStage(
            {
              ...doc,
              overrides: {
                format: 'engine-delta/v1',
                cells: {},
                realmCells: {},
              },
            },
            { skipHydrology: false },
          );
    procRealms = getOrBuildProceduralRealms(
      baseHydro,
      seed,
      params.realmCount,
      baseHydroPrefix,
    );
  }

  const hasBackdropFlag = doc.view.backdrop ? 1 : 0;
  const resolvedKey = `${hydroPrefix}|bd=${hasBackdropFlag}|rc=${params.realmCount}|${fingerprintRealmState(doc.overrides.realmCells, doc.layers.realms)}`;
  let resolved = skipHydrology ? undefined : resolvedRealmCache.get(resolvedKey);
  if (!resolved) {
    resolved = resolveRenderedRealms(doc, hydro, procRealms);
    if (!skipHydrology) {
      resolvedRealmCache.set(resolvedKey, resolved);
    }
  }
  const { cellRealmIds, renderedRealms } = resolved;

  const n = mesh.cellCount;
  const cells: RenderedBiomeCell[] = new Array(n);
  for (let i = 0; i < n; i++) {
    const cell: RenderedBiomeCell = {
      cellId: i,
      polygon: mesh.cellPolygons[i],
      center: mesh.cellCenters[i],
      elevation: hydro.elevation[i],
      moisture: hydro.moisture[i],
      temperature: hydro.temperature[i],
      isLand: hydro.isLand[i] === 1,
      isLake: hydro.isLake[i] === 1,
      biome: hydro.biomes[i],
      realmId: cellRealmIds[i],
    };
    const depthNorm = hydro.waterDepthNormalized[i];
    if (depthNorm >= 0) {
      cell.waterDepthNormalized = depthNorm;
      cell.waterDepthMeters = hydro.waterDepthMeters[i];
      cell.bathymetryZone = hydro.bathymetryZones[i];
    }
    cells[i] = cell;
  }

  const renderedProvinces = resolveRenderedProvinces(doc, renderedRealms);
  const activeZLayerId = doc.view.activeZLayerId ?? 'surface';
  const streetLayoutsByLayer = extractStreetLayoutsByLayerFromDoc(doc);
  const streetLayout =
    (streetLayoutsByLayer && streetLayoutsByLayer[activeZLayerId]
      ? deepClone(streetLayoutsByLayer[activeZLayerId])
      : undefined) ?? extractStreetLayoutFromDoc(doc);
  const labels = buildRenderedLabels(doc, renderedRealms, renderedProvinces);
  const boundaryAnchors = extractBoundaryAnchorsFromDoc(doc);
  sceneRevisionCounter += 1;

  const provinceSig = fingerprintProvinceState(doc.layers.provinces);
  const politicalKey = `${resolvedKey}|${provinceSig}`;

  const geographyRevision = resolveStageRevision(
    geoRevisionCache,
    digestFingerprint(
      streetLayout || streetLayoutsByLayer
        ? `${hydroPrefix}|z=${activeZLayerId}|sl=${JSON.stringify(streetLayout ?? null)}|sbl=${JSON.stringify(streetLayoutsByLayer ?? null)}`
        : hydroPrefix,
    ),
    () => {
      geoRevisionCounter += 1;
      return geoRevisionCounter;
    },
  );
  const politicalRevision = resolveStageRevision(
    politicalRevisionCache,
    digestFingerprint(politicalKey),
    () => {
      politicalRevisionCounter += 1;
      return politicalRevisionCounter;
    },
  );
  const entityRevision = resolveStageRevision(
    entityRevisionCache,
    digestFingerprint(
      `${politicalKey}|${fingerprintEntityLayers(doc)}|z=${activeZLayerId}|ba=${boundaryAnchors ? boundaryAnchors.length : 0}`,
    ),
    () => {
      entityRevisionCounter += 1;
      return entityRevisionCounter;
    },
  );

  const scene: RenderScene = {
    width: mesh.width,
    height: mesh.height,
    seed,
    seaLevel: hydro.seaLevel,
    revision: sceneRevisionCounter,
    geographyRevision,
    politicalRevision,
    entityRevision,
    mesh,
    cells,
    landmasses: hydro.landmasses.map((c) => ({
      ...c,
      points: c.points.map((p) => [p[0], p[1]] as Vec2),
      bbox: [...c.bbox] as [number, number, number, number],
    })),
    lakes: hydro.lakes.map((c) => ({
      ...c,
      points: c.points.map((p) => [p[0], p[1]] as Vec2),
      bbox: [...c.bbox] as [number, number, number, number],
    })),
    shallowWaterPolygons: hydro.shallowWaterPolygons.map((ring) =>
      ring.map((p) => [p[0], p[1]] as Vec2),
    ),
    rivers: streetLayout
      ? []
      : hydro.rivers.map((r) => ({
          ...r,
          points: r.points.map((p) => [p[0], p[1]] as Vec2),
          widths: [...r.widths],
        })),
    featureSymbols: streetLayout
      ? []
      : hydro.featureSymbols.map((f) => ({
          ...f,
          position: [f.position[0], f.position[1]] as Vec2,
        })),
    realms: renderedRealms.map((r) => ({
      ...r,
      labelAnchor: [r.labelAnchor[0], r.labelAnchor[1]] as Vec2,
      polygons: r.polygons.map((poly) =>
        poly.map((ring) => ring.map((pt) => [pt[0], pt[1]] as Vec2)),
      ),
      borderSegments: r.borderSegments.map((seg) =>
        seg.map((pt) => [pt[0], pt[1]] as Vec2),
      ),
      cellIds: [...r.cellIds],
    })),
    provinces: renderedProvinces.map((p) => ({
      ...p,
      labelAnchor: [p.labelAnchor[0], p.labelAnchor[1]] as Vec2,
      polygons: p.polygons.map((poly) =>
        poly.map((ring) => ring.map((pt) => [pt[0], pt[1]] as Vec2)),
      ),
    })),
    regions: deepClone(doc.layers.regions),
    settlements: deepClone(doc.layers.settlements),
    routes: deepClone(doc.layers.routes),
    annotations: deepClone(doc.layers.annotations),
    labels,
    bathymetry: {
      maxDepthMeters: hydro.bathymetry.maxDepthMeters,
      zoneThresholds: [...hydro.bathymetry.zoneThresholds],
      contourSegments: hydro.bathymetry.contourSegments?.map((lvl) => ({
        level: lvl.level,
        depthMeters: lvl.depthMeters,
        segments: lvl.segments.map(
          ([a, b]) =>
            [
              [a[0], a[1]],
              [b[0], b[1]],
            ] as [Vec2, Vec2],
        ),
      })),
    },
    activeZLayerId,
  };

  if (boundaryAnchors !== undefined) {
    scene.boundaryAnchors = boundaryAnchors;
  }
  if (streetLayout !== undefined) {
    scene.streetLayout = streetLayout;
  }
  if (streetLayoutsByLayer !== undefined) {
    scene.streetLayoutsByLayer = streetLayoutsByLayer;
  }

  return scene;
}

/**
 * Deterministically generates a full, validated `MapDocumentV1` from `seed` and optional `params`.
 * Same `(seed, params, options)` always produces 100% identical output.
 */
export function generateDocument(
  seed: string,
  params?: Partial<GeneratorParams>,
  options?: { title?: string; themeId?: ThemeId },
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

  // Stage 5: Settlements, Routes & Regions
  const civ = generateProceduralCivilization(doc, hydro, procRealms, cellRealmIds);
  doc.layers.settlements = civ.settlements;
  doc.layers.routes = civ.routes;
  doc.layers.regions = civ.regions;

  // Snapshot base state into timeline.base for one-click reset to chapter 0
  doc.timeline.base.state = {
    overrides: deepClone(doc.overrides),
    layers: deepClone(doc.layers),
  };

  return doc;
}

/**
 * Helper exported for mutations needing live terrain access (e.g. route autoPath).
 */
export function getPathfindingTerrainForDocument(
  doc: MapDocumentV1,
): PathfindingTerrain {
  const hydro = getOrBuildHydrologyStage(doc);
  return {
    mesh: hydro.mesh,
    elevation: hydro.elevation,
    isLand: hydro.isLand,
    isLake: hydro.isLake,
    isShallow: hydro.isShallow,
    biomes: hydro.biomes,
    seaLevel: hydro.seaLevel,
  };
}

/**
 * Helper exported for verifying ring cleanliness if needed.
 */
export function getCoastlineVertexCount(ring: readonly Vec2[]): number {
  return stripClosingDuplicate(ring).length;
}
