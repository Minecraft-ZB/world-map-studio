/**
 * World Map Studio — Wave 7 Imperial Grid Morphology QA Guards
 * (`tests/engine/wave7-morph-imperial.test.ts`)
 *
 * Verifies `IMPERIAL_GRID_MODULE` mounted through the real
 * `generateSettlementStreetMap` pipeline (macro + blocks + postProcessBuildings):
 *   - Three-Seas linked lake (`wf-imp-three-seas`) is a valid simple polygon,
 *     clear of palace/landmark footprints & wings, all wall rings/segments,
 *     existing water features, main N–S central axis arterial, and all
 *     synthesized + block-attached buildings (zero vertex/edge overlaps).
 *   - Imperial `treeAllee` avenues pass `1.0u` dense sampling along both
 *     centerline and bilateral normal offsets against all water polygons and
 *     bridge deck OBBs, and reject injected 2-point cross-water straight arterials.
 *   - Landmark-overlapping blocks (incl. `wings`) and open stone plazas remain
 *     completely un-tinted (`voidSemantic === undefined`), while all other
 *     non-farm/non-dock blocks have semantic voids (`0` bare courtyards).
 *   - Wave 6 anti-hollow guards hold on both `wave7-imperial-grid-qa-01` and
 *     `w6-guard-eastern-imperial-grid-capital` (`hutongs >= 80`, `palaceWings >= 9`,
 *     strict `pureHollow === 0`, `medianFill >= 0.55`, `sparseCenterEmptyPct < 0.32`).
 *   - Zero external RNG drift and strict coordinate-level idempotency across
 *     same-context and `structuredClone` deep-copy re-entry.
 *   - Diverse `courtyard_wing`/`hip` roofs + `toneShift` + LOD 1/2 SVG semantic
 *     voids & 2.5D roof shading without `evenodd`.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  STREET_LAYOUT_EXTENSION_KEY,
  buildRenderScene,
  clearEngineCaches,
  generateSettlementStreetMap,
  synthesizeFineUrbanBuildings,
} from '../../src/engine';
import { FastXoshiroPrng } from '../../src/generators/buildingSynthesizer';
import { resolveCityConfig } from '../../src/generators/city/cityConfigAndPalettes';
import { IMPERIAL_GRID_MODULE } from '../../src/generators/city/morphologies/imperial';
import { MORPHOLOGY_MODULES } from '../../src/generators/city/morphologies/index';
import type {
  CityMorphologyModule,
  MorphologyHookContext,
} from '../../src/generators/city/morphologies/types';
import { CITY_BLUEPRINT_PRESETS } from '../../src/generators/cityBlueprintParser';
import { buildStreetLayoutSvg, exportToSvg } from '../../src/renderer';
import type {
  CityBlueprintSpec,
  MapDocumentV1,
  RenderedCityLandmark,
  StreetBlockZone,
  StreetBridgeSpec,
  StreetLayoutScene,
  StreetSegment,
  Vec2,
} from '../../src/schema';
import { getThemeTokens } from '../../src/themes';

const WIDTH = 1600;
const HEIGHT = 1000;
const TEST_TIMEOUT = 30_000;
const PARCHMENT = getThemeTokens('parchment-fantasy');
const fmt = (n: number): string => (Math.round(n * 100) / 100).toString();

const URBAN_KINDS = new Set([
  'residential',
  'commercial',
  'mixed',
  'civic',
  'industrial',
  'market',
  'noble',
  'workshop',
  'harbor',
  'slum',
]);

const MODULES_MUT = MORPHOLOGY_MODULES as unknown as Record<string, CityMorphologyModule>;
let originalImperialModule: CityMorphologyModule;

beforeAll(() => {
  originalImperialModule = MODULES_MUT.imperial_grid;
  MODULES_MUT.imperial_grid = IMPERIAL_GRID_MODULE;
});

afterAll(() => {
  MODULES_MUT.imperial_grid = originalImperialModule;
});

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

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
  const t = clamp(((pt[0] - a[0]) * dx + (pt[1] - a[1]) * dy) / len2, 0, 1);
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

function polygonsOverlap(polyA: readonly Vec2[], polyB: readonly Vec2[]): boolean {
  const a = openRing(polyA);
  const b = openRing(polyB);
  if (a.length < 3 || b.length < 3) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (pointInPoly(a[i], b)) return true;
  }
  for (let i = 0; i < b.length; i += 1) {
    if (pointInPoly(b[i], a)) return true;
  }
  for (let i = 0; i < a.length; i += 1) {
    const a1 = a[i];
    const a2 = a[(i + 1) % a.length];
    for (let j = 0; j < b.length; j += 1) {
      const b1 = b[j];
      const b2 = b[(j + 1) % b.length];
      if (segsProperlyCross(a1, a2, b1, b2)) return true;
    }
  }
  return false;
}

function polylineCrossesPoly(pts: readonly Vec2[], poly: readonly Vec2[]): boolean {
  const r = openRing(poly);
  if (pts.length < 2 || r.length < 3) return false;
  for (let i = 0; i < pts.length - 1; i += 1) {
    const a = pts[i];
    const b = pts[i + 1];
    if (pointInPoly(a, r) || pointInPoly(b, r)) return true;
    for (let j = 0; j < r.length; j += 1) {
      if (segsProperlyCross(a, b, r[j], r[(j + 1) % r.length])) return true;
    }
  }
  return false;
}

function pointInBridgeObb(pt: Vec2, br: StreetBridgeSpec, pad = 0): boolean {
  const dx = pt[0] - br.position[0];
  const dy = pt[1] - br.position[1];
  const c = Math.cos(-br.angle);
  const s = Math.sin(-br.angle);
  const along = dx * c - dy * s;
  const across = dx * s + dy * c;
  const halfLen = (br.length ?? Math.max(br.width * 2.2, 18)) * 0.5 + pad;
  const halfW = br.width * 0.5 + pad;
  return Math.abs(along) <= halfLen && Math.abs(across) <= halfW;
}

function sampleInteriorWithNormals(
  pts: readonly Vec2[],
  stepU = 1.0,
): Array<{ pt: Vec2; nx: number; ny: number }> {
  if (pts.length <= 1) return [];
  const out: Array<{ pt: Vec2; nx: number; ny: number }> = [];
  for (let i = 0; i < pts.length - 1; i += 1) {
    const a = pts[i];
    const b = pts[i + 1];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy);
    if (len < 1e-6) continue;
    const nx = -dy / len;
    const ny = dx / len;
    const steps = Math.max(2, Math.ceil(len / stepU));
    for (let s = 1; s < steps; s += 1) {
      const t = s / steps;
      out.push({ pt: [a[0] + dx * t, a[1] + dy * t], nx, ny });
    }
  }
  return out;
}

function isOpenStonePlaza(blk: StreetBlockZone): boolean {
  return (
    blk.id === 'plaza-ceremonial-forecourt' ||
    blk.id.startsWith('plaza-bridgehead-') ||
    (blk.kind === 'plaza' &&
      !blk.hasCourtyardGarden &&
      (!blk.courtyard || blk.courtyard.length < 3) &&
      blk.intentionalMacroVoid !== true)
  );
}

function blockOverlapsAnyLandmark(
  open: readonly Vec2[],
  landmarks: readonly RenderedCityLandmark[],
): boolean {
  if (open.length < 3) return false;
  for (const lm of landmarks) {
    if (pointInPoly(lm.position, open)) return true;
    if (lm.footprint.length >= 3 && polygonsOverlap(open, lm.footprint)) return true;
    for (const wing of lm.wings ?? []) {
      if (wing.length >= 3 && polygonsOverlap(open, wing)) return true;
    }
  }
  return false;
}

function median(vals: number[]): number {
  if (vals.length === 0) return 0;
  const s = vals.slice().sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) * 0.5;
}

function measureWave6Metrics(
  layout: StreetLayoutScene,
  buildings: ReturnType<typeof synthesizeFineUrbanBuildings>['buildings'],
) {
  const urbanBlocks = layout.blocks.filter((b) => URBAN_KINDS.has(b.kind));
  const byBlock = new Map<string, typeof buildings>();
  const boxes = urbanBlocks.map((b) => {
    const r = openRing(b.polygon);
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
    byBlock.set(b.id, []);
    return { b, r, minX, minY, maxX, maxY };
  });

  for (const bld of buildings) {
    const c = centroid(bld.polygon);
    for (const bx of boxes) {
      if (c[0] < bx.minX || c[0] > bx.maxX || c[1] < bx.minY || c[1] > bx.maxY) continue;
      if (pointInPoly(c, bx.r)) {
        byBlock.get(bx.b.id)!.push(bld);
        break;
      }
    }
  }

  let checkedLarge = 0;
  let sparseCenterEmpty = 0;
  let pureHollow = 0;
  const covsLarge: number[] = [];

  for (const blk of urbanBlocks) {
    const area = polygonArea(blk.polygon);
    const list = byBlock.get(blk.id) ?? [];
    if (area >= 40 && list.length === 0) pureHollow += 1;
    if (area >= 140) {
      checkedLarge += 1;
      const bArea = list.reduce((s, b) => s + polygonArea(b.polygon), 0);
      const cov = area > 0 ? Math.min(1, bArea / area) : 0;
      covsLarge.push(cov);
      const bc = centroid(blk.polygon);
      const cHit = list.some((b) => pointInPoly(bc, b.polygon));
      if (!cHit && cov < 0.45) sparseCenterEmpty += 1;
    }
  }

  return {
    pureHollow,
    medianFill: median(covsLarge),
    sparseCenterEmptyPct: checkedLarge > 0 ? sparseCenterEmpty / checkedLarge : 0,
  };
}

function clonePoints(pts: readonly Vec2[]): Vec2[] {
  return pts.map((p) => [p[0], p[1]]);
}

function snapshotWaterFeatures(list: readonly MorphologyHookContext['waterFeatures'][number][]) {
  return list.map((w) => ({
    id: w.id,
    kind: w.kind,
    polygon: clonePoints(w.polygon),
    centerline: w.centerline ? clonePoints(w.centerline) : undefined,
  }));
}

function snapshotStreets(list: readonly StreetSegment[]) {
  return list.map((s) => ({
    id: s.id,
    kind: s.kind,
    width: s.width,
    treeAllee: s.treeAllee,
    style: s.style,
    elevated: s.elevated,
    points: clonePoints(s.points),
  }));
}

function snapshotBlocks(list: readonly StreetBlockZone[]) {
  return list.map((b) => ({
    id: b.id,
    kind: b.kind,
    zoneArchetype: b.zoneArchetype,
    voidSemantic: b.voidSemantic,
    intentionalMacroVoid: b.intentionalMacroVoid,
    hasCourtyardGarden: b.hasCourtyardGarden,
    courtyard: b.courtyard ? clonePoints(b.courtyard) : undefined,
    polygon: clonePoints(b.polygon),
    buildingCount: b.buildings.length,
  }));
}

function getImperialBlueprint(): CityBlueprintSpec {
  const preset = CITY_BLUEPRINT_PRESETS.find((p) => p.id === 'eastern-imperial-grid-capital');
  return preset
    ? preset.blueprint
    : {
        title: '天京皇城',
        settlementKind: 'capital',
        stackMode: 'single',
        tiers: [],
        landmarks: [],
        namedStreets: [],
        morphology: 'imperial_grid',
        cityScale: 'megacity',
        wallRings: 2,
        waterFeatureMode: 'moat_ring',
        rawPrompt: 'imperial grid forbidden city three seas hutong avenues',
      };
}

function buildMountedImperialScene(
  seed: string,
  blueprintOverride?: CityBlueprintSpec,
): {
  doc: MapDocumentV1;
  layout: StreetLayoutScene;
} {
  clearEngineCaches();
  const blueprint = blueprintOverride ?? getImperialBlueprint();
  MODULES_MUT.imperial_grid = IMPERIAL_GRID_MODULE;
  const doc = generateSettlementStreetMap({
    seed,
    title: blueprint.title ?? '天京皇城',
    settlementKind: blueprint.settlementKind ?? 'capital',
    scaleKind: 'settlement',
    childBounds: { width: WIDTH, height: HEIGHT },
    cityBlueprint: {...blueprint, urbanPattern:true},
  });
  const layout = doc.extensions[STREET_LAYOUT_EXTENSION_KEY] as unknown as StreetLayoutScene;
  return { doc, layout };
}

function buildHookContextFromLayout(
  layout: StreetLayoutScene,
  seed: string,
  blueprintOverride?: CityBlueprintSpec,
): MorphologyHookContext {
  const blueprint = blueprintOverride ?? getImperialBlueprint();
  const rng = FastXoshiroPrng.fromSeed(seed);
  const metersPerUnit = layout.metersPerUnit ?? 5.0;
  const config = resolveCityConfig(
    blueprint.settlementKind ?? 'capital',
    blueprint,
    [],
    metersPerUnit,
    rng,
  );
  const cx = layout.coreCenter?.[0] ?? WIDTH * 0.5;
  const cy = layout.coreCenter?.[1] ?? HEIGHT * 0.48;
  return {
    config,
    subtype: config.morphologySubtype ?? 'default',
    width: WIDTH,
    height: HEIGHT,
    bounds: [0, 0, WIDTH, HEIGHT],
    center: [cx, cy],
    cx,
    cy,
    rx: WIDTH * config.rxRatio,
    ry: HEIGHT * config.ryRatio,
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
}

function cloneHookCtx(src: MorphologyHookContext, seed: string): MorphologyHookContext {
  return {
    ...src,
    rng: FastXoshiroPrng.fromSeed(seed),
    waterFeatures: structuredClone(src.waterFeatures),
    streets: structuredClone(src.streets),
    walls: structuredClone(src.walls),
    blocks: structuredClone(src.blocks),
    suburbZones: structuredClone(src.suburbZones),
    landmarks: structuredClone(src.landmarks),
    trees: structuredClone(src.trees),
    districtLabels: structuredClone(src.districtLabels),
    marketStalls: structuredClone(src.marketStalls),
    junctions: structuredClone(src.junctions),
    culDeSacs: structuredClone(src.culDeSacs),
  };
}

describe('Wave 7 imperial_grid morphology module (mounted full pipeline)', () => {
  it(
    'carves a simple Three-Seas lake avoiding landmarks/walls/water/central axis/buildings and keeps 1.0u tree-allee avenues dry & bridge-free',
    () => {
      expect(IMPERIAL_GRID_MODULE.id).toBe('imperial_grid');
      expect(typeof IMPERIAL_GRID_MODULE.postProcessMacro).toBe('function');
      expect(typeof IMPERIAL_GRID_MODULE.postProcessBlocks).toBe('function');
      expect(typeof IMPERIAL_GRID_MODULE.postProcessBuildings).toBe('function');

      const { layout } = buildMountedImperialScene('wave7-imperial-grid-qa-01');
      const threeSeas = layout.waterFeatures.find((w) => w.id === 'wf-imp-three-seas');
      expect(threeSeas).toBeDefined();
      expect(threeSeas!.kind).toBe('pond');
      expect(isSimpleOpenPolygon(threeSeas!.polygon)).toBe(true);
      expect(polygonArea(threeSeas!.polygon)).toBeGreaterThan(200);

      // Zero overlap against landmark positions, footprints, and wings.
      for (const lm of layout.landmarks ?? []) {
        expect(pointInPoly(lm.position, threeSeas!.polygon)).toBe(false);
        if (lm.footprint.length >= 3) {
          expect(polygonsOverlap(threeSeas!.polygon, lm.footprint)).toBe(false);
        }
        for (const wing of lm.wings ?? []) {
          if (wing.length >= 3) {
            expect(polygonsOverlap(threeSeas!.polygon, wing)).toBe(false);
          }
        }
      }

      // Zero overlap against all wall rings / wall segments.
      for (const wall of layout.walls ?? []) {
        const wallLines: Vec2[][] =
          wall.segments && wall.segments.length > 0 ? wall.segments : [wall.outerRing];
        for (const line of wallLines) {
          expect(polylineCrossesPoly(line, threeSeas!.polygon)).toBe(false);
        }
      }

      // Zero overlap against other existing water features.
      for (const wf of layout.waterFeatures) {
        if (wf.id === 'wf-imp-three-seas') continue;
        expect(polygonsOverlap(threeSeas!.polygon, wf.polygon)).toBe(false);
      }

      // Zero ground non-bridge streets wading through Three Seas (and main N–S axis intact).
      const wadingStreets: string[] = [];
      for (const st of layout.streets) {
        if (
          st.elevated ||
          st.id.startsWith('st-bridge-') ||
          st.style === 'monumental_bridge' ||
          st.style === 'viaduct' ||
          st.points.length < 2
        ) {
          continue;
        }
        if (polylineCrossesPoly(st.points, threeSeas!.polygon)) {
          wadingStreets.push(st.id);
        }
      }
      expect(wadingStreets).toEqual([]);

      // Zero synthesized or block-attached buildings overlapping Three Seas (vertices + edges).
      const synth = synthesizeFineUrbanBuildings(layout, layout.fineBuildingSeed);
      const allBuildings = [...synth.buildings, ...layout.blocks.flatMap((b) => b.buildings)];
      let lakeOverlaps = 0;
      for (const bld of allBuildings) {
        if (polygonsOverlap(bld.polygon, threeSeas!.polygon)) {
          lakeOverlaps += 1;
        }
      }
      expect(lakeOverlaps).toBe(0);

      // All treeAllee avenues clear of bridges/water at 1.0u along centerline AND bilateral allee offsets.
      const mpu = layout.metersPerUnit ?? 5.0;
      const rScale = clamp(1.4 / Math.max(0.01, mpu), 0.35, 1.15);
      const bridges: StreetBridgeSpec[] = layout.waterFeatures.flatMap((wf) => wf.bridges ?? []);
      const alleeStreets = layout.streets.filter((s) => s.treeAllee === true);
      expect(alleeStreets.length).toBeGreaterThanOrEqual(1);
      const badAllees: string[] = [];
      for (const st of alleeStreets) {
        if (
          st.id.startsWith('st-bridge-') ||
          st.id.startsWith('st-ext-') ||
          st.elevated === true ||
          st.kind === 'rail' ||
          st.style === 'monumental_bridge' ||
          st.style === 'viaduct'
        ) {
          badAllees.push(`${st.id}:meta`);
          continue;
        }
        const offset = st.width * 0.5 + Math.max(1.4, 2.3 * rScale);
        const samples = sampleInteriorWithNormals(st.points, 1.0);
        for (const smp of samples) {
          const checkPts: Vec2[] = [
            smp.pt,
            [smp.pt[0] + smp.nx * offset, smp.pt[1] + smp.ny * offset],
            [smp.pt[0] - smp.nx * offset, smp.pt[1] - smp.ny * offset],
          ];
          if (
            checkPts.some(
              (pt) =>
                layout.waterFeatures.some((wf) => pointInPoly(pt, wf.polygon)) ||
                bridges.some((br) => pointInBridgeObb(pt, br, 0)),
            )
          ) {
            badAllees.push(`${st.id}:water_or_bridge`);
            break;
          }
        }
      }
      expect(badAllees).toEqual([]);

      // Injected 2-point straight cross-water arterial must never receive treeAllee: true.
      const testCtx = cloneHookCtx(buildHookContextFromLayout(layout, 'wave7-2pt-test'), 'wave7-2pt-test');
      const seaPts = openRing(threeSeas!.polygon);
      const seaXs = seaPts.map((p) => p[0]);
      const seaYs = seaPts.map((p) => p[1]);
      const seaMidY = (Math.min(...seaYs) + Math.max(...seaYs)) * 0.5;
      const crossWaterSeg: StreetSegment = {
        id: 'st-test-2pt-cross-river',
        kind: 'arterial',
        width: 8,
        treeAllee: true,
        points: [
          [Math.min(...seaXs) - 80, seaMidY],
          [Math.max(...seaXs) + 80, seaMidY],
        ],
      };
      testCtx.streets.push(crossWaterSeg);
      IMPERIAL_GRID_MODULE.postProcessMacro?.(testCtx);
      const checkedCross = testCtx.streets.find((s) => s.id === 'st-test-2pt-cross-river');
      expect(checkedCross?.treeAllee).toBeFalsy();
    },
    TEST_TIMEOUT,
  );

  it(
    'protects landmarks (incl. wings) & open stone plazas from void paint, leaves zero bare blocks, preserves zero RNG drift, and is deeply idempotent',
    () => {
      const { layout } = buildMountedImperialScene('wave7-imperial-grid-qa-01');
      const landmarks = layout.landmarks ?? [];

      // Intentional macro-voids have 0 buildings & undefined courtyard.
      const macroVoids = layout.blocks.filter((b) => b.intentionalMacroVoid === true);
      expect(macroVoids.length).toBeGreaterThanOrEqual(1);
      for (const blk of macroVoids) {
        expect(blk.buildings.length).toBe(0);
        expect(blk.courtyard).toBeUndefined();
      }
      expect(macroVoids.some((b) => b.voidSemantic === 'kitchen_garden')).toBe(true);

      const synth = synthesizeFineUrbanBuildings(layout, layout.fineBuildingSeed);
      const allBuildings = [...synth.buildings, ...layout.blocks.flatMap((b) => b.buildings)];
      let macroVoidBuildings = 0;
      for (const bld of allBuildings) {
        const c = centroid(bld.polygon);
        if (macroVoids.some((vb) => pointInPoly(c, vb.polygon))) {
          macroVoidBuildings += 1;
        }
      }
      expect(macroVoidBuildings).toBe(0);

      // Landmark-overlapping blocks (incl. wings) & open stone plazas stay strictly un-tinted; all other non-farm/non-dock blocks have voidSemantic.
      const paintedProtected: string[] = [];
      const bareBlocks: string[] = [];
      for (const blk of layout.blocks) {
        if (blk.kind === 'farm' || blk.kind === 'dock') continue;
        const open = openRing(blk.polygon);
        const overlapsLm = blockOverlapsAnyLandmark(open, landmarks);
        const openPlaza = isOpenStonePlaza(blk);
        if (overlapsLm || openPlaza) {
          if (blk.voidSemantic !== undefined || blk.intentionalMacroVoid === true) {
            paintedProtected.push(`${blk.id}:${blk.voidSemantic ?? 'macro'}`);
          }
          continue;
        }
        if (!blk.voidSemantic) {
          bareBlocks.push(blk.id);
        }
      }
      expect(paintedProtected).toEqual([]);
      expect(bareBlocks).toEqual([]);

      // Zero external RNG drift + same-context & structuredClone deep-copy re-entry idempotency.
      const rngSeed = 'wave7-imperial-rng-drift-guard';
      const controlRng = FastXoshiroPrng.fromSeed(rngSeed);
      const controlNext = controlRng.next();

      const hookCtx = cloneHookCtx(buildHookContextFromLayout(layout, rngSeed), rngSeed);
      const waterBefore = snapshotWaterFeatures(hookCtx.waterFeatures);
      const streetsBefore = snapshotStreets(hookCtx.streets);
      const blocksBefore = snapshotBlocks(hookCtx.blocks);

      IMPERIAL_GRID_MODULE.postProcessMacro?.(hookCtx);
      IMPERIAL_GRID_MODULE.postProcessBlocks?.(hookCtx);
      IMPERIAL_GRID_MODULE.postProcessBuildings?.(hookCtx, []);
      expect(hookCtx.rng.next()).toBe(controlNext);
      expect(snapshotWaterFeatures(hookCtx.waterFeatures)).toEqual(waterBefore);
      expect(snapshotStreets(hookCtx.streets)).toEqual(streetsBefore);
      expect(snapshotBlocks(hookCtx.blocks)).toEqual(blocksBefore);

      // Deep-clone re-entry with a brand-new MorphologyHookContext (bypasses WeakSets).
      const deepCtx = cloneHookCtx(hookCtx, rngSeed);
      IMPERIAL_GRID_MODULE.postProcessMacro?.(deepCtx);
      IMPERIAL_GRID_MODULE.postProcessBlocks?.(deepCtx);
      IMPERIAL_GRID_MODULE.postProcessBuildings?.(deepCtx, []);
      expect(snapshotWaterFeatures(deepCtx.waterFeatures)).toEqual(waterBefore);
      expect(snapshotStreets(deepCtx.streets)).toEqual(streetsBefore);
      expect(snapshotBlocks(deepCtx.blocks)).toEqual(blocksBefore);
    },
    TEST_TIMEOUT,
  );

  it(
    'preserves Wave 6 anti-hollow guards (qa-01 + w6-guard-eastern-imperial-grid-capital), diverse courtyard_wing/hip roofs + toneShift, and LOD 1/2 SVG parity',
    () => {
      const seeds = ['wave7-imperial-grid-qa-01', 'w6-guard-eastern-imperial-grid-capital'];
      for (const seed of seeds) {
        const { doc, layout } = buildMountedImperialScene(seed);
        layout.fineBuildingSeed = `${layout.fineBuildingSeed ?? seed}::fresh-pass`;
        clearEngineCaches();
        const synth = synthesizeFineUrbanBuildings(layout, layout.fineBuildingSeed);
        expect(synth.buildings.length).toBeGreaterThan(80);

        const hutongs = layout.streets.filter((s) => s.id.startsWith('st-hutong-')).length;
        const palace = layout.landmarks?.find((l) => l.category === 'palace');
        const palaceWings = palace?.wings?.length ?? 0;
        expect(hutongs, `${seed} hutongs`).toBeGreaterThanOrEqual(80);
        expect(palaceWings, `${seed} palaceWings`).toBeGreaterThanOrEqual(9);

        const stats = measureWave6Metrics(layout, synth.buildings);
        expect(stats.pureHollow, `${seed} pureHollow`).toBe(0);
        expect(stats.medianFill, `${seed} medianFill`).toBeGreaterThanOrEqual(0.55);
        expect(stats.sparseCenterEmptyPct, `${seed} sparseCenterEmptyPct`).toBeLessThan(0.32);

        const courtyardWingCount = synth.buildings.filter((b) => b.roofStyle === 'courtyard_wing').length;
        const hipCount = synth.buildings.filter((b) => b.roofStyle === 'hip').length;
        expect(courtyardWingCount).toBeGreaterThan(0);
        expect(hipCount).toBeGreaterThan(0);

        const toneBuckets = new Set(
          synth.buildings
            .map((b) => b.toneShift)
            .filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
            .map((v) => Math.round(v * 10) / 10),
        );
        expect(toneBuckets.size).toBeGreaterThanOrEqual(8);

        if (seed === 'wave7-imperial-grid-qa-01') {
          const macroSvg = buildStreetLayoutSvg(layout, PARCHMENT, fmt, {
            sceneWidth: WIDTH,
            sceneHeight: HEIGHT,
            lodZoom: 1.0,
          });
          const detailSvg = buildStreetLayoutSvg(layout, PARCHMENT, fmt, {
            sceneWidth: WIDTH,
            sceneHeight: HEIGHT,
            lodZoom: 2.0,
          });
          const fullSvg = exportToSvg(buildRenderScene(doc), doc, PARCHMENT);

          expect(macroSvg).toMatch(/data-void-semantic="(kitchen_garden|bosquets|lightwell)"/);
          expect(fullSvg).toMatch(/data-void-semantic="(kitchen_garden|bosquets|lightwell)"/);
          expect(macroSvg).toMatch(/rgba\(255,248,232,0\.32\)|rgba\(54,38,22,0\.18\)/);
          expect(detailSvg).toMatch(/fill-opacity=/);
          expect(macroSvg).not.toMatch(/evenodd/i);
          expect(detailSvg).not.toMatch(/evenodd/i);
        }
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'remains strictly idempotent and void-clean on wallless through-river variant (imperial-nowall-river)',
    () => {
      const noWallRiverBlueprint: CityBlueprintSpec = {
        ...getImperialBlueprint(),
        wallRings: 0,
        waterFeatureMode: 'through_river',
      };
      const seed = 'imperial-nowall-river';
      const { layout } = buildMountedImperialScene(seed, noWallRiverBlueprint);
      const landmarks = layout.landmarks ?? [];

      // Zero landmark/open-stone-plaza mispainting and zero bare non-farm/non-dock blocks.
      const paintedProtected: string[] = [];
      const bareBlocks: string[] = [];
      for (const blk of layout.blocks) {
        if (blk.kind === 'farm' || blk.kind === 'dock') continue;
        const open = openRing(blk.polygon);
        const overlapsLm = blockOverlapsAnyLandmark(open, landmarks);
        const openPlaza = isOpenStonePlaza(blk);
        if (overlapsLm || openPlaza) {
          if (blk.voidSemantic !== undefined || blk.intentionalMacroVoid === true) {
            paintedProtected.push(`${blk.id}:${blk.voidSemantic ?? 'macro'}`);
          }
          continue;
        }
        if (!blk.voidSemantic) {
          bareBlocks.push(blk.id);
        }
      }
      expect(paintedProtected).toEqual([]);
      expect(bareBlocks).toEqual([]);

      // Same-context and structuredClone deep-copy re-entry (incl. postProcessBuildings) must be 100% identical.
      const rngSeed = 'imperial-nowall-river-reentry';
      const baseCtx = buildHookContextFromLayout(layout, rngSeed, noWallRiverBlueprint);
      const sameCtx = cloneHookCtx(baseCtx, rngSeed);
      const waterBefore = snapshotWaterFeatures(sameCtx.waterFeatures);
      const streetsBefore = snapshotStreets(sameCtx.streets);
      const blocksBefore = snapshotBlocks(sameCtx.blocks);

      IMPERIAL_GRID_MODULE.postProcessMacro?.(sameCtx);
      IMPERIAL_GRID_MODULE.postProcessBlocks?.(sameCtx);
      IMPERIAL_GRID_MODULE.postProcessBuildings?.(sameCtx, []);
      expect(snapshotWaterFeatures(sameCtx.waterFeatures)).toEqual(waterBefore);
      expect(snapshotStreets(sameCtx.streets)).toEqual(streetsBefore);
      expect(snapshotBlocks(sameCtx.blocks)).toEqual(blocksBefore);

      const deepCtx = cloneHookCtx(sameCtx, rngSeed);
      IMPERIAL_GRID_MODULE.postProcessMacro?.(deepCtx);
      IMPERIAL_GRID_MODULE.postProcessBlocks?.(deepCtx);
      IMPERIAL_GRID_MODULE.postProcessBuildings?.(deepCtx, []);
      expect(snapshotWaterFeatures(deepCtx.waterFeatures)).toEqual(waterBefore);
      expect(snapshotStreets(deepCtx.streets)).toEqual(streetsBefore);
      expect(snapshotBlocks(deepCtx.blocks)).toEqual(blocksBefore);
    },
    TEST_TIMEOUT,
  );
});
