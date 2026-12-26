/**
 * World Map Studio — Phase 12 Organic Copperplate City & Worldbook Hygiene Tests
 *
 * 100% generic fictional fixtures — zero private worldbook paths, names, or text.
 * Pure Node/Vitest execution; zero React / DOM dependencies; zero `'evenodd'`.
 */

import { describe, expect, it } from 'vitest';
import { indexWorldbookText, queryWorldbookForCity } from '../../src/adapters';
import {
  CITY_BLUEPRINT_PRESETS,
  STREET_LAYOUT_EXTENSION_KEY,
  generateSettlementStreetMap,
  synthesizeFineUrbanBuildings,
} from '../../src/engine';
import { pointInPolygon, polygonArea, polygonCentroid } from '../../src/engine/geometry';
import { buildStreetLayoutSvg, filterStreetLayoutBoundaryAnchors, filterStreetLayoutRoutes } from '../../src/renderer';
import type {
  CityBlueprintSpec,
  StreetBuildingFootprint,
  StreetLayoutScene,
  Vec2,
} from '../../src/schema';
import { getThemeTokens } from '../../src/themes';

const PARCHMENT = getThemeTokens('parchment-fantasy');
const fmt = (n: number): string => (Math.round(n * 100) / 100).toString();

function distToSeg(p: Vec2, a: Vec2, b: Vec2): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-9) return Math.hypot(p[0] - a[0], p[1] - a[1]);
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / lenSq));
  return Math.hypot(p[0] - (a[0] + dx * t), p[1] - (a[1] + dy * t));
}

function minDistToPoly(p: Vec2, poly: readonly Vec2[]): number {
  let min = Infinity;
  for (let i = 0; i < poly.length; i += 1) {
    const d = distToSeg(p, poly[i], poly[(i + 1) % poly.length]);
    if (d < min) min = d;
  }
  return min;
}

function minDistToPolyline(p: Vec2, line: readonly Vec2[]): number {
  let min = Infinity;
  for (let i = 1; i < line.length; i += 1) {
    const d = distToSeg(p, line[i - 1], line[i]);
    if (d < min) min = d;
  }
  return min;
}

