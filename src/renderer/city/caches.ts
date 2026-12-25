/**
 * World Map Studio — City Street Layout — WeakMap Prepared Geometry/Path2D Caches & Pass Context Contracts
 *
 * Pure TypeScript, zero React dependencies.
 */

import { synthesizeFineUrbanBuildings } from '../../generators/settlementStreetGenerator';
import type {
  BBox,
  RenderedCityLandmark,
  StreetBlockZone,
  StreetBuildingFootprint,
  StreetLayoutScene,
  StreetSegment,
  StreetWallRing,
  ThemeTokens,
  Vec2,
} from '../../schema';
import { smoothRoutePolyline } from '../drawRoutes';
import {
  isElevatedMonumentalStreet,
  type DockedSailboat,
  type OrchardTreeDot,
  type QuayMasonryDetails,
} from './geometry/featureGeometry';
import type { MegacityLabelSolution } from './geometry/labelPlacement';
import type { StreetZoomLodState } from './geometry/lod';
import { jitterClosedRing, jitterPolyline } from './geometry/ringMath';
import {
  computeBuildingDoorwayTick,
  computePitchedRoofFacets,
  type PitchedRoofFacetGeometry,
} from './geometry/roofGeometry';
import {
  CANVAS_PATH_CHUNK,
  clampVal,
  resolveBuildingRoofColor,
  resolveBuildingShadowOffset,
  resolveLayoutUnitScale,
  type StreetLayoutPalette,
  type WallCourtyardThemeColors,
} from './palette';
import type {
  BuildStreetLayoutSvgOptions,
  RenderStreetLayoutOptions,
  StreetLabelPlacement,
} from './sharedGeometry';

export const BUILDING_GRID_COLS = 24;

export const BUILDING_GRID_ROWS = 16;

