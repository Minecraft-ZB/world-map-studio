/**
 * World Map Studio — Wave 7 Modern Metropolis Morphology QA Guards
 * (`tests/engine/wave7-morph-modern.test.ts`)
 *
 * Verifies `MODERN_METROPOLIS_MODULE` mounted through the real
 * `generateSettlementStreetMap` pipeline across all 3 subtypes:
 *   1. `manhattan_cliff`: `wf-mod-reservoir` simple polygon clear of landmarks
 *      (incl. `wings`) & buildings; `central_park` giant lung
 *      (`intentionalMacroVoid === true`, 0 stray buildings/stalls, no courtyard);
 *      `treeAllee` bilateral `1.0u` sampling zero water/bridge hits (rejecting
 *      an injected 2-point cross-water straight arterial); `flat_stepped`
 *      `12–38F` high-rises + `crownPoly` + multi-step `toneShift`; SVG emitting
 *      `data-void-semantic="central_park"` and long-shadow 2.5D roofs.
 *   2. `riverbend_cbd`: central green lung (`intentionalMacroVoid === true`,
 *      0 buildings); `18–42F` sculptural supertall point towers (`flat_stepped`)
 *      + `crownPoly` + `mikrorayon_park` tower-base greenery blocks.
 *   3. `cellular_squares`: evenly spaced `>= 6` `cellular_square` green squares
 *      (pairwise center spacing `>= minSpacing`, 0 buildings,
 *      `data-void-semantic="cellular_square"`).
 *   4. All 3 subtypes: landmark-overlapping blocks (incl. `wings`) & open stone
 *      plazas remain un-tinted (`voidSemantic === undefined`), 0 bare blocks,
 *      0 self-intersecting non-farm polygons, 0 external RNG drift, and 100%
 *      coordinate-level idempotency across same-`ctx` and `structuredClone`
 *      deep-copy re-entry (including `postProcessBuildings`).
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
import { MODERN_METROPOLIS_MODULE } from '../../src/generators/city/morphologies/modern';
import { computeModernCentralParkBox } from '../../src/generators/city/morphologies/modernMacro';
import type {
  CityMorphologyModule,
  MorphologyHookContext,
} from '../../src/generators/city/morphologies/types';
import { buildStreetLayoutSvg, exportToSvg } from '../../src/renderer';
import type {
  CityBlueprintSpec,
  CityMorphologySubtype,
  MapDocumentV1,
  RenderedCityLandmark,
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

const MODULES_MUT = MORPHOLOGY_MODULES as unknown as Record<string, CityMorphologyModule>;
let originalModernModule: CityMorphologyModule;

beforeAll(() => {
  originalModernModule = MODULES_MUT.modern_metropolis;
  MODULES_MUT.modern_metropolis = MODERN_METROPOLIS_MODULE;
});

afterAll(() => {
  MODULES_MUT.modern_metropolis = originalModernModule;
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

function bboxOf(poly: readonly Vec2[]): [number, number, number, number] {
  const r = openRing(poly);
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
  return [minX, minY, maxX, maxY];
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

function sampleSegmentEndpointsInclusiveWithNormals(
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

function pointInRectStrict(pt: Vec2, rect: readonly [number, number, number, number], inset = 0): boolean {
  return (
    pt[0] > rect[0] + inset &&
    pt[0] < rect[2] - inset &&
    pt[1] > rect[1] + inset &&
    pt[1] < rect[3] - inset
  );
}

function isPointInAnyBridgeObb(
  pt: Vec2,
  bridges: readonly StreetBridgeSpec[],
  pad = 0,
): boolean {
  for (const br of bridges) {
    if (pointInBridgeObb(pt, br, pad)) return true;
  }
  return false;
}

function collectAlleeDrynessViolations(
  layout: StreetLayoutScene,
): string[] {
  const mpu = layout.metersPerUnit ?? 4.0;
  const unitScale = clamp(2.0 / Math.max(0.01, mpu), 0.34, 1.35);
  const rScale = clamp(1.4 / Math.max(0.01, mpu), 0.35, 1.15);
  const allBridges: StreetBridgeSpec[] = [];
  for (const wf of layout.waterFeatures) {
    for (const br of wf.bridges ?? []) allBridges.push(br);
  }
  const violations: string[] = [];
  for (const st of layout.streets) {
    if (st.treeAllee !== true) continue;
    const offsets = [
      st.width * 0.5 + Math.max(1.4, 2.3 * unitScale),
      st.width * 0.5 + Math.max(1.4, 2.3 * rScale),
    ];
    for (const wf of layout.waterFeatures) {
      if (polylineCrossesPoly(st.points, wf.polygon)) {
        violations.push(`${st.id}:centerline-crosses-${wf.id}`);
        break;
      }
    }
    const samples = sampleSegmentEndpointsInclusiveWithNormals(st.points, 1.0);
    let hitFound = false;
    for (const sm of samples) {
      if (
        layout.waterFeatures.some(
          (wf) => wf.polygon.length >= 3 && pointInPoly(sm.pt, wf.polygon),
        ) ||
        isPointInAnyBridgeObb(sm.pt, allBridges, 0)
      ) {
        violations.push(`${st.id}:centerline-hit`);
        hitFound = true;
        break;
      }
      for (const alleeOffset of offsets) {
        for (const side of [-1, 1]) {
          const pt: Vec2 = [
            sm.pt[0] + sm.nx * alleeOffset * side,
            sm.pt[1] + sm.ny * alleeOffset * side,
          ];
          if (
            layout.waterFeatures.some(
              (wf) => wf.polygon.length >= 3 && pointInPoly(pt, wf.polygon),
            ) ||
            isPointInAnyBridgeObb(pt, allBridges, 0)
          ) {
            violations.push(`${st.id}:bilateral-hit`);
            hitFound = true;
            break;
          }
        }
        if (hitFound) break;
      }
      if (hitFound) break;
    }
  }
  return violations;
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

function makeBlueprint(
  subtype: CityMorphologySubtype,
  waterFeatureMode?: CityBlueprintSpec['waterFeatureMode'],
): CityBlueprintSpec {
  const titleBySubtype: Record<string, string> = {
    manhattan_cliff: 'Neo-Manhattan Cliff Metropolis',
    riverbend_cbd: 'Riverbend CBD Tower Park',
    cellular_squares: 'Savannah Cellular Squares',
  };
  const promptBySubtype: Record<string, string> = {
    manhattan_cliff: 'modern metropolis manhattan central park reservoir skyscrapers',
    riverbend_cbd: 'modern metropolis riverbend cbd supertall towers waterfront park',
    cellular_squares: 'modern metropolis savannah cellular green squares grid',
  };
  return {
    title: titleBySubtype[subtype] ?? 'Modern Metropolis',
    settlementKind: 'capital',
    stackMode: 'single',
    tiers: [],
    landmarks: [],
    namedStreets: [],
    morphology: 'modern_metropolis',
    morphologySubtype: subtype,
    waterFeatureMode,
    cityScale: 'grand_city',
    wallRings: 0,
    rawPrompt: promptBySubtype[subtype] ?? 'modern metropolis',
  };
}

function buildModernPipelineScene(
  subtype: CityMorphologySubtype,
  seedSuffix: string,
  waterFeatureMode?: CityBlueprintSpec['waterFeatureMode'],
): {
  doc: MapDocumentV1;
  layout: StreetLayoutScene;
  blueprint: CityBlueprintSpec;
  seed: string;
} {
  clearEngineCaches();
  const seed = `wave7-modern-${subtype}-${seedSuffix}`;
  const blueprint = makeBlueprint(subtype, waterFeatureMode);
  const doc = generateSettlementStreetMap({
    seed,
    title: blueprint.title,
    settlementKind: 'capital',
    scaleKind: 'settlement',
    childBounds: { width: WIDTH, height: HEIGHT },
    cityBlueprint: {...blueprint, urbanPattern:true},
  });
  const layout = doc.extensions[STREET_LAYOUT_EXTENSION_KEY] as unknown as StreetLayoutScene;
  return { doc, layout, blueprint, seed };
}

function toHookCtx(
  layout: StreetLayoutScene,
  blueprint: CityBlueprintSpec,
  seed: string,
): { ctx: MorphologyHookContext; controlRngNext: number } {
  const metersPerUnit = layout.metersPerUnit ?? 4.0;
  const rng = FastXoshiroPrng.fromSeed(`${seed}::reentry`);
  const controlRng = FastXoshiroPrng.fromSeed(`${seed}::reentry`);
  const controlRngNext = controlRng.next();
  const config = resolveCityConfig('capital', blueprint, [], metersPerUnit, rng.fork('config'));
  const cx = layout.coreCenter?.[0] ?? WIDTH * 0.5;
  const cy = layout.coreCenter?.[1] ?? HEIGHT * 0.48;
  const rx = WIDTH * config.rxRatio;
  const ry = HEIGHT * config.ryRatio;
  const ctx: MorphologyHookContext = {
    config,
    subtype: config.morphologySubtype ?? 'default',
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
  return { ctx, controlRngNext };
}

function assertSharedInvariants(
  layout: StreetLayoutScene,
  blueprint: CityBlueprintSpec,
  seed: string,
  label: string,
): void {
  const landmarks = layout.landmarks ?? [];
  const nonFarmBlocks = layout.blocks.filter((b) => b.kind !== 'farm');

  // 1. All non-farm block polygons must be strictly simple.
  const nonSimple = nonFarmBlocks.filter((b) => !isSimpleOpenPolygon(b.polygon));
  expect(nonSimple.map((b) => b.id), `${label} non-simple blocks`).toEqual([]);

  // 2. Landmark-overlapping blocks (incl. wings) & open stone plazas remain un-tinted.
  const paintedProtected: string[] = [];
  for (const blk of nonFarmBlocks) {
    const open = openRing(blk.polygon);
    const isLm = blockOverlapsAnyLandmark(open, landmarks);
    const isOpenPlaza = isOpenStonePlaza(blk);
    if ((isLm || isOpenPlaza) && blk.voidSemantic !== undefined) {
      paintedProtected.push(`${blk.id}(${blk.voidSemantic})`);
    }
  }
  expect(paintedProtected, `${label} painted protected blocks`).toEqual([]);

  // 3. Zero bare blocks (non-farm, non-dock, non-landmark, non-open-stone-plaza).
  const bareBlocks: string[] = [];
  for (const blk of nonFarmBlocks) {
    if (blk.kind === 'dock') continue;
    const open = openRing(blk.polygon);
    if (blockOverlapsAnyLandmark(open, landmarks)) continue;
    if (isOpenStonePlaza(blk)) continue;
    if (!blk.voidSemantic) {
      bareBlocks.push(`${blk.id}(${blk.kind})`);
    }
  }
  expect(bareBlocks, `${label} bare blocks`).toEqual([]);

  // 3.4. Zero non-farm `kind === 'park'` blocks retaining stale `voidSemantic === 'lightwell'`.
  const lightwellParks = nonFarmBlocks.filter(
    (b) => b.kind === 'park' && b.voidSemantic === 'lightwell',
  );
  expect(lightwellParks.map((b) => b.id), `${label} lightwell park blocks`).toEqual([]);

  // 3.5. Endpoint-inclusive 1.0u treeAllee dryness & bridge OBB check (centerline + bilateral
  //      at both `unitScale` and `rScale` offsets) across all 3 subtypes.
  const alleeViolations = collectAlleeDrynessViolations(layout);
  expect(alleeViolations, `${label} treeAllee water/bridge violations`).toEqual([]);

  // 3.6. Regression: block flipped from `slum_tenement` into an open stone plaza after
  //      `applyModernBlocks` must have stale `voidSemantic` cleared by `applyModernPostBuildings`
  //      and stay idempotent on re-entry.
  const flippedPlazaLayout = structuredClone(layout);
  const flippedPlazaBlock: StreetBlockZone = {
    id: 'blk-reg-flipped-open-plaza',
    kind: 'plaza',
    zoneArchetype: 'slum_tenement',
    voidSemantic: 'lightwell',
    hasCourtyardGarden: false,
    polygon: [
      [18, 18],
      [48, 18],
      [48, 42],
      [18, 42],
      [18, 18],
    ],
    buildings: [],
  };
  flippedPlazaLayout.blocks.push(flippedPlazaBlock);
  const { ctx: flippedCtx } = toHookCtx(flippedPlazaLayout, blueprint, `${seed}-flipped-plaza`);
  MODERN_METROPOLIS_MODULE.postProcessBuildings?.(flippedCtx, []);
  const afterFlipped = flippedCtx.blocks.find((b) => b.id === 'blk-reg-flipped-open-plaza');
  expect(afterFlipped, `${label} flipped open plaza exists`).toBeDefined();
  expect(afterFlipped!.voidSemantic, `${label} flipped open plaza voidSemantic`).toBeUndefined();
  expect(
    afterFlipped!.intentionalMacroVoid,
    `${label} flipped open plaza intentionalMacroVoid`,
  ).toBeUndefined();
  const flippedSnap = JSON.stringify(afterFlipped);
  MODERN_METROPOLIS_MODULE.postProcessBuildings?.(flippedCtx, []);
  expect(JSON.stringify(afterFlipped), `${label} flipped open plaza re-entry`).toBe(flippedSnap);

  // 3.7. Regression: 0-building `lightwell` `park` block (`courtyard: undefined`) must upgrade
  //      to greenery (`mikrorayon_park` for `riverbend_cbd`, `kitchen_garden` otherwise) with
  //      `hasCourtyardGarden: true` and stay idempotent on re-entry.
  const lightwellParkBlock: StreetBlockZone = {
    id: 'blk-reg-lightwell-park',
    kind: 'park',
    voidSemantic: 'lightwell',
    hasCourtyardGarden: false,
    polygon: [
      [18, 56],
      [42, 56],
      [42, 74],
      [18, 74],
      [18, 56],
    ],
    buildings: [],
  };
  flippedCtx.blocks.push(lightwellParkBlock);
  const expectedParkSem =
    blueprint.morphologySubtype === 'riverbend_cbd' ? 'mikrorayon_park' : 'kitchen_garden';
  MODERN_METROPOLIS_MODULE.postProcessBuildings?.(flippedCtx, []);
  const afterLwPark = flippedCtx.blocks.find((b) => b.id === 'blk-reg-lightwell-park');
  expect(afterLwPark, `${label} lightwell park exists`).toBeDefined();
  expect(afterLwPark!.voidSemantic, `${label} lightwell park upgraded`).toBe(expectedParkSem);
  expect(afterLwPark!.hasCourtyardGarden, `${label} lightwell park garden flag`).toBe(true);
  const lwParkSnap = JSON.stringify(afterLwPark);
  MODERN_METROPOLIS_MODULE.postProcessBuildings?.(flippedCtx, []);
  expect(JSON.stringify(afterLwPark), `${label} lightwell park re-entry`).toBe(lwParkSnap);

  // 4. Zero external RNG drift + strict coordinate-level idempotency across
  //    same-ctx and structuredClone deep-copy re-entry (including postProcessBuildings).
  const { ctx, controlRngNext } = toHookCtx(layout, blueprint, seed);
  const allBuildings = layout.blocks.flatMap((b) => b.buildings);

  const waterSnap = JSON.stringify(ctx.waterFeatures);
  const streetSnap = JSON.stringify(ctx.streets);
  const blockSnap = JSON.stringify(ctx.blocks);
  const treeSnap = JSON.stringify(ctx.trees);
  const stallSnap = JSON.stringify(ctx.marketStalls);

  MODERN_METROPOLIS_MODULE.postProcessMacro?.(ctx);
  MODERN_METROPOLIS_MODULE.postProcessBlocks?.(ctx);
  MODERN_METROPOLIS_MODULE.postProcessBuildings?.(ctx, allBuildings);

  expect(ctx.rng.next(), `${label} external RNG drift`).toBe(controlRngNext);
  expect(JSON.stringify(ctx.waterFeatures), `${label} same-ctx water`).toBe(waterSnap);
  expect(JSON.stringify(ctx.streets), `${label} same-ctx streets`).toBe(streetSnap);
  expect(JSON.stringify(ctx.blocks), `${label} same-ctx blocks`).toBe(blockSnap);
  expect(JSON.stringify(ctx.trees), `${label} same-ctx trees`).toBe(treeSnap);
  expect(JSON.stringify(ctx.marketStalls), `${label} same-ctx stalls`).toBe(stallSnap);

  // Deep-clone re-entry (defeats WeakSet identity guards).
  const cloned = structuredClone(layout);
  const { ctx: clonedCtx, controlRngNext: clonedControlRngNext } = toHookCtx(
    cloned,
    blueprint,
    seed,
  );
  const clonedBuildings = cloned.blocks.flatMap((b) => b.buildings);
  MODERN_METROPOLIS_MODULE.postProcessMacro?.(clonedCtx);
  MODERN_METROPOLIS_MODULE.postProcessBlocks?.(clonedCtx);
  MODERN_METROPOLIS_MODULE.postProcessBuildings?.(clonedCtx, clonedBuildings);

  expect(clonedCtx.rng.next(), `${label} deep-clone RNG drift`).toBe(clonedControlRngNext);
  expect(JSON.stringify(clonedCtx.waterFeatures), `${label} deep-clone water`).toBe(waterSnap);
  expect(JSON.stringify(clonedCtx.streets), `${label} deep-clone streets`).toBe(streetSnap);
  expect(JSON.stringify(clonedCtx.blocks), `${label} deep-clone blocks`).toBe(blockSnap);
  expect(JSON.stringify(clonedCtx.trees), `${label} deep-clone trees`).toBe(treeSnap);
  expect(JSON.stringify(clonedCtx.marketStalls), `${label} deep-clone stalls`).toBe(stallSnap);
}

describe(
  'Wave 7 — modern_metropolis Morphology Module (all 3 subtypes)',
  { timeout: TEST_TIMEOUT },
  () => {
    it('manhattan_cliff: reservoir, central_park giant lung, dry treeAllee (rejects 2-pt cross-water), 12–38F flat_stepped + crownPoly + toneShift, SVG & shared invariants', () => {
      expect(MODERN_METROPOLIS_MODULE.id).toBe('modern_metropolis');
      expect(typeof MODERN_METROPOLIS_MODULE.postProcessMacro).toBe('function');
      expect(typeof MODERN_METROPOLIS_MODULE.postProcessBlocks).toBe('function');
      expect(typeof MODERN_METROPOLIS_MODULE.postProcessBuildings).toBe('function');

      const { doc, layout, blueprint, seed } = buildModernPipelineScene('manhattan_cliff', '01');
      const landmarks = layout.landmarks ?? [];

      // Reservoir exists, is a simple pond polygon, clear of all landmarks (incl. wings).
      const reservoir = layout.waterFeatures.find((w) => w.id === 'wf-mod-reservoir');
      expect(reservoir).toBeDefined();
      expect(reservoir!.kind).toBe('pond');
      expect(isSimpleOpenPolygon(reservoir!.polygon), 'wf-mod-reservoir simple').toBe(true);
      for (const lm of landmarks) {
        expect(polygonsOverlap(reservoir!.polygon, lm.footprint), `reservoir vs ${lm.id}`).toBe(
          false,
        );
        for (const wing of lm.wings ?? []) {
          expect(polygonsOverlap(reservoir!.polygon, wing), `reservoir vs ${lm.id} wing`).toBe(
            false,
          );
        }
      }

      // Central Park giant lung: unified `blk-mod-central-park` (no 124 fragmented BSP shards).
      const centralParkBlocks = layout.blocks.filter(
        (b) => b.voidSemantic === 'central_park' && b.intentionalMacroVoid === true,
      );
      expect(centralParkBlocks.length).toBeGreaterThanOrEqual(1);
      expect(centralParkBlocks.length).toBeLessThanOrEqual(4);
      expect(centralParkBlocks.some((b) => b.id === 'blk-mod-central-park')).toBe(true);
      for (const blk of centralParkBlocks) {
        expect(blk.kind).toBe('park');
        expect(blk.courtyard, `${blk.id} courtyard`).toBeUndefined();
        expect(blk.buildings.length, `${blk.id} eager buildings`).toBe(0);
      }

      // Compute parkBox and verify 0 ground streets cross reservoir or intrude inside parkBox
      // (inset 0.5u), 0 marketStalls inside parkBox, and 0 < canopyTrees <= 45 clear of obstacles.
      const { ctx: parkQueryCtx } = toHookCtx(layout, blueprint, `${seed}-park-query`);
      const parkBox = computeModernCentralParkBox(parkQueryCtx);
      expect(parkBox).not.toBeNull();

      const intrudingStreets: string[] = [];
      for (const st of layout.streets) {
        if (
          st.elevated ||
          st.id.startsWith('st-bridge-') ||
          st.style === 'monumental_bridge' ||
          st.style === 'viaduct' ||
          st.kind === 'rail'
        ) {
          continue;
        }
        if (polylineCrossesPoly(st.points, reservoir!.polygon)) {
          intrudingStreets.push(`${st.id}:reservoir`);
          continue;
        }
        const pts = sampleSegmentEndpointsInclusiveWithNormals(st.points, 1.0);
        if (pts.some((s) => pointInRectStrict(s.pt, parkBox!, 0.5))) {
          intrudingStreets.push(`${st.id}:parkBox`);
        }
      }
      expect(intrudingStreets, 'manhattan_cliff landlocked intruding ground streets').toEqual([]);

      const stallsInPark = (layout.marketStalls ?? []).filter((st) =>
        pointInRectStrict(st.center, parkBox!, 0),
      );
      expect(stallsInPark.length, 'manhattan_cliff marketStalls in parkBox').toBe(0);

      // Synthesized + attached buildings: 0 inside reservoir or central_park blocks.
      const synth = synthesizeFineUrbanBuildings(layout, layout.fineBuildingSeed);
      const allBuildings = [...synth.buildings, ...layout.blocks.flatMap((b) => b.buildings)];
      expect(synth.buildings.length).toBeGreaterThan(20);

      const allBridges: StreetBridgeSpec[] = [];
      for (const wf of layout.waterFeatures) {
        for (const br of wf.bridges ?? []) allBridges.push(br);
      }
      const canopyTrees = (layout.trees ?? []).filter((t) =>
        t.clusterId?.startsWith('mod-park-canopy-'),
      );
      expect(canopyTrees.length).toBeGreaterThan(0);
      expect(canopyTrees.length).toBeLessThanOrEqual(45);
      const badCanopy: string[] = [];
      for (const tr of canopyTrees) {
        const pt: Vec2 = tr.position;
        if (layout.waterFeatures.some((wf) => wf.polygon.length >= 3 && pointInPoly(pt, wf.polygon))) {
          badCanopy.push('water');
        } else if (isPointInAnyBridgeObb(pt, allBridges, 0)) {
          badCanopy.push('bridge');
        } else if (
          layout.streets.some((st) => {
            for (let i = 0; i < st.points.length - 1; i += 1) {
              if (distPtSeg(pt, st.points[i], st.points[i + 1]) < st.width * 0.5) return true;
            }
            return false;
          })
        ) {
          badCanopy.push('street');
        } else if (
          landmarks.some(
            (lm) =>
              (lm.footprint.length >= 3 && pointInPoly(pt, lm.footprint)) ||
              (lm.wings ?? []).some((w) => w.length >= 3 && pointInPoly(pt, w)),
          )
        ) {
          badCanopy.push('landmark');
        } else if (allBuildings.some((b) => b.polygon.length >= 3 && pointInPoly(pt, b.polygon))) {
          badCanopy.push('building');
        }
      }
      expect(badCanopy, 'manhattan_cliff canopy tree violations').toEqual([]);

      let reservoirOverlaps = 0;
      let parkBuildings = 0;
      for (const bld of allBuildings) {
        if (polygonsOverlap(bld.polygon, reservoir!.polygon)) reservoirOverlaps += 1;
        const c = centroid(bld.polygon);
        if (centralParkBlocks.some((pb) => pointInPoly(c, pb.polygon))) parkBuildings += 1;
      }
      expect(reservoirOverlaps).toBe(0);
      expect(parkBuildings).toBe(0);

      const treeAlleeStreets = layout.streets.filter((s) => s.treeAllee === true);
      expect(treeAlleeStreets.length).toBeGreaterThan(0);

      // Inject 2-point straight arterial crossing the reservoir (inside parkBox):
      // postProcessMacro must knife-cut/drop it or strip `treeAllee`.
      const [rMinX, rMinY, rMaxX, rMaxY] = bboxOf(reservoir!.polygon);
      const rMidY = (rMinY + rMaxY) * 0.5;
      const injectLayout = structuredClone(layout);
      injectLayout.streets.push({
        id: 'st-test-2pt-cross-reservoir',
        kind: 'arterial',
        width: 5.0,
        treeAllee: true,
        points: [
          [rMinX - 40, rMidY],
          [rMaxX + 40, rMidY],
        ],
      });
      // Also inject a synthetic water body & 2-point cross-water arterial OUTSIDE parkBox
      // so the direct `tagModernTreeAllees` scrubber path is exercised without park truncation.
      const outWaterPoly: Vec2[] = [
        [80, 80],
        [160, 80],
        [160, 140],
        [80, 140],
        [80, 80],
      ];
      injectLayout.waterFeatures.push({
        id: 'wf-test-outside-pond',
        kind: 'pond',
        polygon: outWaterPoly,
      });
      injectLayout.streets.push({
        id: 'st-test-2pt-cross-water-outside',
        kind: 'arterial',
        width: 5.0,
        treeAllee: true,
        points: [
          [40, 110],
          [200, 110],
        ],
      });
      const { ctx: injectCtx } = toHookCtx(injectLayout, blueprint, `${seed}-inject`);
      MODERN_METROPOLIS_MODULE.postProcessMacro?.(injectCtx);
      const resFragments = injectCtx.streets.filter((s) =>
        s.id.startsWith('st-test-2pt-cross-reservoir'),
      );
      for (const frag of resFragments) {
        if (polylineCrossesPoly(frag.points, reservoir!.polygon)) {
          expect(frag.treeAllee, `${frag.id} crosses reservoir`).not.toBe(true);
        }
      }
      const injectedOutside = injectCtx.streets.find(
        (s) => s.id === 'st-test-2pt-cross-water-outside',
      );
      expect(injectedOutside).toBeDefined();
      expect(injectedOutside!.treeAllee).not.toBe(true);

      // High-rise architecture: flat_stepped 12–38F + crownPoly + multi-step toneShift.
      const flatStepped = synth.buildings.filter((b) => b.roofStyle === 'flat_stepped');
      expect(flatStepped.length).toBeGreaterThan(0);
      const floorsInRange = flatStepped.filter(
        (b) => typeof b.heightFloors === 'number' && b.heightFloors >= 12 && b.heightFloors <= 38,
      );
      expect(floorsInRange.length).toBe(flatStepped.length);
      const withCrown = synth.buildings.filter(
        (b) => Array.isArray(b.crownPoly) && b.crownPoly.length >= 3,
      );
      expect(withCrown.length).toBeGreaterThan(0);
      const toneBuckets = new Set(
        synth.buildings
          .map((b) => b.toneShift)
          .filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
          .map((v) => Math.round(v * 10) / 10),
      );
      expect(toneBuckets.size).toBeGreaterThanOrEqual(4);

      // SVG parity: central_park semantic void + long-shadow 2.5D roofs.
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
      const fullSvg = exportToSvg(buildRenderScene(doc), doc, PARCHMENT);
      for (const svg of [svgLod1, svgLod2, fullSvg]) {
        expect(svg).toContain('data-void-semantic="central_park"');
        expect(svg).toContain('id="street-buildings"');
        expect(svg).toContain('fill="rgba(64, 48, 34, 0.14)"');
        expect(svg).toMatch(/rgba\(255,248,232,0\.32\)|rgba\(205,220,238,0\.18\)|fill-opacity=/);
        expect(svg).not.toContain('NaN');
        expect(svg).not.toContain('<script');
        expect(svg).not.toMatch(/evenodd/i);
      }

      console.info(
        `[W7 modern manhattan_cliff] parkBlocks=${centralParkBlocks.length}, allee=${treeAlleeStreets.length}, flatStepped=${flatStepped.length}, crowns=${withCrown.length}, tones=${toneBuckets.size}`,
      );

      assertSharedInvariants(layout, blueprint, seed, 'manhattan_cliff');

      // Also verify `manhattan_cliff` with `waterFeatureMode: 'through_river'`.
      const riverScene = buildModernPipelineScene('manhattan_cliff', 'river-01', 'through_river');
      const rReservoir = riverScene.layout.waterFeatures.find((w) => w.id === 'wf-mod-reservoir');
      expect(rReservoir, 'manhattan_cliff river wf-mod-reservoir').toBeDefined();
      expect(isSimpleOpenPolygon(rReservoir!.polygon), 'manhattan_cliff river reservoir simple').toBe(
        true,
      );
      const { ctx: rParkCtx } = toHookCtx(
        riverScene.layout,
        riverScene.blueprint,
        `${riverScene.seed}-park-query`,
      );
      const rParkBox = computeModernCentralParkBox(rParkCtx);
      expect(rParkBox).not.toBeNull();
      const rCentralParks = riverScene.layout.blocks.filter(
        (b) => b.voidSemantic === 'central_park' && b.intentionalMacroVoid === true,
      );
      expect(rCentralParks.length).toBeGreaterThanOrEqual(1);
      expect(rCentralParks.length).toBeLessThanOrEqual(4);
      const rIntruding: string[] = [];
      for (const st of riverScene.layout.streets) {
        if (
          st.elevated ||
          st.id.startsWith('st-bridge-') ||
          st.style === 'monumental_bridge' ||
          st.style === 'viaduct' ||
          st.kind === 'rail'
        ) {
          continue;
        }
        if (polylineCrossesPoly(st.points, rReservoir!.polygon)) {
          rIntruding.push(`${st.id}:reservoir`);
          continue;
        }
        const pts = sampleSegmentEndpointsInclusiveWithNormals(st.points, 1.0);
        if (pts.some((s) => pointInRectStrict(s.pt, rParkBox!, 0.5))) {
          rIntruding.push(`${st.id}:parkBox`);
        }
      }
      expect(rIntruding, 'manhattan_cliff river intruding ground streets').toEqual([]);
      const rStallsInPark = (riverScene.layout.marketStalls ?? []).filter((st) =>
        pointInRectStrict(st.center, rParkBox!, 0),
      );
      expect(rStallsInPark.length, 'manhattan_cliff river marketStalls in parkBox').toBe(0);
      assertSharedInvariants(
        riverScene.layout,
        riverScene.blueprint,
        riverScene.seed,
        'manhattan_cliff_river',
      );
    });

    it('riverbend_cbd: central green lung (0 buildings), 18–42F sculptural supertall towers + crownPoly + mikrorayon_park greenery, & shared invariants', () => {
      const { layout, blueprint, seed } = buildModernPipelineScene('riverbend_cbd', '01');

      const greenLungBlocks = layout.blocks.filter(
        (b) =>
          b.intentionalMacroVoid === true &&
          (b.voidSemantic === 'central_park' || b.voidSemantic === 'bosquets'),
      );
      expect(greenLungBlocks.length).toBeGreaterThanOrEqual(2);
      for (const blk of greenLungBlocks) {
        expect(blk.kind).toBe('park');
        expect(blk.courtyard, `${blk.id} courtyard`).toBeUndefined();
        expect(blk.buildings.length, `${blk.id} eager buildings`).toBe(0);
      }

      const towerBaseGreenery = layout.blocks.filter(
        (b) => b.intentionalMacroVoid !== true && b.voidSemantic === 'mikrorayon_park',
      );
      expect(towerBaseGreenery.length).toBeGreaterThan(0);

      const synth = synthesizeFineUrbanBuildings(layout, layout.fineBuildingSeed);
      const allBuildings = [...synth.buildings, ...layout.blocks.flatMap((b) => b.buildings)];
      expect(synth.buildings.length).toBeGreaterThan(15);

      let lungBuildings = 0;
      for (const bld of allBuildings) {
        const c = centroid(bld.polygon);
        if (greenLungBlocks.some((pb) => pointInPoly(c, pb.polygon))) lungBuildings += 1;
      }
      expect(lungBuildings).toBe(0);

      const supertalls = synth.buildings.filter(
        (b) =>
          b.roofStyle === 'flat_stepped' &&
          typeof b.heightFloors === 'number' &&
          b.heightFloors >= 18 &&
          b.heightFloors <= 42,
      );
      expect(supertalls.length).toBeGreaterThan(0);
      const withCrown = supertalls.filter(
        (b) => Array.isArray(b.crownPoly) && b.crownPoly.length >= 3,
      );
      expect(withCrown.length).toBeGreaterThan(0);

      const svgLod1 = buildStreetLayoutSvg(layout, PARCHMENT, fmt, {
        sceneWidth: WIDTH,
        sceneHeight: HEIGHT,
        lodZoom: 1.0,
      });
      expect(svgLod1).toContain('data-void-semantic="mikrorayon_park"');
      expect(svgLod1).toMatch(/data-void-semantic="(central_park|bosquets)"/);
      expect(svgLod1).not.toContain('NaN');
      expect(svgLod1).not.toMatch(/evenodd/i);

      console.info(
        `[W7 modern riverbend_cbd] lungBlocks=${greenLungBlocks.length}, towerBase=${towerBaseGreenery.length}, supertalls=${supertalls.length}, crowns=${withCrown.length}`,
      );

      assertSharedInvariants(layout, blueprint, seed, 'riverbend_cbd');

      // Re-entry regression seed caught by `mod-neon`: `widenedModernStreetArrays` previously
      // let unselected river-crossing candidates re-test at un-widened width on same-array re-entry.
      clearEngineCaches();
      const probeSeed = 'probe-riverbend_cbd-c1';
      const probeBp = makeBlueprint('riverbend_cbd');
      const probeDoc = generateSettlementStreetMap({
        seed: probeSeed,
        title: probeBp.title,
        settlementKind: 'capital',
        scaleKind: 'settlement',
        childBounds: { width: WIDTH, height: HEIGHT },
        cityBlueprint: {...probeBp, urbanPattern:true},
      });
      const probeLayout = probeDoc.extensions[
        STREET_LAYOUT_EXTENSION_KEY
      ] as unknown as StreetLayoutScene;
      assertSharedInvariants(probeLayout, probeBp, probeSeed, 'probe-riverbend_cbd-c1');
    });

    it('cellular_squares: >= 6 evenly spaced cellular_square plazas (>= minSpacing, 0 buildings, SVG attribute) & shared invariants', () => {
      const { layout, blueprint, seed } = buildModernPipelineScene('cellular_squares', '01');
      const mpu = layout.metersPerUnit ?? 4.0;
      const minSpacing = clamp(160 / mpu, 28, 70);

      const squares = layout.blocks.filter(
        (b) => b.voidSemantic === 'cellular_square' && b.intentionalMacroVoid === true,
      );
      expect(squares.length).toBeGreaterThanOrEqual(6);
      expect(squares.length).toBeLessThanOrEqual(12);
      for (const sq of squares) {
        expect(sq.kind).toBe('plaza');
        expect(sq.courtyard, `${sq.id} courtyard`).toBeUndefined();
        expect(sq.buildings.length, `${sq.id} eager buildings`).toBe(0);
      }

      // Verify pairwise center-to-center spacing >= minSpacing.
      const centers = squares.map((sq) => ({ id: sq.id, c: centroid(sq.polygon) }));
      let minObserved = Infinity;
      for (let i = 0; i < centers.length; i += 1) {
        for (let j = i + 1; j < centers.length; j += 1) {
          const d = Math.hypot(
            centers[i].c[0] - centers[j].c[0],
            centers[i].c[1] - centers[j].c[1],
          );
          if (d < minObserved) minObserved = d;
          expect(
            d,
            `spacing ${centers[i].id} <-> ${centers[j].id}`,
          ).toBeGreaterThanOrEqual(minSpacing - 1e-3);
        }
      }

      const synth = synthesizeFineUrbanBuildings(layout, layout.fineBuildingSeed);
      const allBuildings = [...synth.buildings, ...layout.blocks.flatMap((b) => b.buildings)];
      let squareBuildings = 0;
      for (const bld of allBuildings) {
        const c = centroid(bld.polygon);
        if (squares.some((sq) => pointInPoly(c, sq.polygon))) squareBuildings += 1;
      }
      expect(squareBuildings).toBe(0);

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
        expect(svg).toContain('data-void-semantic="cellular_square"');
        expect(svg).not.toContain('NaN');
        expect(svg).not.toMatch(/evenodd/i);
      }

      console.info(
        `[W7 modern cellular_squares] count=${squares.length}, minSpacing=${minSpacing.toFixed(1)}, minObserved=${minObserved.toFixed(1)}`,
      );

      assertSharedInvariants(layout, blueprint, seed, 'cellular_squares');
    });
  },
);
