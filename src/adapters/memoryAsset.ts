/**
 * World Map Studio — In-Memory Asset Adapter Skeleton
 *
 * Pure TypeScript, zero React dependencies.
 * Implements `AssetAdapter` for local browser sessions and tests, providing a clean
 * inversion-of-control boundary for external image hosts / object storage backends.
 */

import type { AssetAdapter, AssetRef } from '../schema';
import { StorageAdapterError } from './errors';

export const ALLOWED_ASSET_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

const DEFAULT_MAX_ASSET_BYTES = 10 * 1024 * 1024; // 10 MB

export interface MemoryAssetAdapterOptions {
  /** Maximum permitted asset size in bytes (default 10MB). */
  maxBytes?: number;
  /** Prefer base64 data URLs instead of `blob:` object URLs (useful for headless tests). */
  preferDataUrl?: boolean;
}

interface StoredAssetEntry {
  ref: AssetRef;
  blob: Blob;
  objectUrl?: string;
}

function fnv1aHex(bytes: Uint8Array): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i += 1) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

export class MemoryAssetAdapter implements AssetAdapter {
  readonly name = 'memory-asset';

  private readonly maxBytes: number;
  private readonly preferDataUrl: boolean;
  private readonly assets = new Map<string, StoredAssetEntry>();
  private counter = 0;

  constructor(options: MemoryAssetAdapterOptions = {}) {
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_ASSET_BYTES;
    this.preferDataUrl = options.preferDataUrl === true;
  }

  async put(
    file: Blob,
    meta?: { filename?: string; purpose?: 'icon' | 'overlay' | 'thumbnail' },
  ): Promise<AssetRef> {
    if (!file || typeof file.size !== 'number' || file.size <= 0) {
      throw new StorageAdapterError('INVALID_ASSET', '资源文件内容为空，无法上传。');
    }

    if (file.size > this.maxBytes) {
      throw new StorageAdapterError(
        'FILE_TOO_LARGE',
        `资源体积（${file.size} 字节）超出安全上限（${this.maxBytes} 字节）。`,
      );
    }

    const mimeType = (file.type || 'image/png').toLowerCase().trim();
    if (!ALLOWED_ASSET_MIME_TYPES.has(mimeType)) {
      throw new StorageAdapterError(
        'INVALID_ASSET',
        `不支持的资源 MIME 类型 "${mimeType}"，仅允许安全位图格式（PNG/JPEG/WebP/GIF）。`,
      );
    }

    const buffer = await file.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    const hash = `fnv1a_${fnv1aHex(bytes)}_${bytes.length}`;

    this.counter += 1;
    const id = `asset_${this.counter}_${fnv1aHex(bytes)}`;

    const ref: AssetRef = {
      id,
      mimeType,
      filename: meta?.filename,
      purpose: meta?.purpose ?? 'overlay',
      size: bytes.length,
      hash,
    };

    this.assets.set(id, { ref, blob: file });
    return { ...ref };
  }

  async resolveUrl(assetId: string): Promise<string> {
    const entry = this.assets.get(assetId);
    if (!entry) {
      throw new StorageAdapterError('NOT_FOUND', `未找到 ID 为 "${assetId}" 的资源。`);
    }

    if (entry.objectUrl) {
      return entry.objectUrl;
    }

    if (
      !this.preferDataUrl &&
      typeof URL !== 'undefined' &&
      typeof URL.createObjectURL === 'function'
    ) {
      const url = URL.createObjectURL(entry.blob);
      entry.objectUrl = url;
      return url;
    }

    const buffer = await entry.blob.arrayBuffer();
    const base64 = bytesToBase64(new Uint8Array(buffer));
    return `data:${entry.ref.mimeType};base64,${base64}`;
  }

  async delete(assetId: string): Promise<void> {
    const entry = this.assets.get(assetId);
    if (!entry) {
      return;
    }
    if (
      entry.objectUrl &&
      typeof URL !== 'undefined' &&
      typeof URL.revokeObjectURL === 'function'
    ) {
      try {
        URL.revokeObjectURL(entry.objectUrl);
      } catch {
        // Ignore revoke errors
      }
    }
    this.assets.delete(assetId);
  }

  getRef(assetId: string): AssetRef | undefined {
    const entry = this.assets.get(assetId);
    return entry ? { ...entry.ref } : undefined;
  }

  getBlob(assetId: string): Blob | undefined {
    return this.assets.get(assetId)?.blob;
  }

  list(): AssetRef[] {
    return Array.from(this.assets.values(), (entry) => ({ ...entry.ref }));
  }

  dispose(): void {
    for (const entry of this.assets.values()) {
      if (
        entry.objectUrl &&
        typeof URL !== 'undefined' &&
        typeof URL.revokeObjectURL === 'function'
      ) {
        try {
          URL.revokeObjectURL(entry.objectUrl);
        } catch {
          // Ignore revoke errors
        }
      }
    }
    this.assets.clear();
  }
}