interface Path2DChunk {
  path: Path2D;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

interface Lod1ThemeBuildingCache {
  colorGroups: Array<{ color: string; indices: Int32Array }>;
  colorTable: string[];
  colorIdByBldg: Uint16Array;
  fillPathChunks: Array<{ color: string; chunks: Path2DChunk[] }> | null;
}

interface PreparedStreetBuildings {
  blocksLen: number;
  firstBlockBldgLen: number;
  fineSeed: string;
  unitScale: number;
  buildings: StreetBuildingFootprint[];
  /** Lazily populated deterministic hand-jittered roof rings (only built for visible LOD 3 roofs!). */
  jitteredPolys: Array<Vec2[] | null>;
  /** Flat [minX, minY, maxX, maxY, ...] bounding boxes for O(1) frustum culling of 14k–26k roofs. */
  bboxes: Float32Array;
  /** Overall bounding box of all buildings for fast full-viewport LOD 1 detection. */
  allBounds: BBox;
  /** Uniform 24x16 spatial grid buckets (populated when >= 512 buildings) for O(visible) zoomed culling. */
  gridBuckets: Int32Array[] | null;
  gridInvW: number;
  gridInvH: number;
  /** Reusable O(1) dedup stamp buffer for spatial-grid queries (zero per-frame Set allocation). */
  visitStamp: Uint32Array;
  stampCounter: number;
  /** Lazily populated 2.5D two-slope / four-slope pitched roof facets (unjittered LOD 2). */
  facets: Array<PitchedRoofFacetGeometry | null>;
  /** Lazily populated 2.5D pitched roof facets aligned directly to `jitteredPolys` (LOD 3). */
  jitteredFacets: Array<PitchedRoofFacetGeometry | null>;
  /** Lazily populated doorway threshold ticks (unjittered fallback). */
  doorways: Array<[Vec2, Vec2] | null | undefined>;
  /** Lazily populated doorway threshold ticks aligned directly to `jitteredPolys` (LOD 3). */
  jitteredDoorways: Array<[Vec2, Vec2] | null | undefined>;
  roofJitterAmp: number;
  /** Inclusive-start / exclusive-end index ranges per heightTier (1, 2, 3). */
  tierRanges: readonly [readonly [number, number], readonly [number, number], readonly [number, number]];
  /** Cached theme-resolved roof color buckets + lazy browser Path2D chunks for locked 60fps LOD 1. */
  lod1ByTheme: Map<string, Lod1ThemeBuildingCache>;
  /** Lazily built browser Path2D chunks for LOD 1 soft SE building cast shadows. */
  lod1ShadowPathChunks: Path2DChunk[] | null;
  /** Lazily built browser Path2D chunks for LOD 1 borderless SE pitched-roof shading overlay. */
  lod1ShadedPathChunks: Path2DChunk[] | null;
}

interface PreparedWaterDetailCache {
  ripplesById: Map<string, Vec2[][]>;
  sandbarStipplesByKey: Map<string, OrchardTreeDot[]>;
  jitteredPolys: Vec2[][] | null;
  landShorelines: Vec2[][][] | null;
  quayDetailsById: Map<string, QuayMasonryDetails>;
  dockedBoats: DockedSailboat[] | null;
}

export interface PreparedCasedStreetTier {
  pts: Vec2[][];
  widths: Float32Array;
  widthKeys: Int32Array;
  bboxes: Float32Array;
}

interface PreparedStreetNetwork {
  streetsLen: number;
  unitScale: number;
  dirtPaths: StreetSegment[];
  passages: PreparedCasedStreetTier;
  alleys: PreparedCasedStreetTier;
  streets: PreparedCasedStreetTier;
  arterials: PreparedCasedStreetTier;
  groundAvenues: PreparedCasedStreetTier;
  rails: StreetSegment[];
  monumental: StreetSegment[];
}

interface PreparedStreetBlocks {
  blocksLen: number;
  farmBlocks: StreetBlockZone[];
  urbanBlocks: StreetBlockZone[];
  urbanBBoxes: Float32Array;
}

interface PreparedLabelCache {
  key: string;
  labelSolution: MegacityLabelSolution;
  streetLabels: StreetLabelPlacement[];
}

const preparedBuildingsWeakCache = new WeakMap<StreetLayoutScene, PreparedStreetBuildings>();

const preparedWaterWeakCache = new WeakMap<StreetLayoutScene, PreparedWaterDetailCache>();

const preparedStreetsWeakCache = new WeakMap<StreetLayoutScene, PreparedStreetNetwork>();

const preparedBlocksWeakCache = new WeakMap<StreetLayoutScene, PreparedStreetBlocks>();

export const preparedLabelWeakCache = new WeakMap<StreetLayoutScene, PreparedLabelCache>();

export function canUseBrowserPath2D(ctx: CanvasRenderingContext2D): boolean {
  return (
    typeof Path2D === 'function' &&
    typeof HTMLCanvasElement !== 'undefined' &&
    ctx.canvas instanceof HTMLCanvasElement
  );
}

export function getPreparedWaterCache(layout: StreetLayoutScene): PreparedWaterDetailCache {
  let cached = preparedWaterWeakCache.get(layout);
  if (!cached) {
    cached = {
      ripplesById: new Map(),
      sandbarStipplesByKey: new Map(),
      jitteredPolys: null,
      landShorelines: null,
      quayDetailsById: new Map(),
      dockedBoats: null,
    };
    preparedWaterWeakCache.set(layout, cached);
  }
  return cached;
}

function buildPreparedCasedTier(
  segs: readonly StreetSegment[],
  wobbleAmp: number,
  smoothSubdivisions: number,
  minWidth: number,
): PreparedCasedStreetTier {
  const count = segs.length;
  const pts: Vec2[][] = new Array(count);
  const widths = new Float32Array(count);
  const widthKeys = new Int32Array(count);
  const bboxes = new Float32Array(count * 4);
  for (let i = 0; i < count; i += 1) {
    const s = segs[i];
    const smoothed = smoothRoutePolyline(s.points, smoothSubdivisions);
    const jittered = jitterPolyline(smoothed, `rd_${s.id}`, wobbleAmp, 18, false);
    pts[i] = jittered;
    const w = Math.max(minWidth, s.width);
    widths[i] = w;
    widthKeys[i] = Math.max(1, Math.round(w * 20));
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let k = 0; k < jittered.length; k += 1) {
      const px = jittered[k][0];
      const py = jittered[k][1];
      if (px < minX) minX = px;
      if (py < minY) minY = py;
      if (px > maxX) maxX = px;
      if (py > maxY) maxY = py;
    }
    const base = i * 4;
    bboxes[base] = minX;
    bboxes[base + 1] = minY;
    bboxes[base + 2] = maxX;
    bboxes[base + 3] = maxY;
  }
  return { pts, widths, widthKeys, bboxes };
}

