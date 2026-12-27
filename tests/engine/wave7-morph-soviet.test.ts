/**
 * World Map Studio — Wave 7 Soviet Mikrorayon Morphology QA Guards
 * (`tests/engine/wave7-morph-soviet.test.ts`)
 *
 * Verifies `SOVIET_MIKRORAYON_MODULE` mounted through the real
 * `generateSettlementStreetMap` pipeline (macro + blocks + postProcessBuildings):
 *   - Outer ring tree-allee arterial (`st-sov-outer-ring*`) stays dry & bridge-free
 *     at `1.0u` dense sampling along centerline AND bilateral `alleeOffset`, and
 *     injected 2-point straight cross-water arterials never retain `treeAllee: true`.
 *   - Central circular pond (`wf-sov-central-pond`) is a valid simple polygon,
 *     clear of landmark footprints & wings, other water features, non-bridge
 *     ground streets, and all synthesized + block-attached buildings.
 *   - Inverted pedestrian core holds `mikrorayon_park` and `athletic_field`
 *     (`intentionalMacroVoid === true`, `0` buildings, `courtyard === undefined`).
 *   - Landmark-overlapping blocks (incl. `wings`) and open stone plazas remain
 *     strictly un-tinted (`voidSemantic === undefined`), while all other
 *     non-farm/non-dock blocks carry `voidSemantic` (`0` bare blocks).
 *   - Soviet panelki synthesis produces `curved_slab` (5–9F), `flat_stepped`
 *     point towers (14–16F), and low-rise schools (2–3F) with `crownPoly` and
 *     multi-step `toneShift`, plus LOD 1/2 SVG semantic voids
 *     (`mikrorayon_park`, `athletic_field`), 2.5D roof/crown shading, and long
 *     shadows without `evenodd`.
 *   - Zero external RNG drift and strict coordinate-level idempotency across
 *     same-context and `structuredClone` deep-copy re-entry (including
 *     `postProcessBuildings`).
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
import { MORPHOLOGY_MODULES } from '../../src/generators/city/morphologies/index';
import { SOVIET_MIKRORAYON_MODULE } from '../../src/generators/city/morphologies/soviet';
import type {
  CityMorphologyModule,
  MorphologyHookContext,
} from '../../src/generators/city/morphologies/types';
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

const MODULES_MUT = MORPHOLOGY_MODULES as unknown as Record<string, CityMorphologyModule>;
let originalSovietModule: CityMorphologyModule;

beforeAll(() => {
  originalSovietModule = MODULES_MUT.soviet_mikrorayon;
  MODULES_MUT.soviet_mikrorayon = SOVIET_MIKRORAYON_MODULE;
});

afterAll(() => {
  MODULES_MUT.soviet_mikrorayon = originalSovietModule;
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

function pointInBridgeObb(
  pt: Vec2,
  br: StreetBridgeSpec,
  endPad = 0.25,
  sidePad = 0.35,
): boolean {
  const dx = pt[0] - br.position[0];
  const dy = pt[1] - br.position[1];
  const c = Math.cos(-br.angle);
  const s = Math.sin(-br.angle);
  const along = dx * c - dy * s;
  const across = dx * s + dy * c;
  const baseLen = br.length ?? Math.max(24, br.width * 4);
  const halfLen = baseLen * 0.5 + endPad;
  const halfW = br.width * 0.5 + sidePad;
  return Math.abs(along) <= halfLen && Math.abs(across) <= halfW;
}

function sampleSegmentWithNormalsInclusive(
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
    for (let s = 0; s <= steps; s += 1) {
      const t = s / steps;
      out.push({ pt: [a[0] + dx * t, a[1] + dy * t], nx, ny });
    }
  }
  return out;
}

function assertAlleeStreetsDryAndBridgeFree(
  layout: StreetLayoutScene,
  requireAtLeastOne: boolean,
): void {
  const mpu = layout.metersPerUnit ?? 5.0;
  const rScale = clamp(1.4 / Math.max(0.01, mpu), 0.35, 1.15);
  const bridges: StreetBridgeSpec[] = layout.waterFeatures.flatMap((wf) => wf.bridges ?? []);
  const alleeStreets = layout.streets.filter((s) => s.treeAllee === true);
  if (requireAtLeastOne) {
    expect(alleeStreets.length).toBeGreaterThanOrEqual(1);
  }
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
    const samples = sampleSegmentWithNormalsInclusive(st.points, 1.0);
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
            bridges.some((br) => pointInBridgeObb(pt, br, 0.25, 0.35)),
        )
      ) {
        badAllees.push(`${st.id}:water_or_bridge`);
        break;
      }
    }
  }
  expect(badAllees).toEqual([]);
}

function assertConiferShelterbeltClean(
  layout: StreetLayoutScene,
  allBuildings: readonly { polygon: readonly Vec2[] }[],
): void {
  const coniferTrees = (layout.trees ?? []).filter((t) =>
    (t.clusterId ?? '').startsWith('sov-conifer-belt-'),
  );
  expect(coniferTrees.length).toBeGreaterThan(0);
  expect(coniferTrees.length).toBeLessThanOrEqual(45);

  const bridges: StreetBridgeSpec[] = layout.waterFeatures.flatMap((wf) => wf.bridges ?? []);
  const buildableBlocks = layout.blocks.filter((b) => b.kind !== 'farm' && b.kind !== 'park');
  const nonFarmSuburbs = (layout.suburbZones ?? []).filter((z) => z.kind !== 'farm');
  const landmarks = layout.landmarks ?? [];

  const violations: string[] = [];
  for (let i = 0; i < coniferTrees.length; i += 1) {
    const p = coniferTrees[i].position;
    if (layout.waterFeatures.some((wf) => pointInPoly(p, wf.polygon))) {
      violations.push(`tree-${i}:water`);
      continue;
    }
    if (bridges.some((br) => pointInBridgeObb(p, br, 0.25, 0.35))) {
      violations.push(`tree-${i}:bridge`);
      continue;
    }
    if (
      layout.streets.some((st) => {
        for (let j = 0; j < st.points.length - 1; j += 1) {
          if (distPtSeg(p, st.points[j], st.points[j + 1]) < st.width * 0.5) {
            return true;
          }
        }
        return false;
      })
    ) {
      violations.push(`tree-${i}:street`);
      continue;
    }
    if (buildableBlocks.some((b) => pointInPoly(p, b.polygon))) {
      violations.push(`tree-${i}:buildable_block`);
      continue;
    }
    if (nonFarmSuburbs.some((z) => pointInPoly(p, z.polygon))) {
      violations.push(`tree-${i}:suburb_zone`);
      continue;
    }
    if (
      landmarks.some(
        (lm) =>
          (lm.footprint.length >= 3 && pointInPoly(p, lm.footprint)) ||
          (lm.wings ?? []).some((w) => w.length >= 3 && pointInPoly(p, w)),
      )
    ) {
      violations.push(`tree-${i}:landmark`);
      continue;
    }
    if (allBuildings.some((b) => pointInPoly(p, b.polygon))) {
      violations.push(`tree-${i}:building`);
    }
  }
  expect(violations).toEqual([]);
}

function assertNonFarmBlocksSimple(layout: StreetLayoutScene, label: string): void {
  const badBlocks: string[] = [];
  for (const blk of layout.blocks) {
    if (blk.kind === 'farm') continue;
    if (!isSimpleOpenPolygon(blk.polygon)) {
      badBlocks.push(blk.id);
    }
  }
  expect(badBlocks, `${label} non-simple blocks`).toEqual([]);
}

function assertCarFreeCentralPark(
  layout: StreetLayoutScene,
  blueprint: CityBlueprintSpec,
  seed: string,
): void {
  const rng = FastXoshiroPrng.fromSeed(seed);
  const config = resolveCityConfig(
    blueprint.settlementKind ?? 'city',
    blueprint,
    [],
    layout.metersPerUnit ?? 5.0,
    rng,
  );
  const center: Vec2 = layout.coreCenter ?? [WIDTH * 0.5, HEIGHT * 0.48];
  const rx = WIDTH * config.rxRatio;
  const ry = HEIGHT * config.ryRatio;
  const ringR = clamp(Math.min(rx, ry) * 0.64, 110, 250);
  const coreParkR = ringR * 0.44;
  const minClear = coreParkR * 0.94;

  const intruders: string[] = [];
  for (const st of layout.streets) {
    if (
      st.elevated ||
      st.id.startsWith('st-bridge-') ||
      st.style === 'monumental_bridge' ||
      st.style === 'viaduct' ||
      st.kind === 'rail' ||
      st.kind === 'passage' ||
      st.points.length < 2
    ) {
      continue;
    }
    for (let i = 0; i < st.points.length - 1; i += 1) {
      if (distPtSeg(center, st.points[i], st.points[i + 1]) < minClear) {
        intruders.push(st.id);
        break;
      }
    }
  }
  expect(intruders).toEqual([]);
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

function snapshotTrees(list: readonly MorphologyHookContext['trees'][number][]) {
  return list.map((t) => ({
    clusterId: t.clusterId,
    kind: t.kind,
    position: [t.position[0], t.position[1]] as Vec2,
    radius: t.radius,
  }));
}

function getSovietBlueprint(overrides?: Partial<CityBlueprintSpec>): CityBlueprintSpec {
  return {
    title: '曙光微区',
    settlementKind: 'city',
    stackMode: 'single',
    tiers: [],
    landmarks: [],
    namedStreets: [],
    morphology: 'soviet_mikrorayon',
    cityScale: 'grand_city',
    wallRings: 0,
    waterFeatureMode: 'none',
    rawPrompt: 'soviet mikrorayon circular ring boulevard panelki central pond athletic field',
    ...overrides,
  };
}

function buildMountedSovietScene(
  seed: string,
  blueprintOverride?: CityBlueprintSpec,
): {
  doc: MapDocumentV1;
  layout: StreetLayoutScene;
} {
  clearEngineCaches();
  const blueprint = blueprintOverride ?? getSovietBlueprint();
  MODULES_MUT.soviet_mikrorayon = SOVIET_MIKRORAYON_MODULE;
  const doc = generateSettlementStreetMap({
    seed,
    title: blueprint.title ?? '曙光微区',
    settlementKind: blueprint.settlementKind ?? 'city',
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
  const blueprint = blueprintOverride ?? getSovietBlueprint();
  const rng = FastXoshiroPrng.fromSeed(seed);
  const metersPerUnit = layout.metersPerUnit ?? 5.0;
  const config = resolveCityConfig(
    blueprint.settlementKind ?? 'city',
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

describe('Wave 7 soviet_mikrorayon morphology module (mounted full pipeline)', () => {
  it(
    'builds dry & bridge-free outer ring tree-allee arterials, rejects injected 2-pt cross-water arterials, and carves a simple central pond clear of landmarks/buildings',
    () => {
      expect(SOVIET_MIKRORAYON_MODULE.id).toBe('soviet_mikrorayon');
      expect(typeof SOVIET_MIKRORAYON_MODULE.postProcessMacro).toBe('function');
      expect(typeof SOVIET_MIKRORAYON_MODULE.postProcessBlocks).toBe('function');
      expect(typeof SOVIET_MIKRORAYON_MODULE.postProcessBuildings).toBe('function');

      const { layout } = buildMountedSovietScene('wave7-soviet-mikrorayon-qa-01');

      // Outer ring boulevard exists and has treeAllee: true.
      const ringStreets = layout.streets.filter(
        (s) => s.id === 'st-sov-outer-ring' || s.id.startsWith('st-sov-outer-ring-'),
      );
      expect(ringStreets.length).toBeGreaterThanOrEqual(1);
      expect(ringStreets.some((s) => s.kind === 'arterial' && s.treeAllee === true)).toBe(true);

      // Central circular pond (`wf-sov-central-pond`) is a valid simple polygon.
      const pond = layout.waterFeatures.find((w) => w.id === 'wf-sov-central-pond');
      expect(pond).toBeDefined();
      expect(pond!.kind).toBe('pond');
      expect(isSimpleOpenPolygon(pond!.polygon)).toBe(true);
      expect(polygonArea(pond!.polygon)).toBeGreaterThan(200);

      // Zero overlap against landmark positions, footprints, and wings.
      for (const lm of layout.landmarks ?? []) {
        expect(pointInPoly(lm.position, pond!.polygon)).toBe(false);
        if (lm.footprint.length >= 3) {
          expect(polygonsOverlap(pond!.polygon, lm.footprint)).toBe(false);
        }
        for (const wing of lm.wings ?? []) {
          if (wing.length >= 3) {
            expect(polygonsOverlap(pond!.polygon, wing)).toBe(false);
          }
        }
      }

      // Zero overlap against other water features.
      for (const wf of layout.waterFeatures) {
        if (wf.id === 'wf-sov-central-pond') continue;
        expect(polygonsOverlap(pond!.polygon, wf.polygon)).toBe(false);
      }

      // Zero ground non-bridge streets wading through the central pond (incl. st-sub-*).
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
        if (polylineCrossesPoly(st.points, pond!.polygon)) {
          wadingStreets.push(st.id);
        }
      }
      expect(wadingStreets).toEqual([]);

      // Car-free central pedestrian park (zero ground vehicular streets inside coreParkR * 0.94).
      assertCarFreeCentralPark(layout, getSovietBlueprint(), 'wave7-soviet-mikrorayon-qa-01');

      // Zero synthesized or block-attached buildings inside the central pond.
      const synth = synthesizeFineUrbanBuildings(layout, layout.fineBuildingSeed);
      const allBuildings = [...synth.buildings, ...layout.blocks.flatMap((b) => b.buildings)];
      let pondBuildingOverlaps = 0;
      for (const bld of allBuildings) {
        if (polygonsOverlap(bld.polygon, pond!.polygon)) {
          pondBuildingOverlaps += 1;
        }
      }
      expect(pondBuildingOverlaps).toBe(0);

      // Conifer shelterbelt populated (1..45) & strictly clear of obstacles.
      assertConiferShelterbeltClean(layout, allBuildings);

      // Non-farm block polygons are strictly simple.
      assertNonFarmBlocksSimple(layout, 'wave7-soviet-mikrorayon-qa-01');

      // All treeAllee avenues pass endpoint-inclusive 1.0u sampling on centerline AND bilateral alleeOffset.
      assertAlleeStreetsDryAndBridgeFree(layout, true);

      // Injected 2-point straight cross-water arterial outside coreParkR must never retain treeAllee: true.
      const testCtx = cloneHookCtx(
        buildHookContextFromLayout(layout, 'wave7-soviet-2pt-test'),
        'wave7-soviet-2pt-test',
      );
      const extRiverMinX = (layout.coreCenter?.[0] ?? WIDTH * 0.5) + 320;
      const extRiverMaxX = extRiverMinX + 40;
      const extRiverMidY = layout.coreCenter?.[1] ?? HEIGHT * 0.48;
      const extRiver: MorphologyHookContext['waterFeatures'][number] = {
        id: 'wf-test-ext-river',
        kind: 'river',
        polygon: [
          [extRiverMinX, extRiverMidY - 90],
          [extRiverMaxX, extRiverMidY - 90],
          [extRiverMaxX, extRiverMidY + 90],
          [extRiverMinX, extRiverMidY + 90],
          [extRiverMinX, extRiverMidY - 90],
        ],
      };
      const crossWaterSeg: StreetSegment = {
        id: 'st-test-sov-2pt-cross-river',
        kind: 'arterial',
        width: 8,
        treeAllee: true,
        points: [
          [extRiverMinX - 80, extRiverMidY],
          [extRiverMaxX + 80, extRiverMidY],
        ],
      };
      // Remove outer ring guard marker so postProcessMacro inspects & strips cross-water treeAllee.
      const ringRemovedCtx: MorphologyHookContext = {
        ...testCtx,
        waterFeatures: [...testCtx.waterFeatures, extRiver],
        streets: [
          ...testCtx.streets.filter((s) => !s.id.startsWith('st-sov-outer-ring')),
          crossWaterSeg,
        ],
      };
      SOVIET_MIKRORAYON_MODULE.postProcessMacro?.(ringRemovedCtx);
      const checkedCross = ringRemovedCtx.streets.find((s) => s.id === 'st-test-sov-2pt-cross-river');
      expect(checkedCross?.treeAllee).toBeFalsy();
    },
    TEST_TIMEOUT,
  );

  it(
    'creates pedestrian mikrorayon_park + athletic_field macro voids, leaves landmarks & open stone plazas un-tinted with 0 bare blocks, and is strictly idempotent with 0 RNG drift',
    () => {
      const { layout } = buildMountedSovietScene('wave7-soviet-mikrorayon-qa-01');
      const landmarks = layout.landmarks ?? [];

      const parkVoids = layout.blocks.filter(
        (b) => b.intentionalMacroVoid === true && b.voidSemantic === 'mikrorayon_park',
      );
      const athleticVoids = layout.blocks.filter(
        (b) => b.intentionalMacroVoid === true && b.voidSemantic === 'athletic_field',
      );
      expect(parkVoids.length).toBeGreaterThanOrEqual(1);
      expect(athleticVoids.length).toBeGreaterThanOrEqual(1);

      const macroVoids = layout.blocks.filter((b) => b.intentionalMacroVoid === true);
      for (const blk of macroVoids) {
        expect(blk.buildings.length, `${blk.id} attached buildings`).toBe(0);
        expect(blk.courtyard, `${blk.id} courtyard`).toBeUndefined();
      }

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

      // Landmark blocks (incl. wings) and open stone plazas stay strictly un-tinted; 0 bare blocks.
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
      const rngSeed = 'wave7-soviet-rng-drift-guard';
      const controlRng = FastXoshiroPrng.fromSeed(rngSeed);
      const controlNext = controlRng.next();

      const hookCtx = cloneHookCtx(buildHookContextFromLayout(layout, rngSeed), rngSeed);
      const waterBefore = snapshotWaterFeatures(hookCtx.waterFeatures);
      const streetsBefore = snapshotStreets(hookCtx.streets);
      const blocksBefore = snapshotBlocks(hookCtx.blocks);
      const treesBefore = snapshotTrees(hookCtx.trees);

      SOVIET_MIKRORAYON_MODULE.postProcessMacro?.(hookCtx);
      SOVIET_MIKRORAYON_MODULE.postProcessBlocks?.(hookCtx);
      SOVIET_MIKRORAYON_MODULE.postProcessBuildings?.(hookCtx, []);
      expect(hookCtx.rng.next()).toBe(controlNext);
      expect(snapshotWaterFeatures(hookCtx.waterFeatures)).toEqual(waterBefore);
      expect(snapshotStreets(hookCtx.streets)).toEqual(streetsBefore);
      expect(snapshotBlocks(hookCtx.blocks)).toEqual(blocksBefore);
      expect(snapshotTrees(hookCtx.trees)).toEqual(treesBefore);

      // Deep-clone re-entry with fresh context (bypasses any module-level WeakSets).
      const deepCtx = cloneHookCtx(hookCtx, rngSeed);
      SOVIET_MIKRORAYON_MODULE.postProcessMacro?.(deepCtx);
      SOVIET_MIKRORAYON_MODULE.postProcessBlocks?.(deepCtx);
      SOVIET_MIKRORAYON_MODULE.postProcessBuildings?.(deepCtx, []);
      expect(snapshotWaterFeatures(deepCtx.waterFeatures)).toEqual(waterBefore);
      expect(snapshotStreets(deepCtx.streets)).toEqual(streetsBefore);
      expect(snapshotBlocks(deepCtx.blocks)).toEqual(blocksBefore);
      expect(snapshotTrees(deepCtx.trees)).toEqual(treesBefore);
    },
    TEST_TIMEOUT,
  );

  it(
    'synthesizes curved_slab (5–9F), flat_stepped point towers (14–16F), and low schools (2–3F) with crownPoly & toneShift, plus LOD 1/2 SVG semantic voids and 2.5D shading',
    () => {
      const { doc, layout } = buildMountedSovietScene('wave7-soviet-mikrorayon-qa-01');
      layout.fineBuildingSeed = `${layout.fineBuildingSeed ?? 'wave7-soviet'}::fresh-pass`;
      clearEngineCaches();
      const synth = synthesizeFineUrbanBuildings(layout, layout.fineBuildingSeed);
      expect(synth.buildings.length).toBeGreaterThan(20);

      const curvedSlabs = synth.buildings.filter((b) => b.roofStyle === 'curved_slab');
      const flatStepped = synth.buildings.filter((b) => b.roofStyle === 'flat_stepped');
      const pointTowers = flatStepped.filter(
        (b) => (b.heightFloors ?? 0) >= 14 && (b.heightFloors ?? 0) <= 16,
      );
      const schools = flatStepped.filter(
        (b) => (b.heightFloors ?? 0) >= 2 && (b.heightFloors ?? 0) <= 3,
      );

      expect(curvedSlabs.length).toBeGreaterThan(0);
      expect(pointTowers.length).toBeGreaterThan(0);
      expect(schools.length).toBeGreaterThan(0);

      for (const slab of curvedSlabs) {
        expect(slab.heightFloors).toBeGreaterThanOrEqual(5);
        expect(slab.heightFloors).toBeLessThanOrEqual(9);
        expect(slab.crownPoly && slab.crownPoly.length >= 3).toBe(true);
      }
      for (const bld of [...pointTowers, ...schools]) {
        expect(bld.crownPoly && bld.crownPoly.length >= 3).toBe(true);
      }

      const toneBuckets = new Set(
        synth.buildings
          .map((b) => b.toneShift)
          .filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
          .map((v) => Math.round(v * 10) / 10),
      );
      expect(toneBuckets.size).toBeGreaterThanOrEqual(5);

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

      // Semantic void markers in both LOD 1/2 and full export.
      expect(macroSvg).toContain('data-void-semantic="mikrorayon_park"');
      expect(macroSvg).toContain('data-void-semantic="athletic_field"');
      expect(detailSvg).toContain('data-void-semantic="mikrorayon_park"');
      expect(detailSvg).toContain('data-void-semantic="athletic_field"');
      expect(fullSvg).toContain('data-void-semantic="mikrorayon_park"');
      expect(fullSvg).toContain('data-void-semantic="athletic_field"');
      expect(macroSvg).toContain('#b85c4a');

      // 2.5D roof/crown highlight + long shadow (nonzero) without evenodd.
      expect(macroSvg).toMatch(/rgba\(255,248,232,0\.32\)|rgba\(54,38,22,0\.18\)/);
      expect(macroSvg).toContain('fill-rule="nonzero"');
      expect(detailSvg).toContain('fill-rule="nonzero"');
      expect(detailSvg).toMatch(/fill-opacity=/);
      expect(macroSvg).not.toMatch(/evenodd/i);
      expect(detailSvg).not.toMatch(/evenodd/i);
    },
    TEST_TIMEOUT,
  );

  it(
    'stays dry, bridge-free, void-clean, shelterbelt-clean, and strictly idempotent across landlocked & through-river seeds',
    () => {
      const riverBlueprint = getSovietBlueprint({
        waterFeatureMode: 'through_river',
      });
      const landlockedBlueprint = getSovietBlueprint();
      const matrix: Array<{ seed: string; bp: CityBlueprintSpec }> = [
        { seed: 'soviet-probe-5', bp: landlockedBlueprint },
        { seed: 'soviet-through-river', bp: riverBlueprint },
        { seed: 'soviet-through-river-02', bp: riverBlueprint },
      ];

      for (const { seed, bp } of matrix) {
        const { layout } = buildMountedSovietScene(seed, bp);
        const landmarks = layout.landmarks ?? [];

        const pond = layout.waterFeatures.find((w) => w.id === 'wf-sov-central-pond');
        expect(pond, `${seed} central pond`).toBeDefined();
        expect(isSimpleOpenPolygon(pond!.polygon), `${seed} pond simple`).toBe(true);

        // Zero ground non-bridge streets wading through pond (incl. st-sub-*).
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
          if (polylineCrossesPoly(st.points, pond!.polygon)) {
            wadingStreets.push(st.id);
          }
        }
        expect(wadingStreets, `${seed} wadingStreets`).toEqual([]);

        // Car-free central pedestrian park.
        assertCarFreeCentralPark(layout, bp, seed);

        // Zero buildings inside pond + clean conifer shelterbelt + simple non-farm blocks.
        const synth = synthesizeFineUrbanBuildings(layout, layout.fineBuildingSeed);
        const allBuildings = [...synth.buildings, ...layout.blocks.flatMap((b) => b.buildings)];
        let pondBuildingOverlaps = 0;
        for (const bld of allBuildings) {
          if (polygonsOverlap(bld.polygon, pond!.polygon)) pondBuildingOverlaps += 1;
        }
        expect(pondBuildingOverlaps, `${seed} pondBuildingOverlaps`).toBe(0);
        assertConiferShelterbeltClean(layout, allBuildings);
        assertNonFarmBlocksSimple(layout, seed);

        // Endpoint-inclusive 1.0u dry-bank & outward-padded bridge OBB treeAllee check.
        assertAlleeStreetsDryAndBridgeFree(layout, false);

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
        expect(paintedProtected, `${seed} paintedProtected`).toEqual([]);
        expect(bareBlocks, `${seed} bareBlocks`).toEqual([]);

        if (seed === 'soviet-through-river') {
          // Same-context & structuredClone deep-copy re-entry idempotency.
          const rngSeed = 'soviet-through-river-reentry';
          const baseCtx = buildHookContextFromLayout(layout, rngSeed, bp);
          const sameCtx = cloneHookCtx(baseCtx, rngSeed);
          const waterBefore = snapshotWaterFeatures(sameCtx.waterFeatures);
          const streetsBefore = snapshotStreets(sameCtx.streets);
          const blocksBefore = snapshotBlocks(sameCtx.blocks);
          const treesBefore = snapshotTrees(sameCtx.trees);

          SOVIET_MIKRORAYON_MODULE.postProcessMacro?.(sameCtx);
          SOVIET_MIKRORAYON_MODULE.postProcessBlocks?.(sameCtx);
          SOVIET_MIKRORAYON_MODULE.postProcessBuildings?.(sameCtx, []);
          expect(snapshotWaterFeatures(sameCtx.waterFeatures)).toEqual(waterBefore);
          expect(snapshotStreets(sameCtx.streets)).toEqual(streetsBefore);
          expect(snapshotBlocks(sameCtx.blocks)).toEqual(blocksBefore);
          expect(snapshotTrees(sameCtx.trees)).toEqual(treesBefore);

          const deepCtx = cloneHookCtx(sameCtx, rngSeed);
          SOVIET_MIKRORAYON_MODULE.postProcessMacro?.(deepCtx);
          SOVIET_MIKRORAYON_MODULE.postProcessBlocks?.(deepCtx);
          SOVIET_MIKRORAYON_MODULE.postProcessBuildings?.(deepCtx, []);
          expect(snapshotWaterFeatures(deepCtx.waterFeatures)).toEqual(waterBefore);
          expect(snapshotStreets(deepCtx.streets)).toEqual(streetsBefore);
          expect(snapshotBlocks(deepCtx.blocks)).toEqual(blocksBefore);
          expect(snapshotTrees(deepCtx.trees)).toEqual(treesBefore);
        }
      }
    },
    TEST_TIMEOUT,
  );
});
