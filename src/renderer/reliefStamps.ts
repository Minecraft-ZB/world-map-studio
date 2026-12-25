/**
 * World Map Studio — Azgaar-Grade Hand-Drawn Copperplate Relief Stamps
 *
 * Pure TypeScript, ZERO React / DOM dependencies, nonzero winding only, ZERO external assets.
 * Generates deterministic, biome-faithful, anti-grid hand-drawn relief stamps
 * (alpine snow peaks, sweeping mountain ridges, copperplate hills, organic conifer /
 * deciduous / tropical woodland clusters, barchan dunes, and marsh reed tufts)
 * shared 1:1 between Canvas 2D (60fps `CANVAS_PATH_CHUNK = 128` batching) and
 * True-Vector SVG (`<g id="layer-relief-stamps">`).
 *
 * RED LINE: Imported user artwork backdrops & `tracing-overlay` default STRICTLY OFF
 * (`0` relief stamps drawn unless the user explicitly opts in via `visibility.reliefStamps = true`).
 */

import type {
  BBox,
  LayerVisibility,
  RenderScene,
  RenderedBiomeCell,
  ThemeId,
  ThemeTokens,
  Vec2,
} from '../schema';
import type { ZoomLodTier } from './viewport';

export type ReliefStampKind =
  | 'alpine_peak'
  | 'mountain_ridge'
  | 'volcano'
  | 'hill'
  | 'conifer_cluster'
  | 'deciduous_cluster'
  | 'tropical_cluster'
  | 'dune_ripple'
  | 'wetland_reeds';

export interface ReliefStampItem {
  id: string;
  kind: ReliefStampKind;
  position: Vec2;
  scale: number;
  variant: number;
  cellId: number;
}

export interface ReliefStampLayout {
  readonly stamps: readonly ReliefStampItem[];
}

export interface ReliefStampRenderContext {
  hasBackdrop?: boolean;
  themeId?: ThemeId;
  hasStreetLayout?: boolean;
  /** When `hasBackdrop` is true and `hasSculptedTerrain === false`, suppresses hidden seed continent stamps. */
  hasSculptedTerrain?: boolean;
}

export interface DrawReliefStampsCanvasOptions {
  viewportScale?: number;
  lodTier?: ZoomLodTier;
  visibleWorldBounds?: BBox;
  /** When false, suppresses vegetation/biome clusters (forests, dunes, wetlands) while keeping mountain/hill relief. */
  includeVegetation?: boolean;
  /** Optional world-space core text boxes `[minX, minY, maxX, maxY]` of visible overworld labels.
   *  Heavy mountain, volcano, forest, and hill stamps overlapping a label core box are softly faded
   *  (`alpha * 0.28`) so Chinese realm, region, province, and settlement names remain effortlessly legible. */
  labelExclusionBoxes?: readonly BBox[];
}

export interface BuildReliefStampsSvgOptions {
  precision?: number;
  includeVegetation?: boolean;
  clipPathAttr?: string;
}

interface ReliefPalette {
  ink: string;
  inkSoft: string;
  mtnLit: string;
  mtnShade: string;
  mtnSnow: string;
  volcanoLit: string;
  volcanoShade: string;
  volcanoCrater: string;
  volcanoPlume: string;
  hillLit: string;
  hillShade: string;
  coniferFill: string;
  coniferShade: string;
  coniferStroke: string;
  deciduousFill: string;
  deciduousShade: string;
  deciduousStroke: string;
  tropicalFill: string;
  tropicalShade: string;
  tropicalStroke: string;
  duneLit: string;
  duneShade: string;
  duneStroke: string;
  marshWater: string;
  marshReed: string;
}

/** Max subpaths accumulated per `beginPath()` before flushing so Chromium Blink stays locked at 60 FPS. */
const CANVAS_PATH_CHUNK = 128;

const layoutWeakCache = new WeakMap<RenderScene, ReliefStampLayout>();

/**
 * Decides whether hand-drawn overworld relief stamps should render.
 *
 * Strict Backdrop / Tracing-Overlay RED LINE:
 * - City street layouts always suppress overworld relief stamps (`false`).
 * - Imported artwork backdrops (`hasBackdrop: true`) and `tracing-overlay` default STRICTLY
 *   to `false` (even when `hasSculptedTerrain` is true), protecting user artwork with 0 stamps.
 * - Explicit `visibility.reliefStamps === true` opts in cleanly; explicit `false` opts out.
 * - Procedural overworlds (`hasBackdrop: false` on parchment / modern / dark) default `true`.
 */
export function shouldRenderReliefStamps(
  visibility: Partial<LayerVisibility> & { reliefStamps?: boolean },
  context?: ReliefStampRenderContext,
): boolean {
  if (context?.hasStreetLayout === true) return false;
  if (visibility.reliefStamps === false) return false;
  // Suppress hidden seed continent stamps on unsculpted backdrop maps
  if (context?.hasBackdrop === true && context?.hasSculptedTerrain === false) return false;
  if (visibility.reliefStamps === true) return true;
  if (visibility.terrain === false) return false;
  if (context?.hasBackdrop === true) return false;
  if (context?.themeId === 'tracing-overlay') return false;
  return true;
}

/* -------------------------------------------------------------------------- */
/* Theme-Harmonized Muted Copperplate Pigments                                */
/* (Every color strictly muted: sat <= 0.45 << 0.55 / 0.60 / 0.62 caps)       */
/* -------------------------------------------------------------------------- */

function resolveReliefPalette(theme: ThemeTokens): ReliefPalette {
  if (theme.id === 'dark-tactical') {
    return {
      ink: '#8fa3b8',
      inkSoft: '#73889d',
      mtnLit: '#5a6c80',
      mtnShade: '#394759',
      mtnSnow: '#c2cfdc',
      volcanoLit: '#616d7b',
      volcanoShade: '#404b59',
      volcanoCrater: '#b36d5b',
      volcanoPlume: '#a2b1c0',
      hillLit: '#47586b',
      hillShade: '#2f3c4c',
      coniferFill: '#365c52',
      coniferShade: '#24423b',
      coniferStroke: '#598c7c',
      deciduousFill: '#3d6352',
      deciduousShade: '#2a493c',
      deciduousStroke: '#64947e',
      tropicalFill: '#335e53',
      tropicalShade: '#22453d',
      tropicalStroke: '#568f80',
      duneLit: '#665c4a',
      duneShade: '#4d4436',
      duneStroke: '#99886b',
      marshWater: '#4f8096',
      marshReed: '#588777',
    };
  }

  if (theme.id === 'modern-atlas') {
    return {
      ink: '#6a5e51',
      inkSoft: '#85796b',
      mtnLit: '#d6cabd',
      mtnShade: '#a69686',
      mtnSnow: '#f2f5f7',
      volcanoLit: '#aca095',
      volcanoShade: '#81746b',
      volcanoCrater: '#b2705d',
      volcanoPlume: '#b0b7bd',
      hillLit: '#cdd4b4',
      hillShade: '#9ca682',
      coniferFill: '#6e9376',
      coniferShade: '#4f7257',
      coniferStroke: '#35553e',
      deciduousFill: '#7fa676',
      deciduousShade: '#5d8356',
      deciduousStroke: '#3e5f3a',
      tropicalFill: '#5f8f69',
      tropicalShade: '#436e4d',
      tropicalStroke: '#2e5237',
      duneLit: '#dfd0a8',
      duneShade: '#c2aa7c',
      duneStroke: '#967d52',
      marshWater: '#5a8ca6',
      marshReed: '#4a7357',
    };
  }

  // Default: Parchment Fantasy & warm vintage copperplate iron-gall sepia palette
  return {
    ink: '#735c45',
    inkSoft: '#8b7359',
    mtnLit: '#e6dcc8',
    mtnShade: '#baa78d',
    mtnSnow: '#f7f3ea',
    volcanoLit: '#b8a898',
    volcanoShade: '#8c7b6d',
    volcanoCrater: '#b3725e',
    volcanoPlume: '#b9b0a5',
    hillLit: '#ddd2b9',
    hillShade: '#baa98c',
    coniferFill: '#889a78',
    coniferShade: '#647657',
    coniferStroke: '#46563d',
    deciduousFill: '#9aad7e',
    deciduousShade: '#76895e',
    deciduousStroke: '#4d5d3d',
    tropicalFill: '#7d9971',
    tropicalShade: '#5b7552',
    tropicalStroke: '#3f5439',
    duneLit: '#ded0b2',
    duneShade: '#bfa882',
    duneStroke: '#8f7651',
    marshWater: '#6c8c96',
    marshReed: '#586d4c',
  };
}

/* -------------------------------------------------------------------------- */
/* Deterministic Anti-Grid Layout Builder (WeakMap Cached per RenderScene)    */
/* -------------------------------------------------------------------------- */

function hashSeedString(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function hashCell(seedHash: number, cellId: number, salt: number): number {
  let x = (seedHash ^ Math.imul(cellId + 31, 0x9e3779b1) ^ Math.imul(salt + 17, 0x85ebca6b)) >>> 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x85ebca6b) >>> 0;
  x ^= x >>> 13;
  x = Math.imul(x, 0xc2b2ae35) >>> 0;
  x ^= x >>> 16;
  return x >>> 0;
}

function hashUnit(seedHash: number, cellId: number, salt: number): number {
  return hashCell(seedHash, cellId, salt) / 4294967296;
}

function isWaterCell(cell: RenderedBiomeCell | undefined): boolean {
  if (!cell) return true;
  return (
    !cell.isLand ||
    cell.isLake ||
    cell.biome === 'ocean' ||
    cell.biome === 'shallow_sea' ||
    cell.biome === 'lake'
  );
}

function isVegetationStampKind(kind: ReliefStampKind): boolean {
  return (
    kind === 'conifer_cluster' ||
    kind === 'deciduous_cluster' ||
    kind === 'tropical_cluster' ||
    kind === 'dune_ripple' ||
    kind === 'wetland_reeds'
  );
}

/** Pure zero-dependency point-in-polygon ray-cast for leaf-module coastline/lake clipping. */
function pointInRingInline(px: number, py: number, ring: readonly Vec2[]): boolean {
  const len = ring.length;
  if (len < 3) return false;
  let inside = false;
  for (let i = 0, j = len - 1; i < len; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    const intersect =
      yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/** Pure zero-dependency point-to-segment distance for river centerline avoidance. */
function pointToSegDistInline(px: number, py: number, a: Vec2, b: Vec2): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-12) return Math.hypot(px - a[0], py - a[1]);
  let t = ((px - a[0]) * dx + (py - a[1]) * dy) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  return Math.hypot(px - (a[0] + dx * t), py - (a[1] + dy * t));
}

function classifyCellStamp(
  cell: RenderedBiomeCell,
  seaLevel: number,
  uVariant: number,
  uScale: number,
): { kind: ReliefStampKind; prob: number; scale: number; minSepFactor: number } | null {
  if (isWaterCell(cell)) return null;

  const elevRange = Math.max(0.05, 1 - seaLevel);
  const aboveSea = Math.max(0, (cell.elevation - seaLevel) / elevRange);

  // Align strictly with generator.ts mountain/snow thresholds (aboveSea > 0.56 / 0.78)
  // with airy, breathable intra-cluster spacing so peaks form graceful ranges instead of dark piles.
  if (
    (cell.biome === 'snow' && aboveSea >= 0.54) ||
    (cell.biome === 'mountain' && aboveSea >= 0.64) ||
    aboveSea >= 0.74
  ) {
    return {
      kind: 'alpine_peak',
      prob: 0.66,
      scale: 0.96 + Math.min(0.26, aboveSea * 0.24) + uScale * 0.18,
      minSepFactor: 1.32,
    };
  }

  if (
    cell.biome === 'mountain' ||
    (cell.biome === 'snow' && aboveSea >= 0.52) ||
    aboveSea > 0.56
  ) {
    return {
      kind: 'mountain_ridge',
      prob: 0.62,
      scale: 0.88 + Math.min(0.22, aboveSea * 0.2) + uScale * 0.18,
      minSepFactor: 1.28,
    };
  }

  if (cell.biome === 'wetland') {
    return {
      kind: 'wetland_reeds',
      prob: 0.56,
      scale: 0.82 + uScale * 0.34,
      minSepFactor: 0.98,
    };
  }

  if (cell.biome === 'desert') {
    return {
      kind: 'dune_ripple',
      prob: 0.52,
      scale: 0.84 + uScale * 0.36,
      minSepFactor: 1.04,
    };
  }

  if (cell.biome === 'taiga') {
    return {
      kind: 'conifer_cluster',
      prob: 0.48,
      scale: 0.8 + uScale * 0.38,
      minSepFactor: 1.04,
    };
  }

  if (cell.biome === 'temperate_forest') {
    return {
      kind: 'deciduous_cluster',
      prob: 0.44,
      scale: 0.82 + uScale * 0.38,
      minSepFactor: 1.04,
    };
  }

  if (cell.biome === 'tropical_forest') {
    return {
      kind: 'tropical_cluster',
      prob: 0.46,
      scale: 0.84 + uScale * 0.38,
      minSepFactor: 1.04,
    };
  }

  // Rolling foothills & elevated upland plateaus (keeps low plains & realm labels airy)
  const isFoothillBiome =
    cell.biome === 'grassland' ||
    cell.biome === 'savanna' ||
    cell.biome === 'tundra' ||
    (cell.biome === 'snow' && aboveSea >= 0.34) ||
    (cell.biome === 'farmland' && aboveSea >= 0.38);

  if (isFoothillBiome && aboveSea >= 0.28 && aboveSea < 0.54 && cell.elevation >= seaLevel + 0.11) {
    return {
      kind: 'hill',
      prob: aboveSea >= 0.4 ? 0.32 : 0.2 + (uVariant % 2) * 0.04,
      scale: 0.78 + aboveSea * 0.2 + uScale * 0.24,
      minSepFactor: 1.24,
    };
  }

  return null;
}