export function getPreparedStreetNetwork(
  layout: StreetLayoutScene,
  unitScale: number,
): PreparedStreetNetwork {
  const streetsLen = layout.streets.length;
  const cached = preparedStreetsWeakCache.get(layout);
  if (
    cached &&
    cached.streetsLen === streetsLen &&
    Math.abs(cached.unitScale - unitScale) < 1e-4
  ) {
    return cached;
  }

  const dirtPaths: StreetSegment[] = [];
  const rawPassages: StreetSegment[] = [];
  const rawAlleys: StreetSegment[] = [];
  const rawStreets: StreetSegment[] = [];
  const rawArterials: StreetSegment[] = [];
  const rawGroundAvenues: StreetSegment[] = [];
  const rails: StreetSegment[] = [];
  const monumental: StreetSegment[] = [];

  for (let i = 0; i < streetsLen; i += 1) {
    const s = layout.streets[i];
    if (s.points.length < 2) continue;
    if (isElevatedMonumentalStreet(s)) {
      monumental.push(s);
      continue;
    }
    if (s.style === 'grand_avenue' && !s.elevated) {
      rawGroundAvenues.push(s);
      continue;
    }
    if (s.kind === 'dirt_path') dirtPaths.push(s);
    else if (s.kind === 'passage') rawPassages.push(s);
    else if (s.kind === 'alley') rawAlleys.push(s);
    else if (s.kind === 'street') rawStreets.push(s);
    else if (s.kind === 'arterial') rawArterials.push(s);
    else if (s.kind === 'rail') rails.push(s);
  }

  const roadWobble = clampVal(0.28 * unitScale, 0.12, 0.36);
  const next: PreparedStreetNetwork = {
    streetsLen,
    unitScale,
    dirtPaths,
    passages: buildPreparedCasedTier(rawPassages, roadWobble * 0.45, 2, 0.45),
    alleys: buildPreparedCasedTier(rawAlleys, roadWobble * 0.7, 3, 0.75),
    streets: buildPreparedCasedTier(rawStreets, roadWobble, 3, 0.75),
    arterials: buildPreparedCasedTier(rawArterials, roadWobble, 3, 0.75),
    groundAvenues: buildPreparedCasedTier(rawGroundAvenues, roadWobble, 3, 0.75),
    rails,
    monumental,
  };
  preparedStreetsWeakCache.set(layout, next);
  return next;
}

