/**
 * World Map Studio — Local File Storage Adapter & Browser Download/Open Helpers
 *
 * Pure TypeScript, zero React dependencies.
 * Safely validates `.wms.json` / `.json` files before parsing, supports browser
 * Blob downloads and `<input type="file">` opening, and tracks session documents.
 */

import {
  parseDocumentJson,
  serializeDocument,
  validateDocument,
  type DocumentValidationResult,
  type MapDocumentV1,
  type MapSummary,
  type StorageAdapter,
  type StorageCapabilities,
  type ValidationIssue,
} from '../schema';
import {
  StorageAdapterError,
  buildMapSummary,
  cloneDocument,
  filterAndPaginateSummaries,
} from './errors';

export const DEFAULT_MAX_IMPORT_FILE_BYTES = 20 * 1024 * 1024; // 20 MB
export const ALLOWED_MAP_FILE_EXTENSIONS = ['.wms.json', '.json'] as const;

export interface ImportFileLike {
  readonly name: string;
  readonly size: number;
  readonly type?: string;
  text(): Promise<string>;
}

export type FileMetaValidationResult =
  | { ok: true }
  | { ok: false; code: 'INVALID_FILE_TYPE' | 'FILE_TOO_LARGE'; message: string };

export type MapFileParseResult =
  | {
      ok: true;
      filename: string;
      document: MapDocumentV1;
      warnings: ValidationIssue[];
    }
  | {
      ok: false;
      filename: string;
      code: string;
      message: string;
      errors: ValidationIssue[];
      warnings: ValidationIssue[];
    };

/**
 * Sanitizes an arbitrary map title into a cross-platform-safe filename ending with `extension`.
 * Preserves Chinese and other valid Unicode characters while stripping OS-illegal path
 * characters (`<>:"/\|?*`), ASCII control characters (`0x00-0x1F`, `0x7F`), and leading/trailing dots.
 */
export function sanitizeDownloadFilename(baseName: string, extension = '.wms.json'): string {
  const normalizedExt = extension.startsWith('.') ? extension : `.${extension}`;
  const withoutControls = Array.from(baseName)
    .filter((ch) => {
      const code = ch.charCodeAt(0);
      return code >= 0x20 && code !== 0x7f;
    })
    .join('');

  const stripped = withoutControls
    .trim()
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/\s+/g, '-')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 96);

  const safeStem = stripped || 'world-map';
  if (safeStem.toLowerCase().endsWith(normalizedExt.toLowerCase())) {
    return safeStem;
  }
  return `${safeStem}${normalizedExt}`;
}

/**
 * Validates file extension (`.wms.json` / `.json`) and byte size before reading file contents.
 */
export function validateImportFileMeta(
  file: Pick<ImportFileLike, 'name' | 'size' | 'type'>,
  options?: { maxBytes?: number; allowedExtensions?: readonly string[] },
): FileMetaValidationResult {
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_IMPORT_FILE_BYTES;
  const allowedExts = options?.allowedExtensions ?? ALLOWED_MAP_FILE_EXTENSIONS;
  const lowerName = (file.name || '').trim().toLowerCase();

  const matchesExt = allowedExts.some((ext) => lowerName.endsWith(ext.toLowerCase()));
  if (!matchesExt) {
    return {
      ok: false,
      code: 'INVALID_FILE_TYPE',
      message: `不支持的文件类型 "${file.name}"，仅支持 ${allowedExts.join(' / ')} 格式地图文件。`,
    };
  }

  if (!Number.isFinite(file.size) || file.size <= 0) {
    return {
      ok: false,
      code: 'INVALID_FILE_TYPE',
      message: `文件 "${file.name}" 内容为空，无法导入。`,
    };
  }

  if (file.size > maxBytes) {
    const limitMb = Math.round((maxBytes / (1024 * 1024)) * 10) / 10;
    return {
      ok: false,
      code: 'FILE_TOO_LARGE',
      message: `文件 "${file.name}" 超过 ${limitMb}MB 安全上限，已拒绝导入。`,
    };
  }

  return { ok: true };
}

/**
 * Validates and parses a `File` or `Blob`-like map object without throwing on bad JSON/schema.
 */