/**
 * Builds and caches an organic, biome-faithful, anti-grid layout of hand-drawn relief stamps
 * for any immutable `RenderScene`.
 */
export function buildReliefStampLayout(scene: RenderScene): ReliefStampLayout {
  const cached = layoutWeakCache.get(scene);
  if (cached) return cached;

  if (scene.streetLayout || scene.cells.length === 0) {
    const empty: ReliefStampLayout = { stamps: [] };
    layoutWeakCache.set(scene, empty);
    return empty;
  }

  const width = Math.max(1, scene.width);
  const height = Math.max(1, scene.height);
  const n = scene.cells.length;
  const seaLevel = scene.seaLevel;
  const seedHash = hashSeedString(`${scene.seed}::phase16-relief-stamps-v2`);

  const avgCellSpacing = Math.sqrt((width * height) / Math.max(100, n));
  // Adaptive physical stamp spacing: comfortably breathable regardless of 1600 vs 8000 cell mesh
  const baseMinSep = Math.max(17, Math.min(28, avgCellSpacing * 0.92));
  const jitterRadius = Math.min(avgCellSpacing * 0.38, 12);

  // Precompute settlement exclusion disks (strictly >= 18u, exceeding the 14u contract cleanly)
  const settleExclusions: Array<{ x: number; y: number; rSq: number }> = [];
  for (let i = 0; i < scene.settlements.length; i += 1) {
    const s = scene.settlements[i];
    const r =
      s.kind === 'capital'
        ? 25
        : s.kind === 'city' || s.kind === 'port' || s.kind === 'airport'
          ? 21
          : 18;
    settleExclusions.push({ x: s.position[0], y: s.position[1], rSq: r * r });
  }

  const hitsSettlement = (px: number, py: number): boolean => {
    for (let i = 0; i < settleExclusions.length; i += 1) {
      const ex = settleExclusions[i];
      const dx = px - ex.x;
      const dy = py - ex.y;
      if (dx * dx + dy * dy < ex.rSq) return true;
    }
    return false;
  };

  // Precompute bounding boxes for rivers (`flow >= 5`) to keep mountain foothills,
  // volcanoes, and opaque stamps clear of river valleys and mouths.
  interface RiverGuard {
    points: readonly Vec2[];
    widths: readonly number[];
    bbox: BBox;
  }
  const majorRivers: RiverGuard[] = [];
  for (let i = 0; i < scene.rivers.length; i += 1) {
    const rv = scene.rivers[i];
    if (rv.flow < 5 || rv.points.length < 2) continue;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxW = 2;
    for (let k = 0; k < rv.points.length; k += 1) {
      const p = rv.points[k];
      if (p[0] < minX) minX = p[0];
      if (p[0] > maxX) maxX = p[0];
      if (p[1] < minY) minY = p[1];
      if (p[1] > maxY) maxY = p[1];
      const w = rv.widths[k] ?? 1.8;
      if (w > maxW) maxW = w;
    }
    const pad = Math.max(18, maxW * 2.5 + 14);
    majorRivers.push({
      points: rv.points,
      widths: rv.widths,
      bbox: [minX - pad, minY - pad, maxX + pad, maxY + pad],
    });
  }

  const hitsMajorRiver = (
    px: number,
    py: number,
    kind: ReliefStampKind,
    scale: number,
  ): boolean => {
    const isHeavyPeak =
      kind === 'alpine_peak' || kind === 'mountain_ridge' || kind === 'volcano';
    for (let i = 0; i < majorRivers.length; i += 1) {
      const rv = majorRivers[i];
      const bb = rv.bbox;
      if (px < bb[0] || px > bb[2] || py < bb[1] || py > bb[3]) continue;
      for (let k = 0; k < rv.points.length - 1; k += 1) {
        const segW = rv.widths[k] ?? 1.8;
        const minClearance = isHeavyPeak
          ? Math.max(11.5 * scale, segW * 1.85 + 7.5 * scale)
          : kind === 'hill'
            ? Math.max(7.2 * scale, segW * 1.5 + 4.0 * scale)
            : Math.max(5.2 * scale, segW * 1.4 + 2.5 * scale);
        if (pointToSegDistInline(px, py, rv.points[k], rv.points[k + 1]) < minClearance) {
          return true;
        }
      }
    }
    return false;
  };

  // Precompute overland road & railway guards so mountain passes remain unobstructed
  interface OverlandRouteGuard {
    points: readonly Vec2[];
    bbox: BBox;
  }
  const overlandRoutes: OverlandRouteGuard[] = [];
  for (let i = 0; i < scene.routes.length; i += 1) {
    const rt = scene.routes[i];
    if ((rt.kind !== 'road' && rt.kind !== 'railway') || rt.waypoints.length < 2) continue;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let k = 0; k < rt.waypoints.length; k += 1) {
      const p = rt.waypoints[k];
      if (p[0] < minX) minX = p[0];
      if (p[0] > maxX) maxX = p[0];
      if (p[1] < minY) minY = p[1];
      if (p[1] > maxY) maxY = p[1];
    }
    const pad = 12;
    overlandRoutes.push({
      points: rt.waypoints,
      bbox: [minX - pad, minY - pad, maxX + pad, maxY + pad],
    });
  }

  const hitsOverlandRoutePass = (px: number, py: number, scale: number): boolean => {
    const clearance = 5.5 * scale;
    for (let i = 0; i < overlandRoutes.length; i += 1) {
      const rt = overlandRoutes[i];
      const bb = rt.bbox;
      if (px < bb[0] || px > bb[2] || py < bb[1] || py > bb[3]) continue;
      for (let k = 0; k < rt.points.length - 1; k += 1) {
        if (pointToSegDistInline(px, py, rt.points[k], rt.points[k + 1]) < clearance) {
          return true;
        }
      }
    }
    return false;
  };

  const isPointStrictlyLand = (px: number, py: number, hintCid?: number): boolean => {
    if (px < 1 || px > width - 1 || py < 1 || py > height - 1) return false;
    const cid = scene.mesh.findCell(px, py, hintCid);
    if (cid < 0 || cid >= scene.cells.length) return false;
    if (isWaterCell(scene.cells[cid])) return false;

    for (let i = 0; i < scene.lakes.length; i += 1) {
      const lk = scene.lakes[i];
      const bb = lk.bbox;
      if (px >= bb[0] && px <= bb[2] && py >= bb[1] && py <= bb[3]) {
        if (pointInRingInline(px, py, lk.points)) return false;
      }
    }

    if (scene.landmasses.length > 0) {
      let insideLandmass = false;
      for (let i = 0; i < scene.landmasses.length; i += 1) {
        const lm = scene.landmasses[i];
        const bb = lm.bbox;
        if (px < bb[0] || px > bb[2] || py < bb[1] || py > bb[3]) continue;
        if (pointInRingInline(px, py, lm.points)) {
          insideLandmass = true;
          break;
        }
      }
      if (!insideLandmass) return false;
    }

    return true;
  };

  // [RG-P1-5]: Align sea-clearance guard with actual rendered stamp half-widths (`~10–13.5 * scale`)
  // across the full base span so strictly 0 stamp bases ever spill into sea or lake water!
  const isFootprintStrictlyOnLand = (
    px: number,
    py: number,
    kind: ReliefStampKind,
    scale: number,
    hintCid?: number,
  ): boolean => {
    if (!isPointStrictlyLand(px, py, hintCid)) return false;
    let exactHalfW: number;
    let paddedHalfW: number;
    let baseYOffset: number;
    if (kind === 'alpine_peak' || kind === 'mountain_ridge') {
      exactHalfW = 12.6 * scale;
      paddedHalfW = 13.5 * scale;
      baseYOffset = 3.2 * scale;
    } else if (kind === 'volcano') {
      exactHalfW = 11.8 * scale;
      paddedHalfW = 12.6 * scale;
      baseYOffset = 2.8 * scale;
    } else if (kind === 'hill') {
      exactHalfW = 10.8 * scale;
      paddedHalfW = 11.8 * scale;
      baseYOffset = 2.6 * scale;
    } else if (kind === 'dune_ripple') {
      exactHalfW = 10.4 * scale;
      paddedHalfW = 11.4 * scale;
      baseYOffset = 2.6 * scale;
    } else {
      exactHalfW = 9.0 * scale;
      paddedHalfW = 10.0 * scale;
      baseYOffset = 2.6 * scale;
    }
    const baseY = py + baseYOffset;
    const midHalfW = exactHalfW * 0.5;
    if (!isPointStrictlyLand(px, baseY, hintCid)) return false;
    if (!isPointStrictlyLand(px - midHalfW, baseY, hintCid)) return false;
    if (!isPointStrictlyLand(px + midHalfW, baseY, hintCid)) return false;
    if (!isPointStrictlyLand(px - exactHalfW, baseY, hintCid)) return false;
    if (!isPointStrictlyLand(px + exactHalfW, baseY, hintCid)) return false;
    if (!isPointStrictlyLand(px - paddedHalfW, baseY, hintCid)) return false;
    if (!isPointStrictlyLand(px + paddedHalfW, baseY, hintCid)) return false;
    if (!isPointStrictlyLand(px - exactHalfW, py, hintCid)) return false;
    if (!isPointStrictlyLand(px + exactHalfW, py, hintCid)) return false;
    return true;
  };

  interface Candidate {
    cellId: number;
    kind: ReliefStampKind;
    position: Vec2;
    scale: number;
    variant: number;
    minSep: number;
    priority: number;
  }

  const candidates: Candidate[] = [];
  const margin = 12;

  // Priority volcanic peaks directly wired from scene.featureSymbols (`kind === 'volcano'`)
  for (let i = 0; i < scene.featureSymbols.length; i += 1) {
    const feat = scene.featureSymbols[i];
    if (feat.kind !== 'volcano') continue;
    const vScale = Math.round(Math.max(1.05, Math.min(1.42, feat.scale || 1.2)) * 100) / 100;
    const probes: Vec2[] = [feat.position];
    const featCell = scene.cells[feat.cellId];
    if (featCell) probes.push(featCell.center);

    for (let p = 0; p < probes.length; p += 1) {
      const px = Math.round(Math.max(margin, Math.min(width - margin, probes[p][0])) * 100) / 100;
      const py = Math.round(Math.max(margin, Math.min(height - margin, probes[p][1])) * 100) / 100;
      if (hitsSettlement(px, py)) continue;
      if (hitsMajorRiver(px, py, 'volcano', vScale)) continue;
      if (!isFootprintStrictlyOnLand(px, py, 'volcano', vScale, feat.cellId)) continue;
      const cid = scene.mesh.findCell(px, py, feat.cellId);
      if (cid < 0 || cid >= scene.cells.length) continue;
      candidates.push({
        cellId: cid,
        kind: 'volcano',
        position: [px, py],
        scale: vScale,
        variant: feat.variant & 3,
        minSep: baseMinSep * 1.42,
        priority: 5 * 0x10000000 + (hashCell(seedHash, cid, 59) & 0x0fffffff),
      });
      break;
    }
  }

  for (let i = 0; i < n; i += 1) {
    const srcCell = scene.cells[i];
    if (isWaterCell(srcCell)) continue;

    // Polar organic jitter using independent hash angles so points NEVER align on a Cartesian grid
    const uAngle = hashUnit(seedHash, srcCell.cellId, 11);
    const uRad = hashUnit(seedHash, srcCell.cellId, 17);
    const uProb = hashUnit(seedHash, srcCell.cellId, 23);
    const uScale = hashUnit(seedHash, srcCell.cellId, 29);
    const uVar = hashCell(seedHash, srcCell.cellId, 37) & 3;
    const uPrio = hashCell(seedHash, srcCell.cellId, 43);

    const theta = uAngle * Math.PI * 2;
    const r = (0.14 + Math.sqrt(uRad) * 0.86) * jitterRadius;
    const px = Math.round(Math.max(margin, Math.min(width - margin, srcCell.center[0] + Math.cos(theta) * r)) * 100) / 100;
    const py = Math.round(Math.max(margin, Math.min(height - margin, srcCell.center[1] + Math.sin(theta) * r)) * 100) / 100;

    if (hitsSettlement(px, py)) continue;

    // Classify strictly from the ACTUAL landing cell so biome & land fidelity is 100% airtight
    const hitCid = scene.mesh.findCell(px, py, srcCell.cellId);
    if (hitCid < 0 || hitCid >= scene.cells.length) continue;
    const hitCell = scene.cells[hitCid];
    if (isWaterCell(hitCell)) continue;

    const spec = classifyCellStamp(hitCell, seaLevel, uVar, uScale);
    if (!spec) continue;

    // Clip stamp base footprint strictly to smoothed land coastlines & keep opaque stamps off rivers/passes
    const roundedScale = Math.round(spec.scale * 100) / 100;
    if (spec.kind !== 'wetland_reeds' && hitsMajorRiver(px, py, spec.kind, roundedScale)) continue;
    if (
      (spec.kind === 'alpine_peak' || spec.kind === 'mountain_ridge') &&
      hitsOverlandRoutePass(px, py, roundedScale)
    ) {
      continue;
    }
    if (!isFootprintStrictlyOnLand(px, py, spec.kind, roundedScale, hitCid)) continue;

    // Organic woodland grove clustering: lightly boost probability when surrounded by same biome
    let prob = spec.prob;
    const nbs = scene.mesh.cellNeighbors[hitCid];
    if (
      nbs &&
      nbs.length > 0 &&
      (spec.kind === 'conifer_cluster' ||
        spec.kind === 'deciduous_cluster' ||
        spec.kind === 'tropical_cluster')
    ) {
      let sameCount = 0;
      for (let k = 0; k < nbs.length; k += 1) {
        if (scene.cells[nbs[k]]?.biome === hitCell.biome) sameCount += 1;
      }
      const cohesion = sameCount / nbs.length;
      prob = prob * (0.62 + cohesion * 0.66);
    }

    if (uProb >= prob) continue;

    // Give major landforms slightly higher spatial-packing priority than gentle foothills
    const kindWeight =
      spec.kind === 'alpine_peak'
        ? 4
        : spec.kind === 'mountain_ridge'
          ? 3
          : spec.kind === 'dune_ripple' || spec.kind === 'wetland_reeds'
            ? 2
            : 1;

    candidates.push({
      cellId: hitCid,
      kind: spec.kind,
      position: [px, py],
      scale: roundedScale,
      variant: uVar,
      minSep: baseMinSep * spec.minSepFactor,
      priority: kindWeight * 0x10000000 + (uPrio & 0x0fffffff),
    });
  }

  // Priority-ordered Poisson-disk thinning via spatial hash grid
  candidates.sort((a, b) => b.priority - a.priority || a.cellId - b.cellId);

  const gridSize = Math.max(20, baseMinSep * 1.62);
  const spatialBuckets = new Map<number, ReliefStampItem[]>();
  const bucketKey = (gx: number, gy: number): number => ((gx + 2048) << 12) ^ (gy + 2048);

  const accepted: ReliefStampItem[] = [];
  const maxStamps = Math.max(180, Math.min(480, Math.round((width * height) / 4200)));

  const isMountainOrVolcano = (k: ReliefStampKind): boolean =>
    k === 'alpine_peak' || k === 'mountain_ridge' || k === 'volcano';

  for (let i = 0; i < candidates.length && accepted.length < maxStamps; i += 1) {
    const c = candidates[i];
    const [cx, cy] = c.position;
    const gx = Math.floor(cx / gridSize);
    const gy = Math.floor(cy / gridSize);
    const minSepSq = c.minSep * c.minSep;

    let blocked = false;
    for (let oy = -1; oy <= 1 && !blocked; oy += 1) {
      for (let ox = -1; ox <= 1; ox += 1) {
        const list = spatialBuckets.get(bucketKey(gx + ox, gy + oy));
        if (!list) continue;
        for (let k = 0; k < list.length; k += 1) {
          const other = list[k];
          const dx = cx - other.position[0];
          const dy = cy - other.position[1];
          // Keep mountain ridges, alpine peaks & volcanoes airy and breathable (no dark jammed piles)
          const pairFactor =
            isMountainOrVolcano(c.kind) && isMountainOrVolcano(other.kind) ? 1.04 : 1;
          if (dx * dx + dy * dy < minSepSq * pairFactor * pairFactor) {
            blocked = true;
            break;
          }
        }
        if (blocked) break;
      }
    }
    if (blocked) continue;

    const item: ReliefStampItem = {
      id: `rs_${c.kind}_${c.cellId}`,
      kind: c.kind,
      position: c.position,
      scale: c.scale,
      variant: c.variant,
      cellId: c.cellId,
    };
    accepted.push(item);

    const key = bucketKey(gx, gy);
    const bucket = spatialBuckets.get(key);
    if (bucket) bucket.push(item);
    else spatialBuckets.set(key, [item]);
  }

  // Painter's Y-sort (north-to-south) so southern mountain bases & forest canopies overlap cleanly
  accepted.sort(
    (a, b) => a.position[1] - b.position[1] || a.position[0] - b.position[0],
  );

  const layout: ReliefStampLayout = { stamps: accepted };
  layoutWeakCache.set(scene, layout);
  return layout;
}

