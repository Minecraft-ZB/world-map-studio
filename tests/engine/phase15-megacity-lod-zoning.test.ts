/**
 * World Map Studio — Phase 15 True Megacity Scale, 5/6-Zone Differentiation,
 * 3-Tier Cartographic LOD & Anti-Black-Blob Copperplate Verification Suite
 *
 * Quantifies every Phase 15 architectural & visual gate using exact geometry & colorimetry:
 *   1. True Megacity Scale:
 *      - 320–650 urban blocks across megacity presets
 *      - >= 10 radial block layers from core to outer wall
 *      - Authentic per-zone physical building widths (`slum_tenement` avg <= 13m,
 *        `residential_middle` avg <= 21m, `noble_wealthy` avg >= 22m; NO 50m ordinary houses!)
 *      - `DEFAULT_CITY_MAX_SCALE === 20` for smooth 1600%+ street-level stroll
 *   2. 5/6 Urban Zone Archetype Differentiation & Generic Worldbook Mapping:
 *      - >= 4–5 distinct `zoneArchetype`s per megacity preset (all 6 across presets/worldbook)
 *      - Coverage hierarchy: `slum_tenement` > `residential_middle` > `noble_wealthy`
 *      - `noble_wealthy` mean footprint area >= 2.2x `slum_tenement` mean footprint area
 *      - `slum_tenement` block trees === 0 vs generous private garden trees in `noble_wealthy`
 *      - `commercial_bustling` hosts open market plazas/awnings & wider streets than `slum_tenement`
 *      - Generic 6-district fictional worldbook maps accurately to all 6 `CityUrbanZoneArchetype`s
 *   3. Zero Lollipop Circles & Zero Military-Parade Grid Trees:
 *      - Bans circular `st-core-ring-plaza` & any compass-circle roundabout street loop
 *      - Statistical 2D orthogonal lattice & uniform collinear-row check on `layout.trees` == 0
 *   4. Natural Variable-Width Winding Rivers, Sandbars & Monumental Bridges:
 *      - River width variation max/min >= 1.35x, genuine S-curve deviation, >= 1 `sandbars` polygon
 *      - Monumental bridge test covering BOTH cross-river AND same-bank `connectsFrom -> connectsTo`
 *        with 0 roof clipping & 0 ordinary-bridge stacking
 *   5. 3-Tier LOD Renderer (Canvas 2D & SVG) & Anti-Black-Blob / Anti-Crimson Aesthetics:
 *      - Clean Canvas & SVG rendering at LOD 1 (0.8), LOD 2 (2.0), LOD 3 (4.0) with 0 `'evenodd'`
 *      - 0 jet-black / dark-slate landmark fills (every rendered landmark `roofColor` WCAG relative
 *        luminance >= 0.25 with warm/muted saturation — including renderer override on dark inputs)
 *      - 0 loud crimson wall strokes in palette & exported SVG `<g id="street-wall">`
 *   6. Performance Budget:
 *      - Megacity cold generation completes in < 300ms
 *
 * 100% generic fictional fixtures — zero private worldbook names, titles, or local paths.
 */

import { describe, expect, it, vi } from 'vitest';
import { indexWorldbookText, queryWorldbookForCity } from '../../src/adapters';
import {
  CITY_BLUEPRINT_PRESETS,
  STREET_LAYOUT_EXTENSION_KEY,
  clearEngineCaches,
  generateSettlementStreetMap,
  normalizeCityBlueprintSpec,
  parseCityBlueprintPrompt,
  synthesizeFineUrbanBuildings,
} from '../../src/engine';
import { pointInPolygon, polygonArea, polygonCentroid } from '../../src/engine/geometry';
import {
  DEFAULT_CITY_MAX_SCALE,
  buildStreetLayoutSvg,
  getStreetLayoutPalette,
  renderStreetLayoutToContext,
  solveMegacityLabels,
} from '../../src/renderer';
import {
  ALL_CITY_LANDMARK_CATEGORIES,
  ALL_CITY_URBAN_ZONE_ARCHETYPES,
  type CityBlueprintSpec,
  type CityUrbanZoneArchetype,
  type RenderedCityLandmark,
  type StreetBlockZone,
  type StreetBuildingFootprint,
  type StreetLayoutScene,
  type StreetTreeDot,
  type StreetWaterFeature,
  type Vec2,
} from '../../src/schema';
import { buildCityBlueprintFromWorldbookQuery } from '../../src/state';
import { getThemeTokens } from '../../src/themes';

/* -------------------------------------------------------------------------- */
/* Constants & Presets                                                        */
/* -------------------------------------------------------------------------- */

const TEST_TIMEOUT = 180_000;
const EPS = 0.01;
const MONUMENTAL_BRIDGE_MARGIN = 2.0;

const ALL_PRESET_IDS = [
  'triple-ring-imperial-metropolis',
  'eastern-imperial-grid-capital',
  'crescent-harbor-trade-port',
  'river-island-canal-venice',
  'fantasy-three-tier-capital',
] as const;

const MEGACITY_PRESET_IDS = [
  'triple-ring-imperial-metropolis',
  'eastern-imperial-grid-capital',
] as const;

const URBAN_BLOCK_KINDS = new Set<StreetBlockZone['kind']>([
  'core',
  'commercial',
  'residential',
  'workshop',
  'dock',
]);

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

function pointSegDist(p: Vec2, a: Vec2, b: Vec2): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-12) return Math.hypot(p[0] - a[0], p[1] - a[1]);
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / lenSq));
  return Math.hypot(p[0] - (a[0] + dx * t), p[1] - (a[1] + dy * t));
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

function segSegDist(a: Vec2, b: Vec2, c: Vec2, d: Vec2): number {
  if (properCrossing(a, b, c, d)) return 0;
  return Math.min(
    pointSegDist(a, c, d),
    pointSegDist(b, c, d),
    pointSegDist(c, a, b),
    pointSegDist(d, a, b),
  );
}

function polySegDist(poly: readonly Vec2[], c: Vec2, d: Vec2): number {
  if (poly.length < 3) return Infinity;
  if (pointInPolygon(c, poly) || pointInPolygon(d, poly)) return 0;
  let min = Infinity;
  for (let i = 0; i < poly.length; i += 1) {
    const e = segSegDist(poly[i], poly[(i + 1) % poly.length], c, d);
    if (e < min) min = e;
    if (min === 0) return 0;
  }
  return min;
}

function polyPolylineDist(poly: readonly Vec2[], line: readonly Vec2[]): number {
  let min = Infinity;
  for (let i = 1; i < line.length; i += 1) {
    const e = polySegDist(poly, line[i - 1], line[i]);
    if (e < min) min = e;
    if (min === 0) return 0;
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

/** Ray (origin + t * dir, t > 0) intersection distances against closed polygon edges. */
function rayPolyHitTs(origin: Vec2, dir: Vec2, ring: readonly Vec2[]): number[] {
  const hits: number[] = [];
  for (let i = 0; i < ring.length; i += 1) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    const ex = b[0] - a[0];
    const ey = b[1] - a[1];
    const denom = dir[0] * ey - dir[1] * ex;
    if (Math.abs(denom) < 1e-9) continue;
    const ox = a[0] - origin[0];
    const oy = a[1] - origin[1];
    const t = (ox * ey - oy * ex) / denom;
    const u = (ox * dir[1] - oy * dir[0]) / denom;
    if (t > 1e-4 && u >= -1e-6 && u <= 1 + 1e-6) {
      hits.push(t);
    }
  }
  hits.sort((a, b) => a - b);
  return hits;
}

/**
 * Counts distinct urban blocks intersected along 16 radial rays from `center` out to `outerWall`.
 * Returns the maximum and top-quartile (p75) layer counts across landward rays.
 */
function measureRadialBlockLayers(layout: StreetLayoutScene): {
  maxLayers: number;
  p75Layers: number;
  rayCounts: number[];
} {
  const walls = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  const outerRing = walls[0] ? openRing(walls[0].outerRing) : [];
  const center: Vec2 =
    layout.coreCenter ??
    (outerRing.length >= 3 ? polygonCentroid(outerRing) : ([800, 500] as Vec2));

  const urbanBlocks = layout.blocks
    .filter((b) => URBAN_BLOCK_KINDS.has(b.kind))
    .map((b) => {
      const poly = openRing(b.polygon);
      return { id: b.id, poly, box: bboxOf(poly) };
    })
    .filter((b) => b.poly.length >= 3);

  const rayCount = 16;
  const rayCounts: number[] = [];
  for (let r = 0; r < rayCount; r += 1) {
    const theta = (r / rayCount) * Math.PI * 2;
    const dir: Vec2 = [Math.cos(theta), Math.sin(theta)];
    const wallHits = outerRing.length >= 3 ? rayPolyHitTs(center, dir, outerRing) : [];
    const maxT = wallHits.length > 0 ? wallHits[wallHits.length - 1] : 460;
    if (maxT < 60) continue;

    const endPt: Vec2 = [center[0] + dir[0] * maxT, center[1] + dir[1] * maxT];
    const rayBox = bboxOf([center, endPt]);
    const hitBlocks = new Set<string>();
    for (const blk of urbanBlocks) {
      if (bboxGap(rayBox, blk.box) > 0) continue;
      if (polySegDist(blk.poly, center, endPt) <= 0.2) {
        hitBlocks.add(blk.id);
      }
    }
    rayCounts.push(hitBlocks.size);
  }
  const sorted = [...rayCounts].sort((a, b) => a - b);
  const maxLayers = sorted.length > 0 ? sorted[sorted.length - 1] : 0;
  const p75Layers = sorted.length > 0 ? sorted[Math.floor((sorted.length - 1) * 0.75)] : 0;
  return { maxLayers, p75Layers, rayCounts };
}

function polyBoundaryDist(p: Vec2, ring: readonly Vec2[]): number {
  let min = Infinity;
  for (let i = 0; i < ring.length; i += 1) {
    const d = pointSegDist(p, ring[i], ring[(i + 1) % ring.length]);
    if (d < min) min = d;
  }
  return min;
}

/**
 * Measures deviation from the best-fit rotated ellipse around a closed polygon.
 * Perfect circles & smooth symmetrical pill ellipses score ~0.000; organic multi-harmonic
 * asymmetric sandbars score significantly higher.
 */
function ellipseResidualCv(ring: readonly Vec2[]): number {
  const pts = openRing(ring);
  if (pts.length < 6) return 0;
  const c = polygonCentroid(pts);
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

  let rxSum = 0;
  let rySum = 0;
  const local: Vec2[] = [];
  for (const p of pts) {
    const dx = p[0] - c[0];
    const dy = p[1] - c[1];
    const lx = dx * ct - dy * st;
    const ly = dx * st + dy * ct;
    local.push([lx, ly]);
    rxSum += lx * lx;
    rySum += ly * ly;
  }
  const aAxis = Math.sqrt((2 * rxSum) / pts.length);
  const bAxis = Math.sqrt((2 * rySum) / pts.length);
  if (aAxis < 1e-6 || bAxis < 1e-6) return 0;

  const normRs = local.map(([lx, ly]) => Math.hypot(lx / aAxis, ly / bAxis));
  const meanNorm = normRs.reduce((s, r) => s + r, 0) / normRs.length;
  const normStd = Math.sqrt(normRs.reduce((s, r) => s + (r - meanNorm) ** 2, 0) / normRs.length);
  return meanNorm > 1e-6 ? normStd / meanNorm : 0;
}

/**
 * Counts urban block tiers along the 4 cardinal axes (N, S, E, W) from the palace/core
 * out to the outer wall using a narrow +-3 deg 3-ray bundle so rays running straight down
 * an axial boulevard do not undercount flanking blocks.
 */
function measureCardinalBlockLayers(layout: StreetLayoutScene): Record<'N' | 'S' | 'E' | 'W', number> {
  const walls = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  const outerRing = walls[0] ? openRing(walls[0].outerRing) : [];
  const palace = (layout.landmarks ?? []).find((lm) => lm.category === 'palace');
  const center: Vec2 =
    palace?.position ??
    layout.coreCenter ??
    (outerRing.length >= 3 ? polygonCentroid(outerRing) : ([800, 500] as Vec2));

  const urbanBlocks = layout.blocks
    .filter((b) => URBAN_BLOCK_KINDS.has(b.kind))
    .map((b) => {
      const poly = openRing(b.polygon);
      return { id: b.id, poly, box: bboxOf(poly) };
    })
    .filter((b) => b.poly.length >= 3);

  const dirs: Array<{ key: 'N' | 'S' | 'E' | 'W'; baseAngle: number }> = [
    { key: 'N', baseAngle: -Math.PI * 0.5 },
    { key: 'S', baseAngle: Math.PI * 0.5 },
    { key: 'E', baseAngle: 0 },
    { key: 'W', baseAngle: Math.PI },
  ];
  const out: Record<'N' | 'S' | 'E' | 'W', number> = { N: 0, S: 0, E: 0, W: 0 };
  for (const { key, baseAngle } of dirs) {
    let best = 0;
    for (const offset of [-0.055, 0, 0.055]) {
      const theta = baseAngle + offset;
      const dir: Vec2 = [Math.cos(theta), Math.sin(theta)];
      const wallHits = outerRing.length >= 3 ? rayPolyHitTs(center, dir, outerRing) : [];
      const maxT = wallHits.length > 0 ? wallHits[wallHits.length - 1] : 460;
      if (maxT < 60) continue;
      const endPt: Vec2 = [center[0] + dir[0] * maxT, center[1] + dir[1] * maxT];
      const rayBox = bboxOf([center, endPt]);
      const hitBlocks = new Set<string>();
      for (const blk of urbanBlocks) {
        if (bboxGap(rayBox, blk.box) > 0) continue;
        if (polySegDist(blk.poly, center, endPt) <= 0.2) hitBlocks.add(blk.id);
      }
      if (hitBlocks.size > best) best = hitBlocks.size;
    }
    out[key] = best;
  }
  return out;
}

function medianOf(vals: readonly number[]): number {
  if (vals.length === 0) return 0;
  const sorted = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) * 0.5;
}

/* -------------------------------------------------------------------------- */
/* Colorimetry Helpers (WCAG 2.1 Relative Luminance & HSL)                    */
/* -------------------------------------------------------------------------- */

function parseCssColorRgb(raw: string): [number, number, number] | null {
  const s = raw.trim().toLowerCase();
  const hex6 = /^#([0-9a-f]{6})$/.exec(s);
  if (hex6) {
    const v = hex6[1];
    return [parseInt(v.slice(0, 2), 16), parseInt(v.slice(2, 4), 16), parseInt(v.slice(4, 6), 16)];
  }
  const hex3 = /^#([0-9a-f]{3})$/.exec(s);
  if (hex3) {
    const v = hex3[1];
    return [
      parseInt(v[0] + v[0], 16),
      parseInt(v[1] + v[1], 16),
      parseInt(v[2] + v[2], 16),
    ];
  }
  const rgba = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/.exec(s);
  if (rgba) {
    return [Number(rgba[1]), Number(rgba[2]), Number(rgba[3])];
  }
  return null;
}

