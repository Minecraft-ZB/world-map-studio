import { describe, expect, it } from 'vitest';
import { validateBaseMapDocument } from '../../src/bridge';
import {
  BATHYMETRY_ZONE_THRESHOLDS,
  applyMutation,
  buildRenderScene,
  classifyBathymetry,
  computeBoundaryAnchors,
  createAtlasManifest,
  ensureNodeStub,
  exportAtlasNodesToBaseMaps,
  generateDocument,
  getMapGenerator,
  getNodeBreadcrumb,
  hitTest,
  listMapGenerators,
  listMaterializedNodes,
  materializeChildNode,
  registerMapGenerator,
  type MapGeneratorPlugin,
} from '../../src/engine';
import {
  ALL_Z_LAYER_KINDS,
  ATLAS_MANIFEST_FORMAT,
  createDefaultBuildingZLayers,
  createDefaultWorldZLayers,
  validateAtlasManifest,
  validateDocument,
  type BathymetryZone,
  type MapDocumentV1,
} from '../../src/schema';

/* -------------------------------------------------------------------------- */
/* Phase 2 Suite ③: Infinite Recursive Atlas Tree + Anchors + BaseMap Export  */
/* -------------------------------------------------------------------------- */

describe('Phase 2 ③: Infinite Recursive Atlas Tree, Boundary Anchors & WorldLoom BaseMap Mapping', () => {
  it('registers all 4 built-in MapGeneratorPlugins and allows custom plugin registration', () => {
    const builtInIds = listMapGenerators().map((p) => p.id);
    expect(builtInIds).toEqual(
      expect.arrayContaining([
        'procedural-world',
        'blank-ocean',
        'image-backdrop',
        'child-skeleton',
      ]),
    );
    expect(getMapGenerator('procedural-world')).toBeDefined();
    expect(getMapGenerator('blank-ocean')).toBeDefined();
    expect(getMapGenerator('image-backdrop')).toBeDefined();
    expect(getMapGenerator('child-skeleton')).toBeDefined();

    const customPlugin: MapGeneratorPlugin = {
      id: 'test-custom-oasis',
      label: '测试自定义绿洲生成器',
      supportedScales: ['region', 'settlement'],
      supportedZKinds: ['surface'],
      defaultParams: { template: 'blank-ocean' },
      generate(ctx) {
        return generateDocument(ctx.seed, {
          template: 'blank-ocean',
          cellCount: 400,
          realmCount: 0,
        });
      },
    };
    registerMapGenerator(customPlugin);
    expect(getMapGenerator('test-custom-oasis')?.label).toBe('测试自定义绿洲生成器');
  });

  it('supports 3-level lazy stub -> materialized recursion, boundary anchor projection, and BaseMapDocument[] export', () => {
    // 1. Build root world with a central hub settlement & 4 radiating routes (E road, S railway, N air_lane, W sea_lane)
    let rootDoc = generateDocument('atlas-tree-root-p2', {
      template: 'single-continent',
      cellCount: 900,
      realmCount: 3,
    });
    const setupRes = applyMutation(rootDoc, {
      type: 'world:batch',
      mutations: [
        {
          type: 'settlement:create',
          settlement: {
            id: 'stl_hub',
            name: '天枢枢纽城',
            kind: 'capital',
            position: [800, 500],
          },
        },
        {
          type: 'settlement:create',
          settlement: {
            id: 'stl_east',
            name: '东关驿',
            kind: 'city',
            position: [1240, 500],
          },
        },
        {
          type: 'settlement:create',
          settlement: {
            id: 'stl_south',
            name: '南铁站',
            kind: 'town',
            position: [800, 860],
          },
        },
        {
          type: 'settlement:create',
          settlement: {
            id: 'stl_north',
            name: '北穹空港',
            kind: 'airport',
            position: [800, 130],
          },
        },
        {
          type: 'settlement:create',
          settlement: {
            id: 'stl_west',
            name: '西海良港',
            kind: 'port',
            position: [340, 500],
          },
        },
        {
          type: 'route:create',
          route: {
            id: 'rt_east_road',
            name: '东驰官道',
            kind: 'road',
            fromId: 'stl_hub',
            toId: 'stl_east',
            waypoints: [
              [800, 500],
              [1020, 500],
              [1240, 500],
            ],
          },
        },
        {
          type: 'route:create',
          route: {
            id: 'rt_south_rail',
            name: '南贯铁道',
            kind: 'railway',
            fromId: 'stl_hub',
            toId: 'stl_south',
            waypoints: [
              [800, 500],
              [800, 680],
              [800, 860],
            ],
          },
        },
        {
          type: 'route:create',
          route: {
            id: 'rt_north_air',
            name: '北穹航线',
            kind: 'air_lane',
            fromId: 'stl_hub',
            toId: 'stl_north',
            waypoints: [
              [800, 500],
              [800, 315],
              [800, 130],
            ],
          },
        },
        {
          type: 'route:create',
          route: {
            id: 'rt_west_sea',
            name: '西海航道',
            kind: 'sea_lane',
            fromId: 'stl_hub',
            toId: 'stl_west',
            waypoints: [
              [800, 500],
              [570, 500],
              [340, 500],
            ],
          },
        },
      ],
    });
    rootDoc = setupRes.document;
    const rootScene = setupRes.scene;

    // 2. Initialize AtlasManifest & register 2 stubs (only 1 will be expanded; unexpanded stub triggers 0 generation)
    let manifest = createAtlasManifest(rootDoc, {
      atlasId: 'atlas_p2_recursive',
      title: '第二期递归图谱测试',
      worldKey: 'main',
    });
    expect(manifest.format).toBe(ATLAS_MANIFEST_FORMAT);
    expect(manifest.nodes[manifest.rootNodeId]?.status).toBe('materialized');
    expect(manifest.nodes[manifest.rootNodeId]?.worldKey).toBe('main');

    const ensuredHub = ensureNodeStub(
      manifest,
      manifest.rootNodeId,
      { entityId: 'stl_hub', layer: 'settlements', position: [800, 500] },
      { title: '天枢城内详图', scaleKind: 'settlement' },
    );
    manifest = ensuredHub.manifest;
    expect(ensuredHub.created).toBe(true);
    expect(ensuredHub.stub.status).toBe('stub');

    const ensuredIdle = ensureNodeStub(
      manifest,
      manifest.rootNodeId,
      { entityId: 'stl_east', layer: 'settlements', position: [1240, 500] },
      { title: '东关驿（未展开占位）', scaleKind: 'settlement' },
    );
    manifest = ensuredIdle.manifest;
    expect(ensuredIdle.stub.status).toBe('stub');

    // Before materializing any child, only root is materialized (unexpanded stubs trigger 0 generation)
    expect(listMaterializedNodes(manifest).map((n) => n.nodeId)).toEqual([manifest.rootNodeId]);

    // 3. Verify computeBoundaryAnchors automatically projects E road, S rail, N air_lane, W sea_lane onto 4 edges
    const anchors = computeBoundaryAnchors(
      rootDoc,
      rootScene,
      { entityId: 'stl_hub', layer: 'settlements', position: [800, 500] },
      { width: 1600, height: 1000 },
    );
    const roadEast = anchors.find((a) => a.kind === 'road' && a.edge === 'east');
    const railSouth = anchors.find((a) => a.kind === 'railway' && a.edge === 'south');
    const airNorth = anchors.find((a) => a.kind === 'air_lane' && a.edge === 'north');
    const seaWest = anchors.find((a) => a.kind === 'sea_lane' && a.edge === 'west');

    expect(roadEast).toBeDefined();
    expect(roadEast!.position[0]).toBe(1600);
    expect(railSouth).toBeDefined();
    expect(railSouth!.position[1]).toBe(1000);
    expect(airNorth).toBeDefined();
    expect(airNorth!.position[1]).toBe(0);
    expect(seaWest).toBeDefined();
    expect(seaWest!.position[0]).toBe(0);

    for (const a of anchors) {
      expect(a.edgeOffset).toBeGreaterThanOrEqual(0);
      expect(a.edgeOffset).toBeLessThanOrEqual(1);
      expect(Number.isFinite(a.angleRad)).toBe(true);
      expect(a.label.length).toBeGreaterThan(0);
    }

    // 4. Materialize Level 1 (world -> settlement)
    const docsByNodeId: Record<string, MapDocumentV1> = {
      [manifest.rootNodeId]: rootDoc,
    };

    const level1 = materializeChildNode(manifest, rootDoc, rootScene, ensuredHub.stub.nodeId);
    manifest = level1.manifest;
    expect(level1.node.status).toBe('materialized');
    expect(level1.node.scaleKind).toBe('settlement');
    expect(level1.boundaryAnchors.length).toBeGreaterThanOrEqual(4);
    expect(manifest.nodes[ensuredIdle.stub.nodeId].status).toBe('stub'); // unexpanded sibling untouched!

    // Enrich level1 with tracing-overlay theme, backdrop config, enabled bathymetry, and an inner district anchor
    let level1Doc: MapDocumentV1 = {
      ...level1.document,
      view: {
        ...level1.document.view,
        themeId: 'tracing-overlay',
        activeZLayerId: 'bathymetry',
        backdrop: {
          assetId: 'ast_city_plan',
          hash: 'a'.repeat(64),
          mimeType: 'image/webp',
          width: 4096,
          height: 2560,
          byteSize: 1_250_000,
          opacity: 0.88,
          brightness: 1.05,
        },
      },
      zLayers: createDefaultWorldZLayers().map((z) =>
        z.kind === 'bathymetry' ? { ...z, enabled: true } : z,
      ),
    };
    const l1Added = applyMutation(level1Doc, {
      type: 'settlement:create',
      settlement: {
        id: 'stl_l1_market',
        name: '星辉商业区',
        kind: 'landmark',
        position: [640, 480],
      },
    });
    level1Doc = l1Added.document;
    expect(validateDocument(level1Doc).ok).toBe(true);
    expect(l1Added.scene.boundaryAnchors?.length).toBeGreaterThanOrEqual(4);
    docsByNodeId[level1.node.nodeId] = level1Doc;

    // 5. Materialize Level 2 (settlement -> district)
    const level2 = materializeChildNode(manifest, level1Doc, l1Added.scene, {
      parentNodeId: level1.node.nodeId,
      anchorRef: { entityId: 'stl_l1_market', layer: 'settlements', position: [640, 480] },
      title: '星辉街区图',
      scaleKind: 'district',
    });
    manifest = level2.manifest;
    expect(level2.node.status).toBe('materialized');
    expect(level2.node.scaleKind).toBe('district');

    const l2Added = applyMutation(level2.document, {
      type: 'settlement:create',
      settlement: {
        id: 'stl_l2_manor',
        name: '天文台府邸',
        kind: 'landmark',
        position: [820, 520],
      },
    });
    docsByNodeId[level2.node.nodeId] = l2Added.document;

    // 6. Materialize Level 3 (district -> manor)
    const level3 = materializeChildNode(manifest, l2Added.document, l2Added.scene, {
      parentNodeId: level2.node.nodeId,
      anchorRef: { entityId: 'stl_l2_manor', layer: 'settlements', position: [820, 520] },
      title: '天文台建筑室内',
      scaleKind: 'manor',
    });
    manifest = level3.manifest;
    docsByNodeId[level3.node.nodeId] = level3.document;
    expect(level3.node.status).toBe('materialized');
    expect(level3.node.scaleKind).toBe('manor');
    expect(validateAtlasManifest(manifest).ok).toBe(true);

    // Breadcrumb trail must span all 4 levels in exact root -> leaf order
    const breadcrumb = getNodeBreadcrumb(manifest, level3.node.nodeId);
    expect(breadcrumb.map((b) => b.nodeId)).toEqual([
      manifest.rootNodeId,
      level1.node.nodeId,
      level2.node.nodeId,
      level3.node.nodeId,
    ]);
    expect(breadcrumb.map((b) => b.scaleKind)).toEqual([
      'world',
      'settlement',
      'district',
      'manor',
    ]);
    expect(breadcrumb[0].metersPerUnit).toBeGreaterThan(breadcrumb[1].metersPerUnit);
    expect(breadcrumb[1].metersPerUnit).toBeGreaterThan(breadcrumb[2].metersPerUnit);
    expect(breadcrumb[2].metersPerUnit).toBeGreaterThan(breadcrumb[3].metersPerUnit);

    // Only the 4 materialized nodes are listed; unexpanded sibling remains a stub
    const materialized = listMaterializedNodes(manifest);
    expect(materialized).toHaveLength(4);
    expect(materialized.some((n) => n.nodeId === ensuredIdle.stub.nodeId)).toBe(false);
    expect(manifest.nodes[ensuredIdle.stub.nodeId].status).toBe('stub');

    // 7. Export all materialized nodes to WorldLoom BaseMapDocument[]
    const baseMaps = exportAtlasNodesToBaseMaps(manifest, docsByNodeId, undefined, {
      resolveBackdropUrl: (bd) => `/assets/${bd.hash}.webp`,
    });
    expect(baseMaps).toHaveLength(4);

    const worldKeys = baseMaps.map((bm) => bm.worldKey);
    expect(worldKeys[0]).toBe('main');
    expect(new Set(worldKeys).size).toBe(4);
    for (let i = 1; i < worldKeys.length; i += 1) {
      expect(worldKeys[i]?.startsWith('main::')).toBe(true);
    }

    for (const bm of baseMaps) {
      const check = validateBaseMapDocument(bm);
      expect(check.ok).toBe(true);
    }

    // Verify incremental geometry slots on Level 1 BaseMapDocument
    const l1BaseMap = baseMaps.find((bm) => bm.worldKey === level1.node.worldKey)!;
    expect(l1BaseMap).toBeDefined();
    const geom = l1BaseMap.geometry as Record<string, unknown>;
    expect(geom.stylePreset).toBe('tracing-overlay');
    expect(geom.bathymetry).toMatchObject({ enabled: true });
    expect(geom.backdropImage).toMatchObject({
      url: `/assets/${'a'.repeat(64)}.webp`,
      hash: 'a'.repeat(64),
      width: 4096,
      height: 2560,
      opacity: 0.88,
      brightness: 1.05,
    });
  });
});

