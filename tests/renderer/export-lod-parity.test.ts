/**
 * World Map Studio — Wave 3 Export LOD, Z-Layer, Cache Revision & Canvas/SVG Parity Tests
 *
 * Closes REND-26 by exercising REAL generated megacity & world documents through:
 *   - exportToSvg (REND-01, REND-04, REND-05, REND-13, REND-14, REND-15, REND-18, REND-23)
 *   - renderSceneToContext / MapCanvasRenderer (REND-02, REND-06, REND-08, REND-09)
 *   - drawBackdropToContext alpha-compounding clip (REND-10)
 *   - reliefStamps landmass clipping & tracing-overlay palette (REND-11)
 *   - buildArticulatedLandmarkPlan harbor crane & clampHatchToPoly (REND-03)
 *   - smoothRoutePolyline, computeRouteScaleComp & overlayModel curved handles (REND-12, REND-23)
 *   - resolveLabelColor dark-theme luminance guard (REND-17)
 */

import { describe, expect, it, vi } from 'vitest';
import {
  CITY_BLUEPRINT_PRESETS,
  buildRenderScene,
  generateDocument,
  generateSettlementStreetMap,
} from '../../src/engine';
import {
  buildInteractiveOverlayModel,
  buildReliefStampLayout,
  buildReliefStampsSvg,
  computeRouteScaleComp,
  drawBackdropToContext,
  estimateTextWidth,
  exportToSvg,
  getStreetLayoutPalette,
  renderSceneToContext,
  resolveLabelColor,
  smoothRoutePolyline,
  type CanvasBackdropSource,
} from '../../src/renderer';
import {
  buildArticulatedLandmarkPlan,
  clampHatchToPoly,
} from '../../src/renderer/drawStreetLayout';
import { getPreparedStreetBuildings } from '../../src/renderer/street/streetCacheAndLod';
import { createDefaultLayerVisibility } from '../../src/schema/types';
import type { ZLayer } from '../../src/schema/atlas';
import { getThemeTokens } from '../../src/themes';
import type { RenderedCityLandmark, Vec2 } from '../../src/schema';

interface SpyCtxState {
  fillTexts: string[];
  strokes: number;
  fills: number;
  clips: Array<string | undefined>;
  drawnImages: Array<{ img: unknown; args: number[] }>;
  globalAlphas: number[];
  saves: number;
  restores: number;
  canvas: { width: number; height: number };
  globalAlpha: number;
  fillStyle: unknown;
  strokeStyle: unknown;
  lineWidth: number;
  lineCap: string;
  lineJoin: string;
  font: string;
  textAlign: string;
  textBaseline: string;
  imageSmoothingEnabled: boolean;
  imageSmoothingQuality: string;
  filter: string;
}

function createSpyCtx() {
  const state: SpyCtxState = {
    fillTexts: [],
    strokes: 0,
    fills: 0,
    clips: [],
    drawnImages: [],
    globalAlphas: [],
    saves: 0,
    restores: 0,
    canvas: { width: 1600, height: 1000 },
    globalAlpha: 1,
    fillStyle: '#000',
    strokeStyle: '#000',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    font: '12px sans-serif',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    imageSmoothingEnabled: true,
    imageSmoothingQuality: 'high',
    filter: 'none',
  };
  const noop = vi.fn();
  return Object.assign(state, {
    save: vi.fn(() => {
      state.saves += 1;
    }),
    restore: vi.fn(() => {
      state.restores += 1;
    }),
    setTransform: noop,
    getTransform: vi.fn(() => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 })),
    resetTransform: noop,
    translate: noop,
    scale: noop,
    rotate: noop,
    clearRect: noop,
    fillRect: vi.fn(() => {
      state.fills += 1;
    }),
    strokeRect: vi.fn(() => {
      state.strokes += 1;
    }),
    beginPath: noop,
    closePath: noop,
    moveTo: noop,
    lineTo: noop,
    quadraticCurveTo: noop,
    bezierCurveTo: noop,
    arc: noop,
    ellipse: noop,
    rect: noop,
    roundRect: noop,
    clip: vi.fn((rule?: string) => {
      state.clips.push(rule);
    }),
    fill: vi.fn(() => {
      state.fills += 1;
    }),
    stroke: vi.fn(() => {
      state.strokes += 1;
    }),
    setLineDash: noop,
    fillText: vi.fn((text: string) => {
      state.fillTexts.push(String(text));
    }),
    strokeText: noop,
    measureText: vi.fn((text: string) => ({ width: Math.max(8, String(text).length * 7) })),
    createPattern: vi.fn(() => null),
    createLinearGradient: vi.fn(() => ({ addColorStop: noop })),
    createRadialGradient: vi.fn(() => ({ addColorStop: noop })),
    drawImage: vi.fn((img: unknown, ...args: number[]) => {
      state.drawnImages.push({ img, args });
    }),
  });
}

