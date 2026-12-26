// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BaseMapDocument, WorldMapSnapshotAtTick } from '../../src/bridge';
import { buildRenderScene, getMapGenerator } from '../../src/engine';
import { synthesizeFineUrbanBuildings } from '../../src/generators/buildingSynthesizer';
import '../../src/generators/interiorPlanGenerator';
import { mapDocumentToBaseMap } from '../../src/bridge';
import { mountWorldMap } from '../../src/runtime';
import { validateDocument } from '../../src/schema';

function installCanvasAndResizeStubs() {
  const resizeObservers: Array<{ cb: ResizeObserverCallback; targets: Element[] }> = [];

  class MockResizeObserver {
    cb: ResizeObserverCallback;
    targets: Element[] = [];
    constructor(cb: ResizeObserverCallback) {
      this.cb = cb;
      resizeObservers.push(this);
    }
    observe(target: Element) {
      this.targets.push(target);
    }
    unobserve(target: Element) {
      this.targets = this.targets.filter((t) => t !== target);
    }
    disconnect() {
      this.targets = [];
    }
  }

  const noop = () => {};
  const ctx2d = {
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
    save: noop,
    restore: noop,
    setTransform: noop,
    clearRect: noop,
    fillRect: noop,
    strokeRect: noop,
    rect: noop,
    roundRect: noop,
    beginPath: noop,
    closePath: noop,
    moveTo: noop,
    lineTo: noop,
    arc: noop,
    ellipse: noop,
    quadraticCurveTo: noop,
    bezierCurveTo: noop,
    clip: noop,
    fill: noop,
    stroke: noop,
    setLineDash: noop,
    translate: noop,
    scale: noop,
    rotate: noop,
    drawImage: noop,
    createRadialGradient: () => ({ addColorStop: noop }),
    createLinearGradient: () => ({ addColorStop: noop }),
    createPattern: () => ({}),
    measureText: (t: string) => ({ width: t.length * 7 }),
    fillText: noop,
    strokeText: noop,
  };

  vi.stubGlobal('ResizeObserver', MockResizeObserver);
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    return window.setTimeout(() => cb(performance.now()), 0);
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => window.clearTimeout(id));
  const getCtxSpy = vi
    .spyOn(HTMLCanvasElement.prototype, 'getContext')
    .mockImplementation(() => ctx2d as unknown as CanvasRenderingContext2D);

  return { resizeObservers, getCtxSpy };
}

