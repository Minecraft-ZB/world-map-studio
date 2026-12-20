/**
 * World Map Studio — Local File Storage Adapter & Browser Download/Open Helpers
 *
 * Pure TypeScript, zero React dependencies.
 * Safely validates `.worldmap.json` / `.wms.json` / `.json` files before parsing,
 * supports both native `MapDocumentV1` and WorldLoom `BaseMapDocument` bidirectional
 * import/export, browser Blob downloads, `<input type="file">` opening, and session caching.
 */

import {
  baseMapToMapDocument,
  isWmsBaseMapGeometry,
  mapDocumentToBaseMap,
  validateBaseMapDocument,
  type BaseMapDocument,
  type MapDocumentToBaseMapOptions,
} from '../bridge';
import {
  parseDocumentJson,
  serializeDocument,
  validateDocument,
  type DocumentValidationResult,
  type MapDocumentV1,
  type MapSummary,
  type RenderScene,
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
export const ALLOWED_MAP_FILE_EXTENSIONS = ['.worldmap.json', '.wms.json', '.json'] as const;
export const WORLDMAP_FILE_EXTENSION = '.worldmap.json' as const;
export type MapExportExtension = '.worldmap.json' | '.wms.json';
export type ImportedMapSourceFormat = 'map-document' | 'base-map';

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
      sourceFormat: ImportedMapSourceFormat;
      baseMap?: BaseMapDocument;
      hasEmbeddedStudioGeometry?: boolean;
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
 * Validates file extension (`.worldmap.json` / `.wms.json` / `.json`) and byte size
 * before reading file contents.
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

function isLikelyBaseMapObject(raw: unknown): boolean {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return false;
  }
  const rec = raw as Record<string, unknown>;
  if (rec.format === 'world-map-studio/document') {
    return false;
  }
  return (
    typeof rec.mapId === 'string' ||
    Array.isArray(rec.regions) ||
    Array.isArray(rec.places) ||
    rec.bounds !== undefined ||
    rec.originTick !== undefined
  );
}

/**
 * Serializes a WorldLoom `BaseMapDocument` into formatted UTF-8 JSON.
 */
export function serializeBaseMapDocument(baseMap: BaseMapDocument): string {
  return JSON.stringify(baseMap, null, 2);
}

/**
 * Parses UTF-8 JSON text as either a native `MapDocumentV1` or a WorldLoom
 * `BaseMapDocument` (converting the latter cleanly into an editable `MapDocumentV1`).
 */
export function parseMapJsonText(
  rawText: string,
  filename = 'map.worldmap.json',
): MapFileParseResult {
  let rawParsed: unknown;
  try {
    rawParsed = JSON.parse(rawText);
  } catch (err) {
    const message = `JSON 语法解析失败：${err instanceof Error ? err.message : String(err)}`;
    return {
      ok: false,
      filename,
      code: 'INVALID_JSON',
      message,
      errors: [{ path: '$', code: 'INVALID_JSON', severity: 'error', message }],
      warnings: [],
    };
  }

  if (isLikelyBaseMapObject(rawParsed)) {
    const baseChecked = validateBaseMapDocument(rawParsed);
    const bridgeWarnings: ValidationIssue[] = baseChecked.warnings.map((w) => ({
      path: w.path,
      code: w.code,
      severity: 'warning',
      message: w.message,
    }));

    if (!baseChecked.ok) {
      const bridgeErrors: ValidationIssue[] = baseChecked.errors.map((e) => ({
        path: e.path,
        code: e.code,
        severity: 'error',
        message: e.message,
      }));
      return {
        ok: false,
        filename,
        code: bridgeErrors[0]?.code ?? 'INVALID_BASE_MAP',
        message: `WorldLoom 基准底图校验失败：${bridgeErrors[0]?.message ?? '格式不符合 BaseMapDocument v1.0.0 规范。'}`,
        errors: bridgeErrors,
        warnings: bridgeWarnings,
      };
    }

    const hasEmbeddedStudioGeometry = isWmsBaseMapGeometry(baseChecked.value.geometry);
    const convertedDoc = baseMapToMapDocument(baseChecked.value);
    const docChecked = validateDocument(convertedDoc);
    if (!docChecked.ok) {
      return {
        ok: false,
        filename,
        code: docChecked.errors[0]?.code ?? 'INVALID_DOCUMENT',
        message: `基准底图转换为工作室文档失败：${docChecked.errors[0]?.message ?? '文档结构异常'}`,
        errors: docChecked.errors,
        warnings: [...bridgeWarnings, ...docChecked.warnings],
      };
    }

    return {
      ok: true,
      filename,
      document: docChecked.document,
      warnings: [...bridgeWarnings, ...docChecked.warnings],
      sourceFormat: 'base-map',
      baseMap: baseChecked.value,
      hasEmbeddedStudioGeometry,
    };
  }

  const parsed: DocumentValidationResult = parseDocumentJson(rawText);
  if (!parsed.ok) {
    return {
      ok: false,
      filename,
      code: parsed.errors[0]?.code ?? 'INVALID_DOCUMENT',
      message: parsed.errors[0]?.message ?? '地图文件校验失败。',
      errors: parsed.errors,
      warnings: parsed.warnings,
    };
  }

  return {
    ok: true,
    filename,
    document: parsed.document,
    warnings: parsed.warnings,
    sourceFormat: 'map-document',
  };
}

