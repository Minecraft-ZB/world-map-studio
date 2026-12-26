/**
 * World Map Studio — Multi-Threaded Web Worker 512px Tile Slicer
 *
 * Pure TypeScript, zero React / DOM / third-party dependencies.
 * Runs inside dedicated module Workers (`new Worker(new URL('./tileSlice.worker.ts', import.meta.url), { type: 'module' })`)
 * to offload `OffscreenCanvas` cropping, high-fidelity PNG/WebP encoding (`convertToBlob`),
 * and SHA-256 content hashing off the main UI thread.
 */

export interface TileSliceTaskItem {
  level: number;
  col: number;
  row: number;
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  tileW: number;
  tileH: number;
  mimeType: string;
  quality: number;
  /** True for `maxZoomLevel` tiles so fallback never degrades to lossy JPEG. */
  isTopLevel: boolean;
}

export interface TileSliceWorkerInitMessage {
  type: 'init';
  file?: Blob;
  bitmap?: ImageBitmap;
  nativeWidth: number;
  nativeHeight: number;
  /**
   * When true (used for ultra-giant >48MP 14K+ maps), avoid eagerly decoding a full
   * 485MB copy per worker; instead slice from transferred strip bitmaps or sub-rect crops.
   */
  lazyDecode?: boolean;
}

export interface TileSliceWorkerBatchMessage {
  type: 'sliceBatch';
  jobId: number;
  tasks: TileSliceTaskItem[];
  /** Optional pre-cropped strip bitmap transferred zero-copy for this batch (closed after use). */
  bitmap?: ImageBitmap;
  bitmapOriginX?: number;
  bitmapOriginY?: number;
  bitmapSrcW?: number;
  bitmapSrcH?: number;
}

export interface TileSliceWorkerDisposeMessage {
  type: 'dispose';
}

export type TileSliceWorkerRequest =
  | TileSliceWorkerInitMessage
  | TileSliceWorkerBatchMessage
  | TileSliceWorkerDisposeMessage;

export interface SlicedTileOutput {
  level: number;
  col: number;
  row: number;
  hash: string;
  blob: Blob;
  mimeType: string;
  width: number;
  height: number;
}

export type TileSliceWorkerResponse =
  | { type: 'ready' }
  | { type: 'batchResult'; jobId: number; tiles: SlicedTileOutput[] }
  | { type: 'error'; jobId?: number; message: string }
  | { type: 'disposed' };

interface TileWorkerGlobalScope {
  onmessage: ((event: MessageEvent<TileSliceWorkerRequest>) => void) | null;
  postMessage(message: TileSliceWorkerResponse, transfer?: Transferable[]): void;
}