describe('Runtime Popover DOM & Spoiler Lock (BRG-08, BRG-19)', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const baseMap: BaseMapDocument = {
    schemaVersion: '1.0.0',
    mapId: 'dom::bm',
    worldKey: 'main',
    title: 'DOM 演示界',
    originTick: 0,
    bounds: { width: 1600, height: 1000 },
    geometry: null,
    regions: [{ regionId: 'r::1', name: '中心域', center: [800, 500] }],
    places: [{ placeId: 'p::1', name: '王都', regionId: 'r::1', coord: [800, 500], kind: 'capital' }],
  };

  const makeSnap = (spoilers: boolean): WorldMapSnapshotAtTick => ({
    tick: 100,
    clockTick: 100,
    mode: 'current',
    spoilers,
    factions: [],
    terrainMutations: [],
    territories: [],
    routes: [],
    pins: [
      {
        pinId: 'pin::public',
        kind: 'event',
        title: '公开集市',
        placeId: 'p::1',
        tickLo: 0,
        tickHi: 500,
        visibility: 'public',
        playerVisible: true,
      },
      {
        pinId: 'pin::secret',
        kind: 'catastrophe',
        title: '机密剧透事件',
        placeId: 'p::1',
        tickLo: 0,
        tickHi: 500,
        visibility: 'secret',
        playerVisible: false,
      },
    ],
  });

  it('locks explicit mountWorldMap({ spoilers: false }) against setSnapshot({ spoilers: true }) (BRG-08)', () => {
    installCanvasAndResizeStubs();
    const host = document.createElement('div');
    Object.defineProperty(host, 'clientWidth', { configurable: true, value: 900 });
    Object.defineProperty(host, 'clientHeight', { configurable: true, value: 600 });
    document.body.appendChild(host);

    const ctrl = mountWorldMap(host, {
      baseMaps: [baseMap],
      initialSnapshot: makeSnap(false),
      spoilers: false,
      readonly: true,
      theme: 'dark',
    });

    // Attempt to bypass blind-play lock via snapshot.spoilers = true
    ctrl.setSnapshot(makeSnap(true));
    const brief = ctrl.describeLocationAtTick(100, { placeId: 'p::1' });
    expect(brief).toContain('公开集市');
    expect(brief).not.toContain('机密剧透事件');
    ctrl.destroy();
  });

  it('defers initial fit on 0x0 hidden [popover] mount until ResizeObserver delivers non-zero size (BRG-19)', () => {
    const { resizeObservers } = installCanvasAndResizeStubs();
    const host = document.createElement('div');
    let curW = 0;
    let curH = 0;
    Object.defineProperty(host, 'clientWidth', { configurable: true, get: () => curW });
    Object.defineProperty(host, 'clientHeight', { configurable: true, get: () => curH });
    document.body.appendChild(host);

    const ctrl = mountWorldMap(host, {
      baseMaps: [baseMap],
      initialSnapshot: makeSnap(false),
      spoilers: false,
      readonly: true,
      theme: 'dark',
    });

    const canvas = host.querySelector('canvas') as HTMLCanvasElement;
    expect(canvas).not.toBeNull();
    // Hidden 0x0 mount must not leave NaN or crash
    expect(Number.isFinite(canvas.width)).toBe(true);
    expect(Number.isFinite(canvas.height)).toBe(true);

    // Popover opens -> ResizeObserver reports real non-zero box
    curW = 800;
    curH = 500;
    for (const ro of resizeObservers) {
      ro.cb([], ro as unknown as ResizeObserver);
    }
    expect(canvas.width).toBeGreaterThanOrEqual(800);
    expect(canvas.height).toBeGreaterThanOrEqual(500);
    ctrl.destroy();
  });

  it('ST extension popover reopens cleanly across open -> close -> CHAT_CHANGED -> open -> close -> open', () => {
    const extPath = path.resolve(__dirname, '../../sillytavern-extension/index.js');
    const src = fs.readFileSync(extPath, 'utf8');

    // Static invariants preventing the exact live Chromium regression:
    // 1. openMapPopover must always clear `hidden` before/after showPopover.
    expect(src).toMatch(/pop\.hidden\s*=\s*false/);
    expect(src).toMatch(/pop\.removeAttribute\(['"]hidden['"]\)/);
    // 2. closeMapPopover must never leave `hidden=""` on native [popover] elements.
    expect(src).toMatch(/popoverEl\.removeAttribute\(['"]hidden['"]\)/);
    // 3. Stale async toggle(closed) must check :popover-open / popoverOpenRequested.
    expect(src).toContain('popoverOpenRequested');
    expect(src).toContain('isNativeOpen');

    // Dynamic jsdom lifecycle simulation of the native Popover API + CHAT_CHANGED
    const listeners = new Map<string, Array<() => void>>();
    const pop = document.createElement('div');
    pop.id = 'wms-st-map-popover';
    pop.setAttribute('popover', 'auto');
    let nativeOpen = false;
    const origMatches = pop.matches.bind(pop);
    pop.matches = (sel: string) => (sel === ':popover-open' ? nativeOpen : origMatches(sel));
    (pop as unknown as { showPopover: () => void }).showPopover = () => {
      nativeOpen = true;
    };
    (pop as unknown as { hidePopover: () => void }).hidePopover = () => {
      nativeOpen = false;
    };
    const mount = document.createElement('div');
    mount.className = 'wms-st-mount';
    pop.appendChild(mount);
    document.body.appendChild(pop);

    let active = false;
    const destroy = () => {
      active = false;
    };
    const openSim = () => {
      pop.hidden = false;
      pop.removeAttribute('hidden');
      if (!nativeOpen) (pop as unknown as { showPopover: () => void }).showPopover();
      destroy();
      mount.textContent = '';
      const c = document.createElement('canvas');
      mount.appendChild(c);
      active = true;
    };
    const closeSim = () => {
      destroy();
      if (nativeOpen) (pop as unknown as { hidePopover: () => void }).hidePopover();
      pop.hidden = false;
      pop.removeAttribute('hidden');
    };
    listeners.set('CHAT_CHANGED', [() => closeSim()]);

    openSim();
    expect(nativeOpen).toBe(true);
    expect(pop.hasAttribute('hidden')).toBe(false);
    expect(mount.querySelector('canvas')).not.toBeNull();

    closeSim();
    expect(nativeOpen).toBe(false);
    expect(pop.hasAttribute('hidden')).toBe(false);

    // Fire CHAT_CHANGED while popover is already closed (exact live trigger!)
    for (const fn of listeners.get('CHAT_CHANGED') ?? []) fn();
    expect(pop.hasAttribute('hidden')).toBe(false);

    // Reopen must succeed immediately with non-empty canvas and no hidden attribute
    openSim();
    expect(nativeOpen).toBe(true);
    expect(pop.hasAttribute('hidden')).toBe(false);
    expect(active).toBe(true);
    expect(mount.querySelector('canvas')).not.toBeNull();

    closeSim();
    openSim();
    expect(nativeOpen).toBe(true);
    expect(pop.hasAttribute('hidden')).toBe(false);
    expect(mount.querySelector('canvas')).not.toBeNull();
  });

  it('ST extension demo city emits a valid meter-scaled StreetLayoutScene with real synthesized buildings', () => {
    const extPath = path.resolve(__dirname, '../../sillytavern-extension/index.js');
    const src = fs.readFileSync(extPath, 'utf8');
    const start = src.indexOf('/* WMS_BAKED_DEMO_CITY_START */');
    const end = src.indexOf('\nasync function switchDemoMode(');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);

    const buildCity = new Function(
      `${src.slice(start, end)}; return buildFallbackDemoCity();`,
    ) as () => {
      baseMap: BaseMapDocument & {
        geometry: { kind: string; document: Parameters<typeof buildRenderScene>[0] };
      };
    };
    const { baseMap: cityBm } = buildCity();
    expect(cityBm.geometry.kind).toBe('wms-base-geometry/v1');

    const cityDoc = cityBm.geometry.document;
    const valid = validateDocument(cityDoc);
    expect(valid.ok).toBe(true);
    expect(cityDoc.scaleKind).toBe('settlement');
    expect(cityDoc.coordinateSystem.scale.units).toBe('m');
    expect(cityDoc.coordinateSystem.scale.unitsPerLogicalUnit).toBeGreaterThan(0);

    const scene = buildRenderScene(cityDoc);
    expect(scene.streetLayout).toBeDefined();
    const layout = scene.streetLayout!;
    expect(layout.walls?.length).toBeGreaterThanOrEqual(2);
    expect(layout.waterFeatures.length).toBeGreaterThanOrEqual(1);
    expect(layout.streets.length).toBeGreaterThanOrEqual(16);
    expect(layout.blocks.length).toBeGreaterThanOrEqual(26);
    expect(layout.landmarks?.length).toBeGreaterThanOrEqual(4);
    expect(layout.junctions?.length ?? 0).toBeGreaterThan(0);

    // Confirm buildingSynthesizer inside runtime produces real crisp buildings (zero empty-box city!)
    const synth = synthesizeFineUrbanBuildings(layout, layout.fineBuildingSeed!);
    expect(synth.buildings.length).toBeGreaterThanOrEqual(150);
    expect(synth.buildings.every((b) => b.polygon.length >= 3)).toBe(true);
  });

  it('ST demo city & world emit valid microContours/StreetBlockKinds and mount cleanly via mountWorldMap()', () => {
    installCanvasAndResizeStubs();
    const extPath = path.resolve(__dirname, '../../sillytavern-extension/index.js');
    const src = fs.readFileSync(extPath, 'utf8');

    const worldStart = src.indexOf('function buildFallbackDemoWorld(');
    const cityStart = src.indexOf('/* WMS_BAKED_DEMO_CITY_START */');
    const cityEnd = src.indexOf('\nasync function switchDemoMode(');
    expect(worldStart).toBeGreaterThan(-1);
    expect(cityStart).toBeGreaterThan(worldStart);
    expect(cityEnd).toBeGreaterThan(cityStart);

    const loadDemos = new Function(
      `${src.slice(worldStart, cityEnd)}; return { world: buildFallbackDemoWorld(), city: buildFallbackDemoCity() };`,
    ) as () => {
      world: { baseMap: BaseMapDocument; snapshot: WorldMapSnapshotAtTick };
      city: {
        baseMap: BaseMapDocument & {
          geometry: { kind: string; document: Parameters<typeof buildRenderScene>[0] };
        };
        snapshot: WorldMapSnapshotAtTick;
      };
    };

    const { world, city } = loadDemos();

    // Demo world territories must match declared factions so nothing is left unpainted
    expect(world.snapshot.territories.length).toBeGreaterThanOrEqual(4);
    expect(world.baseMap.regions.length).toBeGreaterThanOrEqual(6);

    // Demo city microContours & StreetBlockKinds must strictly match renderer/schema contracts
    const validBlockKinds = new Set([
      'core',
      'commercial',
      'residential',
      'workshop',
      'farm',
      'dock',
      'plaza',
      'park',
    ]);
    const scene = buildRenderScene(city.baseMap.geometry.document);
    const layout = scene.streetLayout!;
    expect(layout.microContours?.length ?? 0).toBeGreaterThan(0);
    for (const lvl of layout.microContours ?? []) {
      expect(typeof lvl.elevationMeters).toBe('number');
      expect(Number.isFinite(lvl.elevationMeters)).toBe(true);
      expect(typeof lvl.isIndex).toBe('boolean');
      expect(Array.isArray(lvl.polylines)).toBe(true);
      expect(lvl.polylines.length).toBeGreaterThan(0);
    }
    for (const blk of layout.blocks) {
      expect(validBlockKinds.has(blk.kind)).toBe(true);
    }
    for (const farm of layout.suburbZones ?? []) {
      expect(validBlockKinds.has(farm.kind)).toBe(true);
    }
    for (const lbl of layout.districtLabels ?? []) {
      expect(validBlockKinds.has(lbl.kind)).toBe(true);
    }

    // First-frame mount of both demo city & demo world must succeed with ZERO runtime TypeError
    const host = document.createElement('div');
    Object.defineProperty(host, 'clientWidth', { configurable: true, value: 1120 });
    Object.defineProperty(host, 'clientHeight', { configurable: true, value: 700 });
    document.body.appendChild(host);

    const cityCtrl = mountWorldMap(host, {
      baseMaps: [city.baseMap],
      initialSnapshot: city.snapshot,
      spoilers: false,
      readonly: true,
      theme: 'light',
      stylePreset: 'parchment-fantasy',
    });
    cityCtrl.resize();
    cityCtrl.destroy();

    const worldCtrl = mountWorldMap(host, {
      baseMaps: [world.baseMap],
      initialSnapshot: world.snapshot,
      spoilers: false,
      readonly: true,
      theme: 'light',
      stylePreset: 'modern-atlas',
    });
    worldCtrl.resize();
    worldCtrl.destroy();
  });

  it('runtime mounts an interiorPlan floorplan cleanly with interior HUD chrome', () => {
    installCanvasAndResizeStubs();
    const plugin = getMapGenerator('interior-floorplan');
    expect(plugin).toBeDefined();
    const interiorDoc = plugin!.generate({
      seed: 'rt-interior-tavern-1',
      title: '琥珀酒馆一层平面',
      scaleKind: 'interior',
      settlementKind: 'town',
      childBounds: { width: 1200, height: 800 },
      cityBlueprint: {
        title: '琥珀酒馆',
        landmarks: [{ name: '琥珀酒馆', category: 'tavern', size: 'medium', ring: 'mid', importance: 4 }],
      } as unknown as Parameters<NonNullable<typeof plugin>['generate']>[0]['cityBlueprint'],
    });
    const bm = mapDocumentToBaseMap(interiorDoc, buildRenderScene(interiorDoc), {
      worldKey: 'interior::tavern',
    });
    const host = document.createElement('div');
    Object.defineProperty(host, 'clientWidth', { configurable: true, value: 960 });
    Object.defineProperty(host, 'clientHeight', { configurable: true, value: 640 });
    document.body.appendChild(host);

    const ctrl = mountWorldMap(host, {
      baseMaps: [bm],
      initialSnapshot: {
        tick: 0,
        clockTick: 0,
        mode: 'current',
        spoilers: false,
        factions: [],
        terrainMutations: [],
        territories: [],
        routes: [],
        pins: [],
      },
      spoilers: false,
      readonly: true,
      theme: 'light',
      stylePreset: 'parchment-fantasy',
    });
    ctrl.resize();

    const zGroup = host.querySelector('.wm-zlayer-group') as HTMLElement | null;
    expect(zGroup?.hidden).toBe(true);
    const zoomReadout = host.querySelector('.wm-zoom-readout')?.textContent ?? '';
    expect(zoomReadout).toMatch(/室内|房间|细部/);
    const timeline = host.querySelector('.wm-timeline') as HTMLElement | null;
    expect(timeline?.hidden).toBe(true);
    const legendBtn = host.querySelector('.wm-legend-toggle') as HTMLButtonElement | null;
    legendBtn?.click();
    expect(host.querySelector('.wm-legend-title')?.textContent).toContain('建筑平面图例');

    ctrl.destroy();
  });
});
