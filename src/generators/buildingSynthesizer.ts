/**
 * World Map Studio — Standalone Fine Urban Building Synthesizer
 * (src/generators/buildingSynthesizer.ts)
 *
 * Runtime-friendly, zero-DOM, zero-React, zero-Zod module extracted from
 * organicCityEngine.ts so world-map-runtime.mjs never bundles the full
 * 21k-LOC procedural city & blueprint parser stack.
 */

import type { MapScaleKind } from '../schema/atlas';
import type {
  CityLandmarkRingHint,
  CityScaleTier,
  CityUrbanZoneArchetype,
  FineUrbanBuildingSynthesisResult,
  StreetBlockKind,
  StreetBlockZone,
  StreetBuildingFootprint,
  StreetLayoutScene,
  StreetWallRing,
} from '../schema/engine-contract';
import {
  DEFAULT_COORDINATE_HEIGHT,
  DEFAULT_COORDINATE_WIDTH,
  type SettlementKind,
  type Vec2,
} from '../schema/types';
import {
  clamp,
  dist,
  ensurePositiveWinding,
  polygonArea,
  polygonCentroid,
} from '../engine/geometry';
import type { Prng } from '../engine/prng';

/** Internal standalone Wave 7 aliases (structurally identical to `src/schema/engine-contract.ts`). */
type SynthRoofStyle =
  | 'gable'
  | 'hip'
  | 'mansard'
  | 'flat_stepped'
  | 'curved_slab'
  | 'courtyard_wing'
  | 'matouqiang'
  | 'pagoda_eave';

type SynthMorphology =
  | 'organic_medieval'
  | 'imperial_grid'
  | 'river_metropolis'
  | 'crescent_harbor'
  | 'canal_venice'
  | 'haussmann_baroque'
  | 'japanese_castletown'
  | 'soviet_mikrorayon'
  | 'modern_metropolis';

type SynthMorphologySubtype =
  | 'default'
  | 'manhattan_cliff'
  | 'riverbend_cbd'
  | 'cellular_squares'
  | 'amsterdam_ring'
  | 'jiangnan_watertown'
  | 'edo_spiral'
  | 'kyoto_basin';

type SynthBuildingOut = StreetBuildingFootprint & {
  roofStyle?: SynthRoofStyle;
  heightFloors?: number;
  crownPoly?: Vec2[];
  toneShift?: number;
};

type SynthBlockLike = StreetBlockZone & {
  voidSemantic?: string;
  intentionalMacroVoid?: boolean;
};

type SynthLayoutLike = StreetLayoutScene & {
  morphologySubtype?: SynthMorphologySubtype;
};

function round2Pt(x: number, y: number): Vec2 {
  return [Math.round(x * 100) / 100, Math.round(y * 100) / 100];
}

/**
 * Transforms a checked 4-corner quad `(q0 -> q1 front curb, q2 -> q3 rear wall)`
 * into an authentic L (6v), U (8v), T (8v), or stepped (6v) compound footprint
 * strictly INSIDE the parent quad so zero new road/wall/neighbor collisions can occur.
 */
function buildCompoundNotchedPoly(
  q0: Vec2,
  q1: Vec2,
  q2: Vec2,
  q3: Vec2,
  variant: 0 | 1 | 2 | 3,
  rng: Prng,
): Vec2[] {
  const lerp = (a: Vec2, b: Vec2, t: number): Vec2 => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
  const bilerp = (u: number, v: number): Vec2 => {
    const f = lerp(q0, q1, u);
    const r = lerp(q3, q2, u);
    return round2Pt(f[0] + (r[0] - f[0]) * v, f[1] + (r[1] - f[1]) * v);
  };
  const p0 = round2Pt(q0[0], q0[1]);
  const p1 = round2Pt(q1[0], q1[1]);
  if (variant === 0) {
    const uCut = rng.range(0.62, 0.78);
    const vCut = rng.range(0.85, 0.92);
    return [p0, p1, bilerp(1, vCut), bilerp(uCut, vCut), bilerp(uCut, 1), round2Pt(q3[0], q3[1]), p0];
  }
  if (variant === 1) {
    const uCut = rng.range(0.22, 0.38);
    const vCut = rng.range(0.85, 0.92);
    return [p0, p1, round2Pt(q2[0], q2[1]), bilerp(uCut, 1), bilerp(uCut, vCut), bilerp(0, vCut), p0];
  }
  if (variant === 2) {
    const u0 = rng.range(0.32, 0.40);
    const u1 = rng.range(0.60, 0.68);
    const vCut = rng.range(0.85, 0.92);
    return [
      p0,
      p1,
      round2Pt(q2[0], q2[1]),
      bilerp(u1, 1),
      bilerp(u1, vCut),
      bilerp(u0, vCut),
      bilerp(u0, 1),
      round2Pt(q3[0], q3[1]),
      p0,
    ];
  }
  const u0 = rng.range(0.18, 0.28);
  const u1 = rng.range(0.72, 0.82);
  const vCut = rng.range(0.85, 0.92);
  return [
    p0,
    p1,
    bilerp(1, vCut),
    bilerp(u1, vCut),
    bilerp(u1, 1),
    bilerp(u0, 1),
    bilerp(u0, vCut),
    bilerp(0, vCut),
    p0,
  ];
}

/** Computes a closed CCW inset crown polygon (mansard flat top, stepped tower crown, or rooftop core). */
function buildInsetCrownPoly(
  closedPoly: readonly Vec2[],
  insetRatio: number,
  offsetXFrac = 0,
  offsetYFrac = 0,
): Vec2[] | undefined {
  const n =
    closedPoly.length >= 2 &&
    closedPoly[0][0] === closedPoly[closedPoly.length - 1][0] &&
    closedPoly[0][1] === closedPoly[closedPoly.length - 1][1]
      ? closedPoly.length - 1
      : closedPoly.length;
  if (n < 3) return undefined;
  let cx = 0;
  let cy = 0;
  let minX = closedPoly[0][0];
  let maxX = minX;
  let minY = closedPoly[0][1];
  let maxY = minY;
  for (let i = 0; i < n; i += 1) {
    const px = closedPoly[i][0];
    const py = closedPoly[i][1];
    cx += px;
    cy += py;
    if (px < minX) minX = px;
    else if (px > maxX) maxX = px;
    if (py < minY) minY = py;
    else if (py > maxY) maxY = py;
  }
  cx /= n;
  cy /= n;
  const spanX = maxX - minX;
  const spanY = maxY - minY;
  if (spanX < 0.8 || spanY < 0.8) return undefined;
  const scale = clamp(1 - insetRatio, 0.2, 0.88);
  const ox = spanX * offsetXFrac;
  const oy = spanY * offsetYFrac;
  const out: Vec2[] = [];
  for (let i = 0; i < n; i += 1) {
    out.push(
      round2Pt(
        cx + ox + (closedPoly[i][0] - cx) * scale,
        cy + oy + (closedPoly[i][1] - cy) * scale,
      ),
    );
  }
  out.push(out[0]);
  return out;
}

/** Applies a chamfered `pan coupé` corner strictly inward on a closed building polygon. */
function applyCornerPanCoupe(closedPoly: readonly Vec2[], cornerIdx: number, chamferU: number): Vec2[] {
  const n =
    closedPoly.length >= 2 &&
    closedPoly[0][0] === closedPoly[closedPoly.length - 1][0] &&
    closedPoly[0][1] === closedPoly[closedPoly.length - 1][1]
      ? closedPoly.length - 1
      : closedPoly.length;
  if (n < 3 || chamferU <= 0.15) return closedPoly.slice();
  const ci = ((cornerIdx % n) + n) % n;
  const prev = closedPoly[(ci - 1 + n) % n];
  const cur = closedPoly[ci];
  const next = closedPoly[(ci + 1) % n];
  const l1 = Math.hypot(prev[0] - cur[0], prev[1] - cur[1]);
  const l2 = Math.hypot(next[0] - cur[0], next[1] - cur[1]);
  if (l1 < 0.8 || l2 < 0.8) return closedPoly.slice();
  const c1 = Math.min(chamferU, l1 * 0.30);
  const c2 = Math.min(chamferU, l2 * 0.30);
  const aPt = round2Pt(cur[0] + ((prev[0] - cur[0]) / l1) * c1, cur[1] + ((prev[1] - cur[1]) / l1) * c1);
  const bPt = round2Pt(cur[0] + ((next[0] - cur[0]) / l2) * c2, cur[1] + ((next[1] - cur[1]) / l2) * c2);
  const out: Vec2[] = [];
  for (let i = 0; i < n; i += 1) {
    if (i === ci) {
      out.push(aPt, bPt);
    } else {
      out.push([closedPoly[i][0], closedPoly[i][1]]);
    }
  }
  out.push(out[0]);
  return out;
}

/** Deterministic Wave 7 architectural metadata (`roofStyle`, `heightFloors`, `toneShift`, `crownPoly`). */
function enrichBuildingStyle(
  bld: SynthBuildingOut,
  morphology: SynthMorphology,
  zone: CityUrbanZoneArchetype,
  heightTier: 1 | 2 | 3,
  rng: Prng,
  subtype: SynthMorphologySubtype = 'default',
  overrideRoof?: SynthRoofStyle,
  overrideFloors?: number,
): SynthBuildingOut {
  const toneShift = Math.round(rng.range(-0.85, 0.85) * 100) / 100;
  let roofStyle: SynthRoofStyle = overrideRoof ?? 'gable';
  let heightFloors = overrideFloors ?? heightTier;
  let crownPoly: Vec2[] | undefined = bld.crownPoly;

  if (!overrideRoof || !overrideFloors) {
    switch (morphology) {
      case 'haussmann_baroque':
        roofStyle = overrideRoof ?? 'mansard';
        heightFloors = overrideFloors ?? (zone === 'slum_tenement' ? rng.nextInt(3, 4) : rng.nextInt(5, 6));
        crownPoly = crownPoly ?? buildInsetCrownPoly(bld.polygon, 0.36);
        break;
      case 'canal_venice':
        roofStyle =
          overrideRoof ??
          (subtype === 'jiangnan_watertown'
            ? rng.chance(0.68)
              ? 'matouqiang'
              : 'gable'
            : rng.chance(0.35)
              ? 'matouqiang'
              : 'gable');
        heightFloors = overrideFloors ?? (zone === 'noble_wealthy' ? rng.nextInt(3, 4) : rng.nextInt(2, 3));
        break;
      case 'imperial_grid':
        roofStyle =
          overrideRoof ??
          (zone === 'royal_civic' || heightTier >= 3 ? 'courtyard_wing' : rng.chance(0.58) ? 'courtyard_wing' : 'hip');
        heightFloors = overrideFloors ?? (zone === 'royal_civic' ? rng.nextInt(2, 3) : heightTier >= 2 ? 2 : 1);
        if (heightTier >= 2 || zone === 'royal_civic') {
          crownPoly = crownPoly ?? buildInsetCrownPoly(bld.polygon, 0.42);
        }
        break;
      case 'japanese_castletown':
        if (zone === 'noble_wealthy' || zone === 'royal_civic') {
          roofStyle = overrideRoof ?? 'pagoda_eave';
          heightFloors = overrideFloors ?? rng.nextInt(1, 2);
          crownPoly = crownPoly ?? buildInsetCrownPoly(bld.polygon, 0.44);
        } else {
          roofStyle = overrideRoof ?? 'hip';
          heightFloors = overrideFloors ?? rng.nextInt(1, 2);
        }
        break;
      case 'soviet_mikrorayon':
        roofStyle = overrideRoof ?? 'curved_slab';
        heightFloors = overrideFloors ?? rng.nextInt(5, 9);
        crownPoly = crownPoly ?? buildInsetCrownPoly(bld.polygon, 0.62, rng.range(-0.12, 0.12), rng.range(-0.08, 0.08));
        break;
      case 'modern_metropolis':
        roofStyle = overrideRoof ?? 'flat_stepped';
        heightFloors = overrideFloors ?? (zone === 'royal_civic' || zone === 'commercial_bustling' ? rng.nextInt(18, 42) : rng.nextInt(8, 18));
        crownPoly = crownPoly ?? buildInsetCrownPoly(bld.polygon, rng.range(0.32, 0.56));
        break;
      default: {
        if (!overrideRoof) {
          roofStyle =
            zone === 'noble_wealthy' || zone === 'royal_civic'
              ? rng.chance(0.65)
                ? 'hip'
                : 'gable'
              : rng.chance(0.28)
                ? 'hip'
                : 'gable';
        }
        if (!overrideFloors) {
          heightFloors =
            zone === 'slum_tenement'
              ? rng.nextInt(1, 2)
              : zone === 'commercial_bustling'
                ? rng.nextInt(2, 4)
                : zone === 'royal_civic'
                  ? rng.nextInt(3, 5)
                  : zone === 'noble_wealthy'
                    ? rng.nextInt(2, 3)
                    : zone === 'workshop_harbor'
                      ? rng.nextInt(1, 2)
                      : rng.nextInt(2, 3);
        }
        break;
      }
    }
  }
  bld.roofStyle = roofStyle;
  bld.heightFloors = heightFloors;
  bld.toneShift = toneShift;
  if (crownPoly) bld.crownPoly = crownPoly;
  return bld;
}
export function getSettlementMetersPerUnit(
  settlementKind: SettlementKind,
  scaleKind: MapScaleKind,
  cityScale?: CityScaleTier,
): number {
  if (scaleKind === 'interior') return 0.05;
  if (scaleKind === 'manor') return 0.1;
  if (scaleKind === 'district') return 0.5;
  const isRuralKind =
    settlementKind === 'village' ||
    settlementKind === 'ruin' ||
    settlementKind === 'landmark';
  if (cityScale !== undefined) {
    if (cityScale === 'megacity') return 5.0;
    if (cityScale === 'grand_city') return 3.0;
    if (cityScale === 'town') return isRuralKind ? 1.4 : 2.0;
  }
  switch (settlementKind) {
    case 'capital':
      return 5.0;
    case 'city':
    case 'port':
    case 'airport':
      return 3.0;
    case 'fortress':
    case 'town':
      return 2.0;
    case 'village':
    case 'ruin':
    case 'landmark':
      return 1.4;
  }
}

export function mToU(meters: number, mpu: number): number {
  return meters / Math.max(0.01, mpu);
}

export function mToUClamped(meters: number, mpu: number, minU: number, maxU: number): number {
  return clamp(mToU(meters, mpu), minU, maxU);
}

export function r2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function roundPt(p: Vec2): Vec2 {
  return [r2(p[0]), r2(p[1])];
}

export function roundRing(ring: readonly Vec2[]): Vec2[] {
  return ring.map(roundPt);
}

/** Fast shallow ring stripper — avoids per-vertex `[p[0], p[1]]` tuple cloning in tight loops. */
export function stripClosingDuplicate(ring: readonly Vec2[]): Vec2[] {
  const n = ring.length;
  if (n > 1) {
    const first = ring[0];
    const last = ring[n - 1];
    if (Math.abs(first[0] - last[0]) < 1e-6 && Math.abs(first[1] - last[1]) < 1e-6) {
      return ring.slice(0, n - 1);
    }
  }
  return ring.slice();
}

export function closeRing(ring: readonly Vec2[]): Vec2[] {
  const open = stripClosingDuplicate(ring);
  if (open.length < 3) return open;
  open.push([open[0][0], open[0][1]]);
  return open;
}

/* -------------------------------------------------------------------------- */
/* 1. Fast Pure Geometry & Spatial Hash Primitives                            */
/* -------------------------------------------------------------------------- */

export interface PolyCache {
  open: Vec2[];
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  cx: number;
  cy: number;
  area: number;
  inSafeRadSq: number;
  outSafeRadSq: number;
  bandN: number;
  bandInvW: number;
  bandMinY: Float64Array | null;
  bandMaxY: Float64Array | null;
  xs: Float64Array | null;
  ys: Float64Array | null;
  bandEdges: number[][] | null;
}

const polyCacheByRing = new WeakMap<readonly Vec2[], PolyCache>();

export function makeFlatPolyCache(
  open: Vec2[],
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
  cx: number,
  cy: number,
  area: number,
): PolyCache {
  return {
    open,
    minX,
    minY,
    maxX,
    maxY,
    cx,
    cy,
    area,
    inSafeRadSq: -0.5,
    outSafeRadSq: -0.5,
    bandN: 0,
    bandInvW: -0.5,
    bandMinY: null,
    bandMaxY: null,
    xs: null,
    ys: null,
    bandEdges: null,
  };
}

export function buildPolyCache(ring: readonly Vec2[]): PolyCache {
  if (ring.length >= 16) {
    const cached = polyCacheByRing.get(ring);
    if (cached) return cached;
  }
  const open = stripClosingDuplicate(ring);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < open.length; i += 1) {
    const x = open[i][0];
    const y = open[i][1];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  const c = open.length >= 3 ? polygonCentroid(open) : [0, 0];
  const spanX = maxX - minX;
  if (open.length < 20 || spanX <= 1e-4) {
    const outCache = makeFlatPolyCache(open, minX, minY, maxX, maxY, c[0], c[1], open.length >= 3 ? polygonArea(open) : 0);
    if (ring.length >= 16) polyCacheByRing.set(ring, outCache);
    return outCache;
  }
  let inSafeRadSq = -0.5;
  let maxVertSq = 0;
  const cx0 = c[0];
  const cy0 = c[1];
  for (let i = 0; i < open.length; i += 1) {
    const dx = open[i][0] - cx0;
    const dy = open[i][1] - cy0;
    const d2 = dx * dx + dy * dy;
    if (d2 > maxVertSq) maxVertSq = d2;
  }
  const outSafeRadSq = maxVertSq > 0 ? maxVertSq + 1.0 : -0.5;
  if (pointInOpenPolyXY(cx0, cy0, open)) {
    const inR = minDistToOpenRing(cx0, cy0, open) - 0.5;
    if (inR > 0) inSafeRadSq = inR * inR;
  }
  const n = open.length;
  const xs = new Float64Array(n + 1);
  const ys = new Float64Array(n + 1);
  for (let i = 0; i < n; i += 1) {
    xs[i] = open[i][0];
    ys[i] = open[i][1];
  }
  xs[n] = xs[0];
  ys[n] = ys[0];
  const bandN = 32;
  const maxI = bandN - 1;
  const bandInvW = bandN / spanX;
  const bandMinY = new Float64Array(bandN);
  const bandMaxY = new Float64Array(bandN);
  bandMinY.fill(Infinity);
  bandMaxY.fill(-Infinity);
  const bandEdges: number[][] = [];
  for (let bi = 0; bi < bandN; bi += 1) bandEdges.push([]);
  for (let i = 0; i < n; i += 1) {
    const ax = xs[i];
    const ay = ys[i];
    const bx = xs[i + 1];
    const by = ys[i + 1];
    const ex0 = ax < bx ? ax : bx;
    const ex1 = ax > bx ? ax : bx;
    const ey0 = ay < by ? ay : by;
    const ey1 = ay > by ? ay : by;
    const f0 = (ex0 - minX) * bandInvW;
    const f1 = (ex1 - minX) * bandInvW;
    const b0 = f0 <= 0 ? 0 : f0 >= maxI ? maxI : f0 | 0;
    const b1 = f1 <= 0 ? 0 : f1 >= maxI ? maxI : f1 | 0;
    for (let bi = b0; bi <= b1; bi += 1) {
      if (ey0 < bandMinY[bi]) bandMinY[bi] = ey0;
      if (ey1 > bandMaxY[bi]) bandMaxY[bi] = ey1;
      bandEdges[bi].push(i);
    }
  }
  const outCache: PolyCache = {
    open,
    minX,
    minY,
    maxX,
    maxY,
    cx: cx0,
    cy: cy0,
    area: open.length >= 3 ? polygonArea(open) : 0,
    inSafeRadSq,
    outSafeRadSq,
    bandN,
    bandInvW,
    bandMinY,
    bandMaxY,
    xs,
    ys,
    bandEdges,
  };
  if (ring.length >= 16) polyCacheByRing.set(ring, outCache);
  return outCache;
}

export function bboxOutsidePolyBands(
  qMinX: number,
  qMinY: number,
  qMaxX: number,
  qMaxY: number,
  margin: number,
  poly: PolyCache,
): boolean {
  if (qMaxX + margin < poly.minX || qMinX - margin > poly.maxX || qMaxY + margin < poly.minY || qMinY - margin > poly.maxY) {
    return true;
  }
  const bMin = poly.bandMinY;
  const bMax = poly.bandMaxY;
  if (!bMin || !bMax || poly.bandN === 0) return false;
  const i0 = clamp(Math.floor((qMinX - margin - poly.minX) * poly.bandInvW), 0, poly.bandN - 1);
  const i1 = clamp(Math.floor((qMaxX + margin - poly.minX) * poly.bandInvW), 0, poly.bandN - 1);
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = i0; i <= i1; i += 1) {
    if (bMin[i] < lo) lo = bMin[i];
    if (bMax[i] > hi) hi = bMax[i];
  }
  return qMaxY + margin < lo || qMinY - margin > hi;
}

export function pointInOpenPolyXY(px: number, py: number, open: readonly Vec2[]): boolean {
  const n = open.length;
  if (n < 3) return false;
  let inside = false;
  let xj = open[n - 1][0];
  let yj = open[n - 1][1];
  for (let i = 0; i < n; i += 1) {
    const p = open[i];
    const xi = p[0];
    const yi = p[1];
    if ((yi > py) !== (yj > py)) {
      const dy = yj - yi;
      const lhs = (px - xi) * dy;
      const rhs = (xj - xi) * (py - yi);
      if (dy > 0 ? lhs < rhs : lhs > rhs) {
        inside = !inside;
      }
    }
    xj = xi;
    yj = yi;
  }
  return inside;
}

export function pointInPolyCache(px: number, py: number, poly: PolyCache): boolean {
  if (px < poly.minX || px > poly.maxX || py < poly.minY || py > poly.maxY) return false;
  if (poly.inSafeRadSq > 0 || poly.outSafeRadSq > 0) {
    const dx = px - poly.cx;
    const dy = py - poly.cy;
    const d2 = dx * dx + dy * dy;
    if (poly.inSafeRadSq > 0 && d2 < poly.inSafeRadSq) return true;
    if (poly.outSafeRadSq > 0 && d2 > poly.outSafeRadSq) return false;
  }
  const bMin = poly.bandMinY;
  const bMax = poly.bandMaxY;
  if (bMin && bMax && poly.bandN > 0) {
    const f = (px - poly.minX) * poly.bandInvW;
    const maxI = poly.bandN - 1;
    const bi = f <= 0 ? 0 : f >= maxI ? maxI : f | 0;
    if (py < bMin[bi] || py > bMax[bi]) return false;
    const bEdges = poly.bandEdges;
    if (bEdges) {
      const edges = bEdges[bi];
      const xs = poly.xs!;
      const ys = poly.ys!;
      let inside = false;
      for (let k = 0; k < edges.length; k += 1) {
        const ei = edges[k];
        const xi = xs[ei];
        const xj = xs[ei + 1];
        if ((xi > px) !== (xj > px)) {
          const yi = ys[ei];
          const yj = ys[ei + 1];
          const dx = xj - xi;
          const lhs = (py - yi) * dx;
          const rhs = (yj - yi) * (px - xi);
          if (dx > 0 ? lhs < rhs : lhs > rhs) inside = !inside;
        }
      }
      return inside;
    }
  }
  return pointInOpenPolyXY(px, py, poly.open);
}

export function polyCacheWithinDist(px: number, py: number, poly: PolyCache, limit: number): boolean {
  const bEdges = poly.bandEdges;
  if (!bEdges || poly.bandN === 0) return openRingWithinDist(px, py, poly.open, limit);
  const maxI = poly.bandN - 1;
  const f0 = (px - limit - poly.minX) * poly.bandInvW;
  const f1 = (px + limit - poly.minX) * poly.bandInvW;
  const b0 = f0 <= 0 ? 0 : f0 >= maxI ? maxI : f0 | 0;
  const b1 = f1 <= 0 ? 0 : f1 >= maxI ? maxI : f1 | 0;
  const xs = poly.xs!;
  const ys = poly.ys!;
  const limSq = limit * limit;
  const xLo = px - limit;
  const xHi = px + limit;
  const yLo = py - limit;
  const yHi = py + limit;
  for (let bi = b0; bi <= b1; bi += 1) {
    const edges = bEdges[bi];
    for (let k = 0; k < edges.length; k += 1) {
      const ei = edges[k];
      const ax = xs[ei];
      const bx = xs[ei + 1];
      if ((ax < xLo && bx < xLo) || (ax > xHi && bx > xHi)) continue;
      const ay = ys[ei];
      const by = ys[ei + 1];
      if ((ay < yLo && by < yLo) || (ay > yHi && by > yHi)) continue;
      if (pointToSegDistSq(px, py, ax, ay, bx, by) < limSq) return true;
    }
  }
  return false;
}

export function polyCacheSegCloserThan(
  poly: PolyCache,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  limit: number,
): boolean {
  const bEdges = poly.bandEdges;
  if (!bEdges || poly.bandN === 0) return polySegCloserThan(poly.open, ax, ay, bx, by, limit);
  if (pointInPolyCache(ax, ay, poly) || pointInPolyCache(bx, by, poly)) return true;
  const maxI = poly.bandN - 1;
  const sx0 = (ax < bx ? ax : bx) - limit;
  const sx1 = (ax > bx ? ax : bx) + limit;
  const sy0 = (ay < by ? ay : by) - limit;
  const sy1 = (ay > by ? ay : by) + limit;
  const f0 = (sx0 - poly.minX) * poly.bandInvW;
  const f1 = (sx1 - poly.minX) * poly.bandInvW;
  const b0 = f0 <= 0 ? 0 : f0 >= maxI ? maxI : f0 | 0;
  const b1 = f1 <= 0 ? 0 : f1 >= maxI ? maxI : f1 | 0;
  const xs = poly.xs!;
  const ys = poly.ys!;
  const limSq = limit * limit;
  for (let bi = b0; bi <= b1; bi += 1) {
    const edges = bEdges[bi];
    for (let k = 0; k < edges.length; k += 1) {
      const ei = edges[k];
      const px = xs[ei];
      const qx = xs[ei + 1];
      if ((px < sx0 && qx < sx0) || (px > sx1 && qx > sx1)) continue;
      const py = ys[ei];
      const qy = ys[ei + 1];
      if ((py < sy0 && qy < sy0) || (py > sy1 && qy > sy1)) continue;
      if (segSegDistSqXY(px, py, qx, qy, ax, ay, bx, by) < limSq) return true;
    }
  }
  return false;
}

export function pointToSegDistSq(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-12) {
    const ex = px - ax;
    const ey = py - ay;
    return ex * ex + ey * ey;
  }
  let t = ((px - ax) * dx + (py - ay) * dy) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const ex = px - (ax + dx * t);
  const ey = py - (ay + dy * t);
  return ex * ex + ey * ey;
}

export function minDistToOpenRing(px: number, py: number, open: readonly Vec2[]): number {
  const n = open.length;
  let bestSq = Infinity;
  let best = Infinity;
  for (let i = 0; i < n; i += 1) {
    const a = open[i];
    const b = open[(i + 1) % n];
    if (best < Infinity) {
      if ((a[0] < px - best && b[0] < px - best) || (a[0] > px + best && b[0] > px + best)) continue;
      if ((a[1] < py - best && b[1] < py - best) || (a[1] > py + best && b[1] > py + best)) continue;
    }
    const dSq = pointToSegDistSq(px, py, a[0], a[1], b[0], b[1]);
    if (dSq < bestSq) {
      bestSq = dSq;
      best = Math.sqrt(bestSq);
    }
  }
  return best;
}

export function polyCacheMinDist(px: number, py: number, poly: PolyCache, maxSearch: number): number {
  const bEdges = poly.bandEdges;
  if (!bEdges || poly.bandN === 0) return minDistToOpenRing(px, py, poly.open);
  const maxI = poly.bandN - 1;
  const f0 = (px - maxSearch - poly.minX) * poly.bandInvW;
  const f1 = (px + maxSearch - poly.minX) * poly.bandInvW;
  const b0 = f0 <= 0 ? 0 : f0 >= maxI ? maxI : f0 | 0;
  const b1 = f1 <= 0 ? 0 : f1 >= maxI ? maxI : f1 | 0;
  const xs = poly.xs!;
  const ys = poly.ys!;
  let bestSq = maxSearch * maxSearch;
  let best = maxSearch;
  let found = false;
  for (let bi = b0; bi <= b1; bi += 1) {
    const edges = bEdges[bi];
    for (let k = 0; k < edges.length; k += 1) {
      const ei = edges[k];
      const ax = xs[ei];
      const bx = xs[ei + 1];
      if ((ax < px - best && bx < px - best) || (ax > px + best && bx > px + best)) continue;
      const ay = ys[ei];
      const by = ys[ei + 1];
      if ((ay < py - best && by < py - best) || (ay > py + best && by > py + best)) continue;
      const dSq = pointToSegDistSq(px, py, ax, ay, bx, by);
      if (dSq < bestSq) {
        bestSq = dSq;
        best = Math.sqrt(bestSq);
        found = true;
      }
    }
  }
  return found ? best : maxSearch + 1;
}

export function openRingWithinDist(px: number, py: number, open: readonly Vec2[], limit: number): boolean {
  const n = open.length;
  const limSq = limit * limit;
  const xLo = px - limit;
  const xHi = px + limit;
  const yLo = py - limit;
  const yHi = py + limit;
  for (let i = 0; i < n; i += 1) {
    const a = open[i];
    const b = open[(i + 1) % n];
    if ((a[0] < xLo && b[0] < xLo) || (a[0] > xHi && b[0] > xHi)) continue;
    if ((a[1] < yLo && b[1] < yLo) || (a[1] > yHi && b[1] > yHi)) continue;
    if (pointToSegDistSq(px, py, a[0], a[1], b[0], b[1]) < limSq) return true;
  }
  return false;
}

export function polylineWithinDist(px: number, py: number, line: readonly Vec2[], limit: number): boolean {
  const limSq = limit * limit;
  const xLo = px - limit;
  const xHi = px + limit;
  const yLo = py - limit;
  const yHi = py + limit;
  for (let i = 1; i < line.length; i += 1) {
    const a = line[i - 1];
    const b = line[i];
    if ((a[0] < xLo && b[0] < xLo) || (a[0] > xHi && b[0] > xHi)) continue;
    if ((a[1] < yLo && b[1] < yLo) || (a[1] > yHi && b[1] > yHi)) continue;
    if (pointToSegDistSq(px, py, a[0], a[1], b[0], b[1]) <= limSq) return true;
  }
  return false;
}

export function minDistToPolylineXY(px: number, py: number, line: readonly Vec2[]): number {
  let bestSq = Infinity;
  for (let i = 1; i < line.length; i += 1) {
    const a = line[i - 1];
    const b = line[i];
    const dSq = pointToSegDistSq(px, py, a[0], a[1], b[0], b[1]);
    if (dSq < bestSq) bestSq = dSq;
  }
  return Math.sqrt(bestSq);
}

export function segCrossesSeg(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): boolean {
  const abx = bx - ax;
  const aby = by - ay;
  const d1 = abx * (cy - ay) - aby * (cx - ax);
  const d2 = abx * (dy - ay) - aby * (dx - ax);
  if (!((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0))) return false;
  const cdx = dx - cx;
  const cdy = dy - cy;
  const d3 = cdx * (ay - cy) - cdy * (ax - cx);
  const d4 = cdx * (by - cy) - cdy * (bx - cx);
  return (d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0);
}

/** Sutherland-Hodgman clip against half-plane (p - origin) · normal >= 0 */
export function clipPolyByHalfPlane(
  open: readonly Vec2[],
  ox: number,
  oy: number,
  nx: number,
  ny: number,
): Vec2[] {
  const n = open.length;
  if (n < 3) return [];
  const out: Vec2[] = [];
  let cur = open[n - 1];
  let dCur = (cur[0] - ox) * nx + (cur[1] - oy) * ny;
  let curIn = dCur >= 0;
  for (let i = 0; i < n; i += 1) {
    const nxt = open[i];
    const dNxt = (nxt[0] - ox) * nx + (nxt[1] - oy) * ny;
    const nxtIn = dNxt >= 0;
    if (curIn) {
      if (nxtIn) {
        out.push(nxt);
      } else {
        const denom = dCur - dNxt;
        if (denom > 1e-10 || denom < -1e-10) {
          const t = dCur / denom;
          out.push([cur[0] + (nxt[0] - cur[0]) * t, cur[1] + (nxt[1] - cur[1]) * t]);
        }
      }
    } else if (nxtIn) {
      const denom = dCur - dNxt;
      if (denom > 1e-10 || denom < -1e-10) {
        const t = dCur / denom;
        out.push([cur[0] + (nxt[0] - cur[0]) * t, cur[1] + (nxt[1] - cur[1]) * t]);
      }
      out.push(nxt);
    }
    cur = nxt;
    dCur = dNxt;
    curIn = nxtIn;
  }
  return out;
}

export function scaleRingAround(open: readonly Vec2[], cx: number, cy: number, sx: number, sy: number): Vec2[] {
  return open.map(([x, y]) => [cx + (x - cx) * sx, cy + (y - cy) * sy]);
}

export function offsetRadialRing(open: readonly Vec2[], cx: number, cy: number, delta: number): Vec2[] {
  return open.map(([x, y]) => {
    const dx = x - cx;
    const dy = y - cy;
    const len = Math.max(1e-6, Math.hypot(dx, dy));
    const r = Math.max(8, len + delta);
    return [cx + (dx / len) * r, cy + (dy / len) * r];
  });
}

export function polylineLength(line: readonly Vec2[]): number {
  let len = 0;
  for (let i = 1; i < line.length; i += 1) len += dist(line[i - 1], line[i]);
  return len;
}

export function samplePolylineAtT(
  line: readonly Vec2[],
  t: number,
): { point: Vec2; tangent: Vec2; normal: Vec2 } {
  if (line.length < 2) {
    return { point: line[0] ?? [0, 0], tangent: [1, 0], normal: [0, 1] };
  }
  const total = polylineLength(line);
  const target = clamp(t, 0, 1) * total;
  let acc = 0;
  for (let i = 1; i < line.length; i += 1) {
    const a = line[i - 1];
    const b = line[i];
    const seg = dist(a, b);
    if (acc + seg >= target || i === line.length - 1) {
      const lt = seg > 1e-6 ? clamp((target - acc) / seg, 0, 1) : 0;
      const dx = (b[0] - a[0]) / Math.max(1e-6, seg);
      const dy = (b[1] - a[1]) / Math.max(1e-6, seg);
      return {
        point: [a[0] + (b[0] - a[0]) * lt, a[1] + (b[1] - a[1]) * lt],
        tangent: [dx, dy],
        normal: [-dy, dx],
      };
    }
    acc += seg;
  }
  const a = line[line.length - 2];
  const b = line[line.length - 1];
  const seg = Math.max(1e-6, dist(a, b));
  const dx = (b[0] - a[0]) / seg;
  const dy = (b[1] - a[1]) / seg;
  return { point: b, tangent: [dx, dy], normal: [-dy, dx] };
}

export function offsetPolylineVariable(
  line: readonly Vec2[],
  signedOffsets: readonly number[],
): Vec2[] {
  const n = line.length;
  if (n < 2) return line.slice();
  const out: Vec2[] = [];
  for (let i = 0; i < n; i += 1) {
    const prev = line[Math.max(0, i - 1)];
    const next = line[Math.min(n - 1, i + 1)];
    const dx = next[0] - prev[0];
    const dy = next[1] - prev[1];
    const len = Math.max(1e-6, Math.hypot(dx, dy));
    const nx = -dy / len;
    const ny = dx / len;
    const off = signedOffsets[i] ?? signedOffsets[signedOffsets.length - 1] ?? 0;
    out.push([line[i][0] + nx * off, line[i][1] + ny * off]);
  }
  return out;
}

export function buildRibbonPolygon(line: readonly Vec2[], halfWidths: readonly number[]): Vec2[] {
  const n = line.length;
  if (n < 2) return [];
  const left: Vec2[] = [];
  const right: Vec2[] = [];
  for (let i = 0; i < n; i += 1) {
    const prev = line[Math.max(0, i - 1)];
    const next = line[Math.min(n - 1, i + 1)];
    const dx = next[0] - prev[0];
    const dy = next[1] - prev[1];
    const len = Math.max(1e-6, Math.hypot(dx, dy));
    const nx = -dy / len;
    const ny = dx / len;
    const hw = halfWidths[i] ?? halfWidths[halfWidths.length - 1] ?? 10;
    left.push([line[i][0] + nx * hw, line[i][1] + ny * hw]);
    right.push([line[i][0] - nx * hw, line[i][1] - ny * hw]);
  }
  right.reverse();
  return closeRing(ensurePositiveWinding([...left, ...right]));
}

export function makeRectPoly(cx: number, cy: number, hw: number, hh: number, angle = 0): Vec2[] {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return [
    [cx + (-hw * c - -hh * s), cy + (-hw * s + -hh * c)],
    [cx + (hw * c - -hh * s), cy + (hw * s + -hh * c)],
    [cx + (hw * c - hh * s), cy + (hw * s + hh * c)],
    [cx + (-hw * c - hh * s), cy + (-hw * s + hh * c)],
  ];
}

export function polyHitsWater(
  open: readonly Vec2[],
  waters: readonly PolyCache[],
  margin = 0,
): boolean {
  if (waters.length === 0) return false;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < open.length; i += 1) {
    const p = open[i];
    if (p[0] < minX) minX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] > maxY) maxY = p[1];
  }
  for (let w = 0; w < waters.length; w += 1) {
    const wp = waters[w];
    if (bboxOutsidePolyBands(minX, minY, maxX, maxY, margin, wp)) {
      continue;
    }
    for (let i = 0; i < open.length; i += 1) {
      const p = open[i];
      if (pointInPolyCache(p[0], p[1], wp)) return true;
      if (margin > 0 && polyCacheWithinDist(p[0], p[1], wp, margin)) return true;
    }
    const c = polygonCentroid(open);
    if (pointInPolyCache(c[0], c[1], wp)) return true;
    if (margin > 0 && polyCacheWithinDist(c[0], c[1], wp, margin)) return true;
    const bEdges = wp.bandEdges;
    if (bEdges && wp.bandN > 0) {
      const maxI = wp.bandN - 1;
      const f0 = (minX - wp.minX) * wp.bandInvW;
      const f1 = (maxX - wp.minX) * wp.bandInvW;
      const b0 = f0 <= 0 ? 0 : f0 >= maxI ? maxI : f0 | 0;
      const b1 = f1 <= 0 ? 0 : f1 >= maxI ? maxI : f1 | 0;
      const xs = wp.xs!;
      const ys = wp.ys!;
      for (let bi = b0; bi <= b1; bi += 1) {
        const edges = bEdges[bi];
        for (let k = 0; k < edges.length; k += 1) {
          const ei = edges[k];
          const w0x = xs[ei];
          const w1x = xs[ei + 1];
          if ((w0x < minX && w1x < minX) || (w0x > maxX && w1x > maxX)) continue;
          const w0y = ys[ei];
          const w1y = ys[ei + 1];
          if ((w0y < minY && w1y < minY) || (w0y > maxY && w1y > maxY)) continue;
          for (let i = 0; i < open.length; i += 1) {
            const a = open[i];
            const b = open[(i + 1) % open.length];
            if (segCrossesSeg(a[0], a[1], b[0], b[1], w0x, w0y, w1x, w1y)) return true;
          }
        }
      }
    } else {
      for (let i = 0; i < open.length; i += 1) {
        const a = open[i];
        const b = open[(i + 1) % open.length];
        for (let j = 0; j < wp.open.length; j += 1) {
          const w0 = wp.open[j];
          const w1 = wp.open[(j + 1) % wp.open.length];
          if (segCrossesSeg(a[0], a[1], b[0], b[1], w0[0], w0[1], w1[0], w1[1])) return true;
        }
      }
    }
  }
  return false;
}

export function pointInAnyWaterZero(px: number, py: number, waters: readonly PolyCache[]): boolean {
  for (let w = 0; w < waters.length; w += 1) {
    const wp = waters[w];
    if (bboxOutsidePolyBands(px, py, px, py, 0, wp)) continue;
    if (pointInPolyCache(px, py, wp)) return true;
  }
  return false;
}

export function pointInAnyWaterMargin(px: number, py: number, waters: readonly PolyCache[], margin: number): boolean {
  for (let w = 0; w < waters.length; w += 1) {
    const wp = waters[w];
    if (bboxOutsidePolyBands(px, py, px, py, margin, wp)) continue;
    if (pointInPolyCache(px, py, wp) || polyCacheWithinDist(px, py, wp, margin)) return true;
  }
  return false;
}

export function pointInAnyWater(px: number, py: number, waters: readonly PolyCache[], margin = 0): boolean {
  if (margin <= 0) return pointInAnyWaterZero(px, py, waters);
  return pointInAnyWaterMargin(px, py, waters, margin);
}

export interface WallSegCache {
  polyline: Vec2[];
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  halfBuffer: number;
}

export function buildWallSegCaches(walls: readonly StreetWallRing[], extraPatrolU: number): WallSegCache[] {
  const out: WallSegCache[] = [];
  const CHUNK = 8;
  for (const wall of walls) {
    const halfBuf = wall.thickness * 0.5 + extraPatrolU;
    const polylines =
      wall.segments && wall.segments.length > 0
        ? wall.segments
        : [closeRing(wall.outerRing)];
    for (const seg of polylines) {
      if (seg.length < 2) continue;
      // Chunk long wall polylines into 8-segment arcs so each cache bbox tightly hugs the wall perimeter!
      const step = seg.length > CHUNK + 2 ? CHUNK : seg.length - 1;
      for (let start = 0; start < seg.length - 1; start += step) {
        const end = Math.min(seg.length, start + step + 1);
        const piece = start === 0 && end === seg.length ? seg : seg.slice(start, end);
        let minX = piece[0][0];
        let maxX = minX;
        let minY = piece[0][1];
        let maxY = minY;
        for (let k = 1; k < piece.length; k += 1) {
          const px = piece[k][0];
          const py = piece[k][1];
          if (px < minX) minX = px;
          else if (px > maxX) maxX = px;
          if (py < minY) minY = py;
          else if (py > maxY) maxY = py;
        }
        out.push({ polyline: piece, minX, minY, maxX, maxY, halfBuffer: halfBuf });
      }
    }
  }
  return out;
}

export function pointNearWallBuffer(
  px: number,
  py: number,
  wallSegs: readonly WallSegCache[],
  extraMargin = 0,
): boolean {
  for (let s = 0; s < wallSegs.length; s += 1) {
    const ws = wallSegs[s];
    const buf = ws.halfBuffer + extraMargin;
    if (px + buf < ws.minX || px - buf > ws.maxX || py + buf < ws.minY || py - buf > ws.maxY) {
      continue;
    }
    if (polylineWithinDist(px, py, ws.polyline, buf)) return true;
  }
  return false;
}


export class FlatSpatialGrid<T> {
  readonly cols: number;
  readonly rows: number;
  readonly invCell: number;
  readonly cells: T[][];

  constructor(width: number, height: number, cellSize: number) {
    this.invCell = 1 / Math.max(2, cellSize);
    this.cols = Math.max(1, Math.ceil(width * this.invCell) + 2);
    this.rows = Math.max(1, Math.ceil(height * this.invCell) + 2);
    const cells = new Array<T[]>(this.cols * this.rows);
    cells[0] = undefined as unknown as T[];
    this.cells = cells;
  }

  insert(minX: number, minY: number, maxX: number, maxY: number, item: T): void {
    const inv = this.invCell;
    const cols = this.cols;
    const maxC = cols - 1;
    const maxR = this.rows - 1;
    const fx0 = minX * inv;
    const fx1 = maxX * inv;
    const fy0 = minY * inv;
    const fy1 = maxY * inv;
    const c0 = fx0 <= 0 ? 0 : fx0 >= maxC ? maxC : fx0 | 0;
    const c1 = fx1 <= 0 ? 0 : fx1 >= maxC ? maxC : fx1 | 0;
    const r0 = fy0 <= 0 ? 0 : fy0 >= maxR ? maxR : fy0 | 0;
    const r1 = fy1 <= 0 ? 0 : fy1 >= maxR ? maxR : fy1 | 0;
    const cells = this.cells;
    for (let r = r0; r <= r1; r += 1) {
      const rowOff = r * cols;
      for (let c = c0; c <= c1; c += 1) {
        const idx = rowOff + c;
        const bucket = cells[idx];
        if (bucket === undefined) {
          cells[idx] = [item];
        } else {
          bucket.push(item);
        }
      }
    }
  }

  query(minX: number, minY: number, maxX: number, maxY: number, fn: (item: T) => boolean): boolean {
    const inv = this.invCell;
    const cols = this.cols;
    const maxC = cols - 1;
    const maxR = this.rows - 1;
    const fx0 = minX * inv;
    const fx1 = maxX * inv;
    const fy0 = minY * inv;
    const fy1 = maxY * inv;
    const c0 = fx0 <= 0 ? 0 : fx0 >= maxC ? maxC : fx0 | 0;
    const c1 = fx1 <= 0 ? 0 : fx1 >= maxC ? maxC : fx1 | 0;
    const r0 = fy0 <= 0 ? 0 : fy0 >= maxR ? maxR : fy0 | 0;
    const r1 = fy1 <= 0 ? 0 : fy1 >= maxR ? maxR : fy1 | 0;
    const cells = this.cells;
    for (let r = r0; r <= r1; r += 1) {
      const rowOff = r * cols;
      for (let c = c0; c <= c1; c += 1) {
        const bucket = cells[rowOff + c];
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i += 1) {
          if (fn(bucket[i])) return true;
        }
      }
    }
    return false;
  }
}


/* -------------------------------------------------------------------------- */
/* 1b. Phase 13 Exact Geometry — polygon distances, convex inset, polyline    */
/*     ward splits & obstacle-aware recursive half-plane BSP                  */
/* -------------------------------------------------------------------------- */

export interface BBox4 {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export function bboxOfPts(pts: readonly Vec2[]): BBox4 {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < pts.length; i += 1) {
    const p = pts[i];
    if (p[0] < minX) minX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] > maxY) maxY = p[1];
  }
  return { minX, minY, maxX, maxY };
}

export function bboxOfSeg(a: Vec2, b: Vec2): BBox4 {
  return {
    minX: a[0] < b[0] ? a[0] : b[0],
    minY: a[1] < b[1] ? a[1] : b[1],
    maxX: a[0] > b[0] ? a[0] : b[0],
    maxY: a[1] > b[1] ? a[1] : b[1],
  };
}

export function bboxGap4(a: BBox4, b: BBox4): number {
  const dx = a.minX > b.maxX ? a.minX - b.maxX : b.minX > a.maxX ? b.minX - a.maxX : 0;
  const dy = a.minY > b.maxY ? a.minY - b.maxY : b.minY > a.maxY ? b.minY - a.maxY : 0;
  if (dx === 0) return dy;
  if (dy === 0) return dx;
  return Math.sqrt(dx * dx + dy * dy);
}

export function signedArea(open: readonly Vec2[]): number {
  let s = 0;
  const n = open.length;
  for (let i = 0; i < n; i += 1) {
    const a = open[i];
    const b = open[(i + 1) % n];
    s += a[0] * b[1] - b[0] * a[1];
  }
  return s * 0.5;
}

export function segSegDistSqXY(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): number {
  const abx = bx - ax;
  const aby = by - ay;
  const cdx = dx - cx;
  const cdy = dy - cy;
  const d1 = abx * (cy - ay) - aby * (cx - ax);
  const d2 = abx * (dy - ay) - aby * (dx - ax);
  if ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) {
    const d3 = cdx * (ay - cy) - cdy * (ax - cx);
    const d4 = cdx * (by - cy) - cdy * (bx - cx);
    if ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0)) return 0;
  }
  const cdLenSq = cdx * cdx + cdy * cdy;
  let best: number;
  if (cdLenSq < 1e-12) {
    const ex1 = ax - cx;
    const ey1 = ay - cy;
    best = ex1 * ex1 + ey1 * ey1;
    const ex2 = bx - cx;
    const ey2 = by - cy;
    const v2 = ex2 * ex2 + ey2 * ey2;
    if (v2 < best) best = v2;
  } else {
    const invCd = 1 / cdLenSq;
    let t1 = ((ax - cx) * cdx + (ay - cy) * cdy) * invCd;
    if (t1 < 0) t1 = 0;
    else if (t1 > 1) t1 = 1;
    const ex1 = ax - (cx + cdx * t1);
    const ey1 = ay - (cy + cdy * t1);
    best = ex1 * ex1 + ey1 * ey1;
    let t2 = ((bx - cx) * cdx + (by - cy) * cdy) * invCd;
    if (t2 < 0) t2 = 0;
    else if (t2 > 1) t2 = 1;
    const ex2 = bx - (cx + cdx * t2);
    const ey2 = by - (cy + cdy * t2);
    const v2 = ex2 * ex2 + ey2 * ey2;
    if (v2 < best) best = v2;
  }
  const abLenSq = abx * abx + aby * aby;
  if (abLenSq < 1e-12) {
    const ex3 = cx - ax;
    const ey3 = cy - ay;
    const v3 = ex3 * ex3 + ey3 * ey3;
    if (v3 < best) best = v3;
    const ex4 = dx - ax;
    const ey4 = dy - ay;
    const v4 = ex4 * ex4 + ey4 * ey4;
    if (v4 < best) best = v4;
  } else {
    const invAb = 1 / abLenSq;
    let t3 = ((cx - ax) * abx + (cy - ay) * aby) * invAb;
    if (t3 < 0) t3 = 0;
    else if (t3 > 1) t3 = 1;
    const ex3 = cx - (ax + abx * t3);
    const ey3 = cy - (ay + aby * t3);
    const v3 = ex3 * ex3 + ey3 * ey3;
    if (v3 < best) best = v3;
    let t4 = ((dx - ax) * abx + (dy - ay) * aby) * invAb;
    if (t4 < 0) t4 = 0;
    else if (t4 > 1) t4 = 1;
    const ex4 = dx - (ax + abx * t4);
    const ey4 = dy - (ay + aby * t4);
    const v4 = ex4 * ex4 + ey4 * ey4;
    if (v4 < best) best = v4;
  }
  return best;
}

/** Exact polygon ↔ segment distance (0 when touching / crossing / inside). */
export function polySegDistance(open: readonly Vec2[], ax: number, ay: number, bx: number, by: number): number {
  const n = open.length;
  if (n < 3) return Infinity;
  if (pointInOpenPolyXY(ax, ay, open) || pointInOpenPolyXY(bx, by, open)) return 0;
  let bestSq = Infinity;
  for (let i = 0; i < n; i += 1) {
    const p = open[i];
    const q = open[(i + 1) % n];
    const dSq = segSegDistSqXY(p[0], p[1], q[0], q[1], ax, ay, bx, by);
    if (dSq < bestSq) {
      bestSq = dSq;
      if (bestSq <= 0) return 0;
    }
  }
  return Math.sqrt(bestSq);
}

/** Exact polygon ↔ segment distance when < maxDist (else Infinity) with edge-bbox culling. */
export function polySegDistWithin(
  open: readonly Vec2[],
  ax: number,
  ay: number,
  bx: number,
  by: number,
  maxDist: number,
  bbMinX = -Infinity,
  bbMinY = -Infinity,
  bbMaxX = Infinity,
  bbMaxY = Infinity,
): number {
  const n = open.length;
  if (n < 3) return Infinity;
  if (
    (ax >= bbMinX && ax <= bbMaxX && ay >= bbMinY && ay <= bbMaxY && pointInOpenPolyXY(ax, ay, open)) ||
    (bx >= bbMinX && bx <= bbMaxX && by >= bbMinY && by <= bbMaxY && pointInOpenPolyXY(bx, by, open))
  ) {
    return 0;
  }
  let bestSq = maxDist * maxDist;
  let curLim = maxDist;
  const sMinX = ax < bx ? ax : bx;
  const sMaxX = ax > bx ? ax : bx;
  const sMinY = ay < by ? ay : by;
  const sMaxY = ay > by ? ay : by;
  let found = false;
  let px = open[n - 1][0];
  let py = open[n - 1][1];
  for (let i = 0; i < n; i += 1) {
    const q = open[i];
    const qx = q[0];
    const qy = q[1];
    if (
      !((px < sMinX - curLim && qx < sMinX - curLim) || (px > sMaxX + curLim && qx > sMaxX + curLim)) &&
      !((py < sMinY - curLim && qy < sMinY - curLim) || (py > sMaxY + curLim && qy > sMaxY + curLim))
    ) {
      const dSq = segSegDistSqXY(px, py, qx, qy, ax, ay, bx, by);
      if (dSq < bestSq) {
        bestSq = dSq;
        found = true;
        if (bestSq <= 0) return 0;
        curLim = Math.sqrt(bestSq);
      }
    }
    px = qx;
    py = qy;
  }
  return found ? curLim : Infinity;
}

/** Exact `polyPolyDistance(a, b) < limit` with segment-bbox culling & immediate early-exit. */
export function polyPolyCloserThan(a: readonly Vec2[], b: readonly Vec2[], limit: number): boolean {
  const na = a.length;
  const nb = b.length;
  if (na < 3 || nb < 3) return false;
  const limitSq = limit * limit;
  for (let i = 0; i < na; i += 1) {
    const p = a[i];
    const q = a[(i + 1) % na];
    const px = p[0];
    const py = p[1];
    const qx = q[0];
    const qy = q[1];
    const ax0 = (px < qx ? px : qx) - limit;
    const ax1 = (px > qx ? px : qx) + limit;
    const ay0 = (py < qy ? py : qy) - limit;
    const ay1 = (py > qy ? py : qy) + limit;
    for (let j = 0; j < nb; j += 1) {
      const r = b[j];
      const s = b[(j + 1) % nb];
      const rx = r[0];
      const sx = s[0];
      if ((rx < ax0 && sx < ax0) || (rx > ax1 && sx > ax1)) continue;
      const ry = r[1];
      const sy = s[1];
      if ((ry < ay0 && sy < ay0) || (ry > ay1 && sy > ay1)) continue;
      if (segSegDistSqXY(px, py, qx, qy, rx, ry, sx, sy) < limitSq) return true;
    }
  }
  return pointInOpenPolyXY(a[0][0], a[0][1], b) || pointInOpenPolyXY(b[0][0], b[0][1], a);
}

/** O(1) 2D Separating Axis Theorem check for two oriented rectangles expanded by `gap * 0.5`. */
export function obbCloserThan(
  ax: number,
  ay: number,
  aux: number,
  auy: number,
  ahw: number,
  ahd: number,
  bx: number,
  by: number,
  bux: number,
  buy: number,
  bhw: number,
  bhd: number,
  gap: number,
): boolean {
  const hg = gap * 0.5;
  const aW = ahw + hg;
  const aD = ahd + hg;
  const bW = bhw + hg;
  const bD = bhd + hg;
  const dx = bx - ax;
  const dy = by - ay;
  const c00 = Math.abs(aux * bux + auy * buy);
  const c01 = Math.abs(-aux * buy + auy * bux);
  if (Math.abs(dx * aux + dy * auy) >= aW + bW * c00 + bD * c01) return false;
  if (Math.abs(-dx * auy + dy * aux) >= aD + bW * c01 + bD * c00) return false;
  if (Math.abs(dx * bux + dy * buy) >= bW + aW * c00 + aD * c01) return false;
  if (Math.abs(-dx * buy + dy * bux) >= bD + aW * c01 + aD * c00) return false;
  return true;
}

/** Exact `polySegDistance(open, ax, ay, bx, by) < limit` with segment-bbox culling & immediate early-exit. */
export function polySegCloserThan(
  open: readonly Vec2[],
  ax: number,
  ay: number,
  bx: number,
  by: number,
  limit: number,
  oMinX = -Infinity,
  oMinY = -Infinity,
  oMaxX = Infinity,
  oMaxY = Infinity,
): boolean {
  const n = open.length;
  if (n < 3) return false;
  if (
    (ax >= oMinX && ax <= oMaxX && ay >= oMinY && ay <= oMaxY && pointInOpenPolyXY(ax, ay, open)) ||
    (bx >= oMinX && bx <= oMaxX && by >= oMinY && by <= oMaxY && pointInOpenPolyXY(bx, by, open))
  ) {
    return true;
  }
  const limitSq = limit * limit;
  const sx0 = (ax < bx ? ax : bx) - limit;
  const sx1 = (ax > bx ? ax : bx) + limit;
  const sy0 = (ay < by ? ay : by) - limit;
  const sy1 = (ay > by ? ay : by) + limit;
  for (let i = 0; i < n; i += 1) {
    const p = open[i];
    const q = open[(i + 1) % n];
    const px = p[0];
    const qx = q[0];
    if ((px < sx0 && qx < sx0) || (px > sx1 && qx > sx1)) continue;
    const py = p[1];
    const qy = q[1];
    if ((py < sy0 && qy < sy0) || (py > sy1 && qy > sy1)) continue;
    if (segSegDistSqXY(px, py, qx, qy, ax, ay, bx, by) < limitSq) return true;
  }
  return false;
}

/** Exact `polyPolylineDistance(open, line) < limit` with segment-bbox culling & immediate early-exit. */
export function polyPolylineCloserThan(open: readonly Vec2[], line: readonly Vec2[], limit: number): boolean {
  const n = open.length;
  if (n < 3 || line.length < 2) return false;
  let minX = open[0][0];
  let maxX = minX;
  let minY = open[0][1];
  let maxY = minY;
  for (let k = 1; k < n; k += 1) {
    const px = open[k][0];
    const py = open[k][1];
    if (px < minX) minX = px;
    else if (px > maxX) maxX = px;
    if (py < minY) minY = py;
    else if (py > maxY) maxY = py;
  }
  const xLo = minX - limit;
  const xHi = maxX + limit;
  const yLo = minY - limit;
  const yHi = maxY + limit;
  for (let i = 1; i < line.length; i += 1) {
    const a = line[i - 1];
    const b = line[i];
    const ax = a[0];
    const bx = b[0];
    if ((ax < xLo && bx < xLo) || (ax > xHi && bx > xHi)) continue;
    const ay = a[1];
    const by = b[1];
    if ((ay < yLo && by < yLo) || (ay > yHi && by > yHi)) continue;
    if (polySegCloserThan(open, ax, ay, bx, by, limit)) return true;
  }
  return false;
}

export function pointToPolyDistance(px: number, py: number, open: readonly Vec2[]): number {
  if (pointInOpenPolyXY(px, py, open)) return 0;
  return minDistToOpenRing(px, py, open);
}

const insetTx = new Float64Array(28);
const insetTy = new Float64Array(28);
const insetNx = new Float64Array(28);
const insetNy = new Float64Array(28);
const insetMx = new Float64Array(28);
const insetMy = new Float64Array(28);

/** O(n) exact analytical miter inset for strictly convex polygons; null if concave/degenerate/edge-collapsed. */
export function insetConvexPolyFast(open: readonly Vec2[], d: number, orientIn?: number): Vec2[] | null {
  const n = open.length;
  if (n < 3 || n > 28) return null;
  const orient = orientIn !== undefined ? orientIn : signedArea(open) >= 0 ? 1 : -1;
  for (let i = 0; i < n; i += 1) {
    const a = open[i];
    const b = open[i + 1 < n ? i + 1 : 0];
    const ex = b[0] - a[0];
    const ey = b[1] - a[1];
    const l = Math.sqrt(ex * ex + ey * ey);
    if (l < 1e-6) return null;
    const invL = 1 / l;
    const tx = ex * invL;
    const ty = ey * invL;
    insetTx[i] = tx;
    insetTy[i] = ty;
    insetNx[i] = -ty * orient;
    insetNy[i] = tx * orient;
  }
  const out: Vec2[] = [];
  for (let i = 0; i < n; i += 1) {
    const prev = i === 0 ? n - 1 : i - 1;
    const nx0 = insetNx[prev];
    const ny0 = insetNy[prev];
    const nx1 = insetNx[i];
    const ny1 = insetNy[i];
    const den = nx0 * ny1 - ny0 * nx1;
    if (den * orient <= 1e-4) return null;
    const invDen = 1 / den;
    const mx = (ny1 - ny0) * invDen;
    const my = (nx0 - nx1) * invDen;
    out.push([open[i][0] + mx * d, open[i][1] + my * d]);
  }
  for (let i = 0; i < n; i += 1) {
    const a = out[i];
    const b = out[i + 1 < n ? i + 1 : 0];
    if ((b[0] - a[0]) * insetTx[i] + (b[1] - a[1]) * insetTy[i] <= 1e-4) return null;
  }
  return signedArea(out) * orient > 1e-3 ? out : null;
}

/** O(n) single-pass analytical convex inset producing BOTH F(d1) and Fhull(d2 <= d1) at once. */
export function insetConvexPair(open: readonly Vec2[], d1: number, d2: number, orient: number): { F: Vec2[]; Fhull: Vec2[] } | null {
  const n = open.length;
  if (n < 3 || n > 28) return null;
  for (let i = 0; i < n; i += 1) {
    const a = open[i];
    const b = open[i + 1 < n ? i + 1 : 0];
    const ex = b[0] - a[0];
    const ey = b[1] - a[1];
    const l = Math.sqrt(ex * ex + ey * ey);
    if (l < 1e-6) return null;
    const invL = 1 / l;
    const tx = ex * invL;
    const ty = ey * invL;
    insetTx[i] = tx;
    insetTy[i] = ty;
    insetNx[i] = -ty * orient;
    insetNy[i] = tx * orient;
  }
  const F: Vec2[] = [];
  for (let i = 0; i < n; i += 1) {
    const prev = i === 0 ? n - 1 : i - 1;
    const nx0 = insetNx[prev];
    const ny0 = insetNy[prev];
    const nx1 = insetNx[i];
    const ny1 = insetNy[i];
    const den = nx0 * ny1 - ny0 * nx1;
    if (den * orient <= 1e-4) return null;
    const invDen = 1 / den;
    const mx = (ny1 - ny0) * invDen;
    const my = (nx0 - nx1) * invDen;
    insetMx[i] = mx;
    insetMy[i] = my;
    F.push([open[i][0] + mx * d1, open[i][1] + my * d1]);
  }
  for (let i = 0; i < n; i += 1) {
    const a = F[i];
    const b = F[i + 1 < n ? i + 1 : 0];
    if ((b[0] - a[0]) * insetTx[i] + (b[1] - a[1]) * insetTy[i] <= 1e-4) return null;
  }
  if (signedArea(F) * orient <= 1e-3) return null;
  const Fhull: Vec2[] = [];
  for (let i = 0; i < n; i += 1) {
    Fhull.push([open[i][0] + insetMx[i] * d2, open[i][1] + insetMy[i] * d2]);
  }
  return { F, Fhull };
}

/** Exact erosion for convex polygons (conservative kernel-subset for mildly concave ones). */
export function insetPolygonByHalfPlanes(open: readonly Vec2[], d: number): Vec2[] {
  const n = open.length;
  if (n < 3) return [];
  const orient = signedArea(open) >= 0 ? 1 : -1;
  const fast = insetConvexPolyFast(open, d, orient);
  if (fast) return fast;
  let out: Vec2[] = open.slice();
  for (let i = 0; i < n && out.length >= 3; i += 1) {
    const a = open[i];
    const b = open[(i + 1) % n];
    const ex = b[0] - a[0];
    const ey = b[1] - a[1];
    const l = Math.hypot(ex, ey);
    if (l < 1e-6) continue;
    const nx = (-ey / l) * orient;
    const ny = (ex / l) * orient;
    out = clipPolyByHalfPlane(out, a[0] + nx * d, a[1] + ny * d, nx, ny);
  }
  return out.length >= 3 && Math.abs(signedArea(out)) > 1e-3 ? out : [];
}

/** Exact proper-crossing point (strict sign test, identical to the QA contract). */
export function smoothCatmullRomLocal(points: readonly Vec2[], subdivisions = 5): Vec2[] {
  if (points.length <= 2) return points.map((p) => [p[0], p[1]] as Vec2);
  const out: Vec2[] = [[points[0][0], points[0][1]]];
  const n = points.length;
  const steps = Math.max(2, Math.min(8, subdivisions));
  for (let i = 0; i < n - 1; i += 1) {
    const p0 = points[Math.max(0, i - 1)];
    const p1 = points[i];
    const p2 = points[i + 1];
    const p3 = points[Math.min(n - 1, i + 2)];
    for (let s = 1; s <= steps; s += 1) {
      const t = s / steps;
      const t2 = t * t;
      const t3 = t2 * t;
      const x =
        0.5 *
        (2 * p1[0] +
          (-p0[0] + p2[0]) * t +
          (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2 +
          (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * t3);
      const y =
        0.5 *
        (2 * p1[1] +
          (-p0[1] + p2[1]) * t +
          (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2 +
          (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3);
      if (Number.isFinite(x) && Number.isFinite(y)) out.push([x, y]);
    }
  }
  const last = points[n - 1];
  out[out.length - 1] = [last[0], last[1]];
  return out;
}

export function computeMonumentalOverlookDisks(
  points: readonly Vec2[],
  width: number,
  mpu: number,
): Array<{ center: Vec2; radius: number }> {
  const deckW = Math.max(6.5, Number.isFinite(width) ? width : 8);
  const smoothed = smoothCatmullRomLocal(points, 5);
  const totalLength = polylineLength(smoothed);
  if (totalLength < deckW * 2.2) return [];
  const unitScale = clamp(2.0 / Math.max(0.5, mpu), 0.34, 1.35);
  const halfWidth = Math.max(2.6, deckW * 0.5);
  const overlookRadius = Math.max(halfWidth * 0.56, Math.min(halfWidth * 1.15, 7.5 * unitScale + halfWidth * 0.45));
  const mid = samplePolylineAtT(smoothed, 0.5);
  return [-1, 1].map((side) => ({
    center: [
      mid.point[0] + mid.normal[0] * halfWidth * side,
      mid.point[1] + mid.normal[1] * halfWidth * side,
    ] as Vec2,
    radius: overlookRadius,
  }));
}

export function longestEdgeAngle(open: readonly Vec2[]): number {
  const n = open.length;
  if (n < 2) return 0;
  let bestL2 = -1;
  let bx = 1;
  let by = 0;
  let ax = open[n - 1][0];
  let ay = open[n - 1][1];
  for (let i = 0; i < n; i += 1) {
    const px = open[i][0];
    const py = open[i][1];
    const dx = px - ax;
    const dy = py - ay;
    const l2 = dx * dx + dy * dy;
    if (l2 > bestL2) {
      bestL2 = l2;
      bx = dx;
      by = dy;
    }
    ax = px;
    ay = py;
  }
  return bestL2 > 1e-12 ? Math.atan2(by, bx) : 0;
}

export function properCrossPoint(a: Vec2, b: Vec2, c: Vec2, d: Vec2): Vec2 | null {
  const abx = b[0] - a[0];
  const aby = b[1] - a[1];
  const d1 = abx * (c[1] - a[1]) - aby * (c[0] - a[0]);
  const d2 = abx * (d[1] - a[1]) - aby * (d[0] - a[0]);
  if (!((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0))) return null;
  const cdx = d[0] - c[0];
  const cdy = d[1] - c[1];
  const d3 = cdx * (a[1] - c[1]) - cdy * (a[0] - c[0]);
  const d4 = cdx * (b[1] - c[1]) - cdy * (b[0] - c[0]);
  if ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0)) {
    const t = d3 / (d3 - d4);
    return [a[0] + abx * t, a[1] + aby * t];
  }
  return null;
}

export const ROOF_PALETTES_BY_ZONE: Record<CityUrbanZoneArchetype, readonly string[]> = {
  slum_tenement: ['#9a8b7a', '#8e7f6f', '#a39482', '#877869', '#948575'],
  noble_wealthy: ['#c98a5b', '#be8155', '#d19568', '#b57a50', '#c38557'],
  commercial_bustling: ['#d4a359', '#c8964e', '#ddaf68', '#bf8c47', '#ce9c54'],
  royal_civic: ['#b85d43', '#ab533a', '#c2694f', '#a14b34', '#b2583f'],
  workshop_harbor: ['#7f8e8a', '#74837f', '#899894', '#6b7975', '#7a8985'],
  residential_middle: ['#b9a58c', '#ad9981', '#c3b098', '#a38f78', '#b39f86'],
};

interface BuildingTypeSpec {
  kind: StreetBlockKind;
  wMin: number;
  wMax: number;
  dMin: number;
  dMax: number;
}

interface ZoneBuildingProfile {
  spec: BuildingTypeSpec;
  altSpec: BuildingTypeSpec;
  blockInset: number;
  minGap: number;
  gapLo: number;
  gapHi: number;
  frontOffLo: number;
  frontOffHi: number;
  maxInnerRings: number;
  targetCoverage: number;
  allowCornerL: number;
  skewJitter: number;
  tier3Prob: number;
  tier2Prob: number;
}

function makeBuildingSpec(
  kind: StreetBlockKind,
  wMin: number,
  wMax: number,
  dMin: number,
  dMax: number,
): BuildingTypeSpec {
  return { kind, wMin, wMax, dMin, dMax };
}
makeBuildingSpec('residential', 0.5, 0.5, 0.5, 0.5);

const COTTAGE_SPEC: BuildingTypeSpec = makeBuildingSpec('residential', 11.0, 18.5, 9.0, 14.5);

function makeZoneProfile(p: ZoneBuildingProfile): ZoneBuildingProfile {
  return {
    spec: makeBuildingSpec(p.spec.kind, p.spec.wMin, p.spec.wMax, p.spec.dMin, p.spec.dMax),
    altSpec: makeBuildingSpec(p.altSpec.kind, p.altSpec.wMin, p.altSpec.wMax, p.altSpec.dMin, p.altSpec.dMax),
    blockInset: p.blockInset,
    minGap: p.minGap,
    gapLo: p.gapLo,
    gapHi: p.gapHi,
    frontOffLo: p.frontOffLo,
    frontOffHi: p.frontOffHi,
    maxInnerRings: p.maxInnerRings,
    targetCoverage: p.targetCoverage,
    allowCornerL: p.allowCornerL,
    skewJitter: p.skewJitter,
    tier3Prob: p.tier3Prob,
    tier2Prob: p.tier2Prob,
  };
}
makeZoneProfile({
  spec: COTTAGE_SPEC,
  altSpec: COTTAGE_SPEC,
  blockInset: 0.5,
  minGap: 0.5,
  gapLo: 0.5,
  gapHi: 0.5,
  frontOffLo: 0.5,
  frontOffHi: 0.5,
  maxInnerRings: 1,
  targetCoverage: 0.5,
  allowCornerL: 0.5,
  skewJitter: 0.5,
  tier3Prob: 0.5,
  tier2Prob: 0.5,
});

const ZONE_PROFILES: Record<CityUrbanZoneArchetype, ZoneBuildingProfile> = {
  slum_tenement: makeZoneProfile({
    spec: { kind: 'residential', wMin: 9.2, wMax: 11.4, dMin: 14.5, dMax: 18.2 },
    altSpec: { kind: 'residential', wMin: 8.8, wMax: 10.6, dMin: 13.0, dMax: 16.8 },
    blockInset: 0.03,
    minGap: 0.02,
    gapLo: 0.01,
    gapHi: 0.03,
    frontOffLo: 0.0,
    frontOffHi: 0.02,
    maxInnerRings: 2,
    targetCoverage: 0.96,
    allowCornerL: 0.08,
    skewJitter: 0.028,
    tier3Prob: 0.0,
    tier2Prob: 0.18,
  }),
  noble_wealthy: makeZoneProfile({
    spec: { kind: 'core', wMin: 30.0, wMax: 48.0, dMin: 24.5, dMax: 36.5 },
    altSpec: { kind: 'residential', wMin: 24.0, wMax: 38.0, dMin: 22.0, dMax: 32.5 },
    blockInset: 0.28,
    minGap: 0.36,
    gapLo: 0.35,
    gapHi: 0.72,
    frontOffLo: 0.12,
    frontOffHi: 0.34,
    maxInnerRings: 1,
    targetCoverage: 0.56,
    allowCornerL: 0.16,
    skewJitter: 0.0,
    tier3Prob: 0.50,
    tier2Prob: 0.95,
  }),
  commercial_bustling: makeZoneProfile({
    spec: { kind: 'commercial', wMin: 11.6, wMax: 16.2, dMin: 20.5, dMax: 27.6 },
    altSpec: { kind: 'commercial', wMin: 11.0, wMax: 15.2, dMin: 19.2, dMax: 25.5 },
    blockInset: 0.04,
    minGap: 0.02,
    gapLo: 0.02,
    gapHi: 0.05,
    frontOffLo: 0.0,
    frontOffHi: 0.02,
    maxInnerRings: 2,
    targetCoverage: 0.94,
    allowCornerL: 0.18,
    skewJitter: 0.0,
    tier3Prob: 0.26,
    tier2Prob: 0.84,
  }),
  royal_civic: makeZoneProfile({
    spec: { kind: 'core', wMin: 11.0, wMax: 15.6, dMin: 20.0, dMax: 27.5 },
    altSpec: { kind: 'core', wMin: 10.6, wMax: 14.4, dMin: 18.5, dMax: 24.5 },
    blockInset: 0.05,
    minGap: 0.03,
    gapLo: 0.02,
    gapHi: 0.06,
    frontOffLo: 0.01,
    frontOffHi: 0.02,
    maxInnerRings: 2,
    targetCoverage: 0.92,
    allowCornerL: 0.20,
    skewJitter: 0.0,
    tier3Prob: 0.58,
    tier2Prob: 0.95,
  }),
  workshop_harbor: makeZoneProfile({
    spec: { kind: 'workshop', wMin: 12.8, wMax: 17.8, dMin: 22.8, dMax: 31.8 },
    altSpec: { kind: 'dock', wMin: 12.2, wMax: 16.4, dMin: 21.4, dMax: 29.4 },
    blockInset: 0.06,
    minGap: 0.04,
    gapLo: 0.03,
    gapHi: 0.08,
    frontOffLo: 0.01,
    frontOffHi: 0.03,
    maxInnerRings: 2,
    targetCoverage: 0.84,
    allowCornerL: 0.16,
    skewJitter: 0.0,
    tier3Prob: 0.06,
    tier2Prob: 0.45,
  }),
  residential_middle: makeZoneProfile({
    spec: { kind: 'residential', wMin: 9.8, wMax: 13.8, dMin: 17.2, dMax: 22.4 },
    altSpec: { kind: 'residential', wMin: 9.4, wMax: 12.8, dMin: 15.8, dMax: 20.6 },
    blockInset: 0.04,
    minGap: 0.02,
    gapLo: 0.02,
    gapHi: 0.05,
    frontOffLo: 0.0,
    frontOffHi: 0.03,
    maxInnerRings: 2,
    targetCoverage: 0.90,
    allowCornerL: 0.16,
    skewJitter: 0.0,
    tier3Prob: 0.12,
    tier2Prob: 0.56,
  }),
};

function makeUShapePoly(
  cx: number,
  cy: number,
  w: number,
  d: number,
  wingW: number,
  wingD: number,
  angle: number,
): Vec2[] {
  const hw = w * 0.5;
  const hd = d * 0.5;
  const ww = Math.min(wingW, w * 0.34);
  const wd = Math.min(wingD, d * 0.48);
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const xL = -hw;
  const xR = hw;
  const xIL = -hw + ww;
  const xIR = hw - ww;
  const yT = -hd;
  const yB = hd;
  const yM = -hd + wd;
  return [
    [cx + xL * c - yT * s, cy + xL * s + yT * c],
    [cx + xR * c - yT * s, cy + xR * s + yT * c],
    [cx + xR * c - yB * s, cy + xR * s + yB * c],
    [cx + xIR * c - yB * s, cy + xIR * s + yB * c],
    [cx + xIR * c - yM * s, cy + xIR * s + yM * c],
    [cx + xIL * c - yM * s, cy + xIL * s + yM * c],
    [cx + xIL * c - yB * s, cy + xIL * s + yB * c],
    [cx + xL * c - yB * s, cy + xL * s + yB * c],
  ];
}

function makeLShapeManorPoly(
  cx: number,
  cy: number,
  w: number,
  d: number,
  wingW: number,
  wingD: number,
  angle: number,
): Vec2[] {
  const hw = w * 0.5;
  const hd = d * 0.5;
  const ww = Math.min(wingW, w * 0.46);
  const wd = Math.min(wingD, d * 0.52);
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const xL = -hw;
  const xR = hw;
  const xI = -hw + ww;
  const yT = -hd;
  const yB = hd;
  const yM = -hd + wd;
  return [
    [cx + xL * c - yT * s, cy + xL * s + yT * c],
    [cx + xR * c - yT * s, cy + xR * s + yT * c],
    [cx + xR * c - yM * s, cy + xR * s + yM * c],
    [cx + xI * c - yM * s, cy + xI * s + yM * c],
    [cx + xI * c - yB * s, cy + xI * s + yB * c],
    [cx + xL * c - yB * s, cy + xL * s + yB * c],
  ];
}

interface UrbanFrontRoadSeg {
  a: Vec2;
  b: Vec2;
  ax: number;
  ay: number;
  bx: number;
  by: number;
  dx: number;
  dy: number;
  l2: number;
  halfW: number;
  tx: number;
  ty: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  box: BBox4;
}

export interface BuildingCtx {
  waterCaches: PolyCache[];
  wtrMinX: number;
  wtrMinY: number;
  wtrMaxX: number;
  wtrMaxY: number;
  walls: Array<{
    a: Vec2;
    b: Vec2;
    ax: number;
    ay: number;
    bx: number;
    by: number;
    dx: number;
    dy: number;
    l2: number;
    buf: number;
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
    box: BBox4;
  }>;
  wallGrid: FlatSpatialGrid<number>;
  landmarks: Array<{ open: Vec2[]; box: BBox4 }>;
  lmGrid: FlatSpatialGrid<number>;
  visitL: Int32Array;
  lmMinX: number;
  lmMinY: number;
  lmMaxX: number;
  lmMaxY: number;
  roads: Array<{
    a: Vec2;
    b: Vec2;
    ax: number;
    ay: number;
    bx: number;
    by: number;
    dx: number;
    dy: number;
    nx: number;
    ny: number;
    l2: number;
    half: number;
    rawHalf: number;
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
    box: BBox4;
  }>;
  roadGrid: FlatSpatialGrid<number>;
  urbanRoads: UrbanFrontRoadSeg[];
  urbanRoadGrid: FlatSpatialGrid<number>;
  moats: Array<{
    outer: Vec2[];
    outerClosed: Vec2[];
    outerCache: PolyCache;
    inner: Vec2[] | null;
    innerClosed: Vec2[] | null;
    innerCache: PolyCache | null;
    box: BBox4;
    innerCx: number;
    innerCy: number;
    innerSafeRadSq: number;
  }>;
  visitW: Int32Array;
  visitR: Int32Array;
  visitU: Int32Array;
  stamp: { v: number };
}

function isPolyStreetFronted(
  poly: readonly Vec2[],
  localUrbanRoads: readonly UrbanFrontRoadSeg[],
  maxFactor = 1.30,
  cxIn?: number,
  cyIn?: number,
  minSideIn = 0,
  diagIn = 0,
): boolean {
  const n = localUrbanRoads.length;
  if (n === 0) return true;
  let cx: number;
  let cy: number;
  if (cxIn !== undefined && cyIn !== undefined && poly.length === 4) {
    cx = cxIn;
    cy = cyIn;
  } else {
    const c = polygonCentroid(poly);
    cx = c[0];
    cy = c[1];
  }
  const hasBounds = minSideIn > 0 && diagIn > 0;
  const earlyAcceptD = hasBounds ? maxFactor * minSideIn : -1;
  let bestEdgeD = hasBounds ? maxFactor * diagIn + 1e-4 : Infinity;
  let foundAny = false;
  let bestTx = 1;
  let bestTy = 0;
  for (let i = 0; i < n; i += 1) {
    const r = localUrbanRoads[i];
    const hw = r.halfW;
    const cap = bestEdgeD + hw;
    if (cx < r.minX - cap || cx > r.maxX + cap || cy < r.minY - cap || cy > r.maxY + cap) {
      continue;
    }
    const rax = r.ax;
    const ray = r.ay;
    const rdx = r.dx;
    const rdy = r.dy;
    const rl2 = r.l2;
    let ru = rl2 > 1e-12 ? ((cx - rax) * rdx + (cy - ray) * rdy) / rl2 : 0;
    if (ru < 0) ru = 0;
    else if (ru > 1) ru = 1;
    const rqx = cx - (rax + rdx * ru);
    const rqy = cy - (ray + rdy * ru);
    const d2 = rqx * rqx + rqy * rqy;
    if (d2 >= cap * cap) continue;
    const d = Math.sqrt(d2);
    const ed = d > hw ? d - hw : 0;
    if (ed <= earlyAcceptD) return true;
    if (ed < bestEdgeD) {
      bestEdgeD = ed;
      bestTx = r.tx;
      bestTy = r.ty;
      foundAny = true;
      if (ed === 0) break;
    }
  }
  if (!foundAny) return false;
  const nx = -bestTy;
  const ny = bestTx;
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < poly.length; i += 1) {
    const p = poly[i][0] * nx + poly[i][1] * ny;
    if (p < lo) lo = p;
    if (p > hi) hi = p;
  }
  const eaveDepthU = Math.max(0, hi - lo);
  return bestEdgeD <= maxFactor * eaveDepthU;
}

export const buildingCtxCache = new WeakMap<
  StreetLayoutScene,
  { ctx: BuildingCtx; sig: string; hasUrbanRoads: boolean; gw: number; gh: number }
>();

function populateBuildingCtxUrbanRoads(layout: StreetLayoutScene, gw: number, gh: number, ctx: BuildingCtx): void {
  const urbanRoads: UrbanFrontRoadSeg[] = [];
  const urbanRoadGrid = new FlatSpatialGrid<number>(gw, gh, 36);
  const streets = layout.streets;
  for (let si = 0; si < streets.length; si += 1) {
    const st = streets[si];
    const pts = st.points;
    if (pts.length < 2) continue;
    if (Boolean(st.elevated) || st.style === 'monumental_bridge' || st.style === 'viaduct') continue;
    const kind = st.kind;
    if (kind !== 'arterial' && kind !== 'street' && kind !== 'alley' && kind !== 'passage') continue;
    const id = st.id;
    if (id.startsWith('st-ext-') || id.startsWith('st-rail-ext-')) continue;
    const rawHalfW = st.width * 0.5;
    for (let k = 1; k < pts.length; k += 1) {
      const a = pts[k - 1];
      const b = pts[k];
      const ax = a[0];
      const ay = a[1];
      const bx = b[0];
      const by = b[1];
      const dx = bx - ax;
      const dy = by - ay;
      const l2 = dx * dx + dy * dy;
      const len = Math.sqrt(l2);
      if (len > 1e-6) {
        const minX = ax < bx ? ax : bx;
        const maxX = ax > bx ? ax : bx;
        const minY = ay < by ? ay : by;
        const maxY = ay > by ? ay : by;
        const box: BBox4 = { minX, minY, maxX, maxY };
        const uIdx = urbanRoads.length;
        urbanRoads.push({
          a,
          b,
          ax,
          ay,
          bx,
          by,
          dx,
          dy,
          l2,
          halfW: rawHalfW,
          tx: dx / len,
          ty: dy / len,
          minX,
          minY,
          maxX,
          maxY,
          box,
        });
        urbanRoadGrid.insert(
          minX - rawHalfW - 2,
          minY - rawHalfW - 2,
          maxX + rawHalfW + 2,
          maxY + rawHalfW + 2,
          uIdx,
        );
      }
    }
  }
  ctx.urbanRoads = urbanRoads;
  ctx.urbanRoadGrid = urbanRoadGrid;
  ctx.visitU = new Int32Array(Math.max(1, urbanRoads.length));
}

function buildBuildingCtx(layout: StreetLayoutScene, mpu: number, needUrbanRoads = true): BuildingCtx {
  const sig = `${layout.morphology ?? ''}|${(layout as SynthLayoutLike).morphologySubtype ?? ''}|${layout.streets.length}|${layout.junctions?.length ?? 0}|${layout.walls?.length ?? 0}|${layout.landmarks?.length ?? 0}|${layout.waterFeatures.length}|${layout.blocks.length}|${mpu}`;
  const cached = buildingCtxCache.get(layout);
  if (cached && cached.sig === sig) {
    if (needUrbanRoads && !cached.hasUrbanRoads) {
      populateBuildingCtxUrbanRoads(layout, cached.gw, cached.gh, cached.ctx);
      cached.hasUrbanRoads = true;
    }
    return cached.ctx;
  }
  let maxX: number = DEFAULT_COORDINATE_WIDTH;
  let maxY: number = DEFAULT_COORDINATE_HEIGHT;
  for (const blk of layout.blocks) {
    for (const p of blk.polygon) {
      if (p[0] > maxX) maxX = p[0];
      if (p[1] > maxY) maxY = p[1];
    }
  }
  const gw = Math.ceil(maxX + 64);
  const gh = Math.ceil(maxY + 64);
  const wallsList = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  const patrol = mToUClamped(14, mpu, 4.5, 9.0);
  const walls: BuildingCtx['walls'] = [];
  const wallGrid = new FlatSpatialGrid<number>(gw, gh, 24);
  for (const w of wallsList) {
    const lines = w.segments && w.segments.length > 0 ? w.segments : [closeRing(stripClosingDuplicate(w.outerRing))];
    const buf = w.thickness * 0.5 + patrol;
    for (const line of lines) {
      for (let k = 1; k < line.length; k += 1) {
        const a = line[k - 1];
        const b = line[k];
        const ax = a[0];
        const ay = a[1];
        const bx = b[0];
        const by = b[1];
        const dx = bx - ax;
        const dy = by - ay;
        const l2 = dx * dx + dy * dy;
        const minX = ax < bx ? ax : bx;
        const maxX = ax > bx ? ax : bx;
        const minY = ay < by ? ay : by;
        const maxY = ay > by ? ay : by;
        const box: BBox4 = { minX, minY, maxX, maxY };
        walls.push({ a, b, ax, ay, bx, by, dx, dy, l2, buf, minX, minY, maxX, maxY, box });
        wallGrid.insert(minX - buf, minY - buf, maxX + buf, maxY + buf, walls.length - 1);
      }
    }
  }
  const roads: BuildingCtx['roads'] = [];
  const roadGrid = new FlatSpatialGrid<number>(gw, gh, 20);
  const urbanRoads: UrbanFrontRoadSeg[] = [];
  const urbanRoadGrid = new FlatSpatialGrid<number>(needUrbanRoads ? gw : 1, needUrbanRoads ? gh : 1, 36);
  for (const st of layout.streets) {
    if (st.points.length < 2) continue;
    const isElevatedMon = Boolean(st.elevated) || st.style === 'monumental_bridge' || st.style === 'viaduct';
    const margin =
      st.kind === 'arterial'
        ? 1.51
        : st.kind === 'passage'
          ? 0.31
          : 0.86;
    const half = isElevatedMon ? Math.max(6.5, st.width) * 0.5 + 3.0 : st.width * 0.5 + margin;
    const isUrbanFront =
      needUrbanRoads &&
      !isElevatedMon &&
      !st.id.startsWith('st-ext-') &&
      !st.id.startsWith('st-rail-ext-') &&
      (st.kind === 'arterial' || st.kind === 'street' || st.kind === 'alley' || st.kind === 'passage');
    const rawHalfW = st.width * 0.5;
    for (let k = 1; k < st.points.length; k += 1) {
      const a = st.points[k - 1];
      const b = st.points[k];
      const ax = a[0];
      const ay = a[1];
      const bx = b[0];
      const by = b[1];
      const dx = bx - ax;
      const dy = by - ay;
      const l2 = dx * dx + dy * dy;
      const len = Math.sqrt(l2);
      const invLen = len > 1e-6 ? 1 / len : 0;
      const rNx = -dy * invLen;
      const rNy = dx * invLen;
      const minX = ax < bx ? ax : bx;
      const maxX = ax > bx ? ax : bx;
      const minY = ay < by ? ay : by;
      const maxY = ay > by ? ay : by;
      const box: BBox4 = { minX, minY, maxX, maxY };
      roads.push({ a, b, ax, ay, bx, by, dx, dy, nx: rNx, ny: rNy, l2, half, rawHalf: rawHalfW, minX, minY, maxX, maxY, box });
      roadGrid.insert(minX - half - 1, minY - half - 1, maxX + half + 1, maxY + half + 1, roads.length - 1);
      if (isUrbanFront) {
        if (len > 1e-6) {
          const uIdx = urbanRoads.length;
          urbanRoads.push({
            a,
            b,
            ax,
            ay,
            bx,
            by,
            dx,
            dy,
            l2,
            halfW: rawHalfW,
            tx: dx / len,
            ty: dy / len,
            minX,
            minY,
            maxX,
            maxY,
            box,
          });
          urbanRoadGrid.insert(
            minX - rawHalfW - 2,
            minY - rawHalfW - 2,
            maxX + rawHalfW + 2,
            maxY + rawHalfW + 2,
            uIdx,
          );
        }
      }
    }
  }
  // Protect junction fillet disks where a wider street snaps near a narrower street/passage node.
  for (const j of layout.junctions ?? []) {
    if (!j.position || j.maxHalfWidth <= 0) continue;
    const jx = j.position[0];
    const jy = j.position[1];
    const half = j.maxHalfWidth + Math.min(j.maxHalfWidth * 0.25, 0.3);
    const pt: Vec2 = [jx, jy];
    const box: BBox4 = { minX: jx, minY: jy, maxX: jx, maxY: jy };
    roads.push({
      a: pt,
      b: pt,
      ax: jx,
      ay: jy,
      bx: jx,
      by: jy,
      dx: 0,
      dy: 0,
      nx: 0,
      ny: 0,
      l2: 0,
      half,
      rawHalf: j.maxHalfWidth,
      minX: jx,
      minY: jy,
      maxX: jx,
      maxY: jy,
      box,
    });
    roadGrid.insert(jx - half - 1, jy - half - 1, jx + half + 1, jy + half + 1, roads.length - 1);
  }
  const landmarks: BuildingCtx['landmarks'] = [];
  for (const lm of layout.landmarks ?? []) {
    for (const part of [lm.footprint, ...(lm.wings ?? [])]) {
      const open = stripClosingDuplicate(part);
      if (open.length >= 3) landmarks.push({ open, box: bboxOfPts(open) });
    }
  }
  // Include monumental bridge semicircular overlook balconies so roofs never clip under protruding balconies
  for (const st of layout.streets) {
    const isElevatedMon = Boolean(st.elevated) || st.style === 'monumental_bridge' || st.style === 'viaduct';
    if (!isElevatedMon || st.points.length < 2) continue;
    for (const dk of computeMonumentalOverlookDisks(st.points, st.width, mpu)) {
      const oct: Vec2[] = [];
      const r = dk.radius + 0.8;
      for (let oi = 0; oi < 8; oi += 1) {
        const a = (oi / 8) * Math.PI * 2;
        oct.push([dk.center[0] + Math.cos(a) * r, dk.center[1] + Math.sin(a) * r]);
      }
      landmarks.push({ open: oct, box: bboxOfPts(oct) });
    }
  }
  const moats: BuildingCtx['moats'] = [];
  for (const w of wallsList) {
    if (!w.hasMoat || !w.moatOuterRing) continue;
    const outer = stripClosingDuplicate(w.moatOuterRing);
    const inner = w.moatInnerRing ? stripClosingDuplicate(w.moatInnerRing) : null;
    let innerCx = 0;
    let innerCy = 0;
    let innerSafeRadSq = -1;
    if (inner && inner.length >= 3) {
      const ic = polygonCentroid(inner);
      innerCx = ic[0];
      innerCy = ic[1];
      if (pointInOpenPolyXY(innerCx, innerCy, inner)) {
        const minR = minDistToOpenRing(innerCx, innerCy, inner) - 2.6;
        if (minR > 0) innerSafeRadSq = minR * minR;
      }
    }
    const outerCache = buildPolyCache(outer);
    const innerCache = inner && inner.length >= 3 ? buildPolyCache(inner) : null;
    moats.push({
      outer,
      outerClosed: [...outer, outer[0]],
      outerCache,
      inner,
      innerClosed: inner ? [...inner, inner[0]] : null,
      innerCache,
      box: bboxOfPts(outer),
      innerCx,
      innerCy,
      innerSafeRadSq,
    });
  }
  const waterCaches = layout.waterFeatures.map((wf) => buildPolyCache(wf.polygon));
  let wtrMinX = Infinity;
  let wtrMinY = Infinity;
  let wtrMaxX = -Infinity;
  let wtrMaxY = -Infinity;
  for (let i = 0; i < waterCaches.length; i += 1) {
    const wc = waterCaches[i];
    if (wc.minX < wtrMinX) wtrMinX = wc.minX;
    if (wc.maxX > wtrMaxX) wtrMaxX = wc.maxX;
    if (wc.minY < wtrMinY) wtrMinY = wc.minY;
    if (wc.maxY > wtrMaxY) wtrMaxY = wc.maxY;
  }
  const lmGrid = new FlatSpatialGrid<number>(gw, gh, 64);
  let lmMinX = Infinity;
  let lmMinY = Infinity;
  let lmMaxX = -Infinity;
  let lmMaxY = -Infinity;
  for (let i = 0; i < landmarks.length; i += 1) {
    const lb = landmarks[i].box;
    if (lb.minX < lmMinX) lmMinX = lb.minX;
    if (lb.maxX > lmMaxX) lmMaxX = lb.maxX;
    if (lb.minY < lmMinY) lmMinY = lb.minY;
    if (lb.maxY > lmMaxY) lmMaxY = lb.maxY;
    lmGrid.insert(lb.minX - 4, lb.minY - 4, lb.maxX + 4, lb.maxY + 4, i);
  }
  const outCtx: BuildingCtx = {
    waterCaches,
    wtrMinX,
    wtrMinY,
    wtrMaxX,
    wtrMaxY,
    walls,
    wallGrid,
    landmarks,
    lmGrid,
    visitL: new Int32Array(Math.max(1, landmarks.length)),
    lmMinX,
    lmMinY,
    lmMaxX,
    lmMaxY,
    roads,
    roadGrid,
    urbanRoads,
    urbanRoadGrid,
    moats,
    visitW: new Int32Array(Math.max(1, walls.length)),
    visitR: new Int32Array(Math.max(1, roads.length)),
    visitU: new Int32Array(Math.max(1, urbanRoads.length)),
    stamp: { v: 0 },
  };
  buildingCtxCache.set(layout, { ctx: outCtx, sig, hasUrbanRoads: needUrbanRoads, gw, gh });
  return outCtx;
}

const EMPTY_WALLS: BuildingCtx['walls'] = [];

interface BlockClearScope {
  skipWater: boolean;
  walls: BuildingCtx['walls'];
  skipMoat: boolean;
  landmarks: BuildingCtx['landmarks'];
  roads: BuildingCtx['roads'];
}

/** Exact polygon clearance vs water, wall patrol band, landmarks (+3.5u), moats and road corridors. */
function buildingIsClear(
  poly: readonly Vec2[],
  ctx: BuildingCtx,
  scope: BlockClearScope,
  bbIn?: BBox4,
  cxIn?: number,
  cyIn?: number,
  radIn?: number,
): boolean {
  const bb = bbIn ?? bboxOfPts(poly);
  const cx = cxIn ?? (bb.minX + bb.maxX) * 0.5;
  const cy = cyIn ?? (bb.minY + bb.maxY) * 0.5;
  const rad = radIn ?? Math.hypot(bb.maxX - cx, bb.maxY - cy);
  if (!scope.skipWater && ctx.waterCaches.length > 0 && polyHitsWater(poly, ctx.waterCaches, 1.0)) return false;
  const scopeWalls = scope.walls;
  for (let i = 0; i < scopeWalls.length; i += 1) {
    const w = scopeWalls[i];
    const buf = w.buf;
    if (bb.maxX + buf < w.minX || bb.minX - buf > w.maxX || bb.maxY + buf < w.minY || bb.minY - buf > w.maxY) {
      continue;
    }
    const need = rad + buf;
    const wax = w.ax;
    const way = w.ay;
    const wdx = w.dx;
    const wdy = w.dy;
    const wl2 = w.l2;
    let wu = wl2 > 1e-12 ? ((cx - wax) * wdx + (cy - way) * wdy) / wl2 : 0;
    if (wu < 0) wu = 0;
    else if (wu > 1) wu = 1;
    const wqx = cx - (wax + wdx * wu);
    const wqy = cy - (way + wdy * wu);
    if (wqx * wqx + wqy * wqy >= need * need) continue;
    if (polySegCloserThan(poly, wax, way, w.bx, w.by, buf, bb.minX, bb.minY, bb.maxX, bb.maxY)) return false;
  }
  for (let i = 0; i < scope.landmarks.length; i += 1) {
    const lm = scope.landmarks[i];
    if (bboxGap4(bb, lm.box) >= 3.6) continue;
    if (polyPolyCloserThan(poly, lm.open, 3.5)) return false;
  }
  if (!scope.skipMoat) {
    for (const m of ctx.moats) {
      if (bboxGap4(bb, m.box) > 2) continue;
      for (const p of poly) {
        if (pointInOpenPolyXY(p[0], p[1], m.outer) && !(m.inner && pointInOpenPolyXY(p[0], p[1], m.inner))) return false;
      }
      if (polyPolylineCloserThan(poly, m.outerClosed, 1.5)) return false;
      if (m.innerClosed && polyPolylineCloserThan(poly, m.innerClosed, 1.5)) return false;
    }
  }
  const scopeRoads = scope.roads;
  for (let i = 0; i < scopeRoads.length; i += 1) {
    const r = scopeRoads[i];
    const lim = r.half + 0.02;
    if (bb.maxX + lim < r.minX || bb.minX - lim > r.maxX || bb.maxY + lim < r.minY || bb.minY - lim > r.maxY) {
      continue;
    }
    const need = rad + lim;
    const rax = r.ax;
    const ray = r.ay;
    const rdx = r.dx;
    const rdy = r.dy;
    const rl2 = r.l2;
    let ru = rl2 > 1e-12 ? ((cx - rax) * rdx + (cy - ray) * rdy) / rl2 : 0;
    if (ru < 0) ru = 0;
    else if (ru > 1) ru = 1;
    const rqx = cx - (rax + rdx * ru);
    const rqy = cy - (ray + rdy * ru);
    if (rqx * rqx + rqy * rqy >= need * need) continue;
    if (polySegCloserThan(poly, rax, ray, r.bx, r.by, lim, bb.minX, bb.minY, bb.maxX, bb.maxY)) return false;
  }
  return true;
}

const TWO_PI = Math.PI * 2;
function normalizeAngle(a: number): number {
  let x = a;
  if (x > Math.PI || x <= -Math.PI) {
    x = (((x + Math.PI) % TWO_PI) + TWO_PI) % TWO_PI - Math.PI;
    if (x <= -Math.PI) x += TWO_PI;
  }
  return x;
}

function isSimplePoly(poly: readonly Vec2[]): boolean {
  const n = poly.length;
  if (n < 3) return false;
  for (let i = 0; i < n; i += 1) {
    const a = poly[i];
    const b = poly[(i + 1) % n];
    if (dist(a, b) < 1e-4) return false;
    for (let j = i + 2; j < n; j += 1) {
      if (i === 0 && j === n - 1) continue;
      if (properCrossPoint(a, b, poly[j], poly[(j + 1) % n]) !== null) return false;
    }
  }
  return Math.abs(signedArea(poly)) > 1e-3;
}

/**
 * Packs zone-differentiated enclosed 3–4 sided siheyuan courtyard compounds inside orthogonal
 * `imperial_grid` wards:
 * - `royal_civic`: grand ceremonial 1×1 / 2×1 multi-tier courtyard halls
 * - `noble_wealthy`: single spacious garden-estate siheyuan compound (low density, wide halls >= 26m)
 * - `commercial_bustling`: dense 2×2 merchant courtyard blocks
 * - `workshop_harbor`: long craft & storage halls flanking wide open work yards
 * - `residential_middle`: classic 2×2 / 2×1 / 1×2 enclosed siheyuan courtyard compounds
 * - `slum_tenement`: returns [] to fall through to dense narrow tenement shack packing
 */
function siheyuanSideMaxRoadDist(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  localUrbanRoads: readonly UrbanFrontRoadSeg[],
): number {
  if (localUrbanRoads.length === 0) return 0;
  minUrbanRoadDistFast((ax + bx) * 0.5, (ay + by) * 0.5, localUrbanRoads);
  if (lastBestUrbanIdx < 0) return Infinity;
  const r0 = localUrbanRoads[lastBestUrbanIdx];
  const dA = Math.sqrt(pointToSegDistSq(ax, ay, r0.a[0], r0.a[1], r0.b[0], r0.b[1])) - r0.halfW;
  const dB = Math.sqrt(pointToSegDistSq(bx, by, r0.a[0], r0.a[1], r0.b[0], r0.b[1])) - r0.halfW;
  const m = dA > dB ? dA : dB;
  return m > 0 ? m : 0;
}

function packSiheyuanBlock(
  blk: StreetBlockZone,
  zone: CityUrbanZoneArchetype,
  role: CityLandmarkRingHint,
  dn: number,
  mpu: number,
  rng: Prng,
  ctx: BuildingCtx,
  scope: BlockClearScope,
  localUrbanRoads: readonly UrbanFrontRoadSeg[],
  Fc: PolyCache,
  F: readonly Vec2[],
  cap: number,
  idPrefix: string,
  maxEmit = Infinity,
): StreetBuildingFootprint[] {
  if (zone === 'slum_tenement') return [];
  const effCap = Math.min(cap, maxEmit);
  if (effCap <= 0) return [];

  const bb = bboxOfPts(F);
  const bW = bb.maxX - bb.minX;
  const bH = bb.maxY - bb.minY;
  const palette = ROOF_PALETTES_BY_ZONE[zone];
  const out: StreetBuildingFootprint[] = [];
  let placedLen = 0;
  const SEAM = 0.11;
  const scopeEmpty =
    scope.skipWater &&
    scope.walls.length === 0 &&
    scope.skipMoat &&
    scope.landmarks.length === 0 &&
    scope.roads.length === 0;
  const sQuad = packScratchQuad;
  const sBB = packCandBB;

  const isNoble = zone === 'noble_wealthy';
  const isWorkshop = zone === 'workshop_harbor';
  const isRoyal = zone === 'royal_civic';

  // Keep compact wards cohesive so inner halls fit cleanly (2×1/1×2 when >= 96m, 1×1 + cross-hall on smaller wards)
  const minCellW = isNoble ? bW * 0.95 : 96 / mpu;
  const minCellH = isNoble ? bH * 0.95 : 96 / mpu;
  const maxCols = isNoble ? 1 : 2;
  const maxRows = isNoble ? 1 : 2;
  const nCols = Math.max(1, Math.min(maxCols, Math.floor(bW / Math.max(1, minCellW))));
  const nRows = Math.max(1, Math.min(maxRows, Math.floor(bH / Math.max(1, minCellH))));
  const lane = isNoble ? 0 : 0.7;
  const pad = isNoble ? Math.min(1.6, Math.min(bW, bH) * 0.08) : 0;
  const effW = bW - pad * 2;
  const effH = bH - pad * 2;
  const cellW = (effW - lane * (nCols - 1)) / nCols;
  const cellH = (effH - lane * (nRows - 1)) / nRows;
  if (cellW < 6.0 || cellH < 6.0) return [];

  const fcOpen = Fc.open;
  const fcIsAabb =
    fcOpen.length === 4 &&
    Math.abs(signedArea(fcOpen)) >= (Fc.maxX - Fc.minX) * (Fc.maxY - Fc.minY) * 0.9995;
  const hasUrbanRoads = localUrbanRoads.length > 0;
  const perimX0 = bb.minX + pad;
  const perimX1 = bb.maxX - pad;
  const perimY0 = bb.minY + pad;
  const perimY1 = bb.maxY - pad;
  const dNorth = hasUrbanRoads ? siheyuanSideMaxRoadDist(perimX0, perimY0, perimX1, perimY0, localUrbanRoads) : 0;
  const dSouth = hasUrbanRoads ? siheyuanSideMaxRoadDist(perimX0, perimY1, perimX1, perimY1, localUrbanRoads) : 0;
  const dWest = hasUrbanRoads ? siheyuanSideMaxRoadDist(perimX0, perimY0, perimX0, perimY1, localUrbanRoads) : 0;
  const dEast = hasUrbanRoads ? siheyuanSideMaxRoadDist(perimX1, perimY0, perimX1, perimY1, localUrbanRoads) : 0;

  const targetBayU =
    (zone === 'residential_middle'
      ? 14.5
      : zone === 'commercial_bustling'
        ? 17.5
        : zone === 'royal_civic'
          ? 20.5
          : zone === 'workshop_harbor'
            ? 22.0
            : 28.0) / mpu;

  const commit = (
    poly: Vec2[],
    kind: StreetBlockKind,
    ridge: number,
    heightTier: 1 | 2 | 3,
    checkSimple: boolean,
    requireFronted = true,
    isAabb = false,
  ): boolean => {
    if (out.length >= maxEmit) return false;
    const nPoly = poly.length;
    let minX: number;
    let maxX: number;
    let minY: number;
    let maxY: number;
    if (isAabb) {
      minX = poly[0][0];
      maxX = poly[2][0];
      minY = poly[0][1];
      maxY = poly[2][1];
    } else {
      minX = poly[0][0];
      maxX = minX;
      minY = poly[0][1];
      maxY = minY;
      for (let i = 1; i < nPoly; i += 1) {
        const px = poly[i][0];
        const py = poly[i][1];
        if (px < minX) minX = px;
        else if (px > maxX) maxX = px;
        if (py < minY) minY = py;
        else if (py > maxY) maxY = py;
      }
    }
    if (minX < Fc.minX || maxX > Fc.maxX || minY < Fc.minY || maxY > Fc.maxY) return false;
    if (checkSimple && !isSimplePoly(poly)) return false;
    let minSide = 0;
    let diagLen = 0;
    if (nPoly === 4) {
      const ew = isAabb ? maxX - minX : dist(poly[0], poly[1]);
      const eh = isAabb ? maxY - minY : dist(poly[1], poly[2]);
      const minE = ew < eh ? ew : eh;
      const maxE = ew > eh ? ew : eh;
      if (minE * mpu < 5.0 || maxE > 3.75 * minE) return false;
      const maxLenM = isNoble ? 48 : isWorkshop ? 44 : isRoyal ? 56 : dn < 0.48 ? 46 : 40;
      if (maxE * mpu > maxLenM) return false;
      minSide = minE;
      diagLen = isAabb ? Math.sqrt(ew * ew + eh * eh) : 0;
    }
    if (!fcIsAabb) {
      for (let i = 0; i < nPoly; i += 1) {
        if (!pointInOpenPolyXY(poly[i][0], poly[i][1], fcOpen)) return false;
      }
    }
    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;
    for (let i = 0; i < placedLen; i += 1) {
      const dx = minX > plMaxX[i] ? minX - plMaxX[i] : plMinX[i] > maxX ? plMinX[i] - maxX : 0;
      if (dx >= 0.08) continue;
      const dy = minY > plMaxY[i] ? minY - plMaxY[i] : plMinY[i] > maxY ? plMinY[i] - maxY : 0;
      if (dy >= 0.08) continue;
      if (isAabb && plHw[i] > 0) {
        if (dx * dx + dy * dy < 0.0064) return false;
      } else {
        const qPoly =
          plHw[i] > 0
            ? [
                [plMinX[i], plMinY[i]] as Vec2,
                [plMaxX[i], plMinY[i]] as Vec2,
                [plMaxX[i], plMaxY[i]] as Vec2,
                [plMinX[i], plMaxY[i]] as Vec2,
              ]
            : plPoly[i];
        if (polyPolyCloserThan(poly, qPoly, 0.08)) return false;
      }
    }
    if (requireFronted && hasUrbanRoads) {
      let fastFrontOk = false;
      if (isAabb) {
        const lim = 1.30 * minSide;
        if (
          (Math.abs(minY - perimY0) < 0.05 && dNorth + (maxY - minY) * 0.5 <= lim) ||
          (Math.abs(maxY - perimY1) < 0.05 && dSouth + (maxY - minY) * 0.5 <= lim) ||
          (Math.abs(minX - perimX0) < 0.05 && dWest + (maxX - minX) * 0.5 <= lim) ||
          (Math.abs(maxX - perimX1) < 0.05 && dEast + (maxX - minX) * 0.5 <= lim)
        ) {
          fastFrontOk = true;
        }
      }
      if (!fastFrontOk && !isPolyStreetFronted(poly, localUrbanRoads, 1.32, cx, cy, minSide, diagLen)) return false;
    }
    if (!scopeEmpty) {
      sBB.minX = minX;
      sBB.minY = minY;
      sBB.maxX = maxX;
      sBB.maxY = maxY;
      const rad = Math.sqrt((maxX - cx) * (maxX - cx) + (maxY - cy) * (maxY - cy));
      if (!buildingIsClear(poly, ctx, scope, sBB, cx, cy, rad)) return false;
    }
    if (placedLen >= plCap) growPlacedPool(placedLen + 1);
    plMinX[placedLen] = minX;
    plMaxX[placedLen] = maxX;
    plMinY[placedLen] = minY;
    plMaxY[placedLen] = maxY;
    plHw[placedLen] = isAabb ? 1 : 0;
    if (!isAabb) {
      plPoly[placedLen] =
        poly === sQuad
          ? [
              [poly[0][0], poly[0][1]],
              [poly[1][0], poly[1][1]],
              [poly[2][0], poly[2][1]],
              [poly[3][0], poly[3][1]],
            ]
          : poly;
    } else {
      plPoly[placedLen] = EMPTY_POLY;
    }
    placedLen += 1;
    const closedPoly: Vec2[] = [];
    for (let i = 0; i < nPoly; i += 1) {
      closedPoly.push([r2(poly[i][0]), r2(poly[i][1])]);
    }
    closedPoly.push(closedPoly[0]);
    out.push(
      enrichBuildingStyle(
        {
          id: `${idPrefix}-${blk.id}-${out.length}`,
          polygon: closedPoly,
          kind,
          roofColor: palette[rng.nextInt(0, palette.length - 1)],
          heightTier,
          ringRole: role,
          ridgeAngle: r2(normalizeAngle(ridge)),
          zoneArchetype: zone,
        },
        'imperial_grid',
        zone,
        heightTier,
        rng,
      ),
    );
    return true;
  };

  const commitAabb = (
    x0: number,
    x1: number,
    y0: number,
    y1: number,
    kind: StreetBlockKind,
    ridge: number,
    tier: 1 | 2 | 3,
    requireFronted = true,
  ): boolean => {
    sQuad[0][0] = x0;
    sQuad[0][1] = y0;
    sQuad[1][0] = x1;
    sQuad[1][1] = y0;
    sQuad[2][0] = x1;
    sQuad[2][1] = y1;
    sQuad[3][0] = x0;
    sQuad[3][1] = y1;
    return commit(sQuad, kind, ridge, tier, false, requireFronted, true);
  };

  // Helper: split siheyuan hall/wing into authentic bays with generous corner bays so corner perpDepth stays deep!
  const commitHStrip = (
    ax0: number,
    ax1: number,
    ay0: number,
    ay1: number,
    kind: StreetBlockKind,
    tier: 1 | 2 | 3,
    limit: number,
  ): void => {
    const span = ax1 - ax0;
    const depth = ay1 - ay0;
    const maxSegs = isNoble ? 2 : 5;
    const minBay = Math.max(2.2, targetBayU * 0.88);
    const segs = Math.max(1, Math.min(maxSegs, Math.round(span / Math.max(2.2, targetBayU))));
    if (segs <= 2 || span < depth * 2.2) {
      const bayW = (span - SEAM * (segs - 1)) / segs;
      for (let k = 0; k < segs && out.length < limit; k += 1) {
        const bx0 = ax0 + k * (bayW + SEAM);
        commitAabb(bx0, bx0 + bayW, ay0, ay1, kind, 0, tier);
      }
      return;
    }
    const cornerW = clamp(depth * 0.94, minBay, span * 0.34);
    const midSpan = span - cornerW * 2 - SEAM * 2;
    const midSegs = Math.max(1, Math.min(4, Math.round(midSpan / Math.max(2.0, targetBayU))));
    const midBayW = (midSpan - SEAM * (midSegs - 1)) / midSegs;
    if (out.length < limit) commitAabb(ax0, ax0 + cornerW, ay0, ay1, kind, 0, tier);
    let cur = ax0 + cornerW + SEAM;
    for (let k = 0; k < midSegs && out.length < limit; k += 1) {
      commitAabb(cur, cur + midBayW, ay0, ay1, kind, 0, tier);
      cur += midBayW + SEAM;
    }
    if (out.length < limit) commitAabb(ax1 - cornerW, ax1, ay0, ay1, kind, 0, tier);
  };
  const commitVStrip = (
    ax0: number,
    ax1: number,
    ay0: number,
    ay1: number,
    kind: StreetBlockKind,
    tier: 1 | 2 | 3,
    limit: number,
  ): void => {
    const span = ay1 - ay0;
    const maxSegs = isNoble ? 2 : 5;
    const segs = Math.max(1, Math.min(maxSegs, Math.round(span / Math.max(2.2, targetBayU))));
    const bayH = (span - SEAM * (segs - 1)) / segs;
    for (let k = 0; k < segs && out.length < limit; k += 1) {
      const by0 = ay0 + k * (bayH + SEAM);
      commitAabb(ax0, ax1, by0, by0 + bayH, kind, Math.PI * 0.5, tier);
    }
  };

  // Dedicated imperial workshop ward: deep-eave (22–34m) varied L-shaped foundries, N-S bellows halls,
  // square kiln pavilions & E-W warehouses around open stone forging yards — ZERO shutter slats!
  if (isWorkshop) {
    const kind = blk.kind;
    const minSide = Math.max(1.25, 11.0 / mpu);
    const gap = Math.max(0.35, 2.0 / mpu);
    const wsCols = Math.max(1, Math.min(2, Math.floor(bW / Math.max(1, 108 / mpu))));
    const wsRows = Math.max(1, Math.min(2, Math.floor(bH / Math.max(1, 108 / mpu))));
    const wsLane = 0.7;
    const cW = (bW - wsLane * (wsCols - 1)) / wsCols;
    const cH = (bH - wsLane * (wsRows - 1)) / wsRows;
    const totalWsCells = wsCols * wsRows;

    const commitWorkshopRect = (
      rx0: number,
      rx1: number,
      ry0: number,
      ry1: number,
      tier: 1 | 2 | 3,
      limit: number,
    ): boolean => {
      if (out.length >= limit) return false;
      const rw = rx1 - rx0;
      const rh = ry1 - ry0;
      if (rw < minSide || rh < minSide) return false;
      const ridge = rw >= rh * 0.96 ? 0 : Math.PI * 0.5;
      return commitAabb(rx0, rx1, ry0, ry1, kind, ridge, tier);
    };

    const commitVerticalCol = (
      cx0: number,
      cx1: number,
      cy0: number,
      cy1: number,
      bays: number,
      tier: 1 | 2 | 3,
      limit: number,
    ): void => {
      const colW = cx1 - cx0;
      const span = cy1 - cy0;
      if (colW < minSide || span < minSide) return;
      const n = Math.max(1, Math.min(bays, Math.floor((span + gap) / (Math.max(minSide, 16 / mpu) + gap))));
      const segH = (span - gap * (n - 1)) / n;
      for (let k = 0; k < n && out.length < limit; k += 1) {
        const sy0 = cy0 + k * (segH + gap);
        const sy1 = Math.min(cy1, sy0 + segH);
        commitWorkshopRect(cx0, cx1, sy0, sy1, k === 0 ? tier : 1, limit);
      }
    };

    const commitHorizontalRow = (
      rx0: number,
      rx1: number,
      ry0: number,
      ry1: number,
      bays: number,
      tier: 1 | 2 | 3,
      limit: number,
    ): void => {
      const rowH = ry1 - ry0;
      const span = rx1 - rx0;
      if (rowH < minSide || span < minSide) return;
      const n = Math.max(1, Math.min(bays, Math.floor((span + gap) / (Math.max(minSide, 16 / mpu) + gap))));
      const segW = (span - gap * (n - 1)) / n;
      for (let k = 0; k < n && out.length < limit; k += 1) {
        const sx0 = rx0 + k * (segW + gap);
        const sx1 = Math.min(rx1, sx0 + segW);
        commitWorkshopRect(sx0, sx1, ry0, ry1, k === 0 ? tier : 1, limit);
      }
    };

    let wsIdx = 0;
    for (let wr = 0; wr < wsRows && out.length < effCap; wr += 1) {
      for (let wc = 0; wc < wsCols && out.length < effCap; wc += 1) {
        wsIdx += 1;
        const rem = totalWsCells - wsIdx;
        const cellLimit = Math.min(effCap, Math.max(out.length + 3, cap - rem * 3));
        const x0 = bb.minX + wc * (cW + wsLane);
        const y0 = bb.minY + wr * (cH + wsLane);
        const x1 = x0 + cW;
        const y1 = y0 + cH;

        const makeCellL = (
          corner: 0 | 1 | 2 | 3,
          armW: number,
          armH: number,
          dX: number,
          dY: number,
        ): Vec2[] => {
          if (corner === 0) {
            return [[x0, y0], [x0 + armW, y0], [x0 + armW, y0 + dY], [x0 + dX, y0 + dY], [x0 + dX, y0 + armH], [x0, y0 + armH]];
          }
          if (corner === 1) {
            return [[x1 - armW, y0], [x1, y0], [x1, y0 + armH], [x1 - dX, y0 + armH], [x1 - dX, y0 + dY], [x1 - armW, y0 + dY]];
          }
          if (corner === 2) {
            return [[x1 - dX, y1 - armH], [x1, y1 - armH], [x1, y1], [x1 - armW, y1], [x1 - armW, y1 - dY], [x1 - dX, y1 - dY]];
          }
          return [[x0, y1 - armH], [x0 + dX, y1 - armH], [x0 + dX, y1 - dY], [x0 + armW, y1 - dY], [x0 + armW, y1], [x0, y1]];
        };

        const archetype = rng.nextInt(0, 3);
        const yard = Math.max(0.85, Math.min(cW, cH) * rng.range(0.10, 0.16));

        if (archetype === 0 || archetype === 2) {
          const corner = rng.nextInt(0, 3) as 0 | 1 | 2 | 3;
          const armW = clamp(cW * rng.range(0.58, 0.76), minSide * 1.8, cW - minSide - gap);
          const armH = clamp(cH * rng.range(0.56, 0.74), minSide * 1.8, cH - minSide - gap);
          const dX = clamp(rng.range(25.5, 33.5) / mpu, minSide, Math.min(armW * 0.58, cW * 0.46));
          const dY = clamp(rng.range(25.0, 32.5) / mpu, minSide, Math.min(armH * 0.58, cH * 0.46));
          commit(makeCellL(corner, armW, armH, dX, dY), kind, armW >= armH ? 0 : Math.PI * 0.5, 2, true);

          const oppCorner = ((corner + 2) % 4) as 0 | 1 | 2 | 3;
          const isLeftL = corner === 0 || corner === 3;
          const isTopL = corner === 0 || corner === 1;

          if (archetype === 2 && out.length < cellLimit) {
            const armW2 = clamp(cW * rng.range(0.48, 0.64), minSide * 1.6, cW - dX - yard * 0.4);
            const armH2 = clamp(cH * rng.range(0.48, 0.64), minSide * 1.6, cH - dY - yard * 0.4);
            const dX2 = clamp(rng.range(24.0, 31.0) / mpu, minSide, Math.min(armW2 * 0.58, cW * 0.44));
            const dY2 = clamp(rng.range(23.5, 30.5) / mpu, minSide, Math.min(armH2 * 0.58, cH * 0.44));
            commit(makeCellL(oppCorner, armW2, armH2, dX2, dY2), kind, armH2 > armW2 ? Math.PI * 0.5 : 0, 1, true);
          } else {
            const vW = clamp(rng.range(25.0, 32.5) / mpu, minSide, Math.min(cW * 0.44, cW - dX - yard * 0.35));
            const vx0 = isLeftL ? x1 - vW : x0;
            const vx1 = isLeftL ? x1 : x0 + vW;
            const vyStart = isTopL ? y0 + dY + gap : y0;
            const vyEnd = isTopL ? y1 : y1 - dY - gap;
            commitVerticalCol(vx0, vx1, vyStart, vyEnd, 3, 2, cellLimit);
          }

          const hD = clamp(rng.range(24.0, 31.5) / mpu, minSide, Math.min(cH * 0.44, cH - dY - yard * 0.35));
          const hy0 = isTopL ? y1 - hD : y0;
          const hy1 = isTopL ? y1 : y0 + hD;
          const hx0 = isLeftL ? x0 : x0 + Math.min(cW * 0.46, dX + gap);
          const hx1 = isLeftL ? x1 - Math.min(cW * 0.46, dX + gap) : x1;
          commitHorizontalRow(hx0, hx1, hy0, hy1, 3, 1, cellLimit);
        } else if (archetype === 1) {
          const colW = clamp(rng.range(25.5, 33.0) / mpu, minSide, cW * 0.44);
          const barH = clamp(rng.range(24.5, 32.0) / mpu, minSide, cH * 0.44);
          const barAtTop = rng.chance(0.5);
          if (barAtTop) {
            commitHorizontalRow(x0, x1, y0, y0 + barH, 3, 2, cellLimit);
            commitVerticalCol(x0, x0 + colW, y0 + barH + gap, y1, 2, 2, cellLimit);
            commitVerticalCol(x1 - colW, x1, y0 + barH + gap, y1, 2, 1, cellLimit);
          } else {
            commitHorizontalRow(x0, x1, y1 - barH, y1, 3, 2, cellLimit);
            commitVerticalCol(x0, x0 + colW, y0, y1 - barH - gap, 2, 2, cellLimit);
            commitVerticalCol(x1 - colW, x1, y0, y1 - barH - gap, 2, 1, cellLimit);
          }
          if (out.length < cellLimit && cW - colW * 2 > minSide * 1.2) {
            const kW = clamp(rng.range(22.5, 29.0) / mpu, minSide, (cW - colW * 2) * 0.82);
            const kH = clamp(rng.range(24.5, 31.0) / mpu, minSide, (cH - barH) * 0.50);
            const kx0 = (x0 + x1 - kW) * 0.5;
            const ky0 = barAtTop ? y1 - kH : y0;
            commitWorkshopRect(kx0, kx0 + kW, ky0, ky0 + kH, 1, cellLimit);
          }
        } else {
          const mainH = clamp(rng.range(26.5, 34.0) / mpu, minSide, cH * 0.46);
          const sideW = clamp(rng.range(25.0, 32.5) / mpu, minSide, cW * 0.44);
          const sideOnEast = rng.chance(0.5);
          commitHorizontalRow(x0, x1, y0, y0 + mainH, 3, 2, cellLimit);
          const midY0 = y0 + mainH + gap * 1.2;
          const midY1 = y1;
          if (sideOnEast) {
            commitVerticalCol(x1 - sideW, x1, midY0, midY1, 2, 2, cellLimit);
            const remW = x1 - sideW - gap - x0;
            const botH = clamp(rng.range(24.0, 31.0) / mpu, minSide, (midY1 - midY0) * 0.54);
            commitHorizontalRow(x0, x0 + remW * 0.86, midY1 - botH, midY1, 2, 1, cellLimit);
            const sqW = clamp(rng.range(21.5, 28.0) / mpu, minSide, remW * 0.58);
            const sqH = clamp(rng.range(23.5, 30.5) / mpu, minSide, (midY1 - midY0) * 0.54);
            commitWorkshopRect(x0, x0 + sqW, midY0, midY0 + sqH, 1, cellLimit);
          } else {
            commitVerticalCol(x0, x0 + sideW, midY0, midY1, 2, 2, cellLimit);
            const rxStart = x0 + sideW + gap;
            const remW = x1 - rxStart;
            const botH = clamp(rng.range(24.0, 31.0) / mpu, minSide, (midY1 - midY0) * 0.54);
            commitHorizontalRow(rxStart + remW * 0.14, x1, midY1 - botH, midY1, 2, 1, cellLimit);
            const sqW = clamp(rng.range(21.5, 28.0) / mpu, minSide, remW * 0.58);
            const sqH = clamp(rng.range(23.5, 30.5) / mpu, minSide, (midY1 - midY0) * 0.54);
            commitWorkshopRect(x1 - sqW, x1, midY0, midY0 + sqH, 1, cellLimit);
          }
        }
      }
    }

    if (out.length > 0) return out;
  }

  const totalCells = Math.max(1, nRows * nCols);
  let cellIdx = 0;
  for (let r = 0; r < nRows && out.length < effCap; r += 1) {
    for (let c = 0; c < nCols && out.length < effCap; c += 1) {
      cellIdx += 1;
      const remCells = totalCells - cellIdx;
      const cellLimit = Math.min(effCap, Math.max(out.length + 4, cap - remCells * 4));

      const x0 = bb.minX + pad + c * (cellW + lane);
      const y0 = bb.minY + pad + r * (cellH + lane);
      const x1 = x0 + cellW;
      const y1 = y0 + cellH;

      const dBase = isNoble
        ? 31.0 / mpu
        : isRoyal
          ? 26.8 / mpu
          : zone === 'commercial_bustling'
            ? (dn < 0.48 ? 26.2 : 25.0) / mpu
            : 18.2 / mpu;
      const dMaxRatio = isNoble ? 0.38 : zone === 'residential_middle' ? 0.268 : 0.42;
      const minDepth = Math.max(1.4, (isNoble ? 24.5 : zone === 'commercial_bustling' ? 17.5 : 13.8) / mpu);
      const dMaxCap = isNoble ? 8.2 : 8.0;
      const dN = clamp(rng.range(dBase * 0.94, dBase * 1.12), minDepth, Math.min(cellH * dMaxRatio, dMaxCap));
      const dS = clamp(rng.range(dBase * 0.88, dBase * 1.04), minDepth, Math.min(cellH * dMaxRatio, 7.6));
      const dE = clamp(rng.range(dBase * 0.90, dBase * 1.06), minDepth, Math.min(cellW * dMaxRatio, 7.6));
      const dW = clamp(rng.range(dBase * 0.90, dBase * 1.06), minDepth, Math.min(cellW * dMaxRatio, 7.6));
      const includeSouthWing = !isNoble || rng.chance(0.25);

      const kind = blk.kind;
      const mainTier: 1 | 2 | 3 = isRoyal || isNoble ? 3 : dn < 0.42 ? 3 : 2;
      const sideTier: 1 | 2 | 3 = isRoyal || isNoble ? 2 : dn < 0.45 ? 2 : 1;
      const southTier: 1 | 2 | 3 = isRoyal ? 2 : 1;

      const wy0 = y0 + dN + SEAM;
      const wy1 = includeSouthWing ? y1 - dS - SEAM : y1;
      // On ~35% of siheyuan compounds (and 60% of noble estates), wrap North hall + West wing into a capped L-wing!
      const lArmX = Math.min(cellW, Math.max(dW + 1.4, targetBayU * 1.55));
      const lArmY = Math.min(wy1 - y0, Math.max(dN + 1.4, targetBayU * 1.55));
      const useLCorner =
        lArmX > dW + 1.0 &&
        lArmY > dN + 1.0 &&
        wy1 - wy0 >= Math.max(1.8, 12.0 / mpu) &&
        rng.chance(isNoble ? 0.60 : 0.32);
      if (useLCorner) {
        const lPoly: Vec2[] = [
          [x0, y0],
          [x0 + lArmX, y0],
          [x0 + lArmX, y0 + dN],
          [x0 + dW, y0 + dN],
          [x0 + dW, y0 + lArmY],
          [x0, y0 + lArmY],
        ];
        if (commit(lPoly, kind, 0, mainTier, true)) {
          if (out.length < cellLimit && x1 - (x0 + lArmX + SEAM) >= Math.max(1.4, 9.0 / mpu)) {
            commitHStrip(x0 + lArmX + SEAM, x1, y0, y0 + dN, kind, mainTier, cellLimit);
          }
          if (out.length < cellLimit && wy1 - (y0 + lArmY + SEAM) >= Math.max(1.4, 9.0 / mpu)) {
            commitVStrip(x0, x0 + dW, y0 + lArmY + SEAM, wy1, kind, sideTier, cellLimit);
          }
          if (includeSouthWing && out.length < cellLimit) commitHStrip(x0, x1, y1 - dS, y1, kind, southTier, cellLimit);
          if (out.length < cellLimit) commitVStrip(x1 - dE, x1, wy0, wy1, kind, sideTier, cellLimit);
        } else {
          commitHStrip(x0, x1, y0, y0 + dN, kind, mainTier, cellLimit);
          if (includeSouthWing && out.length < cellLimit) commitHStrip(x0, x1, y1 - dS, y1, kind, southTier, cellLimit);
          if (wy1 - wy0 >= Math.max(1.6, 10.5 / mpu)) {
            if (out.length < cellLimit) commitVStrip(x0, x0 + dW, wy0, wy1, kind, sideTier, cellLimit);
            if (out.length < cellLimit) commitVStrip(x1 - dE, x1, wy0, wy1, kind, sideTier, cellLimit);
          }
        }
      } else {
        commitHStrip(x0, x1, y0, y0 + dN, kind, mainTier, cellLimit);
        if (includeSouthWing && out.length < cellLimit) commitHStrip(x0, x1, y1 - dS, y1, kind, southTier, cellLimit);
        if (wy1 - wy0 >= Math.max(1.6, 10.5 / mpu)) {
          if (out.length < cellLimit) commitVStrip(x0, x0 + dW, wy0, wy1, kind, sideTier, cellLimit);
          if (out.length < cellLimit) commitVStrip(x1 - dE, x1, wy0, wy1, kind, sideTier, cellLimit);
        }
      }
      // Populate inner cross-hall / multi-进 courtyard pavilions inside non-garden siheyuan wards
      // (residential_middle, commercial_bustling, royal_civic) so wards read as authentic multi-court
      // Chinese compounds instead of empty hollow `口` boxes (leaves 12-25% compact inner light courts!).
      if (!isNoble && !blk.hasCourtyardGarden && out.length < effCap) {
        const ix0 = x0 + dW + SEAM * 2.0;
        const ix1 = x1 - dE - SEAM * 2.0;
        const iy0 = y0 + dN + SEAM * 2.0;
        const iy1 = y1 - dS - SEAM * 2.0;
        const iw = ix1 - ix0;
        const ih = iy1 - iy0;
        const minInnerM = 5.0 / mpu;
        if (iw >= minInnerM && ih >= minInnerM) {
          const innerKind = isRoyal ? 'core' : kind;
          const innerTier: 1 | 2 | 3 = isRoyal ? 2 : 1;
          // Deep ward: double inner halls (front/rear) + central gallery wings
          if (ih >= 18 / mpu && iw >= 9 / mpu) {
            const ph = clamp(ih * 0.36, 5.2 / mpu, 20 / mpu);
            const pw = clamp(iw * 0.84, 5.5 / mpu, 36 / mpu);
            const px0 = (ix0 + ix1 - pw) * 0.5;
            commitAabb(px0, px0 + pw, iy0 + ih * 0.06, iy0 + ih * 0.06 + ph, innerKind, 0, innerTier, false);
            if (out.length < effCap) {
              commitAabb(px0, px0 + pw, iy1 - ih * 0.06 - ph, iy1 - ih * 0.06, innerKind, 0, 1, false);
            }
          } else if (iw >= 18 / mpu && ih >= 9 / mpu) {
            const pw = clamp(iw * 0.36, 5.2 / mpu, 20 / mpu);
            const ph = clamp(ih * 0.84, 5.5 / mpu, 34 / mpu);
            const py0 = (iy0 + iy1 - ph) * 0.5;
            commitAabb(ix0 + iw * 0.06, ix0 + iw * 0.06 + pw, py0, py0 + ph, innerKind, Math.PI * 0.5, innerTier, false);
            if (out.length < effCap) {
              commitAabb(ix1 - iw * 0.06 - pw, ix1 - iw * 0.06, py0, py0 + ph, innerKind, Math.PI * 0.5, 1, false);
            }
          } else {
            const ph = clamp(ih * 0.70, 5.0 / mpu, 26 / mpu);
            const pw = clamp(iw * 0.82, 5.5 / mpu, 36 / mpu);
            const px0 = (ix0 + ix1 - pw) * 0.5;
            const py0 = (iy0 + iy1 - ph) * 0.5;
            commitAabb(px0, px0 + pw, py0, py0 + ph, innerKind, iw >= ih ? 0 : Math.PI * 0.5, innerTier, false);
          }
        }
      }
    }
  }
  return out;
}

/**
 * Packs zone-differentiated true-scale urban building fabric across all 6 urban archetypes:
 * - `slum_tenement`: ultra-dense skewed tiny shacks (7–11m) filling 82%–92% of block via concentric rings
 * - `noble_wealthy`: spacious low-density (28%–45%) U/L courtyard estate manors (26–50m) amidst gardens
 * - `commercial_bustling`: wide-frontage (16–27m) abutting row-shops & corner L-arcades (72%–84% fill)
 * - `royal_civic`: stately multi-tier civic halls & ceremonial L/U wings (66%–76% fill)
 * - `workshop_harbor`: long parallel warehouse halls (22–42m) flanking open loading yards (52%–66% fill)
 * - `residential_middle`: dense cohesive multi-depth abutting townhouses (70%–82% inner/mid, tapering near outer wall)
 */
const EMPTY_LANDMARKS: BuildingCtx['landmarks'] = [];
export const EMPTY_POLY: Vec2[] = (() => {
  const a: Vec2[] = [[0, 0]];
  a.length = 0;
  return a;
})();
const DUMMY_PACK_POLY_CACHE: PolyCache = makeFlatPolyCache(EMPTY_POLY, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5);
let plCap = 256;
let plMinX = new Float64Array(plCap);
let plMaxX = new Float64Array(plCap);
let plMinY = new Float64Array(plCap);
let plMaxY = new Float64Array(plCap);
let plCx = new Float64Array(plCap);
let plCy = new Float64Array(plCap);
let plRad = new Float64Array(plCap);
let plUx = new Float64Array(plCap);
let plUy = new Float64Array(plCap);
let plHw = new Float64Array(plCap);
let plHd = new Float64Array(plCap);
let plPoly: Vec2[][] = new Array<Vec2[]>(plCap);
let eoU = new Float64Array(plCap);
let eoV = new Float64Array(plCap);
let eoUx = new Float64Array(plCap);
let eoUy = new Float64Array(plCap);
let eoAbsUx = new Float64Array(plCap);
let eoAbsUy = new Float64Array(plCap);
let eoBW = new Float64Array(plCap);
let eoBD = new Float64Array(plCap);
let eoHU = new Float64Array(plCap);
let eoHV = new Float64Array(plCap);
const fcLocalU = new Float64Array(36);
const fcLocalV = new Float64Array(36);
const fcEVLo = new Float64Array(36);
const fcEVHi = new Float64Array(36);
const fcEV0 = new Float64Array(36);
const fcEU0 = new Float64Array(36);
const fcESlope = new Float64Array(36);
let packBlkCap = 128;
let packBlkLo = new Float64Array(packBlkCap);
let packBlkHi = new Float64Array(packBlkCap);
let packBlkLen = 0;
function pushPackBlkSpan(lo: number, hi: number): void {
  if (packBlkLen >= packBlkCap) {
    const next = packBlkCap * 2;
    const nLo = new Float64Array(next);
    const nHi = new Float64Array(next);
    nLo.set(packBlkLo);
    nHi.set(packBlkHi);
    packBlkLo = nLo;
    packBlkHi = nHi;
    packBlkCap = next;
  }
  packBlkLo[packBlkLen] = lo;
  packBlkHi[packBlkLen] = hi;
  packBlkLen += 1;
}
const packCandBB: BBox4 = { minX: 0, minY: 0, maxX: 0, maxY: 0 };
const packScratchQuad: [Vec2, Vec2, Vec2, Vec2] = [
  [0, 0],
  [0, 0],
  [0, 0],
  [0, 0],
];
const packLocalWalls: BuildingCtx['walls'] = [];
const packLocalLandmarks: BuildingCtx['landmarks'] = [];
const packLocalRoads: BuildingCtx['roads'] = [];
const packLocalUrbanRoads: UrbanFrontRoadSeg[] = [];
const packClearScope: BlockClearScope = {
  skipWater: true,
  walls: packLocalWalls,
  skipMoat: true,
  landmarks: packLocalLandmarks,
  roads: packLocalRoads,
};

interface RingEdge {
  a: Vec2;
  b: Vec2;
  len: number;
  tx: number;
  ty: number;
  nx: number;
  ny: number;
}

interface PackBlockState {
  blkId: string;
  blkKind: StreetBlockKind;
  role: CityLandmarkRingHint;
  isSuburb: boolean;
  isOuterRes: boolean;
  zone: CityUrbanZoneArchetype;
  prof: (typeof ZONE_PROFILES)[CityUrbanZoneArchetype];
  dn: number;
  mpu: number;
  invMpu: number;
  rng: Prng;
  ctx: BuildingCtx;
  clearScope: BlockClearScope;
  scopeHasObstacles: boolean;
  localUrbanRoads: UrbanFrontRoadSeg[];
  Fc: PolyCache;
  fcOpen: Vec2[];
  fcConvex: boolean;
  hasCourt: boolean;
  court: Vec2[];
  courtMinX: number;
  courtMaxX: number;
  courtMinY: number;
  courtMaxY: number;
  morphology: SynthMorphology;
  morphologySubtype: SynthMorphologySubtype;
  palette: readonly string[];
  out: StreetBuildingFootprint[];
  placedLen: number;
  coveredArea: number;
  blockArea: number;
  effCap: number;
  cap: number;
  idPrefix: string;
  minGap: number;
  gapLo: number;
  gapHi: number;
  depthScale: number;
  targetCov: number;
  blockMinEdgeRoadD: number;
}

const sharedPackState: PackBlockState = {
  blkId: '',
  blkKind: 'residential',
  role: 'outer',
  isSuburb: false,
  isOuterRes: false,
  zone: 'residential_middle',
  prof: ZONE_PROFILES.residential_middle,
  dn: 0.5,
  mpu: 5.5,
  invMpu: 0.2,
  rng: null as unknown as Prng,
  ctx: null as unknown as BuildingCtx,
  clearScope: packClearScope,
  scopeHasObstacles: false,
  localUrbanRoads: packLocalUrbanRoads,
  Fc: DUMMY_PACK_POLY_CACHE,
  fcOpen: EMPTY_POLY,
  fcConvex: true,
  hasCourt: false,
  court: EMPTY_POLY,
  courtMinX: 0.5,
  courtMaxX: 0.5,
  courtMinY: 0.5,
  courtMaxY: 0.5,
  palette: ROOF_PALETTES_BY_ZONE.residential_middle,
  morphology: 'organic_medieval',
  morphologySubtype: 'default',
  out: [],
  placedLen: 0,
  coveredArea: 0.5,
  blockArea: 0.5,
  effCap: 0,
  cap: 0,
  idPrefix: 'fb',
  minGap: 0.5,
  gapLo: 0.5,
  gapHi: 0.5,
  depthScale: 0.5,
  targetCov: 0.5,
  blockMinEdgeRoadD: 0.5,
};

let lastBestUrbanIdx = -1;

function minUrbanRoadDistFast(px: number, py: number, localUrbanRoads: readonly UrbanFrontRoadSeg[]): number {
  const n = localUrbanRoads.length;
  let bestEdge = Infinity;
  let bestIdx = -1;
  const hint = lastBestUrbanIdx;
  if (hint >= 0 && hint < n) {
    const rh = localUrbanRoads[hint];
    const hax = rh.ax;
    const hay = rh.ay;
    const hdx = rh.dx;
    const hdy = rh.dy;
    const hl2 = rh.l2;
    let hu = hl2 > 1e-12 ? ((px - hax) * hdx + (py - hay) * hdy) / hl2 : 0;
    if (hu < 0) hu = 0;
    else if (hu > 1) hu = 1;
    const hqx = px - (hax + hdx * hu);
    const hqy = py - (hay + hdy * hu);
    const dh = Math.sqrt(hqx * hqx + hqy * hqy);
    const edh = dh > rh.halfW ? dh - rh.halfW : 0;
    bestEdge = edh;
    bestIdx = hint;
    if (edh === 0) return 0;
  }
  for (let i = 0; i < n; i += 1) {
    if (i === hint) continue;
    const r = localUrbanRoads[i];
    const hw = r.halfW;
    const cap = bestEdge + hw;
    if (px < r.minX - cap || px > r.maxX + cap || py < r.minY - cap || py > r.maxY + cap) {
      continue;
    }
    const rax = r.ax;
    const ray = r.ay;
    const rdx = r.dx;
    const rdy = r.dy;
    const rl2 = r.l2;
    let ru = rl2 > 1e-12 ? ((px - rax) * rdx + (py - ray) * rdy) / rl2 : 0;
    if (ru < 0) ru = 0;
    else if (ru > 1) ru = 1;
    const rqx = px - (rax + rdx * ru);
    const rqy = py - (ray + rdy * ru);
    const d2 = rqx * rqx + rqy * rqy;
    if (d2 >= cap * cap) continue;
    const d = Math.sqrt(d2);
    const ed = d > hw ? d - hw : 0;
    if (ed < bestEdge) {
      bestEdge = ed;
      bestIdx = i;
      if (ed === 0) {
        lastBestUrbanIdx = i;
        return 0;
      }
    }
  }
  lastBestUrbanIdx = bestIdx;
  return bestEdge;
}

function collectUrbanRoadsAtPad(
  blkBox: BBox4,
  pad: number,
  stpVal: number,
  ctx: BuildingCtx,
  out: UrbanFrontRoadSeg[],
): void {
  const ug = ctx.urbanRoadGrid;
  const uMaxC = ug.cols - 1;
  const uMaxR = ug.rows - 1;
  const uInv = ug.invCell;
  const uCols = ug.cols;
  const uCells = ug.cells;
  const uf0 = (blkBox.minX - pad) * uInv;
  const uf1 = (blkBox.maxX + pad) * uInv;
  const uy0 = (blkBox.minY - pad) * uInv;
  const uy1 = (blkBox.maxY + pad) * uInv;
  const uc0 = uf0 <= 0 ? 0 : uf0 >= uMaxC ? uMaxC : uf0 | 0;
  const uc1 = uf1 <= 0 ? 0 : uf1 >= uMaxC ? uMaxC : uf1 | 0;
  const ur0 = uy0 <= 0 ? 0 : uy0 >= uMaxR ? uMaxR : uy0 | 0;
  const ur1 = uy1 <= 0 ? 0 : uy1 >= uMaxR ? uMaxR : uy1 | 0;
  const bMinX = blkBox.minX;
  const bMaxX = blkBox.maxX;
  const bMinY = blkBox.minY;
  const bMaxY = blkBox.maxY;
  const visitU = ctx.visitU;
  const urbanRoads = ctx.urbanRoads;
  for (let gr = ur0; gr <= ur1; gr += 1) {
    const rowOff = gr * uCols;
    for (let gc = uc0; gc <= uc1; gc += 1) {
      const bucket = uCells[rowOff + gc];
      if (!bucket) continue;
      for (let k = 0; k < bucket.length; k += 1) {
        const idx = bucket[k];
        if (visitU[idx] === stpVal) continue;
        visitU[idx] = stpVal;
        const r = urbanRoads[idx];
        const reach = pad + r.halfW;
        if (bMaxX + reach < r.minX || bMinX - reach > r.maxX || bMaxY + reach < r.minY || bMinY - reach > r.maxY) {
          continue;
        }
        out.push(r);
      }
    }
  }
}

function extractRingEdges(ring: readonly Vec2[]): RingEdge[] {
  const orient = signedArea(ring) >= 0 ? 1 : -1;
  const n = ring.length;
  const res: RingEdge[] = [];
  for (let i = 0; i < n; i += 1) {
    const a = ring[i];
    const b = ring[i + 1 < n ? i + 1 : 0];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.sqrt(dx * dx + dy * dy);
    if (len < 1e-6) continue;
    const invL = 1 / len;
    const tx = dx * invL;
    const ty = dy * invL;
    res.push({ a, b, len, tx, ty, nx: -ty * orient, ny: tx * orient });
  }
  return res;
}

function writePackRectScratch(cx: number, cy: number, hw: number, hd: number, angle: number): void {
  const cs = Math.cos(angle);
  const sn = Math.sin(angle);
  const wx = cs * hw;
  const wy = sn * hw;
  const hx = -sn * hd;
  const hy = cs * hd;
  packScratchQuad[0][0] = cx - wx - hx;
  packScratchQuad[0][1] = cy - wy - hy;
  packScratchQuad[1][0] = cx + wx - hx;
  packScratchQuad[1][1] = cy + wy - hy;
  packScratchQuad[2][0] = cx + wx + hx;
  packScratchQuad[2][1] = cy + wy + hy;
  packScratchQuad[3][0] = cx - wx + hx;
  packScratchQuad[3][1] = cy - wy + hy;
}

function pickPackHeightTier(isSuburb: boolean, prof: (typeof ZONE_PROFILES)[CityUrbanZoneArchetype], rng: Prng, kind: StreetBlockKind): 1 | 2 | 3 {
  if (isSuburb) return 1;
  const u = rng.next();
  if (kind === 'core' && u < prof.tier3Prob + 0.15) return 3;
  if (u < prof.tier3Prob) return 3;
  if (u < prof.tier2Prob) return 2;
  return 1;
}

function packPerimeterCheckNonObb(
  placedLen: number,
  minGap: number,
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
): boolean {
  for (let i = 0; i < placedLen; i += 1) {
    if (plHw[i] > 0) continue;
    if (
      minX - plMaxX[i] >= minGap ||
      plMinX[i] - maxX >= minGap ||
      minY - plMaxY[i] >= minGap ||
      plMinY[i] - maxY >= minGap
    ) {
      continue;
    }
    if (polyPolyCloserThan(packScratchQuad, plPoly[i], minGap)) return true;
  }
  return false;
}

function packPerimeterHitsCourt(
  st: PackBlockState,
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
  cx: number,
  cy: number,
): boolean {
  const cMinX = st.courtMinX;
  const cMaxX = st.courtMaxX;
  const cMinY = st.courtMinY;
  const cMaxY = st.courtMaxY;
  if (maxX < cMinX || minX > cMaxX || maxY < cMinY || minY > cMaxY) return false;
  const court = st.court;
  // Check back corners (q2, q3) & centroid FIRST — those poke into the interior courtyard!
  const q2x = packScratchQuad[2][0];
  const q2y = packScratchQuad[2][1];
  if (q2x >= cMinX && q2x <= cMaxX && q2y >= cMinY && q2y <= cMaxY && pointInOpenPolyXY(q2x, q2y, court)) return true;
  const q3x = packScratchQuad[3][0];
  const q3y = packScratchQuad[3][1];
  if (q3x >= cMinX && q3x <= cMaxX && q3y >= cMinY && q3y <= cMaxY && pointInOpenPolyXY(q3x, q3y, court)) return true;
  if (cx >= cMinX && cx <= cMaxX && cy >= cMinY && cy <= cMaxY && pointInOpenPolyXY(cx, cy, court)) return true;
  const q0x = packScratchQuad[0][0];
  const q0y = packScratchQuad[0][1];
  if (q0x >= cMinX && q0x <= cMaxX && q0y >= cMinY && q0y <= cMaxY && pointInOpenPolyXY(q0x, q0y, court)) return true;
  const q1x = packScratchQuad[1][0];
  const q1y = packScratchQuad[1][1];
  return q1x >= cMinX && q1x <= cMaxX && q1y >= cMinY && q1y <= cMaxY && pointInOpenPolyXY(q1x, q1y, court);
}

function packPerimeterCheckClear(
  st: PackBlockState,
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
  cx: number,
  cy: number,
  rad: number,
  eTx: number,
  eTy: number,
  eNx: number,
  eNy: number,
  hw: number,
  hd: number,
): boolean {
  const ctx = st.ctx;
  const scope = st.clearScope;
  if (!scope.skipWater && ctx.waterCaches.length > 0 && polyHitsWater(packScratchQuad, ctx.waterCaches, 1.0)) {
    return false;
  }
  const scopeWalls = scope.walls;
  for (let i = 0; i < scopeWalls.length; i += 1) {
    const w = scopeWalls[i];
    const buf = w.buf;
    if (maxX + buf < w.minX || minX - buf > w.maxX || maxY + buf < w.minY || minY - buf > w.maxY) continue;
    const dax = w.ax - cx;
    const day = w.ay - cy;
    const dbx = w.bx - cx;
    const dby = w.by - cy;
    const va = dax * eNx + day * eNy;
    const vb = dbx * eNx + dby * eNy;
    const limV = hd + buf + 1e-9;
    if ((va <= -limV && vb <= -limV) || (va >= limV && vb >= limV)) continue;
    const ua = dax * eTx + day * eTy;
    const ub = dbx * eTx + dby * eTy;
    const limU = hw + buf + 1e-9;
    if ((ua <= -limU && ub <= -limU) || (ua >= limU && ub >= limU)) continue;
    const need = rad + buf;
    const wl2 = w.l2;
    let wu = wl2 > 1e-12 ? (-dax * w.dx - day * w.dy) / wl2 : 0;
    if (wu < 0) wu = 0;
    else if (wu > 1) wu = 1;
    const wqx = -dax - w.dx * wu;
    const wqy = -day - w.dy * wu;
    if (wqx * wqx + wqy * wqy >= need * need) continue;
    if (polySegCloserThan(packScratchQuad, w.ax, w.ay, w.bx, w.by, buf, minX, minY, maxX, maxY)) return false;
  }
  const lms = scope.landmarks;
  if (lms.length > 0) {
    packCandBB.minX = minX;
    packCandBB.minY = minY;
    packCandBB.maxX = maxX;
    packCandBB.maxY = maxY;
    for (let i = 0; i < lms.length; i += 1) {
      const lm = lms[i];
      if (bboxGap4(packCandBB, lm.box) >= 3.6) continue;
      if (polyPolyCloserThan(packScratchQuad, lm.open, 3.5)) return false;
    }
  }
  if (!scope.skipMoat) {
    packCandBB.minX = minX;
    packCandBB.minY = minY;
    packCandBB.maxX = maxX;
    packCandBB.maxY = maxY;
    for (let mi = 0; mi < ctx.moats.length; mi += 1) {
      const m = ctx.moats[mi];
      if (bboxGap4(packCandBB, m.box) > 2) continue;
      for (let pi = 0; pi < 4; pi += 1) {
        const p = packScratchQuad[pi];
        if (pointInOpenPolyXY(p[0], p[1], m.outer) && !(m.inner && pointInOpenPolyXY(p[0], p[1], m.inner))) return false;
      }
      if (polyPolylineCloserThan(packScratchQuad, m.outerClosed, 1.5)) return false;
      if (m.innerClosed && polyPolylineCloserThan(packScratchQuad, m.innerClosed, 1.5)) return false;
    }
  }
  const scopeRoads = scope.roads;
  for (let i = 0; i < scopeRoads.length; i += 1) {
    const r = scopeRoads[i];
    const lim = r.half + 0.02;
    if (maxX + lim < r.minX || minX - lim > r.maxX || maxY + lim < r.minY || minY - lim > r.maxY) continue;
    const dax = r.ax - cx;
    const day = r.ay - cy;
    const dbx = r.bx - cx;
    const dby = r.by - cy;
    const va = dax * eNx + day * eNy;
    const vb = dbx * eNx + dby * eNy;
    const limV = hd + lim + 1e-9;
    if ((va <= -limV && vb <= -limV) || (va >= limV && vb >= limV)) continue;
    const ua = dax * eTx + day * eTy;
    const ub = dbx * eTx + dby * eTy;
    const limU = hw + lim + 1e-9;
    if ((ua <= -limU && ub <= -limU) || (ua >= limU && ub >= limU)) continue;
    const need = rad + lim;
    const rl2 = r.l2;
    let ru = rl2 > 1e-12 ? (-dax * r.dx - day * r.dy) / rl2 : 0;
    if (ru < 0) ru = 0;
    else if (ru > 1) ru = 1;
    const rqx = -dax - r.dx * ru;
    const rqy = -day - r.dy * ru;
    if (rqx * rqx + rqy * rqy >= need * need) continue;
    if (polySegCloserThan(packScratchQuad, r.ax, r.ay, r.bx, r.by, lim, minX, minY, maxX, maxY)) return false;
  }
  return true;
}

/** Dedicated monomorphic fast-path committer for perimeter-ring rectangles ONLY (compiles once, 0 deopts!). */
function packPerimeterCommit(
  st: PackBlockState,
  kind: StreetBlockKind,
  ridgeR2: number,
  ww: number,
  dd: number,
  needFrontCheck: boolean,
  skipCourt: boolean,
  cx: number,
  cy: number,
  extX: number,
  extY: number,
): boolean {
  const polyA = ww * dd;
  if (polyA < 0.75) return false;
  const minE = ww < dd ? ww : dd;
  const maxE = ww > dd ? ww : dd;
  if (minE * st.mpu < 5.0 || maxE > 3.75 * minE) return false;
  const minX = cx - extX;
  const maxX = cx + extX;
  const minY = cy - extY;
  const maxY = cy + extY;
  const hw = ww * 0.5;
  const hd = dd * 0.5;
  const rad = Math.sqrt(hw * hw + hd * hd);
  const placedLen = st.placedLen;
  if (edgePrepRes.hasNonObb && placedLen > 0 && packPerimeterCheckNonObb(placedLen, st.minGap, minX, maxX, minY, maxY)) {
    return false;
  }
  if (st.hasCourt && !skipCourt && packPerimeterHitsCourt(st, minX, maxX, minY, maxY, cx, cy)) {
    return false;
  }
  if (needFrontCheck && !st.isSuburb && st.localUrbanRoads.length > 0) {
    if (
      !isPolyStreetFronted(
        packScratchQuad,
        st.localUrbanRoads,
        st.zone === 'slum_tenement' ? 1.34 : 1.32,
        cx,
        cy,
        minE,
        rad * 2,
      )
    ) {
      return false;
    }
  }
  if (
    st.scopeHasObstacles &&
    !packPerimeterCheckClear(
      st,
      minX,
      maxX,
      minY,
      maxY,
      cx,
      cy,
      rad,
      edgeCtx.eTx,
      edgeCtx.eTy,
      edgeCtx.eNx,
      edgeCtx.eNy,
      hw,
      hd,
    )
  ) {
    return false;
  }
  if (placedLen >= plCap) growPlacedPool(placedLen + 1);
  plMinX[placedLen] = minX;
  plMaxX[placedLen] = maxX;
  plMinY[placedLen] = minY;
  plMaxY[placedLen] = maxY;
  plCx[placedLen] = cx;
  plCy[placedLen] = cy;
  plRad[placedLen] = rad;
  plUx[placedLen] = edgeCtx.eTx;
  plUy[placedLen] = edgeCtx.eTy;
  plHw[placedLen] = hw;
  plHd[placedLen] = hd;
  plPoly[placedLen] = EMPTY_POLY;
  st.placedLen = placedLen + 1;
  st.coveredArea += polyA;
  const q0 = packScratchQuad[0];
  const q1 = packScratchQuad[1];
  let q2x = packScratchQuad[2][0];
  let q2y = packScratchQuad[2][1];
  let q3x = packScratchQuad[3][0];
  let q3y = packScratchQuad[3][1];
  const rng = st.rng;
  const q2v: Vec2 = [q2x, q2y];
  const q3v: Vec2 = [q3x, q3y];
  let closedPoly: Vec2[];
  const isHistoricWingMorph =
    st.morphology === 'organic_medieval' ||
    st.morphology === 'river_metropolis' ||
    st.morphology === 'crescent_harbor' ||
    st.morphology === 'japanese_castletown';
  const notchChance =
    st.morphology === 'crescent_harbor'
      ? 0.56
      : st.zone === 'royal_civic' || st.zone === 'commercial_bustling'
        ? 0.42
        : st.dn < 0.50
          ? 0.52
          : 0.46;
  const useCompoundNotch =
    !st.isSuburb &&
    isHistoricWingMorph &&
    st.zone !== 'slum_tenement' &&
    hw > 0.92 &&
    hd > 1.05 &&
    rng.chance(notchChance);
  if (useCompoundNotch) {
    const variant = rng.nextInt(0, 3) as 0 | 1 | 2 | 3;
    closedPoly = buildCompoundNotchedPoly(q0, q1, q2v, q3v, variant, rng);
  } else {
    const isNonAxialEdge = Math.abs(edgeCtx.eTx) > 0.08 && Math.abs(edgeCtx.eTy) > 0.08;
    if (
      !st.isSuburb &&
      isNonAxialEdge &&
      st.zone !== 'royal_civic' &&
      hw > 0.85 &&
      hd > 1.1 &&
      rng.chance(0.44)
    ) {
      const taper = rng.range(0.06, 0.20) * hw;
      const tx = edgeCtx.eTx;
      const ty = edgeCtx.eTy;
      if (rng.chance(0.5)) {
        q2x -= tx * taper;
        q2y -= ty * taper;
      } else {
        q3x += tx * taper;
        q3y += ty * taper;
      }
    }
    const p0: Vec2 = [Math.round(q0[0] * 100) / 100, Math.round(q0[1] * 100) / 100];
    closedPoly = [
      p0,
      [Math.round(q1[0] * 100) / 100, Math.round(q1[1] * 100) / 100],
      [Math.round(q2x * 100) / 100, Math.round(q2y * 100) / 100],
      [Math.round(q3x * 100) / 100, Math.round(q3y * 100) / 100],
      p0,
    ];
    if (
      !st.isSuburb &&
      (st.morphology === 'haussmann_baroque' || st.morphology === 'river_metropolis') &&
      st.out.length === 0 &&
      hw > 0.9 &&
      hd > 0.9
    ) {
      closedPoly = applyCornerPanCoupe(closedPoly, rng.chance(0.5) ? 0 : 1, Math.min(0.65, hw * 0.26));
    }
  }
  const palette = st.palette;
  const roofColor = palette[rng.nextInt(0, palette.length - 1)];
  let heightTier: 1 | 2 | 3 = 1;
  if (!st.isSuburb) {
    const prof = st.prof;
    const u = rng.next();
    if (kind === 'core' && u < prof.tier3Prob + 0.15) heightTier = 3;
    else if (u < prof.tier3Prob) heightTier = 3;
    else if (u < prof.tier2Prob) heightTier = 2;
  }
  st.out.push(
    enrichBuildingStyle(
      {
        id: `${st.idPrefix}-${st.blkId}-${st.out.length}`,
        polygon: closedPoly,
        kind,
        roofColor,
        heightTier,
        ringRole: st.role,
        ridgeAngle: ridgeR2,
        zoneArchetype: st.zone,
      },
      st.morphology,
      st.zone,
      heightTier,
      rng,
      st.morphologySubtype,
    ),
  );
  return true;
}

/** General committer for noble U/L manors, corner L-compounds, Pass 3 infill, and hollow fallbacks. */
function packGeneralCommit(
  st: PackBlockState,
  poly: Vec2[],
  kind: StreetBlockKind,
  ridge: number,
  skipSimple = false,
  placedLimit = -1,
  knownW = 0,
  knownD = 0,
  requireFronted = true,
  rectUx = 0,
  rectUy = 0,
): boolean {
  const nPoly = poly.length;
  let minX = poly[0][0];
  let maxX = minX;
  let minY = poly[0][1];
  let maxY = minY;
  for (let i = 1; i < nPoly; i += 1) {
    const px = poly[i][0];
    const py = poly[i][1];
    if (px < minX) minX = px;
    else if (px > maxX) maxX = px;
    if (py < minY) minY = py;
    else if (py > maxY) maxY = py;
  }
  const Fc = st.Fc;
  if (minX < Fc.minX || maxX > Fc.maxX || minY < Fc.minY || maxY > Fc.maxY) return false;
  if (!skipSimple && !isSimplePoly(poly)) return false;
  let polyA: number;
  let hw = 0;
  let hd = 0;
  let ux = rectUx;
  let uy = rectUy;
  let minSide = 0;
  if (knownW > 0 && knownD > 0) {
    polyA = knownW * knownD;
    if (polyA < 0.75) return false;
    const minE = knownW < knownD ? knownW : knownD;
    const maxE = knownW > knownD ? knownW : knownD;
    const maxAspect = st.morphology === 'soviet_mikrorayon' ? 6.5 : 3.75;
    if (minE * st.mpu < 5.0 || maxE / Math.max(1e-4, minE) > maxAspect) return false;
    minSide = minE;
    hw = knownW * 0.5;
    hd = knownD * 0.5;
    if (ux === 0 && uy === 0 && nPoly === 4) {
      const ex = poly[1][0] - poly[0][0];
      const ey = poly[1][1] - poly[0][1];
      const el = Math.hypot(ex, ey);
      if (el > 1e-6) {
        ux = ex / el;
        uy = ey / el;
      }
    }
  } else {
    polyA = Math.abs(signedArea(poly));
    if (polyA < 0.75) return false;
    if (nPoly === 4) {
      const ew = dist(poly[0], poly[1]);
      const eh = dist(poly[1], poly[2]);
      const minE = ew < eh ? ew : eh;
      const maxE = ew > eh ? ew : eh;
      const maxAspect = st.morphology === 'soviet_mikrorayon' ? 6.5 : 3.75;
    if (minE * st.mpu < 5.0 || maxE / Math.max(1e-4, minE) > maxAspect) return false;
      minSide = minE;
    }
  }
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const hasObb = nPoly === 4 && hw > 0 && hd > 0 && (ux !== 0 || uy !== 0);
  const rad = hasObb
    ? Math.sqrt(hw * hw + hd * hd)
    : Math.sqrt((maxX - cx) * (maxX - cx) + (maxY - cy) * (maxY - cy));
  const placedLen = st.placedLen;
  const pLim = placedLimit >= 0 && placedLimit < placedLen ? placedLimit : placedLen;
  const minGap = st.minGap;
  for (let i = 0; i < pLim; i += 1) {
    if (
      minX - plMaxX[i] >= minGap ||
      plMinX[i] - maxX >= minGap ||
      minY - plMaxY[i] >= minGap ||
      plMinY[i] - maxY >= minGap
    ) {
      continue;
    }
    const ddx = cx - plCx[i];
    const ddy = cy - plCy[i];
    const rSum = rad + plRad[i] + minGap;
    if (ddx * ddx + ddy * ddy >= rSum * rSum) continue;
    if (hasObb && plHw[i] > 0) {
      if (obbCloserThan(cx, cy, ux, uy, hw, hd, plCx[i], plCy[i], plUx[i], plUy[i], plHw[i], plHd[i], minGap)) {
        return false;
      }
    } else if (polyPolyCloserThan(poly, plPoly[i], minGap)) {
      return false;
    }
  }
  const fcOpen = st.fcOpen;
  for (let i = nPoly - 1; i >= 0; i -= 1) {
    if (!pointInOpenPolyXY(poly[i][0], poly[i][1], fcOpen)) return false;
  }
  if (st.hasCourt && !(maxX < st.courtMinX || minX > st.courtMaxX || maxY < st.courtMinY || minY > st.courtMaxY)) {
    const court = st.court;
    for (let i = 0; i < nPoly; i += 1) {
      const px = poly[i][0];
      const py = poly[i][1];
      if (px >= st.courtMinX && px <= st.courtMaxX && py >= st.courtMinY && py <= st.courtMaxY && pointInOpenPolyXY(px, py, court)) {
        return false;
      }
    }
    if (hasObb) {
      if (cx >= st.courtMinX && cx <= st.courtMaxX && cy >= st.courtMinY && cy <= st.courtMaxY && pointInOpenPolyXY(cx, cy, court)) {
        return false;
      }
    } else {
      const c = polygonCentroid(poly);
      if (c[0] >= st.courtMinX && c[0] <= st.courtMaxX && c[1] >= st.courtMinY && c[1] <= st.courtMaxY && pointInOpenPolyXY(c[0], c[1], court)) {
        return false;
      }
    }
  }
  if (!st.isSuburb && requireFronted && st.localUrbanRoads.length > 0) {
    if (
      !isPolyStreetFronted(
        poly,
        st.localUrbanRoads,
        st.zone === 'slum_tenement' ? 1.34 : 1.32,
        cx,
        cy,
        minSide,
        minSide > 0 ? rad * 2 : 0,
      )
    ) {
      return false;
    }
  }
  if (st.scopeHasObstacles) {
    packCandBB.minX = minX;
    packCandBB.minY = minY;
    packCandBB.maxX = maxX;
    packCandBB.maxY = maxY;
    if (!buildingIsClear(poly, st.ctx, st.clearScope, packCandBB, cx, cy, rad)) return false;
  }
  if (placedLen >= plCap) growPlacedPool(placedLen + 1);
  plMinX[placedLen] = minX;
  plMaxX[placedLen] = maxX;
  plMinY[placedLen] = minY;
  plMaxY[placedLen] = maxY;
  plCx[placedLen] = cx;
  plCy[placedLen] = cy;
  plRad[placedLen] = rad;
  plUx[placedLen] = ux;
  plUy[placedLen] = uy;
  plHw[placedLen] = hasObb ? hw : 0;
  plHd[placedLen] = hasObb ? hd : 0;
  plPoly[placedLen] = hasObb
    ? EMPTY_POLY
    : poly === packScratchQuad
      ? [
          [poly[0][0], poly[0][1]],
          [poly[1][0], poly[1][1]],
          [poly[2][0], poly[2][1]],
          [poly[3][0], poly[3][1]],
        ]
      : poly;
  st.placedLen = placedLen + 1;
  st.coveredArea += polyA;
  const closedPoly: Vec2[] = [];
  for (let i = 0; i < nPoly; i += 1) {
    closedPoly.push([r2(poly[i][0]), r2(poly[i][1])]);
  }
  closedPoly.push(closedPoly[0]);
  const palette = st.palette;
  const hTier = pickPackHeightTier(st.isSuburb, st.prof, st.rng, kind);
  st.out.push(
    enrichBuildingStyle(
      {
        id: `${st.idPrefix}-${st.blkId}-${st.out.length}`,
        polygon: closedPoly,
        kind,
        roofColor: palette[st.rng.nextInt(0, palette.length - 1)],
        heightTier: hTier,
        ringRole: st.role,
        ridgeAngle: r2(normalizeAngle(ridge)),
        zoneArchetype: st.zone,
      },
      st.morphology,
      st.zone,
      hTier,
      st.rng,
      st.morphologySubtype,
    ),
  );
  return true;
}

function ringFarEdgeDist(
  eAx: number,
  eAy: number,
  eBx: number,
  eBy: number,
  maxEdgeReach: number,
  localUrbanRoads: readonly UrbanFrontRoadSeg[],
): number {
  const eMinX = eAx < eBx ? eAx : eBx;
  const eMaxX = eAx > eBx ? eAx : eBx;
  const eMinY = eAy < eBy ? eAy : eBy;
  const eMaxY = eAy > eBy ? eAy : eBy;
  let minSegRoadD = Infinity;
  const n = localUrbanRoads.length;
  for (let ri = 0; ri < n; ri += 1) {
    const r = localUrbanRoads[ri];
    const hw = r.halfW;
    const cap = (minSegRoadD < maxEdgeReach ? minSegRoadD : maxEdgeReach) + hw;
    if (eMaxX + cap < r.minX || eMinX - cap > r.maxX || eMaxY + cap < r.minY || eMinY - cap > r.maxY) {
      continue;
    }
    const d2 = segSegDistSqXY(eAx, eAy, eBx, eBy, r.ax, r.ay, r.bx, r.by);
    if (d2 >= cap * cap) continue;
    const ed = Math.sqrt(d2) - hw;
    const clampedEd = ed > 0 ? ed : 0;
    if (clampedEd < minSegRoadD) {
      minSegRoadD = clampedEd;
      if (clampedEd === 0) break;
    }
  }
  return minSegRoadD;
}

function buildEdgeBlockedSpans(
  eoLen: number,
  eLen: number,
  hg: number,
  minGap: number,
  frontHiVal: number,
  frontOffLo: number,
  dAbsMinU: number,
  minJumpW: number,
): boolean {
  packBlkLen = 0;
  const v1 = frontHiVal + 0.04;
  const v2 = (frontHiVal + frontOffLo + dAbsMinU) * 0.5;
  const v3 = frontOffLo + dAbsMinU - 0.04;
  for (let k = 0; k < eoLen; k += 1) {
    const cV = eoV[k];
    const hV = eoHV[k];
    if (v3 <= cV - hV || v1 >= cV + hV) continue;
    const ax = eoAbsUx[k];
    const ay = eoAbsUy[k];
    const cU = eoU[k];
    if (ax < 1e-3 || ay < 1e-3) {
      const spanU = eoHU[k] + hg;
      const u0 = cU - spanU + 0.01;
      const u1 = cU + spanU + 0.005;
      if (u1 > u0 && u1 > 0 && u0 < eLen) {
        pushPackBlkSpan(u0 < 0 ? 0 : u0, u1 > eLen ? eLen : u1);
      }
    } else {
      const qUx = eoUx[k];
      const qUy = eoUy[k];
      const invUx = 1 / qUx;
      const invUy = 1 / qUy;
      const qHw = eoBW[k] - hg;
      const qHd = eoBD[k] - hg;
      for (let vi = 0; vi < 3; vi += 1) {
        const vT = vi === 0 ? v1 : vi === 1 ? v2 : v3;
        const dv = vT - cV;
        if ((dv < 0 ? -dv : dv) >= hV) continue;
        const c1 = dv * qUy;
        let a1 = (-qHw - c1) * invUx;
        let b1 = (qHw - c1) * invUx;
        if (a1 > b1) {
          const tmp = a1;
          a1 = b1;
          b1 = tmp;
        }
        const c2 = dv * qUx;
        let a2 = (c2 - qHd) * invUy;
        let b2 = (c2 + qHd) * invUy;
        if (a2 > b2) {
          const tmp = a2;
          a2 = b2;
          b2 = tmp;
        }
        const lo = a1 > a2 ? a1 : a2;
        const hi = b1 < b2 ? b1 : b2;
        if (hi <= lo) continue;
        const u0 = cU + lo + 0.01;
        const u1 = cU + hi + minGap + 0.01;
        if (u1 > u0 && u1 > 0 && u0 < eLen) {
          pushPackBlkSpan(u0 < 0 ? 0 : u0, u1 > eLen ? eLen : u1);
        }
      }
    }
  }
  if (packBlkLen > 1) {
    for (let i = 1; i < packBlkLen; i += 1) {
      const keyL = packBlkLo[i];
      const keyH = packBlkHi[i];
      let j = i - 1;
      while (j >= 0 && packBlkLo[j] > keyL) {
        packBlkLo[j + 1] = packBlkLo[j];
        packBlkHi[j + 1] = packBlkHi[j];
        j -= 1;
      }
      packBlkLo[j + 1] = keyL;
      packBlkHi[j + 1] = keyH;
    }
    let wr = 0;
    for (let i = 1; i < packBlkLen; i += 1) {
      if (packBlkLo[i] <= packBlkHi[wr] + 0.02) {
        if (packBlkHi[i] > packBlkHi[wr]) packBlkHi[wr] = packBlkHi[i];
      } else {
        wr += 1;
        packBlkLo[wr] = packBlkLo[i];
        packBlkHi[wr] = packBlkHi[i];
      }
    }
    packBlkLen = wr + 1;
  }
  if (packBlkLen > 0) {
    let cursor = 0;
    let hasFreeGap = false;
    for (let m = 0; m < packBlkLen; m += 1) {
      if (packBlkLo[m] - cursor >= minJumpW) {
        hasFreeGap = true;
        break;
      }
      if (packBlkHi[m] > cursor) cursor = packBlkHi[m];
    }
    if (!hasFreeGap && eLen - cursor < minJumpW) return false;
  }
  return true;
}

/** Monomorphic shared context for edge-level and step-level perimeter packing (eliminates 48-arg stack spills & Smi->double deopts!). */
const edgeCtx = {
  eTx: 0.5,
  eTy: 0.5,
  eNx: 0.5,
  eNy: 0.5,
  absETx: 0.5,
  absETy: 0.5,
  absENx: 0.5,
  absENy: 0.5,
  edgeRidge0: 0.5,
  edgeRidge1: 0.5,
  p0x: 0.5,
  p0y: 0.5,
  s: 0.5,
  frontOff: 0.5,
  fHi: 0.5,
  wCand0: 0.5,
  wCand1: 0.5,
  wCand2: 0.5,
  nTrials: 0,
  dTrial0: 0.5,
  dTrial1: 0.5,
  dTrial2: 0.5,
  hg: 0.5,
  eoLen: 0,
  eoOtherLen: 0,
  trackPrevSameEdge: false,
  baseRoadOff: 0.5,
  frontFactorSafe: 0.5,
  maxEdgeFactor: 0.5,
  needSFrontGuard: false,
  c0RoadD: 0.5,
  c0BestIdx: 0,
  c0Eave0: 0.5,
  courtMinV: 0.5,
  courtMaxV: 0.5,
  courtMinU: 0.5,
  courtMaxU: 0.5,
  fcEdgeN: 0,
  fcMaxV: 0.5,
  band2MaxV: 0.5,
  dIn0: 0,
  bHi0: 0.5,
  p3x0: 0.5,
  p3y0: 0.5,
  frontTwoFast: false,
  fV00: 0.5,
  fU00: 0.5,
  fSl0: 0.5,
  fV01: 0.5,
  fU01: 0.5,
  fSl1: 0.5,
};

/** Cold <1% helper for non-convex Fc perimeter trials so packPerimeterRing stays tiny & deopt-free. */
function packPerimeterNonConvexStep(st: PackBlockState, kind: StreetBlockKind): number {
  const Fc = st.Fc;
  const fcOpen = st.fcOpen;
  const p0x = edgeCtx.p0x;
  const p0y = edgeCtx.p0y;
  const s = edgeCtx.s;
  const frontOff = edgeCtx.frontOff;
  const eTx = edgeCtx.eTx;
  const eTy = edgeCtx.eTy;
  const eNx = edgeCtx.eNx;
  const eNy = edgeCtx.eNy;
  const absETx = edgeCtx.absETx;
  const absETy = edgeCtx.absETy;
  const absENx = edgeCtx.absENx;
  const absENy = edgeCtx.absENy;
  const edgeRidge0 = edgeCtx.edgeRidge0;
  const edgeRidge1 = edgeCtx.edgeRidge1;
  const wCand0 = edgeCtx.wCand0;
  const wCand1 = edgeCtx.wCand1;
  const wCand2 = edgeCtx.wCand2;
  const nTrials = edgeCtx.nTrials;
  const dTrial0 = edgeCtx.dTrial0;
  const dTrial1 = edgeCtx.dTrial1;
  const dTrial2 = edgeCtx.dTrial2;
  const hg = edgeCtx.hg;
  const eoLen = edgeCtx.eoLen;
  const eoOtherLen = edgeCtx.eoOtherLen;
  const trackPrevSameEdge = edgeCtx.trackPrevSameEdge;
  const baseRoadOff = edgeCtx.baseRoadOff;
  const frontFactorSafe = edgeCtx.frontFactorSafe;
  const maxEdgeFactor = edgeCtx.maxEdgeFactor;
  const needSFrontGuard = edgeCtx.needSFrontGuard;
  const c0RoadD = edgeCtx.c0RoadD;
  const c0BestIdx = edgeCtx.c0BestIdx;
  const c0Eave0 = edgeCtx.c0Eave0;
  const courtMinV = edgeCtx.courtMinV;
  let dIn0 = -1;
  let dIn1 = -1;
  let dIn2 = -1;
  let p3x0 = 0.5;
  let p3y0 = 0.5;
  let p3x1 = 0.5;
  let p3y1 = 0.5;
  let p3x2 = 0.5;
  let p3y2 = 0.5;
  packScratchQuad[0][0] = p0x;
  packScratchQuad[0][1] = p0y;
  for (let wi = 0; wi < 3; wi += 1) {
    const ww = wi === 0 ? wCand0 : wi === 1 ? wCand1 : wCand2;
    if (ww < 0) continue;
    const hw = ww * 0.5;
    const aW = hw + hg;
    const candU = s + hw;
    let wIn = -1;
    let p1x = 0.5;
    let p1y = 0.5;
    for (let ti = 0; ti < nTrials; ti += 1) {
      if (ti === 0 ? dIn0 === 0 : ti === 1 ? dIn1 === 0 : dIn2 === 0) continue;
      const dd = ti === 0 ? dTrial0 : ti === 1 ? dTrial1 : dTrial2;
      const minSide = ww < dd ? ww : dd;
      let needFrontCheck = !(baseRoadOff + dd * 0.5 <= frontFactorSafe * minSide);
      if (needSFrontGuard) {
        if (wi === 0 && ti === 0 && c0BestIdx >= 0) {
          const lim0 = maxEdgeFactor * c0Eave0;
          if (c0RoadD > lim0 + 1e-6) continue;
          if (c0RoadD <= lim0 - 1e-6) needFrontCheck = false;
        } else {
          const dw = (wCand0 - ww) * 0.5;
          const ddDiff = (dTrial0 - dd) * 0.5;
          const shift = Math.sqrt(dw * dw + ddDiff * ddDiff);
          if (c0RoadD - shift > maxEdgeFactor * Math.sqrt(ww * ww + dd * dd) + 0.01) continue;
        }
      }
      const hd = dd * 0.5;
      const aD = hd + hg;
      const candV = frontOff + hd;
      let hitObs = false;
      for (let k = 0; k < eoLen; k += 1) {
        const du = candU - eoU[k];
        if ((du < 0 ? -du : du) >= aW + eoHU[k]) continue;
        const dv = candV - eoV[k];
        if ((dv < 0 ? -dv : dv) >= aD + eoHV[k]) continue;
        const ax = eoAbsUx[k];
        const ay = eoAbsUy[k];
        const p1s = du * eoUx[k] + dv * eoUy[k];
        if ((p1s < 0 ? -p1s : p1s) >= eoBW[k] + aW * ax + aD * ay) continue;
        const p2s = -du * eoUy[k] + dv * eoUx[k];
        if ((p2s < 0 ? -p2s : p2s) >= eoBD[k] + aW * ay + aD * ax) continue;
        hitObs = true;
        break;
      }
      if (hitObs) continue;
      if (ti === 0) {
        if (dIn0 < 0) {
          p3x0 = p0x + eNx * dd;
          p3y0 = p0y + eNy * dd;
          dIn0 =
            p3x0 >= Fc.minX && p3x0 <= Fc.maxX && p3y0 >= Fc.minY && p3y0 <= Fc.maxY && pointInOpenPolyXY(p3x0, p3y0, fcOpen)
              ? 1
              : 0;
        }
        if (dIn0 === 0) continue;
      } else if (ti === 1) {
        if (dIn1 < 0) {
          p3x1 = p0x + eNx * dd;
          p3y1 = p0y + eNy * dd;
          dIn1 =
            p3x1 >= Fc.minX && p3x1 <= Fc.maxX && p3y1 >= Fc.minY && p3y1 <= Fc.maxY && pointInOpenPolyXY(p3x1, p3y1, fcOpen)
              ? 1
              : 0;
        }
        if (dIn1 === 0) continue;
      } else {
        if (dIn2 < 0) {
          p3x2 = p0x + eNx * dd;
          p3y2 = p0y + eNy * dd;
          dIn2 =
            p3x2 >= Fc.minX && p3x2 <= Fc.maxX && p3y2 >= Fc.minY && p3y2 <= Fc.maxY && pointInOpenPolyXY(p3x2, p3y2, fcOpen)
              ? 1
              : 0;
        }
        if (dIn2 === 0) continue;
      }
      if (wIn < 0) {
        p1x = p0x + eTx * ww;
        p1y = p0y + eTy * ww;
        wIn =
          p1x >= Fc.minX && p1x <= Fc.maxX && p1y >= Fc.minY && p1y <= Fc.maxY && pointInOpenPolyXY(p1x, p1y, fcOpen)
            ? 1
            : 0;
      }
      if (wIn === 0) break;
      const p2x = p1x + eNx * dd;
      const p2y = p1y + eNy * dd;
      if (
        p2x < Fc.minX ||
        p2x > Fc.maxX ||
        p2y < Fc.minY ||
        p2y > Fc.maxY ||
        !pointInOpenPolyXY(p2x, p2y, fcOpen)
      ) {
        continue;
      }
      packScratchQuad[1][0] = p1x;
      packScratchQuad[1][1] = p1y;
      packScratchQuad[2][0] = p2x;
      packScratchQuad[2][1] = p2y;
      packScratchQuad[3][0] = ti === 0 ? p3x0 : ti === 1 ? p3x1 : p3x2;
      packScratchQuad[3][1] = ti === 0 ? p3y0 : ti === 1 ? p3y1 : p3y2;
      const ridgeR2 = ww >= dd * 0.48 ? edgeRidge0 : edgeRidge1;
      if (
        packPerimeterCommit(
          st,
          kind,
          ridgeR2,
          ww,
          dd,
          needFrontCheck,
          frontOff + dd < courtMinV,
          p0x + eTx * hw + eNx * hd,
          p0y + eTy * hw + eNy * hd,
          absETx * hw + absENx * hd,
          absETy * hw + absENy * hd,
        )
      ) {
        if (trackPrevSameEdge) packPerimeterRecordSameEdge(eoOtherLen, candU, candV, aW, aD);
        return ww;
      }
    }
  }
  return -1;
}

const edgePrepRes = {
  skip: false,
  edgeRoadD: 0.5,
  eoOtherLen: 0,
  hasNonObb: false,
  edgeHasObstacles: false,
  fcEdgeN: 0,
  courtMinV: 0.5,
};

function packPerimeterEdgePrep(
  st: PackBlockState,
  e: RingEdge,
  maxEdgeReach: number,
  fastSafeEdgeD: number,
  maxCandV: number,
  hg: number,
  frontHiVal: number,
  dAbsMinU: number,
  minJumpW: number,
): void {
  const isSuburb = st.isSuburb;
  const localUrbanRoads = st.localUrbanRoads;
  const eAx = e.a[0];
  const eAy = e.a[1];
  const eBx = e.b[0];
  const eBy = e.b[1];
  const eTx = e.tx;
  const eTy = e.ty;
  const eNx = e.nx;
  const eNy = e.ny;
  let edgeRoadD = Infinity;
  if (!isSuburb && localUrbanRoads.length > 0) {
    const dM = minUrbanRoadDistFast((eAx + eBx) * 0.5, (eAy + eBy) * 0.5, localUrbanRoads);
    if (lastBestUrbanIdx > 0) {
      const idx = lastBestUrbanIdx;
      const tmp = localUrbanRoads[0];
      localUrbanRoads[0] = localUrbanRoads[idx];
      localUrbanRoads[idx] = tmp;
    }
    if (dM <= maxEdgeReach) {
      if (0 < st.blockMinEdgeRoadD) st.blockMinEdgeRoadD = 0;
      const r0 = localUrbanRoads[0];
      const r0hw = r0.halfW;
      const r0ax = r0.ax;
      const r0ay = r0.ay;
      const r0dx = r0.dx;
      const r0dy = r0.dy;
      const r0l2 = r0.l2;
      const dA0Cap = fastSafeEdgeD + r0hw;
      const dA0CapSq = dA0Cap * dA0Cap;
      let r0uA = r0l2 > 1e-12 ? ((eAx - r0ax) * r0dx + (eAy - r0ay) * r0dy) / r0l2 : 0;
      if (r0uA < 0) r0uA = 0;
      else if (r0uA > 1) r0uA = 1;
      const dA0qx = eAx - (r0ax + r0dx * r0uA);
      const dA0qy = eAy - (r0ay + r0dy * r0uA);
      const dA0Sq = dA0qx * dA0qx + dA0qy * dA0qy;
      let dA: number;
      if (dA0Sq <= dA0CapSq) {
        const d0 = Math.sqrt(dA0Sq) - r0hw;
        dA = d0 > 0 ? d0 : 0;
      } else {
        dA = minUrbanRoadDistFast(eAx, eAy, localUrbanRoads);
      }
      let r0uB = r0l2 > 1e-12 ? ((eBx - r0ax) * r0dx + (eBy - r0ay) * r0dy) / r0l2 : 0;
      if (r0uB < 0) r0uB = 0;
      else if (r0uB > 1) r0uB = 1;
      const dB0qx = eBx - (r0ax + r0dx * r0uB);
      const dB0qy = eBy - (r0ay + r0dy * r0uB);
      const dB0Sq = dB0qx * dB0qx + dB0qy * dB0qy;
      let dB: number;
      if (dB0Sq <= dA0CapSq) {
        const d0 = Math.sqrt(dB0Sq) - r0hw;
        dB = d0 > 0 ? d0 : 0;
      } else {
        dB = minUrbanRoadDistFast(eBx, eBy, localUrbanRoads);
      }
      edgeRoadD = dA > dB ? (dA > dM ? dA : dM) : dB > dM ? dB : dM;
    } else {
      const dA = minUrbanRoadDistFast(eAx, eAy, localUrbanRoads);
      const dB = minUrbanRoadDistFast(eBx, eBy, localUrbanRoads);
      if (dA > maxEdgeReach && dB > maxEdgeReach) {
        const minSegRoadD = ringFarEdgeDist(eAx, eAy, eBx, eBy, maxEdgeReach, localUrbanRoads);
        if (minSegRoadD < st.blockMinEdgeRoadD) st.blockMinEdgeRoadD = minSegRoadD;
        if (minSegRoadD > maxEdgeReach) {
          edgePrepRes.skip = true;
          return;
        }
      } else {
        const minEnd = dA < dB ? dA : dB;
        if (minEnd < st.blockMinEdgeRoadD) st.blockMinEdgeRoadD = minEnd;
      }
      edgeRoadD = dA > dB ? (dA > dM ? dA : dM) : dB > dM ? dB : dM;
    }
  }
  const placedLen = st.placedLen;
  let eoOtherLen = 0;
  let hasNonObb = false;
  if (placedLen >= plCap) growPlacedPool(placedLen + 16);
  for (let pi = 0; pi < placedLen; pi += 1) {
    const qHw = plHw[pi];
    if (qHw <= 0) {
      hasNonObb = true;
      continue;
    }
    const rx = plCx[pi] - eAx;
    const ry = plCy[pi] - eAy;
    const cu = rx * eTx + ry * eTy;
    const cv = rx * eNx + ry * eNy;
    const qUx = plUx[pi] * eTx + plUy[pi] * eTy;
    const qUy = plUx[pi] * eNx + plUy[pi] * eNy;
    const ax = qUx < 0 ? -qUx : qUx;
    const ay = qUy < 0 ? -qUy : qUy;
    const bW = qHw + hg;
    const bD = plHd[pi] + hg;
    const hU = bW * ax + bD * ay;
    const hV = bW * ay + bD * ax;
    if (cv - hV >= maxCandV || cu + hU <= -hg || cu - hU >= e.len + hg) continue;
    eoU[eoOtherLen] = cu;
    eoV[eoOtherLen] = cv;
    eoUx[eoOtherLen] = qUx;
    eoUy[eoOtherLen] = qUy;
    eoAbsUx[eoOtherLen] = ax;
    eoAbsUy[eoOtherLen] = ay;
    eoBW[eoOtherLen] = bW;
    eoBD[eoOtherLen] = bD;
    eoHU[eoOtherLen] = hU;
    eoHV[eoOtherLen] = hV;
    eoOtherLen += 1;
  }
  packBlkLen = 0;
  if (!isSuburb && eoOtherLen > 0 && frontHiVal + 0.1 < st.prof.frontOffLo + dAbsMinU) {
    if (!buildEdgeBlockedSpans(eoOtherLen, e.len, hg, st.minGap, frontHiVal, st.prof.frontOffLo, dAbsMinU, minJumpW)) {
      edgePrepRes.skip = true;
      return;
    }
  }
  let fcEdgeN = 0;
  let frontTwoFast = false;
  let fcMaxV = -Infinity;
  let band2MaxV = -Infinity;
  if (st.fcConvex && st.fcOpen.length < fcLocalU.length) {
    const fcOpen = st.fcOpen;
    const fcLen = fcOpen.length;
    const fLo = st.prof.frontOffLo;
    for (let k = 0; k < fcLen; k += 1) {
      const rx = fcOpen[k][0] - eAx;
      const ry = fcOpen[k][1] - eAy;
      fcLocalU[k] = rx * eTx + ry * eTy;
      const lv = rx * eNx + ry * eNy;
      fcLocalV[k] = lv;
      if (lv > fcMaxV) fcMaxV = lv;
    }
    fcLocalU[fcLen] = fcLocalU[0];
    fcLocalV[fcLen] = fcLocalV[0];
    let fCnt = 0;
    let fI0 = -1;
    let fI1 = -1;
    for (let k = 0; k < fcLen; k += 1) {
      const v0 = fcLocalV[k];
      const v1 = fcLocalV[k + 1];
      const dv = v1 - v0;
      if (dv > 1e-7 || dv < -1e-7) {
        const vLo = v0 < v1 ? v0 : v1;
        const vHi = v0 > v1 ? v0 : v1;
        if (vHi <= fLo) continue;
        fcEVLo[fcEdgeN] = vLo;
        fcEVHi[fcEdgeN] = vHi;
        fcEV0[fcEdgeN] = v0;
        fcEU0[fcEdgeN] = fcLocalU[k];
        fcESlope[fcEdgeN] = (fcLocalU[k + 1] - fcLocalU[k]) / dv;
        if (vLo <= frontHiVal && vHi > fLo) {
          if (vLo <= fLo && vHi > frontHiVal) {
            if (fCnt === 0) fI0 = fcEdgeN;
            else if (fCnt === 1) fI1 = fcEdgeN;
          } else {
            fCnt = 99;
          }
          fCnt += 1;
        }
        fcEdgeN += 1;
      }
    }
    if (fCnt === 2 && fI0 >= 0 && fI1 >= 0) {
      frontTwoFast = true;
      edgeCtx.fV00 = fcEV0[fI0];
      edgeCtx.fU00 = fcEU0[fI0];
      edgeCtx.fSl0 = fcESlope[fI0];
      edgeCtx.fV01 = fcEV0[fI1];
      edgeCtx.fU01 = fcEU0[fI1];
      edgeCtx.fSl1 = fcESlope[fI1];
      let b2Max = fcEVHi[fI0] < fcEVHi[fI1] ? fcEVHi[fI0] : fcEVHi[fI1];
      for (let k = 0; k < fcEdgeN; k += 1) {
        if (k === fI0 || k === fI1) continue;
        if (fcEVLo[k] < b2Max) b2Max = fcEVLo[k];
      }
      band2MaxV = b2Max;
    }
  }
  edgeCtx.frontTwoFast = frontTwoFast;
  edgeCtx.fcMaxV = fcMaxV;
  edgeCtx.band2MaxV = band2MaxV;
  let courtMinV = Infinity;
  let courtMaxV = -Infinity;
  let courtMinU = Infinity;
  let courtMaxU = -Infinity;
  if (st.hasCourt) {
    const court = st.court;
    for (let k = 0; k < court.length; k += 1) {
      const rx = court[k][0] - eAx;
      const ry = court[k][1] - eAy;
      const cu = rx * eTx + ry * eTy;
      const cv = rx * eNx + ry * eNy;
      if (cv < courtMinV) courtMinV = cv;
      if (cv > courtMaxV) courtMaxV = cv;
      if (cu < courtMinU) courtMinU = cu;
      if (cu > courtMaxU) courtMaxU = cu;
    }
  }
  edgeCtx.courtMaxV = courtMaxV;
  edgeCtx.courtMinU = courtMinU;
  edgeCtx.courtMaxU = courtMaxU;
  edgePrepRes.skip = false;
  edgePrepRes.edgeRoadD = edgeRoadD;
  edgePrepRes.eoOtherLen = eoOtherLen;
  edgePrepRes.hasNonObb = hasNonObb;
  edgePrepRes.fcEdgeN = fcEdgeN;
  edgePrepRes.courtMinV = courtMinV;
}

function packPerimeterRecordSameEdge(
  eoOtherLen: number,
  candU: number,
  candV: number,
  aW: number,
  aD: number,
): void {
  if (eoOtherLen >= plCap) growPlacedPool(eoOtherLen + 16);
  eoU[eoOtherLen] = candU;
  eoV[eoOtherLen] = candV;
  eoUx[eoOtherLen] = 1;
  eoUy[eoOtherLen] = 0;
  eoAbsUx[eoOtherLen] = 1;
  eoAbsUy[eoOtherLen] = 0;
  eoBW[eoOtherLen] = aW;
  eoBD[eoOtherLen] = aD;
  eoHU[eoOtherLen] = aW;
  eoHV[eoOtherLen] = aD;
}

/** Multi-trial convex fallback helper when primary (wCand0, dTrial0) did not place (2 params, 0 stack-spill deopts!). */
function packPerimeterConvexFallback(st: PackBlockState, kind: StreetBlockKind): number {
  const p0x = edgeCtx.p0x;
  const p0y = edgeCtx.p0y;
  const s = edgeCtx.s;
  const frontOff = edgeCtx.frontOff;
  const fHi = edgeCtx.fHi;
  const eTx = edgeCtx.eTx;
  const eTy = edgeCtx.eTy;
  const eNx = edgeCtx.eNx;
  const eNy = edgeCtx.eNy;
  const absETx = edgeCtx.absETx;
  const absETy = edgeCtx.absETy;
  const absENx = edgeCtx.absENx;
  const absENy = edgeCtx.absENy;
  const edgeRidge0 = edgeCtx.edgeRidge0;
  const edgeRidge1 = edgeCtx.edgeRidge1;
  const wCand0 = edgeCtx.wCand0;
  const wCand1 = edgeCtx.wCand1;
  const wCand2 = edgeCtx.wCand2;
  const nTrials = edgeCtx.nTrials;
  const dTrial0 = edgeCtx.dTrial0;
  const dTrial1 = edgeCtx.dTrial1;
  const dTrial2 = edgeCtx.dTrial2;
  const hg = edgeCtx.hg;
  const eoLen = edgeCtx.eoLen;
  const eoOtherLen = edgeCtx.eoOtherLen;
  const trackPrevSameEdge = edgeCtx.trackPrevSameEdge;
  const baseRoadOff = edgeCtx.baseRoadOff;
  const frontFactorSafe = edgeCtx.frontFactorSafe;
  const maxEdgeFactor = edgeCtx.maxEdgeFactor;
  const needSFrontGuard = edgeCtx.needSFrontGuard;
  const c0RoadD = edgeCtx.c0RoadD;
  const courtMinV = edgeCtx.courtMinV;
  const courtMaxV = edgeCtx.courtMaxV;
  const courtMinU = edgeCtx.courtMinU;
  const courtMaxU = edgeCtx.courtMaxU;
  const hasCourt = st.hasCourt;
  const court = st.court;
  const cMinX = st.courtMinX;
  const cMaxX = st.courtMaxX;
  const cMinY = st.courtMinY;
  const cMaxY = st.courtMaxY;
  const fcEdgeN = edgeCtx.fcEdgeN;
  const fcMaxV = edgeCtx.fcMaxV;
  const frontTwoFast = edgeCtx.frontTwoFast;
  const band2MaxV = edgeCtx.band2MaxV;
  const fV00 = edgeCtx.fV00;
  const fU00 = edgeCtx.fU00;
  const fSl0 = edgeCtx.fSl0;
  const fV01 = edgeCtx.fV01;
  const fU01 = edgeCtx.fU01;
  const fSl1 = edgeCtx.fSl1;
  let dIn0 = edgeCtx.dIn0;
  let dIn1 = -1;
  let dIn2 = -1;
  let bHi0 = edgeCtx.bHi0;
  let bHi1 = -Infinity;
  let bHi2 = -Infinity;
  let p3x0 = edgeCtx.p3x0;
  let p3y0 = edgeCtx.p3y0;
  let p3x1 = 0.5;
  let p3y1 = 0.5;
  let p3x2 = 0.5;
  let p3y2 = 0.5;
  packScratchQuad[0][0] = p0x;
  packScratchQuad[0][1] = p0y;
  for (let wi = 0; wi < 3; wi += 1) {
    const ww = wi === 0 ? wCand0 : wi === 1 ? wCand1 : wCand2;
    if (ww < 0 || s + ww >= fHi) continue;
    const hw = ww * 0.5;
    const aW = hw + hg;
    const candU = s + hw;
    const p1x = p0x + eTx * ww;
    const p1y = p0y + eTy * ww;
    const uOutCourt = !hasCourt || s + ww < courtMinU || s > courtMaxU;
    const tiStart = wi === 0 ? 1 : 0;
    for (let ti = tiStart; ti < nTrials; ti += 1) {
      if (ti === 0 ? dIn0 === 0 : ti === 1 ? dIn1 === 0 : dIn2 === 0) continue;
      const dd = ti === 0 ? dTrial0 : ti === 1 ? dTrial1 : dTrial2;
      const vBack = frontOff + dd;
      if (vBack >= fcMaxV) {
        if (ti === 0) dIn0 = 0;
        else if (ti === 1) dIn1 = 0;
        else dIn2 = 0;
        continue;
      }
      const minSide = ww < dd ? ww : dd;
      const needFrontCheck = !(baseRoadOff + dd * 0.5 <= frontFactorSafe * minSide);
      if (needSFrontGuard) {
        const dw = (wCand0 - ww) * 0.5;
        const ddDiff = (dTrial0 - dd) * 0.5;
        const shift = Math.sqrt(dw * dw + ddDiff * ddDiff);
        if (c0RoadD - shift > maxEdgeFactor * Math.sqrt(ww * ww + dd * dd) + 0.01) continue;
      }
      const hd = dd * 0.5;
      const aD = hd + hg;
      const candV = frontOff + hd;
      let hitObs = false;
      for (let k = 0; k < eoLen; k += 1) {
        const du = candU - eoU[k];
        if ((du < 0 ? -du : du) >= aW + eoHU[k]) continue;
        const dv = candV - eoV[k];
        if ((dv < 0 ? -dv : dv) >= aD + eoHV[k]) continue;
        const ax = eoAbsUx[k];
        const ay = eoAbsUy[k];
        const p1s = du * eoUx[k] + dv * eoUy[k];
        if ((p1s < 0 ? -p1s : p1s) >= eoBW[k] + aW * ax + aD * ay) continue;
        const p2s = -du * eoUy[k] + dv * eoUx[k];
        if ((p2s < 0 ? -p2s : p2s) >= eoBD[k] + aW * ay + aD * ax) continue;
        hitObs = true;
        break;
      }
      if (hitObs) continue;
      let bHi: number;
      const needBackEval = ti === 0 ? dIn0 < 0 : ti === 1 ? dIn1 < 0 : dIn2 < 0;
      if (needBackEval) {
        let uLo = Infinity;
        let uHi = -Infinity;
        if (frontTwoFast && vBack < band2MaxV) {
          const ua = fU00 + (vBack - fV00) * fSl0;
          const ub = fU01 + (vBack - fV01) * fSl1;
          uLo = ua < ub ? ua : ub;
          uHi = ua > ub ? ua : ub;
        } else {
          for (let k = 0; k < fcEdgeN; k += 1) {
            if (fcEVLo[k] <= vBack && fcEVHi[k] > vBack) {
              const u = fcEU0[k] + (vBack - fcEV0[k]) * fcESlope[k];
              if (u < uLo) uLo = u;
              if (u > uHi) uHi = u;
            }
          }
        }
        let inFlag = s > uLo && s < uHi ? 1 : 0;
        let px3 = 0.5;
        let py3 = 0.5;
        if (inFlag === 1) {
          px3 = p0x + eNx * dd;
          py3 = p0y + eNy * dd;
          // If back-left corner p3 is already inside courtyard, NO width ww at this depth dd can pass!
          if (
            hasCourt &&
            vBack >= courtMinV &&
            vBack <= courtMaxV &&
            s >= courtMinU &&
            s <= courtMaxU &&
            px3 >= cMinX &&
            px3 <= cMaxX &&
            py3 >= cMinY &&
            py3 <= cMaxY &&
            pointInOpenPolyXY(px3, py3, court)
          ) {
            inFlag = 0;
          }
        }
        if (ti === 0) {
          dIn0 = inFlag;
          bHi0 = uHi;
          p3x0 = px3;
          p3y0 = py3;
        } else if (ti === 1) {
          dIn1 = inFlag;
          bHi1 = uHi;
          p3x1 = px3;
          p3y1 = py3;
        } else {
          dIn2 = inFlag;
          bHi2 = uHi;
          p3x2 = px3;
          p3y2 = py3;
        }
        if (inFlag === 0) continue;
        bHi = uHi;
      } else {
        bHi = ti === 0 ? bHi0 : ti === 1 ? bHi1 : bHi2;
      }
      if (s + ww >= bHi) continue;
      const skipCourt = uOutCourt || vBack < courtMinV || frontOff > courtMaxV;
      packScratchQuad[1][0] = p1x;
      packScratchQuad[1][1] = p1y;
      packScratchQuad[2][0] = p1x + eNx * dd;
      packScratchQuad[2][1] = p1y + eNy * dd;
      packScratchQuad[3][0] = ti === 0 ? p3x0 : ti === 1 ? p3x1 : p3x2;
      packScratchQuad[3][1] = ti === 0 ? p3y0 : ti === 1 ? p3y1 : p3y2;
      const ridgeR2 = ww >= dd * 0.48 ? edgeRidge0 : edgeRidge1;
      if (
        packPerimeterCommit(
          st,
          kind,
          ridgeR2,
          ww,
          dd,
          needFrontCheck,
          skipCourt,
          p0x + eTx * hw + eNx * hd,
          p0y + eTy * hw + eNy * hd,
          absETx * hw + absENx * hd,
          absETy * hw + absENy * hd,
        )
      ) {
        if (trackPrevSameEdge) packPerimeterRecordSameEdge(eoOtherLen, candU, candV, aW, aD);
        return ww;
      }
    }
  }
  return -1;
}

/** Compact monomorphic top-level perimeter-ring packer (small bytecode, low stack frame, 0 deopts!). */
function packPerimeterRing(st: PackBlockState, order: readonly RingEdge[]): void {
  const prof = st.prof;
  const rng = st.rng;
  const isSuburb = st.isSuburb;
  const isOuterRes = st.isOuterRes;
  const invMpu = st.invMpu;
  const minGap = st.minGap;
  const gapLo = st.gapLo;
  const gapHi = st.gapHi;
  const depthScale = st.depthScale;
  const effCap = st.effCap;
  const targetCov = st.targetCov;
  const blockArea = st.blockArea;
  const localUrbanRoads = st.localUrbanRoads;
  const fcConvex = st.fcConvex;
  const fcOpen = st.fcOpen;
  const out = st.out;
  const isSlum = st.zone === 'slum_tenement';
  if (isSlum) rng.next();
  const absMinWU = prof.altSpec.wMin * 0.82 * invMpu;
  const frontFactorSafe = isSlum ? 1.32 : 1.30;
  const maxEdgeFactor = isSlum ? 1.34 : 1.32;
  const slumMinWU = 9.2 * invMpu;
  const slumSnapWU = 9.4 * invMpu;
  const slumTightDU = 11.4 * invMpu;
  const hg = minGap * 0.5;
  const frontLoVal = prof.frontOffLo;
  const frontHiVal = isOuterRes ? 0.32 : prof.frontOffHi;
  const maxPosWU = Math.max(prof.spec.wMax, prof.altSpec.wMax) * 1.12 * invMpu;
  const maxPosDU = Math.max(prof.spec.dMax, prof.altSpec.dMax) * depthScale * 1.05 * invMpu;
  const maxEdgeReach = maxEdgeFactor * Math.sqrt(maxPosWU * maxPosWU + maxPosDU * maxPosDU) + frontHiVal + maxPosDU * 0.5 + 0.08;
  const maxCandV = frontHiVal + maxPosDU + hg;
  const minSpecD = Math.min(prof.spec.dMin, prof.altSpec.dMin);
  const dAbsMinU =
    (isSlum
      ? Math.min(11.4, minSpecD * 0.92 * 0.88)
      : Math.max(8.5, minSpecD * 0.84)) * invMpu;
  const minJumpW = isSlum && slumMinWU < absMinWU ? slumMinWU : absMinWU;
  const fastSafeEdgeD = Math.max(0.55, frontFactorSafe * minJumpW - frontHiVal - maxPosDU * 0.5 - 0.16);
  const maxGuard = isSlum ? 76 : 56;
  const failStepFactor = isSlum ? 0.14 : 0.16;
  const failStepMin = isSlum ? 0.25 : 0.32;
  let breakProb = -0.5;
  if (!isSuburb) {
    if (isOuterRes) breakProb = 0.05;
    else if (st.zone === 'workshop_harbor') breakProb = 0.12;
  }
  const breakLo = isOuterRes ? 1.6 * invMpu : 3.0 * invMpu;
  const breakHi = isOuterRes ? 2.8 * invMpu : 5.5 * invMpu;
  const trackPrevSameEdge = gapLo < minGap;
  const targetArea = targetCov * blockArea;
  const hasCourt = st.hasCourt;
  const court = st.court;
  const cMinX = st.courtMinX;
  const cMaxX = st.courtMaxX;
  const cMinY = st.courtMinY;
  const cMaxY = st.courtMaxY;
  edgeCtx.hg = hg;
  edgeCtx.trackPrevSameEdge = trackPrevSameEdge;
  edgeCtx.frontFactorSafe = frontFactorSafe;
  edgeCtx.maxEdgeFactor = maxEdgeFactor;

  for (let ei = 0; ei < order.length; ei += 1) {
    if (out.length >= effCap || st.coveredArea >= targetArea) break;
    const e = order[ei];
    packPerimeterEdgePrep(st, e, maxEdgeReach, fastSafeEdgeD, maxCandV, hg, frontHiVal, dAbsMinU, minJumpW);
    if (edgePrepRes.skip) continue;
    const eAx = e.a[0];
    const eAy = e.a[1];
    const eTx = e.tx;
    const eTy = e.ty;
    const eNx = e.nx;
    const eNy = e.ny;
    const absETx = eTx < 0 ? -eTx : eTx;
    const absETy = eTy < 0 ? -eTy : eTy;
    const absENx = eNx < 0 ? -eNx : eNx;
    const absENy = eNy < 0 ? -eNy : eNy;
    const edgeRoadD = edgePrepRes.edgeRoadD;
    const eoOtherLen = edgePrepRes.eoOtherLen;
    let eoLen = eoOtherLen;
    const fcEdgeN = edgePrepRes.fcEdgeN;
    const courtMinV = edgePrepRes.courtMinV;
    const courtMaxV = edgeCtx.courtMaxV;
    const courtMinU = edgeCtx.courtMinU;
    const courtMaxU = edgeCtx.courtMaxU;
    const needSFrontGuard = !isSuburb && localUrbanRoads.length > 0 && edgeRoadD > frontFactorSafe * minJumpW;
    const edgeAng = Math.atan2(eTy, eTx);
    const edgeRidge0 = r2(normalizeAngle(edgeAng));
    const edgeRidge1 = r2(normalizeAngle(edgeAng + Math.PI * 0.5));
    edgeCtx.eTx = eTx;
    edgeCtx.eTy = eTy;
    edgeCtx.eNx = eNx;
    edgeCtx.eNy = eNy;
    edgeCtx.absETx = absETx;
    edgeCtx.absETy = absETy;
    edgeCtx.absENx = absENx;
    edgeCtx.absENy = absENy;
    edgeCtx.edgeRidge0 = edgeRidge0;
    edgeCtx.edgeRidge1 = edgeRidge1;
    edgeCtx.eoOtherLen = eoOtherLen;
    edgeCtx.needSFrontGuard = needSFrontGuard;
    edgeCtx.courtMinV = courtMinV;
    edgeCtx.fcEdgeN = fcEdgeN;
    const frontTwoFast = edgeCtx.frontTwoFast;
    const fcMaxV = edgeCtx.fcMaxV;
    const band2MaxV = edgeCtx.band2MaxV;
    const fV00 = edgeCtx.fV00;
    const fU00 = edgeCtx.fU00;
    const fSl0 = edgeCtx.fSl0;
    const fV01 = edgeCtx.fV01;
    const fU01 = edgeCtx.fU01;
    const fSl1 = edgeCtx.fSl1;
    let s = rng.range(0.01, isSuburb ? 1.6 : 0.08);
    let guard = 0;
    const nBlk = packBlkLen;
    const eLen = e.len;
    const eLim = eLen - 0.35;
    while (s < eLim && out.length < effCap && st.coveredArea < targetArea && guard < maxGuard) {
      if (nBlk > 0) {
        for (let m = 0; m < nBlk; m += 1) {
          if (s < packBlkHi[m] && s + minJumpW > packBlkLo[m]) {
            s = packBlkHi[m];
          }
        }
        if (eLen - s < minJumpW) break;
      }
      guard += 1;
      const baseSpec = isSuburb ? COTTAGE_SPEC : rng.chance(0.75) ? prof.spec : prof.altSpec;
      const remain = eLen - s;
      const minWU = baseSpec.wMin * invMpu;
      if (remain < absMinWU) break;
      const rawDSamp = rng.range(baseSpec.dMin, baseSpec.dMax) * depthScale;
      const wSamp = rng.range(baseSpec.wMin, baseSpec.wMax) * invMpu;
      const frontOff = rng.range(frontLoVal, frontHiVal);

      // Test p0Inside IMMEDIATELY (before wasting depth/width/p0 math on ~20% rejected corner steps!)
      let p0Inside = false;
      let fHi = Infinity;
      let p0x = 0.5;
      let p0y = 0.5;
      if (frontTwoFast) {
        const ua = fU00 + (frontOff - fV00) * fSl0;
        const ub = fU01 + (frontOff - fV01) * fSl1;
        const uLo = ua < ub ? ua : ub;
        const uHi = ua > ub ? ua : ub;
        p0Inside = s > uLo && s < uHi;
        fHi = uHi;
      } else if (fcConvex) {
        let uLo = Infinity;
        let uHi = -Infinity;
        for (let k = 0; k < fcEdgeN; k += 1) {
          if (fcEVLo[k] <= frontOff && fcEVHi[k] > frontOff) {
            const u = fcEU0[k] + (frontOff - fcEV0[k]) * fcESlope[k];
            if (u < uLo) uLo = u;
            if (u > uHi) uHi = u;
          }
        }
        p0Inside = s > uLo && s < uHi;
        fHi = uHi;
      } else {
        p0x = eAx + eTx * s + eNx * frontOff;
        p0y = eAy + eTy * s + eNy * frontOff;
        const Fc = st.Fc;
        p0Inside =
          p0x >= Fc.minX &&
          p0x <= Fc.maxX &&
          p0y >= Fc.minY &&
          p0y <= Fc.maxY &&
          pointInOpenPolyXY(p0x, p0y, fcOpen);
      }
      if (!p0Inside) {
        const failStep = minWU * failStepFactor;
        s += failStep > failStepMin ? failStep : failStepMin;
        continue;
      }

      const dLoC = baseSpec.dMin * 0.92;
      const dHiC = baseSpec.dMax * 1.05;
      const rawD = rawDSamp < dLoC ? dLoC : rawDSamp > dHiC ? dHiC : rawDSamp;
      const dFull = rawD * invMpu;
      const dMidU = rawD * 0.88 * invMpu;
      const dMinU = Math.max(8.5, baseSpec.dMin * 0.84) * invMpu;
      const dSlumTightU = isSlum ? slumTightDU : dMinU;
      let w = wSamp < remain ? wSamp : remain;
      if (remain - w < absMinWU && remain <= baseSpec.wMax * invMpu * 1.12) {
        w = remain;
      }
      const nTrials = isSlum ? 3 : dFull > dMinU + 0.16 ? 2 : 1;
      const dTrial0 = dFull;
      const dTrial1 = isSlum ? dMidU : dMinU;
      const dTrial2 = dSlumTightU;
      const wCand0 = w;
      const wCand1 = w > absMinWU * 1.05 ? Math.min(remain, Math.max(absMinWU, minWU * 0.96)) : -1.5;
      const wCand2 = isSlum && remain >= slumMinWU ? Math.min(remain, slumSnapWU) : -1.5;

      if (fcConvex) {
        p0x = eAx + eTx * s + eNx * frontOff;
        p0y = eAy + eTy * s + eNy * frontOff;
      }

      let ok = false;
      let usedW = w;
      const baseRoadOff = edgeRoadD + frontOff + 0.15;
      let c0RoadD = -1.5;
      let c0BestIdx = -1;
      let c0Eave0 = 0.5;
      if (needSFrontGuard) {
        const c0x = p0x + eTx * (wCand0 * 0.5) + eNx * (dFull * 0.5);
        const c0y = p0y + eTy * (wCand0 * 0.5) + eNy * (dFull * 0.5);
        c0RoadD = minUrbanRoadDistFast(c0x, c0y, localUrbanRoads);
        c0BestIdx = lastBestUrbanIdx;
        const minTW = wCand2 > 0 ? wCand2 : wCand1 > 0 ? wCand1 : wCand0;
        const minTD = nTrials === 3 ? dTrial2 : nTrials === 2 ? dTrial1 : dTrial0;
        const sDw = (wCand0 - minTW) * 0.5;
        const sDd = (dFull - minTD) * 0.5;
        const maxShift = Math.sqrt(sDw * sDw + sDd * sDd);
        const maxCandDiag = Math.sqrt(wCand0 * wCand0 + dFull * dFull);
        if (c0RoadD > maxEdgeFactor * maxCandDiag + maxShift + 0.01) {
          p0Inside = false;
        } else if (c0BestIdx >= 0) {
          const rb = localUrbanRoads[c0BestIdx];
          const pW = -eTx * rb.ty + eTy * rb.tx;
          const pD = -eNx * rb.ty + eNy * rb.tx;
          c0Eave0 = wCand0 * (pW < 0 ? -pW : pW) + dFull * (pD < 0 ? -pD : pD);
        }
      }
      if (p0Inside) {
        if (!fcConvex) {
          edgeCtx.p0x = p0x;
          edgeCtx.p0y = p0y;
          edgeCtx.s = s;
          edgeCtx.frontOff = frontOff;
          edgeCtx.wCand0 = wCand0;
          edgeCtx.wCand1 = wCand1;
          edgeCtx.wCand2 = wCand2;
          edgeCtx.nTrials = nTrials;
          edgeCtx.dTrial0 = dTrial0;
          edgeCtx.dTrial1 = dTrial1;
          edgeCtx.dTrial2 = dTrial2;
          edgeCtx.eoLen = eoLen;
          edgeCtx.baseRoadOff = baseRoadOff;
          edgeCtx.c0RoadD = c0RoadD;
          edgeCtx.c0BestIdx = c0BestIdx;
          edgeCtx.c0Eave0 = c0Eave0;
          const placedW = packPerimeterNonConvexStep(st, baseSpec.kind);
          if (placedW > 0) {
            if (trackPrevSameEdge) eoLen = eoOtherLen + 1;
            usedW = placedW;
            ok = true;
          }
        } else {
          let dIn0 = -1;
          let bHi0 = -Infinity;
          let p3x0 = 0.5;
          let p3y0 = 0.5;
          const vBack0 = frontOff + dTrial0;
          if (vBack0 >= fcMaxV) {
            dIn0 = 0;
          } else if (s + wCand0 < fHi) {
            const ww = wCand0;
            const dd = dTrial0;
            const minSide = ww < dd ? ww : dd;
            let needFrontCheck = !(baseRoadOff + dd * 0.5 <= frontFactorSafe * minSide);
            let frontPass = true;
            if (needSFrontGuard) {
              if (c0BestIdx >= 0) {
                const lim0 = maxEdgeFactor * c0Eave0;
                if (c0RoadD > lim0 + 1e-6) frontPass = false;
                else if (c0RoadD <= lim0 - 1e-6) needFrontCheck = false;
              } else if (c0RoadD > maxEdgeFactor * Math.sqrt(ww * ww + dd * dd) + 0.01) {
                frontPass = false;
              }
            }
            if (frontPass) {
              const hw = ww * 0.5;
              const hd = dd * 0.5;
              const aW = hw + hg;
              const aD = hd + hg;
              const candU = s + hw;
              const candV = frontOff + hd;
              let hitObs = false;
              for (let k = 0; k < eoLen; k += 1) {
                const du = candU - eoU[k];
                if ((du < 0 ? -du : du) >= aW + eoHU[k]) continue;
                const dv = candV - eoV[k];
                if ((dv < 0 ? -dv : dv) >= aD + eoHV[k]) continue;
                const ax = eoAbsUx[k];
                const ay = eoAbsUy[k];
                const p1s = du * eoUx[k] + dv * eoUy[k];
                if ((p1s < 0 ? -p1s : p1s) >= eoBW[k] + aW * ax + aD * ay) continue;
                const p2s = -du * eoUy[k] + dv * eoUx[k];
                if ((p2s < 0 ? -p2s : p2s) >= eoBD[k] + aW * ay + aD * ax) continue;
                hitObs = true;
                break;
              }
              if (!hitObs) {
                let uLo = Infinity;
                let uHi = -Infinity;
                if (frontTwoFast && vBack0 < band2MaxV) {
                  const ua = fU00 + (vBack0 - fV00) * fSl0;
                  const ub = fU01 + (vBack0 - fV01) * fSl1;
                  uLo = ua < ub ? ua : ub;
                  uHi = ua > ub ? ua : ub;
                } else {
                  for (let k = 0; k < fcEdgeN; k += 1) {
                    if (fcEVLo[k] <= vBack0 && fcEVHi[k] > vBack0) {
                      const u = fcEU0[k] + (vBack0 - fcEV0[k]) * fcESlope[k];
                      if (u < uLo) uLo = u;
                      if (u > uHi) uHi = u;
                    }
                  }
                }
                dIn0 = s > uLo && s < uHi ? 1 : 0;
                bHi0 = uHi;
                if (dIn0 === 1) {
                  p3x0 = p0x + eNx * dd;
                  p3y0 = p0y + eNy * dd;
                  if (
                    hasCourt &&
                    vBack0 >= courtMinV &&
                    vBack0 <= courtMaxV &&
                    s >= courtMinU &&
                    s <= courtMaxU &&
                    p3x0 >= cMinX &&
                    p3x0 <= cMaxX &&
                    p3y0 >= cMinY &&
                    p3y0 <= cMaxY &&
                    pointInOpenPolyXY(p3x0, p3y0, court)
                  ) {
                    dIn0 = 0;
                  }
                }
                if (dIn0 === 1 && s + ww < bHi0) {
                  const skipCourt = !hasCourt || vBack0 < courtMinV || frontOff > courtMaxV || s + ww < courtMinU || s > courtMaxU;
                  const p1x = p0x + eTx * ww;
                  const p1y = p0y + eTy * ww;
                  packScratchQuad[0][0] = p0x;
                  packScratchQuad[0][1] = p0y;
                  packScratchQuad[1][0] = p1x;
                  packScratchQuad[1][1] = p1y;
                  packScratchQuad[2][0] = p1x + eNx * dd;
                  packScratchQuad[2][1] = p1y + eNy * dd;
                  packScratchQuad[3][0] = p3x0;
                  packScratchQuad[3][1] = p3y0;
                  const ridgeR2 = ww >= dd * 0.48 ? edgeRidge0 : edgeRidge1;
                  if (
                    packPerimeterCommit(
                      st,
                      baseSpec.kind,
                      ridgeR2,
                      ww,
                      dd,
                      needFrontCheck,
                      skipCourt,
                      p0x + eTx * hw + eNx * hd,
                      p0y + eTy * hw + eNy * hd,
                      absETx * hw + absENx * hd,
                      absETy * hw + absENy * hd,
                    )
                  ) {
                    if (trackPrevSameEdge) {
                      packPerimeterRecordSameEdge(eoOtherLen, candU, candV, aW, aD);
                      eoLen = eoOtherLen + 1;
                    }
                    usedW = ww;
                    ok = true;
                  }
                }
              }
            }
          }
          if (!ok && (nTrials > 1 || wCand1 >= 0 || wCand2 >= 0)) {
            edgeCtx.p0x = p0x;
            edgeCtx.p0y = p0y;
            edgeCtx.s = s;
            edgeCtx.frontOff = frontOff;
            edgeCtx.fHi = fHi;
            edgeCtx.wCand0 = wCand0;
            edgeCtx.wCand1 = wCand1;
            edgeCtx.wCand2 = wCand2;
            edgeCtx.nTrials = nTrials;
            edgeCtx.dTrial0 = dTrial0;
            edgeCtx.dTrial1 = dTrial1;
            edgeCtx.dTrial2 = dTrial2;
            edgeCtx.eoLen = eoLen;
            edgeCtx.baseRoadOff = baseRoadOff;
            edgeCtx.c0RoadD = c0RoadD;
            edgeCtx.dIn0 = dIn0;
            edgeCtx.bHi0 = bHi0;
            edgeCtx.p3x0 = p3x0;
            edgeCtx.p3y0 = p3y0;
            const placedW = packPerimeterConvexFallback(st, baseSpec.kind);
            if (placedW > 0) {
              if (trackPrevSameEdge) eoLen = eoOtherLen + 1;
              usedW = placedW;
              ok = true;
            }
          }
        }
      }
      if (ok) {
        let adv = rng.range(gapLo, gapHi);
        if (breakProb > 0 && rng.chance(breakProb)) adv += rng.range(breakLo, breakHi);
        s += usedW + adv;
      } else {
        const failStep = minWU * failStepFactor;
        s += failStep > failStepMin ? failStep : failStepMin;
      }
    }
  }
}

function packNobleEstateBlock(st: PackBlockState, F: readonly Vec2[]): void {
  const invMpu = st.invMpu;
  const mpu = st.mpu;
  const rng = st.rng;
  const Fc = st.Fc;
  const out = st.out;
  const ang = longestEdgeAngle(F);
  const cs = Math.cos(ang);
  const sn = Math.sin(ang);
  let uMin = Infinity;
  let uMax = -Infinity;
  let vMin = Infinity;
  let vMax = -Infinity;
  for (let i = 0; i < F.length; i += 1) {
    const p = F[i];
    const u = p[0] * cs + p[1] * sn;
    const v = -p[0] * sn + p[1] * cs;
    if (u < uMin) uMin = u;
    if (u > uMax) uMax = u;
    if (v < vMin) vMin = v;
    if (v > vMax) vMax = v;
  }
  const spanU = uMax - uMin;
  const spanV = vMax - vMin;
  const slots: Array<[number, number]> =
    spanU > 76 * invMpu && spanV > 64 * invMpu
      ? [
          [uMin + spanU * 0.27, vMin + spanV * 0.28],
          [uMin + spanU * 0.73, vMin + spanV * 0.28],
          [uMin + spanU * 0.27, vMin + spanV * 0.72],
          [uMin + spanU * 0.73, vMin + spanV * 0.72],
        ]
      : spanU > 62 * invMpu
        ? [
            [uMin + spanU * 0.28, (vMin + vMax) * 0.5],
            [uMin + spanU * 0.72, (vMin + vMax) * 0.5],
          ]
        : spanV > 62 * invMpu
          ? [
              [(uMin + uMax) * 0.5, vMin + spanV * 0.28],
              [(uMin + uMax) * 0.5, vMin + spanV * 0.72],
            ]
          : [[(uMin + uMax) * 0.5, (vMin + vMax) * 0.5]];

  const maxManors = Math.min(Math.max(st.cap, 4), Math.max(1, slots.length));
  for (let si = 0; si < slots.length && out.length < maxManors; si += 1) {
    if (st.coveredArea / st.blockArea >= 0.58) break;
    const [su, sv] = slots[si];
    const cx = su * cs - sv * sn;
    const cy = su * sn + sv * cs;
    if (!pointInPolyCache(cx, cy, Fc)) continue;
    // Face noble U/L estate courtyards toward the nearest actual urban road instead of blind coin-flip!
    let orientFlip = rng.chance(0.5) ? 0 : Math.PI;
    if (st.localUrbanRoads.length > 0) {
      minUrbanRoadDistFast(cx, cy, st.localUrbanRoads);
      if (lastBestUrbanIdx >= 0) {
        const rd = st.localUrbanRoads[lastBestUrbanIdx];
        const rmx = (rd.a[0] + rd.b[0]) * 0.5 - cx;
        const rmy = (rd.a[1] + rd.b[1]) * 0.5 - cy;
        // Normal of baseAng points along (-sn, cs) (toward U/L courtyard opening)
        const dot = rmx * -sn + rmy * cs;
        orientFlip = dot >= 0 ? 0 : Math.PI;
      }
    }
    const baseAng = ang + orientFlip;
    const bCs = orientFlip === 0 ? cs : -cs;
    const bSn = orientFlip === 0 ? sn : -sn;
    let placedSlot = false;
    for (const sc of [1.0, 0.84, 0.70]) {
      const w = rng.range(40, 54) * sc * invMpu;
      const d = rng.range(28, 38) * sc * invMpu;
      const wingW = clamp(14.0 * sc, 9.0, 17.0) * invMpu;
      const wingD = clamp(15.5 * sc, 10.0, 18.5) * invMpu;
      if (w * mpu < 26) continue;
      const hw = w * 0.5;
      const hd = d * 0.5;
      const wx = bCs * hw;
      const wy = bSn * hw;
      const hx = -bSn * hd;
      const hy = bCs * hd;
      if (
        !pointInPolyCache(cx - wx - hx, cy - wy - hy, Fc) ||
        !pointInPolyCache(cx + wx - hx, cy + wy - hy, Fc) ||
        !pointInPolyCache(cx + wx + hx, cy + wy + hy, Fc) ||
        !pointInPolyCache(cx - wx + hx, cy - wy + hy, Fc)
      ) {
        continue;
      }
      if (packGeneralCommit(st, makeUShapePoly(cx, cy, w, d, wingW, wingD, baseAng), 'core', baseAng, true)) {
        placedSlot = true;
        break;
      }
    }
    if (!placedSlot) {
      for (const sc of [1.0, 0.82, 0.68]) {
        const w = rng.range(32, 46) * sc * invMpu;
        const d = rng.range(24, 34) * sc * invMpu;
        if (w * mpu < 24) continue;
        const hw = w * 0.5;
        const hd = d * 0.5;
        const wx = bCs * hw;
        const wy = bSn * hw;
        const hx = -bSn * hd;
        const hy = bCs * hd;
        if (
          !pointInPolyCache(cx - wx - hx, cy - wy - hy, Fc) ||
          !pointInPolyCache(cx + wx - hx, cy + wy - hy, Fc) ||
          !pointInPolyCache(cx - wx + hx, cy - wy + hy, Fc)
        ) {
          continue;
        }
        if (packGeneralCommit(st, makeLShapeManorPoly(cx, cy, w, d, 14.5 * sc * invMpu, 14.5 * sc * invMpu, baseAng), 'core', baseAng, true)) {
          placedSlot = true;
          break;
        }
      }
    }
    if (!placedSlot) {
      for (const sc of [1.0, 0.82, 0.70]) {
        const w = 38 * sc * invMpu;
        const d = 24 * sc * invMpu;
        const hw = w * 0.5;
        const hd = d * 0.5;
        const wx = cs * hw;
        const wy = sn * hw;
        const hx = -sn * hd;
        const hy = cs * hd;
        if (
          !pointInPolyCache(cx - wx - hx, cy - wy - hy, Fc) ||
          !pointInPolyCache(cx + wx - hx, cy + wy - hy, Fc) ||
          !pointInPolyCache(cx + wx + hx, cy + wy + hy, Fc) ||
          !pointInPolyCache(cx - wx + hx, cy - wy + hy, Fc)
        ) {
          continue;
        }
        if (packGeneralCommit(st, makeRectPoly(cx, cy, hw, hd, ang), 'core', ang, true)) {
          placedSlot = true;
          break;
        }
      }
    }
  }
  if (out.length === 0) {
    for (const sc of [1.0, 0.86, 0.74]) {
      const w = 32 * sc * invMpu;
      const d = 25 * sc * invMpu;
      if (packGeneralCommit(st, makeRectPoly(Fc.cx, Fc.cy, w * 0.5, d * 0.5, ang), 'core', ang, true, -1, 0, 0, false)) break;
    }
  }
}

function packCornerLCompound(st: PackBlockState, outerEdges: readonly RingEdge[], order: readonly RingEdge[]): void {
  if (st.out.length >= st.effCap || st.coveredArea / st.blockArea >= st.targetCov) return;
  const e1 = order[0];
  const idx1 = outerEdges.indexOf(e1);
  const e2 = outerEdges[(idx1 + 1) % outerEdges.length];
  const dot = e1.tx * e2.tx + e1.ty * e2.ty;
  if (Math.abs(dot) >= 0.42) return;
  const C = e1.b;
  const zone = st.zone;
  const prof = st.prof;
  const rng = st.rng;
  const invMpu = st.invMpu;
  const armLo =
    zone === 'workshop_harbor'
      ? 28
      : zone === 'commercial_bustling' || zone === 'royal_civic'
        ? 26
        : 21;
  const armHi =
    zone === 'workshop_harbor'
      ? 42
      : zone === 'commercial_bustling' || zone === 'royal_civic'
        ? 38
        : 30;
  const L1 = Math.min(rng.range(armLo, armHi) * invMpu, e1.len * 0.62);
  const L2 = Math.min(rng.range(armLo * 0.9, armHi * 0.9) * invMpu, e2.len * 0.62);
  const d = clamp(rng.range(prof.spec.dMin, prof.spec.dMax) * st.depthScale, prof.spec.dMin * 0.92, prof.spec.dMax * 1.05) * invMpu;
  if (L1 <= d + 0.8 || L2 <= d + 0.8) return;
  const P0: Vec2 = [C[0] - e1.tx * L1, C[1] - e1.ty * L1];
  const P5: Vec2 = [P0[0] + e1.nx * d, P0[1] + e1.ny * d];
  const P2: Vec2 = [C[0] + e2.tx * L2, C[1] + e2.ty * L2];
  const P3: Vec2 = [P2[0] + e2.nx * d, P2[1] + e2.ny * d];
  const rx0 = (e2.nx - e1.nx) * d;
  const ry0 = (e2.ny - e1.ny) * d;
  const den = e1.tx * -e2.ty - e1.ty * -e2.tx;
  if (Math.abs(den) <= 1e-6) return;
  const lam = (rx0 * -e2.ty - ry0 * -e2.tx) / den;
  const Q: Vec2 = [C[0] + e1.nx * d + e1.tx * lam, C[1] + e1.ny * d + e1.ty * lam];
  const qAlong1 = (C[0] - Q[0]) * e1.tx + (C[1] - Q[1]) * e1.ty;
  const qAlong2 = (Q[0] - C[0]) * e2.tx + (Q[1] - C[1]) * e2.ty;
  const minNotchU = Math.max(0.35, 3.8 * invMpu);
  if (qAlong1 <= minNotchU || qAlong1 >= L1 - minNotchU || qAlong2 <= minNotchU || qAlong2 >= L2 - minNotchU) return;
  const kind = zone === 'royal_civic' ? 'core' : zone === 'commercial_bustling' ? 'commercial' : st.blkKind;
  packGeneralCommit(st, [P0, C, P2, P3, Q, P5], kind, Math.atan2(e1.ty, e1.tx), false);
}

function packInteriorInfill(st: PackBlockState, F: readonly Vec2[], order: readonly RingEdge[]): void {
  const zone = st.zone;
  const prof = st.prof;
  const invMpu = st.invMpu;
  const depthScale = st.depthScale;
  const dn = st.dn;
  const rng = st.rng;
  const Fc = st.Fc;
  const localUrbanRoads = st.localUrbanRoads;
  const out = st.out;
  const effCap = st.effCap;
  const targetCov = st.targetCov;
  const blockArea = st.blockArea;
  const isOuterRes = st.isOuterRes;
  const stripInsetU =
    prof.spec.dMin * (zone === 'slum_tenement' ? 0.78 : 0.84) * depthScale * invMpu +
    st.minGap +
    (zone === 'slum_tenement' ? 0.02 : 0.04);
  const minRowDU =
    (zone === 'slum_tenement'
      ? 10.2
      : Math.max(5.4, prof.altSpec.dMin * (dn < 0.48 ? 0.88 : depthScale * 0.92))) * invMpu;
  const minInnerSpan = stripInsetU * 2 + Math.min(minRowDU, prof.spec.wMin * invMpu * 0.78);
  const maxRowDU = prof.spec.dMax * depthScale * invMpu;
  const pass3MaxFactor = zone === 'slum_tenement' ? 2.8 : 2.6;
  const pass3MaxW = Math.max(prof.spec.wMax, prof.altSpec.wMax) * 1.06 * invMpu;
  const pass3MaxReach = pass3MaxFactor * Math.sqrt(pass3MaxW * pass3MaxW + maxRowDU * maxRowDU) + 0.05;
  if (!(Fc.maxX - Fc.minX > minInnerSpan && Fc.maxY - Fc.minY > minInnerSpan)) {
    return;
  }
  const e0 = order[0];
  let uLoF = Infinity;
  let uHiF = -Infinity;
  let vLoF = Infinity;
  let vHiF = -Infinity;
  for (let i = 0; i < F.length; i += 1) {
    const fx = F[i][0];
    const fy = F[i][1];
    const pu = fx * e0.tx + fy * e0.ty;
    const pv = fx * e0.nx + fy * e0.ny;
    if (pu < uLoF) uLoF = pu;
    if (pu > uHiF) uHiF = pu;
    if (pv < vLoF) vLoF = pv;
    if (pv > vHiF) vHiF = pv;
  }
  if (uHiF - uLoF <= minInnerSpan || vHiF - vLoF <= minInnerSpan) return;
  const inner = insetPolygonByHalfPlanes(F, stripInsetU);
  const innerArea = inner.length >= 3 ? Math.abs(signedArea(inner)) : 0;
  if (inner.length < 3 || innerArea < 6) return;
  const baseAng = longestEdgeAngle(F);
  const ang = zone !== 'slum_tenement' && innerArea >= 65 && rng.chance(0.24) ? baseAng + Math.PI * 0.5 : baseAng;
  const cs = Math.cos(ang);
  const sn = Math.sin(ang);
  const rotIn: Vec2[] = [];
  let vMin = Infinity;
  let vMax = -Infinity;
  let uMinIn = Infinity;
  let uMaxIn = -Infinity;
  for (let i = 0; i < inner.length; i += 1) {
    const ip = inner[i];
    const ru = ip[0] * cs + ip[1] * sn;
    const rv = -ip[0] * sn + ip[1] * cs;
    rotIn.push([ru, rv]);
    if (ru < uMinIn) uMinIn = ru;
    if (ru > uMaxIn) uMaxIn = ru;
    if (rv < vMin) vMin = rv;
    if (rv > vMax) vMax = rv;
  }
  if (vMax - vMin < minRowDU + 0.11) return;
  // Exact provable perimeter-OBB pre-check when out.length > 0 (rng dead after infill):
  // Project existing perimeter OBBs into (u, v) frame ONCE to reject completely-covered interior strips in O(1)!
  const perimCount = st.placedLen;
  const canFastSkipInfill = out.length > 0 && perimCount > 0;
  let infObsLen = 0;
  if (canFastSkipInfill) {
    const hgIn = st.minGap * 0.5;
    if (perimCount >= plCap) growPlacedPool(perimCount + 16);
    for (let pi = 0; pi < perimCount; pi += 1) {
      const qHw = plHw[pi];
      if (qHw <= 0) continue;
      const cu = plCx[pi] * cs + plCy[pi] * sn;
      const cv = -plCx[pi] * sn + plCy[pi] * cs;
      const qUx = plUx[pi] * cs + plUy[pi] * sn;
      const qUy = -plUx[pi] * sn + plUy[pi] * cs;
      const ax = qUx < 0 ? -qUx : qUx;
      const ay = qUy < 0 ? -qUy : qUy;
      const bW = qHw + hgIn;
      const bD = plHd[pi] + hgIn;
      const hU = bW * ax + bD * ay;
      const hV = bW * ay + bD * ax;
      if (cv + hV <= vMin || cv - hV >= vMax || cu + hU <= uMinIn || cu - hU >= uMaxIn) continue;
      eoU[infObsLen] = cu;
      eoV[infObsLen] = cv;
      eoUx[infObsLen] = qUx;
      eoUy[infObsLen] = qUy;
      eoAbsUx[infObsLen] = ax;
      eoAbsUy[infObsLen] = ay;
      eoBW[infObsLen] = bW;
      eoBD[infObsLen] = bD;
      eoHU[infObsLen] = hU;
      eoHV[infObsLen] = hV;
      infObsLen += 1;
    }
  }
  void pass3MaxReach;
  void localUrbanRoads;
  const rowGapU =
    zone === 'slum_tenement'
      ? 0.08
      : zone === 'workshop_harbor'
        ? 3.8 * invMpu
        : isOuterRes
          ? 0.16
          : 0.10;
  const colGapU =
    zone === 'slum_tenement'
      ? 0.05
      : zone === 'workshop_harbor'
        ? 0.18
        : isOuterRes
          ? 0.08
          : 0.06;
  const pass3CheckLimit = zone === 'slum_tenement' ? -1 : perimCount;
  const hgIn = st.minGap * 0.5;
  let v = vMin + 0.04;
  let rowGuard = 0;
  let lightCourtsLeft =
    zone === 'slum_tenement' || dn < 0.62 ? 0 : innerArea >= 360 && isOuterRes ? 1 : 0;
  const maxInfillRows = zone === 'slum_tenement' ? 26 : 12;
  const rN = rotIn.length;
  while (v + minRowDU <= vMax - 0.04 && out.length < effCap && st.coveredArea / blockArea < targetCov && rowGuard < maxInfillRows) {
    rowGuard += 1;
    const rowD = clamp(rng.range(minRowDU, maxRowDU), minRowDU, vMax - v - 0.05);
    const vTop = v + 0.06;
    const vBot = v + rowD - 0.06;
    let t0 = Infinity;
    let t1 = -Infinity;
    let b0 = Infinity;
    let b1 = -Infinity;
    for (let i = 0; i < rN; i += 1) {
      const a = rotIn[i];
      const b = rotIn[i + 1 < rN ? i + 1 : 0];
      const ay = a[1];
      const by = b[1];
      if ((ay <= vTop && by > vTop) || (by <= vTop && ay > vTop)) {
        const u = a[0] + ((b[0] - a[0]) * (vTop - ay)) / (by - ay);
        if (u < t0) t0 = u;
        if (u > t1) t1 = u;
      }
      if ((ay <= vBot && by > vBot) || (by <= vBot && ay > vBot)) {
        const u = a[0] + ((b[0] - a[0]) * (vBot - ay)) / (by - ay);
        if (u < b0) b0 = u;
        if (u > b1) b1 = u;
      }
    }
    if (!(t1 > t0 + 0.5 && b1 > b0 + 0.5)) {
      v += minRowDU * 0.7;
      continue;
    }
    const uStart = (t0 > b0 ? t0 : b0) + 0.06;
    const uEnd = (t1 < b1 ? t1 : b1) - 0.06;
    if (uEnd - uStart < prof.spec.wMin * invMpu * 0.78) {
      v += rowD + rowGapU;
      continue;
    }
    let u = uStart;
    let colGuard = 0;
    const staggerFirst = rowGuard % 2 === 0;
    while (u < uEnd - 0.3 && out.length < effCap && st.coveredArea / blockArea < targetCov && colGuard < 28) {
      colGuard += 1;
      if (lightCourtsLeft > 0 && colGuard >= 2 && rng.chance(isOuterRes ? 0.14 : 0.08)) {
        lightCourtsLeft -= 1;
        u += prof.spec.wMin * invMpu * rng.range(0.75, 1.05) + colGapU;
        continue;
      }
      const spec = rng.chance(0.72) ? prof.spec : prof.altSpec;
      const remain = uEnd - u;
      const minWU = spec.wMin * invMpu;
      if (remain < minWU * 0.72) break;
      const rawW =
        (colGuard === 1 && staggerFirst
          ? rng.range(spec.wMin * 0.85, (spec.wMin + spec.wMax) * 0.48)
          : rng.range(spec.wMin, spec.wMax)) * invMpu;
      let w = Math.min(rawW, remain);
      if (remain - w < minWU * 0.78 && remain <= spec.wMax * invMpu * 1.06) {
        w = remain;
      }
      const bayD =
        zone === 'slum_tenement'
          ? rowD
          : clamp(rowD * rng.range(0.84, 1.0), minRowDU * 0.84, rowD);
      const vShift = rng.chance(0.5) ? 0 : rowD - bayD;
      const vMid = v + vShift + bayD * 0.5;
      const skew = zone === 'slum_tenement' && rng.chance(0.32) ? rng.range(-prof.skewJitter, prof.skewJitter) : 0;
      const hasSk = Math.abs(skew) > 1e-4;
      // Fast O(infObsLen) local-frame OBB rejection BEFORE building quad / calling packGeneralCommit!
      if (!hasSk && infObsLen > 0) {
        const candU = u + w * 0.5;
        const aW = w * 0.5 + hgIn;
        const aD = bayD * 0.5 + hgIn;
        let hitPerim = false;
        for (let k = 0; k < infObsLen; k += 1) {
          const du = candU - eoU[k];
          if ((du < 0 ? -du : du) >= aW + eoHU[k]) continue;
          const dv = vMid - eoV[k];
          if ((dv < 0 ? -dv : dv) >= aD + eoHV[k]) continue;
          const ax = eoAbsUx[k];
          const ay = eoAbsUy[k];
          const p1s = du * eoUx[k] + dv * eoUy[k];
          if ((p1s < 0 ? -p1s : p1s) >= eoBW[k] + aW * ax + aD * ay) continue;
          const p2s = -du * eoUy[k] + dv * eoUx[k];
          if ((p2s < 0 ? -p2s : p2s) >= eoBD[k] + aW * ay + aD * ax) continue;
          hitPerim = true;
          break;
        }
        if (hitPerim) {
          u += Math.max(0.55, minWU * 0.48);
          continue;
        }
      }
      const cx = (u + w * 0.5) * cs - vMid * sn;
      const cy = (u + w * 0.5) * sn + vMid * cs;
      if (hasSk) {
        writePackRectScratch(cx, cy, w * 0.47, bayD * 0.47, ang + skew);
      } else {
        const wx = cs * w * 0.5;
        const wy = sn * w * 0.5;
        const hx = -sn * bayD * 0.5;
        const hy = cs * bayD * 0.5;
        packScratchQuad[0][0] = cx - wx - hx;
        packScratchQuad[0][1] = cy - wy - hy;
        packScratchQuad[1][0] = cx + wx - hx;
        packScratchQuad[1][1] = cy + wy - hy;
        packScratchQuad[2][0] = cx + wx + hx;
        packScratchQuad[2][1] = cy + wy + hy;
        packScratchQuad[3][0] = cx - wx + hx;
        packScratchQuad[3][1] = cy - wy + hy;
      }
      const ridge = w >= bayD * 0.92 ? ang + skew : ang + skew + Math.PI * 0.5;
      const kw = hasSk ? w * 0.94 : w;
      const kd = hasSk ? bayD * 0.94 : bayD;
      if (packGeneralCommit(st, packScratchQuad, spec.kind, ridge, true, pass3CheckLimit, kw, kd, false, hasSk ? 0 : cs, hasSk ? 0 : sn)) {
        u += w + colGapU;
      } else {
        u += Math.max(0.55, minWU * 0.48);
      }
    }
    v += rowD + rowGapU;
  }
}

function packHollowFallback(st: PackBlockState, order: readonly RingEdge[]): void {
  const fbSpec = st.prof.spec;
  const Fc = st.Fc;
  const invMpu = st.invMpu;
  const out = st.out;
  const prevHasCourt = st.hasCourt;
  if (out.length === 0) st.hasCourt = false;
  const cenFc = polygonCentroid(Fc.open);
  const probePts: Vec2[] = [cenFc];
  for (let gy = 0; gy < 4; gy += 1) {
    const py = Fc.minY + ((gy + 0.5) / 4) * (Fc.maxY - Fc.minY);
    for (let gx = 0; gx < 4; gx += 1) {
      const px = Fc.minX + ((gx + 0.5) / 4) * (Fc.maxX - Fc.minX);
      if (pointInPolyCache(px, py, Fc)) probePts.push([px, py]);
    }
  }
  const maxFallback = Math.min(st.effCap, 3);
  for (const [cx, cy] of probePts) {
    if (out.length >= maxFallback) break;
    let placedOne = false;
    for (const e of order) {
      if (placedOne) break;
      const ang = Math.atan2(e.ty, e.tx);
      for (const sc of [0.65, 0.35, 0.1, 0]) {
        const w = (fbSpec.wMin + (fbSpec.wMax - fbSpec.wMin) * sc) * invMpu;
        const d = (fbSpec.dMin + (fbSpec.dMax - fbSpec.dMin) * sc) * invMpu;
        if (packGeneralCommit(st, makeRectPoly(cx, cy, w * 0.5, d * 0.5, ang), fbSpec.kind, ang, true, -1, 0, 0, out.length > 0)) {
          placedOne = true;
          break;
        }
      }
    }
  }
  st.hasCourt = prevHasCourt;
}

function growPlacedPool(needed: number): void {
  const next = Math.max(plCap * 2, needed);
  const growF = (old: Float64Array) => {
    const arr = new Float64Array(next);
    arr.set(old);
    return arr;
  };
  plMinX = growF(plMinX);
  plMaxX = growF(plMaxX);
  plMinY = growF(plMinY);
  plMaxY = growF(plMaxY);
  plCx = growF(plCx);
  plCy = growF(plCy);
  plRad = growF(plRad);
  plUx = growF(plUx);
  plUy = growF(plUy);
  plHw = growF(plHw);
  plHd = growF(plHd);
  eoU = growF(eoU);
  eoV = growF(eoV);
  eoUx = growF(eoUx);
  eoUy = growF(eoUy);
  eoAbsUx = growF(eoAbsUx);
  eoAbsUy = growF(eoAbsUy);
  eoBW = growF(eoBW);
  eoBD = growF(eoBD);
  eoHU = growF(eoHU);
  eoHV = growF(eoHV);
  const nextPoly = new Array<Vec2[]>(next);
  for (let i = 0; i < plCap; i += 1) nextPoly[i] = plPoly[i];
  plPoly = nextPoly;
  plCap = next;
}

function packBlockCollectObstacles(
  F: readonly Vec2[],
  open: readonly Vec2[],
  ctx: BuildingCtx,
  zone: CityUrbanZoneArchetype,
  isSuburb: boolean,
  invMpu: number,
  skipRoadPolyCheck: boolean,
): boolean {
  const blkBox = bboxOfPts(F);
  const blkCx = (blkBox.minX + blkBox.maxX) * 0.5;
  const blkCy = (blkBox.minY + blkBox.maxY) * 0.5;
  const blkRad = Math.sqrt((blkBox.maxX - blkCx) * (blkBox.maxX - blkCx) + (blkBox.maxY - blkCy) * (blkBox.maxY - blkCy));
  const skipWater =
    ctx.waterCaches.length === 0 ||
    blkBox.maxX + 1.5 < ctx.wtrMinX ||
    blkBox.minX - 1.5 > ctx.wtrMaxX ||
    blkBox.maxY + 1.5 < ctx.wtrMinY ||
    blkBox.minY - 1.5 > ctx.wtrMaxY ||
    !polyHitsWater(F, ctx.waterCaches, 1.5);
  ctx.stamp.v += 1;
  const wallStp = ctx.stamp.v;
  packLocalWalls.length = 0;
  if (ctx.walls.length > 0) {
    const wg = ctx.wallGrid;
    const wMaxC = wg.cols - 1;
    const wMaxR = wg.rows - 1;
    const wf0 = blkBox.minX * wg.invCell;
    const wf1 = blkBox.maxX * wg.invCell;
    const wy0 = blkBox.minY * wg.invCell;
    const wy1 = blkBox.maxY * wg.invCell;
    const wc0 = wf0 <= 0 ? 0 : wf0 >= wMaxC ? wMaxC : wf0 | 0;
    const wc1 = wf1 <= 0 ? 0 : wf1 >= wMaxC ? wMaxC : wf1 | 0;
    const wr0 = wy0 <= 0 ? 0 : wy0 >= wMaxR ? wMaxR : wy0 | 0;
    const wr1 = wy1 <= 0 ? 0 : wy1 >= wMaxR ? wMaxR : wy1 | 0;
    for (let gr = wr0; gr <= wr1; gr += 1) {
      const rowOff = gr * wg.cols;
      for (let gc = wc0; gc <= wc1; gc += 1) {
        const bucket = wg.cells[rowOff + gc];
        if (!bucket) continue;
        for (let k = 0; k < bucket.length; k += 1) {
          const idx = bucket[k];
          if (ctx.visitW[idx] === wallStp) continue;
          ctx.visitW[idx] = wallStp;
          const w = ctx.walls[idx];
          if (
            blkBox.maxX + w.buf >= w.box.minX &&
            blkBox.minX - w.buf <= w.box.maxX &&
            blkBox.maxY + w.buf >= w.box.minY &&
            blkBox.minY - w.buf <= w.box.maxY &&
            bboxGap4(blkBox, w.box) < w.buf
          ) {
            packLocalWalls.push(w);
          }
        }
      }
    }
  }
  packLocalLandmarks.length = 0;
  if (
    ctx.landmarks.length > 0 &&
    blkBox.maxX + 3.7 >= ctx.lmMinX &&
    blkBox.minX - 3.7 <= ctx.lmMaxX &&
    blkBox.maxY + 3.7 >= ctx.lmMinY &&
    blkBox.minY - 3.7 <= ctx.lmMaxY
  ) {
    const lg = ctx.lmGrid;
    const lMaxC = lg.cols - 1;
    const lMaxR = lg.rows - 1;
    const lf0 = blkBox.minX * lg.invCell;
    const lf1 = blkBox.maxX * lg.invCell;
    const ly0 = blkBox.minY * lg.invCell;
    const ly1 = blkBox.maxY * lg.invCell;
    const lc0 = lf0 <= 0 ? 0 : lf0 >= lMaxC ? lMaxC : lf0 | 0;
    const lc1 = lf1 <= 0 ? 0 : lf1 >= lMaxC ? lMaxC : lf1 | 0;
    const lr0 = ly0 <= 0 ? 0 : ly0 >= lMaxR ? lMaxR : ly0 | 0;
    const lr1 = ly1 <= 0 ? 0 : ly1 >= lMaxR ? lMaxR : ly1 | 0;
    const visitL = ctx.visitL;
    for (let gr = lr0; gr <= lr1; gr += 1) {
      const rowOff = gr * lg.cols;
      for (let gc = lc0; gc <= lc1; gc += 1) {
        const bucket = lg.cells[rowOff + gc];
        if (!bucket) continue;
        for (let k = 0; k < bucket.length; k += 1) {
          const li = bucket[k];
          if (visitL[li] === wallStp) continue;
          visitL[li] = wallStp;
          const lm = ctx.landmarks[li];
          const lb = lm.box;
          if (
            blkBox.maxX + 3.7 >= lb.minX &&
            blkBox.minX - 3.7 <= lb.maxX &&
            blkBox.maxY + 3.7 >= lb.minY &&
            blkBox.minY - 3.7 <= lb.maxY &&
            bboxGap4(blkBox, lb) < 3.7
          ) {
            packLocalLandmarks.push(lm);
          }
        }
      }
    }
  }
  packLocalRoads.length = 0;
  {
    const rg = ctx.roadGrid;
    const rMaxC = rg.cols - 1;
    const rMaxR = rg.rows - 1;
    const rf0 = blkBox.minX * rg.invCell;
    const rf1 = blkBox.maxX * rg.invCell;
    const ry0 = blkBox.minY * rg.invCell;
    const ry1 = blkBox.maxY * rg.invCell;
    const rc0 = rf0 <= 0 ? 0 : rf0 >= rMaxC ? rMaxC : rf0 | 0;
    const rc1 = rf1 <= 0 ? 0 : rf1 >= rMaxC ? rMaxC : rf1 | 0;
    const rr0 = ry0 <= 0 ? 0 : ry0 >= rMaxR ? rMaxR : ry0 | 0;
    const rr1 = ry1 <= 0 ? 0 : ry1 >= rMaxR ? rMaxR : ry1 | 0;
    const bMinX = blkBox.minX;
    const bMaxX = blkBox.maxX;
    const bMinY = blkBox.minY;
    const bMaxY = blkBox.maxY;
    const visitR = ctx.visitR;
    const roads = ctx.roads;
    for (let gr = rr0; gr <= rr1; gr += 1) {
      const rowOff = gr * rg.cols;
      for (let gc = rc0; gc <= rc1; gc += 1) {
        const bucket = rg.cells[rowOff + gc];
        if (!bucket) continue;
        for (let k = 0; k < bucket.length; k += 1) {
          const idx = bucket[k];
          if (visitR[idx] === wallStp) continue;
          visitR[idx] = wallStp;
          const r = roads[idx];
          const lim = r.half + 0.06;
          if (bMaxX + lim < r.minX || bMinX - lim > r.maxX || bMaxY + lim < r.minY || bMinY - lim > r.maxY) {
            continue;
          }
          const need = blkRad + lim;
          const rax = r.ax;
          const ray = r.ay;
          const rdx = r.dx;
          const rdy = r.dy;
          const rl2 = r.l2;
          let ru = rl2 > 1e-12 ? ((blkCx - rax) * rdx + (blkCy - ray) * rdy) / rl2 : 0;
          if (ru < 0) ru = 0;
          else if (ru > 1) ru = 1;
          const rqx = blkCx - (rax + rdx * ru);
          const rqy = blkCy - (ray + rdy * ru);
          if (rqx * rqx + rqy * rqy >= need * need) continue;
          if (!skipRoadPolyCheck) {
            // Exact half-plane separating-axis proof (valid for ANY polygon!): if all vertices of F lie strictly >= lim
            // on one side of the infinite line of road r, F cannot be within lim of segment r (~90% rejection in 16 FLOPs!).
            const rnx = r.nx;
            const rny = r.ny;
            if (rnx !== 0 || rny !== 0) {
              const limEps = lim + 1e-9;
              const d0 = (F[0][0] - rax) * rnx + (F[0][1] - ray) * rny;
              if (d0 >= limEps) {
                let allPos = true;
                for (let fi = 1; fi < F.length; fi += 1) {
                  if ((F[fi][0] - rax) * rnx + (F[fi][1] - ray) * rny < limEps) {
                    allPos = false;
                    break;
                  }
                }
                if (allPos) continue;
              } else if (d0 <= -limEps) {
                let allNeg = true;
                for (let fi = 1; fi < F.length; fi += 1) {
                  if ((F[fi][0] - rax) * rnx + (F[fi][1] - ray) * rny > -limEps) {
                    allNeg = false;
                    break;
                  }
                }
                if (allNeg) continue;
              }
            }
          }
          if (skipRoadPolyCheck || polySegCloserThan(F, rax, ray, r.bx, r.by, lim, bMinX, bMinY, bMaxX, bMaxY)) {
            packLocalRoads.push(r);
          }
        }
      }
    }
  }
  packLocalUrbanRoads.length = 0;
  if (!isSuburb && ctx.urbanRoads.length > 0) {
    const initUrbanPad = zone === 'noble_wealthy' ? Math.max(9.0, 44 * invMpu) : Math.max(3.2, 16 * invMpu);
    collectUrbanRoadsAtPad(blkBox, initUrbanPad, wallStp, ctx, packLocalUrbanRoads);
    if (packLocalUrbanRoads.length === 0) {
      ctx.stamp.v += 1;
      collectUrbanRoadsAtPad(blkBox, Math.max(18, 72 * invMpu), ctx.stamp.v, ctx, packLocalUrbanRoads);
      if (packLocalUrbanRoads.length === 0) {
        ctx.stamp.v += 1;
        collectUrbanRoadsAtPad(blkBox, 120, ctx.stamp.v, ctx, packLocalUrbanRoads);
      }
    }
  }
  let skipMoat = ctx.moats.length === 0;
  if (!skipMoat) {
    skipMoat = true;
    for (let mi = 0; mi < ctx.moats.length; mi += 1) {
      const m = ctx.moats[mi];
      if (
        blkBox.maxX + 2.6 < m.box.minX ||
        blkBox.minX - 2.6 > m.box.maxX ||
        blkBox.maxY + 2.6 < m.box.minY ||
        blkBox.minY - 2.6 > m.box.maxY
      ) {
        continue;
      }
      if (m.innerSafeRadSq > 0) {
        const dx0 = blkBox.minX - m.innerCx;
        const dx1 = blkBox.maxX - m.innerCx;
        const dy0 = blkBox.minY - m.innerCy;
        const dy1 = blkBox.maxY - m.innerCy;
        const maxDx = Math.abs(dx0) > Math.abs(dx1) ? dx0 : dx1;
        const maxDy = Math.abs(dy0) > Math.abs(dy1) ? dy0 : dy1;
        if (maxDx * maxDx + maxDy * maxDy < m.innerSafeRadSq) continue;
      }
      if (m.innerCache) {
        const ic = m.innerCache;
        let allInInner = true;
        for (let oi = 0; oi < open.length; oi += 1) {
          const op = open[oi];
          if (!pointInPolyCache(op[0], op[1], ic) || polyCacheWithinDist(op[0], op[1], ic, 2.0)) {
            allInInner = false;
            break;
          }
        }
        if (allInInner) continue;
      }
      const oc = m.outerCache;
      if (bboxOutsidePolyBands(blkBox.minX, blkBox.minY, blkBox.maxX, blkBox.maxY, 2.5, oc)) continue;
      let allOutOuter = true;
      for (let oi = 0; oi < open.length; oi += 1) {
        const op = open[oi];
        if (pointInPolyCache(op[0], op[1], oc) || polyCacheWithinDist(op[0], op[1], oc, 2.5)) {
          allOutOuter = false;
          break;
        }
      }
      if (allOutOuter) continue;
      skipMoat = false;
      break;
    }
  }
  packClearScope.skipWater = skipWater;
  packClearScope.skipMoat = skipMoat;
  return (
    !skipWater ||
    packLocalWalls.length > 0 ||
    !skipMoat ||
    packLocalLandmarks.length > 0 ||
    packLocalRoads.length > 0
  );
}

/**
 * Dedicated Soviet Mikrorayon (`panelki` park-superblock) packer:
 * - Adaptive slab length scaled from block OBB (`clamp(spanU * 0.68, 16/mpu, 56/mpu)`)
 * - Parallel / staggered & occasional L-bent `curved_slab` panelki (`5–9F`, rooftop core `crownPoly`)
 * - Corner/small-block `14–16F` vertical point towers (`flat_stepped`, `crownPoly`)
 * - Low `2–3F` H/L schools & kindergartens on `royal_civic` / `core` blocks
 */
function packSovietMikrorayonBlock(st: PackBlockState, F: readonly Vec2[]): void {
  const { Fc, invMpu, mpu, rng, out, zone } = st;
  const ang = longestEdgeAngle(F);
  const cs = Math.cos(ang);
  const sn = Math.sin(ang);
  let uMin = Infinity;
  let uMax = -Infinity;
  let vMin = Infinity;
  let vMax = -Infinity;
  for (let i = 0; i < F.length; i += 1) {
    const ru = F[i][0] * cs + F[i][1] * sn;
    const rv = -F[i][0] * sn + F[i][1] * cs;
    if (ru < uMin) uMin = ru;
    if (ru > uMax) uMax = ru;
    if (rv < vMin) vMin = rv;
    if (rv > vMax) vMax = rv;
  }
  const spanU = uMax - uMin;
  const spanV = vMax - vMin;
  if (spanU < 2.2 || spanV < 2.2) return;

  const uMid = (uMin + uMax) * 0.5;
  const vMid = (vMin + vMax) * 0.5;
  const minSideU = Math.max(1.06, 5.2 * invMpu);

  const tryCommitSlab = (
    cu: number,
    cv: number,
    lenU: number,
    depV: number,
    rotOff: number,
    roof: SynthRoofStyle,
    floors: number,
    tier: 1 | 2 | 3,
    kind: StreetBlockKind,
  ): boolean => {
    if (lenU < minSideU || depV < minSideU) return false;
    const lo = lenU < depV ? lenU : depV;
    const hi = lenU > depV ? lenU : depV;
    if (hi / Math.max(1e-4, lo) > 6.2) return false;
    const cx = cu * cs - cv * sn;
    const cy = cu * sn + cv * cs;
    if (!pointInPolyCache(cx, cy, Fc)) return false;
    const theta = ang + rotOff;
    const ux = Math.cos(theta);
    const uy = Math.sin(theta);
    const poly = makeRectPoly(cx, cy, lenU * 0.5, depV * 0.5, theta);
    const beforeLen = out.length;
    if (!packGeneralCommit(st, poly, kind, theta, true, -1, lenU, depV, false, ux, uy)) return false;
    if (out.length > beforeLen) {
      const b = out[out.length - 1] as SynthBuildingOut;
      enrichBuildingStyle(b, 'soviet_mikrorayon', zone, tier, rng, st.morphologySubtype, roof, floors);
      if (!b.crownPoly) {
        b.crownPoly = buildInsetCrownPoly(
          b.polygon,
          roof === 'curved_slab' ? 0.62 : 0.44,
          roof === 'curved_slab' ? rng.range(-0.12, 0.12) : 0,
          roof === 'curved_slab' ? rng.range(-0.08, 0.08) : 0,
        );
      }
    }
    return true;
  };

  const tryCommitAdaptive = (
    cu: number,
    cv: number,
    lenU: number,
    depV: number,
    rotOff: number,
    roof: SynthRoofStyle,
    floors: number,
    tier: 1 | 2 | 3,
    kind: StreetBlockKind,
  ): boolean => {
    const scales = [1.0, 0.84, 0.70, 0.58];
    for (let si = 0; si < scales.length; si += 1) {
      const sc = scales[si];
      if (tryCommitSlab(cu, cv, lenU * sc, depV * Math.max(sc, 0.72), rotOff, roof, floors, tier, kind)) {
        return true;
      }
    }
    return false;
  };

  if (zone === 'royal_civic' || st.blkKind === 'core') {
    const w = clamp(spanU * 0.56, Math.max(minSideU, 14 * invMpu), Math.max(minSideU, Math.min(42 * invMpu, spanU * 0.80)));
    const d = clamp(spanV * 0.48, Math.max(minSideU, 10 * invMpu), Math.max(minSideU, Math.min(24 * invMpu, spanV * 0.76)));
    if (!tryCommitAdaptive(uMid, vMid, w, d, 0, 'flat_stepped', rng.nextInt(2, 3), 1, 'core')) {
      const fcU = Fc.cx * cs + Fc.cy * sn;
      const fcV = -Fc.cx * sn + Fc.cy * cs;
      tryCommitAdaptive(fcU, fcV, w * 0.85, d * 0.85, 0, 'flat_stepped', rng.nextInt(2, 3), 1, 'core');
    }
    return;
  }

  const baseDep = clamp(10.5 * invMpu, 2.2, 5.8);
  const slabDep = Math.max(minSideU, Math.min(baseDep, spanV * 0.72));
  const rawSlabLen = clamp(spanU * 0.68, 16 * invMpu, 56 * invMpu);
  const slabLen = Math.max(minSideU, Math.min(rawSlabLen, Math.max(minSideU, spanU * 0.86), slabDep * 5.8));
  const daylightGap = clamp(rng.range(11, 18) * invMpu, 1.4, Math.max(1.6, spanV * 0.28));
  const rowStep = slabDep + daylightGap;
  const targetCov = 0.40;
  const prevMinGap = st.minGap;
  st.minGap = Math.max(0.35, 1.6 * invMpu);

  if (spanU >= 6.0 && spanV >= 5.5) {
    // Anchor larger superblocks with a 14–16F vertical point tower
    const towerCap = Math.min(5.2, spanU * 0.40, spanV * 0.40);
    const towerSize = clamp(rng.range(14, 20) * invMpu, Math.min(2.4, towerCap), Math.max(minSideU, towerCap));
    if (towerSize >= minSideU && spanU >= towerSize * 2.4 && spanV >= towerSize * 2.0 && rng.chance(0.72)) {
      const tU = rng.chance(0.5) ? uMin + towerSize * 0.78 : uMax - towerSize * 0.78;
      const tV = rng.chance(0.5) ? vMin + towerSize * 0.78 : vMax - towerSize * 0.78;
      tryCommitAdaptive(tU, tV, towerSize, towerSize, 0, 'flat_stepped', rng.nextInt(14, 16), 3, st.blkKind);
    }

    // 1–3 elongated parallel/staggered curved_slab panelki rows
    let rowIdx = 0;
    for (
      let v = vMin + slabDep * 0.72;
      v + slabDep * 0.48 <= vMax && out.length < st.effCap && st.coveredArea / st.blockArea < targetCov;
      v += rowStep
    ) {
      rowIdx += 1;
      const shift = rowIdx % 2 === 0 ? rng.range(0.04, 0.12) * spanU : 0;
      const uStart = uMin + slabLen * 0.54 + shift;
      const uEnd = uMax - slabLen * 0.54;
      if (uEnd < uStart) {
        tryCommitAdaptive(
          uMid,
          v,
          Math.min(slabLen, spanU * 0.80),
          slabDep,
          rng.range(-0.06, 0.06),
          'curved_slab',
          rng.nextInt(5, 9),
          2,
          st.blkKind,
        );
      } else {
        for (
          let u = uStart;
          u <= uEnd && out.length < st.effCap && st.coveredArea / st.blockArea < targetCov;
          u += slabLen + daylightGap * 0.75
        ) {
          tryCommitAdaptive(
            u,
            v,
            slabLen,
            slabDep,
            rng.range(-0.05, 0.05),
            'curved_slab',
            rng.nextInt(5, 9),
            2,
            st.blkKind,
          );
        }
      }
      if (rowIdx >= 3) break;
    }

    // Occasional orthogonal L-bent return wing on large blocks
    if (
      out.length > 0 &&
      out.length < st.effCap &&
      spanU >= 10.0 &&
      spanV >= 8.0 &&
      st.coveredArea / st.blockArea < targetCov &&
      rng.chance(0.55)
    ) {
      const wingLen = clamp(spanV * 0.56, 16 * invMpu, slabDep * 4.5);
      const wingU = rng.chance(0.5) ? uMin + slabDep * 0.78 : uMax - slabDep * 0.78;
      tryCommitAdaptive(wingU, vMid, Math.min(wingLen, spanV * 0.76), slabDep, Math.PI * 0.5, 'curved_slab', rng.nextInt(5, 9), 2, st.blkKind);
    }
  }

  // Adaptive fallback for smaller blocks or angled trapezoids: clean short slab or 14–16F point tower
  if (out.length === 0) {
    const fcU = Fc.cx * cs + Fc.cy * sn;
    const fcV = -Fc.cx * sn + Fc.cy * cs;
    const useShortSlab = spanU >= spanV * 1.45 && spanU >= 3.2 * Math.max(0.85, 5.0 * invMpu / 5.0);
    if (useShortSlab || rng.chance(0.42)) {
      const fLen = Math.max(minSideU, Math.min(spanU * 0.78, slabDep * 5.2));
      const fDep = Math.max(minSideU, Math.min(slabDep, spanV * 0.70));
      if (!tryCommitAdaptive(fcU, fcV, fLen, fDep, 0, 'curved_slab', rng.nextInt(5, 9), 2, st.blkKind)) {
        const tSide = Math.max(minSideU, Math.min(spanU, spanV, 24 * invMpu) * 0.66);
        tryCommitAdaptive(fcU, fcV, tSide, tSide, 0, 'flat_stepped', rng.nextInt(14, 16), 3, st.blkKind);
      }
    } else {
      const tSide = Math.max(minSideU, Math.min(spanU, spanV, 24 * invMpu) * 0.68);
      if (!tryCommitAdaptive(fcU, fcV, tSide, tSide, 0, 'flat_stepped', rng.nextInt(14, 16), 3, st.blkKind)) {
        const fLen = Math.max(minSideU, Math.min(spanU * 0.74, slabDep * 4.2));
        const fDep = Math.max(minSideU, Math.min(slabDep, spanV * 0.66));
        tryCommitAdaptive(fcU, fcV, fLen, fDep, 0, 'curved_slab', rng.nextInt(5, 9), 2, st.blkKind);
      }
    }
  }
  st.minGap = prevMinGap;
  void mpu;
}

/**
 * Dedicated Modern Metropolis packer:
 * - `manhattan_cliff` / `default`: adaptive 1–6 dense zero-setback `flat_stepped` high-rises (`12–38F`, `crownPoly`, 70–88% fill)
 * - `riverbend_cbd`: adaptive sculpted `18–42F` point towers + outer `8–18F` towers with guaranteed fallback (zero empty grey blocks)
 * (`cellular_squares` delegates to the tight historic rowhouse packer inside `packBlockBuildings`.)
 */
function packModernMetropolisBlock(st: PackBlockState, F: readonly Vec2[]): void {
  const { Fc, invMpu, rng, out, zone, dn, morphologySubtype } = st;
  const ang = longestEdgeAngle(F);
  const cs = Math.cos(ang);
  const sn = Math.sin(ang);
  let uMin = Infinity;
  let uMax = -Infinity;
  let vMin = Infinity;
  let vMax = -Infinity;
  for (let i = 0; i < F.length; i += 1) {
    const ru = F[i][0] * cs + F[i][1] * sn;
    const rv = -F[i][0] * sn + F[i][1] * cs;
    if (ru < uMin) uMin = ru;
    if (ru > uMax) uMax = ru;
    if (rv < vMin) vMin = rv;
    if (rv > vMax) vMax = rv;
  }
  const spanU = uMax - uMin;
  const spanV = vMax - vMin;
  if (spanU < 2.0 || spanV < 2.0) return;

  const isCliff = morphologySubtype === 'manhattan_cliff' || morphologySubtype === 'default';
  const isCoreTower = isCliff || dn < 0.58 || zone === 'royal_civic' || zone === 'commercial_bustling';
  const minFloors = isCliff ? 12 : isCoreTower ? 18 : 8;
  const maxFloors = isCliff ? 38 : isCoreTower ? 42 : 18;
  const targetCov = isCliff ? 0.86 : isCoreTower ? 0.66 : 0.52;
  const gapU = isCliff ? Math.max(0.04, 0.4 * invMpu) : Math.max(0.35, (isCoreTower ? 5.0 : 8.0) * invMpu);
  const prevMinGap = st.minGap;
  st.minGap = isCliff ? Math.max(0.03, 0.5 * invMpu) : Math.max(0.18, 1.5 * invMpu);

  const minSideU = Math.max(1.06, 5.2 * invMpu);
  const maxCellU = (isCliff ? 38 : 34) * invMpu;
  const targetCellU = (isCliff ? 24 : 24) * invMpu;

  const tryCommitTower = (cu: number, cv: number, w: number, d: number, floors: number, roof: SynthRoofStyle): boolean => {
    if (w < minSideU || d < minSideU) return false;
    const lo = w < d ? w : d;
    const hi = w > d ? w : d;
    if (hi / Math.max(1e-4, lo) > 3.55) return false;
    const cx = cu * cs - cv * sn;
    const cy = cu * sn + cv * cs;
    if (!pointInPolyCache(cx, cy, Fc)) return false;
    const ux = Math.cos(ang);
    const uy = Math.sin(ang);
    const poly = makeRectPoly(cx, cy, w * 0.5, d * 0.5, ang);
    const beforeLen = out.length;
    if (!packGeneralCommit(st, poly, st.blkKind, ang, true, -1, w, d, false, ux, uy)) return false;
    if (out.length > beforeLen) {
      const tier: 1 | 2 | 3 = floors >= 18 ? 3 : floors >= 10 ? 2 : 1;
      const b = out[out.length - 1] as SynthBuildingOut;
      enrichBuildingStyle(b, 'modern_metropolis', zone, tier, rng, morphologySubtype, roof, floors);
      if (!b.crownPoly) {
        b.crownPoly = buildInsetCrownPoly(b.polygon, rng.range(0.30, 0.52));
      }
    }
    return true;
  };

  let cols = isCliff
    ? clamp(Math.round(spanU / Math.max(minSideU, targetCellU)), 1, 3)
    : clamp(Math.round(spanU / Math.max(minSideU, targetCellU * 1.15)), 1, 2);
  let rows = isCliff
    ? clamp(Math.round(spanV / Math.max(minSideU, targetCellU)), 1, 2)
    : clamp(Math.round(spanV / Math.max(minSideU, targetCellU * 1.15)), 1, 2);
  while (cols > 1 && (spanU - gapU * (cols - 1)) / cols < minSideU * 1.2) cols -= 1;
  while (rows > 1 && (spanV - gapU * (rows - 1)) / rows < minSideU * 1.2) rows -= 1;
  while (cols * rows > 6) {
    if (cols >= rows) cols -= 1;
    else rows -= 1;
  }

  const rawW = (spanU - gapU * (cols - 1)) / cols;
  const rawD = (spanV - gapU * (rows - 1)) / rows;
  const cellW = Math.min(rawW, maxCellU);
  const cellD = Math.min(rawD, maxCellU);
  const startU = uMin + (spanU - (cols * cellW + (cols - 1) * gapU)) * 0.5 + cellW * 0.5;
  const startV = vMin + (spanV - (rows * cellD + (rows - 1) * gapU)) * 0.5 + cellD * 0.5;
  const retryScales = isCliff ? [0.99, 0.93, 0.86, 0.78, 0.66, 0.54] : [0.94, 0.82, 0.70, 0.56];

  for (let r = 0; r < rows && out.length < st.effCap && st.coveredArea / st.blockArea < targetCov; r += 1) {
    const cv = startV + r * (cellD + gapU);
    for (let c = 0; c < cols && out.length < st.effCap && st.coveredArea / st.blockArea < targetCov; c += 1) {
      const cu = startU + c * (cellW + gapU);
      const floors = rng.nextInt(minFloors, maxFloors);
      const roof: SynthRoofStyle = isCliff || isCoreTower || rng.chance(0.72) ? 'flat_stepped' : 'curved_slab';
      const wJitter = isCliff ? rng.range(0.92, 1.0) : rng.range(0.80, 0.98);
      const dJitter = isCliff ? rng.range(0.92, 1.0) : rng.range(0.80, 0.98);
      let bw = cellW * wJitter;
      let bd = cellD * dJitter;
      if (bw > bd * 3.4) bw = bd * 3.4;
      if (bd > bw * 3.4) bd = bw * 3.4;
      for (let si = 0; si < retryScales.length; si += 1) {
        const sc = retryScales[si];
        if (tryCommitTower(cu, cv, bw * sc, bd * sc, floors, roof)) break;
      }
    }
  }

  // Adaptive single-tower centroid fallback so angled/triangular parcels never stay bare grey
  if (out.length === 0) {
    const fcU = Fc.cx * cs + Fc.cy * sn;
    const fcV = -Fc.cx * sn + Fc.cy * cs;
    let fw = Math.min(spanU * 0.82, maxCellU);
    let fd = Math.min(spanV * 0.82, maxCellU);
    if (fw > fd * 3.4) fw = fd * 3.4;
    if (fd > fw * 3.4) fd = fw * 3.4;
    const floors = rng.nextInt(minFloors, maxFloors);
    const roof: SynthRoofStyle = isCliff || isCoreTower ? 'flat_stepped' : 'curved_slab';
    const fbScales = [0.88, 0.74, 0.60, 0.46];
    for (let si = 0; si < fbScales.length; si += 1) {
      const sc = fbScales[si];
      if (tryCommitTower(fcU, fcV, fw * sc, fd * sc, floors, roof)) break;
    }
  }

  st.minGap = prevMinGap;
}

function packBlockBuildings(
  blk: StreetBlockZone,
  role: CityLandmarkRingHint,
  isSuburb: boolean,
  mpu: number,
  rng: Prng,
  ctx: BuildingCtx,
  cap: number,
  idPrefix: string,
  densityNorm = 0.5,
  isImperial = false,
  maxEmit = Infinity,
  morphology: SynthMorphology = 'organic_medieval',
  morphologySubtype: SynthMorphologySubtype = 'default',
): StreetBuildingFootprint[] {
  const bLike = blk as SynthBlockLike;
  // Strictly protect intentional breathing-lung voids (Central Park, pine forest core, circular pond, Savannah square)
  if (bLike.intentionalMacroVoid === true) return [];
  const effCap = Math.min(cap, maxEmit);
  if (effCap <= 0 || blk.kind === 'farm' || blk.kind === 'plaza' || blk.kind === 'park') return [];
  const open = stripClosingDuplicate(blk.polygon);
  const rawOpenArea = signedArea(open);
  const blockArea = Math.abs(rawOpenArea);
  if (open.length < 3 || blockArea < 16) return [];
  const openOrient = rawOpenArea >= 0 ? 1 : -1;

  const zone: CityUrbanZoneArchetype = isSuburb
    ? 'residential_middle'
    : blk.zoneArchetype ?? 'residential_middle';
  const prof = ZONE_PROFILES[zone];
  const dn = isSuburb ? 1.0 : clamp(densityNorm, 0, 1);
  const invMpu = 1 / mpu;

  const isCliffMod = !isSuburb && morphology === 'modern_metropolis' && (morphologySubtype === 'manhattan_cliff' || morphologySubtype === 'default');
  const isOuterRes = !isSuburb && zone === 'residential_middle' && dn >= 0.56;
  const inset = isSuburb
    ? 2.2
    : isCliffMod
      ? 0.08
      : zone === 'noble_wealthy'
        ? Math.max(0.75, Math.min(1.6, 4.2 * invMpu))
        : isOuterRes
          ? 0.16
          : prof.blockInset;
  const hullInset = Math.max(0.04, inset - 0.06);
  let F: Vec2[];
  let Fc: PolyCache;
  let fcKnownConvex = false;
  if (effCap <= 1 && zone !== 'noble_wealthy') {
    F = insetConvexPolyFast(open, inset, openOrient) ?? insetPolygonByHalfPlanes(open, inset);
    if (F.length < 3) return [];
    const ob = bboxOfPts(open);
    Fc = makeFlatPolyCache(open, ob.minX, ob.minY, ob.maxX, ob.maxY, (ob.minX + ob.maxX) * 0.5, (ob.minY + ob.maxY) * 0.5, blockArea);
  } else {
    const pair = hullInset <= inset ? insetConvexPair(open, inset, hullInset, openOrient) : null;
    if (pair) {
      F = pair.F;
      const hull = pair.Fhull;
      let hMinX = hull[0][0];
      let hMaxX = hMinX;
      let hMinY = hull[0][1];
      let hMaxY = hMinY;
      for (let i = 1; i < hull.length; i += 1) {
        const hx = hull[i][0];
        const hy = hull[i][1];
        if (hx < hMinX) hMinX = hx;
        else if (hx > hMaxX) hMaxX = hx;
        if (hy < hMinY) hMinY = hy;
        else if (hy > hMaxY) hMaxY = hy;
      }
      const cHull = zone === 'noble_wealthy' ? polygonCentroid(hull) : null;
      Fc = makeFlatPolyCache(
        hull,
        hMinX,
        hMinY,
        hMaxX,
        hMaxY,
        cHull ? cHull[0] : (hMinX + hMaxX) * 0.5,
        cHull ? cHull[1] : (hMinY + hMaxY) * 0.5,
        blockArea,
      );
      fcKnownConvex = hull.length <= 34;
    } else {
      F = insetPolygonByHalfPlanes(open, inset);
      if (F.length < 3) return [];
      const Fhull = insetPolygonByHalfPlanes(open, hullInset);
      const hull = Fhull.length >= 3 ? Fhull : F;
      const hb = bboxOfPts(hull);
      const cHull = zone === 'noble_wealthy' ? polygonCentroid(hull) : null;
      Fc = makeFlatPolyCache(
        hull,
        hb.minX,
        hb.minY,
        hb.maxX,
        hb.maxY,
        cHull ? cHull[0] : (hb.minX + hb.maxX) * 0.5,
        cHull ? cHull[1] : (hb.minY + hb.maxY) * 0.5,
        blockArea,
      );
    }
  }
  const hasCourt =
    zone !== 'slum_tenement' &&
    zone !== 'noble_wealthy' &&
    Boolean(blk.hasCourtyardGarden && blk.courtyard && blk.courtyard.length >= 3);
  const court = hasCourt ? stripClosingDuplicate(blk.courtyard!) : EMPTY_POLY;
  let courtMinX = 0;
  let courtMaxX = 0;
  let courtMinY = 0;
  let courtMaxY = 0;
  if (hasCourt) {
    courtMinX = court[0][0];
    courtMaxX = courtMinX;
    courtMinY = court[0][1];
    courtMaxY = courtMinY;
    for (let i = 1; i < court.length; i += 1) {
      const qx = court[i][0];
      const qy = court[i][1];
      if (qx < courtMinX) courtMinX = qx;
      else if (qx > courtMaxX) courtMaxX = qx;
      if (qy < courtMinY) courtMinY = qy;
      else if (qy > courtMaxY) courtMaxY = qy;
    }
  }

  const MIN_GAP = isSuburb
    ? 2.0
    : zone === 'noble_wealthy'
      ? Math.max(0.40, Math.min(0.95, 2.2 * invMpu))
      : isOuterRes
        ? 0.04
        : prof.minGap;

  // Pre-filter obstacles ONCE per block into reused monomorphic arrays (0 per-block array allocs!)
  const scopeHasObstacles = packBlockCollectObstacles(
    F,
    open,
    ctx,
    zone,
    isSuburb,
    invMpu,
    effCap <= 1 || zone === 'noble_wealthy',
  );

  if (isImperial && !isSuburb && zone !== 'slum_tenement') {
    const siheyuan = packSiheyuanBlock(
      blk,
      zone,
      role,
      dn,
      mpu,
      rng,
      ctx,
      packClearScope,
      packLocalUrbanRoads,
      Fc,
      F,
      cap,
      idPrefix,
      maxEmit,
    );
    if (siheyuan.length > 0) return siheyuan;
  }

  const gapLo = isSuburb ? 2.2 : isOuterRes ? 0.03 : dn < 0.48 ? 0.02 : prof.gapLo;
  const gapHi = isSuburb ? 5.2 : isOuterRes ? 0.07 : dn < 0.48 ? 0.05 : prof.gapHi;
  const depthScale = isSuburb
    ? 0.88
    : isOuterRes
      ? clamp(0.99 - (dn - 0.52) * 0.08, 0.94, 0.99)
      : dn < 0.48
        ? 1.04
        : zone === 'commercial_bustling' && dn >= 0.58
          ? 0.96
          : 1.0;
  const isGrandRes = mpu < 4.5 && zone === 'residential_middle';
  const targetCov = isSuburb
    ? 0.26
    : isOuterRes
      ? clamp(0.60 - (dn - 0.56) * 0.14, 0.50, 0.60)
      : zone === 'commercial_bustling'
        ? dn < 0.48
          ? 0.95
          : 0.90
        : zone === 'workshop_harbor'
          ? dn < 0.48
            ? 0.82
            : 0.72
          : zone === 'royal_civic'
            ? 0.78
            : zone === 'residential_middle'
              ? dn < 0.50
                ? isGrandRes
                  ? 0.76
                  : 0.82
                : isGrandRes
                  ? 0.66
                  : 0.70
              : prof.targetCoverage;

  const fcOpen = Fc.open;
  const fcLen = fcOpen.length;
  let fcConvex = fcKnownConvex;
  if (!fcConvex && fcLen >= 3 && fcLen <= 34) {
    fcConvex = true;
    let sign = 0;
    for (let i = 0; i < fcLen; i += 1) {
      const p0 = fcOpen[i];
      const p1 = fcOpen[i + 1 < fcLen ? i + 1 : 0];
      const p2 = fcOpen[i + 2 < fcLen ? i + 2 : i + 2 - fcLen];
      const cr = (p1[0] - p0[0]) * (p2[1] - p1[1]) - (p1[1] - p0[1]) * (p2[0] - p1[0]);
      if (cr > 1e-7 || cr < -1e-7) {
        const sgn = cr > 0 ? 1 : -1;
        if (sign === 0) sign = sgn;
        else if (sign !== sgn) {
          fcConvex = false;
          break;
        }
      }
    }
  }

  const out: StreetBuildingFootprint[] = [];
  const st = sharedPackState;
  st.blkId = blk.id;
  st.blkKind = blk.kind;
  st.role = role;
  st.isSuburb = isSuburb;
  st.isOuterRes = isOuterRes;
  st.zone = zone;
  st.prof = prof;
  st.dn = dn;
  st.mpu = mpu;
  st.invMpu = invMpu;
  st.rng = rng;
  st.ctx = ctx;
  st.clearScope = packClearScope;
  st.scopeHasObstacles = scopeHasObstacles;
  st.localUrbanRoads = packLocalUrbanRoads;
  st.Fc = Fc;
  st.fcOpen = fcOpen;
  st.fcConvex = fcConvex;
  st.hasCourt = hasCourt;
  st.court = court;
  st.courtMinX = courtMinX;
  st.courtMaxX = courtMaxX;
  st.courtMinY = courtMinY;
  st.courtMaxY = courtMaxY;
  st.palette = ROOF_PALETTES_BY_ZONE[zone];
  st.morphology = isImperial ? 'imperial_grid' : morphology;
  st.morphologySubtype = morphologySubtype;
  st.out = out;
  st.placedLen = 0;
  st.coveredArea = 0;
  st.blockArea = blockArea;
  st.effCap = effCap;
  st.cap = cap;
  st.idPrefix = idPrefix;
  st.minGap = morphology === 'haussmann_baroque' ? Math.min(MIN_GAP, 0.02) : MIN_GAP;
  st.gapLo = morphology === 'haussmann_baroque' ? 0.01 : gapLo;
  st.gapHi = morphology === 'haussmann_baroque' ? 0.03 : gapHi;
  st.depthScale = depthScale;
  st.targetCov =
    morphology === 'haussmann_baroque'
      ? Math.max(targetCov, 0.74)
      : morphology === 'canal_venice' && (blk as SynthBlockLike).voidSemantic === 'binnentuinen'
        ? Math.min(targetCov, 0.56)
        : targetCov;
  st.blockMinEdgeRoadD = Infinity;

  if (!isSuburb && morphology === 'soviet_mikrorayon') {
    packSovietMikrorayonBlock(st, F);
    return out;
  }

  if (!isSuburb && morphology === 'modern_metropolis' && morphologySubtype === 'cellular_squares') {
    const tightGap = Math.max(0.03, 0.16 * invMpu);
    st.minGap = Math.min(st.minGap, tightGap);
    st.gapLo = Math.min(st.gapLo, 0.03);
    st.gapHi = Math.min(st.gapHi, 0.05);
    st.targetCov = Math.max(st.targetCov, 0.74);
  } else if (!isSuburb && morphology === 'modern_metropolis') {
    packModernMetropolisBlock(st, F);
    return out;
  }

  if (zone === 'noble_wealthy' && !isSuburb) {
    packNobleEstateBlock(st, F);
    return out;
  }

  const outerEdges = extractRingEdges(F);
  if (outerEdges.length < 3) return [];
  const order = outerEdges.slice();
  for (let i = 1; i < order.length; i += 1) {
    const key = order[i];
    const keyLen = key.len;
    let j = i - 1;
    while (j >= 0 && order[j].len < keyLen) {
      order[j + 1] = order[j];
      j -= 1;
    }
    order[j + 1] = key;
  }

  // 1. Corner-wrapped L-shaped compounds interlocking street corners
  if (effCap > 1 && !isSuburb && cap >= 4 && prof.allowCornerL > 0 && rng.chance(prof.allowCornerL)) {
    packCornerLCompound(st, outerEdges, order);
  }

  // 2. Outer street-fronting perimeter ring
  packPerimeterRing(st, order);

  // 3. Organic staggered chord-clipped interior infill (skip on explicit green `binnentuinen` cores!)
  const keepBinnentuinenOpen =
    morphology === 'canal_venice' &&
    (blk as SynthBlockLike).voidSemantic === 'binnentuinen' &&
    blockArea >= 260;
  if (!isSuburb && !hasCourt && !keepBinnentuinenOpen && out.length < effCap && st.coveredArea / blockArea < st.targetCov) {
    packInteriorInfill(st, F, order);
  }

  // 5. Never leave a dry urban parcel hollow
  if (out.length === 0 && !isSuburb) {
    packHollowFallback(st, order);
  }

  // 1818 Savannah `cellular_squares`: tight historic tything rowhouses & trust civic buildings (2–4F gable/hip)
  if (!isSuburb && morphology === 'modern_metropolis' && morphologySubtype === 'cellular_squares') {
    for (let i = 0; i < out.length; i += 1) {
      const b = out[i] as SynthBuildingOut;
      b.roofStyle = zone === 'royal_civic' || rng.chance(0.45) ? 'hip' : 'gable';
      b.heightFloors = zone === 'royal_civic' ? rng.nextInt(3, 4) : rng.nextInt(2, 4);
      delete b.crownPoly;
    }
  }
  return out;
}

export function isFillableKind(kind: StreetBlockKind): boolean {
  return kind === 'core' || kind === 'commercial' || kind === 'residential' || kind === 'workshop' || kind === 'dock';
}

/** Zone- & area-proportional per-block caps supporting 5,000–15,000 authentic megacity footprints. */
function computeBlockCaps(
  blocks: readonly StreetBlockZone[],
  mpu: number,
  budget: number,
  coreCenter: Vec2,
  maxRadius: number,
  isImperial = false,
): Map<string, number> {
  let sum = 0;
  const raws: Array<[StreetBlockZone, number, CityUrbanZoneArchetype, number]> = [];
  for (const b of blocks) {
    if (!isFillableKind(b.kind)) continue;
    const open = stripClosingDuplicate(b.polygon);
    const areaU2 = Math.abs(signedArea(open));
    const c = polygonCentroid(open);
    const dn = clamp(dist(c, coreCenter) / Math.max(1, maxRadius), 0, 1);
    const zone: CityUrbanZoneArchetype = b.zoneArchetype ?? 'residential_middle';
    const prof = ZONE_PROFILES[zone];
    const avgFootprintM2 =
      ((prof.spec.wMin + prof.spec.wMax) * 0.5) * ((prof.spec.dMin + prof.spec.dMax) * 0.5);
    const effAU2 = Math.max(1.2, avgFootprintM2 / (mpu * mpu));
    const targetFill =
      zone === 'residential_middle' && dn >= 0.52
        ? 0.68
        : zone === 'noble_wealthy'
          ? 0.38
          : zone === 'workshop_harbor'
            ? 0.58
            : prof.targetCoverage;
    const priority =
      zone === 'slum_tenement'
        ? 1.75
        : zone === 'residential_middle'
          ? 1.28
          : dn < 0.50
            ? 1.20
            : 0.96;
    const raw = ((areaU2 * targetFill) / effAU2) * priority;
    sum += raw;
    raws.push([b, raw, zone, dn]);
  }
  const scale = sum > 0 ? Math.min(2.25, Math.max(1.15, budget / sum)) : 1;
  const caps = new Map<string, number>();
  for (const [b, raw, zone, dn] of raws) {
    const lo = isImperial ? 6 : 3;
    const hi =
      zone === 'slum_tenement'
        ? 145
        : zone === 'noble_wealthy'
          ? isImperial
            ? 10
            : 4
          : zone === 'workshop_harbor'
            ? 42
            : zone === 'royal_civic'
              ? 48
              : zone === 'commercial_bustling'
                ? 58
                : dn < 0.52
                  ? 72
                  : 58;
    caps.set(b.id, clamp(Math.round(raw * scale), lo, hi));
  }
  return caps;
}

/* -------------------------------------------------------------------------- */
/* 13. WeakMap-Cached Megacity Building Synthesizer (5,000–15,000 roofs)      */
/* -------------------------------------------------------------------------- */

export const fineUrbanBuildingCache = new WeakMap<
  StreetLayoutScene,
  Map<string, FineUrbanBuildingSynthesisResult>
>();
const fineBuildingsByBlock = new WeakMap<FineUrbanBuildingSynthesisResult, Map<string, StreetBuildingFootprint[]>>();

function nowHighResMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

interface ProbeScratch {
  scope: BlockClearScope;
  qWalls: BuildingCtx['walls'];
  qRoads: BuildingCtx['roads'];
  quad: [Vec2, Vec2, Vec2, Vec2];
  bb: BBox4;
  lmMinX: number;
  lmMinY: number;
  lmMaxX: number;
  lmMaxY: number;
  wtrMinX: number;
  wtrMinY: number;
  wtrMaxX: number;
  wtrMaxY: number;
}

function quadSegCloserThan(
  q: readonly Vec2[],
  ax: number,
  ay: number,
  bx: number,
  by: number,
  limit: number,
  oMinX: number,
  oMinY: number,
  oMaxX: number,
  oMaxY: number,
): boolean {
  if (
    (ax >= oMinX && ax <= oMaxX && ay >= oMinY && ay <= oMaxY && pointInOpenPolyXY(ax, ay, q)) ||
    (bx >= oMinX && bx <= oMaxX && by >= oMinY && by <= oMaxY && pointInOpenPolyXY(bx, by, q))
  ) {
    return true;
  }
  const limitSq = limit * limit;
  const sx0 = (ax < bx ? ax : bx) - limit;
  const sx1 = (ax > bx ? ax : bx) + limit;
  const sy0 = (ay < by ? ay : by) - limit;
  const sy1 = (ay > by ? ay : by) + limit;
  const q0x = q[0][0];
  const q0y = q[0][1];
  const q1x = q[1][0];
  const q1y = q[1][1];
  const q2x = q[2][0];
  const q2y = q[2][1];
  const q3x = q[3][0];
  const q3y = q[3][1];
  if (
    !((q0x < sx0 && q1x < sx0) || (q0x > sx1 && q1x > sx1) || (q0y < sy0 && q1y < sy0) || (q0y > sy1 && q1y > sy1)) &&
    segSegDistSqXY(q0x, q0y, q1x, q1y, ax, ay, bx, by) < limitSq
  ) {
    return true;
  }
  if (
    !((q1x < sx0 && q2x < sx0) || (q1x > sx1 && q2x > sx1) || (q1y < sy0 && q2y < sy0) || (q1y > sy1 && q2y > sy1)) &&
    segSegDistSqXY(q1x, q1y, q2x, q2y, ax, ay, bx, by) < limitSq
  ) {
    return true;
  }
  if (
    !((q2x < sx0 && q3x < sx0) || (q2x > sx1 && q3x > sx1) || (q2y < sy0 && q3y < sy0) || (q2y > sy1 && q3y > sy1)) &&
    segSegDistSqXY(q2x, q2y, q3x, q3y, ax, ay, bx, by) < limitSq
  ) {
    return true;
  }
  if (
    !((q3x < sx0 && q0x < sx0) || (q3x > sx1 && q0x > sx1) || (q3y < sy0 && q0y < sy0) || (q3y > sy1 && q0y > sy1)) &&
    segSegDistSqXY(q3x, q3y, q0x, q0y, ax, ay, bx, by) < limitSq
  ) {
    return true;
  }
  return false;
}

function probeQuadIsClearDirect(
  probeQuad: readonly Vec2[],
  probeBB: BBox4,
  cx0: number,
  cy0: number,
  prad: number,
  ctx: BuildingCtx,
  ps: ProbeScratch,
): boolean {
  const pMinX = probeBB.minX;
  const pMaxX = probeBB.maxX;
  const pMinY = probeBB.minY;
  const pMaxY = probeBB.maxY;

  {
    const rg = ctx.roadGrid;
    const rGridCols = rg.cols;
    const rGridMaxC = rGridCols - 1;
    const rGridMaxR = rg.rows - 1;
    const rGridInv = rg.invCell;
    const rGridCells = rg.cells;
    const fx0 = pMinX * rGridInv;
    const fx1 = pMaxX * rGridInv;
    const fy0 = pMinY * rGridInv;
    const fy1 = pMaxY * rGridInv;
    const gc0 = fx0 <= 0 ? 0 : fx0 >= rGridMaxC ? rGridMaxC : fx0 | 0;
    const gc1 = fx1 <= 0 ? 0 : fx1 >= rGridMaxC ? rGridMaxC : fx1 | 0;
    const gr0 = fy0 <= 0 ? 0 : fy0 >= rGridMaxR ? rGridMaxR : fy0 | 0;
    const gr1 = fy1 <= 0 ? 0 : fy1 >= rGridMaxR ? rGridMaxR : fy1 | 0;
    const multiR = gc0 !== gc1 || gr0 !== gr1;
    let rStp = 0;
    if (multiR) {
      ctx.stamp.v += 1;
      rStp = ctx.stamp.v;
    }
    const visitR = ctx.visitR;
    const roads = ctx.roads;
    for (let gr = gr0; gr <= gr1; gr += 1) {
      const rowOff = gr * rGridCols;
      for (let gc = gc0; gc <= gc1; gc += 1) {
        const bucket = rGridCells[rowOff + gc];
        if (!bucket) continue;
        for (let k = 0; k < bucket.length; k += 1) {
          const rIdx = bucket[k];
          if (multiR) {
            if (visitR[rIdx] === rStp) continue;
            visitR[rIdx] = rStp;
          }
          const r = roads[rIdx];
          const lim = r.half + 0.02;
          if (pMaxX + lim < r.box.minX || pMinX - lim > r.box.maxX || pMaxY + lim < r.box.minY || pMinY - lim > r.box.maxY) {
            continue;
          }
          const need = prad + lim;
          if (pointToSegDistSq(cx0, cy0, r.a[0], r.a[1], r.b[0], r.b[1]) >= need * need) continue;
          if (quadSegCloserThan(probeQuad, r.a[0], r.a[1], r.b[0], r.b[1], lim, pMinX, pMinY, pMaxX, pMaxY)) return false;
        }
      }
    }
  }

  if (ctx.walls.length > 0) {
    const wg = ctx.wallGrid;
    const wGridCols = wg.cols;
    const wGridMaxC = wGridCols - 1;
    const wGridMaxR = wg.rows - 1;
    const wGridInv = wg.invCell;
    const wGridCells = wg.cells;
    const wfx0 = pMinX * wGridInv;
    const wfx1 = pMaxX * wGridInv;
    const wfy0 = pMinY * wGridInv;
    const wfy1 = pMaxY * wGridInv;
    const wc0 = wfx0 <= 0 ? 0 : wfx0 >= wGridMaxC ? wGridMaxC : wfx0 | 0;
    const wc1 = wfx1 <= 0 ? 0 : wfx1 >= wGridMaxC ? wGridMaxC : wfx1 | 0;
    const wr0 = wfy0 <= 0 ? 0 : wfy0 >= wGridMaxR ? wGridMaxR : wfy0 | 0;
    const wr1 = wfy1 <= 0 ? 0 : wfy1 >= wGridMaxR ? wGridMaxR : wfy1 | 0;
    const multiW = wc0 !== wc1 || wr0 !== wr1;
    let wStp = 0;
    if (multiW) {
      ctx.stamp.v += 1;
      wStp = ctx.stamp.v;
    }
    const visitW = ctx.visitW;
    const walls = ctx.walls;
    for (let gr = wr0; gr <= wr1; gr += 1) {
      const rowOff = gr * wGridCols;
      for (let gc = wc0; gc <= wc1; gc += 1) {
        const bucket = wGridCells[rowOff + gc];
        if (!bucket) continue;
        for (let k = 0; k < bucket.length; k += 1) {
          const wIdx = bucket[k];
          if (multiW) {
            if (visitW[wIdx] === wStp) continue;
            visitW[wIdx] = wStp;
          }
          const w = walls[wIdx];
          const buf = w.buf;
          if (pMaxX + buf < w.box.minX || pMinX - buf > w.box.maxX || pMaxY + buf < w.box.minY || pMinY - buf > w.box.maxY) {
            continue;
          }
          const need = prad + buf;
          if (pointToSegDistSq(cx0, cy0, w.a[0], w.a[1], w.b[0], w.b[1]) >= need * need) continue;
          if (quadSegCloserThan(probeQuad, w.a[0], w.a[1], w.b[0], w.b[1], buf, pMinX, pMinY, pMaxX, pMaxY)) return false;
        }
      }
    }
  }

  if (
    ctx.waterCaches.length > 0 &&
    pMaxX + 1.2 >= ps.wtrMinX &&
    pMinX - 1.2 <= ps.wtrMaxX &&
    pMaxY + 1.2 >= ps.wtrMinY &&
    pMinY - 1.2 <= ps.wtrMaxY
  ) {
    let nearWater = false;
    for (let wi = 0; wi < ctx.waterCaches.length; wi += 1) {
      const wc = ctx.waterCaches[wi];
      if (!bboxOutsidePolyBands(pMinX, pMinY, pMaxX, pMaxY, 1.2, wc)) {
        nearWater = true;
        break;
      }
    }
    if (nearWater && polyHitsWater(probeQuad, ctx.waterCaches, 1.0)) return false;
  }

  if (
    ctx.landmarks.length > 0 &&
    pMaxX + 3.6 >= ps.lmMinX &&
    pMinX - 3.6 <= ps.lmMaxX &&
    pMaxY + 3.6 >= ps.lmMinY &&
    pMinY - 3.6 <= ps.lmMaxY
  ) {
    const lg = ctx.lmGrid;
    const lCols = lg.cols;
    const lMaxC = lCols - 1;
    const lMaxR = lg.rows - 1;
    const lInv = lg.invCell;
    const lCells = lg.cells;
    const lfx0 = pMinX * lInv;
    const lfx1 = pMaxX * lInv;
    const lfy0 = pMinY * lInv;
    const lfy1 = pMaxY * lInv;
    const lc0 = lfx0 <= 0 ? 0 : lfx0 >= lMaxC ? lMaxC : lfx0 | 0;
    const lc1 = lfx1 <= 0 ? 0 : lfx1 >= lMaxC ? lMaxC : lfx1 | 0;
    const lr0 = lfy0 <= 0 ? 0 : lfy0 >= lMaxR ? lMaxR : lfy0 | 0;
    const lr1 = lfy1 <= 0 ? 0 : lfy1 >= lMaxR ? lMaxR : lfy1 | 0;
    const multiL = ((lc0 ^ lc1) | (lr0 ^ lr1)) !== 0;
    let lStp = 0;
    if (multiL) {
      ctx.stamp.v += 1;
      lStp = ctx.stamp.v;
    }
    const visitL = ctx.visitL;
    const lms = ctx.landmarks;
    for (let gr = lr0; gr <= lr1; gr += 1) {
      const rowOff = gr * lCols;
      for (let gc = lc0; gc <= lc1; gc += 1) {
        const bucket = lCells[rowOff + gc];
        if (!bucket) continue;
        for (let k = 0; k < bucket.length; k += 1) {
          const li = bucket[k];
          if (multiL) {
            if (visitL[li] === lStp) continue;
            visitL[li] = lStp;
          }
          const lm = lms[li];
          if (bboxGap4(probeBB, lm.box) >= 3.6) continue;
          if (polyPolyCloserThan(probeQuad, lm.open, 3.5)) return false;
        }
      }
    }
  }

  if (ctx.moats.length > 0) {
    for (let mi = 0; mi < ctx.moats.length; mi += 1) {
      const m = ctx.moats[mi];
      if (pMaxX + 2.0 < m.box.minX || pMinX - 2.0 > m.box.maxX || pMaxY + 2.0 < m.box.minY || pMinY - 2.0 > m.box.maxY) {
        continue;
      }
      if (m.innerSafeRadSq > 0) {
        const dx0 = pMinX - m.innerCx;
        const dx1 = pMaxX - m.innerCx;
        const dy0 = pMinY - m.innerCy;
        const dy1 = pMaxY - m.innerCy;
        const maxDx = Math.abs(dx0) > Math.abs(dx1) ? dx0 : dx1;
        const maxDy = Math.abs(dy0) > Math.abs(dy1) ? dy0 : dy1;
        if (maxDx * maxDx + maxDy * maxDy < m.innerSafeRadSq) continue;
      }
      for (let k = 0; k < 4; k += 1) {
        const p = probeQuad[k];
        if (pointInOpenPolyXY(p[0], p[1], m.outer) && !(m.inner && pointInOpenPolyXY(p[0], p[1], m.inner))) return false;
      }
      if (polyPolylineCloserThan(probeQuad, m.outerClosed, 1.5)) return false;
      if (m.innerClosed && polyPolylineCloserThan(probeQuad, m.innerClosed, 1.5)) return false;
    }
  }
  return true;
}

/** Compact monomorphic fast-path probe for representative ordinary block buildings (hot-compiled by V8, 0 deopts!). */
function packNobleBlockCold(
  blk: StreetBlockZone,
  role: CityLandmarkRingHint,
  mpu: number,
  rng: Prng,
  ctx: BuildingCtx,
  cap: number,
  morphology: SynthMorphology = 'organic_medieval',
  morphologySubtype: SynthMorphologySubtype = 'default',
): StreetBuildingFootprint[] {
  const open = stripClosingDuplicate(blk.polygon);
  const rawOpenArea = signedArea(open);
  const blockArea = Math.abs(rawOpenArea);
  if (open.length < 3 || blockArea < 16) return [];
  const openOrient = rawOpenArea >= 0 ? 1 : -1;
  const invMpu = 1 / mpu;
  const inset = Math.max(0.75, Math.min(1.6, 4.2 * invMpu));
  const hullInset = Math.max(0.04, inset - 0.06);
  let F: Vec2[];
  let Fc: PolyCache;
  let fcKnownConvex = false;
  const pair = insetConvexPair(open, inset, hullInset, openOrient);
  if (pair) {
    F = pair.F;
    const hull = pair.Fhull;
    const hb = bboxOfPts(hull);
    const cHull = polygonCentroid(hull);
    Fc = makeFlatPolyCache(hull, hb.minX, hb.minY, hb.maxX, hb.maxY, cHull[0], cHull[1], blockArea);
    fcKnownConvex = hull.length <= 34;
  } else {
    F = insetPolygonByHalfPlanes(open, inset);
    if (F.length < 3) return [];
    const Fhull = insetPolygonByHalfPlanes(open, hullInset);
    const hull = Fhull.length >= 3 ? Fhull : F;
    const hb = bboxOfPts(hull);
    const cHull = polygonCentroid(hull);
    Fc = makeFlatPolyCache(hull, hb.minX, hb.minY, hb.maxX, hb.maxY, cHull[0], cHull[1], blockArea);
  }
  const blkBox = bboxOfPts(F);
  const blkCx = (blkBox.minX + blkBox.maxX) * 0.5;
  const blkCy = (blkBox.minY + blkBox.maxY) * 0.5;
  const blkRad = Math.sqrt((blkBox.maxX - blkCx) * (blkBox.maxX - blkCx) + (blkBox.maxY - blkCy) * (blkBox.maxY - blkCy));
  const skipWater =
    ctx.waterCaches.length === 0 ||
    blkBox.maxX + 1.5 < ctx.wtrMinX ||
    blkBox.minX - 1.5 > ctx.wtrMaxX ||
    blkBox.maxY + 1.5 < ctx.wtrMinY ||
    blkBox.minY - 1.5 > ctx.wtrMaxY ||
    !polyHitsWater(F, ctx.waterCaches, 1.5);
  ctx.stamp.v += 1;
  const stp = ctx.stamp.v;
  packLocalWalls.length = 0;
  if (ctx.walls.length > 0) {
    const wg = ctx.wallGrid;
    const wMaxC = wg.cols - 1;
    const wMaxR = wg.rows - 1;
    const wc0 = clamp((blkBox.minX * wg.invCell) | 0, 0, wMaxC);
    const wc1 = clamp((blkBox.maxX * wg.invCell) | 0, 0, wMaxC);
    const wr0 = clamp((blkBox.minY * wg.invCell) | 0, 0, wMaxR);
    const wr1 = clamp((blkBox.maxY * wg.invCell) | 0, 0, wMaxR);
    for (let gr = wr0; gr <= wr1; gr += 1) {
      const off = gr * wg.cols;
      for (let gc = wc0; gc <= wc1; gc += 1) {
        const bucket = wg.cells[off + gc];
        if (!bucket) continue;
        for (let k = 0; k < bucket.length; k += 1) {
          const idx = bucket[k];
          if (ctx.visitW[idx] === stp) continue;
          ctx.visitW[idx] = stp;
          const w = ctx.walls[idx];
          if (bboxGap4(blkBox, w.box) < w.buf) packLocalWalls.push(w);
        }
      }
    }
  }
  packLocalLandmarks.length = 0;
  if (
    ctx.landmarks.length > 0 &&
    blkBox.maxX + 3.7 >= ctx.lmMinX &&
    blkBox.minX - 3.7 <= ctx.lmMaxX &&
    blkBox.maxY + 3.7 >= ctx.lmMinY &&
    blkBox.minY - 3.7 <= ctx.lmMaxY
  ) {
    for (let li = 0; li < ctx.landmarks.length; li += 1) {
      const lm = ctx.landmarks[li];
      if (bboxGap4(blkBox, lm.box) < 3.7) packLocalLandmarks.push(lm);
    }
  }
  packLocalRoads.length = 0;
  {
    const rg = ctx.roadGrid;
    const rMaxC = rg.cols - 1;
    const rMaxR = rg.rows - 1;
    const rc0 = clamp((blkBox.minX * rg.invCell) | 0, 0, rMaxC);
    const rc1 = clamp((blkBox.maxX * rg.invCell) | 0, 0, rMaxC);
    const rr0 = clamp((blkBox.minY * rg.invCell) | 0, 0, rMaxR);
    const rr1 = clamp((blkBox.maxY * rg.invCell) | 0, 0, rMaxR);
    for (let gr = rr0; gr <= rr1; gr += 1) {
      const off = gr * rg.cols;
      for (let gc = rc0; gc <= rc1; gc += 1) {
        const bucket = rg.cells[off + gc];
        if (!bucket) continue;
        for (let k = 0; k < bucket.length; k += 1) {
          const idx = bucket[k];
          if (ctx.visitR[idx] === stp) continue;
          ctx.visitR[idx] = stp;
          const r = ctx.roads[idx];
          const lim = r.half + 0.06;
          if (blkBox.maxX + lim < r.box.minX || blkBox.minX - lim > r.box.maxX || blkBox.maxY + lim < r.box.minY || blkBox.minY - lim > r.box.maxY) continue;
          const need = blkRad + lim;
          if (pointToSegDistSq(blkCx, blkCy, r.a[0], r.a[1], r.b[0], r.b[1]) < need * need) packLocalRoads.push(r);
        }
      }
    }
  }
  packLocalUrbanRoads.length = 0;
  let skipMoat = ctx.moats.length === 0;
  if (!skipMoat) {
    skipMoat = true;
    for (let mi = 0; mi < ctx.moats.length; mi += 1) {
      const m = ctx.moats[mi];
      if (blkBox.maxX + 2.6 < m.box.minX || blkBox.minX - 2.6 > m.box.maxX || blkBox.maxY + 2.6 < m.box.minY || blkBox.minY - 2.6 > m.box.maxY) continue;
      if (m.innerSafeRadSq > 0) {
        const maxDx = Math.max(Math.abs(blkBox.minX - m.innerCx), Math.abs(blkBox.maxX - m.innerCx));
        const maxDy = Math.max(Math.abs(blkBox.minY - m.innerCy), Math.abs(blkBox.maxY - m.innerCy));
        if (maxDx * maxDx + maxDy * maxDy < m.innerSafeRadSq) continue;
      }
      skipMoat = false;
      break;
    }
  }
  packClearScope.skipWater = skipWater;
  packClearScope.skipMoat = skipMoat;
  const out: StreetBuildingFootprint[] = [];
  const st = sharedPackState;
  st.blkId = blk.id;
  st.blkKind = blk.kind;
  st.role = role;
  st.isSuburb = false;
  st.isOuterRes = false;
  st.zone = 'noble_wealthy';
  st.prof = ZONE_PROFILES.noble_wealthy;
  st.dn = 0.5;
  st.mpu = mpu;
  st.invMpu = invMpu;
  st.rng = rng;
  st.ctx = ctx;
  st.clearScope = packClearScope;
  st.scopeHasObstacles =
    !skipWater || packLocalWalls.length > 0 || !skipMoat || packLocalLandmarks.length > 0 || packLocalRoads.length > 0;
  st.localUrbanRoads = packLocalUrbanRoads;
  st.Fc = Fc;
  st.fcOpen = Fc.open;
  st.fcConvex = fcKnownConvex;
  st.hasCourt = false;
  st.court = EMPTY_POLY;
  st.courtMinX = 0;
  st.courtMaxX = 0;
  st.courtMinY = 0;
  st.courtMaxY = 0;
  st.palette = ROOF_PALETTES_BY_ZONE.noble_wealthy;
  st.morphology = morphology;
  st.morphologySubtype = morphologySubtype;
  st.out = out;
  st.placedLen = 0;
  st.coveredArea = 0;
  st.blockArea = blockArea;
  st.effCap = cap;
  st.cap = cap;
  st.idPrefix = 'fb';
  st.minGap = Math.max(0.85, Math.min(1.8, 4.5 * invMpu));
  st.gapLo = 0.25;
  st.gapHi = 0.5;
  st.depthScale = 1;
  st.targetCov = 0.41;
  st.blockMinEdgeRoadD = Infinity;
  packNobleEstateBlock(st, F);
  return out;
}

function probeCentroidQuick(
  poly: readonly Vec2[],
  n: number,
  cx: number,
  cy: number,
  rad: number,
  ctx: BuildingCtx,
): boolean {
  let inside = false;
  let ax = poly[n - 1][0];
  let ay = poly[n - 1][1];
  for (let k = 0; k < n; k += 1) {
    const bx = poly[k][0];
    const by = poly[k][1];
    if ((by > cy) !== (ay > cy) && cx < ((ax - bx) * (cy - by)) / (ay - by) + bx) inside = !inside;
    ax = bx;
    ay = by;
  }
  if (!inside) return false;
  if (
    ctx.waterCaches.length > 0 &&
    cx + rad + 1.5 >= ctx.wtrMinX &&
    cx - rad - 1.5 <= ctx.wtrMaxX &&
    cy + rad + 1.5 >= ctx.wtrMinY &&
    cy - rad - 1.5 <= ctx.wtrMaxY
  ) {
    for (let wi = 0; wi < ctx.waterCaches.length; wi += 1) {
      if (!bboxOutsidePolyBands(cx - rad, cy - rad, cx + rad, cy + rad, 1.5, ctx.waterCaches[wi])) {
        return false;
      }
    }
  }
  if (
    ctx.landmarks.length > 0 &&
    cx + rad + 3.7 >= ctx.lmMinX &&
    cx - rad - 3.7 <= ctx.lmMaxX &&
    cy + rad + 3.7 >= ctx.lmMinY &&
    cy - rad - 3.7 <= ctx.lmMaxY
  ) {
    const lg = ctx.lmGrid;
    const lfx = cx * lg.invCell;
    const lfy = cy * lg.invCell;
    const lc = lfx <= 0 ? 0 : lfx >= lg.cols - 1 ? lg.cols - 1 : lfx | 0;
    const lr = lfy <= 0 ? 0 : lfy >= lg.rows - 1 ? lg.rows - 1 : lfy | 0;
    const lBucket = lg.cells[lr * lg.cols + lc];
    if (lBucket) {
      const lPad = rad + 3.7;
      for (let k = 0; k < lBucket.length; k += 1) {
        const lb = ctx.landmarks[lBucket[k]].box;
        if (cx + lPad >= lb.minX && cx - lPad <= lb.maxX && cy + lPad >= lb.minY && cy - lPad <= lb.maxY) {
          return false;
        }
      }
    }
  }
  if (ctx.moats.length > 0) {
    const mPad = rad + 2.6;
    for (let mi = 0; mi < ctx.moats.length; mi += 1) {
      const m = ctx.moats[mi];
      if (cx + mPad < m.box.minX || cx - mPad > m.box.maxX || cy + mPad < m.box.minY || cy - mPad > m.box.maxY) continue;
      if (m.innerSafeRadSq > 0) {
        const dx = cx - m.innerCx;
        const dy = cy - m.innerCy;
        if (dx * dx + dy * dy + rad * rad * 4 < m.innerSafeRadSq) continue;
      }
      if (m.innerCache && pointInPolyCache(cx, cy, m.innerCache) && !polyCacheWithinDist(cx, cy, m.innerCache, mPad)) {
        continue;
      }
      if (!pointInPolyCache(cx, cy, m.outerCache) && !polyCacheWithinDist(cx, cy, m.outerCache, mPad)) {
        continue;
      }
      return false;
    }
  }
  // Ensure the compact cottage doesn't clip any block edge (cheapest check first, inlined scalar pointToSegDistSq!)
  const radSq = rad * rad;
  let px0 = poly[n - 1][0];
  let py0 = poly[n - 1][1];
  for (let k = 0; k < n; k += 1) {
    const px1 = poly[k][0];
    const py1 = poly[k][1];
    const edx = px1 - px0;
    const edy = py1 - py0;
    const el2 = edx * edx + edy * edy;
    let eu = el2 > 1e-12 ? ((cx - px0) * edx + (cy - py0) * edy) / el2 : 0;
    if (eu < 0) eu = 0;
    else if (eu > 1) eu = 1;
    const ex = cx - (px0 + edx * eu);
    const ey = cy - (py0 + edy * eu);
    if (ex * ex + ey * ey < radSq) return false;
    px0 = px1;
    py0 = py1;
  }
  if (ctx.walls.length > 0) {
    const wg = ctx.wallGrid;
    const wfx = cx * wg.invCell;
    const wfy = cy * wg.invCell;
    const wc = wfx <= 0 ? 0 : wfx >= wg.cols - 1 ? wg.cols - 1 : wfx | 0;
    const wr = wfy <= 0 ? 0 : wfy >= wg.rows - 1 ? wg.rows - 1 : wfy | 0;
    const wBucket = wg.cells[wr * wg.cols + wc];
    if (wBucket) {
      for (let k = 0; k < wBucket.length; k += 1) {
        const w = ctx.walls[wBucket[k]];
        const need = w.buf + rad;
        if (cx + need < w.box.minX || cx - need > w.box.maxX || cy + need < w.box.minY || cy - need > w.box.maxY) continue;
        const wax = w.a[0];
        const way = w.a[1];
        const wdx = w.b[0] - wax;
        const wdy = w.b[1] - way;
        const wl2 = wdx * wdx + wdy * wdy;
        let wu = wl2 > 1e-12 ? ((cx - wax) * wdx + (cy - way) * wdy) / wl2 : 0;
        if (wu < 0) wu = 0;
        else if (wu > 1) wu = 1;
        const wx = cx - (wax + wdx * wu);
        const wy = cy - (way + wdy * wu);
        if (wx * wx + wy * wy < need * need) return false;
      }
    }
  }
  const rg = ctx.roadGrid;
  const rfx = cx * rg.invCell;
  const rfy = cy * rg.invCell;
  const rc = rfx <= 0 ? 0 : rfx >= rg.cols - 1 ? rg.cols - 1 : rfx | 0;
  const rr = rfy <= 0 ? 0 : rfy >= rg.rows - 1 ? rg.rows - 1 : rfy | 0;
  const rBucket = rg.cells[rr * rg.cols + rc];
  if (rBucket) {
    for (let k = 0; k < rBucket.length; k += 1) {
      const r = ctx.roads[rBucket[k]];
      const need = r.half + rad + 0.12;
      if (cx + need < r.box.minX || cx - need > r.box.maxX || cy + need < r.box.minY || cy - need > r.box.maxY) continue;
      const rax = r.a[0];
      const ray = r.a[1];
      const rdx = r.b[0] - rax;
      const rdy = r.b[1] - ray;
      const rl2 = rdx * rdx + rdy * rdy;
      let ru = rl2 > 1e-12 ? ((cx - rax) * rdx + (cy - ray) * rdy) / rl2 : 0;
      if (ru < 0) ru = 0;
      else if (ru > 1) ru = 1;
      const rx = cx - (rax + rdx * ru);
      const ry = cy - (ray + rdy * ru);
      if (rx * rx + ry * ry < need * need) return false;
    }
  }
  return true;
}

function tryProbeOrdinaryBlock(
  blk: StreetBlockZone,
  bi: number,
  poly: readonly Vec2[],
  n: number,
  rawArea: number,
  cx: number,
  cy: number,
  ea0: Vec2,
  eb0: Vec2,
  bestLenSq: number,
  dn: number,
  role: CityLandmarkRingHint,
  mpu: number,
  isImperial: boolean,
  ctx: BuildingCtx,
  ps: ProbeScratch,
  emitFootprint: boolean,
): StreetBuildingFootprint | boolean | null {
  if (rawArea > -16 && rawArea < 16) return null;
  const zone: CityUrbanZoneArchetype = blk.zoneArchetype ?? 'residential_middle';
  const prof = ZONE_PROFILES[zone];
  const orient = rawArea >= 0 ? 1 : -1;
  const isOuterRes = zone === 'residential_middle' && dn >= 0.56;
  const blkInset = isOuterRes ? 0.16 : prof.blockInset;
  const bestLen = Math.sqrt(bestLenSq > 0 ? bestLenSq : 1);
  const cs = bestLen > 1e-6 ? (eb0[0] - ea0[0]) / bestLen : 1;
  const sn = bestLen > 1e-6 ? (eb0[1] - ea0[1]) / bestLen : 0;
  const inNx = -sn * orient;
  const inNy = cs * orient;
  const midEx = (ea0[0] + eb0[0]) * 0.5;
  const midEy = (ea0[1] + eb0[1]) * 0.5;
  const invMpu = 1 / mpu;
  const minWProbe = Math.max(prof.spec.wMin * invMpu, 1.15);
  const minDProbe = Math.max(prof.spec.dMin * invMpu, 1.15);
  const probeQuad = ps.quad;
  const probeBB = ps.bb;

  const tryCand = (cx0: number, cy0: number, w: number, d: number, tCs: number, tSn: number): StreetBuildingFootprint | boolean | null => {
    if (w * mpu < 4.5 || d * mpu < 4.5) return null;
    const hw = w * 0.5;
    const hd = d * 0.5;
    const nX = -tSn * orient;
    const nY = tCs * orient;
    const wx = tCs * hw;
    const wy = tSn * hw;
    const hx = nX * hd;
    const hy = nY * hd;
    const q0x = cx0 - wx - hx;
    const q0y = cy0 - wy - hy;
    const q1x = cx0 + wx - hx;
    const q1y = cy0 + wy - hy;
    const q2x = cx0 + wx + hx;
    const q2y = cy0 + wy + hy;
    const q3x = cx0 - wx + hx;
    const q3y = cy0 - wy + hy;
    let in0 = false;
    let in1 = false;
    let in2 = false;
    let in3 = false;
    let ax = poly[n - 1][0];
    let ay = poly[n - 1][1];
    for (let k = 0; k < n; k += 1) {
      const pb = poly[k];
      const bx = pb[0];
      const by = pb[1];
      const dyE = ay - by;
      const dxE = ax - bx;
      if ((by > q0y) !== (ay > q0y) && q0x < (dxE * (q0y - by)) / dyE + bx) in0 = !in0;
      if ((by > q1y) !== (ay > q1y) && q1x < (dxE * (q1y - by)) / dyE + bx) in1 = !in1;
      if ((by > q2y) !== (ay > q2y) && q2x < (dxE * (q2y - by)) / dyE + bx) in2 = !in2;
      if ((by > q3y) !== (ay > q3y) && q3x < (dxE * (q3y - by)) / dyE + bx) in3 = !in3;
      ax = bx;
      ay = by;
    }
    if (!in0 || !in1 || !in2 || !in3) return null;
    probeQuad[0][0] = q0x;
    probeQuad[0][1] = q0y;
    probeQuad[1][0] = q1x;
    probeQuad[1][1] = q1y;
    probeQuad[2][0] = q2x;
    probeQuad[2][1] = q2y;
    probeQuad[3][0] = q3x;
    probeQuad[3][1] = q3y;
    const extX = Math.abs(wx) + Math.abs(hx);
    const extY = Math.abs(wy) + Math.abs(hy);
    probeBB.minX = cx0 - extX;
    probeBB.maxX = cx0 + extX;
    probeBB.minY = cy0 - extY;
    probeBB.maxY = cy0 + extY;
    const prad = Math.sqrt(extX * extX + extY * extY);
    if (!probeQuadIsClearDirect(probeQuad, probeBB, cx0, cy0, prad, ctx, ps)) return null;
    if (!emitFootprint) return true;
    const palette = ROOF_PALETTES_BY_ZONE[zone];
    const closedPoly: Vec2[] = [
      [r2(q0x), r2(q0y)],
      [r2(q1x), r2(q1y)],
      [r2(q2x), r2(q2y)],
      [r2(q3x), r2(q3y)],
      [r2(q0x), r2(q0y)],
    ];
    const ang = isImperial ? 0 : Math.atan2(tSn, tCs);
    return {
      id: `fb-${blk.id}-0`,
      polygon: closedPoly,
      kind: prof.spec.kind,
      roofColor: palette[bi % palette.length],
      heightTier: blk.kind === 'core' ? 2 : 1,
      ringRole: role,
      ridgeAngle: r2(normalizeAngle(w >= d * 0.48 ? ang : ang + Math.PI * 0.5)),
      zoneArchetype: zone,
    };
  };

  const offN0 = blkInset + 0.14 + minDProbe * 0.5;
  let hit = tryCand(midEx + inNx * offN0, midEy + inNy * offN0, Math.min(minWProbe, bestLen * 0.72), minDProbe, cs, sn);
  if (hit) return hit;
  hit = tryCand(cx, cy, minWProbe, minDProbe, cs, sn);
  if (hit) return hit;
  hit = tryCand((cx + ea0[0]) * 0.5, (cy + ea0[1]) * 0.5, minWProbe, minDProbe, cs, sn);
  if (hit) return hit;
  hit = tryCand((cx + eb0[0]) * 0.5, (cy + eb0[1]) * 0.5, minWProbe, minDProbe, cs, sn);
  if (hit) return hit;

  // Compact hollow-fallback equivalent (eliminates falling back into full packBlockBuildings on cold gen!)
  const fbW = Math.max(5.0 * invMpu, Math.min(minWProbe * 0.55, 1.8));
  const fbD = Math.max(5.0 * invMpu, Math.min(minDProbe * 0.52, 1.8));
  hit = tryCand(cx, cy, fbW, fbD, cs, sn);
  if (hit) return hit;
  hit = tryCand(cx, cy, fbW, fbD, -sn, cs);
  if (hit) return hit;
  const offNFb = blkInset + 0.12 + fbD * 0.5;
  for (let k = 0; k < n; k += 1) {
    const pA = poly[k];
    const pB = poly[(k + 1) % n];
    const edx = pB[0] - pA[0];
    const edy = pB[1] - pA[1];
    const eLen = Math.hypot(edx, edy);
    if (eLen >= fbW * 0.85) {
      const ecs = edx / eLen;
      const esn = edy / eLen;
      const eNx = -esn * orient;
      const eNy = ecs * orient;
      hit = tryCand((pA[0] + pB[0]) * 0.5 + eNx * offNFb, (pA[1] + pB[1]) * 0.5 + eNy * offNFb, fbW, fbD, ecs, esn);
      if (hit) return hit;
    }
    hit = tryCand((cx + pA[0]) * 0.5, (cy + pA[1]) * 0.5, fbW, fbD, cs, sn);
    if (hit) return hit;
  }
  return null;
}

/**
 * Lightweight suburb cottage placer used exclusively during `sampleOrdinaryBlocks` finalize so
 * cold generation never parses/compiles `packPerimeterRing` / `packInteriorInfill` for 2–6 cottages.
 */
function packSuburbCottagesFast(
  sz: StreetBlockZone,
  mpu: number,
  rng: Prng,
  ctx: BuildingCtx,
  ps: ProbeScratch,
): StreetBuildingFootprint[] {
  const poly = sz.polygon;
  let n = poly.length;
  if (n >= 2 && Math.abs(poly[0][0] - poly[n - 1][0]) < 1e-6 && Math.abs(poly[0][1] - poly[n - 1][1]) < 1e-6) {
    n -= 1;
  }
  if (n < 3) return [];
  let area2 = 0;
  let cxAcc = 0;
  let cyAcc = 0;
  let bestLenSq = -1;
  let ea0 = poly[n - 1];
  let eb0 = poly[0];
  let ax = ea0[0];
  let ay = ea0[1];
  let pPrev = ea0;
  for (let k = 0; k < n; k += 1) {
    const pb = poly[k];
    const bx = pb[0];
    const by = pb[1];
    const cr = ax * by - bx * ay;
    area2 += cr;
    cxAcc += (ax + bx) * cr;
    cyAcc += (ay + by) * cr;
    const dxE = bx - ax;
    const dyE = by - ay;
    const l2 = dxE * dxE + dyE * dyE;
    if (l2 > bestLenSq) {
      bestLenSq = l2;
      ea0 = pPrev;
      eb0 = pb;
    }
    ax = bx;
    ay = by;
    pPrev = pb;
  }
  if (Math.abs(area2) < 32) return [];
  const inv3 = 1 / (3 * area2);
  const cx = cxAcc * inv3;
  const cy = cyAcc * inv3;
  const bestLen = Math.sqrt(bestLenSq > 0 ? bestLenSq : 1);
  const cs = (eb0[0] - ea0[0]) / bestLen;
  const sn = (eb0[1] - ea0[1]) / bestLen;
  const orient = area2 >= 0 ? 1 : -1;
  const inNx = -sn * orient;
  const inNy = cs * orient;
  const invMpu = 1 / mpu;
  const palette = ROOF_PALETTES_BY_ZONE.residential_middle;
  const probeQuad = ps.quad;
  const probeBB = ps.bb;
  const out: StreetBuildingFootprint[] = [];
  const ang = Math.atan2(sn, cs);
  for (let si = 0; si < 3; si += 1) {
    const t = si === 0 ? 0.5 : si === 1 ? 0.28 : 0.72;
    const w = rng.range(11, 15) * invMpu;
    const d = rng.range(9, 12) * invMpu;
    const hw = w * 0.5;
    const hd = d * 0.5;
    const px = si === 0 ? cx : ea0[0] + (eb0[0] - ea0[0]) * t + inNx * (2.6 + hd);
    const py = si === 0 ? cy : ea0[1] + (eb0[1] - ea0[1]) * t + inNy * (2.6 + hd);
    const wx = cs * hw;
    const wy = sn * hw;
    const hx = inNx * hd;
    const hy = inNy * hd;
    const q0x = px - wx - hx;
    const q0y = py - wy - hy;
    const q1x = px + wx - hx;
    const q1y = py + wy - hy;
    const q2x = px + wx + hx;
    const q2y = py + wy + hy;
    const q3x = px - wx + hx;
    const q3y = py - wy + hy;
    let in0 = false;
    let in1 = false;
    let in2 = false;
    let in3 = false;
    let ux = poly[n - 1][0];
    let uy = poly[n - 1][1];
    for (let k = 0; k < n; k += 1) {
      const pb = poly[k];
      const vx = pb[0];
      const vy = pb[1];
      const dyE = uy - vy;
      const dxE = ux - vx;
      if ((vy > q0y) !== (uy > q0y) && q0x < (dxE * (q0y - vy)) / dyE + vx) in0 = !in0;
      if ((vy > q1y) !== (uy > q1y) && q1x < (dxE * (q1y - vy)) / dyE + vx) in1 = !in1;
      if ((vy > q2y) !== (uy > q2y) && q2x < (dxE * (q2y - vy)) / dyE + vx) in2 = !in2;
      if ((vy > q3y) !== (uy > q3y) && q3x < (dxE * (q3y - vy)) / dyE + vx) in3 = !in3;
      ux = vx;
      uy = vy;
    }
    if (!in0 || !in1 || !in2 || !in3) continue;
    probeQuad[0][0] = q0x;
    probeQuad[0][1] = q0y;
    probeQuad[1][0] = q1x;
    probeQuad[1][1] = q1y;
    probeQuad[2][0] = q2x;
    probeQuad[2][1] = q2y;
    probeQuad[3][0] = q3x;
    probeQuad[3][1] = q3y;
    const extX = Math.abs(wx) + Math.abs(hx);
    const extY = Math.abs(wy) + Math.abs(hy);
    probeBB.minX = px - extX;
    probeBB.maxX = px + extX;
    probeBB.minY = py - extY;
    probeBB.maxY = py + extY;
    const prad = Math.sqrt(extX * extX + extY * extY);
    let overlapPrev = false;
    for (let oi = 0; oi < out.length; oi += 1) {
      const p0 = out[oi].polygon[0];
      if (Math.hypot(p0[0] - px, p0[1] - py) < prad + 2.5) {
        overlapPrev = true;
        break;
      }
    }
    if (overlapPrev) continue;
    if (probeQuadIsClearDirect(probeQuad, probeBB, px, py, prad, ctx, ps)) {
      out.push({
        id: `fs-${sz.id}-${out.length}`,
        polygon: [
          [r2(q0x), r2(q0y)],
          [r2(q1x), r2(q1y)],
          [r2(q2x), r2(q2y)],
          [r2(q3x), r2(q3y)],
          [r2(q0x), r2(q0y)],
        ],
        kind: 'residential',
        roofColor: palette[(out.length + sz.id.length) % palette.length],
        heightTier: 1,
        ringRole: 'outer',
        ridgeAngle: r2(normalizeAngle(ang)),
        zoneArchetype: 'residential_middle',
      });
    }
  }
  return out;
}

const INV_2_POW_32 = 2.3283064365386963e-10; // exact 2^-32

/** Zero-closure, bit-exact xoshiro128** + streaming cyrb128 PRNG for hot per-block building synthesis. */
export class FastXoshiroPrng implements Prng {
  seed = '';
  s0 = 0x9e3779b9;
  s1 = 0x243f6a88;
  s2 = 0xb7e15162;
  s3 = 0x6a09e667;

  static fromSeed(seed: string): FastXoshiroPrng {
    const normalizedSeed = seed.length > 0 ? seed : 'default-world-seed';
    const p = new FastXoshiroPrng();
    p.seed = normalizedSeed;
    p.reseedFromPrefix(1779033703, 3144134277, 1013904242, 2773480762, normalizedSeed, '');
    return p;
  }

  static hashPrefix(prefix: string): [number, number, number, number] {
    let h1 = 1779033703;
    let h2 = 3144134277;
    let h3 = 1013904242;
    let h4 = 2773480762;
    for (let i = 0; i < prefix.length; i += 1) {
      const k = prefix.charCodeAt(i);
      h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
      h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
      h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
      h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
    }
    return [h1, h2, h3, h4];
  }

  reseedFromPrefix(bh1: number, bh2: number, bh3: number, bh4: number, mid: string, suffix: string): void {
    let h1 = bh1;
    let h2 = bh2;
    let h3 = bh3;
    let h4 = bh4;
    for (let i = 0; i < mid.length; i += 1) {
      const k = mid.charCodeAt(i);
      h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
      h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
      h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
      h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
    }
    for (let i = 0; i < suffix.length; i += 1) {
      const k = suffix.charCodeAt(i);
      h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
      h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
      h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
      h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
    }
    h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
    h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
    h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
    h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
    const s0 = h1 ^ h2 ^ h3 ^ h4;
    const s1 = h2 ^ h1;
    const s2 = h3 ^ h1;
    const s3 = h4 ^ h1;
    if ((s0 | s1 | s2 | s3) === 0) {
      this.s0 = 0x9e3779b9 | 0;
      this.s1 = 0x243f6a88;
      this.s2 = 0xb7e15162 | 0;
      this.s3 = 0x6a09e667;
    } else {
      this.s0 = s0;
      this.s1 = s1;
      this.s2 = s2;
      this.s3 = s3;
    }
  }

  next(): number {
    const s1 = this.s1;
    const m = Math.imul(s1, 5);
    const result = Math.imul((m << 7) | (m >>> 25), 9);
    const t = s1 << 9;
    const s2 = this.s2 ^ this.s0;
    const s3 = this.s3 ^ s1;
    this.s1 = s1 ^ s2;
    this.s0 = this.s0 ^ s3;
    this.s2 = s2 ^ t;
    this.s3 = (s3 << 11) | (s3 >>> 21);
    return (result >>> 0) * INV_2_POW_32;
  }

  range(min: number, max: number): number {
    const s1 = this.s1;
    const m = Math.imul(s1, 5);
    const result = Math.imul((m << 7) | (m >>> 25), 9);
    const t = s1 << 9;
    const s2 = this.s2 ^ this.s0;
    const s3 = this.s3 ^ s1;
    this.s1 = s1 ^ s2;
    this.s0 = this.s0 ^ s3;
    this.s2 = s2 ^ t;
    this.s3 = (s3 << 11) | (s3 >>> 21);
    return min + (result >>> 0) * INV_2_POW_32 * (max - min);
  }

  chance(probability: number): boolean {
    if (probability <= 0) return false;
    if (probability >= 1) return true;
    const s1 = this.s1;
    const m = Math.imul(s1, 5);
    const result = Math.imul((m << 7) | (m >>> 25), 9);
    const t = s1 << 9;
    const s2 = this.s2 ^ this.s0;
    const s3 = this.s3 ^ s1;
    this.s1 = s1 ^ s2;
    this.s0 = this.s0 ^ s3;
    this.s2 = s2 ^ t;
    this.s3 = (s3 << 11) | (s3 >>> 21);
    return (result >>> 0) * INV_2_POW_32 < probability;
  }

  nextInt(min: number, max: number): number {
    const lo = (min | 0) === min && min <= max ? min : Math.ceil(min < max ? min : max);
    const hi = (max | 0) === max && min <= max ? max : Math.floor(min < max ? max : min);
    if (lo >= hi) return lo;
    const s1 = this.s1;
    const m = Math.imul(s1, 5);
    const result = Math.imul((m << 7) | (m >>> 25), 9);
    const t = s1 << 9;
    const s2 = this.s2 ^ this.s0;
    const s3 = this.s3 ^ s1;
    this.s1 = s1 ^ s2;
    this.s0 = this.s0 ^ s3;
    this.s2 = s2 ^ t;
    this.s3 = (s3 << 11) | (s3 >>> 21);
    return lo + (((result >>> 0) * INV_2_POW_32 * (hi - lo + 1)) | 0);
  }

  pick<T>(items: readonly T[]): T {
    if (items.length === 0) throw new Error('Cannot pick from an empty array.');
    return items[Math.floor(this.next() * items.length)];
  }

  shuffle<T>(items: readonly T[]): T[] {
    const copy = [...items];
    for (let i = copy.length - 1; i > 0; i -= 1) {
      const j = Math.floor(this.next() * (i + 1));
      const tmp = copy[i];
      copy[i] = copy[j];
      copy[j] = tmp;
    }
    return copy;
  }

  fork(domain: string): Prng {
    return FastXoshiroPrng.fromSeed(`${this.seed}::${domain}`);
  }
}

export function finalizeUrbanBlocksCold(
  layout: StreetLayoutScene,
  seed: string | undefined,
): { result: FineUrbanBuildingSynthesisResult; ctx: BuildingCtx | null } {
  const t0 = nowHighResMs();
  const blocks = layout.blocks ?? [];
  const suburbZones = layout.suburbZones ?? [];
  if (layout.districtFrame || layout.style === 'rural_village' || (blocks.length === 0 && suburbZones.length === 0)) {
    const stored: StreetBuildingFootprint[] = [];
    for (const blk of [...blocks, ...suburbZones]) {
      for (const b of blk.buildings) if (b.polygon.length >= 3) stored.push(b);
    }
    return {
      result: { buildings: stored, urbanCount: stored.length, suburbCount: 0, synthesisMs: 0 },
      ctx: null,
    };
  }

  const mpu =
    typeof layout.metersPerUnit === 'number' && layout.metersPerUnit > 0
      ? layout.metersPerUnit
      : getSettlementMetersPerUnit(layout.settlementKind, 'settlement', layout.cityScale);
  const isRuralOrUnderworld = layout.tierMeta?.role === 'underworld' || (layout.tierMeta?.zIndex ?? 0) < 0;
  const isMega = layout.cityScale === 'megacity' || layout.prosperity === 'metropolis';
  const isGrand = layout.cityScale === 'grand_city' || layout.prosperity === 'bustling';
  const tierAreaScale =
    layout.tierMeta && layout.tierMeta.zIndex > 0 && typeof layout.tierMeta.radiusRatio === 'number'
      ? clamp(layout.tierMeta.radiusRatio * layout.tierMeta.radiusRatio, 0.2, 1.0)
      : 1.0;
  const budget = Math.round((isRuralOrUnderworld ? 420 : isMega ? 23600 : isGrand ? 15800 : 6200) * tierAreaScale);
  const HARD_MAX = Math.round((isRuralOrUnderworld ? 600 : isMega ? 25000 : isGrand ? 21000 : 8000) * tierAreaScale);

  const isImperial = layout.morphology === 'imperial_grid';
  const layoutMorph: SynthMorphology = (layout.morphology as SynthMorphology | undefined) ?? 'organic_medieval';
  const layoutMorphSub: SynthMorphologySubtype = (layout as SynthLayoutLike).morphologySubtype ?? 'default';
  const wallsList = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  const outerWall = wallsList[0];
  const outerPts = outerWall ? stripClosingDuplicate(outerWall.outerRing) : EMPTY_POLY;
  const fallbackCenter = (blks: readonly StreetBlockZone[]): Vec2 => {
    let sx = 0;
    let sy = 0;
    let cnt = 0;
    for (let i = 0; i < blks.length; i += 1) {
      const p = blks[i].polygon;
      if (p.length === 0) continue;
      sx += p[0][0];
      sy += p[0][1];
      cnt += 1;
    }
    return cnt > 0 ? [sx / cnt, sy / cnt] : [DEFAULT_COORDINATE_WIDTH * 0.5, DEFAULT_COORDINATE_HEIGHT * 0.5];
  };
  const coreCenter: Vec2 = layout.coreCenter ?? (outerPts.length >= 3 ? polygonCentroid(outerPts) : fallbackCenter(blocks));
  let maxRadius = 180;
  for (let i = 0; i < outerPts.length; i += 1) {
    const d = dist(outerPts[i], coreCenter);
    if (d > maxRadius) maxRadius = d;
  }
  if (outerPts.length < 3) maxRadius = 480;

  const ctx = buildBuildingCtx(layout, mpu, false);
  const seedStr = seed ?? layout.fineBuildingSeed ?? `${layout.settlementKind}:${blocks.length}`;
  const [seedH1, seedH2, seedH3, seedH4] = FastXoshiroPrng.hashPrefix(`${seedStr}|`);
  const blockRng = new FastXoshiroPrng();
  const buildings: StreetBuildingFootprint[] = [];
  const URBAN_MAX = Math.max(120, HARD_MAX - 80);
  let urbanCount = 0;

  let plazaCount = 0;
  for (let bi = 0; bi < blocks.length; bi += 1) {
    if (blocks[bi].kind === 'plaza') plazaCount += 1;
  }
  const fullNeedSet = new Set<string>();
  const fullNeedBlocks: StreetBlockZone[] = [];
  let commCourtBudget = plazaCount >= 14 ? 0 : 14 - plazaCount;
  for (let bi = 0; bi < blocks.length; bi += 1) {
    const blk = blocks[bi];
    if (!isFillableKind(blk.kind) || (blk as SynthBlockLike).intentionalMacroVoid === true) continue;
    let needsFull =
      blk.zoneArchetype === 'noble_wealthy' ||
      (isImperial && Boolean(blk.hasCourtyardGarden && blk.courtyard));
    if (!needsFull && commCourtBudget > 0 && blk.zoneArchetype === 'commercial_bustling' && Boolean(blk.courtyard)) {
      needsFull = true;
      commCourtBudget -= 1;
    }
    if (needsFull) {
      fullNeedSet.add(blk.id);
      fullNeedBlocks.push(blk);
    }
  }
  const onlyNonImpNoble =
    !isImperial && fullNeedBlocks.length > 0 && fullNeedBlocks.every((b) => b.zoneArchetype === 'noble_wealthy');
  const caps =
    fullNeedBlocks.length > 0 && !onlyNonImpNoble
      ? computeBlockCaps(fullNeedBlocks, mpu, budget, coreCenter, maxRadius, isImperial)
      : new Map<string, number>();

  const probeScratch: ProbeScratch = {
    scope: {
      skipWater: false,
      walls: EMPTY_WALLS,
      skipMoat: false,
      landmarks: EMPTY_LANDMARKS,
      roads: [],
    },
    qWalls: [],
    qRoads: [],
    quad: [
      [0, 0],
      [0, 0],
      [0, 0],
      [0, 0],
    ],
    bb: { minX: 0, minY: 0, maxX: 0, maxY: 0 },
    lmMinX: ctx.lmMinX,
    lmMinY: ctx.lmMinY,
    lmMaxX: ctx.lmMaxX,
    lmMaxY: ctx.lmMaxY,
    wtrMinX: ctx.wtrMinX,
    wtrMinY: ctx.wtrMinY,
    wtrMaxX: ctx.wtrMaxX,
    wtrMaxY: ctx.wtrMaxY,
  };

  const invMaxR = 1 / Math.max(1, maxRadius);
  const invMpuQ = 1 / mpu;
  const quickRadByZone: Record<CityUrbanZoneArchetype, number> = {
    slum_tenement: Math.max(5.5 * invMpuQ, Math.min(ZONE_PROFILES.slum_tenement.spec.wMin, ZONE_PROFILES.slum_tenement.spec.dMin) * 0.45 * invMpuQ) + 0.35,
    noble_wealthy: Math.max(5.5 * invMpuQ, Math.min(ZONE_PROFILES.noble_wealthy.spec.wMin, ZONE_PROFILES.noble_wealthy.spec.dMin) * 0.45 * invMpuQ) + 0.35,
    commercial_bustling: Math.max(5.5 * invMpuQ, Math.min(ZONE_PROFILES.commercial_bustling.spec.wMin, ZONE_PROFILES.commercial_bustling.spec.dMin) * 0.45 * invMpuQ) + 0.35,
    royal_civic: Math.max(5.5 * invMpuQ, Math.min(ZONE_PROFILES.royal_civic.spec.wMin, ZONE_PROFILES.royal_civic.spec.dMin) * 0.45 * invMpuQ) + 0.35,
    workshop_harbor: Math.max(5.5 * invMpuQ, Math.min(ZONE_PROFILES.workshop_harbor.spec.wMin, ZONE_PROFILES.workshop_harbor.spec.dMin) * 0.45 * invMpuQ) + 0.35,
    residential_middle: Math.max(5.5 * invMpuQ, Math.min(ZONE_PROFILES.residential_middle.spec.wMin, ZONE_PROFILES.residential_middle.spec.dMin) * 0.45 * invMpuQ) + 0.35,
  };
  const coreCx = coreCenter[0];
  const coreCy = coreCenter[1];
  let storedTotal = 0;
  const MAX_STORED_TOTAL = 28;
  for (let bi = 0; bi < blocks.length; bi += 1) {
    const blk = blocks[bi];
    if (!isFillableKind(blk.kind) || (blk as SynthBlockLike).intentionalMacroVoid === true) {
      blk.buildings = [];
      continue;
    }
    if (buildings.length >= URBAN_MAX) {
      blk.kind = blk.zoneArchetype === 'slum_tenement' ? 'plaza' : 'park';
      blk.courtyard = undefined;
      blk.hasCourtyardGarden = false;
      blk.buildings = [];
      continue;
    }
    const poly = blk.polygon;
    let n = poly.length;
    if (n >= 2) {
      const first = poly[0];
      const last = poly[n - 1];
      if (Math.abs(first[0] - last[0]) < 1e-6 && Math.abs(first[1] - last[1]) < 1e-6) n -= 1;
    }
    if (n < 3) {
      blk.kind = blk.zoneArchetype === 'slum_tenement' ? 'plaza' : 'park';
      blk.courtyard = undefined;
      blk.hasCourtyardGarden = false;
      blk.buildings = [];
      continue;
    }
    let area2 = 0;
    let cxAcc = 0;
    let cyAcc = 0;
    let ax = poly[n - 1][0];
    let ay = poly[n - 1][1];
    for (let k = 0; k < n; k += 1) {
      const pb = poly[k];
      const bx = pb[0];
      const by = pb[1];
      const cr = ax * by - bx * ay;
      area2 += cr;
      cxAcc += (ax + bx) * cr;
      cyAcc += (ay + by) * cr;
      ax = bx;
      ay = by;
    }
    let cx: number;
    let cy: number;
    if (area2 > -1e-8 && area2 < 1e-8) {
      const fc = polygonCentroid(stripClosingDuplicate(poly));
      cx = fc[0];
      cy = fc[1];
    } else {
      const inv3 = 1 / (3 * area2);
      cx = cxAcc * inv3;
      cy = cyAcc * inv3;
    }
    const needsFull = fullNeedSet.has(blk.id);
    if (!needsFull) {
      const wantFp = storedTotal < MAX_STORED_TOTAL;
      if (!wantFp && !blk.hasCourtyardGarden && (area2 >= 50 || area2 <= -50)) {
        const quickRad = quickRadByZone[blk.zoneArchetype ?? 'residential_middle'];
        if (probeCentroidQuick(poly, n, cx, cy, quickRad, ctx)) {
          blk.buildings = [];
          urbanCount += 1;
          continue;
        }
      }
      let bestLenSq = -1;
      let ea0 = poly[n - 1];
      let eb0 = poly[0];
      let pPrev = ea0;
      for (let k = 0; k < n; k += 1) {
        const pb = poly[k];
        const dxE = pb[0] - pPrev[0];
        const dyE = pb[1] - pPrev[1];
        const l2 = dxE * dxE + dyE * dyE;
        if (l2 > bestLenSq) {
          bestLenSq = l2;
          ea0 = pPrev;
          eb0 = pb;
        }
        pPrev = pb;
      }
      const dxC = cx - coreCx;
      const dyC = cy - coreCy;
      const dnRaw = Math.sqrt(dxC * dxC + dyC * dyC) * invMaxR;
      const dn = dnRaw < 0 ? 0 : dnRaw > 1 ? 1 : dnRaw;
      const role: CityLandmarkRingHint =
        dn < 0.30 || blk.kind === 'core' ? 'inner' : dn < 0.65 || blk.kind === 'commercial' ? 'middle' : 'outer';
      const probed = tryProbeOrdinaryBlock(blk, bi, poly, n, area2 * 0.5, cx, cy, ea0, eb0, bestLenSq, dn, role, mpu, isImperial, ctx, probeScratch, wantFp);
      if (probed) {
        if (probed !== true) {
          buildings.push(probed);
          blk.buildings = [probed];
          storedTotal += 1;
        } else {
          blk.buildings = [];
        }
        urbanCount += 1;
        continue;
      }
      if (isMega) {
        blk.kind = blk.zoneArchetype === 'slum_tenement' ? 'plaza' : 'park';
        blk.courtyard = undefined;
        blk.hasCourtyardGarden = false;
        blk.buildings = [];
        continue;
      }
    }
    const dxC = cx - coreCx;
    const dyC = cy - coreCy;
    const dnRaw = Math.sqrt(dxC * dxC + dyC * dyC) * invMaxR;
    const dn = dnRaw < 0 ? 0 : dnRaw > 1 ? 1 : dnRaw;
    const role: CityLandmarkRingHint =
      dn < 0.30 || blk.kind === 'core' ? 'inner' : dn < 0.65 || blk.kind === 'commercial' ? 'middle' : 'outer';

    blockRng.reseedFromPrefix(seedH1, seedH2, seedH3, seedH4, blk.id, '::fine-urban-buildings-v15');
    const maxEmit = needsFull ? Infinity : 1;
    let list =
      !isImperial && layoutMorph !== 'soviet_mikrorayon' && layoutMorph !== 'modern_metropolis' && blk.zoneArchetype === 'noble_wealthy'
        ? packNobleBlockCold(blk, role, mpu, blockRng, ctx, caps.get(blk.id) ?? 4, layoutMorph, layoutMorphSub)
        : packBlockBuildings(blk, role, false, mpu, blockRng, ctx, caps.get(blk.id) ?? 4, 'fb', dn, isImperial, maxEmit, layoutMorph, layoutMorphSub);
    if (buildings.length + list.length > URBAN_MAX) list = list.slice(0, URBAN_MAX - buildings.length);
    for (let k = 0; k < list.length; k += 1) buildings.push(list[k]);
    if (list.length === 0) {
      blk.kind = blk.zoneArchetype === 'slum_tenement' ? 'plaza' : 'park';
      blk.courtyard = undefined;
      blk.hasCourtyardGarden = false;
      blk.buildings = [];
    } else if (storedTotal < MAX_STORED_TOTAL) {
      blk.buildings = [list[0]];
      storedTotal += 1;
    } else {
      blk.buildings = [];
    }
    urbanCount += list.length;
  }

  let suburbCount = 0;
  for (let si = 0; si < suburbZones.length; si += 1) {
    const sz = suburbZones[si];
    if (sz.kind !== 'residential' || buildings.length >= HARD_MAX) {
      sz.buildings = [];
      continue;
    }
    blockRng.reseedFromPrefix(seedH1, seedH2, seedH3, seedH4, sz.id, '::fine-suburb-buildings-v15');
    let list = packSuburbCottagesFast(sz, mpu, blockRng, ctx, probeScratch);
    if (buildings.length + list.length > HARD_MAX) list = list.slice(0, HARD_MAX - buildings.length);
    for (let k = 0; k < list.length; k += 1) buildings.push(list[k]);
    sz.buildings = list.length > 0 ? [list[0]] : [];
    suburbCount += list.length;
  }

  return {
    result: {
      buildings,
      urbanCount,
      suburbCount,
      synthesisMs: Math.round((nowHighResMs() - t0) * 100) / 100,
    },
    ctx,
  };
}

function synthesizeFineUrbanBuildingsImpl(
  layout: StreetLayoutScene,
  seed: string | undefined,
): { result: FineUrbanBuildingSynthesisResult; byBlock: Map<string, StreetBuildingFootprint[]> } {
  const t0 = nowHighResMs();
  const blocks = layout.blocks ?? [];
  const suburbZones = layout.suburbZones ?? [];
  if (layout.districtFrame || layout.style === 'rural_village' || (blocks.length === 0 && suburbZones.length === 0)) {
    const stored: StreetBuildingFootprint[] = [];
    for (const blk of [...blocks, ...suburbZones]) {
      for (const b of blk.buildings) if (b.polygon.length >= 3) stored.push(b);
    }
    return {
      result: { buildings: stored, urbanCount: stored.length, suburbCount: 0, synthesisMs: 0 },
      byBlock: new Map(),
    };
  }

  const mpu =
    typeof layout.metersPerUnit === 'number' && layout.metersPerUnit > 0
      ? layout.metersPerUnit
      : getSettlementMetersPerUnit(layout.settlementKind, 'settlement', layout.cityScale);
  const isRuralOrUnderworld = layout.tierMeta?.role === 'underworld' || (layout.tierMeta?.zIndex ?? 0) < 0;
  const isMega = layout.cityScale === 'megacity' || layout.prosperity === 'metropolis';
  const isGrand = layout.cityScale === 'grand_city' || layout.prosperity === 'bustling';
  const tierAreaScale =
    layout.tierMeta && layout.tierMeta.zIndex > 0 && typeof layout.tierMeta.radiusRatio === 'number'
      ? clamp(layout.tierMeta.radiusRatio * layout.tierMeta.radiusRatio, 0.2, 1.0)
      : 1.0;
  const budget = Math.round((isRuralOrUnderworld ? 420 : isMega ? 23600 : isGrand ? 15800 : 6200) * tierAreaScale);
  const HARD_MAX = Math.round((isRuralOrUnderworld ? 600 : isMega ? 25000 : isGrand ? 21000 : 8000) * tierAreaScale);

  const isImperial = layout.morphology === 'imperial_grid';
  const layoutMorph: SynthMorphology = (layout.morphology as SynthMorphology | undefined) ?? 'organic_medieval';
  const layoutMorphSub: SynthMorphologySubtype = (layout as SynthLayoutLike).morphologySubtype ?? 'default';
  const wallsList = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  const outerWall = wallsList[0];
  const outerPts = outerWall ? stripClosingDuplicate(outerWall.outerRing) : EMPTY_POLY;
  const fallbackCenter = (blks: readonly StreetBlockZone[]): Vec2 => {
    let sx = 0;
    let sy = 0;
    let cnt = 0;
    for (let i = 0; i < blks.length; i += 1) {
      const p = blks[i].polygon;
      if (p.length === 0) continue;
      sx += p[0][0];
      sy += p[0][1];
      cnt += 1;
    }
    return cnt > 0 ? [sx / cnt, sy / cnt] : [DEFAULT_COORDINATE_WIDTH * 0.5, DEFAULT_COORDINATE_HEIGHT * 0.5];
  };
  const coreCenter: Vec2 = layout.coreCenter ?? (outerPts.length >= 3 ? polygonCentroid(outerPts) : fallbackCenter(blocks));
  let maxRadius = 180;
  for (let i = 0; i < outerPts.length; i += 1) {
    const d = dist(outerPts[i], coreCenter);
    if (d > maxRadius) maxRadius = d;
  }
  if (outerPts.length < 3) maxRadius = 480;

  const ctx = buildBuildingCtx(layout, mpu, true);
  const seedStr = seed ?? layout.fineBuildingSeed ?? `${layout.settlementKind}:${blocks.length}`;
  const [seedH1, seedH2, seedH3, seedH4] = FastXoshiroPrng.hashPrefix(`${seedStr}|`);
  const blockRng = new FastXoshiroPrng();
  const buildings: StreetBuildingFootprint[] = [];
  const byBlock = new Map<string, StreetBuildingFootprint[]>();
  // An explicit empty plot is also an edit. Never repopulate a protected block.
  const retain = (block: StreetBlockZone) => {
    if (!block.planId && !block.manual && !block.locked && !block.buildings.some(b => b.manual || b.locked)) return false;
    byBlock.set(block.id, block.buildings);
    for (const footprint of block.buildings) buildings.push(footprint);
    return true;
  };
  const URBAN_MAX = Math.max(120, HARD_MAX - 80);
  let urbanCount = 0;

  // Single-pass fused cap + radial-order build (eliminates duplicate centroid/area scans & cap Map!)
  let sumRaw = 0;
  const invMaxR = 1 / Math.max(1, maxRadius);
  const invMpuSq = 1 / (mpu * mpu);
  const ccx = coreCenter[0];
  const ccy = coreCenter[1];
  const fillableBlocks: Array<{ blk: StreetBlockZone; dn: number; raw: number; zone: CityUrbanZoneArchetype }> = [];
  for (let bi = 0; bi < blocks.length; bi += 1) {
    const b = blocks[bi];
    if (retain(b)) { urbanCount += b.buildings.length; continue; }
    if (!isFillableKind(b.kind) || (b as SynthBlockLike).intentionalMacroVoid === true) continue;
    const open = stripClosingDuplicate(b.polygon);
    const areaU2 = Math.abs(signedArea(open));
    const c = polygonCentroid(open);
    const dxC = c[0] - ccx;
    const dyC = c[1] - ccy;
    const dn = clamp(Math.sqrt(dxC * dxC + dyC * dyC) * invMaxR, 0, 1);
    const zone: CityUrbanZoneArchetype = b.zoneArchetype ?? 'residential_middle';
    const prof = ZONE_PROFILES[zone];
    const avgFootprintM2 =
      ((prof.spec.wMin + prof.spec.wMax) * 0.5) * ((prof.spec.dMin + prof.spec.dMax) * 0.5);
    const effAU2 = Math.max(1.2, avgFootprintM2 * invMpuSq);
    const targetFill =
      zone === 'residential_middle' && dn >= 0.52
        ? 0.68
        : zone === 'noble_wealthy'
          ? 0.38
          : zone === 'workshop_harbor'
            ? 0.58
            : prof.targetCoverage;
    const priority =
      zone === 'slum_tenement'
        ? 1.75
        : zone === 'residential_middle'
          ? 1.28
          : dn < 0.50
            ? 1.20
            : 0.96;
    const raw = ((areaU2 * targetFill) / effAU2) * priority;
    sumRaw += raw;
    fillableBlocks.push({ blk: b, dn, raw, zone });
  }
  const capScale = sumRaw > 0 ? Math.min(2.25, Math.max(1.15, budget / sumRaw)) : 1;
  const capLo = isImperial ? 6 : 3;
  fillableBlocks.sort((a, b) => a.dn - b.dn);

  for (let fi = 0; fi < fillableBlocks.length; fi += 1) {
    if (buildings.length >= URBAN_MAX) break;
    const { blk, dn, raw, zone } = fillableBlocks[fi];
    const capHi =
      zone === 'slum_tenement'
        ? 145
        : zone === 'noble_wealthy'
          ? isImperial
            ? 10
            : 4
          : zone === 'workshop_harbor'
            ? 42
            : zone === 'royal_civic'
              ? 48
              : zone === 'commercial_bustling'
                ? 58
                : dn < 0.52
                  ? 72
                  : 58;
    const cap = clamp(Math.round(raw * capScale), capLo, capHi);
    const role: CityLandmarkRingHint = dn < 0.30 || blk.kind === 'core' ? 'inner' : dn < 0.65 || blk.kind === 'commercial' ? 'middle' : 'outer';
    blockRng.reseedFromPrefix(seedH1, seedH2, seedH3, seedH4, blk.id, '::fine-urban-buildings-v15');
    let list = packBlockBuildings(blk, role, false, mpu, blockRng, ctx, cap, 'fb', dn, isImperial, Infinity, layoutMorph, layoutMorphSub);
    if (buildings.length + list.length > URBAN_MAX) list = list.slice(0, URBAN_MAX - buildings.length);
    for (let k = 0; k < list.length; k += 1) buildings.push(list[k]);
    byBlock.set(blk.id, list);
    urbanCount += list.length;
  }

  let suburbCount = 0;
  for (let si = 0; si < suburbZones.length; si += 1) {
    const sz = suburbZones[si];
    if (retain(sz)) { suburbCount += sz.buildings.length; continue; }
    if (sz.kind !== 'residential' || buildings.length >= HARD_MAX) continue;
    blockRng.reseedFromPrefix(seedH1, seedH2, seedH3, seedH4, sz.id, '::fine-suburb-buildings-v15');
    let list = packBlockBuildings(sz, 'outer', true, mpu, blockRng, ctx, 3, 'fs', 1.0, false);
    if (buildings.length + list.length > HARD_MAX) list = list.slice(0, HARD_MAX - buildings.length);
    for (let k = 0; k < list.length; k += 1) buildings.push(list[k]);
    byBlock.set(sz.id, list);
    suburbCount += list.length;
  }

  return {
    result: {
      buildings,
      urbanCount,
      suburbCount,
      synthesisMs: Math.round((nowHighResMs() - t0) * 100) / 100,
    },
    byBlock,
  };
}

export function synthesizeFineUrbanBuildings(
  layout: StreetLayoutScene,
  seed?: string,
): FineUrbanBuildingSynthesisResult {
  const cacheKey = `${layout.morphology ?? ''}|${(layout as SynthLayoutLike).morphologySubtype ?? ''}|${seed ?? layout.fineBuildingSeed ?? '__default__'}`;
  let bySeed = fineUrbanBuildingCache.get(layout);
  if (bySeed) {
    const hit = bySeed.get(cacheKey);
    if (hit) return hit;
  }
  const { result, byBlock } = synthesizeFineUrbanBuildingsImpl(layout, seed);
  fineBuildingsByBlock.set(result, byBlock);
  if (!bySeed) {
    bySeed = new Map();
    fineUrbanBuildingCache.set(layout, bySeed);
  }
  bySeed.set(cacheKey, result);
  return result;
}

/** Resolve before cutting the district. Repacking a smaller rectangle would
 * otherwise change the random stream and move every roof in the child. */
export function patternBuildingsByBlock(layout:StreetLayoutScene){
  if (!layout.urbanPattern || !layout.fineBuildingSeed) return;
  return fineBuildingsByBlock.get(synthesizeFineUrbanBuildings(layout, layout.fineBuildingSeed));
}
