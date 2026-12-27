/**
 * World Map Studio — Wave 7 River Metropolis Morphology QA Guards
 * (`tests/engine/wave7-morph-river.test.ts`)
 *
 * Verifies the composed `RIVER_METROPOLIS_MODULE`:
 *   1. Macro riverside & trunk avenues marked `treeAllee: true` while preserving bridges/piers
 *   2. Ceremonial riverside `bosquets` green axis (`intentionalMacroVoid === true`, 0 buildings)
 *      and `lightwell` / `kitchen_garden` semantics on urban courtyards
 *   3. `synthesizeFineUrbanBuildings` yields compound non-rectangular footprints (L/U/T/chamfer),
 *      diverse `roofStyle` and `toneShift`, and zero overlaps on bridges or river water
 *   4. SVG rendering emits `data-void-semantic="bosquets"` and 2.5D roof dark faces without errors
 */

import { describe, expect, it } from 'vitest';
import { createPrng } from '../../src/engine/prng';
import {
  MORPHOLOGY_BREATHING_PROFILES,
  resolveCityConfig,
} from '../../src/generators/city/cityConfigAndPalettes';
import { RIVER_METROPOLIS_MODULE } from '../../src/generators/city/morphologies/river';
import type { MorphologyHookContext } from '../../src/generators/city/morphologies/types';
import {
  generateSettlementStreetMap,
  synthesizeFineUrbanBuildings,
} from '../../src/generators/organicCityEngine';
import { buildStreetLayoutSvg } from '../../src/renderer/drawStreetLayoutSvg';
import { getThemeTokens } from '../../src/themes';
import type {
  BoundaryAnchor,
  CityBlueprintSpec,
  StreetBridgeSpec,
  StreetLayoutScene,
  Vec2,
} from '../../src/schema';

const TEST_TIMEOUT = 30_000;
const SCENE_WIDTH = 1600;
const SCENE_HEIGHT = 1000;

function openRing(poly: readonly Vec2[]): Vec2[] {
  if (poly.length < 2) return poly.slice();
  const f = poly[0];
  const l = poly[poly.length - 1];
  return Math.hypot(f[0] - l[0], f[1] - l[1]) < 1e-6 ? poly.slice(0, -1) : poly.slice();
}

function pointInPoly(pt: Vec2, poly: readonly Vec2[]): boolean {
  const r = openRing(poly);
  if (r.length < 3) return false;
  let inside = false;
  for (let i = 0, j = r.length - 1; i < r.length; j = i, i += 1) {
    const [xi, yi] = r[i];
    const [xj, yj] = r[j];
    const hit =
      yi > pt[1] !== yj > pt[1] &&
      pt[0] < ((xj - xi) * (pt[1] - yi)) / (yj - yi || 1e-9) + xi;
    if (hit) inside = !inside;
  }
  return inside;
}

function centroid(poly: readonly Vec2[]): Vec2 {
  const r = openRing(poly);
  let x = 0;
  let y = 0;
  for (const p of r) {
    x += p[0];
    y += p[1];
  }
  const n = Math.max(1, r.length);
  return [x / n, y / n];
}

function pointInBridgeDeck(pt: Vec2, bridge: StreetBridgeSpec, endInset = 0.5): boolean {
  const dx = pt[0] - bridge.position[0];
  const dy = pt[1] - bridge.position[1];
  const cos = Math.cos(-bridge.angle);
  const sin = Math.sin(-bridge.angle);
  const lx = dx * cos - dy * sin;
  const ly = dx * sin + dy * cos;
  const halfLen = (bridge.length ?? bridge.width * 2.2) * 0.5;
  const halfW = bridge.width * 0.5;
  return Math.abs(lx) <= Math.max(2, halfLen - endInset) && Math.abs(ly) <= halfW - 0.5;
}

