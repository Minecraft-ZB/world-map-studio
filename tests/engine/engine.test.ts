/**
 * World Map Studio — Comprehensive Headless Engine Unit & Performance Test Suite
 *
 * Runs 100% in Node (zero DOM / browser APIs).
 */

import { describe, expect, it } from 'vitest';
import {
  ALL_CONTINENT_TEMPLATES,
  type TransientOverlayPin,
  type Vec2,
  exportToGeoJSON,
  parseDocumentJson,
  serializeDocument,
  validateDocument,
} from '../../src/schema';
import {
  applyMutation,
  buildMesh,
  buildRenderScene,
  clearEngineCaches,
  createPrng,
  createSnapshot,
  createUndoManager,
  cyrb128,
  findEntityBounds,
  generateDocument,
  getEntityCounts,
  hitTest,
  switchSnapshot,
  worldEngine,
} from '../../src/engine';
import { polygonArea } from '../../src/engine/geometry';
import { getOrBuildHydrologyStage } from '../../src/engine/generator';

function assertFiniteVec2(pt: Vec2): void {
  expect(Number.isFinite(pt[0])).toBe(true);
  expect(Number.isFinite(pt[1])).toBe(true);
}

describe('PRNG & Domain Separation', () => {
  it('produces identical deterministic streams for the same seed and isolates forks', () => {
    expect(cyrb128('iron-crown-2026')).toEqual(cyrb128('iron-crown-2026'));
    expect(cyrb128('iron-crown-2026')).not.toEqual(cyrb128('iron-crown-2027'));

    const rngA = createPrng('test-seed-42');
    const rngB = createPrng('test-seed-42');
    for (let i = 0; i < 32; i++) {
      const a = rngA.next();
      const b = rngB.next();
      expect(a).toBe(b);
      expect(a).toBeGreaterThanOrEqual(0);
      expect(a).toBeLessThan(1);
    }

    const meshA = createPrng('test-seed-42').fork('mesh');
    const elevA = createPrng('test-seed-42').fork('elevation');
    expect(meshA.next()).not.toBe(elevA.next());
  });
});

describe('Voronoi / Delaunay Mesh & Spatial Lookup', () => {
  it('builds a watertight clipped Voronoi partition with accurate O(1) findCell', () => {
    const width = 1600;
    const height = 1000;
    const mesh = buildMesh(width, height, 1200, 'mesh-check-1');

    expect(mesh.cellCount).toBeGreaterThanOrEqual(1000);
    expect(mesh.points.length).toBe(mesh.cellCount * 2);
    expect(mesh.cellCenters.length).toBe(mesh.cellCount);
    expect(mesh.cellPolygons.length).toBe(mesh.cellCount);
    expect(mesh.cellNeighbors.length).toBe(mesh.cellCount);

    let totalArea = 0;
    for (let i = 0; i < mesh.cellCount; i++) {
      const poly = mesh.cellPolygons[i];
      expect(poly.length).toBeGreaterThanOrEqual(3);
      for (const pt of poly) {
        assertFiniteVec2(pt);
        expect(pt[0]).toBeGreaterThanOrEqual(-1e-3);
        expect(pt[0]).toBeLessThanOrEqual(width + 1e-3);
        expect(pt[1]).toBeGreaterThanOrEqual(-1e-3);
        expect(pt[1]).toBeLessThanOrEqual(height + 1e-3);
      }
      totalArea += polygonArea(poly);
    }

    // Watertightness: sum of all clipped cell areas must equal map canvas area
    const expectedArea = width * height;
    expect(Math.abs(totalArea - expectedArea) / expectedArea).toBeLessThan(0.001);

    // Out-of-bounds returns -1
    expect(mesh.findCell(-5, 500)).toBe(-1);
    expect(mesh.findCell(1605, 500)).toBe(-1);
    expect(mesh.findCell(500, -1)).toBe(-1);
    expect(mesh.findCell(500, 1001)).toBe(-1);
    expect(mesh.findCell(Number.NaN, 500)).toBe(-1);

    // Exact nearest-neighbor verification across 60 deterministic probe points
    const probeRng = createPrng('probe-findcell');
    for (let p = 0; p < 60; p++) {
      const x = probeRng.range(1, width - 1);
      const y = probeRng.range(1, height - 1);
      const found = mesh.findCell(x, y);
      expect(found).toBeGreaterThanOrEqual(0);
      expect(found).toBeLessThan(mesh.cellCount);

      let bruteBest = 0;
      let bruteMinD2 = Infinity;
      for (let i = 0; i < mesh.cellCount; i++) {
        const dx = mesh.points[i * 2] - x;
        const dy = mesh.points[i * 2 + 1] - y;
        const d2 = dx * dx + dy * dy;
        if (d2 < bruteMinD2) {
          bruteMinD2 = d2;
          bruteBest = i;
        }
      }
      const foundDx = mesh.points[found * 2] - x;
      const foundDy = mesh.points[found * 2 + 1] - y;
      const foundD2 = foundDx * foundDx + foundDy * foundDy;
      expect(foundD2).toBeLessThanOrEqual(bruteMinD2 + 1e-6);
      if (Math.abs(foundD2 - bruteMinD2) > 1e-6) {
        expect(found).toBe(bruteBest);
      }
    }
  });
});

