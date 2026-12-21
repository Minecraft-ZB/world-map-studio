/**
 * World Map Studio — Phase 5 Regression Tests:
 * Secondary Provinces, Meter-Level Scale & Two-Point Calibration,
 * On-Demand Settlement / Rural Street Generator, Smart Road Network,
 * Province LOD / SVG Export / Hit-Testing & Route Handle Overlay Model.
 *
 * 100% pure headless offline Node / Vitest tests — zero real browser DOM or network.
 */

import { describe, expect, it, vi } from 'vitest';
import { mapDocumentToBaseMap, validateBaseMapDocument } from '../../src/bridge';
import {
  SETTLEMENT_STREET_GENERATOR_ID,
  STREET_LAYOUT_EXTENSION_KEY,
  applyMutation,
  buildRenderScene,
  computeScaleFromTotalWidth,
  computeScaleFromTwoPoints,
  computeTotalMapMetrics,
  createAtlasManifest,
  createUndoManager,
  exportAtlasNodesToBaseMaps,
  generateDocument,
  generateSettlementStreetMap,
  getMapGenerator,
  getSettlementMetersPerUnit,
  hitTest,
  listMapGenerators,
  materializeChildNode,
  planSmartRoadNetwork,
  resolveStreetStyle,
  signedRingArea,
} from '../../src/engine';
import {
  pointInPolygon,
  pointInPolygonWithHoles,
  pointToSegmentDistance,
  polygonArea,
  stripClosingDuplicate,
} from '../../src/engine/geometry';
import {
  buildInteractiveOverlayModel,
  computeScaleBarMetrics,
  exportToSvg,
  formatScaleArea,
  formatScaleDistance,
  renderProvincesToContext,
  renderSceneToContext,
  worldToScreen,
} from '../../src/renderer';
import {
  createDefaultLayerVisibility,
  validateDocument,
  type BoundaryAnchor,
  type MapDocumentV1,
  type Vec2,
  type ViewportTransform,
} from '../../src/schema';
import { getThemeTokens } from '../../src/themes';

/* -------------------------------------------------------------------------- */
/* Helpers: Geometry Assertions & Mock Canvas 2D Context                      */
/* -------------------------------------------------------------------------- */

function makeRectCW(x0: number, y0: number, x1: number, y1: number): Vec2[] {
  return [
    [x0, y0],
    [x1, y0],
    [x1, y1],
    [x0, y1],
    [x0, y0],
  ];
}

function makeRectCCW(x0: number, y0: number, x1: number, y1: number): Vec2[] {
  return [
    [x0, y0],
    [x0, y1],
    [x1, y1],
    [x1, y0],
    [x0, y0],
  ];
}

function isClosedRing(ring: readonly Vec2[]): boolean {
  if (ring.length < 4) return false;
  const first = ring[0];
  const last = ring[ring.length - 1];
  return Math.abs(first[0] - last[0]) <= 1e-6 && Math.abs(first[1] - last[1]) <= 1e-6;
}

