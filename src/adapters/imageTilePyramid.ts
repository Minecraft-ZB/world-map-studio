/**
 * World Map Studio — 70MB+ Super-HD Image 512px Tile Pyramid & Progressive Ingest Engine
 *
 * Pure TypeScript, zero React / third-party dependencies.
 *  - `planTilePyramidLevels` and `computeVisibleTiles` are 100% pure headless math (Node-safe).
 *  - `createTileImageCache` provides an LRU cache with explicit GPU memory disposal (`ImageBitmap.close()`).
 *  - `ingestBackdropImage` implements a non-blocking 3-stage pipeline:
 *      1. Reading metadata + SHA-256 content hash -> store lossless original Blob in `blobs` pool;
 *      2. Fast <=2048px overview generation -> return immediately so user starts editing in <1s;
 *      3. Background time-sliced 512x512 tile pyramid slicing -> store tiles in `blobs` pool
 *         without ever allocating a full-resolution GPU canvas or blocking the main thread.
 */

import type {
  AssetRecord,
  BackdropImageConfig,
  BBox,
  ImageTilePyramidLevel,
  ImageTilePyramidMeta,
} from '../schema';
import { StorageAdapterError } from './errors';
import { computeBlobHash, type BinaryBlobStore } from './indexedDbStorage';

export const DEFAULT_TILE_SIZE = 512;
export const DEFAULT_MAX_OVERVIEW_EDGE = 2560;
export const DEFAULT_MAX_PYRAMID_BASE_EDGE = 2048;
export const DEFAULT_OVERVIEW_QUALITY = 0.92;
export const DEFAULT_TILE_QUALITY = 0.94;
export const DEFAULT_TILE_CACHE_ENTRIES = 96;

export const ALLOWED_BACKDROP_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/avif',
  'image/gif',
]);

export interface PlannedTilePyramidLevel {
  level: number;
  width: number;
  height: number;
  cols: number;
  rows: number;
  /** Ratio `levelWidth / nativeWidth` in (0, 1]. */
  scale: number;
}

export interface VisibleTileSpec {
  level: number;
  col: number;
  row: number;
  /** Unique cross-level key `"${level}_${col}_${row}"`. */
  key: string;
  /** Content hash in the binary blob pool. */
  hash: string;
  /** Exact world-space bounding box `[x0, y0, x1, y1]` for drawing this tile without distortion. */
  worldBounds: BBox;
}

export interface TileDrawableLike {
  readonly width?: number;
  readonly height?: number;
  close?: () => void;
}

export type TileDrawable = ImageBitmap | HTMLImageElement | TileDrawableLike;

export interface TileImageCache {
  readonly maxEntries: number;
  get(key: string): TileDrawable | null;
  set(key: string, image: TileDrawable): void;
  has(key: string): boolean;
  delete(key: string): boolean;
  clear(): void;
  size(): number;
  keys(): string[];
  getOrLoad(
    key: string,
    loader: () => Promise<TileDrawable | null>,
  ): Promise<TileDrawable | null>;
}

export type IngestProgressStage = 'reading' | 'overview' | 'tiling' | 'done';

export interface PriorityViewportSnapshot {
  visibleWorldBounds: BBox;
  scale: number;
  dpr?: number;
}

export interface IngestBackdropOptions {
  filename?: string;
  assetId?: string;
  maxOverviewEdge?: number;
  tileSize?: number;
  overviewQuality?: number;
  tileQuality?: number;
  /** Logical canvas dimensions used to compute aspect-preserving `bounds` when `bounds` is omitted. */
  sceneWidth?: number;
  sceneHeight?: number;
  bounds?: BBox;
  calibratedUnitsPerLogicalUnit?: number;
  onProgress?: (stage: IngestProgressStage, percent: number) => void;
  /** Invoked incrementally as priority batches and pyramid levels finish slicing so UI sharpens immediately. */
  onPartialPyramid?: (
    partialMeta: ImageTilePyramidMeta,
    completedLevel: number,
    isComplete: boolean,
  ) => void;
  /** Optional live viewport supplier so zoomed-in visible tiles are sliced first (1-2s instant 1:1 sharpness). */
  getPriorityViewport?: () => PriorityViewportSnapshot | null;
}

/**
 * Computes aspect-ratio-preserving world bounds centered inside `[0, 0, sceneWidth, sceneHeight]`.
 * Prevents wide or tall maps (e.g. 14594×8322) from being stretched to 16:10.
 */
export function computeAspectFitBounds(
  imageWidth: number,
  imageHeight: number,
  sceneWidth: number,
  sceneHeight: number,
): BBox {
  const sw = Math.max(1, Number.isFinite(sceneWidth) ? sceneWidth : 1600);
  const sh = Math.max(1, Number.isFinite(sceneHeight) ? sceneHeight : 1000);
  const iw = Math.max(1, Number.isFinite(imageWidth) ? imageWidth : sw);
  const ih = Math.max(1, Number.isFinite(imageHeight) ? imageHeight : sh);

  const imgAspect = iw / ih;
  const sceneAspect = sw / sh;
  if (Math.abs(imgAspect - sceneAspect) <= 0.002) {
    return [0, 0, sw, sh];
  }

  let fitW = sw;
  let fitH = sh;
  if (imgAspect > sceneAspect) {
    fitW = sw;
    fitH = sw / imgAspect;
  } else {
    fitH = sh;
    fitW = sh * imgAspect;
  }
  const offsetX = (sw - fitW) * 0.5;
  const offsetY = (sh - fitH) * 0.5;
  return [
    Math.round(offsetX * 100) / 100,
    Math.round(offsetY * 100) / 100,
    Math.round((offsetX + fitW) * 100) / 100,
    Math.round((offsetY + fitH) * 100) / 100,
  ];
}

export interface IngestBackdropResult {
  assetRecord: AssetRecord;
  backdrop: BackdropImageConfig;
  overviewBlob: Blob;
  tilingPromise: Promise<ImageTilePyramidMeta>;
}