export function getPreparedStreetBlocks(layout: StreetLayoutScene): PreparedStreetBlocks {
  const blocksLen = layout.blocks.length;
  const cached = preparedBlocksWeakCache.get(layout);
  if (cached && cached.blocksLen === blocksLen) return cached;

  const farmBlocks: StreetBlockZone[] = [];
  const urbanBlocks: StreetBlockZone[] = [];
  for (let i = 0; i < blocksLen; i += 1) {
    const blk = layout.blocks[i];
    if (blk.polygon.length < 3) continue;
    if (blk.kind === 'farm') farmBlocks.push(blk);
    else urbanBlocks.push(blk);
  }

  const urbanBBoxes = new Float32Array(urbanBlocks.length * 4);
  for (let i = 0; i < urbanBlocks.length; i += 1) {
    const poly = urbanBlocks[i].polygon;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let k = 0; k < poly.length; k += 1) {
      const px = poly[k][0];
      const py = poly[k][1];
      if (px < minX) minX = px;
      if (py < minY) minY = py;
      if (px > maxX) maxX = px;
      if (py > maxY) maxY = py;
    }
    const base = i * 4;
    urbanBBoxes[base] = minX;
    urbanBBoxes[base + 1] = minY;
    urbanBBoxes[base + 2] = maxX;
    urbanBBoxes[base + 3] = maxY;
  }

  const next: PreparedStreetBlocks = {
    blocksLen,
    farmBlocks,
    urbanBlocks,
    urbanBBoxes,
  };
  preparedBlocksWeakCache.set(layout, next);
  return next;
}

export function getLod1ThemeBuildingCache(
  prepared: PreparedStreetBuildings,
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
): Lod1ThemeBuildingCache {
  const key = `${theme.id}|${palette.isUnderworld ? 1 : 0}`;
  const cached = prepared.lod1ByTheme.get(key);
  if (cached) return cached;

  const { buildings } = prepared;
  const total = buildings.length;
  const colorToId = new Map<string, number>();
  const colorTable: string[] = [];
  const colorIdByBldg = new Uint16Array(total);
  const buckets: number[][] = [];

  for (let i = 0; i < total; i += 1) {
    const hex = resolveBuildingRoofColor(buildings[i], palette, theme);
    let cid = colorToId.get(hex);
    if (cid === undefined) {
      cid = colorTable.length;
      colorToId.set(hex, cid);
      colorTable.push(hex);
      buckets.push([]);
    }
    colorIdByBldg[i] = cid;
    buckets[cid].push(i);
  }

  const colorGroups = buckets.map((arr, cid) => ({
    color: colorTable[cid],
    indices: Int32Array.from(arr),
  }));

  const entry: Lod1ThemeBuildingCache = {
    colorGroups,
    colorTable,
    colorIdByBldg,
    fillPathChunks: null,
  };
  prepared.lod1ByTheme.set(key, entry);
  return entry;
}

export function ensureLod1ShadowPathChunks(prepared: PreparedStreetBuildings): Path2DChunk[] {
  if (prepared.lod1ShadowPathChunks) return prepared.lod1ShadowPathChunks;
  const chunks: Path2DChunk[] = [];
  let current = new Path2D();
  let count = 0;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const { buildings, bboxes, tierRanges, unitScale } = prepared;
  for (let tIdx = 0; tIdx < 3; tIdx += 1) {
    const tierNum = (tIdx + 1) as 1 | 2 | 3;
    const [rawOx, rawOy] = resolveBuildingShadowOffset(tierNum, unitScale);
    const ox = rawOx * 0.72;
    const oy = rawOy * 0.76;
    const [start, end] = tierRanges[tIdx];
    for (let i = start; i < end; i += 1) {
      const ring = buildings[i].polygon;
      if (ring.length < 3) continue;
      current.moveTo(ring[0][0] + ox, ring[0][1] + oy);
      for (let v = 1; v < ring.length; v += 1) {
        current.lineTo(ring[v][0] + ox, ring[v][1] + oy);
      }
      current.closePath();
      const base = i * 4;
      const bx0 = bboxes[base] + ox;
      const by0 = bboxes[base + 1] + oy;
      const bx1 = bboxes[base + 2] + ox;
      const by1 = bboxes[base + 3] + oy;
      if (bx0 < minX) minX = bx0;
      if (by0 < minY) minY = by0;
      if (bx1 > maxX) maxX = bx1;
      if (by1 > maxY) maxY = by1;
      count += 1;
      if (count >= CANVAS_PATH_CHUNK) {
        chunks.push({ path: current, minX, minY, maxX, maxY });
        current = new Path2D();
        count = 0;
        minX = Infinity;
        minY = Infinity;
        maxX = -Infinity;
        maxY = -Infinity;
      }
    }
  }
  if (count > 0) chunks.push({ path: current, minX, minY, maxX, maxY });
  prepared.lod1ShadowPathChunks = chunks;
  return chunks;
}

