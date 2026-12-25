/**
 * World Map Studio — IndexedDB v2 Three-Store Storage Engine & Binary Asset Pool
 *
 * Pure TypeScript, zero React dependencies.
 *
 * Storage layout (DB_VERSION = 2):
 *  - `summaries`: KB-level `MapSummary` records only. `list()` reads exclusively from
 *    this store so opening the draft list never pulls full documents or binary blobs
 *    into RAM.
 *  - `nodes`: Lightweight `MapDocumentV1` shells (no large inline Base64) and optional
 *    `AtlasManifest` records with their materialized child node shells.
 *  - `blobs`: Native binary `Blob` asset pool keyed by content SHA-256 `hash`
 *    (original high-res backdrops, <=2048px overviews, and 512x512 pyramid tiles).
 *
 * Losslessly migrates legacy v1 `maps` records inside `onupgradeneeded` and
 * gracefully degrades to an in-memory engine (including binary blob & atlas APIs)
 * in headless Node/test environments.
 */

import {
  validateAtlasManifest,
  validateDocument,
  type AssetPurpose,
  type AtlasManifest,
  type MapDocumentV1,
  type MapSummary,
  type StorageAdapter,
  type StorageCapabilities,
} from '../schema';
import {
  StorageAdapterError,
  buildMapSummary,
  cloneDocument,
  filterAndPaginateSummaries,
} from './errors';
import { MemoryStorageAdapter } from './memoryStorage';

export const DEFAULT_DB_NAME = 'world-map-studio';
export const LEGACY_MAPS_STORE_NAME = 'maps';
export const SUMMARIES_STORE_NAME = 'summaries';
export const NODES_STORE_NAME = 'nodes';
export const BLOBS_STORE_NAME = 'blobs';
export const DB_VERSION = 2;

export interface IndexedDbStorageOptions {
  dbName?: string;
  /** Legacy v1 store name to migrate from when upgrading from v1 -> v2 (default `'maps'`). */
  storeName?: string;
  /** When true (default), gracefully degrades to in-memory storage if IndexedDB is unavailable. */
  fallbackToMemory?: boolean;
  /** Injectable IDBFactory for custom runtimes or tests. */
  indexedDb?: IDBFactory | null;
}

export interface BlobAssetMeta {
  mimeType?: string;
  purpose?: AssetPurpose;
  width?: number;
  height?: number;
  filename?: string;
  byteSize?: number;
}

export interface StoredBlobEntry {
  hash: string;
  blob: Blob;
  mimeType: string;
  byteSize: number;
  purpose?: AssetPurpose;
  width?: number;
  height?: number;
  filename?: string;
  createdAt: string;
  updatedAt: string;
}

export type StoredBlobMeta = Omit<StoredBlobEntry, 'blob'>;

export interface BinaryBlobBatchEntry {
  hash: string;
  blob: Blob;
  meta?: BlobAssetMeta;
}

export interface BinaryBlobStore {
  putBlob(hash: string, blob: Blob, meta?: BlobAssetMeta): Promise<void>;
  putBlobsBatch(entries: readonly BinaryBlobBatchEntry[]): Promise<void>;
  getBlob(hash: string): Promise<Blob | null>;
  hasBlob(hash: string): Promise<boolean>;
  deleteBlob(hash: string): Promise<void>;
  getBlobMeta?(hash: string): Promise<StoredBlobMeta | null>;
  listBlobHashes?(): Promise<string[]>;
}

export interface AtlasStorageSummary {
  atlasId: string;
  title: string;
  updatedAt: string;
  nodeCount: number;
}

export interface LoadedAtlasResult {
  manifest: AtlasManifest;
  nodes: Record<string, MapDocumentV1>;
}

interface LegacyStoredIdbRecord {
  id: string;
  document: MapDocumentV1;
  revision: string;
  version: number;
  updatedAt: string;
}

interface StoredSummaryRecord {
  id: string;
  recordType: 'document' | 'atlas';
  summary: MapSummary;
  revision: string;
  version: number;
  updatedAt: string;
  atlasId?: string;
  nodeCount?: number;
}

interface StoredDocumentNodeRecord {
  id: string;
  recordType: 'document';
  document: MapDocumentV1;
  revision: string;
  version: number;
  updatedAt: string;
}

interface StoredAtlasManifestRecord {
  id: string;
  recordType: 'atlas-manifest';
  atlasId: string;
  manifest: AtlasManifest;
  nodeIds: string[];
  revision: string;
  version: number;
  updatedAt: string;
}

interface StoredAtlasNodeRecord {
  id: string;
  recordType: 'atlas-node';
  atlasId: string;
  nodeId: string;
  document: MapDocumentV1;
  updatedAt: string;
}

type StoredNodeRecord =
  | StoredDocumentNodeRecord
  | StoredAtlasManifestRecord
  | StoredAtlasNodeRecord;

function atlasManifestKey(atlasId: string): string {
  return `atlas:${atlasId}`;
}

function atlasNodeKey(atlasId: string, nodeId: string): string {
  return `atlas:${atlasId}:node:${nodeId}`;
}

/* -------------------------------------------------------------------------- */
/* Content Hashing (WebCrypto SHA-256 + Streaming Pure-TS SHA-256 Fallback)   */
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

class PureSha256 {
  private readonly h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  private readonly block = new Uint8Array(64);
  private readonly w = new Uint32Array(64);
  private blockLen = 0;
  private totalBytes = 0;

  update(data: Uint8Array): void {
    this.totalBytes += data.length;
    let offset = 0;

    if (this.blockLen > 0) {
      const need = 64 - this.blockLen;
      const take = Math.min(need, data.length);
      this.block.set(data.subarray(0, take), this.blockLen);
      this.blockLen += take;
      offset += take;
      if (this.blockLen === 64) {
        this.compress(this.block, 0);
        this.blockLen = 0;
      }
    }

    while (offset + 64 <= data.length) {
      this.compress(data, offset);
      offset += 64;
    }

    if (offset < data.length) {
      const rem = data.length - offset;
      this.block.set(data.subarray(offset), 0);
      this.blockLen = rem;
    }
  }

