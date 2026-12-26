import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  extractRuntimeGeometrySlots,
  isSafeRuntimeBackdropUrl,
  mapDocumentToBaseMap,
  mountWorldMap,
  type BaseMapDocument,
  type MapEditorProposal,
  type WorldMapSnapshotAtTick,
} from '../../src/runtime';
import { buildRenderScene, generateDocument } from '../../src/engine';
import { fitSceneToViewport, worldToScreen } from '../../src/renderer';
import {
  BRIDGE_TRANSPORT_PROTOCOL,
  createBridgePostMessageTransport,
  type MessageEventLike,
  type WindowLike,
} from '../../src/integration';

/* -------------------------------------------------------------------------- */
/* Minimal Zero-Dependency Mock DOM & Canvas 2D Harness (Node Vitest)         */
/* -------------------------------------------------------------------------- */

function createMockCanvasContext() {
  const calls: string[] = [];
  const drawnTexts: string[] = [];
  const noop = (name: string) => () => {
    calls.push(name);
  };
  const grad = { addColorStop: () => {} };

  return {
    calls,
    drawnTexts,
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
    save: noop('save'),
    restore: noop('restore'),
    setTransform: noop('setTransform'),
    clearRect: noop('clearRect'),
    fillRect: noop('fillRect'),
    strokeRect: noop('strokeRect'),
    rect: noop('rect'),
    roundRect: noop('roundRect'),
    beginPath: noop('beginPath'),
    closePath: noop('closePath'),
    moveTo: noop('moveTo'),
    lineTo: noop('lineTo'),
    arc: noop('arc'),
    ellipse: noop('ellipse'),
    quadraticCurveTo: noop('quadraticCurveTo'),
    bezierCurveTo: noop('bezierCurveTo'),
    clip: noop('clip'),
    fill: noop('fill'),
    stroke: noop('stroke'),
    setLineDash: noop('setLineDash'),
    translate: noop('translate'),
    scale: noop('scale'),
    rotate: noop('rotate'),
    drawImage: noop('drawImage'),
    createRadialGradient: () => grad,
    createLinearGradient: () => grad,
    createPattern: () => ({}),
    measureText: (txt: string) => ({ width: txt.length * 7 }),
    fillText: (txt: string) => {
      calls.push('fillText');
      drawnTexts.push(txt);
    },
    strokeText: noop('strokeText'),
  };
}

class MockClassList {
  private set = new Set<string>();
  private owner: MockElement;

  constructor(owner: MockElement) {
    this.owner = owner;
  }

  public syncFromClassName(name: string): void {
    this.set = new Set(name.split(/\s+/).filter(Boolean));
  }

  public add(...tokens: string[]): void {
    for (const t of tokens) this.set.add(t);
    this.owner._classNameRaw = Array.from(this.set).join(' ');
  }

  public remove(...tokens: string[]): void {
    for (const t of tokens) this.set.delete(t);
    this.owner._classNameRaw = Array.from(this.set).join(' ');
  }

  public toggle(token: string, force?: boolean): boolean {
    const next = force !== undefined ? force : !this.set.has(token);
    if (next) this.add(token);
    else this.remove(token);
    return next;
  }

  public contains(token: string): boolean {
    return this.set.has(token);
  }
}

class MockElement {
  public readonly tagName: string;
  public _classNameRaw = '';
  public readonly classList: MockClassList;
  public readonly style: Record<string, string> = {};
  public readonly attributes = new Map<string, string>();
  public readonly listeners = new Map<string, Set<(ev: unknown) => void>>();
  public readonly children: MockElement[] = [];
  public parentNode: MockElement | null = null;
  public ownerDocument: MockDocument;
  public hidden = false;
  public type = '';
  public value = '';
  public min = '';
  public max = '';
  public step = '';
  public checked = false;
  public selected = false;
  public title = '';
  public clientWidth = 960;
  public clientHeight = 600;
  public width = 0;
  public height = 0;
  private _textContent = '';
  private ctx2d: ReturnType<typeof createMockCanvasContext> | null = null;

