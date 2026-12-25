/**
 * World Map Studio — AI Visual Map Extraction, 1:1 Lossless Chunking & Incremental Merge Engine
 *
 * Pure TypeScript, zero React / third-party dependencies.
 * All pure math, ZIP packaging, prompt generation, tolerant JSON parsing, and batch-merge
 * planning functions are 100% Node/headless-safe for deterministic unit testing.
 *
 * Implements Shared Contract #74 ③:
 *  - `planAiLosslessGridChunks`       : Auto-plans 1:1 lossless native-pixel grid chunks (~3000–4000px, 8% overlap)
 *  - `renderRuledReferenceImage`      : Draws 1:1 lossless crops (or macro overview when maxOutputEdge is set) with global coordinate rulers
 *  - `exportAiChunksZip`              : Zero-dependency PKZIP STORE packager reusing `crc32Update` from `zipArchive.ts`
 *  - `buildAiExtractionPrompt`        : Generates structured Chinese prompts for Gemini / GPT / Claude with optional worldbook hints
 *  - `parseAiMapExtractResponse`      : Fault-tolerant, prototype-safe JSON extractor & validator against worldBounds
 *  - `planAiExtractMergeMutations`    : Builds a single atomic `world:batch` mutation with name/proximity deduplication & `locked` preservation
 */

import type {
  GeographySculptInput,
  GeographySculptMacroSlope,
  SculptBiomeZone,
  SculptElevationAnchor,
  SculptElevationAnchorKind,
} from '../engine';
import { subtractRealmOverlap } from '../engine/polygonBoolean';
import {
  ALL_BIOME_IDS,
  ALL_REALM_TYPES,
  ALL_ROUTE_KINDS,
  ALL_SETTLEMENT_KINDS,
  type BBox,
  type BiomeId,
  type ExtensionMap,
  type MapDocumentV1,
  type RealmType,
  type RenderScene,
  type RouteCreateMutation,
  type RouteKind,
  type SettlementKind,
  type SingleWorldMutation,
  type Vec2,
  type WorldBatchMutation,
} from '../schema';
import { ZIP_METHOD_STORE, crc32Update } from './zipArchive';

/* -------------------------------------------------------------------------- */
/* 1. Public Contract Types & Constants                                       */
/* -------------------------------------------------------------------------- */

export const AI_REFERENCE_RULER_MARGIN_PX = 64;
export const DEFAULT_AI_TARGET_CHUNK_PX = 3650;
export const DEFAULT_AI_SINGLE_CHUNK_MAX_PX = 3600;
export const DEFAULT_AI_OVERLAP_RATIO = 0.08;
export const DEFAULT_AI_PROXIMITY_THRESHOLD = 24;
export const DEFAULT_AI_DIRECT_MIME_TYPE = 'image/jpeg' as const;
export const DEFAULT_AI_DIRECT_QUALITY = 0.92;
export const DEFAULT_AI_MAX_IMAGE_BYTES = Math.round(4.5 * 1024 * 1024); // 4.5 MiB (~6 MiB after Base64)
export const AI_QUALITY_FALLBACK_LADDER: readonly number[] = [0.92, 0.86, 0.8, 0.72];

export type AiReferenceImageMimeType = 'image/png' | 'image/jpeg' | 'image/webp';

export interface RenderRuledReferenceImageOptions {
  title?: string;
  maxOutputEdge?: number;
  gridDivisions?: number;
  /** Output image encoding MIME type (defaults to lossless `'image/png'` for manual downloads). */
  mimeType?: AiReferenceImageMimeType;
  /** Initial lossy encoding quality for JPEG/WebP (`0.1..1.0`, defaults to `0.92`). */
  quality?: number;
  /**
   * Optional byte-size ceiling (e.g. `4.5 MiB` for direct AI API upload).
   * For JPEG/WebP, steps quality down (`0.92 -> 0.86 -> 0.80 -> 0.72`) while preserving 1:1 pixels.
   * Only macro overviews (where `maxOutputEdge` is explicitly set) may further step down edge size.
   */
  maxBytes?: number;
}

const AI_REALM_COLOR_PALETTE: readonly string[] = [
  '#C85A53',
  '#4A7C9B',
  '#6E9460',
  '#C99746',
  '#846699',
  '#4F9389',
  '#B8744B',
  '#5A6BA3',
  '#9C8B4E',
  '#A65F7D',
  '#5D8C6D',
  '#C27D68',
  '#6989A8',
  '#9E6B55',
  '#7D8F52',
  '#7C6D8A',
];

export interface AiExtractedRealm {
  name: string;
  type?: RealmType;
  color?: string;
  /** Primary boundary polygon in global logical world coordinates. */
  polygon?: Vec2[];
  /** Optional multi-polygon rings (e.g. islands/exclaves) in global logical world coordinates. */
  polygons?: Vec2[][];
  summary?: string;
}

export interface AiExtractedProvince {
  name: string;
  realmName?: string;
  color?: string;
  /** Primary boundary polygon in global logical world coordinates. */
  polygon?: Vec2[];
  /** Optional multi-polygon rings in global logical world coordinates. */
  polygons?: Vec2[][];
  summary?: string;
}

export interface AiExtractedSettlement {
  name: string;
  kind?: SettlementKind;
  position: Vec2;
  realmName?: string;
  importance?: number;
  population?: number;
  summary?: string;
}

export interface AiExtractedRoute {
  name?: string;
  kind?: RouteKind;
  fromName?: string;
  toName?: string;
  waypoints?: Vec2[];
  summary?: string;
}

export interface AiMapExtractPayload {
  realms: AiExtractedRealm[];
  provinces?: AiExtractedProvince[];
  settlements: AiExtractedSettlement[];
  routes: AiExtractedRoute[];
}

export interface AiRoadPassSettlementSummary {
  name: string;
  kind?: SettlementKind;
  position: Vec2;
  realmName?: string;
}

export interface AiGridChunkSpec {
  chunkId: string;
  row: number;
  col: number;
  rows: number;
  cols: number;
  label: string;
  /** Exact 1:1 native pixel crop `[sx, sy, sw, sh]` on the source image. */
  pixelRect: [number, number, number, number];
  /** Exact global logical world bounds `[minX, minY, maxX, maxY]` covered by this chunk. */
  worldBounds: BBox;
}

export interface AiExtractParseStats {
  realmCount: number;
  provinceCount: number;
  settlementCount: number;
  routeCount: number;
  polygonCount: number;
  droppedCount: number;
}

export type AiExtractParseResult =
  | {
      ok: true;
      payload: AiMapExtractPayload;
      warnings: string[];
      stats: AiExtractParseStats;
    }
  | {
      ok: false;
      error: string;
      warnings: string[];
    };

export interface AiExtractMergeStats {
  realmsCreated: number;
  realmsUpdated: number;
  realmPolygonsAdded: number;
  provincesCreated: number;
  provincesUpdated: number;
  provincePolygonsAdded: number;
  settlementsCreated: number;
  settlementsUpdated: number;
  settlementsSkippedLocked: number;
  settlementsSkippedDuplicate: number;
  routesCreated: number;
  routesSkippedDuplicate: number;
  routesSkippedInvalid: number;
}

export interface ParseAiMapExtractOptions {
  /** Optional chunk global world bounds for detecting & remapping chunk-local coordinates. */
  chunkBounds?: BBox;
}

export interface PlanAiExtractMergeOptions {
  proximityThreshold?: number;
  /** Optional chunk global world bounds for HD concave bay refinement & local coord validation. */
  chunkBounds?: BBox;
  /** True for Step 0 macro overview; false/omitted alongside `chunkBounds` refines HD chunk bounds. */
  isMacro?: boolean;
}

export interface AiExtractMergePlan {
  mutation: WorldBatchMutation;
  stats: AiExtractMergeStats;
  warnings: string[];
  summary: string;
}

/* -------------------------------------------------------------------------- */
/* 2. Pure Math & Compass Grid Helpers                                        */
/* -------------------------------------------------------------------------- */

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function normalizeBBox(bounds: BBox): BBox {
  const x0 = Number.isFinite(bounds[0]) ? bounds[0] : 0;
  const y0 = Number.isFinite(bounds[1]) ? bounds[1] : 0;
  const x1 = Number.isFinite(bounds[2]) ? bounds[2] : 1600;
  const y1 = Number.isFinite(bounds[3]) ? bounds[3] : 1000;
  const minX = Math.min(x0, x1);
  const maxX = Math.max(x0, x1);
  const minY = Math.min(y0, y1);
  const maxY = Math.max(y0, y1);
  return [
    minX,
    minY,
    maxX > minX ? maxX : minX + 1,
    maxY > minY ? maxY : minY + 1,
  ];
}

function describeGridCompass(
  row: number,
  col: number,
  rows: number,
  cols: number,
): string {
  if (rows === 1 && cols === 1) return '全图';

  const vDir =
    rows === 1
      ? ''
      : row === 0
        ? '北'
        : row === rows - 1
          ? '南'
          : '中';

  const hDir =
    cols === 1
      ? ''
      : col === 0
        ? '西'
        : col === cols - 1
          ? '东'
          : '中';

  if (!vDir) return hDir === '中' ? '中部' : `${hDir}部`;
  if (!hDir) return vDir === '中' ? '中部' : `${vDir}部`;
  if (vDir === '中' && hDir === '中') return '中央';
  if (vDir === '中') return `中${hDir}`;
  if (hDir === '中') return `中${vDir}`;
  return `${hDir}${vDir}`;
}

/**
 * Automatically plans 1:1 lossless native-pixel grid chunks for ultra-HD maps.
 *
 * - Images <= 3600px on both sides stay as a single `1×1` chunk.
 * - Larger maps (e.g. 8K -> `3×2`, 14K -> `4×3`) are split into ~3000–4000px chunks
 *   with an 8% default overlap margin so border place names are never sliced in half.
 * - Each chunk records its exact native `pixelRect` and its global `worldBounds`.
 */
export function planAiLosslessGridChunks(
  nativeWidth: number,
  nativeHeight: number,
  backdropBounds: BBox,
  options?: { targetChunkPx?: number; overlapRatio?: number },
): AiGridChunkSpec[] {
  const safeW = Math.max(1, Math.round(Number.isFinite(nativeWidth) ? nativeWidth : 1));
  const safeH = Math.max(1, Math.round(Number.isFinite(nativeHeight) ? nativeHeight : 1));
  const [bx0, by0, bx1, by1] = normalizeBBox(backdropBounds);
  const bw = bx1 - bx0;
  const bh = by1 - by0;

  const hasExplicitTarget =
    options?.targetChunkPx !== undefined &&
    Number.isFinite(options.targetChunkPx) &&
    options.targetChunkPx > 0;
  const targetPx = hasExplicitTarget
    ? Math.max(256, Math.round(options.targetChunkPx!))
    : DEFAULT_AI_TARGET_CHUNK_PX;
  const singleChunkThreshold = hasExplicitTarget
    ? targetPx
    : DEFAULT_AI_SINGLE_CHUNK_MAX_PX;

  const overlapRatio = clamp(
    options?.overlapRatio !== undefined && Number.isFinite(options.overlapRatio)
      ? options.overlapRatio
      : DEFAULT_AI_OVERLAP_RATIO,
    0,
    0.35,
  );

  if (safeW <= singleChunkThreshold && safeH <= singleChunkThreshold) {
    return [
      {
        chunkId: 'R1C1',
        row: 0,
        col: 0,
        rows: 1,
        cols: 1,
        label: 'R1C1 (全图)',
        pixelRect: [0, 0, safeW, safeH],
        worldBounds: [round2(bx0), round2(by0), round2(bx1), round2(by1)],
      },
    ];
  }

  const cols = safeW <= singleChunkThreshold ? 1 : Math.max(1, Math.ceil(safeW / targetPx));
  const rows = safeH <= singleChunkThreshold ? 1 : Math.max(1, Math.ceil(safeH / targetPx));

  const baseW = safeW / cols;
  const baseH = safeH / rows;
  const padX = cols > 1 ? Math.round(baseW * overlapRatio) : 0;
  const padY = rows > 1 ? Math.round(baseH * overlapRatio) : 0;

  const chunks: AiGridChunkSpec[] = [];
  for (let row = 0; row < rows; row += 1) {
    const sy0 = row === 0 ? 0 : Math.max(0, Math.floor(row * baseH - padY * 0.5));
    const sy1 =
      row === rows - 1 ? safeH : Math.min(safeH, Math.ceil((row + 1) * baseH + padY * 0.5));
    const sh = Math.max(1, sy1 - sy0);

    for (let col = 0; col < cols; col += 1) {
      const sx0 = col === 0 ? 0 : Math.max(0, Math.floor(col * baseW - padX * 0.5));
      const sx1 =
        col === cols - 1 ? safeW : Math.min(safeW, Math.ceil((col + 1) * baseW + padX * 0.5));
      const sw = Math.max(1, sx1 - sx0);

      const wx0 = round2(bx0 + (sx0 / safeW) * bw);
      const wy0 = round2(by0 + (sy0 / safeH) * bh);
      const wx1 = round2(bx0 + ((sx0 + sw) / safeW) * bw);
      const wy1 = round2(by0 + ((sy0 + sh) / safeH) * bh);

      const chunkId = `R${row + 1}C${col + 1}`;
      const compass = describeGridCompass(row, col, rows, cols);

      chunks.push({
        chunkId,
        row,
        col,
        rows,
        cols,
        label: `${chunkId} (${compass})`,
        pixelRect: [sx0, sy0, sw, sh],
        worldBounds: [wx0, wy0, wx1, wy1],
      });
    }
  }

  return chunks;
}

/**
 * Converts a user-dragged world-space crop box into exact native pixel coordinates
 * and clamped global world bounds on the backdrop image.
 */
export function computeCropPixelRectFromWorldBounds(
  cropWorldBounds: BBox,
  backdropBounds: BBox,
  nativeWidth: number,
  nativeHeight: number,
): { pixelRect: [number, number, number, number]; worldBounds: BBox } | null {
  const safeW = Math.max(1, Math.round(nativeWidth));
  const safeH = Math.max(1, Math.round(nativeHeight));
  const [bx0, by0, bx1, by1] = normalizeBBox(backdropBounds);
  const [cx0, cy0, cx1, cy1] = normalizeBBox(cropWorldBounds);
  const bw = bx1 - bx0;
  const bh = by1 - by0;

  const ix0 = Math.max(bx0, cx0);
  const iy0 = Math.max(by0, cy0);
  const ix1 = Math.min(bx1, cx1);
  const iy1 = Math.min(by1, cy1);
  if (ix1 <= ix0 || iy1 <= iy0) return null;

  const sx = clamp(Math.floor(((ix0 - bx0) / bw) * safeW), 0, safeW - 1);
  const sy = clamp(Math.floor(((iy0 - by0) / bh) * safeH), 0, safeH - 1);
  const ex = clamp(Math.ceil(((ix1 - bx0) / bw) * safeW), sx + 1, safeW);
  const ey = clamp(Math.ceil(((iy1 - by0) / bh) * safeH), sy + 1, safeH);
  const sw = Math.max(1, ex - sx);
  const sh = Math.max(1, ey - sy);

  return {
    pixelRect: [sx, sy, sw, sh],
    worldBounds: [
      round2(bx0 + (sx / safeW) * bw),
      round2(by0 + (sy / safeH) * bh),
      round2(bx0 + ((sx + sw) / safeW) * bw),
      round2(by0 + ((sy + sh) / safeH) * bh),
    ],
  };
}

export interface AiSubChunkSpec {
  subIndex: number;
  quadrantLabel: string;
  pixelRect: [number, number, number, number];
  worldBounds: BBox;
}

/**
 * Splits a single 1:1 native-pixel chunk into a 2×2 grid of smaller 1:1 native-pixel sub-chunks
 * (with edge overlap and linearly mapped global world bounds) without ANY downscaling.
 */
export function splitCropRectInto2x2SubChunks(
  parentPixelRect: [number, number, number, number],
  parentWorldBounds: BBox,
  overlapRatio = DEFAULT_AI_OVERLAP_RATIO,
): AiSubChunkSpec[] {
  const [px, py, pw, ph] = parentPixelRect;
  const safeX = Math.max(0, Math.floor(Number.isFinite(px) ? px : 0));
  const safeY = Math.max(0, Math.floor(Number.isFinite(py) ? py : 0));
  const safeW = Math.max(2, Math.round(Number.isFinite(pw) ? pw : 2));
  const safeH = Math.max(2, Math.round(Number.isFinite(ph) ? ph : 2));
  const [wx0, wy0, wx1, wy1] = normalizeBBox(parentWorldBounds);
  const wSpan = wx1 - wx0;
  const hSpan = wy1 - wy0;

  const clampedOverlap = clamp(
    Number.isFinite(overlapRatio) ? overlapRatio : DEFAULT_AI_OVERLAP_RATIO,
    0,
    0.2,
  );
  const halfW = Math.ceil(safeW / 2);
  const halfH = Math.ceil(safeH / 2);
  const padX = Math.min(Math.floor(halfW * 0.25), Math.round(halfW * clampedOverlap));
  const padY = Math.min(Math.floor(halfH * 0.25), Math.round(halfH * clampedOverlap));

  const xRanges: Array<[number, number]> = [
    [safeX, Math.min(safeX + safeW, safeX + halfW + padX)],
    [Math.max(safeX, safeX + halfW - padX), safeX + safeW],
  ];
  const yRanges: Array<[number, number]> = [
    [safeY, Math.min(safeY + safeH, safeY + halfH + padY)],
    [Math.max(safeY, safeY + halfH - padY), safeY + safeH],
  ];

  const labels = ['西北子块', '东北子块', '西南子块', '东南子块'];
  const out: AiSubChunkSpec[] = [];
  let idx = 0;

  for (let row = 0; row < 2; row += 1) {
    for (let col = 0; col < 2; col += 1) {
      const [sx0, sx1] = xRanges[col];
      const [sy0, sy1] = yRanges[row];
      const sw = Math.max(1, sx1 - sx0);
      const sh = Math.max(1, sy1 - sy0);

      const u0 = (sx0 - safeX) / safeW;
      const u1 = (sx0 + sw - safeX) / safeW;
      const v0 = (sy0 - safeY) / safeH;
      const v1 = (sy0 + sh - safeY) / safeH;

      out.push({
        subIndex: idx + 1,
        quadrantLabel: labels[idx],
        pixelRect: [sx0, sy0, sw, sh],
        worldBounds: [
          round2(wx0 + u0 * wSpan),
          round2(wy0 + v0 * hSpan),
          round2(wx0 + u1 * wSpan),
          round2(wy0 + v1 * hSpan),
        ],
      });
      idx += 1;
    }
  }

  return out;
}

/* -------------------------------------------------------------------------- */
/* 3. 1:1 Lossless Ruled Reference Image Renderer                             */
/* -------------------------------------------------------------------------- */

function getCanvasSourceDimensions(
  source: CanvasImageSource,
  fallbackW: number,
  fallbackH: number,
): { width: number; height: number } {
  const rec = source as unknown as Record<string, unknown>;
  const natW = typeof rec.naturalWidth === 'number' && rec.naturalWidth > 0 ? rec.naturalWidth : 0;
  const natH = typeof rec.naturalHeight === 'number' && rec.naturalHeight > 0 ? rec.naturalHeight : 0;
  if (natW > 0 && natH > 0) return { width: natW, height: natH };

  const w = typeof rec.width === 'number' && rec.width > 0 ? rec.width : 0;
  const h = typeof rec.height === 'number' && rec.height > 0 ? rec.height : 0;
  if (w > 0 && h > 0) return { width: w, height: h };

  return { width: Math.max(1, fallbackW), height: Math.max(1, fallbackH) };
}

