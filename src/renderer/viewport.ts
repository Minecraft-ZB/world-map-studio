/**
 * World Map Studio — Headless Viewport & Scale Bar Math
 *
 * Pure TypeScript, zero DOM / React dependencies.
 * Canvas 2D renderer, interactive SVG overlay, hit-testing, and exporters
 * share these exact transforms to guarantee zero coordinate drift.
 */

import type {
  BBox,
  MapScaleConfig,
  MapScaleUnit,
  Vec2,
  ViewportState,
  ViewportTransform,
} from '../schema';

export const DEFAULT_MIN_SCALE = 0.25;
export const DEFAULT_MAX_SCALE = 8;
export const DEFAULT_BACKDROP_MAX_SCALE = 16;
export const DEFAULT_CITY_MAX_SCALE = 24;

export interface BackdropZoomDescriptor {
  width?: number;
  height?: number;
  bounds?: BBox;
}

/**
 * Computes the logical `viewport.scale` where 1 original backdrop image pixel
 * maps to exactly 1 physical screen device pixel (`100%` native pixel zoom).
 * Returns `null` when no valid raster backdrop image is active.
 */
export function computeNative1to1Scale(
  sceneWidth: number,
  backdrop?: BackdropZoomDescriptor | null,
  dpr = 1,
): number | null {
  if (
    !backdrop ||
    typeof backdrop.width !== 'number' ||
    !Number.isFinite(backdrop.width) ||
    backdrop.width <= 0
  ) {
    return null;
  }
  const safeSceneW = Number.isFinite(sceneWidth) && sceneWidth > 0 ? sceneWidth : 1600;
  const bw =
    backdrop.bounds &&
    backdrop.bounds.length === 4 &&
    Number.isFinite(backdrop.bounds[0]) &&
    Number.isFinite(backdrop.bounds[2]) &&
    backdrop.bounds[2] > backdrop.bounds[0]
      ? backdrop.bounds[2] - backdrop.bounds[0]
      : safeSceneW;
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const scaleX = backdrop.width / (Math.max(1, bw) * safeDpr);

  if (
    typeof backdrop.height === 'number' &&
    Number.isFinite(backdrop.height) &&
    backdrop.height > 0 &&
    backdrop.bounds &&
    backdrop.bounds.length === 4 &&
    Number.isFinite(backdrop.bounds[1]) &&
    Number.isFinite(backdrop.bounds[3]) &&
    backdrop.bounds[3] > backdrop.bounds[1]
  ) {
    const bh = backdrop.bounds[3] - backdrop.bounds[1];
    const scaleY = backdrop.height / (Math.max(1, bh) * safeDpr);
    return Math.max(scaleX, scaleY);
  }

  return scaleX;
}

/**
 * Computes the user-facing zoom percentage displayed in the zoom capsule without
 * altering the underlying logical `viewport.scale` coordinate contract:
 * - When an imported raster backdrop is active: `100%` equals exact 1:1 physical
 *   pixels (`1 original pixel = 1 screen device pixel`), so full-map overview
 *   displays realistic percentages (e.g. `12%`, `25%`) and `> 100%` means zooming
 *   past native 1:1 resolution.
 * - On pure vector maps (no backdrop): preserves logical canvas percentage
 *   (`Math.round(viewportScale * 100)`).
 */
export function computeDisplayZoomPercent(
  viewportScale: number,
  sceneWidth: number,
  backdrop?: BackdropZoomDescriptor | null,
  dpr = 1,
): number {
  const safeScale = Number.isFinite(viewportScale) && viewportScale > 0 ? viewportScale : 1;
  const native1to1 = computeNative1to1Scale(sceneWidth, backdrop, dpr);
  if (native1to1 !== null && Number.isFinite(native1to1) && native1to1 > 0) {
    return Math.max(1, Math.round((safeScale / native1to1) * 100));
  }
  return Math.max(1, Math.round(safeScale * 100));
}

/**
 * Dynamically widens maximum zoom ceiling when a super-HD backdrop image OR
 * a structured true-scale street layout is active:
 * - For imported high-res backdrops: dynamically unlocks to at least
 *   `Math.max(16, native1to1Scale * 2.2)` so users can comfortably inspect up to
 *   and beyond `200%` native 1:1 image pixels even on 14K–32K artwork.
 * - For procedural street layouts (without backdrop): unlocks `DEFAULT_CITY_MAX_SCALE` (24×).
 */
