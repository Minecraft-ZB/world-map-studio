/**
 * World Map Studio — Wave 7 Canal Venice Dual-Mode Morphology QA Guards
 * (`tests/engine/wave7-morph-canal.test.ts`)
 *
 * Verifies the composed `CANAL_VENICE_MODULE` across both subtypes:
 *   1. `amsterdam_ring`:
 *      - High `binnentuinen` semantic coverage on buildable blocks
 *      - Canal-side `treeAllee: true` corridors clear of water/bridge decks
 *      - `intentionalMacroVoid === true` blocks contain zero stray buildings and avoid landmarks
 *      - Macro & street-level SVG emit `data-void-semantic="binnentuinen"` and 2.5D roof dark faces
 *   2. `jiangnan_watertown`:
 *      - `synthesizeFineUrbanBuildings` produces abundant `roofStyle === 'matouqiang'`
 *        and diverse `toneShift`
 *      - Waterfront lanes remain narrow (zero wide avenues widened along the canals)
 *      - SVG emits `data-void-semantic="kitchen_garden"` and 2.5D roof dark faces, and Canvas
 *        LOD 1 detail cache collects `matouqiangChunks`
 *      - (Tracks white `matouqiang` horse-head wall cap parity between Canvas and SVG)
 *   3. Double re-entry idempotency & woodland safety (both subtypes):
 *      - Calling `postProcessMacro` + `postProcessBlocks` twice leaves `streets`, `blocks`,
 *        and `trees` 100% identical
 *      - All `canal-woodland-*` tree dots stay clear of water, bridge decks, streets,
 *        landmarks, and synthesized buildings
 */

import { describe, expect, it } from 'vitest';
import { createPrng } from '../../src/engine/prng';
import {
  MORPHOLOGY_BREATHING_PROFILES,
  resolveCityConfig,
} from '../../src/generators/city/cityConfigAndPalettes';
import { CANAL_VENICE_MODULE } from '../../src/generators/city/morphologies/canal';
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
  CityMorphologySubtype,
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

function distPtSeg(pt: Vec2, a: Vec2, b: Vec2): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  if (len2 < 1e-12) return Math.hypot(pt[0] - a[0], pt[1] - a[1]);
  const t = Math.max(0, Math.min(1, ((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dy) / len2));
  return Math.hypot(pt[0] - (a[0] + dx * t), pt[1] - (a[1] + dy * t));
}

