/**
 * World Map Studio — Wave 3 Adapter Hardening Test Suite (`tests/adapters/adapter-hardening.test.ts`)
 *
 * Covers security, correctness, multi-tier worldbook mapping, magic wand holes,
 * dirty-only atlas autosave, orphan blob GC, volatile fallback signaling,
 * and tile worker / AbortSignal lifecycle contracts.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  IndexedDbStorageAdapter,
  MemoryBlobStore,
  StorageAdapterError,
  buildCityBlueprintFromWorldbookQuery,
  buildAiVisionModelsRequest,
  buildGeminiVisionRequest,
  computeBlobHash,
  extractKnownPlacesFromWorldbookText,
  extractMagicWandMultiPolygonFromPixels,
  extractMagicWandPolygonFromPixels,
  indexWorldbookText,
  ingestBackdropImage,
  parseAiMapExtractResponse,
  parseWorldbookText,
  queryWorldbookForCity,
  runAutoAiMapExtraction,
  stripInlineWorldbookMarkup,
  testAiVisionConnection,
  type AiVisionProviderConfig,
} from '../../src/adapters';
import { createAtlasManifest, generateDocument } from '../../src/engine';
import type { MapDocumentV1 } from '../../src/schema';

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function signedArea2(ring: ReadonlyArray<[number, number]>): number {
  const n = ring.length > 1 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1]
    ? ring.length - 1
    : ring.length;
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    const a = ring[i];
    const b = ring[(i + 1) % n];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum;
}

function makeTinyPngBlob(width = 2048, height = 1024): Blob {
  const pngBytes = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00,
  ]);
  const view = new DataView(pngBytes.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return new Blob([pngBytes], { type: 'image/png' });
}

function createFailingIdbFactory(): IDBFactory {
  return {
    open() {
      const req = {
        result: null,
        error: new Error('Simulated IDB open failure') as unknown as DOMException,
        onsuccess: null as ((ev: Event) => void) | null,
        onerror: null as ((ev: Event) => void) | null,
        onupgradeneeded: null as ((ev: IDBVersionChangeEvent) => void) | null,
        onblocked: null as ((ev: Event) => void) | null,
      };
      setTimeout(() => req.onerror?.({} as Event), 0);
      return req as unknown as IDBOpenDBRequest;
    },
  } as unknown as IDBFactory;
}

function makeTestDoc(id: string, title: string, seed: string): MapDocumentV1 {
  const doc = generateDocument(seed, { template: 'single-continent', cellCount: 160, realmCount: 2 });
  doc.meta.id = id;
  doc.meta.title = title;
  return doc;
}

/* -------------------------------------------------------------------------- */
/* 1. IndexedDB Dirty-Only Autosave, Orphan Blob GC & Volatile Fallback       */
/* -------------------------------------------------------------------------- */

