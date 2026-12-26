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
  ATLAS_MANIFEST_FORMAT,
  parseDocumentJson,
  serializeDocument,
  validateAtlasManifest,
  validateDocument,
  type AtlasManifest,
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
import {
  DEFAULT_MAX_OVERVIEW_EDGE,
  encodeImageBlobToWebp,
  fitDimensionsWithinEdge,
} from './imageTilePyramid';
import { computeBlobHash, type BinaryBlobBatchEntry, type BinaryBlobStore } from './indexedDbStorage';
import {
  extensionFromMimeType,
  isZipFileBlob,
  packWorldMapZip,
  unpackWorldMapZip,
  type ZipAssetInput,
} from './zipArchive';

export const DEFAULT_MAX_IMPORT_FILE_BYTES = 20 * 1024 * 1024; // 20 MB light-shell JSON guard
export const DEFAULT_MAX_ZIP_IMPORT_BYTES = 512 * 1024 * 1024; // 512 MB binary `.worldmap.zip` archive guard
export const ALLOWED_MAP_FILE_EXTENSIONS = ['.worldmap.json', '.wms.json', '.json'] as const;
export const WORLDMAP_FILE_EXTENSION = '.worldmap.json' as const;
export const WORLDMAP_ZIP_EXTENSION = '.worldmap.zip' as const;
export const ALLOWED_WORLDMAP_IMPORT_EXTENSIONS = [
  '.worldmap.zip',
  '.worldmap.json',
  '.wms.json',
  '.json',
] as const;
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
    const revokeDelayMs = blob.size > 10 * 1024 * 1024 ? 30_000 : 5_000;
    setTimeout(() => {
      try {
        URL.revokeObjectURL(objectUrl);
      } catch {
        // Ignore revoke errors
      }
    }, revokeDelayMs);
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
    let focusTimer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = (): void => {
      if (focusTimer !== null) {
        clearTimeout(focusTimer);
        focusTimer = null;
      }
      input.removeEventListener('change', onChange);
      input.removeEventListener('cancel', onCancel);
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', onWindowFocus);
      }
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

    const onWindowFocus = (): void => {
      if (settled) return;
      focusTimer = setTimeout(() => {
        if (!settled && (!input.files || input.files.length === 0)) {
          onCancel();
        }
      }, 600);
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
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', onWindowFocus, { once: true });
    }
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

/* -------------------------------------------------------------------------- */
/* Dual-Track `.worldmap.zip` Export / Auto-Detect Import / Lightweight Sync  */
/* -------------------------------------------------------------------------- */

export interface ExportWorldMapZipInput {
  manifest: AtlasManifest;
  nodes: Record<string, MapDocumentV1>;
  blobStore?: BinaryBlobStore;
  assets?: Map<string, ZipAssetInput>;
  /** Include generated 512px pyramid tiles in archive (default false; original + overview suffice). */
  includePyramidTiles?: boolean;
  filename?: string;
  /** When true (default) and running in browser, triggers a file download automatically. */
  triggerDownload?: boolean;
}

export interface ExportWorldMapZipResult {
  blob: Blob;
  filename: string;
  byteSize: number;
  nodeCount: number;
  assetCount: number;
  missingAssetHashes: string[];
}

export type ImportableWorldMapFile =
  | (Blob & { readonly name?: string })
  | (ImportFileLike & { slice?: Blob['slice'] });

export interface ImportWorldMapFileOptions {
  /** Optional binary blob store to auto-populate with unpacked `.worldmap.zip` assets. */
  blobStore?: BinaryBlobStore;
  maxJsonBytes?: number;
  maxZipBytes?: number;
  verifyAssetCrc?: boolean;
}

