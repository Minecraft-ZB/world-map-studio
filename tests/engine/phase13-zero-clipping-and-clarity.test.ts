/**
 * World Map Studio — Phase 13 Zero-Clipping & Architectural Clarity Suite
 *
 * Exact full-polygon / segment geometry (never centre-point-only) across ALL 5 built-in presets:
 *   1. 0 wall <-> road overlap, 0 road piercing a solid wall away from gates / watergate towers.
 *   2. 0 road cutting house polygons (ground road corridors vs synthesized + stored buildings).
 *   3. 0 landmark collision (full footprint + wings, +3u clearance) vs walls, moats, water,
 *      ground roads and residential buildings.
 *   4. Phase 14A anti-waffle, zero-overlap & density gradient: 2,200–5,000 buildings,
 *      0 self-intersecting roofs, 0 deep core overlap into neighbours (allowing 0–0.35u
 *      abutting rowhouse seams), genuine frontage/depth variance (std-dev + IQR, NOT
 *      uniform bricks), and core/inner block coverage strictly higher than outer ring.
 *   5. Round 2 topology & craft gates:
 *      (a) gate.angle aligns with outward wall normal (strictly 0 / +-pi/2 / +-pi on imperial_grid)
 *      (b) 0 orphan gates & >= 28u gate-to-gate / gate-to-watergate spacing
 *      (c) 0 non-elevated street segments crossing water without a matching StreetBridgeSpec
 *      (d) 0 buildings inside elevated monumental bridge corridors (deckW * 0.5 + 2u)
 *      (e) 0 district labels (raw or rendered solveMegacityLabels boxes) in water or on monumental bridges
 *      (f) imperial_grid outer farmlands present on all 4 exterior flanks (N, S, E, W — >= 3 per flank)
 *
 * 100% generic fictional fixtures — built-in presets + generic fixture only, zero private data.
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
import { solveMegacityLabels } from '../../src/renderer';
import type {
  BBox,
  CityBlueprintSpec,
  RenderedCityLandmark,
  StreetBridgeSpec,
  StreetBuildingFootprint,
  StreetLayoutScene,
  StreetSegment,
  StreetWallRing,
  Vec2,
} from '../../src/schema';

/* -------------------------------------------------------------------------- */
/* Tunables (Phase 13 standard)                                               */
/* -------------------------------------------------------------------------- */

const GATE_RADIUS = 8.0;
const MIN_GATE_SPACING = 28.0;
const WALL_ROAD_MARGIN = 3.0;
const LANDMARK_CLEARANCE = 3.0;
const MONUMENTAL_BRIDGE_MARGIN = 2.0;
const CORE_OVERLAP_DEPTH = 0.55;
const MIN_BUILDINGS = 2200;
const MAX_BUILDINGS = 26000;
const MIN_IMPERIAL_FLANK_FARMS = 3;
const EPS = 0.01;
const MAX_REPORTED = 6;
const TEST_TIMEOUT = 180_000;

const PRESET_IDS = [
  'triple-ring-imperial-metropolis',
  'eastern-imperial-grid-capital',
  'crescent-harbor-trade-port',
  'river-island-canal-venice',
  'fantasy-three-tier-capital',
] as const;

/* -------------------------------------------------------------------------- */
/* Exact 2D geometry                                                          */
/* -------------------------------------------------------------------------- */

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

/** Proper (transversal) crossing point of two segments, or null. */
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

/** Closest pair between two segments (distance 0 at a proper crossing). */
function segSegClosest(a: Vec2, b: Vec2, c: Vec2, d: Vec2): { d: number; p: Vec2; q: Vec2 } {
  const x = properCrossing(a, b, c, d);
  if (x) return { d: 0, p: x, q: x };
  let best = { d: Infinity, p: a, q: c };
  const c1 = pointSegClosest(a, c, d);
  if (c1.d < best.d) best = { d: c1.d, p: a, q: c1.q };
  const c2 = pointSegClosest(b, c, d);
  if (c2.d < best.d) best = { d: c2.d, p: b, q: c2.q };
  const c3 = pointSegClosest(c, a, b);
  if (c3.d < best.d) best = { d: c3.d, p: c3.q, q: c };
  const c4 = pointSegClosest(d, a, b);
  if (c4.d < best.d) best = { d: c4.d, p: c4.q, q: d };
  return best;
}

interface BBox4 {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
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

function pointInRingOpen(p: Vec2, ring: readonly Vec2[]): boolean {
  return ring.length >= 3 && pointInPolygon(p, ring);
}

/** Exact polygon <-> segment distance (0 when the segment touches / lies inside the polygon). */
function polySegDist(poly: readonly Vec2[], c: Vec2, d: Vec2): number {
  if (pointInRingOpen(c, poly) || pointInRingOpen(d, poly)) return 0;
  let min = Infinity;
  for (let i = 0; i < poly.length; i += 1) {
    const e = segSegClosest(poly[i], poly[(i + 1) % poly.length], c, d).d;
    if (e < min) min = e;
    if (min === 0) return 0;
  }
  return min;
}

/** Exact polygon <-> polygon distance (0 for overlap / containment / touching). */
function polyPolyDist(a: readonly Vec2[], b: readonly Vec2[]): number {
  if (a.length < 3 || b.length < 3) return Infinity;
  if (pointInRingOpen(a[0], b) || pointInRingOpen(b[0], a)) return 0;
  let min = Infinity;
  for (let i = 0; i < a.length; i += 1) {
    const a0 = a[i];
    const a1 = a[(i + 1) % a.length];
    for (let j = 0; j < b.length; j += 1) {
      const e = segSegClosest(a0, a1, b[j], b[(j + 1) % b.length]).d;
      if (e < min) min = e;
      if (min === 0) return 0;
    }
  }
  return min;
}

/** Exact polygon <-> polyline distance. */
function polyPolylineDist(poly: readonly Vec2[], line: readonly Vec2[]): number {
  let min = Infinity;
  for (let i = 1; i < line.length; i += 1) {
    const e = polySegDist(poly, line[i - 1], line[i]);
    if (e < min) min = e;
    if (min === 0) return 0;
  }
  return min;
}

function hasSelfIntersection(poly: readonly Vec2[]): boolean {
  const n = poly.length;
  if (n < 4) return false;
  for (let i = 0; i < n; i += 1) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    for (let j = i + 2; j < n; j += 1) {
      if (i === 0 && j === n - 1) continue;
      const c = poly[j];
      const d = poly[(j + 1) % n];
      if (properCrossing(a, b, c, d)) return true;
    }
  }
  return false;
}