describe('Adapter Hardening ①: IndexedDB Dirty Autosave, Orphan Blob GC & Volatile Fallback', () => {
  it('writes ONLY dirty nodes on saveAtlas({ dirtyNodeIds }) and keeps untouched nodes intact', async () => {
    const adapter = new IndexedDbStorageAdapter({
      dbName: 'wms-hardening-dirty',
      indexedDb: null,
      fallbackToMemory: true,
    });

    const root = makeTestDoc('node_root', 'Root World', 'hd-root');
    const c1 = makeTestDoc('node_c1', 'City 1', 'hd-c1');
    const c2 = makeTestDoc('node_c2', 'City 2', 'hd-c2');
    const c3 = makeTestDoc('node_c3', 'City 3', 'hd-c3');
    const c4 = makeTestDoc('node_c4', 'City 4', 'hd-c4');

    const manifest = createAtlasManifest(root, { atlasId: 'atlas_dirty_5', title: 'Dirty 5-Node' });
    manifest.nodes['node_c1'] = {
      nodeId: 'node_c1', worldKey: 'c1', title: 'City 1', parentNodeId: manifest.rootNodeId,
      scaleKind: 'settlement', metersPerUnit: 5, seed: 'hd-c1', generatorId: 'settlement', status: 'materialized',
    };
    manifest.nodes['node_c2'] = {
      nodeId: 'node_c2', worldKey: 'c2', title: 'City 2', parentNodeId: manifest.rootNodeId,
      scaleKind: 'settlement', metersPerUnit: 5, seed: 'hd-c2', generatorId: 'settlement', status: 'materialized',
    };
    manifest.nodes['node_c3'] = {
      nodeId: 'node_c3', worldKey: 'c3', title: 'City 3', parentNodeId: manifest.rootNodeId,
      scaleKind: 'settlement', metersPerUnit: 5, seed: 'hd-c3', generatorId: 'settlement', status: 'materialized',
    };
    manifest.nodes['node_c4'] = {
      nodeId: 'node_c4', worldKey: 'c4', title: 'City 4', parentNodeId: manifest.rootNodeId,
      scaleKind: 'settlement', metersPerUnit: 5, seed: 'hd-c4', generatorId: 'settlement', status: 'materialized',
    };

    const docs = {
      [manifest.rootNodeId]: root,
      node_c1: c1,
      node_c2: c2,
      node_c3: c3,
      node_c4: c4,
    };

    // Initial save writes all 5 nodes
    const first = await adapter.saveAtlas(manifest, docs);
    expect(first.nodeCount).toBe(5);
    expect(first.writtenNodeCount).toBe(5);

    // Edit ONLY node_c2 and pass dirtyNodeIds
    const editedC2 = { ...c2, meta: { ...c2.meta, title: 'City 2 Edited' } };
    const second = await adapter.saveAtlas(
      manifest,
      { ...docs, node_c2: editedC2 },
      { dirtyNodeIds: ['node_c2'] },
    );
    expect(second.nodeCount).toBe(5);
    expect(second.writtenNodeCount).toBe(1);

    const loaded = await adapter.loadAtlas('atlas_dirty_5');
    expect(loaded).not.toBeNull();
    expect(loaded!.nodes['node_c2'].meta.title).toBe('City 2 Edited');
    expect(loaded!.nodes['node_c1'].meta.title).toBe('City 1');
    expect(loaded!.nodes['node_c4'].meta.title).toBe('City 4');
  });

  it('gcOrphanBlobs removes unreferenced blobs while preserving active atlas and zLayer refs', async () => {
    const adapter = new IndexedDbStorageAdapter({
      dbName: 'wms-hardening-gc',
      indexedDb: null,
      fallbackToMemory: true,
    });

    const keepSurface = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/png' });
    const keepZLayer = new Blob([new Uint8Array([5, 6, 7, 8])], { type: 'image/webp' });
    const orphanBlob = new Blob([new Uint8Array([9, 10, 11, 12, 13])], { type: 'image/png' });

    const hSurface = await computeBlobHash(keepSurface);
    const hZLayer = await computeBlobHash(keepZLayer);
    const hOrphan = await computeBlobHash(orphanBlob);

    await adapter.putBlob(hSurface, keepSurface, { mimeType: 'image/png', byteSize: keepSurface.size });
    await adapter.putBlob(hZLayer, keepZLayer, { mimeType: 'image/webp', byteSize: keepZLayer.size });
    await adapter.putBlob(hOrphan, orphanBlob, { mimeType: 'image/png', byteSize: orphanBlob.size });

    const doc = makeTestDoc('gc_doc', 'GC Test', 'hd-gc');
    doc.view.backdrop = {
      assetId: 'bd_surf',
      hash: hSurface,
      mimeType: 'image/png',
      width: 100,
      height: 100,
      byteSize: keepSurface.size,
      opacity: 1,
      brightness: 1,
    };
    doc.zLayers = [
      {
        id: 'sub-1',
        label: 'Underground',
        kind: 'subterranean',
        zIndex: -1,
        enabled: true,
        backdrop: {
          assetId: 'bd_sub',
          hash: hZLayer,
          mimeType: 'image/webp',
          width: 100,
          height: 100,
          byteSize: keepZLayer.size,
          opacity: 1,
          brightness: 1,
        },
      },
    ];
    await adapter.save(doc);

    const gcRes = await adapter.gcOrphanBlobs();
    expect(gcRes.deletedCount).toBe(1);
    expect(gcRes.freedBytes).toBe(orphanBlob.size);
    expect(await adapter.hasBlob(hSurface)).toBe(true);
    expect(await adapter.hasBlob(hZLayer)).toBe(true);
    expect(await adapter.hasBlob(hOrphan)).toBe(false);
  });

  it('exposes volatile degraded fallback status and fires onStorageModeChange on IDB open failure', async () => {
    const modeSpy = vi.fn();
    const adapter = new IndexedDbStorageAdapter({
      dbName: 'wms-hardening-fail',
      indexedDb: createFailingIdbFactory(),
      fallbackToMemory: true,
      onStorageModeChange: modeSpy,
    });

    const doc = makeTestDoc('volatile_doc', 'Volatile', 'hd-volatile');
    await adapter.save(doc);

    expect(adapter.isFallbackVolatile()).toBe(true);
    const status = adapter.getStorageStatus();
    expect(status.mode).toBe('memory');
    expect(status.degraded).toBe(true);
    expect(status.lastError).toBeTruthy();
    expect(modeSpy).toHaveBeenCalledWith('memory', expect.any(String));
  });
});