export function computeDynamicMaxZoom(
  sceneWidth: number,
  sceneHeight: number,
  backdrop?: BackdropZoomDescriptor | null,
  baseMaxZoom = 6,
  capMaxZoom?: number,
  options?: { hasStreetLayout?: boolean; dpr?: number },
): number {
  const safeBase = Math.max(1, Number.isFinite(baseMaxZoom) ? baseMaxZoom : 6);
  const explicitCap =
    typeof capMaxZoom === 'number' && Number.isFinite(capMaxZoom) && capMaxZoom > 0
      ? Math.max(safeBase, capMaxZoom)
      : null;

  let target = safeBase;

  if (options?.hasStreetLayout === true) {
    const cityCeiling =
      explicitCap !== null ? Math.min(explicitCap, DEFAULT_CITY_MAX_SCALE) : DEFAULT_CITY_MAX_SCALE;
    target = Math.max(target, cityCeiling);
  }

  if (backdrop && backdrop.width && backdrop.height) {
    const bw =
      backdrop.bounds && backdrop.bounds.length === 4 && backdrop.bounds[2] > backdrop.bounds[0]
        ? backdrop.bounds[2] - backdrop.bounds[0]
        : Math.max(1, sceneWidth);
    const bh =
      backdrop.bounds && backdrop.bounds.length === 4 && backdrop.bounds[3] > backdrop.bounds[1]
        ? backdrop.bounds[3] - backdrop.bounds[1]
        : Math.max(1, sceneHeight);
    const safeDpr =
      typeof options?.dpr === 'number' && Number.isFinite(options.dpr) && options.dpr > 0
        ? options.dpr
        : 1;
    const nativeScaleX = backdrop.width / (Math.max(1, bw) * safeDpr);
    const nativeScaleY = backdrop.height / (Math.max(1, bh) * safeDpr);
    const native1to1Scale = Math.max(nativeScaleX, nativeScaleY);
    if (Number.isFinite(native1to1Scale) && native1to1Scale > 0) {
      // Guarantee at least 16x logical zoom AND >= 220% native 1:1 pixel ratio (> 200% native pixels)
      const backdropCeiling = Math.max(
        DEFAULT_BACKDROP_MAX_SCALE,
        Math.ceil(native1to1Scale * 2.2),
      );
      target = Math.max(
        target,
        explicitCap !== null ? Math.min(explicitCap, backdropCeiling) : backdropCeiling,
      );
    }
  }

  return target;
}

export type ZoomLodTier = 'world' | 'region' | 'detail';

export const ZOOM_LOD_THRESHOLDS = {
  worldMax: 0.8,
  regionMax: 2.0,
} as const;

export const ZOOM_LOD_LABELS_ZH: Record<ZoomLodTier, string> = {
  world: '世界',
  region: '区域',
  detail: '细部',
};

/**
 * Classifies a viewport zoom scale into one of 3 cartographic LOD tiers:
 *   - `'world'`  (`scale < 0.8`)
 *   - `'region'` (`0.8 <= scale <= 2.0`)
 *   - `'detail'` (`scale > 2.0`)
 */
export function getZoomLodTier(scale: number): ZoomLodTier {
  const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 1;
  if (safeScale < ZOOM_LOD_THRESHOLDS.worldMax) {
    return 'world';
  }
  if (safeScale <= ZOOM_LOD_THRESHOLDS.regionMax) {
    return 'region';
  }
  return 'detail';
}

export interface ScaleBarMetrics {
  /** Real-world distance represented by the full bar in `units` (e.g., 250 for "250 km", 500 for "500 m"). */
  distance: number;
  /** Half-mark distance for alternating bar segments in `units`. */
  halfDistance: number;
  /** Displayed units label ('m' | 'km' | 'mi' | 'leagues'). */
  units: MapScaleUnit;
  /** Exact width in screen pixels (or logical units when scale === 1). */
  pixelWidth: number;
  /** Formatted label string, e.g. "250 km", "500 m", "2.5 km". */
  label: string;
  /** Formatted half-mark tick string aligned with `units`, e.g. "125", "250", "1.25". */
  halfLabel?: string;
}