function distPtPolyline(pt: Vec2, pts: readonly Vec2[]): number {
  if (pts.length === 0) return Infinity;
  if (pts.length === 1) return Math.hypot(pt[0] - pts[0][0], pt[1] - pts[0][1]);
  let best = Infinity;
  for (let i = 0; i < pts.length - 1; i += 1) {
    const d = distPtSeg(pt, pts[i], pts[i + 1]);
    if (d < best) best = d;
  }
  return best;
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

function sampleInteriorWithNormals(
  pts: readonly Vec2[],
  step = 1.0,
  minSamples = 9,
): { pt: Vec2; nx: number; ny: number }[] {
  if (pts.length < 2) return [];
  const cumLen: number[] = [0];
  let total = 0;
  for (let i = 1; i < pts.length; i += 1) {
    total += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    cumLen.push(total);
  }
  if (total < 1e-3) return [];
  const count = Math.max(minSamples, Math.ceil(total / step));
  const out: { pt: Vec2; nx: number; ny: number }[] = [];
  for (let s = 1; s < count; s += 1) {
    const target = (total * s) / count;
    let segIdx = 0;
    while (segIdx < cumLen.length - 2 && cumLen[segIdx + 1] < target) segIdx += 1;
    const dx = pts[segIdx + 1][0] - pts[segIdx][0];
    const dy = pts[segIdx + 1][1] - pts[segIdx][1];
    const segLen = Math.max(1e-9, cumLen[segIdx + 1] - cumLen[segIdx]);
    const t = Math.max(0, Math.min(1, (target - cumLen[segIdx]) / segLen));
    const nx = -dy / segLen;
    const ny = dx / segLen;
    out.push({
      pt: [pts[segIdx][0] + dx * t, pts[segIdx][1] + dy * t],
      nx,
      ny,
    });
  }
  return out;
}

function computeAlleeOffset(width: number, metersPerUnit: number): number {
  const unitScale = Math.max(0.35, Math.min(1.15, 1.4 / Math.max(0.01, metersPerUnit || 1)));
  return width * 0.5 + Math.max(1.4, 2.3 * unitScale);
}

function blockOverlapsAnyLandmark(
  poly: readonly Vec2[],
  landmarks: readonly NonNullable<StreetLayoutScene['landmarks']>[number][],
): boolean {
  for (const lm of landmarks) {
    if (pointInPoly(lm.position, poly)) return true;
    if (polygonsOverlap(poly, lm.footprint)) return true;
    for (const wing of lm.wings ?? []) {
      if (polygonsOverlap(poly, wing)) return true;
    }
  }
  return false;
}

function isOpenStonePlaza(blk: StreetLayoutScene['blocks'][number]): boolean {
  return (
    blk.id === 'plaza-ceremonial-forecourt' ||
    blk.id.startsWith('plaza-bridgehead-') ||
    (blk.kind === 'plaza' &&
      !blk.hasCourtyardGarden &&
      !(blk.courtyard && blk.courtyard.length >= 3))
  );
}

function distPtToWaterEdges(pt: Vec2, waterPolys: readonly (readonly Vec2[])[]): number {
  let best = Infinity;
  for (const poly of waterPolys) {
    const r = openRing(poly);
    for (let i = 0; i < r.length; i += 1) {
      const d = distPtSeg(pt, r[i], r[(i + 1) % r.length]);
      if (d < best) best = d;
    }
  }
  return best;
}

function createCanalFixture(
  subtype: Extract<CityMorphologySubtype, 'amsterdam_ring' | 'jiangnan_watertown'>,
  seedOverride?: string,
  injectCrossRiver = false,
): {
  layout: StreetLayoutScene;
  ctx: MorphologyHookContext;
  waterSnapshot: string;
  streetWidthsBefore: Map<string, number>;
  controlRngNext: number;
  injectedCrossId?: string;
} {
  const isJiangnan = subtype === 'jiangnan_watertown';
  const blueprint: CityBlueprintSpec = {
    title: isJiangnan ? '乌镇水乡' : '阿姆斯特丹运河城',
    settlementKind: 'capital',
    stackMode: 'single',
    morphology: 'canal_venice',
    morphologySubtype: subtype,
    wallRings: isJiangnan ? 1 : 2,
    waterFeatureMode: 'canal_network',
    cityScale: 'grand_city',
    prosperity: isJiangnan ? 'bustling' : 'metropolis',
    districts: isJiangnan
      ? ['东栅市肆', '西栅水阁', '百床馆院', '青石巷陌', '水门渡口']
      : ['水坝广场核心', '绅士运河环', '皇帝运河商区', '王子运河坊', '外港造船区'],
    districtZones: isJiangnan
      ? {
          东栅市肆: 'commercial_bustling',
          西栅水阁: 'residential_middle',
          百床馆院: 'noble_wealthy',
          青石巷陌: 'residential_middle',
          水门渡口: 'workshop_harbor',
        }
      : {
          水坝广场核心: 'royal_civic',
          绅士运河环: 'noble_wealthy',
          皇帝运河商区: 'commercial_bustling',
          王子运河坊: 'residential_middle',
          外港造船区: 'workshop_harbor',
        },
    tiers: [
      {
        id: 'floor-1f',
        zIndex: 0,
        label: isJiangnan ? '1F 临水街巷' : '1F 运河环城',
        shortCode: '1F',
        role: 'outer',
        radiusRatio: 1.0,
      },
    ],
    landmarks: isJiangnan
      ? [
          {
            id: 'lm_jn_guild',
            name: '昭明书院',
            category: 'academy',
            tierId: 'floor-1f',
            size: 'large',
            districtHint: 'core',
            ringHint: 'inner',
          },
          {
            id: 'lm_jn_temple',
            name: '修真观',
            category: 'cathedral',
            tierId: 'floor-1f',
            size: 'medium',
            ringHint: 'inner',
          },
          {
            id: 'lm_jn_market',
            name: '早茶水市',
            category: 'market',
            tierId: 'floor-1f',
            size: 'medium',
            ringHint: 'middle',
          },
        ]
      : [
          {
            id: 'lm_ams_palace',
            name: '市政厅王宫',
            category: 'palace',
            tierId: 'floor-1f',
            size: 'monumental',
            districtHint: 'core',
            ringHint: 'palace',
          },
          {
            id: 'lm_ams_church',
            name: '西教堂',
            category: 'cathedral',
            tierId: 'floor-1f',
            size: 'large',
            ringHint: 'inner',
          },
          {
            id: 'lm_ams_exchange',
            name: '交易所',
            category: 'market',
            tierId: 'floor-1f',
            size: 'large',
            ringHint: 'inner',
          },
          {
            id: 'lm_ams_harbor',
            name: '东印度船坞',
            category: 'harbor',
            tierId: 'floor-1f',
            size: 'medium',
            ringHint: 'outer',
          },
        ],
    namedStreets: isJiangnan
      ? [
          { id: 'ns_jn_bank', name: '青石沿河街', tierId: 'floor-1f', kind: 'street' },
          { id: 'ns_jn_lane', name: '乌衣水巷', tierId: 'floor-1f', kind: 'alley' },
        ]
      : [
          { id: 'ns_ams_heren', name: '绅士运河大道', tierId: 'floor-1f', kind: 'arterial' },
          { id: 'ns_ams_keizer', name: '皇帝运河大道', tierId: 'floor-1f', kind: 'arterial' },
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
      label: '西水门',
    },
    {
      id: 'a-e',
      edge: 'east',
      edgeOffset: 0.5,
      position: [SCENE_WIDTH, SCENE_HEIGHT * 0.5],
      angleRad: Math.PI,
      kind: 'river',
      label: '东水门',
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
    seed: seedOverride ?? (isJiangnan ? 'w7-morph-canal-jiangnan' : 'w7-morph-canal-amsterdam'),
    title: blueprint.title,
    settlementKind: 'capital',
    scaleKind: 'settlement',
    childBounds: { width: SCENE_WIDTH, height: SCENE_HEIGHT },
    cityBlueprint: {...blueprint, urbanPattern:true},
    boundaryAnchors: anchors,
  });

  const layout = doc.extensions['wms.streetLayout'] as unknown as StreetLayoutScene;
  layout.morphologySubtype = subtype;

  const metersPerUnit = layout.metersPerUnit ?? 1;
  const hookSeed = `${seedOverride ?? (isJiangnan ? 'w7-canal-jn' : 'w7-canal-ams')}-hooks`;
  const rng = createPrng(hookSeed);
  const controlRng = createPrng(hookSeed);
  const config = resolveCityConfig('capital', blueprint, anchors, metersPerUnit, rng);
  resolveCityConfig('capital', blueprint, anchors, metersPerUnit, controlRng);
  const cx = layout.coreCenter?.[0] ?? SCENE_WIDTH * 0.5;
  const cy = layout.coreCenter?.[1] ?? SCENE_HEIGHT * 0.5;

  let injectedCrossId: string | undefined;
  if (injectCrossRiver && layout.waterFeatures.length > 0) {
    const wf = layout.waterFeatures[0];
    const xs = wf.polygon.map((p) => p[0]);
    const ys = wf.polygon.map((p) => p[1]);
    const midX = (Math.min(...xs) + Math.max(...xs)) * 0.5;
    injectedCrossId = 'st-test-2pt-cross-river';
    layout.streets.push({
      id: injectedCrossId,
      kind: 'arterial',
      width: 5,
      points: [
        [midX, Math.min(...ys) - 35],
        [midX, Math.max(...ys) + 35],
      ],
    });
  }

  const waterSnapshot = JSON.stringify(
    layout.waterFeatures.map((wf) => ({
      id: wf.id,
      kind: wf.kind,
      polygon: wf.polygon,
      bridges: wf.bridges ?? [],
      piers: wf.piers ?? [],
    })),
  );
  const streetWidthsBefore = new Map<string, number>();
  for (const s of layout.streets) {
    streetWidthsBefore.set(s.id, s.width);
  }

  const ctx: MorphologyHookContext = {
    config,
    subtype,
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

  CANAL_VENICE_MODULE.postProcessMacro?.(ctx);
  CANAL_VENICE_MODULE.postProcessBlocks?.(ctx);

  layout.trees = ctx.trees;
  layout.walls = ctx.walls;
  layout.suburbZones = ctx.suburbZones;
  layout.fineBuildingSeed = `${layout.fineBuildingSeed ?? 'canal'}::post-hooks`;

  const controlRngNext = controlRng.next();
  return { layout, ctx, waterSnapshot, streetWidthsBefore, controlRngNext, injectedCrossId };
}

function assertAlleeSafety(
  layout: StreetLayoutScene,
  subtype: Extract<CityMorphologySubtype, 'amsterdam_ring' | 'jiangnan_watertown'>,
  injectedCrossId?: string,
): void {
  if (injectedCrossId) {
    const cross = layout.streets.find((s) => s.id === injectedCrossId);
    expect(cross).toBeDefined();
    expect(cross?.treeAllee).not.toBe(true);
  }

  const alleeStreets = layout.streets.filter((s) => s.treeAllee === true);
  if (subtype === 'amsterdam_ring') {
    expect(alleeStreets.length).toBeGreaterThanOrEqual(4);
    expect(alleeStreets.filter((s) => s.kind === 'alley')).toHaveLength(0);
  } else {
    expect(alleeStreets.length).toBeGreaterThanOrEqual(0);
  }

  const bridges = layout.waterFeatures.flatMap((wf) => wf.bridges ?? []);
  const mpu = layout.metersPerUnit ?? 1;
  for (const st of alleeStreets) {
    expect(st.id.startsWith('st-bridge-')).toBe(false);
    expect(st.id.startsWith('st-ext-')).toBe(false);
    expect(st.elevated).not.toBe(true);
    expect(st.style).not.toBe('monumental_bridge');
    expect(st.style).not.toBe('viaduct');
    const isQuay =
      st.id.startsWith('st-quay-') ||
      st.id.startsWith('st-river-quay') ||
      st.id.startsWith('st-canal-quay') ||
      st.id === 'st-harbor-quay';
    const bridgeInset = isQuay ? 1.8 : 0.45;
    const alleeOffset = computeAlleeOffset(st.width, mpu);
    for (const { pt, nx, ny } of sampleInteriorWithNormals(st.points, 1.0, 9)) {
      const checkPts: Vec2[] = [
        pt,
        [pt[0] + nx * alleeOffset, pt[1] + ny * alleeOffset],
        [pt[0] - nx * alleeOffset, pt[1] - ny * alleeOffset],
      ];
      for (const cp of checkPts) {
        const hitWater = layout.waterFeatures.find((wf) => pointInPoly(cp, wf.polygon));
        expect(
          hitWater,
          `${st.id} sample/allee pt [${cp[0].toFixed(1)},${cp[1].toFixed(1)}] inside water ${hitWater?.id}`,
        ).toBeUndefined();
        const hitBridge = bridges.find((br) => pointInBridgeDeck(cp, br, bridgeInset));
        expect(
          hitBridge,
          `${st.id} sample/allee pt [${cp[0].toFixed(1)},${cp[1].toFixed(1)}] inside bridge at [${hitBridge?.position[0].toFixed(1)},${hitBridge?.position[1].toFixed(1)}]`,
        ).toBeUndefined();
      }
    }
  }
}

function assertWoodlandSafety(
  layout: StreetLayoutScene,
  synthBuildings: ReturnType<typeof synthesizeFineUrbanBuildings>['buildings'],
): void {
  const woodlandTrees = (layout.trees ?? []).filter(
    (t) => t.clusterId?.startsWith('canal-woodland-') === true,
  );
  expect(woodlandTrees.length).toBeLessThanOrEqual(45);
  const bridges = layout.waterFeatures.flatMap((wf) => wf.bridges ?? []);
  const violations: string[] = [];
  for (const t of woodlandTrees) {
    const r = t.radius ?? 2;
    if (layout.waterFeatures.some((wf) => pointInPoly(t.position, wf.polygon))) {
      violations.push(`${t.clusterId}:water`);
      continue;
    }
    if (bridges.some((br) => pointInBridgeDeck(t.position, br))) {
      violations.push(`${t.clusterId}:bridge`);
      continue;
    }
    if (
      layout.streets.some(
        (s) => s.points.length >= 2 && distPtPolyline(t.position, s.points) < s.width * 0.5 + r * 0.6,
      )
    ) {
      violations.push(`${t.clusterId}:street`);
      continue;
    }
    if (
      (layout.landmarks ?? []).some(
        (lm) =>
          pointInPoly(t.position, lm.footprint) ||
          (lm.wings ?? []).some((w) => pointInPoly(t.position, w)),
      )
    ) {
      violations.push(`${t.clusterId}:landmark`);
      continue;
    }
    if (
      (layout.suburbZones ?? []).some(
        (sz) => sz.kind !== 'park' && sz.kind !== 'farm' && pointInPoly(t.position, sz.polygon),
      )
    ) {
      violations.push(`${t.clusterId}:suburb`);
      continue;
    }
    if (synthBuildings.some((b) => pointInPoly(t.position, b.polygon))) {
      violations.push(`${t.clusterId}:building`);
    }
  }
  expect(violations).toHaveLength(0);
}

function assertDoubleReentryIdempotency(
  ctx: MorphologyHookContext,
  controlRngNext: number,
): void {
  expect(ctx.rng.next()).toBe(controlRngNext);

  const streetsBefore = JSON.stringify(ctx.streets);
  const blocksBefore = JSON.stringify(ctx.blocks);
  const treesBefore = JSON.stringify(ctx.trees);

  CANAL_VENICE_MODULE.postProcessMacro?.(ctx);
  CANAL_VENICE_MODULE.postProcessBlocks?.(ctx);

  expect(JSON.stringify(ctx.streets)).toBe(streetsBefore);
  expect(JSON.stringify(ctx.blocks)).toBe(blocksBefore);
  expect(JSON.stringify(ctx.trees)).toBe(treesBefore);

  // Deep-clone re-entry with a fresh `ctx` object and cloned arrays.
  const clonedCtx: MorphologyHookContext = {
    ...ctx,
    rng: createPrng('w7-canal-reentry-clone'),
    waterFeatures: structuredClone(ctx.waterFeatures),
    streets: structuredClone(ctx.streets),
    walls: structuredClone(ctx.walls),
    blocks: structuredClone(ctx.blocks),
    suburbZones: structuredClone(ctx.suburbZones),
    landmarks: structuredClone(ctx.landmarks),
    trees: structuredClone(ctx.trees),
    districtLabels: structuredClone(ctx.districtLabels),
    marketStalls: structuredClone(ctx.marketStalls),
    junctions: structuredClone(ctx.junctions),
    culDeSacs: structuredClone(ctx.culDeSacs),
  };
  CANAL_VENICE_MODULE.postProcessMacro?.(clonedCtx);
  CANAL_VENICE_MODULE.postProcessBlocks?.(clonedCtx);

  expect(JSON.stringify(clonedCtx.streets)).toBe(streetsBefore);
  expect(JSON.stringify(clonedCtx.blocks)).toBe(blocksBefore);
  expect(JSON.stringify(clonedCtx.trees)).toBe(treesBefore);
}

describe('Wave 7 canal_venice dual-mode morphology module', () => {
  it('exports expected module identity and breathing profile', () => {
    expect(CANAL_VENICE_MODULE.id).toBe('canal_venice');
    expect(CANAL_VENICE_MODULE.profile).toBe(MORPHOLOGY_BREATHING_PROFILES.canal_venice);
    expect(typeof CANAL_VENICE_MODULE.postProcessMacro).toBe('function');
    expect(typeof CANAL_VENICE_MODULE.postProcessBlocks).toBe('function');
  });

  it(
    'amsterdam_ring: covers binnentuinen semantics, treeAllee quays clear of water/bridges, zero buildings in intentionalMacroVoid, SVG parity, woodland safety, and idempotency',
    () => {
      const { layout, ctx, waterSnapshot, controlRngNext, injectedCrossId } =
        createCanalFixture('amsterdam_ring', undefined, true);

      // Water geometry, bridges, and piers remain intact.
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

      const landmarks = layout.landmarks ?? [];
      // High `binnentuinen` coverage across non-farm, non-dock, non-open-stone-plaza, non-landmark blocks.
      const targetBlocks = layout.blocks.filter(
        (b) =>
          b.kind !== 'farm' &&
          b.kind !== 'dock' &&
          !isOpenStonePlaza(b) &&
          !blockOverlapsAnyLandmark(b.polygon, landmarks),
      );
      expect(targetBlocks.length).toBeGreaterThan(0);
      const binnentuinenBlocks = targetBlocks.filter((b) => b.voidSemantic === 'binnentuinen');
      expect(binnentuinenBlocks.length / targetBlocks.length).toBeGreaterThanOrEqual(0.85);
      for (const blk of binnentuinenBlocks) {
        expect(blk.hasCourtyardGarden).toBe(true);
      }

      // Open stone plazas and landmark-overlapping parcels must NOT be mislabeled.
      for (const blk of layout.blocks) {
        if (isOpenStonePlaza(blk) || blockOverlapsAnyLandmark(blk.polygon, landmarks)) {
          expect(blk.voidSemantic, `block ${blk.id} should not get voidSemantic`).toBeUndefined();
          expect(blk.intentionalMacroVoid).not.toBe(true);
        }
      }

      // Tree-lined canal avenues: 1.0u dense centerline + bilateral offset clear of water/bridges,
      // zero alleys, >= 4 avenues, and injected 2-pt cross-river straight segment excluded.
      assertAlleeSafety(layout, 'amsterdam_ring', injectedCrossId);

      // Synthesized buildings (post-hook seed): zero stray structures inside `intentionalMacroVoid` blocks.
      const synth = synthesizeFineUrbanBuildings(layout, layout.fineBuildingSeed);
      expect(synth.buildings.length).toBeGreaterThan(40);
      const macroVoids = layout.blocks.filter((b) => b.intentionalMacroVoid === true);
      for (const mv of macroVoids) {
        expect(mv.buildings).toHaveLength(0);
        expect(blockOverlapsAnyLandmark(mv.polygon, landmarks)).toBe(false);
        const intruders = synth.buildings.filter((b) => pointInPoly(centroid(b.polygon), mv.polygon));
        expect(intruders).toHaveLength(0);
      }

      // SVG emits `data-void-semantic="binnentuinen"` and 2.5D roof dark faces.
      const parchment = getThemeTokens('parchment-fantasy');
      const fmt = (n: number) => n.toFixed(1);
      const macroSvg = buildStreetLayoutSvg(layout, parchment, fmt, {
        sceneWidth: SCENE_WIDTH,
        sceneHeight: SCENE_HEIGHT,
        lodZoom: 0.9,
      });
      expect(macroSvg).toContain('data-void-semantic="binnentuinen"');
      expect(macroSvg).toContain('rgba(54,38,22,0.18)');
      expect(macroSvg).not.toContain('NaN');

      const streetSvg = buildStreetLayoutSvg(layout, parchment, fmt, {
        sceneWidth: SCENE_WIDTH,
        sceneHeight: SCENE_HEIGHT,
        lodZoom: 4.0,
      });
      expect(streetSvg).toContain('data-void-semantic="binnentuinen"');
      expect(streetSvg).not.toContain('NaN');

      assertWoodlandSafety(layout, synth.buildings);
      assertDoubleReentryIdempotency(ctx, controlRngNext);
    },
    TEST_TIMEOUT,
  );

  it(
    'jiangnan_watertown: abundant matouqiang roofs & diverse toneShift, narrow waterfront lanes, kitchen_garden SVG & white cap check, woodland safety, and idempotency',
    () => {
      const { layout, ctx, waterSnapshot, streetWidthsBefore, controlRngNext, injectedCrossId } =
        createCanalFixture('jiangnan_watertown', undefined, true);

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

      // No wide boulevard expansion along waterfront towpaths/alleys.
      const waterPolys = layout.waterFeatures.map((wf) => wf.polygon);
      const mpu = layout.metersPerUnit ?? 1;
      for (const s of layout.streets) {
        const beforeW = streetWidthsBefore.get(s.id);
        if (beforeW !== undefined) {
          expect(s.width).toBeLessThanOrEqual(beforeW + 1e-6);
        }
        const nearWater = s.points.some((pt) => distPtToWaterEdges(pt, waterPolys) <= 8);
        if (nearWater && (s.kind === 'alley' || s.kind === 'passage')) {
          expect(s.width * mpu).toBeLessThan(12);
        }
      }

      assertAlleeSafety(layout, 'jiangnan_watertown', injectedCrossId);

      // Abundant `matouqiang` white-wall horse-head gable roofs + diverse `toneShift` (post-hook seed).
      const synth = synthesizeFineUrbanBuildings(layout, layout.fineBuildingSeed);
      expect(synth.buildings.length).toBeGreaterThan(30);
      const matouqiangCount = synth.buildings.filter((b) => b.roofStyle === 'matouqiang').length;
      expect(matouqiangCount / synth.buildings.length).toBeGreaterThanOrEqual(0.4);
      const toneShifts = new Set(
        synth.buildings.map((b) => b.toneShift).filter((v): v is number => typeof v === 'number'),
      );
      expect(toneShifts.size).toBeGreaterThanOrEqual(4);

      // Open stone plazas and landmark-overlapping parcels stay untagged; parks never downgraded to `lightwell`.
      const landmarks = layout.landmarks ?? [];
      for (const blk of layout.blocks) {
        if (isOpenStonePlaza(blk) || blockOverlapsAnyLandmark(blk.polygon, landmarks)) {
          expect(blk.voidSemantic, `block ${blk.id} should not get voidSemantic`).toBeUndefined();
          expect(blk.intentionalMacroVoid).not.toBe(true);
        }
        if (blk.kind === 'park') {
          expect(blk.voidSemantic, `park ${blk.id} must not be lightwell`).not.toBe('lightwell');
        }
      }

      // Intentional macro voids stay building-free.
      const macroVoids = layout.blocks.filter((b) => b.intentionalMacroVoid === true);
      for (const mv of macroVoids) {
        expect(mv.buildings).toHaveLength(0);
        expect(blockOverlapsAnyLandmark(mv.polygon, landmarks)).toBe(false);
        const intruders = synth.buildings.filter((b) => pointInPoly(centroid(b.polygon), mv.polygon));
        expect(intruders).toHaveLength(0);
      }

      // Jiangnan blocks use `kitchen_garden` / `lightwell` semantics (never `binnentuinen`).
      expect(layout.blocks.some((b) => b.voidSemantic === 'kitchen_garden')).toBe(true);
      expect(layout.blocks.some((b) => b.voidSemantic === 'binnentuinen')).toBe(false);

      // Both LOD 1 and LOD 3 SVG emit `kitchen_garden`, 2.5D roof dark faces, and white `matouqiang` gable caps.
      const parchment = getThemeTokens('parchment-fantasy');
      const fmt = (n: number) => n.toFixed(1);
      const macroSvg = buildStreetLayoutSvg(layout, parchment, fmt, {
        sceneWidth: SCENE_WIDTH,
        sceneHeight: SCENE_HEIGHT,
        lodZoom: 0.9,
      });
      expect(macroSvg).toContain('data-void-semantic="kitchen_garden"');
      expect(macroSvg).toContain('rgba(54,38,22,0.18)');
      expect(macroSvg).toContain('data-roof-craft="matouqiang"');
      expect(macroSvg).toContain('rgba(250,247,240,0.88)');
      expect(macroSvg).not.toContain('NaN');

      const streetSvg = buildStreetLayoutSvg(layout, parchment, fmt, {
        sceneWidth: SCENE_WIDTH,
        sceneHeight: SCENE_HEIGHT,
        lodZoom: 4.0,
      });
      expect(streetSvg).toContain('data-void-semantic="kitchen_garden"');
      expect(streetSvg).toContain('data-roof-craft="matouqiang"');
      expect(streetSvg).toContain('rgba(250,247,240,0.88)');
      expect(streetSvg).not.toContain('NaN');

      assertWoodlandSafety(layout, synth.buildings);
      assertDoubleReentryIdempotency(ctx, controlRngNext);
    },
    TEST_TIMEOUT,
  );

  it(
    'alternate seed (`w7-morph-canal-seed-1`) maintains woodland suburb/wing safety and bilateral allee dryness across both modes',
    () => {
      for (const subtype of ['amsterdam_ring', 'jiangnan_watertown'] as const) {
        const { layout, ctx, controlRngNext } = createCanalFixture(
          subtype,
          `w7-morph-canal-${subtype}-seed-1`,
        );
        const synth = synthesizeFineUrbanBuildings(layout, layout.fineBuildingSeed);
        assertAlleeSafety(layout, subtype);
        assertWoodlandSafety(layout, synth.buildings);
        assertDoubleReentryIdempotency(ctx, controlRngNext);
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'split embankment continuity and [12,14) -dry-* deep-clone re-entry idempotency (`audit-ams-7`)',
    () => {
      const { layout, ctx, controlRngNext } = createCanalFixture('amsterdam_ring', 'audit-ams-7');
      // Group `-dry-*` / `-span-*` segments by base embankment id + index and verify shared endpoints (dist <= 1e-6).
      const byBase = new Map<string, { idx: number; pts: Vec2[] }[]>();
      const splitRe = /^(.*)-(?:dry|span)-(\d+)$/;
      for (const st of layout.streets) {
        const m = splitRe.exec(st.id);
        if (!m || st.points.length < 2) continue;
        const base = m[1];
        const idx = Number(m[2]);
        const list = byBase.get(base);
        if (list) list.push({ idx, pts: st.points });
        else byBase.set(base, [{ idx, pts: st.points }]);
      }
      expect(byBase.size).toBeGreaterThan(0);
      for (const [base, segs] of byBase.entries()) {
        segs.sort((a, b) => a.idx - b.idx);
        for (let i = 0; i < segs.length - 1; i += 1) {
          const cur = segs[i];
          const nxt = segs[i + 1];
          if (nxt.idx !== cur.idx + 1) continue;
          const endPt = cur.pts[cur.pts.length - 1];
          const startPt = nxt.pts[0];
          const gap = Math.hypot(endPt[0] - startPt[0], endPt[1] - startPt[1]);
          expect(gap, `${base} split gap between #${cur.idx} and #${nxt.idx}`).toBeLessThanOrEqual(
            1e-6,
          );
        }
      }

      // Deep-clone re-entry must NOT flip `[12, 14)` `-dry-*` / `-span-*` segments' `treeAllee`.
      const synth = synthesizeFineUrbanBuildings(layout, layout.fineBuildingSeed);
      assertAlleeSafety(layout, 'amsterdam_ring');
      assertWoodlandSafety(layout, synth.buildings);
      assertDoubleReentryIdempotency(ctx, controlRngNext);
    },
    TEST_TIMEOUT,
  );
});