/* -------------------------------------------------------------------------- */
/* 1. Pure Headless Pyramid Planning & Visible Tile Selection                 */
/* -------------------------------------------------------------------------- */

/** Canonical per-level tile map key (`"col_row"`, e.g. `"0_0"`). */
export function makeTileKey(col: number, row: number): string {
  return `${col}_${row}`;
}

/**
 * Plans multi-resolution tile pyramid levels from `level 0` (lowest overview `<= maxBaseEdge`)
 * up to `maxZoomLevel` (full native `width x height` resolution).
 */
export function planTilePyramidLevels(
  width: number,
  height: number,
  tileSize = DEFAULT_TILE_SIZE,
  maxBaseEdge = DEFAULT_MAX_PYRAMID_BASE_EDGE,
): PlannedTilePyramidLevel[] {
  const safeW = Math.max(1, Math.round(width));
  const safeH = Math.max(1, Math.round(height));
  const safeTile = Math.max(64, Math.round(tileSize));
  const safeBase = Math.max(safeTile, Math.round(maxBaseEdge));

  const descending: Array<{ width: number; height: number }> = [{ width: safeW, height: safeH }];
  let curW = safeW;
  let curH = safeH;

  while (Math.max(curW, curH) > safeBase) {
    const nextW = Math.max(1, Math.ceil(curW / 2));
    const nextH = Math.max(1, Math.ceil(curH / 2));
    if (nextW === curW && nextH === curH) {
      break;
    }
    descending.push({ width: nextW, height: nextH });
    curW = nextW;
    curH = nextH;
  }

  descending.reverse();

  return descending.map((dim, idx) => ({
    level: idx,
    width: dim.width,
    height: dim.height,
    cols: Math.max(1, Math.ceil(dim.width / safeTile)),
    rows: Math.max(1, Math.ceil(dim.height / safeTile)),
    scale: dim.width / safeW,
  }));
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
    tiles[`${col},${row}`] ??
    tiles[`${level.level}_${col}_${row}`] ??
    tiles[`${level.level}/${col}/${row}`]
  );
}

function hasPopulatedTiles(level: ImageTilePyramidLevel): boolean {
  return level.tiles !== undefined && Object.keys(level.tiles).length > 0;
}

/**
 * Selects the optimal pyramid level for the current viewport scale & DPR and returns
 * ONLY the tiles intersecting `visibleWorldBounds` (expanded by a 1-tile prefetch margin),
 * sorted center-first for responsive progressive rendering.
 */
export function computeVisibleTiles(
  meta: ImageTilePyramidMeta,
  backdropBounds: BBox,
  visibleWorldBounds: BBox,
  viewportScale: number,
  devicePixelRatio = 1,
): VisibleTileSpec[] {
  if (!meta || !Array.isArray(meta.levels) || meta.levels.length === 0) {
    return [];
  }
  const tileSize = Math.max(64, Math.round(meta.tileSize || DEFAULT_TILE_SIZE));
  const [bx0, by0, bx1, by1] = backdropBounds;
  const [vx0, vy0, vx1, vy1] = visibleWorldBounds;
  const backdropW = bx1 - bx0;
  const backdropH = by1 - by0;

  if (
    !Number.isFinite(backdropW) ||
    !Number.isFinite(backdropH) ||
    backdropW <= 0 ||
    backdropH <= 0 ||
    !Number.isFinite(viewportScale) ||
    viewportScale <= 0
  ) {
    return [];
  }

  // World-space intersection between backdrop and visible viewport
  const ix0 = Math.max(bx0, vx0);
  const iy0 = Math.max(by0, vy0);
  const ix1 = Math.min(bx1, vx1);
  const iy1 = Math.min(by1, vy1);
  if (ix1 <= ix0 || iy1 <= iy0) {
    return [];
  }

  const dpr = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;
  const desiredMaxEdge = Math.max(backdropW, backdropH) * viewportScale * dpr;

  const sortedLevels = [...meta.levels].sort((a, b) => a.level - b.level);
  let targetIdx = sortedLevels.length - 1;
  for (let i = 0; i < sortedLevels.length; i += 1) {
    const maxDim = Math.max(sortedLevels[i].width, sortedLevels[i].height);
    if (maxDim >= desiredMaxEdge) {
      targetIdx = i;
      break;
    }
  }

  // If the ideal level isn't tiled yet, fall back cleanly to the closest populated level
  let chosenLevel: ImageTilePyramidLevel | null = sortedLevels[targetIdx];
  if (!hasPopulatedTiles(chosenLevel)) {
    chosenLevel = null;
    for (let offset = 1; offset < sortedLevels.length; offset += 1) {
      const lower = targetIdx - offset;
      if (lower >= 0 && hasPopulatedTiles(sortedLevels[lower])) {
        chosenLevel = sortedLevels[lower];
        break;
      }
      const upper = targetIdx + offset;
      if (upper < sortedLevels.length && hasPopulatedTiles(sortedLevels[upper])) {
        chosenLevel = sortedLevels[upper];
        break;
      }
    }
  }

  if (!chosenLevel) {
    return [];
  }

  const px0 = ((ix0 - bx0) / backdropW) * chosenLevel.width;
  const px1 = ((ix1 - bx0) / backdropW) * chosenLevel.width;
  const py0 = ((iy0 - by0) / backdropH) * chosenLevel.height;
  const py1 = ((iy1 - by0) / backdropH) * chosenLevel.height;

  // Include a 1-tile prefetch margin around the visible region
  const minCol = Math.max(0, Math.floor(px0 / tileSize) - 1);
  const maxCol = Math.min(chosenLevel.cols - 1, Math.floor(Math.max(0, px1 - 1e-6) / tileSize) + 1);
  const minRow = Math.max(0, Math.floor(py0 / tileSize) - 1);
  const maxRow = Math.min(chosenLevel.rows - 1, Math.floor(Math.max(0, py1 - 1e-6) / tileSize) + 1);

  const viewCenterX = (vx0 + vx1) * 0.5;
  const viewCenterY = (vy0 + vy1) * 0.5;

  const candidates: Array<{ spec: VisibleTileSpec; distSq: number }> = [];
  for (let row = minRow; row <= maxRow; row += 1) {
    const tilePy0 = row * tileSize;
    const tilePy1 = Math.min(chosenLevel.height, tilePy0 + tileSize);
    const wy0 = by0 + (tilePy0 / chosenLevel.height) * backdropH;
    const wy1 = by0 + (tilePy1 / chosenLevel.height) * backdropH;

    for (let col = minCol; col <= maxCol; col += 1) {
      const hash = lookupTileHash(chosenLevel, col, row);
      if (!hash) continue;

      const tilePx0 = col * tileSize;
      const tilePx1 = Math.min(chosenLevel.width, tilePx0 + tileSize);
      const wx0 = bx0 + (tilePx0 / chosenLevel.width) * backdropW;
      const wx1 = bx0 + (tilePx1 / chosenLevel.width) * backdropW;

      const cx = (wx0 + wx1) * 0.5;
      const cy = (wy0 + wy1) * 0.5;
      const dx = cx - viewCenterX;
      const dy = cy - viewCenterY;

      candidates.push({
        distSq: dx * dx + dy * dy,
        spec: {
          level: chosenLevel.level,
          col,
          row,
          key: `${chosenLevel.level}_${col}_${row}`,
          hash,
          worldBounds: [wx0, wy0, wx1, wy1],
        },
      });
    }
  }

  candidates.sort((a, b) => a.distSq - b.distSq);
  return candidates.map((c) => c.spec);
}