/* -------------------------------------------------------------------------- */
/* Shared Hand-Drawn Curved Copperplate Geometry Primitives                   */
/* -------------------------------------------------------------------------- */

interface PathSink {
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  quadTo(cpx: number, cpy: number, x: number, y: number): void;
  cubicTo(cp1x: number, cp1y: number, cp2x: number, cp2y: number, x: number, y: number): void;
  close(): void;
}

interface StampLayerEmits {
  litBody: (sink: PathSink) => void;
  shadeFace?: (sink: PathSink) => void;
  snowCap?: (sink: PathSink) => void;
  hatchStrokes?: (sink: PathSink) => void;
  inkOutline: (sink: PathSink) => void;
  accentStrokes?: (sink: PathSink) => void;
  /** Optional recessed rear sub-layer painted completely before the foreground layer (zero X-ray crossings). */
  rear?: Omit<StampLayerEmits, 'rear'>;
}

type PeakLayer = Omit<StampLayerEmits, 'rear' | 'accentStrokes'>;

interface CubicSubCurve {
  cp1: Vec2;
  cp2: Vec2;
  end: Vec2;
}

/** De Casteljau split of cubic Bézier P0->P1->P2->P3 returning the sub-curve on [0, t]. */
function splitCubicFromStart(p0: Vec2, p1: Vec2, p2: Vec2, p3: Vec2, t: number): CubicSubCurve {
  const lerp = (a: Vec2, b: Vec2): Vec2 => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  const q0 = lerp(p0, p1);
  const q1 = lerp(p1, p2);
  const q2 = lerp(p2, p3);
  const r0 = lerp(q0, q1);
  const r1 = lerp(q1, q2);
  const s0 = lerp(r0, r1);
  return { cp1: q0, cp2: r0, end: s0 };
}

/**
 * Emits a single sweeping concave Azgaar/copperplate mountain peak with cubic Bézier flanks,
 * organic S-curved ridgeline spine, curved slope hachures, and mathematically flush snow cap.
 */
function emitSweepingPeak(
  x: number,
  y: number,
  w: number,
  h: number,
  lean: number,
  hasSnow: boolean,
  variant: number,
  flare = 1.0,
): PeakLayer {
  const px = x + lean * w;
  const py = y - h;
  const lx = x - w * (0.58 * flare);
  const rx = x + w * (0.60 * flare);
  const by = y + h * 0.14;

  // Sweeping concave flanks (start gently out of the plain, curve dramatically into the crest)
  const lStart: Vec2 = [lx, by];
  const peakPt: Vec2 = [px, py];
  const rEnd: Vec2 = [rx, by];
  const lCp1: Vec2 = [lx + w * (0.30 * flare), by - h * 0.07];
  const lCp2: Vec2 = [px - w * 0.15, py + h * 0.34];
  const rCp1: Vec2 = [px + w * 0.16, py + h * 0.35];
  const rCp2: Vec2 = [rx - w * (0.29 * flare), by - h * 0.06];

  // Organic S-curved central ridgeline separating sunlit west face from shadowed east face
  const spineSwing = variant % 2 === 0 ? 1 : -1;
  const sCp1: Vec2 = [px - w * 0.05 * spineSwing, py + h * 0.34];
  const sCp2: Vec2 = [x + w * (0.09 * spineSwing + 0.02), y - h * 0.16];
  const spineFootX = x + w * (0.03 * spineSwing);

  // Mathematically flush snow cap along upper t = 0.38 of both cubic flanks
  const snowLeftSeg = splitCubicFromStart(peakPt, lCp2, lCp1, lStart, 0.38);
  const snowRightSeg = splitCubicFromStart(peakPt, rCp1, rCp2, rEnd, 0.38);
  const snowSpineSeg = splitCubicFromStart(peakPt, sCp1, sCp2, [spineFootX, by], 0.42);

  return {
    litBody(p) {
      p.moveTo(lx, by);
      p.cubicTo(lCp1[0], lCp1[1], lCp2[0], lCp2[1], px, py);
      p.cubicTo(rCp1[0], rCp1[1], rCp2[0], rCp2[1], rx, by);
      p.quadTo(x, by + h * 0.07, lx, by);
      p.close();
    },
    shadeFace(p) {
      p.moveTo(px, py);
      p.cubicTo(sCp1[0], sCp1[1], sCp2[0], sCp2[1], spineFootX, by);
      p.quadTo(x + w * 0.30 * flare, by + h * 0.05, rx, by);
      p.cubicTo(rCp2[0], rCp2[1], rCp1[0], rCp1[1], px, py);
      p.close();
    },
    ...(hasSnow
      ? {
          snowCap(p: PathSink) {
            const sL = snowLeftSeg.end;
            const sR = snowRightSeg.end;
            const sM = snowSpineSeg.end;
            p.moveTo(px, py);
            p.cubicTo(
              snowLeftSeg.cp1[0],
              snowLeftSeg.cp1[1],
              snowLeftSeg.cp2[0],
              snowLeftSeg.cp2[1],
              sL[0],
              sL[1],
            );
            p.quadTo(
              (sL[0] + sM[0]) * 0.5,
              Math.min(sL[1], sM[1]) - h * 0.05,
              sM[0],
              sM[1] + h * 0.03,
            );
            p.quadTo(
              (sM[0] + sR[0]) * 0.5,
              Math.min(sM[1], sR[1]) - h * 0.05,
              sR[0],
              sR[1],
            );
            p.cubicTo(
              snowRightSeg.cp2[0],
              snowRightSeg.cp2[1],
              snowRightSeg.cp1[0],
              snowRightSeg.cp1[1],
              px,
              py,
            );
            p.close();
          },
        }
      : {}),
    hatchStrokes(p) {
      // Curved copperplate slope hachure lines hugging the shaded eastern flank
      const h1Start = splitCubicFromStart(peakPt, sCp1, sCp2, [spineFootX, by], 0.34).end;
      const h1End = splitCubicFromStart(peakPt, rCp1, rCp2, rEnd, 0.66).end;
      p.moveTo(h1Start[0] + w * 0.03, h1Start[1] + h * 0.02);
      p.quadTo(
        (h1Start[0] + h1End[0]) * 0.5 - w * 0.03,
        (h1Start[1] + h1End[1]) * 0.5 + h * 0.06,
        h1End[0] - w * 0.05,
        h1End[1] - h * 0.02,
      );

      const h2Start = splitCubicFromStart(peakPt, sCp1, sCp2, [spineFootX, by], 0.58).end;
      const h2End = splitCubicFromStart(peakPt, rCp1, rCp2, rEnd, 0.82).end;
      p.moveTo(h2Start[0] + w * 0.03, h2Start[1]);
      p.quadTo(
        (h2Start[0] + h2End[0]) * 0.5 - w * 0.02,
        (h2Start[1] + h2End[1]) * 0.5 + h * 0.05,
        h2End[0] - w * 0.04,
        h2End[1] - h * 0.01,
      );

      const h3Start = splitCubicFromStart(peakPt, sCp1, sCp2, [spineFootX, by], 0.78).end;
      p.moveTo(h3Start[0] + w * 0.04, h3Start[1]);
      p.quadTo(x + w * 0.22 * flare, by - h * 0.06, rx - w * 0.20 * flare, by);
    },
    inkOutline(p) {
      // Sweeping concave outer ridge contours + organic curved central spine (no hard flat base line)
      p.moveTo(lx, by);
      p.cubicTo(lCp1[0], lCp1[1], lCp2[0], lCp2[1], px, py);
      p.cubicTo(rCp1[0], rCp1[1], rCp2[0], rCp2[1], rx, by);
      p.moveTo(px, py);
      p.cubicTo(sCp1[0], sCp1[1], sCp2[0], sCp2[1], spineFootX, by);
    },
  };
}