describe('Deterministic Generation, Domain Separation & Topology Invariants', () => {
  it('generates 100% identical documents & scenes for identical seed and params across cold caches', () => {
    clearEngineCaches();
    const doc1 = worldEngine.generateDocument('avalon-golden-2026', {
      cellCount: 1600,
      template: 'single-continent',
      realmCount: 6,
    });
    const scene1 = worldEngine.buildRenderScene(doc1);

    clearEngineCaches();
    const doc2 = worldEngine.generateDocument('avalon-golden-2026', {
      cellCount: 1600,
      template: 'single-continent',
      realmCount: 6,
    });
    const scene2 = worldEngine.buildRenderScene(doc2);

    expect(serializeDocument(doc1)).toBe(serializeDocument(doc2));
    expect(scene1.landmasses).toEqual(scene2.landmasses);
    expect(scene1.lakes).toEqual(scene2.lakes);
    expect(scene1.rivers).toEqual(scene2.rivers);
    expect(scene1.realms).toEqual(scene2.realms);
    expect(scene1.featureSymbols).toEqual(scene2.featureSymbols);
    expect(scene2.revision).toBeGreaterThan(scene1.revision);

    const validated = validateDocument(doc1);
    expect(validated.ok).toBe(true);
  });

  it('supports all 4 continent templates cleanly and passes strict Zod & GeoJSON validation', () => {
    for (const template of ALL_CONTINENT_TEMPLATES) {
      const doc = generateDocument(`template-${template}`, {
        template,
        cellCount: 1400,
        realmCount: 5,
      });
      const validated = validateDocument(doc);
      expect(validated.ok).toBe(true);

      const scene = buildRenderScene(doc);
      expect(scene.landmasses.length).toBeGreaterThan(0);
      expect(scene.realms.length).toBeGreaterThan(0);

      const geojson = exportToGeoJSON(doc, {
        layers: ['realms', 'regions', 'routes', 'settlements', 'terrain'],
        landmassPolygons: scene.landmasses.map((lm) => [lm.points]),
      });
      expect(geojson.type).toBe('FeatureCollection');
      expect(geojson.features.length).toBeGreaterThan(0);
    }
  });

  it('preserves 100% identical coastlines, land mask, and rivers when changing realmCount or settlementDensity', () => {
    const docA = generateDocument('domain-sep-seed', {
      cellCount: 1600,
      realmCount: 3,
      settlementDensity: 0.25,
    });
    const sceneA = buildRenderScene(docA);

    const docB = generateDocument('domain-sep-seed', {
      cellCount: 1600,
      realmCount: 10,
      settlementDensity: 0.85,
    });
    const sceneB = buildRenderScene(docB);

    const docC = generateDocument('domain-sep-seed', {
      cellCount: 1600,
      realmCount: 0,
      settlementDensity: 0,
    });
    const sceneC = buildRenderScene(docC);

    const maskA = sceneA.cells.map((c) => c.isLand);
    const maskB = sceneB.cells.map((c) => c.isLand);
    const maskC = sceneC.cells.map((c) => c.isLand);

    expect(maskB).toEqual(maskA);
    expect(maskC).toEqual(maskA);
    expect(sceneB.landmasses).toEqual(sceneA.landmasses);
    expect(sceneC.landmasses).toEqual(sceneA.landmasses);
    expect(sceneB.lakes).toEqual(sceneA.lakes);
    expect(sceneB.rivers).toEqual(sceneA.rivers);
    expect(sceneB.realms.length).not.toBe(sceneA.realms.length);
  });

  it('satisfies topology invariants: no NaN, cycle-free downhill rivers, all procedural settlements on land', () => {
    const doc = generateDocument('invariants-world', {
      cellCount: 2200,
      seaLevel: 0.44,
      moisture: 0.65,
      realmCount: 6,
      settlementDensity: 0.6,
    });
    const scene = buildRenderScene(doc);

    // Landmasses & lakes closed, finite, non-degenerate
    expect(scene.landmasses.length).toBeGreaterThan(0);
    for (const coast of [...scene.landmasses, ...scene.lakes]) {
      expect(coast.points.length).toBeGreaterThanOrEqual(4);
      expect(coast.area).toBeGreaterThan(0);
      for (const pt of coast.points) assertFiniteVec2(pt);
    }

    // Rivers: finite points, matching widths, no duplicate loops, flows to lower ground / mouth
    const hydro = getOrBuildHydrologyStage(doc);
    // Strict global DAG monotonicity proof: every land cell drains strictly downhill with zero cycles
    for (let i = 0; i < hydro.mesh.cellCount; i++) {
      if (hydro.isLand[i] === 1) {
        const down = hydro.downhill[i];
        expect(down).toBeGreaterThanOrEqual(0);
        expect(hydro.filledElevation[down]).toBeLessThan(hydro.filledElevation[i]);
      }
    }

    expect(scene.rivers.length).toBeGreaterThan(0);
    for (const river of scene.rivers) {
      expect(river.points.length).toBeGreaterThanOrEqual(4);
      expect(river.widths.length).toBe(river.points.length);
      expect(river.flow).toBeGreaterThan(0);
      const seenPts = new Set<string>();
      for (let i = 0; i < river.points.length; i++) {
        assertFiniteVec2(river.points[i]);
        expect(river.widths[i]).toBeGreaterThan(0);
        const key = `${Math.round(river.points[i][0] * 10)},${Math.round(river.points[i][1] * 10)}`;
        expect(seenPts.has(key)).toBe(false);
        seenPts.add(key);
      }
      // Mouth cell should be water or lower than source
      const srcCell = scene.mesh.findCell(river.points[0][0], river.points[0][1]);
      const endPt = river.points[river.points.length - 1];
      const mouthCell = scene.mesh.findCell(endPt[0], endPt[1]);
      expect(srcCell).toBeGreaterThanOrEqual(0);
      expect(mouthCell).toBeGreaterThanOrEqual(0);
      expect(
        !scene.cells[mouthCell].isLand ||
          scene.cells[mouthCell].elevation <= scene.cells[srcCell].elevation + 0.05,
      ).toBe(true);
    }

    // 100% of procedural settlements strictly on land
    expect(scene.settlements.length).toBeGreaterThan(6);
    for (const s of scene.settlements) {
      assertFiniteVec2(s.position);
      const cid = scene.mesh.findCell(s.position[0], s.position[1]);
      expect(cid).toBeGreaterThanOrEqual(0);
      expect(scene.cells[cid].isLand).toBe(true);
    }

    // Routes have >= 2 finite points
    expect(scene.routes.length).toBeGreaterThan(0);
    for (const route of scene.routes) {
      expect(route.waypoints.length).toBeGreaterThanOrEqual(2);
      for (const wp of route.waypoints) assertFiniteVec2(wp);
    }
  });
});

