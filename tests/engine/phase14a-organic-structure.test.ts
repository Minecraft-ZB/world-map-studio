/**
 * World Map Studio — Phase 14A Organic Urban Structure Verification Suite
 *
 * Verifies the Phase 14A architectural overhauls across all 5 built-in presets + generic fixture:
 *   1. Abutting rowhouse ratio (seam <= 0.6u) + non-zero L-shape / corner compounds.
 *   2. True inner -> outer coverage gradient on organic presets + true imperial_grid siheyuan
 *      4-sided ward courtyard enclosure (NOT sparse center dots).
 *   3. Anti-compass asymmetric walls on non-imperial_grid presets (ellipse-normalized radial
 *      residual CV > threshold + non-concentric inner/outer wall centroid offset).
 *   4. Zero missing gatehouses on wall-crossing arterials & zero half-cut floating inner walls.
 *   5. Anti-CAD star hub check: no arterial junction with >= 5 straight/colinear rays on
 *      crescent-harbor-trade-port / triple-ring-imperial-metropolis.
 *   6. Curved branch canals on river-island-canal-venice (non-straight polylines).
 *   7. Zero protruding round-capped sausage stubs around central palace / east moat bridge.
 *   8. Directional semantics: North/South district labels in matching hemispheres & coastal
 *      promenade street names strictly on the crescent_harbor shoreline quay.
 *
 * 100% generic fictional fixtures — zero private worldbook paths, titles, or names.
 */

import { describe, expect, it } from 'vitest';
import {
  CITY_BLUEPRINT_PRESETS,
  STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY,
  STREET_LAYOUT_EXTENSION_KEY,
  generateSettlementStreetMap,
  resolveStreetLayoutForLayer,
  synthesizeFineUrbanBuildings,
} from '../../src/engine';
import { pointInPolygon, polygonArea, polygonCentroid } from '../../src/engine/geometry';
import type {
  CityBlueprintSpec,
  StreetBuildingFootprint,
  StreetLayoutScene,
  StreetWallRing,
  Vec2,
} from '../../src/schema';

/* -------------------------------------------------------------------------- */
/* Constants & Presets                                                        */
/* -------------------------------------------------------------------------- */

const TEST_TIMEOUT = 180_000;
const ABUT_SEAM_TOL = 0.6;
const GATE_CROSS_TOL = 10.0;
const WALL_SEAM_TOL = 3.5;
const WATERGATE_END_TOL = 10.0;
const EPS = 0.01;
const MAX_REPORTED = 6;

const PRESET_IDS = [
  'triple-ring-imperial-metropolis',
  'eastern-imperial-grid-capital',
  'crescent-harbor-trade-port',
  'river-island-canal-venice',
  'fantasy-three-tier-capital',
] as const;

const NON_IMPERIAL_PRESETS = PRESET_IDS.filter((id) => id !== 'eastern-imperial-grid-capital');

/* -------------------------------------------------------------------------- */
/* Geometry Helpers                                                           */
/* -------------------------------------------------------------------------- */

interface BBox4 {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function openRing(poly: readonly Vec2[]): Vec2[] {
  if (poly.length >= 2) {
    const a = poly[0];
    const b = poly[poly.length - 1];
    if (Math.abs(a[0] - b[0]) < 1e-9 && Math.abs(a[1] - b[1]) < 1e-9) {
      return poly.slice(0, -1) as Vec2[];
    }
  }
  return poly.slice() as Vec2[];
}

function bboxOf(pts: readonly Vec2[]): BBox4 {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of pts) {
    if (p[0] < minX) minX = p[0];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[1] > maxY) maxY = p[1];
  }
  return { minX, minY, maxX, maxY };
}

function bboxGap(a: BBox4, b: BBox4): number {
  const dx = Math.max(0, a.minX - b.maxX, b.minX - a.maxX);
  const dy = Math.max(0, a.minY - b.maxY, b.minY - a.maxY);
  return Math.hypot(dx, dy);
}

function cross(o: Vec2, a: Vec2, b: Vec2): number {
  return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
}

function pointSegClosest(p: Vec2, a: Vec2, b: Vec2): { d: number; q: Vec2 } {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-12) return { d: Math.hypot(p[0] - a[0], p[1] - a[1]), q: a };
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / lenSq));
  const q: Vec2 = [a[0] + dx * t, a[1] + dy * t];
  return { d: Math.hypot(p[0] - q[0], p[1] - q[1]), q };
}

function properCrossing(a: Vec2, b: Vec2, c: Vec2, d: Vec2): Vec2 | null {
  const d1 = cross(a, b, c);
  const d2 = cross(a, b, d);
  const d3 = cross(c, d, a);
  const d4 = cross(c, d, b);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) {
    const t = d3 / (d3 - d4);
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  }
  return null;
}

function segSegClosestDist(a: Vec2, b: Vec2, c: Vec2, d: Vec2): number {
  if (properCrossing(a, b, c, d)) return 0;
  return Math.min(
    pointSegClosest(a, c, d).d,
    pointSegClosest(b, c, d).d,
    pointSegClosest(c, a, b).d,
    pointSegClosest(d, a, b).d,
  );
}

function polyPolyDist(a: readonly Vec2[], b: readonly Vec2[]): number {
  if (a.length < 3 || b.length < 3) return Infinity;
  if (pointInPolygon(a[0], b) || pointInPolygon(b[0], a)) return 0;
  let min = Infinity;
  for (let i = 0; i < a.length; i += 1) {
    const a0 = a[i];
    const a1 = a[(i + 1) % a.length];
    for (let j = 0; j < b.length; j += 1) {
      const e = segSegClosestDist(a0, a1, b[j], b[(j + 1) % b.length]);
      if (e < min) min = e;
      if (min === 0) return 0;
    }
  }
  return min;
}

function polyBoundaryDist(p: Vec2, ring: readonly Vec2[]): number {
  let min = Infinity;
  for (let i = 0; i < ring.length; i += 1) {
    const d = pointSegClosest(p, ring[i], ring[(i + 1) % ring.length]).d;
    if (d < min) min = d;
  }
  return min;
}

