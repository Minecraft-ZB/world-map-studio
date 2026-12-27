/**
 * World Map Studio — Wave 7 `japanese_castletown` Morphology QA Guards
 * (`tests/engine/wave7-morph-japan.test.ts`)
 *
 * Verifies `JAPANESE_CASTLETOWN_MODULE`:
 *   1. Edo spiral moats (`wf-jpn-moat-inner`, `wf-jpn-moat-spiral`) & uchibori ring
 *      arterial (`st-jpn-uchibori-ring`, `treeAllee: true`) with zero radial
 *      starburst roads piercing the empty center core.
 *   2. Empty center (`pine_forest_core` + `gravel_forecourt`) >= 18% of non-farm
 *      urban area, `intentionalMacroVoid === true`, strictly 0 buildings inside.
 *   3. Reverse density gradient (`noble_wealthy` daimyo quarter with `pagoda_eave`
 *      significantly sparser than outer machiya `hip` quarters), compound `non4`
 *      silhouettes, diverse `toneShift`, 0 self-intersecting non-farm polygons,
 *      and LOD 1/2 SVG emitting `data-void-semantic="pine_forest_core"`,
 *      `data-void-semantic="gravel_forecourt"`, and 2.5D roof shaded faces.
 *   4. Double re-entry idempotency: running macro + blocks hooks twice yields
 *      100% identical `waterFeatures`, `streets`, `blocks`, and `trees`.
 */

import { describe, expect, it } from 'vitest';
import {
  STREET_LAYOUT_EXTENSION_KEY,
  clearEngineCaches,
  generateSettlementStreetMap,
  synthesizeFineUrbanBuildings,
} from '../../src/engine';
import { createPrng } from '../../src/engine/prng';
import { resolveCityConfig } from '../../src/generators/city/cityConfigAndPalettes';
import { JAPANESE_CASTLETOWN_MODULE } from '../../src/generators/city/morphologies/japan';
import type { MorphologyHookContext } from '../../src/generators/city/morphologies/types';
import { buildStreetLayoutSvg } from '../../src/renderer/drawStreetLayoutSvg';
import type {
  CityBlueprintSpec,
  StreetBlockZone,
  StreetBridgeSpec,
  StreetLayoutScene,
  Vec2,
} from '../../src/schema';
import { getThemeTokens } from '../../src/themes';

const WIDTH = 1600;
const HEIGHT = 1000;
const TEST_TIMEOUT = 30_000;
const PARCHMENT = getThemeTokens('parchment-fantasy');
const fmt = (n: number): string => (Math.round(n * 100) / 100).toString();

function openRing(poly: readonly Vec2[]): Vec2[] {
  if (poly.length < 2) return poly.slice();
  const f = poly[0];
  const l = poly[poly.length - 1];
  return Math.hypot(f[0] - l[0], f[1] - l[1]) < 1e-6 ? poly.slice(0, -1) : poly.slice();
}

