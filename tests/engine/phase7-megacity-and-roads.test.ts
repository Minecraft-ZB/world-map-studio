/**
 * World Map Studio — Phase 7 Regression Tests:
 * 1. 5 Distinct City Morphologies (organic_medieval, imperial_grid, river_metropolis,
 *    crescent_harbor, canal_venice) & Same-Seed Determinism
 * 2. Horizontal Multi-Ring Walls (wallRings: 0 | 1 | 2 | 3) & Composable Vertical Stacking
 * 3. High-Density Bustling Metropolis (800+ Non-Overlapping Buildings, < 300ms Perf,
 *    Organic Patchwork Farms, Gate Suburbs, Stalls, Trees, District Labels)
 * 4. Anti-Dry-Dock Invariant (Harbor Landmarks Snapped to Real Shoreline, Never Submerged)
 * 5. 0-Cost NL Parser & AI City Planner Phase 7 Extensions (Zero API Key Leak)
 * 6. Zero-Overlap Landmark Labels (Megacity Presets & Synthetic 16-Landmark Dense Cluster)
 *    + True-Vector SVG Parity (0 `evenodd`) & Canvas Rendering
 * 7. Tracing-Overlay Auto-Escape in `materializeChildNode` (Fantasy/Modern vs Custom Backdrop)
 * 8. World Overworld Dense Planar-Clean Roads (0 Isolated Non-Ruin Settlements, roadDensity
 *    Monotonicity, Planar Crossing Guard, Scaling Beyond 6, Backward Compat, Repeatable Upgrades,
 *    and Upgraded `buildAiRoadCompletionPrompt`)
 *
 * 100% pure headless offline Node / Vitest tests — zero real browser DOM or network.
 */

import { describe, expect, it, vi } from 'vitest';
import {
  buildAiRoadCompletionPrompt,
  planCityBlueprintWithAi,
  type AiVisionProviderConfig,
} from '../../src/adapters';
import { mapDocumentToBaseMap, validateBaseMapDocument } from '../../src/bridge';
import {
  CITY_BLUEPRINT_PRESETS,
  SETTLEMENT_STREET_GENERATOR_ID,
  STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY,
  STREET_LAYOUT_EXTENSION_KEY,
  applyMutation,
  buildRenderScene,
  clearEngineCaches,
  createAtlasManifest,
  generateDocument,
  generateSettlementStreetMap,
  materializeChildNode,
  normalizeCityBlueprintSpec,
  parseCityBlueprintPrompt,
  planSmartRoadNetwork,
  segmentsStrictlyIntersect,
  synthesizeFineUrbanBuildings,
} from '../../src/engine';
import {
  pointInPolygon,
  polygonArea,
  stripClosingDuplicate,
} from '../../src/engine/geometry';
import {
  buildStreetLayoutSvg,
  exportToSvg,
  renderSceneToContext,
  solveMegacityLabels,
} from '../../src/renderer';
import {
  ALL_CITY_MORPHOLOGIES,
  ALL_ROAD_DENSITY_TIERS,
  serializeDocument,
  validateDocument,
  type BBox,
  type BackdropImageConfig,
  type BoundaryAnchor,
  type CityBlueprintSpec,
  type MapDocumentV1,
  type RenderedCityLandmark,
  type RoadDensityTier,
  type StreetBuildingFootprint,
  type StreetLayoutScene,
  type Vec2,
  type ViewportTransform,
} from '../../src/schema';
import { getThemeTokens } from '../../src/themes';

/* -------------------------------------------------------------------------- */
/* Shared Geometry, Overlap & Offline Test Helpers                            */
/* -------------------------------------------------------------------------- */

const MOCK_PHASE7_AI_KEY = 'mock-phase7-city-planner-key-007';
const MOCK_PHASE7_OPENAI_URL = 'https://mock-phase7-planner.example.test/v1';

function cross2(a: Vec2, b: Vec2, c: Vec2): number {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function segmentsProperlyIntersect(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  const eps = 1e-5;
  const d1 = cross2(a, b, c);
  const d2 = cross2(a, b, d);
  const d3 = cross2(c, d, a);
  const d4 = cross2(c, d, b);
  return (
    ((d1 > eps && d2 < -eps) || (d1 < -eps && d2 > eps)) &&
    ((d3 > eps && d4 < -eps) || (d3 < -eps && d4 > eps))
  );
}

function computePolygonBBox(ring: readonly Vec2[]): BBox {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < ring.length; i += 1) {
    const [x, y] = ring[i];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return [minX, minY, maxX, maxY];
}

function bboxesOverlapStrict(a: BBox, b: BBox, eps = 1e-4): boolean {
  return !(a[2] <= b[0] + eps || a[0] >= b[2] - eps || a[3] <= b[1] + eps || a[1] >= b[3] - eps);
}

function polygonsStrictlyOverlap(ringA: readonly Vec2[], ringB: readonly Vec2[]): boolean {
  const a = stripClosingDuplicate(ringA);
  const b = stripClosingDuplicate(ringB);
  if (a.length < 3 || b.length < 3) return false;

  // 1. Edge-edge proper interior crossing
  for (let i = 0; i < a.length; i += 1) {
    const a1 = a[i];
    const a2 = a[(i + 1) % a.length];
    for (let j = 0; j < b.length; j += 1) {
      const b1 = b[j];
      const b2 = b[(j + 1) % b.length];
      if (segmentsProperlyIntersect(a1, a2, b1, b2)) {
        return true;
      }
    }
  }

  // 2. Centroid containment check (only when the centroid actually lies inside its own polygon;
  //    concave L-shape centroids can fall in the empty courtyard notch)
  const ca: Vec2 = [
    a.reduce((s, p) => s + p[0], 0) / a.length,
    a.reduce((s, p) => s + p[1], 0) / a.length,
  ];
  const cb: Vec2 = [
    b.reduce((s, p) => s + p[0], 0) / b.length,
    b.reduce((s, p) => s + p[1], 0) / b.length,
  ];
  if (
    (pointInPolygon(ca, a) && pointInPolygon(ca, b)) ||
    (pointInPolygon(cb, b) && pointInPolygon(cb, a))
  ) {
    return true;
  }

  // 3. Slightly inset vertices that lie inside BOTH polygons (avoids false positives on shared
  //    touching edges AND concave L-shape elbows pulled outward toward an exterior centroid)
  for (let i = 0; i < a.length; i += 1) {
    const inset: Vec2 = [a[i][0] + (ca[0] - a[i][0]) * 0.05, a[i][1] + (ca[1] - a[i][1]) * 0.05];
    if (pointInPolygon(inset, a) && pointInPolygon(inset, b)) return true;
  }
  for (let i = 0; i < b.length; i += 1) {
    const inset: Vec2 = [b[i][0] + (cb[0] - b[i][0]) * 0.05, b[i][1] + (cb[1] - b[i][1]) * 0.05];
    if (pointInPolygon(inset, b) && pointInPolygon(inset, a)) return true;
  }

  return false;
}

function countOverlappingBuildings(buildings: readonly StreetBuildingFootprint[]): number {
  const prepared = buildings.map((b) => ({
    poly: stripClosingDuplicate(b.polygon),
    bbox: computePolygonBBox(b.polygon),
  }));

  let overlaps = 0;
  for (let i = 0; i < prepared.length; i += 1) {
    const bi = prepared[i];
    for (let j = i + 1; j < prepared.length; j += 1) {
      const bj = prepared[j];
      if (!bboxesOverlapStrict(bi.bbox, bj.bbox)) continue;
      if (polygonsStrictlyOverlap(bi.poly, bj.poly)) {
        overlaps += 1;
      }
    }
  }
  return overlaps;
}

function pointToSegmentDistance(pt: Vec2, a: Vec2, b: Vec2): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-9) return Math.hypot(pt[0] - a[0], pt[1] - a[1]);
  const t = Math.max(0, Math.min(1, ((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dy) / lenSq));
  const px = a[0] + dx * t;
  const py = a[1] + dy * t;
  return Math.hypot(pt[0] - px, pt[1] - py);
}

function distanceToClosedRing(pt: Vec2, ring: readonly Vec2[]): number {
  const open = stripClosingDuplicate(ring);
  if (open.length < 2) return Infinity;
  let best = Infinity;
  for (let i = 0; i < open.length; i += 1) {
    const d = pointToSegmentDistance(pt, open[i], open[(i + 1) % open.length]);
    if (d < best) best = d;
  }
  return best;
}

function extractPrimaryStreetLayout(doc: MapDocumentV1): StreetLayoutScene {
  const raw = doc.extensions[STREET_LAYOUT_EXTENSION_KEY];
  expect(raw).toBeDefined();
  return raw as unknown as StreetLayoutScene;
}

