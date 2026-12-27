/**
 * World Map Studio — Zero-Dependency Streaming/Slicing `.worldmap.zip` Archive Engine
 *
 * Pure TypeScript, zero React / third-party dependencies.
 * Implements standard PKZIP (compatible with Windows Explorer, macOS Archive Utility,
 * 7-Zip, Python zipfile, and JSZip) per Shared Contract #56 ②:
 *
 *   manifest.json            — `AtlasManifest` (DEFLATE via CompressionStream or STORE fallback)
 *   nodes/<nodeId>.json      — Light-shell `MapDocumentV1` per materialized node (no large Base64)
 *   assets/<hash>.<ext>      — Raw binary `Blob` assets stored lossless with ZIP Method 0 (`STORE`)
 *
 * Memory & Scale Guarantees (70MB–500MB+):
 *  - Packing computes CRC-32 over binary Blobs in 4MB slices and composes the final archive
 *    `Blob` by referencing the original `Blob` parts directly (zero full-file copies, never
 *    entering `JSON.stringify`).
 *  - Unpacking reads ONLY the tail EOCD (<=65KB) and Central Directory via `file.slice()`,
 *    then extracts each binary asset via zero-copy `file.slice(dataStart, dataEnd)`. Large
 *    images are NEVER converted to strings or passed to `JSON.parse()`.
 */

import {
  MAX_DOCUMENT_JSON_BYTES,
  serializeDocument,
  validateAtlasManifest,
  validateDocument,
  type AtlasManifest,
  type MapDocumentV1,
} from '../schema';
import { StorageAdapterError, cloneDocument } from './errors';
import { computeBlobHash } from './indexedDbStorage';

export const ZIP_METHOD_STORE = 0;
export const ZIP_METHOD_DEFLATE = 8;
export const DEFAULT_MAX_ASSET_ENTRY_BYTES = 128 * 1024 * 1024; // 128 MB per binary asset entry
export const DEFAULT_MAX_TOTAL_UNCOMPRESSED_BYTES = 256 * 1024 * 1024; // 256 MB cumulative archive limit

const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/i;

const LFH_SIGNATURE = 0x04034b50;
const CDFH_SIGNATURE = 0x02014b50;
const EOCD_SIGNATURE = 0x06054b50;
const ZIP_VERSION_20 = 20;
const ZIP_FLAG_UTF8 = 0x0800;
const ZIP_FLAG_ENCRYPTED = 0x0001;
const MAX_EOCD_SCAN_BYTES = 22 + 65535;
const MAX_ZIP32_BYTES = 0xfffffffe;
const CRC_CHUNK_BYTES = 4 * 1024 * 1024; // 4 MB chunks for low-RAM CRC-32

export interface ZipAssetInput {
  blob: Blob;
  mimeType: string;
  ext?: string;
}

export interface PackWorldMapZipInput {
  manifest: AtlasManifest;
  nodes: Record<string, MapDocumentV1>;
  assets: Map<string, ZipAssetInput>;
}

export interface UnpackWorldMapZipOptions {
  /** Maximum uncompressed byte size allowed for JSON entries (`manifest.json` / `nodes/*.json`). */
  maxJsonEntryBytes?: number;
  /** Maximum uncompressed byte size allowed for a single `assets/*` entry (default 128 MB). */
  maxAssetEntryBytes?: number;
  /** Maximum cumulative uncompressed byte size allowed across all entries in the archive (default 256 MB). */
  maxTotalUncompressedBytes?: number;
  /** When true, also streams CRC-32 verification over stored binary assets (default false for instant large-file open). */
  verifyAssetCrc?: boolean;
}

export interface UnpackedWorldMapZip {
  manifest: AtlasManifest;
  nodes: Record<string, MapDocumentV1>;
  assets: Map<string, Blob>;
  warnings: string[];
}

/* -------------------------------------------------------------------------- */
/* 1. Standard IEEE 802.3 CRC-32 (Chunked / Streaming)                        */
/* -------------------------------------------------------------------------- */

let crc32Table: Uint32Array | null = null;

function getCrc32Table(): Uint32Array {
  if (crc32Table) {
    return crc32Table;
  }
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  crc32Table = table;
  return table;
}

