/**
 * World Map Studio — Layered Offscreen-Cached Canvas 2D Map Renderer
 *
 * Pure TypeScript, zero React dependencies.
 * Architecture:
 *   - Layer A (Pure Geography Offscreen Cache):
 *       Keyed strictly on `(geographyRevision, theme.id, geoVisibilityMask, bucket, size, background)`.
 *       Editing city names, annotations, routes, or even painting realm borders NEVER busts Layer A.
 *       Includes NW (315°) Voronoi hillshade relief, soft topographic contour lines (`theme.land.contourLine`),
 *       ocean bathymetry, multi-ring coastal ripples, clipped biomes, and procedural paper texture.
 *   - Layer B (Political Realms Offscreen Cache):
 *       Keyed strictly on `(politicalRevision, geographyRevision, theme.id, bucket, size)`.
 *       Uses `resolveRealmPaletteColor` & `resolveRealmBorderColor` with theme-tailored watercolor /
 *       grand-strategy inner borders / tactical glow.
 *   - High-Zoom Detail Viewport Cache (`scale > 2.0`):
 *       Dynamically caches visible world bounds + 15% margin at true `scale * dpr` resolution
 *       with cell frustum culling, paired with crisp native-vector water, coastlines, borders,
 *       feature symbols, routes, and italic river labels so 3x–6x zoom stays razor-sharp at 60 FPS.
 */

import {
  type BathymetryZone,
  type BBox,
  type LayerVisibility,
  type MapScaleConfig,
  type OnionSkinConfig,
  type RenderScene,
  type RenderedBiomeCell,
  type RenderedCoastline,
  type RenderedProvince,
  type RenderedRealm,
  type RenderedRiver,
  type SettlementEntity,
  type StreetLayoutScene,
  type ThemeTokens,
  type TransientOverlayPin,
  type Vec2,
  type VerticalPortal,
  type ViewportTransform,
  type ZLayer,
  type ZLayerKind,
} from '../schema';
import { createDefaultLayerVisibility } from '../schema/types';
import {
  drawBackdropToContext,
  hasRenderableBackdrop,
  resolveBackdropBounds,
  type CanvasBackdropSource,
} from './backdropRenderer';
import { computeRouteScaleComp, drawRoutes } from './drawRoutes';
import {
  drawStreetLayoutBoundaryAnchors,
  getStreetLayoutBackdropColor,
  isUnderworldStreetLayout,
  renderStreetLayoutOnionSkinToContext,
  renderStreetLayoutToContext,
} from './drawStreetLayout';
import {
  collectFarmlandFurrows,
  drawAnnotationMarker,
  drawBoundaryAnchors,
  drawCompassRose,
  drawMapFrameAndVignette,
  drawOverlayPin,
  drawRiverLabels,
  drawScaleBar,
  drawSettlementIcon,
  resolveAnnotationBadgeKind,
  resolveRealmBorderColor,
  resolveRealmPaletteColor,
  selectContourElevationLabels,
} from './drawSymbols';
import {
  buildReliefStampLayout,
  drawReliefStampsCanvas,
  shouldRenderReliefStamps,
} from './reliefStamps';
import {
  getLabelLetterSpacing,
  layoutVisibleLabels,
  type PositionedLabel,
} from './labels';
import { getStreetLayoutRevision } from '../schema/revision';
import {
  filterStreetLayoutBoundaryAnchors,
  filterStreetLayoutRoutes,
  resolveLabelColor,
  resolveLabelFontFamily,
} from './renderShared';
import { resolveStreetZoomLod } from './streetLayoutGeometry';
import {
  computeScaleBarMetrics,
  getVisibleWorldBounds,
  getZoomLodTier,
  ZOOM_LOD_THRESHOLDS,
  type ZoomLodTier,
} from './viewport';

export { resolveLabelColor, resolveLabelFontFamily };

export interface CanvasSafeInsets {
  top?: number;
  right?: number;
  bottom?: number;
  left?: number;
}

export interface CanvasOnionSkinOptions extends Partial<OnionSkinConfig> {
  enabled: boolean;
  /** Reference layer overlay opacity in [0, 0.6] (default 0.25). */
  opacity?: number;
  /** Explicit reference Z-layer kind (defaults to `'surface'`). */
  targetZLayerKind?: ZLayerKind;
  /** Optional reference Z-layer entity payload (e.g. 1F when editing 2F/B1). */
  referenceLayer?: ZLayer | null;
}

export interface CanvasRenderOptions {
  visibility?: Partial<LayerVisibility>;
  viewport: ViewportTransform;
  selectedEntityId?: string | null;
  highlightedEntityIds?: ReadonlySet<string>;
  highlightColors?: ReadonlyMap<string, string>;
  overlays?: readonly TransientOverlayPin[];
  scaleConfig?: MapScaleConfig;
  /** Device pixel ratio (defaults to window.devicePixelRatio or 1). */
  devicePixelRatio?: number;
  /** Override background: 'theme' (default), 'transparent', or a CSS color string. */
  background?: 'theme' | 'transparent' | string;
  /**
   * When false (default in interactive studio UI), settlements, labels, annotations,
   * and overlay pins are delegated to the crisp lightweight <svg> overlay layer.
   * When true (used in PNG export or pure canvas mode), everything is painted on Canvas.
   */
  renderInteractiveOnCanvas?: boolean;
  /** Controls screen-space decorations (vignette, bottom-left scale bar & compass). */
  drawScreenDecorations?: boolean;
  /** Placement of compass & scale bar ('bottom-left' avoids bottom-right zoom capsule). */
  decorationLayout?: 'bottom-left' | 'corners';
  /** Optional UI chrome safe insets (CSS px) to keep live screen decorations clear of floating panels. */
  safeInsets?: CanvasSafeInsets;
  /** Show cartographic frame border on live viewport. */
  showFrame?: boolean;
  /** When true (e.g. PNG export), renders full detail without overview LOD hiding. */
  disableLodFiltering?: boolean;
  /**
   * Optional ultra-HD backdrop image & 512px tile pyramid source (callback-injected;
   * zero IndexedDB coupling in the renderer).
   */
  backdropSource?: CanvasBackdropSource | null;
  /** Active vertical Z-layer kind (`'surface'` default, `'bathymetry'`, `'subterranean'`, `'sky'`, `'floor'`). */
  activeZLayerKind?: ZLayerKind;
  /** Optional active non-surface Z-layer entity payload (annotations/settlements/routes). */
  activeZLayer?: ZLayer | null;
  /** Optional onion-skin translucent reference layer overlay (`opacity` clamped to 0..0.6). */
  onionSkin?: CanvasOnionSkinOptions | null;
  /** Optional explicit zoom scale for street-layout LOD selection (decoupled from transform scale on 2x/4x PNG exports; REND-02). */
  lodZoom?: number;
  /** Optional vertical portal markers connecting Z-layers (stairs, dive sites, cave mouths, sky docks). */
  verticalPortals?: readonly VerticalPortal[];
}

export interface MapCanvasRendererStats {
  geoCacheBuildCount: number;
  politicalCacheBuildCount: number;
  detailCacheBuildCount: number;
  frameCount: number;
  lastGeoCacheKey: string;
  lastPoliticalCacheKey: string;
}

const DEFAULT_SCALE_CONFIG: MapScaleConfig = {
  units: 'km',
  unitsPerLogicalUnit: 2.5,
};

const MAX_CACHE_DIMENSION = 3200;
const MAX_DETAIL_CACHE_DIMENSION = 2400;
const MAX_STREET_DETAIL_CACHE_DIMENSION = 3072;
const DETAIL_VIEWPORT_MARGIN_RATIO = 0.15;
const CONTOUR_BANDS = [0.22, 0.45, 0.68, 0.84] as const;
const BATHYMETRY_ABYSSAL_BG = '#071130';

interface DerivedTerrainCache {
  /** Signed NW (315°) hillshade value per cell index in [-1, 1]; >0 sunlit, <0 shaded. */
  hillshade: Float32Array;
  /** Topographic contour line segments along Voronoi edges separating elevation bands. */
  contourSegments: Array<[Vec2, Vec2]>;
}

const derivedTerrainWeakCache = new WeakMap<RenderScene, DerivedTerrainCache>();

function mergeVisibility(partial?: Partial<LayerVisibility>): LayerVisibility {
  return {
    ...createDefaultLayerVisibility(),
    ...(partial ?? {}),
  };
}

function getGeographyRevision(scene: RenderScene): number {
  return scene.geographyRevision ?? scene.revision;
}

function getPoliticalRevision(scene: RenderScene): number {
  return scene.politicalRevision ?? scene.revision;
}

/** Layer A mask strictly captures geography-only toggles (never realms/routes/settlements/labels). */
function computeGeoLayerMask(vis: LayerVisibility): number {
  let mask = 0;
  if (vis.terrain) mask |= 1 << 0;
  if (vis.biomes) mask |= 1 << 1;
  if (vis.water) mask |= 1 << 2;
  if (vis.grid) mask |= 1 << 3;
  if (vis.contours === true) mask |= 1 << 4;
  if (vis.hypsometric === true) mask |= 1 << 5;
  if (vis.vegetation !== false) mask |= 1 << 6;
  if (vis.farmland !== false) mask |= 1 << 7;
  if (vis.reliefStamps === true) mask |= 1 << 8;
  if (vis.reliefStamps === false) mask |= 1 << 9;
  return mask;
}

const HYPSOMETRIC_BAND_THRESHOLDS = [0.08, 0.18, 0.3, 0.44, 0.58, 0.72, 0.86] as const;

const HYPSOMETRIC_PALETTES: Record<ThemeTokens['id'], readonly string[]> = {
  'modern-atlas': [
    '#7bb87a',
    '#9ecc84',
    '#cad98b',
    '#e5cf86',
    '#d8ae6e',
    '#b98356',
    '#9b8373',
    '#eef4f8',
  ],
  'parchment-fantasy': [
    '#9ab58a',
    '#b6c794',
    '#d7d699',
    '#e5c988',
    '#d2a871',
    '#b4825b',
    '#a89684',
    '#f4f0e6',
  ],
  'dark-tactical': [
    '#1e453b',
    '#275743',
    '#3d6644',
    '#5c663e',
    '#6e5739',
    '#6b473a',
    '#646b7a',
    '#9fb4c8',
  ],
  'tracing-overlay': [
    '#34a867',
    '#66c27a',
    '#c8cc5c',
    '#e4a83b',
    '#dc7830',
    '#b8452a',
    '#7c2d52',
    '#f3e8ff',
  ],
};

/**
 * Classifies a land cell's normalized elevation above `seaLevel` into one of 8 classic
 * cartographic hypsometric elevation bands (`0` lowland green -> `7` alpine snow peak).
 */
export function resolveHypsometricBandIndex(
  elevation: number,
  seaLevel: number,
): number {
  const range = Math.max(0.15, 1 - seaLevel);
  const rel = clamp((elevation - seaLevel) / range, 0, 1);
  for (let i = 0; i < HYPSOMETRIC_BAND_THRESHOLDS.length; i += 1) {
    if (rel < HYPSOMETRIC_BAND_THRESHOLDS[i]) return i;
  }
  return HYPSOMETRIC_BAND_THRESHOLDS.length;
}

/**
 * Returns the 8-band hypsometric land elevation palette harmonized for the active theme.
 */
export function getHypsometricLandPalette(theme: ThemeTokens): readonly string[] {
  return HYPSOMETRIC_PALETTES[theme.id] ?? HYPSOMETRIC_PALETTES['modern-atlas'];
}

/**
 * Resolves the hypsometric elevation tint color for a land cell.
 */
export function resolveHypsometricLandColor(
  elevation: number,
  seaLevel: number,
  theme: ThemeTokens,
): string {
  const palette = getHypsometricLandPalette(theme);
  const band = resolveHypsometricBandIndex(elevation, seaLevel);
  return palette[band] ?? palette[0];
}

/**
 * Shared pure elevation-band contour color resolver used identically by Canvas 2D and SVG.
 * Provides instant "1-second high-vs-low" visual legibility across all 4 themes & backdrops:
 *   - <= 300m  : vivid emerald lowland green
 *   - <= 750m  : warm amber foothill gold
 *   - <= 1600m : rich burnt ochre / highland orange
 *   - <= 2700m : deep terracotta crimson-brown
 *   - > 2700m  : alpine plum-brown / snow-ridge high-contrast
 */
export function resolveElevationContourColor(
  elevationMeters: number,
  isDark: boolean,
): string {
  const m = Number.isFinite(elevationMeters) ? elevationMeters : 0;
  if (m <= 300) return isDark ? '#4ade80' : '#2d8a56';
  if (m <= 750) return isDark ? '#fbbf24' : '#c98818';
  if (m <= 1600) return isDark ? '#fb923c' : '#c9581a';
  if (m <= 2700) return isDark ? '#f87171' : '#8e2a1b';
  return isDark ? '#f0abfc' : '#5a1e46';
}

/**
 * Shared pure ocean isobath contour color resolver (graduated shallow-to-trench marine blues)
 * used identically by Canvas 2D and SVG.
 */
export function resolveBathymetryContourColor(
  depthMeters: number,
  isDark: boolean,
): string {
  const d = Number.isFinite(depthMeters) ? Math.abs(depthMeters) : 0;
  if (d <= 400) return isDark ? '#7dd3fc' : '#38bdf8';
  if (d <= 1200) return isDark ? '#38bdf8' : '#0284c7';
  if (d <= 2400) return isDark ? '#60a5fa' : '#1d4ed8';
  return isDark ? '#818cf8' : '#1e3a8a';
}

function applyBackdropRectClip(
  ctx: CanvasRenderingContext2D,
  bounds: BBox,
): void {
  ctx.save();
  ctx.beginPath();
  ctx.rect(
    bounds[0],
    bounds[1],
    Math.max(0, bounds[2] - bounds[0]),
    Math.max(0, bounds[3] - bounds[1]),
  );
  ctx.clip();
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

/**
 * Classifies a marine cell into one of the 5 canonical bathymetric depth zones.
 * Prefers engine-computed `cell.bathymetryZone` and falls back to normalized depth calculation.
 */
export function resolveCellBathymetryZone(
  cell: RenderedBiomeCell,
  seaLevel: number,
): BathymetryZone {
  if (cell.bathymetryZone) {
    return cell.bathymetryZone;
  }
  const depth =
    cell.waterDepthNormalized !== undefined && Number.isFinite(cell.waterDepthNormalized)
      ? clamp(cell.waterDepthNormalized, 0, 1)
      : clamp((seaLevel - cell.elevation) / Math.max(seaLevel, 0.05), 0, 1);
  if (depth < 0.14) return 'shoal';
  if (depth < 0.34) return 'shelf';
  if (depth < 0.58) return 'slope';
  if (depth < 0.82) return 'basin';
  return 'trench';
}

/**
 * Returns the 5-step bathymetric ocean palette for either:
 *   - `'surface'`: elegant low-saturation marine depth steps that recede behind land & realms
 *   - `'bathymetry'`: vivid high-distinction seabed depth bands (shoal emerald-aqua -> trench midnight)
 *   - `'hypsometric'`: rich classic physical-atlas deep-to-shallow ocean blues
 * Shared between Canvas 2D renderer and Headless 10-layer SVG exporter.
 */
export function getBathymetryZonePalette(
  theme: ThemeTokens,
  mode: 'surface' | 'bathymetry' | 'hypsometric' = 'surface',
): Record<BathymetryZone, string> {
  if (mode === 'bathymetry') {
    return {
      shoal: '#2dd4bf',
      shelf: '#0ea5e9',
      slope: '#1d5fa7',
      basin: '#142d6b',
      trench: '#071130',
    };
  }

  if (mode === 'hypsometric') {
    if (theme.isDark) {
      return {
        shoal: '#1c5382',
        shelf: '#143f69',
        slope: '#0e2d50',
        basin: '#091f3b',
        trench: '#051226',
      };
    }
    return {
      shoal: '#9bd4eb',
      shelf: '#65b0d8',
      slope: '#3b87bd',
      basin: '#236197',
      trench: '#13416e',
    };
  }

  switch (theme.id) {
    case 'modern-atlas':
      return {
        shoal: '#93c8e2',
        shelf: '#69a7cd',
        slope: '#4686b4',
        basin: '#2d6694',
        trench: '#1c4a73',
      };
    case 'dark-tactical':
      return {
        shoal: '#173558',
        shelf: '#102744',
        slope: '#0b1d36',
        basin: '#081426',
        trench: '#050b16',
      };
    case 'tracing-overlay':
      return {
        shoal: '#f6f9fc',
        shelf: '#eef4f8',
        slope: '#e5edf3',
        basin: '#dce6ef',
        trench: '#d2dee9',
      };
    default:
      // parchment-fantasy: vintage muted sea-glass bathymetry
      return {
        shoal: '#cfe1df',
        shelf: '#bccfd1',
        slope: '#a6bec5',
        basin: '#93aeb8',
        trench: '#829da9',
      };
  }
}

function resolveActiveZLayerKind(
  options: Pick<CanvasRenderOptions, 'activeZLayerKind' | 'activeZLayer'>,
  scene: RenderScene,
): ZLayerKind {
  if (options.activeZLayerKind) return options.activeZLayerKind;
  if (options.activeZLayer?.kind) return options.activeZLayer.kind;
  const id = (scene.activeZLayerId ?? '').toLowerCase();
  if (id === 'bathymetry') return 'bathymetry';
  if (id === 'subterranean') return 'subterranean';
  if (id === 'sky') return 'sky';
  if (id.startsWith('floor')) return 'floor';
  return 'surface';
}

function signedRingAreaScreen(ring: readonly Vec2[]): number {
  const n = ring.length;
  if (n < 3) return 0;
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    const a = ring[i];
    const b = ring[(i + 1) % n];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum * 0.5;
}

function traceOrientedPolygonRing(
  ctx: CanvasRenderingContext2D,
  ring: readonly Vec2[],
  expectClockwise: boolean,
): void {
  if (ring.length < 3) return;
  const area = signedRingAreaScreen(ring);
  if (Math.abs(area) <= 1e-6) return;
  const reverse = expectClockwise ? area < 0 : area > 0;
  if (!reverse) {
    ctx.moveTo(ring[0][0], ring[0][1]);
    for (let i = 1; i < ring.length; i += 1) {
      ctx.lineTo(ring[i][0], ring[i][1]);
    }
  } else {
    const last = ring.length - 1;
    ctx.moveTo(ring[last][0], ring[last][1]);
    for (let i = last - 1; i >= 0; i -= 1) {
      ctx.lineTo(ring[i][0], ring[i][1]);
    }
  }
  ctx.closePath();
}

function tracePolygonRing(ctx: CanvasRenderingContext2D, ring: readonly Vec2[]): void {
  if (ring.length < 3) return;
  ctx.moveTo(ring[0][0], ring[0][1]);
  for (let i = 1; i < ring.length; i += 1) {
    ctx.lineTo(ring[i][0], ring[i][1]);
  }
  ctx.closePath();
}

function traceLandmassPaths(
  ctx: CanvasRenderingContext2D,
  landmasses: readonly RenderedCoastline[],
): void {
  ctx.beginPath();
  for (const lm of landmasses) {
    tracePolygonRing(ctx, lm.points);
  }
}

function isPointInPaddedBounds(point: Vec2, bounds: BBox, pad: number): boolean {
  return (
    point[0] >= bounds[0] - pad &&
    point[0] <= bounds[2] + pad &&
    point[1] >= bounds[1] - pad &&
    point[1] <= bounds[3] + pad
  );
}

function getCellById(
  scene: RenderScene,
  cellId: number,
  fallbackMap: Map<number, RenderedBiomeCell> | null,
): RenderedBiomeCell | undefined {
  const direct = scene.cells[cellId];
  if (direct && direct.cellId === cellId) {
    return direct;
  }
  return fallbackMap?.get(cellId);
}

function findSharedVoronoiEdge(
  polyA: readonly Vec2[],
  polyB: readonly Vec2[],
): [Vec2, Vec2] | null {
  let p0: Vec2 | null = null;
  let p1: Vec2 | null = null;
  const eps = 0.75;

  for (let i = 0; i < polyA.length; i += 1) {
    const a = polyA[i];
    let matched = false;
    for (let j = 0; j < polyB.length; j += 1) {
      const b = polyB[j];
      if (Math.abs(a[0] - b[0]) <= eps && Math.abs(a[1] - b[1]) <= eps) {
        matched = true;
        break;
      }
    }
    if (!matched) continue;

    if (!p0) {
      p0 = a;
    } else if (Math.abs(a[0] - p0[0]) > eps || Math.abs(a[1] - p0[1]) > eps) {
      p1 = a;
      break;
    }
  }

  return p0 && p1 ? [p0, p1] : null;
}

function getElevationBand(elevation: number, seaLevel: number): number {
  const range = Math.max(0.15, 1 - seaLevel);
  const rel = clamp((elevation - seaLevel) / range, 0, 1);
  let band = 0;
  for (let i = 0; i < CONTOUR_BANDS.length; i += 1) {
    if (rel >= CONTOUR_BANDS[i]) {
      band = i + 1;
    } else {
      break;
    }
  }
  return band;
}

/**
 * Computes and caches per-cell Northwest (315°) Voronoi relief hillshade and
 * Voronoi elevation contour segments once per immutable `RenderScene`.
 */
function getDerivedTerrainCache(scene: RenderScene): DerivedTerrainCache {
  const cached = derivedTerrainWeakCache.get(scene);
  if (cached) return cached;

  const cellCount = scene.cells.length;
  const hillshade = new Float32Array(cellCount);
  const contourSegments: Array<[Vec2, Vec2]> = [];

  if (cellCount === 0) {
    const empty: DerivedTerrainCache = { hillshade, contourSegments };
    derivedTerrainWeakCache.set(scene, empty);
    return empty;
  }

  // Build fallback map only if cells are not densely indexed by cellId
  let fallbackMap: Map<number, RenderedBiomeCell> | null = null;
  for (let i = 0; i < cellCount; i += 1) {
    if (scene.cells[i].cellId !== i) {
      fallbackMap = new Map();
      for (let k = 0; k < cellCount; k += 1) {
        fallbackMap.set(scene.cells[k].cellId, scene.cells[k]);
      }
      break;
    }
  }

  const avgSpacing = Math.sqrt(
    (Math.max(1, scene.width) * Math.max(1, scene.height)) / Math.max(1, cellCount),
  );
  const slopeGain = avgSpacing * 2.85;
  const sea = scene.seaLevel;
  const elevRange = Math.max(0.15, 1 - sea);
  const bands = new Int8Array(cellCount).fill(-1);

  for (let i = 0; i < cellCount; i += 1) {
    const cell = scene.cells[i];
    if (cell.isLand && !cell.isLake) {
      bands[i] = getElevationBand(cell.elevation, sea);
    }
  }

  const neighborsTable = scene.mesh?.cellNeighbors ?? [];

  for (let i = 0; i < cellCount; i += 1) {
    const cell = scene.cells[i];
    if (!cell.isLand || cell.isLake || cell.polygon.length < 3) continue;

    const cid = cell.cellId;
    const nbs = neighborsTable[cid];
    if (!nbs || nbs.length === 0) continue;

    let gx = 0;
    let gy = 0;
    let nbCount = 0;
    const [cx, cy] = cell.center;

    for (let j = 0; j < nbs.length; j += 1) {
      const nbId = nbs[j];
      const nbCell = getCellById(scene, nbId, fallbackMap);
      if (!nbCell) continue;

      const dx = nbCell.center[0] - cx;
      const dy = nbCell.center[1] - cy;
      const d2 = dx * dx + dy * dy;
      if (d2 > 1e-4) {
        const nbElev = nbCell.isLand && !nbCell.isLake ? nbCell.elevation : sea;
        const dz = nbElev - cell.elevation;
        gx += (dz * dx) / d2;
        gy += (dz * dy) / d2;
        nbCount += 1;
      }

      // Extract shared Voronoi edge once per adjacent land pair crossing a contour band
      if (cid < nbId && nbCell.isLand && !nbCell.isLake && nbCell.polygon.length >= 3) {
        const nbBand =
          nbId < bands.length && scene.cells[nbId]?.cellId === nbId
            ? bands[nbId]
            : getElevationBand(nbCell.elevation, sea);
        if (bands[i] !== nbBand) {
          const edge = findSharedVoronoiEdge(cell.polygon, nbCell.polygon);
          if (edge) {
            contourSegments.push(edge);
          }
        }
      }
    }

    if (nbCount > 0) {
      const sx = (gx / nbCount) * slopeGain;
      const sy = (gy / nbCount) * slopeGain;
      // Northwest light (315° azimuth): slopes rising toward SE face NW sun -> sunlit (>0)
      const dot = (sx + sy) * Math.SQRT1_2;
      const rel = clamp((cell.elevation - sea) / elevRange, 0, 1);
      hillshade[i] = clamp(dot * (0.58 + rel * 0.95), -1, 1);
    }
  }

  const result: DerivedTerrainCache = { hillshade, contourSegments };
  derivedTerrainWeakCache.set(scene, result);
  return result;
}

/**
 * Headless helper returning elevation contour segments derived from Voronoi neighbor elevation bands.
 * Shared between Canvas 2D renderer and Headless SVG exporter.
 */
export function extractContourSegments(scene: RenderScene): readonly [Vec2, Vec2][] {
  return getDerivedTerrainCache(scene).contourSegments;
}

function createProceduralPaperCanvas(theme: ThemeTokens): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  const size = 256;
  const tile = document.createElement('canvas');
  tile.width = size;
  tile.height = size;
  const tctx = tile.getContext('2d');
  if (!tctx) return null;

  // Deterministic LCG PRNG so tileable paper fiber & foxing patina renders identically every run (cached once = 60fps!)
  let state = theme.isDark ? 0x3b2a9d17 : 0x19a76e5b;
  const nextRand = (): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };

  if (theme.id === 'parchment-fantasy') {
    // 1. Soft watercolor rag-paper mottling blobs (seamless wrap across edges!)
    for (let i = 0; i < 42; i += 1) {
      const cx = nextRand() * size;
      const cy = nextRand() * size;
      const r = 18 + nextRand() * 38;
      const warm = nextRand() > 0.45;
      tctx.fillStyle = warm
        ? `rgba(146, 108, 62, ${(0.018 + nextRand() * 0.025).toFixed(4)})`
        : `rgba(255, 249, 232, ${(0.022 + nextRand() * 0.028).toFixed(4)})`;
      for (const ox of [-size, 0, size]) {
        for (const oy of [-size, 0, size]) {
          if (cx + ox + r < 0 || cx + ox - r > size || cy + oy + r < 0 || cy + oy - r > size) continue;
          tctx.beginPath();
          tctx.arc(cx + ox, cy + oy, r, 0, Math.PI * 2);
          tctx.fill();
        }
      }
    }

    // 2. Subtle fine tactile grain speckles
    for (let y = 0; y < size; y += 2) {
      for (let x = 0; x < size; x += 2) {
        const r = nextRand();
        if (r > 0.72) {
          tctx.fillStyle = 'rgba(104, 74, 40, 0.065)';
          tctx.fillRect(x, y, 2, 2);
        } else if (r < 0.2) {
          tctx.fillStyle = 'rgba(255, 248, 230, 0.075)';
          tctx.fillRect(x, y, 2, 2);
        }
      }
    }

    // 3. Organic curved cotton/linen paper fibers
    tctx.lineCap = 'round';
    for (let i = 0; i < 160; i += 1) {
      const x0 = nextRand() * size;
      const y0 = nextRand() * size;
      const ang = nextRand() * Math.PI * 2;
      const len = 6 + nextRand() * 14;
      const bend = (nextRand() - 0.5) * 4;
      const x1 = x0 + Math.cos(ang) * len;
      const y1 = y0 + Math.sin(ang) * len;
      const mx = (x0 + x1) * 0.5 - Math.sin(ang) * bend;
      const my = (y0 + y1) * 0.5 + Math.cos(ang) * bend;
      tctx.strokeStyle =
        nextRand() > 0.35 ? 'rgba(116, 82, 46, 0.055)' : 'rgba(255, 248, 228, 0.08)';
      tctx.lineWidth = 0.65 + nextRand() * 0.45;
      tctx.beginPath();
      tctx.moveTo(x0, y0);
      tctx.quadraticCurveTo(mx, my, x1, y1);
      tctx.stroke();
    }

    // 4. Subtle laid-paper horizontal wires & faint vertical chain lines
    tctx.strokeStyle = 'rgba(118, 86, 48, 0.042)';
    tctx.lineWidth = 1;
    for (let y = 4; y < size; y += 6) {
      tctx.beginPath();
      tctx.moveTo(0, y + 0.5);
      tctx.lineTo(size, y + 0.5);
      tctx.stroke();
    }
    tctx.strokeStyle = 'rgba(108, 76, 42, 0.048)';
    for (let x = 32; x < size; x += 64) {
      tctx.beginPath();
      tctx.moveTo(x + 0.5, 0);
      tctx.lineTo(x + 0.5, size);
      tctx.stroke();
    }

    // 5. Delicate vintage foxing specks
    for (let i = 0; i < 28; i += 1) {
      const fx = nextRand() * size;
      const fy = nextRand() * size;
      const fr = 0.7 + nextRand() * 1.6;
      tctx.fillStyle = `rgba(118, 74, 38, ${(0.05 + nextRand() * 0.07).toFixed(4)})`;
      tctx.beginPath();
      tctx.arc(fx, fy, fr, 0, Math.PI * 2);
      tctx.fill();
    }
  } else if (theme.id === 'dark-tactical') {
    // Subtle dark copperplate etching grain & diagonal burin micro-scratches
    for (let y = 0; y < size; y += 2) {
      for (let x = 0; x < size; x += 2) {
        const r = nextRand();
        if (r > 0.74) {
          tctx.fillStyle = 'rgba(204, 174, 118, 0.038)';
          tctx.fillRect(x, y, 2, 2);
        } else if (r < 0.24) {
          tctx.fillStyle = 'rgba(0, 0, 0, 0.075)';
          tctx.fillRect(x, y, 2, 2);
        }
      }
    }
    tctx.strokeStyle = 'rgba(204, 174, 118, 0.035)';
    tctx.lineWidth = 0.75;
    for (let i = 0; i < 90; i += 1) {
      const x0 = nextRand() * size;
      const y0 = nextRand() * size;
      const len = 10 + nextRand() * 20;
      tctx.beginPath();
      tctx.moveTo(x0, y0);
      tctx.lineTo(x0 + len * 0.7, y0 + len * 0.7);
      tctx.stroke();
    }
  } else {
    for (let y = 0; y < size; y += 2) {
      for (let x = 0; x < size; x += 2) {
        const r = nextRand();
        if (r > 0.7) {
          tctx.fillStyle = theme.isDark
            ? 'rgba(255,255,255,0.045)'
            : 'rgba(110, 82, 48, 0.04)';
          tctx.fillRect(x, y, 2, 2);
        } else if (r < 0.2) {
          tctx.fillStyle = theme.isDark
            ? 'rgba(0,0,0,0.07)'
            : 'rgba(255, 250, 238, 0.05)';
          tctx.fillRect(x, y, 2, 2);
        }
      }
    }
  }

  return tile;
}