function createRenderCanvas(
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

async function encodeCanvasBlob(
  canvas: OffscreenCanvas | HTMLCanvasElement,
  mimeType: AiReferenceImageMimeType,
  quality?: number,
): Promise<Blob> {
  const isLossy = mimeType === 'image/jpeg' || mimeType === 'image/webp';
  const clampedQuality =
    isLossy && typeof quality === 'number' && Number.isFinite(quality)
      ? clamp(quality, 0.1, 1)
      : undefined;

  if ('convertToBlob' in canvas && typeof canvas.convertToBlob === 'function') {
    const blob = await canvas.convertToBlob(
      clampedQuality !== undefined ? { type: mimeType, quality: clampedQuality } : { type: mimeType },
    );
    if (blob && blob.size > 0) return blob;
  }
  if ('toBlob' in canvas && typeof canvas.toBlob === 'function') {
    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob((res) => resolve(res), mimeType, clampedQuality);
    });
    if (blob && blob.size > 0) return blob;
  }
  throw new Error(`当前环境无法将坐标尺参考图编码为 ${mimeType} 文件`);
}

function buildQualityAttemptLadder(initialQuality: number): number[] {
  const start = clamp(
    Number.isFinite(initialQuality) ? initialQuality : DEFAULT_AI_DIRECT_QUALITY,
    0.1,
    1,
  );
  const steps: number[] = [start];
  for (const fallback of AI_QUALITY_FALLBACK_LADDER) {
    if (fallback < start - 1e-4) {
      steps.push(fallback);
    }
  }
  return steps;
}

async function encodeCanvasWithinByteBudget(
  canvas: OffscreenCanvas | HTMLCanvasElement,
  mimeType: AiReferenceImageMimeType,
  initialQuality: number,
  maxBytes?: number,
): Promise<Blob> {
  if (mimeType === 'image/png') {
    return encodeCanvasBlob(canvas, 'image/png');
  }

  const budget =
    typeof maxBytes === 'number' && Number.isFinite(maxBytes) && maxBytes > 0
      ? maxBytes
      : undefined;
  const ladder = budget ? buildQualityAttemptLadder(initialQuality) : [clamp(initialQuality, 0.1, 1)];

  let lastBlob: Blob | null = null;
  for (const q of ladder) {
    const encoded = await encodeCanvasBlob(canvas, mimeType, q);
    lastBlob = encoded;
    if (!budget || encoded.size <= budget) {
      return encoded;
    }
  }

  return lastBlob as Blob;
}

function chooseNiceAxisStep(span: number, targetDivisions: number): number {
  const safeSpan = Math.max(1e-3, Math.abs(span));
  const divs = Math.max(2, Math.min(20, Math.round(targetDivisions)));
  const rawStep = safeSpan / divs;
  const magnitude = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const norm = rawStep / magnitude;
  let nice = 1;
  if (norm <= 1.25) nice = 1;
  else if (norm <= 2.4) nice = 2;
  else if (norm <= 3.5) nice = 2.5;
  else if (norm <= 7.0) nice = 5;
  else nice = 10;
  return Math.max(1, nice * magnitude);
}

function buildAxisTicks(minVal: number, maxVal: number, divisions: number): number[] {
  const span = maxVal - minVal;
  if (span <= 0) return [Math.round(minVal)];
  const step = chooseNiceAxisStep(span, divisions);
  const ticks: number[] = [];

  const firstNice = Math.ceil(minVal / step) * step;
  for (let v = firstNice; v <= maxVal + 1e-6; v += step) {
    ticks.push(Math.round(v));
  }

  const startInt = Math.round(minVal);
  const endInt = Math.round(maxVal);
  const minEdgeGap = step * 0.38;

  if (ticks.length === 0 || Math.abs(ticks[0] - startInt) >= minEdgeGap) {
    ticks.unshift(startInt);
  }
  if (Math.abs(ticks[ticks.length - 1] - endInt) >= minEdgeGap) {
    ticks.push(endInt);
  }

  // Deduplicate sorted integer tick values
  const deduped: number[] = [];
  for (const t of ticks) {
    if (deduped.length === 0 || deduped[deduped.length - 1] !== t) {
      deduped.push(t);
    }
  }
  return deduped;
}

/**
 * Renders a map crop with crisp global-world coordinate rulers on all 4 edges
 * and semi-transparent dual-contrast auxiliary grid lines for vision AI extraction.
 *
 * CRITICAL LOSSLESS GUARANTEE:
 *  - When `options?.maxOutputEdge` is `undefined` (default for 1:1 grid chunks & crop exports),
 *    ZERO downscaling is performed: the map interior is drawn at exact `sw × sh` native pixels
 *    inside a `(sw + 128) × (sh + 128)` lossless PNG canvas.
 *  - Only macro global overview exports should pass `maxOutputEdge` (e.g. `2800`).
 */
export async function renderRuledReferenceImage(
  source: CanvasImageSource,
  nativeWidth: number,
  nativeHeight: number,
  cropPixelRect: [number, number, number, number],
  globalWorldBounds: BBox,
  options?: RenderRuledReferenceImageOptions,
): Promise<Blob> {
  const safeNativeW = Math.max(1, Math.round(Number.isFinite(nativeWidth) ? nativeWidth : 1));
  const safeNativeH = Math.max(1, Math.round(Number.isFinite(nativeHeight) ? nativeHeight : 1));

  const sx = clamp(Math.floor(cropPixelRect[0]), 0, safeNativeW - 1);
  const sy = clamp(Math.floor(cropPixelRect[1]), 0, safeNativeH - 1);
  const sw = clamp(Math.round(cropPixelRect[2]), 1, safeNativeW - sx);
  const sh = clamp(Math.round(cropPixelRect[3]), 1, safeNativeH - sy);

  const [wx0, wy0, wx1, wy1] = normalizeBBox(globalWorldBounds);
  const worldSpanX = wx1 - wx0;
  const worldSpanY = wy1 - wy0;

  const margin = AI_REFERENCE_RULER_MARGIN_PX;
  const mimeType: AiReferenceImageMimeType = options?.mimeType ?? 'image/png';
  const initialQuality = options?.quality ?? DEFAULT_AI_DIRECT_QUALITY;
  const maxBytes =
    typeof options?.maxBytes === 'number' &&
    Number.isFinite(options.maxBytes) &&
    options.maxBytes > 0
      ? options.maxBytes
      : undefined;

  const renderAtEdgeLimit = async (
    edgeLimit: number | undefined,
    startQuality: number,
  ): Promise<Blob> => {
    // Strictly preserve 1:1 native pixels when edgeLimit is undefined!
    let drawW = sw;
    let drawH = sh;
    if (edgeLimit !== undefined && Number.isFinite(edgeLimit) && edgeLimit > 0) {
      const maxMapEdge = Math.max(128, Math.round(edgeLimit) - margin * 2);
      const longest = Math.max(drawW, drawH);
      if (longest > maxMapEdge) {
        const ratio = maxMapEdge / longest;
        drawW = Math.max(1, Math.round(drawW * ratio));
        drawH = Math.max(1, Math.round(drawH * ratio));
      }
    }

    const canvasW = drawW + margin * 2;
    const canvasH = drawH + margin * 2;
    const surface = createRenderCanvas(canvasW, canvasH);
    if (!surface) {
      throw new Error('当前环境不支持离屏画布渲染，无法导出坐标尺参考图');
    }

    const { canvas, ctx } = surface;

    // 1. Clean high-contrast light ruler frame background
    ctx.fillStyle = '#F8FAFC';
    ctx.fillRect(0, 0, canvasW, canvasH);

    // 2. Draw map region 1:1 (or scaled ONLY when maxOutputEdge was explicitly provided)
    const srcDims = getCanvasSourceDimensions(source, safeNativeW, safeNativeH);
    const scaleFromNativeX = srcDims.width / safeNativeW;
    const scaleFromNativeY = srcDims.height / safeNativeH;
    const srcX = sx * scaleFromNativeX;
    const srcY = sy * scaleFromNativeY;
    const srcW = sw * scaleFromNativeX;
    const srcH = sh * scaleFromNativeY;

    ctx.save();
    ctx.beginPath();
    ctx.rect(margin, margin, drawW, drawH);
    ctx.clip();

    const isExactOneToOne =
      Math.abs(srcW - drawW) < 0.5 && Math.abs(srcH - drawH) < 0.5;
    ctx.imageSmoothingEnabled = !isExactOneToOne;
    if (!isExactOneToOne && 'imageSmoothingQuality' in ctx) {
      ctx.imageSmoothingQuality = 'high';
    }
    ctx.drawImage(source, srcX, srcY, srcW, srcH, margin, margin, drawW, drawH);

    // 3. Draw semi-transparent dual-contrast coordinate grid lines inside the map area
    const divisions = clamp(Math.round(options?.gridDivisions ?? 8), 4, 16);
    const xTicks = buildAxisTicks(wx0, wx1, divisions);
    const yTicks = buildAxisTicks(
      wy0,
      wy1,
      Math.max(4, Math.round(divisions * (drawH / Math.max(1, drawW)))),
    );

    const gridLineWidth = drawW >= 2200 ? 1.5 : 1;

    const drawGridLines = (strokeStyle: string, lineWidth: number, dash: number[]) => {
      ctx.strokeStyle = strokeStyle;
      ctx.lineWidth = lineWidth;
      ctx.setLineDash(dash);
      ctx.beginPath();
      for (const tx of xTicks) {
        const ratio = (tx - wx0) / worldSpanX;
        if (ratio <= 0.002 || ratio >= 0.998) continue;
        const px = margin + ratio * drawW;
        ctx.moveTo(px, margin);
        ctx.lineTo(px, margin + drawH);
      }
      for (const ty of yTicks) {
        const ratio = (ty - wy0) / worldSpanY;
        if (ratio <= 0.002 || ratio >= 0.998) continue;
        const py = margin + ratio * drawH;
        ctx.moveTo(margin, py);
        ctx.lineTo(margin + drawW, py);
      }
      ctx.stroke();
    };

    drawGridLines('rgba(255, 255, 255, 0.45)', gridLineWidth + 1.2, []);
    drawGridLines('rgba(15, 23, 42, 0.48)', gridLineWidth, [8, 6]);
    ctx.setLineDash([]);
    ctx.restore();

    // 4. Crisp inner dark frame separating map from coordinate rulers
    ctx.strokeStyle = '#0F172A';
    ctx.lineWidth = 2;
    ctx.strokeRect(margin, margin, drawW, drawH);

    // 5. High-contrast global coordinate tick labels on all 4 edges
    const tickFontSize = clamp(Math.round(Math.min(drawW, drawH) * 0.014), 14, 20);
    const fontStack = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    ctx.fillStyle = '#0F172A';
    ctx.strokeStyle = '#0F172A';
    ctx.lineWidth = 1.6;
    ctx.font = `700 ${tickFontSize}px ${fontStack}`;

    // Top & Bottom X-axis ticks
    ctx.textAlign = 'center';
    const minHorizontalLabelSpacing = tickFontSize * 3.4;
    let lastTopLabelX = -Infinity;
    for (let i = 0; i < xTicks.length; i += 1) {
      const tx = xTicks[i];
      const ratio = clamp((tx - wx0) / worldSpanX, 0, 1);
      const px = margin + ratio * drawW;

      ctx.beginPath();
      ctx.moveTo(px, margin - 8);
      ctx.lineTo(px, margin);
      ctx.moveTo(px, margin + drawH);
      ctx.lineTo(px, margin + drawH + 8);
      ctx.stroke();

      const isLast = i === xTicks.length - 1;
      if (px - lastTopLabelX < minHorizontalLabelSpacing && !isLast) {
        continue;
      }
      if (isLast && px - lastTopLabelX < minHorizontalLabelSpacing * 0.72) {
        continue;
      }
      lastTopLabelX = px;

      const label = String(tx);
      ctx.textBaseline = 'bottom';
      ctx.fillText(label, px, margin - 12);
      ctx.textBaseline = 'top';
      ctx.fillText(label, px, margin + drawH + 12);
    }

    // Left & Right Y-axis ticks (horizontal text for highest Vision-AI OCR accuracy)
    const yFontSize = Math.min(tickFontSize, 17);
    ctx.font = `700 ${yFontSize}px ${fontStack}`;
    ctx.textBaseline = 'middle';
    const minVerticalLabelSpacing = yFontSize * 1.9;
    let lastLeftLabelY = -Infinity;

    for (let i = 0; i < yTicks.length; i += 1) {
      const ty = yTicks[i];
      const ratio = clamp((ty - wy0) / worldSpanY, 0, 1);
      const py = margin + ratio * drawH;

      ctx.beginPath();
      ctx.moveTo(margin - 8, py);
      ctx.lineTo(margin, py);
      ctx.moveTo(margin + drawW, py);
      ctx.lineTo(margin + drawW + 8, py);
      ctx.stroke();

      const isLast = i === yTicks.length - 1;
      if (py - lastLeftLabelY < minVerticalLabelSpacing && !isLast) {
        continue;
      }
      if (isLast && py - lastLeftLabelY < minVerticalLabelSpacing * 0.72) {
        continue;
      }
      lastLeftLabelY = py;

      const label = String(ty);
      ctx.textAlign = 'right';
      ctx.fillText(label, margin - 11, py);
      ctx.textAlign = 'left';
      ctx.fillText(label, margin + drawW + 11, py);
    }

    // 6. Corner axis legends & concise header title / global range badge
    ctx.font = '700 12px sans-serif';
    ctx.fillStyle = '#334155';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('X→ Y↓', margin * 0.5, margin * 0.5);

    const rangeBadge = `全局坐标 X:[${Math.round(wx0)}..${Math.round(wx1)}]  Y:[${Math.round(wy0)}..${Math.round(wy1)}]`;
    const headerText = options?.title?.trim()
      ? `${options.title.trim()}  ·  ${rangeBadge}`
      : rangeBadge;

    ctx.font = '600 13px sans-serif';
    ctx.fillStyle = '#1E293B';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText(headerText, margin + 2, 6, Math.max(120, drawW - 4));

    return encodeCanvasWithinByteBudget(canvas, mimeType, startQuality, maxBytes);
  };

  let edgeLimit = options?.maxOutputEdge;
  let resultBlob = await renderAtEdgeLimit(edgeLimit, initialQuality);

  // ONLY macro overviews (where maxOutputEdge was explicitly provided) may gently step down
  // edge length if even quality 0.72 still exceeds maxBytes. 1:1 chunks NEVER downscale here.
  if (
    maxBytes !== undefined &&
    edgeLimit !== undefined &&
    Number.isFinite(edgeLimit) &&
    edgeLimit > 960 &&
    resultBlob.size > maxBytes
  ) {
    const floorQuality = AI_QUALITY_FALLBACK_LADDER[AI_QUALITY_FALLBACK_LADDER.length - 1];
    for (let shrinkPass = 0; shrinkPass < 3 && resultBlob.size > maxBytes; shrinkPass += 1) {
      const nextEdge = Math.max(960, Math.round(edgeLimit * 0.8));
      if (nextEdge >= edgeLimit) break;
      edgeLimit = nextEdge;
      resultBlob = await renderAtEdgeLimit(edgeLimit, Math.min(initialQuality, floorQuality));
    }
  }

  return resultBlob;
}

const BASE64_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/**
 * Pure-TS, stack-safe RFC 4648 base64 encoder that works identically in browsers,
 * Web Workers, and headless Node/Vitest without `FileReader` or Node `Buffer`.
 */
export function bytesToBase64(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return '';
  const chunks: string[] = [];
  const chunkSize = 12288; // Multiple of 3 so padding only occurs at the very end
  for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
    const end = Math.min(bytes.byteLength, offset + chunkSize);
    let out = '';
    let i = offset;
    for (; i + 2 < end; i += 3) {
      const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
      out +=
        BASE64_ALPHABET[(n >>> 18) & 63] +
        BASE64_ALPHABET[(n >>> 12) & 63] +
        BASE64_ALPHABET[(n >>> 6) & 63] +
        BASE64_ALPHABET[n & 63];
    }
    const remaining = end - i;
    if (remaining === 1) {
      const n = bytes[i] << 16;
      out +=
        BASE64_ALPHABET[(n >>> 18) & 63] +
        BASE64_ALPHABET[(n >>> 12) & 63] +
        '==';
    } else if (remaining === 2) {
      const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
      out +=
        BASE64_ALPHABET[(n >>> 18) & 63] +
        BASE64_ALPHABET[(n >>> 12) & 63] +
        BASE64_ALPHABET[(n >>> 6) & 63] +
        '=';
    }
    chunks.push(out);
  }
  return chunks.join('');
}

/**
 * Encodes a PNG/WebP/JPEG Blob into a base64 string and full `data:<mime>;base64,...` URL
 * without relying on `FileReader` (safe in browsers, Workers, and Node tests).
 */
export async function blobToBase64DataUrl(
  blob: Blob,
): Promise<{ dataUrl: string; base64: string; mimeType: string }> {
  const mimeType = blob.type?.trim() || 'image/png';
  const buf = await blob.arrayBuffer();
  const base64 = bytesToBase64(new Uint8Array(buf));
  return {
    dataUrl: `data:${mimeType};base64,${base64}`,
    base64,
    mimeType,
  };
}

/* -------------------------------------------------------------------------- */
/* 4. Zero-Dependency PKZIP STORE Chunks Packager                             */
/* -------------------------------------------------------------------------- */

const LFH_SIGNATURE = 0x04034b50;
const CDFH_SIGNATURE = 0x02014b50;
const EOCD_SIGNATURE = 0x06054b50;
const ZIP_VERSION_20 = 20;
const ZIP_FLAG_UTF8 = 0x0800;
const CRC_SLICE_BYTES = 4 * 1024 * 1024;

interface StoreZipEntry {
  nameBytes: Uint8Array<ArrayBuffer>;
  dosTime: number;
  dosDate: number;
  crc: number;
  size: number;
  localHeaderOffset: number;
}

function toOwnedBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  out.set(bytes);
  return out;
}

function encodeDosNow(): { dosTime: number; dosDate: number } {
  const now = new Date();
  const year = Math.max(1980, Math.min(2107, now.getFullYear()));
  const month = now.getMonth() + 1;
  const day = now.getDate();
  const hours = now.getHours();
  const minutes = now.getMinutes();
  const seconds = Math.floor(now.getSeconds() / 2);
  return {
    dosTime: ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f),
    dosDate: (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f),
  };
}

