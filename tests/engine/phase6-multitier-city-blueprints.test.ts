/**
 * World Map Studio — Phase 6 Regression Tests:
 * Zero-Cost Local City Blueprint Parser, 3 RPG Presets, Defensive Normalization,
 * Multi-Tier Vertical Cities (`tiered_citadel` & `stacked_decks` + `B1` Underworld),
 * Precisely Aligned Vertical Links, Composite RPG Landmarks & Named Streets,
 * Cross-ZLayer Drill-Down (`materializeChildNode` -> `manor`) & WorldLoom Parity,
 * Headless True-Vector SVG Export & Onion-Skin Canvas Rendering.
 *
 * 100% pure headless offline Node / Vitest tests — zero real browser DOM or network.
 */

import { describe, expect, it, vi } from 'vitest';
import { mapDocumentToBaseMap, validateBaseMapDocument } from '../../src/bridge';
import {
  CITY_BLUEPRINT_EXTENSION_KEY,
  CITY_BLUEPRINT_PRESETS,
  CITY_LANDMARK_CATEGORY_META,
  SETTLEMENT_STREET_GENERATOR_ID,
  STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY,
  STREET_LAYOUT_EXTENSION_KEY,
  buildRenderScene,
  clearEngineCaches,
  createAtlasManifest,
  generateSettlementStreetMap,
  materializeChildNode,
  normalizeCityBlueprintSpec,
  parseCityBlueprintPrompt,
  resolveStreetLayoutForLayer,
} from '../../src/engine';
import {
  pointInPolygon,
  polygonArea,
  stripClosingDuplicate,
} from '../../src/engine/geometry';
import {
  buildInteractiveOverlayModel,
  exportToSvg,
  renderSceneToContext,
  resolveOnionSkinStreetLayout,
} from '../../src/renderer';
import {
  ALL_CITY_LANDMARK_CATEGORIES,
  ALL_CITY_MORPHOLOGIES,
  ALL_CITY_PROSPERITY_TIERS,
  ALL_CITY_SCALE_TIERS,
  ALL_CITY_STACK_MODES,
  ALL_CITY_WALL_RING_COUNTS,
  ALL_CITY_WATER_FEATURE_MODES,
  validateDocument,
  type BoundaryAnchor,
  type CityBlueprintSpec,
  type StreetLayoutScene,
  type Vec2,
  type ViewportTransform,
} from '../../src/schema';
import { getThemeTokens } from '../../src/themes';

/* -------------------------------------------------------------------------- */
/* Helpers: Geometry Overlap Checks & Recording Mock Canvas 2D Context        */
/* -------------------------------------------------------------------------- */

const ROYAL_CAPITAL_PROMPT =
  '王都分三层：底层有冒险者公会、老酒馆街和三家旅店；中层有白银商业大道和炼金术师公会；顶层有星辉王宫和皇家花园；地下有暗渠与黑市';

function dist2D(a: Vec2, b: Vec2): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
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

function polygonsOverlap(ringA: readonly Vec2[], ringB: readonly Vec2[]): boolean {
  const a = stripClosingDuplicate(ringA);
  const b = stripClosingDuplicate(ringB);
  if (a.length < 3 || b.length < 3) return false;

  // 1. Edge-edge proper intersection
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

  // 2. Any vertex of A strictly inside B or vice versa
  for (const pt of a) {
    if (pointInPolygon(pt, ringB)) return true;
  }
  for (const pt of b) {
    if (pointInPolygon(pt, ringA)) return true;
  }

  // 3. Centroid containment check
  const centroidA: Vec2 = [
    a.reduce((sum, p) => sum + p[0], 0) / a.length,
    a.reduce((sum, p) => sum + p[1], 0) / a.length,
  ];
  const centroidB: Vec2 = [
    b.reduce((sum, p) => sum + p[0], 0) / b.length,
    b.reduce((sum, p) => sum + p[1], 0) / b.length,
  ];
  return pointInPolygon(centroidA, ringB) || pointInPolygon(centroidB, ringA);
}

interface RecordedCanvasState {
  fills: number;
  strokes: number;
  fillTexts: string[];
  alphas: number[];
  dashes: number[][];
}

function createMockCanvasContext(): {
  ctx: CanvasRenderingContext2D;
  state: RecordedCanvasState;
} {
  const state: RecordedCanvasState = {
    fills: 0,
    strokes: 0,
    fillTexts: [],
    alphas: [],
    dashes: [],
  };

  let currentAlpha = 1;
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
    fill: vi.fn(() => {
      state.fills += 1;
    }),
    stroke: vi.fn(() => {
      state.strokes += 1;
    }),
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    clearRect: vi.fn(),
    setLineDash: vi.fn((dash: number[]) => {
      state.dashes.push([...dash]);
    }),
    getLineDash: vi.fn(() => []),
    createRadialGradient: vi.fn(() => fakeGrad),
    createLinearGradient: vi.fn(() => fakeGrad),
    createPattern: vi.fn(() => null),
    drawImage: vi.fn(),
    measureText: vi.fn((text: string) => ({ width: text.length * 8 })),
    fillText: vi.fn((text: string) => {
      state.fillTexts.push(text);
    }),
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
    get globalAlpha(): number {
      return currentAlpha;
    },
    set globalAlpha(v: number) {
      currentAlpha = v;
      state.alphas.push(v);
    },
  };

  return {
    ctx: raw as unknown as CanvasRenderingContext2D,
    state,
  };
}