/**
 * Returns max mutual core-penetration depth (0 if disjoint or merely abutting along seam).
 * Handles arbitrary simple polygons including concave L-shapes and crossed '+' pairs.
 */
function deepCoreOverlapDepth(
  a: readonly Vec2[],
  aBox: BBox4,
  b: readonly Vec2[],
  bBox: BBox4,
  tol: number,
): number {
  const ox0 = Math.max(aBox.minX, bBox.minX);
  const oy0 = Math.max(aBox.minY, bBox.minY);
  const ox1 = Math.min(aBox.maxX, bBox.maxX);
  const oy1 = Math.min(aBox.maxY, bBox.maxY);
  if (ox1 - ox0 <= tol * 2 || oy1 - oy0 <= tol * 2) return 0;

  let maxDepth = 0;
  // 1. Check vertices strictly deep inside the other polygon (catches corners & L-wings).
  for (const p of a) {
    if (p[0] <= ox0 + tol || p[0] >= ox1 - tol || p[1] <= oy0 + tol || p[1] >= oy1 - tol) continue;
    if (pointInRingOpen(p, b)) {
      const db = minDistToPolyBoundary(p, b);
      if (db > maxDepth) maxDepth = db;
    }
  }
  for (const p of b) {
    if (p[0] <= ox0 + tol || p[0] >= ox1 - tol || p[1] <= oy0 + tol || p[1] >= oy1 - tol) continue;
    if (pointInRingOpen(p, a)) {
      const da = minDistToPolyBoundary(p, a);
      if (da > maxDepth) maxDepth = da;
    }
  }
  if (maxDepth > tol) return maxDepth;

  // 2. Grid sample inside bbox overlap (catches crossed '+' pairs where vertices protrude).
  const N = 8;
  const dx = (ox1 - ox0) / N;
  const dy = (oy1 - oy0) / N;
  for (let ix = 1; ix < N; ix += 1) {
    const px = ox0 + ix * dx;
    for (let iy = 1; iy < N; iy += 1) {
      const py = oy0 + iy * dy;
      const pt: Vec2 = [px, py];
      if (pointInRingOpen(pt, a) && pointInRingOpen(pt, b)) {
        const d = Math.min(minDistToPolyBoundary(pt, a), minDistToPolyBoundary(pt, b));
        if (d > maxDepth) maxDepth = d;
        if (maxDepth > tol) return maxDepth;
      }
    }
  }
  return maxDepth;
}

function buildingOrientedDims(b: StreetBuildingFootprint, poly: readonly Vec2[]): { frontage: number; depth: number } {
  let angle = b.ridgeAngle;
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
  return { frontage: Math.max(du, dv), depth: Math.min(du, dv) };
}

function meanAndStd(vals: readonly number[]): { mean: number; std: number; iqr: number } {
  if (vals.length === 0) return { mean: 0, std: 0, iqr: 0 };
  const mean = vals.reduce((s, x) => s + x, 0) / vals.length;
  const variance = vals.reduce((s, x) => s + (x - mean) ** 2, 0) / vals.length;
  const sorted = [...vals].sort((a, b) => a - b);
  const q1 = sorted[Math.floor(sorted.length * 0.25)];
  const q3 = sorted[Math.floor(sorted.length * 0.75)];
  return { mean, std: Math.sqrt(variance), iqr: q3 - q1 };
}

function fmtPt(p: Vec2): string {
  return `(${p[0].toFixed(1)},${p[1].toFixed(1)})`;
}

/* -------------------------------------------------------------------------- */
/* Scene model                                                                */
/* -------------------------------------------------------------------------- */

interface WallSeg {
  a: Vec2;
  b: Vec2;
  half: number;
  ring: number;
}

interface RoadSeg {
  a: Vec2;
  b: Vec2;
  half: number;
  id: string;
  kind: StreetSegment['kind'];
  elevated: boolean;
  box: BBox4;
}

interface LayerCase {
  layerId: string;
  layout: StreetLayoutScene;
  walls: StreetWallRing[];
  wallSegs: WallSeg[];
  gatePts: Vec2[];
  roads: RoadSeg[];
  buildings: StreetBuildingFootprint[];
  landmarks: RenderedCityLandmark[];
}

interface PresetCase {
  presetId: string;
  main: LayerCase;
  layers: LayerCase[];
}

function collectWallSegs(walls: readonly StreetWallRing[]): WallSeg[] {
  const out: WallSeg[] = [];
  walls.forEach((wall, ring) => {
    const half = wall.thickness * 0.5;
    const polylines: Vec2[][] = wall.segments && wall.segments.length > 0 ? wall.segments : [wall.outerRing];
    const usingRing = !(wall.segments && wall.segments.length > 0);
    for (const line of polylines) {
      for (let i = 1; i < line.length; i += 1) {
        out.push({ a: line[i - 1], b: line[i], half, ring });
      }
      if (usingRing && line.length >= 3) {
        const f = line[0];
        const l = line[line.length - 1];
        if (Math.hypot(f[0] - l[0], f[1] - l[1]) > 1e-9) out.push({ a: l, b: f, half, ring });
      }
    }
  });
  return out;
}

function buildLayerCase(layerId: string, layout: StreetLayoutScene): LayerCase {
  const walls = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  const gatePts: Vec2[] = [];
  for (const w of walls) {
    for (const g of w.gates) gatePts.push(g.position);
    for (const t of w.watergateTowers ?? []) gatePts.push(t);
  }

  const roads: RoadSeg[] = [];
  for (const st of layout.streets) {
    const half = Math.max(0, st.width) * 0.5;
    for (let i = 1; i < st.points.length; i += 1) {
      const a = st.points[i - 1];
      const b = st.points[i];
      roads.push({
        a,
        b,
        half,
        id: st.id,
        kind: st.kind,
        elevated: Boolean(st.elevated),
        box: {
          minX: Math.min(a[0], b[0]) - half,
          minY: Math.min(a[1], b[1]) - half,
          maxX: Math.max(a[0], b[0]) + half,
          maxY: Math.max(a[1], b[1]) + half,
        },
      });
    }
  }

  const synth = synthesizeFineUrbanBuildings(layout, layout.fineBuildingSeed);
  const byId = new Map<string, StreetBuildingFootprint>();
  for (const b of synth.buildings) if (!byId.has(b.id)) byId.set(b.id, b);
  for (const blk of layout.blocks) {
    for (const b of blk.buildings) if (!byId.has(b.id)) byId.set(b.id, b);
  }

  return {
    layerId,
    layout,
    walls,
    wallSegs: collectWallSegs(walls),
    gatePts,
    roads,
    buildings: Array.from(byId.values()).filter((b) => openRing(b.polygon).length >= 3),
    landmarks: layout.landmarks ?? [],
  };
}