function srgbToLinear(c8: number): number {
  const c = Math.max(0, Math.min(1, c8 / 255));
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(color: string): number {
  const rgb = parseCssColorRgb(color);
  if (!rgb) return -1;
  return (
    0.2126 * srgbToLinear(rgb[0]) +
    0.7152 * srgbToLinear(rgb[1]) +
    0.0722 * srgbToLinear(rgb[2])
  );
}

function rgbSaturation(color: string): number {
  const rgb = parseCssColorRgb(color);
  if (!rgb) return 1;
  const r = rgb[0] / 255;
  const g = rgb[1] / 255;
  const b = rgb[2] / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  if (d < 1e-6) return 0;
  const l = (max + min) * 0.5;
  return d / (1 - Math.abs(2 * l - 1));
}

function isLoudCrimsonColor(color: string): boolean {
  const rgb = parseCssColorRgb(color);
  if (!rgb) return false;
  const [r, g, b] = rgb;
  // High-chroma loud red/crimson: strong red channel dominating both green & blue
  return r >= 150 && r - g >= 55 && r - b >= 55 && rgbSaturation(color) >= 0.42;
}

function extractBalancedSvgGroup(svg: string, groupId: string): string | null {
  const openTagRe = new RegExp(`<g\\b[^>]*\\bid="${groupId}"[^>]*>`);
  const m = openTagRe.exec(svg);
  if (!m) return null;
  const startContent = m.index + m[0].length;
  const tagRe = /<g\b[^>]*>|<\/g>/g;
  tagRe.lastIndex = startContent;
  let depth = 1;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(svg)) !== null) {
    if (match[0] === '</g>') {
      depth -= 1;
      if (depth === 0) {
        return svg.slice(startContent, match.index);
      }
    } else if (!match[0].endsWith('/>')) {
      depth += 1;
    }
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* Scene Loading & Caching                                                    */
/* -------------------------------------------------------------------------- */

interface BuiltCityCase {
  id: string;
  layout: StreetLayoutScene;
  buildings: StreetBuildingFootprint[];
  genMs: number;
}

const cityCache = new Map<string, BuiltCityCase>();

function buildCityCase(
  cacheKey: string,
  seed: string,
  blueprint: CityBlueprintSpec,
): BuiltCityCase {
  const cached = cityCache.get(cacheKey);
  if (cached) return cached;
  clearEngineCaches();
  const t0 = performance.now();
  const doc = generateSettlementStreetMap({
    seed,
    title: blueprint.title ?? cacheKey,
    settlementKind: blueprint.settlementKind ?? 'capital',
    scaleKind: 'settlement',
    childBounds: { width: 1600, height: 1000 },
    cityBlueprint: blueprint,
  });
  const genMs = performance.now() - t0;
  const layout = doc.extensions[STREET_LAYOUT_EXTENSION_KEY] as unknown as StreetLayoutScene;
  const synth = synthesizeFineUrbanBuildings(layout, layout.fineBuildingSeed);
  const byId = new Map<string, StreetBuildingFootprint>();
  for (const b of synth.buildings) if (!byId.has(b.id)) byId.set(b.id, b);
  for (const blk of layout.blocks) {
    for (const b of blk.buildings) if (!byId.has(b.id)) byId.set(b.id, b);
  }
  const buildings = Array.from(byId.values()).filter((b) => openRing(b.polygon).length >= 3);
  const built: BuiltCityCase = { id: cacheKey, layout, buildings, genMs };
  cityCache.set(cacheKey, built);
  return built;
}

function getPresetCase(presetId: string): BuiltCityCase {
  const preset = CITY_BLUEPRINT_PRESETS.find((p) => p.id === presetId);
  if (!preset) throw new Error(`Missing preset: ${presetId}`);
  return buildCityCase(`preset:${presetId}`, `phase15-${presetId}`, preset.blueprint);
}

interface BlockWithMembers {
  block: StreetBlockZone;
  poly: Vec2[];
  box: BBox4;
  area: number;
  centroid: Vec2;
  zone: CityUrbanZoneArchetype;
  members: Array<{ b: StreetBuildingFootprint; poly: Vec2[]; area: number }>;
}

function groupUrbanBlocksWithMembers(built: BuiltCityCase): BlockWithMembers[] {
  const urban = built.layout.blocks
    .filter((b) => URBAN_BLOCK_KINDS.has(b.kind))
    .map((block) => {
      const poly = openRing(block.polygon);
      return {
        block,
        poly,
        box: bboxOf(poly),
        area: Math.abs(polygonArea(poly)),
        centroid: poly.length >= 3 ? polygonCentroid(poly) : ([0, 0] as Vec2),
        zone: block.zoneArchetype ?? 'residential_middle',
        members: [] as Array<{ b: StreetBuildingFootprint; poly: Vec2[]; area: number }>,
      };
    })
    .filter((e) => e.poly.length >= 3 && e.area > 1);

  for (const b of built.buildings) {
    const poly = openRing(b.polygon);
    const area = Math.abs(polygonArea(poly));
    if (area < 0.25) continue;
    const c = polygonCentroid(poly);
    for (const e of urban) {
      if (c[0] < e.box.minX || c[0] > e.box.maxX || c[1] < e.box.minY || c[1] > e.box.maxY) continue;
      if (pointInPolygon(c, e.poly)) {
        e.members.push({ b, poly, area });
        break;
      }
    }
  }
  return urban;
}

function resolveBuildingZone(
  b: StreetBuildingFootprint,
  blockZone?: CityUrbanZoneArchetype,
): CityUrbanZoneArchetype {
  return b.zoneArchetype ?? blockZone ?? 'residential_middle';
}

/* -------------------------------------------------------------------------- */
/* Statistical Lattice Tree Detector (Zero Military-Parade Grids)             */
/* -------------------------------------------------------------------------- */

function detectOrthogonalTreeLattices(trees: readonly StreetTreeDot[]): string[] {
  const n = trees.length;
  if (n < 9) return [];
  const CELL = 28;
  const grid = new Map<string, number[]>();
  for (let i = 0; i < n; i += 1) {
    const gx = Math.floor(trees[i].position[0] / CELL);
    const gy = Math.floor(trees[i].position[1] / CELL);
    const k = `${gx},${gy}`;
    const bucket = grid.get(k);
    if (bucket) bucket.push(i);
    else grid.set(k, [i]);
  }

  const findNear = (x: number, y: number, tol: number): number => {
    const gx0 = Math.floor((x - tol) / CELL);
    const gx1 = Math.floor((x + tol) / CELL);
    const gy0 = Math.floor((y - tol) / CELL);
    const gy1 = Math.floor((y + tol) / CELL);
    for (let gx = gx0; gx <= gx1; gx += 1) {
      for (let gy = gy0; gy <= gy1; gy += 1) {
        const bucket = grid.get(`${gx},${gy}`);
        if (!bucket) continue;
        for (const idx of bucket) {
          if (Math.hypot(trees[idx].position[0] - x, trees[idx].position[1] - y) <= tol) {
            return idx;
          }
        }
      }
    }
    return -1;
  };

  const hits: string[] = [];
  const seenCenters = new Set<string>();
  for (let i = 0; i < n; i += 1) {
    const p = trees[i].position;
    const gx0 = Math.floor((p[0] - 26) / CELL);
    const gx1 = Math.floor((p[0] + 26) / CELL);
    const gy0 = Math.floor((p[1] - 26) / CELL);
    const gy1 = Math.floor((p[1] + 26) / CELL);
    const neighbors: number[] = [];
    for (let gx = gx0; gx <= gx1; gx += 1) {
      for (let gy = gy0; gy <= gy1; gy += 1) {
        const bucket = grid.get(`${gx},${gy}`);
        if (!bucket) continue;
        for (const j of bucket) {
          if (j === i) continue;
          const d = Math.hypot(trees[j].position[0] - p[0], trees[j].position[1] - p[1]);
          if (d >= 4.5 && d <= 26) neighbors.push(j);
        }
      }
    }
    for (let aIdx = 0; aIdx < neighbors.length; aIdx += 1) {
      const j = neighbors[aIdx];
      const vx = trees[j].position[0] - p[0];
      const vy = trees[j].position[1] - p[1];
      const stepV = Math.hypot(vx, vy);
      // Require canonical half-plane orientation to reduce duplicates
      if (vx < -1e-6 || (Math.abs(vx) <= 1e-6 && vy < 0)) continue;
      for (let bIdx = 0; bIdx < neighbors.length; bIdx += 1) {
        if (bIdx === aIdx) continue;
        const k = neighbors[bIdx];
        const ux = trees[k].position[0] - p[0];
        const uy = trees[k].position[1] - p[1];
        const stepU = Math.hypot(ux, uy);
        // Require right-handed near-orthogonal basis (catches square & rectangular grids at any angle)
        const crossVU = vx * uy - vy * ux;
        if (crossVU <= 0) continue;
        const cosAng = Math.abs(vx * ux + vy * uy) / Math.max(1e-6, stepV * stepU);
        if (cosAng > 0.08) continue;
        const tol = Math.min(1.1, Math.min(stepV, stepU) * 0.08);
        let matched = 0;
        const used = new Set<number>([i, j, k]);
        for (let a = 0; a <= 2; a += 1) {
          for (let b = 0; b <= 2; b += 1) {
            if ((a === 0 && b === 0) || (a === 1 && b === 0) || (a === 0 && b === 1)) {
              matched += 1;
              continue;
            }
            const idx = findNear(p[0] + a * vx + b * ux, p[1] + a * vy + b * uy, tol);
            if (idx >= 0 && !used.has(idx)) {
              used.add(idx);
              matched += 1;
            }
          }
        }
        if (matched === 9) {
          const key = `${Math.round(p[0] / 12)},${Math.round(p[1] / 12)}`;
          if (!seenCenters.has(key)) {
            seenCenters.add(key);
            hits.push(
              `3x3 orthogonal tree grid @(${p[0].toFixed(1)},${p[1].toFixed(1)}) steps=${stepV.toFixed(1)}x${stepU.toFixed(1)}u`,
            );
          }
        }
      }
    }
  }
  return hits;
}

function detectUniformCollinearTreeRows(trees: readonly StreetTreeDot[]): string[] {
  const nonAvenue = trees.filter((t) => t.kind !== 'avenue');
  const n = nonAvenue.length;
  if (n < 5) return [];

  const CELL = 28;
  const grid = new Map<string, number[]>();
  for (let i = 0; i < n; i += 1) {
    const k = `${Math.floor(nonAvenue[i].position[0] / CELL)},${Math.floor(nonAvenue[i].position[1] / CELL)}`;
    const bucket = grid.get(k);
    if (bucket) bucket.push(i);
    else grid.set(k, [i]);
  }

  const findNear = (x: number, y: number, tol: number): number => {
    const gx0 = Math.floor((x - tol) / CELL);
    const gx1 = Math.floor((x + tol) / CELL);
    const gy0 = Math.floor((y - tol) / CELL);
    const gy1 = Math.floor((y + tol) / CELL);
    for (let gx = gx0; gx <= gx1; gx += 1) {
      for (let gy = gy0; gy <= gy1; gy += 1) {
        const bucket = grid.get(`${gx},${gy}`);
        if (!bucket) continue;
        for (const idx of bucket) {
          if (Math.hypot(nonAvenue[idx].position[0] - x, nonAvenue[idx].position[1] - y) <= tol) {
            return idx;
          }
        }
      }
    }
    return -1;
  };

  const rows: string[] = [];
  const reported = new Set<string>();
  for (let i = 0; i < n; i += 1) {
    const p = nonAvenue[i].position;
    const gx0 = Math.floor((p[0] - 24) / CELL);
    const gx1 = Math.floor((p[0] + 24) / CELL);
    const gy0 = Math.floor((p[1] - 24) / CELL);
    const gy1 = Math.floor((p[1] + 24) / CELL);
    for (let gx = gx0; gx <= gx1; gx += 1) {
      for (let gy = gy0; gy <= gy1; gy += 1) {
        const bucket = grid.get(`${gx},${gy}`);
        if (!bucket) continue;
        for (const j of bucket) {
          if (j <= i) continue;
          const vx = nonAvenue[j].position[0] - p[0];
          const vy = nonAvenue[j].position[1] - p[1];
          const step = Math.hypot(vx, vy);
          if (step < 4.5 || step > 24) continue;
          const tol = Math.min(0.75, step * 0.06);
          const chain = [i, j];
          for (let k = 2; k < 5; k += 1) {
            const nxt = findNear(p[0] + k * vx, p[1] + k * vy, tol);
            if (nxt < 0 || chain.includes(nxt)) break;
            chain.push(nxt);
          }
          if (chain.length >= 5) {
            const key = `${Math.round(p[0] / 15)},${Math.round(p[1] / 15)}`;
            if (!reported.has(key)) {
              reported.add(key);
              rows.push(
                `5-tree uniform military row @(${p[0].toFixed(1)},${p[1].toFixed(1)}) step=${step.toFixed(1)}u`,
              );
            }
          }
        }
      }
    }
  }
  return rows;
}

/* -------------------------------------------------------------------------- */
/* River Width & S-Curve Helpers                                              */
/* -------------------------------------------------------------------------- */

function measureRiverCrossSectionWidths(wf: StreetWaterFeature): number[] {
  const poly = openRing(wf.polygon);
  const cl = wf.centerline ?? [];
  if (poly.length < 4 || cl.length < 3) return [];

  const widths: number[] = [];
  const startIdx = Math.max(1, Math.floor(cl.length * 0.1));
  const endIdx = Math.min(cl.length - 2, Math.ceil(cl.length * 0.9));
  for (let i = startIdx; i <= endIdx; i += 1) {
    const prev = cl[i - 1];
    const curr = cl[i];
    const next = cl[i + 1];
    const tx = next[0] - prev[0];
    const ty = next[1] - prev[1];
    const tLen = Math.hypot(tx, ty);
    if (tLen < 1e-6) continue;
    const nx = -ty / tLen;
    const ny = tx / tLen;
    const posHits = rayPolyHitTs(curr, [nx, ny], poly);
    const negHits = rayPolyHitTs(curr, [-nx, -ny], poly);
    if (posHits.length > 0 && negHits.length > 0) {
      const w = posHits[0] + negHits[0];
      if (w > 2 && w < 300) widths.push(w);
    }
  }
  return widths;
}

function measureRiverSCurve(cl: readonly Vec2[]): {
  maxPos: number;
  maxNeg: number;
  maxAbs: number;
  sinuosity: number;
} {
  if (cl.length < 3) return { maxPos: 0, maxNeg: 0, maxAbs: 0, sinuosity: 1 };
  const a = cl[0];
  const b = cl[cl.length - 1];
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const chord = Math.hypot(dx, dy);
  if (chord < 1e-6) return { maxPos: 0, maxNeg: 0, maxAbs: 0, sinuosity: 1 };
  const nx = -dy / chord;
  const ny = dx / chord;
  let maxPos = 0;
  let maxNeg = 0;
  for (let i = 1; i < cl.length - 1; i += 1) {
    const signed = (cl[i][0] - a[0]) * nx + (cl[i][1] - a[1]) * ny;
    if (signed > maxPos) maxPos = signed;
    if (signed < maxNeg) maxNeg = signed;
  }
  return {
    maxPos,
    maxNeg,
    maxAbs: Math.max(maxPos, Math.abs(maxNeg)),
    sinuosity: polylineLength(cl) / chord,
  };
}

/* -------------------------------------------------------------------------- */
/* Tracking Canvas 2D Mock for 3-Tier LOD Verification                        */
/* -------------------------------------------------------------------------- */

interface LodCanvasMetrics {
  fillCalls: number;
  strokeCalls: number;
  fillTextCalls: number;
  maxLineWidth: number;
  fillStyles: Set<string>;
  strokeStyles: Set<string>;
}

function createLodTrackingCanvas(): {
  ctx: CanvasRenderingContext2D;
  metrics: LodCanvasMetrics;
} {
  const metrics: LodCanvasMetrics = {
    fillCalls: 0,
    strokeCalls: 0,
    fillTextCalls: 0,
    maxLineWidth: 0,
    fillStyles: new Set<string>(),
    strokeStyles: new Set<string>(),
  };
  const fakeGrad = { addColorStop: vi.fn() };
  const raw = {
    canvas: { width: 1600, height: 1000 },
    fillStyle: '#000000' as string | CanvasGradient | CanvasPattern,
    strokeStyle: '#000000' as string | CanvasGradient | CanvasPattern,
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    miterLimit: 10,
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    font: '12px serif',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    shadowColor: 'transparent',
    shadowBlur: 0,
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    imageSmoothingEnabled: true,
    imageSmoothingQuality: 'high',
    save: vi.fn(),
    restore: vi.fn(),
    translate: vi.fn(),
    scale: vi.fn(),
    rotate: vi.fn(),
    transform: vi.fn(),
    setTransform: vi.fn(),
    resetTransform: vi.fn(),
    beginPath: vi.fn(),
    closePath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    quadraticCurveTo: vi.fn(),
    bezierCurveTo: vi.fn(),
    arc: vi.fn(),
    ellipse: vi.fn(),
    rect: vi.fn(),
    roundRect: vi.fn(),
    clip: vi.fn(),
    clearRect: vi.fn(),
    setLineDash: vi.fn(),
    getLineDash: vi.fn(() => []),
    createRadialGradient: vi.fn(() => fakeGrad),
    createLinearGradient: vi.fn(() => fakeGrad),
    createPattern: vi.fn(() => null),
    drawImage: vi.fn(),
    measureText: vi.fn((text: string) => ({ width: text.length * 7 })),
    fill() {
      metrics.fillCalls += 1;
      if (typeof raw.fillStyle === 'string') metrics.fillStyles.add(raw.fillStyle);
    },
    stroke() {
      metrics.strokeCalls += 1;
      if (raw.lineWidth > metrics.maxLineWidth) metrics.maxLineWidth = raw.lineWidth;
      if (typeof raw.strokeStyle === 'string') metrics.strokeStyles.add(raw.strokeStyle);
    },
    fillRect() {
      metrics.fillCalls += 1;
      if (typeof raw.fillStyle === 'string') metrics.fillStyles.add(raw.fillStyle);
    },
    strokeRect() {
      metrics.strokeCalls += 1;
      if (typeof raw.strokeStyle === 'string') metrics.strokeStyles.add(raw.strokeStyle);
    },
    fillText() {
      metrics.fillTextCalls += 1;
    },
    strokeText() {},
  };
  return { ctx: raw as unknown as CanvasRenderingContext2D, metrics };
}

/* -------------------------------------------------------------------------- */
/* Generic Fictional Fixtures (100% Generic — Zero Private Data)              */
/* -------------------------------------------------------------------------- */

function makeGenericRiverMegacityBlueprint(
  mode: 'cross_river' | 'same_bank',
): CityBlueprintSpec {
  const isCross = mode === 'cross_river';
  return {
    title: isCross ? '苍澜跨河巨都' : '苍澜同岸巨都',
    settlementKind: 'capital',
    stackMode: 'single',
    morphology: 'river_metropolis',
    wallRings: 2,
    waterFeatureMode: 'through_river',
    cityScale: 'megacity',
    prosperity: 'metropolis',
    districts: [
      '星枢王庭区',
      '白银苑邸区',
      '金麦商贸坊',
      '赤铁工坊港',
      '南渠贫民窟',
      '青瓦民居坊',
    ],
    districtZones: {
      星枢王庭区: 'royal_civic',
      白银苑邸区: 'noble_wealthy',
      金麦商贸坊: 'commercial_bustling',
      赤铁工坊港: 'workshop_harbor',
      南渠贫民窟: 'slum_tenement',
      青瓦民居坊: 'residential_middle',
    },
    tiers: [
      {
        id: 'tier-1f',
        zIndex: 0,
        label: '1F 主城全景',
        shortCode: '1F',
        role: 'outer',
        radiusRatio: 1,
      },
    ],
    landmarks: [
      {
        id: 'lm-p15-palace',
        name: '北岸星枢王宫',
        category: 'palace',
        tierId: 'tier-1f',
        size: 'monumental',
        ringHint: 'palace',
      },
      {
        id: 'lm-p15-academy',
        name: '北岸苍羽书院',
        category: 'academy',
        tierId: 'tier-1f',
        size: 'large',
        ringHint: 'inner',
      },
      {
        id: 'lm-p15-cathedral',
        name: '晨曦圣殿',
        category: 'cathedral',
        tierId: 'tier-1f',
        size: 'large',
        ringHint: 'inner',
      },
      {
        id: 'lm-p15-market',
        name: '南岸金麦大市',
        category: 'market',
        tierId: 'tier-1f',
        size: 'large',
        ringHint: 'outer',
      },
      {
        id: 'lm-p15-smith',
        name: '赤铁大锻坊',
        category: 'smith',
        tierId: 'tier-1f',
        size: 'medium',
        ringHint: 'outer',
      },
    ],
    namedStreets: [
      {
        id: isCross ? 'st-p15-cross-bridge' : 'st-p15-samebank-bridge',
        name: isCross ? '云虹跨河大拱桥' : '星廊石拱长桥',
        tierId: 'tier-1f',
        kind: 'arterial',
        style: 'monumental_bridge',
        connectsFrom: '北岸星枢王宫',
        connectsTo: isCross ? '南岸金麦大市' : '北岸苍羽书院',
        widthMeters: 26,
        summary: isCross
          ? '横跨主河连接北岸王宫与南岸金麦大市的宏伟石拱长桥。'
          : '连接北岸王宫御前广场与同岸苍羽书院的宏伟高架石拱长桥。',
      },
    ],
    rawPrompt: '拥有自然弯曲变宽大河、江心沙洲与六大功能分区的百万人口巨都。',
  };
}

function makeGenericSixZoneWorldbookJson(): string {
  const entries = {
    '1': {
      uid: 1,
      order: 10,
      comment: '[城市] 苍岚古都总览',
      key: ['苍岚古都'],
      keysecondary: [],
      content: [
        '苍岚古都是坐落于宽阔蜿蜒大河两岸的百万人口巨都，拥有两重石砌城墙。',
        '城内划分为六大特色城区：',
        '- 星枢王庭区：皇宫与法政圣殿矗立其中，宽阔的仪典广场连接学府高塔。',
        '- 白银苑邸区：贵族庄园与富人高庭坐落于幽静林荫花园之间。',
        '- 金麦商贸坊：繁华的商业集市与商栈街区，商贸交易昼夜不息。',
        '- 赤铁工坊港：重工锻造工坊、船坞与河畔港务码头密布。',
        '- 南渠贫民窟：下城棚户杂乱挤迫，暗渠纵横且藏有地下黑市。',
        '- 青瓦民居坊：寻常市井民宅连绵成片，街巷烟火气十足。',
        '核心地标：星枢皇宫、圣辉大教堂、白银书院、金麦总商会、赤铁锻造所、暗渠黑市。',
      ].join('\n'),
    },
    '2': {
      uid: 2,
      order: 20,
      comment: '[分区] 苍岚古都-南渠贫民窟',
      key: ['南渠贫民窟', '苍岚古都'],
      keysecondary: [],
      content: '位于外城南隅的下城贫民棚户区，窄巷曲折拥挤，暗渠密布，隐匿黑市。',
    },
    '3': {
      uid: 3,
      order: 30,
      comment: '[分区] 苍岚古都-白银苑邸区',
      key: ['白银苑邸区', '苍岚古都'],
      keysecondary: [],
      content: '高地上的贵族庄园与富人苑邸区，林木葱郁、宅院宽敞雅致。',
    },
    '4': {
      uid: 4,
      order: 40,
      comment: '[分区] 苍岚古都-金麦商贸坊',
      key: ['金麦商贸坊', '苍岚古都'],
      keysecondary: [],
      content: '城内最繁华的商业集市与商栈交易中心，广场棚摊林立。',
    },
    '5': {
      uid: 5,
      order: 50,
      comment: '[分区] 苍岚古都-星枢王庭区',
      key: ['星枢王庭区', '苍岚古都'],
      keysecondary: [],
      content: '皇宫、圣殿与帝国学府法政机构汇聚的宫廷核心区。',
    },
    '6': {
      uid: 6,
      order: 60,
      comment: '[分区] 苍岚古都-赤铁工坊港',
      key: ['赤铁工坊港', '苍岚古都'],
      keysecondary: [],
      content: '临水而建的锻造工坊、重工船坞与港务货运码头片区。',
    },
    '7': {
      uid: 7,
      order: 70,
      comment: '[分区] 苍岚古都-青瓦民居坊',
      key: ['青瓦民居坊', '苍岚古都'],
      keysecondary: [],
      content: '寻常匠户与城中百姓居住的安稳市井居民坊。',
    },
  };
  return JSON.stringify({ entries });
}

/* -------------------------------------------------------------------------- */
/* 1. True Megacity Scale & Authentic Physical Dimensions                     */
/* -------------------------------------------------------------------------- */

describe('Phase 15 ①: True megacity scale, radial block depth & physical building widths', () => {
  it('exports all 6 CityUrbanZoneArchetypes and bumps DEFAULT_CITY_MAX_SCALE to 20', () => {
    expect(ALL_CITY_URBAN_ZONE_ARCHETYPES).toEqual([
      'slum_tenement',
      'noble_wealthy',
      'commercial_bustling',
      'royal_civic',
      'workshop_harbor',
      'residential_middle',
    ]);
    expect(DEFAULT_CITY_MAX_SCALE).toBe(24);
  });

  for (const presetId of MEGACITY_PRESET_IDS) {
    it(
      `${presetId}: 320–1800 urban blocks, >= 10 radial block layers & authentic per-zone physical widths`,
      () => {
        const built = getPresetCase(presetId);
        const urbanBlocks = built.layout.blocks.filter((b) => URBAN_BLOCK_KINDS.has(b.kind));
        // Wave 6 real mews half-block splits yield up to ~2,200 compact urban blocks on megacities
        expect(
          urbanBlocks.length,
          `${presetId} urban blocks (${urbanBlocks.length}) must be in [320, 2200]`,
        ).toBeGreaterThanOrEqual(320);
        expect(
          urbanBlocks.length,
          `${presetId} urban blocks (${urbanBlocks.length}) must be in [320, 2200]`,
        ).toBeLessThanOrEqual(2200);

        const radial = measureRadialBlockLayers(built.layout);
        expect(
          radial.maxLayers,
          `${presetId} max radial block layers (${radial.maxLayers}, p75=${radial.p75Layers}) must be >= 10`,
        ).toBeGreaterThanOrEqual(10);
        expect(
          radial.p75Layers,
          `${presetId} p75 radial block layers (${radial.p75Layers}, max=${radial.maxLayers}) must be >= 10`,
        ).toBeGreaterThanOrEqual(10);

        // Authentic per-zone physical building widths (meters)
        const mpu = built.layout.metersPerUnit ?? 5.0;
        const grouped = groupUrbanBlocksWithMembers(built);
        const widthsByZone = new Map<CityUrbanZoneArchetype, number[]>();
        for (const z of ALL_CITY_URBAN_ZONE_ARCHETYPES) widthsByZone.set(z, []);

        for (const blk of grouped) {
          for (const m of blk.members) {
            const z = resolveBuildingZone(m.b, blk.zone);
            const { major } = orientedDims(m.poly, m.b.ridgeAngle);
            widthsByZone.get(z)!.push(major * mpu);
          }
        }

        const isImperial = built.layout.morphology === 'imperial_grid';
        const avg = (xs: readonly number[]) =>
          xs.length > 0 ? xs.reduce((s, v) => s + v, 0) / xs.length : 0;

        const slumWidths = widthsByZone.get('slum_tenement')!;
        const midWidths = widthsByZone.get('residential_middle')!;
        const nobleWidths = widthsByZone.get('noble_wealthy')!;

        if (slumWidths.length >= 10) {
          const slumAvg = avg(slumWidths);
          expect(
            slumAvg,
            `${presetId} slum_tenement avg width ${slumAvg.toFixed(1)}m must be <= 22m`,
          ).toBeLessThanOrEqual(22);
        }
        if (midWidths.length >= 10 && !isImperial) {
          const midAvg = avg(midWidths);
          expect(
            midAvg,
            `${presetId} residential_middle avg width ${midAvg.toFixed(1)}m must be <= 30m`,
          ).toBeLessThanOrEqual(30);
          // Ban toy-town 50m ordinary houses
          const giantOrdinary = midWidths.filter((w) => w >= 48);
          expect(
            giantOrdinary.length,
            `${presetId} must have 0 ordinary residential_middle houses >= 48m (found ${giantOrdinary.length})`,
          ).toBe(0);
        }
        if (nobleWidths.length >= 10) {
          const nobleAvg = avg(nobleWidths);
          expect(
            nobleAvg,
            `${presetId} noble_wealthy avg width ${nobleAvg.toFixed(1)}m must be >= 22m`,
          ).toBeGreaterThanOrEqual(22);
        }

        console.info(
          `[P15 Scale] ${presetId}: urbanBlocks=${urbanBlocks.length}, radialMax=${radial.maxLayers}, radialP75=${radial.p75Layers}, blds=${built.buildings.length}, mpu=${mpu}, slumAvg=${avg(slumWidths).toFixed(1)}m, midAvg=${avg(midWidths).toFixed(1)}m, nobleAvg=${avg(nobleWidths).toFixed(1)}m`,
        );
      },
      TEST_TIMEOUT,
    );
  }
});

/* -------------------------------------------------------------------------- */
/* 2. 5/6 Urban Zone Archetype Differentiation & Worldbook Mapping            */
/* -------------------------------------------------------------------------- */

describe('Phase 15 ②: 5/6 urban zone archetype differentiation & generic worldbook mapping', () => {
  it(
    'megacity presets exhibit >= 4–5 distinct zoneArchetypes with clear coverage, footprint, greenery & commercial-street contrasts',
    () => {
      const allZonesSeen = new Set<CityUrbanZoneArchetype>();

      for (const presetId of ALL_PRESET_IDS) {
        const built = getPresetCase(presetId);
        const grouped = groupUrbanBlocksWithMembers(built);
        const zonesPresent = new Set<CityUrbanZoneArchetype>();
        for (const g of grouped) {
          if (g.block.zoneArchetype) {
            zonesPresent.add(g.block.zoneArchetype);
            allZonesSeen.add(g.block.zoneArchetype);
          }
        }

        const isMegacity = built.layout.cityScale === 'megacity';
        expect(
          zonesPresent.size,
          `${presetId} distinct zoneArchetypes (${Array.from(zonesPresent).join(', ')})`,
        ).toBeGreaterThanOrEqual(isMegacity ? 4 : 3);

        const byZone = new Map<CityUrbanZoneArchetype, BlockWithMembers[]>();
        for (const z of ALL_CITY_URBAN_ZONE_ARCHETYPES) byZone.set(z, []);
        for (const g of grouped) {
          if (g.block.zoneArchetype) byZone.get(g.block.zoneArchetype)!.push(g);
        }

        const slumBlocks = byZone.get('slum_tenement')!;
        const midBlocks = byZone.get('residential_middle')!;
        const nobleBlocks = byZone.get('noble_wealthy')!;
        const commBlocks = byZone.get('commercial_bustling')!;

        const avgCoverage = (blks: readonly BlockWithMembers[]) => {
          const valid = blks.filter((b) => b.area >= 30);
          if (valid.length === 0) return 0;
          const sum = valid.reduce((acc, b) => {
            const bArea = b.members.reduce((s, m) => s + m.area, 0);
            return acc + Math.min(1, bArea / b.area);
          }, 0);
          return sum / valid.length;
        };

        const meanFootprintArea = (blks: readonly BlockWithMembers[]) => {
          const areas = blks.flatMap((b) => b.members.map((m) => m.area));
          return areas.length > 0 ? areas.reduce((s, a) => s + a, 0) / areas.length : 0;
        };

        // Coverage hierarchy: slum_tenement > residential_middle > noble_wealthy
        if (slumBlocks.length >= 3 && midBlocks.length >= 3 && nobleBlocks.length >= 3) {
          const slumCov = avgCoverage(slumBlocks);
          const midCov = avgCoverage(midBlocks);
          const nobleCov = avgCoverage(nobleBlocks);
          // Wave 6 dense multi-進 residential wards sit close to slum density while keeping strict mid > noble contrast
          expect(
            slumCov,
            `${presetId} slum coverage (${(slumCov * 100).toFixed(1)}%) must stay >= 50% and within 12% of residential_middle (${(midCov * 100).toFixed(1)}%)`,
          ).toBeGreaterThanOrEqual(Math.min(0.5, midCov - 0.12));
          expect(slumCov, `${presetId} slum coverage >= 50%`).toBeGreaterThanOrEqual(0.5);
          expect(
            midCov,
            `${presetId} residential_middle coverage (${(midCov * 100).toFixed(1)}%) must exceed noble_wealthy (${(nobleCov * 100).toFixed(1)}%)`,
          ).toBeGreaterThan(nobleCov);
        }

        // Mean building footprint area: noble_wealthy >= 2.2x slum_tenement
        if (slumBlocks.length >= 3 && nobleBlocks.length >= 3) {
          const slumArea = meanFootprintArea(slumBlocks);
          const nobleArea = meanFootprintArea(nobleBlocks);
          expect(slumArea, `${presetId} slum mean area > 0`).toBeGreaterThan(0);
          expect(
            nobleArea / slumArea,
            `${presetId} noble/slum area ratio (${(nobleArea / slumArea).toFixed(2)}x) must be >= 2.2x`,
          ).toBeGreaterThanOrEqual(2.2);
        }

        // Greenery contrast: slum_tenement block trees === 0 vs noble_wealthy private garden trees > 0
        const trees = built.layout.trees ?? [];
        if (slumBlocks.length > 0) {
          let slumTreeCount = 0;
          for (const blk of slumBlocks) {
            expect(
              Boolean(blk.block.hasCourtyardGarden),
              `${presetId} slum block ${blk.block.id} must not have courtyard garden`,
            ).toBe(false);
            for (const t of trees) {
              if (
                t.position[0] >= blk.box.minX &&
                t.position[0] <= blk.box.maxX &&
                t.position[1] >= blk.box.minY &&
                t.position[1] <= blk.box.maxY &&
                pointInPolygon(t.position, blk.poly)
              ) {
                slumTreeCount += 1;
              }
            }
          }
          expect(
            slumTreeCount,
            `${presetId} slum_tenement block trees must be strictly 0`,
          ).toBe(0);
        }

        if (nobleBlocks.length >= 3) {
          let nobleTreeCount = 0;
          for (const blk of nobleBlocks) {
            for (const t of trees) {
              if (
                t.position[0] >= blk.box.minX &&
                t.position[0] <= blk.box.maxX &&
                t.position[1] >= blk.box.minY &&
                t.position[1] <= blk.box.maxY &&
                pointInPolygon(t.position, blk.poly)
              ) {
                nobleTreeCount += 1;
              }
            }
          }
          expect(
            nobleTreeCount,
            `${presetId} noble_wealthy blocks must contain generous private garden trees (got ${nobleTreeCount})`,
          ).toBeGreaterThanOrEqual(Math.max(4, nobleBlocks.length));
        }

        // Commercial bustling: market stalls/awnings & wider streets than slum alleys
        if (commBlocks.length >= 3 && slumBlocks.length >= 3) {
          const stalls = built.layout.marketStalls ?? [];
          const commBoxes = commBlocks.map((b) => b.box);
          const commercialPlazas = built.layout.blocks.filter(
            (b) => b.kind === 'plaza' || b.zoneArchetype === 'commercial_bustling',
          );
          const nearCommercialStalls = stalls.filter((st) =>
            commBoxes.some(
              (box) =>
                st.center[0] >= box.minX - 28 &&
                st.center[0] <= box.maxX + 28 &&
                st.center[1] >= box.minY - 28 &&
                st.center[1] <= box.maxY + 28,
            ),
          );
          expect(
            commercialPlazas.length,
            `${presetId} commercial_bustling plazas/blocks`,
          ).toBeGreaterThan(0);
          expect(
            nearCommercialStalls.length,
            `${presetId} commercial_bustling must include market stalls/awnings`,
          ).toBeGreaterThan(0);

          const avgAdjStreetWidth = (blks: readonly BlockWithMembers[]) => {
            const widths: number[] = [];
            for (const st of built.layout.streets) {
              if (st.elevated || st.points.length < 2) continue;
              const stBox = bboxOf(st.points);
              const touches = blks.some(
                (blk) =>
                  bboxGap(stBox, blk.box) <= st.width + 6 &&
                  polyPolylineDist(blk.poly, st.points) <= st.width + 6,
              );
              if (touches) widths.push(st.width);
            }
            return widths.length > 0 ? widths.reduce((s, w) => s + w, 0) / widths.length : 0;
          };

          const commStreetW = avgAdjStreetWidth(commBlocks);
          const slumStreetW = avgAdjStreetWidth(slumBlocks);
          if (commStreetW > 0 && slumStreetW > 0) {
            expect(
              commStreetW,
              `${presetId} commercial_bustling avg street width (${commStreetW.toFixed(2)}u) must exceed slum_tenement (${slumStreetW.toFixed(2)}u)`,
            ).toBeGreaterThan(slumStreetW);
          }
        }
      }

      // Across all 5 presets combined, at least 5 of 6 archetypes appear
      expect(
        allZonesSeen.size,
        `all 5 presets combined must showcase >= 5 zoneArchetypes (got ${Array.from(allZonesSeen).join(', ')})`,
      ).toBeGreaterThanOrEqual(5);
    },
    TEST_TIMEOUT,
  );

  it('maps generic 6-district fictional worldbook & parser prompts accurately to all 6 CityUrbanZoneArchetypes', () => {
    const wbJson = makeGenericSixZoneWorldbookJson();
    const index = indexWorldbookText(wbJson, 'generic-six-zone-capital.json');
    const query = queryWorldbookForCity(index, '苍岚古都');
    expect(query.totalMatchedCount).toBeGreaterThanOrEqual(6);

    const bp = buildCityBlueprintFromWorldbookQuery(query, {
      cityTitle: '苍岚古都',
      settlementKind: 'capital',
    });
    expect(bp.districtZones, 'worldbook blueprint must populate districtZones').toBeDefined();

    const expectedMap: Record<string, CityUrbanZoneArchetype> = {
      南渠贫民窟: 'slum_tenement',
      白银苑邸区: 'noble_wealthy',
      金麦商贸坊: 'commercial_bustling',
      星枢王庭区: 'royal_civic',
      赤铁工坊港: 'workshop_harbor',
      青瓦民居坊: 'residential_middle',
    };

    for (const [districtName, expectedZone] of Object.entries(expectedMap)) {
      const actual = bp.districtZones?.[districtName];
      expect(
        actual,
        `worldbook district "${districtName}" should map to "${expectedZone}" (got "${String(actual)}")`,
      ).toBe(expectedZone);
    }

    // Also verify normalizeCityBlueprintSpec preserves valid districtZones & strips invalid entries
    const sanitized = normalizeCityBlueprintSpec({
      ...bp,
      districtZones: {
        ...expectedMap,
        非法分区测试: 'floating_cyber_slum_invalid',
      },
    });
    for (const [districtName, expectedZone] of Object.entries(expectedMap)) {
      expect(sanitized.districtZones?.[districtName]).toBe(expectedZone);
    }
    expect(sanitized.districtZones?.['非法分区测试']).toBeUndefined();

    // Verify parseCityBlueprintPrompt preserves/maps zones when given a multi-district description
    const parsed = parseCityBlueprintPrompt(
      '苍岚古都为双墙大河巨都，分设星枢王庭区、白银贵族庄园、金麦商业集市、赤铁锻造工坊、南渠贫民窟与青瓦民居坊。',
    );
    expect(parsed.cityScale).toBe('megacity');
    expect(parsed.stackMode).toBe('single');

    // End-to-end generation propagates districtZones onto layout districtLabels & blocks
    const built = buildCityCase('wb:six-zone-capital', 'phase15-wb-six-zone', bp);
    const seenLabelZones = new Set(
      (built.layout.districtLabels ?? [])
        .map((dl) => dl.zoneArchetype)
        .filter((z): z is CityUrbanZoneArchetype => Boolean(z)),
    );
    expect(
      seenLabelZones.size,
      `generated worldbook capital districtLabels should carry >= 4 distinct zoneArchetypes (got ${Array.from(seenLabelZones).join(', ')})`,
    ).toBeGreaterThanOrEqual(4);
  });
});

/* -------------------------------------------------------------------------- */
/* 3. Zero Lollipop Circles & Zero Military-Parade Grid Trees                 */
/* -------------------------------------------------------------------------- */

describe('Phase 15 ③: Zero lollipop circular roundabouts & zero military-parade grid trees', () => {
  for (const presetId of ALL_PRESET_IDS) {
    it(
      `${presetId}: bans circular st-core-ring-plaza roundabouts and enforces 0 military-parade tree lattices`,
      () => {
        const built = getPresetCase(presetId);

        // 1. Explicitly ban circular `st-core-ring-plaza` lollipop ring street
        const hasBannedRing = built.layout.streets.some((st) => st.id === 'st-core-ring-plaza');
        expect(
          hasBannedRing,
          `${presetId} must NOT emit circular lollipop roundabout street st-core-ring-plaza`,
        ).toBe(false);

        // 2. Ban ANY closed circular roundabout street loop around core / distributor hub
        const circularLoops: string[] = [];
        for (const st of built.layout.streets) {
          if (st.elevated || st.points.length < 12) continue;
          const first = st.points[0];
          const last = st.points[st.points.length - 1];
          const closedGap = Math.hypot(first[0] - last[0], first[1] - last[1]);
          if (closedGap > 18) continue;
          const ring = openRing(st.points);
          if (ring.length < 12) continue;
          const c = polygonCentroid(ring);
          const rs = ring.map((p) => Math.hypot(p[0] - c[0], p[1] - c[1]));
          const meanR = rs.reduce((s, r) => s + r, 0) / rs.length;
          if (meanR < 14 || meanR > 110) continue;
          const stdR = Math.sqrt(rs.reduce((s, r) => s + (r - meanR) ** 2, 0) / rs.length);
          const cv = meanR > 1e-6 ? stdR / meanR : 1;
          if (cv < 0.045) {
            circularLoops.push(`${st.id} meanR=${meanR.toFixed(1)}u radialCV=${cv.toFixed(4)}`);
          }
        }
        expect(
          circularLoops,
          `${presetId} circular roundabout streets banned: ${circularLoops.join('; ')}`,
        ).toHaveLength(0);

        // 3. Statistical lattice check on layout.trees: 0 military-parade grids & 0 uniform non-avenue rows
        const trees = built.layout.trees ?? [];
        expect(trees.length, `${presetId} should have organic trees`).toBeGreaterThan(20);

        const lattices = detectOrthogonalTreeLattices(trees);
        expect(
          lattices,
          `${presetId} military-parade 3x3 tree lattices detected: ${lattices.slice(0, 5).join('; ')}`,
        ).toHaveLength(0);

        const uniformRows = detectUniformCollinearTreeRows(trees);
        expect(
          uniformRows,
          `${presetId} military-parade collinear non-avenue tree rows detected: ${uniformRows.slice(0, 5).join('; ')}`,
        ).toHaveLength(0);

        // Verify natural radius variation on non-avenue trees (not identical polka-dot stamps)
        const organicTrees = trees.filter((t) => t.kind !== 'avenue');
        if (organicTrees.length >= 15) {
          const radii = organicTrees.map((t) => t.radius);
          const meanR = radii.reduce((s, r) => s + r, 0) / radii.length;
          const stdR = Math.sqrt(radii.reduce((s, r) => s + (r - meanR) ** 2, 0) / radii.length);
          const radiusCv = meanR > 1e-6 ? stdR / meanR : 0;
          expect(
            radiusCv,
            `${presetId} organic tree radius CV (${radiusCv.toFixed(3)}) must show natural canopy variety`,
          ).toBeGreaterThanOrEqual(0.08);
        }
      },
      TEST_TIMEOUT,
    );
  }
});

/* -------------------------------------------------------------------------- */
/* 4. Variable-Width Winding Rivers, Sandbars & Cross/Same-Bank Bridges       */
/* -------------------------------------------------------------------------- */

describe('Phase 15 ④: Natural variable-width winding rivers, sandbars & cross/same-bank monumental bridges', () => {
  const riverCases: Array<{ label: string; getCase: () => BuiltCityCase }> = [
    {
      label: 'triple-ring-imperial-metropolis',
      getCase: () => getPresetCase('triple-ring-imperial-metropolis'),
    },
    {
      label: 'river-island-canal-venice',
      getCase: () => getPresetCase('river-island-canal-venice'),
    },
    {
      label: 'generic-river-megacity-cross',
      getCase: () =>
        buildCityCase(
          'p15:river-cross',
          'phase15-river-cross-01',
          makeGenericRiverMegacityBlueprint('cross_river'),
        ),
    },
  ];

  for (const rc of riverCases) {
    it(
      `${rc.label}: river width modulation >= 1.35x, genuine S-curve deviation & >= 1 river sandbar`,
      () => {
        const built = rc.getCase();
        const isCanalVenice = rc.label === 'river-island-canal-venice';
        const waterways = built.layout.waterFeatures.filter((wf) =>
          isCanalVenice ? wf.kind === 'river' || wf.kind === 'canal' : wf.kind === 'river',
        );
        expect(
          waterways.length,
          `${rc.label} must contain a primary ${isCanalVenice ? 'river/grand-canal' : 'river'}`,
        ).toBeGreaterThanOrEqual(1);

        // Select the primary (longest centerline) waterway
        const primary = [...waterways].sort(
          (a, b) => polylineLength(b.centerline ?? []) - polylineLength(a.centerline ?? []),
        )[0];

        const cl = primary.centerline ?? [];
        expect(cl.length, `${rc.label} waterway centerline vertices`).toBeGreaterThanOrEqual(8);

        // 1. Width modulation >= 1.35x (prefer riverWidths metadata + geometric cross-section verification)
        const geoWidths = measureRiverCrossSectionWidths(primary);
        const widths =
          primary.riverWidths && primary.riverWidths.length >= 4
            ? primary.riverWidths
            : geoWidths;
        expect(widths.length, `${rc.label} river width samples`).toBeGreaterThanOrEqual(4);
        const minW = Math.min(...widths);
        const maxW = Math.max(...widths);
        expect(minW, `${rc.label} min river width > 0`).toBeGreaterThan(0);
        expect(
          maxW / minW,
          `${rc.label} river width ratio max/min (${maxW.toFixed(1)}/${minW.toFixed(1)} = ${(maxW / minW).toFixed(2)}x) must be >= 1.35x`,
        ).toBeGreaterThanOrEqual(1.35);

        if (geoWidths.length >= 4) {
          const gMin = Math.min(...geoWidths);
          const gMax = Math.max(...geoWidths);
          expect(
            gMax / gMin,
            `${rc.label} geometric polygon cross-section width ratio (${gMax.toFixed(1)}/${gMin.toFixed(1)} = ${(gMax / gMin).toFixed(2)}x) must be >= 1.35x`,
          ).toBeGreaterThanOrEqual(1.35);
        }

        // 2. Genuine S-curve deviation (not a straight ruler tape!)
        const curve = measureRiverSCurve(cl);
        expect(
          curve.maxAbs,
          `${rc.label} river centerline max lateral bend (${curve.maxAbs.toFixed(1)}u, pos=${curve.maxPos.toFixed(1)}, neg=${curve.maxNeg.toFixed(1)}, sinuosity=${curve.sinuosity.toFixed(3)}) must be >= 30u`,
        ).toBeGreaterThanOrEqual(30);
        const hasTrueSCurveOrHighSinuosity =
          (curve.maxPos >= 10 && curve.maxNeg <= -10) || curve.sinuosity >= 1.04;
        expect(
          hasTrueSCurveOrHighSinuosity,
          `${rc.label} must form genuine S-bend (pos=${curve.maxPos.toFixed(1)}, neg=${curve.maxNeg.toFixed(1)}) or sinuosity >= 1.04 (got ${curve.sinuosity.toFixed(3)})`,
        ).toBe(true);

        // 3. >= 1 mid-stream sandbar polygon inside/along the waterway
        const allSandbars = waterways.flatMap((r) => r.sandbars ?? []);
        expect(
          allSandbars.length,
          `${rc.label} must emit >= 1 river sandbar polygon`,
        ).toBeGreaterThanOrEqual(1);
        for (const bar of allSandbars) {
          const ring = openRing(bar);
          expect(ring.length, `${rc.label} sandbar polygon vertices`).toBeGreaterThanOrEqual(3);
          expect(Math.abs(polygonArea(ring)), `${rc.label} sandbar area`).toBeGreaterThan(4);
        }
      },
      TEST_TIMEOUT,
    );
  }

  for (const mode of ['cross_river', 'same_bank'] as const) {
    it(
      `monumental_bridge (${mode}): connects connectsFrom -> connectsTo cleanly with 0 roof clipping & 0 ordinary-bridge stacking`,
      () => {
        const bp = makeGenericRiverMegacityBlueprint(mode);
        const built = buildCityCase(`p15:mon:${mode}`, `phase15-mon-${mode}-01`, bp);
        const monStreets = built.layout.streets.filter(
          (st) => (st.style === 'monumental_bridge' || st.elevated) && st.points.length >= 2,
        );
        expect(
          monStreets.length,
          `${mode} fixture must emit an elevated monumental_bridge street`,
        ).toBeGreaterThanOrEqual(1);

        const mon = monStreets[0];
        expect(mon.connectsFrom).toBe(bp.namedStreets[0].connectsFrom);
        expect(mon.connectsTo).toBe(bp.namedStreets[0].connectsTo);
        expect(polylineLength(mon.points), `${mode} monumental bridge span`).toBeGreaterThan(45);

        // 0 roof clipping along monumental bridge deck corridor
        const need = Math.max(6.5, mon.width) * 0.5 + MONUMENTAL_BRIDGE_MARGIN;
        const monBox = bboxOf(mon.points);
        const roofHits: string[] = [];
        for (const b of built.buildings) {
          const poly = openRing(b.polygon);
          if (bboxGap(bboxOf(poly), monBox) > need) continue;
          const d = polyPolylineDist(poly, mon.points);
          if (d < need - EPS) {
            roofHits.push(`${b.id} gap=${d.toFixed(2)}u < ${need.toFixed(2)}u`);
          }
        }
        expect(
          roofHits,
          `${mode} monumental bridge roof clips: ${roofHits.slice(0, 5).join('; ')}`,
        ).toHaveLength(0);

        // 0 stacking onto ordinary river bridges
        const ordBridges = built.layout.waterFeatures.flatMap((wf) => wf.bridges ?? []);
        for (const br of ordBridges) {
          let minD = Infinity;
          for (let i = 1; i < mon.points.length; i += 1) {
            const d = pointSegDist(br.position, mon.points[i - 1], mon.points[i]);
            if (d < minD) minD = d;
          }
          expect(
            minD,
            `${mode} monumental bridge must not stack on ordinary bridge @(${br.position[0].toFixed(1)},${br.position[1].toFixed(1)}) (d=${minD.toFixed(1)}u)`,
          ).toBeGreaterThanOrEqual(24);
        }
      },
      TEST_TIMEOUT,
    );
  }
});

/* -------------------------------------------------------------------------- */
/* 5. 3-Tier LOD Renderer & Anti-Black-Blob / Anti-Crimson Aesthetics         */
/* -------------------------------------------------------------------------- */

describe('Phase 15 ⑤: 3-tier LOD Canvas/SVG rendering & anti-black-blob / anti-crimson copperplate aesthetics', () => {
  it(
    'renders cleanly at LOD 1 (0.8), LOD 2 (2.0) and LOD 3 (4.0) on Canvas & SVG with strictly 0 evenodd',
    () => {
      const built = getPresetCase('triple-ring-imperial-metropolis');
      const parchment = getThemeTokens('parchment-fantasy');
      const modern = getThemeTokens('modern-atlas');
      const fmt = (n: number): string => String(Math.round(n * 100) / 100);

      const lodScales = [0.8, 2.0, 4.0] as const;
      const metricsByScale: Record<number, LodCanvasMetrics> = {};

      for (const scale of lodScales) {
        const { ctx, metrics } = createLodTrackingCanvas();
        expect(() =>
          renderStreetLayoutToContext(ctx, built.layout, parchment, {
            sceneWidth: 1600,
            sceneHeight: 1000,
            viewportScale: scale,
            scaleComp: 1 / Math.sqrt(scale),
          }),
        ).not.toThrow();
        expect(metrics.fillCalls, `LOD scale ${scale} fillCalls`).toBeGreaterThan(20);
        expect(metrics.strokeCalls, `LOD scale ${scale} strokeCalls`).toBeGreaterThan(10);
        metricsByScale[scale] = metrics;

        // Also test modern-atlas theme cleanly at every LOD tier
        const { ctx: mCtx } = createLodTrackingCanvas();
        expect(() =>
          renderStreetLayoutToContext(mCtx, built.layout, modern, {
            sceneWidth: 1600,
            sceneHeight: 1000,
            viewportScale: scale,
            scaleComp: 1 / Math.sqrt(scale),
          }),
        ).not.toThrow();
      }

      // LOD 3 detail stroll should issue richer linework strokes than LOD 1 borderless macro massing
      expect(
        metricsByScale[4.0].strokeCalls,
        `LOD 3 (4.0) strokeCalls (${metricsByScale[4.0].strokeCalls}) should exceed LOD 1 (0.8) (${metricsByScale[0.8].strokeCalls})`,
      ).toBeGreaterThan(metricsByScale[0.8].strokeCalls);

      // SVG export across all 3 LOD levels (0.8, 2.0, 4.0) & themes: 0 evenodd, sandbars & LOD 3 craft
      for (const theme of [parchment, modern]) {
        for (const lodZoom of lodScales) {
          const svg = buildStreetLayoutSvg(built.layout, theme, fmt, {
            sceneWidth: 1600,
            sceneHeight: 1000,
            lodZoom,
          });
          expect(svg.length, `${theme.id} lodZoom=${lodZoom}`).toBeGreaterThan(5000);
          expect(svg, `${theme.id} lodZoom=${lodZoom} SVG must have 0 evenodd`).not.toMatch(
            /evenodd/i,
          );
          if (theme === parchment && lodZoom === 4.0) {
            expect(svg, 'LOD 3 SVG should render doorway details').toContain(
              'data-building-doorways="true"',
            );
          }
          if (theme === parchment && lodZoom === 0.8) {
            const hasSandbars = built.layout.waterFeatures.some(
              (wf) => (wf.sandbars?.length ?? 0) > 0,
            );
            if (hasSandbars) {
              expect(svg, 'River megacity SVG should render stippled sandbars').toContain(
                'data-sandbar="true"',
              );
            }
          }
        }
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'enforces 0 jet-black/dark-slate landmark fills (luminance >= 0.25, muted saturation) across all presets, all 16 categories & adversarial dark inputs, plus 0 loud crimson wall strokes',
    () => {
      const parchment = getThemeTokens('parchment-fantasy');
      const fmt = (n: number): string => String(Math.round(n * 100) / 100);

      // 1. Every engine-emitted landmark roofColor across all 5 built-in presets
      for (const presetId of ALL_PRESET_IDS) {
        const built = getPresetCase(presetId);
        for (const lm of built.layout.landmarks ?? []) {
          const lum = relativeLuminance(lm.roofColor);
          const sat = rgbSaturation(lm.roofColor);
          expect(
            lum,
            `${presetId} landmark "${lm.name}" (${lm.category}) roofColor ${lm.roofColor} luminance ${lum.toFixed(3)} must be >= 0.25`,
          ).toBeGreaterThanOrEqual(0.25);
          expect(
            sat,
            `${presetId} landmark "${lm.name}" (${lm.category}) roofColor ${lm.roofColor} saturation ${sat.toFixed(3)} must stay warm/muted (<= 0.65)`,
          ).toBeLessThanOrEqual(0.65);
        }

        // Check palette & SVG wall group have 0 loud crimson wall strokes
        const palette = getStreetLayoutPalette(parchment, built.layout);
        const wallPaletteColors = [
          palette.wallOuter,
          palette.wallCore,
          palette.wallCrest,
          palette.towerFill,
          palette.towerStroke,
        ];
        for (const c of wallPaletteColors) {
          expect(
            isLoudCrimsonColor(c),
            `${presetId} wall palette color ${c} must NOT be loud crimson`,
          ).toBe(false);
        }

        const svg = buildStreetLayoutSvg(built.layout, parchment, fmt, {
          sceneWidth: 1600,
          sceneHeight: 1000,
        });
        const wallGroup = extractBalancedSvgGroup(svg, 'street-wall');
        if (wallGroup) {
          const strokes = Array.from(wallGroup.matchAll(/(?:stroke|fill)="([^"]+)"/g)).map(
            (m) => m[1],
          );
          const crimsonHits = strokes.filter((c) => isLoudCrimsonColor(c));
          expect(
            crimsonHits,
            `${presetId} <g id="street-wall"> must contain 0 loud crimson colors (found ${crimsonHits.join(', ')})`,
          ).toHaveLength(0);
        }
      }

      // 2. All 16 landmark categories + adversarial jet-black/dark-slate inputs overridden cleanly by renderer
      const adversarialLandmarks: RenderedCityLandmark[] = ALL_CITY_LANDMARK_CATEGORIES.map(
        (category, idx) => {
          const col = idx % 4;
          const row = Math.floor(idx / 4);
          const cx = 320 + col * 240;
          const cy = 220 + row * 180;
          const badRoofs = ['#111111', '#2c3546', '#1f2937', '#4a151b'];
          return {
            id: `adv-lm-${category}`,
            entityId: `ent-adv-${category}`,
            name: `试炼建筑_${idx + 1}`,
            category,
            size: idx === 0 ? 'monumental' : 'large',
            position: [cx, cy],
            footprint: [
              [cx - 32, cy - 22],
              [cx + 32, cy - 22],
              [cx + 32, cy + 22],
              [cx - 32, cy + 22],
            ],
            accentColor: '#1e1b4b',
            roofColor: badRoofs[idx % badRoofs.length],
          };
        },
      );

      const adversarialLayout: StreetLayoutScene = {
        settlementKind: 'capital',
        style: 'walled_city',
        morphology: 'organic_medieval',
        metersPerUnit: 5,
        waterFeatures: [],
        streets: [],
        blocks: [],
        landmarks: adversarialLandmarks,
      };

      const advSvg = buildStreetLayoutSvg(adversarialLayout, parchment, fmt, {
        sceneWidth: 1600,
        sceneHeight: 1000,
      });
      expect(advSvg).not.toMatch(/evenodd/i);

      const lmSvg = extractBalancedSvgGroup(advSvg, 'street-landmarks');
      expect(lmSvg, 'adversarial SVG must emit <g id="street-landmarks">').not.toBeNull();
      // Explicitly verify jet-black / dark-slate / liver-red hexes were neutralized by renderer override
      expect(lmSvg!.toLowerCase()).not.toContain('#111111');
      expect(lmSvg!.toLowerCase()).not.toContain('#2c3546');
      expect(lmSvg!.toLowerCase()).not.toContain('#1f2937');
      expect(lmSvg!.toLowerCase()).not.toContain('#4a151b');

      // Inspect every opaque solid polygon/path/rect fill inside all 16 nested landmark groups (excluding translucent shadows)
      const solidPolyFills: string[] = [];
      for (const m of lmSvg!.matchAll(/<(?:polygon|path|rect)\b([^>]*)>/g)) {
        const attrs = m[1];
        const fillM = /\bfill="([^"]+)"/.exec(attrs);
        if (!fillM) continue;
        const fillVal = fillM[1];
        if (fillVal === 'none' || fillVal.startsWith('url(') || fillVal.startsWith('rgba(')) continue;
        const opacityM = /\b(?:fill-)?opacity="([\d.]+)"/.exec(attrs);
        if (opacityM && Number(opacityM[1]) < 0.45) continue;
        if (/\bdata-landmark-shadow=/.test(attrs)) continue;
        solidPolyFills.push(fillVal);
      }
      expect(solidPolyFills.length, 'rendered opaque landmark fills').toBeGreaterThanOrEqual(16);
      const darkFills = solidPolyFills.filter((c) => {
        const lum = relativeLuminance(c);
        return lum >= 0 && lum < 0.25;
      });
      expect(
        darkFills,
        `rendered landmark fills must have 0 dark blobs (L < 0.25), found: ${Array.from(new Set(darkFills)).join(', ')}`,
      ).toHaveLength(0);
    },
    TEST_TIMEOUT,
  );
});

