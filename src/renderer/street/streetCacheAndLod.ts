/**
 * World Map Studio — Street Layout Caches, LOD, Palettes & Geometry Utilities
 *
 * Pure foundation module in the src/renderer/street/ DAG (zero upward imports).
 * Zero React, zero Zod, zero SVG export, zero organicCityEngine imports.
 */

import type {
  BBox,
  CityUrbanZoneArchetype,
  StreetBlockKind,
  StreetBlockZone,
  StreetBuildingFootprint,
  StreetLayoutScene,
  StreetSegment,
  StreetVerticalLink,
  ThemeTokens,
  Vec2,
} from '../../schema';
import { getStreetLayoutRevision } from '../../schema/revision';
import { synthesizeFineUrbanBuildings } from '../../generators/buildingSynthesizer';
import { smoothRoutePolyline } from '../drawRoutes';
import {
  blendHexColors,
  computeBuildingDoorwayTick,
  computePitchedRoofFacets,
  isElevatedMonumentalStreet,
  jitterClosedRing,
  jitterPolyline,
  resolveRingAwareRoofColor,
  type DockedSailboat,
  type MegacityLabelSolution,
  type OrchardTreeDot,
  type PitchedRoofFacetGeometry,
  type QuayMasonryDetails,
} from '../streetLayoutGeometry';


export const CANVAS_PATH_CHUNK = 128;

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

export function safeColor(color: string | undefined, fallback: string): string {
  if (!color) return fallback;
  const trimmed = color.trim();
  return SAFE_COLOR_RE.test(trimmed) ? trimmed : fallback;
}

export function deterministicHash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function clampVal(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

/**
 * Clamps a roof-hatch ray starting at (hx, hy) in unit direction (dx, dy)
 * so the tick NEVER shoots outside the owning roof polygon eave (REND-03).
 */
export function clampHatchToPoly(
  hx: number,
  hy: number,
  dx: number,
  dy: number,
  maxLen: number,
  poly: readonly Vec2[],
): number {
  let best = maxLen;
  const n = poly.length;
  for (let i = 0; i < n; i += 1) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    const sx = b[0] - a[0];
    const sy = b[1] - a[1];
    const denom = dx * sy - dy * sx;
    if (Math.abs(denom) < 1e-7) continue;
    const qpx = a[0] - hx;
    const qpy = a[1] - hy;
    const t = (qpx * sy - qpy * sx) / denom;
    const u = (qpx * dy - qpy * dx) / denom;
    if (t > 1e-4 && t < best && u >= -1e-4 && u <= 1.0001) {
      best = t;
    }
  }
  return Math.max(0, best * 0.92);
}

/**
 * Computes the physical unit scale factor relative to legacy ~2.0 m/u layouts so
 * architectural strokes, wall bastions, gatehouses, shadows, alleys, and stalls stay
 * refined at `metersPerUnit = 5.0` (megacity) while remaining 100% identical for
 * legacy layouts without `metersPerUnit`.
 */
