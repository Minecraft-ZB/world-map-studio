/**
 * World Map Studio v0.2.1 — Phase 18 Wave 1 ("Stop-the-Bleeding") Gate 0 Contract Suite
 *
 * Shift-Left TDD Red Proof:
 *   Every test case in this file encodes an exact Wave 1 behavioral, security, geometric,
 *   or schema contract that MUST FAIL RED on pre-Wave-1 HEAD (`a48f2ff`) and turn 100%
 *   GREEN once Gate 1 implements the Wave 1 fixes — with ZERO edits to this file.
 *
 * 100% generic synthetic open-source fixtures — zero private paths, zero private
 * worldbook names, zero native dialogs, zero secret-shaped literals.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import type { Plugin } from 'vite';
import { describe, expect, it, vi } from 'vitest';
import {
  AI_VISION_STORAGE_KEY,
  StorageAdapterError,
  ZIP_METHOD_DEFLATE,
  ZIP_METHOD_STORE,
  crc32,
  extractMagicWandPolygonFromPixels,
  loadAiVisionConfig,
  saveAiVisionConfig,
  testAiVisionConnection,
  unpackWorldMapZip,
  type AiVisionStorageLike,
} from '../../src/adapters';
import {
  ALL_TERRAIN_MUTATION_OPS,
  baseMapToMapDocument,
  describeLocationAtTick,
  evaluateWorldAtTick,
  makeRealmRegionId,
  mapDocumentToBaseMap,
  mapDocumentToSnapshotAtTick,
  validateSnapshotAtTick,
  type WorldMapController,
} from '../../src/bridge';
import {
  CITY_BLUEPRINT_PRESETS,
  STREET_LAYOUT_EXTENSION_KEY,
  applyMutation,
  buildRenderScene,
  createAtlasManifest,
  createSnapshot,
  createUndoManager,
  generateDocument,
  generateSettlementStreetMap,
  hitTest,
  materializeChildNode,
  mergeRealmPolygons,
  segmentsStrictlyIntersect,
  synthesizeFineUrbanBuildings,
} from '../../src/engine';
import {
  pointInPolygon,
  pointToSegmentDistance,
  polygonArea,
  polygonCentroid,
} from '../../src/engine/geometry';
import {
  BRIDGE_TRANSPORT_PROTOCOL,
  createBridgePostMessageTransport,
  type MessageEventLike,
  type MessagePortTarget,
  type WindowLike,
} from '../../src/integration';
import {
  computeRouteScaleComp,
  exportToPng,
  exportToSvg,
  getStreetLayoutPalette,
  renderStreetLayoutToContext,
} from '../../src/renderer';
import {
  exportToGeoJSON,
  validateWorldMutation,
  type AtlasManifest,
  type GeoJsonGeometry,
  type MapDocumentV1,
  type RenderScene,
  type StreetBuildingFootprint,
  type StreetLayoutScene,
  type Vec2,
  type WorldMutation,
} from '../../src/schema';
import { hasDocumentManualEdits } from '../../src/state';
import { getThemeTokens } from '../../src/themes';
import viteConfig from '../../vite.config';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '..', '..');

/* -------------------------------------------------------------------------- */
/* Synthetic PKZIP Builder (for ARCH-P0-4 Zip-Bomb & Hash-Poisoning Tests)    */
/* -------------------------------------------------------------------------- */

interface RawZipEntrySpec {
  name: string;
  method: number;
  compressedBytes: Uint8Array;
  uncompressedSizeHeader: number;
  crc32Header: number;
}

function buildSyntheticPkzip(entries: readonly RawZipEntrySpec[]): Blob {
  const encoder = new TextEncoder();
  const parts: Uint8Array[] = [];
  const cdRecords: Array<{
    spec: RawZipEntrySpec;
    nameBytes: Uint8Array;
    localOffset: number;
  }> = [];

  let offset = 0;

  for (const spec of entries) {
    const nameBytes = encoder.encode(spec.name);
    const lfhBuf = new ArrayBuffer(30 + nameBytes.byteLength);
    const lfhView = new DataView(lfhBuf);
    const lfh = new Uint8Array(lfhBuf);

    lfhView.setUint32(0, 0x04034b50, true);
    lfhView.setUint16(4, 20, true);
    lfhView.setUint16(6, 0x0800, true);
    lfhView.setUint16(8, spec.method, true);
    lfhView.setUint16(10, 0, true);
    lfhView.setUint16(12, 0x5821, true);
    lfhView.setUint32(14, spec.crc32Header >>> 0, true);
    lfhView.setUint32(18, spec.compressedBytes.byteLength >>> 0, true);
    lfhView.setUint32(22, spec.uncompressedSizeHeader >>> 0, true);
    lfhView.setUint16(26, nameBytes.byteLength, true);
    lfhView.setUint16(28, 0, true);
    lfh.set(nameBytes, 30);

    cdRecords.push({ spec, nameBytes, localOffset: offset });
    parts.push(lfh, spec.compressedBytes);
    offset += lfh.byteLength + spec.compressedBytes.byteLength;
  }

  const cdOffset = offset;
  let cdSize = 0;

  for (const rec of cdRecords) {
    const { spec, nameBytes, localOffset } = rec;
    const cdBuf = new ArrayBuffer(46 + nameBytes.byteLength);
    const cdView = new DataView(cdBuf);
    const cd = new Uint8Array(cdBuf);

    cdView.setUint32(0, 0x02014b50, true);
    cdView.setUint16(4, 20, true);
    cdView.setUint16(6, 20, true);
    cdView.setUint16(8, 0x0800, true);
    cdView.setUint16(10, spec.method, true);
    cdView.setUint16(12, 0, true);
    cdView.setUint16(14, 0x5821, true);
    cdView.setUint32(16, spec.crc32Header >>> 0, true);
    cdView.setUint32(20, spec.compressedBytes.byteLength >>> 0, true);
    cdView.setUint32(24, spec.uncompressedSizeHeader >>> 0, true);
    cdView.setUint16(28, nameBytes.byteLength, true);
    cdView.setUint16(30, 0, true);
    cdView.setUint16(32, 0, true);
    cdView.setUint16(34, 0, true);
    cdView.setUint16(36, 0, true);
    cdView.setUint32(38, 0, true);
    cdView.setUint32(42, localOffset >>> 0, true);
    cd.set(nameBytes, 46);

    parts.push(cd);
    cdSize += cd.byteLength;
  }

  const eocdBuf = new ArrayBuffer(22);
  const eocdView = new DataView(eocdBuf);
  eocdView.setUint32(0, 0x06054b50, true);
  eocdView.setUint16(4, 0, true);
  eocdView.setUint16(6, 0, true);
  eocdView.setUint16(8, cdRecords.length, true);
  eocdView.setUint16(10, cdRecords.length, true);
  eocdView.setUint32(12, cdSize >>> 0, true);
  eocdView.setUint32(16, cdOffset >>> 0, true);
  eocdView.setUint16(20, 0, true);
  parts.push(new Uint8Array(eocdBuf));

  const blobParts: BlobPart[] = parts.map((chunk) => {
    const copy = new Uint8Array(new ArrayBuffer(chunk.byteLength));
    copy.set(chunk);
    return copy;
  });
  return new Blob(blobParts, { type: 'application/zip' });
}

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function buildMinimalZipBaseEntries(): {
  manifestEntry: RawZipEntrySpec;
  nodeEntry: RawZipEntrySpec;
  manifest: AtlasManifest;
  doc: MapDocumentV1;
} {
  const doc = generateDocument('zip-guard-seed-01', {
    cellCount: 160,
    realmCount: 2,
    settlementDensity: 0.2,
  });
  const manifest = createAtlasManifest(doc);
  const encoder = new TextEncoder();
  const manifestBytes = encoder.encode(JSON.stringify(manifest));
  const nodeBytes = encoder.encode(JSON.stringify(doc));

  return {
    manifest,
    doc,
    manifestEntry: {
      name: 'manifest.json',
      method: ZIP_METHOD_STORE,
      compressedBytes: manifestBytes,
      uncompressedSizeHeader: manifestBytes.byteLength,
      crc32Header: crc32(manifestBytes),
    },
    nodeEntry: {
      name: `nodes/${manifest.rootNodeId}.json`,
      method: ZIP_METHOD_STORE,
      compressedBytes: nodeBytes,
      uncompressedSizeHeader: nodeBytes.byteLength,
      crc32Header: crc32(nodeBytes),
    },
  };
}

/* -------------------------------------------------------------------------- */
/* City Preset Helper & Recording Canvas 2D Spy                               */
/* -------------------------------------------------------------------------- */

function buildPresetCityDocAndScene(presetId: string): {
  doc: MapDocumentV1;
  scene: RenderScene;
  layout: StreetLayoutScene;
} {
  const preset = CITY_BLUEPRINT_PRESETS.find((p) => p.id === presetId);
  if (!preset) {
    throw new Error(`Missing city blueprint preset "${presetId}"`);
  }
  const doc = generateSettlementStreetMap({
    seed: `wave1-gate0-${presetId}`,
    title: preset.blueprint.title ?? preset.name,
    scaleKind: 'settlement',
    settlementKind: preset.blueprint.settlementKind ?? 'capital',
    cityBlueprint: preset.blueprint,
    themeId: 'parchment-fantasy',
  });
  const scene = buildRenderScene(doc);
  if (!scene.streetLayout) {
    throw new Error(`Expected streetLayout for preset "${presetId}"`);
  }
  return { doc, scene, layout: scene.streetLayout };
}