export type WorldMapImportResult =
  | {
      ok: true;
      format: 'worldmap-zip';
      filename: string;
      manifest: AtlasManifest;
      nodes: Record<string, MapDocumentV1>;
      activeDocument: MapDocumentV1;
      assets: Map<string, Blob>;
      warnings: ValidationIssue[];
    }
  | {
      ok: true;
      format: 'map-document' | 'base-map';
      filename: string;
      document: MapDocumentV1;
      warnings: ValidationIssue[];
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

export interface LightweightSyncBundleOptions {
  /** Maximum image edge in pixels for compressed lightweight WebP overview (default 2048). */
  maxImageEdge?: number;
  /** WebP / JPEG encoding quality in (0, 1] (default 0.78). */
  imageQuality?: number;
  /** Optional subset of node IDs to include (defaults to all materialized nodes). */
  selectedNodeIds?: string[];
  /** Maximum bytes allowed per inline dataUrl before keeping metadata/external reference only (default 1.5MB). */
  maxInlineAssetBytes?: number;
}

export interface LightweightCompressedAssetReport {
  nodeId: string;
  assetId: string;
  hash: string;
  originalBytes: number;
  outputBytes: number;
  mode: 'webp-inline' | 'external-link' | 'metadata-only';
}

export interface LightweightSyncBundleResult {
  manifest: AtlasManifest;
  nodes: Record<string, MapDocumentV1>;
  jsonText: string;
  byteSize: number;
  compressedAssets: LightweightCompressedAssetReport[];
  warnings: string[];
}

export interface ExportSizeEstimateOptions {
  selectedNodeIds?: string[];
  includePyramidTilesInZip?: boolean;
  maxImageEdge?: number;
}

export interface ExportSizeEstimate {
  nodeCount: number;
  assetCount: number;
  zipArchiveBytes: number;
  lightweightJsonBytes: number;
  rawAssetBytes: number;
  breakdown: {
    jsonShellBytes: number;
    estimatedDeflatedJsonBytes: number;
    rawBackdropBytes: number;
    tileBytes: number;
    estimatedWebpBytes: number;
  };
}

interface ReferencedAssetDescriptor {
  hash: string;
  mimeType: string;
  width?: number;
  height?: number;
  byteSize?: number;
  overviewHash?: string;
  isTile: boolean;
}

function collectReferencedAssets(
  docs: readonly MapDocumentV1[],
  includePyramidTiles: boolean,
): Map<string, ReferencedAssetDescriptor> {
  const refs = new Map<string, ReferencedAssetDescriptor>();

  const register = (desc: ReferencedAssetDescriptor): void => {
    if (!desc.hash) return;
    const prev = refs.get(desc.hash);
    if (!prev) {
      refs.set(desc.hash, desc);
      return;
    }
    refs.set(desc.hash, {
      hash: desc.hash,
      mimeType: prev.mimeType || desc.mimeType,
      width: prev.width ?? desc.width,
      height: prev.height ?? desc.height,
      byteSize: prev.byteSize ?? desc.byteSize,
      overviewHash: prev.overviewHash ?? desc.overviewHash,
      isTile: prev.isTile && desc.isTile,
    });
  };

  for (const doc of docs) {
    for (const record of Object.values(doc.assets ?? {})) {
      if (record.hash) {
        register({
          hash: record.hash,
          mimeType: record.mimeType || 'image/png',
          width: record.width,
          height: record.height,
          byteSize: record.byteSize,
          overviewHash: record.tilePyramid?.overviewHash,
          isTile: record.purpose === 'tile',
        });
      }
      if (record.tilePyramid?.overviewHash) {
        register({
          hash: record.tilePyramid.overviewHash,
          mimeType: 'image/webp',
          width: record.tilePyramid.overviewWidth,
          height: record.tilePyramid.overviewHeight,
          isTile: false,
        });
      }
      if (includePyramidTiles && record.tilePyramid?.levels) {
        for (const lvl of record.tilePyramid.levels) {
          for (const tileHash of Object.values(lvl.tiles ?? {})) {
            register({ hash: tileHash, mimeType: 'image/webp', isTile: true });
          }
        }
      }
    }

    const backdrops = [
      doc.view.backdrop ?? null,
      ...(doc.zLayers ?? []).map((z) => z.backdrop ?? null),
    ];
    for (const bp of backdrops) {
      if (!bp) continue;
      register({
        hash: bp.hash,
        mimeType: bp.mimeType || 'image/png',
        width: bp.width,
        height: bp.height,
        byteSize: bp.byteSize,
        overviewHash: bp.tilePyramid?.overviewHash,
        isTile: false,
      });
      if (bp.tilePyramid?.overviewHash) {
        register({
          hash: bp.tilePyramid.overviewHash,
          mimeType: 'image/webp',
          width: bp.tilePyramid.overviewWidth,
          height: bp.tilePyramid.overviewHeight,
          isTile: false,
        });
      }
      if (includePyramidTiles && bp.tilePyramid?.levels) {
        for (const lvl of bp.tilePyramid.levels) {
          for (const tileHash of Object.values(lvl.tiles ?? {})) {
            register({ hash: tileHash, mimeType: 'image/webp', isTile: true });
          }
        }
      }
    }
  }

  return refs;
}

function bytesToBase64String(bytes: Uint8Array): string {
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

async function blobToDataUrl(blob: Blob, fallbackMime: string): Promise<string> {
  const mime = (blob.type || fallbackMime || 'image/webp').split(';')[0].trim();
  const buf = await blob.arrayBuffer();
  return `data:${mime};base64,${bytesToBase64String(new Uint8Array(buf))}`;
}

function selectSubsetManifest(
  manifest: AtlasManifest,
  docsByNodeId: Record<string, MapDocumentV1>,
  selectedNodeIds?: string[],
): { manifest: AtlasManifest; nodes: Record<string, MapDocumentV1> } {
  const allDocIds = Object.keys(docsByNodeId);
  const chosenSet = new Set(
    selectedNodeIds && selectedNodeIds.length > 0
      ? selectedNodeIds.filter((id) => Object.prototype.hasOwnProperty.call(docsByNodeId, id))
      : allDocIds,
  );
  if (chosenSet.size === 0 && Object.prototype.hasOwnProperty.call(docsByNodeId, manifest.rootNodeId)) {
    chosenSet.add(manifest.rootNodeId);
  }

  // Always retain root + ancestor chain stubs so the subset AtlasManifest stays structurally valid
  const retainedStubIds = new Set<string>([manifest.rootNodeId]);
  for (const nodeId of chosenSet) {
    let cursor: string | null = nodeId;
    const guard = new Set<string>();
    while (cursor && !guard.has(cursor)) {
      guard.add(cursor);
      retainedStubIds.add(cursor);
      cursor = manifest.nodes[cursor]?.parentNodeId ?? null;
    }
  }

  const nextNodesMap: AtlasManifest['nodes'] = {};
  for (const id of retainedStubIds) {
    const stub = manifest.nodes[id];
    if (stub) {
      nextNodesMap[id] = {
        ...cloneDocument(stub),
        status: chosenSet.has(id) ? 'materialized' : stub.status,
      };
    }
  }

  const nextActiveNodeId = retainedStubIds.has(manifest.activeNodeId)
    ? manifest.activeNodeId
    : manifest.rootNodeId;

  const nextManifest: AtlasManifest = {
    ...cloneDocument(manifest),
    activeNodeId: nextActiveNodeId,
    nodes: nextNodesMap,
  };

  const nextDocs: Record<string, MapDocumentV1> = {};
  for (const nodeId of chosenSet) {
    nextDocs[nodeId] = cloneDocument(docsByNodeId[nodeId]);
  }

  return { manifest: nextManifest, nodes: nextDocs };
}

/**
 * Exports a full-fidelity `.worldmap.zip` archive containing `manifest.json`, all materialized
 * `nodes/<nodeId>.json` light shells, and raw lossless `assets/<hash>.<ext>` binary Blobs.
 */
export async function exportWorldMapZip(
  input: ExportWorldMapZipInput,
): Promise<ExportWorldMapZipResult> {
  const manifestChecked = validateAtlasManifest(input.manifest);
  if (!manifestChecked.ok) {
    throw new StorageAdapterError(
      'INVALID_DOCUMENT',
      `无法导出无效的图谱清单：${manifestChecked.errors[0]?.message ?? '格式错误'}`,
      manifestChecked.errors,
    );
  }

  const assets = new Map<string, ZipAssetInput>();
  if (input.assets) {
    for (const [hash, item] of input.assets.entries()) {
      assets.set(hash, item);
    }
  }

  const missingAssetHashes: string[] = [];
  const referenced = collectReferencedAssets(
    Object.values(input.nodes),
    input.includePyramidTiles === true,
  );

  for (const [hash, ref] of referenced.entries()) {
    if (assets.has(hash)) continue;
    if (input.blobStore) {
      const blob = await input.blobStore.getBlob(hash);
      if (blob) {
        const mimeType = blob.type || ref.mimeType || 'application/octet-stream';
        assets.set(hash, {
          blob,
          mimeType,
          ext: extensionFromMimeType(mimeType),
        });
        continue;
      }
    }
    missingAssetHashes.push(hash);
  }

  const blob = await packWorldMapZip({
    manifest: manifestChecked.manifest,
    nodes: input.nodes,
    assets,
  });

  const stem = input.filename ?? (manifestChecked.manifest.title || manifestChecked.manifest.atlasId);
  const filename = sanitizeDownloadFilename(stem, WORLDMAP_ZIP_EXTENSION);

  if (
    input.triggerDownload !== false &&
    typeof document !== 'undefined' &&
    typeof URL !== 'undefined' &&
    typeof URL.createObjectURL === 'function'
  ) {
    downloadBlob(blob, filename);
  }

  return {
    blob,
    filename,
    byteSize: blob.size,
    nodeCount: Object.keys(input.nodes).length,
    assetCount: assets.size,
    missingAssetHashes,
  };
}

function isBlobWithSlice(value: ImportableWorldMapFile): value is Blob & { readonly name?: string } {
  return typeof (value as Blob).slice === 'function' && typeof (value as Blob).arrayBuffer === 'function';
}

/**
 * Unified auto-detecting importer that transparently handles:
 *  - `.worldmap.zip` multi-node archives with 70MB–500MB+ lossless binary assets
 *  - `.worldmap.json` / `.wms.json` / `.json` native `MapDocumentV1` documents
 *  - WorldLoom `BaseMapDocument` JSON files
 */
export async function importWorldMapFile(
  file: ImportableWorldMapFile,
  options?: ImportWorldMapFileOptions,
): Promise<WorldMapImportResult> {
  const filename = ('name' in file && typeof file.name === 'string' && file.name.trim())
    ? file.name.trim()
    : 'world-map.worldmap.json';
  const lowerName = filename.toLowerCase();

  const looksLikeZipByExt =
    lowerName.endsWith(WORLDMAP_ZIP_EXTENSION) || lowerName.endsWith('.zip');
  const looksLikeZipByMagic = isBlobWithSlice(file) ? await isZipFileBlob(file) : false;

  if (looksLikeZipByMagic || looksLikeZipByExt) {
    const maxZipBytes = options?.maxZipBytes ?? DEFAULT_MAX_ZIP_IMPORT_BYTES;
    if (!Number.isFinite(file.size) || file.size <= 0) {
      const message = `文件 "${filename}" 内容为空，无法导入。`;
      return {
        ok: false,
        filename,
        code: 'INVALID_FILE_TYPE',
        message,
        errors: [{ path: '$', code: 'INVALID_FILE_TYPE', severity: 'error', message }],
        warnings: [],
      };
    }

    if (file.size > maxZipBytes) {
      const limitMb = Math.round((maxZipBytes / (1024 * 1024)) * 10) / 10;
      const message = `归档文件 "${filename}" 超过 ${limitMb}MB 上限，已拒绝导入。`;
      return {
        ok: false,
        filename,
        code: 'FILE_TOO_LARGE',
        message,
        errors: [{ path: '$', code: 'FILE_TOO_LARGE', severity: 'error', message }],
        warnings: [],
      };
    }

    if (!isBlobWithSlice(file)) {
      const message = `无法按二进制切片读取 "${filename}"，请提供标准 File/Blob 对象。`;
      return {
        ok: false,
        filename,
        code: 'INVALID_FILE_TYPE',
        message,
        errors: [{ path: '$', code: 'INVALID_FILE_TYPE', severity: 'error', message }],
        warnings: [],
      };
    }

    try {
      const unpacked = await unpackWorldMapZip(file, {
        maxJsonEntryBytes: options?.maxJsonBytes,
        verifyAssetCrc: options?.verifyAssetCrc !== false,
      });

      if (options?.blobStore) {
        const verifiedEntries: BinaryBlobBatchEntry[] = [];
        for (const [hash, assetBlob] of unpacked.assets.entries()) {
          // ADP-02: Always recompute real SHA-256 before writing into shared IndexedDB blobs pool!
          const actualHash = await computeBlobHash(assetBlob);
          if (actualHash !== hash.toLowerCase()) {
            throw new StorageAdapterError(
              'INVALID_ASSET',
              `归档资产 "${hash}" SHA-256 内容校验不匹配（实际为 ${actualHash.slice(0, 12)}…），已拒绝写入共享资产池以防哈希投毒。`,
              { expectedHash: hash, actualHash },
            );
          }
          verifiedEntries.push({
            hash: actualHash,
            blob: assetBlob,
            meta: {
              mimeType: assetBlob.type || 'application/octet-stream',
              byteSize: assetBlob.size,
            },
          });
        }

        const BATCH_SIZE = 48;
        for (let i = 0; i < verifiedEntries.length; i += BATCH_SIZE) {
          const chunk = verifiedEntries.slice(i, i + BATCH_SIZE);
          if (typeof options.blobStore.putBlobsBatch === 'function') {
            await options.blobStore.putBlobsBatch(chunk);
          } else {
            for (const entry of chunk) {
              await options.blobStore.putBlob(entry.hash, entry.blob, entry.meta);
            }
          }
        }
      }

      const activeDocument =
        unpacked.nodes[unpacked.manifest.activeNodeId] ??
        unpacked.nodes[unpacked.manifest.rootNodeId] ??
        Object.values(unpacked.nodes)[0];

      if (!activeDocument) {
        const message = '归档中未找到任何已展开的节点地图文档（nodes/*.json）。';
        return {
          ok: false,
          filename,
          code: 'INVALID_DOCUMENT',
          message,
          errors: [{ path: 'nodes', code: 'INVALID_DOCUMENT', severity: 'error', message }],
          warnings: unpacked.warnings.map((w) => ({
            path: '$',
            code: 'ARCHIVE_WARNING',
            severity: 'warning',
            message: w,
          })),
        };
      }

      return {
        ok: true,
        format: 'worldmap-zip',
        filename,
        manifest: unpacked.manifest,
        nodes: unpacked.nodes,
        activeDocument,
        assets: unpacked.assets,
        warnings: unpacked.warnings.map((w) => ({
          path: '$',
          code: 'ARCHIVE_WARNING',
          severity: 'warning',
          message: w,
        })),
      };
    } catch (err) {
      const code = err instanceof StorageAdapterError ? err.code : 'INVALID_DOCUMENT';
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        filename,
        code,
        message,
        errors: [{ path: '$', code, severity: 'error', message }],
        warnings: [],
      };
    }
  }

  // Fallback to native JSON (`.worldmap.json` / `.wms.json` / `BaseMapDocument`)
  const parsed = await parseMapFileBlob(
    {
      name: filename,
      size: file.size,
      type: file.type,
      text: () => file.text(),
    },
    { maxBytes: options?.maxJsonBytes },
  );

  if (!parsed.ok) {
    return parsed;
  }

  return {
    ok: true,
    format: parsed.sourceFormat,
    filename: parsed.filename,
    document: parsed.document,
    warnings: parsed.warnings,
    baseMap: parsed.baseMap,
    hasEmbeddedStudioGeometry: parsed.hasEmbeddedStudioGeometry,
  };
}

/**
 * Opens the native browser file picker supporting `.worldmap.zip`, `.worldmap.json`,
 * `.wms.json`, and WorldLoom `BaseMapDocument` JSON files.
 */
export function triggerWorldMapFileOpen(
  options?: ImportWorldMapFileOptions & { accept?: string },
): Promise<WorldMapImportResult> {
  if (typeof document === 'undefined') {
    return Promise.reject(
      new StorageAdapterError(
        'UNSUPPORTED_ENVIRONMENT',
        '当前非浏览器环境，无法打开本地文件选择器。',
      ),
    );
  }

  return new Promise<WorldMapImportResult>((resolve, reject) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept =
      options?.accept ??
      '.worldmap.zip,.worldmap.json,.wms.json,.json,application/zip,application/json';
    input.style.display = 'none';
    document.body.appendChild(input);

    let settled = false;
    let focusTimer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = (): void => {
      if (focusTimer !== null) {
        clearTimeout(focusTimer);
        focusTimer = null;
      }
      input.removeEventListener('change', onChange);
      input.removeEventListener('cancel', onCancel);
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', onWindowFocus);
      }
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

    const onWindowFocus = (): void => {
      if (settled) return;
      focusTimer = setTimeout(() => {
        if (!settled && (!input.files || input.files.length === 0)) {
          onCancel();
        }
      }, 600);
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
      void importWorldMapFile(file, options).then(resolve, reject);
    };

    input.addEventListener('change', onChange);
    input.addEventListener('cancel', onCancel);
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', onWindowFocus, { once: true });
    }
    input.click();
  });
}

