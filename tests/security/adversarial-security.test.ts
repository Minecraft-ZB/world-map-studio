import fs from 'node:fs';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  crc32,
  importWorldMapFile,
  MemoryBlobStore,
  packWorldMapZip,
  unpackWorldMapZip,
} from '../../src/adapters';
import {
  describeLocationAtTick,
  evaluateWorldAtTick,
  filterSnapshotForSpoilers,
  isItemVisibleAtTick,
  mapDocumentToBaseMap,
  mapDocumentToSnapshotAtTick,
  type BaseMapDocument,
  type WorldMapSnapshotAtTick,
} from '../../src/bridge';
import { applyMutation, buildRenderScene, createSnapshot, generateDocument } from '../../src/engine';
import {
  BRIDGE_TRANSPORT_PROTOCOL,
  createBridgePostMessageTransport,
  type MessageEventLike,
  type WindowLike,
} from '../../src/integration';
import { extractRuntimeGeometrySlots, isSafeRuntimeBackdropUrl } from '../../src/runtime';
import { createTerrainSmoothMutation, type AtlasManifest } from '../../src/schema';

interface RawZipSpecEntry {
  name: string;
  method: 0 | 8;
  payload: Uint8Array;
  declaredUncompressedSize?: number;
  declaredCompressedSize?: number;
  declaredCrc?: number;
}

function buildRawZipBlob(entries: RawZipSpecEntry[]): Blob {
  const enc = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBytes = enc.encode(e.name);
    const data = e.method === 8 ? new Uint8Array(deflateRawSync(e.payload)) : e.payload;
    const compSize = e.declaredCompressedSize ?? data.length;
    const uncompSize = e.declaredUncompressedSize ?? e.payload.length;
    const entryCrc = e.declaredCrc ?? crc32(e.payload);

    const lfh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, e.method, true);
    lv.setUint32(14, entryCrc >>> 0, true);
    lv.setUint32(18, compSize >>> 0, true);
    lv.setUint32(22, uncompSize >>> 0, true);
    lv.setUint16(26, nameBytes.length, true);
    lfh.set(nameBytes, 30);

    const cdfh = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cdfh.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, e.method, true);
    cv.setUint32(16, entryCrc >>> 0, true);
    cv.setUint32(20, compSize >>> 0, true);
    cv.setUint32(24, uncompSize >>> 0, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset >>> 0, true);
    cdfh.set(nameBytes, 46);

    localParts.push(lfh, data);
    cdParts.push(cdfh);
    offset += lfh.length + data.length;
  }

  const cdOffset = offset;
  let cdSize = 0;
  for (const part of cdParts) cdSize += part.length;

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize >>> 0, true);
  ev.setUint32(16, cdOffset >>> 0, true);

  return new Blob([...localParts, ...cdParts, eocd] as BlobPart[], { type: 'application/zip' });
}

function makeSimpleManifest(): AtlasManifest {
  return {
    format: 'world-map-studio/atlas',
    schemaVersion: '1.0.0',
    atlasId: 'atlas_sec_test',
    title: 'Security Test Atlas',
    rootNodeId: 'world',
    activeNodeId: 'world',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    nodes: {
      world: {
        nodeId: 'world',
        worldKey: 'main',
        title: 'Main',
        parentNodeId: null,
        scaleKind: 'world',
        metersPerUnit: 2500,
        seed: 'sec-1',
        generatorId: 'world',
        status: 'materialized',
      },
    },
  };
}

