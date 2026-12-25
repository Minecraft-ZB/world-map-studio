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

import type {
  EvaluatedWorldState,
  ResolvedActivityPin,
  ResolvedRoute,
  ResolvedTerrainMutation,
  ResolvedTerritoryControl,
} from '../bridge/evaluator';
import {
  extractOrSynthesizeRegionPolygons,
  isWmsBaseMapGeometry,
  type BaseMapDocument,
  type BaseMapPlace,
  type BaseMapRegionGeometry,
  type BridgeRouteKind,
  type MapActivityPinKind,
  type MapBindingTable,
  type TerrainMutationOp,
  type WmsRuntimeSceneSnapshot,
  type WorldMapLayerMask,
} from '../bridge/map-bridge-contract';
import {
  closeRing,
  dist,
  distanceToPolyline,
  pointInPolygon,
  pointInPolygonWithHoles,
} from '../engine/geometry';
import { drawBackdropToContext } from '../renderer/backdropRenderer';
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
import {
  drawBoundaryAnchors,
  drawCompassRose,
  drawMapFrameAndVignette,
  drawRiverLabels,
  drawScaleBar,
  drawSettlementIcon,
  selectContourElevationLabels,
} from '../renderer/drawSymbols';
import {
  getLabelLetterSpacing,
  layoutVisibleLabels,
  type PositionedLabel,
} from '../renderer/labels';
import {
  drawReliefStampsCanvas,
  shouldRenderReliefStamps,
} from '../renderer/reliefStamps';
import {
  computeScaleBarMetrics,
  getVisibleWorldBounds,
  getZoomLodTier,
  ZOOM_LOD_THRESHOLDS,
  type ZoomLodTier,
} from '../renderer/viewport';
import type {
  BackdropImageConfig,
  ImageTilePyramidMeta,
  ZLayer,
  ZLayerKind,
} from '../schema/atlas';
import type {
  BathymetryZone,
  RenderedLabel,
  RenderedProvince,
  StreetLayoutScene,
  ThemeTokens,
  ViewportTransform,
} from '../schema/engine-contract';
import {
  ALL_SETTLEMENT_KINDS,
  createDefaultLayerVisibility,
  type BBox,
  type LayerVisibility,
  type MapScaleUnit,
  type SettlementEntity,
  type SettlementKind,
  type ThemeId,
  type Vec2,
} from '../schema/types';
import { DARK_TACTICAL_THEME } from '../themes/darkTactical';
import { MODERN_ATLAS_THEME } from '../themes/modernAtlas';
import { PARCHMENT_FANTASY_THEME } from '../themes/parchmentFantasy';
import { TRACING_OVERLAY_THEME } from '../themes/tracingOverlay';
import {
  getRuntimeCityGroundColor,
  renderRuntimeCityLayout,
  resolveRuntimeCityLodTier,
} from './runtimeCityRenderer';

export interface CanvasSafeInsets {
  top?: number;
  right?: number;
  bottom?: number;
  left?: number;
}

const RUNTIME_THEMES: Record<ThemeId, ThemeTokens> = {
  'parchment-fantasy': PARCHMENT_FANTASY_THEME,
  'modern-atlas': MODERN_ATLAS_THEME,
  'dark-tactical': DARK_TACTICAL_THEME,
  'tracing-overlay': TRACING_OVERLAY_THEME,
};

