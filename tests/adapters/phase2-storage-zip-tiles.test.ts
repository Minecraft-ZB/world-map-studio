import { describe, expect, it, vi } from 'vitest';
import {
  BLOBS_STORE_NAME,
  DB_VERSION,
  IndexedDbStorageAdapter,
  LEGACY_MAPS_STORE_NAME,
  MemoryBlobStore,
  NODES_STORE_NAME,
  SUMMARIES_STORE_NAME,
  StorageAdapterError,
  computeBlobHash,
  computeVisibleTiles,
  crc32,
  createTileImageCache,
  importWorldMapFile,
  isZipFileBlob,
  makeTileKey,
  packWorldMapZip,
  planTilePyramidLevels,
  unpackWorldMapZip,
  type TileDrawableLike,
} from '../../src/adapters';
import { createAtlasManifest, generateDocument } from '../../src/engine';
import { selectVisibleBackdropTiles } from '../../src/renderer';
import {
  MAX_DOCUMENT_JSON_BYTES,
  serializeDocument,
  validateDocument,
  type ImageTilePyramidMeta,
  type MapDocumentV1,
} from '../../src/schema';

/* -------------------------------------------------------------------------- */
/* Helpers: 26MB Deterministic PNG-Header Blob & Synthetic Malicious PKZIP    */
/* -------------------------------------------------------------------------- */

function buildLargeSimulatedPngBytes(byteLength: number, width = 8192, height = 5120): Uint8Array<ArrayBuffer> {
  const buf = new ArrayBuffer(byteLength);
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);

  // Valid PNG signature + IHDR chunk header for 8192x5120
  const pngSig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < pngSig.length; i += 1) {
    bytes[i] = pngSig[i];
  }
  view.setUint32(8, 13, false); // IHDR length
  bytes[12] = 0x49; // 'I'
  bytes[13] = 0x48; // 'H'
  bytes[14] = 0x44; // 'D'
  bytes[15] = 0x52; // 'R'
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);

  // Fill remaining buffer quickly using 32-bit deterministic words so every MB has unique content
  const words = new Uint32Array(buf, 24, Math.floor((byteLength - 24) / 4));
  let state = 0x9e3779b9;
  for (let i = 0; i < words.length; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    words[i] = state;
  }
  return bytes;
}

function buildSyntheticSingleEntryZip(entryName: string, payloadBytes: Uint8Array): Blob {
  const encoder = new TextEncoder();
  const nameBytes = encoder.encode(entryName);
  const entryCrc = crc32(payloadBytes);
  const size = payloadBytes.byteLength;

  // Local File Header (30 + nameLen)
  const lfh = new Uint8Array(30 + nameBytes.byteLength);
  const lfhView = new DataView(lfh.buffer);
  lfhView.setUint32(0, 0x04034b50, true);
  lfhView.setUint16(4, 20, true);
  lfhView.setUint16(6, 0x0800, true); // UTF-8
  lfhView.setUint16(8, 0, true); // STORE
  lfhView.setUint32(14, entryCrc, true);
  lfhView.setUint32(18, size, true);
  lfhView.setUint32(22, size, true);
  lfhView.setUint16(26, nameBytes.byteLength, true);
  lfh.set(nameBytes, 30);

  const cdOffset = lfh.byteLength + size;

  // Central Directory File Header (46 + nameLen)
  const cdfh = new Uint8Array(46 + nameBytes.byteLength);
  const cdView = new DataView(cdfh.buffer);
  cdView.setUint32(0, 0x02014b50, true);
  cdView.setUint16(4, 20, true);
  cdView.setUint16(6, 20, true);
  cdView.setUint16(8, 0x0800, true);
  cdView.setUint16(10, 0, true);
  cdView.setUint32(16, entryCrc, true);
  cdView.setUint32(20, size, true);
  cdView.setUint32(24, size, true);
  cdView.setUint16(28, nameBytes.byteLength, true);
  cdView.setUint32(42, 0, true);
  cdfh.set(nameBytes, 46);

  // End of Central Directory (22 bytes)
  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, 0x06054b50, true);
  eocdView.setUint16(8, 1, true);
  eocdView.setUint16(10, 1, true);
  eocdView.setUint32(12, cdfh.byteLength, true);
  eocdView.setUint32(16, cdOffset, true);

  return new Blob([lfh, new Uint8Array(payloadBytes), cdfh, eocd], { type: 'application/zip' });
}