function polylineLength(pts: readonly Vec2[]): number {
  let sum = 0;
  for (let i = 1; i < pts.length; i += 1) {
    sum += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  }
  return sum;
}

function maxChordDeviation(pts: readonly Vec2[]): number {
  if (pts.length < 3) return 0;
  const a = pts[0];
  const b = pts[pts.length - 1];
  let maxD = 0;
  for (let i = 1; i < pts.length - 1; i += 1) {
    const d = pointSegClosest(pts[i], a, b).d;
    if (d > maxD) maxD = d;
  }
  return maxD;
}

/**
 * Measures deviation from the best-fit ellipse around a closed ring.
 * A compass-drawn circle or axis-aligned/rotated ellipse scores ~0.000;
 * an undulating asymmetric organic wall scores significantly higher.
 */
function ellipseResidualCv(ring: readonly Vec2[]): { rawCv: number; ellipseCv: number; radius: number } {
  const pts = openRing(ring);
  if (pts.length < 8) return { rawCv: 0, ellipseCv: 0, radius: 0 };
  const c = polygonCentroid(pts);
  // PCA / covariance eigenvectors to handle arbitrarily rotated ellipses
  let cxx = 0;
  let cyy = 0;
  let cxy = 0;
  for (const p of pts) {
    const dx = p[0] - c[0];
    const dy = p[1] - c[1];
    cxx += dx * dx;
    cyy += dy * dy;
    cxy += dx * dy;
  }
  cxx /= pts.length;
  cyy /= pts.length;
  cxy /= pts.length;
  const theta = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
  const ct = Math.cos(-theta);
  const st = Math.sin(-theta);

  let sumR = 0;
  let rxSum = 0;
  let rySum = 0;
  const local: Vec2[] = [];
  const rawRs: number[] = [];
  for (const p of pts) {
    const dx = p[0] - c[0];
    const dy = p[1] - c[1];
    const r = Math.hypot(dx, dy);
    rawRs.push(r);
    sumR += r;
    const lx = dx * ct - dy * st;
    const ly = dx * st + dy * ct;
    local.push([lx, ly]);
    rxSum += lx * lx;
    rySum += ly * ly;
  }
  const meanR = sumR / pts.length;
  const rawStd = Math.sqrt(rawRs.reduce((s, r) => s + (r - meanR) ** 2, 0) / pts.length);
  const rawCv = meanR > 1e-6 ? rawStd / meanR : 0;

  // Estimate ellipse semi-axes via RMS projection: for an ellipse, E[x^2] = a^2/2, E[y^2] = b^2/2
  const aAxis = Math.sqrt((2 * rxSum) / pts.length);
  const bAxis = Math.sqrt((2 * rySum) / pts.length);
  if (aAxis < 1e-6 || bAxis < 1e-6) return { rawCv, ellipseCv: 0, radius: meanR };

  const normRs = local.map(([lx, ly]) => Math.hypot(lx / aAxis, ly / bAxis));
  const meanNorm = normRs.reduce((s, r) => s + r, 0) / normRs.length;
  const normStd = Math.sqrt(normRs.reduce((s, r) => s + (r - meanNorm) ** 2, 0) / normRs.length);
  return { rawCv, ellipseCv: meanNorm > 1e-6 ? normStd / meanNorm : 0, radius: meanR };
}

function orientedDims(poly: readonly Vec2[], ridgeAngle?: number): { major: number; minor: number } {
  let angle = ridgeAngle;
  if (typeof angle !== 'number' || !Number.isFinite(angle)) {
    let bestLen = -1;
    angle = 0;
    for (let i = 0; i < poly.length; i += 1) {
      const p = poly[i];
      const q = poly[(i + 1) % poly.length];
      const len = Math.hypot(q[0] - p[0], q[1] - p[1]);
      if (len > bestLen) {
        bestLen = len;
        angle = Math.atan2(q[1] - p[1], q[0] - p[0]);
      }
    }
  }
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  for (const p of poly) {
    const u = p[0] * c + p[1] * s;
    const v = -p[0] * s + p[1] * c;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  const du = Math.max(0, maxU - minU);
  const dv = Math.max(0, maxV - minV);
  return { major: Math.max(du, dv), minor: Math.min(du, dv) };
}

function localWallTangent(outer: readonly Vec2[], pos: Vec2): Vec2 | null {
  if (outer.length < 3) return null;
  let bestIdx = -1;
  let bestD = Infinity;
  let bestQ: Vec2 = outer[0];
  for (let i = 0; i < outer.length; i += 1) {
    const a = outer[i];
    const b = outer[(i + 1) % outer.length];
    if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 1e-6) continue;
    const c = pointSegClosest(pos, a, b);
    if (c.d < bestD) {
      bestD = c.d;
      bestIdx = i;
      bestQ = c.q;
    }
  }
  if (bestIdx < 0) return null;
  const a = outer[bestIdx];
  const b = outer[(bestIdx + 1) % outer.length];
  let dx = b[0] - a[0];
  let dy = b[1] - a[1];
  if (Math.hypot(bestQ[0] - a[0], bestQ[1] - a[1]) < 1.5) {
    const prev = outer[(bestIdx - 1 + outer.length) % outer.length];
    if (Math.hypot(b[0] - prev[0], b[1] - prev[1]) > 1e-6) {
      dx = b[0] - prev[0];
      dy = b[1] - prev[1];
    }
  } else if (Math.hypot(bestQ[0] - b[0], bestQ[1] - b[1]) < 1.5) {
    const next = outer[(bestIdx + 2) % outer.length];
    if (Math.hypot(next[0] - a[0], next[1] - a[1]) > 1e-6) {
      dx = next[0] - a[0];
      dy = next[1] - a[1];
    }
  }
  const len = Math.hypot(dx, dy);
  return len > 1e-6 ? [dx / len, dy / len] : null;
}

function fmtPt(p: Vec2): string {
  return `(${p[0].toFixed(1)},${p[1].toFixed(1)})`;
}