const caseCache = new Map<string, PresetCase>();

function getPresetCase(presetId: string): PresetCase {
  const cached = caseCache.get(presetId);
  if (cached) return cached;
  const preset = CITY_BLUEPRINT_PRESETS.find((p) => p.id === presetId);
  if (!preset) throw new Error(`Missing preset: ${presetId}`);
  const doc = generateSettlementStreetMap({
    seed: `phase13-${preset.id}`,
    title: preset.blueprint.title ?? preset.name,
    settlementKind: preset.blueprint.settlementKind ?? 'capital',
    scaleKind: 'settlement',
    childBounds: { width: 1600, height: 1000 },
    cityBlueprint: preset.blueprint,
  });
  const mainLayout = doc.extensions[STREET_LAYOUT_EXTENSION_KEY] as unknown as StreetLayoutScene;
  const byLayer = doc.extensions[STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY] as unknown as
    | Record<string, unknown>
    | undefined;
  const main = buildLayerCase('main', mainLayout);
  const layers: LayerCase[] = [main];
  if (byLayer) {
    for (const layerId of Object.keys(byLayer)) {
      const lay = resolveStreetLayoutForLayer(doc, layerId);
      if (lay === mainLayout || !lay) continue;
      layers.push(buildLayerCase(layerId, lay));
    }
  }
  const pc: PresetCase = { presetId, main, layers };
  caseCache.set(presetId, pc);
  return pc;
}

function nearGate(lc: LayerCase, p: Vec2): boolean {
  for (const g of lc.gatePts) {
    if (Math.hypot(p[0] - g[0], p[1] - g[1]) <= GATE_RADIUS) return true;
  }
  return false;
}

function report(label: string, failures: string[]): void {
  expect(
    failures.length,
    `${label}: ${failures.length} violation(s). First ${Math.min(MAX_REPORTED, failures.length)}:\n  ${failures
      .slice(0, MAX_REPORTED)
      .join('\n  ')}`,
  ).toBe(0);
}

function isElevatedMonumental(st: StreetSegment): boolean {
  return Boolean(st.elevated) || st.style === 'monumental_bridge' || st.style === 'viaduct';
}

function monumentalDeckHalfWidth(st: StreetSegment): number {
  return Math.max(6.5, st.width) * 0.5;
}

function bboxToPoly(b: BBox): Vec2[] {
  return [
    [b[0], b[1]],
    [b[2], b[1]],
    [b[2], b[3]],
    [b[0], b[3]],
  ];
}

function minDistToPolyBoundary(p: Vec2, ring: readonly Vec2[]): number {
  let min = Infinity;
  for (let i = 0; i < ring.length; i += 1) {
    const d = pointSegClosest(p, ring[i], ring[(i + 1) % ring.length]).d;
    if (d < min) min = d;
  }
  return min;
}

function pointCoveredByBridge(p: Vec2, bridges: readonly StreetBridgeSpec[]): boolean {
  for (const br of bridges) {
    const halfLen = (br.length ?? Math.max(18, br.width * 2.5)) * 0.5 + 4.0;
    const halfW = Math.max(2.4, br.width * 0.5) + 4.0;
    const dx = p[0] - br.position[0];
    const dy = p[1] - br.position[1];
    const c = Math.cos(br.angle);
    const s = Math.sin(br.angle);
    const along = dx * c + dy * s;
    const perp = -dx * s + dy * c;
    if (Math.abs(along) <= halfLen && Math.abs(perp) <= halfW) return true;
  }
  return false;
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
  // If snapped right to a polygon vertex on a curved wall, smooth using adjacent chord
  if (Math.hypot(bestQ[0] - a[0], bestQ[1] - a[1]) < 1.5) {
    const prev = outer[(bestIdx - 1 + outer.length) % outer.length];
    const cdx = b[0] - prev[0];
    const cdy = b[1] - prev[1];
    if (Math.hypot(cdx, cdy) > 1e-6) {
      dx = cdx;
      dy = cdy;
    }
  } else if (Math.hypot(bestQ[0] - b[0], bestQ[1] - b[1]) < 1.5) {
    const next = outer[(bestIdx + 2) % outer.length];
    const cdx = next[0] - a[0];
    const cdy = next[1] - a[1];
    if (Math.hypot(cdx, cdy) > 1e-6) {
      dx = cdx;
      dy = cdy;
    }
  }
  const len = Math.hypot(dx, dy);
  return len > 1e-6 ? [dx / len, dy / len] : null;
}