export async function parseMapFileBlob(
  file: ImportFileLike,
  options?: { maxBytes?: number },
): Promise<MapFileParseResult> {
  const metaCheck = validateImportFileMeta(file, options);
  if (!metaCheck.ok) {
    return {
      ok: false,
      filename: file.name,
      code: metaCheck.code,
      message: metaCheck.message,
      errors: [
        {
          path: '$',
          code: metaCheck.code,
          severity: 'error',
          message: metaCheck.message,
        },
      ],
      warnings: [],
    };
  }

  let rawText: string;
  try {
    rawText = await file.text();
  } catch (err) {
    const message = `读取文件 "${file.name}" 失败：${err instanceof Error ? err.message : String(err)}`;
    return {
      ok: false,
      filename: file.name,
      code: 'IO_ERROR',
      message,
      errors: [{ path: '$', code: 'IO_ERROR', severity: 'error', message }],
      warnings: [],
    };
  }

  const parsed: DocumentValidationResult = parseDocumentJson(rawText);
  if (!parsed.ok) {
    return {
      ok: false,
      filename: file.name,
      code: parsed.errors[0]?.code ?? 'INVALID_DOCUMENT',
      message: parsed.errors[0]?.message ?? '地图文件校验失败。',
      errors: parsed.errors,
      warnings: parsed.warnings,
    };
  }

  return {
    ok: true,
    filename: file.name,
    document: parsed.document,
    warnings: parsed.warnings,
  };
}

/**
 * Triggers a browser download for a `Blob` using an ephemeral object URL and anchor click.
 */
export function downloadBlob(blob: Blob, filename: string): void {
  if (
    typeof document === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    throw new StorageAdapterError(
      'UNSUPPORTED_ENVIRONMENT',
      '当前非浏览器环境，无法触发文件下载。',
    );
  }

  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = filename;
  link.style.display = 'none';
  document.body.appendChild(link);
  try {
    link.click();
  } finally {
    document.body.removeChild(link);
    setTimeout(() => {
      try {
        URL.revokeObjectURL(objectUrl);
      } catch {
        // Ignore revoke errors
      }
    }, 1000);
  }
}

/**
 * Convenience helper to download UTF-8 text (e.g. `.wms.json`, `.svg`, `.geojson`).
 */
export function downloadTextFile(
  content: string,
  filename: string,
  mimeType = 'application/json;charset=utf-8',
): void {
  const blob = new Blob([content], { type: mimeType });
  downloadBlob(blob, filename);
}

/**
 * Opens the native browser file picker restricted to `.wms.json` / `.json`, safely
 * validates file metadata and schema, and resolves with the parsed result.
 */
export function triggerJsonFileOpen(options?: {
  accept?: string;
  maxBytes?: number;
}): Promise<MapFileParseResult> {
  if (typeof document === 'undefined') {
    return Promise.reject(
      new StorageAdapterError(
        'UNSUPPORTED_ENVIRONMENT',
        '当前非浏览器环境，无法打开本地文件选择器。',
      ),
    );
  }

  return new Promise<MapFileParseResult>((resolve, reject) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = options?.accept ?? '.wms.json,.json,application/json';
    input.style.display = 'none';
    document.body.appendChild(input);

    let settled = false;
    const cleanup = (): void => {
      input.removeEventListener('change', onChange);
      input.removeEventListener('cancel', onCancel);
      if (input.parentNode) {
        input.parentNode.removeChild(input);
      }
    };

    const onCancel = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new StorageAdapterError('FILE_CANCELLED', '已取消选择地图文件。'));
    };

    const onChange = (): void => {
      if (settled) return;
      settled = true;
      const file = input.files?.[0];
      cleanup();
      if (!file) {
        reject(new StorageAdapterError('FILE_CANCELLED', '未选择任何地图文件。'));
        return;
      }
      void parseMapFileBlob(file, { maxBytes: options?.maxBytes }).then(resolve, reject);
    };

    input.addEventListener('change', onChange);
    input.addEventListener('cancel', onCancel);
    input.click();
  });
}

/* -------------------------------------------------------------------------- */
/* LocalFileStorageAdapter                                                    */
/* -------------------------------------------------------------------------- */

export interface LocalFileStorageOptions {
  /** Custom download handler (defaults to browser `downloadTextFile`; injectable for testing). */
  onDownload?: (content: string, filename: string, mimeType: string) => void;
  /** Optional custom JSON file open picker (defaults to browser `triggerJsonFileOpen`). */
  onOpenFile?: () => Promise<MapFileParseResult>;
  /** Whether exported JSON uses canonical sorted keys (default `true`). */
  canonicalExport?: boolean;
}

export class LocalFileStorageAdapter implements StorageAdapter {
  readonly name = 'local-file';
  readonly capabilities: StorageCapabilities = {
    list: false,
    delete: false,
    revisions: false,
    offline: true,
  };