function makeStandardAnchors(width = 1600, height = 1000): BoundaryAnchor[] {
  const cx = width * 0.5;
  const cy = height * 0.5;
  return [
    {
      id: 'ba_p6_north',
      edge: 'north',
      edgeOffset: 0.48,
      position: [width * 0.48, 0],
      angleRad: Math.atan2(0 - cy, width * 0.48 - cx),
      kind: 'road',
      label: '↑ 北门大道 · 往霜狼堡',
      targetName: '霜狼堡',
    },
    {
      id: 'ba_p6_east',
      edge: 'east',
      edgeOffset: 0.5,
      position: [width, height * 0.5],
      angleRad: 0,
      kind: 'road',
      label: '→ 东门大道 · 往银月城',
      targetName: '银月城',
    },
    {
      id: 'ba_p6_south',
      edge: 'south',
      edgeOffset: 0.52,
      position: [width * 0.52, height],
      angleRad: Math.atan2(height - cy, width * 0.52 - cx),
      kind: 'railway',
      label: '↓ 南线铁道 · 往翡翠港',
      targetName: '翡翠港',
    },
    {
      id: 'ba_p6_west',
      edge: 'west',
      edgeOffset: 0.46,
      position: [0, height * 0.46],
      angleRad: Math.atan2(height * 0.46 - cy, 0 - cx),
      kind: 'road',
      label: '← 西门大道 · 往青溪镇',
      targetName: '青溪镇',
    },
  ];
}

/* -------------------------------------------------------------------------- */
/* 1. Zero-Cost Local City Blueprint Parser, Presets & Defensive Normalizer   */
/* -------------------------------------------------------------------------- */