/* -------------------------------------------------------------------------- */
/* 2. LRU Tile Image Cache with Explicit `ImageBitmap.close()` GPU Disposal   */
/* -------------------------------------------------------------------------- */

function releaseDrawable(drawable: TileDrawable | undefined): void {
  if (!drawable) return;
  const maybeClosable = drawable as { close?: unknown };
  if (typeof maybeClosable.close === 'function') {
    try {
      (maybeClosable.close as () => void)();
    } catch {
      // Ignore already-closed bitmap errors
    }
  }
}

/**
 * Creates a bounded LRU cache for decoded `ImageBitmap` / `HTMLImageElement` tiles.
 * Evicting or clearing an entry automatically invokes `bitmap.close()` to free GPU VRAM.
 */
export function createTileImageCache(maxEntries = DEFAULT_TILE_CACHE_ENTRIES): TileImageCache {
  const limit = Math.max(1, Math.floor(maxEntries));
  const cache = new Map<string, TileDrawable>();
  const inflight = new Map<string, Promise<TileDrawable | null>>();

  const evictIfNeeded = (): void => {
    while (cache.size > limit) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = cache.get(oldestKey);
      cache.delete(oldestKey);
      releaseDrawable(oldest);
    }
  };

  const api: TileImageCache = {
    maxEntries: limit,

    get(key: string): TileDrawable | null {
      const existing = cache.get(key);
      if (!existing) return null;
      // Refresh LRU recency
      cache.delete(key);
      cache.set(key, existing);
      return existing;
    },

    set(key: string, image: TileDrawable): void {
      const prev = cache.get(key);
      if (prev && prev !== image) {
        releaseDrawable(prev);
      }
      cache.delete(key);
      cache.set(key, image);
      evictIfNeeded();
    },

    has(key: string): boolean {
      return cache.has(key);
    },

    delete(key: string): boolean {
      const prev = cache.get(key);
      if (!prev) return false;
      cache.delete(key);
      releaseDrawable(prev);
      return true;
    },

    clear(): void {
      for (const drawable of cache.values()) {
        releaseDrawable(drawable);
      }
      cache.clear();
      inflight.clear();
    },

    size(): number {
      return cache.size;
    },

    keys(): string[] {
      return Array.from(cache.keys());
    },

    async getOrLoad(
      key: string,
      loader: () => Promise<TileDrawable | null>,
    ): Promise<TileDrawable | null> {
      const cached = api.get(key);
      if (cached) return cached;

      const existingLoad = inflight.get(key);
      if (existingLoad) return existingLoad;

      const promise = Promise.resolve()
        .then(loader)
        .then((result) => {
          inflight.delete(key);
          if (result) {
            api.set(key, result);
          }
          return result;
        })
        .catch((err) => {
          inflight.delete(key);
          throw err;
        });

      inflight.set(key, promise);
      return promise;
    },
  };

  return api;
}

/* -------------------------------------------------------------------------- */
/* 3. Fast Binary Image Header Sniffer & Dimension Parser (Headless-Safe)     */
/* -------------------------------------------------------------------------- */

export interface SniffedImageHeader {
  mimeType: string;
  width: number;
  height: number;
}

