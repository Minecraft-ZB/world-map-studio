/**
 * World Map Studio — Phase 3 Offline Regression Tests (Adapters, Renderer & AI Extract)
 *
 * Covers:
 *  Task 1 — Single-transaction batch blob writes (`putBlobsBatch`), zero-wait 1:1
 *           `liveSourceImage` viewport direct draw & seamless tile handoff, and safe
 *           no-Worker / no-OffscreenCanvas main-thread slicing fallback + release order.
 *  Task 2 (Magic Wand) — 100% headless `extractMagicWandPolygonFromPixels` on synthetic
 *           RGBA buffers (solid region, tolerance filtering, transparency skipping, world mapping).
 *  Task 3 — 1:1 lossless AI grid chunking (`14K`, `8K`, small maps, 8% overlap, bidirectional
 *           pixelRect <-> worldBounds precision), drag-crop conversion, tolerant Markdown JSON
 *           parsing with prototype-pollution stripping & coordinate checks, and incremental
 *           deduplicated `world:batch` merge + `locked` protection + 1-step `undo()`.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BLOBS_STORE_NAME,
  IndexedDbStorageAdapter,
  MemoryBlobStore,
  StorageAdapterError,
  buildAiExtractionPrompt,
  computeCropPixelRectFromWorldBounds,
  computeTileWorkerPoolSize,
  exportAiChunksZip,
  extractMagicWandPolygonFromPixels,
  ingestBackdropImage,
  makeTileKey,
  parseAiMapExtractResponse,
  planAiExtractMergeMutations,
  planAiLosslessGridChunks,
  planTilePyramidLevels,
  type BinaryBlobBatchEntry,
} from '../../src/adapters';
import {
  applyMutation,
  buildRenderScene,
  createUndoManager,
  generateDocument,
} from '../../src/engine';
import {
  drawBackdropToContext,
  hasRenderableBackdrop,
  type CanvasBackdropSource,
} from '../../src/renderer';
import {
  validateDocument,
  type BBox,
  type ImageTilePyramidMeta,
  type MapDocumentV1,
  type ViewportTransform,
} from '../../src/schema';

/* -------------------------------------------------------------------------- */
/* Helpers: Instrumented IDBFactory Mock, Synthetic PNG, Spy Canvas & RGBA    */
/* -------------------------------------------------------------------------- */

interface MockIdbMetrics {
  transactions: Array<{ storeNames: string[]; mode: string }>;
  putCountByStore: Record<string, number>;
}

function createInstrumentedIdbFactory() {
  const stores = new Map<
    string,
    { keyPath: string; indexes: Set<string>; records: Map<string, unknown> }
  >();
  const metrics: MockIdbMetrics = {
    transactions: [],
    putCountByStore: {},
  };

  function makeDomStringList(getNames: () => string[]): DOMStringList {
    return {
      get length() {
        return getNames().length;
      },
      item(idx: number) {
        return getNames()[idx] ?? null;
      },
      contains(name: string) {
        return getNames().includes(name);
      },
      [Symbol.iterator]() {
        return getNames()[Symbol.iterator]();
      },
    } as unknown as DOMStringList;
  }

  function makeRequest<T>(executor: () => T): IDBRequest<T> {
    const req = {
      result: undefined as unknown as T,
      error: null as DOMException | null,
      onsuccess: null as ((ev: Event) => void) | null,
      onerror: null as ((ev: Event) => void) | null,
    };
    queueMicrotask(() => {
      try {
        req.result = executor();
        req.onsuccess?.({} as Event);
      } catch (err) {
        req.error = (err instanceof Error ? err : new Error(String(err))) as unknown as DOMException;
        req.onerror?.({} as Event);
      }
    });
    return req as unknown as IDBRequest<T>;
  }

  function makeObjectStore(storeName: string, onOpComplete?: () => void): IDBObjectStore {
    const store = stores.get(storeName);
    if (!store) {
      throw new Error(`Object store "${storeName}" does not exist.`);
    }
    return {
      name: storeName,
      keyPath: store.keyPath,
      indexNames: makeDomStringList(() => Array.from(store.indexes)),
      createIndex(name: string) {
        store.indexes.add(name);
        return { name } as IDBIndex;
      },
      get(key: IDBValidKey) {
        return makeRequest(() => store.records.get(String(key)));
      },
      getKey(key: IDBValidKey) {
        return makeRequest(() => (store.records.has(String(key)) ? String(key) : undefined));
      },
      count(key?: IDBValidKey) {
        return makeRequest(() =>
          key === undefined ? store.records.size : store.records.has(String(key)) ? 1 : 0,
        );
      },
      getAll() {
        return makeRequest(() => Array.from(store.records.values()));
      },
      getAllKeys() {
        return makeRequest(() => Array.from(store.records.keys()));
      },
      put(value: Record<string, unknown>) {
        const key = String(value[store.keyPath]);
        store.records.set(key, value);
        metrics.putCountByStore[storeName] = (metrics.putCountByStore[storeName] ?? 0) + 1;
        onOpComplete?.();
        return makeRequest(() => key);
      },
      delete(key: IDBValidKey) {
        store.records.delete(String(key));
        onOpComplete?.();
        return makeRequest(() => undefined);
      },
      clear() {
        store.records.clear();
        onOpComplete?.();
        return makeRequest(() => undefined);
      },
    } as unknown as IDBObjectStore;
  }

  function makeTransaction(): IDBTransaction {
    let aborted = false;
    let scheduled = false;
    const tx = {
      error: null as DOMException | null,
      oncomplete: null as ((ev: Event) => void) | null,
      onerror: null as ((ev: Event) => void) | null,
      onabort: null as ((ev: Event) => void) | null,
      objectStore(name: string) {
        return makeObjectStore(name, () => {
          if (!scheduled && !aborted) {
            scheduled = true;
            queueMicrotask(() => {
              queueMicrotask(() => {
                if (!aborted) {
                  tx.oncomplete?.({} as Event);
                }
              });
            });
          }
        });
      },
      abort() {
        aborted = true;
        queueMicrotask(() => {
          tx.onabort?.({} as Event);
        });
      },
    };
    return tx as unknown as IDBTransaction;
  }

  const db = {
    get objectStoreNames() {
      return makeDomStringList(() => Array.from(stores.keys()));
    },
    createObjectStore(name: string, opts?: { keyPath?: string }) {
      stores.set(name, {
        keyPath: opts?.keyPath ?? 'id',
        indexes: new Set<string>(),
        records: new Map<string, unknown>(),
      });
      return makeObjectStore(name);
    },
    deleteObjectStore(name: string) {
      stores.delete(name);
    },
    transaction(storeNames: string | string[], mode: IDBTransactionMode = 'readonly') {
      const normalized = Array.isArray(storeNames) ? [...storeNames] : [storeNames];
      metrics.transactions.push({ storeNames: normalized, mode });
      return makeTransaction();
    },
    close() {
      // No-op in memory mock
    },
  } as unknown as IDBDatabase;

  const factory = {
    open(_name: string, _version?: number) {
      const req = {
        result: db,
        transaction: null as IDBTransaction | null,
        error: null as DOMException | null,
        onupgradeneeded: null as ((ev: Event) => void) | null,
        onsuccess: null as ((ev: Event) => void) | null,
        onerror: null as ((ev: Event) => void) | null,
      };
      queueMicrotask(() => {
        if (stores.size === 0) {
          req.transaction = makeTransaction();
          req.onupgradeneeded?.({} as Event);
          req.transaction = null;
        }
        req.onsuccess?.({} as Event);
      });
      return req as unknown as IDBOpenDBRequest;
    },
  } as unknown as IDBFactory;

  return { factory, metrics };
}