/**
 * Emits a unified single-silhouette Azgaar saddle escarpment massif (main sweeping peak +
 * curved alpine saddle col + secondary crag shoulder in ONE continuous non-overlapping contour).
 */
function emitSaddleMassif(
  x: number,
  y: number,
  w: number,
  h: number,
  dir: number,
  hasSnow: boolean,
): PeakLayer {
  const by = y + h * 0.16;
  const lx = x - w * 0.72;
  const rx = x + w * 0.74;

  // Main summit on left or right depending on dir; secondary lower shoulder across a curved col
  const p1x = dir > 0 ? x - w * 0.16 : x + w * 0.14;
  const p1y = y - h;
  const colX = dir > 0 ? x + w * 0.14 : x - w * 0.14;
  const colY = y - h * 0.44;
  const p2x = dir > 0 ? x + w * 0.34 : x - w * 0.36;
  const p2y = y - h * 0.68;

  const leftSummit: Vec2 = dir > 0 ? [p1x, p1y] : [p2x, p2y];
  const rightSummit: Vec2 = dir > 0 ? [p2x, p2y] : [p1x, p1y];

  const lCp1: Vec2 = [lx + w * 0.32, by - h * 0.06];
  const lCp2: Vec2 = [leftSummit[0] - w * 0.16, leftSummit[1] + h * 0.34];
  const rCp1: Vec2 = [rightSummit[0] + w * 0.16, rightSummit[1] + h * 0.32];
  const rCp2: Vec2 = [rx - w * 0.30, by - h * 0.06];

  const mainSpineFootX = p1x + w * 0.08;
  const mainSCp1: Vec2 = [p1x + w * 0.02, p1y + h * 0.36];
  const mainSCp2: Vec2 = [p1x + w * 0.12, y - h * 0.16];
  const subSpineFootX = p2x + w * 0.06;

  // Flush snow cap on the higher main summit
  const mainLeftFlank =
    dir > 0
      ? splitCubicFromStart([p1x, p1y], lCp2, lCp1, [lx, by], 0.36)
      : splitCubicFromStart(
          [p1x, p1y],
          [p1x - w * 0.12, p1y + h * 0.24],
          [colX + w * 0.08, colY - h * 0.02],
          [colX, colY],
          0.55,
        );
  const mainRightFlank =
    dir > 0
      ? splitCubicFromStart(
          [p1x, p1y],
          [p1x + w * 0.12, p1y + h * 0.26],
          [colX - w * 0.08, colY - h * 0.02],
          [colX, colY],
          0.55,
        )
      : splitCubicFromStart([p1x, p1y], rCp1, rCp2, [rx, by], 0.36);

  const traceUpperRoof = (p: PathSink) => {
    p.moveTo(lx, by);
    p.cubicTo(lCp1[0], lCp1[1], lCp2[0], lCp2[1], leftSummit[0], leftSummit[1]);
    p.quadTo(
      (leftSummit[0] + colX) * 0.5,
      colY + h * 0.02,
      colX,
      colY,
    );
    p.quadTo(
      (colX + rightSummit[0]) * 0.5,
      colY + h * 0.02,
      rightSummit[0],
      rightSummit[1],
    );
    p.cubicTo(rCp1[0], rCp1[1], rCp2[0], rCp2[1], rx, by);
  };

  return {
    litBody(p) {
      traceUpperRoof(p);
      p.quadTo(x, by + h * 0.07, lx, by);
      p.close();
    },
    shadeFace(p) {
      if (dir > 0) {
        // Main peak eastern slope into the saddle valley
        p.moveTo(p1x, p1y);
        p.cubicTo(mainSCp1[0], mainSCp1[1], mainSCp2[0], mainSCp2[1], mainSpineFootX, by);
        p.quadTo(colX + w * 0.02, by + h * 0.02, colX + w * 0.06, by - h * 0.04);
        p.quadTo(colX + w * 0.03, colY + h * 0.22, colX, colY);
        p.quadTo((p1x + colX) * 0.5, colY + h * 0.02, p1x, p1y);
        p.close();
        // Secondary eastern shoulder shadow down to right skirt
        p.moveTo(p2x, p2y);
        p.quadTo(p2x + w * 0.04, y - h * 0.24, subSpineFootX, by);
        p.quadTo(x + w * 0.54, by + h * 0.04, rx, by);
        p.cubicTo(rCp2[0], rCp2[1], rCp1[0], rCp1[1], p2x, p2y);
        p.close();
      } else {
        // Secondary western shoulder eastern leeward slope into saddle
        p.moveTo(p2x, p2y);
        p.quadTo(p2x + w * 0.04, y - h * 0.22, subSpineFootX, by);
        p.quadTo(colX, by, colX, colY);
        p.quadTo((p2x + colX) * 0.5, colY + h * 0.02, p2x, p2y);
        p.close();
        // Main peak wide eastern shadow down to right skirt
        p.moveTo(p1x, p1y);
        p.cubicTo(mainSCp1[0], mainSCp1[1], mainSCp2[0], mainSCp2[1], mainSpineFootX, by);
        p.quadTo(x + w * 0.44, by + h * 0.05, rx, by);
        p.cubicTo(rCp2[0], rCp2[1], rCp1[0], rCp1[1], p1x, p1y);
        p.close();
      }
    },
    ...(hasSnow
      ? {
          snowCap(p: PathSink) {
            const sL = mainLeftFlank.end;
            const sR = mainRightFlank.end;
            const sM: Vec2 = [p1x + w * 0.03, p1y + h * 0.36];
            p.moveTo(p1x, p1y);
            p.cubicTo(
              mainLeftFlank.cp1[0],
              mainLeftFlank.cp1[1],
              mainLeftFlank.cp2[0],
              mainLeftFlank.cp2[1],
              sL[0],
              sL[1],
            );
            p.quadTo((sL[0] + sM[0]) * 0.5, sL[1] - h * 0.04, sM[0], sM[1]);
            p.quadTo((sM[0] + sR[0]) * 0.5, sR[1] - h * 0.04, sR[0], sR[1]);
            p.cubicTo(
              mainRightFlank.cp2[0],
              mainRightFlank.cp2[1],
              mainRightFlank.cp1[0],
              mainRightFlank.cp1[1],
              p1x,
              p1y,
            );
            p.close();
          },
        }
      : {}),
    hatchStrokes(p) {
      // Fine curved copperplate hachures along the shadowed eastern flanks
      p.moveTo(p1x + w * 0.06, p1y + h * 0.44);
      p.quadTo(p1x + w * 0.16, y - h * 0.24, p1x + w * 0.26, by - h * 0.14);
      p.moveTo(p1x + w * 0.09, y - h * 0.26);
      p.quadTo(p1x + w * 0.20, by - h * 0.12, p1x + w * 0.30, by - h * 0.02);
      p.moveTo(rightSummit[0] + w * 0.06, rightSummit[1] + h * 0.24);
      p.quadTo(rightSummit[0] + w * 0.18, y - h * 0.14, rx - w * 0.14, by - h * 0.04);
    },
    inkOutline(p) {
      traceUpperRoof(p);
      p.moveTo(p1x, p1y);
      p.cubicTo(mainSCp1[0], mainSCp1[1], mainSCp2[0], mainSCp2[1], mainSpineFootX, by);
      p.moveTo(p2x, p2y);
      p.quadTo(p2x + w * 0.04, y - h * 0.22, subSpineFootX, by - h * 0.04);
    },
  };
}

/**
 * Builds 4 genuinely distinct concave Azgaar copperplate mountain silhouettes,
 * strictly ordered back-to-front so foreground peaks cleanly occlude rear peak legs (0 X-ray crossings).
 */
function buildMountainLayers(stamp: ReliefStampItem): PeakLayer[] {
  const [x, y] = stamp.position;
  const isAlpine = stamp.kind === 'alpine_peak';
  const s = Math.max(7.5, Math.min(24, 12.2 * stamp.scale));
  const v = stamp.variant & 3;
  const dir = (stamp.cellId + v) % 2 === 0 ? 1 : -1;
  const hBoost = isAlpine ? 1.12 : 1.0;
  const wBoost = isAlpine ? 1.06 : 1.0;

  switch (v) {
    case 0: {
      // Variant 0: Recessed broad shoulder behind a tall sweeping horn peak
      const rear = emitSweepingPeak(
        x + dir * s * 0.44,
        y - s * 0.09,
        s * 1.04 * wBoost,
        s * 0.62 * hBoost,
        dir * 0.06,
        false,
        v + 1,
        0.96,
      );
      const front = emitSweepingPeak(
        x - dir * s * 0.08,
        y + s * 0.04,
        s * 1.46 * wBoost,
        s * 0.98 * hBoost,
        dir * -0.06,
        isAlpine,
        v,
        1.05,
      );
      return [rear, front];
    }

    case 1: {
      // Variant 1: Unified continuous twin-crest saddle escarpment massif (0 internal overlaps)
      return [
        emitSaddleMassif(
          x,
          y + s * 0.02,
          s * 1.38 * wBoost,
          s * 0.94 * hBoost,
          dir,
          isAlpine,
        ),
      ];
    }

    case 2: {
      // Variant 2: Distant steep rear crag peeking behind an asymmetric sweeping foreground summit
      const rear = emitSweepingPeak(
        x - dir * s * 0.36,
        y - s * 0.14,
        s * 0.94 * wBoost,
        s * 0.68 * hBoost,
        -dir * 0.07,
        false,
        v + 2,
        0.94,
      );
      const front = emitSweepingPeak(
        x + dir * s * 0.16,
        y + s * 0.06,
        s * 1.48 * wBoost,
        s * 0.94 * hBoost,
        dir * 0.09,
        isAlpine,
        v,
        1.06,
      );
      return [rear, front];
    }

    default: {
      // Variant 3: Classic wide-flared Tolkien/Azgaar solitary prominence + low outer rocky spur
      const rear = emitSweepingPeak(
        x - dir * s * 0.50,
        y + s * 0.01,
        s * 0.84 * wBoost,
        s * 0.46 * hBoost,
        -dir * 0.05,
        false,
        v + 1,
        0.95,
      );
      const front = emitSweepingPeak(
        x + dir * s * 0.05,
        y + s * 0.03,
        s * 1.60 * wBoost,
        s * 0.96 * hBoost,
        dir * -0.04,
        isAlpine,
        v,
        1.1,
      );
      return [rear, front];
    }
  }
}