describe('Living World Mutations, Timeline Snapshots & Undo/Redo', () => {
  it('handles full Living World mutation lifecycle: terrain sink, railway build/disrupt, territory transfer, city ruin, and world:batch', () => {
    const initialDoc = generateDocument('living-world-saga', {
      cellCount: 1600,
      realmCount: 5,
      settlementDensity: 0.55,
    });
    const initialScene = buildRenderScene(initialDoc);
    const originalSerialized = serializeDocument(initialDoc);

    // 1. Build a new hub station settlement with custom extensions
    const cap0 = initialDoc.layers.settlements.find((s) => s.kind === 'capital')!;
    const cap1 = initialDoc.layers.settlements.find(
      (s) => s.id !== cap0.id && (s.kind === 'capital' || s.kind === 'city'),
    )!;
    const midLandCell = initialScene.cells.find(
      (c) => c.isLand && c.realmId === cap0.realmId,
    )!;

    const r1 = applyMutation(
      initialDoc,
      {
        type: 'settlement:create',
        settlement: {
          id: 'hub_steam_central',
          name: '蒸汽中央枢纽',
          kind: 'city',
          status: 'building',
          position: midLandCell.center,
          population: 32000,
          extensions: {
            'example.lorebook': { loreId: 'loc-steam-hub', chapter: 1 },
          },
        },
      },
      { era: '第1章·蒸汽纪元', actor: 'story-host' },
    );

    // Input doc must remain 100% untouched (immutability)
    expect(serializeDocument(initialDoc)).toBe(originalSerialized);
    expect(r1.changedLayers).toContain('settlements');
    const createdHub = r1.document.layers.settlements.find(
      (s) => s.id === 'hub_steam_central',
    )!;
    expect(createdHub.status).toBe('building');
    expect(createdHub.extensions?.['example.lorebook']?.loreId).toBe('loc-steam-hub');
    expect(r1.document.extensionsUsed).toContain('example.lorebook');

    // 2. Build an auto-routed trunk railway between two major settlements
    const r2 = applyMutation(r1.document, {
      type: 'route:create',
      route: {
        id: 'rail_imperial_trunk',
        name: '帝国大干线铁路',
        kind: 'railway',
        status: 'active',
        fromId: cap0.id,
        toId: cap1.id,
        autoPath: true,
      },
    });
    const trunkRail = r2.document.layers.routes.find(
      (rt) => rt.id === 'rail_imperial_trunk',
    )!;
    expect(trunkRail.kind).toBe('railway');
    expect(trunkRail.waypoints.length).toBeGreaterThanOrEqual(2);
    expect(trunkRail.waypoints[0]).toEqual(cap0.position);
    expect(trunkRail.waypoints[trunkRail.waypoints.length - 1]).toEqual(cap1.position);

    // Save Chapter 1 Snapshot
    const docSnap1 = createSnapshot(r2.document, {
      id: 'chapter_1',
      label: '第1章·蒸汽铁道',
      era: '纪元102年',
    });
    expect(docSnap1.timeline.activeSnapshotId).toBe('chapter_1');
    expect(docSnap1.timeline.snapshots.length).toBe(1);

    // 3. Territory transfer between realms + immediately re-stitched realm polygons
    const realmA = docSnap1.layers.realms[0];
    const realmB = docSnap1.layers.realms[1];
    const sceneSnap1 = buildRenderScene(docSnap1);
    const renderedRealmB = sceneSnap1.realms.find((r) => r.id === realmB.id)!;
    const realmBCellsBefore = renderedRealmB.cellIds.length;
    const realmACellsBefore = sceneSnap1.realms.find((r) => r.id === realmA.id)!.cellIds.length;

    const sampleBCellId = renderedRealmB.cellIds[0];
    const sampleBCenter = sceneSnap1.cells[sampleBCellId].center;

    const r3 = applyMutation(docSnap1, {
      type: 'territory:transfer',
      targetRealmId: realmA.id,
      fromRealmId: realmB.id,
      center: sampleBCenter,
      radius: 95,
      updateSettlements: true,
    });
    const realmACellsAfter = r3.scene.realms.find((r) => r.id === realmA.id)!.cellIds.length;
    const realmBCellsAfter = r3.scene.realms.find((r) => r.id === realmB.id)!.cellIds.length;
    expect(realmACellsAfter).toBeGreaterThan(realmACellsBefore);
    expect(realmBCellsAfter).toBeLessThan(realmBCellsBefore);
    expect(r3.document.layers.realms.find((r) => r.id === realmA.id)?.geometry).toBeDefined();

    // 4. Atomic world:batch — sink land (changing coastline), disrupt railway, ruin city, add annotation
    const landCellsBeforeSink = r3.scene.cells.filter((c) => c.isLand).length;
    const coastalLandCell = r3.scene.cells.find(
      (c) =>
        c.isLand &&
        r3.scene.mesh.cellNeighbors[c.cellId].some((nb) => !r3.scene.cells[nb].isLand),
    )!;

    const r4 = applyMutation(r3.document, {
      type: 'world:batch',
      summary: '裂海浩劫：沿海沉陆、干线中断、枢纽约城沦为废墟',
      era: '第3章·裂海浩劫',
      mutations: [
        {
          type: 'terrain:modify',
          mode: 'lower',
          center: coastalLandCell.center,
          radius: 90,
          delta: 0.65,
          falloff: 'flat',
          reason: '天灾沉陆',
        },
        {
          type: 'route:update',
          id: 'rail_imperial_trunk',
          patch: { status: 'disrupted' },
        },
        {
          type: 'settlement:update',
          id: 'hub_steam_central',
          patch: { name: '蒸汽废墟', status: 'ruined', kind: 'ruin', population: 0 },
        },
        {
          type: 'annotation:upsert',
          annotation: {
            id: 'ann_cataclysm',
            kind: 'pin',
            text: '裂海震中',
            position: coastalLandCell.center,
          },
        },
        {
          type: 'meta:update',
          patch: { title: '裂海纪元·活地图' },
        },
      ],
    });

    const landCellsAfterSink = r4.scene.cells.filter((c) => c.isLand).length;
    expect(landCellsAfterSink).toBeLessThan(landCellsBeforeSink);
    expect(r4.scene.cells[coastalLandCell.cellId].isLand).toBe(false);
    expect(
      r4.document.layers.routes.find((rt) => rt.id === 'rail_imperial_trunk')?.status,
    ).toBe('disrupted');

    const ruinedHub = r4.document.layers.settlements.find(
      (s) => s.id === 'hub_steam_central',
    )!;
    expect(ruinedHub.name).toBe('蒸汽废墟');
    expect(ruinedHub.status).toBe('ruined');
    // Extensions MUST survive settlement:update!
    expect(ruinedHub.extensions?.['example.lorebook']?.loreId).toBe('loc-steam-hub');
    expect(r4.document.meta.title).toBe('裂海纪元·活地图');
    expect(r4.logEntry.summary).toContain('裂海浩劫');

    // Final mutated document MUST pass strict Zod schema validation
    const validatedMutated = validateDocument(r4.document);
    expect(validatedMutated.ok).toBe(true);

    // 5. Save Chapter 3 snapshot, switch back to 'base', then switch forward to 'chapter_1'
    const docSnap3 = createSnapshot(r4.document, {
      id: 'chapter_3',
      label: '第3章·裂海浩劫',
      era: '纪元108年',
    });

    const backToBase = switchSnapshot(docSnap3, 'base');
    expect(backToBase.document.timeline.activeSnapshotId).toBe('base');
    expect(
      backToBase.document.layers.settlements.find((s) => s.id === 'hub_steam_central'),
    ).toBeUndefined();
    expect(
      backToBase.document.layers.routes.find((rt) => rt.id === 'rail_imperial_trunk'),
    ).toBeUndefined();
    expect(backToBase.scene.cells.filter((c) => c.isLand).length).toBe(
      initialScene.cells.filter((c) => c.isLand).length,
    );

    const backToChap1 = switchSnapshot(backToBase.document, 'chapter_1');
    expect(backToChap1.document.timeline.activeSnapshotId).toBe('chapter_1');
    expect(
      backToChap1.document.layers.routes.find((rt) => rt.id === 'rail_imperial_trunk')
        ?.status,
    ).toBe('active');
    expect(
      backToChap1.document.layers.settlements.find((s) => s.id === 'hub_steam_central')
        ?.name,
    ).toBe('蒸汽中央枢纽');
  });

  it('supports realm:create, realm:update, realm:merge, realm:remove, region/annotation CRUD, and terrain biome paint/reset', () => {
    const doc0 = generateDocument('realm-ops-world', { cellCount: 1200, realmCount: 4 });
    const scene0 = buildRenderScene(doc0);
    const landCell = scene0.cells.find((c) => c.isLand)!;

    // Create a brand new faction
    const rCreate = applyMutation(doc0, {
      type: 'realm:create',
      realm: {
        id: 'realm_rebels',
        name: '自由反抗同盟',
        type: 'republic',
        color: '#2E8B57',
        labelAnchor: landCell.center,
        seedPosition: landCell.center,
        initialRadius: 85,
      },
    });
    expect(rCreate.document.layers.realms.some((r) => r.id === 'realm_rebels')).toBe(true);
    const rebelRendered = rCreate.scene.realms.find((r) => r.id === 'realm_rebels')!;
    expect(rebelRendered.cellIds.length).toBeGreaterThan(0);
    expect(rebelRendered.polygons.length).toBeGreaterThan(0);

    // Update faction color & name
    const rUpdate = applyMutation(rCreate.document, {
      type: 'realm:update',
      id: 'realm_rebels',
      patch: { name: '新黎明共和国', color: '#1F7A8C' },
    });
    expect(
      rUpdate.document.layers.realms.find((r) => r.id === 'realm_rebels')?.name,
    ).toBe('新黎明共和国');

    // Merge realm_rebels into realm_0
    const rMerge = applyMutation(rUpdate.document, {
      type: 'realm:merge',
      sourceRealmId: 'realm_rebels',
      targetRealmId: 'realm_0',
      newName: '统一大帝国',
    });
    expect(rMerge.document.layers.realms.some((r) => r.id === 'realm_rebels')).toBe(false);
    expect(rMerge.document.layers.realms.find((r) => r.id === 'realm_0')?.name).toBe(
      '统一大帝国',
    );

    // Remove realm_1 to unclaimed
    const rRemove = applyMutation(rMerge.document, {
      type: 'realm:remove',
      id: 'realm_1',
      reassignToRealmId: null,
    });
    expect(rRemove.document.layers.realms.some((r) => r.id === 'realm_1')).toBe(false);

    // Paint explicit biome, set_elevation & reset
    const rBiome = applyMutation(rRemove.document, {
      type: 'terrain:modify',
      mode: 'set_biome',
      cellIds: [landCell.cellId],
      biome: 'desert',
    });
    expect(rBiome.scene.cells[landCell.cellId].biome).toBe('desert');

    const rSetElev = applyMutation(rBiome.document, {
      type: 'terrain:modify',
      mode: 'set_elevation',
      cellIds: [landCell.cellId],
      elevation: 0.92,
    });
    expect(rSetElev.scene.cells[landCell.cellId].elevation).toBeCloseTo(0.92, 4);

    const rResetElev = applyMutation(rSetElev.document, {
      type: 'terrain:modify',
      mode: 'set_elevation',
      cellIds: [landCell.cellId],
    });
    expect(rResetElev.document.overrides.cells[String(landCell.cellId)]?.elevation).toBeUndefined();

    // Territory transfer via polygon & revert to unclaimed (null)
    const rPolyTransfer = applyMutation(rResetElev.document, {
      type: 'territory:transfer',
      targetRealmId: null,
      polygon: [
        [landCell.center[0] - 50, landCell.center[1] - 50],
        [landCell.center[0] + 50, landCell.center[1] - 50],
        [landCell.center[0] + 50, landCell.center[1] + 50],
        [landCell.center[0] - 50, landCell.center[1] + 50],
      ],
    });
    expect(rPolyTransfer.scene.cells[landCell.cellId].realmId).toBeNull();

    // Settlement move snaps attached route endpoint; settlement:remove cleans connected routes
    const rMoveSettle = applyMutation(rPolyTransfer.document, {
      type: 'world:batch',
      mutations: [
        {
          type: 'settlement:create',
          settlement: { id: 'tmp_a', name: '甲驿', kind: 'town', position: [600, 500] },
        },
        {
          type: 'settlement:create',
          settlement: { id: 'tmp_b', name: '乙驿', kind: 'town', position: [700, 500] },
        },
        {
          type: 'route:create',
          route: {
            id: 'tmp_route',
            name: '甲乙官道',
            kind: 'road',
            fromId: 'tmp_a',
            toId: 'tmp_b',
            waypoints: [
              [600, 500],
              [650, 505],
              [700, 500],
            ],
          },
        },
      ],
    });
    const rMoved = applyMutation(rMoveSettle.document, {
      type: 'settlement:update',
      id: 'tmp_a',
      patch: { position: [610, 520] },
    });
    expect(
      rMoved.document.layers.routes.find((rt) => rt.id === 'tmp_route')?.waypoints[0],
    ).toEqual([610, 520]);

    const rRemovedSettle = applyMutation(rMoved.document, {
      type: 'settlement:remove',
      id: 'tmp_a',
      removeConnectedRoutes: true,
    });
    expect(
      rRemovedSettle.document.layers.routes.find((rt) => rt.id === 'tmp_route'),
    ).toBeUndefined();

    // Invalid snapshot ID throws descriptive error
    expect(() => switchSnapshot(rRemovedSettle.document, 'nonexistent_snap')).toThrow(
      /not found/i,
    );

    // Region upsert & remove, annotation upsert & remove
    const rRegion = applyMutation(rRemovedSettle.document, {
      type: 'region:upsert',
      region: {
        id: 'reg_custom',
        name: '灼炎裂谷',
        kind: 'desert',
        labelAnchor: landCell.center,
        geometry: {
          type: 'Polygon',
          coordinates: [
            [
              [100, 100],
              [200, 100],
              [200, 200],
              [100, 100],
            ],
          ],
        },
      },
    });
    expect(rRegion.document.layers.regions.some((r) => r.id === 'reg_custom')).toBe(true);
    const rRegionDel = applyMutation(rRegion.document, {
      type: 'region:remove',
      id: 'reg_custom',
    });
    expect(rRegionDel.document.layers.regions.some((r) => r.id === 'reg_custom')).toBe(
      false,
    );

    expect(validateDocument(rRegionDel.document).ok).toBe(true);
  });

  it('preserves full document fidelity and third-party extensions across JSON round-trip', () => {
    const base = generateDocument('roundtrip-world', { cellCount: 1200, realmCount: 4 });
    base.extensions['com.mygame.world'] = { campaignId: 'c-99', turn: 14 };
    base.extensionsUsed = ['com.mygame.world'];

    const mutated = applyMutation(base, {
      type: 'settlement:create',
      settlement: {
        id: 'settle_custom_ext',
        name: '星塔要塞',
        kind: 'fortress',
        position: [800, 500],
        extensions: { 'com.mygame.world': { garrison: 4500 } },
      },
    });

    const json = serializeDocument(mutated.document);
    const parsed = parseDocumentJson(json);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.document.extensions['com.mygame.world']).toEqual({
      campaignId: 'c-99',
      turn: 14,
    });
    const roundSettle = parsed.document.layers.settlements.find(
      (s) => s.id === 'settle_custom_ext',
    )!;
    expect(roundSettle.extensions?.['com.mygame.world']?.garrison).toBe(4500);

    const rebuiltScene = buildRenderScene(parsed.document);
    expect(rebuiltScene.landmasses).toEqual(mutated.scene.landmasses);
    expect(rebuiltScene.realms).toEqual(mutated.scene.realms);
  });

  it('supports 50-step immutable Undo/Redo history cleanly', () => {
    const initial = generateDocument('undo-redo-world', { cellCount: 900, realmCount: 3 });
    const undoMgr = createUndoManager(initial, 50);

    expect(undoMgr.canUndo()).toBe(false);
    expect(undoMgr.canRedo()).toBe(false);

    // Push 60 title changes -> history should cap cleanly at 50
    let curr = initial;
    for (let step = 1; step <= 60; step++) {
      curr = applyMutation(
        curr,
        { type: 'meta:update', patch: { title: `世界阶段 ${step}` } },
        { recordLog: false },
      ).document;
      undoMgr.push(curr);
    }

    expect(undoMgr.getHistorySize()).toEqual({ past: 50, future: 0, maxDepth: 50 });
    expect(undoMgr.getCurrent().meta.title).toBe('世界阶段 60');

    // Undo all 50 steps back to step 10
    for (let i = 0; i < 50; i++) {
      expect(undoMgr.undo()).not.toBeNull();
    }
    expect(undoMgr.canUndo()).toBe(false);
    expect(undoMgr.getCurrent().meta.title).toBe('世界阶段 10');

    // Redo 25 steps to step 35
    for (let i = 0; i < 25; i++) {
      expect(undoMgr.redo()).not.toBeNull();
    }
    expect(undoMgr.getCurrent().meta.title).toBe('世界阶段 35');
    expect(undoMgr.canRedo()).toBe(true);

    // Pushing a new change clears future branch
    const branched = applyMutation(
      undoMgr.getCurrent(),
      { type: 'meta:update', patch: { title: '分支世界' } },
      { recordLog: false },
    ).document;
    undoMgr.push(branched);
    expect(undoMgr.canRedo()).toBe(false);
    expect(undoMgr.getCurrent().meta.title).toBe('分支世界');
  });
});

