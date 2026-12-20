import { describe, expect, it } from 'vitest';
import {
  ALL_BIOME_IDS,
  ALL_THEME_IDS,
  createDefaultLayerVisibility,
  createEmptyDocument,
  type MapDocumentV1,
  type MeshData,
  type RenderScene,
  type RenderedLabel,
  type TransientOverlayPin,
  type Vec2,
  type ViewportTransform,
} from '../../src/schema';
import {
  DEFAULT_THEME_ID,
  THEMES,
  THEME_LIST,
  getThemeTokens,
} from '../../src/themes';
import {
  MAX_INTERACTIVE_OVERLAY_NODES,
  SVG_LAYER_IDS,
  ZOOM_LOD_LABELS_ZH,
  ZOOM_LOD_THRESHOLDS,
  buildInteractiveOverlayModel,
  clampExportDimensions,
  computeScaleBarMetrics,
  drawScaleBar,
  escapeXml,
  estimateTextWidth,
  exportToPng,
  exportToSvg,
  fitSceneToViewport,
  focusBoundsInViewport,
  getVisibleWorldBounds,
  getZoomLodTier,
  layoutVisibleLabels,
  offsetPolyline,
  resolveLabelColor,
  sampleRouteAlongArc,
  screenToWorld,
  selectMajorRiverLabels,
  smoothRoutePolyline,
  viewportStateToTransform,
  viewportTransformToState,
  worldToScreen,
  zoomAtPoint,
} from '../../src/renderer';
import { buildRenderScene, generateDocument } from '../../src/engine';

const VALID_COLOR_REGEX =
  /^(?:#[0-9a-fA-F]{3,8}|rgba?\(\s*[\d.,\s%]+\)|hsla?\(\s*[\d.,\s%deg]+\))$/;

function assertValidCssColor(value: string, fieldName: string): void {
  expect(value, `Expected valid CSS color for ${fieldName}: ${value}`).toMatch(
    VALID_COLOR_REGEX,
  );
}

/**
 * Lightweight strict XML well-formedness checker for Node tests (zero DOM needed).
 * Verifies balanced opening/closing tags, properly closed self-closing elements,
 * and absence of unescaped `<` inside text or attribute values.
 */
function assertWellFormedXml(xml: string): void {
  expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
  const body = xml.replace(/^<\?xml[^?]*\?>\s*/, '');
  const stack: string[] = [];
  const tokenRegex = /<(\/?)([a-zA-Z_][\w:-]*)([^>]*?)(\/?)>/g;

  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenRegex.exec(body)) !== null) {
    const textChunk = body.slice(lastIndex, match.index);
    expect(textChunk.includes('<')).toBe(false);
    expect(textChunk.includes('>')).toBe(false);
    lastIndex = tokenRegex.lastIndex;

    const isClose = match[1] === '/';
    const tagName = match[2];
    const attrs = match[3];
    const isSelfClose = match[4] === '/';

    // Verify attributes don't contain unescaped `<`
    expect(attrs.includes('<')).toBe(false);

    if (isClose) {
      const top = stack.pop();
      expect(top, `Mismatched closing tag </${tagName}>`).toBe(tagName);
    } else if (!isSelfClose) {
      stack.push(tagName);
    }
  }

  expect(stack, `Unclosed XML tags: ${stack.join(', ')}`).toEqual([]);
  expect(body.slice(lastIndex).trim()).toBe('');
}

