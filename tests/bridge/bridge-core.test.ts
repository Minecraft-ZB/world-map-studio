import { describe, expect, it } from 'vitest';
import {
  ALL_BRIDGE_ROUTE_KINDS,
  ALL_TERRAIN_MUTATION_OPS,
  ALL_TERRITORY_CONTROL_KINDS,
  baseMapToMapDocument,
  computePolylineLength,
  describeLocationAtTick,
  evaluateWorldAtTick,
  extractOrSynthesizeRegionPolygons,
  filterSnapshotForSpoilers,
  isItemVisibleAtTick,
  isOpaqueIdValid,
  isWmsBaseMapGeometry,
  mapDocumentToBaseMap,
  mapDocumentToSnapshotAtTick,
  slicePolylineByArcLength,
  validateBaseMapDocument,
  validateSnapshotAtTick,
  type BaseMapDocument,
  type MapBindingTable,
  type MapFactionInfo,
  type RouteDelta,
  type TerrainMutation,
  type TerritoryControlDelta,
  type WorldMapSnapshotAtTick,
} from '../../src/bridge';
import {
  applyMutation,
  buildRenderScene,
  createSnapshot,
  generateDocument,
  switchSnapshot,
} from '../../src/engine';
import { polygonArea } from '../../src/engine/geometry';

function createFixtureBaseMap(worldKey?: string): BaseMapDocument {
  const doc: BaseMapDocument = {
    schemaVersion: '1.0.0',
    mapId: worldKey ? `map::${worldKey}` : 'map::main::v1',
    title: worldKey ? `平面 ${worldKey}` : '绯岩古陆',
    originTick: 0,
    bounds: { width: 1600, height: 1000 },
    geometry: null,
    regions: [
      { regionId: 'w_worldA::reg_north', name: '北境高地', center: [400, 250], tags: ['highland'] },
      { regionId: 'zone/a.b:c', name: '裂谷平原', center: [800, 500], tags: ['plains'] },
      { regionId: 'reg:south-coast.03', name: '南岸港湾', center: [1200, 750], tags: ['coast'] },
    ],
    places: [
      { placeId: 'place::ironhold/01', name: '铁砧堡', regionId: 'w_worldA::reg_north', coord: [380, 260], kind: 'fortress' },
      { placeId: 'place/central.hub:2', name: '星轨枢纽', regionId: 'zone/a.b:c', coord: [800, 500], kind: 'capital' },
      { placeId: 'place-south:port.3', name: '赤潮港', regionId: 'reg:south-coast.03', coord: [1220, 740], kind: 'port' },
    ],
  };
  if (worldKey !== undefined) {
    doc.worldKey = worldKey;
  }
  return doc;
}

function createEmptySnapshot(overrides?: Partial<WorldMapSnapshotAtTick>): WorldMapSnapshotAtTick {
  return {
    tick: 100,
    clockTick: 100,
    clockLabel: '第三纪元 · 第 4 章',
    mode: 'current',
    spoilers: false,
    factions: [],
    terrainMutations: [],
    territories: [],
    routes: [],
    pins: [],
    ...overrides,
  };
}

describe('Bridge Contract Validation & Opaque String IDs', () => {
  it('accepts complex opaque string IDs without splitting or numeric coercion and rejects unsafe IDs', () => {
    const validIds = [
      'w_worldA::org_01',
      'zone/a.b:c',
      'place-1.2:3/sub',
      '地名::北境/001.区',
      '000123',
      'urn:worldloom:entity:9f8e7d',
    ];
    for (const id of validIds) {
      expect(isOpaqueIdValid(id)).toBe(true);
    }

    const invalidIds: unknown[] = [
      '',
      '   ',
      null,
      undefined,
      12345,
      '__proto__',
      'constructor',
      'prototype',
      'bad\nid',
      'bad\0id',
      'x'.repeat(513),
    ];
    for (const bad of invalidIds) {
      expect(isOpaqueIdValid(bad)).toBe(false);
    }
  });

  it('validates BaseMapDocument and WorldMapSnapshotAtTick and strips prototype pollution keys', () => {
    const baseJson = JSON.stringify(createFixtureBaseMap());
    const dirtyBase = JSON.parse(
      `{"__proto__":{"polluted":true},"constructor":{"bad":1},${baseJson.slice(1)}`,
    ) as unknown;

    const baseRes = validateBaseMapDocument(dirtyBase);
    expect(baseRes.ok).toBe(true);
    if (baseRes.ok) {
      expect(baseRes.value.mapId).toBe('map::main::v1');
      expect(baseRes.value.regions).toHaveLength(3);
      expect(baseRes.warnings.some((w) => w.code === 'PROTOTYPE_POLLUTION_STRIPPED')).toBe(true);
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    }

    const badBase = validateBaseMapDocument({
      schemaVersion: '2.0.0',
      mapId: '',
      title: '',
      originTick: Number.NaN,
      bounds: { width: -10, height: 0 },
      geometry: null,
      regions: [],
      places: [],
    });
    expect(badBase.ok).toBe(false);
    if (!badBase.ok) {
      expect(badBase.errors.length).toBeGreaterThanOrEqual(5);
    }

    const snap = createEmptySnapshot({
      factions: [
        {
          orgId: 'w_worldA::org_01',
          name: '黑曜帝国',
          color: '#B84A39',
          scaleTier: 'continental',
          scaleWeight: 0.72,
          territoryIds: ['w_worldA::reg_north'],
        },
      ],
      pins: [
        {
          pinId: 'pin::inverted/1',
          kind: 'battle',
          title: '时空倒错测试',
          tickLo: 80,
          tickHi: 60,
        },
      ],
    });
    const snapRes = validateSnapshotAtTick(snap);
    expect(snapRes.ok).toBe(true);
    if (snapRes.ok) {
      expect(snapRes.warnings.some((w) => w.code === 'PIN_TICK_RANGE_INVERTED')).toBe(true);
    }

    const badSnap = validateSnapshotAtTick({
      tick: Number.POSITIVE_INFINITY,
      clockTick: 10,
      mode: 'unknown',
      spoilers: 'no',
      factions: [],
      terrainMutations: [
        { id: 'm1', tick: 1, op: 'meteor_swarm', target: {}, label: 'bad' },
      ],
      territories: [
        { id: 't1', tick: 1, regionId: 'r1', orgId: 'o1', controlKind: 'annexed' },
      ],
      routes: [],
      pins: [],
    });
    expect(badSnap.ok).toBe(false);
    if (!badSnap.ok) {
      expect(badSnap.errors.some((e) => e.code === 'INVALID_TERRAIN_OP')).toBe(true);
      expect(badSnap.errors.some((e) => e.code === 'INVALID_CONTROL_KIND')).toBe(true);
    }
  });
});

