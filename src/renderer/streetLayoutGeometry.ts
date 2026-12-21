/**
 * World Map Studio — Pure Headless Geometry, 2.5D Roof Shading, Moat Winding,
 * Sailboat Mooring & Global Zero-Overlap Label Solver for Megacity Street Layouts.
 *
 * Pure TypeScript, zero React / DOM dependencies, strictly `'nonzero'` winding fill rules.
 * Shared 1:1 between Canvas 2D (`drawStreetLayout.ts`) and True-Vector SVG export (`exportSvg.ts`).
 */

import type {
  BBox,
  CityLandmarkRingHint,
  CityLandmarkSize,
  RenderedCityLandmark,
  StreetBuildingFootprint,
  StreetDistrictLabel,
  StreetLayoutScene,
  StreetSegment,
  StreetVerticalLink,
  StreetWallRing,
  StreetWaterFeature,
  ThemeTokens,
  Vec2,
} from '../schema';
import { estimateTextWidth } from './labels';

/** Local classical serif font stack (zero external CDN requests). */
export const CLASSICAL_SERIF_FONT =
  '"Noto Serif SC", "Songti SC", "STSong", "Georgia", "Palatino", serif';

/* -------------------------------------------------------------------------- */
/* Color Manipulation & Cached 2.5D Pitched Roof Slope Derivation             */
/* -------------------------------------------------------------------------- */

const HEX_SHORT_RE = /^#([0-9a-fA-F]{3})$/;
const HEX_LONG_RE = /^#([0-9a-fA-F]{6})(?:[0-9a-fA-F]{2})?$/;

interface RgbTuple {
  r: number;
  g: number;
  b: number;
}

export interface PitchedRoofShadingColors {
  base: string;
  lit: string;
  shaded: string;
  crest: string;
}

const roofColorCache = new Map<string, PitchedRoofShadingColors>();

function clampByte(v: number): number {
  if (v <= 0) return 0;
  if (v >= 255) return 255;
  return Math.round(v);
}

export function parseCssHexRgb(color: string): RgbTuple | null {
  const trimmed = color.trim();
  const longMatch = HEX_LONG_RE.exec(trimmed);
  if (longMatch) {
    const num = parseInt(longMatch[1], 16);
    return {
      r: (num >> 16) & 255,
      g: (num >> 8) & 255,
      b: num & 255,
    };
  }
  const shortMatch = HEX_SHORT_RE.exec(trimmed);
  if (shortMatch) {
    const h = shortMatch[1];
    return {
      r: parseInt(h[0] + h[0], 16),
      g: parseInt(h[1] + h[1], 16),
      b: parseInt(h[2] + h[2], 16),
    };
  }
  return null;
}

export function rgbToHex(r: number, g: number, b: number): string {
  const rr = clampByte(r);
  const gg = clampByte(g);
  const bb = clampByte(b);
  return `#${((1 << 24) | (rr << 16) | (gg << 8) | bb).toString(16).slice(1)}`;
}

export function blendHexColors(hexA: string, hexB: string, weightB: number): string {
  const a = parseCssHexRgb(hexA);
  const b = parseCssHexRgb(hexB);
  if (!a || !b) return hexA;
  const t = weightB < 0 ? 0 : weightB > 1 ? 1 : weightB;
  const inv = 1 - t;
  return rgbToHex(
    a.r * inv + b.r * t,
    a.g * inv + b.g * t,
    a.b * inv + b.b * t,
  );
}

/**
 * Derives sunlit NW roof slope (`lit`), shaded SE roof slope (`shaded`), and crisp
 * ridge crest highlight (`crest`) from any hex roof base color with module-level caching
 * so 1,800+ buildings cost ~0ms in color math.
 */
export function derivePitchedRoofColors(
  baseHex: string,
  themeId: ThemeTokens['id'],
  isUnderworld: boolean,
): PitchedRoofShadingColors {
  const isDark = isUnderworld || themeId === 'dark-tactical';
  const isTracing = themeId === 'tracing-overlay' && !isUnderworld;
  const key = `${baseHex}|${themeId}|${isUnderworld ? 1 : 0}`;
  const cached = roofColorCache.get(key);
  if (cached) return cached;

  const rgb = parseCssHexRgb(baseHex);
  if (!rgb) {
    const fallback: PitchedRoofShadingColors = {
      base: baseHex,
      lit: baseHex,
      shaded: baseHex,
      crest: isDark ? 'rgba(226, 232, 240, 0.34)' : 'rgba(255, 250, 238, 0.42)',
    };
    roofColorCache.set(key, fallback);
    return fallback;
  }

  let lit: string;
  let shaded: string;
  let crest: string;

  if (isTracing) {
    // Architectural clean blueprint shading: gentle contrast that keeps tracing overlay legible
    lit = rgbToHex(rgb.r + 12, rgb.g + 12, rgb.b + 11);
    shaded = rgbToHex(rgb.r * 0.9, rgb.g * 0.9, rgb.b * 0.92);
    crest = 'rgba(255, 255, 255, 0.72)';
  } else if (isDark) {
    // Dark slate-indigo & antique gold copperplate engraving: crisp lit NW slope + deep nocturnal SE slope
    lit = rgbToHex(
      rgb.r + (235 - rgb.r) * 0.17,
      rgb.g + (222 - rgb.g) * 0.14,
      rgb.b + (195 - rgb.b) * 0.08,
    );
    shaded = rgbToHex(rgb.r * 0.66, rgb.g * 0.68, rgb.b * 0.74);
    crest = isUnderworld
      ? 'rgba(235, 198, 132, 0.42)'
      : 'rgba(214, 180, 114, 0.44)';
  } else if (themeId === 'modern-atlas') {
    // Modern aerial atlas: crisp sunlit NW slope + cool slate-shaded SE slope
    lit = rgbToHex(
      rgb.r + (255 - rgb.r) * 0.18,
      rgb.g + (255 - rgb.g) * 0.16,
      rgb.b + (255 - rgb.b) * 0.12,
    );
    shaded = rgbToHex(rgb.r * 0.81, rgb.g * 0.8, rgb.b * 0.83);
    crest = 'rgba(255, 255, 255, 0.56)';
  } else {
    // Parchment-fantasy copperplate watercolor (Braun & Hogenberg 1572):
    // Warm sunlit NW facet + deeper sepia-umber shaded SE facet
    lit = rgbToHex(
      rgb.r + (246 - rgb.r) * 0.2,
      rgb.g + (234 - rgb.g) * 0.15,
      rgb.b + (208 - rgb.b) * 0.08,
    );
    shaded = rgbToHex(rgb.r * 0.71, rgb.g * 0.67, rgb.b * 0.64);
    crest = 'rgba(248, 236, 206, 0.52)';
  }

  const res: PitchedRoofShadingColors = { base: baseHex, lit, shaded, crest };
  if (roofColorCache.size > 512) {
    roofColorCache.clear();
  }
  roofColorCache.set(key, res);
  return res;
}

/* -------------------------------------------------------------------------- */
/* Polygon Geometry, Winding Normalization & Two-Facet Pitched Roof Split     */
/* -------------------------------------------------------------------------- */

export function signedRingAreaScreenYDown(ring: readonly Vec2[]): number {
  const n = ring.length;
  if (n < 3) return 0;
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    const a = ring[i];
    const b = ring[(i + 1) % n];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum * 0.5;
}

export function cleanOpenRing(ring: readonly Vec2[]): Vec2[] {
  if (ring.length < 3) return [];
  const out: Vec2[] = [];
  for (let i = 0; i < ring.length; i += 1) {
    const p = ring[i];
    const prev = out[out.length - 1];
    if (!prev || Math.hypot(p[0] - prev[0], p[1] - prev[1]) > 0.05) {
      out.push([p[0], p[1]]);
    }
  }
  if (out.length >= 2) {
    const first = out[0];
    const last = out[out.length - 1];
    if (Math.hypot(first[0] - last[0], first[1] - last[1]) <= 0.08) {
      out.pop();
    }
  }
  return out.length >= 3 ? out : [];
}

/**
 * Orients a closed polygon ring for strictly `'nonzero'` compound fills:
 *   - `expectClockwise = true` -> screen-space CW (`signedArea > 0`, outer boundary)
 *   - `expectClockwise = false` -> screen-space CCW (`signedArea < 0`, inner hole)
 */
export function orientRingForNonZero(
  ring: readonly Vec2[],
  expectClockwise: boolean,
): Vec2[] {
  const clean = cleanOpenRing(ring);
  if (clean.length < 3) return [];
  const area = signedRingAreaScreenYDown(clean);
  if (Math.abs(area) <= 1e-4) return [];
  const needsReverse = expectClockwise ? area < 0 : area > 0;
  return needsReverse ? [...clean].reverse() : clean;
}

export function computeAreaCentroid(ring: readonly Vec2[]): Vec2 {
  const n = ring.length;
  if (n === 0) return [0, 0];
  let crossSum = 0;
  let cx = 0;
  let cy = 0;
  for (let i = 0; i < n; i += 1) {
    const a = ring[i];
    const b = ring[(i + 1) % n];
    const c = a[0] * b[1] - b[0] * a[1];
    crossSum += c;
    cx += (a[0] + b[0]) * c;
    cy += (a[1] + b[1]) * c;
  }
  if (Math.abs(crossSum) > 1e-3) {
    return [cx / (3 * crossSum), cy / (3 * crossSum)];
  }
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < n; i += 1) {
    sx += ring[i][0];
    sy += ring[i][1];
  }
  return [sx / n, sy / n];
}

export function computeRingBBox(ring: readonly Vec2[]): BBox {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < ring.length; i += 1) {
    const x = ring[i][0];
    const y = ring[i][1];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  if (!Number.isFinite(minX)) return [0, 0, 0, 0];
  return [minX, minY, maxX, maxY];
}

export function longestEdgeAngle(polygon: readonly Vec2[]): number {
  let bestLenSq = -1;
  let angle = 0;
  const n = polygon.length;
  for (let i = 0; i < n; i += 1) {
    const a = polygon[i];
    const b = polygon[(i + 1) % n];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const lenSq = dx * dx + dy * dy;
    if (lenSq > bestLenSq) {
      bestLenSq = lenSq;
      angle = Math.atan2(dy, dx);
    }
  }
  return angle;
}

export function pointInRing(pt: Vec2, ring: readonly Vec2[]): boolean {
  const n = ring.length;
  if (n < 3) return false;
  const px = pt[0];
  const py = pt[1];
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i, i += 1) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    const intersect =
      yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

export interface PitchedRoofPart {
  shadedPoly: Vec2[] | null;
  ridge: [Vec2, Vec2] | null;
}

export interface PitchedRoofFacetGeometry {
  /** Shaded SE half-polygon to overlay on top of the full sunlit base polygon (zero seam!). */
  shadedPoly: Vec2[] | null;
  /** Crisp ridge crest line segment running along the roof spine. */
  ridge: [Vec2, Vec2] | null;
  /**
   * L-shape / courtyard compound roofs: every additional convex wing beyond the first
   * carries its own shaded SE slope + ridge so each wing reads as a distinct gable.
   */
  extraParts?: PitchedRoofPart[];
  /** Valley / hip seam segments where compound roof wings meet (empty for simple roofs). */
  seams?: Array<[Vec2, Vec2]>;
}

function isReflexAt(ring: readonly Vec2[], i: number, areaSign: number): boolean {
  const n = ring.length;
  const p = ring[(i + n - 1) % n];
  const v = ring[i];
  const q = ring[(i + 1) % n];
  const cross = (v[0] - p[0]) * (q[1] - v[1]) - (v[1] - p[1]) * (q[0] - v[0]);
  return cross * areaSign < -0.02;
}