export function resolveLayoutUnitScale(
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
export function resolveStreetLabelScaleComp(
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

export const BUILDING_GRID_COLS = 24;
export const BUILDING_GRID_ROWS = 16;

export interface Path2DChunk {
  path: Path2D;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface Lod1ThemeBuildingCache {
  colorGroups: Array<{ color: string; indices: Int32Array }>;
  colorTable: string[];
  colorIdByBldg: Uint16Array;
  fillPathChunks: Array<{ color: string; chunks: Path2DChunk[] }> | null;
  detailPathChunks: Lod1DetailPathChunks | null;
}

export interface Lod1DetailPathChunks {
  shadedChunks: Path2DChunk[];
  crownChunks: Path2DChunk[];
  ridgeChunks: Path2DChunk[];
  matouqiangChunks: Path2DChunk[];
  eaveChunks: Path2DChunk[];
}

export interface PreparedStreetBuildings {
  rev: number;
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
  /** Lazily populated 2.5D two-slope / four-slope pitched roof facets (skipped at LOD 1!). */
  facets: Array<PitchedRoofFacetGeometry | null>;
  /** Lazily populated doorway threshold ticks for LOD 3 street-level detail. */
  doorways: Array<[Vec2, Vec2] | null | undefined>;
  roofJitterAmp: number;
  /** Inclusive-start / exclusive-end index ranges per heightTier (1, 2, 3). */
  tierRanges: readonly [readonly [number, number], readonly [number, number], readonly [number, number]];
  /** Cached theme-resolved roof color buckets + lazy browser Path2D chunks for locked 60fps LOD 1. */
  lod1ByTheme: Map<string, Lod1ThemeBuildingCache>;
  /** Lazily built browser Path2D chunks for LOD 1 soft SE building cast shadows. */
  lod1ShadowPathChunks: Path2DChunk[] | null;
}

export interface PreparedWaterDetailCache {
  rev: number;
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

export interface PreparedStreetNetwork {
  rev: number;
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

export interface PreparedStreetBlocks {
  rev: number;
  blocksLen: number;
  farmBlocks: StreetBlockZone[];
  urbanBlocks: StreetBlockZone[];
  urbanBBoxes: Float32Array;
}

export interface PreparedLabelCache {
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
  const rev = getStreetLayoutRevision(layout);
  let cached = preparedWaterWeakCache.get(layout);
  if (!cached || cached.rev !== rev) {
    cached = {
      rev,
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
  const rev = getStreetLayoutRevision(layout);
  const streetsLen = layout.streets.length;
  const cached = preparedStreetsWeakCache.get(layout);
  if (
    cached &&
    cached.rev === rev &&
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
    rev,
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
  const rev = getStreetLayoutRevision(layout);
  const blocksLen = layout.blocks.length;
  const cached = preparedBlocksWeakCache.get(layout);
  if (cached && cached.rev === rev && cached.blocksLen === blocksLen) return cached;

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
    rev,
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
    const b = buildings[i];
    let hex = resolveBuildingRoofColor(b, palette, theme);
    // Subtle roofStyle material differentiation (mansard zinc-slate, modern concrete, Jiangnan tile)
    if (!palette.isUnderworld && theme.id !== 'tracing-overlay') {
      if (b.roofStyle === 'mansard') {
        hex = blendHexColors(hex, theme.isDark ? '#3a4250' : '#5e6672', 0.48);
      } else if (b.roofStyle === 'flat_stepped' || b.roofStyle === 'curved_slab') {
        const tall = (b.heightFloors ?? 0) >= 15;
        const material = tall ? (theme.isDark ? '#3e5a78' : '#6e899f') : (theme.isDark ? '#455363' : '#a4b3bd');
        hex = blendHexColors(hex, material, 0.82);
      } else if (b.roofStyle === 'matouqiang') {
        hex = blendHexColors(hex, theme.isDark ? '#353c45' : '#6f777d', 0.44);
      }
    }
    // Quantized 5-level micro toneShift (-2..+2) eliminates flat uniform rectangle sameness!
    const rawShift =
      typeof b.toneShift === 'number' && Number.isFinite(b.toneShift)
        ? b.toneShift
        : ((deterministicHash(b.id) % 5) - 2) * 0.28;
    const qStep = Math.max(-2, Math.min(2, Math.round(rawShift * 2.2)));
    if (qStep !== 0 && theme.id !== 'tracing-overlay') {
      const target = qStep > 0 ? (theme.isDark ? '#6c7a8d' : '#efe3cc') : (theme.isDark ? '#181f2a' : '#5c4632');
      hex = blendHexColors(hex, target, Math.abs(qStep) * 0.08);
    }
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
    detailPathChunks: null,
  };
  prepared.lod1ByTheme.set(key, entry);
  return entry;
}

/**
 * Builds and caches O(1) LOD 1 2.5D architectural detail Path2D chunks (SE shaded pitched slopes,
 * inset mansard/skyscraper crownPoly decks, sunlit ridge crests, Jiangnan white matouqiang gable
 * caps, and whisper-thin eave hairlines) so macro overviews look richly sculpted at 60 FPS!
 */
export function ensureLod1DetailPathChunks(
  prepared: PreparedStreetBuildings,
  themeCache: Lod1ThemeBuildingCache,
): Lod1DetailPathChunks {
  if (themeCache.detailPathChunks) return themeCache.detailPathChunks;
  const { buildings, bboxes } = prepared;
  const makeBuilder = () => {
    const chunks: Path2DChunk[] = [];
    let current = new Path2D();
    let count = 0;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    return {
      pushRect(bx0: number, by0: number, bx1: number, by1: number) {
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
      },
      get path() {
        return current;
      },
      done() {
        if (count > 0) chunks.push({ path: current, minX, minY, maxX, maxY });
        return chunks;
      },
    };
  };

  const shaded = makeBuilder();
  const crown = makeBuilder();
  const ridge = makeBuilder();
  const matouqiang = makeBuilder();
  const eave = makeBuilder();

  const traceRing = (p: Path2D, ring: readonly Vec2[]): void => {
    p.moveTo(ring[0][0], ring[0][1]);
    for (let v = 1; v < ring.length; v += 1) p.lineTo(ring[v][0], ring[v][1]);
    p.closePath();
  };

  for (let i = 0; i < buildings.length; i += 1) {
    const b = buildings[i];
    const ring = b.polygon;
    if (ring.length < 3) continue;
    const base = i * 4;
    const bx0 = bboxes[base];
    const by0 = bboxes[base + 1];
    const bx1 = bboxes[base + 2];
    const by1 = bboxes[base + 3];
    const span = Math.max(bx1 - bx0, by1 - by0);
    if (span < 1.2) continue;

    traceRing(eave.path, ring);
    eave.pushRect(bx0, by0, bx1, by1);

    if (b.crownPoly && b.crownPoly.length >= 3) {
      traceRing(crown.path, b.crownPoly);
      crown.pushRect(bx0, by0, bx1, by1);
    }

    if (!hasFlatDeck(b) && span >= 2.2) {
      const f = getBuildingFacets(prepared, i, false);
      if (f.shadedPoly && f.shadedPoly.length >= 3) {
        traceRing(shaded.path, f.shadedPoly);
        shaded.pushRect(bx0, by0, bx1, by1);
      }
      if (f.ridge) {
        const r0 = f.ridge[0];
        const r1 = f.ridge[1];
        if (b.roofStyle === 'matouqiang') {
          const rdx = r1[0] - r0[0];
          const rdy = r1[1] - r0[1];
          const rLen = Math.hypot(rdx, rdy);
          if (rLen > 1.2) {
            const nx = -rdy / rLen;
            const ny = rdx / rLen;
            const half = Math.min(2.6, Math.max(0.8, Math.min(bx1 - bx0, by1 - by0) * 0.44));
            matouqiang.path.moveTo(r0[0] - nx * half, r0[1] - ny * half);
            matouqiang.path.lineTo(r0[0] + nx * half, r0[1] + ny * half);
            matouqiang.path.moveTo(r1[0] - nx * half, r1[1] - ny * half);
            matouqiang.path.lineTo(r1[0] + nx * half, r1[1] + ny * half);
            matouqiang.pushRect(bx0, by0, bx1, by1);
          }
        } else {
          ridge.path.moveTo(r0[0], r0[1]);
          ridge.path.lineTo(r1[0], r1[1]);
          ridge.pushRect(bx0, by0, bx1, by1);
        }
      }
    }
  }

  const out: Lod1DetailPathChunks = {
    shadedChunks: shaded.done(),
    crownChunks: crown.done(),
    ridgeChunks: ridge.done(),
    matouqiangChunks: matouqiang.done(),
    eaveChunks: eave.done(),
  };
  themeCache.detailPathChunks = out;
  return out;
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
    const [start, end] = tierRanges[tIdx];
    for (let i = start; i < end; i += 1) {
      const b = buildings[i];
      const ring = b.polygon;
      if (ring.length < 3) continue;
      const [rawOx, rawOy] = resolveBuildingShadowOffset(tierNum, unitScale, b.heightFloors);
      const ox = rawOx * 0.72;
      const oy = rawOy * 0.76;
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

export function hasFlatDeck(b: StreetBuildingFootprint): boolean {
  return b.roofStyle === 'flat_stepped' || b.roofStyle === 'curved_slab';
}

export function deckFill(dark: boolean): string {
  return dark ? 'rgba(196,222,249,0.34)' : 'rgba(246,251,254,0.72)';
}

const flatDeck: PitchedRoofFacetGeometry = { shadedPoly: null, ridge: null };
export function getBuildingFacets(prepared: PreparedStreetBuildings, idx: number, useJittered = false): PitchedRoofFacetGeometry {
  if (hasFlatDeck(prepared.buildings[idx])) return flatDeck;
  if (!useJittered) {
    let f = prepared.facets[idx];
    if (!f) {
      const b = prepared.buildings[idx];
      f = computePitchedRoofFacets(b.polygon, b.ridgeAngle);
      prepared.facets[idx] = f;
    }
    return f;
  }
  const b = prepared.buildings[idx];
  return computePitchedRoofFacets(getBuildingJitteredPoly(prepared, idx), b.ridgeAngle);
}

export function getBuildingDoorway(prepared: PreparedStreetBuildings, idx: number, useJittered = false): [Vec2, Vec2] | null {
  if (!useJittered) {
    let d = prepared.doorways[idx];
    if (d === undefined) {
      const b = prepared.buildings[idx];
      d = computeBuildingDoorwayTick(b.polygon, b.id || `b_${idx}`);
      prepared.doorways[idx] = d;
    }
    return d;
  }
  const b = prepared.buildings[idx];
  return computeBuildingDoorwayTick(getBuildingJitteredPoly(prepared, idx), b.id || `b_${idx}`);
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
  const rev = getStreetLayoutRevision(layout);
  const blocksLen = layout.blocks.length;
  const firstBlockBldgLen = layout.blocks[0]?.buildings.length ?? 0;
  const fineSeed = typeof layout.fineBuildingSeed === 'string' ? layout.fineBuildingSeed : '';
  const cached = preparedBuildingsWeakCache.get(layout);
  if (
    cached &&
    cached.rev === rev &&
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
  const jitteredPolys = new Array<Vec2[] | null>(total).fill(null);
  const doorways = new Array<[Vec2, Vec2] | null | undefined>(total);
  const roofUnitScale = resolveLayoutUnitScale(layout);
  const roofJitterAmp = clampVal(0.2 * roofUnitScale, 0.06, 0.24);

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
    rev,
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
    doorways,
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
      buildingStroke: '#9d8267',
      buildingRidge: 'rgba(253, 224, 171, 0.36)',
      roofByTier: {
        1: '#352e42',
        2: '#463856',
        3: '#69433d',
      },
      roofWorkshop: '#3b3747',
      roofDock: '#2f3e4f',
      arterialCasing: '#d98a3c',
      arterialFill: '#453528',
      streetCasing: '#9c6e3f',
      streetFill: '#332a29',
      alleyCasing: '#6e5746',
      alleyFill: '#27222b',
      passageCasing: '#5a483b',
      passageFill: '#231f29',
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
      torchGlow: 'rgba(251, 176, 64, 0.2)',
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
    arterialFill: '#faf3e2',
    streetCasing: '#9c8364',
    streetFill: '#f6eedb',
    alleyCasing: '#b29b7c',
    alleyFill: '#f3ead4',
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

export function computePolygonCentroid(polygon: readonly Vec2[]): Vec2 {
  if (polygon.length === 0) return [0, 0];
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < polygon.length; i += 1) {
    sx += polygon[i][0];
    sy += polygon[i][1];
  }
  return [sx / polygon.length, sy / polygon.length];
}

export function computePolygonBounds(polygon: readonly Vec2[]): BBox {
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

export function findLongestEdgeAngle(polygon: readonly Vec2[]): number {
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

export function boxesOverlap(a: BBox, b: BBox): boolean {
  return !(a[2] <= b[0] || a[0] >= b[2] || a[3] <= b[1] || a[1] >= b[3]);
}

export function boxOverlapArea(a: BBox, b: BBox): number {
  const ox = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
  const oy = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  return ox > 0 && oy > 0 ? ox * oy : 0;
}

/**
 * Generates clipped, boundary-aligned plowed furrow line segments inside any
 * convex or concave farm polygon. Works identically in Canvas 2D and headless SVG.
 */

export interface WallCourtyardThemeColors {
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

export function resolvePhase11SurfacePalette(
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
export function resolveZoneBlockFill(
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
export function resolveMutedAwningColor(rawColor: string | undefined, theme: ThemeTokens, isUnderworld: boolean): string {
  const safe = safeColor(rawColor, '#b57f61');
  if (isUnderworld || theme.isDark) return safe;
  if (theme.id === 'tracing-overlay') return blendHexColors(safe, '#e5e1d8', 0.55);
  return blendHexColors(safe, '#c29874', 0.42);
}

/**
 * Selects spaced corner bastion tower positions along the city wall ring,
 * keeping clear of gate openings.
 */

function resolveBuildingRoofColor(
  building: StreetBuildingFootprint,
  palette: StreetLayoutPalette,
  theme: ThemeTokens,
): string {
  return resolveRingAwareRoofColor(building, theme, palette.isUnderworld, palette, safeColor);
}

export function resolveBuildingShadowOffset(
  heightTier: 1 | 2 | 3 | undefined,
  unitScale = 1,
  heightFloors?: number,
): [number, number] {
  if (typeof heightFloors === 'number' && Number.isFinite(heightFloors) && heightFloors > 0) {
    const mult =
      heightFloors >= 20
        ? Math.min(5.0, 3.4 + (heightFloors - 20) * 0.072)
        : heightFloors >= 12
          ? 2.8 + ((heightFloors - 12) / 8) * 0.6
          : heightFloors >= 5
            ? 1.65 + ((heightFloors - 5) / 7) * 0.65
            : 0.85 + heightFloors * 0.18;
    return [2.0 * mult * unitScale, 2.4 * mult * unitScale];
  }
  if (heightTier === 3) return [4.8 * unitScale, 5.3 * unitScale];
  if (heightTier === 2) return [3.3 * unitScale, 3.7 * unitScale];
  return [2.0 * unitScale, 2.4 * unitScale];
}

export function isPolyNearClip(poly: readonly Vec2[], clip: BBox, pad: number): boolean {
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

export function isPointNearClip(pt: Vec2, clip: BBox, pad: number): boolean {
  return (
    pt[0] >= clip[0] - pad &&
    pt[0] <= clip[2] + pad &&
    pt[1] >= clip[1] - pad &&
    pt[1] <= clip[3] + pad
  );
}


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

export function resolveVerticalLinkColor(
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

export function tracePoly(ctx: CanvasRenderingContext2D, ring: readonly Vec2[]): void {
  if (ring.length < 3) return;
  ctx.moveTo(ring[0][0], ring[0][1]);
  for (let i = 1; i < ring.length; i += 1) {
    ctx.lineTo(ring[i][0], ring[i][1]);
  }
  ctx.closePath();
}

export function tracePolyOffset(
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

export function traceLine(ctx: CanvasRenderingContext2D, pts: readonly Vec2[]): void {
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
  paperTile?: HTMLCanvasElement | null;
  background?: 'theme' | 'transparent' | string;
  showGrid?: boolean;
  clipBounds?: BBox;
  /** Optional map of `settlementEntityId -> displayName` for live renames. */
  landmarkNameOverrides?: ReadonlyMap<string, string>;
}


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

export function normalizeUprightAngleRad(rad: number): number {
  let a = rad;
  while (a > Math.PI * 0.5) a -= Math.PI;
  while (a <= -Math.PI * 0.5) a += Math.PI;
  return a;
}


export function normalizeClosedRing(ring: readonly Vec2[]): Vec2[] {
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
export function expandRingOutward(ring: readonly Vec2[], distance: number): Vec2[] {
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
export function computeTerraceCliffHachures(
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