function drawOceanBackground(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
  background: 'theme' | 'transparent' | string,
  clipBounds?: BBox,
): void {
  if (background === 'transparent') {
    return;
  }

  const rx0 = clipBounds ? Math.min(0, clipBounds[0]) : 0;
  const ry0 = clipBounds ? Math.min(0, clipBounds[1]) : 0;
  const rw = clipBounds ? Math.max(scene.width, clipBounds[2]) - rx0 : scene.width;
  const rh = clipBounds ? Math.max(scene.height, clipBounds[3]) - ry0 : scene.height;

  if (background !== 'theme') {
    ctx.fillStyle = background;
    ctx.fillRect(rx0, ry0, rw, rh);
    return;
  }

  // Elliptical bathymetric ocean gradient converging smoothly to exact `ocean.deep`
  ctx.fillStyle = theme.ocean.deep;
  ctx.fillRect(rx0, ry0, rw, rh);

  ctx.save();
  const cx = scene.width * 0.5;
  const cy = scene.height * 0.49;
  const rx = Math.max(1, scene.width * 0.52);
  const ry = Math.max(1, scene.height * 0.52);
  ctx.translate(cx, cy);
  ctx.scale(rx, ry);

  const grad = ctx.createRadialGradient(0, 0, 0.06, 0, 0, 0.96);
  grad.addColorStop(0, theme.ocean.shallow);
  grad.addColorStop(0.46, theme.ocean.mid);
  grad.addColorStop(0.92, theme.ocean.deep);
  grad.addColorStop(1, theme.ocean.deep);
  ctx.fillStyle = grad;
  ctx.fillRect(-1.1, -1.1, 2.2, 2.2);
  ctx.restore();
}

/**
 * Renders 5-tier Voronoi ocean bathymetry cells and isobath contour lines.
 * - `'surface'` mode: low-saturation marine depth steps that recede quietly behind land & realms.
 * - `'bathymetry'` mode: high-distinction seabed depth bands + luminous isobath contours + meter tags.
 */
function drawOceanBathymetry(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
  mode: 'surface' | 'bathymetry' | 'hypsometric',
  clipBounds?: BBox,
  skipContours = false,
): void {
  const hasMarineCells = scene.cells.some((c) => !c.isLand && !c.isLake && c.polygon.length >= 3);
  if (!hasMarineCells && !scene.bathymetry?.contourSegments?.length) {
    return;
  }

  const palette = getBathymetryZonePalette(theme, mode);
  const cellPad = clipBounds
    ? Math.max(
        48,
        Math.sqrt((scene.width * scene.height) / Math.max(1, scene.cells.length)) * 2.5,
      )
    : 0;

  // Smooth coastline-conformed shallow/shelf/slope ocean bands FIRST (eliminates blocky Voronoi rings!)
  if (mode !== 'bathymetry' && scene.landmasses.length > 0) {
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    traceLandmassPaths(ctx, scene.landmasses);
    const bandSpecs: Array<{ w: number; color: string; alpha: number }> = [
      { w: 160, color: palette.slope, alpha: theme.isDark ? 0.24 : 0.26 },
      { w: 96, color: palette.shelf, alpha: theme.isDark ? 0.30 : 0.34 },
      { w: 46, color: palette.shoal, alpha: theme.isDark ? 0.36 : 0.44 },
      { w: 18, color: theme.ocean.shallow, alpha: theme.isDark ? 0.42 : 0.54 },
    ];
    for (let b = 0; b < bandSpecs.length; b += 1) {
      const sp = bandSpecs[b];
      ctx.strokeStyle = sp.color;
      ctx.globalAlpha = theme.id === 'tracing-overlay' ? sp.alpha * 0.65 : sp.alpha;
      ctx.lineWidth = sp.w;
      ctx.stroke();
    }
    ctx.restore();
  }

  if (hasMarineCells) {
    // Batch ocean cells by bathymetry zone so adjacent Voronoi edges share ONE fill pass.
    // On surface/hypsometric modes keep Voronoi ocean fill softly translucent over the smooth
    // coastline-conformed halos above so zero blocky/stair-step shallow rings appear!
    const zoneBuckets = new Map<BathymetryZone, RenderedBiomeCell[]>();
    const deepTrenchCells: RenderedBiomeCell[] = [];
    for (let i = 0; i < scene.cells.length; i += 1) {
      const cell = scene.cells[i];
      if (cell.isLand || cell.isLake || cell.polygon.length < 3) continue;
      if (clipBounds && !isPointInPaddedBounds(cell.center, clipBounds, cellPad)) continue;

      const zone = resolveCellBathymetryZone(cell, scene.seaLevel);
      // In surface/hypsometric modes, skip coarse shoal/shelf Voronoi cells so smooth halos dominate
      if (mode !== 'bathymetry' && (zone === 'shoal' || zone === 'shelf')) {
        continue;
      }
      const list = zoneBuckets.get(zone);
      if (list) list.push(cell);
      else zoneBuckets.set(zone, [cell]);

      if (
        mode === 'bathymetry' &&
        zone === 'trench' &&
        cell.waterDepthNormalized !== undefined &&
        cell.waterDepthNormalized > 0.88
      ) {
        deepTrenchCells.push(cell);
      }
    }

    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineWidth = 1.4;
    ctx.globalAlpha =
      mode === 'bathymetry'
        ? 0.96
        : mode === 'hypsometric'
          ? theme.isDark
            ? 0.34
            : 0.32
          : theme.id === 'tracing-overlay'
            ? 0.18
            : theme.isDark
              ? 0.24
              : 0.22;

    for (const [zone, cells] of zoneBuckets.entries()) {
      const color = palette[zone];
      ctx.fillStyle = color;
      ctx.strokeStyle = color;
      ctx.beginPath();
      let count = 0;
      for (let i = 0; i < cells.length; i += 1) {
        tracePolygonRing(ctx, cells[i].polygon);
        count += 1;
        if (count >= 128) {
          ctx.fill();
          ctx.stroke();
          ctx.beginPath();
          count = 0;
        }
      }
      if (count > 0) {
        ctx.fill();
        ctx.stroke();
      }
    }

    // Extra trench depth emphasis in dedicated bathymetry mode
    if (deepTrenchCells.length > 0) {
      ctx.fillStyle = 'rgba(2, 6, 23, 0.34)';
      ctx.beginPath();
      for (let i = 0; i < deepTrenchCells.length; i += 1) {
        tracePolygonRing(ctx, deepTrenchCells[i].polygon);
      }
      ctx.fill();
    }
    ctx.restore();
  }

  // Draw bathymetric isobath contour lines (`scene.bathymetry.contourSegments`)
  // Prefers optional stitched smoothed `polylines` when supplied by the engine.
  const contours = skipContours ? undefined : scene.bathymetry?.contourSegments;
  if (contours && contours.length > 0) {
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    const labelCandidates: Array<{ x: number; y: number; text: string }> = [];

    for (let c = 0; c < contours.length; c += 1) {
      const contour = contours[c] as (typeof contours)[number] & {
        polylines?: ReadonlyArray<readonly Vec2[]>;
      };
      const hasPolylines = Array.isArray(contour.polylines) && contour.polylines.length > 0;
      if (!hasPolylines && !contour.segments.length) continue;

      const isMajor = c % 2 === 0 || contour.depthMeters >= 2000;
      if (mode === 'bathymetry') {
        ctx.strokeStyle = isMajor
          ? 'rgba(186, 230, 253, 0.62)'
          : 'rgba(125, 211, 252, 0.36)';
        ctx.lineWidth = isMajor ? 1.25 : 0.85;
      } else {
        ctx.strokeStyle = theme.isDark
          ? 'rgba(56, 189, 248, 0.22)'
          : theme.id === 'tracing-overlay'
            ? 'rgba(100, 116, 139, 0.16)'
            : theme.id === 'modern-atlas'
              ? 'rgba(18, 52, 84, 0.24)'
              : 'rgba(72, 102, 114, 0.22)';
        ctx.lineWidth = isMajor ? 0.9 : 0.68;
      }

      ctx.beginPath();
      let longestSegLen = 0;
      let labelPt: Vec2 | null = null;
      if (hasPolylines) {
        const pls = contour.polylines!;
        for (let p = 0; p < pls.length; p += 1) {
          const line = pls[p];
          if (line.length < 2) continue;
          ctx.moveTo(line[0][0], line[0][1]);
          let lineLen = 0;
          for (let k = 1; k < line.length; k += 1) {
            ctx.lineTo(line[k][0], line[k][1]);
            lineLen += Math.hypot(line[k][0] - line[k - 1][0], line[k][1] - line[k - 1][1]);
          }
          if (mode === 'bathymetry' && contour.depthMeters > 0 && lineLen > longestSegLen) {
            longestSegLen = lineLen;
            labelPt = line[Math.floor(line.length * 0.5)];
          }
        }
      } else {
        for (let s = 0; s < contour.segments.length; s += 1) {
          const [a, b] = contour.segments[s];
          if (
            clipBounds &&
            !isPointInPaddedBounds(a, clipBounds, cellPad) &&
            !isPointInPaddedBounds(b, clipBounds, cellPad)
          ) {
            continue;
          }
          ctx.moveTo(a[0], a[1]);
          ctx.lineTo(b[0], b[1]);

          if (mode === 'bathymetry' && contour.depthMeters > 0) {
            const segLen = Math.hypot(b[0] - a[0], b[1] - a[1]);
            if (segLen > longestSegLen) {
              longestSegLen = segLen;
              labelPt = [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5];
            }
          }
        }
      }
      ctx.stroke();

      if (mode === 'bathymetry' && labelPt && contour.depthMeters > 0) {
        labelCandidates.push({
          x: labelPt[0],
          y: labelPt[1],
          text: `-${Math.round(contour.depthMeters)}m`,
        });
      }
    }

    // Crisp isobath depth labels in dedicated bathymetry mode (spaced to avoid overlaps)
    if (mode === 'bathymetry' && labelCandidates.length > 0) {
      const placed: Array<[number, number]> = [];
      ctx.font = `600 10px ${theme.typography.monoFamily}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.strokeStyle = 'rgba(4, 12, 30, 0.85)';
      ctx.lineWidth = 3;
      ctx.fillStyle = '#e0f2fe';

      for (let i = 0; i < labelCandidates.length; i += 1) {
        const cand = labelCandidates[i];
        const tooClose = placed.some(
          ([px, py]) => Math.hypot(cand.x - px, cand.y - py) < 88,
        );
        if (tooClose) continue;
        placed.push([cand.x, cand.y]);
        ctx.strokeText(cand.text, cand.x, cand.y);
        ctx.fillText(cand.text, cand.x, cand.y);
      }
    }

    ctx.restore();
  }
}

function hexToRgbaSafe(hex: string, alpha: number): string {
  const m = hex.trim().match(/^#([0-9a-fA-F]{6})$/);
  if (!m) return hex;
  const r = parseInt(m[1].slice(0, 2), 16);
  const g = parseInt(m[1].slice(2, 4), 16);
  const b = parseInt(m[1].slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/**
 * Softly feathers the outer world ocean boundaries into `theme.ocean.deep` so zooming
 * out below 100% never reveals a hard rectangular bathymetry clip box.
 */
function drawOceanSeamlessEdgeFade(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
): void {
  const w = Math.max(1, scene.width);
  const h = Math.max(1, scene.height);
  const fadeX = Math.min(w * 0.14, 150);
  const fadeY = Math.min(h * 0.14, 120);
  const deepSolid = hexToRgbaSafe(theme.ocean.deep, 1);
  const deepMid = hexToRgbaSafe(theme.ocean.deep, 0.58);
  const deepZero = hexToRgbaSafe(theme.ocean.deep, 0);

  ctx.save();
  const applyBand = (
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    rx: number,
    ry: number,
    rw: number,
    rh: number,
  ): void => {
    const grad = ctx.createLinearGradient(x0, y0, x1, y1);
    grad.addColorStop(0, deepSolid);
    grad.addColorStop(0.32, deepMid);
    grad.addColorStop(1, deepZero);
    ctx.fillStyle = grad;
    ctx.fillRect(rx, ry, rw, rh);
  };
  applyBand(0, 0, fadeX, 0, 0, 0, fadeX, h);
  applyBand(w, 0, w - fadeX, 0, w - fadeX, 0, fadeX, h);
  applyBand(0, 0, 0, fadeY, 0, 0, w, fadeY);
  applyBand(0, h, 0, h - fadeY, 0, h - fadeY, w, fadeY);
  ctx.restore();
}

/**
 * Smoothly feathers all four borders and corners of the bathymetry ocean canvas into
 * exact `BATHYMETRY_ABYSSAL_BG` (`#071130`) so zooming out to 50%–75% displays a
 * seamless, borderless abyssal seabed with zero rectangular seam against the outer viewport.
 */
function drawBathymetrySeamlessEdgeFade(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
): void {
  const w = Math.max(1, scene.width);
  const h = Math.max(1, scene.height);
  const fadeX = Math.min(w * 0.14, 136);
  const fadeY = Math.min(h * 0.14, 112);

  ctx.save();

  // Gentle elliptical corner falloff so outer basins curve organically into the abyss
  ctx.save();
  ctx.translate(w * 0.5, h * 0.5);
  ctx.scale(Math.max(1, w * 0.52), Math.max(1, h * 0.52));
  const radial = ctx.createRadialGradient(0, 0, 0.68, 0, 0, 1.02);
  radial.addColorStop(0, 'rgba(7, 17, 48, 0)');
  radial.addColorStop(0.55, 'rgba(7, 17, 48, 0.24)');
  radial.addColorStop(1, 'rgba(7, 17, 48, 0.68)');
  ctx.fillStyle = radial;
  ctx.fillRect(-1.1, -1.1, 2.2, 2.2);
  ctx.restore();

  const applyEdgeBand = (
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    rx: number,
    ry: number,
    rw: number,
    rh: number,
  ): void => {
    const grad = ctx.createLinearGradient(x0, y0, x1, y1);
    grad.addColorStop(0, 'rgba(7, 17, 48, 1)');
    grad.addColorStop(0.04, 'rgba(7, 17, 48, 1)');
    grad.addColorStop(0.32, 'rgba(7, 17, 48, 0.72)');
    grad.addColorStop(0.68, 'rgba(7, 17, 48, 0.22)');
    grad.addColorStop(1, 'rgba(7, 17, 48, 0)');
    ctx.fillStyle = grad;
    ctx.fillRect(rx, ry, rw, rh);
  };

  // North, South, West, East feathered seams converging to exact outer abyssal color
  applyEdgeBand(0, 0, 0, fadeY, 0, 0, w, fadeY);
  applyEdgeBand(0, h, 0, h - fadeY, 0, h - fadeY, w, fadeY);
  applyEdgeBand(0, 0, fadeX, 0, 0, 0, fadeX, h);
  applyEdgeBand(w, 0, w - fadeX, 0, w - fadeX, 0, fadeX, h);

  ctx.restore();
}

/**
 * Renders muted low-contrast dark landmass silhouettes when in dedicated `'bathymetry'` perspective
 * so continents quietly recede and ocean trenches / shelves dominate visually.
 */
function drawBathymetryLandSilhouette(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
): void {
  if (!scene.landmasses.length) return;
  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  traceLandmassPaths(ctx, scene.landmasses);
  ctx.fillStyle = theme.isDark ? '#141c28' : '#252f3b';
  ctx.fill();

  ctx.strokeStyle = theme.isDark ? 'rgba(148, 163, 184, 0.42)' : 'rgba(148, 163, 184, 0.55)';
  ctx.lineWidth = 1.25;
  ctx.stroke();
  ctx.restore();
}

/**
 * Renders contextual architectural / geological / aerial backdrops for blank editable
 * vertical Z-layers (`subterranean` / `sky` / `floor`).
 */
function drawNonSurfaceLayerBackdrop(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
  zKind: Exclude<ZLayerKind, 'surface' | 'bathymetry'>,
  viewport: ViewportTransform,
  visibility: LayerVisibility,
): void {
  const [visMinX, visMinY, visMaxX, visMaxY] = getVisibleWorldBounds(viewport);
  const rx0 = Math.min(0, visMinX);
  const ry0 = Math.min(0, visMinY);
  const rw = Math.max(scene.width, visMaxX) - rx0;
  const rh = Math.max(scene.height, visMaxY) - ry0;

  ctx.save();
  if (zKind === 'subterranean') {
    // Deep carved-basalt cavern substrate
    ctx.fillStyle = '#141219';
    ctx.fillRect(rx0, ry0, rw, rh);

    ctx.fillStyle = '#1b1822';
    ctx.fillRect(0, 0, scene.width, scene.height);

    const step = 80;
    const subStep = 20;
    ctx.strokeStyle = 'rgba(180, 162, 140, 0.06)';
    ctx.lineWidth = 0.6;
    ctx.beginPath();
    for (let x = subStep; x < scene.width; x += subStep) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, scene.height);
    }
    for (let y = subStep; y < scene.height; y += subStep) {
      ctx.moveTo(0, y);
      ctx.lineTo(scene.width, y);
    }
    ctx.stroke();

    ctx.strokeStyle = 'rgba(196, 174, 146, 0.16)';
    ctx.lineWidth = 0.9;
    ctx.beginPath();
    for (let x = 0; x <= scene.width; x += step) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, scene.height);
    }
    for (let y = 0; y <= scene.height; y += step) {
      ctx.moveTo(0, y);
      ctx.lineTo(scene.width, y);
    }
    ctx.stroke();

    ctx.strokeStyle = 'rgba(217, 168, 108, 0.35)';
    ctx.lineWidth = 1.6;
    ctx.strokeRect(0, 0, scene.width, scene.height);
  } else if (zKind === 'sky') {
    // High-altitude airy sky gradient + soft cloud-latitude grid
    const grad = ctx.createLinearGradient(0, 0, 0, scene.height);
    if (theme.isDark) {
      grad.addColorStop(0, '#0a162e');
      grad.addColorStop(0.55, '#11254a');
      grad.addColorStop(1, '#1a3663');
    } else {
      grad.addColorStop(0, '#d8ecff');
      grad.addColorStop(0.55, '#eaf4ff');
      grad.addColorStop(1, '#f7fbff');
    }
    ctx.fillStyle = grad;
    ctx.fillRect(rx0, ry0, rw, rh);

    const step = 100;
    ctx.strokeStyle = theme.isDark
      ? 'rgba(125, 211, 252, 0.14)'
      : 'rgba(37, 99, 235, 0.12)';
    ctx.lineWidth = 0.85;
    ctx.setLineDash([4, 6]);
    ctx.beginPath();
    for (let x = step; x < scene.width; x += step) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, scene.height);
    }
    for (let y = step; y < scene.height; y += step) {
      ctx.moveTo(0, y);
      ctx.lineTo(scene.width, y);
    }
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.strokeStyle = theme.isDark
      ? 'rgba(125, 211, 252, 0.32)'
      : 'rgba(2, 132, 199, 0.28)';
    ctx.lineWidth = 1.4;
    ctx.strokeRect(0, 0, scene.width, scene.height);
  } else {
    // `'floor'` architectural blueprint / interior drafting grid
    ctx.fillStyle = theme.isDark ? '#0e1623' : '#efede6';
    ctx.fillRect(rx0, ry0, rw, rh);

    ctx.fillStyle = theme.isDark ? '#141f30' : '#faf8f2';
    ctx.fillRect(0, 0, scene.width, scene.height);

    const minor = 20;
    const major = 100;
    ctx.strokeStyle = theme.isDark
      ? 'rgba(148, 163, 184, 0.08)'
      : 'rgba(71, 85, 105, 0.09)';
    ctx.lineWidth = 0.6;
    ctx.beginPath();
    for (let x = minor; x < scene.width; x += minor) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, scene.height);
    }
    for (let y = minor; y < scene.height; y += minor) {
      ctx.moveTo(0, y);
      ctx.lineTo(scene.width, y);
    }
    ctx.stroke();

    ctx.strokeStyle = theme.isDark
      ? 'rgba(148, 163, 184, 0.22)'
      : 'rgba(51, 65, 85, 0.2)';
    ctx.lineWidth = visibility.grid ? 1.15 : 0.9;
    ctx.beginPath();
    for (let x = 0; x <= scene.width; x += major) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, scene.height);
    }
    for (let y = 0; y <= scene.height; y += major) {
      ctx.moveTo(0, y);
      ctx.lineTo(scene.width, y);
    }
    ctx.stroke();

    ctx.strokeStyle = theme.isDark
      ? 'rgba(56, 189, 248, 0.36)'
      : 'rgba(51, 65, 85, 0.42)';
    ctx.lineWidth = 1.6;
    ctx.strokeRect(0, 0, scene.width, scene.height);
  }
  ctx.restore();
}

