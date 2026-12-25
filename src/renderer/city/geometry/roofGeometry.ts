/**
 * World Map Studio — City Street Layout — 2.5D Pitched Roof Facets, Tile Hatching & Zone Roof Color Swatches
 *
 * Pure TypeScript, zero React dependencies.
 */

import type {
  CityUrbanZoneArchetype,
  StreetBuildingFootprint,
  ThemeTokens,
  Vec2,
} from '../../../schema';
import {
  blendHexColors,
  computeHexRelativeLuminance,
  parseCssHexRgb,
  rgbToHex,
} from './lod';
import {
  cleanOpenRing,
  computeAreaCentroid,
  hashText,
  longestEdgeAngle,
  pointInRing,
  rayDistanceToRingBoundary,
  signedRingAreaScreenYDown,
} from './ringMath';

export interface PitchedRoofShadingColors {
  base: string;
  lit: string;
  shaded: string;
  crest: string;
}

const roofColorCache = new Map<string, PitchedRoofShadingColors>();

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
    // Wide / detached quads (`aspect >= 0.95`) render 4-slope hipped roofs; narrow-frontage
    // abutting street-parallel rowhouses (`aspect < 0.95`) render authentic party-wall gables!
    const isHippedQuad = n === 4 && ridgeLen >= 1.9 && spanW >= 1.35 && aspect >= 0.95 && aspect <= 3.6;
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
/* 6-Zone Earth-Tone Copperplate Roof Palette Modulation                      */
/* -------------------------------------------------------------------------- */

/**
 * Distinct muted earth-tone copperplate roof palettes for the 6 urban zone archetypes
 * (`parchment-fantasy`). Designed so neighborhood morphology reads cleanly at LOD 1
 * macro overview without heavy borders or neon saturation.
 */
export const PARCHMENT_ZONE_ROOF_SWATCHES: Record<CityUrbanZoneArchetype, readonly string[]> = {
  slum_tenement: ['#9a8774', '#8b7a68', '#938170', '#867564', '#9e8b78', '#908275', '#a3917e', '#887b6d'],
  noble_wealthy: ['#a5a7a4', '#b8afa0', '#aeb1ad', '#bfb6a6', '#a0a4a1', '#9da5a8', '#c3baa9', '#a9ada8'],
  commercial_bustling: ['#b57f61', '#c48e6c', '#ac7659', '#bd8665', '#c89472', '#b98867', '#cc9b77', '#a8785e'],
  royal_civic: ['#c2a57c', '#b58d67', '#cab088', '#ba9670', '#c6aa82', '#ae9579', '#ccb58e', '#b99c78'],
  workshop_harbor: ['#8f7561', '#856c59', '#967c67', '#7f6857', '#927864', '#8b7c70', '#9b836d', '#867465'],
  residential_middle: ['#b38c6e', '#a67e61', '#ba9374', '#ac8467', '#b68f71', '#c09a7a', '#9e7f68', '#c49d7b'],
};

const MODERN_ZONE_ROOF_SWATCHES: Record<CityUrbanZoneArchetype, readonly string[]> = {
  slum_tenement: ['#a59889', '#988b7d', '#9f9283', '#928578', '#aba091', '#9c9186'],
  noble_wealthy: ['#b4bbb8', '#c4bdb0', '#bcc2be', '#c9c2b6', '#adb6ba', '#c0c5c1'],
  commercial_bustling: ['#c48c6d', '#d09b79', '#bc8465', '#cb9474', '#c99674', '#b9866a'],
  royal_civic: ['#ceb48d', '#c39e7a', '#d4bc96', '#c7a682', '#bfa88a', '#d1b993'],
  workshop_harbor: ['#998879', '#8f847a', '#a19081', '#8c867f', '#95897f', '#a69687'],
  residential_middle: ['#c19b7e', '#b58e71', '#c7a285', '#ba9477', '#cca789', '#ae8c74'],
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