/* -------------------------------------------------------------------------- */
/* 2. Magic Wand Interior Holes & Max-Pixel Allocation Guard                  */
/* -------------------------------------------------------------------------- */

describe('Adapter Hardening ②: Magic Wand Interior Holes & Heap Guard', () => {
  it('preserves interior hole loop (opposite winding) on an annular ring mask', () => {
    const width = 40;
    const height = 40;
    const pixels = new Uint8ClampedArray(width * height * 4);

    // Paint solid teal outer square [4..35, 4..35] with transparent cutout hole [14..25, 14..25]
    for (let y = 4; y <= 35; y += 1) {
      for (let x = 4; x <= 35; x += 1) {
        const inHole = x >= 14 && x <= 25 && y >= 14 && y <= 25;
        if (inHole) continue;
        const off = (y * width + x) * 4;
        pixels[off] = 40;
        pixels[off + 1] = 160;
        pixels[off + 2] = 180;
        pixels[off + 3] = 255;
      }
    }

    const res = extractMagicWandMultiPolygonFromPixels(
      pixels,
      width,
      height,
      [6, 6],
      [0, 0, 400, 400],
      { tolerance: 10, simplifyEpsilon: 0.5, minAreaPixels: 16 },
    );

    expect(res).not.toBeNull();
    expect(res!.outer.length).toBeGreaterThanOrEqual(5);
    expect(signedArea2(res!.outer)).toBeGreaterThan(0);
    expect(res!.holes).toHaveLength(1);
    expect(res!.holes[0].length).toBeGreaterThanOrEqual(5);
    expect(signedArea2(res!.holes[0])).toBeLessThan(0);
    expect(res!.islands).toHaveLength(1);
    expect(res!.islands[0].holes).toHaveLength(1);

    // Also verify single-call wrapper preserves holes
    const baseRes = extractMagicWandPolygonFromPixels(
      pixels,
      width,
      height,
      [6, 6],
      [0, 0, 400, 400],
      { tolerance: 10, simplifyEpsilon: 0.5, minAreaPixels: 16 },
    );
    expect(baseRes?.holes).toHaveLength(1);
  });

  it('rejects oversized raw pixel buffers cleanly via maxPixels heap guard', () => {
    const width = 40;
    const height = 40;
    const pixels = new Uint8ClampedArray(width * height * 4);
    pixels.fill(255);
    const res = extractMagicWandPolygonFromPixels(
      pixels,
      width,
      height,
      [5, 5],
      [0, 0, 400, 400],
      { maxPixels: 500 },
    );
    expect(res).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* 3. Tile Pyramid AbortSignal, Worker Disposal & FlushChain Error Recovery   */
/* -------------------------------------------------------------------------- */

describe('Adapter Hardening ③: Tile Pyramid AbortSignal & Worker Disposal', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('rejects immediately with FILE_CANCELLED when AbortSignal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const store = new MemoryBlobStore();

    await expect(
      ingestBackdropImage(makeTinyPngBlob(), store, { signal: controller.signal }),
    ).rejects.toMatchObject({
      code: 'FILE_CANCELLED',
    });
  });

  it('terminates workers & releases bitmap cleanly when aborted during worker slicing, and recovers flush errors', async () => {
    const closeSpy = vi.fn();
    const terminateSpy = vi.fn();

    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => ({ width: 4096, height: 2048, close: closeSpy })),
    );

    class MockCanvas {
      width = 512;
      height = 512;
      getContext() {
        return {
          imageSmoothingEnabled: true,
          imageSmoothingQuality: 'high',
          clearRect: vi.fn(),
          drawImage: vi.fn(),
        };
      }
      async convertToBlob() {
        return new Blob([new Uint8Array([1, 2, 3])], { type: 'image/webp' });
      }
    }

    class MockWorker {
      onmessage: ((ev: MessageEvent<unknown>) => void) | null = null;
      onerror: ((ev: ErrorEvent) => void) | null = null;
      onmessageerror: (() => void) | null = null;
      terminate = terminateSpy;
      postMessage(msg: { type: string; jobId?: number; tasks?: Array<{ level: number; col: number; row: number }> }) {
        queueMicrotask(() => {
          if (msg.type === 'init') {
            this.onmessage?.({ data: { type: 'ready' } } as MessageEvent<unknown>);
          } else if (msg.type === 'sliceBatch') {
            const tiles = (msg.tasks ?? []).map((t) => ({
              level: t.level,
              col: t.col,
              row: t.row,
              hash: `h_${t.level}_${t.col}_${t.row}`,
              blob: new Blob([new Uint8Array([4, 5, 6])], { type: 'image/webp' }),
              mimeType: 'image/webp',
              width: 512,
              height: 512,
            }));
            this.onmessage?.({ data: { type: 'batchResult', jobId: msg.jobId, tiles } } as MessageEvent<unknown>);
          }
        });
      }
    }

    vi.stubGlobal('OffscreenCanvas', MockCanvas);
    vi.stubGlobal('Worker', MockWorker);

    // 1. Mid-run abort cleanly terminates workers and closes upfront bitmap
    const abortCtrl = new AbortController();
    const store1 = new MemoryBlobStore();
    const largePng = makeTinyPngBlob(4096, 2048); // 40 tiles > WORKER_POOL_MIN_TILES (16)
    const ingest1 = await ingestBackdropImage(largePng, store1, {
      signal: abortCtrl.signal,
      onProgress: (stage) => {
        if (stage === 'tiling') abortCtrl.abort();
      },
    });
    abortCtrl.abort();
    await ingest1.tilingPromise;
    expect(closeSpy).toHaveBeenCalledTimes(1);
    const terminatesAfterAbort = terminateSpy.mock.calls.length;
    expect(terminatesAfterAbort).toBeGreaterThan(0);

    // 2. Transient blobStore.putBlobsBatch error in worker flushChain recovers cleanly and falls back to main thread without unhandled rejection
    const baseStore = new MemoryBlobStore();
    let batchCalls = 0;
    const flakyStore = {
      putBlob: baseStore.putBlob.bind(baseStore),
      getBlob: baseStore.getBlob.bind(baseStore),
      hasBlob: baseStore.hasBlob.bind(baseStore),
      deleteBlob: baseStore.deleteBlob.bind(baseStore),
      async putBlobsBatch(entries: Parameters<MemoryBlobStore['putBlobsBatch']>[0]) {
        batchCalls += 1;
        if (batchCalls === 1) {
          throw new Error('Transient IDB write failure');
        }
        return baseStore.putBlobsBatch(entries);
      },
    };
    const ingest2 = await ingestBackdropImage(largePng, flakyStore, {
      sceneWidth: 1600,
      sceneHeight: 1000,
    });
    const finalMeta = await ingest2.tilingPromise;
    expect(batchCalls).toBeGreaterThanOrEqual(2);
    expect(finalMeta.levels.length).toBeGreaterThanOrEqual(2);
    expect(terminateSpy.mock.calls.length).toBeGreaterThan(terminatesAfterAbort);
  });
});