describe('Layer 1: All 11 TerrainMutation Ops & revertedAtTick Time Scrubbing', () => {
  it('supports all 11 TerrainMutation ops and restores mutations cleanly when scrubbing backward past revertedAtTick', () => {
    const baseMap = createFixtureBaseMap();
    expect(ALL_TERRAIN_MUTATION_OPS).toHaveLength(11);

    const terrainMutations: TerrainMutation[] = ALL_TERRAIN_MUTATION_OPS.map((op, idx) => ({
      id: `mut::${op}::${idx}`,
      tick: 10 + idx * 5,
      revertedAtTick: op === 'crater' ? 90 : op === 'flood' ? 120 : undefined,
      op,
      target:
        idx % 3 === 0
          ? { regionIds: ['w_worldA::reg_north'] }
          : idx % 3 === 1
            ? { center: [800, 500], radius: 95 }
            : {
                polygon: [
                  [1150, 700],
                  [1280, 700],
                  [1280, 820],
                  [1150, 820],
                ],
              },
      intensity: 0.8,
      label: `剧变_${op}`,
      visibility: 'public',
    }));

    const snapshot = createEmptySnapshot({
      tick: 200,
      clockTick: 200,
      spoilers: false,
      terrainMutations,
    });

    // At tick 80: all 11 ops have tick <= 60 and neither crater (reverted@90) nor flood (reverted@120) is reverted yet
    const at80 = evaluateWorldAtTick(baseMap, snapshot, { targetTick: 80, spoilers: false });
    expect(at80.activeTerrainMutations).toHaveLength(11);
    expect(at80.activeTerrainMutations.map((m) => m.op)).toEqual([...ALL_TERRAIN_MUTATION_OPS]);
    // Verify resolvedCenter computed for regionIds, center, and polygon targets
    for (const mut of at80.activeTerrainMutations) {
      expect(mut.resolvedCenter).toBeDefined();
      expect(Number.isFinite(mut.resolvedCenter![0])).toBe(true);
      expect(Number.isFinite(mut.resolvedCenter![1])).toBe(true);
    }

    // At tick 90: crater is reverted (revertedAtTick <= 90), flood still active
    const at90 = evaluateWorldAtTick(baseMap, snapshot, { targetTick: 90, spoilers: false });
    expect(at90.activeTerrainMutations.some((m) => m.op === 'crater')).toBe(false);
    expect(at90.activeTerrainMutations.some((m) => m.op === 'flood')).toBe(true);
    expect(at90.activeTerrainMutations).toHaveLength(10);

    // At tick 130: both crater & flood are reverted
    const at130 = evaluateWorldAtTick(baseMap, snapshot, { targetTick: 130, spoilers: false });
    expect(at130.activeTerrainMutations).toHaveLength(9);

    // Scrubbing backward to tick 40 restores crater & flood without mutating source snapshot!
    const backTo40 = evaluateWorldAtTick(baseMap, snapshot, { targetTick: 40, spoilers: false });
    expect(backTo40.activeTerrainMutations.some((m) => m.op === 'crater')).toBe(true);
    expect(backTo40.activeTerrainMutations.some((m) => m.op === 'flood')).toBe(true);
    // Mutations with tick > 40 (idx >= 7 -> tick >= 45) must not appear
    expect(backTo40.activeTerrainMutations.every((m) => m.tick <= 40)).toBe(true);
    expect(snapshot.terrainMutations).toHaveLength(11);
  });
});