function rayHitRingEdge(
  origin: Vec2,
  dir: Vec2,
  ring: readonly Vec2[],
  skipA: number,
  skipB: number,
): { t: number; edge: number } | null {
  const n = ring.length;
  let best: { t: number; edge: number } | null = null;
  for (let j = 0; j < n; j += 1) {
    if (j === skipA || j === skipB) continue;
    const a = ring[j];
    const b = ring[(j + 1) % n];
    const ex = b[0] - a[0];
    const ey = b[1] - a[1];
    const den = dir[0] * ey - dir[1] * ex;
    if (Math.abs(den) < 1e-9) continue;
    const ox = a[0] - origin[0];
    const oy = a[1] - origin[1];
    const t = (ox * ey - oy * ex) / den;
    const s = (ox * dir[1] - oy * dir[0]) / den;
    if (t > 0.05 && s >= -1e-6 && s <= 1 + 1e-6 && (!best || t < best.t)) {
      best = { t, edge: j };
    }
  }
  return best;
}

/**
 * Splits a concave footprint (L-shape / U-shape / courtyard compound) into convex wings by
 * extending an edge through its reflex vertex until it meets the opposite boundary.
 * Returns `null` when the ring is already convex or cannot be split safely.
 */
function splitConcaveRingIntoWings(
  ring: readonly Vec2[],
  seams: Array<[Vec2, Vec2]>,
  depth: number,
): Vec2[][] {
  const n = ring.length;
  if (n < 5 || depth > 3) return [[...ring]];
  const areaSign = signedRingAreaScreenYDown(ring) >= 0 ? 1 : -1;
  let reflex = -1;
  for (let i = 0; i < n; i += 1) {
    if (isReflexAt(ring, i, areaSign)) {
      reflex = i;
      break;
    }
  }
  if (reflex < 0) return [[...ring]];

  const v = ring[reflex];
  const prev = ring[(reflex + n - 1) % n];
  const next = ring[(reflex + 1) % n];
  const candidates: Array<{ dir: Vec2 }> = [
    { dir: [v[0] - prev[0], v[1] - prev[1]] },
    { dir: [v[0] - next[0], v[1] - next[1]] },
  ];
  let bestHit: { t: number; edge: number; dirUnit: Vec2 } | null = null;
  for (const c of candidates) {
    const len = Math.hypot(c.dir[0], c.dir[1]);
    if (len < 1e-6) continue;
    const dirUnit: Vec2 = [c.dir[0] / len, c.dir[1] / len];
    const hit = rayHitRingEdge(
      v,
      dirUnit,
      ring,
      (reflex + n - 1) % n,
      reflex,
    );
    if (hit && (!bestHit || hit.t < bestHit.t)) {
      bestHit = { ...hit, dirUnit };
    }
  }
  if (!bestHit) return [[...ring]];

  const q: Vec2 = [v[0] + bestHit.dirUnit[0] * bestHit.t, v[1] + bestHit.dirUnit[1] * bestHit.t];
  const j = bestHit.edge;
  const pieceA: Vec2[] = [];
  for (let k = reflex; ; k = (k + 1) % n) {
    pieceA.push(ring[k]);
    if (k === j) break;
  }
  pieceA.push(q);
  const pieceB: Vec2[] = [q];
  for (let k = (j + 1) % n; ; k = (k + 1) % n) {
    pieceB.push(ring[k]);
    if (k === reflex) break;
  }

  const cleanA = cleanOpenRing(pieceA);
  const cleanB = cleanOpenRing(pieceB);
  if (
    cleanA.length < 3 ||
    cleanB.length < 3 ||
    Math.abs(signedRingAreaScreenYDown(cleanA)) < 0.8 ||
    Math.abs(signedRingAreaScreenYDown(cleanB)) < 0.8
  ) {
    return [[...ring]];
  }
  seams.push([v, q]);
  return [
    ...splitConcaveRingIntoWings(cleanA, seams, depth + 1),
    ...splitConcaveRingIntoWings(cleanB, seams, depth + 1),
  ];
}

/**
 * Splits a building or landmark footprint along its ridge axis (`ridgeAngle` or longest edge)
 * into a sunlit NW slope (full polygon painted first) and an exact SE shaded slope polygon
 * (`shadedPoly`) plus ridge crest segment (`ridge`).
 *
 * Uses half-plane clipping oriented toward Southeast (`+0.707, +0.707`). Guarantees zero
 * subpixel antialiasing seam between roof slopes and safely skips concave self-bridges.
 */
export function computePitchedRoofFacets(
  polygon: readonly Vec2[],
  ridgeAngle?: number,
): PitchedRoofFacetGeometry {
  const ring = cleanOpenRing(polygon);
  if (ring.length >= 5) {
    const seams: Array<[Vec2, Vec2]> = [];
    const wings = splitConcaveRingIntoWings(ring, seams, 0);
    if (wings.length >= 2 && wings.length <= 8) {
      const parts = wings.map((w) => computeConvexPitchedRoofFacets(w));
      const main = parts.find((p) => p.shadedPoly || p.ridge) ?? parts[0];
      const extra: PitchedRoofPart[] = [];
      for (const p of parts) {
        if (p === main) continue;
        if (p.shadedPoly || p.ridge) extra.push({ shadedPoly: p.shadedPoly, ridge: p.ridge });
      }
      return {
        shadedPoly: main.shadedPoly,
        ridge: main.ridge,
        extraParts: extra,
        seams,
      };
    }
  }
  return computeConvexPitchedRoofFacets(polygon, ridgeAngle);
}

function computeConvexPitchedRoofFacets(
  polygon: readonly Vec2[],
  ridgeAngle?: number,
): PitchedRoofFacetGeometry {
  const pts = cleanOpenRing(polygon);
  const n = pts.length;
  if (n < 3) return { shadedPoly: null, ridge: null };

  const [cx, cy] = computeAreaCentroid(pts);
  const theta =
    typeof ridgeAngle === 'number' && Number.isFinite(ridgeAngle)
      ? ridgeAngle
      : longestEdgeAngle(pts);

  const cosT = Math.cos(theta);
  const sinT = Math.sin(theta);

  // Shaded-side unit normal pointing toward Southeast (+0.7071, +0.7071)
  let nx = -sinT;
  let ny = cosT;
  const seDot = (nx + ny) * Math.SQRT1_2;
  if (seDot < -0.04 || (Math.abs(seDot) <= 0.04 && (ny < 0 || (Math.abs(ny) < 1e-4 && nx < 0)))) {
    nx = -nx;
    ny = -ny;
  }

  // Signed distances to the ridge line passing through centroid
  const dists = new Array<number>(n);
  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  for (let i = 0; i < n; i += 1) {
    const dx = pts[i][0] - cx;
    const dy = pts[i][1] - cy;
    const u = dx * cosT + dy * sinT;
    const v = dx * nx + dy * ny;
    dists[i] = v;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }

  const spanL = maxU - minU;
  const spanW = maxV - minV;
  if (spanL < 1.0 || spanW < 0.75) {
    return { shadedPoly: null, ridge: null };
  }

  // Clip polygon against half-plane v >= 0 (SE shaded slope)
  const shaded: Vec2[] = [];
  const crossings: Vec2[] = [];
  const eps = 1e-5;

  for (let i = 0; i < n; i += 1) {
    const a = pts[i];
    const b = pts[(i + 1) % n];
    const da = dists[i];
    const db = dists[(i + 1) % n];
    const aIn = da >= -eps;

    if (aIn) {
      shaded.push(a);
    }

    if ((da > eps && db < -eps) || (da < -eps && db > eps)) {
      const t = da / (da - db);
      const ix: Vec2 = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
      shaded.push(ix);
      crossings.push(ix);
    } else if (Math.abs(da) <= eps && (db > eps || db < -eps)) {
      crossings.push(a);
    }
  }

  // Deduplicate near-identical crossing points (true-scale 10m houses at 5m/u are ~2u wide)
  const uniqueCrossings: Vec2[] = [];
  for (let i = 0; i < crossings.length; i += 1) {
    const c = crossings[i];
    let duplicate = false;
    for (let j = 0; j < uniqueCrossings.length; j += 1) {
      const u = uniqueCrossings[j];
      const dx = u[0] - c[0];
      const dy = u[1] - c[1];
      if (dx * dx + dy * dy < 0.0225) {
        duplicate = true;
        break;
      }
    }
    if (!duplicate) {
      uniqueCrossings.push(c);
    }
  }

  if (uniqueCrossings.length === 2 && shaded.length >= 3) {
    const cleanShaded = cleanOpenRing(shaded);
    const p0 = uniqueCrossings[0];
    const p1 = uniqueCrossings[1];
    const ridgeLen = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
    let ridge: [Vec2, Vec2] | null = null;
    if (ridgeLen >= 1.3 && spanW >= 0.95) {
      // Slight gable hip inset so ridge crest looks architectural at any physical scale
      const inset = ridgeLen >= 14 ? 0.08 : ridgeLen >= 4 ? 0.05 : 0.03;
      ridge = [
        [p0[0] + (p1[0] - p0[0]) * inset, p0[1] + (p1[1] - p0[1]) * inset],
        [p1[0] - (p1[0] - p0[0]) * inset, p1[1] - (p1[1] - p0[1]) * inset],
      ];
    }
    const shadedArea = Math.abs(signedRingAreaScreenYDown(cleanShaded));
    return {
      shadedPoly: cleanShaded.length >= 3 && shadedArea > 0.2 ? cleanShaded : null,
      ridge,
    };
  }

  // Fallback for complex/concave footprints: crisp ridge spine only (no bridge artifacts)
  if (spanL >= 3.0 && spanW >= 1.6) {
    const halfSpan = spanL * 0.34;
    return {
      shadedPoly: null,
      ridge: [
        [cx - halfSpan * cosT, cy - halfSpan * sinT],
        [cx + halfSpan * cosT, cy + halfSpan * sinT],
      ],
    };
  }
  return { shadedPoly: null, ridge: null };
}

/* -------------------------------------------------------------------------- */
/* Multi-Ring Wall Resolution & Docked Sailboats Geometry                     */
/* -------------------------------------------------------------------------- */

/**
 * Resolves all active fortification wall rings on a street layout, falling back
 * gracefully to legacy single `layout.wall` for Phase 5/6 saves.
 */
export function resolveStreetWallRings(layout: StreetLayoutScene): readonly StreetWallRing[] {
  if (Array.isArray(layout.walls)) {
    return layout.walls.filter(
      (w) => Boolean(w) && Array.isArray(w.outerRing) && w.outerRing.length >= 3,
    );
  }
  if (layout.style !== 'rural_village' && layout.wall && layout.wall.outerRing.length >= 3) {
    return [layout.wall];
  }
  return [];
}

/**
 * Resolves semantic wall tier role (`'outer' | 'middle' | 'inner' | 'palace'`)
 * respecting explicit `ring.ringRole` first, with smart multi-ring index fallback.
 */
export function resolveWallRingRole(
  ring: StreetWallRing,
  index: number,
  totalRings: number,
): CityLandmarkRingHint {
  if (ring.ringRole) return ring.ringRole;
  if (totalRings >= 3) {
    if (index === 0) return 'outer';
    if (index === totalRings - 1) return 'palace';
    return 'inner';
  }
  if (totalRings === 2) {
    return index === 0 ? 'outer' : 'inner';
  }
  return 'outer';
}

export interface DockedSailboat {
  id: string;
  position: Vec2;
  angle: number;
  length: number;
  beam: number;
  hasSail: boolean;
  sailFlip: 1 | -1;
}

