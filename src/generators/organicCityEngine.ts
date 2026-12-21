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
  DEFAULT_COORDINATE_HEIGHT,
  DEFAULT_COORDINATE_WIDTH,
  type AnnotationEntity,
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
  generateDocument,
} from '../engine/generator';
import {
  chaikinSmoothOpen,
  clamp,
  closeRing,
  computeBBox,
  dist,
  ensurePositiveWinding,
  polygonArea,
  polygonCentroid,
  stripClosingDuplicate,
} from '../engine/geometry';
import { createSimplex2D, fbm2D } from '../engine/noise';
import { createPrng, type Prng } from '../engine/prng';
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
  bandN: number;
  bandInvW: number;
  bandMinY: Float64Array | null;
  bandMaxY: Float64Array | null;
}

function buildPolyCache(ring: readonly Vec2[]): PolyCache {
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
  let bandN = 0;
  let bandInvW = 0;
  let bandMinY: Float64Array | null = null;
  let bandMaxY: Float64Array | null = null;
  const spanX = maxX - minX;
  if (open.length >= 24 && spanX > 1e-4) {
    bandN = 32;
    bandInvW = bandN / spanX;
    bandMinY = new Float64Array(bandN);
    bandMaxY = new Float64Array(bandN);
    bandMinY.fill(Infinity);
    bandMaxY.fill(-Infinity);
    const n = open.length;
    for (let i = 0; i < n; i += 1) {
      const a = open[i];
      const b = open[(i + 1) % n];
      const ex0 = a[0] < b[0] ? a[0] : b[0];
      const ex1 = a[0] > b[0] ? a[0] : b[0];
      const ey0 = a[1] < b[1] ? a[1] : b[1];
      const ey1 = a[1] > b[1] ? a[1] : b[1];
      const b0 = clamp(Math.floor((ex0 - minX) * bandInvW), 0, bandN - 1);
      const b1 = clamp(Math.floor((ex1 - minX) * bandInvW), 0, bandN - 1);
      for (let bi = b0; bi <= b1; bi += 1) {
        if (ey0 < bandMinY[bi]) bandMinY[bi] = ey0;
        if (ey1 > bandMaxY[bi]) bandMaxY[bi] = ey1;
      }
    }
  }
  return {
    open,
    minX,
    minY,
    maxX,
    maxY,
    cx: c[0],
    cy: c[1],
    area: open.length >= 3 ? polygonArea(open) : 0,
    bandN,
    bandInvW,
    bandMinY,
    bandMaxY,
  };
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
  for (let i = 0, j = n - 1; i < n; j = i, i += 1) {
    const xi = open[i][0];
    const yi = open[i][1];
    const xj = open[j][0];
    const yj = open[j][1];
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-12) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function pointInPolyCache(px: number, py: number, poly: PolyCache): boolean {
  if (bboxOutsidePolyBands(px, py, px, py, 0, poly)) return false;
  return pointInOpenPolyXY(px, py, poly.open);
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
  if (lenSq < 1e-12) return (px - ax) * (px - ax) + (py - ay) * (py - ay);
  const t = clamp(((px - ax) * dx + (py - ay) * dy) / lenSq, 0, 1);
  const cx = ax + dx * t;
  const cy = ay + dy * t;
  return (px - cx) * (px - cx) + (py - cy) * (py - cy);
}

function minDistToOpenRing(px: number, py: number, open: readonly Vec2[]): number {
  const n = open.length;
  let bestSq = Infinity;
  for (let i = 0; i < n; i += 1) {
    const a = open[i];
    const b = open[(i + 1) % n];
    const dSq = pointToSegDistSq(px, py, a[0], a[1], b[0], b[1]);
    if (dSq < bestSq) bestSq = dSq;
  }
  return Math.sqrt(bestSq);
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
  for (let i = 0; i < n; i += 1) {
    const cur = open[i];
    const nxt = open[(i + 1) % n];
    const dCur = (cur[0] - ox) * nx + (cur[1] - oy) * ny;
    const dNxt = (nxt[0] - ox) * nx + (nxt[1] - oy) * ny;
    const curIn = dCur >= 0;
    const nxtIn = dNxt >= 0;
    if (curIn && nxtIn) {
      out.push(nxt);
    } else if (curIn && !nxtIn) {
      const denom = dCur - dNxt;
      if (Math.abs(denom) > 1e-10) {
        const t = dCur / denom;
        out.push([cur[0] + (nxt[0] - cur[0]) * t, cur[1] + (nxt[1] - cur[1]) * t]);
      }
    } else if (!curIn && nxtIn) {
      const denom = dCur - dNxt;
      if (Math.abs(denom) > 1e-10) {
        const t = dCur / denom;
        out.push([cur[0] + (nxt[0] - cur[0]) * t, cur[1] + (nxt[1] - cur[1]) * t]);
      }
      out.push(nxt);
    }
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

function offsetPolyline(line: readonly Vec2[], signedOffset: number): Vec2[] {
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
    out.push([line[i][0] + nx * signedOffset, line[i][1] + ny * signedOffset]);
  }
  return out;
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
      if (margin > 0 && minDistToOpenRing(p[0], p[1], wp.open) < margin) return true;
    }
    const c = polygonCentroid(open);
    if (pointInPolyCache(c[0], c[1], wp)) return true;
    if (margin > 0 && minDistToOpenRing(c[0], c[1], wp.open) < margin) return true;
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
  return false;
}

function pointInAnyWater(px: number, py: number, waters: readonly PolyCache[], margin = 0): boolean {
  for (let w = 0; w < waters.length; w += 1) {
    const wp = waters[w];
    if (bboxOutsidePolyBands(px, py, px, py, margin, wp)) {
      continue;
    }
    if (pointInPolyCache(px, py, wp)) return true;
    if (margin > 0 && minDistToOpenRing(px, py, wp.open) < margin) return true;
  }
  return false;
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
  for (const wall of walls) {
    const halfBuf = wall.thickness * 0.5 + extraPatrolU;
    const polylines =
      wall.segments && wall.segments.length > 0
        ? wall.segments
        : [closeRing(wall.outerRing)];
    for (const seg of polylines) {
      if (seg.length < 2) continue;
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const p of seg) {
        if (p[0] < minX) minX = p[0];
        if (p[1] < minY) minY = p[1];
        if (p[0] > maxX) maxX = p[0];
        if (p[1] > maxY) maxY = p[1];
      }
      out.push({ polyline: seg, minX, minY, maxX, maxY, halfBuffer: halfBuf });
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
    if (minDistToPolylineXY(px, py, ws.polyline) < buf) return true;
  }
  return false;
}


class FlatSpatialGrid<T> {
  private readonly cols: number;
  private readonly rows: number;
  private readonly invCell: number;
  private readonly cells: T[][];

  constructor(width: number, height: number, cellSize: number) {
    this.invCell = 1 / Math.max(2, cellSize);
    this.cols = Math.max(1, Math.ceil(width * this.invCell) + 2);
    this.rows = Math.max(1, Math.ceil(height * this.invCell) + 2);
    this.cells = new Array<T[]>(this.cols * this.rows);
  }

  insert(minX: number, minY: number, maxX: number, maxY: number, item: T): void {
    const c0 = clamp(Math.floor(minX * this.invCell), 0, this.cols - 1);
    const c1 = clamp(Math.floor(maxX * this.invCell), 0, this.cols - 1);
    const r0 = clamp(Math.floor(minY * this.invCell), 0, this.rows - 1);
    const r1 = clamp(Math.floor(maxY * this.invCell), 0, this.rows - 1);
    for (let r = r0; r <= r1; r += 1) {
      const rowOff = r * this.cols;
      for (let c = c0; c <= c1; c += 1) {
        const idx = rowOff + c;
        let bucket = this.cells[idx];
        if (!bucket) {
          bucket = [];
          this.cells[idx] = bucket;
        }
        bucket.push(item);
      }
    }
  }

  query(minX: number, minY: number, maxX: number, maxY: number, fn: (item: T) => boolean): boolean {
    const c0 = clamp(Math.floor(minX * this.invCell), 0, this.cols - 1);
    const c1 = clamp(Math.floor(maxX * this.invCell), 0, this.cols - 1);
    const r0 = clamp(Math.floor(minY * this.invCell), 0, this.rows - 1);
    const r1 = clamp(Math.floor(maxY * this.invCell), 0, this.rows - 1);
    for (let r = r0; r <= r1; r += 1) {
      const rowOff = r * this.cols;
      for (let c = c0; c <= c1; c += 1) {
        const bucket = this.cells[rowOff + c];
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

function bboxGap4(a: BBox4, b: BBox4): number {
  const dx = Math.max(0, a.minX - b.maxX, b.minX - a.maxX);
  const dy = Math.max(0, a.minY - b.maxY, b.minY - a.maxY);
  return Math.hypot(dx, dy);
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
  if (segCrossesSeg(ax, ay, bx, by, cx, cy, dx, dy)) return 0;
  let best = pointToSegDistSq(ax, ay, cx, cy, dx, dy);
  const d2 = pointToSegDistSq(bx, by, cx, cy, dx, dy);
  if (d2 < best) best = d2;
  const d3 = pointToSegDistSq(cx, cy, ax, ay, bx, by);
  if (d3 < best) best = d3;
  const d4 = pointToSegDistSq(dx, dy, ax, ay, bx, by);
  return d4 < best ? d4 : best;
}

function segSegDistXY(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
): number {
  return Math.sqrt(segSegDistSqXY(ax, ay, bx, by, cx, cy, dx, dy));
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

/** Exact `polyPolyDistance(a, b) < limit` with segment-bbox culling & immediate early-exit. */
function polyPolyCloserThan(a: readonly Vec2[], b: readonly Vec2[], limit: number): boolean {
  const na = a.length;
  const nb = b.length;
  if (na < 3 || nb < 3) return false;
  if (pointInOpenPolyXY(a[0][0], a[0][1], b) || pointInOpenPolyXY(b[0][0], b[0][1], a)) return true;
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
  return false;
}

/** Exact `polySegDistance(open, ax, ay, bx, by) < limit` with segment-bbox culling & immediate early-exit. */
function polySegCloserThan(
  open: readonly Vec2[],
  ax: number,
  ay: number,
  bx: number,
  by: number,
  limit: number,
): boolean {
  const n = open.length;
  if (n < 3) return false;
  if (pointInOpenPolyXY(ax, ay, open) || pointInOpenPolyXY(bx, by, open)) return true;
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
  for (let i = 1; i < line.length; i += 1) {
    if (polySegCloserThan(open, line[i - 1][0], line[i - 1][1], line[i][0], line[i][1], limit)) return true;
  }
  return false;
}

/** Exact polygon ↔ open polyline distance. */
function polyPolylineDistance(open: readonly Vec2[], line: readonly Vec2[]): number {
  let best = Infinity;
  for (let i = 1; i < line.length; i += 1) {
    const d = polySegDistance(open, line[i - 1][0], line[i - 1][1], line[i][0], line[i][1]);
    if (d < best) {
      best = d;
      if (best <= 0) return 0;
    }
  }
  return best;
}

function pointToPolyDistance(px: number, py: number, open: readonly Vec2[]): number {
  if (pointInOpenPolyXY(px, py, open)) return 0;
  return minDistToOpenRing(px, py, open);
}

/** Exact erosion for convex polygons (conservative kernel-subset for mildly concave ones). */
function insetPolygonByHalfPlanes(open: readonly Vec2[], d: number): Vec2[] {
  const n = open.length;
  if (n < 3) return [];
  const orient = signedArea(open) >= 0 ? 1 : -1;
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
function splitPolygonByPolyline(open: readonly Vec2[], line: readonly Vec2[]): [Vec2[], Vec2[]] | null {
  const n = open.length;
  if (n < 3 || line.length < 2) return null;
  const hits: Array<{ s: number; k: number; e: number; te: number; p: Vec2 }> = [];
  for (let k = 0; k + 1 < line.length; k += 1) {
    const a = line[k];
    const b = line[k + 1];
    for (let e = 0; e < n; e += 1) {
      const c = open[e];
      const d = open[(e + 1) % n];
      const r = segIntersectParams(a[0], a[1], b[0], b[1], c[0], c[1], d[0], d[1]);
      if (!r) continue;
      hits.push({ s: k + r[0], k, e, te: r[1], p: [a[0] + (b[0] - a[0]) * r[0], a[1] + (b[1] - a[1]) * r[0]] });
    }
  }
  if (hits.length < 2) return null;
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
  kind: 'street' | 'alley';
  phantom: boolean;
}

interface BspParams {
  orthogonal: boolean;
  targetAt: (x: number, y: number) => number;
  minLeafArea: number;
  minLeafWidth: number;
  gridOrigin: Vec2;
  pitch: number;
  streetFor: (depth: number, x: number, y: number) => { width: number; kind: 'street' | 'alley' } | null;
  skew: number;
  skewAt?: (x: number, y: number) => number;
  maxNodes: number;
}

function polyFrameExtents(open: readonly Vec2[], theta: number): { uExt: number; vExt: number } {
  const cs = Math.cos(theta);
  const sn = Math.sin(theta);
  let uMin = Infinity;
  let uMax = -Infinity;
  let vMin = Infinity;
  let vMax = -Infinity;
  for (let i = 0; i < open.length; i += 1) {
    const u = open[i][0] * cs + open[i][1] * sn;
    const v = -open[i][0] * sn + open[i][1] * cs;
    if (u < uMin) uMin = u;
    if (u > uMax) uMax = u;
    if (v < vMin) vMin = v;
    if (v > vMax) vMax = v;
  }
  return { uExt: uMax - uMin, vExt: vMax - vMin };
}

function longestEdgeAngle(open: readonly Vec2[]): number {
  let best = 0;
  let ang = 0;
  for (let i = 0; i < open.length; i += 1) {
    const a = open[i];
    const b = open[(i + 1) % open.length];
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (l > best) {
      best = l;
      ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
    }
  }
  return ang;
}

function runObstacleBsp(
  roots: readonly Vec2[][],
  obstacles: readonly ObstacleSeg[],
  width: number,
  height: number,
  params: BspParams,
  rng: Prng,
): { leaves: Vec2[][]; chords: BspChord[] } {
  const grid = new FlatSpatialGrid<number>(width + 64, height + 64, 64);
  for (let i = 0; i < obstacles.length; i += 1) {
    const o = obstacles[i];
    grid.insert(o.minX, o.minY, o.maxX, o.maxY, i);
  }
  const visit = new Int32Array(Math.max(1, obstacles.length));
  let stamp = 0;
  const leaves: Vec2[][] = [];
  const chords: BspChord[] = [];
  const stack: Array<{ poly: Vec2[]; depth: number }> = roots.map((p) => ({ poly: p.slice(), depth: 0 }));
  let nodes = 0;

  const validPiece = (p: Vec2[]): boolean => p.length >= 3 && Math.abs(signedArea(p)) >= params.minLeafArea;

  const normalSplit = (poly: Vec2[], depth: number): boolean => {
    const theta = params.orthogonal ? 0 : longestEdgeAngle(poly);
    const ext = polyFrameExtents(poly, theta);
    const cs = Math.cos(theta);
    const sn = Math.sin(theta);
    let n0x = cs;
    let n0y = sn;
    if (ext.vExt > ext.uExt) {
      n0x = -sn;
      n0y = cs;
    }
    const cenPoly = polygonCentroid(poly);
    const localSkew = params.skewAt ? params.skewAt(cenPoly[0], cenPoly[1]) : params.skew;
    const sk = params.orthogonal ? 0 : rng.range(-localSkew, localSkew);
    const nx = n0x * Math.cos(sk) - n0y * Math.sin(sk);
    const ny = n0x * Math.sin(sk) + n0y * Math.cos(sk);
    let sMin = Infinity;
    let sMax = -Infinity;
    for (let i = 0; i < poly.length; i += 1) {
      const s = poly[i][0] * nx + poly[i][1] * ny;
      if (s < sMin) sMin = s;
      if (s > sMax) sMax = s;
    }
    const range = sMax - sMin;
    if (range < 4) return false;
    let s0: number;
    if (params.orthogonal && params.pitch > 0) {
      const o = params.gridOrigin[0] * nx + params.gridOrigin[1] * ny;
      const mid = (sMin + sMax) * 0.5;
      s0 = o + Math.round((mid - o) / params.pitch) * params.pitch;
      if (s0 < sMin + range * 0.3 || s0 > sMax - range * 0.3) s0 = mid;
    } else {
      s0 = sMin + range * rng.range(0.38, 0.62);
    }
    const street = params.streetFor(depth, cenPoly[0], cenPoly[1]);
    const gh = street ? street.width * 0.5 + 1.12 : 0;
    const left = clipPolyByHalfPlane(poly, nx * (s0 + gh), ny * (s0 + gh), nx, ny);
    const right = clipPolyByHalfPlane(poly, nx * (s0 - gh), ny * (s0 - gh), -nx, -ny);
    const okL = validPiece(left);
    const okR = validPiece(right);
    if (!okL && !okR) return false;
    if (okL) stack.push({ poly: left, depth: depth + 1 });
    if (okR) stack.push({ poly: right, depth: depth + 1 });
    if (street && okL && okR) {
      const ch = lineChordInPoly(poly, nx * s0, ny * s0, -ny, nx);
      if (ch) {
        const ddx = ch[1][0] - ch[0][0];
        const ddy = ch[1][1] - ch[0][1];
        const l = Math.max(1e-6, Math.hypot(ddx, ddy));
        const ext = Math.min(2.2, Math.max(1.5, gh));
        const ex = (ddx / l) * ext;
        const ey = (ddy / l) * ext;
        chords.push({
          a: [ch[0][0] - ex, ch[0][1] - ey],
          b: [ch[1][0] + ex, ch[1][1] + ey],
          width: street.width,
          kind: street.kind,
          phantom: false,
        });
      }
    }
    return true;
  };

  while (stack.length > 0 && nodes < params.maxNodes) {
    nodes += 1;
    const node = stack.pop()!;
    const poly = node.poly;
    if (!validPiece(poly)) continue;
    const bb = bboxOfPts(poly);
    stamp += 1;
    let best = -1;
    let bestScore = -Infinity;
    let bestD = 0;
    grid.query(bb.minX, bb.minY, bb.maxX, bb.maxY, (idx) => {
      if (visit[idx] === stamp) return false;
      visit[idx] = stamp;
      const o = obstacles[idx];
      if (o.maxX < bb.minX || o.minX > bb.maxX || o.maxY < bb.minY || o.minY > bb.maxY) return false;
      const d = polySegDistance(poly, o.ax, o.ay, o.bx, o.by);
      if (d >= o.c - 0.02) return false;
      const score = d <= 1e-9 ? 1e6 + o.len : o.c - d;
      if (score > bestScore) {
        bestScore = score;
        best = idx;
        bestD = d;
      }
      return false;
    });

    const cen = polygonCentroid(poly);
    const T = params.targetAt(cen[0], cen[1]);
    if (best >= 0) {
      const o = obstacles[best];
      const diam = Math.max(bb.maxX - bb.minX, bb.maxY - bb.minY);
      const c = o.c + 0.04;
      if (o.side === 1 || o.side === -1) {
        const sgn = o.side;
        const piece = clipPolyByHalfPlane(poly, o.ax + o.nx * c * sgn, o.ay + o.ny * c * sgn, o.nx * sgn, o.ny * sgn);
        if (validPiece(piece)) stack.push({ poly: piece, depth: node.depth });
        continue;
      }
      let minS = Infinity;
      let maxS = -Infinity;
      for (let i = 0; i < poly.length; i += 1) {
        const s = (poly[i][0] - o.ax) * o.nx + (poly[i][1] - o.ay) * o.ny;
        if (s < minS) minS = s;
        if (s > maxS) maxS = s;
      }
      const straddle = minS < -0.02 && maxS > 0.02;
      if (straddle && bestD <= 1e-9) {
        if (diam > Math.max(o.len * 2.6, T * 3.2) && normalSplit(poly, node.depth)) continue;
        const A = clipPolyByHalfPlane(poly, o.ax + o.nx * c, o.ay + o.ny * c, o.nx, o.ny);
        const B = clipPolyByHalfPlane(poly, o.ax - o.nx * c, o.ay - o.ny * c, -o.nx, -o.ny);
        const okA = validPiece(A);
        const okB = validPiece(B);
        if (okA) stack.push({ poly: A, depth: node.depth });
        if (okB) stack.push({ poly: B, depth: node.depth });
        if (okA && okB && o.roadWidth > 0) {
          const ch = lineChordInPoly(poly, o.ax, o.ay, o.tx, o.ty);
          if (ch) {
            chords.push({
              a: ch[0],
              b: ch[1],
              width: Math.min(o.roadWidth, 4.6),
              kind: 'street',
              phantom: true,
            });
          }
        }
        continue;
      }
      const cands = [
        clipPolyByHalfPlane(poly, o.ax + o.nx * c, o.ay + o.ny * c, o.nx, o.ny),
        clipPolyByHalfPlane(poly, o.ax - o.nx * c, o.ay - o.ny * c, -o.nx, -o.ny),
        clipPolyByHalfPlane(poly, o.bx + o.tx * c, o.by + o.ty * c, o.tx, o.ty),
        clipPolyByHalfPlane(poly, o.ax - o.tx * c, o.ay - o.ty * c, -o.tx, -o.ty),
      ];
      let bestPiece: Vec2[] | null = null;
      let bestArea = 0;
      for (const cand of cands) {
        if (cand.length < 3) continue;
        const a = Math.abs(signedArea(cand));
        if (a > bestArea) {
          bestArea = a;
          bestPiece = cand;
        }
      }
      if (bestPiece && validPiece(bestPiece)) stack.push({ poly: bestPiece, depth: node.depth });
      continue;
    }

    // Obstacle-free piece: leaf or organic / orthogonal half-plane split
    const theta = params.orthogonal ? 0 : longestEdgeAngle(poly);
    const ext = polyFrameExtents(poly, theta);
    const area = Math.abs(signedArea(poly));
    const isLeaf = Math.max(ext.uExt, ext.vExt) <= T * 1.32 && area <= T * T * 1.2;
    if (isLeaf || !normalSplit(poly, node.depth)) {
      if (Math.min(ext.uExt, ext.vExt) >= params.minLeafWidth) leaves.push(poly);
    }
  }
  return { leaves, chords };
}

/* -------------------------------------------------------------------------- */
/* 2. City Config Resolution                                                  */
/* -------------------------------------------------------------------------- */

interface ResolvedCityConfig {
  morphology: CityMorphology;
  wallRings: CityWallRingCount;
  waterFeatureMode: CityWaterFeatureMode;
  includeMoat: boolean;
  cityScale: CityScaleTier;
  prosperity: CityProsperityTier;
  metersPerUnit: number;
  hasHarborLandmark: boolean;
  isRuralVillage: boolean;
  rxRatio: number;
  ryRatio: number;
  districts: readonly string[];
  districtZones: Readonly<Record<string, CityUrbanZoneArchetype>>;
  rawPrompt: string;
}

function resolveCityConfig(
  settlementKind: SettlementKind,
  blueprint: CityBlueprintSpec | undefined,
  anchors: readonly BoundaryAnchor[],
  metersPerUnit: number,
  rng: Prng,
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
      : isRuralVillage || settlementKind === 'fortress'
        ? 'quiet'
        : 'bustling');

  let waterFeatureMode: CityWaterFeatureMode = blueprint?.waterFeatureMode ?? 'auto';
  let includeMoat = waterFeatureMode === 'moat_ring';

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
    if (anchors.some((a) => a.kind === 'river')) {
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
    } else if (settlementKind !== 'fortress' && !isRuralVillage) {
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
  if (waterFeatureMode === 'moat_ring' && wallRings > 0) {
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
      ? 0.392
      : cityScale === 'megacity'
        ? 0.390
        : cityScale === 'grand_city'
          ? 0.35
          : 0.30;

  return {
    morphology,
    wallRings,
    waterFeatureMode,
    includeMoat,
    cityScale,
    prosperity,
    metersPerUnit,
    hasHarborLandmark,
    isRuralVillage,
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
    '观海宫廷高台区',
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

/* -------------------------------------------------------------------------- */
/* 4. Step 1 — Water, Islands & Continuous Stone Quay                         */
/* -------------------------------------------------------------------------- */

interface WaterBuildResult {
  waterFeatures: StreetWaterFeature[];
  waterCaches: PolyCache[];
  quayStreets: StreetSegment[];
  harborCoastline?: Vec2[];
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
  clampMinX?: number,
  clampMaxX?: number,
): Vec2[][] {
  let idxLo = clamp(Math.round(0.20 * (coast.length - 1)), 4, coast.length - 5);
  let idxHi = clamp(Math.round(0.80 * (coast.length - 1)), idxLo + 2, coast.length - 5);
  const hasClamp = typeof clampMinX === 'number' && typeof clampMaxX === 'number' && clampMaxX > clampMinX + 40;
  if (hasClamp) {
    // Map actual coastal wall-terminal X span directly onto coastline vertices (NEVER approximate with x/width!)
    let first = -1;
    let last = -1;
    for (let k = 4; k <= coast.length - 5; k += 1) {
      const cx = coast[k][0];
      if (cx >= clampMinX && cx <= clampMaxX) {
        if (first < 0) first = k;
        last = k;
      }
    }
    if (first >= 0 && last > first + 1) {
      idxLo = first;
      idxHi = last;
    } else {
      const loF = clamp(clampMinX / Math.max(1, width), 0.08, 0.88);
      const hiF = clamp(clampMaxX / Math.max(1, width), loF + 0.06, 0.92);
      idxLo = clamp(Math.round(loF * (coast.length - 1)), 4, coast.length - 5);
      idxHi = clamp(Math.round(hiF * (coast.length - 1)), idxLo + 2, coast.length - 5);
    }
  }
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

  const spanX = Math.abs(coast[idxHi][0] - coast[idxLo][0]);
  const pierCount = spanX >= 420 ? 5 + rng.nextInt(0, 1) : 4 + rng.nextInt(0, 1);
  const piers: Vec2[][] = [];
  for (let p = 0; p < pierCount; p += 1) {
    const baseF = pierCount > 1 ? p / (pierCount - 1) : 0.5;
    const jitter = pierCount > 2 && p > 0 && p < pierCount - 1 ? rng.range(-0.025, 0.025) : 0;
    const idx = clamp(Math.round(idxLo + (baseF + jitter) * (idxHi - idxLo)), idxLo, idxHi);
    const base = coast[idx];
    const prev = coast[idx - 1];
    const next = coast[idx + 1];
    const dx = next[0] - prev[0];
    const dy = next[1] - prev[1];
    const len = Math.max(1e-6, Math.hypot(dx, dy));
    let ox = -dy / len;
    let oy = dx / len;
    if (oy < 0) {
      ox = -ox;
      oy = -oy;
    }
    const tx = dx / len;
    const ty = dy / len;
    const pLen = rng.range(38, 56);
    const pHW = rng.range(3.5, 4.7);
    // Keep outer piers pointing cleanly seaward without tilting outside the coastal wall terminal X span
    if (hasClamp) {
      const hardLo = clampMinX - 18;
      const hardHi = clampMaxX + 18;
      const tipXRaw = base[0] + ox * pLen;
      if (tipXRaw - pHW < hardLo || tipXRaw + pHW > hardHi) {
        ox *= 0.25;
        const nL = Math.max(1e-6, Math.hypot(ox, oy));
        ox /= nL;
        oy /= nL;
      }
    }
    // Anchor root 4.6u inland flush into st-harbor-quay centerline (<= 1.0u gap, 0 floating beach gaps!)
    const rootX = base[0] - ox * 4.6;
    const rootY = base[1] - oy * 4.6;
    const tipX = base[0] + ox * pLen;
    const tipY = base[1] + oy * pLen;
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

function buildHarborWater(
  width: number,
  height: number,
  coreCenter: Vec2,
  rng: Prng,
  anchors: readonly BoundaryAnchor[] = [],
): WaterBuildResult {
  // Natural crescent bay sweeping across southern edge (32%-38% of height)
  const bayTopY = height * (0.64 + rng.range(-0.02, 0.02));
  const baySideY = height * (0.80 + rng.range(-0.02, 0.02));
  const samples = 56;
  const coast: Vec2[] = [];
  for (let i = 0; i <= samples; i += 1) {
    const t = i / samples; // 0 = west edge, 1 = east edge
    const x = t * width;
    const dx = (t - 0.5) * 2; // -1..1
    const crescent = bayTopY + Math.pow(dx, 2) * (baySideY - bayTopY) * 1.12;
    const wave =
      Math.sin(t * Math.PI * 3.5 + rng.range(0, 0.01)) * 5 +
      Math.sin(t * Math.PI * 7 + 0.8) * 2.4;
    coast.push([r2(x), r2(clamp(crescent + wave, height * 0.56, height * 0.90))]);
  }
  const poly = closeRing(
    ensurePositiveWinding([
      ...coast,
      [width, height],
      [0, height],
    ]),
  );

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
    if (ny > 0) {
      nx = -nx;
      ny = -ny;
    }
    quayPts.push([r2(coast[i][0] + nx * 4.2), r2(coast[i][1] + ny * 4.2)]);
  }

  // Evenly and naturally distributed piers spanning the curved crescent bay with flush quay anchorage
  const seaAnchor = anchors.find((a) => a.kind === 'sea_lane' || a.kind === 'coastline');
  const piers = buildAnchoredHarborPiers(coast, width, rng, seaAnchor);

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
    width: 4.8,
  };
  void coreCenter;
  return {
    waterFeatures: [wf],
    waterCaches: [cache],
    quayStreets: [quayStreet],
    harborCoastline: coast,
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
): WaterBuildResult {
  const mpu = config.metersPerUnit;
  // Sweeping natural S-bend river with genuine variable-width modulation (0.65x-1.45x) & mid-stream sandbars
  const vertical = config.wallRings <= 1 && config.cityScale !== 'megacity' && rng.chance(0.16);
  const riverYBias =
    coreCenter[1] +
    height * (config.cityScale === 'megacity' ? rng.range(0.135, 0.16) : rng.range(0.08, 0.12));
  const sSign = rng.chance(0.5) ? 1 : -1;
  const amp1 = rng.range(82, 108) * sSign;
  const amp2 = rng.range(20, 32) * (rng.chance(0.5) ? 1 : -1);
  const tilt = rng.range(-34, 34);
  // Keep primary S-phase & width-modulation inflection squarely INSIDE the urban core (t ∈ [0.22..0.78])!
  const phase1 = rng.range(-0.18, 0.18);
  const phase2 = rng.range(-0.40, 0.40);
  const wPhase1 = rng.range(-0.32, 0.32);
  const wPhase2 = rng.range(0, Math.PI * 2);
  const baseHalfW = clamp(mToU(84, mpu) * 0.5 + 14.5, 20, 32);

  const samples = 68;
  const centerline: Vec2[] = [];
  const halfWidths: number[] = [];

  for (let i = 0; i <= samples; i += 1) {
    const t = i / samples;
    // Guarantees BOTH a wide basin and a natural narrow bridge-crossing reach inside the urban core [0.22..0.78]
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

  const riverPoly = buildRibbonPolygon(centerline, halfWidths);
  const riverCache = buildPolyCache(riverPoly);

  // Continuous riverbank quay promenade streets tightly hugging the ACTUAL variable riverbanks (<= 12.6u wall watergate!)
  const quayGap = 4.0;
  const leftQuayPts = offsetPolylineVariable(
    centerline,
    halfWidths.map((hw) => hw + quayGap),
  ).filter((_, i) => i % 2 === 0 || i === centerline.length - 1);
  const rightQuayPts = offsetPolylineVariable(
    centerline,
    halfWidths.map((hw) => -(hw + quayGap)),
  ).filter((_, i) => i % 2 === 0 || i === centerline.length - 1);

  // Non-uniform organic river crossings favoring natural narrows (NOT evenly spaced band-aids!)
  const bridgeWindows: ReadonlyArray<[number, number]> = rng.chance(0.55)
    ? [
        [0.19, 0.26],
        [0.39, 0.46],
        [0.54, 0.61],
        [0.75, 0.83],
      ]
    : [
        [0.21, 0.29],
        [0.45, 0.54],
        [0.72, 0.81],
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
    const fullLen = localHW * 2 + 12;
    const brAngle = Math.atan2(s.normal[1], s.normal[0]);
    const spec: StreetBridgeSpec = {
      position: roundPt(s.point),
      angle: r2(brAngle),
      width: r2(clamp(mToU(20, mpu) + 2.5, 6.2, 8.8)),
      length: r2(fullLen),
    };
    bridges.push(spec);
    // Terminate bridge approach strictly flush AT the variable riverbank quay centerlines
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
    // Start flush at quay water-side curb (hw + 2.4) so pier bridges the bank cleanly with 0 gap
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

  const islandPolys: PolyCache[] = [];
  if (mode === 'river_island') {
    const s = samplePolylineAtT(centerline, 0.5);
    const iLen = baseHalfW * 2.5;
    const iHW = Math.max(12, baseHalfW * 0.42);
    const islandPts: Vec2[] = [];
    const ang = Math.atan2(s.tangent[1], s.tangent[0]);
    const ca = Math.cos(ang);
    const sa = Math.sin(ang);
    for (let i = 0; i < 20; i += 1) {
      const a = (i / 20) * Math.PI * 2;
      const lx = Math.cos(a) * iLen;
      const ly = Math.sin(a) * iHW;
      islandPts.push([
        r2(s.point[0] + lx * ca - ly * sa),
        r2(s.point[1] + lx * sa + ly * ca),
      ]);
    }
    islandPolys.push(buildPolyCache(islandPts));
  }

  return {
    waterFeatures: [wf],
    waterCaches: [riverCache],
    quayStreets: [
      { id: 'st-quay-bank-a', kind: 'arterial', points: leftQuayPts.map(roundPt), width: 4.6 },
      { id: 'st-quay-bank-b', kind: 'arterial', points: rightQuayPts.map(roundPt), width: 4.6 },
    ],
    riverCenterlines: [centerline],
    islandPolys,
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
    const fullLen = localHW * 2 + 12;
    const spec: StreetBridgeSpec = {
      position: roundPt(s.point),
      angle: r2(Math.atan2(s.normal[1], s.normal[0])),
      width: r2(clamp(mToU(18, mpu) + 2, 5.8, 8.2)),
      length: r2(fullLen),
    };
    grandBridges.push(spec);
    const reach = localHW + grandQuayGap;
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
  const grandQuayN: StreetSegment = {
    id: 'st-canal-quay-n',
    kind: 'street',
    points: offsetPolylineVariable(
      grandLine,
      grandHW.map((hw) => -(hw + grandQuayGap)),
    )
      .filter((_, i) => i % 2 === 0 || i === grandLine.length - 1)
      .map(roundPt),
    width: 4.2,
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
    width: 4.2,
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
    const bQuayOff = bHW + 3.8;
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
    for (const bt of bc.bridgeTs) {
      const s = samplePolylineAtT(line, bt);
      if (pointInPolyCache(s.point[0], s.point[1], grandCache)) continue;
      const fullLen = bHW * 2 + 10;
      const spec: StreetBridgeSpec = {
        position: roundPt(s.point),
        angle: r2(Math.atan2(s.normal[1], s.normal[0])),
        width: r2(5.4),
        length: r2(fullLen),
      };
      brs.push(spec);
      // Terminate flush AT branch canal fondamenta quay centerlines (0 stub overshoot!)
      bridgeSpecs.push({
        waterId: `wf-branch-canal-${c}`,
        spec,
        a: roundPt([s.point[0] + s.normal[0] * bQuayOff, s.point[1] + s.normal[1] * bQuayOff]),
        b: roundPt([s.point[0] - s.normal[0] * bQuayOff, s.point[1] - s.normal[1] * bQuayOff]),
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
          brs.push({
            position: roundPt(hit),
            angle: r2(qAng),
            width: r2(gq.width + 0.6),
            length: r2(bHW * 2 + 9),
          });
          break;
        }
      }
    }
    // Venetian fondamenta quay lanes along BOTH banks of the branch canal, terminating cleanly at Grand Canal quays
    for (const side of [-1, 1] as const) {
      const rawQuay = offsetPolyline(line, side * bQuayOff);
      const dryRuns = splitPolylineByPredicate(
        rawQuay,
        (x, y) => !pointInAnyWater(x, y, [grandCache], 4.0),
        2.0,
      );
      dryRuns.forEach((run, ri) => {
        if (polylineLength(run) < 18) return;
        quayStreets.push({
          id: `st-canal-quay-b${c}-${side > 0 ? 'e' : 'w'}-${ri}`,
          kind: 'street',
          points: run,
          width: 3.8,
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
      const midS = samplePolylineAtT(sideLine, 0.5);
      if (
        !pointInPolyCache(midS.point[0], midS.point[1], grandCache) &&
        !pointInPolyCache(midS.point[0], midS.point[1], branchCaches[1])
      ) {
        const sQuayOff = sHW + 3.6;
        const spec: StreetBridgeSpec = {
          position: roundPt(midS.point),
          angle: r2(Math.atan2(midS.normal[1], midS.normal[0])),
          width: r2(4.8),
          length: r2(sHW * 2 + 10),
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
              length: r2(sHW * 2 + 9),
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
    return buildHarborWater(width, height, coreCenter, rng, anchors);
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
    // On crescent_harbor, smoothly clamp southern arc onto dry side of bay!
    if (hasHarbor && harborCoastline && harborCoastline.length >= 2) {
      let maxAllowedY = py;
      for (let k = 1; k < harborCoastline.length; k += 1) {
        const ca = harborCoastline[k - 1];
        const cb = harborCoastline[k];
        if (px >= Math.min(ca[0], cb[0]) - 2 && px <= Math.max(ca[0], cb[0]) + 2) {
          const t = Math.abs(cb[0] - ca[0]) > 1e-4 ? clamp((px - ca[0]) / (cb[0] - ca[0]), 0, 1) : 0.5;
          const cyShore = ca[1] + (cb[1] - ca[1]) * t;
          maxAllowedY = Math.min(maxAllowedY, cyShore - 8);
          break;
        }
      }
      py = maxAllowedY;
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
  const dense: Vec2[] = [];
  for (let i = 0; i < n; i += 1) {
    const a = open[i];
    const b = open[(i + 1) % n];
    const steps = Math.max(1, Math.ceil(dist(a, b) / 1.5));
    for (let s = 0; s < steps; s += 1) {
      const t = s / steps;
      dense.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    }
  }
  const m = dense.length;
  const isDry: boolean[] = new Array<boolean>(m);
  let anyWet = false;
  for (let i = 0; i < m; i += 1) {
    const px = dense[i][0];
    const py = dense[i][1];
    let wet = pointInAnyWater(px, py, waters, bankSetback);
    if (!wet) {
      for (const k of keepOut) {
        if (px < k.box.minX - k.clearance || px > k.box.maxX + k.clearance) continue;
        if (py < k.box.minY - k.clearance || py > k.box.maxY + k.clearance) continue;
        if (minDistToPolylineXY(px, py, k.line) < k.clearance) {
          wet = true;
          break;
        }
      }
    }
    isDry[i] = !wet;
    if (wet) anyWet = true;
  }
  if (!anyWet) return { segments: [], towers: [] };
  const startWet = isDry.indexOf(false);
  const segments: Vec2[][] = [];
  const towers: Vec2[] = [];
  let current: Vec2[] = [];
  const flush = (): void => {
    if (current.length >= 3 && polylineLength(current) >= minSegLen) {
      const simp = simplifyRdp(current, 0.2).map(roundPt);
      segments.push(simp);
      towers.push(simp[0], simp[simp.length - 1]);
    }
    current = [];
  };
  for (let k = 0; k < m; k += 1) {
    const idx = (startWet + k) % m;
    if (isDry[idx]) current.push(roundPt(dense[idx]));
    else if (current.length > 0) flush();
  }
  flush();
  if (segments.length === 0) {
    // Entire ring is hazardous: keep a stub-free empty wall (no floating remnants)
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
    2: [1.0, 0.5],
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
  const palaceCenter: Vec2 =
    config.morphology === 'imperial_grid'
      ? [coreCenter[0], coreCenter[1] - ry * 0.03]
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

  for (let r = 0; r < ringCount; r += 1) {
    const ratio = ratios[r];
    const role = roles[r];
    const frac = r / Math.max(1, ringCount - 1);
    const ringRx = rx * ratio;
    const ringRy = ry * ratio * (r === ringCount - 1 ? 0.90 : 0.96);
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
      const outerCache = buildPolyCache(outerOpen);
      ringPts = closeRing(
        ensurePositiveWinding(
          stripClosingDuplicate(rawInner).map(([x, y]) => {
            if (pointInPolyCache(x, y, outerCache) && minDistToOpenRing(x, y, outerOpen) >= 24) {
              return [r2(x), r2(y)] as Vec2;
            }
            let tx = x;
            let ty = y;
            for (let k = 1; k <= 10; k += 1) {
              const s = 1 - k * 0.06;
              tx = targetCx + (x - targetCx) * s;
              ty = targetCy + (y - targetCy) * s;
              if (pointInPolyCache(tx, ty, outerCache) && minDistToOpenRing(tx, ty, outerOpen) >= 24) break;
            }
            return [r2(tx), r2(ty)] as Vec2;
          }),
        ),
      );
    }

    const thicknessMeters = r === 0 ? 20 : r === 1 ? 16 : 13;
    const thickness = r2(mToUClamped(thicknessMeters, config.metersPerUnit, 2.8, 7.2));
    const wallHalf = thickness * 0.5;

    // Harbor & river walls terminate crisp right behind the tight waterfront quay (waterDist <= 13.0u & 0 wall<->quay overlap!)
    const keepOut = keepOutBase.map((k) => ({
      line: k.line,
      clearance: wallHalf + k.halfWidth + 3.06,
      box: bboxOfPts(k.line),
    }));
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
    const towers = clipped.towers;
    const isSolidSpot = (p: Vec2, towerClear: number): boolean => {
      let best = Infinity;
      for (const line of solidLines) {
        const d = minDistToPolylineXY(p[0], p[1], line);
        if (d < best) best = d;
      }
      if (best > 0.6) return false;
      for (const t of towers) if (dist(t, p) < towerClear) return false;
      return true;
    };

    const bastions: Vec2[] = [];
    const bastionStep = Math.max(4, Math.floor(openRing.length / (r === 0 ? 16 : r === 1 ? 12 : 8)));
    for (let i = 0; i < openRing.length; i += bastionStep) {
      const p = openRing[i];
      if (isSolidSpot(p, 10)) bastions.push(roundPt(p));
    }

    const hasMoat =
      r === 0 &&
      config.includeMoat &&
      !isHarborCity &&
      water.riverCenterlines.length === 0;
    const moatUnitScale = clamp(2.0 / Math.max(0.5, config.metersPerUnit), 0.36, 1.35);
    const moatInnerOff = thickness * 0.5 + Math.max(1.5, 3.2 * moatUnitScale);
    const moatOuterOff = thickness * 0.5 + Math.max(8.2, 14.5 * moatUnitScale);
    const moatInnerRing = hasMoat
      ? closeRing(offsetRadialRing(openRing, coreCenter[0], coreCenter[1], moatInnerOff).map(roundPt))
      : undefined;
    const moatOuterRing = hasMoat
      ? closeRing(offsetRadialRing(openRing, coreCenter[0], coreCenter[1], moatOuterOff).map(roundPt))
      : undefined;

    const gates: StreetWallGate[] = [];
    const ringCenterPt = polygonCentroid(openRing);
    const isOrth = config.morphology === 'imperial_grid';
    const impEwAxisY = isOrth ? computeImperialEwAxisY(coreCenter[1], (outerMaxY - outerMinY) * 0.5) : coreCenter[1];
    if (r === 0) {
      for (const anchor of anchors) {
        if (anchor.kind === 'air_lane') continue;
        // On open coastal harbors, sea lanes connect directly to the open bay piers (not the inland wall!)
        if (isHarborCity && (anchor.kind === 'sea_lane' || anchor.kind === 'coastline')) continue;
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
        // If anchor ray landed in clipped water or on top of a watergate tower, snap to nearest solid wall vertex!
        if (!isSolidSpot(gp, 18)) {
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

      const cardinalSpecs: Array<{ name: string; angle: number }> = [
        { name: '北门', angle: -Math.PI * 0.5 },
        { name: '东门', angle: 0 },
        ...(!isHarborCity ? [{ name: '南门', angle: Math.PI * 0.5 }] : []),
        { name: '西门', angle: Math.PI },
      ];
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
  resolveZoneAt(x: number, y: number): {
    archetype: CityUrbanZoneArchetype;
    seedId: string;
    districtName?: string;
  };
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
  const noise = createSimplex2D(createPrng(`${seed}:zone-warp`));

  // Main river horizontal bank classifier (+1 south of river, -1 north of river, 0 none)
  const mainRiver = water.riverCenterlines[0];
  let riverHoriz = false;
  if (mainRiver && mainRiver.length >= 2 && !water.harborPoly) {
    const xs = mainRiver.map((p) => p[0]);
    const ys = mainRiver.map((p) => p[1]);
    riverHoriz = Math.max(...xs) - Math.min(...xs) > (Math.max(...ys) - Math.min(...ys)) * 1.25;
  }
  const riverYAt = (x: number): number => {
    if (!riverHoriz || !mainRiver) return cy0;
    let bestY = cy0;
    let bestDx = Infinity;
    for (let i = 0; i < mainRiver.length; i += 1) {
      const dx = Math.abs(mainRiver[i][0] - x);
      if (dx < bestDx) {
        bestDx = dx;
        bestY = mainRiver[i][1];
      }
    }
    return bestY;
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

  const districtList =
    config.districts.length >= 4
      ? config.districts
      : DEFAULT_DISTRICTS_BY_MORPH[config.morphology];

  const seeds: CityZoneSeed[] = [];
  const usedArchetypes = new Set<CityUrbanZoneArchetype>();
  const isHarbor = water.harborPoly !== undefined;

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
          return snapDryInside(midCoast[0], midCoast[1] - 42);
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
    const arch: CityUrbanZoneArchetype =
      config.districtZones[name] ?? inferUrbanZoneArchetype(name);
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

  // Ensure every non-village city naturally exhibits all major urban archetypes!
  const requiredArchetypes: CityUrbanZoneArchetype[] = [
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

  const resolveZoneAt = (
    x: number,
    y: number,
  ): { archetype: CityUrbanZoneArchetype; seedId: string; districtName?: string } => {
    // Palace citadel interior is strictly royal_civic
    if (palaceWall && pointInPolyCache(x, y, palaceWall)) {
      const royalSeed = seeds.find((s) => s.archetype === 'royal_civic');
      return {
        archetype: 'royal_civic',
        seedId: royalSeed?.id ?? 'zseed-royal',
        districtName: royalSeed?.name,
      };
    }

    // Immediate harbor pierfront strip -> workshop_harbor or commercial_bustling
    if (isHarbor && harborCoast && harborCoast.length >= 2) {
      const dCoast = minDistToPolylineXY(x, y, harborCoast);
      if (dCoast < 46) {
        const wsSeed = seeds.find((s) => s.archetype === 'workshop_harbor');
        const cmSeed = seeds.find((s) => s.archetype === 'commercial_bustling');
        if (cmSeed && Math.abs(x - cx0) < rx * 0.36) {
          return { archetype: 'commercial_bustling', seedId: cmSeed.id, districtName: cmSeed.name };
        }
        if (wsSeed) {
          return { archetype: 'workshop_harbor', seedId: wsSeed.id, districtName: wsSeed.name };
        }
      }
    }

    const wx = x + noise.noise2D(x * 0.0045, y * 0.0045) * 20;
    const wy = y + noise.noise2D(x * 0.0045 + 31.7, y * 0.0045 - 17.3) * 20;
    const ptBank = bankSignAt(x, y);
    const inDenseCore =
      innerWall !== null
        ? pointInPolyCache(x, y, innerWall)
        : dist([x, y], hubPt) < Math.min(rx, ry) * 0.48;

    let bestSeed = seeds[0];
    let bestScore = Infinity;
    for (let i = 0; i < seeds.length; i += 1) {
      const s = seeds[i];
      // Prevent royal_civic from sprawling too far outside inner city when a palace wall exists
      if (palaceWall && s.archetype === 'royal_civic' && seeds.length >= 4) {
        const dPal = dist([x, y], [palaceWall.cx, palaceWall.cy]);
        if (dPal > Math.max(rx, ry) * 0.56) continue;
      }
      // Keep low-density noble estate parks and outer slums outside the dense inner core (both multi-wall & 1-wall cities!)
      if (inDenseCore && (s.archetype === 'noble_wealthy' || s.archetype === 'slum_tenement') && seeds.length >= 4) {
        continue;
      }
      let d = dist([wx, wy], s.center) / s.weight;
      // Riverbank affinity: keep south-bank zones on south bank and north-bank zones on north bank
      if (riverHoriz && s.bankSign && ptBank && s.bankSign !== ptBank) {
        d += 145;
      }
      if (d < bestScore) {
        bestScore = d;
        bestSeed = s;
      }
    }
    return {
      archetype: bestSeed.archetype,
      seedId: bestSeed.id,
      districtName: bestSeed.name,
    };
  };

  return { seeds, resolveZoneAt };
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
  const orthogonal = config.morphology === 'imperial_grid';
  const STUB = 16;

  // 1. Continuous waterfront / riverbank quay streets (trim branch-canal quays strictly inside outerWall so 0 stub pokes into farmland!)
  const outerForQuay = walls[0] ? buildPolyCache(stripClosingDuplicate(walls[0].outerRing)) : null;
  for (const qs of water.quayStreets) {
    if (outerForQuay && qs.id.startsWith('st-canal-quay-b')) {
      const insideRuns = splitPolylineByPredicate(
        qs.points,
        (x, y) => pointInPolyCache(x, y, outerForQuay) && minDistToOpenRing(x, y, outerForQuay.open) >= 9.0,
        2.0,
      );
      insideRuns.forEach((run, ri) => {
        if (polylineLength(run) < 22) return;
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

  // Pre-build staggered hillside/terrace T/Y spine for crescent_harbor (ZERO circular roundabout, ZERO 5+ ray star hub!)
  let harborHubW: Vec2 | null = null;
  let harborHubE: Vec2 | null = null;
  let harborMidW: Vec2 | null = null;
  let harborMidE: Vec2 | null = null;
  if (water.harborPoly && water.harborCoastline) {
    const spineY = clamp(coreCenter[1] - 12, height * 0.24, height * 0.50);
    harborHubW = roundPt([coreCenter[0] - 88, spineY + 6]);
    harborHubE = roundPt([coreCenter[0] + 88, spineY - 4]);
    harborMidW = roundPt([coreCenter[0] - 24, spineY - 2]);
    harborMidE = roundPt([coreCenter[0] + 24, spineY - 3]);
    const spinePts = chaikinSmoothOpen([harborHubW, harborMidW, harborMidE, harborHubE], 1).map(roundPt);
    if (!spinePts.some((p) => pointInAnyWater(p[0], p[1], water.waterCaches, 12))) {
      streets.push({
        id: 'st-harbor-terrace-spine',
        kind: 'arterial',
        points: spinePts,
        width: 7.6,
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
          width: 11.5,
        },
        {
          id: 'st-imp-axis-ew',
          kind: 'arterial',
          points: [
            [r2(bb[0] - ext), impEwAxisY],
            [r2(bb[2] + ext), impEwAxisY],
          ],
          width: 10.2,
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
        extTarget = [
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
        const extW = matchedAnchor ? 6.5 : 4.2;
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
        const isHoriz = inn[0] !== 0;
        if (isHoriz) {
          if (Math.abs(gPt[1] - impEwAxisY) < 34) continue; // served directly by st-imp-axis-ew (0 half-grid jog!)
          const endPt: Vec2 = [r2(coreCenter[0]), gPt[1]];
          if (dist(gPt, endPt) >= 20) {
            streets.push({
              id: `st-art-in-${gate.id}`,
              kind: 'arterial',
              points: [gPt, endPt],
              width: 8.6,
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
              width: 8.6,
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
      const artW = water.harborPoly ? 7.2 : 7.4;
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
  }

  // Waterfront boulevards: staggered T/Y avenues connecting the harbor terrace spine smoothly down to the bay quay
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
      const targetX = outerWall ? hb[0] + (hb[2] - hb[0]) * frac : width * frac;
      let idx = 0;
      let bestDx = Infinity;
      for (let k = 0; k < coast.length; k += 1) {
        const ddx = Math.abs(coast[k][0] - targetX);
        if (ddx < bestDx) {
          bestDx = ddx;
          idx = k;
        }
      }
      idx = clamp(idx, 2, coast.length - 3);
      const quayTarget: Vec2 = [coast[idx][0], coast[idx][1] - 4.2];
      const start: Vec2 =
        starts[fi] ?? [coreCenter[0] + (quayTarget[0] - coreCenter[0]) * 1.15, clamp(height * 0.08, 0, height)];
      const raw = buildCurvedArterial(start, quayTarget, false, rng.range(10, 22), rng);
      const trunc = truncatePolylineAtQuayOrWater(raw, water.quayStreets, water.waterCaches, 4.0);
      if (trunc.points.length >= 2 && polylineLength(trunc.points) >= 12) {
        streets.push({
          id: `st-port-fan-${Math.round(frac * 100)}`,
          kind: 'arterial',
          points: trunc.points,
          width: 7.0,
        });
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
): { kind: StreetBlockKind; ringRole: CityLandmarkRingHint; zoneArchetype: CityUrbanZoneArchetype } {
  const dCore = dist([cx, cy], coreCenter);
  let ringRole: CityLandmarkRingHint = 'outer';
  if (walls.length === 3) {
    if (pointInOpenPolyXY(cx, cy, stripClosingDuplicate(walls[2].outerRing))) ringRole = 'palace';
    else if (pointInOpenPolyXY(cx, cy, stripClosingDuplicate(walls[1].outerRing))) ringRole = 'inner';
  } else if (walls.length === 2) {
    if (pointInOpenPolyXY(cx, cy, stripClosingDuplicate(walls[1].outerRing))) ringRole = 'palace';
  } else {
    ringRole = dCore < maxRadius * 0.36 ? 'inner' : dCore < maxRadius * 0.68 ? 'middle' : 'outer';
  }

  const zoneArchetype: CityUrbanZoneArchetype = zonePlan
    ? zonePlan.resolveZoneAt(cx, cy).archetype
    : ringRole === 'palace'
      ? 'royal_civic'
      : 'residential_middle';

  let nearWater = false;
  for (const wc of water.waterCaches) {
    if (
      cx + 60 >= wc.minX &&
      cx - 60 <= wc.maxX &&
      cy + 60 >= wc.minY &&
      cy - 60 <= wc.maxY &&
      minDistToOpenRing(cx, cy, wc.open) < (water.harborPoly ? 54 : 34)
    ) {
      nearWater = true;
      break;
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
    this.stamp += 1;
    const st = this.stamp;
    return this.grid.query(px, py, px, py, (idx) => {
      if (this.visit[idx] === st) return false;
      this.visit[idx] = st;
      const s = this.segs[idx];
      const need = s.half + extra;
      return pointToSegDistSq(px, py, s.ax, s.ay, s.bx, s.by) < need * need;
    });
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
    const casingClear = st.kind === 'arterial' ? 1.92 : 1.12;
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
  const zoneAt = (x: number, y: number): CityUrbanZoneArchetype =>
    zonePlan ? zonePlan.resolveZoneAt(x, y).archetype : 'residential_middle';

  // ---- Recursive organic / orthogonal half-plane BSP inside every ward (true million-person megacity scale!)
  const targetAt = (x: number, y: number): number => {
    const dn = clamp(dist([x, y], coreCenter) / Math.max(1, maxRadius), 0, 1);
    const zone = zoneAt(x, y);
    let m: number;
    if (isImperial) {
      // Grand multi-tier imperial capital (~540-615 wards, >= 10-14 cardinal layers N/S/E/W!)
      m = isMega ? 152 + 8 * dn : mpu >= 2.5 ? 120 + 12 * dn : 86 + 12 * dn;
      if (zone === 'noble_wealthy') m *= 0.94;
      else if (zone === 'slum_tenement') m *= 0.85;
    } else if (isMega) {
      // True 5-8km megacity: 530-615 urban blocks & >= 10-15 cardinal/radial block tiers in ALL directions!
      switch (zone) {
        case 'slum_tenement':
          m = 112 + 10 * dn;
          break;
        case 'noble_wealthy':
          m = 138 + 12 * dn;
          break;
        case 'commercial_bustling':
          m = 158 + 14 * dn;
          break;
        case 'royal_civic':
          m = 162 + 14 * dn;
          break;
        case 'workshop_harbor':
          m = 168 + 14 * dn;
          break;
        case 'residential_middle':
        default:
          m = 150 + 14 * dn;
          break;
      }
    } else if (mpu >= 2.5) {
      // Grand city (mpu ~ 3.0): 320-410 urban blocks & 10-16 radial tiers (3-tier JSON < 740KB!)
      switch (zone) {
        case 'slum_tenement':
          m = 94 + 10 * dn;
          break;
        case 'noble_wealthy':
          m = 100 + 12 * dn;
          break;
        case 'commercial_bustling':
          m = 130 + 16 * dn;
          break;
        case 'royal_civic':
          m = 140 + 16 * dn;
          break;
        case 'workshop_harbor':
          m = 152 + 18 * dn;
          break;
        case 'residential_middle':
        default:
          m = 128 + 18 * dn;
          break;
      }
    } else {
      m = 82 + 16 * dn;
      if (zone === 'noble_wealthy') m *= 1.05;
      else if (zone === 'slum_tenement') m *= 0.82;
    }
    if (!opts.farmland) m *= 1.52;
    return m / mpu;
  };

  const streetForAt = (
    depth: number,
    x: number,
    y: number,
  ): { width: number; kind: 'street' | 'alley' } => {
    const zone = zoneAt(x, y);
    if (isImperial) {
      const impMain = mToUClamped(18, mpu, 3.6, 6.0);
      const impLane = mToUClamped(11, mpu, 2.2, 4.2);
      if (zone === 'slum_tenement') {
        return { width: r2(mToUClamped(4.8, mpu, 1.1, 2.2)), kind: 'alley' };
      }
      if (zone === 'noble_wealthy' || zone === 'royal_civic') {
        return depth <= 1
          ? { width: r2(mToUClamped(18, mpu, 3.6, 5.8)), kind: 'street' }
          : { width: r2(mToUClamped(13, mpu, 2.6, 4.4)), kind: 'street' };
      }
      return depth <= 1 ? { width: r2(impMain), kind: 'street' } : { width: r2(impLane), kind: 'alley' };
    }
    switch (zone) {
      case 'slum_tenement':
        // Crooked narrow slum alleys 3.5-5.5m
        return {
          width: r2(mToUClamped(depth <= 1 ? 5.2 : 4.0, mpu, 1.0, 2.0)),
          kind: 'alley',
        };
      case 'noble_wealthy':
        // Wide leafy estate boulevards 14-20m
        return {
          width: r2(mToUClamped(depth <= 1 ? 18.5 : 14.5, mpu, 3.1, 5.6)),
          kind: 'street',
        };
      case 'commercial_bustling':
        // Wide bustling commercial avenues 15-24m
        return depth <= 1
          ? { width: r2(mToUClamped(21.0, mpu, 3.8, 6.4)), kind: 'street' }
          : { width: r2(mToUClamped(15.5, mpu, 2.9, 4.8)), kind: 'street' };
      case 'royal_civic':
        return depth <= 1
          ? { width: r2(mToUClamped(20.0, mpu, 3.6, 6.2)), kind: 'street' }
          : { width: r2(mToUClamped(14.0, mpu, 2.7, 4.6)), kind: 'street' };
      case 'workshop_harbor':
        // Wide flat freight roads 13-18m
        return depth <= 1
          ? { width: r2(mToUClamped(16.5, mpu, 3.0, 5.2)), kind: 'street' }
          : { width: r2(mToUClamped(12.5, mpu, 2.4, 4.2)), kind: 'street' };
      case 'residential_middle':
      default:
        return depth <= 1
          ? { width: r2(mToUClamped(11.5, mpu, 2.3, 4.2)), kind: 'street' }
          : { width: r2(mToUClamped(7.5, mpu, 1.6, 3.0)), kind: 'alley' };
    }
  };

  const skewAt = (x: number, y: number): number => {
    const zone = zoneAt(x, y);
    switch (zone) {
      case 'slum_tenement':
        return 0.30;
      case 'noble_wealthy':
        return 0.06;
      case 'royal_civic':
        return 0.07;
      case 'commercial_bustling':
        return 0.10;
      case 'workshop_harbor':
        return 0.09;
      case 'residential_middle':
      default:
        return 0.14;
    }
  };

  const streetW = isImperial ? mToUClamped(18, mpu, 3.6, 6.0) : mToUClamped(12, mpu, 2.4, 4.4);
  const houseMinW = (isMega ? 11.5 : 10.5) / mpu;
  const houseMinD = (isMega ? 9.5 : 8.5) / mpu;
  const bsp = runObstacleBsp(
    wards,
    obstacles,
    width,
    height,
    {
      orthogonal: isImperial,
      targetAt,
      minLeafArea: Math.max(48, (houseMinW + 2.0) * (houseMinD + 2.0) * 1.8),
      minLeafWidth: Math.max(6.2, houseMinD + 2.4),
      gridOrigin: coreCenter,
      pitch: isImperial ? targetAt(coreCenter[0], coreCenter[1]) + streetW + 0.8 : 0,
      streetFor: streetForAt,
      skew: 0.14,
      skewAt,
      maxNodes: 80000,
    },
    rng,
  );

  // ---- Street chords → real street / alley segments trimmed clear of walls, water & L1 duplicates
  const wallIdx = new SegClearanceIndex(width, height, 12);
  for (const w of walls) {
    const lines = w.segments && w.segments.length > 0 ? w.segments : [closeRing(stripClosingDuplicate(w.outerRing))];
    for (const line of lines) wallIdx.add(line, w.thickness * 0.5);
  }
  const roadIdx = new SegClearanceIndex(width, height, 4);
  for (const st of l1Streets) {
    if (!st.elevated && st.points.length >= 2) roadIdx.add(st.points, st.width * 0.5);
  }
  for (const ch of bsp.chords) {
    const halfW = ch.width * 0.5;
    // Keep side streets strictly on the inland side of riverbank/harbor/canal quays so round caps stay hidden inside the wider quay!
    const waterStopMargin =
      water.harborPoly !== undefined
        ? 4.2
        : water.quayStreets.some((q) => q.id === 'st-quay-bank-a')
          ? 4.0
          : water.quayStreets.length > 0
            ? 3.8
            : halfW + 2.5;
    const runs = splitPolylineByPredicate(
      [ch.a, ch.b],
      (x, y) => {
        if (!pointInPolyCache(x, y, boundaryCache)) return false;
        if (wallIdx.hits(x, y, halfW + 3.5)) return false;
        if (pointInAnyWater(x, y, water.waterCaches, waterStopMargin)) return false;
        if (ch.phantom && roadIdx.hits(x, y, 0.9)) return false;
        return true;
      },
      1.2,
    );
    for (const run of runs) {
      if (polylineLength(run) < 7) continue;
      blockStreets.push({
        id: `st-sub-${blockStreets.length}`,
        kind: ch.kind,
        points: run,
        width: ch.width,
      });
    }
  }

  // ---- Leaves → street-bounded zone-archetyped blocks (flush to walls, riverbanks & arterials)
  const outerDrawnSegs =
    walls.length > 0 && !water.harborPoly && walls[0].segments && walls[0].segments.length > 0
      ? walls[0].segments
      : null;
  const isInUnwalledCornerPocket = (pt: Vec2): boolean => {
    if (!outerDrawnSegs || water.waterCaches.length === 0) return false;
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
  for (const leaf of bsp.leaves) {
    const poly = ensurePositiveWinding(leaf.map(roundPt));
    if (poly.length < 3) continue;
    const area = Math.abs(signedArea(poly));
    if (area < Math.max(24, (houseMinW + 1.4) * (houseMinD + 1.4))) continue;
    const c = polygonCentroid(poly);
    if (!pointInPolyCache(c[0], c[1], boundaryCache)) continue;
    if (pointInAnyWater(c[0], c[1], water.waterCaches, 0)) continue;
    if (isInUnwalledCornerPocket(c)) continue;
    const cls = classifyBlockKind(c[0], c[1], coreCenter, maxRadius, walls, water, zonePlan, rng);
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
      const dOuter = walls.length > 0 ? minDistToOpenRing(c[0], c[1], boundaryOpen) : Infinity;
      const nearWall = dOuter < (isMega ? 80 : 52) && (walls.length <= 1 || cls.ringRole === 'outer');
      const pPark = zoneArchetype === 'noble_wealthy' ? 0.06 : nearWall ? 0.05 : 0.015;
      if (rng.chance(pPark)) kind = 'park';
    }
    const id = `blk-${blocks.length}`;
    const blk: StreetBlockZone = {
      id,
      kind,
      zoneArchetype,
      polygon: closeRing(poly),
      buildings: [],
    };
    const dn = clamp(dist(c, coreCenter) / Math.max(1, maxRadius), 0, 1);
    if (kind !== 'park' && kind !== 'plaza' && kind !== 'farm') {
      if (zoneArchetype === 'noble_wealthy') {
        // Noble estates feature lush private garden lawns around their spacious U/L manors
        const inner = insetPolygonByHalfPlanes(poly, clamp(10 / mpu, 1.8, 4.2));
        if (inner.length >= 3 && Math.abs(signedArea(inner)) >= Math.max(22, area * 0.28)) {
          blk.courtyard = closeRing(ensurePositiveWinding(inner.map(roundPt)));
        }
        blk.hasCourtyardGarden = rng.chance(0.72);
      } else if (isImperial && zoneArchetype !== 'slum_tenement' && zoneArchetype !== 'workshop_harbor') {
        // Imperial grid siheyuan wards keep enclosed inner courtyards (>= 60% of checked wards!)
        if (rng.chance(0.82)) {
          const inner = insetPolygonByHalfPlanes(poly, clamp(14 / mpu, 2.4, 5.2));
          if (inner.length >= 3 && Math.abs(signedArea(inner)) >= Math.max(20, area * 0.14)) {
            blk.courtyard = closeRing(ensurePositiveWinding(inner.map(roundPt)));
            if (dn > 0.72 && rng.chance(0.18)) {
              blk.hasCourtyardGarden = true;
            }
          }
        }
      } else if (zoneArchetype === 'residential_middle' && dn > 0.74 && rng.chance(0.16)) {
        // Subtle outer-wall residential taper: sparse private rear gardens near outer wall only
        const inner = insetPolygonByHalfPlanes(poly, clamp(13 / mpu, 2.2, 4.6));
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
    const fb = runObstacleBsp(
      fwards,
      farmObs,
      width,
      height,
      {
        orthogonal: false,
        targetAt: () => 118,
        minLeafArea: 420,
        minLeafWidth: 14,
        gridOrigin: coreCenter,
        pitch: 0,
        streetFor: () => null,
        skew: 0.28,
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
          suburbZones.push({ id: `suburb-${subIdx}`, kind: 'residential', polygon: f.polygon, buildings: [] });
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
  if (pts.length <= 2) return pts.slice();
  const keep = new Uint8Array(pts.length);
  keep[0] = 1;
  keep[pts.length - 1] = 1;
  const stack: Array<[number, number]> = [[0, pts.length - 1]];
  while (stack.length > 0) {
    const [i0, i1] = stack.pop()!;
    let best = -1;
    let bestD = eps;
    const a = pts[i0];
    const b = pts[i1];
    for (let i = i0 + 1; i < i1; i += 1) {
      const d = Math.sqrt(pointToSegDistSq(pts[i][0], pts[i][1], a[0], a[1], b[0], b[1]));
      if (d > bestD) {
        bestD = d;
        best = i;
      }
    }
    if (best >= 0) {
      keep[best] = 1;
      stack.push([i0, best], [best, i1]);
    }
  }
  const out: Vec2[] = [];
  for (let i = 0; i < pts.length; i += 1) if (keep[i]) out.push(pts[i]);
  return out;
}

/** Densifies a polyline and returns the maximal runs whose samples satisfy `keep`. */
function splitPolylineByPredicate(
  points: readonly Vec2[],
  keep: (x: number, y: number) => boolean,
  step: number,
): Vec2[][] {
  const runs: Vec2[][] = [];
  let cur: Vec2[] = [];
  for (let i = 1; i < points.length; i += 1) {
    const a = points[i - 1];
    const b = points[i];
    const n = Math.max(1, Math.ceil(dist(a, b) / step));
    for (let s = i === 1 ? 0 : 1; s <= n; s += 1) {
      const t = s / n;
      const x = a[0] + (b[0] - a[0]) * t;
      const y = a[1] + (b[1] - a[1]) * t;
      if (keep(x, y)) {
        cur.push([x, y]);
      } else {
        if (cur.length >= 2) runs.push(cur);
        cur = [];
      }
    }
  }
  if (cur.length >= 2) runs.push(cur);
  return runs.map((r) => simplifyRdp(r, 0.05).map(roundPt));
}

/** Removes every non-elevated street portion within `clearance + halfWidth` of a polygon. */
function cutStreetsAroundPolygon(layout: StreetLayoutScene, poly: readonly Vec2[], clearance: number): void {
  const pb = bboxOfPts(poly);
  const out: StreetSegment[] = [];
  for (const st of layout.streets) {
    if (st.elevated || st.points.length < 2) {
      out.push(st);
      continue;
    }
    const need = st.width * 0.5 + clearance;
    if (bboxGap4(bboxOfPts(st.points), pb) > need + 1) {
      out.push(st);
      continue;
    }
    if (!polyPolylineCloserThan(poly, st.points, need)) {
      out.push(st);
      continue;
    }
    const runs = splitPolylineByPredicate(
      st.points,
      (x, y) => pointToPolyDistance(x, y, poly) >= need + 0.35,
      1.0,
    );
    let k = 0;
    for (const run of runs) {
      if (polylineLength(run) < 6) continue;
      out.push({ ...st, id: k === 0 ? st.id : `${st.id}-c${k}`, points: run });
      k += 1;
    }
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
    const open = stripClosingDuplicate(wf.polygon);
    return { open, box: bboxOfPts(open), cache: buildPolyCache(open) };
  });
  const moats = walls
    .filter((w) => w.hasMoat && w.moatOuterRing)
    .map((w) => {
      const outer = stripClosingDuplicate(w.moatOuterRing!);
      const inner = w.moatInnerRing ? stripClosingDuplicate(w.moatInnerRing) : null;
      return {
        outer,
        outerClosed: [...outer, outer[0]],
        inner,
        innerClosed: inner ? [...inner, inner[0]] : null,
        box: bboxOfPts(outer),
      };
    });
  const roadSegs: Array<{ a: Vec2; b: Vec2; half: number; cuttable: boolean; box: BBox4 }> = [];
  for (const st of layout.streets) {
    if (st.elevated || st.points.length < 2 || st.id.startsWith('st-sub-')) continue;
    const cuttable = st.id.startsWith('st-art-in-') || st.id.startsWith('st-imp-axis-') || st.id.startsWith('st-port-fan-');
    for (let i = 1; i < st.points.length; i += 1) {
      const a = st.points[i - 1];
      const b = st.points[i];
      roadSegs.push({ a, b, half: st.width * 0.5, cuttable, box: bboxOfPts([a, b]) });
    }
  }
  const outerOpen = stripClosingDuplicate(terraceRing);
  const outerCache = buildPolyCache(outerOpen);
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

  // Candidate anchor points: block centroids + a 22u lattice inside the terrace ring
  const candPts: Vec2[] = [];
  for (const blk of layout.blocks) {
    if (blk.kind === 'farm') continue;
    const c = polygonCentroid(stripClosingDuplicate(blk.polygon));
    if (pointInPolyCache(c[0], c[1], outerCache)) candPts.push(c);
  }
  for (let y = outerCache.minY + 11; y < outerCache.maxY; y += 22) {
    for (let x = outerCache.minX + 11; x < outerCache.maxX; x += 22) {
      if (pointInPolyCache(x, y, outerCache)) candPts.push([x, y]);
    }
  }

  const placed: RenderedCityLandmark[] = [];
  const placedPolys: Array<{ poly: Vec2[]; box: BBox4 }> = [];
  const claimedBlockIds = new Set<string>();

  for (let i = 0; i < ordered.length; i += 1) {
    const spec = ordered[i];
    const meta = CITY_LANDMARK_CATEGORY_META[spec.category];
    const size: CityLandmarkSize = spec.size ?? meta.defaultSize;
    const colors = LANDMARK_COLOR_BY_CATEGORY[spec.category] ?? LANDMARK_COLOR_BY_CATEGORY.custom;
    const [hw, hh] = getLandmarkHalfSizes(size, mpu);
    const desiredRing = spec.ringHint;
    const preferredZone = preferredZoneForLandmarkCategory(spec.category);
    const isWaterfront = spec.category === 'harbor' || spec.districtHint === 'waterfront';
    const angle = layout.morphology === 'imperial_grid' ? 0 : rng.range(-0.12, 0.12);
    const isPalace = spec.category === 'palace';

    const ringOf = (x: number, y: number): CityLandmarkRingHint => {
      if (walls.length === 3) {
        if (pointInPolyCache(x, y, ringCaches[2])) return 'palace';
        if (pointInPolyCache(x, y, ringCaches[1])) return 'inner';
        return 'outer';
      }
      if (walls.length === 2) return pointInPolyCache(x, y, ringCaches[1]) ? 'palace' : 'outer';
      const d = dist([x, y], layout.coreCenter ?? hub);
      const rad = Math.max(outerCache.maxX - outerCache.minX, outerCache.maxY - outerCache.minY) * 0.5;
      return d < rad * 0.36 ? 'inner' : d < rad * 0.68 ? 'middle' : 'outer';
    };
    const ringOk = (x: number, y: number): boolean => {
      if (!desiredRing || walls.length < 2) return true;
      const r = ringOf(x, y);
      if (walls.length === 3) return r === desiredRing || (desiredRing === 'middle' && r !== 'palace');
      if (desiredRing === 'palace') return r === 'palace';
      if (desiredRing === 'outer') return r === 'outer';
      return true;
    };
    const parseLmDir = (name: string) => {
      const hasN = /北|玄武/.test(name);
      const hasS = /南|朱雀/.test(name);
      const hasE = /东|青龙/.test(name);
      const hasW = /西|白虎/.test(name);
      return { north: hasN && !hasS, south: hasS && !hasN, east: hasE && !hasW, west: hasW && !hasE };
    };
    const cityCx = (layout.coreCenter ?? hub)[0];
    const cityCy = (layout.coreCenter ?? hub)[1];
    const lmDir = parseLmDir(spec.name);
    const scoreAt = (x: number, y: number): number => {
      let score = 0;
      const role = ringOf(x, y);
      if (desiredRing === 'palace') score += role === 'palace' ? 400 : role === 'inner' ? 120 : -200;
      else if (desiredRing === 'inner') score += role === 'inner' ? 350 : role === 'palace' ? 150 : -120;
      else if (desiredRing === 'middle') score += role === 'middle' ? 300 : role === 'inner' ? 140 : role === 'outer' ? 90 : -100;
      else if (desiredRing === 'outer') score += role === 'outer' ? 340 : role === 'middle' ? 140 : -220;
      if (isPalace) {
        score += 420 - dist([x, y], hub) * 1.4;
        if (layout.morphology === 'imperial_grid') {
          const outerRy = (outerCache.maxY - outerCache.minY) * 0.5;
          const ewAxisY = computeImperialEwAxisY((layout.coreCenter ?? hub)[1], outerRy);
          score += y <= ewAxisY - hh - 10 ? 520 : -900;
        }
        if (ringCaches.length > 0) {
          const dWall = minDistToOpenRing(x, y, ringCaches[0].open);
          if (dWall < 65) score -= 500;
        }
      }
      // Enforce directional hemisphere alignment for named landmarks (东*/西*/北*/南*)
      if (lmDir.east) score += x > cityCx + 18 ? 900 : -900;
      if (lmDir.west) score += x < cityCx - 18 ? 900 : -900;
      if (lmDir.north) score += y < cityCy - 18 ? 900 : -900;
      if (lmDir.south) score += y > cityCy + 18 ? 900 : -900;
      if (zonePlan) {
        const zHere = zonePlan.resolveZoneAt(x, y).archetype;
        if (zHere === preferredZone) score += 260;
        else if (spec.category === 'black_market' && zHere === 'noble_wealthy') score -= 220;
        else if (spec.category === 'smith' && zHere === 'noble_wealthy') score -= 180;
      }
      if (isWaterfront && waters.length > 0) {
        let minWD = Infinity;
        for (const w of waters) {
          const d = pointToPolyDistance(x, y, w.open);
          if (d < minWD) minWD = d;
        }
        // Seat waterfront landmarks cleanly on real shoreline (<= 50u), avoiding narrow multi-canal acute wall corners
        score += minWD <= 50 ? 940 - Math.abs(minWD - 20) * 10 : -420 - minWD * 3;
        if (waters.length >= 2 && ringCaches.length > 0) {
          const dOuterW = minDistToOpenRing(x, y, ringCaches[0].open);
          if (dOuterW < 48) score -= 420;
        }
      }
      return score + rng.range(-24, 24);
    };
    const validAt = (x: number, y: number, strictRing: boolean, cutLevel: 0 | 1 | 2): Vec2[] | null => {
      if (strictRing && !ringOk(x, y)) return null;
      const fp = makeRectPoly(x, y, hw, hh, angle);
      const fb = bboxOfPts(fp);
      if (fb.minX < 6 || fb.minY < 6 || fb.maxX > width - 6 || fb.maxY > height - 6) return null;
      for (const p of fp) if (!pointInPolyCache(p[0], p[1], outerCache)) return null;
      for (let ppIdx = 0; ppIdx < placedPolys.length; ppIdx += 1) {
        const pp = placedPolys[ppIdx];
        // Leave a breathing plaza halo around the central palace so encircling ring roads never get choked!
        const minGap = ppIdx === 0 && placed[0]?.category === 'palace' && !isPalace ? 26 : 10;
        if (bboxGap4(fb, pp.box) >= minGap) continue;
        if (polyPolyCloserThan(fp, pp.poly, minGap)) return null;
      }
      for (const wl of wallLines) {
        if (bboxGap4(fb, wl.box) > wl.half + CLEAR + 0.5) continue;
        if (polyPolylineCloserThan(fp, wl.line, wl.half + CLEAR)) return null;
      }
      for (const w of waters) {
        if (bboxGap4(fb, w.box) > CLEAR + 0.5) continue;
        if (polyPolyCloserThan(fp, w.open, CLEAR)) return null;
      }
      for (const m of moats) {
        if (bboxGap4(fb, m.box) > CLEAR + 0.5) continue;
        if (polyPolylineCloserThan(fp, m.outerClosed, CLEAR)) return null;
        if (m.innerClosed && polyPolylineCloserThan(fp, m.innerClosed, CLEAR)) return null;
        for (const p of fp) {
          if (pointInOpenPolyXY(p[0], p[1], m.outer) && !(m.inner && pointInOpenPolyXY(p[0], p[1], m.inner))) return null;
        }
      }
      for (const rs of roadSegs) {
        if (rs.cuttable && (cutLevel >= 2 || (cutLevel >= 1 && isPalace))) continue;
        if (bboxGap4(fb, rs.box) > rs.half + CLEAR + 0.5) continue;
        if (polySegCloserThan(fp, rs.a[0], rs.a[1], rs.b[0], rs.b[1], rs.half + CLEAR)) return null;
      }
      return fp;
    };

    const scored = candPts.map((p, idx) => ({ idx, s: scoreAt(p[0], p[1]) }));
    scored.sort((a, b) => b.s - a.s);
    let bestPt: Vec2 | null = null;
    const passes: Array<[boolean, 0 | 1 | 2]> = [
      [true, 1],
      [false, 1],
      [true, 2],
      [false, 2],
    ];
    for (const [strict, cut] of passes) {
      for (let k = 0; k < scored.length && k < 6000; k += 1) {
        const p = candPts[scored[k].idx];
        if (validAt(p[0], p[1], strict, cut)) {
          bestPt = p;
          break;
        }
      }
      if (bestPt) break;
    }
    if (!bestPt) {
      bestPt = scored.length > 0 ? candPts[scored[0].idx] : [outerCache.cx, outerCache.cy];
    }

    const { footprint, courtyard } = buildLandmarkFootprint(bestPt[0], bestPt[1], size, spec.category, angle, mpu);
    const fpOpen = stripClosingDuplicate(footprint);
    placedPolys.push({ poly: fpOpen, box: bboxOfPts(fpOpen) });

    // Claim ONLY parcels genuinely dominated by the landmark (>= 38% footprint coverage or tiny < 240u² core)
    // so neighboring 300-600u² trapezoid blocks keep their fillable urban fabric right up to the +3.5u clearance halo!
    const fpBb = bboxOfPts(fpOpen);
    for (const blk of layout.blocks) {
      if (blk.kind === 'farm' || claimedBlockIds.has(blk.id)) continue;
      const blkOpen = stripClosingDuplicate(blk.polygon);
      if (blkOpen.length < 3) continue;
      const blkBb = bboxOfPts(blkOpen);
      if (bboxGap4(blkBb, fpBb) > 4) continue;
      const blkArea = Math.abs(signedArea(blkOpen));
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
      const c = polygonCentroid(blkOpen);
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
    // Streets terminate cleanly at the landmark forecourt (>= roadHalf + 3u clear)
    cutStreetsAroundPolygon(layout, fpOpen, CLEAR);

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
    })),
  );
  void rng;

  for (let i = 0; i < namedSpecs.length; i += 1) {
    const spec = namedSpecs[i];
    const isElevated = spec.style === 'monumental_bridge' || spec.style === 'viaduct';

    if (isElevated) {
      const fromPt0 = findLandmarkPos(spec.connectsFrom);
      const toPt0 = findLandmarkPos(spec.connectsTo);
      const originLm = findLandmark(spec.connectsFrom);
      const destLm = findLandmark(spec.connectsTo);
      const outerWall = layout.walls?.[0] ?? layout.wall;
      const outerCache = outerWall ? buildPolyCache(outerWall.outerRing) : null;
      const maxSpanU = Math.min(340, Math.max(150, 1450 / Math.max(0.5, mpu)));
      const deckW = r2(clamp((spec.widthMeters ?? 26) / mpu, 7.5, 15.0));
      const primaryRiver = layout.waterFeatures.find(
        (wf) => (wf.kind === 'river' || wf.kind === 'canal') && wf.centerline && wf.centerline.length >= 2,
      );
      let monPts: Vec2[] | null = null;

      // Helper: test whether a polyline stays clear of every landmark footprint (+ deckW/2 + 3.6u)
      const lineClearsLandmarks = (pts: readonly Vec2[]): boolean => {
        for (const lm of landmarks) {
          const open = stripClosingDuplicate(lm.footprint);
          if (polyPolylineDistance(open, pts) < deckW * 0.5 + 3.6) return false;
        }
        return true;
      };
      const lineWallPenalty = (pts: readonly Vec2[]): number => {
        let pen = 0;
        for (const wl of wallLines) {
          for (let j = 1; j < pts.length; j += 1) {
            const p0 = pts[j - 1];
            const p1 = pts[j];
            for (let k = 1; k < wl.line.length; k += 1) {
              const a = wl.line[k - 1];
              const b = wl.line[k];
              if (segSegDistXY(a[0], a[1], b[0], b[1], p0[0], p0[1], p1[0], p1[1]) < wl.half + deckW * 0.5 + 3.4) {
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

        for (let t = 0.15; t <= 0.85; t += 0.01) {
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
            const ob = bboxOfPts(stripClosingDuplicate(originLm.footprint));
            const lmR = Math.hypot((ob.maxX - ob.minX) * 0.5, (ob.maxY - ob.minY) * 0.5) + deckW * 0.5 + 5.0;
            const dToRiver = dist(fromPt0, s.point);
            if (dToRiver > lmR + hw * 0.65 && dToRiver + hw + 16 <= maxSpanU) {
              const ux = (s.point[0] - fromPt0[0]) / Math.max(1e-6, dToRiver);
              const uy = (s.point[1] - fromPt0[1]) / Math.max(1e-6, dToRiver);
              const edgeA: Vec2 = [fromPt0[0] + ux * lmR, fromPt0[1] + uy * lmR];
              if (!pointInAnyWater(edgeA[0], edgeA[1], waterCaches, 2.0)) A = edgeA;
            }
          }
          // Anchor B cleanly toward destination landmark/district forecourt edge if within reach
          if (toPt0 && dist(B, toPt0) < 125) {
            const lmR = destLm
              ? (() => {
                  const db = bboxOfPts(stripClosingDuplicate(destLm.footprint));
                  return Math.hypot((db.maxX - db.minX) * 0.5, (db.maxY - db.minY) * 0.5) + deckW * 0.5 + 5.0;
                })()
              : 14;
            const dToRiver = dist(toPt0, s.point);
            if (dToRiver > lmR + hw * 0.65 && dist(A, s.point) + dToRiver - lmR <= maxSpanU) {
              const ux = (s.point[0] - toPt0[0]) / Math.max(1e-6, dToRiver);
              const uy = (s.point[1] - toPt0[1]) / Math.max(1e-6, dToRiver);
              const edgeB: Vec2 = [toPt0[0] + ux * lmR, toPt0[1] + uy * lmR];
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

/** Inserts wall vertices at ±offset arc-length around every gate lying on the polyline. */
function densifyLineAroundPoints(line: readonly Vec2[], pts: readonly Vec2[], offset: number): Vec2[] {
  if (line.length < 2) return line.slice();
  const cum: number[] = [0];
  for (let i = 1; i < line.length; i += 1) cum.push(cum[i - 1] + dist(line[i - 1], line[i]));
  const total = cum[cum.length - 1];
  const inserts: number[] = [];
  for (const p of pts) {
    let bestD = Infinity;
    let bestS = 0;
    for (let i = 1; i < line.length; i += 1) {
      const a = line[i - 1];
      const b = line[i];
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const l2 = dx * dx + dy * dy;
      const t = l2 > 1e-12 ? clamp(((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2, 0, 1) : 0;
      const d = Math.hypot(a[0] + dx * t - p[0], a[1] + dy * t - p[1]);
      if (d < bestD) {
        bestD = d;
        bestS = cum[i - 1] + Math.sqrt(l2) * t;
      }
    }
    if (bestD > 1.2) continue;
    for (const s of [bestS - offset, bestS + offset]) if (s > 0.3 && s < total - 0.3) inserts.push(s);
  }
  if (inserts.length === 0) return line.slice();
  inserts.sort((x, y) => x - y);
  const out: Vec2[] = [line[0]];
  let ii = 0;
  for (let i = 1; i < line.length; i += 1) {
    while (ii < inserts.length && inserts[ii] < cum[i]) {
      const s = inserts[ii];
      ii += 1;
      if (s - cum[i - 1] < 0.3 || cum[i] - s < 0.3) continue;
      const t = (s - cum[i - 1]) / Math.max(1e-9, cum[i] - cum[i - 1]);
      const a = line[i - 1];
      const b = line[i];
      const np = roundPt([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
      if (dist(np, out[out.length - 1]) > 0.25) out.push(np);
    }
    out.push(line[i]);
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
  const allBridges: StreetBridgeSpec[] = layout.waterFeatures.flatMap((wf) => wf.bridges ?? []);
  const out: StreetSegment[] = [];
  for (const st of layout.streets) {
    if (st.elevated || st.points.length < 2) {
      out.push(st);
      continue;
    }
    const isQuay = st.id.includes('quay');
    const sb = bboxOfPts(st.points);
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
  const edgeW = 6.4;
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
      if (!pointInPolyCache(last[0], last[1], palCache)) continue;
      if (dist(last, palace.position) > 125) continue;
      // Check if already connected to another street
      const alreadyConn = layout.streets.some(
        (o) => o.id !== st.id && !o.elevated && o.points.length >= 2 && minDistToPolylineXY(last[0], last[1], o.points) <= Math.max(8, o.width),
      );
      if (alreadyConn) continue;
      // Snap cleanly to closest point on forecourt avenue or nearest palace-interior street
      const targets = addedForecourtEdges.length > 0 ? addedForecourtEdges : layout.streets.filter((o) => o.id !== st.id && !o.elevated);
      let bestSnap: Vec2 | null = null;
      let bestD = 88;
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
          if (d < bestD && segIsClear(last, q)) {
            bestD = d;
            bestSnap = roundPt(q);
          }
        }
      }
      if (bestSnap) {
        st.points.push(bestSnap);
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

function pruneOrphanRoadFragments(layout: StreetLayoutScene): void {
  const walls = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  const gates: Vec2[] = [];
  const wallLines: Array<{ line: Vec2[]; half: number; box: BBox4 }> = [];
  const wallRingsOpen: Vec2[][] = [];
  for (const w of walls) {
    for (const g of w.gates) gates.push(g.position);
    for (const t of w.watergateTowers ?? []) gates.push(t);
    const openR = stripClosingDuplicate(w.outerRing);
    if (openR.length >= 3) wallRingsOpen.push(openR);
    for (const line of w.segments ?? [closeRing(openR)]) {
      if (line.length >= 2) wallLines.push({ line, half: w.thickness * 0.5, box: bboxOfPts(line) });
    }
  }
  const waterCaches = layout.waterFeatures.map((wf) => buildPolyCache(wf.polygon)).filter((c) => c.open.length >= 3);
  const lmPolys = (layout.landmarks ?? [])
    .flatMap((lm) => [lm.footprint, ...(lm.wings ?? [])])
    .map((p) => stripClosingDuplicate(p))
    .filter((p) => p.length >= 3);
  const mpu = layout.metersPerUnit ?? 5;
  const balconyDisks: Array<{ center: Vec2; radius: number }> = [];
  for (const st of layout.streets) {
    const isElev = Boolean(st.elevated) || st.style === 'monumental_bridge' || st.style === 'viaduct';
    if (isElev && st.points.length >= 2) {
      balconyDisks.push(...computeMonumentalOverlookDisks(st.points, st.width, mpu));
    }
  }
  const nearBorder = (p: Vec2): boolean => p[0] < 24 || p[0] > 1576 || p[1] < 24 || p[1] > 976;
  const nearAnyGate = (p: Vec2): boolean => gates.some((g) => dist(g, p) <= 11.5);
  const nearWallAwayFromGate = (p: Vec2): boolean =>
    !nearAnyGate(p) && wallRingsOpen.some((ring) => minDistToOpenRing(p[0], p[1], ring) <= 19.0);
  const isProtectedStreet = (st: StreetSegment): boolean =>
    Boolean(st.elevated) ||
    st.id.startsWith('st-bridge-') ||
    st.id.startsWith('st-ext-') ||
    st.id.startsWith('st-rail-ext-') ||
    st.id.startsWith('st-imp-axis-') ||
    st.id.startsWith('st-tier-axis-') ||
    st.id.startsWith('st-dirt-') ||
    st.id === 'st-harbor-quay' ||
    st.id === 'st-quay-bank-a' ||
    st.id === 'st-quay-bank-b' ||
    st.id === 'st-canal-quay-n' ||
    st.id === 'st-canal-quay-s';

  const segClearForSnap = (a: Vec2, b: Vec2, roadHalf: number): boolean => {
    const steps = Math.max(3, Math.ceil(dist(a, b) / 2.2));
    for (let s = 1; s <= steps; s += 1) {
      const t = s / steps;
      const px = a[0] + (b[0] - a[0]) * t;
      const py = a[1] + (b[1] - a[1]) * t;
      if (pointInAnyWater(px, py, waterCaches, roadHalf + 2.5)) return false;
      for (const wl of wallLines) {
        const need = wl.half + roadHalf + 3.4;
        if (px < wl.box.minX - need || px > wl.box.maxX + need || py < wl.box.minY - need || py > wl.box.maxY + need) continue;
        if (minDistToPolylineXY(px, py, wl.line) < need) return false;
      }
      for (const lp of lmPolys) {
        if (pointToPolyDistance(px, py, lp) < roadHalf + 3.6) return false;
      }
      for (const dk of balconyDisks) {
        const need = dk.radius + roadHalf + 1.85;
        const dx = px - dk.center[0];
        const dy = py - dk.center[1];
        if (dx * dx + dy * dy < need * need) return false;
      }
    }
    return true;
  };

  // Helper: slice a polyline between cumulative arc-lengths [s0, s1]
  const sliceByArc = (pts: readonly Vec2[], cum: readonly number[], s0: number, s1: number): Vec2[] => {
    if (s1 <= s0 + 0.5) return [];
    const sampleAt = (s: number): Vec2 => {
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
    };
    const res: Vec2[] = [sampleAt(s0)];
    for (let i = 1; i < pts.length - 1; i += 1) {
      if (cum[i] > s0 + 0.4 && cum[i] < s1 - 0.4) {
        res.push(pts[i]);
      }
    }
    const endP = sampleAt(s1);
    if (dist(res[res.length - 1], endP) > 0.4) res.push(endP);
    return res;
  };

  // Iterative spatial-indexed topological fixpoint cleaner (O(N), up to 16 rounds):
  // eliminates ALL detached 0-connected islands, ALL < 36u stubs, AND ALL wall-side dead-end tips!
  for (let pass = 0; pass < 16; pass += 1) {
    let changed = false;
    const nSt = layout.streets.length;
    const boxes = new Array<BBox4>(nSt);
    let maxGX: number = DEFAULT_COORDINATE_WIDTH;
    let maxGY: number = DEFAULT_COORDINATE_HEIGHT;
    for (let i = 0; i < nSt; i += 1) {
      const b = bboxOfPts(layout.streets[i].points);
      boxes[i] = b;
      if (b.maxX > maxGX) maxGX = b.maxX;
      if (b.maxY > maxGY) maxGY = b.maxY;
    }
    const stGrid = new FlatSpatialGrid<number>(Math.ceil(maxGX + 64), Math.ceil(maxGY + 64), 40);
    for (let i = 0; i < nSt; i += 1) {
      const st = layout.streets[i];
      if (st.points.length < 2 || st.elevated) continue;
      const b = boxes[i];
      const pad = st.width * 0.5 + 4;
      stGrid.insert(b.minX - pad, b.minY - pad, b.maxX + pad, b.maxY + pad, i);
    }
    const stVisit = new Int32Array(Math.max(1, nSt));
    let stStamp = 0;
    const nextStreets: StreetSegment[] = [];

    for (let i = 0; i < nSt; i += 1) {
      const st = layout.streets[i];
      if (st.points.length < 2) continue;
      if (isProtectedStreet(st)) {
        nextStreets.push(st);
        continue;
      }

      const isSub = st.id.startsWith('st-sub-');
      const pts = st.points;
      const cum: number[] = [0];
      for (let k = 1; k < pts.length; k += 1) cum.push(cum[k - 1] + dist(pts[k - 1], pts[k]));
      const totalLen = cum[cum.length - 1];
      if (totalLen < 6) {
        changed = true;
        continue;
      }

      const p0 = pts[0];
      const p1 = pts[pts.length - 1];
      const bi = boxes[i];

      // Strictly require REAL street-to-street junction (or canvas border) — never treat an orphaned gate as connected!
      // Directional overhang check: a wide arterial (7.4u) only counts as connected at its tip if it either
      // enters o's actual roadbed (d <= o.width * 0.5 + 1.5) OR meets a curb-stopping side street squarely
      // with zero longitudinal overhang (|along| <= o.width * 0.5 + 0.8 && perp <= st.width * 0.5 + 1.8).
      const endConnected = (ep: Vec2, atStart: boolean): boolean => {
        if (nearBorder(ep)) return true;
        const adj = atStart ? pts[1] : pts[pts.length - 2];
        const tdx = ep[0] - adj[0];
        const tdy = ep[1] - adj[1];
        const tLen = Math.hypot(tdx, tdy);
        const ux = tLen > 1e-6 ? tdx / tLen : 1;
        const uy = tLen > 1e-6 ? tdy / tLen : 0;
        stStamp += 1;
        const cur = stStamp;
        const qPad = st.width * 0.5 + 8;
        return stGrid.query(ep[0] - qPad, ep[1] - qPad, ep[0] + qPad, ep[1] + qPad, (j) => {
          if (j === i || stVisit[j] === cur) return false;
          stVisit[j] = cur;
          const o = layout.streets[j];
          const isQuayTarget =
            o.id.startsWith('st-quay-') || o.id.startsWith('st-canal-quay-') || o.id === 'st-harbor-quay';
          const directTol = isQuayTarget ? Math.max(st.width, o.width) * 0.5 + 1.8 : o.width * 0.5 + 1.5;
          const perpTol = st.width * 0.5 + 1.8;
          const alongTol = o.width * 0.5 + 0.8;
          let bestD2 = Infinity;
          let bestQx = 0;
          let bestQy = 0;
          for (let k = 1; k < o.points.length; k += 1) {
            const a = o.points[k - 1];
            const b = o.points[k];
            const sdx = b[0] - a[0];
            const sdy = b[1] - a[1];
            const l2 = sdx * sdx + sdy * sdy;
            const u = l2 > 1e-9 ? clamp(((ep[0] - a[0]) * sdx + (ep[1] - a[1]) * sdy) / l2, 0, 1) : 0;
            const qx = a[0] + sdx * u;
            const qy = a[1] + sdy * u;
            const d2 = (ep[0] - qx) * (ep[0] - qx) + (ep[1] - qy) * (ep[1] - qy);
            if (d2 < bestD2) {
              bestD2 = d2;
              bestQx = qx;
              bestQy = qy;
            }
          }
          if (bestD2 <= directTol * directTol) return true;
          if (bestD2 > (perpTol + alongTol) * (perpTol + alongTol)) return false;
          const vx = bestQx - ep[0];
          const vy = bestQy - ep[1];
          const along = Math.abs(vx * ux + vy * uy);
          const perp = Math.abs(-vx * uy + vy * ux);
          return along <= alongTol && perp <= perpTol;
        });
      };

      const c0 = endConnected(p0, true);
      const c1 = endConnected(p1, false);
      if (c0 && c1) {
        // Also drop tiny trapped cross-slivers (< 20u) wedged strictly inside an acute (< 30°) converging arterial V-wedge!
        if (isSub && totalLen < 20) {
          const hitArts = new Set<number>();
          for (const ep of [p0, p1]) {
            stStamp += 1;
            const cur = stStamp;
            const qPad = st.width * 0.5 + 8;
            stGrid.query(ep[0] - qPad, ep[1] - qPad, ep[0] + qPad, ep[1] + qPad, (j) => {
              if (j === i || stVisit[j] === cur) return false;
              stVisit[j] = cur;
              const o = layout.streets[j];
              if (o.kind !== 'arterial') return false;
              const tol = Math.max(st.width, o.width) * 0.5 + 1.8;
              if (minDistToPolylineXY(ep[0], ep[1], o.points) <= tol) hitArts.add(j);
              return false;
            });
          }
          if (hitArts.size >= 2) {
            const artArr = [...hitArts];
            let acuteWedge = false;
            for (let a = 0; a < artArr.length && !acuteWedge; a += 1) {
              const sA = layout.streets[artArr[a]].points;
              const dAx = sA[sA.length - 1][0] - sA[0][0];
              const dAy = sA[sA.length - 1][1] - sA[0][1];
              const lA = Math.hypot(dAx, dAy);
              if (lA < 1e-4) continue;
              for (let b = a + 1; b < artArr.length; b += 1) {
                const sB = layout.streets[artArr[b]].points;
                const dBx = sB[sB.length - 1][0] - sB[0][0];
                const dBy = sB[sB.length - 1][1] - sB[0][1];
                const lB = Math.hypot(dBx, dBy);
                if (lB < 1e-4) continue;
                const cosAng = Math.abs((dAx * dBx + dAy * dBy) / (lA * lB));
                if (cosAng > 0.866) {
                  acuteWedge = true;
                  break;
                }
              }
            }
            if (acuteWedge) {
              changed = true;
              continue;
            }
          }
        }
        nextStreets.push(st);
        continue;
      }

      // Collect all real street junction arc-length positions along `st`
      const junctions: number[] = [];
      if (c0) junctions.push(0);
      if (c1) junctions.push(totalLen);
      stStamp += 1;
      const jCur = stStamp;
      const jPad = st.width * 0.5 + 8;
      stGrid.query(bi.minX - jPad, bi.minY - jPad, bi.maxX + jPad, bi.maxY + jPad, (j) => {
        if (j === i || stVisit[j] === jCur) return false;
        stVisit[j] = jCur;
        const o = layout.streets[j];
        const tol = Math.max(st.width, o.width) * 0.5 + 1.5;
        if (bboxGap4(bi, boxes[j]) > tol) return false;
        for (let aIdx = 1; aIdx < pts.length; aIdx += 1) {
          const a0 = pts[aIdx - 1];
          const a1 = pts[aIdx];
          const segL = Math.max(1e-6, cum[aIdx] - cum[aIdx - 1]);
          for (let bIdx = 1; bIdx < o.points.length; bIdx += 1) {
            const b0 = o.points[bIdx - 1];
            const b1 = o.points[bIdx];
            const crossPt = properCrossPoint(a0, a1, b0, b1);
            if (crossPt) {
              junctions.push(cum[aIdx - 1] + dist(a0, crossPt));
            } else {
              const cl = segSegClosestPair(a0, a1, b0, b1);
              if (cl.d <= tol) {
                junctions.push(cum[aIdx - 1] + clamp(dist(a0, cl.p), 0, segL));
              }
            }
          }
        }
        return false;
      });

      // Detached 0-junction island pill (ANY length!): drop unconditionally!
      if (junctions.length === 0) {
        changed = true;
        continue;
      }

      // Try short forward snap (<= 14u for sub-streets, <= 28u for arterials) on dangling end(s) BEFORE trimming
      const trySnapEnd = (atStart: boolean): boolean => {
        const ep = atStart ? pts[0] : pts[pts.length - 1];
        const prev = atStart ? pts[1] : pts[pts.length - 2];
        const dx = ep[0] - prev[0];
        const dy = ep[1] - prev[1];
        const dLen = Math.hypot(dx, dy);
        if (dLen < 1e-4) return false;
        const ux = dx / dLen;
        const uy = dy / dLen;
        const maxSnap = isSub ? 14.0 : 28.0;
        const rayEnd: Vec2 = [ep[0] + ux * maxSnap, ep[1] + uy * maxSnap];
        let bestD = maxSnap;
        let bestPt: Vec2 | null = null;
        stStamp += 1;
        const sCur = stStamp;
        const rBox = bboxOfPts([ep, rayEnd]);
        stGrid.query(rBox.minX - 6, rBox.minY - 6, rBox.maxX + 6, rBox.maxY + 6, (j) => {
          if (j === i || stVisit[j] === sCur) return false;
          stVisit[j] = sCur;
          const o = layout.streets[j];
          for (let k = 1; k < o.points.length; k += 1) {
            const hit = segIntersectParams(
              ep[0],
              ep[1],
              rayEnd[0],
              rayEnd[1],
              o.points[k - 1][0],
              o.points[k - 1][1],
              o.points[k][0],
              o.points[k][1],
            );
            if (hit && hit[0] > 0.01 && hit[0] <= 1.0) {
              const hitD = hit[0] * maxSnap;
              if (hitD < bestD) {
                const cand: Vec2 = roundPt([ep[0] + ux * hitD, ep[1] + uy * hitD]);
                if (segClearForSnap(ep, cand, st.width * 0.5)) {
                  bestD = hitD;
                  bestPt = cand;
                }
              }
            }
          }
          return false;
        });
        if (bestPt) {
          if (atStart) st.points.unshift(bestPt);
          else st.points.push(bestPt);
          return true;
        }
        return false;
      };

      let snapped = false;
      if (!c0 && trySnapEnd(true)) snapped = true;
      if (!c1 && trySnapEnd(false)) snapped = true;
      if (snapped) {
        changed = true;
        nextStreets.push(st);
        continue;
      }

      // Trim dangling tip(s) cleanly back to [minJunction, maxJunction] -> ZERO protruding comb-tooth / wall-side stubs!
      junctions.sort((a, b) => a - b);
      const sMin = c0 ? 0 : junctions[0];
      const sMax = c1 ? totalLen : junctions[junctions.length - 1];
      if (sMax - sMin < (isSub ? 9.0 : 12.0)) {
        changed = true;
        continue;
      }
      if (sMin > 0.5 || sMax < totalLen - 0.5) {
        const trimmed = sliceByArc(pts, cum, sMin, sMax);
        if (trimmed.length >= 2 && polylineLength(trimmed) >= 8.5) {
          nextStreets.push({ ...st, points: trimmed });
        }
        changed = true;
        continue;
      }
      // If still dangling with < 36u, detached (!c0 && !c1), or ending within 19u of a wall away from gates, drop cleanly!
      if (
        (!c0 && !c1) ||
        totalLen < 36 ||
        (!c0 && nearWallAwayFromGate(p0)) ||
        (!c1 && nearWallAwayFromGate(p1))
      ) {
        changed = true;
        continue;
      }
      nextStreets.push(st);
    }

    layout.streets = nextStreets;
    if (!changed) break;
  }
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
function enforceWallRoadContract(layout: StreetLayoutScene): void {
  ensureZeroBareWaterCrossings(layout);
  const walls = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  if (walls.length === 0) {
    pruneOrphanRoadFragments(layout);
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

  // Track which specific gates each street traverses (per-street exemption stops parallel roads slipping under walls!)
  const traversingByStreet = new Map<string, Vec2[]>();
  const recordTraversal = (stId: string, pos: Vec2): void => {
    const arr = traversingByStreet.get(stId);
    if (arr) arr.push(pos);
    else traversingByStreet.set(stId, [pos]);
  };

  let added = 0;
  walls.forEach((w, ri) => {
    const ringCenter = polygonCentroid(stripClosingDuplicate(w.outerRing));
    const wTowers = w.watergateTowers ?? [];
    const segs: Array<{ a: Vec2; b: Vec2; box: BBox4 }> = [];
    const sGrid = new FlatSpatialGrid<number>(maxX + 64, maxY + 64, 48);
    for (const line of w.segments ?? []) {
      for (let k = 1; k < line.length; k += 1) {
        const a = line[k - 1];
        const b = line[k];
        const box = bboxOfPts([a, b]);
        segs.push({ a, b, box });
        sGrid.insert(box.minX, box.minY, box.maxX, box.maxY, segs.length - 1);
      }
    }
    const visit = new Int32Array(Math.max(1, segs.length));
    let stp = 0;

    for (const st of layout.streets) {
      if (st.points.length < 2) continue;
      // Also record streets whose endpoints already land inside an existing gate (e.g., outer wall gates)
      for (const g of w.gates) {
        if (minDistToPolylineXY(g.position[0], g.position[1], st.points) <= 6.5) {
          recordTraversal(st.id, g.position);
        }
      }
      for (let j = 1; j < st.points.length; j += 1) {
        const p0 = st.points[j - 1];
        const p1 = st.points[j];
        const rb = bboxOfPts([p0, p1]);
        stp += 1;
        let redirected = false;
        sGrid.query(rb.minX, rb.minY, rb.maxX, rb.maxY, (idx) => {
          if (redirected || visit[idx] === stp) return false;
          visit[idx] = stp;
          const ws = segs[idx];
          if (rb.maxX < ws.box.minX || rb.minX > ws.box.maxX || rb.maxY < ws.box.minY || rb.minY > ws.box.maxY) {
            return false;
          }
          const x = properCrossPoint(ws.a, ws.b, p0, p1);
          if (!x) return false;

          // Already passing through an existing gate on this ring?
          const hitExisting = w.gates.find((g) => dist(g.position, x) <= 6.5);
          if (hitExisting) {
            recordTraversal(st.id, hitExisting.position);
            return false;
          }
          // Passing right next to a watergate tower (< 6.5u)?
          const hitTower = wTowers.find((t) => dist(t, x) <= 6.5);
          if (hitTower) {
            recordTraversal(st.id, hitTower);
            return false;
          }
          // Too close (< 28.5u) to an existing gate on this ring?
          // On non-imperial cities, snap crossing cleanly through that gate; on imperial_grid, never introduce a diagonal!
          const nearExisting = w.gates.find((g) => dist(g.position, x) < MIN_GATE_GAP);
          if (nearExisting) {
            if (!isOrth) {
              st.points.splice(j, 0, roundPt(nearExisting.position));
              recordTraversal(st.id, nearExisting.position);
              redirected = true;
              return true;
            }
            return false;
          }
          // Too close (< 28.5u) to a watergate tower? Do NOT splinter wall; let parallel trim cut the offending stub!
          if (wTowers.some((t) => dist(t, x) < MIN_GATE_GAP)) {
            return false;
          }
          // Open a genuine outward-normal gate at this crossing!
          const gp = roundPt(x);
          w.gates.push({
            id: `gate-x-${ri}-${added}`,
            name: ri === 0 ? '外郭便门' : w.ringRole === 'palace' ? '宫城侧门' : '内城便门',
            position: gp,
            angle: computeOutwardNormalAngle(gp, ws.a, ws.b, ringCenter, isOrth),
            kind: st.kind === 'rail' ? 'rail_gate' : 'gate',
          });
          recordTraversal(st.id, gp);
          added += 1;
          return false;
        });
      }
    }
  });

  // Prune any orphan ghost gates (zero road/rail within 7.5u) while preserving anchorId gates & spacing >= 28u
  for (const w of walls) {
    const kept: StreetWallGate[] = [];
    for (const g of w.gates) {
      const hasRoad = layout.streets.some(
        (st) => st.points.length >= 2 && minDistToPolylineXY(g.position[0], g.position[1], st.points) <= 7.5,
      );
      if (!hasRoad && !g.anchorId) continue;
      if (kept.some((prev) => dist(prev.position, g.position) < MIN_GATE_GAP) && !g.anchorId) continue;
      if ((w.watergateTowers ?? []).some((t) => dist(t, g.position) < MIN_GATE_GAP) && !g.anchorId) continue;
      kept.push(g);
    }
    w.gates = kept;
  }

  const allGatePts: Vec2[] = [];
  for (const w of walls) {
    for (const g of w.gates) allGatePts.push(g.position);
    for (const t of w.watergateTowers ?? []) allGatePts.push(t);
  }
  for (const w of walls) {
    w.segments = (w.segments ?? []).map((line) =>
      densifyLineAroundPoints(densifyLineAroundPoints(line, allGatePts, 6.0), allGatePts, 7.5),
    );
  }

  // Residual near-parallel runs & un-gated watergate-adjacent crossings: trim strictly with PER-STREET gate exemption!
  const wallSegs: Array<{ a: Vec2; b: Vec2; half: number; box: BBox4 }> = [];
  const wallGrid = new FlatSpatialGrid<number>(maxX + 64, maxY + 64, 48);
  for (const w of walls) {
    const wh = w.thickness * 0.5;
    for (const line of w.segments ?? []) {
      for (let k = 1; k < line.length; k += 1) {
        const a = line[k - 1];
        const b = line[k];
        const box = bboxOfPts([a, b]);
        wallSegs.push({ a, b, half: wh, box });
        const pad = wh + 14;
        wallGrid.insert(box.minX - pad, box.minY - pad, box.maxX + pad, box.maxY + pad, wallSegs.length - 1);
      }
    }
  }
  const wVisit = new Int32Array(Math.max(1, wallSegs.length));
  let wStamp = 0;
  const nearGateXY = (pts: readonly Vec2[], x: number, y: number, rSq: number): boolean => {
    for (let gi = 0; gi < pts.length; gi += 1) {
      const dx = pts[gi][0] - x;
      const dy = pts[gi][1] - y;
      if (dx * dx + dy * dy <= rSq) return true;
    }
    return false;
  };
  const out: StreetSegment[] = [];
  for (const st of layout.streets) {
    if (st.elevated) {
      out.push(st);
      continue;
    }
    const half = st.width * 0.5;
    const ownGates = traversingByStreet.get(st.id) ?? [];

    let bad = false;
    for (let j = 1; j < st.points.length && !bad; j += 1) {
      const c = st.points[j - 1];
      const d = st.points[j];
      const rb = bboxOfPts([c, d]);
      wStamp += 1;
      const curStp = wStamp;
      bad = wallGrid.query(rb.minX - half - 4, rb.minY - half - 4, rb.maxX + half + 4, rb.maxY + half + 4, (idx) => {
        if (wVisit[idx] === curStp) return false;
        wVisit[idx] = curStp;
        const ws = wallSegs[idx];
        const need = ws.half + half + 3.0;
        if (bboxGap4(rb, ws.box) > need) return false;
        const x = properCrossPoint(ws.a, ws.b, c, d);
        if (x) return !nearGateXY(allGatePts, x[0], x[1], 7.8 * 7.8);
        const cl = segSegClosestPair(ws.a, ws.b, c, d);
        return cl.d < need + 0.02 && !nearGateXY(ownGates, cl.p[0], cl.p[1], 7.9 * 7.9) && !nearGateXY(ownGates, cl.q[0], cl.q[1], 7.9 * 7.9);
      });
    }
    if (!bad) {
      out.push(st);
      continue;
    }
    const runs = splitPolylineByPredicate(
      st.points,
      (x, y) => {
        if (nearGateXY(ownGates, x, y, 7.4 * 7.4)) return true;
        wStamp += 1;
        const curStp = wStamp;
        return !wallGrid.query(x - half - 4, y - half - 4, x + half + 4, y + half + 4, (idx) => {
          if (wVisit[idx] === curStp) return false;
          wVisit[idx] = curStp;
          const ws = wallSegs[idx];
          const need = ws.half + half + 3.6;
          if (x < ws.box.minX - need || x > ws.box.maxX + need || y < ws.box.minY - need || y > ws.box.maxY + need) return false;
          const dx = ws.b[0] - ws.a[0];
          const dy = ws.b[1] - ws.a[1];
          const l2 = dx * dx + dy * dy;
          const u = l2 > 1e-12 ? clamp(((x - ws.a[0]) * dx + (y - ws.a[1]) * dy) / l2, 0, 1) : 0;
          const wx = ws.a[0] + dx * u;
          const wy = ws.a[1] + dy * u;
          const dSq = (x - wx) * (x - wx) + (y - wy) * (y - wy);
          if (dSq >= need * need) return false;
          // If the closest point ON the wall sits inside this street's OWN gate opening (<= 7.6u < GATE_RADIUS 8.0),
          // DO NOT carve a blank hole or stray dot into the traversing avenue!
          if (nearGateXY(ownGates, wx, wy, 7.6 * 7.6)) return false;
          return true;
        });
      },
      1.0,
    );
    let k = 0;
    for (const run of runs) {
      if (polylineLength(run) < 6) continue;
      out.push({ ...st, id: k === 0 ? st.id : `${st.id}-w${k}`, points: run });
      k += 1;
    }
  }
  layout.streets = out;

  // Re-ensure landmark +3.5u road clearance if any crossing deflection shifted a road segment near a landmark
  for (const lm of layout.landmarks ?? []) {
    const fpOpen = stripClosingDuplicate(lm.footprint);
    if (fpOpen.length >= 3) cutStreetsAroundPolygon(layout, fpOpen, 3.5);
  }
  // Ensure monumental bridge semicircular overlook balconies clear all adjacent ground street curbs (>= 1.0u)
  clearStreetsAroundMonumentalBalconies(layout);

  // Deduplicate split named arterial chunks first so orphaned shorter chunks can be cleaned cleanly
  finalizeWallRoadAndLabels(layout);
  pruneOrphanRoadFragments(layout);
  for (const w of walls) {
    w.gates = w.gates.filter(
      (g) =>
        Boolean(g.anchorId) ||
        layout.streets.some(
          (st) => st.points.length >= 2 && minDistToPolylineXY(g.position[0], g.position[1], st.points) <= 7.5,
        ),
    );
    if (w.bastions && w.bastions.length > 0) {
      w.bastions = w.bastions.filter(
        (b) =>
          !w.gates.some((g) => dist(b, g.position) < 20) &&
          !(w.watergateTowers ?? []).some((t) => dist(b, t) < 18),
      );
    }
  }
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

const COTTAGE_SPEC: BuildingTypeSpec = { kind: 'residential', wMin: 11.0, wMax: 18.5, dMin: 9.0, dMax: 14.5 };

const ZONE_PROFILES: Record<CityUrbanZoneArchetype, ZoneBuildingProfile> = {
  slum_tenement: {
    spec: { kind: 'residential', wMin: 10.6, wMax: 12.8, dMin: 9.8, dMax: 12.2 },
    altSpec: { kind: 'residential', wMin: 9.4, wMax: 12.0, dMin: 8.6, dMax: 11.2 },
    blockInset: 0.16,
    minGap: 0.08,
    gapLo: 0.08,
    gapHi: 0.13,
    frontOffLo: 0.0,
    frontOffHi: 0.05,
    maxInnerRings: 1,
    targetCoverage: 0.90,
    allowCornerL: 0.0,
    skewJitter: 0.065,
    tier3Prob: 0.0,
    tier2Prob: 0.14,
  },
  noble_wealthy: {
    spec: { kind: 'core', wMin: 36.0, wMax: 52.0, dMin: 26.0, dMax: 38.0 },
    altSpec: { kind: 'residential', wMin: 28.0, wMax: 42.0, dMin: 20.0, dMax: 30.0 },
    blockInset: 0.90,
    minGap: 0.95,
    gapLo: 1.0,
    gapHi: 2.0,
    frontOffLo: 0.35,
    frontOffHi: 0.85,
    maxInnerRings: 0,
    targetCoverage: 0.38,
    allowCornerL: 0.0,
    skewJitter: 0.0,
    tier3Prob: 0.50,
    tier2Prob: 0.95,
  },
  commercial_bustling: {
    spec: { kind: 'commercial', wMin: 18.0, wMax: 26.5, dMin: 14.5, dMax: 21.5 },
    altSpec: { kind: 'commercial', wMin: 13.5, wMax: 20.5, dMin: 10.5, dMax: 15.5 },
    blockInset: 0.18,
    minGap: 0.08,
    gapLo: 0.08,
    gapHi: 0.16,
    frontOffLo: 0.0,
    frontOffHi: 0.08,
    maxInnerRings: 1,
    targetCoverage: 0.84,
    allowCornerL: 0.85,
    skewJitter: 0.0,
    tier3Prob: 0.26,
    tier2Prob: 0.84,
  },
  royal_civic: {
    spec: { kind: 'core', wMin: 22.0, wMax: 36.0, dMin: 16.5, dMax: 24.5 },
    altSpec: { kind: 'core', wMin: 14.5, wMax: 23.0, dMin: 11.0, dMax: 16.5 },
    blockInset: 0.20,
    minGap: 0.09,
    gapLo: 0.08,
    gapHi: 0.18,
    frontOffLo: 0.02,
    frontOffHi: 0.10,
    maxInnerRings: 1,
    targetCoverage: 0.84,
    allowCornerL: 0.80,
    skewJitter: 0.0,
    tier3Prob: 0.58,
    tier2Prob: 0.95,
  },
  workshop_harbor: {
    spec: { kind: 'workshop', wMin: 26.0, wMax: 45.0, dMin: 15.0, dMax: 20.5 },
    altSpec: { kind: 'dock', wMin: 22.0, wMax: 36.0, dMin: 13.5, dMax: 18.5 },
    blockInset: 0.28,
    minGap: 0.15,
    gapLo: 0.15,
    gapHi: 0.40,
    frontOffLo: 0.04,
    frontOffHi: 0.16,
    maxInnerRings: 1,
    targetCoverage: 0.56,
    allowCornerL: 0.28,
    skewJitter: 0.0,
    tier3Prob: 0.06,
    tier2Prob: 0.45,
  },
  residential_middle: {
    spec: { kind: 'residential', wMin: 16.0, wMax: 21.8, dMin: 13.8, dMax: 19.2 },
    altSpec: { kind: 'residential', wMin: 14.0, wMax: 19.6, dMin: 12.2, dMax: 17.2 },
    blockInset: 0.20,
    minGap: 0.08,
    gapLo: 0.08,
    gapHi: 0.18,
    frontOffLo: 0.0,
    frontOffHi: 0.10,
    maxInnerRings: 1,
    targetCoverage: 0.82,
    allowCornerL: 0.68,
    skewJitter: 0.0,
    tier3Prob: 0.12,
    tier2Prob: 0.56,
  },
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
  const xf = (lx: number, ly: number): Vec2 => [cx + lx * c - ly * s, cy + lx * s + ly * c];
  return [
    xf(-hw, -hd),
    xf(hw, -hd),
    xf(hw, hd),
    xf(hw - ww, hd),
    xf(hw - ww, -hd + wd),
    xf(-hw + ww, -hd + wd),
    xf(-hw + ww, hd),
    xf(-hw, hd),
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
  const xf = (lx: number, ly: number): Vec2 => [cx + lx * c - ly * s, cy + lx * s + ly * c];
  return [
    xf(-hw, -hd),
    xf(hw, -hd),
    xf(hw, -hd + wd),
    xf(-hw + ww, -hd + wd),
    xf(-hw + ww, hd),
    xf(-hw, hd),
  ];
}

interface BuildingCtx {
  waterCaches: PolyCache[];
  walls: Array<{ a: Vec2; b: Vec2; buf: number; box: BBox4 }>;
  wallGrid: FlatSpatialGrid<number>;
  landmarks: Array<{ open: Vec2[]; box: BBox4 }>;
  roads: Array<{ a: Vec2; b: Vec2; half: number; box: BBox4 }>;
  roadGrid: FlatSpatialGrid<number>;
  moats: Array<{ outer: Vec2[]; outerClosed: Vec2[]; inner: Vec2[] | null; innerClosed: Vec2[] | null; box: BBox4 }>;
  visitW: Int32Array;
  visitR: Int32Array;
  stamp: { v: number };
}

function buildBuildingCtx(layout: StreetLayoutScene, mpu: number): BuildingCtx {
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
  const wallGrid = new FlatSpatialGrid<number>(gw, gh, 32);
  for (const w of wallsList) {
    const lines = w.segments && w.segments.length > 0 ? w.segments : [closeRing(stripClosingDuplicate(w.outerRing))];
    const buf = w.thickness * 0.5 + patrol;
    for (const line of lines) {
      for (let k = 1; k < line.length; k += 1) {
        const a = line[k - 1];
        const b = line[k];
        const box = bboxOfPts([a, b]);
        walls.push({ a, b, buf, box });
        wallGrid.insert(box.minX - buf, box.minY - buf, box.maxX + buf, box.maxY + buf, walls.length - 1);
      }
    }
  }
  const roads: BuildingCtx['roads'] = [];
  const roadGrid = new FlatSpatialGrid<number>(gw, gh, 32);
  for (const st of layout.streets) {
    if (st.points.length < 2) continue;
    // Include rendered street casing + subtle wobble clearance (+1.85u arterial / +1.05u street) & elevated arches (+3u)!
    const isElevatedMon = Boolean(st.elevated) || st.style === 'monumental_bridge' || st.style === 'viaduct';
    const half = isElevatedMon
      ? Math.max(6.5, st.width) * 0.5 + 3.0
      : st.width * 0.5 + (st.kind === 'arterial' ? 1.85 : 1.05);
    for (let k = 1; k < st.points.length; k += 1) {
      const a = st.points[k - 1];
      const b = st.points[k];
      const box = bboxOfPts([a, b]);
      roads.push({ a, b, half, box });
      roadGrid.insert(box.minX - half - 1, box.minY - half - 1, box.maxX + half + 1, box.maxY + half + 1, roads.length - 1);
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
  const moats: BuildingCtx['moats'] = [];
  for (const w of wallsList) {
    if (!w.hasMoat || !w.moatOuterRing) continue;
    const outer = stripClosingDuplicate(w.moatOuterRing);
    const inner = w.moatInnerRing ? stripClosingDuplicate(w.moatInnerRing) : null;
    moats.push({
      outer,
      outerClosed: [...outer, outer[0]],
      inner,
      innerClosed: inner ? [...inner, inner[0]] : null,
      box: bboxOfPts(outer),
    });
  }
  return {
    waterCaches: layout.waterFeatures.map((wf) => buildPolyCache(wf.polygon)),
    walls,
    wallGrid,
    landmarks,
    roads,
    roadGrid,
    moats,
    visitW: new Int32Array(Math.max(1, walls.length)),
    visitR: new Int32Array(Math.max(1, roads.length)),
    stamp: { v: 0 },
  };
}

interface BlockClearScope {
  skipWater: boolean;
  skipWalls: boolean;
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
  if (!scope.skipWalls) {
    ctx.stamp.v += 1;
    const st = ctx.stamp.v;
    const hit = ctx.wallGrid.query(bb.minX, bb.minY, bb.maxX, bb.maxY, (idx) => {
      if (ctx.visitW[idx] === st) return false;
      ctx.visitW[idx] = st;
      const w = ctx.walls[idx];
      const need = rad + w.buf;
      if (pointToSegDistSq(cx, cy, w.a[0], w.a[1], w.b[0], w.b[1]) >= need * need) return false;
      return polySegCloserThan(poly, w.a[0], w.a[1], w.b[0], w.b[1], w.buf);
    });
    if (hit) return false;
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
  for (let i = 0; i < scope.roads.length; i += 1) {
    const r = scope.roads[i];
    const need = rad + r.half + 0.08;
    if (pointToSegDistSq(cx, cy, r.a[0], r.a[1], r.b[0], r.b[1]) >= need * need) continue;
    if (polySegCloserThan(poly, r.a[0], r.a[1], r.b[0], r.b[1], r.half + 0.08)) return false;
  }
  return true;
}

function normalizeAngle(a: number): number {
  return Math.atan2(Math.sin(a), Math.cos(a));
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
function packSiheyuanBlock(
  blk: StreetBlockZone,
  zone: CityUrbanZoneArchetype,
  role: CityLandmarkRingHint,
  dn: number,
  mpu: number,
  rng: Prng,
  ctx: BuildingCtx,
  scope: BlockClearScope,
  Fc: PolyCache,
  F: readonly Vec2[],
  cap: number,
  idPrefix: string,
): StreetBuildingFootprint[] {
  if (zone === 'slum_tenement') return [];

  const bb = bboxOfPts(F);
  const bW = bb.maxX - bb.minX;
  const bH = bb.maxY - bb.minY;
  const palette = ROOF_PALETTES_BY_ZONE[zone];
  const out: StreetBuildingFootprint[] = [];
  const placed: Array<{ poly: Vec2[]; bb: BBox4 }> = [];
  const SEAM = 0.14;

  const isNoble = zone === 'noble_wealthy';
  const isWorkshop = zone === 'workshop_harbor';
  const isRoyal = zone === 'royal_civic';

  // Noble estate wards use 1 spacious landscaped compound; commercial & residential pack 2×2 or 3×3 siheyuan
  const minCellW = isNoble ? bW * 0.9 : isWorkshop ? Math.max(13, 56 / mpu) : Math.max(9.5, 42 / mpu);
  const minCellH = isNoble ? bH * 0.9 : isWorkshop ? Math.max(12, 50 / mpu) : Math.max(9.5, 42 / mpu);
  const maxCols = isNoble ? 1 : isRoyal ? 2 : isWorkshop ? 2 : 3;
  const maxRows = isNoble ? 1 : isRoyal ? 2 : isWorkshop ? 2 : 3;
  const nCols = Math.max(1, Math.min(maxCols, Math.floor(bW / Math.max(1, minCellW))));
  const nRows = Math.max(1, Math.min(maxRows, Math.floor(bH / Math.max(1, minCellH))));
  const lane = isNoble ? 0 : zone === 'commercial_bustling' ? 0.9 : dn < 0.45 ? 1.1 : 1.9;
  const pad = isNoble ? Math.min(2.2, Math.min(bW, bH) * 0.10) : 0;
  const effW = bW - pad * 2;
  const effH = bH - pad * 2;
  const cellW = (effW - lane * (nCols - 1)) / nCols;
  const cellH = (effH - lane * (nRows - 1)) / nRows;
  if (cellW < 8.5 || cellH < 8.5) return [];

  const maxBayU =
    (zone === 'residential_middle'
      ? 20
      : zone === 'commercial_bustling'
        ? 27
        : zone === 'royal_civic'
          ? 34
          : zone === 'workshop_harbor'
            ? 40
            : 46) / mpu;

  const commit = (poly: Vec2[], kind: StreetBlockKind, ridge: number, heightTier: 1 | 2 | 3, checkSimple: boolean): boolean => {
    if (checkSimple && !isSimplePoly(poly)) return false;
    if (poly.length === 4) {
      const ew = dist(poly[0], poly[1]);
      const eh = dist(poly[1], poly[2]);
      const minE = Math.min(ew, eh);
      const maxE = Math.max(ew, eh);
      if (minE * mpu < 5.0 || maxE / Math.max(1e-4, minE) > 3.75) return false;
    }
    for (const p of poly) if (!pointInPolyCache(p[0], p[1], Fc)) return false;
    const pbb = bboxOfPts(poly);
    for (const q of placed) {
      if (bboxGap4(pbb, q.bb) >= 0.08) continue;
      if (polyPolyCloserThan(poly, q.poly, 0.08)) return false;
    }
    if (!buildingIsClear(poly, ctx, scope)) return false;
    placed.push({ poly, bb: pbb });
    out.push({
      id: `${idPrefix}-${blk.id}-${out.length}`,
      polygon: closeRing(poly.map(roundPt)),
      kind,
      roofColor: palette[rng.nextInt(0, palette.length - 1)],
      heightTier,
      ringRole: role,
      ridgeAngle: r2(normalizeAngle(ridge)),
      zoneArchetype: zone,
    });
    return true;
  };

  // Helper: split long siheyuan hall/wing into stately multi-bay pavilions (正房/厢房/倒座房) sized to zone!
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
    const segs = Math.max(1, Math.min(2, Math.round(span / Math.max(2.4, maxBayU))));
    const bayW = (span - SEAM * (segs - 1)) / segs;
    for (let k = 0; k < segs && out.length < limit; k += 1) {
      const bx0 = ax0 + k * (bayW + SEAM);
      const bx1 = bx0 + bayW;
      commit([[bx0, ay0], [bx1, ay0], [bx1, ay1], [bx0, ay1]], kind, 0, tier, false);
    }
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
    const segs = Math.max(1, Math.min(2, Math.round(span / Math.max(2.4, maxBayU))));
    const bayH = (span - SEAM * (segs - 1)) / segs;
    for (let k = 0; k < segs && out.length < limit; k += 1) {
      const by0 = ay0 + k * (bayH + SEAM);
      const by1 = by0 + bayH;
      commit([[ax0, by0], [ax1, by0], [ax1, by1], [ax0, by1]], kind, Math.PI * 0.5, tier, false);
    }
  };

  // Dedicated imperial workshop ward: per-cell authentic craft compounds (L-shaped foundries, N-S bellows halls,
  // compact square kiln pavilions, and varied E-W warehouses around open stone forging yards — ZERO shutter slats!)
  if (isWorkshop) {
    const kind = blk.kind;
    const minSide = Math.max(1.25, 5.8 / mpu);
    const gap = Math.max(0.45, 2.5 / mpu);
    const wsCols = Math.max(1, Math.min(2, Math.floor(bW / Math.max(1, 52 / mpu))));
    const wsRows = Math.max(1, Math.min(2, Math.floor(bH / Math.max(1, 48 / mpu))));
    const wsLane = 0.9;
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
      return commit([[rx0, ry0], [rx1, ry0], [rx1, ry1], [rx0, ry1]], kind, ridge, tier, false);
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
      const n = Math.max(1, Math.min(bays, Math.floor((span + gap) / (colW * 1.05 + gap))));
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
      const n = Math.max(1, Math.min(bays, Math.floor((span + gap) / (rowH * 1.1 + gap))));
      const segW = (span - gap * (n - 1)) / n;
      for (let k = 0; k < n && out.length < limit; k += 1) {
        const sx0 = rx0 + k * (segW + gap);
        const sx1 = Math.min(rx1, sx0 + segW);
        commitWorkshopRect(sx0, sx1, ry0, ry1, k === 0 ? tier : 1, limit);
      }
    };

    let wsIdx = 0;
    for (let wr = 0; wr < wsRows && out.length < cap; wr += 1) {
      for (let wc = 0; wc < wsCols && out.length < cap; wc += 1) {
        wsIdx += 1;
        const rem = totalWsCells - wsIdx;
        const cellLimit = Math.max(out.length + 3, cap - rem * 3);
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
        const yard = Math.max(1.1, Math.min(cW, cH) * rng.range(0.14, 0.21));

        if (archetype === 0 || archetype === 2) {
          const corner = rng.nextInt(0, 3) as 0 | 1 | 2 | 3;
          const armW = clamp(cW * rng.range(0.56, 0.72), minSide * 2.1, cW - minSide - gap);
          const armH = clamp(cH * rng.range(0.54, 0.70), minSide * 2.1, cH - minSide - gap);
          const dX = clamp(rng.range(16.0, 24.5) / mpu, minSide, Math.min(armW * 0.50, cW * 0.36));
          const dY = clamp(rng.range(15.0, 23.0) / mpu, minSide, Math.min(armH * 0.50, cH * 0.36));
          commit(makeCellL(corner, armW, armH, dX, dY), kind, armW >= armH ? 0 : Math.PI * 0.5, 2, true);

          const oppCorner = ((corner + 2) % 4) as 0 | 1 | 2 | 3;
          const isLeftL = corner === 0 || corner === 3;
          const isTopL = corner === 0 || corner === 1;

          if (archetype === 2 && out.length < cellLimit) {
            const armW2 = clamp(cW * rng.range(0.46, 0.60), minSide * 1.9, cW - dX - yard * 0.7);
            const armH2 = clamp(cH * rng.range(0.46, 0.60), minSide * 1.9, cH - dY - yard * 0.7);
            const dX2 = clamp(rng.range(14.5, 21.5) / mpu, minSide, Math.min(armW2 * 0.50, cW * 0.33));
            const dY2 = clamp(rng.range(14.0, 20.5) / mpu, minSide, Math.min(armH2 * 0.50, cH * 0.33));
            commit(makeCellL(oppCorner, armW2, armH2, dX2, dY2), kind, armH2 > armW2 ? Math.PI * 0.5 : 0, 1, true);
          } else {
            const vW = clamp(rng.range(15.0, 22.5) / mpu, minSide, Math.min(cW * 0.34, cW - dX - yard * 0.6));
            const vx0 = isLeftL ? x1 - vW : x0;
            const vx1 = isLeftL ? x1 : x0 + vW;
            const vyStart = isTopL ? y0 + dY + gap : y0;
            const vyEnd = isTopL ? y1 : y1 - dY - gap;
            commitVerticalCol(vx0, vx1, vyStart, vyEnd, 2, 2, cellLimit);
          }

          const hD = clamp(rng.range(13.5, 20.5) / mpu, minSide, Math.min(cH * 0.32, cH - dY - yard * 0.6));
          const hy0 = isTopL ? y1 - hD : y0;
          const hy1 = isTopL ? y1 : y0 + hD;
          const hx0 = isLeftL ? x0 : x0 + Math.min(cW * 0.38, dX + gap);
          const hx1 = isLeftL ? x1 - Math.min(cW * 0.38, dX + gap) : x1;
          commitHorizontalRow(hx0, hx1, hy0, hy1, 2, 1, cellLimit);
        } else if (archetype === 1) {
          const colW = clamp(rng.range(16.0, 23.5) / mpu, minSide, cW * 0.34);
          const barH = clamp(rng.range(14.5, 21.5) / mpu, minSide, cH * 0.31);
          const barAtTop = rng.chance(0.5);
          if (barAtTop) {
            commitHorizontalRow(x0, x1, y0, y0 + barH, 2, 2, cellLimit);
            commitVerticalCol(x0, x0 + colW, y0 + barH + gap, y1, 2, 2, cellLimit);
            commitVerticalCol(x1 - colW, x1, y0 + barH + gap, y1, 2, 1, cellLimit);
          } else {
            commitHorizontalRow(x0, x1, y1 - barH, y1, 2, 2, cellLimit);
            commitVerticalCol(x0, x0 + colW, y0, y1 - barH - gap, 2, 2, cellLimit);
            commitVerticalCol(x1 - colW, x1, y0, y1 - barH - gap, 2, 1, cellLimit);
          }
          if (out.length < cellLimit && cW - colW * 2 > minSide * 1.4) {
            const kW = clamp(rng.range(13.0, 19.0) / mpu, minSide, (cW - colW * 2) * 0.72);
            const kH = clamp(rng.range(15.0, 22.0) / mpu, minSide, (cH - barH) * 0.42);
            const kx0 = (x0 + x1 - kW) * 0.5;
            const ky0 = barAtTop ? y1 - kH : y0;
            commitWorkshopRect(kx0, kx0 + kW, ky0, ky0 + kH, 1, cellLimit);
          }
        } else {
          const mainH = clamp(rng.range(17.0, 24.5) / mpu, minSide, cH * 0.35);
          const sideW = clamp(rng.range(15.0, 22.0) / mpu, minSide, cW * 0.33);
          const sideOnEast = rng.chance(0.5);
          commitHorizontalRow(x0, x1, y0, y0 + mainH, 2, 2, cellLimit);
          const midY0 = y0 + mainH + gap * 1.4;
          const midY1 = y1;
          if (sideOnEast) {
            commitVerticalCol(x1 - sideW, x1, midY0, midY1, 2, 2, cellLimit);
            const remW = x1 - sideW - gap - x0;
            const botH = clamp(rng.range(13.5, 20.0) / mpu, minSide, (midY1 - midY0) * 0.48);
            commitHorizontalRow(x0, x0 + remW * 0.82, midY1 - botH, midY1, 2, 1, cellLimit);
            const sqW = clamp(rng.range(13.0, 18.5) / mpu, minSide, remW * 0.46);
            const sqH = clamp(rng.range(14.5, 21.0) / mpu, minSide, (midY1 - midY0) * 0.48);
            commitWorkshopRect(x0, x0 + sqW, midY0, midY0 + sqH, 1, cellLimit);
          } else {
            commitVerticalCol(x0, x0 + sideW, midY0, midY1, 2, 2, cellLimit);
            const rxStart = x0 + sideW + gap;
            const remW = x1 - rxStart;
            const botH = clamp(rng.range(13.5, 20.0) / mpu, minSide, (midY1 - midY0) * 0.48);
            commitHorizontalRow(rxStart + remW * 0.18, x1, midY1 - botH, midY1, 2, 1, cellLimit);
            const sqW = clamp(rng.range(13.0, 18.5) / mpu, minSide, remW * 0.46);
            const sqH = clamp(rng.range(14.5, 21.0) / mpu, minSide, (midY1 - midY0) * 0.48);
            commitWorkshopRect(x1 - sqW, x1, midY0, midY0 + sqH, 1, cellLimit);
          }
        }
      }
    }

    if (out.length > 0) return out;
  }

  const totalCells = Math.max(1, nRows * nCols);
  let cellIdx = 0;
  for (let r = 0; r < nRows && out.length < cap; r += 1) {
    for (let c = 0; c < nCols && out.length < cap; c += 1) {
      cellIdx += 1;
      // Reserve fair budget for every remaining siheyuan cell so r=0 NEVER leaves the southern half blank!
      const remCells = totalCells - cellIdx;
      const cellLimit = Math.max(out.length + 4, cap - remCells * 4);

      const x0 = bb.minX + pad + c * (cellW + lane);
      const y0 = bb.minY + pad + r * (cellH + lane);
      const x1 = x0 + cellW;
      const y1 = y0 + cellH;

      const dBase = isNoble
        ? 25.0 / mpu
        : isRoyal
          ? 24.5 / mpu
          : zone === 'commercial_bustling'
            ? 23.5 / mpu
            : dn < 0.50
              ? 21.5 / mpu
              : 18.5 / mpu;
      const dMaxRatio = isNoble ? 0.34 : 0.41;
      const minDepth = Math.max(1.4, 6.2 / mpu);
      const dN = clamp(rng.range(dBase * 0.94, dBase * 1.14), minDepth, Math.min(cellH * dMaxRatio, 7.6));
      const dS = clamp(rng.range(dBase * 0.82, dBase * 1.00), minDepth, Math.min(cellH * (dMaxRatio * 0.94), 6.4));
      const dE = clamp(rng.range(dBase * 0.84, dBase * 1.04), minDepth, Math.min(cellW * (dMaxRatio * 0.94), 6.4));
      const dW = clamp(rng.range(dBase * 0.84, dBase * 1.04), minDepth, Math.min(cellW * (dMaxRatio * 0.94), 6.4));

      const kind = blk.kind;
      const mainTier: 1 | 2 | 3 = isRoyal || isNoble ? 3 : dn < 0.42 ? 3 : 2;
      const sideTier: 1 | 2 | 3 = isRoyal || isNoble ? 2 : dn < 0.45 ? 2 : 1;
      const southTier: 1 | 2 | 3 = isRoyal ? 2 : 1;

      const wy0 = y0 + dN + SEAM;
      const wy1 = y1 - dS - SEAM;
      // On ~40% of siheyuan compounds (and 65% of noble estates), wrap North hall + West wing into a capped L-wing!
      const lArmX = Math.min(cellW, Math.max(dW + 1.4, maxBayU * 1.15));
      const lArmY = Math.min(wy1 - y0, Math.max(dN + 1.4, maxBayU * 1.15));
      const useLCorner =
        lArmX > dW + 1.0 &&
        lArmY > dN + 1.0 &&
        wy1 - wy0 >= Math.max(1.8, 7.5 / mpu) &&
        rng.chance(isNoble ? 0.65 : 0.40);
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
          if (out.length < cellLimit && x1 - (x0 + lArmX + SEAM) >= Math.max(1.4, 6.0 / mpu)) {
            commitHStrip(x0 + lArmX + SEAM, x1, y0, y0 + dN, kind, mainTier, cellLimit);
          }
          if (out.length < cellLimit && wy1 - (y0 + lArmY + SEAM) >= Math.max(1.4, 6.0 / mpu)) {
            commitVStrip(x0, x0 + dW, y0 + lArmY + SEAM, wy1, kind, sideTier, cellLimit);
          }
          if (out.length < cellLimit) commitHStrip(x0, x1, y1 - dS, y1, kind, southTier, cellLimit);
          if (out.length < cellLimit) commitVStrip(x1 - dE, x1, wy0, wy1, kind, sideTier, cellLimit);
        } else {
          commitHStrip(x0, x1, y0, y0 + dN, kind, mainTier, cellLimit);
          if (out.length < cellLimit) commitHStrip(x0, x1, y1 - dS, y1, kind, southTier, cellLimit);
          if (wy1 - wy0 >= Math.max(1.6, 6.8 / mpu)) {
            if (out.length < cellLimit) commitVStrip(x0, x0 + dW, wy0, wy1, kind, sideTier, cellLimit);
            if (out.length < cellLimit) commitVStrip(x1 - dE, x1, wy0, wy1, kind, sideTier, cellLimit);
          }
        }
      } else {
        commitHStrip(x0, x1, y0, y0 + dN, kind, mainTier, cellLimit);
        if (out.length < cellLimit) commitHStrip(x0, x1, y1 - dS, y1, kind, southTier, cellLimit);
        if (wy1 - wy0 >= Math.max(1.6, 6.8 / mpu)) {
          if (out.length < cellLimit) commitVStrip(x0, x0 + dW, wy0, wy1, kind, sideTier, cellLimit);
          if (out.length < cellLimit) commitVStrip(x1 - dE, x1, wy0, wy1, kind, sideTier, cellLimit);
        }
      }

      // Authentic multi-courtyard inner hall (正殿/中堂) inside spacious non-noble siheyuan wards so wards never look hollow!
      if (!isNoble && out.length < cellLimit) {
        const innerX0 = x0 + dW + 0.9;
        const innerX1 = x1 - dE - 0.9;
        const innerY0 = y0 + dN + 1.0;
        const innerY1 = y1 - dS - 1.0;
        const innerW = innerX1 - innerX0;
        const innerH = innerY1 - innerY0;
        if (innerW >= Math.max(2.6, 11 / mpu) && innerH >= Math.max(3.6, 16 / mpu)) {
          const hallH = clamp(innerH * 0.42, Math.max(1.5, 6.8 / mpu), Math.min(dN * 0.95, 5.2));
          const hy0 = innerY0 + (innerH - hallH) * 0.44;
          const hy1 = hy0 + hallH;
          commit([[innerX0, hy0], [innerX1, hy0], [innerX1, hy1], [innerX0, hy1]], kind, 0, mainTier, false);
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
): StreetBuildingFootprint[] {
  if (cap <= 0 || blk.kind === 'farm' || blk.kind === 'plaza' || blk.kind === 'park') return [];
  const open = stripClosingDuplicate(blk.polygon);
  const blockArea = Math.abs(signedArea(open));
  if (open.length < 3 || blockArea < 16) return [];

  const zone: CityUrbanZoneArchetype = isSuburb
    ? 'residential_middle'
    : blk.zoneArchetype ?? 'residential_middle';
  const prof = ZONE_PROFILES[zone];
  const dn = isSuburb ? 1.0 : clamp(densityNorm, 0, 1);
  const toU = (m: number): number => m / mpu;

  const isOuterRes = !isSuburb && zone === 'residential_middle' && dn >= 0.52;
  const inset = isSuburb
    ? 2.2
    : zone === 'noble_wealthy'
      ? Math.max(0.75, Math.min(1.6, toU(4.2)))
      : isOuterRes
        ? 0.26
        : prof.blockInset;
  const F = insetPolygonByHalfPlanes(open, inset);
  if (F.length < 3) return [];
  const Fhull = insetPolygonByHalfPlanes(open, Math.max(0.04, inset - 0.06));
  const Fc = buildPolyCache(Fhull.length >= 3 ? Fhull : F);
  const court =
    zone !== 'slum_tenement' &&
    zone !== 'noble_wealthy' &&
    blk.hasCourtyardGarden &&
    blk.courtyard &&
    blk.courtyard.length >= 3
      ? stripClosingDuplicate(blk.courtyard)
      : null;

  const palette = ROOF_PALETTES_BY_ZONE[zone];
  const placed: Array<{ poly: Vec2[]; bb: BBox4; cx: number; cy: number; rad: number }> = [];
  const out: StreetBuildingFootprint[] = [];
  let coveredArea = 0;

  const MIN_GAP = isSuburb
    ? 2.0
    : zone === 'noble_wealthy'
      ? Math.max(0.85, Math.min(1.8, toU(4.5)))
      : isOuterRes
        ? 0.12
        : prof.minGap;

  // Pre-filter obstacles ONCE per block so interior building checks stay O(1)!
  const blkBox = bboxOfPts(F);
  const skipWater = ctx.waterCaches.length === 0 || !polyHitsWater(F, ctx.waterCaches, 1.5);
  ctx.stamp.v += 1;
  const wallStp = ctx.stamp.v;
  const skipWalls = !ctx.wallGrid.query(blkBox.minX, blkBox.minY, blkBox.maxX, blkBox.maxY, (idx) => {
    if (ctx.visitW[idx] === wallStp) return false;
    ctx.visitW[idx] = wallStp;
    const w = ctx.walls[idx];
    return bboxGap4(blkBox, w.box) < w.buf;
  });
  const localLandmarks = ctx.landmarks.filter((lm) => bboxGap4(blkBox, lm.box) < 3.7);
  const localRoads: BuildingCtx['roads'] = [];
  ctx.roadGrid.query(blkBox.minX, blkBox.minY, blkBox.maxX, blkBox.maxY, (idx) => {
    if (ctx.visitR[idx] === wallStp) return false;
    ctx.visitR[idx] = wallStp;
    const r = ctx.roads[idx];
    if (bboxGap4(blkBox, r.box) < r.half + 0.6 && polySegCloserThan(F, r.a[0], r.a[1], r.b[0], r.b[1], r.half + 0.6)) {
      localRoads.push(r);
    }
    return false;
  });
  let skipMoat = ctx.moats.length === 0;
  if (!skipMoat) {
    skipMoat = ctx.moats.every((m) => {
      if (m.inner && open.every((p) => pointInOpenPolyXY(p[0], p[1], m.inner!) && minDistToOpenRing(p[0], p[1], m.inner!) > 2.0)) {
        return true;
      }
      return open.every((p) => !pointInOpenPolyXY(p[0], p[1], m.outer) && minDistToOpenRing(p[0], p[1], m.outer) > 2.5);
    });
  }
  const clearScope: BlockClearScope = {
    skipWater,
    skipWalls,
    skipMoat,
    landmarks: localLandmarks,
    roads: localRoads,
  };

  // True enclosed 3–4 sided siheyuan courtyard compounds for imperial_grid (differentiated by zone!)
  if (isImperial && !isSuburb && zone !== 'slum_tenement') {
    const siheyuan = packSiheyuanBlock(blk, zone, role, dn, mpu, rng, ctx, clearScope, Fc, F, cap, idPrefix);
    if (siheyuan.length > 0) return siheyuan;
  }

  const pickHeightTier = (kind: StreetBlockKind): 1 | 2 | 3 => {
    if (isSuburb) return 1;
    const u = rng.next();
    if (kind === 'core' && u < prof.tier3Prob + 0.15) return 3;
    if (u < prof.tier3Prob) return 3;
    if (u < prof.tier2Prob) return 2;
    return 1;
  };

  const commit = (
    poly: Vec2[],
    kind: StreetBlockKind,
    ridge: number,
    skipSimple = false,
    placedLimit = -1,
    knownW = 0,
    knownD = 0,
  ): boolean => {
    // Ultra-fast O(1) inline bbox reject BEFORE any object allocation or raycast work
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
    if (minX < Fc.minX || maxX > Fc.maxX || minY < Fc.minY || maxY > Fc.maxY) return false;
    if (!skipSimple && !isSimplePoly(poly)) return false;
    let polyA: number;
    if (knownW > 0 && knownD > 0) {
      polyA = knownW * knownD;
      if (polyA < 0.75) return false;
      const minE = knownW < knownD ? knownW : knownD;
      const maxE = knownW > knownD ? knownW : knownD;
      if (minE * mpu < 5.0 || maxE / Math.max(1e-4, minE) > 3.75) return false;
    } else {
      polyA = Math.abs(signedArea(poly));
      if (polyA < 0.75) return false;
      if (nPoly === 4) {
        const ew = dist(poly[0], poly[1]);
        const eh = dist(poly[1], poly[2]);
        const minE = ew < eh ? ew : eh;
        const maxE = ew > eh ? ew : eh;
        // Zero slivers across every scale: minor edge >= 5.0m & aspect ratio <= 3.75
        if (minE * mpu < 5.0 || maxE / Math.max(1e-4, minE) > 3.75) return false;
      }
    }
    for (let i = 0; i < nPoly; i += 1) {
      if (!pointInOpenPolyXY(poly[i][0], poly[i][1], Fc.open)) return false;
    }
    if (court) {
      for (let i = 0; i < nPoly; i += 1) {
        if (pointInOpenPolyXY(poly[i][0], poly[i][1], court)) return false;
      }
      const c = polygonCentroid(poly);
      if (pointInOpenPolyXY(c[0], c[1], court)) return false;
    }
    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;
    const rad = Math.hypot(maxX - cx, maxY - cy);
    const pLim = placedLimit >= 0 && placedLimit < placed.length ? placedLimit : placed.length;
    for (let i = 0; i < pLim; i += 1) {
      const q = placed[i];
      if (
        minX - q.bb.maxX >= MIN_GAP ||
        q.bb.minX - maxX >= MIN_GAP ||
        minY - q.bb.maxY >= MIN_GAP ||
        q.bb.minY - maxY >= MIN_GAP
      ) {
        continue;
      }
      const ddx = cx - q.cx;
      const ddy = cy - q.cy;
      const rSum = rad + q.rad + MIN_GAP;
      if (ddx * ddx + ddy * ddy >= rSum * rSum) continue;
      if (polyPolyCloserThan(poly, q.poly, MIN_GAP)) return false;
    }
    const bb: BBox4 = { minX, minY, maxX, maxY };
    if (!buildingIsClear(poly, ctx, clearScope, bb, cx, cy, rad)) return false;
    placed.push({ poly, bb, cx, cy, rad });
    coveredArea += polyA;
    const closedPoly: Vec2[] = new Array<Vec2>(nPoly + 1);
    for (let i = 0; i < nPoly; i += 1) {
      closedPoly[i] = [r2(poly[i][0]), r2(poly[i][1])];
    }
    closedPoly[nPoly] = closedPoly[0];
    out.push({
      id: `${idPrefix}-${blk.id}-${out.length}`,
      polygon: closedPoly,
      kind,
      roofColor: palette[rng.nextInt(0, palette.length - 1)],
      heightTier: pickHeightTier(kind),
      ringRole: role,
      ridgeAngle: r2(normalizeAngle(ridge)),
      zoneArchetype: zone,
    });
    return true;
  };

  /* ------------------------------------------------------------------------ */
  /* Archetype A: `noble_wealthy` — Spacious U/L Courtyard Estate Manors      */
  /* ------------------------------------------------------------------------ */
  if (zone === 'noble_wealthy' && !isSuburb) {
    const ang = longestEdgeAngle(F);
    const cs = Math.cos(ang);
    const sn = Math.sin(ang);
    let uMin = Infinity;
    let uMax = -Infinity;
    let vMin = Infinity;
    let vMax = -Infinity;
    for (const p of F) {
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
      spanU > toU(76) && spanV > toU(64)
        ? [
            [uMin + spanU * 0.27, vMin + spanV * 0.28],
            [uMin + spanU * 0.73, vMin + spanV * 0.28],
            [uMin + spanU * 0.27, vMin + spanV * 0.72],
            [uMin + spanU * 0.73, vMin + spanV * 0.72],
          ]
        : spanU > toU(62)
          ? [
              [uMin + spanU * 0.28, (vMin + vMax) * 0.5],
              [uMin + spanU * 0.72, (vMin + vMax) * 0.5],
            ]
          : spanV > toU(62)
            ? [
                [(uMin + uMax) * 0.5, vMin + spanV * 0.28],
                [(uMin + uMax) * 0.5, vMin + spanV * 0.72],
              ]
            : [[(uMin + uMax) * 0.5, (vMin + vMax) * 0.5]];

    const maxManors = Math.min(Math.max(cap, 4), Math.max(1, slots.length));
    for (let si = 0; si < slots.length && out.length < maxManors; si += 1) {
      if (coveredArea / blockArea >= 0.41) break;
      const [su, sv] = slots[si];
      const cx = su * cs - sv * sn;
      const cy = su * sn + sv * cs;
      if (!pointInPolyCache(cx, cy, Fc)) continue;
      const orientFlip = rng.chance(0.5) ? 0 : Math.PI;
      const baseAng = ang + orientFlip;
      let placedSlot = false;
      // 1. Try grand 8-vertex U-shaped courtyard estate manor (38–54m × 28–38m)
      for (const sc of [1.0, 0.84, 0.70]) {
        const w = toU(rng.range(40, 54) * sc);
        const d = toU(rng.range(28, 38) * sc);
        const wingW = toU(clamp(14.0 * sc, 9.0, 17.0));
        const wingD = toU(clamp(15.5 * sc, 10.0, 18.5));
        if (w * mpu < 26) continue;
        const uPoly = makeUShapePoly(cx, cy, w, d, wingW, wingD, baseAng);
        if (commit(uPoly, 'core', baseAng, false)) {
          placedSlot = true;
          break;
        }
      }
      // 2. Fallback: 6-vertex L-shaped villa manor (30–46m × 24–34m)
      if (!placedSlot) {
        for (const sc of [1.0, 0.82, 0.68]) {
          const w = toU(rng.range(32, 46) * sc);
          const d = toU(rng.range(24, 34) * sc);
          if (w * mpu < 24) continue;
          const lPoly = makeLShapeManorPoly(cx, cy, w, d, toU(14.5 * sc), toU(14.5 * sc), baseAng);
          if (commit(lPoly, 'core', baseAng, false)) {
            placedSlot = true;
            break;
          }
        }
      }
      // 3. Fallback: stately wide rectangular manor (28–40m × 20–26m)
      if (!placedSlot) {
        for (const sc of [1.0, 0.82, 0.70]) {
          const w = toU(38 * sc);
          const d = toU(24 * sc);
          if (commit(makeRectPoly(cx, cy, w * 0.5, d * 0.5, ang), 'core', ang, true)) {
            placedSlot = true;
            break;
          }
        }
      }
    }
    if (out.length === 0) {
      for (const sc of [1.0, 0.82, 0.68]) {
        const w = toU(28 * sc);
        const d = toU(18 * sc);
        if (commit(makeRectPoly(Fc.cx, Fc.cy, w * 0.5, d * 0.5, ang), 'core', ang, true)) break;
      }
    }
    return out;
  }

  /* ------------------------------------------------------------------------ */
  /* Archetype B–F: Concentric Ring + Corner L-Compound + Interior Packing    */
  /* ------------------------------------------------------------------------ */
  const extractEdges = (ring: readonly Vec2[]) => {
    const orient = signedArea(ring) >= 0 ? 1 : -1;
    const res: Array<{ a: Vec2; b: Vec2; len: number; tx: number; ty: number; nx: number; ny: number }> = [];
    for (let i = 0; i < ring.length; i += 1) {
      const a = ring[i];
      const b = ring[(i + 1) % ring.length];
      const len = dist(a, b);
      if (len < 1e-6) continue;
      const tx = (b[0] - a[0]) / len;
      const ty = (b[1] - a[1]) / len;
      res.push({ a, b, len, tx, ty, nx: -ty * orient, ny: tx * orient });
    }
    return res;
  };

  const outerEdges = extractEdges(F);
  if (outerEdges.length < 3) return [];
  const order = outerEdges.slice().sort((x, y) => y.len - x.len);

  const gapLo = isSuburb ? 2.2 : isOuterRes ? 0.22 : dn < 0.48 ? 0.07 : prof.gapLo;
  const gapHi = isSuburb ? 5.2 : isOuterRes ? 0.46 : dn < 0.48 ? 0.14 : prof.gapHi;
  const depthScale = isSuburb
    ? 0.88
    : isOuterRes
      ? clamp(0.88 - (dn - 0.52) * 0.22, 0.76, 0.88)
      : dn < 0.48
        ? 1.12
        : zone === 'commercial_bustling' && dn >= 0.58
          ? 0.86
          : 1.0;
  const targetCov = isSuburb
    ? 0.26
    : isOuterRes
      ? clamp(0.57 - (dn - 0.52) * 0.16, 0.49, 0.57)
      : zone === 'commercial_bustling'
        ? dn < 0.48
          ? 0.88
          : 0.60
        : zone === 'workshop_harbor'
          ? dn < 0.48
            ? 0.74
            : 0.48
          : zone === 'royal_civic'
            ? 0.86
            : zone === 'residential_middle' && dn < 0.50
              ? 0.86
              : prof.targetCoverage;

  // 1. Corner-wrapped L-shaped compounds interlocking street corners (commercial, royal, middle, workshop)
  if (!isSuburb && cap >= 4 && prof.allowCornerL > 0 && rng.chance(isOuterRes ? 0.45 : prof.allowCornerL)) {
    const cornerTrials = !isOuterRes && order.length >= 3 ? [0, 1] : [0];
    for (const ci of cornerTrials) {
      if (out.length >= cap || coveredArea / blockArea >= targetCov) break;
      const e1 = order[ci];
      const idx1 = outerEdges.indexOf(e1);
      const e2 = outerEdges[(idx1 + 1) % outerEdges.length];
      const dot = e1.tx * e2.tx + e1.ty * e2.ty;
      if (Math.abs(dot) >= 0.42) continue;
      const C = e1.b;
      const armLo = zone === 'royal_civic' ? 26 : zone === 'commercial_bustling' ? 24 : 18;
      const armHi = zone === 'royal_civic' ? 40 : zone === 'commercial_bustling' ? 36 : 28;
      const L1 = Math.min(toU(rng.range(armLo, armHi)), e1.len * 0.58);
      const L2 = Math.min(toU(rng.range(armLo * 0.9, armHi * 0.9)), e2.len * 0.58);
      const d = toU(clamp(rng.range(prof.spec.dMin, prof.spec.dMax) * depthScale, 9.5, 20.5));
      if (L1 <= d + 1.0 || L2 <= d + 1.0) continue;
      const P0: Vec2 = [C[0] - e1.tx * L1, C[1] - e1.ty * L1];
      const P5: Vec2 = [P0[0] + e1.nx * d, P0[1] + e1.ny * d];
      const P2: Vec2 = [C[0] + e2.tx * L2, C[1] + e2.ty * L2];
      const P3: Vec2 = [P2[0] + e2.nx * d, P2[1] + e2.ny * d];
      const rx0 = (e2.nx - e1.nx) * d;
      const ry0 = (e2.ny - e1.ny) * d;
      const den = e1.tx * -e2.ty - e1.ty * -e2.tx;
      if (Math.abs(den) > 1e-6) {
        const lam = (rx0 * -e2.ty - ry0 * -e2.tx) / den;
        const Q: Vec2 = [C[0] + e1.nx * d + e1.tx * lam, C[1] + e1.ny * d + e1.ty * lam];
        const qAlong1 = (C[0] - Q[0]) * e1.tx + (C[1] - Q[1]) * e1.ty;
        const qAlong2 = (Q[0] - C[0]) * e2.tx + (Q[1] - C[1]) * e2.ty;
        if (qAlong1 <= 0.35 || qAlong1 >= L1 - 0.5 || qAlong2 <= 0.35 || qAlong2 >= L2 - 0.5) continue;
        const kind = zone === 'royal_civic' ? 'core' : zone === 'commercial_bustling' ? 'commercial' : blk.kind;
        commit([P0, C, P2, P3, Q, P5], kind, Math.atan2(e1.ty, e1.tx), false);
      }
    }
  }

  // Helper to pack abutting buildings along all edges of a ring polygon
  const packRingEdges = (
    ring: readonly Vec2[],
    ringDepth: number,
    allowSkew: boolean,
  ): void => {
    const rEdges = extractEdges(ring).sort((x, y) => y.len - x.len);
    for (const e of rEdges) {
      if (out.length >= cap || coveredArea / blockArea >= targetCov) break;
      let s = rng.range(0.02, isSuburb ? 1.6 : ringDepth === 0 ? 0.16 : 0.08);
      let guard = 0;
      const maxGuard = zone === 'slum_tenement' ? 56 : 42;
      while (s < e.len - 0.5 && out.length < cap && coveredArea / blockArea < targetCov && guard < maxGuard) {
        guard += 1;
        const baseSpec = isSuburb
          ? COTTAGE_SPEC
          : rng.chance(0.72)
            ? prof.spec
            : prof.altSpec;
        const remain = e.len - s;
        const minWU = toU(baseSpec.wMin);
        if (remain < minWU * 0.85) break;
        const w = Math.min(toU(rng.range(baseSpec.wMin, baseSpec.wMax)), remain);
        const frontOff = rng.range(prof.frontOffLo, isOuterRes ? 0.65 : prof.frontOffHi);
        // Tightly bound perimeter depth to [0.96..1.08] * dMin so interior strip sits flush behind back walls with 0 empty moat!
        const perimDCap = isSuburb || isOuterRes ? baseSpec.dMax : baseSpec.dMin * 1.08;
        const rawD = clamp(
          rng.range(baseSpec.dMin * 0.96, perimDCap) * depthScale,
          Math.max(5.5, baseSpec.dMin * 0.88),
          perimDCap * depthScale,
        );
        const dFull = toU(rawD);
        const dMinU = toU(Math.max(5.5, prof.altSpec.dMin * 0.82));
        const ang = Math.atan2(e.ty, e.tx);
        const skew = allowSkew && prof.skewJitter > 0 && rng.chance(0.28)
          ? rng.range(-prof.skewJitter, prof.skewJitter)
          : 0;

        let ok = false;
        const trials = dFull > dMinU + 0.15 ? [dFull, dMinU] : [dFull];
        for (const dd of trials) {
          let poly: Vec2[];
          if (Math.abs(skew) > 1e-4) {
            const cx = e.a[0] + e.tx * (s + w * 0.5) + e.nx * (frontOff + dd * 0.5);
            const cy = e.a[1] + e.ty * (s + w * 0.5) + e.ny * (frontOff + dd * 0.5);
            poly = makeRectPoly(cx, cy, w * 0.48, dd * 0.48, ang + skew);
          } else {
            const p0: Vec2 = [e.a[0] + e.tx * s + e.nx * frontOff, e.a[1] + e.ty * s + e.ny * frontOff];
            const p1: Vec2 = [p0[0] + e.tx * w, p0[1] + e.ty * w];
            const p2: Vec2 = [p1[0] + e.nx * dd, p1[1] + e.ny * dd];
            const p3: Vec2 = [p0[0] + e.nx * dd, p0[1] + e.ny * dd];
            poly = [p0, p1, p2, p3];
          }
          const ridge = w >= dd * 0.92 ? ang + skew : ang + skew + Math.PI * 0.5;
          const kw = Math.abs(skew) > 1e-4 ? w * 0.96 : w;
          const kd = Math.abs(skew) > 1e-4 ? dd * 0.96 : dd;
          if (commit(poly, baseSpec.kind, ridge, true, -1, kw, kd)) {
            ok = true;
            break;
          }
        }
        const extraBreak =
          isSuburb
            ? 0
            : isOuterRes && rng.chance(0.10)
              ? toU(rng.range(2.8, 5.2))
              : zone === 'workshop_harbor' && rng.chance(0.18)
                ? toU(rng.range(4.5, 8.5))
                : 0;
        s += ok ? w + rng.range(gapLo, gapHi) + extraBreak : Math.max(0.75, minWU * 0.65);
      }
    }
  };

  // 2. Outer street-fronting perimeter ring
  packRingEdges(F, 0, zone === 'slum_tenement' && rng.chance(0.4));

  // 3. Organic staggered chord-clipped interior infill (breaks mechanical CAD barcodes while keeping cohesive 56%-86% fill!)
  if (!isSuburb && !court && out.length < cap && coveredArea / blockArea < targetCov) {
    const stripInsetU =
      toU(prof.spec.dMin * 1.10 * depthScale) +
      MIN_GAP +
      (zone === 'slum_tenement' ? 0.06 : 0.12);
    const inner = insetPolygonByHalfPlanes(F, stripInsetU);
    const innerArea = inner.length >= 3 ? Math.abs(signedArea(inner)) : 0;
    if (inner.length >= 3 && innerArea >= 6) {
      // Slightly vary interior courtyard wing angle on ~22% of non-slum irregular polygons (90° cross-wing turn!)
      const baseAng = longestEdgeAngle(F);
      const ang = zone !== 'slum_tenement' && innerArea >= 65 && rng.chance(0.24) ? baseAng + Math.PI * 0.5 : baseAng;
      const cs = Math.cos(ang);
      const sn = Math.sin(ang);
      const rotIn: Vec2[] = inner.map((p) => [p[0] * cs + p[1] * sn, -p[0] * sn + p[1] * cs]);
      let vMin = Infinity;
      let vMax = -Infinity;
      for (const p of rotIn) {
        if (p[1] < vMin) vMin = p[1];
        if (p[1] > vMax) vMax = p[1];
      }

      const rowGapU =
        zone === 'slum_tenement'
          ? 0.10
          : zone === 'workshop_harbor'
            ? toU(8.0) // open stone loading yard between warehouse rows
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
      const minRowDU = toU(Math.max(5.4, prof.altSpec.dMin * (dn < 0.48 ? 0.88 : depthScale * 0.92)));
      const maxRowDU = toU(prof.spec.dMax * depthScale);

      const chordAtV = (v: number): [number, number] | null => {
        let u0 = Infinity;
        let u1 = -Infinity;
        for (let i = 0; i < rotIn.length; i += 1) {
          const a = rotIn[i];
          const b = rotIn[(i + 1) % rotIn.length];
          if ((a[1] <= v && b[1] > v) || (b[1] <= v && a[1] > v)) {
            const t = (v - a[1]) / (b[1] - a[1]);
            const u = a[0] + (b[0] - a[0]) * t;
            if (u < u0) u0 = u;
            if (u > u1) u1 = u;
          }
        }
        return u1 > u0 + 0.5 ? [u0, u1] : null;
      };

      const perimCount = placed.length;
      const pass3CheckLimit = zone === 'slum_tenement' ? -1 : perimCount;
      let v = vMin + 0.06;
      let rowGuard = 0;
      let lightCourtsLeft =
        zone === 'slum_tenement' || dn < 0.45 ? 0 : innerArea >= 140 ? (isOuterRes ? 2 : 1) : 0;
      while (v + minRowDU <= vMax - 0.05 && out.length < cap && coveredArea / blockArea < targetCov && rowGuard < 26) {
        rowGuard += 1;
        const rowD = clamp(rng.range(minRowDU, maxRowDU), minRowDU, vMax - v - 0.05);
        const chTop = chordAtV(v + 0.06);
        const chBot = chordAtV(v + rowD - 0.06);
        if (!chTop || !chBot) {
          v += minRowDU * 0.7;
          continue;
        }
        const uStart = Math.max(chTop[0], chBot[0]) + 0.06;
        const uEnd = Math.min(chTop[1], chBot[1]) - 0.06;
        if (uEnd - uStart < toU(prof.spec.wMin) * 0.78) {
          v += rowD + rowGapU;
          continue;
        }
        let u = uStart;
        let colGuard = 0;
        const staggerFirst = rowGuard % 2 === 0;
        while (u < uEnd - 0.3 && out.length < cap && coveredArea / blockArea < targetCov && colGuard < 28) {
          colGuard += 1;
          // Insert at most 1–2 small organic interior light-courts per large non-slum block (NEVER hollowing!)
          if (lightCourtsLeft > 0 && colGuard >= 2 && rng.chance(isOuterRes ? 0.14 : 0.08)) {
            lightCourtsLeft -= 1;
            u += toU(prof.spec.wMin) * rng.range(0.75, 1.05) + colGapU;
            continue;
          }
          const spec = rng.chance(0.72) ? prof.spec : prof.altSpec;
          const remain = uEnd - u;
          const minWU = toU(spec.wMin);
          if (remain < minWU * 0.72) break;
          // Brickwork bond stagger on first bay of alternate rows breaks vertical column-grid barcodes!
          const rawW =
            colGuard === 1 && staggerFirst
              ? toU(rng.range(spec.wMin * 0.85, (spec.wMin + spec.wMax) * 0.48))
              : toU(rng.range(spec.wMin, spec.wMax));
          let w = Math.min(rawW, remain);
          // Snap final shack/rowhouse cleanly to uEnd if tail would be too narrow for another building
          if (remain - w < minWU * 0.78 && remain <= toU(spec.wMax) * 1.15) {
            w = remain;
          }
          // Subtle stepped rear-wall setback (±14% bay depth variation) breaks straight mechanical parallel trenches
          const bayD =
            zone === 'slum_tenement'
              ? rowD
              : clamp(rowD * rng.range(0.84, 1.0), minRowDU * 0.84, rowD);
          const vShift = rng.chance(0.5) ? 0 : rowD - bayD;
          const vMid = v + vShift + bayD * 0.5;
          const cx = (u + w * 0.5) * cs - vMid * sn;
          const cy = (u + w * 0.5) * sn + vMid * cs;
          const skew = zone === 'slum_tenement' && rng.chance(0.32) ? rng.range(-prof.skewJitter, prof.skewJitter) : 0;
          const poly =
            Math.abs(skew) > 1e-4
              ? makeRectPoly(cx, cy, w * 0.47, bayD * 0.47, ang + skew)
              : makeRectPoly(cx, cy, w * 0.5, bayD * 0.5, ang);
          const ridge = w >= bayD * 0.92 ? ang + skew : ang + skew + Math.PI * 0.5;
          const kw = Math.abs(skew) > 1e-4 ? w * 0.94 : w;
          const kd = Math.abs(skew) > 1e-4 ? bayD * 0.94 : bayD;
          if (commit(poly, spec.kind, ridge, true, pass3CheckLimit, kw, kd)) {
            u += w + colGapU;
          } else {
            u += Math.max(0.85, minWU * 0.75);
          }
        }
        v += rowD + rowGapU;
      }
    }
  }

  // 5. Never leave a dry urban parcel hollow: probe centroid AND a 4x4 interior grid (handles landmark-adjacent trapezoids!)
  if (out.length === 0 && !isSuburb) {
    const fbSpec = prof.altSpec;
    const probePts: Vec2[] = [[Fc.cx, Fc.cy]];
    for (let gy = 0; gy < 4; gy += 1) {
      const py = Fc.minY + ((gy + 0.5) / 4) * (Fc.maxY - Fc.minY);
      for (let gx = 0; gx < 4; gx += 1) {
        const px = Fc.minX + ((gx + 0.5) / 4) * (Fc.maxX - Fc.minX);
        if (pointInPolyCache(px, py, Fc)) probePts.push([px, py]);
      }
    }
    const maxFallback = Math.min(cap, 3);
    for (const [cx, cy] of probePts) {
      if (out.length >= maxFallback) break;
      let placedOne = false;
      for (const e of order) {
        if (placedOne) break;
        const ang = Math.atan2(e.ty, e.tx);
        for (const sc of [0.65, 0.35, 0.1, 0]) {
          const w = toU(fbSpec.wMin + (fbSpec.wMax - fbSpec.wMin) * sc);
          const d = toU(fbSpec.dMin + (fbSpec.dMax - fbSpec.dMin) * sc);
          if (commit(makeRectPoly(cx, cy, w * 0.5, d * 0.5, ang), fbSpec.kind, ang, true)) {
            placedOne = true;
            break;
          }
        }
      }
    }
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
  const scale = sum > 0 ? Math.min(1.25, Math.max(0.78, budget / sum)) : 1;
  const caps = new Map<string, number>();
  for (const [b, raw, zone, dn] of raws) {
    const lo = isImperial ? 6 : 2;
    const hi =
      zone === 'slum_tenement'
        ? 145
        : zone === 'noble_wealthy'
          ? isImperial
            ? 8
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
): StreetTreeDot[] {
  const trees: StreetTreeDot[] = [];
  const boundaryCache = buildPolyCache(boundaryRing);
  const MAX_TREES = maxTrees;

  const gw = Math.ceil(width + 64);
  const gh = Math.ceil(height + 64);

  // Slum block hard-exclusion caches (STRICTLY 0 trees in slums!)
  const slumCaches: PolyCache[] = [];
  for (const blk of blocks) {
    if (blk.zoneArchetype === 'slum_tenement') {
      const c = buildPolyCache(blk.polygon);
      if (c.open.length >= 3) slumCaches.push(c);
    }
  }

  // Building & landmark obstacle spatial grid (only index buildings inside tree-bearing blocks -> 20× faster!)
  const gardenBlockIds = new Set<string>();
  for (const blk of blocks) {
    if (blk.zoneArchetype === 'noble_wealthy' || blk.hasCourtyardGarden || blk.kind === 'park') {
      gardenBlockIds.add(blk.id);
    }
  }
  const structObs: Array<{ open: Vec2[]; box: BBox4; margin: number }> = [];
  const structGrid = new FlatSpatialGrid<number>(gw, gh, 28);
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
  for (const lm of landmarks) {
    for (const part of [lm.footprint, ...(lm.wings ?? [])]) {
      const open = stripClosingDuplicate(part);
      if (open.length < 3) continue;
      const box = bboxOfPts(open);
      const idx = structObs.length;
      structObs.push({ open, box, margin: 2.6 });
      structGrid.insert(box.minX - 4, box.minY - 4, box.maxX + 4, box.maxY + 4, idx);
    }
  }
  const structVisit = new Int32Array(Math.max(1, structObs.length));

  // Road obstacle spatial grid
  const roadObs: Array<{ a: Vec2; b: Vec2; half: number; box: BBox4 }> = [];
  const roadGrid = new FlatSpatialGrid<number>(gw, gh, 32);
  for (const st of streets) {
    if (st.points.length < 2) continue;
    const half = st.width * 0.5 + 0.9;
    for (let k = 1; k < st.points.length; k += 1) {
      const a = st.points[k - 1];
      const b = st.points[k];
      const box = bboxOfPts([a, b]);
      const idx = roadObs.length;
      roadObs.push({ a, b, half, box });
      roadGrid.insert(box.minX - half - 1, box.minY - half - 1, box.maxX + half + 1, box.maxY + half + 1, idx);
    }
  }
  const roadVisit = new Int32Array(Math.max(1, roadObs.length));

  // Spatial grid of already-placed trees so Bridson Poisson spacing is O(1)
  const treeGrid = new FlatSpatialGrid<number>(gw, gh, 16);
  let stamp = 0;

  const isTreePosClean = (
    px: number,
    py: number,
    rad: number,
    waterMargin: number,
    insideCache: PolyCache | null,
    checkSlums: boolean,
  ): boolean => {
    if (px < 6 || px > width - 6 || py < 6 || py > height - 6) return false;
    if (insideCache && !pointInPolyCache(px, py, insideCache)) return false;
    if (checkSlums) {
      for (let i = 0; i < slumCaches.length; i += 1) {
        const sc = slumCaches[i];
        if (px < sc.minX - 2 || px > sc.maxX + 2 || py < sc.minY - 2 || py > sc.maxY + 2) continue;
        if (pointInPolyCache(px, py, sc) || minDistToOpenRing(px, py, sc.open) < 1.2) return false;
      }
    }
    if (pointInAnyWater(px, py, waterCaches, waterMargin)) return false;
    if (pointNearWallBuffer(px, py, wallSegCaches, 3.6)) return false;

    stamp += 1;
    const cur = stamp;
    const rNeed = rad * 0.65;
    if (
      structObs.length > 0 &&
      structGrid.query(px - rNeed - 3, py - rNeed - 3, px + rNeed + 3, py + rNeed + 3, (idx) => {
        if (structVisit[idx] === cur) return false;
        structVisit[idx] = cur;
        const ob = structObs[idx];
        const m = ob.margin + rNeed;
        if (px < ob.box.minX - m || px > ob.box.maxX + m || py < ob.box.minY - m || py > ob.box.maxY + m) return false;
        return pointInOpenPolyXY(px, py, ob.open) || minDistToOpenRing(px, py, ob.open) < m;
      })
    ) {
      return false;
    }
    if (
      roadObs.length > 0 &&
      roadGrid.query(px - rad - 4, py - rad - 4, px + rad + 4, py + rad + 4, (idx) => {
        if (roadVisit[idx] === cur) return false;
        roadVisit[idx] = cur;
        const r = roadObs[idx];
        const m = r.half + rad * 0.45;
        if (px < r.box.minX - m || px > r.box.maxX + m || py < r.box.minY - m || py > r.box.maxY + m) return false;
        return Math.sqrt(pointToSegDistSq(px, py, r.a[0], r.a[1], r.b[0], r.b[1])) < m;
      })
    ) {
      return false;
    }

    // Poisson minimum center-to-center distance (allows natural canopy overlap, forbids stacked/grid alignment)
    const minPeerHit = treeGrid.query(px - rad * 2, py - rad * 2, px + rad * 2, py + rad * 2, (tIdx) => {
      const other = trees[tIdx];
      const minD = (rad + other.radius) * 0.58;
      const dx = px - other.position[0];
      const dy = py - other.position[1];
      return dx * dx + dy * dy < minD * minD;
    });
    return !minPeerHit;
  };

  let clusterSeq = 0;
  /** Emits an organic polar Poisson-disk cluster of 3–9 varied-radius overlapping trees. */
  const emitOrganicCluster = (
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
  ): number => {
    if (trees.length >= MAX_TREES) return 0;
    const target = rng.nextInt(minCount, maxCount);
    const cid = `cl-${kind}-${clusterSeq++}`;
    const local: Array<{ x: number; y: number; r: number }> = [];

    // Place organic cluster anchor with slight polar offset (never exact center lattice)
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const ang = rng.range(0, Math.PI * 2);
      const off = attempt === 0 ? rng.range(0.3, 2.2) : rng.range(1.2, 6.5);
      const ax = seedX + Math.cos(ang) * off;
      const ay = seedY + Math.sin(ang) * off;
      const ar = r2(rng.range(rMin, rMax));
      if (isTreePosClean(ax, ay, ar, waterMargin, insideCache, checkSlums)) {
        const idx = trees.length;
        trees.push({ position: roundPt([ax, ay]), radius: ar, kind, clusterId: cid });
        treeGrid.insert(ax - ar, ay - ar, ax + ar, ay + ar, idx);
        local.push({ x: ax, y: ay, r: ar });
        break;
      }
    }
    if (local.length === 0) return 0;

    // Grow cluster organically by Bridson polar ring sampling around existing cluster members
    let fails = 0;
    while (local.length < target && trees.length < MAX_TREES && fails < target * 7) {
      const parent = local[rng.nextInt(0, local.length - 1)];
      const candR = r2(rng.range(rMin, rMax));
      const ang = rng.range(0, Math.PI * 2);
      const step = rng.range((parent.r + candR) * 0.64, (parent.r + candR) * 1.18);
      const px = parent.x + Math.cos(ang) * step;
      const py = parent.y + Math.sin(ang) * step;
      if (isTreePosClean(px, py, candR, waterMargin, insideCache, checkSlums)) {
        const idx = trees.length;
        trees.push({ position: roundPt([px, py]), radius: candR, kind, clusterId: cid });
        treeGrid.insert(px - candR, py - candR, px + candR, py + candR, idx);
        local.push({ x: px, y: py, r: candR });
      } else {
        fails += 1;
      }
    }
    return local.length;
  };

  // 1a. Intramural garden parks FIRST (guarantees ZERO empty blank park parcels inside walled cities!)
  for (const blk of blocks) {
    if (trees.length >= MAX_TREES) break;
    if (blk.zoneArchetype === 'slum_tenement' || blk.kind !== 'park') continue;
    const inner = insetPolygonByHalfPlanes(stripClosingDuplicate(blk.polygon), 1.4);
    if (inner.length < 3) continue;
    const ic = buildPolyCache(inner);
    const clusters = clamp(Math.round(Math.abs(signedArea(inner)) / 180), 2, 4);
    let placedHere = 0;
    for (let c = 0; c < clusters && trees.length < MAX_TREES; c += 1) {
      for (let t = 0; t < 18; t += 1) {
        const sx = rng.range(ic.minX + 1.2, ic.maxX - 1.2);
        const sy = rng.range(ic.minY + 1.2, ic.maxY - 1.2);
        if (!pointInPolyCache(sx, sy, ic)) continue;
        const added = emitOrganicCluster(sx, sy, 3, 7, 1.8, 3.6, 'park', 1.4, ic, true);
        if (added > 0) {
          placedHere += added;
          break;
        }
      }
    }
    // Tight-parcel fallback: smaller ornamental saplings if a narrow park wedge rejected standard radii
    if (placedHere < 2 && trees.length < MAX_TREES) {
      for (let t = 0; t < 24 && placedHere < 3; t += 1) {
        const sx = rng.range(ic.minX + 0.8, ic.maxX - 0.8);
        const sy = rng.range(ic.minY + 0.8, ic.maxY - 0.8);
        if (!pointInPolyCache(sx, sy, ic)) continue;
        placedHere += emitOrganicCluster(sx, sy, 2, 4, 1.2, 2.1, 'park', 1.2, ic, true);
      }
    }
  }

  // 1b. Lush Poisson-clustered private gardens & lawns inside `noble_wealthy` estate blocks!
  for (const blk of blocks) {
    if (trees.length >= MAX_TREES * 0.62) break;
    if (blk.zoneArchetype !== 'noble_wealthy') continue;
    if (blk.kind === 'farm' || blk.kind === 'plaza' || blk.kind === 'park') continue;
    const inner = insetPolygonByHalfPlanes(stripClosingDuplicate(blk.polygon), 1.0);
    if (inner.length < 3) continue;
    const ic = buildPolyCache(inner);
    const numClusters = rng.nextInt(1, 3);
    for (let c = 0; c < numClusters && trees.length < MAX_TREES * 0.62; c += 1) {
      // Sample organic spot inside estate block (avoiding estate manor footprints)
      for (let t = 0; t < 12; t += 1) {
        const sx = rng.range(ic.minX + 1.5, ic.maxX - 1.5);
        const sy = rng.range(ic.minY + 1.5, ic.maxY - 1.5);
        if (!pointInPolyCache(sx, sy, ic)) continue;
        const added = emitOrganicCluster(sx, sy, 3, 6, 1.8, 3.3, 'park', 1.5, ic, true);
        if (added > 0) break;
      }
    }
  }

  // 2. Non-slum courtyard gardens (ZERO Cartesian grid loops!)
  for (const blk of blocks) {
    if (trees.length >= MAX_TREES) break;
    if (blk.zoneArchetype === 'slum_tenement') continue; // STRICTLY 0 trees in slums!
    if (blk.courtyard && blk.hasCourtyardGarden && blk.zoneArchetype !== 'noble_wealthy' && blk.kind !== 'park') {
      const cc = buildPolyCache(blk.courtyard);
      if (cc.open.length >= 3) {
        emitOrganicCluster(cc.cx, cc.cy, 3, 5, 1.7, 3.1, 'park', 1.5, cc, true);
      }
    }
  }

  // 3. Irregular organic field-corner copses on outer farmland patchwork (NO orchard grids, NO uniform hedgerow steps!)
  for (const sub of [...blocks, ...suburbZones]) {
    if (sub.kind !== 'farm' || trees.length >= MAX_TREES) continue;
    const open = stripClosingDuplicate(sub.polygon);
    if (open.length < 3 || !rng.chance(0.46)) continue;
    const k = rng.nextInt(0, open.length - 1);
    const a = open[k];
    const b = open[(k + 1) % open.length];
    const t = rng.range(0.18, 0.82);
    const sx = a[0] + (b[0] - a[0]) * t;
    const sy = a[1] + (b[1] - a[1]) * t;
    emitOrganicCluster(sx, sy, 3, 6, 2.6, 4.8, 'grove', 4.5, null, true);
  }

  // 4. Countryside woodland groves outside the outer wall ring (organic 5–9 tree clusters)
  const groveCenters = 14;
  for (let g = 0; g < groveCenters && trees.length < MAX_TREES; g += 1) {
    const ang = (g / groveCenters) * Math.PI * 2 + rng.range(-0.26, 0.26);
    const gx = boundaryCache.cx + Math.cos(ang) * ((boundaryCache.maxX - boundaryCache.minX) * 0.56 + rng.range(24, 78));
    const gy = boundaryCache.cy + Math.sin(ang) * ((boundaryCache.maxY - boundaryCache.minY) * 0.56 + rng.range(24, 78));
    if (gx < 24 || gx > width - 24 || gy < 24 || gy > height - 24) continue;
    if (pointInPolyCache(gx, gy, boundaryCache)) continue;
    if (pointInAnyWater(gx, gy, waterCaches, 12)) continue;
    emitOrganicCluster(gx, gy, 5, 9, 3.2, 5.8, 'grove', 5.0, null, true);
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

  // Prioritize open stone-paved commercial market plazas, then other open squares, then commercial courtyards
  const seenBlkIds = new Set<string>();
  const candidates: StreetBlockZone[] = [];
  const pushCand = (list: readonly StreetBlockZone[]) => {
    for (const b of list) {
      if (seenBlkIds.has(b.id)) continue;
      seenBlkIds.add(b.id);
      candidates.push(b);
    }
  };
  pushCand(
    blocks.filter(
      (b) =>
        b.kind === 'plaza' &&
        b.zoneArchetype === 'commercial_bustling' &&
        !b.id.startsWith('plaza-bridgehead-') &&
        !b.id.startsWith('plaza-ceremonial-'),
    ),
  );
  pushCand(blocks.filter((b) => b.kind === 'plaza' && b.zoneArchetype === 'commercial_bustling'));
  pushCand(
    blocks.filter(
      (b) =>
        b.kind === 'plaza' &&
        !b.id.startsWith('plaza-bridgehead-') &&
        !b.id.startsWith('plaza-ceremonial-'),
    ),
  );
  pushCand(blocks.filter((b) => b.zoneArchetype === 'commercial_bustling' && b.courtyard));

  const lmPolys = landmarks.map((lm) => stripClosingDuplicate(lm.footprint)).filter((p) => p.length >= 3);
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

  const isStallClear = (px: number, py: number, rad: number, innerCache: PolyCache): boolean => {
    if (!pointInPolyCache(px, py, innerCache)) return false;
    if (pointInAnyWater(px, py, waterCaches, rad + 1)) return false;
    for (const lp of lmPolys) {
      if (pointInOpenPolyXY(px, py, lp) || minDistToOpenRing(px, py, lp) < rad + 2.5) return false;
    }
    for (const bb of bBoxes) {
      if (px < bb.box.minX - rad - 1 || px > bb.box.maxX + rad + 1 || py < bb.box.minY - rad - 1 || py > bb.box.maxY + rad + 1) continue;
      if (pointInOpenPolyXY(px, py, bb.open) || minDistToOpenRing(px, py, bb.open) < rad + 0.8) return false;
    }
    for (const s of stalls) {
      if (Math.hypot(s.center[0] - px, s.center[1] - py) < rad * 1.85) return false;
    }
    return true;
  };

  for (const blk of candidates) {
    if (count >= MAX_STALLS) break;
    const rawPoly = stripClosingDuplicate(blk.courtyard ?? blk.polygon);
    const inner = insetPolygonByHalfPlanes(rawPoly, 1.6);
    if (inner.length < 3) continue;
    const cc = buildPolyCache(inner);
    const ang = longestEdgeAngle(inner);
    const cs = Math.cos(ang);
    const sn = Math.sin(ang);
    let uMin = Infinity;
    let uMax = -Infinity;
    let vMin = Infinity;
    let vMax = -Infinity;
    for (const p of inner) {
      const du = (p[0] - cc.cx) * cs + (p[1] - cc.cy) * sn;
      const dv = -(p[0] - cc.cx) * sn + (p[1] - cc.cy) * cs;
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
        const px = cc.cx + u * cs - v * sn;
        const py = cc.cy + u * sn + v * cs;
        const w = r2(rng.range(stallWMin, stallWMax));
        const h = r2(rng.range(stallHMin, stallHMax));
        if (!isStallClear(px, py, Math.max(w, h) * 0.52, cc)) continue;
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
  const noise = createSimplex2D(createPrng(`${seed}:micro-contours`));
  const cols = 26;
  const rows = 16;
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
      for (let c = 0; c < cols; c += 1) {
        const v0 = field[r * (cols + 1) + c];
        const v1 = field[r * (cols + 1) + c + 1];
        const v2 = field[(r + 1) * (cols + 1) + c + 1];
        const v3 = field[(r + 1) * (cols + 1) + c];
        const x0 = c * dx;
        const y0 = r * dy;
        const pts: Vec2[] = [];
        const interp = (ax: number, ay: number, av: number, bx: number, by: number, bv: number) => {
          if ((av < iso && bv >= iso) || (bv < iso && av >= iso)) {
            const t = (iso - av) / (bv - av + 1e-12);
            pts.push([r2(ax + (bx - ax) * t), r2(ay + (by - ay) * t)]);
          }
        };
        interp(x0, y0, v0, x0 + dx, y0, v1);
        interp(x0 + dx, y0, v1, x0 + dx, y0 + dy, v2);
        interp(x0 + dx, y0 + dy, v2, x0, y0 + dy, v3);
        interp(x0, y0 + dy, v3, x0, y0, v0);
        if (pts.length >= 2) {
          polylines.push([pts[0], pts[1]]);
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
  const names =
    config.districts.length >= 4
      ? config.districts
      : DEFAULT_DISTRICTS_BY_MORPH[config.morphology];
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

  // Precompute block centroids grouped by zonePlan seed & archetype so district names sit directly over their matching zone!
  const urbanBlocks = blocks
    .filter((b) => b.kind !== 'farm' && b.polygon.length >= 3)
    .map((b) => ({
      blk: b,
      c: polygonCentroid(stripClosingDuplicate(b.polygon)),
    }));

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
        const matching = urbanBlocks.filter(
          (u) =>
            u.blk.zoneArchetype === arch &&
            matchesDir(u.c[0], u.c[1], dir) &&
            zonePlan.resolveZoneAt(u.c[0], u.c[1]).seedId === seed.id,
        );
        if (matching.length > 0) {
          let sx = 0;
          let sy = 0;
          for (const m of matching) {
            sx += m.c[0];
            sy += m.c[1];
          }
          px = sx / matching.length;
          py = sy / matching.length;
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

function buildRuralVillage(
  settlementKind: SettlementKind,
  placeBaseTitle: string,
  width: number,
  height: number,
  anchors: readonly BoundaryAnchor[],
  config: ResolvedCityConfig,
  rng: Prng,
): BuiltCityBundle {
  const cx = width * 0.5 + rng.range(-30, 30);
  const cy = height * 0.5 + rng.range(-20, 20);
  const streets: StreetSegment[] = [];
  const blocks: StreetBlockZone[] = [];

  // Curved country dirt paths radiating outward (>= 3 paths, points >= 4!)
  const angles = [-Math.PI * 0.5, 0.08, Math.PI * 0.52, Math.PI - 0.06];
  for (let i = 0; i < angles.length; i += 1) {
    const a = angles[i] + rng.range(-0.14, 0.14);
    const end: Vec2 = [
      clamp(cx + Math.cos(a) * width * 0.48, 0, width),
      clamp(cy + Math.sin(a) * height * 0.48, 0, height),
    ];
    const pts = buildCurvedArterial([cx, cy], end, false, rng.range(24, 52), rng);
    streets.push({
      id: `st-dirt-${i}`,
      kind: 'dirt_path',
      points: pts,
      width: 5.5,
    });
  }
  void anchors;

  // Village residential cottages (>= 3)
  for (let i = 0; i < 6; i += 1) {
    const a = (i / 6) * Math.PI * 2 + rng.range(-0.2, 0.2);
    const bx = cx + Math.cos(a) * rng.range(54, 130);
    const by = cy + Math.sin(a) * rng.range(42, 95);
    const poly = closeRing(ensurePositiveWinding(makeRectPoly(bx, by, 28, 22, rng.range(-0.3, 0.3)).map(roundPt)));
    const cottage = closeRing(ensurePositiveWinding(makeRectPoly(bx, by, 10, 7, rng.range(-0.3, 0.3)).map(roundPt)));
    blocks.push({
      id: `v-res-${i}`,
      kind: 'residential',
      zoneArchetype: 'residential_middle',
      polygon: poly,
      buildings: [
        {
          id: `v-b-${i}`,
          polygon: cottage,
          kind: 'residential',
          roofColor: '#a67f62',
          heightTier: 1,
          ridgeAngle: r2(rng.range(-0.3, 0.3)),
          zoneArchetype: 'residential_middle',
        },
      ],
    });
  }

  // Irregular patchwork farm fields (>= 4)
  for (let f = 0; f < 10; f += 1) {
    const a = (f / 10) * Math.PI * 2 + rng.range(-0.18, 0.18);
    const fx = cx + Math.cos(a) * rng.range(180, 320);
    const fy = cy + Math.sin(a) * rng.range(135, 220);
    const fPts: Vec2[] = [];
    for (let s = 0; s < 5; s += 1) {
      const sa = (s / 5) * Math.PI * 2 + rng.range(-0.15, 0.15);
      fPts.push(roundPt([fx + Math.cos(sa) * rng.range(42, 68), fy + Math.sin(sa) * rng.range(32, 52)]));
    }
    blocks.push({
      id: `v-farm-${f}`,
      kind: 'farm',
      polygon: closeRing(ensurePositiveWinding(fPts)),
      buildings: [],
    });
  }

  const boundaryRing = closeRing(ensurePositiveWinding(makeRectPoly(cx, cy, 240, 180, 0).map(roundPt)));
  const trees: StreetTreeDot[] = [];
  for (let c = 0; c < 10; c += 1) {
    const ca = (c / 10) * Math.PI * 2 + rng.range(-0.25, 0.25);
    const cr = rng.range(120, 340);
    const gcx = cx + Math.cos(ca) * cr;
    const gcy = cy + Math.sin(ca) * cr * 0.72;
    const n = rng.nextInt(4, 6);
    const cid = `cl-village-${c}`;
    for (let k = 0; k < n; k += 1) {
      const a = rng.range(0, Math.PI * 2);
      const r = rng.range(2, 16);
      trees.push({
        position: roundPt([clamp(gcx + Math.cos(a) * r, 8, width - 8), clamp(gcy + Math.sin(a) * r, 8, height - 8)]),
        radius: r2(rng.range(3.5, 6.2)),
        kind: 'grove',
        clusterId: cid,
      });
    }
  }

  const streetLayout: StreetLayoutScene = {
    settlementKind,
    style: 'rural_village',
    morphology: config.morphology,
    metersPerUnit: config.metersPerUnit,
    waterFeatures: [],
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
        population: 320,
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
    return buildRuralVillage(settlementKind, placeBaseTitle, width, height, anchors, config, rng);
  }

  const isHarbor = config.morphology === 'crescent_harbor';
  const jitterX = config.cityScale === 'megacity' ? 0.022 : 0.055;
  const jitterY = config.cityScale === 'megacity' ? 0.020 : 0.04;
  const coreCenter: Vec2 = [
    width * 0.5 + rng.range(-width * jitterX, width * jitterX),
    (isHarbor ? height * 0.42 : height * 0.48) + rng.range(-height * jitterY, height * jitterY),
  ];

  // STEP 1 — Water, Winding Variable-Width Rivers, Sandbars & Continuous Stone Quay
  const water = buildWaterStep(width, height, coreCenter, config, anchors, rng);

  // STEP 2 — Organic Curved Walls (opened around quays / bridges) + Patrol Buffer
  const wallRes = buildWallsStep(width, height, coreCenter, config, water, anchors, rng);

  // STEP 2a — Clamp walled crescent_harbor piers strictly inside the ACTUAL coastal wall terminal endpoints (NOT northern outerRing bulge!)
  if (isHarbor && wallRes.walls.length > 0 && water.harborCoastline && water.waterFeatures[0]) {
    const w0 = wallRes.walls[0];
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
    let coastMinX: number;
    let coastMaxX: number;
    if (coastTerms.length >= 2) {
      coastMinX = Math.min(...coastTerms.map((p) => p[0]));
      coastMaxX = Math.max(...coastTerms.map((p) => p[0]));
    } else {
      const outerOpen = stripClosingDuplicate(w0.outerRing);
      const nearCoast = outerOpen.filter((p) => minDistToPolylineXY(p[0], p[1], water.harborCoastline!) <= 64);
      const refPts = nearCoast.length >= 2 ? nearCoast : outerOpen;
      const wBox = bboxOfPts(refPts);
      coastMinX = wBox.minX;
      coastMaxX = wBox.maxX;
    }
    const seaAnchor = anchors.find((a) => a.kind === 'sea_lane' || a.kind === 'coastline');
    water.waterFeatures[0].piers = buildAnchoredHarborPiers(
      water.harborCoastline,
      width,
      rng.fork('harbor-piers-clamped'),
      seaAnchor,
      coastMinX + 28,
      coastMaxX - 28,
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

  const style: StreetLayoutScene['style'] = config.morphology === 'crescent_harbor' ? 'port_city' : 'walled_city';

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
      routes.push({
        id: `route-sea-${anchor.id}`,
        name: anchor.label?.trim() || '港湾航线',
        kind: 'sea_lane',
        waypoints: [roundPt(startPt), roundPt([(startPt[0] + bestTip[0]) * 0.5, Math.max(startPt[1], bestTip[1]) + 28]), roundPt(bestTip)],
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
  prevRing: readonly Vec2[],
  config: ResolvedCityConfig,
  seed: string,
  rng: Prng,
): BuiltTierBundle {
  const prevCache = buildPolyCache(prevRing);
  const ratio = clamp(
    tier.radiusRatio ?? computeDefaultTierRadiusRatio(stackMode, tier.zIndex, 3),
    0.45,
    stackMode === 'stacked_decks' ? 0.98 : 0.85,
  );
  const scaleFactor = stackMode === 'stacked_decks' ? 0.96 : ratio / clamp(0.95, 0.5, 1);
  const terraceRing = closeRing(
    ensurePositiveWinding(
      scaleRingAround(prevCache.open, prevCache.cx, prevCache.cy, clamp(scaleFactor, 0.55, 0.96), clamp(scaleFactor, 0.55, 0.96)).map(roundPt),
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
    width: 6.8,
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
    [prevCache.cx, prevCache.cy],
    { ...config, waterFeatureMode: 'none' },
    emptyWater,
    [wall],
    terraceRing,
    `${seed}:${tier.id}`,
  );
  const sub = buildBlocksAndAlleys(
    width,
    height,
    [prevCache.cx, prevCache.cy],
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
    coreCenter: roundPt([prevCache.cx, prevCache.cy]),
    tierMeta: {
      layerId: tier.id,
      zIndex: tier.zIndex,
      label: tier.label,
      shortCode: tier.shortCode,
      stackMode,
      radiusRatio: ratio,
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
        position: roundPt([prevCache.cx, prevCache.cy]),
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
  const blocks: StreetBlockZone[] = [];
  const streets: StreetSegment[] = [];
  for (let i = 0; i < 12; i += 1) {
    const a = (i / 12) * Math.PI * 2 + rng.range(-0.14, 0.14);
    const r = rng.range(70, 210);
    const px = clamp(bc.cx + Math.cos(a) * r, 80, width - 80);
    const py = clamp(bc.cy + Math.sin(a) * r * 0.72, 80, height - 80);
    const poly = closeRing(ensurePositiveWinding(makeRectPoly(px, py, 32, 24, rng.range(-0.4, 0.4)).map(roundPt)));
    blocks.push({
      id: `uw-${i}`,
      kind: i % 3 === 0 ? 'commercial' : 'residential',
      zoneArchetype: i % 3 === 0 ? 'commercial_bustling' : 'slum_tenement',
      polygon: poly,
      buildings: [],
    });
    // Tunnel alleys stop at the cavern-block frontage (never cutting through houses)
    const open = stripClosingDuplicate(poly);
    let endPt: Vec2 = [px, py];
    for (let s = 0; s < 40; s += 1) {
      if (polySegDistance(open, bc.cx, bc.cy, endPt[0], endPt[1]) >= 3.4) break;
      endPt = [bc.cx + (endPt[0] - bc.cx) * 0.94, bc.cy + (endPt[1] - bc.cy) * 0.94];
    }
    if (dist([bc.cx, bc.cy], endPt) > 12) {
      streets.push({
        id: `uw-st-${i}`,
        kind: 'alley',
        points: [roundPt([bc.cx, bc.cy]), roundPt(endPt)],
        width: 5.2,
      });
    }
  }
  const streetLayout: StreetLayoutScene = {
    settlementKind,
    style: 'walled_city',
    groundTint: '#232028',
    metersPerUnit: mpu,
    walls: [],
    waterFeatures: [],
    streets,
    blocks,
    coreCenter: roundPt([bc.cx, bc.cy]),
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
        position: roundPt([bc.cx, bc.cy]),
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
): VerticalPortal[] {
  const portals: VerticalPortal[] = [];
  for (let i = 0; i < orderedBundlesAsc.length; i += 1) {
    orderedBundlesAsc[i].streetLayout.verticalLinks = [];
  }
  for (let i = 0; i < orderedBundlesAsc.length - 1; i += 1) {
    const lower = orderedBundlesAsc[i];
    const upper = orderedBundlesAsc[i + 1];
    const center: Vec2 = upper.streetLayout.coreCenter ?? [width * 0.5, height * 0.5];
    const offsets: Array<[number, number, string]> = [
      [0, 56, '南'],
      [0, -56, '北'],
    ];
    for (let k = 0; k < offsets.length; k += 1) {
      const [ox, oy, dir] = offsets[k];
      const pos: Vec2 = [clamp(center[0] + ox, 80, width - 80), clamp(center[1] + oy, 80, height - 80)];
      const kind: VerticalPortalKind = upper.tier.zIndex === 0 ? 'stairs' : 'elevator';
      const linkKind: StreetVerticalLinkKind = kind === 'elevator' ? 'elevator' : 'stairway';
      const pid = `vportal-${lower.tier.id}-${upper.tier.id}-${k}`;
      portals.push({
        id: pid,
        kind,
        label: `${lower.tier.shortCode} ↔ ${upper.tier.shortCode} (${dir})`,
        fromZLayerId: lower.tier.id,
        toZLayerId: upper.tier.id,
        position: roundPt(pos),
      });
      lower.streetLayout.verticalLinks!.push({
        id: `${pid}-up`,
        kind: linkKind,
        label: `通往 ${upper.tier.shortCode} (${dir})`,
        position: roundPt(pos),
        fromLayerId: lower.tier.id,
        toLayerId: upper.tier.id,
        direction: 'up',
      });
      upper.streetLayout.verticalLinks!.push({
        id: `${pid}-down`,
        kind: linkKind,
        label: `通往 ${lower.tier.shortCode} (${dir})`,
        position: roundPt(pos),
        fromLayerId: upper.tier.id,
        toLayerId: lower.tier.id,
        direction: 'down',
      });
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

  const doc = generateDocument(
    ctx.seed,
    {
      template: 'single-continent',
      cellCount: 240,
      seaLevel: 0,
      roughness: 0.04,
      moisture: 0.42,
      realmCount: 0,
      settlementDensity: 0,
      ...ctx.params,
    },
    {
      title: rawTitle,
      themeId: ctx.themeId ?? (ctx.backdrop ? 'tracing-overlay' : 'parchment-fantasy'),
    },
  );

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
  const rng = createPrng(ctx.seed).fork('organic-city-v12').fork(settlementKind);
  const config = resolveCityConfig(settlementKind, normalizedBlueprint, anchors, metersPerUnit, rng);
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
      const lmRng = createPrng(ctx.seed).fork('city-landmarks').fork(singleTier.id);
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
      deepClone(built.streetLayout) as unknown as Record<string, unknown>;
    extUsed.add(STREET_LAYOUT_EXTENSION_KEY);
  } else {
    const blueprint = normalizedBlueprint;
    const sortedTiers = [...blueprint.tiers].sort((a, b) => a.zIndex - b.zIndex);
    const surfaceTiers = sortedTiers.filter((t) => t.zIndex >= 0);
    const mainTier = surfaceTiers[0] ?? sortedTiers[0];
    const groundKind: SettlementKind =
      settlementKind === 'village' || settlementKind === 'town' ? 'city' : settlementKind;
    const groundConfig: ResolvedCityConfig = {
      ...config,
      isRuralVillage: false,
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
    for (const tier of sortedTiers.filter((t) => t.zIndex > mainTier.zIndex)) {
      const tierRng = createPrng(ctx.seed).fork('tier').fork(tier.id);
      const upper = buildUpperTierBundle(
        tier,
        blueprint.stackMode,
        groundKind,
        placeBaseTitle,
        width,
        height,
        prevRing,
        groundConfig,
        ctx.seed,
        tierRng,
      );
      bundleByTierId.set(tier.id, upper);
      prevRing = upper.terraceRing;
    }
    for (const tier of sortedTiers.filter((t) => t.zIndex < mainTier.zIndex)) {
      const tierRng = createPrng(ctx.seed).fork('underworld').fork(tier.id);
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

    const verticalPortals = computeAlignedVerticalLinks(orderedAsc, width, height);

    for (const b of orderedAsc) {
      const lmRng = createPrng(ctx.seed).fork('city-landmarks').fork(b.tier.id);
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
      );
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
    for (const b of orderedAsc) layoutsByLayer[b.tier.id] = deepClone(b.streetLayout);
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

  doc.extensionsUsed = Array.from(extUsed).sort((a, b) => a.localeCompare(b));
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
  const store = (result: FineUrbanBuildingSynthesisResult): FineUrbanBuildingSynthesisResult => {
    if (!bySeed) {
      bySeed = new Map();
      fineUrbanBuildingCache.set(layout, bySeed);
    }
    bySeed.set(cacheKey, result);
    return result;
  };

  const t0 = nowHighResMs();
  const blocks = layout.blocks ?? [];
  const suburbZones = layout.suburbZones ?? [];
  if (layout.style === 'rural_village' || (blocks.length === 0 && suburbZones.length === 0)) {
    const stored: StreetBuildingFootprint[] = [];
    for (const blk of [...blocks, ...suburbZones]) {
      for (const b of blk.buildings) if (b.polygon.length >= 3) stored.push(b);
    }
    return store({ buildings: stored, urbanCount: stored.length, suburbCount: 0, synthesisMs: 0 });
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
  const budget = Math.round((isRuralOrUnderworld ? 420 : isMega ? 15600 : isGrand ? 11200 : 5800) * tierAreaScale);
  const HARD_MAX = Math.round((isRuralOrUnderworld ? 600 : isMega ? 17400 : isGrand ? 13600 : 7200) * tierAreaScale);

  const isImperial = layout.morphology === 'imperial_grid';
  const wallsList = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  const outerWall = wallsList[0];
  const outerPts = outerWall ? stripClosingDuplicate(outerWall.outerRing) : [];
  const coreCenter: Vec2 = layout.coreCenter ?? (outerPts.length >= 3 ? polygonCentroid(outerPts) : [800, 500]);
  const maxRadius = outerPts.length >= 3
    ? Math.max(180, ...outerPts.map((p) => dist(p, coreCenter)))
    : 480;

  const ctx = buildBuildingCtx(layout, mpu);
  const caps = computeBlockCaps(blocks, mpu, budget, coreCenter, maxRadius, isImperial);
  const seedStr = seed ?? layout.fineBuildingSeed ?? `${layout.settlementKind}:${blocks.length}`;
  const buildings: StreetBuildingFootprint[] = [];
  const byBlock = new Map<string, StreetBuildingFootprint[]>();

  // Process core/inner blocks first (and slum blocks early enough) so neither gradient nor slum density starves!
  const fillableBlocks = blocks
    .filter((b) => isFillableKind(b.kind))
    .map((b) => {
      const c = polygonCentroid(stripClosingDuplicate(b.polygon));
      const dn = clamp(dist(c, coreCenter) / Math.max(1, maxRadius), 0, 1);
      return { blk: b, dn };
    })
    .sort((a, b) => a.dn - b.dn);

  const URBAN_MAX = Math.max(120, HARD_MAX - 80);
  let urbanCount = 0;
  for (const { blk, dn } of fillableBlocks) {
    if (buildings.length >= URBAN_MAX) continue;
    const role: CityLandmarkRingHint = dn < 0.30 || blk.kind === 'core' ? 'inner' : dn < 0.65 || blk.kind === 'commercial' ? 'middle' : 'outer';
    const rng = createPrng(`${seedStr}|${blk.id}`).fork('fine-urban-buildings-v15');
    let list = packBlockBuildings(blk, role, false, mpu, rng, ctx, caps.get(blk.id) ?? 4, 'fb', dn, isImperial);
    if (buildings.length + list.length > URBAN_MAX) list = list.slice(0, URBAN_MAX - buildings.length);
    for (const b of list) buildings.push(b);
    byBlock.set(blk.id, list);
    urbanCount += list.length;
  }

  let suburbCount = 0;
  for (const sz of suburbZones) {
    if (sz.kind !== 'residential' || buildings.length >= HARD_MAX) continue;
    const rng = createPrng(`${seedStr}|${sz.id}`).fork('fine-suburb-buildings-v15');
    let list = packBlockBuildings(sz, 'outer', true, mpu, rng, ctx, 3, 'fs', 1.0, false);
    if (buildings.length + list.length > HARD_MAX) list = list.slice(0, HARD_MAX - buildings.length);
    for (const b of list) buildings.push(b);
    byBlock.set(sz.id, list);
    suburbCount += list.length;
  }

  const result: FineUrbanBuildingSynthesisResult = {
    buildings,
    urbanCount,
    suburbCount,
    synthesisMs: Math.round((nowHighResMs() - t0) * 100) / 100,
  };
  fineBuildingsByBlock.set(result, byBlock);
  return store(result);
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
  const synth = synthesizeFineUrbanBuildings(layout, seed);
  const byBlock = fineBuildingsByBlock.get(synth) ?? new Map<string, StreetBuildingFootprint[]>();
  for (const blk of layout.blocks) {
    if (!isFillableKind(blk.kind)) continue;
    if ((byBlock.get(blk.id)?.length ?? 0) === 0) {
      // NEVER turn a slum block into a green park (slums must have strictly 0 trees!)
      blk.kind = blk.zoneArchetype === 'slum_tenement' ? 'plaza' : 'park';
      blk.courtyard = undefined;
      blk.hasCourtyardGarden = false;
    }
  }
  const sampleCap = 1;
  const sample = (id: string): StreetBuildingFootprint[] =>
    (byBlock.get(id) ?? []).slice(0, sampleCap).map((b) => ({ ...b, polygon: b.polygon.map((p) => [p[0], p[1]] as Vec2) }));
  for (const blk of layout.blocks) blk.buildings = isFillableKind(blk.kind) ? sample(blk.id) : [];
  for (const sz of layout.suburbZones ?? []) sz.buildings = sample(sz.id);

  // Build organic Poisson-clustered trees & market stalls AFTER final landmarks & buildings for zero clipping!
  const wallsList = layout.walls && layout.walls.length > 0 ? layout.walls : layout.wall ? [layout.wall] : [];
  const effectiveBoundary =
    boundaryRing && boundaryRing.length >= 3
      ? boundaryRing
      : wallsList[0]?.outerRing ?? makeRectPoly(width * 0.5, height * 0.5, width * 0.4, height * 0.4, 0);
  const effectiveWallCaches = wallSegCaches ?? buildWallSegCaches(wallsList, 5.5);
  const waterCaches = layout.waterFeatures.map((wf) => buildPolyCache(wf.polygon)).filter((c) => c.open.length >= 3);
  const ecoRng = createPrng(seed ?? 'eco-v15').fork('poisson-ecology');

  const isUnderworld = layout.tierMeta?.role === 'underworld' || (layout.tierMeta?.zIndex ?? 0) < 0;
  const isMultiTierLayout = Boolean(layout.tierMeta && layout.tierMeta.stackMode !== 'single');
  const maxTreesForTier = isMultiTierLayout
    ? (layout.tierMeta?.zIndex ?? 0) > 0
      ? 120
      : 340
    : 720;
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
    const lmOpenPolys = (layout.landmarks ?? []).flatMap((lm) =>
      [lm.footprint, ...(lm.wings ?? [])].map(stripClosingDuplicate).filter((p) => p.length >= 3),
    );
    for (const blk of layout.blocks) {
      if (
        blk.kind !== 'plaza' ||
        blk.zoneArchetype === 'slum_tenement' ||
        blk.id === 'plaza-ceremonial-forecourt' ||
        blk.id.startsWith('plaza-bridgehead-')
      ) {
        continue;
      }
      const open = stripClosingDuplicate(blk.polygon);
      if (open.length < 3 || Math.abs(signedArea(open)) < 260) continue;
      const stallHits = (layout.marketStalls ?? []).filter((s) => pointInOpenPolyXY(s.center[0], s.center[1], open)).length;
      if (stallHits >= 2) continue;
      // Estimate landmark coverage inside this plaza
      const bb = bboxOfPts(open);
      let insideN = 0;
      let lmHitN = 0;
      for (let iy = 0; iy < 5; iy += 1) {
        const sy = bb.minY + ((iy + 0.5) / 5) * (bb.maxY - bb.minY);
        for (let ix = 0; ix < 5; ix += 1) {
          const sx = bb.minX + ((ix + 0.5) / 5) * (bb.maxX - bb.minX);
          if (!pointInOpenPolyXY(sx, sy, open)) continue;
          insideN += 1;
          if (lmOpenPolys.some((lp) => pointInOpenPolyXY(sx, sy, lp))) lmHitN += 1;
        }
      }
      if (insideN > 0 && lmHitN / insideN < 0.28) {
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
    );
  }
}
