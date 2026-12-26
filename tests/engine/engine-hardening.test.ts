/**
 * Wave 3 Engine & Schema Hardening Suite (`ENG-22`)
 *
 * Covers:
 * 1. JSON Schema vs runtime Zod sync (`ENG-15`)
 * 2. Strict monotonic downhill hydrology & coastline clipping across 10 seeds (`ENG-07`)
 * 3. Custom-polygon realms, holes, parabolic air_lane hitTest, lakes blocking A*, eraPreset rail gate (`ENG-02..06`, `ENG-18`, `ENG-23`)
 * 4. COW Undo (50 steps), O(1) revision, timeline extras, Z-layer isolation, security/budget validation, GeoJSON WGS84 & localScale (`ENG-13`, `ENG-14`, `ENG-16`, `ENG-19`, `XMOD-03`, `XMOD-04`)
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  applyMutation,
  buildAirLaneArc,
  buildRenderScene,
  clearEngineCaches,
  createSnapshot,
  createUndoManager,
  findTerrainPath,
  generateDocument,
  getDocumentRevision,
  getOrBuildMesh,
  hitTest,
  resolveStreetLayoutForLayer,
  switchSnapshot,
} from '../../src/engine';
import { getOrBuildHydrologyStage } from '../../src/engine/generator';
import { STREET_LAYOUT_EXTENSION_KEY, STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY } from '../../src/engine/extensionKeys';
import { ATLAS_MANIFEST_FORMAT } from '../../src/schema/atlas';
import { exportToGeoJSON } from '../../src/schema/geojson';
import type { MapDocumentV1, Vec2 } from '../../src/schema/types';
import {
  MAX_DOCUMENT_JSON_BYTES,
  validateAtlasManifest,
  validateDocument,
  validateWorldMutation,
} from '../../src/schema/validate';

const EXPECTED_MUTATION_TYPES = [
  'terrain:modify',
  'terrain:recomputeHydrology',
  'geography:add_river',
  'geography:add_lake',
  'geography:remove',
  'realm:addPolygon',
  'realm:clearCustomGeometry',
  'province:addPolygon',
  'province:transferRealm',
  'scale:update',
  'territory:transfer',
  'realm:create',
  'settlement:create',
  'settlement:update',
  'settlement:remove',
  'route:create',
  'route:update',
  'route:remove',
  'realm:update',
  'realm:merge',
  'realm:remove',
  'province:create',
  'province:update',
  'province:remove',
  'region:upsert',
  'region:remove',
  'annotation:upsert',
  'annotation:remove',
  'meta:update',
  'world:batch',
] as const;

function makeSquareRing(cx: number, cy: number, half: number): Vec2[] {
  return [
    [cx - half, cy - half],
    [cx + half, cy - half],
    [cx + half, cy + half],
    [cx - half, cy + half],
  ];
}

function makeDummyStreetLayout(id: string) {
  return {
    settlementKind: 'city',
    style: 'walled_city',
    waterFeatures: [],
    streets: [],
    blocks: [],
    name: id,
  };
}

describe('ENG-15: JSON Schema vs Runtime Zod Sync', () => {
  it('syncs all 30 mutation types and key numeric/array bounds with schemas/map-document.v1.schema.json', () => {
    const schemaPath = resolve(process.cwd(), 'schemas/map-document.v1.schema.json');
    interface JsonSchemaNode {
      properties?: Record<string, JsonSchemaNode>;
      minimum?: number;
      maximum?: number;
      maxItems?: number;
      enum?: string[];
      allOf?: Array<{ if?: { properties?: { type?: { const?: string } } } }>;
      $defs?: Record<string, JsonSchemaNode>;
    }
    const raw = JSON.parse(readFileSync(schemaPath, 'utf8')) as JsonSchemaNode;

    const defs = raw.$defs ?? {};
    expect(
      defs.GeneratorParams?.properties?.cellCount?.minimum ??
        raw.properties?.generator?.properties?.params?.properties?.cellCount?.minimum,
    ).toBe(16);
    expect(defs.BackdropImageConfig?.properties?.brightness?.maximum).toBe(3);

    const metaTagsMax =
      defs.MapMeta?.properties?.tags?.maxItems ??
      raw.properties?.meta?.properties?.tags?.maxItems;
    expect(metaTagsMax).toBe(64);

    const viewZoomMax =
      defs.ViewState?.properties?.viewport?.properties?.zoom?.maximum ??
      raw.properties?.view?.properties?.viewport?.properties?.zoom?.maximum;
    expect(viewZoomMax).toBe(64);

    // Collect all mutation type constants in if/then branches
    const allOfBranches =
      defs.WorldEventLogEntry?.properties?.mutation?.allOf ?? [];
    const schemaMutationTypes = new Set(
      allOfBranches
        .map((b) => b.if?.properties?.type?.const)
        .filter((v): v is string => typeof v === 'string'),
    );
    expect(schemaMutationTypes.size).toBe(30);
    for (const mutType of EXPECTED_MUTATION_TYPES) {
      expect(schemaMutationTypes.has(mutType), `missing mutation branch: ${mutType}`).toBe(true);
    }

    // TerrainModifyMutation enum includes 'smooth'
    const terrainModeEnum: string[] = defs.TerrainModifyMutation?.properties?.mode?.enum ?? [];
    expect(terrainModeEnum).toContain('smooth');

    // Runtime Zod accepts boundary values matching JSON Schema
    const smoothCheck = validateWorldMutation({
      type: 'terrain:modify',
      mode: 'smooth',
      center: [400, 300],
      radius: 40,
      strength: 0.5,
    });
    expect(smoothCheck.ok).toBe(true);

    const doc = generateDocument('schema-sync-seed', { cellCount: 16 });
    doc.meta.tags = Array.from({ length: 64 }, (_, i) => `t${i}`);
    doc.view.viewport.zoom = 64;
    doc.zLayers = [
      {
        id: 'surface',
        kind: 'surface',
        zIndex: 0,
        label: 'Surface',
        enabled: true,
        backdrop: {
          assetId: 'bg-1',
          hash: 'a'.repeat(64),
          mimeType: 'image/png',
          width: 100,
          height: 100,
          byteSize: 123,
          opacity: 1,
          brightness: 3,
        },
      },
    ];
    const docCheck = validateDocument(doc);
    expect(docCheck.ok).toBe(true);
  });
});

describe('ENG-07: Strict Monotonic Downhill Hydrology & Coastline Clipping', () => {
  const seeds = [
    'hydro-01',
    'hydro-02',
    'hydro-03',
    'hydro-04',
    'hydro-05',
    'hydro-06',
    'hydro-07',
    'hydro-08',
    'hydro-09',
    'hydro-10',
  ];

  it('keeps procedural rivers monotonic downhill (<= 0.005) and clipped near coast across 10 seeds', () => {
    for (const seed of seeds) {
      const doc = generateDocument(seed, {
        template: 'single-continent',
        cellCount: 900,
        moisture: 0.55,
        roughness: 0.65,
      });
      const hydro = getOrBuildHydrologyStage(doc);
      const scene = buildRenderScene(doc);
      const proceduralRivers = scene.rivers.filter((r) => !r.id.startsWith('custom_'));
      expect(proceduralRivers.length, `seed ${seed} should emit rivers`).toBeGreaterThan(0);

      for (const river of proceduralRivers) {
        const pts = river.points;
        expect(pts.length).toBeGreaterThanOrEqual(2);

        let prevFilledElev = Infinity;
        for (let i = 0; i < pts.length; i++) {
          const cid = scene.mesh.findCell(pts[i][0], pts[i][1]);
          const filledElev = hydro.filledElevation[cid];
          if (i > 0) {
            expect(
              filledElev - prevFilledElev,
              `seed=${seed} river=${river.id} idx=${i} filledElevation rose ${prevFilledElev.toFixed(4)} -> ${filledElev.toFixed(4)}`,
            ).toBeLessThanOrEqual(0.005);
          }
          prevFilledElev = Math.min(prevFilledElev, filledElev);
        }

        // River must terminate at the shoreline (never overshoot across multiple ocean cells)
        const penultCid = scene.mesh.findCell(pts[pts.length - 2][0], pts[pts.length - 2][1]);
        expect(
          scene.cells[penultCid].isLand,
          `seed=${seed} river=${river.id} overshot ocean (penultimate cell ${penultCid} is water)`,
        ).toBe(true);
      }
    }
  });

  it('preserves strict monotonic downhill hydrology after terrain:recomputeHydrology', () => {
    const doc = generateDocument('hydro-recompute-seed', {
      template: 'single-continent',
      cellCount: 1000,
      moisture: 0.55,
      roughness: 0.65,
    });
    const baseScene = buildRenderScene(doc);
    const landCell = baseScene.cells.find((c) => c.isLand && c.elevation > baseScene.seaLevel + 0.12)!;
    const raised = applyMutation(doc, {
      type: 'world:batch',
      mutations: [
        {
          type: 'terrain:modify',
          mode: 'raise',
          center: landCell.center,
          radius: 95,
          delta: 0.25,
          skipHydrology: true,
        },
        {
          type: 'terrain:recomputeHydrology',
          recomputeBiomes: true,
        },
      ],
    });
    const hydro = getOrBuildHydrologyStage(raised.document);
    const scene = raised.scene;
    for (const river of scene.rivers.filter((r) => !r.id.startsWith('custom_'))) {
      let prevFilledElev = Infinity;
      for (let i = 0; i < river.points.length; i++) {
        const cid = scene.mesh.findCell(river.points[i][0], river.points[i][1]);
        const filledElev = hydro.filledElevation[cid];
        if (i > 0) {
          expect(filledElev - prevFilledElev).toBeLessThanOrEqual(0.005);
        }
        prevFilledElev = Math.min(prevFilledElev, filledElev);
      }
    }
  });
});

describe('ENG-02..06, ENG-18, ENG-23: Custom Realms, HitTest, Lakes & Era Gate', () => {
  it('preserves Voronoi mainland polygons across realm:addPolygon, province:transferRealm, realm:merge & realm:remove', () => {
    const doc0 = generateDocument('custom-poly-seed', {
      template: 'single-continent',
      cellCount: 1200,
      realmCount: 5,
    });
    const scene0 = buildRenderScene(doc0);
    expect(scene0.realms.length).toBeGreaterThanOrEqual(4);
    const target = scene0.realms[0];
    const other = scene0.realms[1];
    const third = scene0.realms[2];
    const origPolyCount = target.polygons.length;
    expect(origPolyCount).toBeGreaterThan(0);

    // 1. Add a custom polygon annex in the ocean corner (append mode keeps Voronoi mainland)
    const added = applyMutation(doc0, {
      type: 'realm:addPolygon',
      realmId: target.id,
      ring: makeSquareRing(120, 120, 45),
      mode: 'append',
    });
    const afterAddRealm = added.scene.realms.find((r) => r.id === target.id)!;
    expect(afterAddRealm.polygons.length).toBeGreaterThanOrEqual(origPolyCount + 1);
    const mainlandHit = hitTest(added.scene, target.labelAnchor, 10, [], {
      layerVisibility: { settlements: false, routes: false, annotations: false, provinces: false, realms: true },
    });
    expect(mainlandHit.kind).toBe('realm');
    expect(mainlandHit.entityId).toBe(target.id);

    // 2. Transfer a province owned by `other` to `target` (keeps custom geometry intact)
    const otherProv = (added.scene.provinces ?? []).find((p) => p.realmId === other.id);
    let docAfterProv = added.document;
    if (otherProv) {
      const transferred = applyMutation(docAfterProv, {
        type: 'province:transferRealm',
        id: otherProv.id,
        targetRealmId: target.id,
      });
      docAfterProv = transferred.document;
      const rAfterProv = transferred.scene.realms.find((r) => r.id === target.id)!;
      expect(rAfterProv.polygons.length).toBeGreaterThanOrEqual(1);
    }

    // 3. Merge `third` into `target`
    const merged = applyMutation(docAfterProv, {
      type: 'realm:merge',
      sourceRealmId: third.id,
      targetRealmId: target.id,
    });
    expect(merged.scene.realms.find((r) => r.id === third.id)).toBeUndefined();
    const rAfterMerge = merged.scene.realms.find((r) => r.id === target.id)!;
    expect(rAfterMerge.polygons.length).toBeGreaterThanOrEqual(1);

    // 4. Remove `other` reassigning to `target`
    const removed = applyMutation(merged.document, {
      type: 'realm:remove',
      id: other.id,
      reassignToRealmId: target.id,
    });
    expect(removed.scene.realms.find((r) => r.id === other.id)).toBeUndefined();
    expect(removed.scene.realms.find((r) => r.id === target.id)!.polygons.length).toBeGreaterThanOrEqual(1);
  });

  it('hitTest respects custom realm interior holes and picks parabolic air_lane arcs', () => {
    const doc0 = generateDocument('hittest-holes-air', {
      template: 'single-continent',
      cellCount: 900,
      realmCount: 3,
    });
    doc0.view.eraPreset = 'modern';
    const baseScene = buildRenderScene(doc0);
    const realm = baseScene.realms[0];

    // Replace realm with a donut polygon in a clear ocean region: outer 100..260, hole 145..215
    const donutDoc = applyMutation(doc0, {
      type: 'realm:addPolygon',
      realmId: realm.id,
      ring: makeSquareRing(180, 180, 80),
      holes: [makeSquareRing(180, 180, 35)],
      mode: 'replace',
      smoothPasses: 0,
    }).document;

    const scene = buildRenderScene(donutDoc);
    const vis = {
      settlements: false,
      routes: false,
      annotations: false,
      provinces: false,
      realms: true,
    };

    // Ring body hits the realm
    const bodyHit = hitTest(scene, [120, 180], 6, [], { layerVisibility: vis });
    expect(bodyHit.kind).toBe('realm');
    expect(bodyHit.entityId).toBe(realm.id);

    // Interior hole center MUST NOT hit the surrounding realm
    const holeHit = hitTest(scene, [180, 180], 6, [], { layerVisibility: vis });
    expect(holeHit.entityId).not.toBe(realm.id);

    // Parabolic 2-point air_lane hitTest at the curved apex (isolated from other routes)
    const sA = scene.settlements[0];
    const sB = scene.settlements.reduce((best, s) =>
      Math.hypot(s.position[0] - sA.position[0], s.position[1] - sA.position[1]) >
      Math.hypot(best.position[0] - sA.position[0], best.position[1] - sA.position[1])
        ? s
        : best,
    );
    const airBaseDoc: MapDocumentV1 = {
      ...donutDoc,
      layers: {
        ...donutDoc.layers,
        routes: [],
      },
    };
    const airDoc = applyMutation(airBaseDoc, {
      type: 'route:create',
      route: {
        id: 'air_test_1',
        name: 'Test Air Corridor',
        kind: 'air_lane',
        fromId: sA.id,
        toId: sB.id,
        waypoints: [sA.position, sB.position],
      },
    }).document;
    const createdAirRoute = airDoc.layers.routes[0];
    expect(createdAirRoute).toBeDefined();
    expect(createdAirRoute.kind).toBe('air_lane');
    const airScene = buildRenderScene(airDoc);
    const arcPts = buildAirLaneArc(sA.position, sB.position, {
      width: airDoc.coordinateSystem.width,
      height: airDoc.coordinateSystem.height,
    });
    const dx = sB.position[0] - sA.position[0];
    const dy = sB.position[1] - sA.position[1];
    const len = Math.hypot(dx, dy);
    let nx = -dy / len;
    let ny = dx / len;
    if (ny > 0.05 || (Math.abs(ny) <= 0.05 && nx < 0)) {
      nx = -nx;
      ny = -ny;
    }
    const arcLift = Math.min(len * 0.16, Math.max(24, Math.min(airScene.width, airScene.height) * 0.18));
    // Note: hitTest samples quadratic Bezier with ctrl = mid + n * arcLift -> apex at 0.5 * arcLift
    const apex: Vec2 = [
      (sA.position[0] + sB.position[0]) * 0.5 + nx * (arcLift * 0.5),
      (sA.position[1] + sB.position[1]) * 0.5 + ny * (arcLift * 0.5),
    ];
    expect(arcPts.length).toBeGreaterThanOrEqual(3);
    const airHit = hitTest(airScene, apex, 10, [], {
      layerVisibility: { settlements: false, annotations: false, routes: true, provinces: false, realms: false },
    });
    expect(airHit.kind).toBe('route');
    expect(airHit.entityId).toBe(createdAirRoute.id);
    // Straight chord midpoint far below the parabolic arc must NOT hit the curved route
    const chordMid: Vec2 = [
      (sA.position[0] + sB.position[0]) * 0.5,
      (sA.position[1] + sB.position[1]) * 0.5,
    ];
    const chordHit = hitTest(airScene, chordMid, 6, [], {
      layerVisibility: { settlements: false, annotations: false, routes: true, provinces: false, realms: false },
    });
    expect(chordHit.kind).not.toBe('route');
  });

  it('wms.geography.lakes blocks A* land routes and fantasy era emits zero railways', () => {
    const doc0 = generateDocument('lake-block-fantasy', {
      template: 'single-continent',
      cellCount: 1200,
      realmCount: 4,
    });
    doc0.view.eraPreset = 'fantasy';
    const scene0 = buildRenderScene(doc0);

    // Fantasy-era default world generates ZERO railways (`ENG-05`)
    expect(scene0.routes.filter((r) => r.kind === 'railway')).toHaveLength(0);

    // Find a land pair separated by >= 180u and place a lake right across the midpoint
    const landCells = scene0.cells.filter((c) => c.isLand && !c.isLake);
    const startCell = landCells[Math.floor(landCells.length * 0.2)];
    const endCell = landCells
      .filter((c) => Math.hypot(c.center[0] - startCell.center[0], c.center[1] - startCell.center[1]) > 180)
      .sort(
        (a, b) =>
          Math.hypot(a.center[0] - startCell.center[0], a.center[1] - startCell.center[1]) -
          Math.hypot(b.center[0] - startCell.center[0], b.center[1] - startCell.center[1]),
      )[0];

    const midX = (startCell.center[0] + endCell.center[0]) * 0.5;
    const midY = (startCell.center[1] + endCell.center[1]) * 0.5;
    const lakeHalf = 36;
    const lakePoly = makeSquareRing(midX, midY, lakeHalf);

    const withLake = applyMutation(doc0, {
      type: 'geography:add_lake',
      lake: {
        id: 'blocking_lake_1',
        name: 'Mirror Blocking Lake',
        polygon: lakePoly,
      },
    });

    const mesh = getOrBuildMesh(
      withLake.document.coordinateSystem.width,
      withLake.document.coordinateSystem.height,
      withLake.document.generator.params.cellCount,
      withLake.document.generator.seed,
    );
    const lakeCells = new Set<number>();
    for (const c of withLake.scene.cells) {
      if (
        c.center[0] > midX - lakeHalf &&
        c.center[0] < midX + lakeHalf &&
        c.center[1] > midY - lakeHalf &&
        c.center[1] < midY + lakeHalf
      ) {
        lakeCells.add(c.cellId);
      }
    }
    expect(lakeCells.size).toBeGreaterThan(0);

    const path = findTerrainPath(
      {
        mesh,
        elevation: Float64Array.from(withLake.scene.cells, (c) => c.elevation),
        isLand: Uint8Array.from(withLake.scene.cells, (c) => (c.isLand ? 1 : 0)),
        isLake: Uint8Array.from(withLake.scene.cells, (c) => (c.isLake ? 1 : 0)),
        isShallow: Uint8Array.from(withLake.scene.cells, (c) => (c.biome === 'shallow_sea' ? 1 : 0)),
        seaLevel: withLake.scene.seaLevel,
        biomes: withLake.scene.cells.map((c) => c.biome),
      },
      startCell.center,
      endCell.center,
      'road',
      { allowFallback: false },
    );
    expect(path).not.toBeNull();
    // Verify no interior path waypoint sits deep inside the blocking lake core
    for (const pt of path!) {
      const insideCore =
        pt[0] > midX - lakeHalf * 0.55 &&
        pt[0] < midX + lakeHalf * 0.55 &&
        pt[1] > midY - lakeHalf * 0.55 &&
        pt[1] < midY + lakeHalf * 0.55;
      expect(insideCore, `road cut through lake core at (${pt[0].toFixed(1)}, ${pt[1].toFixed(1)})`).toBe(false);
    }
  });
});

describe('ENG-13, ENG-14, ENG-16, ENG-19, XMOD-03, XMOD-04: COW Undo, Revision, Z-Layer Isolation, Security & GeoJSON', () => {
  it('COW undo manager keeps 50 steps immutable and shares identical doc.extensions references', () => {
    const baseDoc = generateDocument('cow-50-seed', { cellCount: 800, realmCount: 4 });
    baseDoc.extensions = {
      ...baseDoc.extensions,
      'wms.customTestBlob': { payload: 'x'.repeat(1024) },
    };
    const origExtRef = baseDoc.extensions;
    const undo = createUndoManager(baseDoc, 50);

    const rev0 = getDocumentRevision(baseDoc);
    expect(getDocumentRevision(baseDoc)).toBe(rev0);

    let cur = baseDoc;
    const expectedTitles: string[] = [cur.meta.title];
    for (let i = 1; i <= 50; i++) {
      const res = applyMutation(cur, {
        type: 'meta:update',
        patch: { title: `Step ${i}` },
      });
      cur = res.document;
      undo.push(cur);
      expectedTitles.push(`Step ${i}`);
      expect(cur.extensions).toBe(origExtRef);
    }
    expect(getDocumentRevision(cur)).not.toBe(rev0);
    expect(undo.getHistorySize().past).toBe(50);

    for (let i = 49; i >= 0; i--) {
      const prev = undo.undo();
      expect(prev).not.toBeNull();
      expect(prev!.meta.title).toBe(expectedTitles[i]);
      expect(prev!.extensions).toBe(origExtRef);
    }
    expect(undo.canUndo()).toBe(false);
  });

  it('prevents 1F streetLayout bleed onto blank sky/subterranean/4F/__proto__ layers', () => {
    const doc = generateDocument('zlayer-isolation-seed', { cellCount: 400 });
    doc.extensions = {
      ...doc.extensions,
      [STREET_LAYOUT_EXTENSION_KEY]: makeDummyStreetLayout('primary-1f'),
      [STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY]: {
        'floor-1f': { $refLayer: '__primary__' },
        surface: { $refLayer: '__primary__' },
      },
    };

    expect(resolveStreetLayoutForLayer(doc, 'floor-1f')).toBeDefined();
    expect(resolveStreetLayoutForLayer(doc, 'surface')).toBeDefined();
    expect(resolveStreetLayoutForLayer(doc, 'floor-4f')).toBeUndefined();
    expect(resolveStreetLayoutForLayer(doc, 'sky-1')).toBeUndefined();
    expect(resolveStreetLayoutForLayer(doc, 'subterranean')).toBeUndefined();
    expect(resolveStreetLayoutForLayer(doc, '__proto__')).toBeUndefined();
    expect(resolveStreetLayoutForLayer(doc, 'constructor')).toBeUndefined();
  });

  it('timeline switchSnapshot preserves zLayers, verticalPortals and wms.geography', () => {
    const doc0 = generateDocument('timeline-extras-seed', { cellCount: 600 });
    doc0.zLayers = [
      { id: 'surface', kind: 'surface', zIndex: 0, label: 'Surface', enabled: true },
      { id: 'b1', kind: 'subterranean', zIndex: -1, label: 'B1', enabled: true },
    ];
    doc0.verticalPortals = [
      {
        id: 'portal_1',
        label: 'Main Stairs',
        kind: 'stairs',
        fromZLayerId: 'surface',
        toZLayerId: 'b1',
        position: [300, 300],
      },
    ];
    const withLake = applyMutation(doc0, {
      type: 'geography:add_lake',
      lake: { id: 'lake_era1', name: 'Era 1 Lake', polygon: makeSquareRing(400, 400, 30) },
    }).document;

    const snapDoc = createSnapshot(withLake, { id: 'era_1', label: 'Era 1' });
    // Now remove lake and drop B1 layer in active state
    const mutated = applyMutation(snapDoc, {
      type: 'geography:remove',
      kind: 'lake',
      id: 'lake_era1',
    }).document;
    const strippedDoc: MapDocumentV1 = {
      ...mutated,
      zLayers: [mutated.zLayers![0]],
      verticalPortals: [],
    };
    const strippedGeo = strippedDoc.extensions?.['wms.geography'] as { lakes?: unknown[] } | undefined;
    expect(strippedGeo?.lakes ?? []).toHaveLength(0);

    // Switch back to era_1 -> extras must be restored
    const restored = switchSnapshot(strippedDoc, 'era_1').document;
    expect(restored.zLayers).toHaveLength(2);
    expect(restored.verticalPortals).toHaveLength(1);
    const restoredGeo = restored.extensions?.['wms.geography'] as { lakes?: unknown[] } | undefined;
    expect(restoredGeo?.lakes).toHaveLength(1);
  });

  it('validateDocument blocks protocol-relative URLs, detects parentNodeId cycles, counts previewUrl budget, and strips corrupt wms.streetLayout', () => {
    clearEngineCaches();
    // 1. Protocol-relative URL rejected
    const protoDoc = generateDocument('sec-proto-url', { cellCount: 300 });
    protoDoc.zLayers = [
      {
        id: 'surface',
        kind: 'surface',
        zIndex: 0,
        label: 'Surface',
        enabled: true,
        backdrop: {
          assetId: 'bg',
          hash: 'b'.repeat(64),
          mimeType: 'image/png',
          width: 10,
          height: 10,
          byteSize: 10,
          opacity: 1,
          brightness: 1,
          previewUrl: '//evil.example/x.png',
        },
      },
    ];
    expect(validateDocument(protoDoc).ok).toBe(false);

    // 2. parentNodeId cycle rejected in atlas manifest validator (`ENG-19`)
    const cycleManifest = {
      format: ATLAS_MANIFEST_FORMAT,
      schemaVersion: '1.0.0',
      atlasId: 'atlas-1',
      title: 'Cycle Atlas',
      rootNodeId: 'root',
      activeNodeId: 'root',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      nodes: {
        root: {
          nodeId: 'root',
          worldKey: 'main',
          title: 'Root',
          parentNodeId: null,
          scaleKind: 'world',
          metersPerUnit: 5000,
          seed: 'root-seed',
          generatorId: 'voronoi-world',
          status: 'materialized',
        },
        a: {
          nodeId: 'a',
          worldKey: 'main::a',
          title: 'A',
          parentNodeId: 'b',
          scaleKind: 'region',
          metersPerUnit: 1000,
          seed: 'a-seed',
          generatorId: 'voronoi-world',
          status: 'stub',
        },
        b: {
          nodeId: 'b',
          worldKey: 'main::b',
          title: 'B',
          parentNodeId: 'a',
          scaleKind: 'settlement',
          metersPerUnit: 5,
          seed: 'b-seed',
          generatorId: 'settlement-street',
          status: 'stub',
        },
      },
    };
    const cycleRes = validateAtlasManifest(cycleManifest);
    expect(cycleRes.ok).toBe(false);
    if (!cycleRes.ok) {
      expect(cycleRes.errors.some((e) => e.code === 'CYCLIC_PARENT_NODE')).toBe(true);
    }

    // 3. zLayers[*].backdrop.previewUrl counts toward 20 MB budget
    const bigDoc = generateDocument('sec-preview-budget', { cellCount: 300 });
    const hugePreview = 'data:image/png;base64,' + 'A'.repeat(MAX_DOCUMENT_JSON_BYTES + 1024);
    bigDoc.zLayers = [
      {
        id: 'surface',
        kind: 'surface',
        zIndex: 0,
        label: 'Surface',
        enabled: true,
        backdrop: {
          assetId: 'bg-big',
          hash: 'c'.repeat(64),
          mimeType: 'image/png',
          width: 100,
          height: 100,
          byteSize: 100,
          opacity: 1,
          brightness: 1,
          previewUrl: hugePreview,
        },
      },
    ];
    expect(validateDocument(bigDoc).ok).toBe(false);

    // 4. Corrupt reserved wms.streetLayout is stripped leniently without crashing
    const corruptDoc = generateDocument('sec-corrupt-street', { cellCount: 300 });
    corruptDoc.extensions = {
      ...corruptDoc.extensions,
      [STREET_LAYOUT_EXTENSION_KEY]: { broken: true, streets: 'not-an-array' },
    };
    const corruptRes = validateDocument(corruptDoc);
    expect(corruptRes.ok).toBe(true);
    if (corruptRes.ok) {
      expect(corruptRes.document.extensions?.[STREET_LAYOUT_EXTENSION_KEY]).toBeUndefined();
      expect(corruptRes.warnings.length).toBeGreaterThan(0);
    }
  });

  it('GeoJSON export clamps WGS84 bounds, skips zero-area rings, and attaches localScale on city submaps', () => {
    const doc = generateDocument('geojson-hardening', { cellCount: 400 });
    doc.scaleKind = 'settlement';
    doc.coordinateSystem.geoProjection = {
      preset: 'full-world',
      bounds: [-240, -120, 240, 120],
    };
    doc.layers.realms = [
      {
        id: 'realm_bad_ring',
        name: 'Degenerate Realm',
        type: 'kingdom',
        color: '#336699',
        borderColor: '#112233',
        labelAnchor: [200, 200],
        capitalId: null,
        source: 'manual',
        locked: false,
      },
    ];
    // Inject a collinear zero-area polygon plus an out-of-bounds valid polygon
    doc.extensions = {
      ...doc.extensions,
      'wms.customGeometry': {
        realms: {
          realm_bad_ring: {
            polygons: [
              // Zero-area collinear line
              [[[10, 10], [50, 10], [90, 10], [10, 10]]],
              // Out-of-bounds valid polygon
              [[[-500, -500], [2000, -500], [2000, 1500], [-500, 1500]]],
            ],
          },
        },
      },
    };
    doc.layers.settlements = [
      {
        id: 'set_1',
        name: 'Harbor',
        kind: 'port',
        status: 'thriving',
        position: [-200, -200],
        importance: 3,
        realmId: 'realm_bad_ring',
        source: 'manual',
      },
    ];

    const fc = exportToGeoJSON(doc);
    expect(fc.features.length).toBeGreaterThan(0);

    for (const f of fc.features) {
      expect(f.properties.localScale).toEqual({
        scaleKind: 'settlement',
        units: doc.coordinateSystem.scale.units,
        unitsPerLogicalUnit: doc.coordinateSystem.scale.unitsPerLogicalUnit,
        width: doc.coordinateSystem.width,
        height: doc.coordinateSystem.height,
      });

      const checkCoords = (coords: unknown): void => {
        if (!Array.isArray(coords)) return;
        if (coords.length === 2 && typeof coords[0] === 'number' && typeof coords[1] === 'number') {
          expect(coords[0]).toBeGreaterThanOrEqual(-180);
          expect(coords[0]).toBeLessThanOrEqual(180);
          expect(coords[1]).toBeGreaterThanOrEqual(-90);
          expect(coords[1]).toBeLessThanOrEqual(90);
        } else {
          for (const c of coords) checkCoords(c);
        }
      };
      checkCoords(f.geometry.coordinates);
    }

    // Zero-area ring must be filtered out
    const realmFeature = fc.features.find((f) => f.id === 'realm_bad_ring');
    if (realmFeature && realmFeature.geometry.type === 'MultiPolygon') {
      expect(realmFeature.geometry.coordinates.length).toBe(1);
    } else if (realmFeature && realmFeature.geometry.type === 'Polygon') {
      expect(realmFeature.geometry.coordinates.length).toBe(1);
    }
  });
});