function report(label: string, failures: string[]): void {
  expect(
    failures.length,
    `${label}: ${failures.length} violation(s). First ${Math.min(MAX_REPORTED, failures.length)}:\n  ${failures
      .slice(0, MAX_REPORTED)
      .join('\n  ')}`,
  ).toBe(0);
}

/* -------------------------------------------------------------------------- */
/* Scene Loading & Caching                                                    */
/* -------------------------------------------------------------------------- */

interface BuiltCase {
  presetId: string;
  layout: StreetLayoutScene;
  allLayers: StreetLayoutScene[];
  walls: StreetWallRing[];
  buildings: StreetBuildingFootprint[];
}

const presetCache = new Map<string, BuiltCase>();

function getPreset(presetId: string): BuiltCase {
  const cached = presetCache.get(presetId);
  if (cached) return cached;
  const preset = CITY_BLUEPRINT_PRESETS.find((p) => p.id === presetId);
  if (!preset) throw new Error(`Missing preset: ${presetId}`);
  const doc = generateSettlementStreetMap({
    seed: `phase14a-${preset.id}`,
    title: preset.blueprint.title ?? preset.name,
    settlementKind: preset.blueprint.settlementKind ?? 'capital',
    scaleKind: 'settlement',
    childBounds: { width: 1600, height: 1000 },
    cityBlueprint: preset.blueprint,
  });
  const layout = doc.extensions[STREET_LAYOUT_EXTENSION_KEY] as unknown as StreetLayoutScene;
  const byLayer = doc.extensions[STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY] as unknown as
    | Record<string, unknown>
    | undefined;
  const allLayers: StreetLayoutScene[] = [layout];
  if (byLayer) {
    for (const layerId of Object.keys(byLayer)) {
      const lay = resolveStreetLayoutForLayer(doc, layerId);
      if (lay && lay !== layout && !allLayers.includes(lay)) allLayers.push(lay);
    }
  }
  const walls = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  const synth = synthesizeFineUrbanBuildings(layout, layout.fineBuildingSeed);
  const byId = new Map<string, StreetBuildingFootprint>();
  for (const b of synth.buildings) if (!byId.has(b.id)) byId.set(b.id, b);
  for (const blk of layout.blocks) {
    for (const b of blk.buildings) if (!byId.has(b.id)) byId.set(b.id, b);
  }
  const buildings = Array.from(byId.values()).filter((b) => openRing(b.polygon).length >= 3);
  const built: BuiltCase = { presetId, layout, allLayers, walls, buildings };
  presetCache.set(presetId, built);
  return built;
}

function getOrdinaryBlockMembers(built: BuiltCase): Array<{
  id: string;
  poly: Vec2[];
  area: number;
  centroid: Vec2;
  courtyard?: Vec2[];
  members: Array<{ b: StreetBuildingFootprint; poly: Vec2[]; box: BBox4 }>;
}> {
  const ordinary = built.layout.blocks.filter(
    (b) => b.kind !== 'farm' && b.kind !== 'plaza' && b.kind !== 'park' && b.kind !== 'dock',
  );
  const entries = ordinary.map((blk) => {
    const poly = openRing(blk.polygon);
    return {
      id: blk.id,
      poly,
      box: bboxOf(poly),
      area: Math.abs(polygonArea(poly)),
      centroid: poly.length >= 3 ? polygonCentroid(poly) : ([0, 0] as Vec2),
      courtyard: blk.courtyard,
      members: [] as Array<{ b: StreetBuildingFootprint; poly: Vec2[]; box: BBox4 }>,
    };
  });
  for (const b of built.buildings) {
    const poly = openRing(b.polygon);
    const c = polygonCentroid(poly);
    for (const e of entries) {
      if (c[0] < e.box.minX || c[0] > e.box.maxX || c[1] < e.box.minY || c[1] > e.box.maxY) continue;
      if (pointInPolygon(c, e.poly)) {
        e.members.push({ b, poly, box: bboxOf(poly) });
        break;
      }
    }
  }
  return entries.map(({ box: _box, ...rest }) => rest);
}

function makeGenericDirectionalBlueprint(): CityBlueprintSpec {
  return {
    title: '星澜港都',
    settlementKind: 'capital',
    stackMode: 'single',
    morphology: 'organic_medieval',
    wallRings: 2,
    waterFeatureMode: 'through_river',
    cityScale: 'megacity',
    prosperity: 'metropolis',
    districts: [
      '中枢宫城',
      '北门卫戍区',
      '北岸学院坊',
      '东桥工坊区',
      '西林典政坊',
      '南关商贸区',
      '南岸市集坊',
      '南门驿馆区',
    ],
    tiers: [
      {
        id: 'tier_1f',
        zIndex: 0,
        label: '地面城区',
        shortCode: '1F',
        role: 'outer',
        radiusRatio: 1,
      },
    ],
    landmarks: [
      { id: 'lm_dir_palace', name: '星澜王宫', category: 'palace', tierId: 'tier_1f', size: 'monumental', ringHint: 'palace' },
      { id: 'lm_dir_academy', name: '晨光书院', category: 'academy', tierId: 'tier_1f', size: 'large', ringHint: 'inner' },
      { id: 'lm_dir_market', name: '南关大集', category: 'market', tierId: 'tier_1f', size: 'large', ringHint: 'outer' },
    ],
    namedStreets: [
      { id: 'st_dir_axis', name: '御前大道', tierId: 'tier_1f', kind: 'arterial', style: 'grand_avenue' },
    ],
    rawPrompt: '南北对称分明的双重城墙水都',
  };
}

/* -------------------------------------------------------------------------- */
/* Test Suites                                                                */
/* -------------------------------------------------------------------------- */