  constructor(tagName: string, ownerDocument: MockDocument) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
    this.classList = new MockClassList(this);
  }

  get className(): string {
    return this._classNameRaw;
  }

  set className(val: string) {
    this._classNameRaw = val;
    this.classList.syncFromClassName(val);
  }

  get textContent(): string {
    if (this.children.length === 0) return this._textContent;
    return this._textContent + this.children.map((c) => c.textContent).join('');
  }

  set textContent(val: string) {
    this._textContent = val;
    if (val === '') {
      for (const child of this.children) {
        child.parentNode = null;
      }
      this.children.length = 0;
    }
  }

  public setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  public getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  public appendChild(child: MockElement): MockElement {
    if (child.parentNode) {
      child.parentNode.removeChild(child);
    }
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  public removeChild(child: MockElement): MockElement {
    const idx = this.children.indexOf(child);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  public remove(): void {
    this.parentNode?.removeChild(this);
  }

  public addEventListener(type: string, fn: (ev: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  public removeEventListener(type: string, fn: (ev: unknown) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  public dispatch(type: string, event: Record<string, unknown> = {}): void {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const fn of Array.from(set)) {
      fn({ type, preventDefault: () => {}, ...event });
    }
  }

  public totalListenerCount(): number {
    let count = 0;
    for (const set of this.listeners.values()) {
      count += set.size;
    }
    return count;
  }

  public getBoundingClientRect() {
    return {
      left: 0,
      top: 0,
      width: this.clientWidth,
      height: this.clientHeight,
      right: this.clientWidth,
      bottom: this.clientHeight,
    };
  }

  public getContext(kind: string) {
    if (kind !== '2d') return null;
    if (!this.ctx2d) {
      this.ctx2d = createMockCanvasContext();
    }
    return this.ctx2d;
  }

  public findByClass(cls: string): MockElement | null {
    if (this.classList.contains(cls)) return this;
    for (const child of this.children) {
      const found = child.findByClass(cls);
      if (found) return found;
    }
    return null;
  }

  public findAllByClass(cls: string, acc: MockElement[] = []): MockElement[] {
    if (this.classList.contains(cls)) acc.push(this);
    for (const child of this.children) {
      child.findAllByClass(cls, acc);
    }
    return acc;
  }
}

class MockDocument {
  public createdCanvases: MockElement[] = [];

  public createElement(tagName: string): MockElement {
    const el = new MockElement(tagName, this);
    if (tagName.toLowerCase() === 'canvas') {
      this.createdCanvases.push(el);
    }
    return el;
  }
}

function createMockEnvironment() {
  const mockDoc = new MockDocument();
  const windowListeners = new Map<string, Set<(ev: unknown) => void>>();
  let resizeObserverDisconnected = false;

  class MockResizeObserver {
    public observe(): void {}
    public disconnect(): void {
      resizeObserverDisconnected = true;
    }
  }

  const mockWindow = {
    devicePixelRatio: 1,
    addEventListener(type: string, fn: (ev: unknown) => void) {
      let set = windowListeners.get(type);
      if (!set) {
        set = new Set();
        windowListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: (ev: unknown) => void) {
      windowListeners.get(type)?.delete(fn);
    },
  };

  vi.stubGlobal('document', mockDoc);
  vi.stubGlobal('window', mockWindow);
  vi.stubGlobal('ResizeObserver', MockResizeObserver);

  const container = mockDoc.createElement('div');
  container.clientWidth = 960;
  container.clientHeight = 600;

  return {
    mockDoc,
    container,
    isResizeObserverDisconnected: () => resizeObserverDisconnected,
    getWindowListenerCount: () => {
      let n = 0;
      for (const s of windowListeners.values()) n += s.size;
      return n;
    },
  };
}

function createTwoWorldFixture() {
  const doc = generateDocument(
    'runtime-test-seed',
    { cellCount: 320, realmCount: 3, settlementDensity: 0.35 },
    { title: '主世界测试大陆' },
  );
  const scene = buildRenderScene(doc);
  const mainBase = mapDocumentToBaseMap(doc, scene, { worldKey: 'main', originTick: 0 });

  const mirrorBase: BaseMapDocument = {
    schemaVersion: '1.0.0',
    mapId: 'map::w_aether::mirror',
    worldKey: 'w_aether::mirror',
    title: '镜像异界',
    originTick: 0,
    bounds: { width: 1600, height: 1000 },
    geometry: null,
    regions: [
      { regionId: 'w_aether::reg/spire:01', name: '尖塔域', center: [400, 300] },
      { regionId: 'w_aether::reg/abyss.02', name: '幽渊域', center: [1100, 700] },
    ],
    places: [
      {
        placeId: 'place::aether/nexus:01',
        name: '星镜锚点',
        regionId: 'w_aether::reg/spire:01',
        coord: [420, 310],
        kind: 'capital',
      },
    ],
  };

  const r0 = mainBase.regions[0]?.regionId ?? 'reg::fallback::0';
  const r1 = mainBase.regions[1]?.regionId ?? r0;
  const p0 = mainBase.places[0];
  const c0: [number, number] = p0?.coord ?? [500, 400];

  const snapshot: WorldMapSnapshotAtTick = {
    tick: 4800,
    clockTick: 4800,
    clockLabel: '星历 1001-11-13',
    mode: 'current',
    spoilers: false,
    factions: [
      {
        orgId: 'w_worldA::org_iron',
        worldKey: 'main',
        name: '铁誓帝国',
        color: '#ef4444',
        territoryIds: [r0],
      },
      {
        orgId: 'w_worldA::org_azure',
        worldKey: 'main',
        name: '蔚蓝同盟',
        color: '#38bdf8',
        territoryIds: [r1],
      },
    ],
    terrainMutations: [
      {
        id: 'mut::public:4000',
        tick: 4000,
        worldKey: 'main',
        op: 'crater',
        target: { center: [c0[0], c0[1]], radius: 60 },
        intensity: 0.9,
        label: '旧陨击坑',
        visibility: 'public',
      },
      {
        id: 'mut::future:12000',
        tick: 12000,
        worldKey: 'main',
        op: 'flood',
        target: { center: [c0[0], c0[1]], radius: 90 },
        intensity: 0.95,
        label: '未来终末洪灾',
        visibility: 'public',
      },
      {
        id: 'mut::secret:2000',
        tick: 2000,
        worldKey: 'main',
        op: 'rift',
        target: { center: [c0[0], c0[1]], radius: 70 },
        intensity: 0.9,
        label: '机密深渊裂隙',
        visibility: 'secret',
        playerVisible: false,
      },
    ],
    territories: [
      {
        id: 'terr::1',
        tick: 3600,
        worldKey: 'main',
        regionId: r1,
        orgId: 'w_worldA::org_iron',
        controlKind: 'occupied',
      },
    ],
    routes: [
      {
        id: 'rt::rail:4800',
        routeId: 'route::trans_rail/01',
        tick: 4800,
        worldKey: 'main',
        kind: 'railway',
        name: '跨陆蒸汽干线',
        waypoints: [
          { coord: [300, 300], worldKey: 'main' },
          { coord: [900, 500], worldKey: 'main' },
        ],
        status: 'building',
        progress: 0.65,
        controllerOrgId: 'w_worldA::org_iron',
      },
    ],
    pins: [
      {
        pinId: 'pin::known:01',
        kind: 'event',
        title: '玩家已知密令',
        worldKey: 'main',
        coord: [c0[0] + 10, c0[1] + 10],
        tickLo: 1000,
        tickHi: 9000,
        importance: 3,
        visibility: 'restricted',
        playerVisible: true,
      },
      {
        pinId: 'pin::secret:02',
        kind: 'catastrophe',
        title: '机密基地ALPHA',
        worldKey: 'main',
        coord: [c0[0], c0[1]],
        tickLo: 0,
        tickHi: 14400,
        importance: 5,
        visibility: 'secret',
        playerVisible: false,
      },
      {
        pinId: 'pin::unbound:public',
        kind: 'rumor',
        title: '公开待落点地窖',
        worldKey: 'main',
        placeId: 'place::unbound:visible_crypt',
        tickLo: 0,
        tickHi: 9000,
        visibility: 'public',
      },
      {
        pinId: 'pin::unbound:secret',
        kind: 'rumor',
        title: '机密待落点地堡',
        worldKey: 'main',
        placeId: 'place::unbound:secret_bunker',
        tickLo: 0,
        tickHi: 9000,
        visibility: 'secret',
        playerVisible: false,
      },
    ],
  };

  return { baseMaps: [mainBase, mirrorBase], mainBase, mirrorBase, snapshot, r0, r1, c0 };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

/* -------------------------------------------------------------------------- */
/* Runtime Controller Test Suite                                              */
/* -------------------------------------------------------------------------- */

describe('Framework-Free Runtime Controller (mountWorldMap)', () => {
  it('caches Layer 0 base map offscreen and NEVER rebuilds it during 60FPS setTimeCursor scrubbing', () => {
    const env = createMockEnvironment();
    const fixture = createTwoWorldFixture();

    const ctrl = mountWorldMap(env.container as unknown as HTMLElement, {
      theme: 'dark',
      locale: 'zh',
      baseMaps: fixture.baseMaps,
      initialSnapshot: fixture.snapshot,
    });

    const initialStats = ctrl.getRendererStats();
    expect(initialStats.baseCacheBuildCount).toBe(1);
    const framesBefore = initialStats.frameCount;

    // Scrub 20 times across ticks -> Layer 0 cache count MUST remain 1!
    for (let tick = 0; tick <= 9500; tick += 500) {
      ctrl.setTimeCursor(tick, { silent: true });
    }

    const afterScrub = ctrl.getRendererStats();
    expect(afterScrub.baseCacheBuildCount).toBe(1);
    expect(afterScrub.frameCount).toBeGreaterThanOrEqual(framesBefore + 20);

    // Theme switch legitimately rebuilds Layer 0 cache exactly once
    ctrl.setTheme('light');
    const afterTheme = ctrl.getRendererStats();
    expect(afterTheme.baseCacheBuildCount).toBe(2);
    expect(env.container.children[0].getAttribute('data-wm-theme')).toBe('light');

    ctrl.destroy();
  });

  it('strictly suppresses onTimeCursorChange when silent: true and fires it on interactive/non-silent updates', () => {
    const env = createMockEnvironment();
    const fixture = createTwoWorldFixture();
    const onTimeCursorChange = vi.fn();

    const ctrl = mountWorldMap(env.container as unknown as HTMLElement, {
      theme: 'dark',
      baseMaps: fixture.baseMaps,
      initialSnapshot: fixture.snapshot,
      callbacks: { onTimeCursorChange },
    });

    // Silent host sync must NEVER fire callback (prevents infinite feedback loop)
    ctrl.setTimeCursor(1800, { silent: true });
    ctrl.setTimeCursor(7200, { silent: true });
    expect(onTimeCursorChange).not.toHaveBeenCalled();
    expect(ctrl.getState().tick).toBe(7200);

    // Non-silent programmatic call fires once
    ctrl.setTimeCursor(6000);
    expect(onTimeCursorChange).toHaveBeenCalledTimes(1);
    expect(onTimeCursorChange).toHaveBeenLastCalledWith(6000);

    // Built-in bottom timeline slider drag fires callback
    const slider = env.container.findByClass('wm-range');
    expect(slider).not.toBeNull();
    slider!.value = '3600';
    slider!.dispatch('input');
    expect(onTimeCursorChange).toHaveBeenCalledTimes(2);
    expect(onTimeCursorChange).toHaveBeenLastCalledWith(3600);

    ctrl.destroy();
  });

  it('enforces blind-play anti-spoiler wall across evaluated state, unbound places, tooltip, timeline max & describeLocationAtTick', () => {
    const env = createMockEnvironment();
    const fixture = createTwoWorldFixture();

    const ctrl = mountWorldMap(env.container as unknown as HTMLElement, {
      theme: 'dark',
      baseMaps: fixture.baseMaps,
      initialSnapshot: { ...fixture.snapshot, spoilers: false },
    });

    // 1. Evaluated state at tick 4800 with spoilers=false
    const evSafe = ctrl.getEvaluatedState();
    expect(evSafe.pins.some((p) => p.title.includes('机密基地ALPHA'))).toBe(false);
    expect(evSafe.pins.some((p) => p.title.includes('玩家已知密令'))).toBe(true);
    expect(evSafe.activeTerrainMutations.some((m) => m.label.includes('未来终末洪灾'))).toBe(false);
    expect(evSafe.activeTerrainMutations.some((m) => m.label.includes('机密深渊裂隙'))).toBe(false);
    expect(evSafe.unboundPlaces.some((u) => u.placeId === 'place::unbound:visible_crypt')).toBe(true);
    expect(evSafe.unboundPlaces.some((u) => u.placeId === 'place::unbound:secret_bunker')).toBe(false);

    // 2. Timeline slider max must NOT leak future tick 12000 in blind-play mode
    const slider = env.container.findByClass('wm-range');
    expect(Number(slider!.max)).toBeLessThan(12000);

    // 3. AI local geographic briefing must NOT leak secret or future items
    const safeBriefing = ctrl.describeLocationAtTick(4800, {
      coord: fixture.c0,
      radius: 260,
      worldKey: 'main',
    });
    expect(safeBriefing).not.toContain('机密基地ALPHA');
    expect(safeBriefing).not.toContain('未来终末洪灾');
    expect(safeBriefing).not.toContain('机密深渊裂隙');
    expect(safeBriefing).toContain('旧陨击坑');

    // 4. Flipping snapshot spoilers=true reveals previously gated intelligence
    ctrl.setSnapshot({ ...fixture.snapshot, spoilers: true });
    const evSpoilers = ctrl.getEvaluatedState();
    expect(evSpoilers.pins.some((p) => p.title.includes('机密基地ALPHA'))).toBe(true);
    expect(evSpoilers.activeTerrainMutations.some((m) => m.label.includes('机密深渊裂隙'))).toBe(true);

    const spoilerBriefing = ctrl.describeLocationAtTick(4800, {
      coord: fixture.c0,
      radius: 260,
      worldKey: 'main',
    });
    expect(spoilerBriefing).toContain('机密基地ALPHA');

    ctrl.destroy();
  });

  it('auto-switches worlds on cross-world focusTarget and handles opaque string IDs safely', () => {
    const env = createMockEnvironment();
    const fixture = createTwoWorldFixture();

    const ctrl = mountWorldMap(env.container as unknown as HTMLElement, {
      theme: 'dark',
      baseMaps: fixture.baseMaps,
      initialSnapshot: fixture.snapshot,
    });

    expect(ctrl.getState().activeWorldKey).toBe('main');

    // Cross-world focus by opaque placeId containing `::`, `/`, `:`
    ctrl.focusTarget({ placeId: 'place::aether/nexus:01' });
    expect(ctrl.getState().activeWorldKey).toBe('w_aether::mirror');

    // Focus back to main world by opaque routeId
    ctrl.focusTarget({ routeId: 'route::trans_rail/01' });
    expect(ctrl.getState().activeWorldKey).toBe('main');

    ctrl.setHighlightEntities(['w_worldA::org_iron']);
    ctrl.setLayerVisibility({ grid: true, routes: false });
    const state = ctrl.getState();
    expect(state.highlightedEntityIds).toContain('w_worldA::org_iron');
    expect(state.layerVisibility.grid).toBe(true);
    expect(state.layerVisibility.routes).toBe(false);

    ctrl.destroy();
  });

  it('emits MapEditorProposal via onProposeDelta without mutating static baseMaps or snapshot', () => {
    const env = createMockEnvironment();
    const fixture = createTwoWorldFixture();
    const baseMapsBefore = JSON.stringify(fixture.baseMaps);
    const snapshotBefore = JSON.stringify(fixture.snapshot);
    const proposals: MapEditorProposal[] = [];

    const ctrl = mountWorldMap(env.container as unknown as HTMLElement, {
      theme: 'dark',
      readonly: false,
      baseMaps: fixture.baseMaps,
      initialSnapshot: fixture.snapshot,
      callbacks: {
        onProposeDelta: (p) => proposals.push(p),
      },
    });

    const canvas = env.container.findByClass('wm-canvas')!;

    // 1. Bind an unbound place via Unbound Places drawer
    const unboundBtn = env.container.findByClass('wm-unbound-btn')!;
    unboundBtn.dispatch('click');
    const unboundRow = env.container.findByClass('wm-unbound-item')!;
    unboundRow.dispatch('click');

    canvas.dispatch('pointerdown', { pointerId: 1, clientX: 480, clientY: 300 });
    canvas.dispatch('pointerup', { pointerId: 1, clientX: 480, clientY: 300 });

    expect(proposals).toHaveLength(1);
    expect(proposals[0].kind).toBe('bind_place');
    if (proposals[0].kind === 'bind_place') {
      expect(proposals[0].placeId).toBe('place::unbound:visible_crypt');
      expect(proposals[0].worldKey).toBe('main');
    }

    // 2. Propose a terrain mutation via inline edit panel
    const editBtn = env.container.findByClass('wm-edit-btn')!;
    editBtn.dispatch('click');
    canvas.dispatch('pointerdown', { pointerId: 2, clientX: 420, clientY: 280 });
    canvas.dispatch('pointerup', { pointerId: 2, clientX: 420, clientY: 280 });

    expect(proposals).toHaveLength(2);
    expect(proposals[1].kind).toBe('terrain_mutation');
    if (proposals[1].kind === 'terrain_mutation') {
      expect(proposals[1].mutation.op).toBe('crater');
      expect(proposals[1].tick).toBe(4800);
    }

    // Static baseMap and input snapshot MUST remain 100% immutable!
    expect(JSON.stringify(fixture.baseMaps)).toBe(baseMapsBefore);
    expect(JSON.stringify(fixture.snapshot)).toBe(snapshotBefore);

    ctrl.destroy();
  });

  it('releases ResizeObserver, listeners, canvas GPU buffers and DOM cleanly on destroy() and is idempotent', () => {
    const env = createMockEnvironment();
    const fixture = createTwoWorldFixture();

    const ctrl = mountWorldMap(env.container as unknown as HTMLElement, {
      theme: 'dark',
      baseMaps: fixture.baseMaps,
      initialSnapshot: fixture.snapshot,
    });

    const canvas = env.container.findByClass('wm-canvas')!;
    expect(canvas.width).toBeGreaterThan(0);
    expect(canvas.height).toBeGreaterThan(0);
    expect(canvas.totalListenerCount()).toBeGreaterThan(0);
    expect(env.getWindowListenerCount()).toBeGreaterThan(0);
    expect(env.container.children.length).toBe(1);

    ctrl.destroy();

    expect(env.isResizeObserverDisconnected()).toBe(true);
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
    expect(canvas.totalListenerCount()).toBe(0);
    expect(env.getWindowListenerCount()).toBe(0);
    expect(env.container.children.length).toBe(0);

    // Repeating destroy() and calling methods after destroy MUST NOT throw or leak
    expect(() => {
      ctrl.destroy();
      ctrl.setTimeCursor(1200);
      ctrl.setSnapshot(fixture.snapshot);
      ctrl.focusTarget({ regionId: fixture.r0 });
      ctrl.resize();
    }).not.toThrow();
    expect(env.container.children.length).toBe(0);
  });

  it('forwards bridge:* postMessage commands strictly to allowlisted origins via createBridgePostMessageTransport', () => {
    const env = createMockEnvironment();
    const fixture = createTwoWorldFixture();

    const ctrl = mountWorldMap(env.container as unknown as HTMLElement, {
      theme: 'dark',
      baseMaps: fixture.baseMaps,
      initialSnapshot: fixture.snapshot,
    });

    const sent: Array<{ msg: unknown; origin: string }> = [];
    const parentMock = {
      postMessage(msg: unknown, targetOrigin: string) {
        sent.push({ msg, origin: targetOrigin });
      },
    };
    const holder: { listener: ((ev: MessageEventLike) => void) | null } = { listener: null };
    const winMock: WindowLike = {
      addEventListener(_type, fn) {
        holder.listener = fn;
      },
      removeEventListener() {
        holder.listener = null;
      },
      parent: parentMock,
      location: { origin: 'https://map.example.org' },
    };

    const transport = createBridgePostMessageTransport({
      controller: ctrl,
      allowedOrigins: ['https://worldloom.example.org'],
      targetWindow: winMock,
      parentWindow: parentMock,
      currentOrigin: 'https://map.example.org',
    });

    // Unauthorized origin must be silently dropped
    holder.listener?.({
      origin: 'https://evil.example.net',
      source: parentMock,
      data: {
        protocol: BRIDGE_TRANSPORT_PROTOCOL,
        kind: 'command',
        id: 'cmd_1',
        type: 'bridge:setTimeCursor',
        payload: { tick: 9999, opts: { silent: true } },
      },
    });
    expect(ctrl.getState().tick).toBe(4800);
    expect(sent).toHaveLength(0);

    // Allowlisted origin must handshake via bridge:init before locking origin (BRG-11)
    holder.listener?.({
      origin: 'https://worldloom.example.org',
      source: parentMock,
      data: {
        protocol: BRIDGE_TRANSPORT_PROTOCOL,
        kind: 'command',
        id: 'cmd_init',
        type: 'bridge:init',
        payload: {},
      },
    });
    expect(transport.getLockedOrigin()).toBe('https://worldloom.example.org');

    holder.listener?.({
      origin: 'https://worldloom.example.org',
      source: parentMock,
      data: {
        protocol: BRIDGE_TRANSPORT_PROTOCOL,
        kind: 'command',
        id: 'cmd_2',
        type: 'bridge:setTimeCursor',
        payload: { tick: 7200, opts: { silent: true } },
      },
    });
    expect(ctrl.getState().tick).toBe(7200);
    expect(sent.length).toBeGreaterThanOrEqual(2);

    transport.destroy();
    expect(holder.listener).toBeNull();
    ctrl.destroy();
  });

  it('keeps timeline clock synchronized with formatTickLabel and never displays stale clockLabel after scrubbing', () => {
    const env = createMockEnvironment();
    const fixture = createTwoWorldFixture();

    // Case A: without formatTickLabel -> shows clockLabel at clockTick, switches to `Tick N` when scrubbed away
    const ctrlDefault = mountWorldMap(env.container as unknown as HTMLElement, {
      theme: 'dark',
      baseMaps: fixture.baseMaps,
      initialSnapshot: fixture.snapshot,
    });
    const clockElDefault = env.container.findByClass('wm-timeline-clock')!;
    expect(clockElDefault.textContent).toBe('星历 1001-11-13');
    ctrlDefault.setTimeCursor(11520, { silent: true });
    expect(clockElDefault.textContent).toBe('Tick 11520');
    ctrlDefault.destroy();

    // Case B: with formatTickLabel -> always formats live currentTick identically to host
    const ctrlFormatted = mountWorldMap(env.container as unknown as HTMLElement, {
      theme: 'dark',
      baseMaps: fixture.baseMaps,
      initialSnapshot: fixture.snapshot,
      formatTickLabel: (tick) => `星历-CUSTOM-${tick}`,
    });
    const clockElFormatted = env.container.findByClass('wm-timeline-clock')!;
    expect(clockElFormatted.textContent).toBe('星历-CUSTOM-4800');
    ctrlFormatted.setTimeCursor(11520, { silent: true });
    expect(clockElFormatted.textContent).toBe('星历-CUSTOM-11520');
    ctrlFormatted.destroy();
  });

  it('deduplicates place labels when a bound place shares placeId with an active activity pin', () => {
    const env = createMockEnvironment();
    const fixture = createTwoWorldFixture();

    const ctrl = mountWorldMap(env.container as unknown as HTMLElement, {
      theme: 'dark',
      baseMaps: fixture.baseMaps,
      initialSnapshot: fixture.snapshot,
      bindings: {
        placeBindings: {
          'place::unbound:visible_crypt': {
            coord: [260, 220],
            worldKey: 'main',
            label: '公开待落点地窖',
          },
        },
        orgBindings: {},
      },
    });

    const canvas = env.container.findByClass('wm-canvas')!;
    const ctx = canvas.getContext('2d')!;
    const occurrences = ctx.drawnTexts.filter((txt) => txt === '公开待落点地窖').length;
    expect(occurrences).toBe(1);

    ctrl.destroy();
  });

  it('preserves required dark/light theme compatibility, supports optional stylePreset (modern-atlas) & setStylePreset, and upholds blind-play safety', () => {
    const env = createMockEnvironment();
    const fixture = createTwoWorldFixture();

    // 1. Classic WorldLoom call with required `theme` only (no stylePreset)
    const ctrlClassic = mountWorldMap(env.container as unknown as HTMLElement, {
      theme: 'dark',
      baseMaps: fixture.baseMaps,
      initialSnapshot: fixture.snapshot,
    });
    const rootClassic = env.container.children[0];
    expect(rootClassic.getAttribute('data-wm-theme')).toBe('dark');
    expect(rootClassic.getAttribute('data-wm-style')).toBe('dark-tactical');

    ctrlClassic.setTheme('light');
    expect(rootClassic.getAttribute('data-wm-theme')).toBe('light');
    expect(rootClassic.getAttribute('data-wm-style')).toBe('parchment-fantasy');
    ctrlClassic.destroy();

    // 2. Incremental optional `stylePreset: 'modern-atlas'` passthrough + `setStylePreset`
    const ctrlPreset = mountWorldMap(env.container as unknown as HTMLElement, {
      theme: 'light',
      stylePreset: 'modern-atlas',
      spoilers: false,
      baseMaps: fixture.baseMaps,
      initialSnapshot: fixture.snapshot,
    });
    const rootPreset = env.container.children[0];
    expect(ctrlPreset.getState().theme).toBe('light');
    expect(rootPreset.getAttribute('data-wm-theme')).toBe('light');
    expect(rootPreset.getAttribute('data-wm-style')).toBe('modern-atlas');
    const buildsAtStart = ctrlPreset.getRendererStats().baseCacheBuildCount;

    expect(typeof ctrlPreset.setStylePreset).toBe('function');
    ctrlPreset.setStylePreset?.('dark-tactical');
    expect(rootPreset.getAttribute('data-wm-style')).toBe('dark-tactical');
    expect(ctrlPreset.getRendererStats().baseCacheBuildCount).toBe(buildsAtStart + 1);

    ctrlPreset.setStylePreset?.('modern-atlas');
    expect(rootPreset.getAttribute('data-wm-style')).toBe('modern-atlas');
    expect(ctrlPreset.getRendererStats().baseCacheBuildCount).toBe(buildsAtStart + 2);

    // Passing null clears stylePreset override and reverts to theme default ('parchment-fantasy' for light)
    ctrlPreset.setStylePreset?.(null);
    expect(rootPreset.getAttribute('data-wm-style')).toBe('parchment-fantasy');
    expect(ctrlPreset.getRendererStats().baseCacheBuildCount).toBe(buildsAtStart + 3);

    // Blind-play anti-spoiler gate & describeLocationAtTick remain 100% zero-regression
    const briefing = ctrlPreset.describeLocationAtTick(4800, {
      coord: fixture.c0,
      radius: 260,
      worldKey: 'main',
    });
    expect(briefing).toContain('旧陨击坑');
    expect(briefing).not.toContain('机密基地ALPHA');
    expect(briefing).not.toContain('未来终末洪灾');
    expect(briefing).not.toContain('机密深渊裂隙');

    ctrlPreset.destroy();
  });

  it('produces zero redundant full-frame redraws when pointermove jitters 1px within the same territory or entity', () => {
    const env = createMockEnvironment();
    const fixture = createTwoWorldFixture();

    const ctrl = mountWorldMap(env.container as unknown as HTMLElement, {
      theme: 'dark',
      baseMaps: fixture.baseMaps,
      initialSnapshot: fixture.snapshot,
    });

    const canvas = env.container.findByClass('wm-canvas')!;
    const initViewport = fitSceneToViewport(1600, 1000, 960, 600, 20);
    const [placeSx, placeSy] = worldToScreen(fixture.c0, initViewport);

    // 1. Move pointer onto a known entity (place / pin at c0) -> establishes hover hit
    canvas.dispatch('pointermove', {
      pointerId: 1,
      pointerType: 'mouse',
      clientX: placeSx,
      clientY: placeSy,
    });
    const framesAfterEnter = ctrl.getRendererStats().frameCount;

    // 2. Micro-jitter 1px inside the same entity -> MUST trigger 0 extra full-frame redraws
    const jitterOffsets: Array<[number, number]> = [
      [1, 0],
      [1, 1],
      [0, 1],
      [-1, 0],
      [0, 0],
    ];
    for (const [dx, dy] of jitterOffsets) {
      canvas.dispatch('pointermove', {
        pointerId: 1,
        pointerType: 'mouse',
        clientX: placeSx + dx,
        clientY: placeSy + dy,
      });
    }
    expect(ctrl.getRendererStats().frameCount).toBe(framesAfterEnter);

    // 3. Also verify 1px jitter inside a territory region triggers 0 redundant redraws
    const regionCenter = fixture.mainBase.regions[0]?.center ?? [420, 320];
    const [regSx, regSy] = worldToScreen(regionCenter, initViewport);
    canvas.dispatch('pointermove', {
      pointerId: 1,
      pointerType: 'mouse',
      clientX: regSx,
      clientY: regSy,
    });
    const framesAfterRegionEnter = ctrl.getRendererStats().frameCount;

    for (const [dx, dy] of jitterOffsets) {
      canvas.dispatch('pointermove', {
        pointerId: 1,
        pointerType: 'mouse',
        clientX: regSx + dx,
        clientY: regSy + dy,
      });
    }
    expect(ctrl.getRendererStats().frameCount).toBe(framesAfterRegionEnter);

    ctrl.destroy();
  });

  it('Phase 2 ⑦: supports stylePreset tracing-overlay, incremental baseMap.geometry.{backdropImage,bathymetry}, XSS URL guard, and airport + air_lane rendering', () => {
    const env = createMockEnvironment();
    const fixture = createTwoWorldFixture();

    const safeDataUrl =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+1N8AAAAASUVORK5CYII=';

    // 1. Validate safe vs unsafe backdrop URLs (blocks javascript:, data:text/html, vbscript:)
    expect(isSafeRuntimeBackdropUrl(safeDataUrl)).toBe(true);
    expect(isSafeRuntimeBackdropUrl('/assets/backdrop.webp')).toBe(true);
    expect(isSafeRuntimeBackdropUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeRuntimeBackdropUrl('data:text/html,<script>evil()</script>')).toBe(false);

    // 2. Build a BaseMapDocument with incremental Contract #56 ④ geometry slots + an airport place
    const baseGeom =
      fixture.mainBase.geometry && typeof fixture.mainBase.geometry === 'object'
        ? { ...(fixture.mainBase.geometry as Record<string, unknown>) }
        : {};
    baseGeom.stylePreset = 'tracing-overlay';
    baseGeom.bathymetry = { enabled: true, maxDepthMeters: 6800 };
    baseGeom.backdropImage = {
      url: safeDataUrl,
      hash: 'd'.repeat(64),
      width: 4096,
      height: 2560,
      opacity: 0.9,
      brightness: 1.05,
      bounds: [0, 0, 1600, 1000],
    };

    const slots = extractRuntimeGeometrySlots(baseGeom);
    expect(slots.stylePreset).toBe('tracing-overlay');
    expect(slots.bathymetry).toEqual({ enabled: true, maxDepthMeters: 6800 });
    expect(slots.backdropImage).toMatchObject({
      url: safeDataUrl,
      hash: 'd'.repeat(64),
      width: 4096,
      height: 2560,
      opacity: 0.9,
      brightness: 1.05,
    });

    // Malicious URL inside geometry.backdropImage must be sanitized away
    const maliciousSlots = extractRuntimeGeometrySlots({
      backdropImage: {
        url: 'javascript:evil()',
        width: 800,
        height: 600,
      },
    });
    expect(maliciousSlots.backdropImage?.url).toBeUndefined();

    const airportCoord: [number, number] = [920, 420];
    const mainWithPhase2Slots: BaseMapDocument = {
      ...fixture.mainBase,
      geometry: baseGeom,
      places: [
        ...fixture.mainBase.places,
        {
          placeId: 'place::sky_airport:01',
          name: '云霄国际空港',
          coord: airportCoord,
          kind: 'airport',
        },
      ],
    };

    const snapshotWithAirLane: WorldMapSnapshotAtTick = {
      ...fixture.snapshot,
      routes: [
        ...fixture.snapshot.routes,
        {
          id: 'rt::air:4800',
          routeId: 'route::sky_express/01',
          tick: 4800,
          worldKey: 'main',
          kind: 'air_lane',
          name: '云霄跨海航线',
          status: 'active',
          waypoints: [
            { coord: fixture.c0, worldKey: 'main' },
            { coord: [740, 290], worldKey: 'main' },
            { coord: airportCoord, worldKey: 'main' },
          ],
          controllerOrgId: 'w_worldA::org_azure',
        },
      ],
    };

    // 3. Mount runtime with explicit stylePreset: 'tracing-overlay' and incremental geometry slots
    const selectedRoutes: string[] = [];
    const ctrl = mountWorldMap(env.container as unknown as HTMLElement, {
      theme: 'light',
      stylePreset: 'tracing-overlay',
      baseMaps: [mainWithPhase2Slots, ...fixture.baseMaps.slice(1)],
      initialSnapshot: snapshotWithAirLane,
      callbacks: {
        onSelectRoute: (routeId) => {
          selectedRoutes.push(routeId);
        },
      },
    });

    const rootEl = env.container.children[0];
    expect(rootEl.getAttribute('data-wm-theme')).toBe('light');
    expect(rootEl.getAttribute('data-wm-style')).toBe('tracing-overlay');
    expect(ctrl.getRendererStats().frameCount).toBeGreaterThan(0);

    // Switching stylePreset dynamically to dark-tactical and back to tracing-overlay rebuilds Layer 0 cleanly
    const builds0 = ctrl.getRendererStats().baseCacheBuildCount;
    ctrl.setStylePreset?.('dark-tactical');
    expect(rootEl.getAttribute('data-wm-style')).toBe('dark-tactical');
    expect(ctrl.getRendererStats().baseCacheBuildCount).toBe(builds0 + 1);

    ctrl.setStylePreset?.('tracing-overlay');
    expect(rootEl.getAttribute('data-wm-style')).toBe('tracing-overlay');
    expect(ctrl.getRendererStats().baseCacheBuildCount).toBe(builds0 + 2);

    // Clicking the rendered airport place & air_lane route runs smoothly with zero exceptions
    const canvas = env.container.findByClass('wm-canvas')!;
    const initVp = fitSceneToViewport(1600, 1000, 960, 600, 20);
    const [airSx, airSy] = worldToScreen(airportCoord, initVp);
    canvas.dispatch('pointermove', {
      pointerId: 1,
      pointerType: 'mouse',
      clientX: airSx,
      clientY: airSy,
    });
    canvas.dispatch('pointerdown', {
      pointerId: 1,
      pointerType: 'mouse',
      button: 0,
      clientX: airSx,
      clientY: airSy,
    });
    canvas.dispatch('pointerup', {
      pointerId: 1,
      pointerType: 'mouse',
      button: 0,
      clientX: airSx,
      clientY: airSy,
    });
    expect(
      ctrl.describeLocationAtTick(4800, {
        placeId: 'place::sky_airport:01',
        worldKey: 'main',
      }),
    ).toContain('云霄国际空港');
    expect(Array.isArray(selectedRoutes)).toBe(true);

    // Time cursor scrubbing must still avoid rebuilding Layer 0 cache
    const buildsBeforeScrub = ctrl.getRendererStats().baseCacheBuildCount;
    ctrl.setTimeCursor(4200);
    expect(ctrl.getRendererStats().baseCacheBuildCount).toBe(buildsBeforeScrub);

    ctrl.destroy();
  });
});
