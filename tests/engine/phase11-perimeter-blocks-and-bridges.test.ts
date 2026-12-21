/**
 * World Map Studio — Phase 11 Cartography, Perimeter Blocks & Monumental Bridge Tests
 *
 * 100% generic fictional test fixtures (zero private worldbook names or paths).
 * Zero React / DOM dependencies; strictly `'nonzero'` winding (`0` `'evenodd'`).
 */

import { describe, expect, it } from 'vitest';
import {
  STREET_LAYOUT_EXTENSION_KEY,
  generateSettlementStreetMap,
  synthesizeFineUrbanBuildings,
} from '../../src/engine';
import { pointInPolygon } from '../../src/engine/geometry';
import {
  buildStreetLayoutSvg,
  computeMonumentalBridgeGeometry,
  derivePitchedRoofColors,
  hitTestMonumentalStreet,
  isMonumentalStreet,
} from '../../src/renderer';
import type {
  CityBlueprintSpec,
  StreetBuildingFootprint,
  StreetLayoutScene,
  StreetSegment,
  Vec2,
} from '../../src/schema';
import { getThemeTokens } from '../../src/themes';

const PARCHMENT = getThemeTokens('parchment-fantasy');
const MODERN = getThemeTokens('modern-atlas');
const fmt = (n: number): string => (Math.round(n * 100) / 100).toString();

function normalizeRidgeAngle(rad: number): number {
  let a = rad % Math.PI;
  if (a < 0) a += Math.PI;
  return a;
}

function makeRiverBlueprint(title = 'Aurelia Ford'): CityBlueprintSpec {
  return {
    title,
    settlementKind: 'capital',
    stackMode: 'single',
    morphology: 'river_metropolis',
    waterFeatureMode: 'through_river',
    wallRings: 2,
    cityScale: 'grand_city',
    prosperity: 'metropolis',
    tiers: [
      {
        id: 'tier-1f',
        zIndex: 0,
        label: '主城平面',
        shortCode: '1F',
        radiusRatio: 1,
      },
    ],
    landmarks: [
      {
        id: 'lm-palace',
        name: '北境王宫',
        category: 'palace',
        tierId: 'tier-1f',
        size: 'monumental',
        ringHint: 'palace',
      },
      {
        id: 'lm-academy',
        name: '银铃学院',
        category: 'academy',
        tierId: 'tier-1f',
        size: 'large',
        ringHint: 'inner',
      },
      {
        id: 'lm-cathedral',
        name: '白塔大教堂',
        category: 'cathedral',
        tierId: 'tier-1f',
        size: 'large',
        ringHint: 'inner',
      },
      {
        id: 'lm-market',
        name: '南岸集市',
        category: 'market',
        tierId: 'tier-1f',
        size: 'large',
        ringHint: 'middle',
      },
    ],
    namedStreets: [
      {
        id: 'st-wonder-bridge',
        name: '星光长虹拱桥',
        tierId: 'tier-1f',
        kind: 'arterial',
        style: 'monumental_bridge',
        connectsFrom: '北境王宫',
        connectsTo: '银铃学院',
        widthMeters: 24,
        summary: '横跨主河连接王宫与学府区的宏伟石拱桥，中段设有双侧观景阳台。',
      },
    ],
  };
}