describe('Layer 2: All 5 Territory controlKinds, Baseline Fallback, Dissolved Factions & OrgBindings', () => {
  it('folds all 5 controlKinds, honors faction.territoryIds fallback, orgId=null clearing, dissolved status, and orgBindings color', () => {
    const baseMap: BaseMapDocument = {
      ...createFixtureBaseMap(),
      regions: [
        { regionId: 'r::1', name: '北领', center: [200, 200] },
        { regionId: 'r::2', name: '西领', center: [400, 200] },
        { regionId: 'r::3', name: '中领', center: [600, 200] },
        { regionId: 'r::4', name: '东领', center: [800, 200] },
        { regionId: 'r::5', name: '南领', center: [1000, 200] },
        { regionId: 'r::6', name: '荒领', center: [1200, 200] },
      ],
    };

    const factions: MapFactionInfo[] = [
      {
        orgId: 'w_worldA::org_01',
        name: '旧日王朝',
        color: '#884422',
        scaleTier: 'continental',
        scaleWeight: 0.6,
        dissolved: true,
        territoryIds: ['r::1', 'r::6'],
      },
      {
        orgId: 'org/coalition.02:east',
        name: '铁誓同盟',
        scaleTier: 'regional',
        scaleWeight: 0.4,
      },
    ];

    expect(ALL_TERRITORY_CONTROL_KINDS).toHaveLength(5);
    const territories: TerritoryControlDelta[] = [
      { id: 'd1', tick: 10, regionId: 'r::2', orgId: 'org/coalition.02:east', controlKind: 'occupied' },
      {
        id: 'd2',
        tick: 20,
        regionId: 'r::3',
        orgId: 'w_worldA::org_01',
        controlKind: 'contested',
        contestedByOrgIds: ['org/coalition.02:east'],
      },
      { id: 'd3', tick: 30, regionId: 'r::4', orgId: 'org/coalition.02:east', controlKind: 'vassal' },
      { id: 'd4', tick: 40, regionId: 'r::5', orgId: 'org/coalition.02:east', controlKind: 'influence' },
      // r::6 starts in baseline territoryIds of w_worldA::org_01, then becomes unclaimed at tick 50
      { id: 'd5', tick: 50, regionId: 'r::6', orgId: null, controlKind: 'sovereign' },
      // r::2 flips to sovereign at tick 80
      { id: 'd6', tick: 80, regionId: 'r::2', orgId: 'org/coalition.02:east', controlKind: 'sovereign' },
    ];

    const bindings: MapBindingTable = {
      placeBindings: {},
      orgBindings: {
        'org/coalition.02:east': { color: '#22AA88', borderColor: '#115544' },
      },
    };

    const snapshot = createEmptySnapshot({
      tick: 60,
      clockTick: 100,
      factions,
      territories,
    });

    const at60 = evaluateWorldAtTick(baseMap, snapshot, { targetTick: 60, bindings });
    // r::1 falls back to baseline faction.territoryIds!
    expect(at60.territoryByRegionId['r::1'].source).toBe('baseline');
    expect(at60.territoryByRegionId['r::1'].orgId).toBe('w_worldA::org_01');
    expect(at60.territoryByRegionId['r::1'].controlKind).toBe('sovereign');
    expect(at60.territoryByRegionId['r::1'].dissolved).toBe(true);

    // r::2 is occupied at tick 60 and gets orgBindings custom color
    expect(at60.territoryByRegionId['r::2'].controlKind).toBe('occupied');
    expect(at60.territoryByRegionId['r::2'].color).toBe('#22AA88');
    expect(at60.territoryByRegionId['r::2'].borderColor).toBe('#115544');

    // r::3 contested with resolved contender name
    expect(at60.territoryByRegionId['r::3'].controlKind).toBe('contested');
    expect(at60.territoryByRegionId['r::3'].contestedByOrgIds).toEqual(['org/coalition.02:east']);
    expect(at60.territoryByRegionId['r::3'].contestedByNames).toEqual(['铁誓同盟']);

    // r::4 vassal, r::5 influence, r::6 cleared to orgId = null overriding baseline
    expect(at60.territoryByRegionId['r::4'].controlKind).toBe('vassal');
    expect(at60.territoryByRegionId['r::5'].controlKind).toBe('influence');
    expect(at60.territoryByRegionId['r::6'].orgId).toBeNull();

    // At tick 85: r::2 folds forward to sovereign
    const at85 = evaluateWorldAtTick(baseMap, snapshot, { targetTick: 85, bindings });
    expect(at85.territoryByRegionId['r::2'].controlKind).toBe('sovereign');
    expect(at85.territoryByRegionId['r::2'].deltaId).toBe('d6');
  });
});

describe('Layer 3: All 8 Route Kinds, Waypoint Priority & Exact Arc-Length Slicing', () => {
  it('slices building polylines by exact cumulative arc-length from progress 0 to 1', () => {
    const lShape: [number, number][] = [
      [0, 0],
      [100, 0],
      [100, 100],
    ];

    const s0 = slicePolylineByArcLength(lShape, 0);
    expect(s0.builtPolyline).toEqual([]);
    expect(s0.plannedPolyline).toEqual(lShape);
    expect(s0.totalLength).toBeCloseTo(200, 6);
    expect(s0.builtLength).toBeCloseTo(0, 6);

    const s25 = slicePolylineByArcLength(lShape, 0.25);
    expect(s25.builtPolyline).toEqual([
      [0, 0],
      [50, 0],
    ]);
    expect(s25.plannedPolyline).toEqual([
      [50, 0],
      [100, 0],
      [100, 100],
    ]);
    expect(computePolylineLength(s25.builtPolyline)).toBeCloseTo(50, 6);
    expect(computePolylineLength(s25.plannedPolyline)).toBeCloseTo(150, 6);

    const s50 = slicePolylineByArcLength(lShape, 0.5);
    expect(s50.builtPolyline).toEqual([
      [0, 0],
      [100, 0],
    ]);
    expect(s50.plannedPolyline).toEqual([
      [100, 0],
      [100, 100],
    ]);

    const s75 = slicePolylineByArcLength(lShape, 0.75);
    expect(s75.builtPolyline).toEqual([
      [0, 0],
      [100, 0],
      [100, 50],
    ]);
    expect(s75.plannedPolyline).toEqual([
      [100, 50],
      [100, 100],
    ]);
    expect(computePolylineLength(s75.builtPolyline)).toBeCloseTo(150, 6);
    expect(computePolylineLength(s75.plannedPolyline)).toBeCloseTo(50, 6);

    const s100 = slicePolylineByArcLength(lShape, 1);
    expect(s100.builtPolyline).toEqual(lShape);
    expect(s100.plannedPolyline).toEqual([]);
    expect(s100.builtLength).toBeCloseTo(200, 6);
  });

  it('folds all 8 route kinds by opaque routeId and resolves waypoint coords (binding > basePlace > waypoint)', () => {
    const baseMap = createFixtureBaseMap();
    expect(ALL_BRIDGE_ROUTE_KINDS).toHaveLength(8);

    const routes: RouteDelta[] = ALL_BRIDGE_ROUTE_KINDS.map((kind, idx) => ({
      id: `rd::${kind}::v1`,
      routeId: `route::kind/${kind}:0${idx}`,
      tick: 10,
      kind,
      name: `线路_${kind}`,
      waypoints: [
        { placeId: 'place::ironhold/01', coord: [0, 0] },
        { placeId: 'place/central.hub:2', coord: [10, 10] },
        { coord: [1100, 500] },
      ],
      status: kind === 'railway' ? 'building' : kind === 'barrier' ? 'planned' : 'active',
      progress: kind === 'railway' ? 0.6 : undefined,
    }));

    // Add a later railway delta advancing progress to 0.85 at tick 50
    routes.push({
      id: 'rd::railway::v2',
      routeId: 'route::kind/railway:00',
      tick: 50,
      kind: 'railway',
      name: '蒸汽干线铁路',
      waypoints: [
        { placeId: 'place::ironhold/01', coord: [0, 0] },
        { placeId: 'place/central.hub:2', coord: [10, 10] },
        { coord: [1100, 500] },
      ],
      status: 'building',
      progress: 0.85,
    });

    const bindings: MapBindingTable = {
      placeBindings: {
        // Override place::ironhold/01 from [380, 260] -> [300, 500]
        'place::ironhold/01': { coord: [300, 500], regionId: 'w_worldA::reg_north' },
      },
      orgBindings: {},
    };

    const snapshot = createEmptySnapshot({ tick: 20, clockTick: 60, routes });
    const at20 = evaluateWorldAtTick(baseMap, snapshot, { targetTick: 20, bindings });
    expect(at20.routes).toHaveLength(8);

    const rail20 = at20.routes.find((r) => r.routeId === 'route::kind/railway:00')!;
    // Waypoint 0 from binding [300, 500], Waypoint 1 from baseMap.places [800, 500], Waypoint 2 from raw waypoint [1100, 500]
    expect(rail20.polyline).toEqual([
      [300, 500],
      [800, 500],
      [1100, 500],
    ]);
    expect(rail20.waypoints.map((w) => w.coordSource)).toEqual([
      'binding',
      'base_place',
      'waypoint',
    ]);
    // Total length = 500 + 300 = 800; progress 0.6 => builtLength = 480 => split at [780, 500]
    expect(rail20.totalLength).toBeCloseTo(800, 6);
    expect(rail20.builtLength).toBeCloseTo(480, 6);
    expect(rail20.builtPolyline).toEqual([
      [300, 500],
      [780, 500],
    ]);
    expect(rail20.plannedPolyline).toEqual([
      [780, 500],
      [800, 500],
      [1100, 500],
    ]);

    const barrier = at20.routes.find((r) => r.kind === 'barrier')!;
    expect(barrier.builtPolyline).toEqual([]);
    expect(barrier.plannedPolyline).toHaveLength(3);

    // At tick 50: railway advances to 85% (680 of 800 => [980, 500])
    const at50 = evaluateWorldAtTick(baseMap, snapshot, { targetTick: 50, bindings });
    const rail50 = at50.routes.find((r) => r.routeId === 'route::kind/railway:00')!;
    expect(rail50.name).toBe('蒸汽干线铁路');
    expect(rail50.builtPolyline).toEqual([
      [300, 500],
      [800, 500],
      [980, 500],
    ]);
    expect(rail50.plannedPolyline).toEqual([
      [980, 500],
      [1100, 500],
    ]);
  });
});

