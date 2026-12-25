/**
 * World Map Studio — City Street Layout — Nonzero Ring Primitives, Wall Ring Resolvers & Deterministic Jitter
 *
 * Pure TypeScript, zero React dependencies.
 */

import type {
  BBox,
  CityLandmarkRingHint,
  StreetLayoutScene,
  StreetWallRing,
  Vec2,
} from '../../../schema';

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

export function hashText(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/* -------------------------------------------------------------------------- */
/* Phase 12 Copperplate Hand-Drawn Ink Jitter, Water Ripples & Orchards       */
/* -------------------------------------------------------------------------- */

export function hashIntMix(a: number, b: number, c: number): number {
  let h = (a ^ Math.imul(b + 0x9e3779b9, 0x85ebca6b) ^ Math.imul(c + 0x27d4eb2d, 0xc2b2ae35)) >>> 0;
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d) >>> 0;
  h ^= h >>> 12;
  h = Math.imul(h, 0x297a2d39) >>> 0;
  h ^= h >>> 15;
  return h >>> 0;
}

export function seedToInt(seed: number | string): number {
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