interface RecordedStrokeSubpath {
  points: Vec2[];
  closed: boolean;
  strokeStyle: string;
  lineWidth: number;
}

interface RecordingCanvasMock {
  ctx: CanvasRenderingContext2D;
  strokedSubpaths: RecordedStrokeSubpath[];
  totalStrokedSegments: number;
}

function createRecordingCanvasMock(): RecordingCanvasMock {
  const strokedSubpaths: RecordedStrokeSubpath[] = [];
  let totalStrokedSegments = 0;

  let currentStrokeStyle = '#000000';
  let currentFillStyle = '#000000';
  let currentLineWidth = 1;
  let currentSubpaths: Array<{ points: Vec2[]; closed: boolean }> = [];
  let activeSubpath: { points: Vec2[]; closed: boolean } | null = null;

  type Mat2D = [number, number, number, number, number, number];
  let mat: Mat2D = [1, 0, 0, 1, 0, 0];
  const stack: Array<{
    mat: Mat2D;
    strokeStyle: string;
    fillStyle: string;
    lineWidth: number;
  }> = [];

  const toWorld = (x: number, y: number): Vec2 => [
    mat[0] * x + mat[2] * y + mat[4],
    mat[1] * x + mat[3] * y + mat[5],
  ];

  const multiply = (a: Mat2D, b: Mat2D): Mat2D => [
    a[0] * b[0] + a[2] * b[1],
    a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4],
    a[1] * b[4] + a[3] * b[5] + a[5],
  ];

  const mockCtx = {
    canvas: { width: 1600, height: 1000 },
    get strokeStyle() {
      return currentStrokeStyle;
    },
    set strokeStyle(v: unknown) {
      currentStrokeStyle = typeof v === 'string' ? v : String(v);
    },
    get fillStyle() {
      return currentFillStyle;
    },
    set fillStyle(v: unknown) {
      currentFillStyle = typeof v === 'string' ? v : String(v);
    },
    get lineWidth() {
      return currentLineWidth;
    },
    set lineWidth(v: number) {
      currentLineWidth = Number(v);
    },
    globalAlpha: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    miterLimit: 10,
    lineDashOffset: 0,
    font: '12px sans-serif',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    shadowColor: 'transparent',
    shadowBlur: 0,
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    globalCompositeOperation: 'source-over',
    save() {
      stack.push({
        mat: [...mat] as Mat2D,
        strokeStyle: currentStrokeStyle,
        fillStyle: currentFillStyle,
        lineWidth: currentLineWidth,
      });
    },
    restore() {
      const prev = stack.pop();
      if (prev) {
        mat = prev.mat;
        currentStrokeStyle = prev.strokeStyle;
        currentFillStyle = prev.fillStyle;
        currentLineWidth = prev.lineWidth;
      }
    },
    setTransform(a: number, b: number, c: number, d: number, e: number, f: number) {
      mat = [a, b, c, d, e, f];
    },
    resetTransform() {
      mat = [1, 0, 0, 1, 0, 0];
    },
    translate(tx: number, ty: number) {
      mat = multiply(mat, [1, 0, 0, 1, tx, ty]);
    },
    scale(sx: number, sy: number) {
      mat = multiply(mat, [sx, 0, 0, sy, 0, 0]);
    },
    rotate(rad: number) {
      const c = Math.cos(rad);
      const s = Math.sin(rad);
      mat = multiply(mat, [c, s, -s, c, 0, 0]);
    },
    beginPath() {
      currentSubpaths = [];
      activeSubpath = null;
    },
    moveTo(x: number, y: number) {
      activeSubpath = { points: [toWorld(x, y)], closed: false };
      currentSubpaths.push(activeSubpath);
    },
    lineTo(x: number, y: number) {
      const pt = toWorld(x, y);
      if (!activeSubpath) {
        activeSubpath = { points: [pt], closed: false };
        currentSubpaths.push(activeSubpath);
      } else {
        activeSubpath.points.push(pt);
      }
    },
    quadraticCurveTo(_cpx: number, _cpy: number, x: number, y: number) {
      this.lineTo(x, y);
    },
    bezierCurveTo(
      _cp1x: number,
      _cp1y: number,
      _cp2x: number,
      _cp2y: number,
      x: number,
      y: number,
    ) {
      this.lineTo(x, y);
    },
    arc(x: number, y: number, r: number) {
      const p0 = toWorld(x + r, y);
      if (!activeSubpath) {
        activeSubpath = { points: [p0], closed: false };
        currentSubpaths.push(activeSubpath);
      } else {
        activeSubpath.points.push(p0);
      }
    },
    ellipse(x: number, y: number, rx: number) {
      this.arc(x, y, rx);
    },
    rect(x: number, y: number, w: number, h: number) {
      activeSubpath = {
        points: [
          toWorld(x, y),
          toWorld(x + w, y),
          toWorld(x + w, y + h),
          toWorld(x, y + h),
        ],
        closed: true,
      };
      currentSubpaths.push(activeSubpath);
    },
    roundRect(x: number, y: number, w: number, h: number) {
      this.rect(x, y, w, h);
    },
    closePath() {
      if (activeSubpath) {
        activeSubpath.closed = true;
      }
    },
    stroke() {
      for (const sp of currentSubpaths) {
        if (sp.points.length >= 2) {
          totalStrokedSegments += sp.points.length - 1;
          strokedSubpaths.push({
            points: sp.points,
            closed: sp.closed,
            strokeStyle: currentStrokeStyle,
            lineWidth: currentLineWidth,
          });
        }
      }
    },
    fill() {
      // No-op for stroke spy
    },
    clip() {
      // No-op
    },
    fillRect() {
      // No-op
    },
    strokeRect(x: number, y: number, w: number, h: number) {
      totalStrokedSegments += 4;
      strokedSubpaths.push({
        points: [
          toWorld(x, y),
          toWorld(x + w, y),
          toWorld(x + w, y + h),
          toWorld(x, y + h),
        ],
        closed: true,
        strokeStyle: currentStrokeStyle,
        lineWidth: currentLineWidth,
      });
    },
    clearRect() {
      // No-op
    },
    setLineDash() {
      // No-op
    },
    getLineDash() {
      return [];
    },
    fillText() {
      // No-op
    },
    strokeText() {
      // No-op
    },
    measureText(text: string) {
      return { width: text.length * 7 };
    },
    drawImage() {
      // No-op
    },
    createLinearGradient() {
      return { addColorStop() {} };
    },
    createRadialGradient() {
      return { addColorStop() {} };
    },
    createPattern() {
      return {};
    },
    createImageData(w: number, h: number) {
      return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
    },
    putImageData() {
      // No-op
    },
  };

  return {
    ctx: mockCtx as unknown as CanvasRenderingContext2D,
    strokedSubpaths,
    get totalStrokedSegments() {
      return totalStrokedSegments;
    },
  };
}

function collectGeoJsonPositions(geometry: GeoJsonGeometry): Array<[number, number]> {
  switch (geometry.type) {
    case 'Point':
      return [geometry.coordinates];
    case 'LineString':
      return geometry.coordinates;
    case 'Polygon':
      return geometry.coordinates.flat();
    case 'MultiPolygon':
      return geometry.coordinates.flat(2);
  }
}

function hasSelfIntersection(ring: readonly Vec2[]): boolean {
  const open =
    ring.length > 1 &&
    Math.hypot(
      ring[0][0] - ring[ring.length - 1][0],
      ring[0][1] - ring[ring.length - 1][1],
    ) < 1e-6
      ? ring.slice(0, -1)
      : ring;
  const n = open.length;
  if (n < 4) return false;
  for (let i = 0; i < n; i += 1) {
    const a1 = open[i];
    const a2 = open[(i + 1) % n];
    for (let j = i + 2; j < n; j += 1) {
      if (i === 0 && j === n - 1) continue;
      const b1 = open[j];
      const b2 = open[(j + 1) % n];
      if (segmentsStrictlyIntersect(a1, a2, b1, b2)) {
        return true;
      }
    }
  }
  return false;
}

function distanceOutsidePolygon(pt: Vec2, ring: readonly Vec2[]): number {
  if (pointInPolygon(pt, ring)) return 0;
  let minD = Infinity;
  for (let i = 0; i < ring.length; i += 1) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    const d = pointToSegmentDistance(pt, a, b);
    if (d < minD) minD = d;
  }
  return minD;
}

function createInMemoryStorage(): {
  storage: AiVisionStorageLike;
  store: Map<string, string>;
} {
  const store = new Map<string, string>();
  const storage: AiVisionStorageLike = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
  };
  return { storage, store };
}

function flattenPlugins(input: unknown): Plugin[] {
  const out: Plugin[] = [];
  const walk = (item: unknown): void => {
    if (Array.isArray(item)) {
      for (const child of item) walk(child);
    } else if (item && typeof item === 'object' && 'name' in item) {
      out.push(item as Plugin);
    }
  };
  walk(input);
  return out;
}

/* ========================================================================== */
/* 1. [ARCH-P0-1] Smooth terrain brush in schema + bridge + briefing          */
/* ========================================================================== */