describe('Blind-Play Anti-Spoiler Ironclad Gate (spoilers === false)', () => {
  it('blocks 100% of future ticks, secret, and restricted items across spoiler gate, evaluator, unboundPlaces, and briefings while allowing playerVisible=true', () => {
    const baseMap = createFixtureBaseMap();
    const snapshot = createEmptySnapshot({
      tick: 100,
      clockTick: 100,
      clockLabel: '历元 100',
      spoilers: false,
      factions: [
        { orgId: 'org::crown', name: '冠冕王国', territoryIds: ['w_worldA::reg_north'] },
        { orgId: 'org::shadow', name: '暗影密会' },
        { orgId: 'org::future', name: '未来天灾军团' },
      ],
      terrainMutations: [
        {
          id: 'mut::public',
          tick: 50,
          revertedAtTick: 180,
          op: 'crater',
          target: { regionIds: ['w_worldA::reg_north'] },
          label: '公开陨石坑',
          visibility: 'public',
        },
        {
          id: 'mut::secret_hidden',
          tick: 40,
          op: 'rift',
          target: { regionIds: ['w_worldA::reg_north'] },
          label: '机密深渊裂隙',
          visibility: 'secret',
        },
        {
          id: 'mut::restricted_hidden',
          tick: 40,
          op: 'scorch',
          target: { regionIds: ['w_worldA::reg_north'] },
          label: '受限焦土密令',
          visibility: 'restricted',
        },
        {
          id: 'mut::secret_revealed',
          tick: 45,
          op: 'uplift',
          target: { regionIds: ['w_worldA::reg_north'] },
          label: '玩家已目击的神秘隆起',
          visibility: 'secret',
          playerVisible: true,
        },
        {
          id: 'mut::future',
          tick: 150,
          op: 'continent_split',
          target: { regionIds: ['w_worldA::reg_north'] },
          label: '未来裂海大灾变',
          visibility: 'public',
        },
      ],
      territories: [
        {
          id: 't::secret',
          tick: 60,
          regionId: 'w_worldA::reg_north',
          orgId: 'org::shadow',
          controlKind: 'occupied',
          visibility: 'secret',
        },
        {
          id: 't::future',
          tick: 120,
          regionId: 'w_worldA::reg_north',
          orgId: 'org::future',
          controlKind: 'occupied',
          visibility: 'public',
        },
      ],
      routes: [
        {
          id: 'r::secret',
          routeId: 'route::secret_tunnel',
          tick: 50,
          kind: 'portal',
          name: '暗影秘密传送阵',
          waypoints: [
            { placeId: 'place::ironhold/01', coord: [380, 260] },
            { coord: [500, 300] },
          ],
          status: 'active',
          visibility: 'secret',
        },
        {
          id: 'r::future',
          routeId: 'route::future_rail',
          tick: 140,
          kind: 'railway',
          name: '未来超高速磁轨',
          waypoints: [
            { placeId: 'place::ironhold/01', coord: [380, 260] },
            { coord: [600, 300] },
          ],
          status: 'active',
          visibility: 'public',
        },
      ],
      pins: [
        {
          pinId: 'pin::public',
          kind: 'battle',
          title: '公开边疆遭遇战',
          placeId: 'place::ironhold/01',
          tickLo: 80,
          tickHi: 120,
          importance: 4,
          visibility: 'public',
        },
        {
          pinId: 'pin::secret_unbound',
          kind: 'catastrophe',
          title: '机密暗杀阴谋',
          placeId: 'place::secret_lair',
          regionId: 'w_worldA::reg_north',
          tickLo: 80,
          tickHi: 120,
          importance: 5,
          visibility: 'secret',
        },
        {
          pinId: 'pin::restricted_player_known',
          kind: 'rumor',
          title: '玩家已知受限情报',
          placeId: 'place::ironhold/01',
          tickLo: 80,
          tickHi: 120,
          importance: 3,
          visibility: 'restricted',
          playerVisible: true,
        },
        {
          pinId: 'pin::future',
          kind: 'catastrophe',
          title: '未来终焉降临',
          placeId: 'place::ironhold/01',
          tickLo: 101,
          tickHi: 200,
          importance: 5,
          visibility: 'public',
        },
      ],
    });

    // Direct gate checks
    expect(isItemVisibleAtTick({ tick: 101, visibility: 'public' }, 100, false)).toBe(false);
    expect(isItemVisibleAtTick({ tickLo: 101, visibility: 'public' }, 100, false)).toBe(false);
    expect(isItemVisibleAtTick({ tick: 50, visibility: 'secret' }, 100, false)).toBe(false);
    expect(isItemVisibleAtTick({ tick: 50, visibility: 'restricted' }, 100, false)).toBe(false);
    expect(
      isItemVisibleAtTick({ tick: 50, visibility: 'secret', playerVisible: true }, 100, false),
    ).toBe(true);
    expect(
      isItemVisibleAtTick({ tick: 10, revertedAtTick: 100, visibility: 'public' }, 100, false),
    ).toBe(false);

    // Filtered snapshot check (also verify future revertedAtTick is stripped in blind-play!)
    const filtered = filterSnapshotForSpoilers(snapshot, 100, false);
    expect(filtered.terrainMutations.map((m) => m.id)).toEqual([
      'mut::public',
      'mut::secret_revealed',
    ]);
    expect(filtered.terrainMutations[0].revertedAtTick).toBeUndefined();
    expect(filtered.territories).toHaveLength(0);
    expect(filtered.routes).toHaveLength(0);
    expect(filtered.pins.map((p) => p.pinId)).toEqual([
      'pin::public',
      'pin::restricted_player_known',
    ]);

    // Evaluator check (including unboundPlaces zero-leak!)
    const blindEval = evaluateWorldAtTick(baseMap, snapshot, { targetTick: 100, spoilers: false });
    expect(blindEval.territoryByRegionId['w_worldA::reg_north'].orgId).toBe('org::crown');
    expect(blindEval.routes).toHaveLength(0);
    expect(blindEval.unboundPlaces).toHaveLength(0);
    expect(blindEval.pins.map((p) => p.pinId)).toEqual([
      'pin::public',
      'pin::restricted_player_known',
    ]);

    // Briefing zero-leak check (Chinese & English)
    const zhBrief = describeLocationAtTick(
      baseMap,
      snapshot,
      100,
      { placeId: 'place::ironhold/01' },
      { locale: 'zh', spoilers: false },
    );
    const enBrief = describeLocationAtTick(
      baseMap,
      snapshot,
      100,
      { placeId: 'place::ironhold/01' },
      { locale: 'en', spoilers: false },
    );
    for (const brief of [zhBrief, enBrief]) {
      expect(brief).not.toContain('暗影密会');
      expect(brief).not.toContain('未来天灾军团');
      expect(brief).not.toContain('机密深渊裂隙');
      expect(brief).not.toContain('受限焦土密令');
      expect(brief).not.toContain('未来裂海大灾变');
      expect(brief).not.toContain('暗影秘密传送阵');
      expect(brief).not.toContain('未来超高速磁轨');
      expect(brief).not.toContain('机密暗杀阴谋');
      expect(brief).not.toContain('未来终焉降临');
      // Public + playerVisible=true items ARE included
      expect(brief).toContain('公开陨石坑');
      expect(brief).toContain('玩家已目击的神秘隆起');
      expect(brief).toContain('公开边疆遭遇战');
    }

    // Spoiler mode (spoilers: true) reveals secret/restricted items at tick <= 100
    const gmEval = evaluateWorldAtTick(baseMap, snapshot, { targetTick: 100, spoilers: true });
    expect(gmEval.territoryByRegionId['w_worldA::reg_north'].orgId).toBe('org::shadow');
    expect(gmEval.activeTerrainMutations.some((m) => m.id === 'mut::secret_hidden')).toBe(true);
    expect(gmEval.activeTerrainMutations.some((m) => m.id === 'mut::future')).toBe(false);
    expect(gmEval.routes.some((r) => r.routeId === 'route::secret_tunnel')).toBe(true);
    expect(gmEval.unboundPlaces.some((u) => u.placeId === 'place::secret_lair')).toBe(true);
  });
});

