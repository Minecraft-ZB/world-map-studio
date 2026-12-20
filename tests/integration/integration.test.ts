import { describe, expect, it, vi } from 'vitest';
import {
  CURRENT_SCHEMA_VERSION,
  WMS_PROTOCOL_VERSION,
  createDefaultLayerVisibility,
  createEmptyDocument,
  serializeDocument,
  type MapDocumentV1,
  type TransientOverlayPin,
  type WorldMutation,
} from '../../src/schema';
import {
  WMS_ERROR_CODES,
  WmsClientError,
  applyUrlLayerVisibility,
  buildLaunchUrl,
  createCommandMessage,
  createHostBridge,
  createWorldMapClient,
  isOriginAllowed,
  normalizeOrigin,
  parseAllowedOrigins,
  parseUrlLaunchOptions,
  type HostBridgeHandlers,
  type IframeLike,
  type MessageEventLike,
  type MessagePortTarget,
  type WindowLike,
} from '../../src/integration';
import {
  IndexedDbStorageAdapter,
  LocalFileStorageAdapter,
  MemoryAssetAdapter,
  MemoryStorageAdapter,
  StorageAdapterError,
  WORLDMAP_FILE_EXTENSION,
  parseMapFileBlob,
  sanitizeDownloadFilename,
  validateImportFileMeta,
} from '../../src/adapters';
import {
  isWmsBaseMapGeometry,
  mapDocumentToBaseMap,
  type BaseMapDocument,
} from '../../src/bridge';
import { buildRenderScene, generateDocument } from '../../src/engine';
import { getThemeTokens } from '../../src/themes';

/* -------------------------------------------------------------------------- */
/* Headless In-Memory Window / Iframe PostMessage Harness                     */
/* -------------------------------------------------------------------------- */

interface RecordedPostMessage {
  message: unknown;
  targetOrigin: string;
  transfer?: Transferable[];
}

class MockWindow implements WindowLike, MessagePortTarget {
  readonly location: { origin: string; search: string };
  parent: MessagePortTarget | null = null;
  readonly receivedPosts: RecordedPostMessage[] = [];
  private readonly listeners = new Set<(event: MessageEventLike) => void>();

  constructor(origin: string, search = '') {
    this.location = { origin, search };
  }

  addEventListener(_type: 'message', listener: (event: MessageEventLike) => void): void {
    this.listeners.add(listener);
  }

  removeEventListener(_type: 'message', listener: (event: MessageEventLike) => void): void {
    this.listeners.delete(listener);
  }

  postMessage(message: unknown, targetOrigin: string, transfer?: Transferable[]): void {
    this.receivedPosts.push({ message, targetOrigin, transfer });
  }

  dispatchIncoming(event: MessageEventLike): void {
    for (const listener of Array.from(this.listeners)) {
      listener(event);
    }
  }

  listenerCount(): number {
    return this.listeners.size;
  }
}

/**
 * Connects a simulated host window and iframe window bidirectionally in memory,
 * enforcing browser-like targetOrigin matching on delivery.
 */