function computeNorthSafeTopWorld(
  viewport: ViewportTransform,
  sceneHeight: number,
  safeInsets?: CanvasSafeInsets,
): number {
  const minScreenTop = Math.max(166, (safeInsets?.top ?? 0) + 118);
  const worldNeeded =
    (minScreenTop - viewport.ty) / Math.max(0.25, Number.isFinite(viewport.scale) ? viewport.scale : 1);
  return clamp(worldNeeded, 84, Math.max(170, sceneHeight * 0.24));
}

function computeSouthSafeBottomWorld(
  viewport: ViewportTransform,
  sceneHeight: number,
  safeInsets?: CanvasSafeInsets,
): number {
  const minScreenBottom = Math.max(88, (safeInsets?.bottom ?? 0) + 74);
  const safeScale = Math.max(0.25, Number.isFinite(viewport.scale) ? viewport.scale : 1);
  const maxAllowedScreenY = Math.max(0, viewport.viewportHeight - minScreenBottom);
  const worldBottomLimit = (maxAllowedScreenY - viewport.ty) / safeScale;
  const worldNeeded = sceneHeight - worldBottomLimit;
  return clamp(worldNeeded, 0, Math.max(96, sceneHeight * 0.14));
}

function buildLandmarkNameOverrideMap(
  settlements?: readonly SettlementEntity[],
): Map<string, string> | undefined {
  if (!settlements || settlements.length === 0) return undefined;
  const map = new Map<string, string>();
  for (let i = 0; i < settlements.length; i += 1) {
    const s = settlements[i];
    if (s.name.trim()) {
      map.set(s.id, s.name.trim());
    }
  }
  return map.size > 0 ? map : undefined;
}

function buildStreetCacheSignature(
  scene: RenderScene,
  landmarkNameOverrides?: ReadonlyMap<string, string>,
): string {
  const sl = scene.streetLayout;
  if (!sl) return 'none';
  const slRev = getStreetLayoutRevision(sl);
  const tm = sl.tierMeta;
  const lmCount = sl.landmarks?.length ?? 0;
  const vlCount = sl.verticalLinks?.length ?? 0;
  const subCount = sl.suburbZones?.length ?? 0;
  const stallCount = sl.marketStalls?.length ?? 0;
  const treeCount = sl.trees?.length ?? 0;
  const distCount = sl.districtLabels?.length ?? 0;
  const wfCount = sl.waterFeatures.length;
  let bldgCount = 0;
  for (let i = 0; i < sl.blocks.length; i += 1) {
    bldgCount += sl.blocks[i].buildings.length;
  }
  if (sl.suburbZones) {
    for (let i = 0; i < sl.suburbZones.length; i += 1) {
      bldgCount += sl.suburbZones[i].buildings.length;
    }
  }
  const activeWalls = Array.isArray(sl.walls) ? sl.walls : sl.wall ? [sl.wall] : [];
  const wallSig = activeWalls
    .map(
      (w) =>
        `${w.ringRole ?? 'r'}:${w.outerRing.length}:${w.gates.length}:${w.hasMoat ? 1 : 0}:${w.bastions?.length ?? 0}`,
    )
    .join(';');
  let nameSig = '';
  if (sl.landmarks && sl.landmarks.length > 0) {
    nameSig = sl.landmarks
      .map((lm) => `${lm.id}:${landmarkNameOverrides?.get(lm.entityId) ?? lm.name}`)
      .join(',');
  }
  return `rev:${slRev}|${scene.activeZLayerId ?? ''}|${sl.style}|m:${sl.morphology ?? ''}|mu:${sl.metersPerUnit ?? ''}|fs:${sl.fineBuildingSeed ?? ''}|cs:${sl.cityScale ?? ''}|pr:${sl.prosperity ?? ''}|${tm?.layerId ?? ''}|z:${tm?.zIndex ?? 0}|r:${tm?.radiusRatio ?? 1}|${scene.seed}|b:${sl.blocks.length}|bg:${bldgCount}|s:${sl.streets.length}|w:${wfCount}|wl:${wallSig}|sb:${subCount}|ms:${stallCount}|tr:${treeCount}|dl:${distCount}|lm:${lmCount}|vl:${vlCount}|n:${nameSig}`;
}

function filterUncoveredVerticalPortals(
  portals: readonly VerticalPortal[],
  streetLayout?: StreetLayoutScene,
): readonly VerticalPortal[] {
  const links = streetLayout?.verticalLinks;
  if (!links || links.length === 0) return portals;
  return portals.filter((portal) => {
    for (let i = 0; i < links.length; i += 1) {
      const lp = links[i].position;
      if (Math.hypot(portal.position[0] - lp[0], portal.position[1] - lp[1]) <= 14) {
        return false;
      }
    }
    return true;
  });
}

function inferStreetLayoutZIndex(layerId: string, layout: StreetLayoutScene): number {
  if (layout.tierMeta && Number.isFinite(layout.tierMeta.zIndex)) {
    return layout.tierMeta.zIndex;
  }
  const lower = layerId.toLowerCase();
  const bMatch = lower.match(/b(\d+)/);
  if (bMatch) return -Number(bMatch[1]);
  const fMatch = lower.match(/(\d+)f/);
  if (fMatch) return Number(fMatch[1]) - 1;
  return 0;
}

/**
 * Resolves the target reference `StreetLayoutScene` when multi-tier city onion-skin
 * is enabled: prefers explicit `onionSkin.targetZLayerId`, then `referenceLayer.id`,
 * and otherwise auto-falls back to the immediately adjacent lower tier (`zIndex - 1`)
 * or main ground floor (`floor-1f`).
 */
export function resolveOnionSkinStreetLayout(
  scene: RenderScene,
  onionSkin: CanvasOnionSkinOptions,
  activeLayerId?: string,
): StreetLayoutScene | null {
  const byLayer = scene.streetLayoutsByLayer;
  if (!byLayer) return null;

  const currentId =
    activeLayerId ?? scene.activeZLayerId ?? scene.streetLayout?.tierMeta?.layerId ?? '';

  if (
    onionSkin.targetZLayerId &&
    onionSkin.targetZLayerId !== currentId &&
    byLayer[onionSkin.targetZLayerId]
  ) {
    return byLayer[onionSkin.targetZLayerId];
  }

  if (
    onionSkin.referenceLayer?.id &&
    onionSkin.referenceLayer.id !== currentId &&
    byLayer[onionSkin.referenceLayer.id]
  ) {
    return byLayer[onionSkin.referenceLayer.id];
  }

  const candidates = Object.entries(byLayer).filter(([id]) => id !== currentId);
  if (candidates.length === 0) return null;

  const currentZ = scene.streetLayout
    ? inferStreetLayoutZIndex(currentId, scene.streetLayout)
    : 0;

  if (currentZ > 0) {
    const lowerTiers = candidates
      .map(([id, sl]) => ({ id, sl, z: inferStreetLayoutZIndex(id, sl) }))
      .filter((item) => item.z < currentZ)
      .sort((a, b) => b.z - a.z);
    if (lowerTiers.length > 0) return lowerTiers[0].sl;
  } else if (currentZ < 0) {
    const aboveTiers = candidates
      .map(([id, sl]) => ({ id, sl, z: inferStreetLayoutZIndex(id, sl) }))
      .filter((item) => item.z > currentZ)
      .sort((a, b) => a.z - b.z);
    const ground = aboveTiers.find((item) => item.z === 0);
    if (ground) return ground.sl;
    if (aboveTiers.length > 0) return aboveTiers[0].sl;
  } else {
    // Ground floor (z === 0): prefer immediately below (B1), otherwise immediately above (2F)
    const sortedBelow = candidates
      .map(([id, sl]) => ({ id, sl, z: inferStreetLayoutZIndex(id, sl) }))
      .filter((item) => item.z < 0)
      .sort((a, b) => b.z - a.z);
    if (sortedBelow.length > 0) return sortedBelow[0].sl;
    const sortedAbove = candidates
      .map(([id, sl]) => ({ id, sl, z: inferStreetLayoutZIndex(id, sl) }))
      .filter((item) => item.z > 0)
      .sort((a, b) => a.z - b.z);
    if (sortedAbove.length > 0) return sortedAbove[0].sl;
  }

  if (currentId !== 'floor-1f' && byLayer['floor-1f']) {
    return byLayer['floor-1f'];
  }
  return candidates[0][1];
}

/**
 * Renders translucent onion-skin reference geometry (multi-tier city street layout,
 * surface coastlines/routes/cities, or an explicit reference floor Z-layer) at
 * `opacity` in `[0, 0.6]` so users can align vertical layers cleanly.
 */