function createFixtureDocAndScene(): { doc: MapDocumentV1; scene: RenderScene } {
  const doc = createEmptyDocument({
    id: 'map_renderer_test',
    title: '帝国铁道与群岛 <Test & "Quotes">',
    seed: 'renderer-seed-42',
    themeId: 'parchment-fantasy',
    timestamp: '2026-01-01T00:00:00Z',
  });

  const mesh: MeshData = {
    width: 1600,
    height: 1000,
    cellCount: 4,
    seed: 'renderer-seed-42',
    points: new Float64Array([400, 400, 800, 400, 800, 700, 400, 700]),
    cellCenters: [
      [400, 400],
      [800, 400],
      [800, 700],
      [400, 700],
    ],
    cellPolygons: [
      [
        [260, 260],
        [600, 260],
        [600, 560],
        [260, 560],
      ],
      [
        [600, 260],
        [1080, 260],
        [1080, 560],
        [600, 560],
      ],
      [
        [600, 560],
        [1080, 560],
        [1080, 820],
        [600, 820],
      ],
      [
        [260, 560],
        [600, 560],
        [600, 820],
        [260, 820],
      ],
    ],
    cellNeighbors: [[1, 3], [0, 2], [1, 3], [0, 2]],
    cellIsBoundary: new Uint8Array([0, 0, 0, 0]),
    findCell: () => 0,
  };

  const landmassPoly: Vec2[] = [
    [240, 240],
    [1100, 240],
    [1120, 830],
    [250, 820],
  ];

  const scene: RenderScene = {
    width: 1600,
    height: 1000,
    seed: 'renderer-seed-42',
    seaLevel: 0.45,
    revision: 3,
    mesh,
    cells: [
      {
        cellId: 0,
        polygon: mesh.cellPolygons[0],
        center: [400, 400],
        elevation: 0.72,
        moisture: 0.65,
        temperature: 0.45,
        isLand: true,
        isLake: false,
        biome: 'temperate_forest',
        realmId: 'rlm_empire',
      },
      {
        cellId: 1,
        polygon: mesh.cellPolygons[1],
        center: [800, 400],
        elevation: 0.85,
        moisture: 0.4,
        temperature: 0.35,
        isLand: true,
        isLake: false,
        biome: 'mountain',
        realmId: 'rlm_empire',
      },
      {
        cellId: 2,
        polygon: mesh.cellPolygons[2],
        center: [800, 700],
        elevation: 0.56,
        moisture: 0.25,
        temperature: 0.75,
        isLand: true,
        isLake: false,
        biome: 'desert',
        realmId: 'rlm_republic',
      },
      {
        cellId: 3,
        polygon: mesh.cellPolygons[3],
        center: [400, 700],
        elevation: 0.52,
        moisture: 0.7,
        temperature: 0.55,
        isLand: true,
        isLake: false,
        biome: 'grassland',
        realmId: 'rlm_republic',
      },
    ],
    landmasses: [
      {
        id: 'lm_main',
        points: landmassPoly,
        isLake: false,
        isIsland: false,
        area: 480000,
        bbox: [240, 240, 1120, 830],
      },
    ],
    lakes: [
      {
        id: 'lk_mirror',
        points: [
          [520, 470],
          [575, 465],
          [580, 510],
          [525, 515],
        ],
        isLake: true,
        isIsland: false,
        area: 2400,
        bbox: [520, 465, 580, 515],
      },
    ],
    shallowWaterPolygons: [
      [
        [200, 200],
        [1160, 200],
        [1180, 870],
        [200, 860],
      ],
    ],
    rivers: [
      {
        id: 'riv_silver',
        name: '银带河',
        points: [
          [780, 320],
          [680, 420],
          [550, 490],
          [420, 650],
          [245, 760],
        ],
        widths: [1.0, 1.8, 2.5, 3.2, 4.1],
        flow: 42,
      },
    ],
    featureSymbols: [
      { id: 'sym_mt1', kind: 'mountain', position: [820, 350], scale: 1.2, cellId: 1, variant: 0 },
      { id: 'sym_vol', kind: 'volcano', position: [920, 380], scale: 1.1, cellId: 1, variant: 1 },
      { id: 'sym_pine', kind: 'pine_tree', position: [380, 360], scale: 1.0, cellId: 0, variant: 0 },
      { id: 'sym_dec', kind: 'deciduous_tree', position: [440, 410], scale: 1.0, cellId: 0, variant: 1 },
      { id: 'sym_dune', kind: 'dune', position: [850, 690], scale: 1.0, cellId: 2, variant: 0 },
      { id: 'sym_marsh', kind: 'marsh', position: [360, 680], scale: 1.0, cellId: 3, variant: 0 },
    ],
    realms: [
      {
        id: 'rlm_empire',
        name: '苍铁帝国 <North & Co>',
        type: 'empire',
        color: '#a84b3e',
        borderColor: '#7a2f24',
        capitalId: 'stl_capital',
        labelAnchor: [620, 360],
        polygons: [
          [
            [
              [260, 260],
              [1080, 260],
              [1080, 560],
              [260, 560],
            ],
          ],
        ],
        borderSegments: [
          [
            [260, 560],
            [1080, 560],
          ],
        ],
        area: 240000,
        cellIds: [0, 1],
      },
    ],
    regions: [
      {
        id: 'reg_spine',
        name: '霜脊山脉',
        kind: 'mountain_range',
        labelAnchor: [860, 340],
        geometry: {
          type: 'LineString',
          coordinates: [
            [740, 320],
            [960, 390],
          ],
        },
        source: 'generated',
      },
    ],
    settlements: [
      {
        id: 'stl_capital',
        name: '铁冠王都',
        kind: 'capital',
        status: 'thriving',
        position: [430, 420],
        realmId: 'rlm_empire',
        importance: 5,
        source: 'generated',
      },
      {
        id: 'stl_port',
        name: '断锚港 & 贸易区',
        kind: 'port',
        status: 'damaged',
        position: [1040, 510],
        realmId: 'rlm_empire',
        importance: 4,
        source: 'edited',
      },
      {
        id: 'stl_station',
        name: '蒸汽枢纽站',
        kind: 'town',
        status: 'building',
        position: [720, 470],
        realmId: 'rlm_empire',
        importance: 3,
        source: 'manual',
      },
      {
        id: 'stl_ruin',
        name: '灰烬旧堡',
        kind: 'fortress',
        status: 'ruined',
        position: [640, 710],
        realmId: null,
        importance: 2,
        source: 'edited',
      },
    ],
    routes: [
      {
        id: 'rte_rail_main',
        name: '帝国大干线铁路',
        kind: 'railway',
        status: 'active',
        fromId: 'stl_capital',
        toId: 'stl_port',
        waypoints: [
          [430, 420],
          [580, 445],
          [720, 470],
          [890, 495],
          [1040, 510],
        ],
        source: 'manual',
      },
      {
        id: 'rte_rail_broken',
        name: '南线战时中断铁路',
        kind: 'railway',
        status: 'disrupted',
        fromId: 'stl_station',
        toId: 'stl_ruin',
        waypoints: [
          [720, 470],
          [690, 590],
          [640, 710],
        ],
        source: 'manual',
      },
      {
        id: 'rte_road_build',
        name: '边境新修公路',
        kind: 'road',
        status: 'building',
        waypoints: [
          [430, 420],
          [480, 560],
          [640, 710],
        ],
        source: 'manual',
      },
      {
        id: 'rte_sea',
        name: '东海航线',
        kind: 'sea_lane',
        status: 'active',
        waypoints: [
          [1040, 510],
          [1240, 560],
          [1380, 680],
        ],
        source: 'generated',
      },
    ],
    annotations: [
      {
        id: 'ann_warn',
        kind: 'pin',
        text: '<script>alert("xss")</script> 危险区',
        position: [760, 620],
        style: { icon: 'warning', color: '#dc2626' },
      },
      {
        id: 'ann_battle',
        kind: 'note',
        text: '铁桥会战旧址',
        position: [650, 560],
        style: { badge: 'battle' },
      },
    ],
    labels: [
      {
        id: 'lbl_realm_1',
        entityId: 'rlm_empire',
        layer: 'realms',
        text: '苍铁帝国 <North & Co>',
        position: [620, 360],
        priority: 10,
        fontSize: 20,
        style: 'realm',
        uppercase: true,
      },
      {
        id: 'lbl_stl_cap',
        entityId: 'stl_capital',
        layer: 'settlements',
        text: '铁冠王都',
        position: [430, 420],
        priority: 8,
        fontSize: 14,
        style: 'capital',
      },
      {
        id: 'lbl_stl_port',
        entityId: 'stl_port',
        layer: 'settlements',
        text: '断锚港 & 贸易区',
        position: [1040, 510],
        priority: 6,
        fontSize: 13,
        style: 'city',
      },
      {
        id: 'lbl_ann_warn',
        entityId: 'ann_warn',
        layer: 'annotations',
        text: '<script>alert("xss")</script> 危险区',
        position: [760, 620],
        priority: 5,
        fontSize: 12,
        style: 'annotation',
      },
    ],
  };

  return { doc, scene };
}