function signedRingArea(ring: readonly Vec2[]): number {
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

function resolveRuntimeLabelFontFamily(
  label: PositionedLabel,
  theme: ThemeTokens,
): string {
  if (
    label.style === 'realm' ||
    label.style === 'province' ||
    label.style === 'region' ||
    label.style === 'water'
  ) {
    return theme.id === 'modern-atlas'
      ? theme.typography.sansFamily
      : theme.typography.serifFamily;
  }
  if (theme.id === 'parchment-fantasy') {
    return theme.typography.serifFamily;
  }
  return theme.typography.sansFamily;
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
  /** Optional active vertical Z-layer ID (`'surface'`, `'subterranean'`, `'bathymetry'`, `'sky'`, `'floor-*'`). */
  activeZLayerId?: string;
  /** Optional pre-decoded 512px backdrop tile bitmaps keyed by tile hash for 14K tile-pyramid rendering. */
  tileBitmaps?: ReadonlyMap<string, unknown>;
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
  runtimeScene: WmsRuntimeSceneSnapshot | null;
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
  tilePyramid?: ImageTilePyramidMeta;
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

const SAFE_BACKDROP_URL_REGEX =
  /^(?:data:image\/(?:png|jpe?g|webp|gif|avif);base64,[A-Za-z0-9+/=\s]+|blob:[^\s]+|https?:\/\/[^\s]+|\/(?!\/)[^\s]*|\.\.?\/[^\s]*)$/i;

/**
 * Validates that a runtime backdrop URL is a safe image source (blocks `javascript:`, `data:text/html`, etc.).
 */
export function isSafeRuntimeBackdropUrl(url: unknown): url is string {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed || trimmed.length > 25_000_000) return false;
  if (/^\s*(?:javascript|vbscript|data:text\/html)/i.test(trimmed)) return false;
  return SAFE_BACKDROP_URL_REGEX.test(trimmed);
}

/**
 * Safely reads optional incremental slots (`backdropImage`, `bathymetry`, `stylePreset`)
 * from `BaseMapDocument.geometry` without touching `src/bridge/**`.
 */
export function extractRuntimeGeometrySlots(geometry: unknown): RuntimeIncrementalGeometrySlots {
  if (!geometry || typeof geometry !== 'object' || Array.isArray(geometry)) {
    return {};
  }
  const rec = geometry as Record<string, unknown>;
  const slots: RuntimeIncrementalGeometrySlots = {};

  if (typeof rec.stylePreset === 'string' && rec.stylePreset in RUNTIME_THEMES) {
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
    const safeUrl = isSafeRuntimeBackdropUrl(imgRec.url) ? imgRec.url.trim() : undefined;
    const rawBounds = imgRec.bounds;
    const bounds: BBox | undefined =
      Array.isArray(rawBounds) &&
      rawBounds.length === 4 &&
      rawBounds.every((n) => typeof n === 'number' && Number.isFinite(n)) &&
      rawBounds[2] > rawBounds[0] &&
      rawBounds[3] > rawBounds[1]
        ? [rawBounds[0], rawBounds[1], rawBounds[2], rawBounds[3]]
        : undefined;
    const rawPyramid =
      imgRec.tilePyramid &&
      typeof imgRec.tilePyramid === 'object' &&
      !Array.isArray(imgRec.tilePyramid)
        ? (imgRec.tilePyramid as ImageTilePyramidMeta)
        : undefined;
    if (safeUrl || rawPyramid || (w > 0 && h > 0)) {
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
        tilePyramid: rawPyramid,
      };
    }
  } else if (isWmsBaseMapGeometry(geometry)) {
    // Fallback: inspect pre-baked runtimeScene.backdropImage OR embedded MapDocumentV1.view.backdrop
    const docBackdrop = geometry.runtimeScene?.backdropImage ?? geometry.document?.view?.backdrop;
    if (docBackdrop) {
      const asset = geometry.document.assets?.[docBackdrop.assetId];
      const candidateUrl = isSafeRuntimeBackdropUrl(docBackdrop.previewUrl)
        ? docBackdrop.previewUrl.trim()
        : isSafeRuntimeBackdropUrl(asset?.dataUrl)
          ? asset.dataUrl.trim()
          : undefined;
      const pyramid = docBackdrop.tilePyramid ?? asset?.tilePyramid;
      if (candidateUrl || (pyramid && pyramid.levels.length > 0)) {
        slots.backdropImage = {
          url: candidateUrl,
          hash: docBackdrop.hash,
          width: docBackdrop.width || 1600,
          height: docBackdrop.height || 1000,
          opacity: clamp(docBackdrop.opacity ?? 1, 0, 1),
          brightness: clamp(docBackdrop.brightness ?? 1, 0.2, 1.8),
          bounds: docBackdrop.bounds,
          tilePyramid: pyramid,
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
  if (stylePreset && stylePreset in RUNTIME_THEMES) {
    return RUNTIME_THEMES[stylePreset];
  }
  if (baseMap) {
    const slots = extractRuntimeGeometrySlots(baseMap.geometry);
    if (slots.stylePreset && slots.stylePreset in RUNTIME_THEMES) {
      const candidate = RUNTIME_THEMES[slots.stylePreset];
      if (candidate.isDark === (themeMode === 'dark')) {
        return candidate;
      }
    }
  }
  if (baseMap && isWmsBaseMapGeometry(baseMap.geometry)) {
    const embeddedThemeId = baseMap.geometry.document?.view?.themeId;
    if (embeddedThemeId && embeddedThemeId in RUNTIME_THEMES) {
      const candidate = RUNTIME_THEMES[embeddedThemeId];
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

function renderSyntheticBaseMapToContext(
  ctx: CanvasRenderingContext2D,
  baseMap: BaseMapDocument,
  regionPolygons: Record<string, BaseMapRegionGeometry>,
  theme: ThemeTokens,
  mask: WorldMapLayerMask,
  grainTile: HTMLCanvasElement | null,
): void {
  const { width, height } = baseMap.bounds;

  // 1. Ocean backdrop gradient
  ctx.fillStyle = theme.ocean.deep;
  ctx.fillRect(0, 0, width, height);

  ctx.save();
  const cx = width * 0.5;
  const cy = height * 0.5;
  const rx = Math.max(1, width * 0.54);
  const ry = Math.max(1, height * 0.54);
  ctx.translate(cx, cy);
  ctx.scale(rx, ry);
  const grad = ctx.createRadialGradient(0, 0, 0.08, 0, 0, 0.96);
  grad.addColorStop(0, theme.ocean.shallow);
  grad.addColorStop(0.55, theme.ocean.mid);
  grad.addColorStop(1, theme.ocean.deep);
  ctx.fillStyle = grad;
  ctx.fillRect(-1.1, -1.1, 2.2, 2.2);
  ctx.restore();

  // 2. Landmass & Region Polygons
  const isWaterRegion = (tags?: readonly string[]): boolean => {
    if (!tags) return false;
    return tags.some((t) => {
      const lower = t.toLowerCase();
      return lower === 'ocean' || lower === 'sea' || lower === 'water' || lower === 'void';
    });
  };

  if (mask.terrain) {
    const padX = Math.min(48, width * 0.035);
    const padY = Math.min(40, height * 0.04);

    // Build an organic continent frame inset from canvas bounds so coastal ripples shine
    const drawContinentSilhouette = (): void => {
      const steps = 64;
      const seed = deterministicHash(`${baseMap.mapId}::${baseMap.worldKey ?? 'main'}`);
      ctx.beginPath();
      for (let i = 0; i <= steps; i += 1) {
        const theta = (i / steps) * Math.PI * 2;
        const wobble =
          1 +
          0.038 * Math.sin(theta * 3 + (seed % 17)) +
          0.022 * Math.cos(theta * 5 + (seed % 29)) +
          0.014 * Math.sin(theta * 9 + (seed % 11));
        const px = cx + Math.cos(theta) * (width * 0.5 - padX) * wobble;
        const py = cy + Math.sin(theta) * (height * 0.5 - padY) * wobble;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
    };

    // Coastal ripple rings around continent
    ctx.save();
    drawContinentSilhouette();
    ctx.strokeStyle = theme.ocean.shallow;
    ctx.globalAlpha = theme.isDark ? 0.28 : 0.45;
    ctx.lineWidth = 24;
    ctx.stroke();
    ctx.strokeStyle = theme.ocean.coastRipple;
    ctx.globalAlpha = theme.isDark ? 0.25 : 0.3;
    ctx.lineWidth = 10;
    ctx.stroke();
    ctx.restore();

    // Fill landmass interior
    ctx.save();
    drawContinentSilhouette();
    ctx.fillStyle = theme.land.base;
    ctx.fill();
    ctx.clip();

    // Paint subtle biome-varied tint per region polygon (lifted slate contrast in dark sandbox)
    const biomeSwatches = theme.isDark
      ? ['#223142', '#263748', '#293947', '#21343c', '#2c3b4d']
      : theme.id === 'modern-atlas'
        ? ['#d4e3c5', '#c8dcb6', '#dce5c8', '#e3ddb8', '#c2d8bd']
        : ['#efe3c8', '#e7dec1', '#e0d8bc', '#ebd8b4', '#d8d5ba'];

    for (let i = 0; i < baseMap.regions.length; i += 1) {
      const reg = baseMap.regions[i];
      const geom = regionPolygons[reg.regionId];
      if (!geom || geom.polygons.length === 0) continue;

      const water = isWaterRegion(reg.tags);
      const swatch = water
        ? theme.ocean.mid
        : biomeSwatches[deterministicHash(reg.regionId) % biomeSwatches.length];

      ctx.save();
      traceMultiPolygon(ctx, geom.polygons);
      ctx.fillStyle = swatch;
      ctx.globalAlpha = water ? 0.85 : 0.92;
      ctx.fill('nonzero');

      // Subtle topographic relief rings around each region center
      if (!water) {
        const [rcx, rcy] = geom.center;
        ctx.strokeStyle = theme.land.contourLine;
        ctx.lineWidth = 1;
        ctx.globalAlpha = theme.isDark ? 0.35 : 0.45;
        for (let ringIdx = 1; ringIdx <= 2; ringIdx += 1) {
          ctx.beginPath();
          ctx.ellipse(
            rcx,
            rcy,
            26 * ringIdx + (i % 3) * 8,
            18 * ringIdx + ((i + 1) % 3) * 6,
            (i % 5) * 0.4,
            0,
            Math.PI * 2,
          );
          ctx.stroke();
        }
      }

      // Delicate neutral region seam
      ctx.strokeStyle = theme.land.coastlineStroke;
      ctx.globalAlpha = theme.isDark ? 0.24 : 0.22;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();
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
    drawContinentSilhouette();
    if (theme.isDark || theme.land.coastGlow) {
      const glow = theme.land.coastGlow ?? theme.land.coastlineStroke;
      ctx.strokeStyle = glow;
      ctx.globalAlpha = theme.isDark ? 0.28 : 0.16;
      ctx.lineWidth = theme.land.coastlineWidth * 3.4;
      ctx.stroke();
      ctx.globalAlpha = theme.isDark ? 0.5 : 0.25;
      ctx.lineWidth = theme.land.coastlineWidth * 1.8;
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
    ctx.strokeStyle = theme.land.coastlineStroke;
    ctx.lineWidth = theme.land.coastlineWidth;
    ctx.stroke();
    ctx.restore();
  }

  // 3. Coordinate grid
  if (mask.grid || theme.isDark) {
    const step = Math.max(80, Math.round(width / 16));
    ctx.save();
    ctx.strokeStyle = theme.ocean.gridLine;
    ctx.globalAlpha = mask.grid ? 0.85 : 0.38;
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
/* 3b. Lean Zero-Engine Overworld Geography, Contours, Provinces & Z-Layers   */
/* -------------------------------------------------------------------------- */

function resolveRuntimeElevationContourColor(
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

function resolveRuntimeBathymetryContourColor(
  depthMeters: number,
  isDark: boolean,
): string {
  const d = Number.isFinite(depthMeters) ? Math.abs(depthMeters) : 0;
  if (d <= 400) return isDark ? '#7dd3fc' : '#38bdf8';
  if (d <= 1200) return isDark ? '#38bdf8' : '#0284c7';
  if (d <= 2400) return isDark ? '#60a5fa' : '#1d4ed8';
  return isDark ? '#818cf8' : '#1e3a8a';
}

function getRuntimeBathymetryPalette(
  theme: ThemeTokens,
  mode: 'surface' | 'bathymetry',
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
      return {
        shoal: '#cfe1df',
        shelf: '#bccfd1',
        slope: '#a6bec5',
        basin: '#93aeb8',
        trench: '#829da9',
      };
  }
}

function resolveRuntimeCellBathymetryZone(
  elevation: number,
  seaLevel: number,
  existing?: BathymetryZone,
  waterDepthNormalized?: number,
): BathymetryZone {
  if (existing) return existing;
  const depth =
    waterDepthNormalized !== undefined && Number.isFinite(waterDepthNormalized)
      ? clamp(waterDepthNormalized, 0, 1)
      : clamp((seaLevel - elevation) / Math.max(seaLevel, 0.05), 0, 1);
  if (depth < 0.14) return 'shoal';
  if (depth < 0.34) return 'shelf';
  if (depth < 0.58) return 'slope';
  if (depth < 0.82) return 'basin';
  return 'trench';
}

function pointNearBounds(pt: Vec2, bounds: BBox, pad: number): boolean {
  return (
    pt[0] >= bounds[0] - pad &&
    pt[0] <= bounds[2] + pad &&
    pt[1] >= bounds[1] - pad &&
    pt[1] <= bounds[3] + pad
  );
}

function renderRuntimeGeographyBase(
  ctx: CanvasRenderingContext2D,
  scene: WmsRuntimeSceneSnapshot,
  theme: ThemeTokens,
  mask: WorldMapLayerMask,
  grainTile: HTMLCanvasElement | null,
  clipBounds?: BBox,
  zKind: 'surface' | 'bathymetry' = 'surface',
): void {
  const { width, height } = scene;
  const rx0 = clipBounds ? Math.min(0, clipBounds[0]) : 0;
  const ry0 = clipBounds ? Math.min(0, clipBounds[1]) : 0;
  const rw = clipBounds ? Math.max(width, clipBounds[2]) - rx0 : width;
  const rh = clipBounds ? Math.max(height, clipBounds[3]) - ry0 : height;

  // 1. Ocean backdrop
  if (zKind === 'bathymetry') {
    ctx.fillStyle = '#071130';
    ctx.fillRect(rx0, ry0, rw, rh);
  } else {
    ctx.fillStyle = theme.ocean.deep;
    ctx.fillRect(rx0, ry0, rw, rh);

    ctx.save();
    const cx = width * 0.5;
    const cy = height * 0.49;
    const rx = Math.max(1, width * 0.52);
    const ry = Math.max(1, height * 0.52);
    ctx.translate(cx, cy);
    ctx.scale(rx, ry);
    const grad = ctx.createRadialGradient(0, 0, 0.06, 0, 0, 0.96);
    grad.addColorStop(0, theme.ocean.shallow);
    grad.addColorStop(0.46, theme.ocean.mid);
    grad.addColorStop(0.94, theme.ocean.deep);
    grad.addColorStop(1, theme.ocean.deep);
    ctx.fillStyle = grad;
    ctx.fillRect(-1.1, -1.1, 2.2, 2.2);
    ctx.restore();
  }

  const cells = scene.biomeCells ?? [];
  const cellPad = clipBounds ? 64 : 0;

  // 2. Bathymetric marine depth bands
  if (mask.terrain && cells.length > 0) {
    const bathyPal = getRuntimeBathymetryPalette(theme, zKind);
    ctx.save();
    ctx.globalAlpha =
      zKind === 'bathymetry' ? 0.96 : theme.isDark ? 0.72 : 0.76;
    for (let i = 0; i < cells.length; i += 1) {
      const c = cells[i];
      if (c.isLand || c.isLake || c.polygon.length < 3) continue;
      if (clipBounds && !pointNearBounds(c.center, clipBounds, cellPad)) continue;
      const zone = resolveRuntimeCellBathymetryZone(
        c.elevation,
        scene.seaLevel,
        c.bathymetryZone,
        c.waterDepthNormalized,
      );
      const color = bathyPal[zone];
      ctx.beginPath();
      traceRing(ctx, c.polygon);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.strokeStyle = color;
      ctx.lineWidth = 0.75;
      ctx.stroke();
    }
    ctx.restore();
  }

  if (zKind === 'bathymetry') {
    // Muted dark landmass silhouettes so seabed shelves/trenches dominate
    if (scene.landmasses.length > 0) {
      ctx.save();
      ctx.beginPath();
      for (const lm of scene.landmasses) traceRing(ctx, lm.points);
      ctx.fillStyle = theme.isDark ? '#141c28' : '#252f3b';
      ctx.fill();
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.48)';
      ctx.lineWidth = 1.25;
      ctx.stroke();
      ctx.restore();
    }
    return;
  }

  // 3. Shallow coastal shelf + multi-ring ripples
  if (mask.terrain && scene.shallowWaterPolygons.length > 0) {
    ctx.save();
    ctx.fillStyle = theme.ocean.shallow;
    ctx.globalAlpha = theme.isDark ? 0.52 : 0.44;
    ctx.beginPath();
    for (const poly of scene.shallowWaterPolygons) traceRing(ctx, poly);
    ctx.fill();
    ctx.restore();
  }

  if (mask.terrain && scene.landmasses.length > 0) {
    const rippleCount = Math.max(0, Math.min(4, theme.ocean.coastRippleCount));
    if (rippleCount > 0) {
      ctx.save();
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.beginPath();
      for (const lm of scene.landmasses) traceRing(ctx, lm.points);

      ctx.strokeStyle = theme.ocean.shallow;
      ctx.globalAlpha = theme.isDark ? 0.26 : 0.48;
      ctx.lineWidth = rippleCount * 10 + 8;
      ctx.stroke();

      for (let r = rippleCount; r >= 1; r -= 1) {
        ctx.strokeStyle = theme.ocean.coastRipple;
        ctx.globalAlpha = Math.max(0.09, 0.34 - r * 0.06);
        ctx.lineWidth = r * 9;
        ctx.stroke();
        if (r > 1) {
          ctx.strokeStyle = theme.ocean.shallow;
          ctx.globalAlpha = theme.isDark ? 0.45 : 0.56;
          ctx.lineWidth = r * 9 - 2.1;
          ctx.stroke();
        }
      }
      ctx.restore();
    }

    // 4. Landmasses + clipped biome cells + gentle elevation shading + grain
    ctx.save();
    ctx.beginPath();
    for (const lm of scene.landmasses) traceRing(ctx, lm.points);
    ctx.fillStyle = theme.land.base;
    ctx.fill();
    ctx.clip();

    if (cells.length > 0) {
      const sea = scene.seaLevel;
      const elevRange = Math.max(0.15, 1 - sea);
      for (let i = 0; i < cells.length; i += 1) {
        const c = cells[i];
        if (!c.isLand || c.isLake || c.polygon.length < 3) continue;
        if (clipBounds && !pointNearBounds(c.center, clipBounds, cellPad)) continue;
        const fill = theme.biomes[c.biome] ?? theme.land.base;
        ctx.beginPath();
        traceRing(ctx, c.polygon);
        ctx.fillStyle = fill;
        ctx.fill();
        ctx.strokeStyle = fill;
        ctx.lineWidth = 0.7;
        ctx.stroke();

        // Subtle elevation plateau uplift tint
        const rel = clamp((c.elevation - sea) / elevRange, 0, 1);
        if (rel > 0.52 && theme.land.hillshadeOpacity > 0) {
          ctx.fillStyle = theme.isDark
            ? 'rgba(148, 163, 184, 0.16)'
            : 'rgba(92, 68, 42, 0.12)';
          ctx.globalAlpha = theme.land.hillshadeOpacity * (rel - 0.45);
          ctx.fill();
          ctx.globalAlpha = 1;
        }
      }
    }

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
  }

  // 5. Coordinate grid
  if (mask.grid || theme.isDark) {
    const step = Math.max(80, Math.round(width / 16));
    ctx.save();
    ctx.strokeStyle = theme.ocean.gridLine;
    ctx.globalAlpha = mask.grid ? 0.85 : 0.36;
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

function renderRuntimeWaterAndCoastlines(
  ctx: CanvasRenderingContext2D,
  scene: WmsRuntimeSceneSnapshot,
  theme: ThemeTokens,
  scaleComp: number,
  drawCoastlines: boolean,
): void {
  // Lakes (supports endorheic salt lakes with subtle mineral rim)
  if (scene.lakes.length > 0) {
    ctx.save();
    for (let i = 0; i < scene.lakes.length; i += 1) {
      const lake = scene.lakes[i];
      if (lake.points.length < 3) continue;
      ctx.beginPath();
      traceRing(ctx, lake.points);
      ctx.fillStyle =
        lake.hydrologyType === 'endorheic_salt'
          ? theme.isDark
            ? '#2a5f6f'
            : '#a8ccd4'
          : theme.water.lakeFill;
      ctx.fill();
      ctx.strokeStyle =
        lake.hydrologyType === 'endorheic_salt'
          ? theme.isDark
            ? '#99f6e4'
            : '#d6e3df'
          : theme.water.lakeStroke;
      ctx.lineWidth = Math.max(0.85, 1.25 * scaleComp);
      ctx.stroke();
    }
    ctx.restore();
  }

  // Flow-tapered rivers
  if (scene.rivers.length > 0) {
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = theme.water.riverStroke;
    for (let i = 0; i < scene.rivers.length; i += 1) {
      const river = scene.rivers[i];
      const pts = river.points;
      if (pts.length < 2) continue;
      for (let k = 0; k < pts.length - 1; k += 1) {
        const w0 = river.widths[k] ?? 1.2;
        const w1 = river.widths[k + 1] ?? w0;
        ctx.lineWidth = Math.max(0.65, Math.min(7, (w0 + w1) * 0.5 * scaleComp));
        ctx.beginPath();
        ctx.moveTo(pts[k][0], pts[k][1]);
        ctx.lineTo(pts[k + 1][0], pts[k + 1][1]);
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  // Coastlines + dark coastal micro-glow
  if (drawCoastlines && scene.landmasses.length > 0) {
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.beginPath();
    for (const lm of scene.landmasses) traceRing(ctx, lm.points);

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

function renderRuntimeProvinces(
  ctx: CanvasRenderingContext2D,
  provinces: readonly RenderedProvince[],
  landmasses: readonly WmsRuntimeSceneSnapshot['landmasses'][number][],
  theme: ThemeTokens,
  scaleComp: number,
  lodTier: ZoomLodTier,
): void {
  if (provinces.length === 0 || lodTier === 'world') return;

  const fillAlpha = theme.id === 'tracing-overlay' ? 0.08 : theme.isDark ? 0.11 : 0.095;
  const borderWidth = Math.max(0.85, theme.realms.borderWidth * 0.56 * scaleComp);

  // Pass 1: Translucent secondary province wash
  ctx.save();
  if (landmasses.length > 0 && theme.id !== 'tracing-overlay') {
    ctx.beginPath();
    for (const lm of landmasses) traceRing(ctx, lm.points);
    ctx.clip();
  }
  for (let i = 0; i < provinces.length; i += 1) {
    const prov = provinces[i];
    if (!prov.polygons.length) continue;
    traceMultiPolygon(ctx, prov.polygons);
    ctx.fillStyle =
      prov.color?.trim() ||
      theme.realms.palette[i % Math.max(1, theme.realms.palette.length)] ||
      '#64748b';
    ctx.globalAlpha = fillAlpha;
    ctx.fill('nonzero');
  }
  ctx.restore();

  // Pass 2: Fine dashed province boundaries
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.setLineDash([6 * scaleComp, 4 * scaleComp]);
  ctx.lineWidth = borderWidth;
  ctx.globalAlpha = theme.isDark ? 0.76 : 0.72;
  for (let i = 0; i < provinces.length; i += 1) {
    const prov = provinces[i];
    if (!prov.polygons.length) continue;
    ctx.strokeStyle =
      prov.borderColor?.trim() || prov.color?.trim() || theme.typography.regionColor;
    traceMultiPolygon(ctx, prov.polygons);
    ctx.stroke();
  }
  ctx.setLineDash([]);
  ctx.restore();
}

function renderRuntimeContours(
  ctx: CanvasRenderingContext2D,
  scene: WmsRuntimeSceneSnapshot,
  theme: ThemeTokens,
  viewportScale: number,
  visibleBounds?: BBox,
  hasBackdrop = false,
): void {
  const safeScale = Math.max(0.25, Number.isFinite(viewportScale) ? viewportScale : 1);
  const invScale = 1 / clamp(safeScale, 0.35, 16);
  const pad = visibleBounds ? 64 / Math.max(0.5, safeScale) : 0;
  const isTracing = theme.id === 'tracing-overlay';
  const contrastHalo = theme.isDark ? 'rgba(6, 11, 22, 0.88)' : 'rgba(255, 253, 248, 0.88)';
  const softHalo = theme.isDark ? 'rgba(6, 11, 22, 0.56)' : 'rgba(255, 253, 248, 0.62)';

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  // 1. Bathymetry isobaths
  const bathyContours = scene.bathymetry?.contourSegments;
  if (bathyContours && bathyContours.length > 0) {
    for (let c = 0; c < bathyContours.length; c += 1) {
      const level = bathyContours[c];
      if (!level.segments.length) continue;
      const isMajor = c % 2 === 0 || level.depthMeters >= 2000;
      const bandColor = resolveRuntimeBathymetryContourColor(level.depthMeters, theme.isDark);
      const linePx = isMajor ? 1.55 : 0.92;
      ctx.beginPath();
      let segCount = 0;
      for (let s = 0; s < level.segments.length; s += 1) {
        const [a, b] = level.segments[s];
        if (visibleBounds && !pointNearBounds(a, visibleBounds, pad) && !pointNearBounds(b, visibleBounds, pad)) {
          continue;
        }
        ctx.moveTo(a[0], a[1]);
        ctx.lineTo(b[0], b[1]);
        segCount += 1;
      }
      if (segCount === 0) continue;
      ctx.globalAlpha = isMajor ? 0.9 : 0.74;
      ctx.strokeStyle = bandColor;
      ctx.lineWidth = linePx * invScale;
      ctx.stroke();
    }
  }

  // 2. Color-coded land elevation contours + downhill hachure ticks
  const landContours = scene.elevationContours;
  if (landContours && landContours.length > 0) {
    // Minor contours
    const minorPx = hasBackdrop || isTracing ? 1.08 : 0.98;
    for (let i = 0; i < landContours.length; i += 1) {
      const level = landContours[i];
      if (level.isIndex || level.polylines.length === 0) continue;
      ctx.beginPath();
      let drawn = 0;
      for (let p = 0; p < level.polylines.length; p += 1) {
        const poly = level.polylines[p];
        if (poly.length < 2) continue;
        ctx.moveTo(poly[0][0], poly[0][1]);
        for (let k = 1; k < poly.length; k += 1) ctx.lineTo(poly[k][0], poly[k][1]);
        drawn += 1;
      }
      if (drawn === 0) continue;
      if (hasBackdrop || isTracing) {
        ctx.globalAlpha = 1;
        ctx.strokeStyle = softHalo;
        ctx.lineWidth = (minorPx + 1.2) * invScale;
        ctx.stroke();
      }
      ctx.globalAlpha = hasBackdrop ? 0.88 : 0.84;
      ctx.strokeStyle = resolveRuntimeElevationContourColor(level.elevationMeters, theme.isDark);
      ctx.lineWidth = minorPx * invScale;
      ctx.stroke();
    }

    // Bold index contours
    for (let i = 0; i < landContours.length; i += 1) {
      const level = landContours[i];
      if (!level.isIndex || level.polylines.length === 0) continue;
      ctx.beginPath();
      let drawn = 0;
      for (let p = 0; p < level.polylines.length; p += 1) {
        const poly = level.polylines[p];
        if (poly.length < 2) continue;
        ctx.moveTo(poly[0][0], poly[0][1]);
        for (let k = 1; k < poly.length; k += 1) ctx.lineTo(poly[k][0], poly[k][1]);
        drawn += 1;
      }
      if (drawn === 0) continue;
      const isAlpine = level.elevationMeters > 2700;
      const indexPx = isAlpine ? 2.1 : level.elevationMeters >= 1500 ? 1.95 : 1.75;
      if (hasBackdrop || isTracing || theme.isDark || isAlpine) {
        ctx.globalAlpha = 1;
        ctx.strokeStyle = contrastHalo;
        ctx.lineWidth = (indexPx + 1.7) * invScale;
        ctx.stroke();
      }
      ctx.globalAlpha = 0.98;
      ctx.strokeStyle = resolveRuntimeElevationContourColor(level.elevationMeters, theme.isDark);
      ctx.lineWidth = indexPx * invScale;
      ctx.stroke();
    }

    // Downhill hachure ticks (`示坡线`)
    for (let i = 0; i < landContours.length; i += 1) {
      const level = landContours[i];
      const hachures = level.downhillHachures;
      if (!hachures || hachures.length === 0) continue;
      const tickLen = (level.isIndex ? 5.2 : 4.4) * invScale;
      const tickPx = level.isIndex ? 1.35 : 1.05;
      ctx.beginPath();
      let count = 0;
      for (let h = 0; h < hachures.length; h += 1) {
        const tk = hachures[h];
        if (visibleBounds && !pointNearBounds(tk.position, visibleBounds, pad)) continue;
        const [x0, y0] = tk.position;
        ctx.moveTo(x0, y0);
        ctx.lineTo(
          x0 + Math.cos(tk.downhillAngle) * tickLen,
          y0 + Math.sin(tk.downhillAngle) * tickLen,
        );
        count += 1;
      }
      if (count === 0) continue;
      ctx.globalAlpha = 0.96;
      ctx.strokeStyle = resolveRuntimeElevationContourColor(level.elevationMeters, theme.isDark);
      ctx.lineWidth = tickPx * invScale;
      ctx.stroke();
    }

    // Compact upright contour labels
    const placedLabels = selectContourElevationLabels(landContours, bathyContours, {
      viewportScale: safeScale,
      visibleWorldBounds: visibleBounds,
      maxLabels: 32,
    });
    if (placedLabels.length > 0) {
      const worldFontPx = clamp(10.0 * Math.pow(safeScale, 0.12), 9.2, 12.0) * invScale;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = `700 ${worldFontPx}px ${theme.typography.monoFamily}`;
      for (let i = 0; i < placedLabels.length; i += 1) {
        const lbl = placedLabels[i];
        const bandColor = lbl.isBathymetry
          ? resolveRuntimeBathymetryContourColor(lbl.elevationMeters, theme.isDark)
          : resolveRuntimeElevationContourColor(lbl.elevationMeters, theme.isDark);
        ctx.save();
        ctx.translate(lbl.position[0], lbl.position[1]);
        ctx.rotate(lbl.angleRad);
        ctx.strokeStyle = contrastHalo;
        ctx.lineWidth = 2.6 * invScale;
        ctx.strokeText(lbl.text, 0, 0);
        ctx.fillStyle = bandColor;
        ctx.fillText(lbl.text, 0, 0);
        ctx.restore();
      }
    }
  }

  ctx.restore();
}

function resolveRuntimeZLayerKind(
  zLayerId: string | undefined,
  zLayers: readonly ZLayer[] | undefined,
): { kind: ZLayerKind; layer: ZLayer | null } {
  const matched =
    zLayerId && zLayers ? zLayers.find((z) => z.id === zLayerId) ?? null : null;
  if (matched) return { kind: matched.kind, layer: matched };
  const lower = (zLayerId ?? '').toLowerCase();
  if (lower === 'subterranean') return { kind: 'subterranean', layer: null };
  if (lower === 'bathymetry') return { kind: 'bathymetry', layer: null };
  if (lower === 'sky') return { kind: 'sky', layer: null };
  if (lower.startsWith('floor')) return { kind: 'floor', layer: null };
  return { kind: 'surface', layer: null };
}

function renderNonSurfaceZLayerBackdropAndEntities(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  zKind: Exclude<ZLayerKind, 'surface' | 'bathymetry'>,
  zLayer: ZLayer | null,
  theme: ThemeTokens,
  viewport: ViewportTransform,
  scaleComp: number,
): void {
  const [visMinX, visMinY, visMaxX, visMaxY] = getVisibleWorldBounds(viewport);
  const rx0 = Math.min(0, visMinX);
  const ry0 = Math.min(0, visMinY);
  const rw = Math.max(width, visMaxX) - rx0;
  const rh = Math.max(height, visMaxY) - ry0;

  ctx.save();
  if (zKind === 'subterranean') {
    ctx.fillStyle = '#141219';
    ctx.fillRect(rx0, ry0, rw, rh);
    ctx.fillStyle = '#1b1822';
    ctx.fillRect(0, 0, width, height);

    ctx.strokeStyle = 'rgba(196, 174, 146, 0.16)';
    ctx.lineWidth = 0.9;
    ctx.beginPath();
    for (let x = 0; x <= width; x += 80) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, height);
    }
    for (let y = 0; y <= height; y += 80) {
      ctx.moveTo(0, y);
      ctx.lineTo(width, y);
    }
    ctx.stroke();

    ctx.strokeStyle = 'rgba(217, 168, 108, 0.35)';
    ctx.lineWidth = 1.6;
    ctx.strokeRect(0, 0, width, height);
  } else if (zKind === 'sky') {
    const grad = ctx.createLinearGradient(0, 0, 0, height);
    if (theme.isDark) {
      grad.addColorStop(0, '#0a162e');
      grad.addColorStop(1, '#1a3663');
    } else {
      grad.addColorStop(0, '#d8ecff');
      grad.addColorStop(1, '#f7fbff');
    }
    ctx.fillStyle = grad;
    ctx.fillRect(rx0, ry0, rw, rh);
  } else {
    // `'floor'`
    ctx.fillStyle = theme.isDark ? '#0e1623' : '#efede6';
    ctx.fillRect(rx0, ry0, rw, rh);
    ctx.fillStyle = theme.isDark ? '#141f30' : '#faf8f2';
    ctx.fillRect(0, 0, width, height);
    ctx.strokeStyle = theme.isDark ? 'rgba(148, 163, 184, 0.22)' : 'rgba(51, 65, 85, 0.2)';
    ctx.lineWidth = 0.9;
    ctx.beginPath();
    for (let x = 0; x <= width; x += 100) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, height);
    }
    for (let y = 0; y <= height; y += 100) {
      ctx.moveTo(0, y);
      ctx.lineTo(width, y);
    }
    ctx.stroke();
  }

  // Paint Z-layer routes, settlements & annotations
  if (zLayer) {
    if (zLayer.routes && zLayer.routes.length > 0) {
      ctx.strokeStyle = zKind === 'subterranean' ? '#f59e0b' : theme.routes.roadColor;
      ctx.lineWidth = 2.0 * scaleComp;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      for (const r of zLayer.routes) {
        if (!r.waypoints || r.waypoints.length < 2) continue;
        tracePolyline(ctx, r.waypoints);
        ctx.stroke();
      }
    }
    if (zLayer.settlements && zLayer.settlements.length > 0) {
      for (const s of zLayer.settlements) {
        drawSettlementIcon(ctx, s, theme, scaleComp);
      }
    }
    if (zLayer.annotations && zLayer.annotations.length > 0) {
      const safeScale = Math.max(0.25, viewport.scale);
      const fontPx = 12 / safeScale;
      ctx.font = `600 ${fontPx}px ${theme.typography.sansFamily}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const ink = zKind === 'subterranean' || theme.isDark ? '#f8fafc' : '#1e293b';
      const halo = zKind === 'subterranean' || theme.isDark ? 'rgba(10, 10, 16, 0.9)' : theme.typography.haloColor;
      for (const ann of zLayer.annotations) {
        if (ann.polygon && ann.polygon.length >= 3) {
          ctx.beginPath();
          traceRing(ctx, ann.polygon);
          ctx.fillStyle = zKind === 'subterranean' ? 'rgba(217, 168, 108, 0.16)' : 'rgba(56, 189, 248, 0.14)';
          ctx.fill();
          ctx.strokeStyle = zKind === 'subterranean' ? '#d9a86c' : '#38bdf8';
          ctx.lineWidth = 1.4 * scaleComp;
          ctx.stroke();
        } else {
          ctx.fillStyle = zKind === 'subterranean' ? '#f59e0b' : '#38bdf8';
          ctx.beginPath();
          ctx.arc(ann.position[0], ann.position[1], 4.2 * scaleComp, 0, Math.PI * 2);
          ctx.fill();
        }
        if (ann.text && ann.text.trim().length > 0) {
          ctx.strokeStyle = halo;
          ctx.lineWidth = 3 / safeScale;
          ctx.strokeText(ann.text, ann.position[0], ann.position[1] - 10 * scaleComp);
          ctx.fillStyle = ink;
          ctx.fillText(ann.text, ann.position[0], ann.position[1] - 10 * scaleComp);
        }
      }
    }
  }

  ctx.restore();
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

  const clipToLand =
    pass === 'fills' &&
    worldGeom.runtimeScene !== null &&
    worldGeom.runtimeScene.landmasses.length > 0 &&
    theme.id !== 'tracing-overlay';

  ctx.save();
  if (clipToLand && worldGeom.runtimeScene) {
    ctx.beginPath();
    for (const lm of worldGeom.runtimeScene.landmasses) {
      traceRing(ctx, lm.points);
    }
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

  // Build organic irregular footprint (either explicit polygons or deterministic organic radial contour
  // instead of a rigid geometric circular sticker)
  const traceFootprint = (): void => {
    if (polys.length > 0) {
      traceMultiPolygon(ctx, polys);
    } else if (center) {
      const steps = 28;
      const p1 = (seed % 19) * 0.31;
      const p2 = ((seed >>> 5) % 23) * 0.27;
      ctx.beginPath();
      for (let i = 0; i <= steps; i += 1) {
        const theta = (i / steps) * Math.PI * 2;
        const wobble =
          0.92 +
          0.11 * Math.sin(theta * 3 + p1) +
          0.07 * Math.cos(theta * 5 + p2) +
          0.04 * Math.sin(theta * 7 + p1 * 1.4);
        const rx = radius * wobble;
        const ry = radius * (0.86 + 0.08 * Math.cos(p2)) * wobble;
        const px = center[0] + Math.cos(theta) * rx;
        const py = center[1] + Math.sin(theta) * ry;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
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
  options: { preArchedAirLane?: boolean } = {},
): void {
  if (rawPoints.length < 2) return;
  const preArched = kind === 'air_lane' && options.preArchedAirLane === true;
  const pts =
    kind === 'air_lane'
      ? preArched
        ? rawPoints.map((p) => [p[0], p[1]] as [number, number])
        : liftAirLaneCurve(rawPoints)
      : smoothRoutePolyline(rawPoints, 4);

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
      // Reuse Studio's unified high-altitude parabolic flight arc (honoring pre-arched slices without plunge)
      const studioStatus = isDestroyed || isDamaged ? 'disrupted' : 'active';
      drawAirLaneStroke(ctx, preArched ? pts : rawPoints, studioStatus, theme, scaleComp, {
        drawDisruptedMarks: false,
        preArched,
        skipGroundShadow: preArched,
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
      const plannedPts =
        route.plannedPolyline.length >= 2 ? route.plannedPolyline : route.polyline;
      drawRouteSegmentByKind(
        ctx,
        plannedPts,
        route.kind,
        route.status,
        theme,
        scaleComp,
        true,
        route.controllerColor,
        { preArchedAirLane: route.kind === 'air_lane' && plannedPts.length >= 3 },
      );
    } else if (route.status === 'building') {
      const isAir = route.kind === 'air_lane';
      const airGeom = isAir ? buildAirLaneGeometry(route.polyline) : null;
      const isPreArchedPair =
        isAir &&
        (route.builtPolyline.length + route.plannedPolyline.length >= 4 ||
          route.builtPolyline.length >= 3 ||
          route.plannedPolyline.length >= 3);
      const preArchedBuilt = isPreArchedPair;
      const preArchedPlanned = isPreArchedPair;

      // For elevated `air_lane`, paint the full ground shadow chord once beneath both arc halves
      if (isAir && airGeom && airGeom.groundShadow.length >= 2) {
        ctx.save();
        ctx.strokeStyle = theme.isDark
          ? 'rgba(56, 189, 248, 0.22)'
          : 'rgba(15, 23, 42, 0.18)';
        ctx.globalAlpha = 0.45;
        ctx.lineWidth = Math.max(1.0, 1.35 * scaleComp);
        ctx.setLineDash([4 * scaleComp, 6 * scaleComp]);
        tracePolyline(ctx, airGeom.groundShadow);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.restore();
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
          { preArchedAirLane: preArchedPlanned },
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
          { preArchedAirLane: preArchedBuilt },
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
  extra?: {
    isCityStreetLayout?: boolean;
    provinces?: readonly RenderedProvince[];
    showProvinces?: boolean;
  },
): void {
  const safeScale = Math.max(0.25, viewport.scale);
  const visible = getVisibleWorldBounds(viewport);
  const candidates: RenderedLabel[] = [];
  const boostedIds = new Set<string>(highlightedSet);
  const isCity = extra?.isCityStreetLayout === true;

  if (selectedHit) {
    if (selectedHit.kind === 'pin') boostedIds.add(selectedHit.pin.pinId);
    else if (selectedHit.kind === 'place') boostedIds.add(selectedHit.place.placeId);
    else if (selectedHit.kind === 'region') boostedIds.add(selectedHit.regionId);
  }

  // 1. Prioritize Faction / Region macro titles on overworlds (suppressed on city street layouts so
  //    overworld "无主荒原" / realm labels NEVER leak across urban quarters!)
  if (!isCity && evaluated.baseMap) {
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

    // Subtle secondary administrative province labels at mid/high zoom (`region` / `detail`)
    if (
      extra?.showProvinces !== false &&
      lodTier !== 'world' &&
      extra?.provinces &&
      extra.provinces.length > 0
    ) {
      for (let i = 0; i < extra.provinces.length; i += 1) {
        const prov = extra.provinces[i];
        if (!prov.name || !prov.name.trim()) continue;
        candidates.push({
          id: `rt_prov_${prov.id}`,
          entityId: prov.id,
          layer: 'provinces',
          text: prov.name,
          position: [prov.labelAnchor[0], prov.labelAnchor[1]],
          priority: 66,
          fontSize: 11.5,
          style: 'province',
          color: theme.isDark
            ? theme.typography.regionColor
            : prov.borderColor || theme.typography.regionColor,
        });
      }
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

  // 3. Visible places (capitals/cities prioritized, deduplicated against active pins;
  //    on city street maps, suppress static baseMap overworld settlement dots)
  if (layerVisibility.places) {
    const hasCapitals = places.some((p) => (p.kind ?? '').toLowerCase() === 'capital');
    for (let i = 0; i < places.length; i += 1) {
      const p = places[i];
      if (isCity && !p.fromBinding) continue;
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
      const isCityPlace =
        kind === 'city' || kind === 'fortress' || kind === 'port' || kind === 'airport';
      candidates.push({
        id: `rt_plc_${p.placeId}`,
        entityId: p.placeId,
        layer: 'settlements',
        text: p.name,
        position: [p.coord[0], p.coord[1]],
        priority: isCap ? 88 : isCityPlace ? 72 : 48,
        fontSize: isCap ? 13 : isCityPlace ? 11.5 : 10.5,
        style: isCap ? 'capital' : isCityPlace ? 'city' : 'town',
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
        : lbl.style === 'city' || lbl.style === 'province' || lbl.style === 'annotation'
          ? '600'
          : '500';
    const family = resolveRuntimeLabelFontFamily(lbl, theme);
    const spacing = getLabelLetterSpacing(lbl, theme.id) / safeScale;
    const [x, y] = lbl.anchorPosition;

    ctx.font = `${weight} ${worldFontPx}px ${family}`;
    ctx.globalAlpha = lbl.style === 'realm' ? 0.9 : lbl.style === 'province' ? 0.8 : 0.96;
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
  private zLayerCacheCanvas: HTMLCanvasElement | null = null;
  private zLayerCacheKey = '';
  private detailBaseCache: RuntimeDetailCache | null = null;
  private frameCount = 0;
  private worldGeomCache = new WeakMap<BaseMapDocument, CachedWorldGeometry>();
  private grainTiles = new Map<string, HTMLCanvasElement | null>();
  private backdropImageCache = new Map<string, RuntimeBackdropCacheEntry>();
  private onBackdropLoaded: (() => void) | null = null;

  public setOnBackdropLoaded(cb: (() => void) | null): void {
    this.onBackdropLoaded = cb;
  }

  private resolveRuntimeBackdropImage(url: string | undefined): HTMLImageElement | null {
    if (!url || !isSafeRuntimeBackdropUrl(url) || typeof Image === 'undefined') {
      return null;
    }
    const existing = this.backdropImageCache.get(url);
    if (existing) {
      return existing.status === 'ready' ? existing.image : null;
    }

    const entry: RuntimeBackdropCacheEntry = { status: 'loading', image: null };
    this.backdropImageCache.set(url, entry);

    const img = new Image();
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
      tilePyramid: slot.tilePyramid,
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

    let runtimeScene: WmsRuntimeSceneSnapshot | null = null;
    if (isWmsBaseMapGeometry(baseMap.geometry)) {
      if (baseMap.geometry.runtimeScene) {
        runtimeScene = baseMap.geometry.runtimeScene;
      } else {
        // Graceful fallback for legacy WmsBaseMapGeometry created before runtimeScene pre-baking
        // (ZERO `buildRenderScene` / `generator.ts` dependency!)
        const doc = baseMap.geometry.document;
        const isStreetLayoutLike = (val: unknown): val is StreetLayoutScene => {
          if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
          const rec = val as Record<string, unknown>;
          return Array.isArray(rec.streets) && Array.isArray(rec.blocks);
        };
        const rawStreetExt = doc.extensions?.['wms.streetLayout'] as
          | (Record<string, unknown> & {
              layout?: unknown;
              layoutsByLayer?: Record<string, unknown>;
            })
          | undefined;
        let legacyStreetLayout: StreetLayoutScene | undefined;
        if (isStreetLayoutLike(rawStreetExt)) {
          legacyStreetLayout = rawStreetExt;
        } else if (rawStreetExt && isStreetLayoutLike(rawStreetExt.layout)) {
          legacyStreetLayout = rawStreetExt.layout;
        }

        const rawByLayerExt =
          (doc.extensions?.['wms.streetLayoutsByLayer'] as Record<string, unknown> | undefined) ??
          rawStreetExt?.layoutsByLayer;
        let legacyStreetLayoutsByLayer: Record<string, StreetLayoutScene> | undefined;
        if (rawByLayerExt && typeof rawByLayerExt === 'object' && !Array.isArray(rawByLayerExt)) {
          const collected: Record<string, StreetLayoutScene> = {};
          for (const [layerId, candidate] of Object.entries(rawByLayerExt)) {
            if (isStreetLayoutLike(candidate)) {
              collected[layerId] = candidate;
            }
          }
          if (Object.keys(collected).length > 0) {
            legacyStreetLayoutsByLayer = collected;
          }
        }

        const docProvinces: RenderedProvince[] | undefined =
          doc.layers.provinces && doc.layers.provinces.length > 0
            ? doc.layers.provinces.map((p) => ({
                id: p.id,
                name: p.name,
                realmId: p.realmId ?? null,
                color: p.color ?? '#64748b',
                borderColor: p.color ?? '#475569',
                polygons: p.polygons,
                labelAnchor: p.labelAnchor,
                area: 0,
                capitalId: p.capitalId ?? null,
              }))
            : undefined;
        runtimeScene = {
          width: baseMap.bounds.width,
          height: baseMap.bounds.height,
          seed: doc.generator.seed,
          seaLevel: doc.generator.params.seaLevel,
          geographyRevision: 1,
          landmasses: [],
          lakes: [],
          shallowWaterPolygons: [],
          rivers: [],
          provinces: docProvinces,
          zLayers: doc.zLayers,
          activeZLayerId: doc.view.activeZLayerId,
          streetLayout: legacyStreetLayout,
          streetLayoutsByLayer: legacyStreetLayoutsByLayer,
          backdropImage: doc.view.backdrop,
          layerVisibility: doc.view.layerVisibility,
        };
      }
    }

    const regionPolygons = extractOrSynthesizeRegionPolygons(baseMap);
    const regionBBoxes = new Map<string, [number, number, number, number]>();
    for (const rid of Object.keys(regionPolygons)) {
      const bbox = computeMultiPolygonBBox(regionPolygons[rid].polygons);
      if (bbox) regionBBoxes.set(rid, bbox);
    }

    const entry: CachedWorldGeometry = {
      baseMap,
      runtimeScene,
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

  private resolveDocLayerVisibility(
    baseMap: BaseMapDocument,
    worldGeom: CachedWorldGeometry,
  ): LayerVisibility {
    const fromScene = worldGeom.runtimeScene?.layerVisibility;
    if (fromScene) return { ...createDefaultLayerVisibility(), ...fromScene };
    if (isWmsBaseMapGeometry(baseMap.geometry) && baseMap.geometry.document?.view?.layerVisibility) {
      return {
        ...createDefaultLayerVisibility(),
        ...baseMap.geometry.document.view.layerVisibility,
      };
    }
    return createDefaultLayerVisibility();
  }

  private resolveActiveStreetLayout(
    runtimeScene: WmsRuntimeSceneSnapshot | null,
    activeZLayerId: string | undefined,
    zKind: ZLayerKind,
  ): StreetLayoutScene | null {
    if (!runtimeScene) return null;
    if (activeZLayerId && runtimeScene.streetLayoutsByLayer?.[activeZLayerId]) {
      return runtimeScene.streetLayoutsByLayer[activeZLayerId];
    }
    if (zKind === 'surface' && runtimeScene.streetLayout) {
      return runtimeScene.streetLayout;
    }
    return null;
  }

  private buildTileResolver(
    tileBitmaps?: ReadonlyMap<string, unknown>,
  ): ((hash: string) => CanvasImageSource | null) | undefined {
    if (!tileBitmaps || tileBitmaps.size === 0) return undefined;
    return (hash: string): CanvasImageSource | null => {
      const hit = tileBitmaps.get(hash);
      return hit ? (hit as CanvasImageSource) : null;
    };
  }

  private ensureZLayerCache(
    baseMap: BaseMapDocument,
    zKind: Exclude<ZLayerKind, 'surface' | 'bathymetry'>,
    zLayer: ZLayer | null,
    theme: ThemeTokens,
    dpr: number,
  ): HTMLCanvasElement | null {
    if (typeof document === 'undefined') return null;

    const w = Math.max(1, baseMap.bounds.width);
    const h = Math.max(1, baseMap.bounds.height);
    const maxScaleX = MAX_CACHE_DIMENSION / w;
    const maxScaleY = MAX_CACHE_DIMENSION / h;
    const cacheScale = clamp(Math.max(dpr, 1.25), 1, Math.min(2, maxScaleX, maxScaleY));
    const bucket = Math.round(cacheScale * 4) / 4;
    const annCount = zLayer?.annotations?.length ?? 0;
    const routeCount = zLayer?.routes?.length ?? 0;
    const settleCount = zLayer?.settlements?.length ?? 0;
    const key = `zl:${baseMap.mapId}|${zKind}|${zLayer?.id ?? 'none'}|${theme.id}|${bucket}|${annCount}:${routeCount}:${settleCount}`;

    if (this.zLayerCacheCanvas && this.zLayerCacheKey === key) {
      return this.zLayerCacheCanvas;
    }

    const canvas = this.zLayerCacheCanvas ?? document.createElement('canvas');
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
    renderNonSurfaceZLayerBackdropAndEntities(
      ctx,
      w,
      h,
      zKind,
      zLayer,
      theme,
      { tx: 0, ty: 0, scale: 1, viewportWidth: w, viewportHeight: h },
      1,
    );

    this.zLayerCacheCanvas = canvas;
    this.zLayerCacheKey = key;
    return canvas;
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
    activeStreetLayout: StreetLayoutScene | null,
    viewportScale: number,
    zKind: 'surface' | 'bathymetry',
    tileBitmaps?: ReadonlyMap<string, unknown>,
  ): HTMLCanvasElement | null {
    if (typeof document === 'undefined') return null;

    const w = Math.max(1, baseMap.bounds.width);
    const h = Math.max(1, baseMap.bounds.height);
    const maxScaleX = MAX_CACHE_DIMENSION / w;
    const maxScaleY = MAX_CACHE_DIMENSION / h;
    const cacheScale = clamp(Math.max(dpr, 1.5), 1, Math.min(2, maxScaleX, maxScaleY));
    const bucket = Math.round(cacheScale * 4) / 4;

    const tileResolver = this.buildTileResolver(tileBitmaps);
    const hasTilePyramid = Boolean(
      slots.backdropImage?.tilePyramid &&
        slots.backdropImage.tilePyramid.levels.length > 0 &&
        tileResolver,
    );
    const staticMaskBits = (mask.terrain ? 1 : 0) | (mask.grid ? 2 : 0);
    const geomRev = worldGeom.runtimeScene
      ? `wms:${worldGeom.runtimeScene.geographyRevision}`
      : 'synth';
    const backdropKey =
      (loadedBackdrop || hasTilePyramid) && slots.backdropImage
        ? `${slots.backdropImage.hash ?? slots.backdropImage.url ?? 'img'}:${slots.backdropImage.opacity ?? 1}:${slots.backdropImage.brightness ?? 1}:t${tileBitmaps?.size ?? 0}`
        : 'none';
    const bathyKey = slots.bathymetry?.enabled ? 'b1' : 'b0';
    const cityKey = activeStreetLayout ? `city:${resolveRuntimeCityLodTier(viewportScale)}` : 'ow';
    const key = `${baseMap.mapId}|${baseMap.worldKey ?? 'main'}|${w}x${h}|${geomRev}|${themeMode}:${theme.id}|${staticMaskBits}|${bucket}|${backdropKey}|${bathyKey}|${zKind}|${cityKey}`;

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
      theme.id === 'tracing-overlay' &&
      Boolean(slots.backdropImage && (loadedBackdrop || hasTilePyramid));

    if (isBackdropTracing && slots.backdropImage) {
      ctx.fillStyle = theme.ui.surface;
      ctx.fillRect(0, 0, w, h);
      drawBackdropToContext(
        ctx,
        w,
        h,
        {
          config: this.toBackdropConfig(slots.backdropImage),
          overviewImage: loadedBackdrop,
          resolveTileImage: tileResolver,
          peekTileImage: tileResolver,
        },
        { tx: 0, ty: 0, scale: 1, viewportWidth: w, viewportHeight: h },
        bucket,
      );
    } else if (activeStreetLayout) {
      renderRuntimeCityLayout(ctx, activeStreetLayout, theme, {
        sceneWidth: w,
        sceneHeight: h,
        viewportScale,
        showLabels: mask.labels,
      });
    } else {
      const rtScene = worldGeom.runtimeScene;
      const hasOverworldGeometry =
        rtScene !== null &&
        (rtScene.landmasses.length > 0 || (rtScene.biomeCells?.length ?? 0) > 0);
      if (hasOverworldGeometry && rtScene) {
        renderRuntimeGeographyBase(
          ctx,
          rtScene,
          theme,
          mask,
          this.getGrainTile(theme),
          undefined,
          zKind,
        );
      } else {
        renderSyntheticBaseMapToContext(
          ctx,
          baseMap,
          worldGeom.regionPolygons,
          theme,
          mask,
          this.getGrainTile(theme),
        );
      }

      if ((loadedBackdrop || hasTilePyramid) && slots.backdropImage) {
        drawBackdropToContext(
          ctx,
          w,
          h,
          {
            config: this.toBackdropConfig(slots.backdropImage),
            overviewImage: loadedBackdrop,
            resolveTileImage: tileResolver,
            peekTileImage: tileResolver,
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
   * at true `scale * dpr` resolution so continents, biomes, 14K tile pyramids, and city LOD 3 roofs
   * stay sharp as native vectors up to 24x magnification without busting on `setTimeCursor`.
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
    activeStreetLayout: StreetLayoutScene | null,
    zKind: 'surface' | 'bathymetry',
    tileBitmaps?: ReadonlyMap<string, unknown>,
  ): RuntimeDetailCache | null {
    if (typeof document === 'undefined') return null;

    const visible = getVisibleWorldBounds(viewport);
    const tileResolver = this.buildTileResolver(tileBitmaps);
    const hasTilePyramid = Boolean(
      slots.backdropImage?.tilePyramid &&
        slots.backdropImage.tilePyramid.levels.length > 0 &&
        tileResolver,
    );
    const staticMaskBits = (mask.terrain ? 1 : 0) | (mask.grid ? 2 : 0);
    const geomRev = worldGeom.runtimeScene
      ? `wms:${worldGeom.runtimeScene.geographyRevision}`
      : 'synth';
    const backdropKey =
      (loadedBackdrop || hasTilePyramid) && slots.backdropImage
        ? `${slots.backdropImage.hash ?? slots.backdropImage.url ?? 'img'}:${slots.backdropImage.opacity ?? 1}:${slots.backdropImage.brightness ?? 1}:t${tileBitmaps?.size ?? 0}`
        : 'none';
    const bathyKey = slots.bathymetry?.enabled ? 'b1' : 'b0';
    const cityKey = activeStreetLayout ? `city:${resolveRuntimeCityLodTier(viewport.scale)}` : 'ow';
    const baseKey = `rt_det:${baseMap.mapId}|${baseMap.worldKey ?? 'main'}|${geomRev}|${themeMode}:${theme.id}|${staticMaskBits}|${backdropKey}|${bathyKey}|${zKind}|${cityKey}`;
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
    const detailViewport: ViewportTransform = {
      tx: -tileMinX * sx,
      ty: -tileMinY * sy,
      scale: sx,
      viewportWidth: backingW,
      viewportHeight: backingH,
    };
    const isBackdropTracing =
      theme.id === 'tracing-overlay' &&
      Boolean(slots.backdropImage && (loadedBackdrop || hasTilePyramid));

    if (isBackdropTracing && slots.backdropImage) {
      ctx.fillStyle = theme.ui.surface;
      ctx.fillRect(tileMinX, tileMinY, tileWorldW, tileWorldH);
      drawBackdropToContext(
        ctx,
        baseMap.bounds.width,
        baseMap.bounds.height,
        {
          config: this.toBackdropConfig(slots.backdropImage),
          overviewImage: loadedBackdrop,
          resolveTileImage: tileResolver,
          peekTileImage: tileResolver,
        },
        detailViewport,
        1,
      );
    } else if (activeStreetLayout) {
      renderRuntimeCityLayout(ctx, activeStreetLayout, theme, {
        sceneWidth: baseMap.bounds.width,
        sceneHeight: baseMap.bounds.height,
        viewportScale: viewport.scale,
        visibleBounds: tileBounds,
        showLabels: mask.labels,
      });
    } else {
      const rtScene = worldGeom.runtimeScene;
      const hasOverworldGeometry =
        rtScene !== null &&
        (rtScene.landmasses.length > 0 || (rtScene.biomeCells?.length ?? 0) > 0);
      if (hasOverworldGeometry && rtScene) {
        renderRuntimeGeographyBase(
          ctx,
          rtScene,
          theme,
          mask,
          this.getGrainTile(theme),
          tileBounds,
          zKind,
        );
      } else {
        renderSyntheticBaseMapToContext(
          ctx,
          baseMap,
          worldGeom.regionPolygons,
          theme,
          mask,
          this.getGrainTile(theme),
        );
      }
      if ((loadedBackdrop || hasTilePyramid) && slots.backdropImage) {
        drawBackdropToContext(
          ctx,
          baseMap.bounds.width,
          baseMap.bounds.height,
          {
            config: this.toBackdropConfig(slots.backdropImage),
            overviewImage: loadedBackdrop,
            resolveTileImage: tileResolver,
            peekTileImage: tileResolver,
          },
          detailViewport,
          1,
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
    const { evaluated, viewport, themeMode, stylePreset, layerVisibility, bindings } = options;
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

    const slots = baseMap ? extractRuntimeGeometrySlots(baseMap.geometry) : {};
    const loadedBackdrop = this.resolveRuntimeBackdropImage(slots.backdropImage?.url);
    const hasTilePyramid = Boolean(
      slots.backdropImage?.tilePyramid &&
        slots.backdropImage.tilePyramid.levels.length > 0 &&
        options.tileBitmaps &&
        options.tileBitmaps.size > 0,
    );
    const isBackdropTracing =
      theme.id === 'tracing-overlay' &&
      Boolean(slots.backdropImage && (loadedBackdrop || hasTilePyramid));

    const worldGeom = baseMap ? this.getWorldGeometry(baseMap) : null;
    const rtScene = worldGeom?.runtimeScene ?? null;
    const docZLayers =
      rtScene?.zLayers ??
      (baseMap && isWmsBaseMapGeometry(baseMap.geometry)
        ? baseMap.geometry.document?.zLayers
        : undefined);
    const activeZLayerId =
      options.activeZLayerId ??
      rtScene?.activeZLayerId ??
      (baseMap && isWmsBaseMapGeometry(baseMap.geometry)
        ? baseMap.geometry.document?.view?.activeZLayerId
        : undefined);
    const { kind: activeZKind, layer: activeZLayer } = resolveRuntimeZLayerKind(
      activeZLayerId,
      docZLayers,
    );
    const activeStreetLayout = this.resolveActiveStreetLayout(
      rtScene,
      activeZLayerId,
      activeZKind,
    );

    // Seamless outer backdrop
    ctx.fillStyle =
      activeZKind === 'subterranean' && !activeStreetLayout
        ? '#141219'
        : activeZKind === 'bathymetry'
          ? '#071130'
          : isBackdropTracing
            ? theme.ui.surface
            : activeStreetLayout
              ? getRuntimeCityGroundColor(theme, activeStreetLayout)
              : theme.ocean.deep;
    ctx.fillRect(0, 0, vw, vh);

    if (!baseMap || !worldGeom) return;
    const docLayerVis = this.resolveDocLayerVisibility(baseMap, worldGeom);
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

    // Non-surface dedicated Z-layers without a city street layout (`subterranean` / `sky` / `floor`)
    // Cached in a dedicated offscreen Z-layer canvas so switching back to `surface` preserves Layer 0!
    if (
      activeZKind !== 'surface' &&
      activeZKind !== 'bathymetry' &&
      !activeStreetLayout
    ) {
      const zCanvas = this.ensureZLayerCache(
        baseMap,
        activeZKind,
        activeZLayer,
        theme,
        dpr,
      );
      if (zCanvas) {
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(zCanvas, 0, 0, baseMap.bounds.width, baseMap.bounds.height);
      } else {
        renderNonSurfaceZLayerBackdropAndEntities(
          ctx,
          baseMap.bounds.width,
          baseMap.bounds.height,
          activeZKind,
          activeZLayer,
          theme,
          viewport,
          scaleComp,
        );
      }
      ctx.restore();
      return;
    }

    const baseZKind: 'surface' | 'bathymetry' =
      activeZKind === 'bathymetry' ? 'bathymetry' : 'surface';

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
        activeStreetLayout,
        baseZKind,
        options.tileBitmaps,
      );
      if (detail) {
        const [minX, minY, maxX, maxY] = detail.worldBounds;
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(detail.canvas, minX, minY, maxX - minX, maxY - minY);
      } else if (isBackdropTracing && slots.backdropImage) {
        const tileResolver = this.buildTileResolver(options.tileBitmaps);
        drawBackdropToContext(
          ctx,
          baseMap.bounds.width,
          baseMap.bounds.height,
          {
            config: this.toBackdropConfig(slots.backdropImage),
            overviewImage: loadedBackdrop,
            resolveTileImage: tileResolver,
            peekTileImage: tileResolver,
          },
          viewport,
          dpr,
        );
      } else if (activeStreetLayout) {
        renderRuntimeCityLayout(ctx, activeStreetLayout, theme, {
          sceneWidth: baseMap.bounds.width,
          sceneHeight: baseMap.bounds.height,
          viewportScale: viewport.scale,
          visibleBounds,
          showLabels: layerVisibility.labels,
        });
      } else {
        if (rtScene && (rtScene.landmasses.length > 0 || (rtScene.biomeCells?.length ?? 0) > 0)) {
          renderRuntimeGeographyBase(
            ctx,
            rtScene,
            theme,
            layerVisibility,
            null,
            visibleBounds,
            baseZKind,
          );
        } else {
          renderSyntheticBaseMapToContext(
            ctx,
            baseMap,
            worldGeom.regionPolygons,
            theme,
            layerVisibility,
            null,
          );
        }
        if ((loadedBackdrop || hasTilePyramid) && slots.backdropImage) {
          const tileResolver = this.buildTileResolver(options.tileBitmaps);
          drawBackdropToContext(
            ctx,
            baseMap.bounds.width,
            baseMap.bounds.height,
            {
              config: this.toBackdropConfig(slots.backdropImage),
              overviewImage: loadedBackdrop,
              resolveTileImage: tileResolver,
              peekTileImage: tileResolver,
            },
            viewport,
            dpr,
          );
        }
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
        activeStreetLayout,
        viewport.scale,
        baseZKind,
        options.tileBitmaps,
      );
      if (cachedBase) {
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(cachedBase, 0, 0, baseMap.bounds.width, baseMap.bounds.height);
      } else if (isBackdropTracing && slots.backdropImage) {
        const tileResolver = this.buildTileResolver(options.tileBitmaps);
        drawBackdropToContext(
          ctx,
          baseMap.bounds.width,
          baseMap.bounds.height,
          {
            config: this.toBackdropConfig(slots.backdropImage),
            overviewImage: loadedBackdrop,
            resolveTileImage: tileResolver,
            peekTileImage: tileResolver,
          },
          viewport,
          dpr,
        );
      } else if (activeStreetLayout) {
        renderRuntimeCityLayout(ctx, activeStreetLayout, theme, {
          sceneWidth: baseMap.bounds.width,
          sceneHeight: baseMap.bounds.height,
          viewportScale: viewport.scale,
          showLabels: layerVisibility.labels,
        });
      } else {
        if (rtScene && (rtScene.landmasses.length > 0 || (rtScene.biomeCells?.length ?? 0) > 0)) {
          renderRuntimeGeographyBase(
            ctx,
            rtScene,
            theme,
            layerVisibility,
            null,
            undefined,
            baseZKind,
          );
        } else {
          renderSyntheticBaseMapToContext(
            ctx,
            baseMap,
            worldGeom.regionPolygons,
            theme,
            layerVisibility,
            null,
          );
        }
        if ((loadedBackdrop || hasTilePyramid) && slots.backdropImage) {
          const tileResolver = this.buildTileResolver(options.tileBitmaps);
          drawBackdropToContext(
            ctx,
            baseMap.bounds.width,
            baseMap.bounds.height,
            {
              config: this.toBackdropConfig(slots.backdropImage),
              overviewImage: loadedBackdrop,
              resolveTileImage: tileResolver,
              peekTileImage: tileResolver,
            },
            viewport,
            dpr,
          );
        }
      }
    }

    const isCity = Boolean(activeStreetLayout);

    // Layer 2 (Pass 1): Political territory fills (overworld surface only)
    if (!isCity && baseZKind === 'surface' && layerVisibility.territories) {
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

    // Overworld provinces (secondary borders + translucent washes at mid/high zoom)
    if (
      !isCity &&
      baseZKind === 'surface' &&
      layerVisibility.territories &&
      docLayerVis.provinces !== false &&
      rtScene?.provinces &&
      rtScene.provinces.length > 0
    ) {
      renderRuntimeProvinces(
        ctx,
        rtScene.provinces,
        rtScene.landmasses,
        theme,
        scaleComp,
        lodTier,
      );
    }

    // Crisp vector water (lakes + rivers), dark coastal micro-glow, coastlines,
    // copperplate relief stamps (incl. 'volcano') & colored elevation contours + downhill hachures
    if (!isCity && rtScene && layerVisibility.terrain) {
      if (baseZKind === 'surface') {
        renderRuntimeWaterAndCoastlines(
          ctx,
          rtScene,
          theme,
          isHighZoom ? scaleComp : 1,
          !isBackdropTracing,
        );

        // Hand-drawn copperplate relief stamps (direct leaf import — includes volcano!)
        const allowRelief = shouldRenderReliefStamps(docLayerVis, {
          hasBackdrop: isBackdropTracing || hasTilePyramid,
          themeId: theme.id,
          hasStreetLayout: false,
        });
        if (allowRelief && rtScene.reliefStamps && rtScene.reliefStamps.length > 0) {
          drawReliefStampsCanvas(
            ctx,
            { stamps: rtScene.reliefStamps },
            theme,
            {
              viewportScale: viewport.scale,
              lodTier,
              visibleWorldBounds: visibleBounds,
            },
          );
        }
      }

      // Colored elevation contours + downhill hachures + bathymetry isobaths
      const showContours =
        docLayerVis.contours === true ||
        baseZKind === 'bathymetry' ||
        slots.bathymetry?.enabled === true;
      if (showContours) {
        renderRuntimeContours(
          ctx,
          rtScene,
          theme,
          viewport.scale,
          visibleBounds,
          isBackdropTracing || hasTilePyramid,
        );
      }
    }

    // Layer 1: Active terrain mutations (all 11 ops with organic contours)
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

    // Layer 2 (Pass 2): Crisp political borders & highlighted faction perimeter glow
    if (!isCity && baseZKind === 'surface' && layerVisibility.territories) {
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

    // Layer 4a: Base & bound places (on city maps, suppress parent overworld base settlement dots)
    const resolvedPlaces = collectResolvedPlaces(evaluated, bindings);
    const visiblePlaces = isCity
      ? resolvedPlaces.filter((p) => p.fromBinding)
      : resolvedPlaces;
    if (layerVisibility.places && visiblePlaces.length > 0) {
      drawPlacesLayer(
        ctx,
        visiblePlaces,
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

    // Italic major river labels along channels (`region` / `detail` tiers, overworld only)
    if (
      !isCity &&
      baseZKind === 'surface' &&
      rtScene &&
      rtScene.rivers.length > 0 &&
      layerVisibility.terrain &&
      layerVisibility.labels
    ) {
      drawRiverLabels(ctx, rtScene.rivers, theme, viewport.scale, {
        visibleWorldBounds: visibleBounds,
      });
    }

    // Child map four-edge external junction anchor signposts (if materialized child map)
    if (rtScene?.boundaryAnchors && rtScene.boundaryAnchors.length > 0) {
      drawBoundaryAnchors(
        ctx,
        rtScene.boundaryAnchors,
        baseMap.bounds.width,
        baseMap.bounds.height,
        theme,
        viewport.scale,
      );
    }

    // Cartographic labels (CJK/Latin width estimation + 4-quadrant avoidance + faction/region/province priority)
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
        {
          isCityStreetLayout: isCity,
          provinces: rtScene?.provinces,
          showProvinces: docLayerVis.provinces !== false,
        },
      );
    }

    ctx.restore();

    // Screen-space decorations (vignette, compass rose, scale bar)
    if (layerVisibility.decorations) {
      drawMapFrameAndVignette(ctx, vw, vh, theme, { vignette: true, frame: false });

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
    if (this.zLayerCacheCanvas) {
      this.zLayerCacheCanvas.width = 0;
      this.zLayerCacheCanvas.height = 0;
      this.zLayerCacheCanvas = null;
    }
    this.zLayerCacheKey = '';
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