describe('1. Adversarial ZIP Archive Security (ADP-01, ADP-02, ADP-10, ADP-19)', () => {
  const enc = new TextEncoder();
  const manifestBytes = () => enc.encode(JSON.stringify(makeSimpleManifest()));

  it('rejects a 1000x DEFLATE asset bomb exceeding maxAssetEntryBytes', async () => {
    const bombRaw = new Uint8Array(2 * 1024 * 1024); // 2 MB of zeros -> ~2 KB deflated (~1000x)
    const zip = buildRawZipBlob([
      { name: 'manifest.json', method: 0, payload: manifestBytes() },
      { name: `assets/${'a'.repeat(64)}.png`, method: 8, payload: bombRaw },
    ]);
    await expect(
      unpackWorldMapZip(zip, { maxAssetEntryBytes: 64 * 1024 }),
    ).rejects.toThrow();
  });

  it('rejects a forged STORE entry with mismatched compressedSize vs uncompressedSize', async () => {
    const payload = new Uint8Array(1024).fill(7);
    const zip = buildRawZipBlob([
      { name: 'manifest.json', method: 0, payload: manifestBytes() },
      {
        name: `assets/${'b'.repeat(64)}.png`,
        method: 0,
        payload,
        declaredCompressedSize: 1024,
        declaredUncompressedSize: 16,
      },
    ]);
    await expect(
      unpackWorldMapZip(zip, { maxAssetEntryBytes: 4096 }),
    ).rejects.toThrow();
  });

  it('rejects duplicate Central Directory entries and blocks nodes/__proto__.json pollution', async () => {
    const doc = generateDocument('sec-proto', { cellCount: 120, realmCount: 2 });
    const docBytes = enc.encode(JSON.stringify(doc));

    const dupZip = buildRawZipBlob([
      { name: 'manifest.json', method: 0, payload: manifestBytes() },
      { name: 'manifest.json', method: 0, payload: manifestBytes() },
    ]);
    await expect(unpackWorldMapZip(dupZip)).rejects.toThrow();

    const protoZip = buildRawZipBlob([
      { name: 'manifest.json', method: 0, payload: manifestBytes() },
      { name: 'nodes/__proto__.json', method: 0, payload: docBytes },
    ]);
    await expect(unpackWorldMapZip(protoZip)).rejects.toThrow();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('rejects SHA-256 hash poisoning before writing into shared MemoryBlobStore', async () => {
    const doc = generateDocument('sec-sha', { cellCount: 120, realmCount: 2 });
    const fakeHash = '0'.repeat(64);
    const badBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 99, 99]);
    const zip = await packWorldMapZip({
      manifest: makeSimpleManifest(),
      nodes: { world: doc },
      assets: new Map([
        [fakeHash, { blob: new Blob([badBytes], { type: 'image/png' }), mimeType: 'image/png', ext: 'png' }],
      ]),
    });

    const blobStore = new MemoryBlobStore();
    const res = await importWorldMapFile(zip, { blobStore });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.message).toContain('SHA-256');
    }
    expect(await blobStore.getBlob(fakeHash)).toBeNull();
  });
});

describe('2. Blind-Play Spoiler Hard Lock & Tick Security (BRG-02, BRG-03, BRG-09, BRG-15, ENG-01)', () => {
  const baseMap: BaseMapDocument = {
    schemaVersion: '1.0.0',
    mapId: 'sec::bm',
    worldKey: 'main',
    title: '安全测试界',
    originTick: 0,
    bounds: { width: 1000, height: 600 },
    geometry: null,
    regions: [{ regionId: 'r::1', name: '王畿', center: [500, 300] }],
    places: [{ placeId: 'p::cap', name: '主城', regionId: 'r::1', coord: [500, 300], kind: 'capital' }],
  };

  it('hides future factions, dissolution, highlights, clockLabel & unbound places in blind-play', () => {
    const snap: WorldMapSnapshotAtTick = {
      tick: 1000,
      clockTick: 1000,
      clockLabel: '末日第十年',
      mode: 'current',
      spoilers: false,
      factions: [
        { orgId: 'o::base', name: '初生王朝', territoryIds: ['r::1'], dissolved: true, dissolvedAtTick: 800 },
        { orgId: 'o::future', name: '未来叛军', foundedAtTick: 500, territoryIds: [] },
      ],
      terrainMutations: [],
      territories: [
        { id: 'td::future', tick: 900, regionId: 'r::1', orgId: 'o::future', controlKind: 'occupied' },
      ],
      routes: [],
      pins: [
        {
          pinId: 'pin::future',
          kind: 'catastrophe',
          title: '未发生灾变',
          placeId: 'p::secret_unbound',
          tickLo: 700,
          tickHi: 1200,
          visibility: 'public',
          playerVisible: true,
        },
      ],
      highlightedEntityIds: ['o::future', 'r::1'],
    };

    const scrubbed = filterSnapshotForSpoilers(snap, 200, false);
    expect(scrubbed.clockTick).toBe(200);
    expect(scrubbed.clockLabel).toBeUndefined();
    expect(scrubbed.factions.map((f) => f.orgId)).toEqual(['o::base']);
    expect(scrubbed.factions[0].dissolved).toBe(false);
    expect(scrubbed.factions[0].dissolvedAtTick).toBeUndefined();
    expect(scrubbed.highlightedEntityIds).toEqual(['r::1']);

    const evaluated = evaluateWorldAtTick(baseMap, snap, { targetTick: 200, spoilers: false });
    expect(evaluated.unboundPlaces).toEqual([]);
    const brief = describeLocationAtTick(baseMap, snap, 200, { placeId: 'p::cap' }, { locale: 'zh', spoilers: false });
    expect(brief).not.toContain('末日第十年');
    expect(brief).not.toContain('未来叛军');
    expect(brief).not.toContain('已覆灭');
  });

  it('rejects NaN, Infinity, and -Infinity ticks strictly', () => {
    for (const badTick of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(isItemVisibleAtTick({ tick: 10 }, badTick, true)).toBe(false);
      expect(isItemVisibleAtTick({ tick: 10 }, badTick, false)).toBe(false);
    }
    expect(isItemVisibleAtTick({ tick: Number.NaN }, 100, true)).toBe(false);
    expect(isItemVisibleAtTick({ tickLo: 0, tickHi: Number.POSITIVE_INFINITY }, 50, false)).toBe(false);
  });

  it('sets clockTick === tick on backward scrub and maps smooth mutation to terraforming', () => {
    let doc = generateDocument('sec-tick', { cellCount: 160, realmCount: 2 });
    const mut = createTerrainSmoothMutation({
      cellIds: [0, 1, 2],
      delta: 0.5,
      reason: '平缓坡地',
    });
    const applied = applyMutation(doc, mut, { summary: '平滑山地' });
    doc = applied.document;
    // Append explicit eventLog check: smooth terrain mutation maps to 'terraforming' at converter tick
    doc = createSnapshot(doc, { id: 'chap2', label: '第二章' });
    const scene = buildRenderScene(doc);
    const bm = mapDocumentToBaseMap(doc, scene);
    const snap = mapDocumentToSnapshotAtTick(doc, scene, { tick: 0, tickStep: 100, spoilers: true });
    const fullSnap = mapDocumentToSnapshotAtTick(doc, scene, { tick: 200, tickStep: 100, spoilers: true });

    expect(snap.clockTick).toBe(0);
    expect(fullSnap.terrainMutations.some((m) => m.op === 'terraforming')).toBe(true);
    const zhBrief = describeLocationAtTick(bm, fullSnap, 200, { coord: [500, 300], radius: 2000 }, { locale: 'zh', spoilers: false });
    const enBrief = describeLocationAtTick(bm, fullSnap, 200, { coord: [500, 300], radius: 2000 }, { locale: 'en', spoilers: false });
    expect(zhBrief).not.toContain('undefined');
    expect(enBrief).not.toContain('undefined');
  });
});