function buildSyntheticPngBytes(width: number, height: number): Uint8Array<ArrayBuffer> {
  const buf = new ArrayBuffer(48);
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < sig.length; i += 1) bytes[i] = sig[i];
  view.setUint32(8, 13, false);
  bytes[12] = 0x49;
  bytes[13] = 0x48;
  bytes[14] = 0x44;
  bytes[15] = 0x52;
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return bytes;
}

interface DrawImageInvocation {
  source: unknown;
  args: number[];
}

function createBackdropSpyCtx(options?: { throwOnSource?: unknown }) {
  const drawCalls: DrawImageInvocation[] = [];
  const ctx = {
    drawCalls,
    globalAlpha: 1,
    filter: 'none',
    fillStyle: '',
    imageSmoothingEnabled: true,
    imageSmoothingQuality: 'high' as ImageSmoothingQuality,
    save: vi.fn(),
    restore: vi.fn(),
    beginPath: vi.fn(),
    rect: vi.fn(),
    clip: vi.fn(),
    fillRect: vi.fn(),
    drawImage: vi.fn((source: unknown, ...args: number[]) => {
      if (options?.throwOnSource && source === options.throwOnSource) {
        throw new Error('Detached or closed ImageBitmap');
      }
      drawCalls.push({ source, args });
    }),
  };
  return ctx;
}

function fillRgbaRect(
  pixels: Uint8ClampedArray,
  imgW: number,
  imgH: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  rgba: [number, number, number, number],
): void {
  const minX = Math.max(0, Math.floor(x0));
  const minY = Math.max(0, Math.floor(y0));
  const maxX = Math.min(imgW, Math.ceil(x1));
  const maxY = Math.min(imgH, Math.ceil(y1));
  for (let y = minY; y < maxY; y += 1) {
    for (let x = minX; x < maxX; x += 1) {
      const off = (y * imgW + x) * 4;
      pixels[off] = rgba[0];
      pixels[off + 1] = rgba[1];
      pixels[off + 2] = rgba[2];
      pixels[off + 3] = rgba[3];
    }
  }
}

function createCleanBackdropDoc(): MapDocumentV1 {
  const doc = generateDocument('phase3-ai-merge-clean', {
    template: 'blank-ocean',
    cellCount: 500,
    realmCount: 0,
    settlementDensity: 0,
  });
  doc.view.themeId = 'tracing-overlay';
  doc.view.backdrop = {
    assetId: 'asset_world_14k',
    hash: 'a'.repeat(64),
    mimeType: 'image/avif',
    width: 14594,
    height: 8322,
    byteSize: 72_000_000,
    opacity: 1,
    brightness: 1,
    bounds: [0, 44, 1600, 956],
  };
  return doc;
}

/* -------------------------------------------------------------------------- */
/* Task 1: Batch Blob Writes, Zero-Wait 1:1 Direct Draw & No-Worker Fallback  */
/* -------------------------------------------------------------------------- */

