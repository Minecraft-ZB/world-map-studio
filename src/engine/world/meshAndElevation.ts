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
  clamp01,
  closeRing,
  computeBBox,
  dist,
  ensurePositiveWinding,
  pointInPolygon,
  pointToSegmentDistance,
  polygonArea,
  stripClosingDuplicate,
} from '../geometry';
import { buildMesh } from '../mesh';
import { createElevationField, normalizeContinentTemplate } from '../noise';
import { mergeRealmPolygons } from '../polygonBoolean';
import { createPrng, cyrb128 } from '../prng';
import { normalizedElevationToMeters } from './contoursAndBathymetry';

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

/**
 * Computes the physical permanent alpine snowline altitude in meters as a smooth function of
 * normalized Northern-Hemisphere latitude `ny` (`0` = arctic north -> ~1300m,
 * `0.5` = temperate mid-latitude -> ~2200m, `1.0` = warm low-latitude south -> ~3050m).
 */
export function computePhysicalSnowlineMeters(ny: number): number {
  const lat = clamp(Number.isFinite(ny) ? ny : 0.5, 0, 1);
  return Math.round(1300 + 1850 * lat - 100 * lat * lat);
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
  ny = 0.5,
  elevationMeters?: number,
): BiomeId {
  if (isLake) return 'lake';
  if (!isLand) return isShallow ? 'shallow_sea' : 'ocean';

  const aboveSea =
    seaLevel < 0.99 ? clamp((elevation - seaLevel) / (1 - seaLevel), 0, 1) : 0;
  const latNy = clamp(Number.isFinite(ny) ? ny : 0.5, 0, 1);
  const elevM =
    elevationMeters !== undefined && Number.isFinite(elevationMeters)
      ? elevationMeters
      : normalizedElevationToMeters(elevation, seaLevel);
  const snowlineM = computePhysicalSnowlineMeters(latNy);

  // 1. Hard Physical Snowline Invariant: ANY land above local snowline (and 100% > 3200m) is 'snow'
  if (elevM >= snowlineM) {
    return 'snow';
  }
  // 2. Extreme Arctic Polar Ice/Snow: allowed ONLY on extreme high-polar rim (ny < 0.08)
  if (latNy < 0.08 && temperature < 0.17 && (latNy < 0.05 || moisture > 0.45)) {
    return 'snow';
  }
  // 3. Alpine Rock Cordillera Belt below permanent snowline (leaves 800..1380m foothills for rolling hills)
  if (elevM >= Math.max(1380, snowlineM * 0.66) || aboveSea > 0.54) {
    return 'mountain';
  }
  // 4. Cold Subarctic / Tundra / Taiga (ZERO snow below snowline when ny >= 0.14!)
  if (temperature < 0.24) {
    return 'tundra';
  }
  if (temperature < 0.39) {
    return moisture > 0.34 ? 'taiga' : 'tundra';
  }
  // 5. Temperate Belt
  if (temperature < 0.68) {
    if (moisture > 0.75 && aboveSea < 0.19) return 'wetland';
    if (moisture < 0.29) return 'desert';
    if (moisture < 0.5) {
      // Fertile river-valley lowlands naturally develop agricultural farmland belts
      if (riverFlux >= 5 && aboveSea < 0.24 && moisture >= 0.35) {
        return 'farmland';
      }
      return 'grassland';
    }
    return 'temperate_forest';
  }
  // 6. Warm Subtropical / Tropical South
  if (moisture < 0.31) return 'desert';
  if (moisture > 0.78 && aboveSea < 0.16) return 'wetland';
  if (moisture < 0.56) {
    if (riverFlux >= 7 && aboveSea < 0.22 && moisture >= 0.42 && temperature < 0.78) {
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

export function fingerprintCustomLakes(
  lakes: readonly CustomLakeEntity[] | undefined,
): string {
  if (!lakes || lakes.length === 0) return 'none';
  return JSON.stringify(lakes);
}

export function fingerprintCustomRivers(
  rivers: readonly CustomRiverEntity[] | undefined,
): string {
  if (!rivers || rivers.length === 0) return 'none';
  return JSON.stringify(rivers);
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

/* -------------------------------------------------------------------------- */
/* Unified Smooth Organic Lake Boolean Union & Strahler River Width Helpers   */
/* -------------------------------------------------------------------------- */

function roundCoord2(v: number): number {
  return Math.round(v * 100) / 100;
}

function closestPointsOnSegments(
  a1: Vec2,
  a2: Vec2,
  b1: Vec2,
  b2: Vec2,
): { distSq: number; pA: Vec2; pB: Vec2 } {
  // Check exact intersection first
  const rx = a2[0] - a1[0];
  const ry = a2[1] - a1[1];
  const sx = b2[0] - b1[0];
  const sy = b2[1] - b1[1];
  const denom = rx * sy - ry * sx;
  if (Math.abs(denom) > 1e-10) {
    const qpx = b1[0] - a1[0];
    const qpy = b1[1] - a1[1];
    const t = (qpx * sy - qpy * sx) / denom;
    const u = (qpx * ry - qpy * rx) / denom;
    if (t >= 0 && t <= 1 && u >= 0 && u <= 1) {
      const pt: Vec2 = [a1[0] + rx * t, a1[1] + ry * t];
      return { distSq: 0, pA: pt, pB: pt };
    }
  }

  const project = (p: Vec2, s0: Vec2, s1: Vec2): Vec2 => {
    const vx = s1[0] - s0[0];
    const vy = s1[1] - s0[1];
    const lenSq = vx * vx + vy * vy;
    if (lenSq <= 1e-12) return [s0[0], s0[1]];
    const t = clamp(((p[0] - s0[0]) * vx + (p[1] - s0[1]) * vy) / lenSq, 0, 1);
    return [s0[0] + vx * t, s0[1] + vy * t];
  };

  let bestD2 = Infinity;
  let bestA: Vec2 = a1;
  let bestB: Vec2 = b1;

  const testPair = (pa: Vec2, pb: Vec2): void => {
    const dx = pa[0] - pb[0];
    const dy = pa[1] - pb[1];
    const d2 = dx * dx + dy * dy;
    if (d2 < bestD2) {
      bestD2 = d2;
      bestA = pa;
      bestB = pb;
    }
  };

  testPair(a1, project(a1, b1, b2));
  testPair(a2, project(a2, b1, b2));
  testPair(project(b1, a1, a2), b1);
  testPair(project(b2, a1, a2), b2);

  return { distSq: bestD2, pA: bestA, pB: bestB };
}

function measureRingSeparation(
  ringA: readonly Vec2[],
  bboxA: readonly [number, number, number, number],
  ringB: readonly Vec2[],
  bboxB: readonly [number, number, number, number],
  maxGap: number,
): { overlap: boolean; minDist: number; pA: Vec2; pB: Vec2 } {
  if (
    bboxA[2] + maxGap < bboxB[0] ||
    bboxB[2] + maxGap < bboxA[0] ||
    bboxA[3] + maxGap < bboxB[1] ||
    bboxB[3] + maxGap < bboxA[1]
  ) {
    return { overlap: false, minDist: Infinity, pA: ringA[0], pB: ringB[0] };
  }

  const openA = stripClosingDuplicate(ringA);
  const openB = stripClosingDuplicate(ringB);
  if (openA.length < 3 || openB.length < 3) {
    return { overlap: false, minDist: Infinity, pA: [0, 0], pB: [0, 0] };
  }

  // Containment check
  if (pointInPolygon(openA[0], openB) || pointInPolygon(openB[0], openA)) {
    return { overlap: true, minDist: 0, pA: openA[0], pB: openB[0] };
  }

  let bestD2 = Infinity;
  let bestA: Vec2 = openA[0];
  let bestB: Vec2 = openB[0];
  for (let i = 0; i < openA.length; i += 1) {
    const a1 = openA[i];
    const a2 = openA[(i + 1) % openA.length];
    for (let j = 0; j < openB.length; j += 1) {
      const b1 = openB[j];
      const b2 = openB[(j + 1) % openB.length];
      const hit = closestPointsOnSegments(a1, a2, b1, b2);
      if (hit.distSq < bestD2) {
        bestD2 = hit.distSq;
        bestA = hit.pA;
        bestB = hit.pB;
        if (bestD2 <= 1e-8) {
          return { overlap: true, minDist: 0, pA: bestA, pB: bestB };
        }
      }
    }
  }

  return {
    overlap: bestD2 <= 1e-6,
    minDist: Math.sqrt(bestD2),
    pA: bestA,
    pB: bestB,
  };
}

function buildRoundedBridgeCapsule(pA: Vec2, pB: Vec2, halfWidth: number): Vec2[] {
  const dx = pB[0] - pA[0];
  const dy = pB[1] - pA[1];
  const len = Math.hypot(dx, dy);
  const ux = len > 1e-5 ? dx / len : 1;
  const uy = len > 1e-5 ? dy / len : 0;
  const nx = -uy;
  const ny = ux;
  const hw = Math.max(3.5, halfWidth);
  const ext = hw * 0.85;
  const a0: Vec2 = [pA[0] - ux * ext, pA[1] - uy * ext];
  const b0: Vec2 = [pB[0] + ux * ext, pB[1] + uy * ext];
  const pts: Vec2[] = [
    [a0[0] + nx * hw, a0[1] + ny * hw],
    [b0[0] + nx * hw, b0[1] + ny * hw],
    [b0[0] + ux * hw * 0.55, b0[1] + uy * hw * 0.55],
    [b0[0] - nx * hw, b0[1] - ny * hw],
    [a0[0] - nx * hw, a0[1] - ny * hw],
    [a0[0] - ux * hw * 0.55, a0[1] - uy * hw * 0.55],
  ];
  return closeRing(ensurePositiveWinding(pts));
}

/**
 * Smooths any closed lake ring into a clean, organic CW closed contour having
 * at least `minVertices` unique vertices (default 36, strictly >= 32) without
 * vertex explosion.
 */
export function smoothLakeRingToOrganic(
  rawRing: readonly Vec2[],
  width: number,
  height: number,
  minVertices = 36,
  forceOnePass = false,
): Vec2[] {
  const deduped: Vec2[] = [];
  for (let i = 0; i < rawRing.length; i += 1) {
    const pt = rawRing[i];
    if (!pt || !Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) continue;
    const prev = deduped[deduped.length - 1];
    if (!prev || Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) > 1e-4) {
      deduped.push([clamp(pt[0], 0, width), clamp(pt[1], 0, height)]);
    }
  }
  let open = ensurePositiveWinding(deduped);
  if (open.length < 3 || polygonArea(open) <= 1) return [];

  // Light uniform decimation only if raw ring is excessively dense before smoothing
  if (open.length > 140) {
    const step = open.length / 84;
    const reduced: Vec2[] = [];
    for (let k = 0; k < 84; k += 1) {
      reduced.push(open[Math.floor(k * step) % open.length]);
    }
    open = ensurePositiveWinding(reduced);
  }

  let ring = closeRing(open);
  let passes = 0;
  const maxPasses = 4;
  while (
    passes < maxPasses &&
    (stripClosingDuplicate(ring).length < minVertices ||
      (forceOnePass && passes === 0 && stripClosingDuplicate(ring).length <= 120))
  ) {
    ring = chaikinSmoothClosed(ring, 1, width, height);
    passes += 1;
  }

  const finalOpen = ensurePositiveWinding(ring).map(
    (p): Vec2 => [roundCoord2(clamp(p[0], 0, width)), roundCoord2(clamp(p[1], 0, height))],
  );
  if (finalOpen.length < 3 || polygonArea(finalOpen) <= 1) return [];
  return closeRing(finalOpen);
}

interface LakeUnionCandidate {
  id: string;
  name?: string;
  source?: CustomLakeEntity['source'];
  isCustom: boolean;
  ring: Vec2[];
  bbox: [number, number, number, number];
  area: number;
}

function mergeLakeCandidateCluster(
  cluster: readonly LakeUnionCandidate[],
  width: number,
  height: number,
  gapTolerance: number,
): Vec2[][] {
  if (cluster.length === 1) {
    const smoothed = smoothLakeRingToOrganic(cluster[0].ring, width, height, 36, false);
    return smoothed.length >= 4 ? [smoothed] : [];
  }

  const sorted = [...cluster].sort((a, b) => b.area - a.area);
  let mergedPolys: Vec2[][][] = [[sorted[0].ring]];

  for (let i = 1; i < sorted.length; i += 1) {
    const nextRing = sorted[i].ring;
    const nextBBox = sorted[i].bbox;

    // Check if nextRing overlaps any polygon already in mergedPolys; if only within small gap,
    // fuse cleanly via a rounded cove neck before running exact vector boolean union.
    let overlaps = false;
    let bestSep: { minDist: number; pA: Vec2; pB: Vec2 } | null = null;
    for (let m = 0; m < mergedPolys.length; m += 1) {
      const mOuter = mergedPolys[m][0];
      const mBBox = computeBBox(mOuter);
      const sep = measureRingSeparation(mOuter, mBBox, nextRing, nextBBox, gapTolerance + 1);
      if (sep.overlap) {
        overlaps = true;
        break;
      }
      if (sep.minDist <= gapTolerance && (!bestSep || sep.minDist < bestSep.minDist)) {
        bestSep = { minDist: sep.minDist, pA: sep.pA, pB: sep.pB };
      }
    }

    if (!overlaps && bestSep) {
      const neck = buildRoundedBridgeCapsule(
        bestSep.pA,
        bestSep.pB,
        Math.max(4.5, bestSep.minDist * 1.15),
      );
      mergedPolys = mergeRealmPolygons(mergedPolys, [neck], {
        bboxPad: 2,
        minArea: 4,
      });
    }

    mergedPolys = mergeRealmPolygons(mergedPolys, [nextRing], {
      bboxPad: 2,
      minArea: 4,
    });
  }

  const outRings: Vec2[][] = [];
  for (let m = 0; m < mergedPolys.length; m += 1) {
    const outer = mergedPolys[m][0];
    if (!outer || outer.length < 4) continue;
    const smoothed = smoothLakeRingToOrganic(outer, width, height, 36, true);
    if (smoothed.length >= 4 && polygonArea(smoothed) > 4) {
      outRings.push(smoothed);
    }
  }
  outRings.sort((a, b) => polygonArea(b) - polygonArea(a));
  return outRings;
}

function clusterLakeCandidates(
  candidates: readonly LakeUnionCandidate[],
  gapTolerance: number,
): LakeUnionCandidate[][] {
  const count = candidates.length;
  const visited = new Uint8Array(count);
  const clusters: LakeUnionCandidate[][] = [];

  for (let i = 0; i < count; i += 1) {
    if (visited[i] === 1) continue;
    visited[i] = 1;
    const comp: LakeUnionCandidate[] = [candidates[i]];
    const q: number[] = [i];

    while (q.length > 0) {
      const u = q.shift()!;
      const cU = candidates[u];
      for (let v = 0; v < count; v += 1) {
        if (visited[v] === 1) continue;
        const cV = candidates[v];
        const sep = measureRingSeparation(cU.ring, cU.bbox, cV.ring, cV.bbox, gapTolerance);
        if (sep.overlap || sep.minDist <= gapTolerance) {
          visited[v] = 1;
          comp.push(cV);
          q.push(v);
        }
      }
    }

    clusters.push(comp);
  }

  return clusters;
}

/**
 * Runs exact vector polygon boolean Union (`mergeRealmPolygons`) on overlapping, touching,
 * or nearly-touching (`<= gapTolerance`) custom lakes and smooths every resulting lake
 * contour cleanly to `>= 36` organic vertices (`>= 32` guaranteed).
 */
export function mergeAndSmoothCustomLakeEntities(
  customLakes: readonly CustomLakeEntity[],
  width: number,
  height: number,
  gapTolerance = 5,
): CustomLakeEntity[] {
  if (customLakes.length === 0) return [];

  const candidates: LakeUnionCandidate[] = [];
  for (let i = 0; i < customLakes.length; i += 1) {
    const cl = customLakes[i];
    if (!cl || !Array.isArray(cl.polygon) || cl.polygon.length < 3) continue;
    const open = ensurePositiveWinding(cl.polygon);
    if (open.length < 3) continue;
    const closed = closeRing(open);
    const area = polygonArea(closed);
    if (area <= 1) continue;
    candidates.push({
      id: cl.id,
      ...(cl.name ? { name: cl.name } : {}),
      ...(cl.source ? { source: cl.source } : {}),
      isCustom: true,
      ring: closed,
      bbox: computeBBox(closed),
      area,
    });
  }

  if (candidates.length === 0) return [];

  const clusters = clusterLakeCandidates(candidates, gapTolerance);
  const out: CustomLakeEntity[] = [];
  const usedIds = new Set<string>();

  for (let c = 0; c < clusters.length; c += 1) {
    const comp = clusters[c];
    const primary = [...comp].sort((a, b) => b.area - a.area)[0];
    const mergedRings = mergeLakeCandidateCluster(comp, width, height, gapTolerance);

    for (let r = 0; r < mergedRings.length; r += 1) {
      let id = r === 0 ? primary.id : `${primary.id}_${r + 1}`;
      while (usedIds.has(id)) {
        id = `${primary.id}_m${usedIds.size + 1}`;
      }
      usedIds.add(id);
      const entity: CustomLakeEntity = {
        id,
        polygon: mergedRings[r],
      };
      if (primary.name) entity.name = primary.name;
      if (primary.source) entity.source = primary.source;
      out.push(entity);
    }
  }

  return out;
}

/**
 * Unifies procedural Voronoi lake rings and custom lake entities into a single
 * non-overlapping list of smooth (`>= 36`-vertex) `RenderedCoastline` lake bodies
 * via exact boolean union, preserving custom lake IDs whenever merged.
 */
export function mergeNaturalAndCustomLakeCoastlines(
  naturalRings: readonly Vec2[][],
  customLakes: readonly CustomLakeEntity[] | undefined,
  width: number,
  height: number,
  gapTolerance = 5,
): RenderedCoastline[] {
  const candidates: LakeUnionCandidate[] = [];

  for (let i = 0; i < naturalRings.length; i += 1) {
    const open = ensurePositiveWinding(naturalRings[i]);
    if (open.length < 3) continue;
    const closed = closeRing(open);
    const area = polygonArea(closed);
    if (area <= 8) continue;
    candidates.push({
      id: `lake_${i}`,
      isCustom: false,
      ring: closed,
      bbox: computeBBox(closed),
      area,
    });
  }

  if (customLakes && customLakes.length > 0) {
    const mergedCustom = mergeAndSmoothCustomLakeEntities(
      customLakes,
      width,
      height,
      gapTolerance,
    );
    for (let i = 0; i < mergedCustom.length; i += 1) {
      const cl = mergedCustom[i];
      const closed = closeRing(ensurePositiveWinding(cl.polygon));
      const area = polygonArea(closed);
      if (closed.length < 4 || area <= 1) continue;
      candidates.push({
        id: cl.id,
        ...(cl.name ? { name: cl.name } : {}),
        ...(cl.source ? { source: cl.source } : {}),
        isCustom: true,
        ring: closed,
        bbox: computeBBox(closed),
        area,
      });
    }
  }

  if (candidates.length === 0) return [];

  const clusters = clusterLakeCandidates(candidates, gapTolerance);
  const rawResults: Array<{
    id: string;
    isCustom: boolean;
    ring: Vec2[];
    area: number;
    bbox: [number, number, number, number];
  }> = [];
  const usedIds = new Set<string>();

  for (let c = 0; c < clusters.length; c += 1) {
    const comp = clusters[c];
    // Prefer custom lake ID/identity when a natural pocket merges with a custom lake
    const customMembers = comp.filter((m) => m.isCustom).sort((a, b) => b.area - a.area);
    const primary =
      customMembers.length > 0
        ? customMembers[0]
        : [...comp].sort((a, b) => b.area - a.area)[0];
    const mergedRings = mergeLakeCandidateCluster(comp, width, height, gapTolerance);

    for (let r = 0; r < mergedRings.length; r += 1) {
      const ring = mergedRings[r];
      const area = polygonArea(ring);
      if (area <= 1) continue;
      let id = primary.isCustom
        ? r === 0
          ? primary.id
          : `${primary.id}_${r + 1}`
        : `lake_nat_${rawResults.length}`;
      while (usedIds.has(id)) {
        id = `${id}_${usedIds.size + 1}`;
      }
      usedIds.add(id);
      rawResults.push({
        id,
        isCustom: primary.isCustom,
        ring,
        area,
        bbox: computeBBox(ring),
      });
    }
  }

  rawResults.sort((a, b) => b.area - a.area);
  let natCounter = 0;
  return rawResults.map((item) => ({
    id: item.isCustom ? item.id : `lake_${natCounter++}`,
    points: item.ring,
    isLake: true,
    isIsland: false,
    area: item.area,
    bbox: item.bbox,
  }));
}

export interface StrahlerWidthOptions {
  /** True when the river empties into the open ocean (enables coastal flared estuary). */
  isOceanMouth: boolean;
  /** True when the river exits an exorheic lake rim carrying full lake basin flux. */
  isLakeOutflow?: boolean;
  /** Maximum mouth width cap (default 5.2). */
  maxMouthCap?: number;
  /** Optional trunk width at confluence so tributaries sit naturally subordinate to trunks. */
  trunkConfluenceWidth?: number;
}

/**
 * Maps a monotonically non-decreasing watershed `fluxSeries` along a river polyline
 * to smooth, physically proportioned Strahler widths:
 * - Alpine headwater creeks: `0.65–0.92`
 * - Mid-reach rivers: `1.4–2.6`
 * - Lower major trunks & flared coastal estuaries: `3.2–5.2`
 * Guarantees strict downstream monotonicity and `mouthWidth / sourceWidth >= 2.4`
 * on main trunks (`length >= 6` vertices).
 */
export function computeStrahlerRiverWidths(
  fluxSeries: readonly number[],
  options: StrahlerWidthOptions,
): number[] {
  const m = fluxSeries.length;
  if (m === 0) return [];
  if (m === 1) return [0.85];

  const isOceanMouth = options.isOceanMouth;
  const isLakeOutflow = options.isLakeOutflow === true;
  const maxMouthCap = options.maxMouthCap ?? 5.2;

  // Enforce non-decreasing flux conservation series
  const monoFlux = new Float64Array(m);
  monoFlux[0] = Math.max(0.4, Number.isFinite(fluxSeries[0]) ? fluxSeries[0] : 1);
  for (let k = 1; k < m; k += 1) {
    const raw = Number.isFinite(fluxSeries[k]) ? fluxSeries[k] : monoFlux[k - 1];
    monoFlux[k] = Math.max(monoFlux[k - 1], raw);
  }

  const f0 = monoFlux[0];
  const fEnd = monoFlux[m - 1];
  const sqrtF0 = Math.sqrt(f0);

  const sourceW = isLakeOutflow
    ? clamp(0.84 + Math.sqrt(Math.max(1, f0)) * 0.045, 0.86, 1.32)
    : clamp(0.65 + sqrtF0 * 0.08, 0.65, 0.92);

  const widths: number[] = new Array(m);
  const preFlareCap = isOceanMouth ? 4.25 : 4.4;

  for (let k = 0; k < m; k += 1) {
    const t = m > 1 ? k / (m - 1) : 1;
    const fluxGain = Math.max(0, Math.sqrt(monoFlux[k]) - sqrtF0);
    let w: number;
    if (isLakeOutflow) {
      const basinGrowth = clamp(Math.sqrt(Math.max(1, fEnd)) * 0.25, 1.05, 2.85);
      w = sourceW + fluxGain * 0.24 + basinGrowth * Math.pow(t, 0.92);
    } else {
      const reachBroadening = (isOceanMouth ? 0.66 : 0.46) * Math.pow(t, 1.2);
      w = sourceW + fluxGain * 0.31 + reachBroadening;
    }

    // Smoothly saturate approaching pre-flare cap so mega-rivers never look bloated
    if (w > preFlareCap) {
      w = preFlareCap + Math.tanh((w - preFlareCap) / 1.4) * 0.45;
    }

    // Subtle flared coastal estuary widening on the final ~22% approaching the sea mouth
    if (isOceanMouth && m >= 4 && t > 0.78) {
      const ft = (t - 0.78) / 0.22;
      const estuaryStrength = 0.24 + 0.14 * clamp01((fEnd - 12) / 95);
      w *= 1 + estuaryStrength * ft * ft;
    }

    widths[k] = clamp(w, 0.65, maxMouthCap);
  }

  // Keep tributaries smoothly subordinate to the trunk they join while preserving taper
  if (
    !isOceanMouth &&
    options.trunkConfluenceWidth !== undefined &&
    Number.isFinite(options.trunkConfluenceWidth)
  ) {
    const maxJoinW = Math.max(sourceW * 2.55, options.trunkConfluenceWidth * 0.94);
    if (widths[m - 1] > maxJoinW) {
      const shrink = (maxJoinW - widths[0]) / Math.max(1e-4, widths[m - 1] - widths[0]);
      for (let k = 1; k < m; k += 1) {
        widths[k] = widths[0] + (widths[k] - widths[0]) * clamp01(shrink);
      }
    }
  }

  // Guarantee pronounced natural tapering (mouth / source >= 2.55) on all main trunks (m >= 6)
  if (m >= 6 && widths[m - 1] < widths[0] * 2.55) {
    const targetMouth = Math.min(maxMouthCap, widths[0] * 2.65);
    const deficit = Math.max(0, targetMouth - widths[m - 1]);
    for (let k = 1; k < m; k += 1) {
      const t = k / (m - 1);
      widths[k] = clamp(widths[k] + deficit * Math.pow(t, 1.15), 0.65, maxMouthCap);
    }
  }

  // Final strict downstream monotonicity & clean 2-decimal rounding
  widths[0] = Math.round(clamp(widths[0], 0.65, maxMouthCap) * 100) / 100;
  for (let k = 1; k < m; k += 1) {
    const rounded = Math.round(clamp(widths[k], 0.65, maxMouthCap) * 100) / 100;
    widths[k] = Math.max(widths[k - 1], rounded);
  }

  return widths;
}

function segmentRingFirstHit(
  a: Vec2,
  b: Vec2,
  ring: readonly Vec2[],
): { t: number; pt: Vec2 } | null {
  const open = stripClosingDuplicate(ring);
  const len = open.length;
  if (len < 3) return null;
  const rx = b[0] - a[0];
  const ry = b[1] - a[1];
  let bestT = Infinity;
  let bestPt: Vec2 | null = null;
  for (let i = 0; i < len; i += 1) {
    const c = open[i];
    const d = open[(i + 1) % len];
    const sx = d[0] - c[0];
    const sy = d[1] - c[1];
    const denom = rx * sy - ry * sx;
    if (Math.abs(denom) <= 1e-10) continue;
    const qpx = c[0] - a[0];
    const qpy = c[1] - a[1];
    const t = (qpx * sy - qpy * sx) / denom;
    const u = (qpx * ry - qpy * rx) / denom;
    if (t >= -1e-6 && t <= 1 + 1e-6 && u >= -1e-6 && u <= 1 + 1e-6) {
      const ct = clamp(t, 0, 1);
      if (ct < bestT) {
        bestT = ct;
        bestPt = [a[0] + rx * ct, a[1] + ry * ct];
      }
    }
  }
  return bestPt ? { t: bestT, pt: bestPt } : null;
}

function findFirstRingSetHit(
  a: Vec2,
  b: Vec2,
  rings: readonly RenderedCoastline[],
  ignoreId?: string,
): { t: number; pt: Vec2; id: string } | null {
  const minX = Math.min(a[0], b[0]) - 1;
  const maxX = Math.max(a[0], b[0]) + 1;
  const minY = Math.min(a[1], b[1]) - 1;
  const maxY = Math.max(a[1], b[1]) + 1;
  let best: { t: number; pt: Vec2; id: string } | null = null;
  for (let i = 0; i < rings.length; i += 1) {
    const r = rings[i];
    if (ignoreId && r.id === ignoreId) continue;
    const bb = r.bbox;
    if (maxX < bb[0] || minX > bb[2] || maxY < bb[1] || minY > bb[3]) continue;
    const hit = segmentRingFirstHit(a, b, r.points);
    if (hit && (!best || hit.t < best.t)) {
      best = { t: hit.t, pt: hit.pt, id: r.id };
    }
  }
  return best;
}

function findContainingRing(
  pt: Vec2,
  rings: readonly RenderedCoastline[],
  ignoreId?: string,
): RenderedCoastline | null {
  for (let i = 0; i < rings.length; i += 1) {
    const r = rings[i];
    if (ignoreId && r.id === ignoreId) continue;
    const bb = r.bbox;
    if (pt[0] < bb[0] || pt[0] > bb[2] || pt[1] < bb[1] || pt[1] > bb[3]) continue;
    if (pointInPolygon(pt, r.points)) return r;
  }
  return null;
}

function minEdgeDistToRing(pt: Vec2, ring: readonly Vec2[]): number {
  const open = stripClosingDuplicate(ring);
  let best = Infinity;
  for (let i = 0; i < open.length; i += 1) {
    const d = pointToSegmentDistance(pt, open[i], open[(i + 1) % open.length]);
    if (d < best) best = d;
  }
  return best;
}

export interface CustomRiverRenderContext {
  mesh?: MeshData;
  flux?: Float64Array;
  landmasses?: readonly RenderedCoastline[];
  lakes?: readonly RenderedCoastline[];
}

export function buildRenderedCustomRivers(
  customRivers: readonly CustomRiverEntity[],
  width: number,
  height: number,
  existingIds: ReadonlySet<string>,
  context?: CustomRiverRenderContext,
): RenderedRiver[] {
  const out: RenderedRiver[] = [];
  const lakes = context?.lakes ?? [];
  const landmasses = context?.landmasses ?? [];
  const mesh = context?.mesh;
  const flux = context?.flux;

  for (let i = 0; i < customRivers.length; i += 1) {
    const cr = customRivers[i];
    if (existingIds.has(cr.id) || cr.points.length < 2) continue;

    // Preserve already-smoothed multi-vertex traced rivers cleanly; lightly smooth raw 3..5pt strokes
    const rawPts: Vec2[] =
      cr.points.length >= 3 && cr.points.length <= 8
        ? chaikinSmoothOpen(cr.points, 1, width, height)
        : cr.points.map((p): Vec2 => [p[0], p[1]]);

    // 1. Strict Lake Exclusion Clipping: 0 vertices inside any lake (> 1.5u from shoreline!)
    let pts: Vec2[] = rawPts;
    let endedAtLake = false;
    let endedAtOcean = false;

    if (lakes.length > 0 && pts.length >= 2) {
      let startIdx = 0;
      let startOverride: Vec2 | null = null;
      let startedLakeId: string | undefined;

      const startLake = findContainingRing(pts[0], lakes);
      if (startLake && minEdgeDistToRing(pts[0], startLake.points) > 0.6) {
        startedLakeId = startLake.id;
        // Advance until river exits startLake cleanly at its shoreline rim
        let exited = false;
        for (let k = 1; k < pts.length; k += 1) {
          if (!pointInPolygon(pts[k], startLake.points)) {
            const exitHit = segmentRingFirstHit(pts[k - 1], pts[k], startLake.points);
            startIdx = k;
            if (exitHit) {
              // Nudge 0.1u outward onto land rim
              const dx = pts[k][0] - exitHit.pt[0];
              const dy = pts[k][1] - exitHit.pt[1];
              const dLen = Math.hypot(dx, dy);
              startOverride =
                dLen > 1e-4
                  ? [
                      exitHit.pt[0] + (dx / dLen) * Math.min(0.15, dLen * 0.25),
                      exitHit.pt[1] + (dy / dLen) * Math.min(0.15, dLen * 0.25),
                    ]
                  : exitHit.pt;
            }
            exited = true;
            break;
          }
        }
        if (!exited) continue; // Entire river sits inside lake interior -> drop!
      }

      const clipped: Vec2[] = [];
      if (startOverride) {
        clipped.push(startOverride);
        if (dist(startOverride, pts[startIdx]) > 0.35) {
          clipped.push(pts[startIdx]);
        }
      } else {
        clipped.push(pts[startIdx]);
      }

      for (let k = startIdx + 1; k < pts.length; k += 1) {
        const prev = clipped[clipped.length - 1];
        const cur = pts[k];
        const hitLake = findFirstRingSetHit(prev, cur, lakes);
        const curInLake = findContainingRing(cur, lakes);
        if (hitLake || curInLake) {
          if (hitLake && dist(prev, hitLake.pt) > 0.15) {
            clipped.push(hitLake.pt);
          } else if (!hitLake && curInLake && minEdgeDistToRing(cur, curInLake.points) <= 0.8) {
            clipped.push(cur);
          }
          endedAtLake = true;
          break;
        }
        if (dist(prev, cur) > 0.2) {
          clipped.push(cur);
        }
      }
      void startedLakeId;
      if (clipped.length < 2) continue;
      pts = clipped;
    }

    // 2. Coastline Overhang Clipping (0 sea overhang > 0.5u when exiting landmass into ocean)
    if (landmasses.length > 0 && pts.length >= 2) {
      let firstLandIdx = -1;
      for (let k = 0; k < pts.length; k += 1) {
        if (findContainingRing(pts[k], landmasses)) {
          firstLandIdx = k;
          break;
        }
      }
      if (firstLandIdx >= 0) {
        const coastClipped: Vec2[] = [];
        if (firstLandIdx > 0) {
          const entryHit = findFirstRingSetHit(pts[firstLandIdx - 1], pts[firstLandIdx], landmasses);
          if (entryHit) coastClipped.push(entryHit.pt);
        }
        coastClipped.push(pts[firstLandIdx]);
        for (let k = firstLandIdx + 1; k < pts.length; k += 1) {
          const prev = coastClipped[coastClipped.length - 1];
          const cur = pts[k];
          if (!findContainingRing(cur, landmasses)) {
            const hitCoast = findFirstRingSetHit(prev, cur, landmasses);
            if (hitCoast && dist(prev, hitCoast.pt) > 0.1) {
              coastClipped.push(hitCoast.pt);
            }
            endedAtOcean = true;
            break;
          }
          if (dist(prev, cur) > 0.2) {
            coastClipped.push(cur);
          }
        }
        if (coastClipped.length >= 2) {
          pts = coastClipped;
        }
      }
    }

    if (pts.length < 2) continue;

    // Detect if final mouth sits right on the smoothed landmass coastline
    if (!endedAtOcean && !endedAtLake && landmasses.length > 0) {
      const mouth = pts[pts.length - 1];
      for (let m = 0; m < landmasses.length; m += 1) {
        if (minEdgeDistToRing(mouth, landmasses[m].points) <= 2.5) {
          endedAtOcean = true;
          break;
        }
      }
    }

    // 3. Strahler flux-based monotonic tapered widths (ZERO uniform plastic tubes!)
    const baseW = clamp(cr.width ?? 2.6, 1.2, 8);
    const fluxSeries: number[] = new Array(pts.length);
    for (let k = 0; k < pts.length; k += 1) {
      const t = pts.length > 1 ? k / (pts.length - 1) : 1;
      let sampledFlux = 0.8 + Math.pow(t, 1.45) * Math.max(18, baseW * 24);
      if (mesh && flux) {
        const cid = mesh.findCell(pts[k][0], pts[k][1]);
        if (cid >= 0 && cid < mesh.cellCount) {
          sampledFlux = Math.max(sampledFlux * 0.55, flux[cid]);
        }
      }
      fluxSeries[k] = sampledFlux;
    }

    const widths = computeStrahlerRiverWidths(fluxSeries, {
      isOceanMouth: endedAtOcean,
      isLakeOutflow: false,
      maxMouthCap: clamp(Math.max(4.6, baseW * 1.65), 3.6, 5.2),
    });

    const rendered: RenderedRiver = {
      id: cr.id,
      points: pts,
      widths,
      flow: Math.max(15, Math.round(fluxSeries[fluxSeries.length - 1])),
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
  const merged = mergeAndSmoothCustomLakeEntities(customLakes, width, height, 5);
  const out: RenderedCoastline[] = [];
  for (let i = 0; i < merged.length; i += 1) {
    const cl = merged[i];
    if (existingIds.has(cl.id) || cl.polygon.length < 4) continue;
    const area = polygonArea(cl.polygon);
    if (area <= 1) continue;
    out.push({
      id: cl.id,
      points: cl.polygon,
      isLake: true,
      isIsland: false,
      area,
      bbox: computeBBox(cl.polygon),
    });
  }
  return out;
}