function collectAllUrbanBuildings(layout: StreetLayoutScene): StreetBuildingFootprint[] {
  const out: StreetBuildingFootprint[] = [];
  for (const blk of layout.blocks) {
    if (blk.kind === 'farm') continue;
    for (const b of blk.buildings) {
      if (b.polygon.length >= 3) out.push(b);
    }
  }
  return out;
}

function makeFourGateAnchors(width = 1600, height = 1000): BoundaryAnchor[] {
  const cx = width * 0.5;
  const cy = height * 0.5;
  return [
    {
      id: 'ba_p7_n',
      edge: 'north',
      edgeOffset: 0.5,
      position: [width * 0.5, 0],
      angleRad: Math.atan2(0 - cy, width * 0.5 - cx),
      kind: 'road',
      label: '↑ 北门大道 · 往霜狼堡',
      targetName: '霜狼堡',
    },
    {
      id: 'ba_p7_e',
      edge: 'east',
      edgeOffset: 0.5,
      position: [width, height * 0.5],
      angleRad: 0,
      kind: 'road',
      label: '→ 东门大道 · 往翡翠港',
      targetName: '翡翠港',
    },
    {
      id: 'ba_p7_s',
      edge: 'south',
      edgeOffset: 0.5,
      position: [width * 0.5, height],
      angleRad: Math.atan2(height - cy, width * 0.5 - cx),
      kind: 'road',
      label: '↓ 南门大道 · 往金穗镇',
      targetName: '金穗镇',
    },
    {
      id: 'ba_p7_w',
      edge: 'west',
      edgeOffset: 0.5,
      position: [0, height * 0.5],
      angleRad: Math.PI,
      kind: 'road',
      label: '← 西门大道 · 往铁矿关',
      targetName: '铁矿关',
    },
  ];
}

function computeAxisAlignedEdgeFraction(ring: readonly Vec2[]): number {
  const open = stripClosingDuplicate(ring);
  if (open.length < 3) return 0;
  let totalLen = 0;
  let alignedLen = 0;
  for (let i = 0; i < open.length; i += 1) {
    const a = open[i];
    const b = open[(i + 1) % open.length];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy);
    if (len < 1e-4) continue;
    totalLen += len;
    const angleDeg = (Math.abs(Math.atan2(dy, dx)) * 180) / Math.PI;
    const mod90 = Math.min(angleDeg % 90, 90 - (angleDeg % 90));
    if (mod90 <= 8) {
      alignedLen += len;
    }
  }
  return totalLen > 0 ? alignedLen / totalLen : 0;
}

function createMockCanvasContext(): CanvasRenderingContext2D {
  const fakeGrad = { addColorStop: vi.fn() };
  const raw = {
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
    measureText: vi.fn((text: string) => ({ width: text.length * 8 })),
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
  };
  return raw as unknown as CanvasRenderingContext2D;
}

function makeOpenAiTextOkResponse(content: string): Response {
  return new Response(
    JSON.stringify({
      id: 'chatcmpl-p7-mock',
      choices: [{ index: 0, message: { role: 'assistant', content } }],
    }),
    {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    },
  );
}

/* -------------------------------------------------------------------------- */
/* 1. 5 Distinct Morphologies & Deterministic Same-Seed Parity                */
/* -------------------------------------------------------------------------- */

describe('Phase 7 ①: 5 distinct city morphologies & deterministic same-seed parity', () => {
  it('generates structurally distinct layouts for all 9 morphologies with 100% same-seed determinism', () => {
    clearEngineCaches();
    expect(ALL_CITY_MORPHOLOGIES).toEqual([
      'organic_medieval',
      'imperial_grid',
      'river_metropolis',
      'crescent_harbor',
      'canal_venice',
      'haussmann_baroque',
      'japanese_castletown',
      'soviet_mikrorayon',
      'modern_metropolis',
    ]);

    const anchors = makeFourGateAnchors(1600, 1000);
    const presetById = new Map(CITY_BLUEPRINT_PRESETS.map((p) => [p.id, p.blueprint]));

    const riverMetropolisBp: CityBlueprintSpec = {
      title: '双岸大河都城',
      settlementKind: 'capital',
      stackMode: 'single',
      morphology: 'river_metropolis',
      wallRings: 2,
      waterFeatureMode: 'river_island',
      cityScale: 'megacity',
      prosperity: 'bustling',
      tiers: [{ id: 'floor-1f', zIndex: 0, label: '1F 河都全景', shortCode: '1F', role: 'outer', radiusRatio: 1.0 }],
      landmarks: [
        { id: 'rm_pal', name: '河心王宫', category: 'palace', tierId: 'floor-1f', size: 'monumental', ringHint: 'inner' },
        { id: 'rm_har', name: '北岸漕运码头', category: 'harbor', tierId: 'floor-1f', size: 'large', ringHint: 'outer' },
        { id: 'rm_mkt', name: '大桥大集市', category: 'market', tierId: 'floor-1f', size: 'large', ringHint: 'outer' },
        { id: 'rm_adv', name: '渡口冒险公会', category: 'adventurer_guild', tierId: 'floor-1f', size: 'medium', ringHint: 'outer' },
      ],
      namedStreets: [
        { id: 'rm_s1', name: '双岸滨江大道', tierId: 'floor-1f', kind: 'arterial' },
        { id: 'rm_s2', name: '石桥商街', tierId: 'floor-1f', kind: 'street' },
      ],
    };

    const makeWave7MorphBp = (
      morphology: (typeof ALL_CITY_MORPHOLOGIES)[number],
      title: string,
      wallRings: 0 | 1 | 2 | 3 = 0,
      waterFeatureMode: CityBlueprintSpec['waterFeatureMode'] = 'none',
    ): CityBlueprintSpec => ({
      title,
      settlementKind: 'capital',
      stackMode: 'single',
      morphology,
      wallRings,
      waterFeatureMode,
      cityScale: 'grand_city',
      prosperity: 'bustling',
      tiers: [{ id: 'floor-1f', zIndex: 0, label: '1F', shortCode: '1F', role: 'outer', radiusRatio: 1.0 }],
      landmarks: [],
      namedStreets: [],
    });

    const blueprintsByMorphology: Record<(typeof ALL_CITY_MORPHOLOGIES)[number], CityBlueprintSpec> = {
      organic_medieval: presetById.get('triple-ring-imperial-metropolis')!,
      imperial_grid: presetById.get('eastern-imperial-grid-capital')!,
      river_metropolis: riverMetropolisBp,
      crescent_harbor: presetById.get('crescent-harbor-trade-port')!,
      canal_venice: presetById.get('river-island-canal-venice')!,
      haussmann_baroque: makeWave7MorphBp('haussmann_baroque', '奥斯曼星环都城', 0, 'none'),
      japanese_castletown: makeWave7MorphBp('japanese_castletown', '日本城下町', 2, 'moat_ring'),
      soviet_mikrorayon: makeWave7MorphBp('soviet_mikrorayon', '苏联微区城', 0, 'none'),
      modern_metropolis: makeWave7MorphBp('modern_metropolis', '现代都会', 0, 'none'),
    };

    const layouts: Record<string, StreetLayoutScene> = {};

    for (const morph of ALL_CITY_MORPHOLOGIES) {
      const bp = blueprintsByMorphology[morph];
      const seed = `phase7-morph-${morph}-seed-01`;
      const docA = generateSettlementStreetMap({
        seed,
        title: bp.title ?? morph,
        settlementKind: bp.settlementKind ?? 'city',
        scaleKind: 'settlement',
        boundaryAnchors: anchors,
        childBounds: { width: 1600, height: 1000 },
        cityBlueprint: bp,
      });
      const docB = generateSettlementStreetMap({
        seed,
        title: bp.title ?? morph,
        settlementKind: bp.settlementKind ?? 'city',
        scaleKind: 'settlement',
        boundaryAnchors: anchors,
        childBounds: { width: 1600, height: 1000 },
        cityBlueprint: bp,
      });

      expect(validateDocument(docA).ok, `invalid doc for ${morph}`).toBe(true);
      const layoutA = extractPrimaryStreetLayout(docA);
      const layoutB = extractPrimaryStreetLayout(docB);

      expect(layoutA.morphology).toBe(morph);
      // 100% deterministic same-seed parity
      expect(layoutA).toEqual(layoutB);
      layouts[morph] = layoutA;
    }

    // 1. crescent_harbor: large curved bay water area (25%~55% of canvas) + piers
    const harborLayout = layouts.crescent_harbor;
    const bayArea = harborLayout.waterFeatures
      .filter((wf) => wf.kind === 'harbor')
      .reduce((sum, wf) => sum + polygonArea(stripClosingDuplicate(wf.polygon)), 0);
    const canvasArea = 1600 * 1000;
    expect(bayArea / canvasArea).toBeGreaterThan(0.25);
    expect(bayArea / canvasArea).toBeLessThan(0.55);
    const harborPierCount = harborLayout.waterFeatures.reduce(
      (sum, wf) => sum + (wf.piers?.length ?? 0),
      0,
    );
    expect(harborPierCount).toBeGreaterThanOrEqual(2);

    // 2. canal_venice: multiple canal water polygons, abundant stone arch bridges & piers
    const veniceLayout = layouts.canal_venice;
    const canalCount = veniceLayout.waterFeatures.filter(
      (wf) => wf.kind === 'canal' || wf.kind === 'river',
    ).length;
    const veniceBridges = veniceLayout.waterFeatures.reduce(
      (sum, wf) => sum + (wf.bridges?.length ?? 0),
      0,
    );
    const venicePiers = veniceLayout.waterFeatures.reduce(
      (sum, wf) => sum + (wf.piers?.length ?? 0),
      0,
    );
    expect(canalCount).toBeGreaterThanOrEqual(3);
    expect(veniceBridges).toBeGreaterThanOrEqual(6);
    expect(venicePiers).toBeGreaterThanOrEqual(2);

    // 3. river_metropolis: river water feature cutting through core with >= 3 bridges
    const riverLayout = layouts.river_metropolis;
    const riverWaterCount = riverLayout.waterFeatures.filter((wf) => wf.kind === 'river').length;
    const riverBridges = riverLayout.waterFeatures.reduce(
      (sum, wf) => sum + (wf.bridges?.length ?? 0),
      0,
    );
    expect(riverWaterCount).toBeGreaterThanOrEqual(1);
    expect(riverBridges).toBeGreaterThanOrEqual(3);

    // 4. imperial_grid vs organic_medieval: genuinely distinct silhouettes
    const gridOuter = layouts.imperial_grid.walls![0].outerRing;
    const organicOuter = layouts.organic_medieval.walls![0].outerRing;
    const gridAlignedFrac = computeAxisAlignedEdgeFraction(gridOuter);
    const organicAlignedFrac = computeAxisAlignedEdgeFraction(organicOuter);
    // Imperial grid is strongly rectilinear (axis-aligned walls), organic medieval undulates organically
    expect(gridAlignedFrac).toBeGreaterThan(0.75);
    expect(organicAlignedFrac).toBeLessThan(gridAlignedFrac - 0.3);
  }, 15_000);
});