  private compress(src: Uint8Array, offset: number): void {
    const w = this.w;
    for (let i = 0; i < 16; i += 1) {
      const j = offset + i * 4;
      w[i] = ((src[j] << 24) | (src[j + 1] << 16) | (src[j + 2] << 8) | src[j + 3]) >>> 0;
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

    let a = this.h[0];
    let b = this.h[1];
    let c = this.h[2];
    let d = this.h[3];
    let e = this.h[4];
    let f = this.h[5];
    let g = this.h[6];
    let h = this.h[7];

    for (let i = 0; i < 64; i += 1) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    this.h[0] = (this.h[0] + a) >>> 0;
    this.h[1] = (this.h[1] + b) >>> 0;
    this.h[2] = (this.h[2] + c) >>> 0;
    this.h[3] = (this.h[3] + d) >>> 0;
    this.h[4] = (this.h[4] + e) >>> 0;
    this.h[5] = (this.h[5] + f) >>> 0;
    this.h[6] = (this.h[6] + g) >>> 0;
    this.h[7] = (this.h[7] + h) >>> 0;
  }

  digestHex(): string {
    const bitLenHi = Math.floor(this.totalBytes / 0x20000000);
    const bitLenLo = (this.totalBytes << 3) >>> 0;

    this.block[this.blockLen] = 0x80;
    this.blockLen += 1;

    if (this.blockLen > 56) {
      this.block.fill(0, this.blockLen, 64);
      this.compress(this.block, 0);
      this.blockLen = 0;
    }

    this.block.fill(0, this.blockLen, 56);
    const dv = new DataView(this.block.buffer);
    dv.setUint32(56, bitLenHi, false);
    dv.setUint32(60, bitLenLo, false);
    this.compress(this.block, 0);

    let out = '';
    for (let i = 0; i < 8; i += 1) {
      out += this.h[i].toString(16).padStart(8, '0');
    }
    return out;
  }
}

function bufferToHex(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

const HASH_CHUNK_BYTES = 4 * 1024 * 1024; // 4 MB streaming chunks for fallback SHA-256

/**
 * Computes a deterministic SHA-256 hex digest for a binary `Blob`.
 * Uses native `crypto.subtle.digest('SHA-256', ...)` when available and falls back
 * seamlessly to a chunked pure-TS SHA-256 (matching exact SHA-256 output) in
 * insecure HTTP origins or minimal headless runtimes.
 */
export async function computeBlobHash(blob: Blob): Promise<string> {
  const subtle =
    typeof globalThis !== 'undefined' && globalThis.crypto ? globalThis.crypto.subtle : undefined;

  if (subtle && typeof subtle.digest === 'function' && blob.size <= 128 * 1024 * 1024) {
    try {
      const buffer = await blob.arrayBuffer();
      const digest = await subtle.digest('SHA-256', buffer);
      return bufferToHex(digest);
    } catch {
      // Fall through to pure-TS chunked SHA-256
    }
  }

  const hasher = new PureSha256();
  for (let offset = 0; offset < blob.size; offset += HASH_CHUNK_BYTES) {
    const end = Math.min(blob.size, offset + HASH_CHUNK_BYTES);
    const sliceBuf = await blob.slice(offset, end).arrayBuffer();
    hasher.update(new Uint8Array(sliceBuf));
  }
  return hasher.digestHex();
}

/* -------------------------------------------------------------------------- */
/* In-Memory Binary Blob Store (Standalone & Headless Fallback)               */
/* -------------------------------------------------------------------------- */

export class MemoryBlobStore implements BinaryBlobStore {
  private readonly entries = new Map<string, StoredBlobEntry>();

  async putBlob(hash: string, blob: Blob, meta?: BlobAssetMeta): Promise<void> {
    if (!hash || typeof hash !== 'string') {
      throw new StorageAdapterError('INVALID_ASSET', '资产哈希标识不能为空。');
    }
    if (!blob || typeof blob.size !== 'number') {
      throw new StorageAdapterError('INVALID_ASSET', '无效的二进制 Blob 对象。');
    }
    const now = new Date().toISOString();
    const existing = this.entries.get(hash);
    this.entries.set(hash, {
      hash,
      blob,
      mimeType: meta?.mimeType || blob.type || existing?.mimeType || 'application/octet-stream',
      byteSize: meta?.byteSize ?? blob.size,
      purpose: meta?.purpose ?? existing?.purpose,
      width: meta?.width ?? existing?.width,
      height: meta?.height ?? existing?.height,
      filename: meta?.filename ?? existing?.filename,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });
  }

  async putBlobsBatch(entries: readonly BinaryBlobBatchEntry[]): Promise<void> {
    if (!entries || entries.length === 0) {
      return;
    }
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (!entry || !entry.hash || typeof entry.hash !== 'string') {
        throw new StorageAdapterError('INVALID_ASSET', '资产哈希标识不能为空。');
      }
      if (!entry.blob || typeof entry.blob.size !== 'number') {
        throw new StorageAdapterError('INVALID_ASSET', '无效的二进制 Blob 对象。');
      }
    }

    const now = new Date().toISOString();
    for (let i = 0; i < entries.length; i += 1) {
      const { hash, blob, meta } = entries[i];
      const existing = this.entries.get(hash);
      this.entries.set(hash, {
        hash,
        blob,
        mimeType: meta?.mimeType || blob.type || existing?.mimeType || 'application/octet-stream',
        byteSize: meta?.byteSize ?? blob.size,
        purpose: meta?.purpose ?? existing?.purpose,
        width: meta?.width ?? existing?.width,
        height: meta?.height ?? existing?.height,
        filename: meta?.filename ?? existing?.filename,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      });
    }
  }

  async getBlob(hash: string): Promise<Blob | null> {
    return this.entries.get(hash)?.blob ?? null;
  }

  async hasBlob(hash: string): Promise<boolean> {
    return this.entries.has(hash);
  }

  async deleteBlob(hash: string): Promise<void> {
    this.entries.delete(hash);
  }

  async getBlobMeta(hash: string): Promise<StoredBlobMeta | null> {
    const entry = this.entries.get(hash);
    if (!entry) return null;
    const { blob: _blob, ...meta } = entry;
    return { ...meta };
  }

  async listBlobHashes(): Promise<string[]> {
    return Array.from(this.entries.keys());
  }

  clear(): void {
    this.entries.clear();
  }

  size(): number {
    return this.entries.size;
  }
}

/* -------------------------------------------------------------------------- */
/* IndexedDB Helper Primitives                                                */
/* -------------------------------------------------------------------------- */

function detectIndexedDb(explicit?: IDBFactory | null): IDBFactory | null {
  if (explicit !== undefined) {
    return explicit;
  }
  if (typeof globalThis !== 'undefined' && 'indexedDB' in globalThis && globalThis.indexedDB) {
    return globalThis.indexedDB;
  }
  return null;
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(
        new StorageAdapterError(
          'IO_ERROR',
          `IndexedDB 请求失败：${request.error?.message ?? '未知错误'}`,
          request.error,
        ),
      );
  });
}