function parseImageHeaderBytes(bytes: Uint8Array): SniffedImageHeader | null {
  if (bytes.byteLength < 12) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR
  if (
    bytes.byteLength >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    if (width > 0 && height > 0) {
      return { mimeType: 'image/png', width, height };
    }
  }

  // GIF: GIF87a / GIF89a
  if (
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    const width = view.getUint16(6, true);
    const height = view.getUint16(8, true);
    if (width > 0 && height > 0) {
      return { mimeType: 'image/gif', width, height };
    }
  }

  // WebP: RIFF....WEBP
  if (
    bytes.byteLength >= 30 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    const chunk = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
    if (chunk === 'VP8X') {
      const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
      const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
      if (width > 0 && height > 0) {
        return { mimeType: 'image/webp', width, height };
      }
    } else if (chunk === 'VP8 ' && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
      const width = view.getUint16(26, true) & 0x3fff;
      const height = view.getUint16(28, true) & 0x3fff;
      if (width > 0 && height > 0) {
        return { mimeType: 'image/webp', width, height };
      }
    } else if (chunk === 'VP8L' && bytes[20] === 0x2f) {
      const bits = view.getUint32(21, true);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >>> 14) & 0x3fff) + 1;
      if (width > 0 && height > 0) {
        return { mimeType: 'image/webp', width, height };
      }
    }
  }

  // JPEG: FF D8 ... SOF marker
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let pos = 2;
    while (pos + 9 < bytes.byteLength) {
      if (bytes[pos] !== 0xff) {
        pos += 1;
        continue;
      }
      while (pos < bytes.byteLength && bytes[pos] === 0xff) {
        pos += 1;
      }
      if (pos >= bytes.byteLength) break;
      const marker = bytes[pos];
      pos += 1;

      if (marker === 0xd9 || marker === 0xda) break; // EOI / SOS
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue; // Standalone markers
      if (pos + 2 > bytes.byteLength) break;

      const segLen = view.getUint16(pos, false);
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && pos + 7 <= bytes.byteLength) {
        const height = view.getUint16(pos + 3, false);
        const width = view.getUint16(pos + 5, false);
        if (width > 0 && height > 0) {
          return { mimeType: 'image/jpeg', width, height };
        }
      }
      if (segLen < 2) break;
      pos += segLen;
    }
  }

  // ISO BMFF AVIF: [4-byte boxSize]['ftyp'][4-byte majorBrand][4-byte minorVersion][compatibleBrands...]
  if (
    bytes.byteLength >= 16 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    const ftypSizeRaw = view.getUint32(0, false);
    const ftypEnd =
      ftypSizeRaw >= 16 ? Math.min(bytes.byteLength, ftypSizeRaw) : Math.min(bytes.byteLength, 64);
    const readFourCC = (offset: number): string =>
      String.fromCharCode(
        bytes[offset],
        bytes[offset + 1],
        bytes[offset + 2],
        bytes[offset + 3],
      );

    const majorBrand = readFourCC(8);
    let isAvifBrand = majorBrand === 'avif' || majorBrand === 'avis';
    let hasMif1 = majorBrand === 'mif1';
    for (let off = 16; off + 4 <= ftypEnd; off += 4) {
      const brand = readFourCC(off);
      if (brand === 'avif' || brand === 'avis') {
        isAvifBrand = true;
        break;
      }
      if (brand === 'mif1') {
        hasMif1 = true;
      }
    }

    if (isAvifBrand || hasMif1) {
      // Best-effort scan for ISO BMFF `ispe` (Image Spatial Extents) box in header sample:
      // [4-byte size]['ispe'][1-byte version][3-byte flags][4-byte uint32 width][4-byte uint32 height]
      let width = 0;
      let height = 0;
      for (let off = 12; off + 20 <= bytes.byteLength; off += 1) {
        if (
          bytes[off + 4] === 0x69 &&
          bytes[off + 5] === 0x73 &&
          bytes[off + 6] === 0x70 &&
          bytes[off + 7] === 0x65
        ) {
          const boxSize = view.getUint32(off, false);
          if (boxSize >= 20 && boxSize <= 64) {
            const candidateW = view.getUint32(off + 12, false);
            const candidateH = view.getUint32(off + 16, false);
            if (candidateW > 0 && candidateW <= 65536 && candidateH > 0 && candidateH <= 65536) {
              width = candidateW;
              height = candidateH;
              break;
            }
          }
        }
      }
      // Return detected AVIF MIME even when `width === 0` so browser native decode reads real dimensions
      return { mimeType: 'image/avif', width, height };
    }
  }

  return null;
}

export async function inspectImageBlobHeader(blob: Blob): Promise<SniffedImageHeader | null> {
  if (!blob || blob.size < 12) return null;
  const sampleSize = Math.min(blob.size, 65536);
  const buf = await blob.slice(0, sampleSize).arrayBuffer();
  return parseImageHeaderBytes(new Uint8Array(buf));
}

/* -------------------------------------------------------------------------- */
/* 4. Browser Canvas / ImageBitmap Encoding Helpers                           */
/* -------------------------------------------------------------------------- */

function createScratchCanvas(
  width: number,
  height: number,
): {
  canvas: OffscreenCanvas | HTMLCanvasElement;
  ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
} | null {
  if (typeof OffscreenCanvas === 'function') {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d');
    if (ctx) return { canvas, ctx };
  }
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (ctx) return { canvas, ctx };
  }
  return null;
}

async function canvasToEncodedBlob(
  canvas: OffscreenCanvas | HTMLCanvasElement,
  preferredMime: string,
  quality: number,
): Promise<Blob | null> {
  const candidates = [preferredMime, 'image/jpeg', 'image/png'];
  for (const mime of candidates) {
    try {
      if ('convertToBlob' in canvas && typeof canvas.convertToBlob === 'function') {
        const blob = await canvas.convertToBlob({ type: mime, quality });
        if (blob && blob.size > 0) {
          return blob;
        }
      } else if ('toBlob' in canvas && typeof canvas.toBlob === 'function') {
        const blob = await new Promise<Blob | null>((resolve) => {
          canvas.toBlob((res) => resolve(res), mime, quality);
        });
        if (blob && blob.size > 0) {
          return blob;
        }
      }
    } catch {
      // Try next fallback MIME type
    }
  }
  return null;
}

export function fitDimensionsWithinEdge(
  width: number,
  height: number,
  maxEdge: number,
): { width: number; height: number } {
  const safeW = Math.max(1, Math.round(width));
  const safeH = Math.max(1, Math.round(height));
  const longest = Math.max(safeW, safeH);
  if (longest <= maxEdge) {
    return { width: safeW, height: safeH };
  }
  const scale = maxEdge / longest;
  return {
    width: Math.max(1, Math.round(safeW * scale)),
    height: Math.max(1, Math.round(safeH * scale)),
  };
}

/**
 * Downscales & re-encodes an image `Blob` to a lightweight WebP (fallback JPEG) within `maxEdge`.
 * Returns `null` cleanly in headless runtimes where browser Canvas / `createImageBitmap` are absent.
 */