function properSegsIntersect(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  const orient = (p: Vec2, q: Vec2, r: Vec2) =>
    (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  const o1 = orient(a, b, c);
  const o2 = orient(a, b, d);
  const o3 = orient(c, d, a);
  const o4 = orient(c, d, b);
  return (
    ((o1 > 1e-9 && o2 < -1e-9) || (o1 < -1e-9 && o2 > 1e-9)) &&
    ((o3 > 1e-9 && o4 < -1e-9) || (o3 < -1e-9 && o4 > 1e-9))
  );
}

function hasSelfIntersection(poly: readonly Vec2[]): boolean {
  const r = openRing(poly);
  const n = r.length;
  if (n < 4) return false;
  for (let i = 0; i < n; i += 1) {
    const a = r[i];
    const b = r[(i + 1) % n];
    for (let j = i + 2; j < n; j += 1) {
      if (i === 0 && j === n - 1) continue;
      const c = r[j];
      const d = r[(j + 1) % n];
      if (properSegsIntersect(a, b, c, d)) return true;
    }
  }
  return false;
}

function polygonsOverlap(a: readonly Vec2[], b: readonly Vec2[]): boolean {
  const ra = openRing(a);
  const rb = openRing(b);
  if (ra.length < 3 || rb.length < 3) return false;
  for (const p of ra) {
    if (pointInPoly(p, rb)) return true;
  }
  for (const p of rb) {
    if (pointInPoly(p, ra)) return true;
  }
  for (let i = 0; i < ra.length; i += 1) {
    const a1 = ra[i];
    const a2 = ra[(i + 1) % ra.length];
    for (let j = 0; j < rb.length; j += 1) {
      const b1 = rb[j];
      const b2 = rb[(j + 1) % rb.length];
      if (properSegsIntersect(a1, a2, b1, b2)) return true;
    }
  }
  return false;
}

function sampleInteriorPolyline(pts: readonly Vec2[], step = 6, minSamples = 9): Vec2[] {
  if (pts.length < 2) return [];
  const cumLen: number[] = [0];
  let total = 0;
  for (let i = 1; i < pts.length; i += 1) {
    total += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    cumLen.push(total);
  }
  if (total < 1e-3) return [];
  const count = Math.max(minSamples, Math.ceil(total / step));
  const out: Vec2[] = [];
  for (let s = 1; s < count; s += 1) {
    const target = (total * s) / count;
    let segIdx = 0;
    while (segIdx < cumLen.length - 2 && cumLen[segIdx + 1] < target) segIdx += 1;
    const segLen = Math.max(1e-9, cumLen[segIdx + 1] - cumLen[segIdx]);
    const t = Math.max(0, Math.min(1, (target - cumLen[segIdx]) / segLen));
    out.push([
      pts[segIdx][0] + (pts[segIdx + 1][0] - pts[segIdx][0]) * t,
      pts[segIdx][1] + (pts[segIdx + 1][1] - pts[segIdx][1]) * t,
    ]);
  }
  return out;
}

function minInteriorAngleDeg(poly: readonly Vec2[]): number {
  const r = openRing(poly);
  const n = r.length;
  if (n < 3) return 180;
  let minDeg = 180;
  for (let i = 0; i < n; i += 1) {
    const prev = r[(i - 1 + n) % n];
    const curr = r[i];
    const next = r[(i + 1) % n];
    const ax = prev[0] - curr[0];
    const ay = prev[1] - curr[1];
    const bx = next[0] - curr[0];
    const by = next[1] - curr[1];
    const la = Math.hypot(ax, ay);
    const lb = Math.hypot(bx, by);
    if (la < 1e-6 || lb < 1e-6) continue;
    const cos = Math.max(-1, Math.min(1, (ax * bx + ay * by) / (la * lb)));
    minDeg = Math.min(minDeg, (Math.acos(cos) * 180) / Math.PI);
  }
  return minDeg;
}

function isOpenStonePlaza(blk: StreetLayoutScene['blocks'][number]): boolean {
  return (
    blk.kind === 'plaza' &&
    !blk.hasCourtyardGarden &&
    !(blk.courtyard && blk.courtyard.length >= 3)
  );
}

function createRiverMetropolisFixture(
  onBeforeHooks?: (ctx: MorphologyHookContext) => void,
): {
  layout: StreetLayoutScene;
  ctx: MorphologyHookContext;
  waterSnapshot: string;
} {
  const blueprint: CityBlueprintSpec = {
    title: '塞纳大都',
    settlementKind: 'capital',
    stackMode: 'single',
    morphology: 'river_metropolis',
    wallRings: 2,
    waterFeatureMode: 'through_river',
    cityScale: 'grand_city',
    prosperity: 'metropolis',
    districts: [
      '皇家宫苑区',
      '左岸学院区',
      '右岸商贸区',
      '贵族林荫区',
      '滨河港务区',
    ],
    districtZones: {
      皇家宫苑区: 'royal_civic',
      左岸学院区: 'royal_civic',
      右岸商贸区: 'commercial_bustling',
      贵族林荫区: 'noble_wealthy',
      滨河港务区: 'workshop_harbor',
    },
    tiers: [
      {
        id: 'floor-1f',
        zIndex: 0,
        label: '1F 滨河主城',
        shortCode: '1F',
        role: 'outer',
        radiusRatio: 1.0,
      },
    ],
    landmarks: [
      {
        id: 'lm_riv_palace',
        name: '卢浮王宫',
        category: 'palace',
        tierId: 'floor-1f',
        size: 'monumental',
        districtHint: 'core',
        ringHint: 'palace',
      },
      {
        id: 'lm_riv_cathedral',
        name: '圣母大教堂',
        category: 'cathedral',
        tierId: 'floor-1f',
        size: 'large',
        districtHint: 'core',
        ringHint: 'inner',
      },
      {
        id: 'lm_riv_academy',
        name: '索邦学院',
        category: 'academy',
        tierId: 'floor-1f',
        size: 'large',
        ringHint: 'inner',
      },
      {
        id: 'lm_riv_market',
        name: '中央大集市',
        category: 'market',
        tierId: 'floor-1f',
        size: 'medium',
        ringHint: 'middle',
      },
      {
        id: 'lm_riv_harbor',
        name: '塞纳货栈码头',
        category: 'harbor',
        tierId: 'floor-1f',
        size: 'medium',
        ringHint: 'outer',
      },
    ],
    namedStreets: [
      { id: 'ns_riv_axis', name: '香榭大道', tierId: 'floor-1f', kind: 'arterial' },
      { id: 'ns_riv_quai', name: '塞纳滨河大道', tierId: 'floor-1f', kind: 'arterial' },
    ],
  };

  const anchors: BoundaryAnchor[] = [
    {
      id: 'a-w',
      edge: 'west',
      edgeOffset: 0.5,
      position: [0, SCENE_HEIGHT * 0.5],
      angleRad: 0,
      kind: 'river',
      label: '西河口',
    },
    {
      id: 'a-e',
      edge: 'east',
      edgeOffset: 0.5,
      position: [SCENE_WIDTH, SCENE_HEIGHT * 0.5],
      angleRad: Math.PI,
      kind: 'river',
      label: '东河口',
    },
    {
      id: 'a-n',
      edge: 'north',
      edgeOffset: 0.5,
      position: [SCENE_WIDTH * 0.5, 0],
      angleRad: Math.PI * 0.5,
      kind: 'road',
      label: '北官道',
    },
    {
      id: 'a-s',
      edge: 'south',
      edgeOffset: 0.5,
      position: [SCENE_WIDTH * 0.5, SCENE_HEIGHT],
      angleRad: -Math.PI * 0.5,
      kind: 'road',
      label: '南官道',
    },
  ];

  const doc = generateSettlementStreetMap({
    seed: 'w7-morph-river-seine',
    title: '塞纳大都',
    settlementKind: 'capital',
    scaleKind: 'settlement',
    childBounds: { width: SCENE_WIDTH, height: SCENE_HEIGHT },
    cityBlueprint: {...blueprint, urbanPattern:true},
    boundaryAnchors: anchors,
  });

  const layout = doc.extensions['wms.streetLayout'] as unknown as StreetLayoutScene;
  const metersPerUnit = layout.metersPerUnit ?? 1;
  const rng = createPrng('w7-morph-river-hooks');
  const config = resolveCityConfig('capital', blueprint, anchors, metersPerUnit, rng);
  const cx = layout.coreCenter?.[0] ?? SCENE_WIDTH * 0.5;
  const cy = layout.coreCenter?.[1] ?? SCENE_HEIGHT * 0.48;

  const waterSnapshot = JSON.stringify(
    layout.waterFeatures.map((wf) => ({
      id: wf.id,
      kind: wf.kind,
      polygon: wf.polygon,
      bridges: wf.bridges ?? [],
      piers: wf.piers ?? [],
    })),
  );

  const ctx: MorphologyHookContext = {
    config,
    subtype: config.morphologySubtype ?? 'default',
    width: SCENE_WIDTH,
    height: SCENE_HEIGHT,
    bounds: [0, 0, SCENE_WIDTH, SCENE_HEIGHT],
    center: [cx, cy],
    cx,
    cy,
    rx: SCENE_WIDTH * config.rxRatio,
    ry: SCENE_HEIGHT * config.ryRatio,
    metersPerUnit,
    rng,
    waterFeatures: layout.waterFeatures,
    streets: layout.streets,
    walls: layout.walls ?? [],
    blocks: layout.blocks,
    suburbZones: layout.suburbZones ?? [],
    landmarks: layout.landmarks ?? [],
    trees: layout.trees ?? [],
    districtLabels: layout.districtLabels ?? [],
    marketStalls: layout.marketStalls ?? [],
    junctions: layout.junctions ?? [],
    culDeSacs: layout.culDeSacs ?? [],
  };

  onBeforeHooks?.(ctx);

  RIVER_METROPOLIS_MODULE.postProcessMacro?.(ctx);
  RIVER_METROPOLIS_MODULE.postProcessBlocks?.(ctx);

  layout.trees = ctx.trees;
  layout.walls = ctx.walls;
  layout.suburbZones = ctx.suburbZones;

  return { layout, ctx, waterSnapshot };
}

describe('Wave 7 river_metropolis morphology module', () => {
  it(
    'exports expected profile and applies safe treeAllee, bosquets void, courtyard semantics, zero self-intersections, and idempotency',
    () => {
      expect(RIVER_METROPOLIS_MODULE.id).toBe('river_metropolis');
      expect(RIVER_METROPOLIS_MODULE.profile).toBe(MORPHOLOGY_BREATHING_PROFILES.river_metropolis);
      expect(typeof RIVER_METROPOLIS_MODULE.postProcessMacro).toBe('function');
      expect(typeof RIVER_METROPOLIS_MODULE.postProcessBlocks).toBe('function');

      const { layout, ctx, waterSnapshot } = createRiverMetropolisFixture();

      // Full waterFeatures snapshot (polygon + bridges + piers) must remain strictly intact.
      const postWaterSnapshot = JSON.stringify(
        layout.waterFeatures.map((wf) => ({
          id: wf.id,
          kind: wf.kind,
          polygon: wf.polygon,
          bridges: wf.bridges ?? [],
          piers: wf.piers ?? [],
        })),
      );
      expect(postWaterSnapshot).toBe(waterSnapshot);

      // Riverside & trunk avenues must carry treeAllee: true without tagging bridges/water/alleys/st-ext-*.
      const alleeStreets = layout.streets.filter((s) => s.treeAllee === true);
      expect(alleeStreets.length).toBeGreaterThanOrEqual(2);
      const allBridges = layout.waterFeatures.flatMap((wf) => wf.bridges ?? []);
      const forbiddenKinds = new Set(['alley', 'passage', 'rail', 'dirt_path']);
      for (const st of alleeStreets) {
        expect(st.id.startsWith('st-bridge-')).toBe(false);
        expect(st.id.startsWith('st-ext-')).toBe(false);
        expect(st.elevated).not.toBe(true);
        expect(st.style).not.toBe('monumental_bridge');
        expect(st.style).not.toBe('viaduct');
        expect(forbiddenKinds.has(st.kind)).toBe(false);
        const isQuay =
          st.id.startsWith('st-quay-') ||
          st.id.startsWith('st-river-quay') ||
          st.id.startsWith('st-canal-quay') ||
          st.id === 'st-harbor-quay';
        const bridgeInset = isQuay ? 2.0 : 0.5;
        const samples = sampleInteriorPolyline(st.points, 6, 9);
        for (const pt of samples) {
          const hitWater = layout.waterFeatures.find((wf) => pointInPoly(pt, wf.polygon));
          expect(hitWater, `${st.id} (${st.kind}) interior pt [${pt[0].toFixed(1)},${pt[1].toFixed(1)}] inside water ${hitWater?.id}`).toBeUndefined();
          const hitBridge = allBridges.find((br) => pointInBridgeDeck(pt, br, bridgeInset));
          if (hitBridge) {
            const dx = pt[0] - hitBridge.position[0];
            const dy = pt[1] - hitBridge.position[1];
            const lx = dx * Math.cos(-hitBridge.angle) - dy * Math.sin(-hitBridge.angle);
            const ly = dx * Math.sin(-hitBridge.angle) + dy * Math.cos(-hitBridge.angle);
            const halfLen = (hitBridge.length ?? hitBridge.width * 2.2) * 0.5;
            expect(
              hitBridge,
              `${st.id} (${st.kind}) interior pt [${pt[0].toFixed(1)},${pt[1].toFixed(1)}] inside bridge lx=${lx.toFixed(2)}/${halfLen.toFixed(2)} ly=${ly.toFixed(2)}/${(hitBridge.width * 0.5).toFixed(2)}`,
            ).toBeUndefined();
          }
        }
      }

      // Ceremonial riverside bosquets green axis: intentionalMacroVoid === true, 0 stray buildings, no landmark overlap.
      const bosquetBlocks = layout.blocks.filter((b) => b.voidSemantic === 'bosquets');
      expect(bosquetBlocks.length).toBeGreaterThanOrEqual(1);
      for (const blk of bosquetBlocks) {
        expect(blk.intentionalMacroVoid).toBe(true);
        expect(blk.kind).toBe('park');
        expect(blk.hasCourtyardGarden).toBe(true);
        expect(blk.buildings).toHaveLength(0);
        for (const lm of layout.landmarks ?? []) {
          expect(pointInPoly(lm.position, blk.polygon)).toBe(false);
          expect(polygonsOverlap(blk.polygon, lm.footprint)).toBe(false);
          for (const wing of lm.wings ?? []) {
            expect(polygonsOverlap(blk.polygon, wing)).toBe(false);
          }
        }
      }

      // All non-farm, non-dock, non-open-stone-plaza blocks carry explicit void semantics.
      const targetBlocks = layout.blocks.filter(
        (b) => b.kind !== 'farm' && b.kind !== 'dock' && !isOpenStonePlaza(b),
      );
      expect(targetBlocks.length).toBeGreaterThan(0);
      const untaggedTargetBlocks = targetBlocks.filter(
        (b) =>
          b.voidSemantic !== 'lightwell' &&
          b.voidSemantic !== 'kitchen_garden' &&
          b.voidSemantic !== 'bosquets',
      );
      expect(untaggedTargetBlocks).toHaveLength(0);
      expect(layout.blocks.some((b) => b.voidSemantic === 'lightwell')).toBe(true);
      expect(layout.blocks.some((b) => b.voidSemantic === 'kitchen_garden')).toBe(true);

      // Open stone plazas must NOT be mislabeled lightwell or kitchen_garden.
      const badOpenPlazas = layout.blocks.filter(
        (b) =>
          isOpenStonePlaza(b) &&
          (b.voidSemantic === 'lightwell' || b.voidSemantic === 'kitchen_garden'),
      );
      expect(badOpenPlazas).toHaveLength(0);

      // Zero self-intersections across all block polygons (post pan-coupe chamfering).
      const selfIntersectingBlocks = layout.blocks.filter((b) => hasSelfIntersection(b.polygon));
      expect(selfIntersectingBlocks.map((b) => b.id)).toHaveLength(0);

      // Idempotency: running postProcessMacro + postProcessBlocks a second time preserves street widths,
      // treeAllee ID set, promenade tree count, and all block polygons/voidSemantics.
      const widthsBefore = layout.streets.map((s) => `${s.id}:${s.width.toFixed(4)}`);
      const alleeIdsBefore = layout.streets
        .filter((s) => s.treeAllee === true)
        .map((s) => s.id)
        .sort();
      const blocksBefore = layout.blocks.map((b) => ({
        id: b.id,
        voidSemantic: b.voidSemantic,
        polygon: JSON.stringify(b.polygon),
      }));
      const promCountBefore = (layout.trees ?? []).filter(
        (t) => t.clusterId?.startsWith('river-promenade-') === true,
      ).length;
      expect(promCountBefore).toBeLessThanOrEqual(40);
      RIVER_METROPOLIS_MODULE.postProcessMacro?.(ctx);
      RIVER_METROPOLIS_MODULE.postProcessBlocks?.(ctx);
      const widthsAfter = layout.streets.map((s) => `${s.id}:${s.width.toFixed(4)}`);
      const alleeIdsAfter = ctx.streets
        .filter((s) => s.treeAllee === true)
        .map((s) => s.id)
        .sort();
      const blocksAfter = ctx.blocks.map((b) => ({
        id: b.id,
        voidSemantic: b.voidSemantic,
        polygon: JSON.stringify(b.polygon),
      }));
      const promCountAfter = ctx.trees.filter(
        (t) => t.clusterId?.startsWith('river-promenade-') === true,
      ).length;
      expect(widthsAfter).toEqual(widthsBefore);
      expect(alleeIdsAfter).toEqual(alleeIdsBefore);
      expect(blocksAfter).toEqual(blocksBefore);
      expect(promCountAfter).toBe(promCountBefore);
    },
    TEST_TIMEOUT,
  );

  it(
    'rejects 2-point cross-river straight segments from treeAllee and chamfers asymmetric acute corners symmetrically',
    () => {
      let crossSeg: StreetLayoutScene['streets'][number] | undefined;
      let acuteBlock: StreetLayoutScene['blocks'][number] | undefined;

      const { ctx } = createRiverMetropolisFixture((hookCtx) => {
        const river = hookCtx.waterFeatures.find(
          (wf) => wf.kind === 'river' || wf.kind === 'canal',
        );
        expect(river).toBeDefined();
        const ys = river!.polygon.map((p) => p[1]);
        const xs = river!.polygon.map((p) => p[0]);
        const midX = (Math.min(...xs) + Math.max(...xs)) * 0.5;
        const minY = Math.min(...ys);
        const maxY = Math.max(...ys);

        // 2-point straight arterial crossing straight over the river (must NEVER receive treeAllee).
        crossSeg = {
          id: 'st-test-2pt-cross-river',
          kind: 'arterial',
          points: [
            [midX, minY - 40],
            [midX, maxY + 40],
          ],
          width: 5,
        };
        hookCtx.streets.push(crossSeg);

        // Convex pentagon with a 40 deg acute corner between l1=30 and l2=4 edges (offset far from river/bosquets).
        const acuteOriginX = 60;
        const acuteOriginY = 60;
        const rad40 = (40 * Math.PI) / 180;
        acuteBlock = {
          id: 'blk-test-asym-acute',
          kind: 'residential',
          polygon: [
            [acuteOriginX, acuteOriginY],
            [acuteOriginX + 30, acuteOriginY],
            [acuteOriginX + 30, acuteOriginY + 12],
            [acuteOriginX + 18, acuteOriginY + 12],
            [acuteOriginX + 4 * Math.cos(rad40), acuteOriginY + 4 * Math.sin(rad40)],
          ],
          buildings: [],
        };
        hookCtx.blocks.push(acuteBlock);
      });

      expect(crossSeg).toBeDefined();
      expect(acuteBlock).toBeDefined();
      expect(crossSeg!.treeAllee).not.toBe(true);

      expect(hasSelfIntersection(acuteBlock!.polygon)).toBe(false);
      expect(openRing(acuteBlock!.polygon).length).toBeGreaterThan(5);
      expect(minInteriorAngleDeg(acuteBlock!.polygon)).toBeGreaterThanOrEqual(68);

      // Re-running postProcessBlocks must leave the symmetrically chamfered block 100% unchanged.
      const polyOnce = JSON.stringify(acuteBlock!.polygon);
      RIVER_METROPOLIS_MODULE.postProcessBlocks?.(ctx);
      expect(JSON.stringify(acuteBlock!.polygon)).toBe(polyOnce);
    },
    TEST_TIMEOUT,
  );

  it(
    'synthesizes compound non-rectangular buildings with diverse roofStyle/toneShift and zero water/bridge overlap',
    () => {
      const { layout } = createRiverMetropolisFixture();
      const synth = synthesizeFineUrbanBuildings(layout, 'w7-morph-river-synth');
      expect(synth.buildings.length).toBeGreaterThan(50);

      // Compound non-rectangular footprints (L / U / T / chamfered: > 4 open vertices).
      const nonRectCount = synth.buildings.filter((b) => openRing(b.polygon).length > 4).length;
      expect(nonRectCount).toBeGreaterThan(0);

      // Diverse roofStyle and toneShift.
      const roofStyles = new Set(
        synth.buildings.map((b) => b.roofStyle).filter((v): v is NonNullable<typeof v> => v != null),
      );
      const toneShifts = new Set(
        synth.buildings.map((b) => b.toneShift).filter((v): v is number => typeof v === 'number'),
      );
      expect(roofStyles.size).toBeGreaterThanOrEqual(2);
      expect(toneShifts.size).toBeGreaterThanOrEqual(2);

      // Zero stray buildings inside bosquets intentional macro voids.
      const bosquetPolys = layout.blocks
        .filter((b) => b.voidSemantic === 'bosquets' && b.intentionalMacroVoid === true)
        .map((b) => b.polygon);
      const bosquetIntruders = synth.buildings.filter((b) => {
        const c = centroid(b.polygon);
        return bosquetPolys.some((poly) => pointInPoly(c, poly));
      });
      expect(bosquetIntruders).toHaveLength(0);

      // Zero buildings overlapping river water bodies or bridge decks.
      const rivers = layout.waterFeatures.filter((wf) => wf.kind === 'river' || wf.kind === 'canal');
      expect(rivers.length).toBeGreaterThan(0);
      const bridges = rivers.flatMap((wf) => wf.bridges ?? []);
      const waterOverlaps = synth.buildings.filter((b) => {
        const c = centroid(b.polygon);
        return rivers.some((wf) => pointInPoly(c, wf.polygon));
      });
      const bridgeOverlaps = synth.buildings.filter((b) => {
        const c = centroid(b.polygon);
        return bridges.some((br) => pointInBridgeDeck(c, br));
      });
      expect(waterOverlaps).toHaveLength(0);
      expect(bridgeOverlaps).toHaveLength(0);

      // Promenade trees (<= 40) must remain clear of water, bridge decks, and synthesized buildings.
      const promTrees = (layout.trees ?? []).filter(
        (t) => t.clusterId?.startsWith('river-promenade-') === true,
      );
      expect(promTrees.length).toBeLessThanOrEqual(40);
      const promTreeViolations = promTrees.filter(
        (t) =>
          layout.waterFeatures.some((wf) => pointInPoly(t.position, wf.polygon)) ||
          bridges.some((br) => pointInBridgeDeck(t.position, br)) ||
          synth.buildings.some((b) => pointInPoly(t.position, b.polygon)),
      );
      expect(promTreeViolations).toHaveLength(0);
    },
    TEST_TIMEOUT,
  );

  it(
    'renders SVG with data-void-semantic="bosquets" and 2.5D roof dark faces without errors',
    () => {
      const { layout } = createRiverMetropolisFixture();
      const parchment = getThemeTokens('parchment-fantasy');
      const fmt = (n: number) => n.toFixed(1);

      const macroSvg = buildStreetLayoutSvg(layout, parchment, fmt, {
        sceneWidth: SCENE_WIDTH,
        sceneHeight: SCENE_HEIGHT,
        lodZoom: 0.9,
      });
      expect(macroSvg.length).toBeGreaterThan(500);
      expect(macroSvg).toContain('data-void-semantic="bosquets"');
      // Wave 7 LOD 1 macro 2.5D SE shaded roof slope.
      expect(macroSvg).toContain('rgba(54,38,22,0.18)');

      const streetSvg = buildStreetLayoutSvg(layout, parchment, fmt, {
        sceneWidth: SCENE_WIDTH,
        sceneHeight: SCENE_HEIGHT,
        lodZoom: 4.0,
      });
      expect(streetSvg.length).toBeGreaterThan(500);
      expect(streetSvg).toContain('data-void-semantic="bosquets"');
      expect(streetSvg).not.toContain('NaN');
      expect(macroSvg).not.toContain('NaN');
    },
    TEST_TIMEOUT,
  );
});