function transactionComplete(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () =>
      reject(
        new StorageAdapterError(
          'IO_ERROR',
          `IndexedDB 事务失败：${tx.error?.message ?? '未知错误'}`,
          tx.error,
        ),
      );
    tx.onabort = () =>
      reject(
        new StorageAdapterError(
          'IO_ERROR',
          `IndexedDB 事务已中止：${tx.error?.message ?? '事务中止'}`,
          tx.error,
        ),
      );
  });
}

function buildAtlasSummary(
  manifest: AtlasManifest,
  docsByNodeId: Record<string, MapDocumentV1>,
  revision: string,
): MapSummary {
  const rootDoc = docsByNodeId[manifest.rootNodeId] ?? Object.values(docsByNodeId)[0];
  return {
    id: manifest.atlasId,
    title: manifest.title,
    updatedAt: manifest.updatedAt,
    createdAt: manifest.createdAt,
    seed: rootDoc?.generator.seed ?? manifest.nodes[manifest.rootNodeId]?.seed,
    themeId: rootDoc?.view.themeId,
    tags: rootDoc?.meta.tags ? [...rootDoc.meta.tags] : [],
    revision,
  };
}

function collectDocumentBlobHashes(doc: MapDocumentV1 | undefined, target: Set<string>): void {
  if (!doc || typeof doc !== 'object') return;
  if (doc.assets && typeof doc.assets === 'object') {
    for (const record of Object.values(doc.assets)) {
      if (!record) continue;
      if (record.hash) target.add(record.hash);
      if (record.tilePyramid?.overviewHash) {
        target.add(record.tilePyramid.overviewHash);
      }
      if (Array.isArray(record.tilePyramid?.levels)) {
        for (const lvl of record.tilePyramid.levels) {
          if (!lvl?.tiles) continue;
          for (const tileHash of Object.values(lvl.tiles)) {
            if (tileHash) target.add(tileHash);
          }
        }
      }
    }
  }
  const backdrops = [
    doc.view?.backdrop ?? null,
    ...(Array.isArray(doc.zLayers) ? doc.zLayers.map((z) => z.backdrop ?? null) : []),
  ];
  for (const bp of backdrops) {
    if (!bp) continue;
    if (bp.hash) target.add(bp.hash);
    if (bp.tilePyramid?.overviewHash) {
      target.add(bp.tilePyramid.overviewHash);
    }
    if (Array.isArray(bp.tilePyramid?.levels)) {
      for (const lvl of bp.tilePyramid.levels) {
        if (!lvl?.tiles) continue;
        for (const tileHash of Object.values(lvl.tiles)) {
          if (tileHash) target.add(tileHash);
        }
      }
    }
  }
}

/* -------------------------------------------------------------------------- */
/* IndexedDbStorageAdapter (v2 Three-Store + Binary Pool + Atlas Persistence) */
/* -------------------------------------------------------------------------- */

interface MemoryAtlasFallbackEntry {
  manifest: AtlasManifest;
  nodes: Record<string, MapDocumentV1>;
  revision: string;
  version: number;
}

export class IndexedDbStorageAdapter implements StorageAdapter, BinaryBlobStore {
  readonly name = 'indexeddb';
  readonly capabilities: StorageCapabilities = {
    list: true,
    delete: true,
    revisions: true,
    offline: true,
  };

  private readonly dbName: string;
  private readonly legacyStoreName: string;
  private readonly fallbackToMemory: boolean;
  private readonly idbFactory: IDBFactory | null;

  private dbPromise: Promise<IDBDatabase> | null = null;
  private fallbackAdapter: MemoryStorageAdapter | null = null;
  private fallbackBlobStore: MemoryBlobStore | null = null;
  private fallbackAtlases: Map<string, MemoryAtlasFallbackEntry> | null = null;
  /** Per-atlas dirty-node reference cache so unchanged heavy nodes skip redundant Zod re-validation & deep cloning. */
  private readonly savedAtlasNodeCache = new Map<
    string,
    Map<string, { docRef: MapDocumentV1; updatedAt: string; title: string }>
  >();

  constructor(options: IndexedDbStorageOptions = {}) {
    this.dbName = options.dbName ?? DEFAULT_DB_NAME;
    this.legacyStoreName = options.storeName ?? LEGACY_MAPS_STORE_NAME;
    this.fallbackToMemory = options.fallbackToMemory !== false;
    this.idbFactory = detectIndexedDb(options.indexedDb);

    if (!this.idbFactory && this.fallbackToMemory) {
      this.initFallbackStores();
    }
  }

  private initFallbackStores(): void {
    if (!this.fallbackAdapter) {
      this.fallbackAdapter = new MemoryStorageAdapter();
    }
    if (!this.fallbackBlobStore) {
      this.fallbackBlobStore = new MemoryBlobStore();
    }
    if (!this.fallbackAtlases) {
      this.fallbackAtlases = new Map();
    }
  }

  /** Returns true when IndexedDB is unavailable and the adapter has degraded to in-memory storage. */
  isFallbackActive(): boolean {
    return this.fallbackAdapter !== null;
  }

  private activateFallbackOrThrow(reason: string): MemoryStorageAdapter {
    if (this.fallbackToMemory) {
      this.initFallbackStores();
      return this.fallbackAdapter!;
    }
    throw new StorageAdapterError('UNSUPPORTED_ENVIRONMENT', reason);
  }