describe('3. BridgeTransport & Offline Backdrop Security (BRG-11, SEC-01)', () => {
  it('enforces handshake origin lock, rejects array payloads, and strips __proto__', () => {
    const listeners = new Map<string, Set<(ev: unknown) => void>>();
    const posted: unknown[] = [];
    const mockWin: WindowLike = {
      addEventListener(type: string, cb: (ev: MessageEventLike) => void) {
        let s = listeners.get(type);
        if (!s) {
          s = new Set();
          listeners.set(type, s);
        }
        s.add(cb as (ev: unknown) => void);
      },
      removeEventListener(type: string, cb: (ev: MessageEventLike) => void) {
        listeners.get(type)?.delete(cb as (ev: unknown) => void);
      },
    };
    const peer = { postMessage: (msg: unknown) => posted.push(msg) };
    const dispatch = (origin: string, data: unknown) => {
      for (const cb of listeners.get('message') ?? []) {
        cb({ origin, source: peer, data });
      }
    };

    const seenCmds: string[] = [];
    const mockController = {
      setSnapshot: () => { seenCmds.push('setSnapshot'); },
      setTimeCursor: (tick: number) => { seenCmds.push(`setTimeCursor:${tick}`); },
      focusTarget: () => { seenCmds.push('focusTarget'); },
      setHighlightEntities: () => { seenCmds.push('setHighlightEntities'); },
      setTheme: () => { seenCmds.push('setTheme'); },
      setLayerVisibility: () => { seenCmds.push('setLayerVisibility'); },
      setActiveWorld: () => { seenCmds.push('setActiveWorld'); },
      setBindings: () => { seenCmds.push('setBindings'); },
      describeLocationAtTick: () => 'ok',
      destroy: () => {},
    };
    const transport = createBridgePostMessageTransport({
      controller: mockController as never,
      targetWindow: mockWin,
      parentWindow: peer,
      allowedOrigins: ['https://host.example'],
    });

    // Reject array payload
    dispatch('https://host.example', []);
    // Reject command before handshake
    dispatch('https://host.example', {
      protocol: BRIDGE_TRANSPORT_PROTOCOL,
      kind: 'command',
      id: 'c1',
      type: 'bridge:setTimeCursor',
      payload: { tick: 10 },
    });
    expect(seenCmds).toHaveLength(0);

    // Valid handshake
    dispatch('https://host.example', {
      protocol: BRIDGE_TRANSPORT_PROTOCOL,
      kind: 'command',
      id: 'init1',
      type: 'bridge:init',
      payload: {},
    });
    // Reject disallowed origin after lock
    dispatch('https://evil.example', {
      protocol: BRIDGE_TRANSPORT_PROTOCOL,
      kind: 'command',
      id: 'c_evil',
      type: 'bridge:setTimeCursor',
      payload: { tick: 99 },
    });
    // Reject NaN coord
    dispatch('https://host.example', {
      protocol: BRIDGE_TRANSPORT_PROTOCOL,
      kind: 'command',
      id: 'c_bad',
      type: 'bridge:focusTarget',
      payload: { coord: [Number.NaN, 10] },
    });
    expect(seenCmds).toEqual([]);
    // Strip __proto__ on valid payload
    const evilJson = JSON.parse(
      `{"protocol":"${BRIDGE_TRANSPORT_PROTOCOL}","kind":"command","id":"c_ok","type":"bridge:setTimeCursor","payload":{"tick":42,"__proto__":{"polluted":true}}}`,
    );
    dispatch('https://host.example', evilJson);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(seenCmds).toEqual(['setTimeCursor:42']);
    expect(posted.length).toBeGreaterThanOrEqual(1);
    transport.destroy();
  });

  it('blocks remote http(s), protocol-relative, and svg data URLs in offline runtime', () => {
    expect(isSafeRuntimeBackdropUrl('https://cdn.example/map.png', false)).toBe(false);
    expect(isSafeRuntimeBackdropUrl('http://cdn.example/map.png', false)).toBe(false);
    expect(isSafeRuntimeBackdropUrl('//cdn.example/map.png', true)).toBe(false);
    expect(isSafeRuntimeBackdropUrl('data:image/svg+xml;base64,PHN2Zz4=', true)).toBe(false);
    expect(isSafeRuntimeBackdropUrl('javascript:alert(1)', true)).toBe(false);
    expect(isSafeRuntimeBackdropUrl('data:image/png;base64,iVBORw0KGgo=', false)).toBe(true);

    const slots = extractRuntimeGeometrySlots(
      { backdropImage: { url: 'https://tracker.example/x.png', width: 1000, height: 600 } },
      false,
    );
    expect(slots.backdropImage?.url).toBeUndefined();
  });
});