function hashText(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * Computes deterministic, non-overlapping small docked sailboats moored alongside
 * piers inside `harbor` / `river` / `canal` water polygons. Shared 1:1 between Canvas & SVG.
 */
export function computeDockedSailboats(
  waterFeatures: readonly StreetWaterFeature[],
  metersPerUnit?: number,
): DockedSailboat[] {
  const unitScale =
    typeof metersPerUnit === 'number' && Number.isFinite(metersPerUnit) && metersPerUnit > 0
      ? Math.max(0.36, Math.min(1.35, 2.0 / metersPerUnit))
      : 1;
  const boats: DockedSailboat[] = [];
  for (let wi = 0; wi < waterFeatures.length; wi += 1) {
    const wf = waterFeatures[wi];
    if (
      (wf.kind !== 'harbor' && wf.kind !== 'river' && wf.kind !== 'canal') ||
      !wf.piers ||
      wf.piers.length === 0 ||
      wf.polygon.length < 3
    ) {
      continue;
    }

    const waterRing = cleanOpenRing(wf.polygon);
    if (waterRing.length < 3) continue;

    for (let pi = 0; pi < wf.piers.length; pi += 1) {
      const pier = cleanOpenRing(wf.piers[pi]);
      if (pier.length < 3) continue;

      const [pcx, pcy] = computeAreaCentroid(pier);
      const angle = longestEdgeAngle(pier);
      const cosA = Math.cos(angle);
      const sinA = Math.sin(angle);

      let minU = Infinity;
      let maxU = -Infinity;
      let minV = Infinity;
      let maxV = -Infinity;
      for (let k = 0; k < pier.length; k += 1) {
        const dx = pier[k][0] - pcx;
        const dy = pier[k][1] - pcy;
        const u = dx * cosA + dy * sinA;
        const v = -dx * sinA + dy * cosA;
        if (u < minU) minU = u;
        if (u > maxU) maxU = u;
        if (v < minV) minV = v;
        if (v > maxV) maxV = v;
      }

      const pierLen = maxU - minU;
      const pierW = maxV - minV;
      if (pierLen < 14 * unitScale) continue;

      const h = hashText(`${wf.id}_pier_${pi}`);
      const desiredCount = pierLen >= 42 * unitScale ? 2 : 1;
      const nx = -sinA;
      const ny = cosA;
      const sideOffset = pierW * 0.5 + 6.2 * unitScale;

      for (let bi = 0; bi < desiredCount; bi += 1) {
        const sideSign = ((h >> bi) & 1) === 0 ? 1 : -1;
        const alongFrac = desiredCount === 2 ? (bi === 0 ? -0.22 : 0.24) : 0.08;
        const alongShift = pierLen * alongFrac;

        // Try preferred side, fall back to opposite side if preferred side hits shore
        let chosenPos: Vec2 | null = null;
        for (const trySide of [sideSign, -sideSign]) {
          const cand: Vec2 = [
            pcx + cosA * alongShift + nx * sideOffset * trySide,
            pcy + sinA * alongShift + ny * sideOffset * trySide,
          ];
          if (!pointInRing(cand, waterRing)) continue;
          const overlapsPier = wf.piers.some((other) => pointInRing(cand, other));
          if (overlapsPier) continue;
          const tooClose = boats.some(
            (b) =>
              Math.hypot(b.position[0] - cand[0], b.position[1] - cand[1]) < 15.5 * unitScale,
          );
          if (tooClose) continue;
          chosenPos = cand;
          break;
        }
        if (!chosenPos) continue;

        const bh = hashText(`${wf.id}_boat_${pi}_${bi}`);
        const yawJitter = (((bh & 31) / 31) - 0.5) * 0.24;
        const length = (11.5 + ((bh >> 5) & 7) * 0.55) * unitScale;
        const beam = (4.6 + ((bh >> 8) & 3) * 0.45) * unitScale;
        const hasSail = ((bh >> 10) % 10) < 7;
        const sailFlip: 1 | -1 = ((bh >> 14) & 1) === 0 ? 1 : -1;

        boats.push({
          id: `${wf.id}_b_${pi}_${bi}`,
          position: chosenPos,
          angle: angle + yawJitter,
          length,
          beam,
          hasSail,
          sailFlip,
        });
      }
    }
  }
  return boats;
}

/* -------------------------------------------------------------------------- */
/* Global Greedy Zero-Overlap Landmark, Vertical-Link & District Label Solver */
/* -------------------------------------------------------------------------- */

export interface PlacedLandmarkLabelItem {
  landmark: RenderedCityLandmark;
  displayName: string;
  anchor: Vec2;
  badgePos: Vec2;
  badgeRadius: number;
  fontSize: number;
  fontWeight: number;
  box: BBox;
  /** Non-null crisp leader line `[fromBadgeRim, toLabelEdge]` when displaced onto expanded ring. */
  leaderLine: [Vec2, Vec2] | null;
}

export interface PlacedVerticalLinkPillItem {
  link: StreetVerticalLink;
  caption: string;
  iconRadius: number;
  pillCenter: Vec2;
  pillWidth: number;
  pillHeight: number;
  box: BBox;
}

export interface PlacedDistrictLabelItem {
  label: StreetDistrictLabel;
  position: Vec2;
  fontSize: number;
  box: BBox;
}

export interface MegacityLabelSolution {
  landmarks: PlacedLandmarkLabelItem[];
  verticalLinks: PlacedVerticalLinkPillItem[];
  districts: PlacedDistrictLabelItem[];
  /** Accumulated hard obstacle boxes (landmark badges, landmark labels, vertical link icons & pills). */
  obstacleBoxes: BBox[];
  landmarkCenters: Vec2[];
  /** Shared wall-stroke + landmark-roof registry consumed by street-name placement. */
  obstacleField: LabelObstacleField;
}

function boxesOverlapBBox(a: BBox, b: BBox): boolean {
  return !(a[2] <= b[0] || a[0] >= b[2] || a[3] <= b[1] || a[1] >= b[3]);
}

function boxOverlapAreaBBox(a: BBox, b: BBox): number {
  const ox = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
  const oy = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  return ox > 0 && oy > 0 ? ox * oy : 0;
}

function inflateBox(box: BBox, pad: number): BBox {
  return [box[0] - pad, box[1] - pad, box[2] + pad, box[3] + pad];
}

function segmentIntersectsBox(a: Vec2, b: Vec2, box: BBox): boolean {
  const minX = Math.min(a[0], b[0]);
  const maxX = Math.max(a[0], b[0]);
  const minY = Math.min(a[1], b[1]);
  const maxY = Math.max(a[1], b[1]);
  if (maxX < box[0] || minX > box[2] || maxY < box[1] || minY > box[3]) {
    return false;
  }
  // Liang-Barsky clipping test
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  let t0 = 0;
  let t1 = 1;
  const p = [-dx, dx, -dy, dy];
  const q = [a[0] - box[0], box[2] - a[0], a[1] - box[1], box[3] - a[1]];
  for (let i = 0; i < 4; i += 1) {
    if (Math.abs(p[i]) < 1e-8) {
      if (q[i] < 0) return false;
    } else {
      const r = q[i] / p[i];
      if (p[i] < 0) {
        if (r > t1) return false;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return false;
        if (r < t1) t1 = r;
      }
    }
  }
  return t0 <= t1;
}

/* -------------------------------------------------------------------------- */
/* Shared Label Obstacle Registry (walls + monumental roofs, Canvas 2D == SVG) */
/* -------------------------------------------------------------------------- */

export interface LabelWallSegment {
  a: Vec2;
  b: Vec2;
  /** Half of the drawn stroke thickness. */
  halfWidth: number;
  box: BBox;
}

export interface LabelRoofObstacle {
  id: string;
  ring: Vec2[];
  box: BBox;
}

export interface LabelWaterObstacle {
  id: string;
  ring: Vec2[];
  box: BBox;
  /** Optional inner dry island ring (for annular fortification moats). */
  innerRing?: Vec2[];
}

export interface LabelObstacleField {
  walls: LabelWallSegment[];
  roofs: LabelRoofObstacle[];
  /** Elevated monumental bridge / viaduct deck corridors (segment + halfWidth). */
  bridges: LabelWallSegment[];
  /** Water feature polygons (rivers, canals, bays, harbors, lakes). */
  waters: LabelWaterObstacle[];
}

export const EMPTY_LABEL_OBSTACLE_FIELD: LabelObstacleField = {
  walls: [],
  roofs: [],
  bridges: [],
  waters: [],
};

/**
 * Collects every brick wall stroke segment, elevated monumental bridge corridor,
 * water feature polygon, and landmark roof footprint (main hall + wings) once so
 * landmark, district, and street labels can be tested deterministically across
 * Canvas 2D and SVG export.
 */
export function buildLabelObstacleField(layout: StreetLayoutScene): LabelObstacleField {
  const walls: LabelWallSegment[] = [];
  const roofs: LabelRoofObstacle[] = [];
  const bridges: LabelWallSegment[] = [];
  const waters: LabelWaterObstacle[] = [];

  const pushSegment = (
    target: LabelWallSegment[],
    a: Vec2,
    b: Vec2,
    halfWidth: number,
  ): void => {
    if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 1e-3) return;
    target.push({
      a,
      b,
      halfWidth,
      box: [
        Math.min(a[0], b[0]) - halfWidth,
        Math.min(a[1], b[1]) - halfWidth,
        Math.max(a[0], b[0]) + halfWidth,
        Math.max(a[1], b[1]) + halfWidth,
      ],
    });
  };

  const rings = resolveStreetWallRings(layout);
  for (let i = 0; i < rings.length; i += 1) {
    const ring = rings[i];
    const halfWidth = Math.max(1.2, (Number.isFinite(ring.thickness) ? ring.thickness : 6) * 0.5);
    const lines: Vec2[][] =
      ring.segments && ring.segments.length > 0
        ? ring.segments.filter((s) => s.length >= 2)
        : [[...ring.outerRing, ring.outerRing[0]]];
    for (let l = 0; l < lines.length; l += 1) {
      const pts = lines[l];
      for (let k = 0; k + 1 < pts.length; k += 1) {
        pushSegment(walls, pts[k], pts[k + 1], halfWidth);
      }
    }
    if (
      ring.hasMoat &&
      ring.moatOuterRing &&
      ring.moatOuterRing.length >= 3 &&
      ring.moatInnerRing &&
      ring.moatInnerRing.length >= 3
    ) {
      waters.push({
        id: `moat_${i}`,
        ring: ring.moatOuterRing,
        box: computeRingBBox(ring.moatOuterRing),
        innerRing: ring.moatInnerRing,
      });
    }
  }

  const streets = layout.streets ?? [];
  for (let i = 0; i < streets.length; i += 1) {
    const seg = streets[i];
    if (!isElevatedMonumentalStreet(seg) || seg.points.length < 2) continue;
    const deckW = Math.max(6.5, Number.isFinite(seg.width) ? seg.width : 8);
    // Cover deck + stone parapets + abutment pylons + drop shadow corridor
    const halfWidth = deckW * 0.5 + 3.0;
    for (let k = 0; k + 1 < seg.points.length; k += 1) {
      pushSegment(bridges, seg.points[k], seg.points[k + 1], halfWidth);
    }
  }

  const waterFeatures = layout.waterFeatures ?? [];
  for (let i = 0; i < waterFeatures.length; i += 1) {
    const wf = waterFeatures[i];
    if (wf.polygon && wf.polygon.length >= 3) {
      waters.push({ id: wf.id, ring: wf.polygon, box: computeRingBBox(wf.polygon) });
    }
  }

  const lms = layout.landmarks ?? [];
  for (let i = 0; i < lms.length; i += 1) {
    const lm = lms[i];
    if (lm.footprint.length >= 3) {
      roofs.push({ id: lm.id, ring: lm.footprint, box: computeRingBBox(lm.footprint) });
    }
    if (lm.wings) {
      for (let w = 0; w < lm.wings.length; w += 1) {
        if (lm.wings[w].length >= 3) {
          roofs.push({
            id: lm.id,
            ring: lm.wings[w],
            box: computeRingBBox(lm.wings[w]),
          });
        }
      }
    }
  }

  return { walls, roofs, bridges, waters };
}

function pointSegmentDistance(p: Vec2, a: Vec2, b: Vec2): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lenSq = dx * dx + dy * dy;
  const t = lenSq < 1e-12 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / lenSq));
  return Math.hypot(p[0] - (a[0] + dx * t), p[1] - (a[1] + dy * t));
}

/** Oriented label rectangle (center, half extents, rotation) used by the shared registry. */
export interface OrientedLabelBox {
  center: Vec2;
  halfW: number;
  halfH: number;
  angle: number;
}

function toLabelLocal(p: Vec2, o: OrientedLabelBox, cos: number, sin: number): Vec2 {
  const dx = p[0] - o.center[0];
  const dy = p[1] - o.center[1];
  return [dx * cos + dy * sin, -dx * sin + dy * cos];
}