describe('Phase 14A — Overhaul 1: Abutting rowhouses, L-shapes, density gradient & siheyuan', () => {
  for (const presetId of PRESET_IDS) {
    it(
      `${presetId}: abutting rowhouse ratio (seam <= 0.6u) + non-zero L-shape/corner compounds`,
      () => {
        const built = getPreset(presetId);
        const blocks = getOrdinaryBlockMembers(built);
        const outerWall = built.walls[0] ? openRing(built.walls[0].outerRing) : [];

        let urbanTotal = 0;
        let abuttingCount = 0;
        let lShapeCount = 0;

        for (const blk of blocks) {
          if (outerWall.length >= 3 && !pointInPolygon(blk.centroid, outerWall)) continue;
          const m = blk.members;
          const hasNeighbor = new Array<boolean>(m.length).fill(false);
          for (let i = 0; i < m.length; i += 1) {
            if (m[i].poly.length >= 6) lShapeCount += 1;
            for (let j = i + 1; j < m.length; j += 1) {
              if (bboxGap(m[i].box, m[j].box) > ABUT_SEAM_TOL + EPS) continue;
              const d = polyPolyDist(m[i].poly, m[j].poly);
              if (d <= ABUT_SEAM_TOL + EPS) {
                hasNeighbor[i] = true;
                hasNeighbor[j] = true;
              }
            }
          }
          urbanTotal += m.length;
          abuttingCount += hasNeighbor.filter(Boolean).length;
        }

        expect(urbanTotal, `${presetId} urban building count`).toBeGreaterThan(200);
        const abutRatio = abuttingCount / urbanTotal;
        expect(
          abutRatio,
          `${presetId} abutting rowhouse ratio ${(abutRatio * 100).toFixed(1)}% (${abuttingCount}/${urbanTotal}) must be >= 40% (not scattered beans)`,
        ).toBeGreaterThanOrEqual(0.4);
        expect(
          lShapeCount,
          `${presetId} L-shape / multi-wing corner compound count (${lShapeCount}) must be >= 10`,
        ).toBeGreaterThanOrEqual(10);
      },
      TEST_TIMEOUT,
    );
  }

  for (const presetId of NON_IMPERIAL_PRESETS) {
    it(
      `${presetId}: true inner -> outer block coverage gradient`,
      () => {
        const built = getPreset(presetId);
        const blocks = getOrdinaryBlockMembers(built);
        const outerWall = built.walls[0] ? openRing(built.walls[0].outerRing) : [];
        const innerWall = built.walls.length >= 2 ? openRing(built.walls[1].outerRing) : [];
        const center = built.layout.coreCenter ?? (outerWall.length >= 3 ? polygonCentroid(outerWall) : [800, 500] as Vec2);
        const maxR = outerWall.length >= 3
          ? Math.max(...outerWall.map((p) => Math.hypot(p[0] - center[0], p[1] - center[1])))
          : 400;

        const innerCovs: number[] = [];
        const outerCovs: number[] = [];
        for (const blk of blocks) {
          if (blk.area < 40 || blk.poly.length < 3) continue;
          if (outerWall.length >= 3 && !pointInPolygon(blk.centroid, outerWall)) continue;
          const bArea = blk.members.reduce((s, m) => s + Math.abs(polygonArea(m.poly)), 0);
          const cov = Math.min(1, bArea / blk.area);
          if (innerWall.length >= 3) {
            if (pointInPolygon(blk.centroid, innerWall)) innerCovs.push(cov);
            else outerCovs.push(cov);
          } else {
            const r = Math.hypot(blk.centroid[0] - center[0], blk.centroid[1] - center[1]) / Math.max(1, maxR);
            if (r <= 0.45) innerCovs.push(cov);
            else if (r >= 0.6) outerCovs.push(cov);
          }
        }

        expect(innerCovs.length, `${presetId} inner blocks`).toBeGreaterThanOrEqual(5);
        expect(outerCovs.length, `${presetId} outer blocks`).toBeGreaterThanOrEqual(5);
        const innerAvg = innerCovs.reduce((s, x) => s + x, 0) / innerCovs.length;
        const outerAvg = outerCovs.reduce((s, x) => s + x, 0) / outerCovs.length;
        expect(
          innerAvg - outerAvg,
          `${presetId} inner ${(innerAvg * 100).toFixed(1)}% vs outer ${(outerAvg * 100).toFixed(1)}% gradient must be >= 4%`,
        ).toBeGreaterThanOrEqual(0.04);
      },
      TEST_TIMEOUT,
    );
  }

  it(
    'eastern-imperial-grid-capital: wards form true enclosed siheyuan courtyards (perimeter wings, not center dots)',
    () => {
      const built = getPreset('eastern-imperial-grid-capital');
      const blocks = getOrdinaryBlockMembers(built);
      const outerWall = openRing(built.walls[0].outerRing);

      let wardsChecked = 0;
      let courtyardWards = 0;
      let perimeterEnclosedWards = 0;

      for (const blk of blocks) {
        if (blk.area < 250 || !pointInPolygon(blk.centroid, outerWall)) continue;
        if (blk.members.length < 3) continue;
        wardsChecked += 1;
        if (Array.isArray(blk.courtyard) && blk.courtyard.length >= 3) courtyardWards += 1;

        const b = bboxOf(blk.poly);
        const cx = (b.minX + b.maxX) * 0.5;
        const cy = (b.minY + b.maxY) * 0.5;
        const hw = Math.max(1, (b.maxX - b.minX) * 0.5);
        const hh = Math.max(1, (b.maxY - b.minY) * 0.5);
        let n = false;
        let s = false;
        let e = false;
        let w = false;
        for (const m of blk.members) {
          const mc = polygonCentroid(m.poly);
          const nx = (mc[0] - cx) / hw;
          const ny = (mc[1] - cy) / hh;
          if (ny < -0.3) n = true;
          if (ny > 0.3) s = true;
          if (nx < -0.3) w = true;
          if (nx > 0.3) e = true;
        }
        const sides = Number(n) + Number(s) + Number(e) + Number(w);
        if (sides >= 3) perimeterEnclosedWards += 1;
      }

      expect(wardsChecked, 'checked imperial_grid wards').toBeGreaterThanOrEqual(15);
      // Wave 6 eliminates legacy hollow 口口 wards (multi-進 inner halls) while retaining genuine courtyards
      expect(
        courtyardWards / wardsChecked,
        `siheyuan courtyard ratio ${courtyardWards}/${wardsChecked} must be >= 8%`,
      ).toBeGreaterThanOrEqual(0.08);
      expect(
        perimeterEnclosedWards / wardsChecked,
        `perimeter-wing enclosure ratio (3–4 sides) ${perimeterEnclosedWards}/${wardsChecked} must be >= 65%`,
      ).toBeGreaterThanOrEqual(0.65);
    },
    TEST_TIMEOUT,
  );
});