describe('4. SillyTavern Extension Zero-API/Zero-XSS Contract & Built Bundle Smoke (ST-01, XMOD-07)', () => {
  const repoRoot = path.resolve(__dirname, '../..');

  it('enforces 0 fetch/XHR/innerHTML/native-dialogs and valid manifest in sillytavern-extension/', () => {
    const indexPath = path.join(repoRoot, 'sillytavern-extension', 'index.js');
    const manifestPath = path.join(repoRoot, 'sillytavern-extension', 'manifest.json');
    const src = fs.readFileSync(indexPath, 'utf8');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;

    expect(manifest.display_name).toBe('World Map Studio');
    expect(manifest.js).toBe('index.js');
    expect(manifest.css).toBe('style.css');
    expect(manifest.auto_update).toBe(false);

    // Strip JS block and line comments before checking executable code for forbidden calls
    const codeOnly = src
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|\s)\/\/[^\n]*/g, '$1');

    expect(codeOnly).toContain('SillyTavern?.getContext');
    expect(codeOnly).toContain('allowRemoteBackdrop: false');
    expect(codeOnly).toMatch(/closeMapPopover\(\)/);
    expect(codeOnly).not.toMatch(/\bfetch\s*\(/);
    expect(codeOnly).not.toMatch(/\bXMLHttpRequest\b/);
    expect(codeOnly).not.toMatch(/\.\s*(?:innerHTML|outerHTML|insertAdjacentHTML)\b/);
    expect(codeOnly).not.toMatch(/(?<![.\w$])(?:alert|confirm|prompt)\s*\(/);
  });

  it('verifies dist/world-map-sdk.mjs & dist/world-map-runtime.mjs when built', async () => {
    const sdkPath = path.join(repoRoot, 'dist', 'world-map-sdk.mjs');
    const rtPath = path.join(repoRoot, 'dist', 'world-map-runtime.mjs');
    if (!fs.existsSync(sdkPath) || !fs.existsSync(rtPath)) {
      return;
    }
    const sdkText = fs.readFileSync(sdkPath, 'utf8');
    const rtText = fs.readFileSync(rtPath, 'utf8');
    expect(sdkText).not.toContain('__SECRET_INTERNALS');
    expect(sdkText).not.toContain('.wm-root');
    expect(rtText).not.toContain('__SECRET_INTERNALS');
    expect(rtText).not.toContain('ZodError');
    expect(fs.existsSync(path.join(repoRoot, 'dist', 'world-map-runtime.mjs.map'))).toBe(false);

    const sdk = await import(/* @vite-ignore */ `file://${sdkPath.replace(/\\/g, '/')}`);
    expect(typeof sdk.generateDocument).toBe('function');
    expect(typeof sdk.evaluateWorldAtTick).toBe('function');
    expect(typeof sdk.describeLocationAtTick).toBe('function');
  });
});