/* -------------------------------------------------------------------------- */
/* Compact SHA-256 (WebCrypto primary + pure-TS fallback for non-HTTPS LAN)   */
/* -------------------------------------------------------------------------- */

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function pureSha256Hex(data: Uint8Array): string {
  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  const totalBytes = data.byteLength;
  const paddedLen = Math.ceil((totalBytes + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(data, 0);
  padded[totalBytes] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(paddedLen - 8, Math.floor(totalBytes / 0x20000000), false);
  dv.setUint32(paddedLen - 4, (totalBytes << 3) >>> 0, false);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      const j = offset + i * 4;
      w[i] = ((padded[j] << 24) | (padded[j + 1] << 16) | (padded[j + 2] << 8) | padded[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 =
        ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^
        ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^
        (w[i - 15] >>> 3);
      const s1 =
        ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^
        ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^
        (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h[0];
    let b = h[1];
    let c = h[2];
    let d = h[3];
    let e = h[4];
    let f = h[5];
    let g = h[6];
    let hh = h[7];

    for (let i = 0; i < 64; i += 1) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      hh = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h[0] = (h[0] + a) >>> 0;
    h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0;
    h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0;
    h[7] = (h[7] + hh) >>> 0;
  }

  let out = '';
  for (let i = 0; i < 8; i += 1) {
    out += h[i].toString(16).padStart(8, '0');
  }
  return out;
}

function bufferToHex(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

async function computeTileSha256(blob: Blob): Promise<string> {
  const buf = await blob.arrayBuffer();
  const subtle =
    typeof globalThis !== 'undefined' && globalThis.crypto ? globalThis.crypto.subtle : undefined;
  if (subtle && typeof subtle.digest === 'function') {
    try {
      const digest = await subtle.digest('SHA-256', buf);
      return bufferToHex(digest);
    } catch {
      // Fall through to pure-TS SHA-256
    }
  }
  return pureSha256Hex(new Uint8Array(buf));
}

/* -------------------------------------------------------------------------- */
/* Worker State & OffscreenCanvas Tile Encoding                               */
/* -------------------------------------------------------------------------- */

let sourceFile: Blob | null = null;
let sourceBitmap: ImageBitmap | null = null;
let lazyDecodeMode = false;
let singleDecodeAttempted = false;
let supportsSubRectCrop = true;
let scratchCanvas: OffscreenCanvas | null = null;
let scratchCtx: OffscreenCanvasRenderingContext2D | null = null;
let messageQueue: Promise<void> = Promise.resolve();
let workerDisposed = false;

function closeBitmap(bitmap: ImageBitmap | null | undefined): void {
  if (!bitmap) return;
  if (typeof bitmap.close === 'function') {
    try {
      bitmap.close();
    } catch {
      // Ignore already-closed ImageBitmap
    }
  }
}

function ensureScratch(
  width: number,
  height: number,
): { canvas: OffscreenCanvas; ctx: OffscreenCanvasRenderingContext2D } | null {
  if (typeof OffscreenCanvas !== 'function') {
    return null;
  }
  if (!scratchCanvas || !scratchCtx) {
    scratchCanvas = new OffscreenCanvas(width, height);
    scratchCtx = scratchCanvas.getContext('2d');
    if (!scratchCtx) {
      scratchCanvas = null;
      return null;
    }
  } else if (scratchCanvas.width !== width || scratchCanvas.height !== height) {
    scratchCanvas.width = width;
    scratchCanvas.height = height;
  }
  return { canvas: scratchCanvas, ctx: scratchCtx };
}

async function encodeTileCanvas(
  canvas: OffscreenCanvas,
  preferredMime: string,
  quality: number,
  isTopLevel: boolean,
): Promise<Blob | null> {
  // Preserve transparency by falling back strictly to lossless PNG (never alpha-stripping JPEG!)
  const candidates =
    preferredMime === 'image/png' ? ['image/png'] : [preferredMime, 'image/png'];
  void isTopLevel;

  for (let i = 0; i < candidates.length; i += 1) {
    const mime = candidates[i];
    try {
      const opts: ImageEncodeOptions =
        mime === 'image/png' ? { type: mime } : { type: mime, quality };
      const blob = await canvas.convertToBlob(opts);
      if (blob && blob.size > 0) {
        return blob;
      }
    } catch {
      // Fall through to next candidate format
    }
  }
  return null;
}

async function handleInit(msg: TileSliceWorkerInitMessage): Promise<void> {
  closeBitmap(sourceBitmap);
  sourceBitmap = null;
  sourceFile = msg.file ?? null;
  lazyDecodeMode = msg.lazyDecode === true;
  singleDecodeAttempted = false;
  supportsSubRectCrop = true;

  if (msg.bitmap) {
    sourceBitmap = msg.bitmap;
    singleDecodeAttempted = true;
  } else if (sourceFile && !lazyDecodeMode && typeof createImageBitmap === 'function') {
    singleDecodeAttempted = true;
    try {
      sourceBitmap = await createImageBitmap(sourceFile);
    } catch {
      sourceBitmap = null;
    }
  }

  workerScope.postMessage({ type: 'ready' });
}

async function handleSliceBatch(msg: TileSliceWorkerBatchMessage): Promise<void> {
  const batchBitmap = msg.bitmap ?? null;
  const tiles: SlicedTileOutput[] = [];

  try {
    // Lazily decode full file once if no batch strip bitmap was transferred and not in giant-image lazy mode
    if (
      !batchBitmap &&
      !sourceBitmap &&
      sourceFile &&
      !lazyDecodeMode &&
      !singleDecodeAttempted &&
      typeof createImageBitmap === 'function'
    ) {
      singleDecodeAttempted = true;
      try {
        sourceBitmap = await createImageBitmap(sourceFile);
      } catch {
        sourceBitmap = null;
      }
    }

    for (let i = 0; i < msg.tasks.length; i += 1) {
      const task = msg.tasks[i];
      const scratch = ensureScratch(task.tileW, task.tileH);
      if (!scratch) {
        throw new Error('OffscreenCanvas 2D 上下文在 Worker 线程中不可用。');
      }

      const { canvas, ctx } = scratch;
      const isExactOneToOne =
        task.isTopLevel && task.sw === task.tileW && task.sh === task.tileH;
      ctx.imageSmoothingEnabled = !isExactOneToOne;
      if (!isExactOneToOne && 'imageSmoothingQuality' in ctx) {
        ctx.imageSmoothingQuality = 'high';
      }
      ctx.clearRect(0, 0, task.tileW, task.tileH);

      let drew = false;
      if (batchBitmap) {
        const originX = msg.bitmapOriginX ?? 0;
        const originY = msg.bitmapOriginY ?? 0;
        const srcW = Math.max(1, msg.bitmapSrcW ?? batchBitmap.width);
        const srcH = Math.max(1, msg.bitmapSrcH ?? batchBitmap.height);
        const bmScaleX = batchBitmap.width / srcW;
        const bmScaleY = batchBitmap.height / srcH;
        const localSx = Math.max(0, (task.sx - originX) * bmScaleX);
        const localSy = Math.max(0, (task.sy - originY) * bmScaleY);
        const localSw = Math.max(1, Math.min(batchBitmap.width - localSx, task.sw * bmScaleX));
        const localSh = Math.max(1, Math.min(batchBitmap.height - localSy, task.sh * bmScaleY));
        ctx.drawImage(batchBitmap, localSx, localSy, localSw, localSh, 0, 0, task.tileW, task.tileH);
        drew = true;
      } else if (sourceBitmap) {
        ctx.drawImage(
          sourceBitmap,
          task.sx,
          task.sy,
          task.sw,
          task.sh,
          0,
          0,
          task.tileW,
          task.tileH,
        );
        drew = true;
      } else if (sourceFile && typeof createImageBitmap === 'function') {
        if (supportsSubRectCrop) {
          let crop: ImageBitmap | null = null;
          try {
            crop = await createImageBitmap(sourceFile, task.sx, task.sy, task.sw, task.sh, {
              resizeWidth: task.tileW,
              resizeHeight: task.tileH,
              resizeQuality: 'high',
            });
            ctx.drawImage(crop, 0, 0, task.tileW, task.tileH);
            drew = true;
          } catch {
            supportsSubRectCrop = false;
          } finally {
            closeBitmap(crop);
          }
        }
        // Last resort if sub-rect crop is unsupported: try full decode once
        if (!drew && !singleDecodeAttempted) {
          singleDecodeAttempted = true;
          try {
            sourceBitmap = await createImageBitmap(sourceFile);
            ctx.drawImage(
              sourceBitmap,
              task.sx,
              task.sy,
              task.sw,
              task.sh,
              0,
              0,
              task.tileW,
              task.tileH,
            );
            drew = true;
          } catch {
            sourceBitmap = null;
          }
        }
      }

      if (!drew) continue;

      const blob = await encodeTileCanvas(canvas, task.mimeType, task.quality, task.isTopLevel);
      if (!blob) continue;

      const hash = await computeTileSha256(blob);
      tiles.push({
        level: task.level,
        col: task.col,
        row: task.row,
        hash,
        blob,
        mimeType: blob.type || task.mimeType,
        width: task.tileW,
        height: task.tileH,
      });
    }

    workerScope.postMessage({
      type: 'batchResult',
      jobId: msg.jobId,
      tiles,
    });
  } finally {
    closeBitmap(batchBitmap);
  }
}

function handleDispose(): void {
  workerDisposed = true;
  closeBitmap(sourceBitmap);
  sourceBitmap = null;
  sourceFile = null;
  scratchCanvas = null;
  scratchCtx = null;
  workerScope.postMessage({ type: 'disposed' });
}

const workerScope = globalThis as unknown as TileWorkerGlobalScope;

// Only attach listener when executing inside a Worker scope (never inside a DOM Window or Node test import)
if (
  typeof globalThis !== 'undefined' &&
  typeof (globalThis as unknown as { document?: unknown }).document === 'undefined' &&
  typeof (globalThis as unknown as { postMessage?: unknown }).postMessage === 'function'
) {
  workerScope.onmessage = (event: MessageEvent<TileSliceWorkerRequest>) => {
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;

    messageQueue = messageQueue.then(async () => {
      try {
        if (workerDisposed && msg.type !== 'dispose') {
          return;
        }
        if (msg.type === 'init') {
          workerDisposed = false;
          await handleInit(msg);
        } else if (msg.type === 'sliceBatch') {
          await handleSliceBatch(msg);
        } else if (msg.type === 'dispose') {
          handleDispose();
        }
      } catch (err) {
        const jobId = msg.type === 'sliceBatch' ? msg.jobId : undefined;
        workerScope.postMessage({
          type: 'error',
          jobId,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    });
  };
}
