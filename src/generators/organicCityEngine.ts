/**
 * World Map Studio — Phase 12 Organic City Engine (`src/generators/organicCityEngine.ts`)
 *
 * Clean-sheet, pure TypeScript urban cartography generator.
 * - ZERO React, ZERO DOM, ZERO browser globals.
 * - ZERO Voronoi / Delaunator city block generation!
 * - Strictly 100% generic open-source procedural cartography (no private worldbook data).
 *
 * Strict 6-Step One-Way Clipping Pipeline:
 *   Step 1 — Water, Islands & Continuous Stone Quay (anchored piers, zero floating planks)
 *   Step 2 — Organic Curved Walls + 10m–18m Absolute No-Build Patrol Buffer
 *            (riverbank stops + twin watergate towers; harbor dry-inland arc only)
 *   Step 3 — Gate-to-Core Curved L1 Arterials + Perpendicular Bridges + External Gate Roads
 *   Step 4 — Recursive Skewed Rectangular / Trapezoidal Street-Alley Subdivision (NO Voronoi!)
 *   Step 5 — Landmarks Claim Whole Dry Parcels FIRST + Monumental Bridges + Named Streets
 *   Step 6 — Tight 78%–92% Abutting Pitched-Roof Fill (NO forced green vacuoles!) +
 *            Rich Outer Watercolor Patchwork Farmland & Hedgerow Transition
 */

import {
  createDefaultBuildingZLayers,
  createDefaultWorldZLayers,
  type BoundaryAnchor,
  type EraPresetId,
  type MapScaleKind,
  type VerticalPortal,
  type VerticalPortalKind,
  type ZLayer,
} from '../schema/atlas';
import type {
  CityBlueprintSpec,
  CityLandmarkCategory,
  CityLandmarkRingHint,
  CityLandmarkSize,
  CityLandmarkSpec,
  CityMorphology,
  CityNamedStreetSpec,
  CityProsperityTier,
  CityScaleTier,
  CityStackMode,
  CityTierSpec,
  CityUrbanZoneArchetype,
  CityWallRingCount,
  CityWaterFeatureMode,
  FineUrbanBuildingSynthesisResult,
  RenderedCityLandmark,
  StreetBlockKind,
  StreetBlockZone,
  StreetBridgeSpec,
  StreetBuildingFootprint,
  StreetDistrictLabel,
  StreetLayoutScene,
  StreetMarketStall,
  StreetMicroContourLevel,
  StreetSegment,
  StreetTreeDot,
  StreetVerticalLinkKind,
  StreetWallGate,
  StreetWallRing,
  StreetWaterFeature,
} from '../schema/engine-contract';
import {
  CURRENT_SCHEMA_VERSION,
  DEFAULT_COORDINATE_HEIGHT,
  DEFAULT_COORDINATE_WIDTH,
  DOCUMENT_FORMAT,
  createDefaultCoordinateSystem,
  createDefaultGeneratorParams,
  createDefaultLayerVisibility,
  createEmptyOverrides,
  type AnnotationEntity,
  type GeneratorParams,
  type MapDocumentV1,
  type RouteEntity,
  type SettlementEntity,
  type SettlementKind,
  type Vec2,
} from '../schema/types';
import {
  CITY_BLUEPRINT_EXTENSION_KEY,
  STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY,
  STREET_LAYOUT_EXTENSION_KEY,
} from '../engine/generator';
import {
  chaikinSmoothOpen,
  clamp,
  computeBBox,
  dist,
  ensurePositiveWinding,
  polygonArea,
  polygonCentroid,
} from '../engine/geometry';
import { createSimplex2D, fbm2D } from '../engine/noise';
import type { Prng } from '../engine/prng';
import type { MapGeneratorContext, MapGeneratorPlugin } from '../engine/registry';
import { deepClone } from '../engine/utils';
import {
  CITY_LANDMARK_CATEGORY_META,
  computeDefaultTierRadiusRatio,
  inferUrbanZoneArchetype,
  normalizeCityBlueprintSpec,
} from './cityBlueprintParser';

/* -------------------------------------------------------------------------- */
/* 0. Public API Constants & Scale Helpers                                    */
/* -------------------------------------------------------------------------- */

export const SETTLEMENT_STREET_GENERATOR_ID = 'settlement-street' as const;

export function resolveStreetStyle(
  settlementKind: SettlementKind,
): StreetLayoutScene['style'] {
  if (
    settlementKind === 'capital' ||
    settlementKind === 'city' ||
    settlementKind === 'fortress'
  ) {
    return 'walled_city';
  }
  if (settlementKind === 'port') {
    return 'port_city';
  }
  return 'rural_village';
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

function mToU(meters: number, mpu: number): number {
  return meters / Math.max(0.01, mpu);
}

function mToUClamped(meters: number, mpu: number, minU: number, maxU: number): number {
  return clamp(mToU(meters, mpu), minU, maxU);
}

function r2(n: number): number {
  return Math.round(n * 100) / 100;
}

function roundPt(p: Vec2): Vec2 {
  return [r2(p[0]), r2(p[1])];
}

function roundRing(ring: readonly Vec2[]): Vec2[] {
  return ring.map(roundPt);
}

/** Fast shallow ring stripper — avoids per-vertex `[p[0], p[1]]` tuple cloning in tight loops. */
function stripClosingDuplicate(ring: readonly Vec2[]): Vec2[] {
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

function closeRing(ring: readonly Vec2[]): Vec2[] {
  const open = stripClosingDuplicate(ring);
  if (open.length < 3) return open;
  open.push([open[0][0], open[0][1]]);
  return open;
}

/* -------------------------------------------------------------------------- */
/* 1. Fast Pure Geometry & Spatial Hash Primitives                            */
/* -------------------------------------------------------------------------- */

interface PolyCache {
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

function makeFlatPolyCache(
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

function buildPolyCache(ring: readonly Vec2[]): PolyCache {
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

function bboxOutsidePolyBands(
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

function pointInOpenPolyXY(px: number, py: number, open: readonly Vec2[]): boolean {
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

function pointInPolyCache(px: number, py: number, poly: PolyCache): boolean {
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

function polyCacheWithinDist(px: number, py: number, poly: PolyCache, limit: number): boolean {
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

function polyCacheSegCloserThan(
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

function pointToSegDistSq(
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

function minDistToOpenRing(px: number, py: number, open: readonly Vec2[]): number {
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

function polyCacheMinDist(px: number, py: number, poly: PolyCache, maxSearch: number): number {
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

function openRingWithinDist(px: number, py: number, open: readonly Vec2[], limit: number): boolean {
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

function polylineWithinDist(px: number, py: number, line: readonly Vec2[], limit: number): boolean {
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

function minDistToPolylineXY(px: number, py: number, line: readonly Vec2[]): number {
  let bestSq = Infinity;
  for (let i = 1; i < line.length; i += 1) {
    const a = line[i - 1];
    const b = line[i];
    const dSq = pointToSegDistSq(px, py, a[0], a[1], b[0], b[1]);
    if (dSq < bestSq) bestSq = dSq;
  }
  return Math.sqrt(bestSq);
}

function segCrossesSeg(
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
function clipPolyByHalfPlane(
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

function scaleRingAround(open: readonly Vec2[], cx: number, cy: number, sx: number, sy: number): Vec2[] {
  return open.map(([x, y]) => [cx + (x - cx) * sx, cy + (y - cy) * sy]);
}

function offsetRadialRing(open: readonly Vec2[], cx: number, cy: number, delta: number): Vec2[] {
  return open.map(([x, y]) => {
    const dx = x - cx;
    const dy = y - cy;
    const len = Math.max(1e-6, Math.hypot(dx, dy));
    const r = Math.max(8, len + delta);
    return [cx + (dx / len) * r, cy + (dy / len) * r];
  });
}

function polylineLength(line: readonly Vec2[]): number {
  let len = 0;
  for (let i = 1; i < line.length; i += 1) len += dist(line[i - 1], line[i]);
  return len;
}

function samplePolylineAtT(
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

function offsetPolylineVariable(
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

function buildRibbonPolygon(line: readonly Vec2[], halfWidths: readonly number[]): Vec2[] {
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

function makeRectPoly(cx: number, cy: number, hw: number, hh: number, angle = 0): Vec2[] {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return [
    [cx + (-hw * c - -hh * s), cy + (-hw * s + -hh * c)],
    [cx + (hw * c - -hh * s), cy + (hw * s + -hh * c)],
    [cx + (hw * c - hh * s), cy + (hw * s + hh * c)],
    [cx + (-hw * c - hh * s), cy + (-hw * s + hh * c)],
  ];
}

function polyHitsWater(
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

function pointInAnyWaterZero(px: number, py: number, waters: readonly PolyCache[]): boolean {
  for (let w = 0; w < waters.length; w += 1) {
    const wp = waters[w];
    if (bboxOutsidePolyBands(px, py, px, py, 0, wp)) continue;
    if (pointInPolyCache(px, py, wp)) return true;
  }
  return false;
}

function pointInAnyWaterMargin(px: number, py: number, waters: readonly PolyCache[], margin: number): boolean {
  for (let w = 0; w < waters.length; w += 1) {
    const wp = waters[w];
    if (bboxOutsidePolyBands(px, py, px, py, margin, wp)) continue;
    if (pointInPolyCache(px, py, wp) || polyCacheWithinDist(px, py, wp, margin)) return true;
  }
  return false;
}

function pointInAnyWater(px: number, py: number, waters: readonly PolyCache[], margin = 0): boolean {
  if (margin <= 0) return pointInAnyWaterZero(px, py, waters);
  return pointInAnyWaterMargin(px, py, waters, margin);
}

interface WallSegCache {
  polyline: Vec2[];
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  halfBuffer: number;
}

function buildWallSegCaches(walls: readonly StreetWallRing[], extraPatrolU: number): WallSegCache[] {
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

function pointNearWallBuffer(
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


class FlatSpatialGrid<T> {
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

interface BBox4 {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function bboxOfPts(pts: readonly Vec2[]): BBox4 {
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

function bboxOfSeg(a: Vec2, b: Vec2): BBox4 {
  return {
    minX: a[0] < b[0] ? a[0] : b[0],
    minY: a[1] < b[1] ? a[1] : b[1],
    maxX: a[0] > b[0] ? a[0] : b[0],
    maxY: a[1] > b[1] ? a[1] : b[1],
  };
}

function bboxGap4(a: BBox4, b: BBox4): number {
  const dx = a.minX > b.maxX ? a.minX - b.maxX : b.minX > a.maxX ? b.minX - a.maxX : 0;
  const dy = a.minY > b.maxY ? a.minY - b.maxY : b.minY > a.maxY ? b.minY - a.maxY : 0;
  if (dx === 0) return dy;
  if (dy === 0) return dx;
  return Math.sqrt(dx * dx + dy * dy);
}

function signedArea(open: readonly Vec2[]): number {
  let s = 0;
  const n = open.length;
  for (let i = 0; i < n; i += 1) {
    const a = open[i];
    const b = open[(i + 1) % n];
    s += a[0] * b[1] - b[0] * a[1];
  }
  return s * 0.5;
}

function segSegDistSqXY(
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
function polySegDistance(open: readonly Vec2[], ax: number, ay: number, bx: number, by: number): number {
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
function polySegDistWithin(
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
function polyPolyCloserThan(a: readonly Vec2[], b: readonly Vec2[], limit: number): boolean {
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
function obbCloserThan(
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
function polySegCloserThan(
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
function polyPolylineCloserThan(open: readonly Vec2[], line: readonly Vec2[], limit: number): boolean {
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

function pointToPolyDistance(px: number, py: number, open: readonly Vec2[]): number {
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
function insetConvexPolyFast(open: readonly Vec2[], d: number, orientIn?: number): Vec2[] | null {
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
function insetConvexPair(open: readonly Vec2[], d1: number, d2: number, orient: number): { F: Vec2[]; Fhull: Vec2[] } | null {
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
function insetPolygonByHalfPlanes(open: readonly Vec2[], d: number): Vec2[] {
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

function segIntersectParams(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): [number, number] | null {
  const rx = bx - ax;
  const ry = by - ay;
  const sx = dx - cx;
  const sy = dy - cy;
  const den = rx * sy - ry * sx;
  if (Math.abs(den) < 1e-12) return null;
  const qx = cx - ax;
  const qy = cy - ay;
  const t = (qx * sy - qy * sx) / den;
  const u = (qx * ry - qy * rx) / den;
  const eps = 1e-7;
  if (t <= eps || t >= 1 - eps || u <= eps || u >= 1 - eps) return null;
  return [t, u];
}

/** Line-through-polygon chord: [entry, exit] along tangent (tx, ty) through origin (ox, oy). */
function lineChordInPoly(
  open: readonly Vec2[],
  ox: number,
  oy: number,
  tx: number,
  ty: number,
): [Vec2, Vec2] | null {
  const nx = -ty;
  const ny = tx;
  let sMin = Infinity;
  let sMax = -Infinity;
  const n = open.length;
  for (let i = 0; i < n; i += 1) {
    const p = open[i];
    const q = open[(i + 1) % n];
    const dp = (p[0] - ox) * nx + (p[1] - oy) * ny;
    const dq = (q[0] - ox) * nx + (q[1] - oy) * ny;
    if ((dp > 0) === (dq > 0) || Math.abs(dp - dq) < 1e-12) continue;
    const t = dp / (dp - dq);
    const X0 = p[0] + (q[0] - p[0]) * t;
    const X1 = p[1] + (q[1] - p[1]) * t;
    const s = (X0 - ox) * tx + (X1 - oy) * ty;
    if (s < sMin) sMin = s;
    if (s > sMax) sMax = s;
  }
  if (!(sMax - sMin > 1)) return null;
  return [
    [ox + tx * sMin, oy + ty * sMin],
    [ox + tx * sMax, oy + ty * sMax],
  ];
}

/**
 * Splits a simple polygon along an open polyline (curved arterial / river / inner wall)
 * using the first consecutive pair of boundary crossings whose connecting path lies inside.
 */
interface SplitPolyHit {
  s: number;
  k: number;
  e: number;
  te: number;
  p: Vec2;
}

function buildSplitPolygonHalves(
  open: readonly Vec2[],
  line: readonly Vec2[],
  hits: SplitPolyHit[],
): [Vec2[], Vec2[]] | null {
  const n = open.length;
  hits.sort((x, y) => x.s - y.s);
  for (let h = 0; h + 1 < hits.length; h += 1) {
    const E = hits[h];
    const X = hits[h + 1];
    if (X.s - E.s < 1e-9) continue;
    const inner: Vec2[] = [E.p];
    for (let k = E.k + 1; k <= X.k; k += 1) inner.push(line[k]);
    inner.push(X.p);
    const m0 = inner[0];
    const m1 = inner[1];
    if (!pointInOpenPolyXY((m0[0] + m1[0]) * 0.5, (m0[1] + m1[1]) * 0.5, open)) continue;
    let A: Vec2[];
    let B: Vec2[];
    if (E.e === X.e) {
      const ring: Vec2[] = [];
      for (let j = 1; j <= n; j += 1) ring.push(open[(E.e + j) % n]);
      const pocket = inner.slice();
      const big = X.te > E.te ? [...inner, ...ring] : [...inner.slice().reverse(), ...ring];
      A = pocket;
      B = big;
    } else {
      A = inner.slice();
      for (let j = X.e + 1; ; j += 1) {
        const idx = j % n;
        A.push(open[idx]);
        if (idx === E.e) break;
      }
      B = inner.slice().reverse();
      for (let j = E.e + 1; ; j += 1) {
        const idx = j % n;
        B.push(open[idx]);
        if (idx === X.e) break;
      }
    }
    if (Math.abs(signedArea(A)) < 1 || Math.abs(signedArea(B)) < 1) return null;
    return [A, B];
  }
  return null;
}

function splitPolygonByPolyline(open: readonly Vec2[], line: readonly Vec2[]): [Vec2[], Vec2[]] | null {
  const n = open.length;
  const ln = line.length;
  if (n < 3 || ln < 2) return null;
  let pMinX = open[0][0];
  let pMaxX = pMinX;
  let pMinY = open[0][1];
  let pMaxY = pMinY;
  for (let i = 1; i < n; i += 1) {
    const px = open[i][0];
    const py = open[i][1];
    if (px < pMinX) pMinX = px;
    else if (px > pMaxX) pMaxX = px;
    if (py < pMinY) pMinY = py;
    else if (py > pMaxY) pMaxY = py;
  }
  const hits: SplitPolyHit[] = [];
  for (let k = 0; k + 1 < ln; k += 1) {
    const a = line[k];
    const b = line[k + 1];
    const ax = a[0];
    const ay = a[1];
    const bx = b[0];
    const by = b[1];
    const sMinX = ax < bx ? ax : bx;
    const sMaxX = ax > bx ? ax : bx;
    if (sMaxX < pMinX || sMinX > pMaxX) continue;
    const sMinY = ay < by ? ay : by;
    const sMaxY = ay > by ? ay : by;
    if (sMaxY < pMinY || sMinY > pMaxY) continue;
    const rdx = bx - ax;
    const rdy = by - ay;
    for (let e = 0; e < n; e += 1) {
      const c = open[e];
      const d = open[e + 1 < n ? e + 1 : 0];
      const cx = c[0];
      const dx = d[0];
      if ((cx > dx ? cx : dx) < sMinX || (cx < dx ? cx : dx) > sMaxX) continue;
      const cy = c[1];
      const dy = d[1];
      if ((cy > dy ? cy : dy) < sMinY || (cy < dy ? cy : dy) > sMaxY) continue;
      const sdx = dx - cx;
      const sdy = dy - cy;
      const den = rdx * sdy - rdy * sdx;
      if (den > -1e-12 && den < 1e-12) continue;
      const ox = cx - ax;
      const oy = cy - ay;
      const t = (ox * sdy - oy * sdx) / den;
      if (t <= 1e-7 || t >= 1 - 1e-7) continue;
      const u = (ox * rdy - oy * rdx) / den;
      if (u <= 1e-7 || u >= 1 - 1e-7) continue;
      hits.push({ s: k + t, k, e, te: u, p: [ax + rdx * t, ay + rdy * t] });
    }
  }
  if (hits.length < 2) return null;
  return buildSplitPolygonHalves(open, line, hits);
}

/** Rotates a closed polyline so it starts at a vertex outside `poly` (needed for loop splits). */
function rotateClosedLineOutside(closedOpen: readonly Vec2[], poly: readonly Vec2[]): Vec2[] | null {
  const n = closedOpen.length;
  for (let i = 0; i < n; i += 1) {
    const p = closedOpen[i];
    if (!pointInOpenPolyXY(p[0], p[1], poly)) {
      const out: Vec2[] = [];
      for (let j = 0; j <= n; j += 1) out.push(closedOpen[(i + j) % n]);
      return out;
    }
  }
  return null;
}

function applyWardSplitLine(polys: Vec2[][], line: readonly Vec2[], closed: boolean): Vec2[][] {
  if (line.length < 2) return polys;
  const lb = bboxOfPts(line);
  const out: Vec2[][] = [];
  const queue = polys.slice();
  let guard = 0;
  while (queue.length > 0 && guard < 600) {
    guard += 1;
    const p = queue.pop()!;
    const pb = bboxOfPts(p);
    if (lb.maxX < pb.minX || lb.minX > pb.maxX || lb.maxY < pb.minY || lb.minY > pb.maxY) {
      out.push(p);
      continue;
    }
    const L = closed ? rotateClosedLineOutside(line, p) : line;
    const res = L ? splitPolygonByPolyline(p, L) : null;
    if (res) {
      queue.push(res[0], res[1]);
    } else {
      out.push(p);
    }
  }
  out.push(...queue);
  return out;
}

function extendPolyline(line: readonly Vec2[], startExt: number, endExt: number): Vec2[] {
  if (line.length < 2) return line.slice();
  const a = line[0];
  const a1 = line[1];
  const z = line[line.length - 1];
  const z1 = line[line.length - 2];
  const la = Math.max(1e-6, dist(a, a1));
  const lz = Math.max(1e-6, dist(z, z1));
  return [
    [a[0] + ((a[0] - a1[0]) / la) * startExt, a[1] + ((a[1] - a1[1]) / la) * startExt],
    ...line,
    [z[0] + ((z[0] - z1[0]) / lz) * endExt, z[1] + ((z[1] - z1[1]) / lz) * endExt],
  ];
}

function decimatePolyline(line: readonly Vec2[], minStep: number): Vec2[] {
  if (line.length <= 2) return line.slice();
  const out: Vec2[] = [line[0]];
  let last = line[0];
  for (let i = 1; i < line.length - 1; i += 1) {
    if (dist(line[i], last) >= minStep) {
      out.push(line[i]);
      last = line[i];
    }
  }
  out.push(line[line.length - 1]);
  return out;
}

interface ObstacleSeg {
  ax: number;
  ay: number;
  bx: number;
  by: number;
  tx: number;
  ty: number;
  nx: number;
  ny: number;
  len: number;
  c: number;
  /** 0 = two-sided; +1 keep (p-a)·n >= c only; -1 keep (p-a)·n <= -c only. */
  side: 0 | 1 | -1;
  /** Road width when this obstacle is a road (phantom continuation chords), else 0. */
  roadWidth: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function pushObstacleSeg(
  out: ObstacleSeg[],
  a: Vec2,
  b: Vec2,
  c: number,
  side: 0 | 1 | -1,
  roadWidth: number,
): void {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) return;
  const tx = dx / len;
  const ty = dy / len;
  out.push({
    ax: a[0],
    ay: a[1],
    bx: b[0],
    by: b[1],
    tx,
    ty,
    nx: -ty,
    ny: tx,
    len,
    c,
    side,
    roadWidth,
    minX: Math.min(a[0], b[0]) - c,
    minY: Math.min(a[1], b[1]) - c,
    maxX: Math.max(a[0], b[0]) + c,
    maxY: Math.max(a[1], b[1]) + c,
  });
}

/** Pushes polyline obstacles; `keepToward` makes each segment one-sided toward that point (+1) or away (-1). */
function pushObstaclePolyline(
  out: ObstacleSeg[],
  line: readonly Vec2[],
  clearance: number | ((i: number) => number),
  roadWidth = 0,
  keepToward?: { p: Vec2; sign: 1 | -1 },
): void {
  for (let i = 1; i < line.length; i += 1) {
    const a = line[i - 1];
    const b = line[i];
    const c = typeof clearance === 'number' ? clearance : Math.max(clearance(i - 1), clearance(i));
    let side: 0 | 1 | -1 = 0;
    if (keepToward) {
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const len = Math.max(1e-6, Math.hypot(dx, dy));
      const nx = -dy / len;
      const ny = dx / len;
      const s = (keepToward.p[0] - a[0]) * nx + (keepToward.p[1] - a[1]) * ny;
      side = (s >= 0 ? 1 : -1) * keepToward.sign as 1 | -1;
    }
    pushObstacleSeg(out, a, b, c, side, roadWidth);
  }
}

interface BspChord {
  a: Vec2;
  b: Vec2;
  width: number;
  kind: 'street' | 'alley' | 'passage';
  phantom: boolean;
}

interface BspCityEval {
  zonePlan: CityZonePlan | null;
  zoneState: ZoneResolveState | null;
  isImperial: boolean;
  isMega: boolean;
  isInlandThreeRingMega: boolean;
  isCanalMega: boolean;
  isHarborMega: boolean;
  isMultiTierGround: boolean;
  farmland: boolean;
  farmlandTarget: number;
  mpu: number;
  invMpu: number;
  coreX: number;
  coreY: number;
  invMaxRadius: number;
  // Precomputed street/alley/passage widths (eliminates r2(mToUClamped(...)) per split!)
  wNobleSt: number;
  wNobleAl: number;
  wSlumSt: number;
  wSlumAl: number;
  wSlumPs: number;
  wCommSt: number;
  wWorkSt: number;
  wResSt: number;
  wCommAl: number;
  wRoyalAl: number;
  wResAl: number;
  wCommPs: number;
  wRoyalPs: number;
  wResPs: number;
  // Mutable scalar outputs (zero per-node object allocations!)
  lastX: number;
  lastY: number;
  lastZone: CityUrbanZoneArchetype;
  dimShort: number;
  dimLong: number;
  stWidth: number;
  stKind: 'street' | 'alley' | 'passage';
  stGapMargin: number;
  skewVal: number;
}

function createBspCityEval(
  zonePlan: CityZonePlan | null,
  isImperial: boolean,
  isMega: boolean,
  isInlandThreeRingMega: boolean,
  isMultiTierGround: boolean,
  farmland: boolean,
  mpu: number,
  coreX: number,
  coreY: number,
  invMaxRadius: number,
  farmlandTarget = 0,
  isCanalMega = false,
  isHarborMega = false,
): BspCityEval {
  return {
    zonePlan,
    zoneState: zonePlan?.state ?? null,
    isImperial,
    isMega,
    isInlandThreeRingMega,
    isCanalMega,
    isHarborMega,
    isMultiTierGround,
    farmland,
    farmlandTarget,
    mpu,
    invMpu: 1 / mpu,
    coreX,
    coreY,
    invMaxRadius,
    wNobleSt: r2(mToUClamped(13.0, mpu, 2.3, 4.4)),
    wNobleAl: r2(mToUClamped(6.8, mpu, 1.25, 2.35)),
    wSlumSt: r2(mToUClamped(10.0, mpu, 1.85, 3.4)),
    wSlumAl: r2(mToUClamped(5.5, mpu, 1.05, 1.9)),
    wSlumPs: r2(mToUClamped(3.1, mpu, 0.58, 1.12)),
    wCommSt: r2(mToUClamped(13.0, mpu, 2.1, 4.4)),
    wWorkSt: r2(mToUClamped(12.2, mpu, 2.1, 4.4)),
    wResSt: r2(mToUClamped(11.4, mpu, 2.1, 4.4)),
    wCommAl: r2(mToUClamped(6.0, mpu, 1.08, 2.2)),
    wRoyalAl: r2(mToUClamped(6.2, mpu, 1.08, 2.2)),
    wResAl: r2(mToUClamped(5.5, mpu, 1.04, 2.1)),
    wCommPs: r2(mToUClamped(3.8, mpu, 0.64, 1.32)),
    wRoyalPs: r2(mToUClamped(3.9, mpu, 0.64, 1.32)),
    wResPs: r2(mToUClamped(3.4, mpu, 0.64, 1.32)),
    lastX: NaN,
    lastY: NaN,
    lastZone: 'residential_middle',
    dimShort: 0.5,
    dimLong: 0.5,
    stWidth: 0.5,
    stKind: 'street',
    stGapMargin: 0.9,
    skewVal: 0.12,
  };
}

function bspEvalZoneAt(ev: BspCityEval, x: number, y: number): CityUrbanZoneArchetype {
  const zs = ev.zoneState;
  if (!zs) {
    if (!ev.zonePlan) {
      ev.lastZone = 'residential_middle';
      return 'residential_middle';
    }
    if (x === ev.lastX && y === ev.lastY) return ev.lastZone;
    ev.lastX = x;
    ev.lastY = y;
    const z = ev.zonePlan.resolveZoneAt(x, y).archetype;
    ev.lastZone = z;
    return z;
  }
  if (x === ev.lastX && y === ev.lastY) return ev.lastZone;
  ev.lastX = x;
  ev.lastY = y;
  const z = resolveZoneAtState(zs, x, y).archetype;
  ev.lastZone = z;
  return z;
}

function bspEvalDimsAt(ev: BspCityEval, x: number, y: number): void {
  const dxC = x - ev.coreX;
  const dyC = y - ev.coreY;
  const dnRaw = Math.sqrt(dxC * dxC + dyC * dyC) * ev.invMaxRadius;
  const dn = dnRaw < 0 ? 0 : dnRaw > 1 ? 1 : dnRaw;
  const zone = bspEvalZoneAt(ev, x, y);
  let shortM: number;
  let longM: number;
  if (ev.isImperial) {
    const adx = dxC < 0 ? -dxC : dxC;
    const ady = dyC < 0 ? -dyC : dyC;
    const dfRaw = ((adx < ady ? adx : ady) - 125) / 145;
    const diagFactor = dfRaw < 0 ? 0 : dfRaw > 1 ? 1 : dfRaw;
    if (zone === 'slum_tenement') {
      shortM = (58 + 4 * dn) * (1 + 0.34 * diagFactor);
      longM = (104 + 8 * dn) * (1 + 0.56 * diagFactor);
    } else {
      if (zone === 'noble_wealthy') {
        shortM = 116 + 8 * dn;
        longM = 162 + 8 * dn;
      } else if (zone === 'royal_civic') {
        shortM = 106 + 6 * dn;
        longM = 152 + 8 * dn;
      } else if (zone === 'commercial_bustling') {
        shortM = 74 + 6 * dn;
        longM = 136 + 8 * dn;
      } else if (zone === 'workshop_harbor') {
        shortM = 76 + 6 * dn;
        longM = 138 + 8 * dn;
      } else {
        shortM = 72 + 6 * dn;
        longM = 134 + 8 * dn;
      }
      shortM *= 1 + 0.62 * diagFactor;
      longM *= 1 + 0.56 * diagFactor;
    }
  } else if (ev.isMega) {
    const cornerEaseMega = dnRaw > 0.68 ? 1 + 0.24 * (dnRaw - 0.68) : 1;
    if (zone === 'slum_tenement') {
      shortM = (68 + 4 * dn) * (dnRaw > 0.72 ? 1 + 0.14 * (dnRaw - 0.72) : 1);
      longM = (142 + 10 * dn) * cornerEaseMega;
    } else {
      if (zone === 'noble_wealthy') {
        shortM = 124 + 10 * dn;
        longM = 164 + 10 * dn;
      } else if (zone === 'commercial_bustling') {
        shortM = 80 + 6 * dn;
        longM = 130 + 8 * dn;
      } else if (zone === 'royal_civic') {
        shortM = 104 + 8 * dn;
        longM = 152 + 10 * dn;
      } else if (zone === 'workshop_harbor') {
        shortM = 82 + 6 * dn;
        longM = 132 + 8 * dn;
      } else {
        shortM = 78 + 6 * dn;
        longM = 126 + 8 * dn;
      }
      shortM *= cornerEaseMega;
      longM *= cornerEaseMega;
      if (ev.isInlandThreeRingMega) {
        shortM *= 0.985;
        longM *= 0.92;
      } else if (ev.isCanalMega) {
        shortM *= 0.96;
        longM *= 0.945;
      } else if (ev.isHarborMega) {
        shortM *= 0.905;
        longM *= 0.89;
      } else {
        shortM *= 0.96;
        longM *= 0.92;
      }
    }
  } else if (ev.mpu >= 2.5) {
    if (zone === 'slum_tenement') {
      shortM = 42 + 4 * dn;
      longM = 66 + 6 * dn;
    } else if (zone === 'noble_wealthy') {
      shortM = 88 + 8 * dn;
      longM = 120 + 10 * dn;
    } else if (zone === 'commercial_bustling') {
      shortM = 66 + 6 * dn;
      longM = 104 + 8 * dn;
    } else if (zone === 'royal_civic') {
      shortM = 70 + 6 * dn;
      longM = 106 + 8 * dn;
    } else if (zone === 'workshop_harbor') {
      shortM = 72 + 6 * dn;
      longM = 110 + 8 * dn;
    } else {
      shortM = 62 + 6 * dn;
      longM = 98 + 8 * dn;
    }
  } else {
    shortM = 60 + 8 * dn;
    longM = 100 + 10 * dn;
    if (zone === 'noble_wealthy') {
      shortM *= 1.18;
      longM *= 1.15;
    } else if (zone === 'slum_tenement') {
      shortM *= 0.80;
      longM *= 0.80;
    }
  }
  if (!ev.farmland) {
    shortM *= 2.45;
    longM *= 2.45;
  } else if (ev.isMultiTierGround) {
    shortM *= 1.04;
    longM *= 1.04;
  }
  ev.dimShort = shortM * ev.invMpu;
  ev.dimLong = longM * ev.invMpu;
}

function bspEvalStreetAndSkew(ev: BspCityEval, depth: number, x: number, y: number, longExtU: number): void {
  const zone = bspEvalZoneAt(ev, x, y);
  // Tight organic skew keeps blocks naturally varied while preventing sibling chords across narrow lanes from creating 4°–35° acute junctions!
  ev.skewVal =
    zone === 'slum_tenement'
      ? 0.030
      : zone === 'noble_wealthy'
        ? 0.014
        : zone === 'royal_civic'
          ? 0.014
          : zone === 'commercial_bustling'
            ? 0.018
            : zone === 'workshop_harbor'
              ? 0.018
              : 0.018;
  const longM = longExtU * ev.mpu;
  if (zone === 'noble_wealthy') {
    if (depth <= 1 || longM >= 152) {
      ev.stWidth = ev.wNobleSt;
      ev.stKind = 'street';
      ev.stGapMargin = 0.9;
    } else {
      ev.stWidth = ev.wNobleAl;
      ev.stKind = 'alley';
      ev.stGapMargin = 0.9;
    }
    return;
  }
  if (zone === 'slum_tenement') {
    if (depth === 0 && longM >= 195) {
      ev.stWidth = ev.wSlumSt;
      ev.stKind = 'street';
      ev.stGapMargin = 0.9;
    } else if (depth <= 1 && longM >= 132) {
      ev.stWidth = ev.wSlumAl;
      ev.stKind = 'alley';
      ev.stGapMargin = 0.9;
    } else {
      ev.stWidth = ev.wSlumPs;
      ev.stKind = 'passage';
      ev.stGapMargin = 0.35;
    }
    return;
  }
  if ((depth === 0 && longM >= 135) || (depth <= 1 && longM >= 188)) {
    ev.stWidth =
      zone === 'commercial_bustling' || zone === 'royal_civic'
        ? ev.wCommSt
        : zone === 'workshop_harbor'
          ? ev.wWorkSt
          : ev.wResSt;
    ev.stKind = 'street';
    ev.stGapMargin = 0.9;
    return;
  }
  // Primary neighborhood superblock cuts (>= 236m, or >= 232m on imperial grid) emit calibrated L3 alleys;
  // final micro-block capillary splits emit L4 pedestrian passages so passage/(alley+passage) sits cleanly in ~70-76% (< 80%) while preserving >= 1.75x road length & 15k+ buildings!
  if (longM >= (ev.isImperial ? 232 : 236)) {
    ev.stWidth =
      zone === 'commercial_bustling' || zone === 'workshop_harbor'
        ? ev.wCommAl
        : zone === 'royal_civic'
          ? ev.wRoyalAl
          : ev.wResAl;
    ev.stKind = 'alley';
    ev.stGapMargin = 0.9;
    return;
  }
  ev.stWidth =
    zone === 'commercial_bustling' || zone === 'workshop_harbor'
      ? ev.wCommPs
      : zone === 'royal_civic'
        ? ev.wRoyalPs
        : ev.wResPs;
  ev.stKind = 'passage';
  ev.stGapMargin = 0.35;
}

interface BspParams {
  orthogonal: boolean;
  cityEval: BspCityEval;
  minLeafArea: number;
  minLeafWidth: number;
  gridOrigin: Vec2;
  pitch: number;
  preferTangentialSplit?: boolean;
  maxNodes: number;
}

function polyFrameExtentsCS(open: readonly Vec2[], cs: number, sn: number): { uExt: number; vExt: number } {
  let uMin = Infinity;
  let uMax = -Infinity;
  let vMin = Infinity;
  let vMax = -Infinity;
  for (let i = 0; i < open.length; i += 1) {
    const px = open[i][0];
    const py = open[i][1];
    const u = px * cs + py * sn;
    const v = -px * sn + py * cs;
    if (u < uMin) uMin = u;
    if (u > uMax) uMax = u;
    if (v < vMin) vMin = v;
    if (v > vMax) vMax = v;
  }
  return { uExt: uMax - uMin, vExt: vMax - vMin };
}

function longestEdgeDir(open: readonly Vec2[]): [number, number] {
  let bestSq = 0;
  let bdx = 1;
  let bdy = 0;
  const n = open.length;
  let ax = open[n - 1][0];
  let ay = open[n - 1][1];
  for (let i = 0; i < n; i += 1) {
    const b = open[i];
    const dx = b[0] - ax;
    const dy = b[1] - ay;
    const l2 = dx * dx + dy * dy;
    if (l2 > bestSq) {
      bestSq = l2;
      bdx = dx;
      bdy = dy;
    }
    ax = b[0];
    ay = b[1];
  }
  if (bestSq <= 0) return [1, 0];
  const inv = 1 / Math.sqrt(bestSq);
  return [bdx * inv, bdy * inv];
}

function longestEdgeAngle(open: readonly Vec2[]): number {
  const [cs, sn] = longestEdgeDir(open);
  return Math.atan2(sn, cs);
}

interface SnapChordState {
  len: number;
  cap: number;
  ax: Float64Array;
  ay: Float64Array;
  dx: Float64Array;
  dy: Float64Array;
  minX: Float64Array;
  maxX: Float64Array;
  minY: Float64Array;
  maxY: Float64Array;
  emittedGrid: FlatSpatialGrid<number>;
  snapVisit: Int32Array;
  snapStamp: number;
}

function createSnapChordState(width: number, height: number): SnapChordState {
  const cap = 4096;
  return {
    len: 0,
    cap,
    ax: new Float64Array(cap),
    ay: new Float64Array(cap),
    dx: new Float64Array(cap),
    dy: new Float64Array(cap),
    minX: new Float64Array(cap),
    maxX: new Float64Array(cap),
    minY: new Float64Array(cap),
    maxY: new Float64Array(cap),
    emittedGrid: new FlatSpatialGrid<number>(width + 64, height + 64, 18),
    snapVisit: new Int32Array(cap),
    snapStamp: 0,
  };
}

function growSnapChordState(s: SnapChordState, need: number): void {
  let nCap = s.cap;
  while (nCap < need) nCap *= 2;
  const growF = (old: Float64Array): Float64Array => {
    const next = new Float64Array(nCap);
    next.set(old);
    return next;
  };
  s.ax = growF(s.ax);
  s.ay = growF(s.ay);
  s.dx = growF(s.dx);
  s.dy = growF(s.dy);
  s.minX = growF(s.minX);
  s.maxX = growF(s.maxX);
  s.minY = growF(s.minY);
  s.maxY = growF(s.maxY);
  s.snapVisit = new Int32Array(nCap);
  s.cap = nCap;
}

function registerEmittedChordPolyline(s: SnapChordState, pts: readonly Vec2[], w: number): void {
  const segN = pts.length - 1;
  if (segN <= 0) return;
  if (s.len + segN > s.cap) growSnapChordState(s, s.len + segN);
  const hw2 = w * 0.5 + 2;
  const axArr = s.ax;
  const ayArr = s.ay;
  const dxArr = s.dx;
  const dyArr = s.dy;
  const minXArr = s.minX;
  const maxXArr = s.maxX;
  const minYArr = s.minY;
  const maxYArr = s.maxY;
  const grid = s.emittedGrid;
  for (let k = 1; k < pts.length; k += 1) {
    const a = pts[k - 1];
    const b = pts[k];
    const ax = a[0];
    const ay = a[1];
    const bx = b[0];
    const by = b[1];
    const bMinX = ax < bx ? ax : bx;
    const bMaxX = ax > bx ? ax : bx;
    const bMinY = ay < by ? ay : by;
    const bMaxY = ay > by ? ay : by;
    const idx = s.len;
    s.len = idx + 1;
    axArr[idx] = ax;
    ayArr[idx] = ay;
    dxArr[idx] = bx - ax;
    dyArr[idx] = by - ay;
    minXArr[idx] = bMinX;
    maxXArr[idx] = bMaxX;
    minYArr[idx] = bMinY;
    maxYArr[idx] = bMaxY;
    grid.insert(bMinX - hw2, bMinY - hw2, bMaxX + hw2, bMaxY + hw2, idx);
  }
}

function snapBspChordEndpoint(s: SnapChordState, pt: Vec2, dirX: number, dirY: number, maxReach: number): Vec2 {
  const p0x = pt[0];
  const p0y = pt[1];
  const rdx = dirX * maxReach;
  const rdy = dirY * maxReach;
  const endX = p0x + rdx;
  const endY = p0y + rdy;
  const rMinX = (p0x < endX ? p0x : endX) - 0.25;
  const rMaxX = (p0x > endX ? p0x : endX) + 0.25;
  const rMinY = (p0y < endY ? p0y : endY) - 0.25;
  const rMaxY = (p0y > endY ? p0y : endY) + 0.25;
  let bestT = Infinity;
  const grid = s.emittedGrid;
  const eInv = grid.invCell;
  const eCols = grid.cols;
  const eMaxC = eCols - 1;
  const eMaxR = grid.rows - 1;
  const eCells = grid.cells;
  const fx0 = rMinX * eInv;
  const fx1 = rMaxX * eInv;
  const fy0 = rMinY * eInv;
  const fy1 = rMaxY * eInv;
  const gc0 = fx0 <= 0 ? 0 : fx0 >= eMaxC ? eMaxC : fx0 | 0;
  const gc1 = fx1 <= 0 ? 0 : fx1 >= eMaxC ? eMaxC : fx1 | 0;
  const gr0 = fy0 <= 0 ? 0 : fy0 >= eMaxR ? eMaxR : fy0 | 0;
  const gr1 = fy1 <= 0 ? 0 : fy1 >= eMaxR ? eMaxR : fy1 | 0;
  const multiCell = ((gc0 ^ gc1) | (gr0 ^ gr1)) !== 0;
  const snapVisit = s.snapVisit;
  const axArr = s.ax;
  const ayArr = s.ay;
  const dxArr = s.dx;
  const dyArr = s.dy;
  const minXArr = s.minX;
  const maxXArr = s.maxX;
  const minYArr = s.minY;
  const maxYArr = s.maxY;
  let cur = 0;
  if (multiCell) {
    s.snapStamp += 1;
    cur = s.snapStamp;
  }
  for (let gr = gr0; gr <= gr1; gr += 1) {
    const rowOff = gr * eCols;
    for (let gc = gc0; gc <= gc1; gc += 1) {
      const bucket = eCells[rowOff + gc];
      if (!bucket) continue;
      for (let bi2 = 0; bi2 < bucket.length; bi2 += 1) {
        const idx = bucket[bi2];
        if (multiCell) {
          if (snapVisit[idx] === cur) continue;
          snapVisit[idx] = cur;
        }
        if (rMaxX < minXArr[idx] || rMinX > maxXArr[idx] || rMaxY < minYArr[idx] || rMinY > maxYArr[idx]) continue;
        const sdx = dxArr[idx];
        const sdy = dyArr[idx];
        const den = rdx * sdy - rdy * sdx;
        if (den > -1e-10 && den < 1e-10) continue;
        const ox = axArr[idx] - p0x;
        const oy = ayArr[idx] - p0y;
        const t = (ox * sdy - oy * sdx) / den;
        if (t < -0.02 || t > 1.0 || t >= bestT) continue;
        const u = (ox * rdy - oy * rdx) / den;
        if (u < -1e-4 || u > 1 + 1e-4) continue;
        bestT = t;
      }
    }
  }
  if (bestT < Infinity) return [p0x + dirX * (bestT * maxReach), p0y + dirY * (bestT * maxReach)];
  return [p0x + dirX * 0.45, p0y + dirY * 0.45];
}

function fastPolyCentroid(ring: readonly Vec2[]): Vec2 {
  const n = ring.length;
  if (n < 3) return polygonCentroid(ring);
  let area2 = 0;
  let cx = 0;
  let cy = 0;
  let ax = ring[n - 1][0];
  let ay = ring[n - 1][1];
  for (let i = 0; i < n; i += 1) {
    const b = ring[i];
    const bx = b[0];
    const by = b[1];
    const cr = ax * by - bx * ay;
    area2 += cr;
    cx += (ax + bx) * cr;
    cy += (ay + by) * cr;
    ax = bx;
    ay = by;
  }
  if (area2 > -1e-8 && area2 < 1e-8) return polygonCentroid(ring);
  const inv = 1 / (3 * area2);
  return [cx * inv, cy * inv];
}

interface BspStackNode {
  poly: Vec2[];
  depth: number;
  obsFree: boolean;
  frameCs?: number;
  frameSn?: number;
}

interface BspRunState {
  obstacles: readonly ObstacleSeg[];
  oNdot: Float64Array;
  oTdot: Float64Array;
  grid: FlatSpatialGrid<number>;
  visit: Int32Array;
  stamp: number;
  params: BspParams;
  rng: Prng;
  stack: BspStackNode[];
  chords: BspChord[];
  bestIdx: number;
  bestD: number;
}

function bspFindBestObstacle(
  s: BspRunState,
  poly: readonly Vec2[],
  bbMinX: number,
  bbMinY: number,
  bbMaxX: number,
  bbMaxY: number,
): void {
  const grid = s.grid;
  const gInv = grid.invCell;
  const gCols = grid.cols;
  const gMaxC = gCols - 1;
  const gMaxR = grid.rows - 1;
  const gCells = grid.cells;
  const obstacles = s.obstacles;
  const oNdot = s.oNdot;
  const oTdot = s.oTdot;
  const visit = s.visit;
  let best = -1;
  let bestScore = -1e9;
  let bestD = 0;
  const fx0 = bbMinX * gInv;
  const fx1 = bbMaxX * gInv;
  const fy0 = bbMinY * gInv;
  const fy1 = bbMaxY * gInv;
  const gc0 = fx0 <= 0 ? 0 : fx0 >= gMaxC ? gMaxC : fx0 | 0;
  const gc1 = fx1 <= 0 ? 0 : fx1 >= gMaxC ? gMaxC : fx1 | 0;
  const gr0 = fy0 <= 0 ? 0 : fy0 >= gMaxR ? gMaxR : fy0 | 0;
  const gr1 = fy1 <= 0 ? 0 : fy1 >= gMaxR ? gMaxR : fy1 | 0;
  const multiCell = ((gc0 ^ gc1) | (gr0 ^ gr1)) !== 0;
  let stamp = 0;
  if (multiCell) {
    s.stamp += 1;
    stamp = s.stamp;
  }
  for (let gr = gr0; gr <= gr1; gr += 1) {
    const rowOff = gr * gCols;
    for (let gc = gc0; gc <= gc1; gc += 1) {
      const bucket = gCells[rowOff + gc];
      if (!bucket) continue;
      for (let bi2 = 0; bi2 < bucket.length; bi2 += 1) {
        const idx = bucket[bi2];
        if (multiCell) {
          if (visit[idx] === stamp) continue;
          visit[idx] = stamp;
        }
        const o = obstacles[idx];
        if (bestScore >= 1e6 && 1e6 + o.len <= bestScore) continue;
        if (o.maxX < bbMinX || o.minX > bbMaxX || o.maxY < bbMinY || o.minY > bbMaxY) continue;
        const lim0 = o.c - 0.02;
        const need = o.c - bestScore;
        let effLim = lim0;
        if (bestScore >= 1e6) {
          effLim = 1e-6;
        } else if (need < effLim) {
          effLim = need > 1e-6 ? need : 1e-6;
        }
        const originDot = oNdot[idx];
        const bxLo = o.nx >= 0 ? bbMinX : bbMaxX;
        const bxHi = o.nx >= 0 ? bbMaxX : bbMinX;
        const byLo = o.ny >= 0 ? bbMinY : bbMaxY;
        const byHi = o.ny >= 0 ? bbMaxY : bbMinY;
        if (bxLo * o.nx + byLo * o.ny - originDot >= effLim || bxHi * o.nx + byHi * o.ny - originDot <= -effLim) {
          continue;
        }
        const tDot = oTdot[idx];
        const txLo = o.tx >= 0 ? bbMinX : bbMaxX;
        const txHi = o.tx >= 0 ? bbMaxX : bbMinX;
        const tyLo = o.ty >= 0 ? bbMinY : bbMaxY;
        const tyHi = o.ty >= 0 ? bbMaxY : bbMinY;
        if (txLo * o.tx + tyLo * o.ty - tDot >= o.len + effLim || txHi * o.tx + tyHi * o.ty - tDot <= -effLim) {
          continue;
        }
        const d = polySegDistWithin(poly, o.ax, o.ay, o.bx, o.by, effLim, bbMinX, bbMinY, bbMaxX, bbMaxY);
        if (d >= lim0 || (bestScore >= 1e6 && d > 1e-9)) continue;
        const score = d <= 1e-9 ? 1e6 + o.len : o.c - d;
        if (score > bestScore) {
          bestScore = score;
          best = idx;
          bestD = d;
        }
      }
    }
  }
  s.bestIdx = best;
  s.bestD = bestD;
}

let bspProjBuf = new Float64Array(64);

function bspNormalSplit(
  s: BspRunState,
  poly: Vec2[],
  depth: number,
  splitShortAxis: boolean,
  cenX: number,
  cenY: number,
  csInit: number,
  snInit: number,
  uExtInit: number,
  vExtInit: number,
  dimShort: number,
  dimLong: number,
  hasDims: boolean,
  childObsFree = false,
  hasInheritedFrame = false,
): boolean {
  const params = s.params;
  const rng = s.rng;
  const cityEval = params.cityEval;
  let cs = csInit;
  let sn = snInit;
  let uExt = uExtInit;
  let vExt = vExtInit;
  let splitV = splitShortAxis ? vExt <= uExt : vExt > uExt;
  if (!splitShortAxis && params.preferTangentialSplit && hasDims) {
    const rdx = cenX - params.gridOrigin[0];
    const rdy = cenY - params.gridOrigin[1];
    const rLen = Math.sqrt(rdx * rdx + rdy * rdy);
    if (rLen > 18) {
      const rux = rdx / rLen;
      const ruy = rdy / rLen;
      let radAlignU = Math.abs(cs * rux + sn * ruy);
      let radAlignV = Math.abs(-sn * rux + cs * ruy);
      const maxExt = uExt > vExt ? uExt : vExt;
      // Align ward grain ONCE when first entering free subdivision (not yet inherited); deeper children strictly inherit (cs, sn)!
      if (!params.orthogonal && !hasInheritedFrame && Math.abs(radAlignU - radAlignV) < 0.30 && maxExt > dimShort * 1.15) {
        cs = rux;
        sn = ruy;
        let uMin = Infinity;
        let uMax = -Infinity;
        let vMin = Infinity;
        let vMax = -Infinity;
        for (let i = 0; i < poly.length; i += 1) {
          const px = poly[i][0];
          const py = poly[i][1];
          const u = px * cs + py * sn;
          const v = -px * sn + py * cs;
          if (u < uMin) uMin = u;
          if (u > uMax) uMax = u;
          if (v < vMin) vMin = v;
          if (v > vMax) vMax = v;
        }
        uExt = uMax - uMin;
        vExt = vMax - vMin;
        radAlignU = 1;
        radAlignV = 0;
      }
      const tangIsV = radAlignV < radAlignU;
      const tangExt = tangIsV ? vExt : uExt;
      const radExt = tangIsV ? uExt : vExt;
      if (radExt > dimLong * 1.08 && tangExt < radExt * 0.85) {
        splitV = !tangIsV;
      } else if (tangExt >= dimShort * 0.94) {
        splitV = tangIsV;
      }
    }
  }
  let n0x = cs;
  let n0y = sn;
  if (splitV) {
    n0x = -sn;
    n0y = cs;
  }
  const longExt = uExt > vExt ? uExt : vExt;
  let localSkew: number;
  let hasStreet: boolean;
  let stWidth = 0;
  let stKind: 'street' | 'alley' | 'passage' = 'street';
  let stGapMargin = 0;
  if (cityEval.farmlandTarget > 0) {
    localSkew = 0.28;
    hasStreet = false;
  } else {
    bspEvalStreetAndSkew(cityEval, depth, cenX, cenY, longExt);
    localSkew = cityEval.skewVal;
    hasStreet = true;
    stWidth = cityEval.stWidth;
    stKind = cityEval.stKind;
    stGapMargin = cityEval.stGapMargin;
  }
  const sk = params.orthogonal ? 0 : rng.range(-localSkew, localSkew);
  const cSk = sk === 0 ? 1 : Math.cos(sk);
  const sSk = sk === 0 ? 0 : Math.sin(sk);
  const nx = n0x * cSk - n0y * sSk;
  const ny = n0x * sSk + n0y * cSk;
  const pn = poly.length;
  if (pn > bspProjBuf.length) bspProjBuf = new Float64Array(pn * 2);
  let sMin = Infinity;
  let sMax = -Infinity;
  for (let i = 0; i < pn; i += 1) {
    const p = poly[i];
    const proj = p[0] * nx + p[1] * ny;
    bspProjBuf[i] = proj;
    if (proj < sMin) sMin = proj;
    if (proj > sMax) sMax = proj;
  }
  const range = sMax - sMin;
  if (range < 4) return false;
  let s0: number;
  if (params.orthogonal && params.pitch > 0) {
    const o = params.gridOrigin[0] * nx + params.gridOrigin[1] * ny;
    const mid = (sMin + sMax) * 0.5;
    const step = range >= params.pitch * 1.55 ? params.pitch : 0;
    if (step > 0) {
      s0 = o + Math.round((mid - o) / step) * step;
      if (s0 < sMin + range * 0.3 || s0 > sMax - range * 0.3) s0 = mid;
    } else {
      s0 = mid;
    }
  } else {
    s0 = sMin + range * rng.range(0.38, 0.62);
  }
  const gh = hasStreet ? stWidth * 0.5 + stGapMargin : 0;
  const sHi = s0 + gh;
  const sLo = s0 - gh;
  const left: Vec2[] = [];
  const right: Vec2[] = [];
  const tx = -ny;
  const ty = nx;
  let cMin = Infinity;
  let cMax = -Infinity;
  let ax0 = 0;
  let ay0 = 0;
  let bx0 = 0;
  let by0 = 0;
  let cur = poly[pn - 1];
  const pCur = bspProjBuf[pn - 1];
  let dCurL = pCur - sHi;
  let curInL = dCurL >= 0;
  let dCurR = sLo - pCur;
  let curInR = dCurR >= 0;
  let dpPrev = pCur - s0;
  for (let i = 0; i < pn; i += 1) {
    const nxt = poly[i];
    const pNxt = bspProjBuf[i];
    const dNxtL = pNxt - sHi;
    const nxtInL = dNxtL >= 0;
    if (curInL) {
      if (nxtInL) {
        left.push(nxt);
      } else {
        const denom = dCurL - dNxtL;
        if (denom > 1e-10 || denom < -1e-10) {
          const t = dCurL / denom;
          left.push([cur[0] + (nxt[0] - cur[0]) * t, cur[1] + (nxt[1] - cur[1]) * t]);
        }
      }
    } else if (nxtInL) {
      const denom = dCurL - dNxtL;
      if (denom > 1e-10 || denom < -1e-10) {
        const t = dCurL / denom;
        left.push([cur[0] + (nxt[0] - cur[0]) * t, cur[1] + (nxt[1] - cur[1]) * t]);
      }
      left.push(nxt);
    }
    const dNxtR = sLo - pNxt;
    const nxtInR = dNxtR >= 0;
    if (curInR) {
      if (nxtInR) {
        right.push(nxt);
      } else {
        const denom = dCurR - dNxtR;
        if (denom > 1e-10 || denom < -1e-10) {
          const t = dCurR / denom;
          right.push([cur[0] + (nxt[0] - cur[0]) * t, cur[1] + (nxt[1] - cur[1]) * t]);
        }
      }
    } else if (nxtInR) {
      const denom = dCurR - dNxtR;
      if (denom > 1e-10 || denom < -1e-10) {
        const t = dCurR / denom;
        right.push([cur[0] + (nxt[0] - cur[0]) * t, cur[1] + (nxt[1] - cur[1]) * t]);
      }
      right.push(nxt);
    }
    if (hasStreet) {
      const dq = pNxt - s0;
      const diff = dpPrev - dq;
      if ((dpPrev > 0) !== (dq > 0) && (diff > 1e-12 || diff < -1e-12)) {
        const t = dpPrev / diff;
        const ix = cur[0] + (nxt[0] - cur[0]) * t;
        const iy = cur[1] + (nxt[1] - cur[1]) * t;
        const sc = ix * tx + iy * ty;
        if (sc < cMin) {
          cMin = sc;
          ax0 = ix;
          ay0 = iy;
        }
        if (sc > cMax) {
          cMax = sc;
          bx0 = ix;
          by0 = iy;
        }
      }
      dpPrev = dq;
    }
    cur = nxt;
    dCurL = dNxtL;
    curInL = nxtInL;
    dCurR = dNxtR;
    curInR = nxtInR;
  }
  const minA = params.minLeafArea;
  let area2L = 0;
  const lnL = left.length;
  if (lnL >= 3) {
    let lx0 = left[lnL - 1][0];
    let ly0 = left[lnL - 1][1];
    for (let i = 0; i < lnL; i += 1) {
      const lp = left[i];
      area2L += lx0 * lp[1] - lp[0] * ly0;
      lx0 = lp[0];
      ly0 = lp[1];
    }
  }
  const okL = lnL >= 3 && (area2L < 0 ? -area2L : area2L) >= minA * 2;
  let area2R = 0;
  const lnR = right.length;
  if (lnR >= 3) {
    let rx0 = right[lnR - 1][0];
    let ry0 = right[lnR - 1][1];
    for (let i = 0; i < lnR; i += 1) {
      const rp = right[i];
      area2R += rx0 * rp[1] - rp[0] * ry0;
      rx0 = rp[0];
      ry0 = rp[1];
    }
  }
  const okR = lnR >= 3 && (area2R < 0 ? -area2R : area2R) >= minA * 2;
  if (!okL && !okR) return false;
  // Inherit coherent local ward grain (cs, sn) across urban child blocks so every interior T-junction meets cleanly at ~90° (eliminating < 35° sliver wedges!)
  const keepFrame = hasStreet && !params.orthogonal;
  if (okL) s.stack.push(keepFrame ? { poly: left, depth: depth + 1, obsFree: childObsFree, frameCs: cs, frameSn: sn } : { poly: left, depth: depth + 1, obsFree: childObsFree });
  if (okR) s.stack.push(keepFrame ? { poly: right, depth: depth + 1, obsFree: childObsFree, frameCs: cs, frameSn: sn } : { poly: right, depth: depth + 1, obsFree: childObsFree });
  if (hasStreet && okL && okR && cMax - cMin >= 1.5) {
    s.chords.push({
      a: [ax0, ay0],
      b: [bx0, by0],
      width: stWidth,
      kind: stKind,
      phantom: false,
    });
  }
  return true;
}

function bspSplitByObstacle(
  state: BspRunState,
  poly: Vec2[],
  depth: number,
  best: number,
  bestD: number,
  diam: number,
  minA: number,
  frameCs?: number,
  frameSn?: number,
): void {
  const o = state.obstacles[best];
  const stack = state.stack;
  const c = o.c + 0.04;
  const pushChild = (piece: Vec2[]): void => {
    if (frameCs !== undefined && frameSn !== undefined) {
      stack.push({ poly: piece, depth, obsFree: false, frameCs, frameSn });
    } else {
      stack.push({ poly: piece, depth, obsFree: false });
    }
  };
  if (o.side === 1 || o.side === -1) {
    const sgn = o.side;
    const piece = clipPolyByHalfPlane(poly, o.ax + o.nx * c * sgn, o.ay + o.ny * c * sgn, o.nx * sgn, o.ny * sgn);
    if (piece.length >= 3 && Math.abs(signedArea(piece)) >= minA) {
      pushChild(piece);
    }
    return;
  }
  let minS = Infinity;
  let maxS = -Infinity;
  for (let i = 0; i < poly.length; i += 1) {
    const proj = (poly[i][0] - o.ax) * o.nx + (poly[i][1] - o.ay) * o.ny;
    if (proj < minS) minS = proj;
    if (proj > maxS) maxS = proj;
  }
  const straddle = minS < -0.02 && maxS > 0.02;
  if (straddle && bestD <= 1e-9) {
    const cenS = fastPolyCentroid(poly);
    const cityEval = state.params.cityEval;
    let Ts: number;
    let dimS = 0;
    let dimL = 0;
    let hasDims = false;
    if (cityEval.farmlandTarget > 0) {
      Ts = cityEval.farmlandTarget;
    } else {
      bspEvalDimsAt(cityEval, cenS[0], cenS[1]);
      dimS = cityEval.dimShort;
      dimL = cityEval.dimLong;
      hasDims = true;
      Ts = (dimS + dimL) * 0.5;
    }
    if (diam > Math.max(o.len * 2.6, Ts * 3.2)) {
      let cs = 1;
      let sn = 0;
      const hasInh = !state.params.orthogonal && frameCs !== undefined && frameSn !== undefined;
      if (hasInh) {
        cs = frameCs!;
        sn = frameSn!;
      } else if (!state.params.orthogonal) {
        const dir = longestEdgeDir(poly);
        cs = dir[0];
        sn = dir[1];
      }
      const ext = polyFrameExtentsCS(poly, cs, sn);
      if (bspNormalSplit(state, poly, depth, false, cenS[0], cenS[1], cs, sn, ext.uExt, ext.vExt, dimS, dimL, hasDims, false, hasInh)) {
        return;
      }
    }
    const A = clipPolyByHalfPlane(poly, o.ax + o.nx * c, o.ay + o.ny * c, o.nx, o.ny);
    const B = clipPolyByHalfPlane(poly, o.ax - o.nx * c, o.ay - o.ny * c, -o.nx, -o.ny);
    const okA = A.length >= 3 && Math.abs(signedArea(A)) >= minA;
    const okB = B.length >= 3 && Math.abs(signedArea(B)) >= minA;
    if (okA) pushChild(A);
    if (okB) pushChild(B);
    if (okA && okB && o.roadWidth > 0) {
      const ch = lineChordInPoly(poly, o.ax, o.ay, o.tx, o.ty);
      if (ch) {
        state.chords.push({
          a: ch[0],
          b: ch[1],
          width: Math.min(o.roadWidth, 4.6),
          kind: 'street',
          phantom: true,
        });
      }
    }
    return;
  }
  let bestPiece: Vec2[] | null = null;
  let bestArea = 0;
  for (let ci = 0; ci < 4; ci += 1) {
    const cand =
      ci === 0
        ? clipPolyByHalfPlane(poly, o.ax + o.nx * c, o.ay + o.ny * c, o.nx, o.ny)
        : ci === 1
          ? clipPolyByHalfPlane(poly, o.ax - o.nx * c, o.ay - o.ny * c, -o.nx, -o.ny)
          : ci === 2
            ? clipPolyByHalfPlane(poly, o.bx + o.tx * c, o.by + o.ty * c, o.tx, o.ty)
            : clipPolyByHalfPlane(poly, o.ax - o.tx * c, o.ay - o.ty * c, -o.tx, -o.ty);
    if (cand.length < 3) continue;
    const a = Math.abs(signedArea(cand));
    if (a > bestArea) {
      bestArea = a;
      bestPiece = cand;
    }
  }
  if (bestPiece && bestArea >= minA) pushChild(bestPiece);
}

function bspProcessFreeNode(
  state: BspRunState,
  poly: Vec2[],
  depth: number,
  orthogonal: boolean,
  minLeafWidth: number,
  leaves: Vec2[][],
  leafZones: CityUrbanZoneArchetype[] | null,
  inheritedCs?: number,
  inheritedSn?: number,
): void {
  // Fused single-pass centroid + area + longestEdgeDir (zero array/object allocations!)
  const hasInherited = !orthogonal && inheritedCs !== undefined && inheritedSn !== undefined;
  const pn = poly.length;
  let area2 = 0;
  let cxAcc = 0;
  let cyAcc = 0;
  let bestSq = 0;
  let bdx = 1;
  let bdy = 0;
  let ax = poly[pn - 1][0];
  let ay = poly[pn - 1][1];
  for (let i = 0; i < pn; i += 1) {
    const b = poly[i];
    const bx = b[0];
    const by = b[1];
    const cr = ax * by - bx * ay;
    area2 += cr;
    cxAcc += (ax + bx) * cr;
    cyAcc += (ay + by) * cr;
    if (!orthogonal && !hasInherited) {
      const dx = bx - ax;
      const dy = by - ay;
      const l2 = dx * dx + dy * dy;
      if (l2 > bestSq) {
        bestSq = l2;
        bdx = dx;
        bdy = dy;
      }
    }
    ax = bx;
    ay = by;
  }
  let cenX: number;
  let cenY: number;
  if (area2 > -1e-8 && area2 < 1e-8) {
    const fc = polygonCentroid(poly);
    cenX = fc[0];
    cenY = fc[1];
  } else {
    const inv3 = 1 / (3 * area2);
    cenX = cxAcc * inv3;
    cenY = cyAcc * inv3;
  }
  let cs0 = 1;
  let sn0 = 0;
  if (hasInherited) {
    cs0 = inheritedCs!;
    sn0 = inheritedSn!;
  } else if (!orthogonal && bestSq > 0) {
    const invL = 1 / Math.sqrt(bestSq);
    cs0 = bdx * invL;
    sn0 = bdy * invL;
  }
  let uMin = Infinity;
  let uMax = -Infinity;
  let vMin = Infinity;
  let vMax = -Infinity;
  for (let i = 0; i < pn; i += 1) {
    const px = poly[i][0];
    const py = poly[i][1];
    const u = px * cs0 + py * sn0;
    const v = -px * sn0 + py * cs0;
    if (u < uMin) uMin = u;
    if (u > uMax) uMax = u;
    if (v < vMin) vMin = v;
    if (v > vMax) vMax = v;
  }
  const uExt = uMax - uMin;
  const vExt = vMax - vMin;
  const shortExt = uExt < vExt ? uExt : vExt;
  const longExt = uExt > vExt ? uExt : vExt;
  const cityEval = state.params.cityEval;
  let isLeaf: boolean;
  let dimShort = 0;
  let dimLong = 0;
  let hasDims = false;
  if (cityEval.farmlandTarget > 0) {
    const T = cityEval.farmlandTarget;
    const area = area2 < 0 ? -area2 * 0.5 : area2 * 0.5;
    isLeaf = longExt <= T * 1.32 && area <= T * T * 1.2;
  } else {
    bspEvalDimsAt(cityEval, cenX, cenY);
    dimShort = cityEval.dimShort;
    dimLong = cityEval.dimLong;
    hasDims = true;
    isLeaf = longExt <= dimLong && shortExt <= dimShort;
  }
  if (isLeaf || !bspNormalSplit(state, poly, depth, false, cenX, cenY, cs0, sn0, uExt, vExt, dimShort, dimLong, hasDims, true, hasInherited)) {
    if (shortExt >= minLeafWidth) {
      leaves.push(poly);
      if (leafZones) leafZones.push(cityEval.lastZone);
    }
  }
}

function runObstacleBsp(
  roots: readonly Vec2[][],
  obstacles: readonly ObstacleSeg[],
  width: number,
  height: number,
  params: BspParams,
  rng: Prng,
): { leaves: Vec2[][]; chords: BspChord[]; leafZones: CityUrbanZoneArchetype[] | null } {
  const grid = new FlatSpatialGrid<number>(width + 64, height + 64, 24);
  const obsN = obstacles.length;
  const oNdot = new Float64Array(obsN);
  const oTdot = new Float64Array(obsN);
  for (let i = 0; i < obsN; i += 1) {
    const o = obstacles[i];
    oNdot[i] = o.ax * o.nx + o.ay * o.ny;
    oTdot[i] = o.ax * o.tx + o.ay * o.ty;
    grid.insert(o.minX, o.minY, o.maxX, o.maxY, i);
  }
  const leaves: Vec2[][] = [];
  const leafZones: CityUrbanZoneArchetype[] | null = params.cityEval.farmlandTarget > 0 ? null : [];
  const chords: BspChord[] = [];
  const minA = params.minLeafArea;
  const stack: BspStackNode[] = [];
  const assignWardFrame = !params.orthogonal && params.cityEval.farmlandTarget === 0;
  for (let ri = 0; ri < roots.length; ri += 1) {
    const rp = roots[ri];
    if (rp.length >= 3 && Math.abs(signedArea(rp)) >= minA) {
      if (assignWardFrame) {
        let fCs: number;
        let fSn: number;
        if (params.preferTangentialSplit && !params.cityEval.isHarborMega) {
          const wc = fastPolyCentroid(rp);
          const rdx = wc[0] - params.gridOrigin[0];
          const rdy = wc[1] - params.gridOrigin[1];
          const rLen = Math.hypot(rdx, rdy);
          if (rLen > 24) {
            fCs = rdx / rLen;
            fSn = rdy / rLen;
          } else {
            const d = longestEdgeDir(rp);
            fCs = d[0];
            fSn = d[1];
          }
        } else {
          const d = longestEdgeDir(rp);
          fCs = d[0];
          fSn = d[1];
        }
        stack.push({ poly: rp.slice(), depth: 0, obsFree: false, frameCs: fCs, frameSn: fSn });
      } else {
        stack.push({ poly: rp.slice(), depth: 0, obsFree: false });
      }
    }
  }
  const state: BspRunState = {
    obstacles,
    oNdot,
    oTdot,
    grid,
    visit: new Int32Array(Math.max(1, obsN)),
    stamp: 0,
    params,
    rng,
    stack,
    chords,
    bestIdx: -1,
    bestD: -0.5,
  };
  let nodes = 0;
  const maxNodes = params.maxNodes;
  const orthogonal = params.orthogonal;
  const minLeafWidth = params.minLeafWidth;

  while (stack.length > 0 && nodes < maxNodes) {
    nodes += 1;
    const node = stack.pop()!;
    const poly = node.poly;
    if (!node.obsFree) {
      let bbMinX = poly[0][0];
      let bbMaxX = bbMinX;
      let bbMinY = poly[0][1];
      let bbMaxY = bbMinY;
      for (let pi = 1; pi < poly.length; pi += 1) {
        const vx = poly[pi][0];
        const vy = poly[pi][1];
        if (vx < bbMinX) bbMinX = vx;
        else if (vx > bbMaxX) bbMaxX = vx;
        if (vy < bbMinY) bbMinY = vy;
        else if (vy > bbMaxY) bbMaxY = vy;
      }
      bspFindBestObstacle(state, poly, bbMinX, bbMinY, bbMaxX, bbMaxY);
      if (state.bestIdx >= 0) {
        const dxB = bbMaxX - bbMinX;
        const dyB = bbMaxY - bbMinY;
        bspSplitByObstacle(state, poly, node.depth, state.bestIdx, state.bestD, dxB > dyB ? dxB : dyB, minA, node.frameCs, node.frameSn);
        continue;
      }
    }
    bspProcessFreeNode(state, poly, node.depth, orthogonal, minLeafWidth, leaves, leafZones, node.frameCs, node.frameSn);
  }
  return { leaves, chords, leafZones };
}

/* -------------------------------------------------------------------------- */
/* 2. City Config Resolution                                                  */
/* -------------------------------------------------------------------------- */

interface ResolvedCityConfig {
  settlementKind: SettlementKind;
  morphology: CityMorphology;
  wallRings: CityWallRingCount;
  waterFeatureMode: CityWaterFeatureMode;
  includeMoat: boolean;
  cityScale: CityScaleTier;
  prosperity: CityProsperityTier;
  metersPerUnit: number;
  hasHarborLandmark: boolean;
  isRuralVillage: boolean;
  isFortress: boolean;
  isMultiTierGround?: boolean;
  citadelPlinthRatio?: number;
  eraPreset?: EraPresetId;
  seaAngleRad?: number;
  seaEdge?: 'north' | 'east' | 'south' | 'west';
  rxRatio: number;
  ryRatio: number;
  districts: readonly string[];
  districtZones: Readonly<Record<string, CityUrbanZoneArchetype>>;
  rawPrompt: string;
}

function classifySeaCardinalEdge(angleRad: number): 'north' | 'east' | 'south' | 'west' {
  const norm = Math.atan2(Math.sin(angleRad), Math.cos(angleRad));
  if (norm >= -Math.PI * 0.25 && norm < Math.PI * 0.25) return 'east';
  if (norm >= Math.PI * 0.25 && norm < Math.PI * 0.75) return 'south';
  if (norm >= -Math.PI * 0.75 && norm < -Math.PI * 0.25) return 'north';
  return 'west';
}

function resolveCoastalBearing(
  anchors: readonly BoundaryAnchor[],
  width: number,
  height: number,
): number | undefined {
  const coastAnchors = anchors.filter((a) => a.kind === 'coastline');
  const seaAnchors = coastAnchors.length > 0 ? coastAnchors : anchors.filter((a) => a.kind === 'sea_lane');
  if (seaAnchors.length === 0) return undefined;
  let sx = 0;
  let sy = 0;
  const cx = width * 0.5;
  const cy = height * 0.5;
  for (const a of seaAnchors) {
    if (typeof a.angleRad === 'number' && Number.isFinite(a.angleRad)) {
      sx += Math.cos(a.angleRad);
      sy += Math.sin(a.angleRad);
    } else if (Array.isArray(a.position) && a.position.length === 2) {
      const dx = a.position[0] - cx;
      const dy = a.position[1] - cy;
      const len = Math.hypot(dx, dy);
      if (len > 1e-4) {
        sx += dx / len;
        sy += dy / len;
      }
    } else {
      const eAng =
        a.edge === 'east' ? 0 : a.edge === 'south' ? Math.PI * 0.5 : a.edge === 'north' ? -Math.PI * 0.5 : Math.PI;
      sx += Math.cos(eAng);
      sy += Math.sin(eAng);
    }
  }
  if (Math.hypot(sx, sy) < 1e-4) return Math.PI * 0.5;
  return Math.atan2(sy, sx);
}

function minCardinalDiffDeg(angleRad: number): number {
  const cardinals = [0, Math.PI * 0.5, -Math.PI * 0.5, Math.PI];
  let best = 180;
  for (let i = 0; i < cardinals.length; i += 1) {
    let diff = Math.abs(angleRad - cardinals[i]) % (Math.PI * 2);
    if (diff > Math.PI) diff = Math.PI * 2 - diff;
    const deg = (diff * 180) / Math.PI;
    if (deg < best) best = deg;
  }
  return best;
}

function angularDiffDegLocal(a: number, b: number): number {
  let diff = Math.abs(a - b) % (Math.PI * 2);
  if (diff > Math.PI) diff = Math.PI * 2 - diff;
  return (diff * 180) / Math.PI;
}

function resolveCityConfig(
  settlementKind: SettlementKind,
  blueprint: CityBlueprintSpec | undefined,
  anchors: readonly BoundaryAnchor[],
  metersPerUnit: number,
  rng: Prng,
  width: number = DEFAULT_COORDINATE_WIDTH,
  height: number = DEFAULT_COORDINATE_HEIGHT,
  eraPreset?: EraPresetId,
): ResolvedCityConfig {
  const baseStyle = resolveStreetStyle(settlementKind);
  const rawPrompt = blueprint?.rawPrompt ?? '';
  const hasHarborLandmark =
    blueprint?.landmarks.some((l) => l.category === 'harbor') ?? false;
  const promptMentionsWater =
    /港|码头|河|运河|海湾|水城|江心|河心岛|harbor|dock|river|canal|bay/i.test(rawPrompt);

  const explicitUrbanOverride =
    blueprint !== undefined &&
    (blueprint.morphology !== undefined ||
      (blueprint.wallRings !== undefined && blueprint.wallRings > 0) ||
      blueprint.cityScale === 'megacity' ||
      blueprint.cityScale === 'grand_city' ||
      blueprint.stackMode !== 'single');

  const isRuralVillage = baseStyle === 'rural_village' && !explicitUrbanOverride;
  const isFortress = settlementKind === 'fortress';
  const seaAngleRad = resolveCoastalBearing(anchors, width, height);
  const seaEdge = seaAngleRad !== undefined ? classifySeaCardinalEdge(seaAngleRad) : undefined;

  let morphology: CityMorphology =
    blueprint?.morphology ??
    (settlementKind === 'port' ? 'crescent_harbor' : 'organic_medieval');

  let wallRings: CityWallRingCount;
  if (blueprint?.wallRings !== undefined) {
    wallRings = blueprint.wallRings;
  } else if (isRuralVillage) {
    wallRings = 0;
  } else if (settlementKind === 'port' || morphology === 'crescent_harbor') {
    wallRings = 0;
  } else if (settlementKind === 'capital') {
    wallRings = 2;
  } else {
    wallRings = 1;
  }

  const cityScale: CityScaleTier =
    blueprint?.cityScale ??
    (wallRings === 3
      ? 'megacity'
      : settlementKind === 'capital' || settlementKind === 'city' || settlementKind === 'port'
        ? 'grand_city'
        : 'town');

  const prosperity: CityProsperityTier =
    blueprint?.prosperity ??
    (cityScale === 'megacity'
      ? 'metropolis'
      : isRuralVillage || isFortress
        ? 'quiet'
        : 'bustling');

  let waterFeatureMode: CityWaterFeatureMode = blueprint?.waterFeatureMode ?? 'auto';
  let includeMoat = waterFeatureMode === 'moat_ring' || isFortress;

  if (morphology === 'crescent_harbor') {
    waterFeatureMode = 'coastal_harbor';
    includeMoat = false;
  } else if (morphology === 'canal_venice') {
    if (waterFeatureMode !== 'river_island') {
      waterFeatureMode = 'canal_network';
    }
    includeMoat = false;
  } else if (morphology === 'river_metropolis') {
    if (waterFeatureMode !== 'river_island') {
      waterFeatureMode = 'through_river';
    }
    includeMoat = false;
  } else if (waterFeatureMode === 'auto') {
    if (seaAngleRad !== undefined && !isRuralVillage) {
      // Coastal non-port settlements (capital/city/fortress) preserve genuine coastal harbor water along the parent sea edge;
      // coastal fortresses ALSO retain a sea-fed landward defensive moat!
      waterFeatureMode = 'coastal_harbor';
      includeMoat = isFortress;
    } else if (anchors.some((a) => a.kind === 'river')) {
      waterFeatureMode = 'through_river';
    } else if (hasHarborLandmark || promptMentionsWater) {
      if (/弯月|海湾|海港|港都|临海|harbor|bay/i.test(rawPrompt) || settlementKind === 'port') {
        waterFeatureMode = 'coastal_harbor';
        morphology = 'crescent_harbor';
      } else if (/运河|水城|威尼斯|canal/i.test(rawPrompt)) {
        waterFeatureMode = 'canal_network';
      } else if (/河心岛|江心洲|island/i.test(rawPrompt)) {
        waterFeatureMode = 'river_island';
      } else {
        waterFeatureMode = 'through_river';
      }
    } else if (isFortress) {
      waterFeatureMode = 'moat_ring';
      includeMoat = true;
    } else if (!isRuralVillage) {
      if (wallRings >= 2 && rng.chance(0.5)) {
        waterFeatureMode = 'through_river';
      } else if (wallRings >= 1 && rng.chance(0.45)) {
        waterFeatureMode = 'moat_ring';
        includeMoat = true;
      } else {
        waterFeatureMode = 'none';
      }
    } else {
      waterFeatureMode = 'none';
    }
  }

  // Hard Anti-Dry-Dock: harbor landmark must sit by water
  if (hasHarborLandmark && (waterFeatureMode === 'none' || waterFeatureMode === 'moat_ring')) {
    waterFeatureMode = 'through_river';
    includeMoat = false;
  }
  if ((waterFeatureMode === 'moat_ring' || isFortress) && wallRings > 0 && waterFeatureMode !== 'coastal_harbor') {
    includeMoat = true;
  }

  const isImp = morphology === 'imperial_grid';
  const rxRatio =
    isImp && cityScale === 'megacity'
      ? 0.272
      : cityScale === 'megacity'
        ? 0.288
        : cityScale === 'grand_city'
          ? 0.34
          : 0.29;
  const ryRatio =
    isImp && cityScale === 'megacity'
      ? 0.386
      : cityScale === 'megacity'
        ? 0.390
        : cityScale === 'grand_city'
          ? 0.35
          : 0.30;

  return {
    settlementKind,
    morphology,
    wallRings,
    waterFeatureMode,
    includeMoat,
    cityScale,
    prosperity,
    metersPerUnit,
    hasHarborLandmark,
    isRuralVillage,
    isFortress,
    eraPreset,
    seaAngleRad,
    seaEdge,
    rxRatio,
    ryRatio,
    districts: blueprint?.districts ?? [],
    districtZones: blueprint?.districtZones ?? {},
    rawPrompt,
  };
}

/* -------------------------------------------------------------------------- */
/* 3. Color Palettes (Muted Warm Copperplate Vintage Engraving by Zone)       */
/* -------------------------------------------------------------------------- */

const ROOF_PALETTES_BY_ZONE: Record<CityUrbanZoneArchetype, readonly string[]> = {
  slum_tenement: ['#8e7d6c', '#837465', '#978673', '#807264', '#8b7a69'],
  noble_wealthy: ['#a3a8a5', '#b2ab9d', '#98a1a5', '#b9b1a2', '#959ea2'],
  commercial_bustling: ['#b87d5e', '#c38867', '#ac7356', '#be8363', '#a66e53'],
  royal_civic: ['#c1a47b', '#b5926d', '#c7ad86', '#ae8d6a', '#ba9a74'],
  workshop_harbor: ['#917763', '#876e5c', '#9b816c', '#836c5b', '#937a65'],
  residential_middle: ['#b28a6c', '#a67f62', '#bc9475', '#9e785e', '#ab8365'],
};

const LANDMARK_COLOR_BY_CATEGORY: Record<
  CityLandmarkCategory,
  { accent: string; roof: string }
> = {
  palace: { accent: '#c4a478', roof: '#c4a379' },
  alchemy_guild: { accent: '#b3a396', roof: '#aba09a' },
  adventurer_guild: { accent: '#c4966e', roof: '#bc8d68' },
  inn: { accent: '#c29873', roof: '#b88e6b' },
  tavern: { accent: '#c39577', roof: '#bc8e70' },
  cathedral: { accent: '#c7b494', roof: '#c2b092' },
  academy: { accent: '#a8afa9', roof: '#a2aba7' },
  market: { accent: '#c48d6e', roof: '#bc8567' },
  smith: { accent: '#b8a390', roof: '#b19b88' },
  library: { accent: '#b0ada1', roof: '#a8a79c' },
  harbor: { accent: '#aab6b8', roof: '#a4b0b2' },
  black_market: { accent: '#b0a49a', roof: '#aaa097' },
  guardhouse: { accent: '#b0a698', roof: '#a79e90' },
  hospital: { accent: '#a9b3a3', roof: '#a2ac9d' },
  station: { accent: '#b2a89a', roof: '#a89f92' },
  custom: { accent: '#bfa584', roof: '#b89d7d' },
};

const MARKET_AWNING_COLORS = [
  '#c28668',
  '#b89a72',
  '#9ea998',
  '#b58d78',
  '#c5aa7e',
  '#99a5a8',
] as const;

const DEFAULT_DISTRICTS_BY_MORPH: Record<CityMorphology, readonly string[]> = {
  organic_medieval: [
    '中心宫廷区',
    '高庭白银苑邸区',
    '东关金麦商贸区',
    '河畔港务工坊区',
    '南隅暗渠贫民区',
    '北门居民坊',
    '西厢民居区',
  ],
  imperial_grid: [
    '中枢皇廷区',
    '北苑高庭贵族坊',
    '东市金麦商贸坊',
    '西市百工锻造坊',
    '南隅下城棚户坊',
    '朱雀居民坊',
    '北阙居民坊',
  ],
  river_metropolis: [
    '北岸宫廷学府区',
    '西苑白银贵族区',
    '石桥金麦商贸区',
    '河畔港务工坊区',
    '南岸暗渠贫民区',
    '东关民居坊',
    '北门居民坊',
  ],
  crescent_harbor: [
    '港务督署高台区',
    '东山白银苑邸区',
    '海贸商栈集市区',
    '白帆港务船坞区',
    '西隅雾礁棚户区',
    '北关居民坊',
  ],
  canal_venice: [
    '圣岛王庭区',
    '北岸白银水苑区',
    '拱桥商贸集市区',
    '西渠船坞工坊区',
    '南渠下城贫民区',
    '东岸民居坊',
  ],
};

const FORTRESS_DISTRICTS: readonly string[] = [
  '内堡指挥区',
  '演武校场区',
  '精锐兵营区',
  '军械锻造坊',
  '辎重粮草库',
  '外堡哨卫区',
];

function sanitizeDryDistrictNames(
  names: readonly string[],
  hasOpenWater: boolean,
  isUserSpecified: boolean,
): readonly string[] {
  if (hasOpenWater || isUserSpecified) return names;
  return names.map((nm) =>
    nm
      .replace(/河畔港务/g, '百工锻造')
      .replace(/白帆港务/g, '车马商驿')
      .replace(/河畔|港务|临海|码头/g, '百工'),
  );
}

/* -------------------------------------------------------------------------- */
/* 4. Step 1 — Water, Islands & Continuous Stone Quay                         */
/* -------------------------------------------------------------------------- */

interface WaterBuildResult {
  waterFeatures: StreetWaterFeature[];
  waterCaches: PolyCache[];
  quayStreets: StreetSegment[];
  harborCoastline?: Vec2[];
  harborSeaDir?: Vec2;
  harborSeaEdge?: 'north' | 'east' | 'south' | 'west';
  harborSeaAngleRad?: number;
  harborIsOblique?: boolean;
  riverCenterlines: Vec2[][];
  islandPolys: PolyCache[];
  harborPoly?: PolyCache;
  bridgeSpecs: Array<{
    waterId: string;
    spec: StreetBridgeSpec;
    a: Vec2;
    b: Vec2;
    isGrandCanal?: boolean;
  }>;
}

function buildAnchoredHarborPiers(
  coast: readonly Vec2[],
  width: number,
  rng: Prng,
  seaAnchor: BoundaryAnchor | undefined,
  clampMinCoord?: number,
  clampMaxCoord?: number,
  seaDir: Vec2 = [0, 1],
  seaEdge: 'north' | 'east' | 'south' | 'west' = 'south',
  isOblique = false,
  height: number = DEFAULT_COORDINATE_HEIGHT,
): Vec2[][] {
  if (coast.length < 6) return [];
  const isVerticalCoast = !isOblique && (seaEdge === 'east' || seaEdge === 'west');
  const tangX = -seaDir[1];
  const tangY = seaDir[0];
  const coordOf = (p: Vec2): number =>
    isOblique ? p[0] * tangX + p[1] * tangY : isVerticalCoast ? p[1] : p[0];
  const spanRef = isOblique
    ? Math.max(1, Math.abs(coordOf(coast[coast.length - 1]) - coordOf(coast[0])))
    : isVerticalCoast
      ? Math.max(1, Math.abs(coast[coast.length - 1][1] - coast[0][1]))
      : Math.max(1, width);
  let idxLo = clamp(Math.round(0.20 * (coast.length - 1)), 2, coast.length - 3);
  let idxHi = clamp(Math.round(0.80 * (coast.length - 1)), idxLo + 1, coast.length - 3);
  const hasClamp =
    typeof clampMinCoord === 'number' &&
    typeof clampMaxCoord === 'number' &&
    clampMaxCoord > clampMinCoord + 40;
  if (hasClamp) {
    let first = -1;
    let last = -1;
    for (let k = 2; k <= coast.length - 3; k += 1) {
      const cVal = coordOf(coast[k]);
      if (cVal >= clampMinCoord && cVal <= clampMaxCoord) {
        if (first < 0) first = k;
        last = k;
      }
    }
    if (first >= 0 && last > first + 1) {
      idxLo = first;
      idxHi = last;
    } else if (!isOblique) {
      const loF = clamp(clampMinCoord / spanRef, 0.08, 0.88);
      const hiF = clamp(clampMaxCoord / spanRef, loF + 0.06, 0.92);
      idxLo = clamp(Math.round(loF * (coast.length - 1)), 2, coast.length - 3);
      idxHi = clamp(Math.round(hiF * (coast.length - 1)), idxLo + 1, coast.length - 3);
    }
  }
  if (!isVerticalCoast && !isOblique) {
    if (seaAnchor?.edge === 'east') {
      const minEastX = Math.max(coast[Math.round(idxLo + (idxHi - idxLo) * 0.48)][0], width * 0.565);
      let eLo = idxLo;
      while (eLo < idxHi - 2 && coast[eLo][0] < minEastX) eLo += 1;
      idxLo = eLo;
    } else if (seaAnchor?.edge === 'west') {
      const maxWestX = Math.min(coast[Math.round(idxLo + (idxHi - idxLo) * 0.52)][0], width * 0.435);
      let wHi = idxHi;
      while (wHi > idxLo + 2 && coast[wHi][0] > maxWestX) wHi -= 1;
      idxHi = wHi;
    }
  }

  const spanCoord = Math.abs(coordOf(coast[idxHi]) - coordOf(coast[idxLo]));
  const pierCount = spanCoord >= 420 ? 5 + rng.nextInt(0, 1) : 4 + rng.nextInt(0, 1);
  const piers: Vec2[][] = [];
  for (let p = 0; p < pierCount; p += 1) {
    const baseF = pierCount > 1 ? p / (pierCount - 1) : 0.5;
    const jitter = pierCount > 2 && p > 0 && p < pierCount - 1 ? rng.range(-0.025, 0.025) : 0;
    const idx = clamp(Math.round(idxLo + (baseF + jitter) * (idxHi - idxLo)), Math.max(1, idxLo), Math.min(coast.length - 2, idxHi));
    const base = coast[idx];
    const prev = coast[idx - 1];
    const next = coast[idx + 1];
    const dx = next[0] - prev[0];
    const dy = next[1] - prev[1];
    const len = Math.max(1e-6, Math.hypot(dx, dy));
    let ox = -dy / len;
    let oy = dx / len;
    if (ox * seaDir[0] + oy * seaDir[1] < 0) {
      ox = -ox;
      oy = -oy;
    }
    const tx = dx / len;
    const ty = dy / len;
    const pLen = rng.range(38, 56);
    const pHW = rng.range(3.5, 4.7);
    if (hasClamp && !isOblique) {
      const hardLo = clampMinCoord - 18;
      const hardHi = clampMaxCoord + 18;
      const tipCoord = isVerticalCoast ? base[1] + oy * pLen : base[0] + ox * pLen;
      if (tipCoord - pHW < hardLo || tipCoord + pHW > hardHi) {
        if (isVerticalCoast) oy *= 0.25;
        else ox *= 0.25;
        const nL = Math.max(1e-6, Math.hypot(ox, oy));
        ox /= nL;
        oy /= nL;
      }
    }
    const rootX = base[0] - ox * 4.6;
    const rootY = base[1] - oy * 4.6;
    const tipX = base[0] + ox * pLen;
    const tipY = base[1] + oy * pLen;
    if (isOblique && (tipX < 8 || tipX > width - 8 || tipY < 8 || tipY > height - 8)) continue;
    piers.push(
      closeRing(
        roundRing([
          [rootX - tx * pHW, rootY - ty * pHW],
          [rootX + tx * pHW, rootY + ty * pHW],
          [tipX + tx * pHW, tipY + ty * pHW],
          [tipX - tx * pHW, tipY - ty * pHW],
        ]),
      ),
    );
  }
  return piers;
}

function clipPolylineSegmentToRect(a: Vec2, b: Vec2, width: number, height: number): [Vec2, Vec2] | null {
  // Liang-Barsky exact segment clip to [0, width] x [0, height]
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  let t0 = 0;
  let t1 = 1;
  const checks: Array<[number, number]> = [
    [-dx, a[0]],
    [dx, width - a[0]],
    [-dy, a[1]],
    [dy, height - a[1]],
  ];
  for (let i = 0; i < 4; i += 1) {
    const [p, q] = checks[i];
    if (Math.abs(p) < 1e-10) {
      if (q < 0) return null;
    } else {
      const r = q / p;
      if (p < 0) {
        if (r > t1) return null;
        if (r > t0) t0 = r;
      } else {
        if (r < t0) return null;
        if (r < t1) t1 = r;
      }
    }
  }
  return [
    [a[0] + dx * t0, a[1] + dy * t0],
    [a[0] + dx * t1, a[1] + dy * t1],
  ];
}

function buildHarborWater(
  width: number,
  height: number,
  coreCenter: Vec2,
  mpu: number,
  rng: Prng,
  anchors: readonly BoundaryAnchor[] = [],
  seaEdge: 'north' | 'east' | 'south' | 'west' = 'south',
  seaAngleRad?: number,
): WaterBuildResult {
  const samples = 56;
  const effectiveAngle =
    seaAngleRad !== undefined
      ? seaAngleRad
      : seaEdge === 'north'
        ? -Math.PI * 0.5
        : seaEdge === 'east'
          ? 0
          : seaEdge === 'west'
            ? Math.PI
            : Math.PI * 0.5;
  const isOblique = seaAngleRad !== undefined && minCardinalDiffDeg(seaAngleRad) > 12;

  let coast: Vec2[] = [];
  let poly: Vec2[];
  let seaDir: Vec2;

  if (isOblique) {
    // Aspect-compensated continuous 360° crescent bay so sea centroid bearing matches seaAngleRad within <= 6° on ANY rectangle aspect ratio!
    const sx = Math.cos(effectiveAngle);
    const sy = Math.sin(effectiveAngle);
    seaDir = [sx, sy];
    const rxC = width * 0.5;
    const ryC = height * 0.5;
    const uxRaw = sx / rxC;
    const uyRaw = sy / ryC;
    const uLen = Math.max(1e-9, Math.hypot(uxRaw, uyRaw));
    const ux = uxRaw / uLen;
    const uy = uyRaw / uLen;
    const tx = -uy;
    const ty = ux;

    const rawCoast: Vec2[] = [];
    const rawSamples = 96;
    const vInner = 0.28 + rng.range(-0.02, 0.02);
    const wavePhase = rng.range(0, 0.4);
    for (let i = 0; i <= rawSamples; i += 1) {
      const f = i / rawSamples;
      const u = (f * 2 - 1) * 1.65;
      const uNorm = Math.min(1.0, Math.abs(u) / 1.15);
      const crescent = vInner + uNorm * uNorm * 0.24;
      const wave = Math.sin(f * Math.PI * 5.0 + wavePhase) * 0.014 + Math.sin(f * Math.PI * 10 + 0.7) * 0.006;
      const v = crescent + wave;
      const nx = tx * u + ux * v;
      const ny = ty * u + uy * v;
      rawCoast.push([rxC + nx * rxC, ryC + ny * ryC]);
    }
    const farLast: Vec2 = [
      rawCoast[rawCoast.length - 1][0] + ux * rxC * 3.5,
      rawCoast[rawCoast.length - 1][1] + uy * ryC * 3.5,
    ];
    const farFirst: Vec2 = [
      rawCoast[0][0] + ux * rxC * 3.5,
      rawCoast[0][1] + uy * ryC * 3.5,
    ];
    let clippedSea = ensurePositiveWinding([...rawCoast, farLast, farFirst]);
    clippedSea = clipPolyByHalfPlane(clippedSea, 0, 0, 1, 0);
    clippedSea = clipPolyByHalfPlane(clippedSea, width, 0, -1, 0);
    clippedSea = clipPolyByHalfPlane(clippedSea, 0, 0, 0, 1);
    clippedSea = clipPolyByHalfPlane(clippedSea, 0, height, 0, -1);
    poly = closeRing(ensurePositiveWinding(clippedSea.map(roundPt)));

    // Clip rawCoast cleanly inside [0, width] x [0, height] and resample uniformly to 56 points
    const visPts: Vec2[] = [];
    for (let i = 1; i < rawCoast.length; i += 1) {
      const seg = clipPolylineSegmentToRect(rawCoast[i - 1], rawCoast[i], width, height);
      if (!seg) continue;
      if (visPts.length === 0 || dist(visPts[visPts.length - 1], seg[0]) > 0.5) {
        visPts.push(seg[0]);
      }
      visPts.push(seg[1]);
    }
    if (visPts.length >= 2) {
      for (let i = 0; i <= samples; i += 1) {
        coast.push(roundPt(samplePolylineAtT(visPts, i / samples).point));
      }
    } else {
      coast = rawCoast.map(([x, y]) => roundPt([clamp(x, 0, width), clamp(y, 0, height)]));
    }
  } else if (seaEdge === 'north') {
    seaDir = [0, -1];
    const bayBotY = height * (0.36 + rng.range(-0.02, 0.02));
    const baySideY = height * (0.20 + rng.range(-0.02, 0.02));
    for (let i = 0; i <= samples; i += 1) {
      const t = i / samples;
      const x = t * width;
      const dx = (t - 0.5) * 2;
      const crescent = bayBotY - Math.pow(dx, 2) * (bayBotY - baySideY) * 1.12;
      const wave =
        Math.sin(t * Math.PI * 3.5 + rng.range(0, 0.01)) * 5 +
        Math.sin(t * Math.PI * 7 + 0.8) * 2.4;
      coast.push([r2(x), r2(clamp(crescent + wave, height * 0.10, height * 0.44))]);
    }
    poly = closeRing(ensurePositiveWinding([...coast, [width, 0], [0, 0]]));
  } else if (seaEdge === 'east') {
    seaDir = [1, 0];
    const bayInnerX = width * (0.68 + rng.range(-0.02, 0.02));
    const baySideX = width * (0.82 + rng.range(-0.02, 0.02));
    for (let i = 0; i <= samples; i += 1) {
      const t = i / samples;
      const y = t * height;
      const dy = (t - 0.5) * 2;
      const crescent = bayInnerX + Math.pow(dy, 2) * (baySideX - bayInnerX) * 1.12;
      const wave =
        Math.sin(t * Math.PI * 3.5 + rng.range(0, 0.01)) * 5 +
        Math.sin(t * Math.PI * 7 + 0.8) * 2.4;
      coast.push([r2(clamp(crescent + wave, width * 0.60, width * 0.91)), r2(y)]);
    }
    poly = closeRing(ensurePositiveWinding([...coast, [width, height], [width, 0]]));
  } else if (seaEdge === 'west') {
    seaDir = [-1, 0];
    const bayInnerX = width * (0.32 + rng.range(-0.02, 0.02));
    const baySideX = width * (0.18 + rng.range(-0.02, 0.02));
    for (let i = 0; i <= samples; i += 1) {
      const t = i / samples;
      const y = t * height;
      const dy = (t - 0.5) * 2;
      const crescent = bayInnerX - Math.pow(dy, 2) * (bayInnerX - baySideX) * 1.12;
      const wave =
        Math.sin(t * Math.PI * 3.5 + rng.range(0, 0.01)) * 5 +
        Math.sin(t * Math.PI * 7 + 0.8) * 2.4;
      coast.push([r2(clamp(crescent + wave, width * 0.09, width * 0.40)), r2(y)]);
    }
    poly = closeRing(ensurePositiveWinding([...coast, [0, height], [0, 0]]));
  } else {
    seaDir = [0, 1];
    // Natural crescent bay sweeping across southern edge (32%-38% of height)
    const bayTopY = height * (0.64 + rng.range(-0.02, 0.02));
    const baySideY = height * (0.80 + rng.range(-0.02, 0.02));
    for (let i = 0; i <= samples; i += 1) {
      const t = i / samples;
      const x = t * width;
      const dx = (t - 0.5) * 2;
      const crescent = bayTopY + Math.pow(dx, 2) * (baySideY - bayTopY) * 1.12;
      const wave =
        Math.sin(t * Math.PI * 3.5 + rng.range(0, 0.01)) * 5 +
        Math.sin(t * Math.PI * 7 + 0.8) * 2.4;
      coast.push([r2(x), r2(clamp(crescent + wave, height * 0.56, height * 0.90))]);
    }
    poly = closeRing(
      ensurePositiveWinding([
        ...coast,
        [width, height],
        [0, height],
      ]),
    );
  }

  // Continuous dry harbor quay street tightly hugging the curved stone coastline inland by 4.2u
  const quayPts: Vec2[] = [];
  for (let i = 0; i < coast.length; i += 1) {
    const prev = coast[Math.max(0, i - 1)];
    const next = coast[Math.min(coast.length - 1, i + 1)];
    const dx = next[0] - prev[0];
    const dy = next[1] - prev[1];
    const len = Math.max(1e-6, Math.hypot(dx, dy));
    let nx = dy / len;
    let ny = -dx / len;
    // Quay sits on the INLAND side (opposite to seaDir!)
    if (nx * seaDir[0] + ny * seaDir[1] > 0) {
      nx = -nx;
      ny = -ny;
    }
    quayPts.push([
      r2(clamp(coast[i][0] + nx * 4.2, 0, width)),
      r2(clamp(coast[i][1] + ny * 4.2, 0, height)),
    ]);
  }

  const seaAnchor = anchors.find((a) => a.kind === 'sea_lane' || a.kind === 'coastline');
  const piers = buildAnchoredHarborPiers(
    coast,
    width,
    rng,
    seaAnchor,
    undefined,
    undefined,
    seaDir,
    seaEdge,
    isOblique,
    height,
  );

  const wf: StreetWaterFeature = {
    id: 'wf-harbor-bay',
    kind: 'harbor',
    polygon: poly,
    piers,
  };
  const cache = buildPolyCache(poly);
  const quayStreet: StreetSegment = {
    id: 'st-harbor-quay',
    kind: 'arterial',
    points: quayPts.filter((_, i) => i % 2 === 0 || i === quayPts.length - 1),
    width: r2(mToUClamped(17.5, mpu, 3.6, 5.4)),
  };
  void coreCenter;
  return {
    waterFeatures: [wf],
    waterCaches: [cache],
    quayStreets: [quayStreet],
    harborCoastline: coast,
    harborSeaDir: seaDir,
    harborSeaEdge: seaEdge,
    harborSeaAngleRad: effectiveAngle,
    harborIsOblique: isOblique,
    riverCenterlines: [],
    islandPolys: [],
    harborPoly: cache,
    bridgeSpecs: [],
  };
}

function buildOrganicSandbars(
  centerline: readonly Vec2[],
  halfWidths: readonly number[],
  riverCache: PolyCache,
  bridges: readonly StreetBridgeSpec[],
  targetCount: number,
  rng: Prng,
): Vec2[][] {
  const sandbars: Vec2[][] = [];
  const centers: Vec2[] = [];
  const n = centerline.length;
  if (n < 8) return sandbars;

  const candidates: Array<{ t: number; hw: number; pt: Vec2 }> = [];
  for (let t = 0.16; t <= 0.84; t += 0.02) {
    const idx = clamp(Math.round(t * (n - 1)), 1, n - 2);
    const hw = halfWidths[idx] ?? 18;
    const s = samplePolylineAtT(centerline, t);
    candidates.push({ t, hw, pt: s.point });
  }
  candidates.sort((a, b) => b.hw - a.hw);

  const tryEmit = (minBridgeGap: number): void => {
    for (const cand of candidates) {
      if (sandbars.length >= targetCount) break;
      if (bridges.some((br) => dist(br.position, cand.pt) < minBridgeGap)) continue;
      if (centers.some((c) => dist(c, cand.pt) < 105)) continue;

      const s = samplePolylineAtT(centerline, cand.t);
      const sLen = clamp(rng.range(42, 74), 32, cand.hw * 2.7);
      let sHW = clamp(cand.hw * rng.range(0.24, 0.35), 4.0, 12.0);
      const latShift = rng.range(-0.14, 0.14) * cand.hw;
      const h2 = rng.range(0, Math.PI * 2);
      const h3 = rng.range(0, Math.PI * 2);
      const h4 = rng.range(0, Math.PI * 2);
      const bankSkew = rng.chance(0.5) ? 1 : -1;
      const tailBend = rng.range(0.16, 0.32) * (rng.chance(0.5) ? 1 : -1);

      for (let attempt = 0; attempt < 3; attempt += 1) {
        const pts: Vec2[] = [];
        const steps = 22;
        for (let k = 0; k < steps; k += 1) {
          const ang = (k / steps) * Math.PI * 2;
          const cosA = Math.cos(ang);
          const sinA = Math.sin(ang);
          // Asymmetric braided river shoal: blunt upstream nose, sculpted lateral sandspit lobes, slender tapered downstream tail
          const normX = (cosA + 1) * 0.5; // 0 = upstream nose, 1 = downstream tail
          const noseBulge = 1.24 - 0.72 * Math.pow(normX, 1.35);
          const harmonic =
            1.0 +
            0.22 * Math.sin(2 * ang + h2) +
            0.16 * Math.cos(3 * ang + h3) +
            0.09 * Math.sin(4 * ang + h4);
          const sideAsym = sinA * bankSkew >= 0 ? 1.18 : 0.78;
          const u = cosA * sLen * 0.5 * (1 + 0.08 * Math.sin(3 * ang + h2));
          const spineBend = Math.sin(normX * Math.PI) * sHW * tailBend + (normX - 0.5) * sHW * tailBend * 0.65;
          const v = sinA * sHW * noseBulge * harmonic * sideAsym + spineBend + latShift;
          const px = s.point[0] + s.tangent[0] * u + s.normal[0] * v;
          const py = s.point[1] + s.tangent[1] * u + s.normal[1] * v;
          pts.push([r2(px), r2(py)]);
        }
        const ok = pts.every(
          (p) => pointInPolyCache(p[0], p[1], riverCache) && minDistToOpenRing(p[0], p[1], riverCache.open) >= 2.8,
        );
        if (ok) {
          sandbars.push(closeRing(ensurePositiveWinding(pts)));
          centers.push(cand.pt);
          break;
        }
        sHW *= 0.76;
      }
    }
  };

  tryEmit(42);
  if (sandbars.length === 0) tryEmit(24);
  return sandbars;
}

function buildThroughRiverWater(
  width: number,
  height: number,
  coreCenter: Vec2,
  mode: CityWaterFeatureMode,
  config: ResolvedCityConfig,
  rng: Prng,
  anchors: readonly BoundaryAnchor[] = [],
): WaterBuildResult {
  const mpu = config.metersPerUnit;
  const riverAnchors = anchors.filter((a) => a.kind === 'river');
  const baseHalfW = clamp(mToU(84, mpu) * 0.5 + 14.5, 20, 32);
  const samples = 68;
  const centerline: Vec2[] = [];
  const halfWidths: number[] = [];
  const wPhase1 = rng.range(-0.32, 0.32);
  const wPhase2 = rng.range(0, Math.PI * 2);

  if (riverAnchors.length >= 1) {
    // Align river upstream/downstream centerline endpoints directly to incoming parent river anchors (<= 20° error!)
    const mapCx = width * 0.5;
    const mapCy = height * 0.5;
    const anchorPos = (a: BoundaryAnchor): Vec2 =>
      Array.isArray(a.position) && a.position.length === 2
        ? [a.position[0], a.position[1]]
        : [
            a.edge === 'west' ? 0 : a.edge === 'east' ? width : clamp(a.edgeOffset * width, 0, width),
            a.edge === 'north' ? 0 : a.edge === 'south' ? height : clamp(a.edgeOffset * height, 0, height),
          ];
    let pA: Vec2;
    let pB: Vec2;
    if (riverAnchors.length >= 2) {
      let bestPair: [BoundaryAnchor, BoundaryAnchor] = [riverAnchors[0], riverAnchors[1]];
      let bestAngSep = -1;
      for (let i = 0; i < riverAnchors.length; i += 1) {
        for (let j = i + 1; j < riverAnchors.length; j += 1) {
          const pa = anchorPos(riverAnchors[i]);
          const pb = anchorPos(riverAnchors[j]);
          const a1 = Math.atan2(pa[1] - mapCy, pa[0] - mapCx);
          const a2 = Math.atan2(pb[1] - mapCy, pb[0] - mapCx);
          let diff = Math.abs(a1 - a2) % (Math.PI * 2);
          if (diff > Math.PI) diff = Math.PI * 2 - diff;
          if (diff > bestAngSep) {
            bestAngSep = diff;
            bestPair = [riverAnchors[i], riverAnchors[j]];
          }
        }
      }
      pA = anchorPos(bestPair[0]);
      pB = anchorPos(bestPair[1]);
    } else {
      pA = anchorPos(riverAnchors[0]);
      const angOpp =
        (typeof riverAnchors[0].angleRad === 'number' && Number.isFinite(riverAnchors[0].angleRad)
          ? riverAnchors[0].angleRad
          : Math.atan2(pA[1] - mapCy, pA[0] - mapCx)) + Math.PI;
      const dxR = Math.cos(angOpp);
      const dyR = Math.sin(angOpp);
      let bestT = Infinity;
      if (dxR > 1e-6) bestT = Math.min(bestT, (width - mapCx) / dxR);
      if (dxR < -1e-6) bestT = Math.min(bestT, -mapCx / dxR);
      if (dyR > 1e-6) bestT = Math.min(bestT, (height - mapCy) / dyR);
      if (dyR < -1e-6) bestT = Math.min(bestT, -mapCy / dyR);
      if (!Number.isFinite(bestT)) bestT = Math.min(width, height) * 0.5;
      pB = [clamp(mapCx + dxR * bestT, 0, width), clamp(mapCy + dyR * bestT, 0, height)];
    }

    const chordDx = pB[0] - pA[0];
    const chordDy = pB[1] - pA[1];
    const chordLen = Math.max(1e-4, Math.hypot(chordDx, chordDy));
    const nx = -chordDy / chordLen;
    const ny = chordDx / chordLen;
    const sSign = rng.chance(0.5) ? 1 : -1;
    const sAmp = rng.range(48, 72) * sSign;
    const cBow = rng.range(18, 36) * (rng.chance(0.5) ? 1 : -1);
    for (let i = 0; i <= samples; i += 1) {
      const t = i / samples;
      const env = Math.sin(t * Math.PI);
      const lat = env * (Math.sin((t - 0.5) * Math.PI * 2.1) * sAmp + cBow);
      const px = pA[0] + chordDx * t + nx * lat;
      const py = pA[1] + chordDy * t + ny * lat;
      centerline.push([r2(px), r2(py)]);
      const widthVar = clamp(
        1.0 +
          0.32 * Math.sin((t - 0.20) * Math.PI * 3.15 + wPhase1) +
          0.11 * Math.cos(t * Math.PI * 5.2 + wPhase2),
        0.68,
        1.38,
      );
      halfWidths.push(r2(baseHalfW * widthVar));
    }
  } else if (config.citadelPlinthRatio && config.citadelPlinthRatio > 0.3) {
    // 1F of a tiered_citadel: route outer-ring river cleanly around the SOUTHERN perimeter OUTSIDE the 2F solid plinth!
    const rxOuter = width * config.rxRatio;
    const ryOuter = height * config.ryRatio;
    const plinthRy = ryOuter * config.citadelPlinthRatio;
    const safeSouthY = clamp(coreCenter[1] + plinthRy + baseHalfW + 24, height * 0.72, height * 0.89);
    const edgeY = clamp(coreCenter[1] + plinthRy * 0.55, height * 0.58, height * 0.76);
    const outerHalfW = clamp(baseHalfW * 0.78, 14, 22);
    for (let i = 0; i <= samples; i += 1) {
      const t = i / samples;
      const x = -20 + t * (width + 40);
      const dxNorm = (x - coreCenter[0]) / Math.max(120, rxOuter * config.citadelPlinthRatio * 1.18);
      const arch = Math.exp(-dxNorm * dxNorm * 1.15);
      const wave = Math.sin(t * Math.PI * 4.0) * 6;
      const y = clamp(edgeY + (safeSouthY - edgeY) * arch + wave, height * 0.55, height * 0.92);
      centerline.push([r2(x), r2(y)]);
      const widthVar = clamp(1.0 + 0.22 * Math.sin(t * Math.PI * 3.2 + wPhase1), 0.78, 1.24);
      halfWidths.push(r2(outerHalfW * widthVar));
    }
  } else {
    // Sweeping natural S-bend river with genuine variable-width modulation (0.65x-1.45x) & mid-stream sandbars
    const vertical =
      mode !== 'river_island' && config.wallRings <= 1 && config.cityScale !== 'megacity' && rng.chance(0.16);
    const riverYBias =
      mode === 'river_island'
        ? coreCenter[1] + height * rng.range(-0.02, 0.03)
        : coreCenter[1] +
          height * (config.cityScale === 'megacity' ? rng.range(0.135, 0.16) : rng.range(0.08, 0.12));
    const sSign = rng.chance(0.5) ? 1 : -1;
    const amp1 = (mode === 'river_island' ? rng.range(36, 54) : rng.range(82, 108)) * sSign;
    const amp2 = rng.range(20, 32) * (rng.chance(0.5) ? 1 : -1);
    const tilt = rng.range(-34, 34);
    const phase1 = rng.range(-0.18, 0.18);
    const phase2 = rng.range(-0.40, 0.40);

    for (let i = 0; i <= samples; i += 1) {
      const t = i / samples;
      const widthVar = clamp(
        1.0 +
          0.38 * Math.sin((t - 0.20) * Math.PI * 3.15 + wPhase1) +
          0.13 * Math.cos(t * Math.PI * 5.2 + wPhase2),
        0.65,
        1.45,
      );
      if (vertical) {
        const y = -20 + t * (height + 40);
        const x = clamp(
          coreCenter[0] +
            Math.sin((t - 0.5) * Math.PI * 2.25 + phase1) * amp1 +
            Math.sin(t * Math.PI * 3.6 + phase2) * amp2 +
            (t - 0.5) * tilt,
          width * 0.30,
          width * 0.74,
        );
        centerline.push([r2(x), r2(y)]);
      } else {
        const x = -20 + t * (width + 40);
        const y = clamp(
          riverYBias +
            Math.sin((t - 0.5) * Math.PI * 2.25 + phase1) * amp1 +
            Math.sin(t * Math.PI * 3.6 + phase2) * amp2 +
            (t - 0.5) * tilt,
          height * 0.41,
          height * 0.78,
        );
        centerline.push([r2(x), r2(y)]);
      }
      halfWidths.push(r2(baseHalfW * widthVar));
    }
  }

  // Genuine `river_island` split into 2 distinct curved river channels enclosing a dry urban river island with bridges!
  if (mode === 'river_island') {
    const quayGap = mpu >= 4.5 ? 4.0 : 3.3;
    const islandHalfW = clamp(mToU(150, mpu), 46, 62);
    const branchHalfW = clamp(mToU(44, mpu), 13, 17.5);
    const splitLo = 0.24;
    const splitHi = 0.76;

    const northCl: Vec2[] = [];
    const northHW: number[] = [];
    const southCl: Vec2[] = [];
    const southHW: number[] = [];

    for (let i = 0; i <= samples; i += 1) {
      const t = i / samples;
      const prev = centerline[Math.max(0, i - 1)];
      const next = centerline[Math.min(samples, i + 1)];
      const dx = next[0] - prev[0];
      const dy = next[1] - prev[1];
      const len = Math.max(1e-6, Math.hypot(dx, dy));
      const nx = -dy / len;
      const ny = dx / len;
      const basePt = centerline[i];
      const uSplit = t <= splitLo || t >= splitHi ? 0 : Math.sin(((t - splitLo) / (splitHi - splitLo)) * Math.PI);
      const bulge = Math.pow(Math.max(0, uSplit), 1.25) * (islandHalfW + branchHalfW);
      const hwLocal = r2(halfWidths[i] * (1 - uSplit * 0.35) + branchHalfW * uSplit * 0.35);
      const effBranchHW = r2(clamp(uSplit > 0.15 ? branchHalfW : hwLocal, 12, baseHalfW * 1.25));

      northCl.push([r2(basePt[0] + nx * bulge), r2(basePt[1] + ny * bulge)]);
      northHW.push(effBranchHW);

      if (t >= splitLo - 0.02 && t <= splitHi + 0.02) {
        const sBulge = Math.pow(Math.max(0, uSplit), 1.25) * (islandHalfW + branchHalfW);
        southCl.push([r2(basePt[0] - nx * sBulge), r2(basePt[1] - ny * sBulge)]);
        southHW.push(r2(clamp(branchHalfW * (0.72 + 0.28 * uSplit), 11, 18)));
      }
    }

    const northPoly = buildRibbonPolygon(northCl, northHW);
    const southPoly = buildRibbonPolygon(southCl, southHW);
    const northCache = buildPolyCache(northPoly);
    const southCache = buildPolyCache(southPoly);

    // Outer bank quays + dry island central spine avenue
    const outerQuayN = offsetPolylineVariable(
      northCl,
      northHW.map((hw) => hw + quayGap),
    ).filter((_, i) => i % 2 === 0 || i === northCl.length - 1);
    const outerQuayS = offsetPolylineVariable(
      southCl,
      southHW.map((hw) => -(hw + quayGap)),
    ).filter((_, i) => i % 2 === 0 || i === southCl.length - 1);

    const islandSpinePts: Vec2[] = [];
    for (let i = 0; i <= samples; i += 2) {
      const t = i / samples;
      if (t >= 0.33 && t <= 0.67) {
        const p = centerline[i];
        if (!pointInPolyCache(p[0], p[1], northCache) && !pointInPolyCache(p[0], p[1], southCache)) {
          islandSpinePts.push(roundPt(p));
        }
      }
    }

    const northBridges: StreetBridgeSpec[] = [];
    const southBridges: StreetBridgeSpec[] = [];
    const bridgeSpecs: WaterBuildResult['bridgeSpecs'] = [];
    const islandBridgeTs = [0.42, 0.58];
    for (const bt of islandBridgeTs) {
      // Channel A bridge
      const sN = samplePolylineAtT(northCl, bt);
      const idxN = clamp(Math.round(bt * (northHW.length - 1)), 0, northHW.length - 1);
      const hwN = northHW[idxN] ?? branchHalfW;
      const reachN = hwN + quayGap;
      const brN: StreetBridgeSpec = {
        position: roundPt(sN.point),
        angle: r2(Math.atan2(sN.normal[1], sN.normal[0])),
        width: r2(mToUClamped(18.0, mpu, 3.6, 6.4)),
        length: r2(reachN * 2),
      };
      northBridges.push(brN);
      bridgeSpecs.push({
        waterId: 'wf-main-river',
        spec: brN,
        a: roundPt([sN.point[0] + sN.normal[0] * reachN, sN.point[1] + sN.normal[1] * reachN]),
        b: roundPt([sN.point[0] - sN.normal[0] * reachN, sN.point[1] - sN.normal[1] * reachN]),
      });

      // Channel B bridge
      const btS = clamp((bt - (splitLo - 0.02)) / (splitHi - splitLo + 0.04), 0.15, 0.85);
      const sS = samplePolylineAtT(southCl, btS);
      const idxS = clamp(Math.round(btS * (southHW.length - 1)), 0, southHW.length - 1);
      const hwS = southHW[idxS] ?? branchHalfW;
      const reachS = hwS + quayGap;
      const brS: StreetBridgeSpec = {
        position: roundPt(sS.point),
        angle: r2(Math.atan2(sS.normal[1], sS.normal[0])),
        width: r2(mToUClamped(18.0, mpu, 3.6, 6.4)),
        length: r2(reachS * 2),
      };
      southBridges.push(brS);
      bridgeSpecs.push({
        waterId: 'wf-river-branch-south',
        spec: brS,
        a: roundPt([sS.point[0] + sS.normal[0] * reachS, sS.point[1] + sS.normal[1] * reachS]),
        b: roundPt([sS.point[0] - sS.normal[0] * reachS, sS.point[1] - sS.normal[1] * reachS]),
      });
    }

    const wfNorth: StreetWaterFeature = {
      id: 'wf-main-river',
      kind: 'river',
      polygon: northPoly,
      centerline: northCl,
      bridges: northBridges,
      riverWidths: northHW.map((hw) => r2(hw * 2)),
    };
    const wfSouth: StreetWaterFeature = {
      id: 'wf-river-branch-south',
      kind: 'river',
      polygon: southPoly,
      centerline: southCl,
      bridges: southBridges,
      riverWidths: southHW.map((hw) => r2(hw * 2)),
    };

    // Approximate dry urban island hull for downstream awareness
    const islandPts: Vec2[] = [];
    for (let i = 0; i <= samples; i += 2) {
      const t = i / samples;
      if (t < 0.30 || t > 0.70) continue;
      const prev = centerline[Math.max(0, i - 1)];
      const next = centerline[Math.min(samples, i + 1)];
      const dx = next[0] - prev[0];
      const dy = next[1] - prev[1];
      const len = Math.max(1e-6, Math.hypot(dx, dy));
      const nx = -dy / len;
      const ny = dx / len;
      const uSplit = Math.sin(((t - splitLo) / (splitHi - splitLo)) * Math.PI);
      const rIso = Math.max(8, Math.pow(Math.max(0, uSplit), 1.25) * islandHalfW - 4);
      islandPts.push([r2(centerline[i][0] + nx * rIso), r2(centerline[i][1] + ny * rIso)]);
    }
    for (let i = samples; i >= 0; i -= 2) {
      const t = i / samples;
      if (t < 0.30 || t > 0.70) continue;
      const prev = centerline[Math.max(0, i - 1)];
      const next = centerline[Math.min(samples, i + 1)];
      const dx = next[0] - prev[0];
      const dy = next[1] - prev[1];
      const len = Math.max(1e-6, Math.hypot(dx, dy));
      const nx = -dy / len;
      const ny = dx / len;
      const uSplit = Math.sin(((t - splitLo) / (splitHi - splitLo)) * Math.PI);
      const rIso = Math.max(8, Math.pow(Math.max(0, uSplit), 1.25) * islandHalfW - 4);
      islandPts.push([r2(centerline[i][0] - nx * rIso), r2(centerline[i][1] - ny * rIso)]);
    }

    const quayStreets: StreetSegment[] = [
      { id: 'st-quay-bank-a', kind: 'arterial', points: outerQuayN.map(roundPt), width: r2(mToUClamped(16.5, mpu, 3.4, 5.2)) },
      { id: 'st-quay-bank-b', kind: 'arterial', points: outerQuayS.map(roundPt), width: r2(mToUClamped(16.5, mpu, 3.4, 5.2)) },
    ];
    if (islandSpinePts.length >= 2) {
      quayStreets.push({
        id: 'st-island-spine',
        kind: 'arterial',
        points: islandSpinePts,
        width: r2(mToUClamped(16.5, mpu, 3.4, 5.4)),
      });
    }

    return {
      waterFeatures: [wfNorth, wfSouth],
      waterCaches: [northCache, southCache],
      quayStreets,
      riverCenterlines: [northCl, southCl],
      islandPolys: islandPts.length >= 4 ? [buildPolyCache(closeRing(ensurePositiveWinding(islandPts)))] : [],
      bridgeSpecs,
    };
  }

  const riverPoly = buildRibbonPolygon(centerline, halfWidths);
  const riverCache = buildPolyCache(riverPoly);

  // Continuous riverbank quay promenade streets tightly hugging the ACTUAL variable riverbanks (<= 13.7u wall watergate!)
  const quayGap = mpu >= 4.5 ? 4.0 : 3.3;
  const leftQuayPts = offsetPolylineVariable(
    centerline,
    halfWidths.map((hw) => hw + quayGap),
  ).filter((_, i) => i % 2 === 0 || i === centerline.length - 1);
  const rightQuayPts = offsetPolylineVariable(
    centerline,
    halfWidths.map((hw) => -(hw + quayGap)),
  ).filter((_, i) => i % 2 === 0 || i === centerline.length - 1);

  // Non-uniform organic river crossings favoring natural narrows INSIDE the urban core (NOT stranded out in farmland!)
  const bridgeWindows: ReadonlyArray<[number, number]> = rng.chance(0.55)
    ? [
        [0.28, 0.34],
        [0.41, 0.47],
        [0.54, 0.60],
        [0.67, 0.73],
      ]
    : [
        [0.29, 0.36],
        [0.46, 0.54],
        [0.65, 0.72],
      ];
  const minSpacingU = Math.max(125 / Math.max(0.5, mpu), 102);
  const bridges: StreetBridgeSpec[] = [];
  const bridgeSpecs: WaterBuildResult['bridgeSpecs'] = [];
  for (const [tLo, tHi] of bridgeWindows) {
    let bestT = (tLo + tHi) * 0.5;
    let bestHW = Infinity;
    for (let t = tLo; t <= tHi; t += 0.01) {
      const idx = clamp(Math.round(t * (halfWidths.length - 1)), 0, halfWidths.length - 1);
      const hw = halfWidths[idx] ?? baseHalfW;
      if (hw < bestHW) {
        bestHW = hw;
        bestT = t;
      }
    }
    const chosenT = clamp(bestT + rng.range(-0.015, 0.015), tLo, tHi);
    const s = samplePolylineAtT(centerline, chosenT);
    if (bridges.some((prev) => dist(prev.position, s.point) < minSpacingU)) {
      continue;
    }
    const idx = clamp(Math.round(chosenT * (halfWidths.length - 1)), 0, halfWidths.length - 1);
    const localHW = halfWidths[idx] ?? baseHalfW;
    const fullLen = (localHW + quayGap) * 2;
    const brAngle = Math.atan2(s.normal[1], s.normal[0]);
    const spec: StreetBridgeSpec = {
      position: roundPt(s.point),
      angle: r2(brAngle),
      width: r2(mToUClamped(20.0, mpu, 3.8, 7.0)),
      length: r2(fullLen),
    };
    bridges.push(spec);
    const quayReach = localHW + quayGap;
    bridgeSpecs.push({
      waterId: 'wf-main-river',
      spec,
      a: roundPt([
        s.point[0] + s.normal[0] * quayReach,
        s.point[1] + s.normal[1] * quayReach,
      ]),
      b: roundPt([
        s.point[0] - s.normal[0] * quayReach,
        s.point[1] - s.normal[1] * quayReach,
      ]),
    });
  }

  // 1-3 organic mid-stream sandy shoals strictly inside wide river reaches & clear of bridges
  const sandbars = buildOrganicSandbars(
    centerline,
    halfWidths,
    riverCache,
    bridges,
    rng.nextInt(2, 3),
    rng,
  );

  // Crisp piers anchored flush onto riverbank quay curb extending into open river (clear of bridges)
  const piers: Vec2[][] = [];
  for (const frac of [0.27, 0.49, 0.67, 0.77]) {
    if (piers.length >= 3) break;
    const s = samplePolylineAtT(centerline, frac);
    if (bridges.some((br) => dist(br.position, s.point) < 34)) continue;
    const idx = clamp(Math.round(frac * (halfWidths.length - 1)), 0, halfWidths.length - 1);
    const hw = halfWidths[idx] ?? baseHalfW;
    const side = piers.length % 2 === 0 ? 1 : -1;
    const bankX = s.point[0] + s.normal[0] * side * (hw + 2.4);
    const bankY = s.point[1] + s.normal[1] * side * (hw + 2.4);
    const inX = -s.normal[0] * side;
    const inY = -s.normal[1] * side;
    const tx = s.tangent[0];
    const ty = s.tangent[1];
    const pLen = 14.5;
    const pHW = 3.2;
    piers.push(
      closeRing(
        roundRing([
          [bankX - tx * pHW, bankY - ty * pHW],
          [bankX + tx * pHW, bankY + ty * pHW],
          [bankX + inX * pLen + tx * pHW, bankY + inY * pLen + ty * pHW],
          [bankX + inX * pLen - tx * pHW, bankY + inY * pLen - ty * pHW],
        ]),
      ),
    );
  }

  const wf: StreetWaterFeature = {
    id: 'wf-main-river',
    kind: 'river',
    polygon: riverPoly,
    centerline,
    bridges,
    piers,
    sandbars,
    riverWidths: halfWidths.map((hw) => r2(hw * 2)),
  };

  return {
    waterFeatures: [wf],
    waterCaches: [riverCache],
    quayStreets: [
      { id: 'st-quay-bank-a', kind: 'arterial', points: leftQuayPts.map(roundPt), width: r2(mToUClamped(17.5, mpu, 3.6, 5.4)) },
      { id: 'st-quay-bank-b', kind: 'arterial', points: rightQuayPts.map(roundPt), width: r2(mToUClamped(17.5, mpu, 3.6, 5.4)) },
    ],
    riverCenterlines: [centerline],
    islandPolys: [],
    bridgeSpecs,
  };
}

function buildCanalNetworkWater(
  width: number,
  height: number,
  coreCenter: Vec2,
  mpu: number,
  rng: Prng,
): WaterBuildResult {
  const waterFeatures: StreetWaterFeature[] = [];
  const waterCaches: PolyCache[] = [];
  const quayStreets: StreetSegment[] = [];
  const riverCenterlines: Vec2[][] = [];
  const bridgeSpecs: WaterBuildResult['bridgeSpecs'] = [];

  // Sweeping S-curve Grand Canal across the city with organic width modulation & shoals
  const grandLine: Vec2[] = [];
  const grandHW: number[] = [];
  const samples = 54;
  const gAmp = rng.range(58, 88);
  const gPhase = rng.range(-0.3, 0.3);
  const gBaseHW = 16.5;
  for (let i = 0; i <= samples; i += 1) {
    const t = i / samples;
    const x = -15 + t * (width + 30);
    const y = coreCenter[1] + Math.sin((t - 0.5) * Math.PI * 1.9 + gPhase) * gAmp;
    grandLine.push([r2(x), r2(y)]);
    const wVar = clamp(
      1.0 + 0.28 * Math.sin(t * Math.PI * 2.4 + gPhase) + 0.11 * Math.cos(t * Math.PI * 4.4),
      0.70,
      1.38,
    );
    grandHW.push(r2(gBaseHW * wVar));
  }
  const grandPoly = buildRibbonPolygon(grandLine, grandHW);
  const grandQuayGap = 4.0;
  const grandBridges: StreetBridgeSpec[] = [];
  // Keep Grand Canal crossings well inside the walled urban core (0 bridges floating in farmland!)
  for (const t of [0.27, 0.48, 0.68]) {
    const s = samplePolylineAtT(grandLine, t);
    const idx = clamp(Math.round(t * (grandHW.length - 1)), 0, grandHW.length - 1);
    const localHW = grandHW[idx] ?? gBaseHW;
    const reach = localHW + grandQuayGap;
    const fullLen = reach * 2;
    const spec: StreetBridgeSpec = {
      position: roundPt(s.point),
      angle: r2(Math.atan2(s.normal[1], s.normal[0])),
      width: r2(mToUClamped(19.0, mpu, 3.6, 6.6)),
      length: r2(fullLen),
    };
    grandBridges.push(spec);
    bridgeSpecs.push({
      waterId: 'wf-grand-canal',
      spec,
      a: roundPt([s.point[0] + s.normal[0] * reach, s.point[1] + s.normal[1] * reach]),
      b: roundPt([s.point[0] - s.normal[0] * reach, s.point[1] - s.normal[1] * reach]),
      isGrandCanal: true,
    });
  }
  // Anchored wooden piers strictly inside urban core, starting flush at quay curb and projecting cleanly into open water
  const grandPiers: Vec2[][] = [];
  for (const frac of [0.36, 0.56, 0.62]) {
    const s = samplePolylineAtT(grandLine, frac);
    if (grandBridges.some((br) => dist(br.position, s.point) < 34)) continue;
    const idx = clamp(Math.round(frac * (grandHW.length - 1)), 0, grandHW.length - 1);
    const localHW = grandHW[idx] ?? gBaseHW;
    // Flush at quay curb (localHW + 2.4) projecting strictly into open water (0 embankment/road overhang!)
    const bankX = s.point[0] + s.normal[0] * (localHW + 2.4);
    const bankY = s.point[1] + s.normal[1] * (localHW + 2.4);
    const inX = -s.normal[0];
    const inY = -s.normal[1];
    const tx = s.tangent[0];
    const ty = s.tangent[1];
    const pLen = 11.2;
    const pHW = 2.6;
    grandPiers.push(
      closeRing(
        roundRing([
          [bankX - tx * pHW, bankY - ty * pHW],
          [bankX + tx * pHW, bankY + ty * pHW],
          [bankX + inX * pLen + tx * pHW, bankY + inY * pLen + ty * pHW],
          [bankX + inX * pLen - tx * pHW, bankY + inY * pLen - ty * pHW],
        ]),
      ),
    );
  }
  const grandCache = buildPolyCache(grandPoly);
  const grandSandbars = buildOrganicSandbars(grandLine, grandHW, grandCache, grandBridges, 2, rng);
  waterFeatures.push({
    id: 'wf-grand-canal',
    kind: 'canal',
    polygon: grandPoly,
    centerline: grandLine,
    bridges: grandBridges,
    piers: grandPiers,
    sandbars: grandSandbars,
    riverWidths: grandHW.map((hw) => r2(hw * 2)),
  });
  waterCaches.push(grandCache);
  riverCenterlines.push(grandLine);
  const grandQuayW = r2(mToUClamped(12.2, mpu, 2.2, 4.2));
  const grandQuayN: StreetSegment = {
    id: 'st-canal-quay-n',
    kind: 'street',
    points: offsetPolylineVariable(
      grandLine,
      grandHW.map((hw) => -(hw + grandQuayGap)),
    )
      .filter((_, i) => i % 2 === 0 || i === grandLine.length - 1)
      .map(roundPt),
    width: grandQuayW,
  };
  const grandQuayS: StreetSegment = {
    id: 'st-canal-quay-s',
    kind: 'street',
    points: offsetPolylineVariable(
      grandLine,
      grandHW.map((hw) => hw + grandQuayGap),
    )
      .filter((_, i) => i % 2 === 0 || i === grandLine.length - 1)
      .map(roundPt),
    width: grandQuayW,
  };
  quayStreets.push(grandQuayN, grandQuayS);

  // Two unmistakably asymmetric Venetian N-S branch canals traversing full canvas height
  // (use forked PRNG so wall/block RNG stream stays stable while breaking mirror symmetry!)
  const asymRng = rng.fork('venice-asymmetric-v16');
  const westDoglegT = asymRng.range(0.58, 0.64);
  const westDoglegAmp = asymRng.range(48, 60);
  const eastSkewExp = asymRng.range(1.20, 1.32);
  const branchConfigs = [
    {
      xFrac: 0.35,
      bowAmp: -asymRng.range(30, 44),
      sAmp: asymRng.range(10, 16),
      phase: asymRng.range(-0.35, 0.35),
      bHW: 8.8,
      bridgeTs: [0.28, 0.68],
      kind: 'west_dogleg' as const,
    },
    {
      xFrac: 0.67,
      bowAmp: asymRng.range(62, 78),
      sAmp: -asymRng.range(14, 22),
      phase: asymRng.range(0.25, 0.85),
      bHW: 10.6,
      bridgeTs: [0.33, 0.72],
      kind: 'east_arch' as const,
    },
  ];
  const branchLines: Vec2[][] = [];
  const branchCaches: PolyCache[] = [];
  for (let c = 0; c < branchConfigs.length; c += 1) {
    const bc = branchConfigs[c];
    const line: Vec2[] = [];
    const hws: number[] = [];
    const bHW = bc.bHW;
    for (let i = 0; i <= 40; i += 1) {
      const t = i / 40;
      const y = -15 + t * (height + 30);
      let x: number;
      if (bc.kind === 'west_dogleg') {
        // Broad western bow framing the central island + smooth Venetian dogleg turn in the southern quarter
        const bow = Math.sin(Math.pow(clamp(t, 0, 1), 0.86) * Math.PI) * bc.bowAmp;
        const dogleg = Math.tanh((t - westDoglegT) * 5.2) * westDoglegAmp;
        const meander = Math.sin(t * Math.PI * 2.1 + bc.phase) * bc.sAmp;
        x = width * bc.xFrac + bow + dogleg + meander;
      } else {
        // Asymmetric south-weighted eastward arch + contrasting meander
        const bow = Math.sin(Math.pow(clamp(t, 0, 1), eastSkewExp) * Math.PI) * bc.bowAmp;
        const meander = Math.sin(t * Math.PI * 1.9 + bc.phase) * bc.sAmp;
        const lean = (t - 0.5) * -36;
        x = width * bc.xFrac + bow + meander + lean;
      }
      line.push([r2(x), r2(y)]);
      hws.push(r2(bHW * (1 + Math.sin(t * Math.PI * 2.6 + c * 1.4) * 0.21)));
    }
    const poly = buildRibbonPolygon(line, hws);
    const bCache = buildPolyCache(poly);
    branchLines.push(line);
    branchCaches.push(bCache);
    const brs: StreetBridgeSpec[] = [];
    const branchQuayGap = 3.8;
    const branchBridgeW = r2(mToUClamped(17.5, mpu, 3.4, 5.8));
    const branchQuayW = r2(mToUClamped(11.0, mpu, 2.0, 3.8));
    for (const bt of bc.bridgeTs) {
      const s = samplePolylineAtT(line, bt);
      if (pointInPolyCache(s.point[0], s.point[1], grandCache)) continue;
      const hwIdx = clamp(Math.round(bt * (hws.length - 1)), 0, hws.length - 1);
      const localHW = hws[hwIdx] ?? bHW;
      const localReach = localHW + branchQuayGap;
      const fullLen = localReach * 2;
      const spec: StreetBridgeSpec = {
        position: roundPt(s.point),
        angle: r2(Math.atan2(s.normal[1], s.normal[0])),
        width: branchBridgeW,
        length: r2(fullLen),
      };
      brs.push(spec);
      // Terminate flush AT variable branch canal fondamenta quay centerlines (0 stub overshoot!)
      bridgeSpecs.push({
        waterId: `wf-branch-canal-${c}`,
        spec,
        a: roundPt([s.point[0] + s.normal[0] * localReach, s.point[1] + s.normal[1] * localReach]),
        b: roundPt([s.point[0] - s.normal[0] * localReach, s.point[1] - s.normal[1] * localReach]),
      });
    }
    // Emit stone footbridges where st-canal-quay-n / st-canal-quay-s cross this branch canal (0 bare water crossings!)
    for (const gq of [grandQuayN, grandQuayS]) {
      for (let j = 1; j < gq.points.length; j += 1) {
        const qa = gq.points[j - 1];
        const qb = gq.points[j];
        for (let k = 1; k < line.length; k += 1) {
          const hit = properCrossPoint(qa, qb, line[k - 1], line[k]);
          if (!hit) continue;
          if (brs.some((prev) => dist(prev.position, hit) < 18)) continue;
          const qAng = Math.atan2(qb[1] - qa[1], qb[0] - qa[0]);
          const localHW = hws[clamp(k, 0, hws.length - 1)] ?? bHW;
          brs.push({
            position: roundPt(hit),
            angle: r2(qAng),
            width: r2(gq.width + 0.6),
            length: r2((localHW + branchQuayGap) * 2),
          });
          break;
        }
      }
    }
    // Venetian fondamenta quay lanes hugging the ACTUAL variable banks of the branch canal
    for (const side of [-1, 1] as const) {
      const rawQuay = offsetPolylineVariable(
        line,
        hws.map((hw) => side * (hw + branchQuayGap)),
      );
      const dryRuns = splitPolylineByPredicate(
        rawQuay,
        (x, y) => !pointInAnyWater(x, y, [grandCache], 3.2),
        2.0,
      );
      dryRuns.forEach((run, ri) => {
        if (polylineLength(run) < 14) return;
        quayStreets.push({
          id: `st-canal-quay-b${c}-${side > 0 ? 'e' : 'w'}-${ri}`,
          kind: 'street',
          points: run,
          width: branchQuayW,
        });
      });
    }
    waterFeatures.push({
      id: `wf-branch-canal-${c}`,
      kind: 'canal',
      polygon: poly,
      centerline: line,
      bridges: brs,
      riverWidths: hws.map((hw) => r2(hw * 2)),
    });
    waterCaches.push(bCache);
    riverCenterlines.push(line);
  }

  // Organic Venetian side canal (rio) seamlessly linking wf-branch-canal-1 to wf-grand-canal
  // across the guaranteed-interior NE-central district (eastLine@0.39 -> grandLine@0.58):
  // >= 160u clear of eastLine×grandLine (ZERO parallel sliver!), >= 60u-160u clear of all bridges,
  // 100% inside outerWall across all seeds, and outside the r<=0.45 inner core!
  if (branchLines.length >= 2) {
    const eastLine = branchLines[1];
    const startSample = samplePolylineAtT(eastLine, 0.39);
    const endSample = samplePolylineAtT(grandLine, 0.58);
    if (
      dist(startSample.point, endSample.point) >= 90 &&
      !pointInPolyCache(startSample.point[0], startSample.point[1], grandCache) &&
      !pointInPolyCache(endSample.point[0], endSample.point[1], branchCaches[1])
    ) {
      const p0 = startSample.point;
      const p3 = endSample.point;
      const dx = p3[0] - p0[0];
      const dy = p3[1] - p0[1];
      const chord = Math.max(1e-4, Math.hypot(dx, dy));
      // Bow gently NW (away from eastLine × grandLine corner at SE) for a generous triangular Venetian island
      const nx = -dy / chord;
      const ny = dx / chord;
      const bow = asymRng.range(12, 18);
      const sideLine: Vec2[] = [];
      const sideHWs: number[] = [];
      const sHW = 5.6;
      for (let i = 0; i <= 18; i += 1) {
        const t = i / 18;
        const arc = Math.sin(t * Math.PI) * bow;
        sideLine.push([r2(p0[0] + dx * t + nx * arc), r2(p0[1] + dy * t + ny * arc)]);
        sideHWs.push(r2(sHW * (1 + 0.14 * Math.sin(t * Math.PI * 2))));
      }
      const sidePoly = buildRibbonPolygon(sideLine, sideHWs);
      const sideCache = buildPolyCache(sidePoly);
      const sideBridges: StreetBridgeSpec[] = [];
      const sideQuayGap = 3.4;
      const sideQuayW = r2(mToUClamped(6.6, mpu, 1.3, 2.2));
      for (const side of [-1, 1] as const) {
        const rawSideQuay = offsetPolylineVariable(
          sideLine,
          sideHWs.map((hw) => side * (hw + sideQuayGap)),
        );
        const dryRuns = splitPolylineByPredicate(
          rawSideQuay,
          (x, y) => !pointInAnyWater(x, y, [grandCache, branchCaches[1]], 1.8),
          1.5,
        );
        dryRuns.forEach((run, ri) => {
          if (polylineLength(run) < 14) return;
          quayStreets.push({
            id: `st-canal-quay-side-${side > 0 ? 'a' : 'b'}-${ri}`,
            kind: 'alley',
            points: run,
            width: sideQuayW,
          });
        });
      }
      const midS = samplePolylineAtT(sideLine, 0.5);
      if (
        !pointInPolyCache(midS.point[0], midS.point[1], grandCache) &&
        !pointInPolyCache(midS.point[0], midS.point[1], branchCaches[1])
      ) {
        const midHW = sideHWs[Math.floor(sideHWs.length * 0.5)] ?? sHW;
        const sQuayOff = midHW + sideQuayGap;
        const spec: StreetBridgeSpec = {
          position: roundPt(midS.point),
          angle: r2(Math.atan2(midS.normal[1], midS.normal[0])),
          width: r2(mToUClamped(16.5, mpu, 3.2, 5.4)),
          length: r2(sQuayOff * 2),
        };
        sideBridges.push(spec);
        bridgeSpecs.push({
          waterId: 'wf-side-canal-0',
          spec,
          a: roundPt([midS.point[0] + midS.normal[0] * sQuayOff, midS.point[1] + midS.normal[1] * sQuayOff]),
          b: roundPt([midS.point[0] - midS.normal[0] * sQuayOff, midS.point[1] - midS.normal[1] * sQuayOff]),
        });
      }
      // Emit stone footbridges where Grand Canal / East Branch quay lanes cross the side canal (never inside a canal mouth!)
      for (const q of quayStreets) {
        if (q.id.startsWith('st-canal-quay-side-')) continue;
        for (let j = 1; j < q.points.length; j += 1) {
          const qa = q.points[j - 1];
          const qb = q.points[j];
          for (let k = 1; k < sideLine.length; k += 1) {
            const hit = properCrossPoint(qa, qb, sideLine[k - 1], sideLine[k]);
            if (!hit) continue;
            if (
              pointInPolyCache(hit[0], hit[1], grandCache) ||
              pointInPolyCache(hit[0], hit[1], branchCaches[1])
            ) {
              continue;
            }
            if (sideBridges.some((prev) => dist(prev.position, hit) < 16)) continue;
            sideBridges.push({
              position: roundPt(hit),
              angle: r2(Math.atan2(qb[1] - qa[1], qb[0] - qa[0])),
              width: r2(q.width + 0.6),
              length: r2((sHW + sideQuayGap) * 2),
            });
            break;
          }
        }
      }
      waterFeatures.push({
        id: 'wf-side-canal-0',
        kind: 'canal',
        polygon: sidePoly,
        centerline: sideLine,
        bridges: sideBridges,
        riverWidths: sideHWs.map((hw) => r2(hw * 2)),
      });
      waterCaches.push(sideCache);
      riverCenterlines.push(sideLine);
    }
  }

  return {
    waterFeatures,
    waterCaches,
    quayStreets,
    riverCenterlines,
    islandPolys: [],
    bridgeSpecs,
  };
}

function buildWaterStep(
  width: number,
  height: number,
  coreCenter: Vec2,
  config: ResolvedCityConfig,
  anchors: readonly BoundaryAnchor[],
  rng: Prng,
): WaterBuildResult {
  if (config.waterFeatureMode === 'coastal_harbor' || config.morphology === 'crescent_harbor') {
    return buildHarborWater(
      width,
      height,
      coreCenter,
      config.metersPerUnit,
      rng,
      anchors,
      config.seaEdge ?? 'south',
      config.seaAngleRad,
    );
  }
  if (config.waterFeatureMode === 'canal_network' || config.morphology === 'canal_venice') {
    return buildCanalNetworkWater(width, height, coreCenter, config.metersPerUnit, rng);
  }
  if (
    config.waterFeatureMode === 'through_river' ||
    config.waterFeatureMode === 'river_island' ||
    config.morphology === 'river_metropolis'
  ) {
    return buildThroughRiverWater(
      width,
      height,
      coreCenter,
      config.waterFeatureMode,
      config,
      rng,
      anchors,
    );
  }
  return {
    waterFeatures: [],
    waterCaches: [],
    quayStreets: [],
    riverCenterlines: [],
    islandPolys: [],
    bridgeSpecs: [],
  };
}

/* -------------------------------------------------------------------------- */
/* 5. Step 2 — Organic Curved Walls + 10m–18m Patrol Buffer                   */
/* -------------------------------------------------------------------------- */

function buildOrganicClosedHull(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  morphology: CityMorphology,
  hasHarbor: boolean,
  harborCoastline: readonly Vec2[] | undefined,
  rng: Prng,
  bounds?: { width: number; height: number; pad?: number },
  facetedInner = false,
  harborSeaEdge: 'north' | 'east' | 'south' | 'west' = 'south',
  harborPoly?: PolyCache,
  harborSeaDir?: Vec2,
  harborIsOblique = false,
): Vec2[] {
  const N = 84;
  if (morphology === 'imperial_grid') {
    // Crisp slightly chamfered rectilinear city wall (Chang'an / imperial capital)
    const pts: Vec2[] = [];
    const ch = Math.min(rx, ry) * 0.08;
    const corners: Vec2[] = [
      [cx - rx + ch, cy - ry],
      [cx + rx - ch, cy - ry],
      [cx + rx, cy - ry + ch],
      [cx + rx, cy + ry - ch],
      [cx + rx - ch, cy + ry],
      [cx - rx + ch, cy + ry],
      [cx - rx, cy + ry - ch],
      [cx - rx, cy - ry + ch],
    ];
    for (let i = 0; i < corners.length; i += 1) {
      const a = corners[i];
      const b = corners[(i + 1) % corners.length];
      const steps = i % 2 === 0 ? 18 : 3;
      for (let s = 0; s < steps; s += 1) {
        const t = s / steps;
        pts.push([r2(a[0] + (b[0] - a[0]) * t), r2(a[1] + (b[1] - a[1]) * t)]);
      }
    }
    return closeRing(ensurePositiveWinding(pts));
  }

  // Faceted irregular bastion-polygon inner/middle fortress trace (breaks smooth CAD egg ovals!)
  if (facetedInner) {
    const sides = 13 + rng.nextInt(0, 3);
    const p1 = rng.range(0, Math.PI * 2);
    const p2 = rng.range(0, Math.PI * 2);
    const p3 = rng.range(0, Math.PI * 2);
    const corners: Vec2[] = [];
    for (let i = 0; i < sides; i += 1) {
      const theta = (i / sides) * Math.PI * 2 + rng.range(-0.07, 0.07);
      const mod = clamp(
        1 +
          0.07 * Math.cos(theta + p1) +
          0.095 * Math.cos(2 * theta + p2) +
          0.075 * Math.cos(3 * theta + p3) +
          rng.range(-0.04, 0.04),
        0.84,
        1.22,
      );
      corners.push([r2(cx + Math.cos(theta) * rx * mod), r2(cy + Math.sin(theta) * ry * mod)]);
    }
    const pts: Vec2[] = [];
    const subPerSide = 6;
    for (let i = 0; i < corners.length; i += 1) {
      const a = corners[i];
      const b = corners[(i + 1) % corners.length];
      for (let s = 0; s < subPerSide; s += 1) {
        const t = s / subPerSide;
        pts.push([r2(a[0] + (b[0] - a[0]) * t), r2(a[1] + (b[1] - a[1]) * t)]);
      }
    }
    return closeRing(ensurePositiveWinding(pts));
  }

  // Smooth asymmetric terrain-aware Fourier curve (NO compass-drawn ellipse, NO nested ovals, NO jagged gear!)
  const p1 = rng.range(0, Math.PI * 2);
  const p2 = rng.range(0, Math.PI * 2);
  const p3 = rng.range(0, Math.PI * 2);
  const p4 = rng.range(0, Math.PI * 2);
  const p5 = rng.range(0, Math.PI * 2);
  const a1 = rng.range(0.05, 0.085);
  const a2 = rng.range(0.075, 0.118);
  const a3 = rng.range(0.055, 0.095);
  const a4 = rng.range(0.025, 0.052);
  const a5 = rng.range(0.012, 0.028);
  const skewX = rng.range(-0.08, 0.08);
  const skewY = rng.range(-0.06, 0.06);

  const pad = bounds?.pad ?? 48;
  const maxW = bounds ? bounds.width - pad : Infinity;
  const maxH = bounds ? bounds.height - pad : Infinity;

  const pts: Vec2[] = [];
  for (let i = 0; i < N; i += 1) {
    const theta = (i / N) * Math.PI * 2;
    const mod = Math.max(
      0.86,
      1 +
        a1 * Math.cos(theta + p1) +
        a2 * Math.cos(2 * theta + p2) +
        a3 * Math.cos(3 * theta + p3) +
        a4 * Math.cos(4 * theta + p4) +
        a5 * Math.cos(5 * theta + p5),
    );
    const localRx = rx * (1 + skewX * Math.sin(theta));
    const localRy = ry * (1 + skewY * Math.cos(theta));
    let px = cx + Math.cos(theta) * localRx * mod;
    let py = cy + Math.sin(theta) * localRy * mod;
    // Clamp outer walls strictly inside viewport bounds so North/East/South/West gates NEVER clip off-screen!
    if (bounds) {
      px = clamp(px, pad, maxW);
      py = clamp(py, pad, maxH);
    }
    // On coastal harbors, smoothly clamp sea-facing arc onto dry side of bay across all 360° bearings!
    if (hasHarbor && harborCoastline && harborCoastline.length >= 2) {
      if (harborIsOblique && harborPoly && harborSeaDir) {
        let safety = 0;
        while (
          safety < 48 &&
          (pointInPolyCache(px, py, harborPoly) || minDistToPolylineXY(px, py, harborCoastline) < 9.5)
        ) {
          px -= harborSeaDir[0] * 10;
          py -= harborSeaDir[1] * 10;
          if (bounds) {
            px = clamp(px, pad, maxW);
            py = clamp(py, pad, maxH);
          }
          safety += 1;
        }
      } else if (harborSeaEdge === 'east' || harborSeaEdge === 'west') {
        for (let k = 1; k < harborCoastline.length; k += 1) {
          const ca = harborCoastline[k - 1];
          const cb = harborCoastline[k];
          if (py >= Math.min(ca[1], cb[1]) - 2 && py <= Math.max(ca[1], cb[1]) + 2) {
            const t = Math.abs(cb[1] - ca[1]) > 1e-4 ? clamp((py - ca[1]) / (cb[1] - ca[1]), 0, 1) : 0.5;
            const cxShore = ca[0] + (cb[0] - ca[0]) * t;
            px = harborSeaEdge === 'east' ? Math.min(px, cxShore - 8) : Math.max(px, cxShore + 8);
            break;
          }
        }
      } else {
        for (let k = 1; k < harborCoastline.length; k += 1) {
          const ca = harborCoastline[k - 1];
          const cb = harborCoastline[k];
          if (px >= Math.min(ca[0], cb[0]) - 2 && px <= Math.max(ca[0], cb[0]) + 2) {
            const t = Math.abs(cb[0] - ca[0]) > 1e-4 ? clamp((px - ca[0]) / (cb[0] - ca[0]), 0, 1) : 0.5;
            const cyShore = ca[1] + (cb[1] - ca[1]) * t;
            py = harborSeaEdge === 'north' ? Math.max(py, cyShore + 8) : Math.min(py, cyShore - 8);
            break;
          }
        }
      }
    }
    pts.push([r2(px), r2(py)]);
  }
  return closeRing(ensurePositiveWinding(pts));
}

/**
 * Splits a closed wall ring into strictly DRY, ROAD-CLEAR polylines: every dense wall point inside
 * water (+ bank setback) or within the keep-out clearance of a quay / bridge corridor is removed,
 * so walls stop orthogonally at twin watergate / coastal bastion towers and never ride on a quay.
 */
function clipWallRingAgainstHazards(
  closedRing: readonly Vec2[],
  waters: readonly PolyCache[],
  bankSetback: number,
  keepOut: ReadonlyArray<{ line: readonly Vec2[]; clearance: number; box: BBox4 }>,
  minSegLen = 26,
): { segments: Vec2[][]; towers: Vec2[] } {
  const open = stripClosingDuplicate(closedRing);
  const n = open.length;
  if (n < 3 || (waters.length === 0 && keepOut.length === 0)) return { segments: [], towers: [] };
  const edgeNearHazard = new Uint8Array(n);
  let anyNear = false;
  for (let i = 0; i < n; i += 1) {
    const a = open[i];
    const b = open[(i + 1) % n];
    const eMinX = a[0] < b[0] ? a[0] : b[0];
    const eMaxX = a[0] > b[0] ? a[0] : b[0];
    const eMinY = a[1] < b[1] ? a[1] : b[1];
    const eMaxY = a[1] > b[1] ? a[1] : b[1];
    let near = false;
    for (let wi = 0; wi < waters.length; wi += 1) {
      if (!bboxOutsidePolyBands(eMinX, eMinY, eMaxX, eMaxY, bankSetback, waters[wi])) {
        near = true;
        break;
      }
    }
    if (!near) {
      for (let ki = 0; ki < keepOut.length; ki += 1) {
        const k = keepOut[ki];
        const c = k.clearance;
        if (eMaxX + c >= k.box.minX && eMinX - c <= k.box.maxX && eMaxY + c >= k.box.minY && eMinY - c <= k.box.maxY) {
          near = true;
          break;
        }
      }
    }
    if (near) {
      edgeNearHazard[i] = 1;
      anyNear = true;
    }
  }
  if (!anyNear) return { segments: [], towers: [] };
  const dense: Vec2[] = [];
  const denseDry: number[] = [];
  let anyWet = false;
  for (let i = 0; i < n; i += 1) {
    const a = open[i];
    const b = open[(i + 1) % n];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    if (edgeNearHazard[i] === 0) {
      dense.push([a[0], a[1]]);
      denseDry.push(1);
      if (dx * dx + dy * dy > 1600) {
        dense.push([a[0] + dx * 0.5, a[1] + dy * 0.5]);
        denseDry.push(1);
      }
      continue;
    }
    const steps = Math.max(1, Math.ceil(Math.sqrt(dx * dx + dy * dy) / 1.5));
    for (let s = 0; s < steps; s += 1) {
      const t = s / steps;
      const px = a[0] + dx * t;
      const py = a[1] + dy * t;
      dense.push([px, py]);
      let wet = pointInAnyWater(px, py, waters, bankSetback);
      if (!wet) {
        for (let ki = 0; ki < keepOut.length; ki += 1) {
          const k = keepOut[ki];
          if (px < k.box.minX - k.clearance || px > k.box.maxX + k.clearance) continue;
          if (py < k.box.minY - k.clearance || py > k.box.maxY + k.clearance) continue;
          if (polylineWithinDist(px, py, k.line, k.clearance)) {
            wet = true;
            break;
          }
        }
      }
      denseDry.push(wet ? 0 : 1);
      if (wet) anyWet = true;
    }
  }
  if (!anyWet) return { segments: [], towers: [] };
  const m = dense.length;
  let startWet = 0;
  for (let i = 0; i < m; i += 1) {
    if (denseDry[i] === 0) {
      startWet = i;
      break;
    }
  }
  const segments: Vec2[][] = [];
  const towers: Vec2[] = [];
  let current: Vec2[] = [];
  for (let k = 0; k < m; k += 1) {
    const idx = (startWet + k) % m;
    if (denseDry[idx] === 1) {
      current.push(roundPt(dense[idx]));
    } else if (current.length > 0) {
      if (current.length >= 3 && polylineLength(current) >= minSegLen) {
        const simp = simplifyRdp(current, 0.2).map(roundPt);
        segments.push(simp);
        towers.push(simp[0], simp[simp.length - 1]);
      }
      current = [];
    }
  }
  if (current.length >= 3 && polylineLength(current) >= minSegLen) {
    const simp = simplifyRdp(current, 0.2).map(roundPt);
    segments.push(simp);
    towers.push(simp[0], simp[simp.length - 1]);
  }
  if (segments.length === 0) {
    return { segments: [], towers: [] };
  }
  return { segments, towers };
}

/**
 * Computes the OUTWARD wall normal angle (road crossing axis) expected by gatehouse & moat-bridge
 * renderers (towers flank along local Y = wall tangent; road & moat bridge run along local X).
 */
function computeOutwardNormalAngle(
  p: Vec2,
  prev: Vec2,
  next: Vec2,
  ringCenter: Vec2,
  orthogonal: boolean,
): number {
  const dx = next[0] - prev[0];
  const dy = next[1] - prev[1];
  const len = Math.max(1e-6, Math.hypot(dx, dy));
  let nx = -dy / len;
  let ny = dx / len;
  if ((p[0] - ringCenter[0]) * nx + (p[1] - ringCenter[1]) * ny < 0) {
    nx = -nx;
    ny = -ny;
  }
  if (orthogonal) {
    if (Math.abs(nx) >= Math.abs(ny)) {
      return nx >= 0 ? 0 : Math.PI;
    }
    return ny >= 0 ? Math.PI * 0.5 : -Math.PI * 0.5;
  }
  return r2(Math.atan2(ny, nx));
}

function computeImperialEwAxisY(coreY: number, outerRy: number): number {
  return r2(coreY + clamp(outerRy * 0.11, 34, 44));
}

function buildWallsStep(
  width: number,
  height: number,
  coreCenter: Vec2,
  config: ResolvedCityConfig,
  water: WaterBuildResult,
  anchors: readonly BoundaryAnchor[],
  rng: Prng,
): {
  walls: StreetWallRing[];
  urbanBoundaryRing: Vec2[];
  wallSegCaches: WallSegCache[];
  patrolBufferU: number;
} {
  const rx = width * config.rxRatio;
  const ry = height * config.ryRatio;
  const patrolBufferU = mToUClamped(14, config.metersPerUnit, 4.5, 9.0);
  const isHarborCity = water.harborPoly !== undefined;
  const harborSeaEdge = water.harborSeaEdge ?? 'south';

  const baseOuter = buildOrganicClosedHull(
    coreCenter[0],
    coreCenter[1],
    rx,
    ry,
    config.morphology,
    isHarborCity,
    water.harborCoastline,
    rng,
    { width, height, pad: 48 },
    false,
    harborSeaEdge,
    water.harborPoly,
    water.harborSeaDir,
    Boolean(water.harborIsOblique),
  );

  if (config.wallRings === 0) {
    return {
      walls: [],
      urbanBoundaryRing: baseOuter,
      wallSegCaches: [],
      patrolBufferU,
    };
  }

  const ringCount = config.wallRings;
  const roleMap: Record<number, CityLandmarkRingHint[]> = {
    1: ['outer'],
    2: ['outer', 'palace'],
    3: ['outer', 'inner', 'palace'],
  };
  const labelMap: Record<CityLandmarkRingHint, string> = {
    outer: '外郭城墙',
    middle: '中城墙',
    inner: '内城墙',
    palace: '宫城墙',
  };
  const ratiosByCount: Record<number, number[]> = {
    1: [1.0],
    2:
      config.citadelPlinthRatio && config.citadelPlinthRatio > 0.3
        ? [1.0, clamp(config.citadelPlinthRatio + 0.08, 0.76, 0.83)]
        : [1.0, 0.5],
    3: [1.0, 0.64, 0.30],
  };

  const roles = roleMap[ringCount];
  const ratios = ratiosByCount[ringCount];
  const walls: StreetWallRing[] = [];
  const outerOpen = stripClosingDuplicate(baseOuter);

  const outerBBox = bboxOfPts(outerOpen);
  const outerMinX = outerBBox.minX;
  const outerMaxX = outerBBox.maxX;
  const outerMinY = outerBBox.minY;
  const outerMaxY = outerBBox.maxY;

  // Off-center historical expansion shift in BOTH X and Y for non-imperial morphologies
  // Keep megacity palace balanced enough that ALL 4 cardinal directions (N/S/E/W) span >= 10 urban block layers!
  const shiftSignX = rng.chance(0.5) ? 1 : -1;
  const roughPalaceX =
    config.morphology === 'imperial_grid'
      ? coreCenter[0]
      : config.cityScale === 'megacity'
        ? coreCenter[0] + shiftSignX * rx * rng.range(0.02, 0.045)
        : coreCenter[0] + shiftSignX * rx * rng.range(0.08, 0.14);
  let riverNorthSafeY = Infinity;
  let riverIsHorizontal = false;
  if (water.riverCenterlines.length > 0 && !isHarborCity) {
    const mainCl = water.riverCenterlines[0];
    const spanX = Math.max(...mainCl.map((p) => p[0])) - Math.min(...mainCl.map((p) => p[0]));
    const spanY = Math.max(...mainCl.map((p) => p[1])) - Math.min(...mainCl.map((p) => p[1]));
    riverIsHorizontal = spanX > spanY * 1.3;
    if (riverIsHorizontal) {
      const wf = water.waterFeatures[0];
      if (wf) {
        const palHalfSpan = rx * ratios[ringCount - 1] * 1.2;
        for (const p of wf.polygon) {
          if (Math.abs(p[0] - roughPalaceX) < palHalfSpan && p[1] > outerMinY + 60) {
            if (p[1] < riverNorthSafeY) riverNorthSafeY = p[1];
          }
        }
      }
    }
  }
  const isCitadelGround2Ring = Boolean(config.citadelPlinthRatio && config.citadelPlinthRatio > 0.3 && ringCount === 2);
  const palaceCenter: Vec2 =
    config.morphology === 'imperial_grid'
      ? [coreCenter[0], coreCenter[1] - ry * 0.03]
      : isCitadelGround2Ring
        ? [roughPalaceX, coreCenter[1] + ry * 0.06]
        : water.riverCenterlines.length > 0 && !isHarborCity
          ? [
              roughPalaceX,
              riverIsHorizontal && Number.isFinite(riverNorthSafeY)
                ? Math.max(
                    coreCenter[1] - ry * (config.cityScale === 'megacity' ? 0.14 : 0.24),
                    Math.min(coreCenter[1] - ry * 0.08, riverNorthSafeY - ry * ratios[ringCount - 1] - 24),
                  )
                : coreCenter[1] - ry * 0.12,
            ]
          : [
              roughPalaceX,
              coreCenter[1] + (rng.chance(0.5) ? -1 : 1) * ry * (config.cityScale === 'megacity' ? 0.04 : rng.range(0.06, 0.12)),
            ];

  // Keep-out corridors fixed BEFORE walls: waterfront quays ONLY (never clip dry-land holes around bridges!)
  const keepOutBase: Array<{ line: Vec2[]; halfWidth: number }> = [];
  for (const q of water.quayStreets) keepOutBase.push({ line: q.points, halfWidth: q.width * 0.5 });
  const outerCacheShared = ringCount > 1 && config.morphology !== 'imperial_grid' ? buildPolyCache(outerOpen) : null;

  for (let r = 0; r < ringCount; r += 1) {
    const ratio = ratios[r];
    const role = roles[r];
    const frac = r / Math.max(1, ringCount - 1);
    const ringRx = rx * ratio;
    const ringRy = ry * ratio * (r === ringCount - 1 && !isCitadelGround2Ring ? 0.90 : 0.96);
    let targetCx = r === 0 ? coreCenter[0] : coreCenter[0] + (palaceCenter[0] - coreCenter[0]) * frac;
    let targetCy = r === 0 ? coreCenter[1] : coreCenter[1] + (palaceCenter[1] - coreCenter[1]) * frac;
    if (r > 0) {
      // Keep inner/palace center safely inside the outer wall with >= 38u margin
      targetCx = clamp(targetCx, outerMinX + ringRx + 42, outerMaxX - ringRx - 42);
      targetCy = clamp(targetCy, outerMinY + ringRy + 42, outerMaxY - ringRy - 42);
      // On the palace ring of a horizontal-river city, bias upward onto the dry north bank while preserving >= 10 North tiers
      if (role === 'palace' && riverIsHorizontal && Number.isFinite(riverNorthSafeY)) {
        const dryMaxCy = riverNorthSafeY - ringRy - 20;
        const minBalancedCy = config.cityScale === 'megacity' ? coreCenter[1] - ry * 0.14 : outerMinY + ringRy + 32;
        if (dryMaxCy >= minBalancedCy) {
          targetCy = Math.min(targetCy, dryMaxCy);
        } else {
          targetCy = Math.max(minBalancedCy, Math.min(targetCy, dryMaxCy));
        }
      }
    }

    let ringPts: Vec2[];
    if (r === 0) {
      ringPts = baseOuter;
    } else if (config.morphology === 'imperial_grid') {
      ringPts = buildOrganicClosedHull(
        targetCx,
        targetCy,
        ringRx,
        ry * ratio * (r === ringCount - 1 ? 0.92 : 0.98),
        'imperial_grid',
        false,
        undefined,
        rng,
      );
    } else {
      // Faceted polygonal bastion fortress trace (NOT a smooth oval egg or concentric clone of outerOpen!)
      const rawInner = buildOrganicClosedHull(
        targetCx,
        targetCy,
        ringRx,
        ringRy,
        config.morphology,
        false,
        undefined,
        rng,
        undefined,
        true,
      );
      // Guarantee every inner vertex stays comfortably inside the outer wall ring (>= 22u margin)
      const outerCache = outerCacheShared ?? buildPolyCache(outerOpen);
      ringPts = closeRing(
        ensurePositiveWinding(
          stripClosingDuplicate(rawInner).map(([x, y]) => {
            if (pointInPolyCache(x, y, outerCache) && !polyCacheWithinDist(x, y, outerCache, 24)) {
              return [r2(x), r2(y)] as Vec2;
            }
            let tx = x;
            let ty = y;
            for (let k = 1; k <= 10; k += 1) {
              const s = 1 - k * 0.06;
              tx = targetCx + (x - targetCx) * s;
              ty = targetCy + (y - targetCy) * s;
              if (pointInPolyCache(tx, ty, outerCache) && !polyCacheWithinDist(tx, ty, outerCache, 24)) break;
            }
            return [r2(tx), r2(ty)] as Vec2;
          }),
        ),
      );
    }

    const thicknessMeters = r === 0 ? 20 : r === 1 ? 16 : 13;
    const thickness = r2(mToUClamped(thicknessMeters, config.metersPerUnit, 2.8, 7.2));
    const wallHalf = thickness * 0.5;

    // Harbor & river walls terminate crisp right behind the tight waterfront quay (waterDist <= 13.5u & >= 3.06u wall<->quay clearance!)
    // Chunk long quay polylines into 10-pt sub-boxes so edgeNearHazard skips ~90% of dry wall arcs!
    const keepOut: Array<{ line: readonly Vec2[]; clearance: number; box: BBox4 }> = [];
    for (let ki = 0; ki < keepOutBase.length; ki += 1) {
      const k = keepOutBase[ki];
      const clearance = wallHalf + k.halfWidth + 3.06;
      const pts = k.line;
      if (pts.length <= 12) {
        keepOut.push({ line: pts, clearance, box: bboxOfPts(pts) });
      } else {
        for (let s0 = 0; s0 < pts.length - 1; s0 += 10) {
          const s1 = Math.min(pts.length, s0 + 11);
          const sub = pts.slice(s0, s1);
          keepOut.push({ line: sub, clearance, box: bboxOfPts(sub) });
        }
      }
    }
    // Drop tiny disconnected wall islands (< 155u outer, < 85u outer on multi-canal Venice so SE/corner arcs stay fortified!, < 290u inner)
    const isCanalCity = config.waterFeatureMode === 'canal_network' || config.morphology === 'canal_venice';
    const minSegLen = r === 0 ? (isCanalCity ? 85 : 155) : 290;
    const clipped = clipWallRingAgainstHazards(
      ringPts,
      water.waterCaches,
      isHarborCity ? 3.5 : 2.8,
      keepOut,
      minSegLen,
    );
    const openRing = stripClosingDuplicate(ringPts);
    const solidLines: Vec2[][] = clipped.segments.length > 0 ? clipped.segments : [closeRing(openRing)];
    const solidBoxes: BBox4[] = solidLines.map(bboxOfPts);
    const towers = clipped.towers;
    const isSolidSpot = (p: Vec2, towerClear: number): boolean => {
      const px = p[0];
      const py = p[1];
      let onSolid = false;
      for (let li = 0; li < solidLines.length; li += 1) {
        const sb = solidBoxes[li];
        if (px < sb.minX - 0.65 || px > sb.maxX + 0.65 || py < sb.minY - 0.65 || py > sb.maxY + 0.65) continue;
        if (polylineWithinDist(px, py, solidLines[li], 0.6)) {
          onSolid = true;
          break;
        }
      }
      if (!onSolid) return false;
      const tcSq = towerClear * towerClear;
      for (let ti = 0; ti < towers.length; ti += 1) {
        const dx = towers[ti][0] - px;
        const dy = towers[ti][1] - py;
        if (dx * dx + dy * dy < tcSq) return false;
      }
      return true;
    };

    const bastions: Vec2[] = [];
    const bastionStep = Math.max(4, Math.floor(openRing.length / (r === 0 ? 16 : r === 1 ? 12 : 8)));
    for (let i = 0; i < openRing.length; i += bastionStep) {
      const p = openRing[i];
      if (isSolidSpot(p, 10)) bastions.push(roundPt(p));
    }

    const isCoastalFortressMoat = r === 0 && config.includeMoat && isHarborCity && config.isFortress;
    const hasInlandMoat =
      r === 0 &&
      config.includeMoat &&
      !isHarborCity &&
      (water.riverCenterlines.length === 0 || config.isFortress);
    const hasMoat = hasInlandMoat || isCoastalFortressMoat;
    const moatUnitScale = clamp(2.0 / Math.max(0.5, config.metersPerUnit), 0.36, 1.35);
    const moatInnerOff = thickness * 0.5 + Math.max(1.5, 3.2 * moatUnitScale);
    const moatOuterOff = thickness * 0.5 + Math.max(8.2, 14.5 * moatUnitScale);
    let moatInnerRing: Vec2[] | undefined;
    let moatOuterRing: Vec2[] | undefined;
    if (hasInlandMoat) {
      moatInnerRing = closeRing(offsetRadialRing(openRing, coreCenter[0], coreCenter[1], moatInnerOff).map(roundPt));
      moatOuterRing = closeRing(offsetRadialRing(openRing, coreCenter[0], coreCenter[1], moatOuterOff).map(roundPt));
    } else if (isCoastalFortressMoat) {
      // Closed C-shaped sea-fed landward moat polygon hugging the landward bastion wall (moatInnerRing: undefined, 0 chord across bay!)
      let landSeg: Vec2[] = solidLines[0] ?? openRing;
      let bestSegL = -1;
      for (const sl of solidLines) {
        const l = polylineLength(sl);
        if (l > bestSegL) {
          bestSegL = l;
          landSeg = sl;
        }
      }
      if (landSeg.length >= 3) {
        const innerArc: Vec2[] = [];
        const outerArc: Vec2[] = [];
        const segN = landSeg.length;
        for (let i = 0; i < segN; i += 1) {
          const prev = landSeg[Math.max(0, i - 1)];
          const next = landSeg[Math.min(segN - 1, i + 1)];
          const tx = next[0] - prev[0];
          const ty = next[1] - prev[1];
          const tl = Math.max(1e-6, Math.hypot(tx, ty));
          let nx = -ty / tl;
          let ny = tx / tl;
          // Outward away from city coreCenter
          if ((landSeg[i][0] - coreCenter[0]) * nx + (landSeg[i][1] - coreCenter[1]) * ny < 0) {
            nx = -nx;
            ny = -ny;
          }
          // Extend start/end points gently seaward (+12u) so sea-fed moat joins the bay cleanly
          let ex = landSeg[i][0];
          let ey = landSeg[i][1];
          if (i === 0) {
            ex -= (tx / tl) * 12;
            ey -= (ty / tl) * 12;
          } else if (i === segN - 1) {
            ex += (tx / tl) * 12;
            ey += (ty / tl) * 12;
          }
          innerArc.push(roundPt([clamp(ex + nx * moatInnerOff, 4, width - 4), clamp(ey + ny * moatInnerOff, 4, height - 4)]));
          outerArc.push(roundPt([clamp(ex + nx * moatOuterOff, 4, width - 4), clamp(ey + ny * moatOuterOff, 4, height - 4)]));
        }
        moatOuterRing = closeRing(ensurePositiveWinding([...outerArc, ...innerArc.slice().reverse()]));
        moatInnerRing = undefined;
      }
    }

    const gates: StreetWallGate[] = [];
    const ringCenterPt = polygonCentroid(openRing);
    const isOrth = config.morphology === 'imperial_grid';
    const impEwAxisY = isOrth ? computeImperialEwAxisY(coreCenter[1], (outerMaxY - outerMinY) * 0.5) : coreCenter[1];
    const effectiveSeaAngle =
      water.harborSeaAngleRad ??
      config.seaAngleRad ??
      (water.harborSeaDir ? Math.atan2(water.harborSeaDir[1], water.harborSeaDir[0]) : undefined);
    if (r === 0) {
      for (const anchor of anchors) {
        if (anchor.kind === 'air_lane') continue;
        // Coastline edge boundary is NOT a city gate; sea_lane on a walled coastal city gets a waterfront harbor_gate directly on the coastal hull!
        if (isHarborCity && anchor.kind === 'coastline') continue;
        if (!isHarborCity && (anchor.kind === 'sea_lane' || anchor.kind === 'coastline')) continue;
        const gateKind: StreetWallGate['kind'] =
          anchor.kind === 'railway'
            ? 'rail_gate'
            : anchor.kind === 'sea_lane' || anchor.kind === 'coastline' || anchor.kind === 'river'
              ? 'harbor_gate'
              : 'gate';
        const anchorPt: Vec2 =
          Array.isArray(anchor.position) && anchor.position.length === 2
            ? anchor.position
            : [
                anchor.edge === 'west' ? 0 : anchor.edge === 'east' ? width : clamp(anchor.edgeOffset * width, 0, width),
                anchor.edge === 'north' ? 0 : anchor.edge === 'south' ? height : clamp(anchor.edgeOffset * height, 0, height),
              ];
        const mapCx = width * 0.5;
        const mapCy = height * 0.5;
        const targetBearing = Math.atan2(anchorPt[1] - mapCy, anchorPt[0] - mapCx);
        const rayLen = Math.max(width, height) * 1.5;
        const rxRay = Math.cos(targetBearing) * rayLen;
        const ryRay = Math.sin(targetBearing) * rayLen;
        let gp: Vec2 | null = null;
        let edgePrev: Vec2 = openRing[0];
        let edgeNext: Vec2 = openRing[1 % openRing.length];
        let bestRayT = Infinity;
        for (let i = 0; i < openRing.length; i += 1) {
          const e0 = openRing[i];
          const e1 = openRing[(i + 1) % openRing.length];
          const sx = e1[0] - e0[0];
          const sy = e1[1] - e0[1];
          const denom = rxRay * sy - ryRay * sx;
          if (Math.abs(denom) <= 1e-8) continue;
          const qpx = e0[0] - mapCx;
          const qpy = e0[1] - mapCy;
          const t = (qpx * sy - qpy * sx) / denom;
          const u = (qpx * ryRay - qpy * rxRay) / denom;
          if (t > 0 && u >= -1e-6 && u <= 1 + 1e-6 && t < bestRayT) {
            bestRayT = t;
            const uc = clamp(u, 0, 1);
            gp = [e0[0] + sx * uc, e0[1] + sy * uc];
            edgePrev = e0;
            edgeNext = e1;
          }
        }
        if (!gp) continue;
        // Strict coastal harbor_gate guard: NEVER place a harbor_gate on an inland wall far from harborPoly!
        if (isHarborCity && gateKind === 'harbor_gate' && water.harborPoly && effectiveSeaAngle !== undefined) {
          const dHarbor = pointToPolyDistance(gp[0], gp[1], water.harborPoly.open);
          const gBear = Math.atan2(gp[1] - mapCy, gp[0] - mapCx);
          const angErr = angularDiffDegLocal(gBear, effectiveSeaAngle);
          if (dHarbor > 35 || angErr > 65) {
            let snapIdx = -1;
            let bestSc = Infinity;
            for (let i = 0; i < openRing.length; i += 1) {
              const p = openRing[i];
              const dp = pointToPolyDistance(p[0], p[1], water.harborPoly.open);
              if (dp > 28) continue;
              const pAng = angularDiffDegLocal(Math.atan2(p[1] - mapCy, p[0] - mapCx), effectiveSeaAngle);
              if (pAng > 55) continue;
              if (gates.some((g) => dist(g.position, p) < 22)) continue;
              const sc = dist(p, anchorPt) * 0.5 + dp * 2 + pAng;
              if (sc < bestSc) {
                bestSc = sc;
                snapIdx = i;
              }
            }
            if (snapIdx < 0) continue;
            gp = openRing[snapIdx];
            edgePrev = openRing[(snapIdx - 1 + openRing.length) % openRing.length];
            edgeNext = openRing[(snapIdx + 1) % openRing.length];
          }
        }
        // If non-sea anchor ray landed in clipped water or on top of a watergate tower, snap to nearest solid wall vertex!
        // Keep coastal sea_lane harbor_gate right on the coastal dry rim facing the harbor polygon (<= 15u from harbor!).
        if (!(isHarborCity && anchor.kind === 'sea_lane') && !isSolidSpot(gp, 18)) {
          let snapIdx = -1;
          let snapD = 140;
          for (let i = 0; i < openRing.length; i += 1) {
            const p = openRing[i];
            if (!isSolidSpot(p, 26)) continue;
            const d = dist(p, gp);
            if (d < snapD) {
              snapD = d;
              snapIdx = i;
            }
          }
          if (snapIdx >= 0) {
            gp = openRing[snapIdx];
            edgePrev = openRing[(snapIdx - 1 + openRing.length) % openRing.length];
            edgeNext = openRing[(snapIdx + 1) % openRing.length];
          }
        }
        if (gates.some((g) => dist(g.position, gp!) < 20)) continue;
        const edgeLabel =
          anchor.edge === 'north' ? '北' : anchor.edge === 'south' ? '南' : anchor.edge === 'east' ? '东' : '西';
        gates.push({
          id: `gate-anchor-${anchor.id}`,
          name: anchor.label?.trim() || `${edgeLabel}${gateKind === 'rail_gate' ? '站口' : gateKind === 'harbor_gate' ? '水门' : '城门'}`,
          position: roundPt(gp),
          angle: computeOutwardNormalAngle(gp, edgePrev, edgeNext, ringCenterPt, isOrth),
          anchorId: anchor.id,
          kind: gateKind,
        });
      }

      // Imperial grid E-W symmetry invariant: align opposing West/East gates onto unified horizontal axes
      // so 东西长安大道 & every off-axis imperial avenue cross 朱雀御街 with 0.00u vertical jog!
      if (isOrth) {
        const flatChamfer = Math.min(outerMaxX - outerMinX, outerMaxY - outerMinY) * 0.055;
        const flatMinY = outerMinY + flatChamfer + 8;
        const flatMaxY = outerMaxY - flatChamfer - 8;
        const isWestWallGate = (g: StreetWallGate): boolean =>
          Math.abs(Math.cos(g.angle)) > 0.7 && Math.cos(g.angle) < 0 && g.position[0] < coreCenter[0];
        const isEastWallGate = (g: StreetWallGate): boolean =>
          Math.abs(Math.cos(g.angle)) > 0.7 && Math.cos(g.angle) > 0 && g.position[0] > coreCenter[0];
        const snapSideY = (g: StreetWallGate, newY: number): boolean => {
          const clampedY = r2(clamp(newY, flatMinY, flatMaxY));
          const wallX = isWestWallGate(g) ? r2(outerMinX) : r2(outerMaxX);
          const cand: Vec2 = [wallX, clampedY];
          if (!isSolidSpot(cand, 18)) return false;
          for (const other of gates) {
            if (other === g) continue;
            if (dist(other.position, cand) < 29.5) return false;
          }
          g.position = cand;
          g.angle = isWestWallGate(g) ? Math.PI : 0;
          return true;
        };

        const westGates = gates.filter(isWestWallGate);
        const eastGates = gates.filter(isEastWallGate);

        // 1. Snap any E/W gate within 36u of ceremonial 东西长安大道 axis directly onto impEwAxisY
        for (const g of [...westGates, ...eastGates]) {
          const dy = g.position[1] - impEwAxisY;
          if (Math.abs(dy) <= 36) {
            if (!snapSideY(g, impEwAxisY)) {
              // If another same-side gate already occupies impEwAxisY, step cleanly outside the 36u jog band
              snapSideY(g, impEwAxisY + (dy >= 0 ? 38 : -38));
            }
          }
        }

        // 2. Pair any opposing West & East gates whose |yW - yE| < 36u onto their exact shared Y axis
        for (const wg of westGates) {
          for (const eg of eastGates) {
            const dy = Math.abs(wg.position[1] - eg.position[1]);
            if (dy > 0.05 && dy < 36) {
              const sharedY = r2(clamp((wg.position[1] + eg.position[1]) * 0.5, flatMinY, flatMaxY));
              const targetY = Math.abs(sharedY - impEwAxisY) < 36 ? impEwAxisY : sharedY;
              const origW = wg.position;
              const origE = eg.position;
              const okW = snapSideY(wg, targetY);
              const okE = snapSideY(eg, targetY);
              if (!okW || !okE) {
                wg.position = origW;
                eg.position = origE;
                // Fallback: snap whichever side can move onto the other's exact Y
                if (!snapSideY(eg, wg.position[1])) {
                  snapSideY(wg, eg.position[1]);
                }
              }
            }
          }
        }
      }

      const allCardinals: ReadonlyArray<{ name: string; angle: number; edge: 'north' | 'east' | 'south' | 'west' }> = [
        { name: '北门', angle: -Math.PI * 0.5, edge: 'north' },
        { name: '东门', angle: 0, edge: 'east' },
        { name: '南门', angle: Math.PI * 0.5, edge: 'south' },
        { name: '西门', angle: Math.PI, edge: 'west' },
      ];
      const cardinalSpecs = allCardinals.filter(
        (cs) =>
          !(
            isHarborCity &&
            (cs.edge === harborSeaEdge ||
              (effectiveSeaAngle !== undefined && angularDiffDegLocal(cs.angle, effectiveSeaAngle) <= 55))
          ),
      );
      for (const cs of cardinalSpecs) {
        const probeX = isOrth
          ? cs.angle === 0
            ? outerMaxX
            : cs.angle === Math.PI
              ? outerMinX
              : coreCenter[0]
          : coreCenter[0] + Math.cos(cs.angle) * rx;
        const probeY = isOrth
          ? cs.angle === -Math.PI * 0.5
            ? outerMinY
            : cs.angle === Math.PI * 0.5
              ? outerMaxY
              : impEwAxisY
          : coreCenter[1] + Math.sin(cs.angle) * ry;
        let gp: Vec2 | null = null;
        let normAng = cs.angle;
        if (isOrth) {
          const exactPt: Vec2 = [r2(probeX), r2(probeY)];
          if (isSolidSpot(exactPt, 24)) {
            gp = exactPt;
            normAng = cs.angle;
          }
        }
        if (!gp) {
          let bestIdx = -1;
          let bestD = Infinity;
          for (let i = 0; i < openRing.length; i += 1) {
            const p = openRing[i];
            if (!isSolidSpot(p, 30)) continue;
            const d = dist(p, [probeX, probeY]);
            if (d < bestD && d < Math.max(rx, ry) * 0.55) {
              bestD = d;
              bestIdx = i;
            }
          }
          if (bestIdx < 0) continue;
          gp = openRing[bestIdx];
          const prev = openRing[(bestIdx - 1 + openRing.length) % openRing.length];
          const next = openRing[(bestIdx + 1) % openRing.length];
          normAng = computeOutwardNormalAngle(gp, prev, next, ringCenterPt, isOrth);
        }
        // On imperial_grid, ceremonial N/S/E/W axial gates MUST open unless an anchor gate is literally within MIN_GATE_GAP (29u)!
        const minCardSep = isOrth ? 29.5 : 92;
        if (gates.some((g) => dist(g.position, gp!) < minCardSep)) continue;
        // Never place a cardinal gate pointing straight into nearby water (prevents harbor/river ghost gates!)
        const outTest: Vec2 = [gp[0] + Math.cos(normAng) * 26, gp[1] + Math.sin(normAng) * 26];
        if (pointInAnyWater(outTest[0], outTest[1], water.waterCaches, 4)) continue;
        gates.push({
          id: `gate-card-${cs.name}`,
          name: cs.name,
          position: roundPt(gp),
          angle: normAng,
          kind: 'gate',
        });
      }
    } else if (isOrth) {
      // Imperial grid inner/palace ring: place strictly aligned N/S/E/W ceremonial gates AT exact axis coordinates
      // (0.00u offset from st-imp-axis-ns & st-imp-axis-ew so axial boulevards NEVER get chopped at inner gates!)
      const ob = bboxOfPts(openRing);
      const specs: Array<{ name: string; pos: Vec2; angle: number }> = [
        { name: r === ringCount - 1 ? '宫北门' : '内北门', pos: [r2(coreCenter[0]), r2(ob.minY)], angle: -Math.PI * 0.5 },
        { name: r === ringCount - 1 ? '宫东门' : '内东门', pos: [r2(ob.maxX), impEwAxisY], angle: 0 },
        { name: r === ringCount - 1 ? '宫南门' : '内南门', pos: [r2(coreCenter[0]), r2(ob.maxY)], angle: Math.PI * 0.5 },
        { name: r === ringCount - 1 ? '宫西门' : '内西门', pos: [r2(ob.minX), impEwAxisY], angle: Math.PI },
      ];
      for (let gi = 0; gi < specs.length; gi += 1) {
        const { name, pos, angle } = specs[gi];
        if (!isSolidSpot(pos, 24)) continue;
        gates.push({
          id: `gate-r${r}-${gi}`,
          name,
          position: pos,
          angle,
          kind: 'gate',
        });
      }
    }
    // Non-imperial inner/palace gates are opened strictly where real arterials traverse in enforceWallRoadContract!

    if (r === 0 && gates.length === 0) {
      for (let i = 0; i < openRing.length; i += 1) {
        const p = openRing[i];
        if (isSolidSpot(p, 28)) {
          const prev = openRing[(i - 1 + openRing.length) % openRing.length];
          const next = openRing[(i + 1) % openRing.length];
          gates.push({
            id: `gate-r${r}-fb`,
            name: `${labelMap[role]}门`,
            position: roundPt(p),
            angle: computeOutwardNormalAngle(p, prev, next, ringCenterPt, isOrth),
            kind: 'gate',
          });
          break;
        }
      }
    }

    walls.push({
      outerRing: ringPts,
      gates,
      thickness,
      ringRole: role,
      label: labelMap[role],
      ...(hasMoat ? { hasMoat: true, moatInnerRing, moatOuterRing } : {}),
      bastions,
      ...(clipped.segments.length > 0 ? { segments: clipped.segments } : {}),
      ...(clipped.towers.length > 0 ? { watergateTowers: clipped.towers } : {}),
    });
  }

  return {
    walls,
    urbanBoundaryRing: walls[0].outerRing,
    wallSegCaches: buildWallSegCaches(walls, patrolBufferU),
    patrolBufferU,
  };
}

/* -------------------------------------------------------------------------- */
/* 5b. Step 2b — Contiguous 6-Archetype Urban Zone Spatial Planner            */
/* -------------------------------------------------------------------------- */

interface CityZoneSeed {
  id: string;
  name?: string;
  archetype: CityUrbanZoneArchetype;
  center: Vec2;
  weight: number;
  bankSign?: number;
}

interface CityZonePlan {
  seeds: CityZoneSeed[];
  state?: ZoneResolveState;
  resolveZoneAt(x: number, y: number): {
    archetype: CityUrbanZoneArchetype;
    seedId: string;
    districtName?: string;
  };
}

interface ZoneResolveState {
  palaceWall: PolyCache | null;
  innerWall: PolyCache | null;
  isHarbor: boolean;
  harborCoast: readonly Vec2[] | undefined;
  harborMinX: number;
  harborMaxX: number;
  harborMinY: number;
  harborMaxY: number;
  harborSeaEdge: 'north' | 'east' | 'south' | 'west';
  cx0: number;
  cy0: number;
  rx: number;
  ry: number;
  noise: ReturnType<typeof createSimplex2D>;
  riverHoriz: boolean;
  riverXs: Float64Array | null;
  riverYs: Float64Array | null;
  riverLen: number;
  checkCoreMask: boolean;
  checkPalMask: boolean;
  palCx: number;
  palCy: number;
  palMaxDistSq: number;
  hubX0: number;
  hubY0: number;
  hubCoreRadSq: number;
  nSeeds: number;
  seedCx: Float64Array;
  seedCy: Float64Array;
  seedInvWSq: Float64Array;
  seedBank: Int8Array;
  seedIsRoyal: Uint8Array;
  seedIsOuterOnly: Uint8Array;
  seedResults: Array<{ archetype: CityUrbanZoneArchetype; seedId: string; districtName?: string }>;
  royalResult: { archetype: CityUrbanZoneArchetype; seedId: string; districtName?: string };
  cmResult: { archetype: CityUrbanZoneArchetype; seedId: string; districtName?: string } | null;
  wsResult: { archetype: CityUrbanZoneArchetype; seedId: string; districtName?: string } | null;
}

function zoneRiverBankSign(z: ZoneResolveState, x: number, y: number): number {
  const rxs = z.riverXs;
  const rys = z.riverYs;
  const n = z.riverLen;
  if (!z.riverHoriz || !rxs || !rys || n === 0) return 0;
  let ry: number;
  if (x <= rxs[0]) {
    ry = rys[0];
  } else if (x >= rxs[n - 1]) {
    ry = rys[n - 1];
  } else {
    let lo = 0;
    let hi = n - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (rxs[mid] <= x) lo = mid;
      else hi = mid;
    }
    ry = x - rxs[lo] <= rxs[hi] - x ? rys[lo] : rys[hi];
  }
  return y >= ry ? 1 : -1;
}

function resolveZoneAtState(
  z: ZoneResolveState,
  x: number,
  y: number,
): { archetype: CityUrbanZoneArchetype; seedId: string; districtName?: string } {
  if (z.palaceWall && pointInPolyCache(x, y, z.palaceWall)) {
    return z.royalResult;
  }

  if (
    z.isHarbor &&
    z.harborCoast &&
    z.harborCoast.length >= 2 &&
    x >= z.harborMinX - 46 &&
    x <= z.harborMaxX + 46 &&
    y >= z.harborMinY - 46 &&
    y <= z.harborMaxY + 46
  ) {
    const dCoast = minDistToPolylineXY(x, y, z.harborCoast);
    if (dCoast < 46) {
      const isVert = z.harborSeaEdge === 'east' || z.harborSeaEdge === 'west';
      const nearMid = isVert ? Math.abs(y - z.cy0) < z.ry * 0.36 : Math.abs(x - z.cx0) < z.rx * 0.36;
      if (z.cmResult && nearMid) return z.cmResult;
      if (z.wsResult) return z.wsResult;
    }
  }

  const sx = x * 0.0045;
  const sy = y * 0.0045;
  const wx = x + z.noise.noise2D(sx, sy) * 20;
  const wy = y + z.noise.noise2D(sx + 31.7, sy - 17.3) * 20;
  const ptBank = z.riverHoriz ? zoneRiverBankSign(z, x, y) : 0;
  const checkCoreMask = z.checkCoreMask;
  let inCoreState = checkCoreMask ? -1 : 0; // -1 = lazy-unevaluated, 0 = false, 1 = true
  const outsidePalMax =
    z.checkPalMask && (x - z.palCx) * (x - z.palCx) + (y - z.palCy) * (y - z.palCy) > z.palMaxDistSq;

  const nSeeds = z.nSeeds;
  const seedCx = z.seedCx;
  const seedCy = z.seedCy;
  const seedInvWSq = z.seedInvWSq;
  const seedBank = z.seedBank;
  const seedIsRoyal = z.seedIsRoyal;
  const seedIsOuterOnly = z.seedIsOuterOnly;
  const riverHoriz = z.riverHoriz;
  let bestIdx = 0;
  let bestScore = Infinity;
  let bestScoreSq = Infinity;
  let bestScoreDirty = false;
  for (let i = 0; i < nSeeds; i += 1) {
    if (outsidePalMax && seedIsRoyal[i] === 1) continue;
    const isOuterOnly = seedIsOuterOnly[i] === 1;
    if (isOuterOnly && inCoreState === 1) continue;
    const crossBank = riverHoriz && ptBank !== 0 && seedBank[i] !== 0 && seedBank[i] !== ptBank;
    if (crossBank) {
      if (bestScoreSq <= 21025) continue;
      if (bestScoreDirty) {
        bestScore = Math.sqrt(bestScoreSq);
        bestScoreDirty = false;
      }
    }
    const ddx = wx - seedCx[i];
    const ddy = wy - seedCy[i];
    const dSq = (ddx * ddx + ddy * ddy) * seedInvWSq[i];
    if (!crossBank) {
      if (dSq >= bestScoreSq) continue;
      if (isOuterOnly && inCoreState === -1) {
        const isIn =
          z.innerWall !== null
            ? pointInPolyCache(x, y, z.innerWall)
            : (x - z.hubX0) * (x - z.hubX0) + (y - z.hubY0) * (y - z.hubY0) < z.hubCoreRadSq;
        inCoreState = isIn ? 1 : 0;
        if (isIn) continue;
      }
      bestScoreSq = dSq;
      bestScoreDirty = true;
      bestIdx = i;
    } else {
      const rem = bestScore - 145;
      if (dSq >= rem * rem) continue;
      const d = Math.sqrt(dSq) + 145;
      if (d < bestScore) {
        if (isOuterOnly && inCoreState === -1) {
          const isIn =
            z.innerWall !== null
              ? pointInPolyCache(x, y, z.innerWall)
              : (x - z.hubX0) * (x - z.hubX0) + (y - z.hubY0) * (y - z.hubY0) < z.hubCoreRadSq;
          inCoreState = isIn ? 1 : 0;
          if (isIn) continue;
        }
        bestScore = d;
        bestScoreSq = d * d;
        bestScoreDirty = false;
        bestIdx = i;
      }
    }
  }
  return z.seedResults[bestIdx];
}

function buildCityZonePlan(
  coreCenter: Vec2,
  config: ResolvedCityConfig,
  water: WaterBuildResult,
  walls: readonly StreetWallRing[],
  urbanBoundaryRing: readonly Vec2[],
  seed: string,
): CityZonePlan {
  const bc = buildPolyCache(urbanBoundaryRing);
  const cx0 = bc.cx;
  const cy0 = bc.cy;
  const rx = Math.max(80, (bc.maxX - bc.minX) * 0.44);
  const ry = Math.max(60, (bc.maxY - bc.minY) * 0.44);
  const palaceWall = walls.length >= 2 ? buildPolyCache(walls[walls.length - 1].outerRing) : null;
  const innerWall = walls.length >= 2 ? buildPolyCache(walls[1].outerRing) : null;
  const hubPt: Vec2 = palaceWall ? [palaceWall.cx, palaceWall.cy] : coreCenter;
  const noise = createSimplex2D(FastXoshiroPrng.fromSeed(`${seed}:zone-warp`));

  // Main river horizontal bank classifier (+1 south of river, -1 north of river, 0 none)
  const mainRiver = water.riverCenterlines[0];
  let riverHoriz = false;
  if (mainRiver && mainRiver.length >= 2 && !water.harborPoly) {
    const xs = mainRiver.map((p) => p[0]);
    const ys = mainRiver.map((p) => p[1]);
    riverHoriz = Math.max(...xs) - Math.min(...xs) > (Math.max(...ys) - Math.min(...ys)) * 1.25;
  }
  let riverXs: Float64Array | null = null;
  let riverYs: Float64Array | null = null;
  let riverLen = 0;
  if (riverHoriz && mainRiver && mainRiver.length >= 2) {
    const pairs: Array<{ x: number; y: number; orig: number }> = [];
    for (let i = 0; i < mainRiver.length; i += 1) {
      pairs.push({ x: mainRiver[i][0], y: mainRiver[i][1], orig: i });
    }
    pairs.sort((a, b) => (a.x !== b.x ? a.x - b.x : a.orig - b.orig));
    const ux: number[] = [];
    const uy: number[] = [];
    for (let i = 0; i < pairs.length; i += 1) {
      if (i > 0 && pairs[i].x === pairs[i - 1].x) continue;
      ux.push(pairs[i].x);
      uy.push(pairs[i].y);
    }
    riverLen = ux.length;
    riverXs = new Float64Array(riverLen);
    riverYs = new Float64Array(riverLen);
    for (let i = 0; i < riverLen; i += 1) {
      riverXs[i] = ux[i];
      riverYs[i] = uy[i];
    }
  }
  const riverYAt = (x: number): number => {
    if (!riverHoriz || !riverXs || !riverYs || riverLen === 0) return cy0;
    if (x <= riverXs[0]) return riverYs[0];
    if (x >= riverXs[riverLen - 1]) return riverYs[riverLen - 1];
    let lo = 0;
    let hi = riverLen - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (riverXs[mid] <= x) lo = mid;
      else hi = mid;
    }
    return x - riverXs[lo] <= riverXs[hi] - x ? riverYs[lo] : riverYs[hi];
  };
  const bankSignAt = (x: number, y: number): number => {
    if (!riverHoriz) return 0;
    return y >= riverYAt(x) ? 1 : -1;
  };

  const snapDryInside = (tx: number, ty: number): Vec2 => {
    if (pointInPolyCache(tx, ty, bc) && !pointInAnyWater(tx, ty, water.waterCaches, 14)) {
      return [r2(tx), r2(ty)];
    }
    for (const rad of [18, 38, 64, 96, 134, 180]) {
      for (let k = 0; k < 16; k += 1) {
        const a = (k / 16) * Math.PI * 2;
        const px = tx + Math.cos(a) * rad;
        const py = ty + Math.sin(a) * rad;
        if (pointInPolyCache(px, py, bc) && !pointInAnyWater(px, py, water.waterCaches, 14)) {
          return [r2(px), r2(py)];
        }
      }
    }
    return [r2(cx0), r2(cy0)];
  };

  const hasOpenWater = water.waterCaches.length > 0;
  const rawDistrictList =
    config.districts.length >= 4
      ? config.districts
      : config.isFortress
        ? FORTRESS_DISTRICTS
        : DEFAULT_DISTRICTS_BY_MORPH[config.morphology];
  const districtList = sanitizeDryDistrictNames(rawDistrictList, hasOpenWater, config.districts.length >= 4);

  const seeds: CityZoneSeed[] = [];
  const usedArchetypes = new Set<CityUrbanZoneArchetype>();
  const isHarbor = water.harborPoly !== undefined;
  const seaDir = water.harborSeaDir ?? [0, 1];
  const seaEdge = water.harborSeaEdge ?? 'south';

  const defaultAnchorForArchetype = (
    arch: CityUrbanZoneArchetype,
    name: string | undefined,
    idx: number,
  ): Vec2 => {
    const label = name ?? '';
    const hasN = /北|玄武/.test(label);
    const hasS = /南|朱雀/.test(label);
    const hasE = /东|青龙/.test(label);
    const hasW = /西|白虎/.test(label);
    const dirN = hasN && !hasS;
    const dirS = hasS && !hasN;
    const dirE = hasE && !hasW;
    const dirW = hasW && !hasE;

    // 1. Explicit directional overrides first (strictly preserves 东/西/南/北 semantics!)
    if (dirN || dirS || dirE || dirW) {
      let fx = dirE ? 0.66 : dirW ? -0.66 : (idx % 2 === 0 ? 0.16 : -0.16);
      let fy = dirS ? 0.64 : dirN ? -0.64 : (arch === 'slum_tenement' ? 0.34 : arch === 'noble_wealthy' ? -0.32 : 0.08);
      if (isHarbor && dirS) fy = 0.25;
      if (arch === 'slum_tenement') {
        fx = dirE ? 0.72 : dirW ? -0.72 : (fx >= 0 ? 0.42 : -0.42);
        fy = dirN ? -0.68 : isHarbor ? 0.18 : 0.70;
      } else if (arch === 'noble_wealthy') {
        fx = dirE ? 0.64 : dirW ? -0.64 : -0.56;
        fy = dirS ? 0.56 : -0.56;
      }
      return snapDryInside(cx0 + fx * rx, cy0 + fy * ry);
    }

    // 2. Archetype natural urban geography
    switch (arch) {
      case 'royal_civic':
        return snapDryInside(hubPt[0], hubPt[1]);
      case 'noble_wealthy':
        return snapDryInside(
          cx0 + (isHarbor ? 0.72 : -0.68) * rx,
          cy0 - (isHarbor ? 0.52 : 0.56) * ry,
        );
      case 'commercial_bustling':
        return snapDryInside(
          cx0 + (isHarbor ? 0.04 : 0.54) * rx,
          cy0 + (isHarbor ? 0.04 : riverHoriz ? -0.04 : 0.06) * ry,
        );
      case 'workshop_harbor':
        if (isHarbor && water.harborCoastline && water.harborCoastline.length > 4) {
          const midCoast = water.harborCoastline[Math.floor(water.harborCoastline.length * 0.32)];
          return snapDryInside(midCoast[0] - seaDir[0] * 42, midCoast[1] - seaDir[1] * 42);
        }
        if (riverHoriz) {
          const wx = cx0 - rx * 0.36;
          const sy = Math.min(cy0 + ry * 0.72, riverYAt(wx) + 42);
          return snapDryInside(wx, sy);
        }
        return snapDryInside(cx0 - rx * 0.60, cy0 + ry * 0.12);
      case 'slum_tenement':
        return snapDryInside(
          cx0 + (isHarbor ? -0.66 : 0.44) * rx,
          cy0 + (isHarbor ? 0.16 : 0.66) * ry,
        );
      case 'residential_middle': {
        const slots: ReadonlyArray<[number, number]> = isHarbor
          ? [
              [0.0, -0.56],
              [-0.44, -0.34],
              [0.54, 0.12],
            ]
          : [
              [0.02, -0.66],
              [-0.62, 0.12],
              [-0.08, 0.58],
              [0.58, -0.44],
            ];
        const slot = slots[idx % slots.length];
        return snapDryInside(cx0 + slot[0] * rx, cy0 + slot[1] * ry);
      }
    }
  };

  const weightByArch: Record<CityUrbanZoneArchetype, number> = {
    royal_civic: 1.04,
    noble_wealthy: isHarbor ? 1.18 : 1.12,
    commercial_bustling: 1.12,
    workshop_harbor: 1.04,
    slum_tenement: isHarbor ? 0.44 : 0.56,
    residential_middle: 1.08,
  };

  const dirSlotCounts = new Map<string, number>();
  const dirOffsets = [0, -0.34, 0.34, -0.58, 0.58];
  const parseSeedDir = (label: string | undefined) => {
    const s = label ?? '';
    const hasN = /北|玄武/.test(s);
    const hasS = /南|朱雀/.test(s);
    const hasE = /东|青龙/.test(s);
    const hasW = /西|白虎/.test(s);
    return {
      n: hasN && !hasS,
      s: hasS && !hasN,
      e: hasE && !hasW,
      w: hasW && !hasE,
    };
  };

  let resSlot = 0;
  for (let i = 0; i < Math.min(districtList.length, 10); i += 1) {
    const name = districtList[i];
    let arch: CityUrbanZoneArchetype =
      config.districtZones[name] ?? inferUrbanZoneArchetype(name);
    if (config.isFortress && arch === 'noble_wealthy') {
      arch = 'royal_civic';
    }
    let center = defaultAnchorForArchetype(
      arch,
      name,
      arch === 'residential_middle' ? resSlot++ : i,
    );
    // Stagger multiple districts sharing a compass direction so they never stack on identical coordinates
    const dRule = parseSeedDir(name);
    const dKey = `${dRule.n ? 'N' : ''}${dRule.s ? 'S' : ''}${dRule.e ? 'E' : ''}${dRule.w ? 'W' : ''}`;
    if (dKey) {
      const slot = dirSlotCounts.get(dKey) ?? 0;
      dirSlotCounts.set(dKey, slot + 1);
      if (slot > 0) {
        const spread = dirOffsets[slot % dirOffsets.length];
        const ox = dRule.e || dRule.w ? 0 : spread * rx * 0.75;
        const oy = dRule.n || dRule.s ? 0 : spread * ry * 0.75;
        center = snapDryInside(center[0] + ox, center[1] + oy);
      }
    }
    seeds.push({
      id: `zseed-${i}`,
      name,
      archetype: arch,
      center,
      weight: weightByArch[arch],
      bankSign: bankSignAt(center[0], center[1]),
    });
    usedArchetypes.add(arch);
  }

  // Ensure every non-village city naturally exhibits all major urban archetypes (fortresses omit noble_wealthy villas!)
  const requiredArchetypes: CityUrbanZoneArchetype[] = config.isFortress
    ? [
        'royal_civic',
        'commercial_bustling',
        'workshop_harbor',
        'slum_tenement',
        'residential_middle',
      ]
    : [
        'royal_civic',
        'noble_wealthy',
        'commercial_bustling',
        'workshop_harbor',
        'slum_tenement',
        'residential_middle',
      ];
  for (const arch of requiredArchetypes) {
    if (usedArchetypes.has(arch)) continue;
    const center = defaultAnchorForArchetype(arch, undefined, seeds.length);
    seeds.push({
      id: `zseed-bg-${arch}`,
      archetype: arch,
      center,
      weight: weightByArch[arch] * 0.96,
      bankSign: bankSignAt(center[0], center[1]),
    });
    usedArchetypes.add(arch);
  }

  // Add a second residential_middle fabric seed if city only has one, so middle housing forms rich urban glue
  const resCount = seeds.filter((s) => s.archetype === 'residential_middle').length;
  if (resCount < 2) {
    const c2 = defaultAnchorForArchetype('residential_middle', undefined, resSlot + 1);
    seeds.push({
      id: 'zseed-bg-res2',
      archetype: 'residential_middle',
      center: c2,
      weight: 1.04,
      bankSign: bankSignAt(c2[0], c2[1]),
    });
  }
  // On horizontal river cities, ensure the south bank always includes middle residential fabric alongside slums & workshops
  if (riverHoriz && !seeds.some((s) => s.archetype === 'residential_middle' && s.bankSign === 1)) {
    const sx = cx0 - rx * 0.08;
    const sy = Math.min(cy0 + ry * 0.72, riverYAt(sx) + 46);
    const sc = snapDryInside(sx, sy);
    seeds.push({
      id: 'zseed-bg-res-south',
      archetype: 'residential_middle',
      center: sc,
      weight: 1.06,
      bankSign: bankSignAt(sc[0], sc[1]),
    });
  }

  // Pairwise seed repulsion (>= 80u separation on dry land, preserving compass hemisphere & riverbank!)
  const minSeedSep = clamp(Math.min(rx, ry) * 0.34, 78, 122);
  const seedDirs = seeds.map((s) => parseSeedDir(s.name));
  for (let iter = 0; iter < 16; iter += 1) {
    let moved = false;
    for (let i = 0; i < seeds.length; i += 1) {
      const si = seeds[i];
      if (si.archetype === 'royal_civic' && i === 0) continue;
      let fx = 0;
      let fy = 0;
      for (let j = 0; j < seeds.length; j += 1) {
        if (i === j) continue;
        const sj = seeds[j];
        let dx = si.center[0] - sj.center[0];
        let dy = si.center[1] - sj.center[1];
        const d = Math.hypot(dx, dy);
        if (d >= minSeedSep) continue;
        if (d < 1e-3) {
          const ang = (i * 2.39996 + iter * 0.7) % (Math.PI * 2);
          dx = Math.cos(ang);
          dy = Math.sin(ang);
        } else {
          dx /= d;
          dy /= d;
        }
        const push = (minSeedSep - d) * 0.42;
        fx += dx * push;
        fy += dy * push;
      }
      if (Math.hypot(fx, fy) < 0.8) continue;
      const nx = si.center[0] + clamp(fx, -28, 28);
      const ny = si.center[1] + clamp(fy, -28, 28);
      const sd = seedDirs[i];
      if (sd.e && nx <= cx0 + 18) continue;
      if (sd.w && nx >= cx0 - 18) continue;
      if (sd.n && ny >= cy0 - 18) continue;
      if (sd.s && ny <= cy0 + 18) continue;
      if (riverHoriz && si.bankSign && bankSignAt(nx, ny) !== si.bankSign) continue;
      if (
        pointInPolyCache(nx, ny, bc) &&
        minDistToOpenRing(nx, ny, bc.open) >= 22 &&
        !pointInAnyWater(nx, ny, water.waterCaches, 15)
      ) {
        si.center = [r2(nx), r2(ny)];
        moved = true;
      }
    }
    if (!moved) break;
  }

  const harborCoast = water.harborCoastline;
  const cachedRoyalSeed = seeds.find((s) => s.archetype === 'royal_civic');
  const cachedWsSeed = seeds.find((s) => s.archetype === 'workshop_harbor');
  const cachedCmSeed = seeds.find((s) => s.archetype === 'commercial_bustling');
  const palMaxDistSq = Math.max(rx, ry) * 0.56 * (Math.max(rx, ry) * 0.56);
  const hubCoreRadSq = Math.min(rx, ry) * 0.48 * (Math.min(rx, ry) * 0.48);
  const hasMultiSeeds = seeds.length >= 4;
  const nSeeds = seeds.length;
  const seedCx = new Float64Array(nSeeds);
  const seedCy = new Float64Array(nSeeds);
  const seedInvW = new Float64Array(nSeeds);
  const seedInvWSq = new Float64Array(nSeeds);
  const seedBank = new Int8Array(nSeeds);
  const seedIsRoyal = new Uint8Array(nSeeds);
  const seedIsOuterOnly = new Uint8Array(nSeeds);
  const seedResults: Array<{ archetype: CityUrbanZoneArchetype; seedId: string; districtName?: string }> = [];
  // Order non-outer-only seeds before outer-only seeds so lazy innerWall checks trigger only when an outer seed actually beats every inner seed!
  const orderedSeeds: CityZoneSeed[] = [];
  for (let i = 0; i < nSeeds; i += 1) {
    const s = seeds[i];
    if (s.archetype !== 'noble_wealthy' && s.archetype !== 'slum_tenement') orderedSeeds.push(s);
  }
  for (let i = 0; i < nSeeds; i += 1) {
    const s = seeds[i];
    if (s.archetype === 'noble_wealthy' || s.archetype === 'slum_tenement') orderedSeeds.push(s);
  }
  let hasOuterOnlySeed = false;
  for (let i = 0; i < nSeeds; i += 1) {
    const s = orderedSeeds[i];
    seedCx[i] = s.center[0];
    seedCy[i] = s.center[1];
    const iw = 1 / s.weight;
    seedInvW[i] = iw;
    seedInvWSq[i] = iw * iw;
    seedBank[i] = s.bankSign ?? 0;
    if (s.archetype === 'royal_civic') seedIsRoyal[i] = 1;
    if (s.archetype === 'noble_wealthy' || s.archetype === 'slum_tenement') {
      seedIsOuterOnly[i] = 1;
      hasOuterOnlySeed = true;
    }
    seedResults.push({ archetype: s.archetype, seedId: s.id, districtName: s.name });
  }
  const royalResult = {
    archetype: 'royal_civic' as CityUrbanZoneArchetype,
    seedId: cachedRoyalSeed?.id ?? 'zseed-royal',
    districtName: cachedRoyalSeed?.name,
  };
  const cmResult = cachedCmSeed
    ? { archetype: 'commercial_bustling' as CityUrbanZoneArchetype, seedId: cachedCmSeed.id, districtName: cachedCmSeed.name }
    : null;
  const wsResult = cachedWsSeed
    ? { archetype: 'workshop_harbor' as CityUrbanZoneArchetype, seedId: cachedWsSeed.id, districtName: cachedWsSeed.name }
    : null;
  const checkCoreMask = hasMultiSeeds && hasOuterOnlySeed;
  const checkPalMask = palaceWall !== null && hasMultiSeeds;
  const palCx = palaceWall ? palaceWall.cx : 0;
  const palCy = palaceWall ? palaceWall.cy : 0;
  const hubX0 = hubPt[0];
  const hubY0 = hubPt[1];

  let harborMinX = Infinity;
  let harborMaxX = -Infinity;
  let harborMinY = Infinity;
  let harborMaxY = -Infinity;
  if (harborCoast && harborCoast.length > 0) {
    for (let i = 0; i < harborCoast.length; i += 1) {
      const hx = harborCoast[i][0];
      const hy = harborCoast[i][1];
      if (hx < harborMinX) harborMinX = hx;
      if (hx > harborMaxX) harborMaxX = hx;
      if (hy < harborMinY) harborMinY = hy;
      if (hy > harborMaxY) harborMaxY = hy;
    }
  }
  const zoneState: ZoneResolveState = {
    palaceWall,
    innerWall,
    isHarbor,
    harborCoast,
    harborMinX,
    harborMaxX,
    harborMinY,
    harborMaxY,
    harborSeaEdge: seaEdge,
    cx0,
    cy0,
    rx,
    ry,
    noise,
    riverHoriz,
    riverXs,
    riverYs,
    riverLen,
    checkCoreMask,
    checkPalMask,
    palCx,
    palCy,
    palMaxDistSq,
    hubX0,
    hubY0,
    hubCoreRadSq,
    nSeeds,
    seedCx,
    seedCy,
    seedInvWSq,
    seedBank,
    seedIsRoyal,
    seedIsOuterOnly,
    seedResults,
    royalResult,
    cmResult,
    wsResult,
  };
  const resolveZoneAt = (
    x: number,
    y: number,
  ): { archetype: CityUrbanZoneArchetype; seedId: string; districtName?: string } => resolveZoneAtState(zoneState, x, y);

  return { seeds, state: zoneState, resolveZoneAt };
}

/* -------------------------------------------------------------------------- */
/* 6. Step 3 — Gate-to-Core Staggered T/Y Arterials + Bridges + External Roads*/
/* -------------------------------------------------------------------------- */

function buildCurvedArterial(
  a: Vec2,
  b: Vec2,
  orthogonal: boolean,
  bendAmt: number,
  rng: Prng,
): Vec2[] {
  if (orthogonal) {
    return [roundPt(a), roundPt(b)];
  }
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len = Math.max(1e-6, Math.hypot(dx, dy));
  const nx = -dy / len;
  const ny = dx / len;
  const sign = rng.chance(0.5) ? 1 : -1;
  const mid1: Vec2 = [
    a[0] + dx * 0.34 + nx * bendAmt * sign,
    a[1] + dy * 0.34 + ny * bendAmt * sign,
  ];
  const mid2: Vec2 = [
    a[0] + dx * 0.68 + nx * bendAmt * 0.55 * sign,
    a[1] + dy * 0.68 + ny * bendAmt * 0.55 * sign,
  ];
  return chaikinSmoothOpen([a, mid1, mid2, b], 1).map(roundPt);
}

function gateNormals(
  gate: StreetWallGate,
  ringCenter: Vec2,
  orthogonal: boolean,
): { out: Vec2; inn: Vec2 } {
  let nx = Math.cos(gate.angle);
  let ny = Math.sin(gate.angle);
  if ((gate.position[0] - ringCenter[0]) * nx + (gate.position[1] - ringCenter[1]) * ny < 0) {
    nx = -nx;
    ny = -ny;
  }
  if (orthogonal) {
    if (Math.abs(nx) >= Math.abs(ny)) {
      nx = Math.sign(nx) || 1;
      ny = 0;
    } else {
      nx = 0;
      ny = Math.sign(ny) || 1;
    }
  }
  return { out: [nx, ny], inn: [-nx, -ny] };
}

/**
 * Walks `pts` segment-by-segment at <= 1.5u resolution:
 * - First checks exact intersection with any quay street centerline; if hit BEFORE water,
 *   truncates STRICTLY AT that quay centerline point (zero overhang past the quay into water!).
 * - Otherwise, if any dense sample enters water (+ margin), truncates strictly BEFORE the water edge.
 */
function truncatePolylineAtQuayOrWater(
  pts: readonly Vec2[],
  quayStreets: readonly StreetSegment[],
  waterCaches: readonly PolyCache[],
  waterMargin: number,
): { points: Vec2[]; hitQuay: boolean; hitWater: boolean } {
  if (pts.length < 2) return { points: pts.slice(), hitQuay: false, hitWater: false };
  const out: Vec2[] = [roundPt(pts[0])];
  for (let i = 1; i < pts.length; i += 1) {
    const a = pts[i - 1];
    const b = pts[i];
    const segLen = dist(a, b);
    if (segLen < 1e-6) continue;

    // 1. Earliest exact intersection with any quay street centerline
    let bestQuayT = Infinity;
    let bestQuayPt: Vec2 | null = null;
    for (const qs of quayStreets) {
      const qp = qs.points;
      for (let k = 1; k < qp.length; k += 1) {
        const hit = segIntersectParams(a[0], a[1], b[0], b[1], qp[k - 1][0], qp[k - 1][1], qp[k][0], qp[k][1]);
        if (hit && hit[0] < bestQuayT && hit[0] > 1e-4) {
          bestQuayT = hit[0];
          bestQuayPt = [a[0] + (b[0] - a[0]) * hit[0], a[1] + (b[1] - a[1]) * hit[0]];
        }
      }
    }

    // 2. Earliest dense water hit along [a, b]
    let bestWaterT = Infinity;
    let lastDryPt: Vec2 = a;
    if (waterCaches.length > 0) {
      const steps = Math.max(2, Math.ceil(segLen / 1.5));
      for (let s = 1; s <= steps; s += 1) {
        const t = s / steps;
        const px = a[0] + (b[0] - a[0]) * t;
        const py = a[1] + (b[1] - a[1]) * t;
        if (pointInAnyWater(px, py, waterCaches, waterMargin)) {
          bestWaterT = t;
          break;
        }
        lastDryPt = [px, py];
      }
    }

    if (bestQuayPt && bestQuayT <= bestWaterT + 0.02) {
      const qp = roundPt(bestQuayPt);
      if (dist(out[out.length - 1], qp) > 0.4) out.push(qp);
      return { points: out, hitQuay: true, hitWater: false };
    }
    if (bestWaterT < Infinity) {
      const dp = roundPt(lastDryPt);
      if (dist(out[out.length - 1], dp) > 0.4) out.push(dp);
      return { points: out, hitQuay: false, hitWater: true };
    }
    out.push(roundPt(b));
  }
  return { points: out, hitQuay: false, hitWater: false };
}

function buildArterialsAndExternalRoads(
  width: number,
  height: number,
  coreCenter: Vec2,
  config: ResolvedCityConfig,
  water: WaterBuildResult,
  walls: readonly StreetWallRing[],
  anchors: readonly BoundaryAnchor[],
  rng: Prng,
): StreetSegment[] {
  const streets: StreetSegment[] = [];
  const mpu = config.metersPerUnit;
  const orthogonal = config.morphology === 'imperial_grid';
  const STUB = 16;

  // 1. Continuous waterfront / riverbank quay streets (trim branch-canal quays strictly inside outerWall so 0 stub pokes into farmland!)
  const outerForQuay = walls[0] ? buildPolyCache(stripClosingDuplicate(walls[0].outerRing)) : null;
  for (const qs of water.quayStreets) {
    if (outerForQuay && (qs.id.startsWith('st-canal-quay-b') || qs.id.startsWith('st-canal-quay-side-'))) {
      const insideRuns = splitPolylineByPredicate(
        qs.points,
        (x, y) => pointInPolyCache(x, y, outerForQuay) && minDistToOpenRing(x, y, outerForQuay.open) >= 6.5,
        2.0,
      );
      insideRuns.forEach((run, ri) => {
        if (polylineLength(run) < 14) return;
        streets.push({ ...qs, id: ri === 0 ? qs.id : `${qs.id}-in${ri}`, points: run });
      });
    } else {
      streets.push(qs);
    }
  }

  // 2. Crisp bridge approach arterials (flush on quay centerlines, 0 stub overshoot!)
  for (let i = 0; i < water.bridgeSpecs.length; i += 1) {
    const bs = water.bridgeSpecs[i];
    streets.push({
      id: `st-bridge-${bs.waterId}-${i}`,
      kind: 'arterial',
      points: [bs.a, bs.spec.position, bs.b],
      width: bs.spec.width,
    });
  }

  // Pre-build staggered hillside/terrace T/Y spine for coastal harbors (ZERO circular roundabout, oriented parallel to sea edge!)
  const seaEdge = water.harborSeaEdge ?? 'south';
  const seaDir = water.harborSeaDir ?? [0, 1];
  const isObliqueCoast = Boolean(water.harborIsOblique);
  const isVertCoast = !isObliqueCoast && (seaEdge === 'east' || seaEdge === 'west');
  let harborHubW: Vec2 | null = null;
  let harborHubE: Vec2 | null = null;
  let harborMidW: Vec2 | null = null;
  let harborMidE: Vec2 | null = null;
  if (water.harborPoly && water.harborCoastline) {
    if (isObliqueCoast) {
      const tx = -seaDir[1];
      const ty = seaDir[0];
      const spX = clamp(coreCenter[0] - seaDir[0] * 14, width * 0.20, width * 0.80);
      const spY = clamp(coreCenter[1] - seaDir[1] * 14, height * 0.20, height * 0.80);
      harborHubW = roundPt([clamp(spX - tx * 84, 70, width - 70), clamp(spY - ty * 84, 70, height - 70)]);
      harborHubE = roundPt([clamp(spX + tx * 84, 70, width - 70), clamp(spY + ty * 84, 70, height - 70)]);
      harborMidW = roundPt([clamp(spX - tx * 24, 70, width - 70), clamp(spY - ty * 24, 70, height - 70)]);
      harborMidE = roundPt([clamp(spX + tx * 24, 70, width - 70), clamp(spY + ty * 24, 70, height - 70)]);
    } else if (isVertCoast) {
      const spineX =
        seaEdge === 'east'
          ? clamp(coreCenter[0] - 12, width * 0.24, width * 0.54)
          : clamp(coreCenter[0] + 12, width * 0.46, width * 0.76);
      harborHubW = roundPt([spineX + 6, coreCenter[1] - 88]);
      harborHubE = roundPt([spineX - 4, coreCenter[1] + 88]);
      harborMidW = roundPt([spineX - 2, coreCenter[1] - 24]);
      harborMidE = roundPt([spineX - 3, coreCenter[1] + 24]);
    } else {
      const spineY =
        seaEdge === 'north'
          ? clamp(coreCenter[1] + 12, height * 0.50, height * 0.76)
          : clamp(coreCenter[1] - 12, height * 0.24, height * 0.50);
      harborHubW = roundPt([coreCenter[0] - 88, spineY + 6]);
      harborHubE = roundPt([coreCenter[0] + 88, spineY - 4]);
      harborMidW = roundPt([coreCenter[0] - 24, spineY - 2]);
      harborMidE = roundPt([coreCenter[0] + 24, spineY - 3]);
    }
    const spinePts = chaikinSmoothOpen([harborHubW, harborMidW, harborMidE, harborHubE], 1).map(roundPt);
    if (!spinePts.some((p) => pointInAnyWater(p[0], p[1], water.waterCaches, 12))) {
      streets.push({
        id: 'st-harbor-terrace-spine',
        kind: 'arterial',
        points: spinePts,
        width: r2(mToUClamped(21.0, mpu, 4.0, 7.2)),
      });
    }
  }

  const outerWall = walls[0];
  if (outerWall) {
    const ringCenter = polygonCentroid(stripClosingDuplicate(outerWall.outerRing));
    const innerHub = walls.length >= 2 ? polygonCentroid(stripClosingDuplicate(walls[walls.length - 1].outerRing)) : coreCenter;

    // Staggered polygonal forecourt junction targets around innerHub (breaks 5+ ray CAD star hubs WITHOUT any circle!)
    const forecourtNodes: Vec2[] = [
      roundPt([innerHub[0] - 54, innerHub[1] + 28]), // SW corner of forecourt
      roundPt([innerHub[0] + 54, innerHub[1] + 28]), // SE corner of forecourt
      roundPt([innerHub[0] - 46, innerHub[1] - 42]), // NW approach
      roundPt([innerHub[0] + 46, innerHub[1] - 42]), // NE approach
    ];
    const nodeHits = new Array<number>(forecourtNodes.length).fill(0);

    let impEwAxisY = r2(coreCenter[1]);
    if (orthogonal) {
      const openOuter = stripClosingDuplicate(outerWall.outerRing);
      const bb = computeBBox(openOuter);
      impEwAxisY = computeImperialEwAxisY(coreCenter[1], (bb[3] - bb[1]) * 0.5);
      // Terminate flush AT the outer wall gates (zero protruding round cap stub past the east moat bridge!)
      const ext = 0;
      streets.push(
        {
          id: 'st-imp-axis-ns',
          kind: 'arterial',
          points: [
            [r2(coreCenter[0]), r2(bb[1] - ext)],
            [r2(coreCenter[0]), r2(bb[3] + ext)],
          ],
          width: r2(mToUClamped(23.0, mpu, 4.4, 8.0)),
        },
        {
          id: 'st-imp-axis-ew',
          kind: 'arterial',
          points: [
            [r2(bb[0] - ext), impEwAxisY],
            [r2(bb[2] + ext), impEwAxisY],
          ],
          width: r2(mToUClamped(21.5, mpu, 4.1, 7.5)),
        },
      );
    }

    for (const gate of outerWall.gates) {
      const { out, inn } = gateNormals(gate, ringCenter, orthogonal);
      const gPt = roundPt(gate.position);
      const matchedAnchor = gate.anchorId ? anchors.find((a) => a.id === gate.anchorId) : undefined;

      // External road / rail: straight perpendicular stub out of the gate, then toward the edge
      const stubOut: Vec2 = roundPt([gPt[0] + out[0] * STUB, gPt[1] + out[1] * STUB]);
      let extTarget: Vec2;
      if (orthogonal) {
        extTarget = out[0] !== 0 ? [out[0] < 0 ? 0 : width, gPt[1]] : [gPt[0], out[1] < 0 ? 0 : height];
      } else if (matchedAnchor) {
        extTarget =
          Array.isArray(matchedAnchor.position) && matchedAnchor.position.length === 2
            ? [clamp(matchedAnchor.position[0], 0, width), clamp(matchedAnchor.position[1], 0, height)]
            : [
                matchedAnchor.edge === 'west' ? 0 : matchedAnchor.edge === 'east' ? width : clamp(matchedAnchor.edgeOffset * width, 0, width),
                matchedAnchor.edge === 'north' ? 0 : matchedAnchor.edge === 'south' ? height : clamp(matchedAnchor.edgeOffset * height, 0, height),
              ];
      } else {
        extTarget = [
          clamp(gPt[0] + out[0] * 220, 0, width),
          clamp(gPt[1] + out[1] * 220, 0, height),
        ];
      }
      if (gate.kind === 'rail_gate') {
        // Ensure external railway exits cleanly outward from the wall without ever slicing across a wall lobe or corner bastion!
        let railWaypoints: Vec2[] = [gPt, stubOut, extTarget];
        if (outerForQuay) {
          const hitsWallBack = (a: Vec2, b: Vec2): boolean => {
            const steps = Math.max(6, Math.ceil(dist(a, b) / 6));
            for (let s = 1; s < steps; s += 1) {
              const t = s / steps;
              const px = a[0] + (b[0] - a[0]) * t;
              const py = a[1] + (b[1] - a[1]) * t;
              if (pointInPolyCache(px, py, outerForQuay) || minDistToOpenRing(px, py, outerForQuay.open) < 9.5) {
                return true;
              }
            }
            return false;
          };
          if (hitsWallBack(stubOut, extTarget)) {
            const farOut: Vec2 = roundPt([
              clamp(gPt[0] + out[0] * 78, 4, width - 4),
              clamp(gPt[1] + out[1] * 78, 4, height - 4),
            ]);
            railWaypoints = [gPt, stubOut, farOut, extTarget];
          }
        }
        const railPts = railWaypoints.map(roundPt);
        streets.push({ id: `st-rail-ext-${gate.id}`, kind: 'rail', points: railPts, width: 4.5 });
        if (water.waterCaches.length > 0) {
          for (let segIdx = 1; segIdx < railPts.length; segIdx += 1) {
            const r0 = railPts[segIdx - 1];
            const r1 = railPts[segIdx];
            const rdx = r1[0] - r0[0];
            const rdy = r1[1] - r0[1];
            const segDist = Math.hypot(rdx, rdy);
            if (segDist < 1) continue;
            const steps = Math.max(8, Math.ceil(segDist / 3));
            const rAngle = Math.atan2(rdy, rdx);
            for (let wi = 0; wi < water.waterFeatures.length; wi += 1) {
              const wf = water.waterFeatures[wi];
              if (wf.kind === 'harbor') continue;
              const wc = water.waterCaches[wi];
              let firstWet: Vec2 | null = null;
              let lastWet: Vec2 | null = null;
              const flushBridge = (): void => {
                if (!firstWet || !lastWet) return;
                wf.bridges = wf.bridges ?? [];
                wf.bridges.push({
                  position: [r2((firstWet[0] + lastWet[0]) * 0.5), r2((firstWet[1] + lastWet[1]) * 0.5)],
                  angle: r2(rAngle),
                  width: 7.4,
                  length: r2(Math.max(28, dist(firstWet, lastWet) + 20)),
                });
                firstWet = null;
                lastWet = null;
              };
              for (let s = 0; s <= steps; s += 1) {
                const t = s / steps;
                const px = r0[0] + rdx * t;
                const py = r0[1] + rdy * t;
                if (pointInPolyCache(px, py, wc)) {
                  if (!firstWet) firstWet = [px, py];
                  lastWet = [px, py];
                } else {
                  flushBridge();
                }
              }
              flushBridge();
            }
          }
        }
      } else {
        const rawExt: Vec2[] = [
          gPt,
          ...buildCurvedArterial(stubOut, extTarget, orthogonal, orthogonal ? 0 : rng.range(10, 24), rng),
        ];
        const extW = matchedAnchor
          ? r2(mToUClamped(20.0, mpu, 3.8, 6.8))
          : r2(mToUClamped(12.0, mpu, 2.4, 4.2));
        const truncExt =
          water.waterCaches.length > 0
            ? truncatePolylineAtQuayOrWater(rawExt, water.quayStreets, water.waterCaches, extW * 0.5 + 3.0)
            : { points: rawExt, hitQuay: false, hitWater: false };
        if (truncExt.points.length >= 2 && polylineLength(truncExt.points) >= 8) {
          streets.push({
            id: `st-ext-${gate.id}`,
            kind: matchedAnchor ? 'arterial' : 'dirt_path',
            points: truncExt.points,
            width: extW,
          });
        }
      }

      // Inward arterial: perpendicular stub into the city, then curving toward the hub
      const stubIn: Vec2 = roundPt([gPt[0] + inn[0] * STUB, gPt[1] + inn[1] * STUB]);
      if (orthogonal) {
        // Strictly orthogonal: route off-axis anchor/rail gates straight to the perpendicular ceremonial axis (0 wall-elbow stubs!)
        const orthArtW = r2(mToUClamped(18.5, mpu, 3.6, 6.4));
        const isHoriz = inn[0] !== 0;
        if (isHoriz) {
          if (Math.abs(gPt[1] - impEwAxisY) < 34) continue; // served directly by st-imp-axis-ew (0 half-grid jog!)
          const endPt: Vec2 = [r2(coreCenter[0]), gPt[1]];
          if (dist(gPt, endPt) >= 20) {
            streets.push({
              id: `st-art-in-${gate.id}`,
              kind: 'arterial',
              points: [gPt, endPt],
              width: orthArtW,
            });
          }
        } else {
          if (Math.abs(gPt[0] - coreCenter[0]) < 34) continue; // served directly by st-imp-axis-ns
          const endPt: Vec2 = [gPt[0], impEwAxisY];
          if (dist(gPt, endPt) >= 20) {
            streets.push({
              id: `st-art-in-${gate.id}`,
              kind: 'arterial',
              points: [gPt, endPt],
              width: orthArtW,
            });
          }
        }
        continue;
      }

      // Route each inward arterial cleanly to a staggered T/Y junction or polygonal forecourt corner (0 circular roundabouts, 0 5+ ray star hubs!)
      let targetPt: Vec2;
      if (water.harborPoly && harborHubW && harborHubE && harborMidW && harborMidE) {
        if (gPt[0] < coreCenter[0] - 90) targetPt = harborHubW;
        else if (gPt[0] > coreCenter[0] + 90) targetPt = harborHubE;
        else targetPt = gPt[0] <= coreCenter[0] ? harborMidW : harborMidE;
      } else {
        let bestIdx = 0;
        let bestCost = Infinity;
        for (let ni = 0; ni < forecourtNodes.length; ni += 1) {
          const cost = dist(gPt, forecourtNodes[ni]) + nodeHits[ni] * 140;
          if (cost < bestCost) {
            bestCost = cost;
            bestIdx = ni;
          }
        }
        nodeHits[bestIdx] += 1;
        targetPt = forecourtNodes[bestIdx];
      }
      const artW = r2(mToUClamped(water.harborPoly ? 19.5 : 20.0, mpu, 3.8, 7.0));
      let rawInward: Vec2[] = [gPt, ...buildCurvedArterial(stubIn, targetPt, false, rng.range(10, 22), rng)];
      if (water.waterCaches.length > 0) {
        // Strictly truncate AT first quay centerline or dry bank (>= halfW + 3u clear of water — ZERO overhanging stubs or bare water crossings!)
        const trunc = truncatePolylineAtQuayOrWater(
          rawInward,
          water.quayStreets,
          water.waterCaches,
          water.harborPoly ? 12 : artW * 0.5 + 3.0,
        );
        rawInward = trunc.points;
      }
      // On multi-ring walled cities, deflect DRY inward arterials cleanly away from inner/middle wall watergate towers
      // (>= 38u) AND extreme oblique crossings (< 30°) so enforceWallRoadContract opens crisp twin-tower gates
      // instead of chopping the avenue into disconnected flat-cut stubs!
      if (walls.length >= 2 && rawInward.length >= 2 && polylineLength(rawInward) >= 12) {
        let deflectPt: Vec2 | null = null;
        let deflectNormal: Vec2 | null = null;
        for (let wi = 1; wi < walls.length && !deflectPt; wi += 1) {
          const iw = walls[wi];
          const towers = iw.watergateTowers ?? [];
          const wLines =
            iw.segments && iw.segments.length > 0 ? iw.segments : [closeRing(stripClosingDuplicate(iw.outerRing))];
          const iwCenter = polygonCentroid(stripClosingDuplicate(iw.outerRing));
          for (let k = 1; k < rawInward.length && !deflectPt; k += 1) {
            const a = rawInward[k - 1];
            const b = rawInward[k];
            const rLen = Math.max(1e-4, dist(a, b));
            const rux = (b[0] - a[0]) / rLen;
            const ruy = (b[1] - a[1]) / rLen;
            for (const line of wLines) {
              for (let m = 1; m < line.length && !deflectPt; m += 1) {
                const wa = line[m - 1];
                const wb = line[m];
                const hit = properCrossPoint(a, b, wa, wb);
                if (!hit) continue;
                const nearTower = towers.some((t) => dist(t, hit) < 34);
                const wLen = Math.max(1e-4, dist(wa, wb));
                let wnx = -(wb[1] - wa[1]) / wLen;
                let wny = (wb[0] - wa[0]) / wLen;
                if ((hit[0] - iwCenter[0]) * wnx + (hit[1] - iwCenter[1]) * wny < 0) {
                  wnx = -wnx;
                  wny = -wny;
                }
                const oblique = Math.abs(rux * wnx + ruy * wny) < 0.52;
                if (!nearTower && !oblique) continue;
                if (!nearTower) {
                  deflectPt = roundPt(hit);
                  deflectNormal = [wnx, wny];
                  break;
                }
                let bestP: Vec2 | null = null;
                let bestN: Vec2 | null = null;
                let bestD = 220;
                for (const sl of wLines) {
                  for (let si = 1; si < sl.length; si += 1) {
                    const sa = sl[si - 1];
                    const sb = sl[si];
                    const segL = Math.max(1e-4, dist(sa, sb));
                    let snx = -(sb[1] - sa[1]) / segL;
                    let sny = (sb[0] - sa[0]) / segL;
                    const steps = Math.max(1, Math.ceil(segL / 6));
                    for (let st = 0; st <= steps; st += 1) {
                      const u = st / steps;
                      const cand: Vec2 = [sa[0] + (sb[0] - sa[0]) * u, sa[1] + (sb[1] - sa[1]) * u];
                      if (towers.some((t) => dist(t, cand) < 38)) continue;
                      if (iw.gates.some((g) => dist(g.position, cand) < 36)) continue;
                      if (pointInAnyWater(cand[0], cand[1], water.waterCaches, 12)) continue;
                      const d = dist(cand, hit);
                      if (d < bestD) {
                        if ((cand[0] - iwCenter[0]) * snx + (cand[1] - iwCenter[1]) * sny < 0) {
                          snx = -snx;
                          sny = -sny;
                        }
                        bestD = d;
                        bestP = roundPt(cand);
                        bestN = [snx, sny];
                      }
                    }
                  }
                }
                if (bestP && bestN) {
                  deflectPt = bestP;
                  deflectNormal = bestN;
                }
              }
            }
          }
        }
        if (deflectPt && deflectNormal) {
          const outStub: Vec2 = roundPt([deflectPt[0] + deflectNormal[0] * 14, deflectPt[1] + deflectNormal[1] * 14]);
          const inStub: Vec2 = roundPt([deflectPt[0] - deflectNormal[0] * 14, deflectPt[1] - deflectNormal[1] * 14]);
          if (
            !pointInAnyWater(outStub[0], outStub[1], water.waterCaches, 8) &&
            !pointInAnyWater(inStub[0], inStub[1], water.waterCaches, 8)
          ) {
            const endPt = rawInward[rawInward.length - 1];
            const leg1 = chaikinSmoothOpen([stubIn, outStub], 1).map(roundPt);
            const leg2 = chaikinSmoothOpen([inStub, endPt], 1).map(roundPt);
            const candidate: Vec2[] = [gPt, ...leg1, deflectPt, ...leg2];
            const reTrunc =
              water.waterCaches.length > 0
                ? truncatePolylineAtQuayOrWater(
                    candidate,
                    water.quayStreets,
                    water.waterCaches,
                    water.harborPoly ? 12 : artW * 0.5 + 3.0,
                  ).points
                : candidate;
            if (reTrunc.length >= 2 && polylineLength(reTrunc) >= 12) {
              rawInward = reTrunc;
            }
          }
        }
      }
      if (rawInward.length >= 2 && polylineLength(rawInward) >= 12) {
        streets.push({ id: `st-art-in-${gate.id}`, kind: 'arterial', points: rawInward, width: artW });
      }
    }
  } else {
    // Unwalled open cities (wallRings === 0) & coastal ports: ALWAYS build L1 arterials & connect every overland anchor to canvas edge (<= 2u)!
    const overlandAnchors = anchors.filter((a) => a.kind === 'road' || a.kind === 'railway');
    const openHubNodes: Vec2[] =
      water.harborPoly && harborHubW && harborHubE && harborMidW && harborMidE
        ? [harborHubW, harborMidW, harborMidE, harborHubE]
        : [
            roundPt([coreCenter[0] - 46, coreCenter[1] - 32]),
            roundPt([coreCenter[0] + 46, coreCenter[1] - 32]),
            roundPt([coreCenter[0] - 46, coreCenter[1] + 32]),
            roundPt([coreCenter[0] + 46, coreCenter[1] + 32]),
          ];
    const openHubHits = new Array<number>(openHubNodes.length).fill(0);
    const artW = r2(mToUClamped(19.5, mpu, 3.8, 6.8));

    let openArtCount = 0;
    for (const anchor of overlandAnchors) {
      const anchorPt: Vec2 = roundPt(
        Array.isArray(anchor.position) && anchor.position.length === 2
          ? [clamp(anchor.position[0], 0, width), clamp(anchor.position[1], 0, height)]
          : [
              anchor.edge === 'west' ? 0 : anchor.edge === 'east' ? width : clamp(anchor.edgeOffset * width, 0, width),
              anchor.edge === 'north' ? 0 : anchor.edge === 'south' ? height : clamp(anchor.edgeOffset * height, 0, height),
            ],
      );
      if (water.harborPoly && pointInPolyCache(anchorPt[0], anchorPt[1], water.harborPoly)) continue;
      let bestIdx = 0;
      let bestCost = Infinity;
      for (let ni = 0; ni < openHubNodes.length; ni += 1) {
        const cost = dist(anchorPt, openHubNodes[ni]) + openHubHits[ni] * 120;
        if (cost < bestCost) {
          bestCost = cost;
          bestIdx = ni;
        }
      }
      openHubHits[bestIdx] += 1;
      const targetPt = openHubNodes[bestIdx];
      const rawLine = buildCurvedArterial(anchorPt, targetPt, orthogonal, orthogonal ? 0 : rng.range(10, 22), rng);
      rawLine[0] = anchorPt;
      const trunc =
        water.waterCaches.length > 0
          ? truncatePolylineAtQuayOrWater(rawLine, water.quayStreets, water.waterCaches, artW * 0.5 + 3.0)
          : { points: rawLine, hitQuay: false, hitWater: false };
      let finalPts: Vec2[] | null =
        trunc.points.length >= 2 && polylineLength(trunc.points) >= 12 ? trunc.points : null;
      if (!finalPts && water.harborPoly) {
        // Anchor sits right along the coastal edge near the bay: step inland opposite seaDir then join hub/quay!
        const inlandKnee: Vec2 = roundPt([
          clamp(anchorPt[0] - seaDir[0] * 56, 20, width - 20),
          clamp(anchorPt[1] - seaDir[1] * 56, 20, height - 20),
        ]);
        const legToHub = truncatePolylineAtQuayOrWater(
          buildCurvedArterial(inlandKnee, targetPt, orthogonal, 0, rng),
          water.quayStreets,
          water.waterCaches,
          artW * 0.5 + 2.5,
        ).points;
        if (legToHub.length >= 2 && polylineLength(legToHub) >= 8) {
          finalPts = [anchorPt, ...legToHub];
        } else if (water.quayStreets[0] && water.quayStreets[0].points.length >= 2) {
          const qPts = water.quayStreets[0].points;
          let bestQ = qPts[0];
          let bestQD = Infinity;
          for (let qi = 0; qi < qPts.length; qi += 1) {
            const d = dist(anchorPt, qPts[qi]);
            if (d < bestQD) {
              bestQD = d;
              bestQ = qPts[qi];
            }
          }
          finalPts = [anchorPt, bestQ];
        }
      }
      if (finalPts && finalPts.length >= 2) {
        finalPts[0] = anchorPt;
        streets.push({
          id: `st-art-open-${anchor.id}`,
          kind: anchor.kind === 'railway' ? 'rail' : 'arterial',
          points: finalPts,
          width: anchor.kind === 'railway' ? 4.5 : artW,
        });
        if (anchor.kind !== 'railway') openArtCount += 1;
      }
    }

    // Ensure every unwalled city has >= 2 full cross-town L1 arterial avenues even with 0-1 anchors
    if (openArtCount < 2 && !water.harborPoly) {
      const defaults: Array<[Vec2, Vec2]> = [
        [
          [0, r2(clamp(coreCenter[1] + rng.range(-40, 40), 80, height - 80))],
          [width, r2(clamp(coreCenter[1] + rng.range(-40, 40), 80, height - 80))],
        ],
        [
          [r2(clamp(coreCenter[0] + rng.range(-50, 50), 120, width - 120)), 0],
          [r2(clamp(coreCenter[0] + rng.range(-50, 50), 120, width - 120)), height],
        ],
      ];
      for (let di = 0; di < defaults.length; di += 1) {
        const [p0, p1] = defaults[di];
        const seg1 = buildCurvedArterial(p0, coreCenter, orthogonal, orthogonal ? 0 : rng.range(10, 18), rng);
        const seg2 = buildCurvedArterial(coreCenter, p1, orthogonal, orthogonal ? 0 : rng.range(10, 18), rng);
        const full = [...seg1, ...seg2.slice(1)];
        streets.push({
          id: `st-art-open-card-${di}`,
          kind: 'arterial',
          points: full,
          width: artW,
        });
      }
    }
    // Cross-tie hub nodes in open cities so all open arterials join cleanly at the central square
    if (!water.harborPoly && openHubNodes.length >= 4) {
      streets.push(
        {
          id: 'st-art-open-hub-0',
          kind: 'arterial',
          points: [openHubNodes[0], openHubNodes[1]],
          width: artW,
        },
        {
          id: 'st-art-open-hub-1',
          kind: 'arterial',
          points: [openHubNodes[2], openHubNodes[3]],
          width: artW,
        },
        {
          id: 'st-art-open-hub-2',
          kind: 'arterial',
          points: [openHubNodes[0], openHubNodes[2]],
          width: artW,
        },
        {
          id: 'st-art-open-hub-3',
          kind: 'arterial',
          points: [openHubNodes[1], openHubNodes[3]],
          width: artW,
        },
      );
    }
  }

  // Waterfront boulevards: staggered T/Y avenues connecting the harbor terrace spine smoothly to the bay quay (all 4 cardinal sea orientations!)
  if (water.harborPoly && water.harborCoastline) {
    const coast = water.harborCoastline;
    const hull = outerWall ? stripClosingDuplicate(outerWall.outerRing) : null;
    const hb = hull ? computeBBox(hull) : [0, 0, width, height];
    const fracs = outerWall ? [0.24, 0.52, 0.78] : [0.24, 0.42, 0.58, 0.76];
    const starts: Vec2[] =
      outerWall && harborHubW && harborMidE && harborHubE
        ? [harborHubW, harborMidE, harborHubE]
        : [];
    for (let fi = 0; fi < fracs.length; fi += 1) {
      const frac = fracs[fi];
      let idx: number;
      if (isObliqueCoast) {
        idx = clamp(Math.round(frac * (coast.length - 1)), 2, coast.length - 3);
      } else {
        const targetCoord = isVertCoast
          ? outerWall
            ? hb[1] + (hb[3] - hb[1]) * frac
            : height * frac
          : outerWall
            ? hb[0] + (hb[2] - hb[0]) * frac
            : width * frac;
        idx = 0;
        let bestDCoord = Infinity;
        for (let k = 0; k < coast.length; k += 1) {
          const ddc = Math.abs((isVertCoast ? coast[k][1] : coast[k][0]) - targetCoord);
          if (ddc < bestDCoord) {
            bestDCoord = ddc;
            idx = k;
          }
        }
        idx = clamp(idx, 2, coast.length - 3);
      }
      const quayTarget: Vec2 = [
        coast[idx][0] - seaDir[0] * 4.2,
        coast[idx][1] - seaDir[1] * 4.2,
      ];
      let start: Vec2;
      if (starts[fi]) {
        start = starts[fi];
      } else if (isObliqueCoast) {
        start = [
          clamp(quayTarget[0] - seaDir[0] * 320, 40, width - 40),
          clamp(quayTarget[1] - seaDir[1] * 260, 40, height - 40),
        ];
      } else if (seaEdge === 'north') {
        start = [clamp(coreCenter[0] + (quayTarget[0] - coreCenter[0]) * 1.15, 0, width), clamp(height * 0.92, 0, height)];
      } else if (seaEdge === 'east') {
        start = [clamp(width * 0.08, 0, width), clamp(coreCenter[1] + (quayTarget[1] - coreCenter[1]) * 1.15, 0, height)];
      } else if (seaEdge === 'west') {
        start = [clamp(width * 0.92, 0, width), clamp(coreCenter[1] + (quayTarget[1] - coreCenter[1]) * 1.15, 0, height)];
      } else {
        start = [clamp(coreCenter[0] + (quayTarget[0] - coreCenter[0]) * 1.15, 0, width), clamp(height * 0.08, 0, height)];
      }
      const raw = buildCurvedArterial(start, quayTarget, false, rng.range(10, 22), rng);
      const trunc = truncatePolylineAtQuayOrWater(raw, water.quayStreets, water.waterCaches, 4.0);
      if (trunc.points.length >= 2 && polylineLength(trunc.points) >= 12) {
        streets.push({
          id: `st-port-fan-${Math.round(frac * 100)}`,
          kind: 'arterial',
          points: trunc.points,
          width: r2(mToUClamped(19.0, mpu, 3.6, 6.6)),
        });
      }
    }
  }

  // 3. Flush inland L2 street approaches from EVERY cross-river bridgehead into the urban street network (<= 1.5u coupling!)
  if (water.bridgeSpecs.length > 0 && !orthogonal) {
    const wallOpenRings = walls.map((w) => stripClosingDuplicate(w.outerRing));
    const wallCaches = walls.map((w) => buildPolyCache(w.outerRing));
    const islandSpine = water.quayStreets.find((q) => q.id === 'st-island-spine');
    const apchW = r2(mToUClamped(12.2, mpu, 2.5, 4.2));
    for (let bi = 0; bi < water.bridgeSpecs.length; bi += 1) {
      const bs = water.bridgeSpecs[bi];
      const sides: Array<{ tag: 'a' | 'b'; bank: Vec2 }> = [
        { tag: 'a', bank: bs.a },
        { tag: 'b', bank: bs.b },
      ];
      for (const { tag, bank } of sides) {
        // If this bank lands on a river island, tie directly to st-island-spine!
        if (islandSpine && water.islandPolys.some((ip) => pointInPolyCache(bank[0], bank[1], ip))) {
          let bestSpinePt: Vec2 = islandSpine.points[0];
          let bestSpineD = Infinity;
          for (let k = 1; k < islandSpine.points.length; k += 1) {
            const q = closestPointOnSeg(bank, islandSpine.points[k - 1], islandSpine.points[k]);
            const d = dist(bank, q);
            if (d < bestSpineD) {
              bestSpineD = d;
              bestSpinePt = q;
            }
          }
          if (bestSpineD >= 2.0 && bestSpineD <= 90) {
            streets.push({
              id: `st-br-apch-${bs.waterId}-${bi}-${tag}`,
              kind: 'street',
              points: [roundPt(bank), roundPt(bestSpinePt)],
              width: apchW,
            });
            continue;
          }
        }
        const dx = bank[0] - bs.spec.position[0];
        const dy = bank[1] - bs.spec.position[1];
        const len = Math.max(1e-4, Math.hypot(dx, dy));
        const ux = dx / len;
        const uy = dy / len;
        // Trace outward inland up to 96u, stopping cleanly at first existing inland arterial/street or before any wall/water!
        let maxRun = 96;
        let snapTarget: Vec2 | null = null;
        for (let step = 4; step <= 96; step += 2) {
          const px = bank[0] + ux * step;
          const py = bank[1] + uy * step;
          if (px < 16 || px > width - 16 || py < 16 || py > height - 16) {
            maxRun = Math.max(0, step - 4);
            break;
          }
          if (pointInAnyWater(px, py, water.waterCaches, apchW * 0.5 + 2.6)) {
            maxRun = Math.max(0, step - 4);
            break;
          }
          let nearWall = false;
          for (let wi = 0; wi < wallOpenRings.length; wi += 1) {
            const wHalf = walls[wi].thickness * 0.5;
            if (openRingWithinDist(px, py, wallOpenRings[wi], wHalf + apchW * 0.5 + 3.8)) {
              nearWall = true;
              break;
            }
          }
          if (nearWall) {
            maxRun = Math.max(0, step - 4);
            break;
          }
          // Check if we reached an existing inland L1 arterial (not quay, not bridge)
          let hitArt: Vec2 | null = null;
          for (const st of streets) {
            if (
              st.elevated ||
              st.id.startsWith('st-bridge-') ||
              st.id.startsWith('st-quay-bank-') ||
              st.id.startsWith('st-canal-quay-') ||
              st.points.length < 2
            ) {
              continue;
            }
            if (minDistToPolylineXY(px, py, st.points) <= 3.5) {
              for (let k = 1; k < st.points.length; k += 1) {
                const q = closestPointOnSeg([px, py], st.points[k - 1], st.points[k]);
                if (dist([px, py], q) <= 4.0) {
                  hitArt = q;
                  break;
                }
              }
              if (hitArt) break;
            }
          }
          if (hitArt) {
            snapTarget = hitArt;
            maxRun = step;
            break;
          }
        }
        if (snapTarget && maxRun >= 10) {
          const endPt: Vec2 = roundPt(snapTarget);
          // Only emit pre-BSP bridge approach when BOTH ends are anchored (zero dangling dead-end stubs!)
          if (
            wallCaches.length === 0 ||
            !pointInPolyCache(bank[0], bank[1], wallCaches[0]) ||
            pointInPolyCache(endPt[0], endPt[1], wallCaches[0])
          ) {
            streets.push({
              id: `st-br-apch-${bs.waterId}-${bi}-${tag}`,
              kind: 'street',
              points: [roundPt(bank), endPt],
              width: apchW,
            });
          }
        }
      }
    }
  }

  return streets;
}

/* -------------------------------------------------------------------------- */
/* 7. Step 4 — Dry-Ground Polygon + L1 Ward Cuts + Recursive Half-Plane BSP    */
/*             (100% ZERO Voronoi / ZERO floating grid tiles)                 */
/* -------------------------------------------------------------------------- */

function classifyBlockKind(
  cx: number,
  cy: number,
  coreCenter: Vec2,
  maxRadius: number,
  walls: readonly StreetWallRing[],
  water: WaterBuildResult,
  zonePlan: CityZonePlan | null,
  rng: Prng,
  wallRingCaches?: readonly PolyCache[],
  preZone?: CityUrbanZoneArchetype,
): { kind: StreetBlockKind; ringRole: CityLandmarkRingHint; zoneArchetype: CityUrbanZoneArchetype } {
  let ringRole: CityLandmarkRingHint = 'outer';
  if (walls.length === 3) {
    const inPal = wallRingCaches
      ? pointInPolyCache(cx, cy, wallRingCaches[2])
      : pointInOpenPolyXY(cx, cy, stripClosingDuplicate(walls[2].outerRing));
    if (inPal) ringRole = 'palace';
    else {
      const inMid = wallRingCaches
        ? pointInPolyCache(cx, cy, wallRingCaches[1])
        : pointInOpenPolyXY(cx, cy, stripClosingDuplicate(walls[1].outerRing));
      if (inMid) ringRole = 'inner';
    }
  } else if (walls.length === 2) {
    const inPal = wallRingCaches
      ? pointInPolyCache(cx, cy, wallRingCaches[1])
      : pointInOpenPolyXY(cx, cy, stripClosingDuplicate(walls[1].outerRing));
    if (inPal) ringRole = 'palace';
  } else {
    const ddx = cx - coreCenter[0];
    const ddy = cy - coreCenter[1];
    const dCore = Math.sqrt(ddx * ddx + ddy * ddy);
    ringRole = dCore < maxRadius * 0.36 ? 'inner' : dCore < maxRadius * 0.68 ? 'middle' : 'outer';
  }

  const zoneArchetype: CityUrbanZoneArchetype =
    preZone !== undefined
      ? preZone
      : zonePlan
        ? zonePlan.resolveZoneAt(cx, cy).archetype
        : ringRole === 'palace'
          ? 'royal_civic'
          : 'residential_middle';

  let nearWater = false;
  if (zoneArchetype === 'workshop_harbor' || zoneArchetype === 'residential_middle') {
    const wLim = water.harborPoly ? 54 : 34;
    for (let wi = 0; wi < water.waterCaches.length; wi += 1) {
      const wc = water.waterCaches[wi];
      if (
        !bboxOutsidePolyBands(cx, cy, cx, cy, wLim, wc) &&
        polyCacheWithinDist(cx, cy, wc, wLim)
      ) {
        nearWater = true;
        break;
      }
    }
  }

  switch (zoneArchetype) {
    case 'royal_civic':
      return { kind: 'core', ringRole, zoneArchetype };
    case 'commercial_bustling':
      return { kind: 'commercial', ringRole, zoneArchetype };
    case 'workshop_harbor':
      return { kind: nearWater ? 'dock' : 'workshop', ringRole, zoneArchetype };
    case 'noble_wealthy':
      return { kind: 'residential', ringRole, zoneArchetype };
    case 'slum_tenement':
      return { kind: 'residential', ringRole, zoneArchetype };
    case 'residential_middle':
    default:
      if (nearWater && rng.chance(0.45)) {
        return { kind: 'dock', ringRole, zoneArchetype: 'workshop_harbor' };
      }
      return { kind: 'residential', ringRole, zoneArchetype };
  }
}

interface SubdividedBlocksResult {
  blocks: StreetBlockZone[];
  blockStreets: StreetSegment[];
  suburbZones: StreetBlockZone[];
  ringRolesByBlockId: Map<string, CityLandmarkRingHint>;
}

/** Point-clearance index over thick segments (walls / roads). */
class SegClearanceIndex {
  private readonly grid: FlatSpatialGrid<number>;
  private readonly segs: Array<{ ax: number; ay: number; bx: number; by: number; half: number }> = [];
  private visit: Int32Array = new Int32Array(1);
  private stamp = 0;

  constructor(width: number, height: number, private readonly reach: number) {
    this.grid = new FlatSpatialGrid<number>(width + 64, height + 64, 32);
  }

  add(line: readonly Vec2[], half: number): void {
    for (let i = 1; i < line.length; i += 1) {
      const a = line[i - 1];
      const b = line[i];
      this.segs.push({ ax: a[0], ay: a[1], bx: b[0], by: b[1], half });
      const r = half + this.reach;
      this.grid.insert(
        Math.min(a[0], b[0]) - r,
        Math.min(a[1], b[1]) - r,
        Math.max(a[0], b[0]) + r,
        Math.max(a[1], b[1]) + r,
        this.segs.length - 1,
      );
    }
    if (this.visit.length < this.segs.length) this.visit = new Int32Array(this.segs.length * 2);
  }

  /** True when the point is closer than `half + extra` to any indexed segment. */
  hits(px: number, py: number, extra: number): boolean {
    const g = this.grid;
    const fx = px * g.invCell;
    const fy = py * g.invCell;
    const gc = fx <= 0 ? 0 : fx >= g.cols - 1 ? g.cols - 1 : fx | 0;
    const gr = fy <= 0 ? 0 : fy >= g.rows - 1 ? g.rows - 1 : fy | 0;
    const bucket = g.cells[gr * g.cols + gc];
    if (!bucket) return false;
    this.stamp += 1;
    const st = this.stamp;
    const visit = this.visit;
    const segs = this.segs;
    for (let i = 0; i < bucket.length; i += 1) {
      const idx = bucket[i];
      if (visit[idx] === st) continue;
      visit[idx] = st;
      const s = segs[idx];
      const need = s.half + extra;
      if (pointToSegDistSq(px, py, s.ax, s.ay, s.bx, s.by) < need * need) return true;
    }
    return false;
  }

  /** Fast conservative check whether any indexed segment lies within `half + extra` of a segment's bbox. */
  hitsSegBox(ax: number, ay: number, bx: number, by: number, extra: number): boolean {
    const g = this.grid;
    const minX = ax < bx ? ax : bx;
    const maxX = ax > bx ? ax : bx;
    const minY = ay < by ? ay : by;
    const maxY = ay > by ? ay : by;
    const maxC = g.cols - 1;
    const maxR = g.rows - 1;
    const fx0 = minX * g.invCell;
    const fx1 = maxX * g.invCell;
    const fy0 = minY * g.invCell;
    const fy1 = maxY * g.invCell;
    const c0 = fx0 <= 0 ? 0 : fx0 >= maxC ? maxC : fx0 | 0;
    const c1 = fx1 <= 0 ? 0 : fx1 >= maxC ? maxC : fx1 | 0;
    const r0 = fy0 <= 0 ? 0 : fy0 >= maxR ? maxR : fy0 | 0;
    const r1 = fy1 <= 0 ? 0 : fy1 >= maxR ? maxR : fy1 | 0;
    const multiCell = c0 !== c1 || r0 !== r1;
    let st = 0;
    if (multiCell) {
      this.stamp += 1;
      st = this.stamp;
    }
    const visit = this.visit;
    const segs = this.segs;
    const cols = g.cols;
    const cells = g.cells;
    for (let gr = r0; gr <= r1; gr += 1) {
      const rowOff = gr * cols;
      for (let gc = c0; gc <= c1; gc += 1) {
        const bucket = cells[rowOff + gc];
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i += 1) {
          const idx = bucket[i];
          if (multiCell) {
            if (visit[idx] === st) continue;
            visit[idx] = st;
          }
          const s = segs[idx];
          const need = s.half + extra;
          if (segSegDistSqXY(ax, ay, bx, by, s.ax, s.ay, s.bx, s.by) < need * need) return true;
        }
      }
    }
    return false;
  }
}

function applyRadialWardLines(wards: Vec2[][], radials: Vec2[][], hub: Vec2, farExt: number, hubExt: number): Vec2[][] {
  const lines = radials.filter((r) => r.length >= 2);
  if (lines.length === 0) return wards;
  let out = wards;
  if (lines.length >= 2) {
    const ang = lines.map((l) => Math.atan2(l[l.length - 1][1] - hub[1], l[l.length - 1][0] - hub[0]));
    let bi = 0;
    let bj = 1;
    let best = -1;
    for (let i = 0; i < lines.length; i += 1) {
      for (let j = i + 1; j < lines.length; j += 1) {
        let d = Math.abs(ang[i] - ang[j]);
        if (d > Math.PI) d = Math.PI * 2 - d;
        if (d > best) {
          best = d;
          bi = i;
          bj = j;
        }
      }
    }
    const pair = extendPolyline([...lines[bi].slice().reverse(), ...lines[bj]], farExt, farExt);
    out = applyWardSplitLine(out, pair, false);
  }
  for (const l of lines) out = applyWardSplitLine(out, extendPolyline(l, hubExt, farExt), false);
  return out;
}

function splitChordSegmentRuns(
  startPt: Vec2,
  endPt: Vec2,
  step: number,
  bothInBoundaryDisk: boolean,
  boundaryCache: PolyCache,
  checkWall: boolean,
  wallIdx: SegClearanceIndex,
  wallClear: number,
  nearWaterBox: boolean,
  waterCaches: readonly PolyCache[],
  waterStopMargin: number,
  isPhantom: boolean,
  roadIdx: SegClearanceIndex,
): Vec2[][] {
  const ax = startPt[0];
  const ay = startPt[1];
  const dx = endPt[0] - ax;
  const dy = endPt[1] - ay;
  const n = Math.max(1, Math.ceil(Math.sqrt(dx * dx + dy * dy) / step));
  const invN = 1 / n;
  const runs: Vec2[][] = [];
  let runCount = 0;
  let sx = 0;
  let sy = 0;
  let ex = 0;
  let ey = 0;
  for (let s = 0; s <= n; s += 1) {
    const t = s * invN;
    const x = ax + dx * t;
    const y = ay + dy * t;
    let keep = true;
    if (!bothInBoundaryDisk && !pointInPolyCache(x, y, boundaryCache)) keep = false;
    else if (checkWall && wallIdx.hits(x, y, wallClear)) keep = false;
    else if (nearWaterBox && pointInAnyWaterMargin(x, y, waterCaches, waterStopMargin)) keep = false;
    else if (isPhantom && roadIdx.hits(x, y, 0.9)) keep = false;
    if (keep) {
      if (runCount === 0) {
        sx = x;
        sy = y;
      }
      ex = x;
      ey = y;
      runCount += 1;
    } else if (runCount >= 2) {
      runs.push([roundPt([sx, sy]), roundPt([ex, ey])]);
      runCount = 0;
    } else {
      runCount = 0;
    }
  }
  if (runCount >= 2) runs.push([roundPt([sx, sy]), roundPt([ex, ey])]);
  return runs;
}

function buildBlocksAndAlleys(
  width: number,
  height: number,
  coreCenter: Vec2,
  config: ResolvedCityConfig,
  water: WaterBuildResult,
  walls: readonly StreetWallRing[],
  urbanBoundaryRing: readonly Vec2[],
  l1Streets: readonly StreetSegment[],
  rng: Prng,
  opts: { farmland: boolean; zonePlan?: CityZonePlan | null },
): SubdividedBlocksResult {
  const blocks: StreetBlockZone[] = [];
  const blockStreets: StreetSegment[] = [];
  const suburbZones: StreetBlockZone[] = [];
  const ringRolesByBlockId = new Map<string, CityLandmarkRingHint>();

  const mpu = config.metersPerUnit;
  const isImperial = config.morphology === 'imperial_grid';
  const isMega = mpu >= 4.5;
  const boundaryOpen = stripClosingDuplicate(urbanBoundaryRing);
  const boundaryCache = buildPolyCache(boundaryOpen);
  const outerCenter: Vec2 = [boundaryCache.cx, boundaryCache.cy];
  const maxRadius = Math.max(width * config.rxRatio, height * config.ryRatio);
  const patrol = mToUClamped(14, mpu, 4.5, 9.0);
  const wallBand = Math.max(patrol, 5.2);
  const hub: Vec2 =
    walls.length >= 2 ? polygonCentroid(stripClosingDuplicate(walls[walls.length - 1].outerRing)) : coreCenter;

  const riverLike = water.waterFeatures.filter(
    (wf) => (wf.kind === 'river' || wf.kind === 'canal') && wf.centerline && wf.centerline.length >= 2,
  );
  const riverHws = riverLike.map((wf) => estimateRibbonHalfWidths(wf));

  // ---- Obstacles (walls / water / L1 roads) with exact clearances
  const obstacles: ObstacleSeg[] = [];
  walls.forEach((wall, ri) => {
    const wh = wall.thickness * 0.5;
    const lines = wall.segments && wall.segments.length > 0 ? wall.segments : [closeRing(stripClosingDuplicate(wall.outerRing))];
    for (const line of lines) {
      pushObstaclePolyline(
        obstacles,
        decimatePolyline(line, 16),
        wh + wallBand + 0.5,
        0,
        ri === 0 ? { p: outerCenter, sign: 1 } : undefined,
      );
    }
  });
  riverLike.forEach((wf, wi) => {
    const hws = riverHws[wi];
    const hasQuay = wf.id === 'wf-main-river' || wf.id === 'wf-grand-canal';
    const bank = hasQuay ? 2.0 : 3.6;
    pushObstaclePolyline(obstacles, wf.centerline!, (i) => (hws[i] ?? 12) + bank);
  });
  if (water.harborCoastline) {
    pushObstaclePolyline(obstacles, water.harborCoastline, 2.5, 0, { p: coreCenter, sign: 1 });
  }
  for (const st of l1Streets) {
    if (st.points.length < 2 || st.elevated) continue;
    const casingClear =
      st.kind === 'arterial'
        ? 1.55
        : st.kind === 'passage'
          ? 0.35
          : 0.90;
    pushObstaclePolyline(obstacles, st.points, st.width * 0.5 + casingClear, st.width);
  }

  // ---- Ward cuts: rivers/canals, gate-to-core arterials, ceremonial axes, inner walls
  let wards: Vec2[][] = [boundaryOpen.slice()];
  for (const wf of riverLike) wards = applyWardSplitLine(wards, extendPolyline(wf.centerline!, 10, 10), false);
  const radials: Vec2[][] = [];
  for (const st of l1Streets) {
    if (st.kind !== 'arterial' || st.points.length < 2) continue;
    if (!st.id.startsWith('st-art-in-') && !st.id.startsWith('st-port-fan-')) continue;
    const p0 = st.points[0];
    const p1 = st.points[st.points.length - 1];
    radials.push(dist(p0, hub) <= dist(p1, hub) ? st.points.slice() : st.points.slice().reverse());
  }
  wards = applyRadialWardLines(wards, radials, hub, 8, 60);
  for (const st of l1Streets) {
    if (st.id.startsWith('st-imp-axis-')) wards = applyWardSplitLine(wards, extendPolyline(st.points, 4, 4), false);
  }
  for (let ri = 1; ri < walls.length; ri += 1) {
    const w = walls[ri];
    if (w.segments && w.segments.length > 0) {
      for (const seg of w.segments) wards = applyWardSplitLine(wards, extendPolyline(seg, 60, 60), false);
    } else {
      wards = applyWardSplitLine(wards, stripClosingDuplicate(w.outerRing), true);
    }
  }

  const zonePlan = opts.zonePlan ?? null;
  // ---- Recursive 4-tier (L1/L2/L3/L4) capillary BSP producing 1,000–1,800 compact micro-blocks (34–68m × 55–110m median)
  const coreX = coreCenter[0];
  const coreY = coreCenter[1];
  const invMaxRadius = 1 / Math.max(1, maxRadius);
  // Full-land multi-ring inland megacities cover ~25% more dry area than harbor/canal megacities; center block count in [1000, 1800] & radial depth <= 32
  const isInlandThreeRingMega =
    isMega && !isImperial && walls.length >= 2 && !water.harborPoly && config.waterFeatureMode !== 'canal_network';
  const isCanalMega =
    isMega && !isImperial && (config.waterFeatureMode === 'canal_network' || config.morphology === 'canal_venice');
  const isHarborMega = isMega && !isImperial && !isCanalMega && Boolean(water.harborPoly);
  const cityEval = createBspCityEval(
    zonePlan,
    isImperial,
    isMega,
    isInlandThreeRingMega,
    Boolean(config.isMultiTierGround),
    opts.farmland,
    mpu,
    coreX,
    coreY,
    invMaxRadius,
    0,
    isCanalMega,
    isHarborMega,
  );
  const houseMinW = (isMega ? 10.2 : 9.6) / mpu;
  const houseMinD = (isMega ? 11.5 : 10.5) / mpu;
  const bsp = runObstacleBsp(
    wards,
    obstacles,
    width,
    height,
    {
      orthogonal: isImperial,
      cityEval,
      minLeafArea: Math.max(22, (houseMinW + 1.1) * (houseMinD + 1.1) * 1.45),
      minLeafWidth: Math.max(3.6, 18 / mpu),
      gridOrigin: coreCenter,
      pitch: 0,
      preferTangentialSplit: isMega && !isImperial,
      maxNodes: 140000,
    },
    rng,
  );

  // ---- Street chords → exact T-junction snapped L2/L3/L4 segments trimmed clear of walls & water
  const wallIdx = new SegClearanceIndex(width, height, 12);
  for (const w of walls) {
    const lines = w.segments && w.segments.length > 0 ? w.segments : [closeRing(stripClosingDuplicate(w.outerRing))];
    for (const line of lines) wallIdx.add(line, w.thickness * 0.5);
  }
  const roadIdx = new SegClearanceIndex(width, height, 4);
  const snapState = createSnapChordState(width, height);
  for (const st of l1Streets) {
    if (!st.elevated && st.points.length >= 2) {
      roadIdx.add(st.points, st.width * 0.5);
      registerEmittedChordPolyline(snapState, st.points, st.width);
    }
  }

  let wtrMinX = Infinity;
  let wtrMinY = Infinity;
  let wtrMaxX = -Infinity;
  let wtrMaxY = -Infinity;
  for (let wi = 0; wi < water.waterCaches.length; wi += 1) {
    const wc = water.waterCaches[wi];
    if (wc.minX < wtrMinX) wtrMinX = wc.minX;
    if (wc.maxX > wtrMaxX) wtrMaxX = wc.maxX;
    if (wc.minY < wtrMinY) wtrMinY = wc.minY;
    if (wc.maxY > wtrMaxY) wtrMaxY = wc.maxY;
  }
  const hasQuays = water.quayStreets.length > 0;
  const bcx = boundaryCache.cx;
  const bcy = boundaryCache.cy;
  const bSafeSq = boundaryCache.inSafeRadSq;
  for (const ch of bsp.chords) {
    const halfW = ch.width * 0.5;
    const ddx = ch.b[0] - ch.a[0];
    const ddy = ch.b[1] - ch.a[1];
    const chordLen = Math.hypot(ddx, ddy);
    if (chordLen < 1.5) continue;
    const ux = ddx / chordLen;
    const uy = ddy / chordLen;
    const maxSnapReach = 7.5;
    const startPt = snapBspChordEndpoint(snapState, ch.a, -ux, -uy, maxSnapReach);
    const endPt = snapBspChordEndpoint(snapState, ch.b, ux, uy, maxSnapReach);

    // Keep side streets/passages strictly dry while letting them reach flush onto riverbank/harbor/canal quay centerlines!
    const waterStopMargin = hasQuays ? Math.min(3.0, halfW + 1.5) : halfW + 2.2;
    let runs: Vec2[][];
    const sx0 = startPt[0];
    const sy0 = startPt[1];
    const ex0 = endPt[0];
    const ey0 = endPt[1];
    const cMinX = sx0 < ex0 ? sx0 : ex0;
    const cMaxX = sx0 > ex0 ? sx0 : ex0;
    const cMinY = sy0 < ey0 ? sy0 : ey0;
    const cMaxY = sy0 > ey0 ? sy0 : ey0;
    let nearWaterBox = false;
    const wPad = waterStopMargin + 1;
    if (
      water.waterCaches.length > 0 &&
      cMaxX + wPad >= wtrMinX &&
      cMinX - wPad <= wtrMaxX &&
      cMaxY + wPad >= wtrMinY &&
      cMinY - wPad <= wtrMaxY
    ) {
      for (let wi = 0; wi < water.waterCaches.length; wi += 1) {
        const wc = water.waterCaches[wi];
        if (!bboxOutsidePolyBands(cMinX, cMinY, cMaxX, cMaxY, wPad, wc)) {
          if (
            pointInPolyCache(sx0, sy0, wc) ||
            pointInPolyCache(ex0, ey0, wc) ||
            polyCacheSegCloserThan(wc, sx0, sy0, ex0, ey0, waterStopMargin + 0.1)
          ) {
            nearWaterBox = true;
            break;
          }
        }
      }
    }
    const bothInDisk =
      bSafeSq > 0 &&
      (sx0 - bcx) * (sx0 - bcx) + (sy0 - bcy) * (sy0 - bcy) < bSafeSq &&
      (ex0 - bcx) * (ex0 - bcx) + (ey0 - bcy) * (ey0 - bcy) < bSafeSq;
    const wallClear = halfW + 3.4;
    const hitsWall = wallIdx.hitsSegBox(sx0, sy0, ex0, ey0, wallClear);
    if (
      !ch.phantom &&
      !nearWaterBox &&
      !hitsWall &&
      (bothInDisk ||
        (pointInPolyCache(sx0, sy0, boundaryCache) &&
          pointInPolyCache(ex0, ey0, boundaryCache) &&
          pointInPolyCache((sx0 + ex0) * 0.5, (sy0 + ey0) * 0.5, boundaryCache)))
    ) {
      runs = [[roundPt(startPt), roundPt(endPt)]];
    } else {
      runs = splitChordSegmentRuns(
        startPt,
        endPt,
        2.2,
        bothInDisk,
        boundaryCache,
        hitsWall,
        wallIdx,
        wallClear,
        nearWaterBox,
        water.waterCaches,
        waterStopMargin,
        ch.phantom,
        roadIdx,
      );
    }
    for (const run of runs) {
      if (polylineLength(run) < 5.0) continue;
      const seg: StreetSegment = {
        id: `st-sub-${blockStreets.length}`,
        kind: ch.kind,
        points: run,
        width: ch.width,
      };
      blockStreets.push(seg);
      registerEmittedChordPolyline(snapState, run, ch.width);
    }
  }

  // ---- Leaves → street-bounded zone-archetyped blocks (flush to walls, riverbanks & arterials)
  const outerDrawnSegs =
    walls.length > 0 && !water.harborPoly && walls[0].segments && walls[0].segments.length > 0
      ? walls[0].segments
      : null;
  let hasUnwalledDryArc = false;
  if (outerDrawnSegs && water.waterCaches.length > 0) {
    const bn = boundaryOpen.length;
    for (let bi = 0; bi < bn && !hasUnwalledDryArc; bi += 1) {
      const p = boundaryOpen[bi];
      const q = boundaryOpen[(bi + 1) % bn];
      for (const sample of [p, [(p[0] + q[0]) * 0.5, (p[1] + q[1]) * 0.5] as Vec2]) {
        if (pointInAnyWater(sample[0], sample[1], water.waterCaches, 8)) continue;
        let nearW = false;
        for (let si = 0; si < outerDrawnSegs.length; si += 1) {
          if (polylineWithinDist(sample[0], sample[1], outerDrawnSegs[si], 18)) {
            nearW = true;
            break;
          }
        }
        if (!nearW) {
          hasUnwalledDryArc = true;
          break;
        }
      }
    }
  }
  const isInUnwalledCornerPocket = (pt: Vec2): boolean => {
    if (!hasUnwalledDryArc || !outerDrawnSegs || water.waterCaches.length === 0) return false;
    // Fast check: only inspect outer-rim parcels separated from coreCenter by a river/canal
    let crossesWater = false;
    for (let s = 1; s <= 10; s += 1) {
      const t = s / 11;
      const sx = coreCenter[0] + (pt[0] - coreCenter[0]) * t;
      const sy = coreCenter[1] + (pt[1] - coreCenter[1]) * t;
      if (pointInAnyWater(sx, sy, water.waterCaches, 0)) {
        crossesWater = true;
        break;
      }
    }
    if (!crossesWater) return false;
    const dx = pt[0] - coreCenter[0];
    const dy = pt[1] - coreCenter[1];
    const rLen = Math.hypot(dx, dy);
    if (rLen < 1e-4) return false;
    const rayEnd: Vec2 = [coreCenter[0] + (dx / rLen) * (width + height), coreCenter[1] + (dy / rLen) * (width + height)];
    let exitPt: Vec2 | null = null;
    let bestT = Infinity;
    for (let k = 0; k < boundaryOpen.length; k += 1) {
      const e0 = boundaryOpen[k];
      const e1 = boundaryOpen[(k + 1) % boundaryOpen.length];
      const hit = segIntersectParams(coreCenter[0], coreCenter[1], rayEnd[0], rayEnd[1], e0[0], e0[1], e1[0], e1[1]);
      if (hit && hit[0] > 0 && hit[0] < bestT) {
        bestT = hit[0];
        exitPt = [coreCenter[0] + (rayEnd[0] - coreCenter[0]) * hit[0], coreCenter[1] + (rayEnd[1] - coreCenter[1]) * hit[0]];
      }
    }
    if (!exitPt) return false;
    if (pointInAnyWater(exitPt[0], exitPt[1], water.waterCaches, 8)) return false;
    let nearestWall = Infinity;
    for (const seg of outerDrawnSegs) {
      const d = minDistToPolylineXY(exitPt[0], exitPt[1], seg);
      if (d < nearestWall) nearestWall = d;
    }
    return nearestWall > 22;
  };
  const commercialSquareCandidates: Array<{ blk: StreetBlockZone; c: Vec2; area: number }> = [];
  const wallRingCaches = walls.length >= 2 ? walls.map((w) => buildPolyCache(w.outerRing)) : undefined;
  const minLeafAreaKeep = Math.max(24, (houseMinW + 1.4) * (houseMinD + 1.4));
  const nearWallLim = isMega ? 80 : 52;
  const bSafeInnerR =
    boundaryCache.inSafeRadSq > 0 ? Math.sqrt(boundaryCache.inSafeRadSq) - nearWallLim : -1;
  const bSafeInnerRSq = bSafeInnerR > 0 ? bSafeInnerR * bSafeInnerR : -1;
  for (let li = 0; li < bsp.leaves.length; li += 1) {
    const leaf = bsp.leaves[li];
    const ln = leaf.length;
    if (ln < 3) continue;
    let area2 = 0;
    let cxAcc = 0;
    let cyAcc = 0;
    let ax = leaf[ln - 1][0];
    let ay = leaf[ln - 1][1];
    for (let k = 0; k < ln; k += 1) {
      const bx = leaf[k][0];
      const by = leaf[k][1];
      const cr = ax * by - bx * ay;
      area2 += cr;
      cxAcc += (ax + bx) * cr;
      cyAcc += (ay + by) * cr;
      ax = bx;
      ay = by;
    }
    const area = area2 < 0 ? -area2 * 0.5 : area2 * 0.5;
    if (area < minLeafAreaKeep) continue;
    const inv3 = 1 / (3 * area2);
    const c: Vec2 = [cxAcc * inv3, cyAcc * inv3];
    if (!pointInPolyCache(c[0], c[1], boundaryCache)) continue;
    if (
      water.waterCaches.length > 0 &&
      c[0] >= wtrMinX &&
      c[0] <= wtrMaxX &&
      c[1] >= wtrMinY &&
      c[1] <= wtrMaxY &&
      pointInAnyWater(c[0], c[1], water.waterCaches, 0)
    ) {
      continue;
    }
    if (isInUnwalledCornerPocket(c)) continue;
    const poly: Vec2[] = [];
    if (area2 < 0) {
      for (let k = ln - 1; k >= 0; k -= 1) {
        const pt = leaf[k];
        poly.push([r2(pt[0]), r2(pt[1])]);
      }
    } else {
      for (let k = 0; k < ln; k += 1) {
        const pt = leaf[k];
        poly.push([r2(pt[0]), r2(pt[1])]);
      }
    }
    const cls = classifyBlockKind(
      c[0],
      c[1],
      coreCenter,
      maxRadius,
      walls,
      water,
      zonePlan,
      rng,
      wallRingCaches,
      bsp.leafZones ? bsp.leafZones[li] : undefined,
    );
    let kind = cls.kind;
    const zoneArchetype = cls.zoneArchetype;
    // Small dedicated parks ONLY in noble_wealthy or outer residential fringe (STRICTLY 0 parks in slum_tenement!)
    if (
      zoneArchetype !== 'slum_tenement' &&
      zoneArchetype !== 'workshop_harbor' &&
      zoneArchetype !== 'commercial_bustling' &&
      kind !== 'dock' &&
      kind !== 'core' &&
      cls.ringRole !== 'palace'
    ) {
      let nearWall = false;
      if (walls.length > 0 && (walls.length <= 1 || cls.ringRole === 'outer')) {
        if (bSafeInnerRSq > 0) {
          const bdx = c[0] - boundaryCache.cx;
          const bdy = c[1] - boundaryCache.cy;
          if (bdx * bdx + bdy * bdy >= bSafeInnerRSq) {
            nearWall = polyCacheWithinDist(c[0], c[1], boundaryCache, nearWallLim);
          }
        } else {
          nearWall = polyCacheWithinDist(c[0], c[1], boundaryCache, nearWallLim);
        }
      }
      const pPark = zoneArchetype === 'noble_wealthy' ? 0.032 : nearWall ? 0.025 : 0.008;
      if (rng.chance(pPark)) kind = 'park';
    }
    const id = `blk-${blocks.length}`;
    const blk: StreetBlockZone = {
      id,
      kind,
      zoneArchetype,
      polygon: closeRing(poly),
      buildings: [],
      courtyard: undefined,
      hasCourtyardGarden: undefined,
    };
    const dn = clamp(dist(c, coreCenter) / Math.max(1, maxRadius), 0, 1);
    if (kind !== 'park' && kind !== 'plaza' && kind !== 'farm') {
      if (zoneArchetype === 'noble_wealthy') {
        const dIn = clamp(10 / mpu, 1.8, 4.2);
        const inner = insetConvexPolyFast(poly, dIn, 1) ?? insetPolygonByHalfPlanes(poly, dIn);
        if (inner.length >= 3 && Math.abs(signedArea(inner)) >= Math.max(22, area * 0.28)) {
          blk.courtyard = closeRing(ensurePositiveWinding(inner.map(roundPt)));
        }
        blk.hasCourtyardGarden = rng.chance(0.72);
      } else if (isImperial && zoneArchetype !== 'slum_tenement' && zoneArchetype !== 'workshop_harbor') {
        if (rng.chance(area >= 240 ? 0.90 : 0.80)) {
          const dIn = clamp(13 / mpu, 2.0, 4.6);
          const inner = insetConvexPolyFast(poly, dIn, 1) ?? insetPolygonByHalfPlanes(poly, dIn);
          if (inner.length >= 3 && Math.abs(signedArea(inner)) >= Math.max(12, area * 0.10)) {
            blk.courtyard = closeRing(ensurePositiveWinding(inner.map(roundPt)));
            if (dn > 0.72 && rng.chance(0.18)) {
              blk.hasCourtyardGarden = true;
            }
          }
        }
      } else if (zoneArchetype === 'residential_middle' && dn > 0.74 && rng.chance(0.16)) {
        const dIn = clamp(13 / mpu, 2.2, 4.6);
        const inner = insetConvexPolyFast(poly, dIn, 1) ?? insetPolygonByHalfPlanes(poly, dIn);
        if (inner.length >= 3 && Math.abs(signedArea(inner)) >= Math.max(18, area * 0.16)) {
          blk.courtyard = closeRing(ensurePositiveWinding(inner.map(roundPt)));
          blk.hasCourtyardGarden = true;
        }
      }
      if (zoneArchetype === 'commercial_bustling' && area >= 220 && area <= 2200) {
        commercialSquareCandidates.push({ blk, c, area });
      }
    }
    blocks.push(blk);
    ringRolesByBlockId.set(id, cls.ringRole);
  }

  // Designate 2-4 well-spaced open stone-paved market squares inside commercial_bustling!
  if (commercialSquareCandidates.length >= 3) {
    commercialSquareCandidates.sort((a, b) => b.area - a.area);
    const targetSquares = Math.min(isMega ? 4 : 3, Math.max(2, Math.floor(commercialSquareCandidates.length / 8)));
    const pickedCenters: Vec2[] = [];
    for (const cand of commercialSquareCandidates) {
      if (pickedCenters.length >= targetSquares) break;
      if (pickedCenters.some((p) => dist(p, cand.c) < 75)) continue;
      cand.blk.kind = 'plaza';
      cand.blk.courtyard = undefined;
      cand.blk.hasCourtyardGarden = false;
      pickedCenters.push(cand.c);
    }
  }

  // ---- Connected edge-sharing watercolor farmland patchwork covering ALL 4 exterior flanks (N, S, E, W)
  if (opts.farmland) {
    const outer = walls[0];
    const cityClear = outer ? outer.thickness * 0.5 + (outer.hasMoat ? 28 : 16) : 14;
    const farmObs: ObstacleSeg[] = [];
    riverLike.forEach((wf, wi) => {
      const hws = riverHws[wi];
      pushObstaclePolyline(farmObs, wf.centerline!, (i) => (hws[i] ?? 12) + 3);
    });
    if (water.harborCoastline) {
      pushObstaclePolyline(farmObs, water.harborCoastline, 3, 0, { p: coreCenter, sign: 1 });
    }
    for (const st of l1Streets) {
      if (st.points.length < 2 || st.elevated) continue;
      if (!(st.id.startsWith('st-ext-') || st.id.startsWith('st-rail-ext-'))) continue;
      pushObstaclePolyline(farmObs, st.points, st.width * 0.5 + 0.9, st.width);
    }

    // Build exact edge-sharing radial exterior wedges from padded city ring E out to canvas borders
    // (complement of a convex/star hull is the union of edge wedges — guarantees ALL 4 flanks N/S/E/W are filled!)
    const xMin = 4;
    const yMin = 4;
    const xMax = width - 4;
    const yMax = height - 4;
    const cW = xMax - xMin;
    const cH = yMax - yMin;
    const cPerim = 2 * (cW + cH);
    const rayToBorder = (orig: Vec2, tgt: Vec2): { pt: Vec2; perim: number } => {
      const dx = tgt[0] - orig[0];
      const dy = tgt[1] - orig[1];
      let bestT = Infinity;
      let hitEdge = 0; // 0=top, 1=right, 2=bottom, 3=left
      if (dy < -1e-9) {
        const t = (yMin - orig[1]) / dy;
        if (t > 0 && t < bestT) { bestT = t; hitEdge = 0; }
      }
      if (dx > 1e-9) {
        const t = (xMax - orig[0]) / dx;
        if (t > 0 && t < bestT) { bestT = t; hitEdge = 1; }
      }
      if (dy > 1e-9) {
        const t = (yMax - orig[1]) / dy;
        if (t > 0 && t < bestT) { bestT = t; hitEdge = 2; }
      }
      if (dx < -1e-9) {
        const t = (xMin - orig[0]) / dx;
        if (t > 0 && t < bestT) { bestT = t; hitEdge = 3; }
      }
      const px = clamp(orig[0] + dx * bestT, xMin, xMax);
      const py = clamp(orig[1] + dy * bestT, yMin, yMax);
      const perim =
        hitEdge === 0
          ? px - xMin
          : hitEdge === 1
            ? cW + (py - yMin)
            : hitEdge === 2
              ? cW + cH + (xMax - px)
              : 2 * cW + cH + (yMax - py);
      return { pt: [px, py], perim };
    };
    const borderCorners: Array<{ pt: Vec2; perim: number }> = [
      { pt: [xMax, yMin], perim: cW },
      { pt: [xMax, yMax], perim: cW + cH },
      { pt: [xMin, yMax], perim: 2 * cW + cH },
      { pt: [xMin, yMin], perim: cPerim },
    ];

    let extRing: Vec2[];
    if (isImperial) {
      const bb = computeBBox(boundaryOpen);
      const ex0 = Math.max(xMin + 8, bb[0] - cityClear);
      const ey0 = Math.max(yMin + 8, bb[1] - cityClear);
      const ex1 = Math.min(xMax - 8, bb[2] + cityClear);
      const ey1 = Math.min(yMax - 8, bb[3] + cityClear);
      const ch = Math.min(ex1 - ex0, ey1 - ey0) * 0.05;
      extRing = ensurePositiveWinding([
        [ex0 + ch, ey0],
        [ex1 - ch, ey0],
        [ex1, ey0 + ch],
        [ex1, ey1 - ch],
        [ex1 - ch, ey1],
        [ex0 + ch, ey1],
        [ex0, ey1 - ch],
        [ex0, ey0 + ch],
      ]);
    } else {
      const sampleCount = 16;
      const raw: Vec2[] = [];
      for (let i = 0; i < sampleCount; i += 1) {
        const p = boundaryOpen[Math.floor((i / sampleCount) * boundaryOpen.length)];
        const dx = p[0] - outerCenter[0];
        const dy = p[1] - outerCenter[1];
        const len = Math.max(1e-6, Math.hypot(dx, dy));
        raw.push([
          clamp(p[0] + (dx / len) * (cityClear + 2), xMin + 6, xMax - 6),
          clamp(p[1] + (dy / len) * (cityClear + 2), yMin + 6, yMax - 6),
        ]);
      }
      extRing = ensurePositiveWinding(raw);
    }

    let fwards: Vec2[][] = [];
    for (let i = 0; i < extRing.length; i += 1) {
      const a = extRing[i];
      const b = extRing[(i + 1) % extRing.length];
      const rA = rayToBorder(outerCenter, a);
      const rB = rayToBorder(outerCenter, b);
      const span = (rB.perim - rA.perim + cPerim) % cPerim;
      const cornersInBetween: Array<{ pt: Vec2; off: number }> = [];
      for (const bc of borderCorners) {
        const off = (bc.perim - rA.perim + cPerim) % cPerim;
        if (off > 1e-4 && off < span - 1e-4) cornersInBetween.push({ pt: bc.pt, off });
      }
      cornersInBetween.sort((u, v) => u.off - v.off);
      const wedge = ensurePositiveWinding([
        a,
        rA.pt,
        ...cornersInBetween.map((c) => c.pt),
        rB.pt,
        b,
      ]);
      if (wedge.length >= 3 && Math.abs(signedArea(wedge)) >= 320) fwards.push(wedge);
    }

    for (const wf of riverLike) fwards = applyWardSplitLine(fwards, extendPolyline(wf.centerline!, 12, 12), false);
    if (water.harborCoastline) {
      fwards = applyWardSplitLine(fwards, extendPolyline(water.harborCoastline, 12, 12), false);
    }
    const countryRoads: Vec2[][] = [];
    for (const st of l1Streets) {
      if (!(st.id.startsWith('st-ext-') || st.id.startsWith('st-rail-ext-')) || st.points.length < 2) continue;
      countryRoads.push([roundPt(coreCenter), ...st.points]);
    }
    fwards = applyRadialWardLines(fwards, countryRoads, coreCenter, 40, 0.5);
    const farmEval = createBspCityEval(null, false, false, false, false, false, mpu, coreX, coreY, invMaxRadius, 148);
    const fb = runObstacleBsp(
      fwards,
      farmObs,
      width,
      height,
      {
        orthogonal: false,
        cityEval: farmEval,
        minLeafArea: 420,
        minLeafWidth: 14,
        gridOrigin: coreCenter,
        pitch: 0,
        maxNodes: 20000,
      },
      rng,
    );
    const farms: StreetBlockZone[] = [];
    for (const leaf of fb.leaves) {
      const poly = ensurePositiveWinding(leaf.map(roundPt));
      if (poly.length < 3 || Math.abs(signedArea(poly)) < 420) continue;
      const c = polygonCentroid(poly);
      if (pointInPolyCache(c[0], c[1], boundaryCache)) continue;
      if (pointInAnyWater(c[0], c[1], water.waterCaches, 3)) continue;
      if (outer && minDistToOpenRing(c[0], c[1], boundaryOpen) < cityClear * 0.72) continue;
      farms.push({ id: `farm-${farms.length}`, kind: 'farm', polygon: closeRing(poly), buildings: [] });
    }
    // Sparse gate-cottage hamlets claim the fields hugging each country-road gate
    const taken = new Set<string>();
    if (outer) {
      let subIdx = 0;
      for (const gate of outer.gates) {
        if (gate.kind === 'harbor_gate') continue;
        const near = farms
          .filter((f) => !taken.has(f.id))
          .map((f) => ({ f, d: dist(polygonCentroid(stripClosingDuplicate(f.polygon)), gate.position) }))
          .filter((x) => x.d < 150)
          .sort((a, b) => a.d - b.d)
          .slice(0, 2);
        for (const { f } of near) {
          taken.add(f.id);
          suburbZones.push({
            id: `suburb-${subIdx}`,
            kind: 'residential',
            zoneArchetype: undefined,
            polygon: f.polygon,
            buildings: [],
            courtyard: undefined,
            hasCourtyardGarden: undefined,
          });
          subIdx += 1;
        }
      }
    }
    for (const f of farms) if (!taken.has(f.id)) blocks.push(f);
  }

  return { blocks, blockStreets, suburbZones, ringRolesByBlockId };
}

/* -------------------------------------------------------------------------- */
/* 8. Step 5 — Landmarks Claim Whole Dry Parcels FIRST + Named Streets        */
/* -------------------------------------------------------------------------- */

/** Ramer–Douglas–Peucker simplification (keeps endpoints). */
function simplifyRdp(pts: readonly Vec2[], eps: number): Vec2[] {
  const n = pts.length;
  if (n <= 2) return pts.slice();
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;
  const epsSq = eps * eps;
  const stack: number[] = [0, n - 1];
  while (stack.length > 0) {
    const i1 = stack.pop()!;
    const i0 = stack.pop()!;
    let best = -1;
    let bestDSq = epsSq;
    const ax = pts[i0][0];
    const ay = pts[i0][1];
    const bx = pts[i1][0];
    const by = pts[i1][1];
    for (let i = i0 + 1; i < i1; i += 1) {
      const p = pts[i];
      const dSq = pointToSegDistSq(p[0], p[1], ax, ay, bx, by);
      if (dSq > bestDSq) {
        bestDSq = dSq;
        best = i;
      }
    }
    if (best >= 0) {
      keep[best] = 1;
      stack.push(i0, best, best, i1);
    }
  }
  const out: Vec2[] = [];
  for (let i = 0; i < n; i += 1) if (keep[i]) out.push(pts[i]);
  return out;
}

/** Densifies a polyline and returns the maximal runs whose samples satisfy `keep`. */
function splitPolylineByPredicate(
  points: readonly Vec2[],
  keep: (x: number, y: number) => boolean,
  step: number,
): Vec2[][] {
  if (points.length === 2) {
    const ax = points[0][0];
    const ay = points[0][1];
    const dx = points[1][0] - ax;
    const dy = points[1][1] - ay;
    const n = Math.max(1, Math.ceil(Math.sqrt(dx * dx + dy * dy) / step));
    const invN = 1 / n;
    const runs: Vec2[][] = [];
    let runCount = 0;
    let sx = 0;
    let sy = 0;
    let ex = 0;
    let ey = 0;
    for (let s = 0; s <= n; s += 1) {
      const t = s * invN;
      const x = ax + dx * t;
      const y = ay + dy * t;
      if (keep(x, y)) {
        if (runCount === 0) {
          sx = x;
          sy = y;
        }
        ex = x;
        ey = y;
        runCount += 1;
      } else if (runCount > 0) {
        if (runCount >= 2) runs.push([roundPt([sx, sy]), roundPt([ex, ey])]);
        runCount = 0;
      }
    }
    if (runCount >= 2) runs.push([roundPt([sx, sy]), roundPt([ex, ey])]);
    return runs;
  }
  const runs: Vec2[][] = [];
  let cur: Vec2[] = [];
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1];
    const b = points[i];
    const ax = a[0];
    const ay = a[1];
    const dx = b[0] - ax;
    const dy = b[1] - ay;
    const n = Math.max(1, Math.ceil(Math.sqrt(dx * dx + dy * dy) / step));
    const invN = 1 / n;
    let segCount = 0;
    let lastX = 0;
    let lastY = 0;
    for (let s = i === 1 ? 0 : 1; s <= n; s += 1) {
      const t = s * invN;
      const x = ax + dx * t;
      const y = ay + dy * t;
      if (keep(x, y)) {
        if (cur.length === 0) {
          cur.push([x, y]);
          segCount = 0;
        } else {
          lastX = x;
          lastY = y;
          segCount += 1;
        }
      } else {
        if (segCount > 0) {
          cur.push([lastX, lastY]);
          segCount = 0;
        }
        if (cur.length >= 2) runs.push(cur);
        cur = [];
      }
    }
    if (segCount > 0) {
      cur.push([lastX, lastY]);
    }
  }
  if (cur.length >= 2) runs.push(cur);
  return runs.map((r) => simplifyRdp(r, 0.05).map(roundPt));
}

/** Removes every non-elevated street portion within `clearance + halfWidth` of a polygon. */
function cutStreetsAroundPolygon(layout: StreetLayoutScene, poly: readonly Vec2[], clearance: number): void {
  cutStreetsAroundPolygons(layout, [poly], clearance);
}

function cutOneStreetAroundPolys(
  st: StreetSegment,
  pts: readonly Vec2[],
  sMinX: number,
  sMinY: number,
  sMaxX: number,
  sMaxY: number,
  need: number,
  need1: number,
  polys: ReadonlyArray<readonly Vec2[]>,
  pMinX: Float64Array,
  pMinY: Float64Array,
  pMaxX: Float64Array,
  pMaxY: Float64Array,
  out: StreetSegment[],
): void {
  let hitPolys: Array<readonly Vec2[]> | null = null;
  const pn = polys.length;
  for (let pi = 0; pi < pn; pi += 1) {
    if (sMaxX + need1 < pMinX[pi] || sMinX - need1 > pMaxX[pi] || sMaxY + need1 < pMinY[pi] || sMinY - need1 > pMaxY[pi]) continue;
    if (polyPolylineCloserThan(polys[pi], pts, need)) {
      if (!hitPolys) hitPolys = [polys[pi]];
      else hitPolys.push(polys[pi]);
    }
  }
  if (!hitPolys) {
    out.push(st);
    return;
  }
  const hits = hitPolys;
  const req = need + 0.35;
  const runs = splitPolylineByPredicate(
    pts,
    (x, y) => {
      for (let hi = 0; hi < hits.length; hi += 1) {
        const h = hits[hi];
        if (pointInOpenPolyXY(x, y, h) || openRingWithinDist(x, y, h, req)) return false;
      }
      return true;
    },
    1.0,
  );
  let k = 0;
  for (let ri = 0; ri < runs.length; ri += 1) {
    const run = runs[ri];
    if (polylineLength(run) < 6) continue;
    out.push({ ...st, id: k === 0 ? st.id : `${st.id}-c${k}`, points: run });
    k += 1;
  }
}

function cutStreetsAroundPolygons(
  layout: StreetLayoutScene,
  polys: ReadonlyArray<readonly Vec2[]>,
  clearance: number,
): void {
  const pn = polys.length;
  if (pn === 0) return;
  const pMinX = new Float64Array(pn);
  const pMinY = new Float64Array(pn);
  const pMaxX = new Float64Array(pn);
  const pMaxY = new Float64Array(pn);
  let uMinX = Infinity;
  let uMinY = Infinity;
  let uMaxX = -Infinity;
  let uMaxY = -Infinity;
  for (let pi = 0; pi < pn; pi += 1) {
    const pb = bboxOfPts(polys[pi]);
    pMinX[pi] = pb.minX;
    pMinY[pi] = pb.minY;
    pMaxX[pi] = pb.maxX;
    pMaxY[pi] = pb.maxY;
    if (pb.minX < uMinX) uMinX = pb.minX;
    if (pb.minY < uMinY) uMinY = pb.minY;
    if (pb.maxX > uMaxX) uMaxX = pb.maxX;
    if (pb.maxY > uMaxY) uMaxY = pb.maxY;
  }
  const streets = layout.streets;
  const nSt = streets.length;
  const out: StreetSegment[] = [];
  for (let si = 0; si < nSt; si += 1) {
    const st = streets[si];
    const pts = st.points;
    const len = pts.length;
    if (st.elevated || len < 2) {
      out.push(st);
      continue;
    }
    const need = st.width * 0.5 + clearance;
    const need1 = need + 1;
    let sMinX: number;
    let sMaxX: number;
    let sMinY: number;
    let sMaxY: number;
    if (len === 2) {
      const a0 = pts[0][0];
      const a1 = pts[0][1];
      const b0 = pts[1][0];
      const b1 = pts[1][1];
      sMinX = a0 < b0 ? a0 : b0;
      sMaxX = a0 > b0 ? a0 : b0;
      sMinY = a1 < b1 ? a1 : b1;
      sMaxY = a1 > b1 ? a1 : b1;
    } else {
      sMinX = pts[0][0];
      sMaxX = sMinX;
      sMinY = pts[0][1];
      sMaxY = sMinY;
      for (let k = 1; k < len; k += 1) {
        const px = pts[k][0];
        const py = pts[k][1];
        if (px < sMinX) sMinX = px;
        else if (px > sMaxX) sMaxX = px;
        if (py < sMinY) sMinY = py;
        else if (py > sMaxY) sMaxY = py;
      }
    }
    if (sMaxX + need1 < uMinX || sMinX - need1 > uMaxX || sMaxY + need1 < uMinY || sMinY - need1 > uMaxY) {
      out.push(st);
      continue;
    }
    let mayHit = false;
    for (let pi = 0; pi < pn; pi += 1) {
      if (sMaxX + need1 >= pMinX[pi] && sMinX - need1 <= pMaxX[pi] && sMaxY + need1 >= pMinY[pi] && sMinY - need1 <= pMaxY[pi]) {
        mayHit = true;
        break;
      }
    }
    if (!mayHit) {
      out.push(st);
      continue;
    }
    cutOneStreetAroundPolys(st, pts, sMinX, sMinY, sMaxX, sMaxY, need, need1, polys, pMinX, pMinY, pMaxX, pMaxY, out);
  }
  layout.streets = out;
}

function getLandmarkHalfSizes(size: CityLandmarkSize, mpu = 3.0): [number, number] {
  const isMega = mpu >= 4.5;
  switch (size) {
    case 'monumental':
      return isMega ? [33, 24] : [36, 26];
    case 'large':
      return isMega ? [20, 15] : [23, 17];
    case 'medium':
      return isMega ? [13.5, 10] : [16, 12];
    case 'small':
      return isMega ? [10, 7.5] : [11.5, 8.5];
  }
}

function preferredZoneForLandmarkCategory(category: CityLandmarkCategory): CityUrbanZoneArchetype {
  switch (category) {
    case 'palace':
    case 'cathedral':
    case 'academy':
    case 'library':
      return 'royal_civic';
    case 'market':
    case 'inn':
    case 'tavern':
    case 'adventurer_guild':
      return 'commercial_bustling';
    case 'smith':
    case 'alchemy_guild':
    case 'harbor':
    case 'station':
      return 'workshop_harbor';
    case 'black_market':
      return 'slum_tenement';
    case 'custom':
      return 'noble_wealthy';
    case 'guardhouse':
    case 'hospital':
    default:
      return 'residential_middle';
  }
}

function buildLandmarkFootprint(
  cx: number,
  cy: number,
  size: CityLandmarkSize,
  category: CityLandmarkCategory,
  angle: number,
  mpu = 3.0,
): { footprint: Vec2[]; courtyard?: Vec2[] } {
  const [hw, hh] = getLandmarkHalfSizes(size, mpu);
  const footprint = closeRing(ensurePositiveWinding(makeRectPoly(cx, cy, hw, hh, angle).map(roundPt)));
  if (category === 'palace') {
    const courtyard = closeRing(ensurePositiveWinding(makeRectPoly(cx, cy, hw * 0.56, hh * 0.54, angle).map(roundPt)));
    return { footprint, courtyard };
  }
  if (category === 'academy' || category === 'cathedral' || category === 'library') {
    const courtyard = closeRing(ensurePositiveWinding(makeRectPoly(cx, cy, hw * 0.42, hh * 0.42, angle).map(roundPt)));
    return { footprint, courtyard };
  }
  return { footprint };
}

function lmZoneToCode(z: CityUrbanZoneArchetype): number {
  return z === 'royal_civic'
    ? 0
    : z === 'noble_wealthy'
      ? 1
      : z === 'commercial_bustling'
        ? 2
        : z === 'workshop_harbor'
          ? 3
          : z === 'slum_tenement'
            ? 4
            : 5;
}

function lmParseDir(name: string): { north: boolean; south: boolean; east: boolean; west: boolean } {
  const hasN = /北|玄武/.test(name);
  const hasS = /南|朱雀/.test(name);
  const hasE = /东|青龙/.test(name);
  const hasW = /西|白虎/.test(name);
  return { north: hasN && !hasS, south: hasS && !hasN, east: hasE && !hasW, west: hasW && !hasE };
}

function lmResolveDir(spec: CityLandmarkSpec): {
  north: boolean;
  south: boolean;
  east: boolean;
  west: boolean;
  explicit: boolean;
} {
  const hint = spec.compassHint;
  if (hint && hint !== 'center') {
    return {
      north: hint === 'north' || hint === 'northeast' || hint === 'northwest',
      south: hint === 'south' || hint === 'southeast' || hint === 'southwest',
      east: hint === 'east' || hint === 'northeast' || hint === 'southeast',
      west: hint === 'west' || hint === 'northwest' || hint === 'southwest',
      explicit: true,
    };
  }
  const parsed = lmParseDir(spec.name);
  return { ...parsed, explicit: false };
}

function lmRingOf(
  x: number,
  y: number,
  wallCount: number,
  ringCaches: readonly PolyCache[],
  cityCx: number,
  cityCy: number,
  outerRad: number,
): CityLandmarkRingHint {
  if (wallCount === 3) {
    if (pointInPolyCache(x, y, ringCaches[2])) return 'palace';
    if (pointInPolyCache(x, y, ringCaches[1])) return 'inner';
    return 'outer';
  }
  if (wallCount === 2) return pointInPolyCache(x, y, ringCaches[1]) ? 'palace' : 'outer';
  const d = Math.hypot(x - cityCx, y - cityCy);
  return d < outerRad * 0.36 ? 'inner' : d < outerRad * 0.68 ? 'middle' : 'outer';
}

interface LandmarkValidCtx {
  width: number;
  height: number;
  wallCount: number;
  clear: number;
  outerCache: PolyCache;
  candRole: readonly CityLandmarkRingHint[];
  placed: readonly RenderedCityLandmark[];
  placedPolys: ReadonlyArray<{ poly: Vec2[]; box: BBox4 }>;
  wallLines: ReadonlyArray<{ line: Vec2[]; half: number; box: BBox4 }>;
  waters: ReadonlyArray<{ open: Vec2[]; box: BBox4; cache: PolyCache }>;
  moats: ReadonlyArray<{
    outer: Vec2[];
    outerClosed: Vec2[];
    inner: Vec2[] | null;
    innerClosed: Vec2[] | null;
    box: BBox4;
    innerCx: number;
    innerCy: number;
    innerSafeRadSq: number;
  }>;
  roadSegs: ReadonlyArray<{ a: Vec2; b: Vec2; half: number; cuttable: boolean; box: BBox4 }>;
  roadSegGrid: FlatSpatialGrid<number>;
  roadSegVisit: Int32Array;
  roadSegStamp: number;
  fp4: [Vec2, Vec2, Vec2, Vec2];
  fpBox: BBox4;
  curDesiredRing: CityLandmarkRingHint | undefined;
  curIsPalace: boolean;
  curWx: number;
  curWy: number;
  curHx: number;
  curHy: number;
  curExtX: number;
  curExtY: number;
}

function lmValidAt(
  v: LandmarkValidCtx,
  ci: number,
  x: number,
  y: number,
  strictRing: boolean,
  cutLevel: 0 | 1 | 2,
): boolean {
  const CLEAR = v.clear;
  if (strictRing && v.curDesiredRing && v.wallCount >= 2) {
    const r = v.candRole[ci];
    if (v.wallCount === 3) {
      if (r !== v.curDesiredRing && !(v.curDesiredRing === 'middle' && r !== 'palace')) return false;
    } else if (v.curDesiredRing === 'palace') {
      if (r !== 'palace') return false;
    } else if (v.curDesiredRing === 'outer') {
      if (r !== 'outer') return false;
    }
  }
  const minX = x - v.curExtX;
  const maxX = x + v.curExtX;
  const minY = y - v.curExtY;
  const maxY = y + v.curExtY;
  if (minX < 6 || minY < 6 || maxX > v.width - 6 || maxY > v.height - 6) return false;
  const p0x = x - v.curWx - v.curHx;
  const p0y = y - v.curWy - v.curHy;
  const p1x = x + v.curWx - v.curHx;
  const p1y = y + v.curWy - v.curHy;
  const p2x = x + v.curWx + v.curHx;
  const p2y = y + v.curWy + v.curHy;
  const p3x = x - v.curWx + v.curHx;
  const p3y = y - v.curWy + v.curHy;
  const outerCache = v.outerCache;
  if (
    !pointInPolyCache(p0x, p0y, outerCache) ||
    !pointInPolyCache(p1x, p1y, outerCache) ||
    !pointInPolyCache(p2x, p2y, outerCache) ||
    !pointInPolyCache(p3x, p3y, outerCache)
  ) {
    return false;
  }
  const fp4 = v.fp4;
  fp4[0][0] = p0x;
  fp4[0][1] = p0y;
  fp4[1][0] = p1x;
  fp4[1][1] = p1y;
  fp4[2][0] = p2x;
  fp4[2][1] = p2y;
  fp4[3][0] = p3x;
  fp4[3][1] = p3y;
  const fpBox = v.fpBox;
  fpBox.minX = minX;
  fpBox.maxX = maxX;
  fpBox.minY = minY;
  fpBox.maxY = maxY;
  const placedPolys = v.placedPolys;
  const firstIsPalace = v.placed.length > 0 && v.placed[0].category === 'palace' && !v.curIsPalace;
  for (let ppIdx = 0; ppIdx < placedPolys.length; ppIdx += 1) {
    const pp = placedPolys[ppIdx];
    const minGap = ppIdx === 0 && firstIsPalace ? 26 : 10;
    if (bboxGap4(fpBox, pp.box) >= minGap) continue;
    if (polyPolyCloserThan(fp4, pp.poly, minGap)) return false;
  }
  const wallLines = v.wallLines;
  for (let wi = 0; wi < wallLines.length; wi += 1) {
    const wl = wallLines[wi];
    const lim = wl.half + CLEAR;
    if (maxX + lim + 0.5 < wl.box.minX || minX - lim - 0.5 > wl.box.maxX || maxY + lim + 0.5 < wl.box.minY || minY - lim - 0.5 > wl.box.maxY) {
      continue;
    }
    if (polyPolylineCloserThan(fp4, wl.line, lim)) return false;
  }
  const waters = v.waters;
  for (let wi = 0; wi < waters.length; wi += 1) {
    const w = waters[wi];
    if (bboxOutsidePolyBands(minX, minY, maxX, maxY, CLEAR + 0.5, w.cache)) continue;
    if (pointInPolyCache(p0x, p0y, w.cache)) return false;
    if (
      polyCacheSegCloserThan(w.cache, p0x, p0y, p1x, p1y, CLEAR) ||
      polyCacheSegCloserThan(w.cache, p1x, p1y, p2x, p2y, CLEAR) ||
      polyCacheSegCloserThan(w.cache, p2x, p2y, p3x, p3y, CLEAR) ||
      polyCacheSegCloserThan(w.cache, p3x, p3y, p0x, p0y, CLEAR)
    ) {
      return false;
    }
    if (pointInOpenPolyXY(w.open[0][0], w.open[0][1], fp4)) return false;
  }
  const moats = v.moats;
  for (let mi = 0; mi < moats.length; mi += 1) {
    const m = moats[mi];
    if (maxX + CLEAR + 0.5 < m.box.minX || minX - CLEAR - 0.5 > m.box.maxX || maxY + CLEAR + 0.5 < m.box.minY || minY - CLEAR - 0.5 > m.box.maxY) {
      continue;
    }
    if (m.innerSafeRadSq > 0) {
      const dx0 = minX - m.innerCx;
      const dx1 = maxX - m.innerCx;
      const dy0 = minY - m.innerCy;
      const dy1 = maxY - m.innerCy;
      const maxDx = Math.abs(dx0) > Math.abs(dx1) ? dx0 : dx1;
      const maxDy = Math.abs(dy0) > Math.abs(dy1) ? dy0 : dy1;
      if (maxDx * maxDx + maxDy * maxDy < m.innerSafeRadSq) continue;
    }
    if (polyPolylineCloserThan(fp4, m.outerClosed, CLEAR)) return false;
    if (m.innerClosed && polyPolylineCloserThan(fp4, m.innerClosed, CLEAR)) return false;
    for (let k = 0; k < 4; k += 1) {
      const p = fp4[k];
      if (pointInOpenPolyXY(p[0], p[1], m.outer) && !(m.inner && pointInOpenPolyXY(p[0], p[1], m.inner))) return false;
    }
  }
  const roadSegs = v.roadSegs;
  if (roadSegs.length > 0) {
    v.roadSegStamp += 1;
    const curRS = v.roadSegStamp;
    const grid = v.roadSegGrid;
    const rgInv = grid.invCell;
    const rgCols = grid.cols;
    const rgMaxC = rgCols - 1;
    const rgMaxR = grid.rows - 1;
    const rgCells = grid.cells;
    const visit = v.roadSegVisit;
    const fx0 = minX * rgInv;
    const fx1 = maxX * rgInv;
    const fy0 = minY * rgInv;
    const fy1 = maxY * rgInv;
    const c0 = fx0 <= 0 ? 0 : fx0 >= rgMaxC ? rgMaxC : fx0 | 0;
    const c1 = fx1 <= 0 ? 0 : fx1 >= rgMaxC ? rgMaxC : fx1 | 0;
    const r0 = fy0 <= 0 ? 0 : fy0 >= rgMaxR ? rgMaxR : fy0 | 0;
    const r1 = fy1 <= 0 ? 0 : fy1 >= rgMaxR ? rgMaxR : fy1 | 0;
    for (let gr = r0; gr <= r1; gr += 1) {
      const off = gr * rgCols;
      for (let gc = c0; gc <= c1; gc += 1) {
        const bucket = rgCells[off + gc];
        if (!bucket) continue;
        for (let k = 0; k < bucket.length; k += 1) {
          const rIdx = bucket[k];
          if (visit[rIdx] === curRS) continue;
          visit[rIdx] = curRS;
          const rs = roadSegs[rIdx];
          if (rs.cuttable && (cutLevel >= 2 || (cutLevel >= 1 && v.curIsPalace))) continue;
          const lim = rs.half + CLEAR;
          if (maxX + lim + 0.5 < rs.box.minX || minX - lim - 0.5 > rs.box.maxX || maxY + lim + 0.5 < rs.box.minY || minY - lim - 0.5 > rs.box.maxY) {
            continue;
          }
          if (polySegCloserThan(fp4, rs.a[0], rs.a[1], rs.b[0], rs.b[1], lim)) return false;
        }
      }
    }
  }
  return true;
}

const LM_RING_BONUS_LUT: readonly Int16Array[] = [
  new Int16Array([400, 120, -200, -200]),
  new Int16Array([150, 350, -120, -120]),
  new Int16Array([-100, 140, 300, 90]),
  new Int16Array([-220, -220, 140, 340]),
  new Int16Array([0, 0, 0, 0]),
];

function lmScoreAllCandidates(
  nCand: number,
  candX: Float64Array,
  candY: Float64Array,
  candRoleCode: Uint8Array,
  candZoneCode: Uint8Array | null,
  candNearWall65: Uint8Array | null,
  candNearWall48: Uint8Array | null,
  candWaterD: Float64Array | null,
  scores: Float64Array,
  topKIdx: Int32Array,
  topKScore: Float64Array,
  ringBonus: Int16Array,
  prefZoneCode: number,
  royalPenalty: number,
  isPalace: boolean,
  isImpPalace: boolean,
  impEwThresh: number,
  palHubMul: number,
  hubX: number,
  hubY: number,
  hasDir: boolean,
  dirE: boolean,
  dirW: boolean,
  dirN: boolean,
  dirS: boolean,
  cxPlus: number,
  cxMinus: number,
  cyMinus: number,
  cyPlus: number,
  useWater: boolean,
  multiWater: boolean,
  rng: Prng,
): { topN: number; maxScore: number; bestScoreIdx: number } {
  const TOP_K = topKIdx.length;
  let topN = 0;
  let maxScore = -1e18;
  let bestScoreIdx = 0;
  const rb0 = ringBonus[0];
  const rb1 = ringBonus[1];
  const rb2 = ringBonus[2];
  const rb3 = ringBonus[3];
  for (let ci = 0; ci < nCand; ci += 1) {
    const x = candX[ci];
    const y = candY[ci];
    const rc = candRoleCode[ci];
    let score = rc === 0 ? rb0 : rc === 1 ? rb1 : rc === 2 ? rb2 : rb3;
    if (isPalace) {
      const dxH = x - hubX;
      const dyH = y - hubY;
      score += 420 - Math.sqrt(dxH * dxH + dyH * dyH) * palHubMul;
      if (isImpPalace) score += y <= impEwThresh ? 520 : -900;
      if (candNearWall65 && candNearWall65[ci]) score -= 500;
    }
    if (hasDir) {
      if (dirE) score += x > cxPlus ? 1400 + (x - cxPlus) * 1.4 : -1400 - (cxPlus - x) * 1.4;
      if (dirW) score += x < cxMinus ? 1400 + (cxMinus - x) * 1.4 : -1400 - (x - cxMinus) * 1.4;
      if (dirN) score += y < cyMinus ? 1400 + (cyMinus - y) * 1.4 : -1400 - (y - cyMinus) * 1.4;
      if (dirS) score += y > cyPlus ? 1400 + (y - cyPlus) * 1.4 : -1400 - (cyPlus - y) * 1.4;
    }
    if (candZoneCode) {
      const zc = candZoneCode[ci];
      if (zc === prefZoneCode) score += 260;
      else if (zc === 1) score += royalPenalty;
    }
    if (useWater) {
      const minWD = candWaterD![ci];
      score += minWD <= 50 ? 940 - Math.abs(minWD - 20) * 10 : -420 - minWD * 3;
      if (multiWater && candNearWall48 && candNearWall48[ci]) score -= 420;
    }
    if (topN === TOP_K && score + 24 <= topKScore[TOP_K - 1] && score < maxScore - 204) {
      scores[ci] = score;
      continue;
    }
    const s = score + (rng.next() * 48 - 24);
    scores[ci] = s;
    if (s > maxScore) {
      maxScore = s;
      bestScoreIdx = ci;
    }
    if (topN < TOP_K || s > topKScore[TOP_K - 1]) {
      let pos = topN < TOP_K ? topN : TOP_K - 1;
      if (topN < TOP_K) topN += 1;
      while (pos > 0 && topKScore[pos - 1] < s) {
        topKScore[pos] = topKScore[pos - 1];
        topKIdx[pos] = topKIdx[pos - 1];
        pos -= 1;
      }
      topKScore[pos] = s;
      topKIdx[pos] = ci;
    }
  }
  return { topN, maxScore, bestScoreIdx };
}

function placeTierLandmarksAndClaimParcels(
  tier: CityTierSpec,
  landmarkSpecs: readonly CityLandmarkSpec[],
  layout: StreetLayoutScene,
  settlements: SettlementEntity[],
  width: number,
  height: number,
  rng: Prng,
  terraceRing: readonly Vec2[],
  ringRolesByBlockId: Map<string, CityLandmarkRingHint>,
  zonePlan: CityZonePlan | null = null,
  plinthExclusionRing?: readonly Vec2[],
): RenderedCityLandmark[] {
  if (landmarkSpecs.length === 0) return [];
  const CLEAR = 3.5;
  const mpu = layout.metersPerUnit ?? 3.0;
  const walls = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  const wallLines = walls.flatMap((w) =>
    (w.segments && w.segments.length > 0 ? w.segments : [closeRing(stripClosingDuplicate(w.outerRing))]).map((line) => ({
      line,
      half: w.thickness * 0.5,
      box: bboxOfPts(line),
    })),
  );
  const waters = layout.waterFeatures.map((wf) => {
    const cache = buildPolyCache(wf.polygon);
    return {
      open: cache.open,
      box: { minX: cache.minX, minY: cache.minY, maxX: cache.maxX, maxY: cache.maxY },
      cache,
    };
  });
  const moats = walls
    .filter((w) => w.hasMoat && w.moatOuterRing)
    .map((w) => {
      const outer = stripClosingDuplicate(w.moatOuterRing!);
      const inner = w.moatInnerRing ? stripClosingDuplicate(w.moatInnerRing) : null;
      let innerCx = 0;
      let innerCy = 0;
      let innerSafeRadSq = -1;
      if (inner && inner.length >= 3) {
        const ic = polygonCentroid(inner);
        innerCx = ic[0];
        innerCy = ic[1];
        if (pointInOpenPolyXY(innerCx, innerCy, inner)) {
          const minR = minDistToOpenRing(innerCx, innerCy, inner) - (CLEAR + 1.0);
          if (minR > 0) innerSafeRadSq = minR * minR;
        }
      }
      return {
        outer,
        outerClosed: [...outer, outer[0]],
        inner,
        innerClosed: inner ? [...inner, inner[0]] : null,
        box: bboxOfPts(outer),
        innerCx,
        innerCy,
        innerSafeRadSq,
      };
    });
  const roadSegs: Array<{ a: Vec2; b: Vec2; half: number; cuttable: boolean; box: BBox4 }> = [];
  const roadSegGrid = new FlatSpatialGrid<number>(width + 64, height + 64, 48);
  for (const st of layout.streets) {
    if (st.elevated || st.points.length < 2 || st.id.startsWith('st-sub-')) continue;
    const cuttable = st.id.startsWith('st-art-in-') || st.id.startsWith('st-imp-axis-') || st.id.startsWith('st-port-fan-');
    const half = st.width * 0.5;
    const pad = half + CLEAR + 1;
    for (let i = 1; i < st.points.length; i += 1) {
      const a = st.points[i - 1];
      const b = st.points[i];
      const box = bboxOfSeg(a, b);
      const rIdx = roadSegs.length;
      roadSegs.push({ a, b, half, cuttable, box });
      roadSegGrid.insert(box.minX - pad, box.minY - pad, box.maxX + pad, box.maxY + pad, rIdx);
    }
  }
  const outerOpen = stripClosingDuplicate(terraceRing);
  const outerCache = buildPolyCache(outerOpen);
  const plinthCache =
    plinthExclusionRing && plinthExclusionRing.length >= 3 ? buildPolyCache(plinthExclusionRing) : null;
  const ringCaches = walls.map((w) => buildPolyCache(w.outerRing));
  const hub: Vec2 =
    walls.length >= 2
      ? [ringCaches[ringCaches.length - 1].cx, ringCaches[ringCaches.length - 1].cy]
      : layout.coreCenter ?? [width * 0.5, height * 0.5];

  const sizeWeight: Record<CityLandmarkSize, number> = { monumental: 4, large: 3, medium: 2, small: 1 };
  const ordered = [...landmarkSpecs].sort((a, b) => {
    const pa = a.category === 'palace' ? 20 : a.category === 'harbor' ? 12 : 0;
    const pb = b.category === 'palace' ? 20 : b.category === 'harbor' ? 12 : 0;
    if (pa !== pb) return pb - pa;
    return sizeWeight[b.size ?? 'medium'] - sizeWeight[a.size ?? 'medium'];
  });

  // Candidate anchor points: block centroids (+ lattice on smaller cities), spatially deduplicated on megacities!
  const candPts: Vec2[] = [];
  const candBlkZone: Array<CityUrbanZoneArchetype | undefined> = [];
  const blkClaimCache: Array<{ blk: StreetBlockZone; open: Vec2[]; bb: BBox4; area: number; c: Vec2 }> = [];
  const thinCands = layout.blocks.length >= 1250;
  const thinInv = 1 / 24;
  const thinCols = thinCands ? Math.max(1, Math.ceil((outerCache.maxX - outerCache.minX) * thinInv) + 2) : 1;
  const thinRows = thinCands ? Math.max(1, Math.ceil((outerCache.maxY - outerCache.minY) * thinInv) + 2) : 1;
  const thinOcc = thinCands ? new Uint8Array(thinCols * thinRows) : null;
  const outerMinX = outerCache.minX;
  const outerMinY = outerCache.minY;
  for (let bi = 0; bi < layout.blocks.length; bi += 1) {
    const blk = layout.blocks[bi];
    if (blk.kind === 'farm') continue;
    const open = stripClosingDuplicate(blk.polygon);
    const on = open.length;
    if (on < 3) continue;
    let bMinX = open[0][0];
    let bMaxX = bMinX;
    let bMinY = open[0][1];
    let bMaxY = bMinY;
    let area2 = 0;
    let cxAcc = 0;
    let cyAcc = 0;
    let ax = open[on - 1][0];
    let ay = open[on - 1][1];
    for (let k = 0; k < on; k += 1) {
      const bx = open[k][0];
      const by = open[k][1];
      if (bx < bMinX) bMinX = bx;
      else if (bx > bMaxX) bMaxX = bx;
      if (by < bMinY) bMinY = by;
      else if (by > bMaxY) bMaxY = by;
      const cr = ax * by - bx * ay;
      area2 += cr;
      cxAcc += (ax + bx) * cr;
      cyAcc += (ay + by) * cr;
      ax = bx;
      ay = by;
    }
    const area = area2 < 0 ? -area2 * 0.5 : area2 * 0.5;
    const c: Vec2 =
      area2 > -1e-8 && area2 < 1e-8
        ? polygonCentroid(open)
        : [cxAcc / (3 * area2), cyAcc / (3 * area2)];
    blkClaimCache.push({ blk, open, bb: { minX: bMinX, minY: bMinY, maxX: bMaxX, maxY: bMaxY }, area, c });
    if (pointInPolyCache(c[0], c[1], outerCache) && !(plinthCache && pointInPolyCache(c[0], c[1], plinthCache))) {
      if (thinOcc) {
        const za = blk.zoneArchetype;
        const keepAlways = za === 'royal_civic' || za === 'noble_wealthy' || za === 'workshop_harbor';
        const tc = clamp(((c[0] - outerMinX) * thinInv) | 0, 0, thinCols - 1);
        const tr = clamp(((c[1] - outerMinY) * thinInv) | 0, 0, thinRows - 1);
        const slot = tr * thinCols + tc;
        if (!keepAlways && thinOcc[slot] === 1) continue;
        thinOcc[slot] = 1;
      }
      candPts.push(c);
      candBlkZone.push(blk.zoneArchetype);
    }
  }
  if (!thinCands || candPts.length < 650) {
    const latStep = candPts.length >= 600 ? 36 : 22;
    const latHalf = latStep * 0.5;
    for (let y = outerCache.minY + latHalf; y < outerCache.maxY; y += latStep) {
      for (let x = outerCache.minX + latHalf; x < outerCache.maxX; x += latStep) {
        if (pointInPolyCache(x, y, outerCache) && !(plinthCache && pointInPolyCache(x, y, plinthCache))) {
          candPts.push([x, y]);
          candBlkZone.push(undefined);
        }
      }
    }
  }
  const outerRad = Math.max(outerCache.maxX - outerCache.minX, outerCache.maxY - outerCache.minY) * 0.5;
  const cityCenterRef = layout.coreCenter ?? hub;
  const cityCx = cityCenterRef[0];
  const cityCy = cityCenterRef[1];
  const needsWaterDist = ordered.some((s) => s.category === 'harbor' || (s.category !== 'palace' && s.districtHint === 'waterfront'));
  const needsWall65 = ringCaches.length > 0 && ordered.some((s) => s.category === 'palace');
  const needsWall48 = ringCaches.length > 0 && waters.length >= 2 && needsWaterDist;
  const nCand = candPts.length;
  const candX = new Float64Array(nCand);
  const candY = new Float64Array(nCand);
  const candRole = new Array<CityLandmarkRingHint>(nCand);
  const candRoleCode = new Uint8Array(nCand);
  const candZoneCode = zonePlan ? new Uint8Array(nCand) : null;
  const candNearWall65 = needsWall65 ? new Uint8Array(nCand) : null;
  const candNearWall48 = needsWall48 ? new Uint8Array(nCand) : null;
  const candWaterD = needsWaterDist && waters.length > 0 ? new Float64Array(nCand) : null;
  const outerWallOpen = ringCaches.length > 0 ? ringCaches[0].open : null;
  const outerWallCx = ringCaches.length > 0 ? ringCaches[0].cx : 0;
  const outerWallCy = ringCaches.length > 0 ? ringCaches[0].cy : 0;
  const outerMinRad = outerWallOpen ? minDistToOpenRing(outerWallCx, outerWallCy, outerWallOpen) : 0;
  const safeWall65Sq = outerMinRad > 66 ? (outerMinRad - 66) * (outerMinRad - 66) : -1;
  const safeWall48Sq = outerMinRad > 49 ? (outerMinRad - 49) * (outerMinRad - 49) : -1;
  const wallCount = walls.length;
  for (let ci = 0; ci < nCand; ci += 1) {
    const px = candPts[ci][0];
    const py = candPts[ci][1];
    candX[ci] = px;
    candY[ci] = py;
    const r = lmRingOf(px, py, wallCount, ringCaches, cityCx, cityCy, outerRad);
    candRole[ci] = r;
    candRoleCode[ci] = r === 'palace' ? 0 : r === 'inner' ? 1 : r === 'middle' ? 2 : 3;
    if (candZoneCode && zonePlan) {
      candZoneCode[ci] = lmZoneToCode(candBlkZone[ci] ?? zonePlan.resolveZoneAt(px, py).archetype);
    }
    if (outerWallOpen && (candNearWall65 || candNearWall48)) {
      const dxC = px - outerWallCx;
      const dyC = py - outerWallCy;
      const dCSq = dxC * dxC + dyC * dyC;
      if (candNearWall65 && dCSq >= safeWall65Sq && polyCacheWithinDist(px, py, ringCaches[0], 65)) {
        candNearWall65[ci] = 1;
      }
      if (candNearWall48 && dCSq >= safeWall48Sq && polyCacheWithinDist(px, py, ringCaches[0], 48)) {
        candNearWall48[ci] = 1;
      }
    }
    if (candWaterD) {
      let minWD = Infinity;
      for (let wi = 0; wi < waters.length; wi += 1) {
        const w = waters[wi];
        const capD = minWD < 65 ? minWD : 65;
        if (bboxOutsidePolyBands(px, py, px, py, capD, w.cache)) {
          if (minWD > 65) {
            const dxB = px < w.box.minX ? w.box.minX - px : px > w.box.maxX ? px - w.box.maxX : 0;
            const dyB = py < w.box.minY ? w.box.minY - py : py > w.box.maxY ? py - w.box.maxY : 0;
            const est = Math.max(66, Math.sqrt(dxB * dxB + dyB * dyB));
            if (est < minWD) minWD = est;
          }
          continue;
        }
        const d = pointInPolyCache(px, py, w.cache) ? 0 : polyCacheMinDist(px, py, w.cache, capD);
        if (d < minWD) minWD = d;
      }
      candWaterD[ci] = minWD;
    }
  }

  const placed: RenderedCityLandmark[] = [];
  const placedPolys: Array<{ poly: Vec2[]; box: BBox4 }> = [];
  const placedFpOpens: Vec2[][] = [];
  const claimedBlockIds = new Set<string>();
  const scores = new Float64Array(candPts.length);
  const topKIdx = new Int32Array(32);
  const topKScore = new Float64Array(32);
  const validCtx: LandmarkValidCtx = {
    width,
    height,
    wallCount,
    clear: CLEAR,
    outerCache,
    candRole,
    placed,
    placedPolys,
    wallLines,
    waters,
    moats,
    roadSegs,
    roadSegGrid,
    roadSegVisit: new Int32Array(Math.max(1, roadSegs.length)),
    roadSegStamp: 0,
    fp4: [
      [0, 0],
      [0, 0],
      [0, 0],
      [0, 0],
    ],
    fpBox: { minX: 0, minY: 0, maxX: 0, maxY: 0 },
    curDesiredRing: undefined,
    curIsPalace: false,
    curWx: 0,
    curWy: 0,
    curHx: 0,
    curHy: 0,
    curExtX: 0,
    curExtY: 0,
  };

  for (let i = 0; i < ordered.length; i += 1) {
    const spec = ordered[i];
    const meta = CITY_LANDMARK_CATEGORY_META[spec.category];
    const size: CityLandmarkSize = spec.size ?? meta.defaultSize;
    const colors = LANDMARK_COLOR_BY_CATEGORY[spec.category] ?? LANDMARK_COLOR_BY_CATEGORY.custom;
    const [hw, hh] = getLandmarkHalfSizes(size, mpu);
    const desiredRing = spec.ringHint;
    const preferredZone = preferredZoneForLandmarkCategory(spec.category);
    const isPalace = spec.category === 'palace';
    const isWaterfront = !isPalace && (spec.category === 'harbor' || spec.districtHint === 'waterfront');
    const angle = layout.morphology === 'imperial_grid' ? 0 : rng.range(-0.12, 0.12);
    validCtx.curDesiredRing = desiredRing;
    validCtx.curIsPalace = isPalace;
    const csA = Math.cos(angle);
    const snA = Math.sin(angle);
    validCtx.curWx = csA * hw;
    validCtx.curWy = snA * hw;
    validCtx.curHx = -snA * hh;
    validCtx.curHy = csA * hh;
    validCtx.curExtX = Math.abs(validCtx.curWx) + Math.abs(validCtx.curHx);
    validCtx.curExtY = Math.abs(validCtx.curWy) + Math.abs(validCtx.curHy);
    const lmDir = lmResolveDir(spec);

    const palHubMul = wallCount <= 1 ? 3.2 : 1.4;
    const isImpPalace = isPalace && layout.morphology === 'imperial_grid';
    const impEwThresh = isImpPalace
      ? computeImperialEwAxisY(cityCy, (outerCache.maxY - outerCache.minY) * 0.5) - hh - 10
      : 0;
    const ringBonusLut =
      LM_RING_BONUS_LUT[
        desiredRing === 'palace' ? 0 : desiredRing === 'inner' ? 1 : desiredRing === 'middle' ? 2 : desiredRing === 'outer' ? 3 : 4
      ];
    const royalPenalty = spec.category === 'black_market' ? -220 : spec.category === 'smith' ? -180 : 0;
    const { topN, maxScore, bestScoreIdx } = lmScoreAllCandidates(
      nCand,
      candX,
      candY,
      candRoleCode,
      candZoneCode,
      candNearWall65,
      candNearWall48,
      candWaterD,
      scores,
      topKIdx,
      topKScore,
      ringBonusLut,
      lmZoneToCode(preferredZone),
      royalPenalty,
      isPalace,
      isImpPalace,
      impEwThresh,
      palHubMul,
      hub[0],
      hub[1],
      lmDir.east || lmDir.west || lmDir.north || lmDir.south,
      lmDir.east,
      lmDir.west,
      lmDir.north,
      lmDir.south,
      cityCx + 18,
      cityCx - 18,
      cityCy - 18,
      cityCy + 18,
      isWaterfront && candWaterD !== null,
      waters.length >= 2,
      rng,
    );
    let bestPt: Vec2 | null = null;
    for (let k = 0; k < topN; k += 1) {
      const ci = topKIdx[k];
      if (lmValidAt(validCtx, ci, candX[ci], candY[ci], true, 1)) {
        bestPt = candPts[ci];
        break;
      }
    }
    if (!bestPt) {
      const topThreshold = maxScore - 180;
      const topIdx: number[] = [];
      for (let ci = 0; ci < nCand; ci += 1) {
        if (scores[ci] >= topThreshold) topIdx.push(ci);
      }
      topIdx.sort((a, b) => scores[b] - scores[a]);
      for (let k = topN; k < topIdx.length; k += 1) {
        const ci = topIdx[k];
        if (lmValidAt(validCtx, ci, candX[ci], candY[ci], true, 1)) {
          bestPt = candPts[ci];
          break;
        }
      }
      if (!bestPt) {
        const restIdx: number[] = [];
        for (let ci = 0; ci < nCand; ci += 1) {
          if (scores[ci] < topThreshold) restIdx.push(ci);
        }
        restIdx.sort((a, b) => scores[b] - scores[a]);
        const orderedIdx = topIdx.concat(restIdx);
        const passes: Array<[boolean, 0 | 1 | 2]> = [
          [true, 1],
          [false, 1],
          [true, 2],
          [false, 2],
        ];
        for (let pi = 0; pi < passes.length; pi += 1) {
          const [strict, cut] = passes[pi];
          const startK = pi === 0 ? topIdx.length : 0;
          for (let k = startK; k < orderedIdx.length && k < 6000; k += 1) {
            const ci = orderedIdx[k];
            if (lmValidAt(validCtx, ci, candX[ci], candY[ci], strict, cut)) {
              bestPt = candPts[ci];
              break;
            }
          }
          if (bestPt) break;
        }
      }
    }
    if (!bestPt) {
      bestPt = nCand > 0 ? candPts[bestScoreIdx] : [outerCache.cx, outerCache.cy];
    }

    const { footprint, courtyard } = buildLandmarkFootprint(bestPt[0], bestPt[1], size, spec.category, angle, mpu);
    const fpOpen = stripClosingDuplicate(footprint);
    const fpBb = bboxOfPts(fpOpen);
    placedPolys.push({ poly: fpOpen, box: fpBb });

    // Claim ONLY parcels genuinely dominated by the landmark (>= 38% footprint coverage or tiny < 240u² core)
    // so neighboring 300-600u² trapezoid blocks keep their fillable urban fabric right up to the +3.5u clearance halo!
    const fpMinX4 = fpBb.minX - 4;
    const fpMaxX4 = fpBb.maxX + 4;
    const fpMinY4 = fpBb.minY - 4;
    const fpMaxY4 = fpBb.maxY + 4;
    for (let bci = 0; bci < blkClaimCache.length; bci += 1) {
      const bc = blkClaimCache[bci];
      const blkBb = bc.bb;
      if (blkBb.maxX < fpMinX4 || blkBb.minX > fpMaxX4 || blkBb.maxY < fpMinY4 || blkBb.minY > fpMaxY4) continue;
      const blk = bc.blk;
      if (claimedBlockIds.has(blk.id)) continue;
      const blkOpen = bc.open;
      const blkArea = bc.area;
      let insideSamples = 0;
      let hitSamples = 0;
      const gridN = 5;
      for (let iy = 0; iy < gridN; iy += 1) {
        const sy = blkBb.minY + ((iy + 0.5) / gridN) * (blkBb.maxY - blkBb.minY);
        for (let ix = 0; ix < gridN; ix += 1) {
          const sx = blkBb.minX + ((ix + 0.5) / gridN) * (blkBb.maxX - blkBb.minX);
          if (!pointInOpenPolyXY(sx, sy, blkOpen)) continue;
          insideSamples += 1;
          if (pointInOpenPolyXY(sx, sy, fpOpen)) hitSamples += 1;
        }
      }
      const coverFrac = insideSamples > 0 ? hitSamples / insideSamples : 0;
      const c = bc.c;
      const claimThreshold = blk.zoneArchetype === 'slum_tenement' ? 0.30 : 0.14;
      const dominated =
        coverFrac >= claimThreshold || (blkArea < 240 && pointInOpenPolyXY(c[0], c[1], fpOpen));
      if (dominated) {
        claimedBlockIds.add(blk.id);
        blk.buildings = [];
        blk.courtyard = undefined;
        blk.hasCourtyardGarden = false;
        blk.kind = 'plaza';
        ringRolesByBlockId.set(blk.id, ringRolesByBlockId.get(blk.id) ?? 'outer');
      }
    }
    // Batch-cut all landmark forecourts in a single street pass after placement (roadSegs excludes st-sub-*)
    placedFpOpens.push(fpOpen);

    const entityId = `lm-ent-${tier.id}-${spec.id}`;
    placed.push({
      id: spec.id,
      entityId,
      name: spec.name,
      category: spec.category,
      size,
      position: roundPt(bestPt),
      footprint,
      ...(courtyard ? { courtyard } : {}),
      accentColor: colors.accent,
      roofColor: colors.roof,
      ...(spec.summary ? { summary: spec.summary } : {}),
    });

    settlements.push({
      id: entityId,
      name: spec.name,
      kind: 'landmark',
      position: roundPt(bestPt),
      population: size === 'monumental' ? 1200 : size === 'large' ? 400 : 120,
      importance: size === 'monumental' ? 4 : size === 'large' ? 3 : 2,
      status: 'thriving',
      source: 'generated',
      extensions: {
        'wms.landmark': {
          landmarkId: spec.id,
          category: spec.category,
          size,
          tierId: tier.id,
          ...(spec.summary ? { summary: spec.summary } : {}),
        },
      },
    });
  }

  cutStreetsAroundPolygons(layout, placedFpOpens, CLEAR);
  return placed;
}

function estimateRibbonHalfWidths(wf: StreetWaterFeature): number[] {
  const cl = wf.centerline ?? [];
  const open = stripClosingDuplicate(wf.polygon);
  return cl.map((p) => minDistToOpenRing(p[0], p[1], open));
}

function bindNamedStreets(
  namedSpecs: readonly CityNamedStreetSpec[],
  layout: StreetLayoutScene,
  rng: Prng,
): void {
  if (namedSpecs.length === 0) return;
  const landmarks = layout.landmarks ?? [];
  const districtLabels = layout.districtLabels ?? [];
  const findLandmark = (name: string | undefined): RenderedCityLandmark | undefined => {
    if (!name) return undefined;
    return landmarks.find((l) => l.name === name) ?? landmarks.find((l) => l.name.includes(name) || name.includes(l.name));
  };
  const findLandmarkPos = (name: string | undefined): Vec2 | undefined => {
    if (!name) return undefined;
    const lm = findLandmark(name);
    if (lm) return lm.position;
    const exactDist = districtLabels.find((d) => d.name === name);
    if (exactDist) return exactDist.position;
    const partialDist = districtLabels.find((d) => d.name.includes(name) || name.includes(d.name));
    return partialDist?.position;
  };
  const isCoastalName = (name: string): boolean => /海滨|滨海|海港|海岸|海畔|滨水|海风|帆.*大道|港.*大道/.test(name);
  const usedStreetIds = new Set<string>();
  const waterCaches = layout.waterFeatures.map((wf) => buildPolyCache(wf.polygon));
  const mpu = layout.metersPerUnit ?? 3.0;
  const walls = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  const wallLines = walls.flatMap((w) =>
    (w.segments && w.segments.length > 0 ? w.segments : [closeRing(stripClosingDuplicate(w.outerRing))]).map((line) => ({
      line,
      half: w.thickness * 0.5,
      box: bboxOfPts(line),
    })),
  );
  const lmCands = landmarks
    .map((lm) => {
      const open = stripClosingDuplicate(lm.footprint);
      return open.length >= 3 ? { open, box: bboxOfPts(open) } : null;
    })
    .filter((v): v is { open: Vec2[]; box: BBox4 } => v !== null);
  const outerWallShared = layout.walls?.[0] ?? layout.wall;
  const outerCacheShared = outerWallShared ? buildPolyCache(outerWallShared.outerRing) : null;
  void rng;

  for (let i = 0; i < namedSpecs.length; i += 1) {
    const spec = namedSpecs[i];
    const isElevated = spec.style === 'monumental_bridge' || spec.style === 'viaduct';

    if (isElevated) {
      const fromPt0 = findLandmarkPos(spec.connectsFrom);
      const toPt0 = findLandmarkPos(spec.connectsTo);
      const originLm = findLandmark(spec.connectsFrom);
      const destLm = findLandmark(spec.connectsTo);
      const outerCache = outerCacheShared;
      const maxSpanU = Math.min(340, Math.max(150, 1450 / Math.max(0.5, mpu)));
      const deckW = r2(clamp((spec.widthMeters ?? 26) / mpu, 7.5, 15.0));
      const primaryRiver = layout.waterFeatures.find(
        (wf) => (wf.kind === 'river' || wf.kind === 'canal') && wf.centerline && wf.centerline.length >= 2,
      );
      let monPts: Vec2[] | null = null;

      // Helper: test whether a polyline stays clear of every landmark footprint (+ deckW/2 + 3.6u)
      const lmLim = deckW * 0.5 + 3.6;
      const lineClearsLandmarks = (pts: readonly Vec2[]): boolean => {
        const pb = bboxOfPts(pts);
        for (let li = 0; li < lmCands.length; li += 1) {
          const lm = lmCands[li];
          if (pb.maxX + lmLim < lm.box.minX || pb.minX - lmLim > lm.box.maxX || pb.maxY + lmLim < lm.box.minY || pb.minY - lmLim > lm.box.maxY) {
            continue;
          }
          if (polyPolylineCloserThan(lm.open, pts, lmLim)) return false;
        }
        return true;
      };
      const lineWallPenalty = (pts: readonly Vec2[]): number => {
        const pb = bboxOfPts(pts);
        let pen = 0;
        for (let wi = 0; wi < wallLines.length; wi += 1) {
          const wl = wallLines[wi];
          const lim = wl.half + deckW * 0.5 + 3.4;
          if (pb.maxX + lim < wl.box.minX || pb.minX - lim > wl.box.maxX || pb.maxY + lim < wl.box.minY || pb.minY - lim > wl.box.maxY) {
            continue;
          }
          const limSq = lim * lim;
          for (let j = 1; j < pts.length; j += 1) {
            const p0 = pts[j - 1];
            const p1 = pts[j];
            const x0 = (p0[0] < p1[0] ? p0[0] : p1[0]) - lim;
            const x1 = (p0[0] > p1[0] ? p0[0] : p1[0]) + lim;
            const y0 = (p0[1] < p1[1] ? p0[1] : p1[1]) - lim;
            const y1 = (p0[1] > p1[1] ? p0[1] : p1[1]) + lim;
            for (let k = 1; k < wl.line.length; k += 1) {
              const a = wl.line[k - 1];
              const b = wl.line[k];
              if ((a[0] < x0 && b[0] < x0) || (a[0] > x1 && b[0] > x1)) continue;
              if ((a[1] < y0 && b[1] < y0) || (a[1] > y1 && b[1] > y1)) continue;
              if (segSegDistSqXY(a[0], a[1], b[0], b[1], p0[0], p0[1], p1[0], p1[1]) < limSq) {
                pen += 5000;
                break;
              }
            }
          }
        }
        return pen;
      };
      const spanCrossesWater = (a: Vec2, b: Vec2): boolean => {
        if (waterCaches.length === 0) return false;
        const steps = Math.max(10, Math.ceil(dist(a, b) / 4));
        for (let k = 1; k < steps; k += 1) {
          const t = k / steps;
          if (pointInAnyWater(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, waterCaches, 0)) return true;
        }
        return false;
      };

      // Check whether connectsFrom & connectsTo are both resolved and on the SAME side (or dry city) vs CROSS-RIVER
      const bothResolved = Boolean(fromPt0 && toPt0 && dist(fromPt0, toPt0) > 28);
      const endpointsCrossRiver = bothResolved && fromPt0 && toPt0 ? spanCrossesWater(fromPt0, toPt0) : false;

      // Case A: Cross-river monumental arch bridge (when river exists and endpoints cross river OR endpoints aren't both resolved on same bank)
      if (primaryRiver && primaryRiver.centerline && (!bothResolved || endpointsCrossRiver)) {
        const cl = primaryRiver.centerline;
        const hws = estimateRibbonHalfWidths(primaryRiver);
        const ordinaryBridges = primaryRiver.bridges ?? [];
        const total = polylineLength(cl);
        const projT = (p: Vec2): number => {
          let acc = 0;
          let bestD = Infinity;
          let bestT = 0.5;
          for (let k = 1; k < cl.length; k += 1) {
            const a = cl[k - 1];
            const b = cl[k];
            const seg = dist(a, b);
            const dx = b[0] - a[0];
            const dy = b[1] - a[1];
            const tt = seg > 1e-6 ? clamp(((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (seg * seg), 0, 1) : 0;
            const d = Math.hypot(a[0] + dx * tt - p[0], a[1] + dy * tt - p[1]);
            if (d < bestD) {
              bestD = d;
              bestT = (acc + seg * tt) / Math.max(1e-6, total);
            }
            acc += seg;
          }
          return bestT;
        };
        const tFrom = fromPt0 ? projT(fromPt0) : 0.5;
        const tTo = toPt0 ? projT(toPt0) : tFrom;
        const tPref = fromPt0 && toPt0 ? tFrom * 0.58 + tTo * 0.42 : tFrom;
        const wantDir =
          fromPt0 && toPt0 && dist(fromPt0, toPt0) > 20
            ? [(toPt0[0] - fromPt0[0]) / dist(fromPt0, toPt0), (toPt0[1] - fromPt0[1]) / dist(fromPt0, toPt0)]
            : null;
        let bestScore = -Infinity;
        let bestA: Vec2 | undefined;
        let bestB: Vec2 | undefined;

        const originLmR = originLm
          ? (() => {
              const ob = bboxOfPts(stripClosingDuplicate(originLm.footprint));
              return Math.hypot((ob.maxX - ob.minX) * 0.5, (ob.maxY - ob.minY) * 0.5) + deckW * 0.5 + 5.0;
            })()
          : 0;
        const destLmR = destLm
          ? (() => {
              const db = bboxOfPts(stripClosingDuplicate(destLm.footprint));
              return Math.hypot((db.maxX - db.minX) * 0.5, (db.maxY - db.minY) * 0.5) + deckW * 0.5 + 5.0;
            })()
          : 14;
        for (let t = 0.15; t <= 0.85; t += 0.02) {
          const s = samplePolylineAtT(cl, t);
          const hw = hws[clamp(Math.round(t * (hws.length - 1)), 0, hws.length - 1)] ?? 26;
          const halfSpan = clamp(hw + 16, 40, Math.min(maxSpanU * 0.48, 96));
          let A: Vec2 = [s.point[0] + s.normal[0] * halfSpan, s.point[1] + s.normal[1] * halfSpan];
          let B: Vec2 = [s.point[0] - s.normal[0] * halfSpan, s.point[1] - s.normal[1] * halfSpan];
          if (fromPt0 && dist(B, fromPt0) < dist(A, fromPt0)) {
            const tmp = A;
            A = B;
            B = tmp;
          }
          // Anchor A cleanly at origin landmark's forecourt edge if within reach
          if (originLm && fromPt0 && dist(A, fromPt0) < 125) {
            const dToRiver = dist(fromPt0, s.point);
            if (dToRiver > originLmR + hw * 0.65 && dToRiver + hw + 16 <= maxSpanU) {
              const ux = (s.point[0] - fromPt0[0]) / Math.max(1e-6, dToRiver);
              const uy = (s.point[1] - fromPt0[1]) / Math.max(1e-6, dToRiver);
              const edgeA: Vec2 = [fromPt0[0] + ux * originLmR, fromPt0[1] + uy * originLmR];
              if (!pointInAnyWater(edgeA[0], edgeA[1], waterCaches, 2.0)) A = edgeA;
            }
          }
          // Anchor B cleanly toward destination landmark/district forecourt edge if within reach
          if (toPt0 && dist(B, toPt0) < 125) {
            const dToRiver = dist(toPt0, s.point);
            if (dToRiver > destLmR + hw * 0.65 && dist(A, s.point) + dToRiver - destLmR <= maxSpanU) {
              const ux = (s.point[0] - toPt0[0]) / Math.max(1e-6, dToRiver);
              const uy = (s.point[1] - toPt0[1]) / Math.max(1e-6, dToRiver);
              const edgeB: Vec2 = [toPt0[0] + ux * destLmR, toPt0[1] + uy * destLmR];
              if (!pointInAnyWater(edgeB[0], edgeB[1], waterCaches, 2.0)) B = edgeB;
            }
          }
          if (outerCache && (!pointInPolyCache(A[0], A[1], outerCache) || !pointInPolyCache(B[0], B[1], outerCache))) continue;
          const chordLen = dist(A, B);
          if (chordLen > maxSpanU || chordLen < hw * 1.6) continue;
          if (!lineClearsLandmarks([A, B])) continue;
          const minOrd =
            ordinaryBridges.length > 0 ? Math.min(...ordinaryBridges.map((br) => dist(br.position, s.point))) : 999;
          const minOrdChord =
            ordinaryBridges.length > 0
              ? Math.min(...ordinaryBridges.map((br) => Math.sqrt(pointToSegDistSq(br.position[0], br.position[1], A[0], A[1], B[0], B[1]))))
              : 999;
          if (minOrd < 38 || minOrdChord < 38) continue;
          const wallPen = lineWallPenalty([A, B]);
          let dirBonus = 0;
          if (wantDir) {
            const bl = Math.max(1e-6, chordLen);
            const dot = ((B[0] - A[0]) * wantDir[0] + (B[1] - A[1]) * wantDir[1]) / bl;
            dirBonus = Math.max(0, dot) * 160;
          }
          const originProx = fromPt0 ? -Math.min(200, dist(A, fromPt0)) * 1.3 : 0;
          const destProx = toPt0 ? -Math.min(200, dist(B, toPt0)) * 0.9 : 0;
          const score = -Math.abs(t - tPref) * 700 + dirBonus + originProx + destProx - wallPen + Math.min(90, minOrd) * 0.6;
          if (score > bestScore) {
            bestScore = score;
            bestA = A;
            bestB = B;
          }
        }
        if (bestA && bestB && dist(bestA, bestB) > 25) {
          const mid: Vec2 = [(bestA[0] + bestB[0]) * 0.5, (bestA[1] + bestB[1]) * 0.5];
          monPts = [
            roundPt(bestA),
            roundPt([(bestA[0] + mid[0]) * 0.5, (bestA[1] + mid[1]) * 0.5]),
            roundPt(mid),
            roundPt([(mid[0] + bestB[0]) * 0.5, (mid[1] + bestB[1]) * 0.5]),
            roundPt(bestB),
          ];
        }
      }

      // Case B: Same-bank (or dry-city) majestic elevated stone arch bridge / viaduct cleanly connecting connectsFrom -> connectsTo!
      if (!monPts && bothResolved && fromPt0 && toPt0) {
        const dx = toPt0[0] - fromPt0[0];
        const dy = toPt0[1] - fromPt0[1];
        const fullDist = Math.max(1e-6, Math.hypot(dx, dy));
        const ux = dx / fullDist;
        const uy = dy / fullDist;
        const nx = -uy;
        const ny = ux;
        const directionalHalfExtent = (lm: RenderedCityLandmark | undefined, dirX: number, dirY: number): number => {
          if (!lm) return 12;
          const open = stripClosingDuplicate(lm.footprint);
          let maxProj = 0;
          for (const p of open) {
            const proj = Math.abs((p[0] - lm.position[0]) * dirX + (p[1] - lm.position[1]) * dirY);
            if (proj > maxProj) maxProj = proj;
          }
          return maxProj + deckW * 0.5 + 4.4;
        };
        const startPad = directionalHalfExtent(originLm, ux, uy);
        const endPad = directionalHalfExtent(destLm, ux, uy);
        const ordinaryBridges = layout.waterFeatures.flatMap((wf) => wf.bridges ?? []);
        const desiredMinSpan = mpu >= 4.0 ? 92 : 52;
        let bestCand: Vec2[] | null = null;
        let bestPen = Infinity;

        const tryBridgeEndpoints = (A: Vec2, B: Vec2, bows: readonly number[], minSpanReq: number): void => {
          const cdx = B[0] - A[0];
          const cdy = B[1] - A[1];
          const clen = Math.hypot(cdx, cdy);
          if (clen < 20) return;
          const bnx = -cdy / clen;
          const bny = cdx / clen;
          for (const bow of bows) {
            const m1: Vec2 = [
              A[0] + cdx * 0.25 + bnx * bow * 0.72,
              A[1] + cdy * 0.25 + bny * bow * 0.72,
            ];
            const m2: Vec2 = [
              A[0] + cdx * 0.5 + bnx * bow,
              A[1] + cdy * 0.5 + bny * bow,
            ];
            const m3: Vec2 = [
              A[0] + cdx * 0.75 + bnx * bow * 0.72,
              A[1] + cdy * 0.75 + bny * bow * 0.72,
            ];
            const cand: Vec2[] = [roundPt(A), roundPt(m1), roundPt(m2), roundPt(m3), roundPt(B)];
            const spanLen = polylineLength(cand);
            if (spanLen < minSpanReq) continue;
            if (outerCache && (!pointInPolyCache(A[0], A[1], outerCache) || !pointInPolyCache(B[0], B[1], outerCache))) continue;
            if (!lineClearsLandmarks(cand)) continue;
            if (ordinaryBridges.some((br) => minDistToPolylineXY(br.position[0], br.position[1], cand) < 28)) continue;
            // Reward stately majestic megacity span (~105-145u) while avoiding walls & extreme hairpin bows
            const statureBonus = Math.min(130, spanLen) * 1.4;
            const pen = lineWallPenalty(cand) + Math.abs(bow) * 1.4 - statureBonus;
            if (pen < bestPen) {
              bestPen = pen;
              bestCand = cand;
            }
          }
        };

        // Pass 1: Enforce majestic megacity span (>= 92u) via direct span, graceful extended sweep, or flank viaduct
        for (const minReq of desiredMinSpan > 52 ? [desiredMinSpan, 48] : [48]) {
          if (bestCand) break;
          const effectiveDist = Math.min(fullDist, maxSpanU + startPad + endPad);
          if (effectiveDist > startPad + endPad + 22) {
            const A: Vec2 = [fromPt0[0] + ux * startPad, fromPt0[1] + uy * startPad];
            const B: Vec2 = [
              fromPt0[0] + ux * (effectiveDist - endPad),
              fromPt0[1] + uy * (effectiveDist - endPad),
            ];
            tryBridgeEndpoints(A, B, [0, 18, -18, 34, -34, 52, -52, 68, -68], minReq);
          }
          // If origin & destination sit close together on megacity, sweep gracefully to the far side of destLm / extended forecourt!
          if (!bestCand) {
            const startFlank = directionalHalfExtent(originLm, nx, ny);
            const endFlank = directionalHalfExtent(destLm, nx, ny);
            for (const side of [-1, 1] as const) {
              const A: Vec2 = [fromPt0[0] + nx * side * startFlank, fromPt0[1] + ny * side * startFlank];
              const B: Vec2 = [toPt0[0] + nx * side * endFlank, toPt0[1] + ny * side * endFlank];
              tryBridgeEndpoints(A, B, [side * 28, side * 46, side * 64, 0, -side * 28], minReq);
              // Try extending B slightly onward along (ux, uy) onto a majestic dry forecourt landing if span < minReq
              if (!bestCand && fullDist < minReq + 24) {
                const extLen = Math.min(maxSpanU, minReq + 26);
                const Bext: Vec2 = [
                  A[0] + ux * extLen + nx * side * 8,
                  A[1] + uy * extLen + ny * side * 8,
                ];
                if (!pointInAnyWater(Bext[0], Bext[1], waterCaches, 4)) {
                  tryBridgeEndpoints(A, Bext, [side * 16, 0, -side * 16, side * 32], minReq);
                }
              }
            }
          }
        }
        if (bestCand) {
          monPts = bestCand;
        }
      }

      if (monPts && monPts.length >= 2) {
        layout.streets.push({
          id: `st-mon-${spec.id}`,
          kind: 'arterial',
          style: spec.style,
          elevated: true,
          isLandmarkStreet: true,
          name: spec.name,
          width: deckW,
          points: monPts,
          ...(spec.connectsFrom ? { connectsFrom: spec.connectsFrom } : {}),
          ...(spec.connectsTo ? { connectsTo: spec.connectsTo } : {}),
          ...(spec.summary ? { summary: spec.summary } : {}),
        });
        // Clear colliding minor street labels within 38u of the monumental bridge so its title reads cleanly
        for (const otherSt of layout.streets) {
          if (otherSt.elevated || !otherSt.name || otherSt.id === `st-mon-${spec.id}`) continue;
          if (otherSt.points.length < 2) continue;
          const midPt = otherSt.points[Math.floor(otherSt.points.length * 0.5)];
          if (minDistToPolylineXY(midPt[0], midPt[1], monPts) < 38) {
            delete otherSt.name;
          }
        }
        // Nudge any raw districtLabel overlapping this elevated monumental bridge onto dry clear land
        const monClear = Math.max(6.5, deckW) * 0.5 + 16;
        for (const dl of districtLabels) {
          if (minDistToPolylineXY(dl.position[0], dl.position[1], monPts) >= monClear) continue;
          let moved = false;
          for (const rad of [24, 42, 66, 94, 128]) {
            for (let k = 0; k < 16; k += 1) {
              const ang = (k / 16) * Math.PI * 2;
              const cx = dl.position[0] + Math.cos(ang) * rad;
              const cy = dl.position[1] + Math.sin(ang) * rad;
              if (outerCache && !pointInPolyCache(cx, cy, outerCache)) continue;
              if (pointInAnyWater(cx, cy, waterCaches, 18)) continue;
              if (minDistToPolylineXY(cx, cy, monPts) < monClear) continue;
              dl.position = roundPt([cx, cy]);
              moved = true;
              break;
            }
            if (moved) break;
          }
        }
      }
      continue;
    }

    const preferredKind = spec.style === 'grand_avenue' ? 'arterial' : spec.kind ?? 'street';
    const specIsCoastal = isCoastalName(spec.name);
    const sHasN = /北|玄武/.test(spec.name);
    const sHasS = /南|朱雀/.test(spec.name);
    const sHasE = /东|青龙/.test(spec.name);
    const sHasW = /西|白虎/.test(spec.name);
    const cityCx = layout.coreCenter?.[0] ?? 800;
    const cityCy = layout.coreCenter?.[1] ?? 500;
    let best: StreetSegment | undefined;
    let bestScore = -Infinity;
    for (const st of layout.streets) {
      if (usedStreetIds.has(st.id) || st.name) continue;
      if (st.elevated) continue;
      // Strict coastal promenade binding on crescent_harbor: NEVER mislabel st-harbor-quay as a tavern/alley street!
      if (st.id === 'st-harbor-quay') {
        if (!specIsCoastal) continue;
      } else if (st.id.startsWith('st-quay-') || st.id.startsWith('st-canal-quay-')) {
        if (spec.style === 'grand_avenue' && !specIsCoastal) continue;
      }
      if (st.kind === 'rail' && preferredKind !== 'rail') continue;
      if (st.kind === 'dirt_path' && preferredKind !== 'dirt_path') continue;
      const len = polylineLength(st.points);
      if (len < 36) continue;
      let score = len;
      if (st.kind === preferredKind) score += 260;
      if (specIsCoastal && st.id === 'st-harbor-quay') score += 5000;
      if (specIsCoastal && (st.id.startsWith('st-quay-') || st.id.startsWith('st-canal-quay-'))) score += 1200;
      // Enforce directional hemisphere alignment for named streets (东*/西*/北*/南*)
      const stMid = st.points[Math.floor(st.points.length * 0.5)];
      if (sHasE && !sHasW) score += stMid[0] > cityCx + 15 ? 1200 : -1400;
      if (sHasW && !sHasE) score += stMid[0] < cityCx - 15 ? 1200 : -1400;
      if (sHasN && !sHasS) score += stMid[1] < cityCy - 15 ? 1200 : -1400;
      if (sHasS && !sHasN) score += stMid[1] > cityCy + 15 ? 1200 : -1400;
      if (st.points.length >= 2) {
        const sDx = Math.abs(st.points[st.points.length - 1][0] - st.points[0][0]);
        const sDy = Math.abs(st.points[st.points.length - 1][1] - st.points[0][1]);
        const wantsEW = /东西|横|长安/.test(spec.name);
        const wantsNS = /南北|朱雀|御街|中轴|天街/.test(spec.name);
        if (wantsEW && !wantsNS) {
          score += sDx > sDy * 1.5 ? 500 : -400;
          if (layout.morphology === 'imperial_grid' && st.id.startsWith('st-imp-axis-ew')) {
            score += 4500;
          }
        } else if (wantsNS && !wantsEW) {
          score += sDy > sDx * 1.5 ? 500 : -400;
          if (layout.morphology === 'imperial_grid' && st.id.startsWith('st-imp-axis-ns')) {
            score += 4500;
          }
        }
      }
      if (spec.style === 'grand_avenue') {
        const hitsRiver = st.points.some((p) => pointInAnyWater(p[0], p[1], waterCaches, 2));
        if (hitsRiver) score -= 900;
      }
      if (score > bestScore) {
        bestScore = score;
        best = st;
      }
    }

    if (best) {
      usedStreetIds.add(best.id);
      best.name = spec.name;
      best.isLandmarkStreet = true;
      if (spec.style) {
        best.style = spec.style;
        best.elevated = false;
      }
      if (spec.connectsFrom) best.connectsFrom = spec.connectsFrom;
      if (spec.connectsTo) best.connectsTo = spec.connectsTo;
      if (spec.summary) best.summary = spec.summary;
    }
  }
}

/** Exact proper-crossing point (strict sign test, identical to the QA contract). */
function properCrossPoint(a: Vec2, b: Vec2, c: Vec2, d: Vec2): Vec2 | null {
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

function closestPointOnSeg(p: Vec2, s0: Vec2, s1: Vec2): Vec2 {
  const dx = s1[0] - s0[0];
  const dy = s1[1] - s0[1];
  const l2 = dx * dx + dy * dy;
  if (l2 <= 1e-12) return s0;
  const t = clamp(((p[0] - s0[0]) * dx + (p[1] - s0[1]) * dy) / l2, 0, 1);
  return [s0[0] + dx * t, s0[1] + dy * t];
}

function segSegClosestPair(a: Vec2, b: Vec2, c: Vec2, d: Vec2): { d: number; p: Vec2; q: Vec2 } {
  const x = properCrossPoint(a, b, c, d);
  if (x) return { d: 0, p: x, q: x };
  let best = { d: Infinity, p: a, q: c };
  const q1 = closestPointOnSeg(a, c, d);
  const d1 = dist(a, q1);
  if (d1 < best.d) best = { d: d1, p: a, q: q1 };
  const q2 = closestPointOnSeg(b, c, d);
  const d2 = dist(b, q2);
  if (d2 < best.d) best = { d: d2, p: b, q: q2 };
  const p3 = closestPointOnSeg(c, a, b);
  const d3 = dist(c, p3);
  if (d3 < best.d) best = { d: d3, p: p3, q: c };
  const p4 = closestPointOnSeg(d, a, b);
  const d4 = dist(d, p4);
  if (d4 < best.d) best = { d: d4, p: p4, q: d };
  return best;
}

/** Inserts wall vertices at ±offset1 & ±offset2 arc-length around every gate lying on the polyline in ONE pass. */
function densifyLineAroundPointsMulti(
  line: readonly Vec2[],
  pts: readonly Vec2[],
  offset1: number,
  offset2: number,
): Vec2[] {
  const n = line.length;
  if (n < 2 || pts.length === 0) return line.slice();
  const cum = new Float64Array(n);
  const segLen = new Float64Array(n);
  let lMinX = line[0][0];
  let lMaxX = lMinX;
  let lMinY = line[0][1];
  let lMaxY = lMinY;
  for (let i = 1; i < n; i += 1) {
    const a = line[i - 1];
    const b = line[i];
    const bx = b[0];
    const by = b[1];
    if (bx < lMinX) lMinX = bx;
    else if (bx > lMaxX) lMaxX = bx;
    if (by < lMinY) lMinY = by;
    else if (by > lMaxY) lMaxY = by;
    const dx = bx - a[0];
    const dy = by - a[1];
    const sl = Math.sqrt(dx * dx + dy * dy);
    segLen[i] = sl;
    cum[i] = cum[i - 1] + sl;
  }
  const total = cum[n - 1];
  const inserts: number[] = [];
  const limSq = 1.44; // 1.2 * 1.2
  for (let pi = 0; pi < pts.length; pi += 1) {
    const p = pts[pi];
    const px = p[0];
    const py = p[1];
    if (px < lMinX - 1.25 || px > lMaxX + 1.25 || py < lMinY - 1.25 || py > lMaxY + 1.25) continue;
    let bestDSq = limSq;
    let bestS = -1;
    for (let i = 1; i < n; i += 1) {
      const a = line[i - 1];
      const b = line[i];
      const ax = a[0];
      const bx = b[0];
      if (px < (ax < bx ? ax : bx) - 1.25 || px > (ax > bx ? ax : bx) + 1.25) continue;
      const ay = a[1];
      const by = b[1];
      if (py < (ay < by ? ay : by) - 1.25 || py > (ay > by ? ay : by) + 1.25) continue;
      const dx = bx - ax;
      const dy = by - ay;
      const l2 = dx * dx + dy * dy;
      let t = l2 > 1e-12 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
      const ex = ax + dx * t - px;
      const ey = ay + dy * t - py;
      const dSq = ex * ex + ey * ey;
      if (dSq < bestDSq) {
        bestDSq = dSq;
        bestS = cum[i - 1] + segLen[i] * t;
      }
    }
    if (bestS < 0) continue;
    const s0 = bestS - offset2;
    const s1 = bestS - offset1;
    const s2 = bestS + offset1;
    const s3 = bestS + offset2;
    if (s0 > 0.3 && s0 < total - 0.3) inserts.push(s0);
    if (s1 > 0.3 && s1 < total - 0.3) inserts.push(s1);
    if (s2 > 0.3 && s2 < total - 0.3) inserts.push(s2);
    if (s3 > 0.3 && s3 < total - 0.3) inserts.push(s3);
  }
  if (inserts.length === 0) return line.slice();
  inserts.sort((x, y) => x - y);
  const out: Vec2[] = [line[0]];
  let ii = 0;
  for (let i = 1; i < n; i += 1) {
    const cPrev = cum[i - 1];
    const cCur = cum[i];
    const a = line[i - 1];
    const b = line[i];
    while (ii < inserts.length && inserts[ii] < cCur) {
      const s = inserts[ii];
      ii += 1;
      if (s - cPrev < 0.3 || cCur - s < 0.3) continue;
      const t = (s - cPrev) / Math.max(1e-9, cCur - cPrev);
      const np: Vec2 = [r2(a[0] + (b[0] - a[0]) * t), r2(a[1] + (b[1] - a[1]) * t)];
      const prev = out[out.length - 1];
      const dxp = np[0] - prev[0];
      const dyp = np[1] - prev[1];
      if (dxp * dxp + dyp * dyp > 0.0625) out.push(np);
    }
    out.push(b);
  }
  return out;
}

/** True when a point lies inside the deck footprint of any emitted StreetBridgeSpec. */
function pointInAnyBridgeDeck(px: number, py: number, bridges: readonly StreetBridgeSpec[]): boolean {
  for (let i = 0; i < bridges.length; i += 1) {
    const br = bridges[i];
    const halfLen = (br.length ?? Math.max(18, br.width * 2.5)) * 0.5 + 3.5;
    const halfW = Math.max(2.4, br.width * 0.5) + 3.5;
    const dx = px - br.position[0];
    const dy = py - br.position[1];
    const c = Math.cos(br.angle);
    const s = Math.sin(br.angle);
    if (Math.abs(dx * c + dy * s) <= halfLen && Math.abs(-dx * s + dy * c) <= halfW) return true;
  }
  return false;
}

/**
 * Final water-crossing safety pass: ensures ZERO non-elevated street segments enter any water
 * polygon without a matching StreetBridgeSpec (sampling at <= 1.5u resolution).
 */
function ensureZeroBareWaterCrossings(layout: StreetLayoutScene): void {
  if (layout.waterFeatures.length === 0) return;
  const waters = layout.waterFeatures.map((wf) => buildPolyCache(wf.polygon)).filter((w) => w.open.length >= 3);
  if (waters.length === 0) return;
  let wMinX = Infinity;
  let wMinY = Infinity;
  let wMaxX = -Infinity;
  let wMaxY = -Infinity;
  for (let wi = 0; wi < waters.length; wi += 1) {
    const wc = waters[wi];
    if (wc.minX < wMinX) wMinX = wc.minX;
    if (wc.maxX > wMaxX) wMaxX = wc.maxX;
    if (wc.minY < wMinY) wMinY = wc.minY;
    if (wc.maxY > wMaxY) wMaxY = wc.maxY;
  }
  const allBridges: StreetBridgeSpec[] = layout.waterFeatures.flatMap((wf) => wf.bridges ?? []);
  const out: StreetSegment[] = [];
  for (const st of layout.streets) {
    if (st.elevated || st.points.length < 2) {
      out.push(st);
      continue;
    }
    const isQuay = st.id.includes('quay');
    const sb = bboxOfPts(st.points);
    if (sb.maxX + 1.0 < wMinX || sb.minX - 1.0 > wMaxX || sb.maxY + 1.0 < wMinY || sb.minY - 1.0 > wMaxY) {
      out.push(st);
      continue;
    }
    let touchesAnyWaterBox = false;
    for (let wi = 0; wi < waters.length; wi += 1) {
      if (!bboxOutsidePolyBands(sb.minX, sb.minY, sb.maxX, sb.maxY, 1.0, waters[wi])) {
        touchesAnyWaterBox = true;
        break;
      }
    }
    if (!touchesAnyWaterBox) {
      out.push(st);
      continue;
    }
    // Fast check: for straight 2-point chords, verify endpoints & segment-polygon intersection before sampling
    if (st.points.length === 2) {
      const a = st.points[0];
      const b = st.points[1];
      let touchesWet = false;
      for (let wi = 0; wi < waters.length; wi += 1) {
        const wc = waters[wi];
        if (bboxOutsidePolyBands(sb.minX, sb.minY, sb.maxX, sb.maxY, 0.2, wc)) continue;
        if (
          pointInPolyCache(a[0], a[1], wc) ||
          pointInPolyCache(b[0], b[1], wc) ||
          polyCacheSegCloserThan(wc, a[0], a[1], b[0], b[1], 0.05)
        ) {
          touchesWet = true;
          break;
        }
      }
      if (!touchesWet) {
        out.push(st);
        continue;
      }
    }
    // Fast check: sample along every segment at <= 1.5u
    let hasBareWet = false;
    for (let i = 1; i < st.points.length && !hasBareWet; i += 1) {
      const a = st.points[i - 1];
      const b = st.points[i];
      const steps = Math.max(2, Math.ceil(dist(a, b) / 1.5));
      for (let s = 0; s <= steps; s += 1) {
        const t = s / steps;
        const x = a[0] + (b[0] - a[0]) * t;
        const y = a[1] + (b[1] - a[1]) * t;
        if (pointInAnyWater(x, y, waters, 0) && !pointInAnyBridgeDeck(x, y, allBridges)) {
          hasBareWet = true;
          break;
        }
      }
    }
    if (!hasBareWet) {
      out.push(st);
      continue;
    }
    const dryMargin = isQuay ? 0.5 : 1.0;
    const runs = splitPolylineByPredicate(
      st.points,
      (x, y) => {
        if (pointInAnyBridgeDeck(x, y, allBridges)) return true;
        return !pointInAnyWater(x, y, waters, dryMargin);
      },
      1.2,
    );
    let k = 0;
    for (const run of runs) {
      if (polylineLength(run) < 6) continue;
      out.push({ ...st, id: k === 0 ? st.id : `${st.id}-d${k}`, points: run });
      k += 1;
    }
  }
  layout.streets = out;
}

/**
 * Discards tiny isolated disconnected orphan road pills (e.g. fragments chopped off between a wall
 * and a landmark plaza) whose endpoints touch NO other road, NO gate, and NO map border.
 */
/**
 * Builds flared trapezoidal stone bridgehead confluence plazas at every cross-river / cross-canal
 * bridge landing AND open irregular/trapezoidal paved ceremonial forecourt plazas around the palace
 * integrated seamlessly into the street grid (ZERO circular lollipop roundabouts, ZERO 5+ ray star hubs!).
 */
function buildForecourtPlazasAndBridgeheads(layout: StreetLayoutScene): void {
  const walls = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  const waterCaches = layout.waterFeatures.map((wf) => buildPolyCache(wf.polygon)).filter((w) => w.open.length >= 3);
  const landmarks = layout.landmarks ?? [];
  const isOrth = layout.morphology === 'imperial_grid';

  // 1. Flared stone bridgehead confluence plazas at every ordinary bridge's dry bank landings
  let bhIdx = 0;
  for (const wf of layout.waterFeatures) {
    if (!wf.bridges || wf.bridges.length === 0) continue;
    for (const br of wf.bridges) {
      const halfLen = (br.length ?? Math.max(18, br.width * 2.5)) * 0.5;
      const halfW = Math.max(7.2, br.width * 1.05);
      const ca = Math.cos(br.angle);
      const sa = Math.sin(br.angle);
      const nx = -sa;
      const ny = ca;
      for (const side of [-1, 1] as const) {
        const cx = br.position[0] + ca * side * (halfLen + 2.5);
        const cy = br.position[1] + sa * side * (halfLen + 2.5);
        if (pointInAnyWater(cx, cy, waterCaches, 0.5)) continue;
        if (landmarks.some((lm) => pointToPolyDistance(cx, cy, stripClosingDuplicate(lm.footprint)) < 8)) continue;
        const depth = Math.max(6.2, br.width * 0.85);
        const widen = halfW + 3.6;
        const pts: Vec2[] = [
          [cx - ca * side * 2.2 - nx * halfW, cy - sa * side * 2.2 - ny * halfW],
          [cx + ca * side * depth - nx * widen, cy + sa * side * depth - ny * widen],
          [cx + ca * side * (depth + 2.8) - nx * (widen * 0.74), cy + sa * side * (depth + 2.8) - ny * (widen * 0.74)],
          [cx + ca * side * (depth + 2.8) + nx * (widen * 0.74), cy + sa * side * (depth + 2.8) + ny * (widen * 0.74)],
          [cx + ca * side * depth + nx * widen, cy + sa * side * depth + ny * widen],
          [cx - ca * side * 2.2 + nx * halfW, cy - sa * side * 2.2 + ny * halfW],
        ];
        layout.blocks.push({
          id: `plaza-bridgehead-${bhIdx}`,
          kind: 'plaza',
          zoneArchetype: 'commercial_bustling',
          polygon: closeRing(ensurePositiveWinding(pts.map(roundPt))),
          buildings: [],
        });
        bhIdx += 1;
      }
    }
  }

  // 2. Open trapezoidal / chamfered rectangular ceremonial forecourt plaza integrated into the street grid
  //    (STRICTLY ZERO circular roundabouts / st-core-ring-plaza circles on BOTH palaces AND crescent_harbor!)
  if (isOrth || layout.style === 'rural_village') return;
  const palace = landmarks.find((l) => l.category === 'palace');
  if (!palace) return;

  const wallLines = walls.flatMap((w) =>
    (w.segments && w.segments.length > 0 ? w.segments : [closeRing(stripClosingDuplicate(w.outerRing))]).map((line) => ({
      line,
      half: w.thickness * 0.5,
    })),
  );
  const edgeW = r2(mToUClamped(13.0, layout.metersPerUnit ?? 5, 2.5, 4.4));
  const edgeHalf = edgeW * 0.5;

  const segIsClear = (a: Vec2, b: Vec2): boolean => {
    const steps = Math.max(4, Math.ceil(dist(a, b) / 6));
    for (let s = 0; s <= steps; s += 1) {
      const t = s / steps;
      const px = a[0] + (b[0] - a[0]) * t;
      const py = a[1] + (b[1] - a[1]) * t;
      if (pointInAnyWater(px, py, waterCaches, edgeHalf + 2.4)) return false;
      for (const wl of wallLines) {
        if (minDistToPolylineXY(px, py, wl.line) < wl.half + edgeHalf + 3.6) return false;
      }
      for (const lm of landmarks) {
        if (pointToPolyDistance(px, py, stripClosingDuplicate(lm.footprint)) < edgeHalf + 3.6) return false;
        for (const wing of lm.wings ?? []) {
          if (pointToPolyDistance(px, py, stripClosingDuplicate(wing)) < edgeHalf + 3.6) return false;
        }
      }
    }
    return true;
  };

  const pb = bboxOfPts(stripClosingDuplicate(palace.footprint));
  const pcx = (pb.minX + pb.maxX) * 0.5;
  const pcy = (pb.minY + pb.maxY) * 0.5;
  const palHW = (pb.maxX - pb.minX) * 0.5;
  const palHH = (pb.maxY - pb.minY) * 0.5;

  // Build an open trapezoidal stone forecourt on the clearest cardinal front (prefer south, else north)
  const forecourtCandidates: Array<{
    poly: Vec2[];
    frontLine: [Vec2, Vec2];
    sideLines: Array<[Vec2, Vec2]>;
    backLine: [Vec2, Vec2];
  }> = [
    // South trapezoidal ceremonial forecourt
    (() => {
      const yTop = pb.maxY + 4.5;
      const yBot = pb.maxY + 28;
      const wTop = palHW + 8;
      const wBot = palHW + 18;
      const tl: Vec2 = roundPt([pcx - wTop, yTop]);
      const tr: Vec2 = roundPt([pcx + wTop, yTop]);
      const br: Vec2 = roundPt([pcx + wBot, yBot]);
      const bl: Vec2 = roundPt([pcx - wBot, yBot]);
      const fl: Vec2 = roundPt([pcx - wBot - 6, yBot + 3.5]);
      const fr: Vec2 = roundPt([pcx + wBot + 6, yBot + 3.5]);
      const rl: Vec2 = roundPt([pcx - wTop - 4.5, pcy - palHH - 4]);
      const rr: Vec2 = roundPt([pcx + wTop + 4.5, pcy - palHH - 4]);
      return {
        poly: [tl, tr, br, bl],
        frontLine: [fl, fr],
        sideLines: [
          [rl, fl],
          [rr, fr],
        ],
        backLine: [rl, rr],
      };
    })(),
    // North trapezoidal ceremonial forecourt fallback
    (() => {
      const yBot = pb.minY - 4.5;
      const yTop = pb.minY - 28;
      const wBot = palHW + 8;
      const wTop = palHW + 18;
      const tl: Vec2 = roundPt([pcx - wTop, yTop]);
      const tr: Vec2 = roundPt([pcx + wTop, yTop]);
      const br: Vec2 = roundPt([pcx + wBot, yBot]);
      const bl: Vec2 = roundPt([pcx - wBot, yBot]);
      const fl: Vec2 = roundPt([pcx - wTop - 6, yTop - 3.5]);
      const fr: Vec2 = roundPt([pcx + wTop + 6, yTop - 3.5]);
      const rl: Vec2 = roundPt([pcx - wBot - 4.5, pcy + palHH + 4]);
      const rr: Vec2 = roundPt([pcx + wBot + 4.5, pcy + palHH + 4]);
      return {
        poly: [tl, tr, br, bl],
        frontLine: [fl, fr],
        sideLines: [
          [fl, rl],
          [fr, rr],
        ],
        backLine: [rl, rr],
      };
    })(),
  ];

  const addedForecourtEdges: StreetSegment[] = [];
  for (const cand of forecourtCandidates) {
    const polyClear = cand.poly.every(
      (p) =>
        !pointInAnyWater(p[0], p[1], waterCaches, 2.0) &&
        wallLines.every((wl) => minDistToPolylineXY(p[0], p[1], wl.line) >= wl.half + 2.5),
    );
    if (!polyClear) continue;
    layout.blocks.unshift({
      id: 'plaza-ceremonial-forecourt',
      kind: 'plaza',
      zoneArchetype: 'royal_civic',
      polygon: closeRing(ensurePositiveWinding(cand.poly)),
      buildings: [],
    });
    const frontOk = segIsClear(cand.frontLine[0], cand.frontLine[1]);
    const side0Ok = segIsClear(cand.sideLines[0][0], cand.sideLines[0][1]);
    const side1Ok = segIsClear(cand.sideLines[1][0], cand.sideLines[1][1]);
    const backOk = segIsClear(cand.backLine[0], cand.backLine[1]);

    // Only emit a complete connected 4-edge polygonal avenue frame (0 lone floating forecourt bars!)
    if (frontOk && side0Ok && side1Ok && backOk) {
      const frameSegs: Array<{ id: string; pts: [Vec2, Vec2] }> = [
        { id: 'st-forecourt-front', pts: cand.frontLine },
        { id: 'st-forecourt-side-0', pts: cand.sideLines[0] },
        { id: 'st-forecourt-side-1', pts: cand.sideLines[1] },
        { id: 'st-forecourt-back', pts: cand.backLine },
      ];
      for (const fs of frameSegs) {
        const seg: StreetSegment = {
          id: fs.id,
          kind: 'street',
          points: [fs.pts[0], fs.pts[1]],
          width: edgeW,
        };
        layout.streets.push(seg);
        addedForecourtEdges.push(seg);
      }
    }
    break;
  }

  // Ensure ZERO floating dead-end inward arterials inside the palace ring: snap near endpoints cleanly onto forecourt/neighbor streets!
  const palaceWall = walls.find((w) => w.ringRole === 'palace') ?? (walls.length >= 2 ? walls[walls.length - 1] : null);
  const palPoly = palaceWall ? stripClosingDuplicate(palaceWall.outerRing) : null;
  if (palPoly && palPoly.length >= 3) {
    const palCache = buildPolyCache(palPoly);
    for (const st of layout.streets) {
      if (!st.id.startsWith('st-art-in-') || st.elevated || st.points.length < 2) continue;
      const last = st.points[st.points.length - 1];
      const prev = st.points[st.points.length - 2];
      const prev2 = st.points.length >= 3 ? st.points[st.points.length - 3] : null;
      if (!pointInPolyCache(last[0], last[1], palCache)) continue;
      if (dist(last, palace.position) > 125) continue;
      // Check if already connected to another street
      const alreadyConn = layout.streets.some(
        (o) => o.id !== st.id && !o.elevated && o.points.length >= 2 && minDistToPolylineXY(last[0], last[1], o.points) <= Math.max(8, o.width),
      );
      if (alreadyConn) continue;
      const ux0 = last[0] - prev[0];
      const uy0 = last[1] - prev[1];
      const ul0 = Math.hypot(ux0, uy0) || 1;
      const ux = ux0 / ul0;
      const uy = uy0 / ul0;
      // Snap cleanly to closest forward (<= 95 deg) point on forecourt avenue or nearest palace-interior street
      const targets = addedForecourtEdges.length > 0 ? addedForecourtEdges : layout.streets.filter((o) => o.id !== st.id && !o.elevated);
      let bestSnap: Vec2 | null = null;
      let bestD = 88;
      let bestCos = 1;
      for (const t of targets) {
        for (let k = 1; k < t.points.length; k += 1) {
          const a = t.points[k - 1];
          const b = t.points[k];
          const dx = b[0] - a[0];
          const dy = b[1] - a[1];
          const l2 = dx * dx + dy * dy;
          const u = l2 > 1e-9 ? clamp(((last[0] - a[0]) * dx + (last[1] - a[1]) * dy) / l2, 0, 1) : 0;
          const q: Vec2 = [a[0] + dx * u, a[1] + dy * u];
          const d = dist(last, q);
          if (d >= bestD || d < 0.15) continue;
          const fwdCos = ((q[0] - last[0]) * ux + (q[1] - last[1]) * uy) / d;
          if (fwdCos < -0.1) {
            if (d > 3.5 || dist(prev, q) < 2.0 || !segIsClear(prev, q)) continue;
            if (prev2) {
              const p1x = prev[0] - prev2[0];
              const p1y = prev[1] - prev2[1];
              const p2x = q[0] - prev[0];
              const p2y = q[1] - prev[1];
              const l1 = Math.hypot(p1x, p1y);
              const l2p = Math.hypot(p2x, p2y);
              if (l1 > 1e-6 && l2p > 1e-6 && (p1x * p2x + p1y * p2y) / (l1 * l2p) < -0.1) continue;
            }
          } else if (!segIsClear(last, q)) {
            continue;
          }
          bestD = d;
          bestSnap = roundPt(q);
          bestCos = fwdCos;
        }
      }
      if (bestSnap) {
        let prevTurnOk = dist(prev, bestSnap) >= 2.0;
        if (prevTurnOk && prev2) {
          const p1x = prev[0] - prev2[0];
          const p1y = prev[1] - prev2[1];
          const p2x = bestSnap[0] - prev[0];
          const p2y = bestSnap[1] - prev[1];
          const l1 = Math.hypot(p1x, p1y);
          const l2p = Math.hypot(p2x, p2y);
          if (l1 > 1e-6 && l2p > 1e-6 && (p1x * p2x + p1y * p2y) / (l1 * l2p) < -0.1) prevTurnOk = false;
        }
        const replaceEnd =
          (bestCos < -0.1 || bestD <= 3.2 || (bestCos >= 0.96 && bestD <= 16)) &&
          prevTurnOk &&
          segIsClear(prev, bestSnap);
        if (replaceEnd) {
          st.points[st.points.length - 1] = bestSnap;
        } else if (bestCos >= -0.1) {
          st.points.push(bestSnap);
        }
      } else {
        // Trim stub back cleanly to the last point touching another street
        for (let idx = st.points.length - 2; idx >= 1; idx -= 1) {
          const p = st.points[idx];
          if (
            layout.streets.some(
              (o) => o.id !== st.id && !o.elevated && o.points.length >= 2 && minDistToPolylineXY(p[0], p[1], o.points) <= Math.max(8, o.width),
            )
          ) {
            st.points = st.points.slice(0, idx + 1);
            break;
          }
        }
      }
    }
  }
}

function finalizeWallRoadAndLabels(layout: StreetLayoutScene): void {
  // Deduplicate repeated names when a named arterial is split into -w1..-w6 segments: keep name on longest chunk only
  const byBase = new Map<string, StreetSegment[]>();
  for (const st of layout.streets) {
    if (!st.name) continue;
    const key = st.name;
    const list = byBase.get(key);
    if (list) list.push(st);
    else byBase.set(key, [st]);
  }
  for (const list of byBase.values()) {
    if (list.length <= 1) continue;
    list.sort((a, b) => polylineLength(b.points) - polylineLength(a.points));
    for (let i = 1; i < list.length; i += 1) {
      if (list[i].isLandmarkStreet) {
        delete list[i].name;
        list[i].isLandmarkStreet = false;
      }
    }
  }
}

function smoothCatmullRomLocal(points: readonly Vec2[], subdivisions = 5): Vec2[] {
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

/** Exact mirror of `computeMonumentalBridgeGeometry` overlook balcony disks (zero renderer import!). */
function computeMonumentalOverlookDisks(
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

/** Trims non-elevated ground streets cleanly outside every elevated monumental bridge overlook balcony disk. */
function clearStreetsAroundMonumentalBalconies(layout: StreetLayoutScene): void {
  const mpu = layout.metersPerUnit ?? 5;
  const disks: Array<{ center: Vec2; radius: number }> = [];
  for (const st of layout.streets) {
    const isElev = Boolean(st.elevated) || st.style === 'monumental_bridge' || st.style === 'viaduct';
    if (!isElev || st.points.length < 2) continue;
    disks.push(...computeMonumentalOverlookDisks(st.points, st.width, mpu));
  }
  if (disks.length === 0) return;

  const out: StreetSegment[] = [];
  for (const st of layout.streets) {
    const isElev = Boolean(st.elevated) || st.style === 'monumental_bridge' || st.style === 'viaduct';
    if (isElev || st.points.length < 2) {
      out.push(st);
      continue;
    }
    const halfW = st.width * 0.5;
    let hitsAny = false;
    for (let di = 0; di < disks.length && !hitsAny; di += 1) {
      const dk = disks[di];
      const need = dk.radius + halfW + 1.45;
      for (let k = 1; k < st.points.length; k += 1) {
        const a = st.points[k - 1];
        const b = st.points[k];
        if (pointToSegDistSq(dk.center[0], dk.center[1], a[0], a[1], b[0], b[1]) < need * need) {
          hitsAny = true;
          break;
        }
      }
    }
    if (!hitsAny) {
      out.push(st);
      continue;
    }
    const runs = splitPolylineByPredicate(
      st.points,
      (x, y) => {
        for (let di = 0; di < disks.length; di += 1) {
          const dk = disks[di];
          const need = dk.radius + halfW + 2.05;
          const dx = x - dk.center[0];
          const dy = y - dk.center[1];
          if (dx * dx + dy * dy < need * need) return false;
        }
        return true;
      },
      0.75,
    );
    let k = 0;
    for (const run of runs) {
      if (polylineLength(run) < 6) continue;
      // Guard against any RDP chord still clipping across a circular balcony boundary
      let chordSafe = true;
      for (let di = 0; di < disks.length && chordSafe; di += 1) {
        const dk = disks[di];
        const need = dk.radius + halfW + 1.2;
        for (let si = 1; si < run.length; si += 1) {
          if (pointToSegDistSq(dk.center[0], dk.center[1], run[si - 1][0], run[si - 1][1], run[si][0], run[si][1]) < need * need) {
            chordSafe = false;
            break;
          }
        }
      }
      if (!chordSafe) continue;
      out.push({ ...st, id: k === 0 ? st.id : `${st.id}-mb${k}`, points: run });
      k += 1;
    }
  }
  layout.streets = out;
}

interface PruneRoadState {
  layout: StreetLayoutScene;
  walls: readonly StreetWallRing[];
  gates: Vec2[];
  wallRingsOpen: Vec2[][];
  snapCtxInit: boolean;
  wallLines: Array<{ line: Vec2[]; half: number; box: BBox4 }>;
  waterCaches: PolyCache[];
  lmPolys: Array<{ poly: Vec2[]; box: BBox4 }>;
  balconyDisks: Array<{ center: Vec2; radius: number }>;
  hasSeedDirty: boolean;
  workStreets: StreetSegment[];
  nTotal: number;
  boxes: BBox4[];
  boxMinX: Float64Array;
  boxMinY: Float64Array;
  boxMaxX: Float64Array;
  boxMaxY: Float64Array;
  wMinX: number;
  wMaxX: number;
  wMinY: number;
  wMaxY: number;
  inWin: Uint8Array | null;
  allInserted: boolean;
  winIdx: number[];
  extraHalos: BBox4[];
  stGrid: FlatSpatialGrid<number>;
  dead: Uint8Array;
  clean: Uint8Array;
  isFineArr: Uint8Array;
  isPassageArr: Uint8Array;
  isElevatedArr: Uint8Array;
  isBackboneArr: Uint8Array;
  isMultiSegArr: Uint8Array;
  segAx: Float64Array;
  segAy: Float64Array;
  segBx: Float64Array;
  segBy: Float64Array;
  ptsArr: Vec2[][];
  halfWArr: Float64Array;
  maxHalfW: number;
  isQuayArr: Uint8Array;
  isProtArr: Uint8Array;
  isSubArr: Uint8Array;
  idxList: Int32Array;
  idxLen: number;
  arterialIdx: number[];
  stVisit: Int32Array;
  stStamp: number;
  dirtyCellInv: number;
  dirtyCols: number;
  dirtyMaxC: number;
  dirtyMaxR: number;
  dirtyGrid: Uint8Array;
  anyChangedOverall: boolean;
  allChgMinX: number;
  allChgMinY: number;
  allChgMaxX: number;
  allChgMaxY: number;
}

function pruneNearBorder(p: Vec2): boolean {
  return p[0] < 24 || p[0] > 1576 || p[1] < 24 || p[1] > 976;
}

function pruneNearAnyGate(gates: readonly Vec2[], p: Vec2): boolean {
  const px = p[0];
  const py = p[1];
  for (let gi = 0; gi < gates.length; gi += 1) {
    const dx = gates[gi][0] - px;
    const dy = gates[gi][1] - py;
    if (dx * dx + dy * dy <= 132.25) return true;
  }
  return false;
}

function pruneNearWallAwayFromGate(gates: readonly Vec2[], wallRingsOpen: readonly Vec2[][], p: Vec2): boolean {
  if (pruneNearAnyGate(gates, p)) return false;
  const px = p[0];
  const py = p[1];
  for (let ri = 0; ri < wallRingsOpen.length; ri += 1) {
    if (openRingWithinDist(px, py, wallRingsOpen[ri], 19.0)) return true;
  }
  return false;
}

function pruneIsProtectedStreet(st: StreetSegment): boolean {
  if (st.elevated) return true;
  const id = st.id;
  if (id.charCodeAt(3) === 115 && id.startsWith('st-sub-')) return false;
  return (
    id.startsWith('st-bridge-') ||
    id.startsWith('st-br-apch-') ||
    id.startsWith('st-br-tie-') ||
    id.startsWith('st-art-open-') ||
    id.startsWith('st-ext-') ||
    id.startsWith('st-rail-ext-') ||
    id.startsWith('st-imp-axis-') ||
    id.startsWith('st-tier-axis-') ||
    id.startsWith('st-dirt-') ||
    id === 'st-island-spine' ||
    id === 'st-plinth-ring' ||
    id === 'st-harbor-quay' ||
    id === 'st-quay-bank-a' ||
    id === 'st-quay-bank-b' ||
    id === 'st-canal-quay-n' ||
    id === 'st-canal-quay-s'
  );
}

function pruneEnsureSnapCtx(s: PruneRoadState): void {
  if (s.snapCtxInit) return;
  s.snapCtxInit = true;
  const CHUNK = 8;
  for (let wi = 0; wi < s.walls.length; wi += 1) {
    const w = s.walls[wi];
    const openR = stripClosingDuplicate(w.outerRing);
    const segs = w.segments ?? [closeRing(openR)];
    const half = w.thickness * 0.5;
    for (let si = 0; si < segs.length; si += 1) {
      const line = segs[si];
      if (line.length < 2) continue;
      const step = line.length > CHUNK + 2 ? CHUNK : line.length - 1;
      for (let start = 0; start < line.length - 1; start += step) {
        const end = Math.min(line.length - 1, start + step);
        const sub = line.slice(start, end + 1);
        s.wallLines.push({ line: sub, half, box: bboxOfPts(sub) });
      }
    }
  }
  s.waterCaches = s.layout.waterFeatures.map((wf) => buildPolyCache(wf.polygon)).filter((c) => c.open.length >= 3);
  s.lmPolys = (s.layout.landmarks ?? [])
    .flatMap((lm) => [lm.footprint, ...(lm.wings ?? [])])
    .map((p) => stripClosingDuplicate(p))
    .filter((p) => p.length >= 3)
    .map((poly) => ({ poly, box: bboxOfPts(poly) }));
  const mpu = s.layout.metersPerUnit ?? 5;
  s.balconyDisks = [];
  for (let si = 0; si < s.layout.streets.length; si += 1) {
    const st = s.layout.streets[si];
    const isElev = Boolean(st.elevated) || st.style === 'monumental_bridge' || st.style === 'viaduct';
    if (isElev && st.points.length >= 2) {
      s.balconyDisks.push(...computeMonumentalOverlookDisks(st.points, st.width, mpu));
    }
  }
}

function pruneSegClearForSnap(s: PruneRoadState, a: Vec2, b: Vec2, roadHalf: number): boolean {
  pruneEnsureSnapCtx(s);
  const steps = Math.max(3, Math.ceil(dist(a, b) / 2.2));
  const waterCaches = s.waterCaches;
  const wallLines = s.wallLines;
  const lmPolys = s.lmPolys;
  const balconyDisks = s.balconyDisks;
  const ax = a[0];
  const ay = a[1];
  const dx = b[0] - ax;
  const dy = b[1] - ay;
  // Test endpoint b first (most blocked snaps land directly inside wall/water/landmark!)
  for (let si = 0; si < steps; si += 1) {
    const step = si === 0 ? steps : si;
    const t = step / steps;
    const px = ax + dx * t;
    const py = ay + dy * t;
    if (waterCaches.length > 0 && pointInAnyWaterMargin(px, py, waterCaches, roadHalf + 2.5)) return false;
    for (let wi = 0; wi < wallLines.length; wi += 1) {
      const wl = wallLines[wi];
      const need = wl.half + roadHalf + 3.4;
      if (px < wl.box.minX - need || px > wl.box.maxX + need || py < wl.box.minY - need || py > wl.box.maxY + need) continue;
      if (polylineWithinDist(px, py, wl.line, need)) return false;
    }
    for (let li = 0; li < lmPolys.length; li += 1) {
      const lp = lmPolys[li];
      const need = roadHalf + 3.6;
      if (px < lp.box.minX - need || px > lp.box.maxX + need || py < lp.box.minY - need || py > lp.box.maxY + need) continue;
      if (pointInOpenPolyXY(px, py, lp.poly) || openRingWithinDist(px, py, lp.poly, need)) return false;
    }
    for (let di = 0; di < balconyDisks.length; di += 1) {
      const dk = balconyDisks[di];
      const need = dk.radius + roadHalf + 1.85;
      const ddx = px - dk.center[0];
      const ddy = py - dk.center[1];
      if (ddx * ddx + ddy * ddy < need * need) return false;
    }
  }
  return true;
}

function pruneSampleArc(pts: readonly Vec2[], cum: readonly number[], s: number): Vec2 {
  if (s <= 0) return pts[0];
  const total = cum[cum.length - 1];
  if (s >= total) return pts[pts.length - 1];
  for (let i = 1; i < cum.length; i += 1) {
    if (s <= cum[i]) {
      const seg = Math.max(1e-9, cum[i] - cum[i - 1]);
      const u = clamp((s - cum[i - 1]) / seg, 0, 1);
      return roundPt([
        pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * u,
        pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * u,
      ]);
    }
  }
  return pts[pts.length - 1];
}

function pruneSliceByArc(pts: readonly Vec2[], cum: readonly number[], s0: number, s1: number): Vec2[] {
  if (s1 <= s0 + 0.5) return [];
  const res: Vec2[] = [pruneSampleArc(pts, cum, s0)];
  for (let i = 1; i < pts.length - 1; i += 1) {
    if (cum[i] > s0 + 0.4 && cum[i] < s1 - 0.4) {
      res.push(pts[i]);
    }
  }
  const endP = pruneSampleArc(pts, cum, s1);
  if (dist(res[res.length - 1], endP) > 0.4) res.push(endP);
  return res;
}

function pruneInsertStreetToGrid(s: PruneRoadState, idx: number, st: StreetSegment, pad: number): void {
  const pts = st.points;
  if (pts.length < 2 || st.elevated) return;
  const grid = s.stGrid;
  if (pts.length === 2) {
    const a = pts[0];
    const b = pts[1];
    const dx = Math.abs(b[0] - a[0]);
    const dy = Math.abs(b[1] - a[1]);
    if (dx > 36 && dy > 36) {
      const steps = Math.min(8, Math.ceil((dx > dy ? dx : dy) / 32));
      const invS = 1 / steps;
      const vx = b[0] - a[0];
      const vy = b[1] - a[1];
      let px = a[0];
      let py = a[1];
      for (let k = 1; k <= steps; k += 1) {
        const nx = a[0] + vx * (k * invS);
        const ny = a[1] + vy * (k * invS);
        grid.insert(
          (px < nx ? px : nx) - pad,
          (py < ny ? py : ny) - pad,
          (px > nx ? px : nx) + pad,
          (py > ny ? py : ny) + pad,
          idx,
        );
        px = nx;
        py = ny;
      }
    } else {
      const box = s.boxes[idx];
      grid.insert(box.minX - pad, box.minY - pad, box.maxX + pad, box.maxY + pad, idx);
    }
  } else {
    for (let k = 1; k < pts.length; k += 1) {
      const a = pts[k - 1];
      const b = pts[k];
      const x0 = a[0] < b[0] ? a[0] : b[0];
      const x1 = a[0] > b[0] ? a[0] : b[0];
      const y0 = a[1] < b[1] ? a[1] : b[1];
      const y1 = a[1] > b[1] ? a[1] : b[1];
      grid.insert(x0 - pad, y0 - pad, x1 + pad, y1 + pad, idx);
    }
  }
}

function pruneInitStreetMeta(s: PruneRoadState, i: number): void {
  const st = s.workStreets[i];
  const hw = st.width * 0.5;
  s.halfWArr[i] = hw;
  if (hw > s.maxHalfW) s.maxHalfW = hw;
  const pts = st.points;
  s.ptsArr[i] = pts;
  const kind = st.kind;
  if (kind === 'passage') {
    s.isFineArr[i] = 1;
    s.isPassageArr[i] = 1;
  } else if (kind === 'alley') {
    s.isFineArr[i] = 1;
  } else if (kind === 'arterial' || kind === 'street') {
    s.isBackboneArr[i] = 1;
  }
  if (st.elevated) s.isElevatedArr[i] = 1;
  const id = st.id;
  if (id.charCodeAt(3) === 115 && id.startsWith('st-sub-')) {
    s.isSubArr[i] = 1;
  } else {
    if (pruneIsProtectedStreet(st)) s.isProtArr[i] = 1;
    if (id.startsWith('st-quay-') || id.startsWith('st-canal-quay-') || id === 'st-harbor-quay') {
      s.isQuayArr[i] = 1;
    }
  }
  if (pts.length < 2) {
    s.dead[i] = 1;
    return;
  }
  if (pts.length > 2) {
    s.isMultiSegArr[i] = 1;
  } else {
    s.segAx[i] = pts[0][0];
    s.segAy[i] = pts[0][1];
    s.segBx[i] = pts[1][0];
    s.segBy[i] = pts[1][1];
  }
  if (kind === 'arterial' && !st.elevated) s.arterialIdx.push(i);
  pruneInsertStreetToGrid(s, i, st, hw + 0.5);
}

function pruneEnsureAllInGrid(s: PruneRoadState): void {
  if (s.allInserted || !s.inWin) return;
  s.allInserted = true;
  const inWin = s.inWin;
  for (let i = 0; i < s.nTotal; i += 1) {
    if (!inWin[i]) {
      inWin[i] = 1;
      s.winIdx.push(i);
      pruneInitStreetMeta(s, i);
    }
  }
  const list = s.idxList;
  for (let i = 0; i < s.nTotal; i += 1) list[i] = i;
  s.idxLen = s.nTotal;
}

function pruneStampDirtyGrid(s: PruneRoadState, b: BBox4, val: number): void {
  const inv = s.dirtyCellInv;
  const maxC = s.dirtyMaxC;
  const maxR = s.dirtyMaxR;
  const cols = s.dirtyCols;
  const grid = s.dirtyGrid;
  const fx0 = (b.minX - 10) * inv;
  const fx1 = (b.maxX + 10) * inv;
  const fy0 = (b.minY - 10) * inv;
  const fy1 = (b.maxY + 10) * inv;
  const c0 = fx0 <= 0 ? 0 : fx0 >= maxC ? maxC : fx0 | 0;
  const c1 = fx1 <= 0 ? 0 : fx1 >= maxC ? maxC : fx1 | 0;
  const r0 = fy0 <= 0 ? 0 : fy0 >= maxR ? maxR : fy0 | 0;
  const r1 = fy1 <= 0 ? 0 : fy1 >= maxR ? maxR : fy1 | 0;
  for (let r = r0; r <= r1; r += 1) {
    const off = r * cols;
    for (let c = c0; c <= c1; c += 1) grid[off + c] = val;
  }
}

function pruneIsNearDirtyVal(s: PruneRoadState, b: BBox4, minVal: number): boolean {
  const inv = s.dirtyCellInv;
  const maxC = s.dirtyMaxC;
  const maxR = s.dirtyMaxR;
  const cols = s.dirtyCols;
  const grid = s.dirtyGrid;
  const fx0 = b.minX * inv;
  const fx1 = b.maxX * inv;
  const fy0 = b.minY * inv;
  const fy1 = b.maxY * inv;
  const c0 = fx0 <= 0 ? 0 : fx0 >= maxC ? maxC : fx0 | 0;
  const c1 = fx1 <= 0 ? 0 : fx1 >= maxC ? maxC : fx1 | 0;
  const r0 = fy0 <= 0 ? 0 : fy0 >= maxR ? maxR : fy0 | 0;
  const r1 = fy1 <= 0 ? 0 : fy1 >= maxR ? maxR : fy1 | 0;
  for (let r = r0; r <= r1; r += 1) {
    const off = r * cols;
    for (let c = c0; c <= c1; c += 1) {
      if (grid[off + c] >= minVal) return true;
    }
  }
  return false;
}

function pruneMarkChangedBox(s: PruneRoadState, b: BBox4, curDirtyVal: number): void {
  if (b.minX < s.allChgMinX) s.allChgMinX = b.minX;
  if (b.minY < s.allChgMinY) s.allChgMinY = b.minY;
  if (b.maxX > s.allChgMaxX) s.allChgMaxX = b.maxX;
  if (b.maxY > s.allChgMaxY) s.allChgMaxY = b.maxY;
  if (!s.allInserted && (b.minX < s.wMinX + 150 || b.maxX > s.wMaxX - 150 || b.minY < s.wMinY + 150 || b.maxY > s.wMaxY - 150)) {
    pruneEnsureAllInGrid(s);
  }
  pruneStampDirtyGrid(s, b, curDirtyVal);
}

function pruneEnsureEndpointInGrid(s: PruneRoadState, ep0: number, ep1: number): void {
  if (s.allInserted) return;
  let covered = ep0 >= s.wMinX + 20 && ep0 <= s.wMaxX - 20 && ep1 >= s.wMinY + 20 && ep1 <= s.wMaxY - 20;
  if (!covered) {
    const extraHalos = s.extraHalos;
    for (let hi = 0; hi < extraHalos.length; hi += 1) {
      const h = extraHalos[hi];
      if (ep0 >= h.minX + 20 && ep0 <= h.maxX - 20 && ep1 >= h.minY + 20 && ep1 <= h.maxY - 20) {
        covered = true;
        break;
      }
    }
  }
  if (!covered) pruneEnsureAllInGrid(s);
}

function pruneFineEndConnected(s: PruneRoadState, i: number, ep0: number, ep1: number): boolean {
  const stHalf = s.halfWArr[i];
  const qPad = stHalf + 1.5;
  const stFineHalf = stHalf > 0.35 ? stHalf : 0.35;
  const grid = s.stGrid;
  const gInv = grid.invCell;
  const gCols = grid.cols;
  const gMaxC = gCols - 1;
  const gMaxR = grid.rows - 1;
  const gCells = grid.cells;
  const fx0 = (ep0 - qPad) * gInv;
  const fx1 = (ep0 + qPad) * gInv;
  const fy0 = (ep1 - qPad) * gInv;
  const fy1 = (ep1 + qPad) * gInv;
  const c0 = fx0 <= 0 ? 0 : fx0 >= gMaxC ? gMaxC : fx0 | 0;
  const c1 = fx1 <= 0 ? 0 : fx1 >= gMaxC ? gMaxC : fx1 | 0;
  const r0 = fy0 <= 0 ? 0 : fy0 >= gMaxR ? gMaxR : fy0 | 0;
  const r1 = fy1 <= 0 ? 0 : fy1 >= gMaxR ? gMaxR : fy1 | 0;
  const multiCell = c0 !== c1 || r0 !== r1;
  const dead = s.dead;
  const stVisit = s.stVisit;
  const halfWArr = s.halfWArr;
  const boxMinX = s.boxMinX;
  const boxMinY = s.boxMinY;
  const boxMaxX = s.boxMaxX;
  const boxMaxY = s.boxMaxY;
  const ptsArr = s.ptsArr;
  const isMultiSegArr = s.isMultiSegArr;
  const segAx = s.segAx;
  const segAy = s.segAy;
  const segBx = s.segBx;
  const segBy = s.segBy;
  let cur = 0;
  if (multiCell) {
    s.stStamp += 1;
    cur = s.stStamp;
  }
  for (let gr = r0; gr <= r1; gr += 1) {
    const rowOff = gr * gCols;
    for (let gc = c0; gc <= c1; gc += 1) {
      const bucket = gCells[rowOff + gc];
      if (!bucket) continue;
      for (let bi2 = 0; bi2 < bucket.length; bi2 += 1) {
        const j = bucket[bi2];
        if (j === i || dead[j]) continue;
        if (multiCell) {
          if (stVisit[j] === cur) continue;
          stVisit[j] = cur;
        }
        const directTol = halfWArr[j] + stFineHalf + 0.45;
        if (
          ep0 < boxMinX[j] - directTol ||
          ep0 > boxMaxX[j] + directTol ||
          ep1 < boxMinY[j] - directTol ||
          ep1 > boxMaxY[j] + directTol
        ) {
          continue;
        }
        if (isMultiSegArr[j] === 0) {
          const ax = segAx[j];
          const ay = segAy[j];
          const dx = segBx[j] - ax;
          const dy = segBy[j] - ay;
          const l2 = dx * dx + dy * dy;
          let u = l2 > 1e-12 ? ((ep0 - ax) * dx + (ep1 - ay) * dy) / l2 : 0;
          if (u < 0) u = 0;
          else if (u > 1) u = 1;
          const qx = ep0 - (ax + dx * u);
          const qy = ep1 - (ay + dy * u);
          if (qx * qx + qy * qy <= directTol * directTol) return true;
        } else if (polylineWithinDist(ep0, ep1, ptsArr[j], directTol)) {
          return true;
        }
      }
    }
  }
  return false;
}

function pruneCoarseEndConnected(
  s: PruneRoadState,
  i: number,
  pts: readonly Vec2[],
  ep0: number,
  ep1: number,
  atStart: boolean,
): boolean {
  let ux = 0;
  let uy = 0;
  let hasUnit = false;
  const stHalf = s.halfWArr[i];
  const qPad = stHalf + 3.8;
  const stFineHalf = stHalf > 0.35 ? stHalf : 0.35;
  const perpTol = stHalf + 1.8;
  const grid = s.stGrid;
  const gInv = grid.invCell;
  const gCols = grid.cols;
  const gMaxC = gCols - 1;
  const gMaxR = grid.rows - 1;
  const gCells = grid.cells;
  const fx0 = (ep0 - qPad) * gInv;
  const fx1 = (ep0 + qPad) * gInv;
  const fy0 = (ep1 - qPad) * gInv;
  const fy1 = (ep1 + qPad) * gInv;
  const c0 = fx0 <= 0 ? 0 : fx0 >= gMaxC ? gMaxC : fx0 | 0;
  const c1 = fx1 <= 0 ? 0 : fx1 >= gMaxC ? gMaxC : fx1 | 0;
  const r0 = fy0 <= 0 ? 0 : fy0 >= gMaxR ? gMaxR : fy0 | 0;
  const r1 = fy1 <= 0 ? 0 : fy1 >= gMaxR ? gMaxR : fy1 | 0;
  const multiCell = c0 !== c1 || r0 !== r1;
  const dead = s.dead;
  const stVisit = s.stVisit;
  const halfWArr = s.halfWArr;
  const boxMinX = s.boxMinX;
  const boxMinY = s.boxMinY;
  const boxMaxX = s.boxMaxX;
  const boxMaxY = s.boxMaxY;
  const ptsArr = s.ptsArr;
  const isFineArr = s.isFineArr;
  const isQuayArr = s.isQuayArr;
  let cur = 0;
  if (multiCell) {
    s.stStamp += 1;
    cur = s.stStamp;
  }
  for (let gr = r0; gr <= r1; gr += 1) {
    const rowOff = gr * gCols;
    for (let gc = c0; gc <= c1; gc += 1) {
      const bucket = gCells[rowOff + gc];
      if (!bucket) continue;
      for (let bi2 = 0; bi2 < bucket.length; bi2 += 1) {
        const j = bucket[bi2];
        if (j === i || dead[j]) continue;
        if (multiCell) {
          if (stVisit[j] === cur) continue;
          stVisit[j] = cur;
        }
        const oHalf = halfWArr[j];
        const isFinePair = isFineArr[j] === 1;
        const directTol = isFinePair
          ? oHalf + stFineHalf + 0.45
          : isQuayArr[j] === 1
            ? (stHalf > oHalf ? stHalf : oHalf) + 1.8
            : oHalf + 1.5;
        const alongTol = oHalf + 0.8;
        const maxCheck = isFinePair ? directTol : directTol > perpTol + alongTol ? directTol : perpTol + alongTol;
        if (
          ep0 < boxMinX[j] - maxCheck ||
          ep0 > boxMaxX[j] + maxCheck ||
          ep1 < boxMinY[j] - maxCheck ||
          ep1 > boxMaxY[j] + maxCheck
        ) {
          continue;
        }
        const opts2 = ptsArr[j];
        let bestD2: number;
        let bestQx: number;
        let bestQy: number;
        if (opts2.length === 2) {
          const a = opts2[0];
          const b = opts2[1];
          const sdx = b[0] - a[0];
          const sdy = b[1] - a[1];
          const l2 = sdx * sdx + sdy * sdy;
          let u = l2 > 1e-9 ? ((ep0 - a[0]) * sdx + (ep1 - a[1]) * sdy) / l2 : 0;
          if (u < 0) u = 0;
          else if (u > 1) u = 1;
          bestQx = a[0] + sdx * u;
          bestQy = a[1] + sdy * u;
          const qdx = ep0 - bestQx;
          const qdy = ep1 - bestQy;
          bestD2 = qdx * qdx + qdy * qdy;
        } else {
          bestD2 = Infinity;
          bestQx = 0;
          bestQy = 0;
          for (let k = 1; k < opts2.length; k += 1) {
            const a = opts2[k - 1];
            const b = opts2[k];
            const sdx = b[0] - a[0];
            const sdy = b[1] - a[1];
            const l2 = sdx * sdx + sdy * sdy;
            let u = l2 > 1e-9 ? ((ep0 - a[0]) * sdx + (ep1 - a[1]) * sdy) / l2 : 0;
            if (u < 0) u = 0;
            else if (u > 1) u = 1;
            const qx = a[0] + sdx * u;
            const qy = a[1] + sdy * u;
            const d2 = (ep0 - qx) * (ep0 - qx) + (ep1 - qy) * (ep1 - qy);
            if (d2 < bestD2) {
              bestD2 = d2;
              bestQx = qx;
              bestQy = qy;
            }
          }
        }
        if (bestD2 <= directTol * directTol) return true;
        if (isFinePair) continue;
        if (bestD2 > (perpTol + alongTol) * (perpTol + alongTol)) continue;
        if (!hasUnit) {
          const adj = atStart ? pts[1] : pts[pts.length - 2];
          const tdx = ep0 - adj[0];
          const tdy = ep1 - adj[1];
          const tLen = Math.sqrt(tdx * tdx + tdy * tdy);
          ux = tLen > 1e-6 ? tdx / tLen : 1;
          uy = tLen > 1e-6 ? tdy / tLen : 0;
          hasUnit = true;
        }
        const vx = bestQx - ep0;
        const vy = bestQy - ep1;
        const along = Math.abs(vx * ux + vy * uy);
        const perp = Math.abs(-vx * uy + vy * ux);
        if (along <= alongTol && perp <= perpTol) return true;
      }
    }
  }
  return false;
}

function pruneCheckAcuteWedge(s: PruneRoadState, i: number, st: StreetSegment, p0: Vec2, p1: Vec2): boolean {
  const artIdx = s.arterialIdx;
  if (artIdx.length < 2) return false;
  const hitArts: number[] = [];
  const dead = s.dead;
  const boxes = s.boxes;
  const workStreets = s.workStreets;
  const stW = st.width;
  const p0x = p0[0];
  const p0y = p0[1];
  const p1x = p1[0];
  const p1y = p1[1];
  for (let ai = 0; ai < artIdx.length; ai += 1) {
    const j = artIdx[ai];
    if (j === i || dead[j]) continue;
    const o = workStreets[j];
    const tol = (stW > o.width ? stW : o.width) * 0.5 + 1.8;
    const ob = boxes[j];
    const near0 =
      p0x >= ob.minX - tol &&
      p0x <= ob.maxX + tol &&
      p0y >= ob.minY - tol &&
      p0y <= ob.maxY + tol &&
      polylineWithinDist(p0x, p0y, o.points, tol);
    if (near0) {
      hitArts.push(j);
      continue;
    }
    const near1 =
      p1x >= ob.minX - tol &&
      p1x <= ob.maxX + tol &&
      p1y >= ob.minY - tol &&
      p1y <= ob.maxY + tol &&
      polylineWithinDist(p1x, p1y, o.points, tol);
    if (near1) hitArts.push(j);
  }
  if (hitArts.length < 2) return false;
  for (let a = 0; a < hitArts.length; a += 1) {
    const sA = workStreets[hitArts[a]].points;
    const dAx = sA[sA.length - 1][0] - sA[0][0];
    const dAy = sA[sA.length - 1][1] - sA[0][1];
    const lA = Math.hypot(dAx, dAy);
    if (lA < 1e-4) continue;
    for (let b = a + 1; b < hitArts.length; b += 1) {
      const sB = workStreets[hitArts[b]].points;
      const dBx = sB[sB.length - 1][0] - sB[0][0];
      const dBy = sB[sB.length - 1][1] - sB[0][1];
      const lB = Math.hypot(dBx, dBy);
      if (lB < 1e-4) continue;
      if (Math.abs((dAx * dBx + dAy * dBy) / (lA * lB)) > 0.866) return true;
    }
  }
  return false;
}

function pruneTrySnapEnd(
  s: PruneRoadState,
  i: number,
  pts: Vec2[],
  isSub: boolean,
  atStart: boolean,
): Vec2 | null {
  const ep = atStart ? pts[0] : pts[pts.length - 1];
  const prev = atStart ? pts[1] : pts[pts.length - 2];
  const ep0 = ep[0];
  const ep1 = ep[1];
  const dx = ep0 - prev[0];
  const dy = ep1 - prev[1];
  const dLen = Math.hypot(dx, dy);
  if (dLen < 1e-4) return null;
  const ux = dx / dLen;
  const uy = dy / dLen;
  const maxSnap = s.isPassageArr[i] === 1 ? 10.0 : isSub ? 14.0 : 28.0;
  const rdx = ux * maxSnap;
  const rdy = uy * maxSnap;
  const rayEndX = ep0 + rdx;
  const rayEndY = ep1 + rdy;
  let bestD = maxSnap;
  let bestPt: Vec2 | null = null;
  let bestProjD = maxSnap < 4.8 ? maxSnap : 4.8;
  let bestProjPt: Vec2 | null = null;
  s.stStamp += 1;
  const sCur = s.stStamp;
  const grid = s.stGrid;
  const gInv = grid.invCell;
  const gCols = grid.cols;
  const gMaxC = gCols - 1;
  const gMaxR = grid.rows - 1;
  const gCells = grid.cells;
  const rMinX = ep0 < rayEndX ? ep0 : rayEndX;
  const rMaxX = ep0 > rayEndX ? ep0 : rayEndX;
  const rMinY = ep1 < rayEndY ? ep1 : rayEndY;
  const rMaxY = ep1 > rayEndY ? ep1 : rayEndY;
  const sfx0 = (rMinX - 6) * gInv;
  const sfx1 = (rMaxX + 6) * gInv;
  const sfy0 = (rMinY - 6) * gInv;
  const sfy1 = (rMaxY + 6) * gInv;
  const sc0 = sfx0 <= 0 ? 0 : sfx0 >= gMaxC ? gMaxC : sfx0 | 0;
  const sc1 = sfx1 <= 0 ? 0 : sfx1 >= gMaxC ? gMaxC : sfx1 | 0;
  const sr0 = sfy0 <= 0 ? 0 : sfy0 >= gMaxR ? gMaxR : sfy0 | 0;
  const sr1 = sfy1 <= 0 ? 0 : sfy1 >= gMaxR ? gMaxR : sfy1 | 0;
  const dead = s.dead;
  const stVisit = s.stVisit;
  const boxes = s.boxes;
  const ptsArr = s.ptsArr;
  const roadHalf = s.halfWArr[i];
  const rMinX5 = rMinX - 5;
  const rMaxX5 = rMaxX + 5;
  const rMinY5 = rMinY - 5;
  const rMaxY5 = rMaxY + 5;
  for (let gr = sr0; gr <= sr1; gr += 1) {
    const rowOff = gr * gCols;
    for (let gc = sc0; gc <= sc1; gc += 1) {
      const bucket = gCells[rowOff + gc];
      if (!bucket) continue;
      for (let bk = 0; bk < bucket.length; bk += 1) {
        const j = bucket[bk];
        if (j === i || dead[j] || stVisit[j] === sCur) continue;
        stVisit[j] = sCur;
        const ob2 = boxes[j];
        if (rMaxX5 < ob2.minX || rMinX5 > ob2.maxX || rMaxY5 < ob2.minY || rMinY5 > ob2.maxY) {
          continue;
        }
        const opts2 = ptsArr[j];
        for (let k = 1; k < opts2.length; k += 1) {
          const oa = opts2[k - 1];
          const ob = opts2[k];
          const oax = oa[0];
          const obx = ob[0];
          const oMinX = oax < obx ? oax : obx;
          const oMaxX = oax > obx ? oax : obx;
          if (oMaxX < rMinX5 || oMinX > rMaxX5) continue;
          const oay = oa[1];
          const oby = ob[1];
          const oMinY = oay < oby ? oay : oby;
          const oMaxY = oay > oby ? oay : oby;
          if (oMaxY < rMinY5 || oMinY > rMaxY5) continue;
          const sdx = obx - oax;
          const sdy = oby - oay;
          const den = rdx * sdy - rdy * sdx;
          if (den < -1e-12 || den > 1e-12) {
            const ox = oax - ep0;
            const oy = oay - ep1;
            const t = (ox * sdy - oy * sdx) / den;
            if (t > 0.005 && t < 1 - 1e-7) {
              const u = (ox * rdy - oy * rdx) / den;
              if (u > 1e-7 && u < 1 - 1e-7) {
                const hitD = t * maxSnap;
                if (hitD < bestD) {
                  const cand: Vec2 = roundPt([ep0 + ux * hitD, ep1 + uy * hitD]);
                  if (pruneSegClearForSnap(s, ep, cand, roadHalf)) {
                    bestD = hitD;
                    bestPt = cand;
                  }
                }
              }
            }
          }
          if (!bestPt && ep0 + bestProjD >= oMinX && ep0 - bestProjD <= oMaxX && ep1 + bestProjD >= oMinY && ep1 - bestProjD <= oMaxY) {
            const qd2 = pointToSegDistSq(ep0, ep1, oax, oay, obx, oby);
            if (qd2 > 0.0025 && qd2 < bestProjD * bestProjD) {
              const q = closestPointOnSeg(ep, oa, ob);
              const qd = Math.sqrt(qd2);
              const cand = roundPt(q);
              if (pruneSegClearForSnap(s, ep, cand, roadHalf)) {
                bestProjD = qd;
                bestProjPt = cand;
              }
            }
          }
        }
      }
    }
  }
  const chosen = bestPt ?? bestProjPt;
  if (chosen) {
    const cLen = Math.hypot(chosen[0] - ep0, chosen[1] - ep1);
    const cCos = cLen > 1e-6 ? ((chosen[0] - ep0) * ux + (chosen[1] - ep1) * uy) / cLen : 1;
    const prev2 = pts.length >= 3 ? (atStart ? pts[2] : pts[pts.length - 3]) : null;
    let prevTurnOk = dist(prev, chosen) >= 1.2;
    if (prevTurnOk && prev2) {
      const p1x = prev[0] - prev2[0];
      const p1y = prev[1] - prev2[1];
      const p2x = chosen[0] - prev[0];
      const p2y = chosen[1] - prev[1];
      const l1 = Math.hypot(p1x, p1y);
      const l2p = Math.hypot(p2x, p2y);
      if (l1 > 1e-6 && l2p > 1e-6 && (p1x * p2x + p1y * p2y) / (l1 * l2p) < -0.1) {
        prevTurnOk = false;
      }
    }
    const wantReplace = bestPt !== null || cCos < -0.1 || (cCos >= 0.96 && cLen <= 14);
    if (wantReplace && prevTurnOk && (bestPt !== null || pruneSegClearForSnap(s, prev, chosen, roadHalf))) {
      if (atStart) pts[0] = chosen;
      else pts[pts.length - 1] = chosen;
    } else if (cCos >= -0.1) {
      if (atStart) pts.unshift(chosen);
      else pts.push(chosen);
    } else {
      return null;
    }
    while (pts.length > 2 && dist(pts[0], pts[1]) < 0.15) pts.splice(1, 1);
    while (pts.length > 2 && dist(pts[pts.length - 1], pts[pts.length - 2]) < 0.15) pts.splice(pts.length - 2, 1);
    return chosen;
  }
  return null;
}

/** Zero-alloc exact parameter t in [0, 1] on segment A of the closest/crossing point with segment B. */
function segSegClosestArcT(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): number {
  const rx = bx - ax;
  const ry = by - ay;
  const sx = dx - cx;
  const sy = dy - cy;
  const den = rx * sy - ry * sx;
  if (den < -1e-12 || den > 1e-12) {
    const qx = cx - ax;
    const qy = cy - ay;
    const t = (qx * sy - qy * sx) / den;
    if (t > 1e-7 && t < 1 - 1e-7) {
      const u = (qx * ry - qy * rx) / den;
      if (u > 1e-7 && u < 1 - 1e-7) return t;
    }
  }
  const rLen2 = rx * rx + ry * ry;
  const sLen2 = sx * sx + sy * sy;
  // Candidate 1: a0 -> B
  let bestD2 = pointToSegDistSq(ax, ay, cx, cy, dx, dy);
  let bestT = 0;
  // Candidate 2: a1 -> B
  const d1 = pointToSegDistSq(bx, by, cx, cy, dx, dy);
  if (d1 < bestD2) {
    bestD2 = d1;
    bestT = 1;
  }
  // Candidate 3: c -> A
  if (rLen2 > 1e-12) {
    let tc = ((cx - ax) * rx + (cy - ay) * ry) / rLen2;
    if (tc < 0) tc = 0;
    else if (tc > 1) tc = 1;
    const ex = cx - (ax + rx * tc);
    const ey = cy - (ay + ry * tc);
    const dc = ex * ex + ey * ey;
    if (dc < bestD2) {
      bestD2 = dc;
      bestT = tc;
    }
    // Candidate 4: d -> A
    let td = ((dx - ax) * rx + (dy - ay) * ry) / rLen2;
    if (td < 0) td = 0;
    else if (td > 1) td = 1;
    const fx = dx - (ax + rx * td);
    const fy = dy - (ay + ry * td);
    const dd = fx * fx + fy * fy;
    if (dd < bestD2) {
      bestT = td;
    }
  } else if (sLen2 < 0) {
    return 0;
  }
  return bestT;
}

function pruneTrimOrKillDisconnected(
  s: PruneRoadState,
  i: number,
  pts: Vec2[],
  bi: BBox4,
  isSub: boolean,
  totalLen: number,
  c0: boolean,
  c1: boolean,
  curDirtyVal: number,
): boolean {
  const p0 = pts[0];
  const p1 = pts[pts.length - 1];
  const boxes = s.boxes;
  const stHalf = s.halfWArr[i];
  const isPassage = s.isPassageArr[i] === 1;
  const cum: number[] = [0];
  for (let k = 1; k < pts.length; k += 1) cum.push(cum[k - 1] + dist(pts[k - 1], pts[k]));

  const junctions: number[] = [];
  if (c0) junctions.push(0);
  if (c1) junctions.push(totalLen);
  s.stStamp += 1;
  const jCur = s.stStamp;
  const jPad = (stHalf > s.maxHalfW ? stHalf : s.maxHalfW) + 1.8;
  const grid = s.stGrid;
  const gInv = grid.invCell;
  const gCols = grid.cols;
  const gMaxC = gCols - 1;
  const gMaxR = grid.rows - 1;
  const gCells = grid.cells;
  const jfx0 = (bi.minX - jPad) * gInv;
  const jfx1 = (bi.maxX + jPad) * gInv;
  const jfy0 = (bi.minY - jPad) * gInv;
  const jfy1 = (bi.maxY + jPad) * gInv;
  const jc0 = jfx0 <= 0 ? 0 : jfx0 >= gMaxC ? gMaxC : jfx0 | 0;
  const jc1 = jfx1 <= 0 ? 0 : jfx1 >= gMaxC ? gMaxC : jfx1 | 0;
  const jr0 = jfy0 <= 0 ? 0 : jfy0 >= gMaxR ? gMaxR : jfy0 | 0;
  const jr1 = jfy1 <= 0 ? 0 : jfy1 >= gMaxR ? gMaxR : jfy1 | 0;
  const dead = s.dead;
  const stVisit = s.stVisit;
  const ptsArr = s.ptsArr;
  const halfWArr = s.halfWArr;
  for (let gr = jr0; gr <= jr1; gr += 1) {
    const rowOff = gr * gCols;
    for (let gc = jc0; gc <= jc1; gc += 1) {
      const bucket = gCells[rowOff + gc];
      if (!bucket) continue;
      for (let bk = 0; bk < bucket.length; bk += 1) {
        const j = bucket[bk];
        if (j === i || dead[j] || stVisit[j] === jCur) continue;
        stVisit[j] = jCur;
        const oHalf = halfWArr[j];
        const tol = (stHalf > oHalf ? stHalf : oHalf) + 1.5;
        const ob = boxes[j];
        if (bi.maxX + tol < ob.minX || bi.minX - tol > ob.maxX || bi.maxY + tol < ob.minY || bi.minY - tol > ob.maxY) continue;
        const opts2 = ptsArr[j];
        const tolSq = tol * tol;
        for (let aIdx = 1; aIdx < pts.length; aIdx += 1) {
          const a0 = pts[aIdx - 1];
          const a1 = pts[aIdx];
          const a0x = a0[0];
          const a0y = a0[1];
          const a1x = a1[0];
          const a1y = a1[1];
          const aMinX = (a0x < a1x ? a0x : a1x) - tol;
          const aMaxX = (a0x > a1x ? a0x : a1x) + tol;
          const aMinY = (a0y < a1y ? a0y : a1y) - tol;
          const aMaxY = (a0y > a1y ? a0y : a1y) + tol;
          if (aMaxX < ob.minX || aMinX > ob.maxX || aMaxY < ob.minY || aMinY > ob.maxY) continue;
          const segL = Math.max(1e-6, cum[aIdx] - cum[aIdx - 1]);
          for (let bIdx = 1; bIdx < opts2.length; bIdx += 1) {
            const b0 = opts2[bIdx - 1];
            const b1 = opts2[bIdx];
            const b0x = b0[0];
            const b1x = b1[0];
            if ((b0x > b1x ? b0x : b1x) < aMinX || (b0x < b1x ? b0x : b1x) > aMaxX) continue;
            const b0y = b0[1];
            const b1y = b1[1];
            if ((b0y > b1y ? b0y : b1y) < aMinY || (b0y < b1y ? b0y : b1y) > aMaxY) continue;
            const dSq = segSegDistSqXY(a0x, a0y, a1x, a1y, b0x, b0y, b1x, b1y);
            if (dSq > tolSq) continue;
            const arcT = segSegClosestArcT(a0x, a0y, a1x, a1y, b0x, b0y, b1x, b1y);
            junctions.push(cum[aIdx - 1] + arcT * segL);
          }
        }
      }
    }
  }

  if (junctions.length === 0) {
    dead[i] = 1;
    pruneMarkChangedBox(s, bi, curDirtyVal);
    return true;
  }

  if (!c0 && !c1) {
    const oldP0 = pts[0];
    const oldP1 = pts[pts.length - 1];
    const ch0 = pruneTrySnapEnd(s, i, pts, isSub, true);
    const ch1 = pruneTrySnapEnd(s, i, pts, isSub, false);
    if (ch0 || ch1) {
      const nb = bboxOfPts(pts);
      boxes[i] = nb;
      s.boxMinX[i] = nb.minX;
      s.boxMinY[i] = nb.minY;
      s.boxMaxX[i] = nb.maxX;
      s.boxMaxY[i] = nb.maxY;
      if (ch0) {
        pruneMarkChangedBox(s, {
          minX: Math.min(oldP0[0], ch0[0]) - 2,
          minY: Math.min(oldP0[1], ch0[1]) - 2,
          maxX: Math.max(oldP0[0], ch0[0]) + 2,
          maxY: Math.max(oldP0[1], ch0[1]) + 2,
        }, curDirtyVal);
      }
      if (ch1) {
        pruneMarkChangedBox(s, {
          minX: Math.min(oldP1[0], ch1[0]) - 2,
          minY: Math.min(oldP1[1], ch1[1]) - 2,
          maxX: Math.max(oldP1[0], ch1[0]) + 2,
          maxY: Math.max(oldP1[1], ch1[1]) + 2,
        }, curDirtyVal);
      }
      if (pts.length > 2) {
        s.isMultiSegArr[i] = 1;
      } else {
        s.isMultiSegArr[i] = 0;
        s.segAx[i] = pts[0][0];
        s.segAy[i] = pts[0][1];
        s.segBx[i] = pts[1][0];
        s.segBy[i] = pts[1][1];
      }
      pruneInsertStreetToGrid(s, i, s.workStreets[i], stHalf + 0.5);
      return true;
    }
  }

  junctions.sort((a, b) => a - b);
  const sMin = c0 ? 0 : junctions[0];
  const sMax = c1 ? totalLen : junctions[junctions.length - 1];
  if (sMax - sMin < (isPassage ? 5.5 : isSub ? 8.5 : 12.0)) {
    dead[i] = 1;
    pruneMarkChangedBox(s, bi, curDirtyVal);
    return true;
  }
  if (sMin > 0.5 || sMax < totalLen - 0.5) {
    const trimmed = pruneSliceByArc(pts, cum, sMin, sMax);
    if (trimmed.length >= 2 && polylineLength(trimmed) >= (isPassage ? 5.0 : 8.5)) {
      s.workStreets[i] = { ...s.workStreets[i], points: trimmed };
      s.ptsArr[i] = trimmed;
      const nb = bboxOfPts(trimmed);
      boxes[i] = nb;
      s.boxMinX[i] = nb.minX;
      s.boxMinY[i] = nb.minY;
      s.boxMaxX[i] = nb.maxX;
      s.boxMaxY[i] = nb.maxY;
      if (trimmed.length > 2) {
        s.isMultiSegArr[i] = 1;
      } else {
        s.isMultiSegArr[i] = 0;
        s.segAx[i] = trimmed[0][0];
        s.segAy[i] = trimmed[0][1];
        s.segBx[i] = trimmed[1][0];
        s.segBy[i] = trimmed[1][1];
      }
    } else {
      dead[i] = 1;
    }
    pruneMarkChangedBox(s, bi, curDirtyVal);
    return true;
  }
  if (
    (!c0 && !c1) ||
    isPassage ||
    isSub ||
    totalLen < 36 ||
    (!c0 && pruneNearWallAwayFromGate(s.gates, s.wallRingsOpen, p0)) ||
    (!c1 && pruneNearWallAwayFromGate(s.gates, s.wallRingsOpen, p1))
  ) {
    dead[i] = 1;
    pruneMarkChangedBox(s, bi, curDirtyVal);
    return true;
  }
  return false;
}

function pruneHandleDisconnected(
  s: PruneRoadState,
  i: number,
  pts: Vec2[],
  bi: BBox4,
  isSub: boolean,
  totalLen: number,
  c0: boolean,
  c1: boolean,
  curDirtyVal: number,
): boolean {
  if (c0 !== c1) {
    const oldEp = !c0 ? pts[0] : pts[pts.length - 1];
    const chosen = pruneTrySnapEnd(s, i, pts, isSub, !c0);
    if (chosen) {
      const nb = bboxOfPts(pts);
      s.boxes[i] = nb;
      s.boxMinX[i] = nb.minX;
      s.boxMinY[i] = nb.minY;
      s.boxMaxX[i] = nb.maxX;
      s.boxMaxY[i] = nb.maxY;
      pruneMarkChangedBox(
        s,
        {
          minX: Math.min(oldEp[0], chosen[0]) - 2,
          minY: Math.min(oldEp[1], chosen[1]) - 2,
          maxX: Math.max(oldEp[0], chosen[0]) + 2,
          maxY: Math.max(oldEp[1], chosen[1]) + 2,
        },
        curDirtyVal,
      );
      if (pts.length > 2) {
        s.isMultiSegArr[i] = 1;
      } else {
        s.isMultiSegArr[i] = 0;
        s.segAx[i] = pts[0][0];
        s.segAy[i] = pts[0][1];
        s.segBx[i] = pts[1][0];
        s.segBy[i] = pts[1][1];
      }
      pruneInsertStreetToGrid(s, i, s.workStreets[i], s.halfWArr[i] + 0.5);
      return true;
    }
  }
  return pruneTrimOrKillDisconnected(s, i, pts, bi, isSub, totalLen, c0, c1, curDirtyVal);
}

function pruneFixpointPass(s: PruneRoadState, pass: number): boolean {
  let changed = false;
  const prevDirtyVal = pass + 1;
  const curDirtyVal = pass + 2;
  const dead = s.dead;
  const clean = s.clean;
  const isProtArr = s.isProtArr;
  const isSubArr = s.isSubArr;
  const boxes = s.boxes;
  const ptsArr = s.ptsArr;
  const workStreets = s.workStreets;
  const idxList = s.idxList;
  const checkDirty0 = pass === 0 && s.hasSeedDirty;
  for (let li = 0; li < s.idxLen; li += 1) {
    const i = idxList[li];
    if (dead[i] || isProtArr[i] === 1) continue;
    const pts = ptsArr[i];
    const bi = boxes[i];
    if (pass > 0 && clean[i] === 1) {
      const ep0 = pts[0];
      const ep1 = pts[pts.length - 1];
      const dInv = s.dirtyCellInv;
      const dMaxC = s.dirtyMaxC;
      const dMaxR = s.dirtyMaxR;
      const dCols = s.dirtyCols;
      const dGrid = s.dirtyGrid;
      const f0x = ep0[0] * dInv;
      const f0y = ep0[1] * dInv;
      const c0d = f0x <= 0 ? 0 : f0x >= dMaxC ? dMaxC : f0x | 0;
      const r0d = f0y <= 0 ? 0 : f0y >= dMaxR ? dMaxR : f0y | 0;
      if (dGrid[r0d * dCols + c0d] < prevDirtyVal) {
        const f1x = ep1[0] * dInv;
        const f1y = ep1[1] * dInv;
        const c1d = f1x <= 0 ? 0 : f1x >= dMaxC ? dMaxC : f1x | 0;
        const r1d = f1y <= 0 ? 0 : f1y >= dMaxR ? dMaxR : f1y | 0;
        if (dGrid[r1d * dCols + c1d] < prevDirtyVal) continue;
      }
    } else if (checkDirty0 && !pruneIsNearDirtyVal(s, bi, prevDirtyVal)) {
      clean[i] = 1;
      continue;
    }
    clean[i] = 0;

    const isSub = isSubArr[i] === 1;
    let totalLen = 0;
    if (pts.length === 2) {
      const ddx = pts[1][0] - pts[0][0];
      const ddy = pts[1][1] - pts[0][1];
      totalLen = Math.sqrt(ddx * ddx + ddy * ddy);
    } else {
      for (let k = 1; k < pts.length; k += 1) totalLen += dist(pts[k - 1], pts[k]);
    }
    if (totalLen < 6) {
      dead[i] = 1;
      changed = true;
      pruneMarkChangedBox(s, bi, curDirtyVal);
      continue;
    }

    const p0 = pts[0];
    const p1 = pts[pts.length - 1];
    const p0x = p0[0];
    const p0y = p0[1];
    const p1x = p1[0];
    const p1y = p1[1];
    const isFineI = s.isFineArr[i] === 1;
    let c0: boolean;
    if (p0x < 24 || p0x > 1576 || p0y < 24 || p0y > 976) {
      c0 = true;
    } else {
      if (!s.allInserted) pruneEnsureEndpointInGrid(s, p0x, p0y);
      c0 = isFineI ? pruneFineEndConnected(s, i, p0x, p0y) : pruneCoarseEndConnected(s, i, pts, p0x, p0y, true);
    }
    let c1: boolean;
    if (p1x < 24 || p1x > 1576 || p1y < 24 || p1y > 976) {
      c1 = true;
    } else {
      if (!s.allInserted) pruneEnsureEndpointInGrid(s, p1x, p1y);
      c1 = isFineI ? pruneFineEndConnected(s, i, p1x, p1y) : pruneCoarseEndConnected(s, i, pts, p1x, p1y, false);
    }
    if (c0 && c1) {
      if (isSub && totalLen < 20 && pruneCheckAcuteWedge(s, i, workStreets[i], p0, p1)) {
        dead[i] = 1;
        changed = true;
        pruneMarkChangedBox(s, bi, curDirtyVal);
        continue;
      }
      clean[i] = 1;
      continue;
    }

    if (pruneHandleDisconnected(s, i, pts, bi, isSub, totalLen, c0, c1, curDirtyVal)) {
      changed = true;
    } else {
      clean[i] = 1;
    }
  }
  return changed;
}

interface PruneBfsGraph {
  adjHead: Int32Array;
  adjTo: Int32Array;
  adjNext: Int32Array;
  adjLen: number;
  e0Head: Int32Array;
  e1Head: Int32Array;
  eTo: Int32Array;
  eNext: Int32Array;
  eLen: number;
  end0Border: Uint8Array;
  end1Border: Uint8Array;
}

function pruneGraphAddAdj(g: PruneBfsGraph, u: number, v: number): void {
  let len = g.adjLen;
  if (len + 2 > g.adjTo.length) {
    const nextCap = g.adjTo.length * 2;
    const nt = new Int32Array(nextCap);
    const nn = new Int32Array(nextCap);
    nt.set(g.adjTo);
    nn.set(g.adjNext);
    g.adjTo = nt;
    g.adjNext = nn;
  }
  g.adjTo[len] = v;
  g.adjNext[len] = g.adjHead[u];
  g.adjHead[u] = len;
  len += 1;
  g.adjTo[len] = u;
  g.adjNext[len] = g.adjHead[v];
  g.adjHead[v] = len;
  g.adjLen = len + 1;
}

function pruneGraphAddEnd(g: PruneBfsGraph, isEnd0: boolean, u: number, v: number): void {
  const len = g.eLen;
  if (len >= g.eTo.length) {
    const nextCap = g.eTo.length * 2;
    const nt = new Int32Array(nextCap);
    const nn = new Int32Array(nextCap);
    nt.set(g.eTo);
    nn.set(g.eNext);
    g.eTo = nt;
    g.eNext = nn;
  }
  const head = isEnd0 ? g.e0Head : g.e1Head;
  g.eTo[len] = v;
  g.eNext[len] = head[u];
  head[u] = len;
  g.eLen = len + 1;
}

function pruneScanEnd(
  s: PruneRoadState,
  i: number,
  ep: Vec2,
  isEnd0: boolean,
  g: PruneBfsGraph,
): void {
  const isFineSelf = s.isFineArr[i] === 1;
  const hwSelf = s.halfWArr[i];
  if (pruneNearBorder(ep)) {
    if (isEnd0) g.end0Border[i] = 1;
    else g.end1Border[i] = 1;
  }
  const qPad = isFineSelf ? hwSelf + 1.5 : hwSelf + 3.5;
  const ep0 = ep[0];
  const ep1 = ep[1];
  const stFineHalf = hwSelf > 0.35 ? hwSelf : 0.35;
  const grid = s.stGrid;
  const gInvB = grid.invCell;
  const gColsB = grid.cols;
  const gMaxCB = gColsB - 1;
  const gMaxRB = grid.rows - 1;
  const gCellsB = grid.cells;
  const fx0 = (ep0 - qPad) * gInvB;
  const fx1 = (ep0 + qPad) * gInvB;
  const fy0 = (ep1 - qPad) * gInvB;
  const fy1 = (ep1 + qPad) * gInvB;
  const c0 = fx0 <= 0 ? 0 : fx0 >= gMaxCB ? gMaxCB : fx0 | 0;
  const c1 = fx1 <= 0 ? 0 : fx1 >= gMaxCB ? gMaxCB : fx1 | 0;
  const r0 = fy0 <= 0 ? 0 : fy0 >= gMaxRB ? gMaxRB : fy0 | 0;
  const r1 = fy1 <= 0 ? 0 : fy1 >= gMaxRB ? gMaxRB : fy1 | 0;
  const multiCell = c0 !== c1 || r0 !== r1;
  let cur = 0;
  if (multiCell) {
    s.stStamp += 1;
    cur = s.stStamp;
  }
  const isPassageSelf = s.isPassageArr[i] === 1;
  const dead = s.dead;
  const stVisit = s.stVisit;
  const isFineArr = s.isFineArr;
  const isMultiSegArr = s.isMultiSegArr;
  const segAx = s.segAx;
  const segAy = s.segAy;
  const segBx = s.segBx;
  const segBy = s.segBy;
  const halfWArr = s.halfWArr;
  const boxMinX = s.boxMinX;
  const boxMinY = s.boxMinY;
  const boxMaxX = s.boxMaxX;
  const boxMaxY = s.boxMaxY;
  const ptsArr = s.ptsArr;
  for (let gr = r0; gr <= r1; gr += 1) {
    const rowOff = gr * gColsB;
    for (let gc = c0; gc <= c1; gc += 1) {
      const bucket = gCellsB[rowOff + gc];
      if (!bucket) continue;
      for (let bi2 = 0; bi2 < bucket.length; bi2 += 1) {
        const j = bucket[bi2];
        if (j === i || dead[j]) continue;
        if (multiCell) {
          if (stVisit[j] === cur) continue;
          stVisit[j] = cur;
        }
        if (!isFineSelf && isFineArr[j] === 0) continue;
        const tol = halfWArr[j] + stFineHalf + 0.50;
        if (ep0 < boxMinX[j] - tol || ep0 > boxMaxX[j] + tol || ep1 < boxMinY[j] - tol || ep1 > boxMaxY[j] + tol) {
          continue;
        }
        let within: boolean;
        if (isMultiSegArr[j] === 0) {
          const ax = segAx[j];
          const ay = segAy[j];
          const dx = segBx[j] - ax;
          const dy = segBy[j] - ay;
          const l2 = dx * dx + dy * dy;
          let u = l2 > 1e-12 ? ((ep0 - ax) * dx + (ep1 - ay) * dy) / l2 : 0;
          if (u < 0) u = 0;
          else if (u > 1) u = 1;
          const qx = ep0 - (ax + dx * u);
          const qy = ep1 - (ay + dy * u);
          within = qx * qx + qy * qy <= tol * tol;
        } else {
          within = polylineWithinDist(ep0, ep1, ptsArr[j], tol);
        }
        if (within) {
          if (isPassageSelf) pruneGraphAddEnd(g, isEnd0, i, j);
          pruneGraphAddAdj(g, i, j);
        }
      }
    }
  }
}

function pruneEndHeadAlive(dead: Uint8Array, head: Int32Array, eTo: Int32Array, eNext: Int32Array, i: number): boolean {
  let e = head[i];
  while (e !== -1) {
    if (!dead[eTo[e]]) return true;
    e = eNext[e];
  }
  return false;
}

function pruneRunBfs(s: PruneRoadState): void {
  const nTotal = s.nTotal;
  const dead = s.dead;
  const boxes = s.boxes;
  const ptsArr = s.ptsArr;
  const isProtArr = s.isProtArr;
  const isFineArr = s.isFineArr;
  const isPassageArr = s.isPassageArr;
  const isElevatedArr = s.isElevatedArr;
  const isBackboneArr = s.isBackboneArr;
  const adjHead = new Int32Array(nTotal).fill(-1);
  const e0Head = new Int32Array(nTotal).fill(-1);
  const e1Head = new Int32Array(nTotal).fill(-1);
  const initAdjCap = Math.max(256, nTotal * 8);
  const initECap = Math.max(128, nTotal * 2);
  const g: PruneBfsGraph = {
    adjHead,
    adjTo: new Int32Array(initAdjCap),
    adjNext: new Int32Array(initAdjCap),
    adjLen: 0,
    e0Head,
    e1Head,
    eTo: new Int32Array(initECap),
    eNext: new Int32Array(initECap),
    eLen: 0,
    end0Border: new Uint8Array(nTotal),
    end1Border: new Uint8Array(nTotal),
  };

  const bfsEvalIdx: number[] = [];
  const bfsInScope = new Uint8Array(nTotal);
  if (s.hasSeedDirty) {
    const bMinX = s.allChgMinX - 140;
    const bMinY = s.allChgMinY - 140;
    const bMaxX = s.allChgMaxX + 140;
    const bMaxY = s.allChgMaxY + 140;
    for (let i = 0; i < nTotal; i += 1) {
      if (dead[i]) continue;
      const b = boxes[i];
      if (b.minX >= bMinX && b.maxX <= bMaxX && b.minY >= bMinY && b.maxY <= bMaxY) {
        bfsEvalIdx.push(i);
        bfsInScope[i] = 1;
      }
    }
  } else {
    for (let i = 0; i < nTotal; i += 1) {
      if (!dead[i]) {
        bfsEvalIdx.push(i);
        bfsInScope[i] = 1;
      }
    }
  }
  for (let ei = 0; ei < bfsEvalIdx.length; ei += 1) {
    const i = bfsEvalIdx[ei];
    if (dead[i] || isProtArr[i] === 1 || isElevatedArr[i] === 1) continue;
    const pts = ptsArr[i];
    if (!pts || pts.length < 2) continue;
    pruneScanEnd(s, i, pts[0], true, g);
    pruneScanEnd(s, i, pts[pts.length - 1], false, g);
  }

  const reached = new Uint8Array(nTotal);
  const q = new Int32Array(nTotal);
  const hasSeedDirty = s.hasSeedDirty;
  const end0Border = g.end0Border;
  const end1Border = g.end1Border;
  const adjTo = g.adjTo;
  const adjNext = g.adjNext;
  const eTo = g.eTo;
  const eNext = g.eNext;
  for (let bfsPass = 0; bfsPass < 4; bfsPass += 1) {
    let dropped = 0;
    for (let ei = 0; ei < bfsEvalIdx.length; ei += 1) {
      const i = bfsEvalIdx[ei];
      if (dead[i] || isProtArr[i] === 1 || isPassageArr[i] === 0 || isElevatedArr[i] === 1) continue;
      const c0 = end0Border[i] === 1 || pruneEndHeadAlive(dead, e0Head, eTo, eNext, i);
      const c1 = end1Border[i] === 1 || pruneEndHeadAlive(dead, e1Head, eTo, eNext, i);
      if (!c0 || !c1) {
        dead[i] = 1;
        dropped += 1;
      }
    }
    reached.fill(0);
    let qTail = 0;
    for (let i = 0; i < nTotal; i += 1) {
      if (dead[i] || isElevatedArr[i] === 1) continue;
      const pts = ptsArr[i];
      if (!pts || pts.length < 2) continue;
      if (isBackboneArr[i] === 1 || (hasSeedDirty && !bfsInScope[i])) {
        reached[i] = 1;
        if (!hasSeedDirty || adjHead[i] !== -1) {
          q[qTail] = i;
          qTail += 1;
        }
      }
    }
    for (let head = 0; head < qTail; head += 1) {
      const u = q[head];
      let e = adjHead[u];
      while (e !== -1) {
        const v = adjTo[e];
        if (!reached[v] && !dead[v]) {
          reached[v] = 1;
          q[qTail] = v;
          qTail += 1;
        }
        e = adjNext[e];
      }
    }
    for (let ei = 0; ei < bfsEvalIdx.length; ei += 1) {
      const i = bfsEvalIdx[ei];
      if (dead[i] || isProtArr[i] === 1 || isElevatedArr[i] === 1) continue;
      if (isFineArr[i] === 1 && !reached[i]) {
        dead[i] = 1;
        dropped += 1;
      }
    }
    if (dropped === 0) break;
  }
}

function pruneOrphanRoadFragments(
  layout: StreetLayoutScene,
  seedDirtyBoxes?: readonly BBox4[],
): void {
  const walls = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  const gates: Vec2[] = [];
  const wallRingsOpen: Vec2[][] = [];
  for (let wi = 0; wi < walls.length; wi += 1) {
    const w = walls[wi];
    for (let gi = 0; gi < w.gates.length; gi += 1) gates.push(w.gates[gi].position);
    const wTowers = w.watergateTowers;
    if (wTowers) {
      for (let ti = 0; ti < wTowers.length; ti += 1) gates.push(wTowers[ti]);
    }
    const openR = stripClosingDuplicate(w.outerRing);
    if (openR.length >= 3) wallRingsOpen.push(openR);
  }

  const hasSeedDirty = Boolean(seedDirtyBoxes && seedDirtyBoxes.length > 0);
  const workStreets = layout.streets.slice();
  const nTotal = workStreets.length;
  const boxes: BBox4[] = [];
  const boxMinX = new Float64Array(nTotal);
  const boxMinY = new Float64Array(nTotal);
  const boxMaxX = new Float64Array(nTotal);
  const boxMaxY = new Float64Array(nTotal);
  const ptsArr: Vec2[][] = [];
  let maxGX: number = DEFAULT_COORDINATE_WIDTH;
  let maxGY: number = DEFAULT_COORDINATE_HEIGHT;
  let sdMinX = Infinity;
  let sdMinY = Infinity;
  let sdMaxX = -Infinity;
  let sdMaxY = -Infinity;
  if (hasSeedDirty) {
    for (let si = 0; si < seedDirtyBoxes!.length; si += 1) {
      const sb = seedDirtyBoxes![si];
      if (sb.minX < sdMinX) sdMinX = sb.minX;
      if (sb.minY < sdMinY) sdMinY = sb.minY;
      if (sb.maxX > sdMaxX) sdMaxX = sb.maxX;
      if (sb.maxY > sdMaxY) sdMaxY = sb.maxY;
    }
  }
  const winPad = 280;
  const wMinX = sdMinX - winPad;
  const wMaxX = sdMaxX + winPad;
  const wMinY = sdMinY - winPad;
  const wMaxY = sdMaxY + winPad;
  const inWin = hasSeedDirty ? new Uint8Array(nTotal) : null;
  const winIdx: number[] = [];
  const extraHalos: BBox4[] = [];
  for (let i = 0; i < nTotal; i += 1) {
    const pts = workStreets[i].points;
    ptsArr.push(pts);
    if (pts.length === 0) {
      boxMinX[i] = Infinity;
      boxMinY[i] = Infinity;
      boxMaxX[i] = -Infinity;
      boxMaxY[i] = -Infinity;
      boxes.push({ minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity });
      continue;
    }
    let bMinX = pts[0][0];
    let bMaxX = bMinX;
    let bMinY = pts[0][1];
    let bMaxY = bMinY;
    for (let k = 1; k < pts.length; k += 1) {
      const px = pts[k][0];
      const py = pts[k][1];
      if (px < bMinX) bMinX = px;
      else if (px > bMaxX) bMaxX = px;
      if (py < bMinY) bMinY = py;
      else if (py > bMaxY) bMaxY = py;
    }
    if (bMaxX > maxGX) maxGX = bMaxX;
    if (bMaxY > maxGY) maxGY = bMaxY;
    boxMinX[i] = bMinX;
    boxMinY[i] = bMinY;
    boxMaxX[i] = bMaxX;
    boxMaxY[i] = bMaxY;
    boxes.push({ minX: bMinX, minY: bMinY, maxX: bMaxX, maxY: bMaxY });
    if (inWin) {
      if (bMaxX >= wMinX && bMinX <= wMaxX && bMaxY >= wMinY && bMinY <= wMaxY) {
        inWin[i] = 1;
        winIdx.push(i);
        if (bMaxX >= sdMinX - 12 && bMinX <= sdMaxX + 12 && bMaxY >= sdMinY - 12 && bMinY <= sdMaxY + 12) {
          const ep0 = pts[0];
          const ep1 = pts[pts.length - 1];
          if (ep0[0] < wMinX + 40 || ep0[0] > wMaxX - 40 || ep0[1] < wMinY + 40 || ep0[1] > wMaxY - 40) {
            extraHalos.push({ minX: ep0[0] - 44, minY: ep0[1] - 44, maxX: ep0[0] + 44, maxY: ep0[1] + 44 });
          }
          if (ep1[0] < wMinX + 40 || ep1[0] > wMaxX - 40 || ep1[1] < wMinY + 40 || ep1[1] > wMaxY - 40) {
            extraHalos.push({ minX: ep1[0] - 44, minY: ep1[1] - 44, maxX: ep1[0] + 44, maxY: ep1[1] + 44 });
          }
        }
      }
    }
  }
  if (inWin && extraHalos.length > 0) {
    for (let i = 0; i < nTotal; i += 1) {
      if (inWin[i]) continue;
      const b = boxes[i];
      for (let hi = 0; hi < extraHalos.length; hi += 1) {
        const h = extraHalos[hi];
        if (b.maxX >= h.minX && b.minX <= h.maxX && b.maxY >= h.minY && b.minY <= h.maxY) {
          inWin[i] = 1;
          winIdx.push(i);
          break;
        }
      }
    }
  }
  const dirtyCellInv = 1 / 16;
  const dirtyCols = Math.max(1, Math.ceil((maxGX + 64) * dirtyCellInv) + 2);
  const dirtyRows = Math.max(1, Math.ceil((maxGY + 64) * dirtyCellInv) + 2);
  const idxList = new Int32Array(nTotal);
  let idxLen = 0;
  if (inWin) {
    idxLen = winIdx.length;
    for (let wi = 0; wi < idxLen; wi += 1) idxList[wi] = winIdx[wi];
  } else {
    idxLen = nTotal;
    for (let i = 0; i < nTotal; i += 1) idxList[i] = i;
  }
  const state: PruneRoadState = {
    layout,
    walls,
    gates,
    wallRingsOpen,
    snapCtxInit: false,
    wallLines: [],
    waterCaches: [],
    lmPolys: [],
    balconyDisks: [],
    hasSeedDirty,
    workStreets,
    nTotal,
    boxes,
    boxMinX,
    boxMinY,
    boxMaxX,
    boxMaxY,
    wMinX,
    wMaxX,
    wMinY,
    wMaxY,
    inWin,
    allInserted: !hasSeedDirty,
    winIdx,
    extraHalos,
    stGrid: new FlatSpatialGrid<number>(Math.ceil(maxGX + 64), Math.ceil(maxGY + 64), 14),
    dead: new Uint8Array(nTotal),
    clean: new Uint8Array(nTotal),
    isFineArr: new Uint8Array(nTotal),
    isPassageArr: new Uint8Array(nTotal),
    isElevatedArr: new Uint8Array(nTotal),
    isBackboneArr: new Uint8Array(nTotal),
    isMultiSegArr: new Uint8Array(nTotal),
    segAx: new Float64Array(nTotal),
    segAy: new Float64Array(nTotal),
    segBx: new Float64Array(nTotal),
    segBy: new Float64Array(nTotal),
    ptsArr,
    halfWArr: new Float64Array(nTotal),
    maxHalfW: 0,
    isQuayArr: new Uint8Array(nTotal),
    isProtArr: new Uint8Array(nTotal),
    isSubArr: new Uint8Array(nTotal),
    idxList,
    idxLen,
    arterialIdx: [],
    stVisit: new Int32Array(Math.max(1, nTotal)),
    stStamp: 0,
    dirtyCellInv,
    dirtyCols,
    dirtyMaxC: dirtyCols - 1,
    dirtyMaxR: dirtyRows - 1,
    dirtyGrid: new Uint8Array(dirtyCols * dirtyRows),
    anyChangedOverall: false,
    allChgMinX: Infinity,
    allChgMinY: Infinity,
    allChgMaxX: -Infinity,
    allChgMaxY: -Infinity,
  };
  if (inWin) {
    for (let wi = 0; wi < winIdx.length; wi += 1) pruneInitStreetMeta(state, winIdx[wi]);
  } else {
    for (let i = 0; i < nTotal; i += 1) pruneInitStreetMeta(state, i);
  }
  if (hasSeedDirty) {
    for (let si = 0; si < seedDirtyBoxes!.length; si += 1) {
      pruneStampDirtyGrid(state, seedDirtyBoxes![si], 1);
    }
  }
  for (let pass = 0; pass < 16; pass += 1) {
    const changed = pruneFixpointPass(state, pass);
    if (changed) state.anyChangedOverall = true;
    else break;
  }
  if (hasSeedDirty && !state.anyChangedOverall) return;

  pruneRunBfs(state);

  const finalStreets: StreetSegment[] = [];
  for (let i = 0; i < nTotal; i += 1) {
    if (!state.dead[i]) finalStreets.push(workStreets[i]);
  }
  layout.streets = finalStreets;
}

/**
 * Phase 17 Micro-Fix A: Seats every ground arterial endpoint terminating inside the palace ring
 * strictly flush onto a non-passage connecting street (`gap <= 0.12u`, 0 crossing overshoot) or
 * flush on a plaza boundary edge (`<= 0.65u`, never poking deep inside a plaza).
 */
interface PalaceClearCtx {
  layout: StreetLayoutScene;
  walls: readonly StreetWallRing[];
  init: boolean;
  wallLines: Array<{ line: Vec2[]; half: number; box: BBox4 }>;
  waterCaches: PolyCache[];
  lmPolys: Array<{ poly: Vec2[]; box: BBox4 }>;
  balconyDisks: Array<{ center: Vec2; radius: number }>;
}

function palaceSegClear(ctx: PalaceClearCtx, a: Vec2, b: Vec2, halfW: number): boolean {
  if (!ctx.init) {
    ctx.init = true;
    for (let wi = 0; wi < ctx.walls.length; wi += 1) {
      const w = ctx.walls[wi];
      const segs = w.segments && w.segments.length > 0 ? w.segments : [closeRing(stripClosingDuplicate(w.outerRing))];
      for (let si = 0; si < segs.length; si += 1) {
        ctx.wallLines.push({ line: segs[si], half: w.thickness * 0.5, box: bboxOfPts(segs[si]) });
      }
    }
    ctx.waterCaches = ctx.layout.waterFeatures.map((wf) => buildPolyCache(wf.polygon)).filter((c) => c.open.length >= 3);
    ctx.lmPolys = (ctx.layout.landmarks ?? [])
      .flatMap((lm) => [lm.footprint, ...(lm.wings ?? [])])
      .map((p) => stripClosingDuplicate(p))
      .filter((p) => p.length >= 3)
      .map((poly) => ({ poly, box: bboxOfPts(poly) }));
    const mpu = ctx.layout.metersPerUnit ?? 5;
    for (let si = 0; si < ctx.layout.streets.length; si += 1) {
      const st = ctx.layout.streets[si];
      const isElev = Boolean(st.elevated) || st.style === 'monumental_bridge' || st.style === 'viaduct';
      if (isElev && st.points.length >= 2) {
        ctx.balconyDisks.push(...computeMonumentalOverlookDisks(st.points, st.width, mpu));
      }
    }
  }
  const steps = Math.max(3, Math.ceil(dist(a, b) / 1.8));
  const waterCaches = ctx.waterCaches;
  const wallLines = ctx.wallLines;
  const lmPolys = ctx.lmPolys;
  const balconyDisks = ctx.balconyDisks;
  for (let s = 1; s <= steps; s += 1) {
    const t = s / steps;
    const px = a[0] + (b[0] - a[0]) * t;
    const py = a[1] + (b[1] - a[1]) * t;
    const waterPad = s >= steps - 1 ? 0.45 : halfW + 0.25;
    if (pointInAnyWater(px, py, waterCaches, waterPad)) return false;
    for (let wi = 0; wi < wallLines.length; wi += 1) {
      const wl = wallLines[wi];
      const need = wl.half + halfW + 3.2;
      if (px < wl.box.minX - need || px > wl.box.maxX + need || py < wl.box.minY - need || py > wl.box.maxY + need) continue;
      if (minDistToPolylineXY(px, py, wl.line) < need) return false;
    }
    for (let li = 0; li < lmPolys.length; li += 1) {
      const lp = lmPolys[li];
      const need = halfW + 3.15;
      if (px < lp.box.minX - need || px > lp.box.maxX + need || py < lp.box.minY - need || py > lp.box.maxY + need) continue;
      if (pointToPolyDistance(px, py, lp.poly) < need) return false;
    }
    for (let di = 0; di < balconyDisks.length; di += 1) {
      const dk = balconyDisks[di];
      const need = dk.radius + halfW + 1.4;
      const dx = px - dk.center[0];
      const dy = py - dk.center[1];
      if (dx * dx + dy * dy < need * need) return false;
    }
  }
  return true;
}

function checkArterialEndSeating(
  st: StreetSegment,
  ep: Vec2,
  prev: Vec2,
  nonPassageTargets: ReadonlyArray<{ st: StreetSegment; box: BBox4 }>,
  npGrid: FlatSpatialGrid<number>,
  npVisit: Int32Array,
  stampRef: { v: number },
  plazas: ReadonlyArray<{ open: Vec2[]; box: BBox4 }>,
): { seated: boolean; vPartnerId: string | null } {
  for (let pi = 0; pi < plazas.length; pi += 1) {
    const pr = plazas[pi];
    if (ep[0] < pr.box.minX - 0.8 || ep[0] > pr.box.maxX + 0.8 || ep[1] < pr.box.minY - 0.8 || ep[1] > pr.box.maxY + 0.8) continue;
    if (minDistToOpenRing(ep[0], ep[1], pr.open) <= 0.65) return { seated: true, vPartnerId: null };
  }
  const segMinX = ep[0] < prev[0] ? ep[0] : prev[0];
  const segMaxX = ep[0] > prev[0] ? ep[0] : prev[0];
  const segMinY = ep[1] < prev[1] ? ep[1] : prev[1];
  const segMaxY = ep[1] > prev[1] ? ep[1] : prev[1];
  const ux0 = ep[0] - prev[0];
  const uy0 = ep[1] - prev[1];
  const ul0 = Math.hypot(ux0, uy0) || 1;
  const ux = ux0 / ul0;
  const uy = uy0 / ul0;
  let vPartnerId: string | null = null;
  stampRef.v += 1;
  const curStp = stampRef.v;
  const gInv = npGrid.invCell;
  const gCols = npGrid.cols;
  const gMaxC = gCols - 1;
  const gMaxR = npGrid.rows - 1;
  const gCells = npGrid.cells;
  const qPad = 5.0;
  const fx0 = (ep[0] - qPad) * gInv;
  const fx1 = (ep[0] + qPad) * gInv;
  const fy0 = (ep[1] - qPad) * gInv;
  const fy1 = (ep[1] + qPad) * gInv;
  const c0 = fx0 <= 0 ? 0 : fx0 >= gMaxC ? gMaxC : fx0 | 0;
  const c1 = fx1 <= 0 ? 0 : fx1 >= gMaxC ? gMaxC : fx1 | 0;
  const r0 = fy0 <= 0 ? 0 : fy0 >= gMaxR ? gMaxR : fy0 | 0;
  const r1 = fy1 <= 0 ? 0 : fy1 >= gMaxR ? gMaxR : fy1 | 0;
  for (let gr = r0; gr <= r1; gr += 1) {
    const rowOff = gr * gCols;
    for (let gc = c0; gc <= c1; gc += 1) {
      const bucket = gCells[rowOff + gc];
      if (!bucket) continue;
      for (let bi = 0; bi < bucket.length; bi += 1) {
        const ti = bucket[bi];
        if (npVisit[ti] === curStp) continue;
        npVisit[ti] = curStp;
        const { st: o, box: ob } = nonPassageTargets[ti];
        if (o.id === st.id) continue;
        const oHalf = o.width * 0.5;
        const pad = oHalf + 0.5;
        if (segMaxX + pad < ob.minX || segMinX - pad > ob.maxX || segMaxY + pad < ob.minY || segMinY - pad > ob.maxY) continue;
        let minGap = Infinity;
        let overshoots = false;
        for (let k = 1; k < o.points.length; k += 1) {
          const oa = o.points[k - 1];
          const obPt = o.points[k];
          const d = Math.sqrt(pointToSegDistSq(ep[0], ep[1], oa[0], oa[1], obPt[0], obPt[1]));
          if (d - oHalf < minGap) minGap = d - oHalf;
          const hit = properCrossPoint(prev, ep, oa, obPt);
          if (hit && dist(ep, hit) > oHalf + 0.10) {
            overshoots = true;
          }
        }
        if (minGap <= 0.15 && !overshoots) {
          const op0 = o.points[0];
          const op1 = o.points[o.points.length - 1];
          const d0 = dist(ep, op0);
          const d1 = dist(ep, op1);
          const endTol = Math.max(st.width, o.width) * 0.5 + 3.5;
          if (d0 <= endTol || d1 <= endTol) {
            const oEp = d0 <= d1 ? op0 : op1;
            const oPrev = d0 <= d1 ? o.points[1] : o.points[o.points.length - 2];
            const vx0 = oEp[0] - oPrev[0];
            const vy0 = oEp[1] - oPrev[1];
            const vl0 = Math.hypot(vx0, vy0) || 1;
            const dot = ux * (vx0 / vl0) + uy * (vy0 / vl0);
            if (dot > 0.45) {
              vPartnerId = o.id;
              continue;
            }
          }
          return { seated: true, vPartnerId: null };
        }
      }
    }
  }
  return { seated: false, vPartnerId };
}

function seatUnseatedArterialTermini(layout: StreetLayoutScene): BBox4[] {
  if (layout.morphology === 'imperial_grid') return [];
  const walls = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  if (walls.length === 0) return [];
  const outerRing = stripClosingDuplicate(walls[0].outerRing);
  if (outerRing.length < 3) return [];
  const outerCache = buildPolyCache(outerRing);
  const allGates: Vec2[] = [];
  for (let wi = 0; wi < walls.length; wi += 1) {
    for (let gi = 0; gi < walls[wi].gates.length; gi += 1) allGates.push(walls[wi].gates[gi].position);
  }
  const lmCenters: Vec2[] = [];
  for (const lm of layout.landmarks ?? []) {
    if (lm.position) lmCenters.push(lm.position);
  }
  const nearMajorLandmark = (p: Vec2): boolean => {
    for (let li = 0; li < lmCenters.length; li += 1) {
      const dx = lmCenters[li][0] - p[0];
      const dy = lmCenters[li][1] - p[1];
      if (dx * dx + dy * dy <= 70 * 70) return true;
    }
    return false;
  };
  const candArterials: StreetSegment[] = [];
  for (let si = 0; si < layout.streets.length; si += 1) {
    const st = layout.streets[si];
    if (
      st.elevated ||
      st.points.length < 2 ||
      st.id.startsWith('st-ext-') ||
      st.id.startsWith('st-rail-ext-') ||
      st.id.startsWith('st-bridge-')
    ) {
      continue;
    }
    const isArt = st.kind === 'arterial';
    const isWideLmStreet = st.kind === 'street' && st.width >= 4.05;
    if (!isArt && !isWideLmStreet) continue;
    const p0 = st.points[0];
    const p1 = st.points[st.points.length - 1];
    if (!pointInPolyCache(p0[0], p0[1], outerCache) && !pointInPolyCache(p1[0], p1[1], outerCache)) continue;
    if (isArt || nearMajorLandmark(p0) || nearMajorLandmark(p1)) {
      candArterials.push(st);
    }
  }
  if (candArterials.length === 0) return [];

  const plazas: Array<{ open: Vec2[]; box: BBox4 }> = [];
  for (let bi = 0; bi < layout.blocks.length; bi += 1) {
    const b = layout.blocks[bi];
    if (b.kind !== 'plaza') continue;
    const open = stripClosingDuplicate(b.polygon);
    if (open.length >= 3) plazas.push({ open, box: bboxOfPts(open) });
  }
  const nonPassageTargets: Array<{ st: StreetSegment; box: BBox4 }> = [];
  const targetIdxById = new Map<string, number>();
  const npGrid = new FlatSpatialGrid<number>(1664, 1064, 48);
  for (let si = 0; si < layout.streets.length; si += 1) {
    const s = layout.streets[si];
    if (s.elevated || s.kind === 'passage' || s.points.length < 2) continue;
    const box = bboxOfPts(s.points);
    const idx = nonPassageTargets.length;
    nonPassageTargets.push({ st: s, box });
    targetIdxById.set(s.id, idx);
    npGrid.insert(box.minX, box.minY, box.maxX, box.maxY, idx);
  }
  const npVisit = new Int32Array(Math.max(1, nonPassageTargets.length));
  const npStamp = { v: 0 };

  const clearCtx: PalaceClearCtx = {
    layout,
    walls,
    init: false,
    wallLines: [],
    waterCaches: [],
    lmPolys: [],
    balconyDisks: [],
  };
  const modBoxes: BBox4[] = [];
  const recordMod = (st: StreetSegment, a: Vec2, b: Vec2): void => {
    const tidx = targetIdxById.get(st.id);
    if (tidx !== undefined) {
      const nb = bboxOfPts(st.points);
      nonPassageTargets[tidx].box = nb;
      npGrid.insert(nb.minX, nb.minY, nb.maxX, nb.maxY, tidx);
    }
    modBoxes.push({
      minX: Math.min(a[0], b[0]) - 14,
      minY: Math.min(a[1], b[1]) - 14,
      maxX: Math.max(a[0], b[0]) + 14,
      maxY: Math.max(a[1], b[1]) + 14,
    });
  };
  const collapseShortEnds = (pts: Vec2[]): void => {
    while (pts.length > 2 && dist(pts[0], pts[1]) < 0.25) pts.splice(1, 1);
    while (pts.length > 2 && dist(pts[pts.length - 1], pts[pts.length - 2]) < 0.25) pts.splice(pts.length - 2, 1);
  };

  for (let ai = 0; ai < candArterials.length; ai += 1) {
    const st = candArterials[ai];
    for (let endIdx = 0; endIdx < 2; endIdx += 1) {
      const atStart = endIdx === 0;
      if (st.points.length < 2) break;
      const ep = atStart ? st.points[0] : st.points[st.points.length - 1];
      const prev = atStart ? st.points[1] : st.points[st.points.length - 2];
      if (pruneNearBorder(ep) || !pointInPolyCache(ep[0], ep[1], outerCache)) continue;
      if (st.kind !== 'arterial' && !nearMajorLandmark(ep)) continue;
      let nearGate = false;
      for (let gi = 0; gi < allGates.length; gi += 1) {
        if (dist(allGates[gi], ep) <= 12) {
          nearGate = true;
          break;
        }
      }
      if (nearGate) continue;
      const seatCheck = checkArterialEndSeating(st, ep, prev, nonPassageTargets, npGrid, npVisit, npStamp, plazas);
      if (seatCheck.seated) continue;
      const vPartnerId = seatCheck.vPartnerId;

      let fixed = false;
      const segCount = st.points.length - 1;
      if (!vPartnerId) {
        let walked = 0;
        for (let step = 0; step < segCount && walked < 48; step += 1) {
          const segIdx = atStart ? step : segCount - 1 - step;
          const a = st.points[segIdx];
          const b = st.points[segIdx + 1];
          walked += dist(a, b);
          if (!pointInPolyCache(a[0], a[1], outerCache) && !pointInPolyCache(b[0], b[1], outerCache)) break;
          let bestHit: Vec2 | null = null;
          let bestDistToEp = Infinity;
          const aMinX = a[0] < b[0] ? a[0] : b[0];
          const aMaxX = a[0] > b[0] ? a[0] : b[0];
          const aMinY = a[1] < b[1] ? a[1] : b[1];
          const aMaxY = a[1] > b[1] ? a[1] : b[1];
          for (let ti = 0; ti < nonPassageTargets.length; ti += 1) {
            const { st: o, box: ob } = nonPassageTargets[ti];
            if (o.id === st.id) continue;
            if (aMaxX < ob.minX || aMinX > ob.maxX || aMaxY < ob.minY || aMinY > ob.maxY) continue;
            for (let k = 1; k < o.points.length; k += 1) {
              const hit = properCrossPoint(a, b, o.points[k - 1], o.points[k]);
              if (!hit) continue;
              const dEp = dist(hit, ep);
              if (dEp < bestDistToEp) {
                bestDistToEp = dEp;
                bestHit = roundPt(hit);
              }
            }
          }
          if (bestHit) {
            st.points = atStart ? [bestHit, ...st.points.slice(segIdx + 1)] : [...st.points.slice(0, segIdx + 1), bestHit];
            collapseShortEnds(st.points);
            recordMod(st, ep, bestHit);
            fixed = true;
            break;
          }
        }
      }
      if (fixed) continue;

      const ux0 = ep[0] - prev[0];
      const uy0 = ep[1] - prev[1];
      const ul0 = Math.hypot(ux0, uy0) || 1;
      const ux = ux0 / ul0;
      const uy = uy0 / ul0;
      const halfW = st.width * 0.5;
      const prev2 = st.points.length >= 3 ? (atStart ? st.points[2] : st.points[st.points.length - 3]) : null;
      const canReplaceEnd = (q: Vec2): boolean => {
        if (dist(prev, q) < 2.0) return false;
        if (prev2) {
          const p1x = prev[0] - prev2[0];
          const p1y = prev[1] - prev2[1];
          const p2x = q[0] - prev[0];
          const p2y = q[1] - prev[1];
          const l1 = Math.hypot(p1x, p1y);
          const l2p = Math.hypot(p2x, p2y);
          if (l1 > 1e-6 && l2p > 1e-6 && (p1x * p2x + p1y * p2y) / (l1 * l2p) < -0.1) return false;
        }
        return palaceSegClear(clearCtx, prev, q, halfW);
      };
      const candTargets: Array<{ pt: Vec2; d: number; score: number; isPlaza: boolean }> = [];
      let bestRoadSnap: Vec2 | null = null;
      let bestRoadD = Infinity;
      let bestRoadScore = 88;
      let bestRoadCos = 1;
      let bestRoadReplaceOnly = false;
      let bestPlazaSnap: Vec2 | null = null;
      let bestPlazaD = Infinity;
      let bestPlazaScore = 88;
      let bestPlazaCos = 1;
      const considerCandidate = (qRaw: Vec2, targetKind: 'major' | 'alley' | 'plaza'): void => {
        const d = dist(ep, qRaw);
        if (d < 0.15 || d >= 72) return;
        const fwdCos = ((qRaw[0] - ep[0]) * ux + (qRaw[1] - ep[1]) * uy) / d;
        const isPlaza = targetKind === 'plaza';
        // Strictly forbid sharp > 95 deg backward snaps (and > 70 deg plaza-corner hooks!)
        if (isPlaza && fwdCos < 0.34) return;
        const q = roundPt(qRaw);
        let replaceOnly = false;
        if (fwdCos < -0.1) {
          if (d > 3.2 || !canReplaceEnd(q)) return;
          replaceOnly = true;
        }
        const score =
          d +
          (fwdCos < 0.34 ? 22 : fwdCos < 0.7 ? 6 : 0) +
          (isPlaza ? 36 : targetKind === 'alley' ? 18 : 0);
        if (!replaceOnly && d >= 2.5 && pointInPolyCache(q[0], q[1], outerCache)) {
          candTargets.push({ pt: q, d, score, isPlaza });
        }
        if (d < 68) {
          if (!isPlaza) {
            if (score < bestRoadScore && (replaceOnly || palaceSegClear(clearCtx, ep, q, halfW))) {
              bestRoadScore = score;
              bestRoadD = d;
              bestRoadSnap = q;
              bestRoadCos = fwdCos;
              bestRoadReplaceOnly = replaceOnly;
            }
          } else if (!bestRoadSnap && score < bestPlazaScore && palaceSegClear(clearCtx, ep, q, halfW)) {
            bestPlazaScore = score;
            bestPlazaD = d;
            bestPlazaSnap = q;
            bestPlazaCos = fwdCos;
          }
        }
      };

      npStamp.v += 1;
      const candStp = npStamp.v;
      const cgInv = npGrid.invCell;
      const cgCols = npGrid.cols;
      const cgMaxC = cgCols - 1;
      const cgMaxR = npGrid.rows - 1;
      const cgCells = npGrid.cells;
      const cfx0 = (ep[0] - 72) * cgInv;
      const cfx1 = (ep[0] + 72) * cgInv;
      const cfy0 = (ep[1] - 72) * cgInv;
      const cfy1 = (ep[1] + 72) * cgInv;
      const cc0 = cfx0 <= 0 ? 0 : cfx0 >= cgMaxC ? cgMaxC : cfx0 | 0;
      const cc1 = cfx1 <= 0 ? 0 : cfx1 >= cgMaxC ? cgMaxC : cfx1 | 0;
      const cr0 = cfy0 <= 0 ? 0 : cfy0 >= cgMaxR ? cgMaxR : cfy0 | 0;
      const cr1 = cfy1 <= 0 ? 0 : cfy1 >= cgMaxR ? cgMaxR : cfy1 | 0;
      for (let gr = cr0; gr <= cr1; gr += 1) {
        const rowOff = gr * cgCols;
        for (let gc = cc0; gc <= cc1; gc += 1) {
          const bucket = cgCells[rowOff + gc];
          if (!bucket) continue;
          for (let bi = 0; bi < bucket.length; bi += 1) {
            const ti = bucket[bi];
            if (npVisit[ti] === candStp) continue;
            npVisit[ti] = candStp;
            const { st: o, box: ob } = nonPassageTargets[ti];
            if (o.id === st.id || o.id === vPartnerId) continue;
            if (ep[0] < ob.minX - 72 || ep[0] > ob.maxX + 72 || ep[1] < ob.minY - 72 || ep[1] > ob.maxY + 72) continue;
            const oKind: 'major' | 'alley' = o.kind === 'alley' ? 'alley' : 'major';
            for (let k = 1; k < o.points.length; k += 1) {
              considerCandidate(closestPointOnSeg(ep, o.points[k - 1], o.points[k]), oKind);
            }
          }
        }
      }
      if (!bestRoadSnap) {
        for (let pi = 0; pi < plazas.length; pi += 1) {
          const pr = plazas[pi];
          if (ep[0] < pr.box.minX - 72 || ep[0] > pr.box.maxX + 72 || ep[1] < pr.box.minY - 72 || ep[1] > pr.box.maxY + 72) continue;
          const pl = pr.open;
          for (let k = 0; k < pl.length; k += 1) {
            considerCandidate(closestPointOnSeg(ep, pl[k], pl[(k + 1) % pl.length]), 'plaza');
          }
        }
      }
      const bestSnap = bestRoadSnap ?? bestPlazaSnap;
      const bestSnapD = bestRoadSnap ? bestRoadD : bestPlazaD;
      const bestSnapCos = bestRoadSnap ? bestRoadCos : bestPlazaCos;
      const bestReplaceOnly = bestRoadSnap ? bestRoadReplaceOnly : false;
      if (bestSnap) {
        const wantReplace = bestReplaceOnly || bestSnapD <= 3.2 || (bestSnapCos >= 0.96 && bestSnapD <= 18);
        if (wantReplace && (bestReplaceOnly || canReplaceEnd(bestSnap))) {
          if (atStart) st.points[0] = bestSnap;
          else st.points[st.points.length - 1] = bestSnap;
          collapseShortEnds(st.points);
          recordMod(st, ep, bestSnap);
          continue;
        }
        if (!bestReplaceOnly && bestSnapCos >= -0.1) {
          if (atStart) st.points.unshift(bestSnap);
          else st.points.push(bestSnap);
          collapseShortEnds(st.points);
          recordMod(st, ep, bestSnap);
          continue;
        }
      }

      candTargets.sort((a, b) => a.score - b.score);
      let bestDoglegElb: Vec2 | null = null;
      let bestDoglegQ: Vec2 | null = null;
      let bestDoglegScore = Infinity;
      const maxCand = Math.min(12, candTargets.length);
      for (let ci = 0; ci < maxCand; ci += 1) {
        const cand = candTargets[ci];
        if (cand.score >= bestDoglegScore) break;
        const q = cand.pt;
        const fwd = (q[0] - ep[0]) * ux + (q[1] - ep[1]) * uy;
        const lat = (q[0] - ep[0]) * -uy + (q[1] - ep[1]) * ux;
        const fHalf = Math.max(8, fwd * 0.45);
        const fMid = Math.max(10, fwd * 0.5);
        const latSide = lat >= 0 ? Math.max(lat, 20) : Math.min(lat, -20);
        const elbows: Vec2[] = [
          roundPt([ep[0] + ux * fHalf - uy * (lat * 0.85), ep[1] + uy * fHalf + ux * (lat * 0.85)]),
          roundPt([ep[0] + ux * fMid - uy * latSide, ep[1] + uy * fMid + ux * latSide]),
          roundPt([ep[0] + ux * 16 - uy * 20, ep[1] + uy * 16 + ux * 20]),
          roundPt([ep[0] + ux * 16 + uy * 20, ep[1] + uy * 16 - ux * 20]),
          roundPt([q[0], ep[1]]),
          roundPt([ep[0], q[1]]),
          roundPt([(ep[0] + q[0]) * 0.5, ep[1] - 16]),
          roundPt([(ep[0] + q[0]) * 0.5, ep[1] + 16]),
          roundPt([ep[0] - 16, (ep[1] + q[1]) * 0.5]),
          roundPt([ep[0] + 16, (ep[1] + q[1]) * 0.5]),
        ];
        for (let ei = 0; ei < elbows.length; ei += 1) {
          const elb = elbows[ei];
          const ed = dist(ep, elb);
          if (ed < 2.5) continue;
          const qd = dist(elb, q);
          if (qd < 2.5) continue;
          const e2x = (elb[0] - ep[0]) / ed;
          const e2y = (elb[1] - ep[1]) / ed;
          // Strictly forbid > 95 deg at BOTH turns (ep -> elb AND elb -> q) AND forbid U-turn reversals vs heading u!
          const eCos = e2x * ux + e2y * uy;
          if (eCos < -0.1) continue;
          const q2x = (q[0] - elb[0]) / qd;
          const q2y = (q[1] - elb[1]) / qd;
          const qCos = q2x * e2x + q2y * e2y;
          if (qCos < -0.1) continue;
          const qHeadingCos = q2x * ux + q2y * uy;
          if (qHeadingCos < -0.1) continue;
          if (cand.isPlaza && (eCos < 0.34 || qCos < 0.34)) continue;
          const dScore =
            cand.score +
            (ed + qd - cand.d) * 0.8 +
            (eCos < 0.34 ? 18 : 0) +
            (qCos < 0.34 ? 18 : 0);
          if (dScore >= bestDoglegScore) continue;
          if (
            pointInPolyCache(elb[0], elb[1], outerCache) &&
            palaceSegClear(clearCtx, ep, elb, halfW) &&
            palaceSegClear(clearCtx, elb, q, halfW)
          ) {
            bestDoglegScore = dScore;
            bestDoglegElb = elb;
            bestDoglegQ = q;
          }
        }
      }
      if (bestDoglegElb && bestDoglegQ) {
        if (atStart) st.points.unshift(bestDoglegQ, bestDoglegElb);
        else st.points.push(bestDoglegElb, bestDoglegQ);
        collapseShortEnds(st.points);
        recordMod(st, ep, bestDoglegQ);
        continue;
      }

      // Final fallback: trim cleanly back to the nearest real non-passage junction or wall gate along `st`.
      let trimmedPt: Vec2 | null = null;
      let trimmedSegIdx = -1;
      for (let step = 0; step < segCount; step += 1) {
        const segIdx = atStart ? step : segCount - 1 - step;
        const a = st.points[segIdx];
        const b = st.points[segIdx + 1];
        const aMinX = Math.min(a[0], b[0]);
        const aMaxX = Math.max(a[0], b[0]);
        const aMinY = Math.min(a[1], b[1]);
        const aMaxY = Math.max(a[1], b[1]);
        let bestDToEp = Infinity;
        let candHit: Vec2 | null = null;
        for (let ti = 0; ti < nonPassageTargets.length; ti += 1) {
          const { st: o, box: ob } = nonPassageTargets[ti];
          if (o.id === st.id || o.id === vPartnerId) continue;
          const tol = Math.max(halfW, o.width * 0.5) + 1.5;
          if (aMaxX + tol < ob.minX || aMinX - tol > ob.maxX || aMaxY + tol < ob.minY || aMinY - tol > ob.maxY) continue;
          for (let k = 1; k < o.points.length; k += 1) {
            const oa = o.points[k - 1];
            const obPt = o.points[k];
            const dSq = segSegDistSqXY(a[0], a[1], b[0], b[1], oa[0], oa[1], obPt[0], obPt[1]);
            if (dSq > tol * tol) continue;
            const arcT = segSegClosestArcT(a[0], a[1], b[0], b[1], oa[0], oa[1], obPt[0], obPt[1]);
            const hit: Vec2 = roundPt([a[0] + (b[0] - a[0]) * arcT, a[1] + (b[1] - a[1]) * arcT]);
            const dEp = dist(hit, ep);
            if (dEp > 1.0 && dEp < bestDToEp) {
              bestDToEp = dEp;
              candHit = hit;
            }
          }
        }
        for (let gi = 0; gi < allGates.length; gi += 1) {
          const g = allGates[gi];
          if (Math.sqrt(pointToSegDistSq(g[0], g[1], a[0], a[1], b[0], b[1])) <= 10) {
            const hit = roundPt(closestPointOnSeg(g, a, b));
            const dEp = dist(hit, ep);
            if (dEp > 1.0 && dEp < bestDToEp) {
              bestDToEp = dEp;
              candHit = hit;
            }
          }
        }
        if (candHit) {
          trimmedPt = candHit;
          trimmedSegIdx = segIdx;
          break;
        }
      }
      if (trimmedPt && trimmedSegIdx >= 0) {
        const nextPts = atStart
          ? [trimmedPt, ...st.points.slice(trimmedSegIdx + 1)]
          : [...st.points.slice(0, trimmedSegIdx + 1), trimmedPt];
        collapseShortEnds(nextPts);
        if (nextPts.length >= 2 && polylineLength(nextPts) >= 12) {
          st.points = nextPts;
          recordMod(st, ep, trimmedPt);
        }
      }
    }
  }
  return modBoxes;
}

/**
 * Removes degenerate hairpin fold-backs (`cos < -0.5` / `> 120°` at endpoints, `cos < -0.85`
 * anywhere), zero-length duplicate vertices, redundant short collinear stubs, and extreme
 * adjacent-segment length jumps (`> 3.2×`) that would cause uniform Catmull-Rom smoothing
 * (`smoothRoutePolyline`) to overshoot past a butt-capped terminus and draw a semicircular
 * `U`-blister with `lineJoin = 'round'`.
 */
function sanitizeStreetHairpins(streets: StreetSegment[]): void {
  for (let si = 0; si < streets.length; si += 1) {
    const st = streets[si];
    if (st.elevated || st.points.length < 3) continue;
    const pts = st.points;
    let changed = true;
    while (changed && pts.length >= 3) {
      changed = false;
      for (let k = pts.length - 1; k >= 1; k -= 1) {
        const dx = pts[k][0] - pts[k - 1][0];
        const dy = pts[k][1] - pts[k - 1][1];
        if (dx * dx + dy * dy < 0.04 && pts.length > 2) {
          pts.splice(k, 1);
          changed = true;
        }
      }
      for (let k = 1; k < pts.length - 1; k += 1) {
        const v1x = pts[k][0] - pts[k - 1][0];
        const v1y = pts[k][1] - pts[k - 1][1];
        const v2x = pts[k + 1][0] - pts[k][0];
        const v2y = pts[k + 1][1] - pts[k][1];
        const l1Sq = v1x * v1x + v1y * v1y;
        const l2Sq = v2x * v2x + v2y * v2y;
        if (l1Sq > 1e-8 && l2Sq > 1e-8) {
          const dot = v1x * v2x + v1y * v2y;
          const isEndAdj = k === 1 || k === pts.length - 2;
          const cosSqThresh = isEndAdj ? 0.25 : 0.7225;
          if (dot < 0 && dot * dot > cosSqThresh * l1Sq * l2Sq) {
            if (k === 1 && l1Sq < l2Sq) pts.shift();
            else if (k === pts.length - 2 && l2Sq < l1Sq) pts.pop();
            else pts.splice(k, 1);
            changed = true;
            break;
          }
          // Collapse redundant collinear short stub vertices (e.g. straight 3u snap after 120u span)
          const minSq = l1Sq < l2Sq ? l1Sq : l2Sq;
          const maxSq = l1Sq > l2Sq ? l1Sq : l2Sq;
          if (maxSq > 9.0 * minSq && dot > 0 && dot * dot >= 0.9604 * l1Sq * l2Sq) {
            const cx = pts[k + 1][0] - pts[k - 1][0];
            const cy = pts[k + 1][1] - pts[k - 1][1];
            const cSq = cx * cx + cy * cy;
            if (cSq > 1e-8) {
              const cross = v1x * cy - v1y * cx;
              if (cross * cross <= 0.1225 * cSq) {
                pts.splice(k, 1);
                changed = true;
                break;
              }
            }
          }
        }
      }
    }
    // Guard uniform Catmull-Rom monotonicity: ensure no remaining bend has adjacent segment ratio > 3.2x
    // by inserting exact collinear guard points along the longer segment (0.000u path deviation!).
    let guardInserts = 0;
    while (pts.length >= 3 && guardInserts < 10) {
      let inserted = false;
      for (let k = 1; k < pts.length - 1; k += 1) {
        const v1x = pts[k][0] - pts[k - 1][0];
        const v1y = pts[k][1] - pts[k - 1][1];
        const v2x = pts[k + 1][0] - pts[k][0];
        const v2y = pts[k + 1][1] - pts[k][1];
        const l1Sq = v1x * v1x + v1y * v1y;
        const l2Sq = v2x * v2x + v2y * v2y;
        if (l1Sq <= 1e-8 || l2Sq <= 1e-8) continue;
        if (l1Sq > 10.24 * l2Sq) {
          const l1 = Math.sqrt(l1Sq);
          const l2 = Math.sqrt(l2Sq);
          const step = Math.min(l1 * 0.5, l2 * 2.5);
          const t = step / l1;
          pts.splice(k, 0, roundPt([pts[k][0] - v1x * t, pts[k][1] - v1y * t]));
          inserted = true;
          guardInserts += 1;
          break;
        }
        if (l2Sq > 10.24 * l1Sq) {
          const l1 = Math.sqrt(l1Sq);
          const l2 = Math.sqrt(l2Sq);
          const step = Math.min(l2 * 0.5, l1 * 2.5);
          const t = step / l2;
          pts.splice(k + 1, 0, roundPt([pts[k][0] + v2x * t, pts[k][1] + v2y * t]));
          inserted = true;
          guardInserts += 1;
          break;
        }
      }
      if (!inserted) break;
    }
  }
}

/**
 * Phase 17 Micro-Fix B: Calibrates EVERY canal bridge (`wf.kind === 'canal'`) and `st-bridge-*`
 * deck segment so both abutments sit strictly DRY outside canal water AND seat flush (`<= 0.15u`)
 * directly on connecting vehicular riverbank roads (`arterial | street | alley`).
 */
function seatCanalBridgeAbutments(layout: StreetLayoutScene): BBox4[] {
  const canals = layout.waterFeatures.filter((wf) => wf.kind === 'canal' && wf.bridges && wf.bridges.length > 0);
  if (canals.length === 0) return [];
  const modBoxes: BBox4[] = [];

  const mpu = layout.metersPerUnit ?? 3;
  const allWaterCaches = layout.waterFeatures.map((wf) => buildPolyCache(wf.polygon)).filter((c) => c.open.length >= 3);
  let dryCtxInit = false;
  let wallLines: Array<{ line: Vec2[]; half: number; box: BBox4 }> = [];
  let lmPolys: Array<{ poly: Vec2[]; box: BBox4 }> = [];
  const ensureDryCtx = (): void => {
    if (dryCtxInit) return;
    dryCtxInit = true;
    const walls = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
    wallLines = walls.flatMap((w) =>
      (w.segments && w.segments.length > 0 ? w.segments : [closeRing(stripClosingDuplicate(w.outerRing))]).map((line) => ({
        line,
        half: w.thickness * 0.5,
        box: bboxOfPts(line),
      })),
    );
    lmPolys = (layout.landmarks ?? [])
      .flatMap((lm) => [lm.footprint, ...(lm.wings ?? [])])
      .map((p) => stripClosingDuplicate(p))
      .filter((p) => p.length >= 3)
      .map((poly) => ({ poly, box: bboxOfPts(poly) }));
  };

  const bankRoads: Array<{ st: StreetSegment; box: BBox4 }> = [];
  for (let si = 0; si < layout.streets.length; si += 1) {
    const s = layout.streets[si];
    if (
      !s.elevated &&
      !s.id.startsWith('st-bridge-') &&
      (s.kind === 'arterial' || s.kind === 'street' || s.kind === 'alley') &&
      s.points.length >= 2
    ) {
      bankRoads.push({ st: s, box: bboxOfPts(s.points) });
    }
  }

  const pointInOtherWater = (pt: Vec2): boolean => {
    for (let wi = 0; wi < allWaterCaches.length; wi += 1) {
      if (pointInPolyCache(pt[0], pt[1], allWaterCaches[wi])) return true;
    }
    return false;
  };

  const drySegClear = (a: Vec2, b: Vec2, halfW: number): boolean => {
    ensureDryCtx();
    const steps = Math.max(3, Math.ceil(dist(a, b) / 1.8));
    for (let s = 1; s < steps; s += 1) {
      const t = s / steps;
      const px = a[0] + (b[0] - a[0]) * t;
      const py = a[1] + (b[1] - a[1]) * t;
      if (pointInOtherWater([px, py])) return false;
      for (let wi = 0; wi < wallLines.length; wi += 1) {
        const wl = wallLines[wi];
        const need = wl.half + halfW + 3.1;
        if (px < wl.box.minX - need || px > wl.box.maxX + need || py < wl.box.minY - need || py > wl.box.maxY + need) continue;
        if (minDistToPolylineXY(px, py, wl.line) < need) return false;
      }
      for (let li = 0; li < lmPolys.length; li += 1) {
        const lp = lmPolys[li];
        const need = halfW + 3.2;
        if (px < lp.box.minX - need || px > lp.box.maxX + need || py < lp.box.minY - need || py > lp.box.maxY + need) continue;
        if (pointToPolyDistance(px, py, lp.poly) < need) return false;
      }
    }
    return true;
  };

  let approachSeq = 0;
  for (const wf of canals) {
    const wfCache = buildPolyCache(wf.polygon);
    if (wfCache.open.length < 3 || !wf.bridges) continue;

    for (const br of wf.bridges) {
      const ca = Math.cos(br.angle);
      const sa = Math.sin(br.angle);
      const halfSpan0 = (br.length ?? Math.max(18, br.width * 2.5)) * 0.5;

      const findDryBankLanding = (sign: 1 | -1): Vec2 | null => {
        const dx = ca * sign;
        const dy = sa * sign;
        const maxT = Math.max(44, halfSpan0 + 26);
        const rx0 = br.position[0];
        const ry0 = br.position[1];
        const rx1 = rx0 + dx * maxT;
        const ry1 = ry0 + dy * maxT;
        const rMinX = rx0 < rx1 ? rx0 : rx1;
        const rMaxX = rx0 > rx1 ? rx0 : rx1;
        const rMinY = ry0 < ry1 ? ry0 : ry1;
        const rMaxY = ry0 > ry1 ? ry0 : ry1;
        let bestT = Infinity;
        let bestPt: Vec2 | null = null;
        for (let bi = 0; bi < bankRoads.length; bi += 1) {
          const { st, box: sb } = bankRoads[bi];
          if (rMaxX < sb.minX || rMinX > sb.maxX || rMaxY < sb.minY || rMinY > sb.maxY) continue;
          for (let k = 1; k < st.points.length; k += 1) {
            const oa = st.points[k - 1];
            const ob = st.points[k];
            const hit = segIntersectParams(rx0, ry0, rx1, ry1, oa[0], oa[1], ob[0], ob[1]);
            if (hit && hit[0] > 0.04 && hit[0] <= 1.0) {
              const tDist = hit[0] * maxT;
              const cand: Vec2 = [rx0 + dx * tDist, ry0 + dy * tDist];
              if (!pointInPolyCache(cand[0], cand[1], wfCache) && tDist < bestT) {
                bestT = tDist;
                bestPt = cand;
              }
            }
          }
        }
        if (bestPt) return bestPt;

        let dryT = Math.max(6, halfSpan0);
        while (dryT < maxT && pointInPolyCache(rx0 + dx * dryT, ry0 + dy * dryT, wfCache)) {
          dryT += 1.0;
        }
        const expectedBank: Vec2 = [rx0 + dx * (dryT + 1.5), ry0 + dy * (dryT + 1.5)];
        const ex = expectedBank[0];
        const ey = expectedBank[1];
        let nearestD = 28;
        let nearestPt: Vec2 | null = null;
        for (let bi = 0; bi < bankRoads.length; bi += 1) {
          const { st, box: sb } = bankRoads[bi];
          if (ex < sb.minX - nearestD || ex > sb.maxX + nearestD || ey < sb.minY - nearestD || ey > sb.maxY + nearestD) continue;
          for (let k = 1; k < st.points.length; k += 1) {
            const q = closestPointOnSeg(expectedBank, st.points[k - 1], st.points[k]);
            if (pointInPolyCache(q[0], q[1], wfCache)) continue;
            const proj = (q[0] - rx0) * dx + (q[1] - ry0) * dy;
            if (proj <= 2.5) continue;
            const d = dist(expectedBank, q);
            if (d < nearestD) {
              nearestD = d;
              nearestPt = q;
            }
          }
        }
        if (nearestPt && nearestD <= 14) return nearestPt;

        if (nearestPt && !pointInOtherWater(expectedBank)) {
          const apW = r2(mToUClamped(11.0, mpu, 2.0, 3.8));
          if (drySegClear(expectedBank, nearestPt, apW * 0.5)) {
            const pts: Vec2[] = [roundPt(expectedBank), roundPt(nearestPt)];
            const approach: StreetSegment = {
              id: `st-canal-apch-${approachSeq}`,
              kind: 'street',
              points: pts,
              width: apW,
            };
            approachSeq += 1;
            const apBox = bboxOfPts(pts);
            layout.streets.push(approach);
            bankRoads.push({ st: approach, box: apBox });
            modBoxes.push(apBox);
            return expectedBank;
          }
        }
        return nearestPt;
      };

      const pNeg = findDryBankLanding(-1);
      const pPos = findDryBankLanding(1);
      if (pNeg && pPos) {
        const span = dist(pNeg, pPos);
        if (span >= 8 && span <= 96) {
          const oldPos = br.position;
          const mid: Vec2 = roundPt([(pNeg[0] + pPos[0]) * 0.5, (pNeg[1] + pPos[1]) * 0.5]);
          const newAng = r2(Math.atan2(pPos[1] - pNeg[1], pPos[0] - pNeg[0]));
          br.position = mid;
          br.angle = newAng;
          br.length = r2(span);

          let matchedDeck: StreetSegment | null = null;
          let matchedD = 20;
          for (let si = 0; si < layout.streets.length; si += 1) {
            const st = layout.streets[si];
            if (!st.id.startsWith('st-bridge-') || st.points.length < 2) continue;
            const mPt = st.points[Math.floor(st.points.length * 0.5)];
            const d = dist(mPt, oldPos);
            if (d < matchedD) {
              matchedD = d;
              matchedDeck = st;
            }
          }
          if (matchedDeck) {
            modBoxes.push(bboxOfPts(matchedDeck.points));
            matchedDeck.points = [roundPt(pNeg), mid, roundPt(pPos)];
            modBoxes.push(bboxOfPts(matchedDeck.points));
          }
        }
      }
    }
  }

  for (let si = 0; si < layout.streets.length; si += 1) {
    const st = layout.streets[si];
    if (!st.id.startsWith('st-bridge-') || st.points.length < 2) continue;
    for (let endIdx = 0; endIdx < 2; endIdx += 1) {
      const atStart = endIdx === 0;
      const ep = atStart ? st.points[0] : st.points[st.points.length - 1];
      const epx = ep[0];
      const epy = ep[1];
      let bestD = 18.01;
      let bestPt: Vec2 | null = null;
      for (let bi = 0; bi < bankRoads.length; bi += 1) {
        const { st: bk, box: sb } = bankRoads[bi];
        if (epx < sb.minX - bestD || epx > sb.maxX + bestD || epy < sb.minY - bestD || epy > sb.maxY + bestD) continue;
        for (let k = 1; k < bk.points.length; k += 1) {
          const q = closestPointOnSeg(ep, bk.points[k - 1], bk.points[k]);
          const d = dist(ep, q);
          if (d < bestD && !pointInOtherWater(q)) {
            bestD = d;
            bestPt = q;
          }
        }
      }
      if (bestPt && bestD > 0.25 && bestD <= 18) {
        modBoxes.push(bboxOfPts(st.points));
        if (atStart) st.points[0] = roundPt(bestPt);
        else st.points[st.points.length - 1] = roundPt(bestPt);
        modBoxes.push(bboxOfPts(st.points));
      }
    }
  }
  return modBoxes;
}

/**
 * Wave 2 `[CITY-P1-1]`: Guarantees BOTH dry bank landings of every river/canal bridge
 * (`waterFeatures[].bridges[]`) connect flush (`<= 1.5u`) to an inland non-quay `L1`/`L2`
 * arterial or street segment without clipping any wall, landmark, or water polygon.
 */
function seatRiverBridgeInlandApproaches(layout: StreetLayoutScene): BBox4[] {
  const bridgedWaters = layout.waterFeatures.filter(
    (wf) => (wf.kind === 'river' || wf.kind === 'canal') && wf.bridges && wf.bridges.length > 0,
  );
  if (bridgedWaters.length === 0) return [];

  const modBoxes: BBox4[] = [];
  const mpu = layout.metersPerUnit ?? 3;
  const waterCaches = layout.waterFeatures
    .map((wf) => buildPolyCache(wf.polygon))
    .filter((c) => c.open.length >= 3);
  const walls = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  const wallLines = walls.flatMap((w) =>
    (w.segments && w.segments.length > 0 ? w.segments : [closeRing(stripClosingDuplicate(w.outerRing))]).map(
      (line) => ({ line, half: w.thickness * 0.5, box: bboxOfPts(line) }),
    ),
  );
  const lmPolys = (layout.landmarks ?? [])
    .flatMap((lm) => [lm.footprint, ...(lm.wings ?? [])])
    .map((p) => stripClosingDuplicate(p))
    .filter((p) => p.length >= 3)
    .map((poly) => ({ poly, box: bboxOfPts(poly) }));

  const isDryClear = (a: Vec2, b: Vec2, halfW: number): boolean => {
    const segL = dist(a, b);
    const steps = Math.max(4, Math.ceil(segL / 2.0));
    for (let s = 1; s < steps; s += 1) {
      const t = s / steps;
      const px = a[0] + (b[0] - a[0]) * t;
      const py = a[1] + (b[1] - a[1]) * t;
      for (let wi = 0; wi < waterCaches.length; wi += 1) {
        if (pointInPolyCache(px, py, waterCaches[wi])) return false;
      }
      for (let wi = 0; wi < wallLines.length; wi += 1) {
        const wl = wallLines[wi];
        const need = wl.half + halfW + 3.1;
        if (px < wl.box.minX - need || px > wl.box.maxX + need || py < wl.box.minY - need || py > wl.box.maxY + need) {
          continue;
        }
        if (minDistToPolylineXY(px, py, wl.line) < need) return false;
      }
      for (let li = 0; li < lmPolys.length; li += 1) {
        const lp = lmPolys[li];
        const need = halfW + 3.6;
        if (px < lp.box.minX - need || px > lp.box.maxX + need || py < lp.box.minY - need || py > lp.box.maxY + need) {
          continue;
        }
        if (pointToPolyDistance(px, py, lp.poly) < need) return false;
      }
    }
    return true;
  };

  let tieSeq = 0;
  const apW = r2(mToUClamped(11.0, mpu, 2.2, 3.8));
  // Precompute street AABBs & flags ONCE (avoids repeated O(N) polyline scans per bridgehead!)
  const stCountInit = layout.streets.length;
  const stMinX: number[] = new Array(stCountInit);
  const stMinY: number[] = new Array(stCountInit);
  const stMaxX: number[] = new Array(stCountInit);
  const stMaxY: number[] = new Array(stCountInit);
  // Bitmask: 1 = vehicular non-elevated non-bridge, 2 = non-quay inland, 4 = L1/L2 inland
  const stMask: number[] = new Array(stCountInit);
  const indexStreet = (si: number, st: StreetSegment): void => {
    const pts = st.points;
    if (st.elevated || st.id.startsWith('st-bridge-') || pts.length < 2) {
      stMask[si] = 0;
      stMinX[si] = stMinY[si] = Infinity;
      stMaxX[si] = stMaxY[si] = -Infinity;
      return;
    }
    const isVeh = st.kind === 'arterial' || st.kind === 'street' || st.kind === 'alley' || st.kind === 'passage';
    if (!isVeh) {
      stMask[si] = 0;
      stMinX[si] = stMinY[si] = Infinity;
      stMaxX[si] = stMaxY[si] = -Infinity;
      return;
    }
    const nonQuay = !st.id.startsWith('st-quay-bank-') && !st.id.startsWith('st-canal-quay-');
    const isL1L2 = nonQuay && (st.kind === 'arterial' || st.kind === 'street');
    stMask[si] = 1 | (nonQuay ? 2 : 0) | (isL1L2 ? 4 : 0);
    let x0 = pts[0][0];
    let x1 = x0;
    let y0 = pts[0][1];
    let y1 = y0;
    for (let k = 1; k < pts.length; k += 1) {
      const px = pts[k][0];
      const py = pts[k][1];
      if (px < x0) x0 = px;
      else if (px > x1) x1 = px;
      if (py < y0) y0 = py;
      else if (py > y1) y1 = py;
    }
    stMinX[si] = x0;
    stMaxX[si] = x1;
    stMinY[si] = y0;
    stMaxY[si] = y1;
  };
  for (let si = 0; si < stCountInit; si += 1) {
    indexStreet(si, layout.streets[si]);
  }
  const pushBridgeTie = (pts: Vec2[]): void => {
    const seg: StreetSegment = {
      id: `st-br-tie-${tieSeq}`,
      kind: 'street',
      points: pts,
      width: apW,
    };
    const idx = layout.streets.length;
    layout.streets.push(seg);
    indexStreet(idx, seg);
    tieSeq += 1;
    modBoxes.push(bboxOfPts(pts));
  };

  for (const wf of bridgedWaters) {
    for (const br of wf.bridges!) {
      const halfL = (br.length ?? Math.max(18, br.width * 2.5)) * 0.5;
      const ca = Math.cos(br.angle);
      const sa = Math.sin(br.angle);
      const ends: Array<{ pt: Vec2; dir: Vec2 }> = [
        {
          pt: [br.position[0] + ca * halfL, br.position[1] + sa * halfL],
          dir: [ca, sa],
        },
        {
          pt: [br.position[0] - ca * halfL, br.position[1] - sa * halfL],
          dir: [-ca, -sa],
        },
      ];

      for (const { pt: endPt, dir } of ends) {
        const ex = endPt[0];
        const ey = endPt[1];
        const totalSt = layout.streets.length;
        // Check if already <= 1.2u from an inland L1/L2 street (O(1) AABB reject!)
        let bestInlandD = Infinity;
        for (let si = 0; si < totalSt; si += 1) {
          if ((stMask[si] & 4) === 0) continue;
          if (ex < stMinX[si] - 1.25 || ex > stMaxX[si] + 1.25 || ey < stMinY[si] - 1.25 || ey > stMaxY[si] + 1.25) {
            continue;
          }
          const d = minDistToPolylineXY(ex, ey, layout.streets[si].points);
          if (d < bestInlandD) bestInlandD = d;
          if (bestInlandD <= 1.2) break;
        }
        if (bestInlandD <= 1.2) continue;

        const brUx = dir[0];
        const brUy = dir[1];
        const isGoodAngle = (target: Vec2): boolean => {
          const dx = target[0] - ex;
          const dy = target[1] - ey;
          const dl = Math.hypot(dx, dy);
          if (dl < 1e-4) return false;
          const ux = dx / dl;
          const uy = dy / dl;
          const dotBr = Math.abs(ux * brUx + uy * brUy);
          if (dotBr < 0.62) return false;
          if (dotBr < 0.9975 && dotBr > 0.788) return false;
          return true;
        };

        // 0a. First cast a strictly perpendicular ray straight inland from endPt along bridge axis (0° to bridge, 90° to quay -> ZERO acute junctions!)
        let rayHitPt: Vec2 | null = null;
        let rayHitT = 95;
        let rayHitSt: StreetSegment | null = null;
        const rxEnd = ex + brUx * rayHitT;
        const ryEnd = ey + brUy * rayHitT;
        const rMinX = ex < rxEnd ? ex : rxEnd;
        const rMaxX = ex > rxEnd ? ex : rxEnd;
        const rMinY = ey < ryEnd ? ey : ryEnd;
        const rMaxY = ey > ryEnd ? ey : ryEnd;
        for (let si = 0; si < totalSt; si += 1) {
          if ((stMask[si] & 2) === 0) continue;
          if (stMaxX[si] < rMinX || stMinX[si] > rMaxX || stMaxY[si] < rMinY || stMinY[si] > rMaxY) continue;
          const st = layout.streets[si];
          const pts = st.points;
          for (let k = 1; k < pts.length; k += 1) {
            const a = pts[k - 1];
            const b = pts[k];
            const hit = segIntersectParams(ex, ey, rxEnd, ryEnd, a[0], a[1], b[0], b[1]);
            if (hit && hit[0] > 0.015 && hit[0] <= 1.0) {
              const tDist = hit[0] * 95;
              if (tDist >= rayHitT) continue;
              const sdx = b[0] - a[0];
              const sdy = b[1] - a[1];
              const sl = Math.hypot(sdx, sdy);
              const dotHit = sl > 1e-4 ? Math.abs((sdx * brUx + sdy * brUy) / sl) : 0;
              if (dotHit > 0.788 && dotHit < 0.997) continue;
              const cand: Vec2 = [ex + brUx * tDist, ey + brUy * tDist];
              if (isDryClear(endPt, cand, apW * 0.5)) {
                rayHitT = tDist;
                rayHitPt = cand;
                rayHitSt = st;
              }
            }
          }
        }
        if (rayHitPt && rayHitSt) {
          pushBridgeTie([roundPt(endPt), roundPt(rayHitPt)]);
          continue;
        }

        let promotedExisting = false;
        let bestNearSub: { st: StreetSegment; si: number; endIdx: 0 | 1; pt: Vec2; d: number } | null = null;
        for (let si = 0; si < totalSt; si += 1) {
          if ((stMask[si] & 2) === 0) continue;
          if (ex < stMinX[si] - 14.5 || ex > stMaxX[si] + 14.5 || ey < stMinY[si] - 14.5 || ey > stMaxY[si] + 14.5) {
            continue;
          }
          const st = layout.streets[si];
          if (st.kind !== 'alley' && st.kind !== 'passage' && st.kind !== 'street') continue;
          const p0 = st.points[0];
          const p1 = st.points[st.points.length - 1];
          for (const [eIdx, ep] of [
            [0, p0],
            [1, p1],
          ] as const) {
            const d = dist(endPt, ep);
            if (d > 14 || (bestNearSub && d >= bestNearSub.d)) continue;
            const other = eIdx === 0 ? st.points[1] : st.points[st.points.length - 2];
            const sdx = other[0] - ep[0];
            const sdy = other[1] - ep[1];
            const sl = Math.hypot(sdx, sdy);
            if (sl > 4 && (sdx * brUx + sdy * brUy) / sl >= 0.45 && (d <= 1.2 || isDryClear(endPt, ep, apW * 0.5))) {
              bestNearSub = { st, si, endIdx: eIdx, pt: ep, d };
            }
          }
        }
        if (bestNearSub) {
          const st = bestNearSub.st;
          st.kind = 'street';
          stMask[bestNearSub.si] |= 4;
          if (st.width < apW) st.width = apW;
          if (bestNearSub.d > 1.0) {
            const other = bestNearSub.endIdx === 0 ? st.points[1] : st.points[st.points.length - 2];
            const segDx = other[0] - bestNearSub.pt[0];
            const segDy = other[1] - bestNearSub.pt[1];
            const segLen = Math.hypot(segDx, segDy);
            let targetJoin: Vec2 = bestNearSub.pt;
            if (segLen > 8) {
              const stepIn = Math.min(segLen * 0.65, Math.max(10, bestNearSub.d * 1.6));
              const candIn: Vec2 = [
                bestNearSub.pt[0] + (segDx / segLen) * stepIn,
                bestNearSub.pt[1] + (segDy / segLen) * stepIn,
              ];
              if (isDryClear(endPt, candIn, apW * 0.5)) {
                targetJoin = candIn;
              }
            }
            pushBridgeTie([roundPt(endPt), roundPt(targetJoin)]);
          } else {
            modBoxes.push(bboxOfPts(st.points));
          }
          promotedExisting = true;
        }
        if (promotedExisting) continue;

        // 1. Otherwise connect directly to the nearest dry inland L1/L2 street point (score BEFORE isDryClear!)
        let bestTarget: Vec2 | null = null;
        let bestScore = Infinity;
        for (let si = 0; si < totalSt; si += 1) {
          if ((stMask[si] & 4) === 0) continue;
          const lim = Math.min(130, bestScore);
          if (ex < stMinX[si] - lim || ex > stMaxX[si] + lim || ey < stMinY[si] - lim || ey > stMaxY[si] + lim) {
            continue;
          }
          const pts = layout.streets[si].points;
          for (let k = 1; k < pts.length; k += 1) {
            const q = closestPointOnSeg(endPt, pts[k - 1], pts[k]);
            const d = dist(endPt, q);
            if (d < 0.8 || d >= 130) continue;
            const sc = d + (isGoodAngle(q) ? 0 : 95);
            if (sc < bestScore && isDryClear(endPt, q, apW * 0.5)) {
              bestScore = sc;
              bestTarget = q;
            }
          }
        }
        if (bestTarget) {
          pushBridgeTie([roundPt(endPt), roundPt(bestTarget)]);
          continue;
        }

        // 2. Otherwise connect to the nearest dry vehicular alley/passage inland (BOTH ends connected, zero free stubs!)
        let bestAnyTarget: Vec2 | null = null;
        let bestAnyScore = Infinity;
        for (let si = 0; si < totalSt; si += 1) {
          if ((stMask[si] & 2) === 0) continue;
          const lim = Math.min(140, bestAnyScore);
          if (ex < stMinX[si] - lim || ex > stMaxX[si] + lim || ey < stMinY[si] - lim || ey > stMaxY[si] + lim) {
            continue;
          }
          const pts = layout.streets[si].points;
          for (let k = 1; k < pts.length; k += 1) {
            const q = closestPointOnSeg(endPt, pts[k - 1], pts[k]);
            const d = dist(endPt, q);
            if (d < 3.5 || d >= 140) continue;
            const sc = d + (isGoodAngle(q) ? 0 : 85);
            if (sc < bestAnyScore && isDryClear(endPt, q, apW * 0.5)) {
              bestAnyScore = sc;
              bestAnyTarget = q;
            }
          }
        }
        if (bestAnyTarget) {
          pushBridgeTie([roundPt(endPt), roundPt(bestAnyTarget)]);
          continue;
        }

        // 3. Last-resort connected spur (connect to closest quay/road junction rather than leaving a free dead-end tip!)
        let bestQuayJct: Vec2 | null = null;
        let bestQuayD = 60;
        for (let si = 0; si < totalSt; si += 1) {
          if ((stMask[si] & 1) === 0) continue;
          if (
            ex < stMinX[si] - bestQuayD ||
            ex > stMaxX[si] + bestQuayD ||
            ey < stMinY[si] - bestQuayD ||
            ey > stMaxY[si] + bestQuayD
          ) {
            continue;
          }
          const pts = layout.streets[si].points;
          for (let k = 1; k < pts.length; k += 1) {
            const q = closestPointOnSeg(endPt, pts[k - 1], pts[k]);
            const d = dist(endPt, q);
            if (d >= 1.5 && d < bestQuayD && isDryClear(endPt, q, apW * 0.5)) {
              bestQuayD = d;
              bestQuayJct = q;
            }
          }
        }
        if (bestQuayJct) {
          pushBridgeTie([roundPt(endPt), roundPt(bestQuayJct)]);
        }
      }
    }
  }
  return modBoxes;
}

/**
 * Final exact wall ↔ road contract:
 *  - ensures zero bare non-elevated water crossings first,
 *  - opens true outward-normal gates at every wall crossing with >= 28u gate/watergate spacing
 *    (snapping twin nearby crossings into one gate instead of splintering walls into stubs),
 *  - prunes every orphan ghost gate with zero traversing road/rail,
 *  - restricts parallel-run gate exemptions STRICTLY to the street actually traversing that gate,
 *  - removes tiny disconnected orphan road pills.
 */
interface EnforceWallBand {
  w: StreetWallRing;
  ri: number;
  wBox: BBox4;
  cx: number;
  cy: number;
  wh: number;
  inSafeRadSq: number;
  safeTrimR: number;
  wTowers: readonly Vec2[];
}

function enforceWallGatePass(
  layout: StreetLayoutScene,
  walls: readonly StreetWallRing[],
  wallBands: readonly EnforceWallBand[],
  streetBoxes: Array<BBox4 | null>,
  maxX: number,
  maxY: number,
  isOrth: boolean,
  minGateGap: number,
): { traversingByStreet: Map<string, Vec2[]>; allGatePts: Vec2[] } {
  const traversingByStreet = new Map<string, Vec2[]>();
  const recordTraversal = (stId: string, pos: Vec2): void => {
    const arr = traversingByStreet.get(stId);
    if (arr) arr.push(pos);
    else traversingByStreet.set(stId, [pos]);
  };

  let added = 0;
  let totalSegCount = 0;
  for (let ri = 0; ri < walls.length; ri += 1) {
    const lines = walls[ri].segments ?? [];
    for (let li = 0; li < lines.length; li += 1) {
      if (lines[li].length >= 2) totalSegCount += lines[li].length - 1;
    }
  }
  const segA: Vec2[] = [];
  const segB: Vec2[] = [];
  const segMinX = new Float64Array(totalSegCount);
  const segMinY = new Float64Array(totalSegCount);
  const segMaxX = new Float64Array(totalSegCount);
  const segMaxY = new Float64Array(totalSegCount);
  const segRi = new Uint8Array(totalSegCount);
  const sGrid = new FlatSpatialGrid<number>(maxX + 64, maxY + 64, 28);
  for (let ri = 0; ri < walls.length; ri += 1) {
    const w = walls[ri];
    for (const line of w.segments ?? []) {
      for (let k = 1; k < line.length; k += 1) {
        const a = line[k - 1];
        const b = line[k];
        const idx = segA.length;
        const mnX = a[0] < b[0] ? a[0] : b[0];
        const mxX = a[0] > b[0] ? a[0] : b[0];
        const mnY = a[1] < b[1] ? a[1] : b[1];
        const mxY = a[1] > b[1] ? a[1] : b[1];
        segA.push(a);
        segB.push(b);
        segMinX[idx] = mnX;
        segMinY[idx] = mnY;
        segMaxX[idx] = mxX;
        segMaxY[idx] = mxY;
        segRi[idx] = ri;
        sGrid.insert(mnX, mnY, mxX, mxY, idx);
      }
    }
  }
  const visit = new Int32Array(Math.max(1, segA.length));
  let stp = 0;
  const sInv = sGrid.invCell;
  const sCols = sGrid.cols;
  const sMaxC = sCols - 1;
  const sMaxR = sGrid.rows - 1;
  const sCells = sGrid.cells;
  const nWalls = wallBands.length;
  for (let si = 0; si < layout.streets.length; si += 1) {
    const st = layout.streets[si];
    const stb = streetBoxes[si];
    if (!stb || st.points.length < 2) continue;
    let wallMask = 0;
    for (let ri = 0; ri < nWalls; ri += 1) {
      const wb = wallBands[ri];
      const wBox = wb.wBox;
      if (stb.maxX + 8 < wBox.minX || stb.minX - 8 > wBox.maxX || stb.maxY + 8 < wBox.minY || stb.minY - 8 > wBox.maxY) {
        continue;
      }
      if (wb.inSafeRadSq > 0) {
        const dx0 = stb.minX - wb.cx;
        const dx1 = stb.maxX - wb.cx;
        const dy0 = stb.minY - wb.cy;
        const dy1 = stb.maxY - wb.cy;
        const maxDx = Math.abs(dx0) > Math.abs(dx1) ? dx0 : dx1;
        const maxDy = Math.abs(dy0) > Math.abs(dy1) ? dy0 : dy1;
        if (maxDx * maxDx + maxDy * maxDy < wb.inSafeRadSq) continue;
      }
      wallMask |= 1 << ri;
      const wGates = wb.w.gates;
      for (let gi = 0; gi < wGates.length; gi += 1) {
        const g = wGates[gi];
        const gx = g.position[0];
        const gy = g.position[1];
        if (gx < stb.minX - 6.5 || gx > stb.maxX + 6.5 || gy < stb.minY - 6.5 || gy > stb.maxY + 6.5) continue;
        if (polylineWithinDist(gx, gy, st.points, 6.5)) recordTraversal(st.id, g.position);
      }
    }
    if (wallMask === 0) continue;
    let redirectsOnStreet = 0;
    for (let j = 1; j < st.points.length; j += 1) {
      const p0 = st.points[j - 1];
      const p1 = st.points[j];
      const rMinX = p0[0] < p1[0] ? p0[0] : p1[0];
      const rMaxX = p0[0] > p1[0] ? p0[0] : p1[0];
      const rMinY = p0[1] < p1[1] ? p0[1] : p1[1];
      const rMaxY = p0[1] > p1[1] ? p0[1] : p1[1];
      const fx0 = rMinX * sInv;
      const fx1 = rMaxX * sInv;
      const fy0 = rMinY * sInv;
      const fy1 = rMaxY * sInv;
      const c0 = fx0 <= 0 ? 0 : fx0 >= sMaxC ? sMaxC : fx0 | 0;
      const c1 = fx1 <= 0 ? 0 : fx1 >= sMaxC ? sMaxC : fx1 | 0;
      const r0 = fy0 <= 0 ? 0 : fy0 >= sMaxR ? sMaxR : fy0 | 0;
      const r1 = fy1 <= 0 ? 0 : fy1 >= sMaxR ? sMaxR : fy1 | 0;
      stp += 1;
      const curStp = stp;
      let redirected = false;
      for (let gr = r0; gr <= r1 && !redirected; gr += 1) {
        const off = gr * sCols;
        for (let gc = c0; gc <= c1 && !redirected; gc += 1) {
          const bucket = sCells[off + gc];
          if (!bucket) continue;
          for (let bk = 0; bk < bucket.length; bk += 1) {
            const idx = bucket[bk];
            if (visit[idx] === curStp) continue;
            visit[idx] = curStp;
            const wsRi = segRi[idx];
            if ((wallMask & (1 << wsRi)) === 0) continue;
            if (rMaxX < segMinX[idx] || rMinX > segMaxX[idx] || rMaxY < segMinY[idx] || rMinY > segMaxY[idx]) {
              continue;
            }
            const wsA = segA[idx];
            const wsB = segB[idx];
            const x = properCrossPoint(wsA, wsB, p0, p1);
            if (!x) continue;

            const wb = wallBands[wsRi];
            const w = wb.w;
            const wTowers = wb.wTowers;
            const hitExisting = w.gates.find((g) => dist(g.position, x) <= 6.5);
            if (hitExisting) {
              recordTraversal(st.id, hitExisting.position);
              continue;
            }
            const hitTower = wTowers.find((t) => dist(t, x) <= 6.5);
            if (hitTower) {
              recordTraversal(st.id, hitTower);
              continue;
            }
            const nearExisting = w.gates.find((g) => dist(g.position, x) < minGateGap);
            if (nearExisting) {
              if (
                !isOrth &&
                redirectsOnStreet < 4 &&
                dist(p0, nearExisting.position) > 2.0 &&
                dist(p1, nearExisting.position) > 2.0
              ) {
                st.points.splice(j, 0, roundPt(nearExisting.position));
                streetBoxes[si] = bboxOfPts(st.points);
                recordTraversal(st.id, nearExisting.position);
                redirectsOnStreet += 1;
                j += 1;
                redirected = true;
                break;
              }
              continue;
            }
            if (wTowers.some((t) => dist(t, x) < minGateGap)) continue;
            const gp = roundPt(x);
            w.gates.push({
              id: `gate-x-${wsRi}-${added}`,
              name: wsRi === 0 ? '外郭便门' : w.ringRole === 'palace' ? '宫城侧门' : '内城便门',
              position: gp,
              angle: computeOutwardNormalAngle(gp, wsA, wsB, [wb.cx, wb.cy], isOrth),
              kind: st.kind === 'rail' ? 'rail_gate' : 'gate',
            });
            recordTraversal(st.id, gp);
            added += 1;
          }
        }
      }
    }
  }

  const checkPreGates: StreetWallGate[] = [];
  let pgMinX = Infinity;
  let pgMinY = Infinity;
  let pgMaxX = -Infinity;
  let pgMaxY = -Infinity;
  for (let ri = 0; ri < walls.length; ri += 1) {
    const wg = walls[ri].gates;
    for (let gi = 0; gi < wg.length; gi += 1) {
      const g = wg[gi];
      if (g.anchorId) continue;
      checkPreGates.push(g);
      const gx = g.position[0];
      const gy = g.position[1];
      if (gx < pgMinX) pgMinX = gx;
      if (gx > pgMaxX) pgMaxX = gx;
      if (gy < pgMinY) pgMinY = gy;
      if (gy > pgMaxY) pgMaxY = gy;
    }
  }
  const preGateOk = new Set<StreetWallGate>();
  let remPre = checkPreGates.length;
  if (remPre > 0) {
    const preHit = new Uint8Array(remPre);
    const puMinX = pgMinX - 7.5;
    const puMaxX = pgMaxX + 7.5;
    const puMinY = pgMinY - 7.5;
    const puMaxY = pgMaxY + 7.5;
    for (let si = 0; si < layout.streets.length && remPre > 0; si += 1) {
      const sb = streetBoxes[si];
      if (!sb || sb.maxX < puMinX || sb.minX > puMaxX || sb.maxY < puMinY || sb.minY > puMaxY) continue;
      const pts = layout.streets[si].points;
      for (let gi = 0; gi < checkPreGates.length; gi += 1) {
        if (preHit[gi]) continue;
        const pos = checkPreGates[gi].position;
        if (pos[0] < sb.minX - 7.5 || pos[0] > sb.maxX + 7.5 || pos[1] < sb.minY - 7.5 || pos[1] > sb.maxY + 7.5) continue;
        if (polylineWithinDist(pos[0], pos[1], pts, 7.5)) {
          preHit[gi] = 1;
          preGateOk.add(checkPreGates[gi]);
          remPre -= 1;
        }
      }
    }
  }
  for (const w of walls) {
    const kept: StreetWallGate[] = [];
    for (const g of w.gates) {
      if (!g.anchorId && !preGateOk.has(g)) continue;
      if (kept.some((prev) => dist(prev.position, g.position) < minGateGap) && !g.anchorId) continue;
      if ((w.watergateTowers ?? []).some((t) => dist(t, g.position) < minGateGap) && !g.anchorId) continue;
      kept.push(g);
    }
    w.gates = kept;
  }

  const allGatePts: Vec2[] = [];
  for (const w of walls) {
    for (const g of w.gates) allGatePts.push(g.position);
    for (const t of w.watergateTowers ?? []) allGatePts.push(t);
  }
  for (let ri = 0; ri < walls.length; ri += 1) {
    const w = walls[ri];
    const wb = wallBands[ri].wBox;
    const localGates: Vec2[] = [];
    for (let gi = 0; gi < allGatePts.length; gi += 1) {
      const gp = allGatePts[gi];
      if (gp[0] >= wb.minX - 2 && gp[0] <= wb.maxX + 2 && gp[1] >= wb.minY - 2 && gp[1] <= wb.maxY + 2) {
        localGates.push(gp);
      }
    }
    if (localGates.length > 0) {
      w.segments = (w.segments ?? []).map((line) => densifyLineAroundPointsMulti(line, localGates, 6.0, 7.5));
    }
  }
  return { traversingByStreet, allGatePts };
}

function enforceWallRoadTrimPass(
  layout: StreetLayoutScene,
  walls: readonly StreetWallRing[],
  wallBands: readonly EnforceWallBand[],
  streetBoxes: ReadonlyArray<BBox4 | null>,
  traversingByStreet: Map<string, Vec2[]>,
  allGatePts: readonly Vec2[],
  maxX: number,
  maxY: number,
): Array<BBox4 | null> {
  const nWalls = wallBands.length;
  let wallSegCount = 0;
  for (let ri = 0; ri < walls.length; ri += 1) {
    const lines = walls[ri].segments ?? [];
    for (let li = 0; li < lines.length; li += 1) {
      if (lines[li].length >= 2) wallSegCount += lines[li].length - 1;
    }
  }
  const wsA: Vec2[] = [];
  const wsB: Vec2[] = [];
  const wsHalf = new Float64Array(wallSegCount);
  const wsMinX = new Float64Array(wallSegCount);
  const wsMinY = new Float64Array(wallSegCount);
  const wsMaxX = new Float64Array(wallSegCount);
  const wsMaxY = new Float64Array(wallSegCount);
  const wallGrid = new FlatSpatialGrid<number>(maxX + 64, maxY + 64, 28);
  for (const w of walls) {
    const wh = w.thickness * 0.5;
    const pad = wh + 4.0;
    for (const line of w.segments ?? []) {
      for (let k = 1; k < line.length; k += 1) {
        const a = line[k - 1];
        const b = line[k];
        const idx = wsA.length;
        const mnX = a[0] < b[0] ? a[0] : b[0];
        const mxX = a[0] > b[0] ? a[0] : b[0];
        const mnY = a[1] < b[1] ? a[1] : b[1];
        const mxY = a[1] > b[1] ? a[1] : b[1];
        wsA.push(a);
        wsB.push(b);
        wsHalf[idx] = wh;
        wsMinX[idx] = mnX;
        wsMinY[idx] = mnY;
        wsMaxX[idx] = mxX;
        wsMaxY[idx] = mxY;
        wallGrid.insert(mnX - pad, mnY - pad, mxX + pad, mxY + pad, idx);
      }
    }
  }
  const wVisit = new Int32Array(Math.max(1, wsA.length));
  let wStamp = 0;
  const nearGateXY = (pts: readonly Vec2[], x: number, y: number, rSq: number): boolean => {
    for (let gi = 0; gi < pts.length; gi += 1) {
      const dx = pts[gi][0] - x;
      const dy = pts[gi][1] - y;
      if (dx * dx + dy * dy <= rSq) return true;
    }
    return false;
  };
  const wInv = wallGrid.invCell;
  const wCols = wallGrid.cols;
  const wMaxC = wCols - 1;
  const wMaxR = wallGrid.rows - 1;
  const wCells = wallGrid.cells;
  const out: StreetSegment[] = [];
  const outBoxes: Array<BBox4 | null> = [];
  for (let si = 0; si < layout.streets.length; si += 1) {
    const st = layout.streets[si];
    if (st.elevated) {
      out.push(st);
      outBoxes.push(null);
      continue;
    }
    const half = st.width * 0.5;
    const stb = streetBoxes[si];
    if (stb) {
      let mayHitWall = false;
      for (let ri = 0; ri < nWalls; ri += 1) {
        const wb = wallBands[ri];
        const padW = wb.wh + half + 4.2;
        if (
          stb.maxX + padW < wb.wBox.minX ||
          stb.minX - padW > wb.wBox.maxX ||
          stb.maxY + padW < wb.wBox.minY ||
          stb.minY - padW > wb.wBox.maxY
        ) {
          continue;
        }
        const limR = wb.safeTrimR - half;
        if (limR > 0) {
          const dx0 = stb.minX - wb.cx;
          const dx1 = stb.maxX - wb.cx;
          const dy0 = stb.minY - wb.cy;
          const dy1 = stb.maxY - wb.cy;
          const maxDx = Math.abs(dx0) > Math.abs(dx1) ? dx0 : dx1;
          const maxDy = Math.abs(dy0) > Math.abs(dy1) ? dy0 : dy1;
          if (maxDx * maxDx + maxDy * maxDy < limR * limR) continue;
        }
        mayHitWall = true;
        break;
      }
      if (!mayHitWall) {
        out.push(st);
        outBoxes.push(stb);
        continue;
      }
    }
    const ownGates = traversingByStreet.get(st.id) ?? EMPTY_POLY;
    const hasOwnGates = ownGates.length > 0;

    let bad = false;
    const qPadW = half + 4;
    for (let j = 1; j < st.points.length && !bad; j += 1) {
      const c = st.points[j - 1];
      const d = st.points[j];
      const rbMinX = c[0] < d[0] ? c[0] : d[0];
      const rbMaxX = c[0] > d[0] ? c[0] : d[0];
      const rbMinY = c[1] < d[1] ? c[1] : d[1];
      const rbMaxY = c[1] > d[1] ? c[1] : d[1];
      const fx0 = (rbMinX - qPadW) * wInv;
      const fx1 = (rbMaxX + qPadW) * wInv;
      const fy0 = (rbMinY - qPadW) * wInv;
      const fy1 = (rbMaxY + qPadW) * wInv;
      const gc0 = fx0 <= 0 ? 0 : fx0 >= wMaxC ? wMaxC : fx0 | 0;
      const gc1 = fx1 <= 0 ? 0 : fx1 >= wMaxC ? wMaxC : fx1 | 0;
      const gr0 = fy0 <= 0 ? 0 : fy0 >= wMaxR ? wMaxR : fy0 | 0;
      const gr1 = fy1 <= 0 ? 0 : fy1 >= wMaxR ? wMaxR : fy1 | 0;
      wStamp += 1;
      const curStp = wStamp;
      for (let gr = gr0; gr <= gr1 && !bad; gr += 1) {
        const rowOff = gr * wCols;
        for (let gc = gc0; gc <= gc1 && !bad; gc += 1) {
          const bucket = wCells[rowOff + gc];
          if (!bucket) continue;
          for (let bi2 = 0; bi2 < bucket.length; bi2 += 1) {
            const idx = bucket[bi2];
            if (wVisit[idx] === curStp) continue;
            wVisit[idx] = curStp;
            const need = wsHalf[idx] + half + 3.0;
            if (
              rbMaxX + need < wsMinX[idx] ||
              rbMinX - need > wsMaxX[idx] ||
              rbMaxY + need < wsMinY[idx] ||
              rbMinY - need > wsMaxY[idx]
            ) {
              continue;
            }
            const wa = wsA[idx];
            const wb2 = wsB[idx];
            const x = properCrossPoint(wa, wb2, c, d);
            if (x) {
              if (!nearGateXY(allGatePts, x[0], x[1], 7.8 * 7.8)) {
                bad = true;
                break;
              }
              continue;
            }
            const needPad = need + 0.02;
            if (segSegDistSqXY(wa[0], wa[1], wb2[0], wb2[1], c[0], c[1], d[0], d[1]) >= needPad * needPad) {
              continue;
            }
            if (!hasOwnGates) {
              bad = true;
              break;
            }
            const cl = segSegClosestPair(wa, wb2, c, d);
            if (
              cl.d < needPad &&
              !nearGateXY(ownGates, cl.p[0], cl.p[1], 7.9 * 7.9) &&
              !nearGateXY(ownGates, cl.q[0], cl.q[1], 7.9 * 7.9)
            ) {
              bad = true;
              break;
            }
          }
        }
      }
    }
    if (!bad) {
      out.push(st);
      outBoxes.push(streetBoxes[si]);
      continue;
    }
    const runs = splitPolylineByPredicate(
      st.points,
      (x, y) => {
        if (hasOwnGates && nearGateXY(ownGates, x, y, 7.4 * 7.4)) return true;
        wStamp += 1;
        const curStp = wStamp;
        const wqPad = half + 4;
        const wfx0 = (x - wqPad) * wInv;
        const wfx1 = (x + wqPad) * wInv;
        const wfy0 = (y - wqPad) * wInv;
        const wfy1 = (y + wqPad) * wInv;
        const wc0 = wfx0 <= 0 ? 0 : wfx0 >= wMaxC ? wMaxC : wfx0 | 0;
        const wc1 = wfx1 <= 0 ? 0 : wfx1 >= wMaxC ? wMaxC : wfx1 | 0;
        const wr0 = wfy0 <= 0 ? 0 : wfy0 >= wMaxR ? wMaxR : wfy0 | 0;
        const wr1 = wfy1 <= 0 ? 0 : wfy1 >= wMaxR ? wMaxR : wfy1 | 0;
        for (let gr = wr0; gr <= wr1; gr += 1) {
          const off = gr * wCols;
          for (let gc = wc0; gc <= wc1; gc += 1) {
            const bucket = wCells[off + gc];
            if (!bucket) continue;
            for (let bk = 0; bk < bucket.length; bk += 1) {
              const idx = bucket[bk];
              if (wVisit[idx] === curStp) continue;
              wVisit[idx] = curStp;
              const need = wsHalf[idx] + half + 3.6;
              if (x < wsMinX[idx] - need || x > wsMaxX[idx] + need || y < wsMinY[idx] - need || y > wsMaxY[idx] + need) continue;
              const wa = wsA[idx];
              const wb2 = wsB[idx];
              const dx = wb2[0] - wa[0];
              const dy = wb2[1] - wa[1];
              const l2 = dx * dx + dy * dy;
              const u = l2 > 1e-12 ? clamp(((x - wa[0]) * dx + (y - wa[1]) * dy) / l2, 0, 1) : 0;
              const wx = wa[0] + dx * u;
              const wy = wa[1] + dy * u;
              const dSq = (x - wx) * (x - wx) + (y - wy) * (y - wy);
              if (dSq >= need * need) continue;
              if (hasOwnGates && nearGateXY(ownGates, wx, wy, 7.6 * 7.6)) continue;
              return false;
            }
          }
        }
        return true;
      },
      1.0,
    );
    let k = 0;
    for (const run of runs) {
      if (polylineLength(run) < 6) continue;
      out.push({ ...st, id: k === 0 ? st.id : `${st.id}-w${k}`, points: run });
      outBoxes.push(bboxOfPts(run));
      k += 1;
    }
  }
  layout.streets = out;
  return outBoxes;
}

function enforceWallPostPass(
  layout: StreetLayoutScene,
  walls: readonly StreetWallRing[],
  outBoxes: Array<BBox4 | null>,
): void {
  const lmCutPolys: Array<{ poly: Vec2[]; box: BBox4 }> = [];
  let lmMinX = Infinity;
  let lmMinY = Infinity;
  let lmMaxX = -Infinity;
  let lmMaxY = -Infinity;
  for (const lm of layout.landmarks ?? []) {
    const fpOpen = stripClosingDuplicate(lm.footprint);
    if (fpOpen.length >= 3) {
      const box = bboxOfPts(fpOpen);
      lmCutPolys.push({ poly: fpOpen, box });
      if (box.minX < lmMinX) lmMinX = box.minX;
      if (box.minY < lmMinY) lmMinY = box.minY;
      if (box.maxX > lmMaxX) lmMaxX = box.maxX;
      if (box.maxY > lmMaxY) lmMaxY = box.maxY;
    }
  }
  if (lmCutPolys.length > 0) {
    let curStreets = layout.streets;
    let curBoxes = outBoxes;
    const buildLmCands = (): number[] => {
      const cands: number[] = [];
      for (let si = 0; si < curStreets.length; si += 1) {
        const sb = curBoxes[si];
        if (!sb) continue;
        const pad = curStreets[si].width * 0.5 + 4.5;
        if (sb.maxX + pad < lmMinX || sb.minX - pad > lmMaxX || sb.maxY + pad < lmMinY || sb.minY - pad > lmMaxY) {
          continue;
        }
        cands.push(si);
      }
      return cands;
    };
    let lmCands = buildLmCands();
    for (let li = 0; li < lmCutPolys.length; li += 1) {
      const { poly, box: pb } = lmCutPolys[li];
      let anyHit = false;
      for (let ci = 0; ci < lmCands.length; ci += 1) {
        const si = lmCands[ci];
        const sb = curBoxes[si];
        if (!sb) continue;
        const st = curStreets[si];
        const need = st.width * 0.5 + 3.5;
        if (sb.maxX + need + 1 < pb.minX || sb.minX - need - 1 > pb.maxX || sb.maxY + need + 1 < pb.minY || sb.minY - need - 1 > pb.maxY) {
          continue;
        }
        if (polyPolylineCloserThan(poly, st.points, need)) {
          anyHit = true;
          break;
        }
      }
      if (anyHit) {
        cutStreetsAroundPolygon(layout, poly, 3.5);
        curStreets = layout.streets;
        curBoxes = curStreets.map((st) => (!st.elevated && st.points.length >= 2 ? bboxOfPts(st.points) : null));
        lmCands = buildLmCands();
      }
    }
  }
  clearStreetsAroundMonumentalBalconies(layout);

  finalizeWallRoadAndLabels(layout);
  sanitizeStreetHairpins(layout.streets);
  pruneOrphanRoadFragments(layout);
  let needsFinalBridgeSeat = false;
  for (let seatRound = 0; seatRound < 2; seatRound += 1) {
    const artBoxes = seatUnseatedArterialTermini(layout);
    const canalBoxes = seatCanalBridgeAbutments(layout);
    const riverBoxes = seatRiverBridgeInlandApproaches(layout);
    if (artBoxes.length === 0 && canalBoxes.length === 0 && riverBoxes.length === 0) {
      needsFinalBridgeSeat = false;
      break;
    }
    sanitizeStreetHairpins(layout.streets);
    const dirty: BBox4[] = [...artBoxes, ...canalBoxes, ...riverBoxes];
    pruneOrphanRoadFragments(layout, dirty);
    needsFinalBridgeSeat = true;
  }
  if (needsFinalBridgeSeat) {
    const finalBoxes = seatRiverBridgeInlandApproaches(layout);
    if (finalBoxes.length > 0) sanitizeStreetHairpins(layout.streets);
  }
  const checkGates: StreetWallGate[] = [];
  let gMinX = Infinity;
  let gMinY = Infinity;
  let gMaxX = -Infinity;
  let gMaxY = -Infinity;
  for (const w of walls) {
    for (const g of w.gates) {
      if (g.anchorId) continue;
      checkGates.push(g);
      const gx = g.position[0];
      const gy = g.position[1];
      if (gx < gMinX) gMinX = gx;
      if (gx > gMaxX) gMaxX = gx;
      if (gy < gMinY) gMinY = gy;
      if (gy > gMaxY) gMaxY = gy;
    }
  }
  const gateHasRoad = new Uint8Array(checkGates.length);
  let remainingGates = checkGates.length;
  if (remainingGates > 0) {
    const uMinX = gMinX - 7.5;
    const uMaxX = gMaxX + 7.5;
    const uMinY = gMinY - 7.5;
    const uMaxY = gMaxY + 7.5;
    for (let si = 0; si < layout.streets.length && remainingGates > 0; si += 1) {
      const pts = layout.streets[si].points;
      if (pts.length < 2) continue;
      let sMinX = pts[0][0];
      let sMaxX = sMinX;
      let sMinY = pts[0][1];
      let sMaxY = sMinY;
      for (let pi = 1; pi < pts.length; pi += 1) {
        const px = pts[pi][0];
        const py = pts[pi][1];
        if (px < sMinX) sMinX = px;
        else if (px > sMaxX) sMaxX = px;
        if (py < sMinY) sMinY = py;
        else if (py > sMaxY) sMaxY = py;
      }
      if (sMaxX < uMinX || sMinX > uMaxX || sMaxY < uMinY || sMinY > uMaxY) continue;
      for (let gi = 0; gi < checkGates.length; gi += 1) {
        if (gateHasRoad[gi]) continue;
        const gx = checkGates[gi].position[0];
        const gy = checkGates[gi].position[1];
        if (gx < sMinX - 7.5 || gx > sMaxX + 7.5 || gy < sMinY - 7.5 || gy > sMaxY + 7.5) continue;
        if (polylineWithinDist(gx, gy, pts, 7.5)) {
          gateHasRoad[gi] = 1;
          remainingGates -= 1;
          if (remainingGates === 0) break;
        }
      }
    }
  }
  let gateCursor = 0;
  for (const w of walls) {
    const kept: StreetWallGate[] = [];
    for (let gi = 0; gi < w.gates.length; gi += 1) {
      const g = w.gates[gi];
      if (g.anchorId) {
        kept.push(g);
      } else {
        if (gateHasRoad[gateCursor]) kept.push(g);
        gateCursor += 1;
      }
    }
    w.gates = kept;
    if (w.bastions && w.bastions.length > 0) {
      w.bastions = w.bastions.filter(
        (b) =>
          !w.gates.some((g) => dist(b, g.position) < 20) &&
          !(w.watergateTowers ?? []).some((t) => dist(b, t) < 18),
      );
    }
  }
}

function enforceWallRoadContract(layout: StreetLayoutScene): void {
  const isUnderworld = layout.tierMeta?.role === 'underworld' || (layout.tierMeta?.zIndex ?? 0) < 0;
  if (layout.style === 'rural_village' || isUnderworld) {
    sanitizeStreetHairpins(layout.streets);
    return;
  }
  ensureZeroBareWaterCrossings(layout);
  const walls = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  if (walls.length === 0) {
    sanitizeStreetHairpins(layout.streets);
    pruneOrphanRoadFragments(layout);
    seatRiverBridgeInlandApproaches(layout);
    sanitizeStreetHairpins(layout.streets);
    return;
  }
  const isOrth = layout.morphology === 'imperial_grid';
  const MIN_GATE_GAP = 28.5;

  for (const w of walls) {
    if (!w.segments || w.segments.length === 0) {
      const open = stripClosingDuplicate(w.outerRing);
      let bestI = 0;
      let bestD = -1;
      for (let i = 0; i < open.length; i += 1) {
        let d = Infinity;
        for (const g of w.gates) d = Math.min(d, dist(open[i], g.position));
        if (d > bestD) {
          bestD = d;
          bestI = i;
        }
      }
      const rot: Vec2[] = [...open.slice(bestI), ...open.slice(0, bestI), open[bestI]];
      w.segments = [rot.map(roundPt)];
    }
  }

  let maxX: number = DEFAULT_COORDINATE_WIDTH;
  let maxY: number = DEFAULT_COORDINATE_HEIGHT;
  for (const w of walls) {
    for (const line of w.segments ?? []) {
      for (const p of line) {
        if (p[0] > maxX) maxX = p[0];
        if (p[1] > maxY) maxY = p[1];
      }
    }
  }

  const streetBoxes: Array<BBox4 | null> = [];
  for (let si = 0; si < layout.streets.length; si += 1) {
    const pts = layout.streets[si].points;
    streetBoxes.push(pts.length >= 2 ? bboxOfPts(pts) : null);
  }
  const wallBands: EnforceWallBand[] = [];
  for (let ri = 0; ri < walls.length; ri += 1) {
    const w = walls[ri];
    const wOpen = stripClosingDuplicate(w.outerRing);
    const ringCenter = polygonCentroid(wOpen);
    const wBox = bboxOfPts(wOpen);
    const wh = w.thickness * 0.5;
    let inSafeRadSq = -1;
    let safeTrimR = -1;
    if (wOpen.length >= 16 && pointInOpenPolyXY(ringCenter[0], ringCenter[1], wOpen)) {
      const minR = minDistToOpenRing(ringCenter[0], ringCenter[1], wOpen);
      const inR = minR - 10;
      if (inR > 0) inSafeRadSq = inR * inR;
      const trimR = minR - wh - 3.6;
      if (trimR > 20) safeTrimR = trimR;
    }
    wallBands.push({ w, ri, wBox, cx: ringCenter[0], cy: ringCenter[1], wh, inSafeRadSq, safeTrimR, wTowers: w.watergateTowers ?? [] });
  }

  const { traversingByStreet, allGatePts } = enforceWallGatePass(layout, walls, wallBands, streetBoxes, maxX, maxY, isOrth, MIN_GATE_GAP);
  const outBoxes = enforceWallRoadTrimPass(layout, walls, wallBands, streetBoxes, traversingByStreet, allGatePts, maxX, maxY);
  enforceWallPostPass(layout, walls, outBoxes);
}

/* -------------------------------------------------------------------------- */
/* 9. Step 6 — 6-Archetype Megacity Architecture + Poisson Clustered Ecology  */
/* -------------------------------------------------------------------------- */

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
    spec: { kind: 'residential', wMin: 9.5, wMax: 10.3, dMin: 15.0, dMax: 17.8 },
    altSpec: { kind: 'residential', wMin: 9.4, wMax: 10.1, dMin: 13.6, dMax: 16.4 },
    blockInset: 0.04,
    minGap: 0.03,
    gapLo: 0.02,
    gapHi: 0.05,
    frontOffLo: 0.0,
    frontOffHi: 0.02,
    maxInnerRings: 1,
    targetCoverage: 0.96,
    allowCornerL: 0.0,
    skewJitter: 0.025,
    tier3Prob: 0.0,
    tier2Prob: 0.14,
  }),
  noble_wealthy: makeZoneProfile({
    spec: { kind: 'core', wMin: 34.0, wMax: 48.0, dMin: 26.5, dMax: 36.5 },
    altSpec: { kind: 'residential', wMin: 28.0, wMax: 40.0, dMin: 24.5, dMax: 33.5 },
    blockInset: 0.65,
    minGap: 0.85,
    gapLo: 0.9,
    gapHi: 1.8,
    frontOffLo: 0.2,
    frontOffHi: 0.65,
    maxInnerRings: 0,
    targetCoverage: 0.38,
    allowCornerL: 0.0,
    skewJitter: 0.0,
    tier3Prob: 0.50,
    tier2Prob: 0.95,
  }),
  commercial_bustling: makeZoneProfile({
    spec: { kind: 'commercial', wMin: 13.4, wMax: 14.2, dMin: 22.0, dMax: 27.6 },
    altSpec: { kind: 'commercial', wMin: 13.2, wMax: 14.0, dMin: 20.8, dMax: 25.5 },
    blockInset: 0.08,
    minGap: 0.04,
    gapLo: 0.03,
    gapHi: 0.07,
    frontOffLo: 0.0,
    frontOffHi: 0.03,
    maxInnerRings: 1,
    targetCoverage: 0.90,
    allowCornerL: 0.14,
    skewJitter: 0.0,
    tier3Prob: 0.26,
    tier2Prob: 0.84,
  }),
  royal_civic: makeZoneProfile({
    spec: { kind: 'core', wMin: 11.4, wMax: 13.6, dMin: 21.0, dMax: 27.0 },
    altSpec: { kind: 'core', wMin: 11.0, wMax: 13.0, dMin: 19.0, dMax: 24.0 },
    blockInset: 0.08,
    minGap: 0.04,
    gapLo: 0.03,
    gapHi: 0.07,
    frontOffLo: 0.01,
    frontOffHi: 0.03,
    maxInnerRings: 1,
    targetCoverage: 0.92,
    allowCornerL: 0.16,
    skewJitter: 0.0,
    tier3Prob: 0.58,
    tier2Prob: 0.95,
  }),
  workshop_harbor: makeZoneProfile({
    spec: { kind: 'workshop', wMin: 14.5, wMax: 15.5, dMin: 24.8, dMax: 31.8 },
    altSpec: { kind: 'dock', wMin: 14.2, wMax: 15.1, dMin: 23.4, dMax: 29.4 },
    blockInset: 0.10,
    minGap: 0.06,
    gapLo: 0.05,
    gapHi: 0.14,
    frontOffLo: 0.01,
    frontOffHi: 0.05,
    maxInnerRings: 1,
    targetCoverage: 0.70,
    allowCornerL: 0.12,
    skewJitter: 0.0,
    tier3Prob: 0.06,
    tier2Prob: 0.45,
  }),
  residential_middle: makeZoneProfile({
    spec: { kind: 'residential', wMin: 11.4, wMax: 12.0, dMin: 18.0, dMax: 21.8 },
    altSpec: { kind: 'residential', wMin: 11.2, wMax: 11.8, dMin: 16.8, dMax: 20.4 },
    blockInset: 0.09,
    minGap: 0.04,
    gapLo: 0.04,
    gapHi: 0.10,
    frontOffLo: 0.01,
    frontOffHi: 0.05,
    maxInnerRings: 1,
    targetCoverage: 0.76,
    allowCornerL: 0.10,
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

interface BuildingCtx {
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

const buildingCtxCache = new WeakMap<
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
  const sig = `${layout.streets.length}|${layout.walls?.length ?? 0}|${layout.landmarks?.length ?? 0}|${layout.verticalLinks?.length ?? 0}|${layout.waterFeatures.length}|${layout.blocks.length}|${mpu}`;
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
  // Reserve clear landing plazas around EVERY vertical link (stairs/ramps/lifts) so ZERO ordinary buildings ever bury a vertical link!
  for (const vl of layout.verticalLinks ?? []) {
    const oct: Vec2[] = [];
    const r = 10.5;
    for (let oi = 0; oi < 8; oi += 1) {
      const a = (oi / 8) * Math.PI * 2;
      oct.push([vl.position[0] + Math.cos(a) * r, vl.position[1] + Math.sin(a) * r]);
    }
    landmarks.push({ open: oct, box: bboxOfPts(oct) });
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
  let hasNonAabb = false;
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

  // Compact Phase 17 imperial wards use 1x1 perimeter-enclosed siheyuan (2x1 / 1x2 only when span >= 108m — ZERO buried interior cells!)
  const minCellW = isNoble ? bW * 0.95 : 106 / mpu;
  const minCellH = isNoble ? bH * 0.95 : 106 / mpu;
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
      hasNonAabb = true;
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
    void hasNonAabb;
    placedLen += 1;
    const closedPoly: Vec2[] = [];
    for (let i = 0; i < nPoly; i += 1) {
      closedPoly.push([r2(poly[i][0]), r2(poly[i][1])]);
    }
    closedPoly.push(closedPoly[0]);
    out.push({
      id: `${idPrefix}-${blk.id}-${out.length}`,
      polygon: closedPoly,
      kind,
      roofColor: palette[rng.nextInt(0, palette.length - 1)],
      heightTier,
      ringRole: role,
      ridgeAngle: r2(normalizeAngle(ridge)),
      zoneArchetype: zone,
    });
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
  ): boolean => {
    sQuad[0][0] = x0;
    sQuad[0][1] = y0;
    sQuad[1][0] = x1;
    sQuad[1][1] = y0;
    sQuad[2][0] = x1;
    sQuad[2][1] = y1;
    sQuad[3][0] = x0;
    sQuad[3][1] = y1;
    return commit(sQuad, kind, ridge, tier, false, true, true);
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

      const isInnerSiheyuan = dn < 0.56;
      const isOuterSiheyuan = dn >= 0.58;
      const dBase = isNoble
        ? 31.0 / mpu
        : isRoyal
          ? 25.0 / mpu
          : zone === 'commercial_bustling'
            ? (isInnerSiheyuan ? 26.2 : isOuterSiheyuan ? 24.0 : 25.0) / mpu
            : (isInnerSiheyuan ? 19.6 : isOuterSiheyuan ? 18.2 : 18.4) / mpu;
      const dMaxRatio = isNoble
        ? 0.38
        : zone === 'residential_middle'
          ? isInnerSiheyuan
            ? 0.32
            : isOuterSiheyuan
              ? 0.258
              : 0.268
          : isInnerSiheyuan
            ? 0.44
            : isOuterSiheyuan
              ? 0.37
              : 0.42;
      const minDepth = Math.max(1.4, (isNoble ? 24.5 : zone === 'commercial_bustling' ? 17.5 : 15.2) / mpu);
      const dMaxCap = isNoble ? 8.2 : 8.0;
      const dN = clamp(rng.range(dBase * 0.94, dBase * 1.12), minDepth, Math.min(cellH * dMaxRatio, dMaxCap));
      const dS = clamp(rng.range(dBase * 0.88, dBase * 1.04), minDepth, Math.min(cellH * dMaxRatio, 7.6));
      const dE = clamp(rng.range(dBase * 0.90, dBase * 1.06), minDepth, Math.min(cellW * dMaxRatio, 7.6));
      const dW = clamp(rng.range(dBase * 0.90, dBase * 1.06), minDepth, Math.min(cellW * dMaxRatio, 7.6));
      const includeSouthWing = isNoble
        ? rng.chance(0.25)
        : isOuterSiheyuan && zone === 'residential_middle'
          ? rng.chance(0.56)
          : true;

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
const EMPTY_POLY: Vec2[] = (() => {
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
  const q2 = packScratchQuad[2];
  const q3 = packScratchQuad[3];
  const p0: Vec2 = [Math.round(q0[0] * 100) / 100, Math.round(q0[1] * 100) / 100];
  const closedPoly: Vec2[] = [
    p0,
    [Math.round(q1[0] * 100) / 100, Math.round(q1[1] * 100) / 100],
    [Math.round(q2[0] * 100) / 100, Math.round(q2[1] * 100) / 100],
    [Math.round(q3[0] * 100) / 100, Math.round(q3[1] * 100) / 100],
    p0,
  ];
  const palette = st.palette;
  const rng = st.rng;
  const roofColor = palette[rng.nextInt(0, palette.length - 1)];
  let heightTier: 1 | 2 | 3 = 1;
  if (!st.isSuburb) {
    const prof = st.prof;
    const u = rng.next();
    if (kind === 'core' && u < prof.tier3Prob + 0.15) heightTier = 3;
    else if (u < prof.tier3Prob) heightTier = 3;
    else if (u < prof.tier2Prob) heightTier = 2;
  }
  st.out.push({
    id: `${st.idPrefix}-${st.blkId}-${st.out.length}`,
    polygon: closedPoly,
    kind,
    roofColor,
    heightTier,
    ringRole: st.role,
    ridgeAngle: ridgeR2,
    zoneArchetype: st.zone,
  });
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
    if (minE * st.mpu < 5.0 || maxE / Math.max(1e-4, minE) > 3.75) return false;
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
      if (minE * st.mpu < 5.0 || maxE / Math.max(1e-4, minE) > 3.75) return false;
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
  st.out.push({
    id: `${st.idPrefix}-${st.blkId}-${st.out.length}`,
    polygon: closedPoly,
    kind,
    roofColor: palette[st.rng.nextInt(0, palette.length - 1)],
    heightTier: pickPackHeightTier(st.isSuburb, st.prof, st.rng, kind),
    ringRole: st.role,
    ridgeAngle: r2(normalizeAngle(ridge)),
    zoneArchetype: st.zone,
  });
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
      const ridgeR2 = ww >= dd * 0.92 ? edgeRidge0 : edgeRidge1;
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
  if (st.fcConvex) {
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
      const ridgeR2 = ww >= dd * 0.92 ? edgeRidge0 : edgeRidge1;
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
  const failStepFactor = isSlum ? 0.32 : 0.42;
  const failStepMin = isSlum ? 0.45 : 0.60;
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
                  const ridgeR2 = ww >= dd * 0.92 ? edgeRidge0 : edgeRidge1;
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
    if (st.coveredArea / st.blockArea >= 0.41) break;
    const [su, sv] = slots[si];
    const cx = su * cs - sv * sn;
    const cy = su * sn + sv * cs;
    if (!pointInPolyCache(cx, cy, Fc)) continue;
    const orientFlip = rng.chance(0.5) ? 0 : Math.PI;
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
  if (qAlong1 <= 0.35 || qAlong1 >= L1 - 0.5 || qAlong2 <= 0.35 || qAlong2 >= L2 - 0.5) return;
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
    prof.spec.dMin * (zone === 'slum_tenement' ? 0.80 : 0.96) * depthScale * invMpu +
    st.minGap +
    (zone === 'slum_tenement' ? 0.02 : 0.08);
  const minRowDU =
    (zone === 'slum_tenement'
      ? 10.2
      : Math.max(5.4, prof.altSpec.dMin * (dn < 0.48 ? 0.88 : depthScale * 0.92))) * invMpu;
  const minInnerSpan = stripInsetU * 2 + Math.min(minRowDU, prof.spec.wMin * invMpu * 0.78);
  const maxRowDU = prof.spec.dMax * depthScale * invMpu;
  const pass3MaxFactor = zone === 'slum_tenement' ? 1.34 : 1.32;
  const pass3MaxW = Math.max(prof.spec.wMax, prof.altSpec.wMax) * 1.06 * invMpu;
  const pass3MaxReach = pass3MaxFactor * Math.sqrt(pass3MaxW * pass3MaxW + maxRowDU * maxRowDU) + 0.05;
  if (
    !(
      (localUrbanRoads.length === 0 ||
        st.blockMinEdgeRoadD === Infinity ||
        st.blockMinEdgeRoadD + stripInsetU + minRowDU * 0.5 <= pass3MaxReach) &&
      Fc.maxX - Fc.minX > minInnerSpan &&
      Fc.maxY - Fc.minY > minInnerSpan
    )
  ) {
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
  let innerFrontPossible = localUrbanRoads.length === 0;
  if (!innerFrontPossible) {
    const inN = inner.length;
    let inMinX = inner[0][0];
    let inMaxX = inMinX;
    let inMinY = inner[0][1];
    let inMaxY = inMinY;
    for (let k = 1; k < inN; k += 1) {
      const ix = inner[k][0];
      const iy = inner[k][1];
      if (ix < inMinX) inMinX = ix;
      else if (ix > inMaxX) inMaxX = ix;
      if (iy < inMinY) inMinY = iy;
      else if (iy > inMaxY) inMaxY = iy;
    }
    const halfMinD = minRowDU * 0.5;
    for (let ri = 0; ri < localUrbanRoads.length && !innerFrontPossible; ri += 1) {
      const r = localUrbanRoads[ri];
      const maxEaveForR =
        zone === 'slum_tenement'
          ? Math.sqrt(pass3MaxW * pass3MaxW + maxRowDU * maxRowDU)
          : pass3MaxW * Math.abs(sn * r.tx - cs * r.ty) + maxRowDU * Math.abs(cs * r.tx + sn * r.ty);
      const allowBoundaryD = pass3MaxFactor * maxEaveForR - halfMinD + 0.05;
      if (allowBoundaryD < 0) continue;
      const lim = allowBoundaryD + r.halfW;
      if (inMaxX + lim < r.minX || inMinX - lim > r.maxX || inMaxY + lim < r.minY || inMinY - lim > r.maxY) {
        continue;
      }
      const limSq = lim * lim;
      for (let k = 0; k < inN; k += 1) {
        const a = inner[k];
        const b = inner[k + 1 < inN ? k + 1 : 0];
        if (segSegDistSqXY(a[0], a[1], b[0], b[1], r.ax, r.ay, r.bx, r.by) <= limSq) {
          innerFrontPossible = true;
          break;
        }
      }
    }
  }
  if (!innerFrontPossible) return;
  const rowGapU =
    zone === 'slum_tenement'
      ? 0.10
      : zone === 'workshop_harbor'
        ? 8.0 * invMpu
        : isOuterRes
          ? 0.46
          : 0.20;
  const colGapU =
    zone === 'slum_tenement'
      ? 0.09
      : zone === 'workshop_harbor'
        ? 0.34
        : isOuterRes
          ? 0.24
          : 0.14;
  const pass3CheckLimit = zone === 'slum_tenement' ? -1 : perimCount;
  const hgIn = st.minGap * 0.5;
  let v = vMin + 0.06;
  let rowGuard = 0;
  let lightCourtsLeft =
    zone === 'slum_tenement' || dn < 0.45 ? 0 : innerArea >= 140 ? (isOuterRes ? 2 : 1) : 0;
  const rN = rotIn.length;
  while (v + minRowDU <= vMax - 0.05 && out.length < effCap && st.coveredArea / blockArea < targetCov && rowGuard < 26) {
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
      if (packGeneralCommit(st, packScratchQuad, spec.kind, ridge, true, pass3CheckLimit, kw, kd, true, hasSk ? 0 : cs, hasSk ? 0 : sn)) {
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
): StreetBuildingFootprint[] {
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

  const isOuterRes = !isSuburb && zone === 'residential_middle' && dn >= 0.56;
  const inset = isSuburb
    ? 2.2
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
      ? Math.max(0.85, Math.min(1.8, 4.5 * invMpu))
      : isOuterRes
        ? 0.12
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

  const gapLo = isSuburb ? 2.2 : isOuterRes ? 0.14 : dn < 0.48 ? 0.06 : prof.gapLo;
  const gapHi = isSuburb ? 5.2 : isOuterRes ? 0.30 : dn < 0.48 ? 0.12 : prof.gapHi;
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
      ? clamp(0.56 - (dn - 0.52) * 0.09, 0.48, 0.56)
      : zone === 'commercial_bustling'
        ? dn < 0.48
          ? 0.94
          : 0.86
        : zone === 'workshop_harbor'
          ? dn < 0.48
            ? 0.76
            : 0.64
          : zone === 'royal_civic'
            ? mpu >= 4.5
              ? 0.55
              : 0.92
            : zone === 'residential_middle'
              ? dn < 0.50
                ? isGrandRes
                  ? 0.62
                  : 0.69
                : isGrandRes
                  ? 0.58
                  : 0.60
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
  st.out = out;
  st.placedLen = 0;
  st.coveredArea = 0;
  st.blockArea = blockArea;
  st.effCap = effCap;
  st.cap = cap;
  st.idPrefix = idPrefix;
  st.minGap = MIN_GAP;
  st.gapLo = gapLo;
  st.gapHi = gapHi;
  st.depthScale = depthScale;
  st.targetCov = targetCov;
  st.blockMinEdgeRoadD = Infinity;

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

  // 3. Organic staggered chord-clipped interior infill
  if (!isSuburb && !hasCourt && out.length < effCap && st.coveredArea / blockArea < targetCov) {
    packInteriorInfill(st, F, order);
  }

  // 5. Never leave a dry urban parcel hollow
  if (out.length === 0 && !isSuburb) {
    packHollowFallback(st, order);
  }
  return out;
}

function isFillableKind(kind: StreetBlockKind): boolean {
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

/**
 * 100% Poisson-disk / polar organic clustered trees (ZERO military-parade Cartesian grid rows!):
 * - Emits `clusterId` on every organic cluster of 3–9 varied-radius touching/overlapping trees.
 * - Lush private estate clusters inside `noble_wealthy` blocks & parks/gardens.
 * - STRICTLY 0 trees inside or touching ANY `slum_tenement` block!
 * - Exact keep-out against water, walls, roads, buildings, and landmarks.
 */
interface TreeStructObs {
  open: Vec2[];
  box: BBox4;
  margin: number;
}

interface TreeRoadObs {
  a: Vec2;
  b: Vec2;
  half: number;
  rawHalf?: number;
  box: BBox4;
}

interface TreePlaceState {
  width: number;
  height: number;
  maxTrees: number;
  trees: StreetTreeDot[];
  rng: Prng;
  waterCaches: readonly PolyCache[];
  wtrMinX: number;
  wtrMinY: number;
  wtrMaxX: number;
  wtrMaxY: number;
  wallSegCaches: readonly WallSegCache[];
  wallMinX: number;
  wallMinY: number;
  wallMaxX: number;
  wallMaxY: number;
  slumCaches: Array<{ open: Vec2[]; minX: number; minY: number; maxX: number; maxY: number }>;
  slumGrid: FlatSpatialGrid<number>;
  slumVisit: Int32Array;
  slMinX: number;
  slMinY: number;
  slMaxX: number;
  slMaxY: number;
  structObs: TreeStructObs[];
  structGrid: FlatSpatialGrid<number>;
  structVisit: Int32Array;
  stMinX: number;
  stMinY: number;
  stMaxX: number;
  stMaxY: number;
  roadObs: ReadonlyArray<TreeRoadObs>;
  roadGrid: FlatSpatialGrid<number>;
  roadVisit: Int32Array;
  sharedStamp: { v: number } | null;
  treeGrid: FlatSpatialGrid<number>;
  stamp: number;
  clusterSeq: number;
}

function treeIsPosClean(
  s: TreePlaceState,
  px: number,
  py: number,
  rad: number,
  waterMargin: number,
  insideCache: PolyCache | null,
  checkSlums: boolean,
  checkWater = true,
  checkWalls = true,
  localStructs?: ReadonlyArray<TreeStructObs> | null,
  localRoads?: ReadonlyArray<TreeRoadObs> | null,
): boolean {
  if (px < 6 || px > s.width - 6 || py < 6 || py > s.height - 6) return false;
  if (insideCache && !pointInPolyCache(px, py, insideCache)) return false;

  const tGrid = s.treeGrid;
  const trInv = tGrid.invCell;
  const trCols = tGrid.cols;
  const trMaxC = trCols - 1;
  const trMaxR = tGrid.rows - 1;
  const trCells = tGrid.cells;
  const trees = s.trees;
  const tPad = rad * 2;
  const tfx0 = (px - tPad) * trInv;
  const tfx1 = (px + tPad) * trInv;
  const tfy0 = (py - tPad) * trInv;
  const tfy1 = (py + tPad) * trInv;
  const tgc0 = tfx0 <= 0 ? 0 : tfx0 >= trMaxC ? trMaxC : tfx0 | 0;
  const tgc1 = tfx1 <= 0 ? 0 : tfx1 >= trMaxC ? trMaxC : tfx1 | 0;
  const tgr0 = tfy0 <= 0 ? 0 : tfy0 >= trMaxR ? trMaxR : tfy0 | 0;
  const tgr1 = tfy1 <= 0 ? 0 : tfy1 >= trMaxR ? trMaxR : tfy1 | 0;
  for (let gr = tgr0; gr <= tgr1; gr += 1) {
    const rowOff = gr * trCols;
    for (let gc = tgc0; gc <= tgc1; gc += 1) {
      const bucket = trCells[rowOff + gc];
      if (!bucket) continue;
      for (let bi = 0; bi < bucket.length; bi += 1) {
        const other = trees[bucket[bi]];
        const minD = (rad + other.radius) * 0.58;
        const dx = px - other.position[0];
        const dy = py - other.position[1];
        if (dx * dx + dy * dy < minD * minD) return false;
      }
    }
  }

  if (
    checkSlums &&
    s.slumCaches.length > 0 &&
    px >= s.slMinX - 2 &&
    px <= s.slMaxX + 2 &&
    py >= s.slMinY - 2 &&
    py <= s.slMaxY + 2
  ) {
    const slGrid = s.slumGrid;
    const slInv = slGrid.invCell;
    const slCols = slGrid.cols;
    const slMaxC = slCols - 1;
    const slMaxR = slGrid.rows - 1;
    const slCells = slGrid.cells;
    const slumVisit = s.slumVisit;
    const slumCaches = s.slumCaches;
    const fx0 = (px - 2) * slInv;
    const fx1 = (px + 2) * slInv;
    const fy0 = (py - 2) * slInv;
    const fy1 = (py + 2) * slInv;
    const gc0 = fx0 <= 0 ? 0 : fx0 >= slMaxC ? slMaxC : fx0 | 0;
    const gc1 = fx1 <= 0 ? 0 : fx1 >= slMaxC ? slMaxC : fx1 | 0;
    const gr0 = fy0 <= 0 ? 0 : fy0 >= slMaxR ? slMaxR : fy0 | 0;
    const gr1 = fy1 <= 0 ? 0 : fy1 >= slMaxR ? slMaxR : fy1 | 0;
    const multiS = gc0 !== gc1 || gr0 !== gr1;
    let sCur = 0;
    if (multiS) {
      s.stamp += 1;
      sCur = s.stamp;
    }
    for (let gr = gr0; gr <= gr1; gr += 1) {
      const rowOff = gr * slCols;
      for (let gc = gc0; gc <= gc1; gc += 1) {
        const bucket = slCells[rowOff + gc];
        if (!bucket) continue;
        for (let bi = 0; bi < bucket.length; bi += 1) {
          const sIdx = bucket[bi];
          if (multiS) {
            if (slumVisit[sIdx] === sCur) continue;
            slumVisit[sIdx] = sCur;
          }
          const sc = slumCaches[sIdx];
          if (px < sc.minX - 2 || px > sc.maxX + 2 || py < sc.minY - 2 || py > sc.maxY + 2) continue;
          if (pointInOpenPolyXY(px, py, sc.open) || openRingWithinDist(px, py, sc.open, 1.2)) return false;
        }
      }
    }
  }
  if (
    checkWater &&
    s.waterCaches.length > 0 &&
    px + waterMargin >= s.wtrMinX &&
    px - waterMargin <= s.wtrMaxX &&
    py + waterMargin >= s.wtrMinY &&
    py - waterMargin <= s.wtrMaxY &&
    pointInAnyWater(px, py, s.waterCaches, waterMargin)
  ) {
    return false;
  }
  if (
    checkWalls &&
    s.wallSegCaches.length > 0 &&
    px + 3.6 >= s.wallMinX &&
    px - 3.6 <= s.wallMaxX &&
    py + 3.6 >= s.wallMinY &&
    py - 3.6 <= s.wallMaxY &&
    pointNearWallBuffer(px, py, s.wallSegCaches, 3.6)
  ) {
    return false;
  }

  const rNeed = rad * 0.65;
  if (localStructs !== undefined) {
    if (localStructs) {
      for (let i = 0; i < localStructs.length; i += 1) {
        const ob = localStructs[i];
        const m = ob.margin + rNeed;
        if (px < ob.box.minX - m || px > ob.box.maxX + m || py < ob.box.minY - m || py > ob.box.maxY + m) continue;
        if (pointInOpenPolyXY(px, py, ob.open) || openRingWithinDist(px, py, ob.open, m)) return false;
      }
    }
  } else if (
    s.structObs.length > 0 &&
    px >= s.stMinX - rNeed - 3 &&
    px <= s.stMaxX + rNeed + 3 &&
    py >= s.stMinY - rNeed - 3 &&
    py <= s.stMaxY + rNeed + 3
  ) {
    const stGrid = s.structGrid;
    const stInv = stGrid.invCell;
    const stCols = stGrid.cols;
    const stMaxC = stCols - 1;
    const stMaxR = stGrid.rows - 1;
    const stCells = stGrid.cells;
    const structVisit = s.structVisit;
    const structObs = s.structObs;
    const sPad = rNeed + 3;
    const fx0 = (px - sPad) * stInv;
    const fx1 = (px + sPad) * stInv;
    const fy0 = (py - sPad) * stInv;
    const fy1 = (py + sPad) * stInv;
    const gc0 = fx0 <= 0 ? 0 : fx0 >= stMaxC ? stMaxC : fx0 | 0;
    const gc1 = fx1 <= 0 ? 0 : fx1 >= stMaxC ? stMaxC : fx1 | 0;
    const gr0 = fy0 <= 0 ? 0 : fy0 >= stMaxR ? stMaxR : fy0 | 0;
    const gr1 = fy1 <= 0 ? 0 : fy1 >= stMaxR ? stMaxR : fy1 | 0;
    const multiSt = gc0 !== gc1 || gr0 !== gr1;
    let cur = 0;
    if (multiSt) {
      s.stamp += 1;
      cur = s.stamp;
    }
    for (let gr = gr0; gr <= gr1; gr += 1) {
      const rowOff = gr * stCols;
      for (let gc = gc0; gc <= gc1; gc += 1) {
        const bucket = stCells[rowOff + gc];
        if (!bucket) continue;
        for (let bi = 0; bi < bucket.length; bi += 1) {
          const idx = bucket[bi];
          if (multiSt) {
            if (structVisit[idx] === cur) continue;
            structVisit[idx] = cur;
          }
          const ob = structObs[idx];
          const m = ob.margin + rNeed;
          if (px < ob.box.minX - m || px > ob.box.maxX + m || py < ob.box.minY - m || py > ob.box.maxY + m) continue;
          if (pointInOpenPolyXY(px, py, ob.open) || openRingWithinDist(px, py, ob.open, m)) return false;
        }
      }
    }
  }
  if (localRoads !== undefined) {
    if (localRoads) {
      for (let i = 0; i < localRoads.length; i += 1) {
        const r = localRoads[i];
        const roadHalf = r.rawHalf !== undefined ? r.rawHalf + 0.9 : r.half;
        const m = roadHalf + rad * 0.45;
        if (px < r.box.minX - m || px > r.box.maxX + m || py < r.box.minY - m || py > r.box.maxY + m) continue;
        if (pointToSegDistSq(px, py, r.a[0], r.a[1], r.b[0], r.b[1]) < m * m) return false;
      }
    }
  } else if (s.roadObs.length > 0) {
    const rdGrid = s.roadGrid;
    const rdInv = rdGrid.invCell;
    const rdCols = rdGrid.cols;
    const rdMaxC = rdCols - 1;
    const rdMaxR = rdGrid.rows - 1;
    const rdCells = rdGrid.cells;
    const roadVisit = s.roadVisit;
    const roadObs = s.roadObs;
    const rPad = rad + 4;
    const fx0 = (px - rPad) * rdInv;
    const fx1 = (px + rPad) * rdInv;
    const fy0 = (py - rPad) * rdInv;
    const fy1 = (py + rPad) * rdInv;
    const gc0 = fx0 <= 0 ? 0 : fx0 >= rdMaxC ? rdMaxC : fx0 | 0;
    const gc1 = fx1 <= 0 ? 0 : fx1 >= rdMaxC ? rdMaxC : fx1 | 0;
    const gr0 = fy0 <= 0 ? 0 : fy0 >= rdMaxR ? rdMaxR : fy0 | 0;
    const gr1 = fy1 <= 0 ? 0 : fy1 >= rdMaxR ? rdMaxR : fy1 | 0;
    const multiRd = gc0 !== gc1 || gr0 !== gr1;
    let rCur = 0;
    if (multiRd) {
      rCur = s.sharedStamp ? (s.sharedStamp.v += 1) : (s.stamp += 1);
    }
    for (let gr = gr0; gr <= gr1; gr += 1) {
      const rowOff = gr * rdCols;
      for (let gc = gc0; gc <= gc1; gc += 1) {
        const bucket = rdCells[rowOff + gc];
        if (!bucket) continue;
        for (let bi = 0; bi < bucket.length; bi += 1) {
          const idx = bucket[bi];
          if (multiRd) {
            if (roadVisit[idx] === rCur) continue;
            roadVisit[idx] = rCur;
          }
          const r = roadObs[idx];
          const roadHalf = r.rawHalf !== undefined ? r.rawHalf + 0.9 : r.half;
          const m = roadHalf + rad * 0.45;
          if (px < r.box.minX - m || px > r.box.maxX + m || py < r.box.minY - m || py > r.box.maxY + m) continue;
          if (pointToSegDistSq(px, py, r.a[0], r.a[1], r.b[0], r.b[1]) < m * m) return false;
        }
      }
    }
  }
  return true;
}

function treePreCullBoxFlags(
  s: TreePlaceState,
  ic: PolyCache,
  waterMargin: number,
): {
  sl: boolean;
  wt: boolean;
  wl: boolean;
  structs: TreeStructObs[] | null;
  roads: TreeRoadObs[] | null;
} {
  let sl = false;
  if (s.slumCaches.length > 0 && !(ic.maxX + 4 < s.slMinX || ic.minX - 4 > s.slMaxX || ic.maxY + 4 < s.slMinY || ic.minY - 4 > s.slMaxY)) {
    const slGrid = s.slumGrid;
    const slInv = slGrid.invCell;
    const slCols = slGrid.cols;
    const slMaxC = slCols - 1;
    const slMaxR = slGrid.rows - 1;
    const slCells = slGrid.cells;
    const sfx0 = (ic.minX - 4) * slInv;
    const sfx1 = (ic.maxX + 4) * slInv;
    const sfy0 = (ic.minY - 4) * slInv;
    const sfy1 = (ic.maxY + 4) * slInv;
    const sgc0 = sfx0 <= 0 ? 0 : sfx0 >= slMaxC ? slMaxC : sfx0 | 0;
    const sgc1 = sfx1 <= 0 ? 0 : sfx1 >= slMaxC ? slMaxC : sfx1 | 0;
    const sgr0 = sfy0 <= 0 ? 0 : sfy0 >= slMaxR ? slMaxR : sfy0 | 0;
    const sgr1 = sfy1 <= 0 ? 0 : sfy1 >= slMaxR ? slMaxR : sfy1 | 0;
    for (let gr = sgr0; gr <= sgr1 && !sl; gr += 1) {
      const off = gr * slCols;
      for (let gc = sgc0; gc <= sgc1 && !sl; gc += 1) {
        const bucket = slCells[off + gc];
        if (!bucket) continue;
        for (let bk = 0; bk < bucket.length; bk += 1) {
          const sc = s.slumCaches[bucket[bk]];
          if (!(ic.maxX + 3 < sc.minX || ic.minX - 3 > sc.maxX || ic.maxY + 3 < sc.minY || ic.minY - 3 > sc.maxY)) {
            sl = true;
            break;
          }
        }
      }
    }
  }
  let wt = false;
  for (let wi = 0; wi < s.waterCaches.length; wi += 1) {
    if (!bboxOutsidePolyBands(ic.minX, ic.minY, ic.maxX, ic.maxY, waterMargin + 1, s.waterCaches[wi])) {
      wt = true;
      break;
    }
  }
  let wl = false;
  if (
    s.wallSegCaches.length > 0 &&
    !(ic.maxX + 4.0 < s.wallMinX || ic.minX - 4.0 > s.wallMaxX || ic.maxY + 4.0 < s.wallMinY || ic.minY - 4.0 > s.wallMaxY)
  ) {
    for (let wi = 0; wi < s.wallSegCaches.length; wi += 1) {
      const ws = s.wallSegCaches[wi];
      const pad = ws.halfBuffer + 4.0;
      if (!(ic.maxX + pad < ws.minX || ic.minX - pad > ws.maxX || ic.maxY + pad < ws.minY || ic.minY - pad > ws.maxY)) {
        wl = true;
        break;
      }
    }
  }
  let structs: TreeStructObs[] | null = null;
  if (s.structObs.length > 0 && !(ic.maxX + 6 < s.stMinX || ic.minX - 6 > s.stMaxX || ic.maxY + 6 < s.stMinY || ic.minY - 6 > s.stMaxY)) {
    s.stamp += 1;
    const stp = s.stamp;
    const stGrid = s.structGrid;
    const stInv = stGrid.invCell;
    const stCols = stGrid.cols;
    const stMaxC = stCols - 1;
    const stMaxR = stGrid.rows - 1;
    const stCells = stGrid.cells;
    const structVisit = s.structVisit;
    const structObs = s.structObs;
    const tfx0 = (ic.minX - 6) * stInv;
    const tfx1 = (ic.maxX + 6) * stInv;
    const tfy0 = (ic.minY - 6) * stInv;
    const tfy1 = (ic.maxY + 6) * stInv;
    const tgc0 = tfx0 <= 0 ? 0 : tfx0 >= stMaxC ? stMaxC : tfx0 | 0;
    const tgc1 = tfx1 <= 0 ? 0 : tfx1 >= stMaxC ? stMaxC : tfx1 | 0;
    const tgr0 = tfy0 <= 0 ? 0 : tfy0 >= stMaxR ? stMaxR : tfy0 | 0;
    const tgr1 = tfy1 <= 0 ? 0 : tfy1 >= stMaxR ? stMaxR : tfy1 | 0;
    for (let gr = tgr0; gr <= tgr1; gr += 1) {
      const off = gr * stCols;
      for (let gc = tgc0; gc <= tgc1; gc += 1) {
        const bucket = stCells[off + gc];
        if (!bucket) continue;
        for (let bk = 0; bk < bucket.length; bk += 1) {
          const idx = bucket[bk];
          if (structVisit[idx] === stp) continue;
          structVisit[idx] = stp;
          const ob = structObs[idx];
          const m = ob.margin + 3.0;
          if (ic.maxX + m < ob.box.minX || ic.minX - m > ob.box.maxX || ic.maxY + m < ob.box.minY || ic.minY - m > ob.box.maxY) {
            continue;
          }
          if (!structs) structs = [ob];
          else structs.push(ob);
        }
      }
    }
  }
  let roads: TreeRoadObs[] | null = null;
  if (s.roadObs.length > 0) {
    const rCur = s.sharedStamp ? (s.sharedStamp.v += 1) : (s.stamp += 1);
    const rdGrid = s.roadGrid;
    const rdInv = rdGrid.invCell;
    const rdCols = rdGrid.cols;
    const rdMaxC = rdCols - 1;
    const rdMaxR = rdGrid.rows - 1;
    const rdCells = rdGrid.cells;
    const roadVisit = s.roadVisit;
    const roadObs = s.roadObs;
    const fx0 = (ic.minX - 8) * rdInv;
    const fx1 = (ic.maxX + 8) * rdInv;
    const fy0 = (ic.minY - 8) * rdInv;
    const fy1 = (ic.maxY + 8) * rdInv;
    const gc0 = fx0 <= 0 ? 0 : fx0 >= rdMaxC ? rdMaxC : fx0 | 0;
    const gc1 = fx1 <= 0 ? 0 : fx1 >= rdMaxC ? rdMaxC : fx1 | 0;
    const gr0 = fy0 <= 0 ? 0 : fy0 >= rdMaxR ? rdMaxR : fy0 | 0;
    const gr1 = fy1 <= 0 ? 0 : fy1 >= rdMaxR ? rdMaxR : fy1 | 0;
    for (let gr = gr0; gr <= gr1; gr += 1) {
      const rowOff = gr * rdCols;
      for (let gc = gc0; gc <= gc1; gc += 1) {
        const bucket = rdCells[rowOff + gc];
        if (!bucket) continue;
        for (let bi = 0; bi < bucket.length; bi += 1) {
          const idx = bucket[bi];
          if (roadVisit[idx] === rCur) continue;
          roadVisit[idx] = rCur;
          const r = roadObs[idx];
          const roadHalf = r.rawHalf !== undefined ? r.rawHalf + 0.9 : r.half;
          const m = roadHalf + 2.6;
          if (ic.maxX + m < r.box.minX || ic.minX - m > r.box.maxX || ic.maxY + m < r.box.minY || ic.minY - m > r.box.maxY) {
            continue;
          }
          if (!roads) roads = [r];
          else roads.push(r);
        }
      }
    }
  }
  return { sl, wt, wl, structs, roads };
}

function treeEmitOrganicCluster(
  s: TreePlaceState,
  seedX: number,
  seedY: number,
  minCount: number,
  maxCount: number,
  rMin: number,
  rMax: number,
  kind: StreetTreeDot['kind'],
  waterMargin: number,
  insideCache: PolyCache | null,
  checkSlums: boolean,
  checkWater = true,
  checkWalls = true,
  localStructs?: ReadonlyArray<TreeStructObs> | null,
  localRoads?: ReadonlyArray<TreeRoadObs> | null,
): number {
  const trees = s.trees;
  const maxTrees = s.maxTrees;
  if (trees.length >= maxTrees) return 0;
  const rng = s.rng;
  const target = rng.nextInt(minCount, maxCount);
  const cid = `cl-${kind}-${s.clusterSeq++}`;
  const local: Array<{ x: number; y: number; r: number }> = [];

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const ang = rng.range(0, Math.PI * 2);
    const off = attempt === 0 ? rng.range(0.3, 2.2) : rng.range(1.2, 6.5);
    const ax = seedX + Math.cos(ang) * off;
    const ay = seedY + Math.sin(ang) * off;
    const ar = r2(rng.range(rMin, rMax));
    if (treeIsPosClean(s, ax, ay, ar, waterMargin, insideCache, checkSlums, checkWater, checkWalls, localStructs, localRoads)) {
      const idx = trees.length;
      trees.push({ position: roundPt([ax, ay]), radius: ar, kind, clusterId: cid });
      s.treeGrid.insert(ax - ar, ay - ar, ax + ar, ay + ar, idx);
      local.push({ x: ax, y: ay, r: ar });
      break;
    }
  }
  if (local.length === 0) return 0;

  let fails = 0;
  while (local.length < target && trees.length < maxTrees && fails < target * 2) {
    const parent = local[rng.nextInt(0, local.length - 1)];
    const candR = r2(rng.range(rMin, rMax));
    const ang = rng.range(0, Math.PI * 2);
    const step = rng.range((parent.r + candR) * 0.64, (parent.r + candR) * 1.18);
    const px = parent.x + Math.cos(ang) * step;
    const py = parent.y + Math.sin(ang) * step;
    if (treeIsPosClean(s, px, py, candR, waterMargin, insideCache, checkSlums, checkWater, checkWalls, localStructs, localRoads)) {
      const idx = trees.length;
      trees.push({ position: roundPt([px, py]), radius: candR, kind, clusterId: cid });
      s.treeGrid.insert(px - candR, py - candR, px + candR, py + candR, idx);
      local.push({ x: px, y: py, r: candR });
    } else {
      fails += 1;
    }
  }
  return local.length;
}

function buildClusteredTrees(
  width: number,
  height: number,
  boundaryRing: readonly Vec2[],
  waterCaches: readonly PolyCache[],
  wallSegCaches: readonly WallSegCache[],
  suburbZones: readonly StreetBlockZone[],
  blocks: readonly StreetBlockZone[],
  rng: Prng,
  buildings: readonly StreetBuildingFootprint[] = [],
  landmarks: readonly RenderedCityLandmark[] = [],
  streets: readonly StreetSegment[] = [],
  maxTrees = 720,
  sharedRoads?: {
    roads: BuildingCtx['roads'];
    roadGrid: FlatSpatialGrid<number>;
    visitR: Int32Array;
    stamp: { v: number };
  },
): StreetTreeDot[] {
  const trees: StreetTreeDot[] = [];
  const boundaryOpen = stripClosingDuplicate(boundaryRing);
  const boundaryBox = bboxOfPts(boundaryOpen);
  const boundaryCx = (boundaryBox.minX + boundaryBox.maxX) * 0.5;
  const boundaryCy = (boundaryBox.minY + boundaryBox.maxY) * 0.5;
  const MAX_TREES = maxTrees;

  const gw = Math.ceil(width + 64);
  const gh = Math.ceil(height + 64);

  const slumCaches: Array<{ open: Vec2[]; minX: number; minY: number; maxX: number; maxY: number }> = [];
  const slumGrid = new FlatSpatialGrid<number>(gw, gh, 48);
  for (let i = 0; i < blocks.length; i += 1) {
    const blk = blocks[i];
    if (
      blk.zoneArchetype === 'slum_tenement' ||
      blk.id === 'plaza-citadel-2f-plinth' ||
      blk.id.includes('citadel-2f-plinth')
    ) {
      const open = stripClosingDuplicate(blk.polygon);
      if (open.length >= 3) {
        const bb = bboxOfPts(open);
        const sIdx = slumCaches.length;
        slumCaches.push({ open, minX: bb.minX, minY: bb.minY, maxX: bb.maxX, maxY: bb.maxY });
        slumGrid.insert(bb.minX - 2, bb.minY - 2, bb.maxX + 2, bb.maxY + 2, sIdx);
      }
    }
  }

  const gardenBlockIds = new Set<string>();
  for (let i = 0; i < blocks.length; i += 1) {
    const blk = blocks[i];
    if (blk.zoneArchetype === 'noble_wealthy' || blk.hasCourtyardGarden || blk.kind === 'park') {
      gardenBlockIds.add(blk.id);
    }
  }
  const structObs: TreeStructObs[] = [];
  const structGrid = new FlatSpatialGrid<number>(gw, gh, 36);
  const hasGardenBlocks = gardenBlockIds.size > 0;
  for (let bi = 0; bi < buildings.length; bi += 1) {
    const b = buildings[bi];
    let isGardenBld = b.zoneArchetype === 'noble_wealthy' || b.id.startsWith('fs-');
    if (!isGardenBld && hasGardenBlocks) {
      const dash = b.id.lastIndexOf('-');
      if (dash > 3 && gardenBlockIds.has(b.id.slice(3, dash))) isGardenBld = true;
    }
    if (!isGardenBld) continue;
    const open = stripClosingDuplicate(b.polygon);
    if (open.length < 3) continue;
    const box = bboxOfPts(open);
    const idx = structObs.length;
    structObs.push({ open, box, margin: 1.0 });
    structGrid.insert(box.minX - 2, box.minY - 2, box.maxX + 2, box.maxY + 2, idx);
  }
  for (let li = 0; li < landmarks.length; li += 1) {
    const lm = landmarks[li];
    const parts = lm.wings ? [lm.footprint, ...lm.wings] : [lm.footprint];
    for (let pi = 0; pi < parts.length; pi += 1) {
      const open = stripClosingDuplicate(parts[pi]);
      if (open.length < 3) continue;
      const box = bboxOfPts(open);
      const idx = structObs.length;
      structObs.push({ open, box, margin: 2.6 });
      structGrid.insert(box.minX - 4, box.minY - 4, box.maxX + 4, box.maxY + 4, idx);
    }
  }

  let roadObs: ReadonlyArray<TreeRoadObs>;
  let roadGrid: FlatSpatialGrid<number>;
  let roadVisit: Int32Array;
  let sharedStamp: { v: number } | null = null;
  if (sharedRoads) {
    roadObs = sharedRoads.roads;
    roadGrid = sharedRoads.roadGrid;
    roadVisit = sharedRoads.visitR;
    sharedStamp = sharedRoads.stamp;
  } else {
    const localRoadObs: TreeRoadObs[] = [];
    const localRoadGrid = new FlatSpatialGrid<number>(gw, gh, 44);
    for (let si = 0; si < streets.length; si += 1) {
      const st = streets[si];
      if (st.points.length < 2) continue;
      const half = st.width * 0.5 + 0.9;
      for (let k = 1; k < st.points.length; k += 1) {
        const a = st.points[k - 1];
        const b = st.points[k];
        const box = bboxOfSeg(a, b);
        const idx = localRoadObs.length;
        localRoadObs.push({ a, b, half, rawHalf: half - 0.9, box });
        localRoadGrid.insert(box.minX - half - 1, box.minY - half - 1, box.maxX + half + 1, box.maxY + half + 1, idx);
      }
    }
    roadObs = localRoadObs;
    roadGrid = localRoadGrid;
    roadVisit = new Int32Array(Math.max(1, localRoadObs.length));
  }

  let slMinX = Infinity;
  let slMinY = Infinity;
  let slMaxX = -Infinity;
  let slMaxY = -Infinity;
  for (let i = 0; i < slumCaches.length; i += 1) {
    const sc = slumCaches[i];
    if (sc.minX < slMinX) slMinX = sc.minX;
    if (sc.maxX > slMaxX) slMaxX = sc.maxX;
    if (sc.minY < slMinY) slMinY = sc.minY;
    if (sc.maxY > slMaxY) slMaxY = sc.maxY;
  }

  let stMinX = Infinity;
  let stMinY = Infinity;
  let stMaxX = -Infinity;
  let stMaxY = -Infinity;
  for (let i = 0; i < structObs.length; i += 1) {
    const ob = structObs[i].box;
    if (ob.minX < stMinX) stMinX = ob.minX;
    if (ob.maxX > stMaxX) stMaxX = ob.maxX;
    if (ob.minY < stMinY) stMinY = ob.minY;
    if (ob.maxY > stMaxY) stMaxY = ob.maxY;
  }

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
  let wallMinX = Infinity;
  let wallMinY = Infinity;
  let wallMaxX = -Infinity;
  let wallMaxY = -Infinity;
  for (let i = 0; i < wallSegCaches.length; i += 1) {
    const ws = wallSegCaches[i];
    const hb = ws.halfBuffer;
    if (ws.minX - hb < wallMinX) wallMinX = ws.minX - hb;
    if (ws.maxX + hb > wallMaxX) wallMaxX = ws.maxX + hb;
    if (ws.minY - hb < wallMinY) wallMinY = ws.minY - hb;
    if (ws.maxY + hb > wallMaxY) wallMaxY = ws.maxY + hb;
  }

  const state: TreePlaceState = {
    width,
    height,
    maxTrees: MAX_TREES,
    trees,
    rng,
    waterCaches,
    wtrMinX,
    wtrMinY,
    wtrMaxX,
    wtrMaxY,
    wallSegCaches,
    wallMinX,
    wallMinY,
    wallMaxX,
    wallMaxY,
    slumCaches,
    slumGrid,
    slumVisit: new Int32Array(Math.max(1, slumCaches.length)),
    slMinX,
    slMinY,
    slMaxX,
    slMaxY,
    structObs,
    structGrid,
    structVisit: new Int32Array(Math.max(1, structObs.length)),
    stMinX,
    stMinY,
    stMaxX,
    stMaxY,
    roadObs,
    roadGrid,
    roadVisit,
    sharedStamp,
    treeGrid: new FlatSpatialGrid<number>(gw, gh, 16),
    stamp: 0,
    clusterSeq: 0,
  };

  const makeQuickInnerCache = (inner: Vec2[]): PolyCache => {
    if (inner.length >= 20) return buildPolyCache(inner);
    let minX = inner[0][0];
    let maxX = minX;
    let minY = inner[0][1];
    let maxY = minY;
    for (let k = 1; k < inner.length; k += 1) {
      const px = inner[k][0];
      const py = inner[k][1];
      if (px < minX) minX = px;
      else if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      else if (py > maxY) maxY = py;
    }
    return makeFlatPolyCache(inner, minX, minY, maxX, maxY, (minX + maxX) * 0.5, (minY + maxY) * 0.5, 0);
  };

  for (let bi = 0; bi < blocks.length; bi += 1) {
    if (trees.length >= MAX_TREES * 0.44) break;
    const blk = blocks[bi];
    if (blk.zoneArchetype === 'slum_tenement' || blk.kind !== 'park') continue;
    const pOpen = stripClosingDuplicate(blk.polygon);
    const inner = insetConvexPolyFast(pOpen, 1.4) ?? insetPolygonByHalfPlanes(pOpen, 1.4);
    if (inner.length < 3) continue;
    const ic = makeQuickInnerCache(inner);
    const fl = treePreCullBoxFlags(state, ic, 1.4);
    const clusters = clamp(Math.round(Math.abs(signedArea(inner)) / 180), 2, 4);
    let placedHere = 0;
    for (let c = 0; c < clusters && trees.length < MAX_TREES * 0.44; c += 1) {
      for (let t = 0; t < 5; t += 1) {
        const sx = rng.range(ic.minX + 1.2, ic.maxX - 1.2);
        const sy = rng.range(ic.minY + 1.2, ic.maxY - 1.2);
        if (!pointInPolyCache(sx, sy, ic)) continue;
        const added = treeEmitOrganicCluster(state, sx, sy, 3, 7, 1.8, 3.6, 'park', 1.4, ic, false, fl.wt, fl.wl, fl.structs, fl.roads);
        if (added > 0) {
          placedHere += added;
          break;
        }
      }
    }
    if (placedHere < 2 && trees.length < MAX_TREES * 0.44) {
      for (let t = 0; t < 6 && placedHere < 3; t += 1) {
        const sx = rng.range(ic.minX + 0.8, ic.maxX - 0.8);
        const sy = rng.range(ic.minY + 0.8, ic.maxY - 0.8);
        if (!pointInPolyCache(sx, sy, ic)) continue;
        placedHere += treeEmitOrganicCluster(state, sx, sy, 2, 4, 1.2, 2.1, 'park', 1.2, ic, false, fl.wt, fl.wl, fl.structs, fl.roads);
      }
    }
  }

  for (let bi = 0; bi < blocks.length; bi += 1) {
    if (trees.length >= MAX_TREES * 0.80) break;
    const blk = blocks[bi];
    if (blk.zoneArchetype !== 'noble_wealthy') continue;
    if (blk.kind === 'farm' || blk.kind === 'plaza' || blk.kind === 'park') continue;
    const nOpen = stripClosingDuplicate(blk.polygon);
    const inner = insetConvexPolyFast(nOpen, 0.9) ?? insetPolygonByHalfPlanes(nOpen, 0.9);
    if (inner.length < 3) continue;
    const ic = makeQuickInnerCache(inner);
    const fl = treePreCullBoxFlags(state, ic, 1.4);
    const numClusters = rng.nextInt(2, 3);
    for (let c = 0; c < numClusters && trees.length < MAX_TREES * 0.80; c += 1) {
      for (let t = 0; t < 4; t += 1) {
        const sx = rng.range(ic.minX + 1.2, ic.maxX - 1.2);
        const sy = rng.range(ic.minY + 1.2, ic.maxY - 1.2);
        if (!pointInPolyCache(sx, sy, ic)) continue;
        const added = treeEmitOrganicCluster(state, sx, sy, 2, 5, 1.5, 3.0, 'park', 1.4, ic, false, fl.wt, fl.wl, fl.structs, fl.roads);
        if (added > 0) break;
      }
    }
  }

  for (let bi = 0; bi < blocks.length; bi += 1) {
    if (trees.length >= MAX_TREES) break;
    const blk = blocks[bi];
    if (blk.zoneArchetype === 'slum_tenement') continue;
    if (blk.courtyard && blk.hasCourtyardGarden && blk.zoneArchetype !== 'noble_wealthy' && blk.kind !== 'park') {
      const cRaw = stripClosingDuplicate(blk.courtyard);
      const cInset = insetConvexPolyFast(cRaw, 1.2) ?? insetPolygonByHalfPlanes(cRaw, 1.2);
      const cc = buildPolyCache(cInset.length >= 3 ? cInset : cRaw);
      if (cc.open.length >= 3) {
        const fl = treePreCullBoxFlags(state, cc, 1.5);
        treeEmitOrganicCluster(state, cc.cx, cc.cy, 3, 5, 1.7, 3.1, 'park', 1.5, cc, false, fl.wt, fl.wl, fl.structs, fl.roads);
      }
    }
  }

  for (let pass = 0; pass < 2; pass += 1) {
    const src = pass === 0 ? blocks : suburbZones;
    for (let si = 0; si < src.length; si += 1) {
      const sub = src[si];
      if (sub.kind !== 'farm' || trees.length >= MAX_TREES) continue;
      const open = stripClosingDuplicate(sub.polygon);
      if (open.length < 3 || !rng.chance(0.46)) continue;
      const k = rng.nextInt(0, open.length - 1);
      const a = open[k];
      const b = open[(k + 1) % open.length];
      const t = rng.range(0.18, 0.82);
      const sx = a[0] + (b[0] - a[0]) * t;
      const sy = a[1] + (b[1] - a[1]) * t;
      treeEmitOrganicCluster(state, sx, sy, 3, 6, 2.6, 4.8, 'grove', 4.5, null, true);
    }
  }

  const groveCenters = 10;
  for (let g = 0; g < groveCenters && trees.length < MAX_TREES; g += 1) {
    const ang = (g / groveCenters) * Math.PI * 2 + rng.range(-0.26, 0.26);
    const gx = boundaryCx + Math.cos(ang) * ((boundaryBox.maxX - boundaryBox.minX) * 0.56 + rng.range(24, 78));
    const gy = boundaryCy + Math.sin(ang) * ((boundaryBox.maxY - boundaryBox.minY) * 0.56 + rng.range(24, 78));
    if (gx < 24 || gx > width - 24 || gy < 24 || gy > height - 24) continue;
    if (
      gx >= boundaryBox.minX &&
      gx <= boundaryBox.maxX &&
      gy >= boundaryBox.minY &&
      gy <= boundaryBox.maxY &&
      pointInOpenPolyXY(gx, gy, boundaryOpen)
    ) {
      continue;
    }
    if (pointInAnyWater(gx, gy, waterCaches, 12)) continue;
    treeEmitOrganicCluster(state, gx, gy, 5, 9, 3.2, 5.8, 'grove', 5.0, null, false);
  }

  return trees;
}

function buildMarketStalls(
  blocks: readonly StreetBlockZone[],
  mpu: number,
  rng: Prng,
  landmarks: readonly RenderedCityLandmark[] = [],
  buildings: readonly StreetBuildingFootprint[] = [],
  waterCaches: readonly PolyCache[] = [],
): StreetMarketStall[] {
  const stalls: StreetMarketStall[] = [];
  let count = 0;
  const MAX_STALLS = 96;
  // Crisp readable restrained copperplate market awning tents (4.8m–7.5m × 3.4m–4.8m, strictly in [3m, 8m]!)
  const stallWMin = mToUClamped(4.8, mpu, 0.96, 2.8);
  const stallWMax = mToUClamped(7.5, mpu, 1.48, 3.6);
  const stallHMin = mToUClamped(3.4, mpu, 0.72, 2.0);
  const stallHMax = mToUClamped(4.8, mpu, 1.02, 2.5);

  // Prioritize open stone-paved commercial market plazas, then other open squares, then commercial courtyards (1 pass!)
  const b0: StreetBlockZone[] = [];
  const b1: StreetBlockZone[] = [];
  const b2: StreetBlockZone[] = [];
  const b3: StreetBlockZone[] = [];
  for (let i = 0; i < blocks.length; i += 1) {
    const b = blocks[i];
    if (b.id === 'plaza-citadel-2f-plinth' || b.id.includes('citadel-2f-plinth')) continue;
    if (b.kind === 'plaza') {
      const isSpecial = b.id.startsWith('plaza-bridgehead-') || b.id.startsWith('plaza-ceremonial-');
      if (b.zoneArchetype === 'commercial_bustling') {
        if (!isSpecial) b0.push(b);
        else b1.push(b);
      } else if (!isSpecial) {
        b2.push(b);
      }
    } else if (b.zoneArchetype === 'commercial_bustling' && b.courtyard) {
      b3.push(b);
    }
  }
  const candidates: StreetBlockZone[] = [];
  for (const list of [b0, b1, b2, b3]) {
    for (let i = 0; i < list.length && candidates.length < 18; i += 1) {
      candidates.push(list[i]);
    }
    if (candidates.length >= 18) break;
  }

  const lmPolys: Array<{ open: Vec2[]; box: BBox4 }> = [];
  for (let i = 0; i < landmarks.length; i += 1) {
    const open = stripClosingDuplicate(landmarks[i].footprint);
    if (open.length >= 3) lmPolys.push({ open, box: bboxOfPts(open) });
  }
  const candBoxes = candidates.slice(0, 14).map((c) => bboxOfPts(c.courtyard ?? c.polygon));
  const bBoxes: Array<{ open: Vec2[]; box: BBox4 }> = [];
  if (candBoxes.length > 0) {
    let uMinX = Infinity;
    let uMinY = Infinity;
    let uMaxX = -Infinity;
    let uMaxY = -Infinity;
    for (const cb of candBoxes) {
      if (cb.minX < uMinX) uMinX = cb.minX;
      if (cb.minY < uMinY) uMinY = cb.minY;
      if (cb.maxX > uMaxX) uMaxX = cb.maxX;
      if (cb.maxY > uMaxY) uMaxY = cb.maxY;
    }
    const padX0 = uMinX - 24;
    const padX1 = uMaxX + 24;
    const padY0 = uMinY - 24;
    const padY1 = uMaxY + 24;
    for (let bi = 0; bi < buildings.length; bi += 1) {
      const b = buildings[bi];
      const p0 = b.polygon[0];
      if (!p0 || p0[0] < padX0 || p0[0] > padX1 || p0[1] < padY0 || p0[1] > padY1) continue;
      const open = stripClosingDuplicate(b.polygon);
      if (open.length < 3) continue;
      const box = bboxOfPts(open);
      for (let ci = 0; ci < candBoxes.length; ci += 1) {
        if (bboxGap4(box, candBoxes[ci]) < 4) {
          bBoxes.push({ open, box });
          break;
        }
      }
    }
  }

  const isStallClear = (px: number, py: number, rad: number, innerOpen: readonly Vec2[]): boolean => {
    if (!pointInOpenPolyXY(px, py, innerOpen)) return false;
    if (pointInAnyWater(px, py, waterCaches, rad + 1)) return false;
    const lmPad = rad + 2.5;
    for (let li = 0; li < lmPolys.length; li += 1) {
      const lp = lmPolys[li];
      if (px < lp.box.minX - lmPad || px > lp.box.maxX + lmPad || py < lp.box.minY - lmPad || py > lp.box.maxY + lmPad) continue;
      if (pointInOpenPolyXY(px, py, lp.open) || openRingWithinDist(px, py, lp.open, lmPad)) return false;
    }
    const bPad = rad + 0.8;
    for (let bi = 0; bi < bBoxes.length; bi += 1) {
      const bb = bBoxes[bi];
      if (px < bb.box.minX - bPad - 0.2 || px > bb.box.maxX + bPad + 0.2 || py < bb.box.minY - bPad - 0.2 || py > bb.box.maxY + bPad + 0.2) continue;
      if (pointInOpenPolyXY(px, py, bb.open) || openRingWithinDist(px, py, bb.open, bPad)) return false;
    }
    const minSepSq = rad * 1.85 * (rad * 1.85);
    for (let si = 0; si < stalls.length; si += 1) {
      const dx = stalls[si].center[0] - px;
      const dy = stalls[si].center[1] - py;
      if (dx * dx + dy * dy < minSepSq) return false;
    }
    return true;
  };

  for (const blk of candidates) {
    if (count >= MAX_STALLS) break;
    const rawPoly = stripClosingDuplicate(blk.courtyard ?? blk.polygon);
    const inner = insetConvexPolyFast(rawPoly, 1.6) ?? insetPolygonByHalfPlanes(rawPoly, 1.6);
    if (inner.length < 3) continue;
    const icPt = polygonCentroid(inner);
    const icx = icPt[0];
    const icy = icPt[1];
    const ang = longestEdgeAngle(inner);
    const cs = Math.cos(ang);
    const sn = Math.sin(ang);
    let uMin = Infinity;
    let uMax = -Infinity;
    let vMin = Infinity;
    let vMax = -Infinity;
    for (const p of inner) {
      const du = (p[0] - icx) * cs + (p[1] - icy) * sn;
      const dv = -(p[0] - icx) * sn + (p[1] - icy) * cs;
      if (du < uMin) uMin = du;
      if (du > uMax) uMax = du;
      if (dv < vMin) vMin = dv;
      if (dv > vMax) vMax = dv;
    }
    const uSpan = uMax - uMin;
    const vSpan = vMax - vMin;
    const isDedicatedCommercialSquare =
      blk.kind === 'plaza' &&
      blk.zoneArchetype === 'commercial_bustling' &&
      !blk.id.startsWith('plaza-bridgehead-') &&
      !blk.id.startsWith('plaza-ceremonial-');
    const plazaCap = isDedicatedCommercialSquare ? 26 : 12;
    const pitchU = stallWMax + 0.75;
    const pitchV = stallHMax + 0.95;
    const cols = clamp(Math.floor(uSpan / pitchU), 2, 7);
    const rows = clamp(Math.floor(vSpan / pitchV), 2, 6);
    const centralAisleV = rows >= 4 ? pitchV * 0.55 : pitchV * 0.35;
    const centralAisleU = cols >= 5 ? pitchU * 0.52 : 0;

    let placedHere = 0;
    for (let r = 0; r < rows && placedHere < plazaCap && count < MAX_STALLS; r += 1) {
      const vRel = (r - (rows - 1) * 0.5) * pitchV;
      // Preserve a crisp central pedestrian market aisle dividing the twin double-aisle stall banks!
      if (rows >= 3 && Math.abs(vRel) < centralAisleV * 0.45) continue;
      const vOff = vRel + (vRel >= 0 ? centralAisleV * 0.32 : -centralAisleV * 0.32);
      for (let c = 0; c < cols && placedHere < plazaCap && count < MAX_STALLS; c += 1) {
        const uRel = (c - (cols - 1) * 0.5) * pitchU;
        if (centralAisleU > 0 && Math.abs(uRel) < centralAisleU * 0.55) continue;
        const u = uRel + rng.range(-0.18, 0.18);
        const v = vOff + rng.range(-0.16, 0.16);
        const px = icx + u * cs - v * sn;
        const py = icy + u * sn + v * cs;
        const w = r2(rng.range(stallWMin, stallWMax));
        const h = r2(rng.range(stallHMin, stallHMax));
        if (!isStallClear(px, py, Math.max(w, h) * 0.52, inner)) continue;
        stalls.push({
          center: roundPt([px, py]),
          angle: r2(ang + rng.range(-0.05, 0.05)),
          width: w,
          height: h,
          awningColor: MARKET_AWNING_COLORS[count % MARKET_AWNING_COLORS.length],
        });
        count += 1;
        placedHere += 1;
      }
    }
  }
  return stalls;
}

function buildMicroContours(
  width: number,
  height: number,
  seed: string,
): StreetMicroContourLevel[] {
  // Smooth marching-squares elevation contours (pure TS, ZERO Voronoi!)
  const noise = createSimplex2D(FastXoshiroPrng.fromSeed(`${seed}:micro-contours`));
  const cols = 20;
  const rows = 12;
  const dx = width / cols;
  const dy = height / rows;
  const field = new Float64Array((cols + 1) * (rows + 1));
  for (let r = 0; r <= rows; r += 1) {
    for (let c = 0; c <= cols; c += 1) {
      const nx = (c * dx) / width;
      const ny = (r * dy) / height;
      field[r * (cols + 1) + c] = fbm2D(noise, nx, ny, {
        octaves: 3,
        lacunarity: 2.0,
        gain: 0.5,
        scale: 2.8,
      });
    }
  }

  const thresholds = [-0.25, -0.05, 0.14, 0.32];
  const levels: StreetMicroContourLevel[] = [];

  for (let li = 0; li < thresholds.length; li += 1) {
    const iso = thresholds[li];
    const polylines: Vec2[][] = [];
    for (let r = 0; r < rows; r += 1) {
      const r0Off = r * (cols + 1);
      const r1Off = (r + 1) * (cols + 1);
      const y0 = r * dy;
      const y1 = y0 + dy;
      for (let c = 0; c < cols; c += 1) {
        const v0 = field[r0Off + c];
        const v1 = field[r0Off + c + 1];
        const v2 = field[r1Off + c + 1];
        const v3 = field[r1Off + c];
        const b0 = v0 >= iso;
        const b1 = v1 >= iso;
        const b2 = v2 >= iso;
        const b3 = v3 >= iso;
        if (b0 === b1 && b1 === b2 && b2 === b3) continue;
        const x0 = c * dx;
        const x1 = x0 + dx;
        let p0x = 0;
        let p0y = 0;
        let p1x = 0;
        let p1y = 0;
        let cnt = 0;
        if (b0 !== b1) {
          const t = (iso - v0) / (v1 - v0 + 1e-12);
          p0x = r2(x0 + dx * t);
          p0y = r2(y0);
          cnt = 1;
        }
        if (b1 !== b2) {
          const t = (iso - v1) / (v2 - v1 + 1e-12);
          const qx = r2(x1);
          const qy = r2(y0 + dy * t);
          if (cnt === 0) {
            p0x = qx;
            p0y = qy;
            cnt = 1;
          } else {
            p1x = qx;
            p1y = qy;
            cnt = 2;
          }
        }
        if (cnt < 2 && b2 !== b3) {
          const t = (iso - v2) / (v3 - v2 + 1e-12);
          const qx = r2(x1 - dx * t);
          const qy = r2(y1);
          if (cnt === 0) {
            p0x = qx;
            p0y = qy;
            cnt = 1;
          } else {
            p1x = qx;
            p1y = qy;
            cnt = 2;
          }
        }
        if (cnt < 2 && b3 !== b0) {
          const t = (iso - v3) / (v0 - v3 + 1e-12);
          const qx = r2(x0);
          const qy = r2(y1 - dy * t);
          if (cnt === 0) {
            p0x = qx;
            p0y = qy;
            cnt = 1;
          } else {
            p1x = qx;
            p1y = qy;
            cnt = 2;
          }
        }
        if (cnt >= 2) {
          polylines.push([
            [p0x, p0y],
            [p1x, p1y],
          ]);
        }
      }
    }
    levels.push({
      elevationMeters: (li + 1) * 15,
      isIndex: li % 2 === 1,
      polylines,
    });
  }
  return levels;
}

function districtKindFromArchetype(
  arch: CityUrbanZoneArchetype,
  morphology: CityMorphology,
): StreetBlockKind {
  switch (arch) {
    case 'royal_civic':
      return 'core';
    case 'commercial_bustling':
      return 'commercial';
    case 'workshop_harbor':
      return morphology === 'crescent_harbor' ? 'dock' : 'workshop';
    case 'noble_wealthy':
    case 'slum_tenement':
    case 'residential_middle':
    default:
      return 'residential';
  }
}

function buildDistrictLabels(
  config: ResolvedCityConfig,
  coreCenter: Vec2,
  boundaryRing: readonly Vec2[],
  waterCaches: readonly PolyCache[],
  wallSegCaches: readonly WallSegCache[] = [],
  zonePlan: CityZonePlan | null = null,
  blocks: readonly StreetBlockZone[] = [],
): StreetDistrictLabel[] {
  const hasOpenWater = waterCaches.length > 0;
  const rawNames =
    config.districts.length >= 4
      ? config.districts
      : config.isFortress
        ? FORTRESS_DISTRICTS
        : DEFAULT_DISTRICTS_BY_MORPH[config.morphology];
  const names = sanitizeDryDistrictNames(rawNames, hasOpenWater, config.districts.length >= 4);
  const bc = buildPolyCache(boundaryRing);
  const cx0 = bc.cx;
  const cy0 = bc.cy;
  const rx = (bc.maxX - bc.minX) * 0.34;
  const ry = (bc.maxY - bc.minY) * 0.34;
  const labels: StreetDistrictLabel[] = [];
  const placed: Vec2[] = [];

  type DirRule = { north?: boolean; south?: boolean; east?: boolean; west?: boolean; center?: boolean; coast?: boolean };
  const parseDir = (name: string, idx: number): DirRule => {
    const hasN = /北|玄武/.test(name);
    const hasS = /南|朱雀/.test(name);
    const hasE = /东|青龙/.test(name);
    const hasW = /西|白虎/.test(name);
    const isCenter = idx === 0 || /中心|中枢|皇廷|宫城|中央/.test(name);
    const isCoast = config.morphology === 'crescent_harbor' && /港|海|滨|船|码头/.test(name);
    return {
      north: hasN && !hasS,
      south: hasS && !hasN,
      east: hasE && !hasW,
      west: hasW && !hasE,
      center: isCenter && !hasN && !hasS && !hasE && !hasW,
      coast: isCoast && !hasN,
    };
  };
  const matchesDir = (x: number, y: number, dir: DirRule): boolean => {
    if (dir.north && (y >= cy0 - 14 || y >= coreCenter[1] - 10)) return false;
    if (dir.south && (y <= cy0 + 14 || y <= coreCenter[1] + 10)) return false;
    if (dir.east && (x <= cx0 + 14 || x <= coreCenter[0] + 10)) return false;
    if (dir.west && (x >= cx0 - 14 || x >= coreCenter[0] - 10)) return false;
    return true;
  };
  const targetForDir = (dir: DirRule, idx: number, total: number): Vec2 => {
    if (dir.center) return [coreCenter[0], coreCenter[1]];
    if (dir.coast) {
      const a = Math.PI * 0.5 + (idx % 3 - 1) * 0.38;
      return [cx0 + Math.cos(a) * rx * 0.65, cy0 + Math.sin(a) * ry * 0.65];
    }
    if (dir.north || dir.south || dir.east || dir.west) {
      let dx = dir.east ? 0.65 : dir.west ? -0.65 : Math.cos(idx * 1.9) * 0.28;
      let dy = dir.south ? 0.68 : dir.north ? -0.68 : Math.sin(idx * 1.9) * 0.28;
      const len = Math.max(1e-6, Math.hypot(dx, dy));
      const scale = dir.north && dir.south ? 0 : 0.72;
      dx = (dx / len) * scale;
      dy = (dy / len) * scale;
      return [cx0 + dx * rx, cy0 + dy * ry];
    }
    const a = ((idx - 1) / Math.max(1, total - 1)) * Math.PI * 2 - Math.PI * 0.45;
    const rad = idx % 2 === 1 ? 0.56 : 0.84;
    return [cx0 + Math.cos(a) * rx * rad, cy0 + Math.sin(a) * ry * rad];
  };

  // Sampled block centroids grouped by zonePlan seed & archetype so district names sit directly over their matching zone!
  const urbanBlocks: Array<{ blk: StreetBlockZone; c: Vec2; seedId?: string }> = [];
  const sampleStride = blocks.length > 320 ? Math.max(1, Math.floor(blocks.length / 260)) : 1;
  for (let bi = 0; bi < blocks.length; bi += sampleStride) {
    const b = blocks[bi];
    const poly = b.polygon;
    let pn = poly.length;
    if (b.kind === 'farm' || pn < 3) continue;
    if (Math.abs(poly[0][0] - poly[pn - 1][0]) < 1e-6 && Math.abs(poly[0][1] - poly[pn - 1][1]) < 1e-6) pn -= 1;
    if (pn < 3) continue;
    let sx = 0;
    let sy = 0;
    for (let k = 0; k < pn; k += 1) {
      sx += poly[k][0];
      sy += poly[k][1];
    }
    urbanBlocks.push({ blk: b, c: [sx / pn, sy / pn] });
  }

  const findDryLand = (startX: number, startY: number, dir: DirRule): Vec2 => {
    const hasDir = Boolean(dir.north || dir.south || dir.east || dir.west);
    const isClean = (x: number, y: number, wMargin: number, wallMargin: number, minPeer: number, enforceDir: boolean): boolean => {
      if (!pointInPolyCache(x, y, bc)) return false;
      if (wallMargin > 0 && minDistToOpenRing(x, y, bc.open) < Math.max(16, wallMargin + 10)) return false;
      if (enforceDir && !matchesDir(x, y, dir)) return false;
      if (pointInAnyWater(x, y, waterCaches, wMargin)) return false;
      if (wallMargin > 0 && pointNearWallBuffer(x, y, wallSegCaches, wallMargin)) return false;
      if (minPeer > 0 && placed.some((p) => Math.hypot(p[0] - x, p[1] - y) < minPeer)) return false;
      return true;
    };
    if (isClean(startX, startY, 22, 6, 56, hasDir)) return [startX, startY];
    const dirPasses = hasDir ? [true, false] : [false];
    for (const enforceDir of dirPasses) {
      for (const [wM, wlM, peer] of [
        [22, 6, 52],
        [14, 0, 40],
        [6, 0, 20],
        [1, 0, 0],
      ] as Array<[number, number, number]>) {
        for (const rad of [20, 42, 68, 98, 134, 176, 224, 280]) {
          for (let d = 0; d < 16; d += 1) {
            const ang = (d / 16) * Math.PI * 2;
            const cx = startX + Math.cos(ang) * rad;
            const cy = startY + Math.sin(ang) * rad;
            if (isClean(cx, cy, wM, wlM, peer, enforceDir)) return [cx, cy];
          }
        }
      }
    }
    return [startX, startY];
  };

  const count = Math.min(names.length, 9);
  for (let i = 0; i < count; i += 1) {
    const name = names[i];
    const arch: CityUrbanZoneArchetype =
      config.districtZones[name] ?? inferUrbanZoneArchetype(name);
    const dir = parseDir(name, i);
    let [px, py] = targetForDir(dir, i, count);

    // Sync label start position to its actual ZonePlan block cluster centroid!
    if (zonePlan) {
      const seed =
        zonePlan.seeds.find((s) => s.name === name) ??
        zonePlan.seeds.find((s) => s.archetype === arch && matchesDir(s.center[0], s.center[1], dir)) ??
        zonePlan.seeds.find((s) => s.archetype === arch);
      if (seed) {
        let sx = 0;
        let sy = 0;
        let matchCount = 0;
        for (let ui = 0; ui < urbanBlocks.length; ui += 1) {
          const u = urbanBlocks[ui];
          if (u.blk.zoneArchetype !== arch || !matchesDir(u.c[0], u.c[1], dir)) continue;
          if (u.seedId === undefined) u.seedId = zonePlan.resolveZoneAt(u.c[0], u.c[1]).seedId;
          if (u.seedId === seed.id) {
            sx += u.c[0];
            sy += u.c[1];
            matchCount += 1;
          }
        }
        if (matchCount > 0) {
          px = sx / matchCount;
          py = sy / matchCount;
        } else if (matchesDir(seed.center[0], seed.center[1], dir)) {
          px = seed.center[0];
          py = seed.center[1];
        }
      }
    }

    const dryPt = findDryLand(px, py, dir);
    placed.push(dryPt);
    labels.push({
      name,
      position: roundPt(dryPt),
      kind: districtKindFromArchetype(arch, config.morphology),
      zoneArchetype: arch,
    });
  }
  return labels;
}

/* -------------------------------------------------------------------------- */
/* 10. Rural Village & Full Morphology City Builders                          */
/* -------------------------------------------------------------------------- */

interface BuiltCityBundle {
  streetLayout: StreetLayoutScene;
  settlements: SettlementEntity[];
  routes: RouteEntity[];
  annotations: AnnotationEntity[];
  urbanBoundaryRing: Vec2[];
  ringRolesByBlockId: Map<string, CityLandmarkRingHint>;
  wallSegCaches: WallSegCache[];
  zonePlan?: CityZonePlan | null;
}

/** Checks whether a closed building polygon is strictly clear of all street ribbons, water caches, and existing buildings. */
function isRuralBuildingClear(
  openPoly: readonly Vec2[],
  streets: readonly StreetSegment[],
  waterCaches: readonly PolyCache[],
  placedPolys: ReadonlyArray<{ open: Vec2[]; box: BBox4 }>,
  streetClearExtra = 0.85,
  bldgGap = 1.4,
): boolean {
  const bb = bboxOfPts(openPoly);
  for (let wi = 0; wi < waterCaches.length; wi += 1) {
    const wc = waterCaches[wi];
    if (bboxOutsidePolyBands(bb.minX, bb.minY, bb.maxX, bb.maxY, 3.0, wc)) continue;
    for (let k = 0; k < openPoly.length; k += 1) {
      if (pointInPolyCache(openPoly[k][0], openPoly[k][1], wc)) return false;
      const nxt = openPoly[(k + 1) % openPoly.length];
      if (polyCacheSegCloserThan(wc, openPoly[k][0], openPoly[k][1], nxt[0], nxt[1], 2.5)) return false;
    }
  }
  for (let si = 0; si < streets.length; si += 1) {
    const st = streets[si];
    if (st.elevated || st.points.length < 2) continue;
    const halfW = st.width * 0.5 + streetClearExtra;
    for (let k = 1; k < st.points.length; k += 1) {
      const a = st.points[k - 1];
      const b = st.points[k];
      if (
        Math.max(a[0], b[0]) + halfW < bb.minX ||
        Math.min(a[0], b[0]) - halfW > bb.maxX ||
        Math.max(a[1], b[1]) + halfW < bb.minY ||
        Math.min(a[1], b[1]) - halfW > bb.maxY
      ) {
        continue;
      }
      if (polySegCloserThan(openPoly, a[0], a[1], b[0], b[1], halfW)) return false;
    }
  }
  for (let pi = 0; pi < placedPolys.length; pi += 1) {
    const pp = placedPolys[pi];
    if (bboxGap4(bb, pp.box) >= bldgGap) continue;
    if (polyPolyCloserThan(openPoly, pp.open, bldgGap)) return false;
  }
  return true;
}

/** Builds varied, non-uniform irregular organic farmland patchwork polygons around a rural/town perimeter. */
function buildOrganicPatchworkFarms(
  width: number,
  height: number,
  cx: number,
  cy: number,
  innerRx: number,
  innerRy: number,
  streets: readonly StreetSegment[],
  waterCaches: readonly PolyCache[],
  rng: Prng,
): StreetBlockZone[] {
  const farms: StreetBlockZone[] = [];
  const xMin = 10;
  const yMin = 10;
  const xMax = width - 10;
  const yMax = height - 10;
  const cW = xMax - xMin;
  const cH = yMax - yMin;
  const cPerim = 2 * (cW + cH);
  const rayToBorder = (orig: Vec2, tgt: Vec2): { pt: Vec2; perim: number } => {
    const dx = tgt[0] - orig[0];
    const dy = tgt[1] - orig[1];
    let bestT = Infinity;
    let hitEdge = 0;
    if (dy < -1e-9) {
      const t = (yMin - orig[1]) / dy;
      if (t > 0 && t < bestT) { bestT = t; hitEdge = 0; }
    }
    if (dx > 1e-9) {
      const t = (xMax - orig[0]) / dx;
      if (t > 0 && t < bestT) { bestT = t; hitEdge = 1; }
    }
    if (dy > 1e-9) {
      const t = (yMax - orig[1]) / dy;
      if (t > 0 && t < bestT) { bestT = t; hitEdge = 2; }
    }
    if (dx < -1e-9) {
      const t = (xMin - orig[0]) / dx;
      if (t > 0 && t < bestT) { bestT = t; hitEdge = 3; }
    }
    const px = clamp(orig[0] + dx * bestT, xMin, xMax);
    const py = clamp(orig[1] + dy * bestT, yMin, yMax);
    const perim =
      hitEdge === 0
        ? px - xMin
        : hitEdge === 1
          ? cW + (py - yMin)
          : hitEdge === 2
            ? cW + cH + (xMax - px)
            : 2 * cW + cH + (yMax - py);
    return { pt: [px, py], perim };
  };
  const borderCorners: Array<{ pt: Vec2; perim: number }> = [
    { pt: [xMax, yMin], perim: cW },
    { pt: [xMax, yMax], perim: cW + cH },
    { pt: [xMin, yMax], perim: 2 * cW + cH },
    { pt: [xMin, yMin], perim: cPerim },
  ];

  // Organic irregular inner boundary ring
  const ringPts: Vec2[] = [];
  const N = 13;
  const ph1 = rng.range(0, Math.PI * 2);
  const ph2 = rng.range(0, Math.PI * 2);
  for (let i = 0; i < N; i += 1) {
    const a = (i / N) * Math.PI * 2 + rng.range(-0.08, 0.08);
    const mod = 1 + 0.14 * Math.sin(2 * a + ph1) + 0.10 * Math.cos(3 * a + ph2);
    ringPts.push([
      clamp(cx + Math.cos(a) * innerRx * mod, xMin + 30, xMax - 30),
      clamp(cy + Math.sin(a) * innerRy * mod, yMin + 30, yMax - 30),
    ]);
  }
  const innerRing = ensurePositiveWinding(ringPts);
  const innerCache = buildPolyCache(innerRing);

  let wedges: Vec2[][] = [];
  const orig: Vec2 = [cx, cy];
  for (let i = 0; i < innerRing.length; i += 1) {
    const a = innerRing[i];
    const b = innerRing[(i + 1) % innerRing.length];
    const rA = rayToBorder(orig, a);
    const rB = rayToBorder(orig, b);
    const span = (rB.perim - rA.perim + cPerim) % cPerim;
    const corners: Array<{ pt: Vec2; off: number }> = [];
    for (const bc of borderCorners) {
      const off = (bc.perim - rA.perim + cPerim) % cPerim;
      if (off > 1e-4 && off < span - 1e-4) corners.push({ pt: bc.pt, off });
    }
    corners.sort((u, v) => u.off - v.off);
    const wedge = ensurePositiveWinding([a, rA.pt, ...corners.map((c) => c.pt), rB.pt, b]);
    if (wedge.length >= 3 && Math.abs(signedArea(wedge)) >= 2200) wedges.push(wedge);
  }

  const farmObs: ObstacleSeg[] = [];
  for (const st of streets) {
    if (st.points.length < 2) continue;
    pushObstaclePolyline(farmObs, st.points, st.width * 0.5 + 3.2, st.width);
  }
  const roadLines = streets.filter((s) => s.points.length >= 2).map((s) => s.points);
  wedges = applyRadialWardLines(wedges, roadLines, orig, 30, 0.5);

  const farmEval = createBspCityEval(null, false, false, false, false, false, 1.4, cx, cy, 1 / 400, 185);
  const fb = runObstacleBsp(
    wedges,
    farmObs,
    width,
    height,
    {
      orthogonal: false,
      cityEval: farmEval,
      minLeafArea: 2600,
      minLeafWidth: 26,
      gridOrigin: orig,
      pitch: 0,
      maxNodes: 8000,
    },
    rng,
  );

  for (const leaf of fb.leaves) {
    const poly = ensurePositiveWinding(leaf.map(roundPt));
    const area = Math.abs(signedArea(poly));
    if (poly.length < 3 || area < 2400) continue;
    const c = polygonCentroid(poly);
    if (pointInPolyCache(c[0], c[1], innerCache)) continue;
    if (waterCaches.length > 0 && pointInAnyWater(c[0], c[1], waterCaches, 4)) continue;
    farms.push({
      id: `v-farm-${farms.length}`,
      kind: 'farm',
      polygon: closeRing(poly),
      buildings: [],
    });
  }
  return farms;
}

function buildRuralVillage(
  settlementKind: SettlementKind,
  placeBaseTitle: string,
  width: number,
  height: number,
  anchors: readonly BoundaryAnchor[],
  config: ResolvedCityConfig,
  rng: Prng,
): BuiltCityBundle {
  const cx = width * 0.5 + rng.range(-24, 24);
  const cy = height * 0.5 + rng.range(-18, 18);
  const mpu = config.metersPerUnit;
  const streets: StreetSegment[] = [];
  const blocks: StreetBlockZone[] = [];
  const waterFeatures: StreetWaterFeature[] = [];
  const waterCaches: PolyCache[] = [];

  // 1. Curved organic winding country roads connecting directly (<= 4u!) to EVERY incoming overland road anchor
  const roadAnchors = anchors.filter((a) => a.kind === 'road' || a.kind === 'railway');
  const usedAngles: number[] = [];
  const pushCountryRoad = (target: Vec2, idx: number, kind: 'dirt_path' | 'rail' = 'dirt_path'): void => {
    const endPt: Vec2 = roundPt([clamp(target[0], 0, width), clamp(target[1], 0, height)]);
    const pts = buildCurvedArterial(roundPt([cx, cy]), endPt, false, rng.range(26, 52), rng);
    pts[pts.length - 1] = endPt;
    streets.push({
      id: `st-dirt-${idx}`,
      kind,
      points: pts,
      width: kind === 'rail' ? 4.4 : 4.8,
    });
    usedAngles.push(Math.atan2(endPt[1] - cy, endPt[0] - cx));
  };

  let roadIdx = 0;
  for (const anchor of roadAnchors) {
    const target: Vec2 =
      Array.isArray(anchor.position) && anchor.position.length === 2
        ? anchor.position
        : [
            anchor.edge === 'west' ? 0 : anchor.edge === 'east' ? width : clamp(anchor.edgeOffset * width, 0, width),
            anchor.edge === 'north' ? 0 : anchor.edge === 'south' ? height : clamp(anchor.edgeOffset * height, 0, height),
          ];
    pushCountryRoad(target, roadIdx, anchor.kind === 'railway' ? 'rail' : 'dirt_path');
    roadIdx += 1;
  }

  // Ensure >= 3 curved dirt_path country roads radiating cleanly across complementary sectors
  const defaultCardAngles = [-Math.PI * 0.5, 0.12, Math.PI * 0.54, Math.PI - 0.1];
  for (const baseAng of defaultCardAngles) {
    if (streets.filter((s) => s.kind === 'dirt_path').length >= 4) break;
    const a = baseAng + rng.range(-0.18, 0.18);
    if (
      usedAngles.some((ua) => {
        let d = Math.abs(ua - a) % (Math.PI * 2);
        if (d > Math.PI) d = Math.PI * 2 - d;
        return d < 0.72;
      })
    ) {
      continue;
    }
    const dx = Math.cos(a);
    const dy = Math.sin(a);
    let bestT = Infinity;
    if (dx > 1e-6) bestT = Math.min(bestT, (width - cx) / dx);
    if (dx < -1e-6) bestT = Math.min(bestT, -cx / dx);
    if (dy > 1e-6) bestT = Math.min(bestT, (height - cy) / dy);
    if (dy < -1e-6) bestT = Math.min(bestT, -cy / dy);
    pushCountryRoad([cx + dx * bestT, cy + dy * bestT], roadIdx, 'dirt_path');
    roadIdx += 1;
  }

  // Add 2 organic curved hamlet side-lanes branching from main roads for farmhouse clusters
  const mainRoads = streets.slice();
  for (let li = 0; li < Math.min(2, mainRoads.length); li += 1) {
    const baseRoad = mainRoads[li];
    const s = samplePolylineAtT(baseRoad.points, rng.range(0.18, 0.28));
    const side = li % 2 === 0 ? 1 : -1;
    const endPt: Vec2 = [
      clamp(s.point[0] + s.normal[0] * side * rng.range(115, 165), 40, width - 40),
      clamp(s.point[1] + s.normal[1] * side * rng.range(115, 165), 40, height - 40),
    ];
    const lanePts = buildCurvedArterial(roundPt(s.point), roundPt(endPt), false, rng.range(16, 30), rng);
    streets.push({
      id: `st-village-lane-${li}`,
      kind: 'dirt_path',
      points: lanePts,
      width: 3.4,
    });
  }

  // 2. Optional village pond tucked away from roads and hamlet crossroads
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const ang = rng.range(0, Math.PI * 2);
    const rad = rng.range(130, 210);
    const px = clamp(cx + Math.cos(ang) * rad, 110, width - 110);
    const py = clamp(cy + Math.sin(ang) * rad * 0.78, 90, height - 90);
    if (streets.some((st) => minDistToPolylineXY(px, py, st.points) < 42)) continue;
    const pondPts: Vec2[] = [];
    const rxP = rng.range(24, 34);
    const ryP = rng.range(16, 24);
    const pAng = rng.range(0, Math.PI);
    for (let k = 0; k < 14; k += 1) {
      const a = (k / 14) * Math.PI * 2;
      const mod = 1 + 0.16 * Math.sin(2 * a + 0.7) + 0.1 * Math.cos(3 * a);
      const lx = Math.cos(a) * rxP * mod;
      const ly = Math.sin(a) * ryP * mod;
      pondPts.push(
        roundPt([
          px + lx * Math.cos(pAng) - ly * Math.sin(pAng),
          py + lx * Math.sin(pAng) + ly * Math.cos(pAng),
        ]),
      );
    }
    const pondPoly = closeRing(ensurePositiveWinding(pondPts));
    waterFeatures.push({ id: 'wf-village-pond', kind: 'pond', polygon: pondPoly });
    waterCaches.push(buildPolyCache(pondPoly));
    break;
  }

  // 3. Central threshing square / village green plaza
  const plazaPts: Vec2[] = [];
  for (let k = 0; k < 7; k += 1) {
    const a = (k / 7) * Math.PI * 2 + rng.range(-0.1, 0.1);
    const pr = rng.range(18, 25);
    plazaPts.push(roundPt([cx + Math.cos(a) * pr, cy + Math.sin(a) * pr * 0.85]));
  }
  blocks.push({
    id: 'v-threshing-plaza',
    kind: 'plaza',
    zoneArchetype: 'commercial_bustling',
    polygon: closeRing(ensurePositiveWinding(plazaPts)),
    buildings: [],
  });

  // 4. Organic rural hamlet clusters: 55–80 road-fronting farmhouses, barns, mill & sheds (0 road collisions!)
  const placedPolys: Array<{ open: Vec2[]; box: BBox4 }> = [];
  const allBuildings: StreetBuildingFootprint[] = [];
  const targetBldgs = rng.nextInt(58, 76);
  const roofPalette = ['#a67f62', '#9e785e', '#b28a6c', '#917763', '#876e5c', '#ab8365'];

  // Sample candidate frontage positions along both sides of village roads (near hamlet core, t in [0.06..0.52])
  const candidateAnchors: Array<{ pos: Vec2; angle: number; isWorkshop: boolean }> = [];
  for (const st of streets) {
    const stLen = polylineLength(st.points);
    const maxDistFromHub = st.id.startsWith('st-village-lane-') ? stLen : Math.min(stLen * 0.62, 290);
    const stepU = 13.5;
    for (let dU = 22; dU < maxDistFromHub; dU += stepU) {
      const t = clamp(dU / Math.max(1, stLen), 0.04, 0.94);
      const s = samplePolylineAtT(st.points, t);
      const roadAng = Math.atan2(s.tangent[1], s.tangent[0]);
      for (const side of [-1, 1] as const) {
        for (const rowOff of [0, 1]) {
          const offset = st.width * 0.5 + 7.5 + rowOff * 14.5 + rng.range(0.5, 3.8);
          const bx = s.point[0] + s.normal[0] * side * offset;
          const by = s.point[1] + s.normal[1] * side * offset;
          if (bx < 45 || bx > width - 45 || by < 45 || by > height - 45) continue;
          if (dist([bx, by], [cx, cy]) > 310) continue;
          candidateAnchors.push({
            pos: [bx, by],
            angle: roadAng + rng.range(-0.1, 0.1),
            isWorkshop: rowOff === 1 && rng.chance(0.28),
          });
        }
      }
    }
  }
  // Shuffle deterministically & place strictly clear cottages/barns
  for (let i = candidateAnchors.length - 1; i > 0; i -= 1) {
    const j = rng.nextInt(0, i);
    const tmp = candidateAnchors[i];
    candidateAnchors[i] = candidateAnchors[j];
    candidateAnchors[j] = tmp;
  }

  for (let ci = 0; ci < candidateAnchors.length && allBuildings.length < targetBldgs; ci += 1) {
    const cand = candidateAnchors[ci];
    const wU = mToU(rng.range(7.2, 12.2), mpu);
    const dU = mToU(rng.range(5.8, 9.6), mpu);
    const rectOpen = makeRectPoly(cand.pos[0], cand.pos[1], wU * 0.5, dU * 0.5, cand.angle).map(roundPt);
    if (!isRuralBuildingClear(rectOpen, streets, waterCaches, placedPolys, 1.0, 1.8)) continue;
    placedPolys.push({ open: rectOpen, box: bboxOfPts(rectOpen) });
    allBuildings.push({
      id: `v-b-${allBuildings.length}`,
      polygon: closeRing(ensurePositiveWinding(rectOpen)),
      kind: cand.isWorkshop ? 'workshop' : 'residential',
      roofColor: roofPalette[allBuildings.length % roofPalette.length],
      heightTier: rng.chance(0.18) ? 2 : 1,
      ridgeAngle: r2(cand.angle),
      zoneArchetype: cand.isWorkshop ? 'workshop_harbor' : 'residential_middle',
    });
  }

  // Group placed village buildings into tight organic convex-hull hamlet yards (ZERO harsh 90° beige AABB rectangles!)
  const convexHull2D = (pts: readonly Vec2[]): Vec2[] => {
    if (pts.length <= 3) return pts.slice();
    const sorted = pts.slice().sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]));
    const cross2 = (o: Vec2, a: Vec2, b: Vec2): number =>
      (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
    const lower: Vec2[] = [];
    for (let i = 0; i < sorted.length; i += 1) {
      const p = sorted[i];
      while (lower.length >= 2 && cross2(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
        lower.pop();
      }
      lower.push(p);
    }
    const upper: Vec2[] = [];
    for (let i = sorted.length - 1; i >= 0; i -= 1) {
      const p = sorted[i];
      while (upper.length >= 2 && cross2(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
        upper.pop();
      }
      upper.push(p);
    }
    lower.pop();
    upper.pop();
    return [...lower, ...upper];
  };

  // BFS spatial clustering (<= 46u, never merging across a road centerline!) so each yard wraps one tight hamlet cluster
  const bCents = allBuildings.map((b) => polygonCentroid(stripClosingDuplicate(b.polygon)));
  const bVisited = new Uint8Array(allBuildings.length);
  let resClusterIdx = 0;
  for (let i = 0; i < allBuildings.length; i += 1) {
    if (bVisited[i]) continue;
    const comp: number[] = [i];
    bVisited[i] = 1;
    let head = 0;
    while (head < comp.length && comp.length < 14) {
      const u = comp[head++];
      const cu = bCents[u];
      for (let v = 0; v < allBuildings.length; v += 1) {
        if (bVisited[v]) continue;
        const cv = bCents[v];
        if (dist(cu, cv) > 46) continue;
        // Do not bridge two cottages separated by a village road centerline
        let roadBetween = false;
        for (let si = 0; si < streets.length; si += 1) {
          const pts = streets[si].points;
          for (let k = 1; k < pts.length; k += 1) {
            if (segIntersectParams(cu[0], cu[1], cv[0], cv[1], pts[k - 1][0], pts[k - 1][1], pts[k][0], pts[k][1]) !== null) {
              roadBetween = true;
              break;
            }
          }
          if (roadBetween) break;
        }
        if (roadBetween) continue;
        bVisited[v] = 1;
        comp.push(v);
        if (comp.length >= 14) break;
      }
    }
    const list = comp.map((idx) => allBuildings[idx]);
    const cornerPts: Vec2[] = [];
    for (const b of list) {
      const open = stripClosingDuplicate(b.polygon);
      for (const p of open) cornerPts.push(p);
    }
    const rawHull = convexHull2D(cornerPts);
    if (rawHull.length < 3) continue;
    const hCent = polygonCentroid(rawHull);
    const paddedHull = rawHull.map((p): Vec2 => {
      const dx = p[0] - hCent[0];
      const dy = p[1] - hCent[1];
      const d = Math.max(1e-4, Math.hypot(dx, dy));
      let ex = p[0] + (dx / d) * 2.4;
      let ey = p[1] + (dy / d) * 2.4;
      // Keep yard polygon outside road carriageways
      for (let si = 0; si < streets.length; si += 1) {
        if (minDistToPolylineXY(ex, ey, streets[si].points) < streets[si].width * 0.5 + 0.8) {
          ex = p[0] + (dx / d) * 0.6;
          ey = p[1] + (dy / d) * 0.6;
          break;
        }
      }
      return roundPt([clamp(ex, 8, width - 8), clamp(ey, 8, height - 8)]);
    });
    blocks.push({
      id: `v-res-${resClusterIdx}`,
      kind: 'residential',
      zoneArchetype: 'residential_middle',
      polygon: closeRing(ensurePositiveWinding(paddedHull)),
      buildings: list,
    });
    resClusterIdx += 1;
  }

  // 5. Irregular organic farmland patchwork (varied vertex counts & area ratios >= 2.0x — NO uniform radial pentagons!)
  const farms = buildOrganicPatchworkFarms(width, height, cx, cy, 240, 175, streets, waterCaches, rng);
  for (const f of farms) blocks.push(f);

  // 6. Clustered orchard & woodland trees strictly clear of streets, water, and cottages
  const trees: StreetTreeDot[] = [];
  for (let c = 0; c < 14; c += 1) {
    const ca = (c / 14) * Math.PI * 2 + rng.range(-0.22, 0.22);
    const cr = rng.range(140, 380);
    const gcx = cx + Math.cos(ca) * cr;
    const gcy = cy + Math.sin(ca) * cr * 0.72;
    const n = rng.nextInt(4, 6);
    const cid = `cl-village-${c}`;
    for (let k = 0; k < n; k += 1) {
      const a = rng.range(0, Math.PI * 2);
      const r = rng.range(3, 18);
      const tx = clamp(gcx + Math.cos(a) * r, 10, width - 10);
      const ty = clamp(gcy + Math.sin(a) * r, 10, height - 10);
      if (streets.some((st) => minDistToPolylineXY(tx, ty, st.points) < st.width * 0.5 + 5)) continue;
      if (waterCaches.some((wc) => pointInPolyCache(tx, ty, wc))) continue;
      if (placedPolys.some((pp) => tx >= pp.box.minX - 4 && tx <= pp.box.maxX + 4 && ty >= pp.box.minY - 4 && ty <= pp.box.maxY + 4)) {
        continue;
      }
      trees.push({
        position: roundPt([tx, ty]),
        radius: r2(rng.range(3.5, 6.2)),
        kind: 'grove',
        clusterId: cid,
      });
    }
  }

  const boundaryRing = closeRing(ensurePositiveWinding(makeRectPoly(cx, cy, 250, 185, 0).map(roundPt)));
  const streetLayout: StreetLayoutScene = {
    settlementKind,
    style: 'rural_village',
    morphology: config.morphology,
    metersPerUnit: mpu,
    waterFeatures,
    streets,
    blocks,
    trees,
    coreCenter: roundPt([cx, cy]),
    microContours: buildMicroContours(width, height, placeBaseTitle),
  };

  return {
    streetLayout,
    settlements: [
      {
        id: 'center-settlement',
        name: placeBaseTitle,
        kind: settlementKind,
        position: roundPt([cx, cy]),
        population: rng.nextInt(180, 480),
        importance: 2,
        status: 'thriving',
        source: 'generated',
      },
    ],
    routes: [],
    annotations: [],
    urbanBoundaryRing: boundaryRing,
    ringRolesByBlockId: new Map(),
    wallSegCaches: [],
    zonePlan: null,
  };
}

/**
 * Wave 2 `[CITY-P0-1a]`: Real organic market town (`settlementKind === 'town'`), keeping
 * `style: 'rural_village'` & `wall: undefined` for Phase 5 compatibility while delivering
 * 240–420 realistic buildings (median 60–240 m², 0 street overlaps), central market plaza,
 * paved high-street + lanes + >= 3 curved dirt_path country roads to anchors, and varied farmland.
 */
function buildMarketTownLayout(
  placeBaseTitle: string,
  width: number,
  height: number,
  anchors: readonly BoundaryAnchor[],
  config: ResolvedCityConfig,
  seed: string,
  rng: Prng,
): BuiltCityBundle {
  const mpu = config.metersPerUnit; // 2.0 m/u
  const townSeaAngle = resolveCoastalBearing(anchors, width, height);
  const townRiverAnchors = anchors.filter((a) => a.kind === 'river');
  const isCoastalTown = townSeaAngle !== undefined;
  const isRiverTown = !isCoastalTown && townRiverAnchors.length > 0;

  const seaShiftX = isCoastalTown ? -Math.cos(townSeaAngle) * 115 : 0;
  const seaShiftY = isCoastalTown ? -Math.sin(townSeaAngle) * 85 : 0;
  const cx = clamp(width * 0.5 + seaShiftX + rng.range(-18, 18), width * 0.28, width * 0.72);
  const cy = clamp(height * 0.5 + seaShiftY + rng.range(-14, 14), height * 0.28, height * 0.72);
  const rxTown = 238;
  const ryTown = 180;

  const waterFeatures: StreetWaterFeature[] = [];
  const waterCaches: PolyCache[] = [];
  const streets: StreetSegment[] = [];
  const blocks: StreetBlockZone[] = [];

  let harborRes: WaterBuildResult | null = null;
  let riverRes: WaterBuildResult | null = null;
  if (isCoastalTown) {
    harborRes = buildHarborWater(
      width,
      height,
      [cx, cy],
      mpu,
      rng.fork('town-harbor'),
      anchors,
      classifySeaCardinalEdge(townSeaAngle),
      townSeaAngle,
    );
    waterFeatures.push(...harborRes.waterFeatures);
    waterCaches.push(...harborRes.waterCaches);
    for (const q of harborRes.quayStreets) {
      streets.push({ ...q, width: r2(clamp(q.width, 3.6, 5.2)) });
    }
  } else if (isRiverTown) {
    riverRes = buildThroughRiverWater(
      width,
      height,
      [cx, cy],
      'through_river',
      { ...config, waterFeatureMode: 'through_river' },
      rng.fork('town-river'),
      anchors,
    );
    waterFeatures.push(...riverRes.waterFeatures);
    waterCaches.push(...riverRes.waterCaches);
  }

  const townHull = buildOrganicClosedHull(
    cx,
    cy,
    rxTown,
    ryTown,
    'organic_medieval',
    Boolean(harborRes),
    harborRes?.harborCoastline,
    rng,
    { width, height, pad: 80 },
    false,
    harborRes?.harborSeaEdge ?? 'south',
    harborRes?.harborPoly,
    harborRes?.harborSeaDir,
    Boolean(harborRes?.harborIsOblique),
  );
  const hullOpen = stripClosingDuplicate(townHull);
  const hullCache = buildPolyCache(hullOpen);

  // Filter river bridges strictly to those inside `townHull` (never stranded in outer farmland!), ensuring >= 1 central town bridge
  if (isRiverTown && riverRes) {
    const insideBridges = riverRes.bridgeSpecs.filter(
      (bs) =>
        pointInPolyCache(bs.spec.position[0], bs.spec.position[1], hullCache) &&
        !polyCacheWithinDist(bs.spec.position[0], bs.spec.position[1], hullCache, 14),
    );
    const keepSpecs = [...insideBridges];
    if (keepSpecs.length === 0) {
      // Synthesize a central town bridge right at the river point closest to [cx, cy]
      const mainWf = riverRes.waterFeatures.find((wf) => wf.kind === 'river' && wf.centerline && wf.centerline.length >= 2);
      if (mainWf && mainWf.centerline) {
        let bestT = 0.5;
        let bestD = Infinity;
        for (let k = 0; k <= 40; k += 1) {
          const t = k / 40;
          const sp = samplePolylineAtT(mainWf.centerline, t);
          const d = dist(sp.point, [cx, cy]);
          if (d < bestD) {
            bestD = d;
            bestT = t;
          }
        }
        if (bestD < Math.max(rxTown, ryTown) * 1.05) {
          const sp = samplePolylineAtT(mainWf.centerline, bestT);
          const hw = 24;
          const bLen = hw * 2 + 12;
          const nx = sp.normal[0];
          const ny = sp.normal[1];
          const ang = r2(Math.atan2(ny, nx));
          const pos = roundPt(sp.point);
          const spec: StreetBridgeSpec = {
            position: pos,
            angle: ang,
            width: r2(mToUClamped(11.5, mpu, 4.2, 6.0)),
            length: r2(bLen),
          };
          keepSpecs.push({
            waterId: mainWf.id,
            spec,
            a: roundPt([pos[0] - nx * bLen * 0.5, pos[1] - ny * bLen * 0.5]),
            b: roundPt([pos[0] + nx * bLen * 0.5, pos[1] + ny * bLen * 0.5]),
          });
        }
      }
    }
    // Sync filtered bridges onto every river waterFeature & emit only kept `st-bridge-*` streets
    const keptByWater = new Map<string, StreetBridgeSpec[]>();
    for (const bs of keepSpecs) {
      const list = keptByWater.get(bs.waterId) ?? [];
      list.push(bs.spec);
      keptByWater.set(bs.waterId, list);
    }
    for (const wf of riverRes.waterFeatures) {
      if (wf.kind === 'river') {
        wf.bridges = keptByWater.get(wf.id) ?? [];
      }
    }
    for (let bi = 0; bi < keepSpecs.length; bi += 1) {
      const bs = keepSpecs[bi];
      streets.push({
        id: `st-bridge-${bs.waterId}-${bi}`,
        kind: 'arterial',
        points: [bs.a, bs.spec.position, bs.b],
        width: r2(clamp(bs.spec.width, 4.2, 6.2)),
      });
    }
  }

  // 1. Curved dirt_path country roads radiating from town edge to ALL parent road anchors + >= 4 directions
  const roadAnchors = anchors.filter((a) => a.kind === 'road' || a.kind === 'railway');
  const rayAngles: number[] = [];
  const addApproach = (edgeTarget: Vec2, idx: number, kind: 'dirt_path' | 'rail'): void => {
    const endPt: Vec2 = roundPt([clamp(edgeTarget[0], 0, width), clamp(edgeTarget[1], 0, height)]);
    if (harborRes?.harborPoly && pointInPolyCache(endPt[0], endPt[1], harborRes.harborPoly)) return;
    const ang = Math.atan2(endPt[1] - cy, endPt[0] - cx);
    rayAngles.push(ang);
    // Find hull boundary exit along ray
    let rimPt: Vec2 = [cx + Math.cos(ang) * rxTown * 0.92, cy + Math.sin(ang) * ryTown * 0.92];
    const farEnd: Vec2 = [cx + Math.cos(ang) * (width + height), cy + Math.sin(ang) * (width + height)];
    for (let i = 0; i < hullOpen.length; i += 1) {
      const hit = segIntersectParams(
        cx,
        cy,
        farEnd[0],
        farEnd[1],
        hullOpen[i][0],
        hullOpen[i][1],
        hullOpen[(i + 1) % hullOpen.length][0],
        hullOpen[(i + 1) % hullOpen.length][1],
      );
      if (hit && hit[0] > 0) {
        rimPt = roundPt([cx + (farEnd[0] - cx) * hit[0], cy + (farEnd[1] - cy) * hit[0]]);
        break;
      }
    }
    // Outer curved country dirt_path (or rail) from rim to exact canvas edge anchor
    const outerPts = buildCurvedArterial(rimPt, endPt, false, rng.range(18, 38), rng);
    outerPts[outerPts.length - 1] = endPt;
    streets.push({
      id: `st-dirt-town-${idx}`,
      kind,
      points: outerPts,
      width: kind === 'rail' ? 4.4 : 4.6,
    });
    // Paved urban high-street continuing from rim into central market square (clipped outside bay if coastal)
    const rawInner = buildCurvedArterial(roundPt([cx, cy]), rimPt, false, rng.range(8, 16), rng);
    const innerPts =
      harborRes && harborRes.waterCaches.length > 0
        ? truncatePolylineAtQuayOrWater(rawInner, harborRes.quayStreets, harborRes.waterCaches, 5.0).points
        : rawInner;
    if (innerPts.length >= 2 && polylineLength(innerPts) >= 10) {
      streets.push({
        id: `st-town-high-${idx}`,
        kind: idx < 2 ? 'arterial' : 'street',
        points: innerPts,
        width: idx < 2 ? 6.2 : 4.6,
      });
    }
  };

  let appIdx = 0;
  for (const anchor of roadAnchors) {
    const target: Vec2 =
      Array.isArray(anchor.position) && anchor.position.length === 2
        ? anchor.position
        : [
            anchor.edge === 'west' ? 0 : anchor.edge === 'east' ? width : clamp(anchor.edgeOffset * width, 0, width),
            anchor.edge === 'north' ? 0 : anchor.edge === 'south' ? height : clamp(anchor.edgeOffset * height, 0, height),
          ];
    addApproach(target, appIdx, anchor.kind === 'railway' ? 'rail' : 'dirt_path');
    appIdx += 1;
  }
  const defaults = [-Math.PI * 0.5, 0.06, Math.PI * 0.52, Math.PI - 0.08, -Math.PI * 0.78, Math.PI * 0.25];
  for (const baseA of defaults) {
    if (streets.filter((s) => s.kind === 'dirt_path').length >= 4) break;
    const a = baseA + rng.range(-0.15, 0.15);
    if (isCoastalTown && Math.cos(a) * Math.cos(townSeaAngle) + Math.sin(a) * Math.sin(townSeaAngle) > 0.30) {
      continue;
    }
    if (
      rayAngles.some((ra) => {
        let d = Math.abs(ra - a) % (Math.PI * 2);
        if (d > Math.PI) d = Math.PI * 2 - d;
        return d < 0.65;
      })
    ) {
      continue;
    }
    const dx = Math.cos(a);
    const dy = Math.sin(a);
    let bestT = Infinity;
    if (dx > 1e-6) bestT = Math.min(bestT, (width - cx) / dx);
    if (dx < -1e-6) bestT = Math.min(bestT, -cx / dx);
    if (dy > 1e-6) bestT = Math.min(bestT, (height - cy) / dy);
    if (dy < -1e-6) bestT = Math.min(bestT, -cy / dy);
    addApproach([cx + dx * bestT, cy + dy * bestT], appIdx, 'dirt_path');
    appIdx += 1;
  }

  // 2. Subdivide town hull cleanly into 28–45 compact urban blocks with side lanes via obstacle BSP
  const obs: ObstacleSeg[] = [];
  for (const st of streets) {
    if (st.id.startsWith('st-dirt-') || st.id.startsWith('st-bridge-')) continue;
    pushObstaclePolyline(obs, st.points, st.width * 0.5 + 0.9, st.width);
  }
  for (const wf of waterFeatures) {
    const wOpen = stripClosingDuplicate(wf.polygon);
    if (wOpen.length >= 3) {
      pushObstaclePolyline(obs, [...wOpen, wOpen[0]], 3.5, 0);
    }
  }
  let wards: Vec2[][] = [hullOpen.slice()];
  const radials = streets.filter((s) => s.id.startsWith('st-town-high-')).map((s) => s.points);
  wards = applyRadialWardLines(wards, radials, [cx, cy], 10, 40);

  const townEval = createBspCityEval(null, false, false, false, false, false, mpu, cx, cy, 1 / rxTown, 0);
  const bsp = runObstacleBsp(
    wards,
    obs,
    width,
    height,
    {
      orthogonal: false,
      cityEval: townEval,
      minLeafArea: 300,
      minLeafWidth: 15,
      gridOrigin: [cx, cy],
      pitch: 0,
      maxNodes: 24000,
    },
    rng,
  );
  for (const ch of bsp.chords) {
    if (dist(ch.a, ch.b) < 6) continue;
    const mid: Vec2 = [(ch.a[0] + ch.b[0]) * 0.5, (ch.a[1] + ch.b[1]) * 0.5];
    if (waterCaches.length > 0 && pointInAnyWater(mid[0], mid[1], waterCaches, 2.5)) continue;
    if (waterCaches.length > 0 && waterCaches.some((wc) => polyCacheSegCloserThan(wc, ch.a[0], ch.a[1], ch.b[0], ch.b[1], 1.5))) {
      continue;
    }
    streets.push({
      id: `st-town-lane-${streets.length}`,
      kind: ch.kind === 'passage' ? 'alley' : ch.kind,
      points: [roundPt(ch.a), roundPt(ch.b)],
      width: r2(clamp(ch.width, 2.2, 3.8)),
    });
  }

  // Seat river bridge inland approaches BEFORE packing `t-b-*` buildings so ZERO buildings overlap `st-br-tie-*` AND every bridge bank sits <= 1.5u from L1/L2!
  if (isRiverTown) {
    const preSeatLayout: StreetLayoutScene = {
      settlementKind: 'town',
      style: 'rural_village',
      morphology: 'organic_medieval',
      metersPerUnit: mpu,
      cityScale: 'town',
      prosperity: 'bustling',
      waterFeatures,
      streets,
      blocks: [],
      coreCenter: roundPt([cx, cy]),
    };
    seatRiverBridgeInlandApproaches(preSeatLayout);
    // Guarantee every river bridge abutment connects <= 1.2u to an inland L1/L2 street (even on narrow/oblique banks)
    const tieW = r2(mToUClamped(10.5, mpu, 2.4, 3.8));
    let extraTie = 0;
    for (const wf of waterFeatures) {
      for (const br of wf.bridges ?? []) {
        const halfL = (br.length ?? Math.max(18, br.width * 2.5)) * 0.5;
        const ca = Math.cos(br.angle);
        const sa = Math.sin(br.angle);
        for (const sign of [-1, 1] as const) {
          const endPt: Vec2 = [br.position[0] + ca * halfL * sign, br.position[1] + sa * halfL * sign];
          let minL1L2 = Infinity;
          for (const st of streets) {
            if (st.elevated || st.id.startsWith('st-bridge-') || st.points.length < 2) continue;
            if (st.kind !== 'arterial' && st.kind !== 'street') continue;
            const d = minDistToPolylineXY(endPt[0], endPt[1], st.points);
            if (d < minL1L2) minL1L2 = d;
            if (minL1L2 <= 1.2) break;
          }
          if (minL1L2 <= 1.2) continue;
          let bestPt: Vec2 | null = null;
          let bestD = Infinity;
          for (const st of streets) {
            if (st.elevated || st.id.startsWith('st-bridge-') || st.points.length < 2) continue;
            for (let k = 1; k < st.points.length; k += 1) {
              const q = closestPointOnSeg(endPt, st.points[k - 1], st.points[k]);
              const d = dist(endPt, q);
              if (d < bestD && d < 220) {
                const mid: Vec2 = [(endPt[0] + q[0]) * 0.5, (endPt[1] + q[1]) * 0.5];
                if (!pointInAnyWater(mid[0], mid[1], waterCaches, 1.0)) {
                  bestD = d;
                  bestPt = q;
                }
              }
            }
          }
          if (bestPt) {
            streets.push({
              id: `st-br-tie-town-${extraTie++}`,
              kind: 'street',
              points: [roundPt(endPt), roundPt(bestPt)],
              width: tieW,
            });
          } else {
            const spurEnd = roundPt([endPt[0] + ca * sign * 24, endPt[1] + sa * sign * 24]);
            streets.push({
              id: `st-br-tie-town-${extraTie++}`,
              kind: 'street',
              points: [roundPt(endPt), spurEnd],
              width: tieW,
            });
          }
        }
      }
    }
  }

  // 3. Identify central market plaza block + pack realistic 60–240 m² buildings into every dry urban block (target 240–440 buildings, 0 road/water overlaps!)
  const placedPolys: Array<{ open: Vec2[]; box: BBox4 }> = [];
  const leafRecs = bsp.leaves
    .map((leaf) => {
      const poly = ensurePositiveWinding(leaf.map(roundPt));
      const area = Math.abs(signedArea(poly));
      const c = polygonCentroid(poly);
      return { poly, area, c, dCore: dist(c, [cx, cy]) };
    })
    .filter(
      (r) =>
        r.poly.length >= 3 &&
        r.area >= 240 &&
        pointInPolyCache(r.c[0], r.c[1], hullCache) &&
        (waterCaches.length === 0 || !pointInAnyWater(r.c[0], r.c[1], waterCaches, 2.5)),
    )
    .sort((a, b) => a.dCore - b.dCore);

  let plazaCreated = false;
  let totalBldgs = 0;
  const maxTownBldgs = 440;
  const commRoofs = ['#b87d5e', '#c38867', '#ac7356', '#be8363'];
  const resRoofs = ['#b28a6c', '#a67f62', '#bc9475', '#9e785e'];
  const workRoofs = ['#917763', '#876e5c', '#9b816c'];

  for (let li = 0; li < leafRecs.length; li += 1) {
    const rec = leafRecs[li];
    if (!plazaCreated && rec.area >= 400) {
      plazaCreated = true;
      blocks.push({
        id: 'town-market-plaza',
        kind: 'plaza',
        zoneArchetype: 'commercial_bustling',
        polygon: closeRing(rec.poly),
        buildings: [],
      });
      continue;
    }
    const isComm = rec.dCore < rxTown * 0.45;
    const isWork = !isComm && li % 5 === 0;
    const blkKind: StreetBlockKind = isComm ? 'commercial' : isWork ? 'workshop' : 'residential';
    const zoneArch: CityUrbanZoneArchetype = isComm
      ? 'commercial_bustling'
      : isWork
        ? 'workshop_harbor'
        : 'residential_middle';
    const palette = isComm ? commRoofs : isWork ? workRoofs : resRoofs;

    // Pack perimeter + light interior buildings strictly inside block & strictly clear of all streets & water (median ~115-155 m²!)
    const blkBldgs: StreetBuildingFootprint[] = [];
    const inner = insetConvexPolyFast(rec.poly, 1.2, 1) ?? insetPolygonByHalfPlanes(rec.poly, 1.2);
    const workPoly = inner.length >= 3 ? inner : rec.poly;
    const n = workPoly.length;
    for (let ei = 0; ei < n && totalBldgs < maxTownBldgs; ei += 1) {
      const a = workPoly[ei];
      const b = workPoly[(ei + 1) % n];
      const edx = b[0] - a[0];
      const edy = b[1] - a[1];
      const eLen = Math.hypot(edx, edy);
      if (eLen < 5.5) continue;
      const tx = edx / eLen;
      const ty = edy / eLen;
      let inX = -ty;
      let inY = tx;
      const midX = (a[0] + b[0]) * 0.5;
      const midY = (a[1] + b[1]) * 0.5;
      if ((rec.c[0] - midX) * inX + (rec.c[1] - midY) * inY < 0) {
        inX = -inX;
        inY = -inY;
      }
      const ang = Math.atan2(ty, tx);
      let cursor = 1.2;
      while (cursor + 4.4 < eLen - 0.8 && totalBldgs < maxTownBldgs) {
        const bw = mToU(rng.range(8.6, 12.8), mpu);
        const bd = mToU(rng.range(10.2, 14.8), mpu);
        if (cursor + bw > eLen - 0.6) break;
        const bx = a[0] + tx * (cursor + bw * 0.5) + inX * (bd * 0.5 + 0.4);
        const by = a[1] + ty * (cursor + bw * 0.5) + inY * (bd * 0.5 + 0.4);
        const fpOpen = makeRectPoly(bx, by, bw * 0.5, bd * 0.5, ang).map(roundPt);
        const allInside = fpOpen.every((p) => pointInOpenPolyXY(p[0], p[1], rec.poly));
        if (allInside && isRuralBuildingClear(fpOpen, streets, waterCaches, placedPolys, 0.75, 0.55)) {
          placedPolys.push({ open: fpOpen, box: bboxOfPts(fpOpen) });
          blkBldgs.push({
            id: `t-b-${totalBldgs}`,
            polygon: closeRing(ensurePositiveWinding(fpOpen)),
            kind: blkKind,
            roofColor: palette[totalBldgs % palette.length],
            heightTier: isComm && rng.chance(0.45) ? 2 : rng.chance(0.18) ? 2 : 1,
            ridgeAngle: r2(ang),
            zoneArchetype: zoneArch,
          });
          totalBldgs += 1;
        }
        cursor += bw + rng.range(0.55, 1.35);
      }
    }

    if (blkBldgs.length > 0) {
      blocks.push({
        id: `town-blk-${blocks.length}`,
        kind: blkKind,
        zoneArchetype: zoneArch,
        polygon: closeRing(rec.poly),
        buildings: blkBldgs,
      });
    } else if (!plazaCreated) {
      plazaCreated = true;
      blocks.push({
        id: 'town-market-plaza',
        kind: 'plaza',
        zoneArchetype: 'commercial_bustling',
        polygon: closeRing(rec.poly),
        buildings: [],
      });
    }
  }

  // Fallback market plaza if none yet
  if (!plazaCreated) {
    const pPoly = closeRing(ensurePositiveWinding(makeRectPoly(cx, cy, 24, 18, 0).map(roundPt)));
    blocks.unshift({
      id: 'town-market-plaza',
      kind: 'plaza',
      zoneArchetype: 'commercial_bustling',
      polygon: pPoly,
      buildings: [],
    });
  }

  // 4. Organic surrounding farmland patchwork strictly outside water (area > 2400, varied irregular shapes)
  const farms = buildOrganicPatchworkFarms(width, height, cx, cy, rxTown + 18, ryTown + 16, streets, waterCaches, rng);
  for (const f of farms) blocks.push(f);

  // Market stalls inside the market plaza & clustered trees strictly clear of water/buildings/roads
  const marketStalls = buildMarketStalls(blocks, mpu, rng.fork('town-stalls'), [], [], waterCaches);
  const trees: StreetTreeDot[] = [];
  for (let c = 0; c < 14; c += 1) {
    const ca = (c / 14) * Math.PI * 2 + rng.range(-0.2, 0.2);
    const cr = rng.range(rxTown + 35, rxTown + 190);
    const gcx = cx + Math.cos(ca) * cr;
    const gcy = cy + Math.sin(ca) * cr * 0.72;
    const cid = `cl-town-${c}`;
    for (let k = 0; k < 5; k += 1) {
      const a = rng.range(0, Math.PI * 2);
      const r = rng.range(3, 18);
      const tx = clamp(gcx + Math.cos(a) * r, 10, width - 10);
      const ty = clamp(gcy + Math.sin(a) * r, 10, height - 10);
      if (streets.some((st) => minDistToPolylineXY(tx, ty, st.points) < st.width * 0.5 + 5)) continue;
      if (waterCaches.some((wc) => pointInPolyCache(tx, ty, wc) || polyCacheWithinDist(tx, ty, wc, 6))) continue;
      if (pointInPolyCache(tx, ty, hullCache)) continue;
      trees.push({ position: roundPt([tx, ty]), radius: r2(rng.range(3.6, 6.0)), kind: 'grove', clusterId: cid });
    }
  }

  const rawTownLabels: StreetDistrictLabel[] = [
    { name: '中央集市广场', position: roundPt([cx, cy]), kind: 'commercial', zoneArchetype: 'commercial_bustling' },
    { name: isCoastalTown ? '海滨渔商码头' : '东街商坊', position: roundPt([cx + 105, cy - 18]), kind: 'commercial', zoneArchetype: 'commercial_bustling' },
    { name: isRiverTown ? '河畔水磨工坊' : '西厢工坊', position: roundPt([cx - 105, cy + 22]), kind: 'workshop', zoneArchetype: 'workshop_harbor' },
    { name: '北关民居', position: roundPt([cx - 12, cy - 92]), kind: 'residential', zoneArchetype: 'residential_middle' },
  ];
  const townLabels = rawTownLabels.filter(
    (dl) => !waterCaches.some((wc) => pointInPolyCache(dl.position[0], dl.position[1], wc)),
  );

  const streetLayout: StreetLayoutScene = {
    settlementKind: 'town',
    style: 'rural_village',
    morphology: 'organic_medieval',
    metersPerUnit: mpu,
    cityScale: 'town',
    prosperity: 'bustling',
    waterFeatures,
    streets,
    blocks,
    marketStalls,
    trees,
    districtLabels: townLabels,
    coreCenter: roundPt([cx, cy]),
    microContours: buildMicroContours(width, height, seed),
  };

  return {
    streetLayout,
    settlements: [
      {
        id: 'center-settlement',
        name: placeBaseTitle,
        kind: 'town',
        position: roundPt([cx, cy]),
        population: rng.nextInt(3200, 9500),
        importance: 3,
        status: 'thriving',
        source: 'generated',
      },
    ],
    routes: [],
    annotations: [],
    urbanBoundaryRing: townHull,
    ringRolesByBlockId: new Map(),
    wallSegCaches: [],
    zonePlan: null,
  };
}

/**
 * Wave 2 `[CITY-P0-1b]`: Modern airfield layout (`settlementKind === 'airport'`) with
 * dead-straight hardened main runway (>= 450m x >= 28m), parallel taxiway + cross connectors,
 * concrete apron plaza, terminal (`category === 'station'`) & control tower landmarks,
 * modern hangar/cargo blocks, access highway to parent anchors, and ZERO medieval farmland.
 */
function buildAirportLayout(
  placeBaseTitle: string,
  width: number,
  height: number,
  anchors: readonly BoundaryAnchor[],
  config: ResolvedCityConfig,
  seed: string,
  rng: Prng,
): BuiltCityBundle {
  const mpu = config.metersPerUnit; // 3.0 m/u
  const cx = width * 0.5;
  const cy = height * 0.5;

  const runwayY = r2(cy + 115);
  const runwayHalfLen = 420; // 840u = 2,520m (>= 450m)
  const runwayW = r2(Math.max(14.0, mToU(42, mpu))); // 42m (>= 28m)
  const taxiY = r2(runwayY - 58);
  const taxiW = r2(Math.max(7.2, mToU(22, mpu)));

  const streets: StreetSegment[] = [
    {
      id: 'st-runway-main',
      kind: 'arterial',
      name: '主跑道 09/27',
      isLandmarkStreet: true,
      points: [
        [r2(cx - runwayHalfLen), runwayY],
        [r2(cx + runwayHalfLen), runwayY],
      ],
      width: runwayW,
    },
    {
      id: 'st-taxiway-parallel',
      kind: 'street',
      name: '平行滑行道',
      points: [
        [r2(cx - runwayHalfLen + 40), taxiY],
        [r2(cx + runwayHalfLen - 40), taxiY],
      ],
      width: taxiW,
    },
  ];

  // 4 crisp perpendicular taxiway connectors linking main runway and parallel taxiway
  for (const [ci, xOff] of [-310, -115, 115, 310].entries()) {
    streets.push({
      id: `st-taxi-conn-${ci}`,
      kind: 'street',
      points: [
        [r2(cx + xOff), runwayY],
        [r2(cx + xOff), taxiY],
      ],
      width: r2(taxiW * 0.88),
    });
  }

  // Concrete apron plaza north of parallel taxiway
  const apronPoly = closeRing(
    ensurePositiveWinding([
      [r2(cx - 230), r2(taxiY - 96)],
      [r2(cx + 230), r2(taxiY - 96)],
      [r2(cx + 230), r2(taxiY - 12)],
      [r2(cx - 230), r2(taxiY - 12)],
    ]),
  );
  const blocks: StreetBlockZone[] = [
    {
      id: 'blk-airport-apron',
      kind: 'plaza',
      zoneArchetype: 'commercial_bustling',
      polygon: apronPoly,
      buildings: [],
    },
  ];

  // Terminal & Control Tower landmarks
  const terminalCenter: Vec2 = [r2(cx), r2(taxiY - 134)];
  const terminalFp = closeRing(ensurePositiveWinding(makeRectPoly(terminalCenter[0], terminalCenter[1], 112, 24, 0).map(roundPt)));
  const towerCenter: Vec2 = [r2(cx + 168), r2(taxiY - 132)];
  const towerFp = closeRing(ensurePositiveWinding(makeRectPoly(towerCenter[0], towerCenter[1], 16, 16, 0).map(roundPt)));

  const landmarks: RenderedCityLandmark[] = [
    {
      id: 'lm-airport-terminal',
      entityId: 'lm-ent-airport-terminal',
      name: `${placeBaseTitle}航站楼`,
      category: 'station',
      size: 'monumental',
      position: terminalCenter,
      footprint: terminalFp,
      accentColor: '#9fb0ba',
      roofColor: '#9aaab4',
      summary: '现代化钢构玻璃航站楼，设有多座廊桥登机口与候机大厅。',
    },
    {
      id: 'lm-airport-tower',
      entityId: 'lm-ent-airport-tower',
      name: '航空管制塔台',
      category: 'guardhouse',
      size: 'medium',
      position: towerCenter,
      footprint: towerFp,
      accentColor: '#b0a698',
      roofColor: '#a79e90',
      summary: '全景雷达空管指挥塔台，统筹跑道起降与空域调度。',
    },
  ];

  // Modern access highway connecting terminal forecourt north to parent road anchors (or north edge)
  const forecourtHub: Vec2 = [r2(cx), r2(terminalCenter[1] - 48)];
  streets.push({
    id: 'st-airport-loop',
    kind: 'arterial',
    name: '航站楼高架联络道',
    points: [
      [r2(cx - 170), forecourtHub[1]],
      forecourtHub,
      [r2(cx + 170), forecourtHub[1]],
    ],
    width: r2(mToUClamped(16, mpu, 4.5, 6.2)),
  });

  const roadAnchors = anchors.filter((a) => a.kind === 'road' || a.kind === 'railway');
  if (roadAnchors.length > 0) {
    roadAnchors.forEach((anchor, ai) => {
      const target: Vec2 = roundPt(
        Array.isArray(anchor.position) && anchor.position.length === 2
          ? [clamp(anchor.position[0], 0, width), clamp(anchor.position[1], 0, height)]
          : [
              anchor.edge === 'west' ? 0 : anchor.edge === 'east' ? width : clamp(anchor.edgeOffset * width, 0, width),
              anchor.edge === 'north' ? 0 : anchor.edge === 'south' ? height : clamp(anchor.edgeOffset * height, 0, height),
            ],
      );
      const pts = buildCurvedArterial(forecourtHub, target, false, rng.range(12, 26), rng);
      pts[pts.length - 1] = target;
      streets.push({
        id: `st-airport-access-${ai}`,
        kind: anchor.kind === 'railway' ? 'rail' : 'arterial',
        points: pts,
        width: anchor.kind === 'railway' ? 4.5 : 5.8,
      });
    });
  } else {
    streets.push({
      id: 'st-airport-access-0',
      kind: 'arterial',
      name: '空港快速干道',
      points: [forecourtHub, [r2(cx), 0]],
      width: 6.2,
    });
  }

  // Hangars & cargo maintenance buildings flanking the west/east apron (0 farms, 0 road collisions!)
  const hangarSpecs: Array<{ x: number; y: number; hw: number; hh: number; kind: StreetBlockKind }> = [
    { x: cx - 320, y: taxiY - 56, hw: 44, hh: 24, kind: 'workshop' },
    { x: cx - 320, y: taxiY - 118, hw: 40, hh: 20, kind: 'workshop' },
    { x: cx + 310, y: taxiY - 56, hw: 46, hh: 24, kind: 'workshop' },
    { x: cx + 310, y: taxiY - 118, hw: 38, hh: 20, kind: 'commercial' },
    { x: cx - 180, y: terminalCenter[1] - 96, hw: 34, hh: 18, kind: 'commercial' },
    { x: cx + 180, y: terminalCenter[1] - 96, hw: 34, hh: 18, kind: 'commercial' },
  ];
  hangarSpecs.forEach((hs, hi) => {
    const poly = closeRing(ensurePositiveWinding(makeRectPoly(hs.x, hs.y, hs.hw, hs.hh, 0).map(roundPt)));
    const bPoly = closeRing(ensurePositiveWinding(makeRectPoly(hs.x, hs.y, hs.hw - 3, hs.hh - 3, 0).map(roundPt)));
    blocks.push({
      id: `blk-hangar-${hi}`,
      kind: hs.kind,
      zoneArchetype: hs.kind === 'workshop' ? 'workshop_harbor' : 'commercial_bustling',
      polygon: poly,
      buildings: [
        {
          id: `air-b-${hi}`,
          polygon: bPoly,
          kind: hs.kind,
          roofColor: hs.kind === 'workshop' ? '#8c949a' : '#9aa4aa',
          heightTier: 2,
          ridgeAngle: 0,
          zoneArchetype: hs.kind === 'workshop' ? 'workshop_harbor' : 'commercial_bustling',
        },
      ],
    });
  });

  const boundaryRing = closeRing(ensurePositiveWinding(makeRectPoly(cx, cy, 520, 320, 0).map(roundPt)));
  const streetLayout: StreetLayoutScene = {
    settlementKind: 'airport',
    style: 'rural_village',
    groundTint: '#d8dcd4',
    morphology: 'imperial_grid',
    metersPerUnit: mpu,
    cityScale: 'grand_city',
    prosperity: 'bustling',
    walls: [],
    waterFeatures: [],
    streets,
    blocks,
    landmarks,
    districtLabels: [
      { name: '航站楼枢纽区', position: roundPt([cx, terminalCenter[1] - 24]), kind: 'core', zoneArchetype: 'royal_civic' },
      { name: '停机坪与机库区', position: roundPt([cx - 280, taxiY - 60]), kind: 'workshop', zoneArchetype: 'workshop_harbor' },
      { name: '主跑道起降区', position: roundPt([cx, runwayY + 34]), kind: 'commercial', zoneArchetype: 'commercial_bustling' },
    ],
    trees: [],
    coreCenter: roundPt([cx, cy]),
    microContours: buildMicroContours(width, height, seed),
  };

  return {
    streetLayout,
    settlements: [
      {
        id: 'center-settlement',
        name: placeBaseTitle,
        kind: 'airport',
        position: roundPt([cx, cy]),
        population: 4500,
        importance: 4,
        status: 'thriving',
        source: 'generated',
      },
      ...landmarks.map((lm) => ({
        id: lm.entityId,
        name: lm.name,
        kind: 'landmark' as const,
        position: lm.position,
        population: 500,
        importance: 3,
        status: 'thriving' as const,
        source: 'generated' as const,
      })),
    ],
    routes: [],
    annotations: [],
    urbanBoundaryRing: boundaryRing,
    ringRolesByBlockId: new Map(),
    wallSegCaches: [],
    zonePlan: null,
  };
}

/**
 * Wave 2 `[CITY-P0-1b]`: Ancient ruined settlement (`settlementKind === 'ruin'`) with
 * broken/breached segmented walls (`wall.segments.length >= 2`), collapsed rubble footprints,
 * overgrown park/plaza ruins, ZERO active cultivated farms, and default population 0.
 */
function buildRuinLayout(
  placeBaseTitle: string,
  width: number,
  height: number,
  anchors: readonly BoundaryAnchor[],
  config: ResolvedCityConfig,
  seed: string,
  rng: Prng,
): BuiltCityBundle {
  const mpu = config.metersPerUnit; // 1.4 m/u
  const cx = width * 0.5 + rng.range(-20, 20);
  const cy = height * 0.5 + rng.range(-16, 16);
  const rx = 250;
  const ry = 195;

  const fullHull = buildOrganicClosedHull(cx, cy, rx, ry, 'organic_medieval', false, undefined, rng, {
    width,
    height,
    pad: 80,
  });
  const openHull = stripClosingDuplicate(fullHull);
  const nH = openHull.length;

  // Break ancient wall into 5 weathered, breached stone wall segments with genuine rubble gaps!
  const segments: Vec2[][] = [];
  const bastions: Vec2[] = [];
  const segCount = 5;
  const stride = Math.floor(nH / segCount);
  for (let s = 0; s < segCount; s += 1) {
    const startI = s * stride + rng.nextInt(1, 3);
    const segLenIdx = Math.max(5, Math.floor(stride * rng.range(0.46, 0.64)));
    const seg: Vec2[] = [];
    for (let k = 0; k < segLenIdx; k += 1) {
      seg.push(roundPt(openHull[(startI + k) % nH]));
    }
    if (seg.length >= 3) {
      segments.push(seg);
      bastions.push(seg[0], seg[seg.length - 1]);
    }
  }
  const brokenWall: StreetWallRing = {
    outerRing: fullHull,
    segments,
    gates: [],
    bastions,
    thickness: 5.4,
    ringRole: 'outer',
    label: '残破古城垣',
    hasMoat: false,
  };

  // Cracked overgrown trails passing through breached wall gaps toward parent road anchors
  const streets: StreetSegment[] = [];
  const roadAnchors = anchors.filter((a) => a.kind === 'road' || a.kind === 'railway');
  if (roadAnchors.length > 0) {
    roadAnchors.forEach((a, ai) => {
      const target: Vec2 = roundPt(
        Array.isArray(a.position) && a.position.length === 2 ? a.position : [cx, 0],
      );
      const pts = buildCurvedArterial(roundPt([cx, cy]), target, false, rng.range(20, 44), rng);
      pts[pts.length - 1] = target;
      streets.push({ id: `st-ruin-trail-${ai}`, kind: 'dirt_path', points: pts, width: 3.8 });
    });
  } else {
    for (const [ti, ang] of [-Math.PI * 0.65, 0.25, Math.PI * 0.72].entries()) {
      const endPt: Vec2 = [
        clamp(cx + Math.cos(ang) * 440, 20, width - 20),
        clamp(cy + Math.sin(ang) * 340, 20, height - 20),
      ];
      streets.push({
        id: `st-ruin-trail-${ti}`,
        kind: 'dirt_path',
        points: buildCurvedArterial(roundPt([cx, cy]), roundPt(endPt), false, rng.range(24, 48), rng),
        width: 3.6,
      });
    }
  }

  // Overgrown central ruined plaza + reclaimed park clearings + collapsed rubble foundations (0 farms!)
  const blocks: StreetBlockZone[] = [];
  const forumPts: Vec2[] = [];
  for (let k = 0; k < 8; k += 1) {
    const a = (k / 8) * Math.PI * 2;
    const rad = rng.range(36, 48);
    forumPts.push(roundPt([cx + Math.cos(a) * rad, cy + Math.sin(a) * rad * 0.8]));
  }
  blocks.push({
    id: 'ruin-ancient-forum',
    kind: 'plaza',
    zoneArchetype: 'royal_civic',
    polygon: closeRing(ensurePositiveWinding(forumPts)),
    buildings: [],
  });

  const placedPolys: Array<{ open: Vec2[]; box: BBox4 }> = [];
  const rubblePalette = ['#8f8a80', '#837e75', '#999488', '#7d7870'];
  for (let ri = 0; ri < 10; ri += 1) {
    const ang = (ri / 10) * Math.PI * 2 + rng.range(-0.18, 0.18);
    const rad = rng.range(82, 165);
    const bx = cx + Math.cos(ang) * rad;
    const by = cy + Math.sin(ang) * rad * 0.78;
    const bPoly = closeRing(
      ensurePositiveWinding(makeRectPoly(bx, by, rng.range(22, 36), rng.range(16, 26), rng.range(-0.5, 0.5)).map(roundPt)),
    );
    const bldgs: StreetBuildingFootprint[] = [];
    for (let k = 0; k < 2; k += 1) {
      const rx0 = bx + rng.range(-12, 12);
      const ry0 = by + rng.range(-9, 9);
      const fpOpen = makeRectPoly(rx0, ry0, rng.range(4.2, 7.5), rng.range(3.5, 6.0), rng.range(-0.5, 0.5)).map(roundPt);
      if (isRuralBuildingClear(fpOpen, streets, [], placedPolys, 1.0, 1.6)) {
        placedPolys.push({ open: fpOpen, box: bboxOfPts(fpOpen) });
        bldgs.push({
          id: `ruin-b-${ri}-${k}`,
          polygon: closeRing(ensurePositiveWinding(fpOpen)),
          kind: 'workshop',
          roofColor: rubblePalette[(ri + k) % rubblePalette.length],
          heightTier: 1,
          ridgeAngle: r2(rng.range(-0.5, 0.5)),
          zoneArchetype: 'workshop_harbor',
        });
      }
    }
    blocks.push({
      id: `ruin-sector-${ri}`,
      kind: ri % 3 === 0 ? 'park' : 'workshop',
      zoneArchetype: 'workshop_harbor',
      polygon: bPoly,
      buildings: ri % 3 === 0 ? [] : bldgs,
    });
  }

  // Dense reclaiming groves & wild woodland around and inside the ancient ruins
  const trees: StreetTreeDot[] = [];
  for (let c = 0; c < 18; c += 1) {
    const ca = (c / 18) * Math.PI * 2 + rng.range(-0.22, 0.22);
    const cr = rng.range(65, 360);
    const gcx = cx + Math.cos(ca) * cr;
    const gcy = cy + Math.sin(ca) * cr * 0.74;
    const cid = `cl-ruin-${c}`;
    for (let k = 0; k < 5; k += 1) {
      const a = rng.range(0, Math.PI * 2);
      const r = rng.range(3, 18);
      const tx = clamp(gcx + Math.cos(a) * r, 10, width - 10);
      const ty = clamp(gcy + Math.sin(a) * r, 10, height - 10);
      if (streets.some((st) => minDistToPolylineXY(tx, ty, st.points) < 6)) continue;
      trees.push({ position: roundPt([tx, ty]), radius: r2(rng.range(3.8, 6.8)), kind: 'grove', clusterId: cid });
    }
  }

  const streetLayout: StreetLayoutScene = {
    settlementKind: 'ruin',
    style: 'rural_village',
    groundTint: '#cfcbb8',
    morphology: 'organic_medieval',
    metersPerUnit: mpu,
    wall: brokenWall,
    walls: [brokenWall],
    waterFeatures: [],
    streets,
    blocks,
    trees,
    districtLabels: [
      { name: '崩塌神殿广场', position: roundPt([cx, cy]), kind: 'core', zoneArchetype: 'royal_civic' },
      { name: '荒草石垣区', position: roundPt([cx + 125, cy - 65]), kind: 'park', zoneArchetype: 'workshop_harbor' },
    ],
    coreCenter: roundPt([cx, cy]),
    microContours: buildMicroContours(width, height, seed),
  };

  return {
    streetLayout,
    settlements: [
      {
        id: 'center-settlement',
        name: placeBaseTitle,
        kind: 'ruin',
        position: roundPt([cx, cy]),
        population: 0,
        importance: 2,
        status: 'ruined',
        source: 'generated',
      },
    ],
    routes: [],
    annotations: [],
    urbanBoundaryRing: fullHull,
    ringRolesByBlockId: new Map(),
    wallSegCaches: buildWallSegCaches([brokenWall], 5.0),
    zonePlan: null,
  };
}

function buildCityByMorphology(
  settlementKind: SettlementKind,
  placeBaseTitle: string,
  width: number,
  height: number,
  anchors: readonly BoundaryAnchor[],
  config: ResolvedCityConfig,
  seed: string,
  rng: Prng,
): BuiltCityBundle {
  if (config.isRuralVillage) {
    if (settlementKind === 'airport') {
      return buildAirportLayout(placeBaseTitle, width, height, anchors, config, seed, rng);
    }
    if (settlementKind === 'ruin') {
      return buildRuinLayout(placeBaseTitle, width, height, anchors, config, seed, rng);
    }
    if (settlementKind === 'town') {
      return buildMarketTownLayout(placeBaseTitle, width, height, anchors, config, seed, rng);
    }
    return buildRuralVillage(settlementKind, placeBaseTitle, width, height, anchors, config, rng);
  }

  const isHarbor = config.morphology === 'crescent_harbor' || config.waterFeatureMode === 'coastal_harbor';
  const seaEdge = config.seaEdge ?? 'south';
  const isObliqueHarbor = isHarbor && config.seaAngleRad !== undefined && minCardinalDiffDeg(config.seaAngleRad) > 12;
  const jitterX = config.cityScale === 'megacity' ? 0.022 : 0.055;
  const jitterY = config.cityScale === 'megacity' ? 0.020 : 0.04;
  const baseCx = isHarbor
    ? isObliqueHarbor
      ? width * 0.5 - Math.cos(config.seaAngleRad!) * width * 0.08
      : seaEdge === 'east'
        ? width * 0.42
        : seaEdge === 'west'
          ? width * 0.58
          : width * 0.5
    : width * 0.5;
  const baseCy = isHarbor
    ? isObliqueHarbor
      ? height * 0.48 - Math.sin(config.seaAngleRad!) * height * 0.08
      : seaEdge === 'north'
        ? height * 0.58
        : seaEdge === 'south'
          ? height * 0.42
          : height * 0.48
    : height * 0.48;
  const coreCenter: Vec2 = [
    baseCx + rng.range(-width * jitterX, width * jitterX),
    baseCy + rng.range(-height * jitterY, height * jitterY),
  ];

  // STEP 1 — Water, Winding Variable-Width Rivers, Sandbars & Continuous Stone Quay
  const water = buildWaterStep(width, height, coreCenter, config, anchors, rng);

  // STEP 2 — Organic Curved Walls (opened around quays / bridges) + Patrol Buffer
  const wallRes = buildWallsStep(width, height, coreCenter, config, water, anchors, rng);

  // STEP 2a — Clamp walled coastal-harbor piers strictly inside ACTUAL coastal wall terminal endpoints (all 360° directions!)
  if (isHarbor && wallRes.walls.length > 0 && water.harborCoastline && water.waterFeatures[0]) {
    const w0 = wallRes.walls[0];
    const wSeaEdge = water.harborSeaEdge ?? 'south';
    const wSeaDir = water.harborSeaDir ?? [0, 1];
    const wOblique = Boolean(water.harborIsOblique);
    const isVertCoast = !wOblique && (wSeaEdge === 'east' || wSeaEdge === 'west');
    const tangX = -wSeaDir[1];
    const tangY = wSeaDir[0];
    const coordOf = (p: Vec2): number =>
      wOblique ? p[0] * tangX + p[1] * tangY : isVertCoast ? p[1] : p[0];
    const coastTerms: Vec2[] = [];
    for (const t of w0.watergateTowers ?? []) {
      if (minDistToPolylineXY(t[0], t[1], water.harborCoastline) <= 44) {
        coastTerms.push(t);
      }
    }
    if (coastTerms.length < 2 && w0.segments && w0.segments.length > 0) {
      for (const seg of w0.segments) {
        if (seg.length < 2) continue;
        for (const ep of [seg[0], seg[seg.length - 1]]) {
          if (minDistToPolylineXY(ep[0], ep[1], water.harborCoastline) <= 52) {
            coastTerms.push(ep);
          }
        }
      }
    }
    let coastMinC: number;
    let coastMaxC: number;
    if (coastTerms.length >= 2) {
      coastMinC = Math.min(...coastTerms.map(coordOf));
      coastMaxC = Math.max(...coastTerms.map(coordOf));
    } else {
      const outerOpen = stripClosingDuplicate(w0.outerRing);
      const nearCoast = outerOpen.filter((p) => minDistToPolylineXY(p[0], p[1], water.harborCoastline!) <= 64);
      const refPts = nearCoast.length >= 2 ? nearCoast : outerOpen;
      const coords = refPts.map(coordOf);
      coastMinC = Math.min(...coords);
      coastMaxC = Math.max(...coords);
    }
    const seaAnchor = anchors.find((a) => a.kind === 'sea_lane' || a.kind === 'coastline');
    water.waterFeatures[0].piers = buildAnchoredHarborPiers(
      water.harborCoastline,
      width,
      rng.fork('harbor-piers-clamped'),
      seaAnchor,
      coastMinC + 28,
      coastMaxC - 28,
      wSeaDir,
      wSeaEdge,
      wOblique,
      height,
    );
  }
  // STEP 2b — On canal cities, prune any canal bridge or pier sitting outside the outer wall (0 dead-end farmland bridges!)
  if (
    (config.morphology === 'canal_venice' || config.waterFeatureMode === 'canal_network') &&
    wallRes.walls.length > 0
  ) {
    const outerCache = buildPolyCache(wallRes.walls[0].outerRing);
    const isInsideSafe = (pt: Vec2, margin: number): boolean =>
      pointInPolyCache(pt[0], pt[1], outerCache) && minDistToOpenRing(pt[0], pt[1], outerCache.open) >= margin;
    const keptBridgeKeys = new Set<string>();
    water.bridgeSpecs = water.bridgeSpecs.filter((bs) => {
      const ok = isInsideSafe(bs.spec.position, 14) && isInsideSafe(bs.a, 8) && isInsideSafe(bs.b, 8);
      if (ok) keptBridgeKeys.add(`${bs.waterId}|${bs.spec.position[0]}|${bs.spec.position[1]}`);
      return ok;
    });
    for (const wf of water.waterFeatures) {
      if (wf.kind !== 'canal') continue;
      if (wf.bridges) {
        wf.bridges = wf.bridges.filter((br) => {
          const halfL = (br.length ?? 20) * 0.5;
          const e1: Vec2 = [br.position[0] + Math.cos(br.angle) * halfL, br.position[1] + Math.sin(br.angle) * halfL];
          const e2: Vec2 = [br.position[0] - Math.cos(br.angle) * halfL, br.position[1] - Math.sin(br.angle) * halfL];
          return isInsideSafe(br.position, 14) && isInsideSafe(e1, 6) && isInsideSafe(e2, 6);
        });
      }
      if (wf.piers) {
        wf.piers = wf.piers.filter((pier) => pier.every((p) => isInsideSafe(p, 16)));
      }
    }
  }

  // STEP 2.5 — 6-Archetype Contiguous Urban Zone Planner (syncs districts, landmarks, streets & blocks!)
  const zonePlan = buildCityZonePlan(
    coreCenter,
    config,
    water,
    wallRes.walls,
    wallRes.urbanBoundaryRing,
    seed,
  );

  // STEP 3 — Gate-to-Core Staggered T/Y Arterials + Non-Uniform Bridges + External Gate Roads
  const l1Streets = buildArterialsAndExternalRoads(
    width,
    height,
    coreCenter,
    config,
    water,
    wallRes.walls,
    anchors,
    rng,
  );

  // STEP 4 — Dry-ground ward cuts + zone-aware megacity BSP blocks + connected farmland
  const sub = buildBlocksAndAlleys(
    width,
    height,
    coreCenter,
    config,
    water,
    wallRes.walls,
    wallRes.urbanBoundaryRing,
    l1Streets,
    rng,
    { farmland: true, zonePlan },
  );

  const districtLabels = buildDistrictLabels(
    config,
    coreCenter,
    wallRes.urbanBoundaryRing,
    water.waterCaches,
    wallRes.wallSegCaches,
    zonePlan,
    sub.blocks,
  );
  const microContours = buildMicroContours(width, height, seed);

  const style: StreetLayoutScene['style'] =
    config.morphology === 'crescent_harbor' || settlementKind === 'port' ? 'port_city' : 'walled_city';

  const streetLayout: StreetLayoutScene = {
    settlementKind,
    style,
    morphology: config.morphology,
    metersPerUnit: config.metersPerUnit,
    cityScale: config.cityScale,
    prosperity: config.prosperity,
    ...(wallRes.walls.length > 0 ? { wall: wallRes.walls[0], walls: wallRes.walls } : { walls: [] }),
    waterFeatures: water.waterFeatures,
    streets: [...l1Streets, ...sub.blockStreets],
    blocks: sub.blocks,
    suburbZones: sub.suburbZones,
    districtLabels,
    marketStalls: [],
    trees: [],
    microContours,
    coreCenter: roundPt(coreCenter),
  };

  const routes: RouteEntity[] = [];
  const harborWf = water.waterFeatures.find((wf) => wf.kind === 'harbor');
  const seaDir = water.harborSeaDir ?? [0, 1];
  if (harborWf && harborWf.piers && harborWf.piers.length > 0) {
    for (const anchor of anchors) {
      if (anchor.kind !== 'sea_lane') continue;
      const startPt: Vec2 = anchor.position;
      let bestTip: Vec2 = harborWf.piers[0][2] ?? harborWf.piers[0][0];
      let bestD = Infinity;
      for (const pier of harborWf.piers) {
        const tip = pier[2] ?? pier[0];
        const d = dist(startPt, tip);
        if (d < bestD) {
          bestD = d;
          bestTip = tip;
        }
      }
      const midPt: Vec2 = [
        clamp((startPt[0] + bestTip[0]) * 0.5 + seaDir[0] * 28, 4, width - 4),
        clamp((startPt[1] + bestTip[1]) * 0.5 + seaDir[1] * 28, 4, height - 4),
      ];
      routes.push({
        id: `route-sea-${anchor.id}`,
        name: anchor.label?.trim() || '港湾航线',
        kind: 'sea_lane',
        waypoints: [roundPt(startPt), roundPt(midPt), roundPt(bestTip)],
        status: 'active',
        source: 'generated',
      });
    }
  }

  return {
    streetLayout,
    settlements: [
      {
        id: 'center-settlement',
        name: placeBaseTitle,
        kind: settlementKind,
        position: roundPt(coreCenter),
        population: config.cityScale === 'megacity' ? 1200000 : 120000,
        importance: config.cityScale === 'megacity' ? 5 : 4,
        status: 'thriving',
        source: 'generated',
      },
    ],
    routes,
    annotations: [],
    urbanBoundaryRing: wallRes.urbanBoundaryRing,
    ringRolesByBlockId: sub.ringRolesByBlockId,
    wallSegCaches: wallRes.wallSegCaches,
    zonePlan,
  };
}

/* -------------------------------------------------------------------------- */
/* 11. Multi-Tier Vertical Builders (`tiered_citadel`, `stacked_decks`, `B1`) */
/* -------------------------------------------------------------------------- */

interface BuiltTierBundle {
  tier: CityTierSpec;
  streetLayout: StreetLayoutScene;
  settlements: SettlementEntity[];
  routes: RouteEntity[];
  annotations: AnnotationEntity[];
  terraceRing: Vec2[];
  ringRolesByBlockId: Map<string, CityLandmarkRingHint>;
  wallSegCaches: WallSegCache[];
  zonePlan?: CityZonePlan | null;
}

function buildUpperTierBundle(
  tier: CityTierSpec,
  stackMode: CityStackMode,
  settlementKind: SettlementKind,
  placeBaseTitle: string,
  width: number,
  height: number,
  baseRing1F: readonly Vec2[],
  prevRing: readonly Vec2[],
  prevRatio: number,
  surfaceTierCount: number,
  config: ResolvedCityConfig,
  seed: string,
  rng: Prng,
): BuiltTierBundle {
  // Always scale directly against 1F baseRing1F (NEVER cumulatively against prevRing!) so 3F never collapses below 0.45!
  const baseCache = buildPolyCache(baseRing1F);
  const rawRatio = tier.radiusRatio ?? computeDefaultTierRadiusRatio(stackMode, tier.zIndex, surfaceTierCount);
  const ratio =
    stackMode === 'stacked_decks'
      ? clamp(rawRatio, 0.88, 0.98)
      : clamp(Math.min(rawRatio, Math.max(0.48, prevRatio - 0.08)), 0.48, 0.85);
  let shiftY = 0;
  if (stackMode === 'tiered_citadel') {
    const baseRy = Math.max(80, (baseCache.maxY - baseCache.minY) * 0.5);
    const maxSafeShift = Math.max(0, (1.0 - ratio - 0.05) * baseRy);
    shiftY = -Math.min(baseRy * (tier.zIndex === 1 ? 0.19 : 0.22), maxSafeShift);
  }
  const terraceRing = closeRing(
    ensurePositiveWinding(
      scaleRingAround(baseCache.open, baseCache.cx, baseCache.cy, ratio, ratio).map(
        ([px, py]) => roundPt([px, py + shiftY]),
      ),
    ),
  );
  const tOpen = stripClosingDuplicate(terraceRing);
  const tCenter = polygonCentroid(tOpen);
  const findExtremeIdx = (dirY: 1 | -1): number => {
    let bestI = 0;
    let bestScore = -Infinity;
    for (let i = 0; i < tOpen.length; i += 1) {
      const score = (tOpen[i][1] - tCenter[1]) * dirY - Math.abs(tOpen[i][0] - tCenter[0]) * 0.35;
      if (score > bestScore) {
        bestScore = score;
        bestI = i;
      }
    }
    return bestI;
  };
  const sIdx = findExtremeIdx(1);
  const nIdx = findExtremeIdx(-1);
  const sPt = roundPt(tOpen[sIdx]);
  const nPt = roundPt(tOpen[nIdx]);
  const isOrthTier = config.morphology === 'imperial_grid';
  const sAng = computeOutwardNormalAngle(
    sPt,
    tOpen[(sIdx - 1 + tOpen.length) % tOpen.length],
    tOpen[(sIdx + 1) % tOpen.length],
    tCenter,
    isOrthTier,
  );
  const nAng = computeOutwardNormalAngle(
    nPt,
    tOpen[(nIdx - 1 + tOpen.length) % tOpen.length],
    tOpen[(nIdx + 1) % tOpen.length],
    tCenter,
    isOrthTier,
  );
  const wall: StreetWallRing = {
    outerRing: terraceRing,
    gates: [
      { id: `gate-${tier.id}-s`, name: `${tier.shortCode} 南门`, position: sPt, angle: sAng, kind: stackMode === 'stacked_decks' ? 'rail_gate' : 'gate' },
      { id: `gate-${tier.id}-n`, name: `${tier.shortCode} 北门`, position: nPt, angle: nAng, kind: 'gate' },
    ],
    thickness: 6.2,
    ringRole: 'outer',
  };
  const tierSpine: StreetSegment = {
    id: `st-tier-axis-${tier.id}`,
    kind: 'arterial',
    points: [nPt, roundPt(tCenter), sPt],
    width: r2(mToUClamped(20.0, config.metersPerUnit, 3.8, 6.8)),
  };
  const wallSegCaches = buildWallSegCaches([wall], 5.5);
  const emptyWater: WaterBuildResult = {
    waterFeatures: [],
    waterCaches: [],
    quayStreets: [],
    riverCenterlines: [],
    islandPolys: [],
    bridgeSpecs: [],
  };
  const tierZonePlan = buildCityZonePlan(
    tCenter,
    { ...config, waterFeatureMode: 'none' },
    emptyWater,
    [wall],
    terraceRing,
    `${seed}:${tier.id}`,
  );
  const sub = buildBlocksAndAlleys(
    width,
    height,
    tCenter,
    { ...config, waterFeatureMode: 'none' },
    emptyWater,
    [wall],
    terraceRing,
    [tierSpine],
    rng,
    { farmland: false, zonePlan: tierZonePlan },
  );

  const streetLayout: StreetLayoutScene = {
    settlementKind,
    style: 'walled_city',
    morphology: config.morphology,
    metersPerUnit: config.metersPerUnit,
    cityScale: config.cityScale,
    prosperity: config.prosperity,
    ...(stackMode === 'stacked_decks' ? { groundTint: '#D8D5CE' } : {}),
    wall,
    walls: [wall],
    waterFeatures: [],
    streets: [tierSpine, ...sub.blockStreets],
    blocks: sub.blocks,
    coreCenter: roundPt(tCenter),
    tierMeta: {
      layerId: tier.id,
      zIndex: tier.zIndex,
      label: tier.label,
      shortCode: tier.shortCode,
      stackMode,
      radiusRatio: r2(ratio),
      terraceOuterRing: deepClone(terraceRing),
      lowerTierShadowRing: deepClone(prevRing.slice()),
      ...(tier.role ? { role: tier.role } : {}),
    },
  };

  return {
    tier,
    streetLayout,
    settlements: [
      {
        id: `center-${tier.id}`,
        name: `${placeBaseTitle} · ${tier.shortCode}`,
        kind: settlementKind,
        position: roundPt(tCenter),
        population: 12000,
        importance: 4,
        status: 'thriving',
        source: 'generated',
      },
    ],
    routes: [],
    annotations: [],
    terraceRing,
    ringRolesByBlockId: sub.ringRolesByBlockId,
    wallSegCaches,
    zonePlan: tierZonePlan,
  };
}

/**
 * Wave 2 `[CITY-P0-3]`: Distinct B1 underworld cavern architecture — subterranean stone vaults,
 * dark underground canal, dock/workshop/commercial/plaza cavern chambers, and tunnel galleries,
 * with ZERO surface pitched-roof `'residential'` blocks!
 */
function buildUnderworldTierBundle(
  tier: CityTierSpec,
  stackMode: CityStackMode,
  settlementKind: SettlementKind,
  placeBaseTitle: string,
  width: number,
  height: number,
  baseRing: readonly Vec2[],
  mpu: number,
  rng: Prng,
): BuiltTierBundle {
  const bc = buildPolyCache(baseRing);
  const cx = bc.cx;
  const cy = bc.cy;
  const blocks: StreetBlockZone[] = [];
  const streets: StreetSegment[] = [];
  const waterFeatures: StreetWaterFeature[] = [];

  // 1. Subterranean dark canal running beneath the city with 2 stone tunnel bridges
  const canalPts: Vec2[] = [];
  const canalHWs: number[] = [];
  for (let i = 0; i <= 24; i += 1) {
    const t = i / 24;
    const x = clamp(cx - 260 + t * 520, 60, width - 60);
    const y = clamp(cy + 78 + Math.sin(t * Math.PI * 1.8) * 32, 80, height - 80);
    canalPts.push(roundPt([x, y]));
    canalHWs.push(11.5);
  }
  const canalPoly = buildRibbonPolygon(canalPts, canalHWs);
  const canalCache = buildPolyCache(canalPoly);
  const uwBridges: StreetBridgeSpec[] = [0.35, 0.65].map((t) => {
    const s = samplePolylineAtT(canalPts, t);
    return {
      position: roundPt(s.point),
      angle: r2(Math.atan2(s.normal[1], s.normal[0])),
      width: 5.5,
      length: 30,
    };
  });
  waterFeatures.push({
    id: 'wf-underworld-canal',
    kind: 'canal',
    polygon: canalPoly,
    centerline: canalPts,
    bridges: uwBridges,
  });

  // 2. Central subterranean vaulted hub plaza
  const hubPts: Vec2[] = [];
  for (let k = 0; k < 8; k += 1) {
    const a = (k / 8) * Math.PI * 2;
    hubPts.push(roundPt([cx + Math.cos(a) * 34, cy + Math.sin(a) * 28]));
  }
  blocks.push({
    id: 'uw-hub-plaza',
    kind: 'plaza',
    zoneArchetype: 'commercial_bustling',
    polygon: closeRing(ensurePositiveWinding(hubPts)),
    buildings: [],
  });

  // 3. Ring of subterranean vaulted stone chambers strictly using underworld kinds (`dock | workshop | commercial | plaza`, ZERO `residential` & ZERO surface terracotta pitched roofs!)
  const chamberKinds: readonly StreetBlockKind[] = ['workshop', 'commercial', 'dock', 'plaza'];
  const basaltVaultPalette = ['#343848', '#2d3140', '#3d4254', '#313646'];
  let vaultSeq = 0;
  for (let i = 0; i < 12; i += 1) {
    const a = (i / 12) * Math.PI * 2 + rng.range(-0.12, 0.12);
    const r = rng.range(92, 225);
    const px = clamp(cx + Math.cos(a) * r, 85, width - 85);
    const py = clamp(cy + Math.sin(a) * r * 0.72, 85, height - 85);
    if (pointInPolyCache(px, py, canalCache) || polyCacheWithinDist(px, py, canalCache, 18)) continue;
    const chW = rng.range(26, 36);
    const chH = rng.range(20, 28);
    const chAng = rng.range(-0.35, 0.35);
    const poly = closeRing(
      ensurePositiveWinding(makeRectPoly(px, py, chW, chH, chAng).map(roundPt)),
    );
    const nearCanal = polyCacheWithinDist(px, py, canalCache, 62);
    const cKind: StreetBlockKind = nearCanal ? 'dock' : chamberKinds[i % chamberKinds.length];
    const cZone: CityUrbanZoneArchetype =
      cKind === 'commercial' || cKind === 'plaza' ? 'commercial_bustling' : 'workshop_harbor';
    // Build compact subterranean vaulted stone alcoves / carved basalt pillars inside non-plaza chambers
    const chamberVaults: StreetBuildingFootprint[] = [];
    if (cKind !== 'plaza') {
      const ca = Math.cos(chAng);
      const sa = Math.sin(chAng);
      const alcoveOffsets: Array<[number, number, number, number]> = [
        [-chW * 0.42, -chH * 0.38, chW * 0.34, chH * 0.32],
        [chW * 0.42, -chH * 0.38, chW * 0.32, chH * 0.30],
        [-chW * 0.40, chH * 0.38, chW * 0.32, chH * 0.30],
        [chW * 0.40, chH * 0.38, chW * 0.34, chH * 0.32],
      ];
      for (const [ox, oy, hw, hh] of alcoveOffsets) {
        if (rng.chance(0.22)) continue;
        const vx = px + ox * ca - oy * sa;
        const vy = py + ox * sa + oy * ca;
        if (pointInPolyCache(vx, vy, canalCache) || polyCacheWithinDist(vx, vy, canalCache, 10)) continue;
        chamberVaults.push({
          id: `uw-vault-${vaultSeq}`,
          polygon: closeRing(ensurePositiveWinding(makeRectPoly(vx, vy, hw, hh, chAng).map(roundPt))),
          kind: cKind,
          roofColor: basaltVaultPalette[vaultSeq % basaltVaultPalette.length],
          heightTier: 1,
          ridgeAngle: r2(chAng),
          zoneArchetype: cZone,
        });
        vaultSeq += 1;
      }
    }
    blocks.push({
      id: `uw-${i}`,
      kind: cKind,
      zoneArchetype: cZone,
      polygon: poly,
      buildings: chamberVaults,
    });
    const open = stripClosingDuplicate(poly);
    let endPt: Vec2 = [px, py];
    for (let s = 0; s < 40; s += 1) {
      if (polySegDistance(open, cx, cy, endPt[0], endPt[1]) >= 3.4) break;
      endPt = [cx + (endPt[0] - cx) * 0.94, cy + (endPt[1] - cy) * 0.94];
    }
    if (dist([cx, cy], endPt) > 14 && !polyCacheSegCloserThan(canalCache, cx, cy, endPt[0], endPt[1], 2.5)) {
      streets.push({
        id: `uw-st-${i}`,
        kind: 'alley',
        points: [roundPt([cx, cy]), roundPt(endPt)],
        width: 5.2,
      });
    }
  }

  // Main subterranean W-E gallery arterial north of the dark canal + canal-side gallery + 2 stone bridge crossing tunnels
  streets.push({
    id: 'uw-main-gallery',
    kind: 'arterial',
    points: [
      roundPt([clamp(cx - 260, 60, width - 60), cy]),
      roundPt([cx, cy]),
      roundPt([clamp(cx + 260, 60, width - 60), cy]),
    ],
    width: 6.4,
  });
  streets.push({
    id: 'uw-canal-gallery',
    kind: 'street',
    points: [
      roundPt([clamp(cx - 220, 60, width - 60), clamp(cy + 145, 70, height - 70)]),
      roundPt([cx, clamp(cy + 150, 70, height - 70)]),
      roundPt([clamp(cx + 220, 60, width - 60), clamp(cy + 145, 70, height - 70)]),
    ],
    width: 5.0,
  });
  for (let bi = 0; bi < uwBridges.length; bi += 1) {
    const br = uwBridges[bi];
    const ca = Math.cos(br.angle);
    const sa = Math.sin(br.angle);
    const halfL = (br.length ?? 30) * 0.5;
    const pA = roundPt([br.position[0] - ca * halfL, br.position[1] - sa * halfL]);
    const pB = roundPt([br.position[0] + ca * halfL, br.position[1] + sa * halfL]);
    const northEnd = pA[1] < pB[1] ? pA : pB;
    const southEnd = pA[1] < pB[1] ? pB : pA;
    streets.push({
      id: `uw-bridge-link-${bi}`,
      kind: 'street',
      points: [
        roundPt([northEnd[0], cy]),
        northEnd,
        br.position,
        southEnd,
        roundPt([southEnd[0], clamp(cy + 148, 70, height - 70)]),
      ],
      width: 5.2,
    });
  }

  const streetLayout: StreetLayoutScene = {
    settlementKind,
    style: 'walled_city',
    groundTint: '#232028',
    metersPerUnit: mpu,
    walls: [],
    waterFeatures,
    streets,
    blocks,
    districtLabels: [
      { name: '暗渠黑市大厅', position: roundPt([cx, cy]), kind: 'plaza', zoneArchetype: 'commercial_bustling' },
      { name: '地下暗渠码头', position: roundPt([cx + 120, cy + 54]), kind: 'dock', zoneArchetype: 'workshop_harbor' },
      { name: '深层地窖石廊', position: roundPt([cx - 135, cy - 42]), kind: 'workshop', zoneArchetype: 'workshop_harbor' },
    ],
    coreCenter: roundPt([cx, cy]),
    tierMeta: {
      layerId: tier.id,
      zIndex: tier.zIndex,
      label: tier.label,
      shortCode: tier.shortCode,
      stackMode,
      radiusRatio: 0.72,
      role: 'underworld',
    },
  };
  return {
    tier,
    streetLayout,
    settlements: [
      {
        id: `center-${tier.id}`,
        name: `${placeBaseTitle} · ${tier.shortCode}`,
        kind: 'landmark',
        position: roundPt([cx, cy]),
        population: 2000,
        importance: 3,
        status: 'thriving',
        source: 'generated',
      },
    ],
    routes: [],
    annotations: [],
    terraceRing: baseRing.slice(),
    ringRolesByBlockId: new Map(),
    wallSegCaches: [],
    zonePlan: null,
  };
}

function computeAlignedVerticalLinks(
  orderedBundlesAsc: readonly BuiltTierBundle[],
  width: number,
  height: number,
  eraPreset?: EraPresetId,
  stackMode: CityStackMode = 'tiered_citadel',
): VerticalPortal[] {
  const portals: VerticalPortal[] = [];
  for (let i = 0; i < orderedBundlesAsc.length; i += 1) {
    orderedBundlesAsc[i].streetLayout.verticalLinks = [];
  }
  const allowSurfaceElevators =
    eraPreset === 'modern' ||
    eraPreset === 'steam' ||
    (stackMode === 'stacked_decks' && eraPreset !== 'fantasy');

  for (let i = 0; i < orderedBundlesAsc.length - 1; i += 1) {
    const lower = orderedBundlesAsc[i];
    const upper = orderedBundlesAsc[i + 1];
    const upperOpen = stripClosingDuplicate(upper.terraceRing);
    const upperCache = buildPolyCache(upperOpen);
    const center: Vec2 = upper.streetLayout.coreCenter ?? [upperCache.cx, upperCache.cy];
    const rxU = Math.max(48, (upperCache.maxX - upperCache.minX) * 0.5);
    const ryU = Math.max(40, (upperCache.maxY - upperCache.minY) * 0.5);

    const lowerWaters = lower.streetLayout.waterFeatures.map((wf) => buildPolyCache(wf.polygon));
    const upperWaters = upper.streetLayout.waterFeatures.map((wf) => buildPolyCache(wf.polygon));
    const existingLinksOnBoth = [
      ...(lower.streetLayout.verticalLinks ?? []),
      ...(upper.streetLayout.verticalLinks ?? []),
    ];

    // Pick DISTINCT well-separated positions per adjacent tier pair so `2F` up & down links are ALWAYS >= 24u apart!
    const isUnderworldLink = lower.tier.zIndex < 0;
    const isFirstAscent = lower.tier.zIndex === 0 && upper.tier.zIndex === 1;
    let rawTargets: Array<[Vec2, string]>;
    if (isUnderworldLink) {
      // B1 <-> 1F: place outside 2F plinth (if tiered_citadel) along W/E flanks of 1F outer ring
      const tier2F = orderedBundlesAsc.find((b) => b.tier.zIndex === 1);
      const r2F = tier2F?.streetLayout.tierMeta?.radiusRatio ?? 0.72;
      const fracX = stackMode === 'tiered_citadel' ? clamp((r2F + 1.0) * 0.49, 0.78, 0.88) : 0.42;
      rawTargets = [
        [[center[0] - rxU * fracX, center[1] - 18], '西井'],
        [[center[0] + rxU * fracX, center[1] - 18], '东井'],
      ];
    } else if (isFirstAscent) {
      // 1F <-> 2F: South & North terrace grand stairways along 2F outer cliff edge
      rawTargets = [
        [[center[0], center[1] + ryU * 0.78], '南阶'],
        [[center[0], center[1] - ryU * 0.78], '北阶'],
      ];
    } else if (upper.tier.zIndex === 2) {
      // 2F <-> 3F: West & East upper citadel stairways/ramps (orthogonal to N/S 1F<->2F links -> > 120u separation!)
      rawTargets = [
        [[center[0] - rxU * 0.68, center[1]], '西阶'],
        [[center[0] + rxU * 0.68, center[1]], '东阶'],
      ];
    } else {
      const alt = upper.tier.zIndex % 2 === 0;
      rawTargets = alt
        ? [
            [[center[0] - rxU * 0.56, center[1] - ryU * 0.52], '西北阶'],
            [[center[0] + rxU * 0.56, center[1] + ryU * 0.52], '东南阶'],
          ]
        : [
            [[center[0] + rxU * 0.56, center[1] - ryU * 0.52], '东北阶'],
            [[center[0] - rxU * 0.56, center[1] + ryU * 0.52], '西南阶'],
          ];
    }

    const snapCleanLanding = (target: Vec2): Vec2 => {
      const clamped: Vec2 = [clamp(target[0], 70, width - 70), clamp(target[1], 70, height - 70)];
      const isOk = (pt: Vec2): boolean => {
        if (lowerWaters.some((wc) => pointInPolyCache(pt[0], pt[1], wc) || polyCacheWithinDist(pt[0], pt[1], wc, 10))) {
          return false;
        }
        if (upperWaters.some((wc) => pointInPolyCache(pt[0], pt[1], wc) || polyCacheWithinDist(pt[0], pt[1], wc, 10))) {
          return false;
        }
        if (existingLinksOnBoth.some((el) => dist(el.position, pt) < 36)) return false;
        return true;
      };
      if (isOk(clamped)) return clamped;
      for (const rad of [18, 36, 56, 80]) {
        for (let d = 0; d < 12; d += 1) {
          const ang = (d / 12) * Math.PI * 2;
          const cand: Vec2 = [
            clamp(clamped[0] + Math.cos(ang) * rad, 70, width - 70),
            clamp(clamped[1] + Math.sin(ang) * rad, 70, height - 70),
          ];
          if (isOk(cand)) return cand;
        }
      }
      return clamped;
    };

    for (let k = 0; k < rawTargets.length; k += 1) {
      const [rawPos, dir] = rawTargets[k];
      const pos = roundPt(snapCleanLanding(rawPos));
      const useElevator = !isUnderworldLink && allowSurfaceElevators;
      const kind: VerticalPortalKind = useElevator ? 'elevator' : 'stairs';
      const linkKind: StreetVerticalLinkKind = useElevator
        ? 'elevator'
        : k % 2 === 0
          ? 'stairway'
          : 'ramp';
      const pid = `vportal-${lower.tier.id}-${upper.tier.id}-${k}`;
      portals.push({
        id: pid,
        kind,
        label: `${lower.tier.shortCode} ↔ ${upper.tier.shortCode} (${dir})`,
        fromZLayerId: lower.tier.id,
        toZLayerId: upper.tier.id,
        position: pos,
      });
      const upLink = {
        id: `${pid}-up`,
        kind: linkKind,
        label: `通往 ${upper.tier.shortCode} (${dir})`,
        position: pos,
        fromLayerId: lower.tier.id,
        toLayerId: upper.tier.id,
        direction: 'up' as const,
      };
      const downLink = {
        id: `${pid}-down`,
        kind: linkKind,
        label: `通往 ${lower.tier.shortCode} (${dir})`,
        position: pos,
        fromLayerId: upper.tier.id,
        toLayerId: lower.tier.id,
        direction: 'down' as const,
      };
      lower.streetLayout.verticalLinks!.push(upLink);
      upper.streetLayout.verticalLinks!.push(downLink);
      existingLinksOnBoth.push(upLink, downLink);
    }
  }
  return portals;
}

/* -------------------------------------------------------------------------- */
/* 12. Plugin Entry Point (`generateSettlementStreetMap`)                     */
/* -------------------------------------------------------------------------- */

export function generateSettlementStreetMap(
  ctx: MapGeneratorContext,
): MapDocumentV1 {
  const hasBlueprint = ctx.cityBlueprint !== undefined;
  const rawTitle = ctx.title?.trim() || ctx.cityBlueprint?.title?.trim() || '城镇街道详图';
  const normalizedBlueprint: CityBlueprintSpec | undefined = hasBlueprint
    ? normalizeCityBlueprintSpec(ctx.cityBlueprint, {
        title: rawTitle,
        settlementKind: ctx.settlementKind,
      })
    : undefined;

  const settlementKind: SettlementKind =
    ctx.settlementKind ?? normalizedBlueprint?.settlementKind ?? 'city';
  const scaleKind: MapScaleKind = ctx.scaleKind ?? 'settlement';
  const width = Math.max(400, Math.round(ctx.childBounds?.width ?? DEFAULT_COORDINATE_WIDTH));
  const height = Math.max(300, Math.round(ctx.childBounds?.height ?? DEFAULT_COORDINATE_HEIGHT));

  const normalizedSeed = ctx.seed.trim().length > 0 ? ctx.seed.trim() : 'avalon-42';
  const defaultParams = createDefaultGeneratorParams();
  const mergedParams: GeneratorParams = {
    ...defaultParams,
    template: 'single-continent',
    cellCount: 240,
    seaLevel: 0,
    roughness: 0.04,
    moisture: 0.42,
    realmCount: 0,
    settlementDensity: 0,
    ...ctx.params,
  };
  const idRng = FastXoshiroPrng.fromSeed(normalizedSeed).fork('meta');
  const idHash = Math.floor(idRng.next() * 0xffffffff)
    .toString(16)
    .padStart(8, '0');
  const defaultTs = '2026-01-01T00:00:00Z';
  const coordinateSystem = createDefaultCoordinateSystem();
  const doc: MapDocumentV1 = {
    format: DOCUMENT_FORMAT,
    schemaVersion: CURRENT_SCHEMA_VERSION,
    meta: {
      id: `map_${idHash}`,
      title: rawTitle,
      description: '',
      author: '',
      tags: [mergedParams.template],
      license: 'CC-BY-4.0',
      createdAt: defaultTs,
      updatedAt: defaultTs,
      appVersion: '0.1.0',
    },
    coordinateSystem,
    generator: {
      engine: 'wms-core',
      engineVersion: '1.0.0',
      seed: normalizedSeed,
      params: mergedParams,
    },
    overrides: createEmptyOverrides(),
    view: {
      themeId: ctx.themeId ?? (ctx.backdrop ? 'tracing-overlay' : 'parchment-fantasy'),
      layerVisibility: createDefaultLayerVisibility(),
      viewport: { center: [width * 0.5, height * 0.5], zoom: 1 },
    },
    layers: {
      regions: [],
      realms: [],
      settlements: [],
      routes: [],
      annotations: [],
    },
    timeline: {
      base: {
        id: 'base',
        label: '初版世界',
        createdAt: defaultTs,
        parentSnapshotId: null,
        state: {
          overrides: createEmptyOverrides(),
          layers: {
            regions: [],
            realms: [],
            settlements: [],
            routes: [],
            annotations: [],
          },
        },
      },
      snapshots: [],
      activeSnapshotId: 'base',
      eventLog: [],
    },
    assets: {},
    extensionsUsed: [],
    extensions: {},
  };

  const metersPerUnit = Math.max(
    0.01,
    ctx.metersPerUnit ??
      getSettlementMetersPerUnit(settlementKind, scaleKind, normalizedBlueprint?.cityScale),
  );
  doc.scaleKind = scaleKind;
  doc.coordinateSystem.width = width;
  doc.coordinateSystem.height = height;
  doc.coordinateSystem.scale = { units: 'm', unitsPerLogicalUnit: metersPerUnit };
  doc.view.viewport = { center: [width * 0.5, height * 0.5], zoom: 1 };
  if (ctx.backdrop !== undefined) {
    doc.view.backdrop = ctx.backdrop ? deepClone(ctx.backdrop) : null;
  }

  const anchors = ctx.boundaryAnchors ?? [];
  const rng = FastXoshiroPrng.fromSeed(ctx.seed).fork('organic-city-v12').fork(settlementKind);
  const config = resolveCityConfig(
    settlementKind,
    normalizedBlueprint,
    anchors,
    metersPerUnit,
    rng,
    width,
    height,
    ctx.eraPreset,
  );
  const placeBaseTitle = rawTitle.replace(/(?:街道详图|街道图|内部详图|详图)$/, '').trim() || rawTitle;

  const extUsed = new Set<string>(doc.extensionsUsed);
  const isMultiTier =
    normalizedBlueprint !== undefined &&
    normalizedBlueprint.stackMode !== 'single' &&
    normalizedBlueprint.tiers.length >= 2;

  if (!isMultiTier) {
    const isBuildingScale = scaleKind === 'manor' || scaleKind === 'interior';
    doc.zLayers = isBuildingScale ? createDefaultBuildingZLayers() : createDefaultWorldZLayers();
    doc.view.activeZLayerId = isBuildingScale ? 'floor-1f' : 'surface';

    const built = buildCityByMorphology(
      settlementKind,
      placeBaseTitle,
      width,
      height,
      anchors,
      config,
      ctx.seed,
      rng,
    );
    built.streetLayout.fineBuildingSeed = ctx.seed;

    if (normalizedBlueprint) {
      const singleTier = normalizedBlueprint.tiers[0];
      built.streetLayout.tierMeta = {
        layerId: singleTier.id,
        zIndex: singleTier.zIndex,
        label: singleTier.label,
        shortCode: singleTier.shortCode,
        stackMode: 'single',
        radiusRatio: 1.0,
        ...(built.streetLayout.wall?.outerRing
          ? { terraceOuterRing: deepClone(built.streetLayout.wall.outerRing) }
          : {}),
        ...(singleTier.role ? { role: singleTier.role } : {}),
      };
      const lmRng = FastXoshiroPrng.fromSeed(`${ctx.seed}::city-landmarks::${singleTier.id}`);
      built.streetLayout.landmarks = placeTierLandmarksAndClaimParcels(
        singleTier,
        normalizedBlueprint.landmarks,
        built.streetLayout,
        built.settlements,
        width,
        height,
        lmRng,
        built.streetLayout.wall?.outerRing ?? built.urbanBoundaryRing,
        built.ringRolesByBlockId,
        built.zonePlan ?? null,
      );
      bindNamedStreets(normalizedBlueprint.namedStreets, built.streetLayout, lmRng);
      buildForecourtPlazasAndBridgeheads(built.streetLayout);

      doc.extensions[CITY_BLUEPRINT_EXTENSION_KEY] =
        deepClone(normalizedBlueprint) as unknown as Record<string, unknown>;
      extUsed.add(CITY_BLUEPRINT_EXTENSION_KEY);
    } else {
      // Dedicated default fortress landmarks (barracks/barbican guardhouse + inner keep) when no user blueprint landmarks were provided
      if (settlementKind === 'fortress') {
        const fortTier: CityTierSpec = { id: 'floor-1f', zIndex: 0, label: '1F 要塞层', shortCode: '1F' };
        const fortSpecs: CityLandmarkSpec[] = [
          {
            id: 'lm_fort_barracks',
            name: '要塞兵营与瓮城',
            category: 'guardhouse',
            tierId: 'floor-1f',
            size: 'large',
            districtHint: 'gate',
            summary: '重装守军驻扎的石砌兵营、军械库与瓮城演武场。',
          },
          {
            id: 'lm_fort_keep',
            name: '内堡主塔',
            category: 'palace',
            tierId: 'floor-1f',
            size: 'large',
            districtHint: 'core',
            summary: '俯瞰护城壕与四方箭楼的厚重石构指挥主堡。',
          },
        ];
        const lmRng = FastXoshiroPrng.fromSeed(`${ctx.seed}::fortress-landmarks`);
        built.streetLayout.landmarks = placeTierLandmarksAndClaimParcels(
          fortTier,
          fortSpecs,
          built.streetLayout,
          built.settlements,
          width,
          height,
          lmRng,
          built.streetLayout.wall?.outerRing ?? built.urbanBoundaryRing,
          built.ringRolesByBlockId,
          built.zonePlan ?? null,
        );
      }
      buildForecourtPlazasAndBridgeheads(built.streetLayout);
    }
    enforceWallRoadContract(built.streetLayout);
    finalizeStreetLayoutBuildings(
      built.streetLayout,
      width,
      height,
      built.urbanBoundaryRing,
      built.wallSegCaches,
    );

    doc.layers = {
      regions: [],
      realms: [],
      settlements: built.settlements,
      routes: built.routes,
      annotations: built.annotations,
    };
    doc.extensions[STREET_LAYOUT_EXTENSION_KEY] =
      built.streetLayout as unknown as Record<string, unknown>;
    extUsed.add(STREET_LAYOUT_EXTENSION_KEY);
  } else {
    const blueprint = normalizedBlueprint;
    const sortedTiers = [...blueprint.tiers].sort((a, b) => a.zIndex - b.zIndex);
    const surfaceTiers = sortedTiers.filter((t) => t.zIndex >= 0);
    const mainTier = surfaceTiers[0] ?? sortedTiers[0];
    const upperTiers = sortedTiers.filter((t) => t.zIndex > mainTier.zIndex);
    const tier2FSpec = upperTiers[0];
    const citadelPlinthRatio =
      blueprint.stackMode === 'tiered_citadel' && tier2FSpec
        ? clamp(
            tier2FSpec.radiusRatio ?? computeDefaultTierRadiusRatio(blueprint.stackMode, tier2FSpec.zIndex, surfaceTiers.length),
            0.48,
            0.85,
          )
        : undefined;
    const groundKind: SettlementKind =
      settlementKind === 'village' || settlementKind === 'town' ? 'city' : settlementKind;
    const groundConfig: ResolvedCityConfig = {
      ...config,
      isRuralVillage: false,
      isMultiTierGround: true,
      citadelPlinthRatio,
      morphology: config.morphology === 'crescent_harbor' ? 'organic_medieval' : config.morphology,
    };
    const groundBuilt = buildCityByMorphology(
      groundKind === 'port' ? 'city' : groundKind,
      placeBaseTitle,
      width,
      height,
      anchors,
      groundConfig,
      ctx.seed,
      rng,
    );
    const baseOuterRing = groundBuilt.streetLayout.wall?.outerRing ?? groundBuilt.urbanBoundaryRing;
    if (blueprint.stackMode === 'stacked_decks') {
      groundBuilt.streetLayout.groundTint = '#D8D5CE';
    }
    groundBuilt.streetLayout.tierMeta = {
      layerId: mainTier.id,
      zIndex: mainTier.zIndex,
      label: mainTier.label,
      shortCode: mainTier.shortCode,
      stackMode: blueprint.stackMode,
      radiusRatio: 1.0,
      terraceOuterRing: deepClone(baseOuterRing),
      ...(mainTier.role ? { role: mainTier.role } : {}),
    };
    groundBuilt.streetLayout.landmarks = [];
    groundBuilt.streetLayout.verticalLinks = [];

    const bundleByTierId = new Map<string, BuiltTierBundle>();
    bundleByTierId.set(mainTier.id, {
      tier: mainTier,
      streetLayout: groundBuilt.streetLayout,
      settlements: groundBuilt.settlements,
      routes: groundBuilt.routes,
      annotations: groundBuilt.annotations,
      terraceRing: baseOuterRing,
      ringRolesByBlockId: groundBuilt.ringRolesByBlockId,
      wallSegCaches: groundBuilt.wallSegCaches,
      zonePlan: groundBuilt.zonePlan ?? null,
    });

    let prevRing: Vec2[] = baseOuterRing;
    let prevRatio = 1.0;
    let plinthRing2F: Vec2[] | undefined;
    for (const tier of upperTiers) {
      const tierRng = FastXoshiroPrng.fromSeed(`${ctx.seed}::tier::${tier.id}`);
      const upper = buildUpperTierBundle(
        tier,
        blueprint.stackMode,
        groundKind,
        placeBaseTitle,
        width,
        height,
        baseOuterRing,
        prevRing,
        prevRatio,
        surfaceTiers.length,
        groundConfig,
        ctx.seed,
        tierRng,
      );
      bundleByTierId.set(tier.id, upper);
      if (!plinthRing2F && blueprint.stackMode === 'tiered_citadel') {
        plinthRing2F = upper.terraceRing;
      }
      prevRing = upper.terraceRing;
      prevRatio = upper.streetLayout.tierMeta?.radiusRatio ?? prevRatio;
    }

    // Wave 2 `[CITY-P0-3]`: On `tiered_citadel` 1F, strictly exclude ordinary urban blocks & open river inside 2F solid stone terrace base!
    if (plinthRing2F && plinthRing2F.length >= 4) {
      const plinthCache = buildPolyCache(plinthRing2F);
      const kept1FBlocks: StreetBlockZone[] = [];
      for (const blk of groundBuilt.streetLayout.blocks) {
        if (blk.kind === 'farm' || blk.kind === 'plaza' || blk.kind === 'park' || blk.polygon.length < 3) {
          kept1FBlocks.push(blk);
          continue;
        }
        const c = polygonCentroid(stripClosingDuplicate(blk.polygon));
        if (pointInPolyCache(c[0], c[1], plinthCache)) {
          continue;
        }
        kept1FBlocks.push(blk);
      }
      // Represent 2F's solid stone terrace plinth cleanly as a paved citadel plinth plaza on 1F
      kept1FBlocks.unshift({
        id: 'plaza-citadel-2f-plinth',
        kind: 'plaza',
        zoneArchetype: 'royal_civic',
        polygon: deepClone(plinthRing2F),
        buildings: [],
      });
      groundBuilt.streetLayout.blocks = kept1FBlocks;

      // Clip ALL non-elevated 1F streets cleanly outside 2F's solid stone terrace plinth so ZERO ghost streets cross the stone pedestal!
      const plinthOpen = stripClosingDuplicate(plinthRing2F);
      const clipped1FStreets: StreetSegment[] = [];
      for (const st of groundBuilt.streetLayout.streets) {
        if (st.elevated || st.points.length < 2) {
          clipped1FStreets.push(st);
          continue;
        }
        let segPieces: Vec2[][] = [];
        let cur: Vec2[] = [];
        for (let pi = 1; pi < st.points.length; pi += 1) {
          const a = st.points[pi - 1];
          const b = st.points[pi];
          const dLen = dist(a, b);
          const steps = Math.max(2, Math.ceil(dLen / 6));
          for (let s = 0; s <= steps; s += 1) {
            const t = s / steps;
            const px = a[0] + (b[0] - a[0]) * t;
            const py = a[1] + (b[1] - a[1]) * t;
            const insidePlinth =
              pointInPolyCache(px, py, plinthCache) && !polyCacheWithinDist(px, py, plinthCache, 1.5);
            if (!insidePlinth) {
              if (cur.length === 0 || dist(cur[cur.length - 1], [px, py]) > 0.8) {
                cur.push(roundPt([px, py]));
              }
            } else if (cur.length >= 2) {
              if (polylineLength(cur) >= 8) segPieces.push(cur);
              cur = [];
            } else {
              cur = [];
            }
          }
        }
        if (cur.length >= 2 && polylineLength(cur) >= 8) segPieces.push(cur);
        segPieces = segPieces.map((pts) => (pts.length > 4 ? simplifyRdp(pts, 0.35).map(roundPt) : pts));
        if (segPieces.length === 1) {
          clipped1FStreets.push({ ...st, points: segPieces[0] });
        } else {
          for (let k = 0; k < segPieces.length; k += 1) {
            clipped1FStreets.push({
              ...st,
              id: `${st.id}-p${k}`,
              points: segPieces[k],
            });
          }
        }
      }
      // Add a crisp perimeter plinth-ring avenue outside 2F's stone base (clipped dry & clear of ALL 1F walls) so outer approaches tie seamlessly!
      const walls1F =
        groundBuilt.streetLayout.walls && groundBuilt.streetLayout.walls.length > 0
          ? groundBuilt.streetLayout.walls
          : groundBuilt.streetLayout.wall
            ? [groundBuilt.streetLayout.wall]
            : [];
      const outerWall1FCache = walls1F[0]?.outerRing ? buildPolyCache(walls1F[0].outerRing) : null;
      const allWall1FCaches = walls1F.map((w) => buildPolyCache(w.outerRing));
      const water1FCaches = groundBuilt.streetLayout.waterFeatures
        .map((wf) => buildPolyCache(wf.polygon))
        .filter((c) => c.open.length >= 3);
      const rawRingPts = offsetRadialRing(plinthOpen, plinthCache.cx, plinthCache.cy, 5.5).map(roundPt);
      if (rawRingPts.length >= 4) {
        rawRingPts.push(rawRingPts[0]);
        let ringCur: Vec2[] = [];
        let ringSegIdx = 0;
        for (let i = 0; i < rawRingPts.length; i += 1) {
          const p = rawRingPts[i];
          const dryOk =
            !pointInAnyWater(p[0], p[1], water1FCaches, 5) &&
            (!outerWall1FCache || pointInPolyCache(p[0], p[1], outerWall1FCache)) &&
            !allWall1FCaches.some((wc) => polyCacheWithinDist(p[0], p[1], wc, 9));
          if (dryOk) {
            ringCur.push(p);
          } else if (ringCur.length >= 2) {
            if (polylineLength(ringCur) >= 20) {
              clipped1FStreets.push({
                id: `st-citadel-plinth-ring-${ringSegIdx++}`,
                kind: 'street',
                points: ringCur,
                width: r2(mToUClamped(11.5, metersPerUnit, 2.4, 4.2)),
              });
            }
            ringCur = [];
          } else {
            ringCur = [];
          }
        }
        if (ringCur.length >= 2 && polylineLength(ringCur) >= 20) {
          clipped1FStreets.push({
            id: `st-citadel-plinth-ring-${ringSegIdx}`,
            kind: 'street',
            points: ringCur,
            width: r2(mToUClamped(11.5, metersPerUnit, 2.4, 4.2)),
          });
        }
      }
      groundBuilt.streetLayout.streets = clipped1FStreets;

      // Filter/relocate 1F district labels strictly OUTSIDE 2F's stone plinth & strip upper-tier palace names!
      const raw1FLabels = groundBuilt.streetLayout.districtLabels ?? [];
      const outer1FBlocks = kept1FBlocks.filter(
        (b) =>
          b.id !== 'plaza-citadel-2f-plinth' &&
          b.kind !== 'farm' &&
          b.kind !== 'park' &&
          b.polygon.length >= 3,
      );
      const kept1FLabels: StreetDistrictLabel[] = [];
      const usedLabelPos: Vec2[] = [];
      for (const dl of raw1FLabels) {
        // Upper-tier palace/imperial court names belong on 3F/2F, never floating over 1F stone plinth!
        if (/宫廷|王宫|皇宫|圣殿|神殿/.test(dl.name)) continue;
        let pos = dl.position;
        const onPlinth =
          pointInPolyCache(pos[0], pos[1], plinthCache) || polyCacheWithinDist(pos[0], pos[1], plinthCache, 14);
        if (onPlinth) {
          // Relocate to nearest valid outer 1F urban block centroid well clear of plinth & existing labels
          let bestPt: Vec2 | null = null;
          let bestD = Infinity;
          for (const ob of outer1FBlocks) {
            const c = polygonCentroid(stripClosingDuplicate(ob.polygon));
            if (pointInPolyCache(c[0], c[1], plinthCache) || polyCacheWithinDist(c[0], c[1], plinthCache, 14)) continue;
            if (pointInAnyWater(c[0], c[1], water1FCaches, 10)) continue;
            if (usedLabelPos.some((up) => dist(up, c) < 95)) continue;
            const d = dist(c, pos);
            if (d < bestD) {
              bestD = d;
              bestPt = roundPt(c);
            }
          }
          if (!bestPt) continue;
          pos = bestPt;
        }
        usedLabelPos.push(pos);
        kept1FLabels.push({ ...dl, position: pos });
      }
      groundBuilt.streetLayout.districtLabels = kept1FLabels;

      // Guarantee 0 open river centerline samples on 1F clip inside 2F terrace plinth!
      for (const wf of groundBuilt.streetLayout.waterFeatures) {
        if (wf.kind !== 'river' || !wf.centerline || wf.centerline.length < 4) continue;
        let clipped = false;
        for (const p of wf.centerline) {
          if (pointInPolyCache(p[0], p[1], plinthCache)) {
            clipped = true;
            break;
          }
        }
        if (clipped) {
          const halfWs = estimateRibbonHalfWidths(wf);
          const pushedCl: Vec2[] = wf.centerline.map((p, idx) => {
            if (!pointInPolyCache(p[0], p[1], plinthCache) && !polyCacheWithinDist(p[0], p[1], plinthCache, 12)) {
              return p;
            }
            const dx = p[0] - plinthCache.cx;
            const dy = p[1] - plinthCache.cy;
            const len = Math.max(1e-4, Math.hypot(dx, dy));
            const ux = dx / len;
            const uy = dy / len;
            let rad = len;
            while (
              rad < Math.max(width, height) &&
              (pointInPolyCache(plinthCache.cx + ux * rad, plinthCache.cy + uy * rad, plinthCache) ||
                polyCacheWithinDist(plinthCache.cx + ux * rad, plinthCache.cy + uy * rad, plinthCache, (halfWs[idx] ?? 16) + 8))
            ) {
              rad += 6;
            }
            return roundPt([
              clamp(plinthCache.cx + ux * rad, 0, width),
              clamp(plinthCache.cy + uy * rad, 0, height),
            ]);
          });
          wf.centerline = pushedCl;
          wf.polygon = buildRibbonPolygon(pushedCl, halfWs);
        }
      }
    }

    for (const tier of sortedTiers.filter((t) => t.zIndex < mainTier.zIndex)) {
      const tierRng = FastXoshiroPrng.fromSeed(`${ctx.seed}::underworld::${tier.id}`);
      bundleByTierId.set(
        tier.id,
        buildUnderworldTierBundle(
          tier,
          blueprint.stackMode,
          groundKind,
          placeBaseTitle,
          width,
          height,
          baseOuterRing,
          metersPerUnit,
          tierRng,
        ),
      );
    }

    const orderedAsc = sortedTiers
      .map((t) => bundleByTierId.get(t.id))
      .filter((b): b is BuiltTierBundle => b !== undefined);
    for (const b of orderedAsc) {
      b.streetLayout.metersPerUnit = metersPerUnit;
      b.streetLayout.fineBuildingSeed = `${ctx.seed}:${b.tier.id}`;
      b.streetLayout.cityScale = config.cityScale;
      if (!b.streetLayout.prosperity) b.streetLayout.prosperity = config.prosperity;
    }

    const verticalPortals = computeAlignedVerticalLinks(
      orderedAsc,
      width,
      height,
      ctx.eraPreset,
      blueprint.stackMode,
    );

    for (const b of orderedAsc) {
      const lmRng = FastXoshiroPrng.fromSeed(`${ctx.seed}::city-landmarks::${b.tier.id}`);
      b.streetLayout.landmarks = placeTierLandmarksAndClaimParcels(
        b.tier,
        blueprint.landmarks.filter((l) => l.tierId === b.tier.id),
        b.streetLayout,
        b.settlements,
        width,
        height,
        lmRng,
        b.terraceRing,
        b.ringRolesByBlockId,
        b.zonePlan ?? null,
        b.tier.id === mainTier.id ? plinthRing2F : undefined,
      );
      // On B1 underworld: wire every vertical shaft (西井/东井) directly into the subterranean gallery network & clear overlapping vaults!
      if (b.tier.role === 'underworld' || b.tier.zIndex < 0) {
        const uwCenter = b.streetLayout.coreCenter ?? [width * 0.5, height * 0.5];
        const uwCanalCaches = b.streetLayout.waterFeatures
          .map((wf) => buildPolyCache(wf.polygon))
          .filter((c) => c.open.length >= 3);
        const uwLinks = b.streetLayout.verticalLinks ?? [];
        for (let li = 0; li < uwLinks.length; li += 1) {
          const vl = uwLinks[li];
          const midY = uwCenter[1];
          const elbow: Vec2 = roundPt([vl.position[0], midY]);
          const pts: Vec2[] =
            dist(vl.position, elbow) > 6 && !uwCanalCaches.some((cc) => polyCacheSegCloserThan(cc, vl.position[0], vl.position[1], elbow[0], elbow[1], 3))
              ? [roundPt(vl.position), elbow, roundPt([clamp(vl.position[0] < uwCenter[0] ? uwCenter[0] - 240 : uwCenter[0] + 240, 60, width - 60), midY])]
              : [roundPt(vl.position), roundPt(uwCenter)];
          b.streetLayout.streets.push({
            id: `uw-shaft-link-${li}`,
            kind: 'street',
            points: pts,
            width: 5.4,
          });
        }
        const uwLmPolys = (b.streetLayout.landmarks ?? []).map((lm) => buildPolyCache(lm.footprint));
        for (const blk of b.streetLayout.blocks) {
          if (blk.buildings.length === 0) continue;
          blk.buildings = blk.buildings.filter((vb) => {
            const open = stripClosingDuplicate(vb.polygon);
            const vc = polygonCentroid(open);
            if (uwLinks.some((vl) => pointInOpenPolyXY(vl.position[0], vl.position[1], open) || dist(vc, vl.position) < 18)) {
              return false;
            }
            if (uwLmPolys.some((lc) => pointInPolyCache(vc[0], vc[1], lc) || polyCacheWithinDist(vc[0], vc[1], lc, 10))) {
              return false;
            }
            return true;
          });
        }
      }
      bindNamedStreets(
        blueprint.namedStreets.filter((ns) => ns.tierId === b.tier.id),
        b.streetLayout,
        lmRng,
      );
      buildForecourtPlazasAndBridgeheads(b.streetLayout);
      enforceWallRoadContract(b.streetLayout);
      finalizeStreetLayoutBuildings(
        b.streetLayout,
        width,
        height,
        b.terraceRing,
        b.wallSegCaches,
      );
    }

    doc.zLayers = [...orderedAsc]
      .sort((a, b) => b.tier.zIndex - a.tier.zIndex)
      .map((b): ZLayer => ({
        id: b.tier.id,
        kind: 'floor',
        zIndex: b.tier.zIndex,
        label: b.tier.label,
        enabled: true,
        settlements: deepClone(b.settlements),
        routes: deepClone(b.routes),
        annotations: deepClone(b.annotations),
        extensions: {
          'wms.tierMeta': {
            shortCode: b.tier.shortCode,
            stackMode: blueprint.stackMode,
            radiusRatio: b.streetLayout.tierMeta?.radiusRatio ?? 1.0,
            ...(b.tier.role ? { role: b.tier.role } : {}),
          },
        },
      }));
    doc.verticalPortals = verticalPortals;
    doc.view.activeZLayerId = mainTier.id;

    const mainBundle = bundleByTierId.get(mainTier.id) ?? orderedAsc[0];
    doc.layers = {
      regions: [],
      realms: [],
      settlements: deepClone(mainBundle.settlements),
      routes: deepClone(mainBundle.routes),
      annotations: deepClone(mainBundle.annotations),
    };
    const layoutsByLayer: Record<string, StreetLayoutScene> = {};
    for (const b of orderedAsc) layoutsByLayer[b.tier.id] = b.streetLayout;
    doc.extensions[STREET_LAYOUT_EXTENSION_KEY] =
      deepClone(mainBundle.streetLayout) as unknown as Record<string, unknown>;
    doc.extensions[STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY] =
      layoutsByLayer as unknown as Record<string, unknown>;
    doc.extensions[CITY_BLUEPRINT_EXTENSION_KEY] =
      deepClone(blueprint) as unknown as Record<string, unknown>;
    extUsed.add(STREET_LAYOUT_EXTENSION_KEY);
    extUsed.add(STREET_LAYOUTS_BY_LAYER_EXTENSION_KEY);
    extUsed.add(CITY_BLUEPRINT_EXTENSION_KEY);
  }

  if (
    ctx.atlasId !== undefined ||
    ctx.nodeId !== undefined ||
    ctx.worldKey !== undefined ||
    ctx.parentNodeId !== undefined ||
    ctx.parentAnchorRef !== undefined ||
    anchors.length > 0
  ) {
    const atlasExt: Record<string, unknown> = { ...(doc.extensions['wms.atlas'] ?? {}) };
    if (ctx.atlasId !== undefined) atlasExt.atlasId = ctx.atlasId;
    if (ctx.nodeId !== undefined) atlasExt.nodeId = ctx.nodeId;
    if (ctx.worldKey !== undefined) atlasExt.worldKey = ctx.worldKey;
    if (ctx.parentNodeId !== undefined) atlasExt.parentNodeId = ctx.parentNodeId;
    if (ctx.parentAnchorRef !== undefined) atlasExt.parentAnchorRef = deepClone(ctx.parentAnchorRef);
    if (anchors.length > 0) atlasExt.boundaryAnchors = deepClone(anchors);
    doc.extensions['wms.atlas'] = atlasExt;
    extUsed.add('wms.atlas');
  }

  doc.extensionsUsed = Array.from(extUsed).sort();
  doc.timeline.base.state = {
    overrides: deepClone(doc.overrides),
    layers: deepClone(doc.layers),
  };
  return doc;
}

export const SETTLEMENT_STREET_PLUGIN: MapGeneratorPlugin = {
  id: SETTLEMENT_STREET_GENERATOR_ID,
  label: '城镇与乡村街道布局',
  supportedScales: ['settlement', 'district', 'manor', 'interior'],
  supportedZKinds: ['surface', 'floor', 'subterranean', 'sky'],
  defaultParams: {
    template: 'single-continent',
    cellCount: 240,
    seaLevel: 0,
    roughness: 0.04,
    moisture: 0.42,
    realmCount: 0,
    settlementDensity: 0,
  },
  generate: generateSettlementStreetMap,
};

/* -------------------------------------------------------------------------- */
/* 13. WeakMap-Cached Megacity Building Synthesizer (5,000–15,000 roofs)      */
/* -------------------------------------------------------------------------- */

const fineUrbanBuildingCache = new WeakMap<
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
      ridgeAngle: r2(normalizeAngle(w >= d * 0.92 ? ang : ang + Math.PI * 0.5)),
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
class FastXoshiroPrng implements Prng {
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

function finalizeUrbanBlocksCold(
  layout: StreetLayoutScene,
  seed: string | undefined,
): { result: FineUrbanBuildingSynthesisResult; ctx: BuildingCtx | null } {
  const t0 = nowHighResMs();
  const blocks = layout.blocks ?? [];
  const suburbZones = layout.suburbZones ?? [];
  const isUnderworldTier = layout.tierMeta?.role === 'underworld' || (layout.tierMeta?.zIndex ?? 0) < 0;
  if (layout.style === 'rural_village' || isUnderworldTier || (blocks.length === 0 && suburbZones.length === 0)) {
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
  const wallsList = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  const outerWall = wallsList[0];
  const outerPts = outerWall ? stripClosingDuplicate(outerWall.outerRing) : EMPTY_POLY;
  const coreCenter: Vec2 = layout.coreCenter ?? (outerPts.length >= 3 ? polygonCentroid(outerPts) : [800, 500]);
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
    if (!isFillableKind(blk.kind)) continue;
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
    if (!isFillableKind(blk.kind)) {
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
      !isImperial && blk.zoneArchetype === 'noble_wealthy'
        ? packNobleBlockCold(blk, role, mpu, blockRng, ctx, caps.get(blk.id) ?? 4)
        : packBlockBuildings(blk, role, false, mpu, blockRng, ctx, caps.get(blk.id) ?? 4, 'fb', dn, isImperial, maxEmit);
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
  const isUnderworldTier = layout.tierMeta?.role === 'underworld' || (layout.tierMeta?.zIndex ?? 0) < 0;
  if (layout.style === 'rural_village' || isUnderworldTier || (blocks.length === 0 && suburbZones.length === 0)) {
    const stored: StreetBuildingFootprint[] = [];
    const byBlock = new Map<string, StreetBuildingFootprint[]>();
    for (const blk of [...blocks, ...suburbZones]) {
      const valid = blk.buildings.filter((b) => b.polygon.length >= 3);
      if (valid.length > 0) {
        byBlock.set(blk.id, valid);
        for (const b of valid) stored.push(b);
      }
    }
    return {
      result: { buildings: stored, urbanCount: stored.length, suburbCount: 0, synthesisMs: 0 },
      byBlock,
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
  const wallsList = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  const outerWall = wallsList[0];
  const outerPts = outerWall ? stripClosingDuplicate(outerWall.outerRing) : EMPTY_POLY;
  const coreCenter: Vec2 = layout.coreCenter ?? (outerPts.length >= 3 ? polygonCentroid(outerPts) : [800, 500]);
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
  const URBAN_MAX = Math.max(120, HARD_MAX - 80);
  let urbanCount = 0;

  // Single-pass fused cap + radial-order build (eliminates duplicate centroid/area scans & cap Map!)
  let sumRaw = 0;
  const invMaxR = 1 / Math.max(1, maxRadius);
  const invMpuSq = 1 / (mpu * mpu);
  const ccx = coreCenter[0];
  const ccy = coreCenter[1];
  const useInnerWallDensityRing =
    wallsList.length >= 2 &&
    (isImperial || (layout.tierMeta?.stackMode === 'tiered_citadel' && layout.tierMeta.zIndex === 0));
  const innerWallDensityCache = useInnerWallDensityRing ? buildPolyCache(wallsList[1].outerRing) : null;
  const fillableBlocks: Array<{ blk: StreetBlockZone; dn: number; raw: number; zone: CityUrbanZoneArchetype }> = [];
  for (let bi = 0; bi < blocks.length; bi += 1) {
    const b = blocks[bi];
    if (!isFillableKind(b.kind)) continue;
    const open = stripClosingDuplicate(b.polygon);
    const areaU2 = Math.abs(signedArea(open));
    const c = polygonCentroid(open);
    const dxC = c[0] - ccx;
    const dyC = c[1] - ccy;
    let dn = clamp(Math.sqrt(dxC * dxC + dyC * dyC) * invMaxR, 0, 1);
    if (innerWallDensityCache) {
      if (isImperial) {
        dn = pointInPolyCache(c[0], c[1], innerWallDensityCache) ? Math.min(dn, 0.40) : Math.max(dn, 0.70);
      } else {
        dn = pointInPolyCache(c[0], c[1], innerWallDensityCache) ? Math.min(dn, 0.30) : clamp(dn, 0.52, 0.555);
      }
    }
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
    let list = packBlockBuildings(blk, role, false, mpu, blockRng, ctx, cap, 'fb', dn, isImperial, Infinity);
    if (buildings.length + list.length > URBAN_MAX) list = list.slice(0, URBAN_MAX - buildings.length);
    for (let k = 0; k < list.length; k += 1) buildings.push(list[k]);
    byBlock.set(blk.id, list);
    urbanCount += list.length;
  }

  let suburbCount = 0;
  for (let si = 0; si < suburbZones.length; si += 1) {
    const sz = suburbZones[si];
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
  const cacheKey = seed ?? layout.fineBuildingSeed ?? '__default__';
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

/**
 * Finalizes post-landmark, post-building layout details:
 * - Converts any hollow parcel into a garden park (or bare stone `plaza` if `slum_tenement`, NEVER green park in slums!).
 * - Stores a compact representative subset of deterministic synthesized buildings.
 * - Generates 100% Poisson-disk organic clustered trees & restrained market stalls with exact building/landmark clearance.
 */
function finalizeStreetLayoutBuildings(
  layout: StreetLayoutScene,
  width: number = DEFAULT_COORDINATE_WIDTH,
  height: number = DEFAULT_COORDINATE_HEIGHT,
  boundaryRing?: readonly Vec2[],
  wallSegCaches?: readonly WallSegCache[],
): void {
  if (layout.style === 'rural_village') return;
  const seed = layout.fineBuildingSeed;
  fineUrbanBuildingCache.delete(layout);
  buildingCtxCache.delete(layout);
  const { result: synth, ctx: synthCtx } = finalizeUrbanBlocksCold(layout, seed);

  // Build organic Poisson-clustered trees & market stalls AFTER final landmarks & buildings for zero clipping!
  const wallsList = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  const effectiveBoundary =
    boundaryRing && boundaryRing.length >= 3
      ? boundaryRing
      : wallsList[0]?.outerRing ?? makeRectPoly(width * 0.5, height * 0.5, width * 0.4, height * 0.4, 0);
  const effectiveWallCaches = wallSegCaches ?? buildWallSegCaches(wallsList, 5.5);
  const waterCaches = synthCtx
    ? synthCtx.waterCaches.filter((c) => c.open.length >= 3)
    : layout.waterFeatures.map((wf) => buildPolyCache(wf.polygon)).filter((c) => c.open.length >= 3);
  const ecoRng = FastXoshiroPrng.fromSeed(`${seed ?? 'eco-v15'}::poisson-ecology`);

  const isUnderworld = layout.tierMeta?.role === 'underworld' || (layout.tierMeta?.zIndex ?? 0) < 0;
  const isMultiTierLayout = Boolean(layout.tierMeta && layout.tierMeta.stackMode !== 'single');
  const maxTreesForTier = isMultiTierLayout
    ? (layout.tierMeta?.zIndex ?? 0) > 0
      ? 90
      : 280
    : 520;
  if (!isUnderworld) {
    // Emit market stalls BEFORE trees so any large empty non-slum plaza with < 2 stalls & low landmark coverage
    // converts cleanly into a landscaped garden park (eliminating empty blank urban voids!).
    layout.marketStalls = buildMarketStalls(
      layout.blocks,
      layout.metersPerUnit ?? 3.0,
      ecoRng.fork('stalls'),
      layout.landmarks ?? [],
      synth.buildings,
      waterCaches,
    );
    const lmOpenPolys: Array<{ open: Vec2[]; box: BBox4 }> = [];
    for (const lm of layout.landmarks ?? []) {
      const parts = lm.wings ? [lm.footprint, ...lm.wings] : [lm.footprint];
      for (const p of parts) {
        const open = stripClosingDuplicate(p);
        if (open.length >= 3) lmOpenPolys.push({ open, box: bboxOfPts(open) });
      }
    }
    const stallsList = layout.marketStalls ?? [];
    for (const blk of layout.blocks) {
      if (
        blk.kind !== 'plaza' ||
        blk.zoneArchetype === 'slum_tenement' ||
        blk.id === 'plaza-ceremonial-forecourt' ||
        blk.id === 'plaza-citadel-2f-plinth' ||
        blk.id.includes('citadel-2f-plinth') ||
        blk.id.startsWith('plaza-bridgehead-')
      ) {
        continue;
      }
      const open = stripClosingDuplicate(blk.polygon);
      if (open.length < 3 || Math.abs(signedArea(open)) < 260) continue;
      let stallHits = 0;
      for (let si = 0; si < stallsList.length; si += 1) {
        const sc = stallsList[si].center;
        if (pointInOpenPolyXY(sc[0], sc[1], open)) {
          stallHits += 1;
          if (stallHits >= 2) break;
        }
      }
      if (stallHits >= 2) continue;
      // Estimate landmark coverage inside this plaza
      const bb = bboxOfPts(open);
      const nearLm: Vec2[][] = [];
      for (let li = 0; li < lmOpenPolys.length; li += 1) {
        const lp = lmOpenPolys[li];
        if (bb.maxX >= lp.box.minX && bb.minX <= lp.box.maxX && bb.maxY >= lp.box.minY && bb.minY <= lp.box.maxY) {
          nearLm.push(lp.open);
        }
      }
      if (nearLm.length === 0) {
        blk.kind = 'park';
        continue;
      }
      let insideN = 0;
      let lmHitN = 0;
      for (let iy = 0; iy < 5; iy += 1) {
        const sy = bb.minY + ((iy + 0.5) / 5) * (bb.maxY - bb.minY);
        for (let ix = 0; ix < 5; ix += 1) {
          const sx = bb.minX + ((ix + 0.5) / 5) * (bb.maxX - bb.minX);
          if (!pointInOpenPolyXY(sx, sy, open)) continue;
          insideN += 1;
          for (let li = 0; li < nearLm.length; li += 1) {
            if (pointInOpenPolyXY(sx, sy, nearLm[li])) {
              lmHitN += 1;
              break;
            }
          }
        }
      }
      if (insideN > 0 && lmHitN / insideN < 0.35) {
        blk.kind = 'park';
      }
    }
    layout.trees = buildClusteredTrees(
      width,
      height,
      effectiveBoundary,
      waterCaches,
      effectiveWallCaches,
      layout.suburbZones ?? [],
      layout.blocks,
      ecoRng,
      synth.buildings,
      layout.landmarks ?? [],
      layout.streets,
      maxTreesForTier,
      synthCtx
        ? {
            roads: synthCtx.roads,
            roadGrid: synthCtx.roadGrid,
            visitR: synthCtx.visitR,
            stamp: synthCtx.stamp,
          }
        : undefined,
    );
  }
}