  private async openDb(): Promise<IDBDatabase | null> {
    if (this.fallbackAdapter) {
      return null;
    }
    if (!this.idbFactory) {
      this.activateFallbackOrThrow('当前运行环境不支持 IndexedDB 本地存储。');
      return null;
    }

    if (!this.dbPromise) {
      this.dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
        try {
          const openReq = this.idbFactory!.open(this.dbName, DB_VERSION);
          openReq.onupgradeneeded = () => {
            const db = openReq.result;
            const tx = openReq.transaction;

            const summariesStore = db.objectStoreNames.contains(SUMMARIES_STORE_NAME)
              ? tx?.objectStore(SUMMARIES_STORE_NAME) ?? null
              : db.createObjectStore(SUMMARIES_STORE_NAME, { keyPath: 'id' });
            if (summariesStore && !summariesStore.indexNames.contains('updatedAt')) {
              summariesStore.createIndex('updatedAt', 'updatedAt', { unique: false });
            }

            const nodesStore = db.objectStoreNames.contains(NODES_STORE_NAME)
              ? tx?.objectStore(NODES_STORE_NAME) ?? null
              : db.createObjectStore(NODES_STORE_NAME, { keyPath: 'id' });
            if (nodesStore && !nodesStore.indexNames.contains('updatedAt')) {
              nodesStore.createIndex('updatedAt', 'updatedAt', { unique: false });
            }
            if (nodesStore && !nodesStore.indexNames.contains('atlasId')) {
              nodesStore.createIndex('atlasId', 'atlasId', { unique: false });
            }

            const blobsStore = db.objectStoreNames.contains(BLOBS_STORE_NAME)
              ? tx?.objectStore(BLOBS_STORE_NAME) ?? null
              : db.createObjectStore(BLOBS_STORE_NAME, { keyPath: 'hash' });
            if (blobsStore && !blobsStore.indexNames.contains('updatedAt')) {
              blobsStore.createIndex('updatedAt', 'updatedAt', { unique: false });
            }

            // Lossless v1 -> v2 migration from legacy `maps` object store
            const shouldMigrateLegacy =
              this.legacyStoreName !== SUMMARIES_STORE_NAME &&
              this.legacyStoreName !== NODES_STORE_NAME &&
              this.legacyStoreName !== BLOBS_STORE_NAME &&
              db.objectStoreNames.contains(this.legacyStoreName) &&
              tx !== null &&
              summariesStore !== null &&
              nodesStore !== null;

            if (shouldMigrateLegacy) {
              const legacyStore = tx.objectStore(this.legacyStoreName);
              const cursorReq = legacyStore.openCursor();
              cursorReq.onsuccess = () => {
                const cursor = cursorReq.result;
                if (!cursor) {
                  try {
                    db.deleteObjectStore(this.legacyStoreName);
                  } catch {
                    try {
                      legacyStore.clear();
                    } catch {
                      // Ignore cleanup fallback errors
                    }
                  }
                  return;
                }

                const rec = cursor.value as LegacyStoredIdbRecord | undefined;
                if (rec && rec.id && rec.document && rec.document.meta) {
                  const revision = rec.revision || 'rev_1';
                  const version = Number.isFinite(rec.version) ? rec.version : 1;
                  const updatedAt = rec.updatedAt || rec.document.meta.updatedAt;

                  const nodeRecord: StoredDocumentNodeRecord = {
                    id: rec.id,
                    recordType: 'document',
                    document: rec.document,
                    revision,
                    version,
                    updatedAt,
                  };
                  const summaryRecord: StoredSummaryRecord = {
                    id: rec.id,
                    recordType: 'document',
                    summary: buildMapSummary(rec.document, revision),
                    revision,
                    version,
                    updatedAt,
                  };
                  nodesStore.put(nodeRecord);
                  summariesStore.put(summaryRecord);
                }
                cursor.continue();
              };
            }
          };

          openReq.onsuccess = () => resolve(openReq.result);
          openReq.onerror = () =>
            reject(
              new StorageAdapterError(
                'IO_ERROR',
                `无法打开 IndexedDB 数据库 "${this.dbName}"：${openReq.error?.message ?? '未知错误'}`,
                openReq.error,
              ),
            );
        } catch (err) {
          reject(
            new StorageAdapterError(
              'UNSUPPORTED_ENVIRONMENT',
              `打开 IndexedDB 失败：${err instanceof Error ? err.message : String(err)}`,
              err,
            ),
          );
        }
      });
    }

    try {
      return await this.dbPromise;
    } catch (err) {
      this.dbPromise = null;
      this.activateFallbackOrThrow(
        err instanceof Error ? err.message : '当前运行环境无法访问 IndexedDB。',
      );
      return null;
    }
  }

  /* ---- StorageAdapter (100% Backwards Compatible) ---- */

  async list(query?: {
    search?: string;
    limit?: number;
    cursor?: string;
  }): Promise<{ items: MapSummary[]; nextCursor?: string }> {
    const db = await this.openDb();
    if (!db) {
      const docList = await this.fallbackAdapter!.list();
      const summaryById = new Map<string, MapSummary>();
      for (const item of docList.items) {
        summaryById.set(item.id, item);
      }
      if (this.fallbackAtlases) {
        for (const entry of this.fallbackAtlases.values()) {
          summaryById.set(
            entry.manifest.atlasId,
            buildAtlasSummary(entry.manifest, entry.nodes, entry.revision),
          );
        }
      }
      return filterAndPaginateSummaries(Array.from(summaryById.values()), query);
    }

    // Read ONLY the KB-sized `summaries` table — never loads full `nodes` or `blobs`!
    const tx = db.transaction(SUMMARIES_STORE_NAME, 'readonly');
    const store = tx.objectStore(SUMMARIES_STORE_NAME);
    const records = (await requestToPromise(store.getAll())) as StoredSummaryRecord[];

    const summaries: MapSummary[] = [];
    for (const record of records) {
      if (record && record.summary && record.summary.id) {
        summaries.push(record.summary);
      }
    }
    return filterAndPaginateSummaries(summaries, query);
  }

  async load(id: string): Promise<{ document: MapDocumentV1; revision: string }> {
    const db = await this.openDb();
    if (!db) {
      try {
        return await this.fallbackAdapter!.load(id);
      } catch (err) {
        const atlas = this.fallbackAtlases?.get(id);
        if (atlas) {
          const targetDoc =
            atlas.nodes[atlas.manifest.activeNodeId] ??
            atlas.nodes[atlas.manifest.rootNodeId] ??
            Object.values(atlas.nodes)[0];
          if (targetDoc) {
            return {
              document: cloneDocument(targetDoc),
              revision: atlas.revision,
            };
          }
        }
        throw err;
      }
    }

    const tx = db.transaction(NODES_STORE_NAME, 'readonly');
    const store = tx.objectStore(NODES_STORE_NAME);
    const directRecord = (await requestToPromise(store.get(id))) as StoredNodeRecord | undefined;

    if (directRecord && directRecord.recordType === 'document') {
      const checked = validateDocument(directRecord.document);
      if (!checked.ok) {
        throw new StorageAdapterError(
          'INVALID_DOCUMENT',
          `本地草稿 "${id}" 数据损坏，未能通过 Schema 校验。`,
          checked.errors,
        );
      }
      return {
        document: cloneDocument(checked.document),
        revision: directRecord.revision,
      };
    }

    // Fallback: if `id` refers to a saved Atlas, load its active (or root) node document
    const atlasRecord = (await requestToPromise(
      store.get(atlasManifestKey(id)),
    )) as StoredAtlasManifestRecord | undefined;
    if (atlasRecord && atlasRecord.recordType === 'atlas-manifest') {
      const preferredNodeId = atlasRecord.manifest.activeNodeId || atlasRecord.manifest.rootNodeId;
      let nodeRecord = (await requestToPromise(
        store.get(atlasNodeKey(id, preferredNodeId)),
      )) as StoredAtlasNodeRecord | undefined;
      if (!nodeRecord && preferredNodeId !== atlasRecord.manifest.rootNodeId) {
        nodeRecord = (await requestToPromise(
          store.get(atlasNodeKey(id, atlasRecord.manifest.rootNodeId)),
        )) as StoredAtlasNodeRecord | undefined;
      }
      if (nodeRecord && nodeRecord.recordType === 'atlas-node') {
        const checked = validateDocument(nodeRecord.document);
        if (!checked.ok) {
          throw new StorageAdapterError(
            'INVALID_DOCUMENT',
            `图谱 "${id}" 节点文档数据损坏，未能通过 Schema 校验。`,
            checked.errors,
          );
        }
        return {
          document: cloneDocument(checked.document),
          revision: atlasRecord.revision,
        };
      }
    }

    throw new StorageAdapterError('NOT_FOUND', `未找到 ID 为 "${id}" 的本地草稿。`);
  }

  async save(
    document: MapDocumentV1,
    options?: { expectedRevision?: string },
  ): Promise<{ id: string; revision: string; updatedAt: string }> {
    const checked = validateDocument(document);
    if (!checked.ok) {
      throw new StorageAdapterError(
        'INVALID_DOCUMENT',
        `无法保存无效的地图文档：${checked.errors[0]?.message ?? '格式错误'}`,
        checked.errors,
      );
    }

    const db = await this.openDb();
    if (!db) {
      return this.fallbackAdapter!.save(checked.document, options);
    }

    // `validateDocument` already produced a freshly sanitized/parsed document — avoid double deep-cloning.
    const cleanDoc = checked.document;
    const id = cleanDoc.meta.id;

    const tx = db.transaction([NODES_STORE_NAME, SUMMARIES_STORE_NAME], 'readwrite');
    const nodesStore = tx.objectStore(NODES_STORE_NAME);
    const summariesStore = tx.objectStore(SUMMARIES_STORE_NAME);
    const existingRaw = (await requestToPromise(nodesStore.get(id))) as StoredNodeRecord | undefined;
    const existing =
      existingRaw && existingRaw.recordType === 'document' ? existingRaw : undefined;

    if (
      options?.expectedRevision !== undefined &&
      existing &&
      existing.revision !== options.expectedRevision
    ) {
      tx.abort();
      throw new StorageAdapterError(
        'REVISION_CONFLICT',
        `本地草稿 "${id}" 版本冲突：期望 ${options.expectedRevision}，实际为 ${existing.revision}。`,
        { expectedRevision: options.expectedRevision, actualRevision: existing.revision },
      );
    }

    if (options?.expectedRevision !== undefined && !existing) {
      tx.abort();
      throw new StorageAdapterError(
        'REVISION_CONFLICT',
        `本地草稿 "${id}" 不存在，无法匹配期望版本 ${options.expectedRevision}。`,
        { expectedRevision: options.expectedRevision, actualRevision: null },
      );
    }

    const nextVersion = existing ? existing.version + 1 : 1;
    const revision = `rev_${nextVersion}`;
    const nodeRecord: StoredDocumentNodeRecord = {
      id,
      recordType: 'document',
      document: cleanDoc,
      revision,
      version: nextVersion,
      updatedAt: cleanDoc.meta.updatedAt,
    };
    const summaryRecord: StoredSummaryRecord = {
      id,
      recordType: 'document',
      summary: buildMapSummary(cleanDoc, revision),
      revision,
      version: nextVersion,
      updatedAt: cleanDoc.meta.updatedAt,
    };

    nodesStore.put(nodeRecord);
    summariesStore.put(summaryRecord);
    await transactionComplete(tx);

    return {
      id,
      revision,
      updatedAt: cleanDoc.meta.updatedAt,
    };
  }

  async delete(id: string): Promise<void> {
    this.savedAtlasNodeCache.delete(id);

    const db = await this.openDb();
    if (!db) {
      await this.fallbackAdapter!.delete(id);
      this.fallbackAtlases?.delete(id);
      await this.garbageCollectOrphanBlobsFallback();
      return;
    }

    const tx = db.transaction(
      [NODES_STORE_NAME, SUMMARIES_STORE_NAME, BLOBS_STORE_NAME],
      'readwrite',
    );
    const nodesStore = tx.objectStore(NODES_STORE_NAME);
    const summariesStore = tx.objectStore(SUMMARIES_STORE_NAME);
    const blobsStore = tx.objectStore(BLOBS_STORE_NAME);

    nodesStore.delete(id);
    summariesStore.delete(id);

    const atlasRec = (await requestToPromise(
      nodesStore.get(atlasManifestKey(id)),
    )) as StoredAtlasManifestRecord | undefined;
    if (atlasRec && atlasRec.recordType === 'atlas-manifest') {
      nodesStore.delete(atlasManifestKey(id));
      for (const nodeId of atlasRec.nodeIds) {
        nodesStore.delete(atlasNodeKey(id, nodeId));
      }
    }

    // Compute referenced blob hashes across all remaining projects and reclaim unreferenced orphan blobs.
    const remainingNodes = (await requestToPromise(nodesStore.getAll())) as StoredNodeRecord[];
    const referencedHashes = new Set<string>();
    for (let i = 0; i < remainingNodes.length; i += 1) {
      const rec = remainingNodes[i];
      if (!rec) continue;
      if (rec.recordType === 'document' || rec.recordType === 'atlas-node') {
        collectDocumentBlobHashes(rec.document, referencedHashes);
      }
    }

    const allBlobKeys = await requestToPromise(blobsStore.getAllKeys());
    for (let i = 0; i < allBlobKeys.length; i += 1) {
      const hashKey = String(allBlobKeys[i]);
      if (!referencedHashes.has(hashKey)) {
        blobsStore.delete(allBlobKeys[i]);
      }
    }

    await transactionComplete(tx);
  }

  private async garbageCollectOrphanBlobsFallback(): Promise<string[]> {
    if (!this.fallbackBlobStore) return [];
    const referencedHashes = new Set<string>();
    if (this.fallbackAdapter) {
      const { items } = await this.fallbackAdapter.list({ limit: 10_000 });
      for (const item of items) {
        try {
          const loaded = await this.fallbackAdapter.load(item.id);
          collectDocumentBlobHashes(loaded.document, referencedHashes);
        } catch {
          // Ignore concurrently removed entries
        }
      }
    }
    if (this.fallbackAtlases) {
      for (const atlas of this.fallbackAtlases.values()) {
        for (const doc of Object.values(atlas.nodes)) {
          collectDocumentBlobHashes(doc, referencedHashes);
        }
      }
    }
    const deleted: string[] = [];
    const allHashes = await this.fallbackBlobStore.listBlobHashes();
    for (const hash of allHashes) {
      if (!referencedHashes.has(hash)) {
        await this.fallbackBlobStore.deleteBlob(hash);
        deleted.push(hash);
      }
    }
    return deleted;
  }

  /**
   * Explicitly scans all persisted documents and atlas nodes and deletes any unreferenced
   * orphan blobs from the `blobs` object store. Returns the deleted blob hashes.
   */
  async garbageCollectOrphanBlobs(): Promise<string[]> {
    const db = await this.openDb();
    if (!db) {
      return this.garbageCollectOrphanBlobsFallback();
    }

    const tx = db.transaction([NODES_STORE_NAME, BLOBS_STORE_NAME], 'readwrite');
    const nodesStore = tx.objectStore(NODES_STORE_NAME);
    const blobsStore = tx.objectStore(BLOBS_STORE_NAME);

    const remainingNodes = (await requestToPromise(nodesStore.getAll())) as StoredNodeRecord[];
    const referencedHashes = new Set<string>();
    for (let i = 0; i < remainingNodes.length; i += 1) {
      const rec = remainingNodes[i];
      if (!rec) continue;
      if (rec.recordType === 'document' || rec.recordType === 'atlas-node') {
        collectDocumentBlobHashes(rec.document, referencedHashes);
      }
    }

    const deleted: string[] = [];
    const allBlobKeys = await requestToPromise(blobsStore.getAllKeys());
    for (let i = 0; i < allBlobKeys.length; i += 1) {
      const hashKey = String(allBlobKeys[i]);
      if (!referencedHashes.has(hashKey)) {
        blobsStore.delete(allBlobKeys[i]);
        deleted.push(hashKey);
      }
    }

    await transactionComplete(tx);
    return deleted;
  }

  /* ---- Atlas Multi-Node Persistence API ---- */

  async saveAtlas(
    manifest: AtlasManifest,
    docsByNodeId: Record<string, MapDocumentV1>,
  ): Promise<{ atlasId: string; nodeCount: number; updatedAt: string }> {
    const manifestChecked = validateAtlasManifest(manifest);
    if (!manifestChecked.ok) {
      throw new StorageAdapterError(
        'INVALID_DOCUMENT',
        `无法保存无效的图谱清单：${manifestChecked.errors[0]?.message ?? '格式错误'}`,
        manifestChecked.errors,
      );
    }

    // `validateAtlasManifest` already returns a freshly sanitized manifest — avoid double deep-cloning.
    const cleanManifest = manifestChecked.manifest;
    const atlasId = cleanManifest.atlasId;
    const nodeIds = Object.keys(docsByNodeId);
    const prevNodeCache = this.savedAtlasNodeCache.get(atlasId);

    const dirtyValidatedDocs: Record<string, MapDocumentV1> = {};
    const skippedUnchangedNodeIds: string[] = [];

    for (let i = 0; i < nodeIds.length; i += 1) {
      const nodeId = nodeIds[i];
      const doc = docsByNodeId[nodeId];
      const cached = prevNodeCache?.get(nodeId);
      if (
        cached !== undefined &&
        cached.docRef === doc &&
        cached.updatedAt === doc.meta.updatedAt &&
        cached.title === doc.meta.title
      ) {
        skippedUnchangedNodeIds.push(nodeId);
        continue;
      }

      const docChecked = validateDocument(doc);
      if (!docChecked.ok) {
        throw new StorageAdapterError(
          'INVALID_DOCUMENT',
          `图谱节点 "${nodeId}" 文档校验失败：${docChecked.errors[0]?.message ?? '格式错误'}`,
          docChecked.errors,
        );
      }
      // `validateDocument` already produced a freshly sanitized/parsed object — no second deep clone.
      dirtyValidatedDocs[nodeId] = docChecked.document;
    }

    const db = await this.openDb();
    if (!db) {
      const existing = this.fallbackAtlases!.get(atlasId);
      const mergedNodes: Record<string, MapDocumentV1> = {};
      for (const nodeId of nodeIds) {
        if (dirtyValidatedDocs[nodeId]) {
          mergedNodes[nodeId] = dirtyValidatedDocs[nodeId];
        } else if (existing?.nodes[nodeId]) {
          mergedNodes[nodeId] = existing.nodes[nodeId];
        } else {
          const docChecked = validateDocument(docsByNodeId[nodeId]);
          if (!docChecked.ok) {
            throw new StorageAdapterError(
              'INVALID_DOCUMENT',
              `图谱节点 "${nodeId}" 文档校验失败：${docChecked.errors[0]?.message ?? '格式错误'}`,
              docChecked.errors,
            );
          }
          mergedNodes[nodeId] = docChecked.document;
        }
      }

      const nextVersion = existing ? existing.version + 1 : 1;
      const revision = `rev_${nextVersion}`;
      this.fallbackAtlases!.set(atlasId, {
        manifest: cleanManifest,
        nodes: mergedNodes,
        revision,
        version: nextVersion,
      });

      const nextCache = new Map<
        string,
        { docRef: MapDocumentV1; updatedAt: string; title: string }
      >();
      for (const nodeId of nodeIds) {
        const doc = docsByNodeId[nodeId];
        nextCache.set(nodeId, { docRef: doc, updatedAt: doc.meta.updatedAt, title: doc.meta.title });
      }
      this.savedAtlasNodeCache.set(atlasId, nextCache);

      return {
        atlasId,
        nodeCount: nodeIds.length,
        updatedAt: cleanManifest.updatedAt,
      };
    }

    // Verify all skipped nodes are still persisted in IndexedDB; if any were externally removed, validate them now.
    let needFullWrite = false;
    if (skippedUnchangedNodeIds.length > 0) {
      const checkTx = db.transaction(NODES_STORE_NAME, 'readonly');
      const checkStore = checkTx.objectStore(NODES_STORE_NAME);
      const existingMeta = (await requestToPromise(
        checkStore.get(atlasManifestKey(atlasId)),
      )) as StoredAtlasManifestRecord | undefined;
      const persistedSet = new Set(
        existingMeta && existingMeta.recordType === 'atlas-manifest' ? existingMeta.nodeIds : [],
      );
      for (const skippedId of skippedUnchangedNodeIds) {
        if (!persistedSet.has(skippedId)) {
          needFullWrite = true;
          const docChecked = validateDocument(docsByNodeId[skippedId]);
          if (!docChecked.ok) {
            throw new StorageAdapterError(
              'INVALID_DOCUMENT',
              `图谱节点 "${skippedId}" 文档校验失败：${docChecked.errors[0]?.message ?? '格式错误'}`,
              docChecked.errors,
            );
          }
          dirtyValidatedDocs[skippedId] = docChecked.document;
        }
      }
    }

    const tx = db.transaction([NODES_STORE_NAME, SUMMARIES_STORE_NAME], 'readwrite');
    const nodesStore = tx.objectStore(NODES_STORE_NAME);
    const summariesStore = tx.objectStore(SUMMARIES_STORE_NAME);

    const existingAtlas = (await requestToPromise(
      nodesStore.get(atlasManifestKey(atlasId)),
    )) as StoredAtlasManifestRecord | undefined;

    // Remove stale node shells that were dropped since the last save
    if (existingAtlas && existingAtlas.recordType === 'atlas-manifest') {
      const nextNodeIdSet = new Set(nodeIds);
      for (const prevNodeId of existingAtlas.nodeIds) {
        if (!nextNodeIdSet.has(prevNodeId)) {
          nodesStore.delete(atlasNodeKey(atlasId, prevNodeId));
        }
      }
    }

    const nextVersion =
      existingAtlas && existingAtlas.recordType === 'atlas-manifest'
        ? existingAtlas.version + 1
        : 1;
    const revision = `rev_${nextVersion}`;

    const manifestRecord: StoredAtlasManifestRecord = {
      id: atlasManifestKey(atlasId),
      recordType: 'atlas-manifest',
      atlasId,
      manifest: cleanManifest,
      nodeIds,
      revision,
      version: nextVersion,
      updatedAt: cleanManifest.updatedAt,
    };
    nodesStore.put(manifestRecord);

    // Write ONLY dirty / newly added nodes (skip unchanged heavy nodes to avoid main-thread stalls)
    const dirtyIds = Object.keys(dirtyValidatedDocs);
    for (let i = 0; i < dirtyIds.length; i += 1) {
      const nodeId = dirtyIds[i];
      const doc = dirtyValidatedDocs[nodeId];
      const nodeRecord: StoredAtlasNodeRecord = {
        id: atlasNodeKey(atlasId, nodeId),
        recordType: 'atlas-node',
        atlasId,
        nodeId,
        document: doc,
        updatedAt: doc.meta.updatedAt,
      };
      nodesStore.put(nodeRecord);
    }

    const summaryDocsLookup: Record<string, MapDocumentV1> = needFullWrite
      ? dirtyValidatedDocs
      : { ...docsByNodeId, ...dirtyValidatedDocs };

    const summaryRecord: StoredSummaryRecord = {
      id: atlasId,
      recordType: 'atlas',
      summary: buildAtlasSummary(cleanManifest, summaryDocsLookup, revision),
      revision,
      version: nextVersion,
      updatedAt: cleanManifest.updatedAt,
      atlasId,
      nodeCount: nodeIds.length,
    };
    summariesStore.put(summaryRecord);

    await transactionComplete(tx);

    const nextCache = new Map<
      string,
      { docRef: MapDocumentV1; updatedAt: string; title: string }
    >();
    for (const nodeId of nodeIds) {
      const doc = docsByNodeId[nodeId];
      nextCache.set(nodeId, { docRef: doc, updatedAt: doc.meta.updatedAt, title: doc.meta.title });
    }
    this.savedAtlasNodeCache.set(atlasId, nextCache);

    return {
      atlasId,
      nodeCount: nodeIds.length,
      updatedAt: cleanManifest.updatedAt,
    };
  }

  async loadAtlas(atlasId: string): Promise<LoadedAtlasResult | null> {
    const db = await this.openDb();
    if (!db) {
      const entry = this.fallbackAtlases?.get(atlasId);
      if (!entry) return null;
      const clonedNodes: Record<string, MapDocumentV1> = {};
      for (const [nodeId, doc] of Object.entries(entry.nodes)) {
        clonedNodes[nodeId] = cloneDocument(doc);
      }
      return {
        manifest: cloneDocument(entry.manifest),
        nodes: clonedNodes,
      };
    }

    const tx = db.transaction(NODES_STORE_NAME, 'readonly');
    const nodesStore = tx.objectStore(NODES_STORE_NAME);

    const manifestRecord = (await requestToPromise(
      nodesStore.get(atlasManifestKey(atlasId)),
    )) as StoredAtlasManifestRecord | undefined;
    if (!manifestRecord || manifestRecord.recordType !== 'atlas-manifest') {
      return null;
    }

    const manifestChecked = validateAtlasManifest(manifestRecord.manifest);
    if (!manifestChecked.ok) {
      throw new StorageAdapterError(
        'INVALID_DOCUMENT',
        `本地图谱清单 "${atlasId}" 数据损坏，未能通过校验。`,
        manifestChecked.errors,
      );
    }

    const nodes: Record<string, MapDocumentV1> = {};
    for (const nodeId of manifestRecord.nodeIds) {
      const nodeRec = (await requestToPromise(
        nodesStore.get(atlasNodeKey(atlasId, nodeId)),
      )) as StoredAtlasNodeRecord | undefined;
      if (!nodeRec || nodeRec.recordType !== 'atlas-node') {
        continue;
      }
      const checked = validateDocument(nodeRec.document);
      if (!checked.ok) {
        throw new StorageAdapterError(
          'INVALID_DOCUMENT',
          `图谱 "${atlasId}" 的节点 "${nodeId}" 数据损坏，未能通过校验。`,
          checked.errors,
        );
      }
      nodes[nodeId] = cloneDocument(checked.document);
    }

    return {
      manifest: cloneDocument(manifestChecked.manifest),
      nodes,
    };
  }

  async deleteAtlas(atlasId: string): Promise<void> {
    await this.delete(atlasId);
  }

  async listAtlases(): Promise<AtlasStorageSummary[]> {
    const db = await this.openDb();
    if (!db) {
      if (!this.fallbackAtlases) return [];
      return Array.from(this.fallbackAtlases.values())
        .map((entry) => ({
          atlasId: entry.manifest.atlasId,
          title: entry.manifest.title,
          updatedAt: entry.manifest.updatedAt,
          nodeCount: Object.keys(entry.nodes).length,
        }))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    }

    const tx = db.transaction(SUMMARIES_STORE_NAME, 'readonly');
    const store = tx.objectStore(SUMMARIES_STORE_NAME);
    const records = (await requestToPromise(store.getAll())) as StoredSummaryRecord[];

    return records
      .filter((r) => r && r.recordType === 'atlas')
      .map((r) => ({
        atlasId: r.atlasId ?? r.id,
        title: r.summary.title,
        updatedAt: r.updatedAt,
        nodeCount: r.nodeCount ?? 0,
      }))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /* ---- Binary Asset Pool API (`blobs` store, Zero Base64 Bloat) ---- */

  async putBlob(hash: string, blob: Blob, meta?: BlobAssetMeta): Promise<void> {
    if (!hash || typeof hash !== 'string') {
      throw new StorageAdapterError('INVALID_ASSET', '资产哈希标识不能为空。');
    }
    if (!blob || typeof blob.size !== 'number') {
      throw new StorageAdapterError('INVALID_ASSET', '无效的二进制 Blob 对象。');
    }

    const db = await this.openDb();
    if (!db) {
      return this.fallbackBlobStore!.putBlob(hash, blob, meta);
    }

    const now = new Date().toISOString();
    const tx = db.transaction(BLOBS_STORE_NAME, 'readwrite');
    const store = tx.objectStore(BLOBS_STORE_NAME);

    const record: StoredBlobEntry = {
      hash,
      blob,
      mimeType: meta?.mimeType || blob.type || 'application/octet-stream',
      byteSize: meta?.byteSize ?? blob.size,
      purpose: meta?.purpose,
      width: meta?.width,
      height: meta?.height,
      filename: meta?.filename,
      createdAt: now,
      updatedAt: now,
    };

    store.put(record);
    await transactionComplete(tx);
  }

  async putBlobsBatch(entries: readonly BinaryBlobBatchEntry[]): Promise<void> {
    if (!entries || entries.length === 0) {
      return;
    }

    // Validate entire batch upfront before opening a transaction, deduplicating identical hashes (last-write-wins)
    const deduped = new Map<string, BinaryBlobBatchEntry>();
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (!entry || !entry.hash || typeof entry.hash !== 'string') {
        throw new StorageAdapterError('INVALID_ASSET', '资产哈希标识不能为空。');
      }
      if (!entry.blob || typeof entry.blob.size !== 'number') {
        throw new StorageAdapterError('INVALID_ASSET', '无效的二进制 Blob 对象。');
      }
      deduped.set(entry.hash, entry);
    }

    const db = await this.openDb();
    if (!db) {
      return this.fallbackBlobStore!.putBlobsBatch(entries);
    }

    const now = new Date().toISOString();
    // Single `readwrite` transaction for the entire batch (cuts 600+ tile transactions down to ~10-15)
    const tx = db.transaction(BLOBS_STORE_NAME, 'readwrite');
    const store = tx.objectStore(BLOBS_STORE_NAME);

    for (const { hash, blob, meta } of deduped.values()) {
      const record: StoredBlobEntry = {
        hash,
        blob,
        mimeType: meta?.mimeType || blob.type || 'application/octet-stream',
        byteSize: meta?.byteSize ?? blob.size,
        purpose: meta?.purpose,
        width: meta?.width,
        height: meta?.height,
        filename: meta?.filename,
        createdAt: now,
        updatedAt: now,
      };
      store.put(record);
    }

    await transactionComplete(tx);
  }

  async getBlob(hash: string): Promise<Blob | null> {
    if (!hash) return null;
    const db = await this.openDb();
    if (!db) {
      return this.fallbackBlobStore!.getBlob(hash);
    }

    const tx = db.transaction(BLOBS_STORE_NAME, 'readonly');
    const store = tx.objectStore(BLOBS_STORE_NAME);
    const record = (await requestToPromise(store.get(hash))) as StoredBlobEntry | undefined;
    return record?.blob ?? null;
  }

  async getBlobMeta(hash: string): Promise<StoredBlobMeta | null> {
    if (!hash) return null;
    const db = await this.openDb();
    if (!db) {
      return this.fallbackBlobStore!.getBlobMeta(hash);
    }

    const tx = db.transaction(BLOBS_STORE_NAME, 'readonly');
    const store = tx.objectStore(BLOBS_STORE_NAME);
    const record = (await requestToPromise(store.get(hash))) as StoredBlobEntry | undefined;
    if (!record) return null;
    const { blob: _blob, ...meta } = record;
    return { ...meta };
  }

  async hasBlob(hash: string): Promise<boolean> {
    if (!hash) return false;
    const db = await this.openDb();
    if (!db) {
      return this.fallbackBlobStore!.hasBlob(hash);
    }

    const tx = db.transaction(BLOBS_STORE_NAME, 'readonly');
    const store = tx.objectStore(BLOBS_STORE_NAME);
    if (typeof store.getKey === 'function') {
      const key = await requestToPromise(store.getKey(hash));
      return key !== undefined;
    }
    const count = await requestToPromise(store.count(hash));
    return count > 0;
  }

  async deleteBlob(hash: string): Promise<void> {
    if (!hash) return;
    const db = await this.openDb();
    if (!db) {
      return this.fallbackBlobStore!.deleteBlob(hash);
    }

    const tx = db.transaction(BLOBS_STORE_NAME, 'readwrite');
    const store = tx.objectStore(BLOBS_STORE_NAME);
    store.delete(hash);
    await transactionComplete(tx);
  }

  async listBlobHashes(): Promise<string[]> {
    const db = await this.openDb();
    if (!db) {
      return this.fallbackBlobStore!.listBlobHashes();
    }

    const tx = db.transaction(BLOBS_STORE_NAME, 'readonly');
    const store = tx.objectStore(BLOBS_STORE_NAME);
    const keys = await requestToPromise(store.getAllKeys());
    return keys.map((k) => String(k));
  }

  async close(): Promise<void> {
    this.savedAtlasNodeCache.clear();
    if (!this.dbPromise) {
      return;
    }
    try {
      const db = await this.dbPromise;
      db.close();
    } catch {
      // Ignore close errors
    } finally {
      this.dbPromise = null;
    }
  }
}