describe('[ARCH-P0-1] Smooth terrain brush in schema + bridge + briefing', () => {
  it('ARCH-P0-1: validates, applies, converts, and briefs terrain:modify mode="smooth" without undefined op or prose', () => {
    const baseDoc = generateDocument('smooth-brush-seed-01', {
      cellCount: 360,
      realmCount: 3,
      settlementDensity: 0.35,
    });

    const smoothMutation: WorldMutation = {
      type: 'terrain:modify',
      mode: 'smooth',
      center: [800, 500],
      radius: 80,
      delta: 0.4,
      reason: '丘陵柔化',
    };

    const validation = validateWorldMutation(smoothMutation);
    expect(validation.ok).toBe(true);

    const mutated = applyMutation(baseDoc, smoothMutation, {
      actor: 'user',
      summary: '丘陵柔化',
    });
    expect(mutated.document.timeline.eventLog.length).toBeGreaterThanOrEqual(1);

    const baseMap = mapDocumentToBaseMap(mutated.document, mutated.scene);
    const snapshot = mapDocumentToSnapshotAtTick(mutated.document, mutated.scene);

    expect(snapshot.terrainMutations.length).toBeGreaterThanOrEqual(1);
    const smoothBridgeMut = snapshot.terrainMutations.find((m) =>
      m.label.includes('丘陵柔化'),
    );
    expect(smoothBridgeMut).toBeDefined();
    expect(smoothBridgeMut?.op).toBeDefined();
    expect(typeof smoothBridgeMut?.op).toBe('string');
    expect(ALL_TERRAIN_MUTATION_OPS as readonly string[]).toContain(smoothBridgeMut?.op);

    const snapCheck = validateSnapshotAtTick(snapshot);
    expect(snapCheck.ok).toBe(true);

    const zhBriefing = describeLocationAtTick(
      baseMap,
      snapshot,
      snapshot.tick,
      { coord: [800, 500], radius: 140 },
      { locale: 'zh' },
    );
    const enBriefing = describeLocationAtTick(
      baseMap,
      snapshot,
      snapshot.tick,
      { coord: [800, 500], radius: 140 },
      { locale: 'en' },
    );

    expect(zhBriefing).toContain('丘陵柔化');
    expect(zhBriefing.toLowerCase()).not.toContain('undefined');
    expect(enBriefing).toContain('丘陵柔化');
    expect(enBriefing.toLowerCase()).not.toContain('undefined');
  });
});

/* ========================================================================== */
/* 2. [ARCH-P0-2] WorldLoom blind-play spoilers, dissolved realms & routes    */
/* ========================================================================== */

describe('[ARCH-P0-2] WorldLoom blind-play spoilers, dissolved realms & deleted route tombstones', () => {
  it('ARCH-P0-2: prevents future-founded realm spoiler leak at tick=0, preserves dissolved base realms, and emits tombstone RouteDeltas for deleted routes', () => {
    const initialDoc = generateDocument('blind-play-era-seed-02', {
      cellCount: 420,
      realmCount: 3,
      settlementDensity: 0.45,
    });
    expect(initialDoc.layers.realms.length).toBeGreaterThanOrEqual(2);
    expect(initialDoc.layers.routes.length).toBeGreaterThanOrEqual(1);

    const dissolvedRealm = initialDoc.layers.realms[0];
    const dissolvedRegionId = makeRealmRegionId(dissolvedRealm.id);
    const removedRoute = initialDoc.layers.routes[0];
    const futureRealmId = 'realm_future_dawn';
    const futureRegionId = makeRealmRegionId(futureRealmId);

    const afterRealmRemove = applyMutation(initialDoc, {
      type: 'realm:remove',
      id: dissolvedRealm.id,
      reassignToRealmId: null,
    });
    const afterRouteRemove = applyMutation(afterRealmRemove.document, {
      type: 'route:remove',
      id: removedRoute.id,
    });
    const afterCreate = applyMutation(afterRouteRemove.document, {
      type: 'realm:create',
      realm: {
        id: futureRealmId,
        name: '黎明新朝',
        type: 'empire',
        color: '#2b6cb0',
        labelAnchor: [420, 420],
        allowAnyCanvas: true,
      },
    });
    const afterPoly = applyMutation(afterCreate.document, {
      type: 'realm:addPolygon',
      realmId: futureRealmId,
      ring: [
        [340, 340],
        [520, 340],
        [520, 520],
        [340, 520],
      ],
      mode: 'replace',
      subtractOthers: false,
    });

    const docWithFutureSnap = createSnapshot(afterPoly.document, {
      id: 'era_future',
      label: '第二纪元',
      era: '第二纪元',
    });

    const baseMap = mapDocumentToBaseMap(docWithFutureSnap);
    const snapshot = mapDocumentToSnapshotAtTick(docWithFutureSnap, undefined, {
      originTick: 0,
      tickStep: 1440,
      spoilers: false,
    });

    const evalAt0 = evaluateWorldAtTick(baseMap, snapshot, {
      targetTick: 0,
      spoilers: false,
    });
    const evalAt1440 = evaluateWorldAtTick(baseMap, snapshot, {
      targetTick: 1440,
      spoilers: false,
    });

    // 1. Future-founded realm MUST NOT leak as sovereign at tick=0 with spoilers=false
    expect(
      evalAt0.territories.some(
        (t) => t.orgId === futureRealmId && t.controlKind === 'sovereign',
      ),
    ).toBe(false);
    expect(evalAt0.territoryByRegionId[futureRegionId]?.orgId).not.toBe(futureRealmId);
    expect(evalAt1440.territoryByRegionId[futureRegionId]?.orgId).toBe(futureRealmId);
    expect(evalAt1440.territoryByRegionId[futureRegionId]?.controlKind).toBe('sovereign');

    // 2. Dissolved base realm MUST still exist in baseMap/factions when evaluating earlier tick=0
    expect(baseMap.regions.some((r) => r.regionId === dissolvedRegionId)).toBe(true);
    expect(evalAt0.factions.some((f) => f.orgId === dissolvedRealm.id)).toBe(true);
    expect(evalAt0.territoryByRegionId[dissolvedRegionId]?.orgId).toBe(dissolvedRealm.id);

    // 3. Deleted base route MUST emit explicit abandoned/destroyed tombstone at tick=1440
    const tombstone = snapshot.routes.find(
      (r) =>
        r.routeId === removedRoute.id &&
        r.tick === 1440 &&
        (r.status === 'abandoned' || r.status === 'destroyed'),
    );
    expect(tombstone).toBeDefined();
    expect(evalAt0.routes.find((r) => r.routeId === removedRoute.id)?.status).toBe(
      'active',
    );
    const routeAt1440 = evalAt1440.routes.find((r) => r.routeId === removedRoute.id);
    expect(routeAt1440?.status).not.toBe('active');
    if (routeAt1440) {
      expect(['abandoned', 'destroyed']).toContain(routeAt1440.status);
    }
  });
});

/* ========================================================================== */
/* 3. [ARCH-P0-4] .worldmap.zip triple zip-bomb & SHA-256 blob poisoning      */
/* ========================================================================== */