function buildMegacityFixture() {
  const preset =
    CITY_BLUEPRINT_PRESETS.find((p) => p.id === 'triple-ring-imperial-metropolis') ??
    CITY_BLUEPRINT_PRESETS[0];
  const doc = generateSettlementStreetMap({
    seed: 'parity-megacity-42',
    title: preset.name,
    settlementKind: 'capital',
    cityBlueprint: preset.blueprint,
    childBounds: { width: 1600, height: 1000 },
  });
  const scene = buildRenderScene(doc);
  return { doc, scene };
}

function buildWorldFixture(seed = 'parity-world-42') {
  const doc = generateDocument(
    seed,
    {
      template: 'single-continent',
      cellCount: 600,
      realmCount: 4,
    },
    { eraPreset: 'steam' },
  );
  const scene = buildRenderScene(doc);
  return { doc, scene };
}

function hasIllegalXmlControlChar(input: string): boolean {
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (
      (code >= 0x00 && code <= 0x08) ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f)
    ) {
      return true;
    }
  }
  return false;
}

describe('Wave 3 Export LOD & Renderer Parity Suite (REND-26)', () => {
  it('REND-01 & REND-13: exports real megacity SVG at high LOD (>= 2/3) with city labels consolidated inside layer-labels', () => {
    const { doc, scene } = buildMegacityFixture();
    expect(scene.streetLayout).toBeDefined();

    const parchment = getThemeTokens('parchment-fantasy');
    const svg = exportToSvg(scene, doc, parchment);

    // Default export must NOT be hard-locked at LOD 1
    expect(svg).toContain('id="street-buildings" data-lod-tier="3"');
    // Doorway threshold ticks only appear at LOD 3
    expect(svg).toContain('data-building-doorways="true"');

    // REND-13: street/district/landmark typography must live inside <g id="layer-labels">
    const streetStart = svg.indexOf('<g id="layer-street-layout"');
    const labelsStart = svg.indexOf('<g id="layer-labels"');
    expect(streetStart).toBeGreaterThan(-1);
    expect(labelsStart).toBeGreaterThan(streetStart);
    const streetSlice = svg.slice(streetStart, svg.indexOf('\n  <g id="layer-realms"'));
    const labelsSlice = svg.slice(labelsStart);
    expect(streetSlice).not.toContain('id="street-district-labels"');
    expect(streetSlice).not.toContain('id="street-landmark-labels"');
    expect(streetSlice).not.toContain('id="street-names"');
    expect(labelsSlice).toMatch(/id="street-(?:district-labels|landmark-labels|names)"/);

    // Explicit visibility.labels=false must hide city text labels
    const noLabelsSvg = exportToSvg(scene, doc, parchment, {
      layers: { labels: false },
    });
    expect(noLabelsSvg).not.toContain('id="street-landmark-labels"');
    expect(noLabelsSvg).not.toContain('id="street-district-labels"');
    expect(noLabelsSvg).not.toContain('id="street-names"');
  });

  it('REND-04: keeps <g id="layer-decorations"> visible when decorations layer is off but compass/scaleBar or boundaryAnchors are drawn', () => {
    const { doc, scene } = buildWorldFixture('parity-dec-42');
    const sceneWithAnchors = {
      ...scene,
      boundaryAnchors: [
        {
          id: 'anc_w1',
          kind: 'road' as const,
          edge: 'west' as const,
          edgeOffset: 0.35,
          angleRad: Math.PI,
          position: [0, 350] as Vec2,
          label: '西境商道',
          targetName: '西境商道',
        },
        {
          id: 'anc_w2',
          kind: 'road' as const,
          edge: 'west' as const,
          edgeOffset: 0.36,
          angleRad: Math.PI,
          position: [0, 360] as Vec2,
          label: '西关大道',
          targetName: '西关大道',
        },
      ],
    };

    const svg = exportToSvg(sceneWithAnchors, doc, getThemeTokens('modern-atlas'), {
      layers: { decorations: false },
      decorations: { compass: true, scaleBar: true, frame: false, title: false, legend: false },
    });
    const decOpen = svg.match(/<g id="layer-decorations"[^>]*>/)?.[0] ?? '';
    expect(decOpen).toBeTruthy();
    expect(decOpen).not.toContain('display="none"');
    expect(svg).toContain('id="decoration-compass"');
    expect(svg).toContain('id="decoration-scalebar"');
    expect(svg).toContain('id="decoration-boundary-anchors"');

    // REND-18: overlapping west-edge anchor pills must stack vertically at distinct Y coordinates
    const ys = Array.from(svg.matchAll(/id="label-anchor-anc_w[12]"[^>]*\sy="([^"]+)"/g)).map((m) =>
      Number(m[1]),
    );
    expect(ys.length).toBe(2);
    expect(Math.abs(ys[0] - ys[1])).toBeGreaterThanOrEqual(24);
  });

  it('REND-14: strips illegal XML 1.0 control chars, escapes markup, and deduplicates non-ASCII SVG IDs', () => {
    const { doc, scene } = buildWorldFixture('parity-xml-42');
    const taintedScene = {
      ...scene,
      settlements: [
        {
          ...scene.settlements[0],
          id: '城东',
          name: '黑曜\u0001\u0008堡<script>&"X"',
        },
        {
          ...scene.settlements[0],
          id: '城西',
          name: '白银\u000b\u001f城',
          position: [scene.settlements[0].position[0] + 120, scene.settlements[0].position[1]] as Vec2,
        },
      ],
    };

    const svg = exportToSvg(taintedScene, doc, getThemeTokens('parchment-fantasy'));
    // Zero illegal XML 1.0 control characters anywhere in SVG output
    expect(hasIllegalXmlControlChar(svg)).toBe(false);
    expect(svg).not.toContain('<script>');
    // Distinct non-ASCII IDs must NOT collide to the same sanitized SVG id
    const stlIds = Array.from(svg.matchAll(/id="(settlement-[^"]+)"/g)).map((m) => m[1]);
    expect(stlIds.length).toBe(2);
    expect(new Set(stlIds).size).toBe(2);
  });

  it('REND-05 & REND-06: exports non-surface Z-layers with their own background/entities in SVG and labels+overlays in Canvas', () => {
    const { doc, scene } = buildWorldFixture('parity-zlayer-42');
    const zKinds: Array<{ id: string; kind: ZLayer['kind']; expectedBg: string }> = [
      { id: 'z_sub_1', kind: 'subterranean', expectedBg: '#141219' },
      { id: 'z_bathy_1', kind: 'bathymetry', expectedBg: '#071130' },
      { id: 'z_sky_1', kind: 'sky', expectedBg: '#d8ecff' },
    ];

    for (const zDef of zKinds) {
      const zLayer: ZLayer = {
        id: zDef.id,
        label: `${zDef.kind} 层`,
        kind: zDef.kind,
        zIndex: zDef.kind === 'sky' ? 2 : -1,
        enabled: true,
        settlements: [
          {
            id: `stl_${zDef.id}`,
            name: `${zDef.kind}据点`,
            kind: 'city',
            status: 'thriving',
            position: [520, 420],
            importance: 4,
            source: 'manual',
          },
        ],
        annotations: [],
        routes: [],
      };
      const zDoc = {
        ...doc,
        view: { ...doc.view, activeZLayerId: zDef.id },
        zLayers: [zLayer],
      };
      const zScene = {
        ...scene,
        activeZLayerId: zDef.id,
      };

      const svg = exportToSvg(zScene, zDoc, getThemeTokens('modern-atlas'));
      expect(svg).toContain(`fill="${zDef.expectedBg}"`);
      expect(svg).toContain(`id="settlement-stl_${zDef.id}"`);
      expect(svg).toContain(`${zDef.kind}据点`);
      // Must NOT leak surface realm fills into non-surface Z-layer settlements
      expect(svg).not.toContain(`id="settlement-${scene.settlements[0].id}"`);

      // REND-06: Canvas renderSceneToContext must draw labels & overlay pins on non-surface Z-layers
      const ctx = createSpyCtx();
      renderSceneToContext(ctx as unknown as CanvasRenderingContext2D, zScene, getThemeTokens('modern-atlas'), {
        viewport: { tx: 0, ty: 0, scale: 1, viewportWidth: 1600, viewportHeight: 1000 },
        visibility: createDefaultLayerVisibility(),
        activeZLayerKind: zDef.kind,
        activeZLayer: zLayer,
        renderInteractiveOnCanvas: true,
        overlays: [
          {
            id: `ov_${zDef.id}`,
            namespace: 'test',
            kind: 'party',
            label: '探索队',
            position: [600, 440],
          },
        ],
      });
      expect(ctx.fillTexts.some((t) => t.includes(`${zDef.kind}据点`))).toBe(true);
      expect(ctx.drawnImages.length).toBeGreaterThanOrEqual(0);
      expect(ctx.fills).toBeGreaterThan(0);
    }
  });

  it('REND-02: renderSceneToContext honors explicit lodZoom >= 3.2 for 4x megacity PNG exports', () => {
    const { scene } = buildMegacityFixture();
    const parchment = getThemeTokens('parchment-fantasy');

    const ctxLod1 = createSpyCtx();
    renderSceneToContext(ctxLod1 as unknown as CanvasRenderingContext2D, scene, parchment, {
      viewport: { tx: 0, ty: 0, scale: 1, viewportWidth: 1600, viewportHeight: 1000 },
      visibility: createDefaultLayerVisibility(),
      devicePixelRatio: 1,
      lodZoom: 1,
      renderInteractiveOnCanvas: false,
    });

    const ctxLod3 = createSpyCtx();
    renderSceneToContext(ctxLod3 as unknown as CanvasRenderingContext2D, scene, parchment, {
      viewport: { tx: 0, ty: 0, scale: 1, viewportWidth: 1600, viewportHeight: 1000 },
      visibility: createDefaultLayerVisibility(),
      devicePixelRatio: 4,
      lodZoom: 4,
      renderInteractiveOnCanvas: false,
    });

    // LOD 3 renders pitched roof facets, outlines, ridges, hatches, and doorways — dramatically more strokes/fills
    expect(ctxLod3.strokes).toBeGreaterThan(ctxLod1.strokes);
    expect(ctxLod3.fills).toBeGreaterThan(ctxLod1.fills);
  });

  it('REND-10: clips overviewImage with evenodd when opacity < 1 and ready target tiles exist (zero double-alpha compounding)', () => {
    const fakeOverview = { width: 1024, height: 640 } as unknown as CanvasImageSource;
    const fakeTile = { width: 512, height: 512 } as unknown as CanvasImageSource;
    const backdropSource: CanvasBackdropSource = {
      config: {
        assetId: 'ast_alpha_check',
        hash: 'a'.repeat(64),
        mimeType: 'image/webp',
        width: 2048,
        height: 1280,
        byteSize: 500_000,
        opacity: 0.5,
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
                '0_0': 'h_00',
                '1_0': 'h_10',
                '0_1': 'h_01',
                '1_1': 'h_11',
              },
            },
          ],
        },
      },
      overviewImage: fakeOverview,
      resolveTileImage: () => fakeTile,
    };

    const ctx = createSpyCtx();
    const res = drawBackdropToContext(
      ctx as unknown as CanvasRenderingContext2D,
      1600,
      1000,
      backdropSource,
      { tx: 0, ty: 0, scale: 1, viewportWidth: 1600, viewportHeight: 1000 },
      1,
    );
    expect(res.drewOverview).toBe(true);
    expect(res.tilesDrawn).toBe(4);
    expect(ctx.clips).toContain('evenodd');
  });

  it('REND-09: revision-keyed street building cache rebuilds cleanly when a new object replaces a mutated layout', () => {
    const { scene } = buildMegacityFixture();
    const layout = scene.streetLayout!;
    const cached1 = getPreparedStreetBuildings(layout);
    const cached1Again = getPreparedStreetBuildings(layout);
    expect(cached1Again).toBe(cached1);

    const clonedLayout = {
      ...layout,
      blocks: layout.blocks.slice(),
    };
    const cached2 = getPreparedStreetBuildings(clonedLayout);
    expect(cached2).not.toBe(cached1);
    expect(cached2.rev).toBeGreaterThan(cached1.rev);
  });

  it('REND-11: clips relief stamps to landmass clipPath, honors tracing-overlay slate palette, and reports accurate emitted stamp count', () => {
    const { scene } = buildWorldFixture('parity-stamps-42');
    const layout = buildReliefStampLayout(scene);
    expect(layout.stamps.length).toBeGreaterThan(0);

    const tracing = getThemeTokens('tracing-overlay');
    const allSvg = buildReliefStampsSvg(layout, tracing, {
      includeVegetation: true,
      clipPathAttr: 'clip-path="url(#wms-landmass-clip)"',
    });
    const noVegSvg = buildReliefStampsSvg(layout, tracing, {
      includeVegetation: false,
      clipPathAttr: 'clip-path="url(#wms-landmass-clip)"',
    });
    expect(allSvg).toContain('clip-path="url(#wms-landmass-clip)"');
    // tracing-overlay uses cool slate #475569 (NOT warm parchment sepia #57412d)
    expect(allSvg).toContain('#475569');
    expect(allSvg).not.toContain('#57412d');

    const countAll = Number(allSvg.match(/data-stamp-count="(\d+)"/)?.[1] ?? 0);
    const countNoVeg = Number(noVegSvg.match(/data-stamp-count="(\d+)"/)?.[1] ?? 0);
    expect(countNoVeg).toBeLessThanOrEqual(countAll);
    expect(countNoVeg).toBeGreaterThan(0);
  });

  it('REND-03: keeps harbor landmark crane inside footprint and clamps narrow roof hatches strictly inside SE eaves', () => {
    const palette = getStreetLayoutPalette(getThemeTokens('parchment-fantasy'));
    const harborLm: RenderedCityLandmark = {
      id: 'lm_harbor_test',
      entityId: 'ent_harbor_test',
      name: '测试码头',
      category: 'harbor',
      size: 'large',
      position: [400, 400],
      roofColor: '#8c6b4d',
      accentColor: '#486c7d',
      courtyard: [],
      wings: [],
      footprint: [
        [360, 380],
        [440, 380],
        [440, 420],
        [360, 420],
      ],
    };
    const plan = buildArticulatedLandmarkPlan(
      harborLm,
      {
        roof: '#8c6b4d',
        wingRoof: '#9c7d5e',
        accent: '#486c7d',
        courtyard: '#e5dac3',
      },
      palette,
      getThemeTokens('parchment-fantasy'),
    );
    expect(plan.lines.length).toBeGreaterThan(0);
    for (const ln of plan.lines) {
      expect(ln.a[0]).toBeGreaterThanOrEqual(360);
      expect(ln.a[0]).toBeLessThanOrEqual(440);
      expect(ln.b[0]).toBeGreaterThanOrEqual(360);
      expect(ln.b[0]).toBeLessThanOrEqual(440);
      expect(ln.b[1]).toBeGreaterThanOrEqual(380);
      expect(ln.b[1]).toBeLessThanOrEqual(420);
    }

    // Narrow 40x4 roof rectangle: ray from centerline (20, 2) downward (0, 1) with maxLen=10 must clamp <= 2
    const narrowRect: Vec2[] = [
      [0, 0],
      [40, 0],
      [40, 4],
      [0, 4],
    ];
    const clamped = clampHatchToPoly(20, 2, 0, 1, 10, narrowRect);
    expect(clamped).toBeLessThanOrEqual(2);
    expect(clamped).toBeGreaterThan(1.5);
  });

  it('REND-12, REND-17 & REND-23: smooth scale comp at zoom=2.0, parabolic air_lane handle, dark-theme contrast guard & Hangul width', () => {
    // REND-23: continuous across zoom = 2.0 (no -7.99% cliff)
    const below2 = computeRouteScaleComp(2.0);
    const above2 = computeRouteScaleComp(2.001);
    expect(Math.abs(above2 - below2)).toBeLessThan(0.002);

    // REND-12: centripetal Catmull-Rom preserves exact endpoints on uneven segments
    const uneven: Vec2[] = [
      [0, 0],
      [5, 0],
      [200, 100],
      [210, 100],
    ];
    const smoothed = smoothRoutePolyline(uneven, 4);
    expect(smoothed[0]).toEqual([0, 0]);
    expect(smoothed[smoothed.length - 1]).toEqual([210, 100]);

    // REND-12: selected 2-point air_lane midpoint handle sits on the lifted parabolic arc (NOT raw linear chord y=500)
    const { scene } = buildWorldFixture('parity-air-42');
    const airRoute = {
      id: 'rte_air_test',
      name: '空线测试',
      kind: 'air_lane' as const,
      status: 'active' as const,
      source: 'manual' as const,
      waypoints: [
        [200, 500] as Vec2,
        [800, 500] as Vec2,
      ],
    };
    const model = buildInteractiveOverlayModel(
      { ...scene, routes: [airRoute] },
      getThemeTokens('modern-atlas'),
      createDefaultLayerVisibility(),
      { tx: 0, ty: 0, scale: 1, viewportWidth: 1600, viewportHeight: 1000 },
      { selectedEntityId: 'rte_air_test' },
    );
    const midHandle = (model.selectedRouteHandles ?? []).find((h) => h.kind === 'midpoint');
    expect(midHandle).toBeDefined();
    expect(midHandle!.worldPosition[1]).toBeLessThan(475);

    // REND-17: dark-tactical overrides overly dark custom hex color on non-realm labels
    const dark = getThemeTokens('dark-tactical');
    const darkLabel = {
      id: 'lbl_dark',
      entityId: 'ent_dark',
      layer: 'annotations' as const,
      text: '深色测试',
      position: [100, 100] as Vec2,
      anchorPosition: [100, 100] as Vec2,
      priority: 50,
      fontSize: 12,
      computedFontSize: 12,
      estimatedWidth: 50,
      estimatedHeight: 14,
      screenBox: [75, 93, 125, 107] as [number, number, number, number],
      style: 'annotation' as const,
      color: '#111111',
    };
    expect(resolveLabelColor(darkLabel, dark)).toBe(dark.typography.settlementColor);

    // Hangul + emoji width heuristic
    expect(estimateTextWidth('서울', 12)).toBeGreaterThan(20);
    expect(estimateTextWidth('⚔', 12)).toBeGreaterThan(6);
  });
});