async function computeBlobCrc32Streaming(blob: Blob): Promise<number> {
  let crc = 0xffffffff;
  for (let offset = 0; offset < blob.size; offset += CRC_SLICE_BYTES) {
    const end = Math.min(blob.size, offset + CRC_SLICE_BYTES);
    const chunkBuf = await blob.slice(offset, end).arrayBuffer();
    crc = crc32Update(crc, new Uint8Array(chunkBuf));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function sanitizeZipFilename(raw: string, fallbackIndex: number): string {
  const cleaned = raw
    .replace(/\\/g, '/')
    .split('/')
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .join('_')
    .replace(/[<>:"|?*\0]/g, '_')
    .trim();
  return cleaned || `chunk_${fallbackIndex + 1}.png`;
}

function makeStoreLfh(entry: StoreZipEntry): Uint8Array<ArrayBuffer> {
  const buf = new ArrayBuffer(30 + entry.nameBytes.byteLength);
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);
  view.setUint32(0, LFH_SIGNATURE, true);
  view.setUint16(4, ZIP_VERSION_20, true);
  view.setUint16(6, ZIP_FLAG_UTF8, true);
  view.setUint16(8, ZIP_METHOD_STORE, true);
  view.setUint16(10, entry.dosTime, true);
  view.setUint16(12, entry.dosDate, true);
  view.setUint32(14, entry.crc >>> 0, true);
  view.setUint32(18, entry.size >>> 0, true);
  view.setUint32(22, entry.size >>> 0, true);
  view.setUint16(26, entry.nameBytes.byteLength, true);
  view.setUint16(28, 0, true);
  bytes.set(entry.nameBytes, 30);
  return bytes;
}

function makeStoreCdfh(entry: StoreZipEntry): Uint8Array<ArrayBuffer> {
  const buf = new ArrayBuffer(46 + entry.nameBytes.byteLength);
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);
  view.setUint32(0, CDFH_SIGNATURE, true);
  view.setUint16(4, ZIP_VERSION_20, true);
  view.setUint16(6, ZIP_VERSION_20, true);
  view.setUint16(8, ZIP_FLAG_UTF8, true);
  view.setUint16(10, ZIP_METHOD_STORE, true);
  view.setUint16(12, entry.dosTime, true);
  view.setUint16(14, entry.dosDate, true);
  view.setUint32(16, entry.crc >>> 0, true);
  view.setUint32(20, entry.size >>> 0, true);
  view.setUint32(24, entry.size >>> 0, true);
  view.setUint16(28, entry.nameBytes.byteLength, true);
  view.setUint16(30, 0, true);
  view.setUint16(32, 0, true);
  view.setUint16(34, 0, true);
  view.setUint16(36, 0, true);
  view.setUint32(38, 0, true);
  view.setUint32(42, entry.localHeaderOffset >>> 0, true);
  bytes.set(entry.nameBytes, 46);
  return bytes;
}

function makeEocd(
  entryCount: number,
  centralDirSize: number,
  centralDirOffset: number,
): Uint8Array<ArrayBuffer> {
  const buf = new ArrayBuffer(22);
  const view = new DataView(buf);
  view.setUint32(0, EOCD_SIGNATURE, true);
  view.setUint16(4, 0, true);
  view.setUint16(6, 0, true);
  view.setUint16(8, entryCount, true);
  view.setUint16(10, entryCount, true);
  view.setUint32(12, centralDirSize >>> 0, true);
  view.setUint32(16, centralDirOffset >>> 0, true);
  view.setUint16(20, 0, true);
  return new Uint8Array(buf);
}

/**
 * Packages exported 1:1 lossless reference chunk PNGs into a standard PKZIP (`STORE`, Method 0)
 * archive Blob with zero third-party dependencies and streaming CRC-32 calculation.
 */
export async function exportAiChunksZip(
  chunks: Array<{ filename: string; blob: Blob }>,
): Promise<Blob> {
  const encoder = new TextEncoder();
  const { dosTime, dosDate } = encodeDosNow();
  const parts: BlobPart[] = [];
  const entries: StoreZipEntry[] = [];
  const usedNames = new Set<string>();
  let offset = 0;

  for (let i = 0; i < chunks.length; i += 1) {
    const item = chunks[i];
    if (!item || !item.blob) continue;

    let safeName = sanitizeZipFilename(item.filename, i);
    if (usedNames.has(safeName)) {
      const dotIdx = safeName.lastIndexOf('.');
      const stem = dotIdx > 0 ? safeName.slice(0, dotIdx) : safeName;
      const ext = dotIdx > 0 ? safeName.slice(dotIdx) : '';
      let suffix = 2;
      while (usedNames.has(`${stem}_${suffix}${ext}`)) {
        suffix += 1;
      }
      safeName = `${stem}_${suffix}${ext}`;
    }
    usedNames.add(safeName);

    const nameBytes = toOwnedBytes(encoder.encode(safeName));
    const crc = await computeBlobCrc32Streaming(item.blob);
    const size = item.blob.size;

    const record: StoreZipEntry = {
      nameBytes,
      dosTime,
      dosDate,
      crc,
      size,
      localHeaderOffset: offset,
    };

    const lfh = makeStoreLfh(record);
    parts.push(lfh, item.blob);
    offset += lfh.byteLength + size;
    entries.push(record);
  }

  const centralDirOffset = offset;
  let centralDirSize = 0;
  for (const entry of entries) {
    const cdfh = makeStoreCdfh(entry);
    parts.push(cdfh);
    centralDirSize += cdfh.byteLength;
  }

  parts.push(makeEocd(entries.length, centralDirSize, centralDirOffset));
  return new Blob(parts, { type: 'application/zip' });
}

/* -------------------------------------------------------------------------- */
/* 5. Structured Chinese AI Extraction Prompt Generator                       */
/* -------------------------------------------------------------------------- */

/**
 * Builds a copy-paste-ready Chinese extraction prompt for Gemini / GPT / Claude.
 * Instructs the model to read the exact global world coordinates printed on the 4-side ruler
 * and emit strict JSON `{ realms, settlements, routes }`.
 */
export function buildAiExtractionPrompt(
  worldBounds: BBox,
  options?: {
    chunkLabel?: string;
    chunkBounds?: BBox;
    worldbookHints?: string;
    extraInstructions?: string;
  },
): string {
  const [gx0, gy0, gx1, gy1] = normalizeBBox(worldBounds);
  const chunkBounds = options?.chunkBounds ? normalizeBBox(options.chunkBounds) : null;
  const hints = options?.worldbookHints?.trim();
  const extraInstructions = options?.extraInstructions?.trim();

  const scopeLines: string[] = [
    `- 整张大世界全局逻辑坐标范围：X 为 [${Math.round(gx0)}, ${Math.round(gx1)}]（自西向东递增），Y 为 [${Math.round(gy0)}, ${Math.round(gy1)}]（自北向南递增，左上角为原点）。`,
  ];

  if (chunkBounds) {
    const labelText = options?.chunkLabel?.trim() ? `「${options.chunkLabel.trim()}」` : '当前局部切片';
    scopeLines.push(
      `- 本次提供的图片是 ${labelText}，其对应全局坐标范围为 X:[${Math.round(chunkBounds[0])}, ${Math.round(chunkBounds[2])}]、Y:[${Math.round(chunkBounds[1])}, ${Math.round(chunkBounds[3])}]。`,
    );
    scopeLines.push(
      `- **极其重要**：请严格直接读取图片四条外框上印刷的【全局坐标刻度数字】和网格线来定位，千万不要从 0 重新算或输出图片像素坐标！`,
    );
  } else {
    scopeLines.push(
      `- **极其重要**：请直接参照图片四边外框印刷的【全局坐标刻度数字】与辅助网格线读数，所有坐标都必须落在上述全局坐标区间内。`,
    );
  }

  const lines: string[] = [
    '你是一位精通架空世界制图与 OCR 识图的地图数字化专家。请仔细识别我发送的带坐标尺地图参考图，提取其中清晰的势力疆域、二级行省/州郡边界、城镇地标与真实弯曲的交通路线，并严格按照下方 JSON 格式返回结果。',
    '',
    '【坐标系与读数要求】',
    ...scopeLines,
    '',
    '【严格输出格式（仅输出一个 ```json 代码块，禁止注释和尾逗号）】',
    '```json',
    '{',
    '  "realms": [',
    '    {',
    '      "name": "国家或势力全称",',
    '      "type": "empire | kingdom | republic | federation | city_state | guild | order | tribal",',
    '      "color": "#C85A53",',
    '      "polygon": [[120, 180], [260, 165], [310, 290], [150, 310]],',
    '      "summary": "简短说明（可选）"',
    '    }',
    '  ],',
    '  "provinces": [',
    '    {',
    '      "name": "二级行省/州郡/行政区名称",',
    '      "realmName": "所属国家名称（可选，需与 realms.name 对应）",',
    '      "color": "#D47A72",',
    '      "polygon": [[140, 190], [240, 180], [250, 260], [155, 275]],',
    '      "summary": "简短说明（可选）"',
    '    }',
    '  ],',
    '  "settlements": [',
    '    {',
    '      "name": "城市/城镇/港口/要塞名称",',
    '      "kind": "capital | city | town | village | fortress | port | airport | ruin | landmark",',
    '      "position": [215, 240],',
    '      "realmName": "所属势力名称（可选，需与 realms.name 对应）",',
    '      "importance": 4,',
    '      "summary": "简短说明（可选）"',
    '    }',
    '  ],',
    '  "routes": [',
    '    {',
    '      "name": "主干道/铁路/航线名称（可选）",',
    '      "kind": "road | railway | sea_lane | air_lane",',
    '      "fromName": "起点城镇名（可选）",',
    '      "toName": "终点城镇名（可选）",',
    '      "waypoints": [[215, 240], [248, 232], [282, 248], [312, 270], [340, 280]]',
    '    }',
    '  ]',
    '}',
    '```',
    '',
    '【提取规范】',
    '1. 仅提取图中确实可见的地名、疆域、行省和路线，不要凭空编造图外地点。',
    '2. `realms` 的多边形请沿实际国界顺时针或逆时针采样（单个区块 8~28 个关键拐点即可；若同一势力含多个独立岛屿/飞地，可使用 `"polygons": [[[x,y],...], [[x,y],...]]`）。',
    '3. 若图中画出了清晰的二级行省、州郡、领地或行政分区边界，请提取到 `provinces` 中，沿省界采样 6~24 个拐点，并准确标注所属国家 `realmName`（与 `realms.name` 一致）；若图中无二级分区可将 `provinces` 留空 `[]`。',
    '4. `settlements.position` 请对准地图上的城点圆点/星标中心（而非文字偏移处），保留整数或 1 位小数。',
    '5. `routes` 的 `waypoints` 请务必沿原图真实可见的曲线轨迹采样 **3 ~ 8 个弯曲途经点**（含起点、沿途关键转弯点与终点），贴合山谷/海岸/河岸走向，千万不要偷懒只给起终点 2 个点拉成僵硬直线！',
    '6. 若局部图中没有路线、行省或完整疆域，可将对应数组留空 `[]`。',
  ];

  if (hints) {
    lines.push(
      '',
      '【已知世界书 / 官方地名校对清单（遇到模糊字体或艺术字时请优先对照采用以下准确写法）】',
      hints,
    );
  }

  if (extraInstructions) {
    lines.push('', '【当前批次补充上下文】', extraInstructions);
  }

  return lines.join('\n');
}

/**
 * Builds a dedicated Chinese prompt for the post-chunk global road-completion pass.
 * Supplies the aggregated full-map settlement catalog (exact names + `[x, y]` coordinates)
 * alongside the macro ruled reference image so the vision AI specifically traces cross-chunk
 * inter-city roads, railways, sea lanes, and air lanes with 3~8 curved `waypoints`.
 */
export function buildAiRoadCompletionPrompt(
  worldBounds: BBox,
  settlements: readonly AiRoadPassSettlementSummary[],
  options?: {
    existingRoutePairs?: readonly string[];
    worldbookHints?: string;
  },
): string {
  const [gx0, gy0, gx1, gy1] = normalizeBBox(worldBounds);
  const hints = options?.worldbookHints?.trim();

  const cappedSettlements = settlements.slice(0, 160);
  const settlementLines = cappedSettlements.map((s) => {
    const x = Math.round(s.position[0] * 10) / 10;
    const y = Math.round(s.position[1] * 10) / 10;
    const metaParts: string[] = [];
    if (s.kind) metaParts.push(s.kind);
    if (s.realmName?.trim()) metaParts.push(s.realmName.trim());
    const meta = metaParts.length > 0 ? `（${metaParts.join(' · ')}）` : '';
    return `- ${s.name.trim()}: [${x}, ${y}]${meta}`;
  });

  const existingPairs = (options?.existingRoutePairs ?? []).slice(0, 80);

  const lines: string[] = [
    '你是一位精通地图路网追踪的制图专家。当前正在执行【全图道路补全追踪】专项轮次。',
    '请结合整张带坐标尺的宏观全图，以及下方已精准定位的【全图完整城镇坐标清单】，全面识别并补全图上所有可见的交通网络：不仅包含跨国/跨州主干国道与铁路，还要完整提取省内/州内县镇支线道路、边境贸易小径与关隘通道，以及沿海和跨海港口航线，并沿原图真实线路弯曲轨迹采样 3 ~ 8 个途经点。',
    '',
    '【坐标系与读数要求】',
    `- 整张大世界全局逻辑坐标范围：X 为 [${Math.round(gx0)}, ${Math.round(gx1)}]（自西向东递增），Y 为 [${Math.round(gy0)}, ${Math.round(gy1)}]（自北向南递增）。`,
    '- 请直接参照图片四边外框印刷的【全局坐标刻度数字】与下方城镇坐标读数，所有 waypoints 均须落在全局坐标区间内。',
    '',
    `【全图完整城镇清单（共 ${cappedSettlements.length} 座，请严格复用以下名称作为 fromName / toName）】`,
    ...settlementLines,
  ];

  if (existingPairs.length > 0) {
    lines.push(
      '',
      `【已识别路线城对（无需重复输出，重点补全其余遗漏线路，共 ${existingPairs.length} 条）】`,
      existingPairs.join('、'),
    );
  }

  lines.push(
    '',
    '【严格输出格式（仅输出一个 ```json 代码块，禁止注释和尾逗号；本轮专注补全 routes，其余数组留空）】',
    '```json',
    '{',
    '  "realms": [],',
    '  "provinces": [],',
    '  "settlements": [],',
    '  "routes": [',
    '    {',
    '      "name": "路段名称（可选）",',
    '      "kind": "road | railway | sea_lane | air_lane",',
    '      "fromName": "起点城镇名（须与上方清单完全一致）",',
    '      "toName": "终点城镇名（须与上方清单完全一致）",',
    '      "waypoints": [[215, 240], [250, 228], [295, 245], [335, 272], [380, 285]]',
    '    }',
    '  ]',
    '}',
    '```',
    '',
    '【补路追踪规范】',
    '1. 请完整覆盖四个层级的交通路网，切勿只提取少数跨大陆主干道：',
    '   - 国家级主干公路与铁道干线（`road` / `railway`，连接首都、大城与跨分块枢纽）；',
    '   - 省内/州内县镇支线道路（`road`，连接首府与周边市镇、村落、要塞）；',
    '   - 跨国边境贸易小径与山口商道（`road`，连接相邻势力边境城镇与关隘）；',
    '   - 沿海短途及跨海港口航线（`sea_lane`，连接海岸港口与海岛码头）。',
    '2. 每条路线务必沿原图真实可见的曲线/海岸/山谷采样 **3 ~ 8 个弯曲 `waypoints` 途经点**（首尾分别贴合 `fromName`、`toName` 的城镇坐标，中间记录真实转弯点），切勿只给两点直线！',
    '3. 只输出图中真实可见或明确连通的路线；若图上所有可见道路均已识别，可返回 `"routes": []`。',
  );

  if (hints) {
    lines.push('', '【参考世界书地名】', hints);
  }

  return lines.join('\n');
}

/* -------------------------------------------------------------------------- */
/* 6. Fault-Tolerant, Prototype-Safe AI Response Parser                       */
/* -------------------------------------------------------------------------- */

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const VALID_REALM_TYPES = new Set<string>(ALL_REALM_TYPES);
const VALID_SETTLEMENT_KINDS = new Set<string>(ALL_SETTLEMENT_KINDS);
const VALID_ROUTE_KINDS = new Set<string>(ALL_ROUTE_KINDS);

const REALM_TYPE_ALIASES: Record<string, RealmType> = {
  帝国: 'empire',
  王国: 'kingdom',
  公国: 'kingdom',
  王朝: 'empire',
  共和国: 'republic',
  联邦: 'federation',
  联盟: 'federation',
  城邦: 'city_state',
  自由市: 'city_state',
  商会: 'guild',
  行会: 'guild',
  教团: 'order',
  骑士团: 'order',
  圣殿: 'order',
  部族: 'tribal',
  部落: 'tribal',
  无主之地: 'unclaimed',
};

const SETTLEMENT_KIND_ALIASES: Record<string, SettlementKind> = {
  首都: 'capital',
  王都: 'capital',
  帝都: 'capital',
  都城: 'capital',
  城市: 'city',
  都市: 'city',
  大城: 'city',
  城镇: 'town',
  市镇: 'town',
  集镇: 'town',
  村庄: 'village',
  村落: 'village',
  要塞: 'fortress',
  关隘: 'fortress',
  堡垒: 'fortress',
  军港: 'fortress',
  港口: 'port',
  海港: 'port',
  码头: 'port',
  机场: 'airport',
  空港: 'airport',
  遗迹: 'ruin',
  废墟: 'ruin',
  古迹: 'ruin',
  地标: 'landmark',
  奇观: 'landmark',
};

const ROUTE_KIND_ALIASES: Record<string, RouteKind> = {
  公路: 'road',
  道路: 'road',
  大道: 'road',
  商路: 'road',
  官道: 'road',
  铁路: 'railway',
  铁道: 'railway',
  轨交: 'railway',
  航线: 'sea_lane',
  海路: 'sea_lane',
  海运: 'sea_lane',
  水路: 'sea_lane',
  飞行航线: 'air_lane',
  空路: 'air_lane',
  飞艇航线: 'air_lane',
  航道: 'sea_lane',
};

function sanitizeJsonValue(value: unknown, depth = 0): unknown {
  if (depth > 32) return null;
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonValue(item, depth + 1));
  }
  const clean: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    clean[key] = sanitizeJsonValue((value as Record<string, unknown>)[key], depth + 1);
  }
  return clean;
}

function stripJsonCommentsAndTrailingCommas(text: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  let i = 0;

  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }

    // Single-line // comment outside string
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n') i += 1;
      continue;
    }

    // Multi-line /* ... */ comment outside string
    if (ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  // Strip trailing commas before ] or }
  return out.replace(/,\s*([}\]])/g, '$1');
}

function tryJsonParseTolerant(candidate: string): unknown | null {
  const trimmed = candidate.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    try {
      return JSON.parse(stripJsonCommentsAndTrailingCommas(trimmed));
    } catch {
      return null;
    }
  }
}

function extractBalancedJsonObject(raw: string): string | null {
  const firstOpen = raw.indexOf('{');
  if (firstOpen < 0) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = firstOpen; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return raw.slice(firstOpen, i + 1);
      }
    }
  }

  // Fallback to outermost first `{` .. last `}`
  const lastClose = raw.lastIndexOf('}');
  if (lastClose > firstOpen) {
    return raw.slice(firstOpen, lastClose + 1);
  }
  return null;
}

function extractJsonCandidates(rawText: string): string[] {
  const candidates: string[] = [];
  const fenceRegex = /```(?:json|JSON)?\s*([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  while ((match = fenceRegex.exec(rawText)) !== null) {
    if (match[1]?.trim()) {
      candidates.push(match[1].trim());
    }
  }

  // Prefer fenced blocks containing expected top-level keys first
  candidates.sort((a, b) => {
    const score = (s: string) =>
      (s.includes('"settlements"') ? 2 : 0) +
      (s.includes('"realms"') ? 2 : 0) +
      (s.includes('"provinces"') ? 2 : 0) +
      (s.includes('"routes"') ? 1 : 0);
    return score(b) - score(a);
  });

  const balanced = extractBalancedJsonObject(rawText);
  if (balanced) {
    candidates.push(balanced);
  }

  const trimmed = rawText.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    candidates.push(trimmed);
  }

  return candidates;
}

function normalizeHexColor(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const s = raw.trim();
  const hex6 = /^#([0-9a-fA-F]{6})$/.exec(s);
  if (hex6) return `#${hex6[1].toUpperCase()}`;
  const hex3 = /^#([0-9a-fA-F]{3})$/.exec(s);
  if (hex3) {
    const [r, g, b] = hex3[1];
    return `#${r}${r}${g}${g}${b}${b}`.toUpperCase();
  }
  return undefined;
}

function normalizeRealmType(raw: unknown): RealmType {
  if (typeof raw !== 'string') return 'kingdom';
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (VALID_REALM_TYPES.has(lower)) return lower as RealmType;
  return REALM_TYPE_ALIASES[trimmed] ?? 'kingdom';
}

function normalizeSettlementKind(raw: unknown): SettlementKind {
  if (typeof raw !== 'string') return 'town';
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (VALID_SETTLEMENT_KINDS.has(lower)) return lower as SettlementKind;
  return SETTLEMENT_KIND_ALIASES[trimmed] ?? 'town';
}

