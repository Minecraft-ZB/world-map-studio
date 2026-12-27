import { shareIdenticalLayers } from '../engine/streetLayoutRef';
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

function extractNativeErrorName(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const name = (err as { name?: unknown }).name;
  return typeof name === 'string' && name.length > 0 ? name : undefined;
}

function createAbortErrorCause(message = 'IndexedDB transaction aborted'): Error {
  if (typeof DOMException === 'function') {
    try {
      return new DOMException(message, 'AbortError');
    } catch {
      // Fallback below
    }
  }
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function createIdbStorageError(
  message: string,
  nativeError?: unknown,
): StorageAdapterError {
  const nativeName = extractNativeErrorName(nativeError);
  const details =
    nativeError !== undefined && nativeError !== null ? nativeError : undefined;
  const formattedMessage =
    nativeName && !message.includes(nativeName)
      ? `${message} (${nativeName})`
      : message;
  const err = new StorageAdapterError('IO_ERROR', formattedMessage, details);
  if (details !== undefined) {
    Object.defineProperty(err, 'cause', {
      value: details,
      writable: true,
      enumerable: false,
      configurable: true,
    });
  }
  return err;
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(
        createIdbStorageError(
          `IndexedDB 请求失败：${request.error?.message ?? '未知错误'}`,
          request.error,
        ),
      );
  });
}

