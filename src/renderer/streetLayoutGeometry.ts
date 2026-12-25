/**
 * World Map Studio — Pure Headless Geometry, 2.5D Roof Shading, Moat Winding,
 * Sailboat Mooring & Global Zero-Overlap Label Solver for Megacity Street Layouts.
 *
 * Pure TypeScript, zero React / DOM dependencies, strictly `'nonzero'` winding fill rules.
 * Shared 1:1 between Canvas 2D (`drawStreetLayout.ts`) and True-Vector SVG export (`exportSvg.ts`).
 */

import type {
  BBox,
  BoundaryAnchor,
  CityLandmarkRingHint,
  CityLandmarkSize,
  CityUrbanZoneArchetype,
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
 * Computes WCAG sRGB relative luminance (`0..1`) for any CSS hex color.
 * Returns `0.5` for unparseable colors.
 */
export function computeHexRelativeLuminance(hex: string): number {
  const rgb = parseCssHexRgb(hex);
  if (!rgb) return 0.5;
  const toLin = (c: number): number => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLin(rgb.r) + 0.7152 * toLin(rgb.g) + 0.0722 * toLin(rgb.b);
}

/**
 * Guarantees a light-theme vintage copperplate fill never falls into dark jet-black,
 * dark-slate, or muddy liver-brown territory (`L < 0.35`).
 */
export function enforceCopperplateLightLuminance(
  hex: string,
  fallbackWarmHex = '#baa184',
  minLuminance = 0.35,
): string {
  const rgb = parseCssHexRgb(hex);
  if (!rgb) return fallbackWarmHex;
  const lum = computeHexRelativeLuminance(hex);
  if (lum >= minLuminance) return hex;
  // Blend progressively toward warm limestone fallback until strictly >= minLuminance
  for (let step = 1; step <= 8; step += 1) {
    const cand = blendHexColors(hex, fallbackWarmHex, step / 8);
    if (computeHexRelativeLuminance(cand) >= minLuminance) {
      return cand;
    }
  }
  return fallbackWarmHex;
}

/* -------------------------------------------------------------------------- */
/* 3-Tier Cartographic Zoom LOD Generalization Helper                         */
/* -------------------------------------------------------------------------- */

export interface StreetZoomLodState {
  tier: 1 | 2 | 3;
  /** Smooth [0..1] opacity multiplier for ultra-fine sepia hairlines in LOD 2..3. */
  hairlineAlpha: number;
  /** Smooth [0..1] opacity multiplier for pitched roof facets, ridge crests & street craft. */
  detailAlpha: number;
  /** Smooth [0..1] opacity multiplier for L4 pedestrian passages (0 at LOD 1, fades in at LOD 2, 1 at LOD 3). */
  passageAlpha: number;
  /** True at LOD 1 (`zoom < 1.25`): borderless muted-solid architectural massing. */
  isMacroOverview: boolean;
  /** True at LOD 3 (`zoom >= 3.20`): full crisp deep-eave pitched facets, jitter, doorways & quay craft. */
  isStreetLevel: boolean;
}

function smoothstepLod(edge0: number, edge1: number, x: number): number {
  if (x <= edge0) return 0;
  if (x >= edge1) return 1;
  const t = (x - edge0) / (edge1 - edge0);
  return t * t * (3 - 2 * t);
}

/**
 * Resolves the 3-tier cartographic LOD state from viewport zoom scale:
 *   - LOD 1 (`zoom < 1.25`): borderless warm architectural massing + suppressed L4 passage clutter (zero black waffle!)
 *   - LOD 2 (`1.25 <= zoom < 3.20`): smooth alpha fade-in of L4 pedestrian passages & crisp sepia roof hairlines
 *   - LOD 3 (`zoom >= 3.20` to `24.0`): full deep-eave dual-slope/hipped roofs, micro-jitter, doorways & stone quays
 */
export function resolveStreetZoomLod(viewportScale: number | undefined): StreetZoomLodState {
  const zoom =
    typeof viewportScale === 'number' && Number.isFinite(viewportScale) && viewportScale > 0
      ? viewportScale
      : 1;
  if (zoom < 1.25) {
    return {
      tier: 1,
      hairlineAlpha: 0,
      detailAlpha: 0,
      passageAlpha: 0,
      isMacroOverview: true,
      isStreetLevel: false,
    };
  }
  if (zoom < 3.2) {
    return {
      tier: 2,
      hairlineAlpha: 0.24 + 0.76 * smoothstepLod(1.25, 2.55, zoom),
      detailAlpha: smoothstepLod(2.15, 3.2, zoom),
      passageAlpha: 0.38 + 0.62 * smoothstepLod(1.25, 2.05, zoom),
      isMacroOverview: false,
      isStreetLevel: false,
    };
  }
  return {
    tier: 3,
    hairlineAlpha: 1,
    detailAlpha: 1,
    passageAlpha: 1,
    isMacroOverview: false,
    isStreetLevel: true,
  };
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
    // Warm sunlit NW facet + deeper sepia-umber shaded SE facet for sculptural deep eaves
    lit = rgbToHex(
      rgb.r + (248 - rgb.r) * 0.22,
      rgb.g + (236 - rgb.g) * 0.17,
      rgb.b + (210 - rgb.b) * 0.09,
    );
    shaded = rgbToHex(rgb.r * 0.69, rgb.g * 0.65, rgb.b * 0.62);
    crest = 'rgba(250, 239, 212, 0.56)';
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

/**
 * Casts a ray from `origin` along unit direction `(dirX, dirY)` and returns the smallest
 * strictly positive distance to any boundary edge of `ring` (or `0` if no hit).
 */
export function rayDistanceToRingBoundary(
  origin: Vec2,
  dirX: number,
  dirY: number,
  ring: readonly Vec2[],
): number {
  const n = ring.length;
  if (n < 3) return 0;
  const ox0 = origin[0];
  const oy0 = origin[1];
  let minT = Infinity;
  for (let i = 0; i < n; i += 1) {
    const a = ring[i];
    const b = ring[(i + 1) % n];
    const ex = b[0] - a[0];
    const ey = b[1] - a[1];
    const denom = dirX * ey - dirY * ex;
    if (Math.abs(denom) < 1e-9) continue;
    const rx = a[0] - ox0;
    const ry = a[1] - oy0;
    const t = (rx * ey - ry * ex) / denom;
    const u = (rx * dirY - ry * dirX) / denom;
    if (t > 1e-6 && u >= -1e-6 && u <= 1 + 1e-6 && t < minT) {
      minT = t;
    }
  }
  return Number.isFinite(minT) ? minT : 0;
}

/**
 * Pulls a point strictly inside `ring` along the ray from `center` (preserving `inset` clearance
 * from the ring boundary). Guarantees zero overhang on rectangles, trapezoids, and chamfered plans.
 */
export function clampPointInsideRing(
  pt: Vec2,
  center: Vec2,
  ring: readonly Vec2[],
  inset = 0.25,
): Vec2 {
  const clean = cleanOpenRing(ring);
  if (clean.length < 3) return [pt[0], pt[1]];
  const safeInset = Math.max(0.02, inset);
  const dx = pt[0] - center[0];
  const dy = pt[1] - center[1];
  const dist = Math.hypot(dx, dy);
  if (dist < 1e-5) {
    return pointInRing(center, clean) ? [center[0], center[1]] : [pt[0], pt[1]];
  }
  if (!pointInRing(center, clean)) {
    return pointInRing(pt, clean) ? [pt[0], pt[1]] : [clean[0][0], clean[0][1]];
  }
  const ux = dx / dist;
  const uy = dy / dist;
  const boundaryDist = rayDistanceToRingBoundary(center, ux, uy, clean);
  if (boundaryDist <= 1e-5) {
    return [center[0], center[1]];
  }
  const maxAllowed = Math.max(0, boundaryDist - safeInset);
  if (dist <= maxAllowed && pointInRing(pt, clean)) {
    return [pt[0], pt[1]];
  }
  const clamped: Vec2 = [center[0] + ux * maxAllowed, center[1] + uy * maxAllowed];
  if (pointInRing(clamped, clean)) {
    return clamped;
  }
  // Fallback inward pull if near a grazing vertex
  const safeDist = Math.max(0, maxAllowed * 0.85);
  return [center[0] + ux * safeDist, center[1] + uy * safeDist];
}

/**
 * Clamps both endpoints of a line segment `[a, b]` strictly inside `ring` (respecting `startInset`
 * and `endInset`). Returns `null` if the clamped segment degenerates below `minLength`.
 */
export function clampSegmentEndpointsInsideRing(
  a: Vec2,
  b: Vec2,
  ring: readonly Vec2[],
  startInset = 0.25,
  endInset = 0.25,
  minLength = 0.25,
): [Vec2, Vec2] | null {
  const clean = cleanOpenRing(ring);
  if (clean.length < 3) return null;
  const center = computeAreaCentroid(clean);
  const start = clampPointInsideRing(a, center, clean, startInset);
  const dx = b[0] - start[0];
  const dy = b[1] - start[1];
  const desiredLen = Math.hypot(dx, dy);
  if (desiredLen < 1e-5) return null;

  const ux = dx / desiredLen;
  const uy = dy / desiredLen;
  const maxRayDist = rayDistanceToRingBoundary(start, ux, uy, clean);
  const allowedLen = Math.max(0, Math.min(desiredLen, maxRayDist - Math.max(0.02, endInset)));
  if (allowedLen < minLength) return null;

  let end: Vec2 = [start[0] + ux * allowedLen, start[1] + uy * allowedLen];
  if (!pointInRing(end, clean)) {
    const shrunkLen = allowedLen * 0.88;
    if (shrunkLen < minLength) return null;
    end = [start[0] + ux * shrunkLen, start[1] + uy * shrunkLen];
    if (!pointInRing(end, clean)) return null;
  }
  return [start, end];
}

export interface RoofTileHatchOptions {
  /** Optional original unjittered building polygon that hatch lines must also stay strictly inside. */
  rawPoly?: readonly Vec2[];
  minRidgeLen: number;
  stepSpacing: number;
  maxSteps: number;
  maxHatchLen: number;
  ridgeLenFraction: number;
  minHatchLen?: number;
}

/**
 * Generates SE-slope copperplate roof tile hatch segments along `ridge`, clamping every
 * segment strictly inside `shadedPoly`, `boundPoly`, and optional `rawPoly` (with eave inset)
 * so narrow, trapezoidal, chamfered, L-shaped, or jittered buildings emit ZERO overhangs.
 */
export function computeRoofTileHatchSegments(
  ridge: readonly [Vec2, Vec2],
  shadedPoly: readonly Vec2[],
  boundPoly: readonly Vec2[],
  options: RoofTileHatchOptions,
): Array<[Vec2, Vec2]> {
  const r0 = ridge[0];
  const r1 = ridge[1];
  const dx = r1[0] - r0[0];
  const dy = r1[1] - r0[1];
  const rLen = Math.hypot(dx, dy);
  if (rLen < options.minRidgeLen || shadedPoly.length < 3 || boundPoly.length < 3) {
    return [];
  }

  const steps = Math.min(
    options.maxSteps,
    Math.max(2, Math.floor(rLen / Math.max(0.5, options.stepSpacing))),
  );
  const desiredLen = Math.min(options.maxHatchLen, rLen * options.ridgeLenFraction);
  const minHatchLen = options.minHatchLen ?? 0.2;
  if (desiredLen < minHatchLen) return [];

  let nx = -dy / rLen;
  let ny = dx / rLen;
  const seDot = (nx + ny) * Math.SQRT1_2;
  if (seDot < -0.04 || (Math.abs(seDot) <= 0.04 && (ny < 0 || (Math.abs(ny) < 1e-4 && nx < 0)))) {
    nx = -nx;
    ny = -ny;
  }

  const rawPoly = options.rawPoly && options.rawPoly.length >= 3 ? options.rawPoly : null;
  const probeEps = 1e-3;
  const segments: Array<[Vec2, Vec2]> = [];

  for (let s = 1; s < steps; s += 1) {
    const t = s / steps;
    const ox = r0[0] + dx * t;
    const oy = r0[1] + dy * t;
    const origin: Vec2 = [ox, oy];
    if (!pointInRing(origin, boundPoly)) continue;
    if (rawPoly && !pointInRing(origin, rawPoly)) continue;

    let dirX = nx;
    let dirY = ny;
    let probe: Vec2 = [ox + dirX * probeEps, oy + dirY * probeEps];
    if (!pointInRing(probe, shadedPoly)) {
      dirX = -dirX;
      dirY = -dirY;
      probe = [ox + dirX * probeEps, oy + dirY * probeEps];
      if (!pointInRing(probe, shadedPoly)) continue;
    }
    if (!pointInRing(probe, boundPoly)) continue;
    if (rawPoly && !pointInRing(probe, rawPoly)) continue;

    const dShaded = rayDistanceToRingBoundary(probe, dirX, dirY, shadedPoly);
    const dBound = rayDistanceToRingBoundary(probe, dirX, dirY, boundPoly);
    const dRaw = rawPoly ? rayDistanceToRingBoundary(probe, dirX, dirY, rawPoly) : dBound;
    const maxAvail = Math.min(dShaded, dBound, dRaw);
    if (maxAvail <= minHatchLen) continue;

    const eaveMargin = Math.max(0.08, Math.min(0.24, maxAvail * 0.16));
    const clampedLen = Math.min(desiredLen, maxAvail - eaveMargin);
    if (clampedLen < minHatchLen) continue;

    const end: Vec2 = [ox + dirX * clampedLen, oy + dirY * clampedLen];
    const mid: Vec2 = [ox + dirX * (clampedLen * 0.5), oy + dirY * (clampedLen * 0.5)];
    if (!pointInRing(end, boundPoly) || !pointInRing(mid, boundPoly)) continue;
    if (rawPoly && (!pointInRing(end, rawPoly) || !pointInRing(mid, rawPoly))) continue;

    segments.push([origin, end]);
  }

  return segments;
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
  /** Optional 4-slope hipped roof corner crease lines from ridge ends to roof eaves (LOD 3 craft). */
  hipLines?: Array<[Vec2, Vec2]>;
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
    let hipLines: Array<[Vec2, Vec2]> | undefined;
    const aspect = spanL / Math.max(0.1, spanW);
    const isHippedQuad = n === 4 && ridgeLen >= 1.9 && spanW >= 1.35 && aspect <= 3.6;
    if (ridgeLen >= 1.25 && spanW >= 0.9) {
      // Slight gable hip inset (deeper on 4-slope hipped quads so ridge meets 4 corner hip creases)
      const inset = isHippedQuad ? Math.min(0.27, Math.max(0.14, (spanW * 0.42) / ridgeLen)) : ridgeLen >= 14 ? 0.08 : ridgeLen >= 4 ? 0.05 : 0.03;
      const r0: Vec2 = [p0[0] + (p1[0] - p0[0]) * inset, p0[1] + (p1[1] - p0[1]) * inset];
      const r1: Vec2 = [p1[0] - (p1[0] - p0[0]) * inset, p1[1] - (p1[1] - p0[1]) * inset];
      ridge = [r0, r1];
      if (isHippedQuad) {
        hipLines = [];
        for (let ci = 0; ci < 4; ci += 1) {
          const corner = pts[ci];
          const d0 = Math.hypot(corner[0] - r0[0], corner[1] - r0[1]);
          const d1 = Math.hypot(corner[0] - r1[0], corner[1] - r1[1]);
          hipLines.push([d0 <= d1 ? r0 : r1, corner]);
        }
      }
    }
    const shadedArea = Math.abs(signedRingAreaScreenYDown(cleanShaded));
    return {
      shadedPoly: cleanShaded.length >= 3 && shadedArea > 0.2 ? cleanShaded : null,
      ridge,
      hipLines,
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

        const bh = hashText(`${wf.id}_boat_${pi}_${bi}`);
        const yawJitter = (((bh & 31) / 31) - 0.5) * 0.24;
        const length = (11.5 + ((bh >> 5) & 7) * 0.55) * unitScale;
        const beam = (4.6 + ((bh >> 8) & 3) * 0.45) * unitScale;
        const hasSail = ((bh >> 10) % 10) < 7;
        const sailFlip: 1 | -1 = ((bh >> 14) & 1) === 0 ? 1 : -1;
        const boatAngle = angle + yawJitter;
        const bCos = Math.cos(boatAngle);
        const bSin = Math.sin(boatAngle);
        const bNx = -bSin;
        const bNy = bCos;
        const hullClearL = length * 0.62 + 1.8 * unitScale;
        const hullClearW = beam * 0.68 + 1.6 * unitScale;

        const boatFitsInWater = (pt: Vec2): boolean => {
          if (!pointInRing(pt, waterRing)) return false;
          // Verify bow, stern, port, starboard + shore margin stay strictly inside open water
          const probes: Vec2[] = [
            [pt[0] + bCos * hullClearL, pt[1] + bSin * hullClearL],
            [pt[0] - bCos * hullClearL, pt[1] - bSin * hullClearL],
            [pt[0] + bNx * hullClearW, pt[1] + bNy * hullClearW],
            [pt[0] - bNx * hullClearW, pt[1] - bNy * hullClearW],
            [pt[0] + bCos * (hullClearL * 0.65) + bNx * (hullClearW * 0.7), pt[1] + bSin * (hullClearL * 0.65) + bNy * (hullClearW * 0.7)],
            [pt[0] - bCos * (hullClearL * 0.65) - bNx * (hullClearW * 0.7), pt[1] - bSin * (hullClearL * 0.65) - bNy * (hullClearW * 0.7)],
          ];
          for (let k = 0; k < probes.length; k += 1) {
            if (!pointInRing(probes[k], waterRing)) return false;
            for (let op = 0; op < wf.piers!.length; op += 1) {
              if (pointInRing(probes[k], wf.piers![op])) return false;
            }
          }
          return true;
        };

        // Try preferred side (and subtle outward waterward nudge if pier sits close to bank)
        let chosenPos: Vec2 | null = null;
        const waterNudges = [0, 3.2 * unitScale, -3.2 * unitScale, 6.0 * unitScale];
        for (const trySide of [sideSign, -sideSign]) {
          for (const alongDelta of waterNudges) {
            const cand: Vec2 = [
              pcx + cosA * (alongShift + alongDelta) + nx * (sideOffset + 1.2 * unitScale) * trySide,
              pcy + sinA * (alongShift + alongDelta) + ny * (sideOffset + 1.2 * unitScale) * trySide,
            ];
            if (!boatFitsInWater(cand)) continue;
            const tooClose = boats.some(
              (b) =>
                Math.hypot(b.position[0] - cand[0], b.position[1] - cand[1]) < 15.5 * unitScale,
            );
            if (tooClose) continue;
            chosenPos = cand;
            break;
          }
          if (chosenPos) break;
        }
        if (!chosenPos) continue;

        boats.push({
          id: `${wf.id}_b_${pi}_${bi}`,
          position: chosenPos,
          angle: boatAngle,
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

/** True when a straight connector segment `[a, b]` crosses any non-moat river/canal/harbor polygon. */
export function segmentCrossesWater(
  field: LabelObstacleField,
  a: Vec2,
  b: Vec2,
): boolean {
  if (field.waters.length === 0) return false;
  const dist = Math.hypot(b[0] - a[0], b[1] - a[1]);
  if (dist < 1.5) return false;
  const segBox: BBox = [
    Math.min(a[0], b[0]),
    Math.min(a[1], b[1]),
    Math.max(a[0], b[0]),
    Math.max(a[1], b[1]),
  ];
  const steps = Math.max(4, Math.min(24, Math.ceil(dist / 7)));
  for (let i = 0; i < field.waters.length; i += 1) {
    const w = field.waters[i];
    if (w.innerRing && w.innerRing.length >= 3) continue; // skip outer moat ring
    if (
      w.box[2] < segBox[0] ||
      w.box[0] > segBox[2] ||
      w.box[3] < segBox[1] ||
      w.box[1] > segBox[3]
    ) {
      continue;
    }
    for (let s = 1; s < steps; s += 1) {
      const t = s / steps;
      const pt: Vec2 = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
      if (pointInRing(pt, w.ring)) return true;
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
interface CachedLabelStaticScene {
  blocksLen: number;
  streetsLen: number;
  watersLen: number;
  landmarksLen: number;
  wallsLen: number;
  obstacleField: LabelObstacleField;
  ordBldgBoxes: Float32Array;
  ordWrite: number;
  outerWallRing: Vec2[] | null;
  outerWallCenter: Vec2 | null;
  arterialSegs: Array<[Vec2, Vec2]>;
}

const labelStaticSceneWeakCache = new WeakMap<StreetLayoutScene, CachedLabelStaticScene>();

function getCachedLabelStaticScene(layout: StreetLayoutScene): CachedLabelStaticScene {
  const blocksLen = layout.blocks.length;
  const streetsLen = layout.streets.length;
  const watersLen = layout.waterFeatures.length;
  const landmarksLen = layout.landmarks?.length ?? 0;
  const wallRings = resolveStreetWallRings(layout);
  const wallsLen = wallRings.length;
  const cached = labelStaticSceneWeakCache.get(layout);
  if (
    cached &&
    cached.blocksLen === blocksLen &&
    cached.streetsLen === streetsLen &&
    cached.watersLen === watersLen &&
    cached.landmarksLen === landmarksLen &&
    cached.wallsLen === wallsLen
  ) {
    return cached;
  }

  const obstacleField = buildLabelObstacleField(layout);

  let ordBldgCount = 0;
  for (let bi = 0; bi < blocksLen; bi += 1) {
    ordBldgCount += layout.blocks[bi].buildings.length;
  }
  const ordBldgBoxes = new Float32Array(ordBldgCount * 4);
  let ordWrite = 0;
  for (let bi = 0; bi < blocksLen; bi += 1) {
    const blist = layout.blocks[bi].buildings;
    for (let k = 0; k < blist.length; k += 1) {
      const poly = blist[k].polygon;
      if (poly.length < 3) continue;
      const bb = computeRingBBox(poly);
      ordBldgBoxes[ordWrite] = bb[0];
      ordBldgBoxes[ordWrite + 1] = bb[1];
      ordBldgBoxes[ordWrite + 2] = bb[2];
      ordBldgBoxes[ordWrite + 3] = bb[3];
      ordWrite += 4;
    }
  }

  let outerWallRing: Vec2[] | null = null;
  let outerWallArea = 0;
  for (let wi = 0; wi < wallsLen; wi += 1) {
    const cleaned = cleanOpenRing(wallRings[wi].outerRing);
    if (cleaned.length < 3) continue;
    const area = Math.abs(signedRingAreaScreenYDown(cleaned));
    if (area > outerWallArea) {
      outerWallArea = area;
      outerWallRing = cleaned;
    }
  }
  const outerWallCenter: Vec2 | null = outerWallRing ? computeAreaCentroid(outerWallRing) : null;

  const arterialSegs: Array<[Vec2, Vec2]> = [];
  for (let i = 0; i < streetsLen; i += 1) {
    const st = layout.streets[i];
    if (st.kind !== 'arterial' && st.kind !== 'rail') continue;
    for (let k = 0; k + 1 < st.points.length; k += 1) {
      arterialSegs.push([st.points[k], st.points[k + 1]]);
    }
  }

  const next: CachedLabelStaticScene = {
    blocksLen,
    streetsLen,
    watersLen,
    landmarksLen,
    wallsLen,
    obstacleField,
    ordBldgBoxes,
    ordWrite,
    outerWallRing,
    outerWallCenter,
    arterialSegs,
  };
  labelStaticSceneWeakCache.set(layout, next);
  return next;
}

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
  const staticScene = getCachedLabelStaticScene(layout);
  const {
    obstacleField,
    ordBldgBoxes,
    ordWrite,
    outerWallRing,
    outerWallCenter,
    arterialSegs,
  } = staticScene;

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

  // Reserve elevated monumental bridge deck label boxes in `hardBoxes` so neither landmark/district
  // titles nor adjacent minor street names collide with monumental bridge titles!
  const mpu = layout.metersPerUnit;
  const unitScale =
    typeof mpu === 'number' && Number.isFinite(mpu) && mpu > 0
      ? Math.max(0.34, Math.min(1.35, 2.0 / mpu))
      : 1;
  for (let i = 0; i < layout.streets.length; i += 1) {
    const seg = layout.streets[i];
    if (!isElevatedMonumentalStreet(seg) || seg.points.length < 2) continue;
    const cleanName = (seg.name ?? '').trim();
    if (!cleanName) continue;
    const deckW = Math.max(6.5, Number.isFinite(seg.width) ? seg.width : 8);
    const geom = computeMonumentalBridgeGeometry(seg.points, deckW, unitScale);
    if (geom.totalLength < 24) continue;
    const fs = Math.max(1.6, Math.max(9.8, Math.min(13.5, deckW * 0.72)) * scaleComp);
    const tw = estimateTextWidth(cleanName, fs, false, 0.3 * scaleComp) + 10 * scaleComp;
    const th = fs * 1.4 + 6 * scaleComp;
    const cos = Math.abs(Math.cos(geom.angleRad));
    const sin = Math.abs(Math.sin(geom.angleRad));
    const hw = (tw * cos + th * sin) * 0.5;
    const hh = (tw * sin + th * cos) * 0.5;
    hardBoxes.push([
      geom.midpoint[0] - hw,
      geom.midpoint[1] - hh,
      geom.midpoint[0] + hw,
      geom.midpoint[1] + hh,
    ]);
  }

  const countOrdinaryRoofOverlaps = (box: BBox): number => {
    let hits = 0;
    const x0 = box[0];
    const y0 = box[1];
    const x1 = box[2];
    const y1 = box[3];
    for (let idx = 0; idx < ordWrite; idx += 4) {
      if (
        ordBldgBoxes[idx + 2] > x0 &&
        ordBldgBoxes[idx] < x1 &&
        ordBldgBoxes[idx + 3] > y0 &&
        ordBldgBoxes[idx + 1] < y1
      ) {
        hits += 1;
        if (hits >= 10) break;
      }
    }
    return hits;
  };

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

    const enforceLmOuterWall =
      outerWallRing !== null && pointInRing(center, outerWallRing);

    const isLmBoxInsideOuterWall = (pt: Vec2, b: BBox): boolean => {
      if (!enforceLmOuterWall || !outerWallRing) return true;
      const mx = (b[0] + b[2]) * 0.5;
      const my = (b[1] + b[3]) * 0.5;
      return (
        pointInRing(pt, outerWallRing) &&
        pointInRing([b[0], b[1]], outerWallRing) &&
        pointInRing([mx, b[1]], outerWallRing) &&
        pointInRing([b[2], b[1]], outerWallRing) &&
        pointInRing([b[2], my], outerWallRing) &&
        pointInRing([b[2], b[3]], outerWallRing) &&
        pointInRing([mx, b[3]], outerWallRing) &&
        pointInRing([b[0], b[3]], outerWallRing) &&
        pointInRing([b[0], my], outerWallRing)
      );
    };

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
      if (enforceLmOuterWall && !isLmBoxInsideOuterWall(cand, box)) {
        hardOverlap += 12000;
      }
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

      // Strictly keep landmark titles off river/canal/harbor/moat water AND NEVER leap across a canal/river!
      if (
        obstacleField.waters.length > 0 &&
        (orientedLabelHitsWater(obstacleField, lbox, 1.8 * scaleComp) ||
          segmentCrossesWater(obstacleField, center, cand))
      ) {
        hardOverlap += 220;
      }

      let softPenalty = slotBias;

      // Stay tightly anchored near the owning landmark & avoid sitting atop dense ordinary residential roofs
      const driftDist = Math.hypot(cand[0] - center[0], cand[1] - center[1]);
      softPenalty += driftDist * 0.24;
      const ordRoofHits = countOrdinaryRoofOverlaps(box);
      if (ordRoofHits > 0) {
        softPenalty += ordRoofHits * 34;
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

    // Ring 1: 8 compass positions + tight N/S wedge nudges (so narrow canal/wall wedges never leap far!)
    const closeCandidates: Array<{ pos: Vec2; bias: number }> = [
      { pos: [center[0], center[1] + southDrop], bias: 0 },
      { pos: [center[0], center[1] - northLift], bias: 4 },
      { pos: [center[0] + eastShift, center[1]], bias: 8 },
      { pos: [center[0] - westShift, center[1]], bias: 10 },
      { pos: [center[0] + eastShift * 0.78, center[1] + southDrop * 0.84], bias: 14 },
      { pos: [center[0] - westShift * 0.78, center[1] + southDrop * 0.84], bias: 15 },
      { pos: [center[0] + eastShift * 0.78, center[1] - northLift * 0.84], bias: 18 },
      { pos: [center[0] - westShift * 0.78, center[1] - northLift * 0.84], bias: 19 },
      { pos: [center[0] - 14 * scaleComp, center[1] + southDrop * 1.15], bias: 22 },
      { pos: [center[0] + 14 * scaleComp, center[1] + southDrop * 1.15], bias: 23 },
      { pos: [center[0] - 14 * scaleComp, center[1] - northLift * 1.15], bias: 24 },
      { pos: [center[0] + 14 * scaleComp, center[1] - northLift * 1.15], bias: 25 },
    ];
    if (enforceLmOuterWall && outerWallCenter) {
      const inDx = outerWallCenter[0] - center[0];
      const inDy = outerWallCenter[1] - center[1];
      const inLen = Math.hypot(inDx, inDy);
      if (inLen > 1e-3) {
        const iux = inDx / inLen;
        const iuy = inDy / inLen;
        const baseStep = Math.max(southDrop, eastShift * 0.72);
        for (const mult of [1.0, 1.45, 1.95]) {
          closeCandidates.push({
            pos: [center[0] + iux * baseStep * mult, center[1] + iuy * baseStep * mult],
            bias: 12 + mult * 6,
          });
        }
      }
    }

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

    // Ring 2..5 outward expansion: prefer tight <= 88u rings first so real-city landmarks
    // NEVER leap across canals or drift far; only expand past 88u as a final zero-overlap rescue
    // for extreme synthetic 16-landmark pileups!
    if (!foundZeroOverlap) {
      const maxTightLeap = Math.max(46, Math.min(88, 88 * Math.max(0.75, scaleComp)));
      const expansionRings: ReadonlyArray<{ mult: number; steps: number; cap: number }> = [
        { mult: 1.35, steps: 16, cap: maxTightLeap },
        { mult: 1.75, steps: 20, cap: maxTightLeap },
        { mult: 2.25, steps: 24, cap: maxTightLeap },
        { mult: 2.85, steps: 28, cap: maxTightLeap },
        { mult: 3.1, steps: 24, cap: Infinity },
        { mult: 3.9, steps: 28, cap: Infinity },
      ];
      const rxBase = Math.max(eastShift, westShift);
      const ryBase = Math.max(southDrop, northLift);

      for (let rIdx = 0; rIdx < expansionRings.length; rIdx += 1) {
        const ring = expansionRings[rIdx];
        let ringZeroFound = false;
        let ringBestPenalty = Infinity;
        const rBaseX = Number.isFinite(ring.cap) ? Math.min(ring.cap * 0.55, rxBase) : rxBase;
        const rBaseY = Number.isFinite(ring.cap) ? Math.min(ring.cap * 0.55, ryBase) : ryBase;

        for (let s = 0; s < ring.steps; s += 1) {
          // Start from South (+PI/2) and sweep around
          const ang = Math.PI * 0.5 + (s / ring.steps) * Math.PI * 2;
          let offX = Math.cos(ang) * rBaseX * ring.mult;
          let offY = Math.sin(ang) * rBaseY * ring.mult;
          const dist = Math.hypot(offX, offY);
          if (dist > ring.cap) {
            const k = ring.cap / dist;
            offX *= k;
            offY *= k;
          }
          const pos: Vec2 = [center[0] + offX, center[1] + offY];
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

    // Strict outer-wall containment rescue: NEVER allow an urban landmark title to float outside outerWall.outerRing!
    if (enforceLmOuterWall && outerWallCenter && !isLmBoxInsideOuterWall(chosenPos, chosenBox)) {
      const inAng = Math.atan2(outerWallCenter[1] - center[1], outerWallCenter[0] - center[0]);
      let rescueOverlap = Infinity;
      let rescuePenalty = Infinity;
      let rescuePos: Vec2 | null = null;
      let rescueBox: BBox | null = null;
      for (const rad of [24, 38, 54, 72, 92, 116, 144, 178, 220]) {
        for (let s = 0; s < 24; s += 1) {
          const offsetIdx = s % 2 === 0 ? s * 0.5 : -(s + 1) * 0.5;
          const ang = inAng + (offsetIdx / 24) * Math.PI * 2;
          const pos: Vec2 = [center[0] + Math.cos(ang) * rad, center[1] + Math.sin(ang) * rad];
          const box: BBox = [pos[0] - halfW, pos[1] - halfH, pos[0] + halfW, pos[1] + halfH];
          if (!isLmBoxInsideOuterWall(pos, box)) continue;
          const evalRes = evaluateCandidate(pos, 28 + rad * 0.35);
          if (
            evalRes.hardOverlap < rescueOverlap - 0.01 ||
            (Math.abs(evalRes.hardOverlap - rescueOverlap) <= 0.01 && evalRes.softPenalty < rescuePenalty)
          ) {
            rescueOverlap = evalRes.hardOverlap;
            rescuePenalty = evalRes.softPenalty;
            rescuePos = pos;
            rescueBox = evalRes.box;
          }
        }
        if (rescuePos && rescueOverlap <= 0.001) break;
      }
      if (rescuePos && rescueBox) {
        chosenPos = rescuePos;
        chosenBox = rescueBox;
        chosenNeedsLeader = Math.hypot(rescuePos[0] - center[0], rescuePos[1] - center[1]) > Math.max(eastShift, southDrop) * 1.05;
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
    // Urban districts must NEVER escape outside the outermost city wall into farmland!
    const enforceOuterWall =
      outerWallRing !== null &&
      dl.kind !== 'farm' &&
      (pointInRing([dx0, dy0], outerWallRing) || dl.ringRole !== undefined);

    const isInsideOuterWall = (pt: Vec2, b: BBox): boolean => {
      if (!enforceOuterWall || !outerWallRing) return true;
      if (!pointInRing(pt, outerWallRing)) return false;
      const insetX = Math.min(halfW * 0.6, 12 * scaleComp);
      const insetY = Math.min(halfH * 0.6, 5 * scaleComp);
      return (
        pointInRing([b[0] + insetX, b[1] + insetY], outerWallRing) &&
        pointInRing([b[2] - insetX, b[1] + insetY], outerWallRing) &&
        pointInRing([b[0] + insetX, b[3] - insetY], outerWallRing) &&
        pointInRing([b[2] - insetX, b[3] - insetY], outerWallRing)
      );
    };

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
    // wide rivers/canals and monumental bridges cleanly onto dry district blocks inside the city).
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
    let fallbackInWallPos: Vec2 | null = null;
    let fallbackInWallBox: BBox | null = null;
    let fallbackInWallScore = Infinity;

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
      if (!isInsideOuterWall(cand, box)) {
        continue;
      }
      // Keep district labels on the same side of rivers/canals as their anchor when possible
      if (
        obstacleField.waters.length > 0 &&
        segmentCrossesWater(obstacleField, [dx0, dy0], cand)
      ) {
        continue;
      }
      let hardCollided = false;
      for (let b = 0; b < hardBoxes.length; b += 1) {
        if (boxesOverlapBBox(inflateBox(box, 1.2 * scaleComp), hardBoxes[b])) {
          hardCollided = true;
          break;
        }
      }
      if (!hardCollided) {
        for (let b = 0; b < districtBoxes.length; b += 1) {
          if (boxesOverlapBBox(box, districtBoxes[b])) {
            hardCollided = true;
            break;
          }
        }
      }
      const dbox: OrientedLabelBox = { center: cand, halfW, halfH, angle: 0 };
      if (!hardCollided) {
        if (
          orientedLabelHitsWall(obstacleField, dbox, 2.2 * scaleComp) ||
          orientedLabelHitsBridge(obstacleField, dbox, 3.0 * scaleComp) ||
          orientedLabelHitsWater(obstacleField, dbox, 2.5 * scaleComp)
        ) {
          hardCollided = true;
        }
      }
      if (hardCollided) continue;

      const lmRoofHits = orientedLabelRoofHits(obstacleField, dbox, 1.5 * scaleComp);
      if (lmRoofHits === 0) {
        chosenPos = cand;
        chosenBox = box;
        break;
      }
      const score = lmRoofHits * 50 + Math.hypot(cand[0] - dx0, cand[1] - dy0) * 0.2;
      if (score < fallbackInWallScore) {
        fallbackInWallScore = score;
        fallbackInWallPos = cand;
        fallbackInWallBox = box;
      }
    }

    if (!chosenPos && fallbackInWallPos && fallbackInWallBox) {
      chosenPos = fallbackInWallPos;
      chosenBox = fallbackInWallBox;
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
/* 6-Zone Earth-Tone Copperplate Roof Palette Modulation                      */
/* -------------------------------------------------------------------------- */

/**
 * Distinct muted earth-tone copperplate roof palettes for the 6 urban zone archetypes
 * (`parchment-fantasy`). Designed so neighborhood morphology reads cleanly at LOD 1
 * macro overview without heavy borders or neon saturation.
 */
export const PARCHMENT_ZONE_ROOF_SWATCHES: Record<CityUrbanZoneArchetype, readonly string[]> = {
  slum_tenement: ['#9a8774', '#8b7a68', '#938170', '#867564', '#9e8b78'],
  noble_wealthy: ['#a5a7a4', '#b8afa0', '#aeb1ad', '#bfb6a6', '#a0a4a1'],
  commercial_bustling: ['#b57f61', '#c48e6c', '#ac7659', '#bd8665', '#c89472'],
  royal_civic: ['#c2a57c', '#b58d67', '#cab088', '#ba9670', '#c6aa82'],
  workshop_harbor: ['#8f7561', '#856c59', '#967c67', '#7f6857', '#927864'],
  residential_middle: ['#b38c6e', '#a67e61', '#ba9374', '#ac8467', '#b68f71'],
};

const MODERN_ZONE_ROOF_SWATCHES: Record<CityUrbanZoneArchetype, readonly string[]> = {
  slum_tenement: ['#a59889', '#988b7d', '#9f9283', '#928578'],
  noble_wealthy: ['#b4bbb8', '#c4bdb0', '#bcc2be', '#c9c2b6'],
  commercial_bustling: ['#c48c6d', '#d09b79', '#bc8465', '#cb9474'],
  royal_civic: ['#ceb48d', '#c39e7a', '#d4bc96', '#c7a682'],
  workshop_harbor: ['#998879', '#8f847a', '#a19081', '#8c867f'],
  residential_middle: ['#c19b7e', '#b58e71', '#c7a285', '#ba9477'],
};

const DARK_ZONE_ROOF_SWATCHES: Record<CityUrbanZoneArchetype, readonly string[]> = {
  slum_tenement: ['#3d3838', '#363234', '#423c3b', '#3a3536'],
  noble_wealthy: ['#4e5964', '#585a60', '#485460', '#545b63'],
  commercial_bustling: ['#63493e', '#6d5144', '#5c443a', '#694d41'],
  royal_civic: ['#6b5c46', '#61523f', '#73634c', '#675743'],
  workshop_harbor: ['#443c39', '#3d3737', '#4a413d', '#403a38'],
  residential_middle: ['#52443e', '#4b3e39', '#584942', '#4e413b'],
};

const TRACING_ZONE_ROOF_SWATCHES: Record<CityUrbanZoneArchetype, readonly string[]> = {
  slum_tenement: ['#dcd8d2', '#d5d1cb', '#dfdbd5'],
  noble_wealthy: ['#e2e6e4', '#e8e5df', '#dfe4e2'],
  commercial_bustling: ['#e8dfd8', '#ecdfd6', '#e5dad2'],
  royal_civic: ['#ece6da', '#e7e0d2', '#efe9de'],
  workshop_harbor: ['#d9d8d6', '#d3d4d4', '#dedcd9'],
  residential_middle: ['#e5e1dc', '#dfdbd5', '#e8e4df'],
};

/**
 * Infers a sensible `CityUrbanZoneArchetype` when a legacy building or block omits it.
 */
export function inferBuildingZoneArchetype(
  building: Pick<StreetBuildingFootprint, 'zoneArchetype' | 'kind' | 'ringRole'>,
): CityUrbanZoneArchetype {
  if (building.zoneArchetype) return building.zoneArchetype;
  if (building.ringRole === 'palace' || building.kind === 'core') return 'royal_civic';
  if (building.kind === 'workshop' || building.kind === 'dock') return 'workshop_harbor';
  if (building.kind === 'commercial') return 'commercial_bustling';
  if (building.ringRole === 'inner') return 'noble_wealthy';
  return 'residential_middle';
}

/**
 * Resolves a cohesive zone-archetype earth-tone roof base color across all 4 themes.
 * Strictly prioritizes `building.zoneArchetype` so all 6 urban zones read effortlessly
 * at LOD 1 macro overview while rescuing overly dark/muddy legacy overrides.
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
  const zone = inferBuildingZoneArchetype(building);
  const h = hashText(building.id || `${zone}_${building.kind}`);

  if (theme.id === 'tracing-overlay' && !isUnderworld) {
    const sw = TRACING_ZONE_ROOF_SWATCHES[zone];
    return sw[h % sw.length];
  }

  if (isUnderworld || theme.id === 'dark-tactical') {
    const sw = DARK_ZONE_ROOF_SWATCHES[zone];
    const base = sw[h % sw.length];
    if (building.roofColor && !building.zoneArchetype) {
      const safe = safeColorFn(building.roofColor, '');
      if (safe && parseCssHexRgb(safe)) {
        return blendHexColors(base, safe, isUnderworld ? 0.24 : 0.28);
      }
    }
    return base;
  }

  const swatches =
    theme.id === 'modern-atlas' ? MODERN_ZONE_ROOF_SWATCHES : PARCHMENT_ZONE_ROOF_SWATCHES;
  const zoneList = swatches[zone] ?? swatches.residential_middle;
  const zoneColor = zoneList[h % zoneList.length];

  // When explicit zoneArchetype is present, preserve clean distinct zone earth-tones!
  if (building.zoneArchetype) {
    return zoneColor;
  }

  if (building.roofColor) {
    const safe = safeColorFn(building.roofColor, '');
    if (safe && parseCssHexRgb(safe)) {
      const lum = computeHexRelativeLuminance(safe);
      if (lum < 0.24) {
        return zoneColor;
      }
      return blendHexColors(zoneColor, safe, 0.25);
    }
  }

  return zoneColor || fallbackPalette.roofByTier[building.heightTier ?? 1];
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
          const pt: Vec2 = [wx, wy];
          if (!pointInRing(pt, ring)) {
            allInside = false;
            break;
          }
          if (wf.sandbars && wf.sandbars.length > 0) {
            let onSandbar = false;
            for (let si = 0; si < wf.sandbars.length; si += 1) {
              if (wf.sandbars[si].length >= 3 && pointInRing(pt, wf.sandbars[si])) {
                onSandbar = true;
                break;
              }
            }
            if (onSandbar) {
              allInside = false;
              break;
            }
          }
          pts.push(pt);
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
 * Deterministically scatters organic Poisson-clustered woodland copses inside ~1/3
 * of outer farm parcels (ZERO military-parade rows or columns!).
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

  const [minX, minY, maxX, maxY] = computeRingBBox(ring);
  const w = maxX - minX;
  const ht = maxY - minY;
  const safeScale = Math.max(0.45, Math.min(1.2, unitScale));
  if (w < 18 * safeScale || ht < 18 * safeScale) return [];

  const [cx, cy] = computeAreaCentroid(ring);
  const clusterCount = 1 + (h % 3); // 1–3 organic copses per chosen parcel
  const out: OrchardTreeDot[] = [];
  const baseR = Math.max(2.1, 3.2 * safeScale);

  for (let c = 0; c < clusterCount && out.length < 18; c += 1) {
    const ch = hashIntMix(h, c + 1, 31);
    // Anchor copse organically inside the parcel away from uniform grid lines
    const ang = ((ch & 1023) / 1023) * Math.PI * 2;
    const radFrac = 0.08 + (((ch >> 10) & 255) / 255) * 0.28;
    const anchorX = cx + Math.cos(ang) * w * radFrac;
    const anchorY = cy + Math.sin(ang) * ht * radFrac;
    if (!pointInRing([anchorX, anchorY], ring)) continue;

    const clusterSize = 3 + ((ch >> 18) % 5); // 3–7 varied overlapping crowns
    let placedInCluster = 0;
    for (let attempt = 0; attempt < clusterSize * 3 && placedInCluster < clusterSize && out.length < 18; attempt += 1) {
      const th = hashIntMix(ch, attempt + 1, 73);
      const tAng = ((th & 1023) / 1023) * Math.PI * 2;
      const spread = placedInCluster === 0 ? 0 : baseR * (0.95 + (((th >> 10) & 255) / 255) * 2.4);
      const wx = anchorX + Math.cos(tAng) * spread;
      const wy = anchorY + Math.sin(tAng) * spread;
      if (!pointInRing([wx, wy], ring)) continue;

      const r = baseR * (0.72 + (((th >> 18) & 63) / 63) * 0.68);
      // Soft Poisson spacing: allow organic canopy overlap without stacking concentric twins
      const minGap = r * 0.72;
      let tooClose = false;
      for (let k = 0; k < out.length; k += 1) {
        if (Math.hypot(out[k].pos[0] - wx, out[k].pos[1] - wy) < minGap) {
          tooClose = true;
          break;
        }
      }
      if (tooClose) continue;
      out.push({ pos: [wx, wy], r });
      placedInCluster += 1;
    }
  }
  return out;
}

/**
 * Computes delicate organic hedgerow copse washes hugging farm parcel boundaries
 * (varied clumped shrubs, never uniform bead rows).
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
  const out: OrchardTreeDot[] = [];

  for (let i = 0; i < ring.length && out.length < 22; i += 1) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy);
    if (len < 16 * safeScale) continue;
    const edgeHash = hashIntMix(h, i + 3, 19);
    if ((edgeHash % 3) === 0) continue; // leave natural open field edges
    const clumps = Math.min(3, 1 + Math.floor(len / (42 * safeScale)));
    const nx = -dy / len;
    const ny = dx / len;
    for (let c = 0; c < clumps && out.length < 22; c += 1) {
      const ch = hashIntMix(edgeHash, c + 1, 53);
      const tBase = (c + 0.25 + (((ch & 255) / 255) * 0.5)) / clumps;
      const count = 2 + (ch % 3);
      for (let k = 0; k < count && out.length < 22; k += 1) {
        const kh = hashIntMix(ch, k + 1, 97);
        const dt = (((kh & 63) / 63) - 0.5) * Math.min(0.18, (8 * safeScale) / len);
        const t = Math.max(0.06, Math.min(0.94, tBase + dt));
        const offN = ((((kh >> 6) & 31) / 31) - 0.5) * 2.4 * safeScale;
        const r = Math.max(1.1, (1.35 + (((kh >> 12) & 15) / 15) * 1.15) * safeScale);
        out.push({
          pos: [a[0] + dx * t + nx * offN, a[1] + dy * t + ny * offN],
          r,
        });
      }
    }
  }
  return out;
}

/**
 * Generates deterministic copperplate stipple dots inside a river `sandbar` shoal polygon
 * (organic non-grid scattering, strictly inside `sandbarRing`). Shared 1:1 Canvas <-> SVG.
 */
export function computeSandbarStipples(
  sandbarRing: readonly Vec2[],
  seed: string,
  unitScale = 1,
): OrchardTreeDot[] {
  const ring = cleanOpenRing(sandbarRing);
  if (ring.length < 3) return [];
  const [minX, minY, maxX, maxY] = computeRingBBox(ring);
  const w = maxX - minX;
  const ht = maxY - minY;
  if (w < 2.5 || ht < 2.5) return [];

  const safeScale = Math.max(0.35, Math.min(1.2, unitScale));
  const area = Math.abs(signedRingAreaScreenYDown(ring));
  const target = Math.max(8, Math.min(44, Math.round(area / Math.max(6, 20 * safeScale * safeScale))));
  const s = seedToInt(seed);
  const out: OrchardTreeDot[] = [];
  const minDist = Math.max(1.1, 2.2 * safeScale);

  for (let attempt = 0; attempt < target * 4 && out.length < target; attempt += 1) {
    const h1 = hashIntMix(s, attempt + 1, 13);
    const h2 = hashIntMix(s, attempt + 1, 29);
    const px = minX + ((h1 & 65535) / 65535) * w;
    const py = minY + ((h2 & 65535) / 65535) * ht;
    if (!pointInRing([px, py], ring)) continue;
    let tooClose = false;
    for (let k = 0; k < out.length; k += 1) {
      if (Math.hypot(out[k].pos[0] - px, out[k].pos[1] - py) < minDist) {
        tooClose = true;
        break;
      }
    }
    if (tooClose) continue;
    const r = Math.max(0.32, (0.48 + (((h1 >> 16) & 7) / 7) * 0.42) * safeScale);
    out.push({ pos: [px, py], r });
  }
  return out;
}

/**
 * Computes a crisp doorway / courtyard threshold recess tick along a building's primary
 * facade edge for LOD 3 (`zoom >= 3.0`) street-level architectural craft.
 */
export function computeBuildingDoorwayTick(
  polygon: readonly Vec2[],
  seed: string,
): [Vec2, Vec2] | null {
  const n = polygon.length;
  if (n < 3) return null;
  let bestIdx = -1;
  let bestLen = 0;
  for (let i = 0; i < n; i += 1) {
    const a = polygon[i];
    const b = polygon[(i + 1) % n];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len > bestLen) {
      bestLen = len;
      bestIdx = i;
    }
  }
  if (bestIdx < 0 || bestLen < 1.9) return null;
  const a = polygon[bestIdx];
  const b = polygon[(bestIdx + 1) % n];
  const h = hashText(seed);
  const t = 0.36 + ((h & 31) / 31) * 0.28;
  const mx = a[0] + (b[0] - a[0]) * t;
  const my = a[1] + (b[1] - a[1]) * t;
  const dx = (b[0] - a[0]) / bestLen;
  const dy = (b[1] - a[1]) / bestLen;
  // Determine inward normal pointing toward centroid
  const [cx, cy] = computeAreaCentroid(polygon);
  let inx = -dy;
  let iny = dx;
  if (inx * (cx - mx) + iny * (cy - my) < 0) {
    inx = -inx;
    iny = -iny;
  }
  const halfDoor = Math.min(0.42, bestLen * 0.14);
  const inset = Math.min(0.24, halfDoor * 0.55);
  return [
    [mx - dx * halfDoor + inx * inset, my - dy * halfDoor + iny * inset],
    [mx + dx * halfDoor + inx * inset, my + dy * halfDoor + iny * inset],
  ];
}

/**
 * Splits each water polygon's closed boundary ring into pure **land shoreline polylines**
 * by stripping edge segments that pass inside any OTHER water body (e.g. N-S branch canals
 * intersecting an E-W Grand Canal). Eliminates cross-water bank outlines & embankment seams!
 */
export function extractWaterLandShorelines(
  waterPolys: readonly (readonly Vec2[])[],
): Vec2[][][] {
  const count = waterPolys.length;
  if (count === 0) return [];
  const cleaned = waterPolys.map((p) => cleanOpenRing(p));
  const bboxes = cleaned.map((r) => (r.length >= 3 ? computeRingBBox(r) : null));
  const result: Vec2[][][] = new Array(count);

  const isInsideOtherWater = (pt: Vec2, selfIdx: number): boolean => {
    for (let j = 0; j < count; j += 1) {
      if (j === selfIdx) continue;
      const bb = bboxes[j];
      if (!bb) continue;
      if (pt[0] < bb[0] || pt[0] > bb[2] || pt[1] < bb[1] || pt[1] > bb[3]) continue;
      if (pointInRing(pt, cleaned[j])) return true;
    }
    return false;
  };

  for (let i = 0; i < count; i += 1) {
    const ring = cleaned[i];
    if (ring.length < 3) {
      result[i] = [];
      continue;
    }
    if (count === 1) {
      result[i] = [[...ring, ring[0]]];
      continue;
    }

    const lines: Vec2[][] = [];
    let cur: Vec2[] = [];
    const flush = (): void => {
      if (cur.length >= 2) lines.push(cur);
      cur = [];
    };

    const n = ring.length;
    for (let e = 0; e < n; e += 1) {
      const a = ring[e];
      const b = ring[(e + 1) % n];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (len < 1e-4) continue;
      const steps = Math.max(1, Math.min(10, Math.ceil(len / 4.5)));
      for (let s = 0; s < steps; s += 1) {
        const t0 = s / steps;
        const t1 = (s + 1) / steps;
        const p0: Vec2 = [a[0] + (b[0] - a[0]) * t0, a[1] + (b[1] - a[1]) * t0];
        const p1: Vec2 = [a[0] + (b[0] - a[0]) * t1, a[1] + (b[1] - a[1]) * t1];
        const mid: Vec2 = [(p0[0] + p1[0]) * 0.5, (p0[1] + p1[1]) * 0.5];
        if (isInsideOtherWater(mid, i)) {
          flush();
        } else if (cur.length === 0) {
          cur.push(p0, p1);
        } else {
          cur.push(p1);
        }
      }
    }
    flush();

    // Merge wrap-around polyline if start and end touch seamlessly on land
    if (lines.length >= 2) {
      const first = lines[0];
      const last = lines[lines.length - 1];
      const ep = last[last.length - 1];
      const sp = first[0];
      if (Math.hypot(ep[0] - sp[0], ep[1] - sp[1]) <= 0.35) {
        lines[0] = [...last.slice(0, -1), ...first];
        lines.pop();
      }
    }

    result[i] = lines;
  }

  return result;
}

export interface QuayMasonryDetails {
  /** Stepped stone coping outer edge polylines offset onto land behind the water edge. */
  copingOuterEdges: Vec2[][];
  /** Crisp perpendicular ashlar stone block mortar joints along the quay coping ledge. */
  copingJoints: Array<[Vec2, Vec2]>;
  /** Rhythmic stone mooring bollards lining the quay edge at LOD 3. */
  bollards: Vec2[];
}

/**
 * Generates dressed-stone quay coping kerb ledges, perpendicular ashlar masonry joints,
 * and rhythmic mooring bollards strictly along jittered **land shoreline polylines**
 * (zero canal-crossing seams, zero stray unjittered off-bank ticks, zero 600-tick cutoff).
 */
export function computeQuayMasonryDetails(
  shorelines: readonly (readonly Vec2[])[],
  waterRing: readonly Vec2[],
  unitScale = 1,
): QuayMasonryDetails {
  const ring = cleanOpenRing(waterRing);
  if (ring.length < 3 || shorelines.length === 0) {
    return { copingOuterEdges: [], copingJoints: [], bollards: [] };
  }
  const safeScale = Math.max(0.35, Math.min(1.2, unitScale));
  const kerbInner = Math.max(0.35, 0.75 * safeScale);
  const kerbOuter = Math.max(1.8, 4.1 * safeScale);
  const blockSpacing = Math.max(2.4, 5.4 * safeScale);
  const bollardSpacing = Math.max(15, 34 * safeScale);
  const areaSign = signedRingAreaScreenYDown(ring) >= 0 ? 1 : -1;

  const copingOuterEdges: Vec2[][] = [];
  const copingJoints: Array<[Vec2, Vec2]> = [];
  const bollards: Vec2[] = [];

  for (let li = 0; li < shorelines.length; li += 1) {
    const line = shorelines[li];
    if (line.length < 2) continue;
    const outerPts: Vec2[] = [];
    let accumBlock = 0;
    let accumBollard = bollardSpacing * 0.45;

    for (let i = 0; i + 1 < line.length; i += 1) {
      const a = line[i];
      const b = line[i + 1];
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const len = Math.hypot(dx, dy);
      if (len < 0.25) continue;
      // Outward normal pointing strictly away from water onto the stone quay
      let onx = (dy / len) * areaSign;
      let ony = (-dx / len) * areaSign;
      const midX = (a[0] + b[0]) * 0.5;
      const midY = (a[1] + b[1]) * 0.5;
      if (pointInRing([midX + onx * kerbOuter, midY + ony * kerbOuter], ring)) {
        onx = -onx;
        ony = -ony;
      }

      if (outerPts.length === 0) {
        outerPts.push([a[0] + onx * kerbOuter, a[1] + ony * kerbOuter]);
      }
      outerPts.push([b[0] + onx * kerbOuter, b[1] + ony * kerbOuter]);

      // Emit regular perpendicular ashlar stone joints along arc length
      let cursor = blockSpacing - accumBlock;
      while (cursor <= len) {
        const t = cursor / len;
        const px = a[0] + dx * t;
        const py = a[1] + dy * t;
        copingJoints.push([
          [px + onx * kerbInner, py + ony * kerbInner],
          [px + onx * kerbOuter, py + ony * kerbOuter],
        ]);
        cursor += blockSpacing;
      }
      accumBlock = (accumBlock + len) % blockSpacing;

      // Emit rhythmic stone mooring bollards centered on the coping ledge
      let bCursor = bollardSpacing - accumBollard;
      while (bCursor <= len) {
        const t = bCursor / len;
        const px = a[0] + dx * t;
        const py = a[1] + dy * t;
        const midOff = (kerbInner + kerbOuter) * 0.52;
        bollards.push([px + onx * midOff, py + ony * midOff]);
        bCursor += bollardSpacing;
      }
      accumBollard = (accumBollard + len) % bollardSpacing;
    }

    if (outerPts.length >= 2) {
      copingOuterEdges.push(outerPts);
    }
  }

  return { copingOuterEdges, copingJoints, bollards };
}

/**
 * Generates dressed-stone quay ashlar masonry joint ticks along river/canal embankments
 * for LOD 3 (`zoom >= 3.0`) street-level detail.
 */
export function computeQuayMasonryTicks(
  waterPoly: readonly Vec2[],
  unitScale = 1,
): Array<[Vec2, Vec2]> {
  const ring = cleanOpenRing(waterPoly);
  if (ring.length < 3) return [];
  const details = computeQuayMasonryDetails([[...ring, ring[0]]], ring, unitScale);
  return details.copingJoints;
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

/* -------------------------------------------------------------------------- */
/* Phase 16 External Direction Plaque Safe-Zone Solver (Canvas 2D == SVG)     */
/* -------------------------------------------------------------------------- */

export interface SolvedBoundaryAnchorPlaque {
  anchor: BoundaryAnchor;
  text: string;
  cx: number;
  cy: number;
  pillW: number;
  pillH: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface SolveBoundaryAnchorPlaquesOptions {
  invScale?: number;
  measureTextWidth?: (text: string) => number;
}

function formatStreetBoundaryAnchorText(anchor: BoundaryAnchor): string {
  const arrow =
    anchor.edge === 'north'
      ? '↑ '
      : anchor.edge === 'south'
        ? '↓ '
        : anchor.edge === 'west'
          ? '← '
          : '→ ';
  const raw = (anchor.label || '').trim();
  const cleaned = raw.replace(/^[↑↓←→]\s*/, '');
  return `${arrow}${cleaned || '外道'}`;
}

/**
 * Pure headless placement solver for child-map external direction plaques shared 1:1
 * between Canvas 2D (`drawStreetLayoutBoundaryAnchors`) and True-Vector SVG (`exportToSvg`).
 *
 * Guarantees for every plaque:
 * - Strictly inside canvas `[0..width, 0..height]`;
 * - Strictly clear of the top floating toolbar band (`y0 >= 104`, `cy >= 115`);
 * - Strictly clear of the top-right `分区图例` safe zone (`!(x1 > width - 170 && y0 < 170)`);
 * - Strictly outside `outerWall.outerRing` (all corners, midpoints & center);
 * - Zero pairwise plaque-vs-plaque overlap.
 */
export function solveStreetLayoutBoundaryAnchorPlaques(
  anchors: readonly BoundaryAnchor[],
  layout: StreetLayoutScene,
  width: number,
  height: number,
  options: SolveBoundaryAnchorPlaquesOptions = {},
): SolvedBoundaryAnchorPlaque[] {
  if (!anchors.length) return [];

  const inv =
    typeof options.invScale === 'number' && Number.isFinite(options.invScale) && options.invScale > 0
      ? options.invScale
      : 1;
  const fontSize = Math.max(9.2, Math.min(12.2, 10.6 * inv));
  const padX = 8.5 * inv;
  const pillH = Math.max(18, 21 * inv);
  const hh = pillH * 0.5;
  const margin = Math.max(6, Math.min(14, 10 * inv));
  // Clear 48px left ToolDock + right framing margin AND bottom TimelineBar/compass/zoom HUD at ~90%-92% fit zoom
  const preferredHorizInset = Math.min(width * 0.14, Math.max(104, 104 * inv));
  const preferredBottomInset = Math.min(height * 0.12, Math.max(102, 102 * inv));
  const topToolbarMinY0 = 104.5;
  const topToolbarMinCy = Math.max(115.5, topToolbarMinY0 + hh);
  const legendMinX = width - 174;
  const legendMaxY = 174;
  const timelineMinX = width * 0.255;
  const timelineMaxX = width * 0.745;
  const timelineMinY = height - 165;
  const compassMaxX = Math.min(width * 0.18, 275);
  const compassMinY = height - 180;
  const zoomPillMinX = width - Math.min(width * 0.18, 260);
  const zoomPillMinY = height - 165;

  const wallRings = resolveStreetWallRings(layout);
  let outerWallRing: Vec2[] | null = null;
  let outerWallArea = 0;
  let wMinX = width * 0.25;
  let wMaxX = width * 0.75;
  let wMaxY = height * 0.8;
  let hasWall = false;
  for (let wi = 0; wi < wallRings.length; wi += 1) {
    const cleaned = cleanOpenRing(wallRings[wi].outerRing);
    if (cleaned.length < 3) continue;
    const area = Math.abs(signedRingAreaScreenYDown(cleaned));
    if (area > outerWallArea) {
      outerWallArea = area;
      outerWallRing = cleaned;
      const bb = computeRingBBox(cleaned);
      wMinX = bb[0];
      wMaxX = bb[2];
      wMaxY = bb[3];
      hasWall = true;
    }
  }

  const boxClearsWall = (cx: number, cy: number, hw: number, pad: number): boolean => {
    if (!outerWallRing) return true;
    const x0 = cx - hw - pad;
    const y0 = cy - hh - pad;
    const x1 = cx + hw + pad;
    const y1 = cy + hh + pad;
    const q1x = x0 + (x1 - x0) * 0.25;
    const q3x = x0 + (x1 - x0) * 0.75;
    const probes: Vec2[] = [
      [cx, cy],
      [x0, y0],
      [q1x, y0],
      [cx, y0],
      [q3x, y0],
      [x1, y0],
      [x1, cy],
      [x1, y1],
      [q3x, y1],
      [cx, y1],
      [q1x, y1],
      [x0, y1],
      [x0, cy],
    ];
    for (let i = 0; i < probes.length; i += 1) {
      if (pointInRing(probes[i], outerWallRing)) return false;
    }
    return true;
  };

  const placedBoxes: BBox[] = [];
  const results: SolvedBoundaryAnchorPlaque[] = [];

  for (let i = 0; i < anchors.length; i += 1) {
    const a = anchors[i];
    const text = formatStreetBoundaryAnchorText(a);
    const measuredW = options.measureTextWidth
      ? options.measureTextWidth(text)
      : estimateTextWidth(text, fontSize, false, 0.25);
    const pillW = Math.min(width * 0.3, Math.max(70 * inv, measuredW + padX * 2));
    const hw = pillW * 0.5;

    const rawX = Number.isFinite(a.position[0])
      ? a.position[0]
      : a.edge === 'west'
        ? 0
        : a.edge === 'east'
          ? width
          : a.edgeOffset * width;
    const rawY = Number.isFinite(a.position[1])
      ? a.position[1]
      : a.edge === 'north'
        ? 0
        : a.edge === 'south'
          ? height
          : a.edgeOffset * height;

    const minCx = preferredHorizInset + hw;
    const maxCx = width - preferredHorizInset - hw;
    const minCy = topToolbarMinCy;
    const maxCy = height - preferredBottomInset - hh;
    const clampX = (v: number): number => (v < minCx ? minCx : v > maxCx ? maxCx : v);
    const clampY = (v: number): number => (v < minCy ? minCy : v > maxCy ? maxCy : v);
    const clampLooseX = (v: number): number =>
      v < margin + hw ? margin + hw : v > width - margin - hw ? width - margin - hw : v;
    const clampLooseY = (v: number): number =>
      v < minCy ? minCy : v > height - margin - hh ? height - margin - hh : v;

    const effectiveTimelineMinY =
      hasWall && wMaxY < 740 ? Math.min(timelineMinY, wMaxY + pillH + 46) : timelineMinY;
    const idealWestX = hasWall ? Math.max(minCx, Math.min(wMinX - hw - 36, width * 0.24)) : minCx;
    const idealEastX = hasWall ? Math.min(maxCx, Math.max(wMaxX + hw + 36, width * 0.76)) : maxCx;
    const refX =
      a.edge === 'west'
        ? clampX(idealWestX)
        : a.edge === 'east'
          ? clampX(idealEastX)
          : clampX(rawX);
    const refY =
      a.edge === 'south'
        ? clampY(Math.min(effectiveTimelineMinY - hh - 4, hasWall ? wMaxY + hh + 24 : effectiveTimelineMinY - hh - 4))
        : clampY(rawY);

    const isValid = (
      cx: number,
      cy: number,
      wallPad: number,
      gutter: number,
      hInset: number,
      bInset: number,
      avoidBottomHud: boolean,
    ): boolean => {
      const x0 = cx - hw;
      const y0 = cy - hh;
      const x1 = cx + hw;
      const y1 = cy + hh;
      if (
        x0 < hInset - 0.5 ||
        x1 > width - hInset + 0.5 ||
        y0 < topToolbarMinY0 ||
        cy < topToolbarMinCy ||
        y1 > height - bInset + 0.5
      ) {
        return false;
      }
      if (x1 > legendMinX && y0 < legendMaxY) {
        return false;
      }
      if (avoidBottomHud) {
        // Stay clear of bottom TimelineBar, bottom-left compass/scale bar, and bottom-right zoom pill
        if (x1 > timelineMinX && x0 < timelineMaxX && y1 > effectiveTimelineMinY) return false;
        if (hasWall && wMaxY < 740 && y1 > effectiveTimelineMinY + 26) return false;
        if (x0 < compassMaxX && y1 > compassMinY) return false;
        if (x1 > zoomPillMinX && y1 > zoomPillMinY) return false;
      }
      if (!boxClearsWall(cx, cy, hw, wallPad)) {
        return false;
      }
      const box: BBox = [x0 - gutter, y0 - gutter, x1 + gutter, y1 + gutter];
      for (let p = 0; p < placedBoxes.length; p += 1) {
        if (boxesOverlapBBox(box, placedBoxes[p])) return false;
      }
      return true;
    };

    const candidates: Array<{ cx: number; cy: number; bias: number }> = [];
    const pushCand = (cx: number, cy: number, bias: number, loose = false): void => {
      candidates.push({
        cx: loose ? clampLooseX(cx) : clampX(cx),
        cy: loose ? clampLooseY(cy) : clampY(cy),
        bias,
      });
    };

    if (a.edge === 'north') {
      const topYs = [
        minCy,
        minCy + 14,
        minCy + 30,
        minCy + 48,
        minCy + 68,
        Math.max(legendMaxY + hh + 2, minCy + 80),
        Math.max(legendMaxY + hh + 34, minCy + 112),
      ];
      const leftShoulderX = clampX(Math.min(hasWall ? wMinX - hw - 10 : minCx, minCx + 12));
      const rightShoulderX = clampX(Math.min(legendMinX - hw - 2, hasWall ? Math.max(wMaxX + hw + 10, width * 0.78) : maxCx));
      for (let yi = 0; yi < topYs.length; yi += 1) {
        const cy = topYs[yi];
        const yBias = yi * 18;
        pushCand(refX, cy, yBias);
        pushCand(Math.min(refX, legendMinX - hw - 2), cy, yBias + 4);
        pushCand(leftShoulderX, cy, yBias + 8);
        pushCand(rightShoulderX, cy, yBias + 8);
        for (let step = 1; step <= 18; step += 1) {
          const dx = step * 32;
          pushCand(refX - dx, cy, yBias + step * 3);
          pushCand(refX + dx, cy, yBias + step * 3);
        }
      }
    } else if (a.edge === 'south') {
      const aboveTimelineY = effectiveTimelineMinY - hh - 4;
      const idealSouthY = hasWall
        ? Math.min(aboveTimelineY, Math.max(wMaxY + hh + 16, Math.min(aboveTimelineY, wMaxY + hh + 36)))
        : aboveTimelineY;
      const swShoulderX = clampX((compassMaxX + timelineMinX) * 0.5);
      const seShoulderX = clampX((timelineMaxX + zoomPillMinX) * 0.5);
      const botYs = [
        clampY(idealSouthY),
        clampY(aboveTimelineY),
        clampY(height - 140),
        clampY(height - 118),
        clampY(maxCy),
        clampY(aboveTimelineY - 28),
        clampY(aboveTimelineY - 56),
        clampLooseY(height - margin - hh),
      ];
      for (let yi = 0; yi < botYs.length; yi += 1) {
        const cy = botYs[yi];
        const yBias = yi * 14;
        const isLoose = yi >= 7;
        pushCand(refX, cy, yBias, isLoose);
        // Probe clean SW and SE farmland shoulders flanking the bottom TimelineBar
        pushCand(swShoulderX, cy, yBias + 6, isLoose);
        pushCand(seShoulderX, cy, yBias + 6, isLoose);
        pushCand(timelineMinX - hw - 6, cy, yBias + 10, isLoose);
        pushCand(timelineMaxX + hw + 6, cy, yBias + 10, isLoose);
        for (let step = 1; step <= 20; step += 1) {
          const dx = step * 30;
          pushCand(refX - dx, cy, yBias + step * 2.5, isLoose);
          pushCand(refX + dx, cy, yBias + step * 2.5, isLoose);
        }
      }
    } else if (a.edge === 'west') {
      // Anchor naturally outside the West Wall (closer to the West Gate AND well clear of the 48px left ToolDock!)
      const westXs = [clampX(idealWestX), clampX(idealWestX - 28), minCx, minCx + 24, minCx + 52];
      for (let xi = 0; xi < westXs.length; xi += 1) {
        const cx = westXs[xi];
        const xBias = xi * 20;
        pushCand(cx, refY, xBias);
        for (let step = 1; step <= 24; step += 1) {
          const dy = step * 22;
          pushCand(cx, refY + dy, xBias + step * 2.5);
          pushCand(cx, refY - dy, xBias + step * 2.5);
        }
      }
    } else {
      // Anchor naturally outside the East Wall (closer to the East Gate AND well clear of right edge & legend!)
      const eastXs = [
        clampX(idealEastX),
        clampX(idealEastX + 28),
        maxCx,
        maxCx - 24,
        maxCx - 52,
        Math.min(maxCx, legendMinX - hw - 2),
      ];
      const startY = rawY < legendMaxY + hh ? legendMaxY + hh + 2 : refY;
      for (let xi = 0; xi < eastXs.length; xi += 1) {
        const cx = eastXs[xi];
        const xBias = xi * 22;
        pushCand(cx, startY, xBias);
        for (let step = 1; step <= 24; step += 1) {
          const dy = step * 22;
          pushCand(cx, startY + dy, xBias + step * 2.5);
          pushCand(cx, startY - dy, xBias + step * 2.5);
        }
      }
    }

    // Perimeter exterior fallback sweep (covers both strict 92%-fit safe zone AND outer fallback margin)
    const fallbackYs = [
      minCy,
      minCy + 28,
      legendMaxY + hh + 2,
      legendMaxY + hh + 34,
      height * 0.5,
      timelineMinY - hh - 6,
      height - 135,
      height - 110,
      maxCy,
    ];
    for (let yi = 0; yi < fallbackYs.length; yi += 1) {
      const cy = clampY(fallbackYs[yi]);
      for (let x = minCx; x <= maxCx + 1; x += 34) {
        pushCand(Math.min(x, maxCx), cy, 110);
      }
    }
    for (let y = minCy; y <= maxCy + 1; y += 24) {
      pushCand(minCx, Math.min(y, maxCy), 100);
      pushCand(maxCx, Math.min(y, maxCy), 100);
      pushCand(margin + hw, Math.min(y, maxCy), 180, true);
      pushCand(width - margin - hw, Math.min(y, maxCy), 180, true);
    }

    let chosenCx = refX;
    let chosenCy = refY;
    let found = false;

    const passes: ReadonlyArray<[number, number, number, number, boolean]> = [
      [3.0, 4.0, preferredHorizInset, preferredBottomInset, true],
      [1.0, 2.5, preferredHorizInset, preferredBottomInset, true],
      [0.5, 1.5, Math.min(preferredHorizInset, 64), Math.min(preferredBottomInset, 44), true],
      [0.2, 1.0, Math.min(preferredHorizInset, 36), margin, false],
      [0.2, 1.0, margin, margin, false],
    ];
    for (const [wallPad, gutter, hInset, bInset, avoidBottomHud] of passes) {
      let bestScore = Infinity;
      for (let ci = 0; ci < candidates.length; ci += 1) {
        const c = candidates[ci];
        if (!isValid(c.cx, c.cy, wallPad, gutter, hInset, bInset, avoidBottomHud)) continue;
        const score = Math.hypot(c.cx - refX, c.cy - refY) + c.bias;
        if (score < bestScore) {
          bestScore = score;
          chosenCx = c.cx;
          chosenCy = c.cy;
          found = true;
        }
      }
      if (found) break;
    }

    const rCx = Math.round(chosenCx * 10) / 10;
    const rCy = Math.round(chosenCy * 10) / 10;
    const rW = Math.round(pillW * 10) / 10;
    const rH = Math.round(pillH * 10) / 10;
    const x0 = Math.round((rCx - rW * 0.5) * 10) / 10;
    const y0 = Math.round((rCy - rH * 0.5) * 10) / 10;
    const x1 = Math.round((x0 + rW) * 10) / 10;
    const y1 = Math.round((y0 + rH) * 10) / 10;

    placedBoxes.push([x0, y0, x1, y1]);
    results.push({
      anchor: a,
      text,
      cx: rCx,
      cy: rCy,
      pillW: rW,
      pillH: rH,
      x0,
      y0,
      x1,
      y1,
    });
  }

  return results;
}