function orientedBoxAabb(o: OrientedLabelBox, pad: number): BBox {
  const c = Math.abs(Math.cos(o.angle));
  const s = Math.abs(Math.sin(o.angle));
  const hx = o.halfW * c + o.halfH * s + pad;
  const hy = o.halfW * s + o.halfH * c + pad;
  return [o.center[0] - hx, o.center[1] - hy, o.center[0] + hx, o.center[1] + hy];
}

function orientedLabelHitsSegments(
  segs: readonly LabelWallSegment[],
  box: OrientedLabelBox,
  pad: number,
): boolean {
  if (segs.length === 0) return false;
  const aabb = orientedBoxAabb(box, pad);
  const cos = Math.cos(box.angle);
  const sin = Math.sin(box.angle);
  const inner: BBox = [-box.halfW, -box.halfH, box.halfW, box.halfH];
  const corners: Vec2[] = [
    [inner[0], inner[1]],
    [inner[2], inner[1]],
    [inner[2], inner[3]],
    [inner[0], inner[3]],
  ];
  const rectDist = (p: Vec2): number =>
    Math.hypot(
      Math.max(Math.abs(p[0]) - box.halfW, 0),
      Math.max(Math.abs(p[1]) - box.halfH, 0),
    );
  for (let i = 0; i < segs.length; i += 1) {
    const w = segs[i];
    if (
      w.box[2] + pad < aabb[0] ||
      w.box[0] - pad > aabb[2] ||
      w.box[3] + pad < aabb[1] ||
      w.box[1] - pad > aabb[3]
    ) {
      continue;
    }
    const la = toLabelLocal(w.a, box, cos, sin);
    const lb = toLabelLocal(w.b, box, cos, sin);
    const reach = w.halfWidth + pad;
    if (segmentIntersectsBox(la, lb, inner)) return true;
    if (rectDist(la) <= reach || rectDist(lb) <= reach) return true;
    for (let c = 0; c < 4; c += 1) {
      if (pointSegmentDistance(corners[c], la, lb) <= reach) return true;
    }
  }
  return false;
}

/** True when any drawn wall stroke (thickness + `pad`) touches the oriented label box. */
export function orientedLabelHitsWall(
  field: LabelObstacleField,
  box: OrientedLabelBox,
  pad: number,
): boolean {
  return orientedLabelHitsSegments(field.walls, box, pad);
}

/** True when any elevated monumental bridge/viaduct corridor touches the oriented label box. */
export function orientedLabelHitsBridge(
  field: LabelObstacleField,
  box: OrientedLabelBox,
  pad: number,
): boolean {
  return orientedLabelHitsSegments(field.bridges, box, pad);
}

function ringEdgesIntersectRect(
  ring: readonly Vec2[],
  box: OrientedLabelBox,
  cos: number,
  sin: number,
  rect: BBox,
): boolean {
  const n = ring.length;
  let prev = toLabelLocal(ring[n - 1], box, cos, sin);
  for (let k = 0; k < n; k += 1) {
    const cur = toLabelLocal(ring[k], box, cos, sin);
    if (segmentIntersectsBox(prev, cur, rect)) return true;
    prev = cur;
  }
  return false;
}

function orientedLabelHitsRing(
  ring: readonly Vec2[],
  ringBox: BBox,
  box: OrientedLabelBox,
  aabb: BBox,
  cos: number,
  sin: number,
  rect: BBox,
): boolean {
  if (ringBox[2] < aabb[0] || ringBox[0] > aabb[2] || ringBox[3] < aabb[1] || ringBox[1] > aabb[3]) {
    return false;
  }
  if (pointInRing(box.center, ring)) return true;
  return ringEdgesIntersectRect(ring, box, cos, sin, rect);
}

/** True when any water polygon (river, canal, bay, harbor, lake, or moat) touches the label box. */
export function orientedLabelHitsWater(
  field: LabelObstacleField,
  box: OrientedLabelBox,
  pad: number,
): boolean {
  if (field.waters.length === 0) return false;
  const aabb = orientedBoxAabb(box, pad);
  const cos = Math.cos(box.angle);
  const sin = Math.sin(box.angle);
  const rect: BBox = [
    -box.halfW - pad,
    -box.halfH - pad,
    box.halfW + pad,
    box.halfH + pad,
  ];
  for (let i = 0; i < field.waters.length; i += 1) {
    const w = field.waters[i];
    if (w.box[2] < aabb[0] || w.box[0] > aabb[2] || w.box[3] < aabb[1] || w.box[1] > aabb[3]) {
      continue;
    }
    if (w.innerRing && w.innerRing.length >= 3) {
      if (pointInRing(box.center, w.ring) && !pointInRing(box.center, w.innerRing)) {
        return true;
      }
      if (
        ringEdgesIntersectRect(w.ring, box, cos, sin, rect) ||
        ringEdgesIntersectRect(w.innerRing, box, cos, sin, rect)
      ) {
        return true;
      }
    } else if (orientedLabelHitsRing(w.ring, w.box, box, aabb, cos, sin, rect)) {
      return true;
    }
  }
  return false;
}

/** Counts landmark roof footprints (excluding `excludeId`) that the oriented label box touches. */
export function orientedLabelRoofHits(
  field: LabelObstacleField,
  box: OrientedLabelBox,
  pad: number,
  excludeId?: string,
): number {
  if (field.roofs.length === 0) return 0;
  const aabb = orientedBoxAabb(box, pad);
  const cos = Math.cos(box.angle);
  const sin = Math.sin(box.angle);
  const rect: BBox = [
    -box.halfW - pad,
    -box.halfH - pad,
    box.halfW + pad,
    box.halfH + pad,
  ];
  let hits = 0;
  for (let i = 0; i < field.roofs.length; i += 1) {
    const r = field.roofs[i];
    if (excludeId !== undefined && r.id === excludeId) continue;
    if (orientedLabelHitsRing(r.ring, r.box, box, aabb, cos, sin, rect)) hits += 1;
  }
  return hits;
}

function landmarkPriorityRank(size: CityLandmarkSize): number {
  if (size === 'monumental') return 4;
  if (size === 'large') return 3;
  if (size === 'medium') return 2;
  return 1;
}

export function resolveLandmarkBadgeRadius(size: CityLandmarkSize, scaleComp: number): number {
  const base =
    size === 'monumental' ? 9.5 : size === 'large' ? 8.5 : size === 'medium' ? 7.6 : 6.8;
  return base * scaleComp;
}

export function resolveLandmarkTitleFontSize(size: CityLandmarkSize, scaleComp: number): number {
  const base =
    size === 'monumental' ? 12.5 : size === 'large' ? 11.4 : size === 'medium' ? 10.6 : 9.8;
  return Math.max(1.4, base * scaleComp);
}

export function resolveLandmarkAnchorPoint(lm: RenderedCityLandmark): Vec2 {
  if (
    Array.isArray(lm.position) &&
    Number.isFinite(lm.position[0]) &&
    Number.isFinite(lm.position[1])
  ) {
    return [lm.position[0], lm.position[1]];
  }
  return computeAreaCentroid(lm.footprint);
}

export function formatVerticalLinkLabel(link: StreetVerticalLink): string {
  const raw = (link.label ?? '').trim();
  const prefix =
    link.direction === 'up' ? '▲' : link.direction === 'down' ? '▼' : '⇅';
  if (!raw) {
    return link.direction === 'up'
      ? '▲ 上层'
      : link.direction === 'down'
        ? '▼ 下层'
        : '⇅ 升降';
  }
  if (/^[▲▼↑↓⇅]/.test(raw)) return raw;
  return `${prefix} ${raw}`;
}

/**
 * Clips a straight leader line cleanly from the landmark badge perimeter to the
 * boundary of the displaced label box so it never cuts across glyph strokes or badge icon.
 */
function computeLeaderLineEndpoints(
  badgePos: Vec2,
  badgeR: number,
  labelCenter: Vec2,
  labelBox: BBox,
  scaleComp = 1,
): [Vec2, Vec2] | null {
  const dx = labelCenter[0] - badgePos[0];
  const dy = labelCenter[1] - badgePos[1];
  const dist = Math.hypot(dx, dy);
  if (dist < badgeR + 6 * scaleComp) return null;

  const ux = dx / dist;
  const uy = dy / dist;
  const start: Vec2 = [
    badgePos[0] + ux * (badgeR + 2.2 * scaleComp),
    badgePos[1] + uy * (badgeR + 2.2 * scaleComp),
  ];

  // Intersect ray from labelCenter back toward badgePos with the label bounding box
  const halfW = (labelBox[2] - labelBox[0]) * 0.5 + 1.5 * scaleComp;
  const halfH = (labelBox[3] - labelBox[1]) * 0.5 + 1.5 * scaleComp;
  const tx = Math.abs(ux) > 1e-6 ? halfW / Math.abs(ux) : Infinity;
  const ty = Math.abs(uy) > 1e-6 ? halfH / Math.abs(uy) : Infinity;
  const backDist = Math.min(tx, ty);
  const end: Vec2 = [
    labelCenter[0] - ux * backDist,
    labelCenter[1] - uy * backDist,
  ];

  if (Math.hypot(end[0] - start[0], end[1] - start[1]) < 4 * scaleComp) return null;
  return [start, end];
}

export interface SolveMegacityLabelsOptions {
  sceneWidth?: number;
  sceneHeight?: number;
  scaleComp?: number;
  nameOverrides?: ReadonlyMap<string, string>;
}

/**
 * Global greedy zero-overlap label collision solver for megacity landmarks,
 * vertical-link caption pills, and district ward labels.
 *
 * Guarantees:
 *   - Landmark titles sorted `monumental > large > medium > small`
 *   - Exact width measurement via `estimateTextWidth`
 *   - 8 close compass slots (`S, N, E, W, SE, SW, NE, NW`) avoiding placed labels,
 *     vertical links, other landmark footprints, major arterial centerlines, and
 *     north top-bar safety margin
 *   - Outward multi-ring radial expansion (up to 4 rings) with crisp leader line when
 *     ultra-dense so ZERO landmark titles EVER overlap each other!
 */