function transactionComplete(
  tx: IDBTransaction,
  getLastRequestError?: () => unknown,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => {
      const nativeErr = tx.error ?? getLastRequestError?.();
      reject(
        createIdbStorageError(
          `IndexedDB 事务失败：${
            (nativeErr as { message?: string } | null | undefined)?.message ?? '未知错误'
          }`,
          nativeErr,
        ),
      );
    };
    tx.onabort = () => {
      const nativeErr =
        tx.error ?? getLastRequestError?.() ?? createAbortErrorCause('IndexedDB 事务已中止');
      reject(
        createIdbStorageError(
          `IndexedDB 事务已中止：${
            (nativeErr as { message?: string } | null | undefined)?.message ?? '事务中止'
          }`,
          nativeErr,
        ),
      );
    };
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
              createIdbStorageError(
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
    const loadedRaw = await new Promise<
      | { kind: 'document'; record: StoredDocumentNodeRecord }
      | { kind: 'atlas-node'; atlasRecord: StoredAtlasManifestRecord; nodeRecord: StoredAtlasNodeRecord }
      | null
    >((resolve, reject) => {
      let settled = false;
      const done = (
        val:
          | { kind: 'document'; record: StoredDocumentNodeRecord }
          | { kind: 'atlas-node'; atlasRecord: StoredAtlasManifestRecord; nodeRecord: StoredAtlasNodeRecord }
          | null,
      ) => {
        if (settled) return;
        settled = true;
        resolve(val);
      };
      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      const req = store.get(id);
      req.onerror = () =>
        fail(
          createIdbStorageError(
            `IndexedDB 读取失败：${req.error?.message ?? '未知错误'}`,
            req.error,
          ),
        );
      req.onsuccess = () => {
        const directRecord = req.result as StoredNodeRecord | undefined;
        if (directRecord && directRecord.recordType === 'document') {
          done({ kind: 'document', record: directRecord });
          return;
        }
        const atlasReq = store.get(atlasManifestKey(id));
        atlasReq.onerror = () =>
          fail(
            createIdbStorageError(
              `IndexedDB 读取图谱清单失败：${atlasReq.error?.message ?? '未知错误'}`,
              atlasReq.error,
            ),
          );
        atlasReq.onsuccess = () => {
          const atlasRecord = atlasReq.result as StoredAtlasManifestRecord | undefined;
          if (!atlasRecord || atlasRecord.recordType !== 'atlas-manifest') {
            done(null);
            return;
          }
          const preferredNodeId =
            atlasRecord.manifest.activeNodeId || atlasRecord.manifest.rootNodeId;
          const nodeReq = store.get(atlasNodeKey(id, preferredNodeId));
          nodeReq.onerror = () =>
            fail(
              createIdbStorageError(
                `IndexedDB 读取图谱节点失败：${nodeReq.error?.message ?? '未知错误'}`,
                nodeReq.error,
              ),
            );
          nodeReq.onsuccess = () => {
            const nodeRecord = nodeReq.result as StoredAtlasNodeRecord | undefined;
            if (nodeRecord && nodeRecord.recordType === 'atlas-node') {
              done({ kind: 'atlas-node', atlasRecord, nodeRecord });
              return;
            }
            if (preferredNodeId !== atlasRecord.manifest.rootNodeId) {
              const rootReq = store.get(atlasNodeKey(id, atlasRecord.manifest.rootNodeId));
              rootReq.onerror = () =>
                fail(
                  createIdbStorageError(
                    `IndexedDB 读取图谱根节点失败：${rootReq.error?.message ?? '未知错误'}`,
                    rootReq.error,
                  ),
                );
              rootReq.onsuccess = () => {
                const rootRec = rootReq.result as StoredAtlasNodeRecord | undefined;
                if (rootRec && rootRec.recordType === 'atlas-node') {
                  done({ kind: 'atlas-node', atlasRecord, nodeRecord: rootRec });
                } else {
                  done(null);
                }
              };
              return;
            }
            done(null);
          };
        };
      };
    });

    if (loadedRaw?.kind === 'document') {
      const checked = validateDocument(loadedRaw.record.document);
      if (!checked.ok) {
        throw new StorageAdapterError(
          'INVALID_DOCUMENT',
          `本地草稿 "${id}" 数据损坏，未能通过 Schema 校验。`,
          checked.errors,
        );
      }
      return {
        document: cloneDocument(checked.document),
        revision: loadedRaw.record.revision,
      };
    }

    if (loadedRaw?.kind === 'atlas-node') {
      const checked = validateDocument(loadedRaw.nodeRecord.document);
      if (!checked.ok) {
        throw new StorageAdapterError(
          'INVALID_DOCUMENT',
          `图谱 "${id}" 节点文档数据损坏，未能通过 Schema 校验。`,
          checked.errors,
        );
      }
      return {
        document: cloneDocument(checked.document),
        revision: loadedRaw.atlasRecord.revision,
      };
    }

    throw new StorageAdapterError('NOT_FOUND', `未找到 ID 为 "${id}" 的本地草稿。`);
  }

  async save(
    document: MapDocumentV1,
    options?: { expectedRevision?: string },
  ): Promise<{ id: string; revision: string; updatedAt: string }> {
    // Perform ALL heavy validation & summary preparation strictly BEFORE opening any `readwrite` tx.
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
    const updatedAt = cleanDoc.meta.updatedAt;
    const prebuiltSummaryBase = buildMapSummary(cleanDoc, '');
    const expectedRevision = options?.expectedRevision;

    // Chain `getReq.onsuccess` -> synchronous `put` directly inside the IDB callback with ZERO `await`
    // inside the `'readwrite'` transaction so Chrome/Safari/Firefox never auto-commit mid-save.
    const tx = db.transaction([NODES_STORE_NAME, SUMMARIES_STORE_NAME], 'readwrite');
    const nodesStore = tx.objectStore(NODES_STORE_NAME);
    const summariesStore = tx.objectStore(SUMMARIES_STORE_NAME);

    return await new Promise<{ id: string; revision: string; updatedAt: string }>(
      (resolve, reject) => {
        let settled = false;
        let resultPayload: { id: string; revision: string; updatedAt: string } | null = null;
        let conflictError: StorageAdapterError | null = null;
        let lastRequestError: unknown = null;

        const fail = (err: unknown) => {
          if (settled) return;
          settled = true;
          reject(err);
        };

        tx.oncomplete = () => {
          if (settled) return;
          settled = true;
          if (resultPayload) {
            resolve(resultPayload);
          } else {
            reject(
              createIdbStorageError(
                'IndexedDB 事务在写入完成前提前结束',
                tx.error ?? lastRequestError,
              ),
            );
          }
        };
        tx.onerror = () => {
          const nativeErr = tx.error ?? lastRequestError;
          fail(
            conflictError ??
              createIdbStorageError(
                `IndexedDB 事务失败：${
                  (nativeErr as { message?: string } | null | undefined)?.message ?? '未知错误'
                }`,
                nativeErr,
              ),
          );
        };
        tx.onabort = () => {
          const nativeErr =
            tx.error ?? lastRequestError ?? createAbortErrorCause('IndexedDB 事务已中止');
          fail(
            conflictError ??
              createIdbStorageError(
                `IndexedDB 事务已中止：${
                  (nativeErr as { message?: string } | null | undefined)?.message ?? '事务中止'
                }`,
                nativeErr,
              ),
          );
        };

        const getReq = nodesStore.get(id);
        getReq.onerror = () => {
          lastRequestError = getReq.error;
          fail(
            createIdbStorageError(
              `IndexedDB 读取失败：${getReq.error?.message ?? '未知错误'}`,
              getReq.error,
            ),
          );
        };
        getReq.onsuccess = () => {
          if (settled) return;
          try {
            const existingRaw = getReq.result as StoredNodeRecord | undefined;
            const existing =
              existingRaw && existingRaw.recordType === 'document' ? existingRaw : undefined;

            if (
              expectedRevision !== undefined &&
              existing &&
              existing.revision !== expectedRevision
            ) {
              conflictError = new StorageAdapterError(
                'REVISION_CONFLICT',
                `本地草稿 "${id}" 版本冲突：期望 ${expectedRevision}，实际为 ${existing.revision}。`,
                { expectedRevision, actualRevision: existing.revision },
              );
              try {
                tx.abort();
              } catch {
                // Ignore abort errors if transaction already finished
              }
              fail(conflictError);
              return;
            }

            if (expectedRevision !== undefined && !existing) {
              conflictError = new StorageAdapterError(
                'REVISION_CONFLICT',
                `本地草稿 "${id}" 不存在，无法匹配期望版本 ${expectedRevision}。`,
                { expectedRevision, actualRevision: null },
              );
              try {
                tx.abort();
              } catch {
                // Ignore abort errors if transaction already finished
              }
              fail(conflictError);
              return;
            }

            const nextVersion = existing ? existing.version + 1 : 1;
            const revision = `rev_${nextVersion}`;
            const nodeRecord: StoredDocumentNodeRecord = {
              id,
              recordType: 'document',
              document: shareIdenticalLayers(cleanDoc),
              revision,
              version: nextVersion,
              updatedAt,
            };
            const summaryRecord: StoredSummaryRecord = {
              id,
              recordType: 'document',
              summary: { ...prebuiltSummaryBase, revision },
              revision,
              version: nextVersion,
              updatedAt,
            };

            resultPayload = { id, revision, updatedAt };
            const nodePutReq = nodesStore.put(nodeRecord);
            if (nodePutReq) {
              nodePutReq.onerror = () => {
                if (nodePutReq.error) lastRequestError = nodePutReq.error;
              };
            }
            const summaryPutReq = summariesStore.put(summaryRecord);
            if (summaryPutReq) {
              summaryPutReq.onerror = () => {
                if (summaryPutReq.error) lastRequestError = summaryPutReq.error;
              };
            }
          } catch (syncErr) {
            try {
              tx.abort();
            } catch {
              // Ignore abort errors
            }
            fail(
              syncErr instanceof StorageAdapterError
                ? syncErr
                : createIdbStorageError(
                    `IndexedDB 写入失败：${syncErr instanceof Error ? syncErr.message : String(syncErr)}`,
                    syncErr,
                  ),
            );
          }
        };
      },
    );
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

    // Zero cross-`await` hops inside `'readwrite'` tx: chain every IDB callback synchronously.
    const tx = db.transaction(
      [NODES_STORE_NAME, SUMMARIES_STORE_NAME, BLOBS_STORE_NAME],
      'readwrite',
    );
    const nodesStore = tx.objectStore(NODES_STORE_NAME);
    const summariesStore = tx.objectStore(SUMMARIES_STORE_NAME);
    const blobsStore = tx.objectStore(BLOBS_STORE_NAME);

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let lastRequestError: unknown = null;
      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      tx.oncomplete = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      tx.onerror = () => {
        const nativeErr = tx.error ?? lastRequestError;
        fail(
          createIdbStorageError(
            `IndexedDB 删除事务失败：${
              (nativeErr as { message?: string } | null | undefined)?.message ?? '未知错误'
            }`,
            nativeErr,
          ),
        );
      };
      tx.onabort = () => {
        const nativeErr =
          tx.error ?? lastRequestError ?? createAbortErrorCause('IndexedDB 删除事务已中止');
        fail(
          createIdbStorageError(
            `IndexedDB 删除事务已中止：${
              (nativeErr as { message?: string } | null | undefined)?.message ?? '事务中止'
            }`,
            nativeErr,
          ),
        );
      };

      nodesStore.delete(id);
      summariesStore.delete(id);

      const atlasGetReq = nodesStore.get(atlasManifestKey(id));
      atlasGetReq.onerror = () => {
        lastRequestError = atlasGetReq.error;
      };
      atlasGetReq.onsuccess = () => {
        if (settled) return;
        try {
          const atlasRec = atlasGetReq.result as StoredAtlasManifestRecord | undefined;
          if (atlasRec && atlasRec.recordType === 'atlas-manifest') {
            nodesStore.delete(atlasManifestKey(id));
            for (const nodeId of atlasRec.nodeIds) {
              nodesStore.delete(atlasNodeKey(id, nodeId));
            }
          }

          const remainingReq = nodesStore.getAll();
          remainingReq.onerror = () => {
            lastRequestError = remainingReq.error;
          };
          remainingReq.onsuccess = () => {
            if (settled) return;
            try {
              const remainingNodes = (remainingReq.result ?? []) as StoredNodeRecord[];
              const referencedHashes = new Set<string>();
              for (let i = 0; i < remainingNodes.length; i += 1) {
                const rec = remainingNodes[i];
                if (!rec) continue;
                if (rec.recordType === 'document' || rec.recordType === 'atlas-node') {
                  collectDocumentBlobHashes(rec.document, referencedHashes);
                }
              }

              const keysReq = blobsStore.getAllKeys();
              keysReq.onerror = () => {
                lastRequestError = keysReq.error;
              };
              keysReq.onsuccess = () => {
                if (settled) return;
                try {
                  const allBlobKeys = keysReq.result ?? [];
                  for (let i = 0; i < allBlobKeys.length; i += 1) {
                    const hashKey = String(allBlobKeys[i]);
                    if (!referencedHashes.has(hashKey)) {
                      blobsStore.delete(allBlobKeys[i]);
                    }
                  }
                } catch (syncErr) {
                  try {
                    tx.abort();
                  } catch {
                    // Ignore abort errors
                  }
                  fail(
                    createIdbStorageError(
                      `清理孤儿资产失败：${syncErr instanceof Error ? syncErr.message : String(syncErr)}`,
                      syncErr,
                    ),
                  );
                }
              };
            } catch (syncErr) {
              try {
                tx.abort();
              } catch {
                // Ignore abort errors
              }
              fail(
                createIdbStorageError(
                  `扫描引用资产失败：${syncErr instanceof Error ? syncErr.message : String(syncErr)}`,
                  syncErr,
                ),
              );
            }
          };
        } catch (syncErr) {
          try {
            tx.abort();
          } catch {
            // Ignore abort errors
          }
          fail(
            createIdbStorageError(
              `删除图谱记录失败：${syncErr instanceof Error ? syncErr.message : String(syncErr)}`,
              syncErr,
            ),
          );
        }
      };
    });
  }

  private async garbageCollectOrphanBlobsFallback(
    protectedHashes?: ReadonlySet<string>,
  ): Promise<string[]> {
    if (!this.fallbackBlobStore) return [];
    const referencedHashes = new Set<string>();
    if (protectedHashes) {
      for (const h of protectedHashes) {
        if (h) referencedHashes.add(h);
      }
    }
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
   *
   * Optional `protectedHashes` preserves in-memory / unsaved backdrop & tile hashes so
   * background GC never races with debounced autosave or live backdrop swaps.
   */
  async garbageCollectOrphanBlobs(
    protectedHashes?: ReadonlySet<string>,
  ): Promise<string[]> {
    const db = await this.openDb();
    if (!db) {
      return this.garbageCollectOrphanBlobsFallback(protectedHashes);
    }

    const tx = db.transaction([NODES_STORE_NAME, BLOBS_STORE_NAME], 'readwrite');
    const nodesStore = tx.objectStore(NODES_STORE_NAME);
    const blobsStore = tx.objectStore(BLOBS_STORE_NAME);

    return await new Promise<string[]>((resolve, reject) => {
      let settled = false;
      let lastRequestError: unknown = null;
      const deleted: string[] = [];

      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      tx.oncomplete = () => {
        if (settled) return;
        settled = true;
        resolve(deleted);
      };
      tx.onerror = () => {
        const nativeErr = tx.error ?? lastRequestError;
        fail(
          createIdbStorageError(
            `IndexedDB 孤儿资产清理事务失败：${
              (nativeErr as { message?: string } | null | undefined)?.message ?? '未知错误'
            }`,
            nativeErr,
          ),
        );
      };
      tx.onabort = () => {
        const nativeErr =
          tx.error ?? lastRequestError ?? createAbortErrorCause('IndexedDB 孤儿资产清理事务已中止');
        fail(
          createIdbStorageError(
            `IndexedDB 孤儿资产清理事务已中止：${
              (nativeErr as { message?: string } | null | undefined)?.message ?? '事务中止'
            }`,
            nativeErr,
          ),
        );
      };

      const nodesReq = nodesStore.getAll();
      nodesReq.onerror = () => {
        lastRequestError = nodesReq.error;
      };
      nodesReq.onsuccess = () => {
        if (settled) return;
        try {
          const remainingNodes = (nodesReq.result ?? []) as StoredNodeRecord[];
          const referencedHashes = new Set<string>();
          if (protectedHashes) {
            for (const h of protectedHashes) {
              if (h) referencedHashes.add(h);
            }
          }
          for (let i = 0; i < remainingNodes.length; i += 1) {
            const rec = remainingNodes[i];
            if (!rec) continue;
            if (rec.recordType === 'document' || rec.recordType === 'atlas-node') {
              collectDocumentBlobHashes(rec.document, referencedHashes);
            }
          }

          const keysReq = blobsStore.getAllKeys();
          keysReq.onerror = () => {
            lastRequestError = keysReq.error;
          };
          keysReq.onsuccess = () => {
            if (settled) return;
            try {
              const allBlobKeys = keysReq.result ?? [];
              for (let i = 0; i < allBlobKeys.length; i += 1) {
                const hashKey = String(allBlobKeys[i]);
                if (!referencedHashes.has(hashKey)) {
                  blobsStore.delete(allBlobKeys[i]);
                  deleted.push(hashKey);
                }
              }
            } catch (syncErr) {
              try {
                tx.abort();
              } catch {
                // Ignore abort errors
              }
              fail(
                createIdbStorageError(
                  `删除孤儿资产失败：${syncErr instanceof Error ? syncErr.message : String(syncErr)}`,
                  syncErr,
                ),
              );
            }
          };
        } catch (syncErr) {
          try {
            tx.abort();
          } catch {
            // Ignore abort errors
          }
          fail(
            createIdbStorageError(
              `扫描孤儿资产引用失败：${syncErr instanceof Error ? syncErr.message : String(syncErr)}`,
              syncErr,
            ),
          );
        }
      };
    });
  }

  /* ---- Atlas Multi-Node Persistence API ---- */

  async saveAtlas(
    manifest: AtlasManifest,
    docsByNodeId: Record<string, MapDocumentV1>,
  ): Promise<{ atlasId: string; nodeCount: number; updatedAt: string }> {
    // Perform ALL validation & summary pre-computation strictly BEFORE opening any `readwrite` tx.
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

    // Verify all skipped nodes are still persisted in IndexedDB; if any were externally removed, validate them now
    // BEFORE opening the `'readwrite'` transaction.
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

    // Pre-build all records & summary metadata BEFORE opening `'readwrite'` tx.
    const nextNodeIdSet = new Set(nodeIds);
    const dirtyIds = Object.keys(dirtyValidatedDocs);
    const dirtyNodeRecords: StoredAtlasNodeRecord[] = new Array(dirtyIds.length);
    for (let i = 0; i < dirtyIds.length; i += 1) {
      const nodeId = dirtyIds[i];
      const doc = dirtyValidatedDocs[nodeId];
      dirtyNodeRecords[i] = {
        id: atlasNodeKey(atlasId, nodeId),
        recordType: 'atlas-node',
        atlasId,
        nodeId,
        document: shareIdenticalLayers(doc),
        updatedAt: doc.meta.updatedAt,
      };
    }

    const summaryDocsLookup: Record<string, MapDocumentV1> = needFullWrite
      ? dirtyValidatedDocs
      : { ...docsByNodeId, ...dirtyValidatedDocs };
    const prebuiltSummaryBase = buildAtlasSummary(cleanManifest, summaryDocsLookup, '');

    const tx = db.transaction([NODES_STORE_NAME, SUMMARIES_STORE_NAME], 'readwrite');
    const nodesStore = tx.objectStore(NODES_STORE_NAME);
    const summariesStore = tx.objectStore(SUMMARIES_STORE_NAME);

    // Zero cross-`await` hops inside `'readwrite'` tx: chain `getReq.onsuccess` -> synchronous `put`/`delete`.
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let lastRequestError: unknown = null;
      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      tx.oncomplete = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      tx.onerror = () => {
        const nativeErr = tx.error ?? lastRequestError;
        fail(
          createIdbStorageError(
            `IndexedDB 图谱保存事务失败：${
              (nativeErr as { message?: string } | null | undefined)?.message ?? '未知错误'
            }`,
            nativeErr,
          ),
        );
      };
      tx.onabort = () => {
        const nativeErr =
          tx.error ?? lastRequestError ?? createAbortErrorCause('IndexedDB 图谱保存事务已中止');
        fail(
          createIdbStorageError(
            `IndexedDB 图谱保存事务已中止：${
              (nativeErr as { message?: string } | null | undefined)?.message ?? '事务中止'
            }`,
            nativeErr,
          ),
        );
      };

      const manifestKey = atlasManifestKey(atlasId);
      const getReq = nodesStore.get(manifestKey);
      getReq.onerror = () => {
        lastRequestError = getReq.error;
        fail(
          createIdbStorageError(
            `IndexedDB 读取图谱清单失败：${getReq.error?.message ?? '未知错误'}`,
            getReq.error,
          ),
        );
      };
      getReq.onsuccess = () => {
        if (settled) return;
        try {
          const existingAtlas = getReq.result as StoredAtlasManifestRecord | undefined;

          // Remove stale node shells that were dropped since the last save
          if (existingAtlas && existingAtlas.recordType === 'atlas-manifest') {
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
            id: manifestKey,
            recordType: 'atlas-manifest',
            atlasId,
            manifest: cleanManifest,
            nodeIds,
            revision,
            version: nextVersion,
            updatedAt: cleanManifest.updatedAt,
          };
          const manifestPutReq = nodesStore.put(manifestRecord);
          if (manifestPutReq) {
            manifestPutReq.onerror = () => {
              if (manifestPutReq.error) lastRequestError = manifestPutReq.error;
            };
          }

          // Write ONLY dirty / newly added nodes (skip unchanged heavy nodes to avoid main-thread stalls)
          for (let i = 0; i < dirtyNodeRecords.length; i += 1) {
            const nodePutReq = nodesStore.put(dirtyNodeRecords[i]);
            if (nodePutReq) {
              nodePutReq.onerror = () => {
                if (nodePutReq.error) lastRequestError = nodePutReq.error;
              };
            }
          }

          const summaryRecord: StoredSummaryRecord = {
            id: atlasId,
            recordType: 'atlas',
            summary: { ...prebuiltSummaryBase, revision },
            revision,
            version: nextVersion,
            updatedAt: cleanManifest.updatedAt,
            atlasId,
            nodeCount: nodeIds.length,
          };
          const summaryPutReq = summariesStore.put(summaryRecord);
          if (summaryPutReq) {
            summaryPutReq.onerror = () => {
              if (summaryPutReq.error) lastRequestError = summaryPutReq.error;
            };
          }
        } catch (syncErr) {
          try {
            tx.abort();
          } catch {
            // Ignore abort errors
          }
          fail(
            syncErr instanceof StorageAdapterError
              ? syncErr
              : createIdbStorageError(
                  `IndexedDB 图谱写入失败：${syncErr instanceof Error ? syncErr.message : String(syncErr)}`,
                  syncErr,
                ),
          );
        }
      };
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

    // Read manifest + all child nodes inside one `'readonly'` tx with zero validation mid-tx.
    const tx = db.transaction(NODES_STORE_NAME, 'readonly');
    const nodesStore = tx.objectStore(NODES_STORE_NAME);
    const rawAtlas = await new Promise<{
      manifestRecord: StoredAtlasManifestRecord;
      rawNodeRecords: Array<{ nodeId: string; record: StoredAtlasNodeRecord | undefined }>;
    } | null>((resolve, reject) => {
      let settled = false;
      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      const manifestReq = nodesStore.get(atlasManifestKey(atlasId));
      manifestReq.onerror = () =>
        fail(
          createIdbStorageError(
            `IndexedDB 读取图谱清单失败：${manifestReq.error?.message ?? '未知错误'}`,
            manifestReq.error,
          ),
        );
      manifestReq.onsuccess = () => {
        const manifestRecord = manifestReq.result as StoredAtlasManifestRecord | undefined;
        if (!manifestRecord || manifestRecord.recordType !== 'atlas-manifest') {
          if (!settled) {
            settled = true;
            resolve(null);
          }
          return;
        }
        const ids = manifestRecord.nodeIds ?? [];
        if (ids.length === 0) {
          if (!settled) {
            settled = true;
            resolve({ manifestRecord, rawNodeRecords: [] });
          }
          return;
        }
        const rawNodeRecords: Array<{ nodeId: string; record: StoredAtlasNodeRecord | undefined }> =
          new Array(ids.length);
        let remaining = ids.length;
        for (let i = 0; i < ids.length; i += 1) {
          const nodeId = ids[i];
          const nodeReq = nodesStore.get(atlasNodeKey(atlasId, nodeId));
          nodeReq.onerror = () =>
            fail(
              createIdbStorageError(
                `IndexedDB 读取图谱节点失败：${nodeReq.error?.message ?? '未知错误'}`,
                nodeReq.error,
              ),
            );
          nodeReq.onsuccess = () => {
            rawNodeRecords[i] = {
              nodeId,
              record: nodeReq.result as StoredAtlasNodeRecord | undefined,
            };
            remaining -= 1;
            if (remaining === 0 && !settled) {
              settled = true;
              resolve({ manifestRecord, rawNodeRecords });
            }
          };
        }
      };
    });

    if (!rawAtlas) {
      return null;
    }

    const manifestChecked = validateAtlasManifest(rawAtlas.manifestRecord.manifest);
    if (!manifestChecked.ok) {
      throw new StorageAdapterError(
        'INVALID_DOCUMENT',
        `本地图谱清单 "${atlasId}" 数据损坏，未能通过校验。`,
        manifestChecked.errors,
      );
    }

    const nodes: Record<string, MapDocumentV1> = {};
    for (const { nodeId, record: nodeRec } of rawAtlas.rawNodeRecords) {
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

    let lastRequestError: unknown = null;
    const putReq = store.put(record);
    if (putReq) {
      putReq.onerror = () => {
        if (putReq.error) lastRequestError = putReq.error;
      };
    }
    await transactionComplete(tx, () => lastRequestError);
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
    let lastRequestError: unknown = null;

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
      const putReq = store.put(record);
      if (putReq) {
        putReq.onerror = () => {
          if (putReq.error) lastRequestError = putReq.error;
        };
      }
    }

    await transactionComplete(tx, () => lastRequestError);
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