  private readonly sessionDocs = new Map<string, { document: MapDocumentV1; revision: string }>();
  private readonly onDownload: (content: string, filename: string, mimeType: string) => void;
  private readonly onOpenFile: () => Promise<MapFileParseResult>;
  private readonly canonicalExport: boolean;
  private saveCounter = 0;

  constructor(options: LocalFileStorageOptions = {}) {
    this.onDownload = options.onDownload ?? downloadTextFile;
    this.onOpenFile = options.onOpenFile ?? triggerJsonFileOpen;
    this.canonicalExport = options.canonicalExport !== false;
  }

  async list(query?: {
    search?: string;
    limit?: number;
    cursor?: string;
  }): Promise<{ items: MapSummary[]; nextCursor?: string }> {
    const summaries: MapSummary[] = [];
    for (const entry of this.sessionDocs.values()) {
      summaries.push(buildMapSummary(entry.document, entry.revision));
    }
    return filterAndPaginateSummaries(summaries, query);
  }

  async load(id: string): Promise<{ document: MapDocumentV1; revision: string }> {
    const entry = this.sessionDocs.get(id);
    if (!entry) {
      throw new StorageAdapterError(
        'NOT_FOUND',
        `本地文件缓存中未找到 ID 为 "${id}" 的地图，请先通过导入文件打开。`,
      );
    }
    return {
      document: cloneDocument(entry.document),
      revision: entry.revision,
    };
  }

  async save(
    document: MapDocumentV1,
  ): Promise<{ id: string; revision: string; updatedAt: string }> {
    const checked = validateDocument(document);
    if (!checked.ok) {
      throw new StorageAdapterError(
        'INVALID_DOCUMENT',
        `无法导出无效的地图文档：${checked.errors[0]?.message ?? '格式错误'}`,
        checked.errors,
      );
    }

    const cleanDoc = cloneDocument(checked.document);
    const jsonText = serializeDocument(cleanDoc, { canonical: this.canonicalExport });
    const filename = sanitizeDownloadFilename(cleanDoc.meta.title || cleanDoc.meta.id, '.wms.json');

    this.onDownload(jsonText, filename, 'application/json;charset=utf-8');

    this.saveCounter += 1;
    const revision = `file_${this.saveCounter}`;
    this.sessionDocs.set(cleanDoc.meta.id, { document: cleanDoc, revision });

    return {
      id: cleanDoc.meta.id,
      revision,
      updatedAt: cleanDoc.meta.updatedAt,
    };
  }

  /** Opens a local `.wms.json` / `.json` file via the configured file picker and caches it in session. */
  async openFromFile(): Promise<{
    document: MapDocumentV1;
    revision: string;
    filename: string;
    warnings: ValidationIssue[];
  }> {
    const parsed = await this.onOpenFile();
    if (!parsed.ok) {
      throw new StorageAdapterError('INVALID_DOCUMENT', parsed.message, parsed.errors);
    }
    this.saveCounter += 1;
    const revision = `file_${this.saveCounter}`;
    const cleanDoc = cloneDocument(parsed.document);
    this.sessionDocs.set(cleanDoc.meta.id, { document: cleanDoc, revision });
    return {
      document: cleanDoc,
      revision,
      filename: parsed.filename,
      warnings: parsed.warnings,
    };
  }

  /** Imports a drag-and-dropped or programmatically provided `.wms.json` file blob. */
  async importFileBlob(
    file: ImportFileLike,
    options?: { maxBytes?: number },
  ): Promise<{
    document: MapDocumentV1;
    revision: string;
    filename: string;
    warnings: ValidationIssue[];
  }> {
    const parsed = await parseMapFileBlob(file, options);
    if (!parsed.ok) {
      throw new StorageAdapterError(
        parsed.code === 'FILE_TOO_LARGE'
          ? 'FILE_TOO_LARGE'
          : parsed.code === 'INVALID_FILE_TYPE'
            ? 'INVALID_FILE_TYPE'
            : 'INVALID_DOCUMENT',
        parsed.message,
        parsed.errors,
      );
    }
    this.saveCounter += 1;
    const revision = `file_${this.saveCounter}`;
    const cleanDoc = cloneDocument(parsed.document);
    this.sessionDocs.set(cleanDoc.meta.id, { document: cleanDoc, revision });
    return {
      document: cleanDoc,
      revision,
      filename: parsed.filename,
      warnings: parsed.warnings,
    };
  }
}