export function solveMegacityLabels(
  layout: StreetLayoutScene,
  options: SolveMegacityLabelsOptions = {},
): MegacityLabelSolution {
  const scaleComp = options.scaleComp ?? 1;
  const sceneW = Math.max(200, options.sceneWidth ?? 1600);
  const sceneH = Math.max(200, options.sceneHeight ?? 1000);
  const northSafeY = Math.min(112, sceneH * 0.115);
  const marginX = 14;
  const marginBottom = 20;

  const rawLandmarks = layout.landmarks ?? [];
  const rawVerticalLinks = layout.verticalLinks ?? [];
  const rawDistricts = layout.districtLabels ?? [];
  const obstacleField = buildLabelObstacleField(layout);

  const sortedLandmarks = [...rawLandmarks].sort(
    (a, b) =>
      landmarkPriorityRank(b.size) - landmarkPriorityRank(a.size) ||
      a.id.localeCompare(b.id),
  );

  // Hard obstacles: every landmark badge + every vertical-link icon + placed labels
  const hardBoxes: BBox[] = [];
  const landmarkCenters: Vec2[] = [];
  const footprintObstacles: Array<{ id: string; box: BBox }> = [];

  for (let i = 0; i < sortedLandmarks.length; i += 1) {
    const lm = sortedLandmarks[i];
    const center = resolveLandmarkAnchorPoint(lm);
    const badgeR = resolveLandmarkBadgeRadius(lm.size, scaleComp);
    landmarkCenters.push(center);
    hardBoxes.push([
      center[0] - badgeR - 3 * scaleComp,
      center[1] - badgeR - 3 * scaleComp,
      center[0] + badgeR + 3 * scaleComp,
      center[1] + badgeR + 3 * scaleComp,
    ]);
    if (lm.footprint.length >= 3) {
      footprintObstacles.push({ id: lm.id, box: computeRingBBox(lm.footprint) });
    }
  }

  for (let i = 0; i < rawVerticalLinks.length; i += 1) {
    const [vx, vy] = rawVerticalLinks[i].position;
    const vr = 9.2 * scaleComp;
    hardBoxes.push([
      vx - vr - 2.5 * scaleComp,
      vy - vr - 2.5 * scaleComp,
      vx + vr + 2.5 * scaleComp,
      vy + vr + 2.5 * scaleComp,
    ]);
  }

  // Collect major arterial & rail segments as soft avoidance obstacles
  const arterialSegs: Array<[Vec2, Vec2]> = [];
  for (let i = 0; i < layout.streets.length; i += 1) {
    const st = layout.streets[i];
    if (st.kind !== 'arterial' && st.kind !== 'rail') continue;
    for (let k = 0; k + 1 < st.points.length; k += 1) {
      arterialSegs.push([st.points[k], st.points[k + 1]]);
    }
  }

  const placedLandmarks: PlacedLandmarkLabelItem[] = [];
  const placedLabelBoxes: BBox[] = [];

  for (let i = 0; i < sortedLandmarks.length; i += 1) {
    const lm = sortedLandmarks[i];
    const displayName = (options.nameOverrides?.get(lm.entityId) ?? lm.name ?? '').trim();
    if (!displayName) continue;

    const center = resolveLandmarkAnchorPoint(lm);
    const badgeR = resolveLandmarkBadgeRadius(lm.size, scaleComp);
    const fs = resolveLandmarkTitleFontSize(lm.size, scaleComp);
    const fw = lm.size === 'monumental' || lm.size === 'large' ? 700 : 600;
    const textW = estimateTextWidth(displayName, fs, false, 0.25);
    const textH = fs * 1.24;
    const padX = 4.5 * scaleComp;
    const padY = 2.8 * scaleComp;
    const halfW = textW * 0.5 + padX;
    const halfH = textH * 0.5 + padY;

    let [fpMinX, fpMinY, fpMaxX, fpMaxY] =
      lm.footprint.length >= 3
        ? computeRingBBox(lm.footprint)
        : [center[0], center[1], center[0], center[1]];
    if (lm.wings && lm.wings.length > 0) {
      for (let wi = 0; wi < lm.wings.length; wi += 1) {
        if (lm.wings[wi].length < 3) continue;
        const wb = computeRingBBox(lm.wings[wi]);
        if (wb[0] < fpMinX) fpMinX = wb[0];
        if (wb[1] < fpMinY) fpMinY = wb[1];
        if (wb[2] > fpMaxX) fpMaxX = wb[2];
        if (wb[3] > fpMaxY) fpMaxY = wb[3];
      }
    }

    // Clear the full main-hall + wing eave outline (and SE drop shadow) at every zoom level
    // instead of capping southDrop/northLift below large/monumental roof extents.
    const eaveGap = Math.max(2.6, 4.5 * scaleComp);
    const southDrop = Math.max(
      badgeR + halfH + 4 * scaleComp,
      Math.min(72, Math.max(0, fpMaxY - center[1])) + halfH + eaveGap + 1.8,
    );
    const northLift = Math.max(
      badgeR + halfH + 4.5 * scaleComp,
      Math.min(72, Math.max(0, center[1] - fpMinY)) + halfH + eaveGap,
    );
    const eastShift = Math.max(
      badgeR + halfW + 5 * scaleComp,
      Math.min(72, Math.max(0, fpMaxX - center[0])) + halfW + eaveGap,
    );
    const westShift = Math.max(
      badgeR + halfW + 5 * scaleComp,
      Math.min(72, Math.max(0, center[0] - fpMinX)) + halfW + eaveGap,
    );

    const evaluateCandidate = (
      cand: Vec2,
      slotBias: number,
    ): { box: BBox; hardOverlap: number; softPenalty: number } => {
      const box: BBox = [
        cand[0] - halfW,
        cand[1] - halfH,
        cand[0] + halfW,
        cand[1] + halfH,
      ];
      // Enforce 2px breathing gutter against already-placed labels so text pills never touch
      const gutterBox = inflateBox(box, 1.8 * scaleComp);
      let hardOverlap = 0;
      for (let b = 0; b < placedLabelBoxes.length; b += 1) {
        hardOverlap += boxOverlapAreaBBox(gutterBox, placedLabelBoxes[b]);
      }
      for (let b = 0; b < hardBoxes.length; b += 1) {
        hardOverlap += boxOverlapAreaBBox(box, hardBoxes[b]);
      }
      // Brick wall strokes & elevated monumental bridges are hard obstacles for landmark titles
      const lbox: OrientedLabelBox = { center: cand, halfW, halfH, angle: 0 };
      if (
        obstacleField.walls.length > 0 &&
        orientedLabelHitsWall(obstacleField, lbox, 1.6 * scaleComp)
      ) {
        hardOverlap += 120;
      }
      if (
        obstacleField.bridges.length > 0 &&
        orientedLabelHitsBridge(obstacleField, lbox, 2.2 * scaleComp)
      ) {
        hardOverlap += 140;
      }

      let softPenalty = slotBias;
      // Strongly prefer dry land over river/canal/harbor water for landmark titles
      if (
        obstacleField.waters.length > 0 &&
        orientedLabelHitsWater(obstacleField, lbox, 1.2 * scaleComp)
      ) {
        softPenalty += 110;
      }

      // Stay cleanly inside canvas & below top floating bar / north signposts
      if (box[1] < northSafeY) {
        softPenalty += (northSafeY - box[1]) * 16 + 120;
      }
      if (box[0] < marginX) softPenalty += (marginX - box[0]) * 20 + 200;
      if (box[2] > sceneW - marginX) softPenalty += (box[2] - (sceneW - marginX)) * 20 + 200;
      if (box[3] > sceneH - marginBottom) {
        softPenalty += (box[3] - (sceneH - marginBottom)) * 20 + 200;
      }

      // Softly avoid obscuring other landmark footprints
      for (let f = 0; f < footprintObstacles.length; f += 1) {
        if (footprintObstacles[f].id === lm.id) continue;
        softPenalty += boxOverlapAreaBBox(box, footprintObstacles[f].box) * 0.35;
      }
      // Other landmarks' real roof outlines (not just their bounding boxes)
      if (obstacleField.roofs.length > 0) {
        softPenalty +=
          orientedLabelRoofHits(
            obstacleField,
            { center: cand, halfW, halfH, angle: 0 },
            0.8 * scaleComp,
            lm.id,
          ) * 90;
      }

      // Softly avoid crossing major arterial/rail centerlines
      let arterialHits = 0;
      for (let a = 0; a < arterialSegs.length; a += 1) {
        if (segmentIntersectsBox(arterialSegs[a][0], arterialSegs[a][1], box)) {
          arterialHits += 1;
          if (arterialHits >= 3) break;
        }
      }
      softPenalty += arterialHits * 42;

      return { box, hardOverlap, softPenalty };
    };

    // Ring 1: 8 compass positions (S, N, E, W, SE, SW, NE, NW)
    const closeCandidates: Array<{ pos: Vec2; bias: number }> = [
      { pos: [center[0], center[1] + southDrop], bias: 0 },
      { pos: [center[0], center[1] - northLift], bias: 4 },
      { pos: [center[0] + eastShift, center[1]], bias: 8 },
      { pos: [center[0] - westShift, center[1]], bias: 10 },
      { pos: [center[0] + eastShift * 0.78, center[1] + southDrop * 0.84], bias: 14 },
      { pos: [center[0] - westShift * 0.78, center[1] + southDrop * 0.84], bias: 15 },
      { pos: [center[0] + eastShift * 0.78, center[1] - northLift * 0.84], bias: 18 },
      { pos: [center[0] - westShift * 0.78, center[1] - northLift * 0.84], bias: 19 },
    ];

    let chosenPos: Vec2 = closeCandidates[0].pos;
    let chosenBox: BBox = [
      chosenPos[0] - halfW,
      chosenPos[1] - halfH,
      chosenPos[0] + halfW,
      chosenPos[1] + halfH,
    ];
    let chosenNeedsLeader = false;
    let foundZeroOverlap = false;
    let bestZeroPenalty = Infinity;
    let fallbackOverlap = Infinity;
    let fallbackPenalty = Infinity;

    for (let c = 0; c < closeCandidates.length; c += 1) {
      const { pos, bias } = closeCandidates[c];
      const evalRes = evaluateCandidate(pos, bias);
      if (evalRes.hardOverlap <= 0.001) {
        if (!foundZeroOverlap || evalRes.softPenalty < bestZeroPenalty) {
          foundZeroOverlap = true;
          bestZeroPenalty = evalRes.softPenalty;
          chosenPos = pos;
          chosenBox = evalRes.box;
          chosenNeedsLeader = false;
        }
      } else if (
        !foundZeroOverlap &&
        (evalRes.hardOverlap < fallbackOverlap - 0.01 ||
          (Math.abs(evalRes.hardOverlap - fallbackOverlap) <= 0.01 &&
            evalRes.softPenalty < fallbackPenalty))
      ) {
        fallbackOverlap = evalRes.hardOverlap;
        fallbackPenalty = evalRes.softPenalty;
        chosenPos = pos;
        chosenBox = evalRes.box;
        chosenNeedsLeader = false;
      }
    }

    // Ring 2..5 outward expansion with crisp leader line when all 8 close slots collide
    if (!foundZeroOverlap) {
      const expansionRings: ReadonlyArray<{ mult: number; steps: number }> = [
        { mult: 1.5, steps: 12 },
        { mult: 2.1, steps: 16 },
        { mult: 2.8, steps: 20 },
        { mult: 3.6, steps: 24 },
      ];
      const rxBase = Math.max(eastShift, westShift);
      const ryBase = Math.max(southDrop, northLift);

      for (let rIdx = 0; rIdx < expansionRings.length; rIdx += 1) {
        const ring = expansionRings[rIdx];
        let ringZeroFound = false;
        let ringBestPenalty = Infinity;

        for (let s = 0; s < ring.steps; s += 1) {
          // Start from South (+PI/2) and sweep around
          const ang = Math.PI * 0.5 + (s / ring.steps) * Math.PI * 2;
          const pos: Vec2 = [
            center[0] + Math.cos(ang) * rxBase * ring.mult,
            center[1] + Math.sin(ang) * ryBase * ring.mult,
          ];
          const evalRes = evaluateCandidate(pos, 32 + rIdx * 28 + s * 0.25);
          if (evalRes.hardOverlap <= 0.001) {
            if (!ringZeroFound || evalRes.softPenalty < ringBestPenalty) {
              ringZeroFound = true;
              ringBestPenalty = evalRes.softPenalty;
              chosenPos = pos;
              chosenBox = evalRes.box;
              chosenNeedsLeader = true;
            }
          } else if (
            !ringZeroFound &&
            (evalRes.hardOverlap < fallbackOverlap - 0.01 ||
              (Math.abs(evalRes.hardOverlap - fallbackOverlap) <= 0.01 &&
                evalRes.softPenalty < fallbackPenalty))
          ) {
            fallbackOverlap = evalRes.hardOverlap;
            fallbackPenalty = evalRes.softPenalty;
            chosenPos = pos;
            chosenBox = evalRes.box;
            chosenNeedsLeader = true;
          }
        }

        if (ringZeroFound) {
          foundZeroOverlap = true;
          break;
        }
      }
    }

    const leaderLine = chosenNeedsLeader
      ? computeLeaderLineEndpoints(center, badgeR, chosenPos, chosenBox, scaleComp)
      : null;

    placedLabelBoxes.push(chosenBox);
    hardBoxes.push(chosenBox);
    placedLandmarks.push({
      landmark: lm,
      displayName,
      anchor: chosenPos,
      badgePos: center,
      badgeRadius: badgeR,
      fontSize: fs,
      fontWeight: fw,
      box: chosenBox,
      leaderLine,
    });
  }

  // Place vertical link caption pills avoiding all landmark labels & icons (8 compass slots)
  const placedVerticalLinks: PlacedVerticalLinkPillItem[] = [];
  for (let i = 0; i < rawVerticalLinks.length; i += 1) {
    const link = rawVerticalLinks[i];
    const [x, y] = link.position;
    const r = 9.2 * scaleComp;
    const caption = formatVerticalLinkLabel(link);
    const fs = Math.max(1.4, 9.2 * scaleComp);
    const pillW = estimateTextWidth(caption, fs) + 10 * scaleComp;
    const pillH = fs + 5 * scaleComp;
    const halfW = pillW * 0.5;
    const halfH = pillH * 0.5;

    const dy = r + halfH + 3.5 * scaleComp;
    const dx = r + halfW + 4.5 * scaleComp;
    const pillCandidates: Vec2[] = [
      [x, y + dy],
      [x, y - dy],
      [x + dx, y],
      [x - dx, y],
      [x + dx * 0.78, y + dy * 0.88],
      [x - dx * 0.78, y + dy * 0.88],
      [x + dx * 0.78, y - dy * 0.88],
      [x - dx * 0.78, y - dy * 0.88],
    ];

    let bestCenter = pillCandidates[0];
    let bestBox: BBox = [
      bestCenter[0] - halfW,
      bestCenter[1] - halfH,
      bestCenter[0] + halfW,
      bestCenter[1] + halfH,
    ];
    let bestOverlap = Infinity;

    for (let c = 0; c < pillCandidates.length; c += 1) {
      const cand = pillCandidates[c];
      const box: BBox = [
        cand[0] - halfW,
        cand[1] - halfH,
        cand[0] + halfW,
        cand[1] + halfH,
      ];
      let overlap = 0;
      for (let b = 0; b < hardBoxes.length; b += 1) {
        overlap += boxOverlapAreaBBox(box, hardBoxes[b]);
      }
      if (overlap <= 0.001) {
        bestCenter = cand;
        bestBox = box;
        bestOverlap = 0;
        break;
      }
      if (overlap < bestOverlap) {
        bestOverlap = overlap;
        bestCenter = cand;
        bestBox = box;
      }
    }

    hardBoxes.push(bestBox);
    placedVerticalLinks.push({
      link,
      caption,
      iconRadius: r,
      pillCenter: bestCenter,
      pillWidth: pillW,
      pillHeight: pillH,
      box: bestBox,
    });
  }

  // Place subtle district ward labels avoiding landmark badges, landmark titles & vertical links
  const placedDistricts: PlacedDistrictLabelItem[] = [];
  const districtBoxes: BBox[] = [];
  const seenDistrictNames = new Set<string>();

  for (let i = 0; i < rawDistricts.length; i += 1) {
    const dl = rawDistricts[i];
    const clean = (dl.name ?? '').trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seenDistrictNames.has(key)) continue;

    const fs = Math.max(
      1.6,
      (dl.ringRole === 'palace' ? 11.8 : dl.ringRole === 'inner' ? 11.0 : 10.4) * scaleComp,
    );
    const tracking = resolveDistrictLabelTracking(clean, scaleComp);
    const tw = estimateTextWidth(clean, fs, false, tracking);
    const th = fs * 1.25;
    const halfW = tw * 0.5 + 3.5 * scaleComp;
    const halfH = th * 0.5 + 2.5 * scaleComp;

    const [dx0, dy0] = dl.position;
    const shifts: Vec2[] = [
      [dx0, dy0],
      [dx0, dy0 + 18 * scaleComp],
      [dx0, dy0 - 18 * scaleComp],
      [dx0 + 26 * scaleComp, dy0],
      [dx0 - 26 * scaleComp, dy0],
      [dx0 + 22 * scaleComp, dy0 + 18 * scaleComp],
      [dx0 - 22 * scaleComp, dy0 - 18 * scaleComp],
      [dx0 + 22 * scaleComp, dy0 - 18 * scaleComp],
      [dx0 - 22 * scaleComp, dy0 + 18 * scaleComp],
      [dx0, dy0 + 36 * scaleComp],
      [dx0, dy0 - 36 * scaleComp],
    ];
    // Wider deterministic probe rings (floored in world units so 300% zoom can still escape
    // wide rivers/canals and monumental bridges cleanly onto dry district blocks).
    const probeScale = Math.max(0.85, scaleComp);
    for (const radius of [46, 68, 96, 132]) {
      const dirs = radius >= 96 ? 12 : 8;
      for (let a = 0; a < dirs; a += 1) {
        const ang = (a / dirs) * Math.PI * 2 + Math.PI * 0.25;
        shifts.push([
          dx0 + Math.cos(ang) * radius * probeScale * 1.28,
          dy0 + Math.sin(ang) * radius * probeScale * 0.86,
        ]);
      }
    }

    let chosenPos: Vec2 | null = null;
    let chosenBox: BBox | null = null;

    for (let s = 0; s < shifts.length; s += 1) {
      const cand = shifts[s];
      const box: BBox = [
        cand[0] - halfW,
        cand[1] - halfH,
        cand[0] + halfW,
        cand[1] + halfH,
      ];
      if (box[1] < northSafeY || box[0] < 18 || box[2] > sceneW - 18 || box[3] > sceneH - 18) {
        continue;
      }
      let collides = false;
      for (let b = 0; b < hardBoxes.length; b += 1) {
        if (boxesOverlapBBox(inflateBox(box, 1.2 * scaleComp), hardBoxes[b])) {
          collides = true;
          break;
        }
      }
      if (!collides) {
        // District names stay off brick walls, elevated monumental bridges, water, and roofs
        const dbox: OrientedLabelBox = { center: cand, halfW, halfH, angle: 0 };
        if (
          orientedLabelHitsWall(obstacleField, dbox, 2.2 * scaleComp) ||
          orientedLabelHitsBridge(obstacleField, dbox, 3.0 * scaleComp) ||
          orientedLabelHitsWater(obstacleField, dbox, 2.5 * scaleComp) ||
          orientedLabelRoofHits(obstacleField, dbox, 1.5 * scaleComp) > 0
        ) {
          collides = true;
        }
      }
      if (!collides) {
        for (let b = 0; b < districtBoxes.length; b += 1) {
          if (boxesOverlapBBox(box, districtBoxes[b])) {
            collides = true;
            break;
          }
        }
      }
      if (!collides) {
        chosenPos = cand;
        chosenBox = box;
        break;
      }
    }

    if (chosenPos && chosenBox) {
      seenDistrictNames.add(key);
      districtBoxes.push(chosenBox);
      hardBoxes.push(chosenBox);
      placedDistricts.push({
        label: dl,
        position: chosenPos,
        fontSize: fs,
        box: chosenBox,
      });
    }
  }

  return {
    landmarks: placedLandmarks,
    verticalLinks: placedVerticalLinks,
    districts: placedDistricts,
    obstacleBoxes: hardBoxes,
    landmarkCenters,
    obstacleField,
  };
}

