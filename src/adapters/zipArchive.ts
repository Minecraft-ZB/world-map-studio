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
  validateAtlasManifest,
  validateDocument,
  type AtlasManifest,
  type MapDocumentV1,
} from '../schema';
import { isUnsafeObjectKey } from '../schema/sanitize';
import { StorageAdapterError } from './errors';

export const ZIP_METHOD_STORE = 0;
export const ZIP_METHOD_DEFLATE = 8;

const LFH_SIGNATURE = 0x04034b50;
const CDFH_SIGNATURE = 0x02014b50;
const EOCD_SIGNATURE = 0x06054b50;
const ZIP_VERSION_20 = 20;
const ZIP_FLAG_UTF8 = 0x0800;
const ZIP_FLAG_ENCRYPTED = 0x0001;
const MAX_EOCD_SCAN_BYTES = 22 + 65535;
const MAX_ZIP32_BYTES = 0xfffffffe;
const CRC_CHUNK_BYTES = 4 * 1024 * 1024; // 4 MB chunks for low-RAM CRC-32
export const DEFAULT_MAX_ZIP_ASSET_ENTRY_BYTES = 64 * 1024 * 1024; // 64 MB per asset
export const DEFAULT_MAX_ZIP_TOTAL_ENTRIES = 10_000;
export const DEFAULT_MAX_ZIP_CENTRAL_DIR_BYTES = 8 * 1024 * 1024; // 8 MB
export const DEFAULT_MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES = 512 * 1024 * 1024; // 512 MB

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
  /** Maximum uncompressed byte size allowed per binary asset entry (default 64 MB). */
  maxAssetEntryBytes?: number;
  /** Maximum total archive entry count allowed (default 10,000). */
  maxTotalEntries?: number;
  /** Maximum Central Directory size in bytes (default 8 MB). */
  maxCentralDirBytes?: number;
  /** Maximum cumulative uncompressed byte budget across all decoded entries (default 512 MB). */
  maxTotalUncompressedBytes?: number;
  /** When true, also streams CRC-32 verification over stored binary assets (default true). */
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

let crc32Tables: [Uint32Array, Uint32Array, Uint32Array, Uint32Array] | null = null;

function getCrc32Tables(): [Uint32Array, Uint32Array, Uint32Array, Uint32Array] {
  if (crc32Tables) {
    return crc32Tables;
  }
  const t0 = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    t0[i] = c >>> 0;
  }
  const t1 = new Uint32Array(256);
  const t2 = new Uint32Array(256);
  const t3 = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    t1[i] = ((t0[i] >>> 8) ^ t0[t0[i] & 0xff]) >>> 0;
    t2[i] = ((t1[i] >>> 8) ^ t0[t1[i] & 0xff]) >>> 0;
    t3[i] = ((t2[i] >>> 8) ^ t0[t2[i] & 0xff]) >>> 0;
  }
  crc32Tables = [t0, t1, t2, t3];
  return crc32Tables;
}

/**
 * Slice-by-4 IEEE 802.3 CRC-32 update (~3-4x faster on large multi-MB assets, zero allocations).
 */