/* -------------------------------------------------------------------------- */
/* Minimal Faithful In-Memory IDBFactory Mock (Simulates v1 -> v2 Migration)  */
/* -------------------------------------------------------------------------- */

interface MockStoreData {
  keyPath: string;
  indexes: Set<string>;
  records: Map<string, unknown>;
}

function createMockDomStringList(getNames: () => string[]): DOMStringList {
  return {
    get length() {
      return getNames().length;
    },
    item(index: number) {
      return getNames()[index] ?? null;
    },
    contains(name: string) {
      return getNames().includes(name);
    },
    [Symbol.iterator]() {
      return getNames()[Symbol.iterator]();
    },
  } as unknown as DOMStringList;
}

function createMockIdbFactory(
  initialVersion: number,
  initialStores: Record<string, { keyPath: string; rows: Array<Record<string, unknown>> }>,
) {
  let dbVersion = initialVersion;
  const stores = new Map<string, MockStoreData>();
  for (const [name, cfg] of Object.entries(initialStores)) {
    const records = new Map<string, unknown>();
    for (const row of cfg.rows) {
      records.set(String(row[cfg.keyPath]), row);
    }
    stores.set(name, {
      keyPath: cfg.keyPath,
      indexes: new Set<string>(),
      records,
    });
  }

  let upgradeEvents = 0;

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
      indexNames: createMockDomStringList(() => Array.from(store.indexes)),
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
      openCursor() {
        const entries = Array.from(store.records.entries());
        let idx = 0;
        const req = {
          result: null as IDBCursorWithValue | null,
          error: null as DOMException | null,
          onsuccess: null as ((ev: Event) => void) | null,
          onerror: null as ((ev: Event) => void) | null,
        };
        const emitNext = () => {
          queueMicrotask(() => {
            if (idx >= entries.length) {
              req.result = null;
              req.onsuccess?.({} as Event);
              onOpComplete?.();
              return;
            }
            const [k, v] = entries[idx];
            idx += 1;
            req.result = {
              key: k,
              value: v,
              continue: () => emitNext(),
            } as unknown as IDBCursorWithValue;
            req.onsuccess?.({} as Event);
          });
        };
        emitNext();
        return req as unknown as IDBRequest<IDBCursorWithValue | null>;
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
        return makeObjectStore(name, scheduleComplete);
      },
      abort() {
        aborted = true;
        queueMicrotask(() => {
          tx.onabort?.({} as Event);
        });
      },
    };

    const scheduleComplete = () => {
      if (scheduled || aborted) return;
      scheduled = true;
      setTimeout(() => {
        if (!aborted) {
          tx.oncomplete?.({} as Event);
        }
      }, 0);
    };
    scheduleComplete();

    return tx as unknown as IDBTransaction;
  }

  const db = {
    get version() {
      return dbVersion;
    },
    objectStoreNames: createMockDomStringList(() => Array.from(stores.keys())),
    createObjectStore(name: string, opts?: IDBObjectStoreParameters) {
      const keyPath = typeof opts?.keyPath === 'string' ? opts.keyPath : 'id';
      stores.set(name, {
        keyPath,
        indexes: new Set<string>(),
        records: new Map<string, unknown>(),
      });
      return makeObjectStore(name);
    },
    deleteObjectStore(name: string) {
      stores.delete(name);
    },
    transaction() {
      return makeTransaction();
    },
    close() {},
  } as unknown as IDBDatabase;

  const factory = {
    open(_name: string, requestedVersion?: number) {
      const targetVersion = requestedVersion ?? dbVersion;
      const openReq = {
        result: db,
        transaction: null as IDBTransaction | null,
        error: null as DOMException | null,
        onupgradeneeded: null as ((ev: IDBVersionChangeEvent) => void) | null,
        onsuccess: null as ((ev: Event) => void) | null,
        onerror: null as ((ev: Event) => void) | null,
      };
      setTimeout(() => {
        if (targetVersion > dbVersion) {
          upgradeEvents += 1;
          dbVersion = targetVersion;
          const upgradeTx = makeTransaction();
          openReq.transaction = upgradeTx;
          openReq.onupgradeneeded?.({} as IDBVersionChangeEvent);
          setTimeout(() => {
            openReq.transaction = null;
            openReq.onsuccess?.({} as Event);
          }, 5);
        } else {
          openReq.onsuccess?.({} as Event);
        }
      }, 0);
      return openReq as unknown as IDBOpenDBRequest;
    },
  } as unknown as IDBFactory;

  return {
    factory,
    stores,
    getUpgradeEvents: () => upgradeEvents,
    getVersion: () => dbVersion,
  };
}

