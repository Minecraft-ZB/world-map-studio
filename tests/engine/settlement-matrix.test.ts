import { describe, expect, it } from 'vitest';
import { resolveStreetLayoutForLayer } from '../../src/engine';
import type {
  BoundaryAnchor,
  BoundaryAnchorEdge,
  CityBlueprintSpec,
  MapDocumentV1,
  SettlementKind,
  StreetLayoutScene,
  Vec2,
} from '../../src/schema';
import {
  generateSettlementStreetMap,
  synthesizeFineUrbanBuildings,
} from '../../src/generators/organicCityEngine';
import {
  inferUrbanZoneArchetype,
  normalizeCityBlueprintSpec,
  parseCityBlueprintPrompt,
} from '../../src/generators/cityBlueprintParser';

const ALL_KINDS: readonly SettlementKind[] = [
  'capital',
  'city',
  'town',
  'village',
  'port',
  'fortress',
  'airport',
  'ruin',
  'landmark',
];

const MATRIX_SEEDS: readonly string[] = [
  'mat-seed-01',
  'mat-seed-02',
  'mat-seed-03',
  'mat-seed-04',
  'mat-seed-05',
  'mat-seed-06',
  'mat-seed-07',
  'mat-seed-08',
  'mat-seed-09',
  'mat-seed-10',
];

function getPrimaryLayout(doc: MapDocumentV1): StreetLayoutScene {
  const layout = doc.extensions['wms.streetLayout'] as unknown as StreetLayoutScene | undefined;
  expect(layout).toBeDefined();
  return layout!;
}

function getAllBuildingsCount(doc: MapDocumentV1, layout: StreetLayoutScene): number {
  const rawCount = layout.blocks.reduce((acc, blk) => acc + blk.buildings.length, 0);
  if (rawCount > 0) return rawCount;
  const fine = synthesizeFineUrbanBuildings(layout, doc.generator.seed);
  return fine.buildings.length;
}

function polyCentroid(pts: readonly Vec2[]): Vec2 {
  if (pts.length === 0) return [0, 0];
  let sx = 0;
  let sy = 0;
  for (const p of pts) {
    sx += p[0];
    sy += p[1];
  }
  return [sx / pts.length, sy / pts.length];
}

function assertNoNaNInLayout(layout: StreetLayoutScene, label: string): void {
  const checkPt = (pt: Vec2, what: string) => {
    expect(Number.isFinite(pt[0]) && Number.isFinite(pt[1]), `${label}: NaN in ${what}`).toBe(true);
  };
  for (const wf of layout.waterFeatures) {
    for (const p of wf.polygon) checkPt(p, `water:${wf.id}`);
    for (const pier of wf.piers ?? []) {
      for (const p of pier) checkPt(p, `pier:${wf.id}`);
    }
    for (const br of wf.bridges ?? []) {
      checkPt(br.position, `bridge:${wf.id}`);
      expect(Number.isFinite(br.angle), `${label}: NaN bridge angle`).toBe(true);
    }
  }
  for (const st of layout.streets) {
    for (const p of st.points) checkPt(p, `street:${st.id}`);
    expect(Number.isFinite(st.width), `${label}: NaN street width ${st.id}`).toBe(true);
  }
  for (const blk of layout.blocks) {
    for (const p of blk.polygon) checkPt(p, `block:${blk.id}`);
    for (const b of blk.buildings) {
      for (const p of b.polygon) checkPt(p, `bldg:${b.id}`);
    }
  }
  const walls = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  for (let wi = 0; wi < walls.length; wi += 1) {
    const w = walls[wi];
    for (const p of w.outerRing) checkPt(p, `wall:${wi}`);
    for (const g of w.gates) {
      checkPt(g.position, `gate:${g.id}`);
      expect(Number.isFinite(g.angle), `${label}: NaN gate angle`).toBe(true);
    }
  }
  for (const lm of layout.landmarks ?? []) {
    checkPt(lm.position, `landmark:${lm.id}`);
    for (const p of lm.footprint) checkPt(p, `landmark-fp:${lm.id}`);
  }
}

function makeSeaAnchor(
  edge: BoundaryAnchorEdge,
  width: number,
  height: number,
): BoundaryAnchor {
  const pos: Record<BoundaryAnchorEdge, Vec2> = {
    north: [width * 0.5, 0],
    south: [width * 0.5, height],
    east: [width, height * 0.5],
    west: [0, height * 0.5],
  };
  const angle: Record<BoundaryAnchorEdge, number> = {
    north: -Math.PI / 2,
    south: Math.PI / 2,
    east: 0,
    west: Math.PI,
  };
  return {
    id: `anchor-sea-${edge}`,
    edge,
    edgeOffset: 0.5,
    position: pos[edge],
    angleRad: angle[edge],
    kind: 'sea_lane',
    label: `外海航线(${edge})`,
    targetName: '无尽之海',
  };
}

