/**
 * World Map Studio — Phase 8 Regression & Contract Tests (Engine, Schema, Themes, Renderer):
 * 1. Multi-level smoothed `elevationContours` (100m..3500m, index vs minor, upright `labelAnchors`)
 *    & `sampleTerrainAtPoint` (land meters, ocean depth meters, inland procedural/custom lake)
 * 2. `'farmland'` biome (procedural generation + Zod validation + all 4 themes), `wms.geography`
 *    mutations (`geography:add_river` / `geography:add_lake` / `geography:remove`) &
 *    `atlasTree.computeBoundaryAnchors` custom river propagation to child city maps
 * 3. Renderer & SVG parity: `contours`, `hypsometric`, `vegetation`, `farmland` layer toggles
 *    across Canvas 2D & `exportToSvg` (0 `'evenodd'`, standalone + active backdrop compatibility)
 * 4. `sculptGeographyFromFeatures`: raises mountains/plateaus, lowers seas, enforces land-only
 *    biomes (0 desert/forest cells in ocean), adds custom rivers/lakes, marks `hasSculptedTerrain`,
 *    and preserves 100% of pre-existing realms/provinces/settlements/routes/annotations
 * 5. `populateEraRuralSettlements` across `'fantasy'`, `'steam'`, `'modern'`: 0 placements in
 *    ocean/lakes/sheer snow peaks, honors `preferredNames`, emits era-tailored kinds & infrastructure
 * 6. True-terrain A* on sculpted backdrop (`hasSculptedTerrain: true` detours around high mountains),
 *    dual dedup (pass-through `<= 36u` + parallel corridor `>= 60%` within `<= 22u`), full-polyline
 *    segment-by-segment 0 open-terrain X-crossings across multiple dense worlds, and
 *    `ignoreExistingRoutes: true` clean rebuild
 *
 * 100% pure headless offline Node / Vitest tests — zero real browser DOM or network.
 */

import { describe, expect, it, vi } from 'vitest';
import {
  ELEVATION_CONTOUR_LEVELS_METERS,
  LandRoutePlanarGuard,
  applyMutation,
  buildRenderScene,
  clearEngineCaches,
  computeBoundaryAnchors,
  deepClone,
  generateDocument,
  planSmartRoadNetwork,
  populateEraRuralSettlements,
  sampleTerrainAtPoint,
  sculptGeographyFromFeatures,
  segmentsStrictlyIntersect,
} from '../../src/engine';
import { pointInPolygon } from '../../src/engine/geometry';
import {
  exportToSvg,
  renderSceneToContext,
} from '../../src/renderer';
import {
  ALL_BIOME_IDS,
  ALL_OPTIONAL_LAYER_IDS,
  ALL_THEME_IDS,
  CUSTOM_GEOGRAPHY_EXTENSION_KEY,
  createDefaultLayerVisibility,
  validateDocument,
  type CustomGeographyExtension,
  type LayerVisibility,
  type MapDocumentV1,
  type RouteCreateInput,
  type RouteEntity,
  type SettlementEntity,
  type Vec2,
  type ViewportTransform,
} from '../../src/schema';
import { getThemeTokens } from '../../src/themes';

/* -------------------------------------------------------------------------- */
/* Shared Offline Geometry & Mock Canvas Helpers                              */
/* -------------------------------------------------------------------------- */

function dist(a: Vec2, b: Vec2): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}

function pointToSegmentDistance(pt: Vec2, a: Vec2, b: Vec2): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-9) return dist(pt, a);
  const t = Math.max(0, Math.min(1, ((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dy) / lenSq));
  return Math.hypot(pt[0] - (a[0] + dx * t), pt[1] - (a[1] + dy * t));
}

function segmentIntersectionPoint(a: Vec2, b: Vec2, c: Vec2, d: Vec2): Vec2 | null {
  const rX = b[0] - a[0];
  const rY = b[1] - a[1];
  const sX = d[0] - c[0];
  const sY = d[1] - c[1];
  const denom = rX * sY - rY * sX;
  if (Math.abs(denom) < 1e-12) return null;
  const qpX = c[0] - a[0];
  const qpY = c[1] - a[1];
  const t = (qpX * sY - qpY * sX) / denom;
  return [a[0] + t * rX, a[1] + t * rY];
}