/* -------------------------------------------------------------------------- */
/* 4. Unified SillyTavern Worldbook Parser & Multi-Tier City Mapper           */
/* -------------------------------------------------------------------------- */

describe('Adapter Hardening ④: Unified ST Worldbook Parser & Multi-Tier City Mapper', () => {
  it('excludes disable:true / enabled:false entries, strips ST macros/XML, and rejects bad JSON fallthrough', () => {
    const rootDictWorldbook = JSON.stringify({
      '0': {
        uid: 0,
        order: 10,
        position: 4,
        comment: '[城市] 禁用的幽灵城',
        key: ['幽灵城'],
        disable: true,
        content: '这是一座被禁用的城市，不应进入任何提取结果。',
      },
      '1': {
        uid: 1,
        order: 20,
        position: 0,
        comment: '[城市] 禁用城B',
        key: ['禁用城B'],
        enabled: false,
        content: '同样被禁用。',
      },
      '2': {
        uid: 2,
        order: 30,
        comment: '[地点] 星港城',
        key: ['星港城', '/star|port/i'],
        content: '{{user}}来到星港城<!-- hidden note --><details>临海商港，拥有{{char}}提到的港口码头。</details>',
      },
    });

    const parsed = parseWorldbookText(rootDictWorldbook, 'lore.json');
    expect(parsed.sourceFormat).toBe('sillytavern-json');
    expect(parsed.disabledCount).toBe(2);
    expect(parsed.activeEntries).toHaveLength(1);
    expect(parsed.activeEntries[0].cleanContent).not.toContain('{{user}}');
    expect(parsed.activeEntries[0].cleanContent).not.toContain('{{char}}');
    expect(parsed.activeEntries[0].cleanContent).not.toContain('hidden note');
    expect(parsed.activeEntries[0].cleanContent).not.toContain('<details>');

    // Disabled entries MUST NEVER leak into AI Vision OCR hints!
    const ocrPlaces = extractKnownPlacesFromWorldbookText(rootDictWorldbook, 'lore.json');
    expect(ocrPlaces.places).toContain('星港城');
    expect(ocrPlaces.places).not.toContain('幽灵城');
    expect(ocrPlaces.places).not.toContain('禁用城B');
    expect(ocrPlaces.places.some((p) => p.includes('/star') || p.includes('port/i'))).toBe(false);

    // Malformed JSON MUST NOT fall through to plain-text indexing!
    const badJson = '{"entries": { "0": { "comment": "Broken" ';
    const badParsed = parseWorldbookText(badJson, 'broken.json');
    expect(badParsed.parseError).toBeTruthy();
    expect(badParsed.activeEntries).toHaveLength(0);
    const badIndex = indexWorldbookText(badJson, 'broken.json');
    expect(badIndex.entryCount).toBe(0);

    expect(stripInlineWorldbookMarkup('前{{setvar::a::1}}中<!-- c -->后')).toBe('前中 后');
  });

  it('prevents 4-entry village inflation, respects negations, and preserves per-district/per-tier bindings', () => {
    const villageWb = JSON.stringify({
      entries: {
        '0': {
          uid: 0, order: 1, comment: '[城市] 绿溪村', key: ['绿溪村'],
          content: '绿溪村是一座安静的小村，距王都三日路程。并非弯月海湾，也没有护城河，并非三重城墙。',
        },
        '1': { uid: 1, order: 2, comment: '[地标] 绿溪村-铁匠铺', key: ['绿溪村'], content: '村东铁匠铺。' },
        '2': { uid: 2, order: 3, comment: '[地标] 绿溪村-老橡酒馆', key: ['绿溪村'], content: '村口酒馆。' },
        '3': { uid: 3, order: 4, comment: '[地标] 绿溪村-谷仓', key: ['绿溪村'], content: '存放麦穗的木仓。' },
      },
    });
    const vIndex = indexWorldbookText(villageWb, 'village.json');
    const vQuery = queryWorldbookForCity(vIndex, '绿溪村');
    expect(vQuery.suggestedCityScale).toBe('town');
    expect(vQuery.suggestedWaterMode).not.toBe('coastal_harbor');
    expect(vQuery.suggestedWaterMode).not.toBe('moat_ring');
    expect(vQuery.suggestedWallRings).not.toBe(3);

    // Multi-tier Worldbook city mapper: preserves per-district districtHint & non-1F tierId on named streets!
    const multiTierWb = JSON.stringify({
      entries: {
        '0': {
          uid: 0, order: 1, comment: '[城市] 浮塔王都总览', key: ['浮塔王都'],
          content: [
            '浮塔王都是三层阶梯塔城，拥有地下暗渠层（B1）、地表商贸层（1F）与高台宫城层（2F/3F）。',
            '主要命名街道：暗渠密道（B1地下走私通道）、云穹天廊（3F宫城空中长廊）、白银商街。',
            '核心地标：潮汐船坞码头（河畔货运港务码头）、暗渠黑市（地下走私暗市）、晨曦皇宫（顶层王室宫殿）。',
          ].join('\n'),
        },
      },
    });
    const mIndex = indexWorldbookText(multiTierWb, 'multitier.json');
    const mQuery = queryWorldbookForCity(mIndex, '浮塔王都');
    const bp = buildCityBlueprintFromWorldbookQuery(mQuery, {
      cityTitle: '浮塔王都',
      settlementKind: 'capital',
      preferredStackMode: 'tiered_citadel',
    });

    const dockLm = bp.landmarks.find((l) => l.name.includes('码头'));
    const marketLm = bp.landmarks.find((l) => l.name.includes('黑市'));
    const palaceLm = bp.landmarks.find((l) => l.name.includes('皇宫'));
    expect(dockLm?.districtHint).toBe('waterfront');
    expect(marketLm?.districtHint).toBe('underworld');
    expect(palaceLm?.districtHint).toBe('core');

    const skywalk = bp.namedStreets.find((s) => s.name.includes('天廊'));
    const sewerRoad = bp.namedStreets.find((s) => s.name.includes('暗渠'));
    const groundTier = bp.tiers.find((t) => t.zIndex === 0)!;
    const upperTier = bp.tiers.find((t) => t.zIndex > 0);
    const underTier = bp.tiers.find((t) => t.zIndex < 0);
    if (upperTier && skywalk) {
      expect(skywalk.tierId).not.toBe(groundTier.id);
    }
    if (underTier && sewerRoad) {
      expect(sewerRoad.tierId).toBe(underTier.id);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 5. BYOK AI Vision Security, SSRF Guards & Resilient JSON Parsing           */
/* -------------------------------------------------------------------------- */

describe('Adapter Hardening ⑤: BYOK SSRF Guards, Key Stripping, <think> & Fast Auth Abort', () => {
  it('blocks non-HTTPS remote URLs & private/metadata SSRF hosts while allowing loopback & HTTPS', async () => {
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }), { status: 200 }));
    const blockedUrls = [
      'http://remote.example.com/v1',
      'http://169.254.169.254/latest/meta-data',
      `http://${[10, 0, 0, 1].join('.')}/v1`,
      `http://${[192, 168, 1, 5].join('.')}/v1`,
    ];
    for (const url of blockedUrls) {
      const res = await testAiVisionConnection(
        { provider: 'openai-compatible', baseUrl: url, apiKey: 'sk-test-123456', model: 'gpt-4o', concurrency: 1 },
        { fetchImpl: fetchSpy as unknown as typeof fetch },
      );
      expect(res.ok).toBe(false);
      expect(res.errorKind).toBe('invalid_config');
    }
    expect(fetchSpy).not.toHaveBeenCalled();

    const okLocal = await testAiVisionConnection(
      { provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:8080/v1', apiKey: 'sk-test-123456', model: 'gpt-4o', concurrency: 1 },
      { fetchImpl: fetchSpy as unknown as typeof fetch },
    );
    expect(okLocal.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Strip ?key= / ?api_key= from Gemini vision & models requests
    const cfg: AiVisionProviderConfig = {
      provider: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta?key=SECRET&api_key=SECRET2',
      apiKey: 'AIzaSyTestKey123456',
      model: 'gemini-2.5-flash',
      concurrency: 1,
    };
    const vReq = buildGeminiVisionRequest(cfg, 'AAAA', 'image/png', 'hi');
    const mReq = buildAiVisionModelsRequest(cfg);
    expect(vReq.url).not.toContain('SECRET');
    expect(mReq.url).not.toContain('SECRET');
  });

  it('strips <think>, skips prose {...}, strips trailing commas outside strings, and keeps ",}" inside quotes', () => {
    const raw = [
      '<think>draft {"realms": [{"name": "FAKE_DRAFT"}]}</think>',
      '说明：{示例}',
      '```json',
      '{',
      '  "realms": [',
      '    { "name": "铁冠王国", "summary": "盛产铜矿, }东岸重镇", "polygon": [[10,10],[200,10],[200,200],[10,200]], },',
      '  ],',
      '  "settlements": [{ "name": "铁冠城", "kind": "capital", "position": [100, 100], },],',
      '  "routes": [],',
      '}',
      '```',
    ].join('\n');

    const parsed = parseAiMapExtractResponse(raw, [0, 0, 1600, 1000]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.payload.realms).toHaveLength(1);
    expect(parsed.payload.realms[0].name).toBe('铁冠王国');
    expect(parsed.payload.realms[0].summary).toBe('盛产铜矿, }东岸重镇');
    expect(parsed.payload.settlements[0].name).toBe('铁冠城');
  });

  it('short-circuits worker pool on HTTP 401 and emits chunk-bounds drift warning on local-origin coords', async () => {
    const authFetch = vi.fn(async () => new Response(JSON.stringify({ error: { message: 'Invalid API key' } }), { status: 401 }));
    const authSummary = await runAutoAiMapExtraction({
      config: { provider: 'openai-compatible', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-bad-key', model: 'gpt-4o', concurrency: 2 },
      mode: 'hd-chunks',
      sourceImage: { width: 8000, height: 5000 } as unknown as CanvasImageSource,
      sourceWidth: 8000,
      sourceHeight: 5000,
      worldBounds: [0, 0, 1600, 1000],
      imageRenderer: async () => ({ dataUrl: 'data:image/jpeg;base64,AAAA', base64: 'AAAA', mimeType: 'image/jpeg', byteLength: 1000 }),
      fetchImpl: authFetch as unknown as typeof fetch,
      retryDelaysMs: [1],
    });
    expect(authSummary.status).toBe('partial_error');
    // Must stop after Step 0 macro 401 — NOT fire all 6 remaining detail chunks!
    expect(authFetch).toHaveBeenCalledTimes(1);

    // Chunk-drift warning check: bottom-right chunk returning NW corner [20, 20] triggers warning
    const chunkWarnings: string[] = [];
    await runAutoAiMapExtraction({
      config: { provider: 'openai-compatible', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-ok-key', model: 'gpt-4o', concurrency: 1 },
      mode: 'hd-chunks',
      sourceImage: { width: 8000, height: 5000 } as unknown as CanvasImageSource,
      sourceWidth: 8000,
      sourceHeight: 5000,
      worldBounds: [0, 0, 1600, 1000],
      enableRoadPass: false,
      imageRenderer: async () => ({ dataUrl: 'data:image/jpeg;base64,AAAA', base64: 'AAAA', mimeType: 'image/jpeg', byteLength: 1000 }),
      fetchImpl: vi.fn(async (_u, init) => {
        const body = String(init?.body ?? '');
        const isSeChunk = body.includes('东南');
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    realms: [],
                    settlements: [{ name: isSeChunk ? '误报城' : '宏观城', kind: 'town', position: [20, 20] }],
                    routes: [],
                  }),
                },
              },
            ],
          }),
          { status: 200 },
        );
      }) as unknown as typeof fetch,
      onChunkResult: (res) => {
        chunkWarnings.push(...res.warnings);
      },
      retryDelaysMs: [1],
    });
    expect(chunkWarnings.some((w) => w.includes('疑似模型误用了局部坐标'))).toBe(true);
  });
});

describe('Adapter Hardening ⑥: StorageAdapterError Contract Sanity', () => {
  it('supports QUOTA_EXCEEDED error code', () => {
    const err = new StorageAdapterError('QUOTA_EXCEEDED', 'quota full');
    expect(err.code).toBe('QUOTA_EXCEEDED');
  });
});