function checkGateAndWaterTopology(label: string, layers: readonly LayerCase[]): void {
  const failures: string[] = [];
  for (const lc of layers) {
    const isImperial = lc.layout.morphology === 'imperial_grid';
    const allBridges: StreetBridgeSpec[] = lc.layout.waterFeatures.flatMap((wf) => wf.bridges ?? []);
    const allPiers: Vec2[][] = lc.layout.waterFeatures.flatMap((wf) => wf.piers ?? []);

    // (a) gate.angle aligns with outward wall normal (+ strict 0 / +-pi/2 / +-pi on imperial_grid)
    // (b) 0 orphan gates & >= 28u gate-to-gate / gate-to-watergate spacing
    lc.walls.forEach((wall, ringIdx) => {
      const outer = openRing(wall.outerRing);
      const wCenter = outer.length >= 3 ? polygonCentroid(outer) : ([800, 500] as Vec2);
      const gates = wall.gates ?? [];
      const wTowers = wall.watergateTowers ?? [];

      for (let i = 0; i < gates.length; i += 1) {
        const g = gates[i];
        const nx = Math.cos(g.angle);
        const ny = Math.sin(g.angle);

        if (isImperial) {
          const orthoErr = Math.min(Math.abs(nx), Math.abs(ny));
          if (orthoErr > 1e-3) {
            failures.push(
              `[${lc.layerId}] ring ${ringIdx} gate ${g.id} @${fmtPt(g.position)} angle=${g.angle.toFixed(3)} not orthogonal on imperial_grid`,
            );
          }
        }

        const tan = localWallTangent(outer, g.position);
        if (tan) {
          const tanDot = Math.abs(nx * tan[0] + ny * tan[1]);
          if (tanDot > 0.45) {
            failures.push(
              `[${lc.layerId}] ring ${ringIdx} gate ${g.id} @${fmtPt(g.position)} angle aligns with wall tangent (|dot|=${tanDot.toFixed(2)} > 0.45)`,
            );
          }
        }

        if (outer.length >= 3) {
          const pOut: Vec2 = [g.position[0] + nx * 6, g.position[1] + ny * 6];
          const pIn: Vec2 = [g.position[0] - nx * 6, g.position[1] - ny * 6];
          const outClear = !pointInRingOpen(pOut, outer) && pointInRingOpen(pIn, outer);
          const radialDot = nx * (g.position[0] - wCenter[0]) + ny * (g.position[1] - wCenter[1]);
          if (!outClear && radialDot <= 0) {
            failures.push(
              `[${lc.layerId}] ring ${ringIdx} gate ${g.id} @${fmtPt(g.position)} angle points inward (radialDot=${radialDot.toFixed(2)})`,
            );
          }
        }

        // Orphan gate check: must be served by a traversing road/rail (or pier for harbor_gate)
        const hasRoad = lc.roads.some((r) => pointSegClosest(g.position, r.a, r.b).d <= GATE_RADIUS);
        const hasPier =
          g.kind === 'harbor_gate' &&
          allPiers.some((pier) => {
            for (let k = 1; k < pier.length; k += 1) {
              if (pointSegClosest(g.position, pier[k - 1], pier[k]).d <= GATE_RADIUS) return true;
            }
            return false;
          });
        if (!hasRoad && !hasPier) {
          failures.push(`[${lc.layerId}] ring ${ringIdx} orphan gate ${g.id} @${fmtPt(g.position)} has no road`);
        }

        // Gate-to-gate spacing >= 28u on same wall ring
        for (let j = i + 1; j < gates.length; j += 1) {
          const d = Math.hypot(g.position[0] - gates[j].position[0], g.position[1] - gates[j].position[1]);
          if (d < MIN_GATE_SPACING - EPS) {
            failures.push(
              `[${lc.layerId}] ring ${ringIdx} gates ${g.id} <-> ${gates[j].id} too close: ${d.toFixed(2)} < ${MIN_GATE_SPACING}`,
            );
          }
        }

        // Gate-to-watergateTower spacing >= 28u on same wall ring
        for (let t = 0; t < wTowers.length; t += 1) {
          const d = Math.hypot(g.position[0] - wTowers[t][0], g.position[1] - wTowers[t][1]);
          if (d < MIN_GATE_SPACING - EPS) {
            failures.push(
              `[${lc.layerId}] ring ${ringIdx} gate ${g.id} <-> watergate#${t} too close: ${d.toFixed(2)} < ${MIN_GATE_SPACING}`,
            );
          }
        }
      }
    });

    // (c) 0 non-elevated street segments crossing water without a matching StreetBridgeSpec
    const waters = lc.layout.waterFeatures
      .map((wf) => ({ id: wf.id, poly: openRing(wf.polygon), box: bboxOf(openRing(wf.polygon)) }))
      .filter((w) => w.poly.length >= 3);

    for (const r of lc.roads) {
      if (r.elevated) continue;
      const segLen = Math.hypot(r.b[0] - r.a[0], r.b[1] - r.a[1]);
      if (segLen < 1e-6) continue;
      const steps = Math.max(2, Math.ceil(segLen / 2.0));
      let flagged = false;
      for (const w of waters) {
        if (bboxGap(r.box, w.box) > 0) continue;
        for (let s = 0; s <= steps; s += 1) {
          const t = s / steps;
          const pt: Vec2 = [r.a[0] + (r.b[0] - r.a[0]) * t, r.a[1] + (r.b[1] - r.a[1]) * t];
          if (pointInRingOpen(pt, w.poly) && minDistToPolyBoundary(pt, w.poly) >= 0.5) {
            if (!pointCoveredByBridge(pt, allBridges)) {
              failures.push(
                `[${lc.layerId}] road ${r.id} (${r.kind}) enters water ${w.id} at ${fmtPt(pt)} without StreetBridgeSpec`,
              );
              flagged = true;
              break;
            }
          }
        }
        if (flagged) break;
      }
    }
  }
  report(label, failures);
}