function normalizeRouteKind(raw: unknown): RouteKind {
  if (typeof raw !== 'string') return 'road';
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (VALID_ROUTE_KINDS.has(lower)) return lower as RouteKind;
  return ROUTE_KIND_ALIASES[trimmed] ?? 'road';
}

function parseRawVec2(raw: unknown): Vec2 | null {
  if (Array.isArray(raw) && raw.length >= 2) {
    const x = typeof raw[0] === 'number' ? raw[0] : Number(raw[0]);
    const y = typeof raw[1] === 'number' ? raw[1] : Number(raw[1]);
    if (Number.isFinite(x) && Number.isFinite(y)) {
      return [x, y];
    }
    return null;
  }
  if (raw && typeof raw === 'object') {
    const rec = raw as Record<string, unknown>;
    const x = typeof rec.x === 'number' ? rec.x : Number(rec.x);
    const y = typeof rec.y === 'number' ? rec.y : Number(rec.y);
    if (Number.isFinite(x) && Number.isFinite(y)) {
      return [x, y];
    }
  }
  return null;
}

function validateAndClampPoint(
  pt: Vec2,
  bounds: BBox,
): { point: Vec2; clamped: boolean; wildOutOfBounds: boolean } {
  const [minX, minY, maxX, maxY] = bounds;
  const spanX = Math.max(1, maxX - minX);
  const spanY = Math.max(1, maxY - minY);
  const padX = Math.max(40, spanX * 0.25);
  const padY = Math.max(40, spanY * 0.25);

  if (
    pt[0] < minX - padX ||
    pt[0] > maxX + padX ||
    pt[1] < minY - padY ||
    pt[1] > maxY + padY
  ) {
    return { point: pt, clamped: false, wildOutOfBounds: true };
  }

  const cx = round2(clamp(pt[0], minX, maxX));
  const cy = round2(clamp(pt[1], minY, maxY));
  const clamped = Math.abs(cx - pt[0]) > 0.01 || Math.abs(cy - pt[1]) > 0.01;
  return { point: [cx, cy], clamped, wildOutOfBounds: false };
}

function parsePointRing(
  rawRing: unknown,
  bounds: BBox,
  offset?: readonly [number, number],
): { ring: Vec2[] | null; clampedAny: boolean; wildAny: boolean } {
  if (!Array.isArray(rawRing)) {
    return { ring: null, clampedAny: false, wildAny: false };
  }
  const points: Vec2[] = [];
  let clampedAny = false;
  let wildAny = false;

  for (const item of rawRing) {
    const rawPt = parseRawVec2(item);
    if (!rawPt) continue;
    const pt: Vec2 = offset ? [rawPt[0] + offset[0], rawPt[1] + offset[1]] : rawPt;
    const checked = validateAndClampPoint(pt, bounds);
    if (checked.wildOutOfBounds) {
      wildAny = true;
      continue;
    }
    if (checked.clamped) clampedAny = true;
    // Skip consecutive duplicate vertices
    const prev = points[points.length - 1];
    if (
      !prev ||
      Math.hypot(checked.point[0] - prev[0], checked.point[1] - prev[1]) > 0.5
    ) {
      points.push(checked.point);
    }
  }

  // Strip duplicate closing vertex so length reflects distinct corners
  if (points.length >= 2) {
    const first = points[0];
    const last = points[points.length - 1];
    if (Math.hypot(first[0] - last[0], first[1] - last[1]) <= 0.5) {
      points.pop();
    }
  }

  if (points.length < 3) {
    return { ring: null, clampedAny, wildAny };
  }
  return { ring: points, clampedAny, wildAny };
}

interface DetectedLocalCoordTransform {
  offset: [number, number];
  validationBounds: BBox;
}

/**
 * Detects when an entire chunk response used chunk-local 0-based coordinates relative to
 * `[chunkMinX, chunkMinY]` instead of printed global ruler ticks.
 * Triggers when 100% of raw points fit inside chunk-local `[0..spanX, 0..spanY]` AND
 * not all points lie strictly inside global `chunkBounds` (either zero strict global hits,
 * or at least one point sits deeply outside global `chunkBounds` toward the local origin),
 * handling SE-overlapping local points cleanly without false-triggering on global payloads.
 */
function detectChunkLocalCoordTransform(
  rawPoints: readonly Vec2[],
  rawChunkBounds: BBox | undefined,
): DetectedLocalCoordTransform | null {
  if (!rawChunkBounds || rawPoints.length === 0) {
    return null;
  }
  const chunkBounds = normalizeBBox(rawChunkBounds);
  const [cMinX, cMinY, cMaxX, cMaxY] = chunkBounds;
  if (cMinX <= 1 && cMinY <= 1) {
    return null;
  }

  const spanX = Math.max(1, cMaxX - cMinX);
  const spanY = Math.max(1, cMaxY - cMinY);
  const localPadX = Math.max(8, spanX * 0.08);
  const localPadY = Math.max(8, spanY * 0.08);
  const deepMarginX = Math.max(40, spanX * 0.3);
  const deepMarginY = Math.max(40, spanY * 0.3);

  let strictGlobalHits = 0;
  let localHits = 0;
  let hasDeepOutsideGlobalPoint = false;

  for (let i = 0; i < rawPoints.length; i += 1) {
    const [x, y] = rawPoints[i];
    if (x >= cMinX && x <= cMaxX && y >= cMinY && y <= cMaxY) {
      strictGlobalHits += 1;
    }
    if (
      (cMinX > 1 && x < cMinX - deepMarginX) ||
      (cMinY > 1 && y < cMinY - deepMarginY) ||
      (cMinX > 1 && cMinY > 1 && x < cMinX - 16 && y < cMinY - 16)
    ) {
      hasDeepOutsideGlobalPoint = true;
    }
    if (
      x >= -localPadX &&
      x <= spanX + localPadX &&
      y >= -localPadY &&
      y <= spanY + localPadY
    ) {
      localHits += 1;
    }
  }

  if (
    localHits === rawPoints.length &&
    strictGlobalHits < rawPoints.length &&
    (strictGlobalHits === 0 || hasDeepOutsideGlobalPoint)
  ) {
    return {
      offset: [cMinX, cMinY],
      validationBounds: chunkBounds,
    };
  }
  return null;
}

function collectRawPointsFromExtractObject(
  rawRealms: readonly unknown[],
  rawProvinces: readonly unknown[],
  rawSettlements: readonly unknown[],
  rawRoutes: readonly unknown[],
): Vec2[] {
  const pts: Vec2[] = [];

  const pushRingPoints = (rawRing: unknown): void => {
    if (!Array.isArray(rawRing)) return;
    for (const item of rawRing) {
      const pt = parseRawVec2(item);
      if (pt) pts.push(pt);
    }
  };

  const collectAreaItems = (items: readonly unknown[]): void => {
    for (const entry of items) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const rec = entry as Record<string, unknown>;
      pushRingPoints(rec.polygon ?? rec.ring);
      const multi = rec.polygons ?? rec.coordinates;
      if (Array.isArray(multi)) {
        for (const polyItem of multi) {
          const maybeRing =
            Array.isArray(polyItem) &&
            polyItem.length > 0 &&
            Array.isArray(polyItem[0]) &&
            Array.isArray((polyItem[0] as unknown[])[0])
              ? polyItem[0]
              : polyItem;
          pushRingPoints(maybeRing);
        }
      }
    }
  };

  collectAreaItems(rawRealms);
  collectAreaItems(rawProvinces);

  for (const entry of rawSettlements) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const pt =
      parseRawVec2(rec.position) ??
      parseRawVec2(rec.pos) ??
      parseRawVec2(rec.coord) ??
      parseRawVec2(rec);
    if (pt) pts.push(pt);
  }

  for (const entry of rawRoutes) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const rawWps = Array.isArray(rec.waypoints)
      ? rec.waypoints
      : Array.isArray(rec.points)
        ? rec.points
        : [];
    pushRingPoints(rawWps);
  }

  return pts;
}

/**
 * Fault-tolerant, prototype-pollution-safe parser for AI extraction responses.
 * Automatically extracts JSON from Markdown fenced blocks or mixed Chinese prose,
 * validates & clamps coordinates against `worldBounds` (and detects/remaps chunk-local
 * coordinates against `options.chunkBounds` when supplied), and returns clear Chinese diagnostics.
 */
export function parseAiMapExtractResponse(
  rawText: string,
  worldBounds: BBox,
  options?: ParseAiMapExtractOptions,
): AiExtractParseResult {
  const warnings: string[] = [];
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    return {
      ok: false,
      error: '请先粘贴 AI 返回的识图结果文本（支持直接粘贴包含中文说明的完整回复）。',
      warnings,
    };
  }

  const bounds = normalizeBBox(worldBounds);
  const candidates = extractJsonCandidates(rawText);
  let parsedRaw: unknown = null;

  for (const cand of candidates) {
    const parsed = tryJsonParseTolerant(cand);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      parsedRaw = parsed;
      break;
    }
  }

  if (!parsedRaw || typeof parsedRaw !== 'object' || Array.isArray(parsedRaw)) {
    return {
      ok: false,
      error:
        '未能从粘贴文本中找到合法的 JSON 对象。请确认 AI 回复中包含完整的 `{ "realms": [...], "settlements": [...], "routes": [...] }` 内容。',
      warnings,
    };
  }

  const safeObj = sanitizeJsonValue(parsedRaw) as Record<string, unknown>;
  const rawRealms = Array.isArray(safeObj.realms) ? safeObj.realms : [];
  const rawProvinces = Array.isArray(safeObj.provinces) ? safeObj.provinces : [];
  const rawSettlements = Array.isArray(safeObj.settlements) ? safeObj.settlements : [];
  const rawRoutes = Array.isArray(safeObj.routes) ? safeObj.routes : [];

  const localTransform = options?.chunkBounds
    ? detectChunkLocalCoordTransform(
        collectRawPointsFromExtractObject(
          rawRealms,
          rawProvinces,
          rawSettlements,
          rawRoutes,
        ),
        options.chunkBounds,
      )
    : null;
  const activeBounds = localTransform ? localTransform.validationBounds : bounds;
  const localOffset = localTransform?.offset;
  if (localTransform) {
    warnings.push(
      `检测到该子块返回了局部相对坐标，已按子块全局边界原点 [${Math.round(localTransform.offset[0])}, ${Math.round(localTransform.offset[1])}] 自动映射至全局坐标系。`,
    );
  }

  const realms: AiExtractedRealm[] = [];
  const provinces: AiExtractedProvince[] = [];
  const settlements: AiExtractedSettlement[] = [];
  const routes: AiExtractedRoute[] = [];

  let droppedCount = 0;
  let clampedPointsCount = 0;
  let wildCoordCount = 0;
  let polygonCount = 0;

  // 1. Parse realms
  for (let i = 0; i < rawRealms.length; i += 1) {
    const entry = rawRealms[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      droppedCount += 1;
      continue;
    }
    const rec = entry as Record<string, unknown>;
    const name = typeof rec.name === 'string' ? rec.name.trim() : '';
    if (!name) {
      droppedCount += 1;
      warnings.push(`第 ${i + 1} 条势力缺少 name 名称，已忽略。`);
      continue;
    }

    const collectedRings: Vec2[][] = [];
    const singleCandidate = rec.polygon ?? rec.ring;
    if (Array.isArray(singleCandidate)) {
      const parsedRing = parsePointRing(singleCandidate, activeBounds, localOffset);
      if (parsedRing.clampedAny) clampedPointsCount += 1;
      if (parsedRing.wildAny) wildCoordCount += 1;
      if (parsedRing.ring) {
        collectedRings.push(parsedRing.ring);
      } else {
        warnings.push(`势力「${name}」的 polygon 顶点数不足 3 个或坐标越界，已跳过该轮廓。`);
      }
    }

    const multiCandidate = rec.polygons ?? rec.coordinates;
    if (Array.isArray(multiCandidate)) {
      for (const polyItem of multiCandidate) {
        // Support both `Vec2[][]` and GeoJSON-like `Vec2[][][]`
        const maybeRing =
          Array.isArray(polyItem) &&
          polyItem.length > 0 &&
          Array.isArray(polyItem[0]) &&
          Array.isArray((polyItem[0] as unknown[])[0])
            ? polyItem[0]
            : polyItem;
        const parsedRing = parsePointRing(maybeRing, activeBounds, localOffset);
        if (parsedRing.clampedAny) clampedPointsCount += 1;
        if (parsedRing.wildAny) wildCoordCount += 1;
        if (parsedRing.ring) {
          collectedRings.push(parsedRing.ring);
        }
      }
    }

    polygonCount += collectedRings.length;
    const realmItem: AiExtractedRealm = {
      name,
      type: normalizeRealmType(rec.type),
    };
    const color = normalizeHexColor(rec.color);
    if (color) realmItem.color = color;
    if (collectedRings.length === 1) {
      realmItem.polygon = collectedRings[0];
    } else if (collectedRings.length > 1) {
      realmItem.polygon = collectedRings[0];
      realmItem.polygons = collectedRings;
    }
    if (typeof rec.summary === 'string' && rec.summary.trim()) {
      realmItem.summary = rec.summary.trim();
    }
    realms.push(realmItem);
  }

  // 1.5 Parse secondary administrative provinces
  for (let i = 0; i < rawProvinces.length; i += 1) {
    const entry = rawProvinces[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      droppedCount += 1;
      continue;
    }
    const rec = entry as Record<string, unknown>;
    const name = typeof rec.name === 'string' ? rec.name.trim() : '';
    if (!name) {
      droppedCount += 1;
      warnings.push(`第 ${i + 1} 条行省缺少 name 名称，已忽略。`);
      continue;
    }

    const collectedRings: Vec2[][] = [];
    const singleCandidate = rec.polygon ?? rec.ring;
    if (Array.isArray(singleCandidate)) {
      const parsedRing = parsePointRing(singleCandidate, activeBounds, localOffset);
      if (parsedRing.clampedAny) clampedPointsCount += 1;
      if (parsedRing.wildAny) wildCoordCount += 1;
      if (parsedRing.ring) {
        collectedRings.push(parsedRing.ring);
      } else {
        warnings.push(`行省「${name}」的 polygon 顶点数不足 3 个或坐标越界，已跳过该轮廓。`);
      }
    }

    const multiCandidate = rec.polygons ?? rec.coordinates;
    if (Array.isArray(multiCandidate)) {
      for (const polyItem of multiCandidate) {
        const maybeRing =
          Array.isArray(polyItem) &&
          polyItem.length > 0 &&
          Array.isArray(polyItem[0]) &&
          Array.isArray((polyItem[0] as unknown[])[0])
            ? polyItem[0]
            : polyItem;
        const parsedRing = parsePointRing(maybeRing, activeBounds, localOffset);
        if (parsedRing.clampedAny) clampedPointsCount += 1;
        if (parsedRing.wildAny) wildCoordCount += 1;
        if (parsedRing.ring) {
          collectedRings.push(parsedRing.ring);
        }
      }
    }

    polygonCount += collectedRings.length;
    const provItem: AiExtractedProvince = {
      name,
    };
    const realmNameRaw =
      typeof rec.realmName === 'string'
        ? rec.realmName
        : typeof rec.realm === 'string'
          ? rec.realm
          : typeof rec.parentRealm === 'string'
            ? rec.parentRealm
            : '';
    if (realmNameRaw.trim()) {
      provItem.realmName = realmNameRaw.trim();
    }
    const color = normalizeHexColor(rec.color);
    if (color) provItem.color = color;
    if (collectedRings.length === 1) {
      provItem.polygon = collectedRings[0];
    } else if (collectedRings.length > 1) {
      provItem.polygon = collectedRings[0];
      provItem.polygons = collectedRings;
    }
    const summaryRaw =
      typeof rec.summary === 'string'
        ? rec.summary
        : typeof rec.notes === 'string'
          ? rec.notes
          : '';
    if (summaryRaw.trim()) {
      provItem.summary = summaryRaw.trim();
    }
    provinces.push(provItem);
  }

  // 2. Parse settlements
  for (let i = 0; i < rawSettlements.length; i += 1) {
    const entry = rawSettlements[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      droppedCount += 1;
      continue;
    }
    const rec = entry as Record<string, unknown>;
    const name = typeof rec.name === 'string' ? rec.name.trim() : '';
    if (!name) {
      droppedCount += 1;
      warnings.push(`第 ${i + 1} 条城镇缺少 name 名称，已忽略。`);
      continue;
    }

    const rawPos =
      parseRawVec2(rec.position) ??
      parseRawVec2(rec.pos) ??
      parseRawVec2(rec.coord) ??
      parseRawVec2(rec);
    if (!rawPos) {
      droppedCount += 1;
      warnings.push(`城镇「${name}」缺少合法坐标 [x, y]，已忽略。`);
      continue;
    }

    const mappedPos: Vec2 = localOffset
      ? [rawPos[0] + localOffset[0], rawPos[1] + localOffset[1]]
      : rawPos;
    const checked = validateAndClampPoint(mappedPos, activeBounds);
    if (checked.wildOutOfBounds) {
      droppedCount += 1;
      wildCoordCount += 1;
      warnings.push(
        `城镇「${name}」坐标 [${Math.round(rawPos[0])}, ${Math.round(rawPos[1])}] 严重超出全局范围，已忽略。`,
      );
      continue;
    }
    if (checked.clamped) clampedPointsCount += 1;

    const stl: AiExtractedSettlement = {
      name,
      kind: normalizeSettlementKind(rec.kind),
      position: checked.point,
    };

    const realmNameRaw =
      typeof rec.realmName === 'string'
        ? rec.realmName
        : typeof rec.realm === 'string'
          ? rec.realm
          : '';
    if (realmNameRaw.trim()) {
      stl.realmName = realmNameRaw.trim();
    }
    if (typeof rec.importance === 'number' && Number.isFinite(rec.importance)) {
      stl.importance = clamp(Math.round(rec.importance), 1, 5);
    }
    if (typeof rec.population === 'number' && Number.isFinite(rec.population) && rec.population >= 0) {
      stl.population = Math.round(rec.population);
    }
    if (typeof rec.summary === 'string' && rec.summary.trim()) {
      stl.summary = rec.summary.trim();
    }
    settlements.push(stl);
  }

  // 3. Parse routes
  for (let i = 0; i < rawRoutes.length; i += 1) {
    const entry = rawRoutes[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      droppedCount += 1;
      continue;
    }
    const rec = entry as Record<string, unknown>;
    const fromName =
      typeof rec.fromName === 'string'
        ? rec.fromName.trim()
        : typeof rec.from === 'string'
          ? rec.from.trim()
          : '';
    const toName =
      typeof rec.toName === 'string'
        ? rec.toName.trim()
        : typeof rec.to === 'string'
          ? rec.to.trim()
          : '';
    const name = typeof rec.name === 'string' ? rec.name.trim() : '';

    const waypoints: Vec2[] = [];
    const rawWaypoints = Array.isArray(rec.waypoints)
      ? rec.waypoints
      : Array.isArray(rec.points)
        ? rec.points
        : [];
    for (const wp of rawWaypoints) {
      const rawPt = parseRawVec2(wp);
      if (!rawPt) continue;
      const pt: Vec2 = localOffset
        ? [rawPt[0] + localOffset[0], rawPt[1] + localOffset[1]]
        : rawPt;
      const checked = validateAndClampPoint(pt, activeBounds);
      if (checked.wildOutOfBounds) {
        wildCoordCount += 1;
        continue;
      }
      if (checked.clamped) clampedPointsCount += 1;
      const prevWp = waypoints[waypoints.length - 1];
      if (
        !prevWp ||
        Math.hypot(checked.point[0] - prevWp[0], checked.point[1] - prevWp[1]) > 0.5
      ) {
        waypoints.push(checked.point);
      }
    }

    if (waypoints.length < 2 && !(fromName && toName)) {
      droppedCount += 1;
      warnings.push(
        `第 ${i + 1} 条路线${name ? `「${name}」` : ''}缺少有效起止地名或 2 个以上路径点，已忽略。`,
      );
      continue;
    }

    const routeItem: AiExtractedRoute = {
      kind: normalizeRouteKind(rec.kind),
    };
    if (name) routeItem.name = name;
    if (fromName) routeItem.fromName = fromName;
    if (toName) routeItem.toName = toName;
    if (waypoints.length >= 2) routeItem.waypoints = waypoints;
    if (typeof rec.summary === 'string' && rec.summary.trim()) {
      routeItem.summary = rec.summary.trim();
    }
    routes.push(routeItem);
  }

  if (wildCoordCount > 0) {
    warnings.unshift(
      `检测到 ${wildCoordCount} 处坐标严重超出地图全局范围（疑似 AI 误用了原图像素坐标而非边框刻度数字），已自动过滤。`,
    );
  }
  if (clampedPointsCount > 0) {
    warnings.push(`有 ${clampedPointsCount} 处边缘坐标略微超出边界，已自动微调贴边。`);
  }

  if (
    realms.length === 0 &&
    provinces.length === 0 &&
    settlements.length === 0 &&
    routes.length === 0
  ) {
    return {
      ok: false,
      error:
        'JSON 结构可解析，但未提取到任何有效的势力、行省、城镇或路线。请检查字段名是否为 realms / provinces / settlements / routes 及坐标是否处于全局范围内。',
      warnings,
    };
  }

  return {
    ok: true,
    payload: { realms, provinces, settlements, routes },
    warnings,
    stats: {
      realmCount: realms.length,
      provinceCount: provinces.length,
      settlementCount: settlements.length,
      routeCount: routes.length,
      polygonCount,
      droppedCount,
    },
  };
}