export async function encodeImageBlobToWebp(
  file: Blob,
  options?: { maxEdge?: number; quality?: number; knownWidth?: number; knownHeight?: number },
): Promise<{ blob: Blob; width: number; height: number } | null> {
  if (typeof createImageBitmap !== 'function') {
    return null;
  }

  const maxEdge = Math.max(64, Math.round(options?.maxEdge ?? DEFAULT_MAX_OVERVIEW_EDGE));
  const quality = Math.min(1, Math.max(0.1, options?.quality ?? 0.85));

  let targetW = options?.knownWidth ?? 0;
  let targetH = options?.knownHeight ?? 0;
  let bitmap: ImageBitmap | null = null;

  try {
    if (targetW > 0 && targetH > 0) {
      const fitted = fitDimensionsWithinEdge(targetW, targetH, maxEdge);
      targetW = fitted.width;
      targetH = fitted.height;
      try {
        bitmap = await createImageBitmap(file, {
          resizeWidth: targetW,
          resizeHeight: targetH,
          resizeQuality: 'high',
        });
      } catch {
        bitmap = await createImageBitmap(file);
      }
    } else {
      bitmap = await createImageBitmap(file);
      const fitted = fitDimensionsWithinEdge(bitmap.width, bitmap.height, maxEdge);
      targetW = fitted.width;
      targetH = fitted.height;
    }

    const scratch = createScratchCanvas(targetW, targetH);
    if (!scratch) {
      return null;
    }

    scratch.ctx.clearRect(0, 0, targetW, targetH);
    scratch.ctx.drawImage(bitmap, 0, 0, targetW, targetH);
    const encoded = await canvasToEncodedBlob(scratch.canvas, 'image/webp', quality);
    if (!encoded) return null;

    return { blob: encoded, width: targetW, height: targetH };
  } catch {
    return null;
  } finally {
    releaseDrawable(bitmap ?? undefined);
  }
}

function yieldToMainThread(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

/* -------------------------------------------------------------------------- */
/* 5. Three-Stage Progressive Backdrop Ingest Pipeline                        */
/* -------------------------------------------------------------------------- */

function decodeDimensionsWithHtmlImage(
  file: Blob,
): Promise<{ width: number; height: number } | null> {
  if (
    typeof Image !== 'function' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new Image();
    const finish = (res: { width: number; height: number } | null) => {
      try {
        URL.revokeObjectURL(objectUrl);
      } catch {
        // Ignore revoke errors
      }
      resolve(res);
    };
    img.onload = () => {
      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      finish(w > 0 && h > 0 ? { width: w, height: h } : null);
    };
    img.onerror = () => finish(null);
    img.src = objectUrl;
  });
}

function inferMimeFromFilename(filename?: string): string {
  if (!filename) return '';
  const ext = filename.split('.').pop()?.toLowerCase().trim() ?? '';
  if (ext === 'avif') return 'image/avif';
  if (ext === 'png') return 'image/png';
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'gif') return 'image/gif';
  return '';
}

async function detectImageDimensionsAndMime(
  file: Blob,
  filename?: string,
  preDecodedBitmap?: ImageBitmap | null,
): Promise<{ mimeType: string; width: number; height: number }> {
  const sniffed = await inspectImageBlobHeader(file);
  const declaredMime = (file.type || '').toLowerCase().split(';')[0].trim();
  const mimeType = sniffed?.mimeType || declaredMime || inferMimeFromFilename(filename);

  if (!mimeType || !ALLOWED_BACKDROP_MIME_TYPES.has(mimeType)) {
    throw new StorageAdapterError(
      'INVALID_ASSET',
      `不支持的底图格式 "${mimeType || 'unknown'}"，仅允许安全位图格式（PNG / JPEG / WebP / AVIF / GIF）。`,
    );
  }

  if (sniffed && sniffed.width > 0 && sniffed.height > 0) {
    return { mimeType, width: sniffed.width, height: sniffed.height };
  }

  if (preDecodedBitmap && preDecodedBitmap.width > 0 && preDecodedBitmap.height > 0) {
    return { mimeType, width: preDecodedBitmap.width, height: preDecodedBitmap.height };
  }

  if (typeof createImageBitmap === 'function') {
    let bitmap: ImageBitmap | null = null;
    try {
      bitmap = await createImageBitmap(file);
      if (bitmap.width > 0 && bitmap.height > 0) {
        return { mimeType, width: bitmap.width, height: bitmap.height };
      }
    } catch {
      // Fall through to HTMLImageElement fallback (handles browser edge cases on AVIF / large images)
    } finally {
      releaseDrawable(bitmap ?? undefined);
    }
  }

  const htmlDims = await decodeDimensionsWithHtmlImage(file);
  if (htmlDims && htmlDims.width > 0 && htmlDims.height > 0) {
    return { mimeType, width: htmlDims.width, height: htmlDims.height };
  }

  throw new StorageAdapterError(
    'INVALID_ASSET',
    '无法读取底图尺寸，文件可能已损坏或当前浏览器不支持该 PNG / JPEG / WebP / AVIF / GIF 图像。',
  );
}

async function encodeOverviewFromBitmapOrFile(
  file: Blob,
  sharedSourceBitmap: ImageBitmap | null,
  knownWidth: number,
  knownHeight: number,
  maxEdge: number,
  quality: number,
): Promise<{ blob: Blob; width: number; height: number } | null> {
  if (sharedSourceBitmap) {
    const fitted = fitDimensionsWithinEdge(knownWidth, knownHeight, maxEdge);
    const scratch = createScratchCanvas(fitted.width, fitted.height);
    if (scratch) {
      scratch.ctx.imageSmoothingEnabled = true;
      if ('imageSmoothingQuality' in scratch.ctx) {
        scratch.ctx.imageSmoothingQuality = 'high';
      }
      scratch.ctx.clearRect(0, 0, fitted.width, fitted.height);
      scratch.ctx.drawImage(sharedSourceBitmap, 0, 0, fitted.width, fitted.height);
      const encoded = await canvasToEncodedBlob(scratch.canvas, 'image/webp', quality);
      if (encoded) {
        return { blob: encoded, width: fitted.width, height: fitted.height };
      }
    }
  }
  return encodeImageBlobToWebp(file, {
    maxEdge,
    quality,
    knownWidth,
    knownHeight,
  });
}