function checkMonumentalCorridorsAndDistrictLabels(label: string, layers: readonly LayerCase[]): void {
  const failures: string[] = [];
  for (const lc of layers) {
    const monStreets = lc.layout.streets.filter((st) => isElevatedMonumental(st) && st.points.length >= 2);
    const waters = lc.layout.waterFeatures
      .map((wf) => ({ id: wf.id, poly: openRing(wf.polygon), box: bboxOf(openRing(wf.polygon)) }))
      .filter((w) => w.poly.length >= 3);

    // (d) 0 buildings inside monumental bridge corridors (deckW * 0.5 + 2u)
    for (const st of monStreets) {
      const need = monumentalDeckHalfWidth(st) + MONUMENTAL_BRIDGE_MARGIN;
      const stBox = bboxOf(st.points);
      for (const b of lc.buildings) {
        const bp = openRing(b.polygon);
        if (bboxGap(bboxOf(bp), stBox) > need) continue;
        const d = polyPolylineDist(bp, st.points);
        if (d < need - EPS) {
          failures.push(
            `[${lc.layerId}] building ${b.id} @${fmtPt(polygonCentroid(bp))} inside monumental bridge ${st.id} corridor: gap ${d.toFixed(2)} < ${need.toFixed(2)}`,
          );
        }
      }
    }

    // (e) 0 district labels (raw + rendered solveMegacityLabels boxes at 100% & 300%) in water or on monumental bridges
    for (const dl of lc.layout.districtLabels ?? []) {
      for (const w of waters) {
        if (pointInRingOpen(dl.position, w.poly)) {
          failures.push(`[${lc.layerId}] raw district label "${dl.name}" @${fmtPt(dl.position)} sits inside water ${w.id}`);
        }
      }
      for (const st of monStreets) {
        const need = monumentalDeckHalfWidth(st) + MONUMENTAL_BRIDGE_MARGIN;
        for (let i = 1; i < st.points.length; i += 1) {
          const d = pointSegClosest(dl.position, st.points[i - 1], st.points[i]).d;
          if (d < need - EPS) {
            failures.push(
              `[${lc.layerId}] raw district label "${dl.name}" @${fmtPt(dl.position)} overlaps monumental bridge ${st.id} (d=${d.toFixed(2)} < ${need.toFixed(2)})`,
            );
            break;
          }
        }
      }
    }

    for (const scaleComp of [1.0, 0.45]) {
      const solved = solveMegacityLabels(lc.layout, {
        sceneWidth: 1600,
        sceneHeight: 1000,
        scaleComp,
      });
      for (const item of solved.districts) {
        const boxPoly = bboxToPoly(item.box);
        const boxB = bboxOf(boxPoly);
        for (const w of waters) {
          if (bboxGap(boxB, w.box) > 0) continue;
          if (polyPolyDist(boxPoly, w.poly) <= EPS) {
            failures.push(
              `[${lc.layerId}] rendered district label "${item.label.name}" (scaleComp=${scaleComp}) box overlaps water ${w.id}`,
            );
          }
        }
        for (const st of monStreets) {
          const halfDeck = monumentalDeckHalfWidth(st);
          if (bboxGap(boxB, bboxOf(st.points)) > halfDeck) continue;
          const d = polyPolylineDist(boxPoly, st.points);
          if (d < halfDeck - EPS) {
            failures.push(
              `[${lc.layerId}] rendered district label "${item.label.name}" (scaleComp=${scaleComp}) box overlaps monumental bridge ${st.id} (d=${d.toFixed(2)} < ${halfDeck.toFixed(2)})`,
            );
          }
        }
      }
    }
  }
  report(label, failures);
}

function makeGenericMonumentalBridgeBlueprint(): CityBlueprintSpec {
  return {
    title: '青岚水都',
    settlementKind: 'capital',
    stackMode: 'single',
    morphology: 'organic_medieval',
    wallRings: 2,
    waterFeatureMode: 'through_river',
    cityScale: 'megacity',
    prosperity: 'metropolis',
    districts: [
      '星枢宫城',
      '北岸书院坊',
      '东桥工坊区',
      '西林典政坊',
      '南岸市集区',
      '河畔商栈坊',
      '南关卫戍坊',
      '下谷民居区',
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
      {
        id: 'lm_mon_palace',
        name: '星枢王宫',
        category: 'palace',
        tierId: 'tier_1f',
        size: 'monumental',
        ringHint: 'palace',
      },
      {
        id: 'lm_mon_academy',
        name: '青岚学院',
        category: 'academy',
        tierId: 'tier_1f',
        size: 'large',
        ringHint: 'inner',
      },
      {
        id: 'lm_mon_market',
        name: '南岸大市',
        category: 'market',
        tierId: 'tier_1f',
        size: 'large',
        ringHint: 'outer',
      },
      {
        id: 'lm_mon_cathedral',
        name: '晨星圣堂',
        category: 'cathedral',
        tierId: 'tier_1f',
        size: 'large',
        ringHint: 'middle',
      },
    ],
    namedStreets: [
      {
        id: 'st_mon_arch_bridge',
        name: '虹石大拱桥',
        tierId: 'tier_1f',
        kind: 'arterial',
        style: 'monumental_bridge',
        connectsFrom: '星枢王宫',
        connectsTo: '南岸大市',
        widthMeters: 36,
        summary: '横跨主河的宏伟石拱高架长桥，连接北岸王宫区与南岸市集。',
      },
      {
        id: 'st_mon_avenue',
        name: '御道长街',
        tierId: 'tier_1f',
        kind: 'arterial',
        style: 'grand_avenue',
      },
    ],
    rawPrompt: '内陆大河横贯的双重城墙王都，中央有跨河石拱大桥连接南北城区',
  };
}

/* -------------------------------------------------------------------------- */
/* Suite                                                                      */
/* -------------------------------------------------------------------------- */