describe('Multi-World Isolation, cross_world_bridge & Unbound Places Binding Workflow', () => {
  it('isolates worlds by opaque worldKey while keeping cross_world_bridge routes visible across planes', () => {
    const worldMain = createFixtureBaseMap(); // defaults to 'main'
    const worldAstral = createFixtureBaseMap('plane::astral/02');

    const snapshot = createEmptySnapshot({
      tick: 50,
      clockTick: 50,
      factions: [
        { orgId: 'org::main', name: '主世界议会', territoryIds: ['w_worldA::reg_north'] },
        {
          orgId: 'org::astral',
          worldKey: 'plane::astral/02',
          name: '星界观测庭',
          territoryIds: ['w_worldA::reg_north'],
        },
      ],
      terrainMutations: [
        {
          id: 'm::astral_only',
          tick: 20,
          worldKey: 'plane::astral/02',
          op: 'rift',
          target: { center: [400, 250], radius: 60 },
          label: '星界以太裂隙',
        },
      ],
      routes: [
        {
          id: 'r::astral_road',
          routeId: 'route::astral_only',
          tick: 20,
          worldKey: 'plane::astral/02',
          kind: 'air_lane',
          name: '星界浮空航道',
          waypoints: [
            { coord: [100, 100] },
            { coord: [500, 500] },
          ],
          status: 'active',
        },
        {
          id: 'r::bridge',
          routeId: 'route::cross_plane_gate',
          tick: 30,
          worldKey: 'main',
          kind: 'cross_world_bridge',
          name: '双界虹桥',
          waypoints: [
            { placeId: 'place/central.hub:2', coord: [800, 500], worldKey: 'main' },
            { coord: [400, 250], worldKey: 'plane::astral/02' },
          ],
          status: 'active',
        },
      ],
      pins: [
        {
          pinId: 'pin::astral_only',
          kind: 'portal_event',
          title: '星界潮汐',
          worldKey: 'plane::astral/02',
          coord: [420, 260],
          tickLo: 10,
          tickHi: 80,
        },
      ],
    });

    const evalMain = evaluateWorldAtTick([worldMain, worldAstral], snapshot, {
      targetTick: 50,
      activeWorldKey: 'main',
    });
    expect(evalMain.availableWorldKeys).toEqual(['main', 'plane::astral/02']);
    expect(evalMain.activeTerrainMutations).toHaveLength(0);
    expect(evalMain.territoryByRegionId['w_worldA::reg_north'].orgId).toBe('org::main');
    expect(evalMain.routes.map((r) => r.routeId)).toEqual(['route::cross_plane_gate']);
    expect(evalMain.routes[0].isCrossWorld).toBe(true);
    expect(evalMain.pins).toHaveLength(0);

    const evalAstral = evaluateWorldAtTick([worldMain, worldAstral], snapshot, {
      targetTick: 50,
      activeWorldKey: 'plane::astral/02',
    });
    expect(evalAstral.activeTerrainMutations.map((m) => m.id)).toEqual(['m::astral_only']);
    expect(evalAstral.territoryByRegionId['w_worldA::reg_north'].orgId).toBe('org::astral');
    expect(evalAstral.routes.map((r) => r.routeId).sort()).toEqual([
      'route::astral_only',
      'route::cross_plane_gate',
    ]);
    expect(evalAstral.pins.map((p) => p.pinId)).toEqual(['pin::astral_only']);
  });

  it('resolves pin coordinates in priority order and tracks unboundPlaces until bound via MapBindingTable', () => {
    const baseMap = createFixtureBaseMap();
    const snapshot = createEmptySnapshot({
      tick: 50,
      clockTick: 50,
      pins: [
        {
          pinId: 'p1',
          kind: 'event',
          title: '直接坐标事件',
          placeId: 'place::ironhold/01',
          coord: [111, 222],
          tickLo: 0,
          tickHi: 100,
        },
        {
          pinId: 'p2',
          kind: 'person',
          title: '待落点旅人',
          placeId: 'place::unbound_camp/99',
          tickLo: 0,
          tickHi: 100,
        },
        {
          pinId: 'p3',
          kind: 'rumor',
          title: '区域兜底传闻',
          regionId: 'zone/a.b:c',
          tickLo: 0,
          tickHi: 100,
        },
      ],
    });

    const beforeBind = evaluateWorldAtTick(baseMap, snapshot, { targetTick: 50 });
    expect(beforeBind.pins.find((p) => p.pinId === 'p1')?.coord).toEqual([111, 222]);
    expect(beforeBind.pins.find((p) => p.pinId === 'p1')?.coordSource).toBe('pin');
    expect(beforeBind.pins.find((p) => p.pinId === 'p2')?.coord).toBeUndefined();
    expect(beforeBind.pins.find((p) => p.pinId === 'p2')?.coordSource).toBe('unbound');
    expect(beforeBind.pins.find((p) => p.pinId === 'p3')?.coord).toEqual([800, 500]);
    expect(beforeBind.pins.find((p) => p.pinId === 'p3')?.coordSource).toBe('base_region');
    expect(beforeBind.unboundPlaces).toEqual([
      {
        placeId: 'place::unbound_camp/99',
        title: '待落点旅人',
        kind: 'person',
        worldKey: 'main',
        sourcePinId: 'p2',
      },
    ]);

    const bindings: MapBindingTable = {
      placeBindings: {
        'place::unbound_camp/99': {
          coord: [610, 420],
          regionId: 'zone/a.b:c',
          label: '流亡营地',
        },
      },
      orgBindings: {},
    };
    const afterBind = evaluateWorldAtTick(baseMap, snapshot, { targetTick: 50, bindings });
    const p2 = afterBind.pins.find((p) => p.pinId === 'p2')!;
    expect(p2.coord).toEqual([610, 420]);
    expect(p2.coordSource).toBe('binding');
    expect(p2.regionId).toBe('zone/a.b:c');
    expect(afterBind.unboundPlaces).toHaveLength(0);
  });
});