describe('Phase 6 ①: cityBlueprintParser (zero-cost local parsing, presets & normalization)', () => {
  it('parses a 3-surface + B1 Chinese royal capital prompt with tiered_citadel, expanded inns, and exact tier assignment', () => {
    const bp = parseCityBlueprintPrompt(ROYAL_CAPITAL_PROMPT);

    expect(bp.stackMode).toBe('tiered_citadel');
    expect(bp.settlementKind).toBe('capital');

    // 3 surface tiers (1F/2F/3F) + 1 underground tier (B1)
    const surfaceTiers = bp.tiers.filter((t) => t.zIndex >= 0).sort((a, b) => a.zIndex - b.zIndex);
    const undergroundTiers = bp.tiers.filter((t) => t.zIndex < 0);
    expect(surfaceTiers).toHaveLength(3);
    expect(undergroundTiers).toHaveLength(1);
    expect(surfaceTiers.map((t) => t.shortCode)).toEqual(['1F', '2F', '3F']);
    expect(undergroundTiers[0].shortCode).toBe('B1');
    expect(undergroundTiers[0].role).toBe('underworld');

    const tier1F = surfaceTiers[0].id;
    const tier2F = surfaceTiers[1].id;
    const tier3F = surfaceTiers[2].id;
    const tierB1 = undergroundTiers[0].id;

    // Bottom tier (1F): 冒险者公会 + 老酒馆街 + 3 distinct inns ("三家旅店")
    const advGuild = bp.landmarks.find((l) => l.name === '冒险者公会');
    expect(advGuild).toBeDefined();
    expect(advGuild!.category).toBe('adventurer_guild');
    expect(advGuild!.tierId).toBe(tier1F);

    const inns = bp.landmarks.filter((l) => l.category === 'inn');
    expect(inns).toHaveLength(3);
    expect(inns.every((inn) => inn.tierId === tier1F)).toBe(true);
    expect(new Set(inns.map((inn) => inn.name)).size).toBe(3);

    const oldTavernStreet = bp.namedStreets.find((s) => s.name === '老酒馆街');
    expect(oldTavernStreet).toBeDefined();
    expect(oldTavernStreet!.tierId).toBe(tier1F);

    // Middle tier (2F): 白银商业大道 + 炼金术师公会
    const silverAve = bp.namedStreets.find((s) => s.name === '白银商业大道');
    expect(silverAve).toBeDefined();
    expect(silverAve!.tierId).toBe(tier2F);

    const alchemyGuild = bp.landmarks.find((l) => l.name === '炼金术师公会');
    expect(alchemyGuild).toBeDefined();
    expect(alchemyGuild!.category).toBe('alchemy_guild');
    expect(alchemyGuild!.tierId).toBe(tier2F);

    // Top tier (3F): 星辉王宫 + 皇家花园
    const palace = bp.landmarks.find((l) => l.name === '星辉王宫');
    expect(palace).toBeDefined();
    expect(palace!.category).toBe('palace');
    expect(palace!.tierId).toBe(tier3F);

    const royalGarden = bp.landmarks.find((l) => l.name === '皇家花园');
    expect(royalGarden).toBeDefined();
    expect(royalGarden!.tierId).toBe(tier3F);

    // Underground tier (B1): 黑市
    const blackMarket = bp.landmarks.find(
      (l) => l.category === 'black_market' && l.name.includes('黑市'),
    );
    expect(blackMarket).toBeDefined();
    expect(blackMarket!.tierId).toBe(tierB1);
  });

  it('validates all 5 CITY_BLUEPRINT_PRESETS, 16 category metadata entries, and defensive normalizeCityBlueprintSpec sanitization', () => {
    // 16 RPG landmark categories all have complete metadata
    expect(ALL_CITY_LANDMARK_CATEGORIES).toHaveLength(16);
    for (const cat of ALL_CITY_LANDMARK_CATEGORIES) {
      const meta = CITY_LANDMARK_CATEGORY_META[cat];
      expect(meta).toBeDefined();
      expect(meta.labelZh.length).toBeGreaterThan(0);
      expect(meta.badgeText.length).toBeGreaterThan(0);
      expect(meta.defaultSummary.length).toBeGreaterThan(0);
    }

    // All 5 ready-to-play Phase 7 presets are contract-valid
    expect(CITY_BLUEPRINT_PRESETS).toHaveLength(5);
    expect(CITY_BLUEPRINT_PRESETS.map((p) => p.id)).toEqual([
      'triple-ring-imperial-metropolis',
      'eastern-imperial-grid-capital',
      'fantasy-three-tier-capital',
      'crescent-harbor-trade-port',
      'river-island-canal-venice',
    ]);

    const validStackSet = new Set<string>(ALL_CITY_STACK_MODES);
    const validCatSet = new Set<string>(ALL_CITY_LANDMARK_CATEGORIES);
    const validMorphologySet = new Set<string>(ALL_CITY_MORPHOLOGIES);
    const validWallRingsSet = new Set<number>(ALL_CITY_WALL_RING_COUNTS);
    const validWaterModeSet = new Set<string>(ALL_CITY_WATER_FEATURE_MODES);
    const validScaleSet = new Set<string>(ALL_CITY_SCALE_TIERS);
    const validProsperitySet = new Set<string>(ALL_CITY_PROSPERITY_TIERS);

    for (const preset of CITY_BLUEPRINT_PRESETS) {
      const bp = preset.blueprint;
      expect(validStackSet.has(bp.stackMode)).toBe(true);
      expect(bp.morphology !== undefined && validMorphologySet.has(bp.morphology)).toBe(true);
      expect(bp.wallRings !== undefined && validWallRingsSet.has(bp.wallRings)).toBe(true);
      expect(bp.waterFeatureMode !== undefined && validWaterModeSet.has(bp.waterFeatureMode)).toBe(
        true,
      );
      expect(bp.cityScale !== undefined && validScaleSet.has(bp.cityScale)).toBe(true);
      expect(bp.prosperity !== undefined && validProsperitySet.has(bp.prosperity)).toBe(true);
      expect(bp.tiers.length).toBeGreaterThanOrEqual(1);
      expect(bp.landmarks.length).toBeGreaterThanOrEqual(4);
      expect(bp.namedStreets.length).toBeGreaterThanOrEqual(2);

      const tierIds = new Set(bp.tiers.map((t) => t.id));
      expect(tierIds.size).toBe(bp.tiers.length);
      expect(new Set(bp.tiers.map((t) => t.zIndex)).size).toBe(bp.tiers.length);

      for (const lm of bp.landmarks) {
        expect(tierIds.has(lm.tierId)).toBe(true);
        expect(validCatSet.has(lm.category)).toBe(true);
        expect(lm.name.trim().length).toBeGreaterThan(0);
      }
      for (const st of bp.namedStreets) {
        expect(tierIds.has(st.tierId)).toBe(true);
        expect(st.name.trim().length).toBeGreaterThan(0);
      }

      // Normalizing each preset is lossless in structural counts & Phase 7 metadata
      const roundTripped = normalizeCityBlueprintSpec(bp);
      expect(roundTripped.stackMode).toBe(bp.stackMode);
      expect(roundTripped.morphology).toBe(bp.morphology);
      expect(roundTripped.wallRings).toBe(bp.wallRings);
      expect(roundTripped.waterFeatureMode).toBe(bp.waterFeatureMode);
      expect(roundTripped.cityScale).toBe(bp.cityScale);
      expect(roundTripped.prosperity).toBe(bp.prosperity);
      expect(roundTripped.tiers).toHaveLength(bp.tiers.length);
      expect(roundTripped.landmarks).toHaveLength(bp.landmarks.length);
      expect(roundTripped.namedStreets).toHaveLength(bp.namedStreets.length);
    }

    // Malformed & prototype-pollution input sanitization
    const hostilePayload = JSON.parse(
      JSON.stringify({
        __proto__: { pollutedKey: 'pwned' },
        constructor: { prototype: { pollutedCtor: 'pwned' } },
        title: '   畸形测试城   ',
        stackMode: 'nonexistent_mode',
        tiers: [
          { id: 'floor-1f', zIndex: 0, label: '底层', shortCode: '1F', radiusRatio: 99 },
          { id: 'floor-1f', zIndex: 0, label: '重复层', shortCode: '2F', radiusRatio: -5 },
          'not-an-object',
        ],
        landmarks: [
          {
            __proto__: { evilNested: true },
            id: 'dup_lm',
            name: '未知祭坛',
            category: 'dragon_lair_invalid',
            tierId: 'missing-tier-99',
            size: 'gigantic_invalid',
          },
          {
            id: 'dup_lm',
            name: '有效工坊',
            category: 'smith',
            tierId: '1F',
          },
          { id: 'empty_name', name: '   ', category: 'inn', tierId: 'floor-1f' },
        ],
        namedStreets: [
          { id: 'st_1', name: '星光大道', tierId: 'ghost-tier', kind: 'invalid_kind' },
          { id: 'st_1', name: '星光大道', tierId: 'floor-1f', kind: 'arterial' },
          { id: 'st_2', name: '   ', tierId: 'floor-1f' },
        ],
      }),
    );

    const cleaned = normalizeCityBlueprintSpec(hostilePayload);
    expect(({} as Record<string, unknown>).pollutedKey).toBeUndefined();
    expect(({} as Record<string, unknown>).pollutedCtor).toBeUndefined();
    expect(({} as Record<string, unknown>).evilNested).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(cleaned, '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(cleaned, 'constructor')).toBe(false);

    expect(cleaned.title).toBe('畸形测试城');
    expect(cleaned.stackMode).toBe('tiered_citadel');
    expect(cleaned.tiers).toHaveLength(2);
    expect(new Set(cleaned.tiers.map((t) => t.id)).size).toBe(2);
    expect(new Set(cleaned.tiers.map((t) => t.zIndex)).size).toBe(2);
    for (const t of cleaned.tiers) {
      expect(t.radiusRatio).toBeGreaterThanOrEqual(0.3);
      expect(t.radiusRatio).toBeLessThanOrEqual(1.0);
    }

    const cleanedTierIds = new Set(cleaned.tiers.map((t) => t.id));
    expect(cleaned.landmarks).toHaveLength(2);
    expect(new Set(cleaned.landmarks.map((l) => l.id)).size).toBe(2);
    expect(cleaned.landmarks[0].category).toBe('custom');
    expect(cleanedTierIds.has(cleaned.landmarks[0].tierId)).toBe(true);
    expect(cleaned.landmarks[1].tierId).toBe('floor-1f');

    expect(cleaned.namedStreets).toHaveLength(1);
    expect(cleanedTierIds.has(cleaned.namedStreets[0].tierId)).toBe(true);
    expect(cleaned.namedStreets[0].kind).toBe('arterial');

    // Primitive / null fallback never throws
    const fallbackSpec = normalizeCityBlueprintSpec(null, {
      title: '兜底城',
      settlementKind: 'town',
    });
    expect(fallbackSpec.title).toBe('兜底城');
    expect(fallbackSpec.tiers.length).toBeGreaterThanOrEqual(1);
  });
});

/* -------------------------------------------------------------------------- */
/* 2. Multi-Tier Vertical City Generator, Alignment, Determinism & Drill-Down */
/* -------------------------------------------------------------------------- */

describe('Phase 6 ②: settlementStreetGenerator (3-tier tiered_citadel, stacked_decks, zLayers & manor drill-down)', () => {
  it('generates narrowing 3-tier + B1 citadel with isolated layers, aligned verticalLinks, non-overlapping landmarks, bound streets, determinism, and geographyRevision bumps', () => {
    clearEngineCaches();
    const parsedBlueprint = parseCityBlueprintPrompt(ROYAL_CAPITAL_PROMPT);
    const anchors = makeStandardAnchors(1600, 1000);

    const docA = generateSettlementStreetMap({
      seed: 'phase6-royal-citadel-seed-01',
      title: '星辉王都',
      settlementKind: 'capital',
      scaleKind: 'settlement',
      boundaryAnchors: anchors,
      childBounds: { width: 1600, height: 1000 },
      cityBlueprint: parsedBlueprint,
    });
    const docB = generateSettlementStreetMap({
      seed: 'phase6-royal-citadel-seed-01',
      title: '星辉王都',
      settlementKind: 'capital',
      scaleKind: 'settlement',
      boundaryAnchors: anchors,
      childBounds: { width: 1600, height: 1000 },
      cityBlueprint: parsedBlueprint,
    });

    // Strict schema validity & required extension keys
    expect(validateDocument(docA).ok).toBe(true);
    expect(docA.extensionsUsed).toContain(STREET_LAYOUT_EXTENSION_KEY);
    expect(docA.extensionsUsed).toContain(STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY);
    expect(docA.extensionsUsed).toContain(CITY_BLUEPRINT_EXTENSION_KEY);

    // 100% deterministic reproduction with identical seed
    expect(docA.extensions[STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY]).toEqual(
      docB.extensions[STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY],
    );
    expect(docA.zLayers).toEqual(docB.zLayers);
    expect(docA.verticalPortals).toEqual(docB.verticalPortals);
    expect(docA.layers).toEqual(docB.layers);

    const rawLayoutsByLayer = docA.extensions[
      STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY
    ] as unknown as Record<string, unknown>;
    const layoutsByLayer: Record<string, StreetLayoutScene> = {};
    for (const layerId of Object.keys(rawLayoutsByLayer)) {
      const resolved = resolveStreetLayoutForLayer(docA, layerId);
      if (resolved) layoutsByLayer[layerId] = resolved;
    }

    const tiersAsc = [...parsedBlueprint.tiers].sort((a, b) => a.zIndex - b.zIndex);
    const tierB1 = tiersAsc.find((t) => t.zIndex < 0)!;
    const tier1F = tiersAsc.find((t) => t.zIndex === 0)!;
    const tier2F = tiersAsc.find((t) => t.zIndex === 1)!;
    const tier3F = tiersAsc.find((t) => t.zIndex === 2)!;

    // 1) Stepped terrace narrowing: area(3F) < area(2F) < area(1F)
    const ring1F = layoutsByLayer[tier1F.id]?.tierMeta?.terraceOuterRing;
    const ring2F = layoutsByLayer[tier2F.id]?.tierMeta?.terraceOuterRing;
    const ring3F = layoutsByLayer[tier3F.id]?.tierMeta?.terraceOuterRing;
    expect(ring1F && ring1F.length >= 4).toBe(true);
    expect(ring2F && ring2F.length >= 4).toBe(true);
    expect(ring3F && ring3F.length >= 4).toBe(true);

    const area1F = polygonArea(ring1F!);
    const area2F = polygonArea(ring2F!);
    const area3F = polygonArea(ring3F!);
    expect(area3F).toBeGreaterThan(1000);
    expect(area3F).toBeLessThan(area2F);
    expect(area2F).toBeLessThan(area1F);

    // Upper tiers expose lowerTierShadowRing; underworld B1 has no city wall
    expect(layoutsByLayer[tier2F.id].tierMeta?.lowerTierShadowRing?.length).toBeGreaterThanOrEqual(4);
    expect(layoutsByLayer[tier3F.id].tierMeta?.lowerTierShadowRing?.length).toBeGreaterThanOrEqual(4);
    expect(layoutsByLayer[tierB1.id].wall).toBeUndefined();

    // 2) Isolated wms.streetLayoutsByLayer[layerId] and doc.zLayers without cross-tier bleeding
    expect(docA.zLayers).toBeDefined();
    expect(docA.zLayers).toHaveLength(4);
    expect(docA.view.activeZLayerId).toBe(tier1F.id);

    const zLayerMap = new Map(docA.zLayers!.map((z) => [z.id, z]));
    for (const tier of tiersAsc) {
      const layout = layoutsByLayer[tier.id];
      const zLayer = zLayerMap.get(tier.id);
      expect(layout).toBeDefined();
      expect(layout.tierMeta?.layerId).toBe(tier.id);
      expect(zLayer).toBeDefined();
      const expectedKind =
        tier.zIndex < 0 ? 'subterranean' : tier.zIndex === 0 ? 'surface' : 'floor';
      expect(zLayer!.kind).toBe(expectedKind);
      expect(zLayer!.zIndex).toBe(tier.zIndex);

      const expectedLandmarks = parsedBlueprint.landmarks.filter((l) => l.tierId === tier.id);
      const renderedLandmarks = layout.landmarks ?? [];
      expect(renderedLandmarks).toHaveLength(expectedLandmarks.length);

      // Every expected landmark is placed on its exact tier and registered 1:1 as SettlementEntity
      for (const spec of expectedLandmarks) {
        const rendered = renderedLandmarks.find((r) => r.id === spec.id);
        expect(rendered, `missing landmark ${spec.name} on ${tier.id}`).toBeDefined();
        expect(rendered!.name).toBe(spec.name);
        expect(rendered!.footprint.length).toBeGreaterThanOrEqual(4);

        const entity = zLayer!.settlements?.find((s) => s.id === rendered!.entityId);
        expect(entity, `missing SettlementEntity ${rendered!.entityId} on ${tier.id}`).toBeDefined();
        expect(entity!.name).toBe(spec.name);
        expect(entity!.position).toEqual(rendered!.position);
        expect(entity!.extensions?.['wms.landmark']).toBeDefined();
      }

      // Landmarks on OTHER tiers MUST NOT bleed into this zLayer
      for (const foreignSpec of parsedBlueprint.landmarks.filter((l) => l.tierId !== tier.id)) {
        expect(
          zLayer!.settlements?.some((s) => s.name === foreignSpec.name),
          `foreign landmark ${foreignSpec.name} bled into ${tier.id}`,
        ).toBe(false);
      }

      // Pairwise ZERO overlap between landmark footprints on the same tier
      for (let i = 0; i < renderedLandmarks.length; i += 1) {
        for (let j = i + 1; j < renderedLandmarks.length; j += 1) {
          expect(
            polygonsOverlap(renderedLandmarks[i].footprint, renderedLandmarks[j].footprint),
            `landmarks ${renderedLandmarks[i].name} and ${renderedLandmarks[j].name} overlap on ${tier.id}`,
          ).toBe(false);
        }
      }
    }

    // 3) Adjacent tier pairs have 2..4 verticalLinks precisely aligned (distance <= 0.01)
    for (let i = 0; i < tiersAsc.length - 1; i += 1) {
      const lower = tiersAsc[i];
      const upper = tiersAsc[i + 1];
      const upLinks = (layoutsByLayer[lower.id].verticalLinks ?? []).filter(
        (vl) => vl.fromLayerId === lower.id && vl.toLayerId === upper.id,
      );
      const downLinks = (layoutsByLayer[upper.id].verticalLinks ?? []).filter(
        (vl) => vl.fromLayerId === upper.id && vl.toLayerId === lower.id,
      );

      expect(upLinks.length).toBeGreaterThanOrEqual(2);
      expect(upLinks.length).toBeLessThanOrEqual(4);
      expect(downLinks).toHaveLength(upLinks.length);

      for (const up of upLinks) {
        const minDist = Math.min(...downLinks.map((dn) => dist2D(up.position, dn.position)));
        expect(
          minDist,
          `vertical link ${up.id} between ${lower.id} and ${upper.id} misaligned`,
        ).toBeLessThanOrEqual(0.01);
      }
    }

    // 4) Named landmark streets bound to real StreetSegments (`isLandmarkStreet === true`)
    const oldTavernSeg = layoutsByLayer[tier1F.id].streets.find(
      (s) => s.name === '老酒馆街' && s.isLandmarkStreet === true,
    );
    expect(oldTavernSeg).toBeDefined();
    expect(oldTavernSeg!.points.length).toBeGreaterThanOrEqual(2);

    const silverAveSeg = layoutsByLayer[tier2F.id].streets.find(
      (s) => s.name === '白银商业大道' && s.isLandmarkStreet === true,
    );
    expect(silverAveSeg).toBeDefined();
    expect(silverAveSeg!.points.length).toBeGreaterThanOrEqual(2);

    // 5) Switching doc.view.activeZLayerId switches scene.streetLayout & increments geographyRevision
    const docSwitch = structuredClone(docA);
    docSwitch.view.activeZLayerId = tier1F.id;
    const scene1F = buildRenderScene(docSwitch);
    expect(scene1F.streetLayout?.tierMeta?.layerId).toBe(tier1F.id);
    expect(scene1F.streetLayoutsByLayer?.[tier2F.id]).toBeDefined();

    docSwitch.view.activeZLayerId = tier2F.id;
    const scene2F = buildRenderScene(docSwitch);
    expect(scene2F.streetLayout?.tierMeta?.layerId).toBe(tier2F.id);
    expect(scene2F.geographyRevision!).toBeGreaterThan(scene1F.geographyRevision!);

    docSwitch.view.activeZLayerId = tier3F.id;
    const scene3F = buildRenderScene(docSwitch);
    expect(scene3F.streetLayout?.tierMeta?.layerId).toBe(tier3F.id);
    expect(scene3F.geographyRevision!).toBeGreaterThan(scene2F.geographyRevision!);

    docSwitch.view.activeZLayerId = tierB1.id;
    const sceneB1 = buildRenderScene(docSwitch);
    expect(sceneB1.streetLayout?.tierMeta?.layerId).toBe(tierB1.id);
    expect(sceneB1.geographyRevision!).toBeGreaterThan(scene3F.geographyRevision!);
  });

  it('generates equal-width stacked_decks city and drills down from a 2F landmark (炼金术师公会) to manor scale with WorldLoom 0 breakage', () => {
    // Part A: Inline 2-deck stacked_decks blueprint
    const steamBlueprint: CityBlueprintSpec = {
      title: '双穹齿轮城',
      settlementKind: 'city',
      stackMode: 'stacked_decks',
      tiers: [
        {
          id: 'floor-1f',
          zIndex: 0,
          label: '1F 下城工坊甲板',
          shortCode: '1F',
          role: 'deck',
          radiusRatio: 0.96,
        },
        {
          id: 'floor-2f',
          zIndex: 1,
          label: '2F 上城议会甲板',
          shortCode: '2F',
          role: 'deck',
          radiusRatio: 0.96,
        },
      ],
      landmarks: [
        {
          id: 'lm_sd_smith',
          name: '齿轮工坊',
          category: 'smith',
          tierId: 'floor-1f',
          size: 'large',
          districtHint: 'workshop',
        },
        {
          id: 'lm_sd_black',
          name: '暗巷黑市',
          category: 'black_market',
          tierId: 'floor-1f',
          size: 'medium',
          districtHint: 'underworld',
        },
        {
          id: 'lm_sd_council',
          name: '大议会厅',
          category: 'palace',
          tierId: 'floor-2f',
          size: 'monumental',
          districtHint: 'core',
        },
        {
          id: 'lm_sd_station',
          name: '中央飞艇空港',
          category: 'station',
          tierId: 'floor-2f',
          size: 'large',
          districtHint: 'gate',
        },
      ],
      namedStreets: [
        {
          id: 'nst_sd_1f',
          name: '蒸汽管道长街',
          tierId: 'floor-1f',
          kind: 'arterial',
        },
        {
          id: 'nst_sd_2f',
          name: '天穹大道',
          tierId: 'floor-2f',
          kind: 'arterial',
        },
      ],
    };

    const steamDoc = generateSettlementStreetMap({
      seed: 'phase6-steam-decks-seed-01',
      title: steamBlueprint.title ?? '双穹齿轮城',
      settlementKind: 'city',
      scaleKind: 'settlement',
      boundaryAnchors: makeStandardAnchors(),
      cityBlueprint: steamBlueprint,
    });

    expect(validateDocument(steamDoc).ok).toBe(true);
    const rawSteamLayouts = steamDoc.extensions[
      STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY
    ] as unknown as Record<string, unknown>;
    const steamLayouts: Record<string, StreetLayoutScene> = {};
    for (const layerId of Object.keys(rawSteamLayouts)) {
      const resolved = resolveStreetLayoutForLayer(steamDoc, layerId);
      if (resolved) steamLayouts[layerId] = resolved;
    }
    const deck1Area = polygonArea(steamLayouts['floor-1f'].tierMeta!.terraceOuterRing!);
    const deck2Area = polygonArea(steamLayouts['floor-2f'].tierMeta!.terraceOuterRing!);
    // Equal-width decks: area ratio stays close to 1.0 (contrast with terraced narrowing)
    expect(deck2Area / deck1Area).toBeGreaterThan(0.85);
    expect(deck2Area / deck1Area).toBeLessThanOrEqual(1.05);

    const deck1Links = steamLayouts['floor-1f'].verticalLinks ?? [];
    const deck2Links = steamLayouts['floor-2f'].verticalLinks ?? [];
    expect(deck1Links.length).toBeGreaterThanOrEqual(2);
    expect(deck1Links.length).toBeLessThanOrEqual(4);
    for (const link of deck1Links) {
      const minD = Math.min(...deck2Links.map((d) => dist2D(link.position, d.position)));
      expect(minD).toBeLessThanOrEqual(0.01);
    }
    expect(
      steamLayouts['floor-2f'].streets.some(
        (s) => s.name === '天穹大道' && s.isLandmarkStreet === true,
      ),
    ).toBe(true);
    expect(
      steamLayouts['floor-1f'].streets.some(
        (s) => s.name === '蒸汽管道长街' && s.isLandmarkStreet === true,
      ),
    ).toBe(true);

    // Part B: Cross-zLayers drill-down from 2F landmark "炼金术师公会" -> manor interior scale
    const capitalBlueprint = parseCityBlueprintPrompt(ROYAL_CAPITAL_PROMPT);
    const cityDoc = generateSettlementStreetMap({
      seed: 'phase6-drilldown-capital-01',
      title: '星辉王都',
      settlementKind: 'capital',
      scaleKind: 'settlement',
      boundaryAnchors: makeStandardAnchors(),
      cityBlueprint: capitalBlueprint,
    });
    // Keep activeZLayerId on 1F while drilling into a 2F landmark to prove cross-zLayers lookup!
    expect(cityDoc.view.activeZLayerId).toBe('floor-1f');

    const z2F = cityDoc.zLayers!.find((z) => z.zIndex === 1)!;
    const alchemyEntity = z2F.settlements!.find((s) => s.name === '炼金术师公会')!;
    expect(alchemyEntity).toBeDefined();

    // Add a synthetic 2F route out of 炼金术师公会 toward east to verify cross-zLayers position resolution
    const eastTarget: Vec2 = [alchemyEntity.position[0] + 180, alchemyEntity.position[1]];
    z2F.routes = [
      ...(z2F.routes ?? []),
      {
        id: 'rt_2f_alchemy_east',
        name: '炼金工坊东径',
        kind: 'road',
        status: 'active',
        fromId: alchemyEntity.id,
        waypoints: [
          [alchemyEntity.position[0], alchemyEntity.position[1]],
          eastTarget,
        ],
        source: 'generated',
      },
    ];

    const cityScene = buildRenderScene(cityDoc);
    const manifest = createAtlasManifest(cityDoc, {
      rootNodeId: 'city_root',
      worldKey: 'main::city_root',
      generatorId: SETTLEMENT_STREET_GENERATOR_ID,
    });

    const drillResult = materializeChildNode(manifest, cityDoc, cityScene, {
      parentNodeId: 'city_root',
      anchorRef: {
        entityId: alchemyEntity.id,
        layer: 'settlements',
        // Intentionally pass stale [0, 0] to prove cross-zLayers resolution reads true 2F position & name!
        position: [0, 0],
      },
    });

    expect(drillResult.node.title).toBe('炼金术师公会');
    expect(drillResult.node.scaleKind).toBe('manor');
    expect(drillResult.document.scaleKind).toBe('manor');
    expect(drillResult.document.meta.title).toBe('炼金术师公会');
    expect(drillResult.boundaryAnchors.some((ba) => ba.edge === 'east')).toBe(true);
    expect(validateDocument(drillResult.document).ok).toBe(true);

    // WorldLoom bridge conversion & strict validation (0 breakage on both parent city & drilled manor)
    const cityBaseMap = mapDocumentToBaseMap(cityDoc, cityScene, {
      worldKey: 'main::city_root',
    });
    expect(validateBaseMapDocument(cityBaseMap).ok).toBe(true);

    const manorScene = buildRenderScene(drillResult.document);
    const manorBaseMap = mapDocumentToBaseMap(drillResult.document, manorScene, {
      worldKey: drillResult.node.worldKey,
    });
    expect(validateBaseMapDocument(manorBaseMap).ok).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* 3. SVG Export Verification (1F/2F/3F) & Onion-Skin Canvas 2D Rendering     */
/* -------------------------------------------------------------------------- */

describe('Phase 6 ③: Multi-tier SVG export, upright street labels, north anchor clearance & 2F onion-skin rendering', () => {
  it('exports 1F/2F/3F vector SVG with composite landmarks, upright rotated street labels, vertical link symbols, and safe north signpost top padding', () => {
    const bp = parseCityBlueprintPrompt(ROYAL_CAPITAL_PROMPT);
    const doc = generateSettlementStreetMap({
      seed: 'phase6-svg-render-seed-01',
      title: '星辉王都',
      settlementKind: 'capital',
      scaleKind: 'settlement',
      boundaryAnchors: makeStandardAnchors(1600, 1000),
      childBounds: { width: 1600, height: 1000 },
      cityBlueprint: bp,
    });
    const theme = getThemeTokens('parchment-fantasy');

    const tiersToVerify: Array<{
      layerId: string;
      expectedLandmark: string;
      expectedStreet?: string;
    }> = [
      { layerId: 'floor-1f', expectedLandmark: '冒险者公会', expectedStreet: '老酒馆街' },
      { layerId: 'floor-2f', expectedLandmark: '炼金术师公会', expectedStreet: '白银商业大道' },
      { layerId: 'floor-3f', expectedLandmark: '星辉王宫' },
    ];

    for (const check of tiersToVerify) {
      doc.view.activeZLayerId = check.layerId;
      const scene = buildRenderScene(doc);
      const svg = exportToSvg(scene, doc, theme);

      // Well-formed pure vector SVG (zero <image>, zero <script>)
      expect(svg.startsWith('<?xml')).toBe(true);
      expect(svg).toContain('<g id="layer-street-layout"');
      expect(svg).not.toContain('<image');
      expect(svg).not.toContain('<script');

      // Composite landmark silhouettes (<polygon data-landmark-part="footprint") & title
      expect(svg).toContain('<g id="street-landmarks">');
      expect(svg).toContain('data-landmark-part="footprint"');
      expect(svg).toContain(check.expectedLandmark);

      // Vertical connectivity vector symbols (stairway / ramp / elevator / portal)
      expect(svg).toContain('<g id="street-vertical-links">');
      expect(svg).toMatch(/data-vlink-kind="(?:stairway|elevator|ramp|portal)"/);

      // Upright rotated landmark street <text> (angle strictly within (-90, 90])
      if (check.expectedStreet) {
        const streetTextRx = new RegExp(
          `<text[^>]*data-landmark-street="true"[^>]*transform="translate\\([^)]+\\)\\s*rotate\\((-?\\d+(?:\\.\\d+)?)\\)"[^>]*>${check.expectedStreet}</text>`,
        );
        const match = streetTextRx.exec(svg);
        expect(
          match,
          `expected upright rotated street label "${check.expectedStreet}" on ${check.layerId}`,
        ).not.toBeNull();
        const angleDeg = Number(match![1]);
        expect(Number.isFinite(angleDeg)).toBe(true);
        expect(angleDeg).toBeGreaterThan(-90.001);
        expect(angleDeg).toBeLessThanOrEqual(90.001);
      }

      // Upper stepped tiers render terrace cliff plinth + lower tier shadow ring
      if (check.layerId === 'floor-2f' || check.layerId === 'floor-3f') {
        expect(svg).toContain('<g id="street-terrace"');
        expect(svg).toContain('id="street-lower-tier-shadow"');
      }

      // North external boundary anchor signpost leaves safe top clearance below floating top bar
      const northAnchorTextRx =
        /<text id="label-anchor-ba_p6_north"[^>]*\sy="(\d+(?:\.\d+)?)"[^>]*>/;
      const anchorMatch = northAnchorTextRx.exec(svg);
      expect(anchorMatch, `missing north boundary anchor text on ${check.layerId}`).not.toBeNull();
      const northLabelY = Number(anchorMatch![1]);
      expect(northLabelY).toBeGreaterThanOrEqual(80);
    }

    // Underground B1 SVG renders underworld cavern styling with zero outer wall
    doc.view.activeZLayerId = 'floor-b1';
    const sceneB1 = buildRenderScene(doc);
    const svgB1 = exportToSvg(sceneB1, doc, theme);
    expect(svgB1).toContain('<g id="street-underworld"');
    expect(svgB1).not.toContain('<g id="street-wall">');
    expect(svgB1).toContain('黑市');
  });

  it('renders 2F via renderSceneToContext with onionSkin enabled (opacity: 0.3) cleanly without throwing', () => {
    const bp = parseCityBlueprintPrompt(ROYAL_CAPITAL_PROMPT);
    const doc = generateSettlementStreetMap({
      seed: 'phase6-onion-skin-seed-01',
      title: '星辉王都',
      settlementKind: 'capital',
      scaleKind: 'settlement',
      boundaryAnchors: makeStandardAnchors(1600, 1000),
      cityBlueprint: bp,
    });

    doc.view.activeZLayerId = 'floor-2f';
    const scene2F = buildRenderScene(doc);
    const zLayer2F = doc.zLayers!.find((z) => z.id === 'floor-2f')!;
    const zLayer1F = doc.zLayers!.find((z) => z.id === 'floor-1f')!;

    // Verify onion-skin layout resolver automatically picks adjacent lower tier (1F) for 2F
    const resolvedLower = resolveOnionSkinStreetLayout(
      scene2F,
      { enabled: true, opacity: 0.3 },
      'floor-2f',
    );
    expect(resolvedLower).toBeDefined();
    expect(resolvedLower!.tierMeta?.layerId).toBe('floor-1f');

    const viewport: ViewportTransform = {
      tx: 0,
      ty: 0,
      scale: 0.75,
      viewportWidth: 1200,
      viewportHeight: 750,
    };

    for (const themeId of ['parchment-fantasy', 'dark-tactical'] as const) {
      const theme = getThemeTokens(themeId);
      const { ctx, state } = createMockCanvasContext();

      expect(() =>
        renderSceneToContext(ctx, scene2F, theme, {
          viewport,
          activeZLayerKind: 'floor',
          activeZLayer: zLayer2F,
          onionSkin: {
            enabled: true,
            opacity: 0.3,
            targetZLayerId: 'floor-1f',
            referenceLayer: zLayer1F,
          },
          verticalPortals: doc.verticalPortals,
          renderInteractiveOnCanvas: true,
        }),
      ).not.toThrow();

      expect(state.fills).toBeGreaterThan(0);
      expect(state.strokes).toBeGreaterThan(0);
      expect(state.alphas.some((a) => Math.abs(a - 0.3) < 1e-6)).toBe(true);
      expect(state.fillTexts).toContain('炼金术师公会');
      expect(state.fillTexts).toContain('白银商业大道');

      // Interactive overlay model projects 2F landmark as transparent hotspot without duplicate label
      const overlay = buildInteractiveOverlayModel(scene2F, theme, undefined, viewport, {
        activeZLayerKind: 'floor',
        activeZLayer: zLayer2F,
      });
      const alchemyHotspot = overlay.settlements.find((s) => s.name === '炼金术师公会');
      expect(alchemyHotspot).toBeDefined();
      expect(alchemyHotspot!.isStreetLandmark).toBe(true);
      expect(overlay.labels.some((l) => l.text === '炼金术师公会')).toBe(false);
    }
  });
});