function makeImperialBlueprint(title = 'Celestia Square'): CityBlueprintSpec {
  return {
    title,
    settlementKind: 'capital',
    stackMode: 'single',
    morphology: 'imperial_grid',
    waterFeatureMode: 'none',
    wallRings: 2,
    cityScale: 'grand_city',
    prosperity: 'metropolis',
    tiers: [
      {
        id: 'tier-1f',
        zIndex: 0,
        label: '京畿平面',
        shortCode: '1F',
        radiusRatio: 1,
      },
    ],
    landmarks: [
      {
        id: 'lm-imp-palace',
        name: '中枢皇廷',
        category: 'palace',
        tierId: 'tier-1f',
        size: 'monumental',
        ringHint: 'palace',
      },
      {
        id: 'lm-imp-lib',
        name: '典籍藏馆',
        category: 'library',
        tierId: 'tier-1f',
        size: 'large',
        ringHint: 'inner',
      },
    ],
    namedStreets: [],
  };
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

function buildingCutByWallSegments(
  building: StreetBuildingFootprint,
  wallSegments: readonly Vec2[][],
): boolean {
  const poly = building.polygon;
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

function generateLayout(
  seed: string,
  title: string,
  blueprint: CityBlueprintSpec,
): StreetLayoutScene {
  const doc = generateSettlementStreetMap({
    seed,
    title,
    settlementKind: 'capital',
    scaleKind: 'settlement',
    childBounds: { width: 1600, height: 1000 },
    cityBlueprint: blueprint,
  });
  return doc.extensions[STREET_LAYOUT_EXTENSION_KEY] as unknown as StreetLayoutScene;
}

describe('Phase 11 — Perimeter Blocks, River-Stopped Walls, Distinct Landmarks & Monumental Bridges', () => {
  it('generates varied ridgeAngles and open interior courtyards on river metropolis blocks', () => {
    const layout = generateLayout('phase11-river-seed-a', 'Aurelia Ford', makeRiverBlueprint());

    const synth = synthesizeFineUrbanBuildings(layout, layout.fineBuildingSeed);
    expect(synth.buildings.length).toBeGreaterThanOrEqual(1200);
    expect(synth.buildings.length).toBeLessThanOrEqual(18000);

    // Measure ridgeAngle diversity across quantized 10° buckets (must NOT be a single-angle brickyard!)
    const buckets = new Set<number>();
    for (const b of synth.buildings) {
      if (typeof b.ridgeAngle === 'number' && Number.isFinite(b.ridgeAngle)) {
        const deg = (normalizeRidgeAngle(b.ridgeAngle) * 180) / Math.PI;
        buckets.add(Math.floor(deg / 10));
      }
    }
    expect(buckets.size).toBeGreaterThanOrEqual(8);

    // Verify perimeter-block interior courtyards are populated
    const blocksWithCourtyard = layout.blocks.filter(
      (blk) => Array.isArray(blk.courtyard) && blk.courtyard.length >= 3,
    );
    expect(blocksWithCourtyard.length).toBeGreaterThan(10);

    // Verify SVG renders courtyard lawns/paving and two-tone pitched roofs with 0 evenodd
    const svg = buildStreetLayoutSvg(layout, PARCHMENT, fmt, {
      sceneWidth: 1600,
      sceneHeight: 1000,
    });
    expect(svg).toContain('data-block-courtyard=');
    expect(svg).not.toMatch(/evenodd/i);
  });

  it('stops wall segments at riverbanks, emits twin watergate towers, and avoids slicing buildings', () => {
    const layout = generateLayout(
      'phase11-wall-stop-seed',
      'Veridian Crossing',
      makeRiverBlueprint('Veridian Crossing'),
    );

    const river = layout.waterFeatures.find((wf) => wf.kind === 'river');
    expect(river).toBeDefined();
    expect(river!.polygon.length).toBeGreaterThanOrEqual(3);

    const wallRings = layout.walls ?? (layout.wall ? [layout.wall] : []);
    expect(wallRings.length).toBeGreaterThan(0);

    const allWallSegments: Vec2[][] = [];
    let wallPointsInRiver = 0;
    let totalWatergateTowers = 0;

    for (const wall of wallRings) {
      if (wall.segments && wall.segments.length > 0) {
        for (const seg of wall.segments) {
          allWallSegments.push(seg);
          for (const pt of seg) {
            if (pointInPolygon(pt, river!.polygon)) {
              wallPointsInRiver += 1;
            }
          }
        }
      }
      totalWatergateTowers += wall.watergateTowers?.length ?? 0;
    }

    expect(allWallSegments.length).toBeGreaterThan(0);
    expect(wallPointsInRiver).toBe(0);
    expect(totalWatergateTowers).toBeGreaterThanOrEqual(2);

    // Ensure 0 buildings are sliced straight across by wall segments
    const synth = synthesizeFineUrbanBuildings(layout, layout.fineBuildingSeed);
    let slicedCount = 0;
    for (const b of synth.buildings) {
      if (buildingCutByWallSegments(b, allWallSegments)) {
        slicedCount += 1;
      }
    }
    expect(slicedCount).toBe(0);
  });

  it('keeps 2–4 ordinary river bridges roughly perpendicular to the river normal', () => {
    const layout = generateLayout(
      'phase11-bridge-perp-seed',
      'Tidecrest Haven',
      makeRiverBlueprint('Tidecrest Haven'),
    );

    const river = layout.waterFeatures.find((wf) => wf.kind === 'river');
    expect(river).toBeDefined();
    const bridges = river!.bridges ?? [];
    expect(bridges.length).toBeGreaterThanOrEqual(2);
    expect(bridges.length).toBeLessThanOrEqual(4);

    const cl = river!.centerline ?? [];
    expect(cl.length).toBeGreaterThanOrEqual(2);

    for (const br of bridges) {
      // Find nearest river centerline segment to compute river tangent
      let bestDist = Infinity;
      let tx = 1;
      let ty = 0;
      for (let i = 1; i < cl.length; i += 1) {
        const a = cl[i - 1];
        const b = cl[i];
        const midX = (a[0] + b[0]) * 0.5;
        const midY = (a[1] + b[1]) * 0.5;
        const d = Math.hypot(br.position[0] - midX, br.position[1] - midY);
        if (d < bestDist) {
          bestDist = d;
          const dx = b[0] - a[0];
          const dy = b[1] - a[1];
          const len = Math.max(1e-6, Math.hypot(dx, dy));
          tx = dx / len;
          ty = dy / len;
        }
      }
      // Bridge direction vector should be nearly perpendicular to river tangent (|dot| < 0.35)
      const bx = Math.cos(br.angle);
      const by = Math.sin(br.angle);
      const tangentDot = Math.abs(bx * tx + by * ty);
      expect(tangentDot).toBeLessThan(0.35);
    }
  });

  it('generates siheyuan courtyard compounds on imperial_grid cities', () => {
    const layout = generateLayout(
      'phase11-imperial-seed',
      'Celestia Square',
      makeImperialBlueprint(),
    );

    const courtyardBlocks = layout.blocks.filter(
      (blk) => Array.isArray(blk.courtyard) && blk.courtyard.length >= 3,
    );
    expect(courtyardBlocks.length).toBeGreaterThan(8);
  });

  it('renders elevated monumental bridges with shadow/balustrades/overlook/label, watergates, distinct landmark plans, and accurate hit-testing', () => {
    const monumentalBridge: StreetSegment = {
      id: 'st-sky-arch',
      kind: 'arterial',
      style: 'monumental_bridge',
      elevated: true,
      name: '银辉长拱桥',
      connectsFrom: '中央圣殿',
      connectsTo: '学者庭院',
      summary: '横跨河道连接两大区域的宏伟石拱长桥。',
      width: 14,
      points: [
        [520, 480],
        [680, 495],
        [840, 480],
        [1000, 470],
      ],
    };

    const syntheticLayout: StreetLayoutScene = {
      settlementKind: 'capital',
      style: 'walled_city',
      metersPerUnit: 2,
      waterFeatures: [
        {
          id: 'wf-river-1',
          kind: 'river',
          polygon: [
            [700, 120],
            [820, 120],
            [820, 880],
            [700, 880],
          ],
          centerline: [
            [760, 120],
            [760, 880],
          ],
        },
      ],
      walls: [
        {
          outerRing: [
            [300, 200],
            [1200, 200],
            [1200, 800],
            [300, 800],
          ],
          segments: [
            [
              [300, 200],
              [700, 200],
            ],
            [
              [820, 200],
              [1200, 200],
            ],
          ],
          watergateTowers: [
            [700, 200],
            [820, 200],
          ],
          gates: [],
          thickness: 8,
          ringRole: 'outer',
        },
      ],
      streets: [monumentalBridge],
      blocks: [
        {
          id: 'blk-garden-1',
          kind: 'residential',
          polygon: [
            [380, 320],
            [520, 320],
            [520, 460],
            [380, 460],
          ],
          courtyard: [
            [415, 355],
            [485, 355],
            [485, 425],
            [415, 425],
          ],
          hasCourtyardGarden: true,
          buildings: [
            {
              id: 'b-1',
              kind: 'residential',
              polygon: [
                [385, 325],
                [440, 325],
                [440, 350],
                [385, 350],
              ],
              ridgeAngle: 0,
            },
          ],
        },
      ],
      landmarks: [
        {
          id: 'lm-1',
          entityId: 'ent-1',
          name: '北辰王宫',
          category: 'palace',
          size: 'monumental',
          position: [480, 340],
          footprint: [
            [430, 310],
            [530, 310],
            [530, 370],
            [430, 370],
          ],
          accentColor: '#b59352',
          roofColor: '#a16b52',
        },
        {
          id: 'lm-2',
          entityId: 'ent-2',
          name: '苍穹圣堂',
          category: 'cathedral',
          size: 'large',
          position: [980, 340],
          footprint: [
            [930, 315],
            [1030, 315],
            [1030, 365],
            [930, 365],
          ],
          accentColor: '#b59a5c',
          roofColor: '#5f7288',
        },
        {
          id: 'lm-3',
          entityId: 'ent-3',
          name: '星轨学府',
          category: 'academy',
          size: 'large',
          position: [980, 640],
          footprint: [
            [935, 610],
            [1025, 610],
            [1025, 670],
            [935, 670],
          ],
          accentColor: '#60a5fa',
          roofColor: '#3f5f8f',
        },
        {
          id: 'lm-4',
          entityId: 'ent-4',
          name: '风车集市',
          category: 'market',
          size: 'large',
          position: [480, 640],
          footprint: [
            [435, 610],
            [525, 610],
            [525, 670],
            [435, 670],
          ],
          accentColor: '#e11d48',
          roofColor: '#c26148',
        },
      ],
    };

    expect(isMonumentalStreet(monumentalBridge)).toBe(true);
    const geom = computeMonumentalBridgeGeometry(monumentalBridge.points, monumentalBridge.width, 1);
    expect(geom.piers.length).toBeGreaterThanOrEqual(2);
    expect(geom.overlookRadius).toBeGreaterThan(4);

    // Hit-testing succeeds directly on the bridge deck & misses far away
    const hit = hitTestMonumentalStreet(syntheticLayout, [760, 487], 8);
    expect(hit).not.toBeNull();
    expect(hit!.id).toBe('st-sky-arch');
    expect(hit!.connectsFrom).toBe('中央圣殿');
    expect(hit!.connectsTo).toBe('学者庭院');

    const miss = hitTestMonumentalStreet(syntheticLayout, [200, 100], 8);
    expect(miss).toBeNull();

    // Two-tone sunlit vs shaded roof color derivation works across light themes
    const shades = derivePitchedRoofColors('#b8734d', MODERN.id, false);
    expect(shades.lit).not.toBe(shades.shaded);

    // SVG export check (zero 'evenodd', watergate towers, garden courtyard, monumental span, distinct plans)
    const svg = buildStreetLayoutSvg(syntheticLayout, PARCHMENT, fmt, {
      sceneWidth: 1600,
      sceneHeight: 1000,
    });
    expect(svg).not.toMatch(/evenodd/i);
    expect(svg).toContain('id="street-monumental-spans"');
    expect(svg).toContain('data-elevated="true"');
    expect(svg).toContain('data-monumental-deck="true"');
    expect(svg).toContain('data-monumental-balustrade="true"');
    expect(svg).toContain('data-bridge-overlook="true"');
    expect(svg).toContain('data-monumental-label="true"');
    expect(svg).toContain('银辉长拱桥');
    expect(svg).toContain('data-watergate-tower="true"');
    expect(svg).toContain('data-block-courtyard="garden"');
    expect(svg).toContain('data-lm-plan="palace-forecourt"');
    expect(svg).toContain('data-lm-plan="cathedral-transept"');
    expect(svg).toContain('data-lm-plan="quadrangle"');
    expect(svg).toContain('data-lm-plan="market-plaza"');

    // Ground-level grand_avenue stays in normal street tier (NOT elevated monumental overlay) yet remains clickable
    const groundAvenue: StreetSegment = {
      id: 'st-ground-ave',
      kind: 'arterial',
      style: 'grand_avenue',
      elevated: false,
      name: '曙光林荫大道',
      width: 10,
      points: [
        [360, 560],
        [620, 560],
      ],
    };
    const aveLayout: StreetLayoutScene = {
      ...syntheticLayout,
      streets: [monumentalBridge, groundAvenue],
    };
    const aveSvg = buildStreetLayoutSvg(aveLayout, PARCHMENT, fmt, {
      sceneWidth: 1600,
      sceneHeight: 1000,
    });
    const monGroupMatch = /<g id="street-monumental-spans">([\s\S]*?)<\/g>\s*<g id="/.exec(aveSvg);
    expect(monGroupMatch).not.toBeNull();
    expect(monGroupMatch![1]).toContain('st-sky-arch');
    expect(monGroupMatch![1]).not.toContain('st-ground-ave');
    expect(hitTestMonumentalStreet(aveLayout, [490, 560], 8)?.id).toBe('st-ground-ave');
  });
});