/* -------------------------------------------------------------------------- */
/* 7. Incremental Deduplicated Batch-Merge Planner (`world:batch`)            */
/* -------------------------------------------------------------------------- */

function normalizeNameKey(name: string): string {
  return name.trim().toLowerCase().replace(/[\s·\-—_]+/g, '');
}

function allocateNextId(prefix: string, usedIds: Set<string>): string {
  let idx = 1;
  while (usedIds.has(`${prefix}_${idx}`)) {
    idx += 1;
  }
  const id = `${prefix}_${idx}`;
  usedIds.add(id);
  return id;
}

function computeRingCentroid(ring: readonly Vec2[], fallback: Vec2): Vec2 {
  if (ring.length === 0) return fallback;
  let sx = 0;
  let sy = 0;
  for (const pt of ring) {
    sx += pt[0];
    sy += pt[1];
  }
  return [round2(sx / ring.length), round2(sy / ring.length)];
}

function pointInRing(pt: Vec2, ring: readonly Vec2[]): boolean {
  if (ring.length < 3) return false;
  const [px, py] = pt;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    const intersect =
      yi > py !== yj > py &&
      px < ((xj - xi) * (py - yi)) / (yj - yi || 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function routeKindLabelZh(kind: RouteKind): string {
  switch (kind) {
    case 'railway':
      return '铁路';
    case 'sea_lane':
      return '航线';
    case 'air_lane':
      return '飞行航线';
    default:
      return '公路';
  }
}

function makeBBoxRingCW(b: BBox): Vec2[] {
  const [x0, y0, x1, y1] = normalizeBBox(b);
  return [
    [x0, y0],
    [x1, y0],
    [x1, y1],
    [x0, y1],
    [x0, y0],
  ];
}

function getExistingRealmPolygons(
  doc: MapDocumentV1,
  scene: RenderScene,
  realmId: string,
): Vec2[][][] {
  const docRealm = doc.layers.realms.find((r) => r.id === realmId);
  if (docRealm?.geometry) {
    if (docRealm.geometry.type === 'Polygon') {
      return [docRealm.geometry.coordinates];
    }
    if (docRealm.geometry.type === 'MultiPolygon') {
      return docRealm.geometry.coordinates;
    }
  }
  const rendered = scene.realms.find((r) => r.id === realmId);
  if (rendered && rendered.polygons.length > 0) {
    return rendered.polygons;
  }
  return [];
}

function remapPayloadLocalCoordsIfNeeded(
  payload: AiMapExtractPayload,
  chunkBounds: BBox | undefined,
  warnings: string[],
): AiMapExtractPayload {
  if (!chunkBounds) return payload;
  const pts: Vec2[] = [];
  for (const r of payload.realms) {
    if (r.polygon) {
      for (const p of r.polygon) pts.push(p);
    }
    if (r.polygons) {
      for (const poly of r.polygons) {
        for (const p of poly) pts.push(p);
      }
    }
  }
  for (const pr of payload.provinces ?? []) {
    if (pr.polygon) {
      for (const p of pr.polygon) pts.push(p);
    }
    if (pr.polygons) {
      for (const poly of pr.polygons) {
        for (const p of poly) pts.push(p);
      }
    }
  }
  for (const s of payload.settlements) {
    pts.push(s.position);
  }
  for (const rt of payload.routes) {
    if (rt.waypoints) {
      for (const p of rt.waypoints) pts.push(p);
    }
  }

  const transform = detectChunkLocalCoordTransform(pts, chunkBounds);
  if (!transform) return payload;

  const [ox, oy] = transform.offset;
  const [minX, minY, maxX, maxY] = transform.validationBounds;
  const mapPt = (p: Vec2): Vec2 => [
    round2(clamp(p[0] + ox, minX, maxX)),
    round2(clamp(p[1] + oy, minY, maxY)),
  ];

  warnings.push(
    `检测到局部相对坐标负载，已按子块全局边界原点 [${Math.round(ox)}, ${Math.round(oy)}] 自动映射至全局坐标系。`,
  );

  return {
    realms: payload.realms.map((r) => ({
      ...r,
      ...(r.polygon ? { polygon: r.polygon.map(mapPt) } : {}),
      ...(r.polygons ? { polygons: r.polygons.map((poly) => poly.map(mapPt)) } : {}),
    })),
    ...(payload.provinces
      ? {
          provinces: payload.provinces.map((pr) => ({
            ...pr,
            ...(pr.polygon ? { polygon: pr.polygon.map(mapPt) } : {}),
            ...(pr.polygons ? { polygons: pr.polygons.map((poly) => poly.map(mapPt)) } : {}),
          })),
        }
      : {}),
    settlements: payload.settlements.map((s) => ({
      ...s,
      position: mapPt(s.position),
    })),
    routes: payload.routes.map((rt) => ({
      ...rt,
      ...(rt.waypoints ? { waypoints: rt.waypoints.map(mapPt) } : {}),
    })),
  };
}

const AI_REFINE_EXTENSION_KEY = 'wms.aiRefine' as const;

function readRefinedHdChunks(ext: ExtensionMap | undefined): BBox[] {
  const rec = ext?.[AI_REFINE_EXTENSION_KEY];
  if (!rec || typeof rec !== 'object') return [];
  const rawList = (rec as Record<string, unknown>).hdChunks;
  if (!Array.isArray(rawList)) return [];
  const out: BBox[] = [];
  for (let i = 0; i < rawList.length; i += 1) {
    const item = rawList[i];
    if (
      Array.isArray(item) &&
      item.length === 4 &&
      item.every((v) => typeof v === 'number' && Number.isFinite(v))
    ) {
      out.push(normalizeBBox([item[0], item[1], item[2], item[3]]));
    }
  }
  return out;
}

function buildUpdatedAiRefineExtension(
  prevChunks: readonly BBox[],
  nextChunk: BBox,
): ExtensionMap {
  const normNext = normalizeBBox(nextChunk);
  const merged: BBox[] = prevChunks.map((b): BBox => [b[0], b[1], b[2], b[3]]);
  const exists = merged.some(
    (b) =>
      Math.abs(b[0] - normNext[0]) <= 0.5 &&
      Math.abs(b[1] - normNext[1]) <= 0.5 &&
      Math.abs(b[2] - normNext[2]) <= 0.5 &&
      Math.abs(b[3] - normNext[3]) <= 0.5,
  );
  if (!exists) {
    merged.push(normNext);
  }
  return {
    [AI_REFINE_EXTENSION_KEY]: {
      hdChunks: merged,
    },
  };
}

function minDistToPolyline(pt: Vec2, polyline: readonly Vec2[]): number {
  if (polyline.length === 0) return Infinity;
  if (polyline.length === 1) {
    return Math.hypot(pt[0] - polyline[0][0], pt[1] - polyline[0][1]);
  }
  let best = Infinity;
  for (let i = 0; i < polyline.length - 1; i += 1) {
    const a = polyline[i];
    const b = polyline[i + 1];
    const vx = b[0] - a[0];
    const vy = b[1] - a[1];
    const lenSq = vx * vx + vy * vy;
    let d: number;
    if (lenSq <= 1e-12) {
      d = Math.hypot(pt[0] - a[0], pt[1] - a[1]);
    } else {
      const t = clamp(((pt[0] - a[0]) * vx + (pt[1] - a[1]) * vy) / lenSq, 0, 1);
      d = Math.hypot(pt[0] - (a[0] + t * vx), pt[1] - (a[1] + t * vy));
    }
    if (d < best) best = d;
  }
  return best;
}

function isRedundantSameNameRoute(
  incomingWaypoints: readonly Vec2[],
  incomingFromId: string | null,
  incomingToId: string | null,
  explicitName: string,
  kind: RouteKind,
  workingRoutes: readonly WorkingRouteRecord[],
  proximityThreshold: number,
): boolean {
  if (!explicitName) return false;
  const targetKey = normalizeNameKey(explicitName);
  const dupThreshold = Math.max(48, proximityThreshold * 2);
  const startPt = incomingWaypoints[0];
  const endPt = incomingWaypoints[incomingWaypoints.length - 1];

  for (let i = 0; i < workingRoutes.length; i += 1) {
    const ex = workingRoutes[i];
    if (ex.removed || ex.kind !== kind) continue;
    if (normalizeNameKey(ex.name) !== targetKey) continue;

    // Two fully-settled routes sharing the same explicit name & kind remain deduplicated
    if (incomingFromId && incomingToId && ex.fromId && ex.toId) {
      return true;
    }

    // Spatially redundant sub-span / overlapping duplicate of an existing same-name route
    if (
      startPt &&
      endPt &&
      ex.waypoints.length >= 2 &&
      minDistToPolyline(startPt, ex.waypoints) <= dupThreshold &&
      minDistToPolyline(endPt, ex.waypoints) <= dupThreshold
    ) {
      return true;
    }
  }
  return false;
}

function spliceStitchedWaypoints(
  chainA: readonly Vec2[],
  chainB: readonly Vec2[],
): Vec2[] {
  if (chainA.length === 0) return chainB.map((p): Vec2 => [p[0], p[1]]);
  if (chainB.length === 0) return chainA.map((p): Vec2 => [p[0], p[1]]);

  const aPts = chainA.map((p): Vec2 => [p[0], p[1]]);
  const bPts = chainB.map((p): Vec2 => [p[0], p[1]]);
  const aLast = aPts[aPts.length - 1];
  const bFirst = bPts[0];
  const gapDist = Math.hypot(bFirst[0] - aLast[0], bFirst[1] - aLast[1]);

  let combined: Vec2[];
  if (gapDist <= 2) {
    combined = [...aPts, ...bPts.slice(1)];
  } else {
    const aPrev = aPts[aPts.length - 2];
    const bNext = bPts[1];
    const gapX = bFirst[0] - aLast[0];
    const gapY = bFirst[1] - aLast[1];
    const aDirX = aPrev ? aLast[0] - aPrev[0] : 0;
    const aDirY = aPrev ? aLast[1] - aPrev[1] : 0;
    const bDirX = bNext ? bNext[0] - bFirst[0] : 0;
    const bDirY = bNext ? bNext[1] - bFirst[1] : 0;

    // Detect backward overlap inside the chunk overlap strip (prevents Z-shaped backtrack kinks)
    const backwardOverlap =
      gapX * aDirX + gapY * aDirY < 0 || gapX * bDirX + gapY * bDirY < 0;

    if (backwardOverlap) {
      const mid: Vec2 = [
        round2((aLast[0] + bFirst[0]) * 0.5),
        round2((aLast[1] + bFirst[1]) * 0.5),
      ];

      // Symmetrically trim trailing interior vertices of chainA lying at/ahead of midpoint
      let aEndIdx = aPts.length - 1;
      const aLen = Math.hypot(aDirX, aDirY);
      if (aLen > 1e-6) {
        const aux = aDirX / aLen;
        const auy = aDirY / aLen;
        while (aEndIdx > 1) {
          const pt = aPts[aEndIdx - 1];
          const prev = aPts[aEndIdx - 2];
          const pastMid = (pt[0] - mid[0]) * aux + (pt[1] - mid[1]) * auy >= -1;
          const turnsBack =
            (pt[0] - prev[0]) * (mid[0] - pt[0]) + (pt[1] - prev[1]) * (mid[1] - pt[1]) < 0;
          if (pastMid || turnsBack) {
            aEndIdx -= 1;
          } else {
            break;
          }
        }
      }
      const trimmedA = aPts.slice(0, aEndIdx);

      // Symmetrically trim leading interior vertices of chainB lying at/behind midpoint
      let bStartIdx = 1;
      const bLen = Math.hypot(bDirX, bDirY);
      if (bLen > 1e-6) {
        const bux = bDirX / bLen;
        const buy = bDirY / bLen;
        while (bStartIdx < bPts.length - 1) {
          const pt = bPts[bStartIdx];
          const next = bPts[bStartIdx + 1];
          const behindMid = (pt[0] - mid[0]) * bux + (pt[1] - mid[1]) * buy <= 1;
          const turnsBack =
            (pt[0] - mid[0]) * (next[0] - pt[0]) + (pt[1] - mid[1]) * (next[1] - pt[1]) < 0;
          if (behindMid || turnsBack) {
            bStartIdx += 1;
          } else {
            break;
          }
        }
      }
      combined = [...trimmedA, mid, ...bPts.slice(bStartIdx)];
    } else {
      combined = [...aPts, ...bPts];
    }
  }

  // Deduplicate consecutive near-identical vertices
  const cleaned: Vec2[] = [];
  for (let i = 0; i < combined.length; i += 1) {
    const pt = combined[i];
    const prev = cleaned[cleaned.length - 1];
    if (!prev || Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) > 0.5) {
      cleaned.push(pt);
    }
  }
  return cleaned;
}

interface WorkingRouteRecord {
  id: string;
  name: string;
  kind: RouteKind;
  fromId: string | null;
  toId: string | null;
  waypoints: Vec2[];
  summary?: string;
  locked: boolean;
  fromExisting: boolean;
  createMutation?: RouteCreateMutation;
  removed?: boolean;
}

interface RouteStitchCandidate {
  target: WorkingRouteRecord;
  mode: 'append' | 'append_rev' | 'prepend' | 'prepend_rev';
  seamDist: number;
  sameName: boolean;
  mergedFromId: string | null;
  mergedToId: string | null;
  mergedWaypoints: Vec2[];
}

function findBestRouteStitchMatch(
  incoming: {
    id?: string;
    name: string;
    kind: RouteKind;
    fromId: string | null;
    toId: string | null;
    waypoints: Vec2[];
  },
  workingRoutes: readonly WorkingRouteRecord[],
  proximityThreshold: number,
): RouteStitchCandidate | null {
  if (incoming.waypoints.length < 2) return null;

  const namedSeamThreshold = Math.max(96, proximityThreshold * 4);
  const anonSeamThreshold = Math.max(48, proximityThreshold * 2);
  const inNameKey = incoming.name ? normalizeNameKey(incoming.name) : '';

  const bStart = incoming.waypoints[0];
  const bSecond = incoming.waypoints[1];
  const bEnd = incoming.waypoints[incoming.waypoints.length - 1];
  const bPrevEnd = incoming.waypoints[incoming.waypoints.length - 2];

  let best: RouteStitchCandidate | null = null;

  for (let i = 0; i < workingRoutes.length; i += 1) {
    const existing = workingRoutes[i];
    if (existing.removed || existing.locked) continue;
    if (incoming.id && existing.id === incoming.id) continue;
    if (existing.kind !== incoming.kind) continue;
    if (existing.waypoints.length < 2) continue;

    const exNameKey = existing.name ? normalizeNameKey(existing.name) : '';
    const sameName = Boolean(inNameKey && exNameKey && inNameKey === exNameKey);

    const aStart = existing.waypoints[0];
    const aSecond = existing.waypoints[1];
    const aEnd = existing.waypoints[existing.waypoints.length - 1];
    const aPrevEnd = existing.waypoints[existing.waypoints.length - 2];

    const configs: Array<{
      mode: RouteStitchCandidate['mode'];
      canJoin: boolean;
      aSeam: Vec2;
      aPrev: Vec2;
      aOther: Vec2;
      bSeam: Vec2;
      bNext: Vec2;
      bOther: Vec2;
      mergedFromId: string | null;
      mergedToId: string | null;
    }> = [
      {
        mode: 'append',
        canJoin: existing.toId === null && incoming.fromId === null,
        aSeam: aEnd,
        aPrev: aPrevEnd,
        aOther: aStart,
        bSeam: bStart,
        bNext: bSecond,
        bOther: bEnd,
        mergedFromId: existing.fromId,
        mergedToId: incoming.toId,
      },
      {
        mode: 'append_rev',
        canJoin: existing.toId === null && incoming.toId === null,
        aSeam: aEnd,
        aPrev: aPrevEnd,
        aOther: aStart,
        bSeam: bEnd,
        bNext: bPrevEnd,
        bOther: bStart,
        mergedFromId: existing.fromId,
        mergedToId: incoming.fromId,
      },
      {
        mode: 'prepend',
        canJoin: existing.fromId === null && incoming.toId === null,
        aSeam: aStart,
        aPrev: aSecond,
        aOther: aEnd,
        bSeam: bEnd,
        bNext: bPrevEnd,
        bOther: bStart,
        mergedFromId: incoming.fromId,
        mergedToId: existing.toId,
      },
      {
        mode: 'prepend_rev',
        canJoin: existing.fromId === null && incoming.fromId === null,
        aSeam: aStart,
        aPrev: aSecond,
        aOther: aEnd,
        bSeam: bStart,
        bNext: bSecond,
        bOther: bEnd,
        mergedFromId: incoming.toId,
        mergedToId: existing.toId,
      },
    ];

    for (let ci = 0; ci < configs.length; ci += 1) {
      const cfg = configs[ci];
      if (!cfg.canJoin) continue;
      if (
        cfg.mergedFromId &&
        cfg.mergedToId &&
        cfg.mergedFromId === cfg.mergedToId
      ) {
        continue;
      }

      const seamDist = Math.hypot(
        cfg.aSeam[0] - cfg.bSeam[0],
        cfg.aSeam[1] - cfg.bSeam[1],
      );
      const maxDist = sameName ? namedSeamThreshold : anonSeamThreshold;
      if (seamDist > maxDist) continue;

      const otherDist = Math.hypot(
        cfg.aOther[0] - cfg.bOther[0],
        cfg.aOther[1] - cfg.bOther[1],
      );
      if (otherDist <= Math.max(proximityThreshold, seamDist)) continue;

      // Compute directional alignment across the seam (prevents folding duplicate segments back)
      const ax = cfg.aSeam[0] - cfg.aPrev[0];
      const ay = cfg.aSeam[1] - cfg.aPrev[1];
      const bx = cfg.bNext[0] - cfg.bSeam[0];
      const by = cfg.bNext[1] - cfg.bSeam[1];
      const aLen = Math.hypot(ax, ay);
      const bLen = Math.hypot(bx, by);
      const cosAlign =
        aLen > 1e-6 && bLen > 1e-6
          ? (ax * bx + ay * by) / (aLen * bLen)
          : 1;

      if (sameName ? cosAlign < -0.35 : cosAlign < 0.5) {
        continue;
      }

      const isBetter =
        !best ||
        (sameName && !best.sameName) ||
        (sameName === best.sameName && seamDist < best.seamDist);

      if (isBetter) {
        let mergedWaypoints: Vec2[];
        if (cfg.mode === 'append') {
          mergedWaypoints = spliceStitchedWaypoints(existing.waypoints, incoming.waypoints);
        } else if (cfg.mode === 'append_rev') {
          mergedWaypoints = spliceStitchedWaypoints(
            existing.waypoints,
            [...incoming.waypoints].reverse(),
          );
        } else if (cfg.mode === 'prepend') {
          mergedWaypoints = spliceStitchedWaypoints(incoming.waypoints, existing.waypoints);
        } else {
          mergedWaypoints = spliceStitchedWaypoints(
            [...incoming.waypoints].reverse(),
            existing.waypoints,
          );
        }

        best = {
          target: existing,
          mode: cfg.mode,
          seamDist,
          sameName,
          mergedFromId: cfg.mergedFromId,
          mergedToId: cfg.mergedToId,
          mergedWaypoints,
        };
      }
    }
  }

  return best;
}

/**
 * Plans an incremental, deduplicated merge of AI-extracted realms, settlements, and routes
 * into a single atomic `world:batch` mutation (undoable with one `Ctrl+Z` step):
 *
 * - Realms: matches existing realms by normalized name (preserving `locked: true`),
 *   creating new realms or appending custom boundary polygons via `realm:addPolygon`.
 *   When `options.chunkBounds` is provided for a non-macro HD chunk, replaces coarse macro
 *   geometry inside `chunkBounds` with the HD chunk's refined polygon (preserving concave bays!).
 * - Settlements: deduplicates by normalized name OR Euclidean distance `<= proximityThreshold`
 *   (default 24 logical units), strictly preserving existing `locked: true` settlements.
 * - Routes: auto-links `fromName`/`toName` to existing or newly created settlements,
 *   stitches continuous cross-chunk road fragments into unified routes, and deduplicates
 *   redundant endpoint pairs or duplicate spans.
 */
export function planAiExtractMergeMutations(
  doc: MapDocumentV1,
  scene: RenderScene,
  payload: AiMapExtractPayload,
  options?: PlanAiExtractMergeOptions,
): AiExtractMergePlan {
  const proximityThreshold = Math.max(
    0,
    options?.proximityThreshold !== undefined && Number.isFinite(options.proximityThreshold)
      ? options.proximityThreshold
      : DEFAULT_AI_PROXIMITY_THRESHOLD,
  );
  const hdChunkBounds =
    options?.chunkBounds && options.isMacro !== true
      ? normalizeBBox(options.chunkBounds)
      : null;

  const mutations: SingleWorldMutation[] = [];
  const warnings: string[] = [];
  const effectivePayload = hdChunkBounds
    ? remapPayloadLocalCoordsIfNeeded(payload, hdChunkBounds, warnings)
    : payload;
  const stats: AiExtractMergeStats = {
    realmsCreated: 0,
    realmsUpdated: 0,
    realmPolygonsAdded: 0,
    provincesCreated: 0,
    provincesUpdated: 0,
    provincePolygonsAdded: 0,
    settlementsCreated: 0,
    settlementsUpdated: 0,
    settlementsSkippedLocked: 0,
    settlementsSkippedDuplicate: 0,
    routesCreated: 0,
    routesSkippedDuplicate: 0,
    routesSkippedInvalid: 0,
  };

  const existingProvinces = doc.layers.provinces ?? [];
  const usedRealmIds = new Set<string>(doc.layers.realms.map((r) => r.id));
  const usedProvinceIds = new Set<string>(existingProvinces.map((p) => p.id));
  const usedSettlementIds = new Set<string>(doc.layers.settlements.map((s) => s.id));
  const usedRouteIds = new Set<string>(doc.layers.routes.map((r) => r.id));

  const fallbackCenter: Vec2 = [
    round2(doc.coordinateSystem.width * 0.5),
    round2(doc.coordinateSystem.height * 0.5),
  ];

  // Track realms (existing + newly planned in this batch)
  interface WorkingRealm {
    id: string;
    name: string;
    locked: boolean;
    hasSummary: boolean;
    fromExisting: boolean;
  }
  const realmByNameKey = new Map<string, WorkingRealm>();
  for (const r of doc.layers.realms) {
    realmByNameKey.set(normalizeNameKey(r.name), {
      id: r.id,
      name: r.name,
      locked: Boolean(r.locked),
      hasSummary: Boolean(r.summary?.trim()),
      fromExisting: true,
    });
  }

  let paletteIdx = doc.layers.realms.length;
  const updatedRealmIds = new Set<string>();
  const refinedRealmIds = new Set<string>();
  const plannedRealmRings: Array<{ realmId: string; ring: Vec2[] }> = [];
  const hdChunkClipRing = hdChunkBounds ? makeBBoxRingCW(hdChunkBounds) : null;

  /* ---- Phase 1: Realms & Custom Polygon Borders ---- */
  for (const extracted of effectivePayload.realms) {
    const cleanName = extracted.name.trim();
    if (!cleanName) continue;
    const key = normalizeNameKey(cleanName);

    const rings: Vec2[][] = [];
    if (Array.isArray(extracted.polygons) && extracted.polygons.length > 0) {
      for (const poly of extracted.polygons) {
        if (Array.isArray(poly) && poly.length >= 3) {
          rings.push(poly.map((p): Vec2 => [p[0], p[1]]));
        }
      }
    } else if (Array.isArray(extracted.polygon) && extracted.polygon.length >= 3) {
      rings.push(extracted.polygon.map((p): Vec2 => [p[0], p[1]]));
    }

    const existing = realmByNameKey.get(key);
    if (existing) {
      if (existing.locked) {
        warnings.push(`势力「${existing.name}」已锁定，保留原边界与信息未覆盖。`);
        continue;
      }
      let touched = false;
      if (extracted.summary?.trim() && !existing.hasSummary) {
        mutations.push({
          type: 'realm:update',
          id: existing.id,
          patch: { summary: extracted.summary.trim() },
        });
        existing.hasSummary = true;
        touched = true;
      }

      // HD Concave Bay Refinement: when refining an existing realm inside a non-macro HD chunk,
      // replace ONLY the unrefined portion of `hdChunkBounds` (excluding overlap strips already
      // refined by earlier HD chunks) so concave bays are carved cleanly without tearing seams.
      let replacedWithHd = false;
      if (
        hdChunkBounds &&
        hdChunkClipRing &&
        rings.length > 0 &&
        existing.fromExisting &&
        !refinedRealmIds.has(existing.id)
      ) {
        refinedRealmIds.add(existing.id);
        const docRealm = doc.layers.realms.find((r) => r.id === existing.id);
        const prevHdChunks = readRefinedHdChunks(docRealm?.extensions);
        const unrefinedClipPolys =
          prevHdChunks.length === 0
            ? [[hdChunkClipRing]]
            : subtractRealmOverlap(
                [[hdChunkClipRing]],
                prevHdChunks.map((b) => [makeBBoxRingCW(b)]),
              );
        const existingPolys = getExistingRealmPolygons(doc, scene, existing.id);
        if (existingPolys.length > 0 && unrefinedClipPolys.length > 0) {
          const clippedExisting = subtractRealmOverlap(existingPolys, unrefinedClipPolys);
          if (clippedExisting.length > 0) {
            for (let ci = 0; ci < clippedExisting.length; ci += 1) {
              const poly = clippedExisting[ci];
              mutations.push({
                type: 'realm:addPolygon',
                realmId: existing.id,
                ring: poly[0],
                ...(poly.length > 1 ? { holes: poly.slice(1) } : {}),
                mode: ci === 0 ? 'replace' : 'append',
                smoothPasses: 0,
                subtractOthers: false,
                updateSettlements: false,
              });
            }
            for (const ring of rings) {
              mutations.push({
                type: 'realm:addPolygon',
                realmId: existing.id,
                ring,
                mode: 'append',
                smoothPasses: 0,
                subtractOthers: true,
                updateSettlements: true,
              });
              plannedRealmRings.push({ realmId: existing.id, ring });
              stats.realmPolygonsAdded += 1;
            }
          } else {
            for (let ri = 0; ri < rings.length; ri += 1) {
              const ring = rings[ri];
              mutations.push({
                type: 'realm:addPolygon',
                realmId: existing.id,
                ring,
                mode: ri === 0 ? 'replace' : 'append',
                smoothPasses: 0,
                subtractOthers: true,
                updateSettlements: true,
              });
              plannedRealmRings.push({ realmId: existing.id, ring });
              stats.realmPolygonsAdded += 1;
            }
          }
          touched = true;
          replacedWithHd = true;
        }
        mutations.push({
          type: 'realm:update',
          id: existing.id,
          patch: {
            extensions: buildUpdatedAiRefineExtension(prevHdChunks, hdChunkBounds),
          },
        });
      }

      if (!replacedWithHd) {
        for (const ring of rings) {
          mutations.push({
            type: 'realm:addPolygon',
            realmId: existing.id,
            ring,
            mode: 'append',
            smoothPasses: 0,
            updateSettlements: true,
          });
          plannedRealmRings.push({ realmId: existing.id, ring });
          stats.realmPolygonsAdded += 1;
          touched = true;
        }
      }

      if (touched && existing.fromExisting && !updatedRealmIds.has(existing.id)) {
        updatedRealmIds.add(existing.id);
        stats.realmsUpdated += 1;
      }
      continue;
    }

    const newRealmId = allocateNextId('realm', usedRealmIds);
    const color =
      extracted.color ??
      AI_REALM_COLOR_PALETTE[paletteIdx++ % AI_REALM_COLOR_PALETTE.length];
    const anchor =
      rings.length > 0 ? computeRingCentroid(rings[0], fallbackCenter) : fallbackCenter;

    mutations.push({
      type: 'realm:create',
      realm: {
        id: newRealmId,
        name: cleanName,
        type: extracted.type ?? 'kingdom',
        color,
        labelAnchor: anchor,
        summary: extracted.summary?.trim() || undefined,
        source: 'manual',
        allowAnyCanvas: true,
        ...(hdChunkBounds && rings.length > 0
          ? { extensions: buildUpdatedAiRefineExtension([], hdChunkBounds) }
          : {}),
      },
    });
    stats.realmsCreated += 1;

    for (const ring of rings) {
      mutations.push({
        type: 'realm:addPolygon',
        realmId: newRealmId,
        ring,
        mode: 'append',
        smoothPasses: 0,
        updateSettlements: true,
      });
      plannedRealmRings.push({ realmId: newRealmId, ring });
      stats.realmPolygonsAdded += 1;
    }

    realmByNameKey.set(key, {
      id: newRealmId,
      name: cleanName,
      locked: false,
      hasSummary: Boolean(extracted.summary?.trim()),
      fromExisting: false,
    });
  }

  /* ---- Phase 1.5: Secondary Administrative Provinces (Dedup + Realm Link + Boolean Fusion) ---- */
  interface WorkingProvince {
    id: string;
    name: string;
    realmId: string | null;
    locked: boolean;
    hasNotes: boolean;
    fromExisting: boolean;
  }

  const provinceByNameKey = new Map<string, WorkingProvince>();
  for (const p of existingProvinces) {
    provinceByNameKey.set(normalizeNameKey(p.name), {
      id: p.id,
      name: p.name,
      realmId: p.realmId ?? null,
      locked: Boolean(p.locked),
      hasNotes: Boolean(p.notes?.trim()),
      fromExisting: true,
    });
  }

  const updatedProvinceIds = new Set<string>();
  const refinedProvinceIds = new Set<string>();
  const resolveRealmIdAtPoint = (pt: Vec2): string | null => {
    const plannedHit = plannedRealmRings.find((item) => pointInRing(pt, item.ring));
    if (plannedHit) return plannedHit.realmId;
    for (const renderedRealm of scene.realms) {
      for (const poly of renderedRealm.polygons) {
        if (poly[0] && pointInRing(pt, poly[0])) {
          return renderedRealm.id;
        }
      }
    }
    return null;
  };

  for (const extracted of effectivePayload.provinces ?? []) {
    const cleanName = extracted.name.trim();
    if (!cleanName) continue;
    const key = normalizeNameKey(cleanName);

    const rings: Vec2[][] = [];
    if (Array.isArray(extracted.polygons) && extracted.polygons.length > 0) {
      for (const poly of extracted.polygons) {
        if (Array.isArray(poly) && poly.length >= 3) {
          rings.push(poly.map((p): Vec2 => [p[0], p[1]]));
        }
      }
    } else if (Array.isArray(extracted.polygon) && extracted.polygon.length >= 3) {
      rings.push(extracted.polygon.map((p): Vec2 => [p[0], p[1]]));
    }

    const namedRealm = extracted.realmName
      ? realmByNameKey.get(normalizeNameKey(extracted.realmName))
      : undefined;
    const anchor =
      rings.length > 0 ? computeRingCentroid(rings[0], fallbackCenter) : fallbackCenter;
    const resolvedRealmId =
      namedRealm?.id ?? (rings.length > 0 ? resolveRealmIdAtPoint(anchor) : null);

    const existing = provinceByNameKey.get(key);
    if (existing) {
      if (existing.locked) {
        warnings.push(`行省「${existing.name}」已锁定，保留原边界与信息未覆盖。`);
        continue;
      }
      let touched = false;
      const patch: Record<string, unknown> = {};
      if (extracted.summary?.trim() && !existing.hasNotes) {
        patch.notes = extracted.summary.trim();
        existing.hasNotes = true;
      }
      if (!existing.realmId && resolvedRealmId) {
        patch.realmId = resolvedRealmId;
        existing.realmId = resolvedRealmId;
      }
      if (Object.keys(patch).length > 0) {
        mutations.push({
          type: 'province:update',
          id: existing.id,
          patch,
        });
        touched = true;
      }

      let replacedProvWithHd = false;
      if (
        hdChunkBounds &&
        hdChunkClipRing &&
        rings.length > 0 &&
        existing.fromExisting &&
        !refinedProvinceIds.has(existing.id)
      ) {
        refinedProvinceIds.add(existing.id);
        const docProv = existingProvinces.find((p) => p.id === existing.id);
        const prevProvHdChunks = readRefinedHdChunks(docProv?.extensions);
        const unrefinedProvClipPolys =
          prevProvHdChunks.length === 0
            ? [[hdChunkClipRing]]
            : subtractRealmOverlap(
                [[hdChunkClipRing]],
                prevProvHdChunks.map((b) => [makeBBoxRingCW(b)]),
              );
        if (docProv && docProv.polygons.length > 0 && unrefinedProvClipPolys.length > 0) {
          const clippedProv = subtractRealmOverlap(docProv.polygons, unrefinedProvClipPolys);
          if (clippedProv.length > 0) {
            for (let ci = 0; ci < clippedProv.length; ci += 1) {
              const poly = clippedProv[ci];
              mutations.push({
                type: 'province:addPolygon',
                provinceId: existing.id,
                ring: poly[0],
                ...(poly.length > 1 ? { holes: poly.slice(1) } : {}),
                mode: ci === 0 ? 'replace' : 'append',
                smoothPasses: 0,
                subtractOthers: false,
              });
            }
            for (const ring of rings) {
              mutations.push({
                type: 'province:addPolygon',
                provinceId: existing.id,
                ring,
                mode: 'append',
                smoothPasses: 0,
                subtractOthers: true,
              });
              stats.provincePolygonsAdded += 1;
            }
          } else {
            for (let ri = 0; ri < rings.length; ri += 1) {
              mutations.push({
                type: 'province:addPolygon',
                provinceId: existing.id,
                ring: rings[ri],
                mode: ri === 0 ? 'replace' : 'append',
                smoothPasses: 0,
                subtractOthers: true,
              });
              stats.provincePolygonsAdded += 1;
            }
          }
          touched = true;
          replacedProvWithHd = true;
        }
        mutations.push({
          type: 'province:update',
          id: existing.id,
          patch: {
            extensions: buildUpdatedAiRefineExtension(prevProvHdChunks, hdChunkBounds),
          },
        });
      }

      if (!replacedProvWithHd) {
        for (const ring of rings) {
          mutations.push({
            type: 'province:addPolygon',
            provinceId: existing.id,
            ring,
            mode: 'append',
            smoothPasses: 0,
            subtractOthers: true,
          });
          stats.provincePolygonsAdded += 1;
          touched = true;
        }
      }

      if (touched && existing.fromExisting && !updatedProvinceIds.has(existing.id)) {
        updatedProvinceIds.add(existing.id);
        stats.provincesUpdated += 1;
      }
      continue;
    }

    const newProvId = allocateNextId('prov', usedProvinceIds);
    mutations.push({
      type: 'province:create',
      province: {
        id: newProvId,
        name: cleanName,
        realmId: resolvedRealmId,
        color: extracted.color,
        labelAnchor: anchor,
        notes: extracted.summary?.trim() || undefined,
        source: 'manual',
        ...(hdChunkBounds && rings.length > 0
          ? { extensions: buildUpdatedAiRefineExtension([], hdChunkBounds) }
          : {}),
      },
    });
    stats.provincesCreated += 1;

    for (const ring of rings) {
      mutations.push({
        type: 'province:addPolygon',
        provinceId: newProvId,
        ring,
        mode: 'append',
        smoothPasses: 0,
        subtractOthers: true,
      });
      stats.provincePolygonsAdded += 1;
    }

    provinceByNameKey.set(key, {
      id: newProvId,
      name: cleanName,
      realmId: resolvedRealmId,
      locked: false,
      hasNotes: Boolean(extracted.summary?.trim()),
      fromExisting: false,
    });
  }

  /* ---- Phase 2: Settlements (Name + Proximity Deduplication & Locked Protection) ---- */
  interface WorkingSettlement {
    id: string;
    name: string;
    kind: SettlementKind;
    position: Vec2;
    realmId: string | null;
    summary?: string;
    locked: boolean;
    fromExisting: boolean;
  }

  const workingSettlements: WorkingSettlement[] = doc.layers.settlements.map((s) => ({
    id: s.id,
    name: s.name,
    kind: s.kind,
    position: [s.position[0], s.position[1]],
    realmId: s.realmId ?? null,
    summary: s.summary,
    locked: Boolean(s.locked),
    fromExisting: true,
  }));

  const settlementByNameKey = new Map<string, WorkingSettlement>();
  for (const s of workingSettlements) {
    settlementByNameKey.set(normalizeNameKey(s.name), s);
  }

  const updatedSettlementIds = new Set<string>();

  for (const extracted of effectivePayload.settlements) {
    const cleanName = extracted.name.trim();
    if (!cleanName) continue;
    const nameKey = normalizeNameKey(cleanName);
    const namedRealm = extracted.realmName
      ? realmByNameKey.get(normalizeNameKey(extracted.realmName))
      : undefined;
    const spatialRealmId =
      namedRealm?.id ??
      plannedRealmRings.find((item) => pointInRing(extracted.position, item.ring))
        ?.realmId;

    // Match priority 1: exact normalized name
    let matched = settlementByNameKey.get(nameKey);

    // Match priority 2: spatial proximity <= proximityThreshold (handles chunk overlap duplicates)
    if (!matched && proximityThreshold > 0) {
      let bestDist = proximityThreshold;
      for (const candidate of workingSettlements) {
        const d = Math.hypot(
          candidate.position[0] - extracted.position[0],
          candidate.position[1] - extracted.position[1],
        );
        if (d <= bestDist) {
          bestDist = d;
          matched = candidate;
        }
      }
    }

    if (matched) {
      // Alias extracted name to matched settlement so routes in this payload link smoothly
      if (!settlementByNameKey.has(nameKey)) {
        settlementByNameKey.set(nameKey, matched);
      }

      if (matched.locked) {
        stats.settlementsSkippedLocked += 1;
        warnings.push(`聚落「${matched.name}」已锁定，保留原精修数据未覆盖。`);
        continue;
      }

      if (!matched.fromExisting) {
        stats.settlementsSkippedDuplicate += 1;
        continue;
      }

      // Non-destructive enrichment on existing unlocked settlement
      const patch: Partial<Omit<MapDocumentV1['layers']['settlements'][number], 'id'>> = {};
      if (!matched.summary?.trim() && extracted.summary?.trim()) {
        patch.summary = extracted.summary.trim();
        matched.summary = patch.summary;
      }
      if (!matched.realmId && spatialRealmId) {
        patch.realmId = spatialRealmId;
        matched.realmId = spatialRealmId;
      }
      if (
        normalizeNameKey(matched.name) === nameKey &&
        matched.kind === 'town' &&
        extracted.kind &&
        extracted.kind !== 'town'
      ) {
        patch.kind = extracted.kind;
        matched.kind = extracted.kind;
      }

      if (Object.keys(patch).length > 0) {
        mutations.push({
          type: 'settlement:update',
          id: matched.id,
          patch,
        });
        if (!updatedSettlementIds.has(matched.id)) {
          updatedSettlementIds.add(matched.id);
          stats.settlementsUpdated += 1;
        }
      } else {
        stats.settlementsSkippedDuplicate += 1;
      }
      continue;
    }

    const newSettleId = allocateNextId('settle', usedSettlementIds);
    const kind: SettlementKind = extracted.kind ?? 'town';
    mutations.push({
      type: 'settlement:create',
      settlement: {
        id: newSettleId,
        name: cleanName,
        kind,
        status: 'thriving',
        position: [extracted.position[0], extracted.position[1]],
        realmId: spatialRealmId,
        importance: extracted.importance,
        population: extracted.population,
        summary: extracted.summary?.trim() || undefined,
        source: 'manual',
      },
    });
    stats.settlementsCreated += 1;

    const createdRecord: WorkingSettlement = {
      id: newSettleId,
      name: cleanName,
      kind,
      position: [extracted.position[0], extracted.position[1]],
      realmId: spatialRealmId ?? null,
      summary: extracted.summary?.trim() || undefined,
      locked: false,
      fromExisting: false,
    };
    workingSettlements.push(createdRecord);
    settlementByNameKey.set(nameKey, createdRecord);
  }

  /* ---- Phase 3: Routes (Endpoint Resolution, Cross-Chunk Stitching & Deduplication) ---- */
  const existingEndpointKeys = new Set<string>();
  const existingRouteNameKeys = new Set<string>();
  const workingRoutes: WorkingRouteRecord[] = doc.layers.routes.map((r) => ({
    id: r.id,
    name: r.name,
    kind: r.kind,
    fromId: r.fromId ?? null,
    toId: r.toId ?? null,
    waypoints: r.waypoints.map((p): Vec2 => [p[0], p[1]]),
    summary: r.summary,
    locked: Boolean(r.locked),
    fromExisting: true,
  }));

  for (const r of workingRoutes) {
    if (r.fromId && r.toId) {
      const pair = [r.fromId, r.toId].sort().join('::');
      existingEndpointKeys.add(`${pair}::${r.kind}`);
    }
    if (r.name.trim()) {
      existingRouteNameKeys.add(`${normalizeNameKey(r.name)}::${r.kind}`);
    }
  }

  const allowTerrainAutoPath =
    !doc.view.backdrop && scene.landmasses.length > 0;

  const commitWorkingRouteUpdate = (target: WorkingRouteRecord): void => {
    if (target.fromExisting) {
      mutations.push({
        type: 'route:update',
        id: target.id,
        patch: {
          name: target.name,
          fromId: target.fromId,
          toId: target.toId,
          waypoints: target.waypoints.map((p): Vec2 => [p[0], p[1]]),
          ...(target.summary ? { summary: target.summary } : {}),
        },
      });
    } else if (target.createMutation) {
      target.createMutation.route.name = target.name;
      target.createMutation.route.fromId = target.fromId;
      target.createMutation.route.toId = target.toId;
      target.createMutation.route.waypoints = target.waypoints.map((p): Vec2 => [p[0], p[1]]);
      target.createMutation.route.autoPath = false;
      if (target.summary) {
        target.createMutation.route.summary = target.summary;
      }
    }
    if (target.fromId && target.toId) {
      const pair = [target.fromId, target.toId].sort().join('::');
      existingEndpointKeys.add(`${pair}::${target.kind}`);
    }
    if (target.name.trim()) {
      existingRouteNameKeys.add(`${normalizeNameKey(target.name)}::${target.kind}`);
    }
  };

  for (const extracted of effectivePayload.routes) {
    const kind: RouteKind = extracted.kind ?? 'road';
    const fromSettle = extracted.fromName
      ? settlementByNameKey.get(normalizeNameKey(extracted.fromName))
      : undefined;
    const toSettle = extracted.toName
      ? settlementByNameKey.get(normalizeNameKey(extracted.toName))
      : undefined;

    if (fromSettle && toSettle && fromSettle.id === toSettle.id) {
      stats.routesSkippedInvalid += 1;
      continue;
    }

    let waypoints: Vec2[] | undefined;
    if (extracted.waypoints && extracted.waypoints.length >= 2) {
      waypoints = extracted.waypoints.map((p): Vec2 => [p[0], p[1]]);
      const snapThreshold = Math.max(48, proximityThreshold * 2);

      // Re-orient waypoints if AI traced them in reverse order relative to matched settlement(s)
      if (fromSettle && toSettle) {
        const directScore =
          Math.hypot(
            waypoints[0][0] - fromSettle.position[0],
            waypoints[0][1] - fromSettle.position[1],
          ) +
          Math.hypot(
            waypoints[waypoints.length - 1][0] - toSettle.position[0],
            waypoints[waypoints.length - 1][1] - toSettle.position[1],
          );
        const reverseScore =
          Math.hypot(
            waypoints[0][0] - toSettle.position[0],
            waypoints[0][1] - toSettle.position[1],
          ) +
          Math.hypot(
            waypoints[waypoints.length - 1][0] - fromSettle.position[0],
            waypoints[waypoints.length - 1][1] - fromSettle.position[1],
          );
        if (reverseScore + 20 < directScore) {
          waypoints.reverse();
        }
      } else if (fromSettle) {
        const startDist = Math.hypot(
          waypoints[0][0] - fromSettle.position[0],
          waypoints[0][1] - fromSettle.position[1],
        );
        const endDist = Math.hypot(
          waypoints[waypoints.length - 1][0] - fromSettle.position[0],
          waypoints[waypoints.length - 1][1] - fromSettle.position[1],
        );
        if (endDist + 20 < startDist) {
          waypoints.reverse();
        }
      } else if (toSettle) {
        const startDist = Math.hypot(
          waypoints[0][0] - toSettle.position[0],
          waypoints[0][1] - toSettle.position[1],
        );
        const endDist = Math.hypot(
          waypoints[waypoints.length - 1][0] - toSettle.position[0],
          waypoints[waypoints.length - 1][1] - toSettle.position[1],
        );
        if (startDist + 20 < endDist) {
          waypoints.reverse();
        }
      }

      // Snap endpoints cleanly to matched settlements while preserving ALL interior curved waypoints
      if (fromSettle) {
        const startDist = Math.hypot(
          waypoints[0][0] - fromSettle.position[0],
          waypoints[0][1] - fromSettle.position[1],
        );
        if (startDist <= snapThreshold) {
          waypoints[0] = [fromSettle.position[0], fromSettle.position[1]];
        } else {
          waypoints.unshift([fromSettle.position[0], fromSettle.position[1]]);
        }
      }
      if (toSettle) {
        const lastIdx = waypoints.length - 1;
        const endDist = Math.hypot(
          waypoints[lastIdx][0] - toSettle.position[0],
          waypoints[lastIdx][1] - toSettle.position[1],
        );
        if (endDist <= snapThreshold) {
          waypoints[lastIdx] = [toSettle.position[0], toSettle.position[1]];
        } else {
          waypoints.push([toSettle.position[0], toSettle.position[1]]);
        }
      }
    } else if (fromSettle && toSettle) {
      waypoints = [
        [fromSettle.position[0], fromSettle.position[1]],
        [toSettle.position[0], toSettle.position[1]],
      ];
    } else {
      stats.routesSkippedInvalid += 1;
      warnings.push(
        `路线${extracted.name ? `「${extracted.name}」` : ''}未能匹配到起止城镇且未提供路径点，已跳过。`,
      );
      continue;
    }

    const endpointKey =
      fromSettle && toSettle
        ? `${[fromSettle.id, toSettle.id].sort().join('::')}::${kind}`
        : null;
    const explicitName = extracted.name?.trim() || '';
    const resolvedName =
      explicitName ||
      (fromSettle && toSettle
        ? `${fromSettle.name}—${toSettle.name}${routeKindLabelZh(kind)}`
        : `${routeKindLabelZh(kind)} ${usedRouteIds.size + 1}`);
    const nameKindKey = `${normalizeNameKey(resolvedName)}::${kind}`;

    if (endpointKey && existingEndpointKeys.has(endpointKey)) {
      stats.routesSkippedDuplicate += 1;
      continue;
    }

    // Attempt cross-chunk road stitching BEFORE rejecting same-name dangling chunk fragments
    const stitchMatch = findBestRouteStitchMatch(
      {
        name: explicitName,
        kind,
        fromId: fromSettle?.id ?? null,
        toId: toSettle?.id ?? null,
        waypoints,
      },
      workingRoutes,
      proximityThreshold,
    );

    if (stitchMatch) {
      const target = stitchMatch.target;
      target.fromId = stitchMatch.mergedFromId;
      target.toId = stitchMatch.mergedToId;
      target.waypoints = stitchMatch.mergedWaypoints;
      if (!target.name.trim() && explicitName) {
        target.name = explicitName;
      }
      if (!target.summary?.trim() && extracted.summary?.trim()) {
        target.summary = extracted.summary.trim();
      }

      // Check if the newly extended route now bridges into additional cross-chunk fragments
      for (let chainPass = 0; chainPass < 8; chainPass += 1) {
        const chainMatch = findBestRouteStitchMatch(
          {
            id: target.id,
            name: target.name,
            kind: target.kind,
            fromId: target.fromId,
            toId: target.toId,
            waypoints: target.waypoints,
          },
          workingRoutes,
          proximityThreshold,
        );
        if (!chainMatch) break;
        const absorbed = chainMatch.target;
        target.fromId = chainMatch.mergedFromId;
        target.toId = chainMatch.mergedToId;
        target.waypoints = chainMatch.mergedWaypoints;
        if (!target.summary?.trim() && absorbed.summary?.trim()) {
          target.summary = absorbed.summary.trim();
        }
        absorbed.removed = true;
        if (absorbed.fromExisting) {
          mutations.push({ type: 'route:remove', id: absorbed.id });
        } else if (absorbed.createMutation) {
          const rmIdx = mutations.indexOf(absorbed.createMutation);
          if (rmIdx >= 0) {
            mutations.splice(rmIdx, 1);
            stats.routesCreated = Math.max(0, stats.routesCreated - 1);
          }
        }
      }

      commitWorkingRouteUpdate(target);
      continue;
    }

    if (
      explicitName &&
      existingRouteNameKeys.has(nameKindKey) &&
      isRedundantSameNameRoute(
        waypoints,
        fromSettle?.id ?? null,
        toSettle?.id ?? null,
        explicitName,
        kind,
        workingRoutes,
        proximityThreshold,
      )
    ) {
      stats.routesSkippedDuplicate += 1;
      continue;
    }

    const newRouteId = allocateNextId('route', usedRouteIds);
    const shouldAutoPath =
      allowTerrainAutoPath &&
      Boolean(fromSettle && toSettle) &&
      (!extracted.waypoints || extracted.waypoints.length < 2);

    const createMut: RouteCreateMutation = {
      type: 'route:create',
      route: {
        id: newRouteId,
        name: resolvedName,
        kind,
        status: 'active',
        fromId: fromSettle?.id ?? null,
        toId: toSettle?.id ?? null,
        waypoints,
        autoPath: shouldAutoPath,
        summary: extracted.summary?.trim() || undefined,
        source: 'manual',
      },
    };
    mutations.push(createMut);
    stats.routesCreated += 1;

    workingRoutes.push({
      id: newRouteId,
      name: resolvedName,
      kind,
      fromId: fromSettle?.id ?? null,
      toId: toSettle?.id ?? null,
      waypoints: waypoints.map((p): Vec2 => [p[0], p[1]]),
      summary: extracted.summary?.trim() || undefined,
      locked: false,
      fromExisting: false,
      createMutation: createMut,
    });

    if (endpointKey) existingEndpointKeys.add(endpointKey);
    existingRouteNameKeys.add(nameKindKey);
  }

  /* ---- Build Human-Readable Summary & Single Atomic `world:batch` ---- */
  const summaryParts: string[] = [];
  if (stats.realmsCreated > 0) summaryParts.push(`新增 ${stats.realmsCreated} 个势力`);
  if (stats.realmsUpdated > 0) summaryParts.push(`合并 ${stats.realmsUpdated} 个势力`);
  if (stats.provincesCreated > 0) summaryParts.push(`新增 ${stats.provincesCreated} 个行省`);
  if (stats.provincesUpdated > 0) summaryParts.push(`合并 ${stats.provincesUpdated} 个行省`);
  if (stats.settlementsCreated > 0) summaryParts.push(`新增 ${stats.settlementsCreated} 座聚落`);
  if (stats.settlementsUpdated > 0) summaryParts.push(`补全 ${stats.settlementsUpdated} 座聚落`);
  if (stats.routesCreated > 0) summaryParts.push(`新增 ${stats.routesCreated} 条路线`);

  const summary =
    summaryParts.length > 0
      ? `AI 智能识图落位：${summaryParts.join('、')}`
      : 'AI 智能识图合并（已全部去重，无新增条目）';

  const mutation: WorldBatchMutation = {
    type: 'world:batch',
    mutations,
    summary,
  };

  return {
    mutation,
    stats,
    warnings,
    summary,
  };
}

/* -------------------------------------------------------------------------- */
/* 8. AI Natural Geography Extraction (Topography, Biomes, Rivers & Lakes)    */
/* -------------------------------------------------------------------------- */

export interface AiGeographyExtractPayload {
  macroSlope?: GeographySculptMacroSlope;
  elevationAnchors: SculptElevationAnchor[];
  biomeZones: SculptBiomeZone[];
  rivers: Array<{ name?: string; points: Vec2[]; width?: number }>;
  lakes: Array<{ name?: string; polygon: Vec2[] }>;
}

export interface BuildAiGeographyExtractionPromptOptions {
  worldBounds: BBox;
  worldbookContext?: string;
  extraInstructions?: string;
}

export interface AiGeographyExtractParseStats {
  elevationAnchorCount: number;
  biomeZoneCount: number;
  riverCount: number;
  lakeCount: number;
  droppedCount: number;
}

export type AiGeographyExtractParseResult =
  | {
      ok: true;
      payload: AiGeographyExtractPayload;
      warnings: string[];
      stats: AiGeographyExtractParseStats;
    }
  | {
      ok: false;
      error: string;
      warnings: string[];
    };

const VALID_ELEVATION_ANCHOR_KINDS = new Set<string>([
  'mountain',
  'peak',
  'plateau',
  'hill',
  'basin',
  'valley',
  'sea',
  'continent',
]);

const ELEVATION_ANCHOR_KIND_ALIASES: Record<string, SculptElevationAnchorKind> = {
  山脉: 'mountain',
  山岭: 'mountain',
  雪山: 'mountain',
  山系: 'mountain',
  mountain_range: 'mountain',
  range: 'mountain',
  高峰: 'peak',
  主峰: 'peak',
  雪峰: 'peak',
  火山: 'peak',
  volcano: 'peak',
  summit: 'peak',
  高原: 'plateau',
  高地: 'plateau',
  台地: 'plateau',
  highland: 'plateau',
  mesa: 'plateau',
  丘陵: 'hill',
  岗地: 'hill',
  山丘: 'hill',
  hills: 'hill',
  盆地: 'basin',
  洼地: 'basin',
  depression: 'basin',
  峡谷: 'valley',
  河谷: 'valley',
  裂谷: 'valley',
  谷地: 'valley',
  canyon: 'valley',
  rift: 'valley',
  海洋: 'sea',
  海域: 'sea',
  大洋: 'sea',
  海湾: 'sea',
  海峡: 'sea',
  内海: 'sea',
  ocean: 'sea',
  bay: 'sea',
  gulf: 'sea',
  strait: 'sea',
  大陆: 'continent',
  主大陆: 'continent',
  岛屿: 'continent',
  群岛: 'continent',
  半岛: 'continent',
  陆地: 'continent',
  land: 'continent',
  mainland: 'continent',
  island: 'continent',
};

const VALID_BIOME_IDS = new Set<string>(ALL_BIOME_IDS);

const BIOME_ALIASES: Record<string, BiomeId> = {
  森林: 'temperate_forest',
  温带森林: 'temperate_forest',
  林海: 'temperate_forest',
  树海: 'temperate_forest',
  forest: 'temperate_forest',
  woods: 'temperate_forest',
  woodland: 'temperate_forest',
  针叶林: 'taiga',
  泰加林: 'taiga',
  寒林: 'taiga',
  松林: 'taiga',
  boreal: 'taiga',
  雨林: 'tropical_forest',
  热带雨林: 'tropical_forest',
  丛林: 'tropical_forest',
  密林: 'tropical_forest',
  rainforest: 'tropical_forest',
  jungle: 'tropical_forest',
  沙漠: 'desert',
  大漠: 'desert',
  戈壁: 'desert',
  荒漠: 'desert',
  沙海: 'desert',
  dunes: 'desert',
  wasteland: 'desert',
  沼泽: 'wetland',
  湿地: 'wetland',
  泥潭: 'wetland',
  水泽: 'wetland',
  swamp: 'wetland',
  marsh: 'wetland',
  bog: 'wetland',
  冻土: 'tundra',
  苔原: 'tundra',
  寒原: 'tundra',
  permafrost: 'tundra',
  雪原: 'snow',
  冰原: 'snow',
  冰川: 'snow',
  极地: 'snow',
  glacier: 'snow',
  ice: 'snow',
  农田: 'farmland',
  耕地: 'farmland',
  粮仓: 'farmland',
  沃野: 'farmland',
  田园: 'farmland',
  农场: 'farmland',
  cropland: 'farmland',
  agriculture: 'farmland',
  草原: 'grassland',
  平原: 'grassland',
  草场: 'grassland',
  plains: 'grassland',
  steppe: 'grassland',
  prairie: 'grassland',
  稀树草原: 'savanna',
  热带草原: 'savanna',
  山地: 'mountain',
  高山: 'mountain',
  山脉: 'mountain',
  海洋: 'ocean',
  浅海: 'shallow_sea',
  湖泊: 'lake',
};

function normalizeElevationAnchorKind(raw: unknown): SculptElevationAnchorKind {
  if (typeof raw !== 'string') return 'mountain';
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (VALID_ELEVATION_ANCHOR_KINDS.has(lower)) {
    return lower as SculptElevationAnchorKind;
  }
  return ELEVATION_ANCHOR_KIND_ALIASES[trimmed] ?? ELEVATION_ANCHOR_KIND_ALIASES[lower] ?? 'mountain';
}

function normalizeBiomeId(raw: unknown): BiomeId | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase().replace(/[\s-]+/g, '_');
  if (VALID_BIOME_IDS.has(lower)) {
    return lower as BiomeId;
  }
  return BIOME_ALIASES[trimmed] ?? BIOME_ALIASES[lower] ?? null;
}