describe('[ARCH-P0-4] .worldmap.zip triple zip-bomb & SHA-256 blob poisoning', () => {
  it('ARCH-P0-4a: rejects DEFLATE asset bombs (explicit & default limits), forged-header STORE overflow, and cumulative maxTotalUncompressedBytes overflow', async () => {
    const { manifestEntry, nodeEntry, doc } = buildMinimalZipBaseEntries();
    const encoder = new TextEncoder();

    // (a1) Forged small uncompressedSize header (16B) whose real DEFLATE stream expands to 8 KiB
    const expandedPayload = new Uint8Array(8192);
    const deflatedBytes = new Uint8Array(deflateRawSync(expandedPayload));
    const validHash = sha256Hex(expandedPayload);

    const forgedSmallHeaderBomb = buildSyntheticPkzip([
      manifestEntry,
      nodeEntry,
      {
        name: `assets/${validHash}.png`,
        method: ZIP_METHOD_DEFLATE,
        compressedBytes: deflatedBytes,
        uncompressedSizeHeader: 16,
        crc32Header: crc32(expandedPayload),
      },
    ]);

    await expect(
      unpackWorldMapZip(forgedSmallHeaderBomb, { maxAssetEntryBytes: 1024 }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof StorageAdapterError && err.code === 'FILE_TOO_LARGE',
    );

    // (a2) Oversized declared DEFLATE asset entry (1 GiB) rejected under DEFAULT limits
    const defaultLimitBomb = buildSyntheticPkzip([
      manifestEntry,
      nodeEntry,
      {
        name: `assets/${validHash}.png`,
        method: ZIP_METHOD_DEFLATE,
        compressedBytes: deflatedBytes,
        uncompressedSizeHeader: 1024 * 1024 * 1024,
        crc32Header: crc32(expandedPayload),
      },
    ]);

    await expect(unpackWorldMapZip(defaultLimitBomb)).rejects.toSatisfy(
      (err: unknown) => err instanceof StorageAdapterError && err.code === 'FILE_TOO_LARGE',
    );

    // (b1) STORE entry with forged small uncompressedSize header (16B) but actual slice > maxJsonEntryBytes (1024B)
    const paddedJsonBytes = encoder.encode(JSON.stringify(doc) + ' '.repeat(4096));
    const forgedStoreZip = buildSyntheticPkzip([
      manifestEntry,
      {
        name: nodeEntry.name,
        method: ZIP_METHOD_STORE,
        compressedBytes: paddedJsonBytes,
        uncompressedSizeHeader: 16,
        crc32Header: crc32(paddedJsonBytes),
      },
    ]);

    await expect(
      unpackWorldMapZip(forgedStoreZip, { maxJsonEntryBytes: 1024 }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof StorageAdapterError && err.code === 'FILE_TOO_LARGE',
    );

    // (b2) Multi-entry archive whose cumulative uncompressed size exceeds maxTotalUncompressedBytes (2048B)
    const assetEntries: RawZipEntrySpec[] = [1, 2, 3].map((idx) => {
      const payload = new Uint8Array(1024).fill(idx);
      const hash = sha256Hex(payload);
      return {
        name: `assets/${hash}.png`,
        method: ZIP_METHOD_STORE,
        compressedBytes: payload,
        uncompressedSizeHeader: payload.byteLength,
        crc32Header: crc32(payload),
      };
    });

    const cumulativeZip = buildSyntheticPkzip([
      manifestEntry,
      nodeEntry,
      ...assetEntries,
    ]);

    await expect(
      unpackWorldMapZip(cumulativeZip, {
        maxAssetEntryBytes: 1500,
        maxTotalUncompressedBytes: 2048,
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof StorageAdapterError && err.code === 'FILE_TOO_LARGE',
    );
  });

  it('ARCH-P0-4b: rejects assets/<64-hex>.png SHA-256 hash poisoning attack with INVALID_DOCUMENT', async () => {
    const { manifestEntry, nodeEntry } = buildMinimalZipBaseEntries();
    const expectedCleanHash = sha256Hex('clean-trusted-backdrop-image');
    const tamperedBytes = new TextEncoder().encode('poisoned-mismatched-payload-bytes');

    const poisonedZip = buildSyntheticPkzip([
      manifestEntry,
      nodeEntry,
      {
        name: `assets/${expectedCleanHash}.png`,
        method: ZIP_METHOD_STORE,
        compressedBytes: tamperedBytes,
        uncompressedSizeHeader: tamperedBytes.byteLength,
        crc32Header: crc32(tamperedBytes),
      },
    ]);

    await expect(unpackWorldMapZip(poisonedZip)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof StorageAdapterError && err.code === 'INVALID_DOCUMENT',
    );
  });
});

/* ========================================================================== */
/* 4. [ARCH-P0-5] Lossless MapDocumentV1 <-> BaseMapDocument round-trip       */
/* ========================================================================== */

describe('[ARCH-P0-5] Lossless MapDocumentV1 <-> BaseMapDocument round-trip & city scale preservation', () => {
  it('ARCH-P0-5: merges host-added BaseMapPlace on round-trip while preserving realms, routes, wms.* extensions, and metric city scale', () => {
    const baseDoc = generateDocument('roundtrip-bridge-seed-04', {
      cellCount: 360,
      realmCount: 3,
      settlementDensity: 0.4,
    });
    baseDoc.scaleKind = 'settlement';
    baseDoc.coordinateSystem.scale = {
      units: 'm',
      unitsPerLogicalUnit: 2.5,
    };
    baseDoc.extensions['wms.customMeta'] = {
      preservedToken: 'wave1-roundtrip-sentinel',
      nested: { depth: 2 },
    };
    if (!baseDoc.extensionsUsed.includes('wms.customMeta')) {
      baseDoc.extensionsUsed.push('wms.customMeta');
    }

    const originalRealmIds = baseDoc.layers.realms.map((r) => r.id);
    const originalRouteIds = baseDoc.layers.routes.map((r) => r.id);
    const originalSettlementCount = baseDoc.layers.settlements.length;
    expect(originalRealmIds.length).toBeGreaterThanOrEqual(2);
    expect(originalRouteIds.length).toBeGreaterThanOrEqual(1);

    const baseMap = mapDocumentToBaseMap(baseDoc);
    const hostPlaceId = 'host::place::lantern_watch';
    baseMap.places.push({
      placeId: hostPlaceId,
      name: '提灯哨塔',
      coord: [640, 420],
      kind: 'fortress',
      regionId: baseMap.regions[0]?.regionId,
    });

    const restored = baseMapToMapDocument(baseMap);

    const hostSettlement = restored.layers.settlements.find((s) => s.id === hostPlaceId);
    expect(hostSettlement).toBeDefined();
    expect(hostSettlement?.name).toBe('提灯哨塔');
    expect(hostSettlement?.position).toEqual([640, 420]);
    expect(restored.layers.settlements.length).toBe(originalSettlementCount + 1);

    expect(restored.layers.realms.map((r) => r.id)).toEqual(originalRealmIds);
    expect(restored.layers.routes.map((r) => r.id)).toEqual(originalRouteIds);
    expect(restored.extensions['wms.customMeta']).toEqual({
      preservedToken: 'wave1-roundtrip-sentinel',
      nested: { depth: 2 },
    });
    expect(restored.coordinateSystem.scale.units).toBe('m');
    expect(restored.coordinateSystem.scale.unitsPerLogicalUnit).toBeCloseTo(2.5, 6);

    const useMapStudioSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'src', 'state', 'useMapStudio.ts'),
      'utf8',
    );
    expect(useMapStudioSrc).not.toMatch(/unitsPerLogicalUnit\s*\*\s*1000\b/);
  });
});

/* ========================================================================== */
/* 5. [ARCH-P1-1] Static map-document.v1.schema.json alignment                */
/* ========================================================================== */

describe('[ARCH-P1-1] Static map-document.v1.schema.json alignment with validate.ts', () => {
  it('ARCH-P1-1: aligns static JSON Schema bounds, optional timeline, all 30 WorldMutation allOf branches, and wms.* $defs with validate.ts', () => {
    const schemaPath = path.join(REPO_ROOT, 'schemas', 'map-document.v1.schema.json');
    const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8')) as {
      required?: string[];
      properties?: {
        generator?: {
          properties?: {
            params?: {
              properties?: {
                cellCount?: { minimum?: number };
              };
            };
          };
        };
      };
      $defs?: Record<string, unknown>;
    };

    const defs = (schema.$defs ?? {}) as Record<string, Record<string, unknown>>;

    const cellCountMin =
      schema.properties?.generator?.properties?.params?.properties?.cellCount?.minimum;
    expect(typeof cellCountMin).toBe('number');
    expect(cellCountMin).toBeLessThanOrEqual(16);

    const backdropProps = (defs.BackdropImageConfig?.properties ?? {}) as Record<
      string,
      { maximum?: number }
    >;
    expect(backdropProps.brightness?.maximum).toBeGreaterThanOrEqual(3);

    const zLayerProps = (defs.ZLayer?.properties ?? {}) as Record<
      string,
      { type?: string }
    >;
    expect(zLayerProps.zIndex?.type).toBe('number');

    expect(schema.required ?? []).not.toContain('timeline');

    const eventLogProps = (defs.WorldEventLogEntry?.properties ?? {}) as Record<
      string,
      {
        properties?: { type?: { enum?: string[] } };
        allOf?: Array<{ if?: { properties?: { type?: { const?: string } } } }>;
      }
    >;
    const mutationEnum = eventLogProps.mutation?.properties?.type?.enum ?? [];
    expect(mutationEnum.length).toBeGreaterThanOrEqual(30);

    const allOfCoveredTypes = new Set(
      (eventLogProps.mutation?.allOf ?? [])
        .map((branch) => branch?.if?.properties?.type?.const)
        .filter((t): t is string => typeof t === 'string'),
    );
    const missingFromAllOf = mutationEnum.filter((t) => !allOfCoveredTypes.has(t));
    expect(missingFromAllOf).toEqual([]);
    for (const requiredType of [
      'settlement:create',
      'route:create',
      'realm:update',
      'province:create',
      'meta:update',
      'world:batch',
    ]) {
      expect(allOfCoveredTypes.has(requiredType)).toBe(true);
    }

    const wmsDefKeys = Object.keys(defs).filter((k) => /wms/i.test(k));
    expect(wmsDefKeys.length).toBeGreaterThanOrEqual(3);
    const wmsDefsJoined = wmsDefKeys.join(' ').toLowerCase();
    expect(wmsDefsJoined).toContain('atlas');
    expect(wmsDefsJoined).toContain('geography');
    expect(wmsDefsJoined).toMatch(/streetlayout|street_layout|city/);
  });
});

/* ========================================================================== */
/* 6. [ARCH-P1-3] RFC 7946 GeoJSON bounds clamping & metric city export       */
/* ========================================================================== */

describe('[ARCH-P1-3] RFC 7946 GeoJSON bounds clamping & metric city submap export', () => {
  it('ARCH-P1-3: clamps out-of-bounds full-world coordinates to WGS84 limits and exports metric city submaps with local degree span and >=20 features', () => {
    const worldDoc = generateDocument('geojson-clamp-seed-06', {
      cellCount: 220,
      realmCount: 2,
      settlementDensity: 0.2,
    });
    worldDoc.layers.settlements.push(
      {
        id: 'oob_nw',
        name: '北西越界哨所',
        kind: 'fortress',
        status: 'thriving',
        position: [-500, -500],
        realmId: null,
        importance: 3,
        source: 'manual',
      },
      {
        id: 'oob_se',
        name: '南东越界哨所',
        kind: 'fortress',
        status: 'thriving',
        position: [3000, 2000],
        realmId: null,
        importance: 3,
        source: 'manual',
      },
    );

    const worldGeo = exportToGeoJSON(worldDoc, { preset: 'full-world' });
    expect(worldGeo.features.length).toBeGreaterThan(0);

    for (const feature of worldGeo.features) {
      const positions = collectGeoJsonPositions(feature.geometry);
      for (const [lon, lat] of positions) {
        expect(Number.isFinite(lon)).toBe(true);
        expect(Number.isFinite(lat)).toBe(true);
        expect(lon).toBeGreaterThanOrEqual(-180);
        expect(lon).toBeLessThanOrEqual(180);
        expect(lat).toBeGreaterThanOrEqual(-90);
        expect(lat).toBeLessThanOrEqual(90);
      }
    }

    const { doc: cityDoc } = buildPresetCityDocAndScene('river-island-canal-venice');
    expect(cityDoc.scaleKind).toBe('settlement');
    expect(cityDoc.coordinateSystem.scale.units).toBe('m');
    expect(cityDoc.extensions[STREET_LAYOUT_EXTENSION_KEY]).toBeDefined();

    const cityGeo = exportToGeoJSON(cityDoc);
    expect(cityGeo.features.length).toBeGreaterThanOrEqual(20);
    expect(cityGeo.bbox).toBeDefined();
    if (cityGeo.bbox) {
      const [minLon, minLat, maxLon, maxLat] = cityGeo.bbox;
      const lonSpan = maxLon - minLon;
      const latSpan = maxLat - minLat;
      expect(lonSpan).toBeGreaterThan(0);
      expect(latSpan).toBeGreaterThan(0);
      expect(lonSpan).toBeLessThan(1.0);
      expect(latSpan).toBeLessThan(1.0);
    }
  });
});

/* ========================================================================== */
/* 7. [ARCH-P1-5] UndoRedoManager structural sharing                          */
/* ========================================================================== */

describe('[ARCH-P1-5] UndoRedoManager structural sharing', () => {
  it('ARCH-P1-5: preserves object reference identity for untouched extensions["wms.streetLayout"] across push/undo/redo', () => {
    const { doc: cityDoc } = buildPresetCityDocAndScene('river-island-canal-venice');
    expect(cityDoc.extensions[STREET_LAYOUT_EXTENSION_KEY]).toBeDefined();

    const manager = createUndoManager(cityDoc, 50);
    const v0 = manager.getCurrent();
    const initialStreetLayoutRef = v0.extensions[STREET_LAYOUT_EXTENSION_KEY];
    expect(initialStreetLayoutRef).toBeDefined();

    const editedDoc: MapDocumentV1 = {
      ...v0,
      meta: {
        ...v0.meta,
        title: `${v0.meta.title} · 修订版`,
      },
    };
    manager.push(editedDoc);

    const v1 = manager.getCurrent();
    expect(v1.meta.title).toBe(`${v0.meta.title} · 修订版`);
    expect(v1.extensions[STREET_LAYOUT_EXTENSION_KEY]).toBe(initialStreetLayoutRef);

    const undone = manager.undo();
    expect(undone).not.toBeNull();
    expect(undone!.meta.title).toBe(v0.meta.title);
    expect(undone!.extensions[STREET_LAYOUT_EXTENSION_KEY]).toBe(initialStreetLayoutRef);

    const redone = manager.redo();
    expect(redone).not.toBeNull();
    expect(redone!.meta.title).toBe(`${v0.meta.title} · 修订版`);
    expect(redone!.extensions[STREET_LAYOUT_EXTENSION_KEY]).toBe(initialStreetLayoutRef);
  });
});

/* ========================================================================== */
/* 8. [ARCH-P1-6] & [ARCH-P2-1] Bridge / AI Vision / Vite Preview Security    */
/* ========================================================================== */

describe('[ARCH-P1-6] & [ARCH-P2-1] Security hardening: bridgeTransport, aiVisionClient & vite preview guard', () => {
  it('ARCH-P1-6 / ARCH-P2-1: sanitizes/rejects malformed bridgeTransport postMessages, keeps BYOK keys out of localStorage & cleartext HTTP, and disables preview fixture serving', async () => {
    // Part A: bridgeTransport prototype-pollution sanitization & malformed payload rejection
    let messageHandler: ((ev: MessageEventLike) => void) | null = null;
    const postedMessages: Array<{ msg: unknown; origin: string }> = [];
    const parentWindow: MessagePortTarget = {
      postMessage: (msg, origin) => {
        postedMessages.push({ msg, origin });
      },
    };
    const fakeWindow: WindowLike = {
      location: { origin: 'https://studio.example.test' },
      parent: parentWindow,
      addEventListener: (_type, listener) => {
        messageHandler = listener;
      },
      removeEventListener: () => {
        messageHandler = null;
      },
    };

    let capturedBindings: unknown = null;
    const setActiveWorldSpy = vi.fn();
    const setBindingsSpy = vi.fn((bindings: unknown) => {
      capturedBindings = bindings;
    });
    const fakeController: WorldMapController = {
      setSnapshot: vi.fn(),
      setTimeCursor: vi.fn(),
      focusTarget: vi.fn(),
      setHighlightEntities: vi.fn(),
      setTheme: vi.fn(),
      setLayerVisibility: vi.fn(),
      setActiveWorld: setActiveWorldSpy,
      setBindings: setBindingsSpy as unknown as NonNullable<
        WorldMapController['setBindings']
      >,
      resize: vi.fn(),
      destroy: vi.fn(),
      describeLocationAtTick: vi.fn(() => 'ok'),
    };

    const transport = createBridgePostMessageTransport({
      controller: fakeController,
      allowedOrigins: ['https://host.example.test'],
      parentOrigin: 'https://host.example.test',
      targetWindow: fakeWindow,
      parentWindow,
    });

    try {
      expect(messageHandler).not.toBeNull();
      const pollutedPayload = JSON.parse(
        '{"bindings":{"__proto__":{"wave1Polluted":true},"placeBindings":{},"orgBindings":{}}}',
      ) as Record<string, unknown>;

      messageHandler!({
        origin: 'https://host.example.test',
        source: parentWindow,
        data: {
          protocol: BRIDGE_TRANSPORT_PROTOCOL,
          kind: 'command',
          id: 'cmd-pollute',
          type: 'bridge:setBindings',
          payload: pollutedPayload,
        },
      });

      expect(({} as Record<string, unknown>).wave1Polluted).toBeUndefined();
      if (capturedBindings && typeof capturedBindings === 'object') {
        expect(
          Object.prototype.hasOwnProperty.call(capturedBindings, '__proto__'),
        ).toBe(false);
      }

      postedMessages.length = 0;
      setActiveWorldSpy.mockClear();
      setBindingsSpy.mockClear();

      messageHandler!({
        origin: 'https://host.example.test',
        source: parentWindow,
        data: {
          protocol: BRIDGE_TRANSPORT_PROTOCOL,
          kind: 'command',
          id: 'cmd-bad-world',
          type: 'bridge:setActiveWorld',
          payload: { worldKey: 12345 },
        },
      });
      messageHandler!({
        origin: 'https://host.example.test',
        source: parentWindow,
        data: {
          protocol: BRIDGE_TRANSPORT_PROTOCOL,
          kind: 'command',
          id: 'cmd-bad-bindings',
          type: 'bridge:setBindings',
          payload: { bindings: 'not-an-object' },
        },
      });

      const badWorldResp = postedMessages.find(
        (m) => (m.msg as { replyTo?: string }).replyTo === 'cmd-bad-world',
      )?.msg as { ok?: boolean; error?: { code?: string } } | undefined;
      const badBindingsResp = postedMessages.find(
        (m) => (m.msg as { replyTo?: string }).replyTo === 'cmd-bad-bindings',
      )?.msg as { ok?: boolean; error?: { code?: string } } | undefined;

      expect(badWorldResp?.ok).toBe(false);
      expect(badWorldResp?.error?.code).toBeTruthy();
      expect(setActiveWorldSpy).not.toHaveBeenCalled();

      expect(badBindingsResp?.ok).toBe(false);
      expect(badBindingsResp?.error?.code).toBeTruthy();
      expect(setBindingsSpy).not.toHaveBeenCalled();
    } finally {
      transport.destroy();
    }

    // Part B: aiVisionClient default sessionStorage isolation & cleartext HTTP block
    const origLocalDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    const origSessionDesc = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
    const mockLocal = createInMemoryStorage();
    const mockSession = createInMemoryStorage();
    const syntheticApiKey = 'demo-synthetic-vision-token-987654';

    Object.defineProperty(globalThis, 'localStorage', {
      value: mockLocal.storage,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'sessionStorage', {
      value: mockSession.storage,
      configurable: true,
      writable: true,
    });

    try {
      saveAiVisionConfig({
        provider: 'openai-compatible',
        baseUrl: 'https://api.example.test/v1',
        apiKey: syntheticApiKey,
        model: 'gpt-4o',
        concurrency: 2,
      });

      const localDump = Array.from(mockLocal.store.values()).join('\n');
      const sessionDump = Array.from(mockSession.store.values()).join('\n');
      expect(localDump).not.toContain(syntheticApiKey);
      expect(sessionDump).toContain(syntheticApiKey);
      expect(loadAiVisionConfig().apiKey).toBe(syntheticApiKey);
      expect(AI_VISION_STORAGE_KEY.length).toBeGreaterThan(0);

      const fetchSpy = vi.fn(
        async () => new Response(JSON.stringify({ choices: [] }), { status: 200 }),
      );
      const httpResult = await testAiVisionConnection(
        {
          provider: 'openai-compatible',
          baseUrl: 'http://example.com/v1',
          apiKey: syntheticApiKey,
          model: 'gpt-4o',
          concurrency: 1,
        },
        { fetchImpl: fetchSpy as unknown as typeof fetch },
      );

      expect(httpResult.ok).toBe(false);
      expect(httpResult.errorKind).toBe('invalid_config');
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      if (origLocalDesc) {
        Object.defineProperty(globalThis, 'localStorage', origLocalDesc);
      } else {
        delete (globalThis as Record<string, unknown>).localStorage;
      }
      if (origSessionDesc) {
        Object.defineProperty(globalThis, 'sessionStorage', origSessionDesc);
      } else {
        delete (globalThis as Record<string, unknown>).sessionStorage;
      }
    }

    // Part C: vite.config.ts MUST NOT mount /__local_fixtures__/ in configurePreviewServer
    const resolvedPlugins = flattenPlugins(viteConfig.plugins);
    const fixturesPlugin = resolvedPlugins.find(
      (p) => p.name === 'wms-local-fixtures-readonly',
    );
    const previewMiddlewareSpy = vi.fn();
    if (fixturesPlugin && typeof fixturesPlugin.configurePreviewServer === 'function') {
      const hook = fixturesPlugin.configurePreviewServer as unknown as (server: {
        middlewares: { use: typeof previewMiddlewareSpy };
      }) => void;
      hook({ middlewares: { use: previewMiddlewareSpy } });
    }
    expect(previewMiddlewareSpy).not.toHaveBeenCalled();
  });
});

/* ========================================================================== */
/* 9. [ROUTE-P0-4] Default 'fantasy' world emits 0 railways                   */
/* ========================================================================== */

describe('[ROUTE-P0-4] Era-aware railway generation', () => {
  it('ROUTE-P0-4: emits 0 railways across 5 seeds for default/fantasy worlds while still emitting railways for steam and modern presets', () => {
    const seeds = [
      'emerald-crown-108',
      'silver-fjord-204',
      'amber-haven-317',
      'ivory-crest-429',
      'azure-vale-512',
    ];

    for (const seed of seeds) {
      const defaultDoc = generateDocument(seed);
      const defaultRails = defaultDoc.layers.routes.filter((r) => r.kind === 'railway');
      expect(
        defaultRails.length,
        `expected 0 railways for default seed "${seed}", got ${defaultRails.length}`,
      ).toBe(0);

      const fantasyDoc = generateDocument(seed, undefined, { eraPreset: 'fantasy' });
      const fantasyRails = fantasyDoc.layers.routes.filter((r) => r.kind === 'railway');
      expect(
        fantasyRails.length,
        `expected 0 railways for fantasy seed "${seed}", got ${fantasyRails.length}`,
      ).toBe(0);
    }

    const steamDoc = generateDocument('emerald-crown-108', undefined, {
      eraPreset: 'steam',
    });
    const modernDoc = generateDocument('emerald-crown-108', undefined, {
      eraPreset: 'modern',
    });

    expect(
      steamDoc.layers.routes.filter((r) => r.kind === 'railway').length,
    ).toBeGreaterThanOrEqual(1);
    expect(
      modernDoc.layers.routes.filter((r) => r.kind === 'railway').length,
    ).toBeGreaterThanOrEqual(1);
  }, 60_000);
});

/* ========================================================================== */
/* 10. [FIT-P0-1/2/3] Magic wand holes, custom hitTest, Voronoi & figure-8    */
/* ========================================================================== */

describe('[FIT-P0-1] & [FIT-P0-2] & [FIT-P0-3] Magic wand holes, custom-polygon hitTest, Voronoi preservation & figure-8 safety', () => {
  it('FIT-P0-1 / FIT-P0-2: extracts annular magic-wand holes preserving inner enclaves, hits custom-polygon realms respecting holes, and preserves Voronoi mainland on append', () => {
    // Part 1: Magic wand annular ring with contrasting inner enclave hole
    const w = 100;
    const h = 100;
    const pixels = new Uint8ClampedArray(w * h * 4);

    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const off = (y * w + x) * 4;
        const inOuter = x >= 10 && x < 90 && y >= 10 && y < 90;
        const inInner = x >= 35 && x < 65 && y >= 35 && y < 65;
        if (inInner) {
          pixels[off] = 230;
          pixels[off + 1] = 180;
          pixels[off + 2] = 40;
          pixels[off + 3] = 255;
        } else if (inOuter) {
          pixels[off] = 40;
          pixels[off + 1] = 120;
          pixels[off + 2] = 220;
          pixels[off + 3] = 255;
        } else {
          pixels[off] = 250;
          pixels[off + 1] = 250;
          pixels[off + 2] = 250;
          pixels[off + 3] = 255;
        }
      }
    }

    const wand = extractMagicWandPolygonFromPixels(
      pixels,
      w,
      h,
      [15, 50],
      [0, 0, 1000, 1000],
      { tolerance: 16, simplifyEpsilon: 0.8 },
    );

    expect(wand).not.toBeNull();
    const holes: Vec2[][] = wand!.holes ?? [];
    expect(wand!.holes).toBeDefined();
    expect(holes.length).toBeGreaterThanOrEqual(1);
    expect(holes.some((hole: Vec2[]) => pointInPolygon([500, 500], hole))).toBe(true);

    let doc = generateDocument('enclave-hole-seed-10', {
      template: 'blank-ocean',
      cellCount: 200,
      realmCount: 0,
      settlementDensity: 0,
    });
    doc = applyMutation(doc, {
      type: 'realm:create',
      realm: {
        id: 'realm_enclave',
        name: '中庭飞地',
        type: 'city_state',
        color: '#d69e2e',
        labelAnchor: [500, 500],
        allowAnyCanvas: true,
      },
    }).document;
    doc = applyMutation(doc, {
      type: 'realm:addPolygon',
      realmId: 'realm_enclave',
      ring: [
        [380, 380],
        [620, 380],
        [620, 620],
        [380, 620],
      ],
      mode: 'replace',
      subtractOthers: false,
    }).document;
    doc = applyMutation(doc, {
      type: 'realm:create',
      realm: {
        id: 'realm_annulus',
        name: '环城联邦',
        type: 'federation',
        color: '#3182ce',
        labelAnchor: [200, 500],
        allowAnyCanvas: true,
      },
    }).document;

    const afterAnnulus = applyMutation(doc, {
      type: 'realm:addPolygon',
      realmId: 'realm_annulus',
      ring: wand!.ring,
      holes: wand!.holes,
      mode: 'replace',
      subtractOthers: true,
    });

    const enclaveAfter = afterAnnulus.scene.realms.find((r) => r.id === 'realm_enclave');
    expect(enclaveAfter).toBeDefined();
    expect(enclaveAfter!.polygons.length).toBeGreaterThanOrEqual(1);
    expect(enclaveAfter!.area).toBeGreaterThan(20_000);

    // Part 2: hitTest custom-polygon realm on blank-ocean (respecting holes)
    const hitRing = hitTest(afterAnnulus.scene, [200, 500]);
    expect(hitRing.kind).toBe('realm');
    expect(hitRing.entityId).toBe('realm_annulus');

    const hitHole = hitTest(afterAnnulus.scene, [500, 500]);
    expect(hitHole.entityId).not.toBe('realm_annulus');
    expect(hitHole.kind).toBe('realm');
    expect(hitHole.entityId).toBe('realm_enclave');

    // Part 3: Non-destructive Voronoi materialization on realm:addPolygon append
    const procDoc = generateDocument('voronoi-preserve-seed-10', {
      cellCount: 600,
      realmCount: 3,
      settlementDensity: 0.3,
    });
    const beforeScene = buildRenderScene(procDoc);
    const targetRealm = beforeScene.realms.find((r) => r.area > 5000);
    expect(targetRealm).toBeDefined();

    const beforeArea = targetRealm!.area;
    const appendRes = applyMutation(procDoc, {
      type: 'realm:addPolygon',
      realmId: targetRealm!.id,
      ring: [
        [40, 40],
        [80, 40],
        [80, 80],
        [40, 80],
      ],
      mode: 'append',
      subtractOthers: false,
    });

    const afterRealm = appendRes.scene.realms.find((r) => r.id === targetRealm!.id);
    expect(afterRealm).toBeDefined();
    expect(afterRealm!.area).toBeGreaterThanOrEqual(beforeArea * 0.5 + 1000);
  });

  it('FIT-P0-3: keeps self-intersecting figure-8 polygons finite, simple, and in-bounds in polygonCentroid, polygonBoolean, and realm:addPolygon', () => {
    const symFig8: Vec2[] = [
      [0, 0],
      [100, 100],
      [100, 0],
      [0, 100],
    ];
    const asymFig8: Vec2[] = [
      [0, 0],
      [100, 100],
      [100, 0],
      [0, 100.005],
    ];

    for (const fig8 of [symFig8, asymFig8]) {
      const c = polygonCentroid(fig8);
      expect(Number.isFinite(c[0])).toBe(true);
      expect(Number.isFinite(c[1])).toBe(true);
      expect(c[0]).toBeGreaterThanOrEqual(0);
      expect(c[0]).toBeLessThanOrEqual(100);
      expect(c[1]).toBeGreaterThanOrEqual(0);
      expect(c[1]).toBeLessThanOrEqual(100.01);

      const merged = mergeRealmPolygons([], [fig8]);
      expect(merged.length).toBeGreaterThanOrEqual(1);
      let totalArea = 0;
      for (const poly of merged) {
        expect(poly.length).toBeGreaterThanOrEqual(1);
        expect(hasSelfIntersection(poly[0])).toBe(false);
        totalArea += polygonArea(poly[0]);
      }
      expect(totalArea).toBeGreaterThan(1000);

      let doc = generateDocument('fig8-safety-seed-10', {
        template: 'blank-ocean',
        cellCount: 160,
        realmCount: 0,
        settlementDensity: 0,
      });
      doc = applyMutation(doc, {
        type: 'realm:create',
        realm: {
          id: 'realm_fig8',
          name: '双环半岛',
          type: 'republic',
          color: '#2f855a',
          labelAnchor: [50, 50],
          allowAnyCanvas: true,
        },
      }).document;

      const applied = applyMutation(doc, {
        type: 'realm:addPolygon',
        realmId: 'realm_fig8',
        ring: fig8,
        mode: 'replace',
        subtractOthers: false,
      });
      const realm = applied.scene.realms.find((r) => r.id === 'realm_fig8');
      expect(realm).toBeDefined();
      expect(realm!.polygons.length).toBeGreaterThanOrEqual(1);
      expect(realm!.area).toBeGreaterThan(1000);
      for (const poly of realm!.polygons) {
        expect(hasSelfIntersection(poly[0])).toBe(false);
      }
      expect(Number.isFinite(realm!.labelAnchor[0])).toBe(true);
      expect(Number.isFinite(realm!.labelAnchor[1])).toBe(true);
      expect(realm!.labelAnchor[0]).toBeGreaterThanOrEqual(0);
      expect(realm!.labelAnchor[0]).toBeLessThanOrEqual(100);
      expect(realm!.labelAnchor[1]).toBeGreaterThanOrEqual(0);
      expect(realm!.labelAnchor[1]).toBeLessThanOrEqual(100.01);
    }
  });
});