export function crc32Update(crc: number, bytes: Uint8Array): number {
  const table = getCrc32Table();
  let c = crc >>> 0;
  for (let i = 0; i < bytes.length; i += 1) {
    c = table[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return c >>> 0;
}

export function crc32(bytes: Uint8Array): number {
  return (crc32Update(0xffffffff, bytes) ^ 0xffffffff) >>> 0;
}

async function computeBlobCrc32(blob: Blob): Promise<number> {
  let c = 0xffffffff;
  for (let offset = 0; offset < blob.size; offset += CRC_CHUNK_BYTES) {
    const end = Math.min(blob.size, offset + CRC_CHUNK_BYTES);
    const sliceBuf = await blob.slice(offset, end).arrayBuffer();
    c = crc32Update(c, new Uint8Array(sliceBuf));
  }
  return (c ^ 0xffffffff) >>> 0;
}

/* -------------------------------------------------------------------------- */
/* 2. MIME / Extension Helpers, DOS Timestamps & Path Safety                  */
/* -------------------------------------------------------------------------- */

const MIME_TO_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/gif': 'gif',
  'application/json': 'json',
};

const EXT_TO_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  avif: 'image/avif',
  gif: 'image/gif',
  json: 'application/json',
};

export function extensionFromMimeType(mimeType: string): string {
  const normalized = mimeType.toLowerCase().split(';')[0].trim();
  return MIME_TO_EXT[normalized] ?? 'bin';
}

export function mimeTypeFromExtension(ext: string): string {
  const clean = ext.replace(/^\./, '').toLowerCase().trim();
  return EXT_TO_MIME[clean] ?? 'application/octet-stream';
}

export function isZipMagicBytes(bytes: Uint8Array): boolean {
  if (bytes.length < 4) return false;
  // Local File Header (PK\x03\x04) or empty archive EOCD (PK\x05\x06)
  return (
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    ((bytes[2] === 0x03 && bytes[3] === 0x04) || (bytes[2] === 0x05 && bytes[3] === 0x06))
  );
}

/** Reads only the first 4 bytes of a `Blob` to detect PKZIP signature. */
export async function isZipFileBlob(file: Blob): Promise<boolean> {
  if (!file || file.size < 4) return false;
  const header = await file.slice(0, 4).arrayBuffer();
  return isZipMagicBytes(new Uint8Array(header));
}

function encodeDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.max(1980, Math.min(2107, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);

  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

function assertSafeEntryPath(entryPath: string): void {
  if (
    !entryPath ||
    entryPath.includes('\0') ||
    entryPath.includes('\\') ||
    entryPath.startsWith('/') ||
    /^[A-Za-z]:/.test(entryPath)
  ) {
    throw new StorageAdapterError(
      'INVALID_DOCUMENT',
      `检测到非法归档路径（可能存在路径穿越风险）："${entryPath}"，已拒绝解包。`,
    );
  }
  const segments = entryPath.split('/');
  for (const seg of segments) {
    if (seg === '..' || seg === '.') {
      throw new StorageAdapterError(
        'INVALID_DOCUMENT',
        `检测到非法归档路径（包含相对路径跳转 ".." 或 "."）："${entryPath}"，已拒绝解包。`,
      );
    }
  }
}

function assertSafeIdentifierSegment(value: string, label: string): string {
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    trimmed.includes('\0')
  ) {
    throw new StorageAdapterError(
      'INVALID_DOCUMENT',
      `${label} "${value}" 包含非法路径字符，无法写入 .worldmap.zip 归档。`,
    );
  }
  return trimmed;
}

/* -------------------------------------------------------------------------- */
/* 3. Native CompressionStream / DecompressionStream ('deflate-raw') Helpers  */
/* -------------------------------------------------------------------------- */

function toOwnedUint8Array(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy;
}