function cross2(a: Vec2, b: Vec2, c: Vec2): number {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function segmentsProperlyIntersect(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  const eps = 1e-6;
  const d1 = cross2(a, b, c);
  const d2 = cross2(a, b, d);
  const d3 = cross2(c, d, a);
  const d4 = cross2(c, d, b);
  return (
    ((d1 > eps && d2 < -eps) || (d1 < -eps && d2 > eps)) &&
    ((d3 > eps && d4 < -eps) || (d3 < -eps && d4 > eps))
  );
}

function hasRingSelfIntersection(ring: readonly Vec2[]): boolean {
  const openLen = isClosedRing(ring) ? ring.length - 1 : ring.length;
  if (openLen < 4) return false;
  for (let i = 0; i < openLen; i += 1) {
    const a1 = ring[i];
    const a2 = ring[(i + 1) % openLen];
    for (let j = i + 2; j < openLen; j += 1) {
      if (i === 0 && j === openLen - 1) continue;
      const b1 = ring[j];
      const b2 = ring[(j + 1) % openLen];
      if (segmentsProperlyIntersect(a1, a2, b1, b2)) {
        return true;
      }
    }
  }
  return false;
}

function minDistanceToClosedRing(point: Vec2, closedRing: readonly Vec2[]): number {
  const open = stripClosingDuplicate(closedRing);
  let minD = Infinity;
  for (let i = 0; i < open.length; i += 1) {
    const d = pointToSegmentDistance(point, open[i], open[(i + 1) % open.length]);
    if (d < minD) minD = d;
  }
  return minD;
}

function angularDifference(a: number, b: number): number {
  let d = Math.abs(a - b) % (Math.PI * 2);
  if (d > Math.PI) d = Math.PI * 2 - d;
  return d;
}

function sampleMultiPolygonOverlapCount(
  polysA: readonly Vec2[][][],
  polysB: readonly Vec2[][][],
  bounds: [number, number, number, number],
  step = 5,
): number {
  let overlap = 0;
  for (let x = bounds[0]; x <= bounds[2]; x += step) {
    for (let y = bounds[1]; y <= bounds[3]; y += step) {
      const pt: Vec2 = [x + 0.37, y + 0.41];
      const inA = polysA.some((p) => pointInPolygonWithHoles(pt, p));
      if (!inA) continue;
      const inB = polysB.some((p) => pointInPolygonWithHoles(pt, p));
      if (inB) overlap += 1;
    }
  }
  return overlap;
}

interface RecordedCanvasCalls {
  fills: Array<string | undefined>;
  dashes: number[][];
  fillTexts: string[];
  strokes: number;
}

function createRecordingCanvasContext(): {
  ctx: CanvasRenderingContext2D;
  calls: RecordedCanvasCalls;
} {
  const calls: RecordedCanvasCalls = {
    fills: [],
    dashes: [],
    fillTexts: [],
    strokes: 0,
  };

  const fakeGrad = { addColorStop: vi.fn() };
  const ctx = {
    save: vi.fn(),
    restore: vi.fn(),
    translate: vi.fn(),
    scale: vi.fn(),
    rotate: vi.fn(),
    beginPath: vi.fn(),
    closePath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    quadraticCurveTo: vi.fn(),
    bezierCurveTo: vi.fn(),
    arc: vi.fn(),
    rect: vi.fn(),
    clip: vi.fn(),
    fill: vi.fn((rule?: CanvasFillRule | Path2D) => {
      calls.fills.push(typeof rule === 'string' ? rule : undefined);
    }),
    stroke: vi.fn(() => {
      calls.strokes += 1;
    }),
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    clearRect: vi.fn(),
    setLineDash: vi.fn((dash: number[]) => {
      calls.dashes.push([...dash]);
    }),
    getLineDash: vi.fn(() => []),
    createRadialGradient: vi.fn(() => fakeGrad),
    createLinearGradient: vi.fn(() => fakeGrad),
    createPattern: vi.fn(() => null),
    drawImage: vi.fn(),
    measureText: vi.fn((text: string) => ({ width: text.length * 8 })),
    fillText: vi.fn((text: string) => {
      calls.fillTexts.push(text);
    }),
    strokeText: vi.fn(),
    fillStyle: '#000000',
    strokeStyle: '#000000',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    globalAlpha: 1,
    font: '12px sans-serif',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    imageSmoothingEnabled: true,
    imageSmoothingQuality: 'high',
  } as unknown as CanvasRenderingContext2D;

  return { ctx, calls };
}

function createCleanBackdropDoc(seed = 'phase5-backdrop'): MapDocumentV1 {
  const doc = generateDocument(seed, {
    template: 'blank-ocean',
    cellCount: 360,
    realmCount: 0,
    settlementDensity: 0,
  });
  doc.view.themeId = 'tracing-overlay';
  doc.view.backdrop = {
    assetId: 'bd_phase5_test',
    hash: 'd'.repeat(64),
    mimeType: 'image/png',
    width: 4000,
    height: 2500,
    byteSize: 2_400_000,
    opacity: 1,
    brightness: 1,
    bounds: [0, 0, 1600, 1000],
  };
  return doc;
}

/* -------------------------------------------------------------------------- */
/* 1. On-Demand Settlement & Rural Street Generator (`settlement-street`)     */
/* -------------------------------------------------------------------------- */

describe('Phase 5 ①: On-Demand Settlement & Rural Street Generator (settlement-street)', () => {
  it('registers settlement-street plugin and generates deterministic walled_city for capital, city, and fortress with anchor-aligned gates and meter scale', () => {
    const registeredIds = listMapGenerators().map((p) => p.id);
    expect(registeredIds).toContain(SETTLEMENT_STREET_GENERATOR_ID);
    const plugin = getMapGenerator(SETTLEMENT_STREET_GENERATOR_ID);
    expect(plugin).toBeDefined();

    const width = 1600;
    const height = 1000;
    const center: Vec2 = [width * 0.5, height * 0.5];

    const externalAnchors: BoundaryAnchor[] = [
      {
        id: 'ba_east_road',
        edge: 'east',
        edgeOffset: 0.45,
        position: [width, height * 0.45],
        angleRad: Math.atan2(height * 0.45 - center[1], width - center[0]),
        kind: 'road',
        label: '→ 东门大道 · 往银月城',
        targetName: '银月城',
      },
      {
        id: 'ba_south_rail',
        edge: 'south',
        edgeOffset: 0.52,
        position: [width * 0.52, height],
        angleRad: Math.atan2(height - center[1], width * 0.52 - center[0]),
        kind: 'railway',
        label: '↓ 南线铁道 · 往翡翠港',
        targetName: '翡翠港',
      },
      {
        id: 'ba_north_road',
        edge: 'north',
        edgeOffset: 0.35,
        position: [width * 0.35, 0],
        angleRad: Math.atan2(0 - center[1], width * 0.35 - center[0]),
        kind: 'road',
        label: '↑ 北门大道 · 往霜狼堡',
        targetName: '霜狼堡',
      },
      {
        id: 'ba_west_sea',
        edge: 'west',
        edgeOffset: 0.62,
        position: [0, height * 0.62],
        angleRad: Math.atan2(height * 0.62 - center[1], 0 - center[0]),
        kind: 'sea_lane',
        label: '⚓ 西港水门 · 往群岛',
        targetName: '群岛',
      },
    ];

    for (const kind of ['capital', 'city', 'fortress'] as const) {
      expect(resolveStreetStyle(kind)).toBe('walled_city');

      const docA = generateSettlementStreetMap({
        seed: `walled-${kind}-seed-01`,
        title: `测试${kind}城`,
        settlementKind: kind,
        scaleKind: 'settlement',
        boundaryAnchors: externalAnchors,
        childBounds: { width, height },
      });
      const docB = plugin!.generate({
        seed: `walled-${kind}-seed-01`,
        title: `测试${kind}城`,
        settlementKind: kind,
        scaleKind: 'settlement',
        boundaryAnchors: externalAnchors,
        childBounds: { width, height },
      });
      const docDiffSeed = generateSettlementStreetMap({
        seed: `walled-${kind}-seed-99`,
        title: `测试${kind}城`,
        settlementKind: kind,
        scaleKind: 'settlement',
        boundaryAnchors: externalAnchors,
        childBounds: { width, height },
      });

      expect(validateDocument(docA).ok).toBe(true);
      expect(docA.coordinateSystem.scale.units).toBe('m');
      expect(docA.coordinateSystem.scale.unitsPerLogicalUnit).toBe(
        getSettlementMetersPerUnit(kind, 'settlement'),
      );
      expect(docA.extensionsUsed).toContain(STREET_LAYOUT_EXTENSION_KEY);

      const sceneA = buildRenderScene(docA);
      const sceneB = buildRenderScene(docB);
      const sceneDiff = buildRenderScene(docDiffSeed);

      // 100% deterministic reproduction for identical seed; distinct for different seed
      expect(sceneA.streetLayout).toEqual(sceneB.streetLayout);
      expect(docA.layers.routes).toEqual(docB.layers.routes);
      expect(docA.layers.settlements).toEqual(docB.layers.settlements);
      expect(sceneA.streetLayout?.wall?.outerRing).not.toEqual(
        sceneDiff.streetLayout?.wall?.outerRing,
      );

      const layout = sceneA.streetLayout!;
      expect(layout.style).toBe('walled_city');
      expect(layout.settlementKind).toBe(kind);

      // Outer city wall ring & gates precisely aligned with external boundaryAnchors
      expect(layout.wall).toBeDefined();
      expect(layout.wall!.outerRing.length).toBeGreaterThanOrEqual(9);
      expect(isClosedRing(layout.wall!.outerRing)).toBe(true);
      expect(signedRingArea(layout.wall!.outerRing)).toBeGreaterThan(0);
      expect(layout.wall!.thickness).toBeGreaterThan(0);

      for (const anchor of externalAnchors) {
        const matchedGate = layout.wall!.gates.find((g) => g.anchorId === anchor.id);
        expect(matchedGate, `missing gate for anchor ${anchor.id} (${kind})`).toBeDefined();

        const expectedGateKind =
          anchor.kind === 'railway'
            ? 'rail_gate'
            : anchor.kind === 'sea_lane'
              ? 'harbor_gate'
              : 'gate';
        expect(matchedGate!.kind).toBe(expectedGateKind);

        // Gate sits directly on the outer wall ring
        expect(minDistanceToClosedRing(matchedGate!.position, layout.wall!.outerRing)).toBeLessThan(
          0.5,
        );

        // Gate bearing from city center aligns precisely with the external anchor bearing
        const anchorBearing = Math.atan2(
          anchor.position[1] - center[1],
          anchor.position[0] - center[0],
        );
        const gateBearing = Math.atan2(
          matchedGate!.position[1] - center[1],
          matchedGate!.position[0] - center[0],
        );
        expect(angularDifference(anchorBearing, gateBearing)).toBeLessThan(0.03);
      }

      // Arterials, streets/alleys, and zoned blocks with building footprints
      expect(layout.streets.some((s) => s.kind === 'arterial')).toBe(true);
      expect(layout.streets.some((s) => s.kind === 'rail')).toBe(true);
      expect(layout.streets.some((s) => s.kind === 'street' || s.kind === 'alley')).toBe(true);

      const totalBuildings = layout.blocks.reduce((sum, blk) => sum + blk.buildings.length, 0);
      expect(layout.blocks.length).toBeGreaterThanOrEqual(5);
      expect(totalBuildings).toBeGreaterThan(20);
      expect(layout.blocks.some((b) => b.kind === 'core')).toBe(true);
      expect(layout.blocks.some((b) => b.kind === 'residential')).toBe(true);
      for (const blk of layout.blocks) {
        for (const bldg of blk.buildings) {
          expect(bldg.polygon.length).toBeGreaterThanOrEqual(4);
          expect(isClosedRing(bldg.polygon)).toBe(true);
          expect([1, 2, 3]).toContain(bldg.heightTier);
        }
      }
    }
  });

  it('generates port_city for port settlements with harbor water and projecting piers aligned to maritime anchors', () => {
    expect(resolveStreetStyle('port')).toBe('port_city');

    const width = 1600;
    const height = 1000;
    const seaAnchorEast: BoundaryAnchor = {
      id: 'ba_port_sea_east',
      edge: 'east',
      edgeOffset: 0.48,
      position: [width, height * 0.48],
      angleRad: 0,
      kind: 'sea_lane',
      label: '⚓ 东港码头 · 往黄金岛',
      targetName: '黄金岛',
    };
    const roadAnchorWest: BoundaryAnchor = {
      id: 'ba_port_road_west',
      edge: 'west',
      edgeOffset: 0.5,
      position: [0, height * 0.5],
      angleRad: Math.PI,
      kind: 'road',
      label: '← 西门大道 · 往王城',
      targetName: '王城',
    };

    const doc = generateSettlementStreetMap({
      seed: 'port-harbor-seed-01',
      title: '翡翠海港',
      settlementKind: 'port',
      scaleKind: 'settlement',
      boundaryAnchors: [seaAnchorEast, roadAnchorWest],
      childBounds: { width, height },
    });

    expect(validateDocument(doc).ok).toBe(true);
    expect(doc.coordinateSystem.scale).toEqual({
      units: 'm',
      unitsPerLogicalUnit: getSettlementMetersPerUnit('port', 'settlement'),
    });

    const scene = buildRenderScene(doc);
    const layout = scene.streetLayout!;
    expect(layout.style).toBe('port_city');
    expect(layout.wall).toBeUndefined();

    const harbor = layout.waterFeatures.find((wf) => wf.kind === 'harbor');
    expect(harbor).toBeDefined();
    expect(harbor!.polygon.length).toBeGreaterThanOrEqual(10);
    expect(harbor!.piers).toBeDefined();
    expect(harbor!.piers!.length).toBeGreaterThanOrEqual(3);

    // Since seaAnchorEast is on the east edge, harbor & piers sit on the eastern half (x > width * 0.5)
    for (const pier of harbor!.piers!) {
      expect(isClosedRing(pier)).toBe(true);
      const avgX = pier.reduce((acc, p) => acc + p[0], 0) / pier.length;
      expect(avgX).toBeGreaterThan(width * 0.55);
    }

    // Sea lane route links the east maritime anchor directly to a pier dock landmark
    const seaRoute = doc.layers.routes.find((r) => r.kind === 'sea_lane');
    expect(seaRoute).toBeDefined();
    expect(seaRoute!.waypoints[0]).toEqual([width, height * 0.48]);
    expect(layout.blocks.some((b) => b.kind === 'dock')).toBe(true);
  });

  it('generates rural_village for village and town with STRICTLY NO WALL, curved dirt paths, cottages, and farm blocks', () => {
    for (const kind of ['village', 'town'] as const) {
      expect(resolveStreetStyle(kind)).toBe('rural_village');

      const doc = generateSettlementStreetMap({
        seed: `rural-${kind}-seed-42`,
        title: kind === 'village' ? '青溪村' : '红枫镇',
        settlementKind: kind,
        scaleKind: 'settlement',
        boundaryAnchors: [
          {
            id: 'ba_v_west',
            edge: 'west',
            edgeOffset: 0.42,
            position: [0, 420],
            angleRad: Math.PI,
            kind: 'road',
            label: '← 西向村道 · 往郡城',
            targetName: '郡城',
          },
        ],
      });

      expect(validateDocument(doc).ok).toBe(true);
      expect(doc.coordinateSystem.scale.units).toBe('m');
      expect(doc.coordinateSystem.scale.unitsPerLogicalUnit).toBe(
        getSettlementMetersPerUnit(kind, 'settlement'),
      );

      const scene = buildRenderScene(doc);
      const layout = scene.streetLayout!;
      expect(layout.style).toBe('rural_village');
      // STRICTLY NO WALL!
      expect(layout.wall).toBeUndefined();

      // Curved dirt paths
      const dirtPaths = layout.streets.filter((s) => s.kind === 'dirt_path');
      expect(dirtPaths.length).toBeGreaterThanOrEqual(3);
      expect(dirtPaths.some((s) => s.points.length >= 4)).toBe(true);

      // Residential cottage clusters
      const residentialBlocks = layout.blocks.filter((b) => b.kind === 'residential');
      const totalCottages = residentialBlocks.reduce((sum, b) => sum + b.buildings.length, 0);
      expect(residentialBlocks.length).toBeGreaterThanOrEqual(3);
      expect(totalCottages).toBeGreaterThan(0);

      // Patchwork agricultural farmland blocks (`kind === 'farm'`)
      const farmBlocks = layout.blocks.filter((b) => b.kind === 'farm');
      expect(farmBlocks.length).toBeGreaterThanOrEqual(4);
      for (const farm of farmBlocks) {
        expect(isClosedRing(farm.polygon)).toBe(true);
        expect(polygonArea(farm.polygon)).toBeGreaterThan(2000);
      }
    }
  });

  it('defaults materializeChildNode on settlements to settlement-street and passes WorldLoom BaseMapDocument validation with 0 breakage', () => {
    let parentDoc = generateDocument('atlas-settlement-drill-p5', {
      template: 'single-continent',
      cellCount: 700,
      realmCount: 2,
      settlementDensity: 0,
    });
    const setup = applyMutation(parentDoc, {
      type: 'world:batch',
      mutations: [
        {
          type: 'settlement:create',
          settlement: { id: 'stl_cap', name: '天都王城', kind: 'capital', position: [800, 500] },
        },
        {
          type: 'settlement:create',
          settlement: { id: 'stl_port', name: '白帆港', kind: 'port', position: [1220, 520] },
        },
        {
          type: 'settlement:create',
          settlement: { id: 'stl_vil', name: '麦浪村', kind: 'village', position: [540, 480] },
        },
        {
          type: 'route:create',
          route: {
            id: 'rt_cap_vil',
            name: '西郊官道',
            kind: 'road',
            fromId: 'stl_cap',
            toId: 'stl_vil',
            waypoints: [
              [800, 500],
              [670, 490],
              [540, 480],
            ],
          },
        },
        {
          type: 'route:create',
          route: {
            id: 'rt_cap_port',
            name: '王港铁道',
            kind: 'railway',
            fromId: 'stl_cap',
            toId: 'stl_port',
            waypoints: [
              [800, 500],
              [1010, 510],
              [1220, 520],
            ],
          },
        },
        {
          type: 'route:create',
          route: {
            id: 'rt_port_sea',
            name: '东海商航',
            kind: 'sea_lane',
            fromId: 'stl_port',
            waypoints: [
              [1220, 520],
              [1420, 520],
            ],
          },
        },
      ],
    });
    parentDoc = setup.document;
    const parentScene = setup.scene;
    let manifest = createAtlasManifest(parentDoc);

    const docsByNodeId: Record<string, MapDocumentV1> = {
      [manifest.rootNodeId]: parentDoc,
    };

    const expectations: Array<{
      id: string;
      pos: Vec2;
      expectedStyle: 'walled_city' | 'port_city' | 'rural_village';
      expectWall: boolean;
    }> = [
      { id: 'stl_cap', pos: [800, 500], expectedStyle: 'walled_city', expectWall: true },
      { id: 'stl_port', pos: [1220, 520], expectedStyle: 'port_city', expectWall: false },
      { id: 'stl_vil', pos: [540, 480], expectedStyle: 'rural_village', expectWall: false },
    ];

    for (const item of expectations) {
      // Omit `generatorId` so materializeChildNode resolves default `'settlement-street'`
      const res = materializeChildNode(manifest, parentDoc, parentScene, {
        parentNodeId: manifest.rootNodeId,
        anchorRef: { entityId: item.id, layer: 'settlements', position: item.pos },
      });
      manifest = res.manifest;
      docsByNodeId[res.node.nodeId] = res.document;

      expect(res.node.generatorId).toBe(SETTLEMENT_STREET_GENERATOR_ID);
      expect(res.document.coordinateSystem.scale.units).toBe('m');
      expect(validateDocument(res.document).ok).toBe(true);

      const childScene = buildRenderScene(res.document);
      expect(childScene.streetLayout?.style).toBe(item.expectedStyle);
      if (item.expectWall) {
        expect(childScene.streetLayout?.wall).toBeDefined();
        expect(childScene.streetLayout!.wall!.gates.length).toBeGreaterThanOrEqual(2);
      } else {
        expect(childScene.streetLayout?.wall).toBeUndefined();
      }

      // Direct WorldLoom bridge conversion & strict validation
      const baseMap = mapDocumentToBaseMap(res.document, childScene, {
        worldKey: res.node.worldKey,
      });
      expect(validateBaseMapDocument(baseMap).ok).toBe(true);
    }

    // Batch atlas export to BaseMapDocument[] also passes validation cleanly
    const exported = exportAtlasNodesToBaseMaps(manifest, docsByNodeId);
    expect(exported).toHaveLength(4);
    for (const bm of exported) {
      expect(validateBaseMapDocument(bm).ok).toBe(true);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 2. Secondary Provinces + LOD + SVG Export + Hit-Testing                    */
/* -------------------------------------------------------------------------- */

describe('Phase 5 ②: Secondary Provinces, Boolean Fusion, Realm Transfer, HitTest, LOD & SVG', () => {
  it('supports province CRUD, same-province boolean union, cross-province de-overlap, locked protection, realm transfer, and 1-step undo()', () => {
    let doc = createCleanBackdropDoc('phase5-provinces-crud');

    // Backward compatibility: legacy document missing layers.provinces & layerVisibility.provinces validates cleanly
    const legacyDoc = structuredClone(doc) as unknown as Record<string, unknown>;
    delete (legacyDoc.layers as Record<string, unknown>).provinces;
    delete ((legacyDoc.view as Record<string, unknown>).layerVisibility as Record<string, unknown>)
      .provinces;
    expect(validateDocument(legacyDoc).ok).toBe(true);

    // Seed two realms with custom polygons + two settlements
    const setup = applyMutation(doc, {
      type: 'world:batch',
      mutations: [
        {
          type: 'realm:create',
          realm: {
            id: 'realm_north',
            name: '北境王国',
            type: 'kingdom',
            color: '#4A7C9B',
            labelAnchor: [350, 350],
            allowAnyCanvas: true,
          },
        },
        {
          type: 'realm:addPolygon',
          realmId: 'realm_north',
          ring: makeRectCW(100, 100, 620, 560),
          mode: 'replace',
          subtractOthers: false,
        },
        {
          type: 'realm:create',
          realm: {
            id: 'realm_south',
            name: '南方联盟',
            type: 'republic',
            color: '#C85A53',
            labelAnchor: [850, 350],
            allowAnyCanvas: true,
          },
        },
        {
          type: 'realm:addPolygon',
          realmId: 'realm_south',
          ring: makeRectCW(620, 100, 1120, 560),
          mode: 'replace',
          subtractOthers: false,
        },
        {
          type: 'settlement:create',
          settlement: {
            id: 'stl_in_prov',
            name: '白河郡城',
            kind: 'city',
            position: [480, 320],
            realmId: 'realm_north',
          },
        },
        {
          type: 'settlement:create',
          settlement: {
            id: 'stl_stay_north',
            name: '霜原北堡',
            kind: 'fortress',
            position: [180, 200],
            realmId: 'realm_north',
          },
        },
      ],
    });
    doc = setup.document;

    // 1. province:create (with CCW input -> auto-normalized to CW outer ring)
    const createdA = applyMutation(doc, {
      type: 'province:create',
      province: {
        id: 'prov_white_river',
        name: '白河省',
        realmId: 'realm_north',
        polygons: [[makeRectCCW(360, 160, 620, 480)]],
        notes: '北境粮仓',
      },
    });
    doc = createdA.document;
    expect(validateDocument(doc).ok).toBe(true);
    const provA = doc.layers.provinces!.find((p) => p.id === 'prov_white_river')!;
    expect(provA).toBeDefined();
    expect(provA.polygons).toHaveLength(1);
    expect(signedRingArea(provA.polygons[0][0])).toBeGreaterThan(0);
    expect(pointInPolygon(provA.labelAnchor, provA.polygons[0][0])).toBe(true);

    // 2. province:update
    const updatedA = applyMutation(doc, {
      type: 'province:update',
      id: 'prov_white_river',
      patch: { name: '白河行省', notes: '北境核心粮仓' },
    });
    doc = updatedA.document;
    expect(doc.layers.provinces!.find((p) => p.id === 'prov_white_river')?.name).toBe('白河行省');
    expect(doc.layers.provinces!.find((p) => p.id === 'prov_white_river')?.notes).toBe(
      '北境核心粮仓',
    );

    // 3. Same-province overlapping addPolygon -> boolean union into single clean CW outer ring
    const fusedA = applyMutation(doc, {
      type: 'province:addPolygon',
      provinceId: 'prov_white_river',
      ring: makeRectCW(500, 220, 680, 440),
      mode: 'append',
    });
    doc = fusedA.document;
    const provAFused = doc.layers.provinces!.find((p) => p.id === 'prov_white_river')!;
    expect(provAFused.polygons).toHaveLength(1);
    expect(provAFused.polygons[0]).toHaveLength(1); // zero accidental interior holes
    expect(signedRingArea(provAFused.polygons[0][0])).toBeGreaterThan(0);
    expect(hasRingSelfIntersection(provAFused.polygons[0][0])).toBe(false);

    // 4. Cross-province de-overlap (subtractOthers default true) + locked protection
    const withNeighbors = applyMutation(doc, {
      type: 'world:batch',
      mutations: [
        {
          type: 'province:create',
          province: {
            id: 'prov_unlocked_nb',
            name: '赤岩行省',
            realmId: 'realm_south',
            polygons: [[makeRectCW(620, 160, 920, 480)]],
          },
        },
        {
          type: 'province:create',
          province: {
            id: 'prov_locked_nb',
            name: '圣盾特区',
            realmId: 'realm_south',
            polygons: [[makeRectCW(300, 120, 430, 260)]],
            locked: true,
          },
        },
      ],
    });
    doc = withNeighbors.document;
    const lockedBefore = structuredClone(
      doc.layers.provinces!.find((p) => p.id === 'prov_locked_nb')!.polygons,
    );

    // Expand prov_white_river over both prov_unlocked_nb and prov_locked_nb
    const claimed = applyMutation(doc, {
      type: 'province:addPolygon',
      provinceId: 'prov_white_river',
      ring: makeRectCW(340, 140, 760, 460),
      mode: 'append',
      // subtractOthers omitted -> defaults to true
    });
    doc = claimed.document;

    const whiteRiverAfter = doc.layers.provinces!.find((p) => p.id === 'prov_white_river')!;
    const unlockedAfter = doc.layers.provinces!.find((p) => p.id === 'prov_unlocked_nb')!;
    const lockedAfter = doc.layers.provinces!.find((p) => p.id === 'prov_locked_nb')!;

    // Seamless fit: overlap with unlocked neighbor drops to 0
    expect(
      sampleMultiPolygonOverlapCount(
        whiteRiverAfter.polygons,
        unlockedAfter.polygons,
        [300, 100, 950, 520],
        6,
      ),
    ).toBe(0);
    expect(unlockedAfter.polygons.length).toBeGreaterThan(0);
    expect(claimed.affectedEntityIds).toContain('prov_unlocked_nb');

    // Locked neighbor strictly protected!
    expect(lockedAfter.polygons).toEqual(lockedBefore);
    expect(claimed.affectedEntityIds).not.toContain('prov_locked_nb');

    // 5. province:transferRealm (syncs interior settlements + source/target realm geometry + 1-step undo)
    const undoManager = createUndoManager(doc, 20);
    const northAreaBefore = buildRenderScene(doc).realms.find((r) => r.id === 'realm_north')!.area;
    const southAreaBefore = buildRenderScene(doc).realms.find((r) => r.id === 'realm_south')!.area;
    const prevPoliticalRev = buildRenderScene(doc).politicalRevision ?? 0;

    const transferred = applyMutation(doc, {
      type: 'province:transferRealm',
      id: 'prov_white_river',
      targetRealmId: 'realm_south',
    });
    undoManager.push(transferred.document);

    const movedProv = transferred.document.layers.provinces!.find(
      (p) => p.id === 'prov_white_river',
    )!;
    expect(movedProv.realmId).toBe('realm_south');

    // Interior settlement transferred to realm_south; exterior settlement stays in realm_north
    expect(
      transferred.document.layers.settlements.find((s) => s.id === 'stl_in_prov')?.realmId,
    ).toBe('realm_south');
    expect(
      transferred.document.layers.settlements.find((s) => s.id === 'stl_stay_north')?.realmId,
    ).toBe('realm_north');

    // Realm geometries updated (north lost province area, south gained province area)
    const northAreaAfter = transferred.scene.realms.find((r) => r.id === 'realm_north')!.area;
    const southAreaAfter = transferred.scene.realms.find((r) => r.id === 'realm_south')!.area;
    expect(northAreaAfter).toBeLessThan(northAreaBefore - 10_000);
    expect(southAreaAfter).toBeGreaterThan(southAreaBefore + 10_000);
    expect(transferred.scene.politicalRevision ?? 0).toBeGreaterThan(prevPoliticalRev);

    // Single-step undo() completely rolls back province realmId, settlement realmId & realm geometries
    const reverted = undoManager.undo()!;
    expect(reverted).not.toBeNull();
    expect(
      reverted.layers.provinces!.find((p) => p.id === 'prov_white_river')?.realmId,
    ).toBe('realm_north');
    expect(reverted.layers.settlements.find((s) => s.id === 'stl_in_prov')?.realmId).toBe(
      'realm_north',
    );
    const revertedScene = buildRenderScene(reverted);
    expect(revertedScene.realms.find((r) => r.id === 'realm_north')!.area).toBeCloseTo(
      northAreaBefore,
      1,
    );
    expect(revertedScene.realms.find((r) => r.id === 'realm_south')!.area).toBeCloseTo(
      southAreaBefore,
      1,
    );

    // 6. province:remove
    const removed = applyMutation(reverted, {
      type: 'province:remove',
      id: 'prov_unlocked_nb',
    });
    expect(removed.document.layers.provinces!.some((p) => p.id === 'prov_unlocked_nb')).toBe(false);
    expect(removed.scene.provinces!.some((p) => p.id === 'prov_unlocked_nb')).toBe(false);
  });

  it('respects layerVisibility.provinces in hitTest, enforces LOD visibility at scale < 0.8 vs >= 0.8 in overlay/canvas, and exports SVG layer-provinces + layer-street-layout', () => {
    // Build a world scene with a realm + province + settlement for hitTest, LOD & SVG tests
    const base = generateDocument('phase5-lod-svg-hittest', {
      template: 'single-continent',
      cellCount: 600,
      realmCount: 2,
      settlementDensity: 0,
    });
    const realm0 = base.layers.realms[0];
    const landCell = buildRenderScene(base).cells.find((c) => c.isLand && c.realmId === realm0.id);
    const [cx, cy] = landCell ? landCell.center : [800, 500];

    const built = applyMutation(base, {
      type: 'world:batch',
      mutations: [
        {
          type: 'province:create',
          province: {
            id: 'prov_lod_test',
            name: '星辰行省',
            realmId: realm0.id,
            polygons: [[makeRectCW(cx - 120, cy - 90, cx + 120, cy + 90)]],
            labelAnchor: [cx, cy],
          },
        },
        {
          type: 'settlement:create',
          settlement: {
            id: 'stl_inside_prov',
            name: '星辰首府',
            kind: 'city',
            position: [cx + 70, cy + 45],
            realmId: realm0.id,
          },
        },
      ],
    });
    const doc = built.document;
    const scene = built.scene;
    const theme = getThemeTokens('parchment-fantasy');

    // 1. hitTest: respects layerVisibility.provinces & entity priority (settlement > province > realm)
    const hitProvVisible = hitTest(scene, [cx - 40, cy - 20], 14, [], {
      layerVisibility: { ...createDefaultLayerVisibility(), provinces: true },
    });
    expect(hitProvVisible.kind).toBe('province');
    expect(hitProvVisible.entityId).toBe('prov_lod_test');
    expect(hitProvVisible.layer).toBe('provinces');

    const hitSettlePriority = hitTest(scene, [cx + 70, cy + 45], 14, [], {
      layerVisibility: { ...createDefaultLayerVisibility(), provinces: true },
    });
    expect(hitSettlePriority.kind).toBe('settlement');
    expect(hitSettlePriority.entityId).toBe('stl_inside_prov');

    const hitProvHidden = hitTest(scene, [cx - 40, cy - 20], 14, [], {
      layerVisibility: { ...createDefaultLayerVisibility(), provinces: false },
    });
    expect(hitProvHidden.kind).not.toBe('province');
    expect(['realm', 'region', 'cell']).toContain(hitProvHidden.kind);

    // 2. Interactive overlay LOD: distant (scale < 0.8) hides province labels; region/detail (>= 0.8) reveals them
    const vpWorld: ViewportTransform = {
      tx: 0,
      ty: 0,
      scale: 0.5,
      viewportWidth: 1280,
      viewportHeight: 800,
    };
    const vpRegion: ViewportTransform = {
      tx: 640 - cx * 1.1,
      ty: 400 - cy * 1.1,
      scale: 1.1,
      viewportWidth: 1280,
      viewportHeight: 800,
    };
    const ovWorld = buildInteractiveOverlayModel(
      scene,
      theme,
      createDefaultLayerVisibility(),
      vpWorld,
    );
    expect(ovWorld.lodTier).toBe('world');
    expect(ovWorld.labels.some((l) => l.layer === 'provinces')).toBe(false);

    const ovRegion = buildInteractiveOverlayModel(
      scene,
      theme,
      createDefaultLayerVisibility(),
      vpRegion,
    );
    expect(ovRegion.lodTier).toBe('region');
    expect(
      ovRegion.labels.some(
        (l) => l.layer === 'provinces' && l.style === 'province' && l.text === '星辰行省',
      ),
    ).toBe(true);

    // Hidden provinces layer suppresses province label even at scale >= 0.8
    const ovHiddenProv = buildInteractiveOverlayModel(
      scene,
      theme,
      { ...createDefaultLayerVisibility(), provinces: false },
      vpRegion,
    );
    expect(ovHiddenProv.labels.some((l) => l.layer === 'provinces')).toBe(false);

    // 3. Canvas renderer LOD (`renderProvincesToContext` & `renderSceneToContext` with disableLodFiltering: false)
    const directWorld = createRecordingCanvasContext();
    renderProvincesToContext(directWorld.ctx, scene, theme, {
      lodTier: 'world',
      disableLodFiltering: false,
    });
    expect(directWorld.calls.fills).toHaveLength(0);
    expect(directWorld.calls.strokes).toBe(0);

    const directRegion = createRecordingCanvasContext();
    renderProvincesToContext(directRegion.ctx, scene, theme, {
      lodTier: 'region',
      disableLodFiltering: false,
    });
    expect(directRegion.calls.fills).toContain('nonzero');
    expect(directRegion.calls.fills).not.toContain('evenodd');
    expect(directRegion.calls.dashes.some((d) => d.length === 2 && d[0] > 0 && d[1] > 0)).toBe(
      true,
    );
    expect(directRegion.calls.strokes).toBeGreaterThan(0);

    // Full renderSceneToContext with interactive labels & LOD enabled
    const sceneWorldCtx = createRecordingCanvasContext();
    renderSceneToContext(sceneWorldCtx.ctx, scene, theme, {
      viewport: vpWorld,
      visibility: createDefaultLayerVisibility(),
      disableLodFiltering: false,
      renderInteractiveOnCanvas: true,
    });
    expect(sceneWorldCtx.calls.fillTexts.some((t) => t.includes('星辰行省'))).toBe(false);

    const sceneRegionCtx = createRecordingCanvasContext();
    renderSceneToContext(sceneRegionCtx.ctx, scene, theme, {
      viewport: vpRegion,
      visibility: createDefaultLayerVisibility(),
      disableLodFiltering: false,
      renderInteractiveOnCanvas: true,
    });
    // Note: province labels may be rendered character-by-character when letterSpacing > 0.15
    const joinedRegionText = sceneRegionCtx.calls.fillTexts.join('');
    expect(joinedRegionText).toContain('星辰行省');
    expect(
      sceneRegionCtx.calls.dashes.some((d) => d.length === 2 && Math.abs(d[0] - 6) < 3),
    ).toBe(true);

    // 4. SVG Export: <g id="layer-provinces"> with fill-rule="nonzero" + dashed stroke, zero evenodd
    const svg = exportToSvg(scene, doc, theme);
    expect(svg).toContain('<g id="layer-provinces">');
    expect(svg).toContain('data-province-id="prov_lod_test"');
    expect(svg).toContain('fill-rule="nonzero"');
    expect(svg).not.toContain('fill-rule="evenodd"');
    expect(svg).toContain('stroke-dasharray="6 4"');
    expect(svg).toContain('星辰行省');
    expect(svg).not.toContain('<script');
    expect(svg).not.toContain('<image');

    const svgHiddenProv = exportToSvg(scene, doc, theme, {
      layers: { provinces: false },
    });
    expect(svgHiddenProv).toContain('<g id="layer-provinces" display="none">');

    // 5. SVG Export on street layout child map outputs <g id="layer-street-layout">
    const streetDoc = generateSettlementStreetMap({
      seed: 'svg-street-export-01',
      title: '黄金王城',
      settlementKind: 'capital',
      scaleKind: 'settlement',
    });
    const streetScene = buildRenderScene(streetDoc);
    const streetSvg = exportToSvg(streetScene, streetDoc, theme);
    expect(streetSvg).toContain('<g id="layer-street-layout" data-street-style="walled_city">');
    expect(streetSvg).not.toContain('<script');
    expect(streetSvg).not.toContain('<image');
    expect(streetSvg).not.toContain('fill-rule="evenodd"');
  });
});

/* -------------------------------------------------------------------------- */
/* 3. Meter-Level Scale ('m'), Two-Point Calibration & Scale Bar Formatting   */
/* -------------------------------------------------------------------------- */

describe('Phase 5 ③: Meter Scale Unit (m), Two-Point Calibration & Smart Scale Bar Formatting', () => {
  it('computes scale accurately from total width, two points, and total map metrics, and handles scale:update 3 modes + undo()', () => {
    // Pure math helpers
    expect(computeScaleFromTotalWidth(4000, 1600)).toBeCloseTo(2.5, 6);
    expect(computeScaleFromTotalWidth(3200, 1600)).toBeCloseTo(2, 6);
    expect(computeScaleFromTotalWidth(0, 1600)).toBe(0);
    expect(computeScaleFromTotalWidth(-100, 1600)).toBe(0);
    expect(computeScaleFromTotalWidth(Number.NaN, 1600)).toBe(0);

    // 3-4-5 right triangle -> logical distance 500
    expect(computeScaleFromTwoPoints([100, 100], [400, 500], 1000)).toBeCloseTo(2, 6);
    expect(computeScaleFromTwoPoints([200, 200], [200, 200], 1000)).toBe(0);
    expect(computeScaleFromTwoPoints([0, 0], [100, 0], -50)).toBe(0);

    const mMetrics = computeTotalMapMetrics(1600, 1000, {
      units: 'm',
      unitsPerLogicalUnit: 2,
    });
    expect(mMetrics.totalWidth).toBe(3200);
    expect(mMetrics.totalHeight).toBe(2000);
    expect(mMetrics.totalArea).toBe(6_400_000);
    expect(mMetrics.metersPerUnit).toBe(2);
    expect(mMetrics.totalWidthMeters).toBe(3200);
    expect(mMetrics.totalHeightMeters).toBe(2000);
    expect(mMetrics.totalAreaKm2).toBeCloseTo(6.4, 6);

    const kmMetrics = computeTotalMapMetrics(1600, 1000, {
      units: 'km',
      unitsPerLogicalUnit: 2.5,
    });
    expect(kmMetrics.totalWidth).toBe(4000);
    expect(kmMetrics.totalHeight).toBe(2500);
    expect(kmMetrics.totalAreaKm2).toBeCloseTo(10_000_000, 2);

    // scale:update 3 modes + pure unit conversion + single-step undo()
    const baseDoc = generateDocument('phase5-scale-update', {
      template: 'blank-ocean',
      cellCount: 300,
      realmCount: 0,
      settlementDensity: 0,
    });
    const originalScale = structuredClone(baseDoc.coordinateSystem.scale);
    const undoManager = createUndoManager(baseDoc, 20);

    // Mode 1: Direct units + unitsPerLogicalUnit ('m')
    const mode1 = applyMutation(baseDoc, {
      type: 'scale:update',
      units: 'm',
      unitsPerLogicalUnit: 12,
    });
    expect(mode1.document.coordinateSystem.scale).toEqual({
      units: 'm',
      unitsPerLogicalUnit: 12,
    });
    expect(validateDocument(mode1.document).ok).toBe(true);
    undoManager.push(mode1.document);

    // Mode 2: totalWidth back-calculation (8000 m / 1600 logical = 5 m/unit)
    const mode2 = applyMutation(mode1.document, {
      type: 'scale:update',
      units: 'm',
      totalWidth: 8000,
    });
    expect(mode2.document.coordinateSystem.scale.units).toBe('m');
    expect(mode2.document.coordinateSystem.scale.unitsPerLogicalUnit).toBeCloseTo(5, 6);
    undoManager.push(mode2.document);

    // Mode 3: twoPointCalibration (dist = 500, realDistance = 1250 m -> 2.5 m/unit)
    const mode3 = applyMutation(mode2.document, {
      type: 'scale:update',
      twoPointCalibration: {
        pointA: [100, 100],
        pointB: [400, 500],
        realDistance: 1250,
        units: 'm',
      },
    });
    expect(mode3.document.coordinateSystem.scale.units).toBe('m');
    expect(mode3.document.coordinateSystem.scale.unitsPerLogicalUnit).toBeCloseTo(2.5, 6);
    undoManager.push(mode3.document);

    // Pure unit switch: 'm' -> 'km' keeps exact physical width (2.5 m -> 0.0025 km)
    const unitSwitch = applyMutation(mode3.document, {
      type: 'scale:update',
      units: 'km',
    });
    expect(unitSwitch.document.coordinateSystem.scale.units).toBe('km');
    expect(unitSwitch.document.coordinateSystem.scale.unitsPerLogicalUnit).toBeCloseTo(0.0025, 6);

    // Invalid calibration (coincident points) safely no-ops
    const noopInvalid = applyMutation(mode3.document, {
      type: 'scale:update',
      twoPointCalibration: {
        pointA: [50, 50],
        pointB: [50, 50],
        realDistance: 500,
        units: 'm',
      },
    });
    expect(noopInvalid.document.coordinateSystem.scale).toEqual(
      mode3.document.coordinateSystem.scale,
    );

    // Step-by-step undo restores each calibration cleanly back to original scale
    expect(undoManager.undo()!.coordinateSystem.scale.unitsPerLogicalUnit).toBeCloseTo(5, 6);
    expect(undoManager.undo()!.coordinateSystem.scale.unitsPerLogicalUnit).toBeCloseTo(12, 6);
    expect(undoManager.undo()!.coordinateSystem.scale).toEqual(originalScale);
  });

  it('formats meter/km scale bar intelligently (<1000m as m, >=1000m promoted to km, high-zoom km demoted to m, mi/leagues preserved)', () => {
    // 1. 'm' unit under 1000 m -> displays 'm'
    // maxLogical = 140 / 1 = 140 -> maxMeters = 280 -> nice step 250 m
    const barM = computeScaleBarMetrics(1, 2, 'm', 140);
    expect(barM.units).toBe('m');
    expect(barM.distance).toBe(250);
    expect(barM.label).toBe('250 m');
    expect(barM.halfLabel).toBe('125');

    // 2. 'm' unit >= 1000 m -> promotes cleanly to 'km'
    // maxLogical = 140 / 0.5 = 280 -> maxMeters = 280 * 15 = 4200 -> nice step 2500 m -> 2.5 km
    const barMPromote = computeScaleBarMetrics(0.5, 15, 'm', 140);
    expect(barMPromote.units).toBe('km');
    expect(barMPromote.distance).toBe(2.5);
    expect(barMPromote.label).toBe('2.5 km');
    expect(barMPromote.halfLabel).toBe('1.25');

    // Exact 1000 m boundary -> promotes to '1 km'
    const barExact1Km = computeScaleBarMetrics(1, 10, 'm', 100);
    expect(barExact1Km.units).toBe('km');
    expect(barExact1Km.distance).toBe(1);
    expect(barExact1Km.label).toBe('1 km');

    // 3. 'km' unit at deep zoom (< 1 km bar) -> demotes cleanly to 'm' (never '0.25 km')
    // maxLogical = 140 / 8 = 17.5 -> maxMeters = 17.5 * 20 = 350 m -> nice step 250 m
    const barKmDemote = computeScaleBarMetrics(8, 0.02, 'km', 140);
    expect(barKmDemote.units).toBe('m');
    expect(barKmDemote.distance).toBe(250);
    expect(barKmDemote.label).toBe('250 m');
    expect(barKmDemote.label).not.toContain('0.25 km');

    // 4. 'mi' and 'leagues' remain untouched
    const barMi = computeScaleBarMetrics(1, 2, 'mi', 140);
    expect(barMi.units).toBe('mi');
    expect(barMi.label).toBe('250 mi');

    const barLeagues = computeScaleBarMetrics(1, 1, 'leagues', 140);
    expect(barLeagues.units).toBe('leagues');
    expect(barLeagues.label).toBe('100 leagues');

    // 5. Standalone formatters
    expect(formatScaleDistance(500, 'm')).toBe('500 m');
    expect(formatScaleDistance(1500, 'm')).toBe('1.5 km');
    expect(formatScaleDistance(0.2, 'km')).toBe('200 m');
    expect(formatScaleArea(2_500_000, 'm')).toBe('2.5 km²');
    expect(formatScaleArea(0.005, 'km')).toBe('5000 m²');
  });
});

/* -------------------------------------------------------------------------- */
/* 4. Smart Road Network Planner & Selected Route Handle Overlay              */
/* -------------------------------------------------------------------------- */

describe('Phase 5 ④: Smart Road Network Completion, Route Waypoint Editing & Overlay Handles', () => {
  it('plans smart curved roads for isolated settlements and maritime sea lanes for ports, skipping existing pairs idempotently', () => {
    let doc = createCleanBackdropDoc('phase5-smart-road-net');
    const seeded = applyMutation(doc, {
      type: 'world:batch',
      mutations: [
        {
          type: 'settlement:create',
          settlement: { id: 's_a', name: '铁关城', kind: 'capital', position: [240, 260] },
        },
        {
          type: 'settlement:create',
          settlement: { id: 's_b', name: '白狼镇', kind: 'town', position: [520, 280] },
        },
        {
          type: 'settlement:create',
          settlement: { id: 's_c', name: '黑松村', kind: 'village', position: [380, 520] },
        },
        {
          type: 'settlement:create',
          settlement: { id: 's_p1', name: '西潮港', kind: 'port', position: [220, 740] },
        },
        {
          type: 'settlement:create',
          settlement: { id: 's_p2', name: '东汐港', kind: 'port', position: [860, 760] },
        },
        // Pre-existing route between s_a and s_b -> must be skipped!
        {
          type: 'route:create',
          route: {
            id: 'rt_existing_ab',
            name: '既有官道',
            kind: 'road',
            fromId: 's_a',
            toId: 's_b',
            waypoints: [
              [240, 260],
              [380, 250],
              [520, 280],
            ],
          },
        },
      ],
    });
    doc = seeded.document;
    const scene = seeded.scene;

    // 1. Plan smart roads with sea lanes enabled
    const plan = planSmartRoadNetwork(doc, scene, { includeSeaLanes: true });
    expect(plan.skippedExistingPairs).toBeGreaterThanOrEqual(1);
    expect(plan.routesToCreate.length).toBeGreaterThanOrEqual(4);

    // Must never duplicate existing pair (s_a, s_b)
    expect(
      plan.routesToCreate.some(
        (r) =>
          (r.fromId === 's_a' && r.toId === 's_b') ||
          (r.fromId === 's_b' && r.toId === 's_a'),
      ),
    ).toBe(false);

    // Must connect the coastal ports with a sea_lane
    expect(
      plan.routesToCreate.some(
        (r) =>
          r.kind === 'sea_lane' &&
          ((r.fromId === 's_p1' && r.toId === 's_p2') ||
            (r.fromId === 's_p2' && r.toId === 's_p1')),
      ),
    ).toBe(true);

    // Every planned route has >= 3 curved multi-point waypoints (not rigid 2-point lines)
    for (const r of plan.routesToCreate) {
      expect(r.waypoints).toBeDefined();
      expect(r.waypoints!.length).toBeGreaterThanOrEqual(3);
    }

    // 2. Apply planned routes & verify strict idempotency on second invocation
    const applied = applyMutation(doc, {
      type: 'world:batch',
      mutations: plan.routesToCreate.map((route) => ({ type: 'route:create', route })),
    });
    const secondPlan = planSmartRoadNetwork(applied.document, applied.scene, {
      includeSeaLanes: true,
    });
    expect(secondPlan.routesToCreate).toHaveLength(0);
    expect(secondPlan.skippedExistingPairs).toBeGreaterThanOrEqual(plan.routesToCreate.length + 1);

    // Verify all 5 settlements form a single connected component now
    const adj = new Map<string, Set<string>>();
    for (const s of applied.document.layers.settlements) adj.set(s.id, new Set());
    for (const r of applied.document.layers.routes) {
      if (r.fromId && r.toId) {
        adj.get(r.fromId)?.add(r.toId);
        adj.get(r.toId)?.add(r.fromId);
      }
    }
    const visited = new Set<string>(['s_a']);
    const queue = ['s_a'];
    while (queue.length > 0) {
      const u = queue.shift()!;
      for (const nb of adj.get(u) ?? []) {
        if (!visited.has(nb)) {
          visited.add(nb);
          queue.push(nb);
        }
      }
    }
    expect(visited.size).toBe(5);

    // 3. Respects includeSeaLanes: false
    const landOnlyPlan = planSmartRoadNetwork(doc, scene, { includeSeaLanes: false });
    expect(landOnlyPlan.routesToCreate.some((r) => r.kind === 'sea_lane')).toBe(false);
  });

  it('supports route:update vertex move/insert/delete and projects selectedRouteHandles respecting readonly, visibility, and < 295 SVG node budget', () => {
    const base = createCleanBackdropDoc('phase5-route-handles');
    const created = applyMutation(base, {
      type: 'route:create',
      route: {
        id: 'rt_edit_me',
        name: '山谷商路',
        kind: 'road',
        waypoints: [
          [200, 300],
          [320, 260],
          [332, 262], // Ultra-short 12px segment at scale=1 -> midpoint '+' omitted (< 28px)
          [520, 340],
        ],
      },
    });
    const undoManager = createUndoManager(created.document, 20);
    const theme = getThemeTokens('modern-atlas');
    const viewport: ViewportTransform = {
      tx: 0,
      ty: 0,
      scale: 1,
      viewportWidth: 1600,
      viewportHeight: 1000,
    };

    // 1. Overlay emits vertex & eligible midpoint handles when selected
    const ovSelected = buildInteractiveOverlayModel(
      created.scene,
      theme,
      createDefaultLayerVisibility(),
      viewport,
      { selectedEntityId: 'rt_edit_me' },
    );
    const handles = ovSelected.selectedRouteHandles ?? [];
    const vertices = handles.filter((h) => h.kind === 'vertex');
    const midpoints = handles.filter((h) => h.kind === 'midpoint');

    expect(vertices).toHaveLength(4);
    expect(vertices[0].isEndpoint).toBe(true);
    expect(vertices[1].isEndpoint).toBe(false);
    expect(vertices[2].isEndpoint).toBe(false);
    expect(vertices[3].isEndpoint).toBe(true);
    expect(vertices[1].screenPosition).toEqual(worldToScreen([320, 260], viewport));

    // Segments 0 (len ~126px) and 2 (len ~203px) get midpoint '+' handles; segment 1 (len ~12.2px < 28px) is skipped
    expect(midpoints.map((m) => m.index)).toEqual([0, 2]);
    expect(midpoints.every((m) => m.isEndpoint === false)).toBe(true);

    // 2. Suppressed when readonly === true or routes layer hidden
    const ovReadonly = buildInteractiveOverlayModel(
      created.scene,
      theme,
      createDefaultLayerVisibility(),
      viewport,
      { selectedEntityId: 'rt_edit_me', readonly: true },
    );
    expect(ovReadonly.selectedRouteHandles ?? []).toHaveLength(0);

    const ovHiddenRoutes = buildInteractiveOverlayModel(
      created.scene,
      theme,
      { ...createDefaultLayerVisibility(), routes: false },
      viewport,
      { selectedEntityId: 'rt_edit_me' },
    );
    expect(ovHiddenRoutes.selectedRouteHandles ?? []).toHaveLength(0);

    // 3. route:update move vertex, insert midpoint, delete interior vertex + undo
    const moved = applyMutation(created.document, {
      type: 'route:update',
      id: 'rt_edit_me',
      patch: {
        waypoints: [
          [200, 300],
          [325, 220], // moved
          [332, 262],
          [520, 340],
        ],
      },
    });
    undoManager.push(moved.document);
    expect(moved.scene.routes[0].waypoints[1]).toEqual([325, 220]);

    const inserted = applyMutation(moved.document, {
      type: 'route:update',
      id: 'rt_edit_me',
      patch: {
        waypoints: [
          [200, 300],
          [262.5, 260], // inserted midpoint
          [325, 220],
          [332, 262],
          [520, 340],
        ],
      },
    });
    undoManager.push(inserted.document);
    expect(inserted.scene.routes[0].waypoints).toHaveLength(5);

    const deleted = applyMutation(inserted.document, {
      type: 'route:update',
      id: 'rt_edit_me',
      patch: {
        waypoints: [
          [200, 300],
          [262.5, 260],
          [325, 220],
          [520, 340],
        ],
      },
    });
    undoManager.push(deleted.document);
    expect(deleted.scene.routes[0].waypoints).toHaveLength(4);
    expect(undoManager.undo()!.layers.routes[0].waypoints).toHaveLength(5);

    // 4. Ultra-long route (360 waypoints) stays strictly under < 295 SVG node budget
    const ultraLongWaypoints: Vec2[] = [];
    for (let i = 0; i < 360; i += 1) {
      ultraLongWaypoints.push([
        40 + (i / 359) * 1500,
        500 + Math.sin(i * 0.25) * 180,
      ]);
    }
    const longRes = applyMutation(base, {
      type: 'route:create',
      route: {
        id: 'rt_ultra_long',
        name: '万里丝绸古道',
        kind: 'road',
        waypoints: ultraLongWaypoints,
      },
    });
    const ovLong = buildInteractiveOverlayModel(
      longRes.scene,
      theme,
      createDefaultLayerVisibility(),
      viewport,
      { selectedEntityId: 'rt_ultra_long' },
    );
    expect(ovLong.nodeCount).toBeLessThan(295);
    expect((ovLong.selectedRouteHandles ?? []).length).toBeGreaterThan(0);
    expect((ovLong.selectedRouteHandles ?? []).length).toBeLessThan(295);
  });
});