function safePositive(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

/**
 * Converts a logical world-space point [x, y] into CSS screen-space coordinates.
 */
export function worldToScreen(
  point: Vec2,
  viewport: ViewportTransform,
): Vec2 {
  const scale = safePositive(viewport.scale, 1);
  return [point[0] * scale + viewport.tx, point[1] * scale + viewport.ty];
}

/**
 * Inverse transform: converts CSS screen-space coordinates into logical world-space [x, y].
 */
export function screenToWorld(
  point: Vec2,
  viewport: ViewportTransform,
): Vec2 {
  const scale = safePositive(viewport.scale, 1);
  return [(point[0] - viewport.tx) / scale, (point[1] - viewport.ty) / scale];
}

export interface CityFitViewportOptions {
  /** Optional world-space bounding box of primary urban content (e.g. outer wall ring). */
  contentBounds?: BBox;
  /** Minimum CSS px clearance at top (below floating TopBar / breadcrumb). */
  topInset?: number;
  /** Minimum CSS px clearance at bottom. */
  bottomInset?: number;
  /** Minimum CSS px clearance on left & right edges. */
  sideInset?: number;
}

/**
 * Fits a procedural city street-layout scene cleanly inside the viewport with generous
 * asymmetric north/south breathing margins so the northernmost wall, plaques, and district
 * labels clear the top floating toolbar while landing in the ideal `~88%–94%` framing band
 * on standard 1440×900 displays and scaling responsively on smaller screens (e.g. 1280×720).
 */
export function fitCitySceneToViewport(
  sceneWidth: number,
  sceneHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  options?: CityFitViewportOptions,
): ViewportTransform {
  const sw = safePositive(sceneWidth, 1600);
  const sh = safePositive(sceneHeight, 1000);
  const vw = safePositive(viewportWidth, sw);
  const vh = safePositive(viewportHeight, sh);

  const defaultTopInset = clamp(vh * 0.105, 74, 98);
  const defaultBottomInset = clamp(vh * 0.038, 22, 36);
  const defaultSideInset = clamp(vw * 0.035, 24, 56);

  const topInset =
    options?.topInset !== undefined && Number.isFinite(options.topInset)
      ? clamp(options.topInset, 0, vh * 0.35)
      : defaultTopInset;
  const bottomInset =
    options?.bottomInset !== undefined && Number.isFinite(options.bottomInset)
      ? clamp(options.bottomInset, 0, vh * 0.25)
      : defaultBottomInset;
  const sideInset =
    options?.sideInset !== undefined && Number.isFinite(options.sideInset)
      ? clamp(options.sideInset, 0, vw * 0.3)
      : defaultSideInset;

  const availW = Math.max(1, vw - sideInset * 2);
  const availH = Math.max(1, vh - topInset - bottomInset);

  const rawBounds = options?.contentBounds;
  const hasValidBounds =
    rawBounds !== undefined &&
    rawBounds.length === 4 &&
    rawBounds.every((v) => Number.isFinite(v)) &&
    Math.max(rawBounds[0], rawBounds[2]) - Math.min(rawBounds[0], rawBounds[2]) > 1e-3 &&
    Math.max(rawBounds[1], rawBounds[3]) - Math.min(rawBounds[1], rawBounds[3]) > 1e-3;

  const minX = hasValidBounds ? Math.min(rawBounds![0], rawBounds![2]) : sw * 0.075;
  const maxX = hasValidBounds ? Math.max(rawBounds![0], rawBounds![2]) : sw * 0.925;
  const minY = hasValidBounds ? Math.min(rawBounds![1], rawBounds![3]) : sh * 0.11;
  const maxY = hasValidBounds ? Math.max(rawBounds![1], rawBounds![3]) : sh * 0.89;

  const bw = Math.max(1, maxX - minX);
  const bh = Math.max(1, maxY - minY);
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;

  const rawSceneScale = Math.min(vw / sw, vh / sh);
  const breathingCeiling = rawSceneScale * 1.022;
  const fitBoundsScale = Math.min(availW / bw, availH / bh);
  const scale = Math.max(DEFAULT_MIN_SCALE, Math.min(fitBoundsScale, breathingCeiling));

  const availCenterX = sideInset + availW * 0.5;
  const availCenterY = topInset + availH * 0.5;

  return {
    tx: availCenterX - cx * scale,
    ty: availCenterY - cy * scale,
    scale,
    viewportWidth: vw,
    viewportHeight: vh,
  };
}

/**
 * Fits the entire logical scene cleanly inside the target viewport with optional padding.
 */
export function fitSceneToViewport(
  sceneWidth: number,
  sceneHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  padding = 24,
): ViewportTransform {
  const sw = safePositive(sceneWidth, 1600);
  const sh = safePositive(sceneHeight, 1000);
  const vw = safePositive(viewportWidth, sw);
  const vh = safePositive(viewportHeight, sh);
  const safePad = Math.max(0, Math.min(padding, Math.min(vw, vh) * 0.4));

  const availW = Math.max(1, vw - safePad * 2);
  const availH = Math.max(1, vh - safePad * 2);
  const scale = Math.min(availW / sw, availH / sh);
  const tx = (vw - sw * scale) * 0.5;
  const ty = (vh - sh * scale) * 0.5;

  return {
    tx,
    ty,
    scale,
    viewportWidth: vw,
    viewportHeight: vh,
  };
}

/**
 * Zooms around a fixed screen-space focal point (e.g., cursor or pinch midpoint),
 * keeping the underlying world coordinate stationary.
 */
export function zoomAtPoint(
  viewport: ViewportTransform,
  screenPoint: Vec2,
  zoomFactor: number,
  minScale = DEFAULT_MIN_SCALE,
  maxScale = DEFAULT_MAX_SCALE,
): ViewportTransform {
  const currentScale = safePositive(viewport.scale, 1);
  const factor = safePositive(zoomFactor, 1);
  const safeMin = safePositive(minScale, DEFAULT_MIN_SCALE);
  const safeMax = Math.max(safeMin, safePositive(maxScale, DEFAULT_MAX_SCALE));

  const nextScale = clamp(currentScale * factor, safeMin, safeMax);
  const worldFocus = screenToWorld(screenPoint, viewport);
  const tx = screenPoint[0] - worldFocus[0] * nextScale;
  const ty = screenPoint[1] - worldFocus[1] * nextScale;

  return {
    ...viewport,
    tx,
    ty,
    scale: nextScale,
  };
}

/**
 * Translates the viewport by a screen-pixel delta.
 */
export function panViewport(
  viewport: ViewportTransform,
  dx: number,
  dy: number,
): ViewportTransform {
  return {
    ...viewport,
    tx: viewport.tx + (Number.isFinite(dx) ? dx : 0),
    ty: viewport.ty + (Number.isFinite(dy) ? dy : 0),
  };
}

/**
 * Computes the visible logical world bounding box [minX, minY, maxX, maxY].
 */
export function getVisibleWorldBounds(viewport: ViewportTransform): BBox {
  const topLeft = screenToWorld([0, 0], viewport);
  const bottomRight = screenToWorld(
    [viewport.viewportWidth, viewport.viewportHeight],
    viewport,
  );
  return [
    Math.min(topLeft[0], bottomRight[0]),
    Math.min(topLeft[1], bottomRight[1]),
    Math.max(topLeft[0], bottomRight[0]),
    Math.max(topLeft[1], bottomRight[1]),
  ];
}

/**
 * Centers and scales the viewport so a world-space BBox [minX, minY, maxX, maxY]
 * fits comfortably with padding, capped at maxZoom.
 */
export function focusBoundsInViewport(
  bounds: BBox,
  viewportWidth: number,
  viewportHeight: number,
  maxZoom = 3.2,
  padding = 48,
): ViewportTransform {
  const vw = safePositive(viewportWidth, 1280);
  const vh = safePositive(viewportHeight, 720);
  const safeMaxZoom = safePositive(maxZoom, 3.2);
  const safePad = Math.max(0, Math.min(padding, Math.min(vw, vh) * 0.35));

  const minX = Math.min(bounds[0], bounds[2]);
  const minY = Math.min(bounds[1], bounds[3]);
  const maxX = Math.max(bounds[0], bounds[2]);
  const maxY = Math.max(bounds[1], bounds[3]);

  const bw = maxX - minX;
  const bh = maxY - minY;
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;

  const availW = Math.max(1, vw - safePad * 2);
  const availH = Math.max(1, vh - safePad * 2);

  let scale: number;
  if (bw < 1e-3 && bh < 1e-3) {
    scale = safeMaxZoom;
  } else {
    const sx = bw > 1e-3 ? availW / bw : safeMaxZoom;
    const sy = bh > 1e-3 ? availH / bh : safeMaxZoom;
    scale = Math.min(safeMaxZoom, sx, sy);
  }

  scale = clamp(scale, DEFAULT_MIN_SCALE, Math.max(DEFAULT_MAX_SCALE, safeMaxZoom));

  return {
    tx: vw * 0.5 - cx * scale,
    ty: vh * 0.5 - cy * scale,
    scale,
    viewportWidth: vw,
    viewportHeight: vh,
  };
}

/**
 * Centers the viewport on a specific world point at a given scale.
 */
export function focusPointInViewport(
  worldPoint: Vec2,
  scale: number,
  viewportWidth: number,
  viewportHeight: number,
  maxScale = DEFAULT_CITY_MAX_SCALE,
): ViewportTransform {
  const vw = safePositive(viewportWidth, 1280);
  const vh = safePositive(viewportHeight, 720);
  const safeMax = Math.max(DEFAULT_MAX_SCALE, safePositive(maxScale, DEFAULT_CITY_MAX_SCALE));
  const clampedScale = clamp(
    safePositive(scale, 1),
    DEFAULT_MIN_SCALE,
    safeMax,
  );
  return {
    tx: vw * 0.5 - worldPoint[0] * clampedScale,
    ty: vh * 0.5 - worldPoint[1] * clampedScale,
    scale: clampedScale,
    viewportWidth: vw,
    viewportHeight: vh,
  };
}

/**
 * Converts a runtime ViewportTransform to the serializable ViewportState { center, zoom }.
 */
export function viewportTransformToState(
  viewport: ViewportTransform,
): ViewportState {
  const center = screenToWorld(
    [viewport.viewportWidth * 0.5, viewport.viewportHeight * 0.5],
    viewport,
  );
  return {
    center,
    zoom: safePositive(viewport.scale, 1),
  };
}

/**
 * Converts a serialized ViewportState { center, zoom } to a runtime ViewportTransform.
 */
export function viewportStateToTransform(
  state: ViewportState,
  viewportWidth: number,
  viewportHeight: number,
  maxScale = DEFAULT_CITY_MAX_SCALE,
): ViewportTransform {
  return focusPointInViewport(
    state.center,
    state.zoom,
    viewportWidth,
    viewportHeight,
    maxScale,
  );
}

/**
 * Gently clamps panning so at least a portion of the map remains inside the viewport.
 */
export function clampViewportToScene(
  viewport: ViewportTransform,
  sceneWidth: number,
  sceneHeight: number,
  marginPx = 120,
): ViewportTransform {
  const scale = safePositive(viewport.scale, 1);
  const mapW = safePositive(sceneWidth, 1600) * scale;
  const mapH = safePositive(sceneHeight, 1000) * scale;
  const padX = Math.min(marginPx, viewport.viewportWidth * 0.45);
  const padY = Math.min(marginPx, viewport.viewportHeight * 0.45);

  const minTx = padX - mapW;
  const maxTx = viewport.viewportWidth - padX;
  const minTy = padY - mapH;
  const maxTy = viewport.viewportHeight - padY;

  return {
    ...viewport,
    tx: clamp(viewport.tx, minTx, maxTx),
    ty: clamp(viewport.ty, minTy, maxTy),
  };
}

const NICE_SCALE_STEPS = [1, 2, 2.5, 5];

/**
 * Formats a positive numeric scale value cleanly without floating-point noise
 * (e.g. `250` -> `"250"`, `2.5` -> `"2.5"`, `1.25` -> `"1.25"`, `0.5` -> `"0.5"`).
 */
export function formatScaleNumber(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  const rounded = Math.round(value);
  if (Math.abs(value - rounded) < 1e-6) {
    return rounded.toString();
  }
  if (value >= 100) {
    return rounded.toString();
  }
  if (value >= 10) {
    return Number(value.toFixed(1)).toString();
  }
  if (value >= 0.1) {
    return Number(value.toFixed(2)).toString();
  }
  return Number(value.toFixed(3)).toString();
}

/**
 * Formats a distance value with intelligent metric unit promotion/demotion:
 * - `'m'` >= 1000 automatically promotes to `'km'` (e.g. `1500 m` -> `"1.5 km"`)
 * - `'km'` < 1 automatically demotes to `'m'` (e.g. `0.2 km` -> `"200 m"`)
 * - `'mi'` and `'leagues'` retain their exact units cleanly.
 */
export function formatScaleDistance(
  distance: number,
  units: MapScaleUnit,
): string {
  if (!Number.isFinite(distance) || distance <= 0) {
    return `0 ${units}`;
  }
  if (units === 'm' || units === 'km') {
    const meters = units === 'km' ? distance * 1000 : distance;
    if (meters >= 1000 - 1e-6) {
      return `${formatScaleNumber(meters / 1000)} km`;
    }
    return `${formatScaleNumber(meters)} m`;
  }
  return `${formatScaleNumber(distance)} ${units}`;
}

/**
 * Formats a real-world area value with intelligent metric unit promotion/demotion
 * (e.g. `2_500_000 m²` -> `"2.5 km²"`, `0.005 km²` -> `"5000 m²"`).
 */
export function formatScaleArea(
  areaInSquareUnits: number,
  units: MapScaleUnit,
): string {
  if (!Number.isFinite(areaInSquareUnits) || areaInSquareUnits <= 0) {
    return `0 ${units}²`;
  }
  if (units === 'm' || units === 'km') {
    const sqMeters =
      units === 'km' ? areaInSquareUnits * 1_000_000 : areaInSquareUnits;
    if (sqMeters >= 1_000_000 - 1e-3) {
      return `${formatScaleNumber(sqMeters / 1_000_000)} km²`;
    }
    return `${formatScaleNumber(sqMeters)} m²`;
  }
  return `${formatScaleNumber(areaInSquareUnits)} ${units}²`;
}

function pickNiceStep(maxValue: number): number {
  const safeMax = Math.max(1e-6, maxValue);
  const exponent = Math.floor(Math.log10(safeMax));
  const magnitude = Math.pow(10, exponent);

  let chosen = NICE_SCALE_STEPS[0] * magnitude;
  for (const step of NICE_SCALE_STEPS) {
    const candidate = step * magnitude;
    if (candidate <= safeMax * 1.0001) {
      chosen = candidate;
    }
  }
  return chosen;
}

/**
 * Computes a clean cartographic scale bar width & human-friendly distance label
 * driven by coordinateSystem.scale and the current viewport zoom.
 * Automatically promotes `>= 1000 m` -> `km` and demotes `< 1 km` -> `m` so ugly
 * fractional labels like `0.05 km` or `5000 m` never appear.
 */
export function computeScaleBarMetrics(
  viewportScale: number,
  unitsPerLogicalUnit: number,
  units: MapScaleConfig['units'],
  maxBarPx = 140,
): ScaleBarMetrics {
  const safeScale = safePositive(viewportScale, 1);
  const safeUnitsPerLogical = safePositive(unitsPerLogicalUnit, 2.5);
  const targetMaxPx = Math.max(48, maxBarPx);

  const maxLogical = targetMaxPx / safeScale;

  if (units === 'm' || units === 'km') {
    const metersPerLogical =
      units === 'km' ? safeUnitsPerLogical * 1000 : safeUnitsPerLogical;
    const maxMeters = maxLogical * metersPerLogical;
    const chosenMeters = pickNiceStep(maxMeters);
    const pixelWidth = (chosenMeters / metersPerLogical) * safeScale;

    if (chosenMeters >= 1000 - 1e-6) {
      const displayKm = chosenMeters / 1000;
      const halfKm = displayKm * 0.5;
      return {
        distance: displayKm,
        halfDistance: halfKm,
        units: 'km',
        pixelWidth,
        label: `${formatScaleNumber(displayKm)} km`,
        halfLabel: formatScaleNumber(halfKm),
      };
    }

    const halfMeters = chosenMeters * 0.5;
    return {
      distance: chosenMeters,
      halfDistance: halfMeters,
      units: 'm',
      pixelWidth,
      label: `${formatScaleNumber(chosenMeters)} m`,
      halfLabel: formatScaleNumber(halfMeters),
    };
  }

  const maxRealDistance = maxLogical * safeUnitsPerLogical;
  const chosen = pickNiceStep(maxRealDistance);
  const half = chosen * 0.5;
  const pixelWidth = (chosen / safeUnitsPerLogical) * safeScale;

  return {
    distance: chosen,
    halfDistance: half,
    units,
    pixelWidth,
    label: `${formatScaleNumber(chosen)} ${units}`,
    halfLabel: formatScaleNumber(half),
  };
}