function drawOnionSkinOverlay(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
  onionSkin: CanvasOnionSkinOptions,
  activeZKind: ZLayerKind,
  scaleComp: number,
  activeLayerId?: string,
): void {
  if (!onionSkin.enabled) return;
  const opacity = clamp(
    Number.isFinite(onionSkin.opacity) ? onionSkin.opacity! : 0.25,
    0,
    0.6,
  );
  if (opacity <= 0.005) return;

  const isDarkSubstrate =
    activeZKind === 'bathymetry' ||
    activeZKind === 'subterranean' ||
    theme.isDark ||
    isUnderworldStreetLayout(scene.streetLayout);

  // Multi-tier city street layout onion skin (ghosted walls, arterial streets, landmarks & aligned vertical links)
  const refStreetLayout = resolveOnionSkinStreetLayout(scene, onionSkin, activeLayerId);
  if (refStreetLayout) {
    renderStreetLayoutOnionSkinToContext(ctx, refStreetLayout, theme, {
      opacity,
      scaleComp,
      isDarkSubstrate,
    });
    return;
  }

  const ghostStroke = isDarkSubstrate ? '#e2e8f0' : '#334155';
  const ghostAccent = isDarkSubstrate ? '#7dd3fc' : '#0284c7';

  ctx.save();
  ctx.globalAlpha = opacity;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  const refLayer = onionSkin.referenceLayer;
  if (refLayer && refLayer.kind !== 'surface') {
    // Reference another Z-layer (e.g. 1F floorplan while editing 2F or B1)
    if (refLayer.routes && refLayer.routes.length > 0) {
      ctx.strokeStyle = ghostStroke;
      ctx.lineWidth = Math.max(1.1, 1.8 * scaleComp);
      ctx.setLineDash([6 * scaleComp, 4 * scaleComp]);
      for (const route of refLayer.routes) {
        if (!route.waypoints || route.waypoints.length < 2) continue;
        ctx.beginPath();
        ctx.moveTo(route.waypoints[0][0], route.waypoints[0][1]);
        for (let i = 1; i < route.waypoints.length; i += 1) {
          ctx.lineTo(route.waypoints[i][0], route.waypoints[i][1]);
        }
        ctx.stroke();
      }
      ctx.setLineDash([]);
    }
    if (refLayer.settlements && refLayer.settlements.length > 0) {
      for (const s of refLayer.settlements) {
        ctx.strokeStyle = ghostAccent;
        ctx.lineWidth = 1.4 * scaleComp;
        ctx.beginPath();
        ctx.arc(s.position[0], s.position[1], 5.2 * scaleComp, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
    if (refLayer.annotations && refLayer.annotations.length > 0) {
      for (const ann of refLayer.annotations) {
        if (ann.polygon && ann.polygon.length >= 3) {
          ctx.beginPath();
          tracePolygonRing(ctx, ann.polygon);
          ctx.strokeStyle = ghostStroke;
          ctx.lineWidth = 1.3 * scaleComp;
          ctx.stroke();
        } else {
          ctx.strokeStyle = ghostStroke;
          ctx.lineWidth = 1.2 * scaleComp;
          ctx.beginPath();
          ctx.arc(ann.position[0], ann.position[1], 4 * scaleComp, 0, Math.PI * 2);
          ctx.stroke();
        }
      }
    }
    ctx.restore();
    return;
  }

  // Default reference: Surface layer coastlines + trunk routes + settlement anchor rings
  if (scene.landmasses.length > 0) {
    traceLandmassPaths(ctx, scene.landmasses);
    ctx.strokeStyle = ghostStroke;
    ctx.lineWidth = Math.max(1.1, 1.65 * scaleComp);
    ctx.setLineDash([7 * scaleComp, 5 * scaleComp]);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  if (scene.routes.length > 0) {
    ctx.strokeStyle = ghostAccent;
    ctx.lineWidth = Math.max(1.0, 1.4 * scaleComp);
    ctx.setLineDash([4 * scaleComp, 5 * scaleComp]);
    for (const route of scene.routes) {
      if (!route.waypoints || route.waypoints.length < 2) continue;
      ctx.beginPath();
      ctx.moveTo(route.waypoints[0][0], route.waypoints[0][1]);
      for (let i = 1; i < route.waypoints.length; i += 1) {
        ctx.lineTo(route.waypoints[i][0], route.waypoints[i][1]);
      }
      ctx.stroke();
    }
    ctx.setLineDash([]);
  }

  if (scene.settlements.length > 0) {
    ctx.font = `600 ${Math.max(9.5, 10.5 * scaleComp)}px ${theme.typography.sansFamily}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    for (const s of scene.settlements) {
      const [sx, sy] = s.position;
      const r = (s.kind === 'capital' ? 6.5 : s.kind === 'city' || s.kind === 'port' || s.kind === 'airport' ? 4.8 : 3.4) * scaleComp;
      ctx.strokeStyle = ghostStroke;
      ctx.lineWidth = 1.3 * scaleComp;
      ctx.beginPath();
      ctx.arc(sx, sy, r, 0, Math.PI * 2);
      ctx.stroke();

      if (s.kind === 'capital' || s.kind === 'city' || s.kind === 'port' || s.kind === 'airport') {
        ctx.fillStyle = ghostStroke;
        ctx.fillText(s.name, sx, sy + r + 2.5 * scaleComp);
      }
    }
  }

  ctx.restore();
}

/**
 * Draws crisp vertical portal connectors (stairs, cave mouths, dive sites, sky docks, portals)
 * attached to the active vertical Z-layer.
 */
function drawVerticalPortals(
  ctx: CanvasRenderingContext2D,
  portals: readonly VerticalPortal[],
  activeZLayerId: string | undefined,
  theme: ThemeTokens,
  scaleComp: number,
): void {
  if (!portals.length) return;
  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';

  for (let i = 0; i < portals.length; i += 1) {
    const portal = portals[i];
    if (
      activeZLayerId &&
      portal.fromZLayerId !== activeZLayerId &&
      portal.toZLayerId !== activeZLayerId
    ) {
      continue;
    }
    const [x, y] = portal.position;
    const r = 6.2 * scaleComp;
    const color =
      portal.kind === 'dive_site'
        ? '#0ea5e9'
        : portal.kind === 'cave_mouth'
          ? '#d97706'
          : portal.kind === 'sky_dock'
            ? '#38bdf8'
            : '#8b5cf6';

    ctx.fillStyle = theme.typography.haloColor;
    ctx.globalAlpha = 0.85;
    ctx.beginPath();
    ctx.arc(x, y, r + 2 * scaleComp, 0, Math.PI * 2);
    ctx.fill();

    ctx.globalAlpha = 1;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.6 * scaleComp;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.stroke();

    // Vertical double-chevron indicator
    ctx.beginPath();
    ctx.moveTo(x - r * 0.42, y - r * 0.08);
    ctx.lineTo(x, y - r * 0.5);
    ctx.lineTo(x + r * 0.42, y - r * 0.08);
    ctx.moveTo(x - r * 0.42, y + r * 0.14);
    ctx.lineTo(x, y + r * 0.56);
    ctx.lineTo(x + r * 0.42, y + r * 0.14);
    ctx.stroke();
  }

  ctx.restore();
}

function computeGridHalfPixelSnap(
  viewport: ViewportTransform | undefined,
  dpr = 1,
): {
  snapX: (wx: number) => number;
  snapY: (wy: number) => number;
  lineWidthWorld: number;
} {
  if (!viewport) {
    return {
      snapX: (wx: number) => Math.round(wx) + 0.5,
      snapY: (wy: number) => Math.round(wy) + 0.5,
      lineWidthWorld: 1,
    };
  }
  const safeScale =
    Number.isFinite(viewport.scale) && viewport.scale > 0 ? viewport.scale : 1;
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  // Snap strictly to screen half-pixels (`Math.round(screenPos) + 0.5`) on integer DPR (1x/2x),
  // or device half-pixels on fractional DPR (1.25x/1.5x) so 1px grid lines never shimmer when panning.
  const snapUnit = Math.abs(safeDpr - Math.round(safeDpr)) > 0.01 ? safeDpr : 1;
  return {
    snapX: (wx: number) =>
      ((Math.round((wx * safeScale + viewport.tx) * snapUnit) + 0.5) / snapUnit -
        viewport.tx) /
      safeScale,
    snapY: (wy: number) =>
      ((Math.round((wy * safeScale + viewport.ty) * snapUnit) + 0.5) / snapUnit -
        viewport.ty) /
      safeScale,
    lineWidthWorld: 1 / (safeScale * snapUnit),
  };
}

function drawExtendedCoordinateGrid(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
  viewport: ViewportTransform,
  subtle = false,
  dpr = 1,
): void {
  const step = Math.max(80, Math.round(scene.width / 16));
  const [minX, minY, maxX, maxY] = getVisibleWorldBounds(viewport);
  const startX = Math.floor(minX / step) * step;
  const endX = Math.ceil(maxX / step) * step;
  const startY = Math.floor(minY / step) * step;
  const endY = Math.ceil(maxY / step) * step;
  const snap = computeGridHalfPixelSnap(viewport, dpr);

  ctx.save();
  ctx.strokeStyle = theme.ocean.gridLine;
  ctx.globalAlpha = subtle ? 0.42 : 0.92;
  ctx.lineWidth = snap.lineWidthWorld;

  ctx.beginPath();
  for (let x = startX; x <= endX; x += step) {
    const sx = snap.snapX(x);
    ctx.moveTo(sx, startY);
    ctx.lineTo(sx, endY);
  }
  for (let y = startY; y <= endY; y += step) {
    const sy = snap.snapY(y);
    ctx.moveTo(startX, sy);
    ctx.lineTo(endX, sy);
  }
  ctx.stroke();

  // Tactical intersection crosshairs in dark-tactical theme (snapped to the same half-pixels)
  if (theme.id === 'dark-tactical' && !subtle) {
    const arm = 3 / Math.max(0.25, viewport.scale);
    ctx.strokeStyle = theme.decorations.compassPrimary;
    ctx.globalAlpha = 0.2;
    ctx.lineWidth = snap.lineWidthWorld;
    ctx.beginPath();
    for (let x = startX; x <= endX; x += step) {
      if (x < 0 || x > scene.width) continue;
      const sx = snap.snapX(x);
      for (let y = startY; y <= endY; y += step) {
        if (y < 0 || y > scene.height) continue;
        const sy = snap.snapY(y);
        ctx.moveTo(sx - arm, sy);
        ctx.lineTo(sx + arm, sy);
        ctx.moveTo(sx, sy - arm);
        ctx.lineTo(sx, sy + arm);
      }
    }
    ctx.stroke();
  }
  ctx.restore();
}

function drawCoordinateGrid(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
  subtle = false,
  viewport?: ViewportTransform,
  dpr = 1,
): void {
  const step = Math.max(80, Math.round(scene.width / 16));
  const snap = computeGridHalfPixelSnap(viewport, dpr);
  const safeScale =
    viewport && Number.isFinite(viewport.scale) && viewport.scale > 0
      ? viewport.scale
      : 1;

  ctx.save();
  ctx.strokeStyle = theme.ocean.gridLine;
  ctx.globalAlpha = subtle ? 0.42 : 0.92;
  ctx.lineWidth = snap.lineWidthWorld;

  ctx.beginPath();
  for (let x = step; x < scene.width; x += step) {
    const sx = snap.snapX(x);
    ctx.moveTo(sx, 0);
    ctx.lineTo(sx, scene.height);
  }
  for (let y = step; y < scene.height; y += step) {
    const sy = snap.snapY(y);
    ctx.moveTo(0, sy);
    ctx.lineTo(scene.width, sy);
  }
  ctx.stroke();

  // Tactical intersection crosshairs in dark-tactical theme
  if (theme.id === 'dark-tactical' && !subtle) {
    const arm = 3 / Math.max(0.25, safeScale);
    ctx.strokeStyle = theme.decorations.compassPrimary;
    ctx.globalAlpha = 0.2;
    ctx.lineWidth = snap.lineWidthWorld;
    ctx.beginPath();
    for (let x = step; x < scene.width; x += step) {
      const sx = snap.snapX(x);
      for (let y = step; y < scene.height; y += step) {
        const sy = snap.snapY(y);
        ctx.moveTo(sx - arm, sy);
        ctx.lineTo(sx + arm, sy);
        ctx.moveTo(sx, sy - arm);
        ctx.lineTo(sx, sy + arm);
      }
    }
    ctx.stroke();
  }

  ctx.restore();
}

function drawCoastalShelfAndRipples(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
): void {
  // Shallow coastal shelf glow
  if (scene.shallowWaterPolygons.length > 0) {
    ctx.save();
    ctx.fillStyle = theme.ocean.shallow;
    ctx.globalAlpha = theme.isDark ? 0.56 : 0.46;
    ctx.beginPath();
    for (const poly of scene.shallowWaterPolygons) {
      tracePolygonRing(ctx, poly);
    }
    ctx.fill();
    ctx.restore();
  }

  // Multi-ring engraved coastal water ripples painted outside landmass silhouettes
  // (Inner half of each stroke is cleanly overpainted by the landmass fill right after.)
  const rippleCount = Math.max(0, Math.min(5, theme.ocean.coastRippleCount));
  if (rippleCount > 0 && scene.landmasses.length > 0) {
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    traceLandmassPaths(ctx, scene.landmasses);

    // Soft coastal aqua aura
    ctx.strokeStyle = theme.ocean.shallow;
    ctx.globalAlpha = theme.isDark ? 0.28 : 0.5;
    ctx.lineWidth = rippleCount * 11 + 8;
    ctx.stroke();

    // Dark-tactical soft luminous shoreline outer glow
    if (theme.id === 'dark-tactical' || theme.land.coastGlow) {
      const glow = theme.land.coastGlow ?? theme.land.coastlineStroke;
      ctx.strokeStyle = glow;
      ctx.globalAlpha = theme.isDark ? 0.22 : 0.14;
      ctx.lineWidth = 14;
      ctx.stroke();
    }

    // Concentric fine ink water lines (extra crisp rings on parchment-fantasy)
    const ringStep = theme.id === 'parchment-fantasy' ? 8.8 : 9.5;
    for (let i = rippleCount; i >= 1; i -= 1) {
      const bandWidth = i * ringStep;
      ctx.strokeStyle = theme.ocean.coastRipple;
      ctx.globalAlpha = Math.max(
        0.09,
        (theme.id === 'parchment-fantasy' ? 0.36 : 0.32) - i * 0.06,
      );
      ctx.lineWidth = bandWidth;
      ctx.stroke();

      // Carve clean gap between rings using ocean shallow tint
      if (i > 1) {
        ctx.strokeStyle = theme.ocean.shallow;
        ctx.globalAlpha = theme.isDark ? 0.45 : 0.58;
        ctx.lineWidth = bandWidth - 2.1;
        ctx.stroke();
      }
    }
    ctx.restore();
  }
}

function drawFarmlandFurrowStripes(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
  clipBounds?: BBox,
  cellPad = 48,
  alphaScale = 1,
): void {
  const furrows = collectFarmlandFurrows(scene.cells, clipBounds, cellPad);
  if (furrows.wheatLines.length === 0 && furrows.cropLines.length === 0) return;

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineWidth = theme.id === 'dark-tactical' ? 0.85 : 0.95;

  if (furrows.wheatLines.length > 0) {
    ctx.strokeStyle =
      theme.id === 'dark-tactical'
        ? 'rgba(202, 186, 108, 0.34)'
        : theme.id === 'modern-atlas'
          ? 'rgba(154, 130, 52, 0.42)'
          : theme.id === 'tracing-overlay'
            ? 'rgba(161, 135, 62, 0.34)'
            : 'rgba(156, 118, 52, 0.44)';
    ctx.globalAlpha = clamp(alphaScale, 0, 1);
    ctx.beginPath();
    for (let i = 0; i < furrows.wheatLines.length; i += 1) {
      const [a, b] = furrows.wheatLines[i];
      ctx.moveTo(a[0], a[1]);
      ctx.lineTo(b[0], b[1]);
    }
    ctx.stroke();
  }

  if (furrows.cropLines.length > 0) {
    ctx.strokeStyle =
      theme.id === 'dark-tactical'
        ? 'rgba(116, 168, 106, 0.32)'
        : theme.id === 'modern-atlas'
          ? 'rgba(94, 138, 68, 0.38)'
          : theme.id === 'tracing-overlay'
            ? 'rgba(104, 146, 86, 0.3)'
            : 'rgba(116, 138, 76, 0.38)';
    ctx.globalAlpha = clamp(alphaScale, 0, 1);
    ctx.beginPath();
    for (let i = 0; i < furrows.cropLines.length; i += 1) {
      const [a, b] = furrows.cropLines[i];
      ctx.moveTo(a[0], a[1]);
      ctx.lineTo(b[0], b[1]);
    }
    ctx.stroke();
  }

  ctx.restore();
}

function drawLandAndBiomes(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
  visibility: LayerVisibility,
  paperTile: HTMLCanvasElement | null,
  clipBounds?: BBox,
): void {
  if (!scene.landmasses.length) return;
  const hypsometricOn = visibility.hypsometric === true;
  if (!visibility.terrain && !visibility.biomes && !hypsometricOn) return;

  const showFarmland = visibility.farmland !== false;
  const cellPad = clipBounds
    ? Math.max(
        48,
        Math.sqrt((scene.width * scene.height) / Math.max(1, scene.cells.length)) * 2.5,
      )
    : 0;

  ctx.save();
  traceLandmassPaths(ctx, scene.landmasses);
  ctx.fillStyle = theme.land.base;
  ctx.fill();

  // Clip all interior biome/hypsometric polygons, farmland furrows, NW hillshade, contours, and paper grain inside coastlines
  ctx.clip();

  if ((visibility.biomes || hypsometricOn) && scene.cells.length > 0) {
    // Batch Voronoi cells by fill color to eliminate thousands of per-cell draw calls (REND-22)
    const biomeBuckets = new Map<string, RenderedBiomeCell[]>();
    for (let i = 0; i < scene.cells.length; i += 1) {
      const cell = scene.cells[i];
      if (!cell.isLand || cell.isLake || cell.polygon.length < 3) continue;
      if (clipBounds && !isPointInPaddedBounds(cell.center, clipBounds, cellPad)) continue;

      const color = hypsometricOn
        ? resolveHypsometricLandColor(cell.elevation, scene.seaLevel, theme)
        : cell.biome === 'farmland' && !showFarmland
          ? theme.biomes.grassland
          : (theme.biomes[cell.biome] ?? theme.land.base);
      const list = biomeBuckets.get(color);
      if (list) list.push(cell);
      else biomeBuckets.set(color, [cell]);
    }
    ctx.lineWidth = 1.15;
    for (const [color, cells] of biomeBuckets.entries()) {
      ctx.fillStyle = color;
      ctx.strokeStyle = color;
      ctx.beginPath();
      let count = 0;
      for (let i = 0; i < cells.length; i += 1) {
        tracePolygonRing(ctx, cells[i].polygon);
        count += 1;
        if (count >= 128) {
          ctx.fill();
          ctx.stroke();
          ctx.beginPath();
          count = 0;
        }
      }
      if (count > 0) {
        ctx.fill();
        ctx.stroke();
      }
    }

    // Warm wheat-gold / soft-green plowed field stripe textures on `'farmland'` biome cells
    if (showFarmland) {
      drawFarmlandFurrowStripes(
        ctx,
        scene,
        theme,
        clipBounds,
        cellPad,
        hypsometricOn ? 0.55 : 1,
      );
    }
  }

  // Northwest (315°) directional Voronoi hillshade + hypsometric relief
  const effectiveHillshadeOpacity = hypsometricOn
    ? Math.max(theme.land.hillshadeOpacity, 0.26)
    : theme.land.hillshadeOpacity;
  if (
    (visibility.terrain || hypsometricOn) &&
    effectiveHillshadeOpacity > 0 &&
    scene.cells.length > 0
  ) {
    const derived = getDerivedTerrainCache(scene);
    const sea = scene.seaLevel;
    const elevRange = Math.max(0.15, 1 - sea);
    const baseReliefMult =
      theme.id === 'modern-atlas'
        ? 1.42
        : theme.id === 'dark-tactical'
          ? 1.15
          : 1.05;
    const reliefMult = hypsometricOn ? baseReliefMult * 1.32 : baseReliefMult;

    const litColor =
      theme.id === 'dark-tactical'
        ? 'rgba(125, 211, 252, 0.32)'
        : theme.id === 'modern-atlas'
          ? 'rgba(255, 252, 236, 0.58)'
          : 'rgba(255, 248, 224, 0.44)';
    const shadowColor =
      theme.id === 'dark-tactical'
        ? 'rgba(2, 6, 18, 0.62)'
        : theme.id === 'modern-atlas'
          ? 'rgba(36, 48, 60, 0.46)'
          : 'rgba(78, 54, 32, 0.38)';

    // Batch hillshade cells by (lit/shadow, alpha bucket) to remove triangular Voronoi gaps
    const hsBuckets = new Map<string, { color: string; alpha: number; cells: RenderedBiomeCell[] }>();
    for (let i = 0; i < scene.cells.length; i += 1) {
      const cell = scene.cells[i];
      if (!cell.isLand || cell.isLake || cell.polygon.length < 3) continue;
      if (clipBounds && !isPointInPaddedBounds(cell.center, clipBounds, cellPad)) continue;

      const shade = derived.hillshade[i] ?? 0;
      const absShade = Math.abs(shade);
      if (absShade > 0.04) {
        const rawA = clamp(
          effectiveHillshadeOpacity * absShade * reliefMult * 0.92,
          0,
          hypsometricOn ? 0.62 : 0.54,
        );
        const bucket = Math.round(rawA * 10);
        if (bucket <= 0) continue;
        const alpha = bucket / 10;
        const isLit = shade > 0;
        const key = `${isLit ? 'L' : 'S'}_${bucket}`;
        let grp = hsBuckets.get(key);
        if (!grp) {
          grp = { color: isLit ? litColor : shadowColor, alpha, cells: [] };
          hsBuckets.set(key, grp);
        }
        grp.cells.push(cell);
      } else {
        // Gentle hypsometric uplift for broad high plateaus with near-zero local slope
        const rel = clamp((cell.elevation - sea) / elevRange, 0, 1);
        if (rel > 0.65) {
          const rawA = clamp(effectiveHillshadeOpacity * (rel - 0.55), 0, 0.35);
          const bucket = Math.round(rawA * 10);
          if (bucket <= 0) continue;
          const alpha = bucket / 10;
          const key = `P_${bucket}`;
          let grp = hsBuckets.get(key);
          if (!grp) {
            grp = {
              color: theme.isDark ? 'rgba(148, 163, 184, 0.18)' : 'rgba(92, 68, 42, 0.12)',
              alpha,
              cells: [],
            };
            hsBuckets.set(key, grp);
          }
          grp.cells.push(cell);
        }
      }
    }
    ctx.lineJoin = 'round';
    ctx.lineWidth = 0.85;
    for (const grp of hsBuckets.values()) {
      ctx.fillStyle = grp.color;
      ctx.strokeStyle = grp.color;
      ctx.globalAlpha = grp.alpha;
      ctx.beginPath();
      let count = 0;
      for (let k = 0; k < grp.cells.length; k += 1) {
        tracePolygonRing(ctx, grp.cells[k].polygon);
        count += 1;
        if (count >= 128) {
          ctx.fill();
          ctx.stroke();
          ctx.beginPath();
          count = 0;
        }
      }
      if (count > 0) {
        ctx.fill();
        ctx.stroke();
      }
    }
    ctx.globalAlpha = 1;

    // Prefer smoothed elevation contours over jagged raw Voronoi edges when explicit contours toggle is off
    const smoothLevels = scene.elevationContours;
    if (
      visibility.terrain &&
      visibility.contours !== true &&
      theme.land.contourLine
    ) {
      if (smoothLevels && smoothLevels.length > 0) {
        ctx.save();
        ctx.strokeStyle = theme.land.contourLine;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.globalAlpha = theme.id === 'modern-atlas' ? 0.42 : 0.34;
        ctx.lineWidth = theme.id === 'modern-atlas' ? 0.85 : 0.72;
        ctx.beginPath();
        for (let l = 0; l < smoothLevels.length; l += 1) {
          const pls = smoothLevels[l].polylines;
          for (let p = 0; p < pls.length; p += 1) {
            const line = pls[p];
            if (line.length < 2) continue;
            ctx.moveTo(line[0][0], line[0][1]);
            for (let k = 1; k < line.length; k += 1) {
              ctx.lineTo(line[k][0], line[k][1]);
            }
          }
        }
        ctx.stroke();
        ctx.restore();
      } else if (derived.contourSegments.length > 0) {
        ctx.save();
        ctx.strokeStyle = theme.land.contourLine;
        ctx.lineWidth = theme.id === 'modern-atlas' ? 0.9 : 0.72;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.globalAlpha = theme.id === 'modern-atlas' ? 0.56 : 0.44;
        ctx.beginPath();
        for (let i = 0; i < derived.contourSegments.length; i += 1) {
          const [a, b] = derived.contourSegments[i];
          if (
            clipBounds &&
            !isPointInPaddedBounds(a, clipBounds, cellPad) &&
            !isPointInPaddedBounds(b, clipBounds, cellPad)
          ) {
            continue;
          }
          ctx.moveTo(a[0], a[1]);
          ctx.lineTo(b[0], b[1]);
        }
        ctx.stroke();
        ctx.restore();
      }
    }
  }

  // Subtle inner shoreline depth vignette
  ctx.save();
  traceLandmassPaths(ctx, scene.landmasses);
  ctx.strokeStyle = theme.land.coastlineStroke;
  ctx.globalAlpha = theme.isDark ? 0.28 : 0.14;
  ctx.lineWidth = theme.id === 'dark-tactical' ? 10 : 8.5;
  ctx.stroke();
  ctx.restore();

  // Procedural parchment paper texture overlay
  if (paperTile && theme.land.paperTextureOpacity > 0) {
    const pattern = ctx.createPattern(paperTile, 'repeat');
    if (pattern) {
      ctx.save();
      ctx.globalAlpha = theme.land.paperTextureOpacity;
      ctx.fillStyle = pattern;
      ctx.fillRect(0, 0, scene.width, scene.height);
      ctx.restore();
    }
  }

  ctx.restore();
}

function shouldDrawBackdropHypsometricWash(
  scene: RenderScene,
  visibility: LayerVisibility,
): boolean {
  if (visibility.hypsometric === true) return true;
  if (visibility.contours !== true) return false;
  if (scene.hasSculptedTerrain) return true;
  for (let i = 0; i < scene.cells.length; i += 1) {
    if (scene.cells[i].isLand) return true;
  }
  return false;
}

function traceRoundedPillPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const rad = Math.min(r, w * 0.5, h * 0.5);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

/**
 * Renders translucent hypsometric elevation bands + ocean bathymetry + 315° NW hillshade
 * cleanly ABOVE an active custom backdrop image so sculpted imported artwork gains
 * physical relief tinting without obscuring the underlying illustration.
 */
export function renderHypsometricBackdropOverlayToContext(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
  visibility: LayerVisibility,
  clipBounds?: BBox,
  options?: { subtleContourWash?: boolean },
): void {
  if (scene.cells.length === 0) return;

  const subtleOnly = options?.subtleContourWash === true;
  const cellPad = clipBounds
    ? Math.max(
        48,
        Math.sqrt((scene.width * scene.height) / Math.max(1, scene.cells.length)) * 2.5,
      )
    : 0;
  const bathyPalette = getBathymetryZonePalette(theme, 'hypsometric');
  const bandAlpha = subtleOnly
    ? 0.24
    : theme.id === 'tracing-overlay'
      ? 0.36
      : 0.42;
  const oceanAlpha = subtleOnly
    ? 0.16
    : theme.id === 'tracing-overlay'
      ? 0.24
      : 0.3;
  const hillshadeScale = subtleOnly ? 0.22 : 0.34;
  const hillshadeMax = subtleOnly ? 0.24 : 0.36;

  ctx.save();
  // 1. Translucent ocean bathymetry + land hypsometric tint (batched per color to prevent alpha seams)
  const landBuckets = new Map<string, RenderedBiomeCell[]>();
  const oceanBuckets = new Map<string, RenderedBiomeCell[]>();
  for (let i = 0; i < scene.cells.length; i += 1) {
    const cell = scene.cells[i];
    if (cell.isLake || cell.polygon.length < 3) continue;
    if (clipBounds && !isPointInPaddedBounds(cell.center, clipBounds, cellPad)) continue;

    if (cell.isLand) {
      const color = resolveHypsometricLandColor(cell.elevation, scene.seaLevel, theme);
      const list = landBuckets.get(color);
      if (list) list.push(cell);
      else landBuckets.set(color, [cell]);
    } else {
      const zone = resolveCellBathymetryZone(cell, scene.seaLevel);
      const color = bathyPalette[zone];
      const list = oceanBuckets.get(color);
      if (list) list.push(cell);
      else oceanBuckets.set(color, [cell]);
    }
  }

  ctx.globalAlpha = oceanAlpha;
  for (const [color, cells] of oceanBuckets.entries()) {
    ctx.beginPath();
    for (let i = 0; i < cells.length; i += 1) {
      tracePolygonRing(ctx, cells[i].polygon);
    }
    ctx.fillStyle = color;
    ctx.fill();
  }

  ctx.globalAlpha = bandAlpha;
  for (const [color, cells] of landBuckets.entries()) {
    ctx.beginPath();
    for (let i = 0; i < cells.length; i += 1) {
      tracePolygonRing(ctx, cells[i].polygon);
    }
    ctx.fillStyle = color;
    ctx.fill();
  }

  // 2. Subtle plowed-field furrow texture over sculpted farmland cells (when full hypsometric is ON)
  if (!subtleOnly && visibility.farmland !== false) {
    drawFarmlandFurrowStripes(ctx, scene, theme, clipBounds, cellPad, 0.58);
  }

  // 3. 315° NW hillshade relief over sculpted land slopes
  const derived = getDerivedTerrainCache(scene);
  const litColor = theme.isDark
    ? 'rgba(125, 211, 252, 0.30)'
    : 'rgba(255, 252, 236, 0.52)';
  const shadowColor = theme.isDark
    ? 'rgba(2, 6, 18, 0.56)'
    : 'rgba(42, 48, 56, 0.40)';

  for (let i = 0; i < scene.cells.length; i += 1) {
    const cell = scene.cells[i];
    if (!cell.isLand || cell.isLake || cell.polygon.length < 3) continue;
    if (clipBounds && !isPointInPaddedBounds(cell.center, clipBounds, cellPad)) continue;
    const shade = derived.hillshade[i] ?? 0;
    const absShade = Math.abs(shade);
    if (absShade <= 0.04) continue;
    ctx.beginPath();
    tracePolygonRing(ctx, cell.polygon);
    ctx.fillStyle = shade > 0 ? litColor : shadowColor;
    ctx.globalAlpha = clamp(absShade * hillshadeScale, 0, hillshadeMax);
    ctx.fill();
  }

  ctx.restore();
}

export interface DrawContoursOptions {
  scaleComp?: number;
  visibleWorldBounds?: BBox;
  hasBackdrop?: boolean;
  drawLabels?: boolean;
}

/**
 * Renders color-coded multi-level smoothed topographic land elevation contours
 * (`scene.elevationContours`: emerald lowland -> amber foothill -> burnt ochre ->
 * deep terracotta -> alpine plum-brown with outer halo, downhill hachure ticks `示坡线`,
 * and high-contrast pill-backed upright elevation numbers) alongside graduated marine-blue
 * ocean isobath contours (`scene.bathymetry.contourSegments`).
 * Works seamlessly both as a standalone vector contour map AND over any 70MB backdrop artwork.
 */
export function renderElevationAndBathymetryContoursToContext(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
  viewportScale = 1,
  options: DrawContoursOptions = {},
): void {
  const safeScale =
    Number.isFinite(viewportScale) && viewportScale > 0 ? viewportScale : 1;
  const invScale = 1 / clamp(safeScale, 0.35, 16);
  const clipBounds = options.visibleWorldBounds;
  const hasBackdrop = options.hasBackdrop === true;
  const drawLabels = options.drawLabels !== false;
  const pad = clipBounds ? 64 / Math.max(0.5, safeScale) : 0;
  const isTracing = theme.id === 'tracing-overlay';
  const contrastHalo = theme.isDark
    ? 'rgba(6, 11, 22, 0.88)'
    : 'rgba(255, 253, 248, 0.88)';
  const softHalo = theme.isDark
    ? 'rgba(6, 11, 22, 0.56)'
    : 'rgba(255, 253, 248, 0.62)';

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // 1. Graduated Marine-Blue Ocean Bathymetry Isobaths (`scene.bathymetry.contourSegments`)
  const bathyContours = scene.bathymetry?.contourSegments;
  if (bathyContours && bathyContours.length > 0) {
    for (let c = 0; c < bathyContours.length; c += 1) {
      const level = bathyContours[c];
      if (!level.segments.length) continue;
      const isMajor = c % 2 === 0 || level.depthMeters >= 2000;
      const bandColor = resolveBathymetryContourColor(level.depthMeters, theme.isDark);
      const linePx = isMajor ? (hasBackdrop || isTracing ? 1.65 : 1.55) : (hasBackdrop || isTracing ? 1.0 : 0.92);

      ctx.beginPath();
      let segCount = 0;
      for (let s = 0; s < level.segments.length; s += 1) {
        const [a, b] = level.segments[s];
        if (
          clipBounds &&
          !isPointInPaddedBounds(a, clipBounds, pad) &&
          !isPointInPaddedBounds(b, clipBounds, pad)
        ) {
          continue;
        }
        ctx.moveTo(a[0], a[1]);
        ctx.lineTo(b[0], b[1]);
        segCount += 1;
      }
      if (segCount === 0) continue;

      if (isMajor && (hasBackdrop || isTracing || theme.isDark)) {
        ctx.globalAlpha = 1;
        ctx.strokeStyle = softHalo;
        ctx.lineWidth = (linePx + 1.4) * invScale;
        ctx.stroke();
      }

      ctx.globalAlpha = isMajor ? (hasBackdrop ? 0.95 : 0.9) : (hasBackdrop ? 0.8 : 0.74);
      ctx.strokeStyle = bandColor;
      ctx.lineWidth = linePx * invScale;
      ctx.stroke();
    }
  }

  // 2. Color-Coded Multi-Level Smoothed Land Elevation Contours (`scene.elevationContours`)
  const landContours = scene.elevationContours;
  if (landContours && landContours.length > 0) {
    const polylineIntersectsClip = (poly: readonly Vec2[]): boolean => {
      if (!clipBounds) return true;
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (let k = 0; k < poly.length; k += 1) {
        const px = poly[k][0];
        const py = poly[k][1];
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        if (py > maxY) maxY = py;
      }
      return !(
        maxX < clipBounds[0] - pad ||
        minX > clipBounds[2] + pad ||
        maxY < clipBounds[1] - pad ||
        minY > clipBounds[3] + pad
      );
    };

    // Pass A: Minor contour lines colored by elevation band (`~0.95–1.08px` screen)
    const minorPx = hasBackdrop || isTracing ? 1.08 : 0.98;
    for (let i = 0; i < landContours.length; i += 1) {
      const level = landContours[i];
      if (level.isIndex || level.polylines.length === 0) continue;

      ctx.beginPath();
      let drawn = 0;
      for (let p = 0; p < level.polylines.length; p += 1) {
        const poly = level.polylines[p];
        if (poly.length < 2 || !polylineIntersectsClip(poly)) continue;
        ctx.moveTo(poly[0][0], poly[0][1]);
        for (let k = 1; k < poly.length; k += 1) {
          ctx.lineTo(poly[k][0], poly[k][1]);
        }
        drawn += 1;
      }
      if (drawn === 0) continue;

      const isAlpine = level.elevationMeters > 2700;
      if (hasBackdrop || isTracing || isAlpine) {
        ctx.globalAlpha = 1;
        ctx.strokeStyle = softHalo;
        ctx.lineWidth = (minorPx + 1.25) * invScale;
        ctx.stroke();
      }

      ctx.globalAlpha = hasBackdrop ? 0.88 : 0.84;
      ctx.strokeStyle = resolveElevationContourColor(level.elevationMeters, theme.isDark);
      ctx.lineWidth = minorPx * invScale;
      ctx.stroke();
    }

    // Pass B: Bold index contour lines colored by elevation band (`1.7–2.1px` screen + contrasting halo)
    for (let i = 0; i < landContours.length; i += 1) {
      const level = landContours[i];
      if (!level.isIndex || level.polylines.length === 0) continue;

      ctx.beginPath();
      let drawn = 0;
      for (let p = 0; p < level.polylines.length; p += 1) {
        const poly = level.polylines[p];
        if (poly.length < 2 || !polylineIntersectsClip(poly)) continue;
        ctx.moveTo(poly[0][0], poly[0][1]);
        for (let k = 1; k < poly.length; k += 1) {
          ctx.lineTo(poly[k][0], poly[k][1]);
        }
        drawn += 1;
      }
      if (drawn === 0) continue;

      const isAlpine = level.elevationMeters > 2700;
      const indexPx = isAlpine
        ? 2.1
        : level.elevationMeters >= 1500
          ? 1.95
          : hasBackdrop || isTracing
            ? 1.85
            : 1.7;
      const needsHalo = hasBackdrop || isTracing || theme.isDark || isAlpine;
      if (needsHalo) {
        ctx.globalAlpha = 1;
        ctx.strokeStyle = contrastHalo;
        ctx.lineWidth = (indexPx + (isAlpine ? 2.2 : 1.7)) * invScale;
        ctx.stroke();
      }

      ctx.globalAlpha = 0.98;
      ctx.strokeStyle = resolveElevationContourColor(level.elevationMeters, theme.isDark);
      ctx.lineWidth = indexPx * invScale;
      ctx.stroke();
    }

    // Pass C: Downhill Hachure Ticks (`示坡线`) pointing strictly along `downhillAngle`
    for (let i = 0; i < landContours.length; i += 1) {
      const level = landContours[i];
      const hachures = level.downhillHachures;
      if (!hachures || hachures.length === 0) continue;

      const isAlpine = level.elevationMeters > 2700;
      const tickLenWorld = (isAlpine ? 5.8 : level.isIndex ? 5.2 : 4.4) * invScale;
      const tickPx = level.isIndex ? 1.35 : 1.05;

      ctx.beginPath();
      let tickCount = 0;
      for (let h = 0; h < hachures.length; h += 1) {
        const tick = hachures[h];
        if (clipBounds && !isPointInPaddedBounds(tick.position, clipBounds, pad)) {
          continue;
        }
        const x0 = tick.position[0];
        const y0 = tick.position[1];
        const x1 = x0 + Math.cos(tick.downhillAngle) * tickLenWorld;
        const y1 = y0 + Math.sin(tick.downhillAngle) * tickLenWorld;
        ctx.moveTo(x0, y0);
        ctx.lineTo(x1, y1);
        tickCount += 1;
      }
      if (tickCount === 0) continue;

      if (hasBackdrop || isTracing || theme.isDark || isAlpine) {
        ctx.globalAlpha = 1;
        ctx.strokeStyle = contrastHalo;
        ctx.lineWidth = (tickPx + 1.4) * invScale;
        ctx.stroke();
      }

      ctx.globalAlpha = 0.96;
      ctx.strokeStyle = resolveElevationContourColor(level.elevationMeters, theme.isDark);
      ctx.lineWidth = tickPx * invScale;
      ctx.stroke();
    }
  } else {
    // Graceful fallback for legacy/synthetic scenes without pre-smoothed `elevationContours`
    const fallbackSegs = extractContourSegments(scene);
    if (fallbackSegs.length > 0) {
      ctx.globalAlpha = hasBackdrop ? 0.9 : 0.92;
      ctx.strokeStyle = resolveElevationContourColor(1200, theme.isDark);
      ctx.lineWidth = 1.25 * invScale;
      ctx.beginPath();
      for (let i = 0; i < fallbackSegs.length; i += 1) {
        const [a, b] = fallbackSegs[i];
        if (
          clipBounds &&
          !isPointInPaddedBounds(a, clipBounds, pad) &&
          !isPointInPaddedBounds(b, clipBounds, pad)
        ) {
          continue;
        }
        ctx.moveTo(a[0], a[1]);
        ctx.lineTo(b[0], b[1]);
      }
      ctx.stroke();
    }
  }

  // 3. High-contrast upright elevation numbers with band-colored pill backing
  if (drawLabels) {
    const placedLabels = selectContourElevationLabels(landContours, bathyContours, {
      viewportScale: safeScale,
      visibleWorldBounds: clipBounds,
      maxLabels: 44,
    });
    if (placedLabels.length > 0) {
      const screenFontPx = clamp(10.0 * Math.pow(safeScale, 0.12), 9.2, 12.2);
      const worldFontPx = screenFontPx * invScale;
      const padX = 3.6 * invScale;
      const padY = 1.8 * invScale;
      const pillBorderW = 1.05 * invScale;
      const pillFill = theme.isDark
        ? 'rgba(9, 15, 28, 0.91)'
        : 'rgba(255, 253, 248, 0.94)';

      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = `700 ${worldFontPx}px ${theme.typography.monoFamily}`;

      for (let i = 0; i < placedLabels.length; i += 1) {
        const lbl = placedLabels[i];
        const bandColor = lbl.isBathymetry
          ? resolveBathymetryContourColor(lbl.elevationMeters, theme.isDark)
          : resolveElevationContourColor(lbl.elevationMeters, theme.isDark);
        const measuredW = ctx.measureText(lbl.text).width;
        const textW = Math.max(
          Number.isFinite(measuredW) ? measuredW : 0,
          lbl.text.length * worldFontPx * 0.58,
        );
        const pillW = textW + padX * 2;
        const pillH = worldFontPx + padY * 2;

        ctx.save();
        ctx.translate(lbl.position[0], lbl.position[1]);
        ctx.rotate(lbl.angleRad);

        traceRoundedPillPath(
          ctx,
          -pillW * 0.5,
          -pillH * 0.5,
          pillW,
          pillH,
          pillH * 0.42,
        );
        ctx.globalAlpha = 1;
        ctx.fillStyle = pillFill;
        ctx.fill();
        ctx.strokeStyle = bandColor;
        ctx.globalAlpha = 0.86;
        ctx.lineWidth = pillBorderW;
        ctx.stroke();

        ctx.globalAlpha = 1;
        ctx.fillStyle = bandColor;
        ctx.fillText(lbl.text, 0, 0);
        ctx.restore();
      }
    }
  }

  ctx.restore();
}

function drawRivers(
  ctx: CanvasRenderingContext2D,
  rivers: readonly RenderedRiver[],
  theme: ThemeTokens,
  scaleComp = 1,
): void {
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.strokeStyle = theme.water.riverStroke;

  for (const river of rivers) {
    const pts = river.points;
    if (pts.length < 2) continue;

    for (let i = 0; i < pts.length - 1; i += 1) {
      const w0 = river.widths[i] ?? 1.2;
      const w1 = river.widths[i + 1] ?? w0;
      ctx.lineWidth = Math.max(0.65, Math.min(7, (w0 + w1) * 0.5 * scaleComp));
      ctx.beginPath();
      ctx.moveTo(pts[i][0], pts[i][1]);
      ctx.lineTo(pts[i + 1][0], pts[i + 1][1]);
      ctx.stroke();
    }
  }

  ctx.restore();
}

/**
 * Renders lakes, flow-tapered rivers, and crisp coastlines (with soft luminous coastal
 * micro-glow in `dark-tactical`). Positioned ABOVE realms so semi-transparent territories
 * never dull rivers, lakes, or shore outlines.
 */
export function renderWaterAndCoastlinesToContext(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
  visibility: LayerVisibility,
  scaleComp = 1,
  options: { drawCoastlines?: boolean } = {},
): void {
  const drawCoastlines = options.drawCoastlines !== false;
  if (visibility.water) {
    // Inland lakes with outer bank shadow, rich water body, inner shallow shelf glow & crisp ink shore
    if (scene.lakes.length > 0) {
      ctx.save();
      ctx.lineJoin = 'round';
      ctx.beginPath();
      for (const lake of scene.lakes) {
        tracePolygonRing(ctx, lake.points);
      }
      // Outer subtle shoreline depression shadow
      ctx.strokeStyle = theme.isDark ? 'rgba(2, 6, 23, 0.45)' : 'rgba(62, 48, 32, 0.18)';
      ctx.lineWidth = Math.max(3.0, 4.4 * scaleComp);
      ctx.stroke();
      // Main lake fill
      ctx.fillStyle = theme.water.lakeFill;
      ctx.fill();
      // Clipped inner shallow aqua rim
      ctx.save();
      ctx.clip();
      ctx.strokeStyle = theme.ocean.shallow;
      ctx.globalAlpha = theme.isDark ? 0.28 : 0.44;
      ctx.lineWidth = Math.max(4.5, 9.0 * scaleComp);
      ctx.stroke();
      ctx.restore();
      // Crisp engraved shore outline
      ctx.strokeStyle = theme.water.lakeStroke;
      ctx.lineWidth = Math.max(0.85, 1.25 * scaleComp);
      ctx.stroke();
      ctx.restore();
    }

    // Flow-tapered rivers
    if (scene.rivers.length > 0) {
      drawRivers(ctx, scene.rivers, theme, scaleComp);
    }
  }

  // Smooth coastline outline + dark-tactical luminous coastal micro-glow
  if (
    drawCoastlines &&
    (visibility.terrain || visibility.biomes || visibility.water) &&
    scene.landmasses.length > 0
  ) {
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    traceLandmassPaths(ctx, scene.landmasses);

    if (theme.id === 'dark-tactical' || theme.land.coastGlow) {
      const glow = theme.land.coastGlow ?? theme.land.coastlineStroke;
      ctx.strokeStyle = glow;
      ctx.globalAlpha = theme.isDark ? 0.24 : 0.14;
      ctx.lineWidth = Math.max(2.6, theme.land.coastlineWidth * 3.4 * scaleComp);
      ctx.stroke();

      ctx.globalAlpha = theme.isDark ? 0.46 : 0.24;
      ctx.lineWidth = Math.max(1.8, theme.land.coastlineWidth * 1.8 * scaleComp);
      ctx.stroke();
    }

    ctx.globalAlpha = 1;
    ctx.strokeStyle = theme.land.coastlineStroke;
    ctx.lineWidth = Math.max(0.95, theme.land.coastlineWidth * scaleComp);
    ctx.stroke();
    ctx.restore();
  }
}

function hasUnclippedCustomRealms(scene: RenderScene): boolean {
  for (let i = 0; i < scene.realms.length; i += 1) {
    const realm = scene.realms[i];
    if (realm.polygons.length > 0 && realm.cellIds.length === 0) {
      return true;
    }
    for (let j = 0; j < realm.cellIds.length; j += 1) {
      const cell = scene.cells[realm.cellIds[j]];
      if (cell && !cell.isLand) {
        return true;
      }
    }
  }
  return false;
}

function shouldClipRealmsToLandmasses(
  scene: RenderScene,
  hasBackdrop: boolean,
): boolean {
  if (hasBackdrop || scene.landmasses.length === 0) {
    return false;
  }
  return !hasUnclippedCustomRealms(scene);
}

/**
 * Renders Layer B: Political realms with theme-harmonized palette mapping,
 * theme-distinct inner borders (parchment watercolor wash / modern-atlas bold solid
 * grand-strategy inner band / dark-tactical luminous rim), and outer borders.
 */
export function renderRealmsToContext(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
  options: {
    scaleComp?: number;
    drawBorders?: boolean;
    drawFills?: boolean;
    clipToLandmasses?: boolean;
  } = {},
): void {
  if (!scene.realms.length) return;
  const scaleComp = options.scaleComp ?? 1;
  const drawFills = options.drawFills !== false;
  const drawBorders = options.drawBorders !== false;
  const clipToLandmasses =
    options.clipToLandmasses ?? shouldClipRealmsToLandmasses(scene, false);

  if (drawFills) {
    ctx.save();
    // Clip realm fills strictly to landmasses (skipped in tracing-overlay backdrop mode)
    if (clipToLandmasses && scene.landmasses.length > 0) {
      traceLandmassPaths(ctx, scene.landmasses);
      ctx.clip();
    }

    for (let idx = 0; idx < scene.realms.length; idx += 1) {
      const realm = scene.realms[idx];
      if (!realm.polygons.length) continue;

      const fillColor = resolveRealmPaletteColor(realm, idx, theme);
      const borderColor = resolveRealmBorderColor(realm, idx, theme);

      ctx.save();
      ctx.beginPath();
      for (const poly of realm.polygons) {
        for (let rIdx = 0; rIdx < poly.length; rIdx += 1) {
          traceOrientedPolygonRing(ctx, poly[rIdx], rIdx === 0);
        }
      }

      // Translucent realm wash letting relief hillshade & biomes breathe underneath
      ctx.fillStyle = fillColor;
      ctx.globalAlpha = theme.realms.fillOpacity;
      ctx.fill('nonzero');

      // Theme-tailored inner border finish (clipped strictly inside each realm polygon)
      ctx.clip('nonzero');
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';

      if (theme.id === 'modern-atlas' || theme.id === 'tracing-overlay') {
        // Grand-strategy / tracing-overlay crisp inner-edge band for high contrast over terrain or artwork
        const innerW = (theme.realms.innerBorderWidth ?? 6) * scaleComp;
        ctx.strokeStyle = fillColor;
        ctx.globalAlpha = theme.realms.innerGlowOpacity ?? 0.36;
        ctx.lineWidth = innerW;
        ctx.stroke();
      } else if (theme.id === 'parchment-fantasy') {
        // Layered soft watercolor inner-edge bleed
        const outerFringeW = (theme.realms.innerBorderWidth ?? 11) * scaleComp;
        ctx.strokeStyle = borderColor;
        ctx.globalAlpha = Math.min(0.24, (theme.realms.innerGlowOpacity ?? 0.34) * 0.6);
        ctx.lineWidth = outerFringeW;
        ctx.stroke();

        ctx.globalAlpha = Math.min(0.42, theme.realms.innerGlowOpacity ?? 0.36);
        ctx.lineWidth = outerFringeW * 0.45;
        ctx.stroke();
      } else {
        // Dark-tactical luminous neon inner border halo
        const glowW = (theme.realms.innerBorderWidth ?? 9) * scaleComp;
        ctx.strokeStyle = borderColor;
        ctx.globalAlpha = theme.realms.innerGlowOpacity ?? 0.42;
        ctx.lineWidth = glowW;
        ctx.stroke();
      }

      ctx.restore();
    }

    ctx.restore();
  }

  // Crisp political borders
  if (drawBorders) {
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (theme.realms.borderDash.length > 0) {
      ctx.setLineDash(theme.realms.borderDash.map((d) => d * scaleComp));
    }

    const borderBoost = theme.id === 'modern-atlas' ? 1.12 : 1.0;

    for (let idx = 0; idx < scene.realms.length; idx += 1) {
      const realm = scene.realms[idx];
      const stroke = resolveRealmBorderColor(realm, idx, theme);
      ctx.strokeStyle = stroke;
      ctx.lineWidth = Math.max(1.0, theme.realms.borderWidth * borderBoost * scaleComp);
      ctx.globalAlpha = theme.isDark ? 0.94 : 0.88;

      if (realm.borderSegments.length > 0) {
        ctx.beginPath();
        for (const seg of realm.borderSegments) {
          if (seg.length < 2) continue;
          ctx.moveTo(seg[0][0], seg[0][1]);
          for (let i = 1; i < seg.length; i += 1) {
            ctx.lineTo(seg[i][0], seg[i][1]);
          }
        }
        ctx.stroke();
      } else if (realm.polygons.length > 0) {
        ctx.beginPath();
        for (const poly of realm.polygons) {
          for (const ring of poly) {
            tracePolygonRing(ctx, ring);
          }
        }
        ctx.stroke();
      }
    }

    ctx.setLineDash([]);
    ctx.restore();
  }
}

function drawRealmHighlights(
  ctx: CanvasRenderingContext2D,
  realms: readonly RenderedRealm[],
  theme: ThemeTokens,
  selectedEntityId?: string | null,
  highlightedEntityIds?: ReadonlySet<string>,
  highlightColors?: ReadonlyMap<string, string>,
  scaleComp = 1,
): void {
  for (const realm of realms) {
    const isSelected = selectedEntityId === realm.id;
    const isHighlighted = Boolean(highlightedEntityIds?.has(realm.id));
    if (!isSelected && !isHighlighted) continue;

    const glowColor =
      highlightColors?.get(realm.id) ??
      (isSelected ? theme.overlays.selectionRing : theme.overlays.hoverRing);

    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    if (realm.polygons.length > 0) {
      for (const poly of realm.polygons) {
        for (const ring of poly) {
          tracePolygonRing(ctx, ring);
        }
      }
    } else {
      for (const seg of realm.borderSegments) {
        if (seg.length < 2) continue;
        ctx.moveTo(seg[0][0], seg[0][1]);
        for (let i = 1; i < seg.length; i += 1) {
          ctx.lineTo(seg[i][0], seg[i][1]);
        }
      }
    }

    ctx.strokeStyle = glowColor;
    ctx.globalAlpha = 0.34;
    ctx.lineWidth = (theme.realms.borderWidth + 6) * scaleComp;
    ctx.stroke();

    ctx.globalAlpha = 0.92;
    ctx.lineWidth = (theme.realms.borderWidth + 1.5) * scaleComp;
    ctx.stroke();
    ctx.restore();
  }
}

/**
 * Renders secondary administrative provinces with LOD gating:
 * - World LOD (`scale < 0.8`): hidden to keep macro view clean and uncluttered
 * - Region / Detail LOD (`scale >= 0.8`): soft translucent wash (CW/CCW `'nonzero'`, zero holes)
 *   plus refined dashed province borders strictly lighter than primary realm borders.
 */
export function renderProvincesToContext(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
  options: {
    scaleComp?: number;
    lodTier?: ZoomLodTier;
    disableLodFiltering?: boolean;
    clipToLandmasses?: boolean;
  } = {},
): void {
  const provinces = scene.provinces;
  if (!provinces || provinces.length === 0) return;
  if (!options.disableLodFiltering && options.lodTier === 'world') return;

  const scaleComp = options.scaleComp ?? 1;
  const clipToLandmasses =
    options.clipToLandmasses ?? shouldClipRealmsToLandmasses(scene, false);

  const fillAlpha =
    theme.id === 'tracing-overlay' ? 0.08 : theme.isDark ? 0.11 : 0.095;
  const borderWidth = Math.max(0.85, theme.realms.borderWidth * 0.56 * scaleComp);
  const borderAlpha = theme.isDark ? 0.76 : 0.72;

  // Pass 1: Subtle micro-transparent province wash (never overpowering realm colors)
  ctx.save();
  if (clipToLandmasses && scene.landmasses.length > 0 && !scene.streetLayout) {
    traceLandmassPaths(ctx, scene.landmasses);
    ctx.clip();
  }
  for (let idx = 0; idx < provinces.length; idx += 1) {
    const province = provinces[idx];
    if (!province.polygons.length) continue;

    const fillColor =
      province.color?.trim() ||
      theme.realms.palette[idx % Math.max(1, theme.realms.palette.length)] ||
      '#64748b';

    ctx.beginPath();
    for (const poly of province.polygons) {
      for (let rIdx = 0; rIdx < poly.length; rIdx += 1) {
        traceOrientedPolygonRing(ctx, poly[rIdx], rIdx === 0);
      }
    }
    ctx.fillStyle = fillColor;
    ctx.globalAlpha = fillAlpha;
    ctx.fill('nonzero');
  }
  ctx.restore();

  // Pass 2: Crisp fine dashed province boundaries (`[6, 4]`)
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.setLineDash([6 * scaleComp, 4 * scaleComp]);
  ctx.lineWidth = borderWidth;
  ctx.globalAlpha = borderAlpha;

  for (let idx = 0; idx < provinces.length; idx += 1) {
    const province = provinces[idx];
    if (!province.polygons.length) continue;

    const strokeColor =
      province.borderColor?.trim() ||
      province.color?.trim() ||
      theme.typography.regionColor;
    ctx.strokeStyle = strokeColor;
    ctx.beginPath();
    for (const poly of province.polygons) {
      for (let rIdx = 0; rIdx < poly.length; rIdx += 1) {
        traceOrientedPolygonRing(ctx, poly[rIdx], rIdx === 0);
      }
    }
    ctx.stroke();
  }

  ctx.setLineDash([]);
  ctx.restore();
}

function drawProvinceHighlights(
  ctx: CanvasRenderingContext2D,
  provinces: readonly RenderedProvince[] | undefined,
  theme: ThemeTokens,
  selectedEntityId?: string | null,
  highlightedEntityIds?: ReadonlySet<string>,
  highlightColors?: ReadonlyMap<string, string>,
  scaleComp = 1,
): void {
  if (!provinces || provinces.length === 0) return;
  for (const province of provinces) {
    const isSelected = selectedEntityId === province.id;
    const isHighlighted = Boolean(highlightedEntityIds?.has(province.id));
    if (!isSelected && !isHighlighted) continue;
    if (!province.polygons.length) continue;

    const glowColor =
      highlightColors?.get(province.id) ??
      (isSelected ? theme.overlays.selectionRing : theme.overlays.hoverRing);

    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    for (const poly of province.polygons) {
      for (let rIdx = 0; rIdx < poly.length; rIdx += 1) {
        traceOrientedPolygonRing(ctx, poly[rIdx], rIdx === 0);
      }
    }

    ctx.strokeStyle = glowColor;
    ctx.globalAlpha = 0.3;
    ctx.lineWidth = (theme.realms.borderWidth + 4.5) * scaleComp;
    ctx.stroke();

    ctx.globalAlpha = 0.92;
    ctx.setLineDash([6 * scaleComp, 4 * scaleComp]);
    ctx.lineWidth = Math.max(1.4, theme.realms.borderWidth * 0.85 * scaleComp);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();
  }
}

function filterLabelsByVisibility(
  labels: RenderScene['labels'],
  visibility: LayerVisibility,
): RenderScene['labels'] {
  return labels.filter((lbl) => {
    if (lbl.layer === 'realms' && !visibility.realms) return false;
    if (lbl.layer === 'provinces' && visibility.provinces === false) return false;
    if (lbl.layer === 'settlements' && !visibility.settlements) return false;
    if (lbl.layer === 'annotations' && !visibility.annotations) return false;
    return true;
  });
}

function drawLabelsOnCanvas(
  ctx: CanvasRenderingContext2D,
  labels: readonly PositionedLabel[],
  theme: ThemeTokens,
  viewportScale: number,
): void {
  const safeScale = Math.max(0.25, viewportScale);

  ctx.save();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';

  for (const label of labels) {
    const worldFontSize = label.computedFontSize / safeScale;
    const weight =
      label.style === 'realm' || label.style === 'capital'
        ? '700'
        : label.style === 'province' || label.style === 'city'
          ? '600'
          : '500';
    const italic = label.italic || label.style === 'water' ? 'italic ' : '';
    const family = resolveLabelFontFamily(label, theme);
    const text = label.uppercase ? label.text.toUpperCase() : label.text;
    const spacing = getLabelLetterSpacing(label, theme.id) / safeScale;

    ctx.font = `${italic}${weight} ${worldFontSize}px ${family}`;
    const [x, y] = label.anchorPosition;

    const drawTextWithTracking = (mode: 'stroke' | 'fill'): void => {
      if (spacing <= 0.15 || text.length <= 1) {
        if (mode === 'stroke') ctx.strokeText(text, x, y);
        else ctx.fillText(text, x, y);
        return;
      }

      // Manual tracking for crisp spaced cartographic realm titles
      const chars = Array.from(text);
      const widths = chars.map((c) => ctx.measureText(c).width);
      const totalW =
        widths.reduce((acc, w) => acc + w, 0) + spacing * (chars.length - 1);
      let cursor = x - totalW * 0.5;
      ctx.textAlign = 'left';
      for (let i = 0; i < chars.length; i += 1) {
        if (mode === 'stroke') ctx.strokeText(chars[i], cursor, y);
        else ctx.fillText(chars[i], cursor, y);
        cursor += widths[i] + spacing;
      }
      ctx.textAlign = 'center';
    };

    ctx.globalAlpha =
      label.style === 'realm'
        ? 0.9
        : label.style === 'province'
          ? 0.86
          : 0.96;
    ctx.strokeStyle = theme.typography.haloColor;
    ctx.lineWidth =
      (theme.typography.haloWidth / safeScale) *
      (label.style === 'realm' ? 1.18 : label.style === 'province' ? 1.06 : 1);
    drawTextWithTracking('stroke');

    ctx.fillStyle = resolveLabelColor(label, theme);
    drawTextWithTracking('fill');
  }

  ctx.restore();
}

function isSettlementVisibleAtLod(
  settlement: SettlementEntity,
  lodTier: ZoomLodTier,
  isBoosted: boolean,
): boolean {
  if (isBoosted || lodTier === 'detail') return true;
  if (lodTier === 'region') {
    return settlement.kind !== 'village' && settlement.kind !== 'ruin';
  }
  // world tier (`scale < 0.8`): capitals, major cities, and major airport hubs
  return (
    settlement.kind === 'capital' ||
    (settlement.kind === 'city' && settlement.importance >= 4) ||
    (settlement.kind === 'airport' && settlement.importance >= 3)
  );
}

/**
 * Renders Layer A (pure geography base: ocean, dual-state bathymetry, grid, coastal shelf & ripples,
 * landmass base, biomes, NW 315° hillshade, topographic contours, and paper texture).
 * Supports optional `clipBounds` culling for high-speed viewport detail tiling and
 * `'bathymetry'` seabed focus mode.
 */
export function renderGeographyBaseToContext(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
  visibility: LayerVisibility,
  background: 'theme' | 'transparent' | string = 'theme',
  paperTile: HTMLCanvasElement | null = null,
  clipBounds?: BBox,
  zLayerMode: 'surface' | 'bathymetry' = 'surface',
  landmarkNameOverrides?: ReadonlyMap<string, string>,
  skipCoordinateGrid = false,
  viewportScale = 1,
): void {
  if (zLayerMode === 'bathymetry') {
    // Dedicated seabed perspective: vivid 5-tier bathymetry ocean + luminous isobaths + seamless abyssal edge fade + muted dark land silhouette
    if (background !== 'transparent') {
      const rx0 = clipBounds ? Math.min(0, clipBounds[0]) : 0;
      const ry0 = clipBounds ? Math.min(0, clipBounds[1]) : 0;
      const rw = clipBounds ? Math.max(scene.width, clipBounds[2]) - rx0 : scene.width;
      const rh = clipBounds ? Math.max(scene.height, clipBounds[3]) - ry0 : scene.height;
      ctx.fillStyle = BATHYMETRY_ABYSSAL_BG;
      ctx.fillRect(rx0, ry0, rw, rh);
    }

    drawOceanBathymetry(ctx, scene, theme, 'bathymetry', clipBounds);

    if (background !== 'transparent') {
      drawBathymetrySeamlessEdgeFade(ctx, scene);
    }

    if (!skipCoordinateGrid && visibility.grid) {
      drawCoordinateGrid(ctx, scene, theme, true);
    }

    drawBathymetryLandSilhouette(ctx, scene, theme);
    return;
  }

  // Settlement / multi-tier citadel / underworld / rural village street-map mode:
  // replace rough world Voronoi ocean/biomes with crisp cartographic street layout.
  if (scene.streetLayout) {
    renderStreetLayoutToContext(ctx, scene.streetLayout, theme, {
      sceneWidth: scene.width,
      sceneHeight: scene.height,
      scaleComp: 1,
      viewportScale,
      paperTile,
      background,
      showGrid: visibility.grid,
      clipBounds,
      landmarkNameOverrides,
    });
    return;
  }

  drawOceanBackground(ctx, scene, theme, background, clipBounds);

  // 5-tier surface or rich hypsometric ocean bathymetry receding behind land and political realms
  const hypsometricOn = visibility.hypsometric === true;
  if (background !== 'transparent' && (visibility.water || visibility.terrain || hypsometricOn)) {
    drawOceanBathymetry(
      ctx,
      scene,
      theme,
      hypsometricOn ? 'hypsometric' : 'surface',
      clipBounds,
      visibility.contours === true,
    );
    if (background === 'theme') {
      drawOceanSeamlessEdgeFade(ctx, scene, theme);
    }
  }

  if (!skipCoordinateGrid) {
    if (visibility.grid) {
      drawCoordinateGrid(ctx, scene, theme, false);
    } else if (theme.id === 'dark-tactical' && background === 'theme') {
      // Subtle signature tactical bathymetric grid even when explicit grid layer is off
      drawCoordinateGrid(ctx, scene, theme, true);
    }
  }

  if (visibility.water || visibility.terrain || hypsometricOn) {
    drawCoastalShelfAndRipples(ctx, scene, theme);
  }

  drawLandAndBiomes(ctx, scene, theme, visibility, paperTile, clipBounds);
}

/**
 * Renders all static cartographic base layers in canonical painter's order:
 *   Geography (ocean/biomes/hypsometric/farmland/hillshade) -> Realms -> Contours -> Water & Coastlines -> Feature Symbols.
 * Keeps rivers, lakes, and coastlines crisp on top of translucent political territories.
 */
export function renderBaseLayersToContext(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
  visibility: LayerVisibility,
  background: 'theme' | 'transparent' | string = 'theme',
  paperTile: HTMLCanvasElement | null = null,
  options: { lodTier?: ZoomLodTier; scaleComp?: number; clipBounds?: BBox } = {},
): void {
  renderGeographyBaseToContext(
    ctx,
    scene,
    theme,
    visibility,
    background,
    paperTile,
    options.clipBounds,
  );

  if (visibility.realms) {
    renderRealmsToContext(ctx, scene, theme, {
      scaleComp: options.scaleComp ?? 1,
      clipToLandmasses: shouldClipRealmsToLandmasses(scene, false),
    });
  }

  if (visibility.provinces !== false && scene.provinces && scene.provinces.length > 0) {
    renderProvincesToContext(ctx, scene, theme, {
      scaleComp: options.scaleComp ?? 1,
      lodTier: options.lodTier,
      disableLodFiltering: options.lodTier === undefined,
      clipToLandmasses: shouldClipRealmsToLandmasses(scene, false),
    });
  }

  if (!scene.streetLayout && visibility.contours === true) {
    renderElevationAndBathymetryContoursToContext(ctx, scene, theme, 1, {
      scaleComp: options.scaleComp ?? 1,
      visibleWorldBounds: options.clipBounds,
      hasBackdrop: false,
      drawLabels: visibility.labels,
    });
  }

  renderWaterAndCoastlinesToContext(
    ctx,
    scene,
    theme,
    visibility,
    options.scaleComp ?? 1,
    { drawCoastlines: !scene.streetLayout },
  );

  if (
    shouldRenderReliefStamps(visibility, {
      hasBackdrop: false,
      themeId: theme.id,
      hasStreetLayout: Boolean(scene.streetLayout),
    })
  ) {
    drawReliefStampsCanvas(ctx, buildReliefStampLayout(scene), theme, {
      lodTier: options.lodTier,
      visibleWorldBounds: options.clipBounds,
      includeVegetation: visibility.vegetation !== false,
    });
  }
}

interface DetailTileCache {
  canvas: HTMLCanvasElement;
  key: string;
  worldBounds: BBox;
  pixelScale: number;
  viewportScale: number;
  dpr: number;
}

/**
 * Stateful Canvas 2D Map Renderer with decoupled Geography (Layer A) + Political (Layer B)
 * offscreen caches and dynamic high-zoom viewport crispness (`scale > 2.0`).
 */
export class MapCanvasRenderer {
  private geoCacheCanvas: HTMLCanvasElement | null = null;
  private geoCacheKey = '';
  private geoCacheBuildCount = 0;

  private politicalCacheCanvas: HTMLCanvasElement | null = null;
  private politicalCacheKey = '';
  private politicalCacheBuildCount = 0;

  private detailCache: DetailTileCache | null = null;
  private detailCacheBuildCount = 0;

  private frameCount = 0;
  private paperTiles = new Map<string, HTMLCanvasElement | null>();

  public getStats(): MapCanvasRendererStats {
    return {
      geoCacheBuildCount: this.geoCacheBuildCount,
      politicalCacheBuildCount: this.politicalCacheBuildCount,
      detailCacheBuildCount: this.detailCacheBuildCount,
      frameCount: this.frameCount,
      lastGeoCacheKey: this.geoCacheKey,
      lastPoliticalCacheKey: this.politicalCacheKey,
    };
  }

  private getPaperTile(theme: ThemeTokens): HTMLCanvasElement | null {
    if (!this.paperTiles.has(theme.id)) {
      this.paperTiles.set(theme.id, createProceduralPaperCanvas(theme));
    }
    return this.paperTiles.get(theme.id) ?? null;
  }

  private computeCacheBucket(scene: RenderScene, dpr: number): number {
    const maxScaleX = MAX_CACHE_DIMENSION / Math.max(1, scene.width);
    const maxScaleY = MAX_CACHE_DIMENSION / Math.max(1, scene.height);
    const cacheScale = Math.max(
      1,
      Math.min(2.2, Math.max(dpr, 1.5), maxScaleX, maxScaleY),
    );
    return Math.round(cacheScale * 4) / 4;
  }

  /**
   * Layer A: Pure geography offscreen cache.
   * Key depends strictly on `(geographyRevision, theme.id, geoVisibilityMask, bucket, size, background)`.
   * City renames, annotations, route edits, and political territory painting NEVER invalidate Layer A.
   */
  private ensureGeoCache(
    scene: RenderScene,
    theme: ThemeTokens,
    visibility: LayerVisibility,
    dpr: number,
    background: 'theme' | 'transparent' | string,
    zLayerMode: 'surface' | 'bathymetry' = 'surface',
    landmarkNameOverrides?: ReadonlyMap<string, string>,
    skipCoordinateGrid = false,
  ): HTMLCanvasElement | null {
    if (typeof document === 'undefined') return null;

    const cacheBucket = this.computeCacheBucket(scene, dpr);
    const geoMask = computeGeoLayerMask(visibility);
    const geoRev = getGeographyRevision(scene);
    const streetSig = buildStreetCacheSignature(scene, landmarkNameOverrides);
    const key = `geo:${geoRev}|${theme.id}|${geoMask}|${cacheBucket}|${scene.width}x${scene.height}|${background}|z:${zLayerMode}|ng:${skipCoordinateGrid ? 1 : 0}|st:${streetSig}`;

    if (this.geoCacheCanvas && this.geoCacheKey === key) {
      return this.geoCacheCanvas;
    }

    const canvas = this.geoCacheCanvas ?? document.createElement('canvas');
    const targetW = Math.max(1, Math.round(scene.width * cacheBucket));
    const targetH = Math.max(1, Math.round(scene.height * cacheBucket));
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    ctx.setTransform(cacheBucket, 0, 0, cacheBucket, 0, 0);
    ctx.clearRect(0, 0, scene.width, scene.height);

    renderGeographyBaseToContext(
      ctx,
      scene,
      theme,
      visibility,
      background,
      this.getPaperTile(theme),
      undefined,
      zLayerMode,
      landmarkNameOverrides,
      skipCoordinateGrid,
    );

    this.geoCacheCanvas = canvas;
    this.geoCacheKey = key;
    this.geoCacheBuildCount += 1;
    return canvas;
  }

  /**
   * Layer B: Political realms offscreen cache.
   * Key depends strictly on `(politicalRevision, geographyRevision, theme.id, bucket, size)`.
   * Only rebuilt when political territories/colors change (or theme/landmass changes).
   */
  private ensurePoliticalCache(
    scene: RenderScene,
    theme: ThemeTokens,
    visibility: LayerVisibility,
    dpr: number,
  ): HTMLCanvasElement | null {
    if (typeof document === 'undefined') return null;
    if (!visibility.realms || scene.realms.length === 0) return null;

    const cacheBucket = this.computeCacheBucket(scene, dpr);
    const geoRev = getGeographyRevision(scene);
    const polRev = getPoliticalRevision(scene);
    const clipToLandmasses = shouldClipRealmsToLandmasses(scene, false);
    const key = `pol:${polRev}|geo:${geoRev}|${theme.id}|${cacheBucket}|${scene.width}x${scene.height}|clip:${clipToLandmasses ? 1 : 0}`;

    if (this.politicalCacheCanvas && this.politicalCacheKey === key) {
      return this.politicalCacheCanvas;
    }

    const canvas = this.politicalCacheCanvas ?? document.createElement('canvas');
    const targetW = Math.max(1, Math.round(scene.width * cacheBucket));
    const targetH = Math.max(1, Math.round(scene.height * cacheBucket));
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    ctx.setTransform(cacheBucket, 0, 0, cacheBucket, 0, 0);
    ctx.clearRect(0, 0, scene.width, scene.height);

    renderRealmsToContext(ctx, scene, theme, {
      scaleComp: 1,
      drawFills: true,
      drawBorders: true,
      clipToLandmasses,
    });

    this.politicalCacheCanvas = canvas;
    this.politicalCacheKey = key;
    this.politicalCacheBuildCount += 1;
    return canvas;
  }

  /**
   * High-Zoom Detail Viewport Cache (`scale > 2.0`, and up to `16x` for street-city maps).
   * Renders ONLY the currently visible padded viewport rect onto an offscreen canvas sized to
   * `(visibleScreenW * dpr, visibleScreenH * dpr)` (capped sensibly at `<= 3072px` per side for
   * street layouts, `<= 2400px` for world maps) so 600%–1600% city roofs, alleys, stalls, and
   * landmarks stay at 100% native device-pixel vector sharpness with zero blur!
   */
  private ensureHighZoomDetailCache(
    scene: RenderScene,
    theme: ThemeTokens,
    visibility: LayerVisibility,
    viewport: ViewportTransform,
    dpr: number,
    background: 'theme' | 'transparent' | string,
    zLayerMode: 'surface' | 'bathymetry' = 'surface',
    landmarkNameOverrides?: ReadonlyMap<string, string>,
    skipCoordinateGrid = false,
  ): DetailTileCache | null {
    if (typeof document === 'undefined') return null;

    const visible = getVisibleWorldBounds(viewport);
    const geoRev = getGeographyRevision(scene);
    const polRev = getPoliticalRevision(scene);
    const geoMask = computeGeoLayerMask(visibility);
    const realmsFlag = zLayerMode === 'surface' && visibility.realms ? 1 : 0;
    const clipToLandmasses = shouldClipRealmsToLandmasses(scene, false);
    const streetSig = buildStreetCacheSignature(scene, landmarkNameOverrides);
    const isStreetCity = Boolean(scene.streetLayout);
    const streetLodTier = isStreetCity ? resolveStreetZoomLod(viewport.scale).tier : 0;
    const baseKey = `det:${geoRev}|${polRev}|${theme.id}|${geoMask}|${realmsFlag}|${background}|z:${zLayerMode}|ng:${skipCoordinateGrid ? 1 : 0}|clip:${clipToLandmasses ? 1 : 0}|slod:${streetLodTier}|st:${streetSig}`;
    const desiredPixelScale = viewport.scale * dpr;

    if (this.detailCache && this.detailCache.key === baseKey) {
      const b = this.detailCache.worldBounds;
      const zoomRatio = viewport.scale / Math.max(0.1, this.detailCache.viewportScale);
      const sameDpr = Math.abs(dpr - this.detailCache.dpr) < 0.01;
      const coversViewport =
        visible[0] >= b[0] &&
        visible[1] >= b[1] &&
        visible[2] <= b[2] &&
        visible[3] <= b[3];
      const minRatio = isStreetCity ? 0.94 : 0.85;
      const maxRatio = isStreetCity ? 1.05 : 1.18;
      if (coversViewport && sameDpr && zoomRatio >= minRatio && zoomRatio <= maxRatio) {
        return this.detailCache;
      }
    }

    const visW = Math.max(1, visible[2] - visible[0]);
    const visH = Math.max(1, visible[3] - visible[1]);
    const maxDetailDim = isStreetCity
      ? MAX_STREET_DETAIL_CACHE_DIMENSION
      : MAX_DETAIL_CACHE_DIMENSION;
    let marginRatio = DETAIL_VIEWPORT_MARGIN_RATIO;
    if (isStreetCity) {
      // Preserve 100% native device-pixel sharpness up to 16x zoom by adapting pan margin
      // so (visibleScreen * dpr) never gets needlessly downscaled by margin overflow.
      const maxAllowedFactor = Math.min(
        maxDetailDim / Math.max(1, visW * desiredPixelScale),
        maxDetailDim / Math.max(1, visH * desiredPixelScale),
      );
      if (maxAllowedFactor < 1 + DETAIL_VIEWPORT_MARGIN_RATIO * 2) {
        marginRatio = clamp((maxAllowedFactor - 1) * 0.5, 0.02, DETAIL_VIEWPORT_MARGIN_RATIO);
      }
    }
    const marginX = visW * marginRatio;
    const marginY = visH * marginRatio;

    const tileMinX = visible[0] - marginX;
    const tileMinY = visible[1] - marginY;
    const tileMaxX = visible[2] + marginX;
    const tileMaxY = visible[3] + marginY;
    const tileWorldW = Math.max(1, tileMaxX - tileMinX);
    const tileWorldH = Math.max(1, tileMaxY - tileMinY);

    const maxScaleForCap = Math.min(
      maxDetailDim / tileWorldW,
      maxDetailDim / tileWorldH,
    );
    const effectiveScale = Math.max(1, Math.min(desiredPixelScale, maxScaleForCap));
    const backingW = Math.max(1, Math.min(maxDetailDim, Math.round(tileWorldW * effectiveScale)));
    const backingH = Math.max(1, Math.min(maxDetailDim, Math.round(tileWorldH * effectiveScale)));

    const canvas = this.detailCache?.canvas ?? document.createElement('canvas');
    if (canvas.width !== backingW || canvas.height !== backingH) {
      canvas.width = backingW;
      canvas.height = backingH;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    const sx = backingW / tileWorldW;
    const sy = backingH / tileWorldH;
    ctx.setTransform(sx, 0, 0, sy, -tileMinX * sx, -tileMinY * sy);
    ctx.clearRect(tileMinX, tileMinY, tileWorldW, tileWorldH);

    const tileBounds: BBox = [tileMinX, tileMinY, tileMaxX, tileMaxY];
    renderGeographyBaseToContext(
      ctx,
      scene,
      theme,
      visibility,
      background,
      this.getPaperTile(theme),
      tileBounds,
      zLayerMode,
      landmarkNameOverrides,
      skipCoordinateGrid,
      viewport.scale,
    );

    if (zLayerMode === 'surface' && visibility.realms && scene.realms.length > 0) {
      const detailScaleComp = computeRouteScaleComp(viewport.scale);
      renderRealmsToContext(ctx, scene, theme, {
        scaleComp: detailScaleComp,
        drawFills: true,
        drawBorders: false, // Borders drawn live on foreground vector pass for razor sharpness
        clipToLandmasses,
      });
    }

    const entry: DetailTileCache = {
      canvas,
      key: baseKey,
      worldBounds: tileBounds,
      pixelScale: effectiveScale,
      viewportScale: viewport.scale,
      dpr,
    };
    this.detailCache = entry;
    this.detailCacheBuildCount += 1;
    return entry;
  }

  /** Clears cached offscreen canvases (call on unmount if desired). */
  public dispose(): void {
    if (this.geoCacheCanvas) {
      this.geoCacheCanvas.width = 0;
      this.geoCacheCanvas.height = 0;
      this.geoCacheCanvas = null;
    }
    this.geoCacheKey = '';

    if (this.politicalCacheCanvas) {
      this.politicalCacheCanvas.width = 0;
      this.politicalCacheCanvas.height = 0;
      this.politicalCacheCanvas = null;
    }
    this.politicalCacheKey = '';

    if (this.detailCache) {
      this.detailCache.canvas.width = 0;
      this.detailCache.canvas.height = 0;
      this.detailCache = null;
    }

    for (const tile of this.paperTiles.values()) {
      if (tile) {
        tile.width = 0;
        tile.height = 0;
      }
    }
    this.paperTiles.clear();
  }

  /**
   * Renders a full frame onto the visible HTMLCanvasElement with crisp high-DPR scaling,
   * 3-tier Zoom LOD, decoupled Layer A/B caching, and high-zoom anti-blur crispness.
   */
  public render(
    canvas: HTMLCanvasElement,
    scene: RenderScene,
    theme: ThemeTokens,
    options: CanvasRenderOptions,
  ): void {
    const dpr = Math.max(
      1,
      Math.min(
        3,
        options.devicePixelRatio ??
          (typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1),
      ),
    );

    const vw = Math.max(1, Math.round(options.viewport.viewportWidth));
    const vh = Math.max(1, Math.round(options.viewport.viewportHeight));
    const backingW = Math.round(vw * dpr);
    const backingH = Math.round(vh * dpr);

    if (canvas.width !== backingW || canvas.height !== backingH) {
      canvas.width = backingW;
      canvas.height = backingH;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    this.frameCount += 1;

    const visibility = mergeVisibility(options.visibility);
    const background = options.background ?? 'theme';
    const lodTier = getZoomLodTier(options.viewport.scale);
    const isHighZoom =
      options.viewport.scale > ZOOM_LOD_THRESHOLDS.regionMax ||
      (Boolean(scene.streetLayout) &&
        resolveStreetZoomLod(options.viewport.scale).tier >= 2);
    const vectorScaleComp = computeRouteScaleComp(options.viewport.scale);
    const visibleBounds = getVisibleWorldBounds(options.viewport);
    const activeZKind = resolveActiveZLayerKind(options, scene);
    const activeLayerId = options.activeZLayer?.id ?? scene.activeZLayerId;
    const isFloorWithStreetLayout =
      Boolean(scene.streetLayout) &&
      (activeZKind === 'floor' ||
        (Boolean(activeLayerId) && Boolean(scene.streetLayoutsByLayer?.[activeLayerId!])));
    const landmarkNameOverrides = scene.streetLayout
      ? buildLandmarkNameOverrideMap(
          activeZKind === 'surface'
            ? scene.settlements
            : options.activeZLayer?.settlements ?? scene.settlements,
        )
      : undefined;
    const northSafeTopWorld = computeNorthSafeTopWorld(
      options.viewport,
      scene.height,
      options.safeInsets,
    );
    const southSafeBottomWorld = computeSouthSafeBottomWorld(
      options.viewport,
      scene.height,
      options.safeInsets,
    );
    const hasBackdrop = hasRenderableBackdrop(options.backdropSource);
    const bdBounds =
      hasBackdrop && options.backdropSource
        ? resolveBackdropBounds(options.backdropSource.config, scene.width, scene.height)
        : null;
    const isBackdropTracing =
      activeZKind === 'surface' && theme.id === 'tracing-overlay' && hasBackdrop;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, vw, vh);

    // Fill outer backdrop seamlessly according to active Z-layer, multi-tier city floor & tracing mode
    if (background === 'theme') {
      if (activeZKind === 'bathymetry') {
        ctx.fillStyle = BATHYMETRY_ABYSSAL_BG;
      } else if (activeZKind === 'subterranean') {
        ctx.fillStyle = '#141219';
      } else if (activeZKind === 'sky') {
        ctx.fillStyle = theme.isDark ? '#0a162e' : '#d8ecff';
      } else if (isFloorWithStreetLayout && scene.streetLayout) {
        ctx.fillStyle = getStreetLayoutBackdropColor(theme, scene.streetLayout);
      } else if (activeZKind === 'floor') {
        ctx.fillStyle = theme.isDark ? '#0e1623' : '#efede6';
      } else if (isBackdropTracing) {
        ctx.fillStyle = theme.ui.surface;
      } else if (scene.streetLayout) {
        ctx.fillStyle = getStreetLayoutBackdropColor(theme, scene.streetLayout);
      } else {
        ctx.fillStyle = theme.ocean.deep;
      }
      ctx.fillRect(0, 0, vw, vh);
    } else if (background !== 'transparent') {
      ctx.fillStyle = background;
      ctx.fillRect(0, 0, vw, vh);
    }

    ctx.save();
    ctx.translate(options.viewport.tx, options.viewport.ty);
    ctx.scale(options.viewport.scale, options.viewport.scale);

    if (
      activeZKind === 'subterranean' ||
      activeZKind === 'sky' ||
      activeZKind === 'floor'
    ) {
      if (isFloorWithStreetLayout && scene.streetLayout) {
        // Multi-tier city floor with structured street layout (1F / 2F / 3F / B1):
        // render full stepped terrace / underworld / landmarks / streets / vertical links
        if (isHighZoom && !hasBackdrop) {
          const detail = this.ensureHighZoomDetailCache(
            scene,
            theme,
            visibility,
            options.viewport,
            dpr,
            background,
            'surface',
            landmarkNameOverrides,
          );
          if (detail) {
            const [minX, minY, maxX, maxY] = detail.worldBounds;
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = 'high';
            ctx.drawImage(detail.canvas, minX, minY, maxX - minX, maxY - minY);
          } else {
            renderGeographyBaseToContext(
              ctx,
              scene,
              theme,
              visibility,
              background,
              this.getPaperTile(theme),
              visibleBounds,
              'surface',
              landmarkNameOverrides,
              false,
              options.viewport.scale,
            );
          }
        } else {
          const cachedFloor = this.ensureGeoCache(
            scene,
            theme,
            visibility,
            dpr,
            background,
            'surface',
            landmarkNameOverrides,
          );
          if (cachedFloor) {
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = 'high';
            ctx.drawImage(cachedFloor, 0, 0, scene.width, scene.height);
          } else {
            renderGeographyBaseToContext(
              ctx,
              scene,
              theme,
              visibility,
              background,
              this.getPaperTile(theme),
              undefined,
              'surface',
              landmarkNameOverrides,
              false,
              options.viewport.scale,
            );
          }
        }
      } else {
        // Blank editable vertical layer substrate (cavern / sky / interior floorplan)
        drawNonSurfaceLayerBackdrop(
          ctx,
          scene,
          theme,
          activeZKind,
          options.viewport,
          visibility,
        );
      }

      if (hasBackdrop && options.backdropSource) {
        drawBackdropToContext(
          ctx,
          scene.width,
          scene.height,
          options.backdropSource,
          options.viewport,
          dpr,
        );
      }

      if (options.onionSkin?.enabled) {
        drawOnionSkinOverlay(
          ctx,
          scene,
          theme,
          options.onionSkin,
          activeZKind,
          vectorScaleComp,
          activeLayerId,
        );
      }

      const layerRoutes = filterStreetLayoutRoutes(
        options.activeZLayer?.routes ?? [],
        Boolean(scene.streetLayout),
      );
      if (visibility.routes && layerRoutes.length > 0) {
        drawRoutes(ctx, layerRoutes, theme, {
          selectedEntityId: options.selectedEntityId,
          highlightedEntityIds: options.highlightedEntityIds,
          highlightColors: options.highlightColors,
          viewportScale: options.viewport.scale,
          lodTier,
          disableLodFiltering: options.disableLodFiltering,
          settlements: options.activeZLayer?.settlements,
        });
      }

      if (options.verticalPortals && options.verticalPortals.length > 0) {
        const visiblePortals = isFloorWithStreetLayout
          ? filterUncoveredVerticalPortals(options.verticalPortals, scene.streetLayout)
          : options.verticalPortals;
        if (visiblePortals.length > 0) {
          drawVerticalPortals(
            ctx,
            visiblePortals,
            activeLayerId,
            theme,
            vectorScaleComp,
          );
        }
      }

      if (options.renderInteractiveOnCanvas) {
        const layerSettlements = options.activeZLayer?.settlements ?? [];
        const layerAnnotations = options.activeZLayer?.annotations ?? [];
        if (visibility.settlements && !scene.streetLayout) {
          for (const s of layerSettlements) {
            drawSettlementIcon(ctx, s, theme, vectorScaleComp);
          }
        }
        if (visibility.annotations) {
          for (const ann of layerAnnotations) {
            drawAnnotationMarker(ctx, ann, theme, vectorScaleComp);
          }
        }
      }

      const floorAnchors = filterStreetLayoutBoundaryAnchors(
        scene.boundaryAnchors,
        scene.streetLayout,
        scene.width,
        scene.height,
      );
      if (floorAnchors.length > 0) {
        if (scene.streetLayout) {
          drawStreetLayoutBoundaryAnchors(
            ctx,
            floorAnchors,
            scene.streetLayout,
            scene.width,
            scene.height,
            theme,
            options.viewport.scale,
          );
        } else {
          drawBoundaryAnchors(
            ctx,
            floorAnchors,
            scene.width,
            scene.height,
            theme,
            options.viewport.scale,
            { northSafeTopWorld, southSafeBottomWorld },
          );
        }
      }
    } else if (activeZKind === 'bathymetry') {
      // Dedicated bathymetry / seabed focus mode: vivid 5-tier ocean depth + seamless abyssal outer fade + retreated land silhouettes
      if (isHighZoom) {
        const detail = this.ensureHighZoomDetailCache(
          scene,
          theme,
          visibility,
          options.viewport,
          dpr,
          background,
          'bathymetry',
          undefined,
          true,
        );
        if (detail) {
          const [minX, minY, maxX, maxY] = detail.worldBounds;
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(detail.canvas, minX, minY, maxX - minX, maxY - minY);
        } else {
          renderGeographyBaseToContext(
            ctx,
            scene,
            theme,
            visibility,
            background,
            null,
            visibleBounds,
            'bathymetry',
            undefined,
            true,
          );
        }
      } else {
        const cachedBathy = this.ensureGeoCache(
          scene,
          theme,
          visibility,
          dpr,
          background,
          'bathymetry',
          undefined,
          true,
        );
        if (cachedBathy) {
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(cachedBathy, 0, 0, scene.width, scene.height);
        } else {
          renderGeographyBaseToContext(
            ctx,
            scene,
            theme,
            visibility,
            background,
            null,
            undefined,
            'bathymetry',
            undefined,
            true,
          );
        }
      }

      if (hasBackdrop && options.backdropSource) {
        drawBackdropToContext(
          ctx,
          scene.width,
          scene.height,
          options.backdropSource,
          options.viewport,
          dpr,
        );
      }

      if (visibility.grid) {
        drawExtendedCoordinateGrid(ctx, scene, theme, options.viewport, true, dpr);
      }

      if (options.onionSkin?.enabled) {
        drawOnionSkinOverlay(
          ctx,
          scene,
          theme,
          options.onionSkin,
          'bathymetry',
          vectorScaleComp,
        );
      }

      const bathyRoutes = options.activeZLayer?.routes ?? [];
      if (visibility.routes && bathyRoutes.length > 0) {
        drawRoutes(ctx, bathyRoutes, theme, {
          selectedEntityId: options.selectedEntityId,
          highlightedEntityIds: options.highlightedEntityIds,
          highlightColors: options.highlightColors,
          viewportScale: options.viewport.scale,
          lodTier,
          disableLodFiltering: options.disableLodFiltering,
        });
      }

      if (options.verticalPortals && options.verticalPortals.length > 0) {
        drawVerticalPortals(
          ctx,
          options.verticalPortals,
          options.activeZLayer?.id ?? 'bathymetry',
          theme,
          vectorScaleComp,
        );
      }

      if (options.renderInteractiveOnCanvas) {
        const bathySettlements = options.activeZLayer?.settlements ?? [];
        const bathyAnnotations = options.activeZLayer?.annotations ?? [];
        if (visibility.settlements) {
          for (const s of bathySettlements) {
            drawSettlementIcon(ctx, s, theme, vectorScaleComp);
          }
        }
        if (visibility.annotations) {
          for (const ann of bathyAnnotations) {
            drawAnnotationMarker(ctx, ann, theme, vectorScaleComp);
          }
        }
      }

      const tracingAnchors = filterStreetLayoutBoundaryAnchors(
        scene.boundaryAnchors,
        scene.streetLayout,
        scene.width,
        scene.height,
      );
      if (tracingAnchors.length > 0) {
        drawBoundaryAnchors(
          ctx,
          tracingAnchors,
          scene.width,
          scene.height,
          theme,
          options.viewport.scale,
          { northSafeTopWorld, southSafeBottomWorld },
        );
      }
    } else if (isBackdropTracing && options.backdropSource) {
      // Transparent tracing-overlay with active artwork backdrop:
      // Hide procedural opaque ocean/land/biomes so the artwork shines cleanly through;
      // overlay translucent hypsometric relief (if enabled), crisp topographic/bathymetry contours (if enabled),
      // half-pixel snapped grid (if enabled), translucent faction territories, drawn water, routes, symbols & labels.
      drawBackdropToContext(
        ctx,
        scene.width,
        scene.height,
        options.backdropSource,
        options.viewport,
        dpr,
      );

      if (bdBounds) {
        applyBackdropRectClip(ctx, bdBounds);
      }

      if (shouldDrawBackdropHypsometricWash(scene, visibility)) {
        renderHypsometricBackdropOverlayToContext(
          ctx,
          scene,
          theme,
          visibility,
          visibleBounds,
          { subtleContourWash: visibility.hypsometric !== true },
        );
      }

      if (visibility.grid) {
        drawCoordinateGrid(ctx, scene, theme, false, options.viewport, dpr);
      }

      if (visibility.realms && scene.realms.length > 0) {
        renderRealmsToContext(ctx, scene, theme, {
          scaleComp: vectorScaleComp,
          drawFills: true,
          drawBorders: true,
          clipToLandmasses: false,
        });
      }

      if (
        visibility.provinces !== false &&
        scene.provinces &&
        scene.provinces.length > 0
      ) {
        renderProvincesToContext(ctx, scene, theme, {
          scaleComp: vectorScaleComp,
          lodTier,
          disableLodFiltering: options.disableLodFiltering,
          clipToLandmasses: false,
        });
      }

      if (visibility.contours === true) {
        renderElevationAndBathymetryContoursToContext(
          ctx,
          scene,
          theme,
          options.viewport.scale,
          {
            scaleComp: vectorScaleComp,
            visibleWorldBounds: visibleBounds,
            hasBackdrop: true,
            drawLabels: visibility.labels,
          },
        );
      }

      if (visibility.water && (scene.rivers.length > 0 || scene.lakes.length > 0)) {
        renderWaterAndCoastlinesToContext(
          ctx,
          scene,
          theme,
          visibility,
          isHighZoom ? vectorScaleComp : 1,
          { drawCoastlines: false },
        );
      }

      // Phase 10 Contract ③ + Phase 16 RED LINE: Strictly 0 relief stamps over user artwork
      // backdrops by default; draw ONLY when user explicitly opts in via `visibility.reliefStamps === true`.
      if (
        shouldRenderReliefStamps(visibility, {
          hasBackdrop: true,
          themeId: theme.id,
          hasStreetLayout: Boolean(scene.streetLayout),
        })
      ) {
        drawReliefStampsCanvas(ctx, buildReliefStampLayout(scene), theme, {
          viewportScale: options.viewport.scale,
          lodTier: options.disableLodFiltering ? undefined : lodTier,
          visibleWorldBounds: visibleBounds,
          includeVegetation: visibility.vegetation !== false,
        });
      }

      if (visibility.realms) {
        drawRealmHighlights(
          ctx,
          scene.realms,
          theme,
          options.selectedEntityId,
          options.highlightedEntityIds,
          options.highlightColors,
          vectorScaleComp,
        );
      }

      if (visibility.provinces !== false) {
        drawProvinceHighlights(
          ctx,
          scene.provinces,
          theme,
          options.selectedEntityId,
          options.highlightedEntityIds,
          options.highlightColors,
          vectorScaleComp,
        );
      }

      if (visibility.water && visibility.labels && scene.rivers.length > 0) {
        drawRiverLabels(ctx, scene.rivers, theme, options.viewport.scale, {
          ignoreZoomLod: options.disableLodFiltering,
          visibleWorldBounds: visibleBounds,
        });
      }

      if (bdBounds) {
        ctx.restore();
      }

      const tracingRoutes = filterStreetLayoutRoutes(
        scene.routes,
        Boolean(scene.streetLayout),
      );
      if (visibility.routes && tracingRoutes.length > 0) {
        drawRoutes(ctx, tracingRoutes, theme, {
          selectedEntityId: options.selectedEntityId,
          highlightedEntityIds: options.highlightedEntityIds,
          highlightColors: options.highlightColors,
          viewportScale: options.viewport.scale,
          lodTier,
          disableLodFiltering: options.disableLodFiltering,
          settlements: scene.settlements,
        });
      }

      if (options.verticalPortals && options.verticalPortals.length > 0) {
        drawVerticalPortals(
          ctx,
          options.verticalPortals,
          options.activeZLayer?.id ?? 'surface',
          theme,
          vectorScaleComp,
        );
      }

      const tracingAnchors = filterStreetLayoutBoundaryAnchors(
        scene.boundaryAnchors,
        scene.streetLayout,
        scene.width,
        scene.height,
      );
      if (tracingAnchors.length > 0) {
        drawBoundaryAnchors(
          ctx,
          tracingAnchors,
          scene.width,
          scene.height,
          theme,
          options.viewport.scale,
          { northSafeTopWorld, southSafeBottomWorld },
        );
      }

      if (options.renderInteractiveOnCanvas) {
        const boostedSet = new Set<string>(options.highlightedEntityIds ?? []);
        if (options.selectedEntityId) boostedSet.add(options.selectedEntityId);

        if (visibility.settlements) {
          for (const s of scene.settlements) {
            if (
              !options.disableLodFiltering &&
              !isSettlementVisibleAtLod(s, lodTier, boostedSet.has(s.id))
            ) {
              continue;
            }
            drawSettlementIcon(ctx, s, theme, vectorScaleComp);
          }
        }

        if (visibility.annotations) {
          for (const ann of scene.annotations) {
            const badge = resolveAnnotationBadgeKind(ann);
            const isBoosted = boostedSet.has(ann.id);
            if (!options.disableLodFiltering && !isBoosted) {
              if (lodTier === 'world' && badge !== 'warning' && badge !== 'battle') {
                continue;
              }
              if (lodTier === 'region' && badge === 'note') {
                continue;
              }
            }
            drawAnnotationMarker(ctx, ann, theme, vectorScaleComp);
          }
        }

        if (options.overlays && options.overlays.length > 0) {
          for (const pin of options.overlays) {
            drawOverlayPin(ctx, pin, theme, vectorScaleComp);
          }
        }

        if (visibility.labels && scene.labels.length > 0) {
          const positioned = layoutVisibleLabels(
            filterLabelsByVisibility(scene.labels, visibility),
            options.viewport.scale,
            160,
            {
              visibleWorldBounds: visibleBounds,
              boostedEntityIds: boostedSet,
              disableZoomFiltering: options.disableLodFiltering,
              themeId: theme.id,
            },
          );
          drawLabelsOnCanvas(ctx, positioned, theme, options.viewport.scale);
        }
      }
    } else {
      // Standard Surface cartographic path (parchment / modern-atlas / dark-tactical / tracing-overlay line-art)
      if (isHighZoom && !hasBackdrop) {
        // High-zoom crisp path (`scale > 2.0`): blit dynamic high-res viewport tile (15% buffer)
        // + native crisp vector political borders, contours, water, coastlines, snapped grid, and symbols!
        const detail = this.ensureHighZoomDetailCache(
          scene,
          theme,
          visibility,
          options.viewport,
          dpr,
          background,
          'surface',
          landmarkNameOverrides,
          !scene.streetLayout,
        );
        if (detail) {
          const [minX, minY, maxX, maxY] = detail.worldBounds;
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(detail.canvas, minX, minY, maxX - minX, maxY - minY);
        } else {
          renderGeographyBaseToContext(
            ctx,
            scene,
            theme,
            visibility,
            background,
            this.getPaperTile(theme),
            visibleBounds,
            'surface',
            landmarkNameOverrides,
            !scene.streetLayout,
            options.viewport.scale,
          );
          if (visibility.realms) {
            renderRealmsToContext(ctx, scene, theme, {
              scaleComp: vectorScaleComp,
              drawFills: true,
              drawBorders: false,
              clipToLandmasses: shouldClipRealmsToLandmasses(scene, hasBackdrop),
            });
          }
        }

        // Half-pixel snapped live coordinate grid (zero 1px panning shimmer)
        if (!scene.streetLayout) {
          if (visibility.grid) {
            drawExtendedCoordinateGrid(ctx, scene, theme, options.viewport, false, dpr);
          } else if (theme.id === 'dark-tactical' && background === 'theme') {
            drawExtendedCoordinateGrid(ctx, scene, theme, options.viewport, true, dpr);
          }
        }

        // Razor-sharp native vector realm borders at 2x–6x zoom
        if (visibility.realms && scene.realms.length > 0) {
          renderRealmsToContext(ctx, scene, theme, {
            scaleComp: vectorScaleComp,
            drawFills: false,
            drawBorders: true,
          });
        }
      } else {
        // Standard & overview path (`scale <= 2.0`, or non-tracing theme with backdrop overlay)
        const cachedGeo = this.ensureGeoCache(
          scene,
          theme,
          visibility,
          dpr,
          background,
          'surface',
          landmarkNameOverrides,
          !scene.streetLayout,
        );
        if (cachedGeo) {
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(cachedGeo, 0, 0, scene.width, scene.height);
        } else {
          renderGeographyBaseToContext(
            ctx,
            scene,
            theme,
            visibility,
            background,
            this.getPaperTile(theme),
            undefined,
            'surface',
            landmarkNameOverrides,
            !scene.streetLayout,
            options.viewport.scale,
          );
        }

        // If user loaded a backdrop image on a non-tracing theme, composite it cleanly beneath realms/contours/routes
        if (hasBackdrop && options.backdropSource) {
          drawBackdropToContext(
            ctx,
            scene.width,
            scene.height,
            options.backdropSource,
            options.viewport,
            dpr,
          );
          if (bdBounds) {
            applyBackdropRectClip(ctx, bdBounds);
          }
          if (shouldDrawBackdropHypsometricWash(scene, visibility)) {
            renderHypsometricBackdropOverlayToContext(
              ctx,
              scene,
              theme,
              visibility,
              visibleBounds,
              { subtleContourWash: visibility.hypsometric !== true },
            );
          }
          if (bdBounds) {
            ctx.restore();
          }
        }

        // Half-pixel snapped live coordinate grid (zero 1px panning shimmer across map & outer ocean)
        if (!scene.streetLayout) {
          if (visibility.grid) {
            drawExtendedCoordinateGrid(ctx, scene, theme, options.viewport, false, dpr);
          } else if (theme.id === 'dark-tactical' && background === 'theme') {
            drawExtendedCoordinateGrid(ctx, scene, theme, options.viewport, true, dpr);
          }
        }

        if (bdBounds) {
          applyBackdropRectClip(ctx, bdBounds);
        }

        if (visibility.realms && scene.realms.length > 0) {
          if (hasBackdrop) {
            renderRealmsToContext(ctx, scene, theme, {
              scaleComp: isHighZoom ? vectorScaleComp : 1,
              clipToLandmasses: shouldClipRealmsToLandmasses(scene, hasBackdrop),
            });
          } else {
            const cachedPolitical = this.ensurePoliticalCache(
              scene,
              theme,
              visibility,
              dpr,
            );
            if (cachedPolitical) {
              ctx.imageSmoothingEnabled = true;
              ctx.imageSmoothingQuality = 'high';
              ctx.drawImage(cachedPolitical, 0, 0, scene.width, scene.height);
            } else {
              renderRealmsToContext(ctx, scene, theme, {
                scaleComp: 1,
                clipToLandmasses: shouldClipRealmsToLandmasses(scene, hasBackdrop),
              });
            }
          }
        }

        if (bdBounds) {
          ctx.restore();
        }
      }

      if (bdBounds) {
        applyBackdropRectClip(ctx, bdBounds);
      }

      // Secondary administrative provinces (hidden at world overview LOD, crisp dashed borders at region/detail)
      if (
        visibility.provinces !== false &&
        scene.provinces &&
        scene.provinces.length > 0
      ) {
        renderProvincesToContext(ctx, scene, theme, {
          scaleComp: vectorScaleComp,
          lodTier,
          disableLodFiltering: options.disableLodFiltering,
          clipToLandmasses: shouldClipRealmsToLandmasses(scene, hasBackdrop),
        });
      }

      // Multi-level smoothed topographic elevation contours + 5-tier ocean bathymetry contours
      if (!scene.streetLayout && visibility.contours === true) {
        renderElevationAndBathymetryContoursToContext(
          ctx,
          scene,
          theme,
          options.viewport.scale,
          {
            scaleComp: vectorScaleComp,
            visibleWorldBounds: visibleBounds,
            hasBackdrop,
            drawLabels: visibility.labels,
          },
        );
      }

      // Crisp vector water (lakes + rivers) & coastlines (with dark coastal micro-glow) ABOVE realms & contours
      renderWaterAndCoastlinesToContext(
        ctx,
        scene,
        theme,
        visibility,
        isHighZoom ? vectorScaleComp : 1,
        { drawCoastlines: !scene.streetLayout && !hasBackdrop },
      );

      // Hand-drawn Azgaar/copperplate relief stamps (strictly OFF by default over any backdrop artwork,
      // even when `hasSculptedTerrain` is true; ON by default for procedural overworlds; clipped to land REND-11).
      if (
        shouldRenderReliefStamps(visibility, {
          hasBackdrop,
          themeId: theme.id,
          hasStreetLayout: Boolean(scene.streetLayout),
        }) &&
        (!hasBackdrop || Boolean(scene.hasSculptedTerrain))
      ) {
        const clipLand = !hasBackdrop && scene.landmasses.length > 0;
        if (clipLand) {
          ctx.save();
          traceLandmassPaths(ctx, scene.landmasses);
          ctx.clip();
        }
        drawReliefStampsCanvas(ctx, buildReliefStampLayout(scene), theme, {
          viewportScale: options.viewport.scale,
          lodTier: options.disableLodFiltering ? undefined : lodTier,
          visibleWorldBounds: visibleBounds,
          includeVegetation: visibility.vegetation !== false,
        });
        if (clipLand) {
          ctx.restore();
        }
      }

      // Dynamic highlight glow for selected/highlighted realms & provinces
      if (visibility.realms) {
        drawRealmHighlights(
          ctx,
          scene.realms,
          theme,
          options.selectedEntityId,
          options.highlightedEntityIds,
          options.highlightColors,
          vectorScaleComp,
        );
      }
      if (visibility.provinces !== false) {
        drawProvinceHighlights(
          ctx,
          scene.provinces,
          theme,
          options.selectedEntityId,
          options.highlightedEntityIds,
          options.highlightColors,
          vectorScaleComp,
        );
      }

      if (visibility.water && visibility.labels && scene.rivers.length > 0) {
        drawRiverLabels(ctx, scene.rivers, theme, options.viewport.scale, {
          ignoreZoomLod: options.disableLodFiltering,
          visibleWorldBounds: visibleBounds,
        });
      }

      if (bdBounds) {
        ctx.restore();
      }

      // Crisp live vector routes (on street-layout cities, suppress inherited dashed overworld routes!)
      const surfaceRoutes = filterStreetLayoutRoutes(
        scene.routes,
        Boolean(scene.streetLayout),
      );
      if (visibility.routes && surfaceRoutes.length > 0) {
        drawRoutes(ctx, surfaceRoutes, theme, {
          selectedEntityId: options.selectedEntityId,
          highlightedEntityIds: options.highlightedEntityIds,
          highlightColors: options.highlightColors,
          viewportScale: options.viewport.scale,
          lodTier,
          disableLodFiltering: options.disableLodFiltering,
          settlements: scene.settlements,
        });
      }

      if (scene.streetLayout && options.onionSkin?.enabled) {
        drawOnionSkinOverlay(
          ctx,
          scene,
          theme,
          options.onionSkin,
          activeZKind,
          vectorScaleComp,
          activeLayerId,
        );
      }

      if (options.verticalPortals && options.verticalPortals.length > 0) {
        const visiblePortals = scene.streetLayout
          ? filterUncoveredVerticalPortals(options.verticalPortals, scene.streetLayout)
          : options.verticalPortals;
        if (visiblePortals.length > 0) {
          drawVerticalPortals(
            ctx,
            visiblePortals,
            options.activeZLayer?.id ?? 'surface',
            theme,
            vectorScaleComp,
          );
        }
      }

      const surfaceAnchors = filterStreetLayoutBoundaryAnchors(
        scene.boundaryAnchors,
        scene.streetLayout,
        scene.width,
        scene.height,
      );
      if (surfaceAnchors.length > 0) {
        if (scene.streetLayout) {
          drawStreetLayoutBoundaryAnchors(
            ctx,
            surfaceAnchors,
            scene.streetLayout,
            scene.width,
            scene.height,
            theme,
            options.viewport.scale,
          );
        } else {
          drawBoundaryAnchors(
            ctx,
            surfaceAnchors,
            scene.width,
            scene.height,
            theme,
            options.viewport.scale,
            { northSafeTopWorld, southSafeBottomWorld },
          );
        }
      }

      // Optional canvas-side rendering of interactive layers (used for PNG export / pure canvas mode)
      if (options.renderInteractiveOnCanvas) {
        const boostedSet = new Set<string>(options.highlightedEntityIds ?? []);
        if (options.selectedEntityId) boostedSet.add(options.selectedEntityId);

        if (visibility.settlements && !scene.streetLayout) {
          for (const s of scene.settlements) {
            if (
              !options.disableLodFiltering &&
              !isSettlementVisibleAtLod(s, lodTier, boostedSet.has(s.id))
            ) {
              continue;
            }
            drawSettlementIcon(ctx, s, theme, vectorScaleComp);
          }
        }

        if (visibility.annotations) {
          for (const ann of scene.annotations) {
            const badge = resolveAnnotationBadgeKind(ann);
            const isBoosted = boostedSet.has(ann.id);
            if (!options.disableLodFiltering && !isBoosted) {
              if (lodTier === 'world' && badge !== 'warning' && badge !== 'battle') {
                continue;
              }
              if (lodTier === 'region' && badge === 'note') {
                continue;
              }
            }
            drawAnnotationMarker(ctx, ann, theme, vectorScaleComp);
          }
        }

        if (options.overlays && options.overlays.length > 0) {
          for (const pin of options.overlays) {
            drawOverlayPin(ctx, pin, theme, vectorScaleComp);
          }
        }

        if (visibility.labels && scene.labels.length > 0) {
          const baseLabels = filterLabelsByVisibility(scene.labels, visibility).filter(
            (lbl) => !(scene.streetLayout && lbl.layer === 'settlements'),
          );
          const positioned = layoutVisibleLabels(
            baseLabels,
            options.viewport.scale,
            160,
            {
              visibleWorldBounds: visibleBounds,
              boostedEntityIds: boostedSet,
              disableZoomFiltering: options.disableLodFiltering,
              themeId: theme.id,
            },
          );
          drawLabelsOnCanvas(ctx, positioned, theme, options.viewport.scale);
        }
      }
    }

    ctx.restore();

    // Screen-anchored cartographic decorations (vignette, scale bar, compass rose)
    if (visibility.decorations && options.drawScreenDecorations !== false) {
      drawMapFrameAndVignette(ctx, vw, vh, theme, {
        vignette: activeZKind !== 'bathymetry' || theme.isDark,
        frame: options.showFrame ?? false,
      });

      const safeLeft = Math.max(0, options.safeInsets?.left ?? 0);
      const safeRight = Math.max(0, options.safeInsets?.right ?? 0);
      const safeBottom = Math.max(0, options.safeInsets?.bottom ?? 0);

      const scaleCfg = options.scaleConfig ?? DEFAULT_SCALE_CONFIG;
      const availWidth = Math.max(160, vw - safeLeft - safeRight);
      const metrics = computeScaleBarMetrics(
        options.viewport.scale,
        scaleCfg.unitsPerLogicalUnit,
        scaleCfg.units,
        Math.min(148, availWidth * 0.24),
      );

      const layout = options.decorationLayout ?? 'bottom-left';
      if (layout === 'corners') {
        drawScaleBar(ctx, 28 + safeLeft, vh - 30 - safeBottom, metrics, theme);
        drawCompassRose(
          ctx,
          vw - 58 - safeRight,
          vh - 58 - safeBottom,
          30,
          theme,
        );
      } else {
        const compact = vw < 640;
        const compassR = compact ? 18 : 24;
        const leftMargin = safeLeft + (compact ? 14 : 20);
        const bottomEdge = vh - safeBottom;
        const compassCx = leftMargin + compassR * 1.32 + 4;
        const compassCy = bottomEdge - 16 - compassR * 1.32;

        drawCompassRose(ctx, compassCx, compassCy, compassR, theme);
        drawScaleBar(
          ctx,
          compassCx + compassR * 1.42 + 16,
          bottomEdge - 28,
          metrics,
          theme,
        );
      }
    }
  }
}

/**
 * Convenience stateless helper to render a scene onto any Canvas 2D context
 * (ideal for offscreen PNG export or one-off rendering).
 */
export function renderSceneToContext(
  ctx: CanvasRenderingContext2D,
  scene: RenderScene,
  theme: ThemeTokens,
  options: CanvasRenderOptions,
): void {
  const visibility = mergeVisibility(options.visibility);
  const background = options.background ?? 'theme';
  const paperTile = createProceduralPaperCanvas(theme);
  const scaleComp = computeRouteScaleComp(options.viewport.scale);
  const dpr = options.devicePixelRatio ?? 1;
  const activeZKind = resolveActiveZLayerKind(options, scene);
  const activeLayerId = options.activeZLayer?.id ?? scene.activeZLayerId;
  const isFloorWithStreetLayout =
    Boolean(scene.streetLayout) &&
    (activeZKind === 'floor' ||
      (Boolean(activeLayerId) && Boolean(scene.streetLayoutsByLayer?.[activeLayerId!])));
  const landmarkNameOverrides = scene.streetLayout
    ? buildLandmarkNameOverrideMap(
        activeZKind === 'surface'
          ? scene.settlements
          : options.activeZLayer?.settlements ?? scene.settlements,
      )
    : undefined;
  const hasBackdrop = hasRenderableBackdrop(options.backdropSource);
  const bdBounds =
    hasBackdrop && options.backdropSource
      ? resolveBackdropBounds(options.backdropSource.config, scene.width, scene.height)
      : null;
  const isBackdropTracing =
    activeZKind === 'surface' && theme.id === 'tracing-overlay' && hasBackdrop;

  ctx.save();
  ctx.translate(options.viewport.tx, options.viewport.ty);
  ctx.scale(options.viewport.scale, options.viewport.scale);

  if (
    activeZKind === 'subterranean' ||
    activeZKind === 'sky' ||
    activeZKind === 'floor'
  ) {
    const effectiveStreetLodZoom =
      options.lodZoom ?? options.viewport.scale;
    if (isFloorWithStreetLayout && scene.streetLayout) {
      renderGeographyBaseToContext(
        ctx,
        scene,
        theme,
        visibility,
        background,
        paperTile,
        undefined,
        'surface',
        landmarkNameOverrides,
        false,
        effectiveStreetLodZoom,
      );
    } else {
      drawNonSurfaceLayerBackdrop(
        ctx,
        scene,
        theme,
        activeZKind,
        options.viewport,
        visibility,
      );
    }
    if (hasBackdrop && options.backdropSource) {
      drawBackdropToContext(
        ctx,
        scene.width,
        scene.height,
        options.backdropSource,
        options.viewport,
        dpr,
      );
    }
    if (options.onionSkin?.enabled) {
      drawOnionSkinOverlay(
        ctx,
        scene,
        theme,
        options.onionSkin,
        activeZKind,
        scaleComp,
        activeLayerId,
      );
    }
    const layerRoutes = filterStreetLayoutRoutes(
      options.activeZLayer?.routes ?? [],
      Boolean(scene.streetLayout),
    );
    if (visibility.routes && layerRoutes.length > 0) {
      drawRoutes(ctx, layerRoutes, theme, {
        viewportScale: options.viewport.scale,
        disableLodFiltering: true,
      });
    }
    if (options.renderInteractiveOnCanvas) {
      const layerSettlements = options.activeZLayer?.settlements ?? [];
      const layerAnnotations = options.activeZLayer?.annotations ?? [];
      if (visibility.settlements && !scene.streetLayout) {
        for (const s of layerSettlements) {
          drawSettlementIcon(ctx, s, theme, scaleComp);
        }
      }
      if (visibility.annotations) {
        for (const ann of layerAnnotations) {
          drawAnnotationMarker(ctx, ann, theme, scaleComp);
        }
      }
      if (options.overlays && options.overlays.length > 0) {
        for (const pin of options.overlays) {
          drawOverlayPin(ctx, pin, theme, scaleComp);
        }
      }
      if (visibility.labels && (layerSettlements.length > 0 || layerAnnotations.length > 0)) {
        const zLabels = [
          ...(!scene.streetLayout
            ? layerSettlements.map((s) => ({
                id: `z_lbl_stl_${s.id}`,
                entityId: s.id,
                layer: 'settlements' as const,
                text: s.name,
                position: s.position,
                priority: s.kind === 'capital' ? 88 : s.kind === 'city' ? 74 : 52,
                fontSize: s.kind === 'capital' ? 14 : s.kind === 'city' ? 12.5 : 11,
                style: (s.kind === 'capital' ? 'capital' : s.kind === 'city' ? 'city' : 'town') as
                  | 'capital'
                  | 'city'
                  | 'town',
              }))
            : []),
          ...layerAnnotations
            .filter((ann) => ann.text.trim().length > 0)
            .map((ann) => ({
              id: `z_lbl_ann_${ann.id}`,
              entityId: ann.id,
              layer: 'annotations' as const,
              text: ann.text,
              position: ann.position,
              priority: 64,
              fontSize: ann.style?.fontSize ?? 12,
              style: 'annotation' as const,
              color: ann.style?.color,
            })),
        ];
        if (zLabels.length > 0) {
          const positioned = layoutVisibleLabels(zLabels, options.viewport.scale, 220, {
            visibleWorldBounds: getVisibleWorldBounds(options.viewport),
            disableZoomFiltering: true,
            themeId: theme.id,
          });
          drawLabelsOnCanvas(ctx, positioned, theme, options.viewport.scale);
        }
      }
    }
    const floorAnchorsCtx = filterStreetLayoutBoundaryAnchors(
      scene.boundaryAnchors,
      scene.streetLayout,
      scene.width,
      scene.height,
    );
    if (floorAnchorsCtx.length > 0) {
      if (scene.streetLayout) {
        drawStreetLayoutBoundaryAnchors(
          ctx,
          floorAnchorsCtx,
          scene.streetLayout,
          scene.width,
          scene.height,
          theme,
          options.viewport.scale,
        );
      } else {
        drawBoundaryAnchors(
          ctx,
          floorAnchorsCtx,
          scene.width,
          scene.height,
          theme,
          options.viewport.scale,
        );
      }
    }
    ctx.restore();
    return;
  }

  if (activeZKind === 'bathymetry') {
    renderGeographyBaseToContext(
      ctx,
      scene,
      theme,
      visibility,
      background,
      null,
      undefined,
      'bathymetry',
    );
    if (hasBackdrop && options.backdropSource) {
      drawBackdropToContext(
        ctx,
        scene.width,
        scene.height,
        options.backdropSource,
        options.viewport,
        dpr,
      );
    }
    if (options.onionSkin?.enabled) {
      drawOnionSkinOverlay(ctx, scene, theme, options.onionSkin, 'bathymetry', scaleComp);
    }
    if (options.renderInteractiveOnCanvas) {
      const bathySettlements = options.activeZLayer?.settlements ?? [];
      const bathyAnnotations = options.activeZLayer?.annotations ?? [];
      for (const s of bathySettlements) {
        if (visibility.settlements) drawSettlementIcon(ctx, s, theme, scaleComp);
      }
      for (const ann of bathyAnnotations) {
        if (visibility.annotations) drawAnnotationMarker(ctx, ann, theme, scaleComp);
      }
      if (options.overlays && options.overlays.length > 0) {
        for (const pin of options.overlays) {
          drawOverlayPin(ctx, pin, theme, scaleComp);
        }
      }
      if (visibility.labels && (bathySettlements.length > 0 || bathyAnnotations.length > 0)) {
        const zLabels = [
          ...bathySettlements.map((s) => ({
            id: `z_lbl_stl_${s.id}`,
            entityId: s.id,
            layer: 'settlements' as const,
            text: s.name,
            position: s.position,
            priority: s.kind === 'capital' ? 88 : s.kind === 'city' ? 74 : 52,
            fontSize: s.kind === 'capital' ? 14 : s.kind === 'city' ? 12.5 : 11,
            style: (s.kind === 'capital' ? 'capital' : s.kind === 'city' ? 'city' : 'town') as
              | 'capital'
              | 'city'
              | 'town',
          })),
          ...bathyAnnotations
            .filter((ann) => ann.text.trim().length > 0)
            .map((ann) => ({
              id: `z_lbl_ann_${ann.id}`,
              entityId: ann.id,
              layer: 'annotations' as const,
              text: ann.text,
              position: ann.position,
              priority: 64,
              fontSize: ann.style?.fontSize ?? 12,
              style: 'annotation' as const,
              color: ann.style?.color,
            })),
        ];
        if (zLabels.length > 0) {
          const positioned = layoutVisibleLabels(zLabels, options.viewport.scale, 220, {
            visibleWorldBounds: getVisibleWorldBounds(options.viewport),
            disableZoomFiltering: true,
            themeId: theme.id,
          });
          drawLabelsOnCanvas(ctx, positioned, theme, options.viewport.scale);
        }
      }
    }
    const bathyAnchors = filterStreetLayoutBoundaryAnchors(
      scene.boundaryAnchors,
      scene.streetLayout,
      scene.width,
      scene.height,
    );
    if (bathyAnchors.length > 0) {
      drawBoundaryAnchors(
        ctx,
        bathyAnchors,
        scene.width,
        scene.height,
        theme,
        options.viewport.scale,
      );
    }
    ctx.restore();
    return;
  }

  if (isBackdropTracing && options.backdropSource) {
    drawBackdropToContext(
      ctx,
      scene.width,
      scene.height,
      options.backdropSource,
      options.viewport,
      dpr,
    );
    if (bdBounds) {
      applyBackdropRectClip(ctx, bdBounds);
    }
    if (shouldDrawBackdropHypsometricWash(scene, visibility)) {
      renderHypsometricBackdropOverlayToContext(
        ctx,
        scene,
        theme,
        visibility,
        undefined,
        { subtleContourWash: visibility.hypsometric !== true },
      );
    }
    if (visibility.grid) {
      drawCoordinateGrid(ctx, scene, theme, false, options.viewport, dpr);
    }
    if (visibility.realms && scene.realms.length > 0) {
      renderRealmsToContext(ctx, scene, theme, {
        scaleComp,
        clipToLandmasses: false,
      });
    }
    if (
      visibility.provinces !== false &&
      scene.provinces &&
      scene.provinces.length > 0
    ) {
      renderProvincesToContext(ctx, scene, theme, {
        scaleComp,
        lodTier: getZoomLodTier(options.viewport.scale),
        disableLodFiltering: options.disableLodFiltering ?? true,
        clipToLandmasses: false,
      });
    }
    if (visibility.contours === true) {
      renderElevationAndBathymetryContoursToContext(
        ctx,
        scene,
        theme,
        options.viewport.scale,
        {
          scaleComp,
          hasBackdrop: true,
          drawLabels: visibility.labels,
        },
      );
    }
    if (visibility.water && (scene.rivers.length > 0 || scene.lakes.length > 0)) {
      renderWaterAndCoastlinesToContext(ctx, scene, theme, visibility, scaleComp, {
        drawCoastlines: false,
      });
    }
    // Phase 10 Contract ③ + Phase 16 RED LINE: Strictly 0 relief stamps over user artwork
    // backdrops by default; render only on explicit manual opt-in (`visibility.reliefStamps === true`).
    if (
      shouldRenderReliefStamps(visibility, {
        hasBackdrop: true,
        themeId: theme.id,
        hasStreetLayout: Boolean(scene.streetLayout),
      })
    ) {
      drawReliefStampsCanvas(ctx, buildReliefStampLayout(scene), theme, {
        viewportScale: options.viewport.scale,
        includeVegetation: visibility.vegetation !== false,
      });
    }
    if (visibility.realms) {
      drawRealmHighlights(
        ctx,
        scene.realms,
        theme,
        options.selectedEntityId,
        options.highlightedEntityIds,
        options.highlightColors,
        scaleComp,
      );
    }
    if (visibility.provinces !== false) {
      drawProvinceHighlights(
        ctx,
        scene.provinces,
        theme,
        options.selectedEntityId,
        options.highlightedEntityIds,
        options.highlightColors,
        scaleComp,
      );
    }
    if (visibility.water && visibility.labels && scene.rivers.length > 0) {
      drawRiverLabels(ctx, scene.rivers, theme, options.viewport.scale, {
        ignoreZoomLod: true,
      });
    }
    if (bdBounds) {
      ctx.restore();
    }
  } else {
    const surfaceLodZoom = options.lodZoom ?? options.viewport.scale;
    if (!hasBackdrop || Boolean(scene.streetLayout)) {
      renderGeographyBaseToContext(
        ctx,
        scene,
        theme,
        visibility,
        background,
        paperTile,
        undefined,
        'surface',
        landmarkNameOverrides,
        false,
        surfaceLodZoom,
      );
    }
    if (hasBackdrop && options.backdropSource) {
      drawBackdropToContext(
        ctx,
        scene.width,
        scene.height,
        options.backdropSource,
        options.viewport,
        dpr,
      );
    }
    if (options.onionSkin?.enabled && scene.streetLayout) {
      drawOnionSkinOverlay(
        ctx,
        scene,
        theme,
        options.onionSkin,
        activeZKind,
        scaleComp,
        activeLayerId,
      );
    }
    if (bdBounds) {
      applyBackdropRectClip(ctx, bdBounds);
    }
    if (hasBackdrop && shouldDrawBackdropHypsometricWash(scene, visibility)) {
      renderHypsometricBackdropOverlayToContext(
        ctx,
        scene,
        theme,
        visibility,
        undefined,
        { subtleContourWash: visibility.hypsometric !== true },
      );
    }
    if (visibility.realms) {
      renderRealmsToContext(ctx, scene, theme, {
        scaleComp,
        clipToLandmasses: shouldClipRealmsToLandmasses(scene, hasBackdrop),
      });
    }
    if (
      visibility.provinces !== false &&
      scene.provinces &&
      scene.provinces.length > 0
    ) {
      renderProvincesToContext(ctx, scene, theme, {
        scaleComp,
        lodTier: getZoomLodTier(options.viewport.scale),
        disableLodFiltering: options.disableLodFiltering ?? true,
        clipToLandmasses: shouldClipRealmsToLandmasses(scene, hasBackdrop),
      });
    }
    if (!scene.streetLayout && visibility.contours === true) {
      renderElevationAndBathymetryContoursToContext(
        ctx,
        scene,
        theme,
        options.viewport.scale,
        {
          scaleComp,
          hasBackdrop,
          drawLabels: visibility.labels,
        },
      );
    }
    renderWaterAndCoastlinesToContext(ctx, scene, theme, visibility, scaleComp, {
      drawCoastlines: !scene.streetLayout && !hasBackdrop,
    });
    if (
      shouldRenderReliefStamps(visibility, {
        hasBackdrop,
        themeId: theme.id,
        hasStreetLayout: Boolean(scene.streetLayout),
      }) &&
      (!hasBackdrop || Boolean(scene.hasSculptedTerrain))
    ) {
      const clipLand = !hasBackdrop && scene.landmasses.length > 0;
      if (clipLand) {
        ctx.save();
        traceLandmassPaths(ctx, scene.landmasses);
        ctx.clip();
      }
      drawReliefStampsCanvas(ctx, buildReliefStampLayout(scene), theme, {
        viewportScale: options.viewport.scale,
        includeVegetation: visibility.vegetation !== false,
      });
      if (clipLand) {
        ctx.restore();
      }
    }
    if (visibility.realms) {
      drawRealmHighlights(
        ctx,
        scene.realms,
        theme,
        options.selectedEntityId,
        options.highlightedEntityIds,
        options.highlightColors,
        scaleComp,
      );
    }
    if (visibility.provinces !== false) {
      drawProvinceHighlights(
        ctx,
        scene.provinces,
        theme,
        options.selectedEntityId,
        options.highlightedEntityIds,
        options.highlightColors,
        scaleComp,
      );
    }
    if (visibility.water && visibility.labels && scene.rivers.length > 0) {
      drawRiverLabels(ctx, scene.rivers, theme, options.viewport.scale, {
        ignoreZoomLod: true,
      });
    }
    if (bdBounds) {
      ctx.restore();
    }
  }

  const ctxSurfaceRoutes = filterStreetLayoutRoutes(
    scene.routes,
    Boolean(scene.streetLayout),
  );
  if (visibility.routes && ctxSurfaceRoutes.length > 0) {
    drawRoutes(ctx, ctxSurfaceRoutes, theme, {
      selectedEntityId: options.selectedEntityId,
      highlightedEntityIds: options.highlightedEntityIds,
      highlightColors: options.highlightColors,
      viewportScale: options.viewport.scale,
      disableLodFiltering: true,
      settlements: scene.settlements,
    });
  }

  const ctxSurfaceAnchors = filterStreetLayoutBoundaryAnchors(
    scene.boundaryAnchors,
    scene.streetLayout,
    scene.width,
    scene.height,
  );
  if (ctxSurfaceAnchors.length > 0) {
    if (scene.streetLayout) {
      drawStreetLayoutBoundaryAnchors(
        ctx,
        ctxSurfaceAnchors,
        scene.streetLayout,
        scene.width,
        scene.height,
        theme,
        options.viewport.scale,
      );
    } else {
      drawBoundaryAnchors(
        ctx,
        ctxSurfaceAnchors,
        scene.width,
        scene.height,
        theme,
        options.viewport.scale,
      );
    }
  }

  if (options.renderInteractiveOnCanvas) {
    if (visibility.settlements && !scene.streetLayout) {
      for (const s of scene.settlements) {
        drawSettlementIcon(ctx, s, theme, scaleComp);
      }
    }

    if (visibility.annotations) {
      for (const ann of scene.annotations) {
        drawAnnotationMarker(ctx, ann, theme, scaleComp);
      }
    }

    if (options.overlays && options.overlays.length > 0) {
      for (const pin of options.overlays) {
        drawOverlayPin(ctx, pin, theme, scaleComp);
      }
    }

    if (visibility.labels && scene.labels.length > 0) {
      const visibleBounds = getVisibleWorldBounds(options.viewport);
      const baseLabels = filterLabelsByVisibility(scene.labels, visibility).filter(
        (lbl) => !(scene.streetLayout && lbl.layer === 'settlements'),
      );
      const positioned = layoutVisibleLabels(
        baseLabels,
        options.viewport.scale,
        220,
        {
          visibleWorldBounds: visibleBounds,
          disableZoomFiltering: options.disableLodFiltering ?? true,
          themeId: theme.id,
        },
      );
      drawLabelsOnCanvas(ctx, positioned, theme, options.viewport.scale);
    }
  }

  ctx.restore();
}