/* ========================================================================== */
/* 11. [HOUSE-P0-1/2] & [HOUSE-P1-1] & [ROUTE-P3-1] City HD Export & Geometry */
/* ========================================================================== */

describe('[HOUSE-P0-1] & [HOUSE-P0-2] & [HOUSE-P1-1] & [ROUTE-P3-1] City HD SVG/PNG LOD, zero overhang & smooth route scaleComp', () => {
  it('HOUSE-P0-1: defaults city exportToSvg to fine detail (L4 passages + roof strokes/facets) and honors explicit lodZoom=0.9 override', () => {
    const { doc: cityDoc, scene: cityScene } = buildPresetCityDocAndScene(
      'triple-ring-imperial-metropolis',
    );
    const theme = getThemeTokens('parchment-fantasy');

    const defaultSvg = exportToSvg(cityScene, cityDoc, theme);
    const lod1Svg = exportToSvg(cityScene, cityDoc, theme, { lodZoom: 0.9 });

    const extractBuildingsGroup = (svg: string): string => {
      const m = /<g id="street-buildings"[^>]*>([\s\S]*?)<\/g>/.exec(svg);
      return m ? m[0] : '';
    };
    const defaultBldgGroup = extractBuildingsGroup(defaultSvg);
    const lod1BldgGroup = extractBuildingsGroup(lod1Svg);

    const defaultLodTierMatch = /data-lod-tier="(\d+)"/.exec(defaultBldgGroup);
    const lod1LodTierMatch = /data-lod-tier="(\d+)"/.exec(lod1BldgGroup);

    expect(Number(defaultLodTierMatch?.[1] ?? 0)).toBeGreaterThanOrEqual(2);
    expect(Number(lod1LodTierMatch?.[1] ?? 0)).toBe(1);

    expect(defaultSvg).toContain('data-street-kind="passage"');
    expect(lod1Svg).not.toContain('data-street-kind="passage"');

    const defaultStrokePaths = (defaultBldgGroup.match(/stroke-width="/g) ?? []).length;
    const lod1StrokePaths = (lod1BldgGroup.match(/stroke-width="/g) ?? []).length;
    expect(defaultStrokePaths).toBeGreaterThan(lod1StrokePaths);
    expect(defaultStrokePaths).toBeGreaterThanOrEqual(1);
  }, 60_000);

  it('HOUSE-P0-2: upgrades 4x full-area exportToPng on a city scene to LOD 3 detail instead of staying stuck at LOD 1', async () => {
    const { doc: cityDoc, scene: cityScene } = buildPresetCityDocAndScene(
      'triple-ring-imperial-metropolis',
    );
    const theme = getThemeTokens('parchment-fantasy');

    const origDocumentDesc = Object.getOwnPropertyDescriptor(globalThis, 'document');
    let exportCanvasMock: RecordingCanvasMock | null = null;

    const fakeDocument = {
      createElement(tag: string) {
        if (tag !== 'canvas') return {};
        const mock = createRecordingCanvasMock();
        const canvasObj = {
          _w: 0,
          _h: 0,
          get width() {
            return this._w;
          },
          set width(v: number) {
            this._w = v;
            if (v >= 1000) exportCanvasMock = mock;
          },
          get height() {
            return this._h;
          },
          set height(v: number) {
            this._h = v;
          },
          getContext(type: string) {
            if (type !== '2d') return null;
            return mock.ctx;
          },
          toBlob(cb: (blob: Blob | null) => void) {
            cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }));
          },
        };
        return canvasObj;
      },
    };

    Object.defineProperty(globalThis, 'document', {
      value: fakeDocument,
      configurable: true,
      writable: true,
    });

    try {
      await exportToPng(cityScene, cityDoc, theme, { scale: 1, area: 'full' });
      const scale1Segments = exportCanvasMock!.totalStrokedSegments;

      await exportToPng(cityScene, cityDoc, theme, { scale: 4, area: 'full' });
      const scale4Segments = exportCanvasMock!.totalStrokedSegments;

      expect(scale4Segments).toBeGreaterThan(scale1Segments * 1.5);
      expect(scale4Segments - scale1Segments).toBeGreaterThan(500);
    } finally {
      if (origDocumentDesc) {
        Object.defineProperty(globalThis, 'document', origDocumentDesc);
      } else {
        delete (globalThis as Record<string, unknown>).document;
      }
    }
  }, 60_000);

  it('HOUSE-P1-1 / ROUTE-P3-1: enforces 0 harbor-crane & LOD 3 roof-hatch overhangs on river-island-canal-venice & triple-ring-imperial-metropolis and continuous computeRouteScaleComp', () => {
    const theme = getThemeTokens('parchment-fantasy');

    for (const presetId of [
      'river-island-canal-venice',
      'triple-ring-imperial-metropolis',
    ] as const) {
      const { scene, layout } = buildPresetCityDocAndScene(presetId);
      const palette = getStreetLayoutPalette(theme, layout);
      const spy = createRecordingCanvasMock();

      renderStreetLayoutToContext(spy.ctx, layout, theme, {
        sceneWidth: scene.width,
        sceneHeight: scene.height,
        viewportScale: 4.0,
      });

      // 1. Harbor crane strokes: 0 strokes may protrude outside landmark footprint + tight quay margin
      const harborLandmarks = (layout.landmarks ?? []).filter(
        (lm) => lm.category === 'harbor' && lm.footprint.length >= 3,
      );
      expect(
        harborLandmarks.length,
        `expected >=1 harbor landmark in ${presetId}`,
      ).toBeGreaterThanOrEqual(1);

      let checkedHarborCranes = 0;
      let harborCraneOverhangs = 0;
      for (const sp of spy.strokedSubpaths) {
        if (sp.closed || sp.points.length !== 2) continue;
        if (sp.strokeStyle !== palette.pierStroke) continue;
        const [a, b] = sp.points;
        for (const lm of harborLandmarks) {
          const [cx, cy] = polygonCentroid(lm.footprint);
          let maxR = 0;
          for (const pt of lm.footprint) {
            const d = Math.hypot(pt[0] - cx, pt[1] - cy);
            if (d > maxR) maxR = d;
          }
          // Match crane strokes whose root lies inside or right on the harbor landmark
          if (!pointInPolygon(a, lm.footprint) && Math.hypot(a[0] - cx, a[1] - cy) > maxR) {
            continue;
          }
          checkedHarborCranes += 1;
          const quayMargin = Math.min(0.45, maxR * 0.04);
          if (distanceOutsidePolygon(b, lm.footprint) > quayMargin) {
            harborCraneOverhangs += 1;
          }
        }
      }
      expect(
        checkedHarborCranes,
        `${presetId}: expected >=1 harbor crane stroke to be inspected`,
      ).toBeGreaterThanOrEqual(1);
      expect(
        harborCraneOverhangs,
        `${presetId}: ${harborCraneOverhangs} harbor crane stroke(s) protruded outside landmark footprint`,
      ).toBe(0);

      // 1b. Canonical open-ring rectangular harbor landmark crane bounds check (guards against 1.12*halfL overhang)
      const syntheticHarborFootprint: Vec2[] = [
        [200, 200],
        [260, 200],
        [260, 232],
        [200, 232],
      ];
      const syntheticHarborLayout: StreetLayoutScene = {
        settlementKind: 'port',
        style: 'port_city',
        waterFeatures: [],
        streets: [],
        blocks: [],
        landmarks: [
          {
            id: 'lm_synthetic_harbor',
            entityId: 'lm_synthetic_harbor',
            name: '试航货栈码头',
            category: 'harbor',
            size: 'large',
            position: [230, 216],
            footprint: syntheticHarborFootprint,
            accentColor: '#6c787c',
            roofColor: '#b5a18b',
          },
        ],
      };
      const synthSpy = createRecordingCanvasMock();
      renderStreetLayoutToContext(synthSpy.ctx, syntheticHarborLayout, theme, {
        sceneWidth: 600,
        sceneHeight: 400,
        viewportScale: 4.0,
      });
      const synthPalette = getStreetLayoutPalette(theme, syntheticHarborLayout);
      let synthCraneOverhangs = 0;
      let synthCraneChecked = 0;
      for (const sp of synthSpy.strokedSubpaths) {
        if (sp.closed || sp.points.length !== 2) continue;
        if (sp.strokeStyle !== synthPalette.pierStroke) continue;
        const [a, b] = sp.points;
        if (!pointInPolygon(a, syntheticHarborFootprint)) continue;
        synthCraneChecked += 1;
        if (distanceOutsidePolygon(b, syntheticHarborFootprint) > 0.6) {
          synthCraneOverhangs += 1;
        }
      }
      expect(synthCraneChecked).toBeGreaterThanOrEqual(1);
      expect(
        synthCraneOverhangs,
        'harbor crane boom protruded outside rectangular harbor landmark footprint + quay margin',
      ).toBe(0);

      // 2. LOD 3 roof tile hatch lines: 0 strokes may protrude outside their building's footprint / short-axis half-width
      const fineBuildings: StreetBuildingFootprint[] =
        typeof layout.fineBuildingSeed === 'string' && layout.fineBuildingSeed.length > 0
          ? synthesizeFineUrbanBuildings(layout, layout.fineBuildingSeed).buildings
          : [
              ...layout.blocks.flatMap((blk) => blk.buildings),
              ...(layout.suburbZones ?? []).flatMap((blk) => blk.buildings),
            ];
      expect(fineBuildings.length).toBeGreaterThan(100);

      const cellSize = 24;
      const bldgGrid = new Map<string, StreetBuildingFootprint[]>();
      for (const b of fineBuildings) {
        if (b.polygon.length < 3) continue;
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const [px, py] of b.polygon) {
          if (px < minX) minX = px;
          if (py < minY) minY = py;
          if (px > maxX) maxX = px;
          if (py > maxY) maxY = py;
        }
        const gx0 = Math.floor(minX / cellSize);
        const gx1 = Math.floor(maxX / cellSize);
        const gy0 = Math.floor(minY / cellSize);
        const gy1 = Math.floor(maxY / cellSize);
        for (let gy = gy0; gy <= gy1; gy += 1) {
          for (let gx = gx0; gx <= gx1; gx += 1) {
            const key = `${gx},${gy}`;
            const list = bldgGrid.get(key);
            if (list) list.push(b);
            else bldgGrid.set(key, [b]);
          }
        }
      }

      const roofHatchPattern = /^rgba\(\s*72\s*,\s*50\s*,\s*30\s*,/;
      let roofHatchOverhangs = 0;
      let checkedRoofHatchStrokes = 0;

      for (const sp of spy.strokedSubpaths) {
        if (sp.closed || sp.points.length !== 2) continue;
        if (!roofHatchPattern.test(sp.strokeStyle)) continue;
        const [a, b] = sp.points;
        const gx = Math.floor(a[0] / cellSize);
        const gy = Math.floor(a[1] / cellSize);
        const candidates = bldgGrid.get(`${gx},${gy}`);
        if (!candidates) continue;

        let owner: StreetBuildingFootprint | null = null;
        for (const cand of candidates) {
          if (pointInPolygon(a, cand.polygon)) {
            owner = cand;
            break;
          }
        }
        if (!owner) continue;
        checkedRoofHatchStrokes += 1;

        if (distanceOutsidePolygon(b, owner.polygon) > 0.15) {
          roofHatchOverhangs += 1;
        }
      }

      expect(checkedRoofHatchStrokes).toBeGreaterThan(50);
      expect(
        roofHatchOverhangs,
        `${presetId}: ${roofHatchOverhangs} LOD 3 roof hatch lines protruded outside their building footprint`,
      ).toBe(0);
    }

    // 3. [ROUTE-P3-1] computeRouteScaleComp must be continuous across scale = 2.0 (no -7.98% step jump)
    const c199 = computeRouteScaleComp(1.99);
    const c200 = computeRouteScaleComp(2.0);
    const c201 = computeRouteScaleComp(2.01);
    expect(Math.abs(c201 - c199)).toBeLessThan(0.02);
    expect(Math.abs(c201 - c200)).toBeLessThan(0.015);
    expect(c200).toBeLessThanOrEqual(c199 + 1e-6);
    expect(c201).toBeLessThanOrEqual(c200 + 1e-6);
  }, 60_000);
});

/* ========================================================================== */
/* 12. [ARCH-P3-1] Hygiene Scanner & [UI-P0-1/2/3] & [UI-P1-4] Invariants     */
/* ========================================================================== */

describe('[ARCH-P3-1] & [UI-P0-1/2/3] & [UI-P1-4] Hygiene scanner & Core State/CSS invariants', () => {
  it('ARCH-P3-1 / UI-P0-1 / UI-P0-2 / UI-P0-3 / UI-P1-4: upgrades hygiene scanner, binds Tailwind v4 dark-tactical variant, flags materialized atlas submaps as manual edits, shows TopBar save error, and guards Tab shortcut', () => {
    // 1. [ARCH-P3-1] check-hygiene.mjs detects forward-slash Windows drive paths AND inline bare alert() in .html files
    const hygieneScript = path.join(REPO_ROOT, 'scripts', 'check-hygiene.mjs');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wms-hygiene-gate0-'));
    try {
      const forwardSlashDrivePath = ['C:', 'Users', 'demo', 'secret.txt'].join('/');
      const inlineBareDialogHtml =
        '<!doctype html><html><body><script>' +
        'al' +
        'ert("hi");</script></body></html>\n';

      fs.writeFileSync(
        path.join(tmpDir, 'path-fixture.txt'),
        `const sample = "${forwardSlashDrivePath}";\n`,
        'utf8',
      );
      fs.writeFileSync(
        path.join(tmpDir, 'dialog-fixture.html'),
        inlineBareDialogHtml,
        'utf8',
      );

      const res = spawnSync(process.execPath, [hygieneScript], {
        cwd: tmpDir,
        encoding: 'utf8',
      });
      const combinedOutput = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
      expect(res.status).not.toBe(0);
      expect(combinedOutput).toContain('path-fixture.txt');
      expect(combinedOutput).toContain('dialog-fixture.html');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 2. [UI-P1-4] src/index.css declares Tailwind v4 @custom-variant dark bound to [data-theme="dark-tactical"]
    const indexCss = fs.readFileSync(path.join(REPO_ROOT, 'src', 'index.css'), 'utf8');
    expect(indexCss).toMatch(
      /@custom-variant\s+dark\b[\s\S]*?data-theme\s*=\s*["']dark-tactical["']/,
    );

    // 3. [UI-P0-1] hasDocumentManualEdits returns true when atlasManifest contains a materialized child submap
    const untouchedRoot = generateDocument('atlas-dirty-guard-seed-12', {
      cellCount: 300,
      realmCount: 2,
      settlementDensity: 0.35,
    });
    const rootScene = buildRenderScene(untouchedRoot);
    const baseManifest = createAtlasManifest(untouchedRoot);
    expect(hasDocumentManualEdits(untouchedRoot)).toBe(false);
    expect(hasDocumentManualEdits(untouchedRoot, baseManifest)).toBe(false);

    const anchorSettlement = untouchedRoot.layers.settlements[0];
    expect(anchorSettlement).toBeDefined();
    const materialized = materializeChildNode(baseManifest, untouchedRoot, rootScene, {
      anchorRef: {
        entityId: anchorSettlement.id,
        layer: 'settlements',
        position: anchorSettlement.position,
      },
    });
    expect(hasDocumentManualEdits(untouchedRoot, materialized.manifest)).toBe(true);

    // 4. [UI-P0-2] TopBar.tsx handles saveState === 'error' visibly
    const topBarSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'src', 'ui', 'TopBar.tsx'),
      'utf8',
    );
    expect(topBarSrc).toMatch(/saveState\s*===\s*['"]error['"]/);

    // 5. [UI-P0-3] useMapStudio.ts Tab shortcut guards open modals/dialogs AND focused interactive elements/buttons
    const useMapStudioSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'src', 'state', 'useMapStudio.ts'),
      'utf8',
    );
    const tabIdx = useMapStudioSrc.indexOf("e.key === 'Tab'");
    expect(tabIdx).toBeGreaterThan(-1);
    const tabBlockEnd = useMapStudioSrc.indexOf('setPanelsHidden', tabIdx);
    expect(tabBlockEnd).toBeGreaterThan(tabIdx);
    const tabHandlerSlice = useMapStudioSrc.slice(
      Math.max(0, tabIdx - 450),
      Math.min(useMapStudioSrc.length, tabBlockEnd + 160),
    );
    expect(tabHandlerSlice).toMatch(
      /(?:importExportOpen|aiExtractOpen|cityBlueprintModalState|pendingRegenerate|pendingSnapshotSwitch|role=["']dialog["']|aria-modal|hasOpenModal|modalOpen|isDialogOpen)/i,
    );
    expect(tabHandlerSlice).toMatch(
      /(?:BUTTON|button|closest\(|tabindex|isInteractive|focusable|document\.activeElement)/i,
    );
  });
});
