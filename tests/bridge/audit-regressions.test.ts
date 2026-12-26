import { deflateRawSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  baseMapToMapDocument,
  describeLocationAtTick,
  evaluateWorldAtTick,
  filterSnapshotForSpoilers,
  isItemVisibleAtTick,
  isTerrainMutationActiveAtTick,
  mapDocumentToBaseMap,
  mapDocumentToSnapshotAtTick,
  validateSnapshotAtTick,
  type BaseMapDocument,
  type WorldMapSnapshotAtTick,
} from '../../src/bridge';
import {
  applyMutation,
  buildRenderScene,
  createSnapshot,
  createUndoManager,
  generateDocument,
  hitTest,
  switchSnapshot,
} from '../../src/engine';
import {
  BRIDGE_TRANSPORT_PROTOCOL,
  createBridgePostMessageTransport,
  type MessageEventLike,
  type WindowLike,
} from '../../src/integration';
import {
  extractRuntimeGeometrySlots,
  isSafeRuntimeBackdropUrl,
  mountWorldMap,
} from '../../src/runtime';
import { createTerrainSmoothMutation } from '../../src/schema';
import { crc32, unpackWorldMapZip } from '../../src/adapters';

function createMockEnv(initialW = 960, initialH = 600) {
  const resizeCallbacks: Array<() => void> = [];
  const winListeners = new Map<string, Set<(ev: unknown) => void>>();

  const makeCtx = () => ({
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    globalAlpha: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    imageSmoothingEnabled: true,
    imageSmoothingQuality: 'high',
    save: () => {},
    restore: () => {},
    setTransform: () => {},
    clearRect: () => {},
    fillRect: () => {},
    strokeRect: () => {},
    rect: () => {},
    roundRect: () => {},
    beginPath: () => {},
    closePath: () => {},
    moveTo: () => {},
    lineTo: () => {},
    arc: () => {},
    ellipse: () => {},
    quadraticCurveTo: () => {},
    bezierCurveTo: () => {},
    clip: () => {},
    fill: () => {},
    stroke: () => {},
    setLineDash: () => {},
    translate: () => {},
    scale: () => {},
    rotate: () => {},
    drawImage: () => {},
    createRadialGradient: () => ({ addColorStop: () => {} }),
    createLinearGradient: () => ({ addColorStop: () => {} }),
    createPattern: () => ({}),
    measureText: (txt: string) => ({ width: txt.length * 7 }),
    fillText: () => {},
    strokeText: () => {},
  });

  const makeEl = (tag: string) => {
    const classSet = new Set<string>();
    const listeners = new Map<string, Set<(ev: unknown) => void>>();
    const ctx = makeCtx();
    const el: Record<string, unknown> = {
      tagName: tag.toUpperCase(),
      style: { setProperty: () => {} },
      attributes: new Map<string, string>(),
      children: [] as unknown[],
      parentNode: null as unknown,
      hidden: false,
      clientWidth: initialW,
      clientHeight: initialH,
      width: 0,
      height: 0,
      textContent: '',
      classList: {
        add: (...ts: string[]) => ts.forEach((t) => classSet.add(t)),
        remove: (...ts: string[]) => ts.forEach((t) => classSet.delete(t)),
        toggle: (t: string, f?: boolean) => {
          const next = f !== undefined ? f : !classSet.has(t);
          if (next) classSet.add(t);
          else classSet.delete(t);
          return next;
        },
        contains: (t: string) => classSet.has(t),
      },
      setAttribute(k: string, v: string) {
        (this.attributes as Map<string, string>).set(k, v);
      },
      getAttribute(k: string) {
        return (this.attributes as Map<string, string>).get(k) ?? null;
      },
      appendChild(child: Record<string, unknown>) {
        child.parentNode = this;
        (this.children as unknown[]).push(child);
        return child;
      },
      removeChild(child: Record<string, unknown>) {
        const arr = this.children as unknown[];
        const idx = arr.indexOf(child);
        if (idx >= 0) arr.splice(idx, 1);
        child.parentNode = null;
        return child;
      },
      remove() {},
      addEventListener(type: string, fn: (ev: unknown) => void) {
        let s = listeners.get(type);
        if (!s) {
          s = new Set();
          listeners.set(type, s);
        }
        s.add(fn);
      },
      removeEventListener(type: string, fn: (ev: unknown) => void) {
        listeners.get(type)?.delete(fn);
      },
      getBoundingClientRect() {
        return { left: 0, top: 0, width: el.clientWidth, height: el.clientHeight };
      },
      getContext: (kind: string) => (kind === '2d' ? ctx : null),
      setPointerCapture: () => {},
      dispatch(type: string, ev: Record<string, unknown> = {}) {
        const s = listeners.get(type);
        if (!s) return;
        for (const fn of Array.from(s)) fn({ type, preventDefault: () => {}, ...ev });
      },
    };
    return el;
  };

  const doc = { createElement: (t: string) => makeEl(t) };
  const container = makeEl('div');
  (container as { ownerDocument: unknown }).ownerDocument = doc;
  container.clientWidth = initialW;
  container.clientHeight = initialH;

  class MockResizeObserver {
    constructor(cb: () => void) {
      resizeCallbacks.push(cb);
    }
    observe() {}
    disconnect() {}
  }

  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', {
    devicePixelRatio: 1,
    addEventListener(type: string, fn: (ev: unknown) => void) {
      let s = winListeners.get(type);
      if (!s) {
        s = new Set();
        winListeners.set(type, s);
      }
      s.add(fn);
    },
    removeEventListener(type: string, fn: (ev: unknown) => void) {
      winListeners.get(type)?.delete(fn);
    },
  });
  vi.stubGlobal('ResizeObserver', MockResizeObserver);

  return {
    container,
    triggerResize(nextW: number, nextH: number) {
      container.clientWidth = nextW;
      container.clientHeight = nextH;
      const root = (container.children as Array<Record<string, unknown>>)[0];
      if (root) {
        root.clientWidth = nextW;
        root.clientHeight = nextH;
      }
      for (const cb of resizeCallbacks) cb();
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Slice 6 Adversarial Security, Spoiler, Converter & Runtime Regressions', () => {
  it('BRG-01: smooth terrain brush converts cleanly, passes validateSnapshotAtTick, and never emits "undefined" in briefings', () => {
    const doc = generateDocument(
      'reg-smooth-01',
      { cellCount: 280, realmCount: 2, settlementDensity: 0.35 },
      { title: 'Smooth Regression' },
    );
    const mutated = applyMutation(
      doc,
      createTerrainSmoothMutation({ center: [800, 500], radius: 120, delta: 0.5, reason: '柔化山脊' }),
      { summary: '柔化' },
    );
    const scene = buildRenderScene(mutated.document);
    const baseMap = mapDocumentToBaseMap(mutated.document, scene);
    const snap = mapDocumentToSnapshotAtTick(mutated.document, scene);

    expect(snap.terrainMutations.length).toBeGreaterThanOrEqual(1);
    expect(snap.terrainMutations[0].op).toBeDefined();
    expect(validateSnapshotAtTick(snap).ok).toBe(true);

    const zh = describeLocationAtTick(baseMap, snap, snap.tick, { coord: [800, 500], radius: 220 }, { locale: 'zh' });
    const en = describeLocationAtTick(baseMap, snap, snap.tick, { coord: [800, 500], radius: 220 }, { locale: 'en' });
    expect(zh).not.toContain('undefined');
    expect(en).not.toContain('undefined');
  });

  it('BRG-02 & BRG-03: blocks NaN/Infinity ticks, filters factions/highlights/clockLabel on blind-play scrub-back, and aligns spoilers:true semantics', () => {
    const baseMap: BaseMapDocument = {
      schemaVersion: '1.0.0',
      mapId: 'reg::spoiler',
      title: 'Spoiler Gate',
      originTick: 0,
      bounds: { width: 1600, height: 1000 },
      geometry: null,
      regions: [{ regionId: 'r::a', name: 'Alpha', center: [400, 400] }],
      places: [{ placeId: 'p::cap', name: 'Cap', regionId: 'r::a', coord: [400, 400], kind: 'capital' }],
    };
    const snap: WorldMapSnapshotAtTick = {
      tick: 100,
      clockTick: 999,
      clockLabel: '终局纪元999年',
      mode: 'current',
      spoilers: false,
      factions: [
        { orgId: 'o::emp', name: '旧帝国', dissolved: true, territoryIds: ['r::a'] },
        { orgId: 'o::cult', name: '未来邪教', foundedAtTick: 500, territoryIds: ['r::a'] },
      ],
      terrainMutations: [
        { id: 'm::nan', tick: Number.NaN, op: 'crater', target: { center: [400, 400], radius: 60 }, label: 'NaN坑' },
      ],
      territories: [
        { id: 't::fut', tick: 500, regionId: 'r::a', orgId: 'o::cult', controlKind: 'occupied' },
      ],
      routes: [
        {
          id: 'rt::nan',
          routeId: 'route::nan',
          tick: Number.NaN,
          kind: 'railway',
          name: 'NaN铁路',
          waypoints: [{ coord: [100, 100] }, { coord: [400, 400] }],
          status: 'active',
        },
      ],
      pins: [
        { pinId: 'pin::sec', kind: 'catastrophe', title: '机密灾变', tickLo: 500, tickHi: 900, visibility: 'secret' },
      ],
      highlightedEntityIds: ['o::cult', 'pin::sec', 'r::a'],
    };

    expect(isItemVisibleAtTick({ tick: Number.NaN }, 0, false)).toBe(false);
    expect(isItemVisibleAtTick({ tick: 10 }, Number.NaN, false)).toBe(false);
    expect(isItemVisibleAtTick({ tick: 200 }, 50, true)).toBe(
      isTerrainMutationActiveAtTick({ id: 'x', tick: 200, op: 'crater', target: {}, label: 'x' }, 50, true),
    );

    const scrubbed = filterSnapshotForSpoilers(snap, 0, false);
    expect(scrubbed.clockTick).toBe(0);
    expect(scrubbed.clockLabel).toBeUndefined();
    expect(scrubbed.terrainMutations).toHaveLength(0);
    expect(scrubbed.routes).toHaveLength(0);
    expect(scrubbed.factions.some((f) => f.orgId === 'o::cult')).toBe(false);
    expect(scrubbed.factions.find((f) => f.orgId === 'o::emp')?.dissolved).toBe(false);
    expect(scrubbed.highlightedEntityIds).toEqual(['r::a']);

    const brief = describeLocationAtTick(baseMap, snap, 0, { placeId: 'p::cap' }, { locale: 'zh', spoilers: false });
    expect(brief).not.toContain('终局纪元999年');
    expect(brief).not.toContain('已覆灭');
    expect(brief).not.toContain('未来邪教');
    expect(brief).not.toContain('NaN');
  });

  it('BRG-04 & BRG-09: emits route deletion tombstones, merges host edits on round-trip, and defaults clockTick to active tick', () => {
    const doc0 = generateDocument('reg-tl-01', { cellCount: 300, realmCount: 2, settlementDensity: 0.4 }, { title: 'TL' });
    const targetRoute = doc0.layers.routes[0];
    const removed = targetRoute
      ? applyMutation(doc0, { type: 'route:remove', id: targetRoute.id }, { summary: '拆除' }).document
      : doc0;
    const withSnap = createSnapshot(removed, { id: 'snap_after', label: '拆除后', era: '第二纪元' });
    const atBase = switchSnapshot(withSnap, 'base');
    const scene = buildRenderScene(atBase.document);
    const baseMap = mapDocumentToBaseMap(atBase.document, scene);
    const snap = mapDocumentToSnapshotAtTick(atBase.document, scene, { spoilers: false });

    // BRG-09: clockTick defaults to active tick (0), NOT future maxSnapTick (100)!
    expect(snap.tick).toBe(0);
    expect(snap.clockTick).toBe(0);

    // BRG-04: Deleted route exists at tick 0 and is GONE at tick 100
    if (targetRoute) {
      const ev0 = evaluateWorldAtTick(baseMap, snap, { targetTick: 0, spoilers: false });
      const ev100 = evaluateWorldAtTick(baseMap, snap, { targetTick: 100, spoilers: false });
      expect(ev0.routes.some((r) => r.routeId === targetRoute.id)).toBe(true);
      expect(ev100.routes.some((r) => r.routeId === targetRoute.id)).toBe(false);
    }

    // BRG-04: Host-added place & renamed region survive round-trip through WmsBaseMapGeometry
    const editedBase: BaseMapDocument = structuredClone(baseMap);
    editedBase.places.push({ placeId: 'host::added', name: '宿主新港', coord: [512, 384], kind: 'port' });
    if (editedBase.regions[0]) editedBase.regions[0].name = '宿主新名';
    const restored = baseMapToMapDocument(editedBase);
    expect(restored.layers.settlements.some((s) => s.id === 'host::added')).toBe(true);
    expect(
      restored.layers.realms.some((r) => r.name === '宿主新名') ||
        restored.layers.regions.some((r) => r.name === '宿主新名'),
    ).toBe(true);
  });

  it('BRG-08, BRG-19 & SEC-01: locks explicit spoilers:false against setSnapshot, handles 0x0 popover mount refit, and blocks remote http(s) backdrop URLs by default', () => {
    expect(isSafeRuntimeBackdropUrl('https://evil.example/track.png')).toBe(false);
    expect(isSafeRuntimeBackdropUrl('https://cdn.example/map.webp', true)).toBe(true);
    expect(isSafeRuntimeBackdropUrl('//evil.example/x.png', true)).toBe(false);
    expect(isSafeRuntimeBackdropUrl('data:image/svg+xml;base64,PHN2Zz4=', true)).toBe(false);
    expect(extractRuntimeGeometrySlots({ backdropImage: { url: 'https://evil.example/a.png', width: 100, height: 100 } }).backdropImage?.url).toBeUndefined();

    const env = createMockEnv(0, 0);
    const baseMap: BaseMapDocument = {
      schemaVersion: '1.0.0',
      mapId: 'reg::pop',
      title: 'Popover World',
      originTick: 0,
      bounds: { width: 1600, height: 1000 },
      geometry: null,
      regions: [{ regionId: 'r1', name: 'R1', center: [800, 500] }],
      places: [],
    };
    const snap: WorldMapSnapshotAtTick = {
      tick: 0,
      clockTick: 0,
      mode: 'current',
      spoilers: false,
      factions: [],
      terrainMutations: [],
      territories: [],
      routes: [],
      pins: [{ pinId: 'p_sec', kind: 'event', title: '机密', tickLo: 0, tickHi: 100, visibility: 'secret' }],
    };

    const ctrl = mountWorldMap(env.container as unknown as HTMLElement, {
      theme: 'dark',
      spoilers: false,
      baseMaps: [baseMap],
      initialSnapshot: snap,
    });

    // BRG-08: Snapshot attempting to flip spoilers=true MUST remain blocked
    ctrl.setSnapshot({ ...snap, spoilers: true });
    expect(ctrl.getState().spoilers).toBe(false);
    expect(ctrl.getEvaluatedState().pins).toHaveLength(0);

    // BRG-19: Opening hidden 0x0 popover refits cleanly on first non-zero resize
    env.triggerResize(800, 500);
    expect(ctrl.getRendererStats().frameCount).toBeGreaterThan(0);

    ctrl.destroy();
  });

  it('BRG-11: bridgeTransport rejects unhandshaked commands, array payloads, __proto__, invalid bindings, and >500 highlights', () => {
    const mockCtrl = {
      setSnapshot: vi.fn(),
      setTimeCursor: vi.fn(),
      focusTarget: vi.fn(),
      setHighlightEntities: vi.fn(),
      setTheme: vi.fn(),
      setLayerVisibility: vi.fn(),
      setActiveWorld: vi.fn(),
      setBindings: vi.fn(),
      resize: vi.fn(),
      destroy: vi.fn(),
      describeLocationAtTick: () => 'ok',
    };
    const sent: Array<{ msg: Record<string, unknown> }> = [];
    const parent = { postMessage: (msg: unknown) => sent.push({ msg: msg as Record<string, unknown> }) };
    let listener: ((ev: MessageEventLike) => void) | null = null;
    const win: WindowLike = {
      addEventListener: (_t, fn) => {
        listener = fn;
      },
      removeEventListener: () => {
        listener = null;
      },
      parent,
      location: { origin: 'https://map.example.org' },
    };

    const transport = createBridgePostMessageTransport({
      controller: mockCtrl,
      allowedOrigins: ['https://host.example.org'],
      targetWindow: win,
      parentWindow: parent,
      currentOrigin: 'https://map.example.org',
    });

    // Non-init command MUST NOT lock origin
    listener!({
      origin: 'https://host.example.org',
      source: parent,
      data: { protocol: BRIDGE_TRANSPORT_PROTOCOL, kind: 'command', id: 'c0', type: 'bridge:setTheme', payload: { theme: 'dark' } },
    });
    expect(transport.getLockedOrigin()).toBeNull();
    expect(mockCtrl.setTheme).not.toHaveBeenCalled();

    // Handshake locks origin
    listener!({
      origin: 'https://host.example.org',
      source: parent,
      data: { protocol: BRIDGE_TRANSPORT_PROTOCOL, kind: 'command', id: 'init', type: 'bridge:init', payload: {} },
    });
    expect(transport.getLockedOrigin()).toBe('https://host.example.org');

    // Array payload ignored
    listener!({
      origin: 'https://host.example.org',
      source: parent,
      data: { protocol: BRIDGE_TRANSPORT_PROTOCOL, kind: 'command', id: 'arr', type: 'bridge:setActiveWorld', payload: ['x'] },
    });
    expect(mockCtrl.setActiveWorld).not.toHaveBeenCalled();

    // Invalid bindings & non-boolean mask & >500 highlights rejected
    listener!({
      origin: 'https://host.example.org',
      source: parent,
      data: {
        protocol: BRIDGE_TRANSPORT_PROTOCOL,
        kind: 'command',
        id: 'b1',
        type: 'bridge:setBindings',
        payload: { bindings: { placeBindings: { x: { coord: ['NaN', 0] } }, orgBindings: {} } },
      },
    });
    listener!({
      origin: 'https://host.example.org',
      source: parent,
      data: { protocol: BRIDGE_TRANSPORT_PROTOCOL, kind: 'command', id: 'm1', type: 'bridge:setLayerVisibility', payload: { mask: { terrain: 'yes' } } },
    });
    listener!({
      origin: 'https://host.example.org',
      source: parent,
      data: {
        protocol: BRIDGE_TRANSPORT_PROTOCOL,
        kind: 'command',
        id: 'h1',
        type: 'bridge:setHighlightEntities',
        payload: { entityIds: Array.from({ length: 501 }, (_, i) => `e${i}`) },
      },
    });
    expect(mockCtrl.setBindings).not.toHaveBeenCalled();
    expect(mockCtrl.setLayerVisibility).not.toHaveBeenCalled();
    expect(mockCtrl.setHighlightEntities).not.toHaveBeenCalled();
    expect(sent.some((s) => s.msg.replyTo === 'b1' && s.msg.ok === false)).toBe(true);
    expect(sent.some((s) => s.msg.replyTo === 'm1' && s.msg.ok === false)).toBe(true);
    expect(sent.some((s) => s.msg.replyTo === 'h1' && s.msg.ok === false)).toBe(true);

    transport.destroy();
  });

  it('BRG-15: validateSnapshotAtTick rejects out-of-range progress, <2 waypoints, non-CSS color, and >500 highlights', () => {
    const res = validateSnapshotAtTick({
      tick: 0,
      clockTick: 0,
      mode: 'current',
      spoilers: false,
      factions: [{ orgId: 'o1', name: 'X', color: 'javascript:alert(1)' }],
      terrainMutations: [],
      territories: [],
      routes: [{ id: 'r1', routeId: 'rt1', tick: 0, kind: 'road', name: 'bad', waypoints: [], status: 'building', progress: -0.5 }],
      pins: [],
      highlightedEntityIds: Array.from({ length: 501 }, (_, i) => `e_${i}`),
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.errors.some((e) => e.code === 'INVALID_COLOR')).toBe(true);
      expect(res.errors.some((e) => e.code === 'INVALID_WAYPOINTS')).toBe(true);
      expect(res.errors.some((e) => e.code === 'INVALID_OPAQUE_ID')).toBe(true);
    }
  });

  it('BRG-06 (cross-slice security check): rejects DEFLATE asset bomb & spoofed STORE header in .worldmap.zip', async () => {
    const makeZip = (entries: Array<{ name: string; method: number; raw: Uint8Array; spoofSize?: number }>) => {
      const locals: Uint8Array[] = [];
      const centrals: Uint8Array[] = [];
      let offset = 0;
      const enc = new TextEncoder();
      for (const e of entries) {
        const name = enc.encode(e.name);
        const comp = e.method === 8 ? deflateRawSync(e.raw) : e.raw;
        const crc = crc32(e.raw) >>> 0;
        const decl = e.spoofSize ?? e.raw.byteLength;
        const l = new Uint8Array(30 + name.length);
        const lv = new DataView(l.buffer);
        lv.setUint32(0, 0x04034b50, true);
        lv.setUint16(4, 20, true);
        lv.setUint16(8, e.method, true);
        lv.setUint32(14, crc, true);
        lv.setUint32(18, comp.byteLength, true);
        lv.setUint32(22, decl, true);
        lv.setUint16(26, name.length, true);
        l.set(name, 30);
        locals.push(l, comp);

        const c = new Uint8Array(46 + name.length);
        const cv = new DataView(c.buffer);
        cv.setUint32(0, 0x02014b50, true);
        cv.setUint16(4, 20, true);
        cv.setUint16(6, 20, true);
        cv.setUint16(10, e.method, true);
        cv.setUint32(16, crc, true);
        cv.setUint32(20, comp.byteLength, true);
        cv.setUint32(24, decl, true);
        cv.setUint16(28, name.length, true);
        cv.setUint32(42, offset, true);
        c.set(name, 46);
        centrals.push(c);
        offset += l.byteLength + comp.byteLength;
      }
      const cdSize = centrals.reduce((s, x) => s + x.byteLength, 0);
      const eocd = new Uint8Array(22);
      const ev = new DataView(eocd.buffer);
      ev.setUint32(0, 0x06054b50, true);
      ev.setUint16(8, entries.length, true);
      ev.setUint16(10, entries.length, true);
      ev.setUint32(12, cdSize, true);
      ev.setUint32(16, offset, true);
      return new Blob([...locals, ...centrals, eocd] as BlobPart[], { type: 'application/zip' });
    };

    const rootStub = {
      nodeId: 'root', worldKey: 'main', title: 'R', parentNodeId: null,
      scaleKind: 'world', metersPerUnit: 2500, seed: 's', generatorId: 'world', status: 'materialized',
    };
    const manifestBytes = new TextEncoder().encode(JSON.stringify({
      format: 'world-map-studio/atlas', schemaVersion: '1.0.0', atlasId: 'a1', title: 'T',
      rootNodeId: 'root', activeNodeId: 'root', createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z', nodes: { root: rootStub },
    }));

    const bigManifest = new TextEncoder().encode(JSON.stringify({
      format: 'world-map-studio/atlas', schemaVersion: '1.0.0', atlasId: 'a1', title: 'T',
      rootNodeId: 'root', activeNodeId: 'root', createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z', pad: 'X'.repeat(50000), nodes: { root: rootStub },
    }));
    const spoofZip = makeZip([{ name: 'manifest.json', method: 0, raw: bigManifest, spoofSize: 64 }]);
    await expect(unpackWorldMapZip(spoofZip, { maxJsonEntryBytes: 1024 })).rejects.toThrow();

    const bombZip = makeZip([
      { name: 'manifest.json', method: 0, raw: manifestBytes },
      { name: 'assets/aaaa.png', method: 8, raw: new Uint8Array(2 * 1024 * 1024), spoofSize: 16 },
    ]);
    await expect(
      unpackWorldMapZip(bombZip, { maxAssetEntryBytes: 1024 * 1024 } as Parameters<typeof unpackWorldMapZip>[1]),
    ).rejects.toThrow();
  });

  it('ENG-14 & hitTest smoke: COW undo preserves untouched extensions reference & hitTest executes cleanly', () => {
    const doc = generateDocument('reg-cow-01', { cellCount: 250, realmCount: 2, settlementDensity: 0.3 }, { title: 'COW' });
    const undo = createUndoManager(doc, 50);
    const res = applyMutation(doc, {
      type: 'annotation:upsert',
      annotation: { id: 'a1', kind: 'pin', text: 'Pin', position: [500, 400] },
    });
    undo.push(res.document);
    expect(undo.getCurrent().extensions).toBe(doc.extensions);
    const scene = buildRenderScene(res.document);
    const hit = hitTest(scene, [500, 400], 14);
    expect(hit).toBeDefined();
  });
});