function createLinkedWindowPair(
  hostOrigin = 'https://host.example.org',
  iframeOrigin = 'https://map.example.org',
) {
  const hostWin = new MockWindow(hostOrigin);
  const iframeWin = new MockWindow(iframeOrigin);

  const hostOutbox: RecordedPostMessage[] = [];
  const iframeOutbox: RecordedPostMessage[] = [];

  const hostPort: MessagePortTarget = {
    postMessage(message, targetOrigin, transfer) {
      iframeOutbox.push({ message, targetOrigin, transfer });
      if (targetOrigin === hostWin.location.origin) {
        queueMicrotask(() => {
          hostWin.dispatchIncoming({
            data: message,
            origin: iframeWin.location.origin,
            source: iframePort,
          });
        });
      }
    },
  };

  const iframePort: MessagePortTarget = {
    postMessage(message, targetOrigin, transfer) {
      hostOutbox.push({ message, targetOrigin, transfer });
      if (targetOrigin === iframeWin.location.origin) {
        queueMicrotask(() => {
          iframeWin.dispatchIncoming({
            data: message,
            origin: hostWin.location.origin,
            source: hostPort,
          });
        });
      }
    },
  };

  iframeWin.parent = hostPort;

  const iframe: IframeLike = {
    contentWindow: iframePort,
    src: `${iframeOrigin}/?mode=embed`,
  };

  return {
    hostWin,
    iframeWin,
    hostPort,
    iframePort,
    iframe,
    hostOutbox,
    iframeOutbox,
  };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function createRichTestDoc(id = 'map_test_01', title = '铁冠大陆'): MapDocumentV1 {
  const doc = createEmptyDocument({
    id,
    title,
    seed: 'iron-crown-2026',
    themeId: 'parchment-fantasy',
    timestamp: '2026-01-15T10:00:00Z',
  });
  doc.layers.realms.push({
    id: 'rlm_iron',
    name: '铁冠帝国',
    type: 'empire',
    color: '#8b3a3a',
    capitalId: 'stl_crown',
    labelAnchor: [520, 420],
    source: 'generated',
  });
  doc.layers.settlements.push(
    {
      id: 'stl_crown',
      name: '铁冠城',
      kind: 'capital',
      status: 'thriving',
      position: [520, 420],
      realmId: 'rlm_iron',
      importance: 5,
      source: 'generated',
    },
    {
      id: 'stl_eastport',
      name: '东潮港',
      kind: 'port',
      status: 'thriving',
      position: [1120, 560],
      realmId: 'rlm_iron',
      importance: 4,
      source: 'generated',
    },
  );
  return doc;
}

/* -------------------------------------------------------------------------- */
/* 1. URL Launch Mode Parser & Builder                                        */
/* -------------------------------------------------------------------------- */

describe('URL launch mode parser & builder', () => {
  it('returns safe defaults when query string is empty', () => {
    const opts = parseUrlLaunchOptions('');
    expect(opts).toEqual({
      mode: 'editor',
      controls: 'minimal',
      locale: 'zh-CN',
    });
  });

  it('parses all valid launch parameters accurately', () => {
    const opts = parseUrlLaunchOptions(
      '?mode=embed&seed=iron-crown-2026&theme=dark-tactical&layers=terrain,realms,routes&hideLayers=grid,annotations&focus=stl_crown&snapshot=snap_ch01&controls=none&parentOrigin=https%3A%2F%2Fhost.example.org&locale=en-US',
    );
    expect(opts).toEqual({
      mode: 'embed',
      seed: 'iron-crown-2026',
      theme: 'dark-tactical',
      layers: ['terrain', 'realms', 'routes'],
      hideLayers: ['grid', 'annotations'],
      focus: 'stl_crown',
      snapshot: 'snap_ch01',
      controls: 'none',
      parentOrigin: 'https://host.example.org',
      locale: 'en-US',
    });
  });

  it('safely degrades invalid, unknown, and malicious parameters without throwing', () => {
    const opts = parseUrlLaunchOptions(
      '?mode=admin&theme=neon-vapor&layers=terrain,unknown,routes,terrain&hideLayers=invalid&controls=full&parentOrigin=javascript:alert(1)&locale=fr-FR&seed=   ',
    );
    expect(opts.mode).toBe('editor');
    expect(opts.theme).toBeUndefined();
    expect(opts.layers).toEqual(['terrain', 'routes']);
    expect(opts.hideLayers).toBeUndefined();
    expect(opts.controls).toBe('minimal');
    expect(opts.parentOrigin).toBeUndefined();
    expect(opts.locale).toBe('zh-CN');
    expect(opts.seed).toBeUndefined();

    // Malformed percent encoding and wildcard parentOrigin must never throw
    expect(() =>
      parseUrlLaunchOptions('?mode=viewer&parentOrigin=*&seed=%E0%A4%A'),
    ).not.toThrow();
    expect(parseUrlLaunchOptions('?parentOrigin=https://host.example.org/path').parentOrigin).toBeUndefined();
  });

  it('builds relative and absolute launch URLs cleanly and round-trips', () => {
    const relative = buildLaunchUrl('../?keep=1#canvas', {
      mode: 'embed',
      seed: 'iron-crown-2026',
      theme: 'modern-atlas',
      layers: ['terrain', 'settlements'],
      hideLayers: ['grid'],
      focus: 'stl_crown',
      snapshot: 'snap_ch01',
      controls: 'none',
      parentOrigin: 'https://host.example.org/',
      locale: 'en-US',
    });

    expect(relative.startsWith('../?')).toBe(true);
    expect(relative.endsWith('#canvas')).toBe(true);
    expect(relative).toContain('keep=1');

    const queryOnly = relative.slice(relative.indexOf('?'), relative.indexOf('#'));
    const parsed = parseUrlLaunchOptions(queryOnly);
    expect(parsed.mode).toBe('embed');
    expect(parsed.seed).toBe('iron-crown-2026');
    expect(parsed.theme).toBe('modern-atlas');
    expect(parsed.layers).toEqual(['terrain', 'settlements']);
    expect(parsed.hideLayers).toEqual(['grid']);
    expect(parsed.focus).toBe('stl_crown');
    expect(parsed.snapshot).toBe('snap_ch01');
    expect(parsed.controls).toBe('none');
    expect(parsed.parentOrigin).toBe('https://host.example.org');
    expect(parsed.locale).toBe('en-US');

    // Invalid parentOrigin is omitted from generated URL
    const sanitized = buildLaunchUrl('https://atlas.example.org/', {
      mode: 'embed',
      parentOrigin: '*',
    });
    expect(sanitized).toBe('https://atlas.example.org/?mode=embed');
  });

  it('applies layers whitelist and hideLayers denylist cleanly', () => {
    const base = createDefaultLayerVisibility();
    const next = applyUrlLayerVisibility(base, {
      layers: ['terrain', 'realms', 'routes', 'labels'],
      hideLayers: ['labels'],
    });
    expect(next.terrain).toBe(true);
    expect(next.realms).toBe(true);
    expect(next.routes).toBe(true);
    expect(next.labels).toBe(false);
    expect(next.settlements).toBe(false);
    expect(next.grid).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* 2. Strict Origin Allowlist Security                                        */
/* -------------------------------------------------------------------------- */

describe('Strict origin allowlist parsing', () => {
  it('defaults strictly to same-origin when env allowlist is empty', () => {
    const allowed = parseAllowedOrigins('', 'https://atlas.example.org');
    expect(allowed).toEqual(['https://atlas.example.org']);
    expect(isOriginAllowed('https://atlas.example.org', allowed)).toBe(true);
    expect(isOriginAllowed('https://other.example.org', allowed)).toBe(false);
  });

  it('parses comma-separated origins, normalizes trailing slashes, and rejects wildcards/unsafe schemes', () => {
    const allowed = parseAllowedOrigins(
      'https://docs.example.org/, *, null, javascript:alert(1), file:///etc/passwd, https://game.example.com/subpath, https://wiki.example.net, https://docs.example.org',
      'https://atlas.example.org',
    );
    expect(allowed).toEqual([
      'https://atlas.example.org',
      'https://docs.example.org',
      'https://wiki.example.net',
    ]);
    expect(allowed).not.toContain('*');
    expect(normalizeOrigin('*')).toBeNull();
    expect(normalizeOrigin('null')).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* 3. Host Bridge Security, Handshake, Validation & Transferables             */
/* -------------------------------------------------------------------------- */

describe('createHostBridge security, handshake & payload validation', () => {
  it('silently drops messages from unauthorized origins or spoofed event.source', async () => {
    const iframeWin = new MockWindow('https://map.example.org');
    const parentPort = new MockWindow('https://host.example.org');
    const attackerPort = new MockWindow('https://evil.example.net');
    iframeWin.parent = parentPort;

    const rejected: Array<{ reason: string; origin: string }> = [];
    const onMutate = vi.fn();

    const bridge = createHostBridge({
      mode: 'embed',
      targetWindow: iframeWin,
      parentWindow: parentPort,
      allowedOriginsEnv: 'https://host.example.org',
      handlers: { 'world:mutate': onMutate },
      onRejectedMessage: (reason, origin) => rejected.push({ reason, origin }),
    });

    // 1. Malicious origin with real parent source
    iframeWin.dispatchIncoming({
      data: createCommandMessage('host:init', {}),
      origin: 'https://evil.example.net',
      source: parentPort,
    });

    // 2. Spoofed source claiming allowed origin
    iframeWin.dispatchIncoming({
      data: createCommandMessage('host:init', {}),
      origin: 'https://host.example.org',
      source: attackerPort,
    });

    // 3. Valid origin & source sending non-init command before handshake completes
    iframeWin.dispatchIncoming({
      data: createCommandMessage('timeline:list', {}),
      origin: 'https://host.example.org',
      source: parentPort,
    });

    await flushMicrotasks();

    expect(bridge.getLockedOrigin()).toBeNull();
    expect(parentPort.receivedPosts).toHaveLength(0);
    expect(attackerPort.receivedPosts).toHaveLength(0);
    expect(onMutate).not.toHaveBeenCalled();
    expect(rejected.map((r) => r.reason)).toEqual([
      'ORIGIN_NOT_ALLOWED',
      'SOURCE_MISMATCH',
      'HANDSHAKE_REQUIRED',
    ]);

    bridge.destroy();
    expect(iframeWin.listenerCount()).toBe(0);
  });

  it('supports proactive URL parentOrigin handshake and refuses non-whitelisted parentOrigin', () => {
    const iframeWin = new MockWindow('https://map.example.org');
    const parentPort = new MockWindow('https://host.example.org');

    // Non-whitelisted parentOrigin is ignored
    const blockedBridge = createHostBridge({
      targetWindow: iframeWin,
      parentWindow: parentPort,
      allowedOriginsEnv: 'https://host.example.org',
      parentOrigin: 'https://evil.example.net',
      handlers: {},
    });
    expect(blockedBridge.getLockedOrigin()).toBeNull();
    expect(parentPort.receivedPosts).toHaveLength(0);
    blockedBridge.destroy();

    // Whitelisted parentOrigin locks immediately and emits wms:ready to exact origin
    const activeBridge = createHostBridge({
      mode: 'embed',
      targetWindow: iframeWin,
      parentWindow: parentPort,
      allowedOriginsEnv: 'https://host.example.org',
      parentOrigin: 'https://host.example.org',
      handlers: {
        'world:mutate': vi.fn(),
        'timeline:list': vi.fn(),
      },
    });

    expect(activeBridge.getLockedOrigin()).toBe('https://host.example.org');
    expect(parentPort.receivedPosts).toHaveLength(1);
    expect(parentPort.receivedPosts[0].targetOrigin).toBe('https://host.example.org');
    expect(parentPort.receivedPosts[0].message).toMatchObject({
      protocol: WMS_PROTOCOL_VERSION,
      kind: 'event',
      type: 'wms:ready',
      payload: {
        protocolVersion: WMS_PROTOCOL_VERSION,
        schemaVersion: CURRENT_SCHEMA_VERSION,
        mode: 'embed',
      },
    });

    activeBridge.destroy();
  });

  it('locks origin on reactive host:init, rejects other allowlisted origins afterward, and validates inbound payloads', async () => {
    const iframeWin = new MockWindow('https://map.example.org');
    const parentPort = new MockWindow('https://host-a.example.org');

    const loadSpy = vi.fn((payload: { document: MapDocumentV1 }) => ({
      mapId: payload.document.meta.id,
      entityCounts: {
        regions: payload.document.layers.regions.length,
        realms: payload.document.layers.realms.length,
        settlements: payload.document.layers.settlements.length,
        routes: payload.document.layers.routes.length,
        annotations: payload.document.layers.annotations.length,
      },
      warnings: [],
    }));
    const mutateSpy = vi.fn();
    const pngBuffer = new Uint8Array([137, 80, 78, 71]).buffer;

    const bridge = createHostBridge({
      targetWindow: iframeWin,
      parentWindow: parentPort,
      allowedOriginsEnv: 'https://host-a.example.org, https://host-b.example.org',
      viewportDebounceMs: 25,
      handlers: {
        'map:load': loadSpy,
        'world:mutate': mutateSpy,
        'export:snapshot': () => ({
          mimeType: 'image/png',
          data: pngBuffer,
          width: 1600,
          height: 1000,
        }),
      },
    });

    // Reactive handshake via host:init from host-a
    const initCmd = createCommandMessage('host:init', { locale: 'zh-CN' });
    iframeWin.dispatchIncoming({
      data: initCmd,
      origin: 'https://host-a.example.org',
      source: parentPort,
    });
    await flushMicrotasks();

    expect(bridge.getLockedOrigin()).toBe('https://host-a.example.org');
    // Should have posted host:init response + wms:ready event
    expect(parentPort.receivedPosts).toHaveLength(2);
    expect(parentPort.receivedPosts[0].message).toMatchObject({
      kind: 'response',
      replyTo: initCmd.id,
      ok: true,
    });
    expect(parentPort.receivedPosts[1].message).toMatchObject({
      kind: 'event',
      type: 'wms:ready',
    });

    // Once locked to host-a, messages from host-b (even though in allowlist) are silently dropped
    iframeWin.dispatchIncoming({
      data: createCommandMessage('timeline:list', {}),
      origin: 'https://host-b.example.org',
      source: parentPort,
    });
    await flushMicrotasks();
    expect(parentPort.receivedPosts).toHaveLength(2);

    // Invalid world:mutate payload returns structured error response and never calls handler
    const badMutateCmd = createCommandMessage(
      'world:mutate',
      { mutation: { type: 'terrain:modify', mode: 'explode', radius: -5 } as unknown as WorldMutation },
    );
    iframeWin.dispatchIncoming({
      data: badMutateCmd,
      origin: 'https://host-a.example.org',
      source: parentPort,
    });
    await flushMicrotasks();

    expect(mutateSpy).not.toHaveBeenCalled();
    expect(parentPort.receivedPosts[2].message).toMatchObject({
      kind: 'response',
      replyTo: badMutateCmd.id,
      ok: false,
      error: { code: WMS_ERROR_CODES.INVALID_MUTATION },
    });

    // map:load with prototype-pollution key gets sanitized and warning is surfaced
    const pollutedDoc = JSON.parse(
      `{"__proto__":{"polluted":true},${serializeDocument(createRichTestDoc()).slice(1)}`,
    );
    const loadCmd = createCommandMessage('map:load', { document: pollutedDoc });
    iframeWin.dispatchIncoming({
      data: loadCmd,
      origin: 'https://host-a.example.org',
      source: parentPort,
    });
    await flushMicrotasks();

    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    const loadResp = parentPort.receivedPosts[3].message as {
      ok: true;
      data: { warnings: string[] };
    };
    expect(loadResp.ok).toBe(true);
    expect(loadResp.data.warnings.some((w) => w.includes('原型链污染'))).toBe(true);

    // export:snapshot with PNG ArrayBuffer passes buffer in transfer list
    const exportCmd = createCommandMessage('export:snapshot', { format: 'png' });
    iframeWin.dispatchIncoming({
      data: exportCmd,
      origin: 'https://host-a.example.org',
      source: parentPort,
    });
    await flushMicrotasks();

    expect(parentPort.receivedPosts[4].transfer).toEqual([pngBuffer]);

    // viewport:change debounces rapid updates into one emission
    const beforeViewportCount = parentPort.receivedPosts.length;
    bridge.emit('viewport:change', { center: [100, 100], zoom: 1.1, visibleBounds: [0, 0, 800, 500] });
    bridge.emit('viewport:change', { center: [200, 200], zoom: 1.5, visibleBounds: [0, 0, 800, 500] });
    bridge.emit('viewport:change', { center: [300, 300], zoom: 2.0, visibleBounds: [0, 0, 800, 500] });
    expect(parentPort.receivedPosts).toHaveLength(beforeViewportCount);
    await new Promise((r) => setTimeout(r, 45));
    expect(parentPort.receivedPosts).toHaveLength(beforeViewportCount + 1);
    expect(parentPort.receivedPosts[beforeViewportCount].message).toMatchObject({
      kind: 'event',
      type: 'viewport:change',
      payload: { center: [300, 300], zoom: 2.0 },
    });

    bridge.destroy();
  });
});

/* -------------------------------------------------------------------------- */
/* 4. End-to-End createWorldMapClient <-> createHostBridge Integration        */
/* -------------------------------------------------------------------------- */

describe('createWorldMapClient <-> createHostBridge end-to-end integration', () => {
  it('executes full Living World command lifecycle, snapshots, overlays, and events over in-memory transport', async () => {
    const pair = createLinkedWindowPair();
    let currentDoc = createRichTestDoc();
    let revision = 1;
    const overlayStore = new Map<string, TransientOverlayPin[]>();

    const handlers: HostBridgeHandlers = {
      'map:load': ({ document }) => {
        currentDoc = document;
        revision += 1;
        return {
          mapId: currentDoc.meta.id,
          entityCounts: {
            regions: currentDoc.layers.regions.length,
            realms: currentDoc.layers.realms.length,
            settlements: currentDoc.layers.settlements.length,
            routes: currentDoc.layers.routes.length,
            annotations: currentDoc.layers.annotations.length,
          },
          warnings: [],
        };
      },
      'map:generate': ({ seed }) => {
        currentDoc = createRichTestDoc(`map_${seed}`, `世界·${seed}`);
        currentDoc.generator.seed = seed;
        revision += 1;
        return {
          mapId: currentDoc.meta.id,
          seed,
          entityCounts: {
            regions: 0,
            realms: currentDoc.layers.realms.length,
            settlements: currentDoc.layers.settlements.length,
            routes: 0,
            annotations: 0,
          },
        };
      },
      'map:getDocument': ({ format }) => ({
        document: format === 'json' ? serializeDocument(currentDoc) : currentDoc,
      }),
      'view:focusEntity': ({ entityId }) => ({
        focused: entityId.length > 0,
        bounds: [400, 300, 640, 540],
      }),
      'view:highlightEntities': ({ items }) => ({ count: items.length }),
      'view:setViewport': ({ center, zoom }) => ({
        viewport: { center: center ?? [800, 500], zoom: zoom ?? 1 },
      }),
      'view:setLayers': ({ visibility }) => {
        currentDoc.view.layerVisibility = { ...currentDoc.view.layerVisibility, ...visibility };
        return { visibility: currentDoc.view.layerVisibility };
      },
      'view:setTheme': ({ themeId }) => {
        currentDoc.view.themeId = themeId;
        return { themeId };
      },
      'export:snapshot': ({ format }) => ({
        mimeType: format === 'svg' ? 'image/svg+xml' : 'application/geo+json',
        data: format === 'svg' ? '<svg id="wms"></svg>' : '{"type":"FeatureCollection","features":[]}',
        width: 1600,
        height: 1000,
      }),
      'world:mutate': ({ mutation, summary, era, actor }) => {
        revision += 1;
        const logEntry = {
          id: `evt_${revision}`,
          timestamp: '2026-02-01T00:00:00Z',
          era,
          actor,
          summary: summary ?? mutation.type,
          mutation,
        };
        currentDoc.timeline.eventLog.push(logEntry);
        return {
          mapId: currentDoc.meta.id,
          revision,
          changedLayers: ['routes', 'settlements'],
          affectedEntityIds: ['rte_demo_rail', 'stl_hub'],
          logEntry,
        };
      },
      'timeline:snapshot': (input) => {
        const snapshotId = input.id ?? `snap_${currentDoc.timeline.snapshots.length + 1}`;
        currentDoc.timeline.snapshots.push({
          id: snapshotId,
          label: input.label,
          era: input.era,
          description: input.description,
          createdAt: '2026-02-01T00:00:00Z',
          parentSnapshotId: currentDoc.timeline.activeSnapshotId,
          state: {
            overrides: currentDoc.overrides,
            layers: currentDoc.layers,
          },
        });
        currentDoc.timeline.activeSnapshotId = snapshotId;
        return {
          snapshotId,
          activeSnapshotId: snapshotId,
          snapshotCount: currentDoc.timeline.snapshots.length,
        };
      },
      'timeline:switch': ({ snapshotId }) => {
        const target =
          snapshotId === 'base'
            ? currentDoc.timeline.base
            : currentDoc.timeline.snapshots.find((s) => s.id === snapshotId);
        if (!target) {
          throw new Error(`快照不存在：${snapshotId}`);
        }
        currentDoc.timeline.activeSnapshotId = target.id;
        return {
          activeSnapshotId: target.id,
          label: target.label,
          era: target.era,
        };
      },
      'timeline:list': () => ({
        activeSnapshotId: currentDoc.timeline.activeSnapshotId,
        base: {
          id: currentDoc.timeline.base.id,
          label: currentDoc.timeline.base.label,
          era: currentDoc.timeline.base.era,
          description: currentDoc.timeline.base.description,
          createdAt: currentDoc.timeline.base.createdAt,
        },
        snapshots: currentDoc.timeline.snapshots.map((s) => ({
          id: s.id,
          label: s.label,
          era: s.era,
          description: s.description,
          createdAt: s.createdAt,
        })),
        eventLogCount: currentDoc.timeline.eventLog.length,
      }),
      'overlay:setPins': ({ namespace, pins, replace }) => {
        const prev = replace === false ? (overlayStore.get(namespace) ?? []) : [];
        const next = [...prev, ...pins];
        overlayStore.set(namespace, next);
        return { namespace, count: next.length };
      },
      'overlay:clear': ({ namespace }) => {
        if (namespace) {
          const count = overlayStore.get(namespace)?.length ?? 0;
          overlayStore.delete(namespace);
          return { clearedCount: count };
        }
        let total = 0;
        for (const list of overlayStore.values()) {
          total += list.length;
        }
        overlayStore.clear();
        return { clearedCount: total };
      },
    };

    const bridge = createHostBridge({
      mode: 'embed',
      targetWindow: pair.iframeWin,
      parentWindow: pair.hostPort,
      allowedOriginsEnv: 'https://host.example.org',
      handlers,
    });

    const client = createWorldMapClient({
      iframe: pair.iframe,
      targetOrigin: 'https://map.example.org',
      hostWindow: pair.hostWin,
      timeoutMs: 2000,
    });

    // 1. Handshake
    const readyPayload = await client.ready();
    expect(readyPayload.protocolVersion).toBe(WMS_PROTOCOL_VERSION);
    expect(client.isReady()).toBe(true);
    expect(bridge.getLockedOrigin()).toBe('https://host.example.org');

    // 2. Document load, generate & read
    const loaded = await client.loadDocument(createRichTestDoc('map_loaded', '阿瓦隆'));
    expect(loaded.mapId).toBe('map_loaded');
    expect(loaded.entityCounts.settlements).toBe(2);

    const generated = await client.generate('iron-crown-2026', { realmCount: 4 });
    expect(generated.seed).toBe('iron-crown-2026');

    const fetched = await client.getDocument('object');
    expect((fetched.document as MapDocumentV1).generator.seed).toBe('iron-crown-2026');

    // 3. Living world mutation + timeline snapshot + list + switch
    const mutated = await client.mutateWorld(
      {
        type: 'world:batch',
        summary: '修通蒸汽大干线铁路',
        mutations: [
          {
            type: 'settlement:create',
            settlement: {
              id: 'stl_hub',
              name: '铁脊枢纽站',
              kind: 'town',
              status: 'building',
              position: [820, 490],
            },
          },
          {
            type: 'route:create',
            route: {
              id: 'rte_demo_rail',
              name: '帝国大干线铁路',
              kind: 'railway',
              status: 'active',
              waypoints: [
                [520, 420],
                [820, 490],
                [1120, 560],
              ],
            },
          },
        ],
      },
      { era: '蒸汽纪元 102年', actor: 'story-host' },
    );
    expect(mutated.changedLayers).toContain('routes');
    expect(mutated.affectedEntityIds).toContain('rte_demo_rail');

    const snapped = await client.saveSnapshot({
      id: 'snap_ch01',
      label: '第1章·蒸汽铁道',
      era: '蒸汽纪元 102年',
    });
    expect(snapped.snapshotId).toBe('snap_ch01');
    expect(snapped.snapshotCount).toBe(1);

    const timeline = await client.listSnapshots();
    expect(timeline.activeSnapshotId).toBe('snap_ch01');
    expect(timeline.snapshots).toHaveLength(1);
    expect(timeline.eventLogCount).toBe(1);

    const switchedBack = await client.switchSnapshot('base');
    expect(switchedBack.activeSnapshotId).toBe('base');

    // 4. Transient dynamic overlays (omitting per-pin namespace defaults cleanly)
    const pinsSet = await client.setOverlayPins(
      'story',
      [
        {
          id: 'pin_party',
          namespace: 'story',
          kind: 'party',
          label: '主角调查小队',
          position: [830, 500],
          pulse: true,
        },
      ],
      true,
    );
    expect(pinsSet).toEqual({ namespace: 'story', count: 1 });

    const cleared = await client.clearOverlays('story');
    expect(cleared.clearedCount).toBe(1);

    // 5. View & Export commands
    expect((await client.focusEntity({ layer: 'settlements', entityId: 'stl_crown', zoom: 1.5 })).focused).toBe(true);
    expect((await client.highlightEntities([{ layer: 'settlements', entityId: 'stl_crown' }], true)).count).toBe(1);
    expect((await client.setViewport({ center: [700, 450], zoom: 1.4 })).viewport.zoom).toBe(1.4);
    expect((await client.setLayers({ grid: true })).visibility.grid).toBe(true);
    expect((await client.setTheme('dark-tactical')).themeId).toBe('dark-tactical');
    expect((await client.exportSnapshot('svg')).mimeType).toBe('image/svg+xml');

    // 6. Invalid mutation returns typed WmsClientError without crashing bridge
    await expect(
      client.mutateWorld({ type: 'route:remove', id: '' } as WorldMutation),
    ).rejects.toMatchObject({
      name: 'WmsClientError',
      code: WMS_ERROR_CODES.INVALID_MUTATION,
    });

    // 6b. Invalid overlay pins & unsupported schema major version return structured errors
    await expect(
      client.setOverlayPins('story', [
        { id: 'bad', namespace: 'story', kind: 'invalid_kind' as unknown as 'party', label: 'x', position: [1, 2] },
      ]),
    ).rejects.toMatchObject({
      name: 'WmsClientError',
      code: WMS_ERROR_CODES.INVALID_OVERLAY_PINS,
    });

    const futureDoc = createRichTestDoc();
    futureDoc.schemaVersion = '2.0.0';
    await expect(client.loadDocument(futureDoc)).rejects.toMatchObject({
      name: 'WmsClientError',
      code: WMS_ERROR_CODES.INVALID_DOCUMENT,
    });

    // 6c. Pin omitting namespace inherits command namespace cleanly
    const inheritedPinRes = await client.setOverlayPins(
      'campaign-ns',
      [
        {
          id: 'pin_inherited',
          kind: 'quest',
          label: '古代遗迹',
          position: [400, 300],
        } as unknown as TransientOverlayPin,
      ],
      true,
    );
    expect(inheritedPinRes).toEqual({ namespace: 'campaign-ns', count: 1 });
    expect(overlayStore.get('campaign-ns')?.[0].namespace).toBe('campaign-ns');

    // 6d. Handler exception is converted to HANDLER_ERROR without breaking subsequent calls
    await expect(client.switchSnapshot('snap_does_not_exist')).rejects.toMatchObject({
      name: 'WmsClientError',
      code: WMS_ERROR_CODES.HANDLER_ERROR,
    });

    // Bridge still works cleanly after error
    expect((await client.listSnapshots()).activeSnapshotId).toBe('base');

    // 7. Events & unsubscribe
    const clickedIds: string[] = [];
    const unsubscribe = client.on('entity:click', (payload) => {
      clickedIds.push(payload.entityId);
    });

    bridge.emit('entity:click', {
      layer: 'settlements',
      entityId: 'stl_crown',
      entity: currentDoc.layers.settlements[0],
      canvasPoint: [520, 420],
      screenPoint: [260, 210],
      modifiers: { shift: false, ctrl: false, alt: false, meta: false },
    });
    await flushMicrotasks();
    expect(clickedIds).toEqual(['stl_crown']);

    unsubscribe();
    bridge.emit('entity:click', {
      layer: 'settlements',
      entityId: 'stl_eastport',
      entity: currentDoc.layers.settlements[1],
      canvasPoint: [1120, 560],
      screenPoint: [560, 280],
      modifiers: { shift: false, ctrl: false, alt: false, meta: false },
    });
    await flushMicrotasks();
    expect(clickedIds).toEqual(['stl_crown']);

    client.destroy();
    bridge.destroy();
    expect(client.isDisposed()).toBe(true);
    expect(pair.hostWin.listenerCount()).toBe(0);
    expect(pair.iframeWin.listenerCount()).toBe(0);
  });

  it('rejects wildcard targetOrigin, enforces command timeouts, and aborts pending calls on destroy()', async () => {
    const pair = createLinkedWindowPair();

    expect(() =>
      createWorldMapClient({
        iframe: pair.iframe,
        targetOrigin: '*',
        hostWindow: pair.hostWin,
      }),
    ).toThrow(WmsClientError);

    const client = createWorldMapClient({
      iframe: pair.iframe,
      targetOrigin: 'https://map.example.org',
      hostWindow: pair.hostWin,
      timeoutMs: 40,
      autoInit: false,
    });

    // No bridge attached -> command times out cleanly
    await expect(client.listSnapshots()).rejects.toMatchObject({
      name: 'WmsClientError',
      code: WMS_ERROR_CODES.TIMEOUT,
    });

    // Destroy aborts in-flight requests immediately
    const inflight = client.getDocument('object');
    client.destroy();
    await expect(inflight).rejects.toMatchObject({
      name: 'WmsClientError',
      code: WMS_ERROR_CODES.DISPOSED,
    });
  });
});

/* -------------------------------------------------------------------------- */
/* 5. Pluggable Storage & Asset Adapters                                      */
/* -------------------------------------------------------------------------- */

describe('Storage & Asset Adapters', () => {
  it('MemoryStorageAdapter supports CRUD, defensive cloning, search/pagination, and optimistic revisions', async () => {
    const storage = new MemoryStorageAdapter();
    const docA = createRichTestDoc('map_alpha', '北境诸国');
    docA.meta.updatedAt = '2026-01-10T00:00:00Z';
    docA.meta.tags = ['north', 'fantasy'];

    const docB = createRichTestDoc('map_beta', '铁道帝国');
    docB.meta.updatedAt = '2026-01-20T00:00:00Z';
    docB.meta.tags = ['steampunk'];

    const savedA = await storage.save(docA);
    expect(savedA.revision).toBe('rev_1');
    await storage.save(docB);

    // Defensive clone isolation
    docA.meta.title = '被篡改的标题';
    const loadedA = await storage.load('map_alpha');
    expect(loadedA.document.meta.title).toBe('北境诸国');
    expect(loadedA.revision).toBe('rev_1');

    // Optimistic revision check succeeds on matching rev_1, fails on stale rev_1
    loadedA.document.meta.title = '北境诸国·修订版';
    const savedA2 = await storage.save(loadedA.document, { expectedRevision: 'rev_1' });
    expect(savedA2.revision).toBe('rev_2');

    await expect(
      storage.save(loadedA.document, { expectedRevision: 'rev_1' }),
    ).rejects.toMatchObject({
      name: 'StorageAdapterError',
      code: 'REVISION_CONFLICT',
    });

    // Search & pagination sorted by updatedAt descending
    const page1 = await storage.list({ limit: 1 });
    expect(page1.items.map((i) => i.id)).toEqual(['map_beta']);
    expect(page1.nextCursor).toBe('1');

    const page2 = await storage.list({ limit: 1, cursor: page1.nextCursor });
    expect(page2.items.map((i) => i.id)).toEqual(['map_alpha']);
    expect(page2.nextCursor).toBeUndefined();

    const searchRes = await storage.list({ search: 'steampunk' });
    expect(searchRes.items.map((i) => i.id)).toEqual(['map_beta']);

    await storage.delete('map_alpha');
    await expect(storage.load('map_alpha')).rejects.toMatchObject({
      name: 'StorageAdapterError',
      code: 'NOT_FOUND',
    });

    // Rejects invalid document
    await expect(
      storage.save({ format: 'wrong' } as unknown as MapDocumentV1),
    ).rejects.toMatchObject({
      name: 'StorageAdapterError',
      code: 'INVALID_DOCUMENT',
    });
  });

  it('IndexedDbStorageAdapter gracefully degrades in Node and throws clear error when fallback is disabled', async () => {
    // Default fallbackToMemory: true works seamlessly in Node without indexedDB
    const fallbackStore = new IndexedDbStorageAdapter({ indexedDb: null });
    expect(fallbackStore.isFallbackActive()).toBe(true);
    const doc = createRichTestDoc('map_idb_fallback', '离线草稿');
    const saved = await fallbackStore.save(doc);
    expect(saved.id).toBe('map_idb_fallback');
    expect((await fallbackStore.load('map_idb_fallback')).document.meta.title).toBe('离线草稿');
    expect((await fallbackStore.list()).items).toHaveLength(1);
    await fallbackStore.delete('map_idb_fallback');
    expect((await fallbackStore.list()).items).toHaveLength(0);

    // Strict mode throws explicit UNSUPPORTED_ENVIRONMENT error
    const strictStore = new IndexedDbStorageAdapter({
      indexedDb: null,
      fallbackToMemory: false,
    });
    expect(strictStore.isFallbackActive()).toBe(false);
    await expect(strictStore.list()).rejects.toMatchObject({
      name: 'StorageAdapterError',
      code: 'UNSUPPORTED_ENVIRONMENT',
    });
  });

  it('LocalFileStorageAdapter & helpers safely validate filenames, file metadata, and JSON round-trips', async () => {
    expect(sanitizeDownloadFilename('铁冠大陆: 第一章 / 终版?')).toBe('铁冠大陆_-第一章-_-终版_.wms.json');
    expect(sanitizeDownloadFilename('atlas.wms.json')).toBe('atlas.wms.json');
    expect(sanitizeDownloadFilename('绯岩古陆-2x', '.png')).toBe('绯岩古陆-2x.png');
    expect(sanitizeDownloadFilename('绯岩古陆', '.geojson')).toBe('绯岩古陆.geojson');
    expect(sanitizeDownloadFilename(' ..绯岩\u0000古陆... ', '.svg')).toBe('绯岩古陆.svg');
    expect(sanitizeDownloadFilename('   ...', '.png')).toBe('world-map.png');

    expect(validateImportFileMeta({ name: 'world.wms.json', size: 1200 }).ok).toBe(true);
    expect(validateImportFileMeta({ name: 'backup.JSON', size: 1200 }).ok).toBe(true);
    expect(validateImportFileMeta({ name: 'malware.exe', size: 1200 })).toMatchObject({
      ok: false,
      code: 'INVALID_FILE_TYPE',
    });
    expect(validateImportFileMeta({ name: 'huge.wms.json', size: 25 * 1024 * 1024 })).toMatchObject({
      ok: false,
      code: 'FILE_TOO_LARGE',
    });

    const badParse = await parseMapFileBlob({
      name: 'broken.wms.json',
      size: 16,
      text: async () => '{invalid json',
    });
    expect(badParse.ok).toBe(false);

    const downloads: Array<{ filename: string; content: string; mimeType: string }> = [];
    const localAdapter = new LocalFileStorageAdapter({
      onDownload: (content, filename, mimeType) => {
        downloads.push({ content, filename, mimeType });
      },
    });

    const doc = createRichTestDoc('map_export_01', '裂海群岛');
    const saved = await localAdapter.save(doc);
    expect(saved.id).toBe('map_export_01');
    expect(downloads).toHaveLength(1);
    expect(downloads[0].filename).toBe('裂海群岛.wms.json');

    const imported = await localAdapter.importFileBlob({
      name: downloads[0].filename,
      size: downloads[0].content.length,
      text: async () => downloads[0].content,
    });
    expect(imported.document.meta.title).toBe('裂海群岛');
    expect(imported.sourceFormat).toBe('map-document');
    expect((await localAdapter.load('map_export_01')).document.meta.id).toBe('map_export_01');
  });

  it('LocalFileStorageAdapter supports bidirectional .worldmap.json and WorldLoom BaseMapDocument import/export', async () => {
    expect(validateImportFileMeta({ name: 'chronicle.worldmap.json', size: 2048 }).ok).toBe(true);
    expect(sanitizeDownloadFilename('星海列国', WORLDMAP_FILE_EXTENSION)).toBe('星海列国.worldmap.json');
    expect(sanitizeDownloadFilename('星海列国.worldmap.json', WORLDMAP_FILE_EXTENSION)).toBe(
      '星海列国.worldmap.json',
    );

    const downloads: Array<{ filename: string; content: string; mimeType: string }> = [];
    const adapter = new LocalFileStorageAdapter({
      onDownload: (content, filename, mimeType) => {
        downloads.push({ content, filename, mimeType });
      },
    });

    const doc = createRichTestDoc('map_worldloom_01', '铁冠大陆');

    // 1. Native lossless .worldmap.json export & re-import
    await adapter.save(doc, { extension: WORLDMAP_FILE_EXTENSION });
    expect(downloads).toHaveLength(1);
    expect(downloads[0].filename).toBe('铁冠大陆.worldmap.json');

    const nativeReimported = await adapter.importFileBlob({
      name: downloads[0].filename,
      size: downloads[0].content.length,
      text: async () => downloads[0].content,
    });
    expect(nativeReimported.sourceFormat).toBe('map-document');
    expect(nativeReimported.document.meta.id).toBe('map_worldloom_01');

    // 2. WorldLoom BaseMapDocument export & lossless re-import
    const exportedBase = adapter.exportBaseMap(doc);
    expect(exportedBase.filename).toBe('铁冠大陆-basemap.worldmap.json');
    expect(exportedBase.baseMap.schemaVersion).toBe('1.0.0');
    expect(exportedBase.baseMap.places.some((p) => p.placeId === 'stl_crown')).toBe(true);
    expect(downloads).toHaveLength(2);

    const baseReimported = await adapter.importFileBlob({
      name: downloads[1].filename,
      size: downloads[1].content.length,
      text: async () => downloads[1].content,
    });
    expect(baseReimported.sourceFormat).toBe('base-map');
    expect(baseReimported.hasEmbeddedStudioGeometry).toBe(true);
    expect(baseReimported.document.meta.title).toBe('铁冠大陆');
    expect(baseReimported.document.layers.settlements.map((s) => s.id)).toContain('stl_crown');

    // 3. External WorldLoom BaseMapDocument with geometry: null & complex opaque IDs
    const externalBaseMap: BaseMapDocument = {
      schemaVersion: '1.0.0',
      mapId: 'w_worldA::map_01',
      worldKey: 'w_worldA::prime',
      title: '外部世界织机底图',
      originTick: 0,
      bounds: { width: 1600, height: 1000 },
      geometry: null,
      regions: [
        { regionId: 'w_worldA::reg/north.01', name: '北境行省', center: [420, 320] },
        { regionId: 'w_worldA::reg/south.02', name: '南溟群岛', center: [1180, 680] },
      ],
      places: [
        {
          placeId: 'w_worldA::place/harbor:01',
          name: '霜湾要塞',
          regionId: 'w_worldA::reg/north.01',
          coord: [440, 340],
          kind: 'fortress',
        },
      ],
    };

    const externalText = `{"__proto__":{"polluted":true},${JSON.stringify(externalBaseMap).slice(1)}`;
    const parsedExternal = await parseMapFileBlob({
      name: 'external-worldloom.worldmap.json',
      size: externalText.length,
      text: async () => externalText,
    });
    expect(parsedExternal.ok).toBe(true);
    if (parsedExternal.ok) {
      expect(parsedExternal.sourceFormat).toBe('base-map');
      expect(parsedExternal.hasEmbeddedStudioGeometry).toBe(false);
      expect(parsedExternal.document.meta.id).toBe('w_worldA::map_01');
      expect(parsedExternal.document.layers.settlements[0]?.id).toBe('w_worldA::place/harbor:01');
      expect(parsedExternal.document.layers.regions.map((r) => r.id)).toContain(
        'w_worldA::reg/north.01',
      );
      expect(parsedExternal.warnings.some((w) => w.code === 'PROTOTYPE_POLLUTION_STRIPPED')).toBe(
        true,
      );
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    // 4. Malformed BaseMapDocument fails safely with clear error
    const badBase = await parseMapFileBlob({
      name: 'bad-base.worldmap.json',
      size: 80,
      text: async () =>
        JSON.stringify({
          schemaVersion: '1.0.0',
          mapId: '',
          title: '',
          originTick: 0,
          bounds: { width: -10, height: 0 },
          geometry: null,
          regions: [],
          places: [],
        }),
    });
    expect(badBase.ok).toBe(false);
  });

  it('MemoryAssetAdapter stores safe images, resolves URLs, deletes cleanly, and rejects unsafe MIME types', async () => {
    const assets = new MemoryAssetAdapter({ preferDataUrl: true });
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const pngBlob = new Blob([pngBytes], { type: 'image/png' });

    const ref = await assets.put(pngBlob, { filename: 'crest.png', purpose: 'icon' });
    expect(ref.id).toMatch(/^asset_/);
    expect(ref.mimeType).toBe('image/png');
    expect(ref.purpose).toBe('icon');
    expect(ref.size).toBe(pngBytes.length);
    expect(ref.hash).toBeTruthy();

    const url = await assets.resolveUrl(ref.id);
    expect(url.startsWith('data:image/png;base64,')).toBe(true);
    expect(assets.list()).toHaveLength(1);

    await assets.delete(ref.id);
    await expect(assets.resolveUrl(ref.id)).rejects.toBeInstanceOf(StorageAdapterError);

    // Rejects unsafe HTML payload
    const htmlBlob = new Blob(['<script>alert(1)</script>'], { type: 'text/html' });
    await expect(assets.put(htmlBlob, { filename: 'bad.html' })).rejects.toMatchObject({
      name: 'StorageAdapterError',
      code: 'INVALID_ASSET',
    });

    assets.dispose();
  });
});

/* -------------------------------------------------------------------------- */
/* 7. Dark-Tactical Bridge Demo Main World & Palette Contrast Regression      */
/* -------------------------------------------------------------------------- */

function hexLuma(hex: string): number {
  const m = /^#([0-9a-fA-F]{6})$/.exec(hex.trim());
  if (!m) throw new Error(`Expected 6-digit hex color, received: ${hex}`);
  const num = parseInt(m[1], 16);
  const r = (num >> 16) & 255;
  const g = (num >> 8) & 255;
  const b = num & 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

describe('Dark-Tactical Bridge Demo Main World Non-Empty Continent & Contrast Regression', () => {
  it('reproduces worldloom-bridge-demo main world with non-empty continent, multi-realms, settlements, rivers, and luminous dark-tactical contrast', () => {
    const mainDoc = generateDocument(
      'worldloom-chronicle-2026',
      {
        template: 'single-continent',
        cellCount: 1600,
        seaLevel: 0.42,
        realmCount: 5,
        settlementDensity: 0.55,
      },
      {
        title: '绯岩主界 · 艾尔德兰',
        themeId: 'dark-tactical',
      },
    );
    const mainScene = buildRenderScene(mainDoc);

    expect(mainScene.landmasses.length).toBeGreaterThan(0);
    expect(mainScene.realms.length).toBeGreaterThanOrEqual(4);
    expect(mainScene.settlements.length).toBeGreaterThanOrEqual(8);
    expect(mainScene.rivers.length).toBeGreaterThan(0);

    const baseMap = mapDocumentToBaseMap(mainDoc, mainScene, {
      worldKey: 'main',
      originTick: 0,
    });
    expect(isWmsBaseMapGeometry(baseMap.geometry)).toBe(true);
    expect(baseMap.regions.length).toBeGreaterThanOrEqual(4);
    expect(baseMap.places.length).toBeGreaterThanOrEqual(8);

    const darkTheme = getThemeTokens('dark-tactical');
    const landLuma = hexLuma(darkTheme.land.base);
    const shallowLuma = hexLuma(darkTheme.ocean.shallow);
    const deepLuma = hexLuma(darkTheme.ocean.deep);
    const coastStrokeLuma = hexLuma(darkTheme.land.coastlineStroke);

    // Landmass luminance must clearly stand out from shallow and deep ocean in dark mode
    expect(landLuma).toBeGreaterThan(shallowLuma + 12);
    expect(landLuma).toBeGreaterThan(deepLuma + 25);
    // Coastal aura & glowing coastline stroke must be configured for dark tactical readability
    expect(darkTheme.land.coastGlow).toBeTruthy();
    expect(darkTheme.land.coastGlow).toMatch(/^(?:#[0-9a-fA-F]{3,8}|rgba?\()/);
    expect(coastStrokeLuma).toBeGreaterThan(landLuma + 60);
  });
});