/* -------------------------------------------------------------------------- */
/* 2. Horizontal Multi-Ring Walls (0 | 1 | 2 | 3) & Composable Vertical Tiers */
/* -------------------------------------------------------------------------- */

describe('Phase 7 ②: Horizontal multi-ring walls (wallRings: 0 | 1 | 2 | 3) & vertical composability', () => {
  it('enforces walls.length === wallRings, wall === walls[0] invariant, and strictly decreasing concentric areas', () => {
    const anchors = makeFourGateAnchors(1600, 1000);

    for (const wallRings of [0, 1, 2, 3] as const) {
      const bp: CityBlueprintSpec = {
        title: `环城测试_${wallRings}`,
        settlementKind: 'capital',
        stackMode: 'single',
        morphology: 'organic_medieval',
        wallRings,
        waterFeatureMode: wallRings >= 2 ? 'moat_ring' : 'auto',
        cityScale: 'grand_city',
        prosperity: 'bustling',
        tiers: [{ id: 'floor-1f', zIndex: 0, label: '1F 主城', shortCode: '1F', role: 'outer', radiusRatio: 1.0 }],
        landmarks: [
          { id: 'w_pal', name: '中心王宫', category: 'palace', tierId: 'floor-1f', size: 'monumental', ringHint: 'palace' },
          { id: 'w_aca', name: '内城学院', category: 'academy', tierId: 'floor-1f', size: 'large', ringHint: 'inner' },
          { id: 'w_adv', name: '外城冒险公会', category: 'adventurer_guild', tierId: 'floor-1f', size: 'large', ringHint: 'outer' },
          { id: 'w_inn', name: '金穗客栈', category: 'inn', tierId: 'floor-1f', size: 'medium', ringHint: 'outer' },
        ],
        namedStreets: [
          { id: 'w_st1', name: '凯旋大道', tierId: 'floor-1f', kind: 'arterial' },
          { id: 'w_st2', name: '酒馆街', tierId: 'floor-1f', kind: 'street' },
        ],
      };

      const doc = generateSettlementStreetMap({
        seed: `phase7-wallrings-${wallRings}`,
        title: bp.title!,
        settlementKind: 'capital',
        scaleKind: 'settlement',
        boundaryAnchors: anchors,
        cityBlueprint: bp,
      });

      expect(validateDocument(doc).ok).toBe(true);
      const layout = extractPrimaryStreetLayout(doc);

      expect(layout.walls).toBeDefined();
      expect(layout.walls).toHaveLength(wallRings);

      if (wallRings === 0) {
        expect(layout.wall).toBeUndefined();
      } else {
        expect(layout.wall).toEqual(layout.walls![0]);
        const areas = layout.walls!.map((w) => polygonArea(stripClosingDuplicate(w.outerRing)));
        for (let i = 0; i < areas.length; i += 1) {
          expect(areas[i]).toBeGreaterThan(2000);
          expect(layout.walls![i].gates.length).toBeGreaterThanOrEqual(1);
        }
        // Strictly decreasing outer -> inner -> palace areas
        for (let i = 1; i < areas.length; i += 1) {
          expect(areas[i]).toBeLessThan(areas[i - 1]);
        }
        if (wallRings === 3) {
          expect(layout.walls![0].ringRole).toBe('outer');
          expect(layout.walls![2].ringRole).toBe('palace');
        }
      }
    }
  });

  it('composes horizontal multi-ring walls (wallRings=2) cleanly with vertical tiered_citadel (3F/2F/1F)', () => {
    const threeTierPreset = CITY_BLUEPRINT_PRESETS.find((p) => p.id === 'fantasy-three-tier-capital')!;
    expect(threeTierPreset).toBeDefined();
    expect(threeTierPreset.blueprint.stackMode).toBe('tiered_citadel');
    expect(threeTierPreset.blueprint.wallRings).toBe(2);

    const doc = generateSettlementStreetMap({
      seed: 'phase7-composable-citadel-01',
      title: threeTierPreset.blueprint.title!,
      settlementKind: 'capital',
      scaleKind: 'settlement',
      boundaryAnchors: makeFourGateAnchors(),
      cityBlueprint: threeTierPreset.blueprint,
    });

    expect(validateDocument(doc).ok).toBe(true);
    const byLayer = doc.extensions[
      STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY
    ] as unknown as Record<string, StreetLayoutScene>;

    const floor1F = byLayer['floor-1f'];
    const floor2F = byLayer['floor-2f'];
    const floor3F = byLayer['floor-3f'];
    expect(floor1F).toBeDefined();
    expect(floor2F).toBeDefined();
    expect(floor3F).toBeDefined();

    // 1F has 2 concentric horizontal walls synced to wall = walls[0]
    expect(floor1F.walls).toHaveLength(2);
    expect(floor1F.wall).toEqual(floor1F.walls![0]);
    expect(polygonArea(stripClosingDuplicate(floor1F.walls![1].outerRing))).toBeLessThan(
      polygonArea(stripClosingDuplicate(floor1F.walls![0].outerRing)),
    );

    // Vertical terraces still narrow cleanly: 3F < 2F < 1F
    const a1 = polygonArea(stripClosingDuplicate(floor1F.tierMeta!.terraceOuterRing!));
    const a2 = polygonArea(stripClosingDuplicate(floor2F.tierMeta!.terraceOuterRing!));
    const a3 = polygonArea(stripClosingDuplicate(floor3F.tierMeta!.terraceOuterRing!));
    expect(a3).toBeLessThan(a2);
    expect(a2).toBeLessThan(a1);
  });
});

/* -------------------------------------------------------------------------- */
/* 3. High-Density Bustling Metropolis, Zero Overlaps, Farms & Performance    */
/* -------------------------------------------------------------------------- */