/* -------------------------------------------------------------------------- */
/* Phase 2 Suite ①: >25MB .worldmap.zip Round-Trip + IDB v1->v2 + BlobStore  */
/* -------------------------------------------------------------------------- */

describe('Phase 2 ①: >25MB .worldmap.zip Archive Round-Trip, Security & IndexedDB v2', () => {
  it('round-trips a >25MB (26MB) binary asset in .worldmap.zip with zero 20MB error, zero Base64 bloat, and 100% hash parity', async () => {
    const TWENTY_SIX_MB = 26 * 1024 * 1024;
    const rawBytes = buildLargeSimulatedPngBytes(TWENTY_SIX_MB, 8192, 5120);
    const bigBlob = new Blob([rawBytes], { type: 'image/png' });
    expect(bigBlob.size).toBe(TWENTY_SIX_MB);

    const originalHash = await computeBlobHash(bigBlob);
    expect(originalHash).toMatch(/^[a-f0-9]{64}$/);

    // Construct a lightweight MapDocumentV1 referencing the 26MB asset strictly by hash (zero Base64 dataUrl)
    const rootDoc: MapDocumentV1 = generateDocument('zip-26mb-roundtrip', {
      template: 'single-continent',
      cellCount: 900,
      realmCount: 3,
    });
    rootDoc.assets['ast_backdrop_26mb'] = {
      id: 'ast_backdrop_26mb',
      mimeType: 'image/png',
      purpose: 'backdrop',
      hash: originalHash,
      width: 8192,
      height: 5120,
      byteSize: TWENTY_SIX_MB,
    };
    rootDoc.view.themeId = 'tracing-overlay';
    rootDoc.view.backdrop = {
      assetId: 'ast_backdrop_26mb',
      hash: originalHash,
      mimeType: 'image/png',
      width: 8192,
      height: 5120,
      byteSize: TWENTY_SIX_MB,
      opacity: 0.92,
      brightness: 1.0,
    };

    // Light-shell document JSON must pass validation and stay tiny (< 2MB, far below 20MB cap)
    const docCheck = validateDocument(rootDoc);
    expect(docCheck.ok).toBe(true);
    const shellJsonBytes = new TextEncoder().encode(serializeDocument(rootDoc)).byteLength;
    expect(shellJsonBytes).toBeLessThan(2 * 1024 * 1024);
    expect(shellJsonBytes).toBeLessThan(MAX_DOCUMENT_JSON_BYTES);

    const manifest = createAtlasManifest(rootDoc, {
      atlasId: 'atlas_26mb_test',
      title: '26MB 超清底图工程',
      worldKey: 'main',
    });

    // Pack into .worldmap.zip
    const zipBlob = await packWorldMapZip({
      manifest,
      nodes: { [manifest.rootNodeId]: rootDoc },
      assets: new Map([[originalHash, { blob: bigBlob, mimeType: 'image/png' }]]),
    });

    // Verify ZIP magic signature and ZERO Base64 33% bloat (26MB stored binary < 26.5MB total)
    expect(await isZipFileBlob(zipBlob)).toBe(true);
    expect(zipBlob.size).toBeGreaterThan(TWENTY_SIX_MB);
    expect(zipBlob.size).toBeLessThan(TWENTY_SIX_MB + 512 * 1024);

    // Unpack with full CRC-32 verification and verify 100% lossless round-trip
    const unpacked = await unpackWorldMapZip(zipBlob, { verifyAssetCrc: true });
    expect(unpacked.manifest.atlasId).toBe('atlas_26mb_test');
    expect(unpacked.manifest.title).toBe('26MB 超清底图工程');
    expect(unpacked.nodes[manifest.rootNodeId]).toBeDefined();
    expect(unpacked.nodes[manifest.rootNodeId].view.backdrop?.hash).toBe(originalHash);
    expect(unpacked.nodes[manifest.rootNodeId].assets['ast_backdrop_26mb']?.dataUrl).toBeUndefined();

    const restoredBlob = unpacked.assets.get(originalHash);
    expect(restoredBlob).toBeDefined();
    expect(restoredBlob!.size).toBe(TWENTY_SIX_MB);

    // Verify exact SHA-256 hash parity across all 26MB + spot-check start/middle/end bytes
    const restoredHash = await computeBlobHash(restoredBlob!);
    expect(restoredHash).toBe(originalHash);

    const startSlice = new Uint8Array(await restoredBlob!.slice(0, 32).arrayBuffer());
    const midOffset = 13 * 1024 * 1024;
    const midSlice = new Uint8Array(
      await restoredBlob!.slice(midOffset, midOffset + 32).arrayBuffer(),
    );
    const tailSlice = new Uint8Array(
      await restoredBlob!.slice(TWENTY_SIX_MB - 32, TWENTY_SIX_MB).arrayBuffer(),
    );
    expect(Array.from(startSlice)).toEqual(Array.from(rawBytes.subarray(0, 32)));
    expect(Array.from(midSlice)).toEqual(Array.from(rawBytes.subarray(midOffset, midOffset + 32)));
    expect(Array.from(tailSlice)).toEqual(
      Array.from(rawBytes.subarray(TWENTY_SIX_MB - 32, TWENTY_SIX_MB)),
    );

    // Also verify `importWorldMapFile` auto-recognizes the >25MB .worldmap.zip and populates blobStore
    const blobStore = new MemoryBlobStore();
    const zipFileWithName = Object.assign(zipBlob, { name: 'giant-atlas.worldmap.zip' });
    const imported = await importWorldMapFile(zipFileWithName, {
      blobStore,
      verifyAssetCrc: false,
    });
    expect(imported.ok).toBe(true);
    if (imported.ok) {
      expect(imported.format).toBe('worldmap-zip');
      expect(await blobStore.hasBlob(originalHash)).toBe(true);
      const stored = await blobStore.getBlob(originalHash);
      expect(stored?.size).toBe(TWENTY_SIX_MB);
    }
  }, 20000);

  it('rejects path-traversal archive entries (../, absolute paths, drive prefixes) with clear Chinese errors', async () => {
    const payload = new TextEncoder().encode('{"evil":true}');
    const drivePrefixPath = ['C:', 'evil.json'].join(String.fromCharCode(92));
    const maliciousNames = [
      '../manifest.json',
      'assets/../../escape.png',
      '/etc/passwd',
      drivePrefixPath,
    ];

    for (const badPath of maliciousNames) {
      const badZip = buildSyntheticSingleEntryZip(badPath, payload);
      let caught: unknown;
      try {
        await unpackWorldMapZip(badZip);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(StorageAdapterError);
      const errMsg = (caught as Error).message;
      expect(errMsg).toMatch(/非法归档路径|路径穿越|相对路径跳转/);
      expect(errMsg).toMatch(/[\u4e00-\u9fa5]/);
    }
  });

  it('supports MemoryBlobStore CRUD and migrates IndexedDbStorageAdapter v1 -> v2 three-store losslessly', async () => {
    // 1. Standalone MemoryBlobStore CRUD
    const memStore = new MemoryBlobStore();
    const sampleBlob = new Blob([new Uint8Array([1, 2, 3, 4, 5, 6])], { type: 'image/webp' });
    const sampleHash = await computeBlobHash(sampleBlob);

    await memStore.putBlob(sampleHash, sampleBlob, {
      mimeType: 'image/webp',
      purpose: 'backdrop',
      width: 1024,
      height: 512,
      filename: 'backdrop.webp',
    });
    expect(await memStore.hasBlob(sampleHash)).toBe(true);
    expect(memStore.size()).toBe(1);
    expect(await memStore.listBlobHashes()).toEqual([sampleHash]);

    const fetchedBlob = await memStore.getBlob(sampleHash);
    expect(fetchedBlob?.size).toBe(6);
    const meta = await memStore.getBlobMeta(sampleHash);
    expect(meta?.mimeType).toBe('image/webp');
    expect(meta?.purpose).toBe('backdrop');
    expect(meta?.width).toBe(1024);
    expect(meta?.height).toBe(512);

    await memStore.deleteBlob(sampleHash);
    expect(await memStore.hasBlob(sampleHash)).toBe(false);
    expect(memStore.size()).toBe(0);

    // 2. IndexedDbStorageAdapter v1 -> v2 migration with pre-existing legacy `maps` store
    const legacyDocA = generateDocument('legacy-v1-a', { cellCount: 600, realmCount: 2 });
    legacyDocA.meta.id = 'legacy_map_a';
    legacyDocA.meta.title = '旧版遗留大陆 A';
    legacyDocA.meta.updatedAt = '2026-01-10T10:00:00Z';

    const legacyDocB = generateDocument('legacy-v1-b', { cellCount: 600, realmCount: 2 });
    legacyDocB.meta.id = 'legacy_map_b';
    legacyDocB.meta.title = '旧版遗留大陆 B';
    legacyDocB.meta.updatedAt = '2026-01-11T10:00:00Z';

    const mockIdb = createMockIdbFactory(1, {
      [LEGACY_MAPS_STORE_NAME]: {
        keyPath: 'id',
        rows: [
          {
            id: legacyDocA.meta.id,
            document: legacyDocA,
            revision: 'rev_3',
            version: 3,
            updatedAt: legacyDocA.meta.updatedAt,
          },
          {
            id: legacyDocB.meta.id,
            document: legacyDocB,
            revision: 'rev_1',
            version: 1,
            updatedAt: legacyDocB.meta.updatedAt,
          },
        ],
      },
    });

    expect(DB_VERSION).toBe(2);
    const adapter = new IndexedDbStorageAdapter({
      dbName: 'wms-migration-test',
      indexedDb: mockIdb.factory,
      fallbackToMemory: false,
    });

    // Opening DB triggers v1 -> v2 migration: creates summaries/nodes/blobs and drops legacy `maps`
    const listed = await adapter.list();
    expect(mockIdb.getVersion()).toBe(2);
    expect(mockIdb.getUpgradeEvents()).toBe(1);
    expect(mockIdb.stores.has(SUMMARIES_STORE_NAME)).toBe(true);
    expect(mockIdb.stores.has(NODES_STORE_NAME)).toBe(true);
    expect(mockIdb.stores.has(BLOBS_STORE_NAME)).toBe(true);
    expect(mockIdb.stores.has(LEGACY_MAPS_STORE_NAME)).toBe(false);

    expect(listed.items.map((item) => item.id)).toEqual(['legacy_map_b', 'legacy_map_a']);

    const loadedA = await adapter.load('legacy_map_a');
    expect(loadedA.document.meta.title).toBe('旧版遗留大陆 A');
    const loadedB = await adapter.load('legacy_map_b');
    expect(loadedB.document.meta.title).toBe('旧版遗留大陆 B');

    // Verify v2 binary blob pool & atlas persistence on the upgraded DB
    await adapter.putBlob(sampleHash, sampleBlob, {
      mimeType: 'image/webp',
      purpose: 'tile',
      width: 512,
      height: 512,
    });
    expect(await adapter.hasBlob(sampleHash)).toBe(true);
    expect((await adapter.getBlob(sampleHash))?.size).toBe(6);
    expect((await adapter.getBlobMeta(sampleHash))?.purpose).toBe('tile');
    expect(await adapter.listBlobHashes()).toContain(sampleHash);

    const atlasManifest = createAtlasManifest(legacyDocA, {
      atlasId: 'atlas_idb_v2',
      title: 'IDB v2 多节点图谱',
    });
    const saveRes = await adapter.saveAtlas(atlasManifest, {
      [atlasManifest.rootNodeId]: legacyDocA,
    });
    expect(saveRes.atlasId).toBe('atlas_idb_v2');
    expect(saveRes.nodeCount).toBe(1);

    const loadedAtlas = await adapter.loadAtlas('atlas_idb_v2');
    expect(loadedAtlas?.manifest.title).toBe('IDB v2 多节点图谱');
    expect(loadedAtlas?.nodes[atlasManifest.rootNodeId]?.meta.id).toBe('legacy_map_a');

    const atlases = await adapter.listAtlases();
    expect(atlases.some((a) => a.atlasId === 'atlas_idb_v2')).toBe(true);

    await adapter.deleteBlob(sampleHash);
    expect(await adapter.hasBlob(sampleHash)).toBe(false);
    await adapter.deleteAtlas('atlas_idb_v2');
    expect(await adapter.loadAtlas('atlas_idb_v2')).toBeNull();
    await adapter.close();
  });
});

/* -------------------------------------------------------------------------- */
/* Phase 2 Suite ②: 512px Tile Pyramid Planning, Viewport Culling & LRU Close */
/* -------------------------------------------------------------------------- */

describe('Phase 2 ②: 512px Tile Pyramid Planning, Viewport Culling & LRU GPU Disposal', () => {
  it('plans exact pyramid levels for 8192x5120 at 512px tile size', () => {
    const levels = planTilePyramidLevels(8192, 5120, 512);
    expect(levels).toHaveLength(3);
    expect(levels[0]).toEqual({
      level: 0,
      width: 2048,
      height: 1280,
      cols: 4,
      rows: 3,
      scale: 0.25,
    });
    expect(levels[1]).toEqual({
      level: 1,
      width: 4096,
      height: 2560,
      cols: 8,
      rows: 5,
      scale: 0.5,
    });
    expect(levels[2]).toEqual({
      level: 2,
      width: 8192,
      height: 5120,
      cols: 16,
      rows: 10,
      scale: 1,
    });

    // Full pyramid down to 512px base edge should span 5 monotonic levels
    const deepLevels = planTilePyramidLevels(8192, 5120, 512, 512);
    expect(deepLevels).toHaveLength(5);
    expect(deepLevels[0]).toMatchObject({ level: 0, width: 512, height: 320, cols: 1, rows: 1 });
    expect(deepLevels[4]).toMatchObject({ level: 4, width: 8192, height: 5120, cols: 16, rows: 10, scale: 1 });
  });

  it('selects optimal zoom level and culls strictly to viewport-visible tiles in computeVisibleTiles & selectVisibleBackdropTiles', () => {
    const planned = planTilePyramidLevels(8192, 5120, 512);
    const meta: ImageTilePyramidMeta = {
      tileSize: 512,
      maxZoomLevel: planned.length - 1,
      levels: planned.map((lvl) => {
        const tiles: Record<string, string> = {};
        for (let r = 0; r < lvl.rows; r += 1) {
          for (let c = 0; c < lvl.cols; c += 1) {
            tiles[makeTileKey(c, r)] = `hash_l${lvl.level}_${c}_${r}`;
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
    };

    const backdropBounds: [number, number, number, number] = [0, 0, 1600, 1000];

    // 1. Overview zoom (scale = 0.8, dpr = 1 -> desiredMaxEdge = 1280 <= 2048) picks level 0
    const overviewTiles = computeVisibleTiles(meta, backdropBounds, [0, 0, 1600, 1000], 0.8, 1);
    expect(overviewTiles.length).toBe(12); // 4x3 full level 0
    expect(overviewTiles.every((t) => t.level === 0)).toBe(true);

    // 2. Medium zoom (scale = 2.5, dpr = 1 -> desiredMaxEdge = 4000) picks level 1
    const midTiles = computeVisibleTiles(meta, backdropBounds, [400, 250, 900, 560], 2.5, 1);
    expect(midTiles.length).toBeGreaterThan(0);
    expect(midTiles.length).toBeLessThan(8 * 5); // strictly culled vs 40 total level-1 tiles
    expect(midTiles.every((t) => t.level === 1)).toBe(true);

    // 3. High zoom (scale = 6.0, dpr = 1 -> desiredMaxEdge = 9600) picks level 2 (8192x5120, 160 tiles total)
    // Viewport shows only top-left 10% [0, 0, 160, 100] -> must return only tiny local subset (<= 9 tiles with 1-tile prefetch)
    const closeupTiles = computeVisibleTiles(meta, backdropBounds, [0, 0, 160, 100], 6.0, 1);
    expect(closeupTiles.length).toBeGreaterThan(0);
    expect(closeupTiles.length).toBeLessThanOrEqual(9);
    expect(closeupTiles.every((t) => t.level === 2)).toBe(true);
    for (const tile of closeupTiles) {
      expect(tile.worldBounds[0]).toBeGreaterThanOrEqual(0);
      expect(tile.worldBounds[1]).toBeGreaterThanOrEqual(0);
      expect(tile.worldBounds[2]).toBeLessThanOrEqual(1600);
      expect(tile.worldBounds[3]).toBeLessThanOrEqual(1000);
      expect(tile.worldBounds[2]).toBeGreaterThan(tile.worldBounds[0]);
      expect(tile.worldBounds[3]).toBeGreaterThan(tile.worldBounds[1]);
    }

    // Center-first ordering check: first tile center must be closest to viewport center (80, 50)
    const first = closeupTiles[0];
    const last = closeupTiles[closeupTiles.length - 1];
    const distToCenter = (b: [number, number, number, number]) =>
      Math.hypot((b[0] + b[2]) / 2 - 80, (b[1] + b[3]) / 2 - 50);
    expect(distToCenter(first.worldBounds)).toBeLessThanOrEqual(distToCenter(last.worldBounds));

    // 4. Completely off-screen viewport returns empty array
    expect(computeVisibleTiles(meta, backdropBounds, [2200, 1800, 2600, 2100], 4.0, 1)).toEqual([]);

    // 5. Renderer's `selectVisibleBackdropTiles` aligns on zoom level & strict frustum culling
    const rendererTiles = selectVisibleBackdropTiles(
      meta,
      backdropBounds,
      [0, 0, 160, 100],
      6.0,
      1,
      0,
    );
    expect(rendererTiles.length).toBeGreaterThan(0);
    expect(rendererTiles.length).toBeLessThanOrEqual(4); // exact 2x1 or 2x2 without prefetch
    expect(rendererTiles.every((t) => t.level === 2)).toBe(true);
  });

  it('invokes bitmap.close() automatically on LRU eviction, replacement, delete, and clear', async () => {
    const cache = createTileImageCache(3);
    const makeBitmap = (): { bitmap: TileDrawableLike; closeSpy: ReturnType<typeof vi.fn> } => {
      const closeSpy = vi.fn();
      return { bitmap: { width: 512, height: 512, close: closeSpy }, closeSpy };
    };

    const b0 = makeBitmap();
    const b1 = makeBitmap();
    const b2 = makeBitmap();
    const b3 = makeBitmap();
    const b2Replacement = makeBitmap();

    cache.set('0_0_0', b0.bitmap);
    cache.set('0_1_0', b1.bitmap);
    cache.set('0_2_0', b2.bitmap);
    expect(cache.size()).toBe(3);

    // Promote '0_0_0' so '0_1_0' becomes the least recently used entry
    expect(cache.get('0_0_0')).toBe(b0.bitmap);

    // Adding 4th entry evicts '0_1_0' and must call close() on b1 exactly once
    cache.set('0_3_0', b3.bitmap);
    expect(cache.size()).toBe(3);
    expect(cache.has('0_1_0')).toBe(false);
    expect(b1.closeSpy).toHaveBeenCalledTimes(1);
    expect(b0.closeSpy).not.toHaveBeenCalled();
    expect(b2.closeSpy).not.toHaveBeenCalled();
    expect(b3.closeSpy).not.toHaveBeenCalled();

    // Replacing existing key closes the displaced drawable
    cache.set('0_2_0', b2Replacement.bitmap);
    expect(b2.closeSpy).toHaveBeenCalledTimes(1);
    expect(b2Replacement.closeSpy).not.toHaveBeenCalled();

    // Explicit delete closes removed entry
    expect(cache.delete('0_0_0')).toBe(true);
    expect(b0.closeSpy).toHaveBeenCalledTimes(1);

    // getOrLoad caches new tile and clear() disposes all remaining bitmaps
    const b4 = makeBitmap();
    const loaded = await cache.getOrLoad('1_0_0', async () => b4.bitmap);
    expect(loaded).toBe(b4.bitmap);
    expect(cache.size()).toBe(3);

    cache.clear();
    expect(cache.size()).toBe(0);
    expect(b3.closeSpy).toHaveBeenCalledTimes(1);
    expect(b2Replacement.closeSpy).toHaveBeenCalledTimes(1);
    expect(b4.closeSpy).toHaveBeenCalledTimes(1);
  });
});