/**
 * Creates a lightweight sync bundle (for WorldLoom / quick sharing) by compressing
 * oversized high-res backdrops to <=2048px WebP (or preserving external links / metadata refs)
 * and stripping heavy per-tile pyramid maps.
 */
export async function createLightweightSyncBundle(
  manifest: AtlasManifest,
  docsByNodeId: Record<string, MapDocumentV1>,
  blobStore?: BinaryBlobStore | null,
  options?: LightweightSyncBundleOptions,
): Promise<LightweightSyncBundleResult> {
  const maxImageEdge = Math.max(256, Math.round(options?.maxImageEdge ?? DEFAULT_MAX_OVERVIEW_EDGE));
  const imageQuality = Math.min(1, Math.max(0.2, options?.imageQuality ?? 0.78));
  const maxInlineAssetBytes = options?.maxInlineAssetBytes ?? 1_500_000;

  const { manifest: subsetManifest, nodes: subsetNodes } = selectSubsetManifest(
    manifest,
    docsByNodeId,
    options?.selectedNodeIds,
  );

  const compressedAssets: LightweightCompressedAssetReport[] = [];
  const warnings: string[] = [];
  const processedHashCache = new Map<
    string,
    { dataUrl?: string; outputBytes: number; width?: number; height?: number; mimeType: string }
  >();

  const compressBlobForHash = async (
    hash: string,
    overviewHash: string | undefined,
    fallbackMime: string,
    knownWidth?: number,
    knownHeight?: number,
  ): Promise<{
    dataUrl?: string;
    outputBytes: number;
    width?: number;
    height?: number;
    mimeType: string;
  } | null> => {
    const cacheKey = `${hash}::${maxImageEdge}::${imageQuality}`;
    const cached = processedHashCache.get(cacheKey);
    if (cached) return cached;
    if (!blobStore) return null;

    // Prefer existing <=maxImageEdge overview blob when available
    let sourceBlob: Blob | null = null;
    if (overviewHash) {
      sourceBlob = await blobStore.getBlob(overviewHash);
    }
    if (!sourceBlob) {
      sourceBlob = await blobStore.getBlob(hash);
    }
    if (!sourceBlob) return null;

    const encoded = await encodeImageBlobToWebp(sourceBlob, {
      maxEdge: maxImageEdge,
      quality: imageQuality,
      knownWidth,
      knownHeight,
    });

    const candidateBlob = encoded ? encoded.blob : sourceBlob;
    const candidateW = encoded ? encoded.width : knownWidth;
    const candidateH = encoded ? encoded.height : knownHeight;
    const mimeType = candidateBlob.type || fallbackMime || 'image/webp';

    if (candidateBlob.size <= maxInlineAssetBytes) {
      const dataUrl = await blobToDataUrl(candidateBlob, mimeType);
      const result = {
        dataUrl,
        outputBytes: candidateBlob.size,
        width: candidateW,
        height: candidateH,
        mimeType,
      };
      processedHashCache.set(cacheKey, result);
      return result;
    }

    const metaOnly = {
      outputBytes: 0,
      width: candidateW,
      height: candidateH,
      mimeType,
    };
    processedHashCache.set(cacheKey, metaOnly);
    return metaOnly;
  };

  for (const [nodeId, doc] of Object.entries(subsetNodes)) {
    // Strip ephemeral blob: previewUrl and heavy per-tile pyramid maps on both surface AND all zLayers
    if (doc.view.backdrop) {
      if (doc.view.backdrop.previewUrl?.startsWith('blob:')) {
        delete doc.view.backdrop.previewUrl;
      }
      if (doc.view.backdrop.tilePyramid) {
        doc.view.backdrop.tilePyramid = {
          ...doc.view.backdrop.tilePyramid,
          levels: doc.view.backdrop.tilePyramid.levels.map((lvl) => ({
            ...lvl,
            tiles: {},
          })),
        };
      }
    }
    if (Array.isArray(doc.zLayers)) {
      for (const zLayer of doc.zLayers) {
        if (!zLayer?.backdrop) continue;
        if (zLayer.backdrop.previewUrl?.startsWith('blob:')) {
          delete zLayer.backdrop.previewUrl;
        }
        if (zLayer.backdrop.tilePyramid) {
          zLayer.backdrop.tilePyramid = {
            ...zLayer.backdrop.tilePyramid,
            levels: zLayer.backdrop.tilePyramid.levels.map((lvl) => ({
              ...lvl,
              tiles: {},
            })),
          };
        }
      }
    }

    for (const [assetId, record] of Object.entries(doc.assets)) {
      if (record.tilePyramid) {
        record.tilePyramid = {
          ...record.tilePyramid,
          levels: record.tilePyramid.levels.map((lvl) => ({ ...lvl, tiles: {} })),
        };
      }

      // Preserve external HTTP(S) links as-is without re-encoding
      if (record.dataUrl && /^https?:\/\//i.test(record.dataUrl)) {
        compressedAssets.push({
          nodeId,
          assetId,
          hash: record.hash ?? assetId,
          originalBytes: record.byteSize ?? record.dataUrl.length,
          outputBytes: record.dataUrl.length,
          mode: 'external-link',
        });
        continue;
      }

      if (!record.hash) {
        continue;
      }

      const originalBytes = record.byteSize ?? 0;
      const compressed = await compressBlobForHash(
        record.hash,
        record.tilePyramid?.overviewHash,
        record.mimeType,
        record.width,
        record.height,
      );

      if (compressed?.dataUrl) {
        record.dataUrl = compressed.dataUrl;
        record.mimeType = compressed.mimeType;
        if (compressed.width) record.width = compressed.width;
        if (compressed.height) record.height = compressed.height;
        record.byteSize = compressed.outputBytes;

        if (doc.view.backdrop && doc.view.backdrop.assetId === assetId) {
          doc.view.backdrop.previewUrl = compressed.dataUrl;
        }

        compressedAssets.push({
          nodeId,
          assetId,
          hash: record.hash,
          originalBytes: originalBytes || compressed.outputBytes,
          outputBytes: compressed.outputBytes,
          mode: 'webp-inline',
        });
      } else {
        delete record.dataUrl;
        compressedAssets.push({
          nodeId,
          assetId,
          hash: record.hash,
          originalBytes,
          outputBytes: 0,
          mode: 'metadata-only',
        });
        warnings.push(
          `节点 "${nodeId}" 底图资源 "${assetId}" 未内联（体积超出轻量阈值或当前环境无二进制缓存），仅保留元数据引用；完整原图请使用 .worldmap.zip 导出。`,
        );
      }
    }
  }

  const bundlePayload = {
    format: ATLAS_MANIFEST_FORMAT,
    schemaVersion: '1.0.0' as const,
    manifest: subsetManifest,
    nodes: subsetNodes,
  };
  const jsonText = JSON.stringify(bundlePayload, null, 2);
  const byteSize = new TextEncoder().encode(jsonText).byteLength;

  return {
    manifest: subsetManifest,
    nodes: subsetNodes,
    jsonText,
    byteSize,
    compressedAssets,
    warnings,
  };
}