/* -------------------------------------------------------------------------- */
/* Phase 2 Suite ④: ZLayer Vertical Slicing & Continuous Bathymetry Readouts  */
/* -------------------------------------------------------------------------- */

describe('Phase 2 ④: ZLayer Vertical Slicing & Continuous Bathymetry Depth Readouts', () => {
  it('classifies all 5 canonical bathymetry zones monotonically and populates scene contours + ocean hitTest depth', () => {
    expect(BATHYMETRY_ZONE_THRESHOLDS).toEqual([0.14, 0.34, 0.58, 0.82]);

    const probes: Array<{ depthNorm: number; expectedZone: BathymetryZone }> = [
      { depthNorm: 0.05, expectedZone: 'shoal' },
      { depthNorm: 0.24, expectedZone: 'shelf' },
      { depthNorm: 0.46, expectedZone: 'slope' },
      { depthNorm: 0.70, expectedZone: 'basin' },
      { depthNorm: 0.94, expectedZone: 'trench' },
    ];
    let prevMeters = 0;
    for (const probe of probes) {
      const res = classifyBathymetry(probe.depthNorm);
      expect(res.zone).toBe(probe.expectedZone);
      expect(res.depthMeters).toBeGreaterThan(prevMeters);
      expect(res.depthMeters).toBeGreaterThanOrEqual(10);
      expect(res.depthMeters).toBeLessThanOrEqual(9600);
      prevMeters = res.depthMeters;
    }

    const doc = generateDocument('bathymetry-depth-p2', {
      template: 'archipelago',
      cellCount: 1600,
      seaLevel: 0.48,
      realmCount: 4,
    });
    const scene = buildRenderScene(doc);

    // Check scene.bathymetry metadata & contourSegments
    expect(scene.bathymetry).toBeDefined();
    expect(scene.bathymetry!.maxDepthMeters).toBeGreaterThan(1000);
    expect(scene.bathymetry!.zoneThresholds).toEqual([...BATHYMETRY_ZONE_THRESHOLDS]);
    expect(scene.bathymetry!.contourSegments).toBeDefined();
    expect(scene.bathymetry!.contourSegments!.length).toBeGreaterThan(0);

    let totalContourSegs = 0;
    for (const level of scene.bathymetry!.contourSegments!) {
      expect(level.depthMeters).toBeGreaterThan(0);
      totalContourSegs += level.segments.length;
      for (const [a, b] of level.segments.slice(0, 10)) {
        expect(Number.isFinite(a[0]) && Number.isFinite(a[1])).toBe(true);
        expect(Number.isFinite(b[0]) && Number.isFinite(b[1])).toBe(true);
      }
    }
    expect(totalContourSegs).toBeGreaterThan(0);

    // Verify ocean cells vs land cells & hitTest ocean depth readout
    const observedZones = new Set<BathymetryZone>();
    const oceanCells = scene.cells.filter((c) => !c.isLand && !c.isLake);
    const landCells = scene.cells.filter((c) => c.isLand);
    expect(oceanCells.length).toBeGreaterThan(100);
    expect(landCells.length).toBeGreaterThan(50);

    for (const oc of oceanCells) {
      expect(oc.waterDepthNormalized).toBeGreaterThanOrEqual(0);
      expect(oc.waterDepthNormalized).toBeLessThanOrEqual(1);
      expect(oc.waterDepthMeters).toBeGreaterThan(0);
      expect(oc.bathymetryZone).toBeDefined();
      observedZones.add(oc.bathymetryZone!);
    }
    const totalZonesObserved = observedZones.size;
    expect(totalZonesObserved).toBeGreaterThanOrEqual(4);

    for (const lc of landCells.slice(0, 30)) {
      expect(lc.waterDepthMeters).toBeUndefined();
      expect(lc.bathymetryZone).toBeUndefined();
    }

    // hitTest over shallow and deep ocean points returns matching waterDepthMeters & bathymetryZone
    const sortedByDepth = [...oceanCells].sort(
      (a, b) => (a.waterDepthMeters ?? 0) - (b.waterDepthMeters ?? 0),
    );
    const sampleOceanCells = [
      sortedByDepth[0],
      sortedByDepth[Math.floor(sortedByDepth.length * 0.5)],
      sortedByDepth[sortedByDepth.length - 1],
    ];
    for (const oc of sampleOceanCells) {
      const hit = hitTest(scene, oc.center, 8, [], {
        layerVisibility: { settlements: false, routes: false, annotations: false, realms: false },
      });
      expect(hit.terrainInfo).toBeDefined();
      expect(hit.terrainInfo!.isLand).toBe(false);
      expect(hit.terrainInfo!.waterDepthMeters).toBe(oc.waterDepthMeters);
      expect(hit.terrainInfo!.bathymetryZone).toBe(oc.bathymetryZone);
    }
  });

  it('creates canonical World & Building ZLayers and validates ZLayer + VerticalPortal fields', () => {
    expect(ALL_Z_LAYER_KINDS).toEqual(['sky', 'surface', 'bathymetry', 'subterranean', 'floor']);

    const worldLayers = createDefaultWorldZLayers();
    expect(worldLayers.map((z) => z.kind)).toEqual(['sky', 'surface', 'bathymetry', 'subterranean']);
    expect(worldLayers.find((z) => z.kind === 'surface')?.enabled).toBe(true);
    expect(worldLayers.find((z) => z.kind === 'surface')?.zIndex).toBe(0);
    expect(worldLayers.find((z) => z.kind === 'bathymetry')?.enabled).toBe(false);
    expect(worldLayers.find((z) => z.kind === 'subterranean')?.zIndex).toBeLessThan(0);
    expect(worldLayers.find((z) => z.kind === 'sky')?.zIndex).toBeGreaterThan(0);

    const surfaceOnly = createDefaultWorldZLayers({ includeOptionalTemplates: false });
    expect(surfaceOnly).toHaveLength(1);
    expect(surfaceOnly[0].id).toBe('surface');

    const buildingLayers = createDefaultBuildingZLayers();
    expect(buildingLayers.map((z) => z.label)).toEqual(['2F', '1F', 'B1']);
    expect(buildingLayers.map((z) => z.zIndex)).toEqual([2, 1, -1]);
    expect(buildingLayers.every((z) => z.kind === 'floor' && z.enabled)).toBe(true);

    // Document carrying zLayers, verticalPortals, scaleKind, onionSkin & eraPreset passes strict schema validation
    const doc = generateDocument('zlayer-schema-p2', { cellCount: 600, realmCount: 2 });
    doc.scaleKind = 'world';
    doc.zLayers = worldLayers;
    doc.verticalPortals = [
      {
        id: 'vp_abyss_dive',
        label: '深渊潜航点',
        fromZLayerId: 'surface',
        toZLayerId: 'bathymetry',
        position: [420, 310],
        kind: 'dive_site',
      },
    ];
    doc.view.activeZLayerId = 'bathymetry';
    doc.view.eraPreset = 'modern';
    doc.view.onionSkin = { enabled: true, targetZLayerId: 'surface', opacity: 0.3 };

    const check = validateDocument(doc);
    expect(check.ok).toBe(true);
    const scene = buildRenderScene(doc);
    expect(scene.activeZLayerId).toBe('bathymetry');
  });
});