function pickPriorityCoordsForLevel(
  lvl: ImageTilePyramidLevel,
  tileSize: number,
  backdropBounds: BBox,
  vp: PriorityViewportSnapshot,
): Array<{ col: number; row: number }> {
  const [bx0, by0, bx1, by1] = backdropBounds;
  const [vx0, vy0, vx1, vy1] = vp.visibleWorldBounds;
  const bw = bx1 - bx0;
  const bh = by1 - by0;
  if (bw <= 0 || bh <= 0) return [];
  const ix0 = Math.max(bx0, vx0);
  const iy0 = Math.max(by0, vy0);
  const ix1 = Math.min(bx1, vx1);
  const iy1 = Math.min(by1, vy1);
  if (ix1 <= ix0 || iy1 <= iy0) return [];

  const px0 = ((ix0 - bx0) / bw) * lvl.width;
  const px1 = ((ix1 - bx0) / bw) * lvl.width;
  const py0 = ((iy0 - by0) / bh) * lvl.height;
  const py1 = ((iy1 - by0) / bh) * lvl.height;

  const minCol = Math.max(0, Math.floor(px0 / tileSize));
  const maxCol = Math.min(lvl.cols - 1, Math.floor(Math.max(0, px1 - 1e-6) / tileSize));
  const minRow = Math.max(0, Math.floor(py0 / tileSize));
  const maxRow = Math.min(lvl.rows - 1, Math.floor(Math.max(0, py1 - 1e-6) / tileSize));

  const centerCol = ((px0 + px1) * 0.5) / tileSize;
  const centerRow = ((py0 + py1) * 0.5) / tileSize;
  const coords: Array<{ col: number; row: number; distSq: number }> = [];
  for (let row = minRow; row <= maxRow; row += 1) {
    for (let col = minCol; col <= maxCol; col += 1) {
      if (lvl.tiles[makeTileKey(col, row)]) continue;
      const dx = col + 0.5 - centerCol;
      const dy = row + 0.5 - centerRow;
      coords.push({ col, row, distSq: dx * dx + dy * dy });
    }
  }
  coords.sort((a, b) => a.distSq - b.distSq);
  return coords.map(({ col, row }) => ({ col, row }));
}

function pickIdealLevelIndex(
  levels: ImageTilePyramidLevel[],
  backdropBounds: BBox,
  vp: PriorityViewportSnapshot,
): number {
  const bw = Math.max(1, backdropBounds[2] - backdropBounds[0]);
  const bh = Math.max(1, backdropBounds[3] - backdropBounds[1]);
  const dpr = vp.dpr && Number.isFinite(vp.dpr) && vp.dpr > 0 ? vp.dpr : 1;
  const desiredW = bw * vp.scale * dpr;
  const desiredH = bh * vp.scale * dpr;
  for (let i = 0; i < levels.length; i += 1) {
    if (levels[i].width >= desiredW && levels[i].height >= desiredH) {
      return i;
    }
  }
  return Math.max(0, levels.length - 1);
}