describe('Layered Precision Hit-Testing & Helpers', () => {
  it('enforces priority order: overlay > settlement > annotation > route > realm > cell > none', () => {
    const base = generateDocument('hittest-world', { cellCount: 1400, realmCount: 4 });
    const settle = base.layers.settlements[0];
    const route = base.layers.routes[0];

    const withAnn = applyMutation(base, {
      type: 'annotation:upsert',
      annotation: {
        id: 'ann_hit',
        kind: 'pin',
        text: '测试点',
        position: [settle.position[0] + 2, settle.position[1] + 2],
      },
    });
    const scene = withAnn.scene;

    const overlayPin: TransientOverlayPin = {
      id: 'pin_party',
      namespace: 'campaign',
      kind: 'party',
      label: '调查小队',
      position: [settle.position[0], settle.position[1]],
    };

    // 1. Overlay wins over settlement & annotation at same spot
    const hitOverlay = hitTest(scene, settle.position, 14, [overlayPin]);
    expect(hitOverlay.kind).toBe('overlay');
    expect(hitOverlay.entityId).toBe('pin_party');
    expect(hitOverlay.terrainInfo).toBeDefined();

    // 2. Settlement wins over annotation when no overlay present
    const hitSettlement = hitTest(scene, settle.position, 14, []);
    expect(hitSettlement.kind).toBe('settlement');
    expect(hitSettlement.entityId).toBe(settle.id);

    // 3. Annotation hit when outside settlement radius
    const farAnnDoc = applyMutation(withAnn.document, {
      type: 'annotation:upsert',
      annotation: {
        id: 'ann_solo',
        kind: 'pin',
        text: '独立标注',
        position: [120, 120],
      },
    });
    const hitAnn = hitTest(farAnnDoc.scene, [123, 121], 14);
    expect(hitAnn.kind).toBe('annotation');
    expect(hitAnn.entityId).toBe('ann_solo');

    // 4. Route hit on polyline midpoint away from settlements/annotations
    const withSoloRoute = applyMutation(farAnnDoc.document, {
      type: 'route:create',
      route: {
        id: 'route_solo_hit',
        name: '北境试航线',
        kind: 'sea_lane',
        waypoints: [
          [20, 40],
          [80, 40],
        ],
      },
    });
    const hitSoloRoute = hitTest(withSoloRoute.scene, [50, 43], 12);
    expect(hitSoloRoute.kind).toBe('route');
    expect(hitSoloRoute.entityId).toBe('route_solo_hit');

    // Keep reference to generated route sanity as well
    if (route && route.waypoints.length >= 2) {
      const midIdx = Math.floor(route.waypoints.length / 2);
      const a = route.waypoints[Math.max(0, midIdx - 1)];
      const b = route.waypoints[midIdx];
      const midPt: Vec2 = [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5];
      const hitRoute = hitTest(scene, midPt, 14);
      expect(['route', 'settlement', 'annotation']).toContain(hitRoute.kind);
    }

    // 5. Realm hit on a realm cell far from settlements/routes
    const isolatedRealmCell = scene.cells.find(
      (c) =>
        c.isLand &&
        c.realmId !== null &&
        scene.settlements.every(
          (s) => Math.hypot(s.position[0] - c.center[0], s.position[1] - c.center[1]) > 40,
        ) &&
        scene.routes.every((r) =>
          r.waypoints.every(
            (wp) => Math.hypot(wp[0] - c.center[0], wp[1] - c.center[1]) > 35,
          ),
        ),
    );
    if (isolatedRealmCell) {
      const hitRealm = hitTest(scene, isolatedRealmCell.center, 12);
      expect(hitRealm.kind).toBe('realm');
      expect(hitRealm.entityId).toBe(isolatedRealmCell.realmId);
      expect(hitRealm.terrainInfo?.isLand).toBe(true);
    }

    // 6. Ocean cell hit returns 'cell' with isLand: false
    const deepOceanCell = scene.cells.find(
      (c) =>
        !c.isLand &&
        c.biome === 'ocean' &&
        scene.routes.every((r) =>
          r.waypoints.every(
            (wp) => Math.hypot(wp[0] - c.center[0], wp[1] - c.center[1]) > 35,
          ),
        ),
    )!;
    const hitOcean = hitTest(scene, deepOceanCell.center, 10);
    expect(hitOcean.kind).toBe('cell');
    expect(hitOcean.terrainInfo?.isLand).toBe(false);

    // 7. Out-of-bounds hit returns 'none'
    const hitOob = hitTest(scene, [-50, -50], 14);
    expect(hitOob.kind).toBe('none');

    // Entity counts & bounds helpers
    const counts = getEntityCounts(withAnn.document);
    expect(counts.settlements).toBe(withAnn.document.layers.settlements.length);
    expect(counts.realms).toBe(withAnn.document.layers.realms.length);
    expect(findEntityBounds(withAnn.document, scene, 'settlements', settle.id)).not.toBeNull();
    expect(
      findEntityBounds(withAnn.document, scene, 'realms', withAnn.document.layers.realms[0].id),
    ).not.toBeNull();
  });
});