/* -------------------------------------------------------------------------- */
/* Phase 2 Suite ⑤: blank-ocean + Jagged Fractal Brush + Zero Butterfly Drift */
/* -------------------------------------------------------------------------- */

describe('Phase 2 ⑤: blank-ocean Template, Fractal Jagged Brush & Zero Butterfly-Effect Regression', () => {
  it('starts blank-ocean with 0 land/realms/settlements, sculpts non-uniform jagged land, and supports skipHydrology preview', () => {
    const blank = generateDocument('blank-ocean-sculpt-p2', {
      template: 'blank-ocean',
      cellCount: 1500,
      realmCount: 5,
    });
    const blankScene = buildRenderScene(blank);

    expect(blankScene.landmasses).toHaveLength(0);
    expect(blankScene.realms).toHaveLength(0);
    expect(blankScene.settlements).toHaveLength(0);
    expect(blankScene.rivers).toHaveLength(0);
    expect(blankScene.cells.every((c) => !c.isLand)).toBe(true);
    expect(blankScene.bathymetry).toBeDefined();

    // Sculpt with fractal jagged=0.7 vs smooth circular jagged=0
    const jaggedRes = applyMutation(blank, {
      type: 'terrain:modify',
      mode: 'raise',
      center: [800, 500],
      radius: 210,
      delta: 0.78,
      falloff: 'smooth',
      jagged: 0.7,
    });
    const smoothRes = applyMutation(blank, {
      type: 'terrain:modify',
      mode: 'raise',
      center: [800, 500],
      radius: 210,
      delta: 0.78,
      falloff: 'smooth',
      jagged: 0,
    });

    const jaggedLandCells = jaggedRes.scene.cells.filter((c) => c.isLand);
    const smoothLandCells = smoothRes.scene.cells.filter((c) => c.isLand);
    expect(jaggedRes.scene.landmasses.length).toBeGreaterThan(0);
    expect(jaggedLandCells.length).toBeGreaterThan(20);

    // Jagged coastline cell set must differ meaningfully from a uniform circular disc
    const jaggedIds = new Set(jaggedLandCells.map((c) => c.cellId));
    const smoothIds = new Set(smoothLandCells.map((c) => c.cellId));
    let symDiff = 0;
    for (const id of jaggedIds) if (!smoothIds.has(id)) symDiff += 1;
    for (const id of smoothIds) if (!jaggedIds.has(id)) symDiff += 1;
    expect(symDiff).toBeGreaterThan(5);

    // Coastal boundary cells of jagged landmass should exhibit real radial irregularity
    const coastalRadii: number[] = [];
    for (const cell of jaggedLandCells) {
      const nbs = jaggedRes.scene.mesh.cellNeighbors[cell.cellId] ?? [];
      if (nbs.some((nb) => !jaggedRes.scene.cells[nb]?.isLand)) {
        coastalRadii.push(Math.hypot(cell.center[0] - 800, cell.center[1] - 500));
      }
    }
    const minR = Math.min(...coastalRadii);
    const maxR = Math.max(...coastalRadii);
    expect(maxR - minR).toBeGreaterThan(25);

    // Drag-preview mode (`skipHydrology: true`) succeeds fast & records overrides cleanly
    const previewRes = applyMutation(jaggedRes.document, {
      type: 'terrain:modify',
      mode: 'raise',
      center: [1020, 520],
      radius: 95,
      delta: 0.55,
      jagged: 0.65,
      skipHydrology: true,
    });
    expect(previewRes.document.overrides.cells).toBeDefined();
    expect(Object.keys(previewRes.document.overrides.cells).length).toBeGreaterThan(
      Object.keys(jaggedRes.document.overrides.cells).length,
    );
    expect(previewRes.scene.landmasses.length).toBeGreaterThan(0);
  });

  it('guarantees zero butterfly-effect drift on distant realm borders and untouched featureSymbols when editing 1 cell', () => {
    const docBefore = generateDocument('butterfly-zero-drift-p2', {
      template: 'single-continent',
      cellCount: 1600,
      realmCount: 6,
    });
    const sceneBefore = buildRenderScene(docBefore);
    expect(sceneBefore.realms.length).toBeGreaterThanOrEqual(4);
    expect(sceneBefore.featureSymbols.length).toBeGreaterThan(30);

    // Pick a single land cell on the far western side so multiple distant realms exist far away
    const landCells = sceneBefore.cells
      .filter((c) => c.isLand)
      .sort((a, b) => a.center[0] - b.center[0]);
    const targetCell = landCells[Math.floor(landCells.length * 0.1)];
    expect(targetCell).toBeDefined();

    // Identify distant realms whose cells are all > 220 units away from targetCell
    const cellsByRealm = new Map<string, number[]>();
    for (const c of sceneBefore.cells) {
      if (!c.realmId) continue;
      let arr = cellsByRealm.get(c.realmId);
      if (!arr) {
        arr = [];
        cellsByRealm.set(c.realmId, arr);
      }
      arr.push(c.cellId);
    }

    const distantRealmIds = sceneBefore.realms
      .map((r) => r.id)
      .filter((rid) => {
        const memberCells = cellsByRealm.get(rid) ?? [];
        return (
          memberCells.length > 0 &&
          memberCells.every(
            (cid) =>
              Math.hypot(
                sceneBefore.cells[cid].center[0] - targetCell.center[0],
                sceneBefore.cells[cid].center[1] - targetCell.center[1],
              ) > 220,
          )
        );
      });
    expect(distantRealmIds.length).toBeGreaterThanOrEqual(2);

    // Collect excluded neighborhood (target cell + immediate 1-hop neighbors)
    const editedNeighborhood = new Set<number>([
      targetCell.cellId,
      ...(sceneBefore.mesh.cellNeighbors[targetCell.cellId] ?? []),
    ]);

    const untouchedSymbolsBefore = sceneBefore.featureSymbols.filter(
      (f) => !editedNeighborhood.has(f.cellId),
    );
    expect(untouchedSymbolsBefore.length).toBeGreaterThan(20);

    // 1. Modify 1 cell's biome
    const afterBiomeEdit = applyMutation(docBefore, {
      type: 'terrain:modify',
      mode: 'set_biome',
      cellIds: [targetCell.cellId],
      biome: 'desert',
    });
    const sceneAfter1 = afterBiomeEdit.scene;

    // 2. Also test sinking that 1 cell below sea level
    const afterSinkEdit = applyMutation(docBefore, {
      type: 'terrain:modify',
      mode: 'lower',
      cellIds: [targetCell.cellId],
      delta: 0.65,
    });
    const sceneAfter2 = afterSinkEdit.scene;

    for (const [label, sceneAfter] of [
      ['biome-edit', sceneAfter1],
      ['sink-edit', sceneAfter2],
    ] as const) {
      // Distant unedited realms must keep 100% identical territory polygons and borders
      for (const rid of distantRealmIds) {
        const beforeRealm = sceneBefore.realms.find((r) => r.id === rid)!;
        const afterRealm = sceneAfter.realms.find((r) => r.id === rid)!;
        expect(afterRealm).toBeDefined();
        expect(afterRealm.borderSegments).toEqual(beforeRealm.borderSegments);
        expect(afterRealm.polygons).toEqual(beforeRealm.polygons);
      }

      if (label === 'biome-edit') {
        // Pure biome edit causes zero hydrological change -> 100% of untouched symbols stay identical
        const untouchedSymbolsAfter = sceneAfter.featureSymbols.filter(
          (f) => !editedNeighborhood.has(f.cellId),
        );
        expect(untouchedSymbolsAfter).toEqual(untouchedSymbolsBefore);
      } else {
        // Elevation sink edit may legitimately create a local exorheic lake outflow moistening
        // cells inside its immediate drainage path, but MUST cause ZERO PRNG butterfly-effect drift:
        // (a) 100% of distant symbols (> 220u, matching distantRealmIds) stay bit-for-bit identical;
        // (b) 100% of !editedNeighborhood cells whose physical biome did not change stay bit-for-bit identical!
        const isDistant = (cellId: number): boolean =>
          Math.hypot(
            sceneBefore.cells[cellId].center[0] - targetCell.center[0],
            sceneBefore.cells[cellId].center[1] - targetCell.center[1],
          ) > 220;
        expect(
          sceneAfter.featureSymbols.filter((f) => isDistant(f.cellId)),
        ).toEqual(
          sceneBefore.featureSymbols.filter((f) => isDistant(f.cellId)),
        );

        const unchangedBiomeUntouchedBefore = untouchedSymbolsBefore.filter(
          (f) => sceneAfter.cells[f.cellId]?.biome === sceneBefore.cells[f.cellId]?.biome,
        );
        const unchangedBiomeUntouchedAfter = sceneAfter.featureSymbols.filter(
          (f) =>
            !editedNeighborhood.has(f.cellId) &&
            sceneAfter.cells[f.cellId]?.biome === sceneBefore.cells[f.cellId]?.biome,
        );
        expect(unchangedBiomeUntouchedAfter.length).toBeGreaterThan(20);
        expect(unchangedBiomeUntouchedAfter).toEqual(unchangedBiomeUntouchedBefore);
      }
    }
  });
});