function formatByteLimitLabel(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${Math.round((bytes / (1024 * 1024)) * 10) / 10}MB`;
  }
  if (bytes >= 1024) {
    return `${Math.round((bytes / 1024) * 10) / 10}KB`;
  }
  return `${bytes}B`;
}

async function readStreamWithLimit(
  stream: ReadableStream<Uint8Array>,
  maxBytes?: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (maxBytes !== undefined && total > maxBytes) {
        await reader.cancel();
        throw new StorageAdapterError(
          'FILE_TOO_LARGE',
          `归档条目解压后体积超过 ${formatByteLimitLabel(maxBytes)} 安全上限，已中止解包。`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function tryDeflateRaw(
  rawBytes: Uint8Array<ArrayBuffer>,
): Promise<{ method: number; data: Uint8Array<ArrayBuffer> }> {
  if (typeof CompressionStream !== 'function') {
    return { method: ZIP_METHOD_STORE, data: rawBytes };
  }
  try {
    const cs = new CompressionStream('deflate-raw');
    const sourceStream = new Blob([rawBytes]).stream();
    const compressedStream = sourceStream.pipeThrough(cs);
    const compressed = await readStreamWithLimit(compressedStream);
    if (compressed.byteLength < rawBytes.byteLength) {
      return { method: ZIP_METHOD_DEFLATE, data: compressed };
    }
    return { method: ZIP_METHOD_STORE, data: rawBytes };
  } catch {
    return { method: ZIP_METHOD_STORE, data: rawBytes };
  }
}

async function inflateRawSlice(
  slice: Blob,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
  if (typeof DecompressionStream !== 'function') {
    throw new StorageAdapterError(
      'UNSUPPORTED_ENVIRONMENT',
      '当前运行环境不支持 DecompressionStream("deflate-raw")，无法解压压缩后的 .worldmap.zip 条目。',
    );
  }
  try {
    const ds = new DecompressionStream('deflate-raw');
    const decompressedStream = slice.stream().pipeThrough(ds);
    return await readStreamWithLimit(decompressedStream, maxBytes);
  } catch (err) {
    if (err instanceof StorageAdapterError) {
      throw err;
    }
    throw new StorageAdapterError(
      'INVALID_DOCUMENT',
      `解压 .worldmap.zip 条目失败（数据可能已损坏）：${err instanceof Error ? err.message : String(err)}`,
      err,
    );
  }
}

/* -------------------------------------------------------------------------- */
/* 4. PKZIP Header Builders                                                   */
/* -------------------------------------------------------------------------- */

interface WrittenEntryRecord {
  nameBytes: Uint8Array<ArrayBuffer>;
  method: number;
  dosTime: number;
  dosDate: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

function buildLocalFileHeader(entry: WrittenEntryRecord): Uint8Array<ArrayBuffer> {
  const buf = new ArrayBuffer(30 + entry.nameBytes.byteLength);
  const view = new DataView(buf);
  const out = new Uint8Array(buf);

  view.setUint32(0, LFH_SIGNATURE, true);
  view.setUint16(4, ZIP_VERSION_20, true);
  view.setUint16(6, ZIP_FLAG_UTF8, true);
  view.setUint16(8, entry.method, true);
  view.setUint16(10, entry.dosTime, true);
  view.setUint16(12, entry.dosDate, true);
  view.setUint32(14, entry.crc >>> 0, true);
  view.setUint32(18, entry.compressedSize >>> 0, true);
  view.setUint32(22, entry.uncompressedSize >>> 0, true);
  view.setUint16(26, entry.nameBytes.byteLength, true);
  view.setUint16(28, 0, true); // extra field length
  out.set(entry.nameBytes, 30);

  return out;
}

function buildCentralDirectoryHeader(entry: WrittenEntryRecord): Uint8Array<ArrayBuffer> {
  const buf = new ArrayBuffer(46 + entry.nameBytes.byteLength);
  const view = new DataView(buf);
  const out = new Uint8Array(buf);

  view.setUint32(0, CDFH_SIGNATURE, true);
  view.setUint16(4, ZIP_VERSION_20, true); // version made by
  view.setUint16(6, ZIP_VERSION_20, true); // version needed
  view.setUint16(8, ZIP_FLAG_UTF8, true);
  view.setUint16(10, entry.method, true);
  view.setUint16(12, entry.dosTime, true);
  view.setUint16(14, entry.dosDate, true);
  view.setUint32(16, entry.crc >>> 0, true);
  view.setUint32(20, entry.compressedSize >>> 0, true);
  view.setUint32(24, entry.uncompressedSize >>> 0, true);
  view.setUint16(28, entry.nameBytes.byteLength, true);
  view.setUint16(30, 0, true); // extra len
  view.setUint16(32, 0, true); // comment len
  view.setUint16(34, 0, true); // disk number start
  view.setUint16(36, 0, true); // internal attrs
  view.setUint32(38, 0, true); // external attrs
  view.setUint32(42, entry.localHeaderOffset >>> 0, true);
  out.set(entry.nameBytes, 46);

  return out;
}

function buildEndOfCentralDirectory(
  entryCount: number,
  centralDirSize: number,
  centralDirOffset: number,
): Uint8Array<ArrayBuffer> {
  const buf = new ArrayBuffer(22);
  const view = new DataView(buf);
  view.setUint32(0, EOCD_SIGNATURE, true);
  view.setUint16(4, 0, true); // disk number
  view.setUint16(6, 0, true); // start disk
  view.setUint16(8, entryCount, true);
  view.setUint16(10, entryCount, true);
  view.setUint32(12, centralDirSize >>> 0, true);
  view.setUint32(16, centralDirOffset >>> 0, true);
  view.setUint16(20, 0, true); // comment length
  return new Uint8Array(buf);
}

function stripEphemeralPreviewUrls(doc: MapDocumentV1): MapDocumentV1 {
  const clean = cloneDocument(doc);
  if (clean.view.backdrop?.previewUrl && clean.view.backdrop.previewUrl.startsWith('blob:')) {
    delete clean.view.backdrop.previewUrl;
  }
  if (Array.isArray(clean.zLayers)) {
    for (const zLayer of clean.zLayers) {
      if (zLayer.backdrop?.previewUrl && zLayer.backdrop.previewUrl.startsWith('blob:')) {
        delete zLayer.backdrop.previewUrl;
      }
    }
  }
  return clean;
}

/* -------------------------------------------------------------------------- */
/* 5. Public Pack API: `packWorldMapZip`                                      */
/* -------------------------------------------------------------------------- */

/**
 * Packs an `AtlasManifest`, its materialized light-shell `MapDocumentV1` nodes,
 * and raw binary asset `Blob`s into a standard `.worldmap.zip` archive.
 *
 * - `manifest.json` & `nodes/<nodeId>.json`: DEFLATE (`Method 8`, fallback `STORE`).
 * - `assets/<hash>.<ext>`: lossless `STORE` (`Method 0`), zero-copy `Blob` composition.
 */
export async function packWorldMapZip(input: PackWorldMapZipInput): Promise<Blob> {
  const manifestCheck = validateAtlasManifest(input.manifest);
  if (!manifestCheck.ok) {
    throw new StorageAdapterError(
      'INVALID_DOCUMENT',
      `无法打包无效的图谱清单：${manifestCheck.errors[0]?.message ?? '格式错误'}`,
      manifestCheck.errors,
    );
  }

  const encoder = new TextEncoder();
  const { dosTime, dosDate } = encodeDosDateTime(new Date());
  const parts: BlobPart[] = [];
  const entries: WrittenEntryRecord[] = [];
  let offset = 0;

  const checkZip32Limit = (nextSize: number): void => {
    if (offset + nextSize > MAX_ZIP32_BYTES) {
      throw new StorageAdapterError(
        'FILE_TOO_LARGE',
        '归档总体积超出标准 ZIP32（4GB）格式上限，请拆分工程后导出。',
      );
    }
  };

  const appendJsonEntry = async (entryPath: string, jsonText: string): Promise<void> => {
    assertSafeEntryPath(entryPath);
    const nameBytes = toOwnedUint8Array(encoder.encode(entryPath));
    const rawBytes = toOwnedUint8Array(encoder.encode(jsonText));
    const uncompressedCrc = crc32(rawBytes);
    const { method, data } = await tryDeflateRaw(rawBytes);

    const record: WrittenEntryRecord = {
      nameBytes,
      method,
      dosTime,
      dosDate,
      crc: uncompressedCrc,
      compressedSize: data.byteLength,
      uncompressedSize: rawBytes.byteLength,
      localHeaderOffset: offset,
    };

    const lfh = buildLocalFileHeader(record);
    checkZip32Limit(lfh.byteLength + data.byteLength);
    parts.push(lfh, data);
    offset += lfh.byteLength + data.byteLength;
    entries.push(record);
  };

  // 1. manifest.json
  const manifestJson = JSON.stringify(manifestCheck.manifest, null,
    manifestCheck.manifest.extensions?.['wms.undoHistory'] ? undefined : 2);
  if (encoder.encode(manifestJson).length > MAX_DOCUMENT_JSON_BYTES)
    throw new StorageAdapterError('FILE_TOO_LARGE', '图册清单超过 20 MiB，无法重新读取，已停止打包。');
  await appendJsonEntry('manifest.json', manifestJson);

  // 2. nodes/<nodeId>.json (sorted for deterministic archives)
  const sortedNodeIds = Object.keys(input.nodes).sort((a, b) => a.localeCompare(b));
  for (const nodeId of sortedNodeIds) {
    const safeNodeId = assertSafeIdentifierSegment(nodeId, '节点 ID');
    const doc = input.nodes[nodeId];
    const docCheck = validateDocument(doc);
    if (!docCheck.ok) {
      throw new StorageAdapterError(
        'INVALID_DOCUMENT',
        `节点 "${nodeId}" 地图文档校验失败，无法打包：${docCheck.errors[0]?.message ?? '格式错误'}`,
        docCheck.errors,
      );
    }
    const portableDoc = stripEphemeralPreviewUrls(docCheck.document);
    const nodeJson = serializeDocument(portableDoc, { canonical: true, minified: true });
    if (new TextEncoder().encode(nodeJson).byteLength > MAX_DOCUMENT_JSON_BYTES) {
      throw new StorageAdapterError('FILE_TOO_LARGE', '节点 ' + nodeId + ' 超过单图读取上限，请减少建筑或拆分层级');
    }
    await appendJsonEntry(`nodes/${safeNodeId}.json`, nodeJson);
  }

  // 3. assets/<hash>.<ext> (ZIP STORE method 0, zero-copy Blob append)
  const sortedAssetHashes = Array.from(input.assets.keys()).sort((a, b) => a.localeCompare(b));
  for (const hash of sortedAssetHashes) {
    const item = input.assets.get(hash);
    if (!item || !item.blob) continue;
    const safeHash = assertSafeIdentifierSegment(hash, '资产哈希');
    const rawExt = (item.ext ?? extensionFromMimeType(item.mimeType || item.blob.type))
      .replace(/^\./, '')
      .toLowerCase();
    const safeExt = /^[a-z0-9]{1,10}$/.test(rawExt) ? rawExt : 'bin';
    const entryPath = `assets/${safeHash}.${safeExt}`;
    assertSafeEntryPath(entryPath);

    const nameBytes = toOwnedUint8Array(encoder.encode(entryPath));
    const blobCrc = await computeBlobCrc32(item.blob);
    const byteSize = item.blob.size;

    const record: WrittenEntryRecord = {
      nameBytes,
      method: ZIP_METHOD_STORE,
      dosTime,
      dosDate,
      crc: blobCrc,
      compressedSize: byteSize,
      uncompressedSize: byteSize,
      localHeaderOffset: offset,
    };

    const lfh = buildLocalFileHeader(record);
    checkZip32Limit(lfh.byteLength + byteSize);
    parts.push(lfh, item.blob);
    offset += lfh.byteLength + byteSize;
    entries.push(record);
  }

  // 4. Central Directory & End of Central Directory
  const centralDirOffset = offset;
  let centralDirSize = 0;
  for (const entry of entries) {
    const cdfh = buildCentralDirectoryHeader(entry);
    parts.push(cdfh);
    centralDirSize += cdfh.byteLength;
  }

  const eocd = buildEndOfCentralDirectory(entries.length, centralDirSize, centralDirOffset);
  parts.push(eocd);

  return new Blob(parts, { type: 'application/zip' });
}

/* -------------------------------------------------------------------------- */
/* 6. Public Unpack API: `unpackWorldMapZip` (Strict `Blob.slice()` Reader)   */
/* -------------------------------------------------------------------------- */

interface ParsedCentralDirectoryEntry {
  name: string;
  flags: number;
  method: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

function locateEocd(tailBytes: Uint8Array): {
  totalEntries: number;
  centralDirSize: number;
  centralDirOffset: number;
} {
  const view = new DataView(tailBytes.buffer, tailBytes.byteOffset, tailBytes.byteLength);
  for (let pos = tailBytes.byteLength - 22; pos >= 0; pos -= 1) {
    if (view.getUint32(pos, true) !== EOCD_SIGNATURE) {
      continue;
    }
    const commentLen = view.getUint16(pos + 20, true);
    if (pos + 22 + commentLen !== tailBytes.byteLength) {
      continue;
    }
    const diskNumber = view.getUint16(pos + 4, true);
    const cdStartDisk = view.getUint16(pos + 6, true);
    const entriesOnDisk = view.getUint16(pos + 8, true);
    const totalEntries = view.getUint16(pos + 10, true);
    const centralDirSize = view.getUint32(pos + 12, true);
    const centralDirOffset = view.getUint32(pos + 16, true);

    if (diskNumber !== 0 || cdStartDisk !== 0 || entriesOnDisk !== totalEntries) {
      throw new StorageAdapterError(
        'INVALID_DOCUMENT',
        '不支持分卷压缩的 .worldmap.zip 归档，请提供单个完整的归档文件。',
      );
    }

    return { totalEntries, centralDirSize, centralDirOffset };
  }

  throw new StorageAdapterError(
    'INVALID_DOCUMENT',
    '无效或已损坏的 .worldmap.zip 归档：未找到有效的 ZIP 尾部目录记录（EOCD）。',
  );
}

function parseCentralDirectory(
  cdBytes: Uint8Array,
  expectedEntries: number,
): ParsedCentralDirectoryEntry[] {
  const decoder = new TextDecoder('utf-8', { fatal: false });
  const view = new DataView(cdBytes.buffer, cdBytes.byteOffset, cdBytes.byteLength);
  const entries: ParsedCentralDirectoryEntry[] = [];
  let cursor = 0;

  for (let i = 0; i < expectedEntries; i += 1) {
    if (cursor + 46 > cdBytes.byteLength) {
      throw new StorageAdapterError(
        'INVALID_DOCUMENT',
        '已损坏的 .worldmap.zip 归档：中央目录条目截断不完整。',
      );
    }
    if (view.getUint32(cursor, true) !== CDFH_SIGNATURE) {
      throw new StorageAdapterError(
        'INVALID_DOCUMENT',
        '已损坏的 .worldmap.zip 归档：中央目录文件头签名无效。',
      );
    }

    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const entryCrc = view.getUint32(cursor + 16, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);

    const headerEnd = cursor + 46 + nameLen + extraLen + commentLen;
    if (headerEnd > cdBytes.byteLength) {
      throw new StorageAdapterError(
        'INVALID_DOCUMENT',
        '已损坏的 .worldmap.zip 归档：中央目录文件名或扩展区越界。',
      );
    }

    const nameSlice = cdBytes.subarray(cursor + 46, cursor + 46 + nameLen);
    const name = decoder.decode(nameSlice);
    assertSafeEntryPath(name);

    entries.push({
      name,
      flags,
      method,
      crc32: entryCrc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });

    cursor = headerEnd;
  }

  return entries;
}

async function resolveEntryDataRange(
  file: Blob,
  entry: ParsedCentralDirectoryEntry,
): Promise<{ dataStart: number; dataEnd: number }> {
  if (entry.localHeaderOffset + 30 > file.size) {
    throw new StorageAdapterError(
      'INVALID_DOCUMENT',
      `已损坏的 .worldmap.zip 归档：条目 "${entry.name}" 本地文件头偏移越界。`,
    );
  }
  const lfhBuf = await file
    .slice(entry.localHeaderOffset, entry.localHeaderOffset + 30)
    .arrayBuffer();
  const lfhView = new DataView(lfhBuf);
  if (lfhView.getUint32(0, true) !== LFH_SIGNATURE) {
    throw new StorageAdapterError(
      'INVALID_DOCUMENT',
      `已损坏的 .worldmap.zip 归档：条目 "${entry.name}" 缺少合法本地文件头签名。`,
    );
  }

  const lfhNameLen = lfhView.getUint16(26, true);
  const lfhExtraLen = lfhView.getUint16(28, true);
  const dataStart = entry.localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
  const dataEnd = dataStart + entry.compressedSize;

  if (dataStart < 0 || dataEnd > file.size || dataEnd < dataStart) {
    throw new StorageAdapterError(
      'INVALID_DOCUMENT',
      `已损坏的 .worldmap.zip 归档：条目 "${entry.name}" 数据区间超出文件长度。`,
    );
  }

  return { dataStart, dataEnd };
}

/**
 * Unpacks a `.worldmap.zip` `Blob` using strict `Blob.slice()` indexing:
 *  - Only tail EOCD (<=65KB) and Central Directory are read to discover entries;
 *  - Binary `assets/<hash>.<ext>` entries are sliced straight into `Blob`s without
 *    string conversion or `JSON.parse()`;
 *  - Only lightweight `manifest.json` and `nodes/<nodeId>.json` are decoded, CRC-verified,
 *    sanitized against prototype pollution, and schema-validated.
 */
export async function unpackWorldMapZip(
  file: Blob,
  options?: UnpackWorldMapZipOptions,
): Promise<UnpackedWorldMapZip> {
  if (!file || typeof file.slice !== 'function' || file.size < 22) {
    throw new StorageAdapterError(
      'INVALID_FILE_TYPE',
      '无效的 .worldmap.zip 文件：文件体积过小或已损坏。',
    );
  }

  const maxJsonBytes = options?.maxJsonEntryBytes ?? MAX_DOCUMENT_JSON_BYTES;
  const maxAssetBytes = options?.maxAssetEntryBytes ?? DEFAULT_MAX_ASSET_ENTRY_BYTES;
  const maxTotalBytes = options?.maxTotalUncompressedBytes ?? DEFAULT_MAX_TOTAL_UNCOMPRESSED_BYTES;
  let totalUncompressedBytes = 0;

  const assertCumulativeBudget = (entryName: string, additionalBytes: number): void => {
    if (additionalBytes < 0 || totalUncompressedBytes + additionalBytes > maxTotalBytes) {
      throw new StorageAdapterError(
        'FILE_TOO_LARGE',
        `归档累计解压体积在条目 "${entryName}" 处超过 ${formatByteLimitLabel(maxTotalBytes)} 安全上限，已中止解包。`,
      );
    }
  };

  const tailSize = Math.min(file.size, MAX_EOCD_SCAN_BYTES);
  const tailBuf = await file.slice(file.size - tailSize, file.size).arrayBuffer();
  const { totalEntries, centralDirSize, centralDirOffset } = locateEocd(new Uint8Array(tailBuf));

  if (centralDirOffset + centralDirSize > file.size) {
    throw new StorageAdapterError(
      'INVALID_DOCUMENT',
      '已损坏的 .worldmap.zip 归档：中央目录区间超出文件边界。',
    );
  }

  const cdBuf = await file.slice(centralDirOffset, centralDirOffset + centralDirSize).arrayBuffer();
  const cdEntries = parseCentralDirectory(new Uint8Array(cdBuf), totalEntries);

  const warnings: string[] = [];
  const textDecoder = new TextDecoder('utf-8', { fatal: false });
  let manifest: AtlasManifest | null = null;
  const nodes: Record<string, MapDocumentV1> = {};
  const assets = new Map<string, Blob>();

  const readJsonEntry = async (entry: ParsedCentralDirectoryEntry): Promise<unknown> => {
    if (entry.uncompressedSize > maxJsonBytes) {
      throw new StorageAdapterError(
        'FILE_TOO_LARGE',
        `归档内 JSON 条目 "${entry.name}" 超过 ${formatByteLimitLabel(maxJsonBytes)} 安全上限，已拒绝解包。`,
      );
    }
    assertCumulativeBudget(entry.name, entry.uncompressedSize);

    const { dataStart, dataEnd } = await resolveEntryDataRange(file, entry);
    const actualSliceBytes = dataEnd - dataStart;
    const slice = file.slice(dataStart, dataEnd);

    let decodedBytes: Uint8Array;
    if (entry.method === ZIP_METHOD_STORE) {
      // Never trust a forged small `uncompressedSize` header on STORE entries — check real slice length!
      if (actualSliceBytes > maxJsonBytes) {
        throw new StorageAdapterError(
          'FILE_TOO_LARGE',
          `归档内 JSON 条目 "${entry.name}" 实际存储体积（${actualSliceBytes}B）超过 ${formatByteLimitLabel(maxJsonBytes)} 安全上限，已拒绝解包。`,
        );
      }
      assertCumulativeBudget(entry.name, actualSliceBytes);
      decodedBytes = new Uint8Array(await slice.arrayBuffer());
      if (decodedBytes.byteLength > maxJsonBytes) {
        throw new StorageAdapterError(
          'FILE_TOO_LARGE',
          `归档内 JSON 条目 "${entry.name}" 超过 ${formatByteLimitLabel(maxJsonBytes)} 安全上限，已拒绝解包。`,
        );
      }
      assertCumulativeBudget(entry.name, decodedBytes.byteLength);
    } else if (entry.method === ZIP_METHOD_DEFLATE) {
      const remainingTotal = Math.max(0, maxTotalBytes - totalUncompressedBytes);
      const effectiveLimit = Math.min(maxJsonBytes, remainingTotal);
      decodedBytes = await inflateRawSlice(slice, effectiveLimit);
      assertCumulativeBudget(entry.name, decodedBytes.byteLength);
    } else {
      throw new StorageAdapterError(
        'INVALID_DOCUMENT',
        `归档条目 "${entry.name}" 使用了不受支持的压缩方式（Method ${entry.method}），仅支持 STORE(0) 与 DEFLATE(8)。`,
      );
    }

    totalUncompressedBytes += decodedBytes.byteLength;

    const actualCrc = crc32(decodedBytes);
    if (actualCrc !== entry.crc32 >>> 0) {
      throw new StorageAdapterError(
        'INVALID_DOCUMENT',
        `归档条目 "${entry.name}" CRC-32 校验失败，文件可能已损坏。`,
      );
    }

    const text = textDecoder.decode(decodedBytes);
    try {
      return JSON.parse(text);
    } catch (err) {
      throw new StorageAdapterError(
        'INVALID_DOCUMENT',
        `归档条目 "${entry.name}" JSON 语法损坏：${err instanceof Error ? err.message : String(err)}`,
        err,
      );
    }
  };

  for (const entry of cdEntries) {
    if (entry.name.endsWith('/')) {
      continue; // Directory placeholder entry
    }

    if ((entry.flags & ZIP_FLAG_ENCRYPTED) !== 0) {
      throw new StorageAdapterError(
        'INVALID_DOCUMENT',
        `条目 "${entry.name}" 已加密，不支持打开加密的 .worldmap.zip 归档。`,
      );
    }

    if (entry.name === 'manifest.json') {
      const parsedJson = await readJsonEntry(entry);
      const checked = validateAtlasManifest(parsedJson);
      for (const w of checked.warnings) {
        warnings.push(`[manifest.json] ${w.message}`);
      }
      if (!checked.ok) {
        throw new StorageAdapterError(
          'INVALID_DOCUMENT',
          `图谱清单 manifest.json 校验失败：${checked.errors[0]?.message ?? '格式错误'}`,
          checked.errors,
        );
      }
      manifest = checked.manifest;
      continue;
    }

    if (entry.name.startsWith('nodes/') && entry.name.endsWith('.json')) {
      const rawNodeName = entry.name.slice('nodes/'.length, -'.json'.length);
      if (!rawNodeName || rawNodeName.includes('/')) {
        warnings.push(`跳过非常规节点路径："${entry.name}"`);
        continue;
      }
      const parsedJson = await readJsonEntry(entry);
      const checked = validateDocument(parsedJson);
      for (const w of checked.warnings) {
        warnings.push(`[${entry.name}] ${w.message}`);
      }
      if (!checked.ok) {
        throw new StorageAdapterError(
          'INVALID_DOCUMENT',
          `节点文件 "${entry.name}" Schema 校验失败：${checked.errors[0]?.message ?? '格式错误'}`,
          checked.errors,
        );
      }
      nodes[rawNodeName] = checked.document;
      continue;
    }

    if (entry.name.startsWith('assets/')) {
      const filename = entry.name.slice('assets/'.length);
      if (!filename || filename.includes('/')) {
        warnings.push(`跳过非常规资产路径："${entry.name}"`);
        continue;
      }

      const dotIdx = filename.lastIndexOf('.');
      const hash = dotIdx > 0 ? filename.slice(0, dotIdx) : filename;
      const ext = dotIdx > 0 ? filename.slice(dotIdx + 1) : '';
      const mimeType = mimeTypeFromExtension(ext);

      if (entry.uncompressedSize > maxAssetBytes) {
        throw new StorageAdapterError(
          'FILE_TOO_LARGE',
          `归档内资产条目 "${entry.name}" 声明体积超过 ${formatByteLimitLabel(maxAssetBytes)} 安全上限，已拒绝解包。`,
        );
      }
      assertCumulativeBudget(entry.name, entry.uncompressedSize);

      const { dataStart, dataEnd } = await resolveEntryDataRange(file, entry);
      const actualSliceBytes = dataEnd - dataStart;

      let assetBlob: Blob;
      if (entry.method === ZIP_METHOD_STORE) {
        // Never trust forged small `uncompressedSize` header on STORE entries — check real slice length!
        if (actualSliceBytes > maxAssetBytes) {
          throw new StorageAdapterError(
            'FILE_TOO_LARGE',
            `归档内资产条目 "${entry.name}" 实际存储体积（${actualSliceBytes}B）超过 ${formatByteLimitLabel(maxAssetBytes)} 安全上限，已拒绝解包。`,
          );
        }
        assertCumulativeBudget(entry.name, actualSliceBytes);
        // Zero-copy binary slice straight from the archive Blob — never stringified or parsed!
        assetBlob = file.slice(dataStart, dataEnd, mimeType);
        if (assetBlob.size > maxAssetBytes) {
          throw new StorageAdapterError(
            'FILE_TOO_LARGE',
            `归档内资产条目 "${entry.name}" 超过 ${formatByteLimitLabel(maxAssetBytes)} 安全上限，已拒绝解包。`,
          );
        }
        assertCumulativeBudget(entry.name, assetBlob.size);
        totalUncompressedBytes += assetBlob.size;
      } else if (entry.method === ZIP_METHOD_DEFLATE) {
        const remainingTotal = Math.max(0, maxTotalBytes - totalUncompressedBytes);
        const effectiveLimit = Math.min(maxAssetBytes, remainingTotal);
        const inflated = await inflateRawSlice(file.slice(dataStart, dataEnd), effectiveLimit);
        assertCumulativeBudget(entry.name, inflated.byteLength);
        assetBlob = new Blob([inflated], { type: mimeType });
        totalUncompressedBytes += inflated.byteLength;
      } else {
        throw new StorageAdapterError(
          'INVALID_DOCUMENT',
          `资产条目 "${entry.name}" 使用了不受支持的压缩方式（Method ${entry.method}）。`,
        );
      }

      if (options?.verifyAssetCrc) {
        const actualCrc = await computeBlobCrc32(assetBlob);
        if (actualCrc !== entry.crc32 >>> 0) {
          throw new StorageAdapterError(
            'INVALID_DOCUMENT',
            `资产条目 "${entry.name}" CRC-32 校验失败，二进制数据可能已损坏。`,
          );
        }
      }

      // Content-address integrity verification: prevent SHA-256 hash poisoning into shared blob pools
      if (SHA256_HEX_PATTERN.test(hash)) {
        const actualHash = await computeBlobHash(assetBlob);
        if (actualHash.toLowerCase() !== hash.toLowerCase()) {
          throw new StorageAdapterError(
            'INVALID_DOCUMENT',
            `资产条目 "${entry.name}" SHA-256 哈希校验失败（内容与文件名哈希不匹配），可能已损坏或存在哈希投毒风险，已拒绝解包。`,
          );
        }
      }

      assets.set(hash, assetBlob);
      continue;
    }

    warnings.push(`已忽略归档内未识别的附加文件："${entry.name}"`);
  }

  if (!manifest) {
    throw new StorageAdapterError(
      'INVALID_DOCUMENT',
      '无效的 .worldmap.zip 归档：缺少必需的 manifest.json 图谱清单。',
    );
  }

  return {
    manifest,
    nodes,
    assets,
    warnings,
  };
}