export function crc32Update(crc: number, bytes: Uint8Array): number {
  const [t0, t1, t2, t3] = getCrc32Tables();
  let c = crc >>> 0;
  let i = 0;
  const len = bytes.length;
  const limit = len - 3;
  while (i < limit) {
    c ^= bytes[i] | (bytes[i + 1] << 8) | (bytes[i + 2] << 16) | (bytes[i + 3] << 24);
    c =
      (t3[c & 0xff] ^
        t2[(c >>> 8) & 0xff] ^
        t1[(c >>> 16) & 0xff] ^
        t0[(c >>> 24) & 0xff]) >>>
      0;
    i += 4;
  }
  while (i < len) {
    c = (t0[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)) >>> 0;
    i += 1;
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
          `归档内轻壳 JSON 解压后体积超过 ${Math.round(maxBytes / (1024 * 1024))}MB 安全上限，已中止解包。`,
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
  maxBytes?: number,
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
  if (entryCount > 0xffff) {
    throw new StorageAdapterError(
      'FILE_TOO_LARGE',
      `归档条目总数（${entryCount}）超过标准 ZIP32 上限（65,535），请拆分工程后导出。`,
    );
  }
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
  const needsRootStrip = Boolean(doc.view.backdrop?.previewUrl?.startsWith('blob:'));
  const needsZLayerStrip =
    Array.isArray(doc.zLayers) &&
    doc.zLayers.some((zLayer) => Boolean(zLayer.backdrop?.previewUrl?.startsWith('blob:')));
  if (!needsRootStrip && !needsZLayerStrip) {
    // Fast zero-copy path: skip cloning multi-MB city documents when no ephemeral blob URL is present!
    return doc;
  }
  const nextDoc: MapDocumentV1 = { ...doc };
  if (needsRootStrip && doc.view.backdrop) {
    const nextBackdrop = { ...doc.view.backdrop };
    delete nextBackdrop.previewUrl;
    nextDoc.view = { ...doc.view, backdrop: nextBackdrop };
  }
  if (needsZLayerStrip && Array.isArray(doc.zLayers)) {
    nextDoc.zLayers = doc.zLayers.map((zLayer) => {
      if (!zLayer.backdrop?.previewUrl?.startsWith('blob:')) return zLayer;
      const nextZBackdrop = { ...zLayer.backdrop };
      delete nextZBackdrop.previewUrl;
      return { ...zLayer, backdrop: nextZBackdrop };
    });
  }
  return nextDoc;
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
    const nameBytes = encoder.encode(entryPath) as Uint8Array<ArrayBuffer>;
    const rawBytes = encoder.encode(jsonText) as Uint8Array<ArrayBuffer>;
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
  const manifestJson = JSON.stringify(manifestCheck.manifest, null, 2);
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
    // Avoid recursive canonical Object.keys().sort() across tens of thousands of building vertices
    const nodeJson = JSON.stringify(portableDoc);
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
    checkZip32Limit(centralDirSize + cdfh.byteLength + 22);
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

    if (
      diskNumber === 0xffff ||
      cdStartDisk === 0xffff ||
      entriesOnDisk === 0xffff ||
      totalEntries === 0xffff ||
      centralDirSize === 0xffffffff ||
      centralDirOffset === 0xffffffff
    ) {
      throw new StorageAdapterError(
        'INVALID_DOCUMENT',
        '不支持 ZIP64 扩展格式的 .worldmap.zip 归档（超过 4GB 或 65,535 条目），请使用标准 ZIP32 归档。',
      );
    }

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
  warnings: string[],
): ParsedCentralDirectoryEntry[] {
  const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true });
  const utf8LenientDecoder = new TextDecoder('utf-8', { fatal: false });
  const view = new DataView(cdBytes.buffer, cdBytes.byteOffset, cdBytes.byteLength);
  const entries: ParsedCentralDirectoryEntry[] = [];
  const seenNames = new Set<string>();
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

    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      throw new StorageAdapterError(
        'INVALID_DOCUMENT',
        '检测到 ZIP64 扩展条目（>4GB），当前版本不支持解包 ZIP64 归档。',
      );
    }

    const headerEnd = cursor + 46 + nameLen + extraLen + commentLen;
    if (headerEnd > cdBytes.byteLength) {
      throw new StorageAdapterError(
        'INVALID_DOCUMENT',
        '已损坏的 .worldmap.zip 归档：中央目录文件名或扩展区越界。',
      );
    }

    const nameSlice = cdBytes.subarray(cursor + 46, cursor + 46 + nameLen);
    let name: string;
    const hasUtf8Flag = (flags & ZIP_FLAG_UTF8) !== 0;
    if (hasUtf8Flag) {
      try {
        name = utf8FatalDecoder.decode(nameSlice);
      } catch {
        throw new StorageAdapterError(
          'INVALID_DOCUMENT',
          '归档条目文件名声明为 UTF-8 但包含非法字节序列，已拒绝解包。',
        );
      }
    } else {
      name = utf8LenientDecoder.decode(nameSlice);
      if (name.includes('\uFFFD')) {
        warnings.push(`检测到非 UTF-8 编码的归档文件名（未设置 EFS 标志位）："${name}"`);
      }
    }
    assertSafeEntryPath(name);
    if (seenNames.has(name)) {
      throw new StorageAdapterError(
        'INVALID_DOCUMENT',
        `检测到重复的归档条目路径："${name}"，已拒绝解包以防覆盖投毒。`,
      );
    }
    seenNames.add(name);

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
  const maxAssetBytes = options?.maxAssetEntryBytes ?? DEFAULT_MAX_ZIP_ASSET_ENTRY_BYTES;
  const maxTotalEntries = options?.maxTotalEntries ?? DEFAULT_MAX_ZIP_TOTAL_ENTRIES;
  const maxCentralDirBytes = options?.maxCentralDirBytes ?? DEFAULT_MAX_ZIP_CENTRAL_DIR_BYTES;
  const maxTotalUncompressedBytes =
    options?.maxTotalUncompressedBytes ?? DEFAULT_MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES;
  const verifyAssetCrc = options?.verifyAssetCrc !== false;

  const tailSize = Math.min(file.size, MAX_EOCD_SCAN_BYTES);
  const tailBuf = await file.slice(file.size - tailSize, file.size).arrayBuffer();
  const { totalEntries, centralDirSize, centralDirOffset } = locateEocd(new Uint8Array(tailBuf));

  if (totalEntries > maxTotalEntries) {
    throw new StorageAdapterError(
      'FILE_TOO_LARGE',
      `归档条目总数（${totalEntries}）超过安全上限（${maxTotalEntries}），已拒绝解包。`,
    );
  }
  if (centralDirSize > maxCentralDirBytes) {
    throw new StorageAdapterError(
      'FILE_TOO_LARGE',
      `归档中央目录体积超过 ${Math.round(maxCentralDirBytes / (1024 * 1024))}MB 安全上限，已拒绝解包。`,
    );
  }
  if (centralDirOffset + centralDirSize > file.size) {
    throw new StorageAdapterError(
      'INVALID_DOCUMENT',
      '已损坏的 .worldmap.zip 归档：中央目录区间超出文件边界。',
    );
  }

  const warnings: string[] = [];
  const cdBuf = await file.slice(centralDirOffset, centralDirOffset + centralDirSize).arrayBuffer();
  const cdEntries = parseCentralDirectory(new Uint8Array(cdBuf), totalEntries, warnings);

  const textDecoder = new TextDecoder('utf-8', { fatal: false });
  let manifest: AtlasManifest | null = null;
  const nodes: Record<string, MapDocumentV1> = Object.create(null) as Record<string, MapDocumentV1>;
  const assets = new Map<string, Blob>();
  let cumulativeUncompressedBytes = 0;

  const consumeUncompressedBudget = (bytes: number, entryName: string): void => {
    cumulativeUncompressedBytes += bytes;
    if (cumulativeUncompressedBytes > maxTotalUncompressedBytes) {
      throw new StorageAdapterError(
        'FILE_TOO_LARGE',
        `归档累计解压体积在条目 "${entryName}" 处超过 ${Math.round(maxTotalUncompressedBytes / (1024 * 1024))}MB 安全上限（疑似解压炸弹），已中止解包。`,
      );
    }
  };

  const readJsonEntry = async (entry: ParsedCentralDirectoryEntry): Promise<unknown> => {
    if (entry.uncompressedSize > maxJsonBytes) {
      throw new StorageAdapterError(
        'FILE_TOO_LARGE',
        `归档内 JSON 条目 "${entry.name}" 超过 ${Math.round(maxJsonBytes / (1024 * 1024))}MB 安全上限，已拒绝解包。`,
      );
    }
    if (entry.method === ZIP_METHOD_STORE) {
      if (entry.compressedSize !== entry.uncompressedSize || entry.compressedSize > maxJsonBytes) {
        throw new StorageAdapterError(
          'INVALID_DOCUMENT',
          `归档条目 "${entry.name}" STORE 头部尺寸不一致或超出安全上限，已拒绝解包。`,
        );
      }
    }

    const { dataStart, dataEnd } = await resolveEntryDataRange(file, entry);
    const slice = file.slice(dataStart, dataEnd);
    const remainingBudget = Math.max(0, maxTotalUncompressedBytes - cumulativeUncompressedBytes);
    const effectiveLimit = Math.min(maxJsonBytes, remainingBudget);

    let decodedBytes: Uint8Array;
    if (entry.method === ZIP_METHOD_STORE) {
      if (slice.size > effectiveLimit) {
        throw new StorageAdapterError(
          'FILE_TOO_LARGE',
          `归档条目 "${entry.name}" 超出安全解压上限，已拒绝解包。`,
        );
      }
      decodedBytes = new Uint8Array(await slice.arrayBuffer());
    } else if (entry.method === ZIP_METHOD_DEFLATE) {
      decodedBytes = await inflateRawSlice(slice, effectiveLimit);
    } else {
      throw new StorageAdapterError(
        'INVALID_DOCUMENT',
        `归档条目 "${entry.name}" 使用了不受支持的压缩方式（Method ${entry.method}），仅支持 STORE(0) 与 DEFLATE(8)。`,
      );
    }

    consumeUncompressedBudget(decodedBytes.byteLength, entry.name);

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
      if (!rawNodeName || rawNodeName.includes('/') || isUnsafeObjectKey(rawNodeName)) {
        throw new StorageAdapterError(
          'INVALID_DOCUMENT',
          `检测到非法节点文件名："${entry.name}"，已拒绝解包。`,
        );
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
          `归档资产 "${entry.name}" 超过 ${Math.round(maxAssetBytes / (1024 * 1024))}MB 安全上限，已拒绝解包。`,
        );
      }
      if (entry.method === ZIP_METHOD_STORE) {
        if (
          entry.compressedSize !== entry.uncompressedSize ||
          entry.compressedSize > maxAssetBytes
        ) {
          throw new StorageAdapterError(
            'INVALID_DOCUMENT',
            `归档资产 "${entry.name}" STORE 头部尺寸不一致或超出安全上限，已拒绝解包。`,
          );
        }
      }

      const { dataStart, dataEnd } = await resolveEntryDataRange(file, entry);
      const remainingBudget = Math.max(0, maxTotalUncompressedBytes - cumulativeUncompressedBytes);
      const effectiveAssetLimit = Math.min(maxAssetBytes, remainingBudget);

      let assetBlob: Blob;
      if (entry.method === ZIP_METHOD_STORE) {
        // Zero-copy binary slice straight from the archive Blob — never stringified or parsed!
        if (dataEnd - dataStart > effectiveAssetLimit) {
          throw new StorageAdapterError(
            'FILE_TOO_LARGE',
            `归档资产 "${entry.name}" 超出安全解压上限，已拒绝解包。`,
          );
        }
        assetBlob = file.slice(dataStart, dataEnd, mimeType);
      } else if (entry.method === ZIP_METHOD_DEFLATE) {
        const inflated = await inflateRawSlice(file.slice(dataStart, dataEnd), effectiveAssetLimit);
        assetBlob = new Blob([inflated], { type: mimeType });
      } else {
        throw new StorageAdapterError(
          'INVALID_DOCUMENT',
          `资产条目 "${entry.name}" 使用了不受支持的压缩方式（Method ${entry.method}）。`,
        );
      }

      consumeUncompressedBudget(assetBlob.size, entry.name);

      if (verifyAssetCrc) {
        const actualCrc = await computeBlobCrc32(assetBlob);
        if (actualCrc !== entry.crc32 >>> 0) {
          throw new StorageAdapterError(
            'INVALID_DOCUMENT',
            `资产条目 "${entry.name}" CRC-32 校验失败，二进制数据可能已损坏。`,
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

  for (const nodeKey of Object.keys(nodes)) {
    if (!Object.prototype.hasOwnProperty.call(manifest.nodes, nodeKey)) {
      warnings.push(`归档包含未在 manifest.nodes 中登记的节点文件："nodes/${nodeKey}.json"`);
    }
  }

  return {
    manifest,
    nodes,
    assets,
    warnings,
  };
}