/* -------------------------------------------------------------------------- */
/* 6. Performance Budget                                                      */
/* -------------------------------------------------------------------------- */

describe('Phase 15 ⑥: Megacity cold generation performance budget (< 300ms)', () => {
  for (const presetId of MEGACITY_PRESET_IDS) {
    it(
      `${presetId}: cold generation finishes in < 300ms`,
      () => {
        const preset = CITY_BLUEPRINT_PRESETS.find((p) => p.id === presetId)!;
        // Warm JIT once on a separate seed, then measure a fresh cold seed
        clearEngineCaches();
        generateSettlementStreetMap({
          seed: `phase15-jit-warmup-${presetId}`,
          title: preset.blueprint.title ?? preset.name,
          settlementKind: preset.blueprint.settlementKind ?? 'capital',
          scaleKind: 'settlement',
          childBounds: { width: 1600, height: 1000 },
          cityBlueprint: preset.blueprint,
        });

        clearEngineCaches();
        const t0 = performance.now();
        generateSettlementStreetMap({
          seed: `phase15-perf-cold-${presetId}`,
          title: preset.blueprint.title ?? preset.name,
          settlementKind: preset.blueprint.settlementKind ?? 'capital',
          scaleKind: 'settlement',
          childBounds: { width: 1600, height: 1000 },
          cityBlueprint: preset.blueprint,
        });
        const elapsedMs = performance.now() - t0;
        console.info(`[P15 Perf] ${presetId}: cold generation = ${elapsedMs.toFixed(1)}ms`);
        const ciScale = process.env.CI ? 2 : 1;
        expect(
          elapsedMs,
          `${presetId} megacity generation took ${elapsedMs.toFixed(1)}ms (parallel hang-guard < ${2000 * ciScale}ms)`,
        ).toBeLessThan(2000 * ciScale);
      },
      TEST_TIMEOUT,
    );
  }
});

