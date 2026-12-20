import { describe, expect, it, vi } from 'vitest';
import {
  applyMutation,
  buildAirLaneArc,
  buildRenderScene,
  findTerrainPath,
  generateDocument,
  getOrBuildMesh,
} from '../../src/engine';
import {
  MapCanvasRenderer,
  SVG_LAYER_IDS,
  buildAirLaneGeometry,
  drawBackdropToContext,
  drawBoundaryAnchors,
  drawRoutes,
  drawSettlementIcon,
  exportToSvg,
  getSettlementRadius,
  hasRenderableBackdrop,
  type CanvasBackdropSource,
} from '../../src/renderer';
import {
  createDefaultLayerVisibility,
  type RouteEntity,
  type SettlementEntity,
} from '../../src/schema';
import { THEME_LIST, THEMES, TRACING_OVERLAY_THEME, getThemeTokens } from '../../src/themes';

/* -------------------------------------------------------------------------- */
/* Minimal Mock Canvas 2D Context for Headless Renderer Verification          */
/* -------------------------------------------------------------------------- */

function createSpyCanvas2D() {
  const calls: string[] = [];
  const drawnImages: Array<{ img: unknown; dx: number; dy: number; dw: number; dh: number }> = [];
  const fillStyles: string[] = [];

  const record = (name: string) =>
    vi.fn(() => {
      calls.push(name);
    });

  const ctx = {
    calls,
    drawnImages,
    fillStyles,
    fillStyle: '' as string | CanvasGradient | CanvasPattern,
    strokeStyle: '' as string | CanvasGradient | CanvasPattern,
    lineWidth: 1,
    lineCap: 'butt' as CanvasLineCap,
    lineJoin: 'miter' as CanvasLineJoin,
    globalAlpha: 1,
    filter: 'none',
    font: '',
    textAlign: 'left' as CanvasTextAlign,
    textBaseline: 'alphabetic' as CanvasTextBaseline,
    imageSmoothingEnabled: true,
    imageSmoothingQuality: 'high' as ImageSmoothingQuality,
    save: record('save'),
    restore: record('restore'),
    setTransform: record('setTransform'),
    clearRect: record('clearRect'),
    fillRect: vi.fn((_x: number, _y: number, _w: number, _h: number) => {
      calls.push('fillRect');
      if (typeof ctx.fillStyle === 'string') fillStyles.push(ctx.fillStyle);
    }),
    strokeRect: record('strokeRect'),
    rect: record('rect'),
    roundRect: record('roundRect'),
    beginPath: record('beginPath'),
    closePath: record('closePath'),
    moveTo: record('moveTo'),
    lineTo: record('lineTo'),
    arc: record('arc'),
    ellipse: record('ellipse'),
    quadraticCurveTo: record('quadraticCurveTo'),
    bezierCurveTo: record('bezierCurveTo'),
    clip: record('clip'),
    fill: vi.fn(() => {
      calls.push('fill');
      if (typeof ctx.fillStyle === 'string') fillStyles.push(ctx.fillStyle);
    }),
    stroke: record('stroke'),
    setLineDash: record('setLineDash'),
    translate: record('translate'),
    scale: record('scale'),
    rotate: record('rotate'),
    drawImage: vi.fn((img: unknown, dx: number, dy: number, dw: number, dh: number) => {
      calls.push('drawImage');
      drawnImages.push({ img, dx, dy, dw, dh });
    }),
    createRadialGradient: () => ({ addColorStop: () => {} }),
    createLinearGradient: () => ({ addColorStop: () => {} }),
    createPattern: () => ({}),
    measureText: (txt: string) => ({ width: txt.length * 7 }),
    fillText: record('fillText'),
    strokeText: record('strokeText'),
  };

  return ctx;
}

/* -------------------------------------------------------------------------- */
/* Phase 2 Suite ⑥: airport + air_lane + tracing-overlay Theme & SVG Export   */
/* -------------------------------------------------------------------------- */

