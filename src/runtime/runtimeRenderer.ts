/**
 * World Map Studio — Framework-Free 60 FPS Four-Layer Incremental Canvas Renderer
 * (`src/runtime/runtimeRenderer.ts`)
 *
 * 100% pure TypeScript, zero React / DOM-framework dependencies.
 *
 * Architecture:
 *   Layer 0 · Static Base Map Offscreen Cache
 *             Built ONCE per `(baseMap, theme, baseMask, cacheScale)`.
 *             High-frequency `setTimeCursor(tick)` NEVER rebuilds Layer 0 — it blits the
 *             offscreen canvas via a single `drawImage` and paints only temporal layers:
 *   Layer 2 · Territorial Control (`sovereign`, `occupied`, `contested`, `vassal`, `influence`, `dissolved`)
 *   Layer 1 · Terrain Mutations (all 11 `op`s with smooth `intensity`)
 *   Layer 3 · Routes & Infrastructure (all 8 `kind`s & 6 `status`es, exact `builtPolyline`/`plannedPolyline`)
 *   Layer 4 · Places, Activity Pins (`event`/`battle`/`catastrophe`/`person`/`rumor`/`portal_event`),
 *             erosion hints, highlight halos, labels, and screen-space decorations.
 *
 * All identifiers are treated strictly as opaque strings.
 */

import {
  extractOrSynthesizeRegionPolygons,
  isWmsBaseMapGeometry,
  type BaseMapDocument,
  type BaseMapPlace,
  type BaseMapRegionGeometry,
  type BridgeRouteKind,
  type EvaluatedWorldState,
  type MapActivityPinKind,
  type MapBindingTable,
  type ResolvedActivityPin,
  type ResolvedRoute,
  type ResolvedTerrainMutation,
  type ResolvedTerritoryControl,
  type TerrainMutationOp,
  type WorldMapLayerMask,
} from '../bridge';
import { buildRenderScene } from '../engine/generator';
import {
  closeRing,
  dist,
  distanceToPolyline,
  pointInPolygon,
  pointInPolygonWithHoles,
} from '../engine/geometry';
import { signedRingArea } from '../engine/polygonBoolean';
import { slicePolylineByArcLength } from '../bridge/evaluator';
import { drawBackdropToContext } from '../renderer/backdropRenderer';
import {
  renderGeographyBaseToContext,
  renderWaterAndCoastlinesToContext,
  type CanvasSafeInsets,
} from '../renderer/canvasRenderer';
import {
  buildAirLaneGeometry,
  computeRouteScaleComp,
  drawAirLaneStroke,
  drawRailwayStroke,
  drawRoadStroke,
  drawSeaLaneStroke,
  offsetPolyline,
  sampleRouteAlongArc,
  smoothRoutePolyline,
} from '../renderer/drawRoutes';
import { getStreetLayoutPalette } from '../renderer/drawStreetLayout';
import {
  drawBoundaryAnchors,
  drawCompassRose,
  drawMapFrameAndVignette,
  drawRiverLabels,
  drawScaleBar,
  drawSettlementIcon,
} from '../renderer/drawSymbols';
import {
  getLabelLetterSpacing,
  layoutVisibleLabels,
  type PositionedLabel,
} from '../renderer/labels';
import {
  buildReliefStampLayout,
  drawReliefStampsCanvas,
  shouldRenderReliefStamps,
} from '../renderer/reliefStamps';
import { resolveLabelFontFamily } from '../renderer/renderShared';
import {
  computeScaleBarMetrics,
  getVisibleWorldBounds,
  getZoomLodTier,
  ZOOM_LOD_THRESHOLDS,
  type ZoomLodTier,
} from '../renderer/viewport';
import type { BackdropImageConfig } from '../schema/atlas';
import type {
  RenderScene,
  RenderedLabel,
  ThemeTokens,
  ViewportTransform,
} from '../schema/engine-contract';
import {
  ALL_SETTLEMENT_KINDS,
  type BBox,
  type LayerVisibility,
  type MapScaleUnit,
  type SettlementEntity,
  type SettlementKind,
  type ThemeId,
  type Vec2,
} from '../schema/types';
import {
  DARK_TACTICAL_THEME,
  PARCHMENT_FANTASY_THEME,
  THEMES,
} from '../themes';

function createRuntimeDefaultLayerVisibility(): LayerVisibility {
  return {
    terrain: true,
    biomes: true,
    water: true,
    realms: true,
    provinces: true,
    routes: true,
    settlements: true,
    labels: true,
    annotations: true,
    grid: false,
    decorations: true,
    contours: true,
    hypsometric: true,
    vegetation: true,
    farmland: true,
    reliefStamps: true,
  };
}

/* -------------------------------------------------------------------------- */
/* 1. Public Types                                                            */
/* -------------------------------------------------------------------------- */

export type RuntimeThemeMode = 'dark' | 'light';

export interface RuntimePlacePoint {
  placeId: string;
  name: string;
  coord: [number, number];
  regionId?: string;
  kind?: string;
  fromBinding: boolean;
}

export type RuntimeHitResult =
  | { kind: 'pin'; pin: ResolvedActivityPin; coord: [number, number] }
  | { kind: 'place'; place: RuntimePlacePoint; coord: [number, number] }
  | { kind: 'route'; route: ResolvedRoute; coord: [number, number] }
  | {
      kind: 'region';
      regionId: string;
      regionName: string;
      territory?: ResolvedTerritoryControl;
      coord: [number, number];
    };

export interface RuntimeRenderOptions {
  evaluated: EvaluatedWorldState;
  viewport: ViewportTransform;
  themeMode: RuntimeThemeMode;
  /** Optional explicit cartographic style preset ('parchment-fantasy' | 'dark-tactical' | 'modern-atlas' | 'tracing-overlay'). */
  stylePreset?: ThemeId;
  layerVisibility: WorldMapLayerMask;
  bindings?: MapBindingTable;
  highlightedEntityIds?: ReadonlySet<string>;
  hoveredHit?: RuntimeHitResult | null;
  selectedHit?: RuntimeHitResult | null;
  /** Timestamp (ms) for subtle highlight pulse animation (optional). */
  nowMs?: number;
  /** Transient focus highlight pulse (world point + expiresAtMs). */
  focusPulse?: { coord: [number, number]; expiresAtMs: number; startedAtMs: number } | null;
  /** Device pixel ratio override (defaults to window.devicePixelRatio || 1). */
  devicePixelRatio?: number;
  /** Screen-space UI chrome safe insets (keeps compass & scale bar clear of controls). */
  safeInsets?: CanvasSafeInsets;
  /** Draft waypoints while drawing a route proposal interactively. */
  draftRoutePoints?: readonly [number, number][];
  /** Active Z-layer mode for Studio parity ('surface' | 'bathymetry' etc.). */
  activeZLayerId?: string;
  /** When false (default), blocks remote http(s):// backdrop URLs for offline privacy (SEC-01). */
  allowRemoteBackdrop?: boolean;
  /** Optional overrides for Studio terrain sub-layers ('contours', 'hypsometric', 'reliefStamps', 'vegetation'). */
  staticLayerOverrides?: Partial<Pick<LayerVisibility, 'contours' | 'hypsometric' | 'reliefStamps' | 'vegetation' | 'farmland'>>;
}

export interface RuntimeRendererStats {
  baseCacheBuildCount: number;
  frameCount: number;
  lastBaseCacheKey: string;
}

/* -------------------------------------------------------------------------- */
/* 2. Internal Geometry & Color Helpers                                       */
/* -------------------------------------------------------------------------- */

const MAX_CACHE_DIMENSION = 2880;
const MAX_DETAIL_CACHE_DIMENSION = 2240;
const DETAIL_VIEWPORT_MARGIN_RATIO = 0.15;
const VALID_SETTLEMENT_KIND_SET: ReadonlySet<string> = new Set(ALL_SETTLEMENT_KINDS);

interface CachedWorldGeometry {
  baseMap: BaseMapDocument;
  renderScene: RenderScene | null;
  regionPolygons: Record<string, BaseMapRegionGeometry>;
  regionBBoxes: Map<string, [number, number, number, number]>;
}

export interface RuntimeBackdropImageSlot {
  url?: string;
  hash?: string;
  width: number;
  height: number;
  opacity?: number;
  brightness?: number;
  bounds?: BBox;
}

export interface RuntimeBathymetrySlot {
  enabled?: boolean;
  maxDepthMeters?: number;
}

export interface RuntimeIncrementalGeometrySlots {
  backdropImage?: RuntimeBackdropImageSlot;
  bathymetry?: RuntimeBathymetrySlot;
  stylePreset?: ThemeId;
}

const SAFE_LOCAL_BACKDROP_URL_REGEX =
  /^(?:data:image\/(?:png|jpe?g|webp|gif|avif);base64,[A-Za-z0-9+/=\s]+|blob:[^\s]+|\/(?!\/)[^\s]*|\.\.?\/[^\s]*)$/i;
const SAFE_REMOTE_BACKDROP_URL_REGEX = /^https?:\/\/[^\s]+$/i;

/**
 * Validates that a runtime backdrop URL is a safe image source (blocks `javascript:`,
 * `data:text/html`, protocol-relative `//`, and remote `http(s)://` unless opted in).
 */
export function isSafeRuntimeBackdropUrl(
  url: unknown,
  allowRemoteBackdrop = false,
): url is string {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed || trimmed.length > 25_000_000) return false;
  if (/^\s*(?:javascript|vbscript|data:text\/html|data:image\/svg\+xml|\/\/)/i.test(trimmed)) {
    return false;
  }
  if (SAFE_LOCAL_BACKDROP_URL_REGEX.test(trimmed)) {
    return true;
  }
  return allowRemoteBackdrop && SAFE_REMOTE_BACKDROP_URL_REGEX.test(trimmed);
}

/**
 * Safely reads optional incremental slots (`backdropImage`, `bathymetry`, `stylePreset`)
 * from `BaseMapDocument.geometry` without touching `src/bridge/**`.
 */
export function extractRuntimeGeometrySlots(
  geometry: unknown,
  allowRemoteBackdrop = false,
): RuntimeIncrementalGeometrySlots {
  if (!geometry || typeof geometry !== 'object' || Array.isArray(geometry)) {
    return {};
  }
  const rec = geometry as Record<string, unknown>;
  const slots: RuntimeIncrementalGeometrySlots = {};

  if (typeof rec.stylePreset === 'string' && rec.stylePreset in THEMES) {
    slots.stylePreset = rec.stylePreset as ThemeId;
  }

  const rawBathy = rec.bathymetry;
  if (rawBathy && typeof rawBathy === 'object' && !Array.isArray(rawBathy)) {
    const bRec = rawBathy as Record<string, unknown>;
    slots.bathymetry = {
      enabled: typeof bRec.enabled === 'boolean' ? bRec.enabled : true,
      maxDepthMeters:
        typeof bRec.maxDepthMeters === 'number' && Number.isFinite(bRec.maxDepthMeters)
          ? bRec.maxDepthMeters
          : undefined,
    };
  }

  const rawBackdrop = rec.backdropImage;
  if (rawBackdrop && typeof rawBackdrop === 'object' && !Array.isArray(rawBackdrop)) {
    const imgRec = rawBackdrop as Record<string, unknown>;
    const w = typeof imgRec.width === 'number' && imgRec.width > 0 ? imgRec.width : 0;
    const h = typeof imgRec.height === 'number' && imgRec.height > 0 ? imgRec.height : 0;
    const safeUrl = isSafeRuntimeBackdropUrl(imgRec.url, allowRemoteBackdrop)
      ? imgRec.url.trim()
      : undefined;
    const rawBounds = imgRec.bounds;
    const bounds: BBox | undefined =
      Array.isArray(rawBounds) &&
      rawBounds.length === 4 &&
      rawBounds.every((n) => typeof n === 'number' && Number.isFinite(n)) &&
      rawBounds[2] > rawBounds[0] &&
      rawBounds[3] > rawBounds[1]
        ? [rawBounds[0], rawBounds[1], rawBounds[2], rawBounds[3]]
        : undefined;
    if (safeUrl || (w > 0 && h > 0)) {
      slots.backdropImage = {
        url: safeUrl,
        hash: typeof imgRec.hash === 'string' ? imgRec.hash : undefined,
        width: w || 1600,
        height: h || 1000,
        opacity:
          typeof imgRec.opacity === 'number' && Number.isFinite(imgRec.opacity)
            ? clamp(imgRec.opacity, 0, 1)
            : 1,
        brightness:
          typeof imgRec.brightness === 'number' && Number.isFinite(imgRec.brightness)
            ? clamp(imgRec.brightness, 0.2, 1.8)
            : 1,
        bounds,
      };
    }
  } else if (isWmsBaseMapGeometry(geometry)) {
    // Fallback: inspect embedded MapDocumentV1.view.backdrop if previewUrl / inline asset dataUrl exists
    const docBackdrop = geometry.document?.view?.backdrop;
    if (docBackdrop) {
      const asset = geometry.document.assets?.[docBackdrop.assetId];
      const candidateUrl = isSafeRuntimeBackdropUrl(docBackdrop.previewUrl, allowRemoteBackdrop)
        ? docBackdrop.previewUrl.trim()
        : isSafeRuntimeBackdropUrl(asset?.dataUrl, allowRemoteBackdrop)
          ? asset.dataUrl.trim()
          : undefined;
      if (candidateUrl) {
        slots.backdropImage = {
          url: candidateUrl,
          hash: docBackdrop.hash,
          width: docBackdrop.width || 1600,
          height: docBackdrop.height || 1000,
          opacity: clamp(docBackdrop.opacity ?? 1, 0, 1),
          brightness: clamp(docBackdrop.brightness ?? 1, 0.2, 1.8),
          bounds: docBackdrop.bounds,
        };
      }
    }
  }

  return slots;
}

/**
 * Resolves the effective cartographic theme tokens for the runtime renderer.
 * Priority:
 *   1. Explicit `stylePreset` (if valid `ThemeId`, including `'tracing-overlay'`)
 *   2. Incremental `baseMap.geometry.stylePreset` when compatible with `themeMode`
 *   3. Embedded `baseMap.geometry.document.view.themeId` when present AND compatible with `themeMode`
 *   4. Default fallback: `'dark' -> 'dark-tactical'`, `'light' -> 'parchment-fantasy'`
 */
