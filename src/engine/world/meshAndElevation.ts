/**
 * World Map Studio — Stage 1 & 2: Mesh, Base Elevation, Biomes, Stage Caches & Custom Geography Helpers
 *
 * Pure TypeScript, zero DOM / React dependencies, 100% deterministic.
 */

import type {
  BathymetryZone,
  ElevationContourLevel,
  MeshData,
  RenderedBathymetry,
  RenderedCoastline,
  RenderedFeatureSymbol,
  RenderedRealm,
  RenderedRiver,
} from '../../schema/engine-contract';
import {
  CUSTOM_GEOGRAPHY_EXTENSION_KEY,
  type BiomeId,
  type CellOverride,
  type CustomGeographyExtension,
  type CustomLakeEntity,
  type CustomRiverEntity,
  type GeneratorParams,
  type MapDocumentV1,
  type Vec2,
} from '../../schema/types';
import {
  chaikinSmoothClosed,
  chaikinSmoothOpen,
  clamp,
  closeRing,
  computeBBox,
  polygonArea,
  stripClosingDuplicate,
} from '../geometry';
import { buildMesh } from '../mesh';
import { createElevationField, normalizeContinentTemplate } from '../noise';
import { createPrng, cyrb128 } from '../prng';

/* -------------------------------------------------------------------------- */
/* Internal Stage Data Structures & LRU Cache                                 */
/* -------------------------------------------------------------------------- */

export const DEFAULT_TIMESTAMP = '2026-01-01T00:00:00Z';

const MAX_CACHE_ENTRIES = 6;

function mixUint32(h: number): number {
  let x = h >>> 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x85ebca6b) >>> 0;
  x ^= x >>> 13;
  x = Math.imul(x, 0xc2b2ae35) >>> 0;
  x ^= x >>> 16;
  return x >>> 0;
}

export function cellHashUint32(
  seedHashes: readonly [number, number, number, number],
  cellId: number,
  salt: number,
): number {
  const a = (seedHashes[0] ^ Math.imul(cellId + 1, 0x9e3779b1)) >>> 0;
  const b = (seedHashes[1] ^ Math.imul(salt + 1, 0x85ebca6b)) >>> 0;
  const c = (seedHashes[2] ^ Math.imul(cellId ^ salt, 0xc2b2ae35)) >>> 0;
  return mixUint32(a ^ Math.imul(b, 0x27d4eb2d) ^ c ^ seedHashes[3]);
}