async function slicePyramidInBackground(
  file: Blob,
  nativeWidth: number,
  nativeHeight: number,
  tilePyramid: ImageTilePyramidMeta,
  backdropBounds: BBox,
  overviewHash: string,
  blobStore: BinaryBlobStore,
  tileQuality: number,
  initialSharedBitmap: ImageBitmap | null,
  onProgress?: (stage: IngestProgressStage, percent: number) => void,
  onPartialPyramid?: (
    partialMeta: ImageTilePyramidMeta,
    completedLevel: number,
    isComplete: boolean,
  ) => void,
  getPriorityViewport?: () => PriorityViewportSnapshot | null,
): Promise<ImageTilePyramidMeta> {
  // Yield one microtask so `ingestBackdropImage` always resolves before the first `onPartialPyramid` fires.
  await Promise.resolve();

  const totalTiles = tilePyramid.levels.reduce((sum, lvl) => sum + lvl.cols * lvl.rows, 0);
  const tileSize = tilePyramid.tileSize;

  // Headless fallback (e.g. Node unit tests without Canvas / createImageBitmap)
  if (typeof createImageBitmap !== 'function') {
    if (
      tilePyramid.levels.length === 1 &&
      tilePyramid.levels[0].cols === 1 &&
      tilePyramid.levels[0].rows === 1
    ) {
      tilePyramid.levels[0].tiles[makeTileKey(0, 0)] = overviewHash;
    }
    const finalSnapshot = clonePyramidMeta(tilePyramid);
    onPartialPyramid?.(finalSnapshot, tilePyramid.maxZoomLevel, true);
    onProgress?.('done', 100);
    return finalSnapshot;
  }

  const scratch = createScratchCanvas(tileSize, tileSize);
  if (!scratch) {
    releaseDrawable(initialSharedBitmap ?? undefined);
    const finalSnapshot = clonePyramidMeta(tilePyramid);
    onPartialPyramid?.(finalSnapshot, tilePyramid.maxZoomLevel, true);
    onProgress?.('done', 100);
    return finalSnapshot;
  }

  let completedTiles = 0;
  let sharedSourceBitmap: ImageBitmap | null = initialSharedBitmap;
  let singleDecodeFailed = false;
  let supportsSubRectCrop = true;

  // Prefer ONE single full decode upfront (300x faster than decoding a 76MB file per tile!).
  // Only if GPU/VRAM rejects single full decode do we fall back to sub-rect crop decoding.
  if (!sharedSourceBitmap) {
    try {
      sharedSourceBitmap = await createImageBitmap(file);
    } catch {
      singleDecodeFailed = true;
    }
  }

  const sliceSingleTile = async (
    lvl: ImageTilePyramidLevel,
    col: number,
    row: number,
  ): Promise<boolean> => {
    const key = makeTileKey(col, row);
    if (lvl.tiles[key]) {
      return false;
    }

    const scaleX = nativeWidth / lvl.width;
    const scaleY = nativeHeight / lvl.height;
    const tileW = Math.min(tileSize, lvl.width - col * tileSize);
    const tileH = Math.min(tileSize, lvl.height - row * tileSize);
    const sx = Math.floor(col * tileSize * scaleX);
    const sy = Math.floor(row * tileSize * scaleY);
    const sw = Math.max(1, Math.min(nativeWidth - sx, Math.ceil(tileW * scaleX)));
    const sh = Math.max(1, Math.min(nativeHeight - sy, Math.ceil(tileH * scaleY)));

    if (scratch.canvas.width !== tileW || scratch.canvas.height !== tileH) {
      scratch.canvas.width = tileW;
      scratch.canvas.height = tileH;
    }
    scratch.ctx.imageSmoothingEnabled = true;
    if ('imageSmoothingQuality' in scratch.ctx) {
      scratch.ctx.imageSmoothingQuality = 'high';
    }
    scratch.ctx.clearRect(0, 0, tileW, tileH);

    let drew = false;
    if (sharedSourceBitmap) {
      scratch.ctx.drawImage(sharedSourceBitmap, sx, sy, sw, sh, 0, 0, tileW, tileH);
      drew = true;
    } else if (singleDecodeFailed && supportsSubRectCrop) {
      let cropBitmap: ImageBitmap | null = null;
      try {
        cropBitmap = await createImageBitmap(file, sx, sy, sw, sh, {
          resizeWidth: tileW,
          resizeHeight: tileH,
          resizeQuality: 'high',
        });
        scratch.ctx.drawImage(cropBitmap, 0, 0, tileW, tileH);
        drew = true;
      } catch {
        supportsSubRectCrop = false;
      } finally {
        releaseDrawable(cropBitmap ?? undefined);
      }
    }

    if (!drew) {
      return false;
    }

    const tileBlob = await canvasToEncodedBlob(scratch.canvas, 'image/webp', tileQuality);
    if (tileBlob) {
      const tileHash = await computeBlobHash(tileBlob);
      await blobStore.putBlob(tileHash, tileBlob, {
        mimeType: tileBlob.type || 'image/webp',
        purpose: 'tile',
        width: tileW,
        height: tileH,
        byteSize: tileBlob.size,
      });
      lvl.tiles[key] = tileHash;
    }

    completedTiles += 1;
    if (totalTiles > 0) {
      const pct = Math.min(99, 50 + Math.round((completedTiles / totalTiles) * 49));
      onProgress?.('tiling', pct);
    }
    return true;
  };

  const runPriorityViewportBurst = async (): Promise<void> => {
    if (!getPriorityViewport) return;
    const vp = getPriorityViewport();
    if (!vp || !Number.isFinite(vp.scale) || vp.scale <= 1.05) return;

    const idealIdx = pickIdealLevelIndex(tilePyramid.levels, backdropBounds, vp);
    const idealLvl = tilePyramid.levels[idealIdx];
    if (!idealLvl) return;

    const priorityCoords = pickPriorityCoordsForLevel(idealLvl, tileSize, backdropBounds, vp);
    if (priorityCoords.length === 0) return;

    let slicedInBurst = 0;
    // Cap burst to 16 visible tiles so zoomed region snaps sharp immediately (<1s)
    const burstLimit = Math.min(priorityCoords.length, 16);
    for (let i = 0; i < burstLimit; i += 1) {
      const { col, row } = priorityCoords[i];
      const didSlice = await sliceSingleTile(idealLvl, col, row);
      if (didSlice) {
        slicedInBurst += 1;
        if (slicedInBurst % 4 === 0) {
          await yieldToMainThread();
        }
      }
    }
    if (slicedInBurst > 0) {
      onPartialPyramid?.(clonePyramidMeta(tilePyramid), idealLvl.level, false);
    }
  };

  try {
    // Pass 0: If user is already zoomed in, immediately sharpen their visible viewport first
    await runPriorityViewportBurst();

    // Pass 1: Slice progressively from Level 0 -> Level 1 -> ... -> highest native level
    for (const lvl of tilePyramid.levels) {
      let sinceLastPartial = 0;
      for (let row = 0; row < lvl.rows; row += 1) {
        for (let col = 0; col < lvl.cols; col += 1) {
          // Periodically check if user zoomed into a high-res region and prioritize it
          if (sinceLastPartial > 0 && sinceLastPartial % 8 === 0) {
            await runPriorityViewportBurst();
          }

          const didSlice = await sliceSingleTile(lvl, col, row);
          if (!didSlice) continue;

          sinceLastPartial += 1;
          if (completedTiles % 4 === 0) {
            await yieldToMainThread();
          }
          if (sinceLastPartial >= 12) {
            sinceLastPartial = 0;
            onPartialPyramid?.(clonePyramidMeta(tilePyramid), lvl.level, false);
          }
        }
      }
      // Emit immediately on every completed level so canvas steps up in sharpness!
      onPartialPyramid?.(clonePyramidMeta(tilePyramid), lvl.level, false);
      await yieldToMainThread();
    }
  } finally {
    releaseDrawable(sharedSourceBitmap ?? undefined);
  }

  const finalSnapshot = clonePyramidMeta(tilePyramid);
  onPartialPyramid?.(finalSnapshot, tilePyramid.maxZoomLevel, true);
  onProgress?.('done', 100);
  return finalSnapshot;
}

function clonePyramidMeta(meta: ImageTilePyramidMeta): ImageTilePyramidMeta {
  return {
    tileSize: meta.tileSize,
    maxZoomLevel: meta.maxZoomLevel,
    overviewHash: meta.overviewHash,
    overviewWidth: meta.overviewWidth,
    overviewHeight: meta.overviewHeight,
    levels: meta.levels.map((lvl) => ({
      level: lvl.level,
      width: lvl.width,
      height: lvl.height,
      cols: lvl.cols,
      rows: lvl.rows,
      tiles: { ...lvl.tiles },
    })),
  };
}

