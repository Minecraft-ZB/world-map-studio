/**
 * World Map Studio — IndexedDB Multi-Draft Local Storage Adapter
 *
 * Pure TypeScript, zero React dependencies.
 * Provides browser-native offline persistence for multiple world map drafts without
 * LocalStorage's 5MB ceiling. Gracefully falls back to `MemoryStorageAdapter` (or
 * throws a structured `UNSUPPORTED_ENVIRONMENT` error when configured) in headless
 * environments such as Node or restricted private-browsing contexts.
 */

import {
  validateDocument,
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

export interface IndexedDbStorageOptions {
  dbName?: string;
  storeName?: string;
  /** When true (default), gracefully degrades to in-memory storage if IndexedDB is unavailable. */
  fallbackToMemory?: boolean;
  /** Injectable IDBFactory for custom runtimes or tests. */
  indexedDb?: IDBFactory | null;
}

interface StoredIdbRecord {
  id: string;
  document: MapDocumentV1;
  revision: string;
  version: number;
  updatedAt: string;
}

const DEFAULT_DB_NAME = 'world-map-studio';
const DEFAULT_STORE_NAME = 'maps';
const DB_VERSION = 1;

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

export class IndexedDbStorageAdapter implements StorageAdapter {
  readonly name = 'indexeddb';
  readonly capabilities: StorageCapabilities = {
    list: true,
    delete: true,
    revisions: true,
    offline: true,
  };

  private readonly dbName: string;
  private readonly storeName: string;
  private readonly fallbackToMemory: boolean;
  private readonly idbFactory: IDBFactory | null;

  private dbPromise: Promise<IDBDatabase> | null = null;
  private fallbackAdapter: MemoryStorageAdapter | null = null;

  constructor(options: IndexedDbStorageOptions = {}) {
    this.dbName = options.dbName ?? DEFAULT_DB_NAME;
    this.storeName = options.storeName ?? DEFAULT_STORE_NAME;
    this.fallbackToMemory = options.fallbackToMemory !== false;
    this.idbFactory = detectIndexedDb(options.indexedDb);

    if (!this.idbFactory && this.fallbackToMemory) {
      this.fallbackAdapter = new MemoryStorageAdapter();
    }
  }

  /** Returns true when IndexedDB is unavailable and the adapter has degraded to in-memory storage. */
  isFallbackActive(): boolean {
    return this.fallbackAdapter !== null;
  }

  private activateFallbackOrThrow(reason: string): MemoryStorageAdapter {
    if (this.fallbackToMemory) {
      if (!this.fallbackAdapter) {
        this.fallbackAdapter = new MemoryStorageAdapter();
      }
      return this.fallbackAdapter;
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
            if (!db.objectStoreNames.contains(this.storeName)) {
              const store = db.createObjectStore(this.storeName, { keyPath: 'id' });
              store.createIndex('updatedAt', 'updatedAt', { unique: false });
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

  async list(query?: {
    search?: string;
    limit?: number;
    cursor?: string;
  }): Promise<{ items: MapSummary[]; nextCursor?: string }> {
    const db = await this.openDb();
    if (!db) {
      return this.fallbackAdapter!.list(query);
    }

    const tx = db.transaction(this.storeName, 'readonly');
    const store = tx.objectStore(this.storeName);
    const records = (await requestToPromise(store.getAll())) as StoredIdbRecord[];

    const summaries: MapSummary[] = [];
    for (const record of records) {
      if (record && record.document && record.document.meta) {
        summaries.push(buildMapSummary(record.document, record.revision));
      }
    }
    return filterAndPaginateSummaries(summaries, query);
  }

  async load(id: string): Promise<{ document: MapDocumentV1; revision: string }> {
    const db = await this.openDb();
    if (!db) {
      return this.fallbackAdapter!.load(id);
    }

    const tx = db.transaction(this.storeName, 'readonly');
    const store = tx.objectStore(this.storeName);
    const record = (await requestToPromise(store.get(id))) as StoredIdbRecord | undefined;

    if (!record) {
      throw new StorageAdapterError('NOT_FOUND', `未找到 ID 为 "${id}" 的本地草稿。`);
    }

    const checked = validateDocument(record.document);
    if (!checked.ok) {
      throw new StorageAdapterError(
        'INVALID_DOCUMENT',
        `本地草稿 "${id}" 数据损坏，未能通过 Schema 校验。`,
        checked.errors,
      );
    }

    return {
      document: cloneDocument(checked.document),
      revision: record.revision,
    };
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

    const cleanDoc = cloneDocument(checked.document);
    const id = cleanDoc.meta.id;

    const tx = db.transaction(this.storeName, 'readwrite');
    const store = tx.objectStore(this.storeName);
    const existing = (await requestToPromise(store.get(id))) as StoredIdbRecord | undefined;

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
    const record: StoredIdbRecord = {
      id,
      document: cleanDoc,
      revision,
      version: nextVersion,
      updatedAt: cleanDoc.meta.updatedAt,
    };

    store.put(record);
    await transactionComplete(tx);

    return {
      id,
      revision,
      updatedAt: cleanDoc.meta.updatedAt,
    };
  }

  async delete(id: string): Promise<void> {
    const db = await this.openDb();
    if (!db) {
      return this.fallbackAdapter!.delete(id);
    }

    const tx = db.transaction(this.storeName, 'readwrite');
    const store = tx.objectStore(this.storeName);
    store.delete(id);
    await transactionComplete(tx);
  }

  async close(): Promise<void> {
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