function sanitizeGeoPoint(
  pt: Vec2,
  bounds?: BBox,
): { point: Vec2; clamped: boolean; wildOutOfBounds: boolean } {
  if (bounds) {
    return validateAndClampPoint(pt, bounds);
  }
  if (Math.abs(pt[0]) > 100_000 || Math.abs(pt[1]) > 100_000) {
    return { point: pt, clamped: false, wildOutOfBounds: true };
  }
  return { point: [round2(pt[0]), round2(pt[1])], clamped: false, wildOutOfBounds: false };
}

function parseGeoPointList(
  rawList: unknown,
  bounds?: BBox,
  minLength = 2,
): { points: Vec2[] | null; clampedAny: boolean; wildAny: boolean } {
  if (!Array.isArray(rawList)) {
    return { points: null, clampedAny: false, wildAny: false };
  }
  const points: Vec2[] = [];
  let clampedAny = false;
  let wildAny = false;

  for (const item of rawList) {
    const pt = parseRawVec2(item);
    if (!pt) continue;
    const checked = sanitizeGeoPoint(pt, bounds);
    if (checked.wildOutOfBounds) {
      wildAny = true;
      continue;
    }
    if (checked.clamped) clampedAny = true;
    const prev = points[points.length - 1];
    if (!prev || Math.hypot(checked.point[0] - prev[0], checked.point[1] - prev[1]) > 0.5) {
      points.push(checked.point);
    }
  }

  if (points.length < minLength) {
    return { points: null, clampedAny, wildAny };
  }
  return { points, clampedAny, wildAny };
}