function segmentCrossesSegment(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  const cross = (p: Vec2, q: Vec2, r: Vec2): number =>
    (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  const d1 = cross(a, b, c);
  const d2 = cross(a, b, d);
  const d3 = cross(c, d, a);
  const d4 = cross(c, d, b);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

function polygonCrossesWallSegments(
  poly: readonly Vec2[],
  wallSegments: readonly Vec2[][],
): boolean {
  for (let s = 0; s < wallSegments.length; s += 1) {
    const seg = wallSegments[s];
    for (let k = 1; k < seg.length; k += 1) {
      const w0 = seg[k - 1];
      const w1 = seg[k];
      for (let i = 0; i < poly.length; i += 1) {
        const p0 = poly[i];
        const p1 = poly[(i + 1) % poly.length];
        if (segmentCrossesSegment(p0, p1, w0, w1)) {
          return true;
        }
      }
    }
  }
  return false;
}

function generatePresetLayout(presetId: string): {
  blueprint: CityBlueprintSpec;
  layout: StreetLayoutScene;
} {
  const preset = CITY_BLUEPRINT_PRESETS.find((p) => p.id === presetId);
  if (!preset) {
    throw new Error(`Missing preset: ${presetId}`);
  }
  const doc = generateSettlementStreetMap({
    seed: `phase12-${preset.id}`,
    title: preset.blueprint.title ?? preset.name,
    settlementKind: preset.blueprint.settlementKind ?? 'capital',
    scaleKind: 'settlement',
    childBounds: { width: 1600, height: 1000 },
    cityBlueprint: preset.blueprint,
  });
  return {
    blueprint: preset.blueprint,
    layout: doc.extensions[STREET_LAYOUT_EXTENSION_KEY] as unknown as StreetLayoutScene,
  };
}

function computeAvgOrdinaryCoverage(
  layout: StreetLayoutScene,
  buildings: readonly StreetBuildingFootprint[],
): { avgCov: number; coreBlocks: number; ordGreenRatio: number } {
  const ordinaryBlocks = layout.blocks.filter(
    (b) => b.kind !== 'farm' && b.kind !== 'plaza' && b.kind !== 'park' && b.kind !== 'dock',
  );
  const greenCount = ordinaryBlocks.filter((b) => Boolean(b.hasCourtyardGarden)).length;
  const ordGreenRatio = ordinaryBlocks.length > 0 ? greenCount / ordinaryBlocks.length : 0;

  const targetBlocks = ordinaryBlocks.filter(
    (b) => b.kind === 'core' || b.kind === 'commercial' || b.kind === 'residential',
  );

  // Spatial bucket by 64u cell for fast exact centroid-in-block attribution
  const cellSize = 64;
  const buckets = new Map<string, StreetBuildingFootprint[]>();
  for (const b of buildings) {
    if (b.polygon.length < 3) continue;
    const c = polygonCentroid(b.polygon);
    const key = `${Math.floor(c[0] / cellSize)},${Math.floor(c[1] / cellSize)}`;
    const list = buckets.get(key);
    if (list) list.push(b);
    else buckets.set(key, [b]);
  }

  let covSum = 0;
  let counted = 0;
  for (const blk of targetBlocks) {
    const area = Math.abs(polygonArea(blk.polygon));
    if (area < 120) continue;
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const p of blk.polygon) {
      if (p[0] < minX) minX = p[0];
      if (p[0] > maxX) maxX = p[0];
      if (p[1] < minY) minY = p[1];
      if (p[1] > maxY) maxY = p[1];
    }
    let bArea = 0;
    const gx0 = Math.floor(minX / cellSize);
    const gx1 = Math.floor(maxX / cellSize);
    const gy0 = Math.floor(minY / cellSize);
    const gy1 = Math.floor(maxY / cellSize);
    for (let gx = gx0; gx <= gx1; gx += 1) {
      for (let gy = gy0; gy <= gy1; gy += 1) {
        const list = buckets.get(`${gx},${gy}`);
        if (!list) continue;
        for (const b of list) {
          const c = polygonCentroid(b.polygon);
          if (pointInPolygon(c, blk.polygon)) {
            bArea += Math.abs(polygonArea(b.polygon));
          }
        }
      }
    }
    covSum += Math.min(1, bArea / area);
    counted += 1;
  }

  return {
    avgCov: counted > 0 ? covSum / counted : 0,
    coreBlocks: counted,
    ordGreenRatio,
  };
}

describe('Phase 12 — All 5 Built-In Presets (Organic City Engine + Copperplate Renderer)', () => {
  const presetIds = [
    'triple-ring-imperial-metropolis',
    'eastern-imperial-grid-capital',
    'crescent-harbor-trade-port',
    'river-island-canal-venice',
    'fantasy-three-tier-capital',
  ] as const;

  it('produces zero Voronoi sv_ block artifacts, dense abutting fill, and low green-vacuole ratio across all 5 presets', () => {
    expect(CITY_BLUEPRINT_PRESETS).toHaveLength(5);

    for (const presetId of presetIds) {
      const { layout } = generatePresetLayout(presetId);
      expect(
        layout.blocks.some((b) => b.id.startsWith('sv_')),
        `${presetId} must not emit Voronoi sv_ blocks`,
      ).toBe(false);
      expect(layout.blocks.length, presetId).toBeGreaterThan(100);

      const synth = synthesizeFineUrbanBuildings(layout, layout.fineBuildingSeed);
      expect(synth.buildings.length, presetId).toBeGreaterThanOrEqual(1200);
      // Wave 6 fills eastern-imperial-grid wards with multi-進 inner halls (~19k roofs)
      expect(synth.buildings.length, presetId).toBeLessThanOrEqual(24000);

      const stats = computeAvgOrdinaryCoverage(layout, synth.buildings);
      expect(stats.coreBlocks, presetId).toBeGreaterThan(40);
      if (presetId === 'river-island-canal-venice') {
        // Wave 7 upgrades canal_venice to 1662 Amsterdam binnentuinen green private courtyards
        const ordinaryBlocks = layout.blocks.filter(
          (b) => b.kind !== 'farm' && b.kind !== 'plaza' && b.kind !== 'park' && b.kind !== 'dock',
        );
        const greenBlocks = ordinaryBlocks.filter((b) => Boolean(b.hasCourtyardGarden));
        const binnentuinenBlocks = greenBlocks.filter((b) => b.voidSemantic === 'binnentuinen');
        expect(
          binnentuinenBlocks.length,
          `${presetId} green courtyard blocks must carry binnentuinen voidSemantic`,
        ).toBeGreaterThan(0);
        const semanticCoverage =
          greenBlocks.length > 0 ? binnentuinenBlocks.length / greenBlocks.length : 0;
        expect(
          semanticCoverage,
          `${presetId} binnentuinen semantic coverage (${semanticCoverage.toFixed(2)}) must be >= 0.85`,
        ).toBeGreaterThanOrEqual(0.85);
      } else {
        expect(
          stats.ordGreenRatio,
          `${presetId} ordinary block green-vacuole ratio must be < 0.25`,
        ).toBeLessThan(0.25);
      }

      // Readable core coverage check (Phase 13: crisp buildings with clear gaps, 1,200–4,200 roofs)
      if (presetId !== 'eastern-imperial-grid-capital') {
        expect(
          stats.avgCov,
          `${presetId} avg core coverage (${stats.avgCov.toFixed(3)}) must be >= 0.3`,
        ).toBeGreaterThanOrEqual(0.3);
      } else {
        expect(stats.avgCov, presetId).toBeGreaterThanOrEqual(0.25);
      }
    }
  });

  it('enforces wallInWater === 0, wallSliced === 0, zero floating sea walls on crescent harbor, dry landmarks, and zero dead-end arterial stubs', () => {
    for (const presetId of presetIds) {
      const { layout } = generatePresetLayout(presetId);
      const walls = layout.walls ?? (layout.wall ? [layout.wall] : []);
      const waterPolys = layout.waterFeatures.map((wf) => wf.polygon);
      const allWallSegments = walls.flatMap((w) => w.segments ?? [w.outerRing]);

      // 1. Walls never enter water and gates never sit inside ocean/river
      let wallInWater = 0;
      let seaWallSegments = 0;
      for (const wall of walls) {
        const segs = wall.segments ?? [wall.outerRing];
        for (const seg of segs) {
          let segInWater = 0;
          for (const pt of seg) {
            if (waterPolys.some((wp) => pointInPolygon(pt, wp))) {
              wallInWater += 1;
              segInWater += 1;
            }
          }
          if (seg.length > 0 && segInWater === seg.length) {
            seaWallSegments += 1;
          }
        }
        for (const g of wall.gates) {
          expect(
            waterPolys.some((wp) => pointInPolygon(g.position, wp)),
            `${presetId} gate ${g.name} must stay on dry land`,
          ).toBe(false);
        }
      }
      expect(wallInWater, `${presetId} wallInWater`).toBe(0);
      if (presetId === 'crescent-harbor-trade-port') {
        expect(seaWallSegments, 'crescent harbor seaWallSegments').toBe(0);
      }

      // 2. Walls never slice houses (check coarse block buildings and landmarks)
      let wallSliced = 0;
      for (const blk of layout.blocks) {
        for (const bld of blk.buildings) {
          if (polygonCrossesWallSegments(bld.polygon, allWallSegments)) {
            wallSliced += 1;
          }
        }
      }
      expect(wallSliced, `${presetId} wallSliced`).toBe(0);

      // 3. Landmarks claim clean dry parcels (no water / wall / moat overlap)
      const moatPolys = walls.filter((w) => w.hasMoat && w.moatOuterRing).map((w) => w.moatOuterRing!);
      for (const lm of layout.landmarks ?? []) {
        expect(
          waterPolys.some((wp) => pointInPolygon(lm.position, wp)),
          `${presetId} landmark ${lm.name} overlaps water`,
        ).toBe(false);
        expect(
          polygonCrossesWallSegments(lm.footprint, allWallSegments),
          `${presetId} landmark ${lm.name} overlaps wall`,
        ).toBe(false);
        for (const wall of walls) {
          const segs = wall.segments ?? [wall.outerRing];
          for (const seg of segs) {
            for (let i = 1; i < seg.length; i += 1) {
              expect(
                distToSeg(lm.position, seg[i - 1], seg[i]),
                `${presetId} landmark ${lm.name} sits inside wall thickness`,
              ).toBeGreaterThanOrEqual(wall.thickness * 0.45);
            }
          }
        }
        // Only reject center inside moat annulus (between outer & inner moat rings)
        for (let m = 0; m < moatPolys.length; m += 1) {
          const wall = walls.filter((w) => w.hasMoat && w.moatOuterRing)[m];
          if (wall.moatInnerRing) {
            const inMoatAnnulus =
              pointInPolygon(lm.position, wall.moatOuterRing!) &&
              !pointInPolygon(lm.position, wall.moatInnerRing);
            expect(
              inMoatAnnulus,
              `${presetId} landmark ${lm.name} sits inside moat`,
            ).toBe(false);
          }
        }
      }

      // 4. Zero dead-end non-bridge arterial stubs stopping short of water without joining quay/road
      let deadEndStubs = 0;
      for (const st of layout.streets) {
        if (st.kind !== 'arterial' || st.points.length < 2) continue;
        if (st.id.startsWith('st-bridge-') || st.id.startsWith('st_br_') || st.elevated) continue;
        for (const ep of [st.points[0], st.points[st.points.length - 1]]) {
          if (waterPolys.some((wp) => pointInPolygon(ep, wp))) continue;
          const dWater = waterPolys.length > 0
            ? Math.min(...waterPolys.map((wp) => minDistToPoly(ep, wp)))
            : Infinity;
          const dOtherSeg = layout.streets
            .filter((o) => o.id !== st.id && o.points.length >= 2)
            .reduce((min, o) => Math.min(min, minDistToPolyline(ep, o.points)), Infinity);
          const nearWall = allWallSegments.some(
            (seg) => seg.length >= 2 && minDistToPolyline(ep, seg) < 18,
          );
          const nearMapEdge = ep[0] < 80 || ep[0] > 1520 || ep[1] < 80 || ep[1] > 920;
          if (dWater > 8 && dWater < 40 && dOtherSeg > 12 && !nearWall && !nearMapEdge) {
            deadEndStubs += 1;
          }
        }
      }
      expect(deadEndStubs, `${presetId} deadEndStubs`).toBe(0);
    }
  });

  it('aligns triple-ring-imperial-metropolis landmark ringHints cleanly and keeps crescent harbor landmarks coastal', () => {
    const tri = generatePresetLayout('triple-ring-imperial-metropolis');
    const walls = tri.layout.walls ?? [];
    expect(walls).toHaveLength(3);
    const outerRing = walls[0].outerRing;
    const innerRing = walls[1].outerRing;
    const palaceRing = walls[2].outerRing;

    for (const lm of tri.layout.landmarks ?? []) {
      const spec = tri.blueprint.landmarks.find((s) => s.name === lm.name);
      expect(spec?.ringHint, `landmark ${lm.name} should declare ringHint`).toBeDefined();
      const inPal = pointInPolygon(lm.position, palaceRing);
      const inInn = pointInPolygon(lm.position, innerRing);
      const inOut = pointInPolygon(lm.position, outerRing);
      if (spec?.ringHint === 'palace') {
        expect(inPal, lm.name).toBe(true);
      } else if (spec?.ringHint === 'inner') {
        expect(inInn, lm.name).toBe(true);
        expect(inPal, lm.name).toBe(false);
      } else if (spec?.ringHint === 'outer') {
        expect(inOut, lm.name).toBe(true);
        expect(inInn, lm.name).toBe(false);
      }
    }

    const harbor = generatePresetLayout('crescent-harbor-trade-port');
    expect(harbor.blueprint.landmarks.every((l) => l.ringHint === 'outer')).toBe(true);
    expect(
      harbor.layout.streets.map((s) => s.name).filter(Boolean),
    ).not.toContain('南门大道');
  });

  it('renders copperplate SVG parity with water ripple hatching, zero plastic badges, zero evenodd, and monumental bridge support', () => {
    const riverBlueprint: CityBlueprintSpec = {
      title: '苍澜渡都',
      settlementKind: 'capital',
      stackMode: 'single',
      morphology: 'river_metropolis',
      waterFeatureMode: 'through_river',
      wallRings: 3,
      cityScale: 'megacity',
      prosperity: 'metropolis',
      tiers: [{ id: 'floor-1f', zIndex: 0, label: '1F 主城全景', shortCode: '1F', role: 'outer', radiusRatio: 1 }],
      landmarks: [
        { id: 'lm-p', name: '星澜王宫', category: 'palace', tierId: 'floor-1f', size: 'monumental', ringHint: 'palace' },
        { id: 'lm-a', name: '苍羽学院', category: 'academy', tierId: 'floor-1f', size: 'large', ringHint: 'inner' },
        { id: 'lm-c', name: '黎明圣殿', category: 'cathedral', tierId: 'floor-1f', size: 'large', ringHint: 'inner' },
        { id: 'lm-m', name: '西津集市', category: 'market', tierId: 'floor-1f', size: 'large', ringHint: 'outer' },
      ],
      namedStreets: [
        {
          id: 'st-arc',
          name: '云虹大拱桥',
          tierId: 'floor-1f',
          kind: 'arterial',
          style: 'monumental_bridge',
          connectsFrom: '星澜王宫',
          connectsTo: '苍羽学院',
          widthMeters: 24,
          summary: '横跨主河连接王宫与学院的石砌大拱桥。',
        },
      ],
    };

    const doc = generateSettlementStreetMap({
      seed: 'phase12-monumental-wb-shape',
      title: '苍澜渡都',
      settlementKind: 'capital',
      scaleKind: 'settlement',
      childBounds: { width: 1600, height: 1000 },
      cityBlueprint: riverBlueprint,
    });
    const layout = doc.extensions[STREET_LAYOUT_EXTENSION_KEY] as unknown as StreetLayoutScene;

    const svg = buildStreetLayoutSvg(layout, PARCHMENT, fmt, {
      sceneWidth: 1600,
      sceneHeight: 1000,
    });

    // Copperplate watercolor styling & water ripple hatching
    expect(svg).toContain('clipPath id="wms-clip-wf-');
    expect(svg).toContain('clip-rule="nonzero"');
    expect(svg).toContain('fill-rule="nonzero"');
    expect(svg).toContain('#8eaeb6');

    // Monumental bridge rendered intact
    expect(svg).toContain('data-monumental-deck="true"');
    expect(svg).toContain('data-bridge-overlook="true"');
    expect(svg).toContain('云虹大拱桥');

    // Zero plastic app-sticker circular badges & zero evenodd
    expect(svg).not.toMatch(/evenodd/i);
    expect(svg).not.toMatch(/data-landmark-badge|landmark-badge|badgeText/i);
    expect(svg).not.toMatch(/#7c3aed|#00e5ff|#06b6d4|#facc15/i);

    // Overworld route & anchor filters strip air lanes & inland stubs over harbor water
    const filteredRoutes = filterStreetLayoutRoutes(
      [
        { id: 'r_air', name: '空中航线', kind: 'air_lane', status: 'active', waypoints: [[0, 0], [800, 500]], source: 'generated' },
        { id: 'r_gen', name: '继承官道', kind: 'road', status: 'active', waypoints: [[0, 0], [800, 500]], source: 'generated' },
      ],
      true,
    );
    expect(filteredRoutes).toHaveLength(0);

    const harbor = generatePresetLayout('crescent-harbor-trade-port');
    const filteredAnchors = filterStreetLayoutBoundaryAnchors(
      [
        {
          id: 'ba_air',
          edge: 'north',
          edgeOffset: 0.5,
          kind: 'air_lane',
          label: '空中航线',
          position: [800, 200],
          angleRad: -Math.PI * 0.5,
        },
        {
          id: 'ba_wet_road',
          edge: 'south',
          edgeOffset: 0.5,
          kind: 'road',
          label: '南陆驿道',
          position: [800, 880],
          angleRad: Math.PI * 0.5,
        },
      ],
      harbor.layout,
      1600,
      1000,
    );
    expect(filteredAnchors).toHaveLength(0);
  });
});

describe('Phase 12 — Worldbook Overview-Heading Fake Landmark Filter', () => {
  it('excludes chapter/section overview headings from landmarks while preserving real buildings and overview entry extraction', () => {
    const wbJson = JSON.stringify({
      entries: {
        '1': {
          uid: 1,
          order: 10,
          comment: '[城市] 苍岚王都总览',
          key: ['苍岚王都'],
          keysecondary: [],
          content: [
            '苍岚王都为三重城墙大都，内有穿城大河。',
            '核心地标: 星曜宫、白石大教堂、翡翠图书馆、银锤锻坊、晨曦阁、碧澜楼、苍岚城市地理分化、苍岚特色建筑、苍岚地理概览、苍岚建筑总览、苍岚城市风貌、苍岚空间结构、苍岚分区概览、苍岚城市分区、苍岚区域划分、苍岚建筑列表、苍岚地标列表、苍岚设定汇总、苍岚设定总览、苍岚导览、苍岚目录',
          ].join('\n'),
        },
        '2': {
          uid: 2,
          order: 20,
          comment: '[地标] 苍岚王都-城市地理分化',
          key: ['苍岚王都'],
          keysecondary: [],
          content: '概述城内东西南北地理分化特征。',
        },
        '3': {
          uid: 3,
          order: 30,
          comment: '[地标] 苍岚王都-特色建筑',
          key: ['苍岚王都'],
          keysecondary: [],
          content: '概述城内石砌尖顶与拱廊特色建筑风貌。',
        },
      },
    });

    const idx = indexWorldbookText(wbJson, 'generic-overview-filter.json');
    const q = queryWorldbookForCity(idx, '苍岚王都');
    const lmNames = q.landmarks.map((l) => l.name);

    // Overview entry itself MUST still be matched so real buildings are extracted
    expect(q.totalMatchedCount).toBeGreaterThanOrEqual(1);
    expect(lmNames).toContain('星曜宫');
    expect(lmNames).toContain('白石大教堂');
    expect(lmNames).toContain('翡翠图书馆');
    expect(lmNames).toContain('银锤锻坊');
    expect(lmNames).toContain('晨曦阁');
    expect(lmNames).toContain('碧澜楼');

    // EVERY fake overview/section heading MUST be excluded
    const banned = [
      '城市地理分化',
      '苍岚城市地理分化',
      '特色建筑',
      '苍岚特色建筑',
      '苍岚地理概览',
      '苍岚建筑总览',
      '苍岚城市风貌',
      '苍岚空间结构',
      '苍岚分区概览',
      '苍岚城市分区',
      '苍岚区域划分',
      '苍岚建筑列表',
      '苍岚地标列表',
      '苍岚设定汇总',
      '苍岚设定总览',
      '苍岚导览',
      '苍岚目录',
    ];
    for (const fake of banned) {
      expect(lmNames, `fake overview landmark must be filtered: ${fake}`).not.toContain(fake);
    }
  });
});