/**
 * Validates and parses a `File` or `Blob`-like map object without throwing on bad JSON/schema.
 * Automatically accepts both native `MapDocumentV1` and WorldLoom `BaseMapDocument`.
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

  return parseMapJsonText(rawText, file.name);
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
 * Opens the native browser file picker restricted to `.worldmap.json` / `.wms.json` / `.json`,
 * safely validates file metadata and schema, and resolves with the parsed result.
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
    input.accept = options?.accept ?? '.worldmap.json,.wms.json,.json,application/json';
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
  /** Default extension for `save()` exports (defaults to `.wms.json` for backwards compatibility). */
  defaultExtension?: MapExportExtension;
}

export interface LocalFileImportOutcome {
  document: MapDocumentV1;
  revision: string;
  filename: string;
  warnings: ValidationIssue[];
  sourceFormat: ImportedMapSourceFormat;
  baseMap?: BaseMapDocument;
  hasEmbeddedStudioGeometry?: boolean;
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
  private readonly defaultExtension: MapExportExtension;
  private saveCounter = 0;

  constructor(options: LocalFileStorageOptions = {}) {
    this.onDownload = options.onDownload ?? downloadTextFile;
    this.onOpenFile = options.onOpenFile ?? triggerJsonFileOpen;
    this.canonicalExport = options.canonicalExport !== false;
    this.defaultExtension = options.defaultExtension ?? '.wms.json';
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
    options?: { expectedRevision?: string; extension?: MapExportExtension },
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
    const extension = options?.extension ?? this.defaultExtension;
    const filename = sanitizeDownloadFilename(cleanDoc.meta.title || cleanDoc.meta.id, extension);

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

  /**
   * Exports a WorldLoom-compatible `BaseMapDocument` (`.worldmap.json`) containing
   * stable opaque `regionId` / `placeId` entries and full lossless studio geometry.
   */
  exportBaseMap(
    document: MapDocumentV1,
    scene?: RenderScene,
    options?: MapDocumentToBaseMapOptions & { filename?: string },
  ): { baseMap: BaseMapDocument; filename: string } {
    const checked = validateDocument(document);
    if (!checked.ok) {
      throw new StorageAdapterError(
        'INVALID_DOCUMENT',
        `无法导出无效的基准底图文档：${checked.errors[0]?.message ?? '格式错误'}`,
        checked.errors,
      );
    }

    const cleanDoc = cloneDocument(checked.document);
    const baseMap = mapDocumentToBaseMap(cleanDoc, scene, options);
    const jsonText = serializeBaseMapDocument(baseMap);
    const stem = options?.filename ?? `${cleanDoc.meta.title || cleanDoc.meta.id}-basemap`;
    const filename = sanitizeDownloadFilename(stem, WORLDMAP_FILE_EXTENSION);

    this.onDownload(jsonText, filename, 'application/json;charset=utf-8');
    return { baseMap, filename };
  }

  /** Opens a local `.worldmap.json` / `.wms.json` / `.json` file via the configured picker and caches it in session. */
  async openFromFile(): Promise<LocalFileImportOutcome> {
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
      sourceFormat: parsed.sourceFormat,
      baseMap: parsed.baseMap,
      hasEmbeddedStudioGeometry: parsed.hasEmbeddedStudioGeometry,
    };
  }

  /** Imports a drag-and-dropped or programmatically provided `.worldmap.json` / `.wms.json` file blob. */
  async importFileBlob(
    file: ImportFileLike,
    options?: { maxBytes?: number },
  ): Promise<LocalFileImportOutcome> {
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
      sourceFormat: parsed.sourceFormat,
      baseMap: parsed.baseMap,
      hasEmbeddedStudioGeometry: parsed.hasEmbeddedStudioGeometry,
    };
  }
}