describe('Themes Registry & Token Completeness', () => {
  it('exposes all 4 built-in themes (including tracing-overlay) and safely resolves fallback', () => {
    expect(THEME_LIST).toHaveLength(4);
    expect(THEME_LIST.map((t) => t.id)).toContain('tracing-overlay');
    expect(Object.keys(THEMES).sort()).toEqual([...ALL_THEME_IDS].sort());
    expect(getThemeTokens()).toBe(THEMES[DEFAULT_THEME_ID]);
    expect(getThemeTokens('unknown-theme')).toBe(THEMES['parchment-fantasy']);

    for (const id of ALL_THEME_IDS) {
      const t = getThemeTokens(id);
      expect(t.id).toBe(id);
      expect(t.name.length).toBeGreaterThan(0);
      expect(t.description.length).toBeGreaterThan(0);
    }
  });

  it('validates all CSS colors, biome coverage, and offline font stacks across all 4 themes', () => {
    for (const theme of THEME_LIST) {
      assertValidCssColor(theme.ocean.deep, `${theme.id}.ocean.deep`);
      assertValidCssColor(theme.ocean.mid, `${theme.id}.ocean.mid`);
      assertValidCssColor(theme.ocean.shallow, `${theme.id}.ocean.shallow`);
      assertValidCssColor(theme.ocean.coastRipple, `${theme.id}.ocean.coastRipple`);
      assertValidCssColor(theme.ocean.gridLine, `${theme.id}.ocean.gridLine`);

      assertValidCssColor(theme.land.base, `${theme.id}.land.base`);
      assertValidCssColor(theme.land.coastlineStroke, `${theme.id}.land.coastlineStroke`);
      assertValidCssColor(theme.land.contourLine, `${theme.id}.land.contourLine`);

      // All 13 canonical BiomeIds must have valid colors
      for (const biome of ALL_BIOME_IDS) {
        assertValidCssColor(theme.biomes[biome], `${theme.id}.biomes.${biome}`);
      }

      assertValidCssColor(theme.water.riverStroke, `${theme.id}.water.riverStroke`);
      assertValidCssColor(theme.water.lakeFill, `${theme.id}.water.lakeFill`);
      assertValidCssColor(theme.water.lakeStroke, `${theme.id}.water.lakeStroke`);

      expect(theme.realms.palette.length).toBeGreaterThanOrEqual(6);
      theme.realms.palette.forEach((c, idx) =>
        assertValidCssColor(c, `${theme.id}.realms.palette[${idx}]`),
      );

      assertValidCssColor(theme.routes.roadColor, `${theme.id}.routes.roadColor`);
      assertValidCssColor(theme.routes.railwayColor, `${theme.id}.routes.railwayColor`);
      assertValidCssColor(theme.routes.railwayTieColor, `${theme.id}.routes.railwayTieColor`);
      assertValidCssColor(theme.routes.seaLaneColor, `${theme.id}.routes.seaLaneColor`);
      assertValidCssColor(theme.routes.buildingColor, `${theme.id}.routes.buildingColor`);
      assertValidCssColor(theme.routes.disruptedColor, `${theme.id}.routes.disruptedColor`);

      assertValidCssColor(theme.settlements.capitalFill, `${theme.id}.settlements.capitalFill`);
      assertValidCssColor(theme.settlements.damagedColor, `${theme.id}.settlements.damagedColor`);
      assertValidCssColor(theme.settlements.ruinedColor, `${theme.id}.settlements.ruinedColor`);
      assertValidCssColor(theme.settlements.buildingColor, `${theme.id}.settlements.buildingColor`);

      assertValidCssColor(theme.overlays.selectionRing, `${theme.id}.overlays.selectionRing`);
      assertValidCssColor(theme.overlays.partyColor, `${theme.id}.overlays.partyColor`);
      assertValidCssColor(theme.overlays.armyColor, `${theme.id}.overlays.armyColor`);
      assertValidCssColor(theme.overlays.questColor, `${theme.id}.overlays.questColor`);
      assertValidCssColor(theme.overlays.alertColor, `${theme.id}.overlays.alertColor`);

      assertValidCssColor(theme.ui.surface, `${theme.id}.ui.surface`);
      assertValidCssColor(theme.ui.textPrimary, `${theme.id}.ui.textPrimary`);
      assertValidCssColor(theme.ui.accent, `${theme.id}.ui.accent`);

      // Offline font stacks must never point to external CDN URLs
      const fonts = [
        theme.typography.serifFamily,
        theme.typography.sansFamily,
        theme.typography.monoFamily,
      ];
      for (const f of fonts) {
        expect(f.length).toBeGreaterThan(4);
        expect(f).not.toMatch(/https?:\/\//i);
        expect(f).not.toMatch(/fonts\.googleapis/i);
      }
    }
  });
});

describe('Viewport Math & Scale Bar Precision', () => {
  it('round-trips worldToScreen <-> screenToWorld within <1e-6 across arbitrary scales and offsets', () => {
    const viewports: ViewportTransform[] = [
      { tx: 0, ty: 0, scale: 1, viewportWidth: 1280, viewportHeight: 720 },
      { tx: -342.75, ty: 198.125, scale: 0.25, viewportWidth: 390, viewportHeight: 844 },
      { tx: 412.333, ty: -619.88, scale: 2.375, viewportWidth: 1440, viewportHeight: 900 },
      { tx: -1200.5, ty: -850.25, scale: 7.9, viewportWidth: 1920, viewportHeight: 1080 },
    ];
    const points: Vec2[] = [
      [0, 0],
      [800, 500],
      [1599.75, 999.125],
      [123.456789, 876.54321],
    ];

    for (const vp of viewports) {
      for (const pt of points) {
        const screen = worldToScreen(pt, vp);
        const restored = screenToWorld(screen, vp);
        expect(Math.abs(restored[0] - pt[0])).toBeLessThan(1e-6);
        expect(Math.abs(restored[1] - pt[1])).toBeLessThan(1e-6);

        const screenAgain = worldToScreen(restored, vp);
        expect(Math.abs(screenAgain[0] - screen[0])).toBeLessThan(1e-6);
        expect(Math.abs(screenAgain[1] - screen[1])).toBeLessThan(1e-6);
      }
    }
  });

  it('keeps the world point under cursor fixed during zoomAtPoint and respects min/max scale', () => {
    const initial = fitSceneToViewport(1600, 1000, 1440, 900, 32);
    const cursor: Vec2 = [512, 333];
    const worldBefore = screenToWorld(cursor, initial);

    const zoomedIn = zoomAtPoint(initial, cursor, 2.25, 0.25, 6);
    const worldAfter = screenToWorld(cursor, zoomedIn);

    expect(Math.abs(worldAfter[0] - worldBefore[0])).toBeLessThan(1e-6);
    expect(Math.abs(worldAfter[1] - worldBefore[1])).toBeLessThan(1e-6);

    const clampedMax = zoomAtPoint(initial, cursor, 100, 0.3, 5);
    expect(clampedMax.scale).toBe(5);

    const clampedMin = zoomAtPoint(initial, cursor, 0.001, 0.3, 5);
    expect(clampedMin.scale).toBe(0.3);
  });

  it('computes accurate visible world bounds, focusBoundsInViewport, and ViewportState round-trip', () => {
    const focused = focusBoundsInViewport([400, 200, 800, 500], 1200, 800, 3.0, 40);
    const centerScreen = worldToScreen([600, 350], focused);
    expect(Math.abs(centerScreen[0] - 600)).toBeLessThan(1e-6);
    expect(Math.abs(centerScreen[1] - 400)).toBeLessThan(1e-6);
    expect(focused.scale).toBeLessThanOrEqual(3.0);

    const bounds = getVisibleWorldBounds(focused);
    expect(bounds[0]).toBeLessThanOrEqual(400);
    expect(bounds[1]).toBeLessThanOrEqual(200);
    expect(bounds[2]).toBeGreaterThanOrEqual(800);
    expect(bounds[3]).toBeGreaterThanOrEqual(500);

    const state = viewportTransformToState(focused);
    const rebuilt = viewportStateToTransform(state, 1200, 800);
    expect(Math.abs(rebuilt.tx - focused.tx)).toBeLessThan(1e-6);
    expect(Math.abs(rebuilt.ty - focused.ty)).toBeLessThan(1e-6);
    expect(Math.abs(rebuilt.scale - focused.scale)).toBeLessThan(1e-6);

    const scaleBar = computeScaleBarMetrics(1, 2.5, 'km', 140);
    expect(scaleBar.distance).toBeGreaterThan(0);
    expect(scaleBar.pixelWidth).toBeLessThanOrEqual(141);
    expect(scaleBar.label).toContain('km');

    // Verify drawScaleBar omits the midpoint label when bar width is tight (e.g. 75% zoom -> 75px)
    const drawnTexts: string[] = [];
    const mockCtx = {
      save() {},
      restore() {},
      beginPath() {},
      rect() {},
      fill() {},
      stroke() {},
      fillRect() {},
      strokeRect() {},
      strokeText() {},
      fillText(text: string) {
        drawnTexts.push(text);
      },
      measureText(text: string) {
        return { width: text.length * 6.5 };
      },
    } as unknown as CanvasRenderingContext2D;

    const tightMetrics = computeScaleBarMetrics(0.75, 2.5, 'km', 148);
    drawScaleBar(mockCtx, 80, 400, tightMetrics, getThemeTokens('dark-tactical'));
    expect(drawnTexts).toEqual(['0', tightMetrics.label]);

    // Wide bar (>120px with ample gaps) keeps all 3 ticks cleanly separated
    drawnTexts.length = 0;
    const wideMetrics = computeScaleBarMetrics(1.4, 2.5, 'km', 148);
    drawScaleBar(mockCtx, 80, 400, wideMetrics, getThemeTokens('parchment-fantasy'));
    expect(drawnTexts).toHaveLength(3);
    expect(drawnTexts[0]).toBe('0');
    expect(drawnTexts[2]).toBe(wideMetrics.label);
  });
});

describe('Label Collision Avoidance & Route Geometry', () => {
  it('keeps highest priority label when two labels collide and reveals lower-priority towns when zoomed in', () => {
    const overlapping: RenderedLabel[] = [
      {
        id: 'lbl_low',
        entityId: 'stl_low',
        layer: 'settlements',
        text: '小村庄',
        position: [500, 500],
        priority: 2,
        fontSize: 11,
        style: 'town',
      },
      {
        id: 'lbl_high',
        entityId: 'stl_high',
        layer: 'settlements',
        text: '铁冠王都',
        position: [504, 502],
        priority: 9,
        fontSize: 15,
        style: 'capital',
      },
      {
        id: 'lbl_far_town',
        entityId: 'stl_far',
        layer: 'settlements',
        text: '远岸小镇',
        position: [900, 700],
        priority: 1,
        fontSize: 11,
        style: 'town',
      },
    ];

    const atNormal = layoutVisibleLabels(overlapping, 1.0, 50);
    const idsAtNormal = atNormal.map((l) => l.id);
    expect(idsAtNormal).toContain('lbl_high');
    expect(idsAtNormal).not.toContain('lbl_low');
    expect(idsAtNormal).toContain('lbl_far_town');

    // Zoomed far out: low-priority town is hidden until zoomed in
    const zoomedOut = layoutVisibleLabels(overlapping, 0.35, 50);
    expect(zoomedOut.map((l) => l.id)).toContain('lbl_high');
    expect(zoomedOut.map((l) => l.id)).not.toContain('lbl_far_town');

    // CJK width estimate should exceed narrow Latin width of same character count
    expect(estimateTextWidth('铁冠王都', 14)).toBeGreaterThan(
      estimateTextWidth('iiii', 14),
    );

    // Dark themes override darkened light-mode realm label fills with luminous theme.typography.realmColor
    const darkTheme = getThemeTokens('dark-tactical');
    const lightTheme = getThemeTokens('parchment-fantasy');
    const [realmPositioned] = layoutVisibleLabels(
      [
        {
          id: 'lbl_dark_realm',
          entityId: 'rlm_1',
          layer: 'realms',
          text: '幽谷共和国',
          position: [500, 400],
          priority: 10,
          fontSize: 20,
          style: 'realm',
          color: '#4e221b',
        },
      ],
      1.0,
      10,
    );
    expect(realmPositioned).toBeDefined();
    expect(resolveLabelColor(realmPositioned, darkTheme)).toBe(darkTheme.typography.realmColor);
    expect(resolveLabelColor(realmPositioned, lightTheme)).toBe('#4e221b');
  });

  it('smooths routes, preserves endpoints, offsets parallel rails, and samples sleepers evenly', () => {
    const pts: Vec2[] = [
      [100, 100],
      [250, 160],
      [400, 120],
    ];
    const smoothed = smoothRoutePolyline(pts, 4);
    expect(smoothed[0]).toEqual([100, 100]);
    expect(smoothed[smoothed.length - 1]).toEqual([400, 120]);
    expect(smoothed.length).toBeGreaterThan(pts.length);

    const samples = sampleRouteAlongArc(smoothed, 20, 10);
    expect(samples.length).toBeGreaterThan(10);
    for (let i = 1; i < samples.length; i += 1) {
      expect(Math.abs(samples[i].distance - samples[i - 1].distance - 20)).toBeLessThan(1e-6);
    }

    const left = offsetPolyline(
      [
        [0, 0],
        [100, 0],
      ],
      4,
    );
    const right = offsetPolyline(
      [
        [0, 0],
        [100, 0],
      ],
      -4,
    );
    expect(Math.abs(left[0][1] - right[0][1])).toBeCloseTo(8, 6);
  });
});

describe('Interactive SVG Overlay Model', () => {
  it('enforces <300 node cap and projects settlements, statuses, annotations, and dynamic overlay pins without drift', () => {
    const { scene } = createFixtureDocAndScene();
    const theme = getThemeTokens('dark-tactical');
    const viewport = fitSceneToViewport(1600, 1000, 1440, 900, 20);

    // Stress scene with 400 extra settlements and 400 labels
    const stressScene: RenderScene = {
      ...scene,
      settlements: [
        ...scene.settlements,
        ...Array.from({ length: 400 }, (_, i) => ({
          id: `stl_extra_${i}`,
          name: `城镇_${i}`,
          kind: 'town' as const,
          status: 'thriving' as const,
          position: [260 + (i % 25) * 32, 260 + Math.floor(i / 25) * 30] as Vec2,
          importance: 1,
          source: 'generated' as const,
        })),
      ],
      labels: [
        ...scene.labels,
        ...Array.from({ length: 400 }, (_, i) => ({
          id: `lbl_extra_${i}`,
          entityId: `stl_extra_${i}`,
          layer: 'settlements' as const,
          text: `城镇_${i}`,
          position: [260 + (i % 25) * 32, 260 + Math.floor(i / 25) * 30] as Vec2,
          priority: 1,
          fontSize: 11,
          style: 'town' as const,
        })),
      ],
    };

    const overlays: TransientOverlayPin[] = [
      {
        id: 'pin_party_1',
        namespace: 'example.rpg',
        kind: 'party',
        label: '调查小队',
        position: [610, 460],
        path: [
          [430, 420],
          [610, 460],
        ],
        pulse: true,
      },
      {
        id: 'pin_army_1',
        namespace: 'example.rpg',
        kind: 'army',
        label: '北境军团',
        position: [720, 520],
        heading: 45,
      },
    ];

    const model = buildInteractiveOverlayModel(
      stressScene,
      theme,
      createDefaultLayerVisibility(),
      viewport,
      {
        selectedEntityId: 'stl_capital',
        highlightedEntityIds: ['stl_port', 'rlm_empire'],
        overlays,
      },
    );

    expect(model.nodeCount).toBeLessThan(300);
    expect(model.nodeCount).toBeLessThanOrEqual(MAX_INTERACTIVE_OVERLAY_NODES);

    // Zero drift check against worldToScreen
    const capitalNode = model.settlements.find((s) => s.entityId === 'stl_capital');
    expect(capitalNode).toBeDefined();
    const expectedScreen = worldToScreen([430, 420], viewport);
    expect(Math.abs(capitalNode!.screenPosition[0] - expectedScreen[0])).toBeLessThan(1e-9);
    expect(Math.abs(capitalNode!.screenPosition[1] - expectedScreen[1])).toBeLessThan(1e-9);
    expect(capitalNode!.selected).toBe(true);

    // Living World status badges
    const portNode = model.settlements.find((s) => s.entityId === 'stl_port');
    const stationNode = model.settlements.find((s) => s.entityId === 'stl_station');
    const ruinNode = model.settlements.find((s) => s.entityId === 'stl_ruin');
    expect(portNode?.statusBadge).toBe('damaged');
    expect(stationNode?.statusBadge).toBe('building');
    expect(ruinNode?.statusBadge).toBe('ruined');

    // Annotations & dynamic overlays
    expect(model.annotations.some((a) => a.badgeKind === 'warning')).toBe(true);
    expect(model.annotations.some((a) => a.badgeKind === 'battle')).toBe(true);
    expect(model.overlays).toHaveLength(2);
    expect(model.overlays[0].screenPath).toHaveLength(2);
    expect(model.highlights.length).toBeGreaterThanOrEqual(2);
  });
});

describe('100% Headless True-Vector 10-Layer SVG Exporter', () => {
  it('outputs valid XML with all 10 semantic layers, railways, escaped text, and zero <image>/<script>/on*', () => {
    const { doc, scene } = createFixtureDocAndScene();
    const overlays: TransientOverlayPin[] = [
      {
        id: 'pin_party',
        namespace: 'example.story',
        kind: 'party',
        label: '远征队 <A&B>',
        position: [520, 450],
      },
    ];

    for (const themeId of ALL_THEME_IDS) {
      const theme = getThemeTokens(themeId);
      const svg = exportToSvg(
        scene,
        doc,
        theme,
        {
          precision: 2,
          includeOverlays: true,
          decorations: { title: true, compass: true, scaleBar: true, frame: true },
        },
        overlays,
      );

      // 1. Strict XML well-formedness
      assertWellFormedXml(svg);

      // 2. All 10 canonical semantic <g id="layer-..."> groups present
      for (const layerId of SVG_LAYER_IDS) {
        expect(svg, `Missing ${layerId} in theme ${themeId}`).toContain(
          `id="${layerId}"`,
        );
      }

      // 3. layer-labels is the topmost (last) layer and all <text> elements live inside it
      const labelsIdx = svg.indexOf('<g id="layer-labels"');
      const decorationsIdx = svg.indexOf('<g id="layer-decorations"');
      expect(labelsIdx).toBeGreaterThan(decorationsIdx);
      const beforeLabels = svg.slice(0, labelsIdx);
      expect(beforeLabels).not.toMatch(/<text[\s>]/i);

      // 4. Railway vector paths present (both active and disrupted)
      expect(svg).toContain('data-route-kind="railway"');
      expect(svg).toContain('data-route-status="active"');
      expect(svg).toContain('data-route-status="disrupted"');
      expect(svg).toContain('data-route-status="building"');

      // 5. XML escaping & XSS / raster vector hygiene
      expect(svg).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
      expect(svg).toContain('&amp;');
      expect(svg).not.toMatch(/<script\b/i);
      expect(svg).not.toMatch(/<image\b/i);
      expect(svg).not.toMatch(/\son[a-z]+\s*=/i);
      expect(svg).not.toContain('NaN');
      expect(svg).not.toContain('Infinity');
      expect(svg).not.toMatch(/https?:\/\/fonts\./i);
    }
  });

  it('respects transparent background, legend, precision=0, malicious color sanitization, and empty ocean scenes', () => {
    const { doc, scene } = createFixtureDocAndScene();
    const maliciousScene: RenderScene = {
      ...scene,
      realms: [
        {
          ...scene.realms[0],
          color: 'red" onload="alert(1)',
          borderColor: 'javascript:evil()',
        },
      ],
    };

    const svg = exportToSvg(maliciousScene, doc, getThemeTokens('modern-atlas'), {
      background: 'transparent',
      precision: 0,
      decorations: { compass: false, scaleBar: false, frame: false, legend: true },
    });

    assertWellFormedXml(svg);
    expect(svg).not.toContain('fill="url(#wms-ocean-grad)"');
    expect(svg).toContain('id="decoration-legend"');
    expect(svg).not.toMatch(/\son[a-z]+\s*=/i);
    expect(svg).not.toContain('javascript:');
    expect(escapeXml(`A & B < "C" 'D'`)).toBe('A &amp; B &lt; &quot;C&quot; &apos;D&apos;');

    // Empty all-ocean scene should still produce valid 10-layer SVG
    const oceanOnlyScene: RenderScene = {
      ...scene,
      cells: [],
      landmasses: [],
      lakes: [],
      shallowWaterPolygons: [],
      rivers: [],
      featureSymbols: [],
      realms: [],
      regions: [],
      settlements: [],
      routes: [],
      annotations: [],
      labels: [],
    };
    const oceanSvg = exportToSvg(oceanOnlyScene, doc, getThemeTokens('dark-tactical'));
    assertWellFormedXml(oceanSvg);
    for (const layerId of SVG_LAYER_IDS) {
      expect(oceanSvg).toContain(`id="${layerId}"`);
    }
  });

  it('clamps huge PNG export dimensions safely and fails gracefully in headless Node without Canvas', async () => {
    const ok2x = clampExportDimensions(1600, 1000, 2);
    expect(ok2x.width).toBe(3200);
    expect(ok2x.height).toBe(2000);
    expect(ok2x.warnings).toHaveLength(0);

    const huge = clampExportDimensions(4000, 3000, 4);
    expect(huge.width).toBeLessThanOrEqual(8192);
    expect(huge.height).toBeLessThanOrEqual(8192);
    expect(huge.width * huge.height).toBeLessThanOrEqual(33_554_432);
    expect(huge.warnings.length).toBeGreaterThan(0);

    const { doc, scene } = createFixtureDocAndScene();
    await expect(
      exportToPng(scene, doc, getThemeTokens('parchment-fantasy'), { scale: 2 }),
    ).rejects.toThrow(/Canvas 2D/i);
  });
});

describe('Phase 1 Regressions: Four-Quadrant Label Avoidance, River Labels, SVG Layer Order & 3-Tier Zoom LOD', () => {
  it('uses four-quadrant fallback on crowded/coincident labels instead of dropping them immediately', () => {
    // 1. Crowded nearby settlement labels: bottom boxes collide with capital,
    // triggering top / right / left four-quadrant fallback instead of dropping labels.
    const crowdedSettlements: RenderedLabel[] = [
      {
        id: 'lbl_crowd_a',
        entityId: 'stl_a',
        layer: 'settlements',
        text: '王都中枢',
        position: [600, 400],
        priority: 10,
        fontSize: 14,
        style: 'capital',
      },
      {
        id: 'lbl_crowd_b',
        entityId: 'stl_b',
        layer: 'settlements',
        text: '东门镇',
        position: [618, 400],
        priority: 8,
        fontSize: 12,
        style: 'city',
      },
      {
        id: 'lbl_crowd_c',
        entityId: 'stl_c',
        layer: 'settlements',
        text: '西原驿',
        position: [574, 396],
        priority: 7,
        fontSize: 12,
        style: 'city',
      },
      {
        id: 'lbl_crowd_d',
        entityId: 'stl_d',
        layer: 'settlements',
        text: '南桥堡',
        position: [634, 406],
        priority: 6,
        fontSize: 12,
        style: 'city',
      },
    ];

    const withFourQuad = layoutVisibleLabels(crowdedSettlements, 1.0, 50, {
      enableFourQuadrant: true,
    });
    const withoutFourQuad = layoutVisibleLabels(crowdedSettlements, 1.0, 50, {
      enableFourQuadrant: false,
    });

    expect(withFourQuad.length).toBeGreaterThan(withoutFourQuad.length);
    expect(withFourQuad.length).toBeGreaterThanOrEqual(3);
    expect(withFourQuad.some((l) => l.quadrant && l.quadrant !== 'bottom')).toBe(true);

    // Verify all placed labels are strictly collision-free
    for (let i = 0; i < withFourQuad.length; i += 1) {
      for (let j = i + 1; j < withFourQuad.length; j += 1) {
        const a = withFourQuad[i].screenBox;
        const b = withFourQuad[j].screenBox;
        const overlaps = !(a[2] <= b[0] || a[0] >= b[2] || a[3] <= b[1] || a[1] >= b[3]);
        expect(overlaps).toBe(false);
      }
    }

    // 2. Coincident region labels at exact same point also fall back to non-default quadrant ('bottom'/'top')
    const coincidentRegions: RenderedLabel[] = [
      {
        id: 'lbl_reg_1',
        entityId: 'reg_1',
        layer: 'regions',
        text: '苍翠高原',
        position: [700, 500],
        priority: 10,
        fontSize: 15,
        style: 'region',
      },
      {
        id: 'lbl_reg_2',
        entityId: 'reg_2',
        layer: 'regions',
        text: '霜雪脊脉',
        position: [700, 500],
        priority: 9,
        fontSize: 15,
        style: 'region',
      },
    ];
    const placedRegions = layoutVisibleLabels(coincidentRegions, 1.0, 20, {
      enableFourQuadrant: true,
    });
    expect(placedRegions).toHaveLength(2);
    expect(placedRegions[0].quadrant).toBe('center');
    expect(placedRegions[1].quadrant).not.toBe('center');
  });

  it('generates Chinese names for major rivers, selects upright river labels, and exports italic waterway names inside layer-labels', () => {
    const doc = generateDocument('worldloom-chronicle-2026', {
      template: 'single-continent',
      cellCount: 1600,
      seaLevel: 0.42,
      realmCount: 5,
      settlementDensity: 0.55,
    });
    const scene = buildRenderScene(doc);

    expect(scene.rivers.length).toBeGreaterThan(0);
    for (const river of scene.rivers) {
      expect(river.name).toBeDefined();
      expect(river.name!).toMatch(/^[\u4e00-\u9fa5]{2,}$/);
    }

    const riverLabels = selectMajorRiverLabels(scene.rivers, 6);
    expect(riverLabels.length).toBeGreaterThan(0);
    expect(riverLabels.length).toBeLessThanOrEqual(6);
    for (const rl of riverLabels) {
      expect(rl.name).toMatch(/^[\u4e00-\u9fa5]{2,}$/);
      expect(rl.angleRad).toBeGreaterThanOrEqual(-Math.PI * 0.5 - 1e-6);
      expect(rl.angleRad).toBeLessThanOrEqual(Math.PI * 0.5 + 1e-6);
    }

    const svg = exportToSvg(scene, doc, getThemeTokens('parchment-fantasy'));
    assertWellFormedXml(svg);

    const labelsIdx = svg.indexOf('<g id="layer-labels"');
    expect(labelsIdx).toBeGreaterThan(0);
    const labelsSection = svg.slice(labelsIdx);
    expect(labelsSection).toContain('data-label-style="water"');
    expect(labelsSection).toContain('font-style="italic"');
    expect(labelsSection).toContain(riverLabels[0].name);
  });

  it('orders layer-realms strictly after layer-terrain and before layer-water in SVG export with zero <image>/<script>', () => {
    const terrainOrderIdx = SVG_LAYER_IDS.indexOf('layer-terrain');
    const realmsOrderIdx = SVG_LAYER_IDS.indexOf('layer-realms');
    const waterOrderIdx = SVG_LAYER_IDS.indexOf('layer-water');
    expect(terrainOrderIdx).toBeGreaterThanOrEqual(0);
    expect(realmsOrderIdx).toBeGreaterThan(terrainOrderIdx);
    expect(waterOrderIdx).toBeGreaterThan(realmsOrderIdx);

    const { doc, scene } = createFixtureDocAndScene();
    for (const themeId of ALL_THEME_IDS) {
      const svg = exportToSvg(scene, doc, getThemeTokens(themeId));
      assertWellFormedXml(svg);

      const terrainIdx = svg.indexOf('<g id="layer-terrain"');
      const realmsIdx = svg.indexOf('<g id="layer-realms"');
      const waterIdx = svg.indexOf('<g id="layer-water"');
      expect(terrainIdx).toBeGreaterThan(0);
      expect(realmsIdx).toBeGreaterThan(terrainIdx);
      expect(waterIdx).toBeGreaterThan(realmsIdx);

      expect(svg).not.toMatch(/<image\b/i);
      expect(svg).not.toMatch(/<script\b/i);
      expect(svg).not.toMatch(/\son[a-z]+\s*=/i);
    }
  });

  it('enforces exact 3-tier Zoom LOD thresholds and filters villages/notes in buildInteractiveOverlayModel', () => {
    expect(ZOOM_LOD_THRESHOLDS).toEqual({ worldMax: 0.8, regionMax: 2.0 });
    expect(ZOOM_LOD_LABELS_ZH).toEqual({ world: '世界', region: '区域', detail: '细部' });

    expect(getZoomLodTier(0.79)).toBe('world');
    expect(getZoomLodTier(0.8)).toBe('region');
    expect(getZoomLodTier(2.0)).toBe('region');
    expect(getZoomLodTier(2.01)).toBe('detail');

    const { scene } = createFixtureDocAndScene();
    const lodScene: RenderScene = {
      ...scene,
      settlements: [
        ...scene.settlements,
        {
          id: 'stl_village_1',
          name: '溪畔小村',
          kind: 'village',
          status: 'thriving',
          position: [560, 460],
          realmId: 'rlm_empire',
          importance: 1,
          source: 'generated',
        },
        {
          id: 'stl_ruin_1',
          name: '古塔残垣',
          kind: 'ruin',
          status: 'ruined',
          position: [610, 490],
          realmId: null,
          importance: 1,
          source: 'generated',
        },
      ],
      annotations: [
        ...scene.annotations,
        {
          id: 'ann_plain_note',
          kind: 'note',
          text: '普通便签备忘',
          position: [680, 520],
        },
      ],
    };

    const theme = getThemeTokens('parchment-fantasy');
    const vis = createDefaultLayerVisibility();

    // World tier (scale = 0.79): hides village, ruin, and plain notes; keeps capital and warning/battle annotations
    const worldModel = buildInteractiveOverlayModel(
      lodScene,
      theme,
      vis,
      { tx: 0, ty: 0, scale: 0.79, viewportWidth: 1600, viewportHeight: 1000 },
    );
    expect(worldModel.lodTier).toBe('world');
    expect(worldModel.settlements.some((s) => s.entityId === 'stl_capital')).toBe(true);
    expect(worldModel.settlements.some((s) => s.entityId === 'stl_village_1')).toBe(false);
    expect(worldModel.settlements.some((s) => s.entityId === 'stl_ruin_1')).toBe(false);
    expect(worldModel.annotations.some((a) => a.entityId === 'ann_warn')).toBe(true);
    expect(worldModel.annotations.some((a) => a.entityId === 'ann_battle')).toBe(true);
    expect(worldModel.annotations.some((a) => a.entityId === 'ann_plain_note')).toBe(false);

    // Region tier (scale = 1.2): still hides village/ruin and plain notes
    const regionModel = buildInteractiveOverlayModel(
      lodScene,
      theme,
      vis,
      { tx: 0, ty: 0, scale: 1.2, viewportWidth: 1600, viewportHeight: 1000 },
    );
    expect(regionModel.lodTier).toBe('region');
    expect(regionModel.settlements.some((s) => s.entityId === 'stl_village_1')).toBe(false);
    expect(regionModel.annotations.some((a) => a.entityId === 'ann_plain_note')).toBe(false);

    // Detail tier (scale = 2.01): reveals villages, ruins, and plain notes
    const detailModel = buildInteractiveOverlayModel(
      lodScene,
      theme,
      vis,
      { tx: -400, ty: -300, scale: 2.01, viewportWidth: 1600, viewportHeight: 1000 },
    );
    expect(detailModel.lodTier).toBe('detail');
    expect(detailModel.settlements.some((s) => s.entityId === 'stl_village_1')).toBe(true);
    expect(detailModel.settlements.some((s) => s.entityId === 'stl_ruin_1')).toBe(true);
    expect(detailModel.annotations.some((a) => a.entityId === 'ann_plain_note')).toBe(true);
  });
});