function countOpenTerrainLandCrossings(
  routes: ReadonlyArray<Pick<RouteEntity | RouteCreateInput, 'kind' | 'fromId' | 'toId' | 'waypoints'>>,
  settlements: readonly SettlementEntity[],
  exemptRadius = 24,
): number {
  const landRoutes = routes.filter(
    (r) =>
      (r.kind === 'road' || r.kind === 'railway') &&
      Array.isArray(r.waypoints) &&
      r.waypoints.length >= 2,
  );
  const posById = new Map(settlements.map((s) => [s.id, s.position]));
  let crossings = 0;

  for (let i = 0; i < landRoutes.length; i += 1) {
    const rA = landRoutes[i];
    const wpsA = rA.waypoints!;
    const endA1 = (rA.fromId && posById.get(rA.fromId)) || wpsA[0];
    const endA2 = (rA.toId && posById.get(rA.toId)) || wpsA[wpsA.length - 1];

    for (let j = i + 1; j < landRoutes.length; j += 1) {
      const rB = landRoutes[j];
      const wpsB = rB.waypoints!;
      const endB1 = (rB.fromId && posById.get(rB.fromId)) || wpsB[0];
      const endB2 = (rB.toId && posById.get(rB.toId)) || wpsB[wpsB.length - 1];

      let pairCrossed = false;
      for (let sa = 0; sa < wpsA.length - 1 && !pairCrossed; sa += 1) {
        for (let sb = 0; sb < wpsB.length - 1; sb += 1) {
          if (!segmentsStrictlyIntersect(wpsA[sa], wpsA[sa + 1], wpsB[sb], wpsB[sb + 1])) {
            continue;
          }
          const ix = segmentIntersectionPoint(wpsA[sa], wpsA[sa + 1], wpsB[sb], wpsB[sb + 1]);
          if (!ix) continue;

          const nearSharedEnd =
            dist(ix, endA1) <= exemptRadius ||
            dist(ix, endA2) <= exemptRadius ||
            dist(ix, endB1) <= exemptRadius ||
            dist(ix, endB2) <= exemptRadius;
          const nearAnyHub = settlements.some((s) => dist(ix, s.position) <= exemptRadius);
          if (!nearSharedEnd && !nearAnyHub) {
            crossings += 1;
            pairCrossed = true;
            break;
          }
        }
      }
    }
  }
  return crossings;
}

function createMockCanvasContext(): CanvasRenderingContext2D {
  const fakeGrad = { addColorStop: vi.fn() };
  const raw = {
    save: vi.fn(),
    restore: vi.fn(),
    translate: vi.fn(),
    scale: vi.fn(),
    rotate: vi.fn(),
    setTransform: vi.fn(),
    getTransform: vi.fn(() => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 })),
    beginPath: vi.fn(),
    closePath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    quadraticCurveTo: vi.fn(),
    bezierCurveTo: vi.fn(),
    arc: vi.fn(),
    ellipse: vi.fn(),
    rect: vi.fn(),
    roundRect: vi.fn(),
    clip: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    clearRect: vi.fn(),
    setLineDash: vi.fn(),
    getLineDash: vi.fn(() => []),
    createRadialGradient: vi.fn(() => fakeGrad),
    createLinearGradient: vi.fn(() => fakeGrad),
    createPattern: vi.fn(() => null),
    drawImage: vi.fn(),
    measureText: vi.fn((text: string) => ({ width: text.length * 7 })),
    fillText: vi.fn(),
    strokeText: vi.fn(),
    fillStyle: '#000000',
    strokeStyle: '#000000',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    font: '12px sans-serif',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    imageSmoothingEnabled: true,
    imageSmoothingQuality: 'high',
    globalAlpha: 1,
    filter: 'none',
  };
  return raw as unknown as CanvasRenderingContext2D;
}

/* -------------------------------------------------------------------------- */
/* 1. Multi-Level Elevation Contours & Hover Terrain Sampler                  */
/* -------------------------------------------------------------------------- */

