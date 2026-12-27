/**
 * World Map Studio — Wave 7 Haussmann Baroque Morphology QA Guards
 * (`tests/engine/wave7-morph-haussmann.test.ts`)
 *
 * Verifies `HAUSSMANN_BAROQUE_MODULE` (macro Étoile star ring + radial tree-allee
 * boulevards, water avoidance, zero acute outer scissor crossings, micro `bosquets`
 * green axes + central plaza void protection + pan-coupé + simplicity + `lightwell`
 * courtyards), synthesized mansard/crownPoly/toneShift building variety, and SVG
 * emission of `data-void-semantic="bosquets"` + 2.5D roof shaded faces.
 */

import { describe, expect, it } from 'vitest';
import {
  STREET_LAYOUT_EXTENSION_KEY,
  buildRenderScene,
  clearEngineCaches,
  generateSettlementStreetMap,
  synthesizeFineUrbanBuildings,
} from '../../src/engine';
import { FastXoshiroPrng } from '../../src/generators/buildingSynthesizer';
import { resolveCityConfig } from '../../src/generators/city/cityConfigAndPalettes';
import { HAUSSMANN_BAROQUE_MODULE } from '../../src/generators/city/morphologies/haussmann';
import type { MorphologyHookContext } from '../../src/generators/city/morphologies/types';
import { buildStreetLayoutSvg, exportToSvg } from '../../src/renderer';
import type {
  CityBlueprintSpec,
  MapDocumentV1,
  StreetBlockZone,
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

function openRing(poly: readonly Vec2[]): Vec2[] {
  if (poly.length < 2) return poly.slice();
  const f = poly[0];
  const l = poly[poly.length - 1];
  return Math.hypot(f[0] - l[0], f[1] - l[1]) < 1e-6 ? poly.slice(0, -1) : poly.slice();
}

function signedPolyArea(poly: readonly Vec2[]): number {
  const r = openRing(poly);
  let sum = 0;
  for (let i = 0; i < r.length; i += 1) {
    const a = r[i];
    const b = r[(i + 1) % r.length];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum * 0.5;
}

function polygonArea(poly: readonly Vec2[]): number {
  return Math.abs(signedPolyArea(poly));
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

function segIntersectAngle(
  a: Vec2,
  b: Vec2,
  c: Vec2,
  d: Vec2,
): { point: Vec2; angleDeg: number } | null {
  const rX = b[0] - a[0];
  const rY = b[1] - a[1];
  const sX = d[0] - c[0];
  const sY = d[1] - c[1];
  const denom = rX * sY - rY * sX;
  if (Math.abs(denom) < 1e-9) return null;
  const qpx = c[0] - a[0];
  const qpy = c[1] - a[1];
  const t = (qpx * sY - qpy * sX) / denom;
  const u = (qpx * rY - qpy * rX) / denom;
  if (t <= 0.04 || t >= 0.96 || u <= 0.04 || u >= 0.96) return null;
  const lr = Math.hypot(rX, rY);
  const ls = Math.hypot(sX, sY);
  if (lr < 1e-6 || ls < 1e-6) return null;
  const cos = Math.max(-1, Math.min(1, Math.abs((rX * sX + rY * sY) / (lr * ls))));
  const angleDeg = (Math.acos(cos) * 180) / Math.PI;
  return { point: [a[0] + rX * t, a[1] + rY * t], angleDeg };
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

function findUnchamferedAcuteConvexCorners(poly: readonly Vec2[], angleLimitDeg: number, minEdgeLen: number): number[] {
  const r = openRing(poly);
  const n = r.length;
  if (n < 3) return [];
  const sign = signedPolyArea(r) >= 0 ? 1 : -1;
  const hits: number[] = [];
  for (let i = 0; i < n; i += 1) {
    const prev = r[(i - 1 + n) % n];
    const curr = r[i];
    const next = r[(i + 1) % n];
    const v1x = prev[0] - curr[0];
    const v1y = prev[1] - curr[1];
    const v2x = next[0] - curr[0];
    const v2y = next[1] - curr[1];
    const l1 = Math.hypot(v1x, v1y);
    const l2 = Math.hypot(v2x, v2y);
    if (l1 <= minEdgeLen || l2 <= minEdgeLen) continue;
    // Convex interior corner when turn from (curr-prev) to (next-curr) matches polygon winding sign.
    const e1x = curr[0] - prev[0];
    const e1y = curr[1] - prev[1];
    const turnCross = e1x * v2y - e1y * v2x;
    if (turnCross * sign <= 0) continue;
    const cos = Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / (l1 * l2)));
    const deg = (Math.acos(cos) * 180) / Math.PI;
    if (deg < angleLimitDeg) hits.push(deg);
  }
  return hits;
}

function buildHaussmannTestScene(): {
  doc: MapDocumentV1;
  layout: StreetLayoutScene;
  hookCtx: MorphologyHookContext | null;
} {
  clearEngineCaches();
  const seed = 'wave7-haussmann-baroque-qa-01';
  const blueprint: CityBlueprintSpec = {
    title: 'Lutetia Baroque',
    settlementKind: 'capital',
    stackMode: 'single',
    tiers: [],
    landmarks: [],
    namedStreets: [],
    morphology: 'haussmann_baroque',
    cityScale: 'grand_city',
    wallRings: 1,
    rawPrompt: 'haussmann baroque etoile star ring boulevards bosquets capital',
  };

  const doc = generateSettlementStreetMap({
    seed,
    title: 'Lutetia Baroque',
    settlementKind: 'capital',
    scaleKind: 'settlement',
    childBounds: { width: WIDTH, height: HEIGHT },
    cityBlueprint: {...blueprint, urbanPattern:true},
  });
  const layout = doc.extensions[STREET_LAYOUT_EXTENSION_KEY] as unknown as StreetLayoutScene;
  let hookCtx: MorphologyHookContext | null = null;

  // Apply hooks directly when morphologies/index.ts has not mounted this module yet.
  const hasRingAlready = layout.streets.some((s) => s.id.startsWith('st-hau-etoile-ring'));
  if (!hasRingAlready) {
    const rng = FastXoshiroPrng.fromSeed(`${seed}::haussmann-hooks`);
    const metersPerUnit = layout.metersPerUnit ?? 3.0;
    const config = resolveCityConfig('capital', blueprint, [], metersPerUnit, rng);
    const cx = layout.coreCenter?.[0] ?? WIDTH * 0.5;
    const cy = layout.coreCenter?.[1] ?? HEIGHT * 0.48;
    const walls = layout.walls ?? [];
    const suburbZones = layout.suburbZones ?? [];
    const landmarks = layout.landmarks ?? [];
    const trees = layout.trees ?? [];
    const districtLabels = layout.districtLabels ?? [];
    const marketStalls = layout.marketStalls ?? [];
    const junctions = layout.junctions ?? [];
    const culDeSacs = layout.culDeSacs ?? [];

    hookCtx = {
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

    HAUSSMANN_BAROQUE_MODULE.postProcessMacro?.(hookCtx);
    HAUSSMANN_BAROQUE_MODULE.postProcessBlocks?.(hookCtx);

    layout.walls = walls;
    layout.suburbZones = suburbZones;
    layout.landmarks = landmarks;
    layout.trees = trees;
    layout.districtLabels = districtLabels;
    layout.marketStalls = marketStalls;
    layout.junctions = junctions;
    layout.culDeSacs = culDeSacs;
    layout.fineBuildingSeed = `${seed}::haussmann-post-hooks`;
    clearEngineCaches();
    doc.extensions[STREET_LAYOUT_EXTENSION_KEY] = layout as unknown as Record<string, unknown>;
  }

  return { doc, layout, hookCtx };
}

function getEtoileRingMetrics(streets: readonly StreetSegment[]): {
  ringSegments: StreetSegment[];
  center: Vec2;
  radius: number;
  ringWidth: number;
} {
  const ringSegments = streets.filter((s) => s.id.startsWith('st-hau-etoile-ring'));
  const pts: Vec2[] = [];
  let maxWidth = 0;
  for (const s of ringSegments) {
    if (s.width > maxWidth) maxWidth = s.width;
    for (const p of s.points) pts.push(p);
  }
  const sum = pts.reduce<Vec2>((acc, p) => [acc[0] + p[0], acc[1] + p[1]], [0, 0]);
  const center: Vec2 =
    pts.length > 0 ? [sum[0] / pts.length, sum[1] / pts.length] : [WIDTH * 0.5, HEIGHT * 0.48];
  const radius =
    pts.length > 0
      ? pts.reduce((acc, p) => acc + Math.hypot(p[0] - center[0], p[1] - center[1]), 0) / pts.length
      : 16;
  return { ringSegments, center, radius, ringWidth: maxWidth };
}

describe('Wave 7 haussmann_baroque morphology module', () => {
  it(
    'exports HAUSSMANN_BAROQUE_MODULE with Étoile star ring, 6-7 tree-allee spokes (>=45° spacing), zero river wading, and no acute (<35°) outer scissor crossings',
    () => {
      expect(HAUSSMANN_BAROQUE_MODULE.id).toBe('haussmann_baroque');
      expect(typeof HAUSSMANN_BAROQUE_MODULE.postProcessMacro).toBe('function');
      expect(typeof HAUSSMANN_BAROQUE_MODULE.postProcessBlocks).toBe('function');

      const { layout } = buildHaussmannTestScene();
      const { ringSegments, center, radius } = getEtoileRingMetrics(layout.streets);
      expect(ringSegments.length).toBeGreaterThan(0);
      expect(ringSegments.every((s) => s.treeAllee === true)).toBe(true);

      const treeAlleeSpokes = layout.streets.filter(
        (s) => s.id.startsWith('st-hau-spoke-') && s.treeAllee === true,
      );
      expect(treeAlleeSpokes.length).toBeGreaterThanOrEqual(6);
      expect(treeAlleeSpokes.length).toBeLessThanOrEqual(7);

      // Spoke starts on Étoile outer edge, stays outside center, and avoids waterFeatures without bridges.
      const spokeAngles: number[] = [];
      for (const sp of treeAlleeSpokes) {
        const start = sp.points[0];
        expect(Math.abs(Math.hypot(start[0] - center[0], start[1] - center[1]) - radius)).toBeLessThanOrEqual(1.5);
        spokeAngles.push(Math.atan2(start[1] - center[1], start[0] - center[0]));

        for (let i = 0; i < sp.points.length - 1; i += 1) {
          const a = sp.points[i];
          const b = sp.points[i + 1];
          expect(distPtSeg(center, a, b)).toBeGreaterThanOrEqual(radius * 0.95);
          const steps = Math.max(2, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 3));
          for (let s = 0; s <= steps; s += 1) {
            const t = s / steps;
            const px = a[0] + (b[0] - a[0]) * t;
            const py = a[1] + (b[1] - a[1]) * t;
            for (const wf of layout.waterFeatures) {
              expect(pointInPoly([px, py], wf.polygon)).toBe(false);
            }
          }
        }
      }

      // Sorted radial angles (including wrap-around 2*PI gap) must all be >= 45°.
      const sorted = spokeAngles
        .map((ang) => ((ang % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2))
        .sort((a, b) => a - b);
      for (let i = 0; i < sorted.length; i += 1) {
        const next = i === sorted.length - 1 ? sorted[0] + Math.PI * 2 : sorted[i + 1];
        const gapDeg = ((next - sorted[i]) * 180) / Math.PI;
        expect(gapDeg).toBeGreaterThanOrEqual(45 - 1e-3);
      }

      // No existing ground road penetrates dist < radius * 0.92.
      const groundStreets = layout.streets.filter(
        (s) =>
          !s.id.startsWith('st-hau-etoile-ring') &&
          !s.id.startsWith('st-hau-spoke-') &&
          !s.elevated &&
          !s.id.startsWith('st-bridge-'),
      );
      const penetrating: string[] = [];
      for (const st of groundStreets) {
        for (let i = 0; i < st.points.length - 1; i += 1) {
          if (distPtSeg(center, st.points[i], st.points[i + 1]) < radius * 0.92) {
            penetrating.push(st.id);
            break;
          }
        }
      }
      expect(penetrating).toEqual([]);

      // Zero acute (<35°) proper crossings among spoke/arterial boulevards outside ring radius.
      const checkStreets = layout.streets.filter(
        (s) =>
          !s.id.startsWith('st-hau-etoile-ring') &&
          (s.id.startsWith('st-hau-spoke-') || s.kind === 'arterial'),
      );
      const acuteCrossings: Array<{ a: string; b: string; angleDeg: number }> = [];
      for (let i = 0; i < checkStreets.length; i += 1) {
        const sA = checkStreets[i];
        for (let j = i + 1; j < checkStreets.length; j += 1) {
          const sB = checkStreets[j];
          for (let pa = 0; pa < sA.points.length - 1; pa += 1) {
            for (let pb = 0; pb < sB.points.length - 1; pb += 1) {
              const hit = segIntersectAngle(
                sA.points[pa],
                sA.points[pa + 1],
                sB.points[pb],
                sB.points[pb + 1],
              );
              if (!hit) continue;
              const dRing = Math.hypot(hit.point[0] - center[0], hit.point[1] - center[1]);
              if (dRing > radius * 1.02 && hit.angleDeg < 35) {
                acuteCrossings.push({ a: sA.id, b: sB.id, angleDeg: hit.angleDeg });
              }
            }
          }
        }
      }
      expect(acuteCrossings).toEqual([]);
    },
    TEST_TIMEOUT,
  );

  it(
    'protects scale-adaptive axial bosquets green axes (area 0.04..0.18, zero landmark overlap) and Étoile center plaza with zero buildings, simple pan-coupé blocks, 100% lightwell fillables, and hook idempotency',
    () => {
      const { layout, hookCtx } = buildHaussmannTestScene();
      const { center, radius, ringWidth } = getEtoileRingMetrics(layout.streets);
      const innerClearR = Math.max(0, radius - ringWidth * 0.5);

      const nonFarmBlocks = layout.blocks.filter((b) => b.kind !== 'farm');
      const totalUrbanArea = nonFarmBlocks.reduce((acc, b) => acc + polygonArea(b.polygon), 0);
      expect(totalUrbanArea).toBeGreaterThan(0);

      const allBosquetsBlocks = layout.blocks.filter((b) => b.voidSemantic === 'bosquets');
      for (const blk of allBosquetsBlocks) {
        expect(blk.buildings.length).toBe(0);
      }
      // Scale-adaptive axial `bosquets` macro-void corridor: >= 2 blocks, <= max(4, ceil(nonFarm * 0.03)), 0.04..0.18 urban area.
      const bosquetsBlocks = allBosquetsBlocks.filter((b) => b.intentionalMacroVoid === true);
      const maxBosquetsBlocks = Math.max(4, Math.ceil(nonFarmBlocks.length * 0.03));
      expect(bosquetsBlocks.length).toBeGreaterThanOrEqual(2);
      expect(bosquetsBlocks.length).toBeLessThanOrEqual(maxBosquetsBlocks);
      let bosquetsArea = 0;
      const landmarks = layout.landmarks ?? [];
      for (const blk of bosquetsBlocks) {
        expect(blk.intentionalMacroVoid).toBe(true);
        expect(blk.buildings.length).toBe(0);
        // Bosquets parks must never overwrite a landmark site.
        for (const lm of landmarks) {
          expect(pointInPoly(lm.position, blk.polygon)).toBe(false);
        }
        bosquetsArea += polygonArea(blk.polygon);
      }
      const bosquetsRatio = bosquetsArea / totalUrbanArea;
      expect(bosquetsRatio).toBeGreaterThanOrEqual(0.04);
      expect(bosquetsRatio).toBeLessThanOrEqual(0.18);

      const ringCenterBlocks = layout.blocks.filter((b) => {
        const c = centroid(b.polygon);
        return Math.hypot(c[0] - center[0], c[1] - center[1]) <= radius;
      });
      expect(ringCenterBlocks.length).toBeGreaterThanOrEqual(1);
      for (const blk of ringCenterBlocks) {
        expect(blk.intentionalMacroVoid).toBe(true);
        expect(blk.buildings.length).toBe(0);
      }

      // 100% of remaining fillable urban blocks must carry voidSemantic === 'lightwell'.
      const fillableUrbanBlocks = nonFarmBlocks.filter(
        (b) => b.kind !== 'park' && b.kind !== 'plaza' && b.intentionalMacroVoid !== true,
      );
      expect(fillableUrbanBlocks.length).toBeGreaterThan(0);
      const missingLightwell = fillableUrbanBlocks.filter((b) => b.voidSemantic !== 'lightwell');
      expect(missingLightwell.map((b) => b.id)).toEqual([]);

      // All non-farm block polygons must be strictly simple (zero self-intersections / touches).
      const nonSimpleBlocks = nonFarmBlocks.filter((b) => !isSimpleOpenPolygon(b.polygon));
      expect(nonSimpleBlocks.map((b) => b.id)).toEqual([]);

      // Lightwell blocks with adjacent edges > 3u must have zero unchamfered convex <63° acute corners.
      const unchamferedAcute: Array<{ id: string; angles: number[] }> = [];
      for (const blk of fillableUrbanBlocks) {
        const hits = findUnchamferedAcuteConvexCorners(blk.polygon, 63, 3);
        if (hits.length > 0) unchamferedAcute.push({ id: blk.id, angles: hits });
      }
      expect(unchamferedAcute).toEqual([]);

      // Re-run fine urban building synthesis after hooks and confirm zero stray buildings in macro voids or Étoile ring.
      const synth = synthesizeFineUrbanBuildings(layout, layout.fineBuildingSeed);
      expect(synth.buildings.length).toBeGreaterThan(50);

      const macroVoidBlocks: StreetBlockZone[] = layout.blocks.filter(
        (b) => b.intentionalMacroVoid === true,
      );
      let buildingsInMacroVoid = 0;
      let buildingsInEtoileClear = 0;
      const allBuildings = [...synth.buildings, ...layout.blocks.flatMap((b) => b.buildings)];
      for (const bld of allBuildings) {
        const c = centroid(bld.polygon);
        if (macroVoidBlocks.some((vb) => pointInPoly(c, vb.polygon))) {
          buildingsInMacroVoid += 1;
        }
        if (
          Math.hypot(c[0] - center[0], c[1] - center[1]) < innerClearR ||
          bld.polygon.some((pt) => Math.hypot(pt[0] - center[0], pt[1] - center[1]) < innerClearR)
        ) {
          buildingsInEtoileClear += 1;
        }
      }
      expect(buildingsInMacroVoid).toBe(0);
      expect(buildingsInEtoileClear).toBe(0);

      // Re-entry idempotency: running macro + blocks hooks a second time must keep streets, blocks, bosquets count, and terre-plein trees identical.
      if (hookCtx) {
        const streetsBefore = hookCtx.streets.map((s) => ({
          id: s.id,
          width: s.width,
          treeAllee: s.treeAllee,
          points: s.points.map((p) => [p[0], p[1]] as Vec2),
        }));
        const blocksBefore = hookCtx.blocks.map((b) => ({
          id: b.id,
          voidSemantic: b.voidSemantic,
          polygon: b.polygon.map((p) => [p[0], p[1]] as Vec2),
        }));
        const bosquetsCountBefore = hookCtx.blocks.filter(
          (b) => b.voidSemantic === 'bosquets' && b.intentionalMacroVoid === true,
        ).length;
        const terrePleinBefore = hookCtx.trees.filter((t) =>
          t.clusterId?.startsWith('hau-etoile-terre-plein'),
        ).length;

        HAUSSMANN_BAROQUE_MODULE.postProcessMacro?.(hookCtx);
        HAUSSMANN_BAROQUE_MODULE.postProcessBlocks?.(hookCtx);

        const streetsAfter = hookCtx.streets.map((s) => ({
          id: s.id,
          width: s.width,
          treeAllee: s.treeAllee,
          points: s.points.map((p) => [p[0], p[1]] as Vec2),
        }));
        const blocksAfter = hookCtx.blocks.map((b) => ({
          id: b.id,
          voidSemantic: b.voidSemantic,
          polygon: b.polygon.map((p) => [p[0], p[1]] as Vec2),
        }));
        const bosquetsCountAfter = hookCtx.blocks.filter(
          (b) => b.voidSemantic === 'bosquets' && b.intentionalMacroVoid === true,
        ).length;
        const terrePleinAfter = hookCtx.trees.filter((t) =>
          t.clusterId?.startsWith('hau-etoile-terre-plein'),
        ).length;

        expect(streetsAfter).toEqual(streetsBefore);
        expect(blocksAfter).toEqual(blocksBefore);
        expect(bosquetsCountAfter).toBe(bosquetsCountBefore);
        expect(terrePleinAfter).toBe(terrePleinBefore);
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'synthesizes majority mansard roofs with crownPoly and diverse toneShift, and exports valid SVG with bosquets and 2.5D roof shading',
    () => {
      const { doc, layout } = buildHaussmannTestScene();
      const synth = synthesizeFineUrbanBuildings(layout, layout.fineBuildingSeed);
      expect(synth.buildings.length).toBeGreaterThan(50);

      const mansardCount = synth.buildings.filter((b) => b.roofStyle === 'mansard').length;
      const crownCount = synth.buildings.filter(
        (b) => Array.isArray(b.crownPoly) && b.crownPoly.length >= 3,
      ).length;
      const toneBuckets = new Set(
        synth.buildings
          .map((b) => b.toneShift)
          .filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
          .map((v) => Math.round(v * 10) / 10),
      );
      expect(mansardCount / synth.buildings.length).toBeGreaterThan(0.5);
      expect(crownCount / synth.buildings.length).toBeGreaterThan(0.5);
      expect(toneBuckets.size).toBeGreaterThanOrEqual(8);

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

      expect(macroSvg).toContain('data-void-semantic="bosquets"');
      expect(fullSvg).toContain('data-void-semantic="bosquets"');
      // 2.5D roof crown / shaded face layers must be present in both macro and street-detail SVGs.
      expect(macroSvg).toMatch(/rgba\(255,248,232,0\.32\)|rgba\(54,38,22,0\.18\)/);
      expect(detailSvg).toMatch(/fill-opacity=/);
      expect(macroSvg).not.toMatch(/evenodd/i);
      expect(detailSvg).not.toMatch(/evenodd/i);
    },
    TEST_TIMEOUT,
  );

  it(
    'preserves boundary small-area (~195 m²) & asymmetric 40° acute blocks across same-array and shallow-copy re-entry, and never tags 2-point cross-river arterials as treeAllee',
    () => {
      const mpu = 3;
      const rng = FastXoshiroPrng.fromSeed('wave7-haussmann-neon-regressions');
      const blueprint: CityBlueprintSpec = {
        title: 'Regression Fixture',
        settlementKind: 'capital',
        stackMode: 'single',
        tiers: [],
        landmarks: [],
        namedStreets: [],
        morphology: 'haussmann_baroque',
        cityScale: 'grand_city',
        wallRings: 1,
      };
      const config = resolveCityConfig('capital', blueprint, [], mpu, rng);

      // (a) Boundary ~195 m² (21.69 u² at mpu=3) acute isosceles triangle (~45° apex, non-sliver)
      const boundaryAcuteBlock: StreetBlockZone = {
        id: 'blk-reg-boundary-195',
        kind: 'residential',
        polygon: [
          [200, 200],
          [206, 200],
          [203, 207.23],
          [200, 200],
        ],
        buildings: [],
      };
      // Asymmetric 40° acute convex pentagon (adjacent edges l1=30, l2=4)
      const a40 = (40 * Math.PI) / 180;
      const asymPentagonBlock: StreetBlockZone = {
        id: 'blk-reg-asym-40',
        kind: 'residential',
        polygon: [
          [320, 200],
          [350, 200],
          [350, 212],
          [330, 214],
          [320 + 4 * Math.cos(a40), 200 + 4 * Math.sin(a40)],
          [320, 200],
        ],
        buildings: [],
      };
      // Pre-existing intentional bosquets block keeps Step 2 idempotently satisfied so Step 3 exercises both targets directly.
      const existingBosquets: StreetBlockZone = {
        id: 'blk-reg-bosquets-guard',
        kind: 'park',
        voidSemantic: 'bosquets',
        intentionalMacroVoid: true,
        hasCourtyardGarden: true,
        polygon: [
          [600, 200],
          [680, 200],
          [680, 280],
          [600, 280],
          [600, 200],
        ],
        buildings: [],
      };

      const blocksCtx: MorphologyHookContext = {
        config,
        subtype: 'default',
        width: 1000,
        height: 800,
        bounds: [0, 0, 1000, 800],
        center: [500, 400],
        cx: 500,
        cy: 400,
        rx: 320,
        ry: 240,
        metersPerUnit: mpu,
        rng: rng.fork('blocks'),
        waterFeatures: [],
        streets: [],
        walls: [],
        blocks: [boundaryAcuteBlock, asymPentagonBlock, existingBosquets],
        suburbZones: [],
        landmarks: [],
        trees: [],
        districtLabels: [],
        marketStalls: [],
        junctions: [],
        culDeSacs: [],
      };

      // Run 1
      HAUSSMANN_BAROQUE_MODULE.postProcessBlocks?.(blocksCtx);
      const snap1 = blocksCtx.blocks
        .filter((b) => b.id.startsWith('blk-reg-boundary') || b.id.startsWith('blk-reg-asym'))
        .map((b) => ({
          id: b.id,
          kind: b.kind,
          voidSemantic: b.voidSemantic,
          polygon: b.polygon.map((p) => [p[0], p[1]] as Vec2),
        }));
      expect(snap1).toHaveLength(2);
      for (const s of snap1) {
        expect(s.kind).not.toBe('plaza');
        expect(s.voidSemantic).toBe('lightwell');
        expect(isSimpleOpenPolygon(s.polygon)).toBe(true);
      }

      // Run 2 (same array reference)
      HAUSSMANN_BAROQUE_MODULE.postProcessBlocks?.(blocksCtx);
      const snap2 = blocksCtx.blocks
        .filter((b) => b.id.startsWith('blk-reg-boundary') || b.id.startsWith('blk-reg-asym'))
        .map((b) => ({
          id: b.id,
          kind: b.kind,
          voidSemantic: b.voidSemantic,
          polygon: b.polygon.map((p) => [p[0], p[1]] as Vec2),
        }));
      expect(snap2).toEqual(snap1);

      // Run 3 (shallow-copied array reference)
      const shallowCtx: MorphologyHookContext = {
        ...blocksCtx,
        blocks: blocksCtx.blocks.slice(),
      };
      HAUSSMANN_BAROQUE_MODULE.postProcessBlocks?.(shallowCtx);
      const snap3 = shallowCtx.blocks
        .filter((b) => b.id.startsWith('blk-reg-boundary') || b.id.startsWith('blk-reg-asym'))
        .map((b) => ({
          id: b.id,
          kind: b.kind,
          voidSemantic: b.voidSemantic,
          polygon: b.polygon.map((p) => [p[0], p[1]] as Vec2),
        }));
      expect(snap3).toEqual(snap1);

      // (b) 2-point straight cross-river arterial must never be tagged treeAllee: true by postProcessMacro.
      const riverBand = {
        id: 'wf-reg-river',
        kind: 'river' as const,
        polygon: [
          [560, 0],
          [620, 0],
          [620, 800],
          [560, 800],
          [560, 0],
        ] as Vec2[],
      };
      const crossRiverArterial: StreetSegment = {
        id: 'st-test-2pt-cross-river',
        kind: 'arterial',
        width: 4,
        points: [
          [520, 400],
          [660, 400],
        ],
      };
      const macroCtx: MorphologyHookContext = {
        config,
        subtype: 'default',
        width: 1000,
        height: 800,
        bounds: [0, 0, 1000, 800],
        center: [400, 400],
        cx: 400,
        cy: 400,
        rx: 320,
        ry: 240,
        metersPerUnit: mpu,
        rng: rng.fork('macro'),
        waterFeatures: [riverBand],
        streets: [crossRiverArterial],
        walls: [],
        blocks: [],
        suburbZones: [],
        landmarks: [],
        trees: [],
        districtLabels: [],
        marketStalls: [],
        junctions: [],
        culDeSacs: [],
      };
      HAUSSMANN_BAROQUE_MODULE.postProcessMacro?.(macroCtx);
      const checked = macroCtx.streets.find((s) => s.id === 'st-test-2pt-cross-river');
      expect(checked).toBeDefined();
      expect(checked?.treeAllee).not.toBe(true);
    },
    TEST_TIMEOUT,
  );
});