/**
 * Builds a structured Chinese Vision-AI prompt strictly focused on NATURAL GEOGRAPHY
 * extraction (macro slope, mountain/plateau/basin/sea elevation anchors, vegetation & farmland
 * biome zones, curved rivers, and lakes) without touching realms, provinces, or settlements.
 */
export function buildAiGeographyExtractionPrompt(
  options: BuildAiGeographyExtractionPromptOptions,
): string {
  const [gx0, gy0, gx1, gy1] = normalizeBBox(options.worldBounds);
  const worldbookContext = options.worldbookContext?.trim().slice(0, 6000);
  const extraInstructions = options.extraInstructions?.trim();

  const lines: string[] = [
    '你是一位精通自然地理、地貌学与地形制图的专家。请仔细观察我发送的带坐标尺地图参考图，**仅提取自然地理要素**（宏观地势趋势、山脉/高峰/高原/丘陵/盆地/海洋与大陆起伏锚点、植被与农田生态区、弯曲大河与内陆湖泊），绝对不要输出国家、城市或道路。',
    '',
    '【坐标系与读数要求】',
    `- 整张地图全局逻辑坐标范围：X 为 [${Math.round(gx0)}, ${Math.round(gx1)}]（自西向东递增），Y 为 [${Math.round(gy0)}, ${Math.round(gy1)}]（自北向南递增，左上角为原点）。`,
    '- 请直接读取图片四条外框印刷的【全局坐标刻度数字】与辅助网格线定位，所有坐标与 radius（逻辑单位半径）均须严格匹配上述全局坐标系！',
    '',
    '【严格输出格式（仅输出一个 ```json 代码块，禁止注释和尾逗号）】',
    '```json',
    '{',
    '  "macroSlope": {',
    '    "westToEast": 0.2,',
    '    "northToSouth": 0.05,',
    '    "centerUplift": 0.1,',
    '    "coastalRing": true',
    '  },',
    '  "elevationAnchors": [',
    '    {',
    '      "name": "主山脉名称（可选）",',
    '      "kind": "mountain | peak | plateau | hill | basin | valley | sea | continent",',
    '      "position": [420, 310],',
    '      "radius": 110,',
    '      "intensity": 0.85',
    '    }',
    '  ],',
    '  "biomeZones": [',
    '    {',
    '      "name": "森林/沙漠/农田区域名（可选）",',
    '      "biome": "temperate_forest | taiga | tropical_forest | desert | wetland | tundra | snow | farmland | grassland | savanna | mountain",',
    '      "position": [760, 480],',
    '      "radius": 120',
    '    }',
    '  ],',
    '  "rivers": [',
    '    {',
    '      "name": "大河名称（可选）",',
    '      "width": 2.4,',
    '      "points": [[420, 310], [472, 344], [528, 368], [596, 412], [672, 448], [760, 496], [858, 534], [942, 578]]',
    '    }',
    '  ],',
    '  "lakes": [',
    '    {',
    '      "name": "湖泊名称（可选）",',
    '      "polygon": [[610, 410], [645, 405], [660, 430], [640, 455], [605, 445]]',
    '    }',
    '  ]',
    '}',
    '```',
    '',
    '【自然地理提取规范】',
    '1. `macroSlope` 符号约定：`westToEast` 范围 -1..1（正数=西高东低，负数=东高西低）；`northToSouth` 范围 -1..1（正数=北高南低，负数=南高北低）；`centerUplift` 范围 -1..1（正数=中央隆起高原，负数=中央盆地/内海）；`coastalRing`（四周环海/海岛为 true）。',
    '2. `elevationAnchors` 与山脉脊线多边形：请严格沿着原图可见的山脉绘制脊线连续落点（长山脉沿主脊每隔一小段连续放置 **3 ~ 8 个紧密相连的 `mountain`/`peak` 锚点**，并同步在 `biomeZones` 中为成片山脉提供精确贴合山脉轮廓的 `biome: "mountain"` `polygon` 脊线多边形），同时标出高原、丘陵、盆地/裂谷、显著海湾/内海/大洋海域（`kind: "sea"`）与主要大陆/大岛核心（`kind: "continent"`），让引擎能够雕刻出自然逼真的多级等高线与海底地形！',
    '3. `biomeZones`：识别图中的大片森林、针叶林、雨林、沙漠、沼泽湿地、冻土/冰原、山脉脊线区（`mountain`）以及河谷平原农田耕作区（`farmland`），优先提供贴合原图边界的 `polygon` 多边形轮廓（亦可附带 `position`+`radius`）。',
    '4. `rivers`（严格像素级描摹，严禁偷懒直线）：请**直接紧贴原图肉眼可见的蓝色河道/水系像素**，从上游山区发源地一路顺着每一个明显河湾向下游入海口或湖泊采样 **6 ~ 14 个弯曲路径点（waypoints）**！严禁只给 2~3 点直线或凭空猜测弧线；若原图该处未画可见河道，宁可留空也绝不臆造！',
    '5. `lakes`：沿原图明显蓝色内陆湖泊岸线采样 5 ~ 16 个顶点形成闭合多边形；若图中无明显湖泊可留空 `[]`。',
  ];

  if (worldbookContext) {
    lines.push(
      '',
      '【参考世界书自然地理线索（遇到模糊地貌或需要补充海拔/水系/生态区时优先对照参考）】',
      worldbookContext,
    );
  }

  if (extraInstructions) {
    lines.push('', '【补充说明】', extraInstructions);
  }

  return lines.join('\n');
}