describe('Phase 14A — Overhaul 2: Asymmetric walls, gates, anti-star hubs, curved canals, plazas & semantics', () => {
  for (const presetId of NON_IMPERIAL_PRESETS) {
    it(
      `${presetId}: anti-compass asymmetric outer wall & non-concentric inner wall centroid`,
      () => {
        const built = getPreset(presetId);
        expect(built.walls.length).toBeGreaterThan(0);

        const outerMetrics = ellipseResidualCv(built.walls[0].outerRing);
        expect(
          outerMetrics.ellipseCv,
          `${presetId} outer wall ellipse-normalized residual CV ${outerMetrics.ellipseCv.toFixed(4)} (raw=${outerMetrics.rawCv.toFixed(4)}) must be > 0.025 (not a compass ellipse)`,
        ).toBeGreaterThan(0.025);

        if (built.walls.length >= 2) {
          const cOuter = polygonCentroid(openRing(built.walls[0].outerRing));
          const cInner = polygonCentroid(openRing(built.walls[1].outerRing));
          const offset = Math.hypot(cInner[0] - cOuter[0], cInner[1] - cOuter[1]);
          const minOffset = Math.max(8, outerMetrics.radius * 0.025);
          expect(
            offset,
            `${presetId} inner vs outer wall centroid offset ${offset.toFixed(2)}u must be >= ${minOffset.toFixed(2)}u (non-concentric)`,
          ).toBeGreaterThanOrEqual(minOffset);
        }
      },
      TEST_TIMEOUT,
    );
  }

  for (const presetId of NON_IMPERIAL_PRESETS) {
    it(
      `${presetId}: replaces circular st-core-ring-plaza with non-circular forecourt plazas & zero ultra-thin sliver buildings`,
      () => {
        const built = getPreset(presetId);
        // Phase 15 intentionally bans circular lollipop `st-core-ring-plaza` in favor of open stone forecourt plazas
        const hasCircularRingPlaza = built.layout.streets.some((st) => st.id === 'st-core-ring-plaza');
        expect(
          hasCircularRingPlaza,
          `${presetId} must NOT emit circular lollipop roundabout st-core-ring-plaza`,
        ).toBe(false);
        expect(
          built.layout.blocks.some((b) => b.kind === 'plaza'),
          `${presetId} must emit open stone forecourt plaza block(s)`,
        ).toBe(true);

        const mpu = built.layout.metersPerUnit ?? 1;
        const slivers: string[] = [];
        for (const b of built.buildings) {
          const poly = openRing(b.polygon);
          if (poly.length < 3 || poly.length >= 6) continue; // skip L-shaped corner compounds
          const { major, minor } = orientedDims(poly, b.ridgeAngle);
          const ratio = major / Math.max(0.01, minor);
          if (ratio > 4.5 || minor * mpu < 4.0) {
            slivers.push(
              `${b.id} @${fmtPt(polygonCentroid(poly))} ratio=${ratio.toFixed(2)} depth=${(minor * mpu).toFixed(1)}m`,
            );
          }
        }
        report(`${presetId} ultra-thin sliver buildings`, slivers);
      },
      TEST_TIMEOUT,
    );
  }

  for (const presetId of PRESET_IDS) {
    it(
      `${presetId}: 100% arterial wall crossings have outward-normal gatehouses & 0 mid-air floating wall endpoints`,
      () => {
        const built = getPreset(presetId);
        const failures: string[] = [];

        for (const lay of built.allLayers) {
          const walls = lay.walls && lay.walls.length > 0 ? lay.walls : lay.wall ? [lay.wall] : [];
          const arterials = lay.streets.filter((st) => st.kind === 'arterial' && !st.elevated);
          const waterRings = lay.waterFeatures
            .map((wf) => openRing(wf.polygon))
            .filter((ring) => ring.length >= 3);

          // 1. Every proper crossing of an arterial street with ANY wall ring (outer/middle/inner/palace)
          //    must have an outward-normal wall.gates entry within GATE_CROSS_TOL
          walls.forEach((wall, wIdx) => {
            const outer = openRing(wall.outerRing);
            const wCenter = outer.length >= 3 ? polygonCentroid(outer) : ([800, 500] as Vec2);
            const polylines = wall.segments && wall.segments.length > 0 ? wall.segments : [outer];
            const closed = !(wall.segments && wall.segments.length > 0);
            const gates = wall.gates ?? [];

            for (const line of polylines) {
              const segCount = closed ? line.length : line.length - 1;
              for (let i = 0; i < segCount; i += 1) {
                const a = line[i];
                const b = line[(i + 1) % line.length];
                for (const st of arterials) {
                  for (let k = 1; k < st.points.length; k += 1) {
                    const hit = properCrossing(a, b, st.points[k - 1], st.points[k]);
                    if (!hit) continue;
                    const gate = gates.find((g) => Math.hypot(g.position[0] - hit[0], g.position[1] - hit[1]) <= GATE_CROSS_TOL);
                    if (!gate) {
                      failures.push(
                        `missing gatehouse: arterial ${st.id} crosses wall#${wIdx} (${wall.ringRole ?? 'outer'}) at ${fmtPt(hit)} (> ${GATE_CROSS_TOL}u from any wall.gate)`,
                      );
                      continue;
                    }
                    const nx = Math.cos(gate.angle);
                    const ny = Math.sin(gate.angle);
                    const tan = localWallTangent(outer, gate.position);
                    if (tan && Math.abs(nx * tan[0] + ny * tan[1]) > 0.45) {
                      failures.push(
                        `misaligned gatehouse: wall#${wIdx} gate ${gate.id} @${fmtPt(gate.position)} aligns with wall tangent`,
                      );
                    }
                    const radialDot = nx * (gate.position[0] - wCenter[0]) + ny * (gate.position[1] - wCenter[1]);
                    const pOut: Vec2 = [gate.position[0] + nx * 6, gate.position[1] + ny * 6];
                    const pIn: Vec2 = [gate.position[0] - nx * 6, gate.position[1] - ny * 6];
                    const outClear = outer.length >= 3 && !pointInPolygon(pOut, outer) && pointInPolygon(pIn, outer);
                    if (!outClear && radialDot <= 0) {
                      failures.push(
                        `inward gatehouse: wall#${wIdx} gate ${gate.id} @${fmtPt(gate.position)} points inward`,
                      );
                    }
                  }
                }
              }
            }

            // 2. Every open wall polyline endpoint must EITHER join another segment endpoint of the same wall
            //    (closed seam) OR sit at a watergate tower adjacent to an actual water bank/shoreline (never mid-air!)
            if (wall.segments && wall.segments.length > 0) {
              const endpoints: Array<{ segIdx: number; pt: Vec2 }> = [];
              wall.segments.forEach((seg, segIdx) => {
                if (seg.length < 2) return;
                endpoints.push({ segIdx, pt: seg[0] });
                endpoints.push({ segIdx, pt: seg[seg.length - 1] });
              });
              const wTowers: Vec2[] = wall.watergateTowers ?? [];
              for (let i = 0; i < endpoints.length; i += 1) {
                const ep = endpoints[i];
                const joinsOtherSeg = endpoints.some(
                  (other, j) => i !== j && Math.hypot(ep.pt[0] - other.pt[0], ep.pt[1] - other.pt[1]) <= WALL_SEAM_TOL,
                );
                if (joinsOtherSeg) continue;
                const atTower = wTowers.some((t) => Math.hypot(ep.pt[0] - t[0], ep.pt[1] - t[1]) <= WATERGATE_END_TOL);
                const minWaterDist = waterRings.length > 0
                  ? Math.min(...waterRings.map((ring) => polyBoundaryDist(ep.pt, ring)))
                  : Infinity;
                if (!atTower || minWaterDist > 28.0) {
                  failures.push(
                    `mid-air truncated wall endpoint: wall#${wIdx} (${wall.ringRole ?? 'outer'}) seg#${ep.segIdx} @${fmtPt(ep.pt)} atTower=${atTower} waterDist=${minWaterDist.toFixed(1)}u`,
                  );
                }
              }
            }
          });
        }
        report(`${presetId} gatehouses & wall endpoints`, failures);
      },
      TEST_TIMEOUT,
    );
  }

  for (const presetId of ['crescent-harbor-trade-port', 'triple-ring-imperial-metropolis'] as const) {
    it(
      `${presetId}: TRUE visual anti-CAD star hub check (no r=28u cluster receiving >= 5 arterial rays)`,
      () => {
        const built = getPreset(presetId);
        const arterials = built.layout.streets.filter(
          (st) => st.kind === 'arterial' && !st.elevated && st.points.length >= 2,
        );

        // Candidate hub centers: all arterial endpoints & junctions clustered within r=28u
        const HUB_R = 28;
        const EXIT_R = 42;
        const nodes: Vec2[] = [];
        for (const st of arterials) {
          nodes.push(st.points[0], st.points[st.points.length - 1]);
          for (let i = 1; i < st.points.length - 1; i += 1) nodes.push(st.points[i]);
        }

        const clusters: Array<{ x: number; y: number; n: number }> = [];
        for (const p of nodes) {
          const hit = clusters.find((c) => Math.hypot(c.x - p[0], c.y - p[1]) <= HUB_R * 0.65);
          if (hit) {
            hit.x = (hit.x * hit.n + p[0]) / (hit.n + 1);
            hit.y = (hit.y * hit.n + p[1]) / (hit.n + 1);
            hit.n += 1;
          } else {
            clusters.push({ x: p[0], y: p[1], n: 1 });
          }
        }

        const failures: string[] = [];
        for (const c of clusters) {
          // Only inspect true hubs where at least 3 distinct arterial segments enter the r=28u disc
          const hubCenter: Vec2 = [c.x, c.y];
          const rayAngles: number[] = [];
          for (const st of arterials) {
            if (st.id === 'st-core-ring-plaza') continue;
            // Sample exit angles where this arterial leaves the r=28u disc toward EXIT_R
            let inside = Math.hypot(st.points[0][0] - c.x, st.points[0][1] - c.y) <= HUB_R;
            for (let i = 1; i < st.points.length; i += 1) {
              const a = st.points[i - 1];
              const b = st.points[i];
              const da = Math.hypot(a[0] - c.x, a[1] - c.y);
              const db = Math.hypot(b[0] - c.x, b[1] - c.y);
              if ((da <= HUB_R || db <= HUB_R) && Math.max(da, db) > HUB_R) {
                const outPt = db > da ? b : a;
                const dOut = Math.hypot(outPt[0] - c.x, outPt[1] - c.y);
                if (dOut >= HUB_R + 4) {
                  // Verify street actually reaches meaningful distance outside the disc
                  const farPt = st.points.find((pt) => Math.hypot(pt[0] - c.x, pt[1] - c.y) >= EXIT_R);
                  if (farPt || dOut >= EXIT_R) {
                    rayAngles.push(Math.atan2(outPt[1] - hubCenter[1], outPt[0] - hubCenter[0]));
                  }
                }
              }
              inside = inside || db <= HUB_R;
            }
          }

          // Collapse angles within 20 deg into distinct visual incoming rays
          const sorted = [...rayAngles].sort((a, b) => a - b);
          const distinct: number[] = [];
          for (const a of sorted) {
            const clash = distinct.some((d) => {
              const diff = Math.abs(a - d);
              return Math.min(diff, Math.PI * 2 - diff) < (20 * Math.PI) / 180;
            });
            if (!clash) distinct.push(a);
          }
          if (distinct.length >= 5) {
            failures.push(
              `visual CAD star hub @(${c.x.toFixed(1)},${c.y.toFixed(1)}) r=${HUB_R}u receives ${distinct.length} distinct arterial rays`,
            );
          }
        }
        report(`${presetId} anti-CAD star hubs (r=${HUB_R}u)`, failures);
      },
      TEST_TIMEOUT,
    );
  }

  it(
    'river-island-canal-venice: branch canals curve organically (non-straight polylines)',
    () => {
      const built = getPreset('river-island-canal-venice');
      const canals = built.layout.waterFeatures.filter((wf) => wf.kind === 'canal');
      expect(canals.length, 'venice preset must emit canal water features').toBeGreaterThanOrEqual(1);

      let curvedCount = 0;
      for (const canal of canals) {
        const line = canal.centerline && canal.centerline.length >= 3 ? canal.centerline : openRing(canal.polygon);
        if (line.length < 3) continue;
        const dev = maxChordDeviation(line);
        const len = polylineLength(line);
        const chord = Math.hypot(line[line.length - 1][0] - line[0][0], line[line.length - 1][1] - line[0][1]);
        const sinuosity = chord > 1e-3 ? len / chord : 1;
        if (dev >= 6.0 || sinuosity >= 1.02) curvedCount += 1;
      }

      expect(
        curvedCount,
        `expected curved branch canals on river-island-canal-venice, got ${curvedCount}/${canals.length}`,
      ).toBeGreaterThanOrEqual(1);
    },
    TEST_TIMEOUT,
  );

  it(
    'eastern-imperial-grid-capital: zero protruding stub outside east moat bridge',
    () => {
      const built = getPreset('eastern-imperial-grid-capital');
      const outerMoat = built.walls[0]?.moatOuterRing ? openRing(built.walls[0].moatOuterRing) : openRing(built.walls[0].outerRing);
      const moatBox = bboxOf(outerMoat);
      const failures: string[] = [];

      // Collect all ground road endpoints protruding just past the east moat edge
      const ground = built.layout.streets.filter((st) => !st.elevated && st.kind === 'arterial' && st.points.length >= 2);
      for (const st of ground) {
        for (const endIdx of [0, st.points.length - 1]) {
          const ep = st.points[endIdx];
          if (ep[0] > moatBox.maxX && ep[0] <= moatBox.maxX + 60 && ep[1] >= moatBox.minY && ep[1] <= moatBox.maxY) {
            // Check whether this endpoint is actually connected to another street (not a protruding sausage cap!)
            const connected = built.layout.streets.some((other) => {
              if (other.id === st.id) return false;
              for (let k = 1; k < other.points.length; k += 1) {
                if (pointSegClosest(ep, other.points[k - 1], other.points[k]).d <= 6.0) return true;
              }
              return false;
            });
            const extLen = ep[0] - moatBox.maxX;
            if (!connected && extLen > 8.0) {
              failures.push(
                `protruding east moat stub on arterial ${st.id} ending @${fmtPt(ep)} (${extLen.toFixed(1)}u past east moat with no continuation)`,
              );
            }
          }
        }
      }
      report('imperial_grid east moat protruding stubs', failures);
    },
    TEST_TIMEOUT,
  );

  it(
    'triple-ring-imperial-metropolis: zero floating dead-end arterial stubs pointing into central palace',
    () => {
      const built = getPreset('triple-ring-imperial-metropolis');
      const palace = built.layout.landmarks?.find((lm) => lm.category === 'palace');
      expect(palace, 'triple-ring palace landmark must exist').toBeDefined();
      const pc = palace!.position;
      const palaceRing = built.walls.find((w) => w.ringRole === 'palace') ?? built.walls[built.walls.length - 1];
      const palPoly = openRing(palaceRing.outerRing);
      const failures: string[] = [];

      const arterials = built.layout.streets.filter((st) => st.kind === 'arterial' && !st.elevated && st.points.length >= 2);
      for (const st of arterials) {
        for (const endIdx of [0, st.points.length - 1]) {
          const ep = st.points[endIdx];
          if (!pointInPolygon(ep, palPoly)) continue;
          const distToPalace = Math.hypot(ep[0] - pc[0], ep[1] - pc[1]);
          if (distToPalace > 120) continue;
          // Must connect to a ring road / plaza / another street rather than stopping dead inside palace grounds
          const connected = built.layout.streets.some((other) => {
            if (other.id === st.id) return false;
            for (let k = 1; k < other.points.length; k += 1) {
              if (pointSegClosest(ep, other.points[k - 1], other.points[k]).d <= Math.max(8, other.width)) return true;
            }
            return false;
          });
          const touchesPalaceFootprint = polyBoundaryDist(ep, openRing(palace!.footprint)) <= 12;
          if (!connected && !touchesPalaceFootprint) {
            failures.push(
              `floating dead-end arterial ${st.id} stops inside palace @${fmtPt(ep)} (${distToPalace.toFixed(1)}u from palace center)`,
            );
          }
        }
      }
      report('triple-ring central palace dead-end stubs', failures);
    },
    TEST_TIMEOUT,
  );

  it(
    'directional semantics: 东*/西*/北*/南* on district labels, landmarks & named streets (all 5 presets + generic)',
    () => {
      const bp = makeGenericDirectionalBlueprint();
      const doc = generateSettlementStreetMap({
        seed: 'phase14a-directional-semantics',
        title: bp.title ?? '星澜港都',
        settlementKind: 'capital',
        scaleKind: 'settlement',
        childBounds: { width: 1600, height: 1000 },
        cityBlueprint: bp,
      });
      const genericLayout = doc.extensions[STREET_LAYOUT_EXTENSION_KEY] as unknown as StreetLayoutScene;

      const cases: Array<{ name: string; layout: StreetLayoutScene }> = [
        { name: 'generic-directional', layout: genericLayout },
        ...PRESET_IDS.map((id) => ({ name: id, layout: getPreset(id).layout })),
      ];

      const NORTH_RE = /^北(?:门|关|郊|岸|城|坊|市|区|营|街|桥|苑|角)/;
      const SOUTH_RE = /^南(?:门|关|郊|岸|城|坊|市|区|营|街|桥|苑|角)/;
      const EAST_RE = /^东(?:门|关|郊|岸|城|坊|市|区|营|街|桥|苑|角)/;
      const WEST_RE = /^西(?:门|关|郊|岸|城|坊|市|区|营|街|桥|苑|角)/;
      const MARGIN = 40;
      const failures: string[] = [];

      const checkPos = (scope: string, kind: string, label: string, p: Vec2, cx: number, cy: number) => {
        if (NORTH_RE.test(label) && p[1] > cy + MARGIN) {
          failures.push(`[${scope}] north ${kind} "${label}" @${fmtPt(p)} sits south of cy=${cy.toFixed(1)} (+${MARGIN})`);
        }
        if (SOUTH_RE.test(label) && p[1] < cy - MARGIN) {
          failures.push(`[${scope}] south ${kind} "${label}" @${fmtPt(p)} sits north of cy=${cy.toFixed(1)} (-${MARGIN})`);
        }
        if (EAST_RE.test(label) && p[0] < cx - MARGIN) {
          failures.push(`[${scope}] east ${kind} "${label}" @${fmtPt(p)} sits west of cx=${cx.toFixed(1)} (-${MARGIN})`);
        }
        if (WEST_RE.test(label) && p[0] > cx + MARGIN) {
          failures.push(`[${scope}] west ${kind} "${label}" @${fmtPt(p)} sits east of cx=${cx.toFixed(1)} (+${MARGIN})`);
        }
      };

      for (const c of cases) {
        const walls = c.layout.walls && c.layout.walls.length > 0 ? c.layout.walls : c.layout.wall ? [c.layout.wall] : [];
        const center = walls[0] ? polygonCentroid(openRing(walls[0].outerRing)) : ([800, 500] as Vec2);
        const cx = center[0];
        const cy = center[1];
        for (const dl of c.layout.districtLabels ?? []) {
          checkPos(c.name, 'district', dl.name, dl.position, cx, cy);
        }
        for (const lm of c.layout.landmarks ?? []) {
          checkPos(c.name, 'landmark', lm.name, lm.position, cx, cy);
        }
        for (const st of c.layout.streets) {
          if (!st.name || st.points.length < 2) continue;
          const mid = st.points[Math.floor(st.points.length / 2)];
          checkPos(c.name, 'street', st.name, mid, cx, cy);
        }
      }
      report('directional labels, landmarks & streets', failures);
    },
    TEST_TIMEOUT,
  );

  it(
    'every elevated / monumental_bridge / viaduct street genuinely crosses water (0 dry-land bridge decks)',
    () => {
      const failures: string[] = [];
      for (const presetId of PRESET_IDS) {
        const built = getPreset(presetId);
        for (const lay of built.allLayers) {
          const waterRings = lay.waterFeatures
            .map((wf) => openRing(wf.polygon))
            .filter((ring) => ring.length >= 3);
          for (const st of lay.streets) {
            const isElev = Boolean(st.elevated) || st.style === 'monumental_bridge' || st.style === 'viaduct';
            if (!isElev || st.points.length < 2) continue;
            let waterSamples = 0;
            for (let i = 1; i < st.points.length; i += 1) {
              const a = st.points[i - 1];
              const b = st.points[i];
              const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
              const steps = Math.max(2, Math.ceil(len / 2.0));
              for (let s = 0; s <= steps; s += 1) {
                const t = s / steps;
                const pt: Vec2 = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
                if (waterRings.some((ring) => pointInPolygon(pt, ring))) waterSamples += 1;
              }
            }
            if (waterSamples < 2) {
              failures.push(
                `[${presetId}] elevated street ${st.id} ("${st.name ?? ''}", style=${st.style ?? 'normal'}) runs over dry land without crossing water (waterSamples=${waterSamples})`,
              );
            }
          }
        }
      }
      report('elevated streets must cross water', failures);
    },
    TEST_TIMEOUT,
  );

  it(
    'crescent-harbor-trade-port: coastal promenade street names sit on the actual shoreline quay',
    () => {
      const built = getPreset('crescent-harbor-trade-port');
      const harbor = built.layout.waterFeatures.find((wf) => wf.kind === 'harbor');
      expect(harbor, 'crescent harbor water feature must exist').toBeDefined();
      const harborPoly = openRing(harbor!.polygon);
      const COASTAL_RE = /滨海|海滨|港湾|海港|海堤|沿海/;
      const TAVERN_ALLEY_RE = /酒馆|暗巷|酒肆/;
      const failures: string[] = [];

      const coastalStreets = built.layout.streets.filter((st) => st.name && COASTAL_RE.test(st.name));
      for (const st of coastalStreets) {
        const ds = st.points.map((p) => polyBoundaryDist(p, harborPoly));
        const minDist = Math.min(...ds);
        const avgDist = ds.reduce((s, x) => s + x, 0) / ds.length;
        if (minDist > 35 || avgDist > 90) {
          failures.push(
            `coastal street "${st.name}" (${st.id}) too far from harbor quay (min=${minDist.toFixed(1)}u, avg=${avgDist.toFixed(1)}u)`,
          );
        }
      }

      // Ensure shoreline-hugging quay road is not mislabeled as a tavern alley
      for (const st of built.layout.streets) {
        if (!st.name || !TAVERN_ALLEY_RE.test(st.name) || st.points.length < 2) continue;
        const ds = st.points.map((p) => polyBoundaryDist(p, harborPoly));
        const avgDist = ds.reduce((s, x) => s + x, 0) / ds.length;
        if (avgDist < 22) {
          failures.push(
            `harbor shoreline quay (${st.id}) mislabeled as tavern/alley "${st.name}" (avgDist=${avgDist.toFixed(1)}u)`,
          );
        }
      }
      report('crescent harbor coastal promenade semantics', failures);
    },
    TEST_TIMEOUT,
  );
});