/**
 * Three-stage progressive super-HD backdrop image ingestion pipeline:
 *  1. Reads image dimensions & SHA-256 content hash, persists original lossless `Blob` into `blobStore`.
 *  2. Generates a fast <=2048px WebP/JPEG overview `Blob` and returns immediately so the UI renders in <1s.
 *  3. Launches non-blocking background slicing (`tilingPromise`) into 512x512 tiles stored in `blobStore`.
 *
 * The returned `AssetRecord` NEVER embeds large Base64 `dataUrl` payloads.
 */
export async function ingestBackdropImage(
  file: Blob,
  blobStore: BinaryBlobStore,
  options?: IngestBackdropOptions,
): Promise<IngestBackdropResult> {
  if (!file || typeof file.size !== 'number' || file.size <= 0) {
    throw new StorageAdapterError('INVALID_ASSET', '底图文件内容为空，无法导入。');
  }

  const maxOverviewEdge = Math.max(
    256,
    Math.round(options?.maxOverviewEdge ?? DEFAULT_MAX_OVERVIEW_EDGE),
  );
  const tileSize = Math.max(64, Math.round(options?.tileSize ?? DEFAULT_TILE_SIZE));
  const overviewQuality = options?.overviewQuality ?? DEFAULT_OVERVIEW_QUALITY;
  const tileQuality = options?.tileQuality ?? DEFAULT_TILE_QUALITY;
  const onProgress = options?.onProgress;
  const onPartialPyramid = options?.onPartialPyramid;
  const getPriorityViewport = options?.getPriorityViewport;

  const filename =
    options?.filename ??
    ('name' in file && typeof (file as { name?: unknown }).name === 'string'
      ? (file as { name: string }).name
      : undefined);

  // Stage 1: Single upfront decode (if browser supports it) + metadata + hash + lossless raw blob persistence
  onProgress?.('reading', 5);
  let sharedSourceBitmap: ImageBitmap | null = null;
  if (typeof createImageBitmap === 'function') {
    try {
      sharedSourceBitmap = await createImageBitmap(file);
    } catch {
      sharedSourceBitmap = null;
    }
  }

  let mimeType: string;
  let width: number;
  let height: number;
  try {
    const detected = await detectImageDimensionsAndMime(file, filename, sharedSourceBitmap);
    mimeType = detected.mimeType;
    width = detected.width;
    height = detected.height;
  } catch (err) {
    releaseDrawable(sharedSourceBitmap ?? undefined);
    throw err;
  }

  const hash = await computeBlobHash(file);

  await blobStore.putBlob(hash, file, {
    mimeType,
    purpose: 'backdrop',
    width,
    height,
    filename,
    byteSize: file.size,
  });
  onProgress?.('reading', 25);

  // Stage 2: Fast <=2560px high-quality overview generation reusing the single decoded source bitmap
  onProgress?.('overview', 30);
  const encodedOverview = await encodeOverviewFromBitmapOrFile(
    file,
    sharedSourceBitmap,
    width,
    height,
    maxOverviewEdge,
    overviewQuality,
  );

  const overviewBlob = encodedOverview ? encodedOverview.blob : file;
  const overviewWidth = encodedOverview ? encodedOverview.width : width;
  const overviewHeight = encodedOverview ? encodedOverview.height : height;
  const overviewHash = encodedOverview ? await computeBlobHash(overviewBlob) : hash;

  if (overviewHash !== hash) {
    await blobStore.putBlob(overviewHash, overviewBlob, {
      mimeType: overviewBlob.type || 'image/webp',
      purpose: 'thumbnail',
      width: overviewWidth,
      height: overviewHeight,
      byteSize: overviewBlob.size,
    });
  }

  const planned = planTilePyramidLevels(width, height, tileSize, DEFAULT_MAX_PYRAMID_BASE_EDGE);
  const tilePyramid: ImageTilePyramidMeta = {
    tileSize,
    maxZoomLevel: Math.max(0, planned.length - 1),
    overviewHash,
    overviewWidth,
    overviewHeight,
    levels: planned.map((lvl) => ({
      level: lvl.level,
      width: lvl.width,
      height: lvl.height,
      cols: lvl.cols,
      rows: lvl.rows,
      tiles: {},
    })),
  };

  // Preserve original image aspect ratio inside logical canvas bounds when explicit bounds aren't provided
  const resolvedBounds: BBox | undefined =
    options?.bounds ??
    (options?.sceneWidth && options?.sceneHeight
      ? computeAspectFitBounds(width, height, options.sceneWidth, options.sceneHeight)
      : computeAspectFitBounds(width, height, 1600, 1000));

  const assetId = options?.assetId ?? `backdrop_${hash.slice(0, 12)}`;
  const assetRecord: AssetRecord = {
    id: assetId,
    mimeType,
    filename,
    purpose: 'backdrop',
    width,
    height,
    byteSize: file.size,
    hash,
    tilePyramid,
  };

  let previewUrl: string | undefined;
  if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    try {
      previewUrl = URL.createObjectURL(overviewBlob);
    } catch {
      previewUrl = undefined;
    }
  }

  const backdrop: BackdropImageConfig = {
    assetId,
    hash,
    mimeType,
    width,
    height,
    byteSize: file.size,
    opacity: 1,
    brightness: 1,
    ...(resolvedBounds ? { bounds: resolvedBounds } : {}),
    ...(options?.calibratedUnitsPerLogicalUnit !== undefined
      ? { calibratedUnitsPerLogicalUnit: options.calibratedUnitsPerLogicalUnit }
      : {}),
    tilePyramid,
    ...(previewUrl ? { previewUrl } : {}),
  };

  onProgress?.('overview', 50);

  // Stage 3: Async non-blocking background 512px pyramid slicing (reusing single decoded bitmap + progressive emit)
  const tilingPromise = slicePyramidInBackground(
    file,
    width,
    height,
    tilePyramid,
    resolvedBounds ?? [0, 0, 1600, 1000],
    overviewHash,
    blobStore,
    tileQuality,
    sharedSourceBitmap,
    onProgress,
    onPartialPyramid,
    getPriorityViewport,
  );

  return {
    assetRecord,
    backdrop,
    overviewBlob,
    tilingPromise,
  };
}