export function ensureLod1ShadedPathChunks(prepared: PreparedStreetBuildings): Path2DChunk[] {
  if (prepared.lod1ShadedPathChunks) return prepared.lod1ShadedPathChunks;
  const chunks: Path2DChunk[] = [];
  let current = new Path2D();
  let count = 0;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const { buildings, bboxes } = prepared;
  for (let i = 0; i < buildings.length; i += 1) {
    const facets = getBuildingFacets(prepared, i, false);
    const pushPoly = (ring: readonly Vec2[] | null | undefined): void => {
      if (!ring || ring.length < 3) return;
      current.moveTo(ring[0][0], ring[0][1]);
      for (let v = 1; v < ring.length; v += 1) {
        current.lineTo(ring[v][0], ring[v][1]);
      }
      current.closePath();
    };
    pushPoly(facets.shadedPoly);
    if (facets.extraParts) {
      for (let k = 0; k < facets.extraParts.length; k += 1) {
        pushPoly(facets.extraParts[k].shadedPoly);
      }
    }
    const base = i * 4;
    if (bboxes[base] < minX) minX = bboxes[base];
    if (bboxes[base + 1] < minY) minY = bboxes[base + 1];
    if (bboxes[base + 2] > maxX) maxX = bboxes[base + 2];
    if (bboxes[base + 3] > maxY) maxY = bboxes[base + 3];
    count += 1;
    if (count >= CANVAS_PATH_CHUNK) {
      chunks.push({ path: current, minX, minY, maxX, maxY });
      current = new Path2D();
      count = 0;
      minX = Infinity;
      minY = Infinity;
      maxX = -Infinity;
      maxY = -Infinity;
    }
  }
  if (count > 0) chunks.push({ path: current, minX, minY, maxX, maxY });
  prepared.lod1ShadedPathChunks = chunks;
  return chunks;
}

export function ensureLod1FillPathChunks(
  prepared: PreparedStreetBuildings,
  themeCache: Lod1ThemeBuildingCache,
): Array<{ color: string; chunks: Path2DChunk[] }> {
  if (themeCache.fillPathChunks) return themeCache.fillPathChunks;
  const { buildings, bboxes } = prepared;
  const result: Array<{ color: string; chunks: Path2DChunk[] }> = [];
  for (let gi = 0; gi < themeCache.colorGroups.length; gi += 1) {
    const { color, indices } = themeCache.colorGroups[gi];
    const chunks: Path2DChunk[] = [];
    let current = new Path2D();
    let count = 0;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let k = 0; k < indices.length; k += 1) {
      const idx = indices[k];
      const ring = buildings[idx].polygon;
      if (ring.length < 3) continue;
      current.moveTo(ring[0][0], ring[0][1]);
      for (let v = 1; v < ring.length; v += 1) {
        current.lineTo(ring[v][0], ring[v][1]);
      }
      current.closePath();
      const base = idx * 4;
      if (bboxes[base] < minX) minX = bboxes[base];
      if (bboxes[base + 1] < minY) minY = bboxes[base + 1];
      if (bboxes[base + 2] > maxX) maxX = bboxes[base + 2];
      if (bboxes[base + 3] > maxY) maxY = bboxes[base + 3];
      count += 1;
      if (count >= CANVAS_PATH_CHUNK) {
        chunks.push({ path: current, minX, minY, maxX, maxY });
        current = new Path2D();
        count = 0;
        minX = Infinity;
        minY = Infinity;
        maxX = -Infinity;
        maxY = -Infinity;
      }
    }
    if (count > 0) chunks.push({ path: current, minX, minY, maxX, maxY });
    result.push({ color, chunks });
  }
  themeCache.fillPathChunks = result;
  return result;
}