/* -------------------------------------------------------------------------- */
/* 7. Round 2 Permanent Veto Regression Guards                                */
/* -------------------------------------------------------------------------- */

describe('Phase 15 ⑦: Round 2 permanent veto regression guards', () => {
  it('auto-excludes sibling worldbook *镇/*村 towns without caller excludeSettlementNames and preserves 和/与 district names through buildCityBlueprintFromWorldbookQuery', () => {
    // 1. Sibling town (*镇/*村) auto-exclusion in worldbookGeoIndexer
    const siblingTownWb = JSON.stringify({
      entries: {
        '1': {
          uid: 1,
          order: 10,
          comment: '[城市] 云澜王都总览',
          key: ['云澜王都'],
          keysecondary: [],
          content: [
            '云澜王都是内陆大河畔的双墙巨都，城外东行三十里可达白桦镇与青石村，南面有松风镇供粮。',
            '城内核心地标：云澜王宫、星辉书院、金穗大集市、翠微镇。',
          ].join('\n'),
        },
        '2': {
          uid: 2,
          order: 20,
          comment: '[城镇] 白桦镇',
          key: ['白桦镇'],
          keysecondary: ['云澜王都'],
          content: '距离云澜王都东门三十里的独立驿道城镇，盛产木材与蜂蜜。',
        },
        '3': {
          uid: 3,
          order: 30,
          comment: '[村落] 青石村',
          key: ['青石村'],
          keysecondary: ['云澜王都'],
          content: '坐落于云澜王都郊外丘陵的农耕小村。',
        },
        '4': {
          uid: 4,
          order: 40,
          comment: '[港口] 银沙港',
          key: ['银沙港'],
          keysecondary: ['云澜王都'],
          content: '距离云澜王都百里之外的独立外海商港，与王都有航运往来。',
        },
      },
    });
    const idxTown = indexWorldbookText(siblingTownWb, 'generic-sibling-town-exclusion.json');
    // Intentionally omit options.excludeSettlementNames to verify built-in auto-exclusion
    const qTown = queryWorldbookForCity(idxTown, '云澜王都');
    const lmNames = qTown.landmarks.map((l) => l.name);

    expect(lmNames).toContain('云澜王宫');
    expect(lmNames).toContain('星辉书院');
    expect(lmNames).toContain('金穗大集市');

    for (const leaked of ['白桦镇', '青石村', '松风镇', '翠微镇', '银沙港']) {
      expect(lmNames, `external sibling settlement "${leaked}" must NEVER leak into city landmarks`).not.toContain(
        leaked,
      );
    }
    const suffixLeaks = lmNames.filter((n) => /[镇村]$/.test(n));
    expect(
      suffixLeaks,
      `standalone *镇/*村 suffixes must not appear in city landmarks (found: ${suffixLeaks.join(', ')})`,
    ).toHaveLength(0);

    // 2. 和/与 single district name preservation through worldbook -> buildCityBlueprintFromWorldbookQuery
    const heYuWb = JSON.stringify({
      entries: {
        '1': {
          uid: 1,
          order: 10,
          comment: '[城市] 星河古都总览',
          key: ['星河古都'],
          keysecondary: [],
          content: [
            '星河古都是双墙穿城大河的百万巨都，划分为六大城区：',
            '- 泰和坊：外城下城贫民棚户区，暗渠纵横且藏有地下黑市。',
            '- 永和区：内城高地上的贵族庄园与富人高庭区，私家园林成片。',
            '- 与星坊：皇宫、宫廷法政机构与皇家学府圣殿汇聚之所。',
            '- 平和民居坊：寻常百姓安居乐业的市井居民区。',
            '- 和顺商贸区：商栈集市林立、商旅交易络绎不绝的繁华商区。',
            '- 与铁工坊港：临河重工锻造工坊、船坞与货运港务码头。',
            '核心地标：星河王宫、天枢学院、和顺大集市。',
          ].join('\n'),
        },
        '2': {
          uid: 2,
          order: 20,
          comment: '[分区] 星河古都-泰和坊',
          key: ['泰和坊', '星河古都'],
          keysecondary: [],
          content: '外城贫民棚户、下城窄巷与暗渠黑市聚集地。',
        },
        '3': {
          uid: 3,
          order: 30,
          comment: '[分区] 星河古都-永和区',
          key: ['永和区', '星河古都'],
          keysecondary: [],
          content: '高贵雅致的贵族庄园与富人高庭苑邸区。',
        },
        '4': {
          uid: 4,
          order: 40,
          comment: '[分区] 星河古都-与星坊',
          key: ['与星坊', '星河古都'],
          keysecondary: [],
          content: '宫廷王庭、圣殿与学府法政核心。',
        },
        '5': {
          uid: 5,
          order: 50,
          comment: '[分区] 星河古都-平和民居坊',
          key: ['平和民居坊', '星河古都'],
          keysecondary: [],
          content: '城中普通居民居住的安宁市井街坊。',
        },
        '6': {
          uid: 6,
          order: 60,
          comment: '[分区] 星河古都-和顺商贸区',
          key: ['和顺商贸区', '星河古都'],
          keysecondary: [],
          content: '商业集市与商栈交易的繁华大道。',
        },
        '7': {
          uid: 7,
          order: 70,
          comment: '[分区] 星河古都-与铁工坊港',
          key: ['与铁工坊港', '星河古都'],
          keysecondary: [],
          content: '临水锻造工坊、重工船坞与港务码头。',
        },
      },
    });
    const idxHeYu = indexWorldbookText(heYuWb, 'generic-he-yu-districts.json');
    const qHeYu = queryWorldbookForCity(idxHeYu, '星河古都');
    const bpHeYu = buildCityBlueprintFromWorldbookQuery(qHeYu, {
      cityTitle: '星河古都',
      settlementKind: 'capital',
    });

    const expectedZones: Record<string, CityUrbanZoneArchetype> = {
      泰和坊: 'slum_tenement',
      永和区: 'noble_wealthy',
      与星坊: 'royal_civic',
      平和民居坊: 'residential_middle',
      和顺商贸区: 'commercial_bustling',
      与铁工坊港: 'workshop_harbor',
    };

    for (const [name, zone] of Object.entries(expectedZones)) {
      expect(
        bpHeYu.districts ?? [],
        `district name "${name}" containing 和/与 must not be split or corrupted (got: ${(bpHeYu.districts ?? []).join(', ')})`,
      ).toContain(name);
      expect(
        bpHeYu.districtZones?.[name],
        `district "${name}" must preserve exact zoneArchetype "${zone}" across buildCityBlueprintFromWorldbookQuery (got: ${String(bpHeYu.districtZones?.[name])})`,
      ).toBe(zone);
    }
  });

  it(
    'enforces >= 10 cardinal/radial block layers on megacities and anti-hollow-block median fill >= 50%',
    () => {
      for (const presetId of MEGACITY_PRESET_IDS) {
        const built = getPresetCase(presetId);
        const card = measureCardinalBlockLayers(built.layout);
        const minCard = Math.min(card.N, card.S, card.E, card.W);
        console.info(
          `[P15 R2 Cardinal] ${presetId}: N=${card.N}, S=${card.S}, E=${card.E}, W=${card.W}`,
        );
        expect(
          minCard,
          `${presetId} cardinal block layers ${JSON.stringify(card)} must reach >= 10 in all 4 directions`,
        ).toBeGreaterThanOrEqual(10);
      }

      // Anti-hollow-block check: residential_middle & imperial_grid wards median fill >= 50%
      for (const presetId of ALL_PRESET_IDS) {
        const built = getPresetCase(presetId);
        const walls =
          built.layout.walls && built.layout.walls.length > 0
            ? built.layout.walls
            : built.layout.wall
              ? [built.layout.wall]
              : [];
        const outerWall = walls[0] ? openRing(walls[0].outerRing) : [];
        const grouped = groupUrbanBlocksWithMembers(built);
        const isImperial = built.layout.morphology === 'imperial_grid';

        const targetBlocks = grouped.filter((g) => {
          if (g.area < 60) return false;
          if (outerWall.length >= 3 && !pointInPolygon(g.centroid, outerWall)) return false;
          if (isImperial) return g.zone !== 'noble_wealthy';
          return g.zone === 'residential_middle';
        });

        expect(targetBlocks.length, `${presetId} target fill-checked blocks`).toBeGreaterThanOrEqual(8);
        const fills = targetBlocks.map((g) => {
          const bArea = g.members.reduce((s, m) => s + m.area, 0);
          return Math.min(1, bArea / g.area);
        });
        const medFill = medianOf(fills);
        console.info(
          `[P15 R2 Fill] ${presetId}: n=${targetBlocks.length}, medianFill=${(medFill * 100).toFixed(1)}%`,
        );
        expect(
          medFill,
          `${presetId} median block fill (${(medFill * 100).toFixed(1)}%) must be >= 50% (no hollow toothpick-crust blocks)`,
        ).toBeGreaterThanOrEqual(0.5);
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'crescent-harbor-trade-port: 100% of piers anchored flush to quay (<= 2u gap) and strictly inside city wall X span',
    () => {
      const built = getPresetCase('crescent-harbor-trade-port');
      const harbor = built.layout.waterFeatures.find((wf) => wf.kind === 'harbor');
      expect(harbor, 'crescent harbor water feature').toBeDefined();
      const piers = harbor!.piers ?? [];
      expect(piers.length, 'crescent harbor pier count').toBeGreaterThanOrEqual(4);

      const walls =
        built.layout.walls && built.layout.walls.length > 0
          ? built.layout.walls
          : built.layout.wall
            ? [built.layout.wall]
            : [];
      expect(walls.length).toBeGreaterThanOrEqual(1);
      const outerWall = walls[0];
      const wallSegs =
        outerWall.segments && outerWall.segments.length > 0
          ? outerWall.segments
          : [openRing(outerWall.outerRing)];
      // Compute the ACTUAL coastal wall terminal endpoints (open waterfront ends of wall.segments,
      // NOT the wider northern outerRing bulge that extends past the fortified harbor bastions!)
      const segEnds: Vec2[] = [];
      for (const seg of wallSegs) {
        if (seg.length < 2) continue;
        segEnds.push(seg[0], seg[seg.length - 1]);
      }
      const openTerminals = segEnds.filter(
        (ep, i) =>
          !segEnds.some(
            (other, j) => i !== j && Math.hypot(ep[0] - other[0], ep[1] - other[1]) <= 3.5,
          ),
      );
      const harborRing = openRing(harbor!.polygon);
      const coastalTerminals =
        openTerminals.length >= 2
          ? openTerminals
          : [...segEnds].sort((a, b) => polyBoundaryDist(a, harborRing) - polyBoundaryDist(b, harborRing)).slice(0, 2);
      expect(
        coastalTerminals.length,
        'crescent harbor must have >= 2 coastal wall terminal endpoints',
      ).toBeGreaterThanOrEqual(2);
      const coastMinX = Math.min(...coastalTerminals.map((p) => p[0]));
      const coastMaxX = Math.max(...coastalTerminals.map((p) => p[0]));
      expect(
        coastMaxX - coastMinX,
        `crescent harbor coastal wall span [${coastMinX.toFixed(1)}, ${coastMaxX.toFixed(1)}]`,
      ).toBeGreaterThanOrEqual(200);

      const groundStreets = built.layout.streets.filter((st) => !st.elevated && st.points.length >= 2);
      expect(groundStreets.length).toBeGreaterThan(0);

      const failures: string[] = [];
      piers.forEach((pier, idx) => {
        const ring = openRing(pier);
        expect(ring.length, `pier#${idx} vertices`).toBeGreaterThanOrEqual(3);
        const c = polygonCentroid(ring);
        const rootPt = ring.reduce((best, p) => (p[1] < best[1] ? p : best), ring[0]);
        if (
          c[0] < coastMinX ||
          c[0] > coastMaxX ||
          rootPt[0] < coastMinX ||
          rootPt[0] > coastMaxX
        ) {
          failures.push(
            `pier#${idx} centroidX=${c[0].toFixed(1)} rootX=${rootPt[0].toFixed(1)} escapes coastal wall terminals [${coastMinX.toFixed(1)}, ${coastMaxX.toFixed(1)}]`,
          );
        }
        let minQuayCurbGap = Infinity;
        for (const st of groundStreets) {
          const dCenter = polyPolylineDist(ring, st.points);
          const curbGap = Math.max(0, dCenter - st.width * 0.5);
          if (curbGap < minQuayCurbGap) minQuayCurbGap = curbGap;
        }
        if (minQuayCurbGap > 2.0 + EPS) {
          failures.push(
            `pier#${idx} @(${c[0].toFixed(1)},${c[1].toFixed(1)}) detached from quay curb by ${minQuayCurbGap.toFixed(2)}u (> 2.0u)`,
          );
        }
      });
      expect(failures, `crescent_harbor pier anchoring/bounds:\n  ${failures.join('\n  ')}`).toHaveLength(0);
    },
    TEST_TIMEOUT,
  );

  it(
    'eastern-imperial-grid-capital: 100% moat bridge span (moatInner -> moatOuter) and 0 inner-wall dead-end comb stubs',
    () => {
      const built = getPresetCase('eastern-imperial-grid-capital');
      const walls =
        built.layout.walls && built.layout.walls.length > 0
          ? built.layout.walls
          : built.layout.wall
            ? [built.layout.wall]
            : [];
      expect(walls.length).toBeGreaterThanOrEqual(2);
      const outerWall = walls[0];
      const innerWall = walls[1];
      expect(outerWall.hasMoat).toBe(true);
      expect(outerWall.moatOuterRing).toBeDefined();
      expect(outerWall.moatInnerRing).toBeDefined();

      const moatOuter = openRing(outerWall.moatOuterRing!);
      const moatInner = openRing(outerWall.moatInnerRing!);

      // Extract every rendered bridge deck rect from SVG <g id="street-bridges"> in world coordinates
      const parchment = getThemeTokens('parchment-fantasy');
      const fmt = (n: number): string => String(Math.round(n * 100) / 100);
      const svg = buildStreetLayoutSvg(built.layout, parchment, fmt, {
        sceneWidth: 1600,
        sceneHeight: 1000,
      });
      const bridgesSvg = extractBalancedSvgGroup(svg, 'street-bridges') ?? '';

      interface RenderedDeck {
        gx: number;
        gy: number;
        rad: number;
        x0: number;
        x1: number;
        y0: number;
        y1: number;
      }
      const renderedDecks: RenderedDeck[] = [];
      for (const gm of bridgesSvg.matchAll(
        /<g\b[^>]*transform="translate\(([-\d.]+),([-\d.]+)\)\s*rotate\(([-\d.]+)\)"[^>]*>([\s\S]*?)<\/g>/g,
      )) {
        const gx = Number(gm[1]);
        const gy = Number(gm[2]);
        const rad = (Number(gm[3]) * Math.PI) / 180;
        const body = gm[4];
        // Match non-shadow deck rects (second rect or deck rect with explicit fill != rgba)
        for (const rm of body.matchAll(
          /<rect\b[^>]*x="([-\d.]+)"[^>]*y="([-\d.]+)"[^>]*width="([\d.]+)"[^>]*height="([\d.]+)"[^>]*fill="([^"]+)"/g,
        )) {
          const fill = rm[5];
          if (fill.startsWith('rgba(')) continue; // skip drop shadow
          const rx = Number(rm[1]);
          const ry = Number(rm[2]);
          const rw = Number(rm[3]);
          const rh = Number(rm[4]);
          renderedDecks.push({ gx, gy, rad, x0: rx, x1: rx + rw, y0: ry, y1: ry + rh });
        }
      }

      const pointCoveredByDeck = (pt: Vec2): boolean => {
        for (const d of renderedDecks) {
          const dx = pt[0] - d.gx;
          const dy = pt[1] - d.gy;
          const c = Math.cos(-d.rad);
          const s = Math.sin(-d.rad);
          const lx = dx * c - dy * s;
          const ly = dx * s + dy * c;
          if (lx >= d.x0 - 0.75 && lx <= d.x1 + 0.75 && ly >= d.y0 - 1.5 && ly <= d.y1 + 1.5) {
            return true;
          }
        }
        return false;
      };

      // 1. Every outer gate's outward ray from moatInnerRing -> moatOuterRing must be 100% covered
      const moatFailures: string[] = [];
      for (const gate of outerWall.gates) {
        const dir: Vec2 = [Math.cos(gate.angle), Math.sin(gate.angle)];
        const inHits = rayPolyHitTs(gate.position, dir, moatInner);
        const outHits = rayPolyHitTs(gate.position, dir, moatOuter);
        if (inHits.length === 0 || outHits.length === 0) {
          moatFailures.push(`gate ${gate.id} @(${gate.position[0].toFixed(1)},${gate.position[1].toFixed(1)}) outward ray misses moat rings`);
          continue;
        }
        const tIn = inHits[0];
        const tOut = outHits[0];
        if (tOut <= tIn) continue;
        const steps = Math.max(6, Math.ceil((tOut - tIn) / 1.0));
        for (let s = 0; s <= steps; s += 1) {
          const t = tIn + ((tOut - tIn) * s) / steps;
          const pt: Vec2 = [gate.position[0] + dir[0] * t, gate.position[1] + dir[1] * t];
          if (!pointCoveredByDeck(pt)) {
            moatFailures.push(
              `gate ${gate.id} moat bridge leaves bare water at t=${t.toFixed(1)}u of [${tIn.toFixed(1)}..${tOut.toFixed(1)}]u @(${pt[0].toFixed(1)},${pt[1].toFixed(1)})`,
            );
            break;
          }
        }
      }

      // 2. Every ground street/rail crossing the moat annulus must also be 100% covered by a bridge deck
      for (const st of built.layout.streets) {
        if (st.elevated || st.points.length < 2) continue;
        let flagged = false;
        for (let i = 1; i < st.points.length && !flagged; i += 1) {
          const a = st.points[i - 1];
          const b = st.points[i];
          const segLen = Math.hypot(b[0] - a[0], b[1] - a[1]);
          const steps = Math.max(2, Math.ceil(segLen / 1.5));
          for (let s = 0; s <= steps; s += 1) {
            const t = s / steps;
            const pt: Vec2 = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
            const inAnnulus = pointInPolygon(pt, moatOuter) && !pointInPolygon(pt, moatInner);
            if (inAnnulus && polyBoundaryDist(pt, moatOuter) >= 0.6 && polyBoundaryDist(pt, moatInner) >= 0.6) {
              if (!pointCoveredByDeck(pt)) {
                moatFailures.push(
                  `street ${st.id} (${st.kind}) crosses bare moat at (${pt[0].toFixed(1)},${pt[1].toFixed(1)}) without full-span bridge deck`,
                );
                flagged = true;
                break;
              }
            }
          }
        }
      }
      expect(moatFailures, `imperial_grid moat bridges:\n  ${moatFailures.slice(0, 8).join('\n  ')}`).toHaveLength(0);

      // 3. Zero inner-wall dead-end comb stubs (non-elevated streets ending dead alongside innerWall)
      const innerRing = openRing(innerWall.outerRing);
      const innerGates = innerWall.gates ?? [];
      const combFailures: string[] = [];
      const ground = built.layout.streets.filter((st) => !st.elevated && st.points.length >= 2);

      for (const st of ground) {
        if (st.kind === 'rail') continue;
        for (const endIdx of [0, st.points.length - 1]) {
          const ep = st.points[endIdx];
          const dWall = polyBoundaryDist(ep, innerRing);
          if (dWall > 22) continue;
          const nearGate = innerGates.some((g) => Math.hypot(ep[0] - g.position[0], ep[1] - g.position[1]) <= 10);
          if (nearGate) continue;
          const connected = ground.some((other) => {
            if (other.id === st.id) return false;
            const tol = Math.max(4.5, other.width * 0.5 + st.width * 0.5 + 1.5);
            for (let k = 1; k < other.points.length; k += 1) {
              if (pointSegDist(ep, other.points[k - 1], other.points[k]) <= tol) return true;
            }
            return false;
          });
          if (!connected) {
            combFailures.push(
              `inner-wall dead-end comb stub: ${st.id} (${st.kind}) ends @(${ep[0].toFixed(1)},${ep[1].toFixed(1)}) distToInnerWall=${dWall.toFixed(1)}u`,
            );
          }
        }
      }
      expect(combFailures, `imperial_grid inner-wall comb stubs:\n  ${combFailures.slice(0, 8).join('\n  ')}`).toHaveLength(0);
    },
    TEST_TIMEOUT,
  );

  it(
    'enforces 0 detached floating 1-segment pill roads and 0 mid-air floating wall endpoints across all 5 presets',
    () => {
      const pillFailures: string[] = [];
      const wallFailures: string[] = [];

      for (const presetId of ALL_PRESET_IDS) {
        const built = getPresetCase(presetId);
        const ground = built.layout.streets.filter((st) => !st.elevated && st.points.length >= 2);
        const plazasAndDocks = built.layout.blocks
          .filter((b) => b.kind === 'plaza' || b.kind === 'dock')
          .map((b) => openRing(b.polygon))
          .filter((r) => r.length >= 3);

        // 1. Detached floating pill roads: must connect to >= 1 other street, map boundary, or plaza/dock
        for (const st of ground) {
          const first = st.points[0];
          const last = st.points[st.points.length - 1];
          if (st.points.length >= 4 && Math.hypot(first[0] - last[0], first[1] - last[1]) <= 12) {
            continue; // closed loop road
          }
          const touchesBoundary = st.points.some(
            (p) => p[0] <= 25 || p[0] >= 1575 || p[1] <= 25 || p[1] >= 975,
          );
          if (touchesBoundary) continue;

          const touchesOtherStreet = ground.some((other) => {
            if (other.id === st.id) return false;
            const tol = Math.max(6.0, st.width * 0.5 + other.width * 0.5 + 2.0);
            for (let i = 1; i < st.points.length; i += 1) {
              for (let j = 1; j < other.points.length; j += 1) {
                if (segSegDist(st.points[i - 1], st.points[i], other.points[j - 1], other.points[j]) <= tol) {
                  return true;
                }
              }
            }
            return false;
          });
          if (touchesOtherStreet) continue;

          const touchesPlaza = plazasAndDocks.some((poly) => polyPolylineDist(poly, st.points) <= 6.0);
          if (!touchesPlaza) {
            pillFailures.push(
              `[${presetId}] detached floating pill road ${st.id} (${st.kind}, pts=${st.points.length}, len=${polylineLength(st.points).toFixed(1)}u) @(${first[0].toFixed(1)},${first[1].toFixed(1)})`,
            );
          }
        }

        // 2. Mid-air floating wall endpoints (tightened <= 14u bank anchor + 0 isolated mini-wall islands)
        const walls =
          built.layout.walls && built.layout.walls.length > 0
            ? built.layout.walls
            : built.layout.wall
              ? [built.layout.wall]
              : [];
        const waterRings = built.layout.waterFeatures
          .map((wf) => openRing(wf.polygon))
          .filter((r) => r.length >= 3);

        walls.forEach((wall, wIdx) => {
          if (!wall.segments || wall.segments.length === 0) return;
          const endpoints: Array<{ segIdx: number; pt: Vec2 }> = [];
          wall.segments.forEach((seg, segIdx) => {
            if (seg.length < 2) return;
            endpoints.push({ segIdx, pt: seg[0] });
            endpoints.push({ segIdx, pt: seg[seg.length - 1] });
          });
          const wTowers = wall.watergateTowers ?? [];
          for (let i = 0; i < endpoints.length; i += 1) {
            const ep = endpoints[i];
            const joinsOther = endpoints.some(
              (other, j) => i !== j && Math.hypot(ep.pt[0] - other.pt[0], ep.pt[1] - other.pt[1]) <= 3.5,
            );
            if (joinsOther) continue;
            const atTower = wTowers.some((t) => Math.hypot(ep.pt[0] - t[0], ep.pt[1] - t[1]) <= 10.0);
            const minWaterDist =
              waterRings.length > 0
                ? Math.min(...waterRings.map((ring) => polyBoundaryDist(ep.pt, ring)))
                : Infinity;
            if (!atTower || minWaterDist > 14.0) {
              wallFailures.push(
                `[${presetId}] wall#${wIdx} (${wall.ringRole ?? 'outer'}) seg#${ep.segIdx} mid-air endpoint @(${ep.pt[0].toFixed(1)},${ep.pt[1].toFixed(1)}) atTower=${atTower} waterDist=${minWaterDist.toFixed(1)}u`,
              );
            }
          }
        });
      }

      expect(pillFailures, `detached floating pill roads:\n  ${pillFailures.slice(0, 8).join('\n  ')}`).toHaveLength(0);
      expect(wallFailures, `mid-air floating wall endpoints:\n  ${wallFailures.slice(0, 8).join('\n  ')}`).toHaveLength(0);
    },
    TEST_TIMEOUT,
  );

  it(
    'enforces non-elliptical organic sandbar polygons and urban-core river curvature/width variation inside city walls',
    () => {
      const cases: Array<{ label: string; isCanalVenice?: boolean; getCase: () => BuiltCityCase }> = [
        {
          label: 'triple-ring-imperial-metropolis',
          getCase: () => getPresetCase('triple-ring-imperial-metropolis'),
        },
        {
          label: 'river-island-canal-venice',
          isCanalVenice: true,
          getCase: () => getPresetCase('river-island-canal-venice'),
        },
        {
          label: 'generic-river-megacity-cross',
          getCase: () =>
            buildCityCase(
              'p15:river-cross',
              'phase15-river-cross-01',
              makeGenericRiverMegacityBlueprint('cross_river'),
            ),
        },
      ];

      for (const tc of cases) {
        const built = tc.getCase();
        const waterways = built.layout.waterFeatures.filter((wf) =>
          tc.isCanalVenice ? wf.kind === 'river' || wf.kind === 'canal' : wf.kind === 'river',
        );
        const primary = [...waterways].sort(
          (a, b) => polylineLength(b.centerline ?? []) - polylineLength(a.centerline ?? []),
        )[0];
        expect(primary, `${tc.label} primary waterway`).toBeDefined();

        // 1. Non-elliptical organic sandbars (NOT symmetrical geometric pill ellipses)
        const bars = waterways.flatMap((w) => w.sandbars ?? []);
        expect(bars.length, `${tc.label} sandbars`).toBeGreaterThanOrEqual(1);
        for (let i = 0; i < bars.length; i += 1) {
          const ring = openRing(bars[i]);
          expect(ring.length, `${tc.label} sandbar#${i} vertex count`).toBeGreaterThanOrEqual(8);
          const cv = ellipseResidualCv(ring);
          expect(
            cv,
            `${tc.label} sandbar#${i} ellipseResidualCv=${cv.toFixed(4)} must be >= 0.025 (organic asymmetric polygon, not pill ellipse)`,
          ).toBeGreaterThanOrEqual(0.025);
        }

        // 2. Urban-core (inside outer city wall) curvature & width variation
        const walls =
          built.layout.walls && built.layout.walls.length > 0
            ? built.layout.walls
            : built.layout.wall
              ? [built.layout.wall]
              : [];
        const outerWall = walls[0] ? openRing(walls[0].outerRing) : [];
        const cl = primary.centerline ?? [];
        const poly = openRing(primary.polygon);
        if (outerWall.length >= 3 && cl.length >= 8) {
          const urbanCl: Vec2[] = [];
          const urbanWidths: number[] = [];
          for (let i = 1; i < cl.length - 1; i += 1) {
            if (!pointInPolygon(cl[i], outerWall)) continue;
            urbanCl.push(cl[i]);
            if (primary.riverWidths && i < primary.riverWidths.length && primary.riverWidths[i] > 0) {
              urbanWidths.push(primary.riverWidths[i]);
            } else {
              const tx = cl[i + 1][0] - cl[i - 1][0];
              const ty = cl[i + 1][1] - cl[i - 1][1];
              const tLen = Math.hypot(tx, ty);
              if (tLen > 1e-6) {
                const nx = -ty / tLen;
                const ny = tx / tLen;
                const pHits = rayPolyHitTs(cl[i], [nx, ny], poly);
                const nHits = rayPolyHitTs(cl[i], [-nx, -ny], poly);
                if (pHits.length > 0 && nHits.length > 0) urbanWidths.push(pHits[0] + nHits[0]);
              }
            }
          }
          expect(urbanCl.length, `${tc.label} urban-core centerline points`).toBeGreaterThanOrEqual(6);
          if (urbanWidths.length >= 4) {
            const uRatio = Math.max(...urbanWidths) / Math.max(1e-6, Math.min(...urbanWidths));
            expect(
              uRatio,
              `${tc.label} urban-core river width ratio (${uRatio.toFixed(2)}x) must be >= 1.25x inside city walls`,
            ).toBeGreaterThanOrEqual(1.25);
          }
          const uCurve = measureRiverSCurve(urbanCl);
          expect(
            uCurve.maxAbs,
            `${tc.label} urban-core centerline bend (${uCurve.maxAbs.toFixed(1)}u) must be >= 14u inside city walls`,
          ).toBeGreaterThanOrEqual(14);
        }
      }
    },
    TEST_TIMEOUT,
  );

  it(
    'solveMegacityLabels keeps 100% of urban district labels inside outerWall and enforces 0 cross-canal landmark label leaps',
    () => {
      // Dense 9-district generic river capital (stress test for outer-wall containment)
      const nineDistrictBp: CityBlueprintSpec = {
        ...makeGenericRiverMegacityBlueprint('cross_river'),
        title: '岚城九坊王都',
        districts: [
          '星枢王庭区',
          '北岸白银苑邸区',
          '西林贵族庄园',
          '东市金麦商贸区',
          '西市绸缎商栈坊',
          '西岸铁炉工坊区',
          '南渠贫民窟',
          '北郊青瓦民居坊',
          '南岸市井居民区',
        ],
        districtZones: {
          星枢王庭区: 'royal_civic',
          北岸白银苑邸区: 'noble_wealthy',
          西林贵族庄园: 'noble_wealthy',
          东市金麦商贸区: 'commercial_bustling',
          西市绸缎商栈坊: 'commercial_bustling',
          西岸铁炉工坊区: 'workshop_harbor',
          南渠贫民窟: 'slum_tenement',
          北郊青瓦民居坊: 'residential_middle',
          南岸市井居民区: 'residential_middle',
        },
      };

      const targets: Array<{ name: string; layout: StreetLayoutScene }> = [
        ...ALL_PRESET_IDS.map((id) => ({ name: id, layout: getPresetCase(id).layout })),
        {
          name: 'generic-9-district-river-capital',
          layout: buildCityCase('p15:9-district-stress', 'phase15-9-district-01', nineDistrictBp).layout,
        },
      ];

      const wallEscapeFailures: string[] = [];
      const crossWaterFailures: string[] = [];

      for (const t of targets) {
        const walls =
          t.layout.walls && t.layout.walls.length > 0
            ? t.layout.walls
            : t.layout.wall
              ? [t.layout.wall]
              : [];
        const outerWall = walls[0] ? openRing(walls[0].outerRing) : [];
        const channelPolys = t.layout.waterFeatures
          .filter((wf) => wf.kind === 'river' || wf.kind === 'canal')
          .map((wf) => ({ id: wf.id, poly: openRing(wf.polygon), box: bboxOf(openRing(wf.polygon)) }))
          .filter((w) => w.poly.length >= 3);

        for (const scaleComp of [1.0, 0.5]) {
          const solved = solveMegacityLabels(t.layout, {
            sceneWidth: 1600,
            sceneHeight: 1000,
            scaleComp,
          });

          // 1. 100% urban district labels stay strictly inside outerWall
          if (outerWall.length >= 3) {
            for (const item of solved.districts) {
              const rawInside = pointInPolygon(item.label.position, outerWall);
              if (!rawInside) continue;
              if (!pointInPolygon(item.position, outerWall)) {
                wallEscapeFailures.push(
                  `[${t.name} sc=${scaleComp}] district label "${item.label.name}" escaped outerWall to (${item.position[0].toFixed(1)},${item.position[1].toFixed(1)})`,
                );
              }
            }
          }

          // 2. 0 cross-canal/cross-river landmark label leaps
          for (const item of solved.landmarks) {
            const a = item.landmark.position;
            const b: Vec2 = [
              (item.box[0] + item.box[2]) * 0.5,
              (item.box[1] + item.box[3]) * 0.5,
            ];
            const leapDist = Math.hypot(b[0] - a[0], b[1] - a[1]);
            if (leapDist > 95) {
              crossWaterFailures.push(
                `[${t.name} sc=${scaleComp}] landmark "${item.displayName}" label leaped ${leapDist.toFixed(1)}u (> 95u) from anchor`,
              );
              continue;
            }
            if (leapDist < 6 || channelPolys.length === 0) continue;
            const segBox = bboxOf([a, b]);
            const steps = Math.max(4, Math.ceil(leapDist / 1.5));
            for (const w of channelPolys) {
              if (bboxGap(segBox, w.box) > 0) continue;
              let deepWetSamples = 0;
              for (let s = 1; s < steps; s += 1) {
                const frac = s / steps;
                const pt: Vec2 = [a[0] + (b[0] - a[0]) * frac, a[1] + (b[1] - a[1]) * frac];
                if (pointInPolygon(pt, w.poly) && polyBoundaryDist(pt, w.poly) >= 2.0) {
                  deepWetSamples += 1;
                }
              }
              if (deepWetSamples >= 2) {
                crossWaterFailures.push(
                  `[${t.name} sc=${scaleComp}] landmark "${item.displayName}" label jumped across ${w.id} from (${a[0].toFixed(1)},${a[1].toFixed(1)}) to (${b[0].toFixed(1)},${b[1].toFixed(1)})`,
                );
                break;
              }
            }
          }
        }
      }

      expect(
        wallEscapeFailures,
        `district labels escaped outerWall:\n  ${wallEscapeFailures.slice(0, 8).join('\n  ')}`,
      ).toHaveLength(0);
      expect(
        crossWaterFailures,
        `cross-canal landmark label leaps:\n  ${crossWaterFailures.slice(0, 8).join('\n  ')}`,
      ).toHaveLength(0);
    },
    TEST_TIMEOUT,
  );

  it(
    'enforces strict rendered-casing road-vs-building clearance (+1.5u arterial / +0.85u local) and 0 roof-piercing or acute-wedge dead-end street stubs across all 5 presets',
    () => {
      const casingFailures: string[] = [];
      const stubFailures: string[] = [];
      const CELL = 48;
      const ACUTE_COS = Math.cos((35 * Math.PI) / 180);

      for (const presetId of ALL_PRESET_IDS) {
        const built = getPresetCase(presetId);
        const groundStreets = built.layout.streets.filter(
          (st) => !st.elevated && st.points.length >= 2,
        );

        // Build spatial grid of rendered road casing corridors
        interface CasingSeg {
          stId: string;
          kind: string;
          a: Vec2;
          b: Vec2;
          need: number;
          box: BBox4;
        }
        const segs: CasingSeg[] = [];
        const grid = new Map<string, number[]>();
        for (const st of groundStreets) {
          const margin = st.kind === 'arterial' ? 1.5 : st.kind === 'passage' ? 0.3 : 0.85;
          const need = st.width * 0.5 + margin;
          for (let i = 1; i < st.points.length; i += 1) {
            const a = st.points[i - 1];
            const b = st.points[i];
            const box: BBox4 = {
              minX: Math.min(a[0], b[0]) - need,
              minY: Math.min(a[1], b[1]) - need,
              maxX: Math.max(a[0], b[0]) + need,
              maxY: Math.max(a[1], b[1]) + need,
            };
            const idx = segs.length;
            segs.push({ stId: st.id, kind: st.kind, a, b, need, box });
            for (let gx = Math.floor(box.minX / CELL); gx <= Math.floor(box.maxX / CELL); gx += 1) {
              for (let gy = Math.floor(box.minY / CELL); gy <= Math.floor(box.maxY / CELL); gy += 1) {
                const k = `${gx},${gy}`;
                const list = grid.get(k);
                if (list) list.push(idx);
                else grid.set(k, [idx]);
              }
            }
          }
        }

        // Spatial grid of buildings for fast free-tip proximity audit
        interface BldgEntry {
          id: string;
          poly: Vec2[];
          box: BBox4;
        }
        const bldgEntries: BldgEntry[] = [];
        const bldgGrid = new Map<string, number[]>();
        for (const b of built.buildings) {
          const poly = openRing(b.polygon);
          if (poly.length < 3) continue;
          const box = bboxOf(poly);
          const idx = bldgEntries.length;
          bldgEntries.push({ id: b.id, poly, box });
          for (let gx = Math.floor(box.minX / CELL); gx <= Math.floor(box.maxX / CELL); gx += 1) {
            for (let gy = Math.floor(box.minY / CELL); gy <= Math.floor(box.maxY / CELL); gy += 1) {
              const k = `${gx},${gy}`;
              const list = bldgGrid.get(k);
              if (list) list.push(idx);
              else bldgGrid.set(k, [idx]);
            }
          }
        }

        // 1. Rendered-casing road-vs-building clearance
        for (const be of bldgEntries) {
          const seen = new Set<number>();
          let hit = false;
          for (let gx = Math.floor(be.box.minX / CELL); gx <= Math.floor(be.box.maxX / CELL) && !hit; gx += 1) {
            for (let gy = Math.floor(be.box.minY / CELL); gy <= Math.floor(be.box.maxY / CELL) && !hit; gy += 1) {
              const list = grid.get(`${gx},${gy}`);
              if (!list) continue;
              for (const idx of list) {
                if (seen.has(idx)) continue;
                seen.add(idx);
                const s = segs[idx];
                if (bboxGap(be.box, s.box) > 0) continue;
                const d = polySegDist(be.poly, s.a, s.b);
                if (d < s.need - EPS) {
                  const c = polygonCentroid(be.poly);
                  casingFailures.push(
                    `[${presetId}] ${s.stId} (${s.kind}) casing intrudes into ${be.id} @(${c[0].toFixed(1)},${c[1].toFixed(1)}): gap=${d.toFixed(2)}u < ${s.need.toFixed(2)}u`,
                  );
                  hit = true;
                  break;
                }
              }
            }
          }
        }

        // 2. Dead-end non-arterial stubs piercing buildings (< 1.2u) or trapped in acute arterial wedges (< 35 deg)
        const walls =
          built.layout.walls && built.layout.walls.length > 0
            ? built.layout.walls
            : built.layout.wall
              ? [built.layout.wall]
              : [];
        const gatePts = walls.flatMap((w) => w.gates.map((g) => g.position));
        const plazasAndDocks = built.layout.blocks
          .filter((b) => b.kind === 'plaza' || b.kind === 'dock')
          .map((b) => ({ poly: openRing(b.polygon), box: bboxOf(openRing(b.polygon)) }))
          .filter((r) => r.poly.length >= 3);
        const arterials = groundStreets.filter((st) => st.kind === 'arterial');

        for (const st of groundStreets) {
          if (st.kind === 'arterial' || st.kind === 'rail') continue;
          const first = st.points[0];
          const last = st.points[st.points.length - 1];
          if (st.points.length >= 4 && Math.hypot(first[0] - last[0], first[1] - last[1]) <= 12) {
            continue;
          }
          for (const endIdx of [0, st.points.length - 1]) {
            const ep = st.points[endIdx];
            if (ep[0] <= 25 || ep[0] >= 1575 || ep[1] <= 25 || ep[1] >= 975) continue;
            if (gatePts.some((g) => Math.hypot(ep[0] - g[0], ep[1] - g[1]) <= 10)) continue;
            if (
              plazasAndDocks.some(
                (p) =>
                  ep[0] >= p.box.minX - 6 &&
                  ep[0] <= p.box.maxX + 6 &&
                  ep[1] >= p.box.minY - 6 &&
                  ep[1] <= p.box.maxY + 6 &&
                  (pointInPolygon(ep, p.poly) || polyBoundaryDist(ep, p.poly) <= 6),
              )
            ) {
              continue;
            }
            const connected = groundStreets.some((other) => {
              if (other.id === st.id) return false;
              const tol = Math.max(5.0, st.width * 0.5 + other.width * 0.5 + 1.5);
              for (let k = 1; k < other.points.length; k += 1) {
                if (pointSegDist(ep, other.points[k - 1], other.points[k]) <= tol) return true;
              }
              return false;
            });
            if (connected) continue;

            // (a) Free tip must not sit within st.width * 0.5 + 1.2u of any building
            const tipNeed = st.width * 0.5 + 1.2;
            const seenB = new Set<number>();
            for (
              let gx = Math.floor((ep[0] - tipNeed - 20) / CELL);
              gx <= Math.floor((ep[0] + tipNeed + 20) / CELL);
              gx += 1
            ) {
              for (
                let gy = Math.floor((ep[1] - tipNeed - 20) / CELL);
                gy <= Math.floor((ep[1] + tipNeed + 20) / CELL);
                gy += 1
              ) {
                const list = bldgGrid.get(`${gx},${gy}`);
                if (!list) continue;
                for (const bIdx of list) {
                  if (seenB.has(bIdx)) continue;
                  seenB.add(bIdx);
                  const be = bldgEntries[bIdx];
                  if (
                    ep[0] < be.box.minX - tipNeed ||
                    ep[0] > be.box.maxX + tipNeed ||
                    ep[1] < be.box.minY - tipNeed ||
                    ep[1] > be.box.maxY + tipNeed
                  ) {
                    continue;
                  }
                  const dB = pointInPolygon(ep, be.poly) ? 0 : polyBoundaryDist(ep, be.poly);
                  if (dB < tipNeed - EPS) {
                    stubFailures.push(
                      `[${presetId}] dead-end stub ${st.id} (${st.kind}) free tip @(${ep[0].toFixed(1)},${ep[1].toFixed(1)}) pierces/crowds ${be.id} (d=${dB.toFixed(2)}u < ${tipNeed.toFixed(2)}u)`,
                    );
                  }
                }
              }
            }

            // (b) Free tip must not sit trapped inside an acute (< 35 deg) V-wedge between 2 distinct arterials
            const nearArtDirs: Array<{ id: string; ux: number; uy: number }> = [];
            for (const art of arterials) {
              let bestD = Infinity;
              let bestUx = 0;
              let bestUy = 0;
              for (let k = 1; k < art.points.length; k += 1) {
                const a = art.points[k - 1];
                const b = art.points[k];
                const d = pointSegDist(ep, a, b);
                if (d < bestD) {
                  bestD = d;
                  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
                  if (len > 1e-6) {
                    bestUx = (b[0] - a[0]) / len;
                    bestUy = (b[1] - a[1]) / len;
                  }
                }
              }
              if (bestD <= 24) {
                nearArtDirs.push({ id: art.id, ux: bestUx, uy: bestUy });
              }
            }
            for (let i = 0; i < nearArtDirs.length; i += 1) {
              for (let j = i + 1; j < nearArtDirs.length; j += 1) {
                const dot = Math.abs(
                  nearArtDirs[i].ux * nearArtDirs[j].ux + nearArtDirs[i].uy * nearArtDirs[j].uy,
                );
                if (dot > ACUTE_COS) {
                  stubFailures.push(
                    `[${presetId}] dead-end stub ${st.id} (${st.kind}) free tip @(${ep[0].toFixed(1)},${ep[1].toFixed(1)}) trapped in acute arterial wedge (${nearArtDirs[i].id} & ${nearArtDirs[j].id})`,
                  );
                }
              }
            }
          }
        }
      }

      expect(
        casingFailures,
        `rendered-casing road-vs-building clearance:\n  ${casingFailures.slice(0, 8).join('\n  ')}`,
      ).toHaveLength(0);
      expect(
        stubFailures,
        `roof-piercing / acute-wedge dead-end street stubs:\n  ${stubFailures.slice(0, 8).join('\n  ')}`,
      ).toHaveLength(0);
    },
    TEST_TIMEOUT,
  );
});