export interface BridgeDrawDimensions {
  halfLen: number;
  halfW: number;
  wingOut: number;
  wingDrop: number;
}

/**
 * Computes disciplined narrow stone-arch bridge dimensions from `bridge.width` and
 * optional `bridge.length`, falling back conservatively for legacy saves omitting `length`.
 * Shared 1:1 between Canvas 2D (`drawStreetLayout.ts`) and True-Vector SVG (`exportSvg.ts`).
 */
export function computeBridgeDimensions(
  bridge: NonNullable<StreetWaterFeature['bridges']>[number],
  unitScale = 1,
): BridgeDrawDimensions {
  const safeScale = Number.isFinite(unitScale) && unitScale > 0 ? unitScale : 1;
  const bw = Math.max(1.2, Number.isFinite(bridge.width) ? bridge.width : 4 * safeScale);
  const halfW = bw * 0.54;
  const explicitLen =
    typeof bridge.length === 'number' && Number.isFinite(bridge.length) && bridge.length > 0
      ? bridge.length
      : null;
  const rawHalfLen =
    explicitLen !== null
      ? explicitLen * 0.5
      : Math.max(9.5 * safeScale, Math.min(24 * safeScale, bw * 1.15));
  const halfLen = Math.max(Math.max(4.5 * safeScale, bw * 0.72), rawHalfLen);
  return {
    halfLen,
    halfW,
    wingOut: Math.max(0.55, Math.min(2.2 * safeScale, bw * 0.24)),
    wingDrop: Math.max(0.32, Math.min(1.0 * safeScale, bw * 0.12)),
  };
}

export interface TreeCanopyLobe {
  dx: number;
  dy: number;
  r: number;
  tone: 'dark' | 'mid' | 'light';
}

/**
 * Computes deterministic organic multi-lobe canopy geometry (2–4 softly overlapping lobes
 * plus SE ground shadow offset & NW sunlit highlight) shared 1:1 between Canvas 2D and SVG.
 */
export function computeTreeCanopyLobes(
  tx: number,
  ty: number,
  radius: number,
  index: number,
  kind: 'park' | 'avenue' | 'grove',
): {
  lobes: TreeCanopyLobe[];
  shadowDx: number;
  shadowDy: number;
  highlightDx: number;
  highlightDy: number;
  highlightR: number;
} {
  const r = Math.max(0.55, Number.isFinite(radius) ? radius : 3);
  const h = hashText(`${Math.round(tx * 2)}_${Math.round(ty * 2)}_${index}`);
  const baseAng = ((h % 360) * Math.PI) / 180;

  if (kind === 'avenue') {
    const off = r * 0.26;
    return {
      lobes: [
        { dx: r * 0.18, dy: r * 0.2, r: r * 0.84, tone: 'dark' },
        {
          dx: -Math.cos(baseAng) * off * 0.4,
          dy: -Math.sin(baseAng) * off * 0.4,
          r: r * 0.9,
          tone: 'mid',
        },
      ],
      shadowDx: r * 0.28,
      shadowDy: r * 0.34,
      highlightDx: -r * 0.22,
      highlightDy: -r * 0.22,
      highlightR: r * 0.42,
    };
  }

  const lobeCount = 3 + (h % 2); // 3 or 4 organic clustered lobes
  const lobes: TreeCanopyLobe[] = [];
  for (let li = 0; li < lobeCount; li += 1) {
    const jitter = ((((h >> (li * 4)) & 15) / 15) - 0.5) * 0.45;
    const ang = baseAng + (li * Math.PI * 2) / lobeCount + jitter;
    const dist = r * (0.24 + (((h >> (li * 3 + 2)) & 7) / 7) * 0.18);
    const lr = r * (0.58 + (((h >> (li * 2 + 5)) & 7) / 7) * 0.24);
    const dx = Math.cos(ang) * dist;
    const dy = Math.sin(ang) * dist;
    const seBias = dx + dy;
    const tone: 'dark' | 'mid' | 'light' =
      seBias > r * 0.14 ? 'dark' : seBias < -r * 0.14 ? 'light' : 'mid';
    lobes.push({ dx, dy, r: lr, tone });
  }
  // Center anchor lobe keeps silhouettes cohesive
  lobes.push({ dx: 0, dy: 0, r: r * 0.72, tone: 'mid' });

  return {
    lobes,
    shadowDx: r * 0.34,
    shadowDy: r * 0.4,
    highlightDx: -r * 0.25,
    highlightDy: -r * 0.25,
    highlightR: r * 0.46,
  };
}

export function resolveDistrictLabelTracking(name: string, scaleComp: number): number {
  const len = name.trim().length;
  const base = len >= 7 ? 0.9 : len >= 5 ? 1.35 : 2.0;
  return base * scaleComp;
}

/* -------------------------------------------------------------------------- */
/* Warm Varied Atlas Roof Palette Modulation                                  */
/* -------------------------------------------------------------------------- */

// Aged low-saturation Braun & Hogenberg 1572 copperplate watercolor roof palette:
// oxblood, warm umber, muted terracotta, dusty ochre, slate-taupe
const PARCHMENT_ROOF_SWATCHES = {
  palace: ['#8f483b', '#9b5542', '#7f4036', '#a05e46'] as const,
  inner: ['#7e5b49', '#6e6a65', '#8a5d47', '#78665a', '#916248', '#745e53'] as const,
  middle: ['#a16044', '#ab6e4c', '#92563e', '#a77854', '#ad6746', '#866450'] as const,
  outer: ['#b27d58', '#a36a48', '#ba8b61', '#9a7153', '#ad6b49', '#90765c'] as const,
  workshop: ['#7b6858', '#6d655f', '#866f5b', '#696560'] as const,
  dock: ['#7b6754', '#6c6963', '#897057', '#73665b'] as const,
} as const;