export function getBuildingJitteredPoly(prepared: PreparedStreetBuildings, idx: number): Vec2[] {
  let j = prepared.jitteredPolys[idx];
  if (!j) {
    const b = prepared.buildings[idx];
    j = jitterClosedRing(b.polygon, b.id || `b_${idx}`, prepared.roofJitterAmp, 24);
    prepared.jitteredPolys[idx] = j;
  }
  return j;
}

export function getBuildingFacets(
  prepared: PreparedStreetBuildings,
  idx: number,
  useJitter = false,
): PitchedRoofFacetGeometry {
  if (useJitter) {
    let jf = prepared.jitteredFacets[idx];
    if (!jf) {
      const b = prepared.buildings[idx];
      const poly = getBuildingJitteredPoly(prepared, idx);
      jf = computePitchedRoofFacets(poly, b.ridgeAngle);
      prepared.jitteredFacets[idx] = jf;
    }
    return jf;
  }
  let f = prepared.facets[idx];
  if (!f) {
    const b = prepared.buildings[idx];
    f = computePitchedRoofFacets(b.polygon, b.ridgeAngle);
    prepared.facets[idx] = f;
  }
  return f;
}

export function getBuildingDoorway(
  prepared: PreparedStreetBuildings,
  idx: number,
  useJitter = false,
): [Vec2, Vec2] | null {
  if (useJitter) {
    let jd = prepared.jitteredDoorways[idx];
    if (jd === undefined) {
      const b = prepared.buildings[idx];
      const poly = getBuildingJitteredPoly(prepared, idx);
      jd = computeBuildingDoorwayTick(poly, b.id || `b_${idx}`);
      prepared.jitteredDoorways[idx] = jd;
    }
    return jd;
  }
  let d = prepared.doorways[idx];
  if (d === undefined) {
    const b = prepared.buildings[idx];
    d = computeBuildingDoorwayTick(b.polygon, b.id || `b_${idx}`);
    prepared.doorways[idx] = d;
  }
  return d;
}

function collectStoredStreetBuildings(layout: StreetLayoutScene): StreetBuildingFootprint[] {
  const out: StreetBuildingFootprint[] = [];
  for (let i = 0; i < layout.blocks.length; i += 1) {
    const bList = layout.blocks[i].buildings;
    for (let j = 0; j < bList.length; j += 1) {
      if (bList[j].polygon.length >= 3) out.push(bList[j]);
    }
  }
  const suburbs = layout.suburbZones;
  if (suburbs) {
    for (let i = 0; i < suburbs.length; i += 1) {
      const bList = suburbs[i].buildings;
      for (let j = 0; j < bList.length; j += 1) {
        if (bList[j].polygon.length >= 3) out.push(bList[j]);
      }
    }
  }
  return out;
}

/**
 * Resolves, sorts by `heightTier` (`1 -> 2 -> 3`), and caches flat bboxes for all
 * buildings in a `StreetLayoutScene`. Expensive pitched roof facets, micro-jitter, and
 * doorway geometry are computed lazily on-demand ONLY when LOD 2/3 or SVG needs them,
 * keeping LOD 1 macro overview pan/zoom at 60fps across 6,000–14,000 buildings!
 */
