/**
 * World Map Studio — Phase 3 Engine, Custom Realm Polygons & Bridge Export Regression Tests
 *
 * Covers Task 2 end-to-end:
 *  1. Clean canvas (`blank-ocean`) + `backdrop` produces 0 procedural landmasses,
 *     0 fake nations, and 0 fake settlements.
 *  2. `territory:transfer` with `allowAnyCanvas: true` OR active `doc.view.backdrop`
 *     paints realms freely across any canvas cell (even 100% ocean cells) and erases
 *     cleanly with `targetRealmId: null`, while canvas rendering disables landmass clipping.
 *  3. `realm:addPolygon` (appending multiple exclaves, optional Chaikin `smoothPasses`,
 *     closed rings, holes, deep interior `labelAnchor` inside non-convex U/L polygons,
 *     settlement ownership sync) and `realm:clearCustomGeometry` update `buildRenderScene`
 *     cleanly and export losslessly via `mapDocumentToBaseMap` (`src/bridge/converter.ts`)
 *     to WorldLoom with 100% fidelity.
 */

import { describe, expect, it, vi } from 'vitest';
import {
  baseMapToMapDocument,
  isWmsBaseMapGeometry,
  makeRealmRegionId,
  mapDocumentToBaseMap,
  validateBaseMapDocument,
} from '../../src/bridge';
import {
  applyMutation,
  buildRenderScene,
  generateDocument,
} from '../../src/engine';
import { pointInPolygonWithHoles } from '../../src/engine/geometry';
import { renderSceneToContext } from '../../src/renderer';
import {
  createDefaultLayerVisibility,
  validateDocument,
  type MapDocumentV1,
  type Vec2,
  type ViewportTransform,
} from '../../src/schema';
import { getThemeTokens } from '../../src/themes';

function createCleanBackdropDocument(seed = 'phase3-clean-canvas'): MapDocumentV1 {
  const doc = generateDocument(seed, {
    template: 'blank-ocean',
    cellCount: 600,
    realmCount: 6, // Must still stay 0 under blank-ocean!
    settlementDensity: 0.8, // Must still stay 0 under blank-ocean!
  });
  doc.view.themeId = 'tracing-overlay';
  doc.view.backdrop = {
    assetId: 'bd_custom_map',
    hash: 'b'.repeat(64),
    mimeType: 'image/png',
    width: 4096,
    height: 2560,
    byteSize: 8_400_000,
    opacity: 1,
    brightness: 1,
    bounds: [0, 0, 1600, 1000],
  };
  return doc;
}

function createMinimalRenderSpyCtx() {
  let fillCount = 0;
  let strokeCount = 0;
  let clipCount = 0;
  const noop = vi.fn();
  const ctx = {
    get fillCount() {
      return fillCount;
    },
    get strokeCount() {
      return strokeCount;
    },
    get clipCount() {
      return clipCount;
    },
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
    clip: vi.fn(() => {
      clipCount += 1;
    }),
    fill: vi.fn(() => {
      fillCount += 1;
    }),
    stroke: vi.fn(() => {
      strokeCount += 1;
    }),
    setLineDash: noop,
    translate: noop,
    scale: noop,
    rotate: noop,
    drawImage: noop,
    createRadialGradient: () => ({ addColorStop: () => {} }),
    createLinearGradient: () => ({ addColorStop: () => {} }),
    createPattern: () => ({}),
    measureText: (txt: string) => ({ width: txt.length * 7 }),
    fillText: noop,
    strokeText: noop,
  };
  return ctx;
}