/**
 * Rapidly estimates dual-track export sizes (`.worldmap.zip` high-fidelity archive vs
 * lightweight sync JSON bundle) without reading multi-megabyte binary images into memory.
 */
export async function estimateExportSizes(
  manifest: AtlasManifest,
  docsByNodeId: Record<string, MapDocumentV1>,
  blobStore?: BinaryBlobStore | null,
  options?: ExportSizeEstimateOptions,
): Promise<ExportSizeEstimate> {
  const maxImageEdge = Math.max(256, Math.round(options?.maxImageEdge ?? DEFAULT_MAX_OVERVIEW_EDGE));
  const includeTiles = options?.includePyramidTilesInZip === true;
  const { manifest: subsetManifest, nodes: subsetNodes } = selectSubsetManifest(
    manifest,
    docsByNodeId,
    options?.selectedNodeIds,
  );

  const encoder = new TextEncoder();
  let jsonShellBytes = encoder.encode(JSON.stringify(subsetManifest)).byteLength;
  const nodeDocs = Object.values(subsetNodes);
  for (const doc of nodeDocs) {
    jsonShellBytes += encoder.encode(JSON.stringify(doc)).byteLength;
  }
  const estimatedDeflatedJsonBytes = Math.max(256, Math.round(jsonShellBytes * 0.28));

  const refs = collectReferencedAssets(nodeDocs, includeTiles);
  let rawBackdropBytes = 0;
  let tileBytes = 0;
  let estimatedWebpBytes = 0;
  let assetCount = 0;

  const countedOverviewHashes = new Set<string>();
  for (const ref of refs.values()) {
    if (ref.overviewHash) {
      countedOverviewHashes.add(ref.overviewHash);
    }
  }

  for (const [hash, ref] of refs.entries()) {
    let exactBytes = ref.byteSize;
    if (exactBytes === undefined && blobStore) {
      if (typeof blobStore.getBlobMeta === 'function') {
        const meta = await blobStore.getBlobMeta(hash);
        if (meta) exactBytes = meta.byteSize;
      } else {
        const blob = await blobStore.getBlob(hash);
        if (blob) exactBytes = blob.size;
      }
    }
    const bytes = exactBytes ?? 0;
    assetCount += 1;

    if (ref.isTile) {
      tileBytes += bytes;
      continue;
    }

    rawBackdropBytes += bytes;

    // Avoid double-counting overview blobs when estimating lightweight WebP payload
    if (countedOverviewHashes.has(hash)) {
      continue;
    }

    if (ref.overviewHash && blobStore && typeof blobStore.getBlobMeta === 'function') {
      const ovMeta = await blobStore.getBlobMeta(ref.overviewHash);
      if (ovMeta && ovMeta.byteSize > 0) {
        estimatedWebpBytes += ovMeta.byteSize;
        continue;
      }
    }

    if (ref.width && ref.height) {
      const fitted = fitDimensionsWithinEdge(ref.width, ref.height, maxImageEdge);
      const pixelEstimate = Math.round(fitted.width * fitted.height * 0.22);
      estimatedWebpBytes += bytes > 0 ? Math.min(bytes, pixelEstimate) : pixelEstimate;
    } else {
      estimatedWebpBytes += Math.min(bytes, 450_000);
    }
  }

  const zipHeaderOverhead = (nodeDocs.length + assetCount + 2) * 128;
  const zipArchiveBytes =
    estimatedDeflatedJsonBytes +
    rawBackdropBytes +
    (includeTiles ? tileBytes : 0) +
    zipHeaderOverhead;
  const lightweightJsonBytes = jsonShellBytes + Math.round(estimatedWebpBytes * 1.34);

  return {
    nodeCount: nodeDocs.length,
    assetCount,
    zipArchiveBytes,
    lightweightJsonBytes,
    rawAssetBytes: rawBackdropBytes + tileBytes,
    breakdown: {
      jsonShellBytes,
      estimatedDeflatedJsonBytes,
      rawBackdropBytes,
      tileBytes,
      estimatedWebpBytes,
    },
  };
}