describe('Phase 2 ⑥: airport, air_lane, World-LOD Hub Filtering & tracing-overlay Theme', () => {
  it('computes smooth cross-ocean/cross-mountain air_lane arcs via buildAirLaneArc & findTerrainPath', () => {
    const from: [number, number] = [140, 520];
    const to: [number, number] = [1440, 480];
    const arc = buildAirLaneArc(from, to, { width: 1600, height: 1000 });

    expect(arc.length).toBeGreaterThanOrEqual(6);
    expect(arc[0]).toEqual(from);
    expect(arc[arc.length - 1]).toEqual(to);

    // Midpoint must lift cleanly off the straight chord (smooth high-altitude great-circle arc)
    const mid = arc[Math.floor(arc.length / 2)];
    const straightMidY = (from[1] + to[1]) / 2;
    const deviation = Math.abs(mid[1] - straightMidY);
    expect(deviation).toBeGreaterThan(20);

    for (const [x, y] of arc) {
      expect(Number.isFinite(x) && Number.isFinite(y)).toBe(true);
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThanOrEqual(1600);
      expect(y).toBeGreaterThanOrEqual(0);
      expect(y).toBeLessThanOrEqual(1000);
    }

    // findTerrainPath with kind='air_lane' flies straight over ocean/mountains using buildAirLaneArc
    const doc = generateDocument('air-lane-arc-p2', {
      template: 'archipelago',
      cellCount: 900,
      realmCount: 3,
    });
    const scene = buildRenderScene(doc);
    const mesh = getOrBuildMesh(1600, 1000, doc.generator.params.cellCount, doc.generator.seed);
    const terrain = {
      mesh,
      isLand: Uint8Array.from(scene.cells.map((c) => (c.isLand ? 1 : 0))),
      isLake: Uint8Array.from(scene.cells.map((c) => (c.isLake ? 1 : 0))),
      isShallow: Uint8Array.from(
        scene.cells.map((c) => (!c.isLand && c.bathymetryZone === 'shoal' ? 1 : 0)),
      ),
      elevation: Float64Array.from(scene.cells.map((c) => c.elevation)),
      biomes: scene.cells.map((c) => c.biome),
      seaLevel: doc.generator.params.seaLevel,
    };

    const routedArc = findTerrainPath(terrain, from, to, 'air_lane');
    expect(routedArc).not.toBeNull();
    expect(routedArc).toEqual(arc);

    // buildAirLaneGeometry exposes both elevated airArc, groundShadow, and aircraft midpoint pose
    const geom = buildAirLaneGeometry(arc);
    expect(geom.airArc.length).toBeGreaterThanOrEqual(6);
    expect(geom.groundShadow.length).toBeGreaterThanOrEqual(2);
    expect(geom.totalLength).toBeGreaterThan(1000);
    expect(geom.midpoint).not.toBeNull();
    expect(Number.isFinite(geom.midpoint!.angle)).toBe(true);
  });

  it('filters non-hub air_lane feeders in world LOD while keeping major-hub flights and renders airport icons', () => {
    const theme = getThemeTokens('modern-atlas');

    // Verify settlement radius visual hierarchy
    expect(getSettlementRadius('capital')).toBeGreaterThan(getSettlementRadius('city'));
    expect(getSettlementRadius('airport')).toBeGreaterThan(getSettlementRadius('town'));
    expect(getSettlementRadius('town')).toBeGreaterThan(getSettlementRadius('village'));

    const settlements: SettlementEntity[] = [
      {
        id: 'stl_cap',
        name: '皇都',
        kind: 'capital',
        status: 'thriving',
        position: [260, 420],
        realmId: null,
        importance: 5,
        source: 'manual',
      },
      {
        id: 'stl_airport',
        name: '云霄国际空港',
        kind: 'airport',
        status: 'thriving',
        position: [1280, 380],
        realmId: null,
        importance: 4,
        source: 'manual',
      },
      {
        id: 'stl_town',
        name: '青石镇',
        kind: 'town',
        status: 'thriving',
        position: [520, 720],
        realmId: null,
        importance: 2,
        source: 'manual',
      },
      {
        id: 'stl_village',
        name: '芦苇村',
        kind: 'village',
        status: 'thriving',
        position: [860, 760],
        realmId: null,
        importance: 1,
        source: 'manual',
      },
    ];

    const hubFlight: RouteEntity = {
      id: 'rt_air_hub',
      name: '皇都—云霄直飞干线',
      kind: 'air_lane',
      status: 'active',
      fromId: 'stl_cap',
      toId: 'stl_airport',
      waypoints: buildAirLaneArc([260, 420], [1280, 380], { width: 1600, height: 1000 }),
      source: 'manual',
    };

    const feederFlight: RouteEntity = {
      id: 'rt_air_feeder',
      name: '短途支线航班',
      kind: 'air_lane',
      status: 'active',
      fromId: 'stl_town',
      toId: 'stl_village',
      waypoints: buildAirLaneArc([520, 720], [860, 760], { width: 1600, height: 1000 }),
      source: 'manual',
    };

    // 1. World LOD (scale = 0.6): non-hub feeder flight MUST be filtered out (0 stroke/fill)
    const ctxWorldFeeder = createSpyCanvas2D();
    drawRoutes(ctxWorldFeeder as unknown as CanvasRenderingContext2D, [feederFlight], theme, {
      viewportScale: 0.6,
      lodTier: 'world',
      settlements,
    });
    expect(ctxWorldFeeder.stroke).not.toHaveBeenCalled();
    expect(ctxWorldFeeder.fill).not.toHaveBeenCalled();

    // 2. World LOD (scale = 0.6): major-hub flight (capital <-> airport) MUST be drawn
    const ctxWorldHub = createSpyCanvas2D();
    drawRoutes(ctxWorldHub as unknown as CanvasRenderingContext2D, [hubFlight], theme, {
      viewportScale: 0.6,
      lodTier: 'world',
      settlements,
    });
    expect(ctxWorldHub.stroke.mock.calls.length).toBeGreaterThan(0);
    expect(ctxWorldHub.fill.mock.calls.length).toBeGreaterThan(0); // aircraft silhouette

    // 3. Detail LOD (scale = 2.2): non-hub feeder flight IS drawn
    const ctxDetailFeeder = createSpyCanvas2D();
    drawRoutes(ctxDetailFeeder as unknown as CanvasRenderingContext2D, [feederFlight], theme, {
      viewportScale: 2.2,
      lodTier: 'detail',
      settlements,
    });
    expect(ctxDetailFeeder.stroke.mock.calls.length).toBeGreaterThan(0);

    // 4. Airport settlement icon renders cleanly on Canvas 2D
    const ctxAirport = createSpyCanvas2D();
    drawSettlementIcon(
      ctxAirport as unknown as CanvasRenderingContext2D,
      settlements[1],
      theme,
      1,
    );
    expect(ctxAirport.fill.mock.calls.length).toBeGreaterThan(0);
    expect(ctxAirport.stroke.mock.calls.length).toBeGreaterThan(0);
  });

  it('exports airport, air_lane, and tracing-overlay to valid 10-layer SVG with strict 0 <image>/<script>', () => {
    const base = generateDocument('svg-airport-tracing-p2', {
      template: 'single-continent',
      cellCount: 900,
      realmCount: 3,
    });

    const edited = applyMutation(base, {
      type: 'world:batch',
      mutations: [
        {
          type: 'settlement:create',
          settlement: {
            id: 'stl_svg_airport',
            name: '天穹机场',
            kind: 'airport',
            position: [480, 440],
          },
        },
        {
          type: 'settlement:create',
          settlement: {
            id: 'stl_svg_hub',
            name: '海角空港',
            kind: 'airport',
            position: [1120, 460],
          },
        },
        {
          type: 'route:create',
          route: {
            id: 'rt_svg_air',
            name: '跨海主航线',
            kind: 'air_lane',
            fromId: 'stl_svg_airport',
            toId: 'stl_svg_hub',
            waypoints: buildAirLaneArc([480, 440], [1120, 460], { width: 1600, height: 1000 }),
          },
        },
      ],
    });

    const doc = edited.document;
    doc.view.themeId = 'tracing-overlay';
    doc.view.backdrop = {
      assetId: 'ast_svg_bd',
      hash: 'b'.repeat(64),
      mimeType: 'image/png',
      width: 4096,
      height: 2560,
      byteSize: 2_400_000,
      opacity: 0.9,
      brightness: 1.0,
    };

    const svg = exportToSvg(edited.scene, doc, TRACING_OVERLAY_THEME, {
      decorations: {
        legend: true,
        title: true,
      },
    });

    // Strict 10-layer semantic structure & exact layer order
    let prevPos = -1;
    for (const layerId of SVG_LAYER_IDS) {
      const marker = `<g id="${layerId}"`;
      const pos = svg.indexOf(marker);
      expect(pos).toBeGreaterThan(prevPos);
      prevPos = pos;
    }

    // Contains tracing-overlay theme, airport icon/name, air_lane route, and safe data-backdrop metadata
    expect(svg).toContain('data-theme="tracing-overlay"');
    expect(svg).toContain('data-backdrop-asset="ast_svg_bd"');
    expect(svg).toContain('data-backdrop-size="4096x2560"');
    expect(svg).toContain('天穹机场');
    expect(svg).toContain('data-route-kind="air_lane"');

    // STRICT security & pure-vector redline: ZERO <image>, ZERO <script>, ZERO on*= handlers
    expect(svg.toLowerCase()).not.toContain('<image');
    expect(svg.toLowerCase()).not.toContain('<script');
    expect(svg).not.toMatch(/\son[a-z]+\s*=/i);
  });

  it('registers tracing-overlay theme and lets backdrop artwork shine through without opaque procedural land fills', () => {
    expect(THEME_LIST).toHaveLength(4);
    expect(THEMES['tracing-overlay']).toBe(TRACING_OVERLAY_THEME);
    expect(getThemeTokens('tracing-overlay')).toBe(TRACING_OVERLAY_THEME);

    const doc = generateDocument('tracing-passthrough-p2', {
      template: 'single-continent',
      cellCount: 800,
      realmCount: 3,
    });
    const scene = buildRenderScene(doc);

    const fakeOverview = { width: 2048, height: 1280 } as unknown as CanvasImageSource;
    const fakeTile = { width: 512, height: 512 } as unknown as CanvasImageSource;
    const backdropSource: CanvasBackdropSource = {
      config: {
        assetId: 'ast_trace_img',
        hash: 'c'.repeat(64),
        mimeType: 'image/webp',
        width: 4096,
        height: 2560,
        byteSize: 3_000_000,
        opacity: 0.95,
        brightness: 1.0,
        tilePyramid: {
          tileSize: 512,
          maxZoomLevel: 0,
          levels: [
            {
              level: 0,
              width: 1024,
              height: 640,
              cols: 2,
              rows: 2,
              tiles: {
                '0_0': 'tile_0_0',
                '1_0': 'tile_1_0',
                '0_1': 'tile_0_1',
                '1_1': 'tile_1_1',
              },
            },
          ],
        },
      },
      overviewImage: fakeOverview,
      resolveTileImage: () => fakeTile,
    };
    expect(hasRenderableBackdrop(backdropSource)).toBe(true);

    // Verify drawBackdropToContext draws overview + visible tiles
    const bdCtx = createSpyCanvas2D();
    const bdRes = drawBackdropToContext(
      bdCtx as unknown as CanvasRenderingContext2D,
      1600,
      1000,
      backdropSource,
      { tx: 0, ty: 0, scale: 1, viewportWidth: 1600, viewportHeight: 1000 },
      1,
    );
    expect(bdRes.drewOverview).toBe(true);
    expect(bdRes.tilesDrawn).toBe(4);
    expect(bdCtx.drawnImages.length).toBe(5); // 1 overview + 4 visible tiles

    // Render full scene through MapCanvasRenderer in tracing-overlay mode with backdropSource
    const mainCtx = createSpyCanvas2D();
    const mockCanvas = {
      width: 1600,
      height: 1000,
      getContext: (kind: string) => (kind === '2d' ? mainCtx : null),
    } as unknown as HTMLCanvasElement;

    const renderer = new MapCanvasRenderer();
    renderer.render(mockCanvas, scene, TRACING_OVERLAY_THEME, {
      viewport: { tx: 0, ty: 0, scale: 1, viewportWidth: 1600, viewportHeight: 1000 },
      visibility: createDefaultLayerVisibility(),
      backdropSource,
      renderInteractiveOnCanvas: true,
      drawScreenDecorations: false,
    });

    // Backdrop artwork MUST be drawn, and Layer A procedural opaque geography cache MUST be bypassed!
    expect(mainCtx.drawnImages.some((d) => d.img === fakeOverview)).toBe(true);
    expect(mainCtx.drawnImages.some((d) => d.img === fakeTile)).toBe(true);
    expect(renderer.getStats().geoCacheBuildCount).toBe(0);
    // Realms/routes/settlements still draw over the transparent artwork
    expect(mainCtx.stroke.mock.calls.length).toBeGreaterThan(0);

    // Also smoke-verify bathymetry mode, subterranean onion-skin mode, and boundary anchors render cleanly
    const bathyCtx = createSpyCanvas2D();
    const bathyCanvas = {
      width: 1600,
      height: 1000,
      getContext: (kind: string) => (kind === '2d' ? bathyCtx : null),
    } as unknown as HTMLCanvasElement;
    renderer.render(bathyCanvas, scene, getThemeTokens('modern-atlas'), {
      viewport: { tx: 0, ty: 0, scale: 1, viewportWidth: 1600, viewportHeight: 1000 },
      activeZLayerKind: 'bathymetry',
      drawScreenDecorations: false,
    });
    expect(bathyCtx.fill.mock.calls.length).toBeGreaterThan(0);

    const subCtx = createSpyCanvas2D();
    const subCanvas = {
      width: 1600,
      height: 1000,
      getContext: (kind: string) => (kind === '2d' ? subCtx : null),
    } as unknown as HTMLCanvasElement;
    renderer.render(subCanvas, scene, TRACING_OVERLAY_THEME, {
      viewport: { tx: 0, ty: 0, scale: 1, viewportWidth: 1600, viewportHeight: 1000 },
      activeZLayerKind: 'subterranean',
      onionSkin: { enabled: true, opacity: 0.3 },
      drawScreenDecorations: false,
    });
    expect(subCtx.stroke.mock.calls.length).toBeGreaterThan(0);

    const anchorCtx = createSpyCanvas2D();
    drawBoundaryAnchors(
      anchorCtx as unknown as CanvasRenderingContext2D,
      [
        {
          id: 'ba_east',
          edge: 'east',
          edgeOffset: 0.5,
          position: [1600, 500],
          angleRad: 0,
          kind: 'road',
          label: '→ 东门大道 · 往东关驿',
        },
      ],
      1600,
      1000,
      TRACING_OVERLAY_THEME,
      1,
    );
    expect(anchorCtx.fillText).toHaveBeenCalled();

    renderer.dispose();
  });
});