describe('Phase 8 ①: Multi-level smoothed elevationContours & sampleTerrainAtPoint', () => {
  it('generates dense 15-tier smoothed contour levels (>= 12 levels, >= 4 in 0-600m) with index/minor flags & upright labelAnchors', () => {
    clearEngineCaches();
    const doc = generateDocument('phase8-contours-alpha', {
      template: 'single-continent',
      cellCount: 2400,
      seaLevel: 0.42,
      realmCount: 4,
    });
    const scene = buildRenderScene(doc);

    expect(ELEVATION_CONTOUR_LEVELS_METERS.length).toBeGreaterThanOrEqual(12);
    expect(
      ELEVATION_CONTOUR_LEVELS_METERS.filter((m) => m > 0 && m <= 600).length,
    ).toBeGreaterThanOrEqual(4);
    for (let i = 1; i < ELEVATION_CONTOUR_LEVELS_METERS.length; i += 1) {
      expect(ELEVATION_CONTOUR_LEVELS_METERS[i]).toBeGreaterThan(
        ELEVATION_CONTOUR_LEVELS_METERS[i - 1],
      );
    }
    expect(scene.elevationContours).toBeDefined();
    expect(scene.elevationContours!.length).toBe(ELEVATION_CONTOUR_LEVELS_METERS.length);

    const byMeters = new Map(scene.elevationContours!.map((l) => [l.elevationMeters, l]));
    for (const m of [300, 900, 1800, 2650, 3700]) {
      expect(byMeters.get(m)?.isIndex, `${m}m should be index contour`).toBe(true);
    }
    for (const m of [50, 120, 200, 420, 560, 720, 1150, 1450, 2200, 3150]) {
      expect(byMeters.get(m)?.isIndex, `${m}m should be minor contour`).toBe(false);
    }

    const populatedLevels = scene.elevationContours!.filter((l) => l.polylines.length > 0);
    expect(populatedLevels.length).toBeGreaterThanOrEqual(12);
    expect(
      populatedLevels.filter((l) => l.elevationMeters > 0 && l.elevationMeters <= 600).length,
    ).toBeGreaterThanOrEqual(4);

    let totalLabels = 0;
    for (const level of populatedLevels) {
      expect(level.normalizedElevation).toBeGreaterThan(scene.seaLevel);
      expect(level.normalizedElevation).toBeLessThanOrEqual(1);
      for (const poly of level.polylines) {
        expect(poly.length).toBeGreaterThanOrEqual(2);
      }
      for (const anchor of level.labelAnchors) {
        totalLabels += 1;
        expect(anchor.text).toBe(`${level.elevationMeters}m`);
        // Upright reading angle strictly inside (-PI/2, PI/2]
        expect(anchor.angle).toBeGreaterThan(-Math.PI * 0.5 - 1e-6);
        expect(anchor.angle).toBeLessThanOrEqual(Math.PI * 0.5 + 1e-6);
        expect(Number.isFinite(anchor.position[0])).toBe(true);
        expect(Number.isFinite(anchor.position[1])).toBe(true);
      }
    }
    expect(totalLabels).toBeGreaterThan(0);
  });

  it('samples land elevation meters, ocean depth meters, inland lakes, and out-of-bounds cleanly', () => {
    clearEngineCaches();
    const baseDoc = generateDocument('phase8-sampler-01', {
      template: 'single-continent',
      cellCount: 1600,
      seaLevel: 0.44,
    });
    // Add an explicit custom inland lake over a known land cell so inland lake sampling is deterministic
    const baseScene = buildRenderScene(baseDoc);
    const landCell = baseScene.cells.find((c) => c.isLand && !c.isLake && c.elevation > 0.58);
    const oceanCell = baseScene.cells.find((c) => !c.isLand && !c.isLake);
    expect(landCell).toBeDefined();
    expect(oceanCell).toBeDefined();

    const lakeCenter: Vec2 = [landCell!.center[0], landCell!.center[1]];
    const customLakePoly: Vec2[] = [
      [lakeCenter[0] - 24, lakeCenter[1] - 18],
      [lakeCenter[0] + 24, lakeCenter[1] - 18],
      [lakeCenter[0] + 28, lakeCenter[1] + 18],
      [lakeCenter[0] - 24, lakeCenter[1] + 20],
    ];
    const lakeMut = applyMutation(baseDoc, {
      type: 'geography:add_lake',
      lake: { id: 'lake_sampler_test', name: '明镜湖', polygon: customLakePoly },
    });
    const scene = lakeMut.scene;

    // Pick another land cell far from the custom lake
    const dryLandCell = scene.cells.find(
      (c) =>
        c.isLand &&
        !c.isLake &&
        c.elevation > 0.55 &&
        dist(c.center, lakeCenter) > 80,
    );
    expect(dryLandCell).toBeDefined();

    const landSample = sampleTerrainAtPoint(scene, dryLandCell!.center[0], dryLandCell!.center[1]);
    expect(landSample).not.toBeNull();
    expect(landSample!.isLand).toBe(true);
    expect(landSample!.isLake).toBe(false);
    expect(landSample!.elevationMeters).toBeGreaterThan(0);
    expect(landSample!.waterDepthMeters).toBe(0);
    expect(landSample!.summaryZh).toContain('海拔 +');
    expect(landSample!.biomeLabelZh.length).toBeGreaterThan(0);

    const oceanSample = sampleTerrainAtPoint(scene, oceanCell!.center[0], oceanCell!.center[1]);
    expect(oceanSample).not.toBeNull();
    expect(oceanSample!.isLand).toBe(false);
    expect(oceanSample!.isLake).toBe(false);
    expect(oceanSample!.elevationMeters).toBe(0);
    expect(oceanSample!.waterDepthMeters).toBeGreaterThan(0);
    expect(oceanSample!.bathymetryZone).toBeDefined();
    expect(oceanSample!.summaryZh).toContain('水深 -');

    const lakeSample = sampleTerrainAtPoint(scene, lakeCenter[0], lakeCenter[1]);
    expect(lakeSample).not.toBeNull();
    expect(lakeSample!.isLand).toBe(false);
    expect(lakeSample!.isLake).toBe(true);
    expect(lakeSample!.biome).toBe('lake');
    expect(lakeSample!.summaryZh).toBe('内陆湖泊');

    expect(sampleTerrainAtPoint(scene, Number.NaN, 100)).toBeNull();
    expect(sampleTerrainAtPoint(scene, -9999, -9999)).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* 2. Farmland Biome, Themes, wms.geography Mutations & River Anchor Bridge   */
/* -------------------------------------------------------------------------- */

describe('Phase 8 ②: Farmland biome, all 4 themes, wms.geography mutations & child city river anchors', () => {
  it('supports farmland biome across schema, procedural generation, Zod validation, and all 4 themes', () => {
    expect(ALL_BIOME_IDS).toContain('farmland');
    expect(ALL_BIOME_IDS).toHaveLength(14);
    expect(ALL_OPTIONAL_LAYER_IDS).toEqual([
      'contours',
      'hypsometric',
      'vegetation',
      'farmland',
      'reliefStamps',
    ]);

    for (const themeId of ALL_THEME_IDS) {
      const tokens = getThemeTokens(themeId);
      expect(tokens.biomes.farmland).toMatch(/^#[0-9a-fA-F]{6}$/);
    }

    const doc = generateDocument('phase8-farmland-world', {
      template: 'single-continent',
      cellCount: 2200,
      settlementDensity: 0.7,
      realmCount: 5,
    });
    expect(validateDocument(doc).ok).toBe(true);

    const scene = buildRenderScene(doc);
    const farmlandCells = scene.cells.filter((c) => c.biome === 'farmland');
    expect(farmlandCells.length).toBeGreaterThan(0);
    // Every farmland cell must strictly be land (never ocean/lake)
    expect(farmlandCells.every((c) => c.isLand && !c.isLake)).toBe(true);

    // Optional geo layer visibility flags validate cleanly in Zod
    const docWithGeoFlags: MapDocumentV1 = {
      ...doc,
      view: {
        ...doc.view,
        layerVisibility: {
          ...doc.view.layerVisibility,
          contours: true,
          hypsometric: true,
          vegetation: true,
          farmland: true,
        },
      },
    };
    expect(validateDocument(docWithGeoFlags).ok).toBe(true);
  });

  it('mutates wms.geography rivers/lakes immutably and propagates custom rivers to child city boundary anchors', () => {
    clearEngineCaches();
    const doc = generateDocument('phase8-custom-geo-01', {
      template: 'single-continent',
      cellCount: 1200,
      realmCount: 3,
      settlementDensity: 0.5,
    });
    const scene0 = buildRenderScene(doc);
    const targetStl = doc.layers.settlements[0];
    expect(targetStl).toBeDefined();
    const [sx, sy] = targetStl.position;

    // 1. Add custom river running right past targetStl
    const riverPts: Vec2[] = [
      [Math.max(20, sx - 140), Math.max(20, sy - 70)],
      [sx - 45, sy - 20],
      [sx + 6, sy + 4],
      [Math.min(1580, sx + 120), Math.min(980, sy + 80)],
    ];
    const addRiverRes = applyMutation(doc, {
      type: 'geography:add_river',
      river: { id: 'river_silver_01', name: '白银大河', points: riverPts, width: 3.2 },
    });
    expect(validateDocument(addRiverRes.document).ok).toBe(true);
    expect(addRiverRes.changedLayers).toContain('water');
    expect(addRiverRes.document.extensionsUsed).toContain(CUSTOM_GEOGRAPHY_EXTENSION_KEY);
    expect(addRiverRes.scene.geographyRevision).not.toBe(scene0.geographyRevision);
    expect(addRiverRes.scene.rivers.some((r) => r.id === 'river_silver_01')).toBe(true);

    const geoExt1 = addRiverRes.document.extensions[
      CUSTOM_GEOGRAPHY_EXTENSION_KEY
    ] as unknown as CustomGeographyExtension;
    expect(geoExt1.rivers).toHaveLength(1);
    expect(geoExt1.rivers![0].name).toBe('白银大河');

    // 2. Propagate custom river into child city boundary anchors (BOTH with parentScene AND with null parentScene fallback)
    const anchorRef = {
      layer: 'settlements' as const,
      entityId: targetStl.id,
      position: targetStl.position,
    };
    const anchorsWithScene = computeBoundaryAnchors(
      addRiverRes.document,
      addRiverRes.scene,
      anchorRef,
      { width: 1600, height: 1000 },
    );
    expect(anchorsWithScene.some((a) => a.kind === 'river')).toBe(true);

    const anchorsWithoutScene = computeBoundaryAnchors(
      addRiverRes.document,
      null,
      anchorRef,
      { width: 1600, height: 1000 },
    );
    expect(anchorsWithoutScene.some((a) => a.kind === 'river')).toBe(true);

    // 3. Add custom lake and verify merge + revision bump
    const addLakeRes = applyMutation(addRiverRes.document, {
      type: 'geography:add_lake',
      lake: {
        id: 'lake_star_01',
        name: '星辰湖',
        polygon: [
          [700, 440],
          [760, 435],
          [775, 480],
          [725, 505],
          [690, 475],
        ],
      },
    });
    expect(validateDocument(addLakeRes.document).ok).toBe(true);
    expect(addLakeRes.scene.lakes.some((l) => l.id === 'lake_star_01')).toBe(true);

    // 4. Remove custom river and custom lake cleanly
    const rmRiverRes = applyMutation(addLakeRes.document, {
      type: 'geography:remove',
      kind: 'river',
      id: 'river_silver_01',
    });
    expect(rmRiverRes.scene.rivers.some((r) => r.id === 'river_silver_01')).toBe(false);
    expect(rmRiverRes.scene.lakes.some((l) => l.id === 'lake_star_01')).toBe(true);

    const rmLakeRes = applyMutation(rmRiverRes.document, {
      type: 'geography:remove',
      kind: 'lake',
      id: 'lake_star_01',
    });
    expect(rmLakeRes.scene.lakes.some((l) => l.id === 'lake_star_01')).toBe(false);
    expect(validateDocument(rmLakeRes.document).ok).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* 3. Renderer & SVG Parity (contours, hypsometric, vegetation, farmland)     */
/* -------------------------------------------------------------------------- */

describe('Phase 8 ③: Canvas 2D & SVG renderer parity for optional geo layers (0 evenodd)', () => {
  it('renders contours, hypsometric, vegetation, and farmland cleanly in Canvas 2D & SVG with 0 evenodd', () => {
    clearEngineCaches();
    const doc = generateDocument('phase8-render-parity-01', {
      template: 'single-continent',
      cellCount: 1600,
      settlementDensity: 0.65,
    });
    const scene = buildRenderScene(doc);
    const viewport: ViewportTransform = {
      tx: 0,
      ty: 0,
      scale: 1,
      viewportWidth: 1200,
      viewportHeight: 800,
    };

    const fullGeoLayers: LayerVisibility = {
      ...createDefaultLayerVisibility(),
      contours: true,
      hypsometric: true,
      vegetation: true,
      farmland: true,
    };

    // Canvas 2D smoke across all 4 themes (including tracing-overlay + sculpted backdrop)
    for (const themeId of ALL_THEME_IDS) {
      const ctx = createMockCanvasContext();
      expect(() =>
        renderSceneToContext(ctx, scene, getThemeTokens(themeId), {
          viewport,
          visibility: fullGeoLayers,
        }),
      ).not.toThrow();
      expect((ctx.stroke as unknown as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(
        10,
      );
    }

    // SVG export with all geo layers ON
    const svgAllOn = exportToSvg(scene, doc, getThemeTokens('modern-atlas'), {
      themeId: 'modern-atlas',
      layers: fullGeoLayers,
    });
    expect(svgAllOn).toContain('<svg ');
    expect(svgAllOn).not.toContain('evenodd');
    expect(svgAllOn).toContain('id="terrain-elevation-contours"');
    expect(svgAllOn).toContain('data-hypsometric-band=');
    expect(svgAllOn).toContain('data-farmland-furrows=');
    expect(svgAllOn).toContain('data-label-style="contour"');
    expect(svgAllOn).toMatch(/\d+m<\/text>/);

    // SVG export with contours, hypsometric, vegetation, farmland OFF -> cleanly omits all 4 optional geo groups
    const minimalGeoLayers: LayerVisibility = {
      ...createDefaultLayerVisibility(),
      contours: false,
      hypsometric: false,
      vegetation: false,
      farmland: false,
    };
    const svgGeoOff = exportToSvg(scene, doc, getThemeTokens('parchment-fantasy'), {
      themeId: 'parchment-fantasy',
      layers: minimalGeoLayers,
    });
    expect(svgGeoOff).not.toContain('evenodd');
    expect(svgGeoOff).not.toContain('id="terrain-elevation-contours"');
    expect(svgGeoOff).not.toContain('data-hypsometric-band=');
    expect(svgGeoOff).not.toContain('data-farmland-furrows=');
    expect(svgAllOn.length).toBeGreaterThan(svgGeoOff.length);
  });
});

/* -------------------------------------------------------------------------- */
/* 4. Non-Destructive Natural Geography Sculptor (`sculptGeographyFromFeatures`) */
/* -------------------------------------------------------------------------- */

describe('Phase 8 ④: sculptGeographyFromFeatures terrain relief, land-only biomes & 100% entity preservation', () => {
  it('sculpts mountains/plateaus/seas/rivers/lakes, keeps ocean biome-clean, and preserves all entities', () => {
    clearEngineCaches();
    const blankDoc = generateDocument('phase8-sculpt-blank', {
      template: 'blank-ocean',
      cellCount: 2200,
      realmCount: 0,
      settlementDensity: 0,
    });

    // Seed pre-existing realms, provinces, settlements, routes, and annotations
    const seededRes = applyMutation(blankDoc, {
      type: 'world:batch',
      mutations: [
        {
          type: 'realm:create',
          realm: {
            id: 'realm_keep_1',
            name: '晨星王国',
            type: 'kingdom',
            color: '#4e79a7',
            labelAnchor: [520, 480],
            allowAnyCanvas: true,
          },
        },
        {
          type: 'province:create',
          province: {
            id: 'prov_keep_1',
            name: '金穗行省',
            realmId: 'realm_keep_1',
            labelAnchor: [540, 500],
          },
        },
        {
          type: 'settlement:create',
          settlement: {
            id: 'stl_keep_a',
            name: '晨星城',
            kind: 'capital',
            status: 'thriving',
            position: [480, 480],
            realmId: 'realm_keep_1',
            importance: 5,
            source: 'manual',
          },
        },
        {
          type: 'settlement:create',
          settlement: {
            id: 'stl_keep_b',
            name: '翡翠港',
            kind: 'port',
            status: 'thriving',
            position: [1080, 560],
            realmId: 'realm_keep_1',
            importance: 4,
            source: 'manual',
          },
        },
        {
          type: 'route:create',
          route: {
            id: 'route_keep_1',
            name: '王都商道',
            kind: 'road',
            status: 'active',
            fromId: 'stl_keep_a',
            toId: 'stl_keep_b',
            waypoints: [
              [480, 480],
              [780, 520],
              [1080, 560],
            ],
            source: 'manual',
          },
        },
        {
          type: 'annotation:upsert',
          annotation: {
            id: 'ann_keep_1',
            kind: 'note',
            text: '古碑记事',
            position: [640, 420],
          },
        },
      ],
    });

    const preRealms = deepClone(seededRes.document.layers.realms);
    const preProvinces = deepClone(seededRes.document.layers.provinces);
    const preSettlements = deepClone(seededRes.document.layers.settlements);
    const preRoutes = deepClone(seededRes.document.layers.routes);
    const preAnnotations = deepClone(seededRes.document.layers.annotations);

    const sculptRes = sculptGeographyFromFeatures(seededRes.document, seededRes.scene, {
      baseLandFill: true,
      macroSlope: { westToEast: 0.2, coastalRing: true },
      elevationAnchors: [
        { name: '龙脊主峰', position: [620, 340], radius: 150, kind: 'peak', intensity: 0.95 },
        { name: '苍岩高原', position: [420, 420], radius: 180, kind: 'plateau', intensity: 0.72 },
        { name: '东海湾', position: [1420, 520], radius: 220, kind: 'sea', intensity: 0.92 },
      ],
      biomeZones: [
        // Deliberately overlap sea anchor to verify 0 ocean cells receive desert/forest!
        { name: '东海测试沙带', position: [1420, 520], radius: 260, biome: 'desert' },
        { name: '苍翠大林', position: [860, 460], radius: 140, biome: 'temperate_forest' },
        { name: '金穗农田', position: [560, 580], radius: 120, biome: 'farmland' },
      ],
      rivers: [
        {
          name: '白银长河',
          points: [
            [620, 340],
            [700, 440],
            [820, 540],
            [1020, 590],
            [1320, 560],
          ],
          width: 2.6,
        },
      ],
      lakes: [
        {
          name: '蓝宝石湖',
          polygon: [
            [730, 520],
            [785, 515],
            [795, 560],
            [750, 575],
            [720, 550],
          ],
        },
      ],
      scaleOverride: { units: 'km', unitsPerLogicalUnit: 8.5 },
    });

    expect(validateDocument(sculptRes.document).ok).toBe(true);
    expect(sculptRes.modifiedCells).toBeGreaterThan(200);
    expect(sculptRes.riversAdded).toBe(1);
    expect(sculptRes.lakesAdded).toBe(1);
    expect(sculptRes.scene.hasSculptedTerrain).toBe(true);

    const geoExt = sculptRes.document.extensions[
      CUSTOM_GEOGRAPHY_EXTENSION_KEY
    ] as unknown as CustomGeographyExtension;
    expect(geoExt.hasSculptedTerrain).toBe(true);
    expect(geoExt.rivers).toHaveLength(1);
    expect(geoExt.lakes).toHaveLength(1);
    expect(sculptRes.document.coordinateSystem.scale).toEqual({
      units: 'km',
      unitsPerLogicalUnit: 8.5,
    });

    // Peak & plateau raised to high land, sea lowered to ocean
    const peakSample = sampleTerrainAtPoint(sculptRes.scene, 620, 340);
    const seaSample = sampleTerrainAtPoint(sculptRes.scene, 1420, 520);
    expect(peakSample?.isLand).toBe(true);
    expect(peakSample!.elevationMeters).toBeGreaterThan(1200);
    expect(seaSample?.isLand).toBe(false);
    expect(seaSample?.isLake).toBe(false);

    // STRICT land-only biome invariant: 0 ocean cells have desert / forest / farmland!
    const oceanBiomeLeaks = sculptRes.scene.cells.filter(
      (c) => !c.isLand && !c.isLake && c.biome !== 'ocean' && c.biome !== 'shallow_sea',
    );
    expect(oceanBiomeLeaks).toHaveLength(0);
    expect(sculptRes.scene.cells.some((c) => c.isLand && c.biome === 'temperate_forest')).toBe(true);
    expect(sculptRes.scene.cells.some((c) => c.isLand && c.biome === 'farmland')).toBe(true);

    // Multi-level elevation contours synthesized from sculpted relief
    const nonEmptyContours = (sculptRes.scene.elevationContours ?? []).filter(
      (l) => l.polylines.length > 0,
    );
    expect(nonEmptyContours.length).toBeGreaterThanOrEqual(4);

    // 100% preservation of pre-existing realms, provinces, settlements, routes, annotations
    expect(sculptRes.document.layers.realms).toEqual(preRealms);
    expect(sculptRes.document.layers.provinces).toEqual(preProvinces);
    expect(sculptRes.document.layers.settlements).toEqual(preSettlements);
    expect(sculptRes.document.layers.routes).toEqual(preRoutes);
    expect(sculptRes.document.layers.annotations).toEqual(preAnnotations);
  });
});

/* -------------------------------------------------------------------------- */
/* 5. Era-Aware Rural Settlements & Infrastructure                            */
/* -------------------------------------------------------------------------- */

describe('Phase 8 ⑤: populateEraRuralSettlements across fantasy, steam & modern eras', () => {
  it('places 0 settlements in ocean/lakes/sheer snow peaks, honors preferredNames, and emits era-tailored kinds', () => {
    clearEngineCaches();
    const baseDoc = generateDocument('phase8-era-world-01', {
      template: 'single-continent',
      cellCount: 2200,
      realmCount: 4,
      settlementDensity: 0.35,
    });
    const baseScene = buildRenderScene(baseDoc);
    const preferredNames = ['青溪村', '铁砧镇', '黑松堡', '白石哨', '金麦坞'];

    // 1. Fantasy era: villages, fortresses, ruins
    const fantasy = populateEraRuralSettlements(baseDoc, baseScene, {
      eraPreset: 'fantasy',
      preferredNames,
      maxNewSettlements: 12,
    });
    expect(fantasy.settlementsToCreate.length).toBeGreaterThanOrEqual(6);
    const fantasyKinds = new Set(fantasy.settlementsToCreate.map((s) => s.kind));
    expect(fantasyKinds.has('village')).toBe(true);
    expect(fantasyKinds.has('fortress') || fantasyKinds.has('ruin')).toBe(true);
    // Preferred names consumed first
    const fantasyNames = new Set(fantasy.settlementsToCreate.map((s) => s.name));
    expect(preferredNames.filter((nm) => fantasyNames.has(nm)).length).toBeGreaterThanOrEqual(4);

    // 2. Steam era: mining towns, ports, trunk railways
    const steam = populateEraRuralSettlements(baseDoc, baseScene, {
      eraPreset: 'steam',
      preferredNames,
      maxNewSettlements: 12,
    });
    expect(steam.settlementsToCreate.length).toBeGreaterThanOrEqual(6);
    const steamKinds = new Set(steam.settlementsToCreate.map((s) => s.kind));
    expect(steamKinds.has('town')).toBe(true);
    expect(steamKinds.has('port') || steamKinds.has('village')).toBe(true);
    expect(steam.routesToCreate.some((r) => r.kind === 'railway')).toBe(true);

    // 3. Modern era: satellite towns, airports, air_lane great-circle routes
    const modern = populateEraRuralSettlements(baseDoc, baseScene, {
      eraPreset: 'modern',
      preferredNames,
      maxNewSettlements: 12,
    });
    expect(modern.settlementsToCreate.length).toBeGreaterThanOrEqual(6);
    const modernKinds = new Set(modern.settlementsToCreate.map((s) => s.kind));
    expect(modernKinds.has('town')).toBe(true);
    expect(modernKinds.has('airport')).toBe(true);
    expect(modern.routesToCreate.some((r) => r.kind === 'air_lane')).toBe(true);

    // Strict habitability gate across ALL 3 eras: 0 in ocean, 0 in lakes, 0 on sheer snow peaks
    for (const [label, res] of [
      ['fantasy', fantasy],
      ['steam', steam],
      ['modern', modern],
    ] as const) {
      for (const s of res.settlementsToCreate) {
        const sample = sampleTerrainAtPoint(baseScene, s.position[0], s.position[1]);
        expect(sample, `${label} site out of bounds`).not.toBeNull();
        expect(sample!.isLand, `${label} site ${s.name} placed in water`).toBe(true);
        expect(sample!.isLake, `${label} site ${s.name} placed in lake`).toBe(false);
        const cid = baseScene.mesh.findCell(s.position[0], s.position[1]);
        const cell = baseScene.cells[cid];
        expect(cell.elevation, `${label} site ${s.name} placed on sheer peak`).toBeLessThan(0.86);
        expect(cell.biome, `${label} site ${s.name} placed on snow peak`).not.toBe('snow');
        for (const lk of baseScene.lakes) {
          expect(pointInPolygon(s.position, lk.points)).toBe(false);
        }
      }
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 6. Sculpted-Backdrop A*, Dual Dedup, 0 Crossings & Clean Rebuild           */
/* -------------------------------------------------------------------------- */

describe('Phase 8 ⑥: True-terrain A* on sculpted backdrop, dual dedup, 0 X-crossings & clean rebuild', () => {
  it('activates true terrain A* on sculpted backdrop maps and detours noticeably around a mountain barrier', () => {
    clearEngineCaches();
    const base = generateDocument('phase8-sculpt-astar-01', {
      template: 'blank-ocean',
      cellCount: 2400,
      realmCount: 0,
      settlementDensity: 0,
    });
    // Attach an active backdrop config so only `hasSculptedTerrain` enables true terrain A*
    base.view.backdrop = {
      assetId: 'asset_mock_backdrop',
      hash: 'sha256_mock_backdrop',
      mimeType: 'image/png',
      byteSize: 524288,
      width: 1600,
      height: 1000,
      bounds: [0, 0, 1600, 1000],
      opacity: 0.9,
      brightness: 1,
    };

    const withTwoCities = applyMutation(base, {
      type: 'world:batch',
      mutations: [
        {
          type: 'settlement:create',
          settlement: {
            id: 'stl_west',
            name: '西麓城',
            kind: 'city',
            status: 'thriving',
            position: [360, 500],
            importance: 4,
            source: 'manual',
          },
        },
        {
          type: 'settlement:create',
          settlement: {
            id: 'stl_east',
            name: '东谷城',
            kind: 'city',
            status: 'thriving',
            position: [1240, 500],
            importance: 4,
            source: 'manual',
          },
        },
      ],
    });

    // Sculpt a tall snow-capped mountain massif directly between [360, 500] and [1240, 500]
    const sculpted = sculptGeographyFromFeatures(withTwoCities.document, withTwoCities.scene, {
      baseLandFill: true,
      elevationAnchors: [
        { name: '铁脊主峰', position: [800, 500], radius: 170, kind: 'peak', intensity: 1.0 },
        { name: '铁脊北峰', position: [800, 430], radius: 110, kind: 'mountain', intensity: 0.95 },
      ],
    });
    expect(sculpted.scene.hasSculptedTerrain).toBe(true);

    const plan = planSmartRoadNetwork(sculpted.document, sculpted.scene, {
      density: 'standard',
    });
    expect(plan.routesToCreate).toHaveLength(1);
    const wps = plan.routesToCreate[0].waypoints!;
    expect(wps.length).toBeGreaterThanOrEqual(4);

    // Measure perpendicular deviation from the straight chord [360,500] -> [1240,500]
    let maxDeviation = 0;
    for (const pt of wps) {
      maxDeviation = Math.max(maxDeviation, pointToSegmentDistance(pt, [360, 500], [1240, 500]));
    }
    expect(maxDeviation).toBeGreaterThan(35);
  });

  it('enforces dual deduplication (pass-through <= 36u + parallel corridor >= 60% within <= 22u) and clean rebuild', () => {
    clearEngineCaches();
    const base = generateDocument('phase8-dedup-01', {
      template: 'blank-ocean',
      cellCount: 1200,
      realmCount: 0,
      settlementDensity: 0,
    });
    const sculpted = sculptGeographyFromFeatures(base, buildRenderScene(base), {
      baseLandFill: true,
    });

    // Place 3 collinear settlements A(400,500) -- B(750,505) -- C(1100,500)
    // and one existing route A -> C passing right within <= 5u of B (<= 36u threshold!)
    const setup = applyMutation(sculpted.document, {
      type: 'world:batch',
      mutations: [
        {
          type: 'settlement:create',
          settlement: {
            id: 'stl_a',
            name: '西关城',
            kind: 'city',
            status: 'thriving',
            position: [400, 500],
            importance: 4,
            source: 'manual',
          },
        },
        {
          type: 'settlement:create',
          settlement: {
            id: 'stl_b',
            name: '中驿镇',
            kind: 'town',
            status: 'thriving',
            position: [750, 506],
            importance: 3,
            source: 'manual',
          },
        },
        {
          type: 'settlement:create',
          settlement: {
            id: 'stl_c',
            name: '东原城',
            kind: 'city',
            status: 'thriving',
            position: [1100, 500],
            importance: 4,
            source: 'manual',
          },
        },
        {
          type: 'route:create',
          route: {
            id: 'rt_ac_existing',
            name: '东西官道',
            kind: 'road',
            status: 'active',
            fromId: 'stl_a',
            toId: 'stl_c',
            waypoints: [
              [400, 500],
              [575, 503],
              [750, 506],
              [925, 503],
              [1100, 500],
            ],
            source: 'manual',
          },
        },
      ],
    });

    // Pass-through dedup: A-B, B-C, A-C are all covered by the existing A->C pass-through route!
    const incremental = planSmartRoadNetwork(setup.document, setup.scene, {
      density: 'standard',
    });
    expect(incremental.routesToCreate).toHaveLength(0);
    expect(incremental.skippedExistingPairs).toBeGreaterThanOrEqual(2);

    // Parallel corridor dedup via LandRoutePlanarGuard directly (>= 60% interior samples within <= 22u)
    const guard = new LandRoutePlanarGuard();
    guard.addRoute({
      fromId: 'stl_a',
      toId: 'stl_c',
      startPos: [400, 500],
      endPos: [1100, 500],
      waypoints: [
        [400, 500],
        [750, 500],
        [1100, 500],
      ],
      kind: 'road',
    });
    // Parallel road offset by 12u (<= 22u) across 100% of its span -> MUST be rejected
    expect(
      guard.isParallelDuplicate(
        [
          [400, 512],
          [750, 512],
          [1100, 512],
        ],
        'road',
        [400, 512],
        [1100, 512],
      ),
    ).toBe(true);
    // Different kind ('railway') along same corridor is NOT a same-kind parallel duplicate
    expect(
      guard.isParallelDuplicate(
        [
          [400, 512],
          [750, 512],
          [1100, 512],
        ],
        'railway',
        [400, 512],
        [1100, 512],
      ),
    ).toBe(false);
    // Distinct route curving 90u south (> 22u) -> NOT a parallel duplicate
    expect(
      guard.isParallelDuplicate(
        [
          [400, 500],
          [750, 620],
          [1100, 500],
        ],
        'road',
        [400, 500],
        [1100, 500],
      ),
    ).toBe(false);

    // `ignoreExistingRoutes: true` cleanly rebuilds the network from scratch
    const rebuilt = planSmartRoadNetwork(setup.document, setup.scene, {
      density: 'standard',
      ignoreExistingRoutes: true,
    });
    expect(rebuilt.routesToCreate.length).toBeGreaterThanOrEqual(2);
    expect(countOpenTerrainLandCrossings(rebuilt.routesToCreate, setup.document.layers.settlements)).toBe(0);
  });

  it('maintains 0 open-terrain full-polyline X-crossings across 4 dense world templates + smart road completion', () => {
    const templates = ['single-continent', 'archipelago', 'shattered', 'inland-sea'] as const;
    let totalCheckedRoutes = 0;

    for (const template of templates) {
      clearEngineCaches();
      const doc = generateDocument(`phase8-planar-${template}`, {
        template,
        cellCount: 1600,
        realmCount: 5,
        settlementDensity: 0.72,
        roadDensity: 'dense',
      });
      const scene = buildRenderScene(doc);

      // 1. Procedural road network itself must have 0 open-terrain X-crossings
      const procCrossings = countOpenTerrainLandCrossings(
        doc.layers.routes,
        doc.layers.settlements,
      );
      expect(procCrossings, `procedural X-crossing in ${template}`).toBe(0);
      totalCheckedRoutes += doc.layers.routes.length;

      // 2. Clean dense rebuild via `planSmartRoadNetwork({ ignoreExistingRoutes: true })` must also have 0 crossings
      const rebuilt = planSmartRoadNetwork(doc, scene, {
        density: 'dense',
        ignoreExistingRoutes: true,
      });
      expect(rebuilt.routesToCreate.length).toBeGreaterThan(0);
      const rebuiltCrossings = countOpenTerrainLandCrossings(
        rebuilt.routesToCreate,
        doc.layers.settlements,
      );
      expect(rebuiltCrossings, `rebuilt dense X-crossing in ${template}`).toBe(0);
      totalCheckedRoutes += rebuilt.routesToCreate.length;
    }

    expect(totalCheckedRoutes).toBeGreaterThan(80);
  });
});