describe('Phase 3 Task 1: putBlobsBatch, Zero-Wait Live Source Draw & Worker Safe Fallback', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('MemoryBlobStore.putBlobsBatch handles empty arrays, upfront validation, same-batch deduplication, and 64-tile batches', async () => {
    const store = new MemoryBlobStore();

    // 1. Empty array is a clean no-op
    await store.putBlobsBatch([]);
    expect(store.size()).toBe(0);

    // 2. Upfront validation rejects before mutating store when any entry is invalid
    await expect(
      store.putBlobsBatch([
        { hash: 'valid_h', blob: new Blob(['ok']) },
        { hash: '', blob: new Blob(['bad']) },
      ]),
    ).rejects.toBeInstanceOf(StorageAdapterError);
    expect(store.size()).toBe(0);

    // 3. Same-batch duplicate hash deduplication (last-write-wins)
    const firstPayload = new Blob([new Uint8Array([1, 1, 1])], { type: 'image/webp' });
    const latestPayload = new Blob([new Uint8Array([9, 8, 7, 6])], { type: 'image/png' });
    await store.putBlobsBatch([
      { hash: 'dup_hash', blob: firstPayload, meta: { purpose: 'tile', width: 256, height: 256 } },
      { hash: 'other_hash', blob: new Blob(['x']), meta: { purpose: 'tile', width: 512, height: 512 } },
      { hash: 'dup_hash', blob: latestPayload, meta: { purpose: 'tile', width: 512, height: 512 } },
    ]);
    expect(store.size()).toBe(2);
    const storedDup = await store.getBlob('dup_hash');
    expect(storedDup).not.toBeNull();
    expect(Array.from(new Uint8Array(await storedDup!.arrayBuffer()))).toEqual([9, 8, 7, 6]);
    const dupMeta = await store.getBlobMeta('dup_hash');
    expect(dupMeta?.width).toBe(512);
    expect(dupMeta?.mimeType).toBe('image/png');

    // 4. 64-entry single batch write
    const batch64: BinaryBlobBatchEntry[] = Array.from({ length: 64 }, (_, i) => ({
      hash: `tile_mem_${i}`,
      blob: new Blob([new Uint8Array([i, (i * 3) & 0xff])], { type: 'image/webp' }),
      meta: { purpose: 'tile', width: 512, height: 512 },
    }));
    await store.putBlobsBatch(batch64);
    expect(store.size()).toBe(66);
    expect(await store.hasBlob('tile_mem_0')).toBe(true);
    expect(await store.hasBlob('tile_mem_63')).toBe(true);
    const tile63 = await store.getBlob('tile_mem_63');
    expect(Array.from(new Uint8Array(await tile63!.arrayBuffer()))).toEqual([63, (63 * 3) & 0xff]);
  });

  it('IndexedDbStorageAdapter.putBlobsBatch opens 0 tx on empty, deduplicates before put, and writes 64 tiles in ONE readwrite transaction', async () => {
    const { factory, metrics } = createInstrumentedIdbFactory();
    const adapter = new IndexedDbStorageAdapter({
      dbName: 'wms_phase3_batch_test',
      indexedDb: factory,
      fallbackToMemory: false,
    });

    // 1. Empty array opens ZERO transactions
    await adapter.putBlobsBatch([]);
    expect(metrics.transactions).toHaveLength(0);

    // 2. Duplicate hashes inside same batch deduplicated BEFORE writing to IDB
    await adapter.putBlobsBatch([
      {
        hash: 'same_hash',
        blob: new Blob([new Uint8Array([10, 20])], { type: 'image/webp' }),
        meta: { purpose: 'tile', width: 128, height: 128 },
      },
      {
        hash: 'unique_hash',
        blob: new Blob([new Uint8Array([30, 40])], { type: 'image/webp' }),
        meta: { purpose: 'tile', width: 512, height: 512 },
      },
      {
        hash: 'same_hash',
        blob: new Blob([new Uint8Array([50, 60, 70])], { type: 'image/png' }),
        meta: { purpose: 'tile', width: 512, height: 512 },
      },
    ]);

    expect(metrics.transactions).toHaveLength(1);
    expect(metrics.transactions[0]).toEqual({
      storeNames: [BLOBS_STORE_NAME],
      mode: 'readwrite',
    });
    expect(metrics.putCountByStore[BLOBS_STORE_NAME]).toBe(2);

    const readDeduped = await adapter.getBlob('same_hash');
    expect(readDeduped).not.toBeNull();
    expect(Array.from(new Uint8Array(await readDeduped!.arrayBuffer()))).toEqual([50, 60, 70]);

    // 3. Single batch of 64 tiles uses strictly ONE readwrite transaction
    const txCountBefore = metrics.transactions.length;
    const putCountBefore = metrics.putCountByStore[BLOBS_STORE_NAME] ?? 0;
    const batch64: BinaryBlobBatchEntry[] = Array.from({ length: 64 }, (_, i) => ({
      hash: `idb_tile_${i}`,
      blob: new Blob([new Uint8Array([i, 255 - i])], { type: 'image/webp' }),
      meta: { purpose: 'tile', width: 512, height: 512 },
    }));

    await adapter.putBlobsBatch(batch64);
    expect(metrics.transactions.length - txCountBefore).toBe(1);
    expect(metrics.transactions[metrics.transactions.length - 1]).toEqual({
      storeNames: [BLOBS_STORE_NAME],
      mode: 'readwrite',
    });
    expect((metrics.putCountByStore[BLOBS_STORE_NAME] ?? 0) - putCountBefore).toBe(64);

    // Spot-check round-trip readback from IDB
    const sampleBlob = await adapter.getBlob('idb_tile_42');
    expect(sampleBlob).not.toBeNull();
    expect(Array.from(new Uint8Array(await sampleBlob!.arrayBuffer()))).toEqual([42, 213]);

    // Also verify fallback mode delegates putBlobsBatch cleanly
    const fallbackAdapter = new IndexedDbStorageAdapter({ indexedDb: null, fallbackToMemory: true });
    expect(fallbackAdapter.isFallbackActive()).toBe(true);
    await fallbackAdapter.putBlobsBatch(batch64.slice(0, 32));
    expect(await fallbackAdapter.hasBlob('idb_tile_31')).toBe(true);
    await adapter.close();
  });

  it('drawBackdropToContext draws 1:1 cropped liveSourceImage when tiles are missing or only low-res, and switches to tiles once ideal level is complete', () => {
    const nativeW = 14594;
    const nativeH = 8322;
    const planned = planTilePyramidLevels(nativeW, nativeH, 512);
    expect(planned).toHaveLength(4);

    const bounds: BBox = [0, 44, 1600, 956];
    const bw = bounds[2] - bounds[0];
    const bh = bounds[3] - bounds[1];

    // Zoomed-in 10x viewport showing world rect [400, 272, 500, 352] (1000x800 screen px at scale 10)
    const viewport: ViewportTransform = {
      tx: -4000,
      ty: -2720,
      scale: 10,
      viewportWidth: 1000,
      viewportHeight: 800,
    };

    const liveSource = { width: nativeW, height: nativeH } as unknown as CanvasImageSource;
    const overviewImg = { width: 2560, height: 1460 } as unknown as CanvasImageSource;

    const buildPyramid = (populateLevel0: boolean, populateTopLevel: boolean): ImageTilePyramidMeta => ({
      tileSize: 512,
      maxZoomLevel: planned.length - 1,
      overviewHash: 'ov_hash',
      overviewWidth: 2560,
      overviewHeight: 1460,
      levels: planned.map((lvl) => {
        const tiles: Record<string, string> = {};
        if ((populateLevel0 && lvl.level === 0) || (populateTopLevel && lvl.level === planned.length - 1)) {
          for (let r = 0; r < lvl.rows; r += 1) {
            for (let c = 0; c < lvl.cols; c += 1) {
              tiles[makeTileKey(c, r)] = `h_${lvl.level}_${c}_${r}`;
            }
          }
        }
        return {
          level: lvl.level,
          width: lvl.width,
          height: lvl.height,
          cols: lvl.cols,
          rows: lvl.rows,
          tiles,
        };
      }),
    });

    const tileDrawableMap = new Map<string, CanvasImageSource>();
    const resolveTile = (hash: string): CanvasImageSource | null => {
      if (!tileDrawableMap.has(hash)) {
        tileDrawableMap.set(hash, { width: 512, height: 512 } as unknown as CanvasImageSource);
      }
      return tileDrawableMap.get(hash) ?? null;
    };

    // Case A: Tiles not sliced yet -> MUST draw exact inverse-cropped liveSourceImage
    const sourceEmptyTiles: CanvasBackdropSource = {
      config: {
        assetId: 'bd_14k',
        hash: 'h_raw',
        mimeType: 'image/avif',
        width: nativeW,
        height: nativeH,
        byteSize: 70_000_000,
        opacity: 0.9,
        brightness: 1,
        bounds,
        tilePyramid: buildPyramid(false, false),
      },
      overviewImage: overviewImg,
      liveSourceImage: liveSource,
      liveSourceWidth: nativeW,
      liveSourceHeight: nativeH,
      resolveTileImage: resolveTile,
    };
    expect(hasRenderableBackdrop(sourceEmptyTiles)).toBe(true);

    const ctxA = createBackdropSpyCtx();
    const resA = drawBackdropToContext(
      ctxA as unknown as CanvasRenderingContext2D,
      1600,
      1000,
      sourceEmptyTiles,
      viewport,
      1,
    );
    expect(resA.drewLiveSource).toBe(true);
    expect(resA.drewOverview).toBe(false);
    expect(resA.tilesDrawn).toBe(0);
    expect(ctxA.drawCalls).toHaveLength(1);
    expect(ctxA.drawCalls[0].source).toBe(liveSource);

    const [sx, sy, sw, sh, dx, dy, dw, dh] = ctxA.drawCalls[0].args;
    const expectedSx = ((400 - bounds[0]) / bw) * nativeW;
    const expectedSy = ((272 - bounds[1]) / bh) * nativeH;
    const expectedSw = (100 / bw) * nativeW;
    const expectedSh = (80 / bh) * nativeH;
    expect(sx).toBeCloseTo(expectedSx, 5);
    expect(sy).toBeCloseTo(expectedSy, 5);
    expect(sw).toBeCloseTo(expectedSw, 5);
    expect(sh).toBeCloseTo(expectedSh, 5);
    expect([dx, dy, dw, dh]).toEqual([400, 272, 100, 80]);

    // Case B: ONLY low-res Level 0 tiles ready while 10x zoom requires Level 3 -> STILL draws liveSourceImage!
    const sourceLowResOnly: CanvasBackdropSource = {
      ...sourceEmptyTiles,
      config: {
        ...sourceEmptyTiles.config,
        tilePyramid: buildPyramid(true, false),
      },
    };
    const ctxB = createBackdropSpyCtx();
    const resB = drawBackdropToContext(
      ctxB as unknown as CanvasRenderingContext2D,
      1600,
      1000,
      sourceLowResOnly,
      viewport,
      1,
    );
    expect(resB.drewLiveSource).toBe(true);
    expect(resB.tilesDrawn).toBe(0);
    expect(ctxB.drawCalls).toHaveLength(1);
    expect(ctxB.drawCalls[0].source).toBe(liveSource);

    // Case C: Ideal top-level (Level 3) tiles completely cover visible viewport -> switches cleanly to tiles!
    const sourceIdealReady: CanvasBackdropSource = {
      ...sourceEmptyTiles,
      config: {
        ...sourceEmptyTiles.config,
        tilePyramid: buildPyramid(true, true),
      },
    };
    const ctxC = createBackdropSpyCtx();
    const resC = drawBackdropToContext(
      ctxC as unknown as CanvasRenderingContext2D,
      1600,
      1000,
      sourceIdealReady,
      viewport,
      1,
    );
    expect(resC.drewLiveSource).toBe(false);
    expect(resC.tilesDrawn).toBeGreaterThan(0);
    expect(resC.tilesDrawn).toBe(resC.tilesVisible);
    expect(ctxC.drawCalls.some((c) => c.source === liveSource)).toBe(false);

    // Case D: If liveSourceImage throws (externally closed), gracefully falls back without throwing
    const ctxD = createBackdropSpyCtx({ throwOnSource: liveSource });
    const resD = drawBackdropToContext(
      ctxD as unknown as CanvasRenderingContext2D,
      1600,
      1000,
      sourceLowResOnly,
      viewport,
      1,
    );
    expect(resD.drewLiveSource).toBe(false);
    expect(resD.drewOverview).toBe(true);
    expect(resD.tilesDrawn).toBeGreaterThan(0);
  });

  it('ingestBackdropImage falls back safely to main thread without Worker/OffscreenCanvas, exposes liveSourceImage, and fires onPartialPyramid(complete) -> onLiveSourceReleased -> close()', async () => {
    // Explicitly enforce absence of Worker and OffscreenCanvas (Node / legacy environment)
    vi.stubGlobal('Worker', undefined);
    vi.stubGlobal('OffscreenCanvas', undefined);
    expect(computeTileWorkerPoolSize(128)).toBe(0);

    const lifecycleOrder: string[] = [];
    let closedAtReleaseCallback = false;

    const mockBitmap = {
      width: 2560,
      height: 1536,
      close: vi.fn(() => {
        lifecycleOrder.push('bitmap:close');
      }),
    };
    const createImageBitmapSpy = vi.fn(async () => mockBitmap);

    // Provide minimal HTML canvas fallback (no OffscreenCanvas, no Worker)
    const mockDocument = {
      createElement(tag: string) {
        if (tag !== 'canvas') return null;
        const canvas = {
          width: 0,
          height: 0,
          getContext() {
            return {
              imageSmoothingEnabled: true,
              imageSmoothingQuality: 'high',
              clearRect: vi.fn(),
              drawImage: vi.fn(),
            };
          },
          toBlob(cb: (blob: Blob | null) => void, mime?: string) {
            cb(
              new Blob([new Uint8Array([canvas.width & 0xff, canvas.height & 0xff, 7, 9])], {
                type: mime ?? 'image/png',
              }),
            );
          },
        };
        return canvas;
      },
    };

    vi.stubGlobal('createImageBitmap', createImageBitmapSpy);
    vi.stubGlobal('document', mockDocument);

    const blobStore = new MemoryBlobStore();
    const putBlobsBatchSpy = vi.spyOn(blobStore, 'putBlobsBatch');
    const pngBlob = new Blob([buildSyntheticPngBytes(2560, 1536)], { type: 'image/png' });

    const ingestResult = await ingestBackdropImage(pngBlob, blobStore, {
      filename: 'continent-hd.png',
      sceneWidth: 1600,
      sceneHeight: 1000,
      onPartialPyramid: (_meta, _lvl, isComplete) => {
        if (isComplete) {
          lifecycleOrder.push('onPartialPyramid:complete');
        }
      },
      onLiveSourceReleased: () => {
        lifecycleOrder.push('onLiveSourceReleased');
        closedAtReleaseCallback = mockBitmap.close.mock.calls.length > 0;
      },
    });

    // Immediately exposed for second-1 1:1 drawing and NOT closed yet
    expect(ingestResult.liveSourceImage).toBe(mockBitmap);
    expect(mockBitmap.close).not.toHaveBeenCalled();
    expect(createImageBitmapSpy).toHaveBeenCalledTimes(1);

    const finalPyramid = await ingestResult.tilingPromise;

    // Every planned tile across all levels persisted via batch write on main thread
    expect(putBlobsBatchSpy).toHaveBeenCalled();
    for (const lvl of finalPyramid.levels) {
      expect(Object.keys(lvl.tiles).length).toBe(lvl.cols * lvl.rows);
      for (const hash of Object.values(lvl.tiles)) {
        expect(await blobStore.hasBlob(hash)).toBe(true);
      }
    }

    // Strict lifecycle release ordering: complete -> release notification -> microtask -> bitmap.close()
    expect(closedAtReleaseCallback).toBe(false);
    expect(mockBitmap.close).toHaveBeenCalledTimes(1);
    expect(lifecycleOrder).toEqual([
      'onPartialPyramid:complete',
      'onLiveSourceReleased',
      'bitmap:close',
    ]);
  });

  it('ingestBackdropImage completes gracefully in pure headless Node without createImageBitmap, Worker, or Canvas', async () => {
    vi.stubGlobal('Worker', undefined);
    vi.stubGlobal('OffscreenCanvas', undefined);
    vi.stubGlobal('createImageBitmap', undefined);
    vi.stubGlobal('document', undefined);

    const events: string[] = [];
    const blobStore = new MemoryBlobStore();
    const pngBlob = new Blob([buildSyntheticPngBytes(512, 512)], { type: 'image/png' });

    const res = await ingestBackdropImage(pngBlob, blobStore, {
      filename: 'tiny.png',
      onPartialPyramid: (_meta, _lvl, isComplete) => {
        if (isComplete) events.push('partial:complete');
      },
      onLiveSourceReleased: () => {
        events.push('liveSourceReleased');
      },
    });

    expect(res.liveSourceImage).toBeNull();
    const meta = await res.tilingPromise;
    expect(meta.levels).toHaveLength(1);
    expect(meta.levels[0].tiles['0_0']).toBe(meta.overviewHash);
    expect(events).toEqual(['partial:complete', 'liveSourceReleased']);
  });
});