function makeRoadAnchors(width: number, height: number): BoundaryAnchor[] {
  return [
    {
      id: 'anchor-road-north',
      edge: 'north',
      edgeOffset: 0.5,
      position: [width * 0.5, 0],
      angleRad: -Math.PI / 2,
      kind: 'road',
      label: '北境官道',
    },
    {
      id: 'anchor-road-south',
      edge: 'south',
      edgeOffset: 0.5,
      position: [width * 0.5, height],
      angleRad: Math.PI / 2,
      kind: 'road',
      label: '南郊大道',
    },
    {
      id: 'anchor-road-east',
      edge: 'east',
      edgeOffset: 0.5,
      position: [width, height * 0.5],
      angleRad: 0,
      kind: 'road',
      label: '东门驿道',
    },
    {
      id: 'anchor-road-west',
      edge: 'west',
      edgeOffset: 0.5,
      position: [0, height * 0.5],
      angleRad: Math.PI,
      kind: 'road',
      label: '西境商道',
    },
  ];
}

describe('Wave 3 Settlement Matrix (9 kinds x 4 coasts x 10 seeds x wallRings 0..3)', () => {
  it('generates distinct, authentic, NaN-free geometry for all 9 SettlementKinds', () => {
    for (const kind of ALL_KINDS) {
      const width = 1000;
      const height = 700;
      const anchors = kind === 'port' ? [makeSeaAnchor('south', width, height)] : makeRoadAnchors(width, height);
      const doc = generateSettlementStreetMap({
        seed: `kind-${kind}-alpha`,
        title: `测试${kind}`,
        settlementKind: kind,
        childBounds: { width, height },
        boundaryAnchors: anchors,
      });
      const layout = getPrimaryLayout(doc);
      assertNoNaNInLayout(layout, kind);
      expect(layout.settlementKind).toBe(kind);
      expect(layout.blocks.length, `${kind} blocks`).toBeGreaterThanOrEqual(kind === 'ruin' ? 2 : 4);
      expect(layout.streets.length, `${kind} streets`).toBeGreaterThanOrEqual(kind === 'airport' ? 2 : 4);

      const bldgCount = getAllBuildingsCount(doc, layout);
      if (kind === 'village') {
        expect(bldgCount, 'village must have > 10 buildings').toBeGreaterThan(10);
      } else if (kind === 'town') {
        expect(bldgCount, 'town must have > 50 buildings').toBeGreaterThan(50);
      } else if (kind === 'airport') {
        const hasRunway = layout.streets.some((s) => /runway/i.test(s.id));
        const hasTerminalOrHangar = layout.blocks.some(
          (blk) =>
            /terminal|hangar|apron/i.test(blk.id) ||
            blk.buildings.some((b) => /terminal|hangar/i.test(b.id)),
        );
        expect(hasRunway, 'airport must include a runway street').toBe(true);
        expect(hasTerminalOrHangar, 'airport must include terminal/hangar structures').toBe(true);
      } else if (kind === 'ruin') {
        expect(
          doc.layers.settlements.some((s) => s.kind === 'ruin' && s.status === 'ruined'),
          'ruin settlement must carry status=ruined',
        ).toBe(true);
        expect(
          layout.blocks.every((blk) => blk.kind !== 'farm'),
          'ruin must have zero active farms',
        ).toBe(true);
        expect(bldgCount, 'ruin must emit sparse rubble footprints').toBeGreaterThanOrEqual(4);
      } else if (kind === 'fortress') {
        const walls = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
        expect(walls.length, 'fortress must have fortification walls').toBeGreaterThanOrEqual(1);
        expect(
          walls.some((w) => w.hasMoat === true && (w.moatOuterRing?.length ?? 0) >= 3 && (w.moatInnerRing?.length ?? 0) >= 3),
          'fortress must have a moat with inner and outer rings',
        ).toBe(true);
      } else {
        expect(bldgCount, `${kind} must synthesize non-stub buildings`).toBeGreaterThan(15);
      }
    }
  });

  it('orients crescent port sea polygon and piers toward all 4 cardinal coasts (N/E/S/W)', () => {
    const width = 1000;
    const height = 700;
    const edges: readonly BoundaryAnchorEdge[] = ['north', 'east', 'south', 'west'];
    for (const edge of edges) {
      const doc = generateSettlementStreetMap({
        seed: `port-orient-${edge}`,
        title: `${edge}港城`,
        settlementKind: 'port',
        childBounds: { width, height },
        boundaryAnchors: [makeSeaAnchor(edge, width, height)],
      });
      const layout = getPrimaryLayout(doc);
      assertNoNaNInLayout(layout, `port-${edge}`);
      const sea = layout.waterFeatures.find((wf) => wf.kind === 'harbor');
      expect(sea, `port-${edge} must have coastal water feature`).toBeDefined();
      const [cx, cy] = polyCentroid(sea!.polygon);
      if (edge === 'north') {
        expect(cy, 'north port sea must lie in north half').toBeLessThan(height * 0.5);
      } else if (edge === 'south') {
        expect(cy, 'south port sea must lie in south half').toBeGreaterThan(height * 0.5);
      } else if (edge === 'east') {
        expect(cx, 'east port sea must lie in east half').toBeGreaterThan(width * 0.5);
      } else {
        expect(cx, 'west port sea must lie in west half').toBeLessThan(width * 0.5);
      }
      expect(
        (sea!.piers?.length ?? 0) > 0,
        `port-${edge} must emit harbor piers`,
      ).toBe(true);
    }
  });

  it('sweeps wallRings 0..3 and keeps external approaches & boundary connections when wallRings === 0', () => {
    const width = 1000;
    const height = 700;
    for (const rings of [0, 1, 2, 3] as const) {
      const bp = normalizeCityBlueprintSpec({
        title: `城墙测试${rings}`,
        settlementKind: 'city',
        stackMode: 'single',
        wallRings: rings,
        morphology: 'organic_medieval',
        waterFeatureMode: 'none',
        tiers: [
          { id: 'floor-1f', zIndex: 0, label: '1F 城区', shortCode: '1F', role: 'outer', radiusRatio: 1 },
        ],
        landmarks: [],
        namedStreets: [],
      });
      const doc = generateSettlementStreetMap({
        seed: `wallring-${rings}`,
        title: `城墙测试${rings}`,
        settlementKind: 'city',
        childBounds: { width, height },
        boundaryAnchors: makeRoadAnchors(width, height),
        cityBlueprint: bp,
      });
      const layout = getPrimaryLayout(doc);
      assertNoNaNInLayout(layout, `wallRings-${rings}`);
      const walls = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
      if (rings === 0) {
        expect(walls.length, 'wallRings=0 must omit walls').toBe(0);
        const reachesBorder = layout.streets.some((st) =>
          st.points.some(
            (p) => p[0] <= 12 || p[0] >= width - 12 || p[1] <= 12 || p[1] >= height - 12,
          ),
        );
        expect(reachesBorder, 'wallRings=0 must keep external approach roads to border (CITY-03)').toBe(true);
      } else {
        expect(walls.length, `wallRings=${rings} must emit ${rings} wall ring(s)`).toBe(rings);
      }
    }
  });

  it('remains NaN-free and in-bounds across 10 seeds and non-default childBounds (1200x800, 2000x1200)', () => {
    const boundsList = [
      { width: 1200, height: 800 },
      { width: 2000, height: 1200 },
    ] as const;
    for (let i = 0; i < MATRIX_SEEDS.length; i += 1) {
      const seed = MATRIX_SEEDS[i];
      const kind = ALL_KINDS[i % ALL_KINDS.length];
      const bounds = boundsList[i % boundsList.length];
      const doc = generateSettlementStreetMap({
        seed,
        title: `矩阵-${kind}-${i}`,
        settlementKind: kind,
        childBounds: { width: bounds.width, height: bounds.height },
        boundaryAnchors:
          kind === 'port'
            ? [makeSeaAnchor((['north', 'east', 'south', 'west'] as const)[i % 4], bounds.width, bounds.height)]
            : makeRoadAnchors(bounds.width, bounds.height),
      });
      const layout = getPrimaryLayout(doc);
      assertNoNaNInLayout(layout, `${seed}-${kind}-${bounds.width}x${bounds.height}`);
      expect(doc.coordinateSystem.width).toBe(bounds.width);
      expect(doc.coordinateSystem.height).toBe(bounds.height);
    }
  });

  it('handles fantasy multi-tier capital (B1/1F/2F/3F) with stairs-only links, valid zLayer kinds, and 1F $refLayer dedup', () => {
    const bp = parseCityBlueprintPrompt(
      '一座分三层的阶梯奇幻王都，另有地下暗渠层。地下层有黑市；底层有冒险者公会和旅店；中层有炼金公会和星耀大道；顶层有王宫和大教堂。',
      { settlementKind: 'capital' },
    );
    expect(bp.stackMode).toBe('tiered_citadel');
    expect(bp.tiers.length).toBeGreaterThanOrEqual(4);

    const doc = generateSettlementStreetMap({
      seed: 'matrix-multitier-fantasy',
      title: '苍穹三层王都',
      settlementKind: 'capital',
      childBounds: { width: 1000, height: 700 },
      boundaryAnchors: makeRoadAnchors(1000, 700),
      cityBlueprint: bp,
    });

    const zLayers = doc.zLayers ?? [];
    expect(zLayers.length).toBeGreaterThanOrEqual(4);
    for (const zl of zLayers) {
      expect(['subterranean', 'surface', 'floor']).toContain(zl.kind);
    }
    const underground = zLayers.find((z) => z.zIndex < 0);
    expect(underground?.kind).toBe('subterranean');

    const byLayer = doc.extensions['wms.streetLayoutsByLayer'] as Record<string, unknown>;
    expect(byLayer).toBeDefined();
    const mainTier = bp.tiers.find((t) => t.zIndex === 0)!;
    const rawPrimaryPtr = byLayer[mainTier.id];
    expect(rawPrimaryPtr).toEqual({ $refLayer: '__primary__' });
    expect(JSON.stringify(rawPrimaryPtr).length).toBeLessThan(40);

    const resolvedPrimary = resolveStreetLayoutForLayer(doc, mainTier.id);
    expect(resolvedPrimary).toBeDefined();
    expect(resolvedPrimary!.blocks.length).toBeGreaterThan(0);

    expect(resolveStreetLayoutForLayer(doc, 'floor-4f')).toBeUndefined();
    expect(resolveStreetLayoutForLayer(doc, '__proto__')).toBeUndefined();

    // Non-compounding radiusRatio across surface tiers
    const surfaceTiers = bp.tiers.filter((t) => t.zIndex >= 0).sort((a, b) => a.zIndex - b.zIndex);
    for (let i = 1; i < surfaceTiers.length; i += 1) {
      expect(surfaceTiers[i].radiusRatio ?? 1).toBeLessThanOrEqual(surfaceTiers[i - 1].radiusRatio ?? 1);
    }

    // Fantasy vertical links must never emit modern 'elevator'
    const allLayouts = bp.tiers
      .map((t) => resolveStreetLayoutForLayer(doc, t.id))
      .filter((x): x is StreetLayoutScene => Boolean(x));
    for (const lay of allLayouts) {
      assertNoNaNInLayout(lay, `tier-${lay.tierMeta?.layerId ?? 'unknown'}`);
      for (const vl of lay.verticalLinks ?? []) {
        expect(vl.kind, 'fantasy capital must use stairs/lift instead of elevator').not.toBe('elevator');
      }
    }

    // Non-overlapping middle-tier portals on 2F
    const midTier = surfaceTiers[1];
    const midLayout = resolveStreetLayoutForLayer(doc, midTier.id);
    const midLinks = midLayout?.verticalLinks ?? [];
    for (let i = 0; i < midLinks.length; i += 1) {
      for (let j = i + 1; j < midLinks.length; j += 1) {
        const dx = midLinks[i].position[0] - midLinks[j].position[0];
        const dy = midLinks[i].position[1] - midLinks[j].position[1];
        expect(Math.hypot(dx, dy), 'middle-tier vertical portals must not collapse onto each other').toBeGreaterThan(1);
      }
    }
  });
});

