/**
 * World Map Studio — Wave 7 `organic_medieval` Morphology QA Guard
 * (`tests/engine/wave7-morph-organic.test.ts`)
 *
 * Verifies:
 *   1. `ORGANIC_MEDIEVAL_MODULE` macro & block hooks:
 *      - `treeAllee: true` ring/arterial corridors present
 *      - `kitchen_garden` & `lightwell` semantic voids tagged
 *      - `intentionalMacroVoid === true` blocks contain zero buildings
 *   2. `synthesizeFineUrbanBuildings` de-monochromatic-rectangle & Anti-Chandler guards:
 *      - >= 30% compound non-4-vertex L/U/T silhouettes
 *      - Multiple `roofStyle` values (`gable` and `hip`) and diverse `toneShift`
 *      - Tight historic party-wall neighbor spacing (mean & median)
 *   3. `buildStreetLayoutSvg` renders semantic voids & 2.5D roof shaded facets with zero errors
 */

import { describe, expect, it } from 'vitest';
import { createPrng } from '../../src/engine/prng';
import { resolveCityConfig } from '../../src/generators/city/cityConfigAndPalettes';
import { ORGANIC_MEDIEVAL_MODULE } from '../../src/generators/city/morphologies/organic';
import type { MorphologyHookContext } from '../../src/generators/city/morphologies/types';
import { CITY_BLUEPRINT_PRESETS } from '../../src/generators/cityBlueprintParser';
import {
  generateSettlementStreetMap,
  synthesizeFineUrbanBuildings,
} from '../../src/generators/organicCityEngine';
import { buildStreetLayoutSvg } from '../../src/renderer/drawStreetLayoutSvg';
import { getThemeTokens } from '../../src/themes';
import type { StreetLayoutScene, Vec2 } from '../../src/schema';

const TEST_TIMEOUT = 30_000;
const SCENE_WIDTH = 1600;
const SCENE_HEIGHT = 1000;

