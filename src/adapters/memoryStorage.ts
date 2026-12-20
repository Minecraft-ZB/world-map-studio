/**
 * World Map Studio — In-Memory Storage Adapter
 *
 * Pure TypeScript, zero React / DOM dependencies.
 * Ideal for unit tests, sandboxed embeds, and graceful fallback when IndexedDB is unavailable.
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

interface MemoryStoredRecord {
  document: MapDocumentV1;
  revision: string;
  version: number;
}

export class MemoryStorageAdapter implements StorageAdapter {
  readonly name = 'memory';
  readonly capabilities: StorageCapabilities = {
    list: true,
    delete: true,
    revisions: true,
    offline: true,
  };

  private readonly records = new Map<string, MemoryStoredRecord>();

  constructor(initialDocuments?: readonly MapDocumentV1[]) {
    if (initialDocuments) {
      for (const doc of initialDocuments) {
        const checked = validateDocument(doc);
        if (!checked.ok) {
          throw new StorageAdapterError(
            'INVALID_DOCUMENT',
            `初始化文档 "${String((doc as Partial<MapDocumentV1>)?.meta?.id ?? 'unknown')}" 校验失败。`,
            checked.errors,
          );
        }
        this.records.set(checked.document.meta.id, {
          document: cloneDocument(checked.document),
          revision: 'rev_1',
          version: 1,
        });
      }
    }
  }

  async list(query?: {
    search?: string;
    limit?: number;
    cursor?: string;
  }): Promise<{ items: MapSummary[]; nextCursor?: string }> {
    const summaries: MapSummary[] = [];
    for (const record of this.records.values()) {
      summaries.push(buildMapSummary(record.document, record.revision));
    }
    return filterAndPaginateSummaries(summaries, query);
  }

  async load(id: string): Promise<{ document: MapDocumentV1; revision: string }> {
    const record = this.records.get(id);
    if (!record) {
      throw new StorageAdapterError('NOT_FOUND', `未找到 ID 为 "${id}" 的地图草稿。`);
    }
    return {
      document: cloneDocument(record.document),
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

    const cleanDoc = cloneDocument(checked.document);
    const id = cleanDoc.meta.id;
    const existing = this.records.get(id);

    if (
      options?.expectedRevision !== undefined &&
      existing &&
      existing.revision !== options.expectedRevision
    ) {
      throw new StorageAdapterError(
        'REVISION_CONFLICT',
        `地图 "${id}" 版本冲突：期望 ${options.expectedRevision}，实际为 ${existing.revision}。`,
        { expectedRevision: options.expectedRevision, actualRevision: existing.revision },
      );
    }

    if (options?.expectedRevision !== undefined && !existing) {
      throw new StorageAdapterError(
        'REVISION_CONFLICT',
        `地图 "${id}" 不存在，无法匹配期望版本 ${options.expectedRevision}。`,
        { expectedRevision: options.expectedRevision, actualRevision: null },
      );
    }

    const nextVersion = existing ? existing.version + 1 : 1;
    const revision = `rev_${nextVersion}`;
    this.records.set(id, {
      document: cleanDoc,
      revision,
      version: nextVersion,
    });

    return {
      id,
      revision,
      updatedAt: cleanDoc.meta.updatedAt,
    };
  }

  async delete(id: string): Promise<void> {
    this.records.delete(id);
  }

  clear(): void {
    this.records.clear();
  }

  size(): number {
    return this.records.size;
  }
}