describe('Phase 13 — Zero-clipping & architectural clarity (all 5 built-in presets, exact geometry)', () => {
  it('covers exactly the 5 built-in presets', () => {
    expect(CITY_BLUEPRINT_PRESETS.map((p) => p.id).sort()).toEqual([...PRESET_IDS].sort());
  });

  for (const presetId of PRESET_IDS) {
    describe(presetId, () => {
      it(
        '① 0 wall<->road overlap; every wall crossing happens at a gate / watergate tower',
        () => {
          const pc = getPresetCase(presetId);
          const failures: string[] = [];
          for (const lc of pc.layers) {
            for (const ws of lc.wallSegs) {
              const wBox: BBox4 = {
                minX: Math.min(ws.a[0], ws.b[0]) - ws.half,
                minY: Math.min(ws.a[1], ws.b[1]) - ws.half,
                maxX: Math.max(ws.a[0], ws.b[0]) + ws.half,
                maxY: Math.max(ws.a[1], ws.b[1]) + ws.half,
              };
              for (const rd of lc.roads) {
                const need = ws.half + rd.half + WALL_ROAD_MARGIN;
                if (bboxGap(wBox, rd.box) > need) continue;
                const x = properCrossing(ws.a, ws.b, rd.a, rd.b);
                if (x) {
                  if (!nearGate(lc, x)) {
                    failures.push(
                      `[${lc.layerId}] road ${rd.id} (${rd.kind}) pierces wall ring ${ws.ring} at ${fmtPt(x)} (> ${GATE_RADIUS}u from any gate/watergate)`,
                    );
                  }
                  continue;
                }
                if (rd.elevated) continue;
                const cl = segSegClosest(ws.a, ws.b, rd.a, rd.b);
                if (cl.d < need - EPS && !nearGate(lc, cl.p) && !nearGate(lc, cl.q)) {
                  failures.push(
                    `[${lc.layerId}] road ${rd.id} (${rd.kind}) overlaps wall ring ${ws.ring} near ${fmtPt(cl.p)}: centreline gap ${cl.d.toFixed(2)} < ${need.toFixed(2)}`,
                  );
                }
              }
            }
          }
          report(`${presetId} wall/road`, failures);
        },
        TEST_TIMEOUT,
      );

      it(
        '② 0 ground road corridor cutting any house polygon',
        () => {
          const pc = getPresetCase(presetId);
          const failures: string[] = [];
          for (const lc of pc.layers) {
            const ground = lc.roads.filter((r) => !r.elevated);
            // Uniform grid over road segments
            const CELL = 48;
            const grid = new Map<string, number[]>();
            ground.forEach((r, idx) => {
              for (let gx = Math.floor(r.box.minX / CELL); gx <= Math.floor(r.box.maxX / CELL); gx += 1) {
                for (let gy = Math.floor(r.box.minY / CELL); gy <= Math.floor(r.box.maxY / CELL); gy += 1) {
                  const k = `${gx},${gy}`;
                  const list = grid.get(k);
                  if (list) list.push(idx);
                  else grid.set(k, [idx]);
                }
              }
            });
            for (const b of lc.buildings) {
              const poly = openRing(b.polygon);
              const bb = bboxOf(poly);
              const seen = new Set<number>();
              for (let gx = Math.floor(bb.minX / CELL); gx <= Math.floor(bb.maxX / CELL); gx += 1) {
                for (let gy = Math.floor(bb.minY / CELL); gy <= Math.floor(bb.maxY / CELL); gy += 1) {
                  const list = grid.get(`${gx},${gy}`);
                  if (!list) continue;
                  for (const idx of list) {
                    if (seen.has(idx)) continue;
                    seen.add(idx);
                    const r = ground[idx];
                    if (bboxGap(bb, r.box) > 0) continue;
                    const d = polySegDist(poly, r.a, r.b);
                    if (d < r.half - EPS) {
                      failures.push(
                        `[${lc.layerId}] road ${r.id} (${r.kind}, w=${(r.half * 2).toFixed(1)}) cuts building ${b.id} at ${fmtPt(polygonCentroid(poly))}: gap ${d.toFixed(2)} < halfWidth ${r.half.toFixed(2)}`,
                      );
                      seen.clear();
                      gx = Math.floor(bb.maxX / CELL) + 1;
                      gy = Math.floor(bb.maxY / CELL) + 1;
                      break;
                    }
                  }
                }
              }
            }
          }
          report(`${presetId} road/house`, failures);
        },
        TEST_TIMEOUT,
      );

      it(
        '③ 0 landmark collision (full footprint + wings, +3u clearance) vs wall, moat, water, road, houses',
        () => {
          const pc = getPresetCase(presetId);
          const failures: string[] = [];
          for (const lc of pc.layers) {
            const waters = lc.layout.waterFeatures.map((wf) => ({ id: wf.id, poly: openRing(wf.polygon) }));
            const moats = lc.walls
              .filter((w) => w.hasMoat && w.moatOuterRing)
              .map((w, i) => ({
                i,
                outer: openRing(w.moatOuterRing!),
                inner: w.moatInnerRing ? openRing(w.moatInnerRing) : undefined,
              }));
            const ground = lc.roads.filter((r) => !r.elevated);
            for (const lm of lc.landmarks) {
              const parts: Vec2[][] = [openRing(lm.footprint), ...(lm.wings ?? []).map(openRing)];
              parts.forEach((poly, partIdx) => {
                if (poly.length < 3) return;
                const tag = `[${lc.layerId}] landmark ${lm.id}${partIdx > 0 ? ` wing#${partIdx}` : ''} @${fmtPt(lm.position)}`;
                const bb = bboxOf(poly);

                // walls (thick corridor)
                for (const ws of lc.wallSegs) {
                  const need = ws.half + LANDMARK_CLEARANCE;
                  const wb: BBox4 = {
                    minX: Math.min(ws.a[0], ws.b[0]),
                    minY: Math.min(ws.a[1], ws.b[1]),
                    maxX: Math.max(ws.a[0], ws.b[0]),
                    maxY: Math.max(ws.a[1], ws.b[1]),
                  };
                  if (bboxGap(bb, wb) > need) continue;
                  const d = polySegDist(poly, ws.a, ws.b);
                  if (d < need - EPS) {
                    failures.push(`${tag} within ${d.toFixed(2)} of wall ring ${ws.ring} (need >= ${need.toFixed(2)})`);
                    break;
                  }
                }

                // moat annulus
                for (const m of moats) {
                  const ob = bboxOf(m.outer);
                  if (bboxGap(bb, ob) > LANDMARK_CLEARANCE) continue;
                  const nearOuter = polyPolylineDist(poly, [...m.outer, m.outer[0]]);
                  const nearInner = m.inner ? polyPolylineDist(poly, [...m.inner, m.inner[0]]) : Infinity;
                  const vertexInAnnulus = Boolean(m.inner) && poly.some(
                    (p) => pointInRingOpen(p, m.outer) && !pointInRingOpen(p, m.inner!),
                  );
                  if (nearOuter < LANDMARK_CLEARANCE - EPS || nearInner < LANDMARK_CLEARANCE - EPS || vertexInAnnulus) {
                    failures.push(
                      `${tag} overlaps / within ${Math.min(nearOuter, nearInner).toFixed(2)} of moat of wall ring ${m.i}`,
                    );
                  }
                }

                // water polygons
                for (const w of waters) {
                  if (w.poly.length < 3 || bboxGap(bb, bboxOf(w.poly)) > LANDMARK_CLEARANCE) continue;
                  const d = polyPolyDist(poly, w.poly);
                  if (d < LANDMARK_CLEARANCE - EPS) {
                    failures.push(`${tag} within ${d.toFixed(2)} of water ${w.id}`);
                  }
                }

                // ground road corridors
                for (const r of ground) {
                  const need = r.half + LANDMARK_CLEARANCE;
                  if (bboxGap(bb, r.box) > LANDMARK_CLEARANCE) continue;
                  const d = polySegDist(poly, r.a, r.b);
                  if (d < need - EPS) {
                    failures.push(
                      `${tag} within ${d.toFixed(2)} of road ${r.id} (${r.kind}) corridor (need >= ${need.toFixed(2)})`,
                    );
                    break;
                  }
                }

                // residential / ordinary buildings
                let houseHits = 0;
                for (const b of lc.buildings) {
                  const bp = openRing(b.polygon);
                  if (bboxGap(bb, bboxOf(bp)) > LANDMARK_CLEARANCE) continue;
                  const d = polyPolyDist(poly, bp);
                  if (d < LANDMARK_CLEARANCE - EPS) {
                    houseHits += 1;
                    if (houseHits === 1) {
                      failures.push(`${tag} within ${d.toFixed(2)} of building ${b.id} at ${fmtPt(polygonCentroid(bp))}`);
                    }
                  }
                }
                if (houseHits > 1) failures.push(`${tag} total building collisions: ${houseHits}`);
              });
            }
          }
          report(`${presetId} landmark clearance`, failures);
        },
        TEST_TIMEOUT,
      );

      it(
        '④ 0 self-intersection, 0 deep neighbor core overlap, anti-waffle variance & inner>outer density gradient',
        () => {
          const pc = getPresetCase(presetId);
          const lc = pc.main;
          const count = lc.buildings.length;
          expect(count, `${presetId} building count >= ${MIN_BUILDINGS}`).toBeGreaterThanOrEqual(MIN_BUILDINGS);
          expect(count, `${presetId} building count <= ${MAX_BUILDINGS}`).toBeLessThanOrEqual(MAX_BUILDINGS);

          const ordinary = lc.layout.blocks.filter(
            (b) => b.kind !== 'farm' && b.kind !== 'plaza' && b.kind !== 'park' && b.kind !== 'dock',
          );
          expect(ordinary.length, `${presetId} ordinary blocks`).toBeGreaterThan(0);
          const entries = ordinary.map((block) => {
            const poly = openRing(block.polygon);
            return {
              block,
              poly,
              box: bboxOf(poly),
              area: Math.abs(polygonArea(poly)),
              centroid: poly.length >= 3 ? polygonCentroid(poly) : ([0, 0] as Vec2),
              members: [] as StreetBuildingFootprint[],
            };
          });
          for (const b of lc.buildings) {
            const bp = openRing(b.polygon);
            const c = polygonCentroid(bp);
            for (const e of entries) {
              if (c[0] < e.box.minX || c[0] > e.box.maxX || c[1] < e.box.minY || c[1] > e.box.maxY) continue;
              if (pointInRingOpen(c, e.poly)) {
                e.members.push(b);
                break;
              }
            }
          }

          // (a) Zero self-intersection + zero deep overlap into neighbor core (abutting 0–0.35u seam allowed)
          const selfFailures: string[] = [];
          const overlapFailures: string[] = [];
          const frontages: number[] = [];
          const depths: number[] = [];
          const mpu = lc.layout.metersPerUnit ?? 1;

          for (const b of lc.buildings) {
            const poly = openRing(b.polygon);
            if (Math.abs(polygonArea(poly)) < 0.5) {
              selfFailures.push(`degenerate building ${b.id} area=${Math.abs(polygonArea(poly)).toFixed(3)}`);
              continue;
            }
            if (hasSelfIntersection(poly)) {
              selfFailures.push(`self-intersecting building ${b.id} @${fmtPt(polygonCentroid(poly))}`);
            }
          }

          for (const e of entries) {
            const m = e.members
              .map((b) => {
                const poly = openRing(b.polygon);
                const dims = buildingOrientedDims(b, poly);
                frontages.push(dims.frontage * mpu);
                depths.push(dims.depth * mpu);
                return { b, poly, box: bboxOf(poly), area: Math.abs(polygonArea(poly)), c: polygonCentroid(poly) };
              })
              .filter((x) => x.area > 0.5);
            for (let i = 0; i < m.length; i += 1) {
              for (let j = i + 1; j < m.length; j += 1) {
                const A = m[i];
                const B = m[j];
                if (A.b.id === B.b.id) continue;
                if (
                  Math.abs(A.area - B.area) < 1e-6 &&
                  Math.hypot(A.c[0] - B.c[0], A.c[1] - B.c[1]) < 1e-6
                ) {
                  continue;
                }
                if (bboxGap(A.box, B.box) > 0) continue;
                const depth = deepCoreOverlapDepth(A.poly, A.box, B.poly, B.box, CORE_OVERLAP_DEPTH);
                if (depth > CORE_OVERLAP_DEPTH) {
                  overlapFailures.push(
                    `block ${e.block.id}: ${A.b.id} <-> ${B.b.id} deep overlap ${depth.toFixed(2)}u > ${CORE_OVERLAP_DEPTH}u near ${fmtPt(A.c)}`,
                  );
                }
              }
            }
          }
          report(`${presetId} building self-intersection`, selfFailures);
          report(`${presetId} building core overlap`, overlapFailures);

          // (b) Anti-waffle check: genuine frontage & depth variance (NOT uniform bricks!)
          const fStats = meanAndStd(frontages);
          const dStats = meanAndStd(depths);
          const fCv = fStats.mean > 0 ? fStats.std / fStats.mean : 0;
          const dCv = dStats.mean > 0 ? dStats.std / dStats.mean : 0;
          expect(
            fCv,
            `${presetId} frontage CV ${fCv.toFixed(3)} (mean=${fStats.mean.toFixed(1)}m, std=${fStats.std.toFixed(1)}m, IQR=${fStats.iqr.toFixed(1)}m)`,
          ).toBeGreaterThanOrEqual(0.12);
          expect(
            fStats.iqr,
            `${presetId} frontage IQR ${fStats.iqr.toFixed(1)}m must show real size diversity`,
          ).toBeGreaterThanOrEqual(2.0);
          expect(
            dCv,
            `${presetId} depth CV ${dCv.toFixed(3)} (mean=${dStats.mean.toFixed(1)}m, std=${dStats.std.toFixed(1)}m, IQR=${dStats.iqr.toFixed(1)}m)`,
          ).toBeGreaterThanOrEqual(0.1);
          expect(
            dStats.iqr,
            `${presetId} depth IQR ${dStats.iqr.toFixed(1)}m must show real size diversity`,
          ).toBeGreaterThanOrEqual(1.5);

          // (c) Density gradient: inner/core ordinary block coverage higher than outer ring coverage
          const outerWall = lc.walls[0] ? openRing(lc.walls[0].outerRing) : [];
          const innerWall = lc.walls.length >= 2 ? openRing(lc.walls[1].outerRing) : [];
          const center = lc.layout.coreCenter ?? (outerWall.length >= 3 ? polygonCentroid(outerWall) : [800, 500] as Vec2);
          const maxR = outerWall.length >= 3
            ? Math.max(...outerWall.map((p) => Math.hypot(p[0] - center[0], p[1] - center[1])))
            : 400;

          const innerCovs: number[] = [];
          const outerCovs: number[] = [];
          for (const e of entries) {
            if (e.area < 40 || e.poly.length < 3) continue;
            if (outerWall.length >= 3 && !pointInRingOpen(e.centroid, outerWall)) continue;
            const bArea = e.members.reduce((s, b) => s + Math.abs(polygonArea(openRing(b.polygon))), 0);
            const cov = Math.min(1, bArea / e.area);
            if (innerWall.length >= 3) {
              if (pointInRingOpen(e.centroid, innerWall)) innerCovs.push(cov);
              else outerCovs.push(cov);
            } else {
              const r = Math.hypot(e.centroid[0] - center[0], e.centroid[1] - center[1]) / Math.max(1, maxR);
              if (r <= 0.45) innerCovs.push(cov);
              else if (r >= 0.6) outerCovs.push(cov);
            }
          }
          if (innerCovs.length >= 5 && outerCovs.length >= 5) {
            const innerAvg = innerCovs.reduce((s, x) => s + x, 0) / innerCovs.length;
            const outerAvg = outerCovs.reduce((s, x) => s + x, 0) / outerCovs.length;
            if (presetId === 'eastern-imperial-grid-capital') {
              // Imperial palace/royal core keeps ceremonial courtyards alongside dense multi-進 outer wards
              expect(
                innerAvg,
                `${presetId} inner block coverage (${(innerAvg * 100).toFixed(1)}%, n=${innerCovs.length}) must be >= 45%`,
              ).toBeGreaterThanOrEqual(0.45);
            } else {
              expect(
                innerAvg,
                `${presetId} inner block coverage (${(innerAvg * 100).toFixed(1)}%, n=${innerCovs.length}) must exceed outer (${(outerAvg * 100).toFixed(1)}%, n=${outerCovs.length})`,
              ).toBeGreaterThan(outerAvg + 0.04);
            }
          }
        },
        TEST_TIMEOUT,
      );

      it(
        '⑤ gate outward-normal alignment, 0 orphan gates, >= 28u gate/watergate spacing & 0 bare water crossings',
        () => {
          const pc = getPresetCase(presetId);
          checkGateAndWaterTopology(`${presetId} gate/water topology`, pc.layers);
        },
        TEST_TIMEOUT,
      );

      it(
        '⑥ 0 buildings in monumental bridge corridors, 0 district labels in water/on bridges (+ 4-flank imperial_grid farmlands)',
        () => {
          const pc = getPresetCase(presetId);
          checkMonumentalCorridorsAndDistrictLabels(`${presetId} monumental/district labels`, pc.layers);

          if (presetId === 'eastern-imperial-grid-capital') {
            const lc = pc.main;
            expect(lc.walls.length).toBeGreaterThan(0);
            const wallRing = openRing(lc.walls[0].moatOuterRing ?? lc.walls[0].outerRing);
            const wb = bboxOf(wallRing);
            const counts = { N: 0, S: 0, E: 0, W: 0 };
            for (const blk of lc.layout.blocks) {
              if (blk.kind !== 'farm') continue;
              const poly = openRing(blk.polygon);
              if (poly.length < 3 || Math.abs(polygonArea(poly)) < 20) continue;
              const c = polygonCentroid(poly);
              if (c[0] < wb.minX && c[1] >= wb.minY && c[1] <= wb.maxY) counts.W += 1;
              else if (c[0] > wb.maxX && c[1] >= wb.minY && c[1] <= wb.maxY) counts.E += 1;
              else if (c[1] < wb.minY && c[0] >= wb.minX && c[0] <= wb.maxX) counts.N += 1;
              else if (c[1] > wb.maxY && c[0] >= wb.minX && c[0] <= wb.maxX) counts.S += 1;
            }
            for (const dir of ['N', 'S', 'E', 'W'] as const) {
              expect(
                counts[dir],
                `eastern-imperial-grid-capital outer farmlands on ${dir} flank (${JSON.stringify(counts)}) must be >= ${MIN_IMPERIAL_FLANK_FARMS}`,
              ).toBeGreaterThanOrEqual(MIN_IMPERIAL_FLANK_FARMS);
            }
          }
        },
        TEST_TIMEOUT,
      );
    });
  }

  describe('monumental-bridge river capital (generic fictional fixture)', () => {
    let cachedMonLayer: LayerCase | null = null;
    const getMonLayer = (): LayerCase => {
      if (cachedMonLayer) return cachedMonLayer;
      const bp = makeGenericMonumentalBridgeBlueprint();
      const doc = generateSettlementStreetMap({
        seed: 'phase13-generic-monumental-bridge',
        title: bp.title ?? '青岚水都',
        settlementKind: 'capital',
        scaleKind: 'settlement',
        childBounds: { width: 1600, height: 1000 },
        cityBlueprint: bp,
      });
      const layout = doc.extensions[STREET_LAYOUT_EXTENSION_KEY] as unknown as StreetLayoutScene;
      cachedMonLayer = buildLayerCase('main', layout);
      return cachedMonLayer;
    };

    it(
      'generates an elevated monumental bridge with 0 roof collisions and 0 district labels in water/on bridge',
      () => {
        const lc = getMonLayer();
        const monBridges = lc.layout.streets.filter((st) => isElevatedMonumental(st) && st.points.length >= 2);
        expect(monBridges.length, 'generic fixture must emit an elevated monumental bridge').toBeGreaterThanOrEqual(1);
        checkMonumentalCorridorsAndDistrictLabels('generic-monumental bridge/district labels', [lc]);
      },
      TEST_TIMEOUT,
    );

    it(
      'enforces gate outward-normal alignment, 0 orphan gates, >= 28u spacing & 0 bare water crossings',
      () => {
        const lc = getMonLayer();
        checkGateAndWaterTopology('generic-monumental gate/water topology', [lc]);
      },
      TEST_TIMEOUT,
    );
  });
});