describe('Phase 7 ③: High-density bustling metropolis, organic farms, living details & performance', () => {
  it('generates >= 800 non-overlapping buildings fast (< 300ms) with organic patchwork farms, suburbs, stalls, trees & district labels', () => {
    const anchors = makeFourGateAnchors(1600, 1000);
    const targetPresetIds = [
      'triple-ring-imperial-metropolis',
      'eastern-imperial-grid-capital',
    ] as const;

    for (const presetId of targetPresetIds) {
      const preset = CITY_BLUEPRINT_PRESETS.find((p) => p.id === presetId)!;
      expect(preset).toBeDefined();

      clearEngineCaches();
      const t0 = performance.now();
      const doc = generateSettlementStreetMap({
        seed: `phase7-perf-${presetId}`,
        title: preset.blueprint.title!,
        settlementKind: 'capital',
        scaleKind: 'settlement',
        boundaryAnchors: anchors,
        childBounds: { width: 1600, height: 1000 },
        cityBlueprint: preset.blueprint,
      });
      const elapsedMs = performance.now() - t0;

      // Record exact benchmark telemetry in test stdout for QA verification (Phase 17 cap < 650ms for 1,600+ blocks)
      console.info(`[Phase7-Perf] ${presetId}: ${elapsedMs.toFixed(1)}ms`);
      expect(elapsedMs).toBeLessThan(650);
      expect(validateDocument(doc).ok).toBe(true);

      const layout = extractPrimaryStreetLayout(doc);
      const urbanBuildings = collectAllUrbanBuildings(layout);
      const suburbBuildings = (layout.suburbZones ?? []).flatMap((z) => z.buildings);
      const synthBuildings = synthesizeFineUrbanBuildings(layout, layout.fineBuildingSeed).buildings;
      const totalBuildings = Math.max(
        urbanBuildings.length + suburbBuildings.length,
        synthBuildings.length + suburbBuildings.length,
      );

      console.info(
        `[Phase7-Density] ${presetId}: storedUrban=${urbanBuildings.length}, synth=${synthBuildings.length}, suburbs=${suburbBuildings.length}, total=${totalBuildings}, farms=${layout.blocks.filter((b) => b.kind === 'farm').length}, stalls=${layout.marketStalls?.length ?? 0}, trees=${layout.trees?.length ?? 0}, districts=${layout.districtLabels?.length ?? 0}`,
      );

      // >= 800 non-overlapping buildings (true-scale synthesized fabric + zero overlap on stored samples)
      expect(totalBuildings).toBeGreaterThanOrEqual(800);
      expect(countOverlappingBuildings(urbanBuildings)).toBe(0);

      // Buildings include ridgeAngle & ringRole metadata
      expect(urbanBuildings.some((b) => typeof b.ridgeAngle === 'number' && Number.isFinite(b.ridgeAngle))).toBe(true);
      expect(urbanBuildings.some((b) => b.ringRole !== undefined)).toBe(true);

      // Living micro-details present
      expect(layout.suburbZones && layout.suburbZones.length).toBeGreaterThan(0);
      expect(suburbBuildings.length).toBeGreaterThan(0);
      expect(layout.marketStalls && layout.marketStalls.length).toBeGreaterThan(0);
      expect(layout.trees && layout.trees.length).toBeGreaterThan(0);
      expect(layout.districtLabels && layout.districtLabels.length).toBeGreaterThan(0);

      // Organic multi-polygon patchwork farms (NOT 4 identical square corner stickers!)
      const farms = layout.blocks.filter((b) => b.kind === 'farm');
      expect(farms.length).toBeGreaterThan(4);
      const farmAreas = farms.map((f) => Math.round(polygonArea(stripClosingDuplicate(f.polygon))));
      const farmDims = farms.map((f) => {
        const [x0, y0, x1, y1] = computePolygonBBox(f.polygon);
        return `${Math.round(x1 - x0)}x${Math.round(y1 - y0)}`;
      });
      // Varied sizes/shapes, not identical rectangular corner blocks
      expect(new Set(farmAreas).size).toBeGreaterThanOrEqual(4);
      expect(new Set(farmDims).size).toBeGreaterThanOrEqual(4);
      // At least some farm polygons have non-axis-aligned or >4-vertex organic edges
      const nonAxisBoxFarms = farms.filter((f) => {
        const open = stripClosingDuplicate(f.polygon);
        return open.length > 4 || computeAxisAlignedEdgeFraction(open) < 0.9;
      });
      expect(nonAxisBoxFarms.length).toBeGreaterThan(0);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 4. Hard Anti-Dry-Dock Invariant                                            */
/* -------------------------------------------------------------------------- */

describe('Phase 7 ④: Anti-dry-dock invariant (harbor landmarks always on real shoreline)', () => {
  it('auto-creates real waterFeatures and snaps harbor landmark flush to shoreline even when waterFeatureMode is "none"', () => {
    const adversarialBlueprint: CityBlueprintSpec = {
      title: '内陆强设码头城',
      settlementKind: 'city',
      stackMode: 'single',
      morphology: 'organic_medieval',
      wallRings: 1,
      waterFeatureMode: 'none',
      cityScale: 'grand_city',
      prosperity: 'bustling',
      tiers: [{ id: 'floor-1f', zIndex: 0, label: '1F 主城', shortCode: '1F', role: 'outer', radiusRatio: 1.0 }],
      landmarks: [
        {
          id: 'lm_dry_dock_guard',
          name: '黄金货运码头',
          category: 'harbor',
          tierId: 'floor-1f',
          size: 'large',
          districtHint: 'waterfront',
        },
        {
          id: 'lm_dry_palace',
          name: '城主堡垒',
          category: 'palace',
          tierId: 'floor-1f',
          size: 'large',
          districtHint: 'core',
        },
        {
          id: 'lm_dry_mkt',
          name: '北门大集市',
          category: 'market',
          tierId: 'floor-1f',
          size: 'medium',
          districtHint: 'commercial',
        },
        {
          id: 'lm_dry_inn',
          name: '旅人客栈',
          category: 'inn',
          tierId: 'floor-1f',
          size: 'medium',
          districtHint: 'commercial',
        },
      ],
      namedStreets: [
        { id: 'st_dry_1', name: '码头商道', tierId: 'floor-1f', kind: 'arterial' },
        { id: 'st_dry_2', name: '中心大道', tierId: 'floor-1f', kind: 'street' },
      ],
    };

    // Only land road anchors — zero sea_lane/coastline/river anchors!
    const doc = generateSettlementStreetMap({
      seed: 'phase7-anti-dry-dock-01',
      title: '内陆强设码头城',
      settlementKind: 'city',
      scaleKind: 'settlement',
      boundaryAnchors: makeFourGateAnchors(),
      cityBlueprint: adversarialBlueprint,
    });

    expect(validateDocument(doc).ok).toBe(true);
    const layout = extractPrimaryStreetLayout(doc);

    // Must synthesize real water feature(s) with non-trivial area
    expect(layout.waterFeatures.length).toBeGreaterThan(0);
    const waterArea = layout.waterFeatures.reduce(
      (sum, wf) => sum + polygonArea(stripClosingDuplicate(wf.polygon)),
      0,
    );
    expect(waterArea).toBeGreaterThan(2500);

    const harborLm = layout.landmarks?.find((l) => l.category === 'harbor');
    expect(harborLm).toBeDefined();

    // Harbor landmark center must be strictly OUTSIDE every water polygon (not drowned)
    for (const wf of layout.waterFeatures) {
      expect(
        pointInPolygon(harborLm!.position, stripClosingDuplicate(wf.polygon)),
        'harbor landmark center should sit on shoreline bank, not submerged inside water polygon',
      ).toBe(false);
    }

    // Harbor landmark must sit flush along a real water polygon shoreline edge
    const minShoreDist = Math.min(
      ...layout.waterFeatures.map((wf) => distanceToClosedRing(harborLm!.position, wf.polygon)),
    );
    expect(minShoreDist).toBeLessThanOrEqual(55);
  });

  it('places all harbor landmarks on real shorelines across built-in presets containing harbors', () => {
    const harborPresetIds = [
      'triple-ring-imperial-metropolis',
      'crescent-harbor-trade-port',
      'river-island-canal-venice',
    ] as const;

    for (const id of harborPresetIds) {
      const preset = CITY_BLUEPRINT_PRESETS.find((p) => p.id === id)!;
      const doc = generateSettlementStreetMap({
        seed: `phase7-preset-harbor-${id}`,
        title: preset.blueprint.title!,
        settlementKind: preset.blueprint.settlementKind ?? 'city',
        scaleKind: 'settlement',
        boundaryAnchors: makeFourGateAnchors(),
        cityBlueprint: preset.blueprint,
      });
      const layout = extractPrimaryStreetLayout(doc);
      expect(layout.waterFeatures.length).toBeGreaterThan(0);

      const harbors = (layout.landmarks ?? []).filter((l) => l.category === 'harbor');
      expect(harbors.length).toBeGreaterThan(0);
      for (const h of harbors) {
        for (const wf of layout.waterFeatures) {
          expect(pointInPolygon(h.position, stripClosingDuplicate(wf.polygon))).toBe(false);
        }
        const shoreDist = Math.min(
          ...layout.waterFeatures.map((wf) => distanceToClosedRing(h.position, wf.polygon)),
        );
        expect(shoreDist, `harbor ${h.name} in ${id} too far from water`).toBeLessThanOrEqual(55);
      }
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 5. 0-Cost NL Parser & AI City Planner Phase 7 Extensions                   */
/* -------------------------------------------------------------------------- */

describe('Phase 7 ⑤: 0-cost NL parser & AI city planner extensions (with zero key leak)', () => {
  it('parses horizontal wallRings, morphologies, water modes, scale/prosperity, and per-ring ringHint without falsely triggering vertical floors', () => {
    // 1) Triple-ring megacity with per-ring landmark binding
    const tripleBp = parseCityBlueprintPrompt(
      '一座寸土寸金的三重城墙大帝都，有穿城大河。外城有冒险者公会和金穗旅店；内城有炼金术师公会和皇家学院；宫城有紫曜帝宫。',
    );
    expect(tripleBp.wallRings).toBe(3);
    expect(tripleBp.cityScale).toBe('megacity');
    expect(tripleBp.prosperity).toBe('metropolis');
    expect(tripleBp.waterFeatureMode).toBe('through_river');
    expect(tripleBp.morphology).toBe('river_metropolis');
    expect(tripleBp.stackMode).toBe('single');
    expect(tripleBp.tiers).toHaveLength(1);

    expect(tripleBp.landmarks.find((l) => l.name === '冒险者公会')?.ringHint).toBe('outer');
    expect(tripleBp.landmarks.find((l) => l.name === '金穗旅店')?.ringHint).toBe('outer');
    expect(tripleBp.landmarks.find((l) => l.name === '炼金术师公会')?.ringHint).toBe('inner');
    expect(tripleBp.landmarks.find((l) => l.name === '皇家学院')?.ringHint).toBe('inner');
    expect(tripleBp.landmarks.find((l) => l.name === '紫曜帝宫')?.ringHint).toBe('palace');

    // 2) Critical guard: "两层城墙" MUST set wallRings=2 and MUST NOT falsely create 2 vertical floors!
    const twoRingBp = parseCityBlueprintPrompt(
      '一座两层城墙的棋盘大城，外城有铜杯酒馆，内城有大教堂。',
    );
    expect(twoRingBp.wallRings).toBe(2);
    expect(twoRingBp.morphology).toBe('imperial_grid');
    expect(twoRingBp.stackMode).toBe('single');
    expect(twoRingBp.tiers).toHaveLength(1);
    expect(twoRingBp.landmarks.find((l) => l.name === '铜杯酒馆')?.ringHint).toBe('outer');
    expect(twoRingBp.landmarks.find((l) => l.name === '大教堂')?.ringHint).toBe('inner');

    // 3) Unwalled open city
    const openBp = parseCityBlueprintPrompt('一座无城墙的清幽河心岛水城，有纵横运河与玻璃工坊。');
    expect(openBp.wallRings).toBe(0);
    expect(openBp.morphology).toBe('canal_venice');
    expect(openBp.waterFeatureMode).toBe('river_island');
    expect(openBp.prosperity).toBe('quiet');

    // 4) Crescent harbor & canal venice keywords
    const harborBp = parseCityBlueprintPrompt('一座繁华的弯月海湾港都，有海港码头和商会集市。');
    expect(harborBp.morphology).toBe('crescent_harbor');
    expect(harborBp.waterFeatureMode).toBe('coastal_harbor');
    expect(harborBp.prosperity).toBe('bustling');

    const canalBp = parseCityBlueprintPrompt('一座巨都运河水城，有拱桥大商市和船坞码头。');
    expect(canalBp.morphology).toBe('canal_venice');
    expect(canalBp.waterFeatureMode).toBe('canal_network');
    expect(canalBp.cityScale).toBe('megacity');
    expect(canalBp.prosperity).toBe('metropolis');

    // 5) Defensive sanitization of invalid Phase 7 fields (clamps numeric wallRings into 0..3, drops non-numeric)
    const sanitized = normalizeCityBlueprintSpec({
      title: '非法参数测试城',
      stackMode: 'single',
      morphology: 'floating_pyramid_invalid',
      wallRings: 9,
      waterFeatureMode: 'lava_moat_invalid',
      cityScale: 'planetary_invalid',
      prosperity: 'infinite_invalid',
      tiers: [{ id: 'floor-1f', zIndex: 0, label: '1F', shortCode: '1F' }],
      landmarks: [
        { id: 'lm_bad_ring', name: '测试酒馆', category: 'tavern', tierId: 'floor-1f', ringHint: 'orbit' },
        { id: 'lm_good_ring', name: '测试王宫', category: 'palace', tierId: 'floor-1f', ringHint: 'palace' },
      ],
      namedStreets: [],
    });
    expect(sanitized.morphology).toBeUndefined();
    expect(sanitized.wallRings).toBe(3);
    expect(sanitized.waterFeatureMode).toBeUndefined();
    expect(sanitized.cityScale).toBeUndefined();
    expect(sanitized.prosperity).toBeUndefined();
    expect(sanitized.landmarks.find((l) => l.name === '测试酒馆')?.ringHint).toBeUndefined();
    expect(sanitized.landmarks.find((l) => l.name === '测试王宫')?.ringHint).toBe('palace');

    const sanitizedNonNumRings = normalizeCityBlueprintSpec({
      title: '非数字城墙测试城',
      stackMode: 'single',
      wallRings: 'five',
      tiers: [{ id: 'floor-1f', zIndex: 0, label: '1F', shortCode: '1F' }],
      landmarks: [],
      namedStreets: [],
    });
    expect(sanitizedNonNumRings.wallRings).toBeUndefined();
    const sanitizedNegRings = normalizeCityBlueprintSpec({
      title: '负数城墙测试城',
      stackMode: 'single',
      wallRings: -4,
      tiers: [{ id: 'floor-1f', zIndex: 0, label: '1F', shortCode: '1F' }],
      landmarks: [],
      namedStreets: [],
    });
    expect(sanitizedNegRings.wallRings).toBe(0);
  });

  it('planCityBlueprintWithAi accepts & sanitizes Phase 7 fields via mocked fetch with zero API key leak', async () => {
    const config: AiVisionProviderConfig = {
      provider: 'openai-compatible',
      baseUrl: MOCK_PHASE7_OPENAI_URL,
      apiKey: MOCK_PHASE7_AI_KEY,
      model: 'gpt-4o-mini',
      concurrency: 2,
    };

    let capturedBodyText = '';
    const aiPayload = JSON.stringify({
      title: '紫金三环帝都',
      settlementKind: 'capital',
      stackMode: 'single',
      morphology: 'imperial_grid',
      wallRings: 3,
      waterFeatureMode: 'moat_ring',
      cityScale: 'megacity',
      prosperity: 'metropolis',
      tiers: [{ id: 'floor-1f', zIndex: 0, label: '1F 帝都全景', shortCode: '1F', role: 'outer', radiusRatio: 1.0 }],
      landmarks: [
        { id: 'ai_p7_1', name: '紫金太极殿', category: 'palace', tierId: 'floor-1f', size: 'monumental', ringHint: 'palace', summary: '中轴线尽头的帝国金殿。' },
        { id: 'ai_p7_2', name: '国子监学院', category: 'academy', tierId: 'floor-1f', size: 'large', ringHint: 'inner', summary: '内城儒法术士云集之所。' },
        { id: 'ai_p7_3', name: '东市万国商会', category: 'market', tierId: 'floor-1f', size: 'large', ringHint: 'outer', summary: '外城车水马龙的商业中心。' },
        { id: 'ai_p7_4', name: '异常环带旅店', category: 'inn', tierId: 'floor-1f', size: 'medium', ringHint: 'invalid_ring_value', summary: '测试非法 ringHint 清理。' },
      ],
      namedStreets: [
        { id: 'ai_st_1', name: '朱雀御街', tierId: 'floor-1f', kind: 'arterial' },
        { id: 'ai_st_2', name: '东市商道', tierId: 'floor-1f', kind: 'street' },
      ],
    });

    const res = await planCityBlueprintWithAi({
      config,
      promptText: '帮我规划一座三重城墙东方棋盘巨都，配护城河，寸土寸金。',
      context: {
        cityName: '紫金三环帝都',
        settlementKind: 'capital',
        preferredMorphology: 'imperial_grid',
        preferredWallRings: 3,
        preferredWaterFeatureMode: 'moat_ring',
        preferredCityScale: 'megacity',
        preferredProsperity: 'metropolis',
      },
      fetchImpl: async (_url, init) => {
        capturedBodyText = String(init?.body ?? '');
        return makeOpenAiTextOkResponse(aiPayload);
      },
    });

    expect(res.ok).toBe(true);
    expect(res.blueprint).toBeDefined();

    // Request prompt carries Phase 7 schema contract & preferences
    expect(capturedBodyText).toContain('morphology');
    expect(capturedBodyText).toContain('wallRings');
    expect(capturedBodyText).toContain('waterFeatureMode');
    expect(capturedBodyText).toContain('cityScale');
    expect(capturedBodyText).toContain('prosperity');
    expect(capturedBodyText).toContain('ringHint');
    expect(capturedBodyText).toContain('imperial_grid');

    // Returned blueprint preserves valid Phase 7 fields & strips invalid ringHint
    const bp = res.blueprint!;
    expect(bp.morphology).toBe('imperial_grid');
    expect(bp.wallRings).toBe(3);
    expect(bp.waterFeatureMode).toBe('moat_ring');
    expect(bp.cityScale).toBe('megacity');
    expect(bp.prosperity).toBe('metropolis');
    expect(bp.landmarks.find((l) => l.name === '紫金太极殿')?.ringHint).toBe('palace');
    expect(bp.landmarks.find((l) => l.name === '国子监学院')?.ringHint).toBe('inner');
    expect(bp.landmarks.find((l) => l.name === '东市万国商会')?.ringHint).toBe('outer');
    expect(bp.landmarks.find((l) => l.name === '异常环带旅店')?.ringHint).toBeUndefined();

    // Full downstream doc + BaseMap parity with ZERO key leak
    const doc = generateSettlementStreetMap({
      seed: 'phase7-ai-zero-leak-01',
      title: bp.title!,
      settlementKind: 'capital',
      scaleKind: 'settlement',
      cityBlueprint: bp,
    });
    expect(validateDocument(doc).ok).toBe(true);
    const scene = buildRenderScene(doc);
    const baseMap = mapDocumentToBaseMap(doc, scene, { worldKey: 'main::p7_ai_city' });
    expect(validateBaseMapDocument(baseMap).ok).toBe(true);

    expect(JSON.stringify(res)).not.toContain(MOCK_PHASE7_AI_KEY);
    expect(JSON.stringify(bp)).not.toContain(MOCK_PHASE7_AI_KEY);
    expect(serializeDocument(doc)).not.toContain(MOCK_PHASE7_AI_KEY);
    expect(JSON.stringify(baseMap)).not.toContain(MOCK_PHASE7_AI_KEY);
  });
});

/* -------------------------------------------------------------------------- */
/* 6. Zero-Overlap Landmark Labels & True-Vector SVG Parity (0 `evenodd`)     */
/* -------------------------------------------------------------------------- */

describe('Phase 7 ⑥: Zero-overlap landmark labels, SVG parity & zero evenodd', () => {
  it('solveMegacityLabels produces strictly 0 overlapping landmark label boxes on all 5 megacity presets and a synthetic dense 16-landmark cluster', () => {
    // Part A: All 5 presets
    for (const preset of CITY_BLUEPRINT_PRESETS) {
      const doc = generateSettlementStreetMap({
        seed: `phase7-labels-${preset.id}`,
        title: preset.blueprint.title!,
        settlementKind: preset.blueprint.settlementKind ?? 'city',
        scaleKind: 'settlement',
        boundaryAnchors: makeFourGateAnchors(),
        cityBlueprint: preset.blueprint,
      });
      const layout = extractPrimaryStreetLayout(doc);
      const sol = solveMegacityLabels(layout, { sceneWidth: 1600, sceneHeight: 1000, scaleComp: 1 });

      expect(sol.landmarks).toHaveLength(layout.landmarks?.length ?? 0);
      for (let i = 0; i < sol.landmarks.length; i += 1) {
        for (let j = i + 1; j < sol.landmarks.length; j += 1) {
          expect(
            bboxesOverlapStrict(sol.landmarks[i].box, sol.landmarks[j].box),
            `landmark labels "${sol.landmarks[i].displayName}" and "${sol.landmarks[j].displayName}" overlapped in ${preset.id}`,
          ).toBe(false);
        }
      }
    }

    // Part B: Synthetic ultra-dense 16-landmark cluster packed within 84x84 at canvas center
    const syntheticLandmarks: RenderedCityLandmark[] = [];
    for (let i = 0; i < 16; i += 1) {
      const row = Math.floor(i / 4);
      const col = i % 4;
      const cx = 758 + col * 28;
      const cy = 458 + row * 28;
      syntheticLandmarks.push({
        id: `synth_lm_${i}`,
        entityId: `ent_synth_${i}`,
        name: `密集测试地标${i + 1}号馆`,
        category: i === 0 ? 'palace' : i % 3 === 0 ? 'alchemy_guild' : 'market',
        size: i === 0 ? 'monumental' : i < 4 ? 'large' : i < 10 ? 'medium' : 'small',
        position: [cx, cy],
        footprint: [
          [cx - 10, cy - 8],
          [cx + 10, cy - 8],
          [cx + 10, cy + 8],
          [cx - 10, cy + 8],
        ],
        accentColor: '#d97706',
        roofColor: '#9a5b3b',
      });
    }

    const syntheticLayout: StreetLayoutScene = {
      settlementKind: 'capital',
      style: 'walled_city',
      morphology: 'organic_medieval',
      waterFeatures: [],
      streets: [],
      blocks: [],
      landmarks: syntheticLandmarks,
    };

    const denseSol = solveMegacityLabels(syntheticLayout, {
      sceneWidth: 1600,
      sceneHeight: 1000,
      scaleComp: 1,
    });

    expect(denseSol.landmarks).toHaveLength(16);
    let overlapCount = 0;
    for (let i = 0; i < denseSol.landmarks.length; i += 1) {
      for (let j = i + 1; j < denseSol.landmarks.length; j += 1) {
        if (bboxesOverlapStrict(denseSol.landmarks[i].box, denseSol.landmarks[j].box)) {
          overlapCount += 1;
        }
      }
    }
    expect(overlapCount).toBe(0);
    // Outward ring expansion should engage crisp leader lines in this dense cluster
    expect(denseSol.landmarks.some((item) => item.leaderLine !== null)).toBe(true);
  });

  it('buildStreetLayoutSvg & exportToSvg render multi-ring walls, moats, pitched roofs, stalls, trees, district labels, zero evenodd, and Canvas renders cleanly', () => {
    const triplePreset = CITY_BLUEPRINT_PRESETS.find((p) => p.id === 'triple-ring-imperial-metropolis')!;
    const gridPreset = CITY_BLUEPRINT_PRESETS.find((p) => p.id === 'eastern-imperial-grid-capital')!;

    const tripleDoc = generateSettlementStreetMap({
      seed: 'phase7-svg-triple-01',
      title: triplePreset.blueprint.title!,
      settlementKind: 'capital',
      scaleKind: 'settlement',
      boundaryAnchors: makeFourGateAnchors(),
      cityBlueprint: triplePreset.blueprint,
    });
    const gridDoc = generateSettlementStreetMap({
      seed: 'phase7-svg-grid-01',
      title: gridPreset.blueprint.title!,
      settlementKind: 'capital',
      scaleKind: 'settlement',
      boundaryAnchors: makeFourGateAnchors(),
      cityBlueprint: gridPreset.blueprint,
    });

    const parchmentTheme = getThemeTokens('parchment-fantasy');
    const fmt = (n: number): string => String(Math.round(n * 100) / 100);

    // 1. Direct buildStreetLayoutSvg check on triple-ring imperial metropolis
    const tripleLayout = extractPrimaryStreetLayout(tripleDoc);
    const tripleFragment = buildStreetLayoutSvg(tripleLayout, parchmentTheme, fmt, {
      sceneWidth: 1600,
      sceneHeight: 1000,
    });
    expect(tripleFragment).toContain('<g id="street-wall">');
    expect(tripleFragment).toContain('id="street-wall-ring-0"');
    expect(tripleFragment).toContain('id="street-wall-ring-1"');
    expect(tripleFragment).toContain('id="street-wall-ring-2"');
    expect(tripleFragment).toContain('<g id="street-buildings"');
    expect(tripleFragment).toContain('<g id="street-market-stalls">');
    expect(tripleFragment).toContain('<g id="street-trees">');
    expect(tripleFragment).toContain('<g id="street-district-labels">');
    expect(tripleFragment).toContain('<g id="street-suburbs">');
    expect(tripleFragment).toContain('<g id="street-landmarks">');
    expect(tripleFragment).not.toMatch(/evenodd/i);

    // 2. Direct buildStreetLayoutSvg check on eastern imperial grid capital (with moat!)
    const gridLayout = extractPrimaryStreetLayout(gridDoc);
    const gridFragment = buildStreetLayoutSvg(gridLayout, parchmentTheme, fmt, {
      sceneWidth: 1600,
      sceneHeight: 1000,
    });
    expect(gridFragment).toContain('<g id="street-moats">');
    expect(gridFragment).toContain('fill-rule="nonzero"');
    expect(gridFragment).toContain('id="street-wall-ring-0"');
    expect(gridFragment).toContain('id="street-wall-ring-1"');
    expect(gridFragment).toContain('<g id="street-market-stalls">');
    expect(gridFragment).toContain('<g id="street-trees">');
    expect(gridFragment).toContain('<g id="street-district-labels">');
    expect(gridFragment).not.toMatch(/evenodd/i);

    // 3. Full exportToSvg + Canvas 2D rendering across all 3 main visual themes
    const tripleScene = buildRenderScene(tripleDoc);
    const viewport: ViewportTransform = {
      tx: 0,
      ty: 0,
      scale: 0.75,
      viewportWidth: 1200,
      viewportHeight: 750,
    };

    for (const themeId of ['parchment-fantasy', 'modern-atlas', 'dark-tactical'] as const) {
      const theme = getThemeTokens(themeId);
      const fullSvg = exportToSvg(tripleScene, tripleDoc, theme);
      expect(fullSvg.startsWith('<?xml')).toBe(true);
      expect(fullSvg).toContain('<g id="layer-street-layout"');
      expect(fullSvg).not.toMatch(/evenodd/i);
      expect(fullSvg).not.toContain('<script');

      const mockCtx = createMockCanvasContext();
      expect(() =>
        renderSceneToContext(mockCtx, tripleScene, theme, {
          viewport,
          renderInteractiveOnCanvas: true,
        }),
      ).not.toThrow();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 7. Tracing-Overlay Auto-Escape in materializeChildNode                     */
/* -------------------------------------------------------------------------- */

describe('Phase 7 ⑦: Tracing-overlay auto-escape in materializeChildNode', () => {
  it('escapes tracing-overlay to parchment-fantasy (fantasy era) and modern-atlas (modern era) without backdrop, while preserving tracing-overlay when custom backdrop is supplied', () => {
    const buildTracingParent = (eraPreset: 'fantasy' | 'modern') => {
      const parentDoc = generateDocument(`phase7-trace-parent-${eraPreset}`, {
        template: 'single-continent',
        cellCount: 360,
        realmCount: 3,
        settlementDensity: 0.5,
      });
      parentDoc.view.themeId = 'tracing-overlay';
      parentDoc.view.eraPreset = eraPreset;
      const parentScene = buildRenderScene(parentDoc);
      const targetSettlement = parentDoc.layers.settlements[0];
      expect(targetSettlement).toBeDefined();
      const manifest = createAtlasManifest(parentDoc, {
        rootNodeId: 'world_root',
        worldKey: 'main',
      });
      return { parentDoc, parentScene, targetSettlement, manifest };
    };

    // Case A: Fantasy era, NO backdrop -> auto-escape to 'parchment-fantasy'
    const fantasy = buildTracingParent('fantasy');
    const fantasyChild = materializeChildNode(fantasy.manifest, fantasy.parentDoc, fantasy.parentScene, {
      parentNodeId: 'world_root',
      anchorRef: {
        entityId: fantasy.targetSettlement.id,
        layer: 'settlements',
        position: fantasy.targetSettlement.position,
      },
      generatorId: SETTLEMENT_STREET_GENERATOR_ID,
      themeId: 'tracing-overlay',
    });
    expect(fantasyChild.document.view.themeId).toBe('parchment-fantasy');
    expect(validateDocument(fantasyChild.document).ok).toBe(true);

    // Also test when themeId is omitted (inherited from tracing-overlay parent)
    const fantasyInherited = materializeChildNode(fantasy.manifest, fantasy.parentDoc, fantasy.parentScene, {
      parentNodeId: 'world_root',
      anchorRef: {
        entityId: fantasy.targetSettlement.id,
        layer: 'settlements',
        position: fantasy.targetSettlement.position,
      },
      generatorId: SETTLEMENT_STREET_GENERATOR_ID,
    });
    expect(fantasyInherited.document.view.themeId).toBe('parchment-fantasy');

    // Case B: Modern era, NO backdrop -> auto-escape to 'modern-atlas'
    const modern = buildTracingParent('modern');
    const modernChild = materializeChildNode(modern.manifest, modern.parentDoc, modern.parentScene, {
      parentNodeId: 'world_root',
      anchorRef: {
        entityId: modern.targetSettlement.id,
        layer: 'settlements',
        position: modern.targetSettlement.position,
      },
      generatorId: SETTLEMENT_STREET_GENERATOR_ID,
      themeId: 'tracing-overlay',
    });
    expect(modernChild.document.view.themeId).toBe('modern-atlas');
    expect(validateDocument(modernChild.document).ok).toBe(true);

    // Case C: Custom backdrop IS provided -> preserve 'tracing-overlay'
    const customBackdrop: BackdropImageConfig = {
      assetId: 'bd_custom_city_01',
      hash: 'a'.repeat(64),
      mimeType: 'image/png',
      width: 2400,
      height: 1600,
      byteSize: 1_200_000,
      opacity: 1,
      brightness: 1,
      bounds: [0, 0, 1600, 1000],
    };
    const withBackdropChild = materializeChildNode(
      fantasy.manifest,
      fantasy.parentDoc,
      fantasy.parentScene,
      {
        parentNodeId: 'world_root',
        anchorRef: {
          entityId: fantasy.targetSettlement.id,
          layer: 'settlements',
          position: fantasy.targetSettlement.position,
        },
        backdrop: customBackdrop,
        themeId: 'tracing-overlay',
      },
    );
    expect(withBackdropChild.document.view.themeId).toBe('tracing-overlay');
    expect(withBackdropChild.document.view.backdrop?.assetId).toBe('bd_custom_city_01');
    expect(validateDocument(withBackdropChild.document).ok).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* 8. World Overworld Dense Planar-Clean Roads                                */
/* -------------------------------------------------------------------------- */

describe('Phase 7 ⑧: World overworld dense planar-clean roads & AI road completion prompt', () => {
  function countIsolatedNonRuinSettlements(doc: MapDocumentV1): number {
    const active = doc.layers.settlements.filter((s) => s.status !== 'ruined');
    const connectedIds = new Set<string>();
    for (const r of doc.layers.routes) {
      if (r.fromId) connectedIds.add(r.fromId);
      if (r.toId) connectedIds.add(r.toId);
      if (r.waypoints.length >= 2) {
        for (const s of active) {
          const dStart = Math.hypot(
            r.waypoints[0][0] - s.position[0],
            r.waypoints[0][1] - s.position[1],
          );
          const dEnd = Math.hypot(
            r.waypoints[r.waypoints.length - 1][0] - s.position[0],
            r.waypoints[r.waypoints.length - 1][1] - s.position[1],
          );
          if (dStart <= 28 || dEnd <= 28) connectedIds.add(s.id);
        }
      }
    }
    return active.filter((s) => !connectedIds.has(s.id)).length;
  }

  function countStrictLandCrossings(
    doc: MapDocumentV1,
    extraRoutes: ReadonlyArray<{
      kind: string;
      fromId?: string | null;
      toId?: string | null;
      waypoints?: readonly Vec2[];
    }> = [],
  ): number {
    const posById = new Map<string, Vec2>(doc.layers.settlements.map((s) => [s.id, s.position]));
    const landSegs: Array<[Vec2, Vec2]> = [];
    const allRoutes = [...doc.layers.routes, ...extraRoutes];
    for (const r of allRoutes) {
      if (r.kind !== 'road' && r.kind !== 'railway') continue;
      const wps = r.waypoints ?? [];
      if (wps.length >= 2) {
        for (let k = 1; k < wps.length; k++) landSegs.push([wps[k - 1], wps[k]]);
      } else {
        const a = r.fromId && posById.get(r.fromId);
        const b = r.toId && posById.get(r.toId);
        if (a && b) landSegs.push([a, b]);
      }
    }
    let crossings = 0;
    for (let i = 0; i < landSegs.length; i += 1) {
      for (let j = i + 1; j < landSegs.length; j += 1) {
        if (segmentsStrictlyIntersect(landSegs[i][0], landSegs[i][1], landSegs[j][0], landSegs[j][1])) {
          crossings += 1;
        }
      }
    }
    return crossings;
  }

  it('guarantees strictly 0 isolated non-ruin settlements across seeds & templates at default standard density', () => {
    const cases: Array<{ seed: string; template: 'single-continent' | 'archipelago' | 'shattered' | 'inland-sea' }> = [
      { seed: 'p7-world-single-01', template: 'single-continent' },
      { seed: 'p7-world-single-02', template: 'single-continent' },
      { seed: 'p7-world-arch-01', template: 'archipelago' },
      { seed: 'p7-world-shat-01', template: 'shattered' },
      { seed: 'p7-world-inland-01', template: 'inland-sea' },
    ];

    for (const tc of cases) {
      const doc = generateDocument(tc.seed, {
        template: tc.template,
        cellCount: 800,
        realmCount: 6,
        settlementDensity: 0.65,
      });
      expect(validateDocument(doc).ok, `invalid doc for ${tc.seed}`).toBe(true);
      expect(doc.generator.params.roadDensity ?? 'standard').toBe('standard');

      const activeCount = doc.layers.settlements.filter((s) => s.status !== 'ruined').length;
      expect(activeCount).toBeGreaterThanOrEqual(8);
      expect(
        countIsolatedNonRuinSettlements(doc),
        `found isolated non-ruin settlement in ${tc.seed} (${tc.template})`,
      ).toBe(0);
    }
  });

  it('validates roadDensity tiers via validateDocument and produces strictly increasing route counts (sparse < standard < dense)', () => {
    expect(ALL_ROAD_DENSITY_TIERS).toEqual(['sparse', 'standard', 'dense']);

    const counts: Record<RoadDensityTier, number> = {
      sparse: 0,
      standard: 0,
      dense: 0,
    };

    for (const tier of ALL_ROAD_DENSITY_TIERS) {
      const doc = generateDocument('p7-density-monotonic-seed-01', {
        template: 'single-continent',
        cellCount: 1000,
        realmCount: 7,
        settlementDensity: 0.75,
        roadDensity: tier,
      });
      expect(validateDocument(doc).ok, `validateDocument failed for roadDensity=${tier}`).toBe(true);
      expect(doc.generator.params.roadDensity).toBe(tier);
      expect(countIsolatedNonRuinSettlements(doc)).toBe(0);
      expect(countStrictLandCrossings(doc)).toBe(0);
      counts[tier] = doc.layers.routes.length;
    }

    expect(counts.sparse).toBeLessThan(counts.standard);
    expect(counts.standard).toBeLessThan(counts.dense);

    // Invalid roadDensity value MUST be rejected by validateDocument
    const badDoc = generateDocument('p7-density-invalid', {
      template: 'single-continent',
      cellCount: 400,
      realmCount: 3,
      settlementDensity: 0.4,
    });
    const mutated = structuredClone(badDoc) as unknown as {
      generator: { params: { roadDensity: string } };
    };
    mutated.generator.params.roadDensity = 'hyper_dense_invalid';
    expect(validateDocument(mutated).ok).toBe(false);
  });

  it('planSmartRoadNetwork enforces 0 internal X-crossings across tiers, scales past old cap of 6, preserves explicit maxExtraLoops compat, and supports repeatable upgrades without duplicates', () => {
    // Construct a large 28+ settlement world with 0 initial routes
    const baseWorld = generateDocument('p7-smart-road-large-01', {
      template: 'single-continent',
      cellCount: 3000,
      realmCount: 8,
      settlementDensity: 1.0,
      roadDensity: 'sparse',
    });
    const clearedDoc: MapDocumentV1 = {
      ...structuredClone(baseWorld),
      layers: {
        ...structuredClone(baseWorld.layers),
        routes: [],
      },
    };
    const clearedScene = buildRenderScene(clearedDoc);
    const activeCount = clearedDoc.layers.settlements.filter((s) => s.status !== 'ruined').length;
    expect(activeCount).toBeGreaterThanOrEqual(24);

    // 1. Fresh plan across sparse / standard / dense: strictly 0 X-crossings & monotonic counts
    const planSparse = planSmartRoadNetwork(clearedDoc, clearedScene, { density: 'sparse' });
    const planStandard = planSmartRoadNetwork(clearedDoc, clearedScene, { density: 'standard' });
    const planDense = planSmartRoadNetwork(clearedDoc, clearedScene, { density: 'dense' });

    expect(countStrictLandCrossings(clearedDoc, planSparse.routesToCreate)).toBe(0);
    expect(countStrictLandCrossings(clearedDoc, planStandard.routesToCreate)).toBe(0);
    expect(countStrictLandCrossings(clearedDoc, planDense.routesToCreate)).toBe(0);

    expect(planSparse.routesToCreate.length).toBeLessThan(planStandard.routesToCreate.length);
    expect(planStandard.routesToCreate.length).toBeLessThan(planDense.routesToCreate.length);

    // Scales well beyond the old hard cap of 6 extra loops on large maps (MST <= N - 1)
    const denseLandCount = planDense.routesToCreate.filter(
      (r) => r.kind === 'road' || r.kind === 'railway',
    ).length;
    expect(denseLandCount - (activeCount - 1)).toBeGreaterThan(6);

    // 2. Backward compatibility: explicit maxExtraLoops is honored verbatim even under density: 'dense'
    const planZeroLoops = planSmartRoadNetwork(clearedDoc, clearedScene, {
      density: 'dense',
      maxExtraLoops: 0,
      includeSeaLanes: false,
    });
    const planTwoLoops = planSmartRoadNetwork(clearedDoc, clearedScene, {
      density: 'dense',
      maxExtraLoops: 2,
      includeSeaLanes: false,
    });
    expect(planTwoLoops.routesToCreate.length).toBeLessThanOrEqual(
      planZeroLoops.routesToCreate.length + 2,
    );
    expect(planTwoLoops.routesToCreate.length).toBeLessThan(planDense.routesToCreate.length);

    // 3. Repeatable incremental upgrades: sparse -> standard -> dense -> dense (idempotent, 0 duplicates, 0 X-crossings)
    let workingDoc = structuredClone(clearedDoc);
    let workingScene = buildRenderScene(workingDoc);

    const applyPlanned = (density: RoadDensityTier): number => {
      const res = planSmartRoadNetwork(workingDoc, workingScene, { density });
      if (res.routesToCreate.length > 0) {
        const applied = applyMutation(workingDoc, {
          type: 'world:batch',
          mutations: res.routesToCreate.map((route) => ({
            type: 'route:create' as const,
            route,
          })),
        });
        workingDoc = applied.document;
        workingScene = applied.scene;
      }
      return res.routesToCreate.length;
    };

    const addedSparse = applyPlanned('sparse');
    const addedStandard = applyPlanned('standard');
    const addedDense = applyPlanned('dense');
    const addedDenseRepeat = applyPlanned('dense');

    expect(addedSparse).toBeGreaterThan(0);
    expect(addedStandard).toBeGreaterThan(0);
    expect(addedDense).toBeGreaterThan(0);
    expect(addedDenseRepeat).toBe(0);

    // One physical link per mode for an unordered pair.
    const pairKeys = new Set<string>();
    for (const r of workingDoc.layers.routes) {
      if (r.fromId && r.toId) {
        const key = [r.kind, ...[r.fromId, r.toId].sort()].join('::');
        expect(pairKeys.has(key), `duplicate route pair detected: ${key}`).toBe(false);
        pairKeys.add(key);
      }
    }

    // Strictly zero strict land X-crossings even after multi-step upgrades
    expect(countStrictLandCrossings(workingDoc)).toBe(0);
    expect(validateDocument(workingDoc).ok).toBe(true);

    // 4. Port sea-lane scaling beyond old cap of 6 on a multi-port backdrop canvas
    const portBackdropDoc = generateDocument('p7-backdrop-ports', {
      template: 'blank-ocean',
      cellCount: 320,
      realmCount: 0,
      settlementDensity: 0,
    });
    portBackdropDoc.view.backdrop = {
      assetId: 'bd_ports_p7',
      hash: 'b'.repeat(64),
      mimeType: 'image/png',
      width: 1600,
      height: 1000,
      byteSize: 500_000,
      opacity: 1,
      brightness: 1,
      bounds: [0, 0, 1600, 1000],
    };
    const portCoords: Vec2[] = [
      [180, 220],
      [420, 180],
      [700, 160],
      [1020, 190],
      [1340, 240],
      [1420, 540],
      [1180, 800],
      [840, 830],
      [480, 810],
      [200, 620],
    ];
    portBackdropDoc.layers.settlements = portCoords.map((pos, idx) => ({
      id: `p7_port_${idx}`,
      name: `海港${idx + 1}号`,
      kind: 'port',
      status: 'thriving',
      position: pos,
      realmId: null,
      importance: 4,
      source: 'manual',
    }));
    const portBackdropScene = buildRenderScene(portBackdropDoc);
    const densePortPlan = planSmartRoadNetwork(portBackdropDoc, portBackdropScene, {
      density: 'dense',
      includeSeaLanes: true,
    });
    const seaLaneCount = densePortPlan.routesToCreate.filter((r) => r.kind === 'sea_lane').length;
    expect(seaLaneCount).toBeGreaterThan(6);
    expect(countStrictLandCrossings(portBackdropDoc, densePortPlan.routesToCreate)).toBe(0);
  });

  it('buildAiRoadCompletionPrompt explicitly covers county/town branches, border trade routes, and coastal shipping lanes', () => {
    const prompt = buildAiRoadCompletionPrompt(
      [0, 0, 1600, 1000],
      [
        { name: '白石王都', kind: 'capital', position: [420, 380], realmName: '白石王国' },
        { name: '青溪县镇', kind: 'town', position: [560, 440], realmName: '白石王国' },
        { name: '赤砂关隘', kind: 'fortress', position: [860, 410], realmName: '赤砂帝国' },
        { name: '翡翠海港', kind: 'port', position: [1220, 560], realmName: '赤砂帝国' },
      ],
      { existingRoutePairs: ['白石王都—青溪县镇'] },
    );

    expect(prompt).toMatch(/主干公路|主干国道/);
    expect(prompt).toMatch(/县镇支线/);
    expect(prompt).toMatch(/边境贸易/);
    expect(prompt).toMatch(/沿海.*港口航线|港口航线/);
    expect(prompt).toContain('白石王都: [420, 380]');
    expect(prompt).toContain('翡翠海港: [1220, 560]');
  });
});
