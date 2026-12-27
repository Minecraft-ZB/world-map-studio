import type {IslandSurveys} from './sky';
/**
 * World Map Studio — World Canvas Renderer — Shared Option/Stat Types, Constants & Ring Tracing Utilities
 *
 * Pure TypeScript, zero React dependencies.
 */

import {
  createDefaultLayerVisibility,
  type BBox,
  type LayerVisibility,
  type MapScaleConfig,
  type OnionSkinConfig,
  type RenderedCoastline,
  type RenderScene,
  type SettlementEntity,
  type TransientOverlayPin,
  type Vec2,
  type VerticalPortal,
  type ViewportTransform,
  type ZLayer,
  type ZLayerKind,
} from '../../schema';
import type { CanvasBackdropSource } from '../backdropRenderer';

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
  /** Optional sky footprints above the surface, independent of ground settlements. */
  skySites?: readonly SettlementEntity[];
  surveys?: IslandSurveys;
  visibility?: Partial<LayerVisibility>;
  viewport: ViewportTransform;
  selectedEntityId?: string | null;
  highlightedEntityIds?: ReadonlySet<string>;
  highlightColors?: ReadonlyMap<string, string>;
  overlays?: readonly TransientOverlayPin[];
  scaleConfig?: MapScaleConfig;
  /** Device pixel ratio (defaults to window.devicePixelRatio or 1). */
  devicePixelRatio?: number;
  /**
   * Optional explicit effective LOD zoom for city street layouts (e.g. high-res 2x/4x PNG export
   * passes `viewport.scale * effectiveExportScale` without altering world-to-canvas transforms).
   */
  streetLayoutLodZoom?: number;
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

export interface DrawContoursOptions {
  scaleComp?: number;
  visibleWorldBounds?: BBox;
  hasBackdrop?: boolean;
  drawLabels?: boolean;
}

export const DEFAULT_SCALE_CONFIG: MapScaleConfig = {
  units: 'km',
  unitsPerLogicalUnit: 2.5,
};

export const MAX_CACHE_DIMENSION = 3200;

export const MAX_DETAIL_CACHE_DIMENSION = 2400;

export const MAX_STREET_DETAIL_CACHE_DIMENSION = 3072;

export const DETAIL_VIEWPORT_MARGIN_RATIO = 0.15;

export const CONTOUR_BANDS = [0.22, 0.45, 0.68, 0.84] as const;

export const BATHYMETRY_ABYSSAL_BG = '#071130';

export function mergeVisibility(partial?: Partial<LayerVisibility>): LayerVisibility {
  return {
    ...createDefaultLayerVisibility(),
    ...(partial ?? {}),
  };
}

export function getGeographyRevision(scene: RenderScene): number {
  return scene.geographyRevision ?? scene.revision;
}

export function getPoliticalRevision(scene: RenderScene): number {
  return scene.politicalRevision ?? scene.revision;
}

/** Layer A mask strictly captures geography-only toggles (never realms/routes/settlements/labels). */
export function computeGeoLayerMask(vis: LayerVisibility): number {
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

export function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

export function resolveActiveZLayerKind(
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

export function applyBackdropRectClip(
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

export function traceOrientedPolygonRing(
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

export function tracePolygonRing(ctx: CanvasRenderingContext2D, ring: readonly Vec2[]): void {
  if (ring.length < 3) return;
  ctx.moveTo(ring[0][0], ring[0][1]);
  for (let i = 1; i < ring.length; i += 1) {
    ctx.lineTo(ring[i][0], ring[i][1]);
  }
  ctx.closePath();
}

export function traceLandmassPaths(
  ctx: CanvasRenderingContext2D,
  landmasses: readonly RenderedCoastline[],
): void {
  ctx.beginPath();
  for (const lm of landmasses) {
    tracePolygonRing(ctx, lm.points);
  }
}

export function isPointInPaddedBounds(point: Vec2, bounds: BBox, pad: number): boolean {
  return (
    point[0] >= bounds[0] - pad &&
    point[0] <= bounds[2] + pad &&
    point[1] >= bounds[1] - pad &&
    point[1] <= bounds[3] + pad
  );
}

export function traceRoundedPillPath(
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
