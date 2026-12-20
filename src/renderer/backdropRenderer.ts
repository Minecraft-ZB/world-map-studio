/**
 * World Map Studio — Ultra-HD Backdrop Image & 512px Tile Pyramid Canvas Renderer
 *
 * Pure TypeScript, zero React dependencies, zero IndexedDB coupling.
 * Decoded images/tiles are injected strictly via callback (`CanvasBackdropSource`),
 * drawing the fast overview fallback first and compositing only viewport-visible
 * 512×512 tiles directly onto the live Canvas 2D surface — never allocating a giant
 * 8K/16K offscreen canvas (OOM-proof for 70MB+ artwork).
 */

import type {
  BackdropImageConfig,
  BBox,
  ImageTilePyramidLevel,
  ImageTilePyramidMeta,
  ViewportTransform,
} from '../schema';
import { getVisibleWorldBounds } from './viewport';

export interface CanvasBackdropSource {
  config: BackdropImageConfig;
  overviewImage?: CanvasImageSource | null;
  resolveTileImage?: (hash: string) => CanvasImageSource | null;
}

export interface VisibleBackdropTile {
  level: number;
  col: number;
  row: number;
  key: string;
  hash: string;
  worldBounds: BBox;
}

export interface BackdropDrawResult {
  drewOverview: boolean;
  tilesDrawn: number;
  tilesVisible: number;
  bounds: BBox;
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

/**
 * Resolves the world-space bounding box [minX, minY, maxX, maxY] of a backdrop image.
 * Defaults to the full logical scene bounds `[0, 0, sceneWidth, sceneHeight]`.
 */
export function resolveBackdropBounds(
  config: Pick<BackdropImageConfig, 'bounds'>,
  sceneWidth: number,
  sceneHeight: number,
): BBox {
  const b = config.bounds;
  if (
    Array.isArray(b) &&
    b.length === 4 &&
    b.every((n) => typeof n === 'number' && Number.isFinite(n)) &&
    b[2] > b[0] &&
    b[3] > b[1]
  ) {
    return [b[0], b[1], b[2], b[3]];
  }
  return [0, 0, Math.max(1, sceneWidth), Math.max(1, sceneHeight)];
}

/**
 * Safely checks whether a `CanvasImageSource` is loaded and has positive pixel dimensions.
 * Safe in headless Node environments (no `instanceof HTMLImageElement` crash).
 */
export function isDrawableImageSource(
  source: CanvasImageSource | null | undefined,
): source is CanvasImageSource {
  if (!source || typeof source !== 'object') return false;
  const rec = source as unknown as Record<string, unknown>;

  if ('complete' in rec && 'naturalWidth' in rec) {
    return (
      rec.complete === true &&
      typeof rec.naturalWidth === 'number' &&
      rec.naturalWidth > 0 &&
      typeof rec.naturalHeight === 'number' &&
      rec.naturalHeight > 0
    );
  }

  if (typeof rec.width === 'number' && typeof rec.height === 'number') {
    return rec.width > 0 && rec.height > 0;
  }

  return true;
}

/**
 * Returns true when a `CanvasBackdropSource` has either a ready overview image
 * or a configured tile pyramid with a tile resolver callback.
 */
export function hasRenderableBackdrop(
  source?: CanvasBackdropSource | null,
): source is CanvasBackdropSource {
  if (!source || !source.config) return false;
  if (isDrawableImageSource(source.overviewImage)) return true;
  if (
    source.config.tilePyramid &&
    source.config.tilePyramid.levels.length > 0 &&
    typeof source.resolveTileImage === 'function'
  ) {
    return true;
  }
  return false;
}

function lookupTileHash(
  level: ImageTilePyramidLevel,
  col: number,
  row: number,
): string | undefined {
  const tiles = level.tiles;
  if (!tiles) return undefined;
  return (
    tiles[`${col}_${row}`] ??
    tiles[`${level.level}_${col}_${row}`] ??
    tiles[`${col},${row}`] ??
    tiles[`${level.level}/${col}/${row}`]
  );
}

/**
 * Pure headless 512px tile pyramid level selector & viewport frustum culler.
 * Picks the tightest pyramid level matching `viewportScale * dpr` and returns ONLY
 * tiles intersecting `visibleWorldBounds` (with optional prefetch tile margin).
 */
export function selectVisibleBackdropTiles(
  meta: ImageTilePyramidMeta,
  backdropBounds: BBox,
  visibleWorldBounds: BBox,
  viewportScale: number,
  devicePixelRatio = 1,
  prefetchMarginTiles = 0,
): VisibleBackdropTile[] {
  if (!meta.levels || meta.levels.length === 0) return [];

  const [bx0, by0, bx1, by1] = backdropBounds;
  const bw = bx1 - bx0;
  const bh = by1 - by0;
  if (bw <= 0 || bh <= 0) return [];

  const [vx0, vy0, vx1, vy1] = visibleWorldBounds;
  const ix0 = Math.max(bx0, vx0);
  const iy0 = Math.max(by0, vy0);
  const ix1 = Math.min(bx1, vx1);
  const iy1 = Math.min(by1, vy1);
  if (ix1 <= ix0 || iy1 <= iy0) return [];

  const safeScale = Number.isFinite(viewportScale) && viewportScale > 0 ? viewportScale : 1;
  const safeDpr = clamp(Number.isFinite(devicePixelRatio) ? devicePixelRatio : 1, 1, 3);
  const desiredPixelW = bw * safeScale * safeDpr;
  const desiredPixelH = bh * safeScale * safeDpr;

  const sortedLevels = [...meta.levels].sort(
    (a, b) => a.width - b.width || a.level - b.level,
  );
  let chosen = sortedLevels[sortedLevels.length - 1];
  for (let i = 0; i < sortedLevels.length; i += 1) {
    const lvl = sortedLevels[i];
    if (lvl.width >= desiredPixelW * 0.88 && lvl.height >= desiredPixelH * 0.88) {
      chosen = lvl;
      break;
    }
  }

  const tileSize = Math.max(1, meta.tileSize || 512);
  const levelW = Math.max(1, chosen.width);
  const levelH = Math.max(1, chosen.height);
  const cols = Math.max(1, chosen.cols || Math.ceil(levelW / tileSize));
  const rows = Math.max(1, chosen.rows || Math.ceil(levelH / tileSize));

  const u0 = (ix0 - bx0) / bw;
  const u1 = (ix1 - bx0) / bw;
  const v0 = (iy0 - by0) / bh;
  const v1 = (iy1 - by0) / bh;

  const margin = Math.max(0, Math.floor(prefetchMarginTiles));
  const colMin = clamp(Math.floor((u0 * levelW) / tileSize) - margin, 0, cols - 1);
  const colMax = clamp(Math.floor(((u1 * levelW) - 1e-4) / tileSize) + margin, 0, cols - 1);
  const rowMin = clamp(Math.floor((v0 * levelH) / tileSize) - margin, 0, rows - 1);
  const rowMax = clamp(Math.floor(((v1 * levelH) - 1e-4) / tileSize) + margin, 0, rows - 1);

  const visible: VisibleBackdropTile[] = [];
  for (let row = rowMin; row <= rowMax; row += 1) {
    const py0 = row * tileSize;
    const py1 = Math.min(levelH, py0 + tileSize);
    const wy0 = by0 + (py0 / levelH) * bh;
    const wy1 = by0 + (py1 / levelH) * bh;

    for (let col = colMin; col <= colMax; col += 1) {
      const hash = lookupTileHash(chosen, col, row);
      if (!hash) continue;

      const px0 = col * tileSize;
      const px1 = Math.min(levelW, px0 + tileSize);
      const wx0 = bx0 + (px0 / levelW) * bw;
      const wx1 = bx0 + (px1 / levelW) * bw;

      visible.push({
        level: chosen.level,
        col,
        row,
        key: `${col}_${row}`,
        hash,
        worldBounds: [wx0, wy0, wx1, wy1],
      });
    }
  }

  return visible;
}

/**
 * Renders the backdrop image (fast overview fallback + viewport-culled 512px HD tiles)
 * directly in world space with configured `opacity` and `brightness` modulation.
 */
export function drawBackdropToContext(
  ctx: CanvasRenderingContext2D,
  sceneWidth: number,
  sceneHeight: number,
  source: CanvasBackdropSource,
  viewport: ViewportTransform,
  devicePixelRatio = 1,
): BackdropDrawResult {
  const bounds = resolveBackdropBounds(source.config, sceneWidth, sceneHeight);
  const [bx, by, bx1, by1] = bounds;
  const bw = bx1 - bx;
  const bh = by1 - by;

  const opacity = clamp(
    Number.isFinite(source.config.opacity) ? source.config.opacity : 1,
    0,
    1,
  );
  const brightness = clamp(
    Number.isFinite(source.config.brightness) ? source.config.brightness : 1,
    0.2,
    1.8,
  );

  if (opacity <= 0.001) {
    return { drewOverview: false, tilesDrawn: 0, tilesVisible: 0, bounds };
  }

  let drewOverview = false;
  let tilesDrawn = 0;
  let tilesVisible = 0;

  ctx.save();
  // Clip strictly to backdrop world bounds so tile seam overlaps never bleed outside
  ctx.beginPath();
  ctx.rect(bx, by, bw, bh);
  ctx.clip();

  ctx.globalAlpha = opacity;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  const supportsFilter =
    'filter' in (ctx as unknown as Record<string, unknown>);
  const needsBrightness = Math.abs(brightness - 1) > 0.01;
  if (needsBrightness && supportsFilter) {
    ctx.filter = `brightness(${brightness.toFixed(2)})`;
  }

  // 1. Instant overview fallback (keeps pan/zoom 60FPS while high-res tiles decode)
  if (isDrawableImageSource(source.overviewImage)) {
    ctx.drawImage(source.overviewImage, bx, by, bw, bh);
    drewOverview = true;
  }

  // 2. Overlay only viewport-visible 512×512 HD tiles matching current zoom * dpr
  if (source.config.tilePyramid && typeof source.resolveTileImage === 'function') {
    const visibleWorld = getVisibleWorldBounds(viewport);
    const tiles = selectVisibleBackdropTiles(
      source.config.tilePyramid,
      bounds,
      visibleWorld,
      viewport.scale,
      devicePixelRatio,
      0,
    );
    tilesVisible = tiles.length;

    // Tiny sub-screen-pixel pad prevents hairline gaps between adjacent tiles at fractional zoom
    const seamPad = 0.4 / Math.max(0.25, viewport.scale);

    for (let i = 0; i < tiles.length; i += 1) {
      const tile = tiles[i];
      const img = source.resolveTileImage(tile.hash);
      if (!isDrawableImageSource(img)) continue;
      const [tx0, ty0, tx1, ty1] = tile.worldBounds;
      ctx.drawImage(
        img,
        tx0,
        ty0,
        tx1 - tx0 + seamPad,
        ty1 - ty0 + seamPad,
      );
      tilesDrawn += 1;
    }
  }

  // Fallback brightness modulation if CanvasRenderingContext2D.filter is unavailable
  if (needsBrightness && !supportsFilter && (drewOverview || tilesDrawn > 0)) {
    ctx.globalAlpha = clamp(Math.abs(1 - brightness) * 0.65 * opacity, 0, 0.72);
    ctx.fillStyle = brightness < 1 ? '#000000' : '#ffffff';
    ctx.fillRect(bx, by, bw, bh);
  }

  ctx.restore();

  return { drewOverview, tilesDrawn, tilesVisible, bounds };
}