function openRing(poly: readonly Vec2[]): Vec2[] {
  if (poly.length < 2) return poly.slice();
  const f = poly[0];
  const l = poly[poly.length - 1];
  return Math.hypot(f[0] - l[0], f[1] - l[1]) < 1e-6 ? poly.slice(0, -1) : poly.slice();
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

function distPtSeg(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  if (len2 < 1e-12) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
  return Math.hypot(px - (ax + dx * t), py - (ay + dy * t));
}

function median(vals: readonly number[]): number {
  if (vals.length === 0) return 0;
  const s = vals.slice().sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) * 0.5;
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

interface GeometrySnapshot {
  streets: Array<{ id: string; kind: string; points: Vec2[] }>;
  walls: string;
  waterFeatures: string;
}

function captureGeometrySnapshot(layout: StreetLayoutScene): GeometrySnapshot {
  return {
    streets: layout.streets.map((s) => ({
      id: s.id,
      kind: s.kind,
      points: s.points.map((p) => [p[0], p[1]]),
    })),
    walls: JSON.stringify(layout.walls ?? []),
    waterFeatures: JSON.stringify(layout.waterFeatures),
  };
}

function generateOrganicPresetWithSnapshot(seedSuffix = 'default'): {
  layout: StreetLayoutScene;
  before: GeometrySnapshot;
} {
  const preset = CITY_BLUEPRINT_PRESETS.find(
    (p) => p.id === 'triple-ring-imperial-metropolis',
  );
  if (!preset) {
    throw new Error('Missing preset triple-ring-imperial-metropolis');
  }
  const seed = `w7-organic-${seedSuffix}`;
  const doc = generateSettlementStreetMap({
    seed,
    title: preset.name,
    settlementKind: preset.blueprint.settlementKind ?? 'capital',
    scaleKind: 'settlement',
    childBounds: { width: SCENE_WIDTH, height: SCENE_HEIGHT },
    cityBlueprint: {...preset.blueprint, urbanPattern:true},
  });
  const layout = doc.extensions['wms.streetLayout'] as unknown as StreetLayoutScene;
  const before = captureGeometrySnapshot(layout);
  const metersPerUnit = layout.metersPerUnit ?? 5;
  const rng = createPrng(`${seed}::morph-organic`);
  const config = resolveCityConfig(
    preset.blueprint.settlementKind ?? 'capital',
    preset.blueprint,
    [],
    metersPerUnit,
    rng.fork('config'),
  );
  const cx = layout.coreCenter?.[0] ?? SCENE_WIDTH * 0.5;
  const cy = layout.coreCenter?.[1] ?? SCENE_HEIGHT * 0.48;
  const suburbZones = layout.suburbZones ?? [];
  const walls = layout.walls ?? [];
  const landmarks = layout.landmarks ?? [];
  const trees = layout.trees ?? [];
  const districtLabels = layout.districtLabels ?? [];
  const marketStalls = layout.marketStalls ?? [];
  const junctions = layout.junctions ?? [];
  const culDeSacs = layout.culDeSacs ?? [];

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

  ORGANIC_MEDIEVAL_MODULE.postProcessMacro?.(ctx);
  ORGANIC_MEDIEVAL_MODULE.postProcessBlocks?.(ctx);

  if (layout.walls || walls.length > 0) layout.walls = walls;
  if (layout.suburbZones || suburbZones.length > 0) layout.suburbZones = suburbZones;
  if (layout.landmarks || landmarks.length > 0) layout.landmarks = landmarks;
  if (layout.trees || trees.length > 0) layout.trees = trees;
  if (layout.districtLabels || districtLabels.length > 0) {
    layout.districtLabels = districtLabels;
  }
  if (layout.marketStalls || marketStalls.length > 0) layout.marketStalls = marketStalls;
  if (layout.junctions || junctions.length > 0) layout.junctions = junctions;
  if (layout.culDeSacs || culDeSacs.length > 0) layout.culDeSacs = culDeSacs;

  return { layout, before };
}

function generateOrganicPresetLayout(seedSuffix = 'default'): StreetLayoutScene {
  return generateOrganicPresetWithSnapshot(seedSuffix).layout;
}

describe(
  'Wave 7 — organic_medieval Morphology Module QA Guards',
  { timeout: TEST_TIMEOUT },
  () => {
    it('wires macro ring allees, semantic breathing voids, protects intentionalMacroVoid blocks, and preserves geometry', () => {
      expect(ORGANIC_MEDIEVAL_MODULE.id).toBe('organic_medieval');
      expect(ORGANIC_MEDIEVAL_MODULE.profile.allowWideBuildingSpacing).toBe(false);
      expect(ORGANIC_MEDIEVAL_MODULE.profile.partyWallGapM[1]).toBeLessThanOrEqual(0.35);

      const { layout, before } = generateOrganicPresetWithSnapshot('hooks');

      // 100% zero mutation on street counts/points, walls, and waterFeatures geometry
      expect(layout.streets.length).toBe(before.streets.length);
      for (let i = 0; i < before.streets.length; i += 1) {
        expect(layout.streets[i].id).toBe(before.streets[i].id);
        expect(layout.streets[i].kind).toBe(before.streets[i].kind);
        expect(layout.streets[i].points).toEqual(before.streets[i].points);
      }
      expect(JSON.stringify(layout.walls ?? [])).toBe(before.walls);
      expect(JSON.stringify(layout.waterFeatures)).toBe(before.waterFeatures);

      const synth = synthesizeFineUrbanBuildings(layout, layout.fineBuildingSeed);

      const alleeStreets = layout.streets.filter((s) => s.treeAllee === true);
      const kitchenGardenBlocks = layout.blocks.filter(
        (b) => b.voidSemantic === 'kitchen_garden',
      );
      const lightwellBlocks = layout.blocks.filter((b) => b.voidSemantic === 'lightwell');
      const macroVoidBlocks = layout.blocks.filter(
        (b) => b.intentionalMacroVoid === true,
      );

      // Every non-farm block with a usable courtyard must have a semantic void fill (0 bare courtyards)
      const bareCourtyardBlocks = layout.blocks.filter(
        (b) =>
          b.kind !== 'farm' &&
          Array.isArray(b.courtyard) &&
          b.courtyard.length >= 3 &&
          b.voidSemantic !== 'kitchen_garden' &&
          b.voidSemantic !== 'lightwell',
      );

      let voidBuildingHits = 0;
      for (const vb of macroVoidBlocks) {
        expect(vb.buildings.length, `${vb.id} eager buildings`).toBe(0);
        expect(vb.courtyard, `${vb.id} courtyard cleared`).toBeUndefined();
        const r = openRing(vb.polygon);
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
        for (const bld of synth.buildings) {
          const c = centroid(bld.polygon);
          if (c[0] < minX || c[0] > maxX || c[1] < minY || c[1] > maxY) continue;
          if (pointInPoly(c, vb.polygon)) {
            voidBuildingHits += 1;
          }
        }
      }

      // Outer-wall hedgerow grove assertions (`om-grove-*`)
      const omGroves = (layout.trees ?? []).filter(
        (t) => t.kind === 'grove' && t.clusterId?.startsWith('om-grove-'),
      );
      const outerWall = (layout.walls ?? [])
        .slice()
        .sort((a, b) => polygonArea(b.outerRing) - polygonArea(a.outerRing))[0];

      let groveViolations = 0;
      for (const tree of omGroves) {
        const pt = tree.position;
        if (outerWall) {
          if (pointInPoly(pt, outerWall.outerRing)) groveViolations += 1;
          if (outerWall.moatOuterRing && outerWall.moatOuterRing.length >= 3) {
            if (pointInPoly(pt, outerWall.moatOuterRing)) groveViolations += 1;
          }
        }
        for (const wf of layout.waterFeatures) {
          if (wf.polygon.length >= 3 && pointInPoly(pt, wf.polygon)) {
            groveViolations += 1;
          }
        }
        for (const lm of layout.landmarks ?? []) {
          if (lm.footprint.length >= 3 && pointInPoly(pt, lm.footprint)) {
            groveViolations += 1;
          }
        }
        for (const bld of synth.buildings) {
          if (bld.polygon.length >= 3 && pointInPoly(pt, bld.polygon)) {
            groveViolations += 1;
          }
        }
        for (const st of layout.streets) {
          const halfW = st.width * 0.5;
          for (let i = 0; i < st.points.length - 1; i += 1) {
            const a = st.points[i];
            const b = st.points[i + 1];
            if (distPtSeg(pt[0], pt[1], a[0], a[1], b[0], b[1]) < halfW) {
              groveViolations += 1;
              break;
            }
          }
        }
      }

      console.info(
        `[W7 organic hooks] allees=${alleeStreets.length}, kitchen_garden=${kitchenGardenBlocks.length}, lightwell=${lightwellBlocks.length}, bareCourtyards=${bareCourtyardBlocks.length}, macroVoids=${macroVoidBlocks.length}, voidHits=${voidBuildingHits}, omGroves=${omGroves.length}, groveViolations=${groveViolations}`,
      );

      expect(alleeStreets.length).toBeGreaterThanOrEqual(1);
      expect(kitchenGardenBlocks.length).toBeGreaterThanOrEqual(1);
      expect(lightwellBlocks.length).toBeGreaterThanOrEqual(1);
      expect(bareCourtyardBlocks.length).toBe(0);
      expect(macroVoidBlocks.length).toBeGreaterThanOrEqual(1);
      expect(voidBuildingHits).toBe(0);
      expect(omGroves.length).toBeGreaterThanOrEqual(6);
      expect(omGroves.length).toBeLessThanOrEqual(45);
      expect(groveViolations).toBe(0);
    });

    it('synthesizes non-monochromatic compound L/U/T silhouettes while preserving historic party-wall tightness', () => {
      const layout = generateOrganicPresetLayout('massing');
      const synth = synthesizeFineUrbanBuildings(layout, layout.fineBuildingSeed);
      const buildings = synth.buildings;
      expect(buildings.length).toBeGreaterThan(50);

      let non4Count = 0;
      const roofCounts = new Map<string, number>();
      const toneShifts = new Set<number>();
      let minTone = Infinity;
      let maxTone = -Infinity;

      for (const b of buildings) {
        const verts = openRing(b.polygon);
        if (verts.length !== 4) {
          non4Count += 1;
        }
        if (b.roofStyle) {
          roofCounts.set(b.roofStyle, (roofCounts.get(b.roofStyle) ?? 0) + 1);
        }
        if (typeof b.toneShift === 'number') {
          toneShifts.add(Math.round(b.toneShift * 100) / 100);
          if (b.toneShift < minTone) minTone = b.toneShift;
          if (b.toneShift > maxTone) maxTone = b.toneShift;
        }
      }

      const non4Ratio = non4Count / buildings.length;

      // Measure historic party-wall nearest-neighbor distance (Anti-Chandler check)
      const mpu = layout.metersPerUnit ?? 5;
      const resBlocks = layout.blocks.filter(
        (b) => !b.intentionalMacroVoid && b.zoneArchetype === 'residential_middle',
      );
      const nnGapsM: number[] = [];

      for (const blk of resBlocks) {
        const br = openRing(blk.polygon);
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const p of br) {
          if (p[0] < minX) minX = p[0];
          if (p[1] < minY) minY = p[1];
          if (p[0] > maxX) maxX = p[0];
          if (p[1] > maxY) maxY = p[1];
        }
        const inside: typeof buildings = [];
        for (const bld of buildings) {
          const c = centroid(bld.polygon);
          if (c[0] < minX || c[0] > maxX || c[1] < minY || c[1] > maxY) continue;
          if (pointInPoly(c, blk.polygon)) inside.push(bld);
        }
        if (inside.length < 2) continue;

        const sample = inside.slice(0, 18);
        for (let i = 0; i < sample.length; i += 1) {
          const pi = openRing(sample[i].polygon);
          let best = Infinity;
          for (let j = 0; j < sample.length; j += 1) {
            if (i === j) continue;
            const pj = openRing(sample[j].polygon);
            for (const a of pi) {
              for (let k = 0; k < pj.length; k += 1) {
                const c0 = pj[k];
                const c1 = pj[(k + 1) % pj.length];
                const d = distPtSeg(a[0], a[1], c0[0], c0[1], c1[0], c1[1]);
                if (d < best) best = d;
              }
            }
          }
          if (best < Infinity) nnGapsM.push(best * mpu);
        }
        if (nnGapsM.length >= 1500) break;
      }

      const avgGapM =
        nnGapsM.length > 0
          ? nnGapsM.reduce((sum, v) => sum + v, 0) / nnGapsM.length
          : Infinity;
      const medGapM = median(nnGapsM);

      console.info(
        `[W7 organic massing] n=${buildings.length}, non4=${non4Count} (${(non4Ratio * 100).toFixed(1)}%), roofs=${JSON.stringify(Object.fromEntries(roofCounts))}, tones=${toneShifts.size} [${minTone.toFixed(2)}..${maxTone.toFixed(2)}], nnGapM mean=${avgGapM.toFixed(2)}m med=${medGapM.toFixed(2)}m (samples=${nnGapsM.length})`,
      );

      expect(non4Ratio).toBeGreaterThanOrEqual(0.3);
      expect(roofCounts.get('gable') ?? 0).toBeGreaterThan(0);
      expect(roofCounts.get('hip') ?? 0).toBeGreaterThan(0);
      expect(roofCounts.size).toBeGreaterThanOrEqual(2);
      expect(toneShifts.size).toBeGreaterThanOrEqual(5);
      expect(maxTone - minTone).toBeGreaterThanOrEqual(0.5);
      expect(nnGapsM.length).toBeGreaterThan(20);
      expect(avgGapM).toBeLessThanOrEqual(3.5);
      expect(medGapM).toBeLessThanOrEqual(0.35);
    });

    it('renders SVG with semantic void paths and 2.5D roof shaded faces without errors', () => {
      const layout = generateOrganicPresetLayout('svg');
      const theme = getThemeTokens('parchment-fantasy');
      const fmt = (n: number): string => (Math.round(n * 10) / 10).toString();

      const svgMacro = buildStreetLayoutSvg(layout, theme, fmt, {
        sceneWidth: SCENE_WIDTH,
        sceneHeight: SCENE_HEIGHT,
        lodZoom: 1.0,
      });

      expect(svgMacro).toContain('data-void-semantic="kitchen_garden"');
      expect(svgMacro).toContain('data-void-semantic="lightwell"');
      expect(svgMacro).toContain('<g id="street-buildings"');
      expect(svgMacro).toMatch(/fill="rgba\(54,38,22,0\.18\)"|fill-opacity=/);
      expect(svgMacro).not.toContain('NaN');
      expect(svgMacro).not.toContain('<script');

      const svgStreet = buildStreetLayoutSvg(layout, theme, fmt, {
        sceneWidth: SCENE_WIDTH,
        sceneHeight: SCENE_HEIGHT,
        lodZoom: 2.0,
      });
      expect(svgStreet).toContain('data-void-semantic="kitchen_garden"');
      expect(svgStreet).toContain('data-void-semantic="lightwell"');
      expect(svgStreet).toContain('<g id="street-buildings"');
      expect(svgStreet).toContain('fill-opacity=');
      expect(svgStreet).not.toContain('NaN');
    });
  },
);