describe('Wave 3 CityBlueprintParser Edge-Case Matrix (CITY-19..43)', () => {
  it('honors negations for water, wall rings, and landmarks', () => {
    const bp1 = parseCityBlueprintPrompt('一座内陆王都，没有运河、没有皇宫，只有冒险者公会和老酒馆。');
    expect(bp1.waterFeatureMode).not.toBe('canal_network');
    expect(bp1.landmarks.some((l) => l.category === 'palace')).toBe(false);

    const bp2 = parseCityBlueprintPrompt('并非旱城，有穿城大河，不要双重城墙，设单城墙。');
    expect(bp2.waterFeatureMode).toBe('through_river');
    expect(bp2.wallRings).toBe(1);
  });

  it('parses compound Chinese numerals (capped at 6) and rejects ordinal counts', () => {
    const bp = parseCityBlueprintPrompt('城内有十二家旅店和第2神殿。');
    const innCount = bp.landmarks.filter((l) => l.category === 'inn').length;
    // Compound numeral "十二" must NOT degrade to trailing digit "二" (2); parser caps expansion at 6.
    expect(innCount).toBe(6);
    const templeCount = bp.landmarks.filter((l) => l.category === 'cathedral').length;
    expect(templeCount).toBeLessThanOrEqual(1);
  });

  it('handles compass tails, tiered citadel phrase, and unsplit proper names', () => {
    const bpCompass = parseCityBlueprintPrompt('皇宫在城北高台，平和酒馆坐落东街。');
    expect(bpCompass.landmarks.some((l) => l.category === 'palace')).toBe(true);
    expect(bpCompass.landmarks.some((l) => l.name.includes('平和酒馆'))).toBe(true);

    const bpTiered = parseCityBlueprintPrompt('三层阶梯王都：底层有冒险者公会，中层有集市，顶层有王宫。');
    expect(bpTiered.stackMode).toBe('tiered_citadel');
    expect(bpTiered.tiers.length).toBeGreaterThanOrEqual(3);
  });

  it('supports English wall rings, English street suffixes, and ASCII-aware name length without head slicing (CITY-31/38/43)', () => {
    const bp = parseCityBlueprintPrompt(
      'A grand capital with two walls, Silver Avenue, and the Royal Adventurer Guild.',
      { settlementKind: 'capital' },
    );
    expect(bp.wallRings).toBe(2);
    expect(bp.namedStreets.some((s) => s.name === 'Silver Avenue')).toBe(true);
    expect(
      bp.landmarks.some((l) => /Royal Adventurer Guild/i.test(l.name)),
      'must not chop off leading "Royal Ad" via tail-slicing',
    ).toBe(true);
  });

  it('scores mixed-keyword district archetypes accurately and orders river_metropolis ahead of organic_medieval (CITY-33/34/35)', () => {
    expect(inferUrbanZoneArchetype('下城商业集市区')).toBe('commercial_bustling');
    expect(inferUrbanZoneArchetype('皇城商贸坊')).toBe('commercial_bustling');
    expect(inferUrbanZoneArchetype('南城暗渠贫民区')).toBe('slum_tenement');
    expect(inferUrbanZoneArchetype('紫曜宫廷区')).toBe('royal_civic');

    const bpRiver = parseCityBlueprintPrompt(
      '一座中世纪有机古城，有穿城大河穿过城心，划分为繁华无双、东市商贸坊、南城贫民窟。',
    );
    expect(bpRiver.morphology).toBe('river_metropolis');
    expect(bpRiver.districts ?? []).toContain('东市商贸坊');
    expect(bpRiver.districts ?? []).toContain('南城贫民窟');
    expect(bpRiver.districts ?? []).not.toContain('繁华无双');
  });

  it('guards normalizeCityBlueprintSpec against empty tierId, out-of-range duplicate zIndex, cyclic objects, __proto__, and huge prompts (CITY-37/39)', () => {
    const hugePrompt = `${'这是一段很长的背景设定。'.repeat(600)}双城墙。`;
    const parsedHuge = parseCityBlueprintPrompt(hugePrompt);
    expect((parsedHuge.rawPrompt ?? '').length).toBeLessThanOrEqual(4000);

    const cyclic: Record<string, unknown> = {
      title: '防御测试城',
      stackMode: 'tiered_citadel',
      tiers: [
        { id: 'floor-b1', zIndex: -1, label: 'B1', shortCode: 'B1' },
        { id: 'floor-1f', zIndex: 6, label: '1F', shortCode: '1F' },
        { id: 'floor-2f', zIndex: 6, label: '2F', shortCode: '2F' },
        { id: 'floor-3f', zIndex: 99, label: '3F', shortCode: '3F' },
      ],
      landmarks: [
        { id: 'lm-empty-tier', name: '无层酒馆', category: 'tavern', tierId: '' },
      ],
      namedStreets: [],
      districtZones: JSON.parse('{"__proto__":"slum_tenement","东市区":"commercial_bustling"}'),
    };
    cyclic.self = cyclic;

    const norm = normalizeCityBlueprintSpec(cyclic as unknown as Partial<CityBlueprintSpec>);
    expect(norm.landmarks[0].tierId).not.toBe('floor-b1');
    const zs = norm.tiers.map((t) => t.zIndex);
    expect(new Set(zs).size).toBe(zs.length);
    for (const z of zs) {
      expect(z).toBeGreaterThanOrEqual(-2);
      expect(z).toBeLessThanOrEqual(6);
    }
    expect(Object.prototype.hasOwnProperty.call(norm.districtZones ?? {}, '__proto__')).toBe(false);
    expect(norm.districtZones?.['东市区']).toBe('commercial_bustling');
  });
});