describe('Phase 3 Task 2: Clean Canvas, Land-Unlock Territory Brush, Custom Polygons & WorldLoom Export', () => {
  it('blank-ocean + backdrop guarantees 0 random landmasses, 0 fake realms, 0 fake settlements, and passes schema validation', () => {
    const doc = createCleanBackdropDocument('clean-backdrop-zero-legacy');
    const scene = buildRenderScene(doc);

    expect(doc.generator.params.template).toBe('blank-ocean');
    expect(scene.landmasses).toHaveLength(0);
    expect(scene.cells.every((c) => !c.isLand)).toBe(true);
    expect(doc.layers.realms).toHaveLength(0);
    expect(doc.layers.settlements).toHaveLength(0);
    expect(doc.layers.routes).toHaveLength(0);
    expect(doc.layers.regions).toHaveLength(0);
    expect(scene.realms).toHaveLength(0);
    expect(scene.settlements).toHaveLength(0);
    expect(scene.routes).toHaveLength(0);
    expect(validateDocument(doc).ok).toBe(true);
  });

  it('territory:transfer paints any canvas cell when backdrop is present or allowAnyCanvas is true, and erases cleanly with targetRealmId: null', () => {
    // Part A: Clean ocean canvas WITH backdrop (no explicit allowAnyCanvas needed)
    let doc = createCleanBackdropDocument('free-brush-backdrop');

    const created = applyMutation(doc, {
      type: 'realm:create',
      realm: {
        id: 'realm_painted',
        name: '海蓝联邦',
        type: 'federation',
        color: '#4A7C9B',
        labelAnchor: [800, 500],
        source: 'manual',
      },
    });
    doc = created.document;

    // Brush-paint a 130-unit radius disc right in the middle of pure ocean cells
    const painted = applyMutation(doc, {
      type: 'territory:transfer',
      targetRealmId: 'realm_painted',
      center: [800, 500],
      radius: 130,
    });
    doc = painted.document;
    const paintedScene = buildRenderScene(doc);
    const paintedRealm = paintedScene.realms.find((r) => r.id === 'realm_painted');

    expect(paintedRealm).toBeDefined();
    expect(paintedRealm!.cellIds.length).toBeGreaterThan(5);
    expect(paintedRealm!.polygons.length).toBeGreaterThan(0);
    expect(paintedRealm!.area).toBeGreaterThan(1000);
    // Confirm painted cells are indeed non-land ocean cells!
    expect(paintedRealm!.cellIds.every((cid) => !paintedScene.cells[cid].isLand)).toBe(true);
    expect(validateDocument(doc).ok).toBe(true);

    // Verify renderer paints realms without clipping them away on a landless backdrop canvas
    const spyCtx = createMinimalRenderSpyCtx();
    const vp: ViewportTransform = {
      tx: 0,
      ty: 0,
      scale: 1,
      viewportWidth: 1600,
      viewportHeight: 1000,
    };
    renderSceneToContext(
      spyCtx as unknown as CanvasRenderingContext2D,
      paintedScene,
      getThemeTokens('tracing-overlay'),
      {
        viewport: vp,
        visibility: {
          ...createDefaultLayerVisibility(),
          terrain: false,
          biomes: false,
          water: false,
          realms: true,
          settlements: false,
          routes: false,
          labels: false,
          annotations: false,
          grid: false,
          decorations: false,
        },
        backdropSource: {
          config: doc.view.backdrop!,
          overviewImage: { width: 4096, height: 2560 } as unknown as CanvasImageSource,
        },
      },
    );
    expect(spyCtx.fillCount).toBeGreaterThan(0);
    expect(spyCtx.strokeCount).toBeGreaterThan(0);

    // Erase a central core with targetRealmId: null
    const beforeCount = paintedRealm!.cellIds.length;
    const erasedPartial = applyMutation(doc, {
      type: 'territory:transfer',
      targetRealmId: null,
      center: [800, 500],
      radius: 65,
    });
    const afterPartialRealm = buildRenderScene(erasedPartial.document).realms.find(
      (r) => r.id === 'realm_painted',
    )!;
    expect(afterPartialRealm.cellIds.length).toBeLessThan(beforeCount);

    // Erase ALL remaining cells of the painted realm
    const erasedAll = applyMutation(erasedPartial.document, {
      type: 'territory:transfer',
      targetRealmId: null,
      fromRealmId: 'realm_painted',
    });
    const afterFullErase = buildRenderScene(erasedAll.document).realms.find(
      (r) => r.id === 'realm_painted',
    )!;
    expect(afterFullErase.cellIds).toHaveLength(0);
    expect(afterFullErase.polygons).toHaveLength(0);

    // Part B: Standard land+ocean map WITHOUT backdrop — allowAnyCanvas: true unlocks ocean painting
    let standardDoc = generateDocument('free-brush-standard-world', {
      template: 'single-continent',
      cellCount: 500,
      realmCount: 2,
    });
    const standardScene = buildRenderScene(standardDoc);
    const oceanCell = standardScene.cells.find((c) => !c.isLand)!;
    expect(oceanCell).toBeDefined();

    const targetRealmId = standardDoc.layers.realms[0].id;
    // Without allowAnyCanvas, ocean cell is blocked
    const blocked = applyMutation(standardDoc, {
      type: 'territory:transfer',
      targetRealmId,
      cellIds: [oceanCell.cellId],
    });
    expect(buildRenderScene(blocked.document).cells[oceanCell.cellId].realmId).toBeNull();

    // With allowAnyCanvas: true, ocean cell is painted and preserved through buildRenderScene
    const unlocked = applyMutation(standardDoc, {
      type: 'territory:transfer',
      targetRealmId,
      cellIds: [oceanCell.cellId],
      allowAnyCanvas: true,
    });
    standardDoc = unlocked.document;
    expect(buildRenderScene(standardDoc).cells[oceanCell.cellId].realmId).toBe(targetRealmId);
    expect(validateDocument(standardDoc).ok).toBe(true);

    // Eraser with allowAnyCanvas: true clears the painted ocean cell
    const clearedOcean = applyMutation(standardDoc, {
      type: 'territory:transfer',
      targetRealmId: null,
      cellIds: [oceanCell.cellId],
      allowAnyCanvas: true,
    });
    expect(buildRenderScene(clearedOcean.document).cells[oceanCell.cellId].realmId).toBeNull();
  });

  it('realm:addPolygon supports non-convex interior labelAnchor, Chaikin smoothing, exclaves, holes, realm:clearCustomGeometry, and lossless mapDocumentToBaseMap export', () => {
    let doc = createCleanBackdropDocument('custom-poly-exclaves');

    // Create a realm and a settlement positioned inside a future exclave
    doc = applyMutation(doc, {
      type: 'world:batch',
      mutations: [
        {
          type: 'realm:create',
          realm: {
            id: 'realm_crescent',
            name: '新月群岛同盟',
            type: 'republic',
            color: '#C99746',
            labelAnchor: [500, 500],
            source: 'manual',
            allowAnyCanvas: true,
          },
        },
        {
          type: 'settlement:create',
          settlement: {
            id: 'settle_exclave_port',
            name: '飞地星港',
            kind: 'port',
            status: 'thriving',
            position: [1200, 300],
            realmId: null,
            importance: 4,
            source: 'manual',
          },
        },
      ],
    }).document;

    // 1. Add a strongly NON-CONVEX U-shaped polygon whose bbox center (400, 450) lies OUTSIDE the shape!
    const uShapeRing: Vec2[] = [
      [200, 200],
      [600, 200],
      [600, 700],
      [500, 700],
      [500, 300],
      [300, 300],
      [300, 700],
      [200, 700],
    ];
    // Confirm naive bbox center (400, 450) is NOT inside the U-shape
    const closedU = [...uShapeRing, uShapeRing[0]];
    expect(pointInPolygonWithHoles([400, 450], [closedU])).toBe(false);

    const afterU = applyMutation(doc, {
      type: 'realm:addPolygon',
      realmId: 'realm_crescent',
      ring: uShapeRing,
      mode: 'append',
      smoothPasses: 0,
    });
    doc = afterU.document;
    const sceneAfterU = buildRenderScene(doc);
    const realmAfterU = sceneAfterU.realms.find((r) => r.id === 'realm_crescent')!;

    expect(realmAfterU.polygons).toHaveLength(1);
    const outerRingU = realmAfterU.polygons[0][0];
    // Ring must be explicitly closed
    expect(outerRingU[0]).toEqual(outerRingU[outerRingU.length - 1]);
    // labelAnchor MUST lie strictly inside the non-convex U-shape (never floating in the bay!)
    expect(pointInPolygonWithHoles(realmAfterU.labelAnchor, realmAfterU.polygons[0])).toBe(true);
    expect(validateDocument(doc).ok).toBe(true);

    // 2. Append a disconnected exclave (飞地) with smoothPasses: 1 and an interior hole
    const exclaveRing: Vec2[] = [
      [1080, 200],
      [1340, 200],
      [1340, 420],
      [1080, 420],
    ];
    const exclaveHole: Vec2[] = [
      [1260, 250],
      [1300, 250],
      [1300, 290],
      [1260, 290],
    ];

    const afterExclave = applyMutation(doc, {
      type: 'realm:addPolygon',
      realmId: 'realm_crescent',
      ring: exclaveRing,
      holes: [exclaveHole],
      mode: 'append',
      smoothPasses: 1,
      updateSettlements: true,
    });
    doc = afterExclave.document;
    const sceneAfterExclave = buildRenderScene(doc);
    const realmAfterExclave = sceneAfterExclave.realms.find((r) => r.id === 'realm_crescent')!;

    expect(doc.layers.realms[0].geometry?.type).toBe('MultiPolygon');
    expect(realmAfterExclave.polygons).toHaveLength(2);
    // Chaikin smoothing (1 pass) doubles corners from 4 -> 8 distinct vertices + 1 closing vertex = 9
    const smoothedExclaveOuter = realmAfterExclave.polygons[1][0];
    expect(smoothedExclaveOuter[0]).toEqual(smoothedExclaveOuter[smoothedExclaveOuter.length - 1]);
    expect(smoothedExclaveOuter.length).toBeGreaterThan(5);
    // Hole ring is preserved inside the exclave polygon
    expect(realmAfterExclave.polygons[1]).toHaveLength(2);
    // Settlement inside exclave automatically inherited realm ownership
    expect(
      doc.layers.settlements.find((s) => s.id === 'settle_exclave_port')?.realmId,
    ).toBe('realm_crescent');
    expect(validateDocument(doc).ok).toBe(true);

    // 3. Lossless WorldLoom BaseMapDocument export via untouched src/bridge/converter.ts
    const baseMap = mapDocumentToBaseMap(doc, sceneAfterExclave);
    const baseMapValidation = validateBaseMapDocument(baseMap);
    expect(baseMapValidation.ok).toBe(true);

    const expectedRegionId = makeRealmRegionId('realm_crescent');
    const exportedRegion = baseMap.regions.find((r) => r.regionId === expectedRegionId);
    expect(exportedRegion).toBeDefined();
    expect(exportedRegion!.name).toBe('新月群岛同盟');
    expect(exportedRegion!.center).toEqual(realmAfterExclave.labelAnchor);

    expect(isWmsBaseMapGeometry(baseMap.geometry)).toBe(true);
    if (!isWmsBaseMapGeometry(baseMap.geometry)) return;
    const exportedGeom = baseMap.geometry.regionGeometries[expectedRegionId];
    expect(exportedGeom).toBeDefined();
    expect(exportedGeom.polygons).toHaveLength(2);
    // Both outer polygon and smoothed exclave + hole exported with closed rings
    expect(exportedGeom.polygons[0][0][0]).toEqual(
      exportedGeom.polygons[0][0][exportedGeom.polygons[0][0].length - 1],
    );
    expect(exportedGeom.polygons[1]).toHaveLength(2);

    // Full round-trip back via baseMapToMapDocument preserves both polygons intact
    const restoredDoc = baseMapToMapDocument(baseMap);
    const restoredScene = buildRenderScene(restoredDoc);
    const restoredRealm = restoredScene.realms.find((r) => r.id === 'realm_crescent');
    expect(restoredRealm?.polygons).toHaveLength(2);

    // 4. realm:clearCustomGeometry removes single exclave by index, then clears all geometry
    const afterRemoveExclave = applyMutation(doc, {
      type: 'realm:clearCustomGeometry',
      realmId: 'realm_crescent',
      polygonIndex: 1,
    });
    const sceneAfterRemoveExclave = buildRenderScene(afterRemoveExclave.document);
    expect(
      sceneAfterRemoveExclave.realms.find((r) => r.id === 'realm_crescent')?.polygons,
    ).toHaveLength(1);

    const afterClearAll = applyMutation(afterRemoveExclave.document, {
      type: 'realm:clearCustomGeometry',
      realmId: 'realm_crescent',
    });
    const clearedDoc = afterClearAll.document;
    const clearedScene = buildRenderScene(clearedDoc);
    expect(clearedDoc.layers.realms[0].geometry).toBeUndefined();
    expect(clearedScene.realms.find((r) => r.id === 'realm_crescent')?.polygons).toHaveLength(0);
    expect(validateDocument(clearedDoc).ok).toBe(true);
  });
});