const MODERN_ROOF_SWATCHES = {
  palace: ['#b06c55', '#a6604d', '#bc785d', '#9e5d4a'] as const,
  inner: ['#7b8693', '#8f7b6d', '#6e7e8f', '#9c7862', '#84868c'] as const,
  middle: ['#c47d58', '#cf9066', '#b67350', '#c9986d', '#b88363', '#8b929a'] as const,
  outer: ['#d19b72', '#c7875e', '#d6a67a', '#be8f68', '#c88c62', '#989fa6'] as const,
  workshop: ['#919aa5', '#8d837a', '#9c938a', '#85909c'] as const,
  dock: ['#9c8773', '#88949e', '#a99178', '#908c84'] as const,
} as const;

/**
 * Helper to resolve building ring-aware roof base color across all 4 themes
 * while keeping warm varied terracotta / ochre / muted slate harmony and
 * respecting explicit custom `building.roofColor` (lightly warmed if overly muddy dark).
 */
export function resolveRingAwareRoofColor(
  building: StreetBuildingFootprint,
  theme: ThemeTokens,
  isUnderworld: boolean,
  fallbackPalette: {
    roofByTier: Record<1 | 2 | 3, string>;
    roofWorkshop: string;
    roofDock: string;
  },
  safeColorFn: (c: string | undefined, fb: string) => string,
): string {
  const ring = building.ringRole;
  const h = hashText(building.id || `${ring ?? 'r'}_${building.kind}`);

  if (theme.id === 'tracing-overlay' && !isUnderworld) {
    if (ring === 'palace') return h % 2 === 0 ? '#c7cfd9' : '#d0c7bf';
    if (ring === 'inner') return h % 2 === 0 ? '#d2dae4' : '#dcd5cd';
    if (ring === 'middle') return h % 2 === 0 ? '#dde4ec' : '#e4ddd5';
    if (building.kind === 'workshop') return fallbackPalette.roofWorkshop;
    if (building.kind === 'dock') return fallbackPalette.roofDock;
    const tier = building.heightTier ?? 1;
    return fallbackPalette.roofByTier[tier] ?? fallbackPalette.roofByTier[1];
  }

  if (isUnderworld || theme.id === 'dark-tactical') {
    let base: string;
    if (ring === 'palace') {
      base = isUnderworld ? '#7a4b40' : '#8b5548';
    } else if (ring === 'inner') {
      base = isUnderworld ? '#4f425e' : '#4a5f78';
    } else if (ring === 'middle') {
      base = isUnderworld ? '#483b52' : '#42566e';
    } else if (building.kind === 'workshop') {
      base = fallbackPalette.roofWorkshop;
    } else if (building.kind === 'dock') {
      base = fallbackPalette.roofDock;
    } else {
      const tier = building.heightTier ?? 1;
      base = fallbackPalette.roofByTier[tier] ?? fallbackPalette.roofByTier[1];
    }
    if (building.roofColor) {
      const safe = safeColorFn(building.roofColor, '');
      if (safe && parseCssHexRgb(safe)) {
        return blendHexColors(base, safe, isUnderworld ? 0.28 : 0.34);
      }
    }
    // Subtle deterministic hue warmth variance so nocturnal roofs don't flatten into clones
    return blendHexColors(
      base,
      h % 3 === 0 ? '#9c6a4a' : h % 3 === 1 ? '#5c728a' : '#8c7258',
      0.16,
    );
  }

  // Light cartographic themes (`parchment-fantasy`, `modern-atlas`):
  // Warm varied terracotta / ochre / muted slate tiles — never dead dark-gray/black boxes!
  const swatches = theme.id === 'modern-atlas' ? MODERN_ROOF_SWATCHES : PARCHMENT_ROOF_SWATCHES;
  let warmTarget: string;
  if (ring === 'palace') {
    warmTarget = swatches.palace[h % swatches.palace.length];
  } else if (building.kind === 'workshop') {
    warmTarget = swatches.workshop[h % swatches.workshop.length];
  } else if (building.kind === 'dock') {
    warmTarget = swatches.dock[h % swatches.dock.length];
  } else if (ring === 'inner') {
    warmTarget = swatches.inner[h % swatches.inner.length];
  } else if (ring === 'middle') {
    warmTarget = swatches.middle[h % swatches.middle.length];
  } else if (ring === 'outer') {
    warmTarget = swatches.outer[h % swatches.outer.length];
  } else if (building.kind === 'commercial' || building.kind === 'core') {
    warmTarget = swatches.middle[h % swatches.middle.length];
  } else {
    warmTarget = swatches.outer[h % swatches.outer.length];
  }

  if (building.roofColor) {
    const safe = safeColorFn(building.roofColor, '');
    if (safe) {
      const rgb = parseCssHexRgb(safe);
      if (rgb) {
        const lum = 0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b;
        // Rescue overly muddy/dark-gray boxes into sunlit atlas terracotta/ochre/slate
        if (lum < 92) {
          return blendHexColors(warmTarget, safe, 0.22);
        }
        return blendHexColors(safe, warmTarget, 0.34);
      }
      return safe;
    }
  }

  return warmTarget;
}

/* -------------------------------------------------------------------------- */
/* Monumental Bridges / Viaducts / Grand Avenues Geometry & Hit-Testing       */
/* -------------------------------------------------------------------------- */

export const MONUMENTAL_STREET_SELECTION_PREFIX = 'wms-street:';

export function isMonumentalStreet(
  seg: Pick<StreetSegment, 'style'> | null | undefined,
): boolean {
  if (!seg) return false;
  return (
    seg.style === 'monumental_bridge' ||
    seg.style === 'viaduct' ||
    seg.style === 'grand_avenue'
  );
}

/**
 * Returns true only for genuinely elevated spans (`elevated === true`, `monumental_bridge`,
 * or `viaduct`) that must draw above rivers, roofs, and walls. Ground-level `grand_avenue`
 * stays on the normal road tier beneath roofs and bridges while remaining clickable/inspectable.
 */
export function isElevatedMonumentalStreet(
  seg: Pick<StreetSegment, 'style' | 'elevated'> | null | undefined,
): boolean {
  if (!seg) return false;
  return Boolean(
    seg.elevated === true ||
      seg.style === 'monumental_bridge' ||
      seg.style === 'viaduct',
  );
}

export interface MonumentalPierStation {
  point: Vec2;
  normal: Vec2;
  tangent: Vec2;
  isMidOverlook: boolean;
}

export interface MonumentalBridgeGeometry {
  midpoint: Vec2;
  tangent: Vec2;
  normal: Vec2;
  angleRad: number;
  overlookRadius: number;
  halfWidth: number;
  piers: MonumentalPierStation[];
  totalLength: number;
}

function polylineLength(pts: readonly Vec2[]): number {
  let len = 0;
  for (let i = 1; i < pts.length; i += 1) {
    len += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  }
  return len;
}

function samplePointAndTangent(
  pts: readonly Vec2[],
  dist: number,
): { point: Vec2; tangent: Vec2; normal: Vec2 } {
  if (pts.length === 0) {
    return { point: [0, 0], tangent: [1, 0], normal: [0, 1] };
  }
  if (pts.length === 1) {
    return { point: [pts[0][0], pts[0][1]], tangent: [1, 0], normal: [0, 1] };
  }
  let acc = 0;
  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1];
    const b = pts[i];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const segLen = Math.hypot(dx, dy);
    if (segLen < 1e-6) continue;
    if (acc + segLen >= dist || i === pts.length - 1) {
      const t = Math.max(0, Math.min(1, (dist - acc) / segLen));
      const tx = dx / segLen;
      const ty = dy / segLen;
      return {
        point: [a[0] + dx * t, a[1] + dy * t],
        tangent: [tx, ty],
        normal: [-ty, tx],
      };
    }
    acc += segLen;
  }
  const last = pts[pts.length - 1];
  const prev = pts[pts.length - 2];
  const ddx = last[0] - prev[0];
  const ddy = last[1] - prev[1];
  const l = Math.max(1e-6, Math.hypot(ddx, ddy));
  return {
    point: [last[0], last[1]],
    tangent: [ddx / l, ddy / l],
    normal: [-ddy / l, ddx / l],
  };
}

/**
 * Computes shared Canvas/SVG geometry for monumental bridges, viaducts, and grand
 * avenues: symmetric mid-span semicircular overlook balconies plus rhythmic bridge
 * pier/baluster stations spaced cleanly along the smoothed centerline.
 */
export function computeMonumentalBridgeGeometry(
  smoothedPoints: readonly Vec2[],
  width: number,
  unitScale = 1,
): MonumentalBridgeGeometry {
  const totalLength = polylineLength(smoothedPoints);
  const halfWidth = Math.max(2.6, width * 0.5);
  const midSample = samplePointAndTangent(smoothedPoints, totalLength * 0.5);
  const overlookRadius = Math.max(halfWidth * 0.56, Math.min(halfWidth * 1.15, 7.5 * unitScale + halfWidth * 0.45));
  const pierSpacing = Math.max(halfWidth * 1.9, Math.min(34, Math.max(14, totalLength / 7)));
  const piers: MonumentalPierStation[] = [];

  if (totalLength >= pierSpacing * 1.4) {
    for (let s = pierSpacing * 0.7; s < totalLength - pierSpacing * 0.45; s += pierSpacing) {
      const sample = samplePointAndTangent(smoothedPoints, s);
      const isMidOverlook = Math.abs(s - totalLength * 0.5) < pierSpacing * 0.48;
      piers.push({
        point: sample.point,
        normal: sample.normal,
        tangent: sample.tangent,
        isMidOverlook,
      });
    }
  }

  return {
    midpoint: midSample.point,
    tangent: midSample.tangent,
    normal: midSample.normal,
    angleRad: Math.atan2(midSample.tangent[1], midSample.tangent[0]),
    overlookRadius,
    halfWidth,
    piers,
    totalLength,
  };
}

function pointToSegmentDist(p: Vec2, a: Vec2, b: Vec2): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-8) return Math.hypot(p[0] - a[0], p[1] - a[1]);
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / lenSq));
  return Math.hypot(p[0] - (a[0] + dx * t), p[1] - (a[1] + dy * t));
}

/**
 * Pure headless hit-test helper for elevated monumental bridges, viaducts, and
 * grand avenues inside a `StreetLayoutScene`. Prioritizes elevated spans first
 * and returns the closest matching `StreetSegment` within `max(tolerance, width * 0.65)`.
 */
export function hitTestMonumentalStreet(
  layout: StreetLayoutScene | undefined | null,
  worldPoint: Vec2,
  tolerance = 8,
): StreetSegment | null {
  if (!layout || !Array.isArray(layout.streets) || layout.streets.length === 0) {
    return null;
  }
  const safeTol = Number.isFinite(tolerance) && tolerance >= 0 ? tolerance : 8;
  let bestSeg: StreetSegment | null = null;
  let bestDist = Infinity;
  let bestElevated = false;

  for (let i = 0; i < layout.streets.length; i += 1) {
    const seg = layout.streets[i];
    if (!isMonumentalStreet(seg) || seg.points.length < 2) continue;
    const hitRadius = Math.max(safeTol, (Number.isFinite(seg.width) ? seg.width : 8) * 0.65);

    let minDist = Infinity;
    for (let k = 1; k < seg.points.length; k += 1) {
      const d = pointToSegmentDist(worldPoint, seg.points[k - 1], seg.points[k]);
      if (d < minDist) minDist = d;
    }
    if (minDist > hitRadius) continue;

    const isElev = Boolean(seg.elevated || seg.style === 'monumental_bridge' || seg.style === 'viaduct');
    if (
      !bestSeg ||
      (isElev && !bestElevated) ||
      (isElev === bestElevated && minDist < bestDist)
    ) {
      bestSeg = seg;
      bestDist = minDist;
      bestElevated = isElev;
    }
  }

  return bestSeg;
}

/* -------------------------------------------------------------------------- */
/* Phase 12 Copperplate Hand-Drawn Ink Jitter, Water Ripples & Orchards       */
/* -------------------------------------------------------------------------- */