/* -------------------------------------------------------------------------- */
/* Task 2 (Magic Wand): Pure Headless Pixel Flood-Fill & World Coordinate Map */
/* -------------------------------------------------------------------------- */

describe('Phase 3 Task 2 (Magic Wand): Headless extractMagicWandPolygonFromPixels', () => {
  it('extracts a clean closed polygon for a solid color block, applies tolerance filtering, skips transparent pixels, and maps accurately to world bounds', () => {
    const imgW = 120;
    const imgH = 80;
    const pixels = new Uint8ClampedArray(imgW * imgH * 4);

    // Ocean background RGB(30, 80, 150)
    fillRgbaRect(pixels, imgW, imgH, 0, 0, imgW, imgH, [30, 80, 150, 255]);

    // Core solid realm block: x in [20, 60), y in [15, 55) => 40x40 = 1600 px, RGB(200, 60, 50)
    fillRgbaRect(pixels, imgW, imgH, 20, 15, 60, 55, [200, 60, 50, 255]);

    // Adjacent slightly-shaded border band: x in [60, 70), y in [15, 55) => 10x40 = 400 px
    // Euclidean RGB distance from (200, 60, 50) to (210, 66, 55) = sqrt(100+36+25) ≈ 12.69
    fillRgbaRect(pixels, imgW, imgH, 60, 15, 70, 55, [210, 66, 55, 255]);

    // Adjacent distant color band: x in [70, 80), y in [15, 55) => RGB(240, 100, 90), dist ≈ 69.3
    fillRgbaRect(pixels, imgW, imgH, 70, 15, 80, 55, [240, 100, 90, 255]);

    // Fully transparent moat separating a same-colored island on the far right:
    // Moat: x in [90, 94), y in [15, 55), alpha = 0
    fillRgbaRect(pixels, imgW, imgH, 90, 15, 94, 55, [200, 60, 50, 0]);
    // Far-right island with exact seed RGB but isolated from seed by background + transparent moat
    fillRgbaRect(pixels, imgW, imgH, 94, 15, 110, 55, [200, 60, 50, 255]);

    const bounds: BBox = [100, 50, 1300, 850]; // 1200 x 800 world span => 10 world units per px

    // 1. Tight tolerance (8): selects ONLY core 40x40 = 1600 px block
    const tight = extractMagicWandPolygonFromPixels(pixels, imgW, imgH, [35, 30], bounds, {
      tolerance: 8,
      simplifyEpsilon: 0.5,
      minAreaPixels: 16,
    });
    expect(tight).not.toBeNull();
    expect(tight!.seedRgb).toEqual([200, 60, 50]);
    expect(tight!.pixelCount).toBe(1600);
    expect(tight!.ring.length).toBeGreaterThanOrEqual(4);
    expect(tight!.ring[0]).toEqual(tight!.ring[tight!.ring.length - 1]);
    // Pixel [20..60, 15..55] * 10 + (100, 50) = [300, 200, 700, 600]
    expect(tight!.bbox[0]).toBeCloseTo(300, 3);
    expect(tight!.bbox[1]).toBeCloseTo(200, 3);
    expect(tight!.bbox[2]).toBeCloseTo(700, 3);
    expect(tight!.bbox[3]).toBeCloseTo(600, 3);

    // 2. Wider tolerance (24): absorbs the dist≈12.69 band (1600 + 400 = 2000 px) but rejects dist≈69.3 band
    const wider = extractMagicWandPolygonFromPixels(pixels, imgW, imgH, [35, 30], bounds, {
      tolerance: 24,
      simplifyEpsilon: 0.5,
      minAreaPixels: 16,
    });
    expect(wider).not.toBeNull();
    expect(wider!.pixelCount).toBe(2000);
    expect(wider!.ring[0]).toEqual(wider!.ring[wider!.ring.length - 1]);
    // Pixel [20..70, 15..55] => world [300, 200, 800, 600]
    expect(wider!.bbox[0]).toBeCloseTo(300, 3);
    expect(wider!.bbox[1]).toBeCloseTo(200, 3);
    expect(wider!.bbox[2]).toBeCloseTo(800, 3);
    expect(wider!.bbox[3]).toBeCloseTo(600, 3);

    // 3. Clicking on transparent pixel returns null
    const onTransparent = extractMagicWandPolygonFromPixels(pixels, imgW, imgH, [92, 30], bounds);
    expect(onTransparent).toBeNull();

    // 4. Transparent divider blocks flood-fill across identical RGB values
    const splitPixels = new Uint8ClampedArray(60 * 40 * 4);
    fillRgbaRect(splitPixels, 60, 40, 0, 0, 60, 40, [180, 90, 40, 255]);
    fillRgbaRect(splitPixels, 60, 40, 30, 0, 32, 40, [180, 90, 40, 0]); // vertical transparent gap
    const leftHalf = extractMagicWandPolygonFromPixels(
      splitPixels,
      60,
      40,
      [10, 20],
      [0, 0, 600, 400],
      { tolerance: 24, simplifyEpsilon: 0.5 },
    );
    expect(leftHalf).not.toBeNull();
    expect(leftHalf!.pixelCount).toBe(30 * 40);
    expect(leftHalf!.bbox[2]).toBeCloseTo(300, 3);

    // 5. Out-of-bounds seed & tiny area below minAreaPixels return null
    expect(extractMagicWandPolygonFromPixels(pixels, imgW, imgH, [-1, 10], bounds)).toBeNull();
    expect(extractMagicWandPolygonFromPixels(pixels, imgW, imgH, [120, 10], bounds)).toBeNull();
    const tinyCheck = extractMagicWandPolygonFromPixels(pixels, imgW, imgH, [35, 30], bounds, {
      tolerance: 8,
      minAreaPixels: 2000,
    });
    expect(tinyCheck).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* Task 3: AI 1:1 Lossless Chunking, Tolerant Parser & Deduplicated Merge     */
/* -------------------------------------------------------------------------- */

describe('Phase 3 Task 3: AI 1:1 Lossless Chunking, Markdown/Security Parsing & Undoable Merge', () => {
  it('planAiLosslessGridChunks computes 14K (4x3), 8K (3x2), and small (1x1) lossless grids with 8% overlap and exact pixelRect <-> worldBounds precision', () => {
    const bounds14k: BBox = [0, 43.84, 1600, 956.16];
    const chunks14k = planAiLosslessGridChunks(14594, 8322, bounds14k);

    expect(chunks14k).toHaveLength(12);
    expect(chunks14k[0].cols).toBe(4);
    expect(chunks14k[0].rows).toBe(3);

    // Full coverage without downsampling
    const minSx = Math.min(...chunks14k.map((c) => c.pixelRect[0]));
    const minSy = Math.min(...chunks14k.map((c) => c.pixelRect[1]));
    const maxEx = Math.max(...chunks14k.map((c) => c.pixelRect[0] + c.pixelRect[2]));
    const maxEy = Math.max(...chunks14k.map((c) => c.pixelRect[1] + c.pixelRect[3]));
    expect([minSx, minSy, maxEx, maxEy]).toEqual([0, 0, 14594, 8322]);

    // Verify ~8% overlap horizontally (R1C1 vs R1C2) and vertically (R1C1 vs R2C1)
    const r1c1 = chunks14k.find((c) => c.chunkId === 'R1C1')!;
    const r1c2 = chunks14k.find((c) => c.chunkId === 'R1C2')!;
    const r2c1 = chunks14k.find((c) => c.chunkId === 'R2C1')!;
    const horizOverlapPx = r1c1.pixelRect[0] + r1c1.pixelRect[2] - r1c2.pixelRect[0];
    const vertOverlapPx = r1c1.pixelRect[1] + r1c1.pixelRect[3] - r2c1.pixelRect[1];
    const expectedHorizOverlap = Math.round((14594 / 4) * 0.08);
    const expectedVertOverlap = Math.round((8322 / 3) * 0.08);
    expect(Math.abs(horizOverlapPx - expectedHorizOverlap)).toBeLessThanOrEqual(2);
    expect(Math.abs(vertOverlapPx - expectedVertOverlap)).toBeLessThanOrEqual(2);

    // Exact bidirectional pixelRect <-> worldBounds conversion for every chunk
    const bw14k = bounds14k[2] - bounds14k[0];
    const bh14k = bounds14k[3] - bounds14k[1];
    for (const chunk of chunks14k) {
      const [sx, sy, sw, sh] = chunk.pixelRect;
      expect(chunk.worldBounds[0]).toBeCloseTo(bounds14k[0] + (sx / 14594) * bw14k, 1);
      expect(chunk.worldBounds[1]).toBeCloseTo(bounds14k[1] + (sy / 8322) * bh14k, 1);
      expect(chunk.worldBounds[2]).toBeCloseTo(bounds14k[0] + ((sx + sw) / 14594) * bw14k, 1);
      expect(chunk.worldBounds[3]).toBeCloseTo(bounds14k[1] + ((sy + sh) / 8322) * bh14k, 1);

      const roundTrip = computeCropPixelRectFromWorldBounds(
        chunk.worldBounds,
        bounds14k,
        14594,
        8322,
      );
      expect(roundTrip).not.toBeNull();
      expect(Math.abs(roundTrip!.pixelRect[0] - sx)).toBeLessThanOrEqual(1);
      expect(Math.abs(roundTrip!.pixelRect[1] - sy)).toBeLessThanOrEqual(1);
      expect(Math.abs(roundTrip!.pixelRect[2] - sw)).toBeLessThanOrEqual(2);
      expect(Math.abs(roundTrip!.pixelRect[3] - sh)).toBeLessThanOrEqual(2);
    }

    // 8K (8192x4608) -> 3x2 grid (6 chunks) with 8% overlap
    const bounds8k: BBox = [0, 50, 1600, 950];
    const chunks8k = planAiLosslessGridChunks(8192, 4608, bounds8k);
    expect(chunks8k).toHaveLength(6);
    expect(chunks8k[0].cols).toBe(3);
    expect(chunks8k[0].rows).toBe(2);
    const c8_1 = chunks8k.find((c) => c.chunkId === 'R1C1')!;
    const c8_2 = chunks8k.find((c) => c.chunkId === 'R1C2')!;
    expect(c8_1.pixelRect[0] + c8_1.pixelRect[2] - c8_2.pixelRect[0]).toBeGreaterThanOrEqual(
      Math.round((8192 / 3) * 0.08) - 2,
    );

    // Small image (1600x1000) -> single 1x1 lossless chunk
    const boundsSmall: BBox = [0, 0, 1600, 1000];
    const chunksSmall = planAiLosslessGridChunks(1600, 1000, boundsSmall);
    expect(chunksSmall).toHaveLength(1);
    expect(chunksSmall[0]).toMatchObject({
      chunkId: 'R1C1',
      rows: 1,
      cols: 1,
      pixelRect: [0, 0, 1600, 1000],
      worldBounds: [0, 0, 1600, 1000],
    });
  });

  it('computeCropPixelRectFromWorldBounds maps canvas drag boxes to exact 1:1 native pixel rects and clamps/rejects outside boxes', () => {
    const backdropBounds: BBox = [0, 44, 1600, 956]; // span 1600 x 912
    // Exact center 50% x 50% crop box: X [400..1200], Y [272..728]
    const centerCrop = computeCropPixelRectFromWorldBounds(
      [400, 272, 1200, 728],
      backdropBounds,
      14594,
      8322,
    );
    expect(centerCrop).not.toBeNull();
    const [sx, sy, sw, sh] = centerCrop!.pixelRect;
    expect(sx).toBe(Math.floor(0.25 * 14594));
    expect(sy).toBe(Math.floor(0.25 * 8322));
    expect(sw).toBe(Math.ceil(0.75 * 14594) - sx);
    expect(sh).toBe(Math.ceil(0.75 * 8322) - sy);
    // Tolerance is <= 1 native pixel width/height in logical world units (1600/14594 ≈ 0.11)
    expect(Math.abs(centerCrop!.worldBounds[0] - 400)).toBeLessThan(0.15);
    expect(Math.abs(centerCrop!.worldBounds[1] - 272)).toBeLessThan(0.15);
    expect(Math.abs(centerCrop!.worldBounds[2] - 1200)).toBeLessThan(0.15);
    expect(Math.abs(centerCrop!.worldBounds[3] - 728)).toBeLessThan(0.15);

    // Reversed drag coordinates (bottom-right -> top-left) & partial overhang clamp cleanly
    const partial = computeCropPixelRectFromWorldBounds(
      [1800, 900, 1200, 500],
      backdropBounds,
      8192,
      4608,
    );
    expect(partial).not.toBeNull();
    expect(partial!.pixelRect[0] + partial!.pixelRect[2]).toBe(8192);
    expect(partial!.worldBounds[2]).toBe(1600);

    // Completely outside backdrop returns null
    expect(
      computeCropPixelRectFromWorldBounds([1700, 0, 1900, 400], backdropBounds, 8192, 4608),
    ).toBeNull();
  });

  it('exportAiChunksZip builds a valid zero-dependency PKZIP archive and buildAiExtractionPrompt includes chunk bounds & worldbook hints', async () => {
    const zip = await exportAiChunksZip([
      { filename: 'world-R1C1.png', blob: new Blob([new Uint8Array([137, 80, 78, 71, 1, 2])]) },
      { filename: 'world-R1C2.png', blob: new Blob([new Uint8Array([137, 80, 78, 71, 3, 4])]) },
    ]);
    const zipBytes = new Uint8Array(await zip.arrayBuffer());
    // PKZIP Local File Header magic PK\x03\x04
    expect([zipBytes[0], zipBytes[1], zipBytes[2], zipBytes[3]]).toEqual([0x50, 0x4b, 0x03, 0x04]);
    const text = new TextDecoder().decode(zipBytes);
    expect(text).toContain('world-R1C1.png');
    expect(text).toContain('world-R1C2.png');

    const prompt = buildAiExtractionPrompt([0, 44, 1600, 956], {
      chunkLabel: 'R1C2 (中北)',
      chunkBounds: [368, 44, 832, 372],
      worldbookHints: '霜狼王都、白鸥港',
    });
    expect(prompt).toContain('R1C2 (中北)');
    expect(prompt).toContain('X:[368, 832]');
    expect(prompt).toContain('霜狼王都、白鸥港');
  });

  it('parseAiMapExtractResponse strips Markdown fences & prose, neutralizes prototype pollution, clamps edge coords, and drops wildly out-of-bounds pixel coords', () => {
    const rawAiReply = [
      '好的，我已仔细读取地图四边坐标尺，以下是提取出的核心势力、城镇与干线：',
      '',
      '```json',
      '{',
      '  "__proto__": { "polluted": true },',
      '  "constructor": { "prototype": { "hacked": "yes" } },',
      '  "prototype": { "evil": 1 },',
      '  "realms": [',
      '    {',
      '      "name": "霜狼帝国",',
      '      "type": "帝国",',
      '      "color": "#c85a53",',
      '      "__proto__": { "realmPolluted": true },',
      '      "polygon": [[200, 180], [460, 180], [460, 420], [200, 420]], // 注释与尾逗号容错',
      '      "summary": "北方寒境强权",',
      '    },',
      '  ],',
      '  "settlements": [',
      '    { "name": "霜狼王都", "kind": "首都", "position": [320, 290], "realmName": "霜狼帝国", "importance": 5 },',
      '    { "name": "边哨港", "kind": "港口", "position": [1620, 310], "importance": 3 },',
      '    { "name": "误用像素坐标城", "kind": "城市", "position": [12800, 7400] },',
      '  ],',
      '  "routes": [',
      '    { "name": "北境官道", "kind": "官道", "fromName": "霜狼王都", "toName": "边哨港", "waypoints": [[320, 290], [950, 300], [1590, 310]] },',
      '  ],',
      '}',
      '```',
      '',
      '如需继续提取其余分块，请发送下一张局部图。',
    ].join('\n');

    const parsed = parseAiMapExtractResponse(rawAiReply, [0, 0, 1600, 1000]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    // Prototype chain must be completely clean
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(({} as Record<string, unknown>).hacked).toBeUndefined();
    expect(({} as Record<string, unknown>).realmPolluted).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(parsed.payload.realms[0], '__proto__')).toBe(false);

    // Valid realm & settlements parsed; edge coord slightly past 1600 clamped to 1600; wild pixel coord dropped
    expect(parsed.payload.realms).toHaveLength(1);
    expect(parsed.payload.realms[0]).toMatchObject({
      name: '霜狼帝国',
      type: 'empire',
      color: '#C85A53',
    });
    expect(parsed.payload.settlements).toHaveLength(2);
    expect(parsed.payload.settlements[0]).toMatchObject({
      name: '霜狼王都',
      kind: 'capital',
      position: [320, 290],
    });
    // Slightly outside [0..1600] edge -> clamped cleanly
    expect(parsed.payload.settlements[1].position).toEqual([1600, 310]);
    // Wildly out-of-bounds [12800, 7400] dropped with warning
    expect(parsed.stats.droppedCount).toBe(1);
    expect(parsed.warnings.some((w) => w.includes('误用像素坐标城'))).toBe(true);
    expect(parsed.payload.routes).toHaveLength(1);
    expect(parsed.payload.routes[0].kind).toBe('road');
  });

  it('planAiExtractMergeMutations applies Chunk 1 via single world:batch into buildRenderScene, deduplicates overlapping Chunk 2 while protecting locked entities, and supports 1-step undo()', () => {
    let doc = createCleanBackdropDoc();

    // Seed one locked manual realm + one locked manual settlement to verify strict lock preservation
    const seedLocked = applyMutation(doc, {
      type: 'world:batch',
      mutations: [
        {
          type: 'realm:create',
          realm: {
            id: 'realm_locked',
            name: '圣山中立城邦',
            type: 'city_state',
            color: '#4F9389',
            labelAnchor: [1200, 620],
            summary: '手工精修锁定势力',
            locked: true,
            source: 'manual',
            allowAnyCanvas: true,
          },
        },
        {
          type: 'realm:addPolygon',
          realmId: 'realm_locked',
          ring: [
            [1140, 560],
            [1260, 560],
            [1260, 680],
            [1140, 680],
          ],
          mode: 'replace',
        },
        {
          type: 'settlement:create',
          settlement: {
            id: 'settle_locked',
            name: '圣山议会',
            kind: 'capital',
            status: 'thriving',
            position: [1200, 620],
            realmId: 'realm_locked',
            importance: 5,
            summary: '绝不可被 AI 覆盖的手工精修城',
            locked: true,
            source: 'manual',
          },
        },
      ],
    });
    doc = seedLocked.document;
    let scene = seedLocked.scene;

    const undoManager = createUndoManager(doc, 50);

    // ---- Chunk 1: First AI batch (custom polygon realm + 2 settlements + 1 route) ----
    const chunk1Parsed = parseAiMapExtractResponse(
      JSON.stringify({
        realms: [
          {
            name: '霜狼帝国',
            type: 'empire',
            color: '#C85A53',
            polygon: [
              [180, 160],
              [520, 160],
              [520, 440],
              [180, 440],
            ],
            summary: '北方帝国',
          },
        ],
        settlements: [
          { name: '霜狼王都', kind: 'capital', position: [300, 260], realmName: '霜狼帝国', importance: 5 },
          { name: '雪松关', kind: 'fortress', position: [470, 320], importance: 3 },
        ],
        routes: [
          {
            name: '霜狼御道',
            kind: 'road',
            fromName: '霜狼王都',
            toName: '雪松关',
            waypoints: [
              [300, 260],
              [390, 290],
              [470, 320],
            ],
          },
        ],
      }),
      [0, 0, 1600, 1000],
    );
    expect(chunk1Parsed.ok).toBe(true);
    if (!chunk1Parsed.ok) return;

    const plan1 = planAiExtractMergeMutations(doc, scene, chunk1Parsed.payload);
    expect(plan1.mutation.type).toBe('world:batch');
    expect(plan1.stats).toMatchObject({
      realmsCreated: 1,
      realmPolygonsAdded: 1,
      settlementsCreated: 2,
      routesCreated: 1,
    });

    const applied1 = applyMutation(doc, plan1.mutation, { actor: 'user', summary: plan1.summary });
    doc = applied1.document;
    scene = buildRenderScene(doc);
    undoManager.push(doc);

    expect(validateDocument(doc).ok).toBe(true);
    const frostRealm = scene.realms.find((r) => r.name === '霜狼帝国');
    expect(frostRealm).toBeDefined();
    expect(frostRealm!.polygons).toHaveLength(1);
    expect(scene.settlements.map((s) => s.name)).toContain('霜狼王都');
    expect(scene.settlements.map((s) => s.name)).toContain('雪松关');
    // 雪松关 had no explicit realmName, so point-in-polygon auto-assigned it to 霜狼帝国
    const pineFort = doc.layers.settlements.find((s) => s.name === '雪松关');
    expect(pineFort?.realmId).toBe(frostRealm!.id);
    expect(scene.routes.some((r) => r.name === '霜狼御道')).toBe(true);

    const settlementCountAfterChunk1 = doc.layers.settlements.length;
    expect(settlementCountAfterChunk1).toBe(3); // 1 locked + 2 AI

    // ---- Chunk 2: Overlapping chunk JSON with duplicate names, near-distance aliases, locked conflicts & new data ----
    const chunk2Parsed = parseAiMapExtractResponse(
      JSON.stringify({
        realms: [
          {
            // Locked realm -> MUST be skipped without appending polygons or mutating summary
            name: '圣山中立城邦',
            summary: 'AI 试图覆写锁定势力',
            polygon: [
              [1000, 500],
              [1350, 500],
              [1350, 750],
              [1000, 750],
            ],
          },
          {
            // Existing unlocked realm -> appends second polygon (eastern territory / exclave)
            name: '霜狼帝国',
            polygon: [
              [620, 200],
              [820, 200],
              [820, 380],
              [620, 380],
            ],
          },
        ],
        settlements: [
          // Exact same name in overlap zone -> deduplicated!
          { name: '霜狼王都', kind: 'capital', position: [305, 262], realmName: '霜狼帝国' },
          // Slightly different OCR spelling within 12px (<= 24px threshold) of 雪松关 [470, 320] -> deduplicated!
          { name: '雪松堡', kind: 'town', position: [478, 326], realmName: '霜狼帝国' },
          // Attempt to overwrite locked settlement (same name + close position) -> MUST be preserved!
          { name: '圣山议会', kind: 'village', position: [1204, 622], summary: '错误覆写' },
          // Brand-new settlement in Chunk 2 -> MUST be created
          { name: '东岭港', kind: 'port', position: [720, 290], realmName: '霜狼帝国', importance: 4 },
        ],
        routes: [
          // Duplicate route between 霜狼王都 and 雪松关 -> deduplicated!
          { name: '霜狼御道', kind: 'road', fromName: '霜狼王都', toName: '雪松关' },
          // New route linking alias '雪松堡' (mapped to 雪松关!) -> '东岭港'
          { name: '东岭商路', kind: 'road', fromName: '雪松堡', toName: '东岭港' },
        ],
      }),
      [0, 0, 1600, 1000],
    );
    expect(chunk2Parsed.ok).toBe(true);
    if (!chunk2Parsed.ok) return;

    const plan2 = planAiExtractMergeMutations(doc, scene, chunk2Parsed.payload, {
      proximityThreshold: 24,
    });
    expect(plan2.mutation.type).toBe('world:batch');
    expect(plan2.stats.realmsCreated).toBe(0);
    expect(plan2.stats.realmsUpdated).toBe(1);
    expect(plan2.stats.realmPolygonsAdded).toBe(1);
    expect(plan2.stats.settlementsCreated).toBe(1);
    expect(plan2.stats.settlementsSkippedDuplicate).toBe(2);
    expect(plan2.stats.settlementsSkippedLocked).toBe(1);
    expect(plan2.stats.routesCreated).toBe(1);
    expect(plan2.stats.routesSkippedDuplicate).toBe(1);

    const applied2 = applyMutation(doc, plan2.mutation, { actor: 'user', summary: plan2.summary });
    doc = applied2.document;
    scene = buildRenderScene(doc);
    undoManager.push(doc);

    // No duplicate cities created: total settlements = 3 + 1 new = 4
    expect(doc.layers.settlements).toHaveLength(4);
    expect(doc.layers.settlements.filter((s) => s.name === '霜狼王都')).toHaveLength(1);
    expect(doc.layers.settlements.some((s) => s.name === '雪松堡')).toBe(false);
    expect(doc.layers.settlements.some((s) => s.name === '东岭港')).toBe(true);

    // Locked realm & locked settlement remain 100% untouched
    const lockedSettleAfter = doc.layers.settlements.find((s) => s.id === 'settle_locked')!;
    expect(lockedSettleAfter.kind).toBe('capital');
    expect(lockedSettleAfter.position).toEqual([1200, 620]);
    expect(lockedSettleAfter.summary).toBe('绝不可被 AI 覆盖的手工精修城');
    const lockedRealmAfter = scene.realms.find((r) => r.id === 'realm_locked')!;
    expect(lockedRealmAfter.polygons).toHaveLength(1);
    expect(doc.layers.realms.find((r) => r.id === 'realm_locked')?.summary).toBe('手工精修锁定势力');

    // Frost realm now has 2 polygons (main + eastern chunk)
    const frostRealmAfter2 = scene.realms.find((r) => r.name === '霜狼帝国')!;
    expect(frostRealmAfter2.polygons).toHaveLength(2);
    // New route linked to 雪松关's ID via proximity alias
    const eastRoute = doc.layers.routes.find((r) => r.name === '东岭商路');
    expect(eastRoute).toBeDefined();
    expect(eastRoute!.fromId).toBe(pineFort!.id);

    // ---- Step ③: One-step undo() reverts entire Chunk 2 batch, second undo() reverts entire Chunk 1 batch ----
    const undoneChunk2 = undoManager.undo();
    expect(undoneChunk2).not.toBeNull();
    expect(undoneChunk2!.layers.settlements).toHaveLength(3);
    expect(undoneChunk2!.layers.settlements.some((s) => s.name === '东岭港')).toBe(false);
    expect(undoneChunk2!.layers.routes).toHaveLength(1);
    const sceneAfterUndo2 = buildRenderScene(undoneChunk2!);
    expect(sceneAfterUndo2.realms.find((r) => r.name === '霜狼帝国')?.polygons).toHaveLength(1);

    const undoneChunk1 = undoManager.undo();
    expect(undoneChunk1).not.toBeNull();
    expect(undoneChunk1!.layers.realms).toHaveLength(1);
    expect(undoneChunk1!.layers.realms[0].id).toBe('realm_locked');
    expect(undoneChunk1!.layers.settlements).toHaveLength(1);
    expect(undoneChunk1!.layers.routes).toHaveLength(0);

    // Redo restores Chunk 1 cleanly
    const redoneChunk1 = undoManager.redo();
    expect(redoneChunk1).not.toBeNull();
    expect(redoneChunk1!.layers.realms.some((r) => r.name === '霜狼帝国')).toBe(true);
    expect(redoneChunk1!.layers.settlements).toHaveLength(3);
  });
});