describe('Local Zero-Cost AI Geographic Briefing (zh & en)', () => {
  it('generates concise 1-3 sentence briefings in Chinese and English covering control, dissolved factions, mutations, routes, and events', () => {
    const baseMap = createFixtureBaseMap();
    const snapshot = createEmptySnapshot({
      tick: 100,
      clockTick: 100,
      clockLabel: '霜降纪元 100 年',
      factions: [
        { orgId: 'org::a', name: '赤焰帝国', dissolved: true },
        { orgId: 'org::b', name: '银霜联邦' },
      ],
      territories: [
        {
          id: 'td1',
          tick: 80,
          regionId: 'zone/a.b:c',
          orgId: 'org::a',
          controlKind: 'contested',
          contestedByOrgIds: ['org::b'],
        },
      ],
      terrainMutations: [
        {
          id: 'tm1',
          tick: 70,
          op: 'continent_split',
          target: { regionIds: ['zone/a.b:c'] },
          label: '断海大裂谷',
        },
      ],
      routes: [
        {
          id: 'rt1',
          routeId: 'route::steam_trunk',
          tick: 90,
          kind: 'railway',
          name: '蒸汽干线铁路',
          waypoints: [
            { placeId: 'place::ironhold/01', coord: [380, 260] },
            { placeId: 'place/central.hub:2', coord: [800, 500] },
          ],
          status: 'building',
          progress: 0.6,
        },
      ],
      pins: [
        {
          pinId: 'pin::siege',
          kind: 'battle',
          title: '星轨会战',
          placeId: 'place/central.hub:2',
          tickLo: 95,
          tickHi: 110,
          importance: 5,
        },
      ],
    });

    const zh = describeLocationAtTick(
      baseMap,
      snapshot,
      100,
      { placeId: 'place/central.hub:2' },
      { locale: 'zh' },
    );
    expect(zh).toContain('霜降纪元 100 年');
    expect(zh).toContain('星轨枢纽');
    expect(zh).toContain('赤焰帝国（已覆灭）');
    expect(zh).toContain('银霜联邦');
    expect(zh).toContain('争夺');
    expect(zh).toContain('裂海沉陆');
    expect(zh).toContain('断海大裂谷');
    expect(zh).toContain('蒸汽干线铁路');
    expect(zh).toContain('60%');
    expect(zh).toContain('星轨会战');
    // 1..3 Chinese sentences
    const zhSentences = zh.split('。').filter((s) => s.trim().length > 0);
    expect(zhSentences.length).toBeGreaterThanOrEqual(1);
    expect(zhSentences.length).toBeLessThanOrEqual(3);

    const en = describeLocationAtTick(
      baseMap,
      snapshot,
      100,
      { coord: [805, 495], radius: 120 },
      { locale: 'en' },
    );
    expect(en).toContain('霜降纪元 100 年');
    expect(en).toContain('contested');
    expect(en).toContain('(dissolved)');
    expect(en).toContain('continental split');
    expect(en).toContain('under construction (60%)');
    expect(en).toContain('battle "星轨会战"');
  });

  it('covers all territory control kinds, unclaimed regions, route damage/destruction, and preserves input immutability', () => {
    const baseMap = createFixtureBaseMap();
    const snapshot = createEmptySnapshot({
      tick: 50,
      clockTick: 50,
      factions: [{ orgId: 'org::v', name: '苍穹盟约' }],
      territories: [
        { id: 't1', tick: 10, regionId: 'w_worldA::reg_north', orgId: 'org::v', controlKind: 'vassal' },
        { id: 't2', tick: 10, regionId: 'zone/a.b:c', orgId: 'org::v', controlKind: 'influence' },
      ],
      routes: [
        {
          id: 'r1',
          routeId: 'route::broken_sea',
          tick: 20,
          kind: 'sea_lane',
          name: '赤潮海路',
          waypoints: [
            { placeId: 'place-south:port.3', coord: [1220, 740] },
            { coord: [1400, 820] },
          ],
          status: 'destroyed',
        },
        {
          id: 'r2',
          routeId: 'route::damaged_road',
          tick: 20,
          kind: 'road',
          name: '北境驿道',
          waypoints: [
            { placeId: 'place::ironhold/01', coord: [380, 260] },
            { coord: [500, 280] },
          ],
          status: 'damaged',
        },
      ],
    });

    const snapshotBefore = JSON.stringify(snapshot);
    const baseMapBefore = JSON.stringify(baseMap);

    const vassalZh = describeLocationAtTick(baseMap, snapshot, 50, {
      regionId: 'w_worldA::reg_north',
    });
    expect(vassalZh).toContain('附庸');
    expect(vassalZh).toContain('受损');

    const influenceZh = describeLocationAtTick(baseMap, snapshot, 50, {
      regionId: 'zone/a.b:c',
    });
    expect(influenceZh).toContain('影响圈');

    const unclaimedZh = describeLocationAtTick(baseMap, snapshot, 50, {
      placeId: 'place-south:port.3',
    });
    expect(unclaimedZh).toContain('无主荒地');
    expect(unclaimedZh).toContain('已损毁');

    const unclaimedEn = describeLocationAtTick(
      baseMap,
      snapshot,
      50,
      { placeId: 'place-south:port.3' },
      { locale: 'en' },
    );
    expect(unclaimedEn).toContain('unclaimed territory');
    expect(unclaimedEn).toContain('destroyed');

    // Pure functional guarantee: inputs were never mutated
    expect(JSON.stringify(snapshot)).toBe(snapshotBefore);
    expect(JSON.stringify(baseMap)).toBe(baseMapBefore);
  });
});

