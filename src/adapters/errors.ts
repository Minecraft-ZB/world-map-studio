/**
 * World Map Studio — Shared Storage & Asset Adapter Errors and Helpers
 *
 * Pure TypeScript, zero React dependencies.
 */

import type { MapDocumentV1, MapSummary } from '../schema';

export type StorageAdapterErrorCode =
  | 'NOT_FOUND'
  | 'REVISION_CONFLICT'
  | 'INVALID_DOCUMENT'
  | 'UNSUPPORTED_ENVIRONMENT'
  | 'QUOTA_EXCEEDED'
  | 'IO_ERROR'
  | 'FILE_CANCELLED'
  | 'FILE_TOO_LARGE'
  | 'INVALID_FILE_TYPE'
  | 'INVALID_ASSET';

export class StorageAdapterError extends Error {
  readonly code: StorageAdapterErrorCode;
  readonly details?: unknown;

  constructor(code: StorageAdapterErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'StorageAdapterError';
    this.code = code;
    this.details = details;
  }
}

export function cloneDocument<T>(value: T): T {
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(value);
    } catch {
      // Fall back to JSON clone for non-cloneable wrappers
    }
  }
  return JSON.parse(JSON.stringify(value)) as T;
}

export function buildMapSummary(document: MapDocumentV1, revision: string): MapSummary {
  return {
    id: document.meta.id,
    title: document.meta.title,
    updatedAt: document.meta.updatedAt,
    createdAt: document.meta.createdAt,
    seed: document.generator.seed,
    themeId: document.view.themeId,
    tags: [...document.meta.tags],
    revision,
  };
}

export function filterAndPaginateSummaries(
  summaries: readonly MapSummary[],
  query?: { search?: string; limit?: number; cursor?: string },
): { items: MapSummary[]; nextCursor?: string } {
  const search = query?.search?.trim().toLowerCase() ?? '';

  let filtered = [...summaries];
  if (search) {
    filtered = filtered.filter((item) => {
      if (item.title.toLowerCase().includes(search)) return true;
      if (item.id.toLowerCase().includes(search)) return true;
      if (item.seed && item.seed.toLowerCase().includes(search)) return true;
      if (item.tags?.some((tag) => tag.toLowerCase().includes(search))) return true;
      return false;
    });
  }

  filtered.sort((a, b) => {
    const timeDiff = b.updatedAt.localeCompare(a.updatedAt);
    if (timeDiff !== 0) return timeDiff;
    return a.id.localeCompare(b.id);
  });

  const rawOffset = query?.cursor ? Number.parseInt(query.cursor, 10) : 0;
  const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? rawOffset : 0;
  const rawLimit = query?.limit ?? 50;
  const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.floor(rawLimit) : 50;

  const items = filtered.slice(offset, offset + limit);
  const nextOffset = offset + items.length;
  if (nextOffset < filtered.length) {
    return { items, nextCursor: String(nextOffset) };
  }
  return { items };
}