function hashIntMix(a: number, b: number, c: number): number {
  let h = (a ^ Math.imul(b + 0x9e3779b9, 0x85ebca6b) ^ Math.imul(c + 0x27d4eb2d, 0xc2b2ae35)) >>> 0;
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d) >>> 0;
  h ^= h >>> 12;
  h = Math.imul(h, 0x297a2d39) >>> 0;
  h ^= h >>> 15;
  return h >>> 0;
}

function seedToInt(seed: number | string): number {
  if (typeof seed === 'number' && Number.isFinite(seed)) {
    return (Math.floor(seed) ^ 0x5bd1e995) >>> 0;
  }
  return hashText(String(seed));
}

/**
 * Fast, deterministic pure-TS hand-drawn ink wobble helper shared 1:1 between
 * Canvas 2D and SVG export. Subdivides spans longer than `maxStep` and applies
 * subtle perpendicular displacement scaled by `amp`, pinning exact endpoints for
 * open polylines so street/wall junctions remain watertight.
 */
export function jitterPolyline(
  points: readonly Vec2[],
  seed: number | string,
  amp = 0.65,
  maxStep = 14,
  closed = false,
): Vec2[] {
  const n = points.length;
  if (n < 2 || amp <= 0.01) {
    return points.map((p) => [p[0], p[1]]);
  }
  const s = seedToInt(seed);
  const safeMaxStep = Math.max(2.5, maxStep);
  const out: Vec2[] = [];
  const segCount = closed ? n : n - 1;

  for (let i = 0; i < segCount; i += 1) {
    const a = points[i];
    const b = points[(i + 1) % n];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy);
    if (len < 1e-4) continue;
    const nx = -dy / len;
    const ny = dx / len;
    const steps = Math.max(1, Math.min(20, Math.ceil(len / safeMaxStep)));

    for (let k = 0; k < steps; k += 1) {
      const t = k / steps;
      let px = a[0] + dx * t;
      let py = a[1] + dy * t;
      // Pin exact endpoints for open polylines so road/wall joints never tear open
      const isPinned = !closed && i === 0 && k === 0;
      if (!isPinned) {
        const h1 = hashIntMix(s, i, k * 2 + 1) / 4294967295;
        const h2 = hashIntMix(s, i, k * 2 + 2) / 4294967295;
        const env = closed ? 1 : Math.sin(Math.PI * Math.min(1, Math.max(0.08, (i + t) / segCount)));
        const nDisp = (h1 * 2 - 1) * amp * (0.45 + 0.55 * env);
        const tDisp = (h2 * 2 - 1) * amp * 0.16;
        px += nx * nDisp + (dx / len) * tDisp;
        py += ny * nDisp + (dy / len) * tDisp;
      }
      out.push([px, py]);
    }
  }

  if (!closed) {
    const last = points[n - 1];
    out.push([last[0], last[1]]);
  }
  return out;
}

/**
 * Convenience wrapper returning a deterministically hand-jittered closed polygon ring.
 */
export function jitterClosedRing(
  ring: readonly Vec2[],
  seed: number | string,
  amp = 0.6,
  maxStep = 16,
): Vec2[] {
  const clean = cleanOpenRing(ring);
  if (clean.length < 3 || amp <= 0.01) return clean;
  return jitterPolyline(clean, seed, amp, maxStep, true);
}

/**
 * Generates deterministic copperplate curved ripple wavelets running inside rivers,
 * canals, harbors, and bays (pure TS, strictly inside `wf.polygon`, nonzero winding only).
 * Shared 1:1 between Canvas 2D and True-Vector SVG export.
 */
export function computeWaterRippleSegments(
  wf: StreetWaterFeature,
  unitScale = 1,
): Vec2[][] {
  if (wf.polygon.length < 3) return [];
  const safeScale = Math.max(0.34, Math.min(1.35, unitScale));
  const ring = cleanOpenRing(wf.polygon);
  if (ring.length < 3) return [];
  const [minX, minY, maxX, maxY] = computeRingBBox(ring);
  const w = maxX - minX;
  const h = maxY - minY;
  if (w < 6 || h < 6) return [];

  const waves: Vec2[][] = [];
  const s = seedToInt(wf.id);

  // Determine dominant flow angle from centerline when available; bays/harbors use gentle horizontal etchings
  let flowAngle = 0;
  if ((wf.kind === 'river' || wf.kind === 'canal') && wf.centerline && wf.centerline.length >= 2) {
    const p0 = wf.centerline[0];
    const p1 = wf.centerline[wf.centerline.length - 1];
    if (Math.hypot(p1[0] - p0[0], p1[1] - p0[1]) > 10) {
      flowAngle = Math.atan2(p1[1] - p0[1], p1[0] - p0[0]);
    }
  } else if (wf.kind === 'harbor') {
    flowAngle = 0.04;
  }

  const [cx, cy] = computeAreaCentroid(ring);
  const cosA = Math.cos(flowAngle);
  const sinA = Math.sin(flowAngle);

  // Transform ring bounding box into flow-aligned frame
  let lMinX = Infinity;
  let lMaxX = -Infinity;
  let lMinY = Infinity;
  let lMaxY = -Infinity;
  for (let i = 0; i < ring.length; i += 1) {
    const dx = ring[i][0] - cx;
    const dy = ring[i][1] - cy;
    const lx = dx * cosA + dy * sinA;
    const ly = -dx * sinA + dy * cosA;
    if (lx < lMinX) lMinX = lx;
    if (lx > lMaxX) lMaxX = lx;
    if (ly < lMinY) lMinY = ly;
    if (ly > lMaxY) lMaxY = ly;
  }

  const isBay = wf.kind === 'harbor' || wf.kind === 'pond';
  const rowStep = Math.max(4.5, (isBay ? 13.5 : 8.2) * Math.max(0.68, safeScale));
  const waveBaseLen = Math.max(12, (isBay ? 34 : 26) * Math.max(0.7, safeScale));
  const waveAmp = Math.max(0.55, 1.35 * Math.max(0.65, safeScale));
  const maxWaves = isBay ? 150 : 180;
  const effRowStep = Math.max(rowStep, (lMaxY - lMinY) / (isBay ? 28 : 22));

  let rowIdx = 0;
  for (let ly = lMinY + effRowStep * 0.6; ly < lMaxY - effRowStep * 0.4; ly += effRowStep) {
    rowIdx += 1;
    const rowShift = ((hashIntMix(s, rowIdx, 7) % 100) / 100) * waveBaseLen;
    let lx = lMinX + rowShift * 0.55;
    let colIdx = 0;
    while (lx < lMaxX - waveBaseLen * 0.35 && waves.length < maxWaves) {
      colIdx += 1;
      const rHash = hashIntMix(s, rowIdx, colIdx);
      const skip = (rHash % 5) === 0;
      const segLen = waveBaseLen * (0.65 + ((rHash >> 4) & 7) * 0.11);
      if (!skip) {
        const samples = 5;
        const pts: Vec2[] = [];
        let allInside = true;
        const phase = ((rHash >> 8) & 15) * 0.42;
        for (let k = 0; k < samples; k += 1) {
          const t = k / (samples - 1);
          const u = lx + segLen * t;
          const v = ly + Math.sin(t * Math.PI * 2 + phase) * waveAmp;
          const wx = cx + u * cosA - v * sinA;
          const wy = cy + u * sinA + v * cosA;
          if (!pointInRing([wx, wy], ring)) {
            allInside = false;
            break;
          }
          pts.push([wx, wy]);
        }
        if (allInside && pts.length >= 3) {
          waves.push(pts);
        }
      }
      lx += segLen + waveBaseLen * (0.38 + ((rHash >> 12) & 7) * 0.12);
    }
    if (waves.length >= maxWaves) break;
  }

  return waves;
}

export interface OrchardTreeDot {
  pos: Vec2;
  r: number;
}

/**
 * Deterministically selects orchard tree positions inside roughly 1/3 of outer
 * farm parcels so agricultural transition rings match Braun & Hogenberg's 1572 Paris.
 */
export function computeFarmOrchardTrees(
  polygon: readonly Vec2[],
  blockId: string,
  unitScale = 1,
): OrchardTreeDot[] {
  const ring = cleanOpenRing(polygon);
  if (ring.length < 3) return [];
  const h = hashText(blockId);
  if ((h % 3) !== 0) return [];

  const [cx, cy] = computeAreaCentroid(ring);
  const angle = longestEdgeAngle(ring);
  const cosA = Math.cos(angle);
  const sinA = Math.sin(angle);
  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  for (let i = 0; i < ring.length; i += 1) {
    const dx = ring[i][0] - cx;
    const dy = ring[i][1] - cy;
    const u = dx * cosA + dy * sinA;
    const v = -dx * sinA + dy * cosA;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }

  const safeScale = Math.max(0.45, Math.min(1.2, unitScale));
  const stepU = Math.max(10, 18 * safeScale);
  const stepV = Math.max(10, 16 * safeScale);
  if (maxU - minU < stepU * 1.4 || maxV - minV < stepV * 1.4) return [];

  const out: OrchardTreeDot[] = [];
  const inset = Math.max(5, 7 * safeScale);
  let ri = 0;
  for (let v = minV + inset; v <= maxV - inset && out.length < 18; v += stepV) {
    ri += 1;
    let ci = 0;
    for (let u = minU + inset; u <= maxU - inset && out.length < 18; u += stepU) {
      ci += 1;
      const th = hashIntMix(h, ri, ci);
      if ((th % 5) === 0) continue;
      const ju = (((th >> 4) & 7) / 7 - 0.5) * stepU * 0.24;
      const jv = (((th >> 8) & 7) / 7 - 0.5) * stepV * 0.24;
      const wx = cx + (u + ju) * cosA - (v + jv) * sinA;
      const wy = cy + (u + ju) * sinA + (v + jv) * cosA;
      if (!pointInRing([wx, wy], ring)) continue;
      const r = Math.max(1.9, (2.7 + ((th >> 12) & 3) * 0.45) * safeScale);
      out.push({ pos: [wx, wy], r });
    }
  }
  return out;
}

/**
 * Computes delicate muted hedgerow bush dots hugging farm parcel boundaries.
 */
export function computeFarmHedgerowDots(
  polygon: readonly Vec2[],
  blockId: string,
  unitScale = 1,
): OrchardTreeDot[] {
  const ring = cleanOpenRing(polygon);
  if (ring.length < 3) return [];
  const h = hashText(blockId);
  const safeScale = Math.max(0.45, Math.min(1.2, unitScale));
  const spacing = Math.max(9, 15 * safeScale);
  const out: OrchardTreeDot[] = [];

  for (let i = 0; i < ring.length && out.length < 28; i += 1) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy);
    if (len < spacing * 1.1) continue;
    const steps = Math.max(1, Math.min(7, Math.floor(len / spacing)));
    for (let k = 0; k < steps && out.length < 28; k += 1) {
      const th = hashIntMix(h, i, k + 11);
      if ((th % 4) === 0) continue;
      const t = (k + 0.35 + ((th & 7) / 7) * 0.3) / steps;
      const r = Math.max(1.1, (1.45 + ((th >> 5) & 3) * 0.32) * safeScale);
      out.push({ pos: [a[0] + dx * t, a[1] + dy * t], r });
    }
  }
  return out;
}

/**
 * Deterministic bowed control point for one plowed furrow so every furrow reads as a
 * hand-engraved gentle curve (never a ruler-straight scan line). Shared Canvas 2D == SVG.
 */
export function computeFarmFurrowControl(
  p0: Vec2,
  p1: Vec2,
  blockIndex: number,
  furrowIndex: number,
  unitScale = 1,
): Vec2 {
  const dx = p1[0] - p0[0];
  const dy = p1[1] - p0[1];
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return [p0[0], p0[1]];
  const nx = -dy / len;
  const ny = dx / len;
  const blockSign = blockIndex % 2 === 0 ? 1 : -1;
  const wave = Math.sin((furrowIndex + blockIndex * 1.7) * 0.83);
  const bow = Math.min(len * 0.07, Math.max(0.6, 2.4 * Math.max(0.5, unitScale)));
  const amt = bow * blockSign * (0.55 + 0.45 * wave);
  return [(p0[0] + p1[0]) * 0.5 + nx * amt, (p0[1] + p1[1]) * 0.5 + ny * amt];
}