export function getPreparedStreetBuildings(layout: StreetLayoutScene): PreparedStreetBuildings {
  const blocksLen = layout.blocks.length;
  const firstBlockBldgLen = layout.blocks[0]?.buildings.length ?? 0;
  const fineSeed = typeof layout.fineBuildingSeed === 'string' ? layout.fineBuildingSeed : '';
  const cached = preparedBuildingsWeakCache.get(layout);
  if (
    cached &&
    cached.blocksLen === blocksLen &&
    cached.firstBlockBldgLen === firstBlockBldgLen &&
    cached.fineSeed === fineSeed
  ) {
    return cached;
  }

  let source: StreetBuildingFootprint[] = [];
  if (fineSeed.length > 0) {
    const synthesized = synthesizeFineUrbanBuildings(layout, fineSeed);
    if (synthesized && synthesized.buildings.length > 0) {
      source = synthesized.buildings;
    }
  }
  if (source.length === 0) {
    source = collectStoredStreetBuildings(layout);
  }

  // Partition into height tiers 1 -> 2 -> 3 in O(N) without O(N log N) comparison overhead
  const tier1: StreetBuildingFootprint[] = [];
  const tier2: StreetBuildingFootprint[] = [];
  const tier3: StreetBuildingFootprint[] = [];
  for (let i = 0; i < source.length; i += 1) {
    const b = source[i];
    if (b.polygon.length < 3) continue;
    const t = b.heightTier ?? 1;
    if (t === 3) tier3.push(b);
    else if (t === 2) tier2.push(b);
    else tier1.push(b);
  }

  const total = tier1.length + tier2.length + tier3.length;
  const buildings = new Array<StreetBuildingFootprint>(total);
  let cursor = 0;
  const t1Start = cursor;
  for (let i = 0; i < tier1.length; i += 1) buildings[cursor++] = tier1[i];
  const t1End = cursor;
  const t2Start = cursor;
  for (let i = 0; i < tier2.length; i += 1) buildings[cursor++] = tier2[i];
  const t2End = cursor;
  const t3Start = cursor;
  for (let i = 0; i < tier3.length; i += 1) buildings[cursor++] = tier3[i];
  const t3End = cursor;

  const bboxes = new Float32Array(total * 4);
  const facets = new Array<PitchedRoofFacetGeometry | null>(total).fill(null);
  const jitteredFacets = new Array<PitchedRoofFacetGeometry | null>(total).fill(null);
  const jitteredPolys = new Array<Vec2[] | null>(total).fill(null);
  const doorways = new Array<[Vec2, Vec2] | null | undefined>(total);
  const jitteredDoorways = new Array<[Vec2, Vec2] | null | undefined>(total);
  const roofUnitScale = resolveLayoutUnitScale(layout);
  const roofJitterAmp = clampVal(0.14 * roofUnitScale, 0.05, 0.115);

  let allMinX = Infinity;
  let allMinY = Infinity;
  let allMaxX = -Infinity;
  let allMaxY = -Infinity;

  for (let i = 0; i < total; i += 1) {
    const poly = buildings[i].polygon;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let k = 0; k < poly.length; k += 1) {
      const px = poly[k][0];
      const py = poly[k][1];
      if (px < minX) minX = px;
      if (py < minY) minY = py;
      if (px > maxX) maxX = px;
      if (py > maxY) maxY = py;
    }
    const base = i * 4;
    bboxes[base] = minX;
    bboxes[base + 1] = minY;
    bboxes[base + 2] = maxX;
    bboxes[base + 3] = maxY;
    if (minX < allMinX) allMinX = minX;
    if (minY < allMinY) allMinY = minY;
    if (maxX > allMaxX) allMaxX = maxX;
    if (maxY > allMaxY) allMaxY = maxY;
  }

  const allBounds: BBox = Number.isFinite(allMinX)
    ? [allMinX, allMinY, allMaxX, allMaxY]
    : [0, 0, 1600, 1000];
  const spanX = Math.max(1, allBounds[2] - allBounds[0]);
  const spanY = Math.max(1, allBounds[3] - allBounds[1]);
  const gridInvW = BUILDING_GRID_COLS / spanX;
  const gridInvH = BUILDING_GRID_ROWS / spanY;

  let gridBuckets: Int32Array[] | null = null;
  if (total >= 512) {
    const cellCount = BUILDING_GRID_COLS * BUILDING_GRID_ROWS;
    const tempCells: number[][] = new Array(cellCount);
    for (let c = 0; c < cellCount; c += 1) tempCells[c] = [];
    for (let i = 0; i < total; i += 1) {
      const base = i * 4;
      const cx0 = clampVal(Math.floor((bboxes[base] - allBounds[0]) * gridInvW), 0, BUILDING_GRID_COLS - 1);
      const cx1 = clampVal(Math.floor((bboxes[base + 2] - allBounds[0]) * gridInvW), 0, BUILDING_GRID_COLS - 1);
      const cy0 = clampVal(Math.floor((bboxes[base + 1] - allBounds[1]) * gridInvH), 0, BUILDING_GRID_ROWS - 1);
      const cy1 = clampVal(Math.floor((bboxes[base + 3] - allBounds[1]) * gridInvH), 0, BUILDING_GRID_ROWS - 1);
      for (let gy = cy0; gy <= cy1; gy += 1) {
        const rowOff = gy * BUILDING_GRID_COLS;
        for (let gx = cx0; gx <= cx1; gx += 1) {
          tempCells[rowOff + gx].push(i);
        }
      }
    }
    gridBuckets = tempCells.map((arr) => Int32Array.from(arr));
  }

  const prepared: PreparedStreetBuildings = {
    blocksLen,
    firstBlockBldgLen,
    fineSeed,
    unitScale: roofUnitScale,
    buildings,
    jitteredPolys,
    bboxes,
    allBounds,
    gridBuckets,
    gridInvW,
    gridInvH,
    visitStamp: new Uint32Array(total),
    stampCounter: 0,
    facets,
    jitteredFacets,
    doorways,
    jitteredDoorways,
    roofJitterAmp,
    tierRanges: [
      [t1Start, t1End],
      [t2Start, t2End],
      [t3Start, t3End],
    ],
    lod1ByTheme: new Map(),
    lod1ShadowPathChunks: null,
    lod1ShadedPathChunks: null,
  };
  preparedBuildingsWeakCache.set(layout, prepared);
  return prepared;
}