/**
 * Fault-tolerant, prototype-safe parser for AI Natural Geography extraction responses.
 * Strips `<think>...</think>` blocks and Markdown fences, normalizes Chinese/English
 * elevation anchor & biome aliases, and validates coordinates against `worldBounds` (when supplied).
 */
export function parseAiGeographyExtractResponse(
  rawText: string,
  worldBounds?: BBox,
): AiGeographyExtractParseResult {
  const warnings: string[] = [];
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    return {
      ok: false,
      error: 'AI 未返回自然地理提取结果文本。',
      warnings,
    };
  }

  const withoutThink = rawText.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const bounds = worldBounds ? normalizeBBox(worldBounds) : undefined;
  const candidates = extractJsonCandidates(withoutThink);

  // Prioritize fenced blocks containing natural-geography keys
  candidates.sort((a, b) => {
    const score = (s: string) =>
      (s.includes('"elevationAnchors"') ? 3 : 0) +
      (s.includes('"biomeZones"') ? 2 : 0) +
      (s.includes('"macroSlope"') ? 2 : 0) +
      (s.includes('"rivers"') ? 1 : 0) +
      (s.includes('"lakes"') ? 1 : 0);
    return score(b) - score(a);
  });

  let parsedRaw: unknown = null;
  for (const cand of candidates) {
    const parsed = tryJsonParseTolerant(cand);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      parsedRaw = parsed;
      break;
    }
  }

  if (!parsedRaw || typeof parsedRaw !== 'object' || Array.isArray(parsedRaw)) {
    return {
      ok: false,
      error:
        '未能从 AI 回复中解析出合法的自然地理 JSON 对象（需要包含 elevationAnchors / biomeZones / rivers / lakes 等字段）。',
      warnings,
    };
  }

  const safeObj = sanitizeJsonValue(parsedRaw) as Record<string, unknown>;
  let droppedCount = 0;
  let clampedPointsCount = 0;
  let wildCoordCount = 0;

  // 1. Parse optional macroSlope
  let macroSlope: GeographySculptMacroSlope | undefined;
  if (safeObj.macroSlope && typeof safeObj.macroSlope === 'object' && !Array.isArray(safeObj.macroSlope)) {
    const ms = safeObj.macroSlope as Record<string, unknown>;
    const slope: GeographySculptMacroSlope = {};
    let hasAny = false;
    if (typeof ms.westToEast === 'number' && Number.isFinite(ms.westToEast)) {
      slope.westToEast = round2(clamp(ms.westToEast, -1, 1));
      hasAny = true;
    }
    if (typeof ms.northToSouth === 'number' && Number.isFinite(ms.northToSouth)) {
      slope.northToSouth = round2(clamp(ms.northToSouth, -1, 1));
      hasAny = true;
    }
    if (typeof ms.centerUplift === 'number' && Number.isFinite(ms.centerUplift)) {
      slope.centerUplift = round2(clamp(ms.centerUplift, -1, 1));
      hasAny = true;
    }
    if (typeof ms.coastalRing === 'boolean') {
      slope.coastalRing = ms.coastalRing;
      hasAny = true;
    }
    if (hasAny) {
      macroSlope = slope;
    }
  }

  // 2. Parse elevationAnchors
  const elevationAnchors: SculptElevationAnchor[] = [];
  const rawAnchors = Array.isArray(safeObj.elevationAnchors)
    ? safeObj.elevationAnchors
    : Array.isArray(safeObj.elevation_anchors)
      ? safeObj.elevation_anchors
      : [];

  for (const item of rawAnchors) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      droppedCount += 1;
      continue;
    }
    const rec = item as Record<string, unknown>;
    const rawPos =
      parseRawVec2(rec.position) ?? parseRawVec2(rec.pos) ?? parseRawVec2(rec.center) ?? parseRawVec2(rec);
    if (!rawPos) {
      droppedCount += 1;
      continue;
    }
    const checked = sanitizeGeoPoint(rawPos, bounds);
    if (checked.wildOutOfBounds) {
      droppedCount += 1;
      wildCoordCount += 1;
      continue;
    }
    if (checked.clamped) clampedPointsCount += 1;

    const rawRadius = typeof rec.radius === 'number' ? rec.radius : Number(rec.radius);
    const radius = Number.isFinite(rawRadius) && rawRadius > 0 ? round2(clamp(rawRadius, 12, 800)) : 90;
    const rawIntensity = typeof rec.intensity === 'number' ? rec.intensity : Number(rec.intensity);
    const intensity =
      Number.isFinite(rawIntensity) && rawIntensity > 0
        ? round2(clamp(rawIntensity, 0.05, 1))
        : 0.72;
    const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim().slice(0, 48) : undefined;

    elevationAnchors.push({
      ...(name ? { name } : {}),
      position: checked.point,
      radius,
      kind: normalizeElevationAnchorKind(rec.kind ?? rec.type),
      intensity,
    });
  }

  // 3. Parse biomeZones
  const biomeZones: SculptBiomeZone[] = [];
  const rawZones = Array.isArray(safeObj.biomeZones)
    ? safeObj.biomeZones
    : Array.isArray(safeObj.biome_zones)
      ? safeObj.biome_zones
      : [];

  for (const item of rawZones) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      droppedCount += 1;
      continue;
    }
    const rec = item as Record<string, unknown>;
    const biome = normalizeBiomeId(rec.biome ?? rec.kind ?? rec.type);
    if (!biome) {
      droppedCount += 1;
      continue;
    }

    let polygon: Vec2[] | undefined;
    if (Array.isArray(rec.polygon)) {
      const parsedPoly = parseGeoPointList(rec.polygon, bounds, 3);
      if (parsedPoly.clampedAny) clampedPointsCount += 1;
      if (parsedPoly.wildAny) wildCoordCount += 1;
      if (parsedPoly.points && parsedPoly.points.length >= 3) {
        polygon = parsedPoly.points;
      }
    }

    const rawPos =
      parseRawVec2(rec.position) ?? parseRawVec2(rec.pos) ?? parseRawVec2(rec.center);
    let position: Vec2 | null = null;
    if (rawPos) {
      const checked = sanitizeGeoPoint(rawPos, bounds);
      if (checked.wildOutOfBounds) {
        wildCoordCount += 1;
      } else {
        if (checked.clamped) clampedPointsCount += 1;
        position = checked.point;
      }
    }
    if (!position && polygon) {
      position = computeRingCentroid(polygon, polygon[0]);
    }
    if (!position) {
      droppedCount += 1;
      continue;
    }

    let radius = 100;
    const rawRadius = typeof rec.radius === 'number' ? rec.radius : Number(rec.radius);
    if (Number.isFinite(rawRadius) && rawRadius > 0) {
      radius = round2(clamp(rawRadius, 14, 800));
    } else if (polygon) {
      let maxD = 24;
      for (const p of polygon) {
        maxD = Math.max(maxD, Math.hypot(p[0] - position[0], p[1] - position[1]));
      }
      radius = round2(clamp(maxD, 14, 800));
    }

    const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim().slice(0, 48) : undefined;
    biomeZones.push({
      ...(name ? { name } : {}),
      position,
      radius,
      biome,
      ...(polygon ? { polygon } : {}),
    });
  }

  // 4. Parse rivers
  const rivers: Array<{ name?: string; points: Vec2[]; width?: number }> = [];
  const rawRivers = Array.isArray(safeObj.rivers) ? safeObj.rivers : [];
  for (const item of rawRivers) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      droppedCount += 1;
      continue;
    }
    const rec = item as Record<string, unknown>;
    const parsedPts = parseGeoPointList(rec.points ?? rec.waypoints, bounds, 2);
    if (parsedPts.clampedAny) clampedPointsCount += 1;
    if (parsedPts.wildAny) wildCoordCount += 1;
    if (!parsedPts.points || parsedPts.points.length < 2) {
      droppedCount += 1;
      continue;
    }
    const rawWidth = typeof rec.width === 'number' ? rec.width : Number(rec.width);
    const width =
      Number.isFinite(rawWidth) && rawWidth > 0 ? round2(clamp(rawWidth, 0.6, 10)) : undefined;
    const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim().slice(0, 48) : undefined;
    rivers.push({
      ...(name ? { name } : {}),
      points: parsedPts.points,
      ...(width !== undefined ? { width } : {}),
    });
  }

  // 5. Parse lakes
  const lakes: Array<{ name?: string; polygon: Vec2[] }> = [];
  const rawLakes = Array.isArray(safeObj.lakes) ? safeObj.lakes : [];
  for (const item of rawLakes) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      droppedCount += 1;
      continue;
    }
    const rec = item as Record<string, unknown>;
    const parsedPoly = parseGeoPointList(rec.polygon ?? rec.ring ?? rec.points, bounds, 3);
    if (parsedPoly.clampedAny) clampedPointsCount += 1;
    if (parsedPoly.wildAny) wildCoordCount += 1;
    if (!parsedPoly.points || parsedPoly.points.length < 3) {
      droppedCount += 1;
      continue;
    }
    const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim().slice(0, 48) : undefined;
    lakes.push({
      ...(name ? { name } : {}),
      polygon: parsedPoly.points,
    });
  }

  if (wildCoordCount > 0) {
    warnings.unshift(
      `检测到 ${wildCoordCount} 处自然地理坐标严重超出地图范围，已自动忽略。`,
    );
  }
  if (clampedPointsCount > 0) {
    warnings.push(`有 ${clampedPointsCount} 处边缘自然地理坐标略微超出边界，已自动微调贴边。`);
  }

  if (
    !macroSlope &&
    elevationAnchors.length === 0 &&
    biomeZones.length === 0 &&
    rivers.length === 0 &&
    lakes.length === 0
  ) {
    return {
      ok: false,
      error:
        'JSON 结构可解析，但未提取到任何有效的地形锚点、生态区、河流或湖泊。请检查返回字段与坐标范围。',
      warnings,
    };
  }

  return {
    ok: true,
    payload: {
      ...(macroSlope ? { macroSlope } : {}),
      elevationAnchors,
      biomeZones,
      rivers,
      lakes,
    },
    warnings,
    stats: {
      elevationAnchorCount: elevationAnchors.length,
      biomeZoneCount: biomeZones.length,
      riverCount: rivers.length,
      lakeCount: lakes.length,
      droppedCount,
    },
  };
}

/**
 * Converts a parsed `AiGeographyExtractPayload` into a clean, bounds-clamped
 * `GeographySculptInput` ready for `sculptGeographyFromFeatures` (never touches realms or settlements).
 */
export function planAiGeographySculptInput(
  payload: AiGeographyExtractPayload,
  bounds?: BBox,
  options?: { baseLandFill?: boolean },
): GeographySculptInput {
  const safeBounds = bounds ? normalizeBBox(bounds) : undefined;
  const diag = safeBounds
    ? Math.hypot(safeBounds[2] - safeBounds[0], safeBounds[3] - safeBounds[1])
    : 1887;
  const maxRadius = round2(clamp(diag * 0.42, 120, 900));

  const clampPt = (pt: Vec2): Vec2 =>
    safeBounds
      ? [
          round2(clamp(pt[0], safeBounds[0], safeBounds[2])),
          round2(clamp(pt[1], safeBounds[1], safeBounds[3])),
        ]
      : [round2(pt[0]), round2(pt[1])];

  const elevationAnchors: SculptElevationAnchor[] = (payload.elevationAnchors ?? []).map((a) => ({
    ...(a.name ? { name: a.name } : {}),
    position: clampPt(a.position),
    radius: round2(clamp(a.radius, 12, maxRadius)),
    kind: a.kind,
    intensity: a.intensity !== undefined ? round2(clamp(a.intensity, 0.05, 1)) : 0.72,
  }));

  const biomeZones: SculptBiomeZone[] = (payload.biomeZones ?? []).map((z) => ({
    ...(z.name ? { name: z.name } : {}),
    position: clampPt(z.position),
    radius: round2(clamp(z.radius, 14, maxRadius)),
    biome: z.biome,
    ...(z.polygon && z.polygon.length >= 3
      ? { polygon: z.polygon.map((pt: Vec2) => clampPt(pt)) }
      : {}),
  }));

  const rivers = (payload.rivers ?? [])
    .filter((r) => Array.isArray(r.points) && r.points.length >= 2)
    .map((r) => ({
      ...(r.name ? { name: r.name } : {}),
      points: r.points.map((pt) => clampPt(pt)),
      ...(r.width !== undefined ? { width: round2(clamp(r.width, 0.6, 10)) } : {}),
    }));

  const lakes = (payload.lakes ?? [])
    .filter((l) => Array.isArray(l.polygon) && l.polygon.length >= 3)
    .map((l) => ({
      ...(l.name ? { name: l.name } : {}),
      polygon: l.polygon.map((pt) => clampPt(pt)),
    }));

  const hasLandCue =
    elevationAnchors.some((a) => a.kind !== 'sea') ||
    biomeZones.length > 0 ||
    rivers.length > 0 ||
    lakes.length > 0 ||
    payload.macroSlope !== undefined;

  return {
    baseLandFill: options?.baseLandFill ?? hasLandCue,
    ...(payload.macroSlope ? { macroSlope: { ...payload.macroSlope } } : {}),
    ...(elevationAnchors.length > 0 ? { elevationAnchors } : {}),
    ...(biomeZones.length > 0 ? { biomeZones } : {}),
    ...(rivers.length > 0 ? { rivers } : {}),
    ...(lakes.length > 0 ? { lakes } : {}),
  };
}