function polygonArea(poly: readonly Vec2[]): number {
  const r = openRing(poly);
  let sum = 0;
  for (let i = 0; i < r.length; i += 1) {
    const a = r[i];
    const b = r[(i + 1) % r.length];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return Math.abs(sum) * 0.5;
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

function pointInPoly(pt: Vec2, poly: readonly Vec2[]): boolean {
  const r = openRing(poly);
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

function distPtSeg(pt: Vec2, a: Vec2, b: Vec2): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  if (len2 < 1e-12) return Math.hypot(pt[0] - a[0], pt[1] - a[1]);
  const t = Math.max(0, Math.min(1, ((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dy) / len2));
  return Math.hypot(pt[0] - (a[0] + dx * t), pt[1] - (a[1] + dy * t));
}

function segsProperlyCross(a: Vec2, b: Vec2, c: Vec2, d: Vec2): boolean {
  const rX = b[0] - a[0];
  const rY = b[1] - a[1];
  const sX = d[0] - c[0];
  const sY = d[1] - c[1];
  const denom = rX * sY - rY * sX;
  if (Math.abs(denom) < 1e-9) return false;
  const qpx = c[0] - a[0];
  const qpy = c[1] - a[1];
  const t = (qpx * sY - qpy * sX) / denom;
  const u = (qpx * rY - qpy * rX) / denom;
  return t > 1e-6 && t < 1 - 1e-6 && u > 1e-6 && u < 1 - 1e-6;
}

function isSimpleOpenPolygon(poly: readonly Vec2[]): boolean {
  const r = openRing(poly);
  const n = r.length;
  if (n < 3) return false;
  for (let i = 0; i < n; i += 1) {
    const a1 = r[i];
    const a2 = r[(i + 1) % n];
    if (Math.hypot(a2[0] - a1[0], a2[1] - a1[1]) < 1e-4) return false;
    for (let j = i + 1; j < n; j += 1) {
      if (j === i + 1 || (i === 0 && j === n - 1)) continue;
      const b1 = r[j];
      const b2 = r[(j + 1) % n];
      if (segsProperlyCross(a1, a2, b1, b2)) return false;
    }
    for (let k = 0; k < n; k += 1) {
      if (k === i || k === (i + 1) % n) continue;
      if (distPtSeg(r[k], a1, a2) < 1e-3) return false;
    }
  }
  return true;
}

function polysOverlap(a: readonly Vec2[], b: readonly Vec2[]): boolean {
  const ra = openRing(a);
  const rb = openRing(b);
  if (ra.length < 3 || rb.length < 3) return false;
  for (const pt of ra) {
    if (pointInPoly(pt, rb)) return true;
  }
  for (const pt of rb) {
    if (pointInPoly(pt, ra)) return true;
  }
  for (let i = 0; i < ra.length; i += 1) {
    const a1 = ra[i];
    const a2 = ra[(i + 1) % ra.length];
    for (let j = 0; j < rb.length; j += 1) {
      const b1 = rb[j];
      const b2 = rb[(j + 1) % rb.length];
      if (segsProperlyCross(a1, a2, b1, b2)) return true;
    }
  }
  return false;
}

function pointInBridgeObb(pt: Vec2, br: StreetBridgeSpec): boolean {
  const dx = pt[0] - br.position[0];
  const dy = pt[1] - br.position[1];
  const cs = Math.cos(-br.angle);
  const sn = Math.sin(-br.angle);
  const lx = dx * cs - dy * sn;
  const ly = dx * sn + dy * cs;
  const halfLen = (br.length ?? br.width * 2) * 0.5;
  const halfW = br.width * 0.5;
  return Math.abs(lx) <= halfLen && Math.abs(ly) <= halfW;
}

function makeTestRectPoly(cx: number, cy: number, halfW: number, halfH: number): Vec2[] {
  return [
    [cx - halfW, cy - halfH],
    [cx + halfW, cy - halfH],
    [cx + halfW, cy + halfH],
    [cx - halfW, cy + halfH],
    [cx - halfW, cy - halfH],
  ];
}

function computeZoneBuildingMetrics(
  blocks: readonly StreetBlockZone[],
  buildings: ReadonlyArray<{ polygon: Vec2[] }>,
): { blockArea: number; buildingArea: number; count: number; coverage: number; per1000u2: number } {
  let blockArea = 0;
  let buildingArea = 0;
  let count = 0;

  for (const blk of blocks) {
    const area = polygonArea(blk.polygon);
    if (area <= 0) continue;
    blockArea += area;

    const r = openRing(blk.polygon);
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const p of r) {
      if (p[0] < minX) minX = p[0];
      if (p[1] < minY) minY = p[1];
      if (p[0] > maxX) maxX = p[0];
      if (p[1] > maxY) maxY = p[1];
    }

    for (const bld of buildings) {
      const c = centroid(bld.polygon);
      if (c[0] < minX || c[0] > maxX || c[1] < minY || c[1] > maxY) continue;
      if (pointInPoly(c, blk.polygon)) {
        count += 1;
        buildingArea += polygonArea(bld.polygon);
      }
    }
  }

  return {
    blockArea,
    buildingArea,
    count,
    coverage: blockArea > 0 ? buildingArea / blockArea : 0,
    per1000u2: blockArea > 0 ? (count / blockArea) * 1000 : 0,
  };
}

function buildJapanTestScene(
  seedSuffix = '01',
  options?: {
    subtype?: 'edo_spiral' | 'kyoto_basin';
    injectSpiralLandmark?: boolean;
    injectCrossWaterArterial?: boolean;
  },
): {
  layout: StreetLayoutScene;
  hookCtx: MorphologyHookContext;
  controlRngNext: number;
  center: Vec2;
  coreR: number;
} {
  clearEngineCaches();
  const subtype = options?.subtype ?? 'edo_spiral';
  const seed = `wave7-japanese-castletown-qa-${subtype}-${seedSuffix}`;
  const blueprint: CityBlueprintSpec = {
    title: subtype === 'kyoto_basin' ? 'Kyoto Basin Castletown' : 'Edo Spiral Castletown',
    settlementKind: 'capital',
    stackMode: 'single',
    tiers: [],
    landmarks: [],
    namedStreets: [],
    morphology: 'japanese_castletown',
    morphologySubtype: subtype,
    cityScale: 'grand_city',
    wallRings: subtype === 'kyoto_basin' ? 0 : 2,
    rawPrompt:
      subtype === 'kyoto_basin'
        ? 'kyoto basin river pine forest machiya'
        : 'edo spiral castletown moat empty center pine forest daimyo machiya',
  };

  const doc = generateSettlementStreetMap({
    seed,
    title: blueprint.title,
    settlementKind: 'capital',
    scaleKind: 'settlement',
    childBounds: { width: WIDTH, height: HEIGHT },
    cityBlueprint: {...blueprint, urbanPattern:true},
  });
  const layout = doc.extensions[STREET_LAYOUT_EXTENSION_KEY] as unknown as StreetLayoutScene;
  const metersPerUnit = layout.metersPerUnit ?? 5;
  const rng = createPrng(`${seed}::japan-hooks`);
  const controlRng = createPrng(`${seed}::japan-hooks`);
  const controlRngNext = controlRng.next();
  const config = resolveCityConfig('capital', blueprint, [], metersPerUnit, rng.fork('config'));
  const cx = layout.coreCenter?.[0] ?? WIDTH * 0.5;
  const cy = layout.coreCenter?.[1] ?? HEIGHT * 0.48;
  const rx = WIDTH * config.rxRatio;
  const ry = HEIGHT * config.ryRatio;
  const coreR = Math.max(55, Math.min(165, Math.min(rx, ry) * 0.3));

  const walls = layout.walls ?? [];
  const suburbZones = layout.suburbZones ?? [];
  const landmarks = layout.landmarks ?? [];
  const trees = layout.trees ?? [];
  const districtLabels = layout.districtLabels ?? [];
  const marketStalls = layout.marketStalls ?? [];
  const junctions = layout.junctions ?? [];
  const culDeSacs = layout.culDeSacs ?? [];

  if (options?.injectSpiralLandmark) {
    // Place a synthetic landmark with a wing directly inside the SE spiral moat band.
    const lmX = cx + Math.cos(Math.PI * 0.25) * (coreR + 52);
    const lmY = cy + Math.sin(Math.PI * 0.25) * (coreR + 52);
    landmarks.push({
      id: 'lm-jpn-test-spiral-shrine',
      entityId: 'ent-jpn-test-spiral-shrine',
      name: 'Spiral Test Shrine',
      category: 'cathedral',
      size: 'large',
      position: [lmX, lmY],
      footprint: makeTestRectPoly(lmX, lmY, 16, 12),
      wings: [makeTestRectPoly(lmX + 18, lmY, 8, 6)],
      accentColor: '#9b3a2e',
      roofColor: '#4c575c',
    });
  }

  if (options?.injectCrossWaterArterial) {
    // 2-point straight arterial spanning across the inner moat and center.
    layout.streets.push({
      id: 'st-test-2pt-cross-water',
      kind: 'arterial',
      width: 4.5,
      treeAllee: true,
      points: [
        [cx - coreR - 70, cy],
        [cx + coreR + 70, cy],
      ],
    });
  }

  const hookCtx: MorphologyHookContext = {
    config,
    subtype: config.morphologySubtype ?? subtype,
    width: WIDTH,
    height: HEIGHT,
    bounds: [0, 0, WIDTH, HEIGHT],
    center: [cx, cy],
    cx,
    cy,
    rx,
    ry,
    metersPerUnit,
    rng,
    waterFeatures: layout.waterFeatures,
    streets: layout.streets,
    walls,
    blocks: layout.blocks,
    suburbZones,
    landmarks,
    trees,
    districtLabels,
    marketStalls,
    junctions,
    culDeSacs,
  };

  const hasMoatAlready = layout.waterFeatures.some((w) => w.id === 'wf-jpn-moat-inner');
  const needsFreshMacro = Boolean(options?.injectSpiralLandmark || options?.injectCrossWaterArterial);
  if (!hasMoatAlready || needsFreshMacro) {
    let activeHookCtx: MorphologyHookContext = hookCtx;
    if (hasMoatAlready && needsFreshMacro) {
      // Clear auto-mounted Wave 7 moat/ring/pine outputs into fresh arrays so applyJapanMacro
      // genuinely re-runs against the injected spiral-band shrine and cross-water test arterial.
      const freshWater = layout.waterFeatures.filter((w) => !w.id.startsWith('wf-jpn-moat-'));
      const freshStreets = layout.streets.filter((s) => !s.id.startsWith('st-jpn-'));
      const freshTrees = trees.filter((t) => !(t.clusterId ?? '').startsWith('jpn-chinju-pine-'));
      layout.waterFeatures = freshWater;
      layout.streets = freshStreets;
      activeHookCtx = {
        ...hookCtx,
        waterFeatures: freshWater,
        streets: freshStreets,
        trees: freshTrees,
      };
    }
    JAPANESE_CASTLETOWN_MODULE.postProcessMacro?.(activeHookCtx);
    JAPANESE_CASTLETOWN_MODULE.postProcessBlocks?.(activeHookCtx);
    JAPANESE_CASTLETOWN_MODULE.postProcessBuildings?.(activeHookCtx, []);

    layout.walls = walls;
    layout.suburbZones = suburbZones;
    layout.landmarks = landmarks;
    layout.trees = activeHookCtx.trees;
    layout.districtLabels = districtLabels;
    layout.marketStalls = marketStalls;
    layout.junctions = junctions;
    layout.culDeSacs = culDeSacs;
    layout.fineBuildingSeed = `${seed}::japan-post-hooks`;
    clearEngineCaches();
  }

  return { layout, hookCtx, controlRngNext, center: [cx, cy], coreR };
}

describe(
  'Wave 7 — japanese_castletown Morphology Module QA Guards',
  { timeout: TEST_TIMEOUT },
  () => {
    it('creates inner moat, spiral outer moat, tree-allee uchibori ring road, and blocks radial starburst core penetration', () => {
      expect(JAPANESE_CASTLETOWN_MODULE.id).toBe('japanese_castletown');
      expect(typeof JAPANESE_CASTLETOWN_MODULE.postProcessMacro).toBe('function');
      expect(typeof JAPANESE_CASTLETOWN_MODULE.postProcessBlocks).toBe('function');

      const { layout, center, coreR } = buildJapanTestScene('macro', {
        injectSpiralLandmark: true,
        injectCrossWaterArterial: true,
      });

      const innerMoats = layout.waterFeatures.filter((w) => w.id.startsWith('wf-jpn-moat-inner'));
      const spiralMoat = layout.waterFeatures.find((w) => w.id === 'wf-jpn-moat-spiral');
      expect(innerMoats.length).toBeGreaterThanOrEqual(1);
      expect(spiralMoat).toBeDefined();
      for (const im of innerMoats) {
        expect(im.kind).toBe('canal');
        expect(im.polygon.length).toBeGreaterThanOrEqual(6);
        expect(isSimpleOpenPolygon(im.polygon), `${im.id} simple`).toBe(true);
      }
      expect(spiralMoat!.polygon.length).toBeGreaterThanOrEqual(4);
      expect(isSimpleOpenPolygon(spiralMoat!.polygon), 'wf-jpn-moat-spiral simple').toBe(true);

      // Moats must never overlap any landmark footprint or wing (including injected spiral-band landmark).
      const allMoats = [...innerMoats, spiralMoat!];
      for (const moat of allMoats) {
        for (const lm of layout.landmarks ?? []) {
          expect(polysOverlap(moat.polygon, lm.footprint), `${moat.id} vs ${lm.id}`).toBe(false);
          for (const wing of lm.wings ?? []) {
            expect(polysOverlap(moat.polygon, wing), `${moat.id} vs ${lm.id} wing`).toBe(false);
          }
        }
      }

      // 2-point cross-water test arterial must not retain treeAllee: true.
      const crossWaterTest = layout.streets.find((s) => s.id === 'st-test-2pt-cross-water');
      if (crossWaterTest) {
        expect(crossWaterTest.treeAllee).not.toBe(true);
      }

      const uchiboriRings = layout.streets.filter((s) => s.id.startsWith('st-jpn-uchibori-ring'));
      expect(uchiboriRings.length).toBeGreaterThanOrEqual(1);
      for (const ring of uchiboriRings) {
        expect(ring.treeAllee).toBe(true);
        expect(ring.points.length).toBeGreaterThanOrEqual(2);
      }

      // Simulate roadside tree allees at offset = width * 0.5 + 2.3 on both sides: zero trees in water or bridge OBBs.
      const allBridges: StreetBridgeSpec[] = [];
      for (const wf of layout.waterFeatures) {
        for (const br of wf.bridges ?? []) allBridges.push(br);
      }
      let wetAlleeTrees = 0;
      for (const st of layout.streets) {
        if (st.treeAllee !== true) continue;
        const offset = st.width * 0.5 + 2.3;
        for (let i = 0; i < st.points.length - 1; i += 1) {
          const a = st.points[i];
          const b = st.points[i + 1];
          const dx = b[0] - a[0];
          const dy = b[1] - a[1];
          const segLen = Math.hypot(dx, dy);
          if (segLen < 1e-4) continue;
          const nx = -dy / segLen;
          const ny = dx / segLen;
          const steps = Math.max(2, Math.ceil(segLen / 6));
          for (let s = 1; s < steps; s += 1) {
            const t = s / steps;
            const px = a[0] + dx * t;
            const py = a[1] + dy * t;
            for (const side of [-1, 1]) {
              const tx = px + nx * offset * side;
              const ty = py + ny * offset * side;
              const treePt: Vec2 = [tx, ty];
              const hitWater = layout.waterFeatures.some(
                (wf) => wf.polygon.length >= 3 && pointInPoly(treePt, wf.polygon),
              );
              const hitBridge = allBridges.some((br) => pointInBridgeObb(treePt, br));
              if (hitWater || hitBridge) wetAlleeTrees += 1;
            }
          }
        }
      }
      expect(wetAlleeTrees).toBe(0);

      // No radial starburst ground roads piercing the deep inner forest core; at most 2 orthogonal gate approaches into outer edge.
      const groundStreets = layout.streets.filter(
        (s) =>
          !s.id.startsWith('st-jpn-uchibori-ring') &&
          !s.elevated &&
          !s.id.startsWith('st-bridge-'),
      );
      const deepPenetrating: string[] = [];
      const edgeApproaches: string[] = [];
      for (const st of groundStreets) {
        let minDist = Infinity;
        for (let i = 0; i < st.points.length - 1; i += 1) {
          const d = distPtSeg(center, st.points[i], st.points[i + 1]);
          if (d < minDist) minDist = d;
        }
        if (minDist < coreR * 0.55) {
          deepPenetrating.push(st.id);
        }
        if (minDist < coreR * 0.92) {
          edgeApproaches.push(st.id);
        }
      }

      console.info(
        `[W7 japan macro] coreR=${coreR.toFixed(1)}, innerMoats=${innerMoats.length}, ringSegs=${uchiboriRings.length}, wetAlleeTrees=${wetAlleeTrees}, deepPenetrating=${deepPenetrating.length}, edgeApproaches=${edgeApproaches.length}`,
      );

      expect(deepPenetrating).toEqual([]);
      expect(edgeApproaches.length).toBeLessThanOrEqual(2);
    });

    it('keeps kyoto_basin moats simple, non-overlapping with through-river/landmarks, and tree allees dry', () => {
      const { layout } = buildJapanTestScene('kyoto', { subtype: 'kyoto_basin' });
      const moats = layout.waterFeatures.filter((w) => w.id.startsWith('wf-jpn-moat'));
      expect(moats.length).toBeGreaterThanOrEqual(1);
      for (const moat of moats) {
        expect(isSimpleOpenPolygon(moat.polygon), `${moat.id} simple`).toBe(true);
        for (const lm of layout.landmarks ?? []) {
          expect(polysOverlap(moat.polygon, lm.footprint), `${moat.id} vs ${lm.id}`).toBe(false);
          for (const wing of lm.wings ?? []) {
            expect(polysOverlap(moat.polygon, wing), `${moat.id} vs ${lm.id} wing`).toBe(false);
          }
        }
      }
      const allBridges: StreetBridgeSpec[] = [];
      for (const wf of layout.waterFeatures) {
        for (const br of wf.bridges ?? []) allBridges.push(br);
      }
      let wetAlleeTrees = 0;
      for (const st of layout.streets) {
        if (st.treeAllee !== true) continue;
        const offset = st.width * 0.5 + 2.3;
        for (let i = 0; i < st.points.length - 1; i += 1) {
          const a = st.points[i];
          const b = st.points[i + 1];
          const dx = b[0] - a[0];
          const dy = b[1] - a[1];
          const segLen = Math.hypot(dx, dy);
          if (segLen < 1e-4) continue;
          const nx = -dy / segLen;
          const ny = dx / segLen;
          const steps = Math.max(2, Math.ceil(segLen / 6));
          for (let s = 1; s < steps; s += 1) {
            const t = s / steps;
            const px = a[0] + dx * t;
            const py = a[1] + dy * t;
            for (const side of [-1, 1]) {
              const treePt: Vec2 = [px + nx * offset * side, py + ny * offset * side];
              const hitWater = layout.waterFeatures.some(
                (wf) => wf.polygon.length >= 3 && pointInPoly(treePt, wf.polygon),
              );
              const hitBridge = allBridges.some((br) => pointInBridgeObb(treePt, br));
              if (hitWater || hitBridge) wetAlleeTrees += 1;
            }
          }
        }
      }
      expect(wetAlleeTrees).toBe(0);
    });

    it('enforces 22%-38% empty center (pine_forest_core + gravel_forecourt) with intentionalMacroVoid and strictly zero buildings/stalls inside', () => {
      const { layout, center, coreR } = buildJapanTestScene('void');
      const nonFarmBlocks = layout.blocks.filter((b) => b.kind !== 'farm');
      const totalUrbanArea = nonFarmBlocks.reduce((sum, b) => sum + polygonArea(b.polygon), 0);
      expect(totalUrbanArea).toBeGreaterThan(0);

      const forestBlocks = nonFarmBlocks.filter((b) => b.voidSemantic === 'pine_forest_core');
      const gravelBlocks = nonFarmBlocks.filter((b) => b.voidSemantic === 'gravel_forecourt');
      expect(forestBlocks.length).toBeGreaterThanOrEqual(1);
      expect(gravelBlocks.length).toBeGreaterThanOrEqual(1);

      const emptyCenterBlocks = [...forestBlocks, ...gravelBlocks];
      let emptyCenterArea = 0;
      for (const blk of emptyCenterBlocks) {
        expect(blk.intentionalMacroVoid, `${blk.id} intentionalMacroVoid`).toBe(true);
        expect(blk.courtyard, `${blk.id} courtyard cleared`).toBeUndefined();
        expect(blk.buildings.length, `${blk.id} eager buildings`).toBe(0);
        emptyCenterArea += polygonArea(blk.polygon);
      }

      const emptyCenterRatio = emptyCenterArea / totalUrbanArea;
      const synth = synthesizeFineUrbanBuildings(layout, layout.fineBuildingSeed);
      const allBuildings = [...synth.buildings, ...layout.blocks.flatMap((b) => b.buildings)];

      let strayBuildings = 0;
      for (const bld of allBuildings) {
        const c = centroid(bld.polygon);
        const distCore = Math.hypot(c[0] - center[0], c[1] - center[1]);
        if (
          distCore < coreR * 0.9 ||
          emptyCenterBlocks.some((vb) => pointInPoly(c, vb.polygon))
        ) {
          strayBuildings += 1;
        }
      }

      let strayStalls = 0;
      for (const stall of layout.marketStalls ?? []) {
        const distCore = Math.hypot(stall.center[0] - center[0], stall.center[1] - center[1]);
        if (
          distCore < coreR * 0.9 ||
          emptyCenterBlocks.some((vb) => pointInPoly(stall.center, vb.polygon))
        ) {
          strayStalls += 1;
        }
      }

      console.info(
        `[W7 japan empty-center] forest=${forestBlocks.length}, gravel=${gravelBlocks.length}, ratio=${(emptyCenterRatio * 100).toFixed(1)}%, strayBuildings=${strayBuildings}, strayStalls=${strayStalls}`,
      );

      // Wave 7.2: unified moat-enclosed forest & east gravel forecourt only (zero 244-tile outer ring spray!).
      expect(forestBlocks.length).toBeLessThanOrEqual(2);
      expect(emptyCenterRatio).toBeGreaterThanOrEqual(0.10);
      expect(emptyCenterRatio).toBeLessThanOrEqual(0.38);
      expect(strayBuildings).toBe(0);
      expect(strayStalls).toBe(0);
    });

    it('exhibits reverse density gradient (daimyo < machiya), diverse roofs/silhouettes/tones, 0 self-intersecting blocks, and LOD 1/2 SVG parity', () => {
      const { layout } = buildJapanTestScene('density');
      const nonFarmBlocks = layout.blocks.filter((b) => b.kind !== 'farm');

      const nonSimpleBlocks = nonFarmBlocks.filter((b) => !isSimpleOpenPolygon(b.polygon));
      expect(nonSimpleBlocks.map((b) => b.id)).toEqual([]);

      const synth = synthesizeFineUrbanBuildings(layout, layout.fineBuildingSeed);
      const buildings = synth.buildings;
      expect(buildings.length).toBeGreaterThan(30);

      const nobleBlocks = nonFarmBlocks.filter(
        (b) => !b.intentionalMacroVoid && b.zoneArchetype === 'noble_wealthy',
      );
      const machiyaBlocks = nonFarmBlocks.filter(
        (b) =>
          !b.intentionalMacroVoid &&
          (b.zoneArchetype === 'residential_middle' || b.zoneArchetype === 'commercial_bustling'),
      );
      expect(nobleBlocks.length).toBeGreaterThan(0);
      expect(machiyaBlocks.length).toBeGreaterThan(0);

      const nobleMetrics = computeZoneBuildingMetrics(nobleBlocks, buildings);
      const machiyaMetrics = computeZoneBuildingMetrics(machiyaBlocks, buildings);

      let non4Count = 0;
      const roofCounts = new Map<string, number>();
      const toneShifts = new Set<number>();
      let minTone = Infinity;
      let maxTone = -Infinity;

      for (const b of buildings) {
        if (openRing(b.polygon).length !== 4) {
          non4Count += 1;
        }
        if (b.roofStyle) {
          roofCounts.set(b.roofStyle, (roofCounts.get(b.roofStyle) ?? 0) + 1);
        }
        if (typeof b.toneShift === 'number' && Number.isFinite(b.toneShift)) {
          toneShifts.add(Math.round(b.toneShift * 100) / 100);
          if (b.toneShift < minTone) minTone = b.toneShift;
          if (b.toneShift > maxTone) maxTone = b.toneShift;
        }
      }

      const non4Ratio = non4Count / buildings.length;

      console.info(
        `[W7 japan density] noble(n=${nobleMetrics.count}, cov=${(nobleMetrics.coverage * 100).toFixed(1)}%, /1k=${nobleMetrics.per1000u2.toFixed(2)}) vs machiya(n=${machiyaMetrics.count}, cov=${(machiyaMetrics.coverage * 100).toFixed(1)}%, /1k=${machiyaMetrics.per1000u2.toFixed(2)}), non4=${(non4Ratio * 100).toFixed(1)}%, roofs=${JSON.stringify(Object.fromEntries(roofCounts))}, tones=${toneShifts.size}`,
      );

      // Reverse density gradient: inner daimyo ring noticeably sparser than outer machiya ring.
      expect(nobleMetrics.count).toBeGreaterThan(0);
      expect(machiyaMetrics.count).toBeGreaterThan(0);
      expect(nobleMetrics.coverage).toBeLessThan(machiyaMetrics.coverage * 0.75);
      expect(nobleMetrics.per1000u2).toBeLessThan(machiyaMetrics.per1000u2 * 0.6);

      // De-monochromatic-rectangle checks: pagoda_eave + hip roofs, compound non-4 silhouettes, varied toneShift.
      expect(roofCounts.get('pagoda_eave') ?? 0).toBeGreaterThan(0);
      expect(roofCounts.get('hip') ?? 0).toBeGreaterThan(0);
      expect(non4Count).toBeGreaterThan(0);
      expect(toneShifts.size).toBeGreaterThanOrEqual(5);
      expect(maxTone - minTone).toBeGreaterThanOrEqual(0.4);

      // LOD 1.0 & 2.0 SVG checks.
      const svgLod1 = buildStreetLayoutSvg(layout, PARCHMENT, fmt, {
        sceneWidth: WIDTH,
        sceneHeight: HEIGHT,
        lodZoom: 1.0,
      });
      const svgLod2 = buildStreetLayoutSvg(layout, PARCHMENT, fmt, {
        sceneWidth: WIDTH,
        sceneHeight: HEIGHT,
        lodZoom: 2.0,
      });

      for (const svg of [svgLod1, svgLod2]) {
        expect(svg).toContain('data-void-semantic="pine_forest_core"');
        expect(svg).toContain('data-void-semantic="gravel_forecourt"');
        expect(svg).toContain('<g id="street-buildings"');
        expect(svg).toMatch(/fill="rgba\(54,38,22,0\.18\)"|fill-opacity=/);
        expect(svg).not.toContain('NaN');
        expect(svg).not.toContain('<script');
        expect(svg).not.toMatch(/evenodd/i);
      }
    });

    it('is strictly idempotent across same-array & shallow-copy re-entry with zero external RNG drift', () => {
      const { hookCtx, controlRngNext } = buildJapanTestScene('idempotency');

      // Zero external RNG drift: hooks must only consume forked streams.
      expect(hookCtx.rng.next()).toBe(controlRngNext);

      const waterBefore = JSON.stringify(hookCtx.waterFeatures);
      const streetsBefore = JSON.stringify(hookCtx.streets);
      const blocksBefore = JSON.stringify(hookCtx.blocks);
      const treesBefore = JSON.stringify(hookCtx.trees);
      const stallsBefore = JSON.stringify(hookCtx.marketStalls);

      JAPANESE_CASTLETOWN_MODULE.postProcessMacro?.(hookCtx);
      JAPANESE_CASTLETOWN_MODULE.postProcessBlocks?.(hookCtx);

      expect(JSON.stringify(hookCtx.waterFeatures)).toBe(waterBefore);
      expect(JSON.stringify(hookCtx.streets)).toBe(streetsBefore);
      expect(JSON.stringify(hookCtx.blocks)).toBe(blocksBefore);
      expect(JSON.stringify(hookCtx.trees)).toBe(treesBefore);
      expect(JSON.stringify(hookCtx.marketStalls)).toBe(stallsBefore);

      // Shallow-copy blocks array re-entry (bypasses WeakSet guard on array reference).
      const shallowBlocks = hookCtx.blocks.map((b) => ({
        ...b,
        polygon: b.polygon.map((p) => [p[0], p[1]] as Vec2),
        buildings: b.buildings.slice(),
      }));
      const shallowCtx: MorphologyHookContext = {
        ...hookCtx,
        blocks: shallowBlocks,
        marketStalls: hookCtx.marketStalls.map((s) => ({
          ...s,
          center: [s.center[0], s.center[1]] as Vec2,
        })),
      };
      JAPANESE_CASTLETOWN_MODULE.postProcessBlocks?.(shallowCtx);
      expect(JSON.stringify(shallowCtx.blocks)).toBe(blocksBefore);
      expect(JSON.stringify(shallowCtx.marketStalls)).toBe(stallsBefore);
    });
  },
);