function buildStampGeometry(stamp: ReliefStampItem): StampLayerEmits {
  const [x, y] = stamp.position;
  const s = Math.max(7.5, Math.min(24, 12.2 * stamp.scale));
  const v = stamp.variant & 3;
  const dir = v % 2 === 0 ? 1 : -1;

  switch (stamp.kind) {
    case 'alpine_peak':
    case 'mountain_ridge': {
      // Mountain layers are rendered back-to-front via `buildMountainLayers`
      const layers = buildMountainLayers(stamp);
      return layers[layers.length - 1];
    }

    case 'volcano': {
      // Hand-drawn copperplate smoking volcano cone: sweeping concave basalt flanks,
      // truncated caldera crater rim, muted ember bowl, curved hachures, and curling ash wisps.
      const w = s * 1.56;
      const h = s * 1.04;
      const by = y + h * 0.16;
      const lx = x - w * 0.6;
      const rx = x + w * 0.62;
      const rimY = y - h * 0.88;
      const rimHalfW = w * 0.15;
      const rimLeftX = x - rimHalfW;
      const rimRightX = x + rimHalfW;
      const lCp1: Vec2 = [lx + w * 0.3, by - h * 0.08];
      const lCp2: Vec2 = [rimLeftX - w * 0.12, rimY + h * 0.34];
      const rCp1: Vec2 = [rimRightX + w * 0.12, rimY + h * 0.34];
      const rCp2: Vec2 = [rx - w * 0.28, by - h * 0.07];
      const drift = dir * w * 0.24;

      return {
        litBody(p) {
          p.moveTo(lx, by);
          p.cubicTo(lCp1[0], lCp1[1], lCp2[0], lCp2[1], rimLeftX, rimY);
          p.quadTo(x, rimY + h * 0.09, rimRightX, rimY);
          p.cubicTo(rCp1[0], rCp1[1], rCp2[0], rCp2[1], rx, by);
          p.quadTo(x, by + h * 0.07, lx, by);
          p.close();
        },
        shadeFace(p) {
          p.moveTo(x + rimHalfW * 0.15, rimY + h * 0.05);
          p.cubicTo(x + w * 0.04, rimY + h * 0.38, x + w * 0.12, y - h * 0.12, x + w * 0.08, by);
          p.quadTo(x + w * 0.34, by + h * 0.05, rx, by);
          p.cubicTo(rCp2[0], rCp2[1], rCp1[0], rCp1[1], rimRightX, rimY);
          p.quadTo(x + rimHalfW * 0.5, rimY + h * 0.06, x + rimHalfW * 0.15, rimY + h * 0.05);
          p.close();
        },
        snowCap(p) {
          // Caldera mouth ember bowl (reuses snowCap slot cleanly for crater fill)
          p.moveTo(rimLeftX, rimY);
          p.quadTo(x, rimY - h * 0.06, rimRightX, rimY);
          p.quadTo(x, rimY + h * 0.1, rimLeftX, rimY);
          p.close();
        },
        hatchStrokes(p) {
          // Curved copperplate slope hachures along the shadowed eastern basalt flank
          p.moveTo(x + w * 0.09, rimY + h * 0.34);
          p.quadTo(x + w * 0.22, y - h * 0.16, x + w * 0.35, by - h * 0.12);
          p.moveTo(x + w * 0.11, y - h * 0.22);
          p.quadTo(x + w * 0.24, by - h * 0.08, x + w * 0.42, by - h * 0.02);
        },
        accentStrokes(p) {
          // Curling copperplate volcanic smoke / ash wisps rising from the crater
          p.moveTo(x - rimHalfW * 0.2, rimY - h * 0.04);
          p.cubicTo(
            x - drift * 0.4,
            rimY - h * 0.28,
            x + drift * 0.7,
            rimY - h * 0.34,
            x + drift * 1.15,
            rimY - h * 0.56,
          );
          p.moveTo(x + rimHalfW * 0.28, rimY - h * 0.02);
          p.cubicTo(
            x + drift * 0.35,
            rimY - h * 0.22,
            x + drift * 1.05,
            rimY - h * 0.24,
            x + drift * 1.55,
            rimY - h * 0.42,
          );
        },
        inkOutline(p) {
          // Concave outer cone flanks + caldera rim lip + central basalt rib
          p.moveTo(lx, by);
          p.cubicTo(lCp1[0], lCp1[1], lCp2[0], lCp2[1], rimLeftX, rimY);
          p.quadTo(x, rimY + h * 0.09, rimRightX, rimY);
          p.cubicTo(rCp1[0], rCp1[1], rCp2[0], rCp2[1], rx, by);
          p.moveTo(rimLeftX, rimY);
          p.quadTo(x, rimY - h * 0.06, rimRightX, rimY);
          p.moveTo(x + rimHalfW * 0.15, rimY + h * 0.06);
          p.cubicTo(x + w * 0.04, rimY + h * 0.38, x + w * 0.12, y - h * 0.12, x + w * 0.08, by);
        },
      };
    }

    case 'hill': {
      const w = s * 1.38;
      const h = s * 0.46;
      const by = y + h * 0.28;
      const sx2 = x + dir * w * 0.36;
      const sy2 = y + h * 0.14;
      const w2 = w * 0.66;
      const h2 = h * 0.72;
      return {
        rear: {
          litBody(p) {
            p.moveTo(sx2 - w2 * 0.55, sy2 + h2 * 0.25);
            p.quadTo(sx2, sy2 - h2 * 1.15, sx2 + w2 * 0.55, sy2 + h2 * 0.25);
            p.quadTo(sx2, sy2 + h2 * 0.36, sx2 - w2 * 0.55, sy2 + h2 * 0.25);
            p.close();
          },
          inkOutline(p) {
            p.moveTo(sx2 - w2 * 0.52, sy2 + h2 * 0.24);
            p.quadTo(sx2, sy2 - h2 * 1.12, sx2 + w2 * 0.52, sy2 + h2 * 0.24);
          },
        },
        litBody(p) {
          p.moveTo(x - w * 0.56, by);
          p.quadTo(x - w * 0.06, y - h * 1.12, x + w * 0.56, by);
          p.quadTo(x, by + h * 0.14, x - w * 0.56, by);
          p.close();
        },
        shadeFace(p) {
          p.moveTo(x + w * 0.02, y - h * 0.44);
          p.quadTo(x + w * 0.32, y - h * 0.22, x + w * 0.54, by);
          p.quadTo(x + w * 0.22, by + h * 0.06, x + w * 0.02, by);
          p.quadTo(x + w * 0.1, y - h * 0.16, x + w * 0.02, y - h * 0.44);
          p.close();
        },
        hatchStrokes(p) {
          p.moveTo(x + w * 0.08, y - h * 0.26);
          p.quadTo(x + w * 0.26, y - h * 0.08, x + w * 0.38, by - h * 0.04);
          p.moveTo(x + w * 0.18, y - h * 0.06);
          p.quadTo(x + w * 0.32, y + h * 0.06, x + w * 0.45, by);
        },
        inkOutline(p) {
          p.moveTo(x - w * 0.56, by);
          p.quadTo(x - w * 0.06, y - h * 1.12, x + w * 0.56, by);
        },
      };
    }

    case 'conifer_cluster': {
      // Organic staggered cluster of 3 curved spruce/pine silhouettes:
      // 2 rear flanking pines painted completely before the foreground central pine (0 X-ray crossings)
      const rearTrees: Array<[number, number, number]> = [
        [x - s * 0.44 * dir, y + s * 0.06, s * 0.74],
        [x + s * 0.42 * dir, y + s * 0.1, s * 0.68],
      ];
      const frontTree: [number, number, number] = [x, y + s * 0.04, s * 0.94];
      const traceConifer = (p: PathSink, tx: number, ty: number, ts: number, shadedOnly: boolean) => {
        const topY = ty - ts * 0.88;
        const midY = ty - ts * 0.3;
        const botY = ty + ts * 0.22;
        const wMid = ts * 0.34;
        const wBot = ts * 0.48;
        if (shadedOnly) {
          p.moveTo(tx, topY);
          p.quadTo(tx + wMid * 0.42, topY + ts * 0.32, tx + wMid, midY);
          p.lineTo(tx + wMid * 0.48, midY + ts * 0.02);
          p.quadTo(tx + wBot * 0.76, midY + ts * 0.3, tx + wBot, botY);
          p.quadTo(tx + wBot * 0.35, botY + ts * 0.08, tx, botY + ts * 0.03);
          p.close();
          return;
        }
        p.moveTo(tx, topY);
        p.quadTo(tx - wMid * 0.42, topY + ts * 0.32, tx - wMid, midY);
        p.lineTo(tx - wMid * 0.48, midY + ts * 0.02);
        p.quadTo(tx - wBot * 0.76, midY + ts * 0.3, tx - wBot, botY);
        p.quadTo(tx, botY + ts * 0.12, tx + wBot, botY);
        p.quadTo(tx + wBot * 0.76, midY + ts * 0.3, tx + wMid * 0.48, midY + ts * 0.02);
        p.lineTo(tx + wMid, midY);
        p.quadTo(tx + wMid * 0.42, topY + ts * 0.32, tx, topY);
        p.close();
      };
      return {
        rear: {
          litBody(p) {
            for (const [tx, ty, ts] of rearTrees) traceConifer(p, tx, ty, ts, false);
          },
          shadeFace(p) {
            for (const [tx, ty, ts] of rearTrees) traceConifer(p, tx, ty, ts, true);
          },
          inkOutline(p) {
            for (const [tx, ty, ts] of rearTrees) {
              traceConifer(p, tx, ty, ts, false);
              p.moveTo(tx, ty + ts * 0.22);
              p.lineTo(tx, ty + ts * 0.38);
            }
          },
        },
        litBody(p) {
          traceConifer(p, frontTree[0], frontTree[1], frontTree[2], false);
        },
        shadeFace(p) {
          traceConifer(p, frontTree[0], frontTree[1], frontTree[2], true);
        },
        inkOutline(p) {
          traceConifer(p, frontTree[0], frontTree[1], frontTree[2], false);
          p.moveTo(frontTree[0], frontTree[1] + frontTree[2] * 0.22);
          p.lineTo(frontTree[0], frontTree[1] + frontTree[2] * 0.4);
        },
      };
    }

    case 'deciduous_cluster': {
      // Azgaar / Tolkien billowy scalloped woodland canopy cloud + short trunks
      const rx = s * 0.74;
      const ry = s * 0.54;
      const cy = y - s * 0.16;
      const traceCanopy = (p: PathSink) => {
        p.moveTo(x - rx * 0.88, cy + ry * 0.44);
        p.cubicTo(
          x - rx * 1.06, cy - ry * 0.1,
          x - rx * 0.68, cy - ry * 0.72,
          x - rx * 0.26, cy - ry * 0.62,
        );
        p.cubicTo(
          x - rx * 0.12, cy - ry * 1.1,
          x + rx * 0.42, cy - ry * 1.05,
          x + rx * 0.48, cy - ry * 0.52,
        );
        p.cubicTo(
          x + rx * 0.96, cy - ry * 0.54,
          x + rx * 1.08, cy + ry * 0.12,
          x + rx * 0.76, cy + ry * 0.48,
        );
        p.quadTo(x + rx * 0.26, cy + ry * 0.74, x - rx * 0.08, cy + ry * 0.54);
        p.quadTo(x - rx * 0.52, cy + ry * 0.76, x - rx * 0.88, cy + ry * 0.44);
        p.close();
      };
      return {
        litBody: traceCanopy,
        shadeFace(p) {
          p.moveTo(x - rx * 0.34, cy + ry * 0.48);
          p.quadTo(x + rx * 0.18, cy + ry * 0.18, x + rx * 0.52, cy - ry * 0.34);
          p.cubicTo(
            x + rx * 0.96, cy - ry * 0.22,
            x + rx * 1.02, cy + ry * 0.22,
            x + rx * 0.74, cy + ry * 0.48,
          );
          p.quadTo(x + rx * 0.26, cy + ry * 0.72, x - rx * 0.08, cy + ry * 0.54);
          p.quadTo(x - rx * 0.22, cy + ry * 0.58, x - rx * 0.34, cy + ry * 0.48);
          p.close();
        },
        hatchStrokes(p) {
          // Delicate inner foliage scallop curls
          p.moveTo(x - rx * 0.36, cy - ry * 0.1);
          p.quadTo(x - rx * 0.1, cy - ry * 0.38, x + rx * 0.16, cy - ry * 0.12);
          p.moveTo(x + rx * 0.12, cy + ry * 0.14);
          p.quadTo(x + rx * 0.36, cy - ry * 0.06, x + rx * 0.56, cy + ry * 0.16);
        },
        inkOutline(p) {
          traceCanopy(p);
          // Subtle southern woodland trunks peeking under the canopy
          p.moveTo(x - rx * 0.32, cy + ry * 0.58);
          p.quadTo(x - rx * 0.34, cy + ry * 0.82, x - rx * 0.38, cy + ry * 0.94);
          p.moveTo(x + rx * 0.22, cy + ry * 0.6);
          p.quadTo(x + rx * 0.24, cy + ry * 0.84, x + rx * 0.28, cy + ry * 0.96);
        },
      };
    }

    case 'tropical_cluster': {
      // Lush layered jungle undergrowth + 2 arching palm crowns
      const rx = s * 0.68;
      const ry = s * 0.36;
      const baseY = y + s * 0.18;
      const palmTopX = x + dir * s * 0.22;
      const palmTopY = y - s * 0.58;
      const palm2X = x - dir * s * 0.36;
      const palm2Y = y - s * 0.34;
      const fR = s * 0.46;
      const fR2 = s * 0.34;
      return {
        litBody(p) {
          p.moveTo(x - rx, baseY);
          p.quadTo(x - rx * 0.62, baseY - ry * 1.4, x - rx * 0.08, baseY - ry * 0.82);
          p.quadTo(x + rx * 0.42, baseY - ry * 1.46, x + rx, baseY);
          p.quadTo(x, baseY + ry * 0.36, x - rx, baseY);
          p.close();
        },
        shadeFace(p) {
          p.moveTo(x - rx * 0.06, baseY - ry * 0.6);
          p.quadTo(x + rx * 0.45, baseY - ry * 1.25, x + rx, baseY);
          p.quadTo(x + rx * 0.35, baseY + ry * 0.28, x - rx * 0.06, baseY);
          p.close();
        },
        inkOutline(p) {
          // Undergrowth canopy contour
          p.moveTo(x - rx, baseY);
          p.quadTo(x - rx * 0.62, baseY - ry * 1.4, x - rx * 0.08, baseY - ry * 0.82);
          p.quadTo(x + rx * 0.42, baseY - ry * 1.46, x + rx, baseY);
          // Primary curved palm trunk + 4 arching Bézier fronds
          p.moveTo(x + dir * s * 0.06, baseY - ry * 0.1);
          p.quadTo(x + dir * s * 0.12, y - s * 0.24, palmTopX, palmTopY);
          p.moveTo(palmTopX, palmTopY);
          p.quadTo(palmTopX - fR * 0.58, palmTopY - fR * 0.46, palmTopX - fR, palmTopY + fR * 0.14);
          p.moveTo(palmTopX, palmTopY);
          p.quadTo(palmTopX + fR * 0.58, palmTopY - fR * 0.42, palmTopX + fR * 0.96, palmTopY + fR * 0.18);
          p.moveTo(palmTopX, palmTopY);
          p.quadTo(palmTopX - fR * 0.38, palmTopY + fR * 0.02, palmTopX - fR * 0.66, palmTopY + fR * 0.54);
          p.moveTo(palmTopX, palmTopY);
          p.quadTo(palmTopX + fR * 0.38, palmTopY + fR * 0.06, palmTopX + fR * 0.64, palmTopY + fR * 0.56);
          // Secondary flanking palm
          p.moveTo(x - dir * s * 0.24, baseY - ry * 0.06);
          p.quadTo(x - dir * s * 0.28, y - s * 0.12, palm2X, palm2Y);
          p.moveTo(palm2X, palm2Y);
          p.quadTo(palm2X - fR2 * 0.55, palm2Y - fR2 * 0.42, palm2X - fR2 * 0.92, palm2Y + fR2 * 0.16);
          p.moveTo(palm2X, palm2Y);
          p.quadTo(palm2X + fR2 * 0.52, palm2Y - fR2 * 0.38, palm2X + fR2 * 0.86, palm2Y + fR2 * 0.18);
        },
      };
    }

    case 'dune_ripple': {
      // Wind-swept twin crescent barchan sand dunes (rear dune complete before foreground dune)
      const w = s * 1.48;
      const h = s * 0.42;
      const d1x = x - dir * w * 0.08;
      const d1y = y - h * 0.16;
      const d2x = x + dir * w * 0.24;
      const d2y = y + h * 0.48;
      const w2 = w * 0.72;
      const h2 = h * 0.72;
      return {
        rear: {
          litBody(p) {
            p.moveTo(d1x - w * 0.56, d1y + h * 0.42);
            p.quadTo(d1x - w * 0.06, d1y - h * 0.96, d1x + w * 0.54, d1y + h * 0.28);
            p.quadTo(d1x + w * 0.06, d1y + h * 0.48, d1x - w * 0.56, d1y + h * 0.42);
            p.close();
          },
          shadeFace(p) {
            p.moveTo(d1x - w * 0.04, d1y - h * 0.36);
            p.quadTo(d1x + w * 0.26, d1y - h * 0.14, d1x + w * 0.54, d1y + h * 0.28);
            p.quadTo(d1x + w * 0.18, d1y + h * 0.34, d1x - w * 0.04, d1y + h * 0.26);
            p.quadTo(d1x + w * 0.04, d1y - h * 0.04, d1x - w * 0.04, d1y - h * 0.36);
            p.close();
          },
          inkOutline(p) {
            p.moveTo(d1x - w * 0.56, d1y + h * 0.42);
            p.quadTo(d1x - w * 0.06, d1y - h * 0.96, d1x + w * 0.54, d1y + h * 0.28);
          },
        },
        litBody(p) {
          p.moveTo(d2x - w2 * 0.54, d2y + h2 * 0.42);
          p.quadTo(d2x - w2 * 0.04, d2y - h2 * 0.88, d2x + w2 * 0.54, d2y + h2 * 0.3);
          p.quadTo(d2x + w2 * 0.05, d2y + h2 * 0.46, d2x - w2 * 0.54, d2y + h2 * 0.42);
          p.close();
        },
        inkOutline(p) {
          p.moveTo(d2x - w2 * 0.54, d2y + h2 * 0.42);
          p.quadTo(d2x - w2 * 0.04, d2y - h2 * 0.88, d2x + w2 * 0.54, d2y + h2 * 0.3);
        },
      };
    }

    case 'wetland_reeds': {
      // Tranquil marsh water pools + curving wind-bent sedge & reed tufts
      const w = s * 1.18;
      const h = s * 0.52;
      const baseY = y + h * 0.24;
      return {
        litBody(p) {
          // Soft oval marsh water mirror beneath reeds
          p.moveTo(x - w * 0.54, baseY + h * 0.08);
          p.quadTo(x, baseY - h * 0.14, x + w * 0.54, baseY + h * 0.08);
          p.quadTo(x, baseY + h * 0.3, x - w * 0.54, baseY + h * 0.08);
          p.close();
        },
        accentStrokes(p) {
          // Quiet horizontal water reflection ripples
          p.moveTo(x - w * 0.58, baseY + h * 0.12);
          p.quadTo(x, baseY + h * 0.06, x + w * 0.58, baseY + h * 0.12);
          p.moveTo(x - w * 0.36, baseY + h * 0.36);
          p.quadTo(x + w * 0.04, baseY + h * 0.32, x + w * 0.42, baseY + h * 0.36);
        },
        inkOutline(p) {
          // Two staggered curving reed/cattail blade tufts
          const tufts: Array<[number, number, number]> = [
            [x - w * 0.14, baseY + h * 0.06, 1],
            [x + w * 0.24, baseY + h * 0.16, 0.78],
          ];
          for (const [tx, ty, sc] of tufts) {
            const rh = h * 0.92 * sc;
            p.moveTo(tx - w * 0.04, ty);
            p.quadTo(tx - w * 0.12, ty - rh * 0.55, tx - w * 0.2 * sc, ty - rh * 0.85);
            p.moveTo(tx, ty);
            p.quadTo(tx + w * 0.02, ty - rh * 0.62, tx + w * 0.04 * dir, ty - rh * 1.05);
            p.moveTo(tx + w * 0.04, ty);
            p.quadTo(tx + w * 0.12, ty - rh * 0.54, tx + w * 0.22 * sc, ty - rh * 0.82);
          }
        },
      };
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Canvas 2D Batched Renderer (CANVAS_PATH_CHUNK = 128 -> Locked 60 FPS)      */
/* -------------------------------------------------------------------------- */

function createCanvasSink(ctx: CanvasRenderingContext2D): PathSink {
  return {
    moveTo(x, y) {
      ctx.moveTo(x, y);
    },
    lineTo(x, y) {
      ctx.lineTo(x, y);
    },
    quadTo(cpx, cpy, x, y) {
      ctx.quadraticCurveTo(cpx, cpy, x, y);
    },
    cubicTo(cp1x, cp1y, cp2x, cp2y, x, y) {
      ctx.bezierCurveTo(cp1x, cp1y, cp2x, cp2y, x, y);
    },
    close() {
      ctx.closePath();
    },
  };
}

function flushFillBatch(
  ctx: CanvasRenderingContext2D,
  sink: PathSink,
  emitters: readonly ((s: PathSink) => void)[],
  fillStyle: string,
  alpha: number,
): void {
  if (emitters.length === 0) return;
  ctx.fillStyle = fillStyle;
  ctx.globalAlpha = alpha;
  for (let start = 0; start < emitters.length; start += CANVAS_PATH_CHUNK) {
    const end = Math.min(emitters.length, start + CANVAS_PATH_CHUNK);
    ctx.beginPath();
    for (let i = start; i < end; i += 1) {
      emitters[i](sink);
    }
    ctx.fill();
  }
}

function flushStrokeBatch(
  ctx: CanvasRenderingContext2D,
  sink: PathSink,
  emitters: readonly ((s: PathSink) => void)[],
  strokeStyle: string,
  lineWidth: number,
  alpha: number,
): void {
  if (emitters.length === 0) return;
  ctx.strokeStyle = strokeStyle;
  ctx.lineWidth = lineWidth;
  ctx.globalAlpha = alpha;
  for (let start = 0; start < emitters.length; start += CANVAS_PATH_CHUNK) {
    const end = Math.min(emitters.length, start + CANVAS_PATH_CHUNK);
    ctx.beginPath();
    for (let i = start; i < end; i += 1) {
      emitters[i](sink);
    }
    ctx.stroke();
  }
}

const LABEL_OVERLAP_FADE = 0.28;

function getStampVisualWorldBox(st: ReliefStampItem): BBox {
  const [x, y] = st.position;
  const s = Math.max(7.5, Math.min(24, 12.2 * st.scale));
  if (st.kind === 'alpine_peak' || st.kind === 'mountain_ridge' || st.kind === 'volcano') {
    return [x - s * 0.95, y - s * 1.05, x + s * 0.95, y + s * 0.24];
  }
  if (
    st.kind === 'conifer_cluster' ||
    st.kind === 'deciduous_cluster' ||
    st.kind === 'tropical_cluster'
  ) {
    return [x - s * 0.72, y - s * 0.72, x + s * 0.72, y + s * 0.35];
  }
  return [x - s * 0.65, y - s * 0.35, x + s * 0.65, y + s * 0.28];
}

function stampOverlapsLabelBox(
  st: ReliefStampItem,
  labelExclusionBoxes: readonly BBox[] | undefined,
): boolean {
  if (!labelExclusionBoxes || labelExclusionBoxes.length === 0) return false;
  const sb = getStampVisualWorldBox(st);
  for (let i = 0; i < labelExclusionBoxes.length; i += 1) {
    const lb = labelExclusionBoxes[i];
    if (sb[2] > lb[0] && sb[0] < lb[2] && sb[3] > lb[1] && sb[1] < lb[3]) {
      return true;
    }
  }
  return false;
}

/**
 * Renders hand-drawn copperplate relief stamps onto Canvas 2D with `CANVAS_PATH_CHUNK = 128`
 * subpath batching, frustum culling, Y-band painter depth, label-clearance fading,
 * and nonzero winding only.
 */
export function drawReliefStampsCanvas(
  ctx: CanvasRenderingContext2D,
  layout: ReliefStampLayout,
  theme: ThemeTokens,
  options: DrawReliefStampsCanvasOptions = {},
): void {
  const allStamps = layout.stamps;
  if (!allStamps.length) return;

  const palette = resolveReliefPalette(theme);
  const bounds = options.visibleWorldBounds;
  const includeVeg = options.includeVegetation !== false;
  const labelExclusionBoxes = options.labelExclusionBoxes;
  const hasLabelExclusion = Boolean(labelExclusionBoxes && labelExclusionBoxes.length > 0);
  const safeScale =
    options.viewportScale !== undefined &&
    Number.isFinite(options.viewportScale) &&
    options.viewportScale > 0
      ? options.viewportScale
      : 1;
  const invLineComp = 1 / Math.max(0.75, Math.min(2.2, Math.pow(safeScale, 0.32)));
  const pad = 34;

  // Filter visible stamps (already Y-sorted north-to-south)
  const visible: ReliefStampItem[] = [];
  for (let i = 0; i < allStamps.length; i += 1) {
    const st = allStamps[i];
    if (!includeVeg && isVegetationStampKind(st.kind)) continue;
    if (
      bounds &&
      (st.position[0] < bounds[0] - pad ||
        st.position[0] > bounds[2] + pad ||
        st.position[1] < bounds[1] - pad ||
        st.position[1] > bounds[3] + pad)
    ) {
      continue;
    }
    visible.push(st);
  }
  if (visible.length === 0) return;

  const sink = createCanvasSink(ctx);
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // Process in Y-sorted depth bands of <= 64 stamps so southern landforms overlap northern ones
  // while keeping total Canvas fill/stroke draws ultra-low for locked 60 FPS!
  const BAND_SIZE = 64;
  for (let bandStart = 0; bandStart < visible.length; bandStart += BAND_SIZE) {
    const bandEnd = Math.min(visible.length, bandStart + BAND_SIZE);

    const mountains: ReliefStampItem[] = [];
    const fadedUnderLabel: ReliefStampItem[] = [];

    const hillRearLit: Array<(p: PathSink) => void> = [];
    const hillRearInk: Array<(p: PathSink) => void> = [];
    const hillLit: Array<(p: PathSink) => void> = [];
    const hillShade: Array<(p: PathSink) => void> = [];
    const hillHatch: Array<(p: PathSink) => void> = [];
    const hillInk: Array<(p: PathSink) => void> = [];

    const conRearFill: Array<(p: PathSink) => void> = [];
    const conRearShade: Array<(p: PathSink) => void> = [];
    const conRearInk: Array<(p: PathSink) => void> = [];
    const conFill: Array<(p: PathSink) => void> = [];
    const conShade: Array<(p: PathSink) => void> = [];
    const conInk: Array<(p: PathSink) => void> = [];

    const decFill: Array<(p: PathSink) => void> = [];
    const decShade: Array<(p: PathSink) => void> = [];
    const decHatch: Array<(p: PathSink) => void> = [];
    const decInk: Array<(p: PathSink) => void> = [];

    const troFill: Array<(p: PathSink) => void> = [];
    const troShade: Array<(p: PathSink) => void> = [];
    const troInk: Array<(p: PathSink) => void> = [];

    const duneRearLit: Array<(p: PathSink) => void> = [];
    const duneRearShade: Array<(p: PathSink) => void> = [];
    const duneRearInk: Array<(p: PathSink) => void> = [];
    const duneLit: Array<(p: PathSink) => void> = [];
    const duneInk: Array<(p: PathSink) => void> = [];

    const marshPool: Array<(p: PathSink) => void> = [];
    const marshRipple: Array<(p: PathSink) => void> = [];
    const marshReed: Array<(p: PathSink) => void> = [];

    for (let i = bandStart; i < bandEnd; i += 1) {
      const st = visible[i];
      if (st.kind === 'alpine_peak' || st.kind === 'mountain_ridge' || st.kind === 'volcano') {
        mountains.push(st);
        continue;
      }
      // Softly fade woodland/hill relief stamps that sit directly under an overworld label core box
      if (
        hasLabelExclusion &&
        st.kind !== 'wetland_reeds' &&
        stampOverlapsLabelBox(st, labelExclusionBoxes)
      ) {
        fadedUnderLabel.push(st);
        continue;
      }
      const geom = buildStampGeometry(st);
      switch (st.kind) {
        case 'hill':
          if (geom.rear) {
            hillRearLit.push(geom.rear.litBody);
            hillRearInk.push(geom.rear.inkOutline);
          }
          hillLit.push(geom.litBody);
          if (geom.shadeFace) hillShade.push(geom.shadeFace);
          if (geom.hatchStrokes) hillHatch.push(geom.hatchStrokes);
          hillInk.push(geom.inkOutline);
          break;
        case 'conifer_cluster':
          if (geom.rear) {
            conRearFill.push(geom.rear.litBody);
            if (geom.rear.shadeFace) conRearShade.push(geom.rear.shadeFace);
            conRearInk.push(geom.rear.inkOutline);
          }
          conFill.push(geom.litBody);
          if (geom.shadeFace) conShade.push(geom.shadeFace);
          conInk.push(geom.inkOutline);
          break;
        case 'deciduous_cluster':
          decFill.push(geom.litBody);
          if (geom.shadeFace) decShade.push(geom.shadeFace);
          if (geom.hatchStrokes) decHatch.push(geom.hatchStrokes);
          decInk.push(geom.inkOutline);
          break;
        case 'tropical_cluster':
          troFill.push(geom.litBody);
          if (geom.shadeFace) troShade.push(geom.shadeFace);
          troInk.push(geom.inkOutline);
          break;
        case 'dune_ripple':
          if (geom.rear) {
            duneRearLit.push(geom.rear.litBody);
            if (geom.rear.shadeFace) duneRearShade.push(geom.rear.shadeFace);
            duneRearInk.push(geom.rear.inkOutline);
          }
          duneLit.push(geom.litBody);
          duneInk.push(geom.inkOutline);
          break;
        case 'wetland_reeds':
          marshPool.push(geom.litBody);
          if (geom.accentStrokes) marshRipple.push(geom.accentStrokes);
          marshReed.push(geom.inkOutline);
          break;
      }
    }

    const baseAlpha = theme.isDark ? 0.86 : 0.88;
    const fineW = 0.64 * invLineComp;
    const inkW = 0.86 * invLineComp;

    // 1. Wetlands & Dunes (flat ground features first, rear dune complete before foreground dune)
    flushFillBatch(ctx, sink, marshPool, palette.marshWater, theme.isDark ? 0.24 : 0.28);
    flushStrokeBatch(ctx, sink, marshRipple, palette.marshWater, 0.9 * invLineComp, 0.76);
    flushStrokeBatch(ctx, sink, marshReed, palette.marshReed, 0.95 * invLineComp, 0.84);

    flushFillBatch(ctx, sink, duneRearLit, palette.duneLit, 0.84);
    flushFillBatch(ctx, sink, duneRearShade, palette.duneShade, 0.52);
    flushStrokeBatch(ctx, sink, duneRearInk, palette.duneStroke, 0.9 * invLineComp, 0.72);
    flushFillBatch(ctx, sink, duneLit, palette.duneLit, 0.88);
    flushStrokeBatch(ctx, sink, duneInk, palette.duneStroke, 0.92 * invLineComp, 0.74);

    // 2. Foothills (rear dome complete before foreground dome -> 0 crossing arcs)
    flushFillBatch(ctx, sink, hillRearLit, palette.hillLit, 0.72);
    flushStrokeBatch(ctx, sink, hillRearInk, palette.inkSoft, 0.82 * invLineComp, 0.6);
    flushFillBatch(ctx, sink, hillLit, palette.hillLit, 0.78);
    flushFillBatch(ctx, sink, hillShade, palette.hillShade, 0.48);
    flushStrokeBatch(ctx, sink, hillHatch, palette.inkSoft, fineW, 0.4);
    flushStrokeBatch(ctx, sink, hillInk, palette.inkSoft, 0.86 * invLineComp, 0.66);

    // 3. Woodland clusters (Conifer rear->front, Deciduous, Tropical)
    flushFillBatch(ctx, sink, conRearFill, palette.coniferFill, 0.9);
    flushFillBatch(ctx, sink, conRearShade, palette.coniferShade, 0.58);
    flushStrokeBatch(ctx, sink, conRearInk, palette.coniferStroke, 0.82 * invLineComp, 0.76);
    flushFillBatch(ctx, sink, conFill, palette.coniferFill, 0.92);
    flushFillBatch(ctx, sink, conShade, palette.coniferShade, 0.58);
    flushStrokeBatch(ctx, sink, conInk, palette.coniferStroke, 0.84 * invLineComp, 0.78);

    flushFillBatch(ctx, sink, decFill, palette.deciduousFill, baseAlpha * 0.9);
    flushFillBatch(ctx, sink, decShade, palette.deciduousShade, baseAlpha * 0.54);
    flushStrokeBatch(ctx, sink, decHatch, palette.deciduousStroke, fineW, 0.44);
    flushStrokeBatch(ctx, sink, decInk, palette.deciduousStroke, 0.86 * invLineComp, 0.78);

    flushFillBatch(ctx, sink, troFill, palette.tropicalFill, baseAlpha * 0.86);
    flushFillBatch(ctx, sink, troShade, palette.tropicalShade, baseAlpha * 0.52);
    flushStrokeBatch(ctx, sink, troInk, palette.tropicalStroke, 0.88 * invLineComp, 0.8);

    // 3b. Softly faded hills/woodlands/dunes under active overworld label core boxes (`alpha * 0.28`)
    for (let f = 0; f < fadedUnderLabel.length; f += 1) {
      const st = fadedUnderLabel[f];
      const geom = buildStampGeometry(st);
      const fillCol =
        st.kind === 'hill'
          ? palette.hillLit
          : st.kind === 'conifer_cluster'
            ? palette.coniferFill
            : st.kind === 'deciduous_cluster'
              ? palette.deciduousFill
              : st.kind === 'tropical_cluster'
                ? palette.tropicalFill
                : palette.duneLit;
      const strokeCol =
        st.kind === 'hill'
          ? palette.inkSoft
          : st.kind === 'conifer_cluster'
            ? palette.coniferStroke
            : st.kind === 'deciduous_cluster'
              ? palette.deciduousStroke
              : st.kind === 'tropical_cluster'
                ? palette.tropicalStroke
                : palette.duneStroke;
      ctx.fillStyle = fillCol;
      ctx.globalAlpha = baseAlpha * LABEL_OVERLAP_FADE;
      ctx.beginPath();
      if (geom.rear) geom.rear.litBody(sink);
      geom.litBody(sink);
      ctx.fill();
      ctx.strokeStyle = strokeCol;
      ctx.lineWidth = 0.82 * invLineComp;
      ctx.globalAlpha = 0.72 * LABEL_OVERLAP_FADE;
      ctx.beginPath();
      if (geom.rear) geom.rear.inkOutline(sink);
      geom.inkOutline(sink);
      ctx.stroke();
    }

    // 4. Mountain Ridges, Alpine Peaks & Volcanoes:
    // Softened copperplate opacity strictly controlled in 0.62–0.78 range (faded by 0.28 under label core boxes),
    // with delicate light copperplate smoke wisps on volcanoes.
    const mtnLitAlpha = theme.isDark ? 0.74 : 0.76;
    const mtnShadeAlpha = theme.isDark ? 0.62 : 0.64;
    const mtnSnowAlpha = theme.isDark ? 0.66 : 0.76;
    const mtnInkAlpha = theme.isDark ? 0.68 : 0.7;
    const volcLitAlpha = theme.isDark ? 0.72 : 0.74;
    const volcInkAlpha = theme.isDark ? 0.68 : 0.72;
    for (let m = 0; m < mountains.length; m += 1) {
      const st = mountains[m];
      const fade =
        hasLabelExclusion && stampOverlapsLabelBox(st, labelExclusionBoxes)
          ? LABEL_OVERLAP_FADE
          : 1;

      if (st.kind === 'volcano') {
        const vGeom = buildStampGeometry(st);
        ctx.fillStyle = palette.volcanoLit;
        ctx.globalAlpha = volcLitAlpha * fade;
        ctx.beginPath();
        vGeom.litBody(sink);
        ctx.fill();

        if (vGeom.shadeFace) {
          ctx.fillStyle = palette.volcanoShade;
          ctx.globalAlpha = 0.62 * fade;
          ctx.beginPath();
          vGeom.shadeFace(sink);
          ctx.fill();
        }
        if (vGeom.snowCap) {
          ctx.fillStyle = palette.volcanoCrater;
          ctx.globalAlpha = 0.74 * fade;
          ctx.beginPath();
          vGeom.snowCap(sink);
          ctx.fill();
        }
        if (vGeom.hatchStrokes) {
          ctx.strokeStyle = palette.inkSoft;
          ctx.lineWidth = fineW;
          ctx.globalAlpha = 0.38 * fade;
          ctx.beginPath();
          vGeom.hatchStrokes(sink);
          ctx.stroke();
        }
        if (vGeom.accentStrokes) {
          ctx.strokeStyle = palette.volcanoPlume;
          ctx.lineWidth = 0.68 * invLineComp;
          ctx.globalAlpha = 0.34 * fade;
          ctx.beginPath();
          vGeom.accentStrokes(sink);
          ctx.stroke();
        }
        ctx.strokeStyle = palette.ink;
        ctx.lineWidth = inkW;
        ctx.globalAlpha = volcInkAlpha * fade;
        ctx.beginPath();
        vGeom.inkOutline(sink);
        ctx.stroke();
        continue;
      }

      const layers = buildMountainLayers(st);
      for (let li = 0; li < layers.length; li += 1) {
        const layer = layers[li];
        ctx.fillStyle = palette.mtnLit;
        ctx.globalAlpha = mtnLitAlpha * fade;
        ctx.beginPath();
        layer.litBody(sink);
        ctx.fill();

        if (layer.shadeFace) {
          ctx.fillStyle = palette.mtnShade;
          ctx.globalAlpha = mtnShadeAlpha * fade;
          ctx.beginPath();
          layer.shadeFace(sink);
          ctx.fill();
        }
        if (layer.snowCap) {
          ctx.fillStyle = palette.mtnSnow;
          ctx.globalAlpha = mtnSnowAlpha * fade;
          ctx.beginPath();
          layer.snowCap(sink);
          ctx.fill();
        }
        if (layer.hatchStrokes) {
          ctx.strokeStyle = palette.inkSoft;
          ctx.lineWidth = fineW;
          ctx.globalAlpha = 0.38 * fade;
          ctx.beginPath();
          layer.hatchStrokes(sink);
          ctx.stroke();
        }
        ctx.strokeStyle = palette.ink;
        ctx.lineWidth = inkW;
        ctx.globalAlpha = mtnInkAlpha * fade;
        ctx.beginPath();
        layer.inkOutline(sink);
        ctx.stroke();
      }
    }
  }

  ctx.restore();
}

/* -------------------------------------------------------------------------- */
/* Headless True-Vector SVG Builder (<g id="layer-relief-stamps">)            */
/* -------------------------------------------------------------------------- */

function createSvgFormatter(precision: number): (n: number) => string {
  const digits = Math.max(0, Math.min(4, Math.round(precision)));
  return (n: number): string => {
    if (!Number.isFinite(n)) return '0';
    const fixed = n.toFixed(digits);
    const trimmed = digits > 0 ? fixed.replace(/\.?0+$/, '') : fixed;
    return trimmed === '-0' || trimmed === '' ? '0' : trimmed;
  };
}

function recordSvgPath(
  emitter: ((p: PathSink) => void) | undefined,
  fmt: (n: number) => string,
): string {
  if (!emitter) return '';
  let d = '';
  const sink: PathSink = {
    moveTo(x, y) {
      d += `M${fmt(x)},${fmt(y)}`;
    },
    lineTo(x, y) {
      d += `L${fmt(x)},${fmt(y)}`;
    },
    quadTo(cpx, cpy, x, y) {
      d += `Q${fmt(cpx)},${fmt(cpy)} ${fmt(x)},${fmt(y)}`;
    },
    cubicTo(cp1x, cp1y, cp2x, cp2y, x, y) {
      d += `C${fmt(cp1x)},${fmt(cp1y)} ${fmt(cp2x)},${fmt(cp2y)} ${fmt(x)},${fmt(y)}`;
    },
    close() {
      d += 'Z';
    },
  };
  emitter(sink);
  return d;
}

/**
 * Emits a self-contained true-vector `<g id="layer-relief-stamps">` SVG fragment
 * with curved Bézier copperplate geometry, theme-harmonized muted pigments, and nonzero winding only.
 */
export function buildReliefStampsSvg(
  layout: ReliefStampLayout,
  theme: ThemeTokens,
  options: BuildReliefStampsSvgOptions = {},
): string {
  const fmt = createSvgFormatter(options.precision ?? 1);
  const palette = resolveReliefPalette(theme);
  const includeVeg = options.includeVegetation !== false;
  const clipAttr = options.clipPathAttr ? ` ${options.clipPathAttr.trim()}` : '';

  const parts: string[] = [];
  const mtnLitAlpha = theme.isDark ? '0.74' : '0.76';
  const mtnShadeAlpha = theme.isDark ? '0.62' : '0.64';
  const mtnSnowAlpha = theme.isDark ? '0.66' : '0.76';
  const mtnInkAlpha = theme.isDark ? '0.68' : '0.7';
  const volcLitAlpha = theme.isDark ? '0.72' : '0.74';
  const volcInkAlpha = theme.isDark ? '0.68' : '0.72';

  for (let i = 0; i < layout.stamps.length; i += 1) {
    const st = layout.stamps[i];
    if (!includeVeg && isVegetationStampKind(st.kind)) continue;

    if (st.kind === 'volcano') {
      const vGeom = buildStampGeometry(st);
      const litD = recordSvgPath(vGeom.litBody, fmt);
      const shadeD = recordSvgPath(vGeom.shadeFace, fmt);
      const craterD = recordSvgPath(vGeom.snowCap, fmt);
      const hatchD = recordSvgPath(vGeom.hatchStrokes, fmt);
      const plumeD = recordSvgPath(vGeom.accentStrokes, fmt);
      const inkD = recordSvgPath(vGeom.inkOutline, fmt);

      if (litD) parts.push(`<path data-stamp-kind="volcano" d="${litD}" fill="${palette.volcanoLit}" fill-opacity="${volcLitAlpha}"/>`);
      if (shadeD) {
        parts.push(`<path d="${shadeD}" fill="${palette.volcanoShade}" fill-opacity="0.62"/>`);
      }
      if (craterD) {
        parts.push(`<path d="${craterD}" fill="${palette.volcanoCrater}" fill-opacity="0.74"/>`);
      }
      if (hatchD) {
        parts.push(
          `<path d="${hatchD}" fill="none" stroke="${palette.inkSoft}" stroke-opacity="0.38" stroke-width="0.64" stroke-linecap="round"/>`,
        );
      }
      if (plumeD) {
        parts.push(
          `<path d="${plumeD}" fill="none" stroke="${palette.volcanoPlume}" stroke-opacity="0.34" stroke-width="0.68" stroke-linecap="round"/>`,
        );
      }
      if (inkD) {
        parts.push(
          `<path d="${inkD}" fill="none" stroke="${palette.ink}" stroke-opacity="${volcInkAlpha}" stroke-width="0.86" stroke-linecap="round" stroke-linejoin="round"/>`,
        );
      }
      continue;
    }

    if (st.kind === 'alpine_peak' || st.kind === 'mountain_ridge') {
      const layers = buildMountainLayers(st);
      for (let li = 0; li < layers.length; li += 1) {
        const layer = layers[li];
        const litD = recordSvgPath(layer.litBody, fmt);
        const shadeD = recordSvgPath(layer.shadeFace, fmt);
        const snowD = recordSvgPath(layer.snowCap, fmt);
        const hatchD = recordSvgPath(layer.hatchStrokes, fmt);
        const inkD = recordSvgPath(layer.inkOutline, fmt);

        if (litD) parts.push(`<path d="${litD}" fill="${palette.mtnLit}" fill-opacity="${mtnLitAlpha}"/>`);
        if (shadeD) {
          parts.push(`<path d="${shadeD}" fill="${palette.mtnShade}" fill-opacity="${mtnShadeAlpha}"/>`);
        }
        if (snowD) {
          parts.push(`<path d="${snowD}" fill="${palette.mtnSnow}" fill-opacity="${mtnSnowAlpha}"/>`);
        }
        if (hatchD) {
          parts.push(
            `<path d="${hatchD}" fill="none" stroke="${palette.inkSoft}" stroke-opacity="0.38" stroke-width="0.64" stroke-linecap="round"/>`,
          );
        }
        if (inkD) {
          parts.push(
            `<path d="${inkD}" fill="none" stroke="${palette.ink}" stroke-opacity="${mtnInkAlpha}" stroke-width="0.86" stroke-linecap="round" stroke-linejoin="round"/>`,
          );
        }
      }
      continue;
    }

    const geom = buildStampGeometry(st);
    const litD = recordSvgPath(geom.litBody, fmt);
    const shadeD = recordSvgPath(geom.shadeFace, fmt);
    const hatchD = recordSvgPath(geom.hatchStrokes, fmt);
    const accentD = recordSvgPath(geom.accentStrokes, fmt);
    const inkD = recordSvgPath(geom.inkOutline, fmt);

    if (st.kind === 'hill') {
      if (geom.rear) {
        const rLitD = recordSvgPath(geom.rear.litBody, fmt);
        const rInkD = recordSvgPath(geom.rear.inkOutline, fmt);
        if (rLitD) parts.push(`<path d="${rLitD}" fill="${palette.hillLit}" fill-opacity="0.78"/>`);
        if (rInkD) {
          parts.push(
            `<path d="${rInkD}" fill="none" stroke="${palette.inkSoft}" stroke-opacity="0.66" stroke-width="0.88" stroke-linecap="round"/>`,
          );
        }
      }
      if (litD) parts.push(`<path d="${litD}" fill="${palette.hillLit}" fill-opacity="0.86"/>`);
      if (shadeD) parts.push(`<path d="${shadeD}" fill="${palette.hillShade}" fill-opacity="0.52"/>`);
      if (hatchD) {
        parts.push(
          `<path d="${hatchD}" fill="none" stroke="${palette.inkSoft}" stroke-opacity="0.46" stroke-width="0.7" stroke-linecap="round"/>`,
        );
      }
      if (inkD) {
        parts.push(
          `<path d="${inkD}" fill="none" stroke="${palette.inkSoft}" stroke-opacity="0.74" stroke-width="0.94" stroke-linecap="round"/>`,
        );
      }
    } else if (st.kind === 'conifer_cluster') {
      if (geom.rear) {
        const rLitD = recordSvgPath(geom.rear.litBody, fmt);
        const rShadeD = recordSvgPath(geom.rear.shadeFace, fmt);
        const rInkD = recordSvgPath(geom.rear.inkOutline, fmt);
        if (rLitD) parts.push(`<path d="${rLitD}" fill="${palette.coniferFill}" fill-opacity="0.95"/>`);
        if (rShadeD) parts.push(`<path d="${rShadeD}" fill="${palette.coniferShade}" fill-opacity="0.62"/>`);
        if (rInkD) {
          parts.push(
            `<path d="${rInkD}" fill="none" stroke="${palette.coniferStroke}" stroke-opacity="0.8" stroke-width="0.86" stroke-linecap="round" stroke-linejoin="round"/>`,
          );
        }
      }
      if (litD) parts.push(`<path d="${litD}" fill="${palette.coniferFill}" fill-opacity="0.97"/>`);
      if (shadeD) parts.push(`<path d="${shadeD}" fill="${palette.coniferShade}" fill-opacity="0.62"/>`);
      if (inkD) {
        parts.push(
          `<path d="${inkD}" fill="none" stroke="${palette.coniferStroke}" stroke-opacity="0.82" stroke-width="0.88" stroke-linecap="round" stroke-linejoin="round"/>`,
        );
      }
    } else if (st.kind === 'deciduous_cluster') {
      if (litD) parts.push(`<path d="${litD}" fill="${palette.deciduousFill}" fill-opacity="0.86"/>`);
      if (shadeD) parts.push(`<path d="${shadeD}" fill="${palette.deciduousShade}" fill-opacity="0.52"/>`);
      if (hatchD) {
        parts.push(
          `<path d="${hatchD}" fill="none" stroke="${palette.deciduousStroke}" stroke-opacity="0.48" stroke-width="0.7" stroke-linecap="round"/>`,
        );
      }
      if (inkD) {
        parts.push(
          `<path d="${inkD}" fill="none" stroke="${palette.deciduousStroke}" stroke-opacity="0.82" stroke-width="0.92" stroke-linecap="round" stroke-linejoin="round"/>`,
        );
      }
    } else if (st.kind === 'tropical_cluster') {
      if (litD) parts.push(`<path d="${litD}" fill="${palette.tropicalFill}" fill-opacity="0.82"/>`);
      if (shadeD) parts.push(`<path d="${shadeD}" fill="${palette.tropicalShade}" fill-opacity="0.5"/>`);
      if (inkD) {
        parts.push(
          `<path d="${inkD}" fill="none" stroke="${palette.tropicalStroke}" stroke-opacity="0.84" stroke-width="0.94" stroke-linecap="round" stroke-linejoin="round"/>`,
        );
      }
    } else if (st.kind === 'dune_ripple') {
      if (geom.rear) {
        const rLitD = recordSvgPath(geom.rear.litBody, fmt);
        const rShadeD = recordSvgPath(geom.rear.shadeFace, fmt);
        const rInkD = recordSvgPath(geom.rear.inkOutline, fmt);
        if (rLitD) parts.push(`<path d="${rLitD}" fill="${palette.duneLit}" fill-opacity="0.88"/>`);
        if (rShadeD) parts.push(`<path d="${rShadeD}" fill="${palette.duneShade}" fill-opacity="0.56"/>`);
        if (rInkD) {
          parts.push(
            `<path d="${rInkD}" fill="none" stroke="${palette.duneStroke}" stroke-opacity="0.76" stroke-width="0.96" stroke-linecap="round"/>`,
          );
        }
      }
      if (litD) parts.push(`<path d="${litD}" fill="${palette.duneLit}" fill-opacity="0.94"/>`);
      if (inkD) {
        parts.push(
          `<path d="${inkD}" fill="none" stroke="${palette.duneStroke}" stroke-opacity="0.78" stroke-width="0.98" stroke-linecap="round"/>`,
        );
      }
    } else {
      // wetland_reeds
      if (litD) {
        parts.push(
          `<path d="${litD}" fill="${palette.marshWater}" fill-opacity="${theme.isDark ? '0.24' : '0.28'}"/>`,
        );
      }
      if (accentD) {
        parts.push(
          `<path d="${accentD}" fill="none" stroke="${palette.marshWater}" stroke-opacity="0.76" stroke-width="0.9" stroke-linecap="round"/>`,
        );
      }
      if (inkD) {
        parts.push(
          `<path d="${inkD}" fill="none" stroke="${palette.marshReed}" stroke-opacity="0.84" stroke-width="0.95" stroke-linecap="round"/>`,
        );
      }
    }
  }

  return `<g id="layer-relief-stamps" data-stamp-count="${layout.stamps.length}"${clipAttr}>${parts.join('')}</g>`;
}