/** Immutable shared state across sequential Canvas 2D city layout passes. */
export interface StreetCanvasPassContext {
  ctx: CanvasRenderingContext2D;
  layout: StreetLayoutScene;
  theme: ThemeTokens;
  options: RenderStreetLayoutOptions;
  palette: StreetLayoutPalette;
  scaleComp: number;
  viewportScale: number;
  labelZoom: number;
  unitScale: number;
  labelScaleComp: number;
  w: number;
  h: number;
  bg: string;
  isUnderworld: boolean;
  isUpperTier: boolean;
  wallRings: readonly StreetWallRing[];
  suburbZones: NonNullable<StreetLayoutScene['suburbZones']>;
  hasExplicitTrees: boolean;
  p11: WallCourtyardThemeColors;
  lod: StreetZoomLodState;
  waterCache: PreparedWaterDetailCache;
  preparedBlocks: PreparedStreetBlocks;
  landmarks: readonly RenderedCityLandmark[];
}

/** Shared state across sequential true-vector SVG city layout layer emitters. */
export interface StreetSvgPassContext {
  layout: StreetLayoutScene;
  theme: ThemeTokens;
  fmt: (n: number) => string;
  options: BuildStreetLayoutSvgOptions;
  palette: StreetLayoutPalette;
  unitScale: number;
  lod: StreetZoomLodState;
  parts: string[];
  wallRings: readonly StreetWallRing[];
  suburbZones: NonNullable<StreetLayoutScene['suburbZones']>;
  hasExplicitTrees: boolean;
  p11: WallCourtyardThemeColors;
  landmarks: readonly RenderedCityLandmark[];
}