export function resolveRuntimeThemeTokens(
  themeMode: RuntimeThemeMode,
  stylePreset?: ThemeId,
  baseMap?: BaseMapDocument | null,
): ThemeTokens {
  if (stylePreset && stylePreset in THEMES) {
    return THEMES[stylePreset];
  }
  if (baseMap) {
    const slots = extractRuntimeGeometrySlots(baseMap.geometry);
    if (slots.stylePreset && slots.stylePreset in THEMES) {
      const candidate = THEMES[slots.stylePreset];
      if (candidate.isDark === (themeMode === 'dark')) {
        return candidate;
      }
    }
  }
  if (baseMap && isWmsBaseMapGeometry(baseMap.geometry)) {
    const embeddedThemeId = baseMap.geometry.document?.view?.themeId;
    if (embeddedThemeId && embeddedThemeId in THEMES) {
      const candidate = THEMES[embeddedThemeId];
      if (candidate.isDark === (themeMode === 'dark')) {
        return candidate;
      }
    }
  }
  return themeMode === 'dark' ? DARK_TACTICAL_THEME : PARCHMENT_FANTASY_THEME;
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function traceRing(ctx: CanvasRenderingContext2D, ring: readonly Vec2[]): void {
  if (ring.length < 3) return;
  ctx.moveTo(ring[0][0], ring[0][1]);
  for (let i = 1; i < ring.length; i += 1) {
    ctx.lineTo(ring[i][0], ring[i][1]);
  }
  ctx.closePath();
}

function traceOrientedRing(
  ctx: CanvasRenderingContext2D,
  ring: readonly Vec2[],
  expectClockwise: boolean,
): void {
  if (ring.length < 3) return;
  const area = signedRingArea(ring);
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

function traceMultiPolygon(
  ctx: CanvasRenderingContext2D,
  polygons: readonly [number, number][][][],
): void {
  ctx.beginPath();
  for (let p = 0; p < polygons.length; p += 1) {
    const poly = polygons[p];
    for (let r = 0; r < poly.length; r += 1) {
      traceOrientedRing(ctx, poly[r], r === 0);
    }
  }
}

function tracePolyline(ctx: CanvasRenderingContext2D, points: readonly [number, number][]): void {
  if (points.length < 2) return;
  ctx.beginPath();
  ctx.moveTo(points[0][0], points[0][1]);
  for (let i = 1; i < points.length; i += 1) {
    ctx.lineTo(points[i][0], points[i][1]);
  }
}

function computeMultiPolygonBBox(
  polygons: readonly [number, number][][][],
): [number, number, number, number] | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let p = 0; p < polygons.length; p += 1) {
    const poly = polygons[p];
    for (let r = 0; r < poly.length; r += 1) {
      const ring = poly[r];
      for (let i = 0; i < ring.length; i += 1) {
        const x = ring[i][0];
        const y = ring[i][1];
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (!Number.isFinite(minX)) return null;
  return [minX, minY, maxX, maxY];
}

function createProceduralGrainTile(isDark: boolean): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  const size = 96;
  const tile = document.createElement('canvas');
  tile.width = size;
  tile.height = size;
  const tctx = tile.getContext('2d');
  if (!tctx) return null;

  let state = isDark ? 987654321 : 123456789;
  const nextRand = (): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };

  for (let y = 0; y < size; y += 2) {
    for (let x = 0; x < size; x += 2) {
      const r = nextRand();
      if (r > 0.64) {
        tctx.fillStyle = isDark ? 'rgba(255,255,255,0.05)' : 'rgba(110,82,48,0.08)';
        tctx.fillRect(x, y, 2, 2);
      } else if (r < 0.22) {
        tctx.fillStyle = isDark ? 'rgba(0,0,0,0.08)' : 'rgba(255,250,238,0.1)';
        tctx.fillRect(x, y, 2, 2);
      }
    }
  }
  return tile;
}

function drawHatchLinesInBBox(
  ctx: CanvasRenderingContext2D,
  bbox: readonly [number, number, number, number],
  spacing: number,
  angleRad: number,
  strokeStyle: string,
  lineWidth: number,
  alpha: number,
  phaseOffset = 0,
): void {
  const [minX, minY, maxX, maxY] = bbox;
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const diag = Math.hypot(maxX - minX, maxY - minY) * 0.6 + spacing * 2;
  const step = Math.max(3.5, spacing);

  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(angleRad);
  ctx.strokeStyle = strokeStyle;
  ctx.lineWidth = lineWidth;
  ctx.globalAlpha = alpha;
  ctx.beginPath();
  for (let x = -diag + phaseOffset; x <= diag; x += step) {
    ctx.moveTo(x, -diag);
    ctx.lineTo(x, diag);
  }
  ctx.stroke();
  ctx.restore();
}

function deterministicHash(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/* -------------------------------------------------------------------------- */
/* 3. Layer 0 External Base Map Fallback Painter (geometry: null / unknown)   */
/* -------------------------------------------------------------------------- */

function computeSyntheticLandmassRings(baseMap: BaseMapDocument): [number, number][][] {
  const { width, height } = baseMap.bounds;
  const cx = width * 0.5;
  const cy = height * 0.5;
  const seed = deterministicHash(`${baseMap.mapId}::${baseMap.worldKey ?? 'main'}`);
  const padX = Math.min(72, width * 0.055);
  const padY = Math.min(58, height * 0.068);
  const baseRx = Math.max(80, width * 0.5 - padX);
  const baseRy = Math.max(60, height * 0.5 - padY);

  // Main multi-lobe organic continent (bays, peninsulas, jagged fjords — not a smooth oval)
  const mainSteps = 84;
  const mainRing: [number, number][] = [];
  for (let i = 0; i < mainSteps; i += 1) {
    const theta = (i / mainSteps) * Math.PI * 2;
    const p1 = (seed % 17) * 0.37;
    const p2 = (seed % 29) * 0.21;
    const p3 = (seed % 11) * 0.53;
    const lobe =
      0.86 +
      0.11 * Math.sin(theta * 2 + p1) +
      0.08 * Math.cos(theta * 3 - p2) +
      0.055 * Math.sin(theta * 5 + p3) +
      0.028 * Math.cos(theta * 7 - p1 * 1.4) +
      0.018 * Math.sin(theta * 11 + p2 * 2.1);
    const bayCarve = Math.sin(theta - 1.15) > 0.72 ? 0.84 : 1.0;
    const eastBay = Math.cos(theta + 0.35) > 0.78 ? 0.88 : 1.0;
    const rFactor = lobe * bayCarve * eastBay;
    mainRing.push([cx + Math.cos(theta) * baseRx * rFactor, cy + Math.sin(theta) * baseRy * rFactor]);
  }

  // Deterministic satellite islands tucked into coastal margins
  const rings: [number, number][][] = [mainRing];
  const islandSpecs: Array<{ ox: number; oy: number; rx: number; ry: number; phase: number }> = [
    { ox: -0.39, oy: 0.28, rx: 0.068, ry: 0.048, phase: 0.6 },
    { ox: 0.4, oy: -0.26, rx: 0.056, ry: 0.042, phase: 1.9 },
    { ox: 0.36, oy: 0.34, rx: 0.044, ry: 0.032, phase: 3.1 },
  ];
  for (let k = 0; k < islandSpecs.length; k += 1) {
    const sp = islandSpecs[k];
    const icx = cx + width * sp.ox;
    const icy = cy + height * sp.oy;
    const irx = width * sp.rx;
    const iry = height * sp.ry;
    const iRing: [number, number][] = [];
    const isteps = 28;
    for (let i = 0; i < isteps; i += 1) {
      const a = (i / isteps) * Math.PI * 2;
      const w = 1 + 0.14 * Math.sin(a * 3 + sp.phase + (seed % 7)) + 0.08 * Math.cos(a * 5 - sp.phase);
      iRing.push([icx + Math.cos(a) * irx * w, icy + Math.sin(a) * iry * w]);
    }
    rings.push(iRing);
  }
  return rings;
}

function traceSyntheticLandmassPaths(
  ctx: CanvasRenderingContext2D,
  rings: readonly [number, number][][],
): void {
  ctx.beginPath();
  for (let r = 0; r < rings.length; r += 1) {
    traceRing(ctx, rings[r]);
  }
}

function resolveSyntheticOceanPalette(theme: ThemeTokens): {
  shelf: string;
  slope: string;
  abyss: string;
  river: string;
} {
  if (theme.isDark) {
    return { shelf: '#0e293b', slope: '#0a1e2d', abyss: '#06131e', river: '#228be6' };
  }
  if (theme.id === 'modern-atlas') {
    return { shelf: '#d8eefa', slope: '#a8d5ee', abyss: '#72b2d8', river: '#4a94c4' };
  }
  return { shelf: '#d4dfda', slope: '#bacac6', abyss: '#9eb2b0', river: '#7a9ca3' };
}

function resolveSyntheticTerrainPalette(theme: ThemeTokens): {
  swatches: string[];
  contour: string;
  hillStroke: string;
  forestFill: string;
  forestStroke: string;
  peakHighlight: string;
} {
  if (theme.isDark) {
    return {
      swatches: ['#18222b', '#212d38', '#2c3946', '#213338', '#263442'],
      contour: '#475569',
      hillStroke: '#64748b',
      forestFill: '#1e3a34',
      forestStroke: '#385f54',
      peakHighlight: '#7c93a8',
    };
  }
  if (theme.id === 'modern-atlas') {
    return {
      swatches: ['#dce8d5', '#ece5c4', '#dfc39d', '#cde0c8', '#d5e4cb'],
      contour: '#94a3b8',
      hillStroke: '#7f8fa4',
      forestFill: '#9fc19a',
      forestStroke: '#658c64',
      peakHighlight: '#f8fafc',
    };
  }
  return {
    swatches: ['#e7dfc6', '#d7c9a5', '#c2aa82', '#dad3b8', '#cfc19e'],
    contour: '#8d7354',
    hillStroke: '#735a3d',
    forestFill: '#9ea882',
    forestStroke: '#6b7552',
    peakHighlight: '#f3e7d3',
  };
}

function renderSyntheticBaseMapToContext(
  ctx: CanvasRenderingContext2D,
  baseMap: BaseMapDocument,
  regionPolygons: Record<string, BaseMapRegionGeometry>,
  theme: ThemeTokens,
  mask: WorldMapLayerMask,
  grainTile: HTMLCanvasElement | null,
  zLayerMode: 'surface' | 'bathymetry' = 'surface',
): void {
  const { width, height } = baseMap.bounds;
  const cx = width * 0.5;
  const cy = height * 0.5;
  const isBathymetry = zLayerMode === 'bathymetry';
  const oceanPal = isBathymetry
    ? { shelf: '#1e6b9c', slope: '#0e3c62', abyss: '#061525', river: '#7dd3fc' }
    : resolveSyntheticOceanPalette(theme);
  const terrPal = resolveSyntheticTerrainPalette(theme);
  const rings = computeSyntheticLandmassRings(baseMap);

  // 1. Seamless radial ocean shelf glow (transparent outer edge — ZERO rectangular bounding box!)
  ctx.save();
  const rx = Math.max(1, width * 0.62);
  const ry = Math.max(1, height * 0.62);
  ctx.translate(cx, cy);
  ctx.scale(rx, ry);
  const grad = ctx.createRadialGradient(0, 0, 0.14, 0, 0, 1.0);
  grad.addColorStop(0, oceanPal.shelf);
  grad.addColorStop(0.55, oceanPal.slope);
  grad.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.globalAlpha = isBathymetry ? 0.92 : 0.85;
  ctx.fillStyle = grad;
  ctx.fillRect(-1.2, -1.2, 2.4, 2.4);
  ctx.restore();

  // 2. Landmass & Region Polygons
  const isWaterRegion = (tags?: readonly string[]): boolean => {
    if (!tags) return false;
    return tags.some((t) => {
      const lower = t.toLowerCase();
      return lower === 'ocean' || lower === 'sea' || lower === 'water' || lower === 'void';
    });
  };
  const hasTag = (tags: readonly string[] | undefined, needles: readonly string[]): boolean =>
    Boolean(tags?.some((t) => needles.includes(t.toLowerCase())));

  if (mask.terrain) {
    // Bathymetry concentric shelf halos & isobaths around continent & islands
    ctx.save();
    traceSyntheticLandmassPaths(ctx, rings);
    ctx.lineJoin = 'round';
    if (isBathymetry) {
      // Vivid multi-tier isobath rings in seabed专题视图
      ctx.strokeStyle = '#0e3454';
      ctx.globalAlpha = 0.72;
      ctx.lineWidth = 110;
      ctx.stroke();

      ctx.strokeStyle = '#14537c';
      ctx.globalAlpha = 0.78;
      ctx.lineWidth = 64;
      ctx.stroke();

      ctx.strokeStyle = '#257fb2';
      ctx.globalAlpha = 0.82;
      ctx.lineWidth = 28;
      ctx.stroke();

      ctx.strokeStyle = '#7dd3fc';
      ctx.globalAlpha = 0.7;
      ctx.lineWidth = 1.4;
      ctx.stroke();

      ctx.strokeStyle = '#38bdf8';
      ctx.globalAlpha = 0.45;
      ctx.lineWidth = 1.2;
      ctx.setLineDash([8, 6]);
      ctx.stroke();
      ctx.setLineDash([]);
    } else {
      ctx.strokeStyle = oceanPal.slope;
      ctx.globalAlpha = theme.isDark ? 0.52 : 0.56;
      ctx.lineWidth = 48;
      ctx.stroke();

      ctx.strokeStyle = oceanPal.shelf;
      ctx.globalAlpha = theme.isDark ? 0.52 : 0.7;
      ctx.lineWidth = 22;
      ctx.stroke();

      ctx.strokeStyle = theme.ocean.coastRipple;
      ctx.globalAlpha = theme.isDark ? 0.3 : 0.34;
      ctx.lineWidth = 7;
      ctx.stroke();

      ctx.strokeStyle = theme.isDark ? '#38bdf8' : oceanPal.river;
      ctx.globalAlpha = theme.isDark ? 0.16 : 0.24;
      ctx.lineWidth = 1;
      ctx.setLineDash([7, 7]);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.restore();

    if (isBathymetry) {
      // Dedicated bathymetry view: recessed translucent landmass silhouette + ocean depth labels
      ctx.save();
      traceSyntheticLandmassPaths(ctx, rings);
      ctx.fillStyle = '#0e1726';
      ctx.globalAlpha = 0.72;
      ctx.fill();
      ctx.strokeStyle = '#7dd3fc';
      ctx.globalAlpha = 0.65;
      ctx.lineWidth = 1.6;
      ctx.stroke();
      ctx.restore();

      // Subtle curved abyssal trench line across south ocean margin
      ctx.save();
      const trenchPts: [number, number][] = [
        [width * 0.08, height * 0.88],
        [width * 0.32, height * 0.94],
        [width * 0.62, height * 0.92],
        [width * 0.88, height * 0.85],
      ];
      ctx.strokeStyle = '#020b14';
      ctx.lineWidth = 26;
      ctx.lineCap = 'round';
      ctx.globalAlpha = 0.7;
      tracePolyline(ctx, trenchPts);
      ctx.stroke();
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 1.1;
      ctx.setLineDash([5, 7]);
      ctx.globalAlpha = 0.55;
      tracePolyline(ctx, trenchPts);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();

      // Isobath numeric depth readouts around coastal margins
      ctx.save();
      ctx.font = `600 12px ${theme.typography.sansFamily}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = '#bae6fd';
      ctx.globalAlpha = 0.88;
      const depthLabels: Array<[number, number, string]> = [
        [width * 0.12, height * 0.24, '-1500m'],
        [width * 0.88, height * 0.18, '-1200m'],
        [width * 0.14, height * 0.84, '-3800m 深海'],
        [width * 0.52, height * 0.92, '-4200m 海沟'],
        [width * 0.82, height * 0.82, '-200m 大陆架'],
      ];
      for (const [lx, ly, txt] of depthLabels) {
        ctx.fillText(txt, lx, ly);
      }
      ctx.restore();
      return;
    }

    // Fill landmass interior strictly clipped inside organic coastline
    ctx.save();
    traceSyntheticLandmassPaths(ctx, rings);
    ctx.fillStyle = terrPal.swatches[0];
    ctx.fill();
    ctx.clip();

    // Paint biome-varied tint per region polygon
    for (let i = 0; i < baseMap.regions.length; i += 1) {
      const reg = baseMap.regions[i];
      const geom = regionPolygons[reg.regionId];
      if (!geom || geom.polygons.length === 0) continue;

      const water = isWaterRegion(reg.tags);
      const isMountain = hasTag(reg.tags, ['highland', 'mountain', 'alpine', 'ridge', 'peak']);
      const isForest = hasTag(reg.tags, ['forest', 'woods', 'taiga', 'grove']);
      const swatch = water
        ? oceanPal.slope
        : isMountain
          ? terrPal.swatches[2]
          : isForest
            ? terrPal.swatches[3]
            : terrPal.swatches[deterministicHash(reg.regionId) % terrPal.swatches.length];

      ctx.save();
      traceMultiPolygon(ctx, geom.polygons);
      ctx.fillStyle = swatch;
      ctx.globalAlpha = water ? 0.85 : 0.9;
      ctx.fill('nonzero');

      // Soft feathered edge matching fill to erase harsh Voronoi polygon seams
      ctx.strokeStyle = swatch;
      ctx.globalAlpha = 0.55;
      ctx.lineWidth = 12;
      ctx.stroke();

      // Gentle topographic elevation contour bands around highland / hills
      if (!water) {
        const [rcx, rcy] = geom.center;
        const maxRings = isMountain ? 4 : 2;
        for (let ringIdx = maxRings; ringIdx >= 1; ringIdx -= 1) {
          const rxH = (isMountain ? 42 : 34) * ringIdx + (i % 3) * 10;
          const ryH = (isMountain ? 26 : 22) * ringIdx + ((i + 1) % 3) * 7;
          ctx.beginPath();
          for (let s = 0; s <= 32; s += 1) {
            const a = (s / 32) * Math.PI * 2;
            const wob = 1 + 0.14 * Math.sin(a * 3 + i * 1.1) + 0.07 * Math.cos(a * 5 - ringIdx);
            const px = rcx + Math.cos(a) * rxH * wob;
            const py = rcy + Math.sin(a) * ryH * wob;
            if (s === 0) ctx.moveTo(px, py);
            else ctx.lineTo(px, py);
          }
          ctx.closePath();
          if (isMountain && ringIdx <= 2) {
            ctx.fillStyle = ringIdx === 1 ? terrPal.swatches[2] : terrPal.swatches[1];
            ctx.globalAlpha = theme.isDark ? 0.28 : 0.22;
            ctx.fill();
          }
          ctx.strokeStyle = terrPal.contour;
          ctx.lineWidth = ringIdx === 1 ? 1.05 : 0.75;
          ctx.globalAlpha = theme.isDark ? 0.34 : 0.38;
          ctx.stroke();
        }
      }
      ctx.restore();
    }

    // Subtle procedural rivers draining from highland centers toward lower coast
    const riverSeed = deterministicHash(`${baseMap.mapId}::rivers`);
    const highlandRegions = baseMap.regions.filter(
      (r) => !isWaterRegion(r.tags) && hasTag(r.tags, ['highland', 'mountain', 'alpine', 'forest', 'plains']),
    );
    const riverSources = highlandRegions.slice(0, 3);
    ctx.save();
    ctx.strokeStyle = oceanPal.river;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (let i = 0; i < riverSources.length; i += 1) {
      const src = riverSources[i].center;
      const targetX = i === 0 ? cx + width * 0.24 : i === 1 ? cx - width * 0.12 : cx + width * 0.38;
      const targetY = i === 0 ? cy + height * 0.44 : i === 1 ? cy + height * 0.46 : cy + height * 0.12;
      const segs = 12;
      const pts: [number, number][] = [];
      for (let s = 0; s <= segs; s += 1) {
        const t = s / segs;
        const bend = Math.sin(t * Math.PI * 2 + (riverSeed % 13) + i * 2.1) * 34 * Math.sin(t * Math.PI);
        const dx = targetX - src[0];
        const dy = targetY - src[1];
        const len = Math.hypot(dx, dy) || 1;
        pts.push([src[0] + dx * t - (dy / len) * bend, src[1] + dy * t + (dx / len) * bend]);
      }
      // Subtle shallow bank wash
      ctx.globalAlpha = theme.isDark ? 0.32 : 0.36;
      ctx.lineWidth = 6.5;
      tracePolyline(ctx, pts);
      ctx.stroke();
      // Main channel
      ctx.globalAlpha = theme.isDark ? 0.78 : 0.85;
      ctx.lineWidth = 2.6;
      tracePolyline(ctx, pts);
      ctx.stroke();
    }
    ctx.restore();

    // Hand-engraved mountain ridge chevrons on highland/mountain regions & clustered trees on forest regions
    for (let i = 0; i < baseMap.regions.length; i += 1) {
      const reg = baseMap.regions[i];
      if (isWaterRegion(reg.tags)) continue;
      const [rcx, rcy] = reg.center;
      const isMountain = hasTag(reg.tags, ['highland', 'mountain', 'alpine', 'ridge', 'peak']);
      const isForest = hasTag(reg.tags, ['forest', 'woods', 'taiga', 'grove']);

      if (isMountain) {
        ctx.save();
        const peaks = [
          [-56, -18, 16],
          [-26, -28, 22],
          [8, -14, 18],
          [42, -24, 20],
          [-40, 14, 15],
          [22, 16, 17],
        ];
        for (const [ox, oy, sz] of peaks) {
          const px = rcx + ox + ((i * 7) % 11) - 5;
          const py = rcy + oy + ((i * 5) % 9) - 4;
          // Sunlit west slope
          ctx.fillStyle = terrPal.peakHighlight;
          ctx.globalAlpha = theme.isDark ? 0.25 : 0.55;
          ctx.beginPath();
          ctx.moveTo(px - sz, py + sz * 0.52);
          ctx.lineTo(px, py - sz * 0.66);
          ctx.lineTo(px + sz * 0.14, py + sz * 0.52);
          ctx.closePath();
          ctx.fill();
          // Shaded east slope
          ctx.fillStyle = terrPal.contour;
          ctx.globalAlpha = theme.isDark ? 0.42 : 0.34;
          ctx.beginPath();
          ctx.moveTo(px, py - sz * 0.66);
          ctx.lineTo(px + sz, py + sz * 0.52);
          ctx.lineTo(px + sz * 0.14, py + sz * 0.52);
          ctx.closePath();
          ctx.fill();
          // Crisp ink ridge outline
          ctx.strokeStyle = terrPal.hillStroke;
          ctx.globalAlpha = theme.isDark ? 0.72 : 0.68;
          ctx.lineWidth = 1.25;
          ctx.beginPath();
          ctx.moveTo(px - sz, py + sz * 0.52);
          ctx.lineTo(px, py - sz * 0.66);
          ctx.lineTo(px + sz, py + sz * 0.52);
          ctx.stroke();
        }
        ctx.restore();
      }

      if (isForest) {
        ctx.save();
        const seedR = deterministicHash(reg.regionId);
        for (let t = 0; t < 24; t += 1) {
          const ang = ((seedR + t * 97) % 360) * (Math.PI / 180);
          const rad = 18 + ((seedR + t * 37) % 86);
          const tx = rcx + Math.cos(ang) * rad * 1.15;
          const ty = rcy + Math.sin(ang) * rad * 0.72;
          const cr = 5.5 + ((t * 13) % 4);
          ctx.fillStyle = terrPal.forestFill;
          ctx.globalAlpha = theme.isDark ? 0.52 : 0.66;
          ctx.beginPath();
          ctx.arc(tx, ty, cr, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = terrPal.forestStroke;
          ctx.globalAlpha = theme.isDark ? 0.45 : 0.42;
          ctx.lineWidth = 0.85;
          ctx.stroke();
        }
        ctx.restore();
      }
    }

    // Subtle tactile paper grain overlay
    if (grainTile && theme.land.paperTextureOpacity > 0) {
      const pattern = ctx.createPattern(grainTile, 'repeat');
      if (pattern) {
        ctx.save();
        ctx.globalAlpha = theme.land.paperTextureOpacity;
        ctx.fillStyle = pattern;
        ctx.fillRect(0, 0, width, height);
        ctx.restore();
      }
    }

    ctx.restore();

    // Crisp coastline ink stroke + dark-tactical luminous coastal micro-glow
    ctx.save();
    traceSyntheticLandmassPaths(ctx, rings);
    ctx.lineJoin = 'round';
    if (theme.isDark || theme.land.coastGlow) {
      const glow = theme.land.coastGlow ?? theme.land.coastlineStroke;
      ctx.strokeStyle = glow;
      ctx.globalAlpha = theme.isDark ? 0.28 : 0.14;
      ctx.lineWidth = theme.land.coastlineWidth * 3.2;
      ctx.stroke();
      ctx.globalAlpha = theme.isDark ? 0.52 : 0.22;
      ctx.lineWidth = theme.land.coastlineWidth * 1.6;
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
    ctx.strokeStyle = theme.land.coastlineStroke;
    ctx.lineWidth = theme.land.coastlineWidth * 1.1;
    ctx.stroke();
    ctx.restore();
  }

  // 3. Coordinate grid
  if (mask.grid || theme.isDark) {
    const step = Math.max(80, Math.round(width / 16));
    ctx.save();
    ctx.strokeStyle = theme.ocean.gridLine;
    ctx.globalAlpha = mask.grid ? 0.85 : 0.32;
    ctx.lineWidth = mask.grid ? 0.9 : 0.65;
    ctx.beginPath();
    for (let x = step; x < width; x += step) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, height);
    }
    for (let y = step; y < height; y += step) {
      ctx.moveTo(0, y);
      ctx.lineTo(width, y);
    }
    ctx.stroke();
    ctx.restore();
  }
}

/* -------------------------------------------------------------------------- */
/* 4. Layer 2: Territorial Control Painter                                    */
/* -------------------------------------------------------------------------- */

function drawTerritoriesLayer(
  ctx: CanvasRenderingContext2D,
  evaluated: EvaluatedWorldState,
  worldGeom: CachedWorldGeometry,
  theme: ThemeTokens,
  highlightedSet: ReadonlySet<string>,
  selectedRegionId: string | null,
  hoveredRegionId: string | null,
  scaleComp: number,
  pass: 'fills' | 'borders',
  lodTier: ZoomLodTier,
): void {
  if (evaluated.territories.length === 0) return;

  const hatchLodBoost = lodTier === 'world' ? 1.35 : 1;

  const factionColorMap = new Map<string, string>();
  for (let i = 0; i < evaluated.factions.length; i += 1) {
    const f = evaluated.factions[i];
    if (f.color) factionColorMap.set(f.orgId, f.color);
  }

  const clipToRealLand =
    pass === 'fills' &&
    worldGeom.renderScene !== null &&
    worldGeom.renderScene.landmasses.length > 0 &&
    theme.id !== 'tracing-overlay';
  const clipToSyntheticLand =
    worldGeom.renderScene === null &&
    theme.id !== 'tracing-overlay' &&
    Boolean(evaluated.baseMap);

  ctx.save();
  if (clipToRealLand && worldGeom.renderScene) {
    ctx.beginPath();
    for (const lm of worldGeom.renderScene.landmasses) {
      traceRing(ctx, lm.points);
    }
    ctx.clip();
  } else if (clipToSyntheticLand && evaluated.baseMap) {
    // Strictly clip BOTH territory fills AND borders to the synthetic continent coastline
    // so fallback region polygons NEVER overflow into the ocean as giant rectangles!
    const synthRings = computeSyntheticLandmassRings(evaluated.baseMap);
    traceSyntheticLandmassPaths(ctx, synthRings);
    ctx.clip();
  }

  for (let i = 0; i < evaluated.territories.length; i += 1) {
    const terr = evaluated.territories[i];
    const geom = worldGeom.regionPolygons[terr.regionId];
    if (!geom || geom.polygons.length === 0) continue;
    if (terr.orgId === null && terr.controlKind !== 'contested') continue;

    const bbox = worldGeom.regionBBoxes.get(terr.regionId);
    const isDissolved = terr.dissolved;
    const baseColor = isDissolved
      ? theme.isDark
        ? '#64748b'
        : '#8b8378'
      : terr.color ?? theme.realms.palette[i % theme.realms.palette.length];
    const borderColor = isDissolved
      ? theme.isDark
        ? '#94a3b8'
        : '#736c63'
      : terr.borderColor ?? baseColor;

    const isHighlighted =
      (terr.orgId !== null && highlightedSet.has(terr.orgId)) ||
      highlightedSet.has(terr.regionId);
    const isSelected = selectedRegionId === terr.regionId;
    const isHovered = hoveredRegionId === terr.regionId;

    if (pass === 'fills') {
      ctx.save();
      traceMultiPolygon(ctx, geom.polygons);

      if (isDissolved) {
        ctx.fillStyle = baseColor;
        ctx.globalAlpha = 0.12;
        ctx.fill('nonzero');
        if (bbox) {
          ctx.clip('nonzero');
          drawHatchLinesInBBox(
            ctx,
            bbox,
            14 * scaleComp * hatchLodBoost,
            -Math.PI / 4,
            baseColor,
            1 * scaleComp,
            0.24,
          );
        }
        ctx.restore();
        continue;
      }

      switch (terr.controlKind) {
        case 'sovereign': {
          ctx.fillStyle = baseColor;
          // Lift sovereign territory contrast on dark sandbox so factions read instantly
          ctx.globalAlpha = theme.isDark
            ? 0.34
            : theme.id === 'modern-atlas'
              ? theme.realms.fillOpacity
              : 0.25;
          ctx.fill('nonzero');
          // Luminous inner edge / grand-strategy inner border band
          ctx.clip('nonzero');
          ctx.strokeStyle = theme.id === 'modern-atlas' ? baseColor : borderColor;
          ctx.globalAlpha = theme.isDark
            ? 0.58
            : theme.id === 'modern-atlas'
              ? 0.44
              : 0.36;
          ctx.lineWidth = (theme.isDark ? 9 : theme.id === 'modern-atlas' ? 8.5 : 8) * scaleComp;
          ctx.stroke();
          break;
        }
        case 'occupied': {
          ctx.fillStyle = baseColor;
          ctx.globalAlpha = theme.isDark ? 0.22 : 0.16;
          ctx.fill('nonzero');
          if (bbox) {
            ctx.clip('nonzero');
            drawHatchLinesInBBox(
              ctx,
              bbox,
              9.5 * scaleComp * hatchLodBoost,
              Math.PI / 4,
              borderColor,
              1.6 * scaleComp,
              theme.isDark ? 0.62 : 0.48,
            );
          }
          break;
        }
        case 'contested': {
          const secondOrgId = terr.contestedByOrgIds[0];
          const secondColor =
            (secondOrgId ? factionColorMap.get(secondOrgId) : undefined) ??
            (theme.isDark ? '#f59e0b' : '#b91c1c');
          ctx.fillStyle = baseColor;
          ctx.globalAlpha = theme.isDark ? 0.18 : 0.14;
          ctx.fill('nonzero');
          if (bbox) {
            ctx.clip('nonzero');
            const stripeSpacing = 12 * scaleComp * hatchLodBoost;
            drawHatchLinesInBBox(
              ctx,
              bbox,
              stripeSpacing,
              Math.PI / 4,
              baseColor,
              3.4 * scaleComp,
              theme.isDark ? 0.56 : 0.45,
              0,
            );
            drawHatchLinesInBBox(
              ctx,
              bbox,
              stripeSpacing,
              Math.PI / 4,
              secondColor,
              3.4 * scaleComp,
              theme.isDark ? 0.6 : 0.48,
              stripeSpacing * 0.5,
            );
          }
          break;
        }
        case 'vassal': {
          ctx.fillStyle = baseColor;
          ctx.globalAlpha = theme.isDark ? 0.2 : 0.15;
          ctx.fill('nonzero');
          ctx.clip('nonzero');
          // Inner dashed suzerain frame
          ctx.strokeStyle = borderColor;
          ctx.globalAlpha = theme.isDark ? 0.78 : 0.68;
          ctx.lineWidth = 2.6 * scaleComp;
          ctx.setLineDash([7 * scaleComp, 5 * scaleComp]);
          ctx.stroke();
          ctx.setLineDash([]);
          break;
        }
        case 'influence': {
          ctx.fillStyle = baseColor;
          ctx.globalAlpha = theme.isDark ? 0.13 : 0.09;
          ctx.fill('nonzero');
          break;
        }
      }

      ctx.restore();
    } else {
      // Pass === 'borders'
      ctx.save();
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      traceMultiPolygon(ctx, geom.polygons);

      if (isDissolved) {
        ctx.strokeStyle = borderColor;
        ctx.lineWidth = 1.4 * scaleComp;
        ctx.globalAlpha = 0.52;
        ctx.setLineDash([4 * scaleComp, 7 * scaleComp]);
        ctx.stroke();
        ctx.setLineDash([]);
      } else {
        switch (terr.controlKind) {
          case 'sovereign':
            if (theme.isDark) {
              // Subtle luminous outer rim on dark tactical borders
              ctx.strokeStyle = borderColor;
              ctx.lineWidth = 4.6 * scaleComp;
              ctx.globalAlpha = 0.24;
              ctx.stroke();
            }
            ctx.strokeStyle = borderColor;
            ctx.lineWidth = (theme.isDark ? 2.55 : theme.id === 'modern-atlas' ? 2.4 : 2.3) * scaleComp;
            ctx.globalAlpha = theme.isDark ? 0.96 : 0.88;
            ctx.stroke();
            break;
          case 'occupied':
            ctx.strokeStyle = borderColor;
            ctx.lineWidth = 2.1 * scaleComp;
            ctx.globalAlpha = 0.92;
            ctx.setLineDash([9 * scaleComp, 4 * scaleComp, 2 * scaleComp, 4 * scaleComp]);
            ctx.stroke();
            ctx.setLineDash([]);
            break;
          case 'contested':
            ctx.strokeStyle = theme.isDark ? '#fbbf24' : '#b91c1c';
            ctx.lineWidth = 2.3 * scaleComp;
            ctx.globalAlpha = 0.94;
            ctx.setLineDash([6 * scaleComp, 5 * scaleComp]);
            ctx.stroke();
            ctx.setLineDash([]);
            break;
          case 'vassal':
            ctx.strokeStyle = borderColor;
            ctx.lineWidth = 1.8 * scaleComp;
            ctx.globalAlpha = 0.82;
            ctx.stroke();
            break;
          case 'influence':
            ctx.strokeStyle = borderColor;
            ctx.lineWidth = 1.8 * scaleComp;
            ctx.globalAlpha = 0.72;
            ctx.setLineDash([2.5 * scaleComp, 6 * scaleComp]);
            ctx.stroke();
            ctx.setLineDash([]);
            break;
        }
      }

      // Highlighted faction / selected / hovered luminous territory rim
      if (isHighlighted || isSelected || isHovered) {
        const glowColor = isSelected
          ? theme.overlays.selectionRing
          : isHighlighted
            ? theme.isDark
              ? '#38bdf8'
              : '#d97706'
            : theme.overlays.hoverRing;
        ctx.strokeStyle = glowColor;
        ctx.globalAlpha = isHighlighted || isSelected ? 0.36 : 0.24;
        ctx.lineWidth = 7.5 * scaleComp;
        ctx.stroke();

        ctx.globalAlpha = isHighlighted || isSelected ? 0.95 : 0.72;
        ctx.lineWidth = 2.4 * scaleComp;
        ctx.stroke();
      }

      ctx.restore();
    }
  }

  ctx.restore();
}

/* -------------------------------------------------------------------------- */
/* 5. Layer 1: All 11 Terrain Mutation Visual Effects                         */
/* -------------------------------------------------------------------------- */

function collectMutationPolygons(
  mut: ResolvedTerrainMutation,
  worldGeom: CachedWorldGeometry,
): [number, number][][][] {
  if (mut.target.polygon && mut.target.polygon.length >= 3) {
    return [[closeRing(mut.target.polygon).map((pt) => [pt[0], pt[1]] as [number, number])]];
  }
  const collected: [number, number][][][] = [];
  for (let i = 0; i < mut.target.regionIds.length; i += 1) {
    const geom = worldGeom.regionPolygons[mut.target.regionIds[i]];
    if (geom && geom.polygons.length > 0) {
      for (const poly of geom.polygons) {
        collected.push(poly);
      }
    }
  }
  return collected;
}

function drawTerrainMutationOp(
  ctx: CanvasRenderingContext2D,
  mut: ResolvedTerrainMutation,
  worldGeom: CachedWorldGeometry,
  theme: ThemeTokens,
  scaleComp: number,
): void {
  const intensity = clamp(mut.intensity, 0.15, 1);
  const polys = collectMutationPolygons(mut, worldGeom);
  const center = mut.target.center ?? mut.resolvedCenter;
  const radius = Math.max(18, mut.target.radius ?? 56);
  const seed = deterministicHash(mut.id);

  if (polys.length === 0 && !center) return;

  // Build clipping region (either explicit polygons or radial footprint)
  const traceFootprint = (): void => {
    if (polys.length > 0) {
      traceMultiPolygon(ctx, polys);
    } else if (center) {
      ctx.beginPath();
      ctx.arc(center[0], center[1], radius, 0, Math.PI * 2);
    }
  };

  const bbox: [number, number, number, number] =
    polys.length > 0
      ? computeMultiPolygonBBox(polys) ?? [0, 0, 100, 100]
      : [center![0] - radius, center![1] - radius, center![0] + radius, center![1] + radius];
  const [cx, cy] = center ?? [(bbox[0] + bbox[2]) * 0.5, (bbox[1] + bbox[3]) * 0.5];
  const effRadius =
    mut.target.radius ?? Math.max(24, Math.min(bbox[2] - bbox[0], bbox[3] - bbox[1]) * 0.45);

  const op: TerrainMutationOp = mut.op;
  ctx.save();

  switch (op) {
    case 'crater': {
      // Charred deep crater depression + shockwave rings + radial ejecta
      const grad = ctx.createRadialGradient(cx, cy, effRadius * 0.08, cx, cy, effRadius * 1.05);
      grad.addColorStop(0, `rgba(18, 12, 10, ${0.82 * intensity})`);
      grad.addColorStop(0.52, `rgba(74, 34, 22, ${0.65 * intensity})`);
      grad.addColorStop(0.84, `rgba(168, 84, 42, ${0.42 * intensity})`);
      grad.addColorStop(1, 'rgba(168, 84, 42, 0)');
      traceFootprint();
      ctx.fillStyle = grad;
      ctx.fill('nonzero');

      // Concentric shockwave impact rings
      ctx.strokeStyle = theme.isDark ? '#fb923c' : '#7c2d12';
      ctx.globalAlpha = 0.78 * intensity;
      ctx.lineWidth = 2 * scaleComp;
      ctx.beginPath();
      ctx.arc(cx, cy, effRadius * 0.76, 0, Math.PI * 2);
      ctx.stroke();

      ctx.strokeStyle = theme.isDark ? '#fde68a' : '#431407';
      ctx.globalAlpha = 0.55 * intensity;
      ctx.lineWidth = 1.2 * scaleComp;
      ctx.setLineDash([5 * scaleComp, 4 * scaleComp]);
      ctx.beginPath();
      ctx.arc(cx, cy, effRadius * 0.42, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);

      // Radial ejecta streaks
      ctx.strokeStyle = theme.isDark ? 'rgba(251, 146, 60, 0.55)' : 'rgba(92, 34, 16, 0.52)';
      ctx.lineWidth = 1.3 * scaleComp;
      ctx.beginPath();
      const rays = 10;
      for (let i = 0; i < rays; i += 1) {
        const a = (i / rays) * Math.PI * 2 + (seed % 7) * 0.2;
        const r0 = effRadius * 0.52;
        const r1 = effRadius * (0.95 + ((i + seed) % 3) * 0.14);
        ctx.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0);
        ctx.lineTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1);
      }
      ctx.stroke();
      break;
    }

    case 'flood': {
      // Deep blue submerged water overlay + sinusoidal wave lines + foam rim
      traceFootprint();
      ctx.fillStyle = theme.isDark
        ? `rgba(14, 116, 184, ${0.62 * intensity})`
        : `rgba(37, 99, 155, ${0.56 * intensity})`;
      ctx.fill('nonzero');
      ctx.save();
      ctx.clip('nonzero');

      // Wavy horizontal flood ripples
      ctx.strokeStyle = theme.isDark ? '#7dd3fc' : '#e0f2fe';
      ctx.globalAlpha = 0.62 * intensity;
      ctx.lineWidth = 1.3 * scaleComp;
      const waveStep = Math.max(8, 12 * scaleComp);
      for (let y = bbox[1]; y <= bbox[3]; y += waveStep) {
        ctx.beginPath();
        for (let x = bbox[0]; x <= bbox[2]; x += 10) {
          const wy = y + Math.sin(x * 0.14 + y * 0.08) * 2.2;
          if (x === bbox[0]) ctx.moveTo(x, wy);
          else ctx.lineTo(x, wy);
        }
        ctx.stroke();
      }
      ctx.restore();

      traceFootprint();
      ctx.strokeStyle = theme.isDark ? '#38bdf8' : '#1d4ed8';
      ctx.globalAlpha = 0.85 * intensity;
      ctx.lineWidth = 1.8 * scaleComp;
      ctx.stroke();
      break;
    }

    case 'uplift': {
      // Highland plateau uplift + stepped elevation contour rings + ridge ticks
      traceFootprint();
      ctx.fillStyle = theme.isDark
        ? `rgba(168, 134, 92, ${0.34 * intensity})`
        : `rgba(154, 114, 62, ${0.32 * intensity})`;
      ctx.fill('nonzero');

      const rings = 3;
      for (let k = 1; k <= rings; k += 1) {
        const frac = k / (rings + 0.35);
        ctx.strokeStyle = theme.isDark ? '#fcd34d' : '#6c471f';
        ctx.globalAlpha = (0.35 + frac * 0.45) * intensity;
        ctx.lineWidth = (k === 1 ? 2 : 1.3) * scaleComp;
        ctx.beginPath();
        ctx.ellipse(cx, cy, effRadius * frac, effRadius * frac * 0.72, -0.22, 0, Math.PI * 2);
        ctx.stroke();
      }

      // Peak chevron marker at crest
      const s = Math.max(7, effRadius * 0.22);
      ctx.strokeStyle = theme.isDark ? '#fef3c7' : '#4a2f12';
      ctx.globalAlpha = 0.88 * intensity;
      ctx.lineWidth = 1.8 * scaleComp;
      ctx.beginPath();
      ctx.moveTo(cx - s, cy + s * 0.45);
      ctx.lineTo(cx, cy - s * 0.65);
      ctx.lineTo(cx + s, cy + s * 0.45);
      ctx.stroke();
      break;
    }

    case 'rift': {
      // Jagged tectonic abyssal rift + glowing magma/arcane fault core
      traceFootprint();
      ctx.fillStyle = `rgba(15, 10, 22, ${0.52 * intensity})`;
      ctx.fill('nonzero');

      const angle = ((seed % 60) - 30) * (Math.PI / 180);
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      const halfLen = effRadius * 0.96;
      const segs = 8;
      const pts: [number, number][] = [];
      for (let i = 0; i <= segs; i += 1) {
        const t = (i / segs) * 2 - 1;
        const jitter = i === 0 || i === segs ? 0 : (i % 2 === 0 ? 1 : -1) * effRadius * 0.14;
        pts.push([cx + cos * halfLen * t - sin * jitter, cy + sin * halfLen * t + cos * jitter]);
      }

      // Dark chasm casing
      ctx.strokeStyle = '#09070d';
      ctx.lineCap = 'round';
      ctx.lineJoin = 'miter';
      ctx.lineWidth = 7.2 * scaleComp * intensity;
      ctx.globalAlpha = 0.92;
      tracePolyline(ctx, pts);
      ctx.stroke();

      // Glowing magma / tectonic seam
      ctx.strokeStyle = theme.isDark ? '#f97316' : '#dc2626';
      ctx.lineWidth = 2.4 * scaleComp;
      ctx.globalAlpha = 0.92 * intensity;
      tracePolyline(ctx, pts);
      ctx.stroke();
      break;
    }

    case 'scorch': {
      // Soot-black charred wasteland + glowing ember crack lines
      const grad = ctx.createRadialGradient(cx, cy, effRadius * 0.1, cx, cy, effRadius * 1.08);
      grad.addColorStop(0, `rgba(24, 18, 16, ${0.78 * intensity})`);
      grad.addColorStop(0.65, `rgba(68, 32, 18, ${0.52 * intensity})`);
      grad.addColorStop(1, 'rgba(68, 32, 18, 0)');
      traceFootprint();
      ctx.fillStyle = grad;
      ctx.fill('nonzero');

      ctx.strokeStyle = '#fb923c';
      ctx.globalAlpha = 0.72 * intensity;
      ctx.lineWidth = 1.4 * scaleComp;
      ctx.beginPath();
      for (let i = 0; i < 6; i += 1) {
        const a = (i / 6) * Math.PI * 2 + 0.35;
        ctx.moveTo(cx + Math.cos(a) * effRadius * 0.15, cy + Math.sin(a) * effRadius * 0.15);
        ctx.lineTo(
          cx + Math.cos(a + 0.18) * effRadius * 0.45,
          cy + Math.sin(a + 0.18) * effRadius * 0.45,
        );
        ctx.lineTo(cx + Math.cos(a) * effRadius * 0.72, cy + Math.sin(a) * effRadius * 0.72);
      }
      ctx.stroke();
      break;
    }

    case 'ruin': {
      // Devastated ruins ash veil + cross-hatched rubble stripes
      traceFootprint();
      ctx.fillStyle = theme.isDark
        ? `rgba(100, 116, 139, ${0.36 * intensity})`
        : `rgba(107, 99, 89, ${0.34 * intensity})`;
      ctx.fill('nonzero');
      ctx.save();
      ctx.clip('nonzero');
      drawHatchLinesInBBox(
        ctx,
        bbox,
        10 * scaleComp,
        Math.PI / 4,
        theme.isDark ? '#cbd5e1' : '#44403c',
        1.15 * scaleComp,
        0.48 * intensity,
      );
      drawHatchLinesInBBox(
        ctx,
        bbox,
        10 * scaleComp,
        -Math.PI / 4,
        theme.isDark ? '#94a3b8' : '#57534e',
        1.15 * scaleComp,
        0.38 * intensity,
      );
      ctx.restore();

      traceFootprint();
      ctx.strokeStyle = theme.isDark ? '#cbd5e1' : '#57534e';
      ctx.lineWidth = 1.5 * scaleComp;
      ctx.setLineDash([4 * scaleComp, 4 * scaleComp]);
      ctx.globalAlpha = 0.75 * intensity;
      ctx.stroke();
      ctx.setLineDash([]);
      break;
    }

    case 'terraforming': {
      // Emerald ecological halo + concentric rings + clean geometric shimmer
      const grad = ctx.createRadialGradient(cx, cy, effRadius * 0.08, cx, cy, effRadius * 1.1);
      grad.addColorStop(0, `rgba(16, 185, 129, ${0.52 * intensity})`);
      grad.addColorStop(0.65, `rgba(52, 211, 153, ${0.28 * intensity})`);
      grad.addColorStop(1, 'rgba(52, 211, 153, 0)');
      traceFootprint();
      ctx.fillStyle = grad;
      ctx.fill('nonzero');

      ctx.strokeStyle = theme.isDark ? '#34d399' : '#047857';
      ctx.lineWidth = 1.6 * scaleComp;
      ctx.globalAlpha = 0.85 * intensity;
      ctx.beginPath();
      ctx.arc(cx, cy, effRadius * 0.68, 0, Math.PI * 2);
      ctx.stroke();

      ctx.setLineDash([3 * scaleComp, 4 * scaleComp]);
      ctx.beginPath();
      ctx.arc(cx, cy, effRadius * 0.94, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
      break;
    }

    case 'biome_change': {
      // Distinct ecological biome shift patch + stipple contour
      traceFootprint();
      ctx.fillStyle = theme.isDark
        ? `rgba(132, 204, 22, ${0.28 * intensity})`
        : `rgba(101, 163, 13, ${0.28 * intensity})`;
      ctx.fill('nonzero');

      traceFootprint();
      ctx.strokeStyle = theme.isDark ? '#bef264' : '#4d7c0f';
      ctx.lineWidth = 1.7 * scaleComp;
      ctx.setLineDash([7 * scaleComp, 4 * scaleComp]);
      ctx.globalAlpha = 0.82 * intensity;
      ctx.stroke();
      ctx.setLineDash([]);

      // Deterministic stipple dots
      ctx.fillStyle = theme.isDark ? '#d9f99d' : '#3f6212';
      ctx.globalAlpha = 0.62 * intensity;
      for (let i = 0; i < 12; i += 1) {
        const a = (i / 12) * Math.PI * 2 + (seed % 11);
        const r = effRadius * (0.2 + ((i * 37 + seed) % 55) / 100);
        ctx.beginPath();
        ctx.arc(cx + Math.cos(a) * r, cy + Math.sin(a) * r, 1.8 * scaleComp, 0, Math.PI * 2);
        ctx.fill();
      }
      break;
    }

    case 'continent_merge': {
      // Tectonic plate suture zone + stitched seam marks
      traceFootprint();
      ctx.fillStyle = theme.isDark
        ? `rgba(217, 119, 6, ${0.26 * intensity})`
        : `rgba(180, 83, 9, ${0.24 * intensity})`;
      ctx.fill('nonzero');

      const y0 = cy - effRadius * 0.85;
      const y1 = cy + effRadius * 0.85;
      ctx.strokeStyle = theme.isDark ? '#fbbf24' : '#92400e';
      ctx.lineWidth = 2.4 * scaleComp;
      ctx.globalAlpha = 0.9 * intensity;
      ctx.beginPath();
      ctx.moveTo(cx, y0);
      ctx.lineTo(cx, y1);
      // Cross-stitch sutures
      for (let y = y0 + 10; y <= y1 - 10; y += 12 * scaleComp) {
        ctx.moveTo(cx - 8 * scaleComp, y - 3 * scaleComp);
        ctx.lineTo(cx + 8 * scaleComp, y + 3 * scaleComp);
      }
      ctx.stroke();
      break;
    }

    case 'continent_split': {
      // Continental fracture & oceanic trench + diverging split chevrons
      traceFootprint();
      ctx.fillStyle = theme.isDark
        ? `rgba(12, 74, 110, ${0.65 * intensity})`
        : `rgba(30, 64, 115, ${0.58 * intensity})`;
      ctx.fill('nonzero');

      const x0 = cx - effRadius * 0.85;
      const x1 = cx + effRadius * 0.85;
      const crackPts: [number, number][] = [
        [x0, cy - effRadius * 0.25],
        [cx - effRadius * 0.3, cy + effRadius * 0.14],
        [cx + effRadius * 0.25, cy - effRadius * 0.16],
        [x1, cy + effRadius * 0.22],
      ];
      ctx.strokeStyle = theme.ocean.deep;
      ctx.lineWidth = 8.5 * scaleComp;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      tracePolyline(ctx, crackPts);
      ctx.stroke();

      ctx.strokeStyle = theme.isDark ? '#38bdf8' : '#e0f2fe';
      ctx.lineWidth = 1.8 * scaleComp;
      ctx.setLineDash([6 * scaleComp, 4 * scaleComp]);
      tracePolyline(ctx, crackPts);
      ctx.stroke();
      ctx.setLineDash([]);
      break;
    }

    case 'custom_mask': {
      // Arcane violet-gold custom anomaly mask + lattice border
      traceFootprint();
      ctx.fillStyle = theme.isDark
        ? `rgba(168, 85, 247, ${0.32 * intensity})`
        : `rgba(126, 34, 206, ${0.24 * intensity})`;
      ctx.fill('nonzero');
      ctx.save();
      ctx.clip('nonzero');
      drawHatchLinesInBBox(
        ctx,
        bbox,
        14 * scaleComp,
        Math.PI / 6,
        theme.isDark ? '#e9d5ff' : '#7e22ce',
        1 * scaleComp,
        0.38 * intensity,
      );
      ctx.restore();

      traceFootprint();
      ctx.strokeStyle = theme.isDark ? '#c084fc' : '#7e22ce';
      ctx.lineWidth = 2 * scaleComp;
      ctx.setLineDash([8 * scaleComp, 4 * scaleComp, 2 * scaleComp, 4 * scaleComp]);
      ctx.globalAlpha = 0.88 * intensity;
      ctx.stroke();
      ctx.setLineDash([]);
      break;
    }
  }

  ctx.restore();
}

/* -------------------------------------------------------------------------- */
/* 6. Layer 3: All 8 Route Kinds & 6 Route Statuses                           */
/* -------------------------------------------------------------------------- */

function liftAirLaneCurve(points: readonly [number, number][]): [number, number][] {
  return buildAirLaneGeometry(points).airArc;
}

function drawDisruptedCrossMarks(
  ctx: CanvasRenderingContext2D,
  points: readonly [number, number][],
  color: string,
  haloColor: string,
  scaleComp: number,
  dense: boolean,
): void {
  const spacing = (dense ? 34 : 52) * scaleComp;
  const samples = sampleRouteAlongArc(points, spacing, spacing * 0.5);
  const sz = (dense ? 4.4 : 3.6) * scaleComp;
  ctx.save();
  ctx.lineCap = 'round';
  for (const s of samples) {
    const [x, y] = s.point;
    ctx.strokeStyle = haloColor;
    ctx.lineWidth = 3.6 * scaleComp;
    ctx.beginPath();
    ctx.moveTo(x - sz, y - sz);
    ctx.lineTo(x + sz, y + sz);
    ctx.moveTo(x + sz, y - sz);
    ctx.lineTo(x - sz, y + sz);
    ctx.stroke();

    ctx.strokeStyle = color;
    ctx.lineWidth = 1.7 * scaleComp;
    ctx.beginPath();
    ctx.moveTo(x - sz, y - sz);
    ctx.lineTo(x + sz, y + sz);
    ctx.moveTo(x + sz, y - sz);
    ctx.lineTo(x - sz, y + sz);
    ctx.stroke();
  }
  ctx.restore();
}

function drawRouteSegmentByKind(
  ctx: CanvasRenderingContext2D,
  rawPoints: readonly [number, number][],
  kind: BridgeRouteKind,
  status: ResolvedRoute['status'],
  theme: ThemeTokens,
  scaleComp: number,
  isPlannedPreview: boolean,
  controllerColor?: string,
): void {
  if (rawPoints.length < 2) return;
  const pts =
    kind === 'air_lane' ? liftAirLaneCurve(rawPoints) : smoothRoutePolyline(rawPoints, 4);

  const isDamaged = status === 'damaged';
  const isDestroyed = status === 'destroyed';
  const isAbandoned = status === 'abandoned';
  const baseAlpha = isAbandoned ? 0.42 : isPlannedPreview ? 0.64 : isDestroyed ? 0.58 : 0.96;

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.globalAlpha = baseAlpha;

  // Planned preview branch (used for `status === 'planned'` and the unbuilt tail of `status === 'building'`)
  if (isPlannedPreview) {
    const previewColor =
      kind === 'cross_world_bridge'
        ? '#c084fc'
        : kind === 'portal'
          ? '#38bdf8'
          : theme.routes.buildingColor;
    ctx.strokeStyle = theme.typography.haloColor;
    ctx.lineWidth = 4.4 * scaleComp;
    ctx.globalAlpha = 0.35;
    tracePolyline(ctx, pts);
    ctx.stroke();

    ctx.strokeStyle = previewColor;
    ctx.lineWidth = 2.1 * scaleComp;
    ctx.globalAlpha = 0.78;
    ctx.setLineDash([6 * scaleComp, 6 * scaleComp]);
    tracePolyline(ctx, pts);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.restore();
    return;
  }

  const warnColor = theme.routes.disruptedColor;

  switch (kind) {
    case 'railway': {
      // Reuse shared cartographic railway primitive (parchment sleepers, dark glow, modern-atlas alternating rail)
      const studioStatus = isDestroyed || isDamaged ? 'disrupted' : 'active';
      drawRailwayStroke(ctx, pts, studioStatus, theme, scaleComp, {
        drawDisruptedMarks: false,
        alpha: baseAlpha,
      });
      break;
    }

    case 'road': {
      // Reuse shared cartographic road stroke primitive
      const studioStatus = isDestroyed || isDamaged ? 'disrupted' : 'active';
      drawRoadStroke(ctx, pts, studioStatus, theme, scaleComp, {
        drawDisruptedMarks: false,
      });
      break;
    }

    case 'sea_lane': {
      // Reuse shared nautical sea-lane primitive
      const studioStatus = isDestroyed || isDamaged ? 'disrupted' : 'active';
      drawSeaLaneStroke(ctx, pts, studioStatus, theme, scaleComp);
      break;
    }

    case 'air_lane': {
      // Reuse Studio's unified high-altitude parabolic flight arc + ground shadow + mid-flight airplane silhouette
      const studioStatus = isDestroyed || isDamaged ? 'disrupted' : 'active';
      drawAirLaneStroke(ctx, rawPoints, studioStatus, theme, scaleComp, {
        drawDisruptedMarks: false,
      });
      break;
    }

    case 'portal': {
      const primary = isDestroyed || isDamaged ? warnColor : theme.isDark ? '#22d3ee' : '#0891b2';
      const glow = isDestroyed || isDamaged ? warnColor : '#a855f7';
      // Outer arcane glow
      ctx.strokeStyle = glow;
      ctx.lineWidth = 6.5 * scaleComp;
      ctx.globalAlpha = baseAlpha * 0.28;
      tracePolyline(ctx, pts);
      ctx.stroke();

      // Luminous inner beam
      ctx.globalAlpha = baseAlpha;
      ctx.strokeStyle = primary;
      ctx.lineWidth = 2.1 * scaleComp;
      ctx.setLineDash([9 * scaleComp, 4 * scaleComp, 2 * scaleComp, 4 * scaleComp]);
      tracePolyline(ctx, pts);
      ctx.stroke();
      ctx.setLineDash([]);

      // Twin glowing portal rings at endpoints
      const ends = [pts[0], pts[pts.length - 1]];
      for (const [ex, ey] of ends) {
        ctx.strokeStyle = glow;
        ctx.lineWidth = 2.4 * scaleComp;
        ctx.beginPath();
        ctx.arc(ex, ey, 6.2 * scaleComp, 0, Math.PI * 2);
        ctx.stroke();
        ctx.fillStyle = primary;
        ctx.beginPath();
        ctx.arc(ex, ey, 2.8 * scaleComp, 0, Math.PI * 2);
        ctx.fill();
      }
      break;
    }

    case 'barrier': {
      // Serrated defense barrier / wall line with bastion teeth
      const primary = isDestroyed ? warnColor : theme.isDark ? '#f43f5e' : '#991b1b';
      ctx.strokeStyle = theme.typography.haloColor;
      ctx.lineWidth = 5 * scaleComp;
      ctx.globalAlpha = baseAlpha * 0.45;
      tracePolyline(ctx, pts);
      ctx.stroke();

      ctx.globalAlpha = baseAlpha;
      ctx.strokeStyle = primary;
      ctx.lineWidth = 2.6 * scaleComp;
      if (isDestroyed) ctx.setLineDash([6 * scaleComp, 10 * scaleComp]);
      tracePolyline(ctx, pts);
      ctx.stroke();
      ctx.setLineDash([]);

      const teeth = sampleRouteAlongArc(pts, 14 * scaleComp, 7 * scaleComp);
      const toothLen = 4.6 * scaleComp;
      ctx.beginPath();
      for (let i = 0; i < teeth.length; i += 1) {
        const t = teeth[i];
        const dir = i % 2 === 0 ? 1 : -1;
        ctx.moveTo(t.point[0], t.point[1]);
        ctx.lineTo(t.point[0] + t.normal[0] * toothLen * dir, t.point[1] + t.normal[1] * toothLen * dir);
      }
      ctx.stroke();
      break;
    }

    case 'cross_world_bridge': {
      // Signature purple-gold dual-rail interdimensional bridge!
      const purple = isDestroyed || isDamaged ? warnColor : '#a855f7';
      const gold = isDestroyed || isDamaged ? '#fca5a5' : '#fbbf24';
      const spread = 2.4 * scaleComp;

      // Violet dimensional aura
      ctx.strokeStyle = purple;
      ctx.lineWidth = 8.5 * scaleComp;
      ctx.globalAlpha = baseAlpha * 0.28;
      tracePolyline(ctx, pts);
      ctx.stroke();

      // Twin purple & gold rails
      ctx.globalAlpha = baseAlpha;
      const left = offsetPolyline(pts, spread);
      const right = offsetPolyline(pts, -spread);
      ctx.strokeStyle = purple;
      ctx.lineWidth = 1.9 * scaleComp;
      tracePolyline(ctx, left);
      ctx.stroke();

      ctx.strokeStyle = gold;
      ctx.lineWidth = 1.9 * scaleComp;
      tracePolyline(ctx, right);
      ctx.stroke();

      // Interdimensional rift diamond nodes at ends
      const ends = [pts[0], pts[pts.length - 1]];
      const r = 6.2 * scaleComp;
      for (const [ex, ey] of ends) {
        ctx.fillStyle = purple;
        ctx.strokeStyle = gold;
        ctx.lineWidth = 1.8 * scaleComp;
        ctx.beginPath();
        ctx.moveTo(ex, ey - r);
        ctx.lineTo(ex + r, ey);
        ctx.lineTo(ex, ey + r);
        ctx.lineTo(ex - r, ey);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      }
      break;
    }

    case 'custom': {
      const color =
        isDestroyed || isDamaged
          ? warnColor
          : controllerColor ?? (theme.isDark ? '#2dd4bf' : '#0f766e');
      ctx.strokeStyle = theme.typography.haloColor;
      ctx.lineWidth = 4.2 * scaleComp;
      ctx.globalAlpha = baseAlpha * 0.45;
      tracePolyline(ctx, pts);
      ctx.stroke();

      ctx.globalAlpha = baseAlpha;
      ctx.strokeStyle = color;
      ctx.lineWidth = 2 * scaleComp;
      ctx.setLineDash([10 * scaleComp, 4 * scaleComp, 3 * scaleComp, 4 * scaleComp]);
      tracePolyline(ctx, pts);
      ctx.stroke();
      ctx.setLineDash([]);
      break;
    }
  }

  if (isDamaged || isDestroyed) {
    drawDisruptedCrossMarks(
      ctx,
      pts,
      theme.routes.disruptedColor,
      theme.typography.haloColor,
      scaleComp,
      isDestroyed,
    );
  }

  ctx.restore();
}

function drawRoutesLayer(
  ctx: CanvasRenderingContext2D,
  routes: readonly ResolvedRoute[],
  theme: ThemeTokens,
  highlightedSet: ReadonlySet<string>,
  selectedRouteId: string | null,
  hoveredRouteId: string | null,
  scaleComp: number,
  lodTier: ZoomLodTier,
): void {
  if (routes.length === 0) return;

  const orderWeight: Record<BridgeRouteKind, number> = {
    sea_lane: 0,
    road: 1,
    custom: 2,
    railway: 3,
    barrier: 4,
    air_lane: 5,
    portal: 6,
    cross_world_bridge: 7,
  };
  const sorted = [...routes].sort((a, b) => orderWeight[a.kind] - orderWeight[b.kind]);

  for (let i = 0; i < sorted.length; i += 1) {
    const route = sorted[i];
    if (route.polyline.length < 2) continue;

    const isHighlighted =
      highlightedSet.has(route.routeId) ||
      (route.controllerOrgId !== undefined && highlightedSet.has(route.controllerOrgId));
    const isSelected = selectedRouteId === route.routeId;
    const isHovered = hoveredRouteId === route.routeId;

    // World tier (`scale < 0.8`): emphasize trunk railways, cross-world bridges, portals, sea/air corridors & barriers;
    // hide secondary roads and minor custom lines unless selected/highlighted.
    if (
      lodTier === 'world' &&
      (route.kind === 'road' || route.kind === 'custom') &&
      !isHighlighted &&
      !isSelected &&
      !isHovered
    ) {
      continue;
    }

    if (isHighlighted || isSelected || isHovered) {
      const glowPts =
        route.kind === 'air_lane'
          ? liftAirLaneCurve(route.polyline)
          : smoothRoutePolyline(route.polyline, 4);
      ctx.save();
      ctx.strokeStyle = isSelected
        ? theme.overlays.selectionRing
        : isHighlighted
          ? '#38bdf8'
          : theme.overlays.hoverRing;
      ctx.globalAlpha = isSelected || isHighlighted ? 0.42 : 0.28;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.lineWidth = 10 * scaleComp;
      tracePolyline(ctx, glowPts);
      ctx.stroke();
      ctx.restore();
    }

    if (route.status === 'planned') {
      drawRouteSegmentByKind(
        ctx,
        route.plannedPolyline.length >= 2 ? route.plannedPolyline : route.polyline,
        route.kind,
        route.status,
        theme,
        scaleComp,
        true,
        route.controllerColor,
      );
    } else if (route.status === 'building') {
      if (route.kind === 'air_lane' && route.polyline.length >= 2) {
        // BRG-12: Lift full parabolic air arc FIRST, then slice by arc-length progress!
        const fullArc = liftAirLaneCurve(route.polyline);
        const arcSlice = slicePolylineByArcLength(fullArc, route.progress);
        if (arcSlice.plannedPolyline.length >= 2) {
          ctx.save();
          ctx.strokeStyle = theme.routes.buildingColor;
          ctx.lineWidth = 2.0 * scaleComp;
          ctx.globalAlpha = 0.65;
          ctx.setLineDash([6 * scaleComp, 6 * scaleComp]);
          tracePolyline(ctx, arcSlice.plannedPolyline);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.restore();
        }
        if (arcSlice.builtPolyline.length >= 2) {
          ctx.save();
          ctx.strokeStyle = theme.isDark ? '#38bdf8' : '#0284c7';
          ctx.lineWidth = 2.4 * scaleComp;
          ctx.globalAlpha = 0.94;
          tracePolyline(ctx, arcSlice.builtPolyline);
          ctx.stroke();
          const head = arcSlice.builtPolyline[arcSlice.builtPolyline.length - 1];
          const r = 4.6 * scaleComp;
          ctx.fillStyle = theme.routes.buildingColor;
          ctx.strokeStyle = theme.typography.haloColor;
          ctx.lineWidth = 1.8 * scaleComp;
          ctx.beginPath();
          ctx.moveTo(head[0], head[1] - r);
          ctx.lineTo(head[0] + r, head[1]);
          ctx.lineTo(head[0], head[1] + r);
          ctx.lineTo(head[0] - r, head[1]);
          ctx.closePath();
          ctx.fill();
          ctx.stroke();
          ctx.restore();
        }
        continue;
      }
      // Draw unbuilt planned tail first, then solid built section on top
      if (route.plannedPolyline.length >= 2) {
        drawRouteSegmentByKind(
          ctx,
          route.plannedPolyline,
          route.kind,
          route.status,
          theme,
          scaleComp,
          true,
          route.controllerColor,
        );
      }
      if (route.builtPolyline.length >= 2) {
        drawRouteSegmentByKind(
          ctx,
          route.builtPolyline,
          route.kind,
          route.status,
          theme,
          scaleComp,
          false,
          route.controllerColor,
        );
        // Active construction head beacon at exact arc-length cut point
        const head = route.builtPolyline[route.builtPolyline.length - 1];
        const r = 4.6 * scaleComp;
        ctx.save();
        ctx.fillStyle = theme.routes.buildingColor;
        ctx.strokeStyle = theme.typography.haloColor;
        ctx.lineWidth = 1.8 * scaleComp;
        ctx.beginPath();
        ctx.moveTo(head[0], head[1] - r);
        ctx.lineTo(head[0] + r, head[1]);
        ctx.lineTo(head[0], head[1] + r);
        ctx.lineTo(head[0] - r, head[1]);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        ctx.restore();
      }
    } else {
      drawRouteSegmentByKind(
        ctx,
        route.polyline,
        route.kind,
        route.status,
        theme,
        scaleComp,
        false,
        route.controllerColor,
      );
    }
  }
}

/* -------------------------------------------------------------------------- */
/* 7. Layer 4: Places & Activity Pins                                         */
/* -------------------------------------------------------------------------- */

export function collectResolvedPlaces(
  evaluated: EvaluatedWorldState,
  bindings?: MapBindingTable,
): RuntimePlacePoint[] {
  const result: RuntimePlacePoint[] = [];
  const seen = new Set<string>();
  const activeWk = evaluated.activeWorldKey;

  if (evaluated.baseMap) {
    for (let i = 0; i < evaluated.baseMap.places.length; i += 1) {
      const p: BaseMapPlace = evaluated.baseMap.places[i];
      const binding = bindings?.placeBindings[p.placeId];
      const useBinding =
        binding !== undefined &&
        (binding.worldKey === undefined || binding.worldKey === activeWk);

      seen.add(p.placeId);
      result.push({
        placeId: p.placeId,
        name: (useBinding && binding.label) || p.name,
        coord: useBinding ? [binding.coord[0], binding.coord[1]] : [p.coord[0], p.coord[1]],
        regionId: (useBinding && binding.regionId) || p.regionId,
        kind: (useBinding && binding.kind) || p.kind,
        fromBinding: useBinding,
      });
    }
  }

  // Include bound external places that aren't statically in baseMap.places
  if (bindings) {
    for (const placeId of Object.keys(bindings.placeBindings)) {
      if (seen.has(placeId)) continue;
      const entry = bindings.placeBindings[placeId];
      if (!entry) continue;
      if (entry.worldKey !== undefined && entry.worldKey !== activeWk) continue;
      seen.add(placeId);
      result.push({
        placeId,
        name: entry.label ?? placeId,
        coord: [entry.coord[0], entry.coord[1]],
        regionId: entry.regionId,
        kind: entry.kind,
        fromBinding: true,
      });
    }
  }

  return result;
}

function normalizeRuntimeSettlementKind(kind?: string): SettlementKind {
  const lower = (kind ?? 'town').toLowerCase();
  if (VALID_SETTLEMENT_KIND_SET.has(lower)) {
    return lower as SettlementKind;
  }
  return 'town';
}

function isRuntimePlaceVisibleAtLod(
  place: RuntimePlacePoint,
  lodTier: ZoomLodTier,
  hasCapitals: boolean,
  isBoosted: boolean,
): boolean {
  if (isBoosted || place.fromBinding || lodTier === 'detail') return true;
  const kind = normalizeRuntimeSettlementKind(place.kind);
  if (lodTier === 'region') {
    return kind !== 'village' && kind !== 'ruin';
  }
  // world tier: capitals, airports (or major cities if the map defines no capitals)
  return kind === 'capital' || kind === 'airport' || (!hasCapitals && kind === 'city');
}

function isRuntimePinVisibleAtLod(
  pin: ResolvedActivityPin,
  lodTier: ZoomLodTier,
  isBoosted: boolean,
): boolean {
  if (isBoosted || lodTier === 'region' || lodTier === 'detail') return true;
  const importance = clamp(Math.round(pin.importance || 1), 1, 5);
  return (
    importance >= 3 ||
    pin.kind === 'catastrophe' ||
    pin.kind === 'portal_event' ||
    pin.kind === 'battle'
  );
}

function drawPlacesLayer(
  ctx: CanvasRenderingContext2D,
  places: readonly RuntimePlacePoint[],
  theme: ThemeTokens,
  highlightedSet: ReadonlySet<string>,
  selectedPlaceId: string | null,
  hoveredPlaceId: string | null,
  scaleComp: number,
  lodTier: ZoomLodTier,
): void {
  const hasCapitals = places.some((p) => (p.kind ?? '').toLowerCase() === 'capital');

  for (let i = 0; i < places.length; i += 1) {
    const place = places[i];
    const isHighlighted = highlightedSet.has(place.placeId);
    const isSelected = selectedPlaceId === place.placeId;
    const isHovered = hoveredPlaceId === place.placeId;
    const isBoosted = isHighlighted || isSelected || isHovered;

    if (!isRuntimePlaceVisibleAtLod(place, lodTier, hasCapitals, isBoosted)) {
      continue;
    }

    const [x, y] = place.coord;
    const kind = normalizeRuntimeSettlementKind(place.kind);
    const r =
      (kind === 'capital'
        ? 7.5
        : kind === 'city' || kind === 'fortress' || kind === 'port' || kind === 'airport'
          ? 5.8
          : kind === 'village'
            ? 2.8
            : 4.5) * scaleComp;

    ctx.save();
    if (isBoosted) {
      ctx.strokeStyle = isSelected ? theme.overlays.selectionRing : theme.overlays.hoverRing;
      ctx.lineWidth = 2.4 * scaleComp;
      ctx.globalAlpha = 0.88;
      ctx.beginPath();
      ctx.arc(x, y, r + 4.5 * scaleComp, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Reuse Studio's shared cartographic settlement icon primitive (capital crown star, fortress shield, port anchor, etc.)
    const settlementProxy: SettlementEntity = {
      id: place.placeId,
      name: place.name,
      kind,
      status: kind === 'ruin' ? 'ruined' : 'thriving',
      position: [x, y],
      realmId: null,
      importance: kind === 'capital' ? 5 : kind === 'city' ? 4 : 3,
      source: place.fromBinding ? 'manual' : 'generated',
    };
    drawSettlementIcon(ctx, settlementProxy, theme, scaleComp);

    // Subtle emerald dashed ring on dynamically bound places
    if (place.fromBinding) {
      ctx.strokeStyle = '#34d399';
      ctx.lineWidth = 1.2 * scaleComp;
      ctx.setLineDash([2.5 * scaleComp, 2.5 * scaleComp]);
      ctx.beginPath();
      ctx.arc(x, y, r + 3.2 * scaleComp, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    ctx.restore();
  }
}

const PIN_STYLE_MAP: Record<
  MapActivityPinKind,
  { fill: string; stroke: string; glyphColor: string }
> = {
  event: { fill: '#f59e0b', stroke: '#fef3c7', glyphColor: '#1f1302' },
  battle: { fill: '#dc2626', stroke: '#fee2e2', glyphColor: '#ffffff' },
  catastrophe: { fill: '#ea580c', stroke: '#ffedd5', glyphColor: '#ffffff' },
  person: { fill: '#2563eb', stroke: '#dbeafe', glyphColor: '#ffffff' },
  rumor: { fill: '#7c3aed', stroke: '#ede9fe', glyphColor: '#ffffff' },
  portal_event: { fill: '#0891b2', stroke: '#cffafe', glyphColor: '#ffffff' },
};

function drawActivityPinsLayer(
  ctx: CanvasRenderingContext2D,
  pins: readonly ResolvedActivityPin[],
  theme: ThemeTokens,
  highlightedSet: ReadonlySet<string>,
  selectedPinId: string | null,
  hoveredPinId: string | null,
  scaleComp: number,
  nowMs: number,
  lodTier: ZoomLodTier,
): void {
  const pulseWave = 0.5 + 0.5 * Math.sin(nowMs * 0.006);

  for (let i = 0; i < pins.length; i += 1) {
    const pin = pins[i];
    if (!pin.coord) continue;

    const isHighlighted =
      highlightedSet.has(pin.pinId) ||
      (pin.entityId !== undefined && highlightedSet.has(pin.entityId)) ||
      (pin.placeId !== undefined && highlightedSet.has(pin.placeId)) ||
      (pin.occurrenceId !== undefined && highlightedSet.has(pin.occurrenceId));
    const isSelected = selectedPinId === pin.pinId;
    const isHovered = hoveredPinId === pin.pinId;

    if (!isRuntimePinVisibleAtLod(pin, lodTier, isHighlighted || isSelected || isHovered)) {
      continue;
    }

    const [x, y] = pin.coord;
    const importance = clamp(Math.round(pin.importance || 1), 1, 5);
    const r = (7.2 + importance * 1.45) * scaleComp;
    const style = PIN_STYLE_MAP[pin.kind];

    const erosion = (pin.erosionStatus ?? '').toLowerCase();
    const isWeakened = erosion === 'weakened';
    const isSevered = erosion === 'severed';

    ctx.save();
    ctx.globalAlpha = isSevered ? 0.6 : isWeakened ? 0.8 : 1;

    // Pulsing highlight aura
    if (isHighlighted || isSelected || isHovered) {
      const pulseR = r + (5 + pulseWave * 4.5) * scaleComp;
      ctx.save();
      ctx.strokeStyle = isSelected
        ? theme.overlays.selectionRing
        : isHighlighted
          ? '#38bdf8'
          : theme.overlays.hoverRing;
      ctx.lineWidth = 2.4 * scaleComp;
      ctx.globalAlpha = 0.45 + pulseWave * 0.4;
      ctx.beginPath();
      ctx.arc(x, y, pulseR, 0, Math.PI * 2);
      ctx.stroke();

      ctx.fillStyle = ctx.strokeStyle;
      ctx.globalAlpha = 0.14;
      ctx.beginPath();
      ctx.arc(x, y, pulseR, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // Soft drop shadow halo
    ctx.fillStyle = 'rgba(0, 0, 0, 0.32)';
    ctx.beginPath();
    ctx.arc(x + 1.2 * scaleComp, y + 1.8 * scaleComp, r + 1.2 * scaleComp, 0, Math.PI * 2);
    ctx.fill();

    // Shape per pin kind
    ctx.fillStyle = style.fill;
    ctx.strokeStyle = style.stroke;
    ctx.lineWidth = 1.8 * scaleComp;
    if (isWeakened) ctx.setLineDash([4 * scaleComp, 3 * scaleComp]);
    if (isSevered) ctx.setLineDash([3 * scaleComp, 5 * scaleComp]);

    if (pin.kind === 'catastrophe') {
      // Warning triangle
      ctx.beginPath();
      ctx.moveTo(x, y - r * 1.15);
      ctx.lineTo(x + r * 1.08, y + r * 0.88);
      ctx.lineTo(x - r * 1.08, y + r * 0.88);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    } else if (pin.kind === 'event') {
      // Diamond emblem
      ctx.beginPath();
      ctx.moveTo(x, y - r * 1.15);
      ctx.lineTo(x + r * 1.05, y);
      ctx.lineTo(x, y + r * 1.15);
      ctx.lineTo(x - r * 1.05, y);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    } else if (pin.kind === 'portal_event') {
      // Concentric arcane vortex badge
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.strokeStyle = '#a855f7';
      ctx.lineWidth = 1.4 * scaleComp;
      ctx.beginPath();
      ctx.arc(x, y, r * 1.32, 0, Math.PI * 2);
      ctx.stroke();
    } else {
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    ctx.setLineDash([]);

    // Inner glyph
    ctx.strokeStyle = style.glyphColor;
    ctx.fillStyle = style.glyphColor;
    ctx.lineCap = 'round';
    ctx.lineWidth = 1.6 * scaleComp;

    if (pin.kind === 'battle') {
      const s = r * 0.44;
      ctx.beginPath();
      ctx.moveTo(x - s, y - s);
      ctx.lineTo(x + s, y + s);
      ctx.moveTo(x + s, y - s);
      ctx.lineTo(x - s, y + s);
      ctx.stroke();
    } else if (pin.kind === 'catastrophe') {
      ctx.beginPath();
      ctx.moveTo(x, y - r * 0.42);
      ctx.lineTo(x, y + r * 0.16);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(x, y + r * 0.45, 1.35 * scaleComp, 0, Math.PI * 2);
      ctx.fill();
    } else if (pin.kind === 'person') {
      ctx.beginPath();
      ctx.arc(x, y - r * 0.22, r * 0.24, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.arc(x, y + r * 0.46, r * 0.42, Math.PI * 1.15, Math.PI * 1.85);
      ctx.stroke();
    } else if (pin.kind === 'rumor') {
      ctx.font = `700 ${Math.round(r * 1.15)}px ${theme.typography.sansFamily}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('?', x, y + 0.5 * scaleComp);
    } else if (pin.kind === 'portal_event') {
      const s = r * 0.52;
      ctx.beginPath();
      ctx.moveTo(x, y - s);
      ctx.lineTo(x, y + s);
      ctx.moveTo(x - s, y);
      ctx.lineTo(x + s, y);
      ctx.stroke();
    } else {
      ctx.beginPath();
      ctx.arc(x, y, r * 0.28, 0, Math.PI * 2);
      ctx.fill();
    }

    // Erosion severed fracture slash
    if (isSevered) {
      ctx.strokeStyle = theme.isDark ? '#f87171' : '#991b1b';
      ctx.lineWidth = 1.9 * scaleComp;
      ctx.beginPath();
      ctx.moveTo(x - r * 1.15, y + r * 0.85);
      ctx.lineTo(x + r * 1.15, y - r * 0.85);
      ctx.stroke();
    }

    ctx.restore();
  }
}

/* -------------------------------------------------------------------------- */
/* 8. Shared Four-Quadrant Collision-Aware Cartographic Labels                */
/* -------------------------------------------------------------------------- */

function drawRuntimeLabels(
  ctx: CanvasRenderingContext2D,
  evaluated: EvaluatedWorldState,
  places: readonly RuntimePlacePoint[],
  theme: ThemeTokens,
  viewport: ViewportTransform,
  layerVisibility: WorldMapLayerMask,
  lodTier: ZoomLodTier,
  highlightedSet: ReadonlySet<string>,
  selectedHit: RuntimeHitResult | null | undefined,
  suppressOverworldLabels = false,
): void {
  const safeScale = Math.max(0.25, viewport.scale);
  const visible = getVisibleWorldBounds(viewport);
  const candidates: RenderedLabel[] = [];
  const boostedIds = new Set<string>(highlightedSet);

  if (selectedHit) {
    if (selectedHit.kind === 'pin') boostedIds.add(selectedHit.pin.pinId);
    else if (selectedHit.kind === 'place') boostedIds.add(selectedHit.place.placeId);
    else if (selectedHit.kind === 'region') boostedIds.add(selectedHit.regionId);
  }

  // 1. Prioritize Faction / Region macro titles (suppressed on city street-layout maps so "无主荒原" never covers roofs!)
  if (evaluated.baseMap && !suppressOverworldLabels) {
    for (let i = 0; i < evaluated.baseMap.regions.length; i += 1) {
      const reg = evaluated.baseMap.regions[i];
      const terr = evaluated.territoryByRegionId[reg.regionId];
      const hasActiveFaction = Boolean(terr && terr.factionName && !terr.dissolved);
      const title =
        hasActiveFaction && terr?.factionName && terr.factionName !== reg.name
          ? `${reg.name} · ${terr.factionName}`
          : hasActiveFaction && terr?.factionName
            ? terr.factionName
            : reg.name;
      if (!title.trim()) continue;

      candidates.push({
        id: `rt_reg_${reg.regionId}`,
        entityId: reg.regionId,
        layer: hasActiveFaction ? 'realms' : 'regions',
        text: title,
        position: [reg.center[0], reg.center[1]],
        priority: hasActiveFaction ? 96 : 62,
        fontSize: hasActiveFaction ? 14.5 : 13,
        style: hasActiveFaction ? 'realm' : 'region',
        color: theme.isDark
          ? theme.typography.realmColor
          : hasActiveFaction
            ? theme.typography.realmColor
            : theme.typography.regionColor,
        uppercase: false,
      });
    }
  }

  // 2. Visible active pins (respecting 3-tier LOD + deduplicating nearby place labels)
  const activePinPlaceIds = new Set<string>();
  const activePinCoords: Array<[number, number]> = [];
  if (layerVisibility.pins) {
    for (let i = 0; i < evaluated.pins.length; i += 1) {
      const pin = evaluated.pins[i];
      if (!pin.coord || !pin.title.trim()) continue;
      const isBoosted =
        boostedIds.has(pin.pinId) ||
        (pin.entityId !== undefined && boostedIds.has(pin.entityId));
      if (!isRuntimePinVisibleAtLod(pin, lodTier, isBoosted)) continue;

      if (pin.placeId !== undefined) {
        activePinPlaceIds.add(pin.placeId);
      }
      activePinCoords.push(pin.coord);

      const importance = clamp(Math.round(pin.importance || 1), 1, 5);
      candidates.push({
        id: `rt_pin_${pin.pinId}`,
        entityId: pin.pinId,
        layer: 'annotations',
        text: pin.title,
        position: [pin.coord[0], pin.coord[1]],
        priority: 76 + importance * 3,
        fontSize: 11.5,
        style: 'annotation',
        color: theme.isDark ? '#f8fafc' : '#1f160c',
      });
    }
  }

  // 3. Visible places (suppressed on city street-layout maps)
  if (layerVisibility.places && !suppressOverworldLabels) {
    const hasCapitals = places.some((p) => (p.kind ?? '').toLowerCase() === 'capital');
    for (let i = 0; i < places.length; i += 1) {
      const p = places[i];
      if (!p.name.trim()) continue;
      const isBoosted = boostedIds.has(p.placeId);
      if (!isRuntimePlaceVisibleAtLod(p, lodTier, hasCapitals, isBoosted)) continue;

      const coveredByPin =
        layerVisibility.pins &&
        (activePinPlaceIds.has(p.placeId) ||
          activePinCoords.some((pc) => dist(p.coord, pc) < 12));
      if (coveredByPin) continue;

      const kind = normalizeRuntimeSettlementKind(p.kind);
      const isCap = kind === 'capital';
      const isCity =
        kind === 'city' || kind === 'fortress' || kind === 'port' || kind === 'airport';
      candidates.push({
        id: `rt_plc_${p.placeId}`,
        entityId: p.placeId,
        layer: 'settlements',
        text: p.name,
        position: [p.coord[0], p.coord[1]],
        priority: isCap ? 88 : isCity ? 72 : 48,
        fontSize: isCap ? 13 : isCity ? 11.5 : 10.5,
        style: isCap ? 'capital' : isCity ? 'city' : 'town',
        color: theme.typography.settlementColor,
      });
    }
  }

  if (candidates.length === 0) return;

  // Reuse Studio's exact CJK/Latin text width model + 4-quadrant (`bottom -> top -> right -> left`) avoidance
  const positioned: PositionedLabel[] = layoutVisibleLabels(
    candidates,
    viewport.scale,
    140,
    {
      visibleWorldBounds: visible,
      boostedEntityIds: boostedIds,
      disableZoomFiltering: true, // Runtime already applied exact 3-tier LOD above
      themeId: theme.id,
      enableFourQuadrant: true,
    },
  );

  ctx.save();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.lineJoin = 'round';

  for (let i = 0; i < positioned.length; i += 1) {
    const lbl = positioned[i];
    const worldFontPx = lbl.computedFontSize / safeScale;
    const weight =
      lbl.style === 'realm' || lbl.style === 'capital'
        ? '700'
        : lbl.style === 'city' || lbl.style === 'annotation'
          ? '600'
          : '500';
    const family = resolveLabelFontFamily(lbl, theme);
    const spacing = getLabelLetterSpacing(lbl, theme.id) / safeScale;
    const [x, y] = lbl.anchorPosition;

    ctx.font = `${weight} ${worldFontPx}px ${family}`;
    ctx.globalAlpha = lbl.style === 'realm' ? 0.9 : 0.96;
    ctx.strokeStyle = theme.typography.haloColor;
    ctx.lineWidth = (theme.typography.haloWidth * 0.95) / safeScale;
    ctx.fillStyle = lbl.color ?? theme.typography.settlementColor;

    const paintTracking = (mode: 'stroke' | 'fill'): void => {
      if (spacing <= 0.2 || lbl.text.length <= 1 || lbl.style !== 'realm') {
        if (mode === 'stroke') ctx.strokeText(lbl.text, x, y);
        else ctx.fillText(lbl.text, x, y);
        return;
      }
      const chars = Array.from(lbl.text);
      const widths = chars.map((ch) => ctx.measureText(ch).width);
      const totalW =
        widths.reduce((acc, w) => acc + w, 0) + spacing * (chars.length - 1);
      let cursor = x - totalW * 0.5;
      ctx.textAlign = 'left';
      for (let k = 0; k < chars.length; k += 1) {
        if (mode === 'stroke') ctx.strokeText(chars[k], cursor, y);
        else ctx.fillText(chars[k], cursor, y);
        cursor += widths[k] + spacing;
      }
      ctx.textAlign = 'center';
    };

    paintTracking('stroke');
    paintTracking('fill');
  }

  ctx.restore();
}

/* -------------------------------------------------------------------------- */
/* 9. Stateful 60 FPS Runtime Map Renderer                                    */
/* -------------------------------------------------------------------------- */

interface RuntimeDetailCache {
  canvas: HTMLCanvasElement;
  key: string;
  worldBounds: BBox;
  pixelScale: number;
}

interface RuntimeBackdropCacheEntry {
  status: 'loading' | 'ready' | 'error';
  image: HTMLImageElement | null;
}

export class RuntimeMapRenderer {
  private baseCacheCanvas: HTMLCanvasElement | null = null;
  private baseCacheKey = '';
  private baseCacheBuildCount = 0;
  private detailBaseCache: RuntimeDetailCache | null = null;
  private frameCount = 0;
  private worldGeomCache = new WeakMap<BaseMapDocument, CachedWorldGeometry>();
  private reliefStampCache = new WeakMap<RenderScene, ReturnType<typeof buildReliefStampLayout>>();
  private grainTiles = new Map<string, HTMLCanvasElement | null>();
  private backdropImageCache = new Map<string, RuntimeBackdropCacheEntry>();
  private onBackdropLoaded: (() => void) | null = null;

  public setOnBackdropLoaded(cb: (() => void) | null): void {
    this.onBackdropLoaded = cb;
  }

  private resolveRuntimeBackdropImage(
    url: string | undefined,
    allowRemoteBackdrop = false,
  ): HTMLImageElement | null {
    if (
      !url ||
      !isSafeRuntimeBackdropUrl(url, allowRemoteBackdrop) ||
      typeof Image === 'undefined'
    ) {
      return null;
    }
    const existing = this.backdropImageCache.get(url);
    if (existing) {
      return existing.status === 'ready' ? existing.image : null;
    }

    const entry: RuntimeBackdropCacheEntry = { status: 'loading', image: null };
    this.backdropImageCache.set(url, entry);

    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.decoding = 'async';
    img.onload = () => {
      entry.status = 'ready';
      entry.image = img;
      // Bust Layer 0 cache cleanly once the backdrop image finishes decoding
      this.baseCacheKey = '';
      this.detailBaseCache = null;
      this.onBackdropLoaded?.();
    };
    img.onerror = () => {
      entry.status = 'error';
      entry.image = null;
    };
    img.src = url;
    if (img.complete && img.naturalWidth > 0) {
      entry.status = 'ready';
      entry.image = img;
      return img;
    }
    return null;
  }

  private toBackdropConfig(slot: RuntimeBackdropImageSlot): BackdropImageConfig {
    return {
      assetId: slot.hash ?? 'runtime-backdrop',
      hash: slot.hash ?? 'runtime-backdrop',
      mimeType: 'image/webp',
      width: slot.width,
      height: slot.height,
      byteSize: 0,
      opacity: slot.opacity ?? 1,
      brightness: slot.brightness ?? 1,
      bounds: slot.bounds,
      previewUrl: slot.url,
    };
  }

  public getStats(): RuntimeRendererStats {
    return {
      baseCacheBuildCount: this.baseCacheBuildCount,
      frameCount: this.frameCount,
      lastBaseCacheKey: this.baseCacheKey,
    };
  }

  public getWorldGeometry(baseMap: BaseMapDocument): CachedWorldGeometry {
    const existing = this.worldGeomCache.get(baseMap);
    if (existing) return existing;

    const renderScene = isWmsBaseMapGeometry(baseMap.geometry)
      ? buildRenderScene(baseMap.geometry.document)
      : null;
    const regionPolygons = extractOrSynthesizeRegionPolygons(baseMap);
    const regionBBoxes = new Map<string, [number, number, number, number]>();
    for (const rid of Object.keys(regionPolygons)) {
      const bbox = computeMultiPolygonBBox(regionPolygons[rid].polygons);
      if (bbox) regionBBoxes.set(rid, bbox);
    }

    const entry: CachedWorldGeometry = {
      baseMap,
      renderScene,
      regionPolygons,
      regionBBoxes,
    };
    this.worldGeomCache.set(baseMap, entry);
    return entry;
  }

  private getGrainTile(theme: ThemeTokens): HTMLCanvasElement | null {
    const key = theme.isDark ? 'dark' : 'light';
    if (!this.grainTiles.has(key)) {
      this.grainTiles.set(key, createProceduralGrainTile(theme.isDark));
    }
    return this.grainTiles.get(key) ?? null;
  }

  private buildStaticLayerVis(
    mask: WorldMapLayerMask,
    overrides?: RuntimeRenderOptions['staticLayerOverrides'],
  ): LayerVisibility {
    return {
      ...createRuntimeDefaultLayerVisibility(),
      terrain: mask.terrain,
      biomes: mask.terrain,
      water: mask.terrain,
      realms: false, // Dynamic Layer 2 handles all temporal faction borders!
      provinces: mask.territories,
      routes: false, // Dynamic Layer 3 handles all temporal routes!
      settlements: false,
      labels: false,
      annotations: false,
      grid: mask.grid,
      decorations: false,
      ...(overrides?.contours !== undefined ? { contours: overrides.contours } : {}),
      ...(overrides?.hypsometric !== undefined ? { hypsometric: overrides.hypsometric } : {}),
      ...(overrides?.reliefStamps !== undefined ? { reliefStamps: overrides.reliefStamps } : {}),
      ...(overrides?.vegetation !== undefined ? { vegetation: overrides.vegetation } : {}),
      ...(overrides?.farmland !== undefined ? { farmland: overrides.farmland } : {}),
    };
  }

  public hasStreetLayout(baseMap: BaseMapDocument | null | undefined): boolean {
    if (!baseMap) return false;
    return Boolean(this.getWorldGeometry(baseMap).renderScene?.streetLayout);
  }

  public hasInteriorPlan(baseMap: BaseMapDocument | null | undefined): boolean {
    if (!baseMap) return false;
    return Boolean(this.getWorldGeometry(baseMap).renderScene?.streetLayout?.interiorPlan);
  }

  /**
   * Builds or reuses the Layer 0 static base-map offscreen canvas.
   * Keyed STRICTLY on static base-map identity + theme preset + static base layer flags + cache scale.
   * NEVER invalidated by `tick`, `territories`, `terrainMutations`, `routes`, or `pins`!
   */
  private ensureLayer0Cache(
    baseMap: BaseMapDocument,
    worldGeom: CachedWorldGeometry,
    themeMode: RuntimeThemeMode,
    theme: ThemeTokens,
    mask: WorldMapLayerMask,
    dpr: number,
    slots: RuntimeIncrementalGeometrySlots,
    loadedBackdrop: HTMLImageElement | null,
    viewportScale = 1,
    zLayerMode: 'surface' | 'bathymetry' = 'surface',
    staticOverrides?: RuntimeRenderOptions['staticLayerOverrides'],
  ): HTMLCanvasElement | null {
    if (typeof document === 'undefined') return null;

    const w = Math.max(1, baseMap.bounds.width);
    const h = Math.max(1, baseMap.bounds.height);
    const maxScaleX = MAX_CACHE_DIMENSION / w;
    const maxScaleY = MAX_CACHE_DIMENSION / h;
    const cacheScale = clamp(Math.max(dpr, 1.5), 1, Math.min(2, maxScaleX, maxScaleY));
    const bucket = Math.round(cacheScale * 4) / 4;

    const staticMaskBits = (mask.terrain ? 1 : 0) | (mask.grid ? 2 : 0) | (mask.territories ? 4 : 0);
    const overrideBits =
      (staticOverrides?.contours === false ? 0 : 1) |
      (staticOverrides?.hypsometric === false ? 0 : 2) |
      (staticOverrides?.reliefStamps === false ? 0 : 4) |
      (staticOverrides?.vegetation === false ? 0 : 8) |
      (staticOverrides?.farmland === false ? 0 : 16);
    const geomRev = worldGeom.renderScene
      ? `wms:${worldGeom.renderScene.geographyRevision ?? worldGeom.renderScene.revision}`
      : 'synth';
    const hasStreet = Boolean(worldGeom.renderScene?.streetLayout);
    const streetLodBucket = hasStreet ? Math.max(0.5, Math.round(viewportScale * 1.25) / 1.25) : 0;
    const backdropKey =
      loadedBackdrop && slots.backdropImage
        ? `${slots.backdropImage.hash ?? slots.backdropImage.url ?? 'img'}:${slots.backdropImage.opacity ?? 1}:${slots.backdropImage.brightness ?? 1}`
        : 'none';
    const bathyKey = slots.bathymetry?.enabled ? 'b1' : 'b0';
    const key = `${baseMap.mapId}|${baseMap.worldKey ?? 'main'}|${w}x${h}|${geomRev}|${themeMode}:${theme.id}|${staticMaskBits}:${overrideBits}|${bucket}|${backdropKey}|${bathyKey}|${zLayerMode}|${streetLodBucket}`;

    if (this.baseCacheCanvas && this.baseCacheKey === key) {
      return this.baseCacheCanvas;
    }

    const canvas = this.baseCacheCanvas ?? document.createElement('canvas');
    const targetW = Math.max(1, Math.round(w * bucket));
    const targetH = Math.max(1, Math.round(h * bucket));
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;

    ctx.setTransform(bucket, 0, 0, bucket, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const isBackdropTracing =
      theme.id === 'tracing-overlay' && Boolean(loadedBackdrop && slots.backdropImage);

    if (isBackdropTracing && loadedBackdrop && slots.backdropImage) {
      ctx.fillStyle = theme.ui.surface;
      ctx.fillRect(0, 0, w, h);
      drawBackdropToContext(
        ctx,
        w,
        h,
        {
          config: this.toBackdropConfig(slots.backdropImage),
          overviewImage: loadedBackdrop,
        },
        { tx: 0, ty: 0, scale: 1, viewportWidth: w, viewportHeight: h },
        bucket,
      );
    } else {
      if (worldGeom.renderScene) {
        renderGeographyBaseToContext(
          ctx,
          worldGeom.renderScene,
          theme,
          this.buildStaticLayerVis(mask, staticOverrides),
          'theme',
          this.getGrainTile(theme),
          undefined,
          zLayerMode,
          undefined,
          false,
          viewportScale,
        );
      } else {
        renderSyntheticBaseMapToContext(
          ctx,
          baseMap,
          worldGeom.regionPolygons,
          theme,
          mask,
          this.getGrainTile(theme),
          zLayerMode,
        );
      }

      if (loadedBackdrop && slots.backdropImage) {
        drawBackdropToContext(
          ctx,
          w,
          h,
          {
            config: this.toBackdropConfig(slots.backdropImage),
            overviewImage: loadedBackdrop,
          },
          { tx: 0, ty: 0, scale: 1, viewportWidth: w, viewportHeight: h },
          bucket,
        );
      }
    }

    this.baseCacheCanvas = canvas;
    this.baseCacheKey = key;
    this.baseCacheBuildCount += 1;
    return canvas;
  }

  /**
   * High-zoom detail viewport cache (`scale > 2.0`): renders visible bounds + 15% margin
   * at true `scale * dpr` resolution so continents, biomes, hillshade, and contours stay
   * sharp as native vectors at 3x–6x magnification without busting on `setTimeCursor`.
   */
  private ensureHighZoomLayer0Cache(
    baseMap: BaseMapDocument,
    worldGeom: CachedWorldGeometry,
    themeMode: RuntimeThemeMode,
    theme: ThemeTokens,
    mask: WorldMapLayerMask,
    viewport: ViewportTransform,
    dpr: number,
    slots: RuntimeIncrementalGeometrySlots,
    loadedBackdrop: HTMLImageElement | null,
    zLayerMode: 'surface' | 'bathymetry' = 'surface',
    staticOverrides?: RuntimeRenderOptions['staticLayerOverrides'],
  ): RuntimeDetailCache | null {
    if (typeof document === 'undefined') return null;

    const visible = getVisibleWorldBounds(viewport);
    const staticMaskBits = (mask.terrain ? 1 : 0) | (mask.grid ? 2 : 0) | (mask.territories ? 4 : 0);
    const overrideBits =
      (staticOverrides?.contours === false ? 0 : 1) |
      (staticOverrides?.hypsometric === false ? 0 : 2) |
      (staticOverrides?.reliefStamps === false ? 0 : 4) |
      (staticOverrides?.vegetation === false ? 0 : 8) |
      (staticOverrides?.farmland === false ? 0 : 16);
    const geomRev = worldGeom.renderScene
      ? `wms:${worldGeom.renderScene.geographyRevision ?? worldGeom.renderScene.revision}`
      : 'synth';
    const hasStreet = Boolean(worldGeom.renderScene?.streetLayout);
    const streetLodBucket = hasStreet ? Math.max(0.5, Math.round(viewport.scale * 1.25) / 1.25) : 0;
    const backdropKey =
      loadedBackdrop && slots.backdropImage
        ? `${slots.backdropImage.hash ?? slots.backdropImage.url ?? 'img'}:${slots.backdropImage.opacity ?? 1}:${slots.backdropImage.brightness ?? 1}`
        : 'none';
    const bathyKey = slots.bathymetry?.enabled ? 'b1' : 'b0';
    const baseKey = `rt_det:${baseMap.mapId}|${baseMap.worldKey ?? 'main'}|${geomRev}|${themeMode}:${theme.id}|${staticMaskBits}:${overrideBits}|${backdropKey}|${bathyKey}|${zLayerMode}|${streetLodBucket}`;
    const desiredPixelScale = viewport.scale * dpr;

    if (this.detailBaseCache && this.detailBaseCache.key === baseKey) {
      const b = this.detailBaseCache.worldBounds;
      const ratio = desiredPixelScale / Math.max(0.1, this.detailBaseCache.pixelScale);
      const covers =
        visible[0] >= b[0] &&
        visible[1] >= b[1] &&
        visible[2] <= b[2] &&
        visible[3] <= b[3];
      if (covers && ratio >= 0.85 && ratio <= 1.18) {
        return this.detailBaseCache;
      }
    }

    const visW = Math.max(1, visible[2] - visible[0]);
    const visH = Math.max(1, visible[3] - visible[1]);
    const marginX = visW * DETAIL_VIEWPORT_MARGIN_RATIO;
    const marginY = visH * DETAIL_VIEWPORT_MARGIN_RATIO;
    const tileMinX = visible[0] - marginX;
    const tileMinY = visible[1] - marginY;
    const tileMaxX = visible[2] + marginX;
    const tileMaxY = visible[3] + marginY;
    const tileWorldW = Math.max(1, tileMaxX - tileMinX);
    const tileWorldH = Math.max(1, tileMaxY - tileMinY);

    const maxScaleForCap = Math.min(
      MAX_DETAIL_CACHE_DIMENSION / tileWorldW,
      MAX_DETAIL_CACHE_DIMENSION / tileWorldH,
    );
    const effectiveScale = Math.max(1, Math.min(desiredPixelScale, maxScaleForCap));
    const backingW = Math.max(1, Math.round(tileWorldW * effectiveScale));
    const backingH = Math.max(1, Math.round(tileWorldH * effectiveScale));

    const canvas = this.detailBaseCache?.canvas ?? document.createElement('canvas');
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
    const isBackdropTracing =
      theme.id === 'tracing-overlay' && Boolean(loadedBackdrop && slots.backdropImage);

    if (isBackdropTracing && loadedBackdrop && slots.backdropImage) {
      ctx.fillStyle = theme.ui.surface;
      ctx.fillRect(tileMinX, tileMinY, tileWorldW, tileWorldH);
      drawBackdropToContext(
        ctx,
        baseMap.bounds.width,
        baseMap.bounds.height,
        {
          config: this.toBackdropConfig(slots.backdropImage),
          overviewImage: loadedBackdrop,
        },
        viewport,
        dpr,
      );
    } else {
      if (worldGeom.renderScene) {
        renderGeographyBaseToContext(
          ctx,
          worldGeom.renderScene,
          theme,
          this.buildStaticLayerVis(mask, staticOverrides),
          'theme',
          this.getGrainTile(theme),
          tileBounds,
          zLayerMode,
          undefined,
          false,
          viewport.scale,
        );
      } else {
        renderSyntheticBaseMapToContext(
          ctx,
          baseMap,
          worldGeom.regionPolygons,
          theme,
          mask,
          this.getGrainTile(theme),
          zLayerMode,
        );
      }
      if (loadedBackdrop && slots.backdropImage) {
        drawBackdropToContext(
          ctx,
          baseMap.bounds.width,
          baseMap.bounds.height,
          {
            config: this.toBackdropConfig(slots.backdropImage),
            overviewImage: loadedBackdrop,
          },
          viewport,
          dpr,
        );
      }
    }

    const entry: RuntimeDetailCache = {
      canvas,
      key: baseKey,
      worldBounds: tileBounds,
      pixelScale: effectiveScale,
    };
    this.detailBaseCache = entry;
    return entry;
  }

  /**
   * Precision hit-testing in logical world space.
   * Priority strictly obeys: pin > place > route > region.
   * Operates exclusively on the spoiler-filtered `EvaluatedWorldState`.
   */
  public hitTest(
    worldPoint: [number, number],
    evaluated: EvaluatedWorldState,
    viewportScale: number,
    layerVisibility: WorldMapLayerMask,
    bindings?: MapBindingTable,
  ): RuntimeHitResult | null {
    const safeScale = Math.max(0.25, viewportScale);
    const scaleComp = clamp(1 / Math.pow(safeScale, 0.35), 0.55, 1.35);

    // 1. Pins (highest priority)
    if (layerVisibility.pins) {
      let bestPin: ResolvedActivityPin | null = null;
      let bestDist = Infinity;
      for (let i = 0; i < evaluated.pins.length; i += 1) {
        const pin = evaluated.pins[i];
        if (!pin.coord) continue;
        const importance = clamp(Math.round(pin.importance || 1), 1, 5);
        const hitRadius = Math.max(14 / safeScale, (10 + importance * 1.8) * scaleComp);
        const d = dist(worldPoint, pin.coord);
        if (d <= hitRadius && d < bestDist) {
          bestDist = d;
          bestPin = pin;
        }
      }
      if (bestPin && bestPin.coord) {
        return { kind: 'pin', pin: bestPin, coord: [bestPin.coord[0], bestPin.coord[1]] };
      }
    }

    // 2. Places
    if (layerVisibility.places) {
      const places = collectResolvedPlaces(evaluated, bindings);
      let bestPlace: RuntimePlacePoint | null = null;
      let bestDist = Infinity;
      const hitRadius = Math.max(12 / safeScale, 10 * scaleComp);
      for (let i = 0; i < places.length; i += 1) {
        const place = places[i];
        const d = dist(worldPoint, place.coord);
        if (d <= hitRadius && d < bestDist) {
          bestDist = d;
          bestPlace = place;
        }
      }
      if (bestPlace) {
        return { kind: 'place', place: bestPlace, coord: [bestPlace.coord[0], bestPlace.coord[1]] };
      }
    }

    // 3. Routes
    if (layerVisibility.routes) {
      let bestRoute: ResolvedRoute | null = null;
      let bestDist = Infinity;
      const hitThreshold = Math.max(9 / safeScale, 8 * scaleComp);
      for (let i = 0; i < evaluated.routes.length; i += 1) {
        const route = evaluated.routes[i];
        if (route.polyline.length < 2) continue;
        const testPts =
          route.kind === 'air_lane' ? liftAirLaneCurve(route.polyline) : route.polyline;
        const d = distanceToPolyline(worldPoint, testPts);
        if (d <= hitThreshold && d < bestDist) {
          bestDist = d;
          bestRoute = route;
        }
      }
      if (bestRoute) {
        return { kind: 'route', route: bestRoute, coord: [worldPoint[0], worldPoint[1]] };
      }
    }

    // 4. Regions
    if (evaluated.baseMap) {
      const worldGeom = this.getWorldGeometry(evaluated.baseMap);
      for (let i = 0; i < evaluated.baseMap.regions.length; i += 1) {
        const reg = evaluated.baseMap.regions[i];
        const geom = worldGeom.regionPolygons[reg.regionId];
        if (!geom || geom.polygons.length === 0) continue;
        const bbox = worldGeom.regionBBoxes.get(reg.regionId);
        if (
          bbox &&
          (worldPoint[0] < bbox[0] ||
            worldPoint[0] > bbox[2] ||
            worldPoint[1] < bbox[1] ||
            worldPoint[1] > bbox[3])
        ) {
          continue;
        }
        for (let p = 0; p < geom.polygons.length; p += 1) {
          if (pointInPolygonWithHoles(worldPoint, geom.polygons[p])) {
            return {
              kind: 'region',
              regionId: reg.regionId,
              regionName: reg.name,
              territory: evaluated.territoryByRegionId[reg.regionId],
              coord: [worldPoint[0], worldPoint[1]],
            };
          }
        }
      }
    }

    return null;
  }

  /**
   * Computes world-space bounding box for a region or faction (used by `focusTarget`).
   */
  public computeRegionBounds(
    baseMap: BaseMapDocument,
    regionIds: readonly string[],
  ): [number, number, number, number] | null {
    const worldGeom = this.getWorldGeometry(baseMap);
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let i = 0; i < regionIds.length; i += 1) {
      const bbox = worldGeom.regionBBoxes.get(regionIds[i]);
      if (bbox) {
        if (bbox[0] < minX) minX = bbox[0];
        if (bbox[1] < minY) minY = bbox[1];
        if (bbox[2] > maxX) maxX = bbox[2];
        if (bbox[3] > maxY) maxY = bbox[3];
      } else {
        const reg = baseMap.regions.find((r) => r.regionId === regionIds[i]);
        if (reg) {
          if (reg.center[0] - 80 < minX) minX = reg.center[0] - 80;
          if (reg.center[1] - 80 < minY) minY = reg.center[1] - 80;
          if (reg.center[0] + 80 > maxX) maxX = reg.center[0] + 80;
          if (reg.center[1] + 80 > maxY) maxY = reg.center[1] + 80;
        }
      }
    }
    return Number.isFinite(minX) ? [minX, minY, maxX, maxY] : null;
  }

  /**
   * Renders a full 60 FPS frame onto the foreground Canvas 2D surface with 3-tier Zoom LOD,
   * optional `stylePreset` resolution, shared Studio primitives, and high-zoom anti-blur crispness.
   */
  public render(canvas: HTMLCanvasElement, options: RuntimeRenderOptions): void {
    const {
      evaluated,
      viewport,
      themeMode,
      stylePreset,
      layerVisibility,
      bindings,
      staticLayerOverrides,
    } = options;
    const staticLayerVis = this.buildStaticLayerVis(layerVisibility, staticLayerOverrides);
    const baseMap = evaluated.baseMap;
    const theme = resolveRuntimeThemeTokens(themeMode, stylePreset, baseMap);
    const dpr = clamp(
      options.devicePixelRatio ?? (typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1),
      1,
      3,
    );

    const vw = Math.max(1, Math.round(viewport.viewportWidth));
    const vh = Math.max(1, Math.round(viewport.viewportHeight));
    const backingW = Math.round(vw * dpr);
    const backingH = Math.round(vh * dpr);
    if (canvas.width !== backingW || canvas.height !== backingH) {
      canvas.width = backingW;
      canvas.height = backingH;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    this.frameCount += 1;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, vw, vh);

    const allowRemote = options.allowRemoteBackdrop === true;
    const zLayerMode: 'surface' | 'bathymetry' =
      options.activeZLayerId === 'bathymetry' ? 'bathymetry' : 'surface';
    const slots = baseMap
      ? extractRuntimeGeometrySlots(baseMap.geometry, allowRemote)
      : {};
    const loadedBackdrop = this.resolveRuntimeBackdropImage(
      slots.backdropImage?.url,
      allowRemote,
    );
    const isBackdropTracing =
      theme.id === 'tracing-overlay' && Boolean(loadedBackdrop && slots.backdropImage);

    const worldGeom = baseMap ? this.getWorldGeometry(baseMap) : null;
    const activeStreetLayout = worldGeom?.renderScene?.streetLayout;

    // Seamless outer backdrop (matches synthetic abyssal ocean, street ground, or deep ocean with ZERO box seam!)
    const synthOceanBg =
      zLayerMode === 'bathymetry'
        ? '#061525'
        : resolveSyntheticOceanPalette(theme).abyss;
    ctx.fillStyle = isBackdropTracing
      ? theme.ui.surface
      : activeStreetLayout
        ? getStreetLayoutPalette(theme, activeStreetLayout).ground
        : worldGeom && !worldGeom.renderScene
          ? synthOceanBg
          : zLayerMode === 'bathymetry'
            ? '#061525'
            : theme.ocean.deep;
    ctx.fillRect(0, 0, vw, vh);

    if (!baseMap || !worldGeom) return;
    const lodTier = getZoomLodTier(viewport.scale);
    const isHighZoom = viewport.scale > ZOOM_LOD_THRESHOLDS.regionMax;
    const scaleComp = computeRouteScaleComp(viewport.scale);
    const visibleBounds = getVisibleWorldBounds(viewport);
    const highlightedSet = options.highlightedEntityIds ?? new Set<string>();
    const nowMs = options.nowMs ?? 0;

    const selectedRegionId =
      options.selectedHit?.kind === 'region' ? options.selectedHit.regionId : null;
    const hoveredRegionId =
      options.hoveredHit?.kind === 'region' ? options.hoveredHit.regionId : null;
    const selectedRouteId =
      options.selectedHit?.kind === 'route' ? options.selectedHit.route.routeId : null;
    const hoveredRouteId =
      options.hoveredHit?.kind === 'route' ? options.hoveredHit.route.routeId : null;
    const selectedPlaceId =
      options.selectedHit?.kind === 'place' ? options.selectedHit.place.placeId : null;
    const hoveredPlaceId =
      options.hoveredHit?.kind === 'place' ? options.hoveredHit.place.placeId : null;
    const selectedPinId =
      options.selectedHit?.kind === 'pin' ? options.selectedHit.pin.pinId : null;
    const hoveredPinId =
      options.hoveredHit?.kind === 'pin' ? options.hoveredHit.pin.pinId : null;

    ctx.save();
    ctx.translate(viewport.tx, viewport.ty);
    ctx.scale(viewport.scale, viewport.scale);

    // Layer 0: Fast `drawImage` blit from offscreen base-map cache (or high-zoom detail tile when `scale > 2.0`)
    if (isHighZoom) {
      const detail = this.ensureHighZoomLayer0Cache(
        baseMap,
        worldGeom,
        themeMode,
        theme,
        layerVisibility,
        viewport,
        dpr,
        slots,
        loadedBackdrop,
        zLayerMode,
        staticLayerOverrides,
      );
      if (detail) {
        const [minX, minY, maxX, maxY] = detail.worldBounds;
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(detail.canvas, minX, minY, maxX - minX, maxY - minY);
      } else if (isBackdropTracing && loadedBackdrop && slots.backdropImage) {
        drawBackdropToContext(
          ctx,
          baseMap.bounds.width,
          baseMap.bounds.height,
          {
            config: this.toBackdropConfig(slots.backdropImage),
            overviewImage: loadedBackdrop,
          },
          viewport,
          dpr,
        );
      } else if (worldGeom.renderScene) {
        renderGeographyBaseToContext(
          ctx,
          worldGeom.renderScene,
          theme,
          staticLayerVis,
          'theme',
          null,
          visibleBounds,
          zLayerMode,
          undefined,
          false,
          viewport.scale,
        );
      } else {
        renderSyntheticBaseMapToContext(
          ctx,
          baseMap,
          worldGeom.regionPolygons,
          theme,
          layerVisibility,
          null,
          zLayerMode,
        );
      }
    } else {
      const cachedBase = this.ensureLayer0Cache(
        baseMap,
        worldGeom,
        themeMode,
        theme,
        layerVisibility,
        dpr,
        slots,
        loadedBackdrop,
        viewport.scale,
        zLayerMode,
        staticLayerOverrides,
      );
      if (cachedBase) {
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(cachedBase, 0, 0, baseMap.bounds.width, baseMap.bounds.height);
      } else if (isBackdropTracing && loadedBackdrop && slots.backdropImage) {
        drawBackdropToContext(
          ctx,
          baseMap.bounds.width,
          baseMap.bounds.height,
          {
            config: this.toBackdropConfig(slots.backdropImage),
            overviewImage: loadedBackdrop,
          },
          viewport,
          dpr,
        );
      } else if (worldGeom.renderScene) {
        renderGeographyBaseToContext(
          ctx,
          worldGeom.renderScene,
          theme,
          staticLayerVis,
          'theme',
          null,
          undefined,
          zLayerMode,
          undefined,
          false,
          viewport.scale,
        );
      } else {
        renderSyntheticBaseMapToContext(
          ctx,
          baseMap,
          worldGeom.regionPolygons,
          theme,
          layerVisibility,
          null,
          zLayerMode,
        );
      }
    }

    // Layer 2 (Pass 1): Political territory fills (recessed/hidden in seabed bathymetry mode)
    if (layerVisibility.territories && zLayerMode !== 'bathymetry') {
      drawTerritoriesLayer(
        ctx,
        evaluated,
        worldGeom,
        theme,
        highlightedSet,
        selectedRegionId,
        hoveredRegionId,
        scaleComp,
        'fills',
        lodTier,
      );
    }

    // Crisp vector water (lakes + rivers), dark coastal micro-glow, coastlines & copperplate relief stamps (XMOD-05)
    // Skips procedural coastlines & relief stamps in tracing-overlay artwork mode or structured street-layout mode
    const hasStreetLayout = Boolean(worldGeom.renderScene?.streetLayout);
    if (worldGeom.renderScene && layerVisibility.terrain) {
      renderWaterAndCoastlinesToContext(
        ctx,
        worldGeom.renderScene,
        theme,
        staticLayerVis,
        isHighZoom ? scaleComp : 1,
        { drawCoastlines: !isBackdropTracing && !hasStreetLayout },
      );
      if (
        zLayerMode === 'surface' &&
        shouldRenderReliefStamps(staticLayerVis, {
          hasStreetLayout,
          hasBackdrop: isBackdropTracing,
          themeId: theme.id,
        })
      ) {
        let cachedRelief = this.reliefStampCache.get(worldGeom.renderScene);
        if (!cachedRelief) {
          cachedRelief = buildReliefStampLayout(worldGeom.renderScene);
          this.reliefStampCache.set(worldGeom.renderScene, cachedRelief);
        }
        drawReliefStampsCanvas(
          ctx,
          cachedRelief,
          theme,
          {
            visibleWorldBounds: visibleBounds,
            viewportScale: viewport.scale,
            includeVegetation: staticLayerVis.vegetation !== false,
          },
        );
      }
    }

    // Layer 1: Active terrain mutations (all 11 ops)
    if (layerVisibility.terrainMutations && evaluated.activeTerrainMutations.length > 0) {
      for (let i = 0; i < evaluated.activeTerrainMutations.length; i += 1) {
        drawTerrainMutationOp(
          ctx,
          evaluated.activeTerrainMutations[i],
          worldGeom,
          theme,
          scaleComp,
        );
      }
    }

    // Layer 2 (Pass 2): Crisp political borders & highlighted faction perimeter glow (hidden in seabed bathymetry mode)
    if (layerVisibility.territories && zLayerMode !== 'bathymetry') {
      drawTerritoriesLayer(
        ctx,
        evaluated,
        worldGeom,
        theme,
        highlightedSet,
        selectedRegionId,
        hoveredRegionId,
        scaleComp,
        'borders',
        lodTier,
      );
    }

    // Layer 3: Routes & infrastructure (all 8 kinds, exact arc-length progress slicing, 3-tier LOD)
    if (layerVisibility.routes) {
      drawRoutesLayer(
        ctx,
        evaluated.routes,
        theme,
        highlightedSet,
        selectedRouteId,
        hoveredRouteId,
        scaleComp,
        lodTier,
      );
    }

    // Draft interactive route preview (when user is proposing a new railway/route)
    if (options.draftRoutePoints && options.draftRoutePoints.length >= 1) {
      ctx.save();
      ctx.strokeStyle = theme.routes.buildingColor;
      ctx.lineWidth = 2.4 * scaleComp;
      ctx.setLineDash([6 * scaleComp, 4 * scaleComp]);
      if (options.draftRoutePoints.length >= 2) {
        tracePolyline(ctx, options.draftRoutePoints);
        ctx.stroke();
      }
      ctx.setLineDash([]);
      for (const [dx, dy] of options.draftRoutePoints) {
        ctx.fillStyle = theme.routes.buildingColor;
        ctx.strokeStyle = theme.typography.haloColor;
        ctx.lineWidth = 1.6 * scaleComp;
        ctx.beginPath();
        ctx.arc(dx, dy, 4.8 * scaleComp, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      ctx.restore();
    }

    // Layer 4a: Base & bound places (suppressed on street-layout city maps so dots don't cover roofs)
    const resolvedPlaces = collectResolvedPlaces(evaluated, bindings);
    if (layerVisibility.places && !hasStreetLayout) {
      drawPlacesLayer(
        ctx,
        resolvedPlaces,
        theme,
        highlightedSet,
        selectedPlaceId,
        hoveredPlaceId,
        scaleComp,
        lodTier,
      );
    }

    // Layer 4b: Activity pins (3-tier LOD)
    if (layerVisibility.pins) {
      drawActivityPinsLayer(
        ctx,
        evaluated.pins,
        theme,
        highlightedSet,
        selectedPinId,
        hoveredPinId,
        scaleComp,
        nowMs,
        lodTier,
      );
    }

    // Focus target expanding beacon pulse
    if (options.focusPulse && nowMs < options.focusPulse.expiresAtMs) {
      const dur = Math.max(1, options.focusPulse.expiresAtMs - options.focusPulse.startedAtMs);
      const t = clamp((nowMs - options.focusPulse.startedAtMs) / dur, 0, 1);
      const [fx, fy] = options.focusPulse.coord;
      const ringR = (14 + t * 44) * scaleComp;
      ctx.save();
      ctx.strokeStyle = theme.overlays.selectionRing;
      ctx.lineWidth = (3.2 * (1 - t * 0.6)) * scaleComp;
      ctx.globalAlpha = 1 - t;
      ctx.beginPath();
      ctx.arc(fx, fy, ringR, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    // Italic major river labels along channels (`region` / `detail` tiers)
    if (
      worldGeom.renderScene &&
      worldGeom.renderScene.rivers.length > 0 &&
      layerVisibility.terrain &&
      layerVisibility.labels
    ) {
      drawRiverLabels(ctx, worldGeom.renderScene.rivers, theme, viewport.scale, {
        visibleWorldBounds: visibleBounds,
      });
    }

    // Child map four-edge external junction anchor signposts (if materialized child map)
    if (worldGeom.renderScene?.boundaryAnchors && worldGeom.renderScene.boundaryAnchors.length > 0) {
      drawBoundaryAnchors(
        ctx,
        worldGeom.renderScene.boundaryAnchors,
        baseMap.bounds.width,
        baseMap.bounds.height,
        theme,
        viewport.scale,
      );
    }

    // Cartographic labels (CJK/Latin width estimation + 4-quadrant avoidance + faction/region priority)
    if (layerVisibility.labels) {
      drawRuntimeLabels(
        ctx,
        evaluated,
        resolvedPlaces,
        theme,
        viewport,
        layerVisibility,
        lodTier,
        highlightedSet,
        options.selectedHit,
        hasStreetLayout,
      );
    }

    ctx.restore();

    // Screen-space decorations (vignette only on overworld so city ground never gets horizontal top/bottom tint seams)
    if (layerVisibility.decorations) {
      drawMapFrameAndVignette(ctx, vw, vh, theme, { vignette: !hasStreetLayout, frame: false });

      const safeLeft = Math.max(0, options.safeInsets?.left ?? 10);
      const safeRight = Math.max(0, options.safeInsets?.right ?? 10);
      const safeBottom = Math.max(0, options.safeInsets?.bottom ?? 58);

      const availW = Math.max(140, vw - safeLeft - safeRight);
      const compact = vw < 520;
      const compassR = compact ? 14 : 20;
      const leftMargin = safeLeft + (compact ? 10 : 16);
      const bottomEdge = vh - safeBottom;
      const compassCx = leftMargin + compassR * 1.3;
      const compassCy = bottomEdge - 12 - compassR * 1.3;

      drawCompassRose(ctx, compassCx, compassCy, compassR, theme);
      if (vw >= 340) {
        let scaleUnitsPerLogical = 2.5;
        let scaleUnits: MapScaleUnit = 'km';
        if (isWmsBaseMapGeometry(baseMap.geometry)) {
          const docScale = baseMap.geometry.document?.coordinateSystem?.scale;
          if (
            docScale &&
            Number.isFinite(docScale.unitsPerLogicalUnit) &&
            docScale.unitsPerLogicalUnit > 0
          ) {
            scaleUnitsPerLogical = docScale.unitsPerLogicalUnit;
            scaleUnits = docScale.units;
          }
        }
        const metrics = computeScaleBarMetrics(
          viewport.scale,
          scaleUnitsPerLogical,
          scaleUnits,
          Math.min(132, availW * 0.24),
        );
        drawScaleBar(ctx, compassCx + compassR * 1.4 + 12, bottomEdge - 22, metrics, theme);
      }
    }
  }

  /**
   * Releases all offscreen GPU/bitmap buffers to prevent memory leaks when unmounting.
   */
  public dispose(): void {
    if (this.baseCacheCanvas) {
      this.baseCacheCanvas.width = 0;
      this.baseCacheCanvas.height = 0;
      this.baseCacheCanvas = null;
    }
    this.baseCacheKey = '';
    if (this.detailBaseCache) {
      this.detailBaseCache.canvas.width = 0;
      this.detailBaseCache.canvas.height = 0;
      this.detailBaseCache = null;
    }
    for (const tile of this.grainTiles.values()) {
      if (tile) {
        tile.width = 0;
        tile.height = 0;
      }
    }
    this.grainTiles.clear();
    this.backdropImageCache.clear();
    this.onBackdropLoaded = null;
  }
}

export { pointInPolygon };