describe('Extreme Parameters & 4,500-Cell Performance Budget', () => {
  it('survives extreme edge parameters (all ocean, all land, 0 realms, tiny cellCount) without crashing', () => {
    const cases = [
      { seed: 'all-ocean', params: { cellCount: 800, seaLevel: 1.0, realmCount: 6 } },
      { seed: 'all-land', params: { cellCount: 800, seaLevel: 0.0, realmCount: 4 } },
      {
        seed: 'no-realms',
        params: { cellCount: 800, seaLevel: 0.45, realmCount: 0, settlementDensity: 0 },
      },
      { seed: 'tiny-mesh', params: { cellCount: 150, seaLevel: 0.45, realmCount: 2 } },
    ] as const;

    for (const c of cases) {
      const doc = generateDocument(c.seed, c.params);
      expect(validateDocument(doc).ok).toBe(true);
      const scene = buildRenderScene(doc);
      expect(scene.cells.length).toBeGreaterThanOrEqual(100);
      for (const cell of scene.cells) {
        expect(Number.isFinite(cell.elevation)).toBe(true);
      }
    }
  });

  it('meets performance targets for 4,500-cell cold generation and incremental local brush updates', () => {
    clearEngineCaches();

    const t0 = performance.now();
    const doc = generateDocument('perf-benchmark-4500', {
      cellCount: 4500,
      template: 'single-continent',
      realmCount: 6,
      settlementDensity: 0.5,
    });
    const scene = buildRenderScene(doc);
    const fullMs = performance.now() - t0;

    expect(scene.mesh.cellCount).toBeGreaterThanOrEqual(4000);
    expect(scene.landmasses.length).toBeGreaterThan(0);

    // Local terrain brush update (Mesh & base elevation cached!)
    const sampleLand = scene.cells.find((c) => c.isLand)!;
    const tBrush0 = performance.now();
    const brushResult = applyMutation(doc, {
      type: 'terrain:modify',
      mode: 'raise',
      center: sampleLand.center,
      radius: 75,
      delta: 0.18,
    });
    const brushMs = performance.now() - tBrush0;
    expect(brushResult.scene.revision).toBeGreaterThan(scene.revision);

    // Fast entity-only edit (Stages 1-4 fully cached!)
    const tEdit0 = performance.now();
    applyMutation(brushResult.document, {
      type: 'settlement:create',
      settlement: {
        name: '疾风前哨',
        kind: 'fortress',
        position: sampleLand.center,
      },
    });
    const entityEditMs = performance.now() - tEdit0;

    // Report timings in test output for verification visibility
    console.info(
      `[engine-perf] cells=${scene.mesh.cellCount} | coldFull=${fullMs.toFixed(1)}ms | terrainBrush=${brushMs.toFixed(1)}ms | entityEdit=${entityEditMs.toFixed(1)}ms`,
    );

    // Generous CI safety margins while targeting <250ms full / <40ms brush
    expect(fullMs).toBeLessThan(600);
    expect(brushMs).toBeLessThan(150);
    expect(entityEditMs).toBeLessThan(50);
  });
});