export function cellHashUnit(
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

export interface HydroCoreStageData {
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
  readonly waterDepthNormalized: Float64Array;
  readonly waterDepthMeters: Int32Array;
  readonly bathymetryZones: readonly (BathymetryZone | undefined)[];
  readonly bathymetry: RenderedBathymetry;
  readonly elevationContours: readonly ElevationContourLevel[];
  readonly landmasses: readonly RenderedCoastline[];
  readonly lakes: readonly RenderedCoastline[];
  readonly shallowWaterPolygons: readonly Vec2[][];
  readonly rivers: readonly RenderedRiver[];
  readonly landCellCount: number;
}

export interface HydrologyStageData extends HydroCoreStageData {
  readonly biomes: readonly BiomeId[];
  readonly featureSymbols: readonly RenderedFeatureSymbol[];
}

export interface ProceduralRealmStageData {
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

export const hydroCoreCache = new LruCache<string, HydroCoreStageData>(6);

export const hydroCache = new LruCache<string, HydrologyStageData>(6);

export const proceduralRealmCache = new LruCache<string, ProceduralRealmStageData>(6);

export const resolvedRealmCache = new LruCache<string, ResolvedRealmsCacheEntry>(6);

export const geoRevisionCache = new LruCache<string, number>(64);

export const politicalRevisionCache = new LruCache<string, number>(64);

export const entityRevisionCache = new LruCache<string, number>(64);

export function digestFingerprint(input: string): string {
  const [h0, h1, h2, h3] = cyrb128(input);
  return `${input.length}:${h0.toString(16)}_${h1.toString(16)}_${h2.toString(16)}_${h3.toString(16)}`;
}

export function resolveStageRevision(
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
  hydroCoreCache.clear();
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

export function fingerprintElevationOverrides(cells: Record<string, CellOverride>): string {
  const keys = Object.keys(cells);
  if (keys.length === 0) return 'none';
  keys.sort();
  let acc = '';
  let count = 0;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const ov = cells[k];
    if (ov && (ov.elevation !== undefined || ov.elevationDelta !== undefined)) {
      acc += `${k}=${ov.elevation ?? ''},${ov.elevationDelta ?? ''};`;
      count += 1;
    }
  }
  return count === 0 ? 'none' : `${count}:${acc}`;
}

export function fingerprintCellOverrides(cells: Record<string, CellOverride>): string {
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

export function getOrBuildBaseElevation(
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

export function classifyBiome(
  isLand: boolean,
  isLake: boolean,
  isShallow: boolean,
  elevation: number,
  seaLevel: number,
  temperature: number,
  moisture: number,
  riverFlux = 0,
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
    if (moisture < 0.5) {
      // Fertile river-valley lowlands naturally develop agricultural farmland belts
      if (riverFlux >= 5 && aboveSea < 0.24 && moisture >= 0.35) {
        return 'farmland';
      }
      return 'grassland';
    }
    return 'temperate_forest';
  }
  // Warm / tropical
  if (moisture < 0.3) return 'desert';
  if (moisture > 0.8 && aboveSea < 0.15) return 'wetland';
  if (moisture < 0.56) {
    if (riverFlux >= 7 && aboveSea < 0.22 && moisture >= 0.42 && temperature < 0.76) {
      return 'farmland';
    }
    return 'savanna';
  }
  return 'tropical_forest';
}

export function extractCustomGeographyFromDoc(
  doc: MapDocumentV1,
): CustomGeographyExtension | undefined {
  const raw = doc.extensions?.[CUSTOM_GEOGRAPHY_EXTENSION_KEY];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const rec = raw as Record<string, unknown>;
  const rivers: CustomRiverEntity[] = [];
  if (Array.isArray(rec.rivers)) {
    for (const item of rec.rivers) {
      if (!item || typeof item !== 'object') continue;
      const r = item as Partial<CustomRiverEntity>;
      if (typeof r.id !== 'string' || !Array.isArray(r.points) || r.points.length < 2) {
        continue;
      }
      const pts: Vec2[] = [];
      for (const pt of r.points) {
        if (
          Array.isArray(pt) &&
          pt.length >= 2 &&
          Number.isFinite(pt[0]) &&
          Number.isFinite(pt[1])
        ) {
          pts.push([pt[0], pt[1]]);
        }
      }
      if (pts.length < 2) continue;
      const entity: CustomRiverEntity = { id: r.id, points: pts };
      if (typeof r.name === 'string' && r.name.trim().length > 0) entity.name = r.name;
      if (typeof r.width === 'number' && Number.isFinite(r.width) && r.width > 0) {
        entity.width = r.width;
      }
      if (r.source === 'generated' || r.source === 'edited' || r.source === 'manual') {
        entity.source = r.source;
      }
      rivers.push(entity);
    }
  }

  const lakes: CustomLakeEntity[] = [];
  if (Array.isArray(rec.lakes)) {
    for (const item of rec.lakes) {
      if (!item || typeof item !== 'object') continue;
      const l = item as Partial<CustomLakeEntity>;
      if (typeof l.id !== 'string' || !Array.isArray(l.polygon) || l.polygon.length < 3) {
        continue;
      }
      const poly: Vec2[] = [];
      for (const pt of l.polygon) {
        if (
          Array.isArray(pt) &&
          pt.length >= 2 &&
          Number.isFinite(pt[0]) &&
          Number.isFinite(pt[1])
        ) {
          poly.push([pt[0], pt[1]]);
        }
      }
      if (poly.length < 3) continue;
      const entity: CustomLakeEntity = { id: l.id, polygon: poly };
      if (typeof l.name === 'string' && l.name.trim().length > 0) entity.name = l.name;
      if (l.source === 'generated' || l.source === 'edited' || l.source === 'manual') {
        entity.source = l.source;
      }
      lakes.push(entity);
    }
  }

  const hasSculptedTerrain = rec.hasSculptedTerrain === true;
  if (rivers.length === 0 && lakes.length === 0 && !hasSculptedTerrain) {
    return undefined;
  }

  return {
    ...(rivers.length > 0 ? { rivers } : {}),
    ...(lakes.length > 0 ? { lakes } : {}),
    ...(hasSculptedTerrain ? { hasSculptedTerrain: true } : {}),
  };
}

export function fingerprintCustomGeography(
  geo: CustomGeographyExtension | undefined,
): string {
  if (!geo) return '';
  return JSON.stringify({
    s: geo.hasSculptedTerrain === true ? 1 : 0,
    r: geo.rivers ?? [],
    l: geo.lakes ?? [],
  });
}

export function buildRenderedCustomRivers(
  customRivers: readonly CustomRiverEntity[],
  width: number,
  height: number,
  existingIds: ReadonlySet<string>,
): RenderedRiver[] {
  const out: RenderedRiver[] = [];
  for (let i = 0; i < customRivers.length; i += 1) {
    const cr = customRivers[i];
    if (existingIds.has(cr.id) || cr.points.length < 2) continue;
    const pts =
      cr.points.length >= 3
        ? chaikinSmoothOpen(cr.points, 1, width, height)
        : cr.points.map((p): Vec2 => [p[0], p[1]]);
    const baseW = clamp(cr.width ?? 2.4, 0.8, 12);
    const widths: number[] = new Array(pts.length);
    for (let k = 0; k < pts.length; k += 1) {
      const t = pts.length > 1 ? k / (pts.length - 1) : 0.5;
      widths[k] = Math.round(clamp(baseW * (0.68 + 0.52 * t), 0.8, 14) * 100) / 100;
    }
    const rendered: RenderedRiver = {
      id: cr.id,
      points: pts,
      widths,
      flow: Math.max(15, Math.round(baseW * 28)),
    };
    if (cr.name !== undefined) rendered.name = cr.name;
    out.push(rendered);
  }
  return out;
}

export function buildRenderedCustomLakes(
  customLakes: readonly CustomLakeEntity[],
  width: number,
  height: number,
  existingIds: ReadonlySet<string>,
): RenderedCoastline[] {
  const out: RenderedCoastline[] = [];
  for (let i = 0; i < customLakes.length; i += 1) {
    const cl = customLakes[i];
    if (existingIds.has(cl.id) || cl.polygon.length < 3) continue;
    const open = stripClosingDuplicate(cl.polygon);
    if (open.length < 3) continue;
    const ring =
      open.length < 24
        ? chaikinSmoothClosed(open, 1, width, height)
        : closeRing(open);
    if (ring.length < 4) continue;
    const area = polygonArea(ring);
    if (area <= 1) continue;
    out.push({
      id: cl.id,
      points: ring,
      isLake: true,
      isIsland: false,
      area,
      bbox: computeBBox(ring),
    });
  }
  return out;
}
