/**
 * World Map Studio — Cartographic Multi-Tier Settlement & Rural Street Layout Renderer
 *
 * Pure TypeScript, zero React / DOM dependencies (SVG path builder is 100% headless).
 * Renders structured city / port / rural village / multi-tier citadel / stacked-deck /
 * subterranean underworld street plans (`scene.streetLayout`) across all 4 built-in themes
 * (`parchment-fantasy`, `modern-atlas`, `dark-tactical`, `tracing-overlay`) with exact
 * Canvas 2D <-> SVG visual parity:
 *   0. Tiered-citadel aerial mist, lower-tier shadow silhouette & 3D stepped stone cliff
 *      escarpment (`tierMeta`), or subterranean dark cavern substrate with warm torchlight
 *   1. Plowed agricultural parcels (`kind === 'farm'`) with boundary-aligned furrow lines
 *   2. Rivers, canals, harbors, ponds (`waterFeatures`) + wooden piers (`piers`)
 *   3. Functional district blocks (`plaza`, `core`, `commercial`, `residential`, `workshop`, `dock`, `park`)
 *   4. Building footprints (`buildings`) with SE drop shadows, heightTier 1/2/3 roofs & ridge detail
 *   5. Multi-hierarchy streets (`dirt_path` -> `alley` -> `street` -> `arterial` -> `rail`)
 *   6. Stone arch bridges (`waterFeatures[].bridges`) spanning cleanly above waterways
 *   7. 16-category RPG composite landmarks (`landmarks`) with courtyards, side wings, main hall
 *      volumes, category-tailored roof ornamentation, pure-vector micro-badges & haloed titles
 *   8. Outer stone fortifications (`wall`, strictly omitted for `'rural_village'`) with bastions
 *      and cleanly carved gate openings + gatehouse arches (`gate` / `rail_gate` / `harbor_gate`)
 *   9. Vertical connectivity facilities (`verticalLinks`: stairway / elevator / ramp / portal)
 *  10. Upright tangent-aligned curved street name typography (`(-90°, +90°]`) with collision avoidance
 */

import type {
  BBox,
  BoundaryAnchor,
  CityLandmarkCategory,
  CityLandmarkRingHint,
  CityLandmarkSize,
  CityUrbanZoneArchetype,
  RenderedCityLandmark,
  StreetBlockKind,
  StreetBlockZone,
  StreetBuildingFootprint,
  StreetLayoutScene,
  StreetMarketStall,
  StreetSegment,
  StreetTreeDot,
  StreetVerticalLink,
  StreetWallGate,
  StreetWallRing,
  StreetWaterFeature,
  ThemeTokens,
  Vec2,
} from '../schema';
import { synthesizeFineUrbanBuildings } from '../generators/settlementStreetGenerator';
import {
  offsetPolyline,
  sampleRouteAlongArc,
  smoothRoutePolyline,
} from './drawRoutes';
import { estimateTextWidth } from './labels';
import {
  CLASSICAL_SERIF_FONT,
  blendHexColors,
  clampPointInsideRing,
  clampSegmentEndpointsInsideRing,
  computeBridgeDimensions,
  computeBuildingDoorwayTick,
  computeDockedSailboats,
  computeFarmFurrowControl,
  computeFarmHedgerowDots,
  computeFarmOrchardTrees,
  computeMonumentalBridgeGeometry,
  computePitchedRoofFacets,
  computeQuayMasonryDetails,
  computeRoofTileHatchSegments,
  computeSandbarStipples,
  computeTreeCanopyLobes,
  computeWaterRippleSegments,
  derivePitchedRoofColors,
  EMPTY_LABEL_OBSTACLE_FIELD,
  enforceCopperplateLightLuminance,
  extractWaterLandShorelines,
  isElevatedMonumentalStreet,
  jitterClosedRing,
  jitterPolyline,
  orientedLabelHitsBridge,
  orientedLabelHitsWall,
  orientedLabelHitsWater,
  orientedLabelRoofHits,
  orientRingForNonZero,
  resolveDistrictLabelTracking,
  resolveRingAwareRoofColor,
  resolveStreetWallRings,
  resolveStreetZoomLod,
  resolveWallRingRole,
  solveMegacityLabels,
  solveStreetLayoutBoundaryAnchorPlaques,
  type DockedSailboat,
  type LabelObstacleField,
  type MegacityLabelSolution,
  type OrchardTreeDot,
  type OrientedLabelBox,
  type PitchedRoofFacetGeometry,
  type PitchedRoofShadingColors,
  type PlacedDistrictLabelItem,
  type PlacedVerticalLinkPillItem,
  type QuayMasonryDetails,
} from './streetLayoutGeometry';

/**
 * Blink Canvas2D has an O(N^2) bug in `closePath()` when thousands of subpaths are
 * accumulated into a single `beginPath()` before `fill()`/`stroke()`. Flushing every
 * 128 polygons/items yields a ~73x speedup with 100% pixel-identical output!
 */
const CANVAS_PATH_CHUNK = 128;

export interface StreetLayoutPalette {
  ground: string;
  outerMeadow: string;
  farmFills: readonly string[];
  farmFurrow: string;
  farmBorder: string;
  microContourMinor: string;
  microContourIndex: string;
  suburbFill: string;
  suburbStroke: string;
  waterFill: string;
  waterShallow: string;
  waterStroke: string;
  waterCurrent: string;
  moatFill: string;
  moatShallow: string;
  moatStroke: string;
  moatShimmer: string;
  pierFill: string;
  pierStroke: string;
  pierPlank: string;
  sailHull: string;
  sailHullStroke: string;
  sailCanvas: string;
  sailCanvasStroke: string;
  sailWake: string;
  bridgeDeck: string;
  bridgeParapet: string;
  bridgeShadow: string;
  blockFills: Record<StreetBlockKind, string>;
  blockStroke: string;
  parkTreeFill: string;
  parkTreeStroke: string;
  treeShadow: string;
  treeCanopyDark: string;
  treeCanopyMid: string;
  treeCanopyLight: string;
  treeAvenueFill: string;
  treeStroke: string;
  stallStripeAlt: string;
  stallStroke: string;
  buildingShadow: string;
  buildingContactShadow: string;
  buildingStroke: string;
  buildingRidge: string;
  roofByTier: Record<1 | 2 | 3, string>;
  roofWorkshop: string;
  roofDock: string;
  arterialCasing: string;
  arterialFill: string;
  streetCasing: string;
  streetFill: string;
  alleyCasing: string;
  alleyFill: string;
  passageCasing: string;
  passageFill: string;
  dirtBed: string;
  dirtVerge: string;
  railBallast: string;
  railColor: string;
  railTieColor: string;
  wallShadow: string;
  wallOuter: string;
  wallCore: string;
  wallCrest: string;
  towerFill: string;
  towerStroke: string;
  innerWallOuter: string;
  innerWallCore: string;
  innerWallCrest: string;
  innerTowerFill: string;
  innerTowerStroke: string;
  palaceWallOuter: string;
  palaceWallCore: string;
  palaceWallCrest: string;
  palaceTowerFill: string;
  palaceTowerStroke: string;
  gateFill: string;
  gateStroke: string;
  railGateAccent: string;
  harborGateAccent: string;
  /* Phase 6 multi-tier terrace, underworld, landmark & street typography tokens */
  terraceOuterBackdrop: string;
  terraceLowerShadowFill: string;
  terraceLowerShadowStroke: string;
  terraceCliffShadow: string;
  terraceSlopeFill: string;
  terraceSlopeHachure: string;
  terraceRimHighlight: string;
  terraceRimShadow: string;
  torchGlow: string;
  landmarkCourtyardFill: string;
  landmarkCourtyardStroke: string;
  landmarkLabelFill: string;
  landmarkLabelHalo: string;
  leaderLineStroke: string;
  leaderLineHalo: string;
  districtLabelFill: string;
  districtLabelHalo: string;
  streetLabelFill: string;
  streetLabelHalo: string;
  verticalLinkBg: string;
  verticalLinkStroke: string;
  verticalLinkText: string;
  verticalLinkAccent: string;
  isUnderworld: boolean;
}

const SAFE_COLOR_RE =
  /^(?:#[0-9a-fA-F]{3,8}|rgba?\(\s*[\d.,\s%]+\)|hsla?\(\s*[\d.,\s%deg]+\)|[a-zA-Z]{3,20})$/;

function safeColor(color: string | undefined, fallback: string): string {
  if (!color) return fallback;
  const trimmed = color.trim();
  return SAFE_COLOR_RE.test(trimmed) ? trimmed : fallback;
}

function deterministicHash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function clampVal(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

/**
 * Computes the physical unit scale factor relative to legacy ~2.0 m/u layouts so
 * architectural strokes, wall bastions, gatehouses, shadows, alleys, and stalls stay
 * refined at `metersPerUnit = 5.0` (megacity) while remaining 100% identical for
 * legacy layouts without `metersPerUnit`.
 */
function resolveLayoutUnitScale(
  layout?: Pick<StreetLayoutScene, 'metersPerUnit'> | null,
): number {
  const mpu = layout?.metersPerUnit;
  if (typeof mpu === 'number' && Number.isFinite(mpu) && mpu > 0) {
    return clampVal(2.0 / mpu, 0.34, 1.35);
  }
  return 1;
}

/**
 * Computes world-space typography/badge scaling so landmark badges, titles,
 * vertical-link pills, and street names remain crisp (~14–24 CSS px) up to 24x zoom
 * without ballooning over surrounding buildings, while remaining 1.0 at <= 1.25x.
 */
function resolveStreetLabelScaleComp(
  viewportScale: number | undefined,
  fallbackScaleComp: number,
): number {
  if (
    typeof viewportScale !== 'number' ||
    !Number.isFinite(viewportScale) ||
    viewportScale <= 1.25
  ) {
    return fallbackScaleComp;
  }
  return clampVal(1 / Math.pow(viewportScale, 0.72), 0.095, fallbackScaleComp);
}

const BUILDING_GRID_COLS = 24;
const BUILDING_GRID_ROWS = 16;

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
}

interface PreparedWaterDetailCache {
  ripplesById: Map<string, Vec2[][]>;
  sandbarStipplesByKey: Map<string, OrchardTreeDot[]>;
  jitteredPolys: Vec2[][] | null;
  landShorelines: Vec2[][][] | null;
  quayDetailsById: Map<string, QuayMasonryDetails>;
  dockedBoats: DockedSailboat[] | null;
}

interface PreparedCasedStreetTier {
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
const preparedLabelWeakCache = new WeakMap<StreetLayoutScene, PreparedLabelCache>();

function canUseBrowserPath2D(ctx: CanvasRenderingContext2D): boolean {
  return (
    typeof Path2D === 'function' &&
    typeof HTMLCanvasElement !== 'undefined' &&
    ctx.canvas instanceof HTMLCanvasElement
  );
}

function getPreparedWaterCache(layout: StreetLayoutScene): PreparedWaterDetailCache {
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

function getPreparedStreetNetwork(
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

function getPreparedStreetBlocks(layout: StreetLayoutScene): PreparedStreetBlocks {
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

function getLod1ThemeBuildingCache(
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

function ensureLod1ShadowPathChunks(prepared: PreparedStreetBuildings): Path2DChunk[] {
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

function ensureLod1FillPathChunks(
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

function getBuildingJitteredPoly(prepared: PreparedStreetBuildings, idx: number): Vec2[] {
  let j = prepared.jitteredPolys[idx];
  if (!j) {
    const b = prepared.buildings[idx];
    j = jitterClosedRing(b.polygon, b.id || `b_${idx}`, prepared.roofJitterAmp, 24);
    prepared.jitteredPolys[idx] = j;
  }
  return j;
}

function getBuildingFacets(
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

function getBuildingDoorway(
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
function getPreparedStreetBuildings(layout: StreetLayoutScene): PreparedStreetBuildings {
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
  };
  preparedBuildingsWeakCache.set(layout, prepared);
  return prepared;
}

/**
 * Returns true when the street layout represents an underground / underworld floor
 * (`zIndex < 0` or `role === 'underworld'`).
 */
export function isUnderworldStreetLayout(
  layout?: Pick<StreetLayoutScene, 'tierMeta'> | null,
): boolean {
  if (!layout?.tierMeta) return false;
  return layout.tierMeta.zIndex < 0 || layout.tierMeta.role === 'underworld';
}

/**
 * Returns true when the street layout is a mid/upper stepped citadel terrace
 * (`stackMode === 'tiered_citadel'`, `radiusRatio < 0.98`, and has a valid `terraceOuterRing`).
 */
export function isUpperTieredCitadel(
  layout?: Pick<StreetLayoutScene, 'tierMeta'> | null,
): boolean {
  const tm = layout?.tierMeta;
  if (!tm) return false;
  return (
    tm.stackMode === 'tiered_citadel' &&
    tm.zIndex >= 0 &&
    tm.role !== 'underworld' &&
    tm.radiusRatio < 0.98 &&
    Array.isArray(tm.terraceOuterRing) &&
    tm.terraceOuterRing.length >= 3
  );
}

/**
 * Resolves a cohesive, high-legibility cartographic street/building palette
 * tailored to each of the 4 themes, the settlement style, and vertical tier role.
 */
export function getStreetLayoutPalette(
  theme: ThemeTokens,
  layout?: Pick<StreetLayoutScene, 'style' | 'groundTint' | 'tierMeta'>,
): StreetLayoutPalette {
  const isRural = layout?.style === 'rural_village';

  // Dedicated atmospheric subterranean cavern / catacomb palette for B1 / underworld layers
  if (isUnderworldStreetLayout(layout)) {
    const isTracing = theme.id === 'tracing-overlay';
    const isDarkTheme = theme.isDark;
    const baseGround = isTracing ? '#242731' : isDarkTheme ? '#131622' : '#1b1722';
    const outerCavern = isTracing ? '#1a1d26' : isDarkTheme ? '#0a0d16' : '#110e17';
    return {
      ground: baseGround,
      outerMeadow: outerCavern,
      farmFills: ['#24202f', '#21262d', '#28222d', '#1f232c', '#262333', '#23272b'],
      farmFurrow: 'rgba(217, 165, 108, 0.14)',
      farmBorder: 'rgba(148, 163, 184, 0.2)',
      microContourMinor: 'rgba(214, 178, 128, 0.14)',
      microContourIndex: 'rgba(232, 194, 138, 0.24)',
      suburbFill: 'rgba(38, 32, 48, 0.72)',
      suburbStroke: 'rgba(217, 163, 102, 0.18)',
      waterFill: '#0e3247',
      waterShallow: '#164e63',
      waterStroke: '#2dd4bf',
      waterCurrent: 'rgba(94, 234, 212, 0.42)',
      moatFill: '#0b293b',
      moatShallow: '#164e63',
      moatStroke: '#2dd4bf',
      moatShimmer: 'rgba(94, 234, 212, 0.36)',
      pierFill: '#4a3a2f',
      pierStroke: '#d99b54',
      pierPlank: 'rgba(254, 215, 170, 0.24)',
      sailHull: '#6b4f3a',
      sailHullStroke: '#d99b54',
      sailCanvas: '#e2d7c5',
      sailCanvasStroke: '#6b4f3a',
      sailWake: 'rgba(94, 234, 212, 0.28)',
      bridgeDeck: '#43384a',
      bridgeParapet: '#e5a95c',
      bridgeShadow: 'rgba(4, 3, 9, 0.68)',
      blockFills: {
        core: '#2c2536',
        commercial: '#2a2433',
        residential: '#231f2c',
        workshop: '#26232f',
        farm: '#22242a',
        dock: '#1d2936',
        plaza: '#32293b',
        park: '#1b2f2c',
      },
      blockStroke: 'rgba(217, 163, 102, 0.22)',
      parkTreeFill: '#234a46',
      parkTreeStroke: '#5eead4',
      treeShadow: 'rgba(3, 2, 8, 0.52)',
      treeCanopyDark: '#163835',
      treeCanopyMid: '#23524c',
      treeCanopyLight: '#34736b',
      treeAvenueFill: '#285e57',
      treeStroke: '#5eead4',
      stallStripeAlt: '#e7decb',
      stallStroke: '#1a1423',
      buildingShadow: 'rgba(3, 2, 8, 0.68)',
      buildingContactShadow: 'rgba(2, 1, 6, 0.42)',
      buildingStroke: '#7a88a0',
      buildingRidge: 'rgba(148, 163, 184, 0.28)',
      roofByTier: {
        1: '#2a2e3d',
        2: '#313649',
        3: '#3b4258',
      },
      roofWorkshop: '#2d3342',
      roofDock: '#263445',
      arterialCasing: '#56c2b4',
      arterialFill: '#3b4254',
      streetCasing: '#d6a05c',
      streetFill: '#343a4b',
      alleyCasing: '#7e8da6',
      alleyFill: '#2c3140',
      passageCasing: '#64748b',
      passageFill: '#262b38',
      dirtBed: '#382d26',
      dirtVerge: 'rgba(234, 179, 108, 0.48)',
      railBallast: '#272330',
      railColor: '#f59e0b',
      railTieColor: '#92613a',
      wallShadow: 'rgba(3, 2, 8, 0.72)',
      wallOuter: '#0d0a12',
      wallCore: '#5c4e66',
      wallCrest: '#e5a95c',
      towerFill: '#4a3d54',
      towerStroke: '#f5c27a',
      innerWallOuter: '#09060e',
      innerWallCore: '#6c5a7a',
      innerWallCrest: '#fbbf24',
      innerTowerFill: '#5a4a68',
      innerTowerStroke: '#fde68a',
      palaceWallOuter: '#1c1115',
      palaceWallCore: '#6b423f',
      palaceWallCrest: '#bfa06a',
      palaceTowerFill: '#784b47',
      palaceTowerStroke: '#d4be8d',
      gateFill: '#2a2130',
      gateStroke: '#f59e0b',
      railGateAccent: '#fbbf24',
      harborGateAccent: '#2dd4bf',
      terraceOuterBackdrop: outerCavern,
      terraceLowerShadowFill: 'rgba(15, 23, 42, 0.35)',
      terraceLowerShadowStroke: 'rgba(148, 163, 184, 0.25)',
      terraceCliffShadow: 'rgba(2, 2, 8, 0.65)',
      terraceSlopeFill: '#2c2536',
      terraceSlopeHachure: 'rgba(226, 200, 160, 0.26)',
      terraceRimHighlight: '#f5c27a',
      terraceRimShadow: '#0d0a12',
      torchGlow: 'rgba(94, 234, 212, 0.16)',
      landmarkCourtyardFill: '#342c3e',
      landmarkCourtyardStroke: '#d4a36a',
      landmarkLabelFill: '#fef3c7',
      landmarkLabelHalo: 'rgba(12, 9, 18, 0.92)',
      leaderLineStroke: '#fbbf24',
      leaderLineHalo: 'rgba(12, 9, 18, 0.85)',
      districtLabelFill: 'rgba(253, 230, 138, 0.64)',
      districtLabelHalo: 'rgba(12, 9, 18, 0.78)',
      streetLabelFill: '#fde68a',
      streetLabelHalo: 'rgba(14, 11, 20, 0.88)',
      verticalLinkBg: '#231d2e',
      verticalLinkStroke: '#f59e0b',
      verticalLinkText: '#fef3c7',
      verticalLinkAccent: '#fbbf24',
      isUnderworld: true,
    };
  }

  if (theme.id === 'dark-tactical') {
    // Dark slate-indigo & antique gold copperplate engraving (zero neon cyan!)
    const defaultGround = isRural ? '#1a2328' : '#161e2b';
    return {
      ground: defaultGround,
      outerMeadow: '#101620',
      farmFills: ['#1e2a26', '#212d26', '#252c24', '#1d2727', '#262b23', '#1e2829'],
      farmFurrow: 'rgba(196, 174, 128, 0.14)',
      farmBorder: 'rgba(198, 168, 112, 0.24)',
      microContourMinor: 'rgba(198, 168, 112, 0.16)',
      microContourIndex: 'rgba(216, 186, 126, 0.28)',
      suburbFill: 'rgba(28, 36, 48, 0.78)',
      suburbStroke: 'rgba(198, 168, 112, 0.24)',
      waterFill: '#1c3342',
      waterShallow: '#284556',
      waterStroke: '#8ca3b0',
      waterCurrent: 'rgba(214, 184, 122, 0.26)',
      moatFill: '#182c3a',
      moatShallow: '#243f50',
      moatStroke: '#879da9',
      moatShimmer: 'rgba(214, 184, 122, 0.28)',
      pierFill: '#4d4134',
      pierStroke: '#b89862',
      pierPlank: 'rgba(232, 212, 168, 0.26)',
      sailHull: '#5c4a38',
      sailHullStroke: '#c4a468',
      sailCanvas: '#dfd3b8',
      sailCanvasStroke: '#463829',
      sailWake: 'rgba(214, 184, 122, 0.24)',
      bridgeDeck: '#363b47',
      bridgeParapet: '#c2a062',
      bridgeShadow: 'rgba(4, 7, 14, 0.58)',
      blockFills: {
        core: '#283142',
        commercial: '#242c3c',
        residential: '#1e2634',
        workshop: '#232833',
        farm: '#1f2b25',
        dock: '#1f2c38',
        plaza: '#2c3546',
        park: '#1e3026',
      },
      blockStroke: 'rgba(198, 168, 112, 0.22)',
      parkTreeFill: '#2f4d3b',
      parkTreeStroke: '#9bb087',
      treeShadow: 'rgba(4, 7, 14, 0.52)',
      treeCanopyDark: '#1f362a',
      treeCanopyMid: '#2d4b39',
      treeCanopyLight: '#43664f',
      treeAvenueFill: '#32523f',
      treeStroke: 'rgba(182, 168, 124, 0.52)',
      stallStripeAlt: '#d4c6a8',
      stallStroke: '#121822',
      buildingShadow: 'rgba(4, 7, 14, 0.56)',
      buildingContactShadow: 'rgba(3, 5, 11, 0.36)',
      buildingStroke: '#9e8962',
      buildingRidge: 'rgba(222, 198, 144, 0.36)',
      roofByTier: {
        1: '#354052',
        2: '#464d5e',
        3: '#7e5144',
      },
      roofWorkshop: '#3b434f',
      roofDock: '#384654',
      arterialCasing: '#9a7f4e',
      arterialFill: '#2c3648',
      streetCasing: '#6e5e44',
      streetFill: '#232d3d',
      alleyCasing: '#4a4742',
      alleyFill: '#1d2635',
      passageCasing: '#3e3d3c',
      passageFill: '#1a2330',
      dirtBed: '#383226',
      dirtVerge: 'rgba(198, 174, 128, 0.42)',
      railBallast: '#1e2634',
      railColor: '#c2a062',
      railTieColor: '#7a633d',
      wallShadow: 'rgba(4, 7, 14, 0.52)',
      wallOuter: '#0e141f',
      wallCore: '#5c544b',
      wallCrest: '#bba882',
      towerFill: '#675e53',
      towerStroke: '#c9b58d',
      innerWallOuter: '#0a0f18',
      innerWallCore: '#675d52',
      innerWallCrest: '#c6b28a',
      innerTowerFill: '#72675a',
      innerTowerStroke: '#d4c19a',
      palaceWallOuter: '#141118',
      palaceWallCore: '#716556',
      palaceWallCrest: '#d6c192',
      palaceTowerFill: '#7c6e5e',
      palaceTowerStroke: '#dfd0a8',
      gateFill: '#232c3b',
      gateStroke: '#c8a566',
      railGateAccent: '#d4b375',
      harborGateAccent: '#7fa1b0',
      terraceOuterBackdrop: '#0c121c',
      terraceLowerShadowFill: 'rgba(30, 41, 59, 0.36)',
      terraceLowerShadowStroke: 'rgba(198, 168, 112, 0.32)',
      terraceCliffShadow: 'rgba(4, 7, 14, 0.64)',
      terraceSlopeFill: '#273040',
      terraceSlopeHachure: 'rgba(198, 168, 112, 0.32)',
      terraceRimHighlight: '#d4b375',
      terraceRimShadow: '#0a0f18',
      torchGlow: 'rgba(212, 166, 92, 0.16)',
      landmarkCourtyardFill: '#262f40',
      landmarkCourtyardStroke: '#9c804e',
      landmarkLabelFill: '#f2e5c6',
      landmarkLabelHalo: 'rgba(14, 19, 29, 0.94)',
      leaderLineStroke: '#c8a566',
      leaderLineHalo: 'rgba(14, 19, 29, 0.88)',
      districtLabelFill: 'rgba(222, 198, 148, 0.82)',
      districtLabelHalo: 'rgba(14, 19, 29, 0.86)',
      streetLabelFill: '#dac496',
      streetLabelHalo: 'rgba(14, 19, 29, 0.92)',
      verticalLinkBg: '#1c2535',
      verticalLinkStroke: '#c8a566',
      verticalLinkText: '#f2e5c6',
      verticalLinkAccent: '#c8a566',
      isUnderworld: false,
    };
  }

  if (theme.id === 'modern-atlas') {
    const defaultGround = isRural ? '#edf2e1' : '#f1f3ef';
    return {
      ground:
        layout?.groundTint && isRural
          ? safeColor(layout.groundTint, defaultGround)
          : defaultGround,
      outerMeadow: '#e4ecd6',
      farmFills: ['#d9e2cf', '#e4e0cd', '#cfd8c1', '#ded8c7', '#d4decb', '#e2decb'],
      farmFurrow: 'rgba(98, 114, 84, 0.18)',
      farmBorder: 'rgba(104, 118, 90, 0.30)',
      microContourMinor: 'rgba(116, 108, 92, 0.22)',
      microContourIndex: 'rgba(96, 86, 68, 0.34)',
      suburbFill: 'rgba(232, 235, 226, 0.82)',
      suburbStroke: 'rgba(100, 116, 139, 0.26)',
      waterFill: '#98b4c4',
      waterShallow: '#b5cbd8',
      waterStroke: '#597687',
      waterCurrent: 'rgba(68, 96, 112, 0.28)',
      moatFill: '#93b0c0',
      moatShallow: '#b4cbd8',
      moatStroke: '#577385',
      moatShimmer: 'rgba(68, 96, 112, 0.30)',
      pierFill: '#a89074',
      pierStroke: '#574736',
      pierPlank: 'rgba(87, 71, 54, 0.32)',
      sailHull: '#7b5c42',
      sailHullStroke: '#3f2e1f',
      sailCanvas: '#ffffff',
      sailCanvasStroke: '#64748b',
      sailWake: 'rgba(255, 255, 255, 0.56)',
      bridgeDeck: '#f8fafc',
      bridgeParapet: '#475569',
      bridgeShadow: 'rgba(15, 23, 42, 0.2)',
      blockFills: {
        core: '#ece5d8',
        commercial: '#f2e8da',
        residential: '#eaece7',
        workshop: '#e2e6eb',
        farm: '#d9e2cf',
        dock: '#dfe6ed',
        plaza: '#e4e7ec',
        park: '#c4dfb7',
      },
      blockStroke: 'rgba(100, 116, 139, 0.28)',
      parkTreeFill: 'rgba(134, 156, 118, 0.72)',
      parkTreeStroke: 'rgba(82, 102, 70, 0.42)',
      treeShadow: 'rgba(42, 48, 42, 0.14)',
      treeCanopyDark: 'rgba(112, 134, 96, 0.58)',
      treeCanopyMid: 'rgba(134, 156, 118, 0.72)',
      treeCanopyLight: 'rgba(166, 184, 148, 0.64)',
      treeAvenueFill: 'rgba(128, 150, 112, 0.70)',
      treeStroke: 'rgba(80, 98, 68, 0.40)',
      stallStripeAlt: '#f8f5ee',
      stallStroke: '#645c52',
      buildingShadow: 'rgba(48, 46, 42, 0.14)',
      buildingContactShadow: 'rgba(38, 34, 28, 0.16)',
      buildingStroke: '#64594d',
      buildingRidge: 'rgba(255, 252, 245, 0.46)',
      roofByTier: {
        1: '#c6a284',
        2: '#bb8d6c',
        3: '#b48766',
      },
      roofWorkshop: '#998879',
      roofDock: '#a1907f',
      arterialCasing: '#8e7f6b',
      arterialFill: '#fcfaf2',
      streetCasing: '#a59e92',
      streetFill: '#ffffff',
      alleyCasing: '#c6c2b9',
      alleyFill: '#f7f6f2',
      passageCasing: '#d2cfc7',
      passageFill: '#faf9f5',
      dirtBed: '#e2d7be',
      dirtVerge: '#968466',
      railBallast: '#d6dce3',
      railColor: theme.routes.railwayColor,
      railTieColor: theme.routes.railwayTieColor,
      wallShadow: 'rgba(48, 42, 36, 0.18)',
      wallOuter: '#56493d',
      wallCore: '#9c8b76',
      wallCrest: '#cbc0ad',
      towerFill: '#8d7d6a',
      towerStroke: '#4d4135',
      innerWallOuter: '#4f4338',
      innerWallCore: '#8e7d69',
      innerWallCrest: '#c0b4a1',
      innerTowerFill: '#837360',
      innerTowerStroke: '#483c31',
      palaceWallOuter: '#524538',
      palaceWallCore: '#988670',
      palaceWallCrest: '#c8b899',
      palaceTowerFill: '#8e7c67',
      palaceTowerStroke: '#4d4034',
      gateFill: '#f8fafc',
      gateStroke: '#334155',
      railGateAccent: '#1f2937',
      harborGateAccent: '#0369a1',
      terraceOuterBackdrop: '#dde4ec',
      terraceLowerShadowFill: 'rgba(100, 116, 139, 0.18)',
      terraceLowerShadowStroke: 'rgba(71, 85, 105, 0.34)',
      terraceCliffShadow: 'rgba(15, 23, 42, 0.28)',
      terraceSlopeFill: '#cbd5e1',
      terraceSlopeHachure: 'rgba(51, 65, 85, 0.38)',
      terraceRimHighlight: '#ffffff',
      terraceRimShadow: '#334155',
      torchGlow: 'rgba(245, 158, 11, 0.15)',
      landmarkCourtyardFill: '#e8ecf2',
      landmarkCourtyardStroke: '#64748b',
      landmarkLabelFill: '#0f172a',
      landmarkLabelHalo: 'rgba(255, 255, 255, 0.94)',
      leaderLineStroke: '#334155',
      leaderLineHalo: 'rgba(255, 255, 255, 0.92)',
      districtLabelFill: 'rgba(51, 65, 85, 0.56)',
      districtLabelHalo: 'rgba(255, 255, 255, 0.85)',
      streetLabelFill: '#1e293b',
      streetLabelHalo: 'rgba(255, 255, 255, 0.9)',
      verticalLinkBg: '#ffffff',
      verticalLinkStroke: '#334155',
      verticalLinkText: '#0f172a',
      verticalLinkAccent: '#0284c7',
      isUnderworld: false,
    };
  }

  if (theme.id === 'tracing-overlay') {
    const defaultGround = isRural ? '#f5f6ef' : '#f8f7f3';
    return {
      ground: defaultGround,
      outerMeadow: '#f1f3ea',
      farmFills: ['#ecefe5', '#f1f0e8', '#e7ece2', '#edeae1', '#eaeee6', '#f0ede4'],
      farmFurrow: 'rgba(100, 116, 139, 0.15)',
      farmBorder: 'rgba(100, 116, 139, 0.26)',
      microContourMinor: 'rgba(100, 116, 139, 0.18)',
      microContourIndex: 'rgba(71, 85, 105, 0.28)',
      suburbFill: 'rgba(241, 243, 245, 0.78)',
      suburbStroke: 'rgba(100, 116, 139, 0.28)',
      waterFill: '#dbeafe',
      waterShallow: '#eff6ff',
      waterStroke: '#2563eb',
      waterCurrent: 'rgba(37, 99, 235, 0.25)',
      moatFill: '#dbeafe',
      moatShallow: '#eff6ff',
      moatStroke: '#3b82f6',
      moatShimmer: 'rgba(255, 255, 255, 0.65)',
      pierFill: '#e2e8f0',
      pierStroke: '#334155',
      pierPlank: 'rgba(51, 65, 85, 0.28)',
      sailHull: '#94a3b8',
      sailHullStroke: '#334155',
      sailCanvas: '#ffffff',
      sailCanvasStroke: '#334155',
      sailWake: 'rgba(37, 99, 235, 0.2)',
      bridgeDeck: '#ffffff',
      bridgeParapet: '#334155',
      bridgeShadow: 'rgba(15, 23, 42, 0.14)',
      blockFills: {
        core: '#f1efe9',
        commercial: '#f4f2ec',
        residential: '#f3f4f6',
        workshop: '#eceff3',
        farm: '#eef2e5',
        dock: '#edf2f7',
        plaza: '#e9edf2',
        park: '#e4efe3',
      },
      blockStroke: 'rgba(71, 85, 105, 0.3)',
      parkTreeFill: '#cde2cd',
      parkTreeStroke: '#475569',
      treeShadow: 'rgba(15, 23, 42, 0.1)',
      treeCanopyDark: '#b8d3b8',
      treeCanopyMid: '#cde2cd',
      treeCanopyLight: '#e0efe0',
      treeAvenueFill: '#c7dec7',
      treeStroke: '#475569',
      stallStripeAlt: '#ffffff',
      stallStroke: '#334155',
      buildingShadow: 'rgba(15, 23, 42, 0.12)',
      buildingContactShadow: 'rgba(15, 23, 42, 0.12)',
      buildingStroke: '#334155',
      buildingRidge: 'rgba(255, 255, 255, 0.58)',
      roofByTier: {
        1: '#e8edf2',
        2: '#d5dde6',
        3: '#b9c6d4',
      },
      roofWorkshop: '#dce2e9',
      roofDock: '#e2e6eb',
      arterialCasing: '#475569',
      arterialFill: '#ffffff',
      streetCasing: '#64748b',
      streetFill: '#ffffff',
      alleyCasing: '#94a3b8',
      alleyFill: '#f8fafc',
      passageCasing: '#cbd5e1',
      passageFill: '#f8fafc',
      dirtBed: '#ece6d8',
      dirtVerge: '#7c6f59',
      railBallast: '#e2e8f0',
      railColor: theme.routes.railwayColor,
      railTieColor: theme.routes.railwayTieColor,
      wallShadow: 'rgba(15, 23, 42, 0.16)',
      wallOuter: '#1e293b',
      wallCore: '#f8fafc',
      wallCrest: '#475569',
      towerFill: '#e2e8f0',
      towerStroke: '#0f172a',
      innerWallOuter: '#0f172a',
      innerWallCore: '#e2e8f0',
      innerWallCrest: '#334155',
      innerTowerFill: '#cbd5e1',
      innerTowerStroke: '#0f172a',
      palaceWallOuter: '#1e293b',
      palaceWallCore: '#cbd5e1',
      palaceWallCrest: '#9a7e4a',
      palaceTowerFill: '#dde3eb',
      palaceTowerStroke: '#334155',
      gateFill: '#ffffff',
      gateStroke: '#1e293b',
      railGateAccent: '#0f172a',
      harborGateAccent: '#0369a1',
      terraceOuterBackdrop: '#eceff3',
      terraceLowerShadowFill: 'rgba(100, 116, 139, 0.14)',
      terraceLowerShadowStroke: 'rgba(71, 85, 105, 0.32)',
      terraceCliffShadow: 'rgba(15, 23, 42, 0.2)',
      terraceSlopeFill: '#dde3eb',
      terraceSlopeHachure: 'rgba(51, 65, 85, 0.32)',
      terraceRimHighlight: '#ffffff',
      terraceRimShadow: '#1e293b',
      torchGlow: 'rgba(217, 119, 6, 0.12)',
      landmarkCourtyardFill: '#eef1f5',
      landmarkCourtyardStroke: '#475569',
      landmarkLabelFill: '#0f172a',
      landmarkLabelHalo: 'rgba(255, 255, 255, 0.96)',
      leaderLineStroke: '#334155',
      leaderLineHalo: 'rgba(255, 255, 255, 0.96)',
      districtLabelFill: 'rgba(51, 65, 85, 0.54)',
      districtLabelHalo: 'rgba(255, 255, 255, 0.92)',
      streetLabelFill: '#334155',
      streetLabelHalo: 'rgba(255, 255, 255, 0.92)',
      verticalLinkBg: '#ffffff',
      verticalLinkStroke: '#1e293b',
      verticalLinkText: '#0f172a',
      verticalLinkAccent: '#2563eb',
      isUnderworld: false,
    };
  }

  // Default: parchment-fantasy (Ruthless Minimalist Vintage Copperplate Watercolor)
  const defaultGround = isRural ? '#e9dec2' : '#f0e6ce';
  return {
    ground: layout?.groundTint ? safeColor(layout.groundTint, defaultGround) : defaultGround,
    outerMeadow: '#e4d8b9',
    farmFills: ['#e1d7ba', '#cfd6b7', '#d6d4b7', '#dcd0b1', '#c8d1b0', '#dad3b2'],
    farmFurrow: 'rgba(104, 86, 58, 0.20)',
    farmBorder: 'rgba(98, 80, 54, 0.30)',
    microContourMinor: 'rgba(116, 90, 56, 0.18)',
    microContourIndex: 'rgba(94, 70, 42, 0.28)',
    suburbFill: 'rgba(232, 220, 192, 0.84)',
    suburbStroke: 'rgba(108, 84, 56, 0.26)',
    waterFill: '#8ea8b5',
    waterShallow: '#9ab2bd',
    waterStroke: '#5c727d',
    waterCurrent: 'rgba(66, 88, 98, 0.28)',
    moatFill: '#8eaeb6',
    moatShallow: '#a4bcc4',
    moatStroke: '#5b707b',
    moatShimmer: 'rgba(66, 88, 98, 0.28)',
    pierFill: '#9c7e5c',
    pierStroke: '#57422c',
    pierPlank: 'rgba(72, 52, 32, 0.32)',
    sailHull: '#7c5d3e',
    sailHullStroke: '#4a3520',
    sailCanvas: '#f4ecd8',
    sailCanvasStroke: '#6b533a',
    sailWake: 'rgba(70, 92, 102, 0.26)',
    bridgeDeck: '#eae0c8',
    bridgeParapet: '#6b553b',
    bridgeShadow: 'rgba(58, 42, 26, 0.20)',
    blockFills: {
      core: '#eae0c8',
      commercial: '#e7dac0',
      residential: '#e7dac0',
      workshop: '#ddd3bc',
      farm: '#d5d2b5',
      dock: '#dcd1b9',
      plaza: '#e9dfc5',
      park: '#cfd8b6',
    },
    blockStroke: 'rgba(112, 88, 58, 0.18)',
    parkTreeFill: 'rgba(134, 152, 114, 0.72)',
    parkTreeStroke: 'rgba(78, 94, 64, 0.42)',
    treeShadow: 'rgba(64, 50, 34, 0.16)',
    treeCanopyDark: 'rgba(110, 128, 92, 0.56)',
    treeCanopyMid: 'rgba(134, 152, 114, 0.72)',
    treeCanopyLight: 'rgba(166, 180, 142, 0.62)',
    treeAvenueFill: 'rgba(128, 146, 108, 0.70)',
    treeStroke: 'rgba(78, 94, 64, 0.40)',
    stallStripeAlt: '#f4ecd8',
    stallStroke: '#634c36',
    buildingShadow: 'rgba(64, 48, 34, 0.14)',
    buildingContactShadow: 'rgba(54, 38, 24, 0.16)',
    buildingStroke: '#5c4530',
    buildingRidge: 'rgba(250, 240, 218, 0.48)',
    roofByTier: {
      1: '#b38c6e',
      2: '#b57f61',
      3: '#c2a57c',
    },
    roofWorkshop: '#8f7561',
    roofDock: '#8f7561',
    arterialCasing: '#876d50',
    arterialFill: '#f5ecd6',
    streetCasing: '#9c8364',
    streetFill: '#f1e6cc',
    alleyCasing: '#b29b7c',
    alleyFill: '#efe5cc',
    passageCasing: '#c0ac8d',
    passageFill: '#f1e7ce',
    dirtBed: '#dcc89f',
    dirtVerge: '#8c724d',
    railBallast: '#d8ccb2',
    railColor: '#4e3b2a',
    railTieColor: '#7a6146',
    wallShadow: 'rgba(54, 40, 26, 0.24)',
    wallOuter: '#4e3d2e',
    wallCore: '#8f775e',
    wallCrest: '#c4b296',
    towerFill: '#826b54',
    towerStroke: '#4e3d2e',
    innerWallOuter: '#4b3a2b',
    innerWallCore: '#7a624c',
    innerWallCrest: '#baa78a',
    innerTowerFill: '#735d48',
    innerTowerStroke: '#463527',
    palaceWallOuter: '#4d3b2c',
    palaceWallCore: '#8c745a',
    palaceWallCrest: '#c8b38c',
    palaceTowerFill: '#856d54',
    palaceTowerStroke: '#4a3829',
    gateFill: '#efe5cc',
    gateStroke: '#4e3d2e',
    railGateAccent: '#4b3a2b',
    harborGateAccent: '#58707a',
    terraceOuterBackdrop: '#ded2b8',
    terraceLowerShadowFill: 'rgba(110, 88, 58, 0.18)',
    terraceLowerShadowStroke: 'rgba(92, 72, 48, 0.36)',
    terraceCliffShadow: 'rgba(54, 38, 22, 0.30)',
    terraceSlopeFill: '#cbbba0',
    terraceSlopeHachure: 'rgba(84, 62, 38, 0.38)',
    terraceRimHighlight: '#f4ebd4',
    terraceRimShadow: '#543f29',
    torchGlow: 'rgba(206, 146, 58, 0.14)',
    landmarkCourtyardFill: '#e8dec5',
    landmarkCourtyardStroke: '#7a6247',
    landmarkLabelFill: '#2c1c0f',
    landmarkLabelHalo: 'rgba(241, 232, 212, 0.88)',
    leaderLineStroke: '#5c4530',
    leaderLineHalo: 'rgba(241, 232, 212, 0.88)',
    districtLabelFill: 'rgba(66, 44, 26, 0.88)',
    districtLabelHalo: 'rgba(241, 232, 212, 0.88)',
    streetLabelFill: '#422c19',
    streetLabelHalo: 'rgba(241, 232, 212, 0.88)',
    verticalLinkBg: '#f2e8ce',
    verticalLinkStroke: '#543e29',
    verticalLinkText: '#2c1c0f',
    verticalLinkAccent: '#8c623d',
    isUnderworld: false,
  };
}

/**
 * Returns the outer viewport backdrop color matching the active street layout tier
 * (recessed aerial mist on upper tiered citadel floors, deep stone cavern on underworld
 * floors, and warm urban ground on 1F/single maps).
 */
export function getStreetLayoutBackdropColor(
  theme: ThemeTokens,
  layout?: Pick<StreetLayoutScene, 'style' | 'groundTint' | 'tierMeta'> | null,
): string {
  const palette = getStreetLayoutPalette(theme, layout ?? undefined);
  if (isUnderworldStreetLayout(layout)) {
    return palette.outerMeadow;
  }
  if (isUpperTieredCitadel(layout)) {
    return palette.terraceOuterBackdrop;
  }
  return palette.ground;
}

/* -------------------------------------------------------------------------- */
/* Headless Cartographic Geometry Helpers (Canvas 2D + SVG Shared)            */
/* -------------------------------------------------------------------------- */

function computePolygonCentroid(polygon: readonly Vec2[]): Vec2 {
  if (polygon.length === 0) return [0, 0];
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < polygon.length; i += 1) {
    sx += polygon[i][0];
    sy += polygon[i][1];
  }
  return [sx / polygon.length, sy / polygon.length];
}

function computePolygonBounds(polygon: readonly Vec2[]): BBox {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < polygon.length; i += 1) {
    const [x, y] = polygon[i];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  if (!Number.isFinite(minX)) return [0, 0, 0, 0];
  return [minX, minY, maxX, maxY];
}

function findLongestEdgeAngle(polygon: readonly Vec2[]): number {
  let bestLenSq = -1;
  let angle = 0;
  const n = polygon.length;
  for (let i = 0; i < n; i += 1) {
    const a = polygon[i];
    const b = polygon[(i + 1) % n];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const lenSq = dx * dx + dy * dy;
    if (lenSq > bestLenSq) {
      bestLenSq = lenSq;
      angle = Math.atan2(dy, dx);
    }
  }
  return angle;
}

function boxesOverlap(a: BBox, b: BBox): boolean {
  return !(a[2] <= b[0] || a[0] >= b[2] || a[3] <= b[1] || a[1] >= b[3]);
}

function boxOverlapArea(a: BBox, b: BBox): number {
  const ox = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
  const oy = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  return ox > 0 && oy > 0 ? ox * oy : 0;
}

/**
 * Generates clipped, boundary-aligned plowed furrow line segments inside any
 * convex or concave farm polygon. Works identically in Canvas 2D and headless SVG.
 */
export function computeFarmFurrows(
  polygon: readonly Vec2[],
  spacing = 7.5,
): Array<[Vec2, Vec2]> {
  if (polygon.length < 3 || spacing <= 1) return [];

  const [cx, cy] = computePolygonCentroid(polygon);
  const angle = findLongestEdgeAngle(polygon);
  const cosA = Math.cos(angle);
  const sinA = Math.sin(angle);

  // Rotate polygon into local frame where furrows run horizontally along local X
  const local: Vec2[] = new Array(polygon.length);
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < polygon.length; i += 1) {
    const dx = polygon[i][0] - cx;
    const dy = polygon[i][1] - cy;
    const lx = dx * cosA + dy * sinA;
    const ly = -dx * sinA + dy * cosA;
    local[i] = [lx, ly];
    if (ly < minY) minY = ly;
    if (ly > maxY) maxY = ly;
  }

  const inset = 2.4;
  if (maxY - minY < spacing * 0.9) return [];

  const segments: Array<[Vec2, Vec2]> = [];
  const n = local.length;
  const startY = minY + spacing * 0.65;
  const endY = maxY - spacing * 0.45;
  const maxLines = 48;
  const effStep = Math.max(spacing, (endY - startY) / maxLines);

  for (let y = startY; y <= endY; y += effStep) {
    const xs: number[] = [];
    for (let i = 0; i < n; i += 1) {
      const a = local[i];
      const b = local[(i + 1) % n];
      const ay = a[1];
      const by = b[1];
      if ((ay <= y && by > y) || (by <= y && ay > y)) {
        const t = (y - ay) / (by - ay);
        xs.push(a[0] + t * (b[0] - a[0]));
      }
    }
    if (xs.length < 2) continue;
    xs.sort((u, v) => u - v);

    for (let k = 0; k + 1 < xs.length; k += 2) {
      const x0 = xs[k] + inset;
      const x1 = xs[k + 1] - inset;
      if (x1 - x0 < 5) continue;
      const p0: Vec2 = [cx + x0 * cosA - y * sinA, cy + x0 * sinA + y * cosA];
      const p1: Vec2 = [cx + x1 * cosA - y * sinA, cy + x1 * sinA + y * cosA];
      segments.push([p0, p1]);
    }
  }

  return segments;
}

function normalizeClosedRing(ring: readonly Vec2[]): Vec2[] {
  if (ring.length < 3) return [];
  const out: Vec2[] = [];
  for (let i = 0; i < ring.length; i += 1) {
    const p = ring[i];
    const prev = out[out.length - 1];
    if (!prev || Math.hypot(p[0] - prev[0], p[1] - prev[1]) > 0.25) {
      out.push([p[0], p[1]]);
    }
  }
  if (out.length >= 2) {
    const first = out[0];
    const last = out[out.length - 1];
    if (Math.hypot(first[0] - last[0], first[1] - last[1]) <= 0.5) {
      out.pop();
    }
  }
  return out.length >= 3 ? out : [];
}

/**
 * Expands a closed terrace polygon outward by `distance` units to form a stone
 * escarpment plinth / cliff slope base without miter spikes.
 */
function expandRingOutward(ring: readonly Vec2[], distance: number): Vec2[] {
  const clean = normalizeClosedRing(ring);
  if (clean.length < 3 || distance <= 0) return clean;
  const [cx, cy] = computePolygonCentroid(clean);
  const n = clean.length;
  const out: Vec2[] = new Array(n);

  for (let i = 0; i < n; i += 1) {
    const prev = clean[(i - 1 + n) % n];
    const cur = clean[i];
    const next = clean[(i + 1) % n];

    // Radial outward direction from centroid
    const rx = cur[0] - cx;
    const ry = cur[1] - cy;
    const rLen = Math.hypot(rx, ry) || 1;
    const rux = rx / rLen;
    const ruy = ry / rLen;

    // Outward edge normals averaged around vertex
    const e1x = cur[0] - prev[0];
    const e1y = cur[1] - prev[1];
    const e1Len = Math.hypot(e1x, e1y) || 1;
    let n1x = -e1y / e1Len;
    let n1y = e1x / e1Len;
    if (n1x * rux + n1y * ruy < 0) {
      n1x = -n1x;
      n1y = -n1y;
    }

    const e2x = next[0] - cur[0];
    const e2y = next[1] - cur[1];
    const e2Len = Math.hypot(e2x, e2y) || 1;
    let n2x = -e2y / e2Len;
    let n2y = e2x / e2Len;
    if (n2x * rux + n2y * ruy < 0) {
      n2x = -n2x;
      n2y = -n2y;
    }

    const bx = (n1x + n2x) * 0.6 + rux * 0.4;
    const by = (n1y + n2y) * 0.6 + ruy * 0.4;
    const bLen = Math.hypot(bx, by) || 1;
    out[i] = [cur[0] + (bx / bLen) * distance, cur[1] + (by / bLen) * distance];
  }
  return out;
}

interface CliffHachureTick {
  p0: Vec2;
  p1: Vec2;
  shaded: boolean;
}

/**
 * Generates radiating masonry / cliff-escarpment hachure ticks between the terrace
 * parapet rim and the outward cliff toe ring, heavier on the SE shaded flank.
 */
function computeTerraceCliffHachures(
  innerRing: readonly Vec2[],
  outerRing: readonly Vec2[],
  spacing = 15,
): CliffHachureTick[] {
  const n = Math.min(innerRing.length, outerRing.length);
  if (n < 3) return [];
  const ticks: CliffHachureTick[] = [];
  for (let i = 0; i < n; i += 1) {
    const a0 = innerRing[i];
    const a1 = innerRing[(i + 1) % n];
    const b0 = outerRing[i];
    const b1 = outerRing[(i + 1) % n];
    const segLen = Math.hypot(a1[0] - a0[0], a1[1] - a0[1]);
    if (segLen < 2) continue;
    const steps = Math.max(1, Math.floor(segLen / spacing));
    for (let s = 0; s < steps; s += 1) {
      const t = (s + 0.5) / steps;
      const px = a0[0] + (a1[0] - a0[0]) * t;
      const py = a0[1] + (a1[1] - a0[1]) * t;
      const qx = b0[0] + (b1[0] - b0[0]) * t;
      const qy = b0[1] + (b1[1] - b0[1]) * t;
      const dx = qx - px;
      const dy = qy - py;
      // SE lighting: outward vectors pointing South/East are in deeper shadow
      const seDot = dx * 0.707 + dy * 0.707;
      const shaded = seDot > 0;
      const frac = shaded ? 0.92 : 0.62;
      ticks.push({
        p0: [px, py],
        p1: [px + dx * frac, py + dy * frac],
        shaded,
      });
    }
  }
  return ticks;
}

/**
 * Splits a closed city wall ring around each gate opening so roads and railways
 * pass cleanly THROUGH the open gates instead of being cut across by solid masonry.
 */
export function splitWallRingByGates(
  outerRing: readonly Vec2[],
  gates: readonly StreetWallGate[],
  thickness: number,
  unitScale = 1,
): Vec2[][] {
  const ring = normalizeClosedRing(outerRing);
  if (ring.length < 3) return [];

  if (!gates || gates.length === 0) {
    return [[...ring, ring[0]]];
  }

  // Carve clean opening matching twin gatehouse tower span so solid wall curtain NEVER crosses road
  const gapRadius = Math.max(6.0, Math.max(13.0 * unitScale, thickness * 1.9));
  const gapRadiusSq = gapRadius * gapRadius;
  const polylines: Vec2[][] = [];
  let current: Vec2[] = [];

  const flushCurrent = (): void => {
    if (current.length >= 2) {
      polylines.push(current);
    }
    current = [];
  };

  const n = ring.length;
  for (let i = 0; i < n; i += 1) {
    const a = ring[i];
    const b = ring[(i + 1) % n];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const segLenSq = dx * dx + dy * dy;
    if (segLenSq < 1e-4) continue;

    const blocked: Array<[number, number]> = [];
    for (let g = 0; g < gates.length; g += 1) {
      const [gx, gy] = gates[g].position;
      const fx = a[0] - gx;
      const fy = a[1] - gy;
      const B = 2 * (fx * dx + fy * dy);
      const C = fx * fx + fy * fy - gapRadiusSq;
      const disc = B * B - 4 * segLenSq * C;
      if (disc <= 0) continue;
      const sqrtD = Math.sqrt(disc);
      const t0 = Math.max(0, (-B - sqrtD) / (2 * segLenSq));
      const t1 = Math.min(1, (-B + sqrtD) / (2 * segLenSq));
      if (t1 - t0 > 1e-4) {
        blocked.push([t0, t1]);
      }
    }

    if (blocked.length === 0) {
      if (current.length === 0) {
        current.push([a[0], a[1]], [b[0], b[1]]);
      } else {
        current.push([b[0], b[1]]);
      }
      continue;
    }

    blocked.sort((u, v) => u[0] - v[0]);
    const merged: Array<[number, number]> = [blocked[0]];
    for (let k = 1; k < blocked.length; k += 1) {
      const prev = merged[merged.length - 1];
      if (blocked[k][0] <= prev[1] + 1e-4) {
        prev[1] = Math.max(prev[1], blocked[k][1]);
      } else {
        merged.push(blocked[k]);
      }
    }

    let cursor = 0;
    for (let k = 0; k < merged.length; k += 1) {
      const [b0, b1] = merged[k];
      if (b0 > cursor + 1e-4) {
        const p0: Vec2 = [a[0] + dx * cursor, a[1] + dy * cursor];
        const p1: Vec2 = [a[0] + dx * b0, a[1] + dy * b0];
        if (current.length === 0) {
          current.push(p0, p1);
        } else {
          const prev = current[current.length - 1];
          if (Math.hypot(prev[0] - p0[0], prev[1] - p0[1]) > 0.5) {
            current.push(p0);
          }
          current.push(p1);
        }
      }
      flushCurrent();
      cursor = Math.max(cursor, b1);
    }

    if (cursor < 1 - 1e-4) {
      const p0: Vec2 = [a[0] + dx * cursor, a[1] + dy * cursor];
      const p1: Vec2 = [b[0], b[1]];
      current.push(p0, p1);
    }
  }
  flushCurrent();

  if (polylines.length >= 2) {
    const first = polylines[0];
    const last = polylines[polylines.length - 1];
    const endPt = last[last.length - 1];
    const startPt = first[0];
    if (Math.hypot(endPt[0] - startPt[0], endPt[1] - startPt[1]) <= 0.75) {
      polylines[0] = [...last.slice(0, -1), ...first];
      polylines.pop();
    }
  }

  return polylines;
}

function splitPolylineByGates(
  polyline: readonly Vec2[],
  gates: readonly StreetWallGate[],
  thickness: number,
  unitScale = 1,
): Vec2[][] {
  if (polyline.length < 2) return [];
  if (!gates || gates.length === 0) {
    return [polyline.map((p) => [p[0], p[1]] as Vec2)];
  }

  const gapRadius = Math.max(6.0, Math.max(13.0 * unitScale, thickness * 1.9));
  const gapRadiusSq = gapRadius * gapRadius;
  const polylines: Vec2[][] = [];
  let current: Vec2[] = [];

  const flushCurrent = (): void => {
    if (current.length >= 2) {
      polylines.push(current);
    }
    current = [];
  };

  for (let i = 0; i + 1 < polyline.length; i += 1) {
    const a = polyline[i];
    const b = polyline[i + 1];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const segLenSq = dx * dx + dy * dy;
    if (segLenSq < 1e-4) continue;

    const blocked: Array<[number, number]> = [];
    for (let g = 0; g < gates.length; g += 1) {
      const [gx, gy] = gates[g].position;
      const fx = a[0] - gx;
      const fy = a[1] - gy;
      const B = 2 * (fx * dx + fy * dy);
      const C = fx * fx + fy * fy - gapRadiusSq;
      const disc = B * B - 4 * segLenSq * C;
      if (disc <= 0) continue;
      const sqrtD = Math.sqrt(disc);
      const t0 = Math.max(0, (-B - sqrtD) / (2 * segLenSq));
      const t1 = Math.min(1, (-B + sqrtD) / (2 * segLenSq));
      if (t1 - t0 > 1e-4) {
        blocked.push([t0, t1]);
      }
    }

    if (blocked.length === 0) {
      if (current.length === 0) {
        current.push([a[0], a[1]], [b[0], b[1]]);
      } else {
        current.push([b[0], b[1]]);
      }
      continue;
    }

    blocked.sort((u, v) => u[0] - v[0]);
    const merged: Array<[number, number]> = [blocked[0]];
    for (let k = 1; k < blocked.length; k += 1) {
      const prev = merged[merged.length - 1];
      if (blocked[k][0] <= prev[1] + 1e-4) {
        prev[1] = Math.max(prev[1], blocked[k][1]);
      } else {
        merged.push(blocked[k]);
      }
    }

    let cursor = 0;
    for (let k = 0; k < merged.length; k += 1) {
      const [b0, b1] = merged[k];
      if (b0 > cursor + 1e-4) {
        const p0: Vec2 = [a[0] + dx * cursor, a[1] + dy * cursor];
        const p1: Vec2 = [a[0] + dx * b0, a[1] + dy * b0];
        if (current.length === 0) {
          current.push(p0, p1);
        } else {
          const prev = current[current.length - 1];
          if (Math.hypot(prev[0] - p0[0], prev[1] - p0[1]) > 0.5) {
            current.push(p0);
          }
          current.push(p1);
        }
      }
      flushCurrent();
      cursor = Math.max(cursor, b1);
    }

    if (cursor < 1 - 1e-4) {
      const p0: Vec2 = [a[0] + dx * cursor, a[1] + dy * cursor];
      const p1: Vec2 = [b[0], b[1]];
      current.push(p0, p1);
    }
  }
  flushCurrent();
  return polylines;
}

function resolveWallDrawSegments(
  wall: StreetWallRing,
  thickness: number,
  unitScale = 1,
): Vec2[][] {
  if (Array.isArray(wall.segments) && wall.segments.length > 0) {
    const out: Vec2[][] = [];
    for (let i = 0; i < wall.segments.length; i += 1) {
      const seg = wall.segments[i];
      if (!Array.isArray(seg) || seg.length < 2) continue;
      const split = splitPolylineByGates(seg, wall.gates, thickness, unitScale);
      for (let k = 0; k < split.length; k += 1) {
        if (split[k].length >= 2) out.push(split[k]);
      }
    }
    if (out.length > 0) return out;
  }
  return splitWallRingByGates(wall.outerRing, wall.gates, thickness, unitScale);
}

interface WallCourtyardThemeColors {
  stoneFill: string;
  stoneStroke: string;
  gardenFill: string;
  gardenStroke: string;
  gardenPath: string;
  shrubFill: string;
  embankmentShadow: string;
  embankmentStone: string;
  embankmentRim: string;
  monumentalDeck: string;
  monumentalDeckSeam: string;
  monumentalParapet: string;
  monumentalShadow: string;
  monumentalPier: string;
  monumentalLabelFill: string;
  monumentalLabelHalo: string;
}

function resolvePhase11SurfacePalette(
  theme: ThemeTokens,
  isUnderworld: boolean,
): WallCourtyardThemeColors {
  if (isUnderworld) {
    return {
      stoneFill: '#30293d',
      stoneStroke: 'rgba(217, 163, 102, 0.28)',
      gardenFill: '#1d3631',
      gardenStroke: 'rgba(94, 234, 212, 0.28)',
      gardenPath: 'rgba(217, 163, 102, 0.26)',
      shrubFill: '#2f6359',
      embankmentShadow: 'rgba(3, 2, 8, 0.65)',
      embankmentStone: '#53475e',
      embankmentRim: '#d4a36a',
      monumentalDeck: '#5b4f68',
      monumentalDeckSeam: 'rgba(253, 230, 138, 0.35)',
      monumentalParapet: '#e5a95c',
      monumentalShadow: 'rgba(3, 2, 8, 0.62)',
      monumentalPier: '#7c6b8c',
      monumentalLabelFill: '#fef3c7',
      monumentalLabelHalo: 'rgba(22, 16, 30, 0.94)',
    };
  }
  if (theme.id === 'dark-tactical') {
    return {
      stoneFill: '#242d3b',
      stoneStroke: 'rgba(198, 168, 112, 0.28)',
      gardenFill: '#21362b',
      gardenStroke: 'rgba(168, 180, 128, 0.34)',
      gardenPath: 'rgba(206, 184, 134, 0.26)',
      shrubFill: '#3b5842',
      embankmentShadow: 'rgba(4, 7, 14, 0.6)',
      embankmentStone: '#5a534a',
      embankmentRim: '#c2a062',
      monumentalDeck: '#d6ccb4',
      monumentalDeckSeam: 'rgba(92, 74, 48, 0.38)',
      monumentalParapet: '#5b4b36',
      monumentalShadow: 'rgba(4, 7, 14, 0.56)',
      monumentalPier: '#9a8b72',
      monumentalLabelFill: '#2a1e12',
      monumentalLabelHalo: 'rgba(232, 220, 192, 0.94)',
    };
  }
  if (theme.id === 'tracing-overlay') {
    return {
      stoneFill: '#f1f3f5',
      stoneStroke: 'rgba(71, 85, 105, 0.28)',
      gardenFill: '#e1ede0',
      gardenStroke: 'rgba(71, 85, 105, 0.3)',
      gardenPath: 'rgba(100, 116, 139, 0.25)',
      shrubFill: '#b8d4b7',
      embankmentShadow: 'rgba(15, 23, 42, 0.14)',
      embankmentStone: '#cbd5e1',
      embankmentRim: '#475569',
      monumentalDeck: '#ffffff',
      monumentalDeckSeam: 'rgba(71, 85, 105, 0.32)',
      monumentalParapet: '#334155',
      monumentalShadow: 'rgba(15, 23, 42, 0.18)',
      monumentalPier: '#94a3b8',
      monumentalLabelFill: '#0f172a',
      monumentalLabelHalo: 'rgba(255, 255, 255, 0.96)',
    };
  }
  if (theme.id === 'modern-atlas') {
    return {
      stoneFill: '#efeae0',
      stoneStroke: 'rgba(100, 116, 139, 0.26)',
      gardenFill: '#c9e2be',
      gardenStroke: 'rgba(69, 112, 72, 0.32)',
      gardenPath: 'rgba(235, 229, 214, 0.8)',
      shrubFill: '#7cb176',
      embankmentShadow: 'rgba(15, 23, 42, 0.2)',
      embankmentStone: '#cbc3b4',
      embankmentRim: '#64748b',
      monumentalDeck: '#f5f6f8',
      monumentalDeckSeam: 'rgba(100, 116, 139, 0.3)',
      monumentalParapet: '#475569',
      monumentalShadow: 'rgba(15, 23, 42, 0.26)',
      monumentalPier: '#cbd5e1',
      monumentalLabelFill: '#1e293b',
      monumentalLabelHalo: 'rgba(255, 255, 255, 0.95)',
    };
  }
  // Parchment-fantasy (Vintage Copperplate Watercolor — pale ivory-gold monumental stonework)
  return {
    stoneFill: '#ede3cc',
    stoneStroke: 'rgba(118, 92, 58, 0.24)',
    gardenFill: '#cfd8b6',
    gardenStroke: 'rgba(90, 110, 72, 0.28)',
    gardenPath: 'rgba(243, 235, 214, 0.82)',
    shrubFill: 'rgba(134, 152, 114, 0.72)',
    embankmentShadow: 'rgba(64, 48, 32, 0.16)',
    embankmentStone: '#d4c8b0',
    embankmentRim: '#7c684e',
    monumentalDeck: '#eee5d0',
    monumentalDeckSeam: 'rgba(124, 104, 75, 0.28)',
    monumentalParapet: '#7c684b',
    monumentalShadow: 'rgba(56, 42, 26, 0.26)',
    monumentalPier: '#ddd0b4',
    monumentalLabelFill: '#2e1e10',
    monumentalLabelHalo: 'rgba(241, 232, 212, 0.92)',
  };
}

/**
 * Resolves subtle earth-tone ground shading per urban zone archetype so wealthy garden
 * estates (`noble_wealthy`), dense dirt-packed slums (`slum_tenement`), sandstone plazas
 * (`royal_civic`), and commercial/workshop quarters read unmistakably at LOD 1 overview.
 */
function resolveZoneBlockFill(
  blk: { kind: StreetBlockKind; zoneArchetype?: CityUrbanZoneArchetype },
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
): string {
  if (blk.kind === 'park' || blk.kind === 'plaza' || blk.kind === 'farm') {
    return palette.blockFills[blk.kind] ?? palette.blockFills.residential;
  }
  if (!blk.zoneArchetype || palette.isUnderworld || theme.id === 'tracing-overlay') {
    return palette.blockFills[blk.kind] ?? palette.blockFills.residential;
  }
  if (theme.id === 'dark-tactical') {
    switch (blk.zoneArchetype) {
      case 'noble_wealthy':
        return '#203028';
      case 'royal_civic':
        return '#2b3240';
      case 'commercial_bustling':
        return '#262b38';
      case 'workshop_harbor':
        return '#21252e';
      case 'slum_tenement':
        return '#1c202a';
      default:
        return palette.blockFills.residential;
    }
  }
  if (theme.id === 'modern-atlas') {
    switch (blk.zoneArchetype) {
      case 'noble_wealthy':
        return '#d4e2cb';
      case 'royal_civic':
        return '#efe8da';
      case 'commercial_bustling':
        return '#f2eadc';
      case 'workshop_harbor':
        return '#e3e4e2';
      case 'slum_tenement':
        return '#e5dfd3';
      default:
        return '#ecebe4';
    }
  }
  // Parchment-fantasy copperplate ground washes
  switch (blk.zoneArchetype) {
    case 'noble_wealthy':
      return '#d5dec0';
    case 'royal_civic':
      return '#ece2ca';
    case 'commercial_bustling':
      return '#e8dcc2';
    case 'workshop_harbor':
      return '#dbd1ba';
    case 'slum_tenement':
      return '#dfd1b7';
    default:
      return '#e6d9be';
  }
}

/**
 * Gently damps overly bright or plastic market awning colors into restrained warm
 * vintage copperplate tones (`terracotta`, `linen`, `ochre`, `dusty sage`).
 */
function resolveMutedAwningColor(rawColor: string | undefined, theme: ThemeTokens, isUnderworld: boolean): string {
  const safe = safeColor(rawColor, '#b57f61');
  if (isUnderworld || theme.isDark) return safe;
  if (theme.id === 'tracing-overlay') return blendHexColors(safe, '#e5e1d8', 0.55);
  return blendHexColors(safe, '#c29874', 0.42);
}

/**
 * Selects spaced corner bastion tower positions along the city wall ring,
 * keeping clear of gate openings.
 */
function selectWallBastionPoints(
  outerRing: readonly Vec2[],
  gates: readonly StreetWallGate[],
  thickness: number,
  unitScale = 1,
): Vec2[] {
  const ring = normalizeClosedRing(outerRing);
  if (ring.length < 3) return [];

  const gateClearance = Math.max(20 * unitScale, thickness * 2.3);
  const minTowerSpacing = Math.max(20, 54 * unitScale);
  const towers: Vec2[] = [];

  for (let i = 0; i < ring.length; i += 1) {
    const pt = ring[i];
    let nearGate = false;
    for (let g = 0; g < gates.length; g += 1) {
      const gp = gates[g].position;
      if (Math.hypot(pt[0] - gp[0], pt[1] - gp[1]) < gateClearance) {
        nearGate = true;
        break;
      }
    }
    if (nearGate) continue;

    let tooClose = false;
    for (let t = 0; t < towers.length; t += 1) {
      if (Math.hypot(pt[0] - towers[t][0], pt[1] - towers[t][1]) < minTowerSpacing) {
        tooClose = true;
        break;
      }
    }
    if (!tooClose) {
      towers.push(pt);
    }
  }
  return towers;
}

const UNDERWORLD_VAULT_PALETTE = [
  '#2b3040',
  '#313748',
  '#28313e',
  '#353a4d',
  '#2c3544',
  '#33394a',
] as const;

function resolveBuildingRoofColor(
  building: StreetBuildingFootprint,
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
): string {
  if (palette.isUnderworld) {
    const tier = building.heightTier ?? 1;
    if (tier === 3) return '#3b4358';
    const h = deterministicHash(building.id);
    return UNDERWORLD_VAULT_PALETTE[h % UNDERWORLD_VAULT_PALETTE.length];
  }
  return resolveRingAwareRoofColor(building, theme, palette.isUnderworld, palette, safeColor);
}

function isCitadelPlinthBlock(blk: { id: string }): boolean {
  return blk.id === 'plaza-citadel-2f-plinth' || blk.id.includes('citadel-2f-plinth');
}

function isSoftVillageYardBlock(
  blk: { id: string; kind: StreetBlockKind },
  layout: Pick<StreetLayoutScene, 'style'>,
): boolean {
  return blk.id.startsWith('v-res-') || (layout.style === 'rural_village' && blk.kind === 'residential');
}

function resolveCitadelPlinthStyle(
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
): {
  baseFill: string;
  stepFill: string;
  shadow: string;
  outerStroke: string;
  innerStroke: string;
  hatchStroke: string;
  labelFill: string;
  labelHalo: string;
} {
  if (palette.isUnderworld) {
    return {
      baseFill: '#333848',
      stepFill: '#3b4154',
      shadow: 'rgba(3, 2, 8, 0.65)',
      outerStroke: '#64748b',
      innerStroke: '#94a3b8',
      hatchStroke: 'rgba(148, 163, 184, 0.24)',
      labelFill: '#cbd5e1',
      labelHalo: 'rgba(15, 18, 28, 0.88)',
    };
  }
  if (theme.id === 'dark-tactical') {
    return {
      baseFill: '#333b4a',
      stepFill: '#3d4658',
      shadow: 'rgba(4, 7, 14, 0.56)',
      outerStroke: '#7f8da3',
      innerStroke: '#a9b5c8',
      hatchStroke: 'rgba(196, 178, 142, 0.22)',
      labelFill: '#e2d7be',
      labelHalo: 'rgba(16, 22, 32, 0.88)',
    };
  }
  if (theme.id === 'modern-atlas') {
    return {
      baseFill: '#cfd6de',
      stepFill: '#dce2e8',
      shadow: 'rgba(30, 41, 59, 0.22)',
      outerStroke: '#64748b',
      innerStroke: '#94a3b8',
      hatchStroke: 'rgba(71, 85, 105, 0.22)',
      labelFill: '#334155',
      labelHalo: 'rgba(248, 250, 252, 0.88)',
    };
  }
  if (theme.id === 'tracing-overlay') {
    return {
      baseFill: '#dde2e8',
      stepFill: '#e7ebf0',
      shadow: 'rgba(30, 41, 59, 0.14)',
      outerStroke: '#64748b',
      innerStroke: '#94a3b8',
      hatchStroke: 'rgba(71, 85, 105, 0.2)',
      labelFill: '#334155',
      labelHalo: 'rgba(255, 255, 255, 0.9)',
    };
  }
  // Parchment-fantasy: warm carved ashlar limestone terrace foundation (never green park grass)
  return {
    baseFill: '#c9beaa',
    stepFill: '#d6ccb9',
    shadow: 'rgba(64, 48, 30, 0.28)',
    outerStroke: '#6e5c45',
    innerStroke: '#8d7a60',
    hatchStroke: 'rgba(92, 74, 52, 0.24)',
    labelFill: '#4a3a28',
    labelHalo: 'rgba(235, 226, 208, 0.86)',
  };
}

function scalePolygonAboutCenter(poly: readonly Vec2[], cx: number, cy: number, scale: number): Vec2[] {
  const out: Vec2[] = new Array(poly.length);
  for (let i = 0; i < poly.length; i += 1) {
    out[i] = [cx + (poly[i][0] - cx) * scale, cy + (poly[i][1] - cy) * scale];
  }
  return out;
}

function computeCitadelPlinthGeometry(
  polygon: readonly Vec2[],
  unitScale: number,
): {
  centroid: Vec2;
  minSpan: number;
  innerStep: Vec2[];
  capRing: Vec2[];
  batterTicks: Array<[Vec2, Vec2]>;
  ashlarCourses: Array<[Vec2, Vec2]>;
} {
  const centroid = computePolygonCentroid(polygon);
  const [minX, minY, maxX, maxY] = computePolygonBounds(polygon);
  const minSpan = Math.min(maxX - minX, maxY - minY);
  const innerStep = scalePolygonAboutCenter(polygon, centroid[0], centroid[1], 0.87);
  const capRing = scalePolygonAboutCenter(polygon, centroid[0], centroid[1], 0.79);

  // Masonry batter / retaining slope hachures along the outer plinth escarpment
  const batterTicks: Array<[Vec2, Vec2]> = [];
  const tickStep = Math.max(5.5, 9 * unitScale);
  const n = polygon.length;
  for (let i = 0; i < n; i += 1) {
    const a = polygon[i];
    const b = polygon[(i + 1) % n];
    const ia = innerStep[i];
    const ib = innerStep[(i + 1) % n];
    const edgeLen = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const steps = Math.max(1, Math.floor(edgeLen / tickStep));
    for (let s = 1; s <= steps; s += 1) {
      const t = s / (steps + 1);
      const ox = a[0] + (b[0] - a[0]) * t;
      const oy = a[1] + (b[1] - a[1]) * t;
      const ix = ia[0] + (ib[0] - ia[0]) * t;
      const iy = ia[1] + (ib[1] - ia[1]) * t;
      batterTicks.push([
        [ox, oy],
        [ox + (ix - ox) * 0.78, oy + (iy - oy) * 0.78],
      ]);
    }
  }

  const ashlarCourses = computeFarmFurrows(innerStep, Math.max(8, 11 * unitScale));
  return { centroid, minSpan, innerStep, capRing, batterTicks, ashlarCourses };
}

function drawCitadelPlinthBlockCanvas(
  ctx: CanvasRenderingContext2D,
  blk: StreetBlockZone,
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
  unitScale: number,
  scaleComp: number,
): void {
  if (blk.polygon.length < 3) return;
  const style = resolveCitadelPlinthStyle(palette, theme);
  const geom = computeCitadelPlinthGeometry(blk.polygon, unitScale);
  const shX = 3.6 * unitScale;
  const shY = 4.2 * unitScale;

  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  // 1. Elevated bevel drop shadow
  ctx.beginPath();
  tracePolyOffset(ctx, blk.polygon, shX, shY);
  ctx.fillStyle = style.shadow;
  ctx.fill('nonzero');

  // 2. Outer stone retaining foundation slab
  ctx.beginPath();
  tracePoly(ctx, blk.polygon);
  ctx.fillStyle = style.baseFill;
  ctx.fill('nonzero');

  // 3. Retaining wall batter hachure ticks around outer plinth slope
  if (geom.batterTicks.length > 0) {
    ctx.strokeStyle = style.hatchStroke;
    ctx.lineWidth = Math.max(0.42, 0.85 * Math.min(unitScale, scaleComp));
    ctx.beginPath();
    for (let i = 0; i < geom.batterTicks.length; i += 1) {
      const tk = geom.batterTicks[i];
      ctx.moveTo(tk[0][0], tk[0][1]);
      ctx.lineTo(tk[1][0], tk[1][1]);
    }
    ctx.stroke();
  }

  // 4. Stepped upper terrace masonry cap
  ctx.beginPath();
  tracePoly(ctx, geom.innerStep);
  ctx.fillStyle = style.stepFill;
  ctx.fill('nonzero');

  // 5. Delicate carved limestone ashlar course lines clipped cleanly inside upper cap
  if (geom.ashlarCourses.length > 0) {
    ctx.strokeStyle = style.hatchStroke;
    ctx.lineWidth = Math.max(0.32, 0.62 * Math.min(unitScale, scaleComp));
    ctx.beginPath();
    for (let i = 0; i < geom.ashlarCourses.length; i += 1) {
      const seg = geom.ashlarCourses[i];
      ctx.moveTo(seg[0][0], seg[0][1]);
      ctx.lineTo(seg[1][0], seg[1][1]);
    }
    ctx.stroke();
  }

  // 6. Crisp stepped inner masonry contour & subtle capstone hairline
  ctx.beginPath();
  tracePoly(ctx, geom.innerStep);
  ctx.strokeStyle = style.innerStroke;
  ctx.lineWidth = Math.max(0.55, 1.15 * Math.min(unitScale, scaleComp));
  ctx.stroke();

  ctx.beginPath();
  tracePoly(ctx, geom.capRing);
  ctx.strokeStyle = style.innerStroke;
  ctx.globalAlpha = 0.44;
  ctx.lineWidth = Math.max(0.35, 0.72 * Math.min(unitScale, scaleComp));
  ctx.stroke();
  ctx.globalAlpha = 1;

  // 7. Outer carved retaining wall border
  ctx.beginPath();
  tracePoly(ctx, blk.polygon);
  ctx.strokeStyle = style.outerStroke;
  ctx.lineWidth = Math.max(0.85, 1.75 * Math.min(unitScale, scaleComp));
  ctx.stroke();

  // 8. Subtle architectural foundation caption
  if (geom.minSpan >= 28 * unitScale) {
    const label = (blk.name && blk.name.trim()) || '二层台地石砌基座';
    const fontSize = clampVal(geom.minSpan * 0.085, 7.5, 11.2);
    const family = theme.id === 'modern-atlas' ? theme.typography.sansFamily : CLASSICAL_SERIF_FONT;
    ctx.font = `600 ${fontSize}px ${family}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.strokeStyle = style.labelHalo;
    ctx.lineWidth = Math.max(2.2, fontSize * 0.32);
    ctx.globalAlpha = 0.88;
    ctx.strokeText(label, geom.centroid[0], geom.centroid[1]);
    ctx.fillStyle = style.labelFill;
    ctx.fillText(label, geom.centroid[0], geom.centroid[1]);
    ctx.globalAlpha = 1;
  }

  ctx.restore();
}

function buildCitadelPlinthBlockSvg(
  blk: StreetBlockZone,
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
  unitScale: number,
  fmt: (n: number) => string,
): string {
  const polyD = polyPathSvg(blk.polygon, fmt);
  if (!polyD) return '';
  const style = resolveCitadelPlinthStyle(palette, theme);
  const geom = computeCitadelPlinthGeometry(blk.polygon, unitScale);
  const shD = polyPathOffsetSvg(blk.polygon, 3.6 * unitScale, 4.2 * unitScale, fmt);
  const stepD = polyPathSvg(geom.innerStep, fmt);
  const capD = polyPathSvg(geom.capRing, fmt);
  const ticksD = geom.batterTicks
    .map((tk) => `M${fmt(tk[0][0])},${fmt(tk[0][1])}L${fmt(tk[1][0])},${fmt(tk[1][1])}`)
    .join('');
  const coursesD = geom.ashlarCourses
    .map((seg) => `M${fmt(seg[0][0])},${fmt(seg[0][1])}L${fmt(seg[1][0])},${fmt(seg[1][1])}`)
    .join('');
  const label = (blk.name && blk.name.trim()) || '二层台地石砌基座';
  const family = escapeXmlAttr(
    theme.id === 'modern-atlas' ? theme.typography.sansFamily : CLASSICAL_SERIF_FONT,
  );
  const fontSize = clampVal(geom.minSpan * 0.085, 7.5, 11.2);
  const labelSvg =
    geom.minSpan >= 28 * unitScale
      ? `<text x="${fmt(geom.centroid[0])}" y="${fmt(geom.centroid[1])}" text-anchor="middle" dominant-baseline="central" font-family="${family}" font-size="${fmt(fontSize)}" font-weight="600" fill="${safeColor(style.labelFill, '#4a3a28')}" fill-opacity="0.88" stroke="${safeColor(style.labelHalo, 'rgba(235,226,208,0.86)')}" stroke-width="${fmt(Math.max(2.2, fontSize * 0.32))}" stroke-linejoin="round" paint-order="stroke">${escapeXmlAttr(label)}</text>`
      : '';

  return (
    `<g id="street-block-${sanitizeSvgId(blk.id)}" data-block-kind="${escapeXmlAttr(blk.kind)}" data-block-plinth="true">` +
    (shD ? `<path d="${shD}" fill="${safeColor(style.shadow, 'rgba(64,48,30,0.28)')}" fill-rule="nonzero"/>` : '') +
    `<path d="${polyD}" fill="${safeColor(style.baseFill, '#c9beaa')}" fill-rule="nonzero"/>` +
    (ticksD
      ? `<path d="${ticksD}" fill="none" stroke="${safeColor(style.hatchStroke, 'rgba(92,74,52,0.24)')}" stroke-width="${fmt(Math.max(0.42, 0.85 * unitScale))}" stroke-linecap="round"/>`
      : '') +
    (stepD
      ? `<path d="${stepD}" fill="${safeColor(style.stepFill, '#d6ccb9')}" fill-rule="nonzero"/>`
      : '') +
    (coursesD
      ? `<path d="${coursesD}" fill="none" stroke="${safeColor(style.hatchStroke, 'rgba(92,74,52,0.24)')}" stroke-width="${fmt(Math.max(0.32, 0.62 * unitScale))}" stroke-linecap="round"/>`
      : '') +
    (stepD
      ? `<path d="${stepD}" fill="none" stroke="${safeColor(style.innerStroke, '#8d7a60')}" stroke-width="${fmt(Math.max(0.55, 1.15 * unitScale))}" stroke-linejoin="round"/>`
      : '') +
    (capD
      ? `<path d="${capD}" fill="none" stroke="${safeColor(style.innerStroke, '#8d7a60')}" stroke-opacity="0.44" stroke-width="${fmt(Math.max(0.35, 0.72 * unitScale))}" stroke-linejoin="round"/>`
      : '') +
    `<path d="${polyD}" fill="none" stroke="${safeColor(style.outerStroke, '#6e5c45')}" stroke-width="${fmt(Math.max(0.85, 1.75 * unitScale))}" stroke-linejoin="round"/>` +
    labelSvg +
    `</g>`
  );
}

function resolveBuildingShadowOffset(
  heightTier: 1 | 2 | 3 | undefined,
  unitScale = 1,
): [number, number] {
  if (heightTier === 3) return [4.8 * unitScale, 5.3 * unitScale];
  if (heightTier === 2) return [3.3 * unitScale, 3.7 * unitScale];
  return [2.0 * unitScale, 2.4 * unitScale];
}

function isPolyNearClip(poly: readonly Vec2[], clip: BBox, pad: number): boolean {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < poly.length; i += 1) {
    const x = poly[i][0];
    const y = poly[i][1];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return !(
    maxX < clip[0] - pad ||
    minX > clip[2] + pad ||
    maxY < clip[1] - pad ||
    minY > clip[3] + pad
  );
}

function isPointNearClip(pt: Vec2, clip: BBox, pad: number): boolean {
  return (
    pt[0] >= clip[0] - pad &&
    pt[0] <= clip[2] + pad &&
    pt[1] >= clip[1] - pad &&
    pt[1] <= clip[3] + pad
  );
}

function resolveMoatRings(
  wall: StreetWallRing,
  unitScale = 1,
): { outer: Vec2[]; inner: Vec2[] | null } | null {
  if (!wall.hasMoat) return null;
  const hasExplicitOuter = Boolean(wall.moatOuterRing && wall.moatOuterRing.length >= 3);
  const hasExplicitInner = Boolean(wall.moatInnerRing && wall.moatInnerRing.length >= 3);
  // Closed C-shaped water-band moat (e.g. coastal fortress hugging landward bastion wall without spanning open bay)
  if (hasExplicitOuter && !hasExplicitInner) {
    const outer = orientRingForNonZero(wall.moatOuterRing!, true);
    return outer.length >= 3 ? { outer, inner: null } : null;
  }
  const thickness = Math.max(1.8 * unitScale + 1.1, wall.thickness || 7);
  const rawOuter = hasExplicitOuter
    ? wall.moatOuterRing!
    : expandRingOutward(wall.outerRing, thickness * 0.85 + 15 * unitScale);
  const rawInner = hasExplicitInner
    ? wall.moatInnerRing!
    : expandRingOutward(wall.outerRing, thickness * 0.7);
  const outer = orientRingForNonZero(rawOuter, true);
  const inner = orientRingForNonZero(rawInner, false);
  if (outer.length < 3 || inner.length < 3) return null;
  return { outer, inner };
}

interface WallRoleStyle {
  outer: string;
  core: string;
  crest: string;
  towerFill: string;
  towerStroke: string;
  thicknessMult: number;
  isPalace: boolean;
  isInner: boolean;
}

function resolveWallRoleStyle(
  role: CityLandmarkRingHint,
  palette: StreetLayoutPalette,
): WallRoleStyle {
  if (role === 'palace') {
    return {
      outer: palette.palaceWallOuter,
      core: palette.palaceWallCore,
      crest: palette.palaceWallCrest,
      towerFill: palette.palaceTowerFill,
      towerStroke: palette.palaceTowerStroke,
      thicknessMult: 0.96,
      isPalace: true,
      isInner: false,
    };
  }
  if (role === 'inner' || role === 'middle') {
    return {
      outer: palette.innerWallOuter,
      core: palette.innerWallCore,
      crest: palette.innerWallCrest,
      towerFill: palette.innerTowerFill,
      towerStroke: palette.innerTowerStroke,
      thicknessMult: 1.08,
      isPalace: false,
      isInner: true,
    };
  }
  return {
    outer: palette.wallOuter,
    core: palette.wallCore,
    crest: palette.wallCrest,
    towerFill: palette.towerFill,
    towerStroke: palette.towerStroke,
    thicknessMult: 1.0,
    isPalace: false,
    isInner: false,
  };
}

function computeParkTreeDots(polygon: readonly Vec2[], blockId: string): Vec2[] {
  if (polygon.length < 3) return [];
  const [cx, cy] = computePolygonCentroid(polygon);
  let maxDist = 0;
  for (let i = 0; i < polygon.length; i += 1) {
    const d = Math.hypot(polygon[i][0] - cx, polygon[i][1] - cy);
    if (d > maxDist) maxDist = d;
  }
  const r = Math.max(8, maxDist * 0.42);
  const hash = deterministicHash(blockId);
  const count = Math.max(3, Math.min(7, Math.floor(maxDist / 16)));
  const dots: Vec2[] = [];
  for (let i = 0; i < count; i += 1) {
    const a = ((hash % 360) * Math.PI) / 180 + (i * Math.PI * 2) / count;
    const dist = r * (0.42 + ((hash >> (i * 3)) & 7) / 14);
    dots.push([cx + Math.cos(a) * dist, cy + Math.sin(a) * dist]);
  }
  return dots;
}

/* -------------------------------------------------------------------------- */
/* 16-Category RPG Landmark Styling & Headless Placement Helpers              */
/* -------------------------------------------------------------------------- */

interface LandmarkVisualStyle {
  roof: string;
  wingRoof: string;
  accent: string;
  courtyard: string;
}

// Unified vintage copperplate limestone / terracotta / dusty-slate-sage landmark palette:
// ZERO jet-black, dark-slate, or liver-brown mahjong-sticker blobs (every fill strictly L >= 0.35)!
const LANDMARK_CATEGORY_FALLBACK_STYLE: Record<CityLandmarkCategory, LandmarkVisualStyle> = {
  palace: {
    roof: '#c6b292',
    wingRoof: '#baa184',
    accent: '#8a6f4b',
    courtyard: '#ebe1ca',
  },
  alchemy_guild: {
    roof: '#aea79e',
    wingRoof: '#b9b2a9',
    accent: '#766e64',
    courtyard: '#e7e0d2',
  },
  adventurer_guild: {
    roof: '#c29a7c',
    wingRoof: '#b89174',
    accent: '#826248',
    courtyard: '#eadfc7',
  },
  inn: {
    roof: '#c49d7e',
    wingRoof: '#b99375',
    accent: '#86664a',
    courtyard: '#ece2ca',
  },
  tavern: {
    roof: '#c0987a',
    wingRoof: '#b58e71',
    accent: '#826146',
    courtyard: '#e9dec6',
  },
  cathedral: {
    roof: '#a89f91',
    wingRoof: '#b6ad9f',
    accent: '#7c6e5b',
    courtyard: '#e9e1cd',
  },
  academy: {
    roof: '#9ea39d',
    wingRoof: '#aeb3ac',
    accent: '#6f776e',
    courtyard: '#e5e1ce',
  },
  market: {
    roof: '#c49878',
    wingRoof: '#c2a57c',
    accent: '#8a654a',
    courtyard: '#ede3cb',
  },
  smith: {
    roof: '#b29b88',
    wingRoof: '#a99380',
    accent: '#7d6350',
    courtyard: '#e4d9c5',
  },
  library: {
    roof: '#a7ada2',
    wingRoof: '#b4bab0',
    accent: '#6b7566',
    courtyard: '#e6e1ce',
  },
  harbor: {
    roof: '#b5a18b',
    wingRoof: '#ab9882',
    accent: '#6c787c',
    courtyard: '#e5dac6',
  },
  black_market: {
    roof: '#aba195',
    wingRoof: '#a2988d',
    accent: '#756a5f',
    courtyard: '#e1d8c7',
  },
  guardhouse: {
    roof: '#b0a697',
    wingRoof: '#a79d8f',
    accent: '#756958',
    courtyard: '#e6ddc9',
  },
  hospital: {
    roof: '#c7ba9e',
    wingRoof: '#bcb094',
    accent: '#748569',
    courtyard: '#ede6d4',
  },
  station: {
    roof: '#aab0ab',
    wingRoof: '#b6bcb7',
    accent: '#6e7772',
    courtyard: '#e5e1d3',
  },
  custom: {
    roof: '#baa184',
    wingRoof: '#c4ae92',
    accent: '#846a4d',
    courtyard: '#eae0c9',
  },
};

function resolveLandmarkColors(
  lm: RenderedCityLandmark,
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
): LandmarkVisualStyle {
  const base = LANDMARK_CATEGORY_FALLBACK_STYLE[lm.category] ?? LANDMARK_CATEGORY_FALLBACK_STYLE.custom;
  const rawAccent = safeColor(lm.accentColor, base.accent);
  const rawRoof = safeColor(lm.roofColor, base.roof);

  if (palette.isUnderworld) {
    return {
      roof: blendHexColors(base.roof, '#2e3547', 0.74),
      wingRoof: blendHexColors(base.wingRoof, '#272e3e', 0.78),
      accent: '#8fa3be',
      courtyard: palette.landmarkCourtyardFill,
    };
  }
  if (theme.isDark) {
    return {
      roof: blendHexColors(base.roof, '#3b414c', 0.45),
      wingRoof: blendHexColors(base.wingRoof, '#333944', 0.48),
      accent: '#bfa16c',
      courtyard: palette.landmarkCourtyardFill,
    };
  }
  if (theme.id === 'tracing-overlay') {
    return {
      roof: enforceCopperplateLightLuminance(blendHexColors(rawRoof, '#e4dfd6', 0.65), '#ded8ce', 0.55),
      wingRoof: enforceCopperplateLightLuminance(blendHexColors(base.wingRoof, '#e6e2da', 0.68), '#e2ddd4', 0.55),
      accent: enforceCopperplateLightLuminance(rawAccent, '#7c6e5d', 0.22),
      courtyard: palette.landmarkCourtyardFill,
    };
  }
  // Light cartographic themes (`parchment-fantasy`, `modern-atlas`):
  // STRICTLY override any dark low-luminance landmark fills (L < 0.35) into the unified copperplate palette!
  const roof = enforceCopperplateLightLuminance(base.roof, '#baa184', 0.35);
  const wingRoof = enforceCopperplateLightLuminance(base.wingRoof, '#c6b292', 0.35);
  return {
    roof,
    wingRoof,
    accent: base.accent,
    courtyard: base.courtyard,
  };
}

/**
 * Derives 2.5D pitched roof lit/shaded facets for landmarks while keeping BOTH
 * sunlit NW and shaded SE facets in light vintage copperplate limestone/terracotta
 * (`L >= 0.35`) on light themes so monumental landmarks never read as dark blocks.
 */
function deriveLandmarkPitchedShades(
  baseHex: string,
  themeId: ThemeTokens['id'],
  isUnderworld: boolean,
): PitchedRoofShadingColors {
  const raw = derivePitchedRoofColors(baseHex, themeId, isUnderworld);
  if (isUnderworld || themeId === 'dark-tactical' || themeId === 'tracing-overlay') {
    return raw;
  }
  const lit = enforceCopperplateLightLuminance(raw.lit, '#d8c8ae', 0.45);
  const shaded = enforceCopperplateLightLuminance(
    blendHexColors(baseHex, raw.shaded, 0.32),
    '#bfa88a',
    0.355,
  );
  return {
    base: raw.base,
    lit,
    shaded,
    crest: raw.crest,
  };
}

function landmarkSizeOrder(size: CityLandmarkSize): number {
  if (size === 'monumental') return 4;
  if (size === 'large') return 3;
  if (size === 'medium') return 2;
  return 1;
}

function landmarkShadowOffset(size: CityLandmarkSize, unitScale = 1): [number, number] {
  const s = Math.max(0.55, unitScale);
  if (size === 'monumental') return [7.0 * s, 7.8 * s];
  if (size === 'large') return [5.5 * s, 6.2 * s];
  if (size === 'medium') return [4.2 * s, 4.8 * s];
  return [3.2 * s, 3.6 * s];
}

function resolveLandmarkCenter(lm: RenderedCityLandmark): Vec2 {
  if (
    Array.isArray(lm.position) &&
    Number.isFinite(lm.position[0]) &&
    Number.isFinite(lm.position[1])
  ) {
    return [lm.position[0], lm.position[1]];
  }
  return computePolygonCentroid(lm.footprint);
}

/* -------------------------------------------------------------------------- */
/* Upright Curved Street Name Placement (Shared Canvas 2D + Headless SVG)     */
/* -------------------------------------------------------------------------- */

export interface StreetLabelPlacement {
  streetId: string;
  name: string;
  isLandmarkStreet: boolean;
  position: Vec2;
  /** Upright reading angle in radians, strictly within `(-PI/2, +PI/2]`. */
  angleRad: number;
  /** Upright reading angle in degrees, strictly within `(-90, +90]`. */
  angleDeg: number;
  fontSize: number;
  box: BBox;
}

/**
 * Normalizes an angle in radians to the upright reading range `(-PI/2, +PI/2]`
 * (`(-90°, +90°]`) so street text is never rendered upside-down.
 */
export function normalizeUprightAngleRad(rad: number): number {
  let a = rad;
  while (a > Math.PI * 0.5) a -= Math.PI;
  while (a <= -Math.PI * 0.5) a += Math.PI;
  return a;
}

function samplePolylineAtDistance(
  pts: readonly Vec2[],
  cumLen: readonly number[],
  targetDist: number,
): Vec2 {
  const n = pts.length;
  if (n === 0) return [0, 0];
  if (n === 1 || targetDist <= 0) return [pts[0][0], pts[0][1]];
  const total = cumLen[n - 1];
  if (targetDist >= total) return [pts[n - 1][0], pts[n - 1][1]];

  let lo = 0;
  let hi = n - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (cumLen[mid] <= targetDist) lo = mid;
    else hi = mid;
  }
  const segLen = Math.max(1e-6, cumLen[hi] - cumLen[lo]);
  const t = (targetDist - cumLen[lo]) / segLen;
  return [
    pts[lo][0] + (pts[hi][0] - pts[lo][0]) * t,
    pts[lo][1] + (pts[hi][1] - pts[lo][1]) * t,
  ];
}

function computeRotatedBox(
  center: Vec2,
  w: number,
  h: number,
  angleRad: number,
  scaleComp = 1,
): BBox {
  const cos = Math.abs(Math.cos(angleRad));
  const sin = Math.abs(Math.sin(angleRad));
  const halfW = (w * cos + h * sin) * 0.5 + 3 * scaleComp;
  const halfH = (w * sin + h * cos) * 0.5 + 2.5 * scaleComp;
  return [center[0] - halfW, center[1] - halfH, center[0] + halfW, center[1] + halfH];
}

/**
 * Computes upright tangent-aligned placements for named street segments (`street.name`),
 * prioritizing `isLandmarkStreet === true` while avoiding overlap with landmark titles
 * and badges. Shared between Canvas 2D and SVG export.
 */
function streetLabelKindRank(kind: StreetSegment['kind']): number {
  if (kind === 'arterial') return 3;
  if (kind === 'street') return 2;
  if (kind === 'alley') return 1;
  return 0;
}

export function computeStreetLabelPlacements(
  streets: readonly StreetSegment[],
  obstacleBoxes: readonly BBox[] = [],
  landmarkCenters: readonly Vec2[] = [],
  scaleComp = 1,
  obstacleField: LabelObstacleField = EMPTY_LABEL_OBSTACLE_FIELD,
): StreetLabelPlacement[] {
  const named = streets.filter(
    (s) =>
      typeof s.name === 'string' &&
      s.name.trim().length > 0 &&
      s.points.length >= 2 &&
      !isElevatedMonumentalStreet(s),
  );
  if (named.length === 0) return [];

  // Priority: landmark avenues -> major arterials -> streets -> alleys (wider first, id tiebreak)
  const sorted = [...named].sort((a, b) => {
    const la = a.isLandmarkStreet ? 1 : 0;
    const lb = b.isLandmarkStreet ? 1 : 0;
    if (lb !== la) return lb - la;
    const ka = streetLabelKindRank(a.kind);
    const kb = streetLabelKindRank(b.kind);
    if (kb !== ka) return kb - ka;
    if (b.width !== a.width) return b.width - a.width;
    return a.id.localeCompare(b.id);
  });

  const usedBoxes: BBox[] = [...obstacleBoxes];
  const seenNames = new Set<string>();
  const placements: StreetLabelPlacement[] = [];

  for (let i = 0; i < sorted.length; i += 1) {
    const seg = sorted[i];
    const cleanName = seg.name!.trim();
    const isLandmark = Boolean(seg.isLandmarkStreet);

    // Avoid repeating the same street name twice on split sub-segments unless unique
    const nameKey = cleanName.toLowerCase();
    if (seenNames.has(nameKey)) continue;

    const smoothed = smoothRoutePolyline(seg.points, 3);
    if (smoothed.length < 2) continue;

    const cumLen: number[] = new Array(smoothed.length);
    cumLen[0] = 0;
    for (let k = 1; k < smoothed.length; k += 1) {
      cumLen[k] =
        cumLen[k - 1] +
        Math.hypot(
          smoothed[k][0] - smoothed[k - 1][0],
          smoothed[k][1] - smoothed[k - 1][1],
        );
    }
    const totalLen = cumLen[cumLen.length - 1];
    if (totalLen < 28) continue;

    const fontSize = Math.max(
      1.4,
      (isLandmark ? 10.6 : 9.4) * scaleComp,
    );
    const estW = estimateTextWidth(cleanName, fontSize, false, 0.35 * scaleComp);
    const estH = fontSize * 1.22;
    // Minor lanes too short to carry their own name are dropped rather than overhanging into soup
    if (!isLandmark && estW > totalLen * 1.1) continue;
    const tangentHalfWindow = Math.min(18, Math.max(6, totalLen * 0.14));

    const ratios = [0.5, 0.38, 0.62, 0.28, 0.72, 0.44, 0.56, 0.2, 0.8, 0.33, 0.67];
    let chosen: StreetLabelPlacement | null = null;
    let fallback: { placement: StreetLabelPlacement; score: number } | null = null;

    for (let r = 0; r < ratios.length; r += 1) {
      const s = totalLen * ratios[r];
      const pos = samplePolylineAtDistance(smoothed, cumLen, s);
      const p0 = samplePolylineAtDistance(smoothed, cumLen, Math.max(0, s - tangentHalfWindow));
      const p1 = samplePolylineAtDistance(
        smoothed,
        cumLen,
        Math.min(totalLen, s + tangentHalfWindow),
      );
      const dx = p1[0] - p0[0];
      const dy = p1[1] - p0[1];
      if (Math.hypot(dx, dy) < 1e-3) continue;

      const angleRad = normalizeUprightAngleRad(Math.atan2(dy, dx));
      const angleDeg = (angleRad * 180) / Math.PI;
      const nx = -Math.sin(angleRad);
      const ny = Math.cos(angleRad);
      const nudgeDist = Math.max(8.5 * scaleComp, seg.width * 0.5 + fontSize * 0.55);

      // Small probes along the street normal (on-road first, then clear verge bands)
      const offsets = [0, -nudgeDist, nudgeDist, -nudgeDist * 1.8, nudgeDist * 1.8];
      for (let oi = 0; oi < offsets.length; oi += 1) {
        const off = offsets[oi];
        const candPos: Vec2 = [pos[0] + nx * off, pos[1] + ny * off];
        const box = computeRotatedBox(candPos, estW, estH, angleRad, scaleComp);
        const oriented: OrientedLabelBox = {
          center: candPos,
          halfW: estW * 0.5 + 2.5 * scaleComp,
          halfH: estH * 0.5 + 1.8 * scaleComp,
          angle: angleRad,
        };

        let penalty = Math.abs(off) * 0.4;
        // Hard collisions: other labels / badges, wall strokes, monumental roofs
        let hardCollided = false;
        for (let b = 0; b < usedBoxes.length; b += 1) {
          if (boxesOverlap(box, usedBoxes[b])) {
            hardCollided = true;
            penalty += boxOverlapArea(box, usedBoxes[b]) + 80;
          }
        }
        if (orientedLabelHitsWall(obstacleField, oriented, 2.4 * scaleComp)) {
          hardCollided = true;
          penalty += 160;
        }
        if (orientedLabelHitsBridge(obstacleField, oriented, 2.8 * scaleComp)) {
          hardCollided = true;
          penalty += 180;
        }
        if (orientedLabelHitsWater(obstacleField, oriented, 2.0 * scaleComp)) {
          hardCollided = true;
          penalty += 160;
        }
        const roofHits = orientedLabelRoofHits(obstacleField, oriented, 1.4 * scaleComp);
        if (roofHits > 0) {
          hardCollided = true;
          penalty += 120 * roofHits;
        }
        // Soft collision: too close to a landmark badge center
        let softCollided = false;
        const lmClearance = 22 * scaleComp;
        for (let lc = 0; lc < landmarkCenters.length; lc += 1) {
          const d = Math.hypot(
            candPos[0] - landmarkCenters[lc][0],
            candPos[1] - landmarkCenters[lc][1],
          );
          if (d < lmClearance) {
            softCollided = true;
            penalty += (lmClearance - d) * 18;
          }
        }

        const candidate: StreetLabelPlacement = {
          streetId: seg.id,
          name: cleanName,
          isLandmarkStreet: isLandmark,
          position: candPos,
          angleRad,
          angleDeg,
          fontSize,
          box,
        };

        if (!hardCollided && !softCollided) {
          chosen = candidate;
          break;
        }
        if (!fallback || penalty < fallback.score) {
          fallback = { placement: candidate, score: penalty };
        }
      }
      if (chosen) break;
    }

    const finalPlacement = chosen ?? (isLandmark && fallback ? fallback.placement : null);
    if (finalPlacement) {
      usedBoxes.push(inflateLabelBox(finalPlacement.box, 1.2 * scaleComp));
      seenNames.add(nameKey);
      placements.push(finalPlacement);
    }
  }

  return placements;
}

function inflateLabelBox(box: BBox, pad: number): BBox {
  return [box[0] - pad, box[1] - pad, box[2] + pad, box[3] + pad];
}
/* -------------------------------------------------------------------------- */
/* Vertical Link Helpers (Shared Canvas 2D + Headless SVG)                    */
/* -------------------------------------------------------------------------- */

function resolveVerticalLinkColor(
  kind: StreetVerticalLink['kind'],
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
): string {
  if (kind === 'portal') return theme.isDark || palette.isUnderworld ? '#c8a566' : '#6c4d5b';
  if (kind === 'elevator') return theme.isDark || palette.isUnderworld ? '#9bb0bd' : '#43606e';
  if (kind === 'ramp') return theme.isDark || palette.isUnderworld ? '#9ab08e' : '#4f6448';
  return palette.verticalLinkAccent;
}

/* -------------------------------------------------------------------------- */
/* Canvas 2D Street Layout Painter                                            */
/* -------------------------------------------------------------------------- */

function tracePoly(ctx: CanvasRenderingContext2D, ring: readonly Vec2[]): void {
  if (ring.length < 3) return;
  ctx.moveTo(ring[0][0], ring[0][1]);
  for (let i = 1; i < ring.length; i += 1) {
    ctx.lineTo(ring[i][0], ring[i][1]);
  }
  ctx.closePath();
}

function tracePolyOffset(
  ctx: CanvasRenderingContext2D,
  ring: readonly Vec2[],
  ox: number,
  oy: number,
): void {
  if (ring.length < 3) return;
  ctx.moveTo(ring[0][0] + ox, ring[0][1] + oy);
  for (let i = 1; i < ring.length; i += 1) {
    ctx.lineTo(ring[i][0] + ox, ring[i][1] + oy);
  }
  ctx.closePath();
}

function traceLine(ctx: CanvasRenderingContext2D, pts: readonly Vec2[]): void {
  if (pts.length < 2) return;
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 1; i < pts.length; i += 1) {
    ctx.lineTo(pts[i][0], pts[i][1]);
  }
}

export interface RenderStreetLayoutOptions {
  sceneWidth: number;
  sceneHeight: number;
  scaleComp?: number;
  /** Current viewport zoom scale (`0.25`..`24`), used for smart building LOD & crisp vector strokes. */
  viewportScale?: number;
  /** Optional label-sizing viewport scale override (defaults to `viewportScale`; preserves poster-legible labels on 2x/4x full-map PNG exports). */
  labelViewportScale?: number;
  paperTile?: HTMLCanvasElement | null;
  background?: 'theme' | 'transparent' | string;
  showGrid?: boolean;
  clipBounds?: BBox;
  /** Optional map of `settlementEntityId -> displayName` for live renames. */
  landmarkNameOverrides?: ReadonlyMap<string, string>;
}

function drawStreetRailCanvas(
  ctx: CanvasRenderingContext2D,
  seg: StreetSegment,
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
  scaleComp: number,
  unitScale = 1,
): void {
  if (seg.points.length < 2) return;
  const smoothed = smoothRoutePolyline(seg.points, 4);
  const gauge = Math.max(1.4, Math.min(7.5, seg.width * 0.72));
  const railW = Math.max(0.32, Math.min(1.15, 1.05 * unitScale) * scaleComp);

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // Ballast bed
  ctx.strokeStyle = palette.railBallast;
  ctx.globalAlpha = 0.85;
  ctx.lineWidth = gauge + Math.max(1.2, 4.0 * unitScale);
  ctx.beginPath();
  traceLine(ctx, smoothed);
  ctx.stroke();

  // Ties / sleepers
  ctx.globalAlpha = 0.92;
  if (theme.id === 'modern-atlas' && !palette.isUnderworld) {
    ctx.strokeStyle = palette.railColor;
    ctx.lineWidth = Math.max(1.1, gauge * 0.65);
    ctx.beginPath();
    traceLine(ctx, smoothed);
    ctx.stroke();

    ctx.strokeStyle = palette.railTieColor;
    ctx.lineWidth = Math.max(0.55, gauge * 0.36);
    ctx.setLineDash([Math.max(2.2, 6 * unitScale), Math.max(2.2, 6 * unitScale)]);
    ctx.lineCap = 'butt';
    ctx.beginPath();
    traceLine(ctx, smoothed);
    ctx.stroke();
    ctx.setLineDash([]);
  } else {
    const tieSpacing = Math.max(2.4, gauge * 2.0);
    const tieHalf = gauge * 0.9;
    const ties = sampleRouteAlongArc(smoothed, tieSpacing, tieSpacing * 0.5);
    ctx.strokeStyle = palette.railTieColor;
    ctx.lineWidth = Math.max(0.28, railW * 0.92);
    ctx.beginPath();
    for (let i = 0; i < ties.length; i += 1) {
      const t = ties[i];
      ctx.moveTo(
        t.point[0] - t.normal[0] * tieHalf,
        t.point[1] - t.normal[1] * tieHalf,
      );
      ctx.lineTo(
        t.point[0] + t.normal[0] * tieHalf,
        t.point[1] + t.normal[1] * tieHalf,
      );
    }
    ctx.stroke();

    const leftRail = offsetPolyline(smoothed, gauge * 0.46);
    const rightRail = offsetPolyline(smoothed, -gauge * 0.46);
    ctx.strokeStyle = palette.railColor;
    ctx.lineWidth = railW;
    ctx.beginPath();
    traceLine(ctx, leftRail);
    ctx.stroke();
    ctx.beginPath();
    traceLine(ctx, rightRail);
    ctx.stroke();
  }

  ctx.restore();
}

function drawBridgeCanvas(
  ctx: CanvasRenderingContext2D,
  bridge: NonNullable<StreetWaterFeature['bridges']>[number],
  palette: StreetLayoutPalette,
  scaleComp: number,
  unitScale = 1,
): void {
  const [x, y] = bridge.position;
  const dims = computeBridgeDimensions(bridge, unitScale);
  const { halfLen, halfW, wingOut, wingDrop } = dims;
  const shX = Math.max(0.55, Math.min(2.0 * unitScale, halfW * 0.48));
  const shY = Math.max(0.65, Math.min(2.3 * unitScale, halfW * 0.56));
  const parapetW = Math.max(0.32, Math.min(halfW * 0.34, 1.35 * Math.min(unitScale, scaleComp)));

  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(bridge.angle);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // Subtle drop shadow cast onto water strictly beneath the slim bridge span
  ctx.fillStyle = palette.bridgeShadow;
  ctx.fillRect(-halfLen + shX, -halfW + shY, halfLen * 2, halfW * 2);

  // Crisp narrow stone bridge deck flaring cleanly into splayed wing-wall abutments
  // so bank road approaches meet the masonry deck with zero visible gap or seam
  ctx.fillStyle = palette.bridgeDeck;
  ctx.beginPath();
  ctx.moveTo(-halfLen - wingOut, -halfW - wingDrop);
  ctx.lineTo(-halfLen, -halfW);
  ctx.lineTo(halfLen, -halfW);
  ctx.lineTo(halfLen + wingOut, -halfW - wingDrop);
  ctx.lineTo(halfLen + wingOut, halfW + wingDrop);
  ctx.lineTo(halfLen, halfW);
  ctx.lineTo(-halfLen, halfW);
  ctx.lineTo(-halfLen - wingOut, halfW + wingDrop);
  ctx.closePath();
  ctx.fill('nonzero');

  // Subtle central stone arch rib line hinting at vaulted masonry span
  ctx.strokeStyle = palette.bridgeParapet;
  ctx.globalAlpha = 0.24;
  ctx.lineWidth = Math.max(0.24, parapetW * 0.65);
  ctx.beginPath();
  ctx.moveTo(0, -halfW);
  ctx.lineTo(0, halfW);
  ctx.stroke();
  ctx.globalAlpha = 1;

  // Thin stone parapets with delicate splayed wing-wall abutments
  ctx.strokeStyle = palette.bridgeParapet;
  ctx.lineWidth = parapetW;
  ctx.beginPath();
  ctx.moveTo(-halfLen - wingOut, -halfW - wingDrop);
  ctx.lineTo(-halfLen, -halfW);
  ctx.lineTo(halfLen, -halfW);
  ctx.lineTo(halfLen + wingOut, -halfW - wingDrop);
  ctx.moveTo(-halfLen - wingOut, halfW + wingDrop);
  ctx.lineTo(-halfLen, halfW);
  ctx.lineTo(halfLen, halfW);
  ctx.lineTo(halfLen + wingOut, halfW + wingDrop);
  ctx.stroke();

  ctx.restore();
}

function drawMoatRingCanvas(
  ctx: CanvasRenderingContext2D,
  wall: StreetWallRing,
  palette: StreetLayoutPalette,
  scaleComp: number,
  unitScale = 1,
): void {
  const moat = resolveMoatRings(wall, unitScale);
  if (!moat) return;
  const wobbleAmp = clampVal(0.45 * unitScale, 0.2, 0.55);
  const outerJ = jitterClosedRing(moat.outer, `moat_o_${wall.outerRing.length}`, wobbleAmp, 16);
  // Preserve winding strictly for `'nonzero'` fill (single closed C-ribbon or CW outer + CCW inner hole)
  const outer = orientRingForNonZero(outerJ, true);
  const inner = moat.inner
    ? orientRingForNonZero(jitterClosedRing(moat.inner, `moat_i_${wall.outerRing.length}`, wobbleAmp, 16), false)
    : null;
  if (outer.length < 3 || (inner !== null && inner.length < 3)) return;

  const traceMoatContour = (): void => {
    tracePoly(ctx, outer);
    if (inner) tracePoly(ctx, inner);
  };

  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  // Soft outer shallow bank wash
  ctx.beginPath();
  tracePoly(ctx, outer);
  ctx.strokeStyle = palette.moatShallow;
  ctx.lineWidth = Math.max(1.4, 4.2 * unitScale);
  ctx.globalAlpha = 0.45;
  ctx.stroke();

  // Strictly `'nonzero'` moat water fill (CW outer + optional CCW inner hole)
  ctx.globalAlpha = 1;
  ctx.beginPath();
  traceMoatContour();
  ctx.fillStyle = palette.moatFill;
  ctx.fill('nonzero');

  // Clipped copperplate bank watercolor darkening + parallel contour ripple hatching inside the moat!
  ctx.save();
  ctx.beginPath();
  traceMoatContour();
  ctx.clip('nonzero');

  // Bank watercolor darkening wash
  ctx.strokeStyle = palette.moatStroke;
  ctx.globalAlpha = 0.22;
  ctx.lineWidth = Math.max(2.6, 8.2 * unitScale);
  ctx.beginPath();
  traceMoatContour();
  ctx.stroke();

  // Fine parallel copperplate wave/ripple contour lines running along moat banks
  ctx.strokeStyle = palette.moatShimmer;
  const rippleLW = Math.max(0.32, 0.85 * Math.min(unitScale, scaleComp));
  const rippleOffsets = [2.8, 6.2, 9.8];
  for (let ri = 0; ri < rippleOffsets.length; ri += 1) {
    ctx.globalAlpha = ri === 0 ? 0.56 : ri === 1 ? 0.38 : 0.24;
    ctx.lineWidth = rippleLW;
    ctx.setLineDash([
      Math.max(4, (11 + ri * 4) * unitScale),
      Math.max(2.8, (5.5 + ri * 3) * unitScale),
    ]);
    ctx.lineDashOffset = ri * 5.2 * unitScale;
    ctx.beginPath();
    traceMoatContour();
    ctx.stroke();
    // Draw at offset width band
    ctx.lineWidth = Math.max(0.35, rippleOffsets[ri] * unitScale);
    ctx.globalAlpha = 0.08;
    ctx.stroke();
  }
  ctx.setLineDash([]);
  ctx.restore();

  // Crisp sepia-slate outer & inner stone retaining bank outlines
  ctx.strokeStyle = palette.moatStroke;
  ctx.lineWidth = Math.max(0.45, 1.3 * Math.min(unitScale, scaleComp));
  ctx.beginPath();
  traceMoatContour();
  ctx.stroke();

  ctx.restore();
}

function pointInClosedRing(pt: Vec2, ring: readonly Vec2[]): boolean {
  const n = ring.length;
  if (n < 3) return false;
  const px = pt[0];
  const py = pt[1];
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

/**
 * Finds all distinct positive ray intersection distances from `origin` along unit direction
 * `(dx, dy)` to edges of closed `ring`, sorted ascending.
 */
function rayAllDistancesToClosedRing(
  origin: Vec2,
  dx: number,
  dy: number,
  ring: readonly Vec2[],
): number[] {
  const n = ring.length;
  if (n < 3) return [];
  const hits: number[] = [];
  for (let i = 0; i < n; i += 1) {
    const a = ring[i];
    const b = ring[(i + 1) % n];
    const sx = b[0] - a[0];
    const sy = b[1] - a[1];
    const denom = dx * sy - dy * sx;
    if (Math.abs(denom) < 1e-8) continue;
    const qpx = a[0] - origin[0];
    const qpy = a[1] - origin[1];
    const t = (qpx * sy - qpy * sx) / denom;
    const u = (qpx * dy - qpy * dx) / denom;
    if (t > 0.25 && u >= -1e-4 && u <= 1 + 1e-4) {
      hits.push(t);
    }
  }
  if (hits.length <= 1) return hits;
  hits.sort((u, v) => u - v);
  const deduped: number[] = [hits[0]];
  for (let i = 1; i < hits.length; i += 1) {
    if (hits[i] - deduped[deduped.length - 1] > 0.5) {
      deduped.push(hits[i]);
    }
  }
  return deduped;
}

/**
 * Finds the exact positive ray intersection distance from `origin` along unit direction
 * `(dx, dy)` to any edge of closed `ring` (returns `null` if no forward hit).
 */
function rayDistanceToClosedRing(
  origin: Vec2,
  dx: number,
  dy: number,
  ring: readonly Vec2[],
): number | null {
  const hits = rayAllDistancesToClosedRing(origin, dx, dy, ring);
  return hits.length > 0 ? hits[0] : null;
}

/**
 * Computes exact moat gate causeway geometry spanning 100% of `moatInnerRing -> moatOuterRing`
 * (or entering/exiting a closed C-shaped ribbon moat) with clean bank landings on both ends.
 * Returns `null` for harbor gates or gates facing open bay water where no moat ribbon exists.
 */
function computeMoatCausewaySpan(
  wall: StreetWallRing,
  gate: StreetWallGate,
  wcx: number,
  wcy: number,
  thickness: number,
  unitScale: number,
): { outSign: 1 | -1; startX: number; endX: number; spanLen: number; halfW: number } | null {
  if (gate.kind === 'harbor_gate') return null;
  const moat = resolveMoatRings(wall, unitScale);
  if (!moat) return null;

  const [gx, gy] = gate.position;
  const cosA = Math.cos(gate.angle);
  const sinA = Math.sin(gate.angle);
  const probeDist = Math.max(4, thickness);
  const plusInside = pointInClosedRing([gx + cosA * probeDist, gy + sinA * probeDist], wall.outerRing);
  const minusInside = pointInClosedRing([gx - cosA * probeDist, gy - sinA * probeDist], wall.outerRing);
  let outSign: 1 | -1;
  if (plusInside !== minusInside) {
    outSign = plusInside ? -1 : 1;
  } else {
    const dot = cosA * (gx - wcx) + sinA * (gy - wcy);
    outSign = dot >= 0 ? 1 : -1;
  }
  const dirX = cosA * outSign;
  const dirY = sinA * outSign;

  let dInner: number;
  let dOuter: number;

  if (!moat.inner) {
    // Closed C-shaped ribbon moat: raycast entry + exit across `moat.outer` only;
    // skip gates on the open bay / harbor side where the ribbon terminates.
    const hits = rayAllDistancesToClosedRing(gate.position, dirX, dirY, moat.outer);
    const gateInsideRibbon = pointInClosedRing(gate.position, moat.outer);
    if (gateInsideRibbon) {
      if (hits.length < 1 || hits[0] <= 1.5 || hits[0] >= 70) return null;
      dInner = 0.5;
      dOuter = hits[0];
    } else {
      if (hits.length < 2 || hits[0] >= 55 || hits[1] <= hits[0] + 1.5 || hits[1] >= 95 || hits[1] - hits[0] >= 65) {
        return null;
      }
      dInner = hits[0];
      dOuter = hits[1];
    }
  } else {
    const hitInner = rayDistanceToClosedRing(gate.position, dirX, dirY, moat.inner);
    const hitOuter = rayDistanceToClosedRing(gate.position, dirX, dirY, moat.outer);
    const fallbackInner = Math.max(thickness * 0.45, 2.2);
    const fallbackOuter = Math.max(
      fallbackInner + Math.max(12, 18 * unitScale),
      thickness * 0.85 + 17.5,
    );
    dInner = hitInner !== null && hitInner < 60 ? hitInner : fallbackInner;
    dOuter =
      hitOuter !== null && hitOuter > dInner + 1.5 && hitOuter < 90
        ? hitOuter
        : Math.max(dInner + 12, fallbackOuter);
  }

  const innerLanding = Math.max(0.8, thickness * 0.35);
  const outerLanding = Math.max(2.0, 2.8 * Math.max(0.55, unitScale));
  const nearDist = Math.max(0, dInner - innerLanding);
  const farDist = dOuter + outerLanding;
  const startX = outSign > 0 ? nearDist : -farDist;
  const endX = outSign > 0 ? farDist : -nearDist;
  const spanLen = Math.max(4, endX - startX);
  const halfW = Math.max(2.6, Math.max(6.2 * unitScale, thickness * 0.82));
  return { outSign, startX, endX, spanLen, halfW };
}

function drawMoatGateCausewayCanvas(
  ctx: CanvasRenderingContext2D,
  wall: StreetWallRing,
  palette: StreetLayoutPalette,
  scaleComp: number,
  unitScale = 1,
): void {
  if (!wall.hasMoat || !wall.gates || wall.gates.length === 0) return;
  const [wcx, wcy] = computePolygonCentroid(wall.outerRing);
  const thickness = Math.max(1.8 * unitScale + 1.1, wall.thickness || 7);

  ctx.save();
  ctx.lineCap = 'butt';
  ctx.lineJoin = 'round';

  for (let i = 0; i < wall.gates.length; i += 1) {
    const gate = wall.gates[i];
    const [gx, gy] = gate.position;
    const span = computeMoatCausewaySpan(
      wall,
      gate,
      wcx,
      wcy,
      thickness,
      unitScale,
    );
    if (!span) continue;
    const { startX, endX, spanLen, halfW } = span;
    const shX = 1.6 * unitScale;
    const shY = 2.0 * unitScale;

    ctx.save();
    ctx.translate(gx, gy);
    ctx.rotate(gate.angle);

    ctx.fillStyle = palette.bridgeShadow;
    ctx.fillRect(startX + shX, -halfW + shY, spanLen, halfW * 2);

    ctx.fillStyle = palette.bridgeDeck;
    ctx.fillRect(startX, -halfW, spanLen, halfW * 2);

    ctx.strokeStyle = palette.bridgeParapet;
    ctx.lineWidth = Math.max(0.38, 1.4 * Math.min(unitScale, scaleComp));
    ctx.beginPath();
    ctx.moveTo(startX, -halfW);
    ctx.lineTo(endX, -halfW);
    ctx.moveTo(startX, halfW);
    ctx.lineTo(endX, halfW);
    ctx.stroke();

    ctx.restore();
  }

  ctx.restore();
}

function drawDockedSailboatsCanvas(
  ctx: CanvasRenderingContext2D,
  boats: readonly DockedSailboat[],
  palette: StreetLayoutPalette,
  scaleComp: number,
): void {
  if (boats.length === 0) return;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  for (let i = 0; i < boats.length; i += 1) {
    const boat = boats[i];
    const halfL = boat.length * 0.5;
    const halfB = boat.beam * 0.5;

    ctx.save();
    ctx.translate(boat.position[0], boat.position[1]);
    ctx.rotate(boat.angle);

    // Subtle water wake / ripple halo
    ctx.strokeStyle = palette.sailWake;
    ctx.lineWidth = Math.max(0.75, 0.9 * scaleComp);
    ctx.beginPath();
    ctx.ellipse(0, 0, halfL + 1.8, halfB + 1.4, 0, 0, Math.PI * 2);
    ctx.stroke();

    // Soft hull shadow
    ctx.fillStyle = palette.bridgeShadow;
    ctx.beginPath();
    ctx.moveTo(halfL + 1.2, 1.4);
    ctx.quadraticCurveTo(halfL * 0.2 + 1.2, -halfB + 1.4, -halfL + 1.2, -halfB * 0.72 + 1.4);
    ctx.lineTo(-halfL + 1.2, halfB * 0.72 + 1.4);
    ctx.quadraticCurveTo(halfL * 0.2 + 1.2, halfB + 1.4, halfL + 1.2, 1.4);
    ctx.closePath();
    ctx.fill();

    // Pointed wooden hull
    ctx.fillStyle = palette.sailHull;
    ctx.strokeStyle = palette.sailHullStroke;
    ctx.lineWidth = Math.max(0.7, 0.85 * scaleComp);
    ctx.beginPath();
    ctx.moveTo(halfL, 0);
    ctx.quadraticCurveTo(halfL * 0.2, -halfB, -halfL, -halfB * 0.72);
    ctx.lineTo(-halfL, halfB * 0.72);
    ctx.quadraticCurveTo(halfL * 0.2, halfB, halfL, 0);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    if (boat.hasSail) {
      // Billowing triangular canvas sail
      const sf = boat.sailFlip;
      ctx.fillStyle = palette.sailCanvas;
      ctx.strokeStyle = palette.sailCanvasStroke;
      ctx.lineWidth = Math.max(0.65, 0.8 * scaleComp);
      ctx.beginPath();
      ctx.moveTo(halfL * 0.38, -halfB * 0.1 * sf);
      ctx.quadraticCurveTo(0, halfB * 1.45 * sf, -halfL * 0.52, halfB * 0.28 * sf);
      ctx.lineTo(halfL * 0.1, -halfB * 0.35 * sf);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    } else {
      // Cross thwarts on open cargo skiff
      ctx.strokeStyle = palette.pierPlank;
      ctx.lineWidth = Math.max(0.6, 0.75 * scaleComp);
      ctx.beginPath();
      ctx.moveTo(-halfL * 0.3, -halfB * 0.6);
      ctx.lineTo(-halfL * 0.3, halfB * 0.6);
      ctx.moveTo(halfL * 0.15, -halfB * 0.55);
      ctx.lineTo(halfL * 0.15, halfB * 0.55);
      ctx.stroke();
    }

    // Tiny mast post dot
    ctx.fillStyle = palette.sailHullStroke;
    ctx.beginPath();
    ctx.arc(halfL * 0.08, 0, Math.max(0.85, 1.0 * scaleComp), 0, Math.PI * 2);
    ctx.fill();

    ctx.restore();
  }

  ctx.restore();
}

function drawMarketStallsCanvas(
  ctx: CanvasRenderingContext2D,
  stalls: readonly StreetMarketStall[],
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
  scaleComp: number,
  clipBounds?: BBox,
  viewportScale = 1,
): void {
  if (stalls.length === 0) return;
  const safeZoom = Math.max(0.25, Number.isFinite(viewportScale) ? viewportScale : 1);
  const lod = resolveStreetZoomLod(safeZoom);
  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  for (let i = 0; i < stalls.length; i += 1) {
    const st = stalls[i];
    if (clipBounds && !isPointNearClip(st.center, clipBounds, 12)) continue;
    const sw = Math.max(0.55, st.width);
    const sh = Math.max(0.4, st.height);
    const hw = sw * 0.5;
    const hh = sh * 0.5;
    const awning = resolveMutedAwningColor(st.awningColor, theme, palette.isUnderworld);
    const shX = Math.min(1.1, sw * 0.16);
    const shY = Math.min(1.25, sh * 0.22);

    ctx.save();
    ctx.translate(st.center[0], st.center[1]);
    ctx.rotate(st.angle);

    // Soft translucent SE stall shadow
    ctx.fillStyle = palette.buildingShadow;
    ctx.fillRect(-hw + shX, -hh + shY, sw, sh);

    // Restrained warm awning base fill
    ctx.fillStyle = awning;
    ctx.fillRect(-hw, -hh, sw, sh);

    // Delicate linen stripes visible at mid/close zoom (restrained, never circus-bright)
    if (!lod.isMacroOverview || sw * safeZoom >= 3.5) {
      const stripeCount = sw >= 4.2 ? 5 : 3;
      const stripeW = sw / stripeCount;
      ctx.fillStyle = palette.stallStripeAlt;
      ctx.globalAlpha = lod.isMacroOverview ? 0.45 : 0.72;
      for (let k = 1; k < stripeCount; k += 2) {
        ctx.fillRect(-hw + k * stripeW, -hh, stripeW, sh);
      }
      ctx.globalAlpha = 1;
    }

    // Subtle shaded SE half on pitched tent awning
    ctx.fillStyle = 'rgba(64, 48, 34, 0.12)';
    ctx.fillRect(-hw, 0, sw, hh);

    // Ultra-fine sepia canopy outline only from LOD 2 upward (borderless silkiness at LOD 1!)
    if (!lod.isMacroOverview) {
      const borderW = Math.min(
        Math.min(sw, sh) * 0.14,
        clampVal((0.46 * scaleComp) / Math.max(1, safeZoom * 0.8), 0.05, 0.34),
      );
      ctx.strokeStyle = palette.stallStroke;
      ctx.globalAlpha = 0.58 * lod.hairlineAlpha;
      ctx.lineWidth = borderW;
      ctx.strokeRect(-hw, -hh, sw, sh);
      ctx.globalAlpha = 1;

      if (lod.isStreetLevel && sw * safeZoom >= 3.6) {
        ctx.strokeStyle = 'rgba(252, 245, 228, 0.48)';
        ctx.lineWidth = Math.max(0.05, borderW * 0.75);
        ctx.beginPath();
        ctx.moveTo(-hw + sw * 0.12, 0);
        ctx.lineTo(hw - sw * 0.12, 0);
        ctx.stroke();
      }
    }

    ctx.restore();
  }

  ctx.restore();
}

function drawTreesCanvas(
  ctx: CanvasRenderingContext2D,
  trees: readonly StreetTreeDot[],
  palette: StreetLayoutPalette,
  scaleComp: number,
  clipBounds?: BBox,
  unitScale = 1,
  viewportScale = 1,
): void {
  if (trees.length === 0) return;
  const safeZoom = Math.max(0.25, Number.isFinite(viewportScale) ? viewportScale : 1);
  const lod = resolveStreetZoomLod(safeZoom);
  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  const visible: Array<{ tree: StreetTreeDot; geom: ReturnType<typeof computeTreeCanopyLobes> }> = [];
  for (let i = 0; i < trees.length; i += 1) {
    const t = trees[i];
    if (clipBounds && !isPointNearClip(t.position, clipBounds, 18)) continue;
    visible.push({
      tree: t,
      geom: computeTreeCanopyLobes(t.position[0], t.position[1], t.radius, i, t.kind),
    });
  }
  if (visible.length === 0) {
    ctx.restore();
    return;
  }

  // Pass 1: Chunked soft SE cast ground shadows across overlapping Poisson clusters
  ctx.fillStyle = palette.treeShadow;
  ctx.beginPath();
  let tc = 0;
  for (let i = 0; i < visible.length; i += 1) {
    const { tree, geom } = visible[i];
    const sx = tree.position[0] + geom.shadowDx;
    const sy = tree.position[1] + geom.shadowDy;
    for (let li = 0; li < geom.lobes.length; li += 1) {
      const lobe = geom.lobes[li];
      const lx = sx + lobe.dx;
      const ly = sy + lobe.dy;
      ctx.moveTo(lx + lobe.r, ly);
      ctx.arc(lx, ly, lobe.r, 0, Math.PI * 2);
    }
    tc += 1;
    if (tc >= CANVAS_PATH_CHUNK) {
      ctx.fill('nonzero');
      ctx.beginPath();
      tc = 0;
    }
  }
  if (tc > 0) ctx.fill('nonzero');

  // Pass 2: Chunked soft muted sage-olive watercolor wash merging overlapping canopies cleanly
  ctx.fillStyle = palette.treeCanopyMid;
  ctx.beginPath();
  tc = 0;
  for (let i = 0; i < visible.length; i += 1) {
    const { tree, geom } = visible[i];
    if (tree.kind === 'avenue') continue;
    const [tx, ty] = tree.position;
    for (let li = 0; li < geom.lobes.length; li += 1) {
      const lobe = geom.lobes[li];
      const lx = tx + lobe.dx;
      const ly = ty + lobe.dy;
      ctx.moveTo(lx + lobe.r * 1.04, ly);
      ctx.arc(lx, ly, lobe.r * 1.04, 0, Math.PI * 2);
    }
    tc += 1;
    if (tc >= CANVAS_PATH_CHUNK) {
      ctx.fill('nonzero');
      ctx.beginPath();
      tc = 0;
    }
  }
  if (tc > 0) ctx.fill('nonzero');

  ctx.fillStyle = palette.treeAvenueFill;
  ctx.beginPath();
  tc = 0;
  for (let i = 0; i < visible.length; i += 1) {
    const { tree, geom } = visible[i];
    if (tree.kind !== 'avenue') continue;
    const [tx, ty] = tree.position;
    for (let li = 0; li < geom.lobes.length; li += 1) {
      const lobe = geom.lobes[li];
      const lx = tx + lobe.dx;
      const ly = ty + lobe.dy;
      ctx.moveTo(lx + lobe.r * 1.02, ly);
      ctx.arc(lx, ly, lobe.r * 1.02, 0, Math.PI * 2);
    }
    tc += 1;
    if (tc >= CANVAS_PATH_CHUNK) {
      ctx.fill('nonzero');
      ctx.beginPath();
      tc = 0;
    }
  }
  if (tc > 0) ctx.fill('nonzero');

  // Pass 3: Soft shaded SE moss depth wash (merged inside clusters, zero harsh marble rings!)
  ctx.fillStyle = palette.treeCanopyDark;
  ctx.beginPath();
  tc = 0;
  for (let i = 0; i < visible.length; i += 1) {
    const { tree, geom } = visible[i];
    const [tx, ty] = tree.position;
    for (let li = 0; li < geom.lobes.length; li += 1) {
      const lobe = geom.lobes[li];
      if (lobe.tone !== 'dark') continue;
      const lx = tx + lobe.dx;
      const ly = ty + lobe.dy;
      ctx.moveTo(lx + lobe.r * 0.88, ly);
      ctx.arc(lx, ly, lobe.r * 0.88, 0, Math.PI * 2);
    }
    tc += 1;
    if (tc >= CANVAS_PATH_CHUNK) {
      ctx.fill('nonzero');
      ctx.beginPath();
      tc = 0;
    }
  }
  if (tc > 0) ctx.fill('nonzero');

  // Pass 4: Gentle NW sunlit sage highlight wash
  ctx.fillStyle = palette.treeCanopyLight;
  ctx.beginPath();
  tc = 0;
  for (let i = 0; i < visible.length; i += 1) {
    const { tree, geom } = visible[i];
    const [tx, ty] = tree.position;
    for (let li = 0; li < geom.lobes.length; li += 1) {
      const lobe = geom.lobes[li];
      if (lobe.tone !== 'light') continue;
      const lx = tx + lobe.dx;
      const ly = ty + lobe.dy;
      ctx.moveTo(lx + lobe.r * 0.82, ly);
      ctx.arc(lx, ly, lobe.r * 0.82, 0, Math.PI * 2);
    }
    const hx = tx + geom.highlightDx;
    const hy = ty + geom.highlightDy;
    ctx.moveTo(hx + geom.highlightR, hy);
    ctx.arc(hx, hy, geom.highlightR, 0, Math.PI * 2);
    tc += 1;
    if (tc >= CANVAS_PATH_CHUNK) {
      ctx.fill('nonzero');
      ctx.beginPath();
      tc = 0;
    }
  }
  if (tc > 0) ctx.fill('nonzero');

  // Pass 5: Delicate darker moss ink edge on outer canopies (whisper-thin; fades smoothly in LOD 2-3)
  const mossOutlineAlpha = lod.isMacroOverview ? 0.24 : 0.32 + 0.14 * lod.hairlineAlpha;
  const mossStrokeW = lod.isMacroOverview
    ? Math.max(0.14, 0.34 * Math.min(unitScale, scaleComp))
    : clampVal(0.45 / safeZoom, 0.05, 0.32);
  ctx.strokeStyle = palette.treeStroke;
  ctx.globalAlpha = mossOutlineAlpha;
  ctx.lineWidth = mossStrokeW;
  ctx.beginPath();
  tc = 0;
  for (let i = 0; i < visible.length; i += 1) {
    const { tree } = visible[i];
    const [tx, ty] = tree.position;
    const r = Math.max(0.55, tree.radius * 0.98);
    ctx.moveTo(tx + r, ty);
    ctx.arc(tx, ty, r, 0, Math.PI * 2);
    tc += 1;
    if (tc >= CANVAS_PATH_CHUNK) {
      ctx.stroke();
      ctx.beginPath();
      tc = 0;
    }
  }
  if (tc > 0) ctx.stroke();
  ctx.globalAlpha = 1;

  ctx.restore();
}

function drawGateCanvas(
  ctx: CanvasRenderingContext2D,
  gate: StreetWallGate,
  wallThickness: number,
  palette: StreetLayoutPalette,
  scaleComp: number,
  wallStyle?: WallRoleStyle,
  unitScale = 1,
): void {
  const [gx, gy] = gate.position;
  const span = Math.max(5.2, Math.max(12.5 * unitScale, wallThickness * 1.48));
  const towerR = Math.max(2.35, wallThickness * (wallStyle?.isInner ? 0.72 : 0.66));
  const tFill = wallStyle?.towerFill ?? palette.towerFill;
  const tStroke = wallStyle?.towerStroke ?? palette.towerStroke;
  const isPalace = Boolean(wallStyle?.isPalace);
  const shX = 1.8 * unitScale;
  const shY = 2.0 * unitScale;
  const strokeFactor = Math.min(unitScale, scaleComp);

  ctx.save();
  ctx.translate(gx, gy);
  ctx.rotate(gate.angle);
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  const accent =
    gate.kind === 'rail_gate'
      ? palette.railGateAccent
      : gate.kind === 'harbor_gate'
        ? palette.harborGateAccent
        : isPalace
          ? palette.palaceWallCrest
          : palette.gateStroke;

  // Clean open road gate passage flanked by narrow recessed stone threshold jambs
  // (NEVER draw an opaque solid wall bar across the open road between twin gate towers!)
  const jambHalfY = Math.max(1.5, span - towerR * 0.72);
  ctx.strokeStyle = wallStyle?.outer ?? palette.wallOuter;
  ctx.lineWidth = Math.max(0.28, 0.85 * strokeFactor);
  ctx.beginPath();
  ctx.moveTo(-towerR * 0.65, -jambHalfY);
  ctx.lineTo(towerR * 0.65, -jambHalfY);
  ctx.moveTo(-towerR * 0.65, jambHalfY);
  ctx.lineTo(towerR * 0.65, jambHalfY);
  ctx.stroke();

  for (const side of [-1, 1] as const) {
    const ty = side * span;
    if (isPalace) {
      // Ornate square imperial gatehouse towers
      const sq = towerR * 1.05;
      ctx.fillStyle = palette.wallShadow;
      ctx.fillRect(-sq + shX, ty - sq + shY, sq * 2, sq * 2);

      ctx.fillStyle = tFill;
      ctx.strokeStyle = tStroke;
      ctx.lineWidth = Math.max(0.38, 1.35 * strokeFactor);
      ctx.fillRect(-sq, ty - sq, sq * 2, sq * 2);
      ctx.strokeRect(-sq, ty - sq, sq * 2, sq * 2);

      ctx.strokeStyle = palette.palaceWallCrest;
      ctx.lineWidth = Math.max(0.28, 1.0 * strokeFactor);
      ctx.strokeRect(-sq * 0.56, ty - sq * 0.56, sq * 1.12, sq * 1.12);
    } else {
      ctx.fillStyle = palette.wallShadow;
      ctx.beginPath();
      ctx.arc(shX, ty + shY, towerR, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = tFill;
      ctx.strokeStyle = tStroke;
      ctx.lineWidth = Math.max(0.36, 1.3 * strokeFactor);
      ctx.beginPath();
      ctx.arc(0, ty, towerR, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      // Inner conical roof cap dot for 2.5D depth
      ctx.fillStyle = wallStyle?.crest ?? palette.wallCrest;
      ctx.beginPath();
      ctx.arc(-towerR * 0.16, ty - towerR * 0.16, towerR * 0.32, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  ctx.strokeStyle = accent;
  ctx.lineWidth = Math.max(0.55, 2.0 * strokeFactor);
  ctx.beginPath();
  ctx.moveTo(-towerR * 0.55, -span + towerR * 0.5);
  ctx.quadraticCurveTo(towerR * 0.48, 0, -towerR * 0.55, span - towerR * 0.5);
  ctx.stroke();

  if (gate.kind === 'rail_gate') {
    const railGap = Math.max(0.8, 2.4 * unitScale);
    ctx.strokeStyle = accent;
    ctx.lineWidth = Math.max(0.35, 1.25 * strokeFactor);
    ctx.beginPath();
    ctx.moveTo(-towerR * 1.35, -railGap);
    ctx.lineTo(towerR * 1.35, -railGap);
    ctx.moveTo(-towerR * 1.35, railGap);
    ctx.lineTo(towerR * 1.35, railGap);
    ctx.stroke();
  } else if (gate.kind === 'harbor_gate') {
    ctx.strokeStyle = accent;
    ctx.lineWidth = Math.max(0.35, 1.25 * strokeFactor);
    ctx.beginPath();
    ctx.moveTo(towerR * 0.2, -span * 0.45);
    ctx.lineTo(towerR * 0.9, 0);
    ctx.lineTo(towerR * 0.2, span * 0.45);
    ctx.stroke();
  }

  ctx.restore();
}

function drawWallRingCanvas(
  ctx: CanvasRenderingContext2D,
  wall: StreetWallRing,
  role: CityLandmarkRingHint,
  palette: StreetLayoutPalette,
  scaleComp: number,
  unitScale = 1,
): void {
  const style = resolveWallRoleStyle(role, palette);
  const thickness = Math.max(1.8 * unitScale + 1.1, (wall.thickness || 7) * style.thicknessMult);
  const hasRiverSegments = Array.isArray(wall.segments) && wall.segments.some((s) => s.length >= 2);
  const rawSegments = resolveWallDrawSegments(wall, thickness, unitScale);
  // Subtle hand-drawn weathered masonry pen wobble along fortification curtains
  const wallAmp = clampVal(0.48 * unitScale, 0.2, 0.62);
  const segments = rawSegments.map((seg, si) =>
    jitterPolyline(seg, `wall_${role}_${si}_${seg.length}`, wallAmp, 16, false),
  );
  const bastions =
    wall.bastions && wall.bastions.length > 0
      ? wall.bastions
      : hasRiverSegments
        ? []
        : selectWallBastionPoints(wall.outerRing, wall.gates, thickness, unitScale);
  const shX = 2.4 * unitScale;
  const shY = 2.9 * unitScale;
  const strokeFactor = Math.min(unitScale, scaleComp);

  ctx.save();
  ctx.lineCap = 'butt';
  ctx.lineJoin = 'round';

  if (segments.length > 0) {
    // 1. Soft translucent SE wall cast shadow
    ctx.strokeStyle = palette.wallShadow;
    ctx.lineWidth = thickness + Math.max(0.8, 2.6 * unitScale);
    ctx.beginPath();
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i];
      ctx.moveTo(seg[0][0] + shX, seg[0][1] + shY);
      for (let k = 1; k < seg.length; k += 1) {
        ctx.lineTo(seg[k][0] + shX, seg[k][1] + shY);
      }
    }
    ctx.stroke();

    // 2. Refined hand-inked aged sepia stone outer outline (never loud thick double-line hoops!)
    ctx.strokeStyle = style.outer;
    ctx.lineWidth = thickness + Math.max(0.55, 1.45 * unitScale);
    ctx.beginPath();
    for (let i = 0; i < segments.length; i += 1) {
      traceLine(ctx, segments[i]);
    }
    ctx.stroke();

    // 3. Weathered warm dressed stone masonry parapet fill
    ctx.strokeStyle = style.core;
    ctx.lineWidth = Math.max(0.95, thickness - Math.max(0.28, 0.55 * unitScale));
    ctx.beginPath();
    for (let i = 0; i < segments.length; i += 1) {
      traceLine(ctx, segments[i]);
    }
    ctx.stroke();

    // 4. Delicate pale stone crenellation ticks along parapet crest
    ctx.strokeStyle = style.crest;
    ctx.globalAlpha = 0.72;
    ctx.lineWidth = Math.max(0.32, thickness * (style.isPalace ? 0.24 : 0.18));
    ctx.setLineDash(
      style.isPalace
        ? [Math.max(1.5, 5.4 * unitScale), Math.max(1.2, 3.0 * unitScale)]
        : [Math.max(1.3, 3.8 * unitScale), Math.max(1.3, 3.8 * unitScale)],
    );
    ctx.beginPath();
    for (let i = 0; i < segments.length; i += 1) {
      traceLine(ctx, segments[i]);
    }
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;
  }

  // 5. Protruding corner bastions & watchtowers
  const bastionR = Math.max(1.5, thickness * (style.isInner ? 0.68 : 0.62));
  const bShX = 1.9 * unitScale;
  const bShY = 2.1 * unitScale;
  for (let i = 0; i < bastions.length; i += 1) {
    const [bx, by] = bastions[i];
    if (style.isPalace) {
      // Square imperial palace watchtower (`角楼`) with gilded roof trim
      const sq = bastionR * 1.02;
      ctx.fillStyle = palette.wallShadow;
      ctx.fillRect(bx - sq + bShX, by - sq + bShY, sq * 2, sq * 2);

      ctx.fillStyle = style.towerFill;
      ctx.strokeStyle = style.towerStroke;
      ctx.lineWidth = Math.max(0.38, 1.35 * strokeFactor);
      ctx.fillRect(bx - sq, by - sq, sq * 2, sq * 2);
      ctx.strokeRect(bx - sq, by - sq, sq * 2, sq * 2);

      ctx.strokeStyle = style.crest;
      ctx.lineWidth = Math.max(0.28, 1.0 * strokeFactor);
      ctx.strokeRect(bx - sq * 0.54, by - sq * 0.54, sq * 1.08, sq * 1.08);
    } else {
      ctx.fillStyle = palette.wallShadow;
      ctx.beginPath();
      ctx.arc(bx + bShX, by + bShY, bastionR, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = style.towerFill;
      ctx.strokeStyle = style.towerStroke;
      ctx.lineWidth = Math.max(0.36, 1.3 * strokeFactor);
      ctx.beginPath();
      ctx.arc(bx, by, bastionR, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      // Inner parapet collar on inner city bastions
      if (style.isInner) {
        ctx.strokeStyle = style.crest;
        ctx.lineWidth = Math.max(0.26, 0.92 * strokeFactor);
        ctx.beginPath();
        ctx.arc(bx, by, bastionR * 0.54, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
  }

  // 5b. Distinctive twin watergate towers at riverbank wall terminations (Paris 1572 style!)
  if (Array.isArray(wall.watergateTowers) && wall.watergateTowers.length > 0) {
    const wtR = Math.max(2.2, thickness * 0.95);
    for (let i = 0; i < wall.watergateTowers.length; i += 1) {
      const [wx, wy] = wall.watergateTowers[i];
      // Ground shadow
      ctx.fillStyle = palette.wallShadow;
      ctx.beginPath();
      ctx.arc(wx + bShX * 1.15, wy + bShY * 1.15, wtR * 1.06, 0, Math.PI * 2);
      ctx.fill();

      // Outer stone turret plinth & crenellated rim
      ctx.fillStyle = style.towerFill;
      ctx.strokeStyle = style.towerStroke;
      ctx.lineWidth = Math.max(0.42, 1.45 * strokeFactor);
      ctx.beginPath();
      ctx.arc(wx, wy, wtR, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      // Weathered stone turret crown cap (muted copperplate harmony, zero bright neon rings)
      ctx.fillStyle = style.crest;
      ctx.globalAlpha = 0.72;
      ctx.beginPath();
      ctx.arc(wx, wy, wtR * 0.54, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 1;

      ctx.strokeStyle = style.towerStroke;
      ctx.globalAlpha = 0.65;
      ctx.lineWidth = Math.max(0.24, 0.75 * strokeFactor);
      ctx.beginPath();
      ctx.arc(wx, wy, wtR * 0.54, 0, Math.PI * 2);
      ctx.stroke();
      ctx.globalAlpha = 1;

      // Subtle sunlit stone finial dot
      ctx.fillStyle = '#e8dec5';
      ctx.beginPath();
      ctx.arc(wx - wtR * 0.14, wy - wtR * 0.14, Math.max(0.45, wtR * 0.18), 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // 6. Twin-tower barbican gatehouses at every gate opening
  for (let i = 0; i < wall.gates.length; i += 1) {
    drawGateCanvas(ctx, wall.gates[i], thickness, palette, scaleComp, style, unitScale);
  }

  ctx.restore();
}

function drawDistrictLabelsCanvas(
  ctx: CanvasRenderingContext2D,
  districts: readonly PlacedDistrictLabelItem[],
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
  scaleComp: number,
): void {
  if (districts.length === 0) return;
  const family =
    theme.id === 'modern-atlas'
      ? theme.typography.sansFamily
      : CLASSICAL_SERIF_FONT;

  ctx.save();
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  for (let i = 0; i < districts.length; i += 1) {
    const item = districts[i];
    const text = item.label.name.trim();
    if (!text) continue;
    const spacing = resolveDistrictLabelTracking(text, scaleComp);
    ctx.font = `700 ${item.fontSize}px ${family}`;

    const chars = Array.from(text);
    const widths = chars.map((ch) => ctx.measureText(ch).width);
    const totalW =
      widths.reduce((acc, cw) => acc + cw, 0) + spacing * Math.max(0, chars.length - 1);
    const startX = item.position[0] - totalW * 0.5;
    const y = item.position[1];

    ctx.textAlign = 'left';
    // Wide, ultra-soft parchment halo so district typography floats effortlessly over dense city fabric
    ctx.strokeStyle = palette.districtLabelHalo;
    ctx.lineWidth = Math.max(1.2, 5.4 * scaleComp);
    ctx.globalAlpha = 0.62;
    let cursor = startX;
    for (let k = 0; k < chars.length; k += 1) {
      ctx.strokeText(chars[k], cursor, y);
      cursor += widths[k] + spacing;
    }
    ctx.globalAlpha = 0.96;
    ctx.lineWidth = Math.max(0.85, 3.6 * scaleComp);
    cursor = startX;
    for (let k = 0; k < chars.length; k += 1) {
      ctx.strokeText(chars[k], cursor, y);
      cursor += widths[k] + spacing;
    }
    ctx.globalAlpha = 1;

    ctx.fillStyle = palette.districtLabelFill;
    cursor = startX;
    for (let k = 0; k < chars.length; k += 1) {
      ctx.fillText(chars[k], cursor, y);
      cursor += widths[k] + spacing;
    }
  }

  ctx.restore();
}

/**
 * Renders elevated monumental bridges, viaducts, and grand avenues in a dedicated
 * top-of-geometry pass on Canvas 2D: soft drop shadow onto river/roofs, wide pale
 * marble/platinum stone deck, stone balustrades + rhythmic piers, symmetric
 * semicircular mid-span overlook balconies, and bold tangent-aligned deck title.
 */
function drawMonumentalStreetsCanvas(
  ctx: CanvasRenderingContext2D,
  streets: readonly StreetSegment[],
  p11: WallCourtyardThemeColors,
  theme: ThemeTokens,
  scaleComp: number,
  unitScale = 1,
): void {
  const monumental = streets.filter(
    (s) => isElevatedMonumentalStreet(s) && s.points.length >= 2,
  );
  if (monumental.length === 0) return;

  const streetFamily =
    theme.id === 'modern-atlas'
      ? theme.typography.sansFamily
      : CLASSICAL_SERIF_FONT;

  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'butt';

  for (let i = 0; i < monumental.length; i += 1) {
    const seg = monumental[i];
    const smoothed = smoothRoutePolyline(seg.points, 5);
    if (smoothed.length < 2) continue;

    const isElevated =
      Boolean(seg.elevated) || seg.style === 'monumental_bridge' || seg.style === 'viaduct';
    const deckW = Math.max(isElevated ? 6.5 : 5.5, seg.width);
    const geom = computeMonumentalBridgeGeometry(smoothed, deckW, unitScale);
    const parapetOff = geom.halfWidth + Math.max(0.55, 0.95 * unitScale);
    const shX = isElevated ? Math.max(2.6, 5.2 * unitScale) : Math.max(1.2, 2.2 * unitScale);
    const shY = isElevated ? Math.max(3.2, 6.4 * unitScale) : Math.max(1.5, 2.8 * unitScale);
    const leftEdge = offsetPolyline(smoothed, parapetOff);
    const rightEdge = offsetPolyline(smoothed, -parapetOff);

    // 1. Soft elevated drop shadow cast onto underlying river / streets / roofs
    ctx.save();
    ctx.strokeStyle = p11.monumentalShadow;
    ctx.fillStyle = p11.monumentalShadow;
    ctx.globalAlpha = isElevated ? 0.56 : 0.3;
    ctx.lineWidth = deckW + Math.max(1.6, 3.2 * unitScale);
    ctx.beginPath();
    traceLine(
      ctx,
      smoothed.map((p) => [p[0] + shX, p[1] + shY] as Vec2),
    );
    ctx.stroke();
    if (isElevated && geom.totalLength >= deckW * 2.2) {
      for (const side of [-1, 1] as const) {
        const ocx = geom.midpoint[0] + geom.normal[0] * geom.halfWidth * side + shX;
        const ocy = geom.midpoint[1] + geom.normal[1] * geom.halfWidth * side + shY;
        ctx.beginPath();
        ctx.arc(ocx, ocy, geom.overlookRadius, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.restore();

    // 2. Outer parapet stone casing
    ctx.strokeStyle = p11.monumentalParapet;
    ctx.lineWidth = deckW + Math.max(1.4, 2.8 * unitScale);
    ctx.beginPath();
    traceLine(ctx, smoothed);
    ctx.stroke();

    // 3. Symmetric semicircular mid-span overlook balconies (filled beneath inner deck blend)
    if (isElevated && geom.totalLength >= deckW * 2.2) {
      for (const side of [-1, 1] as const) {
        const ocx = geom.midpoint[0] + geom.normal[0] * geom.halfWidth * side;
        const ocy = geom.midpoint[1] + geom.normal[1] * geom.halfWidth * side;
        ctx.fillStyle = p11.monumentalDeck;
        ctx.strokeStyle = p11.monumentalParapet;
        ctx.lineWidth = Math.max(0.75, 1.55 * unitScale);
        ctx.beginPath();
        ctx.arc(ocx, ocy, geom.overlookRadius, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();

        // Delicate stone balustrade inner trim ring on overlook balcony
        ctx.strokeStyle = p11.monumentalDeckSeam;
        ctx.lineWidth = Math.max(0.35, 0.72 * unitScale);
        ctx.beginPath();
        ctx.arc(ocx, ocy, Math.max(1.2, geom.overlookRadius * 0.72), 0, Math.PI * 2);
        ctx.stroke();
      }
    }

    // 4. Wide pale platinum / warm marble stone deck
    ctx.strokeStyle = p11.monumentalDeck;
    ctx.lineWidth = deckW;
    ctx.beginPath();
    traceLine(ctx, smoothed);
    ctx.stroke();

    // 5. Subtle center ceremonial stone seam / paving bands
    ctx.strokeStyle = p11.monumentalDeckSeam;
    ctx.lineWidth = Math.max(0.35, 0.8 * unitScale);
    ctx.setLineDash([Math.max(2.4, 6.2 * unitScale), Math.max(1.8, 4.4 * unitScale)]);
    ctx.beginPath();
    traceLine(ctx, smoothed);
    ctx.stroke();
    ctx.setLineDash([]);

    // 6. Crisp stone balustrades / parapets along both edges
    ctx.strokeStyle = p11.monumentalParapet;
    ctx.lineWidth = Math.max(0.55, 1.15 * unitScale);
    ctx.beginPath();
    traceLine(ctx, leftEdge);
    traceLine(ctx, rightEdge);
    ctx.stroke();

    // 7. Rhythmic bridge piers / stone balusters spaced cleanly along deck
    if (geom.piers.length > 0) {
      const pierR = Math.max(0.75, Math.min(2.8, deckW * 0.16));
      for (let pi = 0; pi < geom.piers.length; pi += 1) {
        const pier = geom.piers[pi];
        if (pier.isMidOverlook && isElevated) continue;
        for (const side of [-1, 1] as const) {
          const px = pier.point[0] + pier.normal[0] * parapetOff * side;
          const py = pier.point[1] + pier.normal[1] * parapetOff * side;
          ctx.fillStyle = p11.monumentalPier;
          ctx.strokeStyle = p11.monumentalParapet;
          ctx.lineWidth = Math.max(0.32, 0.72 * unitScale);
          ctx.beginPath();
          ctx.arc(px, py, pierR, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }
      }
    }

    // 8. End abutment stone plazas / pylons framing bridge approaches
    if (isElevated) {
      for (const endIdx of [0, smoothed.length - 1] as const) {
        const endPt = smoothed[endIdx];
        const nextPt = endIdx === 0 ? smoothed[1] : smoothed[smoothed.length - 2];
        const dx = endPt[0] - nextPt[0];
        const dy = endPt[1] - nextPt[1];
        const len = Math.max(1e-6, Math.hypot(dx, dy));
        const nx = -dy / len;
        const ny = dx / len;
        const pylonR = Math.max(1.1, Math.min(3.2, deckW * 0.2));
        for (const side of [-1, 1] as const) {
          const px = endPt[0] + nx * parapetOff * side;
          const py = endPt[1] + ny * parapetOff * side;
          ctx.fillStyle = p11.monumentalPier;
          ctx.strokeStyle = p11.monumentalParapet;
          ctx.lineWidth = Math.max(0.36, 0.85 * unitScale);
          ctx.fillRect(px - pylonR, py - pylonR, pylonR * 2, pylonR * 2);
          ctx.strokeRect(px - pylonR, py - pylonR, pylonR * 2, pylonR * 2);
        }
      }
    }

    // 9. Smooth tangent-aligned monumental street / bridge name along deck centerline
    const cleanName = (seg.name ?? '').trim();
    if (cleanName && geom.totalLength >= 24) {
      const angleRad = normalizeUprightAngleRad(geom.angleRad);
      const fontSize = Math.max(2.0, Math.min(13.5 * scaleComp, Math.max(9.8 * scaleComp, deckW * 0.72)));
      ctx.save();
      ctx.translate(geom.midpoint[0], geom.midpoint[1]);
      ctx.rotate(angleRad);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = `700 ${fontSize}px ${streetFamily}`;
      ctx.strokeStyle = p11.monumentalLabelHalo;
      ctx.lineWidth = Math.max(0.9, 3.8 * scaleComp);
      ctx.strokeText(cleanName, 0, 0);
      ctx.fillStyle = p11.monumentalLabelFill;
      ctx.fillText(cleanName, 0, 0);
      ctx.restore();
    }
  }

  ctx.restore();
}

function buildMonumentalStreetsSvg(
  streets: readonly StreetSegment[],
  p11: WallCourtyardThemeColors,
  theme: ThemeTokens,
  fmt: (n: number) => string,
  unitScale = 1,
): string {
  const monumental = streets.filter(
    (s) => isElevatedMonumentalStreet(s) && s.points.length >= 2,
  );
  if (monumental.length === 0) return '';

  const streetFamily = escapeXmlAttr(
    theme.id === 'modern-atlas'
      ? theme.typography.sansFamily
      : CLASSICAL_SERIF_FONT,
  );
  const items: string[] = [];

  for (let i = 0; i < monumental.length; i += 1) {
    const seg = monumental[i];
    const smoothed = smoothRoutePolyline(seg.points, 5);
    if (smoothed.length < 2) continue;

    const isElevated =
      Boolean(seg.elevated) || seg.style === 'monumental_bridge' || seg.style === 'viaduct';
    const deckW = Math.max(isElevated ? 6.5 : 5.5, seg.width);
    const geom = computeMonumentalBridgeGeometry(smoothed, deckW, unitScale);
    const parapetOff = geom.halfWidth + Math.max(0.55, 0.95 * unitScale);
    const shX = isElevated ? Math.max(2.6, 5.2 * unitScale) : Math.max(1.2, 2.2 * unitScale);
    const shY = isElevated ? Math.max(3.2, 6.4 * unitScale) : Math.max(1.5, 2.8 * unitScale);
    const centerD = linePathSvg(smoothed, fmt);
    const shadowD = linePathSvg(
      smoothed.map((p) => [p[0] + shX, p[1] + shY] as Vec2),
      fmt,
    );
    const leftD = linePathSvg(offsetPolyline(smoothed, parapetOff), fmt);
    const rightD = linePathSvg(offsetPolyline(smoothed, -parapetOff), fmt);

    const pieces: string[] = [];
    const shColor = safeColor(p11.monumentalShadow, 'rgba(46,30,16,0.34)');
    const deckColor = safeColor(p11.monumentalDeck, '#f4ede0');
    const seamColor = safeColor(p11.monumentalDeckSeam, 'rgba(112,86,56,0.28)');
    const parapetColor = safeColor(p11.monumentalParapet, '#5c432b');
    const pierColor = safeColor(p11.monumentalPier, '#d6c8b0');

    // Drop shadow
    pieces.push(
      `<path d="${shadowD}" fill="none" stroke="${shColor}" stroke-opacity="${isElevated ? '0.56' : '0.3'}" stroke-width="${fmt(deckW + Math.max(1.6, 3.2 * unitScale))}" stroke-linecap="butt" stroke-linejoin="round"/>`,
    );
    if (isElevated && geom.totalLength >= deckW * 2.2) {
      for (const side of [-1, 1] as const) {
        const ocx = geom.midpoint[0] + geom.normal[0] * geom.halfWidth * side + shX;
        const ocy = geom.midpoint[1] + geom.normal[1] * geom.halfWidth * side + shY;
        pieces.push(
          `<circle cx="${fmt(ocx)}" cy="${fmt(ocy)}" r="${fmt(geom.overlookRadius)}" fill="${shColor}" fill-opacity="0.52"/>`,
        );
      }
    }

    // Outer parapet casing
    pieces.push(
      `<path d="${centerD}" fill="none" stroke="${parapetColor}" stroke-width="${fmt(deckW + Math.max(1.4, 2.8 * unitScale))}" stroke-linecap="butt" stroke-linejoin="round"/>`,
    );

    // Semicircular mid-span overlook balconies
    if (isElevated && geom.totalLength >= deckW * 2.2) {
      for (const side of [-1, 1] as const) {
        const ocx = geom.midpoint[0] + geom.normal[0] * geom.halfWidth * side;
        const ocy = geom.midpoint[1] + geom.normal[1] * geom.halfWidth * side;
        pieces.push(
          `<circle data-bridge-overlook="true" cx="${fmt(ocx)}" cy="${fmt(ocy)}" r="${fmt(geom.overlookRadius)}" fill="${deckColor}" stroke="${parapetColor}" stroke-width="${fmt(Math.max(0.75, 1.55 * unitScale))}"/>`,
          `<circle cx="${fmt(ocx)}" cy="${fmt(ocy)}" r="${fmt(Math.max(1.2, geom.overlookRadius * 0.72))}" fill="none" stroke="${seamColor}" stroke-width="${fmt(Math.max(0.35, 0.72 * unitScale))}"/>`,
        );
      }
    }

    // Wide marble/platinum stone deck + ceremonial seam + crisp stone balustrades
    pieces.push(
      `<path data-monumental-deck="true" d="${centerD}" fill="none" stroke="${deckColor}" stroke-width="${fmt(deckW)}" stroke-linecap="butt" stroke-linejoin="round"/>`,
      `<path d="${centerD}" fill="none" stroke="${seamColor}" stroke-width="${fmt(Math.max(0.35, 0.8 * unitScale))}" stroke-dasharray="${fmt(Math.max(2.4, 6.2 * unitScale))} ${fmt(Math.max(1.8, 4.4 * unitScale))}"/>`,
      `<path data-monumental-balustrade="true" d="${leftD}${rightD}" fill="none" stroke="${parapetColor}" stroke-width="${fmt(Math.max(0.55, 1.15 * unitScale))}" stroke-linecap="round" stroke-linejoin="round"/>`,
    );

    // Rhythmic stone bridge piers
    if (geom.piers.length > 0) {
      const pierR = Math.max(0.75, Math.min(2.8, deckW * 0.16));
      for (const pier of geom.piers) {
        if (pier.isMidOverlook && isElevated) continue;
        for (const side of [-1, 1] as const) {
          const px = pier.point[0] + pier.normal[0] * parapetOff * side;
          const py = pier.point[1] + pier.normal[1] * parapetOff * side;
          pieces.push(
            `<circle cx="${fmt(px)}" cy="${fmt(py)}" r="${fmt(pierR)}" fill="${pierColor}" stroke="${parapetColor}" stroke-width="${fmt(Math.max(0.32, 0.72 * unitScale))}"/>`,
          );
        }
      }
    }

    // End abutment pylons (stately pale ivory-sandstone)
    if (isElevated) {
      const towerFill = safeColor(p11.monumentalPier, '#ddd0b4');
      for (const endIdx of [0, smoothed.length - 1] as const) {
        const endPt = smoothed[endIdx];
        const nextPt = endIdx === 0 ? smoothed[1] : smoothed[smoothed.length - 2];
        const dx = endPt[0] - nextPt[0];
        const dy = endPt[1] - nextPt[1];
        const len = Math.max(1e-6, Math.hypot(dx, dy));
        const nx = -dy / len;
        const ny = dx / len;
        const pylonR = Math.max(1.1, Math.min(3.2, deckW * 0.2));
        for (const side of [-1, 1] as const) {
          const px = endPt[0] + nx * parapetOff * side;
          const py = endPt[1] + ny * parapetOff * side;
          pieces.push(
            `<rect x="${fmt(px - pylonR)}" y="${fmt(py - pylonR)}" width="${fmt(pylonR * 2)}" height="${fmt(pylonR * 2)}" fill="${towerFill}" stroke="${parapetColor}" stroke-width="${fmt(Math.max(0.4, 0.9 * unitScale))}"/>`,
          );
        }
      }
    }

    // Tangent-aligned monumental street/bridge name
    const cleanName = (seg.name ?? '').trim();
    if (cleanName && geom.totalLength >= 24) {
      const angleDeg = (normalizeUprightAngleRad(geom.angleRad) * 180) / Math.PI;
      const fs = Math.max(9.8, Math.min(13.5, deckW * 0.72));
      pieces.push(
        `<text data-monumental-label="true" data-landmark-street="${seg.isLandmarkStreet ? 'true' : 'false'}" transform="translate(${fmt(geom.midpoint[0])},${fmt(geom.midpoint[1])}) rotate(${fmt(angleDeg)})" text-anchor="middle" dominant-baseline="central" font-family="${streetFamily}" font-size="${fmt(fs)}" font-weight="700" fill="${safeColor(p11.monumentalLabelFill, '#2f1e10')}" stroke="${safeColor(p11.monumentalLabelHalo, '#fcf8ee')}" stroke-width="3.6" stroke-linejoin="round" paint-order="stroke">${escapeXmlAttr(cleanName)}</text>`,
      );
    }

    items.push(
      `<g id="street-monumental-${sanitizeSvgId(seg.id)}" data-street-id="${escapeXmlAttr(seg.id)}" data-street-style="${escapeXmlAttr(seg.style ?? 'monumental_bridge')}" data-elevated="${isElevated ? 'true' : 'false'}">${pieces.join('')}</g>`,
    );
  }

  return `<g id="street-monumental-spans">${items.join('')}</g>`;
}

interface ArticulatedLandmarkVolume {
  poly: Vec2[];
  tone: 'main' | 'wing' | 'dome';
  isPrimary?: boolean;
  isOctagon?: boolean;
  planTag?: string;
  ridgeAngle?: number;
  ribs?: Array<[Vec2, Vec2]>;
}

interface ArticulatedLandmarkGarden {
  poly: Vec2[];
  kind: 'stone' | 'garden' | 'water';
  dashed?: boolean;
  planTag?: string;
  crossPaths?: Array<[Vec2, Vec2]>;
}

interface ArticulatedLandmarkAwning {
  poly: Vec2[];
  stripePoly: Vec2[];
  fill: string;
}

interface ArticulatedLandmarkLine {
  a: Vec2;
  b: Vec2;
  weight: number;
  color: string;
  opacity?: number;
}

interface ArticulatedLandmarkCircle {
  pos: Vec2;
  r: number;
  fill: string;
  stroke: string;
  strokeWeight: number;
  ribs?: number;
  cross?: boolean;
  innerRingFill?: string;
}

interface ArticulatedLandmarkPlan {
  plinthPoly: Vec2[] | null;
  gardens: ArticulatedLandmarkGarden[];
  volumes: ArticulatedLandmarkVolume[];
  awnings: ArticulatedLandmarkAwning[];
  lines: ArticulatedLandmarkLine[];
  circles: ArticulatedLandmarkCircle[];
}

/**
 * Decomposes any landmark bounding footprint (`lm.footprint`) into an articulated,
 * multi-wing, 2.5D pitched-roof copperplate architectural plan (Latin-cross cathedral,
 * H-plan palace with parterre forecourt, 4-wing hollow cloister quadrangle for academy &
 * library, colonnaded market halls, octagonal alchemy rotunda, U-wing guildhall, fortified
 * keep, twin harbor warehouses, Greek-cross hospital, L-wing inn/smith, etc.) — ZERO
 * monolithic solid-bordered rectangular sticker boxes! Shared 1:1 between Canvas 2D & SVG.
 */
function buildArticulatedLandmarkPlan(
  lm: RenderedCityLandmark,
  colors: LandmarkVisualStyle,
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
): ArticulatedLandmarkPlan {
  const empty: ArticulatedLandmarkPlan = {
    plinthPoly: null,
    gardens: [],
    volumes: [],
    awnings: [],
    lines: [],
    circles: [],
  };
  if (lm.footprint.length < 3) return empty;

  const [cx, cy] = computePolygonCentroid(lm.footprint);
  const angle = findLongestEdgeAngle(lm.footprint);
  const cosA = Math.cos(angle);
  const sinA = Math.sin(angle);

  // Measure true rotated local extents so rotated footprints fit without distortion
  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  for (let i = 0; i < lm.footprint.length; i += 1) {
    const dx = lm.footprint[i][0] - cx;
    const dy = lm.footprint[i][1] - cy;
    const u = dx * cosA + dy * sinA;
    const v = -dx * sinA + dy * cosA;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  const halfL = Math.max(3.2, (maxU - minU) * 0.5);
  const halfS = Math.max(2.6, (maxV - minV) * 0.5);
  const minSpan = Math.min(halfL, halfS);
  const isDark = palette.isUnderworld || theme.isDark;
  const bStroke = safeColor(isDark ? colors.accent : palette.buildingStroke, '#5c4530');
  const yStroke = safeColor(palette.landmarkCourtyardStroke, '#7a6247');
  const domeStone = isDark ? '#5a5364' : '#ddd0b4';
  const lanternStone = isDark ? '#70687a' : '#ebe1ca';
  const crossAngle = angle + Math.PI * 0.5;

  const toW = (u: number, v: number): Vec2 => [
    cx + u * cosA - v * sinA,
    cy + u * sinA + v * cosA,
  ];
  const rect = (u0: number, v0: number, u1: number, v1: number): Vec2[] => [
    toW(u0 * halfL, v0 * halfS),
    toW(u1 * halfL, v0 * halfS),
    toW(u1 * halfL, v1 * halfS),
    toW(u0 * halfL, v1 * halfS),
  ];
  const regularPoly = (cu: number, cv: number, rx: number, ry: number, sides: number): Vec2[] => {
    const out: Vec2[] = [];
    for (let k = 0; k < sides; k += 1) {
      const th = (k / sides) * Math.PI * 2 + Math.PI / sides;
      out.push(toW(cu * halfL + Math.cos(th) * rx, cv * halfS + Math.sin(th) * ry));
    }
    return out;
  };
  const radialRibs = (cu: number, cv: number, rx: number, ry: number, count: number): Array<[Vec2, Vec2]> => {
    const out: Array<[Vec2, Vec2]> = [];
    for (let k = 0; k < count; k += 1) {
      const th = (k / count) * Math.PI;
      out.push([
        toW(cu * halfL + Math.cos(th) * rx, cv * halfS + Math.sin(th) * ry),
        toW(cu * halfL - Math.cos(th) * rx, cv * halfS - Math.sin(th) * ry),
      ]);
    }
    return out;
  };

  const gardens: ArticulatedLandmarkGarden[] = [];
  const volumes: ArticulatedLandmarkVolume[] = [];
  const awnings: ArticulatedLandmarkAwning[] = [];
  const lines: ArticulatedLandmarkLine[] = [];
  const circles: ArticulatedLandmarkCircle[] = [];
  let plinthPoly: Vec2[] | null = lm.footprint;

  switch (lm.category) {
    case 'palace': {
      // H-plan grand palace: recessed north parterre forecourt, central hipped audience hall
      // with ribbed cupola, twin projecting east/west pavilions, front colonnade & ceremonial stairs!
      gardens.push({
        poly: rect(-0.92, -0.96, 0.92, -0.24),
        kind: 'stone',
        planTag: 'palace-forecourt',
      });
      gardens.push({
        poly: rect(-0.54, -0.88, -0.14, -0.36),
        kind: 'garden',
        crossPaths: [
          [toW(-0.34 * halfL, -0.88 * halfS), toW(-0.34 * halfL, -0.36 * halfS)],
          [toW(-0.54 * halfL, -0.62 * halfS), toW(-0.14 * halfL, -0.62 * halfS)],
        ],
      });
      gardens.push({
        poly: rect(0.14, -0.88, 0.54, -0.36),
        kind: 'garden',
        crossPaths: [
          [toW(0.34 * halfL, -0.88 * halfS), toW(0.34 * halfL, -0.36 * halfS)],
          [toW(0.14 * halfL, -0.62 * halfS), toW(0.54 * halfL, -0.62 * halfS)],
        ],
      });
      // Twin projecting east & west wing pavilions
      volumes.push(
        { poly: rect(-0.98, -0.84, -0.62, 0.78), tone: 'wing', ridgeAngle: crossAngle },
        { poly: rect(0.62, -0.84, 0.98, 0.78), tone: 'wing', ridgeAngle: crossAngle },
        // Grand central royal audience hall
        { poly: rect(-0.64, -0.22, 0.64, 0.66), tone: 'main', isPrimary: true, ridgeAngle: angle },
      );
      // Central forecourt fountain basin + ribbed imperial cupola lantern
      circles.push({
        pos: toW(0, -0.62 * halfS),
        r: Math.max(1.1, minSpan * 0.14),
        fill: safeColor(palette.waterFill, '#8ea8b5'),
        stroke: yStroke,
        strokeWeight: 0.65,
      });
      circles.push({
        pos: toW(0, 0.22 * halfS),
        r: Math.max(2.0, minSpan * 0.34),
        fill: domeStone,
        stroke: bStroke,
        strokeWeight: 0.85,
        ribs: 4,
        innerRingFill: lanternStone,
      });
      // Ceremonial south entrance stair steps & colonnade column capitals
      for (let st = 0; st < 3; st += 1) {
        const sv = 0.74 + st * 0.085;
        lines.push({
          a: toW(-0.38 * halfL, sv * halfS),
          b: toW(0.38 * halfL, sv * halfS),
          weight: 0.52,
          color: bStroke,
        });
      }
      for (let col = -3; col <= 3; col += 1) {
        circles.push({
          pos: toW(col * 0.14 * halfL, 0.68 * halfS),
          r: Math.max(0.34, minSpan * 0.05),
          fill: colors.wingRoof,
          stroke: bStroke,
          strokeWeight: 0.45,
        });
      }
      break;
    }

    case 'cathedral': {
      // Genuine sculpted Latin-cross cathedral: NO bounding rectangle box!
      plinthPoly = null;
      // Western paved parvis forecourt
      gardens.push({ poly: rect(-1.08, -0.66, -0.76, 0.66), kind: 'stone' });
      // Semicircular vaulted eastern apse
      const apseR = Math.max(1.6, halfS * 0.38);
      const apsePoly: Vec2[] = [];
      for (let k = 0; k <= 8; k += 1) {
        const th = -Math.PI * 0.5 + (k / 8) * Math.PI;
        apsePoly.push(toW(0.72 * halfL + Math.cos(th) * apseR, Math.sin(th) * apseR));
      }
      volumes.push(
        // Eastern choir apse
        { poly: apsePoly, tone: 'wing', ridgeAngle: angle },
        // Protruding N-S transept arms
        {
          poly: rect(-0.22, -0.98, 0.24, 0.98),
          tone: 'wing',
          planTag: 'cathedral-transept',
          ridgeAngle: crossAngle,
        },
        // Primary long E-W nave hall
        { poly: rect(-0.78, -0.38, 0.74, 0.38), tone: 'main', isPrimary: true, ridgeAngle: angle },
        // Twin western square bell towers
        { poly: rect(-0.92, -0.64, -0.62, -0.26), tone: 'wing', ridgeAngle: angle },
        { poly: rect(-0.92, 0.26, -0.62, 0.64), tone: 'wing', ridgeAngle: angle },
      );
      // Flying buttress piers flanking the nave
      for (const bx of [-0.54, -0.36, 0.38, 0.56]) {
        lines.push(
          { a: toW(bx * halfL, -0.38 * halfS), b: toW(bx * halfL, -0.58 * halfS), weight: 0.75, color: bStroke },
          { a: toW(bx * halfL, 0.38 * halfS), b: toW(bx * halfL, 0.58 * halfS), weight: 0.75, color: bStroke },
        );
      }
      // Octagonal ribbed crossing lantern dome + engraved cross
      circles.push({
        pos: toW(0.01 * halfL, 0),
        r: Math.max(1.8, minSpan * 0.3),
        fill: isDark ? '#665f70' : '#d8c9a4',
        stroke: bStroke,
        strokeWeight: 0.95,
        cross: true,
      });
      break;
    }

    case 'academy':
    case 'library': {
      // True 4-wing hollow cloistered quadrangle wrapping an open central courtyard!
      const isAcademy = lm.category === 'academy';
      const wThickU = 0.28;
      const wThickV = 0.30;
      gardens.push({
        poly: rect(-1 + wThickU, -1 + wThickV, 1 - wThickU, 1 - wThickV),
        kind: isAcademy ? 'garden' : 'stone',
        planTag: 'quadrangle',
        crossPaths: [
          [toW((-1 + wThickU) * halfL, 0), toW((1 - wThickU) * halfL, 0)],
          [toW(0, (-1 + wThickV) * halfS), toW(0, (1 - wThickV) * halfS)],
        ],
      });
      // 4 distinct articulated pitched-roof cloister wings (N, S, W, E)
      volumes.push(
        { poly: rect(-0.98, -0.98, 0.98, -0.98 + wThickV), tone: 'main', isPrimary: true, ridgeAngle: angle },
        { poly: rect(-0.98, 0.98 - wThickV, 0.98, 0.98), tone: 'main', ridgeAngle: angle },
        { poly: rect(-0.98, -0.98 + wThickV * 0.85, -0.98 + wThickU, 0.98 - wThickV * 0.85), tone: 'wing', ridgeAngle: crossAngle },
        { poly: rect(0.98 - wThickU, -0.98 + wThickV * 0.85, 0.98, 0.98 - wThickV * 0.85), tone: 'wing', ridgeAngle: crossAngle },
      );
      if (isAcademy) {
        // Stepped octagonal astronomical observatory tower on NE wing corner
        const obsR = Math.max(1.7, minSpan * 0.27);
        volumes.push({
          poly: regularPoly(0.76, -0.72, obsR, obsR, 8),
          tone: 'dome',
          isOctagon: true,
          ribs: radialRibs(0.76, -0.72, obsR, obsR, 4),
        });
      } else {
        // Grand domed central reading rotunda set atop the north wing + entrance steps
        const rotR = Math.max(1.8, minSpan * 0.28);
        circles.push({
          pos: toW(0, (-0.98 + wThickV * 0.5) * halfS),
          r: rotR,
          fill: domeStone,
          stroke: bStroke,
          strokeWeight: 0.85,
          ribs: 4,
          innerRingFill: lanternStone,
        });
        // Small central courtyard fountain/sundial
        circles.push({
          pos: toW(0, 0),
          r: Math.max(0.9, minSpan * 0.11),
          fill: safeColor(palette.waterFill, '#8ea8b5'),
          stroke: yStroke,
          strokeWeight: 0.55,
        });
      }
      break;
    }

    case 'market': {
      // Open stone market plaza framed by L-shaped colonnaded market hall arcades + structured striped awnings!
      gardens.push({
        poly: rect(-0.96, -0.94, 0.96, 0.94),
        kind: 'stone',
        planTag: 'market-plaza',
      });
      // L-shaped covered colonnaded market hall wings along North & West edges
      volumes.push(
        { poly: rect(-0.96, -0.94, 0.96, -0.62), tone: 'main', isPrimary: true, ridgeAngle: angle },
        { poly: rect(-0.96, -0.64, -0.66, 0.92), tone: 'wing', ridgeAngle: crossAngle },
      );
      // Structured rows of restrained copperplate striped awning stalls
      const stripeColors = ['#c79a7c', '#cbb086', '#a8b39e', '#c29e82'];
      const cols = 3;
      const uStart = -0.50;
      const uSpan = 1.36 / cols;
      for (let row = 0; row < 2; row += 1) {
        const v0 = row === 0 ? -0.44 : 0.34;
        const v1 = row === 0 ? -0.10 : 0.68;
        for (let c = 0; c < cols; c += 1) {
          const su0 = uStart + c * uSpan;
          const su1 = su0 + uSpan * 0.80;
          const sc = stripeColors[(c + row) % stripeColors.length];
          awnings.push({
            poly: rect(su0, v0, su1, v1),
            stripePoly: rect(su0 + (su1 - su0) * 0.34, v0, su0 + (su1 - su0) * 0.66, v1),
            fill: sc,
          });
        }
      }
      // Central stone fountain basin
      circles.push({
        pos: toW(0.18 * halfL, 0.12 * halfS),
        r: Math.max(1.2, minSpan * 0.16),
        fill: safeColor(palette.waterFill, '#8ea8b5'),
        stroke: yStroke,
        strokeWeight: 0.7,
      });
      break;
    }

    case 'alchemy_guild': {
      // Central octagonal observatory rotunda + twin pitched flanking laboratory wings wrapping open herb court!
      plinthPoly = null;
      gardens.push({ poly: rect(-0.88, -0.78, 0.88, 0.78), kind: 'garden' });
      const hexR = Math.max(2.2, minSpan * 0.46);
      volumes.push(
        { poly: rect(-0.96, -0.62, -0.42, 0.62), tone: 'wing', ridgeAngle: crossAngle },
        { poly: rect(0.42, -0.62, 0.96, 0.62), tone: 'wing', ridgeAngle: crossAngle },
        {
          poly: regularPoly(0, 0, hexR, hexR, 8),
          tone: 'main',
          isPrimary: true,
          planTag: 'alchemy-hex',
          isOctagon: true,
          ribs: radialRibs(0, 0, hexR, hexR, 4),
        },
      );
      circles.push({
        pos: toW(0, 0),
        r: Math.max(0.95, hexR * 0.36),
        fill: lanternStone,
        stroke: bStroke,
        strokeWeight: 0.65,
      });
      break;
    }

    case 'adventurer_guild': {
      // 3-wing U-shaped pitched timber-and-stone guildhall framing an open cobbled muster yard!
      gardens.push({
        poly: rect(-0.52, -0.22, 0.52, 0.94),
        kind: 'stone',
        planTag: 'guild-yard',
      });
      volumes.push(
        { poly: rect(-0.96, -0.94, 0.96, -0.24), tone: 'main', isPrimary: true, ridgeAngle: angle },
        { poly: rect(-0.96, -0.26, -0.52, 0.90), tone: 'wing', ridgeAngle: crossAngle },
        { poly: rect(0.52, -0.26, 0.96, 0.90), tone: 'wing', ridgeAngle: crossAngle },
      );
      break;
    }

    case 'guardhouse': {
      // 4-wing fortified courtyard keep wrapping an open parade square + 4 round stone corner turrets!
      const wallT = 0.30;
      gardens.push({ poly: rect(-1 + wallT, -1 + wallT, 1 - wallT, 1 - wallT), kind: 'stone' });
      volumes.push(
        { poly: rect(-0.94, -0.94, 0.94, -0.94 + wallT), tone: 'main', isPrimary: true, ridgeAngle: angle },
        { poly: rect(-0.94, 0.94 - wallT, 0.94, 0.94), tone: 'main', ridgeAngle: angle },
        { poly: rect(-0.94, -0.68, -0.94 + wallT, 0.68), tone: 'wing', ridgeAngle: crossAngle },
        { poly: rect(0.94 - wallT, -0.68, 0.94, 0.68), tone: 'wing', ridgeAngle: crossAngle },
      );
      const tr = Math.max(1.3, minSpan * 0.24);
      for (const sx of [-0.88, 0.88] as const) {
        for (const sy of [-0.88, 0.88] as const) {
          circles.push({
            pos: toW(sx * halfL, sy * halfS),
            r: tr,
            fill: colors.wingRoof,
            stroke: safeColor(palette.towerStroke, bStroke),
            strokeWeight: 0.9,
            innerRingFill: domeStone,
          });
        }
      }
      break;
    }

    case 'smith': {
      // L-shaped pitched forge hall + recessed open anvil/coal yard + square chimney furnace tower!
      gardens.push({ poly: rect(-0.18, 0.04, 0.92, 0.92), kind: 'stone' });
      volumes.push(
        { poly: rect(-0.96, -0.92, 0.94, 0.06), tone: 'main', isPrimary: true, ridgeAngle: angle },
        { poly: rect(-0.96, 0.04, -0.18, 0.92), tone: 'wing', ridgeAngle: crossAngle },
        { poly: rect(0.42, -0.78, 0.84, -0.22), tone: 'dome', ridgeAngle: angle },
      );
      circles.push({
        pos: toW(0.63 * halfL, -0.50 * halfS),
        r: Math.max(1.0, minSpan * 0.16),
        fill: '#c8a07e',
        stroke: bStroke,
        strokeWeight: 0.75,
      });
      break;
    }

    case 'harbor': {
      // Twin parallel gabled stone waterfront warehouses separated by a cobbled cart alley + grounded quay crane!
      gardens.push({ poly: rect(-0.96, -0.18, 0.96, 0.18), kind: 'stone' });
      volumes.push(
        { poly: rect(-0.96, -0.92, 0.94, -0.18), tone: 'main', isPrimary: true, ridgeAngle: angle },
        { poly: rect(-0.96, 0.18, 0.72, 0.90), tone: 'wing', ridgeAngle: angle },
      );
      const plinthRadius = Math.max(0.85, Math.min(2.2, minSpan * 0.13));
      const baseInset = Math.max(0.35, plinthRadius * 0.85);
      const rawCraneBase = toW(0.76 * halfL, 0.54 * halfS);
      const craneBase = clampPointInsideRing(rawCraneBase, [cx, cy], lm.footprint, baseInset);
      const rawCraneTip = toW(0.94 * halfL, 0.86 * halfS);
      const clampedBoom = clampSegmentEndpointsInsideRing(
        craneBase,
        rawCraneTip,
        lm.footprint,
        baseInset,
        Math.max(0.18, minSpan * 0.04),
        0.35,
      );
      circles.push({
        pos: clampedBoom ? clampedBoom[0] : craneBase,
        r: plinthRadius,
        fill: domeStone,
        stroke: bStroke,
        strokeWeight: 0.72,
        innerRingFill: lanternStone,
      });
      if (clampedBoom) {
        lines.push({
          a: clampedBoom[0],
          b: clampedBoom[1],
          weight: 1.05,
          color: safeColor(palette.pierStroke, bStroke),
        });
      }
      break;
    }

    case 'hospital': {
      // Sculpted Greek-cross sanctuary pavilion set inside a serene muted-sage cloister garden!
      gardens.push({ poly: rect(-0.94, -0.94, 0.94, 0.94), kind: 'garden' });
      volumes.push(
        { poly: rect(-0.34, -0.92, 0.34, 0.92), tone: 'wing', ridgeAngle: crossAngle },
        { poly: rect(-0.92, -0.34, 0.92, 0.34), tone: 'main', isPrimary: true, ridgeAngle: angle },
      );
      circles.push({
        pos: toW(0, 0),
        r: Math.max(1.3, minSpan * 0.22),
        fill: domeStone,
        stroke: bStroke,
        strokeWeight: 0.75,
        cross: true,
      });
      break;
    }

    case 'station': {
      // Grand hipped front concourse headhouse + twin parallel vaulted train sheds with truss ribs!
      volumes.push(
        { poly: rect(-0.96, -0.90, -0.50, 0.90), tone: 'main', isPrimary: true, ridgeAngle: crossAngle },
        { poly: rect(-0.50, -0.82, 0.96, -0.06), tone: 'wing', ridgeAngle: angle },
        { poly: rect(-0.50, 0.06, 0.96, 0.82), tone: 'wing', ridgeAngle: angle },
      );
      for (let t = -0.34; t <= 0.86; t += 0.24) {
        lines.push(
          { a: toW(t * halfL, -0.80 * halfS), b: toW(t * halfL, -0.08 * halfS), weight: 0.62, color: bStroke, opacity: 0.55 },
          { a: toW(t * halfL, 0.08 * halfS), b: toW(t * halfL, 0.80 * halfS), weight: 0.62, color: bStroke, opacity: 0.55 },
        );
      }
      break;
    }

    case 'black_market': {
      // Crooked staggered 3-wing warren surrounding a dashed-rim sunken covert court!
      gardens.push({
        poly: rect(-0.46, -0.36, 0.52, 0.44),
        kind: 'stone',
        dashed: true,
      });
      volumes.push(
        { poly: rect(-0.96, -0.92, 0.84, -0.36), tone: 'main', isPrimary: true, ridgeAngle: angle },
        { poly: rect(-0.96, -0.38, -0.46, 0.90), tone: 'wing', ridgeAngle: crossAngle },
        { poly: rect(-0.42, 0.44, 0.96, 0.92), tone: 'wing', ridgeAngle: angle },
      );
      break;
    }

    default: {
      // inn, tavern, custom: articulated L-wing / U-wing pitched inn & carriage courtyard!
      gardens.push({ poly: rect(-0.14, 0.04, 0.94, 0.92), kind: 'stone' });
      volumes.push(
        { poly: rect(-0.96, -0.92, 0.94, 0.08), tone: 'main', isPrimary: true, ridgeAngle: angle },
        { poly: rect(-0.96, 0.06, -0.14, 0.92), tone: 'wing', ridgeAngle: crossAngle },
      );
      if (lm.category === 'inn' || lm.category === 'tavern') {
        circles.push({
          pos: toW(0.42 * halfL, 0.48 * halfS),
          r: Math.max(0.95, minSpan * 0.14),
          fill: '#cab07a',
          stroke: bStroke,
          strokeWeight: 0.65,
        });
      }
      break;
    }
  }

  return { plinthPoly, gardens, volumes, awnings, lines, circles };
}

/**
 * Renders an articulated multi-wing copperplate landmark compound on Canvas 2D.
 */
function drawArticulatedLandmarkCanvas(
  ctx: CanvasRenderingContext2D,
  lm: RenderedCityLandmark,
  colors: LandmarkVisualStyle,
  mainShades: PitchedRoofShadingColors,
  wingShades: PitchedRoofShadingColors,
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
  shX: number,
  shY: number,
  lmStrokeScale: number,
): void {
  const plan = buildArticulatedLandmarkPlan(lm, colors, palette, theme);
  const isDark = palette.isUnderworld || theme.isDark;
  const bStroke = isDark ? colors.accent : palette.buildingStroke;
  const fineHatch = isDark ? 'rgba(218, 198, 152, 0.22)' : 'rgba(78, 56, 36, 0.22)';
  const baseLineW = Math.max(
    0.3,
    (lm.size === 'monumental' ? 1.15 : lm.size === 'large' ? 0.95 : 0.8) * lmStrokeScale,
  );

  // 1. Subtle open stone precinct plinth (ONLY gentle limestone terrace paving, never a giant dark box!)
  if (plan.plinthPoly && plan.plinthPoly.length >= 3) {
    ctx.beginPath();
    tracePoly(ctx, plan.plinthPoly);
    ctx.fillStyle = colors.courtyard;
    ctx.fill('nonzero');
    ctx.strokeStyle = palette.landmarkCourtyardStroke;
    ctx.globalAlpha = 0.42;
    ctx.lineWidth = Math.max(0.22, 0.6 * lmStrokeScale);
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  // 2. Open recessed cloister courtyards & muted sage parterre gardens
  for (let gi = 0; gi < plan.gardens.length; gi += 1) {
    const g = plan.gardens[gi];
    if (g.poly.length < 3) continue;
    ctx.beginPath();
    tracePoly(ctx, g.poly);
    ctx.fillStyle =
      g.kind === 'garden'
        ? palette.treeCanopyLight
        : g.kind === 'water'
          ? palette.waterFill
          : palette.landmarkCourtyardFill;
    ctx.fill('nonzero');
    if (g.dashed) {
      ctx.setLineDash([Math.max(1.2, 3.0 * lmStrokeScale), Math.max(1.0, 2.4 * lmStrokeScale)]);
    }
    ctx.strokeStyle = g.dashed ? colors.accent : palette.landmarkCourtyardStroke;
    ctx.lineWidth = Math.max(0.24, 0.68 * lmStrokeScale);
    ctx.stroke();
    if (g.dashed) ctx.setLineDash([]);

    if (g.crossPaths && g.crossPaths.length > 0) {
      ctx.strokeStyle = palette.landmarkCourtyardFill;
      ctx.lineWidth = Math.max(0.22, 0.6 * lmStrokeScale);
      ctx.beginPath();
      for (let pi = 0; pi < g.crossPaths.length; pi += 1) {
        ctx.moveTo(g.crossPaths[pi][0][0], g.crossPaths[pi][0][1]);
        ctx.lineTo(g.crossPaths[pi][1][0], g.crossPaths[pi][1][1]);
      }
      ctx.stroke();
    }
  }

  // 3. Restrained copperplate market awning stalls (when present inside market plaza)
  for (let ai = 0; ai < plan.awnings.length; ai += 1) {
    const aw = plan.awnings[ai];
    ctx.beginPath();
    tracePoly(ctx, aw.poly);
    ctx.fillStyle = aw.fill;
    ctx.fill('nonzero');
    ctx.beginPath();
    tracePoly(ctx, aw.stripePoly);
    ctx.fillStyle = 'rgba(255, 250, 238, 0.78)';
    ctx.fill('nonzero');
    ctx.beginPath();
    tracePoly(ctx, aw.poly);
    ctx.strokeStyle = palette.buildingStroke;
    ctx.lineWidth = Math.max(0.2, 0.5 * lmStrokeScale);
    ctx.stroke();
  }

  // 4. Articulated 2.5D pitched-roof architectural wing volumes (shadows -> NW lit -> SE shaded -> hatching -> ridge -> sepia pen!)
  const domeShades = deriveLandmarkPitchedShades(
    isDark ? '#5a5364' : '#d8cab0',
    theme.id,
    palette.isUnderworld,
  );
  for (let vi = 0; vi < plan.volumes.length; vi += 1) {
    const vol = plan.volumes[vi];
    if (vol.poly.length < 3) continue;
    const shades =
      vol.tone === 'main' ? mainShades : vol.tone === 'dome' ? domeShades : wingShades;
    const facets = computePitchedRoofFacets(vol.poly, vol.ridgeAngle);
    const vSh = vol.isPrimary ? 0.85 : 0.68;

    // Soft SE cast shadow onto courtyard/plinth
    ctx.beginPath();
    tracePolyOffset(ctx, vol.poly, shX * vSh, shY * vSh);
    ctx.fillStyle = palette.buildingShadow;
    ctx.fill('nonzero');

    // Sunlit NW roof slope
    ctx.beginPath();
    tracePoly(ctx, vol.poly);
    ctx.fillStyle = shades.lit;
    ctx.fill('nonzero');

    // Shaded SE pitched slope facet (strictly L >= 0.35 on light themes!)
    if (!vol.isOctagon && facets.shadedPoly && facets.shadedPoly.length >= 3) {
      ctx.beginPath();
      tracePoly(ctx, facets.shadedPoly);
      ctx.fillStyle = shades.shaded;
      ctx.fill('nonzero');
    }

    // Subtle sepia roof cross-hatching along SE slope (strictly clamped inside wing polygon)
    if (!vol.isOctagon && facets.ridge && facets.shadedPoly) {
      const hatchSegs = computeRoofTileHatchSegments(facets.ridge, facets.shadedPoly, vol.poly, {
        minRidgeLen: 3.0,
        stepSpacing: 3.8,
        maxSteps: 7,
        maxHatchLen: 3.4,
        ridgeLenFraction: 0.24,
      });
      if (hatchSegs.length > 0) {
        ctx.strokeStyle = fineHatch;
        ctx.lineWidth = Math.max(0.18, 0.42 * lmStrokeScale);
        ctx.beginPath();
        for (let s = 0; s < hatchSegs.length; s += 1) {
          ctx.moveTo(hatchSegs[s][0][0], hatchSegs[s][0][1]);
          ctx.lineTo(hatchSegs[s][1][0], hatchSegs[s][1][1]);
        }
        ctx.stroke();
      }
    }

    // 4-slope hip corner creases + pale sunlit ridge crest
    if (!vol.isOctagon && facets.hipLines && facets.hipLines.length > 0) {
      ctx.strokeStyle = fineHatch;
      ctx.lineWidth = Math.max(0.18, 0.48 * lmStrokeScale);
      ctx.beginPath();
      for (let hi = 0; hi < facets.hipLines.length; hi += 1) {
        ctx.moveTo(facets.hipLines[hi][0][0], facets.hipLines[hi][0][1]);
        ctx.lineTo(facets.hipLines[hi][1][0], facets.hipLines[hi][1][1]);
      }
      ctx.stroke();
    }
    if (!vol.isOctagon && facets.ridge) {
      ctx.strokeStyle = shades.crest;
      ctx.lineWidth = Math.max(0.28, 0.85 * lmStrokeScale);
      ctx.beginPath();
      ctx.moveTo(facets.ridge[0][0], facets.ridge[0][1]);
      ctx.lineTo(facets.ridge[1][0], facets.ridge[1][1]);
      ctx.stroke();
    }
    if (vol.ribs && vol.ribs.length > 0) {
      ctx.strokeStyle = bStroke;
      ctx.globalAlpha = 0.65;
      ctx.lineWidth = Math.max(0.2, 0.48 * lmStrokeScale);
      ctx.beginPath();
      for (let ri = 0; ri < vol.ribs.length; ri += 1) {
        ctx.moveTo(vol.ribs[ri][0][0], vol.ribs[ri][0][1]);
        ctx.lineTo(vol.ribs[ri][1][0], vol.ribs[ri][1][1]);
      }
      ctx.stroke();
      ctx.globalAlpha = 1;
    }

    // Crisp hand-inked warm sepia perimeter outline
    ctx.beginPath();
    tracePoly(ctx, vol.poly);
    ctx.strokeStyle = bStroke;
    ctx.lineWidth = vol.isPrimary ? baseLineW : Math.max(0.25, baseLineW * 0.85);
    ctx.stroke();
  }

  // 5. Engraved architectural details (buttresses, stairways, trusses, derrick crane)
  for (let li = 0; li < plan.lines.length; li += 1) {
    const ln = plan.lines[li];
    ctx.strokeStyle = ln.color;
    ctx.globalAlpha = ln.opacity ?? 1;
    ctx.lineWidth = Math.max(0.2, ln.weight * lmStrokeScale);
    ctx.beginPath();
    ctx.moveTo(ln.a[0], ln.a[1]);
    ctx.lineTo(ln.b[0], ln.b[1]);
    ctx.stroke();
  }
  ctx.globalAlpha = 1;

  // 6. Ribbed cupolas, crossing spires, corner turrets, colonnade capitals & fountains
  for (let ci = 0; ci < plan.circles.length; ci += 1) {
    const c = plan.circles[ci];
    ctx.fillStyle = c.fill;
    ctx.strokeStyle = c.stroke;
    ctx.lineWidth = Math.max(0.22, c.strokeWeight * lmStrokeScale);
    ctx.beginPath();
    ctx.arc(c.pos[0], c.pos[1], c.r, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    if (c.ribs && c.ribs > 0) {
      ctx.lineWidth = Math.max(0.18, 0.44 * lmStrokeScale);
      ctx.beginPath();
      for (let rib = 0; rib < c.ribs; rib += 1) {
        const th = (rib * Math.PI) / c.ribs;
        ctx.moveTo(c.pos[0] + Math.cos(th) * c.r, c.pos[1] + Math.sin(th) * c.r);
        ctx.lineTo(c.pos[0] - Math.cos(th) * c.r, c.pos[1] - Math.sin(th) * c.r);
      }
      ctx.stroke();
    }
    if (c.innerRingFill) {
      ctx.fillStyle = c.innerRingFill;
      ctx.beginPath();
      ctx.arc(c.pos[0], c.pos[1], Math.max(0.6, c.r * 0.42), 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    if (c.cross) {
      const cr = Math.max(0.8, c.r * 0.56);
      ctx.strokeStyle = c.stroke;
      ctx.lineWidth = Math.max(0.28, 0.78 * lmStrokeScale);
      ctx.beginPath();
      ctx.moveTo(c.pos[0] - cr, c.pos[1]);
      ctx.lineTo(c.pos[0] + cr, c.pos[1]);
      ctx.moveTo(c.pos[0], c.pos[1] - cr);
      ctx.lineTo(c.pos[0], c.pos[1] + cr);
      ctx.stroke();
    }
  }
}

/**
 * Draws a vertical connectivity facility (`stairway` / `elevator` / `ramp` / `portal`)
 * with architectural symbol and pre-solved collision-free directional caption pill on Canvas 2D.
 */
function drawVerticalLinkCanvas(
  ctx: CanvasRenderingContext2D,
  placedLink: PlacedVerticalLinkPillItem,
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
  scaleComp: number,
): void {
  const link = placedLink.link;
  const [x, y] = link.position;
  const r = placedLink.iconRadius;
  const accent = resolveVerticalLinkColor(link.kind, palette, theme);

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // Soft drop shadow
  ctx.fillStyle = palette.buildingShadow;
  ctx.beginPath();
  ctx.arc(x + 1.8 * scaleComp, y + 2.2 * scaleComp, r + 1.5 * scaleComp, 0, Math.PI * 2);
  ctx.fill();

  // Architectural icon base frame
  if (link.kind === 'elevator') {
    // Rotated diamond mechanical lift shaft
    ctx.beginPath();
    ctx.moveTo(x, y - r * 1.15);
    ctx.lineTo(x + r * 1.15, y);
    ctx.lineTo(x, y + r * 1.15);
    ctx.lineTo(x - r * 1.15, y);
    ctx.closePath();
    ctx.fillStyle = palette.verticalLinkBg;
    ctx.fill();
    ctx.strokeStyle = accent;
    ctx.lineWidth = Math.max(0.3, 1.75 * scaleComp);
    ctx.stroke();

    // Inner elevator shaft X-cage
    const cage = r * 0.46;
    ctx.strokeStyle = palette.verticalLinkStroke;
    ctx.lineWidth = Math.max(0.2, 1.1 * scaleComp);
    ctx.strokeRect(x - cage, y - cage, cage * 2, cage * 2);
    ctx.beginPath();
    ctx.moveTo(x - cage, y - cage);
    ctx.lineTo(x + cage, y + cage);
    ctx.moveTo(x + cage, y - cage);
    ctx.lineTo(x - cage, y + cage);
    ctx.stroke();
  } else if (link.kind === 'portal') {
    // Glowing arcane portal concentric circle
    ctx.fillStyle = accent;
    ctx.globalAlpha = 0.2;
    ctx.beginPath();
    ctx.arc(x, y, r * 1.38, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 1;

    ctx.fillStyle = palette.verticalLinkBg;
    ctx.strokeStyle = accent;
    ctx.lineWidth = Math.max(0.32, 1.8 * scaleComp);
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    ctx.setLineDash([2.6 * scaleComp, 2.2 * scaleComp]);
    ctx.lineWidth = Math.max(0.2, 1.1 * scaleComp);
    ctx.beginPath();
    ctx.arc(x, y, r * 0.64, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);

    // 4-point inner star spark
    const sp = r * 0.42;
    ctx.fillStyle = accent;
    ctx.beginPath();
    ctx.moveTo(x, y - sp);
    ctx.lineTo(x + sp * 0.35, y - sp * 0.35);
    ctx.lineTo(x + sp, y);
    ctx.lineTo(x + sp * 0.35, y + sp * 0.35);
    ctx.lineTo(x, y + sp);
    ctx.lineTo(x - sp * 0.35, y + sp * 0.35);
    ctx.lineTo(x - sp, y);
    ctx.lineTo(x - sp * 0.35, y - sp * 0.35);
    ctx.closePath();
    ctx.fill();
  } else if (link.kind === 'ramp') {
    // Beveled stone carriage ramp frame
    ctx.fillStyle = palette.verticalLinkBg;
    ctx.strokeStyle = accent;
    ctx.lineWidth = Math.max(0.3, 1.75 * scaleComp);
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') {
      ctx.roundRect(x - r, y - r * 0.88, r * 2, r * 1.76, 3.5 * scaleComp);
    } else {
      ctx.rect(x - r, y - r * 0.88, r * 2, r * 1.76);
    }
    ctx.fill();
    ctx.stroke();

    // Sloped ramp wedge & incline chevrons
    ctx.strokeStyle = accent;
    ctx.lineWidth = Math.max(0.26, 1.45 * scaleComp);
    ctx.beginPath();
    ctx.moveTo(x - r * 0.58, y + r * 0.42);
    ctx.lineTo(x + r * 0.58, y - r * 0.38);
    ctx.lineTo(x + r * 0.58, y + r * 0.42);
    ctx.closePath();
    ctx.stroke();
  } else {
    // `'stairway'`: stone stairwell frame with horizontal step treads
    ctx.fillStyle = palette.verticalLinkBg;
    ctx.strokeStyle = accent;
    ctx.lineWidth = Math.max(0.3, 1.75 * scaleComp);
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') {
      ctx.roundRect(x - r * 0.95, y - r * 0.95, r * 1.9, r * 1.9, 3.5 * scaleComp);
    } else {
      ctx.rect(x - r * 0.95, y - r * 0.95, r * 1.9, r * 1.9);
    }
    ctx.fill();
    ctx.stroke();

    // 4 horizontal stone step treads
    ctx.strokeStyle = palette.verticalLinkStroke;
    ctx.lineWidth = Math.max(0.22, 1.25 * scaleComp);
    ctx.beginPath();
    for (let s = 0; s < 4; s += 1) {
      const sy = y - r * 0.52 + s * (r * 0.34);
      const half = r * (0.44 + s * 0.06);
      ctx.moveTo(x - half, sy);
      ctx.lineTo(x + half, sy);
    }
    ctx.stroke();
  }

  // Up / down directional arrow accent badge perched at top-right corner of icon
  const arrowY = link.direction === 'down' ? y + r * 0.55 : y - r * 0.58;
  const arrowX = x + r * 0.72;
  const ar = 3.2 * scaleComp;
  ctx.fillStyle = accent;
  ctx.beginPath();
  if (link.direction === 'down') {
    ctx.moveTo(arrowX - ar, arrowY - ar * 0.6);
    ctx.lineTo(arrowX + ar, arrowY - ar * 0.6);
    ctx.lineTo(arrowX, arrowY + ar * 0.9);
  } else {
    ctx.moveTo(arrowX - ar, arrowY + ar * 0.6);
    ctx.lineTo(arrowX + ar, arrowY + ar * 0.6);
    ctx.lineTo(arrowX, arrowY - ar * 0.9);
  }
  ctx.closePath();
  ctx.fill();

  // Compact directional tag pill (`▲ 往二层` / `▼ 往一层`) at globally solved zero-overlap coordinates
  const caption = placedLink.caption;
  const fs = Math.max(1.4, 9.2 * scaleComp);
  ctx.font = `600 ${fs}px ${theme.typography.sansFamily}`;
  const [px, py] = placedLink.pillCenter;
  const pillW = Math.max(placedLink.pillWidth, ctx.measureText(caption).width + 10 * scaleComp);
  const pillH = placedLink.pillHeight;

  ctx.fillStyle = palette.verticalLinkBg;
  ctx.globalAlpha = 0.92;
  ctx.strokeStyle = accent;
  ctx.lineWidth = Math.max(0.22, 1.15 * scaleComp);
  ctx.beginPath();
  if (typeof ctx.roundRect === 'function') {
    ctx.roundRect(px - pillW * 0.5, py - pillH * 0.5, pillW, pillH, pillH * 0.45);
  } else {
    ctx.rect(px - pillW * 0.5, py - pillH * 0.5, pillW, pillH);
  }
  ctx.fill();
  ctx.stroke();
  ctx.globalAlpha = 1;

  ctx.fillStyle = palette.verticalLinkText;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(caption, px, py + 0.4 * scaleComp);

  ctx.restore();
}

function drawMicroContoursCanvas(
  ctx: CanvasRenderingContext2D,
  layout: StreetLayoutScene,
  palette: StreetLayoutPalette,
  scaleComp: number,
  unitScale: number,
  clipBounds?: BBox,
): void {
  const levels = layout.microContours;
  if (!levels || levels.length === 0) return;
  const strokeScale = Math.min(Math.max(0.55, unitScale), scaleComp);
  const minorW = Math.max(0.32, 0.72 * strokeScale);
  const indexW = Math.max(0.52, 1.12 * strokeScale);

  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  // Pass A: Thin delicate minor terrain contours
  ctx.strokeStyle = palette.microContourMinor;
  ctx.lineWidth = minorW;
  ctx.beginPath();
  for (let i = 0; i < levels.length; i += 1) {
    const lvl = levels[i];
    if (lvl.isIndex) continue;
    for (let p = 0; p < lvl.polylines.length; p += 1) {
      const poly = lvl.polylines[p];
      if (poly.length < 2) continue;
      if (clipBounds && !isPolyNearClip(poly, clipBounds, 32)) continue;
      traceLine(ctx, poly);
    }
  }
  ctx.stroke();

  // Pass B: Slightly bolder index terrain contours
  ctx.strokeStyle = palette.microContourIndex;
  ctx.lineWidth = indexW;
  ctx.beginPath();
  for (let i = 0; i < levels.length; i += 1) {
    const lvl = levels[i];
    if (!lvl.isIndex) continue;
    for (let p = 0; p < lvl.polylines.length; p += 1) {
      const poly = lvl.polylines[p];
      if (poly.length < 2) continue;
      if (clipBounds && !isPolyNearClip(poly, clipBounds, 32)) continue;
      traceLine(ctx, poly);
    }
  }
  ctx.stroke();

  ctx.restore();
}

/**
 * Renders the full structured settlement / multi-tier citadel / underworld / village
 * street layout onto a Canvas 2D context.
 */
export function renderStreetLayoutToContext(
  ctx: CanvasRenderingContext2D,
  layout: StreetLayoutScene,
  theme: ThemeTokens,
  options: RenderStreetLayoutOptions,
): void {
  const palette = getStreetLayoutPalette(theme, layout);
  const scaleComp = options.scaleComp ?? 1;
  const viewportScale =
    typeof options.viewportScale === 'number' &&
    Number.isFinite(options.viewportScale) &&
    options.viewportScale > 0
      ? options.viewportScale
      : 1;
  const labelZoom =
    typeof options.labelViewportScale === 'number' &&
    Number.isFinite(options.labelViewportScale) &&
    options.labelViewportScale > 0
      ? options.labelViewportScale
      : viewportScale;
  const unitScale = resolveLayoutUnitScale(layout);
  const labelScaleComp = resolveStreetLabelScaleComp(labelZoom, scaleComp);
  const w = Math.max(1, options.sceneWidth);
  const h = Math.max(1, options.sceneHeight);
  const bg = options.background ?? 'theme';
  const isUnderworld = palette.isUnderworld;
  const isUpperTier = isUpperTieredCitadel(layout);

  // 0. Substrate: Tiered Citadel aerial mist + 3D cliff plinth, Underworld cavern, or standard urban ground
  if (bg !== 'transparent') {
    const rx0 = options.clipBounds ? Math.min(0, options.clipBounds[0]) : 0;
    const ry0 = options.clipBounds ? Math.min(0, options.clipBounds[1]) : 0;
    const rw = options.clipBounds ? Math.max(w, options.clipBounds[2]) - rx0 : w;
    const rh = options.clipBounds ? Math.max(h, options.clipBounds[3]) - ry0 : h;

    ctx.save();
    if (isUpperTier && layout.tierMeta?.terraceOuterRing) {
      const tm = layout.tierMeta;
      const terraceRing = normalizeClosedRing(tm.terraceOuterRing!);

      // 0a. Soft lower-contrast aerial / cloud-mist outer backdrop
      ctx.fillStyle = bg === 'theme' ? palette.terraceOuterBackdrop : bg;
      ctx.fillRect(rx0, ry0, rw, rh);

      if (bg === 'theme') {
        ctx.save();
        ctx.translate(w * 0.5, h * 0.5);
        ctx.scale(Math.max(1, w * 0.62), Math.max(1, h * 0.62));
        const mistGrad = ctx.createRadialGradient(0, 0, 0.22, 0, 0, 1.0);
        mistGrad.addColorStop(
          0,
          theme.isDark ? 'rgba(56, 189, 248, 0.06)' : 'rgba(255, 255, 255, 0.24)',
        );
        mistGrad.addColorStop(
          1,
          theme.isDark ? 'rgba(2, 6, 23, 0.38)' : 'rgba(100, 116, 139, 0.14)',
        );
        ctx.fillStyle = mistGrad;
        ctx.fillRect(-1.1, -1.1, 2.2, 2.2);
        ctx.restore();
      }

      // 0b. Faint lower-tier city silhouette (`lowerTierShadowRing`) receding below
      if (tm.lowerTierShadowRing && tm.lowerTierShadowRing.length >= 3) {
        const lowerRing = normalizeClosedRing(tm.lowerTierShadowRing);
        if (lowerRing.length >= 3) {
          ctx.save();
          ctx.beginPath();
          tracePoly(ctx, lowerRing);
          ctx.fillStyle = palette.terraceLowerShadowFill;
          ctx.fill();
          ctx.strokeStyle = palette.terraceLowerShadowStroke;
          ctx.lineWidth = Math.max(1.4, 2.0 * scaleComp);
          ctx.setLineDash([8 * scaleComp, 6 * scaleComp]);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.restore();
        }
      }

      // 0c. Multi-layered SE monumental cliff drop shadow beneath `terraceOuterRing`
      if (terraceRing.length >= 3) {
        const cliffWidth = clampVal(11 + Math.max(0, tm.zIndex) * 2.5, 11, 18);
        const cliffToeRing = expandRingOutward(terraceRing, cliffWidth);
        const shadowSteps: Array<[number, number, number]> = [
          [16, 19, 0.16],
          [10, 12, 0.24],
          [5, 6, 0.34],
        ];
        ctx.save();
        for (let s = 0; s < shadowSteps.length; s += 1) {
          const [ox, oy, alpha] = shadowSteps[s];
          ctx.globalAlpha = alpha;
          ctx.fillStyle = palette.terraceCliffShadow;
          ctx.beginPath();
          tracePolyOffset(ctx, cliffToeRing, ox, oy);
          ctx.fill();
        }
        ctx.globalAlpha = 1;

        // 0d. Sloped stone plinth / masonry escarpment ring (`cliffToeRing`)
        ctx.beginPath();
        tracePoly(ctx, cliffToeRing);
        ctx.fillStyle = palette.terraceSlopeFill;
        ctx.fill();
        ctx.strokeStyle = palette.terraceRimShadow;
        ctx.lineWidth = Math.max(1.1, 1.45 * scaleComp);
        ctx.globalAlpha = 0.65;
        ctx.stroke();
        ctx.globalAlpha = 1;

        // Radiating stone escarpment / cliff buttress hachures
        const hachures = computeTerraceCliffHachures(terraceRing, cliffToeRing, 14);
        if (hachures.length > 0) {
          ctx.lineCap = 'round';
          for (const shadedPass of [false, true]) {
            ctx.strokeStyle = palette.terraceSlopeHachure;
            ctx.globalAlpha = shadedPass ? 0.85 : 0.45;
            ctx.lineWidth = Math.max(0.8, (shadedPass ? 1.35 : 0.95) * scaleComp);
            ctx.beginPath();
            for (let hi = 0; hi < hachures.length; hi += 1) {
              if (hachures[hi].shaded !== shadedPass) continue;
              ctx.moveTo(hachures[hi].p0[0], hachures[hi].p0[1]);
              ctx.lineTo(hachures[hi].p1[0], hachures[hi].p1[1]);
            }
            ctx.stroke();
          }
          ctx.globalAlpha = 1;
        }

        // 0e. Elevated sunlit terrace surface inside `terraceOuterRing`
        ctx.save();
        ctx.beginPath();
        tracePoly(ctx, terraceRing);
        ctx.fillStyle = palette.ground;
        ctx.fill();
        ctx.clip();

        if (options.paperTile && theme.land.paperTextureOpacity > 0) {
          const pattern = ctx.createPattern(options.paperTile, 'repeat');
          if (pattern) {
            ctx.globalAlpha = Math.min(0.18, theme.land.paperTextureOpacity);
            ctx.fillStyle = pattern;
            ctx.fillRect(0, 0, w, h);
            ctx.globalAlpha = 1;
          }
        }
        ctx.restore();

        // Crisp retaining parapet stone rim along `terraceOuterRing`
        ctx.beginPath();
        tracePoly(ctx, terraceRing);
        ctx.strokeStyle = palette.terraceRimShadow;
        ctx.lineWidth = Math.max(2.4, 3.0 * scaleComp);
        ctx.lineJoin = 'round';
        ctx.stroke();

        ctx.beginPath();
        tracePoly(ctx, terraceRing);
        ctx.strokeStyle = palette.terraceRimHighlight;
        ctx.lineWidth = Math.max(1.0, 1.3 * scaleComp);
        ctx.globalAlpha = 0.72;
        ctx.stroke();
        ctx.globalAlpha = 1;
        ctx.restore();
      }
    } else if (isUnderworld) {
      // Subterranean deep stone cavern substrate + rock strata framing + warm radial core
      ctx.fillStyle = bg === 'theme' ? palette.outerMeadow : bg;
      ctx.fillRect(rx0, ry0, rw, rh);

      if (bg === 'theme') {
        ctx.fillStyle = palette.ground;
        ctx.fillRect(0, 0, w, h);

        // If the underworld floor carries a carved cavern boundary ring, recess the surrounding bedrock
        if (
          layout.tierMeta?.terraceOuterRing &&
          layout.tierMeta.terraceOuterRing.length >= 3
        ) {
          const cavernRing = normalizeClosedRing(layout.tierMeta.terraceOuterRing);
          if (cavernRing.length >= 3) {
            ctx.fillStyle = palette.outerMeadow;
            ctx.fillRect(rx0, ry0, rw, rh);
            ctx.beginPath();
            tracePoly(ctx, cavernRing);
            ctx.fillStyle = palette.ground;
            ctx.fill();
            ctx.strokeStyle = palette.terraceRimHighlight;
            ctx.globalAlpha = 0.35;
            ctx.lineWidth = Math.max(1.8, 2.4 * scaleComp);
            ctx.stroke();
            ctx.globalAlpha = 1;
          }
        }

        // Cavern rock-wall vignette around perimeter
        ctx.save();
        ctx.translate(w * 0.5, h * 0.5);
        ctx.scale(Math.max(1, w * 0.56), Math.max(1, h * 0.56));
        const caveGrad = ctx.createRadialGradient(0, 0, 0.25, 0, 0, 1.0);
        caveGrad.addColorStop(0, 'rgba(251, 176, 64, 0.05)');
        caveGrad.addColorStop(0.7, 'rgba(10, 8, 18, 0.14)');
        caveGrad.addColorStop(1, 'rgba(4, 3, 10, 0.62)');
        ctx.fillStyle = caveGrad;
        ctx.fillRect(-1.1, -1.1, 2.2, 2.2);
        ctx.restore();
      }
    } else {
      ctx.fillStyle = bg === 'theme' ? palette.ground : bg;
      ctx.fillRect(rx0, ry0, rw, rh);

      // Aged parchment edge patina / foxing vignette + subtle central lift
      if (bg === 'theme') {
        ctx.save();
        ctx.translate(w * 0.5, h * 0.5);
        ctx.scale(Math.max(1, w * 0.58), Math.max(1, h * 0.58));
        const grad = ctx.createRadialGradient(0, 0, 0.14, 0, 0, 1.0);
        grad.addColorStop(0, theme.isDark ? 'rgba(200, 165, 102, 0.04)' : 'rgba(255, 249, 232, 0.18)');
        grad.addColorStop(0.66, 'rgba(0, 0, 0, 0)');
        grad.addColorStop(1, theme.isDark ? 'rgba(4, 7, 14, 0.36)' : 'rgba(98, 72, 42, 0.18)');
        ctx.fillStyle = grad;
        ctx.fillRect(-1.1, -1.1, 2.2, 2.2);
        ctx.restore();
      }

      if (options.paperTile && theme.land.paperTextureOpacity > 0) {
        const pattern = ctx.createPattern(options.paperTile, 'repeat');
        if (pattern) {
          ctx.globalAlpha =
            theme.id === 'parchment-fantasy'
              ? Math.max(0.38, Math.min(0.54, theme.land.paperTextureOpacity * 1.45))
              : theme.id === 'dark-tactical'
                ? 0.28
                : Math.min(0.22, theme.land.paperTextureOpacity);
          ctx.fillStyle = pattern;
          ctx.fillRect(rx0, ry0, rw, rh);
          ctx.globalAlpha = 1;
        }
      }

      // Subtle architectural deck edge frame on upper `'stacked_decks'` layers
      if (
        layout.tierMeta?.stackMode === 'stacked_decks' &&
        layout.tierMeta.zIndex > 0 &&
        layout.tierMeta.terraceOuterRing &&
        layout.tierMeta.terraceOuterRing.length >= 3
      ) {
        const deckRing = normalizeClosedRing(layout.tierMeta.terraceOuterRing);
        if (deckRing.length >= 3) {
          ctx.save();
          ctx.beginPath();
          tracePolyOffset(ctx, deckRing, 5, 6);
          ctx.strokeStyle = palette.terraceCliffShadow;
          ctx.lineWidth = 5 * scaleComp;
          ctx.stroke();

          ctx.beginPath();
          tracePoly(ctx, deckRing);
          ctx.strokeStyle = palette.terraceRimShadow;
          ctx.lineWidth = 2.4 * scaleComp;
          ctx.stroke();
          ctx.restore();
        }
      }
    }
    ctx.restore();
  }

  if (options.showGrid) {
    const step = Math.max(60, Math.round(w / 16));
    ctx.save();
    ctx.strokeStyle = isUnderworld ? 'rgba(251, 191, 36, 0.12)' : theme.ocean.gridLine;
    ctx.globalAlpha = 0.65;
    ctx.lineWidth = 0.75;
    ctx.beginPath();
    for (let x = step; x < w; x += step) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
    }
    for (let y = step; y < h; y += step) {
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
    }
    ctx.stroke();
    ctx.restore();
  }

  const wallRings = resolveStreetWallRings(layout);
  const suburbZones = layout.suburbZones ?? [];
  const hasExplicitTrees = Array.isArray(layout.trees) && layout.trees.length > 0;
  const p11 = resolvePhase11SurfacePalette(theme, isUnderworld);
  const lod = resolveStreetZoomLod(viewportScale);
  const waterCache = getPreparedWaterCache(layout);
  const preparedBlocks = getPreparedStreetBlocks(layout);

  // 0. Subtle city micro-terrain contour lines drawn underneath farm parcels, blocks & roads
  if (layout.microContours && layout.microContours.length > 0) {
    drawMicroContoursCanvas(ctx, layout, palette, scaleComp, unitScale, options.clipBounds);
  }

  // 1. Organic watercolor patchwork agricultural farm parcels (`kind === 'farm'`) with hand-inked furrows, hedgerows & orchards
  const farmBlocks = preparedBlocks.farmBlocks;
  if (farmBlocks.length > 0) {
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    const farmAmp = clampVal(0.45 * unitScale, 0.18, 0.55);
    for (let i = 0; i < farmBlocks.length; i += 1) {
      const blk = farmBlocks[i];
      if (blk.polygon.length < 3) continue;
      if (options.clipBounds && !isPolyNearClip(blk.polygon, options.clipBounds, 28)) continue;
      const fill =
        palette.farmFills[deterministicHash(blk.id) % palette.farmFills.length];
      const farmRing = jitterClosedRing(blk.polygon, `farm_${blk.id}`, farmAmp, 22);

      // Feathered watercolor bleed beyond the hedge line: fields melt softly into the paper
      // instead of reading as stark floating green islands.
      ctx.beginPath();
      tracePoly(ctx, farmRing);
      ctx.strokeStyle = fill;
      ctx.globalAlpha = 0.1;
      ctx.lineWidth = Math.max(6, 18 * unitScale);
      ctx.stroke();
      ctx.globalAlpha = 0.16;
      ctx.lineWidth = Math.max(3, 9 * unitScale);
      ctx.stroke();
      ctx.globalAlpha = 1;

      ctx.beginPath();
      tracePoly(ctx, farmRing);
      ctx.fillStyle = fill;
      ctx.fill();

      // Pooled pigment along the inner edge (clipped to the parcel)
      ctx.save();
      ctx.beginPath();
      tracePoly(ctx, farmRing);
      ctx.clip('nonzero');
      ctx.strokeStyle = palette.treeCanopyDark;
      ctx.globalAlpha = 0.09;
      ctx.lineWidth = Math.max(5, 15 * unitScale);
      ctx.beginPath();
      tracePoly(ctx, farmRing);
      ctx.stroke();
      ctx.globalAlpha = 0.11;
      ctx.lineWidth = Math.max(2.4, 6 * unitScale);
      ctx.stroke();
      ctx.restore();

      const furrows = computeFarmFurrows(blk.polygon, Math.max(6.2, 8.8 * Math.max(0.7, unitScale)));
      if (furrows.length > 0) {
        ctx.strokeStyle = palette.farmFurrow;
        ctx.lineWidth = Math.max(0.38, 0.62 * Math.min(unitScale, scaleComp));
        ctx.beginPath();
        for (let f = 0; f < furrows.length; f += 1) {
          const [p0, p1] = furrows[f];
          const ctrl = computeFarmFurrowControl(p0, p1, i, f, unitScale);
          ctx.moveTo(p0[0], p0[1]);
          ctx.quadraticCurveTo(ctrl[0], ctrl[1], p1[0], p1[1]);
        }
        ctx.stroke();
      }

      // Organic watercolor sage-olive woodland copses inside ~1/3 of outer transition fields
      const orchardTrees = computeFarmOrchardTrees(blk.polygon, blk.id, unitScale);
      if (orchardTrees.length > 0) {
        ctx.fillStyle = palette.treeShadow;
        ctx.beginPath();
        for (let oi = 0; oi < orchardTrees.length; oi += 1) {
          const ot = orchardTrees[oi];
          ctx.moveTo(ot.pos[0] + ot.r * 0.34 + ot.r * 0.92, ot.pos[1] + ot.r * 0.38);
          ctx.arc(ot.pos[0] + ot.r * 0.34, ot.pos[1] + ot.r * 0.38, ot.r * 0.92, 0, Math.PI * 2);
        }
        ctx.fill('nonzero');

        ctx.fillStyle = palette.treeCanopyMid;
        ctx.beginPath();
        for (let oi = 0; oi < orchardTrees.length; oi += 1) {
          const ot = orchardTrees[oi];
          ctx.moveTo(ot.pos[0] + ot.r * 1.06, ot.pos[1]);
          ctx.arc(ot.pos[0], ot.pos[1], ot.r * 1.06, 0, Math.PI * 2);
        }
        ctx.fill('nonzero');

        ctx.fillStyle = palette.treeCanopyLight;
        ctx.beginPath();
        for (let oi = 0; oi < orchardTrees.length; oi += 1) {
          const ot = orchardTrees[oi];
          ctx.moveTo(ot.pos[0] - ot.r * 0.24 + ot.r * 0.5, ot.pos[1] - ot.r * 0.24);
          ctx.arc(ot.pos[0] - ot.r * 0.24, ot.pos[1] - ot.r * 0.24, ot.r * 0.5, 0, Math.PI * 2);
        }
        ctx.fill('nonzero');

        ctx.strokeStyle = palette.treeStroke;
        ctx.globalAlpha = 0.28;
        ctx.lineWidth = Math.max(0.18, 0.38 * Math.min(unitScale, scaleComp));
        ctx.beginPath();
        for (let oi = 0; oi < orchardTrees.length; oi += 1) {
          const ot = orchardTrees[oi];
          ctx.moveTo(ot.pos[0] + ot.r, ot.pos[1]);
          ctx.arc(ot.pos[0], ot.pos[1], ot.r, 0, Math.PI * 2);
        }
        ctx.stroke();
        ctx.globalAlpha = 1;
      }

      // Delicate organic hedgerow clumps hugging farm boundaries
      const hedges = computeFarmHedgerowDots(blk.polygon, blk.id, unitScale);
      if (hedges.length > 0) {
        ctx.fillStyle = palette.treeCanopyDark;
        ctx.globalAlpha = 0.44;
        ctx.beginPath();
        for (let hi = 0; hi < hedges.length; hi += 1) {
          const hd = hedges[hi];
          ctx.moveTo(hd.pos[0] + hd.r, hd.pos[1]);
          ctx.arc(hd.pos[0], hd.pos[1], hd.r, 0, Math.PI * 2);
        }
        ctx.fill('nonzero');
        ctx.globalAlpha = 1;
      }

      ctx.beginPath();
      tracePoly(ctx, farmRing);
      // Soft hand-inked hedgerow band under the fine ink border
      ctx.strokeStyle = palette.treeCanopyDark;
      ctx.globalAlpha = 0.28;
      ctx.lineWidth = Math.max(1.0, 1.8 * unitScale);
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.strokeStyle = palette.farmBorder;
      ctx.lineWidth = Math.max(0.45, 0.78 * Math.min(unitScale, scaleComp));
      ctx.stroke();
    }
    ctx.restore();
  }

  // 1b. Gate suburbs (`suburbZones`) ground pads outside the outer wall (drawn before moats & walls!)
  if (suburbZones.length > 0) {
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    for (let i = 0; i < suburbZones.length; i += 1) {
      const sub = suburbZones[i];
      if (sub.polygon.length < 3) continue;
      if (options.clipBounds && !isPolyNearClip(sub.polygon, options.clipBounds, 24)) continue;
      ctx.beginPath();
      tracePoly(ctx, sub.polygon);
      ctx.fillStyle = palette.suburbFill;
      ctx.fill();
      ctx.strokeStyle = palette.suburbStroke;
      ctx.lineWidth = Math.max(0.65, 0.85 * scaleComp);
      ctx.stroke();
    }
    ctx.restore();
  }

  // 2. Functional urban district blocks (`blocks` excluding `'farm'`) — drawn BEFORE moats & waterFeatures
  //    so through-rivers, moats, and split river-island canals flow continuously without opaque block clipping.
  const { urbanBlocks, urbanBBoxes } = preparedBlocks;
  if (urbanBlocks.length > 0) {
    const blockStrokeW = lod.isMacroOverview
      ? Math.max(0.18, 0.42 * Math.min(unitScale, scaleComp))
      : clampVal(0.65 / viewportScale, 0.05, 0.52);
    const blkClip = options.clipBounds;
    const bMinX = blkClip ? blkClip[0] - 24 : -Infinity;
    const bMinY = blkClip ? blkClip[1] - 24 : -Infinity;
    const bMaxX = blkClip ? blkClip[2] + 24 : Infinity;
    const bMaxY = blkClip ? blkClip[3] + 24 : Infinity;

    const visibleBlocks: StreetBlockZone[] = [];
    const fillBuckets = new Map<string, StreetBlockZone[]>();
    const softVillageYardBuckets = new Map<string, StreetBlockZone[]>();
    const plinthBlocks: StreetBlockZone[] = [];
    const strokeBlocks: StreetBlockZone[] = [];
    const isTracingBlock = theme.id === 'tracing-overlay';

    for (let i = 0; i < urbanBlocks.length; i += 1) {
      if (blkClip) {
        const base = i * 4;
        if (
          urbanBBoxes[base + 2] < bMinX ||
          urbanBBoxes[base] > bMaxX ||
          urbanBBoxes[base + 3] < bMinY ||
          urbanBBoxes[base + 1] > bMaxY
        ) {
          continue;
        }
      }
      const blk = urbanBlocks[i];
      if (isCitadelPlinthBlock(blk)) {
        plinthBlocks.push(blk);
        continue;
      }
      visibleBlocks.push(blk);
      if (isSoftVillageYardBlock(blk, layout)) {
        const softFill = blendHexColors(resolveZoneBlockFill(blk, palette, theme), palette.ground, 0.72);
        let grp = softVillageYardBuckets.get(softFill);
        if (!grp) {
          grp = [];
          softVillageYardBuckets.set(softFill, grp);
        }
        grp.push(blk);
        continue;
      }
      const fillCol = resolveZoneBlockFill(blk, palette, theme);
      let grp = fillBuckets.get(fillCol);
      if (!grp) {
        grp = [];
        fillBuckets.set(fillCol, grp);
      }
      grp.push(blk);
      if (!lod.isMacroOverview || isTracingBlock || blk.kind === 'plaza' || blk.kind === 'park') {
        strokeBlocks.push(blk);
      }
    }

    if (visibleBlocks.length > 0 || plinthBlocks.length > 0) {
      ctx.save();
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';

      // Batched chunked block ground washes (eliminates 1,800 separate fill calls per frame!)
      for (const [fillCol, grp] of fillBuckets.entries()) {
        ctx.fillStyle = fillCol;
        ctx.beginPath();
        let fc = 0;
        for (let k = 0; k < grp.length; k += 1) {
          tracePoly(ctx, grp[k].polygon);
          fc += 1;
          if (fc >= CANVAS_PATH_CHUNK) {
            ctx.fill('nonzero');
            ctx.beginPath();
            fc = 0;
          }
        }
        if (fc > 0) ctx.fill('nonzero');
      }

      // Ultra-soft translucent village hamlet yards (blended seamlessly into clearing earth, zero box borders)
      if (softVillageYardBuckets.size > 0) {
        ctx.globalAlpha = 0.3;
        for (const [softCol, grp] of softVillageYardBuckets.entries()) {
          ctx.fillStyle = softCol;
          ctx.beginPath();
          let sc = 0;
          for (let k = 0; k < grp.length; k += 1) {
            tracePoly(ctx, grp[k].polygon);
            sc += 1;
            if (sc >= CANVAS_PATH_CHUNK) {
              ctx.fill('nonzero');
              ctx.beginPath();
              sc = 0;
            }
          }
          if (sc > 0) ctx.fill('nonzero');
        }
        ctx.globalAlpha = 1;
      }

      if (strokeBlocks.length > 0) {
        ctx.strokeStyle = palette.blockStroke;
        ctx.lineWidth = blockStrokeW;
        ctx.beginPath();
        let sc = 0;
        for (let k = 0; k < strokeBlocks.length; k += 1) {
          tracePoly(ctx, strokeBlocks[k].polygon);
          sc += 1;
          if (sc >= CANVAS_PATH_CHUNK) {
            ctx.stroke();
            ctx.beginPath();
            sc = 0;
          }
        }
        if (sc > 0) ctx.stroke();
      }

      for (let i = 0; i < plinthBlocks.length; i += 1) {
        drawCitadelPlinthBlockCanvas(ctx, plinthBlocks[i], palette, theme, unitScale, scaleComp);
      }

      for (let i = 0; i < visibleBlocks.length; i += 1) {
        const blk = visibleBlocks[i];
        if (blk.kind === 'park' && !hasExplicitTrees) {
          const dots = computeParkTreeDots(blk.polygon, blk.id);
          const dotR = Math.max(1.8, 4.2 * unitScale);
          for (let d = 0; d < dots.length; d += 1) {
            const [tx, ty] = dots[d];
            ctx.beginPath();
            ctx.arc(tx, ty, dotR, 0, Math.PI * 2);
            ctx.fillStyle = palette.parkTreeFill;
            ctx.fill();
          }
        }

        // Open interior courtyard / garden center carved out by perimeter-block layout
        if (blk.courtyard && blk.courtyard.length >= 3) {
          const isGarden = Boolean(blk.hasCourtyardGarden) || blk.zoneArchetype === 'noble_wealthy';
          ctx.beginPath();
          tracePoly(ctx, blk.courtyard);
          ctx.fillStyle = isGarden ? p11.gardenFill : p11.stoneFill;
          ctx.fill('nonzero');
          if (!lod.isMacroOverview || isGarden) {
            ctx.strokeStyle = isGarden ? p11.gardenStroke : p11.stoneStroke;
            ctx.lineWidth = lod.isStreetLevel
              ? clampVal(0.75 / viewportScale, 0.05, 0.45)
              : Math.max(0.22, 0.65 * Math.min(unitScale, scaleComp));
            ctx.stroke();
          }

          // Crisp courtyard stone kerb inner hairline at LOD 3 street-level stroll
          if (lod.isStreetLevel && blk.courtyard.length >= 3) {
            const [ccx, ccy] = computePolygonCentroid(blk.courtyard);
            ctx.beginPath();
            for (let ci = 0; ci < blk.courtyard.length; ci += 1) {
              const px = ccx + (blk.courtyard[ci][0] - ccx) * 0.88;
              const py = ccy + (blk.courtyard[ci][1] - ccy) * 0.88;
              if (ci === 0) ctx.moveTo(px, py);
              else ctx.lineTo(px, py);
            }
            ctx.closePath();
            ctx.strokeStyle = isGarden ? p11.gardenStroke : p11.stoneStroke;
            ctx.globalAlpha = 0.55;
            ctx.lineWidth = clampVal(0.45 / viewportScale, 0.03, 0.25);
            ctx.stroke();
            ctx.globalAlpha = 1;
          }

          if (isGarden) {
            const [gcx, gcy] = computePolygonCentroid(blk.courtyard);
            const [gMinX, gMinY, gMaxX, gMaxY] = computePolygonBounds(blk.courtyard);
            const gW = gMaxX - gMinX;
            const gH = gMaxY - gMinY;
            if (gW >= 12 * unitScale && gH >= 12 * unitScale) {
              ctx.strokeStyle = p11.gardenPath;
              ctx.lineWidth = Math.max(0.38, 1.15 * Math.min(unitScale, scaleComp));
              ctx.beginPath();
              ctx.moveTo(gcx - gW * 0.28, gcy);
              ctx.lineTo(gcx + gW * 0.28, gcy);
              ctx.moveTo(gcx, gcy - gH * 0.28);
              ctx.lineTo(gcx, gcy + gH * 0.28);
              ctx.stroke();

              // Organic asymmetric sage-olive garden shrub cluster (never 4-corner military grid dots!)
              const gh = deterministicHash(blk.id);
              const shrubCount = 2 + (gh % 3);
              const baseSr = Math.max(1.1, Math.min(3.4, Math.min(gW, gH) * 0.11));
              ctx.fillStyle = p11.shrubFill;
              ctx.beginPath();
              for (let si = 0; si < shrubCount; si += 1) {
                const ang = ((gh % 360) * Math.PI) / 180 + si * 2.15 + ((gh >> (si * 3)) & 7) * 0.14;
                const dist = Math.min(gW, gH) * (0.14 + (((gh >> (si * 4 + 2)) & 7) / 7) * 0.12);
                const sr = baseSr * (0.78 + (((gh >> (si * 2 + 5)) & 3) / 3) * 0.45);
                const sx = gcx + Math.cos(ang) * dist;
                const sy = gcy + Math.sin(ang) * dist;
                ctx.moveTo(sx + sr, sy);
                ctx.arc(sx, sy, sr, 0, Math.PI * 2);
              }
              ctx.fill('nonzero');
            }
          }
        }
      }
      ctx.restore();
    }
  }

  // 3. Fortification moats (strictly `'nonzero'` annular rings) + Water features + Piers + Sailboats
  for (let i = 0; i < wallRings.length; i += 1) {
    if (wallRings[i].hasMoat) {
      drawMoatRingCanvas(ctx, wallRings[i], palette, scaleComp, unitScale);
    }
  }

  if (layout.waterFeatures.length > 0) {
    const waterStrokeFactor = Math.min(unitScale, scaleComp);
    const bankWobbleAmp = clampVal(0.48 * unitScale, 0.2, 0.62);
    if (!waterCache.jitteredPolys || !waterCache.landShorelines) {
      const jPolys = layout.waterFeatures.map((wf) =>
        wf.polygon.length >= 3 ? jitterClosedRing(wf.polygon, `wf_${wf.id}`, bankWobbleAmp, 20) : [],
      );
      waterCache.jitteredPolys = jPolys;
      waterCache.landShorelines = extractWaterLandShorelines(jPolys);
    }
    const wPolys = waterCache.jitteredPolys;
    const landShorelines = waterCache.landShorelines;

    ctx.save();
    ctx.lineCap = 'butt';
    ctx.lineJoin = 'round';

    // PASS 3a: Cut-stone embankments & LOD 3 dressed-stone quay coping kerbs strictly along
    // true LAND shorelines (NEVER crossing intersecting canal water surfaces!)
    for (let i = 0; i < layout.waterFeatures.length; i += 1) {
      const wf = layout.waterFeatures[i];
      const wPoly = wPolys[i];
      const shores = landShorelines[i];
      if (wPoly.length < 3 || shores.length === 0) continue;
      if (wf.kind !== 'river' && wf.kind !== 'canal' && wf.kind !== 'harbor') continue;

      if (wf.kind === 'river' || wf.kind === 'canal') {
        ctx.beginPath();
        for (let si = 0; si < shores.length; si += 1) {
          traceLine(ctx, shores[si]);
        }
        ctx.strokeStyle = p11.embankmentShadow;
        ctx.lineWidth = Math.max(2.0, 6.2 * unitScale);
        ctx.stroke();

        ctx.strokeStyle = p11.embankmentStone;
        ctx.lineWidth = Math.max(1.6, 4.8 * unitScale);
        ctx.stroke();
      }

      // LOD 3 (`zoom >= 3.0`): crisp stepped dressed-stone quay coping kerb blocks + mooring bollards!
      if (lod.isStreetLevel) {
        let qDetails = waterCache.quayDetailsById.get(wf.id);
        if (!qDetails) {
          qDetails = computeQuayMasonryDetails(shores, wPoly, unitScale);
          waterCache.quayDetailsById.set(wf.id, qDetails);
        }
        const kerbW = clampVal(0.9 / viewportScale, 0.12, 0.55);
        // Stepped stone kerb outer edge framing the coping ledge
        if (qDetails.copingOuterEdges.length > 0) {
          ctx.strokeStyle = p11.embankmentRim;
          ctx.globalAlpha = 0.72;
          ctx.lineWidth = kerbW;
          ctx.beginPath();
          for (let ei = 0; ei < qDetails.copingOuterEdges.length; ei += 1) {
            traceLine(ctx, qDetails.copingOuterEdges[ei]);
          }
          ctx.stroke();
        }
        // Crisp perpendicular ashlar coping stone mortar joints
        if (qDetails.copingJoints.length > 0) {
          ctx.strokeStyle = p11.embankmentRim;
          ctx.globalAlpha = 0.62;
          ctx.lineWidth = Math.max(0.08, kerbW * 0.85);
          ctx.beginPath();
          let jc = 0;
          for (let qi = 0; qi < qDetails.copingJoints.length; qi += 1) {
            const tk = qDetails.copingJoints[qi];
            if (options.clipBounds && !isPointNearClip(tk[0], options.clipBounds, 12)) continue;
            ctx.moveTo(tk[0][0], tk[0][1]);
            ctx.lineTo(tk[1][0], tk[1][1]);
            jc += 1;
            if (jc >= CANVAS_PATH_CHUNK) {
              ctx.stroke();
              ctx.beginPath();
              jc = 0;
            }
          }
          if (jc > 0) ctx.stroke();
        }
        // Rhythmic stone mooring bollards lining the quay promenade
        if (qDetails.bollards.length > 0) {
          const bolR = Math.max(0.32, Math.min(0.95, 1.35 * unitScale));
          ctx.fillStyle = p11.embankmentStone;
          ctx.strokeStyle = p11.embankmentRim;
          ctx.globalAlpha = 0.86;
          ctx.lineWidth = Math.max(0.08, kerbW * 0.85);
          ctx.beginPath();
          for (let bi = 0; bi < qDetails.bollards.length; bi += 1) {
            const bp = qDetails.bollards[bi];
            if (options.clipBounds && !isPointNearClip(bp, options.clipBounds, 12)) continue;
            ctx.moveTo(bp[0] + bolR, bp[1]);
            ctx.arc(bp[0], bp[1], bolR, 0, Math.PI * 2);
          }
          ctx.fill('nonzero');
          ctx.stroke();
        }
        ctx.globalAlpha = 1;
      }
    }

    // PASS 3b: Unified seamless watercolor water fill across ALL water features (0 crossing seams!)
    ctx.beginPath();
    for (let i = 0; i < layout.waterFeatures.length; i += 1) {
      if (wPolys[i].length >= 3) tracePoly(ctx, wPolys[i]);
    }
    ctx.fillStyle = palette.waterFill;
    ctx.fill('nonzero');

    ctx.fillStyle = palette.waterShallow;
    ctx.globalAlpha = 0.38;
    ctx.beginPath();
    for (let i = 0; i < layout.waterFeatures.length; i += 1) {
      if (wPolys[i].length >= 3) tracePoly(ctx, wPolys[i]);
    }
    ctx.fill('nonzero');
    ctx.globalAlpha = 1;

    // PASS 3c: Clipped watercolor bank shadow washes (ONLY on land shorelines!), flow ripples & sandbars
    ctx.save();
    ctx.beginPath();
    for (let i = 0; i < layout.waterFeatures.length; i += 1) {
      if (wPolys[i].length >= 3) tracePoly(ctx, wPolys[i]);
    }
    ctx.clip('nonzero');

    // Multi-band soft darker bank shadow washes pooling organically along land shorelines ONLY
    const washBands: ReadonlyArray<readonly [number, number]> = [
      [24 * unitScale, 0.11],
      [13 * unitScale, 0.16],
      [5.5 * unitScale, 0.22],
    ];
    ctx.strokeStyle = palette.waterStroke;
    ctx.lineCap = 'round';
    for (let bi = 0; bi < washBands.length; bi += 1) {
      const [bw, ba] = washBands[bi];
      ctx.globalAlpha = ba;
      ctx.lineWidth = Math.max(1.6, bw);
      ctx.beginPath();
      for (let i = 0; i < layout.waterFeatures.length; i += 1) {
        const shores = landShorelines[i];
        for (let si = 0; si < shores.length; si += 1) {
          traceLine(ctx, shores[si]);
        }
      }
      ctx.stroke();
    }

    // Delicate bank-hugging watercolor contour ripples along land shorelines ONLY
    const contourBands: ReadonlyArray<readonly [number, number, number, number]> = [
      [5.2, 0.30, 18, 9],
      [12.0, 0.22, 24, 14],
    ];
    ctx.strokeStyle = palette.waterCurrent;
    for (let ci = 0; ci < contourBands.length; ci += 1) {
      const [cw, ca, dOn, dOff] = contourBands[ci];
      ctx.globalAlpha = ca;
      ctx.lineWidth = Math.max(0.28, 0.72 * waterStrokeFactor);
      ctx.setLineDash([Math.max(4, dOn * unitScale), Math.max(3, dOff * unitScale)]);
      ctx.lineDashOffset = ci * 7.5 * unitScale;
      ctx.beginPath();
      for (let i = 0; i < layout.waterFeatures.length; i += 1) {
        const shores = landShorelines[i];
        for (let si = 0; si < shores.length; si += 1) {
          traceLine(ctx, shores[si]);
        }
      }
      ctx.stroke();
      ctx.lineWidth = Math.max(0.36, cw * unitScale);
      ctx.globalAlpha = ca * 0.12;
      ctx.stroke();
    }
    ctx.setLineDash([]);

    // Per-feature directional flow ripples, centerline current, and warm stippled sandbars
    for (let i = 0; i < layout.waterFeatures.length; i += 1) {
      const wf = layout.waterFeatures[i];
      if (wPolys[i].length < 3) continue;

      let ripples = waterCache.ripplesById.get(wf.id);
      if (!ripples) {
        ripples = computeWaterRippleSegments(wf, unitScale);
        waterCache.ripplesById.set(wf.id, ripples);
      }
      if (ripples.length > 0) {
        ctx.strokeStyle = palette.waterCurrent;
        ctx.globalAlpha = theme.id === 'dark-tactical' ? 0.50 : 0.56;
        ctx.lineWidth = Math.max(0.28, 0.68 * waterStrokeFactor);
        ctx.beginPath();
        for (let ri = 0; ri < ripples.length; ri += 1) {
          traceLine(ctx, ripples[ri]);
        }
        ctx.stroke();
      }

      if (wf.centerline && wf.centerline.length >= 2) {
        const flowLine = jitterPolyline(wf.centerline, `wf_cl_${wf.id}`, 0.45 * unitScale, 18);
        ctx.strokeStyle = palette.waterCurrent;
        ctx.globalAlpha = 0.46;
        ctx.lineWidth = Math.max(0.32, 0.85 * waterStrokeFactor);
        ctx.setLineDash([Math.max(5, 14 * unitScale), Math.max(4, 11 * unitScale)]);
        ctx.beginPath();
        traceLine(ctx, flowLine);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      if (Array.isArray(wf.sandbars) && wf.sandbars.length > 0) {
        const sandFill = isUnderworld || theme.id === 'dark-tactical'
          ? '#3c4044'
          : theme.id === 'tracing-overlay'
            ? '#eae6dc'
            : theme.id === 'modern-atlas'
              ? '#dad3c1'
              : '#ddd0b2';
        const sandHalo = isUnderworld || theme.id === 'dark-tactical'
          ? 'rgba(128, 152, 162, 0.22)'
          : 'rgba(182, 198, 194, 0.56)';
        const sandEdge = isUnderworld || theme.id === 'dark-tactical'
          ? 'rgba(168, 154, 128, 0.42)'
          : 'rgba(148, 126, 94, 0.52)';
        const stippleColor = isUnderworld || theme.id === 'dark-tactical'
          ? 'rgba(202, 182, 142, 0.40)'
          : 'rgba(122, 96, 62, 0.46)';

        for (let si = 0; si < wf.sandbars.length; si += 1) {
          const rawBar = wf.sandbars[si];
          if (!rawBar || rawBar.length < 3) continue;
          const barRing = jitterClosedRing(rawBar, `sb_${wf.id}_${si}`, 0.32 * unitScale, 14);
          if (barRing.length < 3) continue;

          ctx.globalAlpha = 1;
          ctx.beginPath();
          tracePoly(ctx, barRing);
          ctx.strokeStyle = sandHalo;
          ctx.lineWidth = Math.max(1.8, 5.2 * unitScale);
          ctx.stroke();

          ctx.beginPath();
          tracePoly(ctx, barRing);
          ctx.fillStyle = sandFill;
          ctx.fill('nonzero');
          ctx.strokeStyle = sandEdge;
          ctx.lineWidth = Math.max(0.32, 0.72 * waterStrokeFactor);
          ctx.stroke();

          const sbKey = `${wf.id}_sb_${si}`;
          let stipples = waterCache.sandbarStipplesByKey.get(sbKey);
          if (!stipples) {
            stipples = computeSandbarStipples(rawBar, sbKey, unitScale);
            waterCache.sandbarStipplesByKey.set(sbKey, stipples);
          }
          if (stipples.length > 0) {
            ctx.fillStyle = stippleColor;
            ctx.beginPath();
            for (let di = 0; di < stipples.length; di += 1) {
              const stp = stipples[di];
              ctx.moveTo(stp.pos[0] + stp.r, stp.pos[1]);
              ctx.arc(stp.pos[0], stp.pos[1], stp.r, 0, Math.PI * 2);
            }
            ctx.fill('nonzero');
          }
        }
      }
    }

    ctx.restore();

    // PASS 3d: Delicate hand-inked shoreline border ONLY along true land shorelines (0 canal seam lines!)
    ctx.globalAlpha = 0.85;
    ctx.strokeStyle = palette.waterStroke;
    ctx.lineCap = 'round';
    ctx.lineWidth = Math.max(0.42, 1.05 * waterStrokeFactor);
    ctx.beginPath();
    for (let i = 0; i < layout.waterFeatures.length; i += 1) {
      const shores = landShorelines[i];
      for (let si = 0; si < shores.length; si += 1) {
        traceLine(ctx, shores[si]);
      }
    }
    ctx.stroke();
    ctx.globalAlpha = 1;

    // PASS 3e: Wooden piers cleanly above unified water
    for (let i = 0; i < layout.waterFeatures.length; i += 1) {
      const wf = layout.waterFeatures[i];
      if (wf.piers && wf.piers.length > 0) {
        const pierShX = 1.8 * unitScale;
        const pierShY = 2.2 * unitScale;
        for (let p = 0; p < wf.piers.length; p += 1) {
          const pier = jitterClosedRing(wf.piers[p], `pier_${wf.id}_${p}`, 0.22 * unitScale, 14);
          if (pier.length < 3) continue;
          ctx.beginPath();
          tracePolyOffset(ctx, pier, pierShX, pierShY);
          ctx.fillStyle = palette.bridgeShadow;
          ctx.fill('nonzero');

          ctx.beginPath();
          tracePoly(ctx, pier);
          ctx.fillStyle = palette.pierFill;
          ctx.fill('nonzero');
          ctx.strokeStyle = palette.pierStroke;
          ctx.lineWidth = Math.max(0.36, 1.05 * waterStrokeFactor);
          ctx.stroke();

          const planks = computeFarmFurrows(wf.piers[p], Math.max(2.2, 5.2 * unitScale));
          if (planks.length > 0) {
            ctx.strokeStyle = palette.pierPlank;
            ctx.lineWidth = Math.max(0.24, 0.72 * waterStrokeFactor);
            ctx.beginPath();
            for (let k = 0; k < planks.length; k += 1) {
              ctx.moveTo(planks[k][0][0], planks[k][0][1]);
              ctx.lineTo(planks[k][1][0], planks[k][1][1]);
            }
            ctx.stroke();
          }
        }
      }
    }
    ctx.restore();

    // Small moored sailboats alongside harbor / river / canal piers (cached per layout)
    if (!waterCache.dockedBoats) {
      waterCache.dockedBoats = computeDockedSailboats(layout.waterFeatures, layout.metersPerUnit);
    }
    if (waterCache.dockedBoats.length > 0) {
      drawDockedSailboatsCanvas(ctx, waterCache.dockedBoats, palette, waterStrokeFactor);
    }
  }

  // 4. Flat ground-level 4-tier capillary street hierarchy (`dirt_path` -> `passage` -> `alley` -> `street` -> `arterial` -> `rail`)
  //    - LOD 1 (`< 1.25`): L4 `passage` strokes strictly suppressed so panoramas read clean & grand;
  //    - LOD 2 (`1.25–3.20`): L4 `passage` fades in smoothly (`lod.passageAlpha`) with delicate warm paving;
  //    - LOD 3 (`>= 3.20` to `24.0`): Full crisp L4 `passage` walkability alongside L1–L3 avenues & alleys.
  //    Only genuinely elevated spans (`monumental_bridge` / `viaduct`) render later above water & roofs!
  if (layout.streets.length > 0) {
    const preparedStreets = getPreparedStreetNetwork(layout, unitScale);
    const { dirtPaths, passages, alleys, streets, arterials, groundAvenues, rails } = preparedStreets;
    const stClip = options.clipBounds;
    const sMinX = stClip ? stClip[0] - 28 : -Infinity;
    const sMinY = stClip ? stClip[1] - 28 : -Infinity;
    const sMaxX = stClip ? stClip[2] + 28 : Infinity;
    const sMaxY = stClip ? stClip[3] + 28 : Infinity;

    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    if (dirtPaths.length > 0) {
      for (let i = 0; i < dirtPaths.length; i += 1) {
        const seg = dirtPaths[i];
        const smoothed = smoothRoutePolyline(seg.points, 3);
        const baseW = Math.max(1.0, seg.width);
        ctx.strokeStyle = palette.dirtBed;
        ctx.lineWidth = baseW;
        ctx.beginPath();
        traceLine(ctx, smoothed);
        ctx.stroke();

        ctx.strokeStyle = palette.dirtVerge;
        ctx.lineWidth = Math.max(0.32, 1.1 * Math.min(unitScale, scaleComp));
        ctx.setLineDash([Math.max(1.8, 4.5 * unitScale), Math.max(1.8, 4.5 * unitScale)]);
        const left = offsetPolyline(smoothed, baseW * 0.48);
        const right = offsetPolyline(smoothed, -baseW * 0.48);
        ctx.beginPath();
        traceLine(ctx, left);
        ctx.stroke();
        ctx.beginPath();
        traceLine(ctx, right);
        ctx.stroke();
        ctx.setLineDash([]);
      }
    }

    const drawPreparedCasedTier = (
      tier: PreparedCasedStreetTier,
      casingColor: string,
      fillColor: string,
      casingDelta: number,
      isPrimaryCorridor: boolean,
      alpha = 1,
    ): void => {
      const count = tier.pts.length;
      if (count === 0 || alpha <= 0.005) return;

      // Group visible polylines by quantized width key so hundreds of alleys/passages batch
      // cleanly into 128-segment strokes with strictly `'butt'` caps (zero protruding blisters!)
      const byWidth = new Map<number, number[]>();
      const widthSum = new Map<number, number>();
      let visibleCount = 0;
      const { bboxes, widthKeys, widths, pts } = tier;
      for (let i = 0; i < count; i += 1) {
        if (stClip) {
          const base = i * 4;
          if (
            bboxes[base + 2] < sMinX ||
            bboxes[base] > sMaxX ||
            bboxes[base + 3] < sMinY ||
            bboxes[base + 1] > sMaxY
          ) {
            continue;
          }
        }
        const wk = widthKeys[i];
        let arr = byWidth.get(wk);
        if (!arr) {
          arr = [];
          byWidth.set(wk, arr);
          widthSum.set(wk, 0);
        }
        arr.push(i);
        widthSum.set(wk, widthSum.get(wk)! + widths[i]);
        visibleCount += 1;
      }
      if (visibleCount === 0) return;

      const prevAlpha = ctx.globalAlpha;
      if (alpha < 0.999) ctx.globalAlpha = prevAlpha * alpha;
      ctx.lineCap = 'butt';
      ctx.lineJoin = 'round';

      const strokeWidthBuckets = (strokeCol: string, extraW: number): void => {
        ctx.strokeStyle = strokeCol;
        for (const [wk, indices] of byWidth.entries()) {
          const avgW = widthSum.get(wk)! / indices.length;
          ctx.lineWidth = avgW + extraW;
          ctx.beginPath();
          let chunk = 0;
          for (let k = 0; k < indices.length; k += 1) {
            traceLine(ctx, pts[indices[k]]);
            chunk += 1;
            if (chunk >= CANVAS_PATH_CHUNK) {
              ctx.stroke();
              ctx.beginPath();
              chunk = 0;
            }
          }
          if (chunk > 0) ctx.stroke();
        }
      };

      // Subtle warm torchlight corridor halo on underworld arterial/primary corridors
      if (isUnderworld && isPrimaryCorridor) {
        strokeWidthBuckets(palette.torchGlow, Math.max(4, 10 * unitScale));
      }

      strokeWidthBuckets(casingColor, casingDelta);
      strokeWidthBuckets(fillColor, 0);

      if (alpha < 0.999) ctx.globalAlpha = prevAlpha;
      ctx.lineCap = 'round';
    };

    const passageCasingW = lod.isStreetLevel
      ? Math.max(0.16, 0.78 * unitScale)
      : Math.max(0.14, 0.72 * unitScale);
    const alleyCasingW =
      lod.isMacroOverview && alleys.pts.length >= 120
        ? Math.max(0.2, 1.05 * unitScale)
        : Math.max(0.28, 1.45 * unitScale);
    const streetCasingW = Math.max(0.42, 2.1 * unitScale);
    const arterialCasingW = Math.max(0.62, 2.9 * unitScale);

    // L4 pedestrian passages: strictly suppressed at LOD 1 (`< 1.25`) on surface cities,
    // kept visible on subterranean B1 underworld so carved tunnel networks read cleanly at overview!
    if ((!lod.isMacroOverview && lod.passageAlpha > 0.01) || (isUnderworld && passages.pts.length > 0)) {
      drawPreparedCasedTier(
        passages,
        palette.passageCasing,
        palette.passageFill,
        passageCasingW,
        false,
        lod.isMacroOverview ? 0.78 : lod.passageAlpha,
      );
    }
    drawPreparedCasedTier(alleys, palette.alleyCasing, palette.alleyFill, alleyCasingW, false);
    drawPreparedCasedTier(streets, palette.streetCasing, palette.streetFill, streetCasingW, true);
    drawPreparedCasedTier(arterials, palette.arterialCasing, palette.arterialFill, arterialCasingW, true);

    if (groundAvenues.pts.length > 0) {
      drawPreparedCasedTier(
        groundAvenues,
        p11.monumentalParapet,
        p11.monumentalDeck,
        arterialCasingW * 1.15,
        true,
      );
    }

    for (let i = 0; i < rails.length; i += 1) {
      drawStreetRailCanvas(ctx, rails[i], palette, theme, scaleComp, unitScale);
    }

    ctx.restore();
  }

  // 5. Bridges spanning over waterways & stone moat gate causeways
  for (let i = 0; i < layout.waterFeatures.length; i += 1) {
    const bridges = layout.waterFeatures[i].bridges;
    if (!bridges || bridges.length === 0) continue;
    for (let b = 0; b < bridges.length; b += 1) {
      drawBridgeCanvas(ctx, bridges[b], palette, scaleComp, unitScale);
    }
  }
  for (let i = 0; i < wallRings.length; i += 1) {
    if (wallRings[i].hasMoat) {
      drawMoatGateCausewayCanvas(ctx, wallRings[i], palette, scaleComp, unitScale);
    }
  }

  // 6. 3-Tier Cartographic LOD Buildings (14,000–26,000+ deep-eave buildings at silky 60 FPS!)
  //    - LOD 1 (`zoom < 1.25`): Borderless muted-solid zone-palette architectural massing + soft
  //      translucent SE cast shadow (`rgba(64, 48, 34, 0.14)`). ZERO dark waffle outlines or ridge noise!
  //    - LOD 2 (`1.25 <= zoom < 3.20`): Smooth alpha fade-in of crisp warm sepia hairlines (`0.35–0.6px`)
  //      delineating wide-eave rowhouses, manor courtyards & L/U wing joints!
  //    - LOD 3 (`zoom >= 3.20` to `24.0`): Full crisp deep-eave craft — dual-slope & 4-slope hipped pitched roofs,
  //      deeper eave-overhang cast + soft contact shadows, hand-drawn ink micro-jitter, tile hatching & doorways!
  const preparedBuildings = getPreparedStreetBuildings(layout);
  if (preparedBuildings.buildings.length > 0) {
    const clip = options.clipBounds;
    const pad = 6 * unitScale + 2;
    const cMinX = clip ? clip[0] - pad : -Infinity;
    const cMinY = clip ? clip[1] - pad : -Infinity;
    const cMaxX = clip ? clip[2] + pad : Infinity;
    const cMaxY = clip ? clip[3] + pad : Infinity;
    const { buildings, bboxes, tierRanges, allBounds, gridBuckets, gridInvW, gridInvH } = preparedBuildings;
    const isTracingTheme = theme.id === 'tracing-overlay' && !isUnderworld;
    const themeCache = getLod1ThemeBuildingCache(preparedBuildings, palette, theme);

    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    if (lod.isMacroOverview) {
      // ------------------------------------------------------------------
      // LOD 1 · Macro Overview (`zoom < 1.25`): Borderless Warm Massing
      // ------------------------------------------------------------------
      if (canUseBrowserPath2D(ctx)) {
        // Ultra-fast browser Path2D chunk cache with chunk-level frustum culling:
        // zero JS->C++ moveTo/lineTo overhead & zero pan boundary spikes across 26k roofs!
        const shadowChunks = ensureLod1ShadowPathChunks(preparedBuildings);
        ctx.fillStyle = palette.buildingShadow;
        for (let i = 0; i < shadowChunks.length; i += 1) {
          const ch = shadowChunks[i];
          if (clip && (ch.maxX < cMinX || ch.minX > cMaxX || ch.maxY < cMinY || ch.minY > cMaxY)) {
            continue;
          }
          ctx.fill(ch.path, 'nonzero');
        }

        const fillChunks = ensureLod1FillPathChunks(preparedBuildings, themeCache);
        for (let g = 0; g < fillChunks.length; g += 1) {
          ctx.fillStyle = fillChunks[g].color;
          const chunks = fillChunks[g].chunks;
          for (let ci = 0; ci < chunks.length; ci += 1) {
            const ch = chunks[ci];
            if (clip && (ch.maxX < cMinX || ch.minX > cMaxX || ch.maxY < cMinY || ch.minY > cMaxY)) {
              continue;
            }
            ctx.fill(ch.path, 'nonzero');
          }
        }

        // Only `tracing-overlay` (whisper-thin technical line) or B1 underworld (crisp carved vault walls) outlines at overview zoom
        if (isTracingTheme || isUnderworld) {
          ctx.strokeStyle = palette.buildingStroke;
          ctx.globalAlpha = isUnderworld ? 0.72 : 0.22;
          ctx.lineWidth = isUnderworld
            ? Math.max(0.45, 0.72 * Math.min(unitScale, scaleComp))
            : Math.max(0.16, 0.24 * unitScale);
          for (let g = 0; g < fillChunks.length; g += 1) {
            const chunks = fillChunks[g].chunks;
            for (let ci = 0; ci < chunks.length; ci += 1) {
              const ch = chunks[ci];
              if (clip && (ch.maxX < cMinX || ch.minX > cMaxX || ch.maxY < cMinY || ch.minY > cMaxY)) {
                continue;
              }
              ctx.stroke(ch.path);
            }
          }
          ctx.globalAlpha = 1;
        }
      } else {
        // Direct chunked Canvas 2D path (used for Node tests & partial-clip LOD 1 views; 0 building strokes!)
        ctx.fillStyle = palette.buildingShadow;
        ctx.beginPath();
        let shCount = 0;
        for (let tIdx = 0; tIdx < 3; tIdx += 1) {
          const tierNum = (tIdx + 1) as 1 | 2 | 3;
          const [rawOx, rawOy] = resolveBuildingShadowOffset(tierNum, unitScale);
          const ox = rawOx * 0.72;
          const oy = rawOy * 0.76;
          const [start, end] = tierRanges[tIdx];
          for (let i = start; i < end; i += 1) {
            if (clip) {
              const base = i * 4;
              if (
                bboxes[base + 2] < cMinX ||
                bboxes[base] > cMaxX ||
                bboxes[base + 3] < cMinY ||
                bboxes[base + 1] > cMaxY
              ) {
                continue;
              }
            }
            tracePolyOffset(ctx, buildings[i].polygon, ox, oy);
            shCount += 1;
            if (shCount >= CANVAS_PATH_CHUNK) {
              ctx.fill('nonzero');
              ctx.beginPath();
              shCount = 0;
            }
          }
        }
        if (shCount > 0) ctx.fill('nonzero');

        for (let gi = 0; gi < themeCache.colorGroups.length; gi += 1) {
          const { color, indices } = themeCache.colorGroups[gi];
          ctx.fillStyle = color;
          ctx.beginPath();
          let fc = 0;
          for (let k = 0; k < indices.length; k += 1) {
            const idx = indices[k];
            if (clip) {
              const base = idx * 4;
              if (
                bboxes[base + 2] < cMinX ||
                bboxes[base] > cMaxX ||
                bboxes[base + 3] < cMinY ||
                bboxes[base + 1] > cMaxY
              ) {
                continue;
              }
            }
            tracePoly(ctx, buildings[idx].polygon);
            fc += 1;
            if (fc >= CANVAS_PATH_CHUNK) {
              ctx.fill('nonzero');
              ctx.beginPath();
              fc = 0;
            }
          }
          if (fc > 0) ctx.fill('nonzero');
        }

        // Only `tracing-overlay` (whisper-thin technical line) or B1 underworld (crisp carved vault walls) outlines at overview zoom
        if (isTracingTheme || isUnderworld) {
          ctx.strokeStyle = palette.buildingStroke;
          ctx.globalAlpha = isUnderworld ? 0.72 : 0.22;
          ctx.lineWidth = isUnderworld
            ? Math.max(0.45, 0.72 * Math.min(unitScale, scaleComp))
            : Math.max(0.16, 0.24 * unitScale);
          ctx.beginPath();
          let trc = 0;
          for (let i = 0; i < buildings.length; i += 1) {
            if (clip) {
              const base = i * 4;
              if (
                bboxes[base + 2] < cMinX ||
                bboxes[base] > cMaxX ||
                bboxes[base + 3] < cMinY ||
                bboxes[base + 1] > cMaxY
              ) {
                continue;
              }
            }
            tracePoly(ctx, buildings[i].polygon);
            trc += 1;
            if (trc >= CANVAS_PATH_CHUNK) {
              ctx.stroke();
              ctx.beginPath();
              trc = 0;
            }
          }
          if (trc > 0) ctx.stroke();
          ctx.globalAlpha = 1;
        }
      }
    } else {
      // ------------------------------------------------------------------
      // LOD 2 (`1.25 <= zoom < 3.20`) & LOD 3 (`zoom >= 3.20` to `24.0`)
      // ------------------------------------------------------------------
      const visibleByTier: [number[], number[], number[]] = [[], [], []];
      let visibleTotal = 0;
      const t1End = tierRanges[0][1];
      const t2End = tierRanges[1][1];

      if (clip && gridBuckets) {
        const cx0 = clampVal(Math.floor((cMinX - allBounds[0]) * gridInvW), 0, BUILDING_GRID_COLS - 1);
        const cx1 = clampVal(Math.floor((cMaxX - allBounds[0]) * gridInvW), 0, BUILDING_GRID_COLS - 1);
        const cy0 = clampVal(Math.floor((cMinY - allBounds[1]) * gridInvH), 0, BUILDING_GRID_ROWS - 1);
        const cy1 = clampVal(Math.floor((cMaxY - allBounds[1]) * gridInvH), 0, BUILDING_GRID_ROWS - 1);
        const queriedCells = (cx1 - cx0 + 1) * (cy1 - cy0 + 1);
        if (queriedCells < BUILDING_GRID_COLS * BUILDING_GRID_ROWS * 0.72) {
          preparedBuildings.stampCounter += 1;
          if (preparedBuildings.stampCounter >= 0xfffffff0) {
            preparedBuildings.visitStamp.fill(0);
            preparedBuildings.stampCounter = 1;
          }
          const stamp = preparedBuildings.stampCounter;
          const visitStamp = preparedBuildings.visitStamp;
          for (let gy = cy0; gy <= cy1; gy += 1) {
            const rowOff = gy * BUILDING_GRID_COLS;
            for (let gx = cx0; gx <= cx1; gx += 1) {
              const cell = gridBuckets[rowOff + gx];
              for (let k = 0; k < cell.length; k += 1) {
                const idx = cell[k];
                if (visitStamp[idx] === stamp) continue;
                visitStamp[idx] = stamp;
                const base = idx * 4;
                if (
                  bboxes[base + 2] < cMinX ||
                  bboxes[base] > cMaxX ||
                  bboxes[base + 3] < cMinY ||
                  bboxes[base + 1] > cMaxY
                ) {
                  continue;
                }
                const tIdx = idx < t1End ? 0 : idx < t2End ? 1 : 2;
                visibleByTier[tIdx].push(idx);
                visibleTotal += 1;
              }
            }
          }
        } else {
          for (let tIdx = 0; tIdx < 3; tIdx += 1) {
            const [start, end] = tierRanges[tIdx];
            const bucket = visibleByTier[tIdx];
            for (let i = start; i < end; i += 1) {
              const base = i * 4;
              if (
                bboxes[base + 2] < cMinX ||
                bboxes[base] > cMaxX ||
                bboxes[base + 3] < cMinY ||
                bboxes[base + 1] > cMaxY
              ) {
                continue;
              }
              bucket.push(i);
              visibleTotal += 1;
            }
          }
        }
      } else {
        for (let tIdx = 0; tIdx < 3; tIdx += 1) {
          const [start, end] = tierRanges[tIdx];
          const bucket = visibleByTier[tIdx];
          for (let i = start; i < end; i += 1) {
            if (clip) {
              const base = i * 4;
              if (
                bboxes[base + 2] < cMinX ||
                bboxes[base] > cMaxX ||
                bboxes[base + 3] < cMinY ||
                bboxes[base + 1] > cMaxY
              ) {
                continue;
              }
            }
            bucket.push(i);
            visibleTotal += 1;
          }
        }
      }

      if (visibleTotal > 0) {
        const useJitter = lod.isStreetLevel;
        const polyAt = (idx: number): Vec2[] =>
          useJitter ? getBuildingJitteredPoly(preparedBuildings, idx) : buildings[idx].polygon;

        // 1. Chunked deep-eave SE cast drop shadows (eliminates Blink O(N^2) closePath() stall!)
        ctx.fillStyle = palette.buildingShadow;
        ctx.beginPath();
        let shCount = 0;
        for (let tIdx = 0; tIdx < 3; tIdx += 1) {
          const tierNum = (tIdx + 1) as 1 | 2 | 3;
          const [ox, oy] = resolveBuildingShadowOffset(tierNum, unitScale);
          const shScale = lod.isStreetLevel ? 1.04 : 0.8;
          const indices = visibleByTier[tIdx];
          for (let k = 0; k < indices.length; k += 1) {
            tracePolyOffset(ctx, polyAt(indices[k]), ox * shScale, oy * shScale);
            shCount += 1;
            if (shCount >= CANVAS_PATH_CHUNK) {
              ctx.fill('nonzero');
              ctx.beginPath();
              shCount = 0;
            }
          }
        }
        if (shCount > 0) ctx.fill('nonzero');

        // 1b. LOD 3 (`zoom >= 3.20`): soft tight SE eave-underhang contact shadows grounding deep eaves
        if (lod.isStreetLevel) {
          ctx.fillStyle = palette.buildingContactShadow;
          ctx.beginPath();
          let csCount = 0;
          for (let tIdx = 0; tIdx < 3; tIdx += 1) {
            const tierNum = (tIdx + 1) as 1 | 2 | 3;
            const [ox, oy] = resolveBuildingShadowOffset(tierNum, unitScale);
            const cOx = ox * 0.36;
            const cOy = oy * 0.4;
            const indices = visibleByTier[tIdx];
            for (let k = 0; k < indices.length; k += 1) {
              tracePolyOffset(ctx, polyAt(indices[k]), cOx, cOy);
              csCount += 1;
              if (csCount >= CANVAS_PATH_CHUNK) {
                ctx.fill('nonzero');
                ctx.beginPath();
                csCount = 0;
              }
            }
          }
          if (csCount > 0) ctx.fill('nonzero');
        }

        const ridgeW = clampVal(0.62 / viewportScale, 0.026, 0.34);
        // Subterranean B1 chambers use flat vaulted stone masonry (zero surface pitched gable slopes or ridges!)
        const showShadedFacets = !isUnderworld && lod.detailAlpha > 0.04;
        const showFullStreetCraft = lod.isStreetLevel;
        const { colorTable, colorIdByBldg } = themeCache;

        for (let tIdx = 0; tIdx < 3; tIdx += 1) {
          const indices = visibleByTier[tIdx];
          if (indices.length === 0) continue;
          const tierNum = (tIdx + 1) as 1 | 2 | 3;

          const litGroups = new Map<string, number[]>();
          const shadedGroups = new Map<string, number[]>();
          const crestGroups = new Map<string, number[]>();
          const strokeGroups = new Map<string, number[]>();

          for (let k = 0; k < indices.length; k += 1) {
            const idx = indices[k];
            const b = buildings[idx];
            const baseRoof = colorTable[colorIdByBldg[idx]];
            const shades = showShadedFacets
              ? derivePitchedRoofColors(baseRoof, theme.id, isUnderworld)
              : null;
            const fillColor = shades && showFullStreetCraft ? shades.lit : baseRoof;

            let litArr = litGroups.get(fillColor);
            if (!litArr) {
              litArr = [];
              litGroups.set(fillColor, litArr);
            }
            litArr.push(idx);

            if (showShadedFacets && shades) {
              const f = getBuildingFacets(preparedBuildings, idx, useJitter);
              if (
                (f.shadedPoly && f.shadedPoly.length >= 3) ||
                (f.extraParts && f.extraParts.length > 0)
              ) {
                let shArr = shadedGroups.get(shades.shaded);
                if (!shArr) {
                  shArr = [];
                  shadedGroups.set(shades.shaded, shArr);
                }
                shArr.push(idx);
              }
              if (showFullStreetCraft && (f.ridge || (f.extraParts && f.extraParts.length > 0))) {
                let crArr = crestGroups.get(shades.crest);
                if (!crArr) {
                  crArr = [];
                  crestGroups.set(shades.crest, crArr);
                }
                crArr.push(idx);
              }
            }

            const strokeColor = isUnderworld
              ? tierNum === 3
                ? '#9eb2cc'
                : palette.buildingStroke
              : theme.id === 'dark-tactical' && (tierNum === 3 || b.ringRole === 'palace')
                ? '#c8a86b'
                : palette.buildingStroke;
            let stArr = strokeGroups.get(strokeColor);
            if (!stArr) {
              stArr = [];
              strokeGroups.set(strokeColor, stArr);
            }
            stArr.push(idx);
          }

          // Chunked sunlit NW base roof fills
          for (const [color, group] of litGroups.entries()) {
            ctx.fillStyle = color;
            ctx.beginPath();
            let lc = 0;
            for (let k = 0; k < group.length; k += 1) {
              tracePoly(ctx, polyAt(group[k]));
              lc += 1;
              if (lc >= CANVAS_PATH_CHUNK) {
                ctx.fill('nonzero');
                ctx.beginPath();
                lc = 0;
              }
            }
            if (lc > 0) ctx.fill('nonzero');
          }

          // Chunked SE shaded pitched roof slope facets (fades smoothly from upper LOD 2 -> full LOD 3!)
          if (showShadedFacets && shadedGroups.size > 0) {
            ctx.globalAlpha = showFullStreetCraft ? 1 : lod.detailAlpha * 0.85;
            for (const [color, group] of shadedGroups.entries()) {
              ctx.fillStyle = color;
              ctx.beginPath();
              let sc = 0;
              for (let k = 0; k < group.length; k += 1) {
                const fg = getBuildingFacets(preparedBuildings, group[k], useJitter);
                if (fg.shadedPoly && fg.shadedPoly.length >= 3) {
                  tracePoly(ctx, fg.shadedPoly);
                  sc += 1;
                }
                if (fg.extraParts) {
                  for (let ep = 0; ep < fg.extraParts.length; ep += 1) {
                    const esp = fg.extraParts[ep].shadedPoly;
                    if (esp && esp.length >= 3) {
                      tracePoly(ctx, esp);
                      sc += 1;
                    }
                  }
                }
                if (sc >= CANVAS_PATH_CHUNK) {
                  ctx.fill('nonzero');
                  ctx.beginPath();
                  sc = 0;
                }
              }
              if (sc > 0) ctx.fill('nonzero');
            }
            ctx.globalAlpha = 1;
          }

          // LOD 3 (`zoom >= 3.20`): chunked 4-slope hipped roof corner creases + strictly polygon-clamped tile hatch
          // (Suppressed on subterranean B1 chambers — drawn as flat vaulted stone recesses instead!)
          if (showFullStreetCraft && !isUnderworld) {
            ctx.strokeStyle =
              isUnderworld || theme.id === 'dark-tactical'
                ? 'rgba(12, 10, 18, 0.32)'
                : 'rgba(72, 50, 30, 0.24)';
            ctx.lineWidth = clampVal(0.45 / viewportScale, 0.02, 0.22);
            ctx.beginPath();
            const hatchMin = 3.2 * Math.max(0.5, unitScale);
            const hatchUs = Math.max(0.5, unitScale);
            const addRoofHatch = (
              r: readonly [Vec2, Vec2],
              shadedPoly: readonly Vec2[],
              boundPoly: readonly Vec2[],
              rawPoly: readonly Vec2[],
            ): void => {
              const segs = computeRoofTileHatchSegments(r, shadedPoly, boundPoly, {
                rawPoly,
                minRidgeLen: hatchMin,
                stepSpacing: 4.2 * hatchUs,
                maxSteps: 5,
                maxHatchLen: 2.4 * hatchUs,
                ridgeLenFraction: 0.22,
              });
              for (let s = 0; s < segs.length; s += 1) {
                ctx.moveTo(segs[s][0][0], segs[s][0][1]);
                ctx.lineTo(segs[s][1][0], segs[s][1][1]);
              }
            };
            let hc = 0;
            for (let k = 0; k < indices.length; k += 1) {
              const bIdx = indices[k];
              const boundPoly = polyAt(bIdx);
              const rawPoly = buildings[bIdx].polygon;
              const fh = getBuildingFacets(preparedBuildings, bIdx, useJitter);
              if (fh.shadedPoly && fh.ridge) {
                addRoofHatch(fh.ridge, fh.shadedPoly, boundPoly, rawPoly);
              }
              if (fh.hipLines) {
                for (let hi = 0; hi < fh.hipLines.length; hi += 1) {
                  const hl = fh.hipLines[hi];
                  ctx.moveTo(hl[0][0], hl[0][1]);
                  ctx.lineTo(hl[1][0], hl[1][1]);
                }
              }
              if (fh.extraParts) {
                for (let ep = 0; ep < fh.extraParts.length; ep += 1) {
                  const part = fh.extraParts[ep];
                  if (part.shadedPoly && part.ridge) {
                    addRoofHatch(part.ridge, part.shadedPoly, boundPoly, rawPoly);
                  }
                }
              }
              hc += 1;
              if (hc >= CANVAS_PATH_CHUNK) {
                ctx.stroke();
                ctx.beginPath();
                hc = 0;
              }
            }
            if (hc > 0) ctx.stroke();

            // Chunked crisp sunlit roof ridge crest lines
            ctx.lineWidth = ridgeW;
            for (const [color, group] of crestGroups.entries()) {
              ctx.strokeStyle = color;
              ctx.beginPath();
              let cc = 0;
              for (let k = 0; k < group.length; k += 1) {
                const fg = getBuildingFacets(preparedBuildings, group[k], useJitter);
                if (fg.ridge) {
                  ctx.moveTo(fg.ridge[0][0], fg.ridge[0][1]);
                  ctx.lineTo(fg.ridge[1][0], fg.ridge[1][1]);
                }
                if (fg.extraParts) {
                  for (let ep = 0; ep < fg.extraParts.length; ep += 1) {
                    const er = fg.extraParts[ep].ridge;
                    if (er) {
                      ctx.moveTo(er[0][0], er[0][1]);
                      ctx.lineTo(er[1][0], er[1][1]);
                    }
                  }
                }
                cc += 1;
                if (cc >= CANVAS_PATH_CHUNK) {
                  ctx.stroke();
                  ctx.beginPath();
                  cc = 0;
                }
              }
              if (cc > 0) ctx.stroke();
            }
          }

          // Chunked compound L/U-shape wing valley seams (visible in LOD 2 & LOD 3)
          {
            let seamStarted = false;
            let smCount = 0;
            for (let k = 0; k < indices.length; k += 1) {
              const idx = indices[k];
              if (buildings[idx].polygon.length < 5) continue;
              const sm = getBuildingFacets(preparedBuildings, idx, useJitter).seams;
              if (!sm || sm.length === 0) continue;
              if (!seamStarted) {
                ctx.strokeStyle =
                  isUnderworld || theme.id === 'dark-tactical'
                    ? 'rgba(18, 16, 26, 0.42)'
                    : 'rgba(84, 58, 36, 0.34)';
                ctx.globalAlpha = lod.hairlineAlpha;
                ctx.lineWidth = Math.max(0.03, ridgeW * 0.78);
                ctx.beginPath();
                seamStarted = true;
              }
              for (let s = 0; s < sm.length; s += 1) {
                ctx.moveTo(sm[s][0][0], sm[s][0][1]);
                ctx.lineTo(sm[s][1][0], sm[s][1][1]);
              }
              smCount += 1;
              if (smCount >= CANVAS_PATH_CHUNK) {
                ctx.stroke();
                ctx.beginPath();
                smCount = 0;
              }
            }
            if (seamStarted) {
              if (smCount > 0) ctx.stroke();
              ctx.globalAlpha = 1;
            }
          }

          // Chunked ultra-fine warm sepia ink hairlines (73x faster in Blink Canvas2D!)
          const targetCssPx = showFullStreetCraft
            ? tierNum === 3
              ? 0.82
              : tierNum === 2
                ? 0.7
                : 0.6
            : tierNum === 3
              ? 0.56
              : tierNum === 2
                ? 0.46
                : 0.38;
          const outlineW = clampVal(targetCssPx / viewportScale, 0.028, 0.38);
          ctx.lineWidth = outlineW;
          ctx.globalAlpha = showFullStreetCraft ? 0.82 : 0.68 * lod.hairlineAlpha;
          for (const [strokeColor, group] of strokeGroups.entries()) {
            ctx.strokeStyle = strokeColor;
            ctx.beginPath();
            let oc = 0;
            for (let k = 0; k < group.length; k += 1) {
              tracePoly(ctx, polyAt(group[k]));
              oc += 1;
              if (oc >= CANVAS_PATH_CHUNK) {
                ctx.stroke();
                ctx.beginPath();
                oc = 0;
              }
            }
            if (oc > 0) ctx.stroke();
          }
          ctx.globalAlpha = 1;

          // LOD 3 (`zoom >= 3.20`): vaulted subterranean stone recess on B1, OR sunlit NW eave highlight + doorway ticks on surface!
          if (showFullStreetCraft && isUnderworld && indices.length <= 2800) {
            ctx.strokeStyle = palette.buildingRidge;
            ctx.lineWidth = Math.max(0.025, outlineW * 0.72);
            ctx.beginPath();
            let vc = 0;
            for (let k = 0; k < indices.length; k += 1) {
              const ring = polyAt(indices[k]);
              if (ring.length < 3) continue;
              const [rcx, rcy] = computePolygonCentroid(ring);
              tracePoly(ctx, scalePolygonAboutCenter(ring, rcx, rcy, 0.78));
              vc += 1;
              if (vc >= CANVAS_PATH_CHUNK) {
                ctx.stroke();
                ctx.beginPath();
                vc = 0;
              }
            }
            if (vc > 0) ctx.stroke();
          } else if (showFullStreetCraft && indices.length <= 2800) {
            const rimInset = outlineW * 1.2;
            ctx.strokeStyle =
              isUnderworld || theme.id === 'dark-tactical'
                ? 'rgba(226, 232, 240, 0.24)'
                : 'rgba(255, 248, 228, 0.48)';
            ctx.lineWidth = Math.max(0.022, outlineW * 0.68);
            ctx.beginPath();
            let ec = 0;
            for (let k = 0; k < indices.length; k += 1) {
              const ring = polyAt(indices[k]);
              const rn = ring.length;
              if (rn < 3) continue;
              let area2 = 0;
              for (let v = 0; v < rn; v += 1) {
                const pa = ring[v];
                const pb = ring[(v + 1) % rn];
                area2 += pa[0] * pb[1] - pb[0] * pa[1];
              }
              const outSign = area2 >= 0 ? 1 : -1;
              for (let v = 0; v < rn; v += 1) {
                const pa = ring[v];
                const pb = ring[(v + 1) % rn];
                const ex = pb[0] - pa[0];
                const ey = pb[1] - pa[1];
                const eLen = Math.hypot(ex, ey);
                if (eLen < 1.2) continue;
                const onx = (ey / eLen) * outSign;
                const ony = (-ex / eLen) * outSign;
                if (-(onx + ony) * Math.SQRT1_2 < 0.5) continue;
                ctx.moveTo(pa[0] - onx * rimInset, pa[1] - ony * rimInset);
                ctx.lineTo(pb[0] - onx * rimInset, pb[1] - ony * rimInset);
              }
              ec += 1;
              if (ec >= CANVAS_PATH_CHUNK) {
                ctx.stroke();
                ctx.beginPath();
                ec = 0;
              }
            }
            if (ec > 0) ctx.stroke();

            // Crisp architectural doorway / stoop entrance ticks on street-level houses
            ctx.strokeStyle =
              isUnderworld || theme.id === 'dark-tactical'
                ? 'rgba(220, 196, 146, 0.55)'
                : 'rgba(72, 50, 32, 0.62)';
            ctx.lineWidth = Math.max(0.03, outlineW * 1.15);
            ctx.beginPath();
            let dc = 0;
            for (let k = 0; k < indices.length; k += 1) {
              const door = getBuildingDoorway(preparedBuildings, indices[k], useJitter);
              if (!door) continue;
              ctx.moveTo(door[0][0], door[0][1]);
              ctx.lineTo(door[1][0], door[1][1]);
              dc += 1;
              if (dc >= CANVAS_PATH_CHUNK) {
                ctx.stroke();
                ctx.beginPath();
                dc = 0;
              }
            }
            if (dc > 0) ctx.stroke();
          }
        }
      }
    }
    ctx.restore();
  }

  // 6c. Restrained warm market stall awnings (`marketStalls`)
  if (layout.marketStalls && layout.marketStalls.length > 0) {
    drawMarketStallsCanvas(
      ctx,
      layout.marketStalls,
      palette,
      theme,
      scaleComp,
      options.clipBounds,
      viewportScale,
    );
  }

  // 6d. Layered botanical park / avenue / grove tree clusters (`trees`)
  if (hasExplicitTrees && layout.trees) {
    drawTreesCanvas(
      ctx,
      layout.trees,
      palette,
      scaleComp,
      options.clipBounds,
      unitScale,
      viewportScale,
    );
  }

  // 7. 16-Category RPG Composite Landmarks Architecture (Courtyards -> 2.5D Wings -> 2.5D Main Halls)
  const landmarks = layout.landmarks ?? [];
  if (landmarks.length > 0) {
    const orderedLandmarks = [...landmarks].sort(
      (a, b) => landmarkSizeOrder(a.size) - landmarkSizeOrder(b.size) || a.id.localeCompare(b.id),
    );
    const lmStrokeScale =
      viewportScale >= 1.5
        ? clampVal(1 / Math.pow(viewportScale, 0.58), 0.2, 1)
        : Math.min(1, Math.max(0.58, unitScale) * scaleComp);
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    for (let i = 0; i < orderedLandmarks.length; i += 1) {
      const lm = orderedLandmarks[i];
      const colors = resolveLandmarkColors(lm, palette, theme);
      const [shX, shY] = landmarkShadowOffset(lm.size, unitScale);
      const wingShades = deriveLandmarkPitchedShades(colors.wingRoof, theme.id, isUnderworld);
      const mainShades = deriveLandmarkPitchedShades(colors.roof, theme.id, isUnderworld);

      // Underworld warm brazier pool beneath each landmark
      if (isUnderworld) {
        const [lx, ly] = resolveLandmarkCenter(lm);
        const glowR = (lm.size === 'monumental' ? 68 : lm.size === 'large' ? 52 : 38) * Math.max(0.55, unitScale);
        const glow = ctx.createRadialGradient(lx, ly, 4 * unitScale, lx, ly, glowR);
        glow.addColorStop(0, palette.torchGlow);
        glow.addColorStop(1, 'rgba(0, 0, 0, 0)');
        ctx.fillStyle = glow;
        ctx.beginPath();
        ctx.arc(lx, ly, glowR, 0, Math.PI * 2);
        ctx.fill();
      }

      // 7a. Paved courtyard & compound enclosure wall
      if (lm.courtyard && lm.courtyard.length >= 3) {
        ctx.beginPath();
        tracePoly(ctx, lm.courtyard);
        ctx.fillStyle = colors.courtyard;
        ctx.fill('nonzero');

        if (lm.category === 'black_market') {
          ctx.setLineDash([4 * lmStrokeScale, 3 * lmStrokeScale]);
        }
        ctx.strokeStyle =
          lm.size === 'monumental' || lm.category === 'palace' || lm.category === 'black_market'
            ? colors.accent
            : palette.landmarkCourtyardStroke;
        ctx.lineWidth = Math.max(
          0.3,
          (lm.size === 'monumental' ? 1.85 : 1.35) * lmStrokeScale,
        );
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // 7b. Flanking wings & annex towers (`wings`) with 2.5D two-facet pitched roofs
      if (lm.wings && lm.wings.length > 0) {
        for (let wi = 0; wi < lm.wings.length; wi += 1) {
          const wing = lm.wings[wi];
          if (wing.length < 3) continue;
          const wingFacets = computePitchedRoofFacets(wing);

          ctx.beginPath();
          tracePolyOffset(ctx, wing, shX * 0.72, shY * 0.72);
          ctx.fillStyle = palette.buildingShadow;
          ctx.fill('nonzero');

          ctx.beginPath();
          tracePoly(ctx, wing);
          ctx.fillStyle = wingShades.lit;
          ctx.fill('nonzero');

          if (wingFacets.shadedPoly && wingFacets.shadedPoly.length >= 3) {
            ctx.beginPath();
            tracePoly(ctx, wingFacets.shadedPoly);
            ctx.fillStyle = wingShades.shaded;
            ctx.fill('nonzero');
          }

          if (wingFacets.ridge) {
            ctx.strokeStyle = wingShades.crest;
            ctx.lineWidth = Math.max(0.24, 0.92 * lmStrokeScale);
            ctx.beginPath();
            ctx.moveTo(wingFacets.ridge[0][0], wingFacets.ridge[0][1]);
            ctx.lineTo(wingFacets.ridge[1][0], wingFacets.ridge[1][1]);
            ctx.stroke();
          }

          ctx.beginPath();
          tracePoly(ctx, wing);
          ctx.strokeStyle = palette.buildingStroke;
          ctx.lineWidth = Math.max(0.28, 1.15 * lmStrokeScale);
          ctx.stroke();
        }
      }

      // 7c. Articulated Multi-Wing 2.5D Pitched-Roof Copperplate Landmark Compound (ZERO flat box stickers!)
      if (lm.footprint.length >= 3) {
        drawArticulatedLandmarkCanvas(
          ctx,
          lm,
          colors,
          mainShades,
          wingShades,
          palette,
          theme,
          shX,
          shY,
          lmStrokeScale,
        );
      }
    }

    ctx.restore();
  }

  // 8. Multi-ring stone fortifications (`walls` outer -> inner -> palace, with graceful `wall` fallback)
  if (wallRings.length > 0) {
    for (let wi = 0; wi < wallRings.length; wi += 1) {
      const ring = wallRings[wi];
      const role = resolveWallRingRole(ring, wi, wallRings.length);
      drawWallRingCanvas(ctx, ring, role, palette, scaleComp, unitScale);
    }
  }

  // 8b. Dedicated elevated monumental bridges / viaducts / grand avenues pass (above river, roofs & walls!)
  if (layout.streets.length > 0) {
    drawMonumentalStreetsCanvas(ctx, layout.streets, p11, theme, labelScaleComp, unitScale);
  }

  // 9. Global Zero-Overlap Typography Solver (Landmarks + Vertical Links + District Labels + Streets)
  //    Cached per layout & rounded scaleComp so panning and LOD 1 zooming skip greedy solving in O(1)!
  let overrideKey = '';
  if (options.landmarkNameOverrides && options.landmarkNameOverrides.size > 0) {
    const partsKey: string[] = [];
    options.landmarkNameOverrides.forEach((val, key) => {
      partsKey.push(`${key}=${val}`);
    });
    partsKey.sort();
    overrideKey = partsKey.join(';');
  }
  const labelCacheKey =
    `${Math.round(w)}|${Math.round(h)}|${Math.round(labelScaleComp * 200)}|` +
    `${layout.streets.length}|${layout.blocks.length}|${landmarks.length}|` +
    `${layout.districtLabels?.length ?? 0}|${layout.verticalLinks?.length ?? 0}|${overrideKey}`;
  let cachedLabels = preparedLabelWeakCache.get(layout);
  if (!cachedLabels || cachedLabels.key !== labelCacheKey) {
    const solved = solveMegacityLabels(layout, {
      sceneWidth: w,
      sceneHeight: h,
      scaleComp: labelScaleComp,
      nameOverrides: options.landmarkNameOverrides,
    });
    const solvedStreets =
      layout.streets.length > 0
        ? computeStreetLabelPlacements(
            layout.streets,
            solved.obstacleBoxes,
            solved.landmarkCenters,
            labelScaleComp,
            solved.obstacleField,
          )
        : [];
    cachedLabels = {
      key: labelCacheKey,
      labelSolution: solved,
      streetLabels: solvedStreets,
    };
    preparedLabelWeakCache.set(layout, cachedLabels);
  }
  const { labelSolution, streetLabels } = cachedLabels;

  // 9a. Subtle low-saturation Chinese district labels (below landmark badges & titles, guaranteed non-overlapping)
  if (labelSolution.districts.length > 0) {
    drawDistrictLabelsCanvas(ctx, labelSolution.districts, palette, theme, labelScaleComp);
  }

  // 9b. Classical serif landmark titles with wide ultra-soft parchment halo
  //     (ZERO engineering leader lines, ZERO clunky rectangular callout boxes!)
  if (landmarks.length > 0) {
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const labelFontFamily =
      theme.id === 'modern-atlas'
        ? theme.typography.sansFamily
        : CLASSICAL_SERIF_FONT;

    for (let i = 0; i < labelSolution.landmarks.length; i += 1) {
      const item = labelSolution.landmarks[i];
      ctx.font = `${item.fontWeight} ${item.fontSize}px ${labelFontFamily}`;
      // Soft outer wide parchment aura + inner halo so ink typography floats effortlessly over dense city fabric
      ctx.strokeStyle = palette.landmarkLabelHalo;
      ctx.globalAlpha = 0.62;
      ctx.lineWidth = Math.max(1.1, 5.6 * labelScaleComp);
      ctx.strokeText(item.displayName, item.anchor[0], item.anchor[1]);
      ctx.globalAlpha = 0.96;
      ctx.lineWidth = Math.max(0.7, 3.6 * labelScaleComp);
      ctx.strokeText(item.displayName, item.anchor[0], item.anchor[1]);
      ctx.globalAlpha = 1;
      ctx.fillStyle = palette.landmarkLabelFill;
      ctx.fillText(item.displayName, item.anchor[0], item.anchor[1]);
    }

    ctx.restore();
  }

  // 10. Vertical Connectivity Facilities (`stairway` / `elevator` / `ramp` / `portal`)
  if (labelSolution.verticalLinks.length > 0) {
    for (let i = 0; i < labelSolution.verticalLinks.length; i += 1) {
      drawVerticalLinkCanvas(
        ctx,
        labelSolution.verticalLinks[i],
        palette,
        theme,
        labelScaleComp,
      );
    }
  }

  // 11. Upright Tangent-Aligned Curved Street Names (`street.name`, `isLandmarkStreet`)
  if (streetLabels.length > 0) {
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    const streetFamily =
      theme.id === 'modern-atlas'
        ? theme.typography.sansFamily
        : CLASSICAL_SERIF_FONT;

    for (let i = 0; i < streetLabels.length; i += 1) {
      const sl = streetLabels[i];
      ctx.save();
      ctx.translate(sl.position[0], sl.position[1]);
      ctx.rotate(sl.angleRad);
      ctx.font = `${sl.isLandmarkStreet ? 'italic 600' : 'italic 500'} ${sl.fontSize}px ${streetFamily}`;
      const baseAlpha = sl.isLandmarkStreet ? 0.96 : 0.86;
      ctx.strokeStyle = palette.streetLabelHalo;
      ctx.globalAlpha = 0.58;
      ctx.lineWidth = Math.max(0.85, 4.6 * labelScaleComp);
      ctx.strokeText(sl.name, 0, 0);
      ctx.globalAlpha = baseAlpha;
      ctx.lineWidth = Math.max(0.5, 3.0 * labelScaleComp);
      ctx.strokeText(sl.name, 0, 0);
      ctx.fillStyle = palette.streetLabelFill;
      ctx.fillText(sl.name, 0, 0);
      ctx.restore();
    }

    ctx.restore();
  }
}

/* -------------------------------------------------------------------------- */
/* Multi-Tier City Onion-Skin Wireframe / Ghost Perspective Renderer          */
/* -------------------------------------------------------------------------- */

export interface RenderStreetLayoutOnionSkinOptions {
  /** Translucent overlay opacity in `[0, 0.6]` (default `0.3`). */
  opacity?: number;
  scaleComp?: number;
  isDarkSubstrate?: boolean;
}

/**
 * Renders a lower/adjacent city floor (`StreetLayoutScene`) in crisp ghosted
 * blueprint wireframe style so users editing `2F` / `3F` / `B1` with Onion Skin
 * enabled immediately see exact alignment of lower city walls, arterial avenues,
 * landmarks, and vertical stairways/elevators.
 */
export function drawStreetLayoutBoundaryAnchors(
  ctx: CanvasRenderingContext2D,
  anchors: readonly BoundaryAnchor[],
  layout: StreetLayoutScene,
  sceneWidth: number,
  sceneHeight: number,
  theme: ThemeTokens,
  viewportScale = 1,
): void {
  if (!anchors.length) return;
  const safeScale = Math.max(0.35, Number.isFinite(viewportScale) ? viewportScale : 1);
  const inv = 1 / Math.pow(safeScale, 0.55);
  const fontSize = Math.max(9.2, Math.min(12.2, 10.6 * inv));

  const isDark = theme.isDark || isUnderworldStreetLayout(layout);
  const pillBg = isDark ? 'rgba(20, 26, 38, 0.9)' : 'rgba(244, 234, 210, 0.93)';
  const pillBorder = isDark ? '#c8a566' : '#6c5035';
  const textFill = isDark ? '#f2e5c6' : '#2f1e10';
  const family = theme.id === 'modern-atlas' ? theme.typography.sansFamily : CLASSICAL_SERIF_FONT;

  ctx.save();
  ctx.font = `600 ${fontSize}px ${family}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  const plaques = solveStreetLayoutBoundaryAnchorPlaques(
    anchors,
    layout,
    sceneWidth,
    sceneHeight,
    {
      invScale: inv,
      measureTextWidth: (label) => ctx.measureText(label).width,
    },
  );

  // Clear floating top toolbar + atlas breadcrumb strip at default fit zoom (~85–95%)
  // without mutating underlying doc anchor geometry or invading the central city fabric.
  const minVisualTopY0 = Math.min(
    sceneHeight * 0.22,
    Math.max(118, 118 / Math.min(1, safeScale)),
  );
  const adjustedPlaques = plaques.map((p) => {
    if (p.y0 < minVisualTopY0) {
      const dy = minVisualTopY0 - p.y0;
      return { ...p, y0: minVisualTopY0, cy: p.cy + dy };
    }
    return p;
  });
  const plaqueGap = 4 * inv;
  for (let i = 0; i < adjustedPlaques.length; i += 1) {
    let cur = adjustedPlaques[i];
    for (let j = 0; j < i; j += 1) {
      const prev = adjustedPlaques[j];
      const overlapX = cur.x0 < prev.x0 + prev.pillW + plaqueGap && cur.x0 + cur.pillW + plaqueGap > prev.x0;
      const overlapY = cur.y0 < prev.y0 + prev.pillH + plaqueGap && cur.y0 + cur.pillH + plaqueGap > prev.y0;
      if (overlapX && overlapY) {
        const nextY0 = Math.min(sceneHeight - cur.pillH - 8 * inv, prev.y0 + prev.pillH + plaqueGap);
        const dy = nextY0 - cur.y0;
        cur = { ...cur, y0: nextY0, cy: cur.cy + dy };
        adjustedPlaques[i] = cur;
      }
    }
  }

  for (let i = 0; i < adjustedPlaques.length; i += 1) {
    const p = adjustedPlaques[i];

    // Delicate parchment plaque with sepia border (never modern plastic pill!)
    ctx.fillStyle = pillBg;
    ctx.strokeStyle = pillBorder;
    ctx.lineWidth = Math.max(0.75, 1.15 * inv);
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') {
      ctx.roundRect(p.x0, p.y0, p.pillW, p.pillH, 4 * inv);
    } else {
      ctx.rect(p.x0, p.y0, p.pillW, p.pillH);
    }
    ctx.fill();
    ctx.stroke();

    // Inner hairline copperplate rule
    ctx.strokeStyle = pillBorder;
    ctx.globalAlpha = 0.32;
    ctx.lineWidth = Math.max(0.35, 0.55 * inv);
    ctx.strokeRect(
      p.x0 + 2.2 * inv,
      p.y0 + 2.2 * inv,
      p.pillW - 4.4 * inv,
      p.pillH - 4.4 * inv,
    );
    ctx.globalAlpha = 1;

    ctx.fillStyle = textFill;
    ctx.fillText(p.text, p.cx, p.cy + 0.3 * inv);
  }

  ctx.restore();
}

export function renderStreetLayoutOnionSkinToContext(
  ctx: CanvasRenderingContext2D,
  refLayout: StreetLayoutScene,
  theme: ThemeTokens,
  options: RenderStreetLayoutOnionSkinOptions = {},
): void {
  const opacity = clampVal(
    Number.isFinite(options.opacity) ? options.opacity! : 0.3,
    0,
    0.6,
  );
  if (opacity <= 0.005) return;

  const scaleComp = options.scaleComp ?? 1;
  const isDark = options.isDarkSubstrate ?? theme.isDark;
  const ghostWall = isDark ? '#93c5fd' : '#1e3a8a';
  const ghostStreet = isDark ? '#e2e8f0' : '#334155';
  const ghostLandmark = isDark ? '#fcd34d' : '#92400e';
  const ghostLink = isDark ? '#38bdf8' : '#0284c7';

  ctx.save();
  ctx.globalAlpha = opacity;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // 1. Lower-tier wall ring(s) OR terrace outline
  const refWalls = resolveStreetWallRings(refLayout);
  if (refWalls.length > 0) {
    ctx.strokeStyle = ghostWall;
    ctx.lineWidth = Math.max(2.2, 3.0 * scaleComp);
    ctx.setLineDash([9 * scaleComp, 5 * scaleComp]);
    for (let wi = 0; wi < refWalls.length; wi += 1) {
      const wRing = refWalls[wi];
      ctx.beginPath();
      tracePoly(ctx, wRing.outerRing);
      ctx.stroke();
    }
    ctx.setLineDash([]);

    for (let wi = 0; wi < refWalls.length; wi += 1) {
      const gates = refWalls[wi].gates;
      for (let g = 0; g < gates.length; g += 1) {
        const gp = gates[g].position;
        ctx.beginPath();
        ctx.arc(gp[0], gp[1], 5.5 * scaleComp, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
  } else if (
    refLayout.tierMeta?.terraceOuterRing &&
    refLayout.tierMeta.terraceOuterRing.length >= 3
  ) {
    ctx.strokeStyle = ghostWall;
    ctx.lineWidth = Math.max(2.2, 3.0 * scaleComp);
    ctx.setLineDash([9 * scaleComp, 5 * scaleComp]);
    ctx.beginPath();
    tracePoly(ctx, refLayout.tierMeta.terraceOuterRing);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // 2. Lower-tier water contours
  if (refLayout.waterFeatures.length > 0) {
    ctx.strokeStyle = ghostLink;
    ctx.lineWidth = Math.max(1.0, 1.3 * scaleComp);
    ctx.setLineDash([4 * scaleComp, 4 * scaleComp]);
    for (let i = 0; i < refLayout.waterFeatures.length; i += 1) {
      const poly = refLayout.waterFeatures[i].polygon;
      if (poly.length < 3) continue;
      ctx.beginPath();
      tracePoly(ctx, poly);
      ctx.stroke();
    }
    ctx.setLineDash([]);
  }

  // 3. Lower-tier arterial / primary / rail streets
  if (refLayout.streets.length > 0) {
    ctx.strokeStyle = ghostStreet;
    ctx.setLineDash([6 * scaleComp, 4 * scaleComp]);
    for (let i = 0; i < refLayout.streets.length; i += 1) {
      const seg = refLayout.streets[i];
      if (seg.points.length < 2) continue;
      if (seg.kind === 'alley' || seg.kind === 'passage') continue;
      const smoothed = smoothRoutePolyline(seg.points, 2);
      ctx.lineWidth = Math.max(
        1.1,
        (seg.kind === 'arterial' || seg.kind === 'rail' ? 2.4 : 1.5) * scaleComp,
      );
      ctx.beginPath();
      traceLine(ctx, smoothed);
      ctx.stroke();
    }
    ctx.setLineDash([]);
  }

  // 4. Lower-tier landmark footprints & courtyards (ghosted silhouettes + faint titles)
  const landmarks = refLayout.landmarks ?? [];
  if (landmarks.length > 0) {
    ctx.font = `600 ${Math.max(9, 10 * scaleComp)}px ${theme.typography.sansFamily}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let i = 0; i < landmarks.length; i += 1) {
      const lm = landmarks[i];
      if (lm.courtyard && lm.courtyard.length >= 3) {
        ctx.strokeStyle = ghostLandmark;
        ctx.lineWidth = Math.max(0.9, 1.1 * scaleComp);
        ctx.setLineDash([3 * scaleComp, 3 * scaleComp]);
        ctx.beginPath();
        tracePoly(ctx, lm.courtyard);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      if (lm.footprint.length >= 3) {
        ctx.strokeStyle = ghostLandmark;
        ctx.lineWidth = Math.max(1.4, 1.8 * scaleComp);
        ctx.beginPath();
        tracePoly(ctx, lm.footprint);
        ctx.stroke();
      }
      const [cx, cy] = resolveLandmarkCenter(lm);
      if (lm.name.trim()) {
        ctx.fillStyle = ghostLandmark;
        ctx.fillText(lm.name, cx, cy);
      }
    }
  }

  // 5. Lower-tier vertical links highlighted with crisp alignment reticles
  const verticalLinks = refLayout.verticalLinks ?? [];
  if (verticalLinks.length > 0) {
    ctx.strokeStyle = ghostLink;
    ctx.fillStyle = ghostLink;
    ctx.lineWidth = Math.max(1.6, 2.0 * scaleComp);
    for (let i = 0; i < verticalLinks.length; i += 1) {
      const [vx, vy] = verticalLinks[i].position;
      const r = 12 * scaleComp;
      ctx.setLineDash([3.5 * scaleComp, 2.5 * scaleComp]);
      ctx.beginPath();
      ctx.arc(vx, vy, r, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);

      // Precision alignment crosshairs
      ctx.beginPath();
      ctx.moveTo(vx - r * 1.35, vy);
      ctx.lineTo(vx - r * 0.45, vy);
      ctx.moveTo(vx + r * 0.45, vy);
      ctx.lineTo(vx + r * 1.35, vy);
      ctx.moveTo(vx, vy - r * 1.35);
      ctx.lineTo(vx, vy - r * 0.45);
      ctx.moveTo(vx, vy + r * 0.45);
      ctx.lineTo(vx, vy + r * 1.35);
      ctx.stroke();
    }
  }

  ctx.restore();
}

/* -------------------------------------------------------------------------- */
/* 100% Headless True-Vector SVG Builder (`<g id="layer-street-layout">`)     */
/* -------------------------------------------------------------------------- */

function polyPathSvg(ring: readonly Vec2[], fmt: (n: number) => string): string {
  if (ring.length < 3) return '';
  let d = `M${fmt(ring[0][0])},${fmt(ring[0][1])}`;
  for (let i = 1; i < ring.length; i += 1) {
    d += `L${fmt(ring[i][0])},${fmt(ring[i][1])}`;
  }
  return `${d}Z`;
}

function polyPathOffsetSvg(
  ring: readonly Vec2[],
  ox: number,
  oy: number,
  fmt: (n: number) => string,
): string {
  if (ring.length < 3) return '';
  let d = `M${fmt(ring[0][0] + ox)},${fmt(ring[0][1] + oy)}`;
  for (let i = 1; i < ring.length; i += 1) {
    d += `L${fmt(ring[i][0] + ox)},${fmt(ring[i][1] + oy)}`;
  }
  return `${d}Z`;
}

function polyPointsSvg(
  ring: readonly Vec2[],
  fmt: (n: number) => string,
  ox = 0,
  oy = 0,
): string {
  if (ring.length < 3) return '';
  return ring.map((p) => `${fmt(p[0] + ox)},${fmt(p[1] + oy)}`).join(' ');
}

function linePathSvg(pts: readonly Vec2[], fmt: (n: number) => string): string {
  if (pts.length < 2) return '';
  let d = `M${fmt(pts[0][0])},${fmt(pts[0][1])}`;
  for (let i = 1; i < pts.length; i += 1) {
    d += `L${fmt(pts[i][0])},${fmt(pts[i][1])}`;
  }
  return d;
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function sanitizeSvgId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_');
  return /^[a-zA-Z_]/.test(cleaned) ? cleaned : `id_${cleaned}`;
}

function buildArticulatedLandmarkSvg(
  lm: RenderedCityLandmark,
  colors: LandmarkVisualStyle,
  mainShades: PitchedRoofShadingColors,
  wingShades: PitchedRoofShadingColors,
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
  shX: number,
  shY: number,
  fmt: (n: number) => string,
): string {
  const plan = buildArticulatedLandmarkPlan(lm, colors, palette, theme);
  const isDark = palette.isUnderworld || theme.isDark;
  const bStroke = safeColor(isDark ? colors.accent : palette.buildingStroke, '#5c4530');
  const yStroke = safeColor(palette.landmarkCourtyardStroke, '#7a6247');
  const fineHatch = isDark ? 'rgba(218,198,152,0.22)' : 'rgba(78,56,36,0.22)';
  const shadowFill = safeColor(palette.buildingShadow, 'rgba(64,48,34,0.14)');
  const baseSw = lm.size === 'monumental' ? 1.15 : lm.size === 'large' ? 0.95 : 0.8;
  const out: string[] = [];

  // 1. Subtle recessed stone precinct plinth
  if (plan.plinthPoly && plan.plinthPoly.length >= 3) {
    out.push(
      `<polygon data-landmark-part="plinth" points="${polyPointsSvg(plan.plinthPoly, fmt)}" fill="${safeColor(colors.courtyard, '#eae0c9')}" stroke="${yStroke}" stroke-opacity="0.42" stroke-width="0.6" stroke-linejoin="round"/>`,
    );
  }

  // 2. Open recessed cloister courtyards & muted sage parterre gardens
  for (const g of plan.gardens) {
    if (g.poly.length < 3) continue;
    const gFill = safeColor(
      g.kind === 'garden'
        ? palette.treeCanopyLight
        : g.kind === 'water'
          ? palette.waterFill
          : palette.landmarkCourtyardFill,
      '#e8dec5',
    );
    const gStroke = g.dashed ? safeColor(colors.accent, '#8a6f4b') : yStroke;
    const dashAttr = g.dashed ? ' stroke-dasharray="3 2.4"' : '';
    const tagAttr = g.planTag ? ` data-lm-plan="${escapeXmlAttr(g.planTag)}"` : '';
    out.push(
      `<polygon${tagAttr} points="${polyPointsSvg(g.poly, fmt)}" fill="${gFill}" stroke="${gStroke}" stroke-width="0.68" stroke-linejoin="round"${dashAttr}/>`,
    );
    if (g.crossPaths && g.crossPaths.length > 0) {
      const cpD = g.crossPaths
        .map((p) => `M${fmt(p[0][0])},${fmt(p[0][1])}L${fmt(p[1][0])},${fmt(p[1][1])}`)
        .join('');
      out.push(
        `<path d="${cpD}" fill="none" stroke="${safeColor(palette.landmarkCourtyardFill, '#e8dec5')}" stroke-width="0.6" stroke-linecap="round"/>`,
      );
    }
  }

  // 3. Restrained copperplate market stall awnings
  for (const aw of plan.awnings) {
    out.push(
      `<polygon points="${polyPointsSvg(aw.poly, fmt)}" fill="${safeColor(aw.fill, '#c79a7c')}" stroke="${bStroke}" stroke-width="0.5" stroke-linejoin="round"/>`,
      `<polygon points="${polyPointsSvg(aw.stripePoly, fmt)}" fill="#fffaf0" fill-opacity="0.76"/>`,
    );
  }

  // 4. Articulated 2.5D pitched-roof architectural wing volumes (strictly L >= 0.35 on light themes!)
  const domeShades = deriveLandmarkPitchedShades(
    isDark ? '#5a5364' : '#d8cab0',
    theme.id,
    palette.isUnderworld,
  );
  for (const vol of plan.volumes) {
    if (vol.poly.length < 3) continue;
    const shades =
      vol.tone === 'main' ? mainShades : vol.tone === 'dome' ? domeShades : wingShades;
    const facets = computePitchedRoofFacets(vol.poly, vol.ridgeAngle);
    const vSh = vol.isPrimary ? 0.85 : 0.68;
    const partAttr = vol.isPrimary ? ' data-landmark-part="footprint"' : ' data-landmark-part="wing"';
    const tagAttr = vol.planTag ? ` data-lm-plan="${escapeXmlAttr(vol.planTag)}"` : '';
    const sw = fmt(vol.isPrimary ? baseSw : baseSw * 0.85);

    out.push(
      `<polygon data-landmark-shadow="true" points="${polyPointsSvg(vol.poly, fmt, shX * vSh, shY * vSh)}" fill="${shadowFill}"/>`,
      `<polygon${partAttr}${tagAttr} points="${polyPointsSvg(vol.poly, fmt)}" fill="${safeColor(shades.lit, '#baa184')}" stroke="${bStroke}" stroke-width="${sw}" stroke-linejoin="round"/>`,
    );
    if (!vol.isOctagon && facets.shadedPoly && facets.shadedPoly.length >= 3) {
      out.push(
        `<polygon points="${polyPointsSvg(facets.shadedPoly, fmt)}" fill="${safeColor(shades.shaded, '#a68d70')}"/>`,
      );
    }
    if (!vol.isOctagon && facets.ridge && facets.shadedPoly) {
      const hatchSegs = computeRoofTileHatchSegments(facets.ridge, facets.shadedPoly, vol.poly, {
        minRidgeLen: 3.0,
        stepSpacing: 3.8,
        maxSteps: 7,
        maxHatchLen: 3.4,
        ridgeLenFraction: 0.24,
      });
      if (hatchSegs.length > 0) {
        let hD = '';
        for (let s = 0; s < hatchSegs.length; s += 1) {
          hD += `M${fmt(hatchSegs[s][0][0])},${fmt(hatchSegs[s][0][1])}L${fmt(hatchSegs[s][1][0])},${fmt(hatchSegs[s][1][1])}`;
        }
        out.push(`<path d="${hD}" fill="none" stroke="${fineHatch}" stroke-width="0.42" stroke-linecap="round"/>`);
      }
    }
    if (!vol.isOctagon && facets.hipLines && facets.hipLines.length > 0) {
      const hipD = facets.hipLines
        .map((h) => `M${fmt(h[0][0])},${fmt(h[0][1])}L${fmt(h[1][0])},${fmt(h[1][1])}`)
        .join('');
      out.push(`<path d="${hipD}" fill="none" stroke="${fineHatch}" stroke-width="0.48" stroke-linecap="round"/>`);
    }
    if (!vol.isOctagon && facets.ridge) {
      out.push(
        `<line x1="${fmt(facets.ridge[0][0])}" y1="${fmt(facets.ridge[0][1])}" x2="${fmt(facets.ridge[1][0])}" y2="${fmt(facets.ridge[1][1])}" stroke="${safeColor(shades.crest, 'rgba(248,236,206,0.52)')}" stroke-width="0.85" stroke-linecap="round"/>`,
      );
    }
    if (vol.ribs && vol.ribs.length > 0) {
      const rD = vol.ribs
        .map((r) => `M${fmt(r[0][0])},${fmt(r[0][1])}L${fmt(r[1][0])},${fmt(r[1][1])}`)
        .join('');
      out.push(`<path d="${rD}" fill="none" stroke="${bStroke}" stroke-opacity="0.65" stroke-width="0.48" stroke-linecap="round"/>`);
    }
  }

  // 5. Engraved architectural accent lines
  for (const ln of plan.lines) {
    const opAttr = ln.opacity !== undefined && ln.opacity < 1 ? ` stroke-opacity="${fmt(ln.opacity)}"` : '';
    out.push(
      `<line x1="${fmt(ln.a[0])}" y1="${fmt(ln.a[1])}" x2="${fmt(ln.b[0])}" y2="${fmt(ln.b[1])}" stroke="${safeColor(ln.color, bStroke)}"${opAttr} stroke-width="${fmt(ln.weight)}" stroke-linecap="round"/>`,
    );
  }

  // 6. Ribbed cupolas, crossing spires, corner turrets, colonnade capitals & fountains
  for (const c of plan.circles) {
    const cFill = safeColor(c.fill, '#ddd0b4');
    const cStroke = safeColor(c.stroke, bStroke);
    out.push(
      `<circle cx="${fmt(c.pos[0])}" cy="${fmt(c.pos[1])}" r="${fmt(c.r)}" fill="${cFill}" stroke="${cStroke}" stroke-width="${fmt(c.strokeWeight)}"/>`,
    );
    if (c.ribs && c.ribs > 0) {
      let rD = '';
      for (let rib = 0; rib < c.ribs; rib += 1) {
        const th = (rib * Math.PI) / c.ribs;
        rD += `M${fmt(c.pos[0] + Math.cos(th) * c.r)},${fmt(c.pos[1] + Math.sin(th) * c.r)}L${fmt(c.pos[0] - Math.cos(th) * c.r)},${fmt(c.pos[1] - Math.sin(th) * c.r)}`;
      }
      out.push(`<path d="${rD}" fill="none" stroke="${cStroke}" stroke-width="0.44"/>`);
    }
    if (c.innerRingFill) {
      out.push(
        `<circle cx="${fmt(c.pos[0])}" cy="${fmt(c.pos[1])}" r="${fmt(Math.max(0.6, c.r * 0.42))}" fill="${safeColor(c.innerRingFill, '#ebe1ca')}" stroke="${cStroke}" stroke-width="${fmt(c.strokeWeight * 0.8)}"/>`,
      );
    }
    if (c.cross) {
      const cr = Math.max(0.8, c.r * 0.56);
      out.push(
        `<path d="M${fmt(c.pos[0] - cr)},${fmt(c.pos[1])}L${fmt(c.pos[0] + cr)},${fmt(c.pos[1])}M${fmt(c.pos[0])},${fmt(c.pos[1] - cr)}L${fmt(c.pos[0])},${fmt(c.pos[1] + cr)}" fill="none" stroke="${cStroke}" stroke-width="0.78" stroke-linecap="round"/>`,
      );
    }
  }

  return out.join('');
}

export interface BuildStreetLayoutSvgOptions {
  landmarkNameOverrides?: ReadonlyMap<string, string>;
  sceneWidth?: number;
  sceneHeight?: number;
  /** Optional zoom level (`1.0` default macro overview; `>= 1.25` LOD 2; `>= 3.20` LOD 3). */
  lodZoom?: number;
}

/**
 * Builds the pure-vector SVG inner content for `<g id="layer-street-layout">`.
 * Emits tiered terrace cliffs, organic farms, gate suburbs, moats (`nonzero`), water +
 * sailboats, urban blocks, multi-hierarchy streets, bridges, 2.5D two-facet pitched-roof
 * buildings, market stalls, layered trees, multi-ring fortifications (`walls`), 16-category
 * composite landmarks (`<polygon>` + 2.5D roof shading + micro-badges + leader lines +
 * zero-overlap `<text>`), district labels, vertical connectivity facilities, and upright
 * tangent-rotated street names `<text>`.
 * Strictly zero `<image>`, zero `<script>`, zero `on*=`, always `nonzero` fill rule.
 */
export function buildStreetLayoutSvg(
  layout: StreetLayoutScene,
  theme: ThemeTokens,
  fmt: (n: number) => string,
  options: BuildStreetLayoutSvgOptions = {},
): string {
  const palette = getStreetLayoutPalette(theme, layout);
  const unitScale = resolveLayoutUnitScale(layout);
  const lod = resolveStreetZoomLod(options.lodZoom ?? 1);
  const parts: string[] = [];
  const wallRings = resolveStreetWallRings(layout);
  const suburbZones = layout.suburbZones ?? [];
  const hasExplicitTrees = Array.isArray(layout.trees) && layout.trees.length > 0;
  const p11 = resolvePhase11SurfacePalette(theme, palette.isUnderworld);

  // 0. Underworld Subterranean Cavern OR Stepped Citadel Terrace Cliff Escarpment (`tierMeta`)
  if (palette.isUnderworld && layout.tierMeta) {
    const uwItems: string[] = [];
    if (
      layout.tierMeta.terraceOuterRing &&
      layout.tierMeta.terraceOuterRing.length >= 3
    ) {
      const cavernD = polyPathSvg(
        normalizeClosedRing(layout.tierMeta.terraceOuterRing),
        fmt,
      );
      if (cavernD) {
        uwItems.push(
          `<path id="street-cavern-chamber" d="${cavernD}" fill="${safeColor(palette.ground, '#1b1722')}" stroke="${safeColor(palette.terraceRimHighlight, '#f5c27a')}" stroke-opacity="0.35" stroke-width="2.2" stroke-linejoin="round"/>`,
        );
      }
    }
    for (const lm of layout.landmarks ?? []) {
      const [lx, ly] = resolveLandmarkCenter(lm);
      const glowR = lm.size === 'monumental' ? 62 : 42;
      uwItems.push(
        `<circle cx="${fmt(lx)}" cy="${fmt(ly)}" r="${fmt(glowR)}" fill="${safeColor(palette.torchGlow, 'rgba(251,176,64,0.2)')}"/>`,
      );
    }
    parts.push(
      `<g id="street-underworld" data-tier-id="${escapeXmlAttr(layout.tierMeta.layerId)}" data-tier-z="${layout.tierMeta.zIndex}">${uwItems.join('')}</g>`,
    );
  } else if (isUpperTieredCitadel(layout) && layout.tierMeta?.terraceOuterRing) {
    const tm = layout.tierMeta;
    const terraceRing = normalizeClosedRing(tm.terraceOuterRing ?? []);
    const terraceItems: string[] = [];

    if (tm.lowerTierShadowRing && tm.lowerTierShadowRing.length >= 3) {
      const lowerD = polyPathSvg(normalizeClosedRing(tm.lowerTierShadowRing), fmt);
      if (lowerD) {
        terraceItems.push(
          `<path id="street-lower-tier-shadow" d="${lowerD}" fill="${safeColor(palette.terraceLowerShadowFill, 'rgba(122,102,72,0.2)')}" stroke="${safeColor(palette.terraceLowerShadowStroke, 'rgba(98,76,48,0.38)')}" stroke-width="1.8" stroke-dasharray="8 6" stroke-linejoin="round"/>`,
        );
      }
    }

    if (terraceRing.length >= 3) {
      const cliffWidth = clampVal(11 + Math.max(0, tm.zIndex) * 2.5, 11, 18);
      const cliffToeRing = expandRingOutward(terraceRing, cliffWidth);
      const cliffShadowColor = safeColor(palette.terraceCliffShadow, 'rgba(56,38,18,0.34)');
      terraceItems.push(
        `<path d="${polyPathOffsetSvg(cliffToeRing, 14, 17, fmt)}" fill="${cliffShadowColor}" fill-opacity="0.18"/>`,
        `<path d="${polyPathOffsetSvg(cliffToeRing, 7, 9, fmt)}" fill="${cliffShadowColor}" fill-opacity="0.28"/>`,
      );

      const toeD = polyPathSvg(cliffToeRing, fmt);
      terraceItems.push(
        `<path id="street-terrace-plinth" d="${toeD}" fill="${safeColor(palette.terraceSlopeFill, '#cbbba0')}" stroke="${safeColor(palette.terraceRimShadow, '#543c24')}" stroke-width="1.35" stroke-linejoin="round"/>`,
      );

      const hachures = computeTerraceCliffHachures(terraceRing, cliffToeRing, 15);
      if (hachures.length > 0) {
        let hachD = '';
        for (let i = 0; i < hachures.length; i += 1) {
          hachD += `M${fmt(hachures[i].p0[0])},${fmt(hachures[i].p0[1])}L${fmt(hachures[i].p1[0])},${fmt(hachures[i].p1[1])}`;
        }
        terraceItems.push(
          `<path d="${hachD}" fill="none" stroke="${safeColor(palette.terraceSlopeHachure, 'rgba(84,60,34,0.42)')}" stroke-width="1.2" stroke-linecap="round"/>`,
        );
      }

      const terraceD = polyPathSvg(terraceRing, fmt);
      terraceItems.push(
        `<path id="street-terrace-surface" d="${terraceD}" fill="${safeColor(palette.ground, '#efe5cc')}" stroke="${safeColor(palette.terraceRimShadow, '#543c24')}" stroke-width="2.8" stroke-linejoin="round"/>`,
        `<path d="${terraceD}" fill="none" stroke="${safeColor(palette.terraceRimHighlight, '#fbf4e3')}" stroke-opacity="0.72" stroke-width="1.2" stroke-linejoin="round"/>`,
      );
    }

    if (terraceItems.length > 0) {
      parts.push(
        `<g id="street-terrace" data-tier-id="${escapeXmlAttr(tm.layerId)}" data-tier-z="${tm.zIndex}">${terraceItems.join('')}</g>`,
      );
    }
  }

  // 0b. Subtle city micro-terrain contour lines drawn underneath farm parcels, blocks & roads
  if (layout.microContours && layout.microContours.length > 0) {
    const strokeScale = Math.max(0.55, unitScale);
    const minorW = fmt(Math.max(0.32, 0.72 * strokeScale));
    const indexW = fmt(Math.max(0.52, 1.12 * strokeScale));
    let minorD = '';
    let indexD = '';
    for (let i = 0; i < layout.microContours.length; i += 1) {
      const lvl = layout.microContours[i];
      for (let p = 0; p < lvl.polylines.length; p += 1) {
        const d = linePathSvg(lvl.polylines[p], fmt);
        if (!d) continue;
        if (lvl.isIndex) indexD += d;
        else minorD += d;
      }
    }
    const mcItems: string[] = [];
    if (minorD) {
      mcItems.push(
        `<path data-micro-contour="minor" d="${minorD}" fill="none" stroke="${safeColor(palette.microContourMinor, 'rgba(134,106,70,0.22)')}" stroke-width="${minorW}" stroke-linecap="round" stroke-linejoin="round"/>`,
      );
    }
    if (indexD) {
      mcItems.push(
        `<path data-micro-contour="index" d="${indexD}" fill="none" stroke="${safeColor(palette.microContourIndex, 'rgba(112,84,50,0.34)')}" stroke-width="${indexW}" stroke-linecap="round" stroke-linejoin="round"/>`,
      );
    }
    if (mcItems.length > 0) {
      parts.push(`<g id="street-micro-contours">${mcItems.join('')}</g>`);
    }
  }

  // 1. Organic watercolor farms (`kind === 'farm'`) with delicate boundary-aligned furrows
  const farmBlocks = layout.blocks.filter((b) => b.kind === 'farm');
  if (farmBlocks.length > 0) {
    const farmItems: string[] = [];
    const farmBorderW = fmt(Math.max(0.5, 0.78 * unitScale));
    const farmFurrowW = fmt(Math.max(0.42, 0.65 * unitScale));
    const farmAmp = clampVal(0.45 * unitScale, 0.18, 0.55);
    for (let i = 0; i < farmBlocks.length; i += 1) {
      const blk = farmBlocks[i];
      const farmRing = jitterClosedRing(blk.polygon, `farm_${blk.id}`, farmAmp, 22);
      const polyD = polyPathSvg(farmRing, fmt);
      if (!polyD) continue;
      const fill = safeColor(
        palette.farmFills[deterministicHash(blk.id) % palette.farmFills.length],
        '#dfd4b3',
      );
      farmItems.push(
        `<path d="${polyD}" fill="none" stroke="${fill}" stroke-opacity="0.1" stroke-width="${fmt(Math.max(6, 18 * unitScale))}" stroke-linejoin="round"/>`,
        `<path d="${polyD}" fill="none" stroke="${fill}" stroke-opacity="0.16" stroke-width="${fmt(Math.max(3, 9 * unitScale))}" stroke-linejoin="round"/>`,
        `<path d="${polyD}" fill="${fill}" stroke="none"/>`,
        `<path d="${polyD}" fill="none" stroke="${safeColor(palette.treeCanopyDark, '#5b7042')}" stroke-opacity="0.28" stroke-width="${fmt(Math.max(1.0, 1.8 * unitScale))}" stroke-linejoin="round"/>`,
        `<path d="${polyD}" fill="none" stroke="${safeColor(palette.farmBorder, 'rgba(92,74,48,0.38)')}" stroke-width="${farmBorderW}" stroke-linejoin="round"/>`,
      );
      const furrows = computeFarmFurrows(blk.polygon, Math.max(6.2, 8.8 * Math.max(0.7, unitScale)));
      if (furrows.length > 0) {
        let fD = '';
        for (let f = 0; f < furrows.length; f += 1) {
          const [p0, p1] = furrows[f];
          const ctrl = computeFarmFurrowControl(p0, p1, i, f, unitScale);
          fD += `M${fmt(p0[0])},${fmt(p0[1])}Q${fmt(ctrl[0])},${fmt(ctrl[1])} ${fmt(p1[0])},${fmt(p1[1])}`;
        }
        farmItems.push(
          `<path d="${fD}" fill="none" stroke="${safeColor(palette.farmFurrow, 'rgba(96,78,50,0.24)')}" stroke-width="${farmFurrowW}" stroke-linecap="round"/>`,
        );
      }
      const orchardTrees = computeFarmOrchardTrees(blk.polygon, blk.id, unitScale);
      if (orchardTrees.length > 0) {
        const tMid = safeColor(palette.treeCanopyMid, 'rgba(134,152,114,0.72)');
        const tLight = safeColor(palette.treeCanopyLight, 'rgba(166,180,142,0.62)');
        const tStroke = safeColor(palette.treeStroke, 'rgba(78,94,64,0.4)');
        const shColor = safeColor(palette.treeShadow, 'rgba(64,50,34,0.16)');
        for (const ot of orchardTrees) {
          farmItems.push(
            `<circle cx="${fmt(ot.pos[0] + ot.r * 0.34)}" cy="${fmt(ot.pos[1] + ot.r * 0.38)}" r="${fmt(ot.r * 0.92)}" fill="${shColor}"/>` +
              `<circle cx="${fmt(ot.pos[0])}" cy="${fmt(ot.pos[1])}" r="${fmt(ot.r * 1.06)}" fill="${tMid}" stroke="${tStroke}" stroke-opacity="0.28" stroke-width="${fmt(Math.max(0.18, 0.38 * unitScale))}"/>` +
              `<circle cx="${fmt(ot.pos[0] - ot.r * 0.24)}" cy="${fmt(ot.pos[1] - ot.r * 0.24)}" r="${fmt(ot.r * 0.5)}" fill="${tLight}"/>`,
          );
        }
      }
      const hedges = computeFarmHedgerowDots(blk.polygon, blk.id, unitScale);
      if (hedges.length > 0) {
        const hFill = safeColor(palette.treeCanopyDark, 'rgba(110,128,92,0.56)');
        const dots = hedges
          .map((hd) => `<circle cx="${fmt(hd.pos[0])}" cy="${fmt(hd.pos[1])}" r="${fmt(hd.r)}"/>`)
          .join('');
        farmItems.push(`<g fill="${hFill}" fill-opacity="0.44">${dots}</g>`);
      }
    }
    if (farmItems.length > 0) {
      parts.push(`<g id="street-farms">${farmItems.join('')}</g>`);
    }
  }

  // 1b. Gate suburbs (`suburbZones`) ground pads outside outer wall
  if (suburbZones.length > 0) {
    const subItems: string[] = [];
    const subFill = safeColor(palette.suburbFill, 'rgba(232,221,194,0.84)');
    const subStroke = safeColor(palette.suburbStroke, 'rgba(118,92,58,0.32)');
    for (let i = 0; i < suburbZones.length; i += 1) {
      const subD = polyPathSvg(suburbZones[i].polygon, fmt);
      if (!subD) continue;
      subItems.push(
        `<path id="street-suburb-${sanitizeSvgId(suburbZones[i].id)}" d="${subD}" fill="${subFill}" stroke="${subStroke}" stroke-width="0.85" stroke-linejoin="round"/>`,
      );
    }
    if (subItems.length > 0) {
      parts.push(`<g id="street-suburbs">${subItems.join('')}</g>`);
    }
  }

  // 2. Urban functional district blocks — emitted BEFORE moats & waterFeatures
  //    so through-rivers, moats, and split river-island canals flow continuously without opaque block clipping.
  const urbanBlocks = layout.blocks.filter((b) => b.kind !== 'farm');
  if (urbanBlocks.length > 0) {
    const blockItems: string[] = [];
    const plinthItems: string[] = [];
    for (let i = 0; i < urbanBlocks.length; i += 1) {
      const blk = urbanBlocks[i];
      if (isCitadelPlinthBlock(blk)) {
        const plinthSvg = buildCitadelPlinthBlockSvg(blk, palette, theme, unitScale, fmt);
        if (plinthSvg) plinthItems.push(plinthSvg);
        continue;
      }
      const polyD = polyPathSvg(blk.polygon, fmt);
      if (!polyD) continue;
      if (isSoftVillageYardBlock(blk, layout)) {
        const softFill = safeColor(
          blendHexColors(resolveZoneBlockFill(blk, palette, theme), palette.ground, 0.72),
          '#e2d7be',
        );
        blockItems.push(
          `<path id="street-block-${sanitizeSvgId(blk.id)}" data-block-kind="${escapeXmlAttr(blk.kind)}" d="${polyD}" fill="${softFill}" fill-opacity="0.3" stroke="none" stroke-linejoin="round"/>`,
        );
        continue;
      }
      const fill = safeColor(resolveZoneBlockFill(blk, palette, theme), '#e6d9be');
      const zoneAttr = blk.zoneArchetype ? ` data-zone-archetype="${escapeXmlAttr(blk.zoneArchetype)}"` : '';
      const blkStrokeAttr =
        !lod.isMacroOverview || theme.id === 'tracing-overlay' || blk.kind === 'plaza' || blk.kind === 'park'
          ? ` stroke="${safeColor(palette.blockStroke, 'rgba(112,88,58,0.18)')}" stroke-width="${fmt(Math.max(0.2, 0.55 * unitScale))}"`
          : ' stroke="none"';
      blockItems.push(
        `<path id="street-block-${sanitizeSvgId(blk.id)}" data-block-kind="${escapeXmlAttr(blk.kind)}"${zoneAttr} d="${polyD}" fill="${fill}"${blkStrokeAttr} stroke-linejoin="round"/>`,
      );
      if (blk.kind === 'park' && !hasExplicitTrees) {
        const dots = computeParkTreeDots(blk.polygon, blk.id);
        for (let d = 0; d < dots.length; d += 1) {
          blockItems.push(
            `<circle cx="${fmt(dots[d][0])}" cy="${fmt(dots[d][1])}" r="4.2" fill="${safeColor(palette.parkTreeFill, 'rgba(134,152,114,0.72)')}"/>`,
          );
        }
      }

      if (blk.courtyard && blk.courtyard.length >= 3) {
        const cyD = polyPathSvg(blk.courtyard, fmt);
        if (cyD) {
          const isGarden = Boolean(blk.hasCourtyardGarden) || blk.zoneArchetype === 'noble_wealthy';
          blockItems.push(
            `<path data-block-courtyard="${isGarden ? 'garden' : 'stone'}" d="${cyD}" fill="${safeColor(isGarden ? p11.gardenFill : p11.stoneFill, '#cfd8b6')}" fill-rule="nonzero" stroke="${safeColor(isGarden ? p11.gardenStroke : p11.stoneStroke, 'rgba(90,110,72,0.28)')}" stroke-width="${fmt(Math.max(0.22, 0.65 * unitScale))}" stroke-linejoin="round"/>`,
          );
          if (isGarden) {
            const [gcx, gcy] = computePolygonCentroid(blk.courtyard);
            const [gMinX, gMinY, gMaxX, gMaxY] = computePolygonBounds(blk.courtyard);
            const gW = gMaxX - gMinX;
            const gH = gMaxY - gMinY;
            if (gW >= 12 * unitScale && gH >= 12 * unitScale) {
              const gh = deterministicHash(blk.id);
              const shrubCount = 2 + (gh % 3);
              const baseSr = Math.max(1.1, Math.min(3.4, Math.min(gW, gH) * 0.11));
              const shrubFill = safeColor(p11.shrubFill, 'rgba(134,152,114,0.72)');
              let shrubSvg = '';
              for (let si = 0; si < shrubCount; si += 1) {
                const ang = ((gh % 360) * Math.PI) / 180 + si * 2.15 + ((gh >> (si * 3)) & 7) * 0.14;
                const dist = Math.min(gW, gH) * (0.14 + (((gh >> (si * 4 + 2)) & 7) / 7) * 0.12);
                const sr = baseSr * (0.78 + (((gh >> (si * 2 + 5)) & 3) / 3) * 0.45);
                shrubSvg += `<circle cx="${fmt(gcx + Math.cos(ang) * dist)}" cy="${fmt(gcy + Math.sin(ang) * dist)}" r="${fmt(sr)}" fill="${shrubFill}"/>`;
              }
              blockItems.push(
                `<path d="M${fmt(gcx - gW * 0.28)},${fmt(gcy)}L${fmt(gcx + gW * 0.28)},${fmt(gcy)}M${fmt(gcx)},${fmt(gcy - gH * 0.28)}L${fmt(gcx)},${fmt(gcy + gH * 0.28)}" fill="none" stroke="${safeColor(p11.gardenPath, 'rgba(243,235,214,0.82)')}" stroke-width="${fmt(Math.max(0.38, 1.15 * unitScale))}"/>`,
                shrubSvg,
              );
            }
          }
        }
      }
    }
    if (blockItems.length > 0 || plinthItems.length > 0) {
      parts.push(`<g id="street-blocks">${blockItems.join('')}${plinthItems.join('')}</g>`);
    }
  }

  // 3. Fortification moats (strictly `fill-rule="nonzero"`, single C-ribbon OR CW outer + CCW inner hole!) + copperplate water hatching
  const moatItems: string[] = [];
  const moatDefs: string[] = [];
  for (let wi = 0; wi < wallRings.length; wi += 1) {
    const moat = resolveMoatRings(wallRings[wi], unitScale);
    if (!moat) continue;
    const wobbleAmp = clampVal(0.45 * unitScale, 0.2, 0.55);
    const outerJ = orientRingForNonZero(jitterClosedRing(moat.outer, `moat_o_${wallRings[wi].outerRing.length}`, wobbleAmp, 16), true);
    const outerD = polyPathSvg(outerJ, fmt);
    if (!outerD) continue;
    const innerJ = moat.inner
      ? orientRingForNonZero(jitterClosedRing(moat.inner, `moat_i_${wallRings[wi].outerRing.length}`, wobbleAmp, 16), false)
      : null;
    const innerD = innerJ ? polyPathSvg(innerJ, fmt) : '';
    if (moat.inner && !innerD) continue;
    const combinedD = innerD ? `${outerD}${innerD}` : outerD;
    const clipId = `wms-clip-moat-${wi}`;
    moatDefs.push(`<clipPath id="${clipId}"><path d="${combinedD}" clip-rule="nonzero"/></clipPath>`);
    const mStroke = safeColor(palette.moatStroke, '#3c555e');
    const mShimmer = safeColor(palette.moatShimmer, 'rgba(42,66,76,0.36)');
    moatItems.push(
      `<path d="${outerD}" fill="none" stroke="${safeColor(palette.moatShallow, '#a4bec3')}" stroke-opacity="0.45" stroke-width="${fmt(Math.max(1.4, 4.2 * unitScale))}" stroke-linejoin="round"/>`,
      `<path d="${combinedD}" fill="${safeColor(palette.moatFill, '#88a6ae')}" fill-rule="nonzero"/>`,
      `<g clip-path="url(#${clipId})">` +
        `<path d="${combinedD}" fill="none" stroke="${mStroke}" stroke-opacity="0.22" stroke-width="${fmt(Math.max(2.6, 8.2 * unitScale))}" stroke-linejoin="round"/>` +
        `<path d="${combinedD}" fill="none" stroke="${mShimmer}" stroke-opacity="0.54" stroke-width="${fmt(Math.max(0.32, 0.85 * unitScale))}" stroke-dasharray="${fmt(Math.max(4, 11 * unitScale))} ${fmt(Math.max(2.8, 5.5 * unitScale))}" stroke-linecap="round"/>` +
        `<path d="${combinedD}" fill="none" stroke="${mShimmer}" stroke-opacity="0.34" stroke-width="${fmt(Math.max(0.35, 6.2 * unitScale))}" stroke-dasharray="${fmt(Math.max(4, 15 * unitScale))} ${fmt(Math.max(2.8, 8.5 * unitScale))}" stroke-linecap="round"/>` +
        `</g>`,
      `<path d="${combinedD}" fill="none" stroke="${mStroke}" stroke-width="${fmt(Math.max(0.45, 1.3 * unitScale))}" stroke-linejoin="round"/>`,
    );
  }
  if (moatItems.length > 0) {
    const defsStr = moatDefs.length > 0 ? `<defs>${moatDefs.join('')}</defs>` : '';
    parts.push(`<g id="street-moats">${defsStr}${moatItems.join('')}</g>`);
  }

  // 3b. Unified Water Features (zero cross-canal seams!) + LOD 3 stone quay kerbs + sandbars + piers + sailboats
  if (layout.waterFeatures.length > 0) {
    const waterItems: string[] = [];
    const bankWobbleAmp = clampVal(0.48 * unitScale, 0.2, 0.62);
    const clipDefs: string[] = [];
    const wPolys = layout.waterFeatures.map((wf) =>
      wf.polygon.length >= 3 ? jitterClosedRing(wf.polygon, `wf_${wf.id}`, bankWobbleAmp, 20) : [],
    );
    const landShorelines = extractWaterLandShorelines(wPolys);
    const polyDs = wPolys.map((p) => (p.length >= 3 ? polyPathSvg(p, fmt) : ''));
    const shoreDs = landShorelines.map((lines) =>
      lines.map((l) => linePathSvg(l, fmt)).filter(Boolean).join(''),
    );
    const allWaterPolyD = polyDs.filter(Boolean).join('');
    const allShoreD = shoreDs.filter(Boolean).join('');
    const unifiedClipId = 'wms-clip-wf-unified';
    if (allWaterPolyD) {
      clipDefs.push(`<clipPath id="${unifiedClipId}"><path d="${allWaterPolyD}" clip-rule="nonzero"/></clipPath>`);
    }

    // Pass 1: Embankments & LOD 3 stepped stone quay kerbs strictly along true land shorelines
    for (let i = 0; i < layout.waterFeatures.length; i += 1) {
      const wf = layout.waterFeatures[i];
      const sD = shoreDs[i];
      if (!sD) continue;
      if (wf.kind === 'river' || wf.kind === 'canal') {
        waterItems.push(
          `<path d="${sD}" fill="none" stroke="${safeColor(p11.embankmentShadow, 'rgba(64,48,32,0.16)')}" stroke-width="${fmt(Math.max(2.0, 6.2 * unitScale))}" stroke-linejoin="round"/>`,
          `<path d="${sD}" fill="none" stroke="${safeColor(p11.embankmentStone, '#d4c8b0')}" stroke-width="${fmt(Math.max(1.6, 4.8 * unitScale))}" stroke-linejoin="round"/>`,
        );
      }
      if (lod.isStreetLevel && (wf.kind === 'river' || wf.kind === 'canal' || wf.kind === 'harbor')) {
        const qDetails = computeQuayMasonryDetails(landShorelines[i], wPolys[i], unitScale);
        const rimColor = safeColor(p11.embankmentRim, '#7c684e');
        const kerbW = fmt(Math.max(0.18, 0.42 * unitScale));
        const edgeD = qDetails.copingOuterEdges.map((l) => linePathSvg(l, fmt)).filter(Boolean).join('');
        const jointD = qDetails.copingJoints
          .map((tk) => `M${fmt(tk[0][0])},${fmt(tk[0][1])}L${fmt(tk[1][0])},${fmt(tk[1][1])}`)
          .join('');
        const bollardR = fmt(Math.max(0.32, Math.min(0.95, 1.35 * unitScale)));
        const bollardCircles = qDetails.bollards
          .map((bp) => `<circle cx="${fmt(bp[0])}" cy="${fmt(bp[1])}" r="${bollardR}"/>`)
          .join('');
        if (edgeD || jointD || bollardCircles) {
          waterItems.push(
            `<g data-quay-masonry="true">` +
              (edgeD ? `<path d="${edgeD}" fill="none" stroke="${rimColor}" stroke-opacity="0.72" stroke-width="${kerbW}" stroke-linejoin="round"/>` : '') +
              (jointD ? `<path d="${jointD}" fill="none" stroke="${rimColor}" stroke-opacity="0.62" stroke-width="${kerbW}" stroke-linecap="round"/>` : '') +
              (bollardCircles ? `<g fill="${safeColor(p11.embankmentStone, '#d4c8b0')}" stroke="${rimColor}" stroke-width="${kerbW}">${bollardCircles}</g>` : '') +
              `</g>`,
          );
        }
      }
    }

    // Pass 2: Seamless unified water base fill (retains per-feature ids for semantic selectors)
    const wfFill = safeColor(palette.waterFill, '#8ea8b5');
    const wfStroke = safeColor(palette.waterStroke, '#5c727d');
    const wfCurr = safeColor(palette.waterCurrent, 'rgba(66,88,98,0.28)');
    const wfShallow = safeColor(palette.waterShallow, '#9ab2bd');
    const wfMidWash = safeColor(palette.moatFill, '#8eaeb6');

    for (let i = 0; i < layout.waterFeatures.length; i += 1) {
      const wf = layout.waterFeatures[i];
      const polyD = polyDs[i];
      if (!polyD) continue;
      waterItems.push(
        `<path id="street-water-${sanitizeSvgId(wf.id)}" data-water-kind="${escapeXmlAttr(wf.kind)}" d="${polyD}" fill="${wfFill}" fill-rule="nonzero"/>`,
      );
    }

    // Pass 3: Clipped watercolor bank washes (ONLY on land shorelines!) + ripples + centerlines + sandbars
    if (allWaterPolyD) {
      const interiorParts: string[] = [
        `<path d="${allWaterPolyD}" fill="${wfShallow}" fill-opacity="0.38" fill-rule="nonzero"/>`,
      ];
      if (allShoreD) {
        interiorParts.push(
          `<path d="${allShoreD}" fill="none" stroke="${wfMidWash}" stroke-opacity="0.28" stroke-width="${fmt(Math.max(2.0, 26 * unitScale))}" stroke-linecap="round" stroke-linejoin="round"/>`,
          `<path d="${allShoreD}" fill="none" stroke="${wfStroke}" stroke-opacity="0.11" stroke-width="${fmt(Math.max(1.6, 24 * unitScale))}" stroke-linecap="round" stroke-linejoin="round"/>`,
          `<path d="${allShoreD}" fill="none" stroke="${wfStroke}" stroke-opacity="0.16" stroke-width="${fmt(Math.max(1.6, 13 * unitScale))}" stroke-linecap="round" stroke-linejoin="round"/>`,
          `<path d="${allShoreD}" fill="none" stroke="${wfStroke}" stroke-opacity="0.22" stroke-width="${fmt(Math.max(1.6, 5.5 * unitScale))}" stroke-linecap="round" stroke-linejoin="round"/>`,
          `<path d="${allShoreD}" fill="none" stroke="${wfCurr}" stroke-opacity="0.30" stroke-width="${fmt(Math.max(0.28, 0.72 * unitScale))}" stroke-dasharray="${fmt(Math.max(4, 18 * unitScale))} ${fmt(Math.max(3, 9 * unitScale))}" stroke-linejoin="round"/>`,
          `<path d="${allShoreD}" fill="none" stroke="${wfCurr}" stroke-opacity="0.20" stroke-width="${fmt(Math.max(0.36, 12.0 * unitScale))}" stroke-dasharray="${fmt(Math.max(4, 24 * unitScale))} ${fmt(Math.max(3, 14 * unitScale))}" stroke-linejoin="round"/>`,
        );
      }

      for (let i = 0; i < layout.waterFeatures.length; i += 1) {
        const wf = layout.waterFeatures[i];
        if (!polyDs[i]) continue;
        const ripples = computeWaterRippleSegments(wf, unitScale);
        const rippleD = ripples.map((rPts) => linePathSvg(rPts, fmt)).filter(Boolean).join('');
        if (rippleD) {
          interiorParts.push(
            `<path d="${rippleD}" fill="none" stroke="${wfCurr}" stroke-opacity="0.54" stroke-width="${fmt(Math.max(0.28, 0.68 * unitScale))}" stroke-linecap="round"/>`,
          );
        }
        if (wf.centerline && wf.centerline.length >= 2) {
          const cD = linePathSvg(
            jitterPolyline(wf.centerline, `wf_cl_${wf.id}`, 0.45 * unitScale, 18),
            fmt,
          );
          if (cD) {
            interiorParts.push(
              `<path d="${cD}" fill="none" stroke="${wfCurr}" stroke-opacity="0.46" stroke-width="${fmt(Math.max(0.32, 0.85 * unitScale))}" stroke-dasharray="${fmt(Math.max(5, 14 * unitScale))} ${fmt(Math.max(4, 11 * unitScale))}" stroke-linecap="round"/>`,
            );
          }
        }
        if (Array.isArray(wf.sandbars) && wf.sandbars.length > 0) {
          const sandFill =
            palette.isUnderworld || theme.id === 'dark-tactical'
              ? '#3c4044'
              : theme.id === 'tracing-overlay'
                ? '#eae6dc'
                : theme.id === 'modern-atlas'
                  ? '#dad3c1'
                  : '#ddd0b2';
          const sandHalo =
            palette.isUnderworld || theme.id === 'dark-tactical'
              ? 'rgba(128,152,162,0.22)'
              : 'rgba(182,198,194,0.56)';
          const sandEdge =
            palette.isUnderworld || theme.id === 'dark-tactical'
              ? 'rgba(168,154,128,0.42)'
              : 'rgba(148,126,94,0.52)';
          const stippleColor =
            palette.isUnderworld || theme.id === 'dark-tactical'
              ? 'rgba(202,182,142,0.4)'
              : 'rgba(122,96,62,0.46)';

          for (let si = 0; si < wf.sandbars.length; si += 1) {
            const rawBar = wf.sandbars[si];
            if (!rawBar || rawBar.length < 3) continue;
            const barRing = jitterClosedRing(rawBar, `sb_${wf.id}_${si}`, 0.32 * unitScale, 14);
            const barD = polyPathSvg(barRing, fmt);
            if (!barD) continue;
            const stipples = computeSandbarStipples(rawBar, `${wf.id}_sb_${si}`, unitScale);
            const dots = stipples
              .map((stp) => `<circle cx="${fmt(stp.pos[0])}" cy="${fmt(stp.pos[1])}" r="${fmt(stp.r)}"/>`)
              .join('');
            interiorParts.push(
              `<g data-sandbar="true">` +
                `<path d="${barD}" fill="none" stroke="${sandHalo}" stroke-width="${fmt(Math.max(1.8, 5.2 * unitScale))}" stroke-linejoin="round"/>` +
                `<path d="${barD}" fill="${sandFill}" fill-rule="nonzero" stroke="${sandEdge}" stroke-width="${fmt(Math.max(0.32, 0.72 * unitScale))}" stroke-linejoin="round"/>` +
                (dots ? `<g fill="${stippleColor}">${dots}</g>` : '') +
                `</g>`,
            );
          }
        }
      }

      waterItems.push(`<g clip-path="url(#${unifiedClipId})">${interiorParts.join('')}</g>`);
      if (allShoreD) {
        waterItems.push(
          `<path d="${allShoreD}" fill="none" stroke="${wfStroke}" stroke-opacity="0.85" stroke-width="${fmt(Math.max(0.42, 1.05 * unitScale))}" stroke-linecap="round" stroke-linejoin="round"/>`,
        );
      }
    }

    // Pass 4: Wooden piers cleanly above unified water
    for (let i = 0; i < layout.waterFeatures.length; i += 1) {
      const wf = layout.waterFeatures[i];
      if (wf.piers && wf.piers.length > 0) {
        for (let p = 0; p < wf.piers.length; p += 1) {
          const pier = wf.piers[p];
          const pD = polyPathSvg(pier, fmt);
          if (!pD) continue;
          const shD = polyPathOffsetSvg(pier, 1.8 * unitScale, 2.2 * unitScale, fmt);
          waterItems.push(
            `<path d="${shD}" fill="${safeColor(palette.bridgeShadow, 'rgba(58,39,21,0.24)')}"/>`,
            `<path d="${pD}" fill="${safeColor(palette.pierFill, '#9e764d')}" stroke="${safeColor(palette.pierStroke, '#573b21')}" stroke-width="${fmt(Math.max(0.35, 1.05 * unitScale))}" stroke-linejoin="round"/>`,
          );
        }
      }
    }

    const dockedBoats = computeDockedSailboats(layout.waterFeatures, layout.metersPerUnit);
    if (dockedBoats.length > 0) {
      const hullFill = safeColor(palette.sailHull, '#7c512c');
      const hullStroke = safeColor(palette.sailHullStroke, '#422813');
      const sailFill = safeColor(palette.sailCanvas, '#fdf6e3');
      const sailStroke = safeColor(palette.sailCanvasStroke, '#6d5034');
      const wakeStroke = safeColor(palette.sailWake, 'rgba(252,246,232,0.55)');
      const boatParts: string[] = [];
      for (let bi = 0; bi < dockedBoats.length; bi += 1) {
        const b = dockedBoats[bi];
        const halfL = b.length * 0.5;
        const halfB = b.beam * 0.5;
        const deg = (b.angle * 180) / Math.PI;
        const hullD = `M${fmt(halfL)},0Q${fmt(halfL * 0.2)},${fmt(-halfB)} ${fmt(-halfL)},${fmt(-halfB * 0.72)}L${fmt(-halfL)},${fmt(halfB * 0.72)}Q${fmt(halfL * 0.2)},${fmt(halfB)} ${fmt(halfL)},0Z`;
        const sf = b.sailFlip;
        const sailSvg = b.hasSail
          ? `<path d="M${fmt(halfL * 0.38)},${fmt(-halfB * 0.1 * sf)}Q0,${fmt(halfB * 1.45 * sf)} ${fmt(-halfL * 0.52)},${fmt(halfB * 0.28 * sf)}L${fmt(halfL * 0.1)},${fmt(-halfB * 0.35 * sf)}Z" fill="${sailFill}" stroke="${sailStroke}" stroke-width="0.8" stroke-linejoin="round"/>`
          : '';
        boatParts.push(
          `<g transform="translate(${fmt(b.position[0])},${fmt(b.position[1])}) rotate(${fmt(deg)})">` +
            `<ellipse cx="0" cy="0" rx="${fmt(halfL + 1.8)}" ry="${fmt(halfB + 1.4)}" fill="none" stroke="${wakeStroke}" stroke-width="0.9"/>` +
            `<path d="${hullD}" fill="${hullFill}" stroke="${hullStroke}" stroke-width="0.85" stroke-linejoin="round"/>` +
            `${sailSvg}<circle cx="${fmt(halfL * 0.08)}" cy="0" r="1" fill="${hullStroke}"/></g>`,
        );
      }
      waterItems.push(`<g id="street-sailboats">${boatParts.join('')}</g>`);
    }

    if (waterItems.length > 0) {
      const defsStr = clipDefs.length > 0 ? `<defs>${clipDefs.join('')}</defs>` : '';
      parts.push(`<g id="street-water">${defsStr}${waterItems.join('')}</g>`);
    }
  }

  // 4. Flat ground-level 4-tier capillary streets (`dirt_path` -> `passage` -> `alley` -> `street` -> `arterial` -> `rail`)
  if (layout.streets.length > 0) {
    const streetItems: string[] = [];
    const preparedStreets = getPreparedStreetNetwork(layout, unitScale);
    const { dirtPaths, passages, alleys, streets, arterials, groundAvenues, rails } = preparedStreets;

    for (const seg of dirtPaths) {
      const smoothed = smoothRoutePolyline(seg.points, 3);
      const baseW = Math.max(1.0, seg.width);
      const d = linePathSvg(smoothed, fmt);
      streetItems.push(
        `<path d="${d}" fill="none" stroke="${safeColor(palette.dirtBed, '#d9c397')}" stroke-width="${fmt(baseW)}" stroke-linecap="round" stroke-linejoin="round"/>`,
      );
      const leftD = linePathSvg(offsetPolyline(smoothed, baseW * 0.48), fmt);
      const rightD = linePathSvg(offsetPolyline(smoothed, -baseW * 0.48), fmt);
      streetItems.push(
        `<path d="${leftD}${rightD}" fill="none" stroke="${safeColor(palette.dirtVerge, '#856740')}" stroke-width="${fmt(Math.max(0.35, 1.1 * unitScale))}" stroke-dasharray="${fmt(Math.max(1.8, 4.5 * unitScale))} ${fmt(Math.max(1.8, 4.5 * unitScale))}" stroke-linecap="round"/>`,
      );
    }

    const pushPreparedCasedTierSvg = (
      tier: PreparedCasedStreetTier,
      casing: string,
      fill: string,
      casingDelta: number,
      alpha = 1,
      kindAttr?: string,
      isPrimaryCorridor = false,
    ): void => {
      const count = tier.pts.length;
      if (count === 0 || alpha <= 0.005) return;
      const byWidth = new Map<number, { d: string; wSum: number; n: number }>();
      for (let i = 0; i < count; i += 1) {
        const d = linePathSvg(tier.pts[i], fmt);
        if (!d) continue;
        const wk = tier.widthKeys[i];
        const cur = byWidth.get(wk);
        if (cur) {
          cur.d += d;
          cur.wSum += tier.widths[i];
          cur.n += 1;
        } else {
          byWidth.set(wk, { d, wSum: tier.widths[i], n: 1 });
        }
      }
      const safeCasing = safeColor(casing, '#775a3c');
      const safeFill = safeColor(fill, '#f7efdd');
      const opAttr = alpha < 0.999 ? ` stroke-opacity="${fmt(alpha)}"` : '';
      const dataKind = kindAttr ? ` data-street-kind="${escapeXmlAttr(kindAttr)}"` : '';
      if (palette.isUnderworld && isPrimaryCorridor) {
        const glowCol = safeColor(palette.torchGlow, 'rgba(94,234,212,0.16)');
        const glowExtra = Math.max(4, 10 * unitScale);
        for (const bucket of byWidth.values()) {
          const avgW = bucket.wSum / bucket.n;
          streetItems.push(
            `<path${dataKind} d="${bucket.d}" fill="none" stroke="${glowCol}"${opAttr} stroke-width="${fmt(avgW + glowExtra)}" stroke-linecap="butt" stroke-linejoin="round"/>`,
          );
        }
      }
      for (const bucket of byWidth.values()) {
        const avgW = bucket.wSum / bucket.n;
        streetItems.push(
          `<path${dataKind} d="${bucket.d}" fill="none" stroke="${safeCasing}"${opAttr} stroke-width="${fmt(avgW + casingDelta)}" stroke-linecap="butt" stroke-linejoin="round"/>`,
        );
      }
      for (const bucket of byWidth.values()) {
        const avgW = bucket.wSum / bucket.n;
        streetItems.push(
          `<path${dataKind} d="${bucket.d}" fill="none" stroke="${safeFill}"${opAttr} stroke-width="${fmt(avgW)}" stroke-linecap="butt" stroke-linejoin="round"/>`,
        );
      }
    };

    const passageCasingW = lod.isStreetLevel
      ? Math.max(0.16, 0.78 * unitScale)
      : Math.max(0.14, 0.72 * unitScale);
    const alleyCasingW =
      lod.isMacroOverview && alleys.pts.length >= 120
        ? Math.max(0.2, 1.05 * unitScale)
        : Math.max(0.28, 1.45 * unitScale);

    // L4 pedestrian passages: strictly suppressed at LOD 1 (`< 1.25`) on surface cities,
    // kept visible on subterranean B1 underworld so carved tunnel networks read cleanly at overview!
    if ((!lod.isMacroOverview && lod.passageAlpha > 0.01) || (palette.isUnderworld && passages.pts.length > 0)) {
      pushPreparedCasedTierSvg(
        passages,
        palette.passageCasing,
        palette.passageFill,
        passageCasingW,
        lod.isMacroOverview ? 0.78 : lod.passageAlpha,
        'passage',
      );
    }
    pushPreparedCasedTierSvg(alleys, palette.alleyCasing, palette.alleyFill, alleyCasingW);
    pushPreparedCasedTierSvg(streets, palette.streetCasing, palette.streetFill, Math.max(0.42, 2.1 * unitScale), 1, undefined, true);
    pushPreparedCasedTierSvg(arterials, palette.arterialCasing, palette.arterialFill, Math.max(0.62, 2.9 * unitScale), 1, undefined, true);

    if (groundAvenues.pts.length > 0) {
      pushPreparedCasedTierSvg(
        groundAvenues,
        p11.monumentalParapet,
        p11.monumentalDeck,
        Math.max(0.75, 3.35 * unitScale),
      );
    }

    for (const seg of rails) {
      const smoothed = smoothRoutePolyline(seg.points, 4);
      const gauge = Math.max(1.4, Math.min(7.5, seg.width * 0.72));
      const cD = linePathSvg(smoothed, fmt);
      streetItems.push(
        `<path d="${cD}" fill="none" stroke="${safeColor(palette.railBallast, '#d9cbb3')}" stroke-width="${fmt(gauge + Math.max(1.2, 4.0 * unitScale))}" stroke-linecap="round" stroke-linejoin="round"/>`,
      );
      const tieSpacing = Math.max(2.4, gauge * 2.0);
      const tieHalf = gauge * 0.9;
      const ties = sampleRouteAlongArc(smoothed, tieSpacing, tieSpacing * 0.5);
      let tiesD = '';
      for (const t of ties) {
        tiesD += `M${fmt(t.point[0] - t.normal[0] * tieHalf)},${fmt(t.point[1] - t.normal[1] * tieHalf)}L${fmt(t.point[0] + t.normal[0] * tieHalf)},${fmt(t.point[1] + t.normal[1] * tieHalf)}`;
      }
      if (tiesD) {
        streetItems.push(
          `<path d="${tiesD}" fill="none" stroke="${safeColor(palette.railTieColor, '#5c3f28')}" stroke-width="${fmt(Math.max(0.32, 1.0 * unitScale))}" stroke-linecap="round"/>`,
        );
      }
      const leftD = linePathSvg(offsetPolyline(smoothed, gauge * 0.46), fmt);
      const rightD = linePathSvg(offsetPolyline(smoothed, -gauge * 0.46), fmt);
      streetItems.push(
        `<path d="${leftD}${rightD}" fill="none" stroke="${safeColor(palette.railColor, '#3a2617')}" stroke-width="${fmt(Math.max(0.36, 1.15 * unitScale))}" stroke-linecap="round" stroke-linejoin="round"/>`,
      );
    }

    if (streetItems.length > 0) {
      parts.push(`<g id="street-roads">${streetItems.join('')}</g>`);
    }
  }

  // 5. Bridges & moat gate causeways
  const bridgeItems: string[] = [];
  for (const wf of layout.waterFeatures) {
    if (!wf.bridges) continue;
    for (const br of wf.bridges) {
      const dims = computeBridgeDimensions(br, unitScale);
      const { halfLen, halfW, wingOut, wingDrop } = dims;
      const shX = Math.max(0.55, Math.min(2.0 * unitScale, halfW * 0.48));
      const shY = Math.max(0.65, Math.min(2.3 * unitScale, halfW * 0.56));
      const parapetW = Math.max(0.32, Math.min(halfW * 0.34, 1.35 * unitScale));
      const deg = (br.angle * 180) / Math.PI;
      const parapetColor = safeColor(palette.bridgeParapet, '#5a4028');
      const deckPts =
        `${fmt(-halfLen - wingOut)},${fmt(-halfW - wingDrop)} ` +
        `${fmt(-halfLen)},${fmt(-halfW)} ` +
        `${fmt(halfLen)},${fmt(-halfW)} ` +
        `${fmt(halfLen + wingOut)},${fmt(-halfW - wingDrop)} ` +
        `${fmt(halfLen + wingOut)},${fmt(halfW + wingDrop)} ` +
        `${fmt(halfLen)},${fmt(halfW)} ` +
        `${fmt(-halfLen)},${fmt(halfW)} ` +
        `${fmt(-halfLen - wingOut)},${fmt(halfW + wingDrop)}`;
      bridgeItems.push(
        `<g transform="translate(${fmt(br.position[0])},${fmt(br.position[1])}) rotate(${fmt(deg)})">` +
          `<rect x="${fmt(-halfLen + shX)}" y="${fmt(-halfW + shY)}" width="${fmt(halfLen * 2)}" height="${fmt(halfW * 2)}" fill="${safeColor(palette.bridgeShadow, 'rgba(58,39,21,0.24)')}"/>` +
          `<polygon points="${deckPts}" fill="${safeColor(palette.bridgeDeck, '#ded0b4')}"/>` +
          `<line x1="0" y1="${fmt(-halfW)}" x2="0" y2="${fmt(halfW)}" stroke="${parapetColor}" stroke-opacity="0.24" stroke-width="${fmt(Math.max(0.24, parapetW * 0.65))}"/>` +
          `<path d="M${fmt(-halfLen - wingOut)},${fmt(-halfW - wingDrop)}L${fmt(-halfLen)},${fmt(-halfW)}L${fmt(halfLen)},${fmt(-halfW)}L${fmt(halfLen + wingOut)},${fmt(-halfW - wingDrop)}M${fmt(-halfLen - wingOut)},${fmt(halfW + wingDrop)}L${fmt(-halfLen)},${fmt(halfW)}L${fmt(halfLen)},${fmt(halfW)}L${fmt(halfLen + wingOut)},${fmt(halfW + wingDrop)}" fill="none" stroke="${parapetColor}" stroke-width="${fmt(parapetW)}" stroke-linecap="round" stroke-linejoin="round"/>` +
          `</g>`,
      );
    }
  }
  for (const wall of wallRings) {
    if (!wall.hasMoat || !wall.gates.length) continue;
    const [wcx, wcy] = computePolygonCentroid(wall.outerRing);
    const thickness = Math.max(1.8 * unitScale + 1.1, wall.thickness || 7);
    const shX = 1.6 * unitScale;
    const shY = 2.0 * unitScale;
    for (const gate of wall.gates) {
      const [gx, gy] = gate.position;
      const span = computeMoatCausewaySpan(
        wall,
        gate,
        wcx,
        wcy,
        thickness,
        unitScale,
      );
      if (!span) continue;
      const { startX, endX, spanLen, halfW } = span;
      const deg = (gate.angle * 180) / Math.PI;
      bridgeItems.push(
        `<g data-moat-bridge="true" transform="translate(${fmt(gx)},${fmt(gy)}) rotate(${fmt(deg)})">` +
          `<rect x="${fmt(startX + shX)}" y="${fmt(-halfW + shY)}" width="${fmt(spanLen)}" height="${fmt(halfW * 2)}" fill="${safeColor(palette.bridgeShadow, 'rgba(58,39,21,0.24)')}"/>` +
          `<rect x="${fmt(startX)}" y="${fmt(-halfW)}" width="${fmt(spanLen)}" height="${fmt(halfW * 2)}" fill="${safeColor(palette.bridgeDeck, '#ded0b4')}"/>` +
          `<path d="M${fmt(startX)},${fmt(-halfW)}L${fmt(endX)},${fmt(-halfW)}M${fmt(startX)},${fmt(halfW)}L${fmt(endX)},${fmt(halfW)}" fill="none" stroke="${safeColor(palette.bridgeParapet, '#5a4028')}" stroke-width="${fmt(Math.max(0.4, 1.4 * unitScale))}" stroke-linecap="butt"/>` +
          `</g>`,
      );
    }
  }
  if (bridgeItems.length > 0) {
    parts.push(`<g id="street-bridges">${bridgeItems.join('')}</g>`);
  }

  // 6. 3-Tier LOD-Aware Buildings (Canvas <-> SVG visual parity, zero dark waffle at overview!)
  const preparedBuildings = getPreparedStreetBuildings(layout);
  if (preparedBuildings.buildings.length > 0) {
    const { buildings: allBuildings } = preparedBuildings;
    const themeCache = getLod1ThemeBuildingCache(preparedBuildings, palette, theme);
    const { colorTable, colorIdByBldg } = themeCache;
    const shadowParts: string[] = [];
    const contactShadowParts: string[] = [];
    const litByColor = new Map<string, string[]>();
    const shadedByColor = new Map<string, string[]>();
    const strokeByStyle = new Map<string, string[]>();
    const ridgeByColor = new Map<string, string[]>();
    const hipParts: string[] = [];
    const seamParts: string[] = [];
    const doorParts: string[] = [];
    const vaultBevelParts: string[] = [];
    const isTracingTheme = theme.id === 'tracing-overlay' && !palette.isUnderworld;

    const pushBucket = (map: Map<string, string[]>, key: string, seg: string): void => {
      if (!seg) return;
      const arr = map.get(key);
      if (arr) arr.push(seg);
      else map.set(key, [seg]);
    };

    for (let i = 0; i < allBuildings.length; i += 1) {
      const b = allBuildings[i];
      const tier = b.heightTier ?? 1;
      const poly = lod.isStreetLevel ? getBuildingJitteredPoly(preparedBuildings, i) : b.polygon;
      const [rawOx, rawOy] = resolveBuildingShadowOffset(b.heightTier, unitScale);
      const shScale = lod.isMacroOverview ? 0.72 : lod.isStreetLevel ? 1.04 : 0.8;
      const shSeg = polyPathOffsetSvg(poly, rawOx * shScale, rawOy * shScale, fmt);
      if (shSeg) shadowParts.push(shSeg);
      if (lod.isStreetLevel) {
        const csSeg = polyPathOffsetSvg(poly, rawOx * 0.36, rawOy * 0.4, fmt);
        if (csSeg) contactShadowParts.push(csSeg);
      }

      const bD = polyPathSvg(poly, fmt);
      const baseRoof = safeColor(colorTable[colorIdByBldg[i]], '#b38c6e');

      if (lod.isMacroOverview) {
        // LOD 1: silky borderless warm architectural massing on surface, crisp basalt stone walls on B1
        pushBucket(litByColor, baseRoof, bD);
        if (palette.isUnderworld) {
          pushBucket(
            strokeByStyle,
            `${safeColor(palette.buildingStroke, '#7a88a0')}|${fmt(Math.max(0.45, 0.72 * unitScale))}|0.72`,
            bD,
          );
        } else if (isTracingTheme) {
          pushBucket(strokeByStyle, `${safeColor(palette.buildingStroke, '#334155')}|0.22|0.22`, bD);
        }
      } else if (palette.isUnderworld) {
        // Subterranean B1 chambers: flat vaulted basalt stone masonry (zero surface pitched roofs/ridges/doorways!)
        pushBucket(litByColor, baseRoof, bD);
        if (lod.isStreetLevel && poly.length >= 3) {
          const [rcx, rcy] = computePolygonCentroid(poly);
          const insetD = polyPathSvg(scalePolygonAboutCenter(poly, rcx, rcy, 0.78), fmt);
          if (insetD) vaultBevelParts.push(insetD);
        }
        const stroke = safeColor(tier === 3 ? '#9eb2cc' : palette.buildingStroke, '#7a88a0');
        const zoomRef = Math.max(1.25, options.lodZoom ?? 2);
        const sw = fmt(clampVal((lod.isStreetLevel ? 0.72 : 0.45) / zoomRef, 0.04, 0.34));
        const op = fmt(lod.isStreetLevel ? 0.84 : 0.72 * lod.hairlineAlpha);
        pushBucket(strokeByStyle, `${stroke}|${sw}|${op}`, bD);
      } else {
        const shades = derivePitchedRoofColors(baseRoof, theme.id, palette.isUnderworld);
        const facets = getBuildingFacets(preparedBuildings, i, lod.isStreetLevel);
        pushBucket(litByColor, lod.isStreetLevel ? shades.lit : baseRoof, bD);

        if (lod.detailAlpha > 0.04) {
          if (facets.shadedPoly && facets.shadedPoly.length >= 3) {
            pushBucket(shadedByColor, shades.shaded, polyPathSvg(facets.shadedPoly, fmt));
          }
          if (facets.extraParts) {
            for (const part of facets.extraParts) {
              if (part.shadedPoly && part.shadedPoly.length >= 3) {
                pushBucket(shadedByColor, shades.shaded, polyPathSvg(part.shadedPoly, fmt));
              }
            }
          }
        }

        if (lod.isStreetLevel) {
          if (facets.ridge) {
            pushBucket(
              ridgeByColor,
              shades.crest,
              `M${fmt(facets.ridge[0][0])},${fmt(facets.ridge[0][1])}L${fmt(facets.ridge[1][0])},${fmt(facets.ridge[1][1])}`,
            );
          }
          if (facets.hipLines) {
            for (const hl of facets.hipLines) {
              hipParts.push(`M${fmt(hl[0][0])},${fmt(hl[0][1])}L${fmt(hl[1][0])},${fmt(hl[1][1])}`);
            }
          }
          if (facets.extraParts) {
            for (const part of facets.extraParts) {
              if (part.ridge) {
                pushBucket(
                  ridgeByColor,
                  shades.crest,
                  `M${fmt(part.ridge[0][0])},${fmt(part.ridge[0][1])}L${fmt(part.ridge[1][0])},${fmt(part.ridge[1][1])}`,
                );
              }
            }
          }
          const door = getBuildingDoorway(preparedBuildings, i, true);
          if (door) {
            doorParts.push(`M${fmt(door[0][0])},${fmt(door[0][1])}L${fmt(door[1][0])},${fmt(door[1][1])}`);
          }
        }

        if (facets.seams) {
          for (const sm of facets.seams) {
            seamParts.push(`M${fmt(sm[0][0])},${fmt(sm[0][1])}L${fmt(sm[1][0])},${fmt(sm[1][1])}`);
          }
        }

        const stroke = safeColor(
          theme.id === 'dark-tactical' && (tier === 3 || b.ringRole === 'palace')
            ? '#c8a86b'
            : palette.buildingStroke,
          '#5c4530',
        );
        const zoomRef = Math.max(1.25, options.lodZoom ?? 2);
        const sw = fmt(
          clampVal((lod.isStreetLevel ? 0.72 : 0.45) / zoomRef, 0.04, 0.34),
        );
        const op = fmt(lod.isStreetLevel ? 0.82 : 0.68 * lod.hairlineAlpha);
        pushBucket(strokeByStyle, `${stroke}|${sw}|${op}`, bD);
      }
    }

    const bldgParts: string[] = [];
    if (shadowParts.length > 0) {
      bldgParts.push(
        `<path d="${shadowParts.join('')}" fill="${safeColor(palette.buildingShadow, 'rgba(64,48,34,0.14)')}" fill-rule="nonzero"/>`,
      );
    }
    if (contactShadowParts.length > 0) {
      bldgParts.push(
        `<path d="${contactShadowParts.join('')}" fill="${safeColor(palette.buildingContactShadow, 'rgba(54,38,24,0.16)')}" fill-rule="nonzero"/>`,
      );
    }
    for (const [color, paths] of litByColor.entries()) {
      bldgParts.push(`<path d="${paths.join('')}" fill="${color}" fill-rule="nonzero"/>`);
    }
    if (shadedByColor.size > 0) {
      const shOpacity = lod.isStreetLevel ? '' : ` fill-opacity="${fmt(lod.detailAlpha * 0.85)}"`;
      for (const [color, paths] of shadedByColor.entries()) {
        bldgParts.push(`<path d="${paths.join('')}" fill="${color}"${shOpacity} fill-rule="nonzero"/>`);
      }
    }
    const svgRidgeW = fmt(Math.max(0.08, 0.24 * unitScale));
    if (hipParts.length > 0) {
      bldgParts.push(
        `<path d="${hipParts.join('')}" fill="none" stroke="${palette.isUnderworld || theme.id === 'dark-tactical' ? 'rgba(12,10,18,0.32)' : 'rgba(72,50,30,0.24)'}" stroke-width="${fmt(Math.max(0.06, 0.16 * unitScale))}" stroke-linecap="round"/>`,
      );
    }
    for (const [crest, segs] of ridgeByColor.entries()) {
      bldgParts.push(
        `<path d="${segs.join('')}" fill="none" stroke="${crest}" stroke-width="${svgRidgeW}" stroke-linecap="round"/>`,
      );
    }
    if (seamParts.length > 0) {
      bldgParts.push(
        `<path d="${seamParts.join('')}" fill="none" stroke="${palette.isUnderworld || theme.id === 'dark-tactical' ? 'rgba(18,16,26,0.42)' : 'rgba(84,58,36,0.34)'}" stroke-width="${svgRidgeW}" stroke-linecap="round"/>`,
      );
    }
    for (const [styleKey, paths] of strokeByStyle.entries()) {
      const [strokeColor, sw, op] = styleKey.split('|');
      bldgParts.push(
        `<path d="${paths.join('')}" fill="none" stroke="${strokeColor}" stroke-opacity="${op}" stroke-width="${sw}" stroke-linejoin="round"/>`,
      );
    }
    if (vaultBevelParts.length > 0) {
      bldgParts.push(
        `<path data-vault-bevel="true" d="${vaultBevelParts.join('')}" fill="none" stroke="${safeColor(palette.buildingRidge, 'rgba(148,163,184,0.28)')}" stroke-width="${fmt(Math.max(0.06, 0.18 * unitScale))}" stroke-linejoin="round"/>`,
      );
    }
    if (doorParts.length > 0) {
      bldgParts.push(
        `<path data-building-doorways="true" d="${doorParts.join('')}" fill="none" stroke="${palette.isUnderworld || theme.id === 'dark-tactical' ? 'rgba(220,196,146,0.55)' : 'rgba(72,50,32,0.62)'}" stroke-width="${fmt(Math.max(0.08, 0.22 * unitScale))}" stroke-linecap="round"/>`,
      );
    }
    parts.push(`<g id="street-buildings" data-lod-tier="${lod.tier}">${bldgParts.join('')}</g>`);
  }

  // 6b. Restrained warm bazaar market stalls (`marketStalls`)
  if (layout.marketStalls && layout.marketStalls.length > 0) {
    const stallItems: string[] = [];
    const alt = safeColor(palette.stallStripeAlt, '#f4ecd8');
    const stStroke = safeColor(palette.stallStroke, '#634c36');
    const stShadow = safeColor(palette.buildingShadow, 'rgba(64,48,34,0.14)');
    for (let i = 0; i < layout.marketStalls.length; i += 1) {
      const st = layout.marketStalls[i];
      const sw = Math.max(0.55, st.width);
      const sh = Math.max(0.4, st.height);
      const hw = sw * 0.5;
      const hh = sh * 0.5;
      const shX = Math.min(1.1, sw * 0.16);
      const shY = Math.min(1.25, sh * 0.22);
      const deg = (st.angle * 180) / Math.PI;
      const awning = resolveMutedAwningColor(st.awningColor, theme, palette.isUnderworld);
      const stripeCount = sw >= 4.2 ? 5 : 3;
      const stripeW = sw / stripeCount;
      let stripesSvg = '';
      for (let k = 1; k < stripeCount; k += 2) {
        stripesSvg += `<rect x="${fmt(-hw + k * stripeW)}" y="${fmt(-hh)}" width="${fmt(stripeW)}" height="${fmt(sh)}" fill="${alt}" fill-opacity="${lod.isMacroOverview ? '0.45' : '0.72'}"/>`;
      }
      const borderSvg = lod.isMacroOverview
        ? ''
        : `<rect x="${fmt(-hw)}" y="${fmt(-hh)}" width="${fmt(sw)}" height="${fmt(sh)}" fill="none" stroke="${stStroke}" stroke-opacity="0.58" stroke-width="${fmt(Math.min(Math.min(sw, sh) * 0.14, Math.max(0.12, 0.34 * unitScale)))}"/>`;
      stallItems.push(
        `<g transform="translate(${fmt(st.center[0])},${fmt(st.center[1])}) rotate(${fmt(deg)})">` +
          `<rect x="${fmt(-hw + shX)}" y="${fmt(-hh + shY)}" width="${fmt(sw)}" height="${fmt(sh)}" fill="${stShadow}"/>` +
          `<rect x="${fmt(-hw)}" y="${fmt(-hh)}" width="${fmt(sw)}" height="${fmt(sh)}" fill="${awning}"/>` +
          `${stripesSvg}` +
          `<rect x="${fmt(-hw)}" y="0" width="${fmt(sw)}" height="${fmt(hh)}" fill="#403022" fill-opacity="0.12"/>` +
          borderSvg +
          `</g>`,
      );
    }
    parts.push(`<g id="street-market-stalls">${stallItems.join('')}</g>`);
  }

  // 6c. Organic watercolor sage-olive clustered canopy trees (`trees`: `park` / `avenue` / `grove`)
  if (hasExplicitTrees && layout.trees) {
    const tShadow = safeColor(palette.treeShadow, 'rgba(64,50,34,0.16)');
    const tDark = safeColor(palette.treeCanopyDark, 'rgba(110,128,92,0.56)');
    const tMid = safeColor(palette.treeCanopyMid, 'rgba(134,152,114,0.72)');
    const tLight = safeColor(palette.treeCanopyLight, 'rgba(166,180,142,0.62)');
    const tAve = safeColor(palette.treeAvenueFill, 'rgba(128,146,108,0.70)');
    const tStroke = safeColor(palette.treeStroke, 'rgba(78,94,64,0.40)');
    const baseTreeSw = fmt(Math.max(0.14, 0.34 * unitScale));

    const shadowItems: string[] = [];
    const midItems: string[] = [];
    const aveItems: string[] = [];
    const darkItems: string[] = [];
    const lightItems: string[] = [];
    const outlineItems: string[] = [];

    for (let i = 0; i < layout.trees.length; i += 1) {
      const t = layout.trees[i];
      const [tx, ty] = t.position;
      const geom = computeTreeCanopyLobes(tx, ty, t.radius, i, t.kind);
      const sx = tx + geom.shadowDx;
      const sy = ty + geom.shadowDy;
      for (let li = 0; li < geom.lobes.length; li += 1) {
        const lobe = geom.lobes[li];
        shadowItems.push(`<circle cx="${fmt(sx + lobe.dx)}" cy="${fmt(sy + lobe.dy)}" r="${fmt(lobe.r)}"/>`);
        if (t.kind === 'avenue') {
          aveItems.push(`<circle cx="${fmt(tx + lobe.dx)}" cy="${fmt(ty + lobe.dy)}" r="${fmt(lobe.r * 1.02)}"/>`);
        } else {
          midItems.push(`<circle cx="${fmt(tx + lobe.dx)}" cy="${fmt(ty + lobe.dy)}" r="${fmt(lobe.r * 1.04)}"/>`);
        }
        if (lobe.tone === 'dark') {
          darkItems.push(`<circle cx="${fmt(tx + lobe.dx)}" cy="${fmt(ty + lobe.dy)}" r="${fmt(lobe.r * 0.88)}"/>`);
        } else if (lobe.tone === 'light') {
          lightItems.push(`<circle cx="${fmt(tx + lobe.dx)}" cy="${fmt(ty + lobe.dy)}" r="${fmt(lobe.r * 0.82)}"/>`);
        }
      }
      lightItems.push(
        `<circle cx="${fmt(tx + geom.highlightDx)}" cy="${fmt(ty + geom.highlightDy)}" r="${fmt(geom.highlightR)}"/>`,
      );
      outlineItems.push(
        `<circle cx="${fmt(tx)}" cy="${fmt(ty)}" r="${fmt(Math.max(0.55, t.radius * 0.98))}"/>`,
      );
    }

    const treeGroups: string[] = [];
    if (shadowItems.length > 0) treeGroups.push(`<g fill="${tShadow}">${shadowItems.join('')}</g>`);
    if (midItems.length > 0) treeGroups.push(`<g fill="${tMid}">${midItems.join('')}</g>`);
    if (aveItems.length > 0) treeGroups.push(`<g fill="${tAve}">${aveItems.join('')}</g>`);
    if (darkItems.length > 0) treeGroups.push(`<g fill="${tDark}">${darkItems.join('')}</g>`);
    if (lightItems.length > 0) treeGroups.push(`<g fill="${tLight}">${lightItems.join('')}</g>`);
    if (outlineItems.length > 0) {
      treeGroups.push(
        `<g fill="none" stroke="${tStroke}" stroke-opacity="0.28" stroke-width="${baseTreeSw}">${outlineItems.join('')}</g>`,
      );
    }
    if (treeGroups.length > 0) {
      parts.push(`<g id="street-trees">${treeGroups.join('')}</g>`);
    }
  }

  // 7. Multi-ring stone fortifications (`walls`, falling back gracefully to `wall`; strictly omitted when empty)
  if (wallRings.length > 0) {
    const allWallItems: string[] = [];

    for (let wi = 0; wi < wallRings.length; wi += 1) {
      const wall = wallRings[wi];
      const role = resolveWallRingRole(wall, wi, wallRings.length);
      const style = resolveWallRoleStyle(role, palette);
      const thickness = Math.max(1.8 * unitScale + 1.1, (wall.thickness || 7) * style.thicknessMult);
      const hasRiverSegments = Array.isArray(wall.segments) && wall.segments.some((s) => s.length >= 2);
      const rawSegments = resolveWallDrawSegments(wall, thickness, unitScale);
      const wallAmp = clampVal(0.48 * unitScale, 0.2, 0.62);
      const segments = rawSegments.map((seg, si) =>
        jitterPolyline(seg, `wall_${role}_${si}_${seg.length}`, wallAmp, 16, false),
      );
      const bastions =
        wall.bastions && wall.bastions.length > 0
          ? wall.bastions
          : hasRiverSegments
            ? []
            : selectWallBastionPoints(wall.outerRing, wall.gates, thickness, unitScale);
      const ringItems: string[] = [];
      const wShX = 2.4 * unitScale;
      const wShY = 2.9 * unitScale;

      if (segments.length > 0) {
        const wallD = segments.map((s) => linePathSvg(s, fmt)).filter(Boolean).join('');
        const shadowD = segments
          .map((s) => linePathSvg(s.map((p) => [p[0] + wShX, p[1] + wShY] as Vec2), fmt))
          .filter(Boolean)
          .join('');
        if (shadowD) {
          ringItems.push(
            `<path d="${shadowD}" fill="none" stroke="${safeColor(palette.wallShadow, 'rgba(54,40,26,0.24)')}" stroke-width="${fmt(thickness + Math.max(0.8, 2.6 * unitScale))}" stroke-linejoin="round"/>`,
          );
        }
        if (wallD) {
          const dashStr = style.isPalace
            ? `${fmt(Math.max(1.5, 5.4 * unitScale))} ${fmt(Math.max(1.2, 3.0 * unitScale))}`
            : `${fmt(Math.max(1.3, 3.8 * unitScale))} ${fmt(Math.max(1.3, 3.8 * unitScale))}`;
          ringItems.push(
            `<path d="${wallD}" fill="none" stroke="${safeColor(style.outer, '#4e3d2e')}" stroke-width="${fmt(thickness + Math.max(0.55, 1.45 * unitScale))}" stroke-linejoin="round"/>`,
            `<path d="${wallD}" fill="none" stroke="${safeColor(style.core, '#8f775e')}" stroke-width="${fmt(Math.max(0.95, thickness - Math.max(0.28, 0.55 * unitScale)))}" stroke-linejoin="round"/>`,
            `<path d="${wallD}" fill="none" stroke="${safeColor(style.crest, '#c4b296')}" stroke-opacity="0.72" stroke-width="${fmt(Math.max(0.32, thickness * (style.isPalace ? 0.24 : 0.18)))}" stroke-dasharray="${dashStr}" stroke-linejoin="round"/>`,
          );
        }
      }

      const bastionR = Math.max(1.5, thickness * (style.isInner ? 0.68 : 0.62));
      const bShX = 1.9 * unitScale;
      const bShY = 2.1 * unitScale;
      const tFill = safeColor(style.towerFill, '#baa688');
      const tStroke = safeColor(style.towerStroke, '#47301c');
      const wShadow = safeColor(palette.wallShadow, 'rgba(58,38,20,0.28)');
      const crestColor = safeColor(style.crest, '#7b5f42');
      const tSw = fmt(Math.max(0.38, 1.35 * unitScale));

      for (const [bx, by] of bastions) {
        if (style.isPalace) {
          const sq = bastionR * 1.02;
          ringItems.push(
            `<rect x="${fmt(bx - sq + bShX)}" y="${fmt(by - sq + bShY)}" width="${fmt(sq * 2)}" height="${fmt(sq * 2)}" fill="${wShadow}"/>`,
            `<rect x="${fmt(bx - sq)}" y="${fmt(by - sq)}" width="${fmt(sq * 2)}" height="${fmt(sq * 2)}" fill="${tFill}" stroke="${tStroke}" stroke-width="${tSw}"/>`,
            `<rect x="${fmt(bx - sq * 0.54)}" y="${fmt(by - sq * 0.54)}" width="${fmt(sq * 1.08)}" height="${fmt(sq * 1.08)}" fill="none" stroke="${crestColor}" stroke-width="${fmt(Math.max(0.3, 1.0 * unitScale))}"/>`,
          );
        } else {
          ringItems.push(
            `<circle cx="${fmt(bx + bShX)}" cy="${fmt(by + bShY)}" r="${fmt(bastionR)}" fill="${wShadow}"/>`,
            `<circle cx="${fmt(bx)}" cy="${fmt(by)}" r="${fmt(bastionR)}" fill="${tFill}" stroke="${tStroke}" stroke-width="${tSw}"/>`,
          );
          if (style.isInner) {
            ringItems.push(
              `<circle cx="${fmt(bx)}" cy="${fmt(by)}" r="${fmt(bastionR * 0.54)}" fill="none" stroke="${crestColor}" stroke-width="${fmt(Math.max(0.28, 0.92 * unitScale))}"/>`,
            );
          }
        }
      }

      const span = Math.max(5.2, Math.max(12.5 * unitScale, thickness * 1.48));
      const towerR = Math.max(2.35, thickness * (style.isInner ? 0.72 : 0.66));
      const railGap = Math.max(0.8, 2.4 * unitScale);
      for (const gate of wall.gates) {
        const deg = (gate.angle * 180) / Math.PI;
        const accent = safeColor(
          gate.kind === 'rail_gate'
            ? palette.railGateAccent
            : gate.kind === 'harbor_gate'
              ? palette.harborGateAccent
              : style.isPalace
                ? palette.palaceWallCrest
                : palette.gateStroke,
          '#4c331e',
        );
        const extraMark =
          gate.kind === 'rail_gate'
            ? `<path d="M${fmt(-towerR * 1.35)},${fmt(-railGap)}L${fmt(towerR * 1.35)},${fmt(-railGap)}M${fmt(-towerR * 1.35)},${fmt(railGap)}L${fmt(towerR * 1.35)},${fmt(railGap)}" fill="none" stroke="${accent}" stroke-width="${fmt(Math.max(0.35, 1.25 * unitScale))}" stroke-linecap="round"/>`
            : gate.kind === 'harbor_gate'
              ? `<path d="M${fmt(towerR * 0.2)},${fmt(-span * 0.45)}L${fmt(towerR * 0.9)},0L${fmt(towerR * 0.2)},${fmt(span * 0.45)}" fill="none" stroke="${accent}" stroke-width="${fmt(Math.max(0.35, 1.25 * unitScale))}" stroke-linecap="round" stroke-linejoin="round"/>`
              : '';
        const towerShapes = style.isPalace
          ? `<rect x="${fmt(-towerR * 1.05)}" y="${fmt(-span - towerR * 1.05)}" width="${fmt(towerR * 2.1)}" height="${fmt(towerR * 2.1)}" fill="${tFill}" stroke="${tStroke}" stroke-width="${tSw}"/>` +
            `<rect x="${fmt(-towerR * 1.05)}" y="${fmt(span - towerR * 1.05)}" width="${fmt(towerR * 2.1)}" height="${fmt(towerR * 2.1)}" fill="${tFill}" stroke="${tStroke}" stroke-width="${tSw}"/>`
          : `<circle cx="0" cy="${fmt(-span)}" r="${fmt(towerR)}" fill="${tFill}" stroke="${tStroke}" stroke-width="${tSw}"/>` +
            `<circle cx="0" cy="${fmt(span)}" r="${fmt(towerR)}" fill="${tFill}" stroke="${tStroke}" stroke-width="${tSw}"/>`;
        const jambHalfY = Math.max(1.5, span - towerR * 0.72);
        ringItems.push(
          `<g id="street-gate-${sanitizeSvgId(gate.id)}" data-gate-kind="${escapeXmlAttr(gate.kind)}" transform="translate(${fmt(gate.position[0])},${fmt(gate.position[1])}) rotate(${fmt(deg)})">` +
            `<path d="M${fmt(-towerR * 0.65)},${fmt(-jambHalfY)}L${fmt(towerR * 0.65)},${fmt(-jambHalfY)}M${fmt(-towerR * 0.65)},${fmt(jambHalfY)}L${fmt(towerR * 0.65)},${fmt(jambHalfY)}" fill="none" stroke="${safeColor(style.outer, '#4e3d2e')}" stroke-width="${fmt(Math.max(0.28, 0.85 * unitScale))}"/>` +
            `${towerShapes}` +
            `<path d="M${fmt(-towerR * 0.55)},${fmt(-span + towerR * 0.5)}Q${fmt(towerR * 0.48)},0 ${fmt(-towerR * 0.55)},${fmt(span - towerR * 0.5)}" fill="none" stroke="${accent}" stroke-width="${fmt(Math.max(0.55, 2.0 * unitScale))}" stroke-linecap="round"/>` +
            `${extraMark}</g>`,
        );
      }

      if (Array.isArray(wall.watergateTowers) && wall.watergateTowers.length > 0) {
        const wtR = Math.max(2.2, thickness * 0.95);
        for (const [wx, wy] of wall.watergateTowers) {
          ringItems.push(
            `<g data-watergate-tower="true">` +
              `<circle cx="${fmt(wx + bShX * 1.15)}" cy="${fmt(wy + bShY * 1.15)}" r="${fmt(wtR * 1.06)}" fill="${wShadow}"/>` +
              `<circle cx="${fmt(wx)}" cy="${fmt(wy)}" r="${fmt(wtR)}" fill="${tFill}" stroke="${tStroke}" stroke-width="${fmt(Math.max(0.42, 1.35 * unitScale))}"/>` +
              `<circle cx="${fmt(wx)}" cy="${fmt(wy)}" r="${fmt(wtR * 0.54)}" fill="${crestColor}" fill-opacity="0.72" stroke="${tStroke}" stroke-opacity="0.65" stroke-width="${fmt(Math.max(0.24, 0.75 * unitScale))}"/>` +
              `<circle cx="${fmt(wx - wtR * 0.14)}" cy="${fmt(wy - wtR * 0.14)}" r="${fmt(Math.max(0.45, wtR * 0.18))}" fill="#e8dec5"/>` +
              `</g>`,
          );
        }
      }

      if (ringItems.length > 0) {
        allWallItems.push(
          `<g id="street-wall-ring-${wi}" data-ring-role="${escapeXmlAttr(role)}">${ringItems.join('')}</g>`,
        );
      }
    }

    if (allWallItems.length > 0) {
      parts.push(`<g id="street-wall">${allWallItems.join('')}</g>`);
    }
  }

  // 7b. Dedicated elevated monumental bridges / viaducts / grand avenues SVG layer
  if (layout.streets.length > 0) {
    const monSvg = buildMonumentalStreetsSvg(layout.streets, p11, theme, fmt, unitScale);
    if (monSvg) {
      parts.push(monSvg);
    }
  }

  // 8. Global Zero-Overlap Typography Solver (Landmarks + Vertical Links + District Labels)
  const labelSolution = solveMegacityLabels(layout, {
    sceneWidth: options.sceneWidth,
    sceneHeight: options.sceneHeight,
    scaleComp: 1,
    nameOverrides: options.landmarkNameOverrides,
  });

  // 8a. Crisp classical serif district labels with generous soft parchment halo
  if (labelSolution.districts.length > 0) {
    const distFamily = escapeXmlAttr(
      theme.id === 'modern-atlas'
        ? theme.typography.sansFamily
        : CLASSICAL_SERIF_FONT,
    );
    const distFill = safeColor(palette.districtLabelFill, 'rgba(66,44,26,0.88)');
    const distHalo = safeColor(palette.districtLabelHalo, 'rgba(241,232,212,0.88)');
    const distItems = labelSolution.districts.map((dl, idx) => {
      const tracking = fmt(resolveDistrictLabelTracking(dl.label.name, 1));
      const zoneAttr = dl.label.zoneArchetype
        ? ` data-zone-archetype="${escapeXmlAttr(dl.label.zoneArchetype)}"`
        : '';
      return `<text id="street-district-${idx}" data-district-kind="${escapeXmlAttr(dl.label.kind)}"${zoneAttr} x="${fmt(dl.position[0])}" y="${fmt(dl.position[1])}" text-anchor="middle" dominant-baseline="central" font-family="${distFamily}" font-size="${fmt(dl.fontSize)}" font-weight="700" letter-spacing="${tracking}" fill="${distFill}" stroke="${distHalo}" stroke-width="4.8" stroke-linejoin="round" paint-order="stroke">${escapeXmlAttr(dl.label.name)}</text>`;
    });
    parts.push(`<g id="street-district-labels">${distItems.join('')}</g>`);
  }

  // 8b. 16-Category Copperplate Hand-Inked Architectural Landmarks (ZERO plastic sticker badges!)
  const landmarks = layout.landmarks ?? [];
  if (landmarks.length > 0) {
    const orderedLandmarks = [...landmarks].sort(
      (a, b) => landmarkSizeOrder(a.size) - landmarkSizeOrder(b.size) || a.id.localeCompare(b.id),
    );
    const lmItems: string[] = [];
    const labelFontFamily = escapeXmlAttr(
      theme.id === 'modern-atlas'
        ? theme.typography.sansFamily
        : CLASSICAL_SERIF_FONT,
    );

    for (const lm of orderedLandmarks) {
      const colors = resolveLandmarkColors(lm, palette, theme);
      const [shX, shY] = landmarkShadowOffset(lm.size, unitScale);
      const wingShades = deriveLandmarkPitchedShades(colors.wingRoof, theme.id, palette.isUnderworld);
      const mainShades = deriveLandmarkPitchedShades(colors.roof, theme.id, palette.isUnderworld);
      const pieces: string[] = [];

      if (lm.courtyard && lm.courtyard.length >= 3) {
        const dash = lm.category === 'black_market' ? ' stroke-dasharray="4 3"' : '';
        const cStroke = safeColor(
          lm.size === 'monumental' || lm.category === 'palace' || lm.category === 'black_market'
            ? colors.accent
            : palette.landmarkCourtyardStroke,
          '#735638',
        );
        pieces.push(
          `<polygon data-landmark-part="courtyard" points="${polyPointsSvg(lm.courtyard, fmt)}" fill="${safeColor(colors.courtyard, '#e4d7b8')}" stroke="${cStroke}" stroke-width="${lm.size === 'monumental' ? '1.85' : '1.35'}" stroke-linejoin="round"${dash}/>`,
        );
      }

      if (lm.wings && lm.wings.length > 0) {
        for (const wing of lm.wings) {
          if (wing.length < 3) continue;
          const wingFacets = computePitchedRoofFacets(wing);
          pieces.push(
            `<polygon data-landmark-part="wing-shadow" points="${polyPointsSvg(wing, fmt, shX * 0.72, shY * 0.72)}" fill="${safeColor(palette.buildingShadow, 'rgba(68,46,24,0.24)')}"/>`,
            `<polygon data-landmark-part="wing" points="${polyPointsSvg(wing, fmt)}" fill="${safeColor(wingShades.lit, '#8f5b3a')}" stroke="${safeColor(palette.buildingStroke, '#4a321e')}" stroke-width="1.15" stroke-linejoin="round"/>`,
          );
          if (wingFacets.shadedPoly && wingFacets.shadedPoly.length >= 3) {
            pieces.push(
              `<polygon points="${polyPointsSvg(wingFacets.shadedPoly, fmt)}" fill="${safeColor(wingShades.shaded, '#74482c')}"/>`,
            );
          }
          if (wingFacets.ridge) {
            pieces.push(
              `<line x1="${fmt(wingFacets.ridge[0][0])}" y1="${fmt(wingFacets.ridge[0][1])}" x2="${fmt(wingFacets.ridge[1][0])}" y2="${fmt(wingFacets.ridge[1][1])}" stroke="${safeColor(wingShades.crest, 'rgba(255,248,232,0.5)')}" stroke-width="0.9" stroke-linecap="round"/>`,
            );
          }
        }
      }

      if (lm.footprint.length >= 3) {
        pieces.push(
          buildArticulatedLandmarkSvg(
            lm,
            colors,
            mainShades,
            wingShades,
            palette,
            theme,
            shX,
            shY,
            fmt,
          ),
        );
      }

      lmItems.push(
        `<g id="street-landmark-${sanitizeSvgId(lm.id)}" data-landmark-id="${escapeXmlAttr(lm.id)}" data-entity-id="${escapeXmlAttr(lm.entityId)}" data-landmark-category="${escapeXmlAttr(lm.category)}" data-landmark-size="${escapeXmlAttr(lm.size)}">${pieces.join('')}</g>`,
      );
    }

    // ZERO engineering leader lines & ZERO rectangular callout boxes — classical serif titles with wide soft parchment halo!
    const fill = safeColor(palette.landmarkLabelFill, '#2c1c0f');
    const halo = safeColor(palette.landmarkLabelHalo, 'rgba(241,232,212,0.88)');
    for (const item of labelSolution.landmarks) {
      lmItems.push(
        `<text id="street-landmark-label-${sanitizeSvgId(item.landmark.id)}" data-landmark-id="${escapeXmlAttr(item.landmark.id)}" x="${fmt(item.anchor[0])}" y="${fmt(item.anchor[1])}" text-anchor="middle" dominant-baseline="central" font-family="${labelFontFamily}" font-size="${fmt(item.fontSize)}" font-weight="${item.fontWeight}" fill="${fill}" stroke="${halo}" stroke-width="4.8" stroke-linejoin="round" paint-order="stroke">${escapeXmlAttr(item.displayName)}</text>`,
      );
    }

    parts.push(`<g id="street-landmarks">${lmItems.join('')}</g>`);
  }

  // 9. Vertical Connectivity Facilities (`stairway` / `elevator` / `ramp` / `portal`)
  if (labelSolution.verticalLinks.length > 0) {
    const linkItems: string[] = [];
    const sansFont = escapeXmlAttr(theme.typography.sansFamily);
    for (const placedLink of labelSolution.verticalLinks) {
      const link = placedLink.link;
      const [lx, ly] = link.position;
      const r = placedLink.iconRadius;
      const accent = safeColor(resolveVerticalLinkColor(link.kind, palette, theme), '#b45309');
      const bg = safeColor(palette.verticalLinkBg, '#fbf5e6');
      const stroke = safeColor(palette.verticalLinkStroke, '#593d23');
      const textFill = safeColor(palette.verticalLinkText, '#2c1b0e');
      let shapeSvg = '';

      if (link.kind === 'elevator') {
        const cage = r * 0.46;
        shapeSvg =
          `<polygon points="0,${fmt(-r * 1.15)} ${fmt(r * 1.15)},0 0,${fmt(r * 1.15)} ${fmt(-r * 1.15)},0" fill="${bg}" stroke="${accent}" stroke-width="1.7"/>` +
          `<rect x="${fmt(-cage)}" y="${fmt(-cage)}" width="${fmt(cage * 2)}" height="${fmt(cage * 2)}" fill="none" stroke="${stroke}" stroke-width="1.1"/>` +
          `<path d="M${fmt(-cage)},${fmt(-cage)}L${fmt(cage)},${fmt(cage)}M${fmt(cage)},${fmt(-cage)}L${fmt(-cage)},${fmt(cage)}" fill="none" stroke="${stroke}" stroke-width="1"/>`;
      } else if (link.kind === 'portal') {
        const sp = r * 0.42;
        shapeSvg =
          `<circle cx="0" cy="0" r="${fmt(r * 1.35)}" fill="${accent}" fill-opacity="0.2"/>` +
          `<circle cx="0" cy="0" r="${fmt(r)}" fill="${bg}" stroke="${accent}" stroke-width="1.75"/>` +
          `<circle cx="0" cy="0" r="${fmt(r * 0.64)}" fill="none" stroke="${accent}" stroke-width="1.1" stroke-dasharray="2.6 2.2"/>` +
          `<polygon points="0,${fmt(-sp)} ${fmt(sp * 0.35)},${fmt(-sp * 0.35)} ${fmt(sp)},0 ${fmt(sp * 0.35)},${fmt(sp * 0.35)} 0,${fmt(sp)} ${fmt(-sp * 0.35)},${fmt(sp * 0.35)} ${fmt(-sp)},0 ${fmt(-sp * 0.35)},${fmt(-sp * 0.35)}" fill="${accent}"/>`;
      } else if (link.kind === 'ramp') {
        shapeSvg =
          `<rect x="${fmt(-r)}" y="${fmt(-r * 0.88)}" width="${fmt(r * 2)}" height="${fmt(r * 1.76)}" rx="3.5" fill="${bg}" stroke="${accent}" stroke-width="1.7"/>` +
          `<polygon points="${fmt(-r * 0.58)},${fmt(r * 0.42)} ${fmt(r * 0.58)},${fmt(-r * 0.38)} ${fmt(r * 0.58)},${fmt(r * 0.42)}" fill="none" stroke="${accent}" stroke-width="1.4" stroke-linejoin="round"/>`;
      } else {
        let treadsD = '';
        for (let s = 0; s < 4; s += 1) {
          const sy = -r * 0.52 + s * (r * 0.34);
          const half = r * (0.44 + s * 0.06);
          treadsD += `M${fmt(-half)},${fmt(sy)}L${fmt(half)},${fmt(sy)}`;
        }
        shapeSvg =
          `<rect x="${fmt(-r * 0.95)}" y="${fmt(-r * 0.95)}" width="${fmt(r * 1.9)}" height="${fmt(r * 1.9)}" rx="3.5" fill="${bg}" stroke="${accent}" stroke-width="1.7"/>` +
          `<path d="${treadsD}" fill="none" stroke="${stroke}" stroke-width="1.2" stroke-linecap="round"/>`;
      }

      const [px, py] = placedLink.pillCenter;
      const pillW = placedLink.pillWidth;
      const pillH = placedLink.pillHeight;

      linkItems.push(
        `<g id="street-vlink-${sanitizeSvgId(link.id)}" data-vlink-kind="${escapeXmlAttr(link.kind)}" data-vlink-dir="${escapeXmlAttr(link.direction)}" data-to-layer="${escapeXmlAttr(link.toLayerId)}">` +
          `<g transform="translate(${fmt(lx)},${fmt(ly)})">${shapeSvg}</g>` +
          `<rect x="${fmt(px - pillW * 0.5)}" y="${fmt(py - pillH * 0.5)}" width="${fmt(pillW)}" height="${fmt(pillH)}" rx="${fmt(pillH * 0.45)}" fill="${bg}" fill-opacity="0.92" stroke="${accent}" stroke-width="1.1"/>` +
          `<text x="${fmt(px)}" y="${fmt(py)}" text-anchor="middle" dominant-baseline="central" font-family="${sansFont}" font-size="9.2" font-weight="600" fill="${textFill}">${escapeXmlAttr(placedLink.caption)}</text>` +
          `</g>`,
      );
    }
    parts.push(`<g id="street-vertical-links">${linkItems.join('')}</g>`);
  }

  // 10. Tangent-Aligned Upright Curved Street Names `<text transform="translate(...) rotate(...)">`
  if (layout.streets.length > 0) {
    const streetLabels = computeStreetLabelPlacements(
      layout.streets,
      labelSolution.obstacleBoxes,
      labelSolution.landmarkCenters,
      1,
      labelSolution.obstacleField,
    );
    if (streetLabels.length > 0) {
      const streetFamily = escapeXmlAttr(
        theme.id === 'modern-atlas'
          ? theme.typography.sansFamily
          : CLASSICAL_SERIF_FONT,
      );
      const fill = safeColor(palette.streetLabelFill, '#422c19');
      const halo = safeColor(palette.streetLabelHalo, 'rgba(241,232,212,0.88)');
      const nameItems = streetLabels.map(
        (sl) =>
          `<text id="street-name-${sanitizeSvgId(sl.streetId)}" data-street-id="${escapeXmlAttr(sl.streetId)}" data-landmark-street="${sl.isLandmarkStreet ? 'true' : 'false'}" transform="translate(${fmt(sl.position[0])},${fmt(sl.position[1])}) rotate(${fmt(sl.angleDeg)})" text-anchor="middle" dominant-baseline="central" font-family="${streetFamily}" font-size="${fmt(sl.fontSize)}" font-weight="${sl.isLandmarkStreet ? '600' : '500'}" font-style="italic" fill="${fill}" fill-opacity="${sl.isLandmarkStreet ? '0.96' : '0.86'}" stroke="${halo}" stroke-width="4.0" stroke-linejoin="round" paint-order="stroke">${escapeXmlAttr(sl.name)}</text>`,
      );
      parts.push(`<g id="street-names">${nameItems.join('')}</g>`);
    }
  }

  return parts.join('');
}