describe('Converter: MapDocumentV1 <-> BaseMapDocument & WorldMapSnapshotAtTick', () => {
  it('converts MapDocumentV1 to BaseMapDocument and back losslessly, and converts multi-snapshot timeline to WorldMapSnapshotAtTick', () => {
    const baseDoc = generateDocument(
      'bridge-conv-seed-01',
      { cellCount: 400, realmCount: 4, settlementDensity: 0.45 },
      { title: '织机测试大陆' },
    );

    // Perform a terrain mutation + route update + snapshot to exercise multi-era conversion
    const mutRes = applyMutation(
      baseDoc,
      {
        type: 'world:batch',
        era: '剧变纪元',
        summary: '中陆陨石坠落与战线收缩',
        mutations: [
          {
            type: 'terrain:modify',
            mode: 'lower',
            center: [800, 500],
            radius: 90,
            delta: 0.35,
            reason: '星陨陷落',
          },
          {
            type: 'annotation:upsert',
            annotation: {
              id: 'ann_crater',
              kind: 'pin',
              text: '星陨陷落点',
              position: [800, 500],
            },
          },
        ],
      },
      { era: '剧变纪元', summary: '星陨陷落' },
    );

    const withSnap = createSnapshot(mutRes.document, {
      id: 'snap_cataclysm',
      label: '灾变之后',
      era: '第二纪元',
    });
    const switched = switchSnapshot(withSnap, 'snap_cataclysm');
    const scene = switched.scene;

    // 1. MapDocumentV1 -> BaseMapDocument
    const baseMap = mapDocumentToBaseMap(switched.document, scene, {
      worldKey: 'world::prime',
      originTick: 0,
    });
    const baseCheck = validateBaseMapDocument(baseMap);
    expect(baseCheck.ok).toBe(true);
    expect(baseMap.worldKey).toBe('world::prime');
    expect(baseMap.places.length).toBe(switched.document.layers.settlements.length);
    expect(baseMap.regions.length).toBeGreaterThanOrEqual(scene.realms.length);
    expect(isWmsBaseMapGeometry(baseMap.geometry)).toBe(true);

    // 2. Lossless round-trip BaseMapDocument -> MapDocumentV1
    const restored = baseMapToMapDocument(baseMap);
    expect(restored.meta.id).toBe(switched.document.meta.id);
    expect(restored.generator.seed).toBe(switched.document.generator.seed);
    expect(restored.layers.realms.length).toBe(switched.document.layers.realms.length);
    expect(restored.layers.settlements.length).toBe(switched.document.layers.settlements.length);

    // 3. MapDocumentV1 -> WorldMapSnapshotAtTick
    const snap = mapDocumentToSnapshotAtTick(switched.document, scene, {
      worldKey: 'world::prime',
    });
    const snapCheck = validateSnapshotAtTick(snap);
    expect(snapCheck.ok).toBe(true);
    expect(snap.factions.length).toBeGreaterThanOrEqual(switched.document.layers.realms.length);
    expect(snap.terrainMutations.some((m) => m.op === 'crater' && m.label === '星陨陷落')).toBe(
      true,
    );
    expect(snap.pins.some((p) => p.pinId === 'ann_crater')).toBe(true);

    // 4. Evaluate converted BaseMap + Snapshot seamlessly
    const evaluated = evaluateWorldAtTick(baseMap, snap, {
      activeWorldKey: 'world::prime',
    });
    expect(evaluated.territories.length).toBeGreaterThan(0);
    expect(evaluated.activeTerrainMutations.length).toBeGreaterThanOrEqual(1);
    expect(evaluated.pins.some((p) => p.pinId === 'ann_crater')).toBe(true);
  });

  it('gracefully synthesizes watertight Voronoi regions & renderable MapDocumentV1 for external BaseMapDocuments with null or custom geometry', () => {
    const externalNullGeom: BaseMapDocument = {
      schemaVersion: '1.0.0',
      mapId: 'ext::worldloom/null-geom',
      title: '外部无几何底图',
      originTick: 0,
      bounds: { width: 1000, height: 600 },
      geometry: null,
      regions: [
        { regionId: 'ext::nw', name: '西北区', center: [250, 150] },
        { regionId: 'ext::ne', name: '东北区', center: [750, 150] },
        { regionId: 'ext::sw', name: '西南区', center: [250, 450] },
        { regionId: 'ext::se', name: '东南区', center: [750, 450] },
      ],
      places: [
        { placeId: 'ext::p1', name: '孤峰镇', regionId: 'ext::nw', coord: [260, 140], kind: 'city' },
      ],
    };

    const polys = extractOrSynthesizeRegionPolygons(externalNullGeom);
    expect(Object.keys(polys)).toHaveLength(4);
    let totalArea = 0;
    for (const rid of ['ext::nw', 'ext::ne', 'ext::sw', 'ext::se']) {
      expect(polys[rid].polygons).toHaveLength(1);
      const outer = polys[rid].polygons[0][0];
      expect(outer.length).toBeGreaterThanOrEqual(4);
      const area = polygonArea(outer);
      expect(area).toBeCloseTo(150_000, -1); // Exact 500x300 quadrant
      totalArea += area;
    }
    expect(totalArea).toBeCloseTo(600_000, -1); // 100% watertight coverage of 1000x600 bounds

    // Custom unknown geometry object + collinear/duplicate centers still synthesize cleanly
    const externalCustomGeom: BaseMapDocument = {
      ...externalNullGeom,
      mapId: 'ext::custom-vendor',
      geometry: { vendor: 'third-party-svg', layers: ['ink'] },
      regions: [
        { regionId: 'c1', name: '左带', center: [200, 300] },
        { regionId: 'c2', name: '中带', center: [500, 300] },
        { regionId: 'c3', name: '右带', center: [800, 300] },
        { regionId: 'c4', name: '重叠中心', center: [500, 300] },
      ],
    };
    const customPolys = extractOrSynthesizeRegionPolygons(externalCustomGeom);
    expect(Object.keys(customPolys)).toHaveLength(4);
    for (const rid of ['c1', 'c2', 'c3', 'c4']) {
      expect(customPolys[rid].polygons[0]?.[0]?.length).toBeGreaterThanOrEqual(4);
    }

    // baseMapToMapDocument builds a valid MapDocumentV1 that renders cleanly through buildRenderScene
    const synthesizedDoc = baseMapToMapDocument(externalNullGeom, { cellCount: 300 });
    expect(synthesizedDoc.meta.id).toBe('ext::worldloom/null-geom');
    expect(synthesizedDoc.coordinateSystem.width).toBe(1000);
    expect(synthesizedDoc.coordinateSystem.height).toBe(600);
    expect(synthesizedDoc.layers.regions).toHaveLength(4);
    expect(synthesizedDoc.layers.settlements).toHaveLength(1);
    expect(synthesizedDoc.layers.settlements[0].id).toBe('ext::p1');

    const scene = buildRenderScene(synthesizedDoc);
    expect(scene.width).toBe(1000);
    expect(scene.height).toBe(600);
    expect(scene.regions).toHaveLength(4);
    expect(scene.settlements).toHaveLength(1);
  });
});
